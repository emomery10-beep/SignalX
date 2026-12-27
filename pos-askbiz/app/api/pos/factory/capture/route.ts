import { ensureFactoryLocation } from '@/lib/ensure-factory-location'
import { NextRequest, NextResponse } from 'next/server'
import { createServiceClient } from '@/lib/supabase/server'
import { resolvePosAuth } from '@/lib/pos-auth'
import { hasPermission } from '@/lib/pos-permissions'
import { storeFactoryPhoto, signPayload } from '@/lib/factory-photos'
import { logPosAudit } from '@/lib/pos-audit'
import { productOnHand } from '@/lib/factory-onhand'
import { loadPackFormats } from '@/lib/factory-unit-cost'
import { ownerFactoryTimeZone, zoneDayStart, zoneDayEnd } from '@/lib/factory-time'
import { matchHoldRule, matchManualHoldRule } from '@/lib/factory-holds'
import { matchDecayRule } from '@/lib/factory-decay'
import { syncFactoryStockToInventory, STOCK_AFFECTING_TYPES } from '@/lib/factory-dispatch-to-inventory'
import { allowedFactoryProducts, resolveFactoryType } from '@/lib/factory-product-rules'
import { type PackFormatRow } from '@/lib/factory-pack-formats'
import { sendDispatchWhatsApp } from '@/lib/factory-dispatch-whatsapp'
import { normalisePhone, phoneFields, capturePhone } from '@/lib/customer-phone'
import { moneySchemaReady, findOrCreateParty } from '@/lib/factory-parties'
import { canonProductKey, guessRawPricePerKg } from '@/lib/factory-stock'
import { parseOptionalAmount, clipText, imageProblem, resolveOwnedLocation, ownedShiftId, MAX_MONEY } from '@/lib/pos-input'

export async function OPTIONS() {
  return new NextResponse(null, { status: 204 })
}

function json(data: unknown, status = 200) {
  return NextResponse.json(data, { status })
}

// Same as json(), but swaps any stored photo reference (sb://bucket/path) for a short-lived signed URL.
async function jsonSigned(data: unknown, status = 200) {
  return json(await signPayload(createServiceClient(), data), status)
}

type CaptureType = 'intake' | 'intake_arrival' | 'intake_feed' | 'output' | 'wastage' | 'dispatch' | 'packaging'

// Permission map: capture type → required permission
const CAPTURE_PERMISSION: Record<CaptureType, Parameters<typeof hasPermission>[1]> = {
  intake:         'camera.intake',
  intake_arrival: 'camera.intake',
  intake_feed:    'camera.intake',
  output:    'camera.output',
  wastage:   'camera.wastage',
  dispatch:  'camera.dispatch',
  packaging: 'camera.packaging',
}

// Sellable-annotation fields (sale_price / buyer_name) only make sense on
// captures that represent something that could actually be sold: a finished
// output, or a wastage capture that's really a byproduct (press-cake, bran,
// whey — several factory-type templates explicitly warn these should NOT be
// logged as plain wastage, but the live capture form only has output/
// wastage to choose between, so wastage needs to be able to carry a sale
// too). Intake/dispatch/packaging never carry a sale annotation directly —
// packaging just repackages an output that may already be marked sold.
const SALE_ANNOTATABLE_TYPES: CaptureType[] = ['output', 'wastage']

// There is no default dispatch price: every factory (sesame, coconut, anything else) sells at its own price, so
// the approver enters it. The approvals screen only suggests the factory's last approved price for the same product.

// dispatch_price is set ONLY by the approver at approval time (PATCH below)
// and must never reach the staff member who submitted the dispatch capture
// — confirmed requirement, not merely a nice-to-have. Strip it from any
// response reaching a role without capture.approve_dispatch (owner and
// production manager only — shift supervisors and inventory managers can
// approve other captures but never see dispatch prices). Mirrors
// redactPricingForEngineer in app/api/pos/service-jobs/route.ts.
function redactDispatchPriceForNonApprovers<T extends Record<string, unknown>>(capture: T, role: string): T {
  if (!capture || hasPermission(role, 'capture.approve_dispatch')) return capture
  return { ...capture, dispatch_price: null }
}

// A generic, free-form process-parameter reading (e.g. dairy's pasteurize
// temp/time) — deliberately not auto-detected/template-matched like
// holdRule/decayRule; a worker fills this in directly, so it needs no
// settled product name to match against (relevant since e.g. dairy's own
// pasteurize stage happens before the yoghurt/cheese/ghee-butter branch is
// even chosen). Intake/output only — the two "a real measurement happened
// here" moments; wastage/dispatch/packaging don't obviously need one.
const PARAM_ANNOTATABLE_TYPES: CaptureType[] = ['intake', 'intake_arrival', 'intake_feed', 'output']

// Which captures can be grouped into a production run (see the run_ref
// find-or-create block in POST below) — intake/output only, the two
// moments a run's "what went in, what came out" actually spans.
// Packaging and dispatch can be tagged too, but only to a run that already exists (they never create one), so a
// product can be traced from the raw material that went in to the customers who received it (recalls).
const RUN_TAGGABLE_TYPES: CaptureType[] = ['intake', 'intake_arrival', 'intake_feed', 'output', 'packaging', 'dispatch']
const RUN_LOOKUP_ONLY_TYPES: CaptureType[] = ['packaging', 'dispatch']

