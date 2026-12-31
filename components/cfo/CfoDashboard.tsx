'use client'
import { useState, useEffect, useCallback } from 'react'
import { useLang } from '@/components/LanguageProvider'
import { readSubParam, type VoiceSubroute } from '@/lib/voiceDiscovery'
import PeriodSelector from './PeriodSelector'
import FinancialSnapshot from './FinancialSnapshot'
import RevenueTrendChart from './RevenueTrendChart'
import CashFlowCountdown from '@/components/intelligence/CashFlowCountdown'
import SupplierBrief from '@/components/intelligence/SupplierBrief'
import PriceSensitivity from '@/components/intelligence/PriceSensitivity'
import CfoForecasts from './CfoForecasts'
import CostBreakdown from './CostBreakdown'
import InventoryFinance from './InventoryFinance'
import TaxEstimator from './TaxEstimator'
import KpiScorecard from './KpiScorecard'
import ReceivablesTracker from './ReceivablesTracker'
import CreditReadiness from './CreditReadiness'
import WorkingCapitalCycle from './WorkingCapitalCycle'
import WeeklyCfoDigest from './WeeklyCfoDigest'
import CfoReportExport from './CfoReportExport'
import SourceBreakdown from './SourceBreakdown'
import CfoAiInsight from './CfoAiInsight'
import LogisticsOverview from './LogisticsOverview'
import PnlStatement from './PnlStatement'
import EbitdaValuation from './EbitdaValuation'
import MarginAnalysis from './MarginAnalysis'
import CashFlowStatement from './CashFlowStatement'
import RollingCashForecast from './RollingCashForecast'
import ContributionMarginWaterfall from './ContributionMarginWaterfall'
import BudgetVsActual from './BudgetVsActual'
import ExpensesTab from './ExpensesTab'
import ReceiptScanner from './ReceiptScanner'
import HiringSimulator from './HiringSimulator'
import DynamicBreakEven from './DynamicBreakEven'
import ExitReadiness from './ExitReadiness'
import IndustryBenchmarks from './IndustryBenchmarks'
import UnitEconomics from './UnitEconomics'
import ChurnAnalytics from './ChurnAnalytics'
import FinancingReadiness from './FinancingReadiness'
import ThreeWayForecast from './ThreeWayForecast'
import RecoveredRevenue from './RecoveredRevenue'
import SegmentSwitcher, { type CfoSegment, type CfoFactory } from './SegmentSwitcher'
import { FactoryCostNotes, type SegmentInfo } from './FactoryCostNotes'
import { loadCostConfig, sumFixed } from './CostConfigDrawer'

interface SnapshotData {
  period: { start: string; end: string; compStart: string; compEnd: string; key: string }
  currency_symbol: string
  country_code?: string | null
  segment?: SegmentInfo
  factories?: CfoFactory[]
  kpis: any[]
  alerts: any[]
  chart: any[]
  totals: {
    revenue: number
    cogs: number
    gross_profit: number
    fixed_costs: number
    net_profit: number
    gross_margin_pct: number
    net_margin_pct: number
  }
  comparison: {
    revenue: number
    cogs: number
    gross_profit: number
    net_profit: number
    gross_margin_pct: number
  }
  inventory: {
    total_products: number
    low_or_oos: number
    stockout_rate: number
    value_at_cost: number
    value_at_retail: number
  }
  cash: {
    balance: number
    monthly_fixed: number
    monthly_fixed_total: number   // overhead + tracked expenses (true burn rate)
    tracked_expenses_total: number
    runway_months: number | null
    runway_status: string
    daily_net_burn: number
  }
  data_quality: { days_with_data: number; has_ecommerce: boolean; has_pos: boolean; has_shipments?: boolean }
  source_breakdown?: Array<{
    source: string; label: string; revenue: number; cogs: number
    gross_profit: number; margin_pct: number; orders: number; pct_of_total: number
  }>
  logistics?: {
    in_transit_count: number; in_transit_value: number
    delayed_count: number; delayed_value: number
    at_risk_count: number; financing_cost: number; avg_delivery_days: number
  }
  receivables_summary?: {
    total_receivables: number; total_payables: number; overdue_receivables: number
  }
  pnl_by_source?: Array<{
    source: string; label: string; revenue: number; cogs: number
    gross_profit: number; margin_pct: number; orders: number; pct_of_total: number
  }>
  pnl_monthly?: Array<{
    month: string; revenue: number; cogs: number; fixed: number; net: number
    gross_margin_pct: number; net_margin_pct: number
  }>
  margin_by_product?: Array<{
    name: string; category: string; revenue: number; cogs: number
    margin_pct: number; units: number; contribution: number
  }>
  margin_by_channel?: Array<{
    source: string; label: string; revenue: number; cogs: number
    gross_profit: number; margin_pct: number; orders: number; pct_of_total: number
  }>
  receivables_aging?: {
    current: number; overdue_30: number; overdue_60: number; overdue_90: number
  }
  daily_cashflow?: Array<{
    date: string; inflow: number; outflow: number; net: number
  }>
}

const SUB_TAB_IDS = [
  'dashboard', 'pnl', 'cashflow', 'margins', 'inventory', 'receivables',
  'expenses', 'budget', 'forecasts', 'tax', 'reports',
] as const

type SubTab = typeof SUB_TAB_IDS[number]

// ── Voice-nav self-declaration (see lib/voiceDiscovery.ts for the convention) ──
// One English label/description per sub-tab, consumed at BUILD TIME by
// scripts/generate-voice-routes.mjs to fold these into lib/voiceRoutes.ts.
// This is intentionally a fully LITERAL array (no .map()/function calls) so the
// generator can statically extract it via regex + sandboxed eval without
// executing this component or resolving SUB_TAB_IDS/tc() at build time.
// User-facing tab labels still come from buildSubTabs()/tc() below — these
// English strings are ONLY for the voice-nav manifest and its auto-translation.
// All CFO sub-tabs sit behind the same 'business' plan gate as the parent
// 'cfo' tab on the intelligence page, so each entry is marked locked: true
// (informational only — see lib/voiceDiscovery.ts: locked does not affect
// whether Groq may classify a command to this route).
export const VOICE_SUBROUTES: VoiceSubroute[] = [
  { path: '/intelligence?tab=cfo&sub=dashboard', label: 'CFO Dashboard', description: 'Open the CFO financial dashboard overview', locked: true },
  { path: '/intelligence?tab=cfo&sub=pnl', label: 'P&L Statement', description: 'View the profit and loss statement', locked: true },
  { path: '/intelligence?tab=cfo&sub=cashflow', label: 'Cash Flow', description: 'View cash flow and runway', locked: true },
  { path: '/intelligence?tab=cfo&sub=margins', label: 'Margins', description: 'View profit margin analysis', locked: true },
  { path: '/intelligence?tab=cfo&sub=inventory', label: 'Inventory Finance', description: 'View inventory value and finance details', locked: true },
  { path: '/intelligence?tab=cfo&sub=receivables', label: 'Receivables', description: 'View receivables and payables tracker', locked: true },
  { path: '/intelligence?tab=cfo&sub=expenses', label: 'Expenses', description: 'View and log business expenses', locked: true },
  { path: '/intelligence?tab=cfo&sub=budget', label: 'Budget vs Actual', description: 'Compare budget against actual spend', locked: true },
  { path: '/intelligence?tab=cfo&sub=forecasts', label: 'CFO Forecasts', description: 'View financial forecasts and hiring simulator', locked: true },
  { path: '/intelligence?tab=cfo&sub=tax', label: 'Tax Estimator', description: 'Estimate tax and compliance obligations', locked: true },
  { path: '/intelligence?tab=cfo&sub=reports', label: 'CFO Reports', description: 'Open CFO board pack and report exports', locked: true },
]

