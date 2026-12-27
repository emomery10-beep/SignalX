// Factory revenue / COGS / stock value for the CFO section.
//
// Factory sales are approved `dispatch` captures priced by an approver
// (`dispatch_price`, per unit) — they never pass through pos_transactions, so
// the CFO snapshot cannot see them without this.
//
// Cost model — weighted-average cost of goods SOLD, with a byproduct credit:
//
//   pool        = raw material fed × weighted purchase price per kg
//               + electricity (per working day)
//               + labour      (per working day)
//               + overhead    (monthly amount ÷ 26 working days × working days)
//   unit cost   = pool ÷ finished cans produced
//   COGS        = cans dispatched in the period × unit cost
//
// Worked example: 1,000 kg copra @170 → 35 cans @6,000. Pool 170,000 + 1,355
// power + 2,400 labour = 173,755 → 4,964/can → profit 36,245 (17.3%).
// Byproduct (cake/waste) sales are revenue with zero cost — they are the
// "credit": selling cake raises profit by exactly what it earns. They must NOT
// also be netted off the cost per can, or they would help twice. Seed fed but
// not yet sold stays in stock value, not COGS. Works for any factory type —
// products are recognised by role (raw / finished jerrycan / byproduct), not
// by sesame-specific names.
//
// Unit cost is one average over all history up to today, applied to every
// period, so a past month's COGS can move slightly as new production lands.
//
// Dispatches without a dispatch_price yet are NOT valued — they are counted in
// `unpricedDispatches` so the UI can say revenue is awaiting approver pricing
// rather than inventing a figure.
import { computeFactoryStock, computeGenericStock, foldPackCaptures, canonProductKey, coconutChain, copraCostPerKg, type StockCapture, type StockCount } from '@/lib/factory-stock'
import { getCostingProfile, isPackagedName, isByproductName } from '@/lib/factory-costing-profiles'
import { WORKING_DAYS_PER_MONTH } from '@/lib/factory-cost-defaults'
import { computeCycleUnitCost, stockRoleOf, type FactoryCycle } from '@/lib/factory-unit-cost'
import { matchFormat, matchPackName, type PackFormatRow } from '@/lib/factory-pack-formats'
import { dayOfInZone, DEFAULT_FACTORY_TZ } from '@/lib/factory-time'

export interface FactoryCapture extends StockCapture {
  location_id?: string | null
  approved_at?: string | null
  dispatch_price?: number | string | null
}

export interface FactoryWindow {
  start: string        // YYYY-MM-DD inclusive
  end: string
  compStart: string
  compEnd: string
  monthlyFrom: string  // 6-month P&L window
  monthlyTo: string
}

// Editable per-factory assumptions. Starting values are country-specific and
// live in lib/factory-cost-defaults.ts (only Kenya is pre-filled). `configured`
// false = labour/electricity not entered yet, so they are excluded from cost
// and the result is flagged incomplete rather than silently using another
// country's rates.
export interface FactoryCostSettings {
  configured: boolean
  /** Dated rate changes, oldest first (see lib/factory-unit-cost CostRateRow). */
  history?: { from: string; staffPerDay: number; electricityPerDay: number; overhead: number }[]
  staffPerDay: number
  electricityPerDay: number
  overhead: number
}
const NO_SETTINGS: FactoryCostSettings = { configured: false, staffPerDay: 0, electricityPerDay: 0, overhead: 0 }

interface Bucket { revenue: number; cogs: number }

/** Money actually spent (expenses tagged to this factory), by month 'YYYY-MM'. A month with an
 *  actual amount uses it instead of the per-day estimate for that category. */
export interface FactoryActuals {
  labour: Record<string, number>       // Payroll
  electricity: Record<string, number>  // Utilities
  overhead: Record<string, number>     // Rent, supplies, repairs, other (not Equipment / stock purchases)
}
export type CostSource = 'actual' | 'estimate' | 'mixed'