// ─────────────────────────────────────────────────────────────
// GET — list captures (filterable by type / status / date / shift)
// ─────────────────────────────────────────────────────────────
export async function GET(req: NextRequest) {
  const auth = await resolvePosAuth(req)
  if (!auth) return json({ error: 'Unauthorised' }, 401)

  // Any role with at least one camera permission (or supervisor+) can list
  const canView =
    hasPermission(auth.role, 'camera.intake') ||
    hasPermission(auth.role, 'camera.output') ||
    hasPermission(auth.role, 'camera.wastage') ||
    hasPermission(auth.role, 'camera.dispatch') ||
    hasPermission(auth.role, 'camera.packaging') ||
    hasPermission(auth.role, 'capture.approve')

  if (!canView) return json({ error: 'Access denied' }, 403)

  const service = createServiceClient()
  const { searchParams } = new URL(req.url)
  const type      = searchParams.get('type')
  const status    = searchParams.get('status')
  const shift_id  = searchParams.get('shift_id')
  const date      = searchParams.get('date')  // YYYY-MM-DD
  const page      = Math.max(0, parseInt(searchParams.get('page')  || '0'))
  const limit     = Math.min(2000, parseInt(searchParams.get('limit') || '2000'))

  let query = service
    .from('pos_factory_captures')
    .select(`
      *,
      captured_by_staff:pos_staff!captured_by(id, name, role),
      approved_by_staff:pos_staff!approved_by(id, name, role),
      location:pos_locations!location_id(id, name),
      production_run:pos_factory_production_runs!production_run_id(id, run_ref, input_product_name)
    `, { count: 'exact' })
    .eq('owner_id', auth.ownerId)
    .order('created_at', { ascending: false })
    .range(page * limit, (page + 1) * limit - 1)

  if (type)     query = query.eq('type', type)
  if (status)   query = query.eq('status', status)
  if (shift_id) query = query.eq('shift_id', shift_id)
  const captureId = searchParams.get('id')
  if (captureId && /^[0-9a-f-]{36}$/i.test(captureId)) query = query.eq('id', captureId)
  const tz = await ownerFactoryTimeZone(service, auth.ownerId)
  if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
    // The factory's own calendar day (its country's time zone), not the raw UTC one: a capture made late
    // evening is already "tomorrow" in UTC, and a Lagos factory is an hour behind Nairobi.
    query = query
      .gte('created_at', zoneDayStart(date, tz).toISOString())
      .lt('created_at',  zoneDayEnd(date, tz).toISOString())
  }

  // Non-approvers (floor workers) only see their own captures
  if (!hasPermission(auth.role, 'capture.approve') && auth.staffId) {
    query = query.eq('captured_by', auth.staffId)
  }

  const { data, error, count } = await query
  if (error) return json({ error: error.message }, 500)

  // Approvers get a suggested dispatch price on pending dispatches: this factory's last approved price for the
  // same product. Nothing is suggested for a product that has never been priced.
  const suggestedPrice = new Map<string, number>()
  if (hasPermission(auth.role, 'capture.approve_dispatch') && (data || []).some((c: any) => c.type === 'dispatch' && c.status === 'pending')) {
    const { data: priced } = await service
      .from('pos_factory_captures')
      .select('product_name, location_id, dispatch_price')
      .eq('owner_id', auth.ownerId).eq('type', 'dispatch').eq('status', 'approved').gt('dispatch_price', 0)
      .order('created_at', { ascending: false }).limit(300)
    for (const r of (priced || []) as any[]) {
      const k = `${r.location_id || ''}|${(r.product_name || '').trim().toLowerCase()}`
      if (!suggestedPrice.has(k)) suggestedPrice.set(k, Number(r.dispatch_price))
    }
  }
  // Pending raw-material deliveries get a suggested cost per kg: the price this factory last paid for the same
  // product, else a known starting guess (whole coconut ≈ KSh 23). The approver types the real price over it.
  const suggestedCost = new Map<string, number>()
  if (hasPermission(auth.role, 'capture.approve') && (data || []).some((c: any) => c.type === 'intake_arrival' && c.status === 'pending')) {
    const { data: priced } = await service
      .from('pos_factory_captures')
      .select('product_name, location_id, param_value')
      .eq('owner_id', auth.ownerId).eq('type', 'intake_arrival').eq('status', 'approved').eq('param_label', 'intake_price_per_kg').gt('param_value', 0)
      .order('created_at', { ascending: false }).limit(300)
    for (const r of (priced || []) as any[]) {
      const k = `${r.location_id || ''}|${canonProductKey(r.product_name)}`
      if (!suggestedCost.has(k)) suggestedCost.set(k, Number(r.param_value))
    }
  }
  const { data: curRow } = await service.from('profiles').select('currency').eq('id', auth.ownerId).maybeSingle()
  const ownerCurrency = (curRow as any)?.currency || null
  const captures = (data || []).map((c: any) => {
    const safe: any = redactDispatchPriceForNonApprovers(c, auth.role)
    if (c.type === 'intake_arrival' && c.status === 'pending') {
      const own = c.param_label === 'intake_price_per_kg' && Number(c.param_value) > 0 ? Number(c.param_value) : null
      safe.suggested_intake_price = own ?? suggestedCost.get(`${c.location_id || ''}|${canonProductKey(c.product_name)}`) ?? (guessRawPricePerKg(c.product_name, ownerCurrency) || null)
    }
    if (c.type === 'dispatch' && c.status === 'pending' && suggestedPrice.size > 0) {
      safe.suggested_dispatch_price = suggestedPrice.get(`${c.location_id || ''}|${(c.product_name || '').trim().toLowerCase()}`) ?? null
    }
    return safe
  })
  return jsonSigned({ captures, total: count, time_zone: tz })
}

