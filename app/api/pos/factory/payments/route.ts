import { NextRequest, NextResponse } from 'next/server'
import { createServiceClient } from '@/lib/supabase/server'
import { resolvePosAuth } from '@/lib/pos-auth'
import { hasPermission } from '@/lib/pos-permissions'
import { logPosAudit } from '@/lib/pos-audit'
import { computeMoney } from '@/lib/factory-money'
import { ownerFactoryTimeZone } from '@/lib/factory-time'

// /api/pos/factory/payments — record that a customer has paid (or a supplier was paid).
//   GET  → open customer balances, one row per approved dispatch, aged (same maths as the CFO)
//   POST → record a payment against one dispatch; reduces "Customers owe you" everywhere
// Same table and rules as pos-askbiz/app/api/pos/factory/payments: change them together.
// Customer balances carry sale prices, so only roles that may see dispatch prices (owner, production manager).

export const dynamic = 'force-dynamic'

const json = (data: unknown, status = 200) => NextResponse.json(data, { status })
const METHODS = ['cash', 'mobile_money', 'bank', 'cheque', 'other']
const UUID = /^[0-9a-f-]{36}$/i
const MAX_MONEY = 1_000_000_000
const clip = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null)

export async function GET(req: NextRequest) {
  try {
    const auth = await resolvePosAuth(req)
    if (!auth) return json({ error: 'Unauthorised' }, 401)
    if (!hasPermission(auth.role, 'capture.approve_dispatch')) return json({ error: 'Access denied' }, 403)

    const service = createServiceClient()
    const loc = new URL(req.url).searchParams.get('location_id')
    let capQ = service.from('pos_factory_captures')
      .select('id, type, status, location_id, party_id, product_name, quantity, dispatch_price, param_label, param_value, due_date, created_at, approved_at')
      .eq('owner_id', auth.ownerId).eq('status', 'approved').eq('type', 'dispatch').limit(20000)
    let payQ = service.from('pos_factory_payments')
      .select('capture_id, direction, amount, paid_at').eq('owner_id', auth.ownerId).eq('direction', 'in').limit(50000)
    if (loc && UUID.test(loc)) { capQ = capQ.eq('location_id', loc); payQ = payQ.eq('location_id', loc) }
    const [capR, payR, partyR] = await Promise.all([
      capQ, payQ,
      service.from('pos_factory_parties').select('id, name, phone').eq('owner_id', auth.ownerId),
    ])
    if (capR.error) return json({ error: capR.error.message }, 500)
    // Payments table missing (migration not applied) → feature off, the tile still works.
    if (payR.error) return json({ ready: false, receivables: [], arTotal: 0, arOverdue: 0 })

    const tz = await ownerFactoryTimeZone(service, auth.ownerId)
    const rep = computeMoney((capR.data || []) as any[], (payR.data || []) as any[], (partyR.data || []) as any[], Date.now(), tz)
    return json({ ready: true, receivables: rep.receivables, arTotal: rep.arTotal, arOverdue: rep.arOverdue })
  } catch (e: any) {
    return json({ error: e?.message || 'Failed to load balances' }, 500)
  }
}

export async function POST(req: NextRequest) {
  try {
    const auth = await resolvePosAuth(req)
    if (!auth) return json({ error: 'Unauthorised' }, 401)
    if (!hasPermission(auth.role, 'capture.approve_dispatch')) return json({ error: 'Your role cannot record this payment' }, 403)
    const body = await req.json().catch(() => ({}))

    const amount = Number(body.amount)
    if (!Number.isFinite(amount) || amount <= 0) return json({ error: 'Enter an amount greater than 0' }, 400)
    if (amount > MAX_MONEY) return json({ error: 'That amount is too large' }, 400)
    if (typeof body.capture_id !== 'string' || !UUID.test(body.capture_id)) return json({ error: 'capture_id required' }, 400)
    const method = METHODS.includes(body.method) ? body.method : 'cash'

    const service = createServiceClient()
    const { data: cap } = await service.from('pos_factory_captures')
      .select('id, type, status, location_id, party_id, quantity, dispatch_price')
      .eq('id', body.capture_id).eq('owner_id', auth.ownerId).maybeSingle()
    if (!cap || cap.status !== 'approved' || cap.type !== 'dispatch') return json({ error: 'Only an approved dispatch can take a customer payment' }, 400)

    const total = (Number(cap.quantity) || 0) * (Number(cap.dispatch_price) || 0)
    const { data: prior, error: priorErr } = await service.from('pos_factory_payments').select('amount').eq('capture_id', cap.id).eq('direction', 'in')
    if (priorErr) return json({ error: 'Payments are not set up yet' }, 503)
    const outstanding = total - (prior || []).reduce((s: number, p: any) => s + Number(p.amount), 0)
    if (outstanding - amount < -0.005) {
      const left = Math.max(0, Math.round(outstanding * 100) / 100)
      return json({ error: 'Only ' + left + ' is still outstanding on this one' }, 400)
    }

    const clientTxId = typeof body.client_tx_id === 'string' && body.client_tx_id.length <= 64 ? body.client_tx_id : null
    const { data: payment, error } = await service.from('pos_factory_payments').insert({
      owner_id: auth.ownerId, location_id: cap.location_id || null, capture_id: cap.id, party_id: cap.party_id || null,
      direction: 'in', amount, method, reference: clip(body.reference, 120),
      recorded_by: auth.staffId || null, client_tx_id: clientTxId,
    }).select('*').single()
    if (error) {
      if ((error as any).code === '23505' && clientTxId) return json({ ok: true, deduped: true })
      return json({ error: error.message }, 500)
    }
    logPosAudit({ auth, event: 'payment.recorded', entityType: 'factory_capture', entityId: cap.id, toValue: String(amount), metadata: { direction: 'in', method, payment_id: payment.id } })
    return json({ ok: true, payment }, 201)
  } catch (e: any) {
    return json({ error: e?.message || 'Failed to record payment' }, 500)
  }
}
