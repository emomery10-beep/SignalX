'use client'
import { useState, useEffect, useRef, type ReactNode } from 'react'
import { type Fx, money } from '@/lib/demo-fx'

// ── Interactive PoS Demo (hero) ───────────────────────────────────────────────
// Self-contained, genuinely CLICKABLE till. Each sector is a short FLOW of the
// real screens (a step bar shows where you are; tap a step to go back):
//   retail     home → add items (tap or camera scan) → cart → checkout → receipt
//              (mirrors pos-askbiz/app/sell: Screen = home|add|cart|checkout|receipt)
//   restaurant floor → order → kitchen → bill
//   salon      bookings → client → checkout
//   repair     intake → tickets → collect
//   factory    overview → production → quality → dispatch
//   logistics  intake → dispatch → deliver → dashboard
// Screen labels reuse the REAL app's translation keys (pos_sell.*, pos_restaurant.*,
// pos_salon.*, pos_repair.*, pos_factory.*) so they match the product in every language;
// only step names the app has no key for live in landing.till_*. All figures are
// illustrative mock data. Nothing auto-loops — every change follows a tap.
// Pure React + CSS/SVG: no iframe, paints instantly (LCP), crawlable.

type Tc = (k: string, vars?: Record<string, string | number>) => string

const P = {
  bg: '#f9f8f6', surface: '#fff', border: '#e5e2dc', ink: '#1a1916', muted: '#6b6760',
  acc: '#d08a59', accPale: 'rgba(208,138,89,0.12)', success: '#16a34a', successPale: 'rgba(22,163,74,.09)',
}

// ── Icons (one stroke style, aria-hidden — every icon has a visible text label next to it) ──
const ICONS = {
  home: <path d="M3 11l9-7 9 7v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/>,
  camera: <><path d="M4 7h3l1.5-2h7L17 7h3a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1z"/><circle cx="12" cy="13" r="3.5"/></>,
  cart: <><circle cx="9" cy="20" r="1.4"/><circle cx="18" cy="20" r="1.4"/><path d="M2 3h3l2.7 12.4a2 2 0 0 0 2 1.6h8.5a2 2 0 0 0 1.9-1.5L22 8H6"/></>,
  cash: <><rect x="2" y="6" width="20" height="12" rx="2"/><circle cx="12" cy="12" r="2.5"/></>,
  card: <><rect x="2" y="5" width="20" height="14" rx="2"/><path d="M2 10h20"/></>,
  phone: <><rect x="6" y="2" width="12" height="20" rx="2.5"/><path d="M11 18h2"/></>,
  receipt: <><path d="M5 3h14v18l-3-2-2 2-2-2-2 2-2-2-3 2z"/><path d="M9 8h6M9 12h6"/></>,
  chat: <path d="M21 12a8.5 8.5 0 0 1-12.6 7.4L3 21l1.6-5.2A8.5 8.5 0 1 1 21 12z"/>,
  check: <path d="M20 6L9 17l-5-5"/>,
  plus: <path d="M12 5v14M5 12h14"/>,
  table: <><rect x="3" y="8" width="18" height="3" rx="1"/><path d="M6 11v9M18 11v9"/></>,
  flame: <path d="M12 2c1 4 5 5.5 5 10a5 5 0 0 1-10 0c0-2 1-3 2-4 0 2 1 3 2 3 0-3-1-5 1-9z"/>,
  calendar: <><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/></>,
  user: <><circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/></>,
  clipboard: <><rect x="5" y="4" width="14" height="17" rx="2"/><path d="M9 4h6v3H9zM9 12h6M9 16h4"/></>,
  wrench: <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>,
  box: <><path d="M3 8l9-4 9 4v8l-9 4-9-4z"/><path d="M3 8l9 4 9-4M12 12v8"/></>,
  truck: <><path d="M2 6h11v10H2zM13 9h5l3 3v4h-8"/><circle cx="6.5" cy="17.5" r="1.8"/><circle cx="17.5" cy="17.5" r="1.8"/></>,
  pin: <><path d="M12 21s-7-6.2-7-11a7 7 0 0 1 14 0c0 4.8-7 11-7 11z"/><circle cx="12" cy="10" r="2.5"/></>,
  gauge: <><path d="M4 16a8 8 0 1 1 16 0"/><path d="M12 16l4-5"/></>,
  shield: <><path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z"/><path d="M8.5 12l2.5 2.5L16 9.5"/></>,
  store: <><path d="M3 9l1.8-5h14.4L21 9"/><path d="M4 9v10a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1V9"/><path d="M9 20v-7h6v7"/></>,
  fork: <path d="M6.5 3v6a2 2 0 0 0 4 0V3M8.5 9v12M17 3c-1.7 0-3 2-3 5s1.3 4 3 4v9"/>,
  scissors: <><circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M20 4L8.1 15.9M14.5 14.5L20 20M8.1 8.1L12 12"/></>,
  factory: <path d="M2 20a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8l-6 4V8l-6 4V8l-6 4z"/>,
  bars: <path d="M5 20V10M12 20V4M19 20v-7"/>,
} satisfies Record<string, ReactNode>
type IconName = keyof typeof ICONS
function Icon({ n, s = 16 }: { n: IconName; s?: number }) {
  return <svg width={s} height={s} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0 }}>{ICONS[n]}</svg>
}

// ── Illustrative data (KES magnitude; money() converts to the visitor's currency) ──
type Item = { n: string; p: number }
const RETAIL: Item[] = [
  { n: 'Coca-Cola 500ml', p: 80 }, { n: 'White bread', p: 65 }, { n: 'Sugar 1kg', p: 160 },
  { n: 'Cooking oil 1L', p: 320 }, { n: 'Blue Band', p: 190 }, { n: 'Bar soap', p: 45 },
]
const SCAN_INDEX = 3 // the camera "recognises" Cooking oil 1L
const MENU: Item[] = [
  { n: 'Pilau', p: 250 }, { n: 'Nyama choma', p: 400 }, { n: 'Chapati', p: 30 },
  { n: 'Soda', p: 80 }, { n: 'Chai', p: 50 }, { n: 'Chips', p: 150 },
]
const TABLES: { n: number; busy: boolean }[] = [
  { n: 1, busy: false }, { n: 2, busy: true }, { n: 3, busy: false },
  { n: 4, busy: false }, { n: 5, busy: true }, { n: 6, busy: false },
]
const BOOKINGS = [
  { t: '09:00', who: 'Amina', svc: 'Braiding', who2: 'Wanjiru', p: 800, visits: 5, spent: 6200 },
  { t: '10:30', who: 'Brian', svc: 'Haircut', who2: 'Otieno', p: 300, visits: 12, spent: 3400 },
  { t: '11:15', who: 'Faith', svc: 'Manicure', who2: 'Wanjiru', p: 400, visits: 3, spent: 1900 },
  { t: '13:00', who: 'Peter', svc: 'Shave', who2: 'Otieno', p: 100, visits: 8, spent: 1100 },
]
const SALON_PRODUCT: Item = { n: 'Hair oil', p: 250 }
const REP_DEVICES = ['iPhone 12', 'Samsung A14', 'Tecno Spark', 'HP Laptop']
const REP_FAULTS: Item[] = [{ n: 'Screen', p: 3500 }, { n: 'Battery', p: 1800 }, { n: 'Water damage', p: 2500 }, { n: 'Software', p: 800 }]
const REP_STATUS_KEYS = ['statusPending', 'statusInProgress', 'statusReady'] as const
const FAC_ITEMS: Item[] = [{ n: 'Bread crate', p: 1200 }, { n: 'Soap carton', p: 900 }, { n: 'Water 24-pack', p: 480 }, { n: 'Juice ×12', p: 720 }]
const FAC_CHECKS = ['till_q_weight', 'till_q_seal', 'till_q_label'] as const
const LOG_DEST = ['Nairobi CBD', 'Westlands', 'Gikomba', 'Karen']
const LOG_COD = [150, 350, 800, 1200]
const RIDERS = ['Otieno', 'Mwangi']
const LOG_SEED = [
  { id: 'KE-4471', to: 'Nairobi CBD', cod: 1200 }, { id: 'KE-4482', to: 'Westlands', cod: 800 }, { id: 'KE-4490', to: 'Gikomba', cod: 350 },
]

