// What an investor's scope has SOLD but not yet been PAID for, from the factory's
// dispatch + payment records (the same rule the CFO's receivables use:
// dispatch value minus payments recorded against that dispatch).
//
// Totals only. No buyer names, phone numbers or ids leave this module: the
// investor sees how much is owed, how late it is and what share of his earned
// profit that represents, not who the customers are.
import type { SupabaseClient } from '@supabase/supabase-js'
import { computeMoney, type MoneyCapture, type MoneyPayment } from '@/lib/factory-money'
import { isCan } from '@/lib/factory-stock'
import type { ScopedInvestment } from '@/lib/investor-figures'

export interface OwedSummary {
  sold: number              // value of priced dispatches since the investment began
  collected: number         // of which cash has actually come in
  outstanding: number       // sold - collected
  overdue: number           // part of outstanding past its (default 14-day) due date
  oldestDaysOverdue: number
  cans: number              // cans still awaiting payment
  cansOutstanding: number   // money owed on those cans
  otherOutstanding: number  // by-products and anything else
  deliveries: number        // how many separate deliveries are still awaiting payment
  aging: { current: number; overdue_30: number; overdue_60: number; overdue_90: number }
  /** share of sales value already collected, 0..1; null when nothing has been sold */
  collectedShare: number | null
}

const day = (c: MoneyCapture) => String(c.approved_at || c.created_at || '').slice(0, 10)

/** null = this scope has no factory sales to report (retail-only deals). */
export async function scopeOwed(db: SupabaseClient, ownerId: string, inv: ScopedInvestment, today: string): Promise<OwedSummary | null> {
  if (inv.segment === 'retail') return null

  let locQ = db.from('pos_locations').select('id').eq('owner_id', ownerId).eq('kind', 'factory')
  if (inv.segment === 'factory' && inv.factory_location_id) locQ = locQ.eq('id', inv.factory_location_id)
  const { data: locs } = await locQ
  const ids = (locs || []).map((l: { id: string }) => l.id)
  if (ids.length === 0) return null

  const { data: capRows, error: capErr } = await db.from('pos_factory_captures')
    .select('id, type, status, location_id, party_id, product_name, quantity, dispatch_price, due_date, created_at, approved_at')
    .eq('owner_id', ownerId).eq('status', 'approved').eq('type', 'dispatch').in('location_id', ids).limit(20000)
  if (capErr) return null
  const caps = ((capRows || []) as MoneyCapture[]).filter(c => day(c) >= inv.invested_at && day(c) <= today)

  const { data: payRows, error: payErr } = await db.from('pos_factory_payments')
    .select('capture_id, direction, amount, paid_at').eq('owner_id', ownerId).eq('direction', 'in').in('location_id', ids).limit(50000)
  if (payErr) return null
  const capIds = new Set(caps.map(c => c.id))
  const pays = ((payRows || []) as MoneyPayment[]).filter(p => capIds.has(p.capture_id))

  const rep = computeMoney(caps, pays, [], new Date(today + 'T12:00:00Z').getTime())

  const sold = caps.reduce((s, c) => {
    const price = Number(c.dispatch_price) || 0
    const qty = Number(c.quantity) || 0
    return price > 0 && qty > 0 ? s + qty * price : s
  }, 0)
  const outstanding = rep.arTotal
  const byId = new Map(caps.map(c => [c.id, c]))
  let cans = 0, cansOutstanding = 0
  for (const r of rep.receivables) {
    const cap = byId.get(r.capture_id)
    if (cap && isCan(cap)) { cans += r.quantity; cansOutstanding += r.outstanding }
  }
  const round = (n: number) => Math.round(n)
  return {
    sold: round(sold),
    collected: round(Math.max(0, sold - outstanding)),
    outstanding: round(outstanding),
    overdue: round(rep.arOverdue),
    oldestDaysOverdue: rep.receivables.reduce((m, r) => Math.max(m, r.days_overdue), 0),
    cans: round(cans),
    cansOutstanding: round(cansOutstanding),
    otherOutstanding: round(outstanding - cansOutstanding),
    deliveries: rep.receivables.length,
    aging: {
      current: round(rep.aging.current), overdue_30: round(rep.aging.overdue_30),
      overdue_60: round(rep.aging.overdue_60), overdue_90: round(rep.aging.overdue_90),
    },
    collectedShare: sold > 0 ? Math.max(0, Math.min(1, (sold - outstanding) / sold)) : null,
  }
}

/**
 * Splits an investor's earned profit into the part backed by cash already collected and the part that
 * still depends on unpaid sales — an estimate, in proportion to the share of sales value collected.
 * Only for deals that earn from the business (equity / revenue share / profit share).
 */
export function earnedSplit(type: string, earned: number, owed: OwedSummary | null): { collected: number; not_collected: number } | null {
  const businessLinked = type === 'equity' || type === 'revenue_share' || type === 'profit_share'
  if (!owed || !businessLinked || owed.collectedShare == null || !(earned > 0)) return null
  const collected = Math.round(earned * owed.collectedShare)
  return { collected, not_collected: Math.round(earned) - collected }
}
