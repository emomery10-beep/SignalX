// CFO snapshot builder — extracted from app/api/cfo/snapshot/route.ts so the investor
// section can total a business over a custom window without duplicating the maths.
import { fetchAllRows } from './fetch-all-rows'
import type { SupabaseClient, User } from '@supabase/supabase-js'
import { getUserLocale } from '@/lib/get-currency'
import { getDateRange } from '@/lib/cfo-date-range'
import { createServiceClient } from '@/lib/supabase/server'
import { computeFactoryFinancials, mergeFactoryFinancials, type FactoryCapture, type FactoryActuals } from '@/lib/factory-financials'
import { parseCycle, loadPackFormats } from '@/lib/factory-unit-cost'
import { normalizeCaptureUnits } from '@/lib/factory-units'
import { factoryTimeZone } from '@/lib/factory-time'
import { computeMoney, type MoneyReport } from '@/lib/factory-money'
import { FACTORY_COUNT_REASON } from '@/lib/factory-stock'
import { factoryCostDefaultsFor } from '@/lib/factory-cost-defaults'
import { resolveEffectiveFactoryType } from '@/lib/factory-costing-profiles'

const SOURCE_LABELS: Record<string, string> = {
  shopify: 'Shopify',
  amazon_fba: 'Amazon',
  ebay: 'eBay',
  etsy: 'Etsy',
  pos: 'POS',
  factory: 'Factory',
  stripe: 'Stripe',
  google_sheets: 'Google Sheets',
  manual_csv: 'Manual CSV',
  woocommerce: 'WooCommerce',
  walmart: 'Walmart',
  square: 'Square',
  tiktok_shop: 'TikTok Shop',
  jumia: 'Jumia',
  takealot: 'Takealot',
}

export interface CfoSnapshotArgs {
  supabase: SupabaseClient
  ownerId: string
  user: Pick<User, 'user_metadata' | 'phone'>
  isOwner: boolean
  params: URLSearchParams
  now?: Date
}

