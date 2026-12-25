'use client'
import { useState, useEffect } from 'react'
import { isWholeNutName } from '@/lib/factory-stock'
import { useRouter } from 'next/navigation'
import { usePosAuth } from '@/lib/hooks/usePosAuth'
import { hasPermission } from '@/lib/pos-permissions'
import { useLang } from '@/components/LanguageProvider'
import LanguageToggle from '@/components/LanguageToggle'
import { queueWrite } from '@/lib/pos-offline-write'

type Tc = (key: string, vars?: Record<string, string | number>) => string

const ACC = '#f59e0b'

const GOOD = '#22c55e'
const WARN = '#f59e0b'
const BAD = '#ef4444'

// No default dispatch price: every factory sells at its own price. The field starts at this factory's last approved
// price for the same product (suggested_dispatch_price from the API) or empty, and the approver enters the price.

type CaptureType = 'intake' | 'intake_arrival' | 'intake_feed' | 'output' | 'wastage' | 'dispatch' | 'packaging'

interface Capture {
  id: string
  type: CaptureType
  product_name: string | null
  quantity: number | null
  batch_ref: string | null      // holds unit (or container size, for packaging)
  notes: string | null
  photo_url: string | null
  status: 'pending' | 'approved' | 'rejected'
  created_at: string
  captured_by_staff?: { id: string; name: string; role: string } | null
  sale_price?: number | null
  buyer_name?: string | null
  customer_phone?: string | null
  dispatch_price?: number | null
  suggested_dispatch_price?: number | null
  suggested_intake_price?: number | null
  param_label?: string | null
  param_value?: number | null
}

// Sky-blue matches the "packaging" defect category on the Quality screen
// and the packaging type pill on Capture/Production — same concept, same
// color, everywhere it appears in the factory sector.
const TYPE_META: Record<CaptureType, { icon: string; color: string }> = {
  intake:         { icon: '📥', color: '#3b82f6' },
  intake_arrival: { icon: '🛬', color: '#3b82f6' },
  intake_feed:    { icon: '⚙️', color: '#06b6d4' },
  output:    { icon: '📤', color: GOOD },
  packaging: { icon: '📦', color: '#0ea5e9' },
  wastage:   { icon: '🗑️', color: BAD },
  dispatch:  { icon: '🚚', color: '#8b5cf6' },
}

function typeLabel(tc: Tc, type: CaptureType) {
  return tc('factory_approvals.type_' + type + '_label')
}

function timeAgo(tc: Tc, iso: string) {
  const s = Math.floor((Date.now() - new Date(iso).getTime()) / 1000)
  if (s < 60) return tc('factory_approvals.time_just_now')
  if (s < 3600) return tc('factory_approvals.time_minutes_ago', { count: Math.floor(s / 60) })
  if (s < 86400) return tc('factory_approvals.time_hours_ago', { count: Math.floor(s / 3600) })
  return new Date(iso).toLocaleDateString()
}

