import { NextRequest, NextResponse } from 'next/server'
import { randomUUID } from 'node:crypto'
import { createServiceClient } from '@/lib/supabase/server'
import { resolvePosAuth } from '@/lib/pos-auth'
import { logPosAudit } from '@/lib/pos-audit'

// General stock count for ANY inventory item (shop, restaurant, salon, repair parts, factory
// materials that aren't derived from captures). A count records what was on the shelf next to
// what the system said, writes the variance to pos_stock_adjustments (reason 'stock_count'), and
// sets the item's stock to the counted number. Factory finished goods / by-product rows
// (source_type 'factory_dispatch') are derived from production captures and are counted through
// /api/pos/factory/stock-count instead, so they are skipped here.
//
// The reason is deliberately NOT 'factory_stock_count': the factory ledger and the CFO read that
// reason as a stock anchor, and a shop count must never move a factory balance.
export const STOCK_COUNT_REASON = 'stock_count'
const MAX_LINES = 500
const MAX_QTY = 10_000_000

const r3 = (n: number) => Math.round(n * 1000) / 1000
const json = (data: unknown, status = 200) => NextResponse.json(data, { status })

// GET — when each item was last counted, plus the last few counting sessions.
export async function GET(req: NextRequest) {
  try {
    const auth = await resolvePosAuth(req, 'inventory')
    if (!auth) return json({ error: 'Unauthorised' }, 401)
    const service = createServiceClient()
    const locationId = new URL(req.url).searchParams.get('location_id') || auth.locationId

    let q = service.from('pos_stock_adjustments')
      .select('inventory_id, session_ref, variance, variance_value, created_at')
      .eq('owner_id', auth.ownerId).eq('reason', STOCK_COUNT_REASON)
      .order('created_at', { ascending: false }).limit(3000)
    if (locationId) q = q.eq('location_id', locationId)
    const { data, error } = await q
    if (error) return json({ error: error.message }, 500)

    const last: Record<string, { at: string; variance: number }> = {}
    const sessions = new Map<string, { session_ref: string; at: string; items: number; shortage_value: number; overage_value: number }>()
    for (const r of (data || []) as any[]) {
      if (r.inventory_id && !last[r.inventory_id]) last[r.inventory_id] = { at: r.created_at, variance: Number(r.variance) || 0 }
      const key = r.session_ref || r.created_at
      const s = sessions.get(key) || { session_ref: key, at: r.created_at, items: 0, shortage_value: 0, overage_value: 0 }
      s.items += 1
      const v = Number(r.variance_value) || 0
      if (v < 0) s.shortage_value += -v; else s.overage_value += v
      sessions.set(key, s)
    }
    return json({ last, sessions: Array.from(sessions.values()).slice(0, 5) })
  } catch (e) {
    console.error('Stock count GET error:', e)
    return json({ error: 'Server error' }, 500)
  }
}

