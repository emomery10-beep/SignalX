import { NextRequest, NextResponse } from 'next/server'
import { createServiceClient } from '@/lib/supabase/server'
import { resolvePosAuth } from '@/lib/pos-auth'
import { hasPermission } from '@/lib/pos-permissions'
import { logPosAudit } from '@/lib/pos-audit'
import { resolveEffectiveFactoryType } from '@/lib/factory-costing-profiles'
import {
  seedFormatsFor, sanitizeFormatInput, changesContents, matchFormat, contentOf,
  type PackFormatRow, type FormatInput, type CleanFormat,
} from '@/lib/factory-pack-formats'

// NOTE: identical copy lives in pos-askbiz/app/api/pos/factory/pack-formats/route.ts (separate deploys) —
// change both together.
//
// A factory's PACK FORMATS: the sellable sizes it makes (250 ml bottle … 20 L jerrycan, a 12-pack carton).
//   GET    anyone signed in to the factory → the ACTIVE formats (what the capture screens offer). Managers also get
//          materials + prices, and can ask for ?all=1 (hidden formats) and ?history=1 (superseded versions).
//   POST   manager → add a format
//   PATCH  manager → edit one. A change to what a pack HOLDS, on a pack that already has history, creates a new
//          version instead of rewriting the old one (past stock and cost keep their meaning).
//   DELETE manager → remove a format that was never used.
// The first read of a factory with no formats writes its starting list from the factory's type (idempotent).

const json = (data: any, status = 200) => NextResponse.json(data, { status })
const COLS = 'id, location_id, key, version, name, content_qty, content_unit, contains_format_id, contains_qty, materials, sale_price, aliases, is_default, active, sort_order, superseded_at'
const normRow = (r: any): PackFormatRow => ({
  ...r, content_qty: r.content_qty == null ? null : Number(r.content_qty), contains_qty: r.contains_qty == null ? null : Number(r.contains_qty),
  sale_price: r.sale_price == null ? null : Number(r.sale_price), materials: Array.isArray(r.materials) ? r.materials : [], aliases: r.aliases || [],
})

type Service = ReturnType<typeof createServiceClient>

async function resolveFactory(service: Service, auth: { ownerId: string; locationId: string | null }, req: NextRequest, bodyLocation?: unknown) {
  const locationId = auth.locationId || (typeof bodyLocation === 'string' ? bodyLocation : null) || new URL(req.url).searchParams.get('location_id')
  if (!locationId) return null
  const { data } = await service.from('pos_locations').select('id, kind, factory_type').eq('id', locationId).eq('owner_id', auth.ownerId).maybeSingle()
  if (!data || data.kind !== 'factory') return null
  const { data: prof } = await service.from('profiles').select('factory_type').eq('id', auth.ownerId).maybeSingle()
  return { id: locationId as string, type: resolveEffectiveFactoryType(data.factory_type, (prof as any)?.factory_type) }
}

async function loadAll(service: Service, locationId: string): Promise<PackFormatRow[]> {
  const { data } = await service.from('pos_factory_pack_formats').select(COLS).eq('location_id', locationId).order('sort_order').order('created_at')
  return ((data || []) as any[]).map(normRow)
}

/** Writes the factory's starting list the first time it is read. The pack size an owner already saved under
 *  Operating Costs becomes the default, so nobody's current costing moves. Safe to race: the unique indexes win. */
async function ensureSeeded(service: Service, ownerId: string, factory: { id: string; type: string | null }) {
  const { count } = await service.from('pos_factory_pack_formats').select('id', { count: 'exact', head: true }).eq('location_id', factory.id)
  if ((count || 0) > 0) return
  const { data: cs } = await service.from('pos_factory_cost_settings').select('electricity_basis').eq('location_id', factory.id).maybeSingle()
  const saved = Number((cs as any)?.electricity_basis?.unit?.litres)
  const rows = seedFormatsFor(factory.type, saved > 0 ? saved : null).map(s => ({ ...s, owner_id: ownerId, location_id: factory.id }))
  const { error } = await service.from('pos_factory_pack_formats').insert(rows)
  if (error && error.code !== '23505') console.error('pack-formats seed failed:', error.message)
}

/** Has any capture of this factory been logged under this format (by name, alias or written size)? */
async function hasHistory(service: Service, locationId: string, format: PackFormatRow): Promise<boolean> {
  const { data } = await service.from('pos_factory_captures').select('product_name, batch_ref')
    .eq('location_id', locationId).in('type', ['packaging', 'dispatch', 'output']).limit(5000)
  const seen = new Set<string>()
  for (const c of (data || []) as any[]) {
    const k = `${c.product_name}|${c.batch_ref}`
    if (seen.has(k)) continue
    seen.add(k)
    if (matchFormat([format], c.product_name, c.batch_ref)) return true
  }
  return false
}

const view = (f: PackFormatRow, manager: boolean) => manager ? f : { ...f, materials: [], sale_price: null }