// Dev-time drift guard: VOICE_SUBROUTES is deliberately hand-written as a
// separate literal array (not derived from SUB_TAB_IDS, see comment above), so
// this just warns if someone adds/renames a tab in one place and forgets the
// other — it never throws and has no effect in production.
if (process.env.NODE_ENV !== 'production' && VOICE_SUBROUTES.length !== SUB_TAB_IDS.length) {
  console.warn('CfoDashboard: VOICE_SUBROUTES and SUB_TAB_IDS have drifted out of sync')
}

const buildSubTabs = (tc: (k: string, vars?: Record<string, string | number>) => string): { id: SubTab; label: string }[] => [
  { id: 'dashboard', label: tc('cfo_dashboard.tab_dashboard') },
  { id: 'pnl', label: tc('cfo_dashboard.tab_pnl') },
  { id: 'cashflow', label: tc('cfo_dashboard.tab_cashflow') },
  { id: 'margins', label: tc('cfo_dashboard.tab_margins') },
  { id: 'inventory', label: tc('cfo_dashboard.tab_inventory') },
  { id: 'receivables', label: tc('cfo_dashboard.tab_receivables') },
  { id: 'expenses', label: tc('cfo_dashboard.tab_expenses') },
  { id: 'budget', label: tc('cfo_dashboard.tab_budget') },
  { id: 'forecasts', label: tc('cfo_dashboard.tab_forecasts') },
  { id: 'tax', label: tc('cfo_dashboard.tab_tax') },
  { id: 'reports', label: tc('cfo_dashboard.tab_reports') },
]

// Sub-tabs an investor (readOnly) may open — everything else stays owner/team only.
const READ_ONLY_TABS: SubTab[] = ['dashboard', 'pnl', 'reports']

interface Props {
  onAsk?: (prompt: string) => void
  /** Investor view: Dashboard / P&L / Reports only, no Ask-AI, no writes, no extra APIs. */
  readOnly?: boolean
}