// ─────────────────────────────────────────────────────────────
// POST — submit a new capture
// Body: { type, image (base64), shift_id?, product_name?, batch_ref?, quantity?, notes?,
//         sale_price?, buyer_name? (output/wastage only) }
// ─────────────────────────────────────────────────────────────
export async function POST(req: NextRequest) {
  const auth = await resolvePosAuth(req)
  if (!auth) return json({ error: 'Unauthorised' }, 401)

  const body = await req.json()
  const { type, image, shift_id, batch_ref, quantity, notes, location_id } = body
  // '__other__' is the capture form's raw <option> value for "pick from a
  // free-text product name instead of the inventory list" -- the client is
  // expected to swap it for the typed-in name before submitting, but never
  // trust that from the server side. Treat a literal '__other__' the same
  // as "no product name" rather than let the placeholder leak into
  // reporting (e.g. the /factory/production Yield Summary).
  const product_name: string | null = typeof body.product_name === 'string' && body.product_name !== '__other__' ? body.product_name.trim().slice(0, 200) || null : null

  if (!type || !image) return json({ error: 'type and image required' }, 400)
  if (!['intake', 'intake_arrival', 'intake_feed', 'output', 'wastage', 'dispatch', 'packaging'].includes(type)) {
    return json({ error: 'type must be intake, intake_arrival, intake_feed, output, wastage, dispatch, or packaging' }, 400)
  }

  const captureType = type as CaptureType
  if (!hasPermission(auth.role, CAPTURE_PERMISSION[captureType])) {
    return json({ error: `Your role does not have permission to submit ${type} captures` }, 403)
  }

  const imgErr = imageProblem(image)
  if (imgErr) return json({ error: imgErr }, 400)
  const qtyParsed = parseOptionalAmount(quantity, 'quantity')
  if (!qtyParsed.ok) return json({ error: qtyParsed.error }, 400)
  const qtyValue = qtyParsed.value
  const batchRef = clipText(batch_ref, 64)
  const notesText = clipText(notes, 2000)

  // Optional "this was sold" annotation — only meaningful on output/wastage
  // (see SALE_ANNOTATABLE_TYPES above). Silently dropped rather than
  // rejected on other types, since the client always knows which type it's
  // submitting and this keeps the endpoint forgiving of a stray field.
  let sale_price: number | null = null
  let buyer_name: string | null = null
  if (SALE_ANNOTATABLE_TYPES.includes(captureType)) {
    if (body.sale_price !== undefined && body.sale_price !== null && body.sale_price !== '') {
      const parsed = Number(body.sale_price)
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1_000_000_000) {
        return json({ error: 'sale_price must be a non-negative number' }, 400)
      }
      sale_price = parsed
    }
    if (typeof body.buyer_name === 'string' && body.buyer_name.trim()) {
      buyer_name = body.buyer_name.trim().slice(0, 200)
    }
  }

  // Optional process-parameter reading — only meaningful on intake/output
  // (see PARAM_ANNOTATABLE_TYPES above). All three fields travel together;
  // a label with no value (or vice versa) is dropped rather than rejected,
  // same forgiving-of-a-stray-field posture as the sale annotation above.
  let param_label: string | null = null
  let param_value: number | null = null
  let param_unit: string | null = null
  if (PARAM_ANNOTATABLE_TYPES.includes(captureType) && typeof body.param_label === 'string' && body.param_label.trim() && body.param_value !== undefined && body.param_value !== null && body.param_value !== '') {
    const parsedParam = Number(body.param_value)
    if (!Number.isFinite(parsedParam)) {
      return json({ error: 'param_value must be a number' }, 400)
    }
    param_label = body.param_label.trim().slice(0, 100)
    param_value = parsedParam
    param_unit = typeof body.param_unit === 'string' && body.param_unit.trim() ? body.param_unit.trim().slice(0, 20) : null
  }

  const service = createServiceClient()

  // A capture belongs to a factory. When none was chosen and the owner has exactly ONE active factory, it is that
  // one — otherwise the capture is saved with no factory and never shows under it (a new account's first intake).
  const locCheck = await resolveOwnedLocation(service, auth, location_id)
  if (!locCheck.ok) return json({ error: locCheck.error }, locCheck.status)
  const shiftIdOwned = await ownedShiftId(service, auth.ownerId, shift_id)
  let effLocationId: string | null = locCheck.locationId

  // A dispatch's customer phone (the dispatcher's WhatsApp field) goes to customer_phone, not buyer_name.
  const dispatchPhone = captureType === 'dispatch' ? normalisePhone(body.buyer_name ?? body.customer_phone) : ''
  const phoneExtra = await phoneFields(service, dispatchPhone)

  // Who bought it (dispatch) or who supplied it (raw-material delivery): the start of the money trail.
  const partyKind = captureType === 'dispatch' ? 'customer' : captureType === 'intake_arrival' ? 'supplier' : null
  let partyExtra: Record<string, string> = {}
  if (partyKind && typeof body.party_name === 'string' && body.party_name.trim() && await moneySchemaReady(service)) {
    const partyId = await findOrCreateParty(service, auth.ownerId, partyKind, body.party_name, dispatchPhone)
    if (partyId) partyExtra = { party_id: partyId }
  }
  if (!effLocationId) {
    const { data: onlyFactory } = await service.from('pos_locations').select('id').eq('owner_id', auth.ownerId).eq('kind', 'factory').eq('is_active', true).limit(2)
    if (onlyFactory && onlyFactory.length === 1) effLocationId = onlyFactory[0].id
    // A manufacturer who never created a factory still gets one (from their registration answers), so this
    // capture reaches production, the CFO and Intelligence instead of floating with no factory.
    else if (!onlyFactory || onlyFactory.length === 0) effLocationId = await ensureFactoryLocation(service, auth.ownerId)
  }

  // Product lines are admin-controlled: a capture may only use a product from
  // the factory's dropdown (built-in defaults + products the owner/manager
  // added to this factory's Inventory). Free-typed names are rejected so a
  // typo or invented line can never enter stock, yield or dispatch reporting.
  if (typeof product_name === 'string' && product_name.trim()) {
    const capLocationId = effLocationId
    let locType: string | null = null
    if (capLocationId) {
      const { data: loc } = await service.from('pos_locations').select('factory_type').eq('id', capLocationId).maybeSingle()
      locType = loc?.factory_type || null
    }
    const { data: prof } = await service.from('profiles').select('factory_type').eq('id', auth.ownerId).maybeSingle()
    const factoryType = resolveFactoryType(locType, prof?.factory_type)
    let invQuery = service.from('inventory').select('name').eq('owner_id', auth.ownerId).eq('sector', 'factory')
    if (capLocationId) invQuery = invQuery.eq('location_id', capLocationId)
    const { data: invRows } = await invQuery
    // The factory's pack formats (Operating Costs → Pack sizes) extend the packing / dispatch lists. None saved yet,
    // or the table unreachable, = exactly the old lists.
    let formats: { active: PackFormatRow[]; off: PackFormatRow[] } | undefined
    if (capLocationId && (captureType === 'packaging' || captureType === 'dispatch')) {
      const { data: fr, error: fErr } = await service.from('pos_factory_pack_formats')
        .select('id, key, version, name, content_qty, content_unit, contains_format_id, contains_qty, aliases, is_default, active, sort_order, superseded_at')
        .eq('location_id', capLocationId).is('superseded_at', null)
      if (!fErr && fr && fr.length > 0) {
        const rows = (fr as any[]).map(r => ({ ...r, content_qty: r.content_qty == null ? null : Number(r.content_qty), materials: [], sale_price: null, aliases: r.aliases || [] })) as PackFormatRow[]
        formats = { active: rows.filter(r => r.active), off: rows.filter(r => !r.active) }
      }
    }
    const allowed = allowedFactoryProducts(factoryType, captureType, (invRows || []).map((r: any) => r.name), formats)
    if (!allowed.some(n => n.trim().toLowerCase() === product_name.trim().toLowerCase())) {
      return json({ error: 'product_not_allowed', message: 'This product is not set up for this step. Ask your admin to add it in Inventory.' }, 400)
    }
  }

  // Optional production-run tagging (intake/output only) — find-or-create
  // by a human-typed reference, same UX pattern app/factory/batch/page.tsx
  // already uses for batch_ref. Activates pos_factory_production_runs +
  // pos_factory_captures.production_run_id, both live since July with zero
  // callers until now — lets two co-outputs (or an intake and the output
  // it became) be grouped so the Production log's per-run yield view can
  // attribute intake correctly instead of dividing by an owner's ENTIRE
  // intake history for that product name. Best-effort: a lookup/create
  // failure should never block the capture itself.
  let production_run_id: string | null = null
  const run_ref = typeof body.run_ref === 'string' ? body.run_ref.trim().slice(0, 64) : ''
  if (RUN_TAGGABLE_TYPES.includes(captureType) && run_ref) {
    try {
      const { data: existingRun } = await service
        .from('pos_factory_production_runs')
        .select('id')
        .eq('owner_id', auth.ownerId)
        .eq('run_ref', run_ref)
        .maybeSingle()
      if (existingRun) {
        production_run_id = existingRun.id
      } else if (RUN_LOOKUP_ONLY_TYPES.includes(captureType)) {
        // unknown reference on a packaging/dispatch capture: leave it untagged rather than invent a run
      } else {
        const { data: newRun, error: newRunErr } = await service
          .from('pos_factory_production_runs')
          .insert({ owner_id: auth.ownerId, run_ref, input_product_name: product_name || null, created_by: auth.staffId || null })
          .select('id')
          .single()
        if (!newRunErr) production_run_id = newRun.id
      }
    } catch (err) {
      console.error('Factory production run lookup/create error (non-fatal):', err)
    }
  }

  // Marks an 'output' capture as a real, separately-sellable mid-process
  // intermediate (parboiled paddy, dried parchment coffee) rather than a
  // final product.
  const is_intermediate = captureType === 'output' && body.is_intermediate === true

  // Idempotency: a client_tx_id makes retries and offline-queue replays
  // safe. Dedupe BEFORE uploading the photo, so a replay never re-uploads
  // a duplicate blob for a capture that's already recorded.
  const clientTxId = (typeof body.client_tx_id === 'string' && body.client_tx_id.length <= 64) ? body.client_tx_id : null
  if (clientTxId) {
    try {
      const { data: dupe, error: dupeErr } = await service
        .from('pos_factory_captures')
        .select('*, captured_by_staff:pos_staff!captured_by(id, name, role), location:pos_locations!location_id(id, name)')
        .eq('owner_id', auth.ownerId)
        .eq('client_tx_id', clientTxId)
        .maybeSingle()
      if (!dupeErr && dupe) return jsonSigned({ capture: dupe, deduped: true }, 200)
    } catch { /* dedupe is best-effort — never block a capture on it */ }
  }

  // Upload photo to Supabase Storage
  const stored = await storeFactoryPhoto(service, 'factory-captures', auth.ownerId, type, image as string)
  if (!stored.ok) {
    console.error('Factory photo upload failed:', stored.error)
    return json({ error: 'Photo storage is unavailable right now. Please try again.' }, 503)
  }
  const photoUrl = stored.ref
  const storageMode: 'supabase' | 'fallback' = 'supabase'

  // Tag this capture with the owner's currently-active factory PRODUCTION
  // shift (pos_factory_production_shifts — output targets / floor photos),
  // if one is open. Distinct from shift_id above, which points at the
  // cash-register pos_shifts and is untouched.
  //
  // Best-effort and schema-gated: the production-shifts migration
  // (20260724000007_factory_production_shifts.sql) may not be applied to
  // this environment yet, in which case both the lookup below and the
  // production_shift_id column on this table are absent. We only look at
  // whether the lookup itself errored (not whether it found a row) to
  // decide whether to include the column in the insert at all — this way
  // a capture never fails because an optional, not-yet-migrated column
  // was referenced.
  let activeProductionShiftId: string | null = null
  let productionShiftColumnAvailable = false
  try {
    const { data: activeProductionShift, error: activeShiftErr } = await service
      .from('pos_factory_production_shifts')
      .select('id')
      .eq('owner_id', auth.ownerId)
      .eq('status', 'active')
      .maybeSingle()
    if (!activeShiftErr) {
      productionShiftColumnAvailable = true
      activeProductionShiftId = activeProductionShift?.id || null
    }
  } catch { /* production-shifts migration not applied yet — skip tagging */ }

  const { data: capture, error } = await service
    .from('pos_factory_captures')
    .insert({
      owner_id:     auth.ownerId,
      location_id:  effLocationId,
      shift_id:     shiftIdOwned,
      captured_by:  auth.staffId || null,
      type:         captureType,
      status:       'pending',
      photo_url:    photoUrl,
      storage:      storageMode,
      product_name: product_name || null,
      batch_ref:    batchRef,
      quantity:     qtyValue,
      notes:        notesText,
      client_tx_id: clientTxId,
      sale_price,
      buyer_name,
      ...phoneExtra,
      ...partyExtra,
      param_label,
      param_value,
      param_unit,
      production_run_id,
      is_intermediate,
      ...(productionShiftColumnAvailable ? { production_shift_id: activeProductionShiftId } : {}),
    })
    .select(`
      *,
      captured_by_staff:pos_staff!captured_by(id, name, role),
      location:pos_locations!location_id(id, name)
    `)
    .single()

  if (error) {
    // 23505 = unique violation: a concurrent retry already recorded this capture — return it
    if (clientTxId && (error as any).code === '23505') {
      const { data: dupe } = await service
        .from('pos_factory_captures')
        .select('*, captured_by_staff:pos_staff!captured_by(id, name, role), location:pos_locations!location_id(id, name)')
        .eq('owner_id', auth.ownerId)
        .eq('client_tx_id', clientTxId)
        .maybeSingle()
      if (dupe) return jsonSigned({ capture: dupe, deduped: true }, 200)
    }
    // Live schema may predate the client_tx_id migration — never fail a
    // capture because an optional column is missing.
    if (/client_tx_id|column|schema cache/i.test(error.message || '')) {
      const { data: retryCapture, error: retryErr } = await service
        .from('pos_factory_captures')
        .insert({
          owner_id: auth.ownerId, location_id: effLocationId, shift_id: shiftIdOwned,
          captured_by: auth.staffId || null, type: captureType, status: 'pending', photo_url: photoUrl,
          storage: storageMode, product_name: product_name || null, batch_ref: batchRef,
          quantity: qtyValue, notes: notesText, sale_price, buyer_name: buyer_name ?? (dispatchPhone || null),
          param_label, param_value, param_unit, production_run_id, is_intermediate,
        })
        .select('*, captured_by_staff:pos_staff!captured_by(id, name, role), location:pos_locations!location_id(id, name)')
        .single()
      if (retryErr) return json({ error: retryErr.message }, 500)
      logPosAudit({
        auth, event: 'capture.submitted', entityType: 'factory_capture', entityId: retryCapture.id,
        toValue: captureType,
        metadata: { product_name: product_name || null, batch_ref: batchRef, quantity: qtyValue, storage: storageMode, sale_price, buyer_name, param_label, param_value, param_unit, run_ref: run_ref || null, is_intermediate },
      })
      return jsonSigned({ capture: retryCapture }, 201)
    }
    return json({ error: error.message }, 500)
  }

  logPosAudit({
    auth, event: 'capture.submitted', entityType: 'factory_capture', entityId: capture.id,
    toValue: captureType,
    metadata: { product_name: product_name || null, batch_ref: batchRef, quantity: qtyValue, storage: storageMode, sale_price, buyer_name, param_label, param_value, param_unit, run_ref: run_ref || null, is_intermediate },
  })

  // Auto-create a not-yet-releasable hold, and/or set a shelf-life expiry,
  // if this output/packaging capture's product matches a factory-type
  // recipe carrying one (or the owner's own manual hold override, for a
  // factory type outside the 12-template library). One profile fetch
  // serves both checks. Best-effort throughout: a lookup failure should
  // never fail the capture itself.
  if ((captureType === 'output' || captureType === 'packaging') && product_name) {
    try {
      const { data: profile } = await service
        .from('profiles')
        .select('factory_type, factory_hold_enabled, factory_hold_days, factory_hold_label')
        .eq('id', auth.ownerId)
        .maybeSingle()

      const matchedHold = matchHoldRule(product_name, profile?.factory_type)
        ?? matchManualHoldRule(profile?.factory_hold_enabled, profile?.factory_hold_days, profile?.factory_hold_label)

      if (matchedHold) {
        const { rule } = matchedHold
        const holdRows: Record<string, unknown>[] = [{
          owner_id: auth.ownerId,
          capture_id: capture.id,
          label: rule.label,
          releasable_at: rule.durationDays ? new Date(Date.now() + rule.durationDays * 86400000).toISOString() : null,
          is_blocking: true,
        }]
        // Concrete's real case: a second, later, informational-only
        // milestone alongside the primary blocking one.
        if (rule.secondaryDurationDays) {
          holdRows.push({
            owner_id: auth.ownerId,
            capture_id: capture.id,
            label: rule.secondaryLabel || rule.label,
            releasable_at: new Date(Date.now() + rule.secondaryDurationDays * 86400000).toISOString(),
            is_blocking: false,
          })
        }
        await service.from('pos_factory_capture_holds').insert(holdRows)
      }

      // Shelf-life decay — the mirror case (bakery: sellable now, but not
      // for long). A capture can't be both held and decaying (nothing in
      // the 12 templates has that shape), so this runs independently of
      // the hold check above rather than as an else-branch.
      const matchedDecay = matchDecayRule(product_name, profile?.factory_type)
      if (matchedDecay) {
        await service
          .from('pos_factory_captures')
          .update({ expires_at: new Date(Date.now() + matchedDecay.rule.hoursUntilExpiry * 3600000).toISOString() })
          .eq('id', capture.id)
          .eq('owner_id', auth.ownerId)
      }
    } catch (err) {
      console.error('Factory capture hold/decay creation error (non-fatal):', err)
    }
  }

  return jsonSigned({ capture }, 201)
}