const SECTORS = [
  { id: 'retail', nameKey: 'vert_retail_name', icon: 'store' },
  { id: 'restaurant', nameKey: 'vert_restaurant_name', icon: 'fork' },
  { id: 'salon', nameKey: 'vert_salon_name', icon: 'scissors' },
  { id: 'repair', nameKey: 'vert_repair_name', icon: 'wrench' },
  { id: 'factory', nameKey: 'vert_factory_name', icon: 'factory' },
  { id: 'logistics', nameKey: 'vert_logistics_name', icon: 'truck' },
] as const satisfies readonly { id: string; nameKey: string; icon: IconName }[]

// ── Shared building blocks ────────────────────────────────────────────────────
const card: React.CSSProperties = { background: P.surface, border: `1px solid ${P.border}`, borderRadius: 16 }
const cap: React.CSSProperties = { fontSize: 11, fontWeight: 700, color: P.muted, textTransform: 'uppercase', letterSpacing: '.05em' }

function Primary({ on, disabled, children, icon }: { on: () => void; disabled?: boolean; children: ReactNode; icon?: IconName }) {
  return (
    <button onClick={on} disabled={disabled} className="ipos-tap"
      style={{ width: '100%', minHeight: 46, padding: '12px 14px', borderRadius: 12, border: 'none', cursor: disabled ? 'default' : 'pointer', background: disabled ? P.border : P.acc, color: '#fff', fontSize: 14, fontWeight: 800, fontFamily: 'inherit', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8 }}>
      {icon && <Icon n={icon} s={17} />}{children}
    </button>
  )
}
function Ghost({ on, children, icon }: { on: () => void; children: ReactNode; icon?: IconName }) {
  return (
    <button onClick={on} className="ipos-tap"
      style={{ minHeight: 44, padding: '10px 14px', borderRadius: 12, border: `1px solid ${P.border}`, background: P.surface, color: P.ink, fontSize: 13, fontWeight: 700, fontFamily: 'inherit', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 7 }}>
      {icon && <Icon n={icon} s={16} />}{children}
    </button>
  )
}
function Qty({ q, onDec, onInc, name }: { q: number; onDec: () => void; onInc: () => void; name: string }) {
  return (<>
    <button onClick={onDec} className="ipos-qty" aria-label={`− ${name}`}>−</button>
    <span style={{ fontSize: 13, fontWeight: 800, minWidth: 18, textAlign: 'center' }}>{q}</span>
    <button onClick={onInc} className="ipos-qty" aria-label={`+ ${name}`}>+</button>
  </>)
}
function Chip({ on, sel, children }: { on: () => void; sel: boolean; children: ReactNode }) {
  return (
    <button onClick={on} className="ipos-tap" aria-pressed={sel}
      style={{ cursor: 'pointer', minHeight: 40, padding: '8px 14px', borderRadius: 10, border: `1px solid ${sel ? 'transparent' : P.border}`, background: sel ? P.acc : P.surface, color: sel ? '#fff' : P.ink, fontSize: 12.5, fontWeight: 700, fontFamily: 'inherit' }}>
      {children}
    </button>
  )
}
function Panel({ children, pad = 'clamp(14px,2.4vw,20px)' }: { children: ReactNode; pad?: string }) {
  return <div className="ipos-screen" style={{ ...card, flex: 1, padding: pad, display: 'flex', flexDirection: 'column', minHeight: 340, gap: 12 }}>{children}</div>
}
function Total({ label, value, big }: { label: string; value: string; big?: boolean }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', padding: '12px 14px', background: P.bg, borderRadius: 12 }}>
      <span style={{ fontSize: 13, fontWeight: 600, color: P.muted }}>{label}</span>
      <span style={{ fontSize: big ? 24 : 19, fontWeight: 900, fontVariantNumeric: 'tabular-nums' }}>{value}</span>
    </div>
  )
}
function Kpi({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div style={{ ...card, flex: 1, minWidth: 0, padding: '14px 14px' }}>
      <div style={{ fontSize: 10.5, color: P.muted, fontWeight: 700, marginBottom: 4 }}>{label}</div>
      <div style={{ fontSize: 22, fontWeight: 900, fontVariantNumeric: 'tabular-nums' }}>{value}</div>
      {sub && <div style={{ fontSize: 11, color: P.muted, marginTop: 2 }}>{sub}</div>}
    </div>
  )
}
function Done({ tc, sub, onAgain, again, title }: { tc: Tc; sub: string; onAgain: () => void; again: string; title?: string }) {
  return (
    <div className="ipos-screen" style={{ ...card, flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', padding: 22, textAlign: 'center', minHeight: 340, gap: 4 }} role="status">
      <span className="ipos-pop" style={{ width: 60, height: 60, borderRadius: '50%', background: P.success, display: 'flex', alignItems: 'center', justifyContent: 'center', marginBottom: 12, color: '#fff' }}><Icon n="check" s={30} /></span>
      <div style={{ fontSize: 16, fontWeight: 800 }}>{title ?? tc('pos_sell.sale_complete')}</div>
      <div style={{ fontSize: 12.5, color: P.muted, marginBottom: 14 }}>{sub}</div>
      <Ghost on={onAgain} icon="plus">{again}</Ghost>
    </div>
  )
}
function PayPick({ tc, sel, set }: { tc: Tc; sel: number; set: (i: number) => void }) {
  const opts: { icon: IconName; k: string }[] = [{ icon: 'cash', k: 'pos_sell.cash' }, { icon: 'phone', k: 'pos_sell.mobile_wallet' }, { icon: 'card', k: 'pos_sell.card' }]
  return (
    <div>
      <div style={{ ...cap, marginBottom: 8 }}>{tc('pos_sell.payment_method')}</div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3,1fr)', gap: 8 }}>
        {opts.map((o, i) => (
          <button key={o.k} onClick={() => set(i)} aria-pressed={sel === i} className="ipos-tap"
            style={{ cursor: 'pointer', minHeight: 62, borderRadius: 12, border: `1.5px solid ${sel === i ? P.acc : P.border}`, background: sel === i ? P.accPale : P.surface, color: sel === i ? P.acc : P.ink, fontFamily: 'inherit', fontSize: 12, fontWeight: 800, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 5 }}>
            <Icon n={o.icon} s={20} />{tc(o.k)}
          </button>
        ))}
      </div>
    </div>
  )
}

// Step bar + flow state. `max` = furthest step reached, so later steps stay locked until you get there.
function useFlow() {
  const [cur, setCur] = useState(0)
  const [max, setMax] = useState(0)
  const go = (i: number) => { setCur(i); setMax(m => Math.max(m, i)) }
  const reset = () => { setCur(0); setMax(0) }
  return { cur, max, go, reset }
}
function StepBar({ steps, cur, max, go, tc }: { steps: { icon: IconName; k: string }[]; cur: number; max: number; go: (i: number) => void; tc: Tc }) {
  return (
    <nav aria-label="Steps" style={{ display: 'flex', gap: 6, marginBottom: 12, overflowX: 'auto', paddingBottom: 2 }}>
      {steps.map((s, i) => {
        const on = i === cur, done = i < cur, locked = i > max
        return (
          <button key={s.k} onClick={() => !locked && go(i)} disabled={locked} aria-current={on ? 'step' : undefined} className="ipos-tap"
            style={{ flex: '1 0 auto', minHeight: 42, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6, padding: '8px 11px', borderRadius: 10, fontFamily: 'inherit', fontSize: 12, fontWeight: 700, whiteSpace: 'nowrap', cursor: locked ? 'default' : 'pointer', opacity: locked ? 0.5 : 1,
              border: `1px solid ${on ? 'transparent' : P.border}`, background: on ? P.acc : done ? P.successPale : P.surface, color: on ? '#fff' : done ? P.success : P.ink }}>
            <Icon n={done ? 'check' : s.icon} s={14} />{tc(s.k)}
          </button>
        )
      })}
    </nav>
  )
}

// ── RETAIL — mirrors the real cashier: home → add → cart → checkout → receipt ─────────────
function RetailFlow({ tc, fx }: { tc: Tc; fx?: Fx }) {
  const f = useFlow()
  const [cart, setCart] = useState<Record<number, number>>({})
  const [scan, setScan] = useState<'off' | 'aim' | 'reading' | 'found'>('off')
  const [pay, setPay] = useState(0)
  const [phone, setPhone] = useState('')
  const [busy, setBusy] = useState(false)
  const [sent, setSent] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current) }, [])

  const lines = Object.entries(cart).map(([i, q]) => ({ i: +i, q, it: RETAIL[+i] })).filter(l => l.it)
  const count = lines.reduce((s, l) => s + l.q, 0)
  const total = lines.reduce((s, l) => s + l.it.p * l.q, 0)
  const add = (i: number) => setCart(c => ({ ...c, [i]: (c[i] || 0) + 1 }))
  const dec = (i: number) => setCart(c => { const q = (c[i] || 0) - 1; const n = { ...c }; if (q <= 0) delete n[i]; else n[i] = q; return n })
  const capture = () => { setScan('reading'); timer.current = setTimeout(() => setScan('found'), 1100) }
  const complete = () => { setBusy(true); timer.current = setTimeout(() => { setBusy(false); f.go(4) }, 1100) }
  const again = () => { setCart({}); setScan('off'); setPay(0); setPhone(''); setSent(false); f.reset(); f.go(1) }

  const steps = [
    { icon: 'home' as const, k: 'landing.till_step_home' }, { icon: 'plus' as const, k: 'landing.till_step_add' }, { icon: 'cart' as const, k: 'pos_sell.cart' },
    { icon: 'card' as const, k: 'pos_sell.checkout' }, { icon: 'receipt' as const, k: 'landing.till_step_receipt' },
  ]
  return (<>
    <StepBar steps={steps} cur={f.cur} max={f.max} go={f.go} tc={tc} />

    {f.cur === 0 && (
      <Panel>
        <div style={{ display: 'flex', gap: 10 }}>
          <Kpi label={tc('pos_sell.todays_revenue')} value={money(18450, fx)} />
          <Kpi label={tc('pos_sell.sales')} value="37" />
        </div>
        <div style={{ flex: 1 }} />
        <Primary on={() => f.go(1)} icon="plus">{tc('pos_sell.new_sale')}</Primary>
        <Ghost on={() => { setScan('aim'); f.go(1) }} icon="camera">{tc('pos_sell.scan_product')}</Ghost>
      </Panel>
    )}

    {f.cur === 1 && (
      <Panel>
        {scan === 'off' ? (<>
          <div className="ipos-grid" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill,minmax(118px,1fr))', gap: 10, alignContent: 'start', flex: 1, overflow: 'auto', maxHeight: 300 }}>
            {RETAIL.map((it, i) => (
              <button key={i} onClick={() => add(i)} className="ipos-tap" aria-label={it.n + ' ' + money(it.p, fx)}
                style={{ textAlign: 'left', cursor: 'pointer', ...card, padding: 12, minHeight: 88, display: 'flex', flexDirection: 'column', gap: 5, fontFamily: 'inherit', position: 'relative' }}>
                {cart[i] ? <span style={{ position: 'absolute', top: 8, right: 8, minWidth: 22, height: 22, borderRadius: 11, background: P.acc, color: '#fff', fontSize: 11, fontWeight: 800, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '0 6px' }}>{cart[i]}</span> : null}
                <span style={{ width: 28, height: 28, borderRadius: 8, background: P.accPale, color: P.acc, display: 'flex', alignItems: 'center', justifyContent: 'center' }}><Icon n="plus" s={15} /></span>
                <span style={{ fontSize: 12.5, fontWeight: 600, lineHeight: 1.25 }}>{it.n}</span>
                <span style={{ fontSize: 12.5, fontWeight: 800, color: P.acc }}>{money(it.p, fx)}</span>
              </button>
            ))}
          </div>
          <Ghost on={() => setScan('aim')} icon="camera">{tc('pos_sell.scan_product')}</Ghost>
        </>) : (
          <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div aria-hidden="true" style={{ position: 'relative', flex: 1, minHeight: 190, borderRadius: 14, background: 'linear-gradient(160deg,#2b2926,#1a1916)', display: 'flex', alignItems: 'center', justifyContent: 'center', overflow: 'hidden' }}>
              {['tl', 'tr', 'bl', 'br'].map(c => (
                <span key={c} style={{ position: 'absolute', width: 26, height: 26, borderColor: '#fff', borderStyle: 'solid', borderWidth: 0, opacity: .85,
                  ...(c === 'tl' ? { top: 18, left: 18, borderTopWidth: 3, borderLeftWidth: 3, borderTopLeftRadius: 8 } : c === 'tr' ? { top: 18, right: 18, borderTopWidth: 3, borderRightWidth: 3, borderTopRightRadius: 8 } : c === 'bl' ? { bottom: 18, left: 18, borderBottomWidth: 3, borderLeftWidth: 3, borderBottomLeftRadius: 8 } : { bottom: 18, right: 18, borderBottomWidth: 3, borderRightWidth: 3, borderBottomRightRadius: 8 }) }} />
              ))}
              <svg width="64" height="96" viewBox="0 0 64 96" fill="none" aria-hidden="true">
                <rect x="20" y="4" width="24" height="12" rx="3" fill="#d08a59"/><rect x="12" y="16" width="40" height="76" rx="10" fill="#f3d9c2"/><rect x="18" y="38" width="28" height="30" rx="4" fill="#fff" opacity=".85"/>
              </svg>
              {scan === 'reading' && <span className="ipos-dots" style={{ position: 'absolute', bottom: 16 }}><i/><i/><i/></span>}
            </div>
            <div style={{ textAlign: 'center', fontSize: 12.5, fontWeight: 700, color: P.muted, minHeight: 18 }} role="status">{scan === 'reading' ? tc('pos_sell.identifying_product') : scan === 'aim' ? tc('landing.moat_demo_pointlabel') : ''}</div>
            {scan === 'found' ? (
              <div style={{ ...card, padding: 12, display: 'flex', alignItems: 'center', gap: 12 }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ ...cap, fontSize: 10 }}>{tc('pos_sell.scanned_item')}</div>
                  <div style={{ fontSize: 14, fontWeight: 800 }}>{RETAIL[SCAN_INDEX].n}</div>
                  <div style={{ fontSize: 13, fontWeight: 800, color: P.acc }}>{money(RETAIL[SCAN_INDEX].p, fx)}</div>
                </div>
                <Primary on={() => { add(SCAN_INDEX); setScan('off') }} icon="plus">{tc('pos_sell.add_to_cart')}</Primary>
              </div>
            ) : (
              <div style={{ display: 'flex', gap: 8 }}>
                <Ghost on={() => setScan('off')}>{tc('landing.till_back')}</Ghost>
                <div style={{ flex: 1 }}><Primary on={capture} disabled={scan === 'reading'} icon="camera">{tc('pos_sell.capture')}</Primary></div>
              </div>
            )}
          </div>
        )}
        {scan === 'off' && <Primary on={() => f.go(2)} disabled={!count} icon="cart">{tc('pos_sell.view_cart', { n: count, sym: '', total: money(total, fx) })}</Primary>}
      </Panel>
    )}

    {f.cur === 2 && (
      <Panel>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
          <span style={{ fontSize: 14, fontWeight: 800 }}>{tc('pos_sell.cart')}</span>
          <span style={{ fontSize: 12, color: P.muted }}>{tc('landing.moat_demo_items', { n: count })}</span>
        </div>
        <div style={{ flex: 1, overflow: 'auto', maxHeight: 230 }}>
          {lines.length === 0 ? <div style={{ height: 120, display: 'flex', alignItems: 'center', justifyContent: 'center', color: P.muted, fontSize: 13 }}>{tc('pos_sell.cart_empty')}</div> : lines.map(l => (
            <div key={l.i} className="ipos-line" style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '7px 2px' }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 13, fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{l.it.n}</div>
                <div style={{ fontSize: 11, color: P.muted }}>{money(l.it.p, fx)}</div>
              </div>
              <Qty q={l.q} onDec={() => dec(l.i)} onInc={() => add(l.i)} name={l.it.n} />
              <span style={{ fontSize: 13, fontWeight: 800, minWidth: 56, textAlign: 'right' }}>{money(l.it.p * l.q, fx)}</span>
            </div>
          ))}
        </div>
        <Total label={tc('pos_sell.total')} value={money(total, fx)} />
        <div style={{ display: 'flex', gap: 8 }}>
          <Ghost on={() => f.go(1)} icon="plus">{tc('pos_sell.add_item').replace(/^\+\s*/, '')}</Ghost>
          <div style={{ flex: 1 }}><Primary on={() => f.go(3)} disabled={!count} icon="card">{tc('pos_sell.checkout')}</Primary></div>
        </div>
      </Panel>
    )}

    {f.cur === 3 && (
      <Panel>
        <Total label={tc('pos_sell.total_to_collect')} value={money(total, fx)} big />
        <PayPick tc={tc} sel={pay} set={setPay} />
        <div>
          <label htmlFor="ipos-phone" style={{ ...cap, display: 'block', marginBottom: 6 }}>{tc('pos_sell.customer_phone_label')}</label>
          <input id="ipos-phone" type="tel" inputMode="tel" autoComplete="off" value={phone} onChange={e => setPhone(e.target.value)} placeholder="712 345 678"
            style={{ width: '100%', minHeight: 44, padding: '10px 12px', borderRadius: 10, border: `1px solid ${P.border}`, fontSize: 16, fontFamily: 'inherit', background: P.surface, color: P.ink }} />
          <div style={{ fontSize: 11, color: P.muted, marginTop: 5 }}>{tc('pos_sell.whatsapp_receipt_note')}</div>
        </div>
        <div style={{ flex: 1 }} />
        <Primary on={complete} disabled={busy || !count}>
          {busy ? <><span className="ipos-dots"><i/><i/><i/></span>{pay === 1 ? tc('landing.moat_demo_pay_mpesa') : tc('pos_sell.processing')}</> : tc('pos_sell.complete_btn', { sym: '', total: money(total, fx) })}
        </Primary>
      </Panel>
    )}

    {f.cur === 4 && (
      <div className="ipos-screen" style={{ ...card, flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', padding: 22, textAlign: 'center', minHeight: 340, gap: 6 }} role="status">
        <span className="ipos-pop" style={{ width: 60, height: 60, borderRadius: '50%', background: P.success, display: 'flex', alignItems: 'center', justifyContent: 'center', marginBottom: 10, color: '#fff' }}><Icon n="check" s={30} /></span>
        <div style={{ fontSize: 16, fontWeight: 800 }}>{tc('pos_sell.sale_complete')}</div>
        <div style={{ fontSize: 13, color: P.muted, marginBottom: 10 }}>{money(total, fx)} · {tc('landing.hero_till_saved')}</div>
        {sent
          ? <div style={{ display: 'inline-flex', alignItems: 'center', gap: 7, color: P.success, fontWeight: 800, fontSize: 13, minHeight: 44 }}><Icon n="check" s={16} />{tc('pos_sell.receipt_sent')}</div>
          : <Primary on={() => setSent(true)} icon="chat">{tc('pos_sell.send_whatsapp_receipt')}</Primary>}
        <div style={{ marginTop: 6 }}><Ghost on={again} icon="plus">{tc('pos_sell.new_sale_btn')}</Ghost></div>
      </div>
    )}
  </>)
}

