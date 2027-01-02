'use client'
import { useState, useEffect } from 'react'
import { useRouter } from 'next/navigation'
import { createClient } from '@/lib/supabase/client'
import { useLang } from '@/components/LanguageProvider'
import { formatDate } from '@/lib/i18n-format'

const ADMIN_EMAILS = ['emomery10@gmail.com', 'emomery10@googlemail.com']
const PLAN_COLORS: Record<string, string> = {
  free: '#64748b', growth: '#b45309', business: '#7c3aed', enterprise: '#047857',
}
// Distinguishes an actually-paid plan/seats from a free trial or an admin-granted
// plan with no Stripe/M-Pesa/PesaPal payment behind it — both look identical to
// plan_id/pos_seat_count alone, so surface it explicitly next to each badge.
const PAYMENT_BADGE: Record<string, React.ReactNode> = {
  trial: <span title="Free trial, not yet paid" style={{marginLeft:5,padding:'1px 6px',borderRadius:9999,fontSize:11,fontWeight:700,background:'#2563eb20',color:'#2563eb'}}>TRIAL</span>,
  trial_expired: <span title="Trial period ended, never converted to paid" style={{marginLeft:5,padding:'1px 6px',borderRadius:9999,fontSize:11,fontWeight:700,background:'#dc262620',color:'#dc2626'}}>EXPIRED</span>,
  manual: <span title="Granted manually via admin panel, no payment on file" style={{marginLeft:5,padding:'1px 6px',borderRadius:9999,fontSize:11,fontWeight:700,background:'#d9770620',color:'#d97706'}}>MANUAL</span>,
}
const TABS = ['Overview','Revenue','Users','Activity','Costs','Growth'] as const
type Tab = typeof TABS[number]
const TAB_KEYS: Record<Tab, string> = {
  Overview: 'tab_overview', Revenue: 'tab_revenue', Users: 'tab_users',
  Activity: 'tab_activity', Costs: 'tab_costs', Growth: 'tab_growth',
}

// ── Users tab helpers ──
const USERS_PAGE_SIZE = 25
const BIZ_TYPE_LABELS: Record<string, string> = {
  retail: 'Retail', ecommerce: 'E-commerce', distributor: 'Distributor',
  manufacturer: 'Manufacturer', importer: 'Importer', exporter: 'Exporter',
  services: 'Services', food_bev: 'Food & Beverage',
}
const bizTypeLabel = (t?: string | null) => {
  if (!t) return null
  return BIZ_TYPE_LABELS[t] || t.replace(/_/g, ' ').replace(/\b\w/g, (c: string) => c.toUpperCase())
}
const fmtCompact = (n: number) => n >= 1000 ? (n / 1000).toFixed(1) + 'K' : String(Math.round(n))
const relativeDate = (iso: string | null | undefined, lang: string) => {
  if (!iso) return '—'
  const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  const days = Math.round((startOfDay(new Date()) - startOfDay(new Date(iso))) / 86400000)
  if (days <= 0) return 'Today'
  if (days === 1) return 'Yesterday'
  if (days < 7) return days + 'd ago'
  if (days < 60) return Math.floor(days / 7) + 'w ago'
  return formatDate(lang, iso, { day: 'numeric', month: 'short', year: 'numeric' })
}
// Deterministic per-user colour so the same person always gets the same avatar tint.
const AVATAR_COLORS = ['#2563eb', '#7c3aed', '#b45309', '#047857', '#dc2626', '#0891b2', '#c026d3', '#65a30d']
const hashStr = (s: string) => { let h = 0; for (let i = 0; i < s.length; i++) { h = (h << 5) - h + s.charCodeAt(i); h |= 0 } return Math.abs(h) }
const initialsOf = (name?: string | null, email?: string | null) => {
  const src = (name || '').trim()
  if (src) {
    const parts = src.split(/\s+/).filter(Boolean)
    return parts.length >= 2 ? (parts[0][0] + parts[parts.length - 1][0]).toUpperCase() : src.slice(0, 2).toUpperCase()
  }
  return (email || '?').slice(0, 2).toUpperCase()
}
function Avatar({ name, email, size = 34, online = false }: { name?: string | null; email?: string | null; size?: number; online?: boolean }) {
  const color = AVATAR_COLORS[hashStr(name || email || '') % AVATAR_COLORS.length]
  return (
    <div style={{position:'relative',flexShrink:0}}>
      <div aria-hidden style={{width:size,height:size,borderRadius:'50%',background:color+'1f',color,display:'flex',alignItems:'center',justifyContent:'center',fontSize:Math.round(size*0.38),fontWeight:700,fontFamily:'var(--font-sora)',letterSpacing:'-.02em'}}>
        {initialsOf(name, email)}
      </div>
      {online && (
        <span title="Online now" aria-label="Online now" style={{position:'absolute',bottom:-1,right:-1,width:10,height:10,borderRadius:'50%',background:'#22c55e',border:'2px solid var(--sf)'}} />
      )}
    </div>
  )
}

function KV({ label, value, sub, color, onClick, active }: { label: string; value: any; sub?: string; color?: string; onClick?: () => void; active?: boolean }) {
  const clickable = !!onClick
  return (
    <div
      onClick={onClick}
      role={clickable ? 'button' : undefined}
      tabIndex={clickable ? 0 : undefined}
      aria-expanded={clickable ? !!active : undefined}
      onKeyDown={clickable ? (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onClick!() } } : undefined}
      className={clickable ? 'kv-clickable' : undefined}
      style={{display:'flex',flexDirection:'column',alignItems:'flex-start',position:'relative',padding:'20px 20px 18px',borderRadius:16,border:'1px solid '+(active?(color||'#6366F1'):'var(--b)'),background:'var(--sf)',cursor:clickable?'pointer':'default',minHeight:112,transition:'border-color .18s, box-shadow .18s, transform .18s',boxShadow:active?'0 0 0 3px '+(color||'#6366F1')+'1f':undefined}}
    >
      <div style={{fontSize:13,fontWeight:600,color:'var(--tx3)',textTransform:'uppercase',letterSpacing:'.07em',lineHeight:1.3,marginBottom:'auto',paddingRight:clickable?22:0}}>{label}</div>
      <div style={{fontSize:32,fontWeight:700,fontFamily:'var(--font-sora)',color:color||'var(--tx)',lineHeight:1.05,letterSpacing:'-.02em',marginTop:14}}>{value}</div>
      {sub && <div style={{fontSize:14,color:'var(--tx2)',marginTop:6,lineHeight:1.4}}>{sub}</div>}
      {clickable && (
        <span aria-hidden style={{position:'absolute',top:18,right:18,display:'flex',color:active?(color||'#6366F1'):'var(--tx3)',opacity:active?1:.5,transition:'transform .2s',transform:active?'rotate(180deg)':'none'}}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round"><path d="M6 9l6 6 6-6"/></svg>
        </span>
      )}
    </div>
  )
}

// ── Drill-down helpers (Overview) ──
function DetailShell({ title, subtitle, accent, onClose, children }: { title: string; subtitle?: string; accent: string; onClose: () => void; children: any }) {
  return (
    <div className="ov-detail" style={{marginBottom:28,borderRadius:16,border:'1px solid '+accent+'44',background:'var(--sf)',overflow:'hidden',boxShadow:'0 8px 28px '+accent+'12'}}>
      <div style={{display:'flex',alignItems:'flex-start',justifyContent:'space-between',gap:12,padding:'16px 22px',borderBottom:'1px solid var(--b)',background:accent+'0d'}}>
        <div>
          <div style={{fontSize:17,fontWeight:700,fontFamily:'var(--font-sora)',color:accent,letterSpacing:'-.01em'}}>{title}</div>
          {subtitle && <div style={{fontSize:14,color:'var(--tx3)',marginTop:3}}>{subtitle}</div>}
        </div>
        <button onClick={onClose} aria-label="Close details" style={{flexShrink:0,width:30,height:30,borderRadius:9,border:'1px solid var(--b)',background:'var(--sf)',color:'var(--tx3)',cursor:'pointer',fontSize:20,lineHeight:1,fontFamily:'inherit',display:'flex',alignItems:'center',justifyContent:'center'}}>×</button>
      </div>
      <div style={{padding:'18px 22px'}}>{children}</div>
    </div>
  )
}

function SectionLabel({ children }: { children: any }) {
  return <div style={{fontSize:13,fontWeight:600,color:'var(--tx3)',textTransform:'uppercase',letterSpacing:'.06em',margin:'22px 0 12px'}}>{children}</div>
}

function Chip({ text, color }: { text: string; color: string }) {
  return <span style={{padding:'3px 9px',borderRadius:9999,fontSize:13,fontWeight:600,background:color+'1f',color,textTransform:'capitalize'}}>{text}</span>
}

function ChipStats({ items }: { items: { label: string; value: any }[] }) {
  return (
    <div style={{display:'grid',gridTemplateColumns:'repeat(auto-fill,minmax(128px,1fr))',gap:12}}>
      {items.map(({label,value}) => (
        <div key={label} style={{padding:'12px 14px',borderRadius:12,background:'var(--bg)',border:'1px solid var(--b)'}}>
          <div style={{fontSize:12,color:'var(--tx3)',marginBottom:6,textTransform:'uppercase',letterSpacing:'.06em'}}>{label}</div>
          <div style={{fontSize:20,fontWeight:700,fontFamily:'var(--font-sora)',letterSpacing:'-.01em'}}>{value}</div>
        </div>
      ))}
    </div>
  )
}

function Bar({ label, pct, color, right }: { label: string; pct: number; color: string; right: string }) {
  return (
    <div style={{marginBottom:14}}>
      <div style={{display:'flex',justifyContent:'space-between',marginBottom:6,fontSize:14.5,gap:8}}>
        <span style={{textTransform:'capitalize',fontWeight:500}}>{label}</span>
        <span style={{color:'var(--tx3)',whiteSpace:'nowrap'}}>{right}</span>
      </div>
      <div style={{height:7,borderRadius:4,background:'var(--ev)'}}>
        <div style={{height:'100%',width:Math.min(100,Math.max(0,pct))+'%',background:color,borderRadius:4}} />
      </div>
    </div>
  )
}