export async function GET(req: NextRequest) {
  try {
    const auth = await resolvePosAuth(req)
    if (!auth) return json({ error: 'Unauthorised' }, 401)
    const service = createServiceClient()
    const factory = await resolveFactory(service, auth, req)
    if (!factory) return json({ error: 'Select a factory' }, 400)
    await ensureSeeded(service, auth.ownerId, factory)
    const manager = hasPermission(auth.role, 'inventory.manage')
    const q = new URL(req.url).searchParams
    let rows = await loadAll(service, factory.id)
    const byId = new Map(rows.map(r => [r.id, r]))
    // Sizes switched OFF (names/sizes only — no prices or materials): the capture screens drop a built-in pack name
    // that the factory has turned off, so "off" means off everywhere.
    const off = rows.filter(r => !r.superseded_at && !r.active).map(r => ({ ...view(r, false), content: contentOf(r, byId) }))
    rows = rows.filter(r => (q.get('history') === '1' && manager ? true : !r.superseded_at))
    if (!(q.get('all') === '1' && manager)) rows = rows.filter(r => r.active)
    return json({
      factory_type: factory.type, can_edit: manager, off,
      formats: rows.map(r => ({ ...view(r, manager), content: contentOf(r, byId) })),
    })
  } catch (e) {
    console.error('pack-formats GET error:', e)
    return json({ error: 'Server error' }, 500)
  }
}

async function uniqueKey(service: Service, locationId: string, key: string): Promise<string> {
  const { data } = await service.from('pos_factory_pack_formats').select('key').eq('location_id', locationId).is('superseded_at', null).like('key', `${key}%`)
  const taken = new Set(((data || []) as any[]).map(r => r.key))
  if (!taken.has(key)) return key
  for (let i = 2; i < 100; i++) if (!taken.has(`${key}-${i}`)) return `${key}-${i}`
  return `${key}-${Date.now()}`
}

const audit = (auth: any, entityId: string, from: unknown, to: unknown) =>
  logPosAudit({ auth, event: 'factory.pack_format_changed', entityType: 'factory_pack_format', entityId,
    fromValue: from ? JSON.stringify(from) : undefined, toValue: to ? JSON.stringify(to) : undefined })

