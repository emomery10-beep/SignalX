import { NextRequest, NextResponse } from 'next/server'
import { resolveCfoReader } from '@/lib/cfo-auth'
import { createClient } from '@/lib/supabase/server'
import { getUserLocale } from '@/lib/get-currency'
import { valueInventory } from '@/lib/inventory-valuation'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// Guards SKU-based matching against placeholder/blank values ("N/A", "-",
// "0", ...) that small-merchant data entry commonly produces — matching on
// one of these would silently cross-link two unrelated products.
const PLACEHOLDER_SKUS = new Set(['n/a', 'na', '-', '--', 'none', 'null', '0', 'unknown', 'tbd'])
function isLikelySku(sku: string): boolean {
  return sku.length > 2 && !PLACEHOLDER_SKUS.has(sku)
}

export async function GET(req: NextRequest) {
  const access = await resolveCfoReader()
  if (!access.ok) return NextResponse.json({ error: access.error }, { status: access.status })
  const { user, ownerId, isOwner, db: supabase } = access.reader

  const { currencySymbol: sym } = await getUserLocale(supabase, ownerId, isOwner ? ((user.user_metadata as { phone?: string } | undefined)?.phone || user.phone) : undefined)

  // Same segment switch as the rest of the CFO page: all | retail | factory (+ optional factory branch).
  const segParam = req.nextUrl.searchParams.get('segment')
  const segment: 'all' | 'retail' | 'factory' = segParam === 'retail' || segParam === 'factory' ? segParam : 'all'
  const factoryId = req.nextUrl.searchParams.get('factory')

  const since30 = new Date(Date.now() - 30 * 86400000)
  const since30Date = since30.toISOString().slice(0, 10)

  // Fetch from both sources in parallel
  const [{ data: allPosRows }, { data: unifiedProducts }, { data: posSales30 }] = await Promise.all([
    // POS inventory (the actual table is called 'inventory', not 'pos_products')
    supabase
      .from('inventory')
      .select('id, name, category, sale_price, cost_price, stock_qty, low_stock_threshold, sku, supplier, active, sector, location_id, item_role, unit')
      .eq('owner_id', ownerId)
      // Factory stock rows are written by the factory stock sync and are not "listed for sale", so
      // they can be flagged inactive while still holding real stock — always include them here.
      .or('active.eq.true,sector.eq.factory')
      .limit(1000),

    // Ecommerce products from unified_data — get latest stock info per product
    // We group by product_name to get aggregate data
    supabase
      .from('unified_data')
      .select('product_name, category, source_type, sku, selling_price, cost_price, units_sold, stock_level, stock_movement, low_stock_flag, record_date, channel')
      .eq('user_id', ownerId)
      .order('record_date', { ascending: false })
      .limit(5000),

    // Real POS sales, last 30 days, per inventory item (the dashboard labels this "sold/mo").
    supabase
      .from('pos_items')
      .select('inventory_id, qty, refunded, pos_transactions!inner(owner_id, created_at, status)')
      .eq('pos_transactions.owner_id', ownerId)
      .gte('pos_transactions.created_at', since30.toISOString())
      .limit(10000),
  ])

  const isFactoryRow = (r: any) => r.sector === 'factory'
  const posProducts = (allPosRows || []).filter((r: any) => {
    if (segment === 'factory') return isFactoryRow(r) && (!factoryId || r.location_id === factoryId || r.location_id == null)
    if (segment === 'retail') return !isFactoryRow(r) && r.active
    return isFactoryRow(r) || r.active
  })

  const posSoldById = new Map<string, number>()
  for (const it of (posSales30 || []) as any[]) {
    if (!it.inventory_id || it.refunded) continue
    posSoldById.set(it.inventory_id, (posSoldById.get(it.inventory_id) || 0) + (Number(it.qty) || 0))
  }

  // --- Process POS products ---
  interface ProductItem {
    name: string
    category: string
    source: string
    price: number
    cost_price: number
    stock_quantity: number
    low_stock_threshold: number
    margin_pct: number
    value_at_cost: number
    value_at_retail: number
    status: 'healthy' | 'low' | 'out'
    units_sold: number
    sku: string
  }

  const products: ProductItem[] = []
  // Indexes onto the POS rows just pushed above, so a matching ecommerce/marketplace
  // row (Jumia, Shopify, etc.) can be merged into the same product instead of either
  // being silently dropped (old name-only dedupe) or shown as a disconnected second
  // row — the latter is guaranteed for Jumia, whose stock feed has no product name
  // and falls back to the raw SKU (see lib/sync/jumia-normaliser.ts).
  const posBySku = new Map<string, ProductItem>()
  const posByName = new Map<string, ProductItem>()

  // Add POS products (inventory table uses sale_price and stock_qty)
  for (const p of posProducts || []) {
    const price = p.sale_price || 0
    const cost = p.cost_price || 0
    const qty = p.stock_qty ?? 0
    const threshold = p.low_stock_threshold || 5
    const marginPct = price > 0 ? ((price - cost) / price) * 100 : 0
    const status: ProductItem['status'] = qty === 0 ? 'out' : qty <= threshold ? 'low' : 'healthy'

    const item: ProductItem = {
      name: p.name || 'Unknown',
      category: p.category || 'Uncategorized',
      source: 'POS',
      price,
      cost_price: cost,
      stock_quantity: qty,
      low_stock_threshold: threshold,
      margin_pct: Math.round(marginPct),
      value_at_cost: cost * qty,
      value_at_retail: price * qty,
      status,
      units_sold: posSoldById.get(p.id) || 0,
      sku: p.sku || '',
    }
    products.push(item)
    const posSku = p.sku?.trim().toLowerCase()
    if (posSku && isLikelySku(posSku) && !posBySku.has(posSku)) posBySku.set(posSku, item)
    // First-wins on a duplicate name (e.g. two size/colour variants both just
    // called "T-Shirt") — deterministic, and avoids a later variant silently
    // stealing an ecommerce match that was already resolved to the first one.
    const posName = p.name?.toLowerCase()
    if (posName && !posByName.has(posName)) posByName.set(posName, item)
  }

  // --- Aggregate ecommerce products from unified_data ---
  // Group by product_title + source_type to get per-product metrics
  const ecomMap = new Map<string, {
    name: string; category: string; source: string; sku: string
    totalRevenue: number; totalCost: number; totalUnits: number
    latestPrice: number; latestCostPrice: number
    latestStockLevel: number; lowStockFlag: boolean
    rowCount: number
  }>()

  for (const r of (segment === 'factory' ? [] : unifiedProducts || [])) {
    const name = r.product_name || 'Unknown'
    const source = r.source_type || 'unknown'
    // POS sales already reach us via pos_items above (real stock + cost from `inventory`).
    // These unified_data rows are old per-sale snapshots: stock_level is the stock at the
    // time of that sale and cost_price is the LINE cost (unit cost x qty). Listing them as
    // products showed stale stock and inflated "tied up" value.
    if (source.startsWith('askbiz_pos') || r.channel === 'pos' || !r.product_name) continue
    const key = `${source}:${name.toLowerCase()}`

    if (!ecomMap.has(key)) {
      ecomMap.set(key, {
        name,
        category: r.category || 'Uncategorized',
        source: formatSource(source),
        sku: r.sku || '',
        totalRevenue: 0,
        totalCost: 0,
        totalUnits: 0,
        latestPrice: r.selling_price || 0,
        latestCostPrice: r.cost_price || 0,
        latestStockLevel: r.stock_level || 0,
        lowStockFlag: r.low_stock_flag || false,
        rowCount: 0,
      })
    }

    const item = ecomMap.get(key)!
    item.totalRevenue += (r.selling_price || 0) * (r.units_sold || 0)
    item.totalCost += (r.cost_price || 0) * (r.units_sold || 0)
    if (r.record_date && String(r.record_date) >= since30Date) item.totalUnits += r.units_sold || 0
    // First row is most recent (ordered desc) — only set price/stock from first row
    if (item.rowCount === 0) {
      item.latestPrice = r.selling_price || 0
      item.latestCostPrice = r.cost_price || 0
      item.latestStockLevel = r.stock_level || 0
      item.lowStockFlag = r.low_stock_flag || false
    }
    item.rowCount++
  }

  for (const [key, item] of ecomMap) {
    // Link into the matching POS row (SKU match preferred — exact and stable;
    // falls back to name match for channels without a reliable SKU) instead of
    // creating a disconnected duplicate row. Deliberately NOT summed into
    // stock_quantity/value_at_cost/value_at_retail: every connector here is
    // read-only (no push-back to the channel — see lib/sync/engine.ts), so a
    // channel's reported stock could mean "same physical shelf units, also
    // listed online" (summing would double-count and could mask a real
    // in-store restock need) or "genuinely separate stock held at the
    // channel's own warehouse" (e.g. Jumia dropshipping) — AskBiz can't tell
    // these apart generically, so the in-store count stays authoritative for
    // status/value. units_sold is safe to combine — a sale on either channel
    // is never a double-count of the other.
    const realSku = item.sku?.trim().toLowerCase()
    const matched = (realSku && isLikelySku(realSku) && posBySku.get(realSku)) || posByName.get(item.name.toLowerCase())
    if (matched) {
      matched.units_sold += item.totalUnits
      if (!matched.source.includes(item.source)) matched.source = `${matched.source} + ${item.source}`
      continue
    }

    const price = item.latestPrice
    const cost = item.latestCostPrice
    const qty = item.latestStockLevel
    const threshold = 5
    const marginPct = price > 0 ? ((price - cost) / price) * 100 : 0
    const status: ProductItem['status'] = qty === 0 ? 'out' : qty <= threshold ? 'low' : 'healthy'

    products.push({
      name: item.name,
      category: item.category,
      source: item.source,
      price,
      cost_price: cost,
      stock_quantity: qty,
      low_stock_threshold: threshold,
      margin_pct: Math.round(marginPct),
      value_at_cost: cost * qty,
      value_at_retail: price * qty,
      status,
      units_sold: item.totalUnits,
      sku: item.sku,
    })
  }

  // --- Compute summary ---
  const outOfStock = products.filter(p => p.status === 'out').length
  const lowStock = products.filter(p => p.status === 'low').length
  const totalCost = products.reduce((s, p) => s + p.value_at_cost, 0)
  const totalRetail = products.reduce((s, p) => s + p.value_at_retail, 0)

  // Source breakdown for inventory
  const sourceMap = new Map<string, { count: number; value: number; lowOrOos: number }>()
  for (const p of products) {
    if (!sourceMap.has(p.source)) sourceMap.set(p.source, { count: 0, value: 0, lowOrOos: 0 })
    const s = sourceMap.get(p.source)!
    s.count++
    s.value += p.value_at_cost
    if (p.status !== 'healthy') s.lowOrOos++
  }

  const bySource = Array.from(sourceMap.entries())
    .map(([source, d]) => ({ source, ...d }))
    .sort((a, b) => b.value - a.value)

  // Category breakdown
  const catMap = new Map<string, { count: number; value: number; avgMargin: number; totalMargin: number }>()
  for (const p of products) {
    if (!catMap.has(p.category)) catMap.set(p.category, { count: 0, value: 0, avgMargin: 0, totalMargin: 0 })
    const c = catMap.get(p.category)!
    c.count++
    c.value += p.value_at_cost
    c.totalMargin += p.margin_pct
  }
  const byCategory = Array.from(catMap.entries())
    .map(([category, d]) => ({ category, count: d.count, value: Math.round(d.value), avg_margin: d.count > 0 ? Math.round(d.totalMargin / d.count) : 0 }))
    .sort((a, b) => b.value - a.value)
    .slice(0, 20)

  // POS stock value split by item type (same function as the POS Inventory card). Optional: a failure
  // here must never block the inventory view.
  let byType: { bucket: string; items: number; value_cost: number; unpriced: number }[] = []
  let unpricedPos = 0
  try {
    const { data: locs } = await supabase.from('pos_locations').select('id, kind, factory_type').eq('owner_id', ownerId)
    const ftype = (lid?: string | null) => (locs || []).find((l: any) => l.id === lid)?.factory_type ?? (locs || []).find((l: any) => l.kind === 'factory')?.factory_type
    const v = valueInventory((posProducts || []) as any[], ftype)
    byType = v.rows.map(r => ({ bucket: r.bucket, items: r.items, value_cost: Math.round(r.value_cost), unpriced: r.unpriced }))
    unpricedPos = v.unpriced
  } catch { /* optional */ }

  // Stock lost to counting differences (last 90 days), from general stock counts. Factory counts are
  // excluded on purpose: they re-anchor a derived balance and are not shrinkage.
  let shrinkage90 = 0, shrinkageItems = 0, lastCountAt: string | null = null
  try {
    const since = new Date(Date.now() - 90 * 86400000).toISOString()
    const { data: adj } = await supabase.from('pos_stock_adjustments')
      .select('variance_value, created_at')
      .eq('owner_id', ownerId).eq('reason', 'stock_count').gte('created_at', since)
      .order('created_at', { ascending: false }).limit(5000)
    for (const a of (adj || []) as any[]) {
      const v = Number(a.variance_value) || 0
      if (!lastCountAt) lastCountAt = a.created_at
      if (v < 0) { shrinkage90 += -v; shrinkageItems++ }
    }
  } catch { /* shrinkage is optional; never block the inventory view */ }

  return NextResponse.json({
    products: products.sort((a, b) => b.value_at_cost - a.value_at_cost),
    summary: {
      total_products: products.length,
      total_value_cost: Math.round(totalCost),
      total_value_retail: Math.round(totalRetail),
      potential_profit: Math.round(totalRetail - totalCost),
      out_of_stock: outOfStock,
      low_stock: lowStock,
      healthy_stock: products.length - outOfStock - lowStock,
      by_type: byType,
      unpriced_pos: unpricedPos,
      shrinkage_90d: Math.round(shrinkage90),
      shrinkage_items_90d: shrinkageItems,
      last_count_at: lastCountAt,
      stockout_rate: products.length > 0 ? Math.round(((outOfStock + lowStock) / products.length) * 100) : 0,
    },
    by_source: bySource,
    by_category: byCategory,
    currency_symbol: sym,
  })
}

function formatSource(s: string): string {
  const map: Record<string, string> = {
    shopify: 'Shopify', amazon_fba: 'Amazon', ebay: 'eBay', etsy: 'Etsy',
    pos: 'POS', stripe: 'Stripe', google_sheets: 'Sheets', manual_csv: 'CSV',
    woocommerce: 'WooCommerce', square: 'Square', tiktok_shop: 'TikTok',
    jumia: 'Jumia', takealot: 'Takealot',
  }
  return map[s] || s.charAt(0).toUpperCase() + s.slice(1).replace(/_/g, ' ')
}
