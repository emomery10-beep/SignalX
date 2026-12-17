'use client'
import { useState, useEffect, useMemo, useCallback, Fragment } from 'react'
import { PACKAGED_NAME, getCostingProfile, unitNaming, isPackagedName, isByproductName, isRawIntakeName, oilKgPerUnit, hasDefaultMachines } from '@/lib/factory-costing-profiles'
import { useLang } from '@/components/LanguageProvider'
import FactoryOwedPanel from '@/components/pos/FactoryOwedPanel'
import { formatMoney } from '@/lib/pos-format'
import type { StockKind } from '@/lib/factory-stock'
import { canonProductKey, guessRawPricePerKg, displayProductName } from '@/lib/factory-stock'
import { WORKING_DAYS_PER_MONTH, factoryCostDefaultsFor } from '@/lib/factory-cost-defaults'
import { effectiveType as inferFactoryType, parseCycle, cycleWindow, DEFAULT_CYCLE_DAYS, MAX_CYCLE_DAYS, type FactoryCycle } from '@/lib/factory-unit-cost'
import { factoryDayKey, getFactoryTz, setFactoryTz } from '@/lib/factory-tz-client'

// ── Color constants ──────────────────────────────────────────
const GREEN = '#16a34a'
const RED = '#dc2626'
const AMBER = '#ca8a04'
const ACC = '#f59e0b' // factory accent (amber/yellow)
const ACC_BG = 'rgba(245,158,11,.08)'
const ACC_BORDER = 'rgba(245,158,11,.25)'

// ── Types ────────────────────────────────────────────────────
type CaptureType = 'intake' | 'intake_arrival' | 'intake_feed' | 'output' | 'wastage' | 'dispatch' | 'packaging'
type CaptureStatus = 'pending' | 'approved' | 'rejected'
type SubTab = 'overview' | 'production' | 'quality' | 'inventory' | 'dispatch' | 'costing'
type SortDir = 'asc' | 'desc'

interface FactoryCapture {
  id: string
  type: CaptureType
  product: string
  quantity: number
  unit: string
  notes?: string | null
  /** Reason a supervisor/manager gave when rejecting this capture (required
   * server-side on reject, see app/api/pos/factory/capture/route.ts PATCH).
   * Distinct from `notes`, which is whatever the submitter typed at capture
   * time (e.g. a dispatch destination) and is often empty for other types. */
  rejection_reason?: string | null
  photos?: string[] | null
  status: CaptureStatus
  approved_by?: string | null
  operator?: string | null
  staff_id?: string | null
  cost_per_unit?: number | null
  sale_price?: number | null
  /** Approver-set price for a dispatch, per unit. Null for a pending/rejected
   * dispatch, or for any capture viewed by a role without capture.approve
   * (redacted server-side — see route.ts). */
  dispatch_price?: number | null
  destination?: string | null
  created_at: string
}

interface InventoryItem {
  id?: string
  name: string
  category?: string // 'raw' | 'finished' | other
  quantity?: number
  stock?: number
  stock_qty?: number // the real `inventory` table's actual column name
  unit?: string
  cost?: number
  cost_price?: number
  price?: number
  selling_price?: number
  sale_price?: number // the real `inventory` table's actual column name
  reorder_point?: number
  reorder_level?: number
  source_type?: string | null // 'factory_dispatch' rows are dispatch-derived, not stock on hand
}

interface StaffMember {
  id: string
  name: string
  role?: string
}

interface FactoryTabProps {
  currencySymbol: string
  selectedLocation: string
  /** factory_type of the selected factory (null = all / unknown). Non-sesame factories skip the sesame-specific stock rows. */
  factoryType?: string | null
  transactions: any[]
  staff: any[]
  inventory: any[]
  /** Preview/dev only: inject captures to bypass the authed fetch. */
  previewCaptures?: any[]
}

// ── Helpers ──────────────────────────────────────────────────
function fmt(symbol: string, amount: number): string {
  return formatMoney(symbol, amount)
}

function fmtInt(n: number): string {
  return (isFinite(n) ? Math.round(n) : 0).toLocaleString()
}

function pct(n: number): string {
  return `${(isFinite(n) ? n : 0).toFixed(1)}%`
}

// A day on the FACTORY's clock (its country's time zone), not the viewer's browser clock.
function dayKey(date: string | Date): string {
  return factoryDayKey(date)
}

function shortDate(date: string | Date): string {
  return new Date(date).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })
}

function fullDateTime(date: string | Date): string {
  return new Date(date).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
}

function weekKey(date: string | Date): string {
  const d = new Date(date)
  const onejan = new Date(d.getFullYear(), 0, 1)
  const week = Math.ceil(((d.getTime() - onejan.getTime()) / 86400000 + onejan.getDay() + 1) / 7)
  return `${d.getFullYear()}-W${String(week).padStart(2, '0')}`
}

// Nairobi (UTC+3, no DST) calendar day, not the viewer's browser timezone —
// same convention as the day-scoped Costing view below and pos-askbiz's
// copy of this dashboard (app/factory/page.tsx), so "today"/"yesterday"
// mean the same thing regardless of where this page is opened from.
function nairobiDayKey(d: Date): string {
  return factoryDayKey(d) // name kept for the many call sites; it is the factory's own day, whatever the country
}
function shiftDayKey(key: string, deltaDays: number): string {
  const [y, m, d] = key.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d))
  dt.setUTCDate(dt.getUTCDate() + deltaDays)
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`
}
function formatDayKey(key: string): string {
  // timeZone must be pinned explicitly — toLocaleDateString otherwise
  // renders in the VIEWER's local zone, which can flip the displayed date
  // by a day (e.g. a US-Pacific viewer would see "23 Sep" for a key whose
  // Nairobi midnight instant falls in the afternoon of the 23rd their time).
  return new Date(`${key}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' })
}
// Day-of-week of a Nairobi calendar-day key — built from its Y/M/D
// components directly (not by re-parsing with a +03:00 offset), since that
// offset would shift the instant back onto the PREVIOUS UTC calendar day and
// silently return the wrong weekday.
function isSundayDayKey(key: string): boolean {
  const [y, m, d] = key.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay() === 0
}

// Capture product names are free text (dropdown + typed "other"), so the
// same product shows up as "Sesame seed" and "sesame seed" — different
// grouping keys for what's really one product. Collapse case/whitespace
// only — a genuinely distinct bad entry (confirmed 3x "Sesame seeds" from
// one staff member, always the same real product) was corrected at the
// source in the DB instead of merged here by guesswork, since merging
// display-side risks silently blending two actually-different products in
// a case this normalizer can't tell apart. isLikelyRealProduct filters the
// obvious junk (single-character entries, e.g. a stray "S") out of the
// costing tables below.
function norm(product: string): string {
  return product.trim().toLowerCase().replace(/\s+/g, ' ')
}
function isLikelyRealProduct(label: string): boolean {
  return label.trim().length >= 3
}

// Established elsewhere in this codebase (app/factory/production/page.tsx's
// yield-summary: "1 kg oil ≈ 1.09 litres") — reused here so a litres-
// denominated output capture converts onto the same kg basis as the
// majority (kg) captures instead of being summed as if litres and kg were
// interchangeable units.
const OIL_KG_PER_LITRE = 1 / 1.09
// Converts an output capture's quantity onto a kg basis. Returns null for a
// unit that can't be safely converted — confirmed live: 2 historical
// captures logged as "pcs"/"200g" whose own notes ("Sesame seed 20l
// mtungi", "By 20l") say they were really counting 20L jerrycans, not
// literal grams or generic pieces of bulk oil — so a quantity of "9" or
// "20" there doesn't mean what it would for a real pcs/weight unit. Callers
// exclude these from weight-based totals rather than guess at the intended
// jerrycan count.
function outputQtyInKg(c: FactoryCapture): number | null {
  const qty = Number(c.quantity) || 0
  const unit = (c.unit || '').trim().toLowerCase()
  if (unit === '' || unit === 'kg' || unit === 'kgs') return qty
  if (unit === 'litres' || unit === 'liters' || unit === 'litre' || unit === 'liter' || unit === 'l') return qty * OIL_KG_PER_LITRE
  return null
}

// The real `inventory` table (this factory's actual stock — everything
// dispatch-synced from approved captures, see [[sesame-factory-analytics-fix-status]])
// uses stock_qty/sale_price, not quantity/stock/selling_price/price. Those
// were the only names checked here, so every real row silently read as 0 —
// only the locally-computed synthetic items below (which set both name
// styles themselves) ever displayed correctly. cost_price was already
// covered, which is why cost read fine once qty did.
function getQty(item: InventoryItem): number {
  return Number(item.quantity ?? item.stock ?? item.stock_qty ?? 0) || 0
}
function getCost(item: InventoryItem): number {
  return Number(item.cost ?? item.cost_price ?? 0) || 0
}
function getSell(item: InventoryItem): number {
  return Number(item.selling_price ?? item.price ?? item.sale_price ?? 0) || 0
}
function getReorder(item: InventoryItem): number {
  return Number(item.reorder_point ?? item.reorder_level ?? 0) || 0
}
// `category` is NULL on every real inventory row today (confirmed live) —
// only the synthetic factory-computed items below ever set it. Name-based
// fallback so Raw/Finished still classify real rows instead of every one
// of them silently falling through to '—' and never reaching either KPI.
function isRaw(item: InventoryItem): boolean {
  const cat = (item.category || '').toLowerCase()
  if (cat) return cat.includes('raw')
  const n = (item.name || '').toLowerCase()
  return n.includes('seed') && !n.includes('oil') && !n.includes('waste')
}
function isFinished(item: InventoryItem): boolean {
  const cat = (item.category || '').toLowerCase()
  if (cat) return cat.includes('finish')
  const n = (item.name || '').toLowerCase()
  return (n.includes('oil') || n.includes('jerrycan') || n.includes('mtungi')) && !n.includes('waste')
}

// categorize a free-text note into a coarse waste reason
function wasteReason(note?: string | null): string {
  const n = (note || '').toLowerCase()
  if (!n) return 'Uncategorised'
  if (/(broke|crack|damag|defect|fault)/.test(n)) return 'Damage / Defect'
  if (/(expir|spoil|stale|rot|mould|mold)/.test(n)) return 'Expiry / Spoilage'
  if (/(spill|drop|leak)/.test(n)) return 'Spillage'
  if (/(setup|calibrat|test|trial|sample)/.test(n)) return 'Setup / Testing'
  if (/(over|excess|surplus)/.test(n)) return 'Overproduction'
  if (/(contaminat|dirty|foreign)/.test(n)) return 'Contamination'
  return 'Other'
}

// ── Status / type badges ─────────────────────────────────────
const STATUS_STYLE: Record<CaptureStatus, { bg: string; text: string; label: string }> = {
  pending: { bg: 'rgba(202,138,4,.12)', text: AMBER, label: 'Pending' },
  approved: { bg: 'rgba(22,163,74,.12)', text: GREEN, label: 'Approved' },
  rejected: { bg: 'rgba(220,38,38,.12)', text: RED, label: 'Rejected' },
}
const TYPE_STYLE: Record<CaptureType, { bg: string; text: string; label: string }> = {
  intake: { bg: 'rgba(59,130,246,.12)', text: '#3b82f6', label: 'Intake' },
  intake_arrival: { bg: 'rgba(59,130,246,.12)', text: '#3b82f6', label: 'Intake Arrival' },
  intake_feed: { bg: 'rgba(6,182,212,.12)', text: '#06b6d4', label: 'Intake Feed' },
  output: { bg: 'rgba(245,158,11,.12)', text: ACC, label: 'Output' },
  wastage: { bg: 'rgba(220,38,38,.12)', text: RED, label: 'Wastage' },
  dispatch: { bg: 'rgba(168,85,247,.12)', text: '#a855f7', label: 'Dispatch' },
  packaging: { bg: 'rgba(14,165,233,.12)', text: '#0ea5e9', label: 'Packaging' },
}

function StatusBadge({ status }: { status: CaptureStatus }) {
  const { tc } = useLang()
  const s = STATUS_STYLE[status] || STATUS_STYLE.pending
  const label = tc('pos_factory.status' + (status === 'pending' ? 'Pending' : status === 'approved' ? 'Approved' : 'Rejected'))
  return (
    <span style={{ fontSize: 9, fontWeight: 700, color: s.text, background: s.bg, padding: '3px 10px', borderRadius: 9999, textTransform: 'uppercase', whiteSpace: 'nowrap' }}>
      {label}
    </span>
  )
}
const TYPE_LABEL_KEY: Record<string, string> = {
  intake: 'Intake',
  intake_arrival: 'IntakeArrival',
  intake_feed: 'IntakeFeed',
  output: 'Output',
  wastage: 'Wastage',
  dispatch: 'Dispatch',
  packaging: 'Packaging',
}

function TypeBadge({ type }: { type: CaptureType }) {
  const { tc } = useLang()
  const s = TYPE_STYLE[type] || TYPE_STYLE.intake
  const labelKey = TYPE_LABEL_KEY[type] || (type.charAt(0).toUpperCase() + type.slice(1))
  const label = tc('pos_factory.type' + labelKey)
  return (
    <span style={{ fontSize: 9, fontWeight: 700, color: s.text, background: s.bg, padding: '3px 10px', borderRadius: 9999, textTransform: 'uppercase', whiteSpace: 'nowrap' }}>
      {label}
    </span>
  )
}

// ── KPI card ─────────────────────────────────────────────────
// Small visual for a KpiCard breakdown popover. 'stack' draws one bar split
// into proportional segments (a composition — e.g. what a total is made
// of). 'compare' draws one full-width bar per item, each sized relative to
// the largest (a comparison — e.g. formula estimate vs. manually set).
function MiniBars({ items, mode }: { items: { label: string; raw: number; color: string }[]; mode: 'stack' | 'compare' }) {
  const positive = items.filter(it => it.raw > 0)
  if (positive.length < 2) return null
  if (mode === 'stack') {
    const total = positive.reduce((s, it) => s + it.raw, 0)
    if (total <= 0) return null
    return (
      <div style={{ marginBottom: 10 }}>
        <div style={{ display: 'flex', width: '100%', height: 8, borderRadius: 4, overflow: 'hidden', background: 'var(--b)' }}>
          {positive.map((it, i) => (
            <div key={i} title={`${it.label}`} style={{ width: `${(it.raw / total) * 100}%`, background: it.color }} />
          ))}
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 4 }}>
          {positive.map((it, i) => (
            <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 3, fontSize: 8, color: 'var(--tx3)' }}>
              <span style={{ width: 6, height: 6, borderRadius: 2, background: it.color, display: 'inline-block' }} />
              {it.label}
            </div>
          ))}
        </div>
      </div>
    )
  }
  const max = Math.max(...positive.map(it => it.raw))
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 5, marginBottom: 10 }}>
      {positive.map((it, i) => (
        <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <div style={{ fontSize: 8, color: 'var(--tx3)', width: 74, flexShrink: 0 }}>{it.label}</div>
          <div style={{ flex: 1, height: 6, borderRadius: 3, background: 'var(--b)', overflow: 'hidden' }}>
            <div style={{ width: `${(it.raw / max) * 100}%`, height: '100%', background: it.color, borderRadius: 3 }} />
          </div>
        </div>
      ))}
    </div>
  )
}