// ── RESTAURANT — floor → order → kitchen → bill ──────────────────────────────────────────
function RestaurantFlow({ tc, fx }: { tc: Tc; fx?: Fx }) {
  const f = useFlow()
  const [table, setTable] = useState<number | null>(null)
  const [cart, setCart] = useState<Record<number, number>>({})
  const [ready, setReady] = useState(false)
  const [pay, setPay] = useState(0)
  const [paid, setPaid] = useState(false)
  const lines = Object.entries(cart).map(([i, q]) => ({ i: +i, q, it: MENU[+i] })).filter(l => l.it)
  const count = lines.reduce((s, l) => s + l.q, 0)
  const total = lines.reduce((s, l) => s + l.it.p * l.q, 0)
  const add = (i: number) => setCart(c => ({ ...c, [i]: (c[i] || 0) + 1 }))
  const dec = (i: number) => setCart(c => { const q = (c[i] || 0) - 1; const n = { ...c }; if (q <= 0) delete n[i]; else n[i] = q; return n })
  const again = () => { setTable(null); setCart({}); setReady(false); setPay(0); setPaid(false); f.reset() }
  const steps = [
    { icon: 'table' as const, k: 'pos_restaurant.tabFloor' }, { icon: 'clipboard' as const, k: 'pos_restaurant.tabOrders' },
    { icon: 'flame' as const, k: 'pos_restaurant.tabKitchen' }, { icon: 'receipt' as const, k: 'landing.till_step_bill' },
  ]
  if (paid) return <Done tc={tc} sub={`${tc('pos_restaurant.tableLabel')} ${table} · ${tc('landing.hero_till_saved')}`} onAgain={again} again={tc('pos_sell.new_sale_btn')} />
  return (<>
    <StepBar steps={steps} cur={f.cur} max={f.max} go={f.go} tc={tc} />
    {f.cur === 0 && (
      <Panel>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3,1fr)', gap: 10 }}>
          {TABLES.map(t => (
            <button key={t.n} disabled={t.busy} onClick={() => { setTable(t.n); f.go(1) }} className="ipos-tap"
              aria-label={`${tc('pos_restaurant.tableLabel')} ${t.n} — ${t.busy ? tc('landing.till_busy') : tc('landing.till_free')}`}
              style={{ minHeight: 84, borderRadius: 14, cursor: t.busy ? 'default' : 'pointer', fontFamily: 'inherit', border: `1.5px solid ${t.busy ? 'transparent' : P.border}`, background: t.busy ? P.accPale : P.surface, color: P.ink, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 4 }}>
              <span style={{ fontSize: 20, fontWeight: 900, color: t.busy ? P.acc : P.ink }}>{t.n}</span>
              <span style={{ fontSize: 11, fontWeight: 700, color: t.busy ? P.acc : P.success }}>● {t.busy ? tc('landing.till_busy') : tc('landing.till_free')}</span>
            </button>
          ))}
        </div>
        <div style={{ flex: 1 }} />
        <div style={{ fontSize: 12, color: P.muted, textAlign: 'center' }}>{tc('landing.till_tap_table')}</div>
      </Panel>
    )}
    {f.cur === 1 && (
      <Panel>
        <div style={{ fontSize: 13, fontWeight: 800 }}>{tc('pos_restaurant.tableLabel')} {table}</div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill,minmax(118px,1fr))', gap: 10, overflow: 'auto', maxHeight: 220 }}>
          {MENU.map((it, i) => (
            <button key={i} onClick={() => add(i)} className="ipos-tap" aria-label={it.n + ' ' + money(it.p, fx)}
              style={{ textAlign: 'left', cursor: 'pointer', ...card, padding: 11, minHeight: 70, fontFamily: 'inherit', display: 'flex', flexDirection: 'column', gap: 4, position: 'relative' }}>
              {cart[i] ? <span style={{ position: 'absolute', top: 7, right: 7, minWidth: 22, height: 22, borderRadius: 11, background: P.acc, color: '#fff', fontSize: 11, fontWeight: 800, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '0 6px' }}>{cart[i]}</span> : null}
              <span style={{ fontSize: 12.5, fontWeight: 600 }}>{it.n}</span>
              <span style={{ fontSize: 12.5, fontWeight: 800, color: P.acc }}>{money(it.p, fx)}</span>
            </button>
          ))}
        </div>
        <div style={{ flex: 1 }} />
        <Total label={tc('pos_sell.total')} value={money(total, fx)} />
        <Primary on={() => f.go(2)} disabled={!count} icon="flame">{tc('landing.till_a_order')}</Primary>
      </Panel>
    )}
    {f.cur === 2 && (
      <Panel>
        <div style={{ ...card, padding: 14, borderColor: ready ? P.success : P.border }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
            <span style={{ fontSize: 14, fontWeight: 800 }}>{tc('pos_restaurant.tableLabel')} {table}</span>
            <span style={{ fontSize: 11.5, fontWeight: 800, padding: '4px 10px', borderRadius: 9999, background: ready ? P.successPale : P.accPale, color: ready ? P.success : P.acc }}>● {ready ? tc('landing.till_ready') : tc('landing.till_new')}</span>
          </div>
          {lines.map(l => <div key={l.i} style={{ fontSize: 13, padding: '3px 0' }}><b>{l.q}×</b> {l.it.n}</div>)}
        </div>
        <div style={{ flex: 1 }} />
        {!ready ? <Primary on={() => setReady(true)} icon="check">{tc('landing.till_mark_ready')}</Primary> : <Primary on={() => f.go(3)} icon="receipt">{tc('landing.till_step_bill')}</Primary>}
      </Panel>
    )}
    {f.cur === 3 && (
      <Panel>
        <Total label={`${tc('pos_restaurant.tableLabel')} ${table}`} value={money(total, fx)} big />
        <PayPick tc={tc} sel={pay} set={setPay} />
        <div style={{ flex: 1 }} />
        <Primary on={() => setPaid(true)}>{tc('pos_sell.complete_btn', { sym: '', total: money(total, fx) })}</Primary>
      </Panel>
    )}
  </>)
}