/** The CFO snapshot payload. Shared by /api/cfo/snapshot and the investor figures. */
export async function buildCfoSnapshot({ supabase, ownerId, user, isOwner, params, now = new Date() }: CfoSnapshotArgs) {
  const { currencySymbol: sym, countryCode } = await getUserLocale(supabase, ownerId, isOwner ? ((user.user_metadata as { phone?: string } | undefined)?.phone || user.phone) : undefined)
  const periodKey = params.get('period') || 'this_month'
  // Segment: all (default) | retail | factory. `factory` = one pos_locations id (kind='factory')
  // and implies the factory segment. Factories never ring pos_transactions (verified
  // 0 of 1,153 rows), so retail = everything in the existing POS/ecommerce queries.
  const factoryParam = params.get('factory') || ''
  const segParam = params.get('segment')
  const segment: 'all' | 'retail' | 'factory' =
    factoryParam || segParam === 'factory' ? 'factory' : segParam === 'retail' ? 'retail' : 'all'
  const includeRetail = segment !== 'factory'
  const includeFactory = segment !== 'retail'
  let { start, end, compStart, compEnd } = getDateRange(periodKey, now)
  // Custom window (used for investor figures: invested_at → today). The comparison
  // window is the same length, immediately before.
  const fromP = params.get('from'), toP = params.get('to')
  const isoDate = /^\d{4}-\d{2}-\d{2}$/
  if (fromP && toP && isoDate.test(fromP) && isoDate.test(toP) && fromP <= toP) {
    start = fromP
    end = toP
    const len = Math.max(1, Math.round((new Date(toP).getTime() - new Date(fromP).getTime()) / 86400000) + 1)
    compEnd = new Date(new Date(fromP).getTime() - 86400000).toISOString().split('T')[0]
    compStart = new Date(new Date(fromP).getTime() - len * 86400000).toISOString().split('T')[0]
  }

  // 6-month lookback for pnl_monthly — always anchored to TODAY, not the period's end date
  // so that "Last Month" view doesn't truncate the forecast window
  const todayStr = now.toISOString().split('T')[0]
  const sixMonthsAgoDate = new Date(now.getFullYear(), now.getMonth() - 5, 1)
  const sixMonthsAgo = sixMonthsAgoDate.toISOString().split('T')[0]

  let [
    { data: unified },
    { data: unifiedComp },
    { data: posTx },
    { data: posTxComp },
    { data: posItemsComp },
    { data: overridesRow },
    { data: latestHealth },
    { data: posProducts },
    { data: shipments },
    { data: receivables },
    { data: unified6m },
    { data: posTx6m },
    { data: posItemRows },
    { data: posItems6m },
    { data: cfoExpenses },
    { data: cfoExpenses6m },
    { data: cfoExpensesComp },
  ] = await Promise.all([
    supabase
      .from('unified_data')
      .select('record_date, gross_revenue, total_cost, gross_margin, cost_price, units_sold, product_name, category, source_type')
      .eq('user_id', ownerId)
      .neq('channel', 'pos')                    // POS revenue captured via pos_transactions — exclude to prevent double-counting (channel, not source_type: POS rows use source_type 'askbiz_pos'/'askbiz_pos_daily_agg', never the literal 'pos')
      .gte('record_date', start)
      .lte('record_date', end)
      .order('record_date', { ascending: true })
      .limit(5000),
    supabase
      .from('unified_data')
      .select('record_date, gross_revenue, total_cost, cost_price, units_sold, source_type')
      .eq('user_id', ownerId)
      .neq('channel', 'pos')                    // same guard for comparison period
      .gte('record_date', compStart)
      .lte('record_date', compEnd)
      .limit(5000),
    supabase
      .from('pos_transactions')
      .select('total, created_at, status')
      .eq('owner_id', ownerId)
      .eq('status', 'completed')
      .gte('created_at', start + 'T00:00:00')
      .lte('created_at', end + 'T23:59:59')
      .limit(5000),
    supabase
      .from('pos_transactions')
      .select('total, created_at, status')
      .eq('owner_id', ownerId)
      .eq('status', 'completed')
      .gte('created_at', compStart + 'T00:00:00')
      .lte('created_at', compEnd + 'T23:59:59')
      .limit(5000),
    // Comparison period POS line items — needed to compute comp-period COGS accurately
    supabase
      .from('pos_transactions')
      .select('created_at, pos_items!transaction_id(qty, cost_price)')
      .eq('owner_id', ownerId)
      .eq('status', 'completed')
      .gte('created_at', compStart + 'T00:00:00')
      .lte('created_at', compEnd + 'T23:59:59')
      .limit(5000),
    supabase
      .from('cost_profile_overrides')
      .select('overrides')
      .eq('user_id', ownerId)
      .single(),
    supabase
      .from('health_scores')
      .select('score, label, components, created_at')
      .eq('user_id', ownerId)
      .order('created_at', { ascending: false })
      .limit(1)
      .single(),
    supabase
      .from('inventory')
      .select('id, name, sale_price, cost_price, stock_qty, low_stock_threshold, category')
      .eq('owner_id', ownerId)
      .eq('active', true)
      .limit(500),
    supabase
      .from('shipments')
      .select('tracking_number, carrier_name, track_status, total_value, unit_cost, quantity, delay_days, daily_financing_cost, financial_impact, working_capital_days, order_date, expected_arrival, actual_arrival, is_at_risk, shipment_type')
      .eq('user_id', ownerId)
      .in('track_status', ['InTransit', 'Pickup', 'Pending', 'OutForDelivery'])
      .limit(200),
    supabase
      .from('cfo_receivables')
      .select('type, amount, status')
      .eq('user_id', ownerId),
    supabase
      .from('unified_data')
      .select('record_date, gross_revenue, total_cost, cost_price, units_sold')
      .eq('user_id', ownerId)
      .neq('channel', 'pos')                    // exclude POS — captured via pos_transactions
      .gte('record_date', sixMonthsAgo)
      .lte('record_date', todayStr)
      .order('record_date', { ascending: true })
      .limit(10000),
    supabase
      .from('pos_transactions')
      .select('total, created_at')
      .eq('owner_id', ownerId)
      .eq('status', 'completed')
      .gte('created_at', sixMonthsAgo + 'T00:00:00')
      .lte('created_at', todayStr + 'T23:59:59')      // always today, not period end
      .limit(10000),
    // Stage 1a: POS line items — current period (for COGS + margin_by_product)
    supabase
      .from('pos_transactions')
      .select('created_at, status, pos_items!transaction_id(name, qty, unit_price, cost_price)')
      .eq('owner_id', ownerId)
      .eq('status', 'completed')
      .gte('created_at', start + 'T00:00:00')
      .lte('created_at', end + 'T23:59:59')
      .limit(5000),
    // Stage 1b: POS line items — 6-month window (for pnl_monthly COGS)
    supabase
      .from('pos_transactions')
      .select('created_at, pos_items!transaction_id(qty, cost_price)')
      .eq('owner_id', ownerId)
      .eq('status', 'completed')
      .gte('created_at', sixMonthsAgo + 'T00:00:00')
      .lte('created_at', todayStr + 'T23:59:59')      // always today, not period end
      .limit(10000),
    // Stage 2a: tracked expenses — current period (split by category into COGS or fixed costs)
    supabase
      .from('cfo_expenses')
      .select('date, amount, category, segment, location_id')
      .eq('user_id', ownerId)
      .gte('date', start)
      .lte('date', end),
    // Stage 2b: tracked expenses — 6-month window (for pnl_monthly)
    supabase
      .from('cfo_expenses')
      .select('date, amount, category, segment, location_id')
      .eq('user_id', ownerId)
      .gte('date', sixMonthsAgo)
      .lte('date', todayStr),                          // always today, not period end
    // Stage 2c: tracked expenses — comparison period (for apples-to-apples net profit)
    supabase
      .from('cfo_expenses')
      .select('date, amount, category, segment, location_id')
      .eq('user_id', ownerId)
      .gte('date', compStart)
      .lte('date', compEnd),
  ])

  // --- Segment filter: blank whichever side is out of scope before anything is aggregated ---
  if (!includeRetail) {
    unified = []; unifiedComp = []; posTx = []; posTxComp = []; posItemsComp = []
    unified6m = []; posTx6m = []; posItemRows = []; posItems6m = []; posProducts = []
  }
  // Untagged ('shared') expenses cannot be split between retail and factory, so they (and the
  // monthly overhead estimate) only count in the combined view. Tagged ones follow their segment.
  const expensesAllocated = segment === 'all'

  // --- Factory: approved captures from the owner's factory locations (service client, owner-scoped) ---
  const svc = createServiceClient()
  const { data: factoryLocs } = await svc
    .from('pos_locations')
    .select('id, name, factory_type')
    .eq('owner_id', ownerId)
    .eq('kind', 'factory')
  const factories = (factoryLocs || []) as { id: string; name: string; factory_type: string | null }[]
  const scopeIds = factoryParam ? factories.filter(f => f.id === factoryParam).map(f => f.id) : factories.map(f => f.id)

  // Expenses tagged to a factory are charged through that factory's cost pool (labour = Payroll,
  // electricity = Utilities, overhead = everything else except stock purchases and Equipment), so in
  // the combined view they must NOT also count as fixed costs. Equipment is capital, and stock
  // purchases are cash-flow/COGS-fallback items: both keep their existing treatment.
  const POOL_EXCLUDED = new Set(['Supplier / Stock Purchase', 'Equipment'])
  const inFactoryPool = (category: string) => !POOL_EXCLUDED.has(category)
  const hasFactories = scopeIds.length > 0
  const filterExpenses = (rows: any[] | null) => (rows || []).filter((e: any) => {
    const seg = e.segment || 'shared'
    if (segment === 'all') return !(hasFactories && seg === 'factory' && inFactoryPool(e.category))
    if (segment === 'retail') return seg === 'retail'
    return seg === 'factory' && !inFactoryPool(e.category) && (!factoryParam || !e.location_id || e.location_id === factoryParam)
  })
  cfoExpenses = filterExpenses(cfoExpenses)
  cfoExpenses6m = filterExpenses(cfoExpenses6m)
  cfoExpensesComp = filterExpenses(cfoExpensesComp)

  const win = { start, end, compStart, compEnd, monthlyFrom: sixMonthsAgo, monthlyTo: todayStr }
  // Each factory is costed with its own saved settings (labour/electricity/overhead), falling back to
  // the owner's country default — Kenya pre-filled, everywhere else unset (see lib/factory-cost-defaults.ts).
  const factoryResults: { id: string; name: string; type: string | null; fin: ReturnType<typeof computeFactoryFinancials> }[] = []
  // Who owes the factory / whom it owes, from approved dispatches and deliveries less recorded payments.
  // null until the money-loop tables exist (migration 20261024000001) or when no factory is in scope.
  // True when a factory had more approved captures than the 20,000 the snapshot reads, so its totals are a lower bound.
  let factoryCapped = false
  let factoryMoney: (MoneyReport & { collectedInPeriod: number; paidOutInPeriod: number; topDebtors: { name: string; outstanding: number; days_overdue: number }[] }) | null = null
  if (includeFactory && scopeIds.length > 0) {
    const [{ data: capRows }, { data: countRows }, { data: settingRows }, { data: taggedRows }] = await Promise.all([
      fetchAllRows((a, b) => svc.from('pos_factory_captures')
        .select('location_id, type, product_name, quantity, batch_ref, dispatch_price, param_label, param_value, created_at, approved_at')
        .eq('owner_id', ownerId).eq('status', 'approved').in('location_id', scopeIds)
        .order('created_at', { ascending: true }).order('id').range(a, b)),
      svc.from('pos_stock_adjustments')
        .select('location_id, product_name, counted_qty, created_at')
        .eq('owner_id', ownerId).eq('reason', FACTORY_COUNT_REASON).in('location_id', scopeIds),
      svc.from('pos_factory_cost_settings')
        .select('location_id, staff_per_day, electricity_per_day, overhead, electricity_basis')
        .eq('owner_id', ownerId).in('location_id', scopeIds),
      // Real spend tagged to a factory (all time, to match the all-time unit cost)
      supabase.from('cfo_expenses')
        .select('date, amount, category, location_id')
        .eq('user_id', ownerId).eq('segment', 'factory').lte('date', todayStr).limit(5000),
    ])
    if ((capRows || []).length >= 20000) factoryCapped = true
    // Tagged to one factory → that factory. Tagged 'all factories' (no location) → split equally.
    const actualsBy = new Map<string, FactoryActuals>()
    const actualsFor = (id: string) => {
      let a = actualsBy.get(id)
      if (!a) { a = { labour: {}, electricity: {}, overhead: {} }; actualsBy.set(id, a) }
      return a
    }
    for (const e of (taggedRows || []) as any[]) {
      if (!inFactoryPool(e.category)) continue
      const targets = e.location_id ? [e.location_id as string] : factories.map(f => f.id)
      const month = String(e.date || '').slice(0, 7)
      if (!month || targets.length === 0) continue
      const share = (Number(e.amount) || 0) / targets.length
      for (const t of targets) {
        const a = actualsFor(t)
        const bucket = e.category === 'Payroll' ? a.labour : e.category === 'Utilities' ? a.electricity : a.overhead
        bucket[month] = (bucket[month] || 0) + share
      }
    }
    const settingsBy = new Map((settingRows || []).map((r: any) => [r.location_id as string, r]))
    // Dated rate changes per factory, so a past month keeps the labour/electricity/overhead rates it really had.
    const rateHistory = new Map<string, { from: string; staffPerDay: number; electricityPerDay: number; overhead: number }[]>()
    {
      const { data: hrows, error: herr } = await svc.from('pos_factory_cost_rate_history')
        .select('location_id, effective_from, staff_per_day, electricity_per_day, overhead')
        .eq('owner_id', ownerId).in('location_id', scopeIds).order('effective_from', { ascending: true })
      if (!herr) for (const h of (hrows || []) as any[]) {
        const list = rateHistory.get(h.location_id) || []
        list.push({ from: String(h.effective_from), staffPerDay: Number(h.staff_per_day) || 0, electricityPerDay: Number(h.electricity_per_day) || 0, overhead: Number(h.overhead) || 0 })
        rateHistory.set(h.location_id, list)
      }
    }
    // A branch typed 'other'/unset takes the owner's profile factory type.
    const { data: profRow } = await svc.from('profiles').select('factory_type').eq('id', ownerId).maybeSingle()
    const profileFactoryType = (profRow as any)?.factory_type || null
    for (const f of factories.filter(x => scopeIds.includes(x.id))) {
      const saved: any = settingsBy.get(f.id)
      const effectiveType = resolveEffectiveFactoryType(f.factory_type, profileFactoryType)
      const settings = saved
        ? { configured: true, staffPerDay: Number(saved.staff_per_day), electricityPerDay: Number(saved.electricity_per_day), overhead: Number(saved.overhead), ...(rateHistory.get(f.id)?.length ? { history: rateHistory.get(f.id) } : {}) }
        : factoryCostDefaultsFor(countryCode, effectiveType)
      factoryResults.push({
        id: f.id, name: f.name, type: f.factory_type,
        fin: computeFactoryFinancials(
          // Quantities into one unit before costing (g/tonnes/oil litres → kg; piece counts left out).
          normalizeCaptureUnits(((capRows || []) as FactoryCapture[]).filter(c => c.location_id === f.id) as any[], effectiveType).captures as FactoryCapture[],
          ((countRows || []) as any[]).filter(c => c.location_id === f.id),
          win, Date.now(), settings, effectiveType, actualsBy.get(f.id),
          // Cost per can is worked out over this factory's own cost cycle (default last 28 days), same as its Inventory/Costing tabs.
          parseCycle(saved?.electricity_basis), factoryTimeZone(countryCode),
          // Pack sizes: a bottle is costed by what is in it, not as a whole can.
          await loadPackFormats(svc, f.id, effectiveType)),
      })
    }
  }
  if (includeFactory && scopeIds.length > 0) {
    try {
      const [capQ, payQ, partyQ] = await Promise.all([
        fetchAllRows((a, b) => svc.from('pos_factory_captures')
          .select('id, type, status, location_id, party_id, product_name, quantity, dispatch_price, param_label, param_value, due_date, created_at, approved_at')
          .eq('owner_id', ownerId).eq('status', 'approved').in('type', ['dispatch', 'intake_arrival']).in('location_id', scopeIds)
          .order('created_at', { ascending: true }).order('id').range(a, b)),
        svc.from('pos_factory_payments').select('capture_id, direction, amount, paid_at, location_id').eq('owner_id', ownerId).in('location_id', scopeIds).limit(50000),
        svc.from('pos_factory_parties').select('id, name, phone').eq('owner_id', ownerId),
      ])
      if (!capQ.error && !payQ.error) {
        const tz = factoryTimeZone(countryCode)
        const rep0 = computeMoney((capQ.data || []) as any[], (payQ.data || []) as any[], (partyQ.data || []) as any[], Date.now(), tz)
        const inWin = (iso: string | null) => { const d = String(iso || '').slice(0, 10); return d >= win.start && d <= win.end }
        const sumPaid = (dir: string) => ((payQ.data || []) as any[]).filter(p => p.direction === dir && inWin(p.paid_at)).reduce((a, p) => a + Number(p.amount), 0)
        const byParty = new Map<string, { name: string; outstanding: number; days_overdue: number }>()
        for (const r of rep0.receivables) {
          const k = r.party_id || r.capture_id
          const e = byParty.get(k) || { name: r.party_name || '—', outstanding: 0, days_overdue: 0 }
          e.outstanding += r.outstanding; e.days_overdue = Math.max(e.days_overdue, r.days_overdue)
          byParty.set(k, e)
        }
        factoryMoney = {
          ...rep0,
          collectedInPeriod: Math.round(sumPaid('in')), paidOutInPeriod: Math.round(sumPaid('out')),
          topDebtors: [...byParty.values()].sort((a, b) => b.outstanding - a.outstanding).slice(0, 5).map(d => ({ ...d, outstanding: Math.round(d.outstanding) })),
        }
      }
    } catch (e) { console.error('factory money load failed (CFO continues without it):', e) }
  }
  const factoryFin = mergeFactoryFinancials(factoryResults.map(r => r.fin))

  const overrides = (overridesRow?.overrides || {}) as Record<string, any>
  const monthlyFixedCosts = !expensesAllocated ? 0 :
    overrides.monthly_fixed_costs || overrides.monthlyFixedCosts ||
    Number(params.get('monthly_fixed_costs') || 0)
  const cashBalance =
    overrides.cash_balance || overrides.cashBalance ||
    Number(params.get('cash_balance') || 0)

  // --- Stage 2: Split tracked expenses — supplier purchases → COGS, everything else → fixed costs ---
  const COGS_CATEGORIES = new Set(['Supplier / Stock Purchase'])
  const trackedExpensesTotal = (cfoExpenses || [])
    .filter(e => !COGS_CATEGORIES.has(e.category))
    .reduce((s, e) => s + (e.amount || 0), 0)
  const trackedCogsTotal = (cfoExpenses || [])
    .filter(e => COGS_CATEGORIES.has(e.category))
    .reduce((s, e) => s + (e.amount || 0), 0)

  // --- Stage 1: Build a date→COGS map from POS line items (current period) ---
  const posItemCogsMap = new Map<string, number>()
  for (const tx of posItemRows || []) {
    const date = ((tx as any).created_at || '').split('T')[0]
    if (!date) continue
    const items = (tx as any).pos_items || []
    let txCogs = 0
    for (const it of items) {
      txCogs += (Number(it.qty) || 0) * (Number(it.cost_price) || 0)
    }
    if (txCogs > 0) {
      posItemCogsMap.set(date, (posItemCogsMap.get(date) || 0) + txCogs)
    }
  }

  // --- Aggregate current period ---
  const dailyMap = new Map<string, { revenue: number; cogs: number }>()
  const sourceMap = new Map<string, { revenue: number; cogs: number; orders: number }>()

  for (const r of unified || []) {
    const date = r.record_date
    if (!dailyMap.has(date)) dailyMap.set(date, { revenue: 0, cogs: 0 })
    const d = dailyMap.get(date)!
    const rev = r.gross_revenue || 0
    const cost = r.total_cost || (r.cost_price || 0) * (r.units_sold || 0)
    d.revenue += rev
    d.cogs += cost

    const src = r.source_type || 'unknown'
    if (!sourceMap.has(src)) sourceMap.set(src, { revenue: 0, cogs: 0, orders: 0 })
    const sm = sourceMap.get(src)!
    sm.revenue += rev
    sm.cogs += cost
    sm.orders += 1
  }
  for (const tx of posTx || []) {
    const date = (tx.created_at || '').split('T')[0]
    if (!date) continue
    if (!dailyMap.has(date)) dailyMap.set(date, { revenue: 0, cogs: 0 })
    const posRev = tx.total || 0
    dailyMap.get(date)!.revenue += posRev

    if (!sourceMap.has('pos')) sourceMap.set('pos', { revenue: 0, cogs: 0, orders: 0 })
    const posSource = sourceMap.get('pos')!
    posSource.revenue += posRev
    posSource.orders += 1
  }
  // Inject POS COGS once per date (not once per transaction — avoids double-counting)
  for (const [date, cogs] of posItemCogsMap.entries()) {
    if (!dailyMap.has(date)) dailyMap.set(date, { revenue: 0, cogs: 0 })
    dailyMap.get(date)!.cogs += cogs
  }
  // Set total POS COGS on sourceMap in one pass
  const totalPosItemCogs = Array.from(posItemCogsMap.values()).reduce((s, c) => s + c, 0)
  if (sourceMap.has('pos')) sourceMap.get('pos')!.cogs = totalPosItemCogs

  // Factory dispatch revenue + dated production cost (see lib/factory-financials.ts)
  for (const [date, v] of factoryFin.daily.entries()) {
    if (!dailyMap.has(date)) dailyMap.set(date, { revenue: 0, cogs: 0 })
    const d = dailyMap.get(date)!
    d.revenue += v.revenue
    d.cogs += v.cogs
  }
  if (factoryFin.revenue > 0 || factoryFin.cogs > 0) {
    sourceMap.set('factory', { revenue: factoryFin.revenue, cogs: factoryFin.cogs, orders: factoryFin.dispatches })
  }

  const dailyData = Array.from(dailyMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, v]) => ({ date, ...v }))

  const totalRevenue = dailyData.reduce((s, d) => s + d.revenue, 0)
  // Only add expense-tracked COGS when POS has no cost-price data — prevents double-counting
  // for merchants whose POS already records COGS via product cost prices.
  const totalPosCogs = dailyData.reduce((s, d) => s + d.cogs, 0)
  const totalCogs = totalPosCogs > 0 ? totalPosCogs : totalPosCogs + trackedCogsTotal
  // (totalPosItemCogs is used above for sourceMap only — totalPosCogs includes all COGS sources)
  const periodDays = Math.max(daysBetween(start, end), 1)
  // Stage 2: fixed costs = overhead estimate (pro-rated) + non-COGS tracked expenses
  const overheadForPeriod = (monthlyFixedCosts / 30) * periodDays
  const fixedCostsForPeriod = overheadForPeriod + trackedExpensesTotal
  const grossProfit = totalRevenue - totalCogs
  const netProfit = grossProfit - fixedCostsForPeriod
  const grossMarginPct = totalRevenue > 0 ? (grossProfit / totalRevenue) * 100 : 0
  const netMarginPct = totalRevenue > 0 ? (netProfit / totalRevenue) * 100 : 0

  // --- Aggregate comparison period ---
  let compRevenue = 0, compCogs = 0
  for (const r of unifiedComp || []) {
    compRevenue += r.gross_revenue || 0
    compCogs += r.total_cost || (r.cost_price || 0) * (r.units_sold || 0)
  }
  for (const tx of posTxComp || []) {
    compRevenue += tx.total || 0
  }
  compRevenue += factoryFin.compRevenue
  // Add comparison-period POS COGS from line items (mirrors current-period logic)
  let compPosCogs = 0
  for (const tx of posItemsComp || []) {
    for (const it of (tx as any).pos_items || []) {
      compPosCogs += (Number(it.qty) || 0) * (Number(it.cost_price) || 0)
    }
  }
  // Comparison-period tracked expenses — split same way as current period
  const compTrackedExpensesTotal = (cfoExpensesComp || [])
    .filter(e => !COGS_CATEGORIES.has(e.category))
    .reduce((s: number, e: any) => s + (e.amount || 0), 0)
  const compTrackedCogsTotal = (cfoExpensesComp || [])
    .filter(e => COGS_CATEGORIES.has(e.category))
    .reduce((s: number, e: any) => s + (e.amount || 0), 0)
  // Use POS COGS if available, else fall back to unified_data COGS + expense-tracked COGS
  compCogs = compPosCogs + factoryFin.compCogs > 0 ? compPosCogs + factoryFin.compCogs : compCogs + compTrackedCogsTotal
  const compGrossProfit = compRevenue - compCogs
  const compPeriodDays = Math.max(daysBetween(compStart, compEnd), 1)
  // Include comparison-period tracked expenses so net profit comparison is apples-to-apples
  const compFixed = (monthlyFixedCosts / 30) * compPeriodDays + compTrackedExpensesTotal
  const compNetProfit = compGrossProfit - compFixed
  const compGrossMarginPct = compRevenue > 0 ? (compGrossProfit / compRevenue) * 100 : 0

  // --- Inventory metrics (table is 'inventory', fields: sale_price, stock_qty) ---
  const products = posProducts || []
  const totalProducts = products.length
  const lowOrOos = products.filter(p => {
    const threshold = p.low_stock_threshold || 5
    return (p.stock_qty || 0) <= threshold
  }).length
  const retailInventoryAtCost = products.reduce((s, p) => s + ((p.cost_price || 0) * (p.stock_qty || 0)), 0)
  const inventoryValueAtCost = retailInventoryAtCost + factoryFin.stockValue
  const inventoryValueAtRetail = products.reduce((s, p) => s + ((p.sale_price || 0) * (p.stock_qty || 0)), 0)
  const stockoutRate = totalProducts > 0 ? (lowOrOos / totalProducts) * 100 : 0

  // --- Cash runway ---
  const dailyFixed = (overheadForPeriod + trackedExpensesTotal) / periodDays
  const dailyNetBurn = (totalRevenue / periodDays) - (totalCogs / periodDays) - dailyFixed
  // dailyTotalCosts = all spending regardless of revenue (COGS + fixed overhead + tracked expenses)
  const dailyTotalCosts = (totalCogs / periodDays) + dailyFixed
  let runwayMonths: number | null = null
  let runwayStatus: 'critical' | 'warning' | 'healthy' | 'strong' | 'unknown' = 'unknown'
  if (cashBalance > 0 && dailyTotalCosts > 0) {
    if (dailyNetBurn < 0) {
      // Burning cash: runway = balance / net burn rate
      const runwayDays = cashBalance / Math.abs(dailyNetBurn)
      runwayMonths = Math.round((runwayDays / 30) * 10) / 10
    } else {
      // Profitable: show conservative "zero-revenue survival" runway = balance / total costs
      const runwayDays = cashBalance / dailyTotalCosts
      runwayMonths = Math.round((runwayDays / 30) * 10) / 10
    }
    if (runwayMonths <= 1) runwayStatus = 'critical'
    else if (runwayMonths <= 3) runwayStatus = 'warning'
    else if (runwayMonths <= 6) runwayStatus = 'healthy'
    else runwayStatus = 'strong'
  } else if (cashBalance <= 0) {
    runwayStatus = 'unknown'
  } else {
    runwayStatus = 'strong'
  }

  // --- Alerts ---
  const alerts: Array<{ type: string; severity: 'critical' | 'warning' | 'info'; message: string; tab?: string }> = []

  const revChangePct = compRevenue > 0 ? ((totalRevenue - compRevenue) / compRevenue) * 100 : 0
  if (revChangePct < -20) {
    alerts.push({ type: 'revenue_cliff', severity: 'critical', message: `Revenue down ${Math.abs(Math.round(revChangePct))}% vs prior period`, tab: 'pnl' })
  }
  if (grossMarginPct > 0 && compGrossMarginPct > 0 && (compGrossMarginPct - grossMarginPct) > 5) {
    alerts.push({ type: 'margin_erosion', severity: 'warning', message: `Gross margin dropped from ${compGrossMarginPct.toFixed(1)}% to ${grossMarginPct.toFixed(1)}%`, tab: 'margins' })
  }
  if (runwayStatus === 'critical') {
    alerts.push({ type: 'cash_danger', severity: 'critical', message: `Cash runway under ${runwayMonths} months at current burn`, tab: 'cashflow' })
  }
  if (stockoutRate > 50) {
    alerts.push({ type: 'stockout', severity: 'warning', message: `${Math.round(stockoutRate)}% of products are low or out of stock (${lowOrOos} of ${totalProducts})`, tab: 'inventory' })
  }
  if (netProfit < 0 && totalRevenue > 0) {
    alerts.push({ type: 'net_loss', severity: 'critical', message: `Operating at a net loss of ${sym}${Math.abs(Math.round(netProfit)).toLocaleString()} this period`, tab: 'pnl' })
  }

  // --- KPI cards ---
  const pctChange = (curr: number, prev: number) => prev > 0 ? Math.round(((curr - prev) / prev) * 100) : null

  // Sparkline: cumulative daily values for trend visualization
  const revenueSparkline = dailyData.map(d => d.revenue)
  const grossProfitSparkline = dailyData.map(d => d.revenue - d.cogs)
  const netSparkline = dailyData.map(d => d.revenue - d.cogs - dailyFixed)

  const kpis = [
    {
      key: 'revenue',
      label: 'Revenue',
      value: totalRevenue,
      change: pctChange(totalRevenue, compRevenue),
      status: revChangePct >= 5 ? 'green' : revChangePct >= 0 ? 'yellow' : 'red',
      sparkline: revenueSparkline,
    },
    {
      key: 'gross_profit',
      label: 'Gross Profit',
      value: grossProfit,
      subValue: `${grossMarginPct.toFixed(1)}% margin`,
      change: pctChange(grossProfit, compGrossProfit),
      status: grossMarginPct >= 35 ? 'green' : grossMarginPct >= 20 ? 'yellow' : 'red',
      sparkline: grossProfitSparkline,
    },
    {
      key: 'net_profit',
      label: 'Net Profit',
      value: netProfit,
      subValue: `${netMarginPct.toFixed(1)}% of revenue`,
      change: pctChange(netProfit, compNetProfit),
      status: netProfit >= 0 ? 'green' : 'red',
      sparkline: netSparkline,
    },
    {
      key: 'cash_runway',
      label: 'Cash Runway',
      value: runwayMonths,
      valueLabel: runwayMonths != null ? `${runwayMonths} mo` : 'Set balance',
      status: runwayStatus === 'strong' ? 'green' : runwayStatus === 'healthy' ? 'green' : runwayStatus === 'warning' ? 'yellow' : runwayStatus === 'critical' ? 'red' : 'gray',
    },
    {
      key: 'inventory',
      label: 'Inventory Value',
      value: inventoryValueAtCost,
      subValue: `${totalProducts} products · ${lowOrOos} low/OOS`,
      status: stockoutRate < 30 ? 'green' : stockoutRate < 50 ? 'yellow' : 'red',
    },
    {
      key: 'health',
      label: 'Health Score',
      value: latestHealth?.score ?? null,
      valueLabel: latestHealth?.score != null ? `${latestHealth.score}/100` : '—',
      subValue: latestHealth?.label || '',
      status: (latestHealth?.score ?? 0) >= 65 ? 'green' : (latestHealth?.score ?? 0) >= 45 ? 'yellow' : 'red',
    },
  ]

  // --- Per-source breakdown ---
  const sourceBreakdown = Array.from(sourceMap.entries())
    .map(([source, d]) => ({
      source,
      label: SOURCE_LABELS[source] || source.charAt(0).toUpperCase() + source.slice(1).replace(/_/g, ' '),
      revenue: Math.round(d.revenue),
      cogs: Math.round(d.cogs),
      gross_profit: Math.round(d.revenue - d.cogs),
      margin_pct: d.revenue > 0 ? Math.round(((d.revenue - d.cogs) / d.revenue) * 100) : 0,
      orders: d.orders,
      pct_of_total: totalRevenue > 0 ? Math.round((d.revenue / totalRevenue) * 100) : 0,
    }))
    .sort((a, b) => b.revenue - a.revenue)

  // --- Logistics / Track17 ---
  const activeShipments = shipments || []
  const inTransitCount = activeShipments.length
  const inTransitValue = activeShipments.reduce((s, sh) => s + (sh.total_value || 0), 0)
  const delayedShipments = activeShipments.filter(sh => (sh.delay_days || 0) > 0)
  const delayedCount = delayedShipments.length
  const delayedValue = delayedShipments.reduce((s, sh) => s + (sh.total_value || 0), 0)
  const totalFinancingCost = activeShipments.reduce((s, sh) => s + (sh.financial_impact || 0), 0)
  const avgDeliveryDays = activeShipments.length > 0
    ? Math.round(activeShipments.reduce((s, sh) => s + (sh.working_capital_days || 0), 0) / activeShipments.length)
    : 0
  const atRiskCount = activeShipments.filter(sh => sh.is_at_risk).length

  // --- Receivables / Payables totals ---
  const receivableItems = receivables || []
  // The owner's hand-entered tracker plus what the factory's own records say is owed. (An owner who also keeps a
  // factory customer in the manual tracker would see that debt twice — the Receivables screen says so.)
  const totalReceivables = receivableItems.filter(r => r.type === 'receivable').reduce((s, r) => s + (r.amount || 0), 0) + (factoryMoney?.arTotal || 0)
  const totalPayables = receivableItems.filter(r => r.type === 'payable').reduce((s, r) => s + (r.amount || 0), 0) + (factoryMoney?.apTotal || 0)
  const overdueReceivables = receivableItems.filter(r => r.type === 'receivable' && r.status !== 'current').reduce((s, r) => s + (r.amount || 0), 0) + (factoryMoney?.arOverdue || 0)

  // --- Daily chart data ---
  const chartData = dailyData.map(d => ({
    date: d.date,
    revenue: Math.round(d.revenue),
    cogs: Math.round(d.cogs),
    fixed: Math.round(dailyFixed),
    net: Math.round(d.revenue - d.cogs - dailyFixed),
  }))

  // --- Stage 1b + 2b: Build month→COGS map from POS line items (6-month) ---
  const posItems6mCogsMap = new Map<string, number>()
  for (const tx of posItems6m || []) {
    const month = ((tx as any).created_at || '').slice(0, 7)
    if (!month) continue
    const items = (tx as any).pos_items || []
    for (const it of items) {
      const cogs = (Number(it.qty) || 0) * (Number(it.cost_price) || 0)
      if (cogs > 0) posItems6mCogsMap.set(month, (posItems6mCogsMap.get(month) || 0) + cogs)
    }
  }

  // Build month→tracked expenses map (6-month), split by category
  const expensesMonthMap = new Map<string, number>()   // fixed costs
  const cogsExpensesMonthMap = new Map<string, number>() // supplier purchases → COGS
  for (const e of cfoExpenses6m || []) {
    const month = (e.date || '').slice(0, 7)
    if (!month) continue
    if (COGS_CATEGORIES.has(e.category)) {
      cogsExpensesMonthMap.set(month, (cogsExpensesMonthMap.get(month) || 0) + (e.amount || 0))
    } else {
      expensesMonthMap.set(month, (expensesMonthMap.get(month) || 0) + (e.amount || 0))
    }
  }

  // --- pnl_monthly: 6-month P&L aggregation ---
  const monthlyMap = new Map<string, { revenue: number; cogs: number }>()
  for (const r of unified6m || []) {
    const month = (r.record_date || '').slice(0, 7) // YYYY-MM
    if (!month) continue
    if (!monthlyMap.has(month)) monthlyMap.set(month, { revenue: 0, cogs: 0 })
    const m = monthlyMap.get(month)!
    m.revenue += r.gross_revenue || 0
    m.cogs += r.total_cost || (r.cost_price || 0) * (r.units_sold || 0)
  }
  for (const tx of posTx6m || []) {
    const month = (tx.created_at || '').slice(0, 7)
    if (!month) continue
    if (!monthlyMap.has(month)) monthlyMap.set(month, { revenue: 0, cogs: 0 })
    // Stage 1b: add POS COGS for this month
    monthlyMap.get(month)!.revenue += tx.total || 0
  }
  // Inject POS COGS into monthly map
  for (const [month, cogs] of posItems6mCogsMap.entries()) {
    if (!monthlyMap.has(month)) monthlyMap.set(month, { revenue: 0, cogs: 0 })
    monthlyMap.get(month)!.cogs += cogs
  }

  for (const [month, v] of factoryFin.monthly.entries()) {
    if (!monthlyMap.has(month)) monthlyMap.set(month, { revenue: 0, cogs: 0 })
    const m = monthlyMap.get(month)!
    m.revenue += v.revenue
    m.cogs += v.cogs
  }

  const pnlMonthly = Array.from(monthlyMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([month, v]) => {
      const rev = Math.round(v.revenue)
      const cogsSales = Math.round(v.cogs)
      const monthCogs = cogsExpensesMonthMap.get(month) || 0
      // Same rule: only use expense COGS when POS has no cost-price data for this month
      const cogs = cogsSales > 0 ? cogsSales : cogsSales + monthCogs
      const gp = rev - cogs
      // Stage 2b: fixed = overhead estimate + non-COGS tracked expenses for this month
      const monthExpenses = expensesMonthMap.get(month) || 0
      const fixed = Math.round(monthlyFixedCosts + monthExpenses)
      const net = gp - fixed
      return {
        month,
        revenue: rev,
        cogs,
        fixed,
        net,
        gross_margin_pct: rev > 0 ? Math.round((gp / rev) * 1000) / 10 : 0,
        net_margin_pct: rev > 0 ? Math.round((net / rev) * 1000) / 10 : 0,
      }
    })

  // --- margin_by_product: per-product margin from BOTH ecommerce (unified_data)
  //     and POS (pos_items) sales, so real POS products appear alongside any
  //     ecommerce sales. Zero-sales catalog entries (e.g. unsold demo-store
  //     products synced from a connected Shopify store) are filtered out below. ---
  const productMap = new Map<string, { category: string; revenue: number; cogs: number; units: number }>()
  for (const r of unified || []) {
    const name = r.product_name || 'Unknown'
    if (!productMap.has(name)) productMap.set(name, { category: r.category || '', revenue: 0, cogs: 0, units: 0 })
    const p = productMap.get(name)!
    p.revenue += r.gross_revenue || 0
    p.cogs += r.total_cost || (r.cost_price || 0) * (r.units_sold || 0)
    p.units += r.units_sold || 0
    if (!p.category && r.category) p.category = r.category
  }
  // Merge POS line-item sales
  for (const tx of posItemRows || []) {
    const items = (tx as any).pos_items || []
    for (const it of items) {
      const name = it.name || 'Unknown'
      const qty = Number(it.qty) || 0
      const unitPrice = Number(it.unit_price) || 0
      const costPrice = Number(it.cost_price) || 0
      if (!productMap.has(name)) productMap.set(name, { category: 'POS', revenue: 0, cogs: 0, units: 0 })
      const p = productMap.get(name)!
      p.revenue += qty * unitPrice
      p.cogs += qty * costPrice
      p.units += qty
    }
  }
  for (const [name, f] of factoryFin.products.entries()) {
    if (!productMap.has(name)) productMap.set(name, { category: 'Factory', revenue: 0, cogs: 0, units: 0 })
    const p = productMap.get(name)!
    p.revenue += f.revenue; p.cogs += f.cogs; p.units += f.units
  }
  const marginByProduct = Array.from(productMap.entries())
    // Drop pure catalog noise: products that neither earned revenue nor sold a unit
    .filter(([, p]) => p.revenue > 0 || p.units > 0)
    .map(([name, p]) => ({
      name,
      category: p.category,
      revenue: Math.round(p.revenue),
      cogs: Math.round(p.cogs),
      margin_pct: p.revenue > 0 ? Math.round(((p.revenue - p.cogs) / p.revenue) * 1000) / 10 : 0,
      units: p.units,
      contribution: totalRevenue > 0 ? Math.round((p.revenue / totalRevenue) * 1000) / 10 : 0,
    }))
    .sort((a, b) => b.revenue - a.revenue)
    .slice(0, 50)

  // --- receivables_aging ---
  const receivablesAging = { current: 0, overdue_30: 0, overdue_60: 0, overdue_90: 0 }
  for (const r of receivableItems) {
    if (r.type !== 'receivable') continue
    const amt = r.amount || 0
    if (r.status === 'current') receivablesAging.current += amt
    else if (r.status === 'overdue_30') receivablesAging.overdue_30 += amt
    else if (r.status === 'overdue_60') receivablesAging.overdue_60 += amt
    else if (r.status === 'overdue_90') receivablesAging.overdue_90 += amt
  }
  if (factoryMoney) for (const k of ['current', 'overdue_30', 'overdue_60', 'overdue_90'] as const) receivablesAging[k] += factoryMoney.aging[k]
  receivablesAging.current = Math.round(receivablesAging.current)
  receivablesAging.overdue_30 = Math.round(receivablesAging.overdue_30)
  receivablesAging.overdue_60 = Math.round(receivablesAging.overdue_60)
  receivablesAging.overdue_90 = Math.round(receivablesAging.overdue_90)

  // --- daily_cashflow ---
  const dailyCashflow = dailyData.map(d => ({
    date: d.date,
    inflow: Math.round(d.revenue),
    outflow: Math.round(d.cogs + dailyFixed),
    net: Math.round(d.revenue - d.cogs - dailyFixed),
  }))

  return {
    period: { start, end, compStart, compEnd, key: periodKey },
    segment: {
      key: segment,
      factory_id: factoryParam || null,
      expenses_allocated: expensesAllocated,
      // Dispatches in the period still waiting for an approver to set dispatch_price (not in revenue)
      unpriced_dispatches: factoryFin.unpricedDispatches,
      factory_stock_value: Math.round(factoryFin.stockValue),
      factory_data_capped: factoryCapped,
      // Finished goods and raw material written off as wastage in the period, valued at cost (not inside COGS)
      factory_wastage_value: Math.round(factoryFin.wastageValue),
      // Factory sales in the period at the day they were approved (the cash flow chart counts sales this way, not when paid)
      factory_revenue: Math.round(factoryFin.revenue),
      // Cash side of the factory: owed to it, owed by it, and what actually moved in the period.
      factory_money: factoryMoney ? {
        ar: Math.round(factoryMoney.arTotal), ap: Math.round(factoryMoney.apTotal),
        ar_overdue: Math.round(factoryMoney.arOverdue), ap_overdue: Math.round(factoryMoney.apOverdue),
        collected_in_period: factoryMoney.collectedInPeriod, paid_out_in_period: factoryMoney.paidOutInPeriod,
        top_debtors: factoryMoney.topDebtors,
      } : null,
      // How each factory's COGS was worked out (pool, unit cost, assumptions, anything missing)
      factory_costs: factoryResults.map(r => ({ location_id: r.id, name: r.name, type: r.type, ...r.fin.cost })),
    },
    factories: factories.map(f => ({ id: f.id, name: f.name, type: f.factory_type })),
    currency_symbol: sym,
    country_code: countryCode,
    kpis,
    alerts,
    chart: chartData,
    totals: {
      revenue: Math.round(totalRevenue),
      cogs: Math.round(totalCogs),
      gross_profit: Math.round(grossProfit),
      fixed_costs: Math.round(fixedCostsForPeriod),
      net_profit: Math.round(netProfit),
      gross_margin_pct: Math.round(grossMarginPct * 10) / 10,
      net_margin_pct: Math.round(netMarginPct * 10) / 10,
    },
    comparison: {
      revenue: Math.round(compRevenue),
      cogs: Math.round(compCogs),
      gross_profit: Math.round(compGrossProfit),
      net_profit: Math.round(compNetProfit),
      gross_margin_pct: Math.round(compGrossMarginPct * 10) / 10,
    },
    inventory: {
      total_products: totalProducts,
      low_or_oos: lowOrOos,
      stockout_rate: Math.round(stockoutRate),
      value_at_cost: Math.round(inventoryValueAtCost),
      value_at_retail: Math.round(inventoryValueAtRetail),
    },
    cash: {
      balance: cashBalance,
      monthly_fixed: monthlyFixedCosts,           // overhead estimate only (for Scenario Planner base)
      monthly_fixed_total: (() => {
        // Use average of completed months' fixed costs from pnl_monthly for a stable monthly rate
        const currentMonth = now.toISOString().slice(0, 7)
        const completed = pnlMonthly.filter(m => m.month < currentMonth && m.fixed > 0)
        if (completed.length > 0) {
          return Math.round(completed.reduce((s, m) => s + m.fixed, 0) / completed.length)
        }
        return Math.round(monthlyFixedCosts + trackedExpensesTotal)
      })(),
      tracked_expenses_total: Math.round(trackedExpensesTotal),
      runway_months: runwayMonths,
      runway_status: runwayStatus,
      daily_net_burn: Math.round(dailyNetBurn * 100) / 100,
    },
    data_quality: {
      days_with_data: dailyData.length,
      has_ecommerce: (unified?.length || 0) > 0,
      has_pos: (posTx?.length || 0) > 0,
      // The row queries are capped (5,000 per window); at the cap, totals are a lower bound
      truncated: (posTx?.length || 0) >= 5000 || (unified?.length || 0) >= 5000 || (posItemRows?.length || 0) >= 5000,
      has_factory: factoryFin.revenue > 0 || factoryFin.cogs > 0,
      has_shipments: inTransitCount > 0,
    },
    source_breakdown: sourceBreakdown,
    logistics: {
      in_transit_count: inTransitCount,
      in_transit_value: Math.round(inTransitValue),
      delayed_count: delayedCount,
      delayed_value: Math.round(delayedValue),
      at_risk_count: atRiskCount,
      financing_cost: Math.round(totalFinancingCost),
      avg_delivery_days: avgDeliveryDays,
    },
    receivables_summary: {
      total_receivables: Math.round(totalReceivables),
      total_payables: Math.round(totalPayables),
      overdue_receivables: Math.round(overdueReceivables),
    },
    pnl_by_source: sourceBreakdown,
    pnl_monthly: pnlMonthly,
    margin_by_product: marginByProduct,
    margin_by_channel: sourceBreakdown,
    receivables_aging: receivablesAging,
    daily_cashflow: dailyCashflow,
  }
}

function daysBetween(a: string, b: string): number {
  return Math.ceil((new Date(b).getTime() - new Date(a).getTime()) / 86400000) + 1
}