export default function CfoDashboard({ onAsk: onAskProp, readOnly = false }: Props) {
  const { tc } = useLang()
  const onAsk = readOnly ? undefined : onAskProp
  // Tabs an investor can never open still type-require a handler.
  const ownerAsk = onAsk ?? (() => {})
  const subTabs = buildSubTabs(tc).filter(t => !readOnly || READ_ONLY_TABS.includes(t.id))
  const [subTab, setSubTab] = useState<SubTab>('dashboard')
  const [period, setPeriod] = useState('this_month')
  const [segment, setSegment] = useState<CfoSegment>({ key: 'all', factoryId: null })
  // Keep the switcher visible while a segment is loading / when a segment has no data
  const [factories, setFactories] = useState<CfoFactory[]>([])
  const [data, setData] = useState<SnapshotData | null>(null)
  const [loading, setLoading] = useState(true)
  const [recTotals, setRecTotals] = useState<{ receivables: number; payables: number }>({ receivables: 0, payables: 0 })
  const [quickScanOpen, setQuickScanOpen] = useState(false)

  const fetchData = useCallback((p: string, seg: CfoSegment) => {
    setLoading(true)
    const cfg = loadCostConfig()
    const fixedTotal = sumFixed(cfg)
    const url = `/api/cfo/snapshot?period=${p}` +
      (seg.key !== 'all' ? `&segment=${seg.key}` : '') +
      (seg.factoryId ? `&factory=${encodeURIComponent(seg.factoryId)}` : '') +
      (cfg.cashBalance > 0 ? `&cash_balance=${cfg.cashBalance}` : '') +
      (fixedTotal > 0 ? `&monthly_fixed_costs=${fixedTotal}` : '')
    fetch(url)
      .then(r => r.ok ? r.json() : null)
      .then(d => { setData(d); if (d?.factories) setFactories(d.factories) })
      .catch(() => setData(null))
      .finally(() => setLoading(false))
  }, [])

  useEffect(() => { fetchData(period, segment) }, [period, segment, fetchData])

  // Restore sub-tab from ?sub= on mount — this is the read-side of the
  // voice-nav convention documented in lib/voiceDiscovery.ts: voice-nav (or a
  // deep link) navigates to e.g. /intelligence?tab=cfo&sub=expenses, and this
  // reads that param back into local state using the same VOICE_SUBROUTES ids.
  useEffect(() => {
    const fromUrl = readSubParam(window.location.search, SUB_TAB_IDS, 'dashboard')
    setSubTab(readOnly && !READ_ONLY_TABS.includes(fromUrl) ? 'dashboard' : fromUrl)
  }, [readOnly])

  const changePeriod = (p: string) => {
    setPeriod(p)
  }

  // Sets the sub-tab AND keeps ?sub= in the URL in sync, so a manual tab click
  // and a voice-nav landing both leave the URL in the same consistent,
  // bookmarkable/shareable state.
  const changeSubTab = (id: SubTab) => {
    if (readOnly && !READ_ONLY_TABS.includes(id)) return
    setSubTab(id)
    const url = new URL(window.location.href)
    url.searchParams.set('sub', id)
    window.history.replaceState(null, '', url)
  }

  const sym = data?.currency_symbol || '$'
  const countryCode = data?.country_code || null

  const fmtCurrency = (n: number) => {
    if (Math.abs(n) >= 1_000_000) return `${sym}${(n / 1_000_000).toFixed(1)}M`
    if (Math.abs(n) >= 1_000) return `${sym}${(n / 1_000).toFixed(0)}K`
    return `${sym}${Math.round(n).toLocaleString()}`
  }

  const pctChange = (curr: number, prev: number) =>
    prev > 0 ? Math.round(((curr - prev) / prev) * 100) : null

  return (
    <div style={{ maxWidth: 760 }}>
      {/* Header */}
      <div style={{ marginBottom: 16 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
          <div>
            <div style={{ fontFamily: 'var(--font-sora)', fontSize: 16, fontWeight: 700, marginBottom: 2 }}>{tc('cfo_dashboard.title')}</div>
            <div style={{ fontSize: 11, color: 'var(--tx3)' }}>{tc('cfo_dashboard.subtitle')}</div>
          </div>
          {!loading && data?.totals && data.totals.revenue > 0 && (
            <button
              onClick={() => {
                changeSubTab('reports')
                // The Export button lives in the persistent header above the
                // sub-tab content, so switching tabs alone is easy to miss if
                // the user was scrolled deep into a long tab (e.g. Forecasts)
                // — jump to top so the new Reports content is visible.
                window.scrollTo({ top: 0, behavior: 'smooth' })
              }}
              style={{
                display: 'flex', alignItems: 'center', gap: 5,
                fontSize: 11, color: '#6366F1', background: 'rgba(99,102,241,.08)',
                border: 'none', borderRadius: 7, padding: '6px 12px',
                cursor: 'pointer', fontWeight: 600, fontFamily: 'inherit',
              }}
            >
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
                <path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4M7 10l5 5 5-5M12 15V3" />
              </svg>
              {tc('cfo_dashboard.export_report')}
            </button>
          )}
        </div>

        {/* Sub-tab navigation */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 2, marginBottom: 12, overflowX: 'auto', WebkitOverflowScrolling: 'touch', scrollbarWidth: 'none' }}>
          {subTabs.map(t => (
            <button
              key={t.id}
              onClick={() => changeSubTab(t.id)}
              style={{
                padding: '6px 12px', borderRadius: 7,
                border: 'none',
                background: subTab === t.id ? 'rgba(99,102,241,.1)' : 'transparent',
                color: subTab === t.id ? '#6366F1' : 'var(--tx3)',
                fontSize: 12, fontWeight: subTab === t.id ? 600 : 400,
                cursor: 'pointer', fontFamily: 'inherit',
                transition: 'all 120ms', whiteSpace: 'nowrap', flexShrink: 0,
              }}
            >
              {t.label}
            </button>
          ))}
        </div>

        {/* Period selector */}
        <PeriodSelector value={period} onChange={changePeriod} />

        {/* Retail / Factory (only when the account has a factory) */}
        <SegmentSwitcher value={segment} factories={factories} onChange={setSegment} />
        {!loading && <FactoryCostNotes info={data?.segment} sym={data?.currency_symbol || '$'} />}
      </div>

      {/* ─── DASHBOARD VIEW ─── */}
      {subTab === 'dashboard' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {/* KPI Snapshot */}
          <FinancialSnapshot
            kpis={data?.kpis || []}
            currencySymbol={sym}
            loading={loading}
            onNavigate={(tab) => changeSubTab(tab as SubTab)}
          />

          {/* Revenue vs Costs Chart */}
          {!loading && data?.chart && (
            <RevenueTrendChart data={data.chart} currencySymbol={sym} />
          )}

          {/* P&L Summary Card */}
          {!loading && data?.totals && data.totals.revenue > 0 && (
            <div style={{ borderRadius: 14, border: '1px solid var(--b)', background: 'var(--sf)', overflow: 'hidden' }}>
              <div style={{ padding: '12px 16px', borderBottom: '1px solid var(--b)', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <div style={{ width: 3, height: 14, borderRadius: 2, background: '#22C55E' }} />
                  <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--tx)', letterSpacing: '.02em' }}>{tc('cfo_dashboard.pnl_summary')}</span>
                </div>
                <button
                  onClick={() => changeSubTab('pnl')}
                  style={{ fontSize: 10, color: '#6366F1', background: 'rgba(99,102,241,.08)', border: 'none', borderRadius: 6, padding: '3px 8px', cursor: 'pointer', fontWeight: 600, fontFamily: 'inherit' }}
                >
                  {tc('cfo_dashboard.view_full_pnl')}
                </button>
              </div>
              <div style={{ padding: '12px 16px' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
                  <thead>
                    <tr style={{ borderBottom: '1px solid var(--b)' }}>
                      <th style={{ textAlign: 'left', padding: '6px 0', color: 'var(--tx3)', fontWeight: 600, fontSize: 10 }}></th>
                      <th style={{ textAlign: 'right', padding: '6px 0', color: 'var(--tx3)', fontWeight: 600, fontSize: 10 }}>{tc('cfo_dashboard.col_amount')}</th>
                      <th style={{ textAlign: 'right', padding: '6px 0', color: 'var(--tx3)', fontWeight: 600, fontSize: 10 }}>{tc('cfo_dashboard.col_pct_rev')}</th>
                      <th style={{ textAlign: 'right', padding: '6px 0', color: 'var(--tx3)', fontWeight: 600, fontSize: 10 }}>{tc('cfo_dashboard.col_vs_prior')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    <PnlRow label={tc('cfo_dashboard.row_revenue')} amount={data.totals.revenue} pctRev={100} change={pctChange(data.totals.revenue, data.comparison.revenue)} sym={sym} bold />
                    <PnlRow label={tc('cfo_dashboard.row_cost_of_goods')} amount={-data.totals.cogs} pctRev={data.totals.revenue > 0 ? (data.totals.cogs / data.totals.revenue) * 100 : 0} change={pctChange(data.totals.cogs, data.comparison.cogs)} sym={sym} negative />
                    <PnlRow label={tc('cfo_dashboard.row_gross_profit')} amount={data.totals.gross_profit} pctRev={data.totals.gross_margin_pct} change={pctChange(data.totals.gross_profit, data.comparison.gross_profit)} sym={sym} bold border />
                    <PnlRow label={tc('cfo_dashboard.row_fixed_costs')} amount={-data.totals.fixed_costs} pctRev={data.totals.revenue > 0 ? (data.totals.fixed_costs / data.totals.revenue) * 100 : 0} sym={sym} negative />
                    <PnlRow label={tc('cfo_dashboard.row_net_profit')} amount={data.totals.net_profit} pctRev={data.totals.net_margin_pct} change={pctChange(data.totals.net_profit, data.comparison.net_profit)} sym={sym} bold border highlight />
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* EBITDA Summary (compact — full widget lives on P&L tab) */}
          {!loading && data?.totals && data.totals.revenue > 0 && (() => {
            const netP = data.totals.net_profit ?? 0
            const estTax = netP > 0 ? Math.round(netP * 0.15) : 0
            const estInt = Math.round((data.totals.revenue ?? 0) * 0.02)
            const estDep = Math.round((data.totals.fixed_costs ?? 0) * 0.05)
            const estAmo = Math.round((data.totals.fixed_costs ?? 0) * 0.03)
            const ebitdaVal = netP + estTax + estInt + estDep + estAmo
            const ebitdaMarginVal = data.totals.revenue > 0 ? (ebitdaVal / data.totals.revenue) * 100 : 0
            const priorEbitdaVal = data.comparison.net_profit + estTax + estInt + estDep + estAmo
            const ebitdaChg = priorEbitdaVal !== 0 ? ((ebitdaVal - priorEbitdaVal) / Math.abs(priorEbitdaVal)) * 100 : null
            return (
              <div style={{ borderRadius: 14, border: '1px solid var(--b)', background: 'var(--sf)', overflow: 'hidden' }}>
                <div style={{ padding: '12px 16px', borderBottom: '1px solid var(--b)', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <div style={{ width: 3, height: 14, borderRadius: 2, background: '#6366F1' }} />
                    <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--tx)', letterSpacing: '.02em' }}>{tc('cfo_dashboard.ebitda')}</span>
                    {ebitdaVal > 0 && (
                      <span style={{ fontSize: 10, fontWeight: 600, padding: '2px 6px', borderRadius: 4,
                        background: ebitdaMarginVal >= 20 ? 'rgba(34,197,94,.1)' : ebitdaMarginVal >= 10 ? 'rgba(245,158,11,.1)' : 'rgba(239,68,68,.1)',
                        color: ebitdaMarginVal >= 20 ? '#22C55E' : ebitdaMarginVal >= 10 ? '#F59E0B' : '#EF4444' }}>
                        {tc('cfo_dashboard.margin_badge', { n: ebitdaMarginVal.toFixed(1) })}
                      </span>
                    )}
                  </div>
                  <button onClick={() => changeSubTab('pnl')}
                    style={{ fontSize: 10, color: '#6366F1', background: 'rgba(99,102,241,.08)', border: 'none', borderRadius: 6, padding: '3px 8px', cursor: 'pointer', fontWeight: 600, fontFamily: 'inherit' }}>
                    {tc('cfo_dashboard.full_ebitda_analysis')}
                  </button>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 1, background: 'var(--b)' }}>
                  <div style={{ padding: '12px 14px', background: 'var(--sf)', textAlign: 'center' }}>
                    <div style={{ fontSize: 10, fontWeight: 600, color: 'var(--tx2)', marginBottom: 3 }}>{tc('cfo_dashboard.ebitda_label')}</div>
                    <div style={{ fontSize: 16, fontWeight: 700, color: ebitdaVal >= 0 ? '#22C55E' : '#EF4444', fontVariantNumeric: 'tabular-nums' }}>{fmtCurrency(ebitdaVal)}</div>
                    {ebitdaChg != null && (
                      <div style={{ fontSize: 10, fontWeight: 600, color: ebitdaChg > 0 ? '#22C55E' : ebitdaChg < 0 ? '#EF4444' : 'var(--tx3)', marginTop: 2 }}>
                        {ebitdaChg > 0 ? '▲' : ebitdaChg < 0 ? '▼' : '–'} {tc('cfo_dashboard.vs_prior_pct', { n: Math.abs(ebitdaChg).toFixed(1) })}
                      </div>
                    )}
                  </div>
                  <div style={{ padding: '12px 14px', background: 'var(--sf)', textAlign: 'center' }}>
                    <div style={{ fontSize: 10, fontWeight: 600, color: 'var(--tx2)', marginBottom: 3 }}>{tc('cfo_dashboard.margin')}</div>
                    <div style={{ fontSize: 16, fontWeight: 700, color: ebitdaMarginVal >= 20 ? '#22C55E' : ebitdaMarginVal >= 10 ? '#F59E0B' : '#EF4444', fontVariantNumeric: 'tabular-nums' }}>{ebitdaMarginVal.toFixed(1)}%</div>
                    <div style={{ fontSize: 10, color: 'var(--tx3)', marginTop: 2 }}>{ebitdaMarginVal >= 20 ? tc('cfo_dashboard.healthy') : ebitdaMarginVal >= 10 ? tc('cfo_dashboard.moderate') : tc('cfo_dashboard.needs_attention')}</div>
                  </div>
                  <div style={{ padding: '12px 14px', background: 'var(--sf)', textAlign: 'center' }}>
                    <div style={{ fontSize: 10, fontWeight: 600, color: 'var(--tx2)', marginBottom: 3 }}>{tc('cfo_dashboard.valuation_5x')}</div>
                    <div style={{ fontSize: 16, fontWeight: 700, color: '#6366F1', fontVariantNumeric: 'tabular-nums' }}>{fmtCurrency(ebitdaVal * 5)}</div>
                    <div style={{ fontSize: 10, color: 'var(--tx3)', marginTop: 2 }}>{tc('cfo_dashboard.avg_sme_multiple')}</div>
                  </div>
                </div>
              </div>
            )
          })()}

          {/* Cost Breakdown */}
          {!loading && data?.totals && data.totals.revenue > 0 && (
            <CostBreakdown
              revenue={data.totals.revenue}
              cogs={data.totals.cogs}
              fixedCosts={data.totals.fixed_costs}
              currencySymbol={sym}
              onAsk={onAsk}
            />
          )}

          {/* Dynamic Break-Even */}
          {!loading && data?.totals && data.totals.revenue > 0 && (
            <DynamicBreakEven
              totals={data.totals}
              pnlMonthly={data.pnl_monthly}
              currencySymbol={sym}
              onAsk={onAsk}
            />
          )}

          {/* AI Insights */}
          {!readOnly && !loading && data && (
            <CfoAiInsight data={data} countryCode={countryCode} onAsk={onAsk} />
          )}

          {/* Revenue by Source */}
          {!loading && data?.source_breakdown && data.source_breakdown.length > 1 && (
            <SourceBreakdown sources={data.source_breakdown} currencySymbol={sym} onAsk={onAsk} />
          )}

          {/* Logistics (Track17) */}
          {!loading && data?.logistics && (
            <LogisticsOverview data={data.logistics} currencySymbol={sym} onAsk={onAsk} />
          )}

          {/* Payment Recovery summary */}
          {!readOnly && <RecoveredRevenue currencySymbol={sym} onAsk={ownerAsk} />}

          {/* Cash Flow section */}
          {!readOnly && <CashFlowCountdown onAsk={onAsk} />}
        </div>
      )}

      {/* ─── P&L VIEW ─── */}
      {subTab === 'pnl' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {!loading && data?.totals ? (
            <>
              <PnlStatement
                totals={data.totals}
                comparison={data.comparison}
                pnlMonthly={data.pnl_monthly}
                pnlBySource={data.pnl_by_source}
                currencySymbol={sym}
                onAsk={onAsk}
              />
              <EbitdaValuation
                totals={data.totals}
                comparison={data.comparison}
                pnlMonthly={data.pnl_monthly}
                currencySymbol={sym}
                countryCode={countryCode}
                onAsk={onAsk}
              />
              <DynamicBreakEven
                totals={data.totals}
                pnlMonthly={data.pnl_monthly}
                currencySymbol={sym}
                onAsk={onAsk}
              />
            </>
          ) : loading ? (
            <div style={{ padding: 20, textAlign: 'center', color: 'var(--tx3)', fontSize: 13 }}>{tc('cfo_dashboard.loading_pnl')}</div>
          ) : (
            <div style={{ padding: 20, textAlign: 'center', color: 'var(--tx3)', fontSize: 13 }}>{tc('cfo_dashboard.no_data_pnl')}</div>
          )}
        </div>
      )}

      {/* ─── CASH FLOW VIEW ─── */}
      {subTab === 'cashflow' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {!loading && data?.daily_cashflow && data.daily_cashflow.length > 0 && (
            <RollingCashForecast
              dailyCashflow={data.daily_cashflow}
              cashBalance={data.cash.balance}
              monthlyFixed={data.cash.monthly_fixed_total ?? data.cash.monthly_fixed}
              currencySymbol={sym}
              onAsk={onAsk}
            />
          )}

          {!readOnly && <CashFlowCountdown onAsk={onAsk} />}

          {!loading && data?.totals ? (
            <CashFlowStatement
              totals={data.totals}
              cash={data.cash}
              dailyCashflow={data.daily_cashflow}
              receivablesAging={data.receivables_aging}
              receivablesSummary={data.receivables_summary}
              sourceBreakdown={data.source_breakdown}
              currencySymbol={sym}
              onAsk={ownerAsk}
              onConfigSaved={() => fetchData(period, segment)}
            />
          ) : loading ? (
            <div style={{ padding: 20, textAlign: 'center', color: 'var(--tx3)', fontSize: 13 }}>{tc('cfo_dashboard.loading_cashflow')}</div>
          ) : null}
        </div>
      )}

      {/* ─── MARGINS VIEW ─── */}
      {subTab === 'margins' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {!loading && data?.totals && data.totals.revenue > 0 ? (
            <MarginAnalysis
              totals={data.totals}
              comparison={data.comparison}
              marginByProduct={data.margin_by_product}
              marginByChannel={data.margin_by_channel}
              pnlMonthly={data.pnl_monthly}
              currencySymbol={sym}
              onAsk={ownerAsk}
            />
          ) : loading ? (
            <div style={{ padding: 20, textAlign: 'center', color: 'var(--tx3)', fontSize: 13 }}>{tc('cfo_dashboard.loading_margins')}</div>
          ) : (
            <div style={{ padding: 20, textAlign: 'center', color: 'var(--tx3)', fontSize: 13 }}>{tc('cfo_dashboard.no_data_margins')}</div>
          )}

          {!loading && data?.margin_by_channel && data.margin_by_channel.length > 0 && (
            <ContributionMarginWaterfall
              channels={data.margin_by_channel}
              currencySymbol={sym}
              onAsk={onAsk}
            />
          )}

          {!loading && data?.totals && data.totals.revenue > 0 && (
            <UnitEconomics
              totals={data.totals}
              marginByProduct={data.margin_by_product}
              currencySymbol={sym}
              onAsk={ownerAsk}
            />
          )}

          {!loading && data?.totals && data.totals.revenue > 0 && (
            <ChurnAnalytics
              totals={data.totals}
              pnlMonthly={data.pnl_monthly}
              marginByChannel={data.margin_by_channel}
              currencySymbol={sym}
              onAsk={ownerAsk}
            />
          )}

          <PriceSensitivity onAsk={onAsk} />
          <SupplierBrief onAsk={onAsk} />
        </div>
      )}

      {/* ─── INVENTORY VIEW ─── */}
      {subTab === 'inventory' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <InventoryFinance onAsk={onAsk} segment={segment.key} factoryId={segment.factoryId} />
        </div>
      )}

      {/* ─── RECEIVABLES VIEW ─── */}
      {subTab === 'receivables' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <ReceivablesTracker
            currencySymbol={sym}
            countryCode={countryCode}
            onAsk={onAsk}
            onTotalsChange={(r, p) => setRecTotals({ receivables: r, payables: p })}
            period={period}
          />
          {!loading && data?.totals && data.totals.revenue > 0 && (
            <WorkingCapitalCycle
              revenue={data.totals.revenue}
              cogs={data.totals.cogs}
              inventoryValue={data.inventory.value_at_cost}
              receivablesTotal={recTotals.receivables || data.receivables_summary?.total_receivables || 0}
              payablesTotal={recTotals.payables || data.receivables_summary?.total_payables || 0}
              currencySymbol={sym}
              countryCode={countryCode}
              onAsk={onAsk}
            />
          )}
          {!loading && data?.totals && data.totals.revenue > 0 && (
            <FinancingReadiness
              totals={data.totals}
              cash={data.cash}
              receivablesSummary={data.receivables_summary}
              currencySymbol={sym}
              onAsk={ownerAsk}
            />
          )}
        </div>
      )}

      {/* ─── EXPENSES VIEW ─── */}
      {subTab === 'expenses' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <ExpensesTab currencySymbol={sym} onAsk={onAsk} period={period} />
        </div>
      )}

      {/* ─── BUDGET VIEW ─── */}
      {subTab === 'budget' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {!loading && data?.totals ? (
            <BudgetVsActual
              totals={data.totals}
              pnlMonthly={data.pnl_monthly}
              currencySymbol={sym}
              periodRange={data.period}
              onAsk={onAsk}
            />
          ) : loading ? (
            <div style={{ padding: 20, textAlign: 'center', color: 'var(--tx3)', fontSize: 13 }}>{tc('cfo_dashboard.loading')}</div>
          ) : (
            <div style={{ padding: 20, textAlign: 'center', color: 'var(--tx3)', fontSize: 13 }}>{tc('cfo_dashboard.no_data_budget')}</div>
          )}
        </div>
      )}

      {/* ─── FORECASTS VIEW ─── */}
      {subTab === 'forecasts' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {!loading && data?.totals ? (
            (() => {
              // A stable "current monthly" run-rate — NOT the period-scoped `data.totals`
              // (which is whatever the shared Today/Week/Quarter/etc tab is set to elsewhere
              // on this dashboard). Scenario Planner, the Hiring Simulator, and the 3-Way
              // Forecast's cascade badges all label their baseline "monthly" (e.g. "New
              // monthly expense", "/mo"), so feeding them a single day's or a full quarter's
              // totals silently wrecked their math depending on whatever tab was last clicked.
              // Mirrors the avgFixed/monthly_fixed_total convention already used by
              // CfoForecasts' own forecast engine and app/api/cfo/snapshot/route.ts.
              const currentMonthKey = new Date().toISOString().slice(0, 7)
              const completed = (data.pnl_monthly ?? []).filter(m => m.month < currentMonthKey)
              const recent = completed.slice(-3)
              let monthlyBaseline: { revenue: number; cogs: number; fixed: number }
              if (recent.length === 0) {
                const partial = (data.pnl_monthly ?? []).find(m => m.month === currentMonthKey)
                monthlyBaseline = {
                  revenue: partial?.revenue ?? data.totals.revenue,
                  cogs: partial?.cogs ?? data.totals.cogs,
                  fixed: partial?.fixed ?? data.totals.fixed_costs,
                }
              } else {
                const revenue = recent.reduce((s, m) => s + m.revenue, 0) / recent.length
                const cogsRatios = recent.filter(m => m.revenue > 0).map(m => m.cogs / m.revenue)
                const avgCogsRatio = cogsRatios.length ? cogsRatios.reduce((a, b) => a + b, 0) / cogsRatios.length : 0
                const fixed = recent.reduce((s, m) => s + m.fixed, 0) / recent.length
                monthlyBaseline = { revenue, cogs: revenue * avgCogsRatio, fixed }
              }

              return (
                <>
                  <CfoForecasts
                    pnlMonthly={data.pnl_monthly ?? []}
                    totals={data.totals}
                    cash={data.cash}
                    dailyCashflow={data.daily_cashflow}
                    currencySymbol={sym}
                    monthlyBaseline={monthlyBaseline}
                    onAsk={onAsk}
                  />
                  <HiringSimulator
                    monthlyBaseline={monthlyBaseline}
                    cash={data.cash}
                    currencySymbol={sym}
                    onAsk={ownerAsk}
                  />
                  <ThreeWayForecast
                    pnlMonthly={data.pnl_monthly ?? []}
                    cash={data.cash}
                    monthlyBaseline={monthlyBaseline}
                    receivablesSummary={data.receivables_summary}
                    currencySymbol={sym}
                    onAsk={ownerAsk}
                  />
                </>
              )
            })()
          ) : (
            <div style={{ padding: 20, textAlign: 'center', color: 'var(--tx3)', fontSize: 13 }}>
              {loading ? tc('cfo_dashboard.loading') : tc('cfo_dashboard.no_data_forecasts')}
            </div>
          )}
        </div>
      )}

      {/* ─── TAX & COMPLIANCE VIEW ─── */}
      {subTab === 'tax' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {!loading && data?.totals ? (
            <TaxEstimator
              revenue={data.totals.revenue}
              grossProfit={data.totals.gross_profit}
              netProfit={data.totals.net_profit}
              currencySymbol={sym}
              countryCode={countryCode}
              onAsk={onAsk}
            />
          ) : (
            <div style={{ padding: 20, textAlign: 'center', color: 'var(--tx3)', fontSize: 13 }}>
              {loading ? tc('cfo_dashboard.loading') : tc('cfo_dashboard.no_data_tax')}
            </div>
          )}
        </div>
      )}

      {/* ─── FLOATING CAMERA BUTTON ─── */}
      {/* Moved to bottom-left (was bottom-right) to stop overlapping the voice-nav
          mic FAB, which lives bottom-right across the whole app. Semi-transparent
          per request — full opacity on hover so it's easy to see while interacting. */}
      <div style={{ position: 'fixed', bottom: 80, left: 20, zIndex: 50 }}>
        {quickScanOpen && (
          <div style={{ position: 'absolute', bottom: 52, left: 0, width: 340 }}>
            <ReceiptScanner
              currencySymbol={sym}
              onConfirm={async (expense) => {
                try {
                  await fetch('/api/cfo/expenses', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(expense) })
                  setQuickScanOpen(false)
                  changeSubTab('expenses' as SubTab)
                } catch {}
              }}
              onCancel={() => setQuickScanOpen(false)}
            />
          </div>
        )}
        <button
          onClick={() => setQuickScanOpen(v => !v)}
          title={tc('cfo_dashboard.scan_a_receipt')}
          style={{ width: 44, height: 44, borderRadius: '50%', border: 'none', background: '#6366F1', color: '#fff', fontSize: 20, cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', boxShadow: '0 4px 16px rgba(99,102,241,.4)', opacity: 0.6, transition: 'transform 150ms, box-shadow 150ms, opacity 150ms' }}
          onMouseEnter={e => { e.currentTarget.style.transform = 'scale(1.1)'; e.currentTarget.style.boxShadow = '0 6px 20px rgba(99,102,241,.5)'; e.currentTarget.style.opacity = '1' }}
          onMouseLeave={e => { e.currentTarget.style.transform = 'scale(1)'; e.currentTarget.style.boxShadow = '0 4px 16px rgba(99,102,241,.4)'; e.currentTarget.style.opacity = '0.6' }}
        >
          📷
        </button>
      </div>

      {/* ─── REPORTS VIEW ─── */}
      {subTab === 'reports' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {!loading && data?.totals ? (
            <>
              <CfoReportExport data={data} currencySymbol={sym} period={period} />
              <KpiScorecard
                revenue={data.totals.revenue}
                grossMarginPct={data.totals.gross_margin_pct}
                netMarginPct={data.totals.net_margin_pct}
                runwayMonths={data.cash.runway_months}
                stockoutRate={data.inventory.stockout_rate}
                healthScore={data.kpis?.find((k: any) => k.key === 'health')?.value ?? null}
                revenueChange={data.kpis?.find((k: any) => k.key === 'revenue')?.change ?? null}
                currencySymbol={sym}
                onAsk={onAsk}
              />
              <WeeklyCfoDigest data={data} currencySymbol={sym} onAsk={onAsk} />
              <CreditReadiness
                revenue={data.totals.revenue}
                grossMarginPct={data.totals.gross_margin_pct}
                netMarginPct={data.totals.net_margin_pct}
                runwayMonths={data.cash.runway_months}
                stockoutRate={data.inventory.stockout_rate}
                hasPos={data.data_quality.has_pos}
                hasEcommerce={data.data_quality.has_ecommerce}
                daysWithData={data.data_quality.days_with_data}
                currencySymbol={sym}
                countryCode={countryCode}
                onAsk={onAsk}
              />
              <ExitReadiness
                totals={data.totals}
                cash={data.cash}
                comparison={data.comparison}
                pnlMonthly={data.pnl_monthly}
                dataQuality={data.data_quality}
                currencySymbol={sym}
                onAsk={onAsk}
              />
              <IndustryBenchmarks
                totals={data.totals}
                cash={data.cash}
                inventory={data.inventory}
                currencySymbol={sym}
                onAsk={onAsk}
              />
            </>
          ) : (
            <div style={{ padding: 20, textAlign: 'center', color: 'var(--tx3)', fontSize: 13 }}>
              {loading ? tc('cfo_dashboard.loading') : tc('cfo_dashboard.no_data_reports')}
            </div>
          )}
        </div>
      )}
    </div>
  )
}


