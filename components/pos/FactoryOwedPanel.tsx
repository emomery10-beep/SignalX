'use client'
// "Customers owe you" → who, how much, and a way to record that they paid. One row per approved dispatch
// still open; recording a payment reduces the balance here, on the Overview tile and in the CFO (same table).
import { useState, useEffect, useCallback } from 'react'
import { useLang } from '@/components/LanguageProvider'

interface Item {
  capture_id: string; party_name: string; product_name: string; quantity: number
  value: number; paid: number; outstanding: number; due_date: string; days_overdue: number
}

const METHODS = ['cash', 'mobile_money', 'bank', 'cheque', 'other']
const ACC = '#d08a59'
const RED = '#dc2626'
const field: React.CSSProperties = {
  minHeight: 40, padding: '0 10px', borderRadius: 8, border: '1px solid var(--b)', background: 'var(--sf)',
  color: 'var(--tx)', fontSize: 14, fontFamily: 'inherit', width: '100%', boxSizing: 'border-box',
}

export default function FactoryOwedPanel({ currencySymbol, selectedLocation, onChanged }: {
  currencySymbol: string; selectedLocation: string; onChanged?: () => void
}) {
  const { tc } = useLang()
  const [items, setItems] = useState<Item[] | null>(null)
  const [open, setOpen] = useState(false)
  const [paying, setPaying] = useState<string | null>(null)
  const [amount, setAmount] = useState('')
  const [method, setMethod] = useState('cash')
  const [reference, setReference] = useState('')
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)
  function money(n: number) { return currencySymbol + Math.round(n).toLocaleString() }

  const load = useCallback(async () => {
    try {
      const qs = selectedLocation && selectedLocation !== 'all' ? `?location_id=${encodeURIComponent(selectedLocation)}` : ''
      const r = await fetch('/api/pos/factory/payments' + qs)
      if (!r.ok) { setItems(null); return }
      const d = await r.json()
      setItems(d.ready === false ? null : (d.receivables || []))
    } catch { setItems(null) }
  }, [selectedLocation])
  useEffect(() => { load() }, [load])

  async function save(it: Item) {
    const value = Number(amount)
    if (!Number.isFinite(value) || value <= 0) return
    setBusy(true); setMsg(null)
    try {
      const r = await fetch('/api/pos/factory/payments', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ capture_id: it.capture_id, amount: value, method, reference: reference.trim() || undefined, client_tx_id: `pay-${it.capture_id}-${Date.now()}` }),
      })
      const d = await r.json().catch(() => ({}))
      if (!r.ok) { setMsg({ kind: 'err', text: d.error || tc('pos_factory.owed_error') }); return }
      setMsg({ kind: 'ok', text: tc('pos_factory.owed_saved') })
      setPaying(null); setAmount(''); setReference('')
      await load(); onChanged?.()
    } catch { setMsg({ kind: 'err', text: tc('pos_factory.owed_error') }) } finally { setBusy(false) }
  }

  if (!items || items.length === 0) return null

  return (
    <div style={{ marginBottom: 16, background: 'var(--sf)', border: '1px solid var(--b)', borderRadius: 12, padding: '10px 12px' }}>
      <button onClick={() => setOpen(o => !o)} aria-expanded={open}
        style={{ width: '100%', display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: 'none', border: 'none', cursor: 'pointer', color: 'var(--tx)', fontFamily: 'inherit', padding: 0, minHeight: 32 }}>
        <span style={{ fontSize: 13, fontWeight: 700 }}>{tc('pos_factory.owed_title', { count: items.length })}</span>
        <span style={{ fontSize: 12, color: ACC, fontWeight: 700 }}>{open ? tc('pos_factory.owed_hide') : tc('pos_factory.owed_show')}</span>
      </button>

      {open && (
        <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 10 }}>
          {msg && <div role={msg.kind === 'err' ? 'alert' : 'status'} style={{ fontSize: 12, color: msg.kind === 'err' ? RED : '#16a34a' }}>{msg.text}</div>}
          {items.map(it => (
            <div key={it.capture_id} style={{ border: `1px solid ${it.days_overdue > 0 ? 'rgba(220,38,38,.4)' : 'var(--b)'}`, borderRadius: 10, padding: '10px 12px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10 }}>
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontWeight: 700, fontSize: 14, color: 'var(--tx)' }}>{it.party_name || tc('pos_factory.owed_unknown')}</div>
                  <div style={{ fontSize: 12, color: 'var(--tx3)', marginTop: 2 }}>{it.product_name} · {it.quantity.toLocaleString()}</div>
                </div>
                <div style={{ textAlign: 'right', flexShrink: 0 }}>
                  <div style={{ fontWeight: 800, fontSize: 15, color: 'var(--tx)' }}>{money(it.outstanding)}</div>
                  <div style={{ fontSize: 11, color: it.days_overdue > 0 ? RED : 'var(--tx3)' }}>
                    {it.days_overdue > 0 ? tc('pos_factory.owed_days_overdue', { count: it.days_overdue }) : tc('pos_factory.owed_due_on', { date: it.due_date })}
                  </div>
                </div>
              </div>
              {it.paid > 0 && <div style={{ fontSize: 11, color: 'var(--tx3)', marginTop: 4 }}>{tc('pos_factory.owed_paid_of', { paid: money(it.paid), total: money(it.value) })}</div>}

              {paying === it.capture_id ? (
                <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <label style={{ fontSize: 12, color: 'var(--tx2)', display: 'flex', flexDirection: 'column', gap: 4 }}>{tc('pos_factory.owed_amount')}
                    <input type="number" inputMode="decimal" min={0} value={amount} onChange={e => setAmount(e.target.value)} placeholder={String(it.outstanding)} style={field} />
                  </label>
                  <label style={{ fontSize: 12, color: 'var(--tx2)', display: 'flex', flexDirection: 'column', gap: 4 }}>{tc('pos_factory.owed_method')}
                    <select value={method} onChange={e => setMethod(e.target.value)} style={field}>
                      {METHODS.map(m => <option key={m} value={m}>{tc('pos_factory.owed_method_' + m)}</option>)}
                    </select>
                  </label>
                  <label style={{ fontSize: 12, color: 'var(--tx2)', display: 'flex', flexDirection: 'column', gap: 4 }}>{tc('pos_factory.owed_reference')}
                    <input value={reference} maxLength={120} onChange={e => setReference(e.target.value)} style={field} />
                  </label>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <button onClick={() => save(it)} disabled={busy || !(Number(amount) > 0)}
                      style={{ flex: 1, minHeight: 40, borderRadius: 10, border: 'none', background: ACC, color: '#1a1206', fontWeight: 700, fontSize: 13, cursor: 'pointer', opacity: busy || !(Number(amount) > 0) ? 0.6 : 1 }}>
                      {tc('pos_factory.owed_save')}
                    </button>
                    <button onClick={() => setPaying(null)}
                      style={{ minHeight: 40, padding: '0 16px', borderRadius: 10, border: '1px solid var(--b)', background: 'transparent', color: 'var(--tx2)', fontSize: 13, cursor: 'pointer' }}>
                      {tc('pos_factory.owed_cancel')}
                    </button>
                  </div>
                </div>
              ) : (
                <button onClick={() => { setPaying(it.capture_id); setAmount(String(it.outstanding)); setMsg(null) }}
                  style={{ marginTop: 10, minHeight: 40, padding: '0 14px', borderRadius: 10, border: `1px solid ${ACC}`, background: 'transparent', color: ACC, fontWeight: 700, fontSize: 13, cursor: 'pointer' }}>
                  {tc('pos_factory.owed_record')}
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
