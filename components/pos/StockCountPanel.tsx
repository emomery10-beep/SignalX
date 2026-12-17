'use client'
// Stock count: walk the shelves, type what you actually see next to what the system says, review
// the differences (with their money value), then confirm. Confirming sets each counted item's stock
// to the counted number and records the variance (shrinkage / overage) through /api/pos/stock-count.
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { useLang } from '@/components/LanguageProvider'
import { formatMoney } from '@/lib/pos-format'

const GREEN = '#15803d'
const RED = '#b91c1c'
const AMBER = '#a16207'
const STALE_DAYS = 30

export interface CountItem { id: string; name: string; stock_qty: number; cost_price?: number | null; unit?: string | null; sku?: string | null; category?: string | null }

interface Props {
  items: CountItem[]
  currencySymbol: string
  accent: string
  selectedLocation: string
  onClose: () => void
  /** Called after a successful count so the page can show the new stock numbers straight away. */
  onApplied: (counted: Record<string, number>) => void
}

type LastMap = Record<string, { at: string; variance: number }>
type Session = { session_ref: string; at: string; items: number; shortage_value: number; overage_value: number }

const parseQty = (v: string): number | null => {
  let t = v.trim().replace(/\s/g, '')
  if (t === '') return null
  // "1,000" / "12,500,000" are thousands separators; "2,5" is a decimal comma.
  if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(t)) t = t.replace(/,/g, '')
  else t = t.replace(',', '.')
  const n = Number(t)
  return Number.isFinite(n) && n >= 0 ? n : NaN
}
const r3 = (n: number) => Math.round(n * 1000) / 1000