// ── SALON — bookings → client → checkout ─────────────────────────────────────────────────
function SalonFlow({ tc, fx }: { tc: Tc; fx?: Fx }) {
  const f = useFlow()
  const [sel, setSel] = useState(0)
  const [oil, setOil] = useState(false)
  const [pay, setPay] = useState(0)
  const [paid, setPaid] = useState(false)
  const b = BOOKINGS[sel]
  const total = b.p + (oil ? SALON_PRODUCT.p : 0)
  const again = () => { setSel(0); setOil(false); setPay(0); setPaid(false); f.reset() }
  const steps = [
    { icon: 'calendar' as const, k: 'pos_salon.tabBookings' }, { icon: 'user' as const, k: 'pos_salon.tabClients' }, { icon: 'card' as const, k: 'pos_sell.checkout' },
  ]
  if (paid) return <Done tc={tc} sub={`${b.who} · ${b.svc}`} onAgain={again} again={tc('pos_sell.new_sale_btn')} />
  return (<>
    <StepBar steps={steps} cur={f.cur} max={f.max} go={f.go} tc={tc} />
    {f.cur === 0 && (
      <Panel>
        <div style={{ ...cap }}>{tc('pos_salon.todayTimeline')}</div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, flex: 1, overflow: 'auto', maxHeight: 230 }}>
          {BOOKINGS.map((x, i) => (
            <button key={x.t} onClick={() => setSel(i)} aria-pressed={sel === i} className="ipos-tap"
              style={{ display: 'flex', alignItems: 'center', gap: 12, minHeight: 56, padding: '10px 12px', borderRadius: 12, cursor: 'pointer', fontFamily: 'inherit', textAlign: 'left', border: `1.5px solid ${sel === i ? P.acc : P.border}`, background: sel === i ? P.accPale : P.surface, color: P.ink }}>
              <span style={{ fontSize: 13, fontWeight: 900, minWidth: 44, fontVariantNumeric: 'tabular-nums' }}>{x.t}</span>
              <span style={{ flex: 1, minWidth: 0 }}>
                <span style={{ display: 'block', fontSize: 13, fontWeight: 700 }}>{x.who}</span>
                <span style={{ display: 'block', fontSize: 11.5, color: P.muted }}>{x.svc} · {x.who2}</span>
              </span>
              <span style={{ fontSize: 12.5, fontWeight: 800, color: P.acc }}>{money(x.p, fx)}</span>
            </button>
          ))}
        </div>
        <Primary on={() => f.go(1)} icon="user">{tc('pos_salon.tabClients')} · {b.who}</Primary>
      </Panel>
    )}
    {f.cur === 1 && (
      <Panel>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <span style={{ width: 52, height: 52, borderRadius: '50%', background: P.accPale, color: P.acc, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 22, fontWeight: 900 }} aria-hidden="true">{b.who[0]}</span>
          <div>
            <div style={{ fontSize: 16, fontWeight: 800 }}>{b.who}</div>
            <div style={{ fontSize: 12, color: P.muted }}>{b.t} · {b.svc}</div>
          </div>
        </div>
        <div style={{ display: 'flex', gap: 10 }}>
          <Kpi label={tc('pos_salon.visitHistory', { n: b.visits })} value={String(b.visits)} />
          <Kpi label={tc('landing.till_total_spent')} value={money(b.spent, fx)} />
        </div>
        <div style={{ flex: 1 }} />
        <Primary on={() => f.go(2)} icon="card">{tc('landing.till_a_charge')} · {money(b.p, fx)}</Primary>
      </Panel>
    )}
    {f.cur === 2 && (
      <Panel>
        <div style={{ ...card, padding: 12 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13, fontWeight: 700 }}><span>{b.svc}</span><span>{money(b.p, fx)}</span></div>
          <button onClick={() => setOil(o => !o)} aria-pressed={oil} className="ipos-tap"
            style={{ marginTop: 10, width: '100%', minHeight: 44, borderRadius: 10, cursor: 'pointer', fontFamily: 'inherit', fontSize: 12.5, fontWeight: 700, display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '8px 12px', border: `1.5px dashed ${oil ? P.acc : P.border}`, background: oil ? P.accPale : P.surface, color: oil ? P.acc : P.ink }}>
            <span>{oil ? '✓ ' : '+ '}{tc('pos_salon.tabProducts')}: {SALON_PRODUCT.n}</span><span>{money(SALON_PRODUCT.p, fx)}</span>
          </button>
        </div>
        <Total label={tc('pos_sell.total_to_collect')} value={money(total, fx)} big />
        <PayPick tc={tc} sel={pay} set={setPay} />
        <div style={{ flex: 1 }} />
        <Primary on={() => setPaid(true)}>{tc('pos_sell.complete_btn', { sym: '', total: money(total, fx) })}</Primary>
      </Panel>
    )}
  </>)
}

