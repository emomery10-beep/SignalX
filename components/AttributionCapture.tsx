'use client'
import { useEffect } from 'react'
import { ATTR_COOKIE, ATTR_MAX_AGE_S, cleanToken } from '@/lib/signup-attribution'

// Remembers which campaign/creator link a visitor arrived on, so signup can record
// it. Runs only when the URL carries explicit campaign params; untagged visits
// never overwrite an earlier tagged one. Renders nothing.
export default function AttributionCapture() {
  useEffect(() => {
    try {
      const q = new URLSearchParams(window.location.search)
      const a = {
        source: cleanToken(q.get('utm_source')), medium: cleanToken(q.get('utm_medium')),
        campaign: cleanToken(q.get('utm_campaign')), ref: cleanToken(q.get('ref')),
        landing_path: window.location.pathname,
      }
      if (!a.source && !a.medium && !a.campaign && !a.ref) return
      document.cookie = `${ATTR_COOKIE}=${encodeURIComponent(JSON.stringify(a))}; path=/; max-age=${ATTR_MAX_AGE_S}; SameSite=Lax${location.protocol === 'https:' ? '; Secure' : ''}`
    } catch { /* tracking must never break a page */ }
  }, [])
  return null
}