// ─────────────────────────────────────────────────────────────
// PATCH — approve or reject a capture (supervisor+ only)
// Body: { id, status: 'approved' | 'rejected', rejection_reason? }
// ─────────────────────────────────────────────────────────────
export async function PATCH(req: NextRequest) {
  const auth = await resolvePosAuth(req)
  if (!auth) return json({ error: 'Unauthorised' }, 401)

  if (!hasPermission(auth.role, 'capture.approve')) {
    return json({ error: 'Only supervisor, manager, or owner can approve captures' }, 403)
  }

  const body = await req.json()
  const { id, status, rejection_reason, dispatch_price, customer_phone } = body

  // ── Void: take an APPROVED capture back out (wrong quantity, wrong product, duplicate) ─────────
  // Stock, the CFO and every report count approved captures only, so flipping it back removes it from all of
  // them at once; the audit log keeps who approved it, who voided it and why.
  if (body.action === 'void') {
    const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 500) : ''
    if (!reason) return json({ error: 'A reason is required to void a capture' }, 400)
    const svc = createServiceClient()
    const { data: cap } = await svc
      .from('pos_factory_captures')
      .select('id, status, type, location_id, captured_by, approved_by, dispatch_price')
      .eq('id', body.id).eq('owner_id', auth.ownerId).maybeSingle()
    if (!cap) return json({ error: 'Capture not found' }, 404)
    if (cap.status !== 'approved') return json({ error: 'Only an approved capture can be voided' }, 400)
    if (cap.type === 'dispatch' && !hasPermission(auth.role, 'capture.approve_dispatch')) {
      return json({ error: 'Only the production manager or owner can void a dispatch' }, 403)
    }
    if (auth.staffId && (cap.captured_by === auth.staffId || cap.approved_by === auth.staffId)) {
      return json({ error: 'You cannot void a capture you submitted or approved. Ask another approver.' }, 403)
    }
    const { data: voided, error: voidErr } = await svc
      .from('pos_factory_captures')
      .update({ status: 'rejected', rejection_reason: `Voided after approval: ${reason}` })
      .eq('id', body.id).eq('owner_id', auth.ownerId).eq('status', 'approved')
      .select('id').maybeSingle()
    if (voidErr) return json({ error: voidErr.message }, 500)
    if (!voided) return json({ error: 'Capture was already changed by someone else' }, 409)
    logPosAudit({
      auth, event: 'capture.voided', entityType: 'factory_capture', entityId: body.id,
      fromValue: 'approved', toValue: 'rejected',
      metadata: { reason, type: cap.type, originally_approved_by: cap.approved_by || null, dispatch_price: cap.dispatch_price ?? null },
    })
    if (STOCK_AFFECTING_TYPES.includes(cap.type)) await syncFactoryStockToInventory(auth.ownerId, cap.location_id || null)
    return json({ ok: true })
  }

  if (!id || !status) return json({ error: 'id and status required' }, 400)
  if (!['approved', 'rejected'].includes(status)) {
    return json({ error: 'status must be approved or rejected' }, 400)
  }
  if (status === 'rejected' && !rejection_reason?.trim()) {
    return json({ error: 'rejection_reason required when rejecting a capture' }, 400)
  }

  // Approver-set dispatch price (no default — see the note above) — only
  // meaningful when approving a dispatch capture, validated up front so a
  // bad value 400s before anything is written.
  let resolvedDispatchPrice: number | null = null
  if (dispatch_price !== undefined && dispatch_price !== null && dispatch_price !== '') {
    const parsedDispatchPrice = Number(dispatch_price)
    if (!Number.isFinite(parsedDispatchPrice) || parsedDispatchPrice < 0) {
      return json({ error: 'dispatch_price must be a non-negative number' }, 400)
    }
    resolvedDispatchPrice = parsedDispatchPrice
  }

  const service = createServiceClient()

  // Confirm capture belongs to this owner and is still pending
  const { data: existing } = await service
    .from('pos_factory_captures')
    .select('id, status, type, location_id, captured_by, product_name, quantity, param_label, param_value')
    .eq('id', id)
    .eq('owner_id', auth.ownerId)
    .maybeSingle()

  if (!existing) return json({ error: 'Capture not found' }, 404)
  if (existing.type === 'dispatch' && !hasPermission(auth.role, 'capture.approve_dispatch')) {
    return json({ error: 'Only the production manager or owner can approve or reject dispatches' }, 403)
  }
  if (existing.status !== 'pending') {
    return json({ error: `Capture is already ${existing.status}` }, 400)
  }
  // Segregation of duties: a staff member never signs off their own capture (the owner's own session can).
  if (auth.staffId && existing.captured_by && existing.captured_by === auth.staffId) {
    return json({ error: 'You cannot approve or reject your own capture. Ask another approver.' }, 403)
  }

  const isDispatchApproval = status === 'approved' && existing.type === 'dispatch'
  if (isDispatchApproval && resolvedDispatchPrice === null) {
    return json({ error: 'Enter the dispatch price (per unit) before approving' }, 400)
  }

  // The approver can add or correct the customer's WhatsApp number (the
  // dispatcher may have left it blank); it lives in buyer_name like the
  // dispatcher's own entry.
  const approverPhone = isDispatchApproval ? normalisePhone(customer_phone) : ''
  const approverPhoneFields = approverPhone ? await phoneFields(service, approverPhone) : {}

  // Money taken or paid out at the moment of approval: what the customer paid now (dispatch) or what was paid
  // to the supplier at delivery (raw material), and when the rest is due. Everything after that is recorded
  // from the Money screen. Only offered once the money-loop tables exist.
  const takesMoney = status === 'approved' && (existing.type === 'dispatch' || existing.type === 'intake_arrival')
  const moneyReady = takesMoney && await moneySchemaReady(service)
  let paidNow = 0
  let paidMethod = 'cash'
  let dueDate: string | null = null
  // The approver sets (or corrects) what a kg of a delivery cost; it replaces whatever the receiver typed.
  let resolvedIntakePrice: number | null = null
  if (status === 'approved' && existing.type === 'intake_arrival' && body.intake_price_per_kg !== undefined && body.intake_price_per_kg !== null && body.intake_price_per_kg !== '') {
    const pp = Number(body.intake_price_per_kg)
    if (!Number.isFinite(pp) || pp < 0 || pp > MAX_MONEY) return json({ error: 'Cost per kg must be a number, 0 or more' }, 400)
    resolvedIntakePrice = pp
  }
  if (moneyReady) {
    const paidParsed = parseOptionalAmount(body.amount_paid, 'amount_paid', MAX_MONEY)
    if (!paidParsed.ok) return json({ error: paidParsed.error }, 400)
    paidNow = paidParsed.value || 0
    if (typeof body.payment_method === 'string' && ['cash', 'mobile_money', 'bank', 'cheque', 'other'].includes(body.payment_method)) paidMethod = body.payment_method
    if (typeof body.due_date === 'string' && body.due_date) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(body.due_date) || Number.isNaN(Date.parse(body.due_date))) return json({ error: 'due_date must be YYYY-MM-DD' }, 400)
      dueDate = body.due_date
    }
    const unitPrice = existing.type === 'dispatch'
      ? Number(resolvedDispatchPrice)
      : (resolvedIntakePrice !== null ? resolvedIntakePrice : (existing.param_label === 'intake_price_per_kg' ? Number(existing.param_value) : 0))
    const total = (Number(existing.quantity) || 0) * (unitPrice || 0)
    if (paidNow > 0 && existing.type === 'intake_arrival' && !(unitPrice > 0)) {
      return json({ error: 'Enter the cost per kg for this delivery first — the amount paid is checked against quantity × cost per kg.' }, 400)
    }
    if (paidNow > 0 && paidNow > total + 0.005) return json({ error: `Amount paid (${paidNow}) is more than the total (${Math.round(total * 100) / 100} = ${existing.quantity} kg × ${unitPrice} per kg)` }, 400)
  }

  // Guard rail: a dispatch bigger than everything logged as made or received for that product. The approver
  // can still go ahead (production is often logged late), but has to say so, and the override is audited.
  let overStock: { onHand: number; requested: number } | null = null
  if (isDispatchApproval && existing.product_name && Number(existing.quantity) > 0) {
    let q = service.from('pos_factory_captures').select('type, product_name, quantity').eq('owner_id', auth.ownerId).eq('status', 'approved')
    if (existing.location_id) q = q.eq('location_id', existing.location_id)
    const { data: approvedCaps } = await q.limit(20000)
    // Cartons use up their bottles when packed, and a bottle sale can be covered by opening a carton.
    let packType: string | null = null
    if (existing.location_id) { const { data: loc } = await service.from('pos_locations').select('factory_type').eq('id', existing.location_id).maybeSingle(); packType = (loc as any)?.factory_type || null }
    const packFormats = await loadPackFormats(service, existing.location_id || null, packType)
    const { onHand } = productOnHand((approvedCaps || []) as any[], existing.product_name, packFormats)
    if (Number(existing.quantity) > onHand + 1e-9) overStock = { onHand: Math.max(0, Math.round(onHand * 100) / 100), requested: Number(existing.quantity) }
    if (overStock && body.allow_over_stock !== true) {
      return json({
        error: 'over_stock',
        message: `Only ${overStock.onHand} of ${existing.product_name} is recorded as made or received, but this dispatch is ${overStock.requested}. Approve anyway?`,
        on_hand: overStock.onHand, requested: overStock.requested,
      }, 409)
    }
  }

  const { data: updated, error } = await service
    .from('pos_factory_captures')
    .update({
      status,
      approved_by:      auth.staffId || null,
      approved_at:      status === 'approved' ? new Date().toISOString() : null,
      rejection_reason: status === 'rejected' ? rejection_reason.trim() : null,
      ...(isDispatchApproval ? { dispatch_price: resolvedDispatchPrice } : {}),
      ...(moneyReady && dueDate ? { due_date: dueDate } : {}),
      ...(status === 'approved' && existing.type === 'intake_arrival' && resolvedIntakePrice !== null && resolvedIntakePrice > 0 ? { param_label: 'intake_price_per_kg', param_value: resolvedIntakePrice } : {}),
      ...approverPhoneFields,
    })
    .eq('id', id)
    .eq('owner_id', auth.ownerId)
    // Only a still-pending capture can be actioned: two approvers (or a double tap) racing here would
    // otherwise both succeed, double-sync stock and send the customer two WhatsApp messages.
    .eq('status', 'pending')
    .select(`
      *,
      captured_by_staff:pos_staff!captured_by(id, name, role),
      approved_by_staff:pos_staff!approved_by(id, name, role),
      location:pos_locations!location_id(id, name)
    `)
    .maybeSingle()

  if (error) return json({ error: error.message }, 500)
  if (!updated) return json({ error: 'Capture was already actioned by someone else' }, 409)

  logPosAudit({
    auth,
    event: status === 'approved' ? 'capture.approved' : 'capture.rejected',
    entityType: 'factory_capture', entityId: id,
    toValue: status,
    metadata: status === 'rejected' ? { rejection_reason: rejection_reason.trim() } : (isDispatchApproval ? { dispatch_price: resolvedDispatchPrice, ...(overStock ? { over_stock_override: overStock } : {}) } : {}),
  })

  if (moneyReady && paidNow > 0) {
    const { error: payErr } = await service.from('pos_factory_payments').insert({
      owner_id: auth.ownerId, location_id: existing.location_id || null, capture_id: id, party_id: (updated as any).party_id || null,
      direction: existing.type === 'dispatch' ? 'in' : 'out', amount: paidNow, method: paidMethod,
      recorded_by: auth.staffId || null, client_tx_id: `approve-${id}`,
    })
    if (payErr) console.error('Payment at approval failed (approval itself succeeded):', payErr.message)
    else logPosAudit({ auth, event: 'payment.recorded', entityType: 'factory_capture', entityId: id, toValue: String(paidNow), metadata: { direction: existing.type === 'dispatch' ? 'in' : 'out', method: paidMethod, at: 'approval' } })
  }

  // Any approved capture that moves stock refreshes the factory inventory rows
  // (recomputed from captures, never incremented — see factory-stock.ts).
  if (status === 'approved' && STOCK_AFFECTING_TYPES.includes(existing.type)) {
    await syncFactoryStockToInventory(auth.ownerId, existing.location_id || null)
  }

  if (isDispatchApproval) {
    // Tell the customer it's approved. The number the dispatcher logged lives
    // in buyer_name; a send failure must never fail the approval itself.
    await sendDispatchWhatsApp(auth.ownerId, capturePhone(updated), {
      kind: 'approved',
      productName: updated.product_name,
      quantity: updated.quantity,
      destination: updated.notes,
      price: updated.dispatch_price || null,
    })
  }

  return jsonSigned({ capture: updated })
}