// ── REPAIR — intake → tickets → collect ──────────────────────────────────────────────────
function RepairFlow({ tc, fx }: { tc: Tc; fx?: Fx }) {
  const f = useFlow()
  const [dev, setDev] = useState<number | null>(null)
  const [flt, setFlt] = useState<number | null>(null)
  const [status, setStatus] = useState(0)
  const [pay, setPay] = useState(0)
  const [paid, setPaid] = useState(false)
  const quote = flt !== null ? REP_FAULTS[flt].p : 0
  const again = () => { setDev(null); setFlt(null); setStatus(0); setPay(0); setPaid(false); f.reset() }
  const steps = [
    { icon: 'wrench' as const, k: 'landing.till_step_intake' }, { icon: 'clipboard' as const, k: 'landing.till_step_tickets' }, { icon: 'card' as const, k: 'landing.till_a_collect' },
  ]
  const chip = (k: string, on?: boolean) => (
    <span style={{ fontSize: 11, fontWeight: 800, padding: '4px 10px', borderRadius: 9999, background: on ? P.successPale : P.accPale, color: on ? P.success : P.acc, whiteSpace: 'nowrap' }}>● {tc('pos_repair.' + k)}</span>
  )
  if (paid) return <Done tc={tc} sub={REP_DEVICES[dev ?? 1] + ' · ' + REP_FAULTS[flt ?? 0].n} onAgain={again} again={tc('pos_sell.new_sale_btn')} title={tc('pos_repair.statusCollected')} />
  return (<>
    <StepBar steps={steps} cur={f.cur} max={f.max} go={f.go} tc={tc} />
    {f.cur === 0 && (
      <Panel>
        {[{ label: tc('landing.till_rep_device'), opts: REP_DEVICES, sel: dev, on: setDev }, { label: tc('landing.till_rep_fault'), opts: REP_FAULTS.map(x => x.n), sel: flt, on: setFlt }].map(r => (
          <div key={r.label}>
            <div style={{ ...cap, marginBottom: 8 }}>{r.label}</div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>{r.opts.map((o, i) => <Chip key={o} sel={r.sel === i} on={() => r.on(i)}>{o}</Chip>)}</div>
          </div>
        ))}
        <div style={{ flex: 1 }} />
        <Total label={`${tc('landing.till_rep_quote')}${dev !== null ? ` · ${REP_DEVICES[dev]}` : ''}`} value={money(quote, fx)} />
        <Primary on={() => f.go(1)} disabled={dev === null || flt === null} icon="check">{tc('landing.till_rep_start')}</Primary>
      </Panel>
    )}
    {f.cur === 1 && (
      <Panel>
        <div style={{ ...cap }}>{tc('pos_repair.ticketsTracked', { n: 3 })}</div>
        {[{ id: '#1042', d: 'Samsung A14', k: 'statusInProgress' }, { id: '#1043', d: 'HP Laptop', k: 'statusWaitingParts' }].map(t => (
          <div key={t.id} style={{ ...card, padding: '10px 12px', display: 'flex', alignItems: 'center', gap: 10 }}>
            <span style={{ fontSize: 12, fontWeight: 800, color: P.muted }}>{t.id}</span><span style={{ flex: 1, fontSize: 13, fontWeight: 700 }}>{t.d}</span>{chip(t.k)}
          </div>
        ))}
        <div style={{ ...card, padding: '10px 12px', display: 'flex', alignItems: 'center', gap: 10, borderColor: P.acc }}>
          <span style={{ fontSize: 12, fontWeight: 800, color: P.acc }}>#1044</span>
          <span style={{ flex: 1, fontSize: 13, fontWeight: 700 }}>{REP_DEVICES[dev ?? 1]} · {REP_FAULTS[flt ?? 0].n}</span>
          {chip(REP_STATUS_KEYS[status], status === 2)}
        </div>
        <div style={{ flex: 1 }} />
        {status < 2
          ? <Primary on={() => setStatus(s => s + 1)} icon="check">{tc('pos_repair.' + REP_STATUS_KEYS[status + 1])}</Primary>
          : <Primary on={() => f.go(2)} icon="card">{tc('landing.till_a_collect')}</Primary>}
      </Panel>
    )}
    {f.cur === 2 && (
      <Panel>
        <div style={{ ...card, padding: 12 }}>
          <div style={{ fontSize: 13, fontWeight: 800, marginBottom: 8 }}>{REP_DEVICES[dev ?? 1]} · {REP_FAULTS[flt ?? 0].n}</div>
          {[['pos_repair.ticketDetailCostParts', Math.round((REP_FAULTS[flt ?? 0].p) * 0.4)], ['pos_repair.ticketDetailCostLabor', Math.round((REP_FAULTS[flt ?? 0].p) * 0.6)]].map(([k, v]) => (
            <div key={k as string} style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12.5, color: P.muted, padding: '3px 0' }}><span>{tc(k as string)}</span><span>{money(v as number, fx)}</span></div>
          ))}
        </div>
        <Total label={tc('pos_repair.ticketDetailCostFinal')} value={money(REP_FAULTS[flt ?? 0].p, fx)} big />
        <PayPick tc={tc} sel={pay} set={setPay} />
        <div style={{ flex: 1 }} />
        <Primary on={() => setPaid(true)}>{tc('pos_sell.complete_btn', { sym: '', total: money(REP_FAULTS[flt ?? 0].p, fx) })}</Primary>
      </Panel>
    )}
  </>)
}

