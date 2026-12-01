// Google Drive helper for expense exports. drive.file scope only.
import { createServiceClient } from '@/lib/supabase/server'
import { encryptCredentials, decryptCredentials } from '@/lib/crypto'

export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file'
const FOLDER_NAME = 'AskBiz Expenses'

export class DriveReconnectError extends Error {}

interface Connection { user_id: string; email: string | null; credentials: Record<string, unknown>; folder_id: string | null }

export async function getDriveConnection(userId: string): Promise<Connection | null> {
  const { data } = await createServiceClient()
    .from('google_drive_connections')
    .select('user_id, email, credentials, folder_id')
    .eq('user_id', userId)
    .maybeSingle()
  return (data as Connection | null) ?? null
}

export async function disconnectDrive(userId: string): Promise<void> {
  const db = createServiceClient()
  const conn = await getDriveConnection(userId)
  if (conn) {
    // Best effort: tell Google to revoke so the grant disappears from the user's account too.
    try {
      const refresh = decryptCredentials(conn.credentials).refresh_token as string | undefined
      if (refresh) await fetch('https://oauth2.googleapis.com/revoke', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: refresh }),
      })
    } catch { /* revoke is best effort */ }
  }
  await db.from('google_drive_connections').delete().eq('user_id', userId)
}

async function accessToken(conn: Connection): Promise<string> {
  const refresh = decryptCredentials(conn.credentials).refresh_token as string | undefined
  if (!refresh) throw new DriveReconnectError('No refresh token')
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID || '',
      client_secret: process.env.GOOGLE_CLIENT_SECRET || '',
      grant_type: 'refresh_token',
      refresh_token: refresh,
    }),
  })
  if (!res.ok) {
    // invalid_grant = user revoked access in their Google account
    if (res.status === 400 || res.status === 401) throw new DriveReconnectError('Drive access was revoked')
    throw new Error(`Google token refresh failed (${res.status})`)
  }
  return (await res.json()).access_token as string
}

async function ensureFolder(token: string, conn: Connection): Promise<string> {
  if (conn.folder_id) {
    const r = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(conn.folder_id)}?fields=id,trashed`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    if (r.ok && !(await r.json()).trashed) return conn.folder_id
  }
  const r = await fetch('https://www.googleapis.com/drive/v3/files?fields=id', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder' }),
  })
  if (!r.ok) throw new Error(`Could not create Drive folder (${r.status})`)
  const id = (await r.json()).id as string
  await createServiceClient().from('google_drive_connections')
    .update({ folder_id: id, updated_at: new Date().toISOString() }).eq('user_id', conn.user_id)
  return id
}

export async function uploadToDrive(userId: string, file: { filename: string; mime: string; body: Buffer }): Promise<{ id: string; name: string; link: string | null }> {
  const conn = await getDriveConnection(userId)
  if (!conn) throw new DriveReconnectError('Drive not connected')
  const token = await accessToken(conn)
  const folderId = await ensureFolder(token, conn)

  const boundary = `askbiz_${Date.now().toString(36)}`
  const meta = JSON.stringify({ name: file.filename, parents: [folderId] })
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: ${file.mime.split(';')[0]}\r\n\r\n`),
    file.body,
    Buffer.from(`\r\n--${boundary}--`),
  ])
  const res = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': `multipart/related; boundary=${boundary}` },
    body,
  })
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) throw new DriveReconnectError('Drive refused the upload')
    throw new Error(`Drive upload failed (${res.status})`)
  }
  const j = await res.json()
  return { id: j.id, name: j.name, link: j.webViewLink ?? null }
}

export function saveDriveConnection(userId: string, email: string | null, tokens: { access_token: string; refresh_token: string }) {
  return createServiceClient().from('google_drive_connections').upsert({
    user_id: userId,
    email,
    credentials: encryptCredentials({ refresh_token: tokens.refresh_token }),
    folder_id: null, // a reconnect may be a different Google account
    updated_at: new Date().toISOString(),
  }, { onConflict: 'user_id' })
}