function KpiCard({ label, value, sub, accent, onClick, active, breakdown, breakdownNote, chart, chartMode, headerRight }: {
  label: string; value: string; sub?: string; accent?: string; onClick?: () => void; active?: boolean
  breakdown?: { label: string; value: string; strong?: boolean }[]; breakdownNote?: string
  chart?: { label: string; raw: number; color: string }[]; chartMode?: 'stack' | 'compare'
  /** Extra control rendered on its own row under the label (e.g. a day
   * switcher) — kept off the label row so it has room to breathe on a
   * narrow grid tile, and repeated in the dialog header below so it stays
   * usable while the breakdown is open. */
  headerRight?: React.ReactNode
}) {
  const [showBreakdown, setShowBreakdown] = useState(false)
  // This card is rendered on both the owner's desktop dashboard and the
  // staff mobile PWA. A bottom sheet (narrow box, dimmed gutters either
  // side) is the right mobile affordance but reads as "floating, not
  // centered" on a wide desktop window — same 768px breakpoint the parent
  // page (app/(app)/pos/page.tsx) already uses for its own isMobile check.
  const [isDesktop, setIsDesktop] = useState(false)
  useEffect(() => {
    const check = () => setIsDesktop(window.innerWidth >= 768)
    check()
    window.addEventListener('resize', check)
    return () => window.removeEventListener('resize', check)
  }, [])

  // Escape-to-close and background scroll lock while the sheet is open —
  // standard modal behavior this component didn't have yet.
  useEffect(() => {
    if (!showBreakdown) return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setShowBreakdown(false) }
    document.addEventListener('keydown', onKey)
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => { document.removeEventListener('keydown', onKey); document.body.style.overflow = prevOverflow }
  }, [showBreakdown])

  return (
    <div
      onClick={onClick ?? (breakdown && breakdown.length > 0 ? () => setShowBreakdown(true) : undefined)}
      style={{
        position: 'relative', padding: 16, borderRadius: 12, background: 'var(--sf)',
        border: active ? `1.5px solid ${accent || ACC}` : '1px solid var(--b)',
        cursor: (onClick || (breakdown && breakdown.length > 0)) ? 'pointer' : 'default', transition: 'border-color .15s',
        boxShadow: active ? `0 0 0 3px ${ACC_BG}` : 'none',
      }}
      onMouseEnter={e => { if (onClick || (breakdown && breakdown.length > 0)) e.currentTarget.style.borderColor = accent || ACC }}
      onMouseLeave={e => { if ((onClick || (breakdown && breakdown.length > 0)) && !active) e.currentTarget.style.borderColor = 'var(--b)' }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, marginBottom: headerRight ? 2 : 6 }}>
        <div style={{ fontSize: 10, fontWeight: 600, color: 'var(--tx3)' }}>{label}</div>
        {breakdown && breakdown.length > 0 && (
          // 44x44 hit area (touch-target minimum) around a compact 24px
          // visual circle — negative margins keep the card header's layout
          // unchanged while the tappable region is still full-size.
          <button
            type="button"
            onClick={e => { e.stopPropagation(); setShowBreakdown(true) }}
            title="Show how this is calculated"
            aria-label="Show how this is calculated"
            style={{
              width: 44, height: 44, margin: '-10px -10px -10px 0', flexShrink: 0,
              background: 'none', border: 'none', cursor: 'pointer', padding: 0,
              display: 'flex', alignItems: 'center', justifyContent: 'center',
            }}
          >
            <span style={{
              width: 24, height: 24, borderRadius: '50%', border: '1px solid var(--b)',
              background: 'var(--bg)', color: 'var(--tx3)', fontSize: 10, fontWeight: 700, lineHeight: 1,
              display: 'flex', alignItems: 'center', justifyContent: 'center',
            }}>
              i
            </span>
          </button>
        )}
      </div>
      {headerRight && <div style={{ marginBottom: 6 }}>{headerRight}</div>}
      <div style={{ fontSize: 22, fontWeight: 800, color: accent || 'var(--tx)', fontFamily: 'var(--font-sora)' }}>{value}</div>
      {sub && <div style={{ fontSize: 9, color: 'var(--tx3)', marginTop: 4 }}>{sub}</div>}
      {showBreakdown && breakdown && breakdown.length > 0 && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`${label} breakdown`}
          onClick={e => { e.stopPropagation(); setShowBreakdown(false) }}
          style={{
            position: 'fixed', inset: 0, background: 'rgba(0,0,0,.5)', display: 'flex',
            alignItems: isDesktop ? 'center' : 'flex-end', justifyContent: 'center', zIndex: 1000,
            animation: 'kpiSheetFadeIn 200ms ease-out',
          }}
        >
          <style>{`
            @keyframes kpiSheetFadeIn { from { opacity: 0; } to { opacity: 1; } }
            @keyframes kpiSheetSlideUp { from { transform: translateY(100%); } to { transform: translateY(0); } }
            @keyframes kpiDialogIn { from { opacity: 0; transform: scale(.96); } to { opacity: 1; transform: scale(1); } }
            @media (prefers-reduced-motion: reduce) {
              .kpi-breakdown-sheet, .kpi-breakdown-sheet * { animation-duration: .01ms !important; animation-iteration-count: 1 !important; }
            }
          `}</style>
          <div
            className="kpi-breakdown-sheet"
            onClick={e => e.stopPropagation()}
            style={isDesktop ? {
              background: 'var(--bg)', borderRadius: 16,
              width: '90%', maxWidth: 440, maxHeight: '85vh', overflowY: 'auto', padding: 24,
              boxShadow: '0 8px 32px rgba(0,0,0,.25)',
              animation: 'kpiDialogIn 200ms cubic-bezier(.16,1,.3,1)',
            } : {
              background: 'var(--bg)', borderTopLeftRadius: 16, borderTopRightRadius: 16,
              width: '100%', maxWidth: 420, maxHeight: '90vh', overflowY: 'auto', padding: 24,
              boxShadow: '0 -8px 30px rgba(0,0,0,.25)',
              animation: 'kpiSheetSlideUp 220ms cubic-bezier(.16,1,.3,1)',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', marginBottom: 4 }}>
              <div style={{ fontSize: 13, fontWeight: 700 }}>{label}</div>
              <button
                type="button"
                onClick={() => setShowBreakdown(false)}
                aria-label="Close"
                style={{ width: 44, height: 44, margin: '-10px -10px 0 0', display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'none', border: 'none', fontSize: 22, lineHeight: 1, color: 'var(--tx3)', cursor: 'pointer', flexShrink: 0 }}
              >
                ×
              </button>
            </div>
            {headerRight && <div style={{ marginBottom: 10 }}>{headerRight}</div>}
            <div style={{ fontSize: 24, fontWeight: 800, color: accent || 'var(--tx)', fontFamily: 'var(--font-sora)', marginBottom: 14 }}>{value}</div>
            {chart && chart.length > 0 && <MiniBars items={chart} mode={chartMode || 'stack'} />}
            {breakdown.map((line, i) => (
              <div
                key={i}
                style={{
                  display: 'flex', justifyContent: 'space-between', gap: 16, fontSize: 12,
                  color: line.strong ? 'var(--tx)' : 'var(--tx2)', fontWeight: line.strong ? 700 : 400,
                  padding: '8px 0', borderTop: '1px solid var(--b)',
                }}
              >
                <span>{line.label}</span>
                <span style={{ fontWeight: 600, whiteSpace: 'nowrap' }}>{line.value}</span>
              </div>
            ))}
            {breakdownNote && (
              <div style={{ fontSize: 10, color: 'var(--tx3)', marginTop: 10, fontStyle: 'italic' }}>{breakdownNote}</div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

// ── Inline day-nav control (‹ Today/Yesterday/date › ) ────────
// Used to scope a single KpiCard to one calendar day instead of the
// dashboard's usual all-time total — see its `headerRight` prop above.
// 44x44 hit areas around a compact visual button, same convention as the
// KpiCard info button, so both meet mobile touch-target size on this same
// card without widening the row.
function DaySwitcher({ label, onPrev, onNext, nextDisabled, loading }: {
  label: string; onPrev: () => void; onNext: () => void; nextDisabled?: boolean; loading?: boolean
}) {
  const navBtn = (disabled: boolean): React.CSSProperties => ({
    width: 44, height: 44, margin: '-12px', flexShrink: 0,
    background: 'none', border: 'none', padding: 0,
    display: 'flex', alignItems: 'center', justifyContent: 'center',
    cursor: disabled ? 'default' : 'pointer',
  })
  const glyph: React.CSSProperties = {
    width: 22, height: 22, borderRadius: '50%', border: '1px solid var(--b)',
    background: 'var(--bg)', color: 'var(--tx2)', fontSize: 11, lineHeight: 1, fontWeight: 700,
    display: 'flex', alignItems: 'center', justifyContent: 'center',
  }
  return (
    <div style={{ display: 'inline-flex', alignItems: 'center', gap: 20 }} onClick={e => e.stopPropagation()}>
      <button type="button" onClick={onPrev} disabled={loading} aria-label="Previous day" style={navBtn(!!loading)}>
        <span style={glyph}>‹</span>
      </button>
      <span style={{ fontSize: 10, fontWeight: 700, color: ACC, minWidth: 52, textAlign: 'center' }}>{loading ? '…' : label}</span>
      <button type="button" onClick={onNext} disabled={nextDisabled || loading} aria-label="Next day" style={navBtn(!!(nextDisabled || loading))}>
        <span style={{ ...glyph, opacity: (nextDisabled || loading) ? 0.35 : 1 }}>›</span>
      </button>
    </div>
  )
}

// ── Section heading ──────────────────────────────────────────
function Section({ title, children, right }: { title: string; children: React.ReactNode; right?: React.ReactNode }) {
  return (
    <div style={{ padding: 16, borderRadius: 12, background: 'var(--sf)', border: '1px solid var(--b)', marginBottom: 16 }}>
      <div style={{ display: 'flex', alignItems: 'center', marginBottom: 12 }}>
        <div style={{ fontSize: 12, fontWeight: 700, flex: 1 }}>{title}</div>
        {right}
      </div>
      {children}
    </div>
  )
}

// ── Empty / loading ──────────────────────────────────────────
function EmptyState({ icon, title, hint }: { icon: string; title: string; hint?: string }) {
  return (
    <div style={{ textAlign: 'center', padding: '40px 20px', color: 'var(--tx3)' }}>
      <div style={{ fontSize: 38, marginBottom: 10 }}>{icon}</div>
      <div style={{ fontSize: 14, fontWeight: 700, color: 'var(--tx)' }}>{title}</div>
      {hint && <div style={{ fontSize: 11, marginTop: 8, maxWidth: 320, margin: '8px auto 0' }}>{hint}</div>}
    </div>
  )
}

// ── SVG: combined output bars + wastage overlay line ─────────
function OutputBarChart({ days, currencySymbol }: { days: { key: string; output: number; wastage: number }[]; currencySymbol: string }) {
  const { tc } = useLang()
  const W = 760, H = 220, padL = 36, padR = 16, padT = 16, padB = 28
  const innerW = W - padL - padR, innerH = H - padT - padB
  const maxOut = Math.max(1, ...days.map(d => d.output))
  const maxWaste = Math.max(1, ...days.map(d => d.wastage))
  const bw = innerW / Math.max(1, days.length)
  const linePts = days.map((d, i) => {
    const x = padL + i * bw + bw / 2
    const y = padT + innerH - (d.wastage / maxWaste) * innerH
    return `${x.toFixed(1)},${y.toFixed(1)}`
  }).join(' ')
  return (
    <div style={{ overflowX: 'auto' }}>
      <svg viewBox={`0 0 ${W} ${H}`} width="100%" height={H} style={{ minWidth: 600 }}>
        {[0, 0.25, 0.5, 0.75, 1].map((g, i) => {
          const y = padT + innerH - g * innerH
          return (
            <g key={i}>
              <line x1={padL} y1={y} x2={W - padR} y2={y} stroke="var(--b)" strokeWidth={1} />
              <text x={4} y={y + 3} fontSize={9} fill="var(--tx3)">{fmtInt(maxOut * g)}</text>
            </g>
          )
        })}
        {days.map((d, i) => {
          const h = (d.output / maxOut) * innerH
          const x = padL + i * bw + bw * 0.18
          const y = padT + innerH - h
          return (
            <g key={d.key}>
              <rect x={x} y={y} width={bw * 0.64} height={Math.max(0, h)} fill={ACC} opacity={0.85} rx={2} />
              {i % 5 === 0 && <text x={padL + i * bw + bw / 2} y={H - 8} fontSize={9} fill="var(--tx3)" textAnchor="middle">{shortDate(d.key)}</text>}
            </g>
          )
        })}
        {days.length > 1 && <polyline points={linePts} fill="none" stroke={RED} strokeWidth={1.8} />}
        {days.map((d, i) => {
          const x = padL + i * bw + bw / 2
          const y = padT + innerH - (d.wastage / maxWaste) * innerH
          return <circle key={`c${d.key}`} cx={x} cy={y} r={2.2} fill={RED} />
        })}
      </svg>
      <div style={{ display: 'flex', gap: 16, fontSize: 9, color: 'var(--tx3)', marginTop: 4 }}>
        <span><span style={{ display: 'inline-block', width: 10, height: 10, background: ACC, borderRadius: 2, marginRight: 4 }} />{tc('pos_factory.unitsProduced')}</span>
        <span><span style={{ display: 'inline-block', width: 10, height: 2, background: RED, marginRight: 4, verticalAlign: 'middle' }} />{tc('pos_factory.wastageUnits')}</span>
      </div>
    </div>
  )
}

// ── SVG: horizontal bars (waste by product etc.) ─────────────
function HBarChart({ data, color, currencySymbol, valueIsMoney }: {
  data: { label: string; value: number }[]; color: string; currencySymbol: string; valueIsMoney?: boolean
}) {
  const { tc } = useLang()
  const max = Math.max(1, ...data.map(d => d.value))
  if (data.length === 0) return <div style={{ fontSize: 11, color: 'var(--tx3)' }}>{tc('pos_factory.noData')}</div>
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      {data.map(d => (
        <div key={d.label} style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <div style={{ width: 130, fontSize: 10, color: 'var(--tx2)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{d.label}</div>
          <div style={{ flex: 1, height: 18, background: 'var(--ev)', borderRadius: 4, position: 'relative' }}>
            <div style={{ width: `${(d.value / max) * 100}%`, height: '100%', background: color, borderRadius: 4, minWidth: 2 }} />
          </div>
          <div style={{ width: 80, textAlign: 'right', fontSize: 10, fontWeight: 600 }}>
            {valueIsMoney ? fmt(currencySymbol, d.value) : fmtInt(d.value)}
          </div>
        </div>
      ))}
    </div>
  )
}

// ── SVG: line chart (trends) ─────────────────────────────────
function LineChart({ points, color, yLabel, formatY }: {
  points: { label: string; value: number }[]; color: string; yLabel?: string; formatY?: (n: number) => string
}) {
  const { tc } = useLang()
  const W = 760, H = 200, padL = 40, padR = 16, padT = 16, padB = 28
  const innerW = W - padL - padR, innerH = H - padT - padB
  const max = Math.max(1, ...points.map(p => p.value))
  if (points.length === 0) return <div style={{ fontSize: 11, color: 'var(--tx3)' }}>{tc('pos_factory.noData')}</div>
  const step = innerW / Math.max(1, points.length - 1)
  const poly = points.map((p, i) => {
    const x = padL + i * step
    const y = padT + innerH - (p.value / max) * innerH
    return `${x.toFixed(1)},${y.toFixed(1)}`
  }).join(' ')
  const fmtY = formatY || ((n: number) => fmtInt(n))
  return (
    <div style={{ overflowX: 'auto' }}>
      <svg viewBox={`0 0 ${W} ${H}`} width="100%" height={H} style={{ minWidth: 600 }}>
        {[0, 0.5, 1].map((g, i) => {
          const y = padT + innerH - g * innerH
          return (
            <g key={i}>
              <line x1={padL} y1={y} x2={W - padR} y2={y} stroke="var(--b)" strokeWidth={1} />
              <text x={4} y={y + 3} fontSize={9} fill="var(--tx3)">{fmtY(max * g)}</text>
            </g>
          )
        })}
        <polyline points={poly} fill="none" stroke={color} strokeWidth={2} />
        {points.map((p, i) => {
          const x = padL + i * step
          const y = padT + innerH - (p.value / max) * innerH
          return (
            <g key={p.label}>
              <circle cx={x} cy={y} r={2.6} fill={color} />
              {(i % Math.max(1, Math.ceil(points.length / 8)) === 0) && (
                <text x={x} y={H - 8} fontSize={9} fill="var(--tx3)" textAnchor="middle">{p.label}</text>
              )}
            </g>
          )
        })}
      </svg>
      {yLabel && <div style={{ fontSize: 9, color: 'var(--tx3)', marginTop: 2 }}>{yLabel}</div>}
    </div>
  )
}

// ── SVG: pie chart (cost breakdown) ──────────────────────────
function PieChart({ slices, currencySymbol }: { slices: { label: string; value: number; color: string }[]; currencySymbol: string }) {
  const { tc } = useLang()
  const total = slices.reduce((s, x) => s + x.value, 0)
  if (total <= 0) return <div style={{ fontSize: 11, color: 'var(--tx3)' }}>{tc('pos_factory.noCostData')}</div>
  const R = 80, C = 100
  let acc = 0
  const arcs = slices.map(s => {
    const frac = s.value / total
    const start = acc * 2 * Math.PI
    acc += frac
    const end = acc * 2 * Math.PI
    const x1 = C + R * Math.sin(start), y1 = C - R * Math.cos(start)
    const x2 = C + R * Math.sin(end), y2 = C - R * Math.cos(end)
    const large = end - start > Math.PI ? 1 : 0
    return { d: `M${C},${C} L${x1.toFixed(2)},${y1.toFixed(2)} A${R},${R} 0 ${large} 1 ${x2.toFixed(2)},${y2.toFixed(2)} Z`, ...s, frac }
  })
  return (
    <div style={{ display: 'flex', gap: 24, alignItems: 'center', flexWrap: 'wrap' }}>
      <svg viewBox="0 0 200 200" width={180} height={180}>
        {arcs.map(a => <path key={a.label} d={a.d} fill={a.color} stroke="var(--sf)" strokeWidth={1} />)}
      </svg>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        {arcs.map(a => (
          <div key={a.label} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 10 }}>
            <span style={{ width: 12, height: 12, background: a.color, borderRadius: 3, display: 'inline-block' }} />
            <span style={{ color: 'var(--tx2)', minWidth: 120 }}>{a.label}</span>
            <span style={{ fontWeight: 700 }}>{fmt(currencySymbol, a.value)}</span>
            <span style={{ color: 'var(--tx3)' }}>({pct(a.frac * 100)})</span>
          </div>
        ))}
      </div>
    </div>
  )
}

// ── Sortable header cell ─────────────────────────────────────
function Th({ label, col, sortCol, sortDir, onSort, align }: {
  label: string; col?: string; sortCol?: string; sortDir?: SortDir; onSort?: (c: string) => void; align?: 'left' | 'right' | 'center'
}) {
  const sortable = !!col && !!onSort
  return (
    <th
      onClick={() => sortable && onSort!(col!)}
      style={{
        textAlign: align || 'left', padding: '8px 10px', fontSize: 9, fontWeight: 700, color: 'var(--tx3)',
        textTransform: 'uppercase', borderBottom: '1px solid var(--b)', cursor: sortable ? 'pointer' : 'default',
        whiteSpace: 'nowrap', userSelect: 'none',
      }}
    >
      {label}{sortable && sortCol === col ? (sortDir === 'asc' ? ' ↑' : ' ↓') : ''}
    </th>
  )
}

const tdStyle: React.CSSProperties = { padding: '8px 10px', fontSize: 11, borderBottom: '1px solid var(--b)', verticalAlign: 'top' }

// ═════════════════════════════════════════════════════════════
// MAIN COMPONENT
// ═════════════════════════════════════════════════════════════
export default function FactoryTab({ currencySymbol, selectedLocation, factoryType, transactions, staff, inventory, previewCaptures }: FactoryTabProps) {
  const { tc } = useLang()
  const [subTab, setSubTab] = useState<SubTab>('overview')
  const [captures, setCaptures] = useState<FactoryCapture[]>([])
  const [loading, setLoading] = useState(true)

  // ── Fetch factory captures ─────────────────────────────────
  const fetchCaptures = useCallback(async () => {
    // Preview/dev: use injected captures and skip the authed fetch.
    if (previewCaptures) {
      setCaptures(previewCaptures as FactoryCapture[])
      setLoading(false)
      return
    }
    setLoading(true)
    try {
      const params = new URLSearchParams()
      if (selectedLocation && selectedLocation !== 'all') params.set('location_id', selectedLocation)
      params.set('limit', '2000')
      // Every page, not just the newest 2,000: totals computed from a silently truncated list are wrong for a busy factory.
      let list: FactoryCapture[] = []
      for (let page = 0; page < 10; page++) {
        params.set('page', String(page))
        const res = await fetch(`/api/pos/factory/capture?${params}`)
        const data = await res.json()
        setFactoryTz(data?.time_zone)
        const chunk: FactoryCapture[] = Array.isArray(data) ? data : (data.captures || data.data || [])
        list = list.concat(Array.isArray(chunk) ? chunk : [])
        if (!Array.isArray(chunk) || chunk.length < 2000) break
      }
      // Map API response fields (product_name) to component interface (product)
      list = Array.isArray(list) ? list.map(c => ({ ...c, product: c.product || (c as any).product_name })) : []
      setCaptures(list)
    } catch (err) {
      console.error('Failed to fetch factory captures:', err)
      setCaptures([])
    } finally {
      setLoading(false)
    }
  }, [selectedLocation, previewCaptures])

  useEffect(() => { fetchCaptures() }, [fetchCaptures])

  // The Overview's money numbers come from the CFO snapshot itself (same code, same month), not from a second
  // calculation in this component, so the two screens cannot disagree.
  const [moneyTick, setMoneyTick] = useState(0)
  const [cfoMoney, setCfoMoney] = useState<null | {
    revenue: number; grossProfit: number; marginPct: number; owed: number; owedOverdue: number; stock: number; unpriced: number
  }>(null)
  useEffect(() => {
    if (previewCaptures) return
    let cancelled = false
    const qs = new URLSearchParams({ period: 'this_month', segment: 'factory' })
    if (selectedLocation && selectedLocation !== 'all') qs.set('factory', selectedLocation)
    fetch('/api/cfo/snapshot?' + qs.toString())
      .then(r => (r.ok ? r.json() : null))
      .then(snap => {
        if (cancelled || !snap?.totals) { if (!cancelled) setCfoMoney(null); return }
        const fm = snap.segment?.factory_money
        setCfoMoney({
          revenue: Number(snap.totals.revenue) || 0, grossProfit: Number(snap.totals.gross_profit) || 0,
          marginPct: Number(snap.totals.gross_margin_pct) || 0, owed: Number(fm?.ar) || 0, owedOverdue: Number(fm?.ar_overdue) || 0,
          stock: Number(snap.segment?.factory_stock_value) || 0, unpriced: Number(snap.segment?.unpriced_dispatches) || 0,
        })
      })
      .catch(() => { if (!cancelled) setCfoMoney(null) })
    return () => { cancelled = true }
  }, [selectedLocation, previewCaptures, moneyTick])

  // ── Normalise props ────────────────────────────────────────
  const inv: InventoryItem[] = useMemo(() => Array.isArray(inventory) ? inventory : [], [inventory])
  const staffList: StaffMember[] = useMemo(() => Array.isArray(staff) ? staff : [], [staff])
  const txns: any[] = useMemo(() => Array.isArray(transactions) ? transactions : [], [transactions])

  const staffName = useCallback((id?: string | null) => {
    if (!id) return null
    return staffList.find(s => s.id === id)?.name || null
  }, [staffList])

  // ── Derived: typed capture groups ──────────────────────────
  const outputs = useMemo(() => captures.filter(c => c.type === 'output'), [captures])
  // Include all intake types: intake, intake_arrival, intake_feed
  const intakes = useMemo(() => captures.filter(c => c.type === 'intake' || c.type === 'intake_arrival' || c.type === 'intake_feed'), [captures])
  // Material actually CONSUMED into production — excludes intake_arrival
  // (which is stock received, not yet used) to avoid double-counting cost
  const intakesConsumed = useMemo(() => captures.filter(c => c.type === 'intake' || c.type === 'intake_feed'), [captures])
  const packaging = useMemo(() => captures.filter(c => (c.type as any) === 'packaging'), [captures])
  const wastages = useMemo(() => captures.filter(c => c.type === 'wastage'), [captures])
  const dispatches = useMemo(() => captures.filter(c => c.type === 'dispatch'), [captures])
  // "All factories" has no single type, so the tab used the generic count profile and read kg of oil as units.
  // Infer it from what was logged (same rule the CFO and Inventory use) so a sesame line is costed per jerrycan.
  const costingType = useMemo(() => inferFactoryType(factoryType, captures.map(c => ({ product_name: c.product }))), [factoryType, captures])

  // ── Core KPIs ──────────────────────────────────────────────
  const todayKey = dayKey(new Date())
  // The headline KPIs count APPROVED captures only (a pending or rejected capture is not production; the
  // Pending count below carries those), and efficiency divides by what was FED to production, not by deliveries
  // received — counting arrivals as well as feeds double-counted raw material and understated efficiency.
  const isApproved = (c: FactoryCapture) => c.status == null || c.status === 'approved'
  const approvedOutputs = useMemo(() => outputs.filter(isApproved), [outputs])
  const unitsToday = useMemo(() => approvedOutputs.filter(c => dayKey(c.created_at) === todayKey).reduce((s, c) => s + (Number(c.quantity) || 0), 0), [approvedOutputs, todayKey])
  const totalOutput = useMemo(() => approvedOutputs.reduce((s, c) => s + (Number(c.quantity) || 0), 0), [approvedOutputs])
  const totalIntake = useMemo(() => intakesConsumed.filter(isApproved).reduce((s, c) => s + (Number(c.quantity) || 0), 0), [intakesConsumed])
  const totalWaste = useMemo(() => wastages.filter(isApproved).reduce((s, c) => s + (Number(c.quantity) || 0), 0), [wastages])
  const wastagePct = totalOutput + totalWaste > 0 ? (totalWaste / (totalOutput + totalWaste)) * 100 : 0
  const pendingCount = useMemo(() => captures.filter(c => c.status === 'pending').length, [captures])
  const efficiency = totalIntake > 0 ? (totalOutput / totalIntake) * 100 : 0
  // Dispatch is this factory's actual point of sale (goods leave as an
  // approved, priced dispatch — there's no separate POS checkout for them),
  // so its value belongs in revenue alongside pos_transactions. dispatch_price
  // is set by the approver (see app/factory/approvals in pos-askbiz); only
  // approved dispatches have one.
  const dispatchRevenue = useMemo(() => dispatches
    .filter(d => d.status === 'approved')
    .reduce((s, d) => s + (Number(d.quantity) || 0) * (Number(d.dispatch_price) || 0), 0), [dispatches])
  const salesRevenue = useMemo(() => txns.reduce((s, t) => s + (Number(t.total ?? t.amount ?? 0) || 0), 0) + dispatchRevenue, [txns, dispatchRevenue])

  // ── Daily series (last 30 days) ────────────────────────────
  const dailySeries = useMemo(() => {
    const out: { key: string; output: number; wastage: number }[] = []
    for (let i = 29; i >= 0; i--) {
      const d = new Date()
      d.setDate(d.getDate() - i)
      const k = dayKey(d)
      out.push({ key: k, output: 0, wastage: 0 })
    }
    const idx = new Map(out.map((o, i) => [o.key, i]))
    for (const c of approvedOutputs) { const i = idx.get(dayKey(c.created_at)); if (i != null) out[i].output += Number(c.quantity) || 0 }
    for (const c of wastages.filter(isApproved)) { const i = idx.get(dayKey(c.created_at)); if (i != null) out[i].wastage += Number(c.quantity) || 0 }
    return out
  }, [approvedOutputs, wastages])

  // ── Status breakdown ───────────────────────────────────────
  const statusBreakdown = useMemo(() => {
    const b: Record<CaptureStatus, number> = { pending: 0, approved: 0, rejected: 0 }
    for (const c of captures) b[c.status] = (b[c.status] || 0) + 1
    return b
  }, [captures])

  // ── KPI focus filter (clicking a KPI filters production view) ─
  const [kpiFocus, setKpiFocus] = useState<string | null>(null)
  const focusKpi = (key: string, tab?: SubTab) => {
    setKpiFocus(prev => prev === key ? null : key)
    if (tab) setSubTab(tab)
  }

  // ── Inventory cost lookup by product name ──────────────────
  const costByProduct = useMemo(() => {
    const m = new Map<string, number>()
    for (const it of inv) {
      const c = getCost(it)
      if (c > 0) m.set((it.name || '').toLowerCase(), c)
    }
    return m
  }, [inv])

  // ── Average purchase price per product from intake_price_per_kg
  // annotations (set on intake_arrival captures). Lets downstream
  // intake_feed captures of the same product — which never carry
  // their own price — inherit the purchase cost.
  const paramCostByProduct = useMemo(() => {
    const sums = new Map<string, { total: number; count: number }>()
    for (const c of captures) {
      const anyC = c as any
      if (anyC.param_label === 'intake_price_per_kg' && anyC.param_value != null && Number(anyC.param_value) > 0) {
        const key = canonProductKey(c.product)
        const e = sums.get(key) || { total: 0, count: 0 }
        e.total += Number(anyC.param_value)
        e.count += 1
        sums.set(key, e)
      }
    }
    const m = new Map<string, number>()
    sums.forEach((v, k) => m.set(k, v.total / v.count))
    return m
  }, [captures])
  const sellByProduct = useMemo(() => {
    const m = new Map<string, number>()
    for (const it of inv) {
      const c = getSell(it)
      if (c > 0) m.set((it.name || '').toLowerCase(), c)
    }
    return m
  }, [inv])
  const costForCapture = useCallback((c: FactoryCapture): number => {
    if (c.cost_per_unit != null && Number(c.cost_per_unit) > 0) return Number(c.cost_per_unit)
    // Intake captures may carry their purchase price as a param annotation
    // (param_label: 'intake_price_per_kg') rather than cost_per_unit
    const anyC = c as any
    if (anyC.param_label === 'intake_price_per_kg' && anyC.param_value != null && Number(anyC.param_value) > 0) {
      return Number(anyC.param_value)
    }
    const productKey = canonProductKey(c.product)
    return paramCostByProduct.get(productKey) || costByProduct.get(productKey) || guessRawPricePerKg(c.product, currencySymbol) || 0
  }, [costByProduct, paramCostByProduct, currencySymbol])

  // ═══════════════════ SUB-TAB BAR ════════════════════════════
  const subTabs: { id: SubTab; label: string }[] = [
    { id: 'overview', label: tc('pos_factory.tabOverview') },
    { id: 'production', label: tc('pos_factory.tabProduction') },
    { id: 'quality', label: tc('pos_factory.tabQuality') },
    { id: 'inventory', label: tc('pos_factory.tabInventory') },
    { id: 'dispatch', label: tc('pos_factory.tabDispatch') },
    { id: 'costing', label: tc('pos_factory.tabCosting') },
  ]

  // ═══════════════════ RENDER ════════════════════════════════
  return (
    <div>
      {/* Header */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 16 }}>
        <div style={{ fontFamily: 'var(--font-sora)', fontSize: 16, fontWeight: 700, flex: 1 }}>
          <span style={{ marginRight: 8 }}>🏭</span>{tc('pos_factory.factoryAnalytics')}
        </div>
        <button onClick={fetchCaptures} style={{ padding: '8px 16px', borderRadius: 10, background: 'transparent', color: 'var(--tx)', fontSize: 11, fontWeight: 600, border: `1px solid ${ACC_BORDER}`, cursor: 'pointer', fontFamily: 'inherit' }}>
          {tc('pos_factory.refresh')}
        </button>
      </div>

      {/* Sub-tab navigation */}
      <div style={{ display: 'flex', gap: 6, marginBottom: 20, flexWrap: 'wrap', borderBottom: '1px solid var(--b)', paddingBottom: 12 }}>
        {subTabs.map(t => (
          <button key={t.id} onClick={() => setSubTab(t.id)} style={{
            padding: '7px 16px', borderRadius: 9999,
            border: subTab === t.id ? `1.5px solid ${ACC}` : '1px solid var(--b)',
            background: subTab === t.id ? ACC_BG : 'var(--sf)',
            color: subTab === t.id ? ACC : 'var(--tx2)',
            fontSize: 11, fontWeight: subTab === t.id ? 700 : 500, cursor: 'pointer', fontFamily: 'inherit',
          }}>
            {t.label}
          </button>
        ))}
      </div>

      {subTab === 'overview' && cfoMoney && (
        <div style={{ marginBottom: 16 }}>
          <div style={{ fontSize: 11, color: 'var(--tx3)', marginBottom: 6 }}>{tc('pos_factory.money_strip_title')}</div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 10 }}>
            {[
              { label: tc('pos_factory.money_revenue'), value: fmt(currencySymbol, cfoMoney.revenue), sub: '' },
              { label: tc('pos_factory.money_gross_profit'), value: fmt(currencySymbol, cfoMoney.grossProfit), sub: tc('pos_factory.money_margin', { pct: cfoMoney.marginPct }) },
              { label: tc('pos_factory.money_owed'), value: fmt(currencySymbol, cfoMoney.owed), sub: cfoMoney.owedOverdue > 0 ? tc('pos_factory.money_overdue', { amount: fmt(currencySymbol, cfoMoney.owedOverdue) }) : '' },
              { label: tc('pos_factory.money_stock'), value: fmt(currencySymbol, cfoMoney.stock), sub: cfoMoney.unpriced > 0 ? tc('pos_factory.money_unpriced', { count: cfoMoney.unpriced }) : '' },
            ].map(c => (
              <div key={c.label} style={{ background: 'var(--sf)', border: '1px solid var(--b)', borderRadius: 12, padding: '10px 12px' }}>
                <div style={{ fontSize: 11, color: 'var(--tx3)' }}>{c.label}</div>
                <div style={{ fontSize: 18, fontWeight: 800, color: 'var(--tx)' }}>{c.value}</div>
                {c.sub && <div style={{ fontSize: 11, color: 'var(--tx3)', marginTop: 2 }}>{c.sub}</div>}
              </div>
            ))}
          </div>
          {!previewCaptures && cfoMoney.owed > 0 && (
            <div style={{ marginTop: 10 }}>
              <FactoryOwedPanel currencySymbol={currencySymbol} selectedLocation={selectedLocation} onChanged={() => setMoneyTick(t => t + 1)} />
            </div>
          )}
        </div>
      )}

      {loading ? (
        <div style={{ fontSize: 11, color: 'var(--tx3)', padding: 20 }}>{tc('pos_factory.loadingFactoryData')}</div>
      ) : (
        <>
          {subTab === 'overview' && (
            <OverviewView
              currencySymbol={currencySymbol}
              unitsToday={unitsToday} wastagePct={wastagePct} dispatchCount={dispatches.length}
              pendingCount={pendingCount} efficiency={efficiency} salesRevenue={salesRevenue}
              dailySeries={dailySeries} totalOutput={totalOutput} statusBreakdown={statusBreakdown}
              kpiFocus={kpiFocus} focusKpi={focusKpi}
              captures={captures}
            />
          )}
          {subTab === 'production' && (
            <ProductionView captures={captures} staffName={staffName} currencySymbol={currencySymbol} />
          )}
          {subTab === 'quality' && (
            <QualityView captures={captures} wastages={wastages} costForCapture={costForCapture} totalWaste={totalWaste} currencySymbol={currencySymbol} staffName={staffName} factoryType={costingType} />
          )}
          {subTab === 'inventory' && (
            <InventoryView inv={inv} intakes={intakes} currencySymbol={currencySymbol} outputs={outputs} dispatches={dispatches} selectedLocation={selectedLocation} factoryType={costingType} />
          )}
          {subTab === 'dispatch' && (
            <DispatchView dispatches={dispatches} staffName={staffName} currencySymbol={currencySymbol} />
          )}
          {subTab === 'costing' && (
            <CostingView
              key={`${selectedLocation}:${costingType || ''}`}
              factoryType={costingType}
              intakes={intakesConsumed} outputs={outputs} wastages={wastages} packaging={packaging} dispatches={dispatches}
              costForCapture={costForCapture} sellByProduct={sellByProduct}
              totalOutput={totalOutput} currencySymbol={currencySymbol}
              selectedLocation={selectedLocation} previewCaptures={previewCaptures}
            />
          )}
        </>
      )}
    </div>
  )
}