// ── FACTORY — overview → production → quality → dispatch ─────────────────────────────────
function FactoryFlow({ tc, fx }: { tc: Tc; fx?: Fx }) {
  const f = useFlow()
  const [q, setQ] = useState<Record<number, number>>({})
  const [checks, setChecks] = useState<(boolean | null)[]>([null, null, null])
  const [dispatched, setDispatched] = useState(false)
  const units = Object.values(q).reduce((s, n) => s + n, 0)
  const value = FAC_ITEMS.reduce((s, it, i) => s + it.p * (q[i] || 0), 0)
  const set = (i: number, d: number) => setQ(c => { const n = Math.max(0, (c[i] || 0) + d); const o = { ...c }; if (n === 0) delete o[i]; else o[i] = n; return o })
  const again = () => { setQ({}); setChecks([null, null, null]); setDispatched(false); f.reset() }
  const steps = [
    { icon: 'bars' as const, k: 'pos_factory.tabOverview' }, { icon: 'factory' as const, k: 'pos_factory.tabProduction' },
    { icon: 'shield' as const, k: 'pos_factory.tabQuality' }, { icon: 'truck' as const, k: 'pos_factory.tabDispatch' },
  ]
  const allPass = checks.every(c => c === true)
  if (dispatched) return <Done tc={tc} title={tc('landing.till_fac_dispatched')} sub={units + ' ' + tc('landing.till_fac_units')} onAgain={again} again={tc('pos_sell.new_sale_btn')} />
  return (<>
    <StepBar steps={steps} cur={f.cur} max={f.max} go={f.go} tc={tc} />
    {f.cur === 0 && (
      <Panel>
        <div style={{ display: 'flex', gap: 10 }}>
          <Kpi label={tc('pos_factory.unitsProduced')} value="1,240" />
          <Kpi label={tc('pos_factory.productionEfficiencyLabel')} value="94%" />
        </div>
        <div style={{ ...card, padding: 14 }}>
          {[['pos_factory.produced', 1240, P.acc], ['pos_factory.dispatched', 980, P.success]].map(([k, v, c]) => (
            <div key={k as string} style={{ marginBottom: 10 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, fontWeight: 700, marginBottom: 4 }}><span>{tc(k as string)}</span><span>{(v as number).toLocaleString('en-US')}</span></div>
              <div style={{ height: 10, borderRadius: 6, background: P.bg }}><div style={{ width: `${((v as number) / 1240) * 100}%`, height: '100%', borderRadius: 6, background: c as string }} /></div>
            </div>
          ))}
        </div>
        <div style={{ flex: 1 }} />
        <Primary on={() => f.go(1)} icon="factory">{tc('pos_factory.tabProduction')}</Primary>
      </Panel>
    )}
    {f.cur === 1 && (
      <Panel>
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 8, overflow: 'auto', maxHeight: 250 }}>
          {FAC_ITEMS.map((it, i) => (
            <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '9px 12px', background: P.bg, borderRadius: 12 }}>
              <div style={{ flex: 1 }}><div style={{ fontSize: 13, fontWeight: 600 }}>{it.n}</div><div style={{ fontSize: 11, color: P.muted }}>{money(it.p, fx)}</div></div>
              <Qty q={q[i] || 0} onDec={() => set(i, -1)} onInc={() => set(i, 1)} name={it.n} />
            </div>
          ))}
        </div>
        <Total label={tc('landing.till_fac_output')} value={`${units} ${tc('landing.till_fac_units')}`} />
        <Primary on={() => f.go(2)} disabled={units === 0} icon="check">{tc('pos_factory.productionLog')}</Primary>
      </Panel>
    )}
    {f.cur === 2 && (
      <Panel>
        {FAC_CHECKS.map((k, i) => (
          <div key={k} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 12px', borderRadius: 12, background: checks[i] === true ? P.successPale : P.bg }}>
            <span style={{ flex: 1, fontSize: 13, fontWeight: 700 }}>{tc('landing.' + k)}</span>
            {([true, false] as const).map(v => (
              <button key={String(v)} onClick={() => setChecks(c => c.map((x, j) => j === i ? v : x))} aria-pressed={checks[i] === v} className="ipos-tap"
                style={{ minHeight: 40, minWidth: 64, borderRadius: 10, cursor: 'pointer', fontFamily: 'inherit', fontSize: 12, fontWeight: 800, border: `1.5px solid ${checks[i] === v ? (v ? P.success : '#dc2626') : P.border}`, background: checks[i] === v ? (v ? P.success : '#dc2626') : P.surface, color: checks[i] === v ? '#fff' : P.ink }}>
                {v ? '✓ ' + tc('landing.till_pass') : '✕ ' + tc('landing.till_fail')}
              </button>
            ))}
          </div>
        ))}
        <div style={{ flex: 1 }} />
        <Primary on={() => f.go(3)} disabled={!allPass} icon="shield">{tc('landing.till_approve')}</Primary>
      </Panel>
    )}
    {f.cur === 3 && (
      <Panel>
        <div style={{ ...card, padding: 14 }}>
          <div style={{ ...cap, marginBottom: 6 }}>{tc('landing.till_waybill')}</div>
          {FAC_ITEMS.map((it, i) => q[i] ? <div key={i} style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13, padding: '3px 0' }}><span><b>{q[i]}×</b> {it.n}</span><span>{money(it.p * q[i], fx)}</span></div> : null)}
        </div>
        <Total label={tc('pos_sell.total')} value={money(value, fx)} big />
        <div style={{ flex: 1 }} />
        <Primary on={() => setDispatched(true)} icon="truck">{tc('landing.till_a_dispatch')}</Primary>
      </Panel>
    )}
  </>)
}

