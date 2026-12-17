'use client'
// Sector-specific Overview for the POS. When an owner picks a sector, this
// replaces the generic "Revenue / Sales / Refunds / Low stock" block with the
// 4 numbers + 1 "needs your attention" list + 1 chart that matter to THAT
// sector. Every figure comes from data the POS already loads (transactions,
// inventory, dispatches) or from the sector's own API (repair jobs, parcels).
// Nothing is estimated: if a figure can't be known it says what to do instead
// of showing a misleading 0.
import React, { useEffect, useMemo, useState } from 'react'
import { useLang } from '@/components/LanguageProvider'
import { formatMoney } from '@/lib/pos-format'
import { isWaste, canonProductKey, displayProductName } from '@/lib/factory-stock'
import { getCostingProfile, isByproductName, isPackagedName, unitNaming } from '@/lib/factory-costing-profiles'
import type { BreakdownView } from '@/components/pos/FactoryBreakdown'

export type OverviewSector = 'retail' | 'factory' | 'salon' | 'repair' | 'restaurant' | 'logistics'
export const OVERVIEW_SECTORS: OverviewSector[] = ['retail', 'factory', 'salon', 'repair', 'restaurant', 'logistics']

const GREEN = '#16a34a'
const RED = '#dc2626'
const AMBER = '#ca8a04'
const NEUTRAL = 'var(--tx)'

type Tone = 'good' | 'warn' | 'bad' | 'neutral'
const toneColor = (t: Tone) => (t === 'good' ? GREEN : t === 'warn' ? AMBER : t === 'bad' ? RED : NEUTRAL)

interface Tile { label: string; value: string; unit?: string; sub?: string; tone?: Tone; onClick?: () => void }
interface Attention { key: string; text: string; tone: Tone; actionLabel?: string; onClick?: () => void }
interface Bar { label: string; value: number }

interface Props {
  sector: OverviewSector
  accent: string
  currencySymbol: string
  selectedLocation: string
  rangeStart: Date
  rangeEnd: Date
  completedTx: any[]          // completed sales in range for this sector
  refundedCount: number
  inventory: any[]            // already filtered to this sector
  factoryDispatches: any[]    // approved dispatches in range
  pendingApprovals: number    // factory captures waiting for approval
  factoryType?: string | null // the selected factory's type (sesame_oil, coconut_oil, water, …) — decides units
  onOpenItem: (id: string, name: string) => void
  onGoTab: (tab: string) => void
  onOpenBreakdown?: (view: BreakdownView, title: string) => void // factory tiles open a detail breakdown
}

const DAY = 86400000

function hourBars(tx: any[]): Bar[] {
  const h = new Array(24).fill(0)
  for (const t of tx) h[new Date(t.created_at).getHours()] += Number(t.total) || 0
  // trim to the hours that matter so the chart isn't 20 empty columns
  const first = h.findIndex(v => v > 0)
  if (first < 0) return []
  let last = 23
  while (last > first && h[last] === 0) last--
  return h.slice(first, last + 1).map((v, i) => ({ label: String(first + i), value: v }))
}

function dayBars(rows: { at: string; v: number }[], days = 7): Bar[] {
  const out: Bar[] = []
  const today = new Date(); today.setHours(0, 0, 0, 0)
  for (let i = days - 1; i >= 0; i--) {
    const d0 = today.getTime() - i * DAY
    const v = rows.filter(r => { const t = new Date(r.at).getTime(); return t >= d0 && t < d0 + DAY }).reduce((s, r) => s + r.v, 0)
    out.push({ label: new Date(d0).toLocaleDateString(undefined, { weekday: 'short' }), value: v })
  }
  return out.some(b => b.value > 0) ? out : []
}