export default function ApprovalsPage() {
  const router = useRouter()
  const { tc } = useLang()
  const { session, ready: authReady } = usePosAuth()
  const [captures, setCaptures] = useState<Capture[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [patchUnsupported, setPatchUnsupported] = useState(false)

  // rejection modal
  const [rejecting, setRejecting] = useState<Capture | null>(null)
  const [reason, setReason] = useState('')

  // Approver-editable dispatch price, per capture id — starts at the last approved price for this product (or
  // empty if it was never priced) and is amendable right up until Approve is pressed.
  const [dispatchPrices, setDispatchPrices] = useState<Record<string, string>>({})
  // Payment taken at approval (what the customer paid now / what was paid the supplier), how, and when the
  // balance falls due. Recorded as a payment; later ones go through the Money screen.
  const [paidNow, setPaidNow] = useState<Record<string, string>>({})
  const [payMethod, setPayMethod] = useState<Record<string, string>>({})
  const [dueDates, setDueDates] = useState<Record<string, string>>({})
  // Approver-editable cost per kg of a raw-material delivery — starts at what the receiver typed, else the last
  // price paid for that product, else a known guess; the approver can type any real price over it.
  const [intakePrices, setIntakePrices] = useState<Record<string, string>>({})
  function intakePriceFor(c: Capture) {
    return intakePrices[c.id] ?? (c.suggested_intake_price ? String(c.suggested_intake_price) : '')
  }
  function dispatchPriceFor(c: Capture) {
    return dispatchPrices[c.id] ?? (c.suggested_dispatch_price ? String(c.suggested_dispatch_price) : '')
  }

  // Customer WhatsApp, per capture id — pre-filled from the number the
  // dispatcher logged (stored in buyer_name for dispatch captures), editable
  // so the approver can message the customer before signing off.
  const [waNumbers, setWaNumbers] = useState<Record<string, string>>({})
  function waNumberFor(c: Capture) {
    return waNumbers[c.id] ?? ((c.customer_phone || c.buyer_name || '')).replace(/\D/g, '')
  }
  function sendWhatsApp(c: Capture) {
    const num = waNumberFor(c)
    if (num.length < 8) return
    const dest = (c.notes || '').trim()
    const text = tc('factory_approvals.whatsapp_message', {
      product: c.product_name || '',
      qty: c.quantity ?? '',
      dest: dest ? tc('factory_approvals.whatsapp_dest', { dest }) : '',
    })
    window.open(`https://wa.me/${num}?text=${encodeURIComponent(text)}`, '_blank', 'noopener,noreferrer')
  }

  // photo lightbox
  const [zoom, setZoom] = useState<string | null>(null)
  const [brokenPhotos, setBrokenPhotos] = useState<Set<string>>(new Set())

  useEffect(() => {
    if (!authReady || !session) return
    fetch('/api/pos/config', { headers: session.headers }).then(r => r.json()).catch(() => {})
    load()
  }, [authReady, session])

  async function load() {
    if (!session) return
    setLoading(true)
    try {
      const res = await fetch('/api/pos/factory/capture?status=pending&limit=100', { headers: session.headers })
      const data = res.ok ? await res.json() : { captures: [] }
      // Dispatches carry the sale price — only roles with capture.approve_dispatch
      // (owner, production manager) see or decide them; the PATCH enforces it too.
      const canDispatch = hasPermission(session.role, 'capture.approve_dispatch')
      setCaptures((data.captures || []).filter((c: Capture) => c.type !== 'dispatch' || canDispatch))
    } catch (e) {
      console.error('Approvals load error:', e)
    } finally {
      setLoading(false)
    }
  }

  async function decide(c: Capture, status: 'approved' | 'rejected', rejection_reason?: string, allowOverStock = false) {
    if (!session) return
    let dispatch_price: number | undefined
    if (status === 'approved' && c.type === 'dispatch') {
      const parsed = Number(dispatchPriceFor(c))
      if (dispatchPriceFor(c).trim() === '' || !Number.isFinite(parsed) || parsed < 0) {
        setError(tc('factory_approvals.error_valid_dispatch_price'))
        return
      }
      dispatch_price = parsed
    }
    let intake_price_per_kg: number | undefined
    if (status === 'approved' && c.type === 'intake_arrival' && intakePriceFor(c).trim() !== '') {
      const ip = Number(intakePriceFor(c))
      if (!Number.isFinite(ip) || ip < 0) { setError(tc('factory_approvals.error_valid_intake_price')); return }
      intake_price_per_kg = ip
    }
    if (status === 'approved' && c.type === 'intake_arrival' && Number(paidNow[c.id]) > 0 && !(Number(intakePriceFor(c)) > 0)) {
      setError(tc('factory_approvals.error_price_before_paid')); return
    }
    const customer_phone = status === 'approved' && c.type === 'dispatch' && waNumberFor(c).length >= 8 ? waNumberFor(c) : undefined
    setBusy(c.id)
    setError(null)
    const payload = { id: c.id, status, ...(rejection_reason ? { rejection_reason } : {}), ...(dispatch_price !== undefined ? { dispatch_price } : {}), ...(intake_price_per_kg !== undefined ? { intake_price_per_kg } : {}), ...(customer_phone ? { customer_phone } : {}),
      ...(status === 'approved' && (c.type === 'dispatch' || c.type === 'intake_arrival') ? {
        ...(Number(paidNow[c.id]) > 0 ? { amount_paid: Number(paidNow[c.id]), payment_method: payMethod[c.id] || 'cash' } : {}),
        ...(dueDates[c.id] ? { due_date: dueDates[c.id] } : {}),
      } : {}),
      ...(allowOverStock ? { allow_over_stock: true } : {}) }
    try {
      const res = await fetch('/api/pos/factory/capture', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', ...session.headers },
        body: JSON.stringify(payload),
      })
      if (res.status === 405) {
        // PATCH not supported on this deployment — surface clearly
        setPatchUnsupported(true)
        setError(tc('factory_approvals.error_patch_unsupported'))
        setBusy(null)
        return
      }
      const data = await res.json().catch(() => ({}))
      if (res.status === 409 && data.error === 'over_stock') {
        // More leaving than was ever logged as made or received. The approver may know better (production
        // logged late), so ask, and send the override explicitly so it is recorded.
        setBusy(null)
        if (window.confirm(data.message)) await decide(c, status, rejection_reason, true)
        return
      }
      if (!res.ok) {
        setError(data.error || tc('factory_approvals.error_action_failed'))
        setBusy(null)
        return
      }
      // remove from pending list
      setCaptures(prev => prev.filter(x => x.id !== c.id))
      setRejecting(null)
      setReason('')
    } catch {
      // No signal: keep a non-dispatch decision on this device and send it when back online. A dispatch needs
      // the server's stock check and a price, so it is not queued.
      if (c.type !== 'dispatch' && await queueWrite(session, '/api/pos/factory/capture', 'PATCH', payload, 'approve')) {
        setCaptures(prev => prev.filter(x => x.id !== c.id))
        setRejecting(null)
        setReason('')
      } else {
        setError(tc('factory_approvals.error_network'))
      }
    } finally {
      setBusy(null)
    }
  }

  function submitReject() {
    if (!rejecting) return
    if (!reason.trim()) { setError(tc('factory_approvals.error_reason_required')); return }
    decide(rejecting, 'rejected', reason.trim())
  }

  if (!authReady || !session) {
    return <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', background: '#0f172a', color: '#f1f5f9', fontFamily: 'system-ui, sans-serif' }}>{tc('factory_approvals.loading')}</div>
  }

  // Approvals carry a per-dispatch price (auto-filled, amendable) that the
  // dispatching staff member must never see — so this whole screen,
  // including the pending list, is gated on capture.approve rather than
  // relying on the PATCH endpoint alone to keep them out.
  if (!hasPermission(session.role, 'capture.approve')) {
    return (
      <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', background: '#0f172a', color: '#f1f5f9', fontFamily: 'system-ui, sans-serif', padding: 24, textAlign: 'center' }}>
        <div>
          <div style={{ fontSize: 15, fontWeight: 700 }}>{tc('factory_approvals.access_denied_title')}</div>
          <div style={{ fontSize: 13, color: '#94a3b8', marginTop: 6 }}>{tc('factory_approvals.access_denied_subtitle')}</div>
        </div>
      </div>
    )
  }

  return (
    <div className="pos-screen" style={{ minHeight: '100vh', background: '#0f172a', color: '#f1f5f9', fontFamily: 'system-ui, sans-serif' }}>
      {/* Header */}
      <div style={{ background: '#1e293b', borderBottom: '1px solid #334155', padding: '16px 24px', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
          <button onClick={() => router.push('/factory')} style={{ background: '#334155', border: 'none', color: '#94a3b8', width: 36, height: 36, borderRadius: 8, cursor: 'pointer', fontSize: 18 }}>←</button>
          <div>
            <div style={{ fontSize: 20, fontWeight: 700, color: ACC }}>{tc('factory_approvals.header_title')}</div>
            <div style={{ fontSize: 12, color: '#94a3b8' }}>{tc('factory_approvals.header_count' + (captures.length === 1 ? '' : '_plural'), { count: captures.length })}</div>
          </div>
        </div>
        <button onClick={load} style={{ background: '#334155', border: 'none', color: '#94a3b8', padding: '8px 16px', borderRadius: 8, cursor: 'pointer', fontSize: 13 }}>{tc('factory_approvals.refresh')}</button>
      </div>

      {/* Account bar — language + sign out, same slim row on every factory screen.
          This file has no `tokens` object (unlike most factory screens); it uses
          literal hex colors throughout, so the bar mirrors that convention
          (#1e293b/#334155/#0f172a/#94a3b8 match this file's own surface/border/bg/muted). */}
      <div style={{ background: '#1e293b', borderBottom: '1px solid #334155', padding: '6px 20px 8px', display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 8 }}>
        <LanguageToggle inline />
        <button onClick={() => { localStorage.removeItem('pos_staff'); router.push('/') }}
          style={{ background: '#0f172a', border: '1px solid #334155', color: '#94a3b8', padding: '5px 10px', borderRadius: 8, cursor: 'pointer', fontSize: 11, fontWeight: 600 }}>
          {tc('common.sign_out')}
        </button>
      </div>

      <div style={{ padding: '24px', maxWidth: 900, margin: '0 auto' }}>
        {error && (
          <div className="pos-banner" style={{ background: '#7f1d1d', border: `1px solid ${BAD}`, borderRadius: 10, padding: '12px 16px', marginBottom: 16, color: '#fee2e2', fontSize: 13 }}>{error}</div>
        )}
        {patchUnsupported && (
          <div className="pos-banner" style={{ background: '#451a03', border: `1px solid ${WARN}`, borderRadius: 10, padding: '12px 16px', marginBottom: 16, color: '#fde68a', fontSize: 13 }}>
            {tc('factory_approvals.patch_unsupported_note')}
          </div>
        )}

        {loading ? (
          <div style={{ padding: 60, textAlign: 'center', color: '#64748b', fontSize: 13 }}>{tc('factory_approvals.loading_captures')}</div>
        ) : captures.length === 0 ? (
          <div className="pos-reveal" style={{ background: '#1e293b', border: '1px solid #334155', borderRadius: 12, padding: 60, textAlign: 'center' }}>
            <div className="pos-success-icon" style={{ fontSize: 48, marginBottom: 12 }}>✅</div>
            <div style={{ fontSize: 16, fontWeight: 700 }}>{tc('factory_approvals.empty_title')}</div>
            <div style={{ fontSize: 13, color: '#64748b', marginTop: 4 }}>{tc('factory_approvals.empty_subtitle')}</div>
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            {captures.map((c, idx) => {
              const meta = TYPE_META[c.type]
              const working = busy === c.id
              return (
                <div key={c.id} className="pos-item" style={{ background: '#1e293b', border: '1px solid #334155', borderRadius: 12, padding: 16, display: 'flex', gap: 16, animationDelay: `${Math.min(idx, 8) * 40}ms` }}>
                  {/* thumbnail */}
                  {c.photo_url && !brokenPhotos.has(c.id) ? (
                    /* eslint-disable-next-line @next/next/no-img-element */
                    <img loading="lazy" decoding="async" src={c.photo_url} alt="capture" onClick={() => setZoom((c as any).photo_url_full || c.photo_url)} onError={() => setBrokenPhotos(prev => new Set(prev).add(c.id))} style={{ width: 96, height: 96, borderRadius: 10, objectFit: 'cover', border: `2px solid ${meta.color}55`, cursor: 'zoom-in', flexShrink: 0 }} />
                  ) : (
                    <div title={c.photo_url && brokenPhotos.has(c.id) ? tc('factory_approvals.photo_unavailable') : undefined} style={{ width: 96, height: 96, borderRadius: 10, background: '#0f172a', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 28, flexShrink: 0 }}>{meta.icon}</div>
                  )}

                  {/* body */}
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 6, flexWrap: 'wrap' }}>
                      <span style={{ background: `${meta.color}22`, color: meta.color, padding: '3px 10px', borderRadius: 6, fontSize: 11, fontWeight: 700 }}>{meta.icon} {typeLabel(tc, c.type)}</span>
                      <span style={{ fontSize: 11, color: '#64748b' }}>{c.captured_by_staff?.name || tc('factory_approvals.operator_fallback')} · {timeAgo(tc, c.created_at)}</span>
                    </div>
                    <div style={{ fontSize: 16, fontWeight: 700, color: '#f1f5f9' }}>{c.product_name || tc('factory_approvals.product_unspecified')}</div>
                    <div style={{ fontSize: 13, color: '#94a3b8', marginTop: 2 }}>
                      {c.quantity != null ? `${c.quantity} ${c.type === 'packaging' ? 'items' : isWholeNutName(c.product_name) ? 'pcs' : 'kg'}` : tc('factory_approvals.no_quantity')}
                    </div>
                    {c.notes && <div style={{ fontSize: 13, color: '#cbd5e1', marginTop: 8, background: '#0f172a', borderRadius: 8, padding: '8px 12px', lineHeight: 1.4 }}>{c.notes}</div>}
                    {c.sale_price != null && (
                      <div style={{ fontSize: 12, color: GOOD, marginTop: 8, fontWeight: 700 }}>
                        {c.buyer_name
                          ? tc('factory_approvals.sold_with_buyer', { buyer: c.buyer_name, price: c.sale_price })
                          : tc('factory_approvals.sold_no_buyer', { price: c.sale_price })}
                      </div>
                    )}

                    {/* Dispatch price — approver-only, auto-filled, amendable before Approve.
                        The dispatcher who submitted this capture never sees this field or its
                        value (see redactDispatchPriceForNonApprovers in the API route). */}
                    {c.type === 'dispatch' && (
                      <div style={{ marginTop: 10, background: '#0f172a', border: '1px solid #334155', borderRadius: 8, padding: '10px 12px' }}>
                        <label style={{ display: 'block', fontSize: 11, fontWeight: 700, color: '#94a3b8', marginBottom: 6, textTransform: 'uppercase', letterSpacing: 0.5 }}>
                          {tc('factory_approvals.dispatch_price_label')}
                        </label>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <input
                            type="number" inputMode="decimal" min="0" placeholder="0"
                            value={dispatchPriceFor(c)}
                            disabled={working}
                            onChange={e => setDispatchPrices(prev => ({ ...prev, [c.id]: e.target.value }))}
                            style={{ width: 120, background: 'rgba(255,255,255,0.06)', border: '1.5px solid rgba(255,255,255,0.12)', borderRadius: 8, color: '#f1f5f9', padding: '8px 10px', fontSize: 14, outline: 'none', boxSizing: 'border-box' }}
                          />
                          {c.quantity != null && dispatchPriceFor(c).trim() !== '' && (
                            <span style={{ fontSize: 12, color: '#94a3b8', fontWeight: 600 }}>
                              {tc('factory_approvals.dispatch_price_total', { total: (Number(dispatchPriceFor(c)) * c.quantity).toLocaleString() })}
                            </span>
                          )}
                        </div>
                        <div style={{ fontSize: 11, color: '#64748b', marginTop: 6 }}>
                          {c.suggested_dispatch_price
                            ? tc('factory_approvals.dispatch_price_hint', { default: Number(c.suggested_dispatch_price).toLocaleString() })
                            : tc('factory_approvals.dispatch_price_hint_none')}
                        </div>
                      </div>
                    )}

                    {/* Cost per kg of a delivery — auto-filled, amendable before Approve; drives stock value and cost. */}
                    {c.type === 'intake_arrival' && (
                      <div style={{ marginTop: 10, background: '#0f172a', border: '1px solid #334155', borderRadius: 8, padding: '10px 12px' }}>
                        <label style={{ display: 'block', fontSize: 11, fontWeight: 700, color: '#94a3b8', marginBottom: 6, textTransform: 'uppercase', letterSpacing: 0.5 }}>
                          {isWholeNutName(c.product_name) ? tc('factory_approvals.intake_price_label_pcs') : tc('factory_approvals.intake_price_label')}
                        </label>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          <input
                            type="number" inputMode="decimal" min="0" placeholder="0"
                            value={intakePriceFor(c)} disabled={working}
                            onChange={e => setIntakePrices(prev => ({ ...prev, [c.id]: e.target.value }))}
                            style={{ width: 140, minHeight: 44, fontVariantNumeric: 'tabular-nums', transition: 'border-color 150ms ease-out', background: 'rgba(255,255,255,0.06)', border: '1.5px solid rgba(255,255,255,0.12)', borderRadius: 8, color: '#f1f5f9', padding: '8px 10px', fontSize: 16, outline: 'none', boxSizing: 'border-box' }}
                          />
                          {c.quantity != null && Number(intakePriceFor(c)) > 0 && (
                            <span style={{ fontSize: 12, color: '#94a3b8', fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>
                              {tc('factory_approvals.intake_price_total', { total: (Number(intakePriceFor(c)) * c.quantity).toLocaleString() })}
                            </span>
                          )}
                        </div>
                        <div style={{ fontSize: 11, color: '#64748b', marginTop: 6 }}>{tc('factory_approvals.intake_price_hint')}</div>
                      </div>
                    )}

                    {/* Customer WhatsApp — message the customer before approving.
                        Opens WhatsApp with a pre-filled "awaiting approval" note. */}
                    {c.type === 'dispatch' && (
                      <div style={{ marginTop: 10, background: '#0f172a', border: '1px solid #334155', borderRadius: 8, padding: '10px 12px' }}>
                        <label style={{ display: 'block', fontSize: 11, fontWeight: 700, color: '#94a3b8', marginBottom: 6, textTransform: 'uppercase', letterSpacing: 0.5 }}>
                          📱 {tc('factory_approvals.whatsapp_label')}
                        </label>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          <input
                            type="tel" inputMode="tel"
                            value={waNumberFor(c)}
                            onChange={e => setWaNumbers(prev => ({ ...prev, [c.id]: e.target.value.replace(/\D/g, '') }))}
                            placeholder={tc('factory_approvals.whatsapp_placeholder')}
                            style={{ flex: 1, minWidth: 150, background: 'rgba(255,255,255,0.06)', border: '1.5px solid rgba(255,255,255,0.12)', borderRadius: 8, color: '#f1f5f9', padding: '8px 10px', fontSize: 14, outline: 'none', boxSizing: 'border-box' }}
                          />
                          <button type="button" onClick={() => sendWhatsApp(c)} disabled={waNumberFor(c).length < 8}
                            style={{ background: '#25D366', border: 'none', color: '#052e16', padding: '9px 14px', borderRadius: 8, fontWeight: 700, fontSize: 13, cursor: waNumberFor(c).length < 8 ? 'not-allowed' : 'pointer', opacity: waNumberFor(c).length < 8 ? 0.4 : 1 }}>
                            💬 {tc('factory_approvals.whatsapp_send')}
                          </button>
                        </div>
                        <div style={{ fontSize: 11, color: '#64748b', marginTop: 6 }}>{tc('factory_approvals.whatsapp_hint')}</div>
                      </div>
                    )}

                    {/* Payment — what was paid at hand-over, and when the rest is due. */}
                    {(c.type === 'dispatch' || c.type === 'intake_arrival') && (
                      <div style={{ marginTop: 10, background: '#0f172a', border: '1px solid #334155', borderRadius: 8, padding: '10px 12px' }}>
                        <label style={{ display: 'block', fontSize: 11, fontWeight: 700, color: '#94a3b8', marginBottom: 6, textTransform: 'uppercase', letterSpacing: 0.5 }}>
                          💰 {tc('factory_approvals.money_title')}
                        </label>
                        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                          <input type="number" inputMode="decimal" min="0" disabled={working}
                            value={paidNow[c.id] ?? ''} onChange={e => setPaidNow(p => ({ ...p, [c.id]: e.target.value }))}
                            placeholder={tc('factory_approvals.money_paid_now')}
                            style={{ flex: 1, minWidth: 120, background: 'rgba(255,255,255,0.06)', border: '1.5px solid rgba(255,255,255,0.12)', borderRadius: 8, color: '#f1f5f9', padding: '8px 10px', fontSize: 16 }} />
                          <select value={payMethod[c.id] || 'cash'} disabled={working} onChange={e => setPayMethod(p => ({ ...p, [c.id]: e.target.value }))}
                            style={{ background: 'rgba(255,255,255,0.06)', border: '1.5px solid rgba(255,255,255,0.12)', borderRadius: 8, color: '#f1f5f9', padding: '8px 10px', fontSize: 14 }}>
                            {['cash', 'mobile_money', 'bank', 'cheque', 'other'].map(m => <option key={m} value={m} style={{ color: '#000' }}>{tc('factory_approvals.method_' + m)}</option>)}
                          </select>
                        </div>
                        <label style={{ display: 'block', fontSize: 11, color: '#94a3b8', margin: '8px 0 4px' }}>{tc('factory_approvals.money_due')}</label>
                        <input type="date" disabled={working} value={dueDates[c.id] ?? ''} onChange={e => setDueDates(p => ({ ...p, [c.id]: e.target.value }))}
                          style={{ background: 'rgba(255,255,255,0.06)', border: '1.5px solid rgba(255,255,255,0.12)', borderRadius: 8, color: '#f1f5f9', padding: '8px 10px', fontSize: 14 }} />
                        <div style={{ fontSize: 11, color: '#64748b', marginTop: 6 }}>{tc('factory_approvals.money_hint')}</div>
                      </div>
                    )}

                    {/* actions */}
                    <div style={{ display: 'flex', gap: 10, marginTop: 12 }}>
                      <button onClick={() => decide(c, 'approved')} disabled={working || patchUnsupported} className="pos-btn-primary"
                        style={{ background: working ? '#334155' : GOOD, border: 'none', color: working ? '#94a3b8' : '#062b14', padding: '10px 20px', borderRadius: 8, cursor: working || patchUnsupported ? 'not-allowed' : 'pointer', fontWeight: 700, fontSize: 14, opacity: working || patchUnsupported ? 0.5 : 1 }}>
                        {working ? '…' : tc('factory_approvals.approve')}
                      </button>
                      <button onClick={() => { setRejecting(c); setReason(''); setError(null) }} disabled={working || patchUnsupported}
                        style={{ background: 'transparent', border: `1px solid ${BAD}`, color: BAD, padding: '10px 20px', borderRadius: 8, cursor: working || patchUnsupported ? 'not-allowed' : 'pointer', fontWeight: 700, fontSize: 14, opacity: working || patchUnsupported ? 0.5 : 1 }}>
                        {tc('factory_approvals.reject')}
                      </button>
                    </div>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* Reject modal */}
      {rejecting && (
        <div onClick={() => !busy && setRejecting(null)} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.6)', zIndex: 300, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20 }}>
          <div onClick={e => e.stopPropagation()} className="pos-sheet" style={{ background: '#1e293b', borderRadius: 16, padding: 24, width: '100%', maxWidth: 440, border: `1px solid ${BAD}55` }}>
            <div style={{ fontSize: 17, fontWeight: 800, marginBottom: 4 }}>{tc('factory_approvals.reject_modal_title')}</div>
            <div style={{ fontSize: 13, color: '#94a3b8', marginBottom: 16 }}>{TYPE_META[rejecting.type].icon} {rejecting.product_name || tc('factory_approvals.product_unspecified_short')} · {rejecting.quantity ?? '—'} {rejecting.type === 'packaging' ? 'items' : 'kg'}</div>
            <label style={{ display: 'block', fontSize: 12, fontWeight: 700, color: '#94a3b8', marginBottom: 6, textTransform: 'uppercase', letterSpacing: 1 }}>{tc('factory_approvals.reason_label')}</label>
            <textarea value={reason} onChange={e => setReason(e.target.value)} rows={3} autoFocus placeholder={tc('factory_approvals.reason_placeholder')}
              style={{ width: '100%', padding: '12px 14px', background: '#0f172a', border: '1px solid #334155', borderRadius: 10, color: '#f1f5f9', fontSize: 14, outline: 'none', boxSizing: 'border-box', resize: 'vertical', fontFamily: 'system-ui, sans-serif' }} />
            {error && <div style={{ color: BAD, fontSize: 13, marginTop: 10 }}>{error}</div>}
            <div style={{ display: 'flex', gap: 10, marginTop: 18 }}>
              <button onClick={() => setRejecting(null)} disabled={!!busy} style={{ flex: 1, background: '#334155', border: 'none', color: '#e2e8f0', padding: '12px', borderRadius: 10, cursor: busy ? 'not-allowed' : 'pointer', fontWeight: 600, fontSize: 14, opacity: busy ? 0.5 : 1 }}>{tc('factory_approvals.cancel')}</button>
              <button onClick={submitReject} disabled={!!busy} style={{ flex: 1, background: BAD, border: 'none', color: '#fff', padding: '12px', borderRadius: 10, cursor: busy ? 'not-allowed' : 'pointer', fontWeight: 700, fontSize: 14, opacity: busy ? 0.5 : 1 }}>{busy ? tc('factory_approvals.rejecting') : tc('factory_approvals.confirm_reject')}</button>
            </div>
          </div>
        </div>
      )}

      {/* Photo lightbox */}
      {zoom && (
        <div onClick={() => setZoom(null)} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.9)', zIndex: 400, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20, cursor: 'zoom-out' }}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={zoom} alt="capture full" onError={() => setZoom(null)} style={{ maxWidth: '100%', maxHeight: '100%', borderRadius: 12 }} />
        </div>
      )}
    </div>
  )
}