// ── LOGISTICS — intake → dispatch → deliver → dashboard ──────────────────────────────────
function LogisticsFlow({ tc, fx }: { tc: Tc; fx?: Fx }) {
  const f = useFlow()
  const [parcels, setParcels] = useState(LOG_SEED)
  const [dest, setDest] = useState<number | null>(null)
  const [cod, setCod] = useState<number | null>(null)
  const [rider, setRider] = useState<Record<number, number>>({})
  const [del, setDel] = useState<Record<number, boolean>>({})
  const delivered = parcels.filter((_, i) => del[i])
  const codIn = delivered.reduce((s, p) => s + p.cod, 0)
  const register = () => { if (dest === null || cod === null) return; setParcels(p => [...p, { id: 'KE-' + (4501 + p.length), to: LOG_DEST[dest], cod: LOG_COD[cod] }]); setDest(null); setCod(null); f.go(1) }
  const again = () => { setParcels(LOG_SEED); setDest(null); setCod(null); setRider({}); setDel({}); f.reset() }
  const steps = [
    { icon: 'box' as const, k: 'landing.till_step_intake' }, { icon: 'truck' as const, k: 'landing.till_a_dispatch' },
    { icon: 'pin' as const, k: 'landing.till_step_deliver' }, { icon: 'bars' as const, k: 'landing.till_step_dash' },
  ]
  return (<>
    <StepBar steps={steps} cur={f.cur} max={f.max} go={f.go} tc={tc} />
    {f.cur === 0 && (
      <Panel>
        <div><div style={{ ...cap, marginBottom: 8 }}>{tc('landing.till_log_to')}</div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>{LOG_DEST.map((d, i) => <Chip key={d} sel={dest === i} on={() => setDest(i)}>{d}</Chip>)}</div></div>
        <div><div style={{ ...cap, marginBottom: 8 }}>COD</div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>{LOG_COD.map((c, i) => <Chip key={c} sel={cod === i} on={() => setCod(i)}>{money(c, fx)}</Chip>)}</div></div>
        <div style={{ flex: 1 }} />
        <Primary on={register} disabled={dest === null || cod === null} icon="box">{tc('landing.till_log_register')}</Primary>
      </Panel>
    )}
    {f.cur === 1 && (
      <Panel>
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 8, overflow: 'auto', maxHeight: 250 }}>
          {parcels.map((p, i) => (
            <div key={p.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '9px 12px', background: P.bg, borderRadius: 12 }}>
              <div style={{ flex: 1, minWidth: 0 }}><div style={{ fontSize: 12.5, fontWeight: 700 }}>{p.id} · {p.to}</div><div style={{ fontSize: 11, color: P.muted }}>COD {money(p.cod, fx)}</div></div>
              <button onClick={() => setRider(r => ({ ...r, [i]: ((r[i] ?? 0) + 1) % RIDERS.length }))} className="ipos-tap" aria-label={tc('landing.till_log_rider') + ' ' + RIDERS[rider[i] ?? 0]}
                style={{ minHeight: 40, padding: '8px 12px', borderRadius: 10, border: `1px solid ${P.border}`, background: P.surface, fontFamily: 'inherit', fontSize: 12, fontWeight: 700, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <Icon n="user" s={14} />{RIDERS[rider[i] ?? 0]}
              </button>
            </div>
          ))}
        </div>
        <Primary on={() => f.go(2)} icon="truck">{tc('landing.till_a_dispatch')}</Primary>
      </Panel>
    )}
    {f.cur === 2 && (
      <Panel>
        <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, fontWeight: 700 }}>
          <span style={{ color: P.muted }}>{tc('landing.vert_logistics_name')}</span>
          <span style={{ color: delivered.length === parcels.length ? P.success : P.muted }}>{tc('landing.till_log_progress', { done: delivered.length, total: parcels.length })}</span>
        </div>
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 8, overflow: 'auto', maxHeight: 240 }}>
          {parcels.map((p, i) => { const d = !!del[i]; return (
            <div key={p.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '9px 12px', background: d ? P.successPale : P.bg, borderRadius: 12 }}>
              <span style={{ width: 30, height: 30, borderRadius: 8, background: d ? P.success : P.accPale, color: d ? '#fff' : P.acc, display: 'flex', alignItems: 'center', justifyContent: 'center' }}><Icon n={d ? 'check' : 'box'} s={15} /></span>
              <div style={{ flex: 1, minWidth: 0 }}><div style={{ fontSize: 12.5, fontWeight: 700 }}>{p.id} · {p.to}</div><div style={{ fontSize: 11, color: P.muted }}>COD {money(p.cod, fx)}</div></div>
              <button onClick={() => setDel(c => ({ ...c, [i]: !c[i] }))} aria-pressed={d} className="ipos-tap"
                style={{ minHeight: 40, padding: '8px 13px', borderRadius: 10, cursor: 'pointer', fontFamily: 'inherit', fontSize: 12, fontWeight: 700, border: `1px solid ${d ? 'transparent' : P.border}`, background: d ? P.success : P.surface, color: d ? '#fff' : P.ink }}>
                {d ? tc('landing.till_log_done') : tc('landing.till_log_deliver')}
              </button>
            </div>
          )})}
        </div>
        <Primary on={() => f.go(3)} disabled={delivered.length === 0} icon="bars">{tc('landing.till_step_dash')}</Primary>
      </Panel>
    )}
    {f.cur === 3 && (
      <Panel>
        <div style={{ display: 'flex', gap: 10 }}>
          <Kpi label={tc('landing.till_log_delivered')} value={`${delivered.length}/${parcels.length}`} />
          <Kpi label={tc('landing.till_log_cod_in')} value={money(codIn, fx)} />
        </div>
        <div style={{ ...card, padding: 14 }}>
          <div style={{ height: 12, borderRadius: 6, background: P.bg }}><div style={{ width: `${parcels.length ? (delivered.length / parcels.length) * 100 : 0}%`, height: '100%', borderRadius: 6, background: P.success, transition: 'width .3s ease' }} /></div>
        </div>
        <div style={{ flex: 1 }} />
        <Ghost on={again} icon="plus">{tc('landing.till_log_register')}</Ghost>
      </Panel>
    )}
  </>)
}

