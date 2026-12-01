import { NextRequest, NextResponse } from 'next/server'
import { resolveCfoReader } from '@/lib/cfo-auth'
import { parseExportParams, loadExpenses, buildExport } from '@/lib/expense-export'

export const runtime = 'nodejs'
export const maxDuration = 60

// GET /api/cfo/expenses/export?format=csv|pdf&from=&to=&category=&q=&sym=
// Downloads the expenses matching the filters the user is looking at.
export async function GET(req: NextRequest) {
  const access = await resolveCfoReader()
  if (!access.ok) return NextResponse.json({ error: access.error }, { status: access.status })
  const { ownerId, db, role } = access.reader
  // Same rule as the expenses list: investors only see snapshot-backed reports.
  if (role === 'investor') return NextResponse.json({ error: 'Your role cannot export expenses' }, { status: 403 })

  const p = parseExportParams(new URL(req.url).searchParams)
  if ('error' in p) return NextResponse.json({ error: p.error }, { status: 400 })

  try {
    const rows = await loadExpenses(db, ownerId, p)
    if (rows.length === 0) return NextResponse.json({ error: 'No expenses match these filters' }, { status: 404 })
    const file = await buildExport(rows, p)
    return new NextResponse(new Uint8Array(file.body), {
      headers: {
        'Content-Type': file.mime,
        'Content-Disposition': `attachment; filename="${file.filename}"`,
        'Cache-Control': 'private, no-store',
      },
    })
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : 'Export failed' }, { status: 500 })
  }
}
