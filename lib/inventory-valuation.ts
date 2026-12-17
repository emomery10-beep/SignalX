// Stock value by item type (raw / in production / finished / by-product / other / not tagged).
// One function, used by the POS Inventory card + CSV export, the Overview and the CFO inventory view,
// so the three screens can never disagree about what the stock is worth.
//
// Rules (kept deliberately plain so an owner can check them by hand):
//   value at cost   = quantity on hand × cost price         (negative stock counts as 0)
//   value at retail = quantity on hand × sale price         (only for items that have a sale price)
//   an item with no cost price is NOT valued at 0: it is counted in `unpriced` so the total is
//   shown as "at least", never as a confident under-statement.
import { itemRoleOf, type ItemRole, type RoleInput } from '@/lib/inventory-role'

export type ValuationBucket = ItemRole | 'untagged'
export const VALUATION_ORDER: ValuationBucket[] = ['raw', 'bulk', 'finished', 'byproduct', 'other', 'untagged']

export interface ValuationItem extends RoleInput {
  id?: string
  stock_qty?: number | string | null
  cost_price?: number | string | null
  sale_price?: number | string | null
  unit?: string | null
  sku?: string | null
}

export interface ValuationRow { bucket: ValuationBucket; items: number; units: number; value_cost: number; value_retail: number; unpriced: number }
export interface ValuationLine { name: string; sku: string; bucket: ValuationBucket; qty: number; unit: string; cost: number | null; sale: number | null; value_cost: number | null; value_retail: number | null }
export interface Valuation { rows: ValuationRow[]; lines: ValuationLine[]; total_cost: number; total_retail: number; items: number; unpriced: number }

const num = (v: unknown) => { const n = Number(v); return Number.isFinite(n) ? n : 0 }
const r2 = (n: number) => Math.round(n * 100) / 100

export function valueInventory(items: ValuationItem[], factoryTypeFor: (locationId?: string | null) => string | null | undefined = () => null): Valuation {
  const by = new Map<ValuationBucket, ValuationRow>()
  const lines: ValuationLine[] = []
  let total_cost = 0, total_retail = 0, unpriced = 0
  for (const it of items) {
    const bucket: ValuationBucket = itemRoleOf(it, factoryTypeFor).role ?? 'untagged'
    const qty = Math.max(0, num(it.stock_qty))
    const cost = num(it.cost_price) > 0 ? num(it.cost_price) : null
    const sale = num(it.sale_price) > 0 ? num(it.sale_price) : null
    const vc = cost !== null ? qty * cost : null
    const vr = sale !== null ? qty * sale : null
    const row = by.get(bucket) || { bucket, items: 0, units: 0, value_cost: 0, value_retail: 0, unpriced: 0 }
    row.items += 1; row.units += qty
    if (vc !== null) row.value_cost += vc; else if (qty > 0) row.unpriced += 1
    if (vr !== null) row.value_retail += vr
    by.set(bucket, row)
    if (vc !== null) total_cost += vc
    else if (qty > 0) unpriced += 1
    if (vr !== null) total_retail += vr
    lines.push({ name: it.name, sku: it.sku || '', bucket, qty, unit: it.unit || '', cost, sale, value_cost: vc === null ? null : r2(vc), value_retail: vr === null ? null : r2(vr) })
  }
  const rows = VALUATION_ORDER.filter(b => by.has(b)).map(b => { const r = by.get(b)!; return { ...r, units: r2(r.units), value_cost: r2(r.value_cost), value_retail: r2(r.value_retail) } })
  return { rows, lines, total_cost: r2(total_cost), total_retail: r2(total_retail), items: items.length, unpriced }
}

/** CSV for accountants / banks. Quotes every text cell and neutralises spreadsheet formulas. */
export function valuationCsv(v: Valuation, labelOf: (b: ValuationBucket) => string, headers: string[], asOf: string): string {
  const safe = (s: string) => '"' + (/^[=+\-@\t\r]/.test(s) ? "'" + s : s).replace(/"/g, '""') + '"'
  const out = [headers.map(safe).join(',')]
  for (const l of v.lines) out.push([safe(l.name), safe(l.sku), safe(labelOf(l.bucket)), l.qty, safe(l.unit), l.cost ?? '', l.sale ?? '', l.value_cost ?? '', l.value_retail ?? ''].join(','))
  out.push([safe('Total'), '', '', '', '', '', '', v.total_cost, v.total_retail].join(','))
  out.push(safe('As of ' + asOf))
  return '﻿' + out.join('\r\n')
}
