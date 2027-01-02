import { NextRequest, NextResponse } from 'next/server'
import { resolvePosAuth, posSellStatus } from '@/lib/pos-auth'

// GET — how many free sales this till has left. Read-only; the server gate in
// POST /api/pos/transactions is what actually enforces the cap.
export async function GET(req: NextRequest) {
  const auth = await resolvePosAuth(req)
  if (!auth) return NextResponse.json({ error: 'Unauthorised' }, { status: 401 })
  const s = await posSellStatus(auth.ownerId)
  return NextResponse.json({ entitled: s.entitled, cap: s.cap, used: s.used, remaining: s.remaining })
}