/* ─── Inline sub-components ─── */

function PnlRow({ label, amount, pctRev, change, sym, bold, negative, border, highlight }: {
  label: string; amount: number; pctRev: number; change?: number | null; sym: string
  bold?: boolean; negative?: boolean; border?: boolean; highlight?: boolean
}) {
  const fmtAmt = (n: number) => {
    const abs = Math.abs(n)
    if (abs >= 1_000_000) return `${n < 0 ? '(' : ''}${sym}${(abs / 1_000_000).toFixed(1)}M${n < 0 ? ')' : ''}`
    if (abs >= 1_000) return `${n < 0 ? '(' : ''}${sym}${Math.round(abs).toLocaleString()}${n < 0 ? ')' : ''}`
    return `${n < 0 ? '(' : ''}${sym}${Math.round(abs)}${n < 0 ? ')' : ''}`
  }

  return (
    <tr style={{
      borderTop: border ? '2px solid var(--b)' : undefined,
      background: highlight ? 'rgba(99,102,241,.03)' : undefined,
    }}>
      <td style={{ padding: '7px 0', fontWeight: bold ? 700 : 400, color: 'var(--tx)', fontSize: 12 }}>{label}</td>
      <td style={{ padding: '7px 0', textAlign: 'right', fontWeight: bold ? 700 : 400, color: negative ? '#EF4444' : 'var(--tx)', fontVariantNumeric: 'tabular-nums' }}>
        {fmtAmt(amount)}
      </td>
      <td style={{ padding: '7px 0', textAlign: 'right', color: 'var(--tx3)', fontVariantNumeric: 'tabular-nums' }}>
        {pctRev > 0 && isFinite(pctRev) ? `${Math.round(pctRev)}%` : ''}
      </td>
      <td style={{ padding: '7px 0', textAlign: 'right' }}>
        {change != null && (
          <span style={{ fontSize: 11, fontWeight: 600, color: change > 0 ? '#22C55E' : change < 0 ? '#EF4444' : 'var(--tx3)' }}>
            {change > 0 ? '▲' : change < 0 ? '▼' : '–'} {Math.abs(change)}%
          </span>
        )}
      </td>
    </tr>
  )
}