function topBy<T>(items: T[], key: (x: T) => string | undefined, val: (x: T) => number): { name: string; total: number } | null {
  const m = new Map<string, number>()
  for (const it of items) { const k = key(it); if (k) m.set(k, (m.get(k) || 0) + val(it)) }
  let best: { name: string; total: number } | null = null
  m.forEach((total, name) => { if (!best || total > best.total) best = { name, total } })
  return best
}

export default function SectorOverview(p: Props) {
  const { tc } = useLang()
  const fmt = (n: number) => formatMoney(p.currencySymbol, n)
  const sc = (k: string, v?: Record<string, string | number>) => tc('pos_app.so_' + k, v)

  // ── Sector APIs (repair jobs, logistics parcels) ──────────────────────────
  const [jobs, setJobs] = useState<any[] | null>(null)
  const [parcels, setParcels] = useState<any[] | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  // Days since the last general stock count (null = never counted, undefined = not loaded yet)
  const [lastCountDays, setLastCountDays] = useState<number | null | undefined>(undefined)
  const countsApply = p.sector === 'retail' || p.sector === 'restaurant' || p.sector === 'salon'
  useEffect(() => {
    if (!countsApply) return
    let cancelled = false
    const q = p.selectedLocation !== 'all' ? `?location_id=${encodeURIComponent(p.selectedLocation)}` : ''
    fetch('/api/pos/stock-count' + q)
      .then(r => (r.ok ? r.json() : null))
      .then(d => {
        if (cancelled || !d) return
        const first = d.sessions && d.sessions[0]
        setLastCountDays(first ? Math.floor((Date.now() - new Date(first.at).getTime()) / 86400000) : null)
      })
      .catch(() => {})
    return () => { cancelled = true }
  }, [countsApply, p.selectedLocation])

  useEffect(() => {
    if (p.sector !== 'repair' && p.sector !== 'logistics') return
    let cancelled = false
    setLoadFailed(false)
    ;(async () => {
      try {
        if (p.sector === 'repair') {
          const q = new URLSearchParams({ limit: '200' })
          if (p.selectedLocation !== 'all') q.set('location_id', p.selectedLocation)
          const r = await fetch(`/api/pos/service-jobs?${q}`)
          if (!r.ok) throw new Error('jobs')
          const d = await r.json()
          if (!cancelled) setJobs(d.jobs || [])
        } else {
          const r = await fetch('/api/pos/parcels?limit=300')
          if (!r.ok) throw new Error('parcels')
          const d = await r.json()
          if (!cancelled) setParcels(d.parcels || d || [])
        }
      } catch { if (!cancelled) setLoadFailed(true) }
    })()
    return () => { cancelled = true }
  }, [p.sector, p.selectedLocation])

  const view = useMemo(() => {
    const tiles: Tile[] = []
    const attention: Attention[] = []
    let bars: Bar[] = []
    let chartTitle = sc('chart_hour')
    let chartUnit: 'money' | 'count' = 'money'
    let loading = false

    const tx = p.completedTx
    const revenue = tx.reduce((s, t) => s + (Number(t.total) || 0), 0)
    const count = tx.length
    const avg = count ? revenue / count : 0
    const now = Date.now()

    const lowItems = p.inventory.filter(i => i.stock_qty <= i.low_stock_threshold)
    const stockAttention = (items: any[], max = 5) => {
      items.slice().sort((a, b) => a.stock_qty - b.stock_qty).slice(0, max).forEach(i => attention.push({
        key: 'stock-' + i.id,
        text: i.stock_qty <= 0
          ? sc('att_out', { name: i.name })
          : sc('att_low', { name: i.name, n: i.stock_qty, unit: i.unit || '' }),
        tone: i.stock_qty <= 0 ? 'bad' : 'warn',
        actionLabel: sc('act_view'),
        onClick: () => p.onOpenItem(i.id, i.name),
      }))
    }

    // Retail & others: profit is only shown when cost prices exist
    const lineCost = tx.reduce((s, t) => s + (t.pos_items || []).reduce((a: number, it: any) => a + (Number(it.cost_price) || 0) * (Number(it.qty) || 0), 0), 0)
    const profit = revenue - lineCost
    const hasCost = lineCost > 0

    switch (p.sector) {
      case 'retail': {
        tiles.push({ label: sc('t_sales'), value: fmt(revenue), sub: sc('sub_sales', { n: count }), tone: 'good' })
        tiles.push(hasCost
          ? { label: sc('t_profit'), value: fmt(profit), sub: sc('sub_margin', { n: revenue ? Math.round(profit / revenue * 100) : 0 }), tone: profit >= 0 ? 'good' : 'bad' }
          : { label: sc('t_profit'), value: '—', sub: sc('sub_add_cost') })
        tiles.push({ label: sc('t_avg_sale'), value: fmt(avg) })
        tiles.push({ label: sc('t_restock'), value: String(lowItems.length), sub: lowItems.length ? sc('sub_restock_some') : sc('sub_restock_none'), tone: lowItems.length ? 'bad' : 'good', onClick: () => p.onGoTab('inventory') })
        stockAttention(lowItems)
        if (countsApply && lastCountDays !== undefined && p.inventory.length > 0 && (lastCountDays === null || lastCountDays >= 30)) {
          attention.push({ key: 'count-due', text: lastCountDays === null ? sc('att_count_never') : sc('att_count_old', { d: lastCountDays }), tone: 'warn', actionLabel: sc('act_count'), onClick: () => p.onGoTab('inventory') })
        }
        p.inventory.filter(i => i.expiry_date && new Date(i.expiry_date).getTime() < now + 30 * DAY && i.stock_qty > 0).slice(0, 3).forEach(i => attention.push({
          key: 'exp-' + i.id, text: sc('att_expiring', { name: i.name, date: new Date(i.expiry_date).toLocaleDateString() }), tone: 'warn', actionLabel: sc('act_view'), onClick: () => p.onOpenItem(i.id, i.name),
        }))
        bars = hourBars(tx)
        break
      }
      case 'factory': {
        // One tile per product the factory actually dispatched, in that product's own unit. Nothing is
        // hard-wired to cans: the unit comes from the factory's type (packs / kg of by-product), the
        // names from what was dispatched. Adding cans to kilograms made "5,633 cans" out of 333 + 5,300 kg.
        const prof = getCostingProfile(p.factoryType)
        const pack = unitNaming(prof, prof.defaultUnitLitres).plural
        const unitFor = (name: string) => (isWaste({ product_name: name }) || isByproductName(prof, name)) ? 'kg' : isPackagedName(prof, name) ? pack : ''
        const groups = new Map<string, { name: string; qty: number; money: number; n: number; unit: string; byproduct: boolean }>()
        for (const d of p.factoryDispatches) {
          const nm = (d.product_name || '').trim() || sc('a_product')
          const k = canonProductKey(nm)
          const g = groups.get(k) || { name: displayProductName(nm), qty: 0, money: 0, n: 0, unit: unitFor(nm), byproduct: unitFor(nm) === 'kg' }
          g.qty += Number(d.quantity) || 0
          g.money += (Number(d.quantity) || 0) * (Number(d.dispatch_price) || 0)
          g.n += 1
          groups.set(k, g)
        }
        const ordered = Array.from(groups.values()).sort((a, b) => b.money - a.money || b.qty - a.qty)
        const shown = ordered.slice(0, 3)
        const rest = ordered.slice(3)
        const money = ordered.reduce((s2, g) => s2 + g.money, 0)
        const round1 = (n: number) => (Math.round(n * 10) / 10).toLocaleString()
        const openBd = (v: BreakdownView, t: string) => (p.onOpenBreakdown ? () => p.onOpenBreakdown!(v, t) : undefined)
        shown.forEach(g => tiles.push({ label: g.name, value: round1(g.qty), unit: g.unit || undefined, sub: sc('sub_dispatches', { n: g.n }) + ' · ' + fmt(g.money), tone: 'good', onClick: openBd({ kind: 'product', name: g.name }, g.name) }))
        if (rest.length) tiles.push({ label: sc('t_other_products'), value: String(rest.length), sub: fmt(rest.reduce((s2, g) => s2 + g.money, 0)), tone: 'neutral', onClick: openBd({ kind: 'products' }, sc('t_other_products')) })
        if (ordered.length === 0) tiles.push({ label: sc('t_sent_out'), value: '0', sub: sc('sub_no_dispatches') })
        tiles.push({ label: sc('t_dispatch_value'), value: fmt(money), sub: ordered.length > 1 ? sc('sub_all_products') : undefined, tone: 'good', onClick: openBd({ kind: 'products' }, sc('t_dispatch_value')) })
        const mainD = p.factoryDispatches.filter(d => unitFor((d.product_name || '').trim()) !== 'kg')
        const topPack = ordered.find(g => !g.byproduct)
        // Materials = raw / in-production stock. An item's tag decides; items with no tag fall back to "no selling price".
        const materials = p.inventory.filter(i => i._role ? (i._role === 'raw' || i._role === 'bulk') : !(Number(i.sale_price) > 0))
        const matLow = materials.filter(i => i.stock_qty <= i.low_stock_threshold)
        tiles.push({ label: sc('t_awaiting'), value: String(p.pendingApprovals), sub: p.pendingApprovals ? sc('sub_awaiting_some') : sc('sub_awaiting_none'), tone: p.pendingApprovals ? 'warn' : 'good', onClick: () => p.onGoTab('factory') })
        tiles.push({ label: sc('t_materials'), value: String(matLow.length), sub: materials.length ? sc('sub_materials', { n: materials.length }) : sc('sub_no_materials'), tone: matLow.length ? 'bad' : 'good', onClick: p.onOpenBreakdown ? openBd({ kind: 'materials' }, sc('t_materials')) : () => p.onGoTab('inventory') })
        if (p.pendingApprovals > 0) attention.push({ key: 'appr', text: sc('att_approvals', { n: p.pendingApprovals }), tone: 'warn', actionLabel: sc('act_review'), onClick: () => p.onGoTab('factory') })
        stockAttention(matLow)
        chartTitle = topPack ? sc('chart_dispatch_of', { name: topPack.name }) : sc('chart_dispatch_days_generic'); chartUnit = 'count'
        bars = dayBars(mainD.map(d => ({ at: d.approved_at || d.created_at, v: Number(d.quantity) || 0 })))
        break
      }
      case 'restaurant': {
        const dish = topBy(tx.flatMap(t => t.pos_items || []), (i: any) => i.name, (i: any) => Number(i.qty) || 0)
        const voids = tx.filter(t => t.void_reason || Number(t.comp_amount) > 0).length
        tiles.push({ label: sc('t_sales'), value: fmt(revenue), sub: sc('sub_orders', { n: count }), tone: 'good' })
        tiles.push({ label: sc('t_avg_bill'), value: fmt(avg) })
        tiles.push({ label: sc('t_best_dish'), value: dish ? dish.name : '—', sub: dish ? sc('sub_sold', { n: dish.total }) : sc('sub_none_yet') })
        const ing = p.inventory.filter(i => i.stock_qty <= i.low_stock_threshold)
        tiles.push({ label: sc('t_ingredients'), value: String(ing.length), sub: ing.length ? sc('sub_restock_some') : sc('sub_restock_none'), tone: ing.length ? 'bad' : 'good', onClick: () => p.onGoTab('inventory') })
        stockAttention(ing)
        if (p.refundedCount > 0) attention.push({ key: 'ref', text: sc('att_refunds', { n: p.refundedCount }), tone: 'warn' })
        if (voids > 0) attention.push({ key: 'void', text: sc('att_voids', { n: voids }), tone: 'warn' })
        chartTitle = sc('chart_meal'); bars = hourBars(tx)
        break
      }
      case 'salon': {
        const stylist = topBy(tx, t => t.cashier?.name, t => Number(t.total) || 0)
        const visits = new Map<string, number>()
        tx.forEach(t => { const ph = t.pos_customers?.phone; if (ph) visits.set(ph, (visits.get(ph) || 0) + 1) })
        const known = visits.size
        const returning = Array.from(visits.values()).filter(v => v >= 2).length
        tiles.push({ label: sc('t_visits'), value: String(count), tone: 'good' })
        tiles.push({ label: sc('t_sales'), value: fmt(revenue), sub: sc('sub_avg_ticket', { amt: fmt(avg) }), tone: 'good' })
        tiles.push({ label: sc('t_top_stylist'), value: stylist ? stylist.name : '—', sub: stylist ? fmt(stylist.total) : sc('sub_none_yet') })
        tiles.push(known > 0
          ? { label: sc('t_returning'), value: `${Math.round(returning / known * 100)}%`, sub: sc('sub_returning', { a: returning, b: known }) }
          : { label: sc('t_returning'), value: '—', sub: sc('sub_add_phone') })
        stockAttention(lowItems)
        if (count === 0) attention.push({ key: 'quiet', text: sc('att_no_visits'), tone: 'neutral' })
        bars = hourBars(tx)
        break
      }
      case 'repair': {
        if (jobs === null && !loadFailed) { loading = true; break }
        const J = jobs || []
        const open = J.filter(j => !['collected', 'cancelled'].includes(j.status))
        const waiting = J.filter(j => j.status === 'intake')
        const working = J.filter(j => j.status === 'in_progress')
        const ready = J.filter(j => j.status === 'completed')
        const t0 = new Date(p.rangeStart).getTime(), t1 = new Date(p.rangeEnd).getTime()
        const collected = J.filter(j => j.status === 'collected' && new Date(j.updated_at).getTime() >= t0 && new Date(j.updated_at).getTime() <= t1)
        const money = collected.reduce((s, j) => s + (Number(j.quoted_price) || 0), 0)
        tiles.push({ label: sc('t_open_jobs'), value: String(open.length), sub: sc('sub_jobs', { a: waiting.length, b: working.length }), onClick: () => p.onGoTab('repair') })
        tiles.push({ label: sc('t_ready'), value: String(ready.length), sub: ready.length ? sc('sub_ready_some') : sc('sub_ready_none'), tone: ready.length ? 'warn' : 'good', onClick: () => p.onGoTab('repair') })
        tiles.push({ label: sc('t_waiting'), value: String(waiting.length), sub: sc('sub_not_started') })
        tiles.push({ label: sc('t_repair_revenue'), value: fmt(money), sub: sc('sub_collected', { n: collected.length }), tone: 'good' })
        ready.filter(j => now - new Date(j.updated_at).getTime() > 2 * DAY).slice(0, 4).forEach(j => attention.push({
          key: 'rd-' + j.id, text: sc('att_ready_old', { name: j.customer_name || j.device || j.title || sc('a_job'), d: Math.floor((now - new Date(j.updated_at).getTime()) / DAY) }), tone: 'warn', actionLabel: sc('act_open'), onClick: () => p.onGoTab('repair'),
        }))
        working.filter(j => now - new Date(j.created_at).getTime() > 7 * DAY).slice(0, 3).forEach(j => attention.push({
          key: 'late-' + j.id, text: sc('att_job_late', { name: j.customer_name || j.device || j.title || sc('a_job'), d: Math.floor((now - new Date(j.created_at).getTime()) / DAY) }), tone: 'bad', actionLabel: sc('act_open'), onClick: () => p.onGoTab('repair'),
        }))
        chartTitle = sc('chart_stages'); chartUnit = 'count'
        bars = [{ label: sc('stage_intake'), value: waiting.length }, { label: sc('stage_working'), value: working.length }, { label: sc('stage_ready'), value: ready.length }].filter(() => open.length > 0)
        break
      }
      case 'logistics': {
        if (parcels === null && !loadFailed) { loading = true; break }
        const P = parcels || []
        const t0 = new Date(p.rangeStart).getTime(), t1 = new Date(p.rangeEnd).getTime()
        const inRange = P.filter(x => { const t = new Date(x.created_at).getTime(); return t >= t0 && t <= t1 })
        const road = P.filter(x => ['in_transit', 'out_for_delivery'].includes(x.status))
        const delivered = inRange.filter(x => ['delivered', 'collected'].includes(x.status))
        const unpaid = P.filter(x => ['delivered', 'collected'].includes(x.status) && x.payment_status && x.payment_status !== 'paid')
        const unpaidAmt = unpaid.reduce((s, x) => s + (Number(x.fee_charged) || 0), 0)
        tiles.push({ label: sc('t_parcels_in'), value: String(inRange.length), tone: 'good' })
        tiles.push({ label: sc('t_on_road'), value: String(road.length), sub: sc('sub_on_road') })
        tiles.push({ label: sc('t_delivered'), value: String(delivered.length), tone: 'good' })
        tiles.push({ label: sc('t_unpaid_fees'), value: fmt(unpaidAmt), sub: sc('sub_unpaid', { n: unpaid.length }), tone: unpaid.length ? 'bad' : 'good', onClick: () => p.onGoTab('logistics') })
        P.filter(x => ['received', 'at_branch'].includes(x.status) && now - new Date(x.created_at).getTime() > 2 * DAY).slice(0, 4).forEach(x => attention.push({
          key: 'stuck-' + x.id, text: sc('att_parcel_stuck', { id: x.tracking_number || String(x.id).slice(0, 6), d: Math.floor((now - new Date(x.created_at).getTime()) / DAY) }), tone: 'warn', actionLabel: sc('act_open'), onClick: () => p.onGoTab('logistics'),
        }))
        if (unpaid.length) attention.push({ key: 'unpaid', text: sc('att_unpaid', { n: unpaid.length, amt: fmt(unpaidAmt) }), tone: 'bad', actionLabel: sc('act_open'), onClick: () => p.onGoTab('logistics') })
        chartTitle = sc('chart_parcel_days'); chartUnit = 'count'
        bars = dayBars(P.map(x => ({ at: x.created_at, v: 1 })))
        break
      }
    }
    return { tiles, attention, bars, chartTitle, chartUnit, loading }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.sector, p.completedTx, p.inventory, p.factoryDispatches, p.pendingApprovals, p.refundedCount, jobs, parcels, loadFailed, lastCountDays, countsApply, p.rangeStart, p.rangeEnd, p.currencySymbol, tc])

  const card: React.CSSProperties = { background: 'var(--sf)', border: '1px solid var(--b)', borderRadius: 12, padding: '14px 16px' }
  const barText = (b: Bar) => b.label + ': ' + (view.chartUnit === 'money' ? fmt(b.value) : String(b.value))
  const maxBar = Math.max(1, ...view.bars.map(b => b.value))

  if (view.loading) {
    return <div role="status" aria-live="polite" style={{ ...card, marginBottom: 24, color: 'var(--tx3)', fontSize: 15 }}>{sc('loading')}</div>
  }

  return (
    <div style={{ marginBottom: 24 }}>
      {loadFailed && (
        <div role="alert" style={{ ...card, marginBottom: 12, borderColor: RED, color: RED, fontSize: 14 }}>{sc('load_failed')}</div>
      )}

      {/* 4 headline numbers */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: 12, marginBottom: 16 }}>
        {view.tiles.map((t, i) => {
          const body = (
            <>
              <div style={{ fontSize: 13, color: 'var(--tx3)', marginBottom: 4 }}>{t.label}</div>
              <div style={{ fontSize: 26, fontWeight: 800, color: toneColor(t.tone || 'neutral'), letterSpacing: '-.02em', overflowWrap: 'anywhere', lineHeight: 1.2 }}>{t.value}{t.unit && <span style={{ fontSize: 14, fontWeight: 600, color: 'var(--tx3)', marginLeft: 6 }}>{t.unit}</span>}</div>
              {t.sub && <div style={{ fontSize: 13, color: 'var(--tx3)', marginTop: 4 }}>{t.sub}</div>}
            </>
          )
          return t.onClick ? (
            <button key={i} onClick={t.onClick} className="card-hover" style={{ ...card, display: 'block', width: '100%', boxSizing: 'border-box', textAlign: 'left', color: 'inherit', font: 'inherit', cursor: 'pointer', minHeight: 44 }}>{body}</button>
          ) : (
            <div key={i} style={card}>{body}</div>
          )
        })}
      </div>

      {/* Needs your attention */}
      <div style={{ ...card, marginBottom: 16 }}>
        <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--tx3)', textTransform: 'uppercase', letterSpacing: '.06em', marginBottom: 10 }}>{sc('attention')}</div>
        {view.attention.length === 0 ? (
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 15, color: GREEN }}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5" /></svg>
            {sc('all_good')}
          </div>
        ) : view.attention.map((a, i) => (
          <div key={a.key} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: '8px 0', borderTop: i ? '1px solid var(--b)' : 'none' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke={toneColor(a.tone)} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0 }}>
                {a.tone === 'bad' ? <><circle cx="12" cy="12" r="10" /><path d="M12 8v4M12 16h.01" /></> : <><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" /><path d="M12 9v4M12 17h.01" /></>}
              </svg>
              <span style={{ fontSize: 15, color: 'var(--tx)' }}>{a.text}</span>
            </div>
            {a.onClick && (
              <button onClick={a.onClick} style={{ flexShrink: 0, minHeight: 44, minWidth: 44, padding: '0 14px', borderRadius: 8, border: `1px solid ${p.accent}`, background: 'transparent', color: p.accent, fontSize: 14, fontWeight: 600, cursor: 'pointer', fontFamily: 'inherit' }}>{a.actionLabel}</button>
            )}
          </div>
        ))}
      </div>

      {/* One chart */}
      {view.bars.length > 0 ? (
        <div style={card}>
          <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--tx3)', textTransform: 'uppercase', letterSpacing: '.06em', marginBottom: 12 }}>{view.chartTitle}</div>
          <div role="img" aria-label={view.chartTitle + ': ' + view.bars.map(barText).join(', ')}
            style={{ display: 'flex', alignItems: 'flex-end', gap: 6, height: 110 }}>
            {view.bars.map((b, i) => (
              <div key={i} title={barText(b)} style={{ flex: 1, minWidth: 8, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'flex-end', height: '100%' }}>
                <div style={{ fontSize: 11, color: 'var(--tx3)', marginBottom: 2 }}>{b.value > 0 ? (view.chartUnit === 'money' ? '' : b.value) : ''}</div>
                <div style={{ width: '100%', maxWidth: 40, height: `${Math.max(3, b.value / maxBar * 80)}%`, background: p.accent, borderRadius: '4px 4px 0 0', opacity: b.value > 0 ? 1 : .25 }} />
              </div>
            ))}
          </div>
          <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
            {view.bars.map((b, i) => <div key={i} style={{ flex: 1, minWidth: 8, textAlign: 'center', fontSize: 12, color: 'var(--tx3)' }}>{b.label}</div>)}
          </div>
        </div>
      ) : (
        <div style={{ ...card, color: 'var(--tx3)', fontSize: 15, textAlign: 'center' }}>{sc('no_data_chart')}</div>
      )}
    </div>
  )
}
