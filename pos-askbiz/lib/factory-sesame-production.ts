import { fetchAllRows } from './fetch-all-rows'
import { NextRequest, NextResponse } from 'next/server'
import { createServiceClient } from '@/lib/supabase/server'
import { resolvePosAuth } from '@/lib/pos-auth'
import { hasPermission } from '@/lib/pos-permissions'
import {
  computeFactoryStock, computeGenericStock, isWaste, FACTORY_COUNT_REASON, KIND_NAME,
} from '@/lib/factory-stock'
import { loadCycleUnitCost, loadPackFormats, packUnitCost, stockRoleOf } from '@/lib/factory-unit-cost'
import { nonDefaultFormatOf, sizeLabel } from '@/lib/factory-pack-formats'
import { normalizeCaptureUnits, foldLooseCans } from '@/lib/factory-units'

const json = (data: any, status = 200) => NextResponse.json(data, { status })

export async function GET(req: NextRequest) {
  try {
    const auth = await resolvePosAuth(req)
    if (!auth) return json({ error: 'Unauthorised' }, 401)

    const service = createServiceClient()

    // Approved captures only. Stock figures come from lib/factory-stock so this
    // endpoint, the Factory Analytics Inventory tab and the synced `inventory`
    // rows can never disagree.
    // Scoped to the selected factory (owner: ?location_id=, staff: their own
    // branch) so one factory's stock never bleeds into another's. No branch =
    // whole account, as before.
    // Every approved capture, page by page: the API stops at 1,000 rows, which dropped recent deliveries (lib/fetch-all-rows).
    const { data: rawCaptures } = await fetchAllRows((a, b) => {
      let q = service.from('pos_factory_captures').select('*').eq('owner_id', auth.ownerId).eq('status', 'approved')
      if (auth.locationId) q = q.eq('location_id', auth.locationId)
      return q.order('created_at', { ascending: true }).order('id').range(a, b)
    })
    // One unit for every quantity: g/tonnes/litres of oil become kg, counts are left out and reported (lib/factory-units).
    const units = normalizeCaptureUnits(foldLooseCans((rawCaptures || []) as any[], KIND_NAME.cans), 'sesame_oil')
    const allCaptures = units.captures

    const captures = ((allCaptures || []) as any[]).filter((c: any) => {
      const p = (c.product_name || '').toLowerCase()
      // 'jerrycan' alone also matches another crop's cans ("Coconut oil - Jerrycan (20L)"): those are not sesame stock.
      const otherCrop = /coconut|copra|groundnut|peanut|sunflower|palm|shea|soy/.test(p)
      return p.includes('sesame seed') || p.includes('sesame oil') || p.includes('sesame waste') || ((p.includes('jerrycan') || p.includes('mtungi')) && !otherCrop)
    })

    // Physical stock counts re-anchor the balance (see lib/factory-stock.ts).
    let countQuery = service
      .from('pos_stock_adjustments')
      .select('product_name, counted_qty, created_at')
      .eq('owner_id', auth.ownerId)
      .eq('reason', FACTORY_COUNT_REASON)
    if (auth.locationId) countQuery = countQuery.eq('location_id', auth.locationId)
    const { data: counts } = await countQuery

    const stock = computeFactoryStock(captures, Date.now(), (counts || []) as any[])
    const sum = (pred: (c: any) => boolean) => captures.filter(pred).reduce((s: number, c: any) => s + (Number(c.quantity) || 0), 0)

    const intakeArrival = stock.seedArrived
    const intakeFeed = stock.seedFed
    const costPerKg = stock.seedCostPerKg
    const remainingArrival = stock.seedKg

    const oilProducedKg = sum(c => c.type === 'output' && (c.product_name || '').toLowerCase().includes('sesame oil'))
    // 1 kg = 1.09 L for sesame oil (density 0.916 kg/L)
    const oilProduced = oilProducedKg * 1.09
    const wastage = sum(c => c.type === 'wastage' && isWaste(c))
    const yield_ = intakeFeed > 0 ? (oilProducedKg / intakeFeed) * 100 : 0
    const feedCost = intakeFeed * costPerKg

    const jerrycansProduced = stock.cansProduced
    const jerrycansDispatched = stock.cansDispatched
    const jerrycansInStock = stock.cans

    // What a finished unit and a kg of by-product cost comes from this factory's own production over its
    // cost cycle (lib/factory-unit-cost) — never a fixed price. Nothing produced yet = 0, shown as "—".
    const cycleCost = await loadCycleUnitCost(service, auth.ownerId, auth.locationId)
    const JERRYCAN_PRODUCTION_COST = cycleCost?.unitCost ?? 0
    const WASTE_COST_PER_KG = cycleCost?.wasteCostPerKg ?? 0
    // The factory's pack sizes: each size is its own stock row, costed by what is in it (not as a whole can).
    const formats = await loadPackFormats(service, auth.locationId, cycleCost?.factoryType || null)

    // Per-product stock for factories that are not the sesame press (coconut, groundnut, water, …), each product
    // tagged with its role so the Inventory tab can cost it: raw material, finished unit or by-product.
    const genericStock = computeGenericStock(((allCaptures || []) as any[]).filter((c: any) => c.status === 'approved' || c.status == null), (counts || []) as any[], formats)
      .map(r => { const role = stockRoleOf(cycleCost?.factoryType, r.name, formats); return { ...r, role, ...(role === 'finished' ? { packCost: packUnitCost(cycleCost, formats, r.name) } : {}) } })

    // Waste sold is COGS; waste still in stock is inventory value
    const wasteSoldCost = stock.wasteDispatched * WASTE_COST_PER_KG
    const wasteStockValue = stock.wasteKg * WASTE_COST_PER_KG

    // Revenue is what approvers actually priced each dispatch at (dispatch_price, per unit); the older
    // sale_price field is only a fallback. Unpriced dispatches carry no revenue until they are priced —
    // there is no assumed price per jerrycan.
    const totalRevenue = captures
      .filter((c: any) => c.type === 'dispatch')
      .reduce((s: number, c: any) => {
        const price = Number(c.dispatch_price) > 0 ? Number(c.dispatch_price) : Number(c.sale_price) > 0 ? Number(c.sale_price) : 0
        return s + price * (Number(c.quantity) || 0)
      }, 0)
    // Sizes other than the factory's main one (bottles of an oil press that also fills 20 L cans). The can ledger above
    // only knows cans, so these are added from the per-product ledger — and only where the factory presses sesame.
    const otherPacks = stock.cansProduced + stock.cansDispatched > 0
      ? genericStock.filter((r: any) => r.role === 'finished' && nonDefaultFormatOf(formats, r.name))
      : []
    const otherDispatchedCost = otherPacks.reduce((s: number, r: any) => s + r.parts.dispatched * (r.packCost || 0), 0)
    const otherStockValue = otherPacks.reduce((s: number, r: any) => s + r.onHand * (r.packCost || 0), 0)
    const costOfGoods = feedCost + jerrycansDispatched * JERRYCAN_PRODUCTION_COST + wasteSoldCost + otherDispatchedCost
    const grossMargin = totalRevenue - costOfGoods

    const rawMaterialsCost = remainingArrival * costPerKg
    const finishedGoodsValue = jerrycansInStock * JERRYCAN_PRODUCTION_COST + otherStockValue
    const totalStockValue = rawMaterialsCost + finishedGoodsValue + wasteStockValue

    // Dispatch prices are owner/production-manager only. Revenue and margin
    // both reveal them (revenue / quantity, or margin + COGS), and so does the
    // last-dispatch price on generic stock rows — blank all three for everyone else.
    const canSeePrices = hasPermission(auth.role, 'capture.approve_dispatch')

    return NextResponse.json({
      pricesHidden: !canSeePrices,
      totalArrival: intakeArrival,
      totalFeedUsed: intakeFeed,
      seedWasted: stock.seedWasted,
      remainingArrival,
      feedCost,
      costPerKg,
      oilProduced,
      wastage,
      yield: yield_,
      jerrycansProduced,
      jerrycansDispatched,
      jerrycansInStock,
      wasteInStock: stock.wasteKg,
      wasteCostPerKg: WASTE_COST_PER_KG,
      jerrycanCost: JERRYCAN_PRODUCTION_COST,
      seedFedLast30: stock.seedFedLast30,
      jerrycansDispatchedLast30: stock.cansDispatchedLast30,
      wasteDispatchedLast30: stock.wasteDispatchedLast30,
      totalRevenue: canSeePrices ? totalRevenue : 0,
      costOfGoods,
      grossMargin: canSeePrices ? grossMargin : 0,
      rawMaterialsCost,
      finishedGoodsValue,
      wasteStockValue,
      totalStockValue,
      genericStock: canSeePrices ? genericStock : genericStock.map((r: any) => ({ ...r, lastDispatchPrice: 0 })),
      // One line per pack size other than cans: what is in stock, what has gone out, what one costs.
      packStock: otherPacks.map((r: any) => {
        const f = nonDefaultFormatOf(formats, r.name)
        return { name: r.name, size: f && f.content_qty != null && f.content_unit ? sizeLabel(f.content_qty, f.content_unit) : null, produced: r.parts.produced, dispatched: r.parts.dispatched, inStock: r.onHand, unitCost: r.packCost || 0 }
      }),
      cycleCost, // unit cost over the factory's cost cycle, with the full breakdown behind it
      unitNotes: { converted: units.converted, excluded: units.excluded },
      stock, // per-product balance breakdown, latest delivery check and recent movements
    })
  } catch (error) {
    console.error('Sesame production overview error:', error)
    return NextResponse.json({ error: 'Server error' }, { status: 500 })
  }
}
