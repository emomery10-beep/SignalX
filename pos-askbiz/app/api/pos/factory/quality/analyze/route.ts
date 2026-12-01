import { NextRequest, NextResponse } from 'next/server'
import { resolvePosAuth } from '@/lib/pos-auth'
import { hasPermission } from '@/lib/pos-permissions'
import { imageProblem } from '@/lib/pos-input'
import { logUsage } from '@/lib/log-usage'
import { analyzeQualityPhoto } from '@/lib/factory-quality-ai'

export const dynamic = 'force-dynamic'
// Two Gemini attempts + the Haiku fallback can each run to the 12s provider timeout (lib/vision-ai.ts).
export const maxDuration = 45

export async function OPTIONS() {
  return new NextResponse(null, { status: 204 })
}

// POST — look at a photo taken on the factory floor and suggest how to log it.
// This only SUGGESTS: nothing is saved here. The worker confirms (or changes) the
// suggestion on the quality page, which then posts to ../route.ts as before.
// Body: { image (base64 or data URL) }
// Reply: { analysis: { verdict: 'defect'|'ok'|'unclear', defect_type, severity,
//                      product_name, quantity_affected, notes, confidence } | null }
export async function POST(req: NextRequest) {
  const auth = await resolvePosAuth(req)
  if (!auth) return NextResponse.json({ error: 'Unauthorised' }, { status: 401 })
  if (!hasPermission(auth.role, 'quality.check')) {
    return NextResponse.json({ error: 'Your role does not have permission to log quality checks' }, { status: 403 })
  }

  let body: any
  try { body = await req.json() } catch { return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 }) }
  const imgErr = imageProblem(body?.image)
  if (imgErr) return NextResponse.json({ error: imgErr }, { status: 400 })

  try {
    const { analysis, model, usage } = await analyzeQualityPhoto(body.image)
    logUsage({ route: 'pos/factory/quality/analyze', model, usage, userId: auth.ownerId })
    return NextResponse.json({ analysis })
  } catch (err: any) {
    console.error('factory/quality/analyze vision error:', err?.message)
    return NextResponse.json({ analysis: null, error: 'vision_unavailable' }, { status: 502 })
  }
}
