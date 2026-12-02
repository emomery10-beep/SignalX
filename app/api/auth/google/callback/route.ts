// Google Sheets OAuth 2.0 — Step 2
import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { runSync } from '@/lib/sync/engine'
import { encryptCredentials } from '@/lib/crypto'
import { saveDriveConnection } from '@/lib/google-drive'

export async function GET(request: NextRequest) {
  const { searchParams } = request.nextUrl
  const code = searchParams.get('code')
  const state = searchParams.get('state')
  const error = searchParams.get('error')

  if (error || !code || !state) {
    return NextResponse.redirect(new URL('/sources?error=google_cancelled', request.url))
  }

  let userId: string, spreadsheetId: string, purpose = ''
  try {
    const decoded = JSON.parse(Buffer.from(state, 'base64url').toString())
    userId = decoded.userId
    spreadsheetId = decoded.spreadsheetId || ''
    purpose = decoded.purpose || ''
  } catch {
    return NextResponse.redirect(new URL('/sources?error=invalid_state', request.url))
  }

  const redirectUri = `${process.env.NEXT_PUBLIC_APP_URL}/api/auth/google/callback`

  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: process.env.GOOGLE_CLIENT_ID!,
      client_secret: process.env.GOOGLE_CLIENT_SECRET!,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
    }),
  })

  if (!tokenRes.ok) {
    return NextResponse.redirect(new URL('/sources?error=google_token_failed', request.url))
  }

  const tokens = await tokenRes.json()
  const { access_token, refresh_token } = tokens

  // ── Google Drive (expense exports) — separate table, never touches connected_sources ──
  if (purpose === 'drive') {
    const back = (q: string) => NextResponse.redirect(new URL('/intelligence?tab=cfo&sub=expenses&drive=' + q, request.url))
    // The state is unsigned, so bind the grant to the person actually signed in.
    const { data: { user: sessionUser } } = await createClient().auth.getUser()
    if (!sessionUser || sessionUser.id !== userId) return back('error')
    // Google lets people untick individual permissions on the consent screen.
    if (!String(tokens.scope || '').includes('auth/drive.file')) return back('scope')
    if (!refresh_token) return back('error')
    const ui = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', { headers: { Authorization: `Bearer ${access_token}` } })
    const email = ui.ok ? (await ui.json()).email ?? null : null
    const { error: saveErr } = await saveDriveConnection(userId, email, { access_token, refresh_token })
    return back(saveErr ? 'error' : 'connected')
  }

  // Get user email for display name
  const userRes = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
    headers: { Authorization: `Bearer ${access_token}` },
  })
  const userData = userRes.ok ? await userRes.json() : {}
  const displayName = spreadsheetId
    ? `Google Sheets (${userData.email || 'connected'})`
    : `Google Sheets — ${userData.email || 'connected'}`

  const supabase = createClient()

  await supabase
    .from('connected_sources')
    .upsert({
      user_id: userId,
      source_type: 'google_sheets',
      name: displayName,
      status: 'active',
      credentials: encryptCredentials({ access_token, refresh_token }),
      config: { spreadsheet_id: spreadsheetId, sheet_name: 'Sheet1' },
      sync_interval_minutes: 60,
    }, { onConflict: 'user_id,source_type' })

  try { await runSync(userId) } catch (_) {}

  return NextResponse.redirect(new URL('/sources?connected=google_sheets', request.url))
}