export interface FactoryCostBreakdown {
  rawKgFed: number
  rawCostPerKg: number
  material: number
  workingDays: number
  electricity: number
  labour: number
  overhead: number
  byproductCredit: number   // byproduct (waste/cake) sales to date — informational, already counted as revenue
  pool: number
  cansProduced: number
  unitCost: number          // per finished can = pool ÷ cans produced (byproduct sales are revenue, not netted here)
  complete: boolean         // false when raw price, cans, or labour/electricity settings are missing → COGS understated
  missing: string[]         // which inputs are missing, e.g. ['labour_electricity_rates']
  assumptions: FactoryCostSettings
  sources: { labour: CostSource; electricity: CostSource; overhead: CostSource }
  /** Set when cost per can was worked out over the factory's cost cycle (see lib/factory-unit-cost). */
  /** Cost per unit by finished product (lower-cased name) when shared cost was split by sales value. */
  perProduct?: Record<string, number>
  cycle?: { from: string; to: string; days: number; chargedDays: number; basis: 'cycle' | 'all_time'; cakeCredit: number; cakeKg: number; cakePricePerKg: number }
}

export interface FactoryFinancials {
  daily: Map<string, Bucket>
  monthly: Map<string, Bucket>
  products: Map<string, { revenue: number; cogs: number; units: number }>
  revenue: number
  cogs: number
  compRevenue: number
  compCogs: number
  dispatches: number
  unpricedDispatches: number
  unpricedQty: number
  stockValue: number
  /** Value of finished goods and raw material written off as wastage in the period (informational: not in COGS). */
  wastageValue: number
  cost: FactoryCostBreakdown
}

const num = (v: unknown) => Number(v) || 0
const within = (d: string, from: string, to: string) => d !== '' && d >= from && d <= to
const lower = (c: StockCapture) => (c.product_name || '').toLowerCase()

const legacyIsCan = (c: StockCapture) => /jerry\s?can|mtungi|matungi/.test(lower(c))
const legacyIsByproduct = (c: StockCapture) => /waste|cake|husk|shell|chaff/.test(lower(c))
const PRODUCTION_TYPES = new Set(['intake_feed', 'intake', 'output', 'packaging', 'wastage'])

const isSunday = (day: string) => new Date(day + 'T00:00:00Z').getUTCDay() === 0

function add(map: Map<string, Bucket>, key: string, revenue: number, cogs: number) {
  const b = map.get(key) || { revenue: 0, cogs: 0 }
  b.revenue += revenue
  b.cogs += cogs
  map.set(key, b)
}

const emptyCost = (a: FactoryCostSettings): FactoryCostBreakdown => ({
  rawKgFed: 0, rawCostPerKg: 0, material: 0, workingDays: 0, electricity: 0, labour: 0, overhead: 0,
  byproductCredit: 0, pool: 0, cansProduced: 0, unitCost: 0, complete: true, missing: [], assumptions: a, sources: { labour: 'estimate', electricity: 'estimate', overhead: 'estimate' }, // no activity → nothing to cost, nothing to warn about
})

