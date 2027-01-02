// Signup source tracking. A first-party cookie (`ab_attr`) is set when a visitor
// lands on any page with campaign params (?utm_source=…&utm_campaign=… or ?ref=creator);
// it is copied into signup_attribution once, when the account is created.
// Only explicit campaign params are kept — never the referrer or anything fingerprint-like.
import type { SupabaseClient } from '@supabase/supabase-js'

export const ATTR_COOKIE = 'ab_attr'
export const ATTR_MAX_AGE_S = 60 * 60 * 24 * 30

export interface Attribution {
  source: string | null
  medium: string | null
  campaign: string | null
  ref: string | null
  landing_path: string | null
}

/** lowercase, [a-z0-9_.-] only, max 40 chars; null if nothing usable. */
export function cleanToken(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const s = v.toLowerCase().replace(/[^a-z0-9_.-]/g, '').slice(0, 40)
  return s || null
}

function cleanPath(v: unknown): string | null {
  if (typeof v !== 'string' || !v.startsWith('/')) return null
  return v.split('?')[0].slice(0, 120)
}

/** Parse the raw cookie value (URL-encoded JSON). Returns null if empty/invalid. */
export function parseAttribution(raw: string | null | undefined): Attribution | null {
  if (!raw) return null
  try {
    const j = JSON.parse(decodeURIComponent(raw))
    const a: Attribution = {
      source: cleanToken(j.source), medium: cleanToken(j.medium),
      campaign: cleanToken(j.campaign), ref: cleanToken(j.ref), landing_path: cleanPath(j.landing_path),
    }
    return a.source || a.medium || a.campaign || a.ref ? a : null
  } catch { return null }
}

/**
 * Save attribution for a NEW user. Best-effort: never throws and never blocks
 * signup. Insert-only (ignoreDuplicates) so a later login can't overwrite it.
 */
export async function recordSignupAttribution(
  db: SupabaseClient,
  userId: string,
  rawCookie: string | null | undefined,
): Promise<void> {
  try {
    const a = parseAttribution(rawCookie)
    if (!a) return
    const { error } = await db.from('signup_attribution').upsert({ user_id: userId, ...a }, { onConflict: 'user_id', ignoreDuplicates: true })
    if (error) console.error('[signup-attribution] insert failed:', error.message)
  } catch (e) {
    console.error('[signup-attribution] unexpected:', e)
  }
}