function PnlFull({ data, sym, fmtCurrency, onAsk, tc }: { data: SnapshotData; sym: string; fmtCurrency: (n: number) => string; onAsk: (s: string) => void; tc: (k: string, vars?: Record<string, string | number>) => string }) {
  const t = data.totals
  const c = data.comparison
  const pct = (curr: number, prev: number) => prev > 0 ? Math.round(((curr - prev) / prev) * 100) : null

  return (
    <div style={{ borderRadius: 14, border: '1px solid var(--b)', background: 'var(--sf)', overflow: 'hidden' }}>
      <div style={{ padding: '14px 18px', borderBottom: '1px solid var(--b)', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <div>
          <div style={{ fontSize: 14, fontWeight: 700, color: 'var(--tx)' }}>{tc('cfo_dashboard.pnl_statement_title')}</div>
          <div style={{ fontSize: 11, color: 'var(--tx3)', marginTop: 2 }}>{tc('cfo_dashboard.pnl_statement_subtitle')}</div>
        </div>
        <button
          onClick={() => onAsk(tc('cfo_dashboard.ask_ai_pnl_prompt', { revenue: fmtCurrency(t.revenue), cogs: fmtCurrency(t.cogs), cogsPct: Math.round((t.cogs / t.revenue) * 100), grossMargin: t.gross_margin_pct, netProfit: fmtCurrency(t.net_profit), netMargin: t.net_margin_pct }))}
          style={{ fontSize: 10, color: '#6366F1', background: 'rgba(99,102,241,.08)', border: 'none', borderRadius: 6, padding: '4px 10px', cursor: 'pointer', fontWeight: 600, fontFamily: 'inherit' }}
        >
          {tc('cfo_dashboard.ask_ai_pnl')}
        </button>
      </div>

      <div style={{ padding: '14px 18px', overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
          <thead>
            <tr style={{ borderBottom: '2px solid var(--b)' }}>
              <th style={{ textAlign: 'left', padding: '8px 0', color: 'var(--tx3)', fontWeight: 600, fontSize: 10, width: '35%' }}></th>
              <th style={{ textAlign: 'right', padding: '8px 0', color: 'var(--tx3)', fontWeight: 600, fontSize: 10 }}>{tc('cfo_dashboard.col_current')}</th>
              <th style={{ textAlign: 'right', padding: '8px 0', color: 'var(--tx3)', fontWeight: 600, fontSize: 10 }}>{tc('cfo_dashboard.col_pct_of_rev')}</th>
              <th style={{ textAlign: 'right', padding: '8px 0', color: 'var(--tx3)', fontWeight: 600, fontSize: 10 }}>{tc('cfo_dashboard.col_prior_period')}</th>
              <th style={{ textAlign: 'right', padding: '8px 0', color: 'var(--tx3)', fontWeight: 600, fontSize: 10 }}>{tc('cfo_dashboard.col_change')}</th>
            </tr>
          </thead>
          <tbody>
            <FullPnlRow label={tc('cfo_dashboard.row_revenue')} current={t.revenue} pctRev={100} prior={c.revenue} change={pct(t.revenue, c.revenue)} sym={sym} bold />
            <FullPnlRow label={tc('cfo_dashboard.row_cost_of_goods_sold')} current={-t.cogs} pctRev={t.revenue > 0 ? (t.cogs / t.revenue) * 100 : 0} prior={-c.cogs} change={pct(t.cogs, c.cogs)} sym={sym} negative />

            <tr style={{ borderTop: '2px solid var(--b)', background: 'rgba(34,197,94,.03)' }}>
              <td style={{ padding: '9px 0', fontWeight: 700, fontSize: 13 }}>{tc('cfo_dashboard.row_gross_profit')}</td>
              <td style={{ padding: '9px 0', textAlign: 'right', fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>{fmtCurrency(t.gross_profit)}</td>
              <td style={{ padding: '9px 0', textAlign: 'right', fontWeight: 700, color: (t.gross_margin_pct ?? 0) >= 35 ? '#22C55E' : (t.gross_margin_pct ?? 0) >= 20 ? '#F59E0B' : '#EF4444' }}>{(t.gross_margin_pct ?? 0)}%</td>
              <td style={{ padding: '9px 0', textAlign: 'right', color: 'var(--tx3)', fontVariantNumeric: 'tabular-nums' }}>{fmtCurrency(c.gross_profit)}</td>
              <td style={{ padding: '9px 0', textAlign: 'right' }}>{renderChange(pct(t.gross_profit, c.gross_profit))}</td>
            </tr>

            <FullPnlRow label={tc('cfo_dashboard.row_operating_expenses')} current={-t.fixed_costs} pctRev={t.revenue > 0 ? (t.fixed_costs / t.revenue) * 100 : 0} sym={sym} negative />

            <tr style={{ borderTop: '2px solid var(--b)', background: t.net_profit >= 0 ? 'rgba(99,102,241,.04)' : 'rgba(239,68,68,.04)' }}>
              <td style={{ padding: '10px 0', fontWeight: 800, fontSize: 14 }}>{tc('cfo_dashboard.row_net_profit')}</td>
              <td style={{ padding: '10px 0', textAlign: 'right', fontWeight: 800, fontSize: 14, color: t.net_profit >= 0 ? '#22C55E' : '#EF4444', fontVariantNumeric: 'tabular-nums' }}>
                {fmtCurrency(t.net_profit)}
              </td>
              <td style={{ padding: '10px 0', textAlign: 'right', fontWeight: 700, color: t.net_profit >= 0 ? '#22C55E' : '#EF4444' }}>
                {(t.net_margin_pct ?? 0)}%
              </td>
              <td style={{ padding: '10px 0', textAlign: 'right', color: 'var(--tx3)', fontVariantNumeric: 'tabular-nums' }}>{fmtCurrency(c.net_profit)}</td>
              <td style={{ padding: '10px 0', textAlign: 'right' }}>{renderChange(pct(t.net_profit, c.net_profit))}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  )
}

function FullPnlRow({ label, current, pctRev, prior, change, sym, bold, negative }: {
  label: string; current: number; pctRev: number; prior?: number; change?: number | null; sym: string
  bold?: boolean; negative?: boolean
}) {
  const fmtAmt = (n: number) => {
    const abs = Math.abs(n)
    if (abs >= 1_000_000) return `${n < 0 ? '(' : ''}${sym}${(abs / 1_000_000).toFixed(1)}M${n < 0 ? ')' : ''}`
    return `${n < 0 ? '(' : ''}${sym}${Math.round(abs).toLocaleString()}${n < 0 ? ')' : ''}`
  }

  return (
    <tr>
      <td style={{ padding: '8px 0', fontWeight: bold ? 700 : 400, color: 'var(--tx)', fontSize: 13 }}>{label}</td>
      <td style={{ padding: '8px 0', textAlign: 'right', fontWeight: bold ? 700 : 400, color: negative ? '#EF4444' : 'var(--tx)', fontVariantNumeric: 'tabular-nums' }}>
        {fmtAmt(current)}
      </td>
      <td style={{ padding: '8px 0', textAlign: 'right', color: 'var(--tx3)', fontVariantNumeric: 'tabular-nums' }}>
        {pctRev > 0 && isFinite(pctRev) ? `${Math.round(pctRev)}%` : ''}
      </td>
      <td style={{ padding: '8px 0', textAlign: 'right', color: 'var(--tx3)', fontVariantNumeric: 'tabular-nums' }}>
        {prior != null ? fmtAmt(prior) : ''}
      </td>
      <td style={{ padding: '8px 0', textAlign: 'right' }}>
        {renderChange(change)}
      </td>
    </tr>
  )
}

function renderChange(change: number | null | undefined) {
  if (change == null) return null
  return (
    <span style={{ fontSize: 11, fontWeight: 600, color: change > 0 ? '#22C55E' : change < 0 ? '#EF4444' : 'var(--tx3)' }}>
      {change > 0 ? '▲' : change < 0 ? '▼' : '–'} {Math.abs(change)}%
    </span>
  )
}

function CashMetric({ label, value, color }: { label: string; value: string; color: string }) {
  return (
    <div style={{ padding: '10px 12px', borderRadius: 10, border: '1px solid var(--b)', background: 'var(--sf)', textAlign: 'center' }}>
      <div style={{ fontSize: 10, color: 'var(--tx3)', marginBottom: 3, fontWeight: 500 }}>{label}</div>
      <div style={{ fontSize: 16, fontWeight: 700, color }}>{value}</div>
    </div>
  )
}

function WaterfallChart({ revenue, cogs, fixed, net, sym, fmtCurrency, tc }: {
  revenue: number; cogs: number; fixed: number; net: number; sym: string; fmtCurrency: (n: number) => string
  tc: (k: string, vars?: Record<string, string | number>) => string
}) {
  const maxVal = Math.max(revenue, 1)
  const barH = 32
  const items = [
    { label: tc('cfo_dashboard.wf_revenue'), value: revenue, color: '#22C55E', width: (revenue / maxVal) * 100 },
    { label: tc('cfo_dashboard.wf_cogs'), value: -cogs, color: '#F97316', width: (cogs / maxVal) * 100 },
    { label: tc('cfo_dashboard.wf_fixed_costs'), value: -fixed, color: '#EF4444', width: (fixed / maxVal) * 100 },
    { label: tc('cfo_dashboard.wf_net_profit'), value: net, color: net >= 0 ? '#22C55E' : '#EF4444', width: (Math.abs(net) / maxVal) * 100 },
  ]

  return (
    <div style={{ marginTop: 12 }}>
      <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--tx2)', marginBottom: 10 }}>{tc('cfo_dashboard.cash_flow_waterfall')}</div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        {items.map(item => (
          <div key={item.label} style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <div style={{ width: 80, fontSize: 11, color: 'var(--tx3)', textAlign: 'right', flexShrink: 0 }}>{item.label}</div>
            <div style={{ flex: 1, height: barH, borderRadius: 6, background: 'var(--ev, #f3f2ef)', overflow: 'hidden', position: 'relative' }}>
              <div style={{
                height: '100%', width: `${Math.max(item.width, 2)}%`,
                background: item.color, borderRadius: 6,
                display: 'flex', alignItems: 'center', paddingLeft: 8,
                transition: 'width 400ms ease',
              }}>
                {item.width > 15 && (
                  <span style={{ fontSize: 10, color: '#fff', fontWeight: 600 }}>
                    {item.value < 0 ? '−' : ''}{fmtCurrency(Math.abs(item.value))}
                  </span>
                )}
              </div>
            </div>
            {item.width <= 15 && (
              <span style={{ fontSize: 10, color: item.color, fontWeight: 600, flexShrink: 0 }}>
                {item.value < 0 ? '−' : ''}{fmtCurrency(Math.abs(item.value))}
              </span>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}
