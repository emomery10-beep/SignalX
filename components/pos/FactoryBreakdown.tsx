'use client'
// Click-through detail for the Factory overview tiles: a product's dispatches broken down by customer and day,
// the list of materials (sesame seed…), and one material's deliveries / usage / waste in the chosen period.
// Dispatch figures come from data the page already loaded; a material's history is fetched on open.
import React, { useEffect, useMemo, useState } from 'react'
import { useLang } from '@/components/LanguageProvider'
import { formatMoney } from '@/lib/pos-format'
import { canonProductKey, displayProductName } from '@/lib/factory-stock'
import { normalizeCaptureUnits } from '@/lib/factory-units'

export type BreakdownView =
  | { kind: 'product'; name: string }
  | { kind: 'products' }
  | { kind: 'materials' }
  | { kind: 'material'; name: string }

interface Props {
  start: BreakdownView
  currencySymbol: string
  dispatches: any[]          // approved dispatches in the selected period
  inventory: any[]           // sector inventory, with _role
  rangeStart: Date
  rangeEnd: Date
  locationId: string         // 'all' or a branch id
  factoryType?: string | null
}

const GREEN = '#16a34a'
const RED = '#dc2626'
const AMBER = '#ca8a04'
const card: React.CSSProperties = { background: 'var(--ev)', borderRadius: 10, padding: '10px 12px' }
const label: React.CSSProperties = { fontSize: 12, fontWeight: 700, color: 'var(--tx3)', textTransform: 'uppercase', letterSpacing: '.06em', margin: '16px 0 8px' }
const num = (n: number, d = 1) => (Math.round(n * 10 ** d) / 10 ** d).toLocaleString()
const day = (iso?: string | null) => (iso ? new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) : '—')
const who = (c: any) => String(c.party_name || c.buyer_name || c.destination || c.notes || '').trim()

