'use client'

// An investor's own page. Shows only the signed-in investor's investment(s) —
// the API (/api/investor/me) returns nothing about anyone else.
import { useEffect, useState } from 'react'
import { createClient } from '@/lib/supabase/client'
import CfoDashboard from '@/components/cfo/CfoDashboard'

interface Line { label: string; value: number | string; kind: 'money' | 'pct' | 'text' | 'count' }
interface Investment {
  id: string; type: string; amount: number; invested_at: string; status: string; scope: string
  payments: { paid_at: string; amount: number; note: string | null }[]
  return: { invested: number; received: number; earned: number; owing: number; returnPct: number | null; paidBackPct: number; lines: Line[]; notes: string[] }
  company: { since: string; revenue: number; gross_profit: number; net_profit: number } | null
  owed: Owed | null
  earned_split: { collected: number; not_collected: number } | null
}
// Sold-but-unpaid totals for this deal's scope. Totals only: no buyer names reach the investor.
interface Owed {
  sold: number; collected: number; outstanding: number; overdue: number; oldestDaysOverdue: number
  cans: number; cansOutstanding: number; otherOutstanding: number; deliveries: number
  aging: { current: number; overdue_30: number; overdue_60: number; overdue_90: number }
}
interface Payload { investments: Investment[]; currency_symbol: string | null; error?: string }

const TYPE_LABEL: Record<string, string> = {
  equity: 'Equity', loan: 'Loan', revenue_share: 'Revenue share', profit_share: 'Profit share', fixed_return: 'Fixed return',
}
const niceDate = (d: string) => new Date(d + 'T00:00:00Z').toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })

