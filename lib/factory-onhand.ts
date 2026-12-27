// Quick "how much of this product is on the shelf" for ONE product at ONE factory, from its approved
// captures. Used to warn an approver before they sign off a dispatch bigger than anything that was logged
// as made or received. It is a guard rail, not the stock ledger: the ledger (lib/factory-stock) also applies
// physical counts, and small factories often log production late, so the approver can override it.
//
// NOTE: identical copy lives in pos-askbiz/lib/factory-onhand.ts. Change both together.
import { expandPackCaptures, matchPackName, parentPacksOf, PACK_CONSUME, type PackFormatRow } from './factory-pack-formats'

export interface OnHandCapture { type?: string | null; product_name?: string | null; quantity?: number | string | null }

const BYPRODUCT = /waste|husk|shell|cake|chaff|bran|whey|residue|dregs/i

export function productOnHand(rawCaptures: OnHandCapture[], rawName: string, formats: PackFormatRow[] = []): { inQty: number; outQty: number; onHand: number } {
  // Pack sizes: every spelling of a pack is one product, packing cartons uses up their bottles, and a bottle sale can
  // be covered by opening a carton (so bottles in unopened cartons count as available).
  const captures = formats.length ? expandPackCaptures(rawCaptures, formats) : rawCaptures
  const fmt = formats.length ? matchPackName(formats, rawName) : null
  const productName = fmt ? fmt.name : rawName
  return withOpenable(plainOnHand(captures, productName), captures, fmt, formats)
}

function plainOnHand(captures: OnHandCapture[], productName: string): { inQty: number; outQty: number; onHand: number } {
  const key = productName.trim().toLowerCase()
  let inQty = 0, outQty = 0
  for (const c of captures) {
    if ((c.product_name || '').trim().toLowerCase() !== key) continue
    const q = Number(c.quantity) || 0
    if (q <= 0) continue
    switch (c.type) {
      case 'intake_arrival': case 'intake': case 'output': case 'packaging': inQty += q; break
      case 'intake_feed': case 'dispatch': case PACK_CONSUME: outQty += q; break
      // A by-product logged as wastage is something made (cake, husk); any other wastage is shrinkage.
      case 'wastage': if (BYPRODUCT.test(key)) inQty += q; else outQty += q; break
    }
  }
  return { inQty, outQty, onHand: inQty - outQty }
}

// Bottles still inside unopened cartons can be sold loose: opening a carton covers the sale.
function withOpenable(base: { inQty: number; outQty: number; onHand: number }, expanded: OnHandCapture[], fmt: PackFormatRow | null, formats: PackFormatRow[]) {
  if (!fmt) return base
  let onHand = base.onHand
  for (const { pack, per } of parentPacksOf(formats, fmt)) onHand += per * Math.max(0, plainOnHand(expanded, pack.name).onHand)
  return { ...base, onHand }
}
