import { visionAI } from '@/lib/vision-ai'
import { clipText } from '@/lib/pos-input'

// Must match DEFECT_TYPES/SEVERITIES in app/api/pos/factory/quality/route.ts and the CHECK constraints
// on pos_factory_quality_checks.
const DEFECT_TYPES = ['dimensional', 'surface', 'contamination', 'assembly', 'packaging', 'other']
const SEVERITIES   = ['critical', 'major', 'minor']

export interface QualityAnalysis {
  verdict: 'defect' | 'ok' | 'unclear'
  defect_type: string | null
  severity: string | null
  product_name: string
  quantity_affected: number | null
  notes: string
  confidence: number
}

const PROMPT = `You are a quality inspector in a factory (food, oil, packaging or light manufacturing). A floor worker photographed a product, batch or item.

Decide whether the photo shows a defect.

Reply with ONLY valid JSON, no other text:
{"verdict":"defect","defect_type":"surface","severity":"minor","product_name":"Sesame oil jerrycan","quantity_affected":1,"notes":"Dent on the shoulder of the can","confidence":80}

Rules:
- verdict: "defect" (a problem is visible), "ok" (item looks fine, no problem visible), or "unclear" (blurry, dark, or not a product/batch)
- defect_type (only for a defect): dimensional = wrong size/shape | surface = scratches, dents, marks, discolouration, finish | contamination = foreign material, dirt, mould, pests, leaks into product | assembly = mis-fit, missing or loose part, bad seal or cap | packaging = damaged, wrong or mislabelled pack | other
- severity (only for a defect): critical = unsafe/contaminated or must stop production | major = significant, needs rework or reject | minor = cosmetic, document only
- product_name: what the item is, short (max 6 words), or "" if unknown
- quantity_affected: how many units you can SEE affected (a number), or null if you cannot tell. Do not guess.
- notes: one plain sentence describing exactly what is wrong (max 25 words), or "" for ok
- confidence: 0-100. Use below 50 if you are not sure
- For "ok" and "unclear", set defect_type and severity to null`

/**
 * Looks at a factory-floor photo and suggests how to log it. Throws if no vision provider answers;
 * returns analysis:null if the model replied with something unparseable. Suggests only — saves nothing.
 */
export async function analyzeQualityPhoto(image: string) {
  const b64 = image.replace(/^data:image\/\w+;base64,/, '')
  const { text, model, usage } = await visionAI(b64, PROMPT, 400)

  let analysis: QualityAnalysis | null = null
  const match = (text || '').match(/\{[\s\S]*\}/)
  if (match) {
    try {
      const p = JSON.parse(match[0])
      const verdict: QualityAnalysis['verdict'] = p.verdict === 'defect' || p.verdict === 'ok' ? p.verdict : 'unclear'
      const qty = Number(p.quantity_affected)
      analysis = {
        verdict,
        defect_type: verdict === 'defect' ? (DEFECT_TYPES.includes(p.defect_type) ? p.defect_type : 'other') : null,
        severity:    verdict === 'defect' ? (SEVERITIES.includes(p.severity) ? p.severity : 'minor') : null,
        product_name: clipText(p.product_name, 80) || '',
        quantity_affected: Number.isFinite(qty) && qty > 0 && qty < 1_000_000 ? qty : null,
        notes: clipText(p.notes, 300) || '',
        confidence: Math.max(0, Math.min(100, Math.round(Number(p.confidence) || 0))),
      }
    } catch { /* fall through to null */ }
  }
  return { analysis, model, usage }
}
