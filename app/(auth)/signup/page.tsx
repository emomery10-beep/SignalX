import { redirect } from 'next/navigation'

// /signup is a short link for campaigns. Forward to the sign-in page in signup mode
// and KEEP every query param (utm_*, ref, intent) so attribution survives the hop.
export default function SignupPage({ searchParams }: { searchParams: Record<string, string | string[] | undefined> }) {
  const q = new URLSearchParams()
  for (const [k, v] of Object.entries(searchParams || {})) {
    const val = Array.isArray(v) ? v[0] : v
    if (typeof val === 'string') q.set(k, val)
  }
  if (!q.has('mode')) q.set('mode', 'signup')
  redirect(`/signin?${q.toString()}`)
}