export async function POST(req: NextRequest) {
  try {
    const auth = await resolvePosAuth(req, 'manager')
    if (!auth) return json({ error: 'Unauthorised' }, 401)
    const body = await req.json().catch(() => ({}))
    const service = createServiceClient()
    const factory = await resolveFactory(service, auth, req, body.location_id)
    if (!factory) return json({ error: 'Select a factory' }, 400)
    await ensureSeeded(service, auth.ownerId, factory)
    const all = await loadAll(service, factory.id)
    const clean = sanitizeFormatInput(body as FormatInput, all)
    if (clean.ok === false) return json({ error: clean.error }, 400)
    const v = clean.value
    if (v.is_default && !v.active) return json({ error: 'The default pack must be switched on' }, 400)
    const key = await uniqueKey(service, factory.id, v.key)
    const prevDefault = v.is_default ? all.find(f => f.is_default && !f.superseded_at) : null
    if (prevDefault) await service.from('pos_factory_pack_formats').update({ is_default: false, updated_at: new Date().toISOString() }).eq('id', prevDefault.id)
    const { data, error } = await service.from('pos_factory_pack_formats')
      .insert({ ...v, key, version: 1, owner_id: auth.ownerId, location_id: factory.id, changed_by: auth.staffId || null }).select(COLS).single()
    if (error) {
      if (prevDefault) await service.from('pos_factory_pack_formats').update({ is_default: true }).eq('id', prevDefault.id)
      return json({ error: error.message }, 500)
    }
    audit(auth, data.id, null, { key, name: v.name, content_qty: v.content_qty, content_unit: v.content_unit, contains_qty: v.contains_qty })
    return json({ format: normRow(data) })
  } catch (e) {
    console.error('pack-formats POST error:', e)
    return json({ error: 'Server error' }, 500)
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const auth = await resolvePosAuth(req, 'manager')
    if (!auth) return json({ error: 'Unauthorised' }, 401)
    const body = await req.json().catch(() => ({}))
    const service = createServiceClient()
    const factory = await resolveFactory(service, auth, req, body.location_id)
    if (!factory) return json({ error: 'Select a factory' }, 400)
    const all = await loadAll(service, factory.id)
    const prev = all.find(f => f.id === body.id && !f.superseded_at)
    if (!prev) return json({ error: 'That pack was not found (it may have been replaced by a newer version)' }, 404)

    // Merge what was sent over what is saved, so a partial edit (just the price, just on/off) is valid.
    const merged: FormatInput = {
      name: prev.name, key: prev.key, content_qty: prev.content_qty, content_unit: prev.content_unit,
      contains_format_id: prev.contains_format_id, contains_qty: prev.contains_qty, materials: prev.materials,
      sale_price: prev.sale_price, aliases: prev.aliases, is_default: prev.is_default, active: prev.active, sort_order: prev.sort_order,
    }
    const contentsSent = ['content_qty', 'content_unit', 'contains_format_id', 'contains_qty'].some(k => k in body)
    if (contentsSent) { // sending one content field means "this is the new content": drop the old shape
      merged.content_qty = null; merged.content_unit = null; merged.contains_format_id = null; merged.contains_qty = null
    }
    for (const k of Object.keys(merged) as (keyof FormatInput)[]) if (k in body && k !== 'key') (merged as any)[k] = body[k]
    const clean = sanitizeFormatInput(merged, all.filter(f => f.id !== prev.id), prev.key)
    if (clean.ok === false) return json({ error: clean.error }, 400)
    const next: CleanFormat = { ...clean.value, key: prev.key }

    // The factory must always have exactly one default, and it must be on.
    if (prev.is_default && !next.is_default) return json({ error: 'Make another pack the default first' }, 409)
    if (next.is_default && !next.active) return json({ error: 'The default pack must be switched on' }, 409)
    if (prev.is_default && !next.active) return json({ error: 'The default pack cannot be hidden — make another pack the default first' }, 409)

    const now = new Date().toISOString()
    const contentChanged = changesContents(prev, next)
    let versioned = false
    if (contentChanged) {
      if (all.some(f => !f.superseded_at && f.contains_format_id === prev.id)) {
        return json({ error: 'This pack is inside a multi-pack. Change or hide that multi-pack first, then change this one.' }, 409)
      }
      versioned = await hasHistory(service, factory.id, prev)
    }

    const demoteOtherDefault = next.is_default && !prev.is_default ? all.find(f => f.is_default && !f.superseded_at && f.id !== prev.id) : null
    if (demoteOtherDefault) await service.from('pos_factory_pack_formats').update({ is_default: false, updated_at: now }).eq('id', demoteOtherDefault.id)
    const undoDemote = async () => { if (demoteOtherDefault) await service.from('pos_factory_pack_formats').update({ is_default: true }).eq('id', demoteOtherDefault.id) }

    if (!versioned) {
      const { data, error } = await service.from('pos_factory_pack_formats')
        .update({ ...next, updated_at: now, changed_by: auth.staffId || null }).eq('id', prev.id).select(COLS).single()
      if (error) { await undoDemote(); return json({ error: error.message }, 500) }
      audit(auth, prev.id, { name: prev.name, content_qty: prev.content_qty, content_unit: prev.content_unit, sale_price: prev.sale_price, active: prev.active },
        { name: next.name, content_qty: next.content_qty, content_unit: next.content_unit, sale_price: next.sale_price, active: next.active })
      return json({ format: normRow(data), versioned: false })
    }

    // New version: retire the old row first (one current row per key), then add the new one; undo if that fails.
    const { error: supErr } = await service.from('pos_factory_pack_formats').update({ superseded_at: now, is_default: false, updated_at: now }).eq('id', prev.id)
    if (supErr) { await undoDemote(); return json({ error: supErr.message }, 500) }
    const { data, error } = await service.from('pos_factory_pack_formats')
      .insert({ ...next, version: prev.version + 1, owner_id: auth.ownerId, location_id: factory.id, changed_by: auth.staffId || null }).select(COLS).single()
    if (error) {
      await service.from('pos_factory_pack_formats').update({ superseded_at: null, is_default: prev.is_default }).eq('id', prev.id)
      await undoDemote()
      return json({ error: error.message }, 500)
    }
    audit(auth, data.id, { version: prev.version, content_qty: prev.content_qty, content_unit: prev.content_unit }, { version: data.version, content_qty: next.content_qty, content_unit: next.content_unit })
    return json({ format: normRow(data), versioned: true })
  } catch (e) {
    console.error('pack-formats PATCH error:', e)
    return json({ error: 'Server error' }, 500)
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const auth = await resolvePosAuth(req, 'manager')
    if (!auth) return json({ error: 'Unauthorised' }, 401)
    const service = createServiceClient()
    const factory = await resolveFactory(service, auth, req)
    if (!factory) return json({ error: 'Select a factory' }, 400)
    const id = new URL(req.url).searchParams.get('id')
    const all = await loadAll(service, factory.id)
    const f = all.find(x => x.id === id)
    if (!f) return json({ error: 'That pack was not found' }, 404)
    if (f.is_default) return json({ error: 'The default pack cannot be removed' }, 409)
    if (all.some(x => x.contains_format_id === f.id)) return json({ error: 'This pack is inside a multi-pack. Remove that first.' }, 409)
    if (f.version > 1 || all.some(x => x.key === f.key && x.id !== f.id) || await hasHistory(service, factory.id, f)) {
      return json({ error: 'This pack has been used, so it is kept for history. Hide it instead.' }, 409)
    }
    const { error } = await service.from('pos_factory_pack_formats').delete().eq('id', f.id).eq('owner_id', auth.ownerId)
    if (error) return json({ error: error.message }, 500)
    audit(auth, f.id, { key: f.key, name: f.name }, null)
    return json({ ok: true })
  } catch (e) {
    console.error('pack-formats DELETE error:', e)
    return json({ error: 'Server error' }, 500)
  }
}