export default function FactoryBreakdown(p: Props) {
  const { tc } = useLang()
  const fb = (k: string, v?: Record<string, string | number>) => tc('pos_app.fb_' + k, v)
  const fmt = (n: number) => formatMoney(p.currencySymbol, n)
  const [stack, setStack] = useState<BreakdownView[]>([p.start])
  const view = stack[stack.length - 1]
  const go = (v: BreakdownView) => setStack(s => [...s, v])
  const back = () => setStack(s => (s.length > 1 ? s.slice(0, -1) : s))

  // ── Dispatch groups (one per canonical product) ────────────────────────────
  const groups = useMemo(() => {
    const m = new Map<string, { key: string; name: string; qty: number; money: number; rows: any[] }>()
    for (const d of p.dispatches) {
      const nm = String(d.product_name || '').trim() || fb('unnamed')
      const key = canonProductKey(nm)
      const g = m.get(key) || { key, name: displayProductName(nm), qty: 0, money: 0, rows: [] }
      g.qty += Number(d.quantity) || 0
      g.money += (Number(d.quantity) || 0) * (Number(d.dispatch_price) || 0)
      g.rows.push(d)
      m.set(key, g)
    }
    return Array.from(m.values()).sort((a, b) => b.money - a.money || b.qty - a.qty)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.dispatches])

  // ── Material history, fetched when a material is opened ────────────────────
  const [caps, setCaps] = useState<any[] | null>(null)
  const [failed, setFailed] = useState(false)
  const matName = view.kind === 'material' ? view.name : ''
  useEffect(() => {
    if (view.kind !== 'material') return
    let live = true
    setCaps(null); setFailed(false)
    const q = new URLSearchParams({ status: 'approved', from: p.rangeStart.toISOString(), to: p.rangeEnd.toISOString(), limit: '2000' })
    if (p.locationId && p.locationId !== 'all') q.set('location_id', p.locationId)
    fetch(`/api/pos/factory/capture?${q}`)
      .then(r => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then(d => { if (live) setCaps(Array.isArray(d) ? d : d.captures || []) })
      .catch(() => { if (live) setFailed(true) })
    return () => { live = false }
  }, [matName, p.rangeStart.getTime(), p.rangeEnd.getTime(), p.locationId]) // eslint-disable-line react-hooks/exhaustive-deps

  const matKey = canonProductKey(matName)
  const mat = useMemo(() => {
    if (view.kind !== 'material' || !caps) return null
    const norm = normalizeCaptureUnits(caps.filter(c => canonProductKey(c.product_name) === matKey), p.factoryType)
    const rows = norm.captures
    const sum = (t: string) => rows.filter(c => c.type === t).reduce((s, c) => s + (Number(c.quantity) || 0), 0)
    const arrivals = rows.filter(c => c.type === 'intake_arrival')
    const used = rows.filter(c => c.type === 'intake_feed' || c.type === 'intake')
    const waste = rows.filter(c => c.type === 'wastage')
    const priced = arrivals.map(c => {
      const ppk = c.param_label === 'intake_price_per_kg' ? Number(c.param_value) || 0 : 0
      return { c, ppk, cost: ppk * (Number(c.quantity) || 0) }
    })
    const cost = priced.reduce((s, x) => s + x.cost, 0)
    const pricedKg = priced.filter(x => x.ppk > 0).reduce((s, x) => s + (Number(x.c.quantity) || 0), 0)
    return { arrivals: priced, used, waste, arrivedKg: sum('intake_arrival'), usedKg: sum('intake_feed') + sum('intake'), wasteKg: sum('wastage'), cost, avgPrice: pricedKg > 0 ? cost / pricedKg : 0, excluded: norm.excluded }
  }, [caps, matKey, view.kind, p.factoryType]) // eslint-disable-line react-hooks/exhaustive-deps

  const invItem = (name: string) => p.inventory.find(i => canonProductKey(i.name) === canonProductKey(name))
  const materials = p.inventory
    .filter(i => (i._role ? i._role === 'raw' || i._role === 'bulk' : !(Number(i.sale_price) > 0)))
    .sort((a, b) => Number(a.stock_qty <= a.low_stock_threshold) < Number(b.stock_qty <= b.low_stock_threshold) ? 1 : -1)

  const row = (key: string, left: React.ReactNode, right: React.ReactNode, onClick?: () => void) => (
    <div key={key} role={onClick ? 'button' : undefined} tabIndex={onClick ? 0 : undefined}
      onClick={onClick} onKeyDown={onClick ? (e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onClick() } }) : undefined}
      style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, padding: '10px 0', borderBottom: '1px solid var(--b)', cursor: onClick ? 'pointer' : 'default', minHeight: 44 }}>
      <div style={{ minWidth: 0, fontSize: 14, color: 'var(--tx)' }}>{left}</div>
      <div style={{ fontSize: 14, fontWeight: 700, color: 'var(--tx)', textAlign: 'right', flexShrink: 0 }}>{right}</div>
    </div>
  )
  const stat = (l: string, v: string, sub?: string, color?: string) => (
    <div style={card}>
      <div style={{ fontSize: 12, color: 'var(--tx3)' }}>{l}</div>
      <div style={{ fontSize: 20, fontWeight: 800, color: color || 'var(--tx)' }}>{v}</div>
      {sub && <div style={{ fontSize: 12, color: 'var(--tx3)' }}>{sub}</div>}
    </div>
  )
  const grid = (...kids: React.ReactNode[]) => <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>{React.Children.toArray(kids)}</div>
  const empty = (msg: string) => <div style={{ fontSize: 14, color: 'var(--tx3)', padding: '12px 0' }}>{msg}</div>

  // ── Views ──────────────────────────────────────────────────────────────────
  let body: React.ReactNode = null
  let heading = ''

  if (view.kind === 'products') {
    heading = fb('all_products')
    body = groups.length === 0 ? empty(fb('no_dispatches')) : (
      <div>{groups.map(g => row(g.key, <>{g.name}<div style={{ fontSize: 12, color: 'var(--tx3)' }}>{fb('dispatches', { n: g.rows.length })}</div></>,
        <>{num(g.qty)}<div style={{ fontSize: 12, fontWeight: 500, color: 'var(--tx3)' }}>{g.money > 0 ? fmt(g.money) : ''}</div></>,
        () => go({ kind: 'product', name: g.name })))}</div>
    )
  }

  if (view.kind === 'product') {
    const g = groups.find(x => x.key === canonProductKey(view.name))
    heading = view.name
    if (!g) body = empty(fb('no_dispatches'))
    else {
      const byWho = new Map<string, { qty: number; money: number; n: number }>()
      const byDay = new Map<string, { qty: number; money: number }>()
      for (const d of g.rows) {
        const q = Number(d.quantity) || 0; const m = q * (Number(d.dispatch_price) || 0)
        const w = who(d) || fb('unknown_buyer'); const a = byWho.get(w) || { qty: 0, money: 0, n: 0 }
        a.qty += q; a.money += m; a.n += 1; byWho.set(w, a)
        const dk = new Date(d.approved_at || d.created_at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })
        const b = byDay.get(dk) || { qty: 0, money: 0 }; b.qty += q; b.money += m; byDay.set(dk, b)
      }
      const customers = Array.from(byWho.entries()).sort((a, b) => b[1].money - a[1].money || b[1].qty - a[1].qty)
      body = (<>
        {grid(
          stat(fb('qty_sent'), num(g.qty)),
          stat(fb('value'), g.money > 0 ? fmt(g.money) : '—'),
          stat(fb('n_dispatches'), String(g.rows.length)),
          stat(fb('avg_price'), g.qty > 0 && g.money > 0 ? fmt(g.money / g.qty) : '—'),
        )}
        <div style={label}>{fb('by_customer')}</div>
        {customers.map(([w, a]) => row('w' + w, <>{w}<div style={{ fontSize: 12, color: 'var(--tx3)' }}>{fb('dispatches', { n: a.n })}</div></>, <>{num(a.qty)}<div style={{ fontSize: 12, fontWeight: 500, color: 'var(--tx3)' }}>{a.money > 0 ? fmt(a.money) : ''}</div></>))}
        <div style={label}>{fb('by_day')}</div>
        {Array.from(byDay.entries()).map(([dk, a]) => row('d' + dk, dk, <>{num(a.qty)}{a.money > 0 && <span style={{ fontWeight: 500, color: 'var(--tx3)' }}> · {fmt(a.money)}</span>}</>))}
        <div style={label}>{fb('every_dispatch')}</div>
        {g.rows.slice().sort((a, b) => +new Date(b.approved_at || b.created_at) - +new Date(a.approved_at || a.created_at)).map(d => {
          const q = Number(d.quantity) || 0; const pr = Number(d.dispatch_price) || 0
          return row(d.id, <>{day(d.approved_at || d.created_at)} · {who(d) || fb('unknown_buyer')}</>, <>{num(q)}{pr > 0 && <span style={{ fontWeight: 500, color: 'var(--tx3)' }}> × {fmt(pr)}</span>}</>)
        })}
      </>)
    }
  }

  if (view.kind === 'materials') {
    heading = fb('materials')
    body = materials.length === 0 ? empty(fb('no_materials')) : (
      <div>{materials.map(i => {
        const low = i.stock_qty <= i.low_stock_threshold
        return row(i.id, <>{i.name}<div style={{ fontSize: 12, color: low ? RED : 'var(--tx3)' }}>{low ? fb('running_low') : fb('ok')} · {fb('reorder_at')} {num(i.low_stock_threshold)} {i.unit || ''}</div></>,
          <span style={{ color: low ? RED : 'var(--tx)' }}>{num(i.stock_qty)} {i.unit || ''}</span>, () => go({ kind: 'material', name: i.name }))
      })}</div>
    )
  }

  if (view.kind === 'material') {
    heading = view.name
    const inv = invItem(view.name)
    const low = inv ? inv.stock_qty <= inv.low_stock_threshold : false
    body = failed ? <div role="alert" style={{ color: RED, fontSize: 14 }}>{fb('load_failed')}</div>
      : !mat ? <div role="status" style={{ fontSize: 14, color: 'var(--tx3)' }}>{fb('loading')}</div>
      : (<>
        {grid(
          stat(fb('on_hand'), inv ? `${num(inv.stock_qty)} ${inv.unit || ''}` : '—', inv ? `${fb('reorder_at')} ${num(inv.low_stock_threshold)}` : undefined, low ? RED : GREEN),
          stat(fb('arrived'), `${num(mat.arrivedKg)} kg`, mat.arrivals.length ? fb('deliveries', { n: mat.arrivals.length }) : undefined),
          stat(fb('used'), `${num(mat.usedKg)} kg`, mat.used.length ? fb('entries', { n: mat.used.length }) : undefined),
          stat(fb('wasted'), `${num(mat.wasteKg)} kg`, undefined, mat.wasteKg > 0 ? AMBER : undefined),
        )}
        {mat.cost > 0 && <div style={{ ...card, marginTop: 10, fontSize: 14, color: 'var(--tx2)' }}>{fb('bought_for')}: <strong>{fmt(mat.cost)}</strong>{mat.avgPrice > 0 && <> · {fb('avg_per_kg')}: <strong>{fmt(mat.avgPrice)}</strong></>}</div>}
        {mat.excluded.length > 0 && <div style={{ ...card, marginTop: 10, fontSize: 13, color: AMBER }}>{fb('not_counted', { n: mat.excluded.reduce((s, e) => s + e.captures, 0) })}</div>}
        <div style={label}>{fb('deliveries_label')}</div>
        {mat.arrivals.length === 0 ? empty(fb('none_in_period')) : mat.arrivals.slice().sort((a, b) => +new Date(b.c.approved_at || b.c.created_at) - +new Date(a.c.approved_at || a.c.created_at)).map(x =>
          row(x.c.id, <>{day(x.c.approved_at || x.c.created_at)} · {who(x.c) || fb('unknown_supplier')}</>, <>{num(Number(x.c.quantity) || 0)} kg{x.ppk > 0 && <span style={{ fontWeight: 500, color: 'var(--tx3)' }}> × {fmt(x.ppk)}</span>}</>))}
        <div style={label}>{fb('used_label')}</div>
        {mat.used.length === 0 ? empty(fb('none_in_period')) : mat.used.slice().sort((a, b) => +new Date(b.approved_at || b.created_at) - +new Date(a.approved_at || a.created_at)).map(c =>
          row(c.id, <>{day(c.approved_at || c.created_at)}{c.run_ref ? ` · ${c.run_ref}` : ''}</>, `${num(Number(c.quantity) || 0)} kg`))}
        {mat.waste.length > 0 && <>
          <div style={label}>{fb('wasted_label')}</div>
          {mat.waste.map(c => row(c.id, <>{day(c.approved_at || c.created_at)}{c.notes ? ` · ${c.notes}` : ''}</>, `${num(Number(c.quantity) || 0)} kg`))}
        </>}
      </>)
  }

  return (
    <div>
      {stack.length > 1 && (
        <button onClick={back} style={{ background: 'none', border: 'none', color: 'var(--tx3)', fontSize: 14, cursor: 'pointer', padding: '0 0 10px', minHeight: 44, fontFamily: 'inherit' }}>← {fb('back')}</button>
      )}
      {stack.length > 1 && <div style={{ fontSize: 18, fontWeight: 700, marginBottom: 10 }}>{heading}</div>}
      <div style={{ fontSize: 12, color: 'var(--tx3)', marginBottom: 8 }}>
        {p.rangeStart.toLocaleDateString()} – {p.rangeEnd.toLocaleDateString()}
      </div>
      {body}
    </div>
  )
}
