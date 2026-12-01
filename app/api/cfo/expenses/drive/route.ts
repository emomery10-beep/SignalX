import { NextRequest, NextResponse } from 'next/server'
import { resolveCfoReader } from '@/lib/cfo-auth'
import { parseExportParams, loadExpenses, buildExport } from '@/lib/expense-export'
import { getDriveConnection, uploadToDrive, disconnectDrive, DriveReconnectError } from '@/lib/google-drive'

export const runtime = 'nodejs'
export const maxDuration = 60

// The Drive connection belongs to the signed-in person (their own Google account),
// while the expenses come from the business they are allowed to read.

// GET — is Drive connected?
export async function GET() {
  const access = await resolveCfoReader()
  if (!access.ok) return NextResponse.json({ error: access.error }, { status: access.status })
  const conn = await getDriveConnection(access.reader.user.id)
  return NextResponse.json({ connected: !!conn, email: conn?.email ?? null })
}

// POST { format, from, to, category, q, sym } — build the export and save it to Drive
export async function POST(req: NextRequest) {
  const access = await resolveCfoReader()
  if (!access.ok) return NextResponse.json({ error: access.error }, { status: access.status })
  const { user, ownerId, db, role } = access.reader
  if (role === 'investor') return NextResponse.json({ error: 'Your role cannot export expenses' }, { status: 403 })

  let body: Record<string, unknown>
  try { body = await req.json() } catch { return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 }) }
  const p = parseExportParams({ get: (k: string) => body[k] })
  if ('error' in p) return NextResponse.json({ error: p.error }, { status: 400 })

  try {
    const rows = await loadExpenses(db, ownerId, p)
    if (rows.length === 0) return NextResponse.json({ error: 'No expenses match these filters' }, { status: 404 })
    const file = await buildExport(rows, p)
    const saved = await uploadToDrive(user.id, file)
    return NextResponse.json({ saved: true, name: saved.name, link: saved.link, count: rows.length })
  } catch (e) {
    if (e instanceof DriveReconnectError) return NextResponse.json({ error: 'reconnect', message: e.message }, { status: 409 })
    return NextResponse.json({ error: e instanceof Error ? e.message : 'Save to Drive failed' }, { status: 500 })
  }
}

// DELETE — disconnect Drive
export async function DELETE() {
  const access = await resolveCfoReader()
  if (!access.ok) return NextResponse.json({ error: access.error }, { status: access.status })
  await disconnectDrive(access.reader.user.id)
  return NextResponse.json({ disconnected: true })
}