export default function InvestorPage() {
  const [data, setData] = useState<Payload | null>(null)
  const [state, setState] = useState<'loading' | 'ok' | 'error'>('loading')
  const [view, setView] = useState<'mine' | 'company'>('mine')

  useEffect(() => {
    fetch('/api/investor/me')
      .then(async r => { const j = await r.json(); if (!r.ok) throw new Error(j.error || 'Could not load'); return j as Payload })
      .then(j => { setData(j); setState('ok') })
      .catch(() => setState('error'))
  }, [])

  const signOut = async () => { await createClient().auth.signOut(); window.location.href = '/' }
  const sym = data?.currency_symbol || ''
  const money = (n: number) => `${n < 0 ? '−' : ''}${sym}${Math.abs(Math.round(n)).toLocaleString()}`
  const show = (l: Line) => l.kind === 'money' ? money(Number(l.value)) : l.kind === 'pct' ? `${l.value}%` : String(l.value)

  const headline = (i: Investment) => {
    const r = i.return, since = niceDate(i.invested_at)
    const own = r.lines.find(l => l.label === 'Ownership')?.value
    switch (i.type) {
      case 'equity': return `Since you invested on ${since}, your ${own}% share of the profit is ${money(r.earned)}.`
      case 'loan': return `${money(r.received)} received so far. ${r.owing > 0 ? `${money(r.owing)} is overdue.` : 'You are up to date.'}`
      case 'fixed_return': return `${money(r.earned)} due so far and ${money(r.received)} received${r.owing > 0 ? `, so ${money(r.owing)} is owing to you` : ''}.`
      default: return `You have earned ${money(r.earned)} since ${since}. ${money(r.received)} has been paid${r.owing > 0 ? ` and ${money(r.owing)} has not been paid out yet` : ''}.`
    }
  }

  return (
    <main style={{ minHeight: '100vh', background: 'var(--bg)', color: 'var(--tx)' }}>
      <header style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: '14px 16px', background: 'var(--sf)', borderBottom: '1px solid var(--b)' }}>
        <h1 style={{ fontSize: 18, fontWeight: 700, letterSpacing: '-0.02em' }}>Your investment</h1>
        <button
          type="button" onClick={signOut}
          style={{ minHeight: 44, padding: '0 16px', borderRadius: 9999, border: '1px solid var(--b2)', background: 'transparent', color: 'var(--tx2)', fontSize: 14, cursor: 'pointer', fontFamily: 'inherit' }}
        >
          Sign out
        </button>
      </header>

      <div role="tablist" aria-label="Investor views" style={{ maxWidth: 720, margin: '0 auto', padding: '12px 16px 0', display: 'flex', gap: 8 }}>
        {([['mine', 'My investment'], ['company', 'Company reports']] as const).map(([id, label]) => (
          <button
            key={id} type="button" role="tab" aria-selected={view === id} onClick={() => setView(id)}
            style={{ minHeight: 44, padding: '0 16px', borderRadius: 9999, border: '1px solid var(--b2)', cursor: 'pointer', fontFamily: 'inherit', fontSize: 14, fontWeight: 600,
              background: view === id ? 'var(--tx)' : 'transparent', color: view === id ? 'var(--bg)' : 'var(--tx2)' }}
          >
            {label}
          </button>
        ))}
      </div>

      {view === 'company' && (
        <div style={{ maxWidth: 760, margin: '0 auto', padding: '16px 16px 48px' }}>
          <CfoDashboard readOnly />
        </div>
      )}

      <div hidden={view !== 'mine'} style={{ maxWidth: 720, margin: '0 auto', padding: '20px 16px 48px', display: view === 'mine' ? 'flex' : 'none', flexDirection: 'column', gap: 16 }}>
        {state === 'loading' && <p role="status" style={{ fontSize: 15, color: 'var(--tx2)' }}>Loading…</p>}
        {state === 'error' && <p role="alert" style={{ fontSize: 15, color: 'var(--tx)' }}>We couldn’t load your investment. Please refresh, or ask the business owner to check your invite.</p>}
        {state === 'ok' && data && data.investments.length === 0 && (
          <div style={{ padding: 20, borderRadius: 12, border: '1px solid var(--b)', background: 'var(--sf)' }}>
            <p style={{ fontSize: 16, fontWeight: 600, marginBottom: 6 }}>No investment is linked to this login yet.</p>
            <p style={{ fontSize: 14, color: 'var(--tx2)' }}>Ask the business owner to add your investment using the email you signed in with.</p>
          </div>
        )}

        {state === 'ok' && data?.investments.map(i => (
          <section key={i.id} aria-labelledby={`inv-${i.id}`} style={{ padding: 20, borderRadius: 12, border: '1px solid var(--b)', background: 'var(--sf)', display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div>
              <h2 id={`inv-${i.id}`} style={{ fontSize: 17, fontWeight: 700, letterSpacing: '-0.02em' }}>
                {TYPE_LABEL[i.type] || i.type} · {money(i.amount)}
              </h2>
              <p style={{ fontSize: 13, color: 'var(--tx3)', marginTop: 2 }}>
                Invested {niceDate(i.invested_at)} · {i.scope}{i.status === 'closed' ? ' · Closed' : ''}
              </p>
            </div>

            <p style={{ fontSize: 16, lineHeight: 1.5 }}>{headline(i)}</p>

            {i.owed && i.owed.outstanding > 0 && (
              <div role="group" aria-labelledby={`owed-${i.id}`} style={{ padding: 16, borderRadius: 12, border: '1px solid var(--b2)', background: 'var(--ev)', display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div>
                  <h3 id={`owed-${i.id}`} style={{ fontSize: 14, fontWeight: 700 }}>Sold, awaiting payment</h3>
                  <p style={{ fontSize: 26, fontWeight: 700, letterSpacing: '-0.02em', marginTop: 4, fontVariantNumeric: 'tabular-nums' }}>{money(i.owed.outstanding)}</p>
                  <p style={{ fontSize: 13, color: 'var(--tx2)', marginTop: 2, lineHeight: 1.5 }}>
                    These goods have left the factory and been sold, but the customers have not paid yet. The profit on them is in your earned figure above; the cash has not come in.
                  </p>
                </div>
                <table style={{ display: 'table', width: '100%', borderCollapse: 'collapse', fontSize: 14 }}>
                  <caption style={{ position: 'absolute', left: -9999 }}>Sales not yet paid for</caption>
                  <tbody>
                    {([
                      ['Sold since you invested', money(i.owed.sold)],
                      ['Paid in cash so far', money(i.owed.collected)],
                      ['Still to be paid', money(i.owed.outstanding)],
                      ...(0 < i.owed.cans ? [[`Of which jerrycans (${i.owed.cans.toLocaleString()})`, money(i.owed.cansOutstanding)] as [string, string]] : []),
                      ...(i.owed.otherOutstanding > 0 ? [['Of which by-products and other', money(i.owed.otherOutstanding)] as [string, string]] : []),
                      ['Past its due date', money(i.owed.overdue)],
                      ...(0 < i.owed.oldestDaysOverdue ? [['Longest overdue', i.owed.oldestDaysOverdue + ' days'] as [string, string]] : []),
                      ['Deliveries awaiting payment', String(i.owed.deliveries)],
                    ] as [string, string][]).map(([l, v]) => (
                      <tr key={l} style={{ borderTop: '1px solid var(--b)' }}>
                        <th scope="row" style={{ textAlign: 'left', fontWeight: 400, color: 'var(--tx2)', padding: '8px 0' }}>{l}</th>
                        <td style={{ textAlign: 'right', fontWeight: 600, padding: '8px 0', fontVariantNumeric: 'tabular-nums' }}>{v}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <p style={{ fontSize: 12, color: 'var(--tx3)', lineHeight: 1.5 }}>
                  Due dates follow a standard 14 days after each delivery unless the business has agreed a different date with the buyer.
                  Overdue by age: up to 30 days {money(i.owed.aging.overdue_30)}, 31 to 60 days {money(i.owed.aging.overdue_60)}, over 60 days {money(i.owed.aging.overdue_90)}, not yet due {money(i.owed.aging.current)}.
                </p>
                {i.earned_split && (
                  <p style={{ fontSize: 13, color: 'var(--tx2)', lineHeight: 1.5, paddingTop: 8, borderTop: '1px solid var(--b)' }}>
                    Of your earned {money(i.return.earned)}, about <strong style={{ color: 'var(--tx)' }}>{money(i.earned_split.collected)}</strong> is backed by cash already received and about <strong style={{ color: 'var(--tx)' }}>{money(i.earned_split.not_collected)}</strong> depends on customers who have not yet paid. This is an estimate, split in proportion to the cash collected.
                  </p>
                )}
              </div>
            )}

            <table style={{ display: 'table', width: '100%', borderCollapse: 'collapse', fontSize: 14 }}>
              <caption style={{ position: 'absolute', left: -9999 }}>How your return is worked out</caption>
              <tbody>
                {i.return.lines.map(l => (
                  <tr key={l.label} style={{ borderTop: '1px solid var(--b)' }}>
                    <th scope="row" style={{ textAlign: 'left', fontWeight: 400, color: 'var(--tx2)', padding: '9px 0' }}>{l.label}</th>
                    <td style={{ textAlign: 'right', fontWeight: 600, padding: '9px 0', fontVariantNumeric: 'tabular-nums' }}>{show(l)}</td>
                  </tr>
                ))}
                {i.return.returnPct != null && (
                  <tr style={{ borderTop: '1px solid var(--b)' }}>
                    <th scope="row" style={{ textAlign: 'left', fontWeight: 400, color: 'var(--tx2)', padding: '9px 0' }}>Earned ÷ amount invested</th>
                    <td style={{ textAlign: 'right', fontWeight: 600, padding: '9px 0', fontVariantNumeric: 'tabular-nums' }}>{i.return.returnPct}%</td>
                  </tr>
                )}
              </tbody>
            </table>

            {i.return.notes.length > 0 && (
              <div role="status" style={{ padding: '10px 12px', borderRadius: 10, background: 'var(--ev)', fontSize: 13, color: 'var(--tx2)', display: 'flex', flexDirection: 'column', gap: 4 }}>
                {i.return.notes.map((n, k) => <div key={k}>{n}</div>)}
              </div>
            )}

            {i.company && (
              <div>
                <h3 style={{ fontSize: 14, fontWeight: 700, marginBottom: 6 }}>The business since {niceDate(i.company.since)}</h3>
                <table style={{ display: 'table', width: '100%', borderCollapse: 'collapse', fontSize: 14 }}>
                  <tbody>
                    {([['Revenue', i.company.revenue], ['Gross profit', i.company.gross_profit], ['Net profit', i.company.net_profit]] as [string, number][]).map(([l, v]) => (
                      <tr key={l} style={{ borderTop: '1px solid var(--b)' }}>
                        <th scope="row" style={{ textAlign: 'left', fontWeight: 400, color: 'var(--tx2)', padding: '9px 0' }}>{l}</th>
                        <td style={{ textAlign: 'right', fontWeight: 600, padding: '9px 0', fontVariantNumeric: 'tabular-nums' }}>{money(v)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {i.payments.length > 0 && (
              <div>
                <h3 style={{ fontSize: 14, fontWeight: 700, marginBottom: 6 }}>Payments to you</h3>
                <ul style={{ listStyle: 'none', display: 'flex', flexDirection: 'column' }}>
                  {i.payments.map((p, k) => (
                    <li key={k} style={{ display: 'flex', justifyContent: 'space-between', gap: 12, padding: '9px 0', borderTop: '1px solid var(--b)', fontSize: 14 }}>
                      <span style={{ color: 'var(--tx2)' }}>{niceDate(p.paid_at)}{p.note ? ` · ${p.note}` : ''}</span>
                      <span style={{ fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>{money(p.amount)}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </section>
        ))}
      </div>
    </main>
  )
}
