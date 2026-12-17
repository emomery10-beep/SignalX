import { NextRequest, NextResponse } from 'next/server'
import { createServiceClient } from '@/lib/supabase/server'
import { resolvePosAuth } from '@/lib/pos-auth'
import { classifyUnit } from '@/lib/factory-units'
import { getCostingProfile, isPackagedName } from '@/lib/factory-costing-profiles'
import { syncFactoryStockToInventory, STOCK_AFFECTING_TYPES } from '@/lib/factory-dispatch-to-inventory'

/**
 * Remove old raw-material / bulk captures that were logged in a count unit ("pcs", "bags"…) and so sit outside the
 * kg totals (the "Not counted in the kg totals" notice on the factory overview).
 *
 * Owner only. Each id is re-checked on the server, so this can never delete anything but exactly that kind of entry:
 * a flow capture of the caller's own, in a count unit, on a non-count factory, that is not a finished pack. Anything
 * else in the request is skipped and reported. Every deleted row is written to the server log in full first.
 */
const json = (data: unknown, status = 200) => NextResponse.json(data, { status })
const FLOW_TYPES = new Set(['intake_arrival', 'intake_feed', 'intake', 'output', 'wastage'])
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export async function DELETE(req: NextRequest) {
  const auth = await resolvePosAuth(req)
  if (!auth) return json({ error: 'Unauthorised' }, 401)
  if (auth.role !== 'owner') return json({ error: 'Only the owner can remove entries' }, 403)

  const body = await req.json().catch(() => null)
  const ids: string[] = Array.isArray(body?.ids) ? Array.from(new Set(body.ids.filter((x: unknown): x is string => typeof x === 'string' && UUID.test(x)))) as string[] : []
  if (ids.length === 0 || ids.length > 50) return json({ error: 'Send between 1 and 50 entry ids' }, 400)

  const service = createServiceClient()
  const { data: rows, error } = await service
    .from('pos_factory_captures').select('*').eq('owner_id', auth.ownerId).in('id', ids)
  if (error) return json({ error: 'Could not load those entries' }, 500)

  const locIds = Array.from(new Set(((rows || []) as any[]).map(r => r.location_id).filter(Boolean)))
  const typeByLoc = new Map<string, string | null>()
  if (locIds.length) {
    const { data: locs } = await service.from('pos_locations').select('id, factory_type').eq('owner_id', auth.ownerId).in('id', locIds)
    for (const l of (locs || []) as any[]) typeByLoc.set(l.id, l.factory_type || null)
  }

  const ok: any[] = []
  const skipped: { id: string; reason: string }[] = ids.filter(i => !(rows || []).some((r: any) => r.id === i)).map(id => ({ id, reason: 'not found' }))
  for (const r of (rows || []) as any[]) {
    const P = getCostingProfile(r.location_id ? typeByLoc.get(r.location_id) : null)
    if (!FLOW_TYPES.has(r.type)) skipped.push({ id: r.id, reason: 'not a stock entry' })
    else if (classifyUnit(r.batch_ref).dim !== 'count') skipped.push({ id: r.id, reason: 'not logged in pieces' })
    else if (P.kind === 'count') skipped.push({ id: r.id, reason: 'pieces are the normal unit here' })
    else if (isPackagedName(P, r.product_name)) skipped.push({ id: r.id, reason: 'finished pack' })
    else ok.push(r)
  }

  if (ok.length > 0) {
    // Full copy first, so a mistaken removal can be put back from the log.
    console.info('[unit-entries] deleting', JSON.stringify({ owner: auth.ownerId, rows: ok }))
    const { error: delErr } = await service.from('pos_factory_captures').delete().eq('owner_id', auth.ownerId).in('id', ok.map(r => r.id))
    if (delErr) return json({ error: 'Could not remove those entries' }, 500)
    const locs = new Set<string | null>(ok.filter(r => STOCK_AFFECTING_TYPES.includes(r.type)).map(r => r.location_id || null))
    for (const loc of Array.from(locs)) await syncFactoryStockToInventory(auth.ownerId, loc)
  }
  return json({ deleted: ok.length, skipped })
}