// POST — { counts: [{ inventory_id, counted_qty }], note?: string }
export async function POST(req: NextRequest) {
  try {
    const auth = await resolvePosAuth(req, 'inventory')
    if (!auth) return json({ error: 'Unauthorised' }, 401)

    const body = await req.json().catch(() => ({}))
    const raw = Array.isArray(body.counts) ? body.counts : []
    if (raw.length === 0) return json({ error: 'Nothing to count' }, 400)
    if (raw.length > MAX_LINES) return json({ error: "Count at most " + MAX_LINES + " items at a time" }, 400)
    const note = typeof body.note === 'string' ? body.note.trim().slice(0, 300) : ''

    // Last value wins if the same item appears twice.
    const wanted = new Map<string, { counted: number; expected: number | null }>()
    for (const c of raw) {
      const id = typeof c?.inventory_id === 'string' ? c.inventory_id : ''
      const q = Number(c?.counted_qty)
      if (!id) return json({ error: 'Each line needs an item' }, 400)
      if (!Number.isFinite(q) || q < 0 || q > MAX_QTY) return json({ error: 'Enter a valid quantity (0 or more)' }, 400)
      const e = c?.expected_qty === undefined || c?.expected_qty === null ? null : Number(c.expected_qty)
      wanted.set(id, { counted: r3(q), expected: e !== null && Number.isFinite(e) ? e : null })
    }

    const service = createServiceClient()
    let invQuery = service.from('inventory')
      .select('id, name, stock_qty, cost_price, unit, location_id, source_type')
      .eq('owner_id', auth.ownerId).eq('active', true).in('id', Array.from(wanted.keys()))
    // Staff are locked to their branch, same as the inventory list.
    if (auth.locationId) invQuery = invQuery.eq('location_id', auth.locationId)
    const { data: items, error: invErr } = await invQuery
    if (invErr) return json({ error: invErr.message }, 500)

    const found = new Map<string, any>((items || []).map((i: any) => [i.id as string, i] as [string, any]))
    const skipped: { inventory_id: string; reason: 'not_found' | 'factory_derived' }[] = []
    const moved: string[] = []   // stock changed between the user's screen and now (sale, restock): not touched
    const lines: { item: any; counted: number; system: number; variance: number; cost: number }[] = []
    wanted.forEach((w, id) => {
      const item = found.get(id)
      if (!item) { skipped.push({ inventory_id: id, reason: 'not_found' }); return }
      if (item.source_type === 'factory_dispatch') { skipped.push({ inventory_id: id, reason: 'factory_derived' }); return }
      const system = r3(Number(item.stock_qty) || 0)
      // The count was compared with the number on the user's screen. If the real number has moved since,
      // the shelf count is already out of date, so leave the item alone and ask for a recount.
      if (w.expected !== null && Math.abs(r3(w.expected) - system) > 0.0005) { moved.push(id); return }
      lines.push({ item, counted: w.counted, system, variance: r3(w.counted - system), cost: Number(item.cost_price) || 0 })
    })
    if (lines.length === 0) return json({ error: moved.length ? 'Stock changed while you were counting. Please count again.' : 'None of those items can be counted here', skipped, moved }, moved.length ? 409 : 400)

    // 1) Change the stock first, only where it still holds the number we compared against. A record is
    //    written only for lines that really happened, so a failed update never leaves a phantom shortage.
    const applied: typeof lines = []
    const failed: string[] = []
    const changed = lines.filter(l => l.variance !== 0)
    lines.filter(l => l.variance === 0).forEach(l => applied.push(l))
    for (let i = 0; i < changed.length; i += 20) {
      await Promise.all(changed.slice(i, i + 20).map(async l => {
        const { data, error } = await service.from('inventory').update({ stock_qty: l.counted })
          .eq('id', l.item.id).eq('owner_id', auth.ownerId).eq('stock_qty', l.item.stock_qty).select('id')
        if (error) failed.push(l.item.id)
        else if (!data || data.length === 0) moved.push(l.item.id)
        else applied.push(l)
      }))
    }

    // 2) Record what was applied.
    const session = 'count-' + randomUUID()
    const at = new Date().toISOString()
    let recordFailed = false
    if (applied.length > 0) {
      const { error: insErr } = await service.from('pos_stock_adjustments').insert(applied.map(l => ({
        owner_id: auth.ownerId,
        location_id: l.item.location_id || auth.locationId || null,
        inventory_id: l.item.id,
        adjusted_by: auth.staffId || null,
        product_name: l.item.name,
        system_qty: l.system,
        counted_qty: l.counted,
        variance: l.variance,
        unit_cost: l.cost,
        variance_value: Math.round(l.variance * l.cost * 100) / 100,
        reason: STOCK_COUNT_REASON,
        session_ref: session,
        created_at: at,
      })))
      if (insErr) { console.error('Stock count record insert failed:', insErr.message); recordFailed = true }
    }

    let shortage = 0, overage = 0
    for (const l of applied) { const v = l.variance * l.cost; if (v < 0) shortage += -v; else overage += v }
    shortage = Math.round(shortage * 100) / 100; overage = Math.round(overage * 100) / 100

    logPosAudit({
      auth, event: 'inventory.adjusted', entityType: 'inventory_count', entityId: session,
      toValue: String(applied.length),
      metadata: { items: applied.length, changed: applied.filter(l => l.variance !== 0).length, shortage_value: shortage, overage_value: overage, note: note || undefined, failed: failed.length || undefined, moved: moved.length || undefined, record_failed: recordFailed || undefined },
    })

    return json({
      ok: failed.length === 0 && moved.length === 0 && !recordFailed, session_ref: session,
      counted: applied.length, changed: applied.filter(l => l.variance !== 0).length,
      applied: applied.map(l => l.item.id), shortage_value: shortage, overage_value: overage,
      skipped, failed, moved, record_failed: recordFailed,
    })
  } catch (e) {
    console.error('Stock count POST error:', e)
    return json({ error: 'Server error' }, 500)
  }
}