export function computeFactoryFinancials(
  rawCaptures: FactoryCapture[],
  counts: StockCount[],
  w: FactoryWindow,
  now: number = Date.now(),
  settings: FactoryCostSettings = NO_SETTINGS,
  // The factory's type decides what counts as a finished unit and a by-product
  // (cans for oil, bottles for water, plain units elsewhere). Omitted = the
  // legacy jerrycan/waste name rules.
  factoryType?: string | null,
  // Tagged expenses (real spend). Where a month has one, it replaces the estimate.
  actuals?: FactoryActuals,
  // The factory's cost cycle (last N days, or a date range). When given, cost per can is worked out over that
  // cycle — the same calculation the Factory Inventory and Costing tabs use — instead of one all-history average.
  cycle?: FactoryCycle,
  // The factory's own clock (see lib/factory-time). Every day bucket below is a day on that clock.
  tz: string = DEFAULT_FACTORY_TZ,
  // The factory's pack formats: a 500 ml bottle is costed as 500 ml of oil plus its packaging, not as a whole 20 L can.
  formats: PackFormatRow[] = [],
): FactoryFinancials {
  // Packs logged against the bulk oil are jerrycans — the same fold the Inventory tab uses, so stock, cost and
  // revenue all count the same cans.
  const captures = foldPackCaptures(rawCaptures as any[]) as FactoryCapture[]
  const dayOf = (iso?: string | null) => (iso ? dayOfInZone(new Date(iso).getTime(), tz) : '')
  const profile = factoryType === undefined ? null : getCostingProfile(factoryType)
  const liveFormats = formats.filter(f => !f.superseded_at)
  const isCan = (c: StockCapture): boolean => profile
    ? (isPackagedName(profile, c.product_name) && !isByproductName(profile, c.product_name)) ||
      // A packaging capture is a finished unit whatever its product is called.
      (c.type === 'packaging' && !isByproductName(profile, c.product_name)) ||
      // A carton / multi-pack the factory defined is a finished pack whatever it is called.
      (liveFormats.length > 0 && !isByproductName(profile, c.product_name) && matchPackName(liveFormats, c.product_name) !== null)
    : legacyIsCan(c)
  const isByproduct = (c: StockCapture): boolean => profile ? isByproductName(profile, c.product_name) : legacyIsByproduct(c)
  const out: FactoryFinancials = {
    daily: new Map(), monthly: new Map(), products: new Map(),
    revenue: 0, cogs: 0, compRevenue: 0, compCogs: 0,
    dispatches: 0, unpricedDispatches: 0, unpricedQty: 0, stockValue: 0, wastageValue: 0,
    cost: emptyCost(settings),
  }
  if (captures.length === 0) return out

  // ── Raw material fed + weighted purchase price ────────────────────────────
  // Legacy `intake` (pre-dates the arrival/feed split) means a delivery until
  // the first intake_feed was ever recorded, then feed — same rule as lib/factory-stock.
  const firstFeed = captures
    .filter(c => c.type === 'intake_feed' && c.created_at)
    .reduce((m, c) => Math.min(m, new Date(c.created_at!).getTime()), Infinity)
  let pricedCost = 0, pricedKg = 0, fedKg = 0
  for (const c of captures) {
    const q = num(c.quantity)
    if (q <= 0) continue
    if (c.type === 'intake_arrival' && c.param_label === 'intake_price_per_kg' && num(c.param_value) > 0) {
      pricedCost += num(c.param_value) * q
      pricedKg += q
    }
    const legacyFeed = c.type === 'intake' && c.created_at && new Date(c.created_at).getTime() >= firstFeed
    if (c.type === 'intake_feed' || legacyFeed) fedKg += q
  }
  const rawCostPerKg = pricedKg > 0 ? pricedCost / pricedKg : 0
  // Each raw material at its OWN purchase price (a kg of whole coconut is not a kg of copra); the overall average
  // only where a product was never priced.
  const priceByKey = new Map<string, { cost: number; kg: number }>()
  for (const c of captures) {
    if (c.type === 'intake_arrival' && c.param_label === 'intake_price_per_kg' && num(c.param_value) > 0 && num(c.quantity) > 0) {
      const k = canonProductKey(c.product_name); const e = priceByKey.get(k) || { cost: 0, kg: 0 }
      e.cost += num(c.param_value) * num(c.quantity); e.kg += num(c.quantity); priceByKey.set(k, e)
    }
  }
  const nutChain = coconutChain(captures as any[], counts as any[])
  const nutPx = nutChain ? priceByKey.get(nutChain.nutKey) : undefined
  const blendedCopra = copraCostPerKg(nutChain, nutPx && nutPx.kg > 0 ? nutPx.cost / nutPx.kg : 0)
  const priceFor = (name?: string | null) => {
    if (blendedCopra && canonProductKey(name) === 'copra') return blendedCopra
    const e = priceByKey.get(canonProductKey(name)); return e && e.kg > 0 ? e.cost / e.kg : rawCostPerKg
  }
  let fedCost = 0
  for (const c of captures) {
    const legacyFeed = c.type === 'intake' && c.created_at && new Date(c.created_at).getTime() >= firstFeed
    if ((c.type === 'intake_feed' || legacyFeed) && num(c.quantity) > 0) fedCost += num(c.quantity) * priceFor(c.product_name)
  }

  // ── Working days (Nairobi, Sundays excluded) ──────────────────────────────
  const activeDays = new Set<string>()
  for (const c of captures) {
    if (c.created_at && c.type && PRODUCTION_TYPES.has(c.type)) {
      const d = dayOfInZone(new Date(c.created_at).getTime(), tz)
      if (!isSunday(d)) activeDays.add(d)
    }
  }

  // ── Finished cans produced: packaged + output entries of can products ─────
  // Same rule as lib/factory-stock. Dispatches are NOT counted as production:
  // a lump 'output' entry is how a catch-up is logged when dispatches ran ahead
  // of packaging, and also counting those dispatches would count each can twice
  // (the Factory tab's per-day fallback did exactly that: 313 vs the real 239).
  // Only a factory that never logs packaging/output at all falls back to dispatched.
  let canPackOut = 0, canDispatched = 0
  for (const c of captures) {
    if (!isCan(c)) continue
    if (c.type === 'packaging' || c.type === 'output') canPackOut += num(c.quantity)
    else if (c.type === 'dispatch') canDispatched += num(c.quantity)
  }
  const cansProduced = canPackOut > 0 ? canPackOut : canDispatched

  // ── Byproduct sales (priced dispatches of waste/cake/husk) ────────────────
  let byproductCredit = 0
  for (const c of captures) {
    if (c.type === 'dispatch' && isByproduct(c) && num(c.dispatch_price) > 0) byproductCredit += num(c.quantity) * num(c.dispatch_price)
  }

  const material = fedCost
  // Per category: a month with real tagged spend uses it; other months use the per-working-day estimate.
  const monthDays = new Map<string, number>()
  for (const d of activeDays) monthDays.set(d.slice(0, 7), (monthDays.get(d.slice(0, 7)) || 0) + 1)
  const blend = (perDay: number, actual?: Record<string, number>): { total: number; source: CostSource } => {
    let total = 0, withActual = 0
    const months = new Set<string>([...monthDays.keys(), ...Object.keys(actual || {})])
    for (const m of months) {
      const a = actual?.[m] || 0
      if (a > 0) { total += a; withActual++ } else total += (monthDays.get(m) || 0) * perDay
    }
    const covered = [...monthDays.keys()].every(m => (actual?.[m] || 0) > 0)
    return { total, source: withActual === 0 ? 'estimate' : covered ? 'actual' : 'mixed' }
  }
  const eB = blend(settings.electricityPerDay, actuals?.electricity)
  const lB = blend(settings.staffPerDay, actuals?.labour)
  // settings.overhead is a MONTHLY amount (rent, repairs, filters, water …): charged per working day like labour/electricity.
  const oB = blend(settings.overhead / WORKING_DAYS_PER_MONTH, actuals?.overhead)
  const electricity = eB.total
  const labour = lB.total
  const overheadCost = oB.total
  const pool = material + electricity + labour + overheadCost
  let unitCost = cansProduced > 0 ? pool / cansProduced : 0
  const missing: string[] = []
  if (!(rawCostPerKg > 0)) missing.push('raw_material_price')
  if (!(cansProduced > 0)) missing.push('finished_goods_output')
  if (!settings.configured && !(lB.source === 'actual' && eB.source === 'actual')) missing.push('labour_electricity_rates')
  out.cost = {
    rawKgFed: Math.round(fedKg), rawCostPerKg: Math.round(rawCostPerKg * 100) / 100,
    material: Math.round(material), workingDays: activeDays.size,
    electricity: Math.round(electricity), labour: Math.round(labour), overhead: Math.round(overheadCost),
    byproductCredit: Math.round(byproductCredit), pool: Math.round(pool),
    cansProduced: Math.round(cansProduced), unitCost: Math.round(unitCost),
    complete: missing.length === 0, missing, assumptions: settings,
    sources: { labour: lB.source, electricity: eB.source, overhead: oB.source },
  }

  // Cycle method: replaces the all-history average with this factory's cycle cost. The cake credit is NOT
  // taken off here (cake sales are revenue below — netting them off cost too would count them twice).
  let perProduct: Record<string, number> | undefined
  const formatCostBy = new Map<string, number>() // format key → cost of one pack (before the cake credit)
  if (cycle) {
    const cc = computeCycleUnitCost(captures, settings, cycle, factoryType, now, actuals, tz, null, counts as any[], formats)
    if (cc.unitsProduced > 0) {
      unitCost = cc.unitCostBeforeCake
      perProduct = cc.perProduct
      for (const l of cc.formatCosts || []) formatCostBy.set(l.key, l.unitCostBeforeCake)
      const poolBefore = cc.material + cc.labour + cc.electricity + cc.overhead
      out.cost = {
        ...out.cost,
        rawKgFed: Math.round(cc.rawKgFed), rawCostPerKg: cc.rawCostPerKg, material: cc.material, workingDays: cc.chargedDays,
        electricity: cc.electricity, labour: cc.labour, overhead: cc.overhead, pool: Math.round(poolBefore),
        cansProduced: Math.round(cc.unitsProduced), unitCost: Math.round(unitCost),
        complete: cc.complete, missing: cc.missing, sources: cc.sources, ...(perProduct ? { perProduct } : {}),
        cycle: { from: cc.from, to: cc.to, days: cc.cycleDays, chargedDays: cc.chargedDays, basis: cc.basis, cakeCredit: cc.cakeCredit, cakeKg: cc.cakeKg, cakePricePerKg: cc.cakePricePerKg },
      }
    }
  }

  // ── Stock value: raw on hand + cans on hand at unit cost ──────────────────
  // Sesame uses the count-anchored balance from lib/factory-stock; other
  // factories fall back to received − fed / produced − dispatched.
  const sesame = computeFactoryStock(captures, now, counts)
  // What one finished pack of this product costs: its own split if the factory has one, else its pack format's cost
  // (size-aware), else the single blended cost per can.
  const costOf = (productName?: string | null): number => {
    const key = (productName || '').trim().toLowerCase()
    if (perProduct?.[key] != null) return perProduct[key]
    if (formatCostBy.size > 0) {
      const m = matchFormat(liveFormats, productName)
      const v = m ? formatCostBy.get(m.format.key) : undefined
      if (v != null) return v
    }
    return unitCost
  }
  let arrivedKg = 0, cansDispatched = 0
  for (const c of captures) {
    const q = num(c.quantity)
    if (c.type === 'intake_arrival') arrivedKg += q
    if (c.type === 'dispatch' && isCan(c)) cansDispatched += q
  }
  const rawOnHand = sesame.seedArrived > 0 ? sesame.seedKg : Math.max(0, arrivedKg - fedKg)
  const cansOnHand = sesame.cansProduced > 0 ? sesame.cans : Math.max(0, cansProduced - cansDispatched)
  out.stockValue = rawOnHand * rawCostPerKg + cansOnHand * unitCost
  if (sesame.seedArrived <= 0 && sesame.cansProduced <= 0) {
    // Non-sesame factory: value each product's own balance (the same ledger the Inventory tab shows) — raw
    // materials at their own price, finished packs at the unit cost. By-products are not valued here (as before).
    let v = 0
    for (const r of computeGenericStock(captures, counts as any[], formats)) {
      const role = stockRoleOf(factoryType, r.name)
      if (role === 'raw') v += r.onHand * priceFor(r.name)
      else if (role === 'finished') v += r.onHand * costOf(r.name)
    }
    out.stockValue = v
  }

  // Book one event into whichever windows its date falls in.
  const book = (date: string, revenue: number, cogs: number, product: string, units: number) => {
    if (within(date, w.start, w.end)) {
      out.revenue += revenue
      out.cogs += cogs
      add(out.daily, date, revenue, cogs)
      const p = out.products.get(product) || { revenue: 0, cogs: 0, units: 0 }
      p.revenue += revenue; p.cogs += cogs; p.units += units
      out.products.set(product, p)
    }
    if (within(date, w.compStart, w.compEnd)) {
      out.compRevenue += revenue
      out.compCogs += cogs
    }
    if (within(date, w.monthlyFrom, w.monthlyTo)) add(out.monthly, date.slice(0, 7), revenue, cogs)
  }

  // Revenue (priced dispatches only) and COGS (cans dispatched × unit cost).
  for (const c of captures) {
    if (c.type !== 'dispatch') continue
    // Revenue belongs to the day the dispatch was approved and priced, not the day it was photographed:
    // an approver pricing yesterday's load this morning books it this morning. Older rows without an
    // approval time fall back to the capture time.
    const date = dayOf(c.approved_at || c.created_at)
    const qty = num(c.quantity)
    if (qty <= 0 || !date) continue
    // An oil factory ships packed units (and sells its by-product). A dispatch of loose material (copra, raw
    // nuts) is a wrong pick, not a sale of anything the books can cost — it stays out of revenue until it is
    // voided and re-logged (the Quality tab lists these).
    if (profile && profile.kind === 'oil' && !isCan(c) && !isByproduct(c)) continue
    const price = num(c.dispatch_price)
    if (within(date, w.start, w.end)) {
      out.dispatches++
      if (price <= 0) { out.unpricedDispatches++; out.unpricedQty += qty }
    }
    // Unpriced dispatches carry neither revenue nor cost until an approver prices them (keeps margin matched).
    // A factory with several priced products carries a cost per product; otherwise one blended cost applies.
    const costPer = costOf(c.product_name)
    if (price > 0) book(date, qty * price, isCan(c) ? qty * costPer : 0, (c.product_name || 'Unknown').trim(), qty)
  }

  // Wastage written off in the period, at cost: finished goods at their unit cost, raw material at its purchase
  // price. By-products (cake, husk) are not a loss. Normal shrinkage during processing is already inside the unit
  // cost (material fed is charged, units made are what's left), so this is the visible, avoidable loss to watch.
  for (const c of captures) {
    if (c.type !== 'wastage' || isByproduct(c)) continue
    const day = dayOf(c.created_at)
    const qty = num(c.quantity)
    if (qty <= 0 || !within(day, w.start, w.end)) continue
    const key = (c.product_name || '').trim().toLowerCase()
    out.wastageValue += isCan(c) ? qty * costOf(c.product_name) : qty * priceFor(c.product_name)
  }
  out.wastageValue = Math.round(out.wastageValue)

  return out
}

// Sum several factories (each costed with its own settings) into one result.
export function mergeFactoryFinancials(list: FactoryFinancials[]): FactoryFinancials {
  const out = computeFactoryFinancials([], [], { start: '', end: '', compStart: '', compEnd: '', monthlyFrom: '', monthlyTo: '' })
  const mergeBucket = (into: Map<string, Bucket>, from: Map<string, Bucket>) => {
    for (const [k, v] of from) add(into, k, v.revenue, v.cogs)
  }
  for (const f of list) {
    mergeBucket(out.daily, f.daily)
    mergeBucket(out.monthly, f.monthly)
    for (const [k, v] of f.products) {
      const p = out.products.get(k) || { revenue: 0, cogs: 0, units: 0 }
      p.revenue += v.revenue; p.cogs += v.cogs; p.units += v.units
      out.products.set(k, p)
    }
    out.revenue += f.revenue; out.cogs += f.cogs
    out.compRevenue += f.compRevenue; out.compCogs += f.compCogs
    out.dispatches += f.dispatches; out.unpricedDispatches += f.unpricedDispatches; out.unpricedQty += f.unpricedQty
    out.stockValue += f.stockValue
    out.wastageValue += f.wastageValue
  }
  return out
}