function PersonRow({ name, sub, right }: { name: any; sub?: any; right?: any }) {
  return (
    <div style={{display:'flex',alignItems:'center',justifyContent:'space-between',padding:'11px 0',borderBottom:'1px solid var(--b)',gap:12}}>
      <div style={{minWidth:0}}>
        <div style={{fontWeight:600,fontSize:15,whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'}}>{name}</div>
        {sub && <div style={{fontSize:14,color:'var(--tx3)',marginTop:2,whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'}}>{sub}</div>}
      </div>
      {right && <div style={{flexShrink:0}}>{right}</div>}
    </div>
  )
}

function EmptyNote({ text }: { text: string }) {
  return <div style={{textAlign:'center',padding:'24px 12px',color:'var(--tx3)',fontSize:15}}>{text}</div>
}

function MoreNote({ n }: { n: number }) {
  if (n <= 0) return null
  return <div style={{fontSize:14,color:'var(--tx3)',textAlign:'center',paddingTop:10}}>+{n} more</div>
}

function SortHeader({ label, sortKey, active, dir, onClick, align }: { label: string; sortKey: string; active: string; dir: 'asc' | 'desc'; onClick: (k: string) => void; align?: 'left' | 'right' }) {
  const isActive = active === sortKey
  return (
    <th className="no-tap-target" onClick={() => onClick(sortKey)} role="button" tabIndex={0} onKeyDown={e => { if (e.key === 'Enter') onClick(sortKey) }}
      style={{padding:'10px 14px',textAlign:align||'left',fontWeight:600,whiteSpace:'nowrap',color:isActive?'var(--tx)':'var(--tx2)',cursor:'pointer',userSelect:'none'}}>
      <span style={{display:'inline-flex',alignItems:'center',gap:4,flexDirection:align==='right'?'row-reverse':'row'}}>
        {label}
        <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" style={{opacity:isActive?1:0.3,transform:isActive&&dir==='asc'?'rotate(180deg)':'none',transition:'transform .15s'}}><path d="M6 9l6 6 6-6"/></svg>
      </span>
    </th>
  )
}

// ── Users tab: row detail / actions drawer ──
function UserDrawer({ user, onClose, tc, onChangePlan, onGrantPos, onSendEmail, onResetPin, sendingEmailFor, resettingPinFor, grantingPosFor }: {
  user: any | null
  onClose: () => void
  tc: (k: string, v?: Record<string, string | number>) => string
  onChangePlan: (id: string, plan: string) => void
  onGrantPos: (id: string, name: string, enabled: boolean) => void
  onSendEmail: (id: string, type: string) => void
  onResetPin: (id: string, name: string) => void
  sendingEmailFor: string | null
  resettingPinFor: string | null
  grantingPosFor: string | null
}) {
  const [displayUser, setDisplayUser] = useState<any | null>(user)
  const [visible, setVisible] = useState(!!user)
  const [closing, setClosing] = useState(false)
  const { lang } = useLang()

  useEffect(() => {
    if (user) { setDisplayUser(user); setVisible(true); setClosing(false); return }
    if (!visible) return
    setClosing(true)
    const t = setTimeout(() => { setVisible(false); setClosing(false) }, 180)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user])

  useEffect(() => {
    if (!user) return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [user, onClose])

  if (!visible || !displayUser) return null
  const u = displayUser
  const EMAIL_TYPES = [
    { id: 'welcome', label: 'Welcome' },
    { id: 're_engagement_7', label: 'Re-engage · 7d' },
    { id: 're_engagement_14', label: 'Re-engage · 14d' },
    { id: 're_engagement_30', label: 'Re-engage · 30d' },
    { id: 'plan_upgrade', label: 'Plan upgrade' },
    { id: 'pos_seats_welcome', label: 'POS seats welcome' },
  ]

  return (
    <>
      <div onClick={onClose} className="overlay-enter" style={{position:'fixed',inset:0,background:'rgba(0,0,0,.45)',zIndex:999,backdropFilter:'blur(2px)',animation:(closing?'fadeOut':'fadeIn')+' 180ms var(--ease-out) both'}} />
      <div style={{position:'fixed',top:0,right:0,bottom:0,width:'100%',maxWidth:440,background:'var(--bg)',zIndex:1000,display:'flex',flexDirection:'column',boxShadow:'-6px 0 40px rgba(0,0,0,.2)',animation:(closing?'userDrawerOut':'userDrawerIn')+' 200ms var(--ease-out) both'}}>
        <div style={{padding:'20px 22px 16px',borderBottom:'1px solid var(--b)',display:'flex',alignItems:'flex-start',gap:14,flexShrink:0}}>
          <Avatar name={u.full_name} email={u.email} size={48} online={!!u.is_online} />
          <div style={{flex:1,minWidth:0}}>
            <div style={{fontSize:17,fontWeight:700,fontFamily:'var(--font-sora)',display:'flex',alignItems:'center',gap:8,letterSpacing:'-.01em',flexWrap:'wrap'}}>
              {u.full_name || tc('admin.empty_dash')}
              {u.is_suspicious && <span style={{fontSize:11,fontWeight:700,padding:'2px 7px',borderRadius:9999,background:'#dc262620',color:'#dc2626',whiteSpace:'nowrap'}}>⚠ FLAGGED</span>}
            </div>
            <div style={{fontSize:14,color:'var(--tx3)',marginTop:3,wordBreak:'break-all'}}>{u.email}</div>
          </div>
          <button className="no-tap-target" onClick={onClose} aria-label="Close details" style={{flexShrink:0,width:30,height:30,borderRadius:9,border:'1px solid var(--b)',background:'var(--sf)',color:'var(--tx3)',cursor:'pointer',fontSize:18,lineHeight:1,fontFamily:'inherit',display:'flex',alignItems:'center',justifyContent:'center'}}>×</button>
        </div>

        <div style={{flex:1,overflowY:'auto',padding:'20px 22px'}}>
          <SectionLabel>Plan</SectionLabel>
          <div style={{display:'flex',alignItems:'center',gap:8,marginBottom:10,flexWrap:'wrap'}}>
            <span style={{padding:'2px 9px',borderRadius:9999,fontSize:13,fontWeight:600,background:(PLAN_COLORS[u.plan_id]||'#64748b')+'20',color:PLAN_COLORS[u.plan_id]||'#64748b',textTransform:'capitalize'}}>{u.plan_id}</span>
            {PAYMENT_BADGE[u.plan_payment_status as string]}
          </div>
          <div style={{display:'flex',gap:6,flexWrap:'wrap',marginBottom:24}}>
            {['free','growth','business','enterprise'].map(p => (
              <button key={p} className="no-tap-target" onClick={() => onChangePlan(u.id, p)} disabled={u.plan_id === p}
                style={{padding:'7px 14px',borderRadius:9999,border:'1px solid '+(u.plan_id===p?(PLAN_COLORS[p]||'#6366F1'):'var(--b)'),background:u.plan_id===p?(PLAN_COLORS[p]||'#6366F1')+'18':'var(--sf)',color:u.plan_id===p?(PLAN_COLORS[p]||'#6366F1'):'var(--tx2)',fontSize:13.5,fontWeight:600,cursor:u.plan_id===p?'default':'pointer',fontFamily:'inherit',textTransform:'capitalize'}}>
                {p}
              </button>
            ))}
          </div>

          <SectionLabel>Point of sale</SectionLabel>
          {u.pos_enabled ? (
            <div style={{marginBottom:12}}>
              <ChipStats items={[
                { label: 'Seats', value: u.pos_seat_count || 0 },
                { label: 'Sales', value: u.pos_tx_count || 0 },
                { label: 'Revenue', value: u.pos_revenue > 0 ? fmtCompact(u.pos_revenue) : 0 },
              ]} />
              {PAYMENT_BADGE[u.pos_payment_status as string] && <div style={{marginTop:10}}>{PAYMENT_BADGE[u.pos_payment_status as string]}</div>}
            </div>
          ) : <div style={{fontSize:14,color:'var(--tx3)',marginBottom:12}}>POS is not enabled for this account.</div>}
          <button onClick={() => onGrantPos(u.id, u.full_name, u.pos_enabled)} disabled={grantingPosFor === u.id}
            style={{padding:'0 18px',borderRadius:10,border:'1px solid '+(u.pos_enabled?'#dc2626':'#16a34a'),background:u.pos_enabled?'#dc262610':'#16a34a10',color:u.pos_enabled?'#dc2626':'#16a34a',fontSize:14,fontWeight:600,cursor:'pointer',fontFamily:'inherit',width:'100%',justifyContent:'center',marginBottom:24}}>
            {grantingPosFor === u.id ? tc('admin.sending') : (u.pos_enabled ? 'Revoke POS access' : 'Grant POS access')}
          </button>

          <SectionLabel>Engagement</SectionLabel>
          <div style={{marginBottom:24}}>
            {[
              { label: 'Questions asked', value: u.questions_used || 0 },
              { label: 'Business type', value: bizTypeLabel(u.business_type) || tc('admin.empty_dash') },
              { label: 'Country', value: u.registration_country || tc('admin.empty_dash') },
              { label: 'Last active', value: u.is_online ? '🟢 Online now' : (u.last_active_at ? formatDate(lang, u.last_active_at, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : tc('admin.empty_dash')) },
              { label: 'Joined', value: u.created_at ? formatDate(lang, u.created_at, { day: 'numeric', month: 'short', year: 'numeric' }) : tc('admin.empty_dash') },
            ].map(({ label, value }) => (
              <div key={label} style={{display:'flex',justifyContent:'space-between',padding:'9px 0',borderBottom:'1px solid var(--b)',fontSize:14}}>
                <span style={{color:'var(--tx2)'}}>{label}</span>
                <span style={{fontWeight:600}}>{value}</span>
              </div>
            ))}
          </div>

          <SectionLabel>Send lifecycle email</SectionLabel>
          <div style={{display:'flex',gap:8,flexWrap:'wrap',marginBottom:24}}>
            {EMAIL_TYPES.map(e => (
              <button key={e.id} onClick={() => onSendEmail(u.id, e.id)} disabled={sendingEmailFor === u.id}
                style={{padding:'0 14px',borderRadius:9999,border:'1px solid var(--b)',background:'var(--sf)',color:'var(--tx2)',fontSize:13.5,fontWeight:500,cursor:'pointer',fontFamily:'inherit'}}>
                {sendingEmailFor === u.id ? tc('admin.sending') : e.label}
              </button>
            ))}
          </div>

          <SectionLabel>Account</SectionLabel>
          <button onClick={() => onResetPin(u.id, u.full_name)} disabled={resettingPinFor === u.id}
            style={{padding:'0 18px',borderRadius:10,border:'1px solid var(--b)',background:'var(--sf)',color:'var(--tx2)',fontSize:14,fontWeight:600,cursor:'pointer',fontFamily:'inherit',width:'100%',justifyContent:'center'}}>
            {resettingPinFor === u.id ? tc('admin.sending') : 'Reset PIN'}
          </button>
          <div style={{fontSize:12,color:'var(--tx3)',marginTop:10,textAlign:'center'}}>User ID: {u.id}</div>
        </div>
      </div>
    </>
  )
}

export default function AdminPage() {
  const router = useRouter()
  const { tc, lang } = useLang()
  const supabase = createClient()
  const [authorized, setAuthorized] = useState(false)
  const [loading, setLoading] = useState(true)
  const [tab, setTab] = useState<Tab>('Overview')
  const [expanded, setExpanded] = useState<string | null>(null)
  const [stats, setStats] = useState<any>(null)
  const [users, setUsers] = useState<any[]>([])
  const [candidates, setCandidates] = useState<any[]>([])
  const [search, setSearch] = useState('')
  const [actionMsg, setActionMsg] = useState('')
  const [xActivity, setXActivity] = useState<any[]>([])
  const [signups, setSignups] = useState<any[]>([])
  const [stripeData, setStripeData] = useState<any>(null)
  const [apiUsage, setApiUsage] = useState<any>(null)
  const [invoices, setInvoices] = useState<any[]>([])
  const [invForm, setInvForm] = useState({ month: new Date().toISOString().slice(0,7), provider: 'vercel', amount: '', note: '' })
  const [posFunnel, setPosFunnel] = useState<any>(null)
  const [sendingEmailFor, setSendingEmailFor] = useState<string | null>(null)
  const [resettingPinFor, setResettingPinFor] = useState<string | null>(null)
  const [grantingPosFor, setGrantingPosFor] = useState<string | null>(null)
  const [userFilter, setUserFilter] = useState<'all' | 'suspicious' | 'paying' | 'pos' | 'online'>('all')
  const [userSortKey, setUserSortKey] = useState<'created_at' | 'questions_used' | 'pos_revenue' | 'full_name'>('created_at')
  const [userSortDir, setUserSortDir] = useState<'asc' | 'desc'>('desc')
  const [userPage, setUserPage] = useState(0)
  const [drawerUserId, setDrawerUserId] = useState<string | null>(null)

  useEffect(() => {
    const init = async () => {
      const { data: { user } } = await supabase.auth.getUser()
      if (!user || !ADMIN_EMAILS.includes(user.email || '')) { router.push('/'); return }
      setAuthorized(true)
      loadAll()
    }
    init()
  }, [])

  const loadAll = async () => {
    setLoading(true)
    try {
      const { data: { session } } = await supabase.auth.getSession()
      const res = await fetch('/api/admin', {
        headers: session?.access_token ? { Authorization: `Bearer ${session.access_token}` } : {},
      })
      if (res.ok) {
        const d = await res.json()
        setStats(d.stats)
        setUsers(d.users || [])
        setCandidates(d.candidates || [])
        setXActivity(d.xActivity || [])
        setStripeData(d.stripe || null)
        setApiUsage(d.apiUsage || null)
        setInvoices(d.platformInvoices || [])
        setPosFunnel(d.posFunnel || null)
        const days: Record<string, number> = {}
        const now = new Date()
        for (let i = 29; i >= 0; i--) {
          const d2 = new Date(now)
          d2.setDate(d2.getDate() - i)
          days[d2.toISOString().slice(0, 10)] = 0
        }
        ;(d.users || []).forEach((u: any) => {
          const day = u.created_at?.slice(0, 10)
          if (day && days[day] !== undefined) days[day]++
        })
        setSignups(Object.entries(days).map(([date, count]) => ({ date, count })))
      }
    } finally { setLoading(false) }
  }

  const invoiceAction = async (payload: Record<string, unknown>) => {
    try {
      const { data: { session } } = await supabase.auth.getSession()
      const res = await fetch('/api/admin', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(session?.access_token ? { Authorization: `Bearer ${session.access_token}` } : {}),
        },
        body: JSON.stringify(payload),
      })
      const d = await res.json()
      setActionMsg(d.success ? 'Invoice saved' : 'Invoice failed: ' + (d.error || res.statusText))
      if (d.success) loadAll()
    } catch (e: any) {
      setActionMsg('Invoice failed: ' + (e?.message || 'network error'))
    }
    setTimeout(() => setActionMsg(''), 4000)
  }

  const changePlan = async (userId: string, planId: string) => {
    try {
      const { data: { session } } = await supabase.auth.getSession()
      const res = await fetch('/api/admin', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(session?.access_token ? { Authorization: `Bearer ${session.access_token}` } : {}),
        },
        body: JSON.stringify({ action: 'change_plan', userId, planId }),
      })
      const d = await res.json()
      if (d.success) {
        setActionMsg(tc('admin.plan_updated', { plan: planId }))
        loadAll()
      } else {
        setActionMsg(tc('admin.plan_update_failed', { error: d.error || res.statusText }))
      }
      setTimeout(() => setActionMsg(''), 4000)
    } catch (err: any) {
      setActionMsg(tc('admin.error_prefix', { error: err?.message || tc('admin.network_error') }))
      setTimeout(() => setActionMsg(''), 4000)
    }
  }

  const sendLifecycleEmail = async (userId: string, emailType: string) => {
    setSendingEmailFor(userId)
    try {
      const { data: { session } } = await supabase.auth.getSession()
      const res = await fetch('/api/admin/send-test-email', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(session?.access_token ? { Authorization: `Bearer ${session.access_token}` } : {}),
        },
        body: JSON.stringify({ userId, emailType }),
      })
      const d = await res.json()
      setActionMsg(d.success ? tc('admin.lifecycle_email_sent', { type: emailType }) : tc('admin.lifecycle_email_failed', { error: d.error || res.statusText }))
      setTimeout(() => setActionMsg(''), 4000)
    } catch (err: any) {
      setActionMsg(tc('admin.error_prefix', { error: err?.message || tc('admin.network_error') }))
      setTimeout(() => setActionMsg(''), 4000)
    } finally {
      setSendingEmailFor(null)
    }
  }

  const resetPin = async (userId: string, name: string) => {
    if (!window.confirm(`Reset the PIN for ${name || 'this user'}?\n\nOnly do this after you've confirmed their identity — you'll need to relay the new temporary PIN to them yourself (e.g. by phone).`)) return
    setResettingPinFor(userId)
    try {
      const { data: { session } } = await supabase.auth.getSession()
      const res = await fetch('/api/admin', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(session?.access_token ? { Authorization: `Bearer ${session.access_token}` } : {}),
        },
        body: JSON.stringify({ action: 'reset_pin', userId }),
      })
      const d = await res.json()
      if (d.success) {
        window.prompt(`Temporary PIN for ${name || 'this user'} (they must set a new one on next login) — copy and relay it to them:`, d.tempPin)
      } else {
        setActionMsg(tc('admin.error_prefix', { error: d.error || res.statusText }))
        setTimeout(() => setActionMsg(''), 4000)
      }
    } catch (err: any) {
      setActionMsg(tc('admin.error_prefix', { error: err?.message || tc('admin.network_error') }))
      setTimeout(() => setActionMsg(''), 4000)
    } finally {
      setResettingPinFor(null)
    }
  }

  const grantPos = async (userId: string, name: string, currentlyEnabled: boolean) => {
    const action = currentlyEnabled ? 'revoke_pos' : 'grant_pos'
    let seats = 5
    if (!currentlyEnabled) {
      const input = window.prompt(`How many POS seats for ${name || 'this user'}? (owner dashboard is always included; seats are for cashier/inventory staff)`, '5')
      if (input === null) return
      seats = Math.max(1, parseInt(input, 10) || 5)
    } else if (!window.confirm(`Revoke POS access for ${name || 'this user'}? This turns off pos_enabled and zeroes their seat count.`)) {
      return
    }
    setGrantingPosFor(userId)
    try {
      const { data: { session } } = await supabase.auth.getSession()
      const res = await fetch('/api/admin', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(session?.access_token ? { Authorization: `Bearer ${session.access_token}` } : {}),
        },
        body: JSON.stringify({ action, userId, seats }),
      })
      const d = await res.json()
      if (d.success) {
        setActionMsg(currentlyEnabled ? 'POS access revoked' : `POS enabled — ${seats} seat${seats===1?'':'s'} granted`)
        loadAll()
      } else {
        setActionMsg(tc('admin.error_prefix', { error: d.error || res.statusText }))
      }
      setTimeout(() => setActionMsg(''), 4000)
    } catch (err: any) {
      setActionMsg(tc('admin.error_prefix', { error: err?.message || tc('admin.network_error') }))
      setTimeout(() => setActionMsg(''), 4000)
    } finally {
      setGrantingPosFor(null)
    }
  }

  if (!authorized) return null

  const fu = users.filter(u => u.email?.toLowerCase().includes(search.toLowerCase()) || u.full_name?.toLowerCase().includes(search.toLowerCase()))
  const suspiciousUserCount = users.filter(u => u.is_suspicious).length
  const payingUserCount = users.filter(u => u.plan_id && u.plan_id !== 'free').length
  const posEnabledUserCount = users.filter(u => u.pos_enabled).length
  const onlineUserCount = users.filter(u => u.is_online).length
  const filteredUsers = fu.filter(u => {
    if (userFilter === 'suspicious') return !!u.is_suspicious
    if (userFilter === 'paying') return !!u.plan_id && u.plan_id !== 'free'
    if (userFilter === 'pos') return !!u.pos_enabled
    if (userFilter === 'online') return !!u.is_online
    return true
  })
  const sortedUsers = [...filteredUsers].sort((a, b) => {
    let av: any, bv: any
    if (userSortKey === 'questions_used') { av = a.questions_used || 0; bv = b.questions_used || 0 }
    else if (userSortKey === 'pos_revenue') { av = a.pos_revenue || 0; bv = b.pos_revenue || 0 }
    else if (userSortKey === 'full_name') { av = (a.full_name || a.email || '').toLowerCase(); bv = (b.full_name || b.email || '').toLowerCase() }
    else { av = a.created_at || ''; bv = b.created_at || '' }
    if (av < bv) return userSortDir === 'asc' ? -1 : 1
    if (av > bv) return userSortDir === 'asc' ? 1 : -1
    return 0
  })
  const userTotalPages = Math.max(1, Math.ceil(sortedUsers.length / USERS_PAGE_SIZE))
  const userPageClamped = Math.min(userPage, userTotalPages - 1)
  const pagedUsers = sortedUsers.slice(userPageClamped * USERS_PAGE_SIZE, userPageClamped * USERS_PAGE_SIZE + USERS_PAGE_SIZE)
  const drawerUser = users.find(u => u.id === drawerUserId) || null
  const toggleUserSort = (key: string) => {
    if (userSortKey === key) setUserSortDir(d => d === 'asc' ? 'desc' : 'asc')
    else { setUserSortKey(key as any); setUserSortDir(key === 'full_name' ? 'asc' : 'desc') }
  }
  const mrr = stripeData?.mrr ?? stats?.mrr ?? 0
  const arr = stripeData?.arr ?? mrr * 12
  const payingCount = stripeData?.activeSubscriptions ?? stats?.payingUsers ?? 0
  const conv = stats?.totalUsers > 0 ? ((payingCount / stats.totalUsers) * 100).toFixed(1) : '0'
  const xPosted = xActivity.filter(x => x.status === 'posted').length
  const xPending = xActivity.filter(x => x.status === 'pending').length
  // Content tab removed — blog review lives at /admin/agent (Alice Watson)
  const counts = signups.map(s => s.count as number)
  const maxS = counts.length > 0 ? Math.max(...counts, 1) : 1

  // ── Overview drill-down data (all client-side, no extra fetch) ──
  const nowD = new Date()
  const sinceDays = (n: number) => { const d = new Date(nowD); d.setDate(d.getDate() - n); return d }
  const fmtDate = (d: any) => d ? new Date(d).toLocaleDateString('en-GB') : '—'
  const totalUsers = stats?.totalUsers || 0
  const paidUsers = users.filter(u => u.plan_id && u.plan_id !== 'free')
  const freeUsersList = users.filter(u => !u.plan_id || u.plan_id === 'free')
  const newWeekUsers = users.filter(u => u.created_at && new Date(u.created_at) >= sinceDays(7)).sort((a, b) => +new Date(b.created_at) - +new Date(a.created_at))
  const newMonthUsers = users.filter(u => u.created_at && new Date(u.created_at) >= sinceDays(30)).sort((a, b) => +new Date(b.created_at) - +new Date(a.created_at))
  const flaggedUsers = users.filter(u => u.is_suspicious)
  const subs: any[] = stripeData?.subscriptions || []
  // Stripe prices without a nickname come through as a raw price id (price_…) — show a friendly label instead.
  const prettyPlan = (p: string) => (!p || /^price_/i.test(p)) ? 'Subscription' : p.charAt(0).toUpperCase() + p.slice(1)
  const mrrByPlan: Record<string, { count: number; monthly: number }> = {}
  subs.forEach(s => {
    const p = prettyPlan(s.plan)
    const monthly = s.interval === 'year' ? (s.amount || 0) / 12 : (s.amount || 0)
    if (!mrrByPlan[p]) mrrByPlan[p] = { count: 0, monthly: 0 }
    mrrByPlan[p].count++; mrrByPlan[p].monthly += monthly
  })
  const mrrByPlanArr = Object.entries(mrrByPlan).sort((a, b) => b[1].monthly - a[1].monthly)

  // Revenue / Activity / Growth drill-down data
  const recentPayments: any[] = stripeData?.recentPayments || []
  const monthStart = new Date(nowD.getFullYear(), nowD.getMonth(), 1)
  const monthPayments = recentPayments.filter(p => p.created && new Date(p.created) >= monthStart)
  const totalQuestions = users.reduce((s, u) => s + (u.questions_used || 0), 0)
  const avgQuestions = users.length > 0 ? totalQuestions / users.length : 0
  const topAskers = users.filter(u => (u.questions_used || 0) > 0).sort((a, b) => (b.questions_used || 0) - (a.questions_used || 0))
  const powerUsersList = users.filter(u => (u.questions_used || 0) >= 5).sort((a, b) => (b.questions_used || 0) - (a.questions_used || 0))
  const qBuckets = [
    { label: '0 questions', n: users.filter(u => !((u.questions_used || 0) > 0)).length, color: '#64748b' },
    { label: '1–4', n: users.filter(u => u.questions_used >= 1 && u.questions_used <= 4).length, color: '#2563eb' },
    { label: '5–9', n: users.filter(u => u.questions_used >= 5 && u.questions_used <= 9).length, color: '#7c3aed' },
    { label: '10+', n: users.filter(u => u.questions_used >= 10).length, color: '#b45309' },
  ]
  const byCountry: [string, number][] = (Object.entries(users.reduce((acc: any, u) => { const c = u.registration_country || 'Unknown'; acc[c] = (acc[c] || 0) + 1; return acc }, {})) as [string, number][]).sort((a, b) => b[1] - a[1])
  const byPlanAll = ['free', 'growth', 'business', 'enterprise'].map(p => ({ plan: p, n: users.filter(u => (u.plan_id || 'free') === p).length }))

  const overviewMetrics = [
    { key: 'mrr', label: tc('admin.kv_mrr'), value: '£' + mrr, sub: tc('admin.kv_mrr_sub'), color: '#b45309' },
    { key: 'arr', label: tc('admin.kv_arr'), value: '£' + arr, sub: tc('admin.kv_arr_sub'), color: '#7c3aed' },
    { key: 'paying', label: tc('admin.kv_paying_users'), value: payingCount, sub: tc('admin.kv_paying_users_sub'), color: '#047857' },
    { key: 'free', label: tc('admin.kv_free_users'), value: stats?.freeUsers, sub: tc('admin.kv_free_users_sub'), color: '#64748b' },
    { key: 'conversion', label: tc('admin.kv_conversion'), value: conv + '%', sub: tc('admin.kv_conversion_sub'), color: '#6366F1' },
    { key: 'newWeek', label: tc('admin.kv_new_this_week'), value: stats?.newThisWeek, sub: tc('admin.kv_new_this_week_sub'), color: '#2563eb' },
    { key: 'newMonth', label: tc('admin.kv_new_this_month'), value: stats?.newThisMonth, sub: tc('admin.kv_new_this_month_sub'), color: '#059669' },
    { key: 'flagged', label: tc('admin.kv_flagged'), value: stats?.suspiciousCount, sub: tc('admin.kv_flagged_sub'), color: '#dc2626' },
  ]

  const closeDetail = () => setExpanded(null)
  const signupWindow = (list: any[], title: string, days: number, accent: string) => {
    const dayBars = signups.slice(-days)
    const dmax = Math.max(...dayBars.map(x => x.count as number), 1)
    return (
      <DetailShell title={title} subtitle={list.length + ' new ' + (list.length === 1 ? 'signup' : 'signups') + ' in the last ' + days + ' days'} accent={accent} onClose={closeDetail}>
        <SectionLabel>Daily signups</SectionLabel>
        <div style={{display:'flex',alignItems:'flex-end',gap:3,height:70,marginBottom:2}}>
          {dayBars.map((s, i) => (
            <div key={i} title={s.date + ': ' + s.count} style={{flex:1,display:'flex',alignItems:'flex-end',height:'100%'}}>
              <div style={{width:'100%',background:s.count > 0 ? accent : 'var(--ev)',borderRadius:'3px 3px 0 0',height:(s.count / dmax * 64) + 'px',minHeight:s.count > 0 ? 3 : 0,opacity:s.count > 0 ? 0.85 : 0.3}} />
            </div>
          ))}
        </div>
        <SectionLabel>New accounts</SectionLabel>
        {list.length > 0 ? list.slice(0, 25).map(u => (
          <PersonRow key={u.id} name={u.full_name || u.email} sub={u.email + (u.registration_country ? ' · ' + u.registration_country : '')}
            right={<span style={{display:'flex',alignItems:'center',gap:8}}><Chip text={u.plan_id || 'free'} color={PLAN_COLORS[u.plan_id] || '#64748b'} /><span style={{fontSize:14,color:'var(--tx3)',whiteSpace:'nowrap'}}>{fmtDate(u.created_at)}</span></span>} />
        )) : <EmptyNote text="No new signups in this window." />}
        <MoreNote n={list.length - 25} />
      </DetailShell>
    )
  }

  const renderDetail = () => {
    switch (expanded) {
      case 'mrr':
        return (
          <DetailShell title="Monthly Recurring Revenue" subtitle="Normalised monthly value of active subscriptions" accent="#b45309" onClose={closeDetail}>
            <ChipStats items={[
              { label: 'MRR', value: '£' + mrr },
              { label: 'This month', value: '£' + (stripeData?.monthRevenue ?? 0) },
              { label: 'All-time', value: '£' + (stripeData?.totalRevenue ?? 0) },
              { label: 'Active subs', value: stripeData?.activeSubscriptions ?? subs.length },
            ]} />
            {mrrByPlanArr.length > 0 ? <>
              <SectionLabel>MRR by plan</SectionLabel>
              {mrrByPlanArr.map(([plan, d]) => (
                <Bar key={plan} label={plan} pct={mrr > 0 ? d.monthly / mrr * 100 : 0} color={PLAN_COLORS[plan.toLowerCase()] || '#b45309'} right={'£' + Math.round(d.monthly) + ' · ' + d.count + ' sub' + (d.count !== 1 ? 's' : '')} />
              ))}
              <SectionLabel>Active subscriptions</SectionLabel>
              {subs.slice(0, 20).map(s => (
                <PersonRow key={s.id} name={s.customerName || s.customerEmail || '—'} sub={(s.customerEmail || '') + ' · renews ' + fmtDate(s.currentPeriodEnd)}
                  right={<span style={{display:'flex',alignItems:'center',gap:8}}><Chip text={s.plan} color="#6366F1" /><span style={{fontWeight:700,fontSize:15}}>£{s.amount}</span></span>} />
              ))}
              <MoreNote n={subs.length - 20} />
            </> : <EmptyNote text="No Stripe subscription data available — MRR is estimated from plan assignments." />}
          </DetailShell>
        )
      case 'arr':
        return (
          <DetailShell title="Annual Run Rate" subtitle="Current MRR projected over 12 months" accent="#7c3aed" onClose={closeDetail}>
            <div style={{display:'flex',alignItems:'baseline',gap:10,flexWrap:'wrap',padding:'4px 0 6px'}}>
              <span style={{fontSize:28,fontWeight:700,fontFamily:'var(--font-sora)'}}>£{mrr}</span>
              <span style={{color:'var(--tx3)',fontSize:15}}>MRR × 12 months =</span>
              <span style={{fontSize:28,fontWeight:700,fontFamily:'var(--font-sora)',color:'#7c3aed'}}>£{arr}</span>
            </div>
            {mrrByPlanArr.length > 0 && <>
              <SectionLabel>Annualised by plan</SectionLabel>
              {mrrByPlanArr.map(([plan, d]) => (
                <Bar key={plan} label={plan} pct={arr > 0 ? d.monthly * 12 / arr * 100 : 0} color={PLAN_COLORS[plan.toLowerCase()] || '#7c3aed'} right={'£' + Math.round(d.monthly * 12) + '/yr'} />
              ))}
            </>}
          </DetailShell>
        )
      case 'paying':
        return (
          <DetailShell title="Paying Users" subtitle={payingCount + ' active paid ' + (payingCount === 1 ? 'subscription' : 'subscriptions')} accent="#047857" onClose={closeDetail}>
            <SectionLabel>By plan</SectionLabel>
            {['growth', 'business', 'enterprise'].map(plan => {
              const c = paidUsers.filter(u => u.plan_id === plan).length
              return <Bar key={plan} label={plan} pct={paidUsers.length > 0 ? c / paidUsers.length * 100 : 0} color={PLAN_COLORS[plan]} right={String(c)} />
            })}
            <SectionLabel>Subscribers</SectionLabel>
            {paidUsers.length > 0 ? paidUsers.slice(0, 25).map(u => (
              <PersonRow key={u.id} name={u.full_name || u.email} sub={u.email + (u.registration_country ? ' · ' + u.registration_country : '')} right={<Chip text={u.plan_id} color={PLAN_COLORS[u.plan_id] || '#047857'} />} />
            )) : <EmptyNote text="No paying users yet." />}
            <MoreNote n={paidUsers.length - 25} />
          </DetailShell>
        )
      case 'free':
        return (
          <DetailShell title="Free Users" subtitle={freeUsersList.length + ' on the free plan'} accent="#64748b" onClose={closeDetail}>
            <ChipStats items={[
              { label: 'Free users', value: freeUsersList.length },
              { label: '% of total', value: (totalUsers > 0 ? Math.round(freeUsersList.length / totalUsers * 100) : 0) + '%' },
              { label: 'Upgrade-ready', value: candidates.length },
            ]} />
            <SectionLabel>Upgrade candidates (near free limit)</SectionLabel>
            {candidates.length > 0 ? candidates.slice(0, 20).map(c => (
              <PersonRow key={c.id} name={c.full_name || '—'} sub={c.email} right={<span style={{fontSize:14,fontWeight:700,color:'#b45309'}}>{c.questions_used}/10</span>} />
            )) : <EmptyNote text="No free users are near the usage limit yet." />}
            <MoreNote n={candidates.length - 20} />
          </DetailShell>
        )
      case 'conversion':
        return (
          <DetailShell title="Free → Paid Conversion" subtitle={conv + '% of users are on a paid plan'} accent="#6366F1" onClose={closeDetail}>
            <SectionLabel>Funnel</SectionLabel>
            <Bar label="Total users" pct={100} color="#64748b" right={String(totalUsers)} />
            <Bar label="Free" pct={totalUsers > 0 ? freeUsersList.length / totalUsers * 100 : 0} color="#64748b" right={String(freeUsersList.length)} />
            <Bar label="Paying" pct={totalUsers > 0 ? payingCount / totalUsers * 100 : 0} color="#047857" right={payingCount + ' (' + conv + '%)'} />
            <SectionLabel>Ready to convert</SectionLabel>
            {candidates.length > 0 ? candidates.slice(0, 15).map(c => (
              <PersonRow key={c.id} name={c.full_name || '—'} sub={c.email} right={<span style={{fontSize:14,fontWeight:700,color:'#b45309'}}>{c.questions_used}/10</span>} />
            )) : <EmptyNote text="No upgrade candidates right now." />}
            <MoreNote n={candidates.length - 15} />
          </DetailShell>
        )
      case 'newWeek':
        return signupWindow(newWeekUsers, 'New This Week', 7, '#2563eb')
      case 'newMonth':
        return signupWindow(newMonthUsers, 'New This Month', 30, '#059669')
      case 'flagged':
        return (
          <DetailShell title="Flagged Accounts" subtitle={flaggedUsers.length + ' account' + (flaggedUsers.length !== 1 ? 's' : '') + ' marked suspicious'} accent="#dc2626" onClose={closeDetail}>
            {flaggedUsers.length > 0 ? flaggedUsers.slice(0, 30).map(u => (
              <PersonRow key={u.id} name={(u.full_name || u.email) + ' ⚠️'} sub={u.email + ' · ' + (u.questions_used || 0) + ' questions · joined ' + fmtDate(u.created_at)} right={<Chip text={u.plan_id || 'free'} color={PLAN_COLORS[u.plan_id] || '#64748b'} />} />
            )) : <EmptyNote text="No flagged accounts — all clear." />}
            <MoreNote n={flaggedUsers.length - 30} />
          </DetailShell>
        )
      case 'subs':
        return (
          <DetailShell title="Active Subscriptions" subtitle={(stripeData?.activeSubscriptions ?? subs.length) + ' paying ' + ((stripeData?.activeSubscriptions ?? subs.length) === 1 ? 'subscription' : 'subscriptions')} accent="#047857" onClose={closeDetail}>
            {mrrByPlanArr.length > 0 && <>
              <SectionLabel>By plan</SectionLabel>
              {mrrByPlanArr.map(([plan, d]) => (
                <Bar key={plan} label={plan} pct={subs.length > 0 ? d.count / subs.length * 100 : 0} color={PLAN_COLORS[plan.toLowerCase()] || '#047857'} right={d.count + ' · £' + Math.round(d.monthly) + '/mo'} />
              ))}
            </>}
            <SectionLabel>Subscriptions</SectionLabel>
            {subs.length > 0 ? subs.slice(0, 25).map(s => (
              <PersonRow key={s.id} name={s.customerName || s.customerEmail || '—'} sub={(s.customerEmail || '') + ' · ' + s.interval + 'ly · renews ' + fmtDate(s.currentPeriodEnd)}
                right={<span style={{display:'flex',alignItems:'center',gap:8}}><Chip text={s.plan} color="#6366F1" /><span style={{fontWeight:700,fontSize:15}}>£{s.amount}</span></span>} />
            )) : <EmptyNote text="No active subscriptions." />}
            <MoreNote n={subs.length - 25} />
          </DetailShell>
        )
      case 'monthRev':
        return (
          <DetailShell title="Revenue This Month" subtitle={monthPayments.length + ' payment' + (monthPayments.length !== 1 ? 's' : '') + ' since ' + fmtDate(monthStart)} accent="#2563eb" onClose={closeDetail}>
            <ChipStats items={[
              { label: 'This month', value: '£' + (stripeData?.monthRevenue ?? 0) },
              { label: 'Payments', value: monthPayments.length },
            ]} />
            <SectionLabel>Payments this month</SectionLabel>
            {monthPayments.length > 0 ? monthPayments.slice(0, 25).map(p => (
              <PersonRow key={p.id} name={<span>£{p.amount} <span style={{fontSize:13,fontWeight:500,color:p.status === 'succeeded' ? '#047857' : '#dc2626'}}>{p.status}</span></span>} sub={p.email + (p.description ? ' · ' + p.description : '')} right={<span style={{fontSize:14,color:'var(--tx3)',whiteSpace:'nowrap'}}>{fmtDate(p.created)}</span>} />
            )) : <EmptyNote text="No payments recorded this month yet." />}
            <MoreNote n={monthPayments.length - 25} />
          </DetailShell>
        )
      case 'totalRev':
        return (
          <DetailShell title="Total Revenue" subtitle="All-time gross payments" accent="#059669" onClose={closeDetail}>
            <ChipStats items={[
              { label: 'All-time', value: '£' + (stripeData?.totalRevenue ?? 0) },
              { label: 'This month', value: '£' + (stripeData?.monthRevenue ?? 0) },
              { label: 'MRR', value: '£' + mrr },
            ]} />
            <SectionLabel>Recent payments</SectionLabel>
            {recentPayments.length > 0 ? recentPayments.slice(0, 25).map(p => (
              <PersonRow key={p.id} name={<span>£{p.amount} <span style={{fontSize:13,fontWeight:500,color:p.status === 'succeeded' ? '#047857' : '#dc2626'}}>{p.status}</span></span>} sub={p.email + (p.description ? ' · ' + p.description : '')} right={<span style={{fontSize:14,color:'var(--tx3)',whiteSpace:'nowrap'}}>{fmtDate(p.created)}</span>} />
            )) : <EmptyNote text="No payment history available." />}
            <MoreNote n={recentPayments.length - 25} />
          </DetailShell>
        )
      case 'questions':
        return (
          <DetailShell title="Total Questions Asked" subtitle={totalQuestions + ' questions across ' + users.length + ' users'} accent="#047857" onClose={closeDetail}>
            <ChipStats items={[
              { label: 'Total', value: totalQuestions },
              { label: 'Avg / user', value: avgQuestions.toFixed(1) },
              { label: 'Active askers', value: topAskers.length },
            ]} />
            <SectionLabel>Top askers</SectionLabel>
            {topAskers.length > 0 ? topAskers.slice(0, 25).map(u => (
              <PersonRow key={u.id} name={u.full_name || u.email} sub={u.email} right={<span style={{display:'flex',alignItems:'center',gap:8}}><Chip text={u.plan_id || 'free'} color={PLAN_COLORS[u.plan_id] || '#64748b'} /><span style={{fontWeight:700,fontSize:15}}>{u.questions_used}</span></span>} />
            )) : <EmptyNote text="No questions asked yet." />}
            <MoreNote n={topAskers.length - 25} />
          </DetailShell>
        )
      case 'avgQuestions':
        return (
          <DetailShell title="Questions per User" subtitle={'Average ' + avgQuestions.toFixed(1) + ' questions per user'} accent="#b45309" onClose={closeDetail}>
            <SectionLabel>Usage distribution</SectionLabel>
            {qBuckets.map(b => (
              <Bar key={b.label} label={b.label} pct={users.length > 0 ? b.n / users.length * 100 : 0} color={b.color} right={b.n + ' user' + (b.n !== 1 ? 's' : '')} />
            ))}
          </DetailShell>
        )
      case 'powerUsers':
        return (
          <DetailShell title="Power Users" subtitle={powerUsersList.length + ' user' + (powerUsersList.length !== 1 ? 's' : '') + ' with 5+ questions'} accent="#7c3aed" onClose={closeDetail}>
            {powerUsersList.length > 0 ? powerUsersList.slice(0, 30).map(u => (
              <PersonRow key={u.id} name={u.full_name || u.email} sub={u.email + (u.registration_country ? ' · ' + u.registration_country : '')} right={<span style={{display:'flex',alignItems:'center',gap:8}}><Chip text={u.plan_id || 'free'} color={PLAN_COLORS[u.plan_id] || '#64748b'} /><span style={{fontWeight:700,fontSize:15}}>{u.questions_used}</span></span>} />
            )) : <EmptyNote text="No power users yet." />}
            <MoreNote n={powerUsersList.length - 30} />
          </DetailShell>
        )
      case 'totalUsers':
        return (
          <DetailShell title="Total Users" subtitle={totalUsers + ' registered ' + (totalUsers === 1 ? 'user' : 'users')} accent="#64748b" onClose={closeDetail}>
            <SectionLabel>By plan</SectionLabel>
            {byPlanAll.map(({ plan, n }) => (
              <Bar key={plan} label={plan} pct={users.length > 0 ? n / users.length * 100 : 0} color={PLAN_COLORS[plan]} right={String(n)} />
            ))}
            <SectionLabel>By country</SectionLabel>
            {byCountry.slice(0, 12).map(([c, n]) => (
              <Bar key={c} label={c} pct={users.length > 0 ? n / users.length * 100 : 0} color="#6366F1" right={String(n)} />
            ))}
          </DetailShell>
        )
      default:
        return null
    }
  }

  return (
    <div style={{minHeight:'100vh',background:'var(--bg)',fontFamily:'var(--font-dm,DM Sans,sans-serif)'}}>
      <style>{`
        .kv-clickable:hover { border-color: var(--tx3); box-shadow: 0 4px 14px rgba(0,0,0,.07); transform: translateY(-1px); }
        .kv-clickable:focus-visible { outline: 2px solid #6366F1; outline-offset: 2px; }
        .ov-detail { animation: fadeUp .22s ease-out; }
        .admin-row:hover { background: var(--ev); }
        .admin-row:focus-visible { outline: 2px solid #6366F1; outline-offset: -2px; }
        @keyframes fadeOut { from{opacity:1} to{opacity:0} }
        @keyframes userDrawerIn { from{transform:translateX(100%);opacity:0} to{transform:translateX(0);opacity:1} }
        @keyframes userDrawerOut { from{transform:translateX(0);opacity:1} to{transform:translateX(100%);opacity:0} }
        @media (prefers-reduced-motion: reduce) {
          .kv-clickable:hover { transform: none; }
          .ov-detail { animation: none; }
        }
      `}</style>
      {actionMsg && <div style={{position:'fixed',top:16,right:16,zIndex:999,padding:'10px 16px',borderRadius:10,background:'rgba(34,197,94,.15)',border:'1px solid rgba(34,197,94,.3)',color:'#16a34a',fontSize:15,fontWeight:500}}>✓ {actionMsg}</div>}
      <div style={{padding:'20px 24px',borderBottom:'1px solid var(--b)',background:'var(--sf)',display:'flex',alignItems:'center',justifyContent:'space-between',flexWrap:'wrap',gap:12}}>
        <div>
          <h1 style={{fontFamily:'var(--font-sora)',fontSize:22,fontWeight:700,margin:0}}>🔐 {tc('admin.title')}</h1>
          <p style={{fontSize:14,color:'var(--tx3)',margin:'2px 0 0'}}>{tc('admin.subtitle')}</p>
        </div>
        <div style={{display:'flex',gap:8,alignItems:'center',flexWrap:'wrap'}}>
          <a href="/admin/agent" style={{padding:'7px 14px',borderRadius:9999,border:'1px solid #6366F1',background:'rgba(99,102,241,.08)',color:'#6366F1',fontSize:14,fontWeight:600,textDecoration:'none'}}>⚡ {tc('admin.growth_agent')}</a>
          <a href="/admin/spotlight" style={{padding:'7px 14px',borderRadius:9999,border:'1px solid var(--acc)',background:'rgba(208,138,89,.08)',color:'var(--acc)',fontSize:14,fontWeight:600,textDecoration:'none'}}>📣 {tc('admin.spotlight_nav')}</a>
          <button onClick={loadAll} style={{padding:'7px 14px',borderRadius:9999,border:'1px solid var(--b)',background:'transparent',fontSize:14,cursor:'pointer',fontFamily:'inherit'}}>↻ {tc('admin.refresh')}</button>
        </div>
      </div>
      <div className="tab-strip" style={{borderBottom:'1px solid var(--b)',background:'var(--sf)',padding:'0 24px'}}>
        {TABS.map(t => (
          <button key={t} onClick={() => { setTab(t); setExpanded(null); setDrawerUserId(null) }} style={{padding:'12px 16px',border:'none',background:'transparent',fontSize:15,fontWeight:tab===t?600:400,color:tab===t?'#6366F1':'var(--tx3)',borderBottom:tab===t?'2px solid #6366F1':'2px solid transparent',cursor:'pointer',fontFamily:'inherit',whiteSpace:'nowrap'}}>
            {tc('admin.' + TAB_KEYS[t])}{t==='Users'?' (' + users.length + ')':''}
          </button>
        ))}
      </div>
      <div style={{padding:'24px',maxWidth:1160,margin:'0 auto'}}>
        {loading ? <div style={{textAlign:'center',padding:60,color:'var(--tx3)'}}>{tc('admin.loading')}</div> : <>

          {tab==='Overview' && <>
            <div style={{fontSize:14.5,color:'var(--tx3)',marginBottom:14,display:'flex',alignItems:'center',gap:7}}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 16v-4M12 8h.01"/></svg>
              {tc('admin.tap_card_hint') !== 'admin.tap_card_hint' ? tc('admin.tap_card_hint') : 'Tap any metric to expand a detailed breakdown.'}
            </div>
            <div style={{display:'grid',gridTemplateColumns:'repeat(auto-fill,minmax(198px,1fr))',gap:14,marginBottom:28}}>
              {overviewMetrics.map(m => (
                <KV key={m.key} label={m.label} value={m.value} sub={m.sub} color={m.color}
                  active={expanded === m.key} onClick={() => setExpanded(expanded === m.key ? null : m.key)} />
              ))}
            </div>
            {expanded && renderDetail()}
            <div style={{display:'grid',gridTemplateColumns:'1fr 1fr',gap:16}}>
              <div style={{padding:22,borderRadius:16,border:'1px solid var(--b)',background:'var(--sf)'}}>
                <div style={{fontSize:15,fontWeight:700,letterSpacing:'-.01em',marginBottom:16}}>{tc('admin.plan_distribution')}</div>
                {['free','growth','business','enterprise'].map(plan => {
                  const count = users.filter(u => u.plan_id === plan).length
                  const pct = stats?.totalUsers > 0 ? Math.round(count/stats.totalUsers*100) : 0
                  return <Bar key={plan} label={plan} pct={pct} color={PLAN_COLORS[plan]} right={count + ' (' + pct + '%)'} />
                })}
              </div>
              <div style={{padding:22,borderRadius:16,border:'1px solid var(--b)',background:'var(--sf)'}}>
                <div style={{fontSize:15,fontWeight:700,letterSpacing:'-.01em',marginBottom:16}}>{tc('admin.quick_stats')}</div>
                {[
                  {label:tc('admin.kv_total_users'),value:stats?.totalUsers??0,color:'var(--tx)'},
                  {label:tc('admin.kv_paying_users'),value:payingCount,color:'#047857'},
                  {label:tc('admin.kv_new_this_week'),value:stats?.newThisWeek??0,color:'#2563eb'},
                  {label:tc('admin.upgrade_candidates_label'),value:candidates.length,color:'#b45309'},
                ].map(({label,value,color}) => (
                  <div key={label} style={{display:'flex',justifyContent:'space-between',alignItems:'center',padding:'11px 0',borderBottom:'1px solid var(--b)',fontSize:15}}>
                    <span style={{color:'var(--tx2)'}}>{label}</span>
                    <span style={{fontWeight:700,fontFamily:'var(--font-sora)',color}}>{value}</span>
                  </div>
                ))}
              </div>
            </div>
          </>}

          {tab==='Revenue' && <>
            <div style={{display:'grid',gridTemplateColumns:'repeat(auto-fill,minmax(200px,1fr))',gap:14,marginBottom:28}}>
              <KV label={tc('admin.kv_mrr')} value={"£"+mrr} sub={tc('admin.kv_mrr_stripe_sub')} color="#b45309" active={expanded==='mrr'} onClick={()=>setExpanded(expanded==='mrr'?null:'mrr')} />
              <KV label={tc('admin.kv_arr')} value={"£"+arr} sub={tc('admin.kv_arr_annualised_sub')} color="#7c3aed" active={expanded==='arr'} onClick={()=>setExpanded(expanded==='arr'?null:'arr')} />
              <KV label={tc('admin.kv_active_subs')} value={stripeData?.activeSubscriptions??0} sub={tc('admin.kv_active_subs_sub')} color="#047857" active={expanded==='subs'} onClick={()=>setExpanded(expanded==='subs'?null:'subs')} />
              <KV label={tc('admin.kv_conversion')} value={conv+"%"} sub={tc('admin.kv_conversion_sub')} color="#6366F1" active={expanded==='conversion'} onClick={()=>setExpanded(expanded==='conversion'?null:'conversion')} />
              <KV label={tc('admin.kv_this_month')} value={"£"+(stripeData?.monthRevenue??0)} sub={tc('admin.kv_this_month_sub')} color="#2563eb" active={expanded==='monthRev'} onClick={()=>setExpanded(expanded==='monthRev'?null:'monthRev')} />
              <KV label={tc('admin.kv_total_revenue')} value={"£"+(stripeData?.totalRevenue??0)} sub={tc('admin.kv_total_revenue_sub')} color="#059669" active={expanded==='totalRev'} onClick={()=>setExpanded(expanded==='totalRev'?null:'totalRev')} />
            </div>
            {expanded && renderDetail()}

            {stripeData?.subscriptions?.length > 0 && <div style={{padding:20,borderRadius:14,border:'1px solid var(--b)',background:'var(--sf)',marginBottom:16}}>
              <div style={{fontSize:15,fontWeight:600,marginBottom:12}}>{tc('admin.active_subscriptions')}</div>
              <div style={{overflowX:'auto'}}>
                <table style={{width:'100%',borderCollapse:'collapse',fontSize:14}}>
                  <thead>
                    <tr style={{background:'var(--ev)'}}>
                      {[tc('admin.th_customer'),tc('admin.th_email'),tc('admin.th_plan'),tc('admin.th_amount'),tc('admin.th_interval'),tc('admin.th_renews'),tc('admin.th_since')].map(h=>(
                        <th key={h} style={{padding:'8px 12px',textAlign:'left',fontWeight:600,color:'var(--tx2)'}}>{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {stripeData.subscriptions.map((s:any)=>(
                      <tr key={s.id} style={{borderTop:'1px solid var(--b)'}}>
                        <td style={{padding:'8px 12px',fontWeight:500}}>{s.customerName||tc('admin.empty_dash')}</td>
                        <td style={{padding:'8px 12px',color:'var(--tx2)'}}>{s.customerEmail}</td>
                        <td style={{padding:'8px 12px'}}><span style={{padding:'2px 8px',borderRadius:9999,fontSize:13,fontWeight:600,background:'rgba(99,102,241,.1)',color:'#6366F1'}}>{s.plan}</span></td>
                        <td style={{padding:'8px 12px',fontWeight:600}}>£{s.amount}</td>
                        <td style={{padding:'8px 12px',color:'var(--tx3)',textTransform:'capitalize'}}>{s.interval}ly</td>
                        <td style={{padding:'8px 12px',color:'var(--tx3)'}}>{new Date(s.currentPeriodEnd).toLocaleDateString('en-GB')}</td>
                        <td style={{padding:'8px 12px',color:'var(--tx3)'}}>{new Date(s.created).toLocaleDateString('en-GB')}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>}

            {stripeData?.recentPayments?.length > 0 && <div style={{padding:20,borderRadius:14,border:'1px solid var(--b)',background:'var(--sf)',marginBottom:16}}>
              <div style={{fontSize:15,fontWeight:600,marginBottom:12}}>{tc('admin.recent_payments')}</div>
              {stripeData.recentPayments.map((p:any)=>(
                <div key={p.id} style={{display:'flex',alignItems:'center',justifyContent:'space-between',padding:'10px 0',borderBottom:'1px solid var(--b)',flexWrap:'wrap',gap:8}}>
                  <div>
                    <div style={{fontWeight:600,fontSize:15}}>£{p.amount} <span style={{fontSize:13,color:p.status==='succeeded'?'#047857':'#dc2626',fontWeight:500}}>{p.status}</span></div>
                    <div style={{fontSize:14,color:'var(--tx3)'}}>{p.email}{p.description?' · '+p.description:''}</div>
                  </div>
                  <div style={{fontSize:13,color:'var(--tx3)'}}>{new Date(p.created).toLocaleDateString('en-GB')}</div>
                </div>
              ))}
            </div>}

            <div style={{padding:20,borderRadius:14,border:'1px solid var(--b)',background:'var(--sf)'}}>
              <div style={{fontSize:15,fontWeight:600,marginBottom:8}}>{tc('admin.upgrade_candidates_title', { count: candidates.length })}</div>
              <p style={{fontSize:14,color:'var(--tx3)',marginBottom:16}}>{tc('admin.upgrade_candidates_desc')}</p>
              {candidates.length===0 ? <div style={{textAlign:'center',padding:20,color:'var(--tx3)'}}>{tc('admin.no_candidates')}</div> :
                candidates.map(c => (
                  <div key={c.id} style={{display:'flex',alignItems:'center',justifyContent:'space-between',padding:'10px 0',borderBottom:'1px solid var(--b)',flexWrap:'wrap',gap:8}}>
                    <div>
                      <div style={{fontWeight:600,fontSize:15}}>{c.full_name||tc('admin.default_user')}</div>
                      <div style={{fontSize:14,color:'var(--tx3)'}}>{c.email} · {c.questions_used}/10</div>
                    </div>
                    <button onClick={() => changePlan(c.id,'growth')} style={{padding:'6px 14px',borderRadius:9999,border:'none',background:'#b45309',color:'#fff',fontSize:14,fontWeight:600,cursor:'pointer',fontFamily:'inherit'}}>{tc('admin.give_growth')}</button>
                  </div>
                ))
              }
            </div>
          </>}

          {tab==='Users' && <>
            <div style={{marginBottom:14,display:'flex',gap:10,alignItems:'center',flexWrap:'wrap'}}>
              <div style={{position:'relative',flex:'1 1 240px',minWidth:200}}>
                <svg style={{position:'absolute',left:12,top:'50%',transform:'translateY(-50%)',pointerEvents:'none'}} width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="var(--tx3)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/></svg>
                <input value={search} onChange={e=>{setSearch(e.target.value); setUserPage(0)}} placeholder={tc('admin.search_placeholder')} style={{width:'100%',padding:'9px 14px 9px 34px',borderRadius:10,border:'1px solid var(--b)',background:'var(--ev)',fontFamily:'inherit',fontSize:14.5,outline:'none',boxSizing:'border-box'}} />
              </div>
              <div style={{display:'flex',gap:6,flexWrap:'wrap'}}>
                {[
                  {key:'all' as const,label:'All',n:users.length,color:'#6366F1'},
                  {key:'suspicious' as const,label:'Suspicious',n:suspiciousUserCount,color:'#dc2626'},
                  {key:'paying' as const,label:'Paying',n:payingUserCount,color:'#047857'},
                  {key:'pos' as const,label:'POS enabled',n:posEnabledUserCount,color:'#0891b2'},
                  {key:'online' as const,label:'Online now',n:onlineUserCount,color:'#22c55e'},
                ].map(f => (
                  <button key={f.key} className="no-tap-target" onClick={()=>{setUserFilter(f.key); setUserPage(0)}}
                    style={{padding:'6px 12px',borderRadius:9999,border:'1px solid '+(userFilter===f.key?f.color:'var(--b)'),background:userFilter===f.key?f.color+'14':'transparent',color:userFilter===f.key?f.color:'var(--tx2)',fontSize:13.5,fontWeight:600,cursor:'pointer',fontFamily:'inherit',whiteSpace:'nowrap'}}>
                    {f.label} <span style={{opacity:.7}}>{f.n}</span>
                  </button>
                ))}
              </div>
              <span style={{fontSize:13.5,color:'var(--tx3)',marginLeft:'auto',whiteSpace:'nowrap'}}>{tc('admin.results_count', { shown: filteredUsers.length, total: users.length })}</span>
            </div>

            <div style={{borderRadius:14,border:'1px solid var(--b)',overflow:'hidden',background:'var(--sf)'}}>
              <div style={{overflowX:'auto'}}>
                <table style={{width:'100%',minWidth:760,borderCollapse:'collapse',fontSize:14}}>
                  <thead>
                    <tr style={{background:'var(--ev)'}}>
                      <SortHeader label={tc('admin.th_name')} sortKey="full_name" active={userSortKey} dir={userSortDir} onClick={toggleUserSort} />
                      <th style={{padding:'10px 14px',textAlign:'left',fontWeight:600,whiteSpace:'nowrap',color:'var(--tx2)'}}>{tc('admin.th_plan')}</th>
                      <th style={{padding:'10px 14px',textAlign:'left',fontWeight:600,whiteSpace:'nowrap',color:'var(--tx2)'}}>Business</th>
                      <SortHeader label={tc('admin.th_questions')} sortKey="questions_used" active={userSortKey} dir={userSortDir} onClick={toggleUserSort} align="right" />
                      <SortHeader label="POS" sortKey="pos_revenue" active={userSortKey} dir={userSortDir} onClick={toggleUserSort} align="right" />
                      <SortHeader label={tc('admin.th_joined')} sortKey="created_at" active={userSortKey} dir={userSortDir} onClick={toggleUserSort} />
                      <th style={{width:30}} />
                    </tr>
                  </thead>
                  <tbody>
                    {pagedUsers.map(u => {
                      const suspicious = !!u.is_suspicious
                      return (
                        <tr key={u.id} className="admin-row no-tap-target" role="button" tabIndex={0}
                          onClick={() => setDrawerUserId(u.id)}
                          onKeyDown={e => { if (e.key === 'Enter') setDrawerUserId(u.id) }}
                          style={{borderTop:'1px solid var(--b)',cursor:'pointer',borderLeft:'3px solid '+(suspicious?'#dc2626':'transparent')}}>
                          <td style={{padding:'10px 14px'}}>
                            <div style={{display:'flex',alignItems:'center',gap:10,minWidth:0}}>
                              <Avatar name={u.full_name} email={u.email} online={!!u.is_online} />
                              <div style={{minWidth:0}}>
                                <div style={{fontWeight:600,fontSize:14.5,display:'flex',alignItems:'center',gap:6,whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis',maxWidth:220}}>
                                  {u.full_name || tc('admin.empty_dash')}
                                  {suspicious && <span title="Flagged suspicious" aria-label="Flagged suspicious" style={{fontSize:12,color:'#dc2626',flexShrink:0}}>⚠</span>}
                                </div>
                                <div style={{fontSize:12.5,color:'var(--tx3)',whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis',maxWidth:220}}>{u.email}</div>
                              </div>
                            </div>
                          </td>
                          <td style={{padding:'10px 14px'}}>
                            <div style={{display:'flex',alignItems:'center',gap:5,flexWrap:'wrap'}}>
                              <span style={{padding:'2px 8px',borderRadius:9999,fontSize:12.5,fontWeight:600,background:(PLAN_COLORS[u.plan_id]||'#64748b')+'1f',color:PLAN_COLORS[u.plan_id]||'#64748b',textTransform:'capitalize'}}>{u.plan_id}</span>
                              {PAYMENT_BADGE[u.plan_payment_status as string]}
                            </div>
                          </td>
                          <td style={{padding:'10px 14px',color:'var(--tx2)',fontSize:13.5,whiteSpace:'nowrap'}}>
                            {bizTypeLabel(u.business_type) || tc('admin.empty_dash')}{u.registration_country ? ' · '+u.registration_country : ''}
                          </td>
                          <td style={{padding:'10px 14px',textAlign:'right',fontVariantNumeric:'tabular-nums'}}>{u.questions_used||0}</td>
                          <td style={{padding:'10px 14px',textAlign:'right'}}>
                            {u.pos_enabled ? (
                              <div>
                                <div style={{fontWeight:600,fontSize:14,fontVariantNumeric:'tabular-nums'}}>{u.pos_revenue>0 ? fmtCompact(u.pos_revenue) : '—'}</div>
                                <div style={{fontSize:12,color:'var(--tx3)',whiteSpace:'nowrap'}}>{u.pos_tx_count||0} sales · {u.pos_seat_count||0} seat{u.pos_seat_count===1?'':'s'}</div>
                              </div>
                            ) : <span style={{color:'var(--tx3)'}}>—</span>}
                          </td>
                          <td style={{padding:'10px 14px',color:'var(--tx3)',fontSize:13,whiteSpace:'nowrap'}} title={u.created_at ? formatDate(lang, u.created_at, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : undefined}>{relativeDate(u.created_at, lang)}</td>
                          <td style={{padding:'10px 10px'}}>
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--tx3)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M9 6l6 6-6 6"/></svg>
                          </td>
                        </tr>
                      )
                    })}
                    {pagedUsers.length === 0 && (
                      <tr><td colSpan={7}><EmptyNote text="No users match this search or filter." /></td></tr>
                    )}
                  </tbody>
                </table>
              </div>
              {userTotalPages > 1 && (
                <div style={{display:'flex',alignItems:'center',justifyContent:'space-between',padding:'12px 16px',borderTop:'1px solid var(--b)',background:'var(--ev)'}}>
                  <span style={{fontSize:13,color:'var(--tx3)'}}>Page {userPageClamped+1} of {userTotalPages}</span>
                  <div style={{display:'flex',gap:6}}>
                    <button className="no-tap-target" disabled={userPageClamped===0} onClick={()=>setUserPage(p=>Math.max(0,p-1))}
                      style={{padding:'5px 12px',borderRadius:8,border:'1px solid var(--b)',background:'var(--sf)',fontSize:13,fontWeight:600,cursor:userPageClamped===0?'default':'pointer',opacity:userPageClamped===0?.4:1,fontFamily:'inherit'}}>← Prev</button>
                    <button className="no-tap-target" disabled={userPageClamped>=userTotalPages-1} onClick={()=>setUserPage(p=>Math.min(userTotalPages-1,p+1))}
                      style={{padding:'5px 12px',borderRadius:8,border:'1px solid var(--b)',background:'var(--sf)',fontSize:13,fontWeight:600,cursor:userPageClamped>=userTotalPages-1?'default':'pointer',opacity:userPageClamped>=userTotalPages-1?.4:1,fontFamily:'inherit'}}>Next →</button>
                  </div>
                </div>
              )}
            </div>
          </>}

          {tab==='Activity' && <>
            <div style={{display:'grid',gridTemplateColumns:'repeat(auto-fill,minmax(200px,1fr))',gap:14,marginBottom:28}}>
              <KV label={tc('admin.kv_new_this_month')} value={stats?.newThisMonth} sub={tc('admin.kv_new_signups_sub')} color="#6366F1" active={expanded==='newMonth'} onClick={()=>setExpanded(expanded==='newMonth'?null:'newMonth')} />
              <KV label={tc('admin.kv_total_questions')} value={totalQuestions} sub={tc('admin.kv_total_questions_sub')} color="#047857" active={expanded==='questions'} onClick={()=>setExpanded(expanded==='questions'?null:'questions')} />
              <KV label={tc('admin.kv_avg_questions')} value={avgQuestions.toFixed(1)} sub={tc('admin.kv_avg_questions_sub')} color="#b45309" active={expanded==='avgQuestions'} onClick={()=>setExpanded(expanded==='avgQuestions'?null:'avgQuestions')} />
              <KV label={tc('admin.kv_power_users')} value={powerUsersList.length} sub={tc('admin.kv_power_users_sub')} color="#7c3aed" active={expanded==='powerUsers'} onClick={()=>setExpanded(expanded==='powerUsers'?null:'powerUsers')} />
            </div>
            {expanded && renderDetail()}
            <div style={{padding:20,borderRadius:14,border:'1px solid var(--b)',background:'var(--sf)',marginBottom:16}}>
              <div style={{fontSize:15,fontWeight:600,marginBottom:16}}>{tc('admin.daily_signups')}</div>
              <div style={{display:'flex',alignItems:'flex-end',gap:4,height:100}}>
                {signups.map((s,i) => (
                  <div key={i} title={s.date+": "+s.count} style={{flex:1,display:'flex',alignItems:'flex-end',height:'100%'}}>
                    <div style={{width:'100%',background:s.count>0?'#6366F1':'var(--ev)',borderRadius:'3px 3px 0 0',height:(s.count/maxS*80)+"px",minHeight:s.count>0?3:0,opacity:0.8}} />
                  </div>
                ))}
              </div>
            </div>
            <div style={{display:'grid',gridTemplateColumns:'1fr 1fr',gap:16}}>
              <div style={{padding:20,borderRadius:14,border:'1px solid var(--b)',background:'var(--sf)'}}>
                <div style={{fontSize:15,fontWeight:600,marginBottom:12}}>{tc('admin.by_country')}</div>
                {Object.entries(users.reduce((acc:any,u)=>{const c=u.registration_country||tc('admin.unknown');acc[c]=(acc[c]||0)+1;return acc},{})).sort((a:any,b:any)=>b[1]-a[1]).slice(0,8).map(([c,n]:any)=>(
                  <div key={c} style={{display:'flex',justifyContent:'space-between',padding:'6px 0',borderBottom:'1px solid var(--b)',fontSize:14}}>
                    <span>{c}</span><span style={{fontWeight:600}}>{n}</span>
                  </div>
                ))}
              </div>
              <div style={{padding:20,borderRadius:14,border:'1px solid var(--b)',background:'var(--sf)'}}>
                <div style={{fontSize:15,fontWeight:600,marginBottom:12}}>{tc('admin.by_business_type')}</div>
                {Object.entries(users.reduce((acc:any,u)=>{const t=u.business_type||tc('admin.unknown');acc[t]=(acc[t]||0)+1;return acc},{})).sort((a:any,b:any)=>b[1]-a[1]).map(([t,n]:any)=>(
                  <div key={t} style={{display:'flex',justifyContent:'space-between',padding:'6px 0',borderBottom:'1px solid var(--b)',fontSize:14}}>
                    <span style={{textTransform:'capitalize'}}>{t}</span><span style={{fontWeight:600}}>{n}</span>
                  </div>
                ))}
              </div>
            </div>
          </>}

          {/* Content review moved to /admin/agent (Alice Watson) */}

          {tab==='Costs' && (() => {
            const total = apiUsage?.totalCostUsd || 0
            const dayOfMonth = new Date().getDate()
            const dailyAvg = total / dayOfMonth
            // Projection is unreliable in the first 5 days — show "—" to avoid
            // a 30× inflation on day 1 (e.g. $10 spend → "$300 projected").
            const monthlyProj = dayOfMonth >= 5 ? dailyAvg * 30 : null

            // Route → category
            const categorize = (r: string) => {
              if (r.startsWith('pos-app/')) return 'posapp'
              if (r.includes('scout')) return 'scouts'
              if (r.startsWith('pos/') || r.includes('/pos/')) return 'pos'
              if (r.includes('cron/')) return 'cron'
              if (r.includes('xagent') || r.startsWith('admin/')) return 'admin'
              return 'product'
            }
            const CAT: Record<string,{label:string;color:string;dot:string}> = {
              scouts:  {label:'Marketing scouts',  color:'#dc2626', dot:'#fca5a5'},
              product: {label:'Product features',  color:'#6366F1', dot:'#a5b4fc'},
              pos:     {label:'POS / scans',        color:'#0891b2', dot:'#67e8f9'},
              posapp:  {label:'POS App (pos.askbiz.co)', color:'#0e7490', dot:'#67e8f9'},
              cron:    {label:'Cron jobs',           color:'#7c3aed', dot:'#c4b5fd'},
              admin:   {label:'Admin / X agent',    color:'#64748b', dot:'#cbd5e1'},
            }
            const byRoute = apiUsage?.byRoute as Record<string,{calls:number;costUsd:number;model:string;inputTokens:number;outputTokens:number}> || {}
            const byModel = apiUsage?.byModel as Record<string,{calls:number;costUsd:number}> || {}
            const byDay = apiUsage?.byDay as Record<string,number> || {}

            // Build category groups sorted by total cost
            const grouped: Record<string,{route:string;d:{calls:number;costUsd:number;model:string}}[]> = {}
            Object.entries(byRoute).forEach(([route, d]) => {
              const cat = categorize(route)
              if (!grouped[cat]) grouped[cat] = []
              grouped[cat].push({route, d})
            })
            const catTotals = Object.entries(grouped).map(([cat, routes]) => ({cat, subtotal: routes.reduce((s,r)=>s+r.d.costUsd,0)})).sort((a,b)=>b.subtotal-a.subtotal)

            // 30-day sparkline
            const days30 = Array.from({length:30},(_,i)=>{const d=new Date();d.setDate(d.getDate()-(29-i));return d.toISOString().slice(0,10)})
            const dayMax = Math.max(...days30.map(d=>byDay[d]||0), 0.0001)

            const isGroq = (m:string) => m.includes('llama') || m.includes('mixtral') || m.includes('whisper') || m.includes('qwen') || m.includes('gpt-oss')
            const modelLabel = (m:string) => {
              if (m.includes('gpt-oss')) return 'GPT-OSS'
              if (m.includes('qwen')) return 'Qwen 3.8'
              if (m.includes('llama-4-scout')) return 'Llama 4 Scout'
              if (m.includes('llama-3.3') || m.includes('llama-3-3')) return 'Llama 3.3'
              if (m.includes('llama-3')) return 'Llama 3'
              if (m.includes('haiku')) return 'Haiku'
              if (m.includes('sonnet')) return 'Sonnet'
              if (m.includes('opus')) return 'Opus'
              return m.slice(0,10)
            }
            const modelColor = (m:string) => {
              if (isGroq(m)) return '#f97316'
              if (m.includes('haiku')) return '#0891b2'
              if (m.includes('sonnet')) return '#7c3aed'
              if (m.includes('opus')) return '#dc2626'
              return '#64748b'
            }
            const groqTotal = Object.entries(byModel).filter(([m])=>isGroq(m)).reduce((s,[,d])=>s+d.costUsd,0)
            const anthropicTotal = Object.entries(byModel).filter(([m])=>!isGroq(m)).reduce((s,[,d])=>s+d.costUsd,0)

            const curMonth = new Date().toISOString().slice(0,7)
            const infraThisMonth = invoices.filter((i:any)=>i.month===curMonth).reduce((a:number,i:any)=>a+Number(i.amount_usd||0),0)
            const invFor = (prov:string) => invoices.find((i:any)=>i.month===curMonth && i.provider===prov)

            return <>
              {/* ── Summary KVs ── */}
              <div style={{display:'grid',gridTemplateColumns:'repeat(auto-fill,minmax(130px,1fr))',gap:10,marginBottom:16}}>
                {[
                  {label:'AI API cost (month)',  value:'$'+(total).toFixed(4)},
                  {label:'Infra invoiced (month)', value: infraThisMonth>0 ? '$'+infraThisMonth.toFixed(2) : 'not entered'},
                  {label:'Total real spend',   value:'$'+(total+infraThisMonth).toFixed(2)},
                  {label:'Daily average',     value:'$'+dailyAvg.toFixed(3)},
                  {label:'30-day projection', value: monthlyProj !== null ? '$'+monthlyProj.toFixed(2) : '—'},
                  {label:'Input tokens',      value:((apiUsage?.totalInputTokens||0)/1000).toFixed(1)+'k'},
                  {label:'Output tokens',     value:((apiUsage?.totalOutputTokens||0)/1000).toFixed(1)+'k'},
                ].map(({label,value})=>(
                  <div key={label} style={{padding:'10px 12px',borderRadius:9,background:'var(--sf)',border:'1px solid var(--b)'}}>
                    <div style={{fontSize:12,color:'var(--tx3)',marginBottom:4,textTransform:'uppercase',letterSpacing:'.06em'}}>{label}</div>
                    <div style={{fontSize:17,fontWeight:700,fontFamily:'var(--font-sora)'}}>{value}</div>
                  </div>
                ))}
              </div>

              {/* ── 30-day spend sparkline ── */}
              {Object.keys(byDay).length > 0 && (
                <div style={{padding:'16px 20px',borderRadius:14,border:'1px solid var(--b)',background:'var(--sf)',marginBottom:16}}>
                  <div style={{fontSize:13,fontWeight:600,color:'var(--tx3)',marginBottom:10,textTransform:'uppercase',letterSpacing:'.06em'}}>Spend — last 30 days</div>
                  <div style={{display:'flex',alignItems:'flex-end',gap:2,height:60}}>
                    {days30.map((d,i)=>{
                      const v = byDay[d]||0
                      const h = Math.max(v/dayMax*56,v>0?3:0)
                      return <div key={d} title={d+': $'+v.toFixed(4)} style={{flex:1,display:'flex',alignItems:'flex-end',height:'100%'}}>
                        <div style={{width:'100%',background:v>0?'#6366F1':'var(--ev)',borderRadius:'2px 2px 0 0',height:h+'px',opacity:v>0?0.8:0.2}}/>
                      </div>
                    })}
                  </div>
                  <div style={{display:'flex',justifyContent:'space-between',fontSize:12,color:'var(--tx3)',marginTop:4}}>
                    <span>{days30[0]}</span><span>today</span>
                  </div>
                </div>
              )}

              {/* ── Model breakdown ── */}
              {Object.keys(byModel).length > 0 && (
                <div style={{padding:'16px 20px',borderRadius:14,border:'1px solid var(--b)',background:'var(--sf)',marginBottom:16}}>
                  <div style={{fontSize:13,fontWeight:600,color:'var(--tx3)',marginBottom:10,textTransform:'uppercase',letterSpacing:'.06em'}}>By model</div>
                  {Object.entries(byModel).sort((a,b)=>b[1].costUsd-a[1].costUsd).map(([model,d])=>{
                    const pct = total > 0 ? (d.costUsd/total*100) : 0
                    const col = modelColor(model)
                    const groq = isGroq(model)
                    return <div key={model} style={{marginBottom:10}}>
                      <div style={{display:'flex',justifyContent:'space-between',fontSize:14,marginBottom:4}}>
                        <span style={{display:'flex',alignItems:'center',gap:6}}>
                          <span style={{padding:'1px 5px',borderRadius:99,background:groq?'#f9731618':'#7c3aed18',color:groq?'#f97316':'#7c3aed',fontSize:12,fontWeight:700}}>{groq?'Groq':'Anthropic'}</span>
                          <span style={{padding:'1px 7px',borderRadius:99,background:col+'22',color:col,fontSize:13,fontWeight:600}}>{modelLabel(model)}</span>
                          <span style={{color:'var(--tx3)'}}>{d.calls} calls</span>
                        </span>
                        <span style={{fontWeight:600,color:'var(--tx)'}}>${d.costUsd.toFixed(4)} <span style={{color:'var(--tx3)',fontWeight:400}}>({Math.round(pct)}%)</span></span>
                      </div>
                      <div style={{height:5,borderRadius:99,background:'var(--ev)',overflow:'hidden'}}>
                        <div style={{height:'100%',width:pct+'%',background:col,borderRadius:99}}/>
                      </div>
                    </div>
                  })}
                </div>
              )}

              {/* ── By category + route breakdown ── */}
              {catTotals.length > 0 && (
                <div style={{padding:'16px 20px',borderRadius:14,border:'1px solid rgba(99,102,241,.3)',background:'rgba(99,102,241,.04)',marginBottom:16}}>
                  <div style={{fontSize:13,fontWeight:600,color:'#6366F1',marginBottom:12,textTransform:'uppercase',letterSpacing:'.06em'}}>Breakdown by route</div>
                  {catTotals.map(({cat,subtotal})=>{
                    const meta = CAT[cat as keyof typeof CAT] || CAT.product
                    const pct = total > 0 ? (subtotal/total*100) : 0
                    const routes = (grouped[cat]||[]).sort((a,b)=>b.d.costUsd-a.d.costUsd)
                    return <div key={cat} style={{marginBottom:16}}>
                      {/* Category header */}
                      <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',marginBottom:6}}>
                        <span style={{display:'flex',alignItems:'center',gap:6}}>
                          <span style={{width:8,height:8,borderRadius:'50%',background:meta.color,display:'inline-block'}}/>
                          <span style={{fontSize:14,fontWeight:600,color:meta.color}}>{meta.label}</span>
                        </span>
                        <span style={{fontSize:14,fontWeight:600,color:'var(--tx)'}}>${subtotal.toFixed(4)} <span style={{color:'var(--tx3)',fontWeight:400}}>({Math.round(pct)}%)</span></span>
                      </div>
                      {/* Category bar */}
                      <div style={{height:4,borderRadius:99,background:'var(--ev)',overflow:'hidden',marginBottom:8}}>
                        <div style={{height:'100%',width:pct+'%',background:meta.color,borderRadius:99}}/>
                      </div>
                      {/* Route rows */}
                      {routes.map(({route,d})=>{
                        const routePct = total > 0 ? (d.costUsd/total*100) : 0
                        const col = modelColor(d.model||'')
                        return <div key={route} style={{display:'grid',gridTemplateColumns:'1fr auto',gap:8,padding:'7px 10px',borderRadius:8,background:'var(--sf)',border:'1px solid var(--b)',marginBottom:5,alignItems:'center'}}>
                          <div>
                            <div style={{display:'flex',alignItems:'center',gap:4,marginBottom:3,flexWrap:'wrap'}}>
                              <span style={{fontSize:13,fontFamily:'monospace',color:'var(--tx2)'}}>{route}</span>
                              {d.model && <>
                                <span style={{padding:'0px 4px',borderRadius:99,background:isGroq(d.model)?'#f9731618':'#7c3aed18',color:isGroq(d.model)?'#f97316':'#7c3aed',fontSize:11,fontWeight:700,whiteSpace:'nowrap'}}>{isGroq(d.model)?'Groq':'Anthropic'}</span>
                                <span style={{padding:'0px 5px',borderRadius:99,background:col+'22',color:col,fontSize:12,fontWeight:600,whiteSpace:'nowrap'}}>{modelLabel(d.model)}</span>
                              </>}
                            </div>
                            <div style={{height:3,borderRadius:99,background:'var(--ev)',overflow:'hidden'}}>
                              <div style={{height:'100%',width:routePct+'%',background:meta.color,opacity:0.7,borderRadius:99}}/>
                            </div>
                          </div>
                          <div style={{textAlign:'right',whiteSpace:'nowrap'}}>
                            <div style={{fontSize:14,fontWeight:600,color:'var(--tx)'}}>${d.costUsd.toFixed(4)}</div>
                            <div style={{fontSize:12,color:'var(--tx3)'}}>{d.calls} calls</div>
                          </div>
                        </div>
                      })}
                    </div>
                  })}
                </div>
              )}
              {(!apiUsage || Object.keys(byRoute).length===0) && (
                <div style={{padding:20,borderRadius:14,border:'1px solid var(--b)',background:'var(--sf)',marginBottom:16,fontSize:14,color:'var(--tx3)'}}>
                  No API calls logged yet. Usage appears here once routes with logUsage are called.
                </div>
              )}

              {/* ── Other monthly costs ── */}
              <div style={{padding:20,borderRadius:14,border:'1px solid var(--b)',background:'var(--sf)',marginBottom:16}}>
                <div style={{fontSize:15,fontWeight:600,marginBottom:4}}>{tc('admin.other_monthly_costs')}</div>
                <p style={{fontSize:14,color:'var(--tx3)',marginBottom:16}}>{tc('admin.other_monthly_costs_desc')}</p>
                {[
                  {service:tc('admin.cost_tavily_service'),estimate:tc('admin.cost_tavily_estimate'),note:tc('admin.cost_tavily_note'),color:'#b45309'},
                  {service:tc('admin.cost_supabase_service'),estimate:tc('admin.cost_supabase_estimate'),note:tc('admin.cost_supabase_note'),color:'#047857'},
                  {service:tc('admin.cost_vercel_service'),estimate:tc('admin.cost_vercel_estimate'),note:tc('admin.cost_vercel_note'),color:'#64748b'},
                  {service:tc('admin.cost_resend_service'),estimate:tc('admin.cost_resend_estimate'),note:tc('admin.cost_resend_note'),color:'#2563eb'},
                ].map((row)=>{
                  const prov = row.service===tc('admin.cost_vercel_service') ? 'vercel' : row.service===tc('admin.cost_supabase_service') ? 'supabase' : ''
                  const inv = prov ? invFor(prov) : undefined
                  return inv ? {...row, estimate:'$'+Number(inv.amount_usd).toFixed(2)+' (actual)', note:inv.note || 'Entered from invoice'} : row
                }).map(({service,estimate,note,color})=>(
                  <div key={service} style={{display:'flex',justifyContent:'space-between',padding:'12px 0',borderBottom:'1px solid var(--b)',flexWrap:'wrap',gap:8}}>
                    <div>
                      <div style={{fontWeight:600,fontSize:15,color}}>{service}</div>
                      <div style={{fontSize:13,color:'var(--tx3)',marginTop:2}}>{note}</div>
                    </div>
                    <div style={{fontSize:15,fontWeight:600,color:'var(--tx2)'}}>{estimate}</div>
                  </div>
                ))}
              </div>

              {/* ── Infrastructure invoices (real spend) ── */}
              <div style={{padding:20,borderRadius:14,border:'1px solid var(--b)',background:'var(--sf)',marginBottom:16}}>
                <div style={{fontSize:15,fontWeight:600,marginBottom:4}}>Infrastructure invoices</div>
                <p style={{fontSize:14,color:'var(--tx3)',marginBottom:16}}>The AI cost above only counts Claude/Groq calls. Enter what Vercel and Supabase actually billed so total spend is real.</p>
                <div style={{display:'flex',gap:8,flexWrap:'wrap',marginBottom:16}}>
                  <input type="month" value={invForm.month} onChange={e=>setInvForm({...invForm,month:e.target.value})} style={{padding:'8px 10px',borderRadius:8,border:'1px solid var(--b)',background:'var(--bg)',color:'var(--tx)',fontSize:14}} />
                  <select value={invForm.provider} onChange={e=>setInvForm({...invForm,provider:e.target.value})} style={{padding:'8px 10px',borderRadius:8,border:'1px solid var(--b)',background:'var(--bg)',color:'var(--tx)',fontSize:14}}>
                    <option value="vercel">Vercel</option><option value="supabase">Supabase</option><option value="other">Other</option>
                  </select>
                  <input type="number" min="0" step="0.01" placeholder="Amount (USD)" value={invForm.amount} onChange={e=>setInvForm({...invForm,amount:e.target.value})} style={{padding:'8px 10px',borderRadius:8,border:'1px solid var(--b)',background:'var(--bg)',color:'var(--tx)',fontSize:14,width:140}} />
                  <input type="text" placeholder="Note (optional)" value={invForm.note} onChange={e=>setInvForm({...invForm,note:e.target.value})} style={{padding:'8px 10px',borderRadius:8,border:'1px solid var(--b)',background:'var(--bg)',color:'var(--tx)',fontSize:14,flex:1,minWidth:140}} />
                  <button disabled={!invForm.amount || !invForm.month} onClick={()=>{ invoiceAction({action:'save_invoice',month:invForm.month,provider:invForm.provider,amountUsd:Number(invForm.amount),note:invForm.note}); setInvForm({...invForm,amount:'',note:''}) }} style={{padding:'8px 16px',borderRadius:8,border:'none',background:'#6366F1',color:'#fff',fontSize:14,fontWeight:600,cursor:'pointer',opacity:(!invForm.amount||!invForm.month)?.5:1}}>Save</button>
                </div>
                {invoices.length===0 && <div style={{fontSize:14,color:'var(--tx3)'}}>No invoices entered yet.</div>}
                {invoices.map((i:any)=>(
                  <div key={i.id} style={{display:'flex',justifyContent:'space-between',alignItems:'center',padding:'10px 0',borderBottom:'1px solid var(--b)',gap:8,flexWrap:'wrap'}}>
                    <div style={{fontSize:14}}><b style={{textTransform:'capitalize'}}>{i.provider}</b> · {i.month}{i.note ? <span style={{color:'var(--tx3)'}}> — {i.note}</span> : null}</div>
                    <div style={{display:'flex',gap:12,alignItems:'center'}}>
                      <span style={{fontSize:15,fontWeight:600}}>${Number(i.amount_usd).toFixed(2)}</span>
                      <button onClick={()=>{ if (confirm('Delete this invoice entry?')) invoiceAction({action:'delete_invoice',id:i.id}) }} style={{fontSize:13,border:'none',background:'none',color:'#dc2626',cursor:'pointer'}}>Delete</button>
                    </div>
                  </div>
                ))}
              </div>

              {/* ── Unit economics ── */}
              <div style={{padding:20,borderRadius:14,border:'1px solid rgba(99,102,241,.2)',background:'rgba(99,102,241,.04)'}}>
                <div style={{fontSize:15,fontWeight:600,color:'#6366F1',marginBottom:12}}>{tc('admin.unit_economics')}</div>
                <div style={{display:'grid',gridTemplateColumns:'1fr 1fr',gap:12}}>
                  {[
                    {label:tc('admin.ue_revenue_per_user'),value:'£'+(mrr/(payingCount||1)).toFixed(2)+'/mo'},
                    {label:'Total AI cost (month)',value:total>0?('$'+total.toFixed(2)+'  (~$'+dailyAvg.toFixed(2)+'/day)'):'$0.00'},
                    {label:'Groq (llama) cost',value:groqTotal>0?'$'+groqTotal.toFixed(4):'$0.00'},
                    {label:'Anthropic (claude) cost',value:anthropicTotal>0?'$'+anthropicTotal.toFixed(4):'$0.00'},
                    {label:tc('admin.ue_gross_margin'),value:mrr>0?Math.max(0,Math.round((1-(total*0.79)/mrr)*100))+'%':'~85%'},
                    {label:tc('admin.ue_ltv'),value:'£'+((mrr/(payingCount||1))*12).toFixed(0)},
                  ].map(({label,value})=>(
                    <div key={label} style={{padding:'10px 12px',borderRadius:9,background:'var(--sf)',border:'1px solid var(--b)'}}>
                      <div style={{fontSize:13,color:'var(--tx3)',marginBottom:4}}>{label}</div>
                      <div style={{fontSize:17,fontWeight:700,fontFamily:'var(--font-sora)'}}>{value}</div>
                    </div>
                  ))}
                </div>
              </div>
            </>
          })()}

          {tab==='Growth' && <>
            <div style={{display:'grid',gridTemplateColumns:'repeat(auto-fill,minmax(200px,1fr))',gap:14,marginBottom:28}}>
              <KV label={tc('admin.kv_weekly_growth')} value={"+"+stats?.newThisWeek} sub={tc('admin.kv_weekly_growth_sub')} color="#047857" active={expanded==='newWeek'} onClick={()=>setExpanded(expanded==='newWeek'?null:'newWeek')} />
              <KV label={tc('admin.kv_monthly_growth')} value={"+"+stats?.newThisMonth} sub={tc('admin.kv_monthly_growth_sub')} color="#6366F1" active={expanded==='newMonth'} onClick={()=>setExpanded(expanded==='newMonth'?null:'newMonth')} />
              <KV label={tc('admin.kv_paying_ratio')} value={conv+"%"} sub={tc('admin.kv_paying_ratio_sub')} color="#b45309" active={expanded==='conversion'} onClick={()=>setExpanded(expanded==='conversion'?null:'conversion')} />
              <KV label={tc('admin.kv_total_users')} value={stats?.totalUsers} sub={tc('admin.kv_total_users_sub')} color="#64748b" active={expanded==='totalUsers'} onClick={()=>setExpanded(expanded==='totalUsers'?null:'totalUsers')} />
            </div>
            {expanded && renderDetail()}
            <div style={{padding:20,borderRadius:14,border:'1px solid var(--b)',background:'var(--sf)',marginBottom:16}}>
              <div style={{fontSize:15,fontWeight:600,marginBottom:16}}>{tc('admin.daily_signups')}</div>
              <div style={{display:'flex',alignItems:'flex-end',gap:3,height:120}}>
                {signups.map((s,i)=>(
                  <div key={i} title={s.date+": "+s.count} style={{flex:1,display:'flex',alignItems:'flex-end',height:'100%'}}>
                    <div style={{width:'100%',background:s.count>0?'#6366F1':'var(--ev)',borderRadius:'3px 3px 0 0',height:(s.count/maxS*100)+"px",minHeight:s.count>0?3:0,opacity:s.count>0?0.85:0.3}} />
                  </div>
                ))}
              </div>
            </div>
            {posFunnel && (
              <div style={{padding:20,borderRadius:14,border:'1px solid var(--b)',background:'var(--sf)',marginBottom:16}}>
                <div style={{fontSize:15,fontWeight:600,marginBottom:4}}>POS trial funnel</div>
                <div style={{fontSize:13,color:'var(--tx3)',marginBottom:16}}>Distinct users per step, last {posFunnel.windowDays} days — onboarding done through the live /pos paywall and first-run tour</div>
                {(() => {
                  const LABELS: Record<string,string> = {
                    onboarding_done_pos_shown: 'Onboarding done (POS persona)',
                    onboarding_trial_clicked: 'Clicked "Start free trial" (done screen)',
                    onboarding_trial_started: 'Trial started from done screen',
                    onboarding_trial_failed: 'Trial claim failed on done screen',
                    onboarding_trial_skipped: 'Skipped trial, continued to setup',
                    onboarding_finish_clicked: 'Left done screen for /pos',
                    paywall_shown: 'Reached /pos paywall (trial not yet claimed)',
                    paywall_trial_clicked: 'Clicked "Start free trial" (paywall)',
                    paywall_trial_started: 'Trial started from paywall',
                    paywall_trial_failed: 'Trial claim failed on paywall',
                    paywall_activate_clicked: 'Clicked "Activate to sell" (setup banner)',
                    sell_blocked_not_active: 'Tried to sell before activating (till locked)',
                    sell_activate_clicked: 'Clicked Activate on the locked till',
                    tour_started: 'First-run tour started',
                    tour_completed: 'First-run tour completed (staff added)',
                    tour_skipped: 'First-run tour skipped',
                  }
                  const first = posFunnel.steps?.[0]?.users || 0
                  return (posFunnel.steps || []).map((s: any) => {
                    const pct = first ? Math.round((s.users / first) * 100) : 0
                    return (
                      <div key={s.event} style={{display:'flex',alignItems:'center',gap:12,padding:'6px 0',borderBottom:'1px solid var(--b)'}}>
                        <div style={{flex:1,fontSize:14}}>{LABELS[s.event] || s.event}</div>
                        <div style={{width:120,height:8,borderRadius:4,background:'var(--ev)',overflow:'hidden',flexShrink:0}}>
                          <div style={{width:pct+'%',height:'100%',background:'#6366F1'}} />
                        </div>
                        <div style={{width:80,textAlign:'right',fontSize:14,fontWeight:600,flexShrink:0}}>{s.users} <span style={{color:'var(--tx3)',fontWeight:400}}>({pct}%)</span></div>
                      </div>
                    )
                  })
                })()}
              </div>
            )}
            <div style={{padding:20,borderRadius:14,border:'1px solid var(--b)',background:'var(--sf)'}}>
              <div style={{fontSize:15,fontWeight:600,marginBottom:12}}>{tc('admin.growth_levers')}</div>
              {[
                {action:tc('admin.lever_email_action'),detail:tc('admin.lever_email_detail', { count: candidates.length }),cta:tc('admin.lever_view'),onClick:()=>setTab('Revenue'),color:'#b45309'},
                {action:tc('admin.lever_blog_action'),detail:tc('admin.lever_blog_detail'),cta:tc('admin.lever_open'),onClick:()=>router.push('/admin/agent'),color:'#6366F1'},
              ].map(({action,detail,cta,onClick,color})=>(
                <div key={action} style={{display:'flex',alignItems:'center',justifyContent:'space-between',padding:'12px 0',borderBottom:'1px solid var(--b)',flexWrap:'wrap',gap:8}}>
                  <div>
                    <div style={{fontWeight:600,fontSize:15,color}}>{action}</div>
                    <div style={{fontSize:14,color:'var(--tx3)',marginTop:2}}>{detail}</div>
                  </div>
                  <button onClick={onClick} style={{padding:'6px 14px',borderRadius:9999,border:'1px solid '+color,background:'transparent',color,fontSize:14,fontWeight:600,cursor:'pointer',fontFamily:'inherit'}}>{cta}</button>
                </div>
              ))}
            </div>
          </>}


        </>}
      </div>
      <UserDrawer
        user={drawerUser}
        onClose={() => setDrawerUserId(null)}
        tc={tc}
        onChangePlan={changePlan}
        onGrantPos={grantPos}
        onSendEmail={sendLifecycleEmail}
        onResetPin={resetPin}
        sendingEmailFor={sendingEmailFor}
        resettingPinFor={resettingPinFor}
        grantingPosFor={grantingPosFor}
      />
    </div>
  )
}
