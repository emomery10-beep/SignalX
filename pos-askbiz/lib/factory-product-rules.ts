/**
 * Which product names a factory capture may use.
 *
 * Staff pick from a fixed list — they cannot type a new product line. The list
 * is the built-in defaults for the factory's type and capture step, plus any
 * product the owner/manager has added to that factory's inventory (sector
 * 'factory'). Adding a product line = adding it in Inventory; that is the only
 * way a new name can enter the dropdown. Shared by the capture screen and the
 * capture API so the two can never disagree.
 */
import { getFactoryLocationType } from './factory-location-types'
import { getFactoryTypeTemplate } from './factory-templates'
import { getCostingProfile } from './factory-costing-profiles'
import { matchFormat, type PackFormatRow } from './factory-pack-formats'

export type FactoryCaptureStep =
  'intake' | 'intake_arrival' | 'intake_feed' | 'output' | 'wastage' | 'dispatch' | 'packaging'

/** Per-step product names for an oil-pressing crop (sesame, groundnut, sunflower, palm). */
function oilByStep(o: NonNullable<ReturnType<typeof getFactoryLocationType>>['oil']): Record<FactoryCaptureStep, string[]> {
  const { seed, oil, waste, can } = o!
  return {
    intake_arrival: [seed],
    intake_feed: [seed],
    intake: [seed],
    output: [oil, ...waste],
    packaging: [...can],
    // An oil factory ships packed jerrycans (and sells its by-product). Loose oil, copra or raw material is not a
    // dispatch: it would leave stock without being a sale of anything the books can count in packs.
    dispatch: [...can, ...waste],
    wastage: [seed, oil, ...waste],
  }
}

/**
 * Which factory type governs the dropdown. A branch's own type wins, but
 * 'other' / unset must fall through to the account's profile type — otherwise
 * a dairy or cassava owner whose branch says 'other' would get no defaults.
 */
export function resolveFactoryType(locationType: string | null | undefined, profileType: string | null | undefined): string | null {
  if (locationType && locationType !== 'other') return locationType
  if (profileType && profileType !== 'other') return profileType
  return null
}

const uniq = (names: string[]) => Array.from(new Set(names.map(n => n.trim()).filter(Boolean)))

/** Built-in suggestions for a factory type + step. Unknown type → none. */
export function defaultFactoryProducts(factoryType: string | null | undefined, step: FactoryCaptureStep | null): string[] {
  const t = getFactoryLocationType(factoryType)
  if (t && t.products.length) {
    if (t.oil && step) return oilByStep(t.oil)[step] || []
    return t.products
  }
  // Every other registered factory type (dairy, cassava, maize, rice, bakery,
  // soap, coffee, poultry, fish, water, blocks…): derive from its template's
  // recipes — inputs for intake steps, outputs for output/pack/dispatch.
  const tpl = getFactoryTypeTemplate(factoryType)
  if (!tpl) return []
  const inputs = uniq([...tpl.suggestedRecipes.map(r => r.input_product_name), ...(tpl.products?.inputs || [])])
  const outputs = uniq([...tpl.suggestedRecipes.map(r => r.output_product_name), ...(tpl.products?.outputs || [])])
  if (step === 'intake' || step === 'intake_arrival' || step === 'intake_feed') return inputs
  if (step === 'output' || step === 'packaging' || step === 'dispatch') return outputs
  return uniq([...inputs, ...outputs])
}

/** Oil-crop arrival/feed is raw seed/fruit only; admin-added inventory must not pad it. */
export function isSeedOnlyStep(factoryType: string | null | undefined, step: FactoryCaptureStep | null): boolean {
  return !!getFactoryLocationType(factoryType)?.oil &&
    (step === 'intake' || step === 'intake_arrival' || step === 'intake_feed')
}

/**
 * The factory's own pack formats (lib/factory-pack-formats): `active` are switched on, `off` are switched off. Optional
 * everywhere — a factory that has never opened Pack sizes (or a failed load) passes nothing and gets exactly the old lists.
 */
export interface PackFormatsForRules { active: PackFormatRow[]; off: PackFormatRow[] }

const dedupe = (names: string[]) => {
  const seen = new Set<string>()
  return names.filter(n => {
    const k = n.trim().toLowerCase()
    if (!k || seen.has(k)) return false
    seen.add(k)
    return true
  })
}

/**
 * Packing and dispatch offer the factory's switched-on single packs (a 500 ml bottle, a 2 L bottle…) in addition to
 * the built-in names, and drop a BUILT-IN pack name the factory has switched off. Multi-packs are not offered yet
 * (their stock needs its own handling), and the generic "Finished product" placeholder of count factories is never
 * injected — those factories keep their own product names.
 */
function withPackFormats(factoryType: string | null | undefined, builtIn: string[], inventory: string[], step: FactoryCaptureStep | null, formats?: PackFormatsForRules): string[] {
  if (!formats || (step !== 'packaging' && step !== 'dispatch')) return dedupe([...builtIn, ...inventory])
  const keptBuiltIn = builtIn.filter(n => !formats.off.some(f => matchFormat([f], n) !== null))
  // A factory type's starting placeholder ("Bottled water", "Finished product") is not a real product name — skip it.
  const P = getCostingProfile(factoryType)
  const injected = formats.active
    .filter(f => (f.content_qty != null || (!!f.contains_format_id && !!f.contains_qty)) && f.key !== 'pack-unit' && !f.superseded_at && !(P.kind !== 'oil' && f.name === P.defaultPackagedLabel))
    .map(f => f.name)
  return dedupe([...keptBuiltIn, ...injected, ...inventory])
}

export function allowedFactoryProducts(
  factoryType: string | null | undefined,
  step: FactoryCaptureStep | null,
  inventoryNames: string[],
  formats?: PackFormatsForRules,
): string[] {
  const defaults = defaultFactoryProducts(factoryType, step)
  if (isSeedOnlyStep(factoryType, step)) return defaults
  // Same for dispatch: the oil factory's dispatch list is fixed (packs + by-product); inventory names don't pad it.
  // Its packs now come from its pack formats (the built-in pack names are the formats' starting values).
  if (step === 'dispatch' && getFactoryLocationType(factoryType)?.oil) return withPackFormats(factoryType, defaults, [], step, formats)
  return withPackFormats(factoryType, defaults, inventoryNames, step, formats)
}