// ═════════════════════════════════════════════════════════════
// OVERVIEW SUB-TAB
// ═════════════════════════════════════════════════════════════
function OverviewView(props: {
  currencySymbol: string
  unitsToday: number; wastagePct: number; dispatchCount: number; pendingCount: number; efficiency: number; salesRevenue: number
  dailySeries: { key: string; output: number; wastage: number }[]
  totalOutput: number
  statusBreakdown: Record<CaptureStatus, number>
  kpiFocus: string | null; focusKpi: (k: string, t?: SubTab) => void
  captures: FactoryCapture[]
}) {
  const { tc } = useLang()
  const { currencySymbol, unitsToday, wastagePct, dispatchCount, pendingCount, efficiency, salesRevenue, dailySeries, statusBreakdown, kpiFocus, focusKpi, captures } = props
  const totalStatus = statusBreakdown.pending + statusBreakdown.approved + statusBreakdown.rejected
  const periodOutput = dailySeries.reduce((s, d) => s + d.output, 0)
  const periodDispatch = props.captures.filter(c => c.type === 'dispatch').reduce((s, c) => s + (Number(c.quantity) || 0), 0)

  return (
    <div>
      {/* 6 KPI cards */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 12, marginBottom: 20 }}>
        <KpiCard label={tc('pos_factory.unitsTodayLabel')} value={fmtInt(unitsToday)} sub={tc('pos_factory.fromOutputCaptures')} accent={ACC} onClick={() => focusKpi('output', 'production')} active={kpiFocus === 'output'} />
        <KpiCard label={tc('pos_factory.wastagePctLabel')} value={pct(wastagePct)} sub={tc('pos_factory.ofTotalOutput')} accent={wastagePct > 5 ? RED : GREEN} onClick={() => focusKpi('wastage', 'quality')} active={kpiFocus === 'wastage'} />
        <KpiCard label={tc('pos_factory.dispatchCountLabel')} value={fmtInt(dispatchCount)} sub={tc('pos_factory.shipmentsLogged')} accent="#a855f7" onClick={() => focusKpi('dispatch', 'dispatch')} active={kpiFocus === 'dispatch'} />
        <KpiCard label={tc('pos_factory.pendingApprovalsLabel')} value={fmtInt(pendingCount)} sub={tc('pos_factory.awaitingSignOff')} accent={pendingCount > 0 ? AMBER : GREEN} onClick={() => focusKpi('pending', 'production')} active={kpiFocus === 'pending'} />
        <KpiCard label={tc('pos_factory.productionEfficiencyLabel')} value={pct(efficiency)} sub={tc('pos_factory.outputDivIntake')} accent={efficiency >= 80 ? GREEN : AMBER} onClick={() => focusKpi('efficiency', 'costing')} active={kpiFocus === 'efficiency'} />
        <KpiCard label={tc('pos_factory.revenueFromSalesLabel')} value={fmt(currencySymbol, salesRevenue)} sub={tc('pos_factory.allTransactions')} accent={GREEN} />
      </div>

      {/* Side-by-side per-factory comparison — only when "All factories" holds data from 2+ factories */}
      {(() => {
        const byFactory = new Map<string, { name: string; output: number; wastage: number; dispatches: number; pending: number }>()
        for (const c of captures) {
          const loc = (c as any).location as { id?: string; name?: string } | null | undefined
          const key = (c as any).location_id || loc?.id || 'none'
          const row = byFactory.get(key) || { name: loc?.name || 'Unassigned', output: 0, wastage: 0, dispatches: 0, pending: 0 }
          const q = Number(c.quantity) || 0
          if (c.type === 'output') row.output += q
          else if (c.type === 'wastage') row.wastage += q
          else if (c.type === 'dispatch') row.dispatches += 1
          if (c.status === 'pending') row.pending += 1
          byFactory.set(key, row)
        }
        if (byFactory.size < 2) return null
        return (
          <Section title="By factory">
            <div style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 480 }}>
                <thead><tr>
                  {['Factory', 'Output', 'Wastage', 'Dispatches', 'Pending'].map((h, i) => (
                    <th key={h} style={{ textAlign: i === 0 ? 'left' : 'right', fontSize: 11, color: 'var(--tx3)', fontWeight: 600, padding: '6px 10px' }}>{h}</th>
                  ))}
                </tr></thead>
                <tbody>
                  {[...byFactory.values()].sort((a, b) => b.output - a.output).map(r => (
                    <tr key={r.name}>
                      <td style={{ ...tdStyle, fontWeight: 600 }}>{r.name}</td>
                      <td style={{ ...tdStyle, textAlign: 'right' }}>{fmtInt(r.output)}</td>
                      <td style={{ ...tdStyle, textAlign: 'right' }}>{fmtInt(r.wastage)}</td>
                      <td style={{ ...tdStyle, textAlign: 'right' }}>{fmtInt(r.dispatches)}</td>
                      <td style={{ ...tdStyle, textAlign: 'right' }}>{fmtInt(r.pending)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Section>
        )
      })()}

      {/* Daily output + wastage chart */}
      <Section title={tc('pos_factory.dailyOutputTitle')} right={<span style={{ fontSize: 10, color: 'var(--tx3)' }}>{fmtInt(periodOutput)} units total</span>}>
        {periodOutput === 0 ? (
          <EmptyState icon="📊" title={tc('pos_factory.noProductionTitle')} hint={tc('pos_factory.noProductionHint')} />
        ) : (
          <OutputBarChart days={dailySeries} currencySymbol={currencySymbol} />
        )}
      </Section>

      {/* Production vs Dispatch */}
      <Section title={tc('pos_factory.productionVsDispatch')}>
        <div style={{ display: 'flex', gap: 24, flexWrap: 'wrap', alignItems: 'center' }}>
          <div style={{ flex: 1, minWidth: 200 }}>
            <HBarChart
              data={[{ label: tc('pos_factory.produced'), value: periodOutput }, { label: tc('pos_factory.dispatched'), value: periodDispatch }]}
              color={ACC} currencySymbol={currencySymbol}
            />
          </div>
          <div style={{ minWidth: 200 }}>
            {periodOutput >= periodDispatch ? (
              <div style={{ fontSize: 11, color: 'var(--tx2)' }}>
                {tc('pos_factory.producingMore', { n: fmtInt(periodOutput - periodDispatch) })}
              </div>
            ) : (
              <div style={{ fontSize: 11, color: 'var(--tx2)' }}>
                {tc('pos_factory.shippingMore', { n: fmtInt(periodDispatch - periodOutput) })}
              </div>
            )}
          </div>
        </div>
      </Section>

      {/* Work status breakdown */}
      <Section title={tc('pos_factory.workStatusBreakdown')}>
        {totalStatus === 0 ? (
          <div style={{ fontSize: 11, color: 'var(--tx3)' }}>{tc('pos_factory.noCapturesRecorded')}</div>
        ) : (
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
            {(['approved', 'pending', 'rejected'] as CaptureStatus[]).map(s => (
              <div key={s} style={{ flex: 1, minWidth: 140, padding: 14, borderRadius: 10, background: 'var(--ev)', border: '1px solid var(--b)' }}>
                <div style={{ marginBottom: 6 }}><StatusBadge status={s} /></div>
                <div style={{ fontSize: 20, fontWeight: 800, fontFamily: 'var(--font-sora)' }}>{statusBreakdown[s]}</div>
                <div style={{ fontSize: 9, color: 'var(--tx3)' }}>{pct((statusBreakdown[s] / totalStatus) * 100)} {tc('pos_factory.ofAll')}</div>
              </div>
            ))}
          </div>
        )}
      </Section>
    </div>
  )
}

// ═════════════════════════════════════════════════════════════
// PRODUCTION SUB-TAB
// ═════════════════════════════════════════════════════════════
function ProductionView({ captures, staffName, currencySymbol }: {
  captures: FactoryCapture[]; staffName: (id?: string | null) => string | null; currencySymbol: string
}) {
  const { tc } = useLang()
  const [typeFilter, setTypeFilter] = useState<'all' | 'intake' | 'intake_arrival' | 'intake_feed' | 'output'>('all')
  const [statusFilter, setStatusFilter] = useState<'all' | CaptureStatus>('all')
  const [productFilter, setProductFilter] = useState('')
  const [operatorFilter, setOperatorFilter] = useState('all')
  const [search, setSearch] = useState('')
  const [fromDate, setFromDate] = useState('')
  const [toDate, setToDate] = useState('')
  const [sortCol, setSortCol] = useState('created_at')
  const [sortDir, setSortDir] = useState<SortDir>('desc')
  const [expanded, setExpanded] = useState<string | null>(null)

  const onSort = (c: string) => {
    if (sortCol === c) setSortDir(d => d === 'asc' ? 'desc' : 'asc')
    else { setSortCol(c); setSortDir('asc') }
  }

  // production = intake (all types) + output
  const base = useMemo(() => captures.filter(c => c.type === 'intake' || c.type === 'intake_arrival' || c.type === 'intake_feed' || c.type === 'output'), [captures])

  const operators = useMemo(() => {
    const set = new Set<string>()
    for (const c of base) {
      const name = c.operator || staffName(c.staff_id)
      if (name) set.add(name)
    }
    return Array.from(set).sort()
  }, [base, staffName])

  const filtered = useMemo(() => {
    let rows = base
    // 'Intake' = every kind of intake (arrivals, feed to the machine, legacy 'intake'); Arrival / Feed narrow it.
    if (typeFilter === 'intake') rows = rows.filter(c => c.type === 'intake' || c.type === 'intake_arrival' || c.type === 'intake_feed')
    else if (typeFilter !== 'all') rows = rows.filter(c => c.type === typeFilter)
    if (statusFilter !== 'all') rows = rows.filter(c => c.status === statusFilter)
    if (productFilter) rows = rows.filter(c => c.product === productFilter)
    if (operatorFilter !== 'all') rows = rows.filter(c => (c.operator || staffName(c.staff_id)) === operatorFilter)
    if (search) rows = rows.filter(c => (c.product || '').toLowerCase().includes(search.toLowerCase()))
    if (fromDate) rows = rows.filter(c => new Date(c.created_at) >= new Date(fromDate))
    if (toDate) rows = rows.filter(c => new Date(c.created_at) <= new Date(toDate + 'T23:59:59'))
    const sorted = [...rows].sort((a, b) => {
      let av: any, bv: any
      switch (sortCol) {
        case 'product': av = a.product || ''; bv = b.product || ''; break
        case 'type': av = a.type; bv = b.type; break
        case 'quantity': av = Number(a.quantity) || 0; bv = Number(b.quantity) || 0; break
        case 'status': av = a.status; bv = b.status; break
        default: av = new Date(a.created_at).getTime(); bv = new Date(b.created_at).getTime()
      }
      if (av < bv) return sortDir === 'asc' ? -1 : 1
      if (av > bv) return sortDir === 'asc' ? 1 : -1
      return 0
    })
    return sorted
  }, [base, typeFilter, statusFilter, productFilter, operatorFilter, search, fromDate, toDate, sortCol, sortDir, staffName])

  const products = useMemo(() => Array.from(new Set(base.map(c => c.product).filter(Boolean))).sort(), [base])

  // Yield per product (output / intake) - include all intake types
  const yields = useMemo(() => {
    const m = new Map<string, { intake: number; output: number }>()
    for (const c of base) {
      const k = c.product || 'Unknown'
      const e = m.get(k) || { intake: 0, output: 0 }
      if (c.type === 'intake' || c.type === 'intake_arrival' || c.type === 'intake_feed') e.intake += Number(c.quantity) || 0
      if (c.type === 'output') e.output += Number(c.quantity) || 0
      m.set(k, e)
    }
    return Array.from(m.entries())
      .map(([product, v]) => ({ product, ...v, yield: v.intake > 0 ? (v.output / v.intake) * 100 : 0 }))
      .filter(y => y.intake > 0 || y.output > 0)
      .sort((a, b) => b.yield - a.yield)
  }, [base])

  // Batch tracking: group by date+product - include all intake types
  const batches = useMemo(() => {
    const m = new Map<string, { date: string; product: string; intake: number; output: number; count: number }>()
    for (const c of base) {
      const dk = dayKey(c.created_at)
      const k = `${dk}|${c.product}`
      const e = m.get(k) || { date: dk, product: c.product || 'Unknown', intake: 0, output: 0, count: 0 }
      if (c.type === 'intake' || c.type === 'intake_arrival' || c.type === 'intake_feed') e.intake += Number(c.quantity) || 0
      if (c.type === 'output') e.output += Number(c.quantity) || 0
      e.count += 1
      m.set(k, e)
    }
    return Array.from(m.values()).sort((a, b) => b.date.localeCompare(a.date)).slice(0, 30)
  }, [base])

  const filterBtn = (active: boolean): React.CSSProperties => ({
    padding: '5px 12px', borderRadius: 8, border: active ? `1.5px solid ${ACC}` : '1px solid var(--b)',
    background: active ? ACC_BG : 'var(--sf)', color: active ? ACC : 'var(--tx3)',
    fontSize: 10, fontWeight: active ? 600 : 400, cursor: 'pointer', fontFamily: 'inherit',
  })
  const inputStyle: React.CSSProperties = { padding: '7px 10px', borderRadius: 8, border: '1px solid var(--b)', background: 'var(--sf)', color: 'var(--tx)', fontSize: 11, fontFamily: 'inherit' }

  return (
    <div>
      {/* Filters */}
      <Section title={tc('pos_factory.productionLog')}>
        <div style={{ display: 'flex', gap: 6, marginBottom: 10, flexWrap: 'wrap' }}>
          {(['all', 'intake', 'intake_arrival', 'intake_feed', 'output'] as const).map(t => (
            <button key={t} onClick={() => setTypeFilter(t)} style={filterBtn(typeFilter === t)}>
              {t === 'all' ? tc('pos_factory.allTypes')
                : tc('pos_factory.type' + (t === 'intake' ? 'Intake' : t === 'intake_arrival' ? 'IntakeArrival' : t === 'intake_feed' ? 'IntakeFeed' : 'Output'))}
            </button>
          ))}
          <span style={{ width: 1, background: 'var(--b)', margin: '0 4px' }} />
          {(['all', 'approved', 'pending', 'rejected'] as const).map(s => (
            <button key={s} onClick={() => setStatusFilter(s)} style={filterBtn(statusFilter === s)}>
              {s === 'all' ? tc('pos_factory.allStatus') : tc('pos_factory.status' + (s === 'pending' ? 'Pending' : s === 'approved' ? 'Approved' : 'Rejected'))}
            </button>
          ))}
        </div>
        <div style={{ display: 'flex', gap: 8, marginBottom: 12, flexWrap: 'wrap', alignItems: 'center' }}>
          <input value={search} onChange={e => setSearch(e.target.value)} placeholder={tc('pos_factory.searchProductPlaceholder')} style={{ ...inputStyle, flex: 1, minWidth: 160 }} />
          <select value={productFilter} onChange={e => setProductFilter(e.target.value)} style={inputStyle}>
            <option value="">{tc('pos_factory.allProducts')}</option>
            {products.map(p => <option key={p} value={p}>{p}</option>)}
          </select>
          <select value={operatorFilter} onChange={e => setOperatorFilter(e.target.value)} style={inputStyle}>
            <option value="all">{tc('pos_factory.allOperators')}</option>
            {operators.map(o => <option key={o} value={o}>{o}</option>)}
          </select>
          <input type="date" value={fromDate} onChange={e => setFromDate(e.target.value)} style={inputStyle} />
          <input type="date" value={toDate} onChange={e => setToDate(e.target.value)} style={inputStyle} />
        </div>

        {filtered.length === 0 ? (
          <EmptyState icon="🛠️" title={tc('pos_factory.noProductionRecords')} hint={tc('pos_factory.noProductionRecordsHint')} />
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 720 }}>
              <thead>
                <tr>
                  <Th label={tc('pos_factory.colDate')} col="created_at" sortCol={sortCol} sortDir={sortDir} onSort={onSort} />
                  <Th label={tc('pos_factory.colType')} col="type" sortCol={sortCol} sortDir={sortDir} onSort={onSort} />
                  <Th label={tc('pos_factory.colProduct')} col="product" sortCol={sortCol} sortDir={sortDir} onSort={onSort} />
                  <Th label={tc('pos_factory.colQty')} col="quantity" sortCol={sortCol} sortDir={sortDir} onSort={onSort} align="right" />
                  <Th label={tc('pos_factory.colUnit')} />
                  <Th label={tc('pos_factory.colOperator')} />
                  <Th label={tc('pos_factory.colStatus')} col="status" sortCol={sortCol} sortDir={sortDir} onSort={onSort} />
                  <Th label={tc('pos_factory.colNotes')} />
                </tr>
              </thead>
              <tbody>
                {filtered.map(c => {
                  const op = c.operator || staffName(c.staff_id) || '—'
                  const isOpen = expanded === c.id
                  return (
                    <Fragment key={c.id}>
                      <tr onClick={() => setExpanded(isOpen ? null : c.id)} style={{ cursor: 'pointer' }}>
                        <td style={tdStyle}>{shortDate(c.created_at)}</td>
                        <td style={tdStyle}><TypeBadge type={c.type} /></td>
                        <td style={{ ...tdStyle, fontWeight: 600 }}>{c.product || '—'}</td>
                        <td style={{ ...tdStyle, textAlign: 'right', fontWeight: 600 }}>{fmtInt(Number(c.quantity) || 0)}</td>
                        <td style={tdStyle}>{c.unit || '—'}</td>
                        <td style={tdStyle}>{op}</td>
                        <td style={tdStyle}><StatusBadge status={c.status} /></td>
                        <td style={{ ...tdStyle, maxWidth: 200, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--tx3)' }}>{c.notes || '—'}</td>
                      </tr>
                      {isOpen && (
                        <tr>
                          <td colSpan={8} style={{ padding: 14, background: 'var(--ev)', borderBottom: '1px solid var(--b)' }}>
                            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                              <div>
                                <div style={{ fontSize: 9, fontWeight: 700, color: 'var(--tx3)', marginBottom: 4 }}>{tc('pos_factory.detailsLabel')}</div>
                                <div style={{ fontSize: 11 }}>{tc('pos_factory.capturedLabel')} {fullDateTime(c.created_at)}</div>
                                <div style={{ fontSize: 11 }}>{tc('pos_factory.typeLabel')} {tc('pos_factory.type' + (c.type === 'intake' ? 'Intake' : c.type === 'output' ? 'Output' : c.type === 'wastage' ? 'Wastage' : 'Dispatch'))} · {tc('pos_factory.statusLabel')} {tc('pos_factory.status' + (c.status === 'pending' ? 'Pending' : c.status === 'approved' ? 'Approved' : 'Rejected'))}</div>
                                <div style={{ fontSize: 11 }}>{tc('pos_factory.quantityLabel')} {fmtInt(Number(c.quantity) || 0)} {c.unit || ''}</div>
                                {c.notes && <div style={{ fontSize: 11, marginTop: 6, color: 'var(--tx2)' }}>{c.notes}</div>}
                              </div>
                              <div>
                                <div style={{ fontSize: 9, fontWeight: 700, color: 'var(--tx3)', marginBottom: 4 }}>{tc('pos_factory.approvalLabel')}</div>
                                <div style={{ fontSize: 11 }}>{c.approved_by ? tc('pos_factory.approvedBy', { name: staffName(c.approved_by) || c.approved_by }) : tc('pos_factory.notYetApproved')}</div>
                                {c.photos && c.photos.length > 0 && (
                                  <div style={{ display: 'flex', gap: 6, marginTop: 8, flexWrap: 'wrap' }}>
                                    {c.photos.map((p, i) => (
                                      <img key={i} src={p} alt={tc('pos_factory.capturePhoto', { n: i + 1 })} style={{ width: 64, height: 64, objectFit: 'cover', borderRadius: 6, border: '1px solid var(--b)' }} />
                                    ))}
                                  </div>
                                )}
                              </div>
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </Section>

      {/* Yield per product */}
      <Section title={tc('pos_factory.yieldByProduct')}>
        {yields.length === 0 ? (
          <div style={{ fontSize: 11, color: 'var(--tx3)' }}>{tc('pos_factory.noYieldData')}</div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 480 }}>
              <thead><tr>
                <Th label={tc('pos_factory.colProduct')} /><Th label={tc('pos_factory.colIntake')} align="right" /><Th label={tc('pos_factory.colOutput')} align="right" /><Th label={tc('pos_factory.colYield')} align="right" />
              </tr></thead>
              <tbody>
                {yields.map(y => (
                  <tr key={y.product}>
                    <td style={{ ...tdStyle, fontWeight: 600 }}>{y.product}</td>
                    <td style={{ ...tdStyle, textAlign: 'right' }}>{fmtInt(y.intake)}</td>
                    <td style={{ ...tdStyle, textAlign: 'right' }}>{fmtInt(y.output)}</td>
                    <td style={{ ...tdStyle, textAlign: 'right', fontWeight: 700, color: y.yield >= 90 ? GREEN : y.yield >= 70 ? AMBER : RED }}>{pct(y.yield)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>

      {/* Batch tracking */}
      <Section title={tc('pos_factory.batchTrackingTitle')}>
        {batches.length === 0 ? (
          <div style={{ fontSize: 11, color: 'var(--tx3)' }}>{tc('pos_factory.noBatches')}</div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 560 }}>
              <thead><tr>
                <Th label={tc('pos_factory.colDate')} /><Th label={tc('pos_factory.colProduct')} /><Th label={tc('pos_factory.colCaptures')} align="right" /><Th label={tc('pos_factory.colIntake')} align="right" /><Th label={tc('pos_factory.colOutput')} align="right" /><Th label={tc('pos_factory.colYield')} align="right" />
              </tr></thead>
              <tbody>
                {batches.map(b => {
                  const y = b.intake > 0 ? (b.output / b.intake) * 100 : 0
                  return (
                    <tr key={`${b.date}-${b.product}`}>
                      <td style={tdStyle}>{shortDate(b.date)}</td>
                      <td style={{ ...tdStyle, fontWeight: 600 }}>{b.product}</td>
                      <td style={{ ...tdStyle, textAlign: 'right' }}>{b.count}</td>
                      <td style={{ ...tdStyle, textAlign: 'right' }}>{fmtInt(b.intake)}</td>
                      <td style={{ ...tdStyle, textAlign: 'right' }}>{fmtInt(b.output)}</td>
                      <td style={{ ...tdStyle, textAlign: 'right', color: 'var(--tx3)' }}>{b.intake > 0 ? pct(y) : '—'}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </Section>
    </div>
  )
}

// ═════════════════════════════════════════════════════════════
// QUALITY SUB-TAB
// ═════════════════════════════════════════════════════════════
function QualityView({ captures, wastages, costForCapture, totalWaste, currencySymbol, staffName, factoryType }: {
  captures: FactoryCapture[]; wastages: FactoryCapture[]; costForCapture: (c: FactoryCapture) => number
  totalWaste: number; currencySymbol: string; staffName: (id?: string | null) => string | null; factoryType?: string | null
}) {
  const { tc } = useLang()
  void totalWaste; void wastages
  const P = getCostingProfile(factoryType)
  const isBy = (n?: string | null) => isByproductName(P, n) || /cake|husk|shell|waste|fib(re|er)/i.test(n || '')
  const isRawName = (n?: string | null) => isRawIntakeName(P, n) && !isBy(n)
  const qty = (c: FactoryCapture) => Number(c.quantity) || 0
  const opOf = (c: FactoryCapture) => c.operator || staffName(c.staff_id) || '—'
  const isVoid = (c: FactoryCapture) => c.status === 'rejected' && /^voided after approval/i.test(c.rejection_reason || '')

  // ── Review quality ────────────────────────────────────────────
  // Rates are over DECIDED captures (approved + rejected). A capture still waiting for review has not passed or
  // failed anything yet, so it must not dilute the rate (the old figure divided by every capture, pending included).
  const approved = useMemo(() => captures.filter(c => c.status === 'approved'), [captures])
  const rejectedAll = useMemo(() => captures.filter(c => c.status === 'rejected'), [captures])
  const voided = useMemo(() => rejectedAll.filter(isVoid), [rejectedAll])
  const rejectedAtReview = rejectedAll.length - voided.length
  const pendingCaps = useMemo(() => captures.filter(c => c.status === 'pending'), [captures])
  const decided = approved.length + rejectedAll.length
  const rejectionRate = decided > 0 ? (rejectedAtReview / decided) * 100 : 0
  const lateRate = approved.length + voided.length > 0 ? (voided.length / (approved.length + voided.length)) * 100 : 0
  const oldPending = pendingCaps.filter(c => Date.now() - new Date(c.created_at).getTime() > 48 * 3600_000)

  // ── Process loss ──────────────────────────────────────────────
  // Only APPROVED captures count. Wastage of a by-product (cake, husk, shell) is the by-product being MADE — a
  // recovery with a sale value — not waste. Real loss is wastage of the raw material, intermediate or product.
  const wastageOk = useMemo(() => approved.filter(c => c.type === 'wastage'), [approved])
  const lossCaps = useMemo(() => wastageOk.filter(c => !isBy(c.product)), [wastageOk])
  const byproductCaps = useMemo(() => wastageOk.filter(c => isBy(c.product)), [wastageOk])
  const lossKg = lossCaps.reduce((t, c) => t + qty(c), 0)
  const byproductKg = byproductCaps.reduce((t, c) => t + qty(c), 0)
  const lossCost = lossCaps.reduce((t, c) => t + qty(c) * costForCapture(c), 0)
  const fedByProduct = useMemo(() => {
    const m = new Map<string, number>()
    for (const c of approved) if ((c.type === 'intake_feed' || c.type === 'intake') && isRawName(c.product)) m.set(canonProductKey(c.product), (m.get(canonProductKey(c.product)) || 0) + qty(c))
    return m
  }, [approved])
  const fedKg = Array.from(fedByProduct.values()).reduce((a, b) => a + b, 0)
  const lossPct = fedKg > 0 ? (lossKg / fedKg) * 100 : 0

  // Extraction yield: oil pressed ÷ the raw material that goes straight into the press (the raw product fed the
  // most — copra, not the whole nuts that were dried into it, which would count the same mass twice).
  const oilOutKg = approved.filter(c => c.type === 'output' && P.product && P.product.test(c.product || '') && !isPackagedName(P, c.product) && !isBy(c.product)).reduce((t, c) => t + qty(c), 0)
  const mainFed = Array.from(fedByProduct.entries()).sort((a, b) => b[1] - a[1])[0]
  const yieldPct = mainFed && mainFed[1] > 0 ? (oilOutKg / mainFed[1]) * 100 : 0
  const cakeMade = byproductKg
  const cakePerFed = mainFed && mainFed[1] > 0 ? (cakeMade / mainFed[1]) * 100 : 0
  // Typical extraction ranges only where they are well known; never invented for other crops.
  const YIELD_RANGE: Record<string, [number, number]> = { coconut_oil: [58, 66], sesame_oil: [40, 50] }
  const range = factoryType ? YIELD_RANGE[factoryType] : undefined
  const yieldAccent = !range || yieldPct === 0 ? ACC : yieldPct >= range[0] && yieldPct <= range[1] ? GREEN : yieldPct < range[0] ? RED : AMBER

  const lossByProduct = useMemo(() => {
    const m = new Map<string, { kg: number; cost: number }>()
    for (const c of lossCaps) { const k = displayProductName(c.product) || 'Unknown'; const e = m.get(k) || { kg: 0, cost: 0 }; e.kg += qty(c); e.cost += qty(c) * costForCapture(c); m.set(k, e) }
    return Array.from(m.entries()).map(([label, v]) => ({ label, value: v.kg, cost: v.cost })).sort((a, b) => b.value - a.value)
  }, [lossCaps, costForCapture])
  const lossByReason = useMemo(() => {
    const m = new Map<string, number>()
    for (const c of lossCaps) { const r = wasteReason(c.notes); m.set(r, (m.get(r) || 0) + qty(c)) }
    return Array.from(m.entries()).map(([label, value]) => ({ label, value })).sort((a, b) => b.value - a.value)
  }, [lossCaps])
  const byproductByProduct = useMemo(() => {
    const m = new Map<string, number>()
    for (const c of byproductCaps) { const k = displayProductName(c.product) || 'Unknown'; m.set(k, (m.get(k) || 0) + qty(c)) }
    return Array.from(m.entries()).map(([label, value]) => ({ label, value })).sort((a, b) => b.value - a.value)
  }, [byproductCaps])

  // ── Weekly trends ─────────────────────────────────────────────
  const trends = useMemo(() => {
    const m = new Map<string, { dec: number; rej: number; fed: number; loss: number }>()
    const get = (k: string) => m.get(k) || { dec: 0, rej: 0, fed: 0, loss: 0 }
    for (const c of captures) {
      if (c.status === 'pending') continue
      const k = weekKey(c.created_at); const e = get(k); e.dec += 1; if (c.status === 'rejected' && !isVoid(c)) e.rej += 1; m.set(k, e)
    }
    for (const c of approved) {
      const k = weekKey(c.created_at)
      if ((c.type === 'intake_feed' || c.type === 'intake') && isRawName(c.product)) { const e = get(k); e.fed += qty(c); m.set(k, e) }
      if (c.type === 'wastage' && !isBy(c.product)) { const e = get(k); e.loss += qty(c); m.set(k, e) }
    }
    const lab = (k: string) => k.split('-W')[1] ? `W${k.split('-W')[1]}` : k
    const sorted = Array.from(m.entries()).sort((a, b) => a[0].localeCompare(b[0]))
    return {
      rejection: sorted.map(([k, v]) => ({ label: lab(k), value: v.dec > 0 ? (v.rej / v.dec) * 100 : 0 })),
      loss: sorted.filter(([, v]) => v.fed > 0).map(([k, v]) => ({ label: lab(k), value: (v.loss / v.fed) * 100 })),
    }
  }, [captures, approved])

  // ── Operator scorecard ────────────────────────────────────────
  const operators = useMemo(() => {
    const m = new Map<string, { n: number; rej: number; voided: number; lossKg: number }>()
    for (const c of captures) {
      if (c.status === 'pending') continue
      const k = opOf(c); const e = m.get(k) || { n: 0, rej: 0, voided: 0, lossKg: 0 }
      e.n += 1
      if (isVoid(c)) e.voided += 1; else if (c.status === 'rejected') e.rej += 1
      if (c.status === 'approved' && c.type === 'wastage' && !isBy(c.product)) e.lossKg += qty(c)
      m.set(k, e)
    }
    return Array.from(m.entries()).map(([name, v]) => ({ name, ...v, rate: v.n > 0 ? ((v.rej + v.voided) / v.n) * 100 : 0 })).sort((a, b) => b.rate - a.rate || b.n - a.n)
  }, [captures, staffName])

  // ── Data-quality flags ────────────────────────────────────────
  const flags = useMemo(() => {
    const out: { key: string; title: string; detail: string; rows: string[] }[] = []
    // Dispatches of something that is not a packed unit or a by-product (copra, raw material): an oil factory ships
    // jerrycans, so these are almost certainly a wrong product picked — and they are counted as sales at that price.
    const badDispatch = approved.filter(c => c.type === 'dispatch' && !PACKAGED_NAME.test(c.product || '') && !isBy(c.product))
    if (P.kind === 'oil' && badDispatch.length) out.push({ key: 'baddisp', title: `${badDispatch.length} dispatch${badDispatch.length === 1 ? '' : 'es'} of loose material, not jerrycans`, detail: 'An oil factory dispatches packed jerrycans. These look like the wrong product was picked — they remove stock and are counted as sales. Void them and log the real jerrycans.', rows: badDispatch.slice(0, 5).map(c => `${shortDate(c.created_at)} · ${c.product || '—'} · ${fmtInt(qty(c))} @ ${fmtInt(Number(c.dispatch_price) || 0)}`) })
    // Duplicates: same type, product, quantity and operator within 10 minutes (a double tap or a re-entry).
    const sorted = [...captures].filter(c => c.status !== 'rejected').sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime())
    const dups: string[] = []
    for (let i = 1; i < sorted.length; i++) {
      for (let j = i - 1; j >= 0 && j >= i - 6; j--) {
        const a = sorted[j], b = sorted[i]
        if (new Date(b.created_at).getTime() - new Date(a.created_at).getTime() > 10 * 60_000) break
        if (a.type === b.type && (a.product || '') === (b.product || '') && qty(a) === qty(b) && qty(a) > 0 && opOf(a) === opOf(b)) { dups.push(`${shortDate(b.created_at)} · ${b.product || '—'} · ${fmtInt(qty(b))} · ${opOf(b)} (logged twice within 10 min)`); break }
      }
    }
    if (dups.length) out.push({ key: 'dup', title: `${dups.length} possible duplicate${dups.length === 1 ? '' : 's'}`, detail: 'Same type, product, quantity and person within 10 minutes. Void the extra one if it was entered twice.', rows: dups.slice(0, 5) })
    // Outliers: a quantity far above the usual for that type and product.
    const groups = new Map<string, FactoryCapture[]>()
    for (const c of approved) { if (qty(c) <= 0) continue; const k = `${c.type}|${canonProductKey(c.product)}`; const g = groups.get(k) || []; g.push(c); groups.set(k, g) }
    const outl: string[] = []
    groups.forEach(g => {
      if (g.length < 6) return
      const v = g.map(qty).sort((x, y) => x - y); const med = v[Math.floor(v.length / 2)]
      for (const c of g) if (med > 0 && qty(c) > med * 4) outl.push(`${shortDate(c.created_at)} · ${c.product || '—'} (${c.type.replace('_', ' ')}) · ${fmtInt(qty(c))} vs usual ≈ ${fmtInt(med)}`)
    })
    if (outl.length) out.push({ key: 'out', title: `${outl.length} unusually large entr${outl.length === 1 ? 'y' : 'ies'}`, detail: 'More than 4× the usual quantity for that product and step — a typo (an extra zero) is the usual cause.', rows: outl.slice(0, 5) })
    // Deliveries approved without a price: stock value and cost per unit cannot be exact.
    const unpriced = approved.filter(c => c.type === 'intake_arrival' && !((c as any).param_label === 'intake_price_per_kg' && Number((c as any).param_value) > 0))
    if (unpriced.length) out.push({ key: 'price', title: `${unpriced.length} deliver${unpriced.length === 1 ? 'y' : 'ies'} with no cost per kg`, detail: 'Stock value and cost per unit use an estimate for these. Enter the real cost when approving.', rows: unpriced.slice(0, 5).map(c => `${shortDate(c.created_at)} · ${c.product || '—'} · ${fmtInt(qty(c))} kg`) })
    if (oldPending.length) out.push({ key: 'pend', title: `${oldPending.length} capture${oldPending.length === 1 ? '' : 's'} waiting over 48 hours`, detail: 'Unreviewed captures are not in stock or cost figures yet.', rows: oldPending.slice(0, 5).map(c => `${shortDate(c.created_at)} · ${c.product || '—'} · ${c.type.replace('_', ' ')} · ${opOf(c)}`) })
    return out
  }, [captures, approved, oldPending])

  const rejected = rejectedAll

  return (
    <div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 12, marginBottom: 12 }}>
        <KpiCard label={tc('pos_factory.rejectionRateLabel')} value={pct(rejectionRate)} accent={rejectionRate > 5 ? RED : GREEN}
          sub={`${rejectedAtReview} rejected of ${decided} reviewed`}
          breakdown={[
            { label: 'Approved', value: fmtInt(approved.length) },
            { label: 'Rejected at review', value: fmtInt(rejectedAtReview) },
            { label: 'Voided after approval', value: fmtInt(voided.length) },
            { label: 'Still waiting for review (not counted)', value: fmtInt(pendingCaps.length) },
            { label: 'Rejection rate = rejected ÷ reviewed', value: pct(rejectionRate), strong: true },
          ]} />
        <KpiCard label="Late corrections" value={pct(lateRate)} accent={voided.length === 0 ? GREEN : lateRate > 3 ? RED : AMBER}
          sub={`${voided.length} voided after approval`}
          breakdownNote="Captures approved and later taken back out (wrong quantity, product or a duplicate). A high rate means errors are slipping past review."
          breakdown={voided.slice(0, 8).map(c => ({ label: `${shortDate(c.created_at)} · ${c.product || '—'} · ${fmtInt(qty(c))}`, value: (c.rejection_reason || '').replace(/^voided after approval:\s*/i, '').slice(0, 30) || '—' }))} />
        <KpiCard label="Process loss" value={`${fmtInt(lossKg)} kg`} accent={lossPct > 10 ? RED : lossPct > 3 ? AMBER : GREEN}
          sub={fedKg > 0 ? `${pct(lossPct)} of ${fmtInt(fedKg)} kg fed to the machine` : 'wastage of material, not by-product'}
          breakdown={lossByProduct.map(r => ({ label: r.label, value: `${fmtInt(r.value)} kg` }))}
          breakdownNote="Only real loss: wastage of raw material, intermediates or product. By-product made in pressing (cake, husk, shell) is not loss and is shown separately." />
        <KpiCard label={tc('pos_factory.costOfWasteLabel')} value={fmt(currencySymbol, lossCost)} accent={RED}
          sub="loss kg × cost per kg"
          breakdown={lossByProduct.map(r => ({ label: `${r.label} — ${fmtInt(r.value)} kg`, value: fmt(currencySymbol, r.cost) }))}
          breakdownNote="Each lost kg is valued at that material's own purchase price (the approver's cost per kg on the delivery)." />
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 12, marginBottom: 20 }}>
        <KpiCard label="Extraction yield" value={oilOutKg > 0 && mainFed ? pct(yieldPct) : '—'} accent={yieldAccent}
          sub={mainFed ? `oil out ÷ ${mainFed[0]} fed${range ? ` · typical ${range[0]}–${range[1]}%` : ''}` : 'needs oil output and material fed'}
          breakdown={mainFed ? [
            { label: `Oil pressed (kg)`, value: fmtInt(oilOutKg) },
            { label: `${mainFed[0]} fed (kg)`, value: fmtInt(mainFed[1]) },
            { label: 'Yield', value: pct(yieldPct), strong: true },
          ] : undefined}
          breakdownNote={range && yieldPct > 0 && yieldPct < range[0] ? 'Below the usual range: check press settings, material moisture and unrecorded losses.' : undefined} />
        <KpiCard label="By-product recovered" value={`${fmtInt(cakeMade)} kg`} accent={ACC}
          sub={mainFed && cakePerFed > 0 ? `${pct(cakePerFed)} of material fed` : 'cake / husk / shell made'}
          breakdown={byproductByProduct.map(r => ({ label: r.label, value: `${fmtInt(r.value)} kg` }))}
          breakdownNote="Logged as wastage but it is a saleable by-product, so it is not counted as waste." />
        <KpiCard label="Reviewed captures" value={fmtInt(decided)} accent="#a855f7" sub={`${fmtInt(captures.length)} logged in total`} />
        <KpiCard label="Data flags" value={fmtInt(flags.length)} accent={flags.length > 0 ? AMBER : GREEN} sub={flags.length > 0 ? 'see Data quality below' : 'nothing suspicious found'} />
      </div>

      <Section title="Loss by product (kg)">
        {lossByProduct.length === 0 ? <div style={{ fontSize: 11, color: 'var(--tx3)' }}>{tc('pos_factory.noWastageRecorded')}</div> : <HBarChart data={lossByProduct} color={RED} currencySymbol={currencySymbol} />}
      </Section>

      <Section title="By-product recovered (kg)">
        {byproductByProduct.length === 0 ? <div style={{ fontSize: 11, color: 'var(--tx3)' }}>None logged yet.</div> : <HBarChart data={byproductByProduct} color={GREEN} currencySymbol={currencySymbol} />}
      </Section>

      <Section title="Loss by reason (kg)">
        {lossByReason.length === 0 ? <div style={{ fontSize: 11, color: 'var(--tx3)' }}>{tc('pos_factory.noWastageRecorded')}</div> : <HBarChart data={lossByReason} color={AMBER} currencySymbol={currencySymbol} />}
        {lossByReason.length === 1 && (lossByReason[0].label === 'Other' || lossByReason[0].label === 'Uncategorised') && (
          <div style={{ fontSize: 10, color: 'var(--tx3)', marginTop: 6 }}>Every loss is filed under one reason. Ask operators to pick or write the cause when logging wastage so it can be tackled.</div>
        )}
      </Section>

      <Section title={tc('pos_factory.rejectionRateTrend')}>
        {trends.rejection.length === 0 ? (
          <div style={{ fontSize: 11, color: 'var(--tx3)' }}>{tc('pos_factory.notEnoughTrendData')}</div>
        ) : (
          <LineChart points={trends.rejection} color={RED} yLabel={tc('pos_factory.pctRejectedPerWeek')} formatY={(n) => pct(n)} />
        )}
      </Section>

      <Section title="Process loss trend (% of material fed, weekly)">
        {trends.loss.length < 2 ? (
          <div style={{ fontSize: 11, color: 'var(--tx3)' }}>{tc('pos_factory.notEnoughTrendData')}</div>
        ) : (
          <LineChart points={trends.loss} color={AMBER} yLabel="% lost per week" formatY={(n) => pct(n)} />
        )}
      </Section>

      <Section title="Operator scorecard">
        {operators.length === 0 ? <div style={{ fontSize: 11, color: 'var(--tx3)' }}>No reviewed captures yet.</div> : (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 520 }}>
              <thead><tr><Th label="Operator" /><Th label="Reviewed" align="right" /><Th label="Rejected" align="right" /><Th label="Voided" align="right" /><Th label="Error rate" align="right" /><Th label="Loss logged (kg)" align="right" /></tr></thead>
              <tbody>
                {operators.map(o => (
                  <tr key={o.name}>
                    <td style={{ ...tdStyle, fontWeight: 600 }}>{o.name}</td>
                    <td style={{ ...tdStyle, textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{fmtInt(o.n)}</td>
                    <td style={{ ...tdStyle, textAlign: 'right' }}>{fmtInt(o.rej)}</td>
                    <td style={{ ...tdStyle, textAlign: 'right' }}>{fmtInt(o.voided)}</td>
                    <td style={{ ...tdStyle, textAlign: 'right', color: o.n >= 5 && o.rate > 10 ? RED : 'var(--tx)', fontWeight: o.n >= 5 && o.rate > 10 ? 700 : 400 }}>{pct(o.rate)}</td>
                    <td style={{ ...tdStyle, textAlign: 'right' }}>{fmtInt(o.lossKg)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>

      <Section title="Data quality">
        {flags.length === 0 ? (
          <EmptyState icon="✅" title="No suspicious entries" hint="No duplicates, outliers, unpriced deliveries or stale reviews found." />
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {flags.map(f => (
              <div key={f.key} style={{ padding: '10px 12px', borderRadius: 8, background: 'rgba(202,138,4,.08)', border: `1px solid ${AMBER}44` }}>
                <div style={{ fontSize: 12, fontWeight: 700 }}>⚠ {f.title}</div>
                <div style={{ fontSize: 11, color: 'var(--tx2)', margin: '2px 0 6px' }}>{f.detail}</div>
                {f.rows.map((r, i) => <div key={i} style={{ fontSize: 11, color: 'var(--tx3)' }}>{r}</div>)}
              </div>
            ))}
          </div>
        )}
      </Section>

      <Section title={tc('pos_factory.nonConformanceLog')}>
        {rejected.length === 0 ? (
          <EmptyState icon="✅" title={tc('pos_factory.noRejectionsTitle')} hint={tc('pos_factory.noRejectionsHint')} />
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 640 }}>
              <thead><tr>
                <Th label={tc('pos_factory.colDate')} /><Th label={tc('pos_factory.colType')} /><Th label={tc('pos_factory.colProduct')} /><Th label={tc('pos_factory.colQty')} align="right" /><Th label={tc('pos_factory.colReason')} /><Th label={tc('pos_factory.colCorrectiveAction')} />
              </tr></thead>
              <tbody>
                {rejected.map(c => (
                  <tr key={c.id}>
                    <td style={tdStyle}>{shortDate(c.created_at)}</td>
                    <td style={tdStyle}><TypeBadge type={c.type} /></td>
                    <td style={{ ...tdStyle, fontWeight: 600 }}>{c.product || '—'}</td>
                    <td style={{ ...tdStyle, textAlign: 'right' }}>{fmtInt(Number(c.quantity) || 0)}</td>
                    <td style={{ ...tdStyle, color: 'var(--tx2)' }}>{c.rejection_reason || c.notes || wasteReason(c.notes)}</td>
                    <td style={{ ...tdStyle, color: 'var(--tx3)' }}>{c.approved_by ? tc('pos_factory.reviewedBy', { name: staffName(c.approved_by) || c.approved_by }) : tc('pos_factory.pendingReview')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>
    </div>
  )
}

// ═════════════════════════════════════════════════════════════
// INVENTORY SUB-TAB
// ═════════════════════════════════════════════════════════════
function InventoryView({ inv, intakes, currencySymbol, outputs, dispatches, selectedLocation, factoryType }: {
  inv: InventoryItem[]; intakes: FactoryCapture[]; currencySymbol: string; outputs?: FactoryCapture[]; dispatches?: FactoryCapture[]; selectedLocation?: string; factoryType?: string | null
}) {
  const { tc } = useLang()
  const [sortCol, setSortCol] = useState('name')
  const [sortDir, setSortDir] = useState<SortDir>('asc')
  const [sesameData, setSesameData] = useState<any>(null)

  const [openRow, setOpenRow] = useState<string | null>(null)
  const [countInput, setCountInput] = useState('')
  const [saving, setSaving] = useState(false)
  const [countMsg, setCountMsg] = useState<{ ok: boolean; text: string } | null>(null)

  // Fetch factory stock (single shared calculation, see lib/factory-stock)
  const locQs = selectedLocation && selectedLocation !== 'all' ? `?location_id=${encodeURIComponent(selectedLocation)}` : ''
  const loadStock = useCallback(() => {
    return fetch(`/api/pos/factory/sesame-production${locQs}`)
      .then(r => {
        if (!r.ok) throw new Error(`API error: ${r.status}`)
        return r.json()
      })
      .then(data => {
        if (data && typeof data === 'object') setSesameData(data)
        else console.warn('Sesame data is invalid:', data)
      })
      .catch(err => console.error('Sesame data fetch failed:', err))
  }, [locQs])
  useEffect(() => { loadStock() }, [loadStock])

  const saveCount = async (kind: StockKind, qty: number, beforeLastDelivery = false) => {
    setSaving(true); setCountMsg(null)
    try {
      const res = await fetch(`/api/pos/factory/stock-count${locQs}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind, counted_qty: qty, before_last_delivery: beforeLastDelivery }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error || (res.status === 401 ? 'Only a manager or owner can record a stock count' : 'Could not save the count'))
      setCountMsg({ ok: true, text: 'Saved — stock updated.' })
      await loadStock()
    } catch (e: any) {
      setCountMsg({ ok: false, text: e.message || 'Could not save the count' })
    } finally { setSaving(false) }
  }
  // A physical count for a coconut / generic product: re-anchors that product's balance.
  const saveGenericCount = async (productName: string, qty: number) => {
    setSaving(true); setCountMsg(null)
    try {
      const res = await fetch(`/api/pos/factory/stock-count${locQs}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ product_name: productName, counted_qty: qty }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error || (res.status === 401 ? 'Only a manager or owner can record a stock count' : 'Could not save the count'))
      setCountMsg({ ok: true, text: 'Saved — stock updated.' })
      await loadStock()
    } catch (e: any) {
      setCountMsg({ ok: false, text: e.message || 'Could not save the count' })
    } finally { setSaving(false) }
  }
  const onSort = (c: string) => {
    if (sortCol === c) setSortDir(d => d === 'asc' ? 'desc' : 'asc')
    else { setSortCol(c); setSortDir('asc') }
  }

  // Factory stock on hand. All three figures come from the shared
  // lib/factory-stock calculation (via the sesame-production endpoint), the
  // same one the pos-askbiz dashboards and synced inventory rows use — so
  // every screen agrees. Seed = arrivals − feed − seed wastage; cans =
  // packaging + output − dispatched; waste = produced − dispatched − fed back.
  const factoryInventory = useMemo(() => {
    const items: (InventoryItem & { usagePerDay?: number; kind?: StockKind; generic?: any })[] = []
    if (!sesameData || typeof sesameData.remainingArrival !== 'number') return items
    const d = sesameData
    // Which kind of factory this is: its saved type, else what the cost calculation inferred from what it logged.
    const effType = (factoryType && factoryType !== 'other' ? factoryType : d.cycleCost?.factoryType) || null
    // The account's own type is only a default: an owner whose profile says sesame (the only oil on the old
    // sign-up list) but who runs a coconut factory must not see sesame rows. Sesame rows show when this factory
    // really has sesame activity, or when a specific factory is selected whose type is sesame.
    const hasSesameActivity = d.totalArrival > 0 || d.totalFeedUsed > 0 || d.jerrycansProduced > 0 || d.jerrycansDispatched > 0 || d.wasteInStock > 0
    const isSesame = hasSesameActivity || (effType === 'sesame_oil' && !!selectedLocation && selectedLocation !== 'all')
    if (!isSesame) {
      // Any other factory (coconut, groundnut, water, …): its own products, costed from its own production
      // over its cost cycle — never the sesame rows, never a fixed price.
      const cc = d.cycleCost
      for (const r of (Array.isArray(d.genericStock) ? d.genericStock : [])) {
        if (r.role === 'bulk') continue // pressed oil before packing: counted once it is packed into jerrycans
        // Each raw material at ITS OWN price (a kg of whole coconut is not a kg of copra), then a known guess, then the average.
        const rawCost = cc?.rawPrices?.[r.key || canonProductKey(r.name)] || guessRawPricePerKg(r.name, currencySymbol) || cc?.rawCostPerKg || 0
        const cost = r.role === 'finished' ? (cc?.perProduct?.[(r.name || '').toLowerCase()] || cc?.unitCost || 0) : r.role === 'raw' ? rawCost : r.role === 'byproduct' ? (cc?.wasteCostPerKg || 0) : 0
        items.push({
          generic: r,
          name: r.name, category: r.role === 'raw' ? 'raw' : r.role === 'finished' ? 'finished' : r.role === 'byproduct' ? 'byproduct' : '',
          quantity: r.onHand, unit: r.role === 'finished' ? 'item' : (r.unit || 'kg'), cost,
        })
      }
      return items
    }
    items.push({
      kind: 'seed', name: 'Sesame seed', category: 'raw', quantity: d.remainingArrival, unit: 'kg',
      cost: d.costPerKg || 0, usagePerDay: (d.seedFedLast30 || 0) / 30,
    })
    items.push({
      kind: 'cans', name: 'Sesame oil - Jerrycan Matungi (20L)', category: 'finished', quantity: d.jerrycansInStock || 0, unit: 'item',
      cost: d.jerrycanCost || 0, usagePerDay: (d.jerrycansDispatchedLast30 || 0) / 30,
    })
    items.push({
      kind: 'waste', name: 'Sesame waste', category: 'byproduct', quantity: d.wasteInStock || 0, unit: 'kg',
      cost: d.wasteCostPerKg || 0, usagePerDay: (d.wasteDispatchedLast30 || 0) / 30,
    })
    return items
  }, [sesameData, factoryType, currencySymbol])

  const rows = useMemo(() => {
    // Rows synced from dispatches (source_type 'factory_dispatch') hold
    // dispatched totals, not stock on hand — the computed rows above replace
    // them. Everything else in the catalogue is shown as stored.
    const allItems: (InventoryItem & { usagePerDay?: number; kind?: StockKind; generic?: any })[] = [
      ...factoryInventory,
      ...inv.filter(i => i.source_type !== 'factory_dispatch' && !factoryInventory.some(f => canonProductKey(f.name) === canonProductKey(i.name))),
    ]
    const mapped = allItems.map(it => {
      const qty = getQty(it)
      const cost = getCost(it)
      const reorder = getReorder(it)
      const usage = it.usagePerDay || 0
      const daysOfStock = usage > 0 ? qty / usage : Infinity
      return {
        name: it.name || 'Unnamed',
        category: isRaw(it) ? 'Raw' : isFinished(it) ? 'Finished' : (it.category || '—'),
        kind: it.kind, generic: (it as any).generic, sell: getSell(it), qty, unit: it.unit || '—', cost, reorder, daysOfStock,
        value: qty * cost,
        low: reorder > 0 && qty <= reorder,
      }
    })
    return [...mapped].sort((a, b) => {
      let av: any = (a as any)[sortCol], bv: any = (b as any)[sortCol]
      if (sortCol === 'daysOfStock') { av = isFinite(a.daysOfStock) ? a.daysOfStock : 1e9; bv = isFinite(b.daysOfStock) ? b.daysOfStock : 1e9 }
      if (typeof av === 'string') av = av.toLowerCase()
      if (typeof bv === 'string') bv = bv.toLowerCase()
      if (av < bv) return sortDir === 'asc' ? -1 : 1
      if (av > bv) return sortDir === 'asc' ? 1 : -1
      return 0
    })
  }, [inv, factoryInventory, sortCol, sortDir])

  const stockValue = useMemo(() => rows.reduce((s, r) => s + r.value, 0), [rows])
  const lowStock = useMemo(() => rows.filter(r => r.low), [rows])
  const rawValue = rows.filter(r => r.category === 'Raw').reduce((s, r) => s + r.value, 0)
  const finishedValue = rows.filter(r => r.category === 'Finished').reduce((s, r) => s + r.value, 0)

  return (
    <div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 12, marginBottom: 20 }}>
        <KpiCard label={tc('pos_factory.stockValueLabel')} value={fmt(currencySymbol, stockValue)} sub={tc('pos_factory.itemsCount', { n: rows.length })} accent={ACC}
          breakdown={[
            ...rows.map(r => ({ label: `${r.name} — ${fmtInt(r.qty)} ${r.unit} × ${fmt(currencySymbol, r.cost)}`, value: fmt(currencySymbol, r.value) })),
            { label: 'Total stock value', value: fmt(currencySymbol, stockValue), strong: true },
          ]}
          breakdownNote="Quantity on hand × cost per unit, for every item in the table below. Tap a row in the table to see how its quantity is worked out." />
        <KpiCard label={tc('pos_factory.rawMaterialsValueLabel')} value={fmt(currencySymbol, rawValue)} sub={tc('pos_factory.rawInventory')} accent="#3b82f6"
          breakdown={[
            ...rows.filter(r => r.category === 'Raw').map(r => ({ label: `${r.name} — ${fmtInt(r.qty)} ${r.unit} × ${fmt(currencySymbol, r.cost)}`, value: fmt(currencySymbol, r.value) })),
            { label: 'Total raw materials', value: fmt(currencySymbol, rawValue), strong: true },
          ]}
          breakdownNote="Seed on hand valued at the quantity-weighted average price paid on deliveries." />
        <KpiCard label={tc('pos_factory.finishedGoodsValueLabel')} value={fmt(currencySymbol, finishedValue)} sub={tc('pos_factory.finishedInventory')} accent={GREEN}
          breakdown={[
            ...rows.filter(r => r.category === 'Finished').map(r => ({ label: `${r.name} — ${fmtInt(r.qty)} ${r.unit} × ${fmt(currencySymbol, r.cost)}`, value: fmt(currencySymbol, r.value) })),
            { label: 'Total finished goods', value: fmt(currencySymbol, finishedValue), strong: true },
          ]}
          breakdownNote="Jerrycans packaged and not yet dispatched, valued at production cost. Sesame waste is a by-product and is counted in total stock value only." />
        <KpiCard label={tc('pos_factory.lowStockItemsLabel')} value={fmtInt(lowStock.length)} sub={tc('pos_factory.atBelowReorderPoint')} accent={lowStock.length > 0 ? RED : GREEN}
          breakdown={lowStock.length > 0
            ? lowStock.map(r => ({ label: `${r.name} — ${fmtInt(r.qty)} ${r.unit} (reorder at ${fmtInt(r.reorder)})`, value: 'Low' }))
            : [{ label: 'Items at or below their reorder point', value: '0', strong: true }]}
          breakdownNote={rows.some(r => r.reorder > 0) ? undefined : 'No reorder points are set on these items, so nothing can be flagged as low yet.'} />
      </div>

      {lowStock.length > 0 && (
        <Section title={tc('pos_factory.reorderSuggestions')}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {lowStock.map(r => (
              <div key={r.name} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 12px', borderRadius: 8, background: 'rgba(220,38,38,.06)', border: `1px solid ${RED}33` }}>
                <span style={{ fontSize: 14 }}>⚠️</span>
                <div style={{ flex: 1, fontSize: 11, fontWeight: 600 }}>{r.name}</div>
                <div style={{ fontSize: 10, color: 'var(--tx3)' }}>{tc('pos_factory.reorderHint', { qty: fmtInt(r.qty), unit: r.unit, reorder: fmtInt(r.reorder) })}</div>
              </div>
            ))}
          </div>
        </Section>
      )}

      <Section title={tc('pos_factory.inventoryTitle')}>
        {rows.length === 0 ? (
          <EmptyState icon="📦" title={tc('pos_factory.noInventoryTitle')} hint={tc('pos_factory.noInventoryHint')} />
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 760 }}>
              <thead><tr>
                <Th label={tc('pos_factory.colName')} col="name" sortCol={sortCol} sortDir={sortDir} onSort={onSort} />
                <Th label={tc('pos_factory.colCategory')} col="category" sortCol={sortCol} sortDir={sortDir} onSort={onSort} />
                <Th label={tc('pos_factory.colStock')} col="qty" sortCol={sortCol} sortDir={sortDir} onSort={onSort} align="right" />
                <Th label={tc('pos_factory.colUnit')} />
                <Th label={tc('pos_factory.colCost')} col="cost" sortCol={sortCol} sortDir={sortDir} onSort={onSort} align="right" />
                <Th label={tc('pos_factory.colValue')} col="value" sortCol={sortCol} sortDir={sortDir} onSort={onSort} align="right" />
                <Th label={tc('pos_factory.colReorder')} col="reorder" sortCol={sortCol} sortDir={sortDir} onSort={onSort} align="right" />
                <Th label={tc('pos_factory.colDaysOfStock')} col="daysOfStock" sortCol={sortCol} sortDir={sortDir} onSort={onSort} align="right" />
              </tr></thead>
              <tbody>
                {rows.map(r => {
                  const isOpen = openRow === r.name
                  return (
                    <Fragment key={r.name}>
                      <tr onClick={() => { setOpenRow(isOpen ? null : r.name); setCountMsg(null); setCountInput(r.kind || r.generic ? String(Math.round(r.qty * 10) / 10) : '') }}
                          style={{ background: r.low ? 'rgba(220,38,38,.05)' : isOpen ? ACC_BG : 'transparent', cursor: 'pointer' }}>
                        <td style={{ ...tdStyle, fontWeight: 600 }}>
                          <span style={{ display: 'inline-block', width: 12, color: 'var(--tx3)' }}>{isOpen ? '▾' : '▸'}</span>
                          {r.low && <span style={{ color: RED, marginRight: 4 }}>●</span>}{r.name}
                        </td>
                        <td style={tdStyle}>{r.category}</td>
                        <td style={{ ...tdStyle, textAlign: 'right' }}>{fmtInt(r.qty)}</td>
                        <td style={tdStyle}>{r.unit}</td>
                        <td style={{ ...tdStyle, textAlign: 'right' }}>{fmt(currencySymbol, r.cost)}</td>
                        <td style={{ ...tdStyle, textAlign: 'right', fontWeight: 600 }}>{fmt(currencySymbol, r.value)}</td>
                        <td style={{ ...tdStyle, textAlign: 'right', color: 'var(--tx3)' }}>{r.reorder > 0 ? fmtInt(r.reorder) : '—'}</td>
                        <td style={{ ...tdStyle, textAlign: 'right', color: isFinite(r.daysOfStock) ? (r.daysOfStock < 7 ? RED : 'var(--tx2)') : 'var(--tx3)' }}>
                          {isFinite(r.daysOfStock) ? `${Math.round(r.daysOfStock)}d` : '—'}
                        </td>
                      </tr>
                      {/* Where an intermediate's stock came from: bought in (intake arrival) vs made in-house (output).
                          Memo lines only — the balance above is the one number counted in totals. */}
                      {r.generic && r.generic.parts?.received > 0 && r.generic.parts?.produced > 0 && !isOpen && (
                        [['↳ Bought in (intake arrival)', r.generic.parts.received], ['↳ Made in-house (output)', r.generic.parts.produced]].map(([label, q]) => (
                          <tr key={`${r.name}-${label}`} style={{ background: 'transparent' }}>
                            <td style={{ ...tdStyle, paddingLeft: 30, color: 'var(--tx3)', fontSize: 11 }}>{label}</td>
                            <td style={{ ...tdStyle, color: 'var(--tx3)', fontSize: 11 }}>received / made</td>
                            <td style={{ ...tdStyle, textAlign: 'right', color: 'var(--tx3)', fontSize: 11, fontVariantNumeric: 'tabular-nums' }}>{fmtInt(Number(q))}</td>
                            <td style={{ ...tdStyle, color: 'var(--tx3)', fontSize: 11 }}>{r.unit}</td>
                            <td colSpan={4} style={{ ...tdStyle, color: 'var(--tx3)', fontSize: 10 }}>not added again — included in the balance above</td>
                          </tr>
                        ))
                      )}
                      {isOpen && (
                        <tr>
                          <td colSpan={8} style={{ ...tdStyle, background: ACC_BG, padding: 14 }}>
                            <StockDetail row={r} stock={sesameData?.stock} currencySymbol={currencySymbol}
                              countInput={countInput} setCountInput={setCountInput} saving={saving} countMsg={countMsg} onSave={saveCount} onSaveGeneric={saveGenericCount}
                              finishedBreakdown={r.category === 'Finished' ? sesameData?.cycleCost : null} />
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </Section>
    </div>
  )
}

// ── Expanded detail for an inventory row ─────────────────────
const fmtWhen = (iso: string) =>
  new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: getFactoryTz() })
const fmtQty = (v: number) => v.toLocaleString(undefined, { maximumFractionDigits: 1 })

const KIND_TEXT: Record<StockKind, { in: string; out: string; unit: string }> = {
  seed: { in: 'Deliveries received', out: 'Fed to machine + seed wastage', unit: 'kg' },
  cans: { in: 'Packaged / produced', out: 'Dispatched', unit: 'cans' },
  waste: { in: 'Logged as wastage', out: 'Dispatched + fed back', unit: 'kg' },
}

function StockDetail({ row, stock, currencySymbol, countInput, setCountInput, saving, countMsg, onSave, onSaveGeneric, finishedBreakdown }: {
  onSaveGeneric?: (productName: string, qty: number) => void
  finishedBreakdown?: any
  row: { name: string; category?: string; kind?: StockKind; generic?: any; qty: number; unit: string; cost: number; value: number; sell: number; reorder: number }
  stock: any; currencySymbol: string
  countInput: string; setCountInput: (v: string) => void; saving: boolean
  countMsg: { ok: boolean; text: string } | null
  onSave: (kind: StockKind, qty: number, beforeLastDelivery?: boolean) => void
}) {
  const kind = row.kind
  const line = (label: string, value: string, strong = false, color?: string) => (
    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 16, padding: '3px 0', fontSize: 12, fontWeight: strong ? 700 : 400, color }}>
      <span>{label}</span><span>{value}</span>
    </div>
  )

  // Coconut / other factories: the same ledger idea per product — what came in, what went out, what is left.
  if (!kind && row.generic) {
    const g = row.generic
    const p = g.parts || {}
    const submitG = () => {
      const q = Number(countInput)
      if (countInput.trim() === '' || !Number.isFinite(q) || q < 0 || !onSaveGeneric) return
      onSaveGeneric(g.name, q)
    }
    return (
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 20 }}>
        <div>
          <div style={{ fontSize: 11, fontWeight: 700, textTransform: 'uppercase', color: 'var(--tx3)', marginBottom: 6 }}>How this is worked out</div>
          {g.counted && line(`Counted ${fmtWhen(g.counted.at)}`, `${fmtQty(g.counted.qty)} ${row.unit}`)}
          {p.received > 0 && line(`+ Deliveries received${g.counted ? ' since' : ''}`, fmtQty(p.received))}
          {p.produced > 0 && line(`+ Made / packed in the factory${g.counted ? ' since' : ''}`, fmtQty(p.produced))}
          {p.byproductMade > 0 && line(`+ By-product made${g.counted ? ' since' : ''}`, fmtQty(p.byproductMade))}
          {p.fed > 0 && line(`− Fed to the machine${g.counted ? ' since' : ''}`, fmtQty(p.fed))}
          {0 < p.dried && line(`− Dried into copra${g.counted ? ' since' : ''} (${fmtQty(p.dried / (g.nutsPerKgCopra || 1))} kg copra × ${g.nutsPerKgCopra})`, fmtQty(p.dried))}
          {p.wasted > 0 && line(`− Lost / wasted${g.counted ? ' since' : ''}`, fmtQty(p.wasted))}
          {p.dispatched > 0 && line(`− Dispatched${g.counted ? ' since' : ''}`, fmtQty(p.dispatched))}
          <div style={{ borderTop: '1px solid var(--b)', marginTop: 4 }} />
          {line('On hand', `${fmtQty(row.qty)} ${row.unit}`, true)}
          {line(`Value (${fmt(currencySymbol, row.cost)} each)`, fmt(currencySymbol, row.value))}
          {g.nutsPerKgCopra ? (
            <div style={{ marginTop: 8, fontSize: 11, color: 'var(--tx2)' }}>
              About <strong>{g.nutsPerKgCopra}</strong> nuts make 1 kg of copra — worked out from your counts and the copra you dried, and refined at every count. Each kg of your own copra now takes that many nuts off this stock.
            </div>
          ) : g.counted === null && /coconut/i.test(row.name) && !/copra/i.test(row.name) ? (
            <div style={{ marginTop: 8, fontSize: 11, color: 'var(--tx3)' }}>Count the nuts in store once (box on the right) and the app works out how many nuts a kg of copra takes.</div>
          ) : null}
          {g.shortfall > 0 && (
            <div style={{ marginTop: 8, padding: 8, borderRadius: 8, background: 'rgba(202,138,4,.12)', border: `1px solid ${AMBER}44`, fontSize: 11 }}>
              ⚠ {fmtQty(g.shortfall)} {row.unit} more went out than was logged coming in — a delivery or production entry is missing. Record a physical count to correct the balance.
            </div>
          )}
          {row.category === 'Finished' && finishedBreakdown && finishedBreakdown.unitsProduced > 0 && (
            <div style={{ marginTop: 10, fontSize: 11, color: 'var(--tx2)' }}>
              <div style={{ fontWeight: 700, marginBottom: 2 }}>Cost to produce one (last {finishedBreakdown.chargedDays || finishedBreakdown.cycleDays} days)</div>
              {line('Raw material fed', fmt(currencySymbol, finishedBreakdown.material))}
              {finishedBreakdown.cakeCredit > 0 && line('− By-product (cake) credit', fmt(currencySymbol, finishedBreakdown.cakeCredit))}
              {line('+ Labour', fmt(currencySymbol, finishedBreakdown.labour))}
              {line('+ Electricity', fmt(currencySymbol, finishedBreakdown.electricity))}
              {line('+ Overhead', fmt(currencySymbol, finishedBreakdown.overhead))}
              {line(`÷ ${fmtQty(finishedBreakdown.unitsProduced)} made`, fmt(currencySymbol, finishedBreakdown.unitCost) + ' each', true)}
            </div>
          )}
        </div>
        <div>
          <div style={{ fontSize: 11, fontWeight: 700, textTransform: 'uppercase', color: 'var(--tx3)', marginBottom: 6 }}>Physical count</div>
          <div style={{ fontSize: 11, color: 'var(--tx3)', marginBottom: 6 }}>Count what is really there and the balance restarts from it; later entries add to it.</div>
          <div style={{ display: 'flex', gap: 8 }}>
            <input type="number" min="0" value={countInput} onChange={e => setCountInput(e.target.value)} onClick={e => e.stopPropagation()}
              style={{ width: 120, minHeight: 40, padding: '7px 10px', borderRadius: 8, border: '1px solid var(--b)', background: 'var(--sf)', color: 'var(--tx)', fontSize: 16, fontVariantNumeric: 'tabular-nums' }} />
            <button onClick={e => { e.stopPropagation(); submitG() }} disabled={saving}
              style={{ minHeight: 40, padding: '7px 16px', borderRadius: 8, border: 'none', background: ACC, color: '#fff', fontWeight: 700, fontSize: 12, cursor: saving ? 'default' : 'pointer', opacity: saving ? 0.6 : 1, transition: 'opacity 150ms ease-out' }}>{saving ? '…' : 'Save count'}</button>
          </div>
          {countMsg && <div style={{ marginTop: 6, fontSize: 11, color: countMsg.ok ? GREEN : RED }}>{countMsg.text}</div>}
        </div>
      </div>
    )
  }

  // Catalogue rows that aren't derived from captures: just the stored facts.
  if (!kind || !stock?.byKind?.[kind]) {
    return (
      <div style={{ maxWidth: 360 }}>
        {line('In stock', `${fmtQty(row.qty)} ${row.unit}`)}
        {line('Cost each', fmt(currencySymbol, row.cost))}
        {row.sell > 0 && line('Selling price', fmt(currencySymbol, row.sell))}
        {line('Stock value', fmt(currencySymbol, row.value), true)}
        {row.reorder > 0 && line('Reorder point', fmtQty(row.reorder))}
      </div>
    )
  }

  const k = stock.byKind[kind]
  const t = KIND_TEXT[kind]
  const moves: any[] = stock.movements?.[kind] || []
  const la = kind === 'seed' ? stock.lastArrival : null
  const gap = la ? k.onHand - la.expected : 0
  const showGap = !!la && gap > Math.max(50, la.expected * 0.05)

  const submit = () => {
    const q = Number(countInput)
    if (countInput.trim() === '' || !Number.isFinite(q) || q < 0) return
    onSave(kind, q)
  }

  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 20 }}>
      <div>
        <div style={{ fontSize: 11, fontWeight: 700, textTransform: 'uppercase', color: 'var(--tx3)', marginBottom: 6 }}>How this is worked out</div>
        {k.countedAt && line(`Counted ${fmtWhen(k.countedAt)}`, `${fmtQty(k.base)} ${t.unit}`)}
        {line(k.countedAt ? `+ ${t.in} since` : `+ ${t.in}`, fmtQty(k.in))}
        {line(k.countedAt ? `− ${t.out} since` : `− ${t.out}`, fmtQty(k.out))}
        <div style={{ borderTop: '1px solid var(--b)', marginTop: 4 }} />
        {line('On hand', `${fmtQty(k.onHand)} ${t.unit}`, true)}
        {line(`Value (${fmt(currencySymbol, row.cost)} each)`, fmt(currencySymbol, row.value))}
        {!k.countedAt && <div style={{ fontSize: 10, color: 'var(--tx3)', marginTop: 4 }}>Built from approved captures only — no physical count recorded yet.</div>}

        {la && (
          <div style={{ marginTop: 12, padding: 10, borderRadius: 8, background: showGap ? 'rgba(202,138,4,.12)' : 'rgba(22,163,74,.08)', border: `1px solid ${showGap ? AMBER : GREEN}44`, fontSize: 11 }}>
            <div style={{ fontWeight: 700, marginBottom: 2 }}>Latest delivery check</div>
            {fmtQty(la.qty)} kg arrived {fmtWhen(la.at)}; {fmtQty(la.fedSince)} kg fed since → {fmtQty(la.expected)} kg left from that delivery.
            {showGap && (
              <div style={{ marginTop: 6 }}>
                The balance above is {fmtQty(gap)} kg higher than that. If the older stock is already used up, start the balance from the latest delivery:
                <div style={{ marginTop: 6 }}>
                  <button disabled={saving} onClick={(e) => { e.stopPropagation(); if (confirm('Record that the old seed stock was finished before the latest delivery? The balance will restart from that delivery.')) onSave('seed', 0, true) }}
                    style={{ padding: '6px 10px', fontSize: 11, fontWeight: 600, borderRadius: 6, border: `1px solid ${AMBER}`, background: 'transparent', color: AMBER, cursor: 'pointer' }}>
                    Old stock is used up — start from latest delivery
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        <div style={{ marginTop: 12 }} onClick={e => e.stopPropagation()}>
          <div style={{ fontSize: 11, fontWeight: 700, marginBottom: 4 }}>Edit stock on hand ({t.unit}) — saved as a physical count</div>
          <div style={{ display: 'flex', gap: 6 }}>
            <input type="number" min={0} inputMode="decimal" value={countInput} onChange={e => setCountInput(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') submit() }}
              placeholder={`e.g. ${fmtQty(k.onHand)}`}
              style={{ flex: 1, minWidth: 0, padding: '6px 8px', fontSize: 12, borderRadius: 6, border: '1px solid var(--b)', background: 'var(--bg)', color: 'var(--tx)' }} />
            <button disabled={saving || countInput.trim() === ''} onClick={submit}
              style={{ padding: '6px 12px', fontSize: 11, fontWeight: 700, borderRadius: 6, border: 'none', background: ACC, color: '#fff', cursor: 'pointer', opacity: saving || countInput.trim() === '' ? 0.5 : 1 }}>
              {saving ? 'Saving…' : 'Save stock'}
            </button>
          </div>
          {countMsg && <div style={{ fontSize: 11, marginTop: 4, color: countMsg.ok ? GREEN : RED }}>{countMsg.text}</div>}
        </div>
      </div>

      <div style={{ minWidth: 0 }}>
        <div style={{ fontSize: 11, fontWeight: 700, textTransform: 'uppercase', color: 'var(--tx3)', marginBottom: 6 }}>Recent movements</div>
        {moves.length === 0 ? <div style={{ fontSize: 11, color: 'var(--tx3)' }}>No movements recorded.</div> : (
          <div style={{ maxHeight: 280, overflowY: 'auto' }}>
            {moves.map((m, i) => {
              const dim = !m.counted || m.dir === 'ignored'
              return (
                <div key={i} style={{ display: 'flex', justifyContent: 'space-between', gap: 10, padding: '4px 0', borderBottom: '1px solid var(--b)', fontSize: 11, opacity: dim ? 0.5 : 1 }}>
                  <span style={{ minWidth: 0 }}>
                    <span style={{ color: 'var(--tx3)', marginRight: 8 }}>{fmtWhen(m.at)}</span>{m.label}{!m.counted && m.dir !== 'ignored' ? ' (before last count)' : ''}
                  </span>
                  <span style={{ fontWeight: 600, whiteSpace: 'nowrap', color: m.dir === 'in' ? GREEN : m.dir === 'out' ? RED : 'var(--tx3)', textDecoration: m.dir === 'ignored' ? 'line-through' : undefined }}>
                    {m.dir === 'in' ? '+' : m.dir === 'out' ? '−' : ''}{fmtQty(m.qty)}
                  </span>
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}

// ═════════════════════════════════════════════════════════════
// DISPATCH SUB-TAB
// ═════════════════════════════════════════════════════════════
function DispatchView({ dispatches, staffName, currencySymbol }: {
  dispatches: FactoryCapture[]; staffName: (id?: string | null) => string | null; currencySymbol: string
}) {
  const { tc } = useLang()
  const [sortCol, setSortCol] = useState('created_at')
  const [sortDir, setSortDir] = useState<SortDir>('desc')
  const onSort = (c: string) => {
    if (sortCol === c) setSortDir(d => d === 'asc' ? 'desc' : 'asc')
    else { setSortCol(c); setSortDir('asc') }
  }

  const rows = useMemo(() => {
    return [...dispatches].sort((a, b) => {
      let av: any, bv: any
      switch (sortCol) {
        case 'product': av = a.product || ''; bv = b.product || ''; break
        case 'quantity': av = Number(a.quantity) || 0; bv = Number(b.quantity) || 0; break
        case 'status': av = a.status; bv = b.status; break
        default: av = new Date(a.created_at).getTime(); bv = new Date(b.created_at).getTime()
      }
      if (av < bv) return sortDir === 'asc' ? -1 : 1
      if (av > bv) return sortDir === 'asc' ? 1 : -1
      return 0
    })
  }, [dispatches, sortCol, sortDir])

  const pending = dispatches.filter(d => d.status === 'pending')

  // "Units dispatched" used to add EVERYTHING together — jerrycans, kilos of copra and kilos of husk — because the
  // unit column is blank on most dispatches. Two families are kept apart instead:
  //   • packs — finished packed units (jerrycans, bottles…), counted in items; the headline figure;
  //   • kg    — loose by-products and intermediates (copra, cake, husk), counted by weight.
  // A dispatch of the bulk oil ("Coconut oil") priced like a pack is a pack count, as in the stock ledger.
  const packPriceMedian = useMemo(() => {
    const p = dispatches.filter(c => PACKAGED_NAME.test(c.product || '') && Number(c.dispatch_price) > 0).map(c => Number(c.dispatch_price)).sort((x, y) => x - y)
    return p.length ? p[Math.floor(p.length / 2)] : 0
  }, [dispatches])
  const familyOf = useCallback((c: FactoryCapture): 'packs' | 'kg' => {
    const nm = c.product || ''
    if (PACKAGED_NAME.test(nm)) return 'packs'
    const u = (c.unit || '').trim().toLowerCase()
    if (/\boil\b/i.test(nm) && packPriceMedian > 0) {
      const pr = Number(c.dispatch_price) || 0
      if (pr >= packPriceMedian * 0.5 && pr <= packPriceMedian * 2) return 'packs'
    }
    if (u === 'item' || u === 'items' || u === 'pcs') return 'packs'
    return 'kg'
  }, [packPriceMedian])
  const dispatchByUnit = useMemo(() => {
    const m = new Map<string, number>()
    for (const c of dispatches) {
      if (c.status === 'rejected') continue
      const f = familyOf(c)
      m.set(f, (m.get(f) || 0) + (Number(c.quantity) || 0))
    }
    return Array.from(m.entries()).sort((a, b) => (a[0] === 'packs' ? -1 : b[0] === 'packs' ? 1 : b[1] - a[1]))
  }, [dispatches, familyOf])
  const [dominantUnit, dominantQty] = dispatchByUnit[0] || ['', 0]
  const otherUnits = dispatchByUnit.slice(1)
  const unitsDispatchedValue = dominantUnit === 'packs' ? `${fmtInt(dominantQty)} packs` : dominantUnit ? `${fmtInt(dominantQty)} kg` : fmtInt(dominantQty)
  // Per-product detail behind the headline.
  const dispatchByProduct = useMemo(() => {
    const m = new Map<string, { qty: number; fam: string; revenue: number }>()
    for (const c of dispatches) {
      if (c.status === 'rejected') continue
      const k = (c.product || 'Unspecified').trim()
      const e = m.get(k) || { qty: 0, fam: familyOf(c), revenue: 0 }
      const q = Number(c.quantity) || 0
      e.qty += q; e.revenue += q * (Number(c.dispatch_price) || 0)
      m.set(k, e)
    }
    return Array.from(m.entries()).sort((a, b) => b[1].qty - a[1].qty)
  }, [dispatches, familyOf])

  // weekly dispatch volume — same basis as the headline (packs), so every bar is one consistent unit.
  const weekly = useMemo(() => {
    const m = new Map<string, number>()
    for (const c of dispatches) {
      if (c.status === 'rejected' || familyOf(c) !== dominantUnit) continue
      m.set(weekKey(c.created_at), (m.get(weekKey(c.created_at)) || 0) + (Number(c.quantity) || 0))
    }
    return Array.from(m.entries()).sort((a, b) => a[0].localeCompare(b[0]))
      .map(([k, v]) => ({ label: k.split('-W')[1] ? `W${k.split('-W')[1]}` : k, value: v }))
  }, [dispatches, dominantUnit, familyOf])

  const weeklyMax = Math.max(1, ...weekly.map(w => w.value))
  const excludedShipmentCount = dispatches.filter(c => c.status !== 'rejected' && familyOf(c) !== dominantUnit).length

  return (
    <div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 12, marginBottom: 20 }}>
        <KpiCard label={tc('pos_factory.totalShipmentsLabel')} value={fmtInt(dispatches.filter(c => c.status !== 'rejected').length)} sub={tc('pos_factory.dispatchCaptures')} accent="#a855f7" />
        <KpiCard
          label={tc('pos_factory.unitsDispatchedLabel')}
          value={unitsDispatchedValue}
          sub={tc('pos_factory.acrossAllShipments')}
          accent={ACC}
          breakdown={[
            ...dispatchByProduct.map(([nm, e]) => ({ label: `${nm} — ${e.fam === 'packs' ? 'packs' : 'kg'}`, value: fmtInt(e.qty) })),
            ...dispatchByUnit.map(([u, v]) => ({ label: u === 'packs' ? 'Total packs (jerrycans etc.)' : 'Total loose kg (copra, cake, husk)', value: fmtInt(v), strong: true })),
          ]}
          breakdownNote="Finished packs (jerrycans) are counted separately from loose kilos of copra, cake or husk — they are different things and are never added together. Rejected dispatches are not counted."
        />
        <KpiCard label={tc('pos_factory.pendingDispatchesLabel')} value={fmtInt(pending.length)} sub={tc('pos_factory.awaitingApproval')} accent={pending.length > 0 ? AMBER : GREEN} />
        <KpiCard label={tc('pos_factory.onTimeRateLabel')} value="—" sub={tc('pos_factory.trackingComingSoon')} accent="var(--tx3)" />
      </div>

      <Section title={tc('pos_factory.dispatchVolumeWeekly')}>
        {weekly.length === 0 ? (
          <div style={{ fontSize: 11, color: 'var(--tx3)' }}>{tc('pos_factory.noDispatchesRecorded')}</div>
        ) : (
          <div style={{ display: 'flex', alignItems: 'flex-end', gap: 8, height: 160, padding: '0 4px' }}>
            {weekly.map(w => (
              <div key={w.label} style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'flex-end', height: '100%' }}>
                <div style={{ fontSize: 9, fontWeight: 600, marginBottom: 4 }}>{fmtInt(w.value)}</div>
                <div style={{ width: '70%', maxWidth: 48, background: '#a855f7', borderRadius: '4px 4px 0 0', height: `${(w.value / weeklyMax) * 110}px`, minHeight: 2 }} />
                <div style={{ fontSize: 9, color: 'var(--tx3)', marginTop: 4 }}>{w.label}</div>
              </div>
            ))}
          </div>
        )}
        {excludedShipmentCount > 0 && (
          <div style={{ fontSize: 10, color: 'var(--tx3)', marginTop: 8 }}>
            Note: {excludedShipmentCount} shipment{excludedShipmentCount === 1 ? '' : 's'} logged in a different unit {excludedShipmentCount === 1 ? 'is' : 'are'} excluded from this chart — see the Units Dispatched breakdown above.
          </div>
        )}
      </Section>

      {pending.length > 0 && (
        <Section title={tc('pos_factory.pendingDispatchesTitle')}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {pending.map(d => (
              <div key={d.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 12px', borderRadius: 8, background: ACC_BG, border: `1px solid ${ACC_BORDER}` }}>
                <span style={{ fontSize: 12 }}>⏳</span>
                <div style={{ flex: 1, fontSize: 11, fontWeight: 600 }}>{d.product || 'Unknown'} — {fmtInt(Number(d.quantity) || 0)} {d.unit || ''}</div>
                <div style={{ fontSize: 10, color: 'var(--tx3)' }}>{d.destination || d.notes || tc('pos_factory.noDestination')}</div>
              </div>
            ))}
          </div>
        </Section>
      )}

      <Section title={tc('pos_factory.shipmentsTitle')}>
        {rows.length === 0 ? (
          <EmptyState icon="🚚" title={tc('pos_factory.noDispatchesTitle')} hint={tc('pos_factory.noDispatchesHint')} />
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 680 }}>
              <thead><tr>
                <Th label={tc('pos_factory.colDate')} col="created_at" sortCol={sortCol} sortDir={sortDir} onSort={onSort} />
                <Th label={tc('pos_factory.colProduct')} col="product" sortCol={sortCol} sortDir={sortDir} onSort={onSort} />
                <Th label={tc('pos_factory.colQty')} col="quantity" sortCol={sortCol} sortDir={sortDir} onSort={onSort} align="right" />
                <Th label={tc('pos_factory.colUnit')} />
                <Th label={tc('pos_factory.colDestination')} />
                <Th label={tc('pos_factory.colStatus')} col="status" sortCol={sortCol} sortDir={sortDir} onSort={onSort} />
                <Th label={tc('pos_factory.colApprovedBy')} />
              </tr></thead>
              <tbody>
                {rows.map(d => (
                  <tr key={d.id}>
                    <td style={tdStyle}>{shortDate(d.created_at)}</td>
                    <td style={{ ...tdStyle, fontWeight: 600 }}>{d.product || '—'}</td>
                    <td style={{ ...tdStyle, textAlign: 'right' }}>{fmtInt(Number(d.quantity) || 0)}</td>
                    <td style={tdStyle}>{d.unit || '—'}</td>
                    <td style={{ ...tdStyle, color: 'var(--tx2)' }}>{d.destination || d.notes || '—'}</td>
                    <td style={tdStyle}><StatusBadge status={d.status} /></td>
                    <td style={{ ...tdStyle, color: 'var(--tx3)' }}>{staffName(d.approved_by) || d.approved_by || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>
    </div>
  )
}

// ═════════════════════════════════════════════════════════════
// COSTING SUB-TAB — crown jewel
// ═════════════════════════════════════════════════════════════
function CostingView({ intakes: intakesAll, outputs: outputsAll, wastages: wastagesAll, packaging: packagingAll, dispatches: dispatchesAll, costForCapture, sellByProduct, totalOutput, currencySymbol, selectedLocation, previewCaptures, factoryType }: {
  factoryType?: string | null
  intakes: FactoryCapture[]; outputs: FactoryCapture[]; wastages: FactoryCapture[]; packaging?: FactoryCapture[]; dispatches?: FactoryCapture[]
  costForCapture: (c: FactoryCapture) => number
  sellByProduct: Map<string, number>
  totalOutput: number; currencySymbol: string
  /** For the day-scoped "Cost per 20L Jerrycan" fetch below only — kept
   * separate from this view's own (all-time, pre-filtered) props. */
  selectedLocation?: string; previewCaptures?: any[]
}) {
  const { tc } = useLang()

  // Everything type-specific (what is raw material, the sellable unit, the
  // by-product) comes from the factory's type — never from sesame names.
  const P = getCostingProfile(factoryType)
  const [unitLitres, setUnitLitres] = useState<number | null>(P.defaultUnitLitres)
  const U = unitNaming(P, unitLitres)
  const isPackaged = (n?: string | null) => isPackagedName(P, n)
  const isCake = (n?: string | null) => isByproductName(P, n)
  const isRaw = (n?: string | null) => isRawIntakeName(P, n)
  const withMachines = hasDefaultMachines(factoryType)

  // ── Cost cycle ───────────────────────────────────────────────
  // Every cost on this tab is worked out over one cycle (last 28 days by default; the owner can change the
  // number of days or pick an exact date range, saved per factory under "Your cost rates"). Materials fed,
  // cans made, cake made and the labour / electricity / overhead days all come from the same window.
  const [cycle, setCycle] = useState<FactoryCycle>({ mode: 'days', days: DEFAULT_CYCLE_DAYS })
  const cycleWin = useMemo(() => cycleWindow(cycle), [cycle])
  const inCycle = useCallback((c: FactoryCapture) => {
    const d = nairobiDayKey(new Date(c.created_at))
    return d >= cycleWin.from && d <= cycleWin.to
  }, [cycleWin])
  const intakes = useMemo(() => intakesAll.filter(inCycle), [intakesAll, inCycle])
  const outputs = useMemo(() => outputsAll.filter(inCycle), [outputsAll, inCycle])
  const wastages = useMemo(() => wastagesAll.filter(inCycle), [wastagesAll, inCycle])
  const packaging = useMemo(() => (packagingAll || []).filter(inCycle), [packagingAll, inCycle])
  const dispatches = useMemo(() => (dispatchesAll || []).filter(inCycle), [dispatchesAll, inCycle])
  // Days before the factory's first production are not charged (a factory that started last week is not
  // billed 28 days of wages).
  const firstProdDay = useMemo(() => {
    let first = ''
    for (const list of [intakesAll, outputsAll, wastagesAll, packagingAll || []]) {
      for (const c of list) { const d = nairobiDayKey(new Date(c.created_at)); if (!first || d < first) first = d }
    }
    return first
  }, [intakesAll, outputsAll, wastagesAll, packagingAll])
  const chargedDays = useMemo(() => {
    if (!firstProdDay) return cycleWin.days
    const start = firstProdDay > cycleWin.from ? firstProdDay : cycleWin.from
    if (start > cycleWin.to) return 0
    return Math.max(1, Math.round((Date.parse(cycleWin.to + 'T00:00:00Z') - Date.parse(start + 'T00:00:00Z')) / 86_400_000) + 1)
  }, [firstProdDay, cycleWin])
  const [rateCycleMode, setRateCycleMode] = useState<'days' | 'range'>('days')
  const [rateCycleDays, setRateCycleDays] = useState(String(DEFAULT_CYCLE_DAYS))
  const [rateCycleFrom, setRateCycleFrom] = useState('')
  const [rateCycleTo, setRateCycleTo] = useState('')

  // Real operating costs — per sellable unit
  const DEFAULT_MOTOR_HOURS_PER_DAY = 9 // confirmed by owner — not 24/7
  // Editable (not a plain const) — owner-confirmed 9h/day is a starting
  // assumption, not a measured fact, so it can be corrected in place via
  // the Edit link on the Electricity card below without having to fall
  // back to overriding the whole computed total.
  const [motorHoursPerDay, setMotorHoursPerDay] = useState(DEFAULT_MOTOR_HOURS_PER_DAY)
  const [isEditingHours, setIsEditingHours] = useState(false)
  // Real machines confirmed by the owner (2026-09-23), replacing the prior
  // placeholder single "1 HP motor" — that number understated real usage by
  // roughly 15x. Researched against manufacturer/supplier listings:
  //   - Milano MOP100 press: 10 HP — confirmed by two independent Kenyan
  //     suppliers (makimara.co.ke, metrostores.co.ke).
  //   - Milano ~250 filter: no exact "250K" model was found. The nearest
  //     verified Milano filter machine (MOF300, kreatives.co.ke) runs 1 HP
  //     — used as the estimate here. If the real nameplate differs, correct
  //     it below or use the Edit override on the Electricity card.
  //   - KK40 press: 3 kW, the "F Universal" variant per the manufacturer's
  //     own spec sheet (oelpresse.de). The "F Special" variant is 4kW —
  //     swap this if that's the one actually installed.
  const MACHINES = [
    { name: 'Milano MOP100 press', kw: 10 * 0.746 },
    { name: 'Milano filter (~250)', kw: 1 * 0.746 },
    { name: 'KK40 press', kw: 3 },
  ]
  // KPLC CI1 (415V three-phase, the standard low-voltage 3-phase supply a
  // small factory would have) energy charge, 2025/26 — confirmed by owner
  // this factory is on 3-phase, not single-phase. Meaningfully lower than
  // the single-phase Small Commercial (SC3) rate of ~19-20 KSh/kWh this
  // used before. NOTE: CI tariffs also carry a separate fixed demand charge
  // (~KSh 1,100/kVA/month) on top of the per-kWh energy charge, which isn't
  // modeled here — it's billed on the whole facility's peak simultaneous
  // demand, not attributable to this one motor without knowing the site's
  // registered kVA. The real monthly bill will run higher than this
  // energy-only figure by that fixed amount.
  const ELECTRICITY_RATE_PER_KWH = 13.44

  // Calculate real operating costs
  const totalMachineKW = MACHINES.reduce((s, m) => s + m.kw, 0)
  // Saved per-factory rates (shared with the CFO) load below. Until the owner has
  // saved their own electricity/day, only Kenya falls back to the machine formula —
  // other countries start unset (0) instead of inheriting Kenya's tariff and machines.
  const [ratesCountry, setRatesCountry] = useState<string | null>(null)
  const [ratesSaved, setRatesSaved] = useState(false)
  const [electricityPerDayInput, setElectricityPerDayInput] = useState<number | null>(null)
  const electricityCostPerDay = useMemo(() => {
    if (electricityPerDayInput != null) return electricityPerDayInput
    return ratesCountry === 'KE' && withMachines ? totalMachineKW * motorHoursPerDay * ELECTRICITY_RATE_PER_KWH : 0
  }, [electricityPerDayInput, ratesCountry, withMachines, totalMachineKW, motorHoursPerDay])

  // Count total 20L jerrycans produced. Jerrycans are normally recorded as
  // 'packaging' type captures (packaging repackages an already-logged
  // output into sellable units) — but confirmed live (2026-09-25) that this
  // factory stopped logging a separate packaging capture around 2026-09-22
  // and now records finished jerrycans only at the dispatch step, so a
  // single global "packaging, else output" fallback would silently miss
  // every jerrycan from that point on (dispatch's date range overlaps
  // packaging's by about a month, which is why this can't just add
  // dispatch's total on top — that would double-count a jerrycan that was
  // packaged and only dispatched later). Grouping by day first and picking
  // one source per day, THEN summing, mirrors the same fallback the
  // day-scoped "Cost per 20L Jerrycan" card uses, so a day that logged
  // packaging still uses that (unchanged from before), while a
  // dispatch-only day is no longer silently dropped from the lifetime total.
  const jerrycansProduced = useMemo(() => {
    // Packed units over the cycle: every packaging capture is a packed can whatever its product name says.
    // Only when NOTHING was packed in the cycle do packed-name outputs, then dispatches, stand in for it —
    // never added on top: a can packed on Monday and dispatched on Friday is one can, not two (the old
    // per-day mix counted the Friday dispatch as another can and understated every per-can cost).
    // Same rule as the server's cycle cost (lib/factory-unit-cost), so the tabs agree.
    const sum = (list: FactoryCapture[], anyName: boolean) => list.reduce((t, c) => (anyName || isPackaged(c.product)) ? t + (Number(c.quantity) || 0) : t, 0)
    const packed = sum(packaging || [], true)
    if (packed > 0) return packed
    const made = sum(outputs, false)
    if (made > 0) return made
    return sum(dispatches || [], false)
  }, [outputs, packaging, dispatches])

  // Cost per 20L jerrycan (allocated across actual jerrycan output)
  // Gross cost of ALL seed fed into the press, including the portion that
  // ended up as wastage rather than oil.
  const seedIntakes = useMemo(() => intakes.filter(c => isRaw(c.product)), [intakes])
  const grossMaterialCost = useMemo(() => seedIntakes.reduce((s, c) => s + (Number(c.quantity) || 0) * costForCapture(c), 0), [seedIntakes, costForCapture])
  const intakeQtyTotal = useMemo(() => seedIntakes.reduce((s, c) => s + (Number(c.quantity) || 0), 0), [seedIntakes])
  const avgSeedCostPerKg = intakeQtyTotal > 0 ? grossMaterialCost / intakeQtyTotal : 0
  const wastageQtyTotal = useMemo(() => wastages.reduce((s, c) => s + (Number(c.quantity) || 0), 0), [wastages])
  // Press cake is a by-product of the same seed, not seed that vanished. Real
  // losses (spilled seed, rejected oil) are the non-cake wastage rows.
  const cakeQtyTotal = useMemo(() => wastages.filter(c => isCake(c.product)).reduce((s, c) => s + (Number(c.quantity) || 0), 0), [wastages])
  const lossCostTotal = useMemo(() => wastages.filter(c => !isCake(c.product)).reduce((s, c) => s + (Number(c.quantity) || 0) * (costForCapture(c) || avgSeedCostPerKg), 0), [wastages, costForCapture, avgSeedCostPerKg])

  // Staff can be paid a flat day rate OR an hourly rate × hours worked per
  // day — some owners track wages hourly rather than as a flat daily sum.
  // Defaults preserve the previous flat KSh2,400/day assumption exactly, so
  // nothing changes for an owner who never opens the editor.
  const [laborRateMode, setLaborRateMode] = useState<'day' | 'hour'>('day')
  // Starts at 0 and is filled from the factory's saved rates / country default (Kenya: 2,400).
  const [staffDayRate, setStaffDayRate] = useState(0)
  const [staffHourlyRate, setStaffHourlyRate] = useState(0)
  const [staffHoursPerDay, setStaffHoursPerDay] = useState(DEFAULT_MOTOR_HOURS_PER_DAY)
  const [isEditingStaffRate, setIsEditingStaffRate] = useState(false)
  const effectiveStaffCostPerDay = laborRateMode === 'day' ? staffDayRate : staffHourlyRate * staffHoursPerDay

  // Labor and Electricity are both billed over the same fixed, owner-
  // editable cycle (a 4-week/28-day default) instead of each using its own
  // day count — requested by the owner so the two bills run on one
  // consistent cycle rather than Electricity silently growing on a
  // different (lifetime "active days") basis than Labor. Edited once, from
  // the Staff card below, and shared by the Electricity formula so the two
  // can't drift apart.
  const laborDays = chargedDays
  const setLaborDays = (n: number) => {
    const days = Math.min(MAX_CYCLE_DAYS, Math.max(1, Math.floor(n) || 1))
    setCycle({ mode: 'days', days }); setRateCycleMode('days'); setRateCycleDays(String(days))
  }

  // Manual top-up for ad-hoc labour (casual/temporary workers beyond the
  // staff rate above) — the capture log has no record of casual hires, so
  // this is entered by hand and added on top of the base calculation below.
  const [adhocLaborCost, setAdhocLaborCost] = useState(0)
  const [isEditingLabor, setIsEditingLabor] = useState(false)

  // Electricity is a FULL override, not an add-on — the formula's "1 HP,
  // 14h/day, every active day" assumption is a generic default (not this
  // factory's real motor/hours/tariff), so it can just be wrong, not merely
  // incomplete. Confirmed against a real ~KSh30,000/month total bill: the
  // formula attributing ~22% of that to one small press motor alone was
  // implausible, so the user needs to replace it outright, not add to it.
  const [electricityOverride, setElectricityOverride] = useState<number | null>(null)
  const [isEditingElectricity, setIsEditingElectricity] = useState(false)
  const isElectricityAmended = electricityOverride != null

  // Labor + electricity cost over the same owner-set billing cycle
  // (laborDays), then spread across actual jerrycan output — not a lifetime
  // activity count for either — plus any manually entered ad-hoc labour
  // cost on top.
  const totalLabor = laborDays * effectiveStaffCostPerDay + adhocLaborCost
  const formulaElectricity = laborDays * electricityCostPerDay
  const totalElectricity = isElectricityAmended ? electricityOverride! : formulaElectricity
  const staffCostPerJerrycan = jerrycansProduced > 0 ? totalLabor / jerrycansProduced : 0
  const electricityCostPerJerrycan = jerrycansProduced > 0 ? totalElectricity / jerrycansProduced : 0
  // Manual fallback price, only used until real wastage sale data exists
  // Sesame keeps its long-standing KSh 30/kg; any other factory has no guessed cake price (0 until it sells some).
  const [wastagePerUnitCost, setWastagePerUnitCost] = useState(factoryType === 'sesame_oil' || (!factoryType && intakesAll.some(c => /sesame/i.test(c.product || ''))) ? 30 : 0)
  // Manual override — lets the user amend the price even once actual dispatch
  // data exists (e.g. the realized average is skewed by an early low-price sale).
  const [wastagePriceOverride, setWastagePriceOverride] = useState<number | null>(null)
  // Value recoverable by selling wastage (press cake/byproduct), NOT a loss.
  // Wastage still IN STOCK (produced minus already sold/dispatched) —
  // once sold, its value shows up as real revenue elsewhere, not here.
  const { wastageSoldQty, wasteSaleRevenue, wasteSoldPricedQty } = useMemo(() => {
    let qty = 0, pricedQty = 0, revenue = 0
    for (const c of (dispatches || [])) {
      if (isCake(c.product)) {
        const q = Number(c.quantity) || 0
        qty += q
        // The approver's price lives in dispatch_price; sale_price is only a
        // legacy field. Reading sale_price alone missed almost all of it.
        const price = Number(c.dispatch_price) > 0 ? Number(c.dispatch_price) : Number(c.sale_price) > 0 ? Number(c.sale_price) : 0
        if (price > 0) { revenue += q * price; pricedQty += q }
      }
    }
    return { wastageSoldQty: qty, wasteSaleRevenue: revenue, wasteSoldPricedQty: pricedQty }
  }, [dispatches])
  const wastageInStockQty = Math.max(0, cakeQtyTotal - wastageSoldQty)
  // Actual realized price per kg from real dispatch sales, when available —
  // falls back to the manual estimate only if wastage has never been sold.
  // Averaged over the dispatches that actually carry a price, so unpriced
  // dispatches don't drag the realised price toward zero.
  const actualWastePricePerKg = wasteSoldPricedQty > 0 ? wasteSaleRevenue / wasteSoldPricedQty : 0
  const usingActualWastePrice = actualWastePricePerKg > 0
  const computedWastePricePerKg = usingActualWastePrice ? actualWastePricePerKg : wastagePerUnitCost
  const isWastePriceAmended = wastagePriceOverride != null
  const effectiveWastePricePerKg = isWastePriceAmended ? wastagePriceOverride! : computedWastePricePerKg
  const wasteSaleValue = useMemo(() => {
    return wastageInStockQty * effectiveWastePricePerKg
  }, [wastageInStockQty, effectiveWastePricePerKg])
  // Cost of the seed that became wastage (see totalMaterialCost's own
  // deduction above) and the revenue that byproduct is actually clawing
  // back, side by side — these two numbers live in unrelated places
  // elsewhere on this page (Material Cost's "Less wastage" line vs. the
  // separate Wastage Sale Value card), easy to read as connected when
  // they're not netted anywhere. wasteSaleRevenue is realized (already
  // sold); wasteSaleValue is still projected (in stock, not yet sold).
  // Cake is credited against material cost below (by-product accounting), so
  // the loss side here is only real wastage: seed or oil actually thrown away.
  const wastageCostTotal = lossCostTotal
  const netWastagePosition = wasteSaleRevenue + wasteSaleValue - wastageCostTotal

  // Material cost of the oil: gross seed cost minus what the press cake is
  // worth (sold revenue + in-stock value). The cake comes from the same seed,
  // so it reduces the oil's cost; it does not remove seed from the books.
  const cakeCredit = cakeQtyTotal * effectiveWastePricePerKg
  const totalMaterialCost = Math.max(0, grossMaterialCost - cakeCredit)

  // Overhead (rent, repairs, oil changes, filters, water, security …) has no
  // capture data behind it, so it is a MONTHLY amount the owner enters (default
  // 0, so it never inflates cost on a guess). Like labour and electricity it is
  // charged per working day: monthly ÷ 26 × the billing-cycle days.
  const [overheadOverride, setOverheadOverride] = useState(0) // per month
  const [isEditingOverhead, setIsEditingOverhead] = useState(false)

  // Per-factory labour / electricity / overhead rates, saved so the CFO uses the same numbers.
  const ratesQs = selectedLocation && selectedLocation !== 'all' ? `?location_id=${encodeURIComponent(selectedLocation)}` : ''
  // Labour is typed in as a daily, weekly or monthly total and converted to a
  // per-working-day rate (Mon–Sat: a week is 6 days, a month 26 — the same
  // 26 used for the electricity bill).
  const LABOUR_DAYS = { day: 1, week: 6, month: 26 } as const
  const [rateLabourPeriod, setRateLabourPeriod] = useState<'day' | 'week' | 'month'>('day')
  const [rateUnitLitres, setRateUnitLitres] = useState('')
  const [rateStaff, setRateStaff] = useState('')
  const [rateElec, setRateElec] = useState('')
  const [rateBill, setRateBill] = useState('')
  const [rateOverhead, setRateOverhead] = useState('')
  const [ratesConfigured, setRatesConfigured] = useState(false)
  const [ratesNeedFactory, setRatesNeedFactory] = useState(true) // false once the server resolves the account's only factory
  const [ratesBusy, setRatesBusy] = useState(false)
  const [ratesMsg, setRatesMsg] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    fetch(`/api/pos/factory/cost-settings${ratesQs}`)
      .then(r => (r.ok ? r.json() : null))
      .then(d => {
        if (!live || !d) return
        setRatesCountry(d.country_code || null)
        setRatesNeedFactory(!!d.needs_factory)
        setRatesSaved(!!d.saved)
        const cy = parseCycle(d.electricity_basis)
        setCycle(cy)
        setRateCycleMode(cy.mode)
        if (cy.mode === 'days') setRateCycleDays(String(cy.days)); else { setRateCycleFrom(cy.from); setRateCycleTo(cy.to) }
        const st = d.settings
        setRatesConfigured(!!st?.configured)
        if (st?.configured) {
          setLaborRateMode('day')
          setStaffDayRate(st.staffPerDay)
          setStaffHourlyRate(Math.round(st.staffPerDay / DEFAULT_MOTOR_HOURS_PER_DAY))
          setOverheadOverride(st.overhead)
          const ul = Number(d.electricity_basis?.unit?.litres)
          setUnitLitres(ul > 0 ? ul : P.defaultUnitLitres)
          setRateUnitLitres(ul > 0 ? String(ul) : P.defaultUnitLitres ? String(P.defaultUnitLitres) : '')
          const lb = d.electricity_basis?.labour
          if (lb && (lb.period === 'day' || lb.period === 'week' || lb.period === 'month') && Number(lb.amount) >= 0) {
            setRateLabourPeriod(lb.period); setRateStaff(String(lb.amount))
          } else {
            setRateLabourPeriod('day'); setRateStaff(String(st.staffPerDay))
          }
          setRateOverhead(String(st.overhead || ''))
          // Saved electricity/day wins; an unsaved Kenya default keeps using the machine formula.
          if (d.saved) { setElectricityPerDayInput(st.electricityPerDay); setRateElec(String(st.electricityPerDay)) }
          else { setElectricityPerDayInput(null); setRateElec(String(st.electricityPerDay)) }
        } else {
          // No saved row (e.g. "All factories"): use the country/type default shown in the Staff and Electricity cards.
          const def = factoryCostDefaultsFor(d.country_code, factoryType)
          if (def.configured) {
            setStaffDayRate(def.staffPerDay); setStaffHourlyRate(Math.round(def.staffPerDay / DEFAULT_MOTOR_HOURS_PER_DAY))
            setOverheadOverride(def.overhead)
          } else { setStaffDayRate(0); setStaffHourlyRate(0); setOverheadOverride(0) }
          setElectricityPerDayInput(null)
          setRateStaff(''); setRateElec(''); setRateOverhead('')
          const ul = Number(d.electricity_basis?.unit?.litres)
          setUnitLitres(ul > 0 ? ul : P.defaultUnitLitres)
          setRateUnitLitres(ul > 0 ? String(ul) : P.defaultUnitLitres ? String(P.defaultUnitLitres) : '')
        }
      })
      .catch(() => {})
    return () => { live = false }
  }, [ratesQs])
  const saveRates = async () => {
    setRatesMsg(null)
    const unitL = Number(rateUnitLitres)
    if (P.defaultUnitLitres != null && (!Number.isFinite(unitL) || unitL <= 0)) { setRatesMsg('Enter a valid pack size'); return }
    const labourAmount = Number(rateStaff)
    const staff = Math.round((labourAmount / LABOUR_DAYS[rateLabourPeriod]) * 100) / 100
    const bill = Number(rateBill)
    let newCycle: FactoryCycle
    if (rateCycleMode === 'range') {
      const spanOk = rateCycleFrom && rateCycleTo && rateCycleFrom <= rateCycleTo && (Date.parse(rateCycleTo + 'T00:00:00Z') - Date.parse(rateCycleFrom + 'T00:00:00Z')) / 86_400_000 < MAX_CYCLE_DAYS
      if (!spanOk) { setRatesMsg('Pick a start date on or before the end date (at most a year)'); return }
      newCycle = { mode: 'range', from: rateCycleFrom, to: rateCycleTo }
    } else {
      const dn = Math.floor(Number(rateCycleDays))
      if (!Number.isFinite(dn) || dn < 1 || dn > MAX_CYCLE_DAYS) { setRatesMsg(`Cycle days must be between 1 and ${MAX_CYCLE_DAYS}`); return }
      newCycle = { mode: 'days', days: dn }
    }
    const elec = bill > 0 ? Math.round(bill / 26) : Number(rateElec) // monthly bill ÷ 26 working days (Mon–Sat)
    if (!Number.isFinite(staff) || staff < 0 || !Number.isFinite(elec) || elec < 0) { setRatesMsg('Enter valid amounts'); return }
    setRatesBusy(true)
    try {
      const res = await fetch(`/api/pos/factory/cost-settings${ratesQs}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          staff_per_day: staff, electricity_per_day: elec, overhead: Number(rateOverhead) || 0,
          electricity_basis: {
            ...(bill > 0 ? { mode: 'monthly_bill', monthly_bill: bill, working_days: 26 } : { mode: 'per_day' }),
            labour: { period: rateLabourPeriod, amount: labourAmount },
            cycle: newCycle,
            ...(P.defaultUnitLitres != null ? { unit: { litres: unitL } } : {}),
          },
        }),
      })
      if (!res.ok) { const e = await res.json().catch(() => ({})); setRatesMsg(e.error || 'Could not save'); return }
      setLaborRateMode('day'); setStaffDayRate(staff); setStaffHourlyRate(Math.round(staff / DEFAULT_MOTOR_HOURS_PER_DAY))
      setElectricityPerDayInput(elec); setRateElec(String(elec)); setRateBill('')
      setOverheadOverride(Number(rateOverhead) || 0)
      setCycle(newCycle)
      if (P.defaultUnitLitres != null) setUnitLitres(unitL)
      setRatesConfigured(true); setRatesSaved(true); setRatesMsg('Saved — the CFO now uses these rates')
    } catch { setRatesMsg('Could not save') } finally { setRatesBusy(false) }
  }
  const totalOverhead = (overheadOverride / WORKING_DAYS_PER_MONTH) * laborDays
  const overheadPerJerrycan = jerrycansProduced > 0 ? totalOverhead / jerrycansProduced : 0
  // Labour is part of the cost of a can (owner-entered rate; see "Your cost
  // rates"). Press-cake sales are credited against material instead.
  const totalProductionCost = totalMaterialCost + totalLabor + totalElectricity + totalOverhead
  const costPerJerrycan = jerrycansProduced > 0 ? totalProductionCost / jerrycansProduced : 0

  // ═══ Daily Cost per 20L Jerrycan (scroll-back view) ═══════════
  // Everything above is an ALL-TIME average. This section adds a single-day
  // view of the same "Cost per 20L Jerrycan" card, scoped via its own
  // ?date= fetch — deliberately NOT a client-side filter over this view's
  // own (capped at limit=2000) props, since that cap holds fine for an
  // all-time average spanning months but silently drops older days once
  // history grows past it. Same class of bug already hit once in
  // pos-askbiz's Production Log (fixed commit ee21452b) — the capture API
  // already supports real server-side date filtering for exactly this.
  const todayNairobi = nairobiDayKey(new Date())
  const yesterdayNairobi = shiftDayKey(todayNairobi, -1)
  const [costingDay, setCostingDay] = useState(todayNairobi)
  const [dayCaptures, setDayCaptures] = useState<FactoryCapture[]>([])
  const [dayLoading, setDayLoading] = useState(false)

  useEffect(() => {
    let cancelled = false
    async function run() {
      // Preview/demo harness has no API to call — filter the fixed mock set
      // client-side instead, same fallback the main captures fetch uses.
      if (previewCaptures) {
        const list = (previewCaptures as FactoryCapture[]).filter(c => nairobiDayKey(new Date(c.created_at)) === costingDay)
        if (!cancelled) setDayCaptures(list)
        return
      }
      setDayLoading(true)
      try {
        const params = new URLSearchParams()
        if (selectedLocation && selectedLocation !== 'all') params.set('location_id', selectedLocation)
        params.set('date', costingDay)
        params.set('limit', '2000')
        const res = await fetch(`/api/pos/factory/capture?${params}`)
        const data = await res.json()
        setFactoryTz(data?.time_zone)
        let list: FactoryCapture[] = Array.isArray(data) ? data : (data.captures || data.data || [])
        list = Array.isArray(list) ? list.map(c => ({ ...c, product: c.product || (c as any).product_name })) : []
        if (!cancelled) setDayCaptures(list)
      } catch (err) {
        console.error('Failed to fetch day-scoped factory captures:', err)
        if (!cancelled) setDayCaptures([])
      } finally {
        if (!cancelled) setDayLoading(false)
      }
    }
    run()
    return () => { cancelled = true }
  }, [costingDay, selectedLocation, previewCaptures])

  // Same type grouping (intake+intake_feed, matching the `intakes` prop
  // this view already receives — see intakesConsumed in the parent) and the
  // same formulas as the all-time figures above, just fed from the
  // day-scoped fetch instead — so a single day's number is built exactly
  // the same way as the all-time average sitting next to it.
  const dayIntakes = useMemo(() => dayCaptures.filter(c => (c.type === 'intake' || c.type === 'intake_feed') && isRaw(c.product)), [dayCaptures])
  const dayOutputs = useMemo(() => dayCaptures.filter(c => c.type === 'output'), [dayCaptures])
  const dayPackaging = useMemo(() => dayCaptures.filter(c => (c.type as any) === 'packaging'), [dayCaptures])
  const dayWastages = useMemo(() => dayCaptures.filter(c => c.type === 'wastage'), [dayCaptures])
  const dayDispatches = useMemo(() => dayCaptures.filter(c => c.type === 'dispatch'), [dayCaptures])

  // Cans PACKAGED that day — shown for reference only. Pressing and packaging
  // happen on different days (and are logged under inconsistent names), so
  // dividing a day's seed cost by that day's packaging count gave nonsense or
  // "—". The day's cost is spread over the oil it actually pressed instead.
  const dayJerrycansProduced = useMemo(() => {
    const sumCans = (list: FactoryCapture[], anyName: boolean) => list.reduce((sum, c) => (anyName || isPackaged(c.product)) ? sum + (Number(c.quantity) || 0) : sum, 0)
    const fromPackaging = sumCans(dayPackaging, true)
    if (fromPackaging > 0) return fromPackaging
    const fromOutput = sumCans(dayOutputs, false)
    if (fromOutput > 0) return fromOutput
    return sumCans(dayDispatches, false)
  }, [dayPackaging, dayOutputs, dayDispatches])

  // What the day pressed / treated / made, in sellable units (cans, bottles,
  // or plain units for count-type factories) — so the day's cost is spread
  // over what it actually produced, whatever day the packing was logged.
  const dayCanEquivalents = useMemo(() => {
    let units = 0
    const unitKg = unitLitres ? oilKgPerUnit(unitLitres) : 0
    for (const c of dayOutputs) {
      const qty = Number(c.quantity) || 0
      if (P.kind === 'count') { if (!isCake(c.product)) units += qty; continue }
      if (isPackaged(c.product)) { units += qty; continue }
      if (P.product && !P.product.test(c.product || '')) continue
      if (P.kind === 'oil') { if (unitKg > 0) units += (outputQtyInKg(c) ?? 0) / unitKg }
      else if (unitLitres) units += qty / unitLitres
    }
    return units
  }, [dayOutputs, P, unitLitres])

  const dayGrossMaterialCost = useMemo(() => dayIntakes.reduce((s, c) => s + (Number(c.quantity) || 0) * costForCapture(c), 0), [dayIntakes, costForCapture])
  const dayCakeQty = useMemo(() => dayWastages.filter(c => isCake(c.product)).reduce((s, c) => s + (Number(c.quantity) || 0), 0), [dayWastages])
  // Same by-product credit as the lifetime figure: cake is worth money, it
  // isn't seed that disappeared.
  const dayTotalMaterialCost = Math.max(0, dayGrossMaterialCost - dayCakeQty * effectiveWastePricePerKg)
  const dayMaterialPerCan = dayCanEquivalents > 0 ? dayTotalMaterialCost / dayCanEquivalents : 0

  // Labour and electricity for this one day: a full day's rate if the factory
  // actually worked (not a Sunday, and something was logged), else nothing.
  // The lifetime manual electricity override is a lump sum with no day
  // resolution, so the formula/saved per-day rate is used here.
  const dayHasActivity = dayIntakes.length > 0 || dayOutputs.length > 0 || dayPackaging.length > 0 || dayWastages.length > 0
  const dayIsActiveWorkingDay = !isSundayDayKey(costingDay) && dayHasActivity
  const dayElectricityTotal = dayIsActiveWorkingDay ? electricityCostPerDay : 0
  const dayLaborTotal = dayIsActiveWorkingDay ? effectiveStaffCostPerDay : 0
  const dayElectricityPerCan = dayCanEquivalents > 0 ? dayElectricityTotal / dayCanEquivalents : 0
  const dayLaborPerCan = dayCanEquivalents > 0 ? dayLaborTotal / dayCanEquivalents : 0

  // Overhead has no date — reuse the lifetime per-can rate, labelled as such.
  const dayCostPerJerrycan = dayMaterialPerCan + dayLaborPerCan + dayElectricityPerCan + overheadPerJerrycan
  const costingDayLabel = costingDay === todayNairobi ? 'Today' : costingDay === yesterdayNairobi ? 'Yesterday' : formatDayKey(costingDay)

  const pieSlices = [
    { label: tc('pos_factory.pieMaterials'), value: totalMaterialCost, color: ACC },
    { label: 'Labour', value: totalLabor, color: '#34d399' },
    { label: 'Electricity', value: totalElectricity, color: '#fbbf24' },
    { label: tc('pos_factory.pieOverhead'), value: totalOverhead, color: '#a855f7' },
  ].filter(s => s.value > 0)

  // standard vs actual material usage per product
  // Real realized price per product, from this factory's own approved
  // dispatches (see DEFAULT_DISPATCH_PRICE / app/factory/approvals in
  // pos-askbiz) — the actual point of sale for factory output. Preferred
  // over the generic retail `inventory` catalog below, which is keyed by
  // packaged-SKU names (bottle sizes, brand variants) that essentially
  // never match a bulk production product name. Mirrors the wastage
  // actual-vs-estimate pattern (wastageSoldQty/wasteSaleRevenue above).
  const actualSellSumsByProduct = useMemo(() => {
    const sums = new Map<string, { revenue: number; qty: number }>()
    for (const d of (dispatches || [])) {
      if (d.status !== 'approved') continue
      const price = Number(d.dispatch_price) || 0
      const qty = Number(d.quantity) || 0
      if (price <= 0 || qty <= 0) continue
      const k = norm(d.product || '')
      if (!k) continue
      const e = sums.get(k) || { revenue: 0, qty: 0 }
      e.revenue += qty * price
      e.qty += qty
      sums.set(k, e)
    }
    return sums
  }, [dispatches])
  // Actual realized dispatch price first, generic catalog price as fallback
  // for a product that's never actually been dispatched yet. Exact match
  // ONLY — this used to also substring-match ("Sesame oil" against the
  // dispatch SKU "Sesame oil - Jerrycan Matungi (20L)"), which silently
  // compared a per-KG bulk-oil cost against a per-JERRYCAN sell price (a
  // ~18x unit mismatch that showed as a nonsense ~97% margin). Bulk,
  // pre-packaging product genuinely has no sell reference — it's never
  // sold at that stage, only after packaging — so it correctly shows "—"
  // now instead of a wrong number. The packaged-jerrycan row below carries
  // its own exact-matching label instead.
  const sellPriceFor = useCallback((product: string): number => {
    const k = norm(product)
    const exact = actualSellSumsByProduct.get(k)
    if (exact && exact.qty > 0) return exact.revenue / exact.qty
    return sellByProduct.get(k) || 0
  }, [actualSellSumsByProduct, sellByProduct])

  // The factory's real packaged SKU (most-dispatched packaged product), for
  // sell-price matching; falls back to the type's default label.
  const packagedLabel = useMemo(() => {
    const qty = new Map<string, number>()
    for (const d of (dispatches || [])) {
      const n = (d.product || '').trim()
      if (n && isPackaged(n) && !isCake(n)) qty.set(n, (qty.get(n) || 0) + (Number(d.quantity) || 0))
    }
    let best = '', bestQty = 0
    qty.forEach((q, n) => { if (q > bestQty) { best = n; bestQty = q } })
    return best || P.defaultPackagedLabel
  }, [dispatches, P])

  const stdVsActual = useMemo(() => {
    const m = new Map<string, { label: string; actualCost: number; intakeQty: number; outputQty: number }>()
    for (const c of intakes) {
      const k = norm(c.product || 'Unknown')
      const e = m.get(k) || { label: (c.product || 'Unknown').trim(), actualCost: 0, intakeQty: 0, outputQty: 0 }
      e.actualCost += (Number(c.quantity) || 0) * costForCapture(c)
      e.intakeQty += Number(c.quantity) || 0
      m.set(k, e)
    }
    for (const c of outputs) {
      const kg = outputQtyInKg(c)
      if (kg == null) continue
      const k = norm(c.product || 'Unknown')
      const e = m.get(k) || { label: (c.product || 'Unknown').trim(), actualCost: 0, intakeQty: 0, outputQty: 0 }
      e.outputQty += kg
      m.set(k, e)
    }
    const bulkRows = Array.from(m.values())
      .filter(v => isLikelyRealProduct(v.label))
      // Superseded by the dedicated jerrycan row below, which uses the
      // correct per-jerrycan basis — showing bulk "Sesame oil" here too
      // would duplicate it under a mismatched per-kg cost.
      .filter(v => !(P.product && P.product.test(v.label)))
      .map(v => {
        // A raw material (Sesame seed) is genuinely bought (has real
        // intake) — its true cost is what you paid per kg of intake, NOT
        // its total cost divided by some unrelated "output" quantity (a
        // handful of captures can be mislabeled with the raw material's
        // name by mistake, e.g. a single stray 50kg "output" entry against
        // 8,800+kg of real intake — dividing the whole seed spend by that
        // stray figure produced a nonsense per-kg cost).
        // A pressed product with no real intake cost of its own (virtually
        // never true here since bulk oil is excluded above) falls back to
        // totalMaterialCost, the factory's actual net seed cost.
        let actualPerUnit = 0
        if (v.intakeQty > 0 && v.actualCost > 0) {
          actualPerUnit = v.actualCost / v.intakeQty
        } else if (v.outputQty > 0) {
          const cost = v.actualCost > 0 ? v.actualCost : totalMaterialCost
          actualPerUnit = cost / v.outputQty
        }
        const std = sellPriceFor(v.label)
        return { product: v.label, actualPerUnit, standard: std, variance: std > 0 ? actualPerUnit - std : 0 }
      }).filter(r => r.actualPerUnit > 0 || r.standard > 0)

    // The actually-sold unit is a packaged 20L jerrycan, not bulk oil —
    // bulk "Sesame oil" above is a pre-packaging intermediate, excluded
    // from bulkRows since it's the same real product as this row. This row
    // uses figures that are already unit-consistent elsewhere in this
    // view: material cost per jerrycan (this table is specifically
    // Material Cost) against the real dispatch-weighted sell price for
    // that exact product name.
    const jerrycanLabel = packagedLabel
    const jerrycanRows = []
    if (jerrycansProduced > 0) {
      const actualPerUnit = totalMaterialCost / jerrycansProduced
      const std = sellPriceFor(jerrycanLabel)
      jerrycanRows.push({ product: jerrycanLabel, actualPerUnit, standard: std, variance: std > 0 ? actualPerUnit - std : 0 })
    }
    return [...bulkRows, ...jerrycanRows]
  }, [intakes, outputs, costForCapture, sellPriceFor, totalMaterialCost, jerrycansProduced, packagedLabel])

  // Output captures whose unit couldn't be safely converted onto a kg basis
  // (see outputQtyInKg) — excluded from stdVsActual/margins above; surfaced
  // as a caveat note rather than silently dropped.
  const excludedOutputUnits = useMemo(() => {
    let qty = 0, count = 0
    for (const c of outputs) {
      if (outputQtyInKg(c) == null) { qty += Number(c.quantity) || 0; count++ }
    }
    return { qty, count }
  }, [outputs])

  // cost-per-jerrycan trend over time (weekly)
  const costTrend = useMemo(() => {
    const intakeByWeek = new Map<string, number>()
    const cakeByWeek = new Map<string, number>()
    const jerrycansByWeek = new Map<string, number>()
    for (const c of seedIntakes) intakeByWeek.set(weekKey(c.created_at), (intakeByWeek.get(weekKey(c.created_at)) || 0) + (Number(c.quantity) || 0) * costForCapture(c))
    for (const c of wastages) if (isCake(c.product)) cakeByWeek.set(weekKey(c.created_at), (cakeByWeek.get(weekKey(c.created_at)) || 0) + (Number(c.quantity) || 0))
    // Finished jerrycans are logged as 'packaging' captures, not 'output'
    // (see jerrycansProduced above) — this loop only ever checked outputs,
    // so jerrycansByWeek stayed empty and every week showed KSh0. Mirror the
    // same packaging-first, output-fallback logic used there.
    const hasPackagingJerrycans = (packaging || []).length > 0
    const jerrycanSource = hasPackagingJerrycans ? (packaging || []) : outputs
    for (const c of jerrycanSource) {
      if (hasPackagingJerrycans || isPackaged(c.product)) {
        jerrycansByWeek.set(weekKey(c.created_at), (jerrycansByWeek.get(weekKey(c.created_at)) || 0) + (Number(c.quantity) || 0))
      }
    }
    const weeks = Array.from(new Set([...Array.from(intakeByWeek.keys()), ...Array.from(jerrycansByWeek.keys())])).sort()
    return weeks.map(w => {
      const grossMat = intakeByWeek.get(w) || 0
      // Credit that week's press cake, same as totalMaterialCost above.
      const mat = Math.max(0, grossMat - (cakeByWeek.get(w) || 0) * effectiveWastePricePerKg)
      const cans = jerrycansByWeek.get(w) || 0
      const lab = cans * staffCostPerJerrycan
      const elec = cans * electricityCostPerJerrycan
      const oh = cans * overheadPerJerrycan
      const cpu = cans > 0 ? (mat + lab + elec + oh) / cans : 0
      return { label: w.split('-W')[1] ? `W${w.split('-W')[1]}` : w, value: cpu }
    })
  }, [seedIntakes, outputs, packaging, wastages, costForCapture, effectiveWastePricePerKg, staffCostPerJerrycan, electricityCostPerJerrycan, overheadPerJerrycan])

  // margin analysis per product
  const margins = useMemo(() => {
    const outByProduct = new Map<string, { label: string; cost: number; intakeQty: number; qty: number }>()
    for (const c of intakes) {
      const k = norm(c.product || 'Unknown')
      const e = outByProduct.get(k) || { label: (c.product || 'Unknown').trim(), cost: 0, intakeQty: 0, qty: 0 }
      e.cost += (Number(c.quantity) || 0) * costForCapture(c)
      e.intakeQty += Number(c.quantity) || 0
      outByProduct.set(k, e)
    }
    for (const c of outputs) {
      const kg = outputQtyInKg(c)
      if (kg == null) continue
      const k = norm(c.product || 'Unknown')
      const e = outByProduct.get(k) || { label: (c.product || 'Unknown').trim(), cost: 0, intakeQty: 0, qty: 0 }
      e.qty += kg
      outByProduct.set(k, e)
    }
    const bulkRows = Array.from(outByProduct.values())
      .filter(v => isLikelyRealProduct(v.label))
      // Superseded by the dedicated jerrycan row below — see stdVsActual.
      .filter(v => !(P.product && P.product.test(v.label)))
      .map(v => {
        // Raw material (real intake, e.g. Sesame seed): cost per kg of what
        // was actually bought — not divided by an unrelated output-stage
        // quantity (see stdVsActual's bulkRows for the full explanation).
        // Same fallback to totalMaterialCost as stdVsActual for a pressed
        // product with no real intake cost of its own.
        let matPerUnit = 0
        if (v.intakeQty > 0 && v.cost > 0) {
          matPerUnit = v.cost / v.intakeQty
        } else if (v.qty > 0) {
          const cost = v.cost > 0 ? v.cost : totalMaterialCost
          matPerUnit = cost / v.qty
        }
        // electricityCostPerJerrycan is a cost PER 20L JERRYCAN — only add
        // it where v.qty is actually jerrycan-denominated. Bulk rows here
        // (Sesame seed in kg) never actually match this — see the
        // dedicated jerrycan row below instead, which uses the
        // already-correct costPerJerrycan directly rather than
        // reconstructing it here.
        const isJerrycanUnit = isPackaged(v.label)
        const electricityOverhead = isJerrycanUnit ? staffCostPerJerrycan + electricityCostPerJerrycan + overheadPerJerrycan : 0
        const fullCost = matPerUnit + electricityOverhead
        const sell = sellPriceFor(v.label)
        const margin = sell > 0 ? ((sell - fullCost) / sell) * 100 : 0
        return { product: v.label, fullCost, sell, margin, hasSell: sell > 0, fullCostIsMaterialOnly: !isJerrycanUnit }
      }).filter(r => r.fullCost > 0)

    // The actually-sold unit — see the matching row in stdVsActual above
    // for why bulk "Sesame oil" has no sell reference of its own. fullCost
    // here is costPerJerrycan (already material + electricity + overhead,
    // all correctly per-jerrycan, labour included) so
    // this row needs no separate "material only" caveat.
    const jerrycanLabel = packagedLabel
    const jerrycanRows = []
    if (jerrycansProduced > 0 && costPerJerrycan > 0) {
      const sell = sellPriceFor(jerrycanLabel)
      const margin = sell > 0 ? ((sell - costPerJerrycan) / sell) * 100 : 0
      jerrycanRows.push({ product: jerrycanLabel, fullCost: costPerJerrycan, sell, margin, hasSell: sell > 0, fullCostIsMaterialOnly: false })
    }
    return [...bulkRows, ...jerrycanRows].sort((a, b) => b.margin - a.margin)
  }, [intakes, outputs, costForCapture, sellPriceFor, staffCostPerJerrycan, electricityCostPerJerrycan, overheadPerJerrycan, totalMaterialCost, jerrycansProduced, costPerJerrycan, packagedLabel])

  // The cost per unit the CFO and the Inventory tab use (one server calculation, with rate history and the
  // per-product split). This screen also keeps its own what-if arithmetic, so show the official figure and say
  // so plainly when the two differ.
  const [officialCost, setOfficialCost] = useState<number | null>(null)
  useEffect(() => {
    if (previewCaptures) return
    let live = true
    const q = selectedLocation && selectedLocation !== 'all' ? '?location_id=' + encodeURIComponent(selectedLocation) : ''
    fetch('/api/pos/factory/sesame-production' + q)
      .then(r => (r.ok ? r.json() : null))
      .then(d => { if (live) setOfficialCost(Number(d?.cycleCost?.unitCost) > 0 ? Number(d.cycleCost.unitCost) : null) })
      .catch(() => { if (live) setOfficialCost(null) })
    return () => { live = false }
  }, [selectedLocation, previewCaptures])
  const costDiffers = officialCost != null && costPerJerrycan > 0 && Math.abs(officialCost - costPerJerrycan) / officialCost > 0.02

  return (
    <div>
      {officialCost != null && (
        <div role="status" style={{ padding: '10px 12px', borderRadius: 10, border: '1px solid var(--b)', background: 'var(--sf)', marginBottom: 12, fontSize: 12, color: 'var(--tx2)' }}>
          <strong style={{ color: 'var(--tx)' }}>{tc('pos_factory.cost_official', { official: fmt(currencySymbol, officialCost) })}</strong>
          {costDiffers && <div style={{ marginTop: 4 }}>{tc('pos_factory.cost_differs', { local: fmt(currencySymbol, costPerJerrycan) })}</div>}
        </div>
      )}
      {/* Cost rates — saved per factory, shared with the CFO */}
      <div style={{ padding: 14, borderRadius: 12, border: '1px solid var(--b)', background: 'var(--sf)', marginBottom: 16 }}>
        <div style={{ fontSize: 11, fontWeight: 700, marginBottom: 4, color: 'var(--tx)' }}>Your cost rates ({currencySymbol})</div>
        <div style={{ fontSize: 10, color: 'var(--tx3)', marginBottom: 10 }}>
          Labour (daily, weekly or monthly) and electricity, saved for this factory. The CFO uses the same numbers.
        </div>
        {(selectedLocation === 'all' || !selectedLocation) && ratesNeedFactory ? (
          <div role="status" style={{ fontSize: 11, color: 'var(--tx2)' }}>Select a factory above to set its rates.</div>
        ) : (
          <>
            {!ratesConfigured && (
              <div role="status" style={{ fontSize: 11, color: 'var(--tx)', marginBottom: 10 }}>
                Not set yet. Labour and electricity are left out of cost until you enter your own rates.
              </div>
            )}
            <div style={{ marginBottom: 12 }}>
              <div style={{ fontSize: 10, color: 'var(--tx2)', marginBottom: 6 }}>Labour — what you pay your staff in total</div>
              <div role="group" aria-label="Labour pay period" style={{ display: 'flex', gap: 6, marginBottom: 8, flexWrap: 'wrap' }}>
                {([['day', 'Daily'], ['week', 'Weekly'], ['month', 'Monthly']] as const).map(([k, lbl]) => (
                  <button
                    key={k} type="button" onClick={() => setRateLabourPeriod(k)} aria-pressed={rateLabourPeriod === k}
                    style={{ minHeight: 36, padding: '0 14px', borderRadius: 9999, fontSize: 11, fontWeight: rateLabourPeriod === k ? 700 : 500, cursor: 'pointer', border: rateLabourPeriod === k ? `1.5px solid ${ACC}` : '1px solid var(--b)', background: rateLabourPeriod === k ? ACC_BG : 'var(--sf)', color: rateLabourPeriod === k ? ACC : 'var(--tx2)' }}
                  >{lbl}</button>
                ))}
              </div>
              <label htmlFor="rate-staff" style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 10, color: 'var(--tx2)', maxWidth: 260 }}>
                Labour per {rateLabourPeriod === 'day' ? 'day' : rateLabourPeriod === 'week' ? 'week' : 'month'} ({currencySymbol})
                <input
                  id="rate-staff" type="number" inputMode="decimal" min={0} value={rateStaff}
                  onChange={e => setRateStaff(e.target.value)}
                  style={{ minHeight: 40, padding: '0 10px', borderRadius: 8, border: '1px solid var(--b)', background: 'var(--ev)', color: 'var(--tx)', fontSize: 13 }}
                />
              </label>
              {Number(rateStaff) > 0 && (
                <div style={{ fontSize: 10, color: 'var(--tx3)', marginTop: 6 }}>
                  = {fmt(currencySymbol, Number(rateStaff) / LABOUR_DAYS[rateLabourPeriod])} per working day
                  {rateLabourPeriod === 'week' ? ' (÷ 6 days, Mon–Sat)' : rateLabourPeriod === 'month' ? ' (÷ 26 working days)' : ''}
                  {' · '}≈ {fmt(currencySymbol, (Number(rateStaff) / LABOUR_DAYS[rateLabourPeriod]) * 6)}/week · ≈ {fmt(currencySymbol, (Number(rateStaff) / LABOUR_DAYS[rateLabourPeriod]) * 26)}/month
                </div>
              )}
            </div>
            <div style={{ marginBottom: 12 }}>
              <div style={{ fontSize: 10, color: 'var(--tx2)', marginBottom: 6 }}>Cost cycle — the period each cost per {U.noun} is worked out over</div>
              <div role="group" aria-label="Cost cycle type" style={{ display: 'flex', gap: 6, marginBottom: 8, flexWrap: 'wrap' }}>
                {([['days', 'Last number of days'], ['range', 'Exact dates']] as const).map(([k, lbl]) => (
                  <button
                    key={k} type="button" onClick={() => setRateCycleMode(k)} aria-pressed={rateCycleMode === k}
                    style={{ minHeight: 36, padding: '0 14px', borderRadius: 9999, fontSize: 11, fontWeight: rateCycleMode === k ? 700 : 500, cursor: 'pointer', border: rateCycleMode === k ? `1.5px solid ${ACC}` : '1px solid var(--b)', background: rateCycleMode === k ? ACC_BG : 'var(--sf)', color: rateCycleMode === k ? ACC : 'var(--tx2)' }}
                  >{lbl}</button>
                ))}
              </div>
              {rateCycleMode === 'days' ? (
                <label htmlFor="rate-cycle-days" style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 10, color: 'var(--tx2)', maxWidth: 260 }}>
                  Days in the cycle (default {DEFAULT_CYCLE_DAYS})
                  <input
                    id="rate-cycle-days" type="number" inputMode="numeric" min={1} max={MAX_CYCLE_DAYS} value={rateCycleDays}
                    onChange={e => setRateCycleDays(e.target.value)}
                    style={{ minHeight: 40, padding: '0 10px', borderRadius: 8, border: '1px solid var(--b)', background: 'var(--ev)', color: 'var(--tx)', fontSize: 13 }}
                  />
                </label>
              ) : (
                <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                  {([['rate-cycle-from', 'From', rateCycleFrom, setRateCycleFrom], ['rate-cycle-to', 'To', rateCycleTo, setRateCycleTo]] as const).map(([id, label, val, set]) => (
                    <label key={id} htmlFor={id} style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 10, color: 'var(--tx2)' }}>
                      {label}
                      <input
                        id={id} type="date" value={val} onChange={e => set(e.target.value)}
                        style={{ minHeight: 40, padding: '0 10px', borderRadius: 8, border: '1px solid var(--b)', background: 'var(--ev)', color: 'var(--tx)', fontSize: 13 }}
                      />
                    </label>
                  ))}
                </div>
              )}
              <div style={{ fontSize: 10, color: 'var(--tx3)', marginTop: 6 }}>
                Now showing {cycleWin.from} to {cycleWin.to} ({cycleWin.days} days{chargedDays !== cycleWin.days ? `; ${chargedDays} charged — days before your first production are free` : ''}). Material, {U.plural} made, labour, electricity and overhead all use this same period. Save to apply.
              </div>
            </div>
            {P.defaultUnitLitres != null && (
              <div style={{ marginBottom: 12 }}>
                <label htmlFor="rate-unit" style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 10, color: 'var(--tx2)', maxWidth: 260 }}>
                  Pack size you sell (litres) — costs are worked out per {U.title}
                  <input
                    id="rate-unit" type="number" inputMode="decimal" min={0} step="any" value={rateUnitLitres}
                    onChange={e => setRateUnitLitres(e.target.value)}
                    style={{ minHeight: 40, padding: '0 10px', borderRadius: 8, border: '1px solid var(--b)', background: 'var(--ev)', color: 'var(--tx)', fontSize: 13 }}
                  />
                </label>
                <div style={{ fontSize: 10, color: 'var(--tx3)', marginTop: 4 }}>e.g. 20 for a jerrycan, 1 or 0.5 for a bottle. Save to apply.</div>
              </div>
            )}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 10 }}>
              {([
                ['rate-elec', 'Electricity per working day', rateElec, setRateElec],
                ['rate-bill', 'or monthly electricity bill', rateBill, setRateBill],
                ['rate-oh', 'Overhead per month (rent, repairs, filters…)', rateOverhead, setRateOverhead],
              ] as const).map(([id, label, val, set]) => (
                <label key={id} htmlFor={id} style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 10, color: 'var(--tx2)' }}>
                  {label}
                  <input
                    id={id} type="number" inputMode="decimal" min={0} value={val}
                    onChange={e => set(e.target.value)}
                    style={{ minHeight: 40, padding: '0 10px', borderRadius: 8, border: '1px solid var(--b)', background: 'var(--ev)', color: 'var(--tx)', fontSize: 13 }}
                  />
                </label>
              ))}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 10, flexWrap: 'wrap' }}>
              <button
                type="button" onClick={saveRates} disabled={ratesBusy}
                style={{ minHeight: 40, padding: '0 16px', borderRadius: 9999, border: 'none', background: ACC, color: '#fff', fontSize: 12, fontWeight: 600, cursor: ratesBusy ? 'default' : 'pointer', opacity: ratesBusy ? 0.6 : 1 }}
              >
                {ratesBusy ? 'Saving…' : ratesSaved ? 'Update rates' : 'Save rates'}
              </button>
              {ratesMsg && <span role="status" style={{ fontSize: 11, color: 'var(--tx2)' }}>{ratesMsg}</span>}
            </div>
            <div style={{ fontSize: 10, color: 'var(--tx3)', marginTop: 8 }}>
              A monthly bill is divided by 26 working days. If you fill both electricity boxes, the bill is used.
            </div>
          </>
        )}
      </div>

      {/* Real Operating Costs */}
      <div style={{ padding: 14, borderRadius: 12, border: `1px solid ${ACC_BORDER}`, background: ACC_BG, marginBottom: 16 }}>
        <div style={{ fontSize: 11, fontWeight: 700, marginBottom: 8, color: ACC }}>Operating Costs (per {U.title})</div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 12, fontSize: 10, color: 'var(--tx2)' }}>
          <div>
            <div style={{ marginBottom: 2, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              Staff
              {!isEditingStaffRate && (
                <button
                  type="button"
                  onClick={() => setIsEditingStaffRate(true)}
                  style={{ fontSize: 9, fontWeight: 600, color: ACC, background: 'none', border: 'none', cursor: 'pointer', padding: 0, textDecoration: 'underline' }}
                >
                  Edit rate
                </button>
              )}
              {!isEditingLabor && (
                <button
                  type="button"
                  onClick={() => setIsEditingLabor(true)}
                  style={{ fontSize: 9, fontWeight: 600, color: ACC, background: 'none', border: 'none', cursor: 'pointer', padding: 0, textDecoration: 'underline' }}
                >
                  {adhocLaborCost > 0 ? 'Edit ad-hoc' : '+ Ad-hoc labour'}
                </button>
              )}
            </div>
            {isEditingStaffRate ? (
              <div style={{ marginTop: 2, marginBottom: 6, display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ display: 'flex', gap: 10 }}>
                  <button
                    type="button"
                    onClick={() => setLaborRateMode('day')}
                    style={{ fontSize: 9, fontWeight: laborRateMode === 'day' ? 700 : 400, color: laborRateMode === 'day' ? ACC : 'var(--tx3)', background: 'none', border: 'none', cursor: 'pointer', padding: 0, textDecoration: laborRateMode === 'day' ? 'underline' : 'none' }}
                  >
                    Per day
                  </button>
                  <button
                    type="button"
                    onClick={() => setLaborRateMode('hour')}
                    style={{ fontSize: 9, fontWeight: laborRateMode === 'hour' ? 700 : 400, color: laborRateMode === 'hour' ? ACC : 'var(--tx3)', background: 'none', border: 'none', cursor: 'pointer', padding: 0, textDecoration: laborRateMode === 'hour' ? 'underline' : 'none' }}
                  >
                    Per hour
                  </button>
                </div>
                {laborRateMode === 'day' ? (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <span style={{ fontSize: 9, color: 'var(--tx3)' }}>KSh/day</span>
                    <input
                      type="number"
                      autoFocus
                      value={staffDayRate}
                      onChange={e => setStaffDayRate(Math.max(0, Number(e.target.value) || 0))}
                      style={{ width: 70, padding: '4px 6px', borderRadius: 6, border: `1px solid ${ACC_BORDER}`, background: 'var(--sf)', fontSize: 10, fontFamily: 'inherit' }}
                    />
                  </div>
                ) : (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <span style={{ fontSize: 9, color: 'var(--tx3)' }}>KSh/hour</span>
                    <input
                      type="number"
                      autoFocus
                      value={staffHourlyRate}
                      onChange={e => setStaffHourlyRate(Math.max(0, Number(e.target.value) || 0))}
                      style={{ width: 60, padding: '4px 6px', borderRadius: 6, border: `1px solid ${ACC_BORDER}`, background: 'var(--sf)', fontSize: 10, fontFamily: 'inherit' }}
                    />
                    <span style={{ fontSize: 9, color: 'var(--tx3)' }}>× hours/day</span>
                    <input
                      type="number"
                      value={staffHoursPerDay}
                      onChange={e => setStaffHoursPerDay(Math.max(0, Number(e.target.value) || 0))}
                      style={{ width: 44, padding: '4px 6px', borderRadius: 6, border: `1px solid ${ACC_BORDER}`, background: 'var(--sf)', fontSize: 10, fontFamily: 'inherit' }}
                    />
                  </div>
                )}
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <span style={{ fontSize: 9, color: 'var(--tx3)' }}>Days</span>
                  <input
                    type="number"
                    value={cycleWin.days}
                    onChange={e => setLaborDays(Number(e.target.value) || 1)}
                    style={{ width: 50, padding: '4px 6px', borderRadius: 6, border: `1px solid ${ACC_BORDER}`, background: 'var(--sf)', fontSize: 10, fontFamily: 'inherit' }}
                  />
                </div>
                <button
                  type="button"
                  onClick={() => setIsEditingStaffRate(false)}
                  style={{ alignSelf: 'flex-start', fontSize: 9, fontWeight: 600, color: ACC, background: 'none', border: 'none', cursor: 'pointer', padding: 0, textDecoration: 'underline' }}
                >
                  Done
                </button>
              </div>
            ) : (
              <div>
                {fmt(currencySymbol, effectiveStaffCostPerDay)}/day{laborRateMode === 'hour' ? ` (${fmt(currencySymbol, staffHourlyRate)}/hr × ${staffHoursPerDay}h)` : ''} × {fmtInt(laborDays)} day{laborDays === 1 ? '' : 's'}
              </div>
            )}
            {isEditingLabor ? (
              <div style={{ marginTop: 4, display: 'flex', alignItems: 'center', gap: 6 }}>
                <span style={{ fontSize: 9, color: 'var(--tx3)' }}>+ Ad-hoc labour (KSh)</span>
                <input
                  type="number"
                  autoFocus
                  value={adhocLaborCost}
                  onChange={e => setAdhocLaborCost(Math.max(0, Number(e.target.value) || 0))}
                  style={{ width: 70, padding: '4px 6px', borderRadius: 6, border: `1px solid ${ACC_BORDER}`, background: 'var(--sf)', fontSize: 10, fontFamily: 'inherit' }}
                />
                <button
                  type="button"
                  onClick={() => setIsEditingLabor(false)}
                  style={{ fontSize: 9, fontWeight: 600, color: ACC, background: 'none', border: 'none', cursor: 'pointer', padding: 0, textDecoration: 'underline' }}
                >
                  Done
                </button>
              </div>
            ) : adhocLaborCost > 0 ? (
              <div style={{ fontSize: 9, color: ACC, marginTop: 2 }}>+ {fmt(currencySymbol, adhocLaborCost)} ad-hoc labour added</div>
            ) : null}
            <div style={{ fontSize: 9, color: 'var(--tx3)', marginTop: 2 }}>≈ {fmt(currencySymbol, staffCostPerJerrycan)}/{U.noun}</div>
          </div>
          <div>
            <div style={{ marginBottom: 2, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 6 }}>
              Electricity
              {!isEditingElectricity && !isElectricityAmended && (
                <button
                  type="button"
                  onClick={() => { setIsEditingElectricity(true) }}
                  style={{ fontSize: 9, fontWeight: 600, color: ACC, background: 'none', border: 'none', cursor: 'pointer', padding: 0, textDecoration: 'underline' }}
                >
                  Edit
                </button>
              )}
            </div>
            {isElectricityAmended && !isEditingElectricity ? (
              <>
                <div style={{ fontSize: 13, fontWeight: 700, color: ACC }}>{fmt(currencySymbol, electricityOverride!)} <span style={{ fontSize: 9, fontWeight: 400, color: 'var(--tx3)' }}>manually set</span></div>
                <div style={{ display: 'flex', gap: 10, marginTop: 2 }}>
                  <button type="button" onClick={() => setIsEditingElectricity(true)} style={{ fontSize: 9, fontWeight: 600, color: ACC, background: 'none', border: 'none', cursor: 'pointer', padding: 0, textDecoration: 'underline' }}>Edit</button>
                  <button type="button" onClick={() => setElectricityOverride(null)} style={{ fontSize: 9, color: 'var(--tx3)', background: 'none', border: 'none', cursor: 'pointer', padding: 0, textDecoration: 'underline' }}>Reset to formula ({fmt(currencySymbol, formulaElectricity)})</button>
                </div>
              </>
            ) : isEditingElectricity ? (
              <div style={{ marginTop: 2, display: 'flex', alignItems: 'center', gap: 6 }}>
                <span style={{ fontSize: 9, color: 'var(--tx3)' }}>Actual cost (KSh)</span>
                <input
                  type="number"
                  autoFocus
                  value={electricityOverride ?? Math.round(formulaElectricity)}
                  onChange={e => setElectricityOverride(Math.max(0, Number(e.target.value) || 0))}
                  style={{ width: 80, padding: '4px 6px', borderRadius: 6, border: `1px solid ${ACC_BORDER}`, background: 'var(--sf)', fontSize: 10, fontFamily: 'inherit' }}
                />
                <button
                  type="button"
                  onClick={() => { if (electricityOverride == null) setElectricityOverride(Math.round(formulaElectricity)); setIsEditingElectricity(false) }}
                  style={{ fontSize: 9, fontWeight: 600, color: ACC, background: 'none', border: 'none', cursor: 'pointer', padding: 0, textDecoration: 'underline' }}
                >
                  Done
                </button>
              </div>
            ) : (
              !withMachines || electricityPerDayInput != null ? (
              <div>{fmt(currencySymbol, electricityCostPerDay)}/working day × {fmtInt(laborDays)} day{laborDays === 1 ? '' : 's'} <span style={{ color: 'var(--tx3)' }}>(your saved rate — change it under Your cost rates)</span></div>
              ) : (
              <div>
                {MACHINES.length} machines, {totalMachineKW.toFixed(1)} kW combined,{' '}
                {isEditingHours ? (
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <input
                      type="number"
                      autoFocus
                      min={0}
                      max={24}
                      step={0.5}
                      value={motorHoursPerDay}
                      onChange={e => setMotorHoursPerDay(Math.max(0, Math.min(24, Number(e.target.value) || 0)))}
                      style={{ width: 44, padding: '2px 5px', borderRadius: 6, border: `1px solid ${ACC_BORDER}`, background: 'var(--sf)', fontSize: 10, fontFamily: 'inherit' }}
                    />
                    h/day
                    <button
                      type="button"
                      onClick={() => setIsEditingHours(false)}
                      style={{ fontSize: 9, fontWeight: 600, color: ACC, background: 'none', border: 'none', cursor: 'pointer', padding: 0, textDecoration: 'underline' }}
                    >
                      Done
                    </button>
                  </span>
                ) : (
                  <>
                    {motorHoursPerDay}h/day
                    <button
                      type="button"
                      onClick={() => setIsEditingHours(true)}
                      style={{ fontSize: 9, fontWeight: 600, color: ACC, background: 'none', border: 'none', cursor: 'pointer', padding: '0 0 0 6px', textDecoration: 'underline' }}
                    >
                      Edit
                    </button>
                    {motorHoursPerDay !== DEFAULT_MOTOR_HOURS_PER_DAY && (
                      <button
                        type="button"
                        onClick={() => setMotorHoursPerDay(DEFAULT_MOTOR_HOURS_PER_DAY)}
                        style={{ fontSize: 9, color: 'var(--tx3)', background: 'none', border: 'none', cursor: 'pointer', padding: '0 0 0 8px', textDecoration: 'underline' }}
                      >
                        Reset
                      </button>
                    )}
                  </>
                )} @ {ELECTRICITY_RATE_PER_KWH} KSh/kWh × {fmtInt(laborDays)} day{laborDays === 1 ? '' : 's'} <span style={{ color: 'var(--tx3)' }}>(same cycle as Staff)</span>
              </div>
              )
            )}
            <div style={{ fontSize: 9, color: 'var(--tx3)', marginTop: 2 }}>≈ {fmt(currencySymbol, electricityCostPerJerrycan)}/{U.noun}</div>
          </div>
          <div>
            <div style={{ marginBottom: 2, fontWeight: 600 }}>{P.rawLabel}</div>
            <div>From intake_arrival prices{P.byproduct ? `, net of ${P.byproductNoun} value` : ''}</div>
            <div style={{ fontSize: 9, color: 'var(--tx3)', marginTop: 2 }}>{fmt(currencySymbol, totalMaterialCost)} across {fmtInt(jerrycansProduced)} {U.plural} (gross {fmt(currencySymbol, grossMaterialCost)}{P.byproduct ? <> less {fmt(currencySymbol, cakeCredit)} {P.byproductNoun} value</> : ''})</div>
          </div>
          <div>
            <div style={{ marginBottom: 2, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 6 }}>
              Overhead
              {!isEditingOverhead && (
                <button
                  type="button"
                  onClick={() => setIsEditingOverhead(true)}
                  style={{ fontSize: 9, fontWeight: 600, color: ACC, background: 'none', border: 'none', cursor: 'pointer', padding: 0, textDecoration: 'underline' }}
                >
                  Edit
                </button>
              )}
            </div>
            {isEditingOverhead ? (
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <span style={{ fontSize: 9, color: 'var(--tx3)' }}>{currencySymbol} per month</span>
                <input
                  type="number"
                  autoFocus
                  value={overheadOverride}
                  onChange={e => setOverheadOverride(Math.max(0, Number(e.target.value) || 0))}
                  style={{ width: 80, padding: '4px 6px', borderRadius: 6, border: `1px solid ${ACC_BORDER}`, background: 'var(--sf)', fontSize: 10, fontFamily: 'inherit' }}
                />
                <button
                  type="button"
                  onClick={() => setIsEditingOverhead(false)}
                  style={{ fontSize: 9, fontWeight: 600, color: ACC, background: 'none', border: 'none', cursor: 'pointer', padding: 0, textDecoration: 'underline' }}
                >
                  Done
                </button>
              </div>
            ) : (
              <div>{overheadOverride > 0 ? `${fmt(currencySymbol, overheadOverride)}/month ÷ ${WORKING_DAYS_PER_MONTH} working days` : 'Not set — enter your monthly overhead'}</div>
            )}
            <div style={{ fontSize: 9, color: 'var(--tx3)', marginTop: 2 }}>{fmt(currencySymbol, totalOverhead)} total{totalOverhead > 0 && jerrycansProduced > 0 ? ` (${fmt(currencySymbol, overheadPerJerrycan)}/${U.noun})` : ''}</div>
          </div>
          {P.byproduct && (
          <div>
            <div style={{ marginBottom: 2, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 6 }}>
              {P.byproductNoun[0].toUpperCase() + P.byproductNoun.slice(1)} Sale Price (per kg)
              {!isWastePriceAmended && (
                <button
                  type="button"
                  onClick={() => setWastagePriceOverride(computedWastePricePerKg)}
                  style={{ fontSize: 9, fontWeight: 600, color: ACC, background: 'none', border: 'none', cursor: 'pointer', padding: 0, textDecoration: 'underline' }}
                >
                  Edit
                </button>
              )}
            </div>
            {isWastePriceAmended ? (
              <>
                <input
                  type="number"
                  autoFocus
                  value={wastagePriceOverride ?? 0}
                  onChange={e => setWastagePriceOverride(Math.max(0, Number(e.target.value) || 0))}
                  style={{ width: 70, padding: '4px 6px', borderRadius: 6, border: `1px solid ${ACC_BORDER}`, background: 'var(--sf)', fontSize: 10, fontFamily: 'inherit' }}
                />
                <button
                  type="button"
                  onClick={() => setWastagePriceOverride(null)}
                  style={{ marginLeft: 6, fontSize: 9, color: 'var(--tx3)', background: 'none', border: 'none', cursor: 'pointer', padding: 0, textDecoration: 'underline' }}
                >
                  Reset to {usingActualWastePrice ? 'actual' : 'estimate'}
                </button>
                <div style={{ fontSize: 9, color: 'var(--tx3)', marginTop: 2 }}>
                  Manually set{usingActualWastePrice ? ` — actual avg is ${fmt(currencySymbol, actualWastePricePerKg)}` : ''}
                </div>
              </>
            ) : usingActualWastePrice ? (
              <>
                <div style={{ fontSize: 13, fontWeight: 700, color: GREEN }}>{fmt(currencySymbol, actualWastePricePerKg)}</div>
                <div style={{ fontSize: 9, color: 'var(--tx3)', marginTop: 2 }}>Actual avg from {fmtInt(wastageSoldQty)}kg sold via dispatch</div>
              </>
            ) : (
              <>
                <input
                  type="number"
                  value={wastagePerUnitCost}
                  onChange={e => setWastagePerUnitCost(Math.max(0, Number(e.target.value) || 0))}
                  style={{ width: 70, padding: '4px 6px', borderRadius: 6, border: `1px solid ${ACC_BORDER}`, background: 'var(--sf)', fontSize: 10, fontFamily: 'inherit' }}
                />
                <div style={{ fontSize: 9, color: 'var(--tx3)', marginTop: 2 }}>Estimate — no wastage sold yet (default 30 KSh/kg)</div>
              </>
            )}
          </div>
          )}
        </div>
      </div>

      {/* KPIs */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 12, marginBottom: 20 }}>
        <KpiCard
          label={`Cost per ${U.title}`}
          value={dayCanEquivalents > 0 ? fmt(currencySymbol, dayCostPerJerrycan) : '—'}
          sub={dayCanEquivalents > 0
            ? `≈${fmtInt(Math.round(dayCanEquivalents))} ${U.plural} made${dayJerrycansProduced > 0 ? ` · ${fmtInt(dayJerrycansProduced)} packaged` : ''} · ${costingDayLabel.toLowerCase()}`
            : `No output logged — ${costingDayLabel.toLowerCase()}`}
          accent={ACC}
          headerRight={
            <DaySwitcher
              label={costingDayLabel}
              loading={dayLoading}
              nextDisabled={costingDay === todayNairobi}
              onPrev={() => setCostingDay(d => shiftDayKey(d, -1))}
              onNext={() => setCostingDay(d => shiftDayKey(d, 1))}
            />
          }
          chart={dayCanEquivalents > 0 ? [
            { label: 'Material', raw: dayMaterialPerCan, color: ACC },
            { label: 'Labour', raw: dayLaborPerCan, color: '#34d399' },
            { label: 'Electricity', raw: dayElectricityPerCan, color: '#fbbf24' },
            { label: 'Overhead', raw: overheadPerJerrycan, color: '#a855f7' },
          ] : undefined}
          breakdown={dayCanEquivalents > 0 ? [
            { label: P.byproduct ? `Material (net of ${P.byproductNoun})` : 'Material', value: `${fmt(currencySymbol, dayMaterialPerCan)}/${U.noun}` },
            { label: 'Labour', value: `${fmt(currencySymbol, dayLaborPerCan)}/${U.noun}` },
            { label: 'Electricity', value: `${fmt(currencySymbol, dayElectricityPerCan)}/${U.noun}` },
            { label: 'Overhead', value: `${fmt(currencySymbol, overheadPerJerrycan)}/${U.noun} (lifetime avg)` },
            { label: `Cost per ${U.noun}`, value: fmt(currencySymbol, dayCostPerJerrycan), strong: true },
          ] : [
            { label: 'Output', value: `0 ${U.plural}` },
          ]}
          breakdownNote={dayCanEquivalents > 0
            ? `${costingDayLabel} · the day's material, labour and electricity ÷ ≈${fmtInt(Math.round(dayCanEquivalents))} ${U.plural} made that day${P.kind === 'oil' && unitLitres ? ` (oil kg ÷ ${oilKgPerUnit(unitLitres).toFixed(1)}kg per ${U.title})` : P.kind === 'liquid' && unitLitres ? ` (litres ÷ ${unitLitres}L per ${U.noun})` : ''}, so it doesn't depend on when packing was logged.${P.byproduct ? ` Material is net of the ${P.byproductNoun} value.` : ''} Overhead shows the lifetime average per ${U.noun}.`
            : `No output logged for ${costingDayLabel.toLowerCase()}. Use ‹ to check an earlier day.`
          }
        />
        <KpiCard
          label={tc('pos_factory.totalProductionCost')} value={fmt(currencySymbol, totalProductionCost)} sub={`${fmtInt(jerrycansProduced)} ${U.plural} produced`} accent="var(--tx)"
          chart={[
            { label: 'Material', raw: totalMaterialCost, color: ACC },
            { label: 'Labour', raw: totalLabor, color: '#34d399' },
            { label: 'Electricity', raw: totalElectricity, color: '#fbbf24' },
            { label: 'Overhead', raw: totalOverhead, color: '#a855f7' },
          ]}
          breakdown={[
            { label: 'Material', value: fmt(currencySymbol, totalMaterialCost) },
            { label: 'Labour', value: fmt(currencySymbol, totalLabor) },
            { label: 'Electricity', value: fmt(currencySymbol, totalElectricity) },
            { label: 'Overhead', value: fmt(currencySymbol, totalOverhead) },
            { label: 'Total', value: fmt(currencySymbol, totalProductionCost), strong: true },
          ]}
          breakdownNote={`${P.byproduct ? `Material is net of the ${P.byproductNoun} value; l` : 'L'}abour uses your saved rate over the billing cycle.`}
        />
        <KpiCard
          label={tc('pos_factory.materialCostLabel')} value={fmt(currencySymbol, totalMaterialCost)} sub={P.byproduct ? `Net of ${P.byproductNoun} value` : 'Gross input cost'} accent="#3b82f6"
          chart={[
            { label: 'Net material', raw: totalMaterialCost, color: '#3b82f6' },
            { label: 'By-product value credited', raw: cakeCredit, color: GREEN },
          ]}
          breakdown={[
            { label: 'Raw intake (all)', value: `${fmtInt(intakeQtyTotal)}kg` },
            { label: 'Avg. price/kg', value: `${fmt(currencySymbol, avgSeedCostPerKg)}/kg` },
            { label: 'Gross material cost', value: fmt(currencySymbol, grossMaterialCost) },
            { label: `Less ${P.byproductNoun} value`, value: `− ${fmt(currencySymbol, cakeCredit)}` },
            { label: 'Net material cost', value: fmt(currencySymbol, totalMaterialCost), strong: true },
          ]}
          breakdownNote={`Price from intake_arrival captures.${P.byproduct ? ` ${P.byproductNoun[0].toUpperCase()}${P.byproductNoun.slice(1)} is a by-product of the same input, so its value (sold + in stock) is credited against cost rather than removing material.` : ""}`}
        />
        <KpiCard
          label="Labor Cost" value={fmt(currencySymbol, totalLabor)} sub={`${fmt(currencySymbol, staffCostPerJerrycan)}/${U.noun}`} accent="#60a5fa"
          chart={adhocLaborCost > 0 ? [
            { label: 'Base', raw: laborDays * effectiveStaffCostPerDay, color: '#60a5fa' },
            { label: 'Ad-hoc', raw: adhocLaborCost, color: '#f59e0b' },
          ] : undefined}
          breakdown={[
            { label: 'Days', value: `${fmtInt(laborDays)} days` },
            { label: 'Rate', value: laborRateMode === 'hour' ? `${fmt(currencySymbol, staffHourlyRate)}/hr × ${staffHoursPerDay}h/day` : `${fmt(currencySymbol, effectiveStaffCostPerDay)}/day` },
            { label: 'Base labor', value: fmt(currencySymbol, laborDays * effectiveStaffCostPerDay) },
            ...(adhocLaborCost > 0 ? [{ label: '+ Ad-hoc labour', value: fmt(currencySymbol, adhocLaborCost) }] : []),
            { label: 'Total', value: fmt(currencySymbol, totalLabor), strong: true },
          ]}
          breakdownNote="Days is a fixed figure (defaults to 28) that you set yourself — not auto-counted from logged activity. Edit the rate, mode, or day count from the Staff field above."
        />
        <KpiCard
          label="Electricity Cost" value={fmt(currencySymbol, totalElectricity)} sub={isElectricityAmended ? `${fmt(currencySymbol, electricityCostPerJerrycan)}/${U.noun} · manually set` : withMachines && electricityPerDayInput == null ? `${fmt(currencySymbol, electricityCostPerJerrycan)}/${U.noun} @ ${motorHoursPerDay}h/day` : `${fmt(currencySymbol, electricityCostPerJerrycan)}/${U.noun}`} accent="#fbbf24"
          chart={isElectricityAmended ? [
            { label: 'Formula est.', raw: formulaElectricity, color: '#94a3b8' },
            { label: 'Manually set', raw: electricityOverride!, color: '#fbbf24' },
          ] : undefined}
          chartMode="compare"
          breakdown={isElectricityAmended ? [
            { label: 'Formula estimate', value: fmt(currencySymbol, formulaElectricity) },
            { label: 'Manually set to', value: fmt(currencySymbol, electricityOverride!), strong: true },
          ] : [
            ...MACHINES.map(m => ({ label: m.name, value: `${m.kw.toFixed(2)} kW` })),
            { label: 'Combined', value: `${totalMachineKW.toFixed(2)} kW`, strong: true },
            { label: 'Hours/day', value: `${motorHoursPerDay}h` },
            { label: 'Rate', value: `${ELECTRICITY_RATE_PER_KWH} KSh/kWh` },
            { label: 'Cost/day', value: fmt(currencySymbol, electricityCostPerDay) },
            { label: 'Days', value: `${fmtInt(laborDays)} days` },
            { label: 'Total', value: fmt(currencySymbol, totalElectricity), strong: true },
          ]}
          breakdownNote={isElectricityAmended ? "Overridden — click Edit on the Electricity card above to change or reset." : `Assumes the motor runs ${motorHoursPerDay}h over the same ${fmtInt(laborDays)}-day cycle as Staff above — click Edit next to the hours to correct that, Edit on the Staff card to change the day count, or Edit on the Electricity card to override the total cost directly.`}
        />
        <KpiCard
          label="Overhead Cost" value={fmt(currencySymbol, totalOverhead)} sub={totalOverhead > 0 ? `${fmt(currencySymbol, overheadPerJerrycan)}/${U.noun}` : "Not set — defaults to KSh0"} accent="#a855f7"
          breakdown={[
            { label: 'Overhead', value: fmt(currencySymbol, totalOverhead), strong: true },
            { label: `Per ${U.noun}`, value: `${fmt(currencySymbol, overheadPerJerrycan)}/${U.noun}` },
          ]}
          breakdownNote="No formula behind this — oil changes, filters, maintenance, and misc equipment costs aren't tracked as captures, so this stays KSh0 until you enter a real number below."
        />
        {P.byproduct && (<>
        <KpiCard
          label="Wastage Sale Value (in stock)" value={fmt(currencySymbol, wasteSaleValue)} sub={`${fmtInt(wastageInStockQty)}kg unsold @ ${isWastePriceAmended ? 'amended' : usingActualWastePrice ? 'actual' : 'estimated'} ${fmt(currencySymbol, effectiveWastePricePerKg)}/kg`} accent={GREEN}
          chart={[
            { label: 'In stock', raw: wastageInStockQty, color: GREEN },
            { label: 'Already sold', raw: wastageSoldQty, color: '#94a3b8' },
          ]}
          breakdown={[
            { label: 'Total cake', value: `${fmtInt(cakeQtyTotal)}kg` },
            { label: 'Already sold', value: `${fmtInt(wastageSoldQty)}kg` },
            { label: 'In stock', value: `${fmtInt(wastageInStockQty)}kg` },
            { label: 'Price/kg', value: `${fmt(currencySymbol, effectiveWastePricePerKg)}/kg` },
            { label: 'Sale value', value: fmt(currencySymbol, wasteSaleValue), strong: true },
          ]}
        />
        <KpiCard
          label="Cake vs Real Losses"
          value={`${netWastagePosition >= 0 ? '+' : '−'}${fmt(currencySymbol, Math.abs(netWastagePosition))}`}
          sub={netWastagePosition >= 0 ? 'Cake value outweighs real losses' : 'Real losses exceed cake value'}
          accent={netWastagePosition >= 0 ? GREEN : RED}
          chart={[
            { label: 'Real losses', raw: wastageCostTotal, color: RED },
            { label: 'Revenue recovered', raw: wasteSaleRevenue, color: GREEN },
            { label: 'Value in stock', raw: wasteSaleValue, color: '#94a3b8' },
          ]}
          chartMode="compare"
          breakdown={[
            { label: 'Material actually lost', value: `− ${fmt(currencySymbol, wastageCostTotal)}` },
            { label: 'Revenue recovered (sold)', value: `+ ${fmt(currencySymbol, wasteSaleRevenue)}` },
            { label: 'Value in stock (unsold)', value: `+ ${fmt(currencySymbol, wasteSaleValue)}` },
            { label: 'Net position', value: `${netWastagePosition >= 0 ? '+' : '−'}${fmt(currencySymbol, Math.abs(netWastagePosition))}`, strong: true },
          ]}
          breakdownNote={`Real losses are wastage that isn't ${P.byproductNoun} (spilled or rejected material). ${P.byproductNoun[0].toUpperCase()}${P.byproductNoun.slice(1)} is not a loss — its value is already credited against Material Cost.`}

        />
        </>)}
      </div>

      {/* Material cost breakdown pie */}
      <Section title={tc('pos_factory.costComponentBreakdown')}>
        <PieChart slices={pieSlices} currencySymbol={currencySymbol} />
      </Section>

      {/* Cost per unit trend */}
      <Section title={tc('pos_factory.costPerUnitTrend')}>
        {costTrend.length === 0 ? (
          <div style={{ fontSize: 11, color: 'var(--tx3)' }}>{tc('pos_factory.noTrendData')}</div>
        ) : (
          <LineChart points={costTrend} color={ACC} yLabel={tc('pos_factory.costPerUnitLabel', { symbol: currencySymbol })} formatY={(n) => fmt(currencySymbol, n)} />
        )}
      </Section>

      {excludedOutputUnits.count > 0 && (
        <div style={{ fontSize: 10, color: 'var(--tx3)', marginBottom: 8 }}>
          Note: {excludedOutputUnits.count} output record{excludedOutputUnits.count === 1 ? '' : 's'} ({fmtInt(excludedOutputUnits.qty)} units logged in an unrecognised unit such as pcs/200g) are excluded from the two tables below until corrected in the Production log.
        </div>
      )}

      {/* Standard vs Actual */}
      <Section title={tc('pos_factory.stdVsActualTitle')}>
        {stdVsActual.length === 0 ? (
          <div style={{ fontSize: 11, color: 'var(--tx3)' }}>{tc('pos_factory.noMaterialCostData')}</div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 560 }}>
              <thead><tr>
                <Th label={tc('pos_factory.colProduct')} /><Th label={tc('pos_factory.colStandardSellRef')} align="right" /><Th label={tc('pos_factory.colActualPerUnit')} align="right" /><Th label={tc('pos_factory.colVariance')} align="right" />
              </tr></thead>
              <tbody>
                {stdVsActual.map(r => (
                  <tr key={r.product}>
                    <td style={{ ...tdStyle, fontWeight: 600 }}>{r.product}</td>
                    <td style={{ ...tdStyle, textAlign: 'right' }}>{r.standard > 0 ? fmt(currencySymbol, r.standard) : '—'}</td>
                    <td style={{ ...tdStyle, textAlign: 'right' }}>{fmt(currencySymbol, r.actualPerUnit)}</td>
                    <td style={{ ...tdStyle, textAlign: 'right', fontWeight: 700, color: r.standard === 0 ? 'var(--tx3)' : r.variance <= 0 ? GREEN : RED }}>
                      {r.standard === 0 ? '—' : `${r.variance > 0 ? '+' : ''}${fmt(currencySymbol, r.variance)}`}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>

      {/* Margin analysis */}
      <Section title={tc('pos_factory.marginAnalysisTitle')}>
        {margins.length === 0 ? (
          <div style={{ fontSize: 11, color: 'var(--tx3)' }}>{tc('pos_factory.noMarginData')}</div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 560 }}>
              <thead><tr>
                <Th label={tc('pos_factory.colProduct')} /><Th label={tc('pos_factory.colFullCostPerUnit')} align="right" /><Th label={tc('pos_factory.colSellingPrice')} align="right" /><Th label={tc('pos_factory.colMargin')} align="right" />
              </tr></thead>
              <tbody>
                {margins.map(r => (
                  <tr key={r.product}>
                    <td style={{ ...tdStyle, fontWeight: 600 }}>{r.product}</td>
                    <td style={{ ...tdStyle, textAlign: 'right' }}>
                      {fmt(currencySymbol, r.fullCost)}
                      {r.fullCostIsMaterialOnly && <span title="Material cost only — labor/electricity/overhead aren't allocated per unit for bulk (non-jerrycan) product yet" style={{ marginLeft: 4, color: 'var(--tx3)', cursor: 'help' }}>*</span>}
                    </td>
                    <td style={{ ...tdStyle, textAlign: 'right' }}>{r.hasSell ? fmt(currencySymbol, r.sell) : '—'}</td>
                    <td style={{ ...tdStyle, textAlign: 'right', fontWeight: 700, color: !r.hasSell ? 'var(--tx3)' : r.margin >= 30 ? GREEN : r.margin >= 0 ? AMBER : RED }}>
                      {r.hasSell ? pct(r.margin) : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {margins.some(r => r.fullCostIsMaterialOnly) && (
              <div style={{ fontSize: 10, color: 'var(--tx3)', marginTop: 6 }}>* Material cost only — labour, electricity and overhead are allocated per {U.noun}, so they're only added for {U.noun}-denominated rows.</div>
            )}
          </div>
        )}
      </Section>

      {/* Cost notes */}
      <div style={{ padding: 16, borderRadius: 12, border: '1px dashed var(--b)', background: 'var(--ev)', textAlign: 'center' }}>
        <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--tx2)', marginBottom: 4 }}>Cost Per {U.title}</div>
        <div style={{ fontSize: 10, color: 'var(--tx3)', maxWidth: 500, margin: '0 auto', lineHeight: 1.5 }}>
          <div>Material cost from intake_arrival captures; electricity allocated based on actual {U.title} output. Labour is included at your saved rate{P.byproduct ? `; ${P.byproductNoun} value is credited against material` : ''}.</div>
          <div style={{ marginTop: 8 }}>Overhead (rent, repairs, oil changes, filters, water, security) is {currencySymbol}0 until you enter a monthly amount — edit it in Operating Costs above. It is spread per working day, like labour and electricity.</div>
          <div style={{ marginTop: 8 }}>Everything on this page is an all-time average. Use the ‹ › switcher on the Cost per {U.title} card above (and in its breakdown) to see one specific day instead.</div>
          <div style={{ marginTop: 8, fontSize: 9, fontStyle: 'italic' }}>Total {U.title} produced: {fmtInt(jerrycansProduced)}</div>
        </div>
      </div>
    </div>
  )
}