export default function StockCountPanel({ items, currencySymbol, accent, selectedLocation, onClose, onApplied }: Props) {
  const { tc } = useLang()
  const t = (k: string, v?: Record<string, string | number>) => tc('pos_app.sc_' + k, v)
  const fmt = (n: number) => formatMoney(currencySymbol, n)

  const [entries, setEntries] = useState<Record<string, string>>({})
  const [search, setSearch] = useState('')
  const [onlyStale, setOnlyStale] = useState(false)
  const [step, setStep] = useState<'count' | 'review' | 'done'>('count')
  const [note, setNote] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')
  const [last, setLast] = useState<LastMap>({})
  const [sessions, setSessions] = useState<Session[]>([])
  const headingRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const [result, setResult] = useState<{ counted: number; changed: number; shortage_value: number; overage_value: number; skipped: number; failed: number; moved: number } | null>(null)

  // Draft survives an accidental close / refresh (per-viewer convenience only).
  const draftKey = 'pos-stock-count-draft:' + selectedLocation
  useEffect(() => {
    try { const d = sessionStorage.getItem(draftKey); if (d) setEntries(JSON.parse(d)) } catch { /* private mode */ }
  }, [draftKey])
  useEffect(() => {
    try { sessionStorage.setItem(draftKey, JSON.stringify(entries)) } catch { /* private mode */ }
  }, [entries, draftKey])

  useEffect(() => {
    let cancelled = false
    const q = selectedLocation !== 'all' ? `?location_id=${encodeURIComponent(selectedLocation)}` : ''
    fetch('/api/pos/stock-count' + q)
      .then(r => (r.ok ? r.json() : null))
      .then(d => { if (!cancelled && d) { setLast(d.last || {}); setSessions(d.sessions || []) } })
      .catch(() => {})
    return () => { cancelled = true }
  }, [selectedLocation])

  // Move focus to the heading when the step changes so keyboard and screen-reader users land on the new content.
  useEffect(() => { headingRef.current?.focus() }, [step])

  // Enter jumps to the next counted-quantity field, so a whole shelf can be counted without touching the mouse.
  const nextOnEnter = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter') return
    e.preventDefault()
    const all = Array.from(listRef.current?.querySelectorAll<HTMLInputElement>('input[data-count]') || [])
    const i = all.indexOf(e.currentTarget)
    if (i >= 0 && all[i + 1]) all[i + 1].focus()
  }

  const daysAgo = (iso?: string) => (iso ? Math.floor((Date.now() - new Date(iso).getTime()) / 86400000) : null)
  const isStale = (id: string) => { const d = daysAgo(last[id]?.at); return d === null || d >= STALE_DAYS }

  const visible = useMemo(() => {
    const q = search.trim().toLowerCase()
    return items.filter(i => (!q || i.name.toLowerCase().includes(q) || (i.sku || '').toLowerCase().includes(q)) && (!onlyStale || isStale(i.id)))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, search, onlyStale, last])

  // Lines the user has typed a number for.
  const lines = useMemo(() => items.flatMap(i => {
    const raw = entries[i.id]
    if (raw === undefined) return []
    const n = parseQty(raw)
    if (n === null) return []
    const system = Number(i.stock_qty) || 0
    const valid = !Number.isNaN(n)
    const counted = valid ? (n as number) : system
    const variance = r3(counted - system)
    return [{ item: i, counted, system, variance, valid, money: variance * (Number(i.cost_price) || 0) }]
  }), [items, entries])

  const invalid = lines.filter(l => !l.valid).length
  const different = lines.filter(l => l.valid && l.variance !== 0)
  const shortage = different.filter(l => l.money < 0).reduce((s, l) => s - l.money, 0)
  const overage = different.filter(l => l.money > 0).reduce((s, l) => s + l.money, 0)

  async function submit() {
    setSubmitting(true); setError('')
    try {
      const res = await fetch('/api/pos/stock-count', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ counts: lines.filter(l => l.valid).map(l => ({ inventory_id: l.item.id, counted_qty: l.counted, expected_qty: l.system })), note }),
      })
      const d = await res.json().catch(() => ({}))
      if (!res.ok) { setError(d.error || t('err_generic')); return }
      const ok = new Set<string>(d.applied || [])
      const applied: Record<string, number> = {}
      lines.filter(l => l.valid && ok.has(l.item.id)).forEach(l => { applied[l.item.id] = l.counted })
      onApplied(applied)
      setResult({ counted: d.counted, changed: d.changed, shortage_value: d.shortage_value, overage_value: d.overage_value, skipped: (d.skipped || []).length, failed: (d.failed || []).length, moved: (d.moved || []).length })
      try { sessionStorage.removeItem(draftKey) } catch { /* ignore */ }
      setStep('done')
    } catch { setError(t('err_generic')) } finally { setSubmitting(false) }
  }

  const card: React.CSSProperties = { background: 'var(--sf)', border: '1px solid var(--b)', borderRadius: 12 }
  const num: React.CSSProperties = { fontVariantNumeric: 'tabular-nums' }
  const note$: React.CSSProperties = { padding: '10px 14px', borderRadius: 8, background: 'var(--ev)', fontSize: 15 }
  const btn = (primary: boolean): React.CSSProperties => ({ minHeight: 44, padding: '0 18px', borderRadius: 10, fontSize: 15, fontWeight: 600, cursor: 'pointer', fontFamily: 'inherit', border: primary ? 'none' : '1px solid var(--b)', background: primary ? accent : 'transparent', color: primary ? '#fff' : 'var(--tx2)' })
  const input: React.CSSProperties = { minHeight: 44, padding: '0 12px', borderRadius: 10, border: '1px solid var(--b)', background: 'var(--ev)', color: 'var(--tx)', fontSize: 16, fontFamily: 'inherit' }

  const varianceChip = (v: number, unit?: string | null) => {
    if (v === 0) return <span style={{ color: GREEN, fontWeight: 600, fontSize: 14 }}><span aria-hidden>✓ </span>{t('matches')}</span>
    const u = unit && unit !== 'item' && unit !== 'pcs' ? ' ' + unit : ''
    return v < 0
      ? <span style={{ color: RED, fontWeight: 700, fontSize: 14 }}><span aria-hidden>▼ </span>{t('short', { n: Math.abs(v) + u })}</span>
      : <span style={{ color: AMBER, fontWeight: 700, fontSize: 14 }}><span aria-hidden>▲ </span>{t('extra', { n: v + u })}</span>
  }

  return (
    <section aria-label={t('title')} style={{ ...card, padding: 16, marginBottom: 16 }}>
      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12, marginBottom: 12 }}>
        <div>
          <div ref={headingRef} tabIndex={-1} style={{ fontSize: 18, fontWeight: 700, color: 'var(--tx)', outline: 'none' }}>{step === 'review' ? t('review_title') : step === 'done' ? t('done_title') : t('title')}</div>
          <div style={{ fontSize: 14, color: 'var(--tx3)', marginTop: 2 }}>{step === 'count' ? t('subtitle') : step === 'review' ? t('review_sub') : ''}</div>
        </div>
        <button onClick={onClose} aria-label={t('close')} style={{ ...btn(false), padding: '0 14px' }}>{t('close')}</button>
      </div>

      {step === 'count' && (
        <>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 12 }}>
            <label style={{ flex: 1, minWidth: 180, display: 'flex', flexDirection: 'column', gap: 4, fontSize: 13, color: 'var(--tx3)', fontWeight: 600 }}>
              {t('search_label')}
              <input value={search} onChange={e => setSearch(e.target.value)} placeholder={t('search_ph')} style={input} />
            </label>
            <button onClick={() => setOnlyStale(s => !s)} aria-pressed={onlyStale} style={{ ...btn(false), alignSelf: 'flex-end', borderColor: onlyStale ? accent : 'var(--b)', color: onlyStale ? accent : 'var(--tx2)' }}>
              {t('only_stale', { n: STALE_DAYS })}
            </button>
          </div>

          {sessions[0] && (
            <div style={{ fontSize: 13, color: 'var(--tx3)', marginBottom: 12 }}>
              {t('last_session', { d: daysAgo(sessions[0].at) ?? 0, n: sessions[0].items })}
            </div>
          )}

          {visible.length === 0 ? (
            <div style={{ padding: 24, textAlign: 'center', color: 'var(--tx3)', fontSize: 15 }}>{items.length === 0 ? t('nothing_to_count') : t('no_match')}</div>
          ) : (
            <div ref={listRef} style={{ border: '1px solid var(--b)', borderRadius: 10, overflow: 'hidden' }}>
              {visible.map((i, idx) => {
                const raw = entries[i.id] ?? ''
                const n = parseQty(raw)
                const system = Number(i.stock_qty) || 0
                const bad = raw !== '' && Number.isNaN(n)
                const v = n !== null && !Number.isNaN(n) ? r3((n as number) - system) : null
                const ld = daysAgo(last[i.id]?.at)
                return (
                  <div key={i.id} style={{ display: 'grid', gridTemplateColumns: 'minmax(0,1fr) auto', gap: 12, alignItems: 'center', padding: '10px 14px', borderTop: idx ? '1px solid var(--b)' : 'none', background: 'var(--sf)' }}>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--tx)', overflowWrap: 'anywhere' }}>{i.name}</div>
                      <div style={{ fontSize: 13, color: 'var(--tx3)' }}>
                        {t('system_says', { n: system })}{i.unit && i.unit !== 'item' && i.unit !== 'pcs' ? ' ' + i.unit : ''}
                        {' · '}{ld === null ? t('never_counted') : t('counted_ago', { d: ld })}
                      </div>
                      {v !== null && <div style={{ marginTop: 2 }}>{varianceChip(v, i.unit)}</div>}
                      {bad && <div role="alert" style={{ fontSize: 13, color: RED, marginTop: 2 }}>{t('bad_number')}</div>}
                    </div>
                    <label style={{ display: 'flex', flexDirection: 'column', gap: 2, fontSize: 12, color: 'var(--tx3)', fontWeight: 600 }}>
                      {t('counted_label')}
                      <input data-count inputMode="decimal" enterKeyHint="next" onKeyDown={nextOnEnter} value={raw} onChange={e => setEntries(p => ({ ...p, [i.id]: e.target.value }))} placeholder="—" aria-label={t('counted_for', { name: i.name })}
                        style={{ ...input, ...num, width: 96, textAlign: 'right', borderColor: bad ? RED : 'var(--b)' }} />
                    </label>
                  </div>
                )
              })}
            </div>
          )}

          <div style={{ position: 'sticky', bottom: 0, zIndex: 10, background: 'var(--sf)', borderTop: '1px solid var(--b)', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, marginTop: 14, padding: '10px 0', flexWrap: 'wrap' }}>
            <div style={{ ...num, fontSize: 14, color: 'var(--tx2)' }}>{t('progress', { a: lines.filter(l => l.valid).length, b: items.length })}</div>
            <button disabled={lines.filter(l => l.valid).length === 0 || invalid > 0} onClick={() => setStep('review')}
              style={{ ...btn(true), opacity: lines.filter(l => l.valid).length === 0 || invalid > 0 ? 0.45 : 1, cursor: lines.filter(l => l.valid).length === 0 || invalid > 0 ? 'not-allowed' : 'pointer' }}>
              {t('review_btn')}
            </button>
          </div>
        </>
      )}

      {step === 'review' && (
        <>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: 1, background: 'var(--b)', border: '1px solid var(--b)', borderRadius: 10, overflow: 'hidden', marginBottom: 14 }}>
            {[
              [t('sum_counted'), String(lines.length), 'var(--tx)'],
              [t('sum_differences'), String(different.length), different.length ? AMBER : GREEN],
              [t('sum_shortage'), fmt(shortage), shortage > 0 ? RED : 'var(--tx)'],
              [t('sum_overage'), fmt(overage), 'var(--tx)'],
            ].map(([label, value, color]) => (
              <div key={label} style={{ background: 'var(--sf)', padding: 12 }}>
                <div style={{ fontSize: 13, color: 'var(--tx2)' }}>{label}</div>
                <div style={{ ...num, fontSize: 22, fontWeight: 700, color }}>{value}</div>
              </div>
            ))}
          </div>

          {different.length > 0 ? (
            <div style={{ border: '1px solid var(--b)', borderRadius: 10, overflow: 'hidden', marginBottom: 14 }}>
              {different.map((l, idx) => (
                <div key={l.item.id} style={{ display: 'flex', justifyContent: 'space-between', gap: 12, padding: '10px 14px', borderTop: idx ? '1px solid var(--b)' : 'none', background: 'var(--sf)', alignItems: 'center' }}>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--tx)', overflowWrap: 'anywhere' }}>{l.item.name}</div>
                    <div style={{ fontSize: 13, color: 'var(--tx3)' }}>{t('was_now', { a: l.system, b: l.counted })}</div>
                  </div>
                  <div style={{ textAlign: 'right', flexShrink: 0 }}>{varianceChip(l.variance, l.item.unit)}<div style={{ fontSize: 13, color: 'var(--tx3)' }}>{fmt(Math.abs(l.money))}</div></div>
                </div>
              ))}
            </div>
          ) : (
            <div style={{ ...note$, marginBottom: 14, color: GREEN }}><span aria-hidden>✓ </span>{t('all_match')}</div>
          )}

          <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 13, color: 'var(--tx3)', fontWeight: 600, marginBottom: 12 }}>
            {t('note_label')}
            <input value={note} onChange={e => setNote(e.target.value)} maxLength={300} placeholder={t('note_ph')} style={input} />
          </label>
          <div style={{ fontSize: 13, color: 'var(--tx3)', marginBottom: 12 }}>{t('confirm_hint')}</div>
          {error && <div role="alert" style={{ color: RED, fontSize: 14, marginBottom: 10 }}>{error}</div>}
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button disabled={submitting} onClick={submit} style={{ ...btn(true), opacity: submitting ? 0.6 : 1 }}>{submitting ? t('saving') : t('confirm_btn')}</button>
            <button disabled={submitting} onClick={() => { setStep('count'); setError('') }} style={btn(false)}>{t('back')}</button>
          </div>
        </>
      )}

      {step === 'done' && result && (
        <>
          <div role="status" style={{ ...note$, marginBottom: 14, color: result.failed ? AMBER : GREEN }}>
            {result.failed ? t('done_partial', { n: result.failed }) : t('done_ok', { a: result.counted, b: result.changed })}
          </div>
          <div style={{ fontSize: 14, color: 'var(--tx2)', marginBottom: 14 }}>
            {t('done_money', { s: fmt(result.shortage_value), o: fmt(result.overage_value) })}
            {result.skipped > 0 ? ' · ' + t('done_skipped', { n: result.skipped }) : ''}
            {result.moved > 0 ? ' · ' + t('done_moved', { n: result.moved }) : ''}
          </div>
          <button onClick={onClose} style={btn(true)}>{t('close')}</button>
        </>
      )}
    </section>
  )
}