export default function InteractivePosDemo({ tc, lang, fx }: { tc: Tc; lang?: string; fx?: Fx }) {
  const [sector, setSector] = useState(0)
  const S = SECTORS[sector]
  return (
    <div style={{ padding: 'clamp(14px,2.4vw,22px)', minHeight: 574, display: 'flex', flexDirection: 'column', fontFamily: 'var(--font-jakarta), system-ui, sans-serif' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, marginBottom: 14, flexWrap: 'wrap' }}>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, padding: '7px 13px', borderRadius: 9999, background: P.accPale, color: P.acc, fontSize: 12, fontWeight: 800, letterSpacing: '.08em', textTransform: 'uppercase' }}>
          <Icon n="camera" s={15} />{tc('landing.hero_pos_label')}
        </span>
        <span style={{ fontSize: 11.5, color: P.muted, fontWeight: 700 }}>{tc('landing.hero_pos_tag')}</span>
      </div>
      <div role="tablist" aria-label={tc('landing.hero_pos_label')} style={{ display: 'flex', gap: 7, marginBottom: 14, overflowX: 'auto', paddingBottom: 2 }}>
        {SECTORS.map((s, z) => { const on = z === sector; return (
          <button key={s.id} role="tab" aria-selected={on} onClick={() => setSector(z)} className="ipos-tap"
            style={{ flexShrink: 0, minHeight: 44, display: 'inline-flex', alignItems: 'center', gap: 7, padding: '8px 15px', borderRadius: 9999, cursor: 'pointer', fontFamily: 'inherit', fontSize: 13, fontWeight: 700, border: `1px solid ${on ? 'transparent' : P.border}`, background: on ? P.acc : P.surface, color: on ? '#fff' : P.ink }}>
            <Icon n={s.icon} s={16} />{tc('landing.' + s.nameKey)}
          </button>
        )})}
      </div>

      <div key={S.id} style={{ flex: 1, display: 'flex', flexDirection: 'column' }}>
        {S.id === 'retail' && <RetailFlow tc={tc} fx={fx} />}
        {S.id === 'restaurant' && <RestaurantFlow tc={tc} fx={fx} />}
        {S.id === 'salon' && <SalonFlow tc={tc} fx={fx} />}
        {S.id === 'repair' && <RepairFlow tc={tc} fx={fx} />}
        {S.id === 'factory' && <FactoryFlow tc={tc} fx={fx} />}
        {S.id === 'logistics' && <LogisticsFlow tc={tc} fx={fx} />}
      </div>

      <div style={{ textAlign: 'center', marginTop: 'clamp(12px,2vw,18px)' }}>
        <p style={{ fontSize: 12.5, color: P.muted, lineHeight: 1.55, maxWidth: 640, margin: '0 auto 12px' }}>{tc('landing.hero_pos_caption')}</p>
        <a href={`https://pos.askbiz.co/preview${lang ? `?lang=${lang}` : ''}`} target="_blank" rel="noopener noreferrer" style={{ display: 'inline-flex', alignItems: 'center', gap: 8, padding: '10px 18px', borderRadius: 9999, background: P.acc, color: '#fff', fontSize: 13, fontWeight: 800, textDecoration: 'none', boxShadow: '0 8px 22px rgba(208,138,89,.32)' }}>
          {tc('landing.hero_pos_try')}
          <span style={{ width: 21, height: 21, borderRadius: '50%', background: 'rgba(255,255,255,.22)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M7 17L17 7M9 7h8v8"/></svg>
          </span>
        </a>
      </div>

      <style>{`
        .ipos-qty{display:inline-flex;align-items:center;justify-content:center;width:34px;height:34px;padding:0;line-height:1;border-radius:9px;border:1px solid ${P.border};background:${P.bg};cursor:pointer;font-size:16px;font-weight:700;color:${P.ink};font-family:inherit}
        .ipos-tap{transition:transform .12s ease,background-color .15s ease}.ipos-tap:active:not(:disabled){transform:scale(.97)}
        .ipos-tap:focus-visible,.ipos-qty:focus-visible,input:focus-visible{outline:3px solid ${P.acc};outline-offset:2px}
        .ipos-screen{animation:ipos-in .28s ease-out}
        .ipos-pop{animation:ipos-pop .45s cubic-bezier(.2,1.3,.4,1)}
        @keyframes ipos-in{0%{opacity:0;transform:translateX(10px)}100%{opacity:1;transform:translateX(0)}}
        @keyframes ipos-pop{0%{transform:scale(.4);opacity:0}100%{transform:scale(1);opacity:1}}
        .ipos-dots{display:inline-flex;gap:3px}.ipos-dots i{width:6px;height:6px;border-radius:50%;background:#fff;animation:ipos-blink 1s ease-in-out infinite}
        .ipos-dots i:nth-child(2){animation-delay:.15s}.ipos-dots i:nth-child(3){animation-delay:.3s}
        @keyframes ipos-blink{0%,100%{opacity:.4}50%{opacity:1}}
        @media (prefers-reduced-motion:reduce){.ipos-screen,.ipos-pop,.ipos-dots i{animation:none!important}.ipos-tap{transition:none}}
      `}</style>
    </div>
  )
}
