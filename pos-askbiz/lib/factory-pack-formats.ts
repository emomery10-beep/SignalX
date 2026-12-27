/**
 * Pack formats — the sellable packaged sizes a factory makes (250 ml bottle, 1 L bottle, 20 L jerrycan, 500 g bar,
 * a 12-pack carton…). One list per factory, so every factory sets its own sizes instead of every oil factory being
 * hard-wired to 20 L.
 *
 * Model (after SAP alternative units of measure and the GS1 trade-item hierarchy):
 *   - a LEAF format holds `content_qty` of `content_unit` of the bulk product (0.5 L, 250 g, 1 piece);
 *   - a MULTIPACK holds N × another format (a carton of 12 bottles). Its content is derived by walking the chain,
 *     so it can never disagree with the bottle inside it;
 *   - cost and stock are always worked out in the BASE unit (litres / kg / pieces). Formats only change how a
 *     quantity is shown or entered — SAP's known failure is mixing non-base units into the maths;
 *   - a format that has history is never edited in place when its CONTENTS change: it gets a new version
 *     (GS1: a change in contents is a new item), so past stock and cost keep the meaning they had.
 *
 * Pure functions only — no database, no framework — so both apps and tests can share them.
 *
 * NOTE: identical copy lives in pos-askbiz/lib/factory-pack-formats.ts (root app) — the two apps deploy
 * separately. Change both together.
 */
import { getCostingProfile, PACKAGED_NAME } from './factory-costing-profiles'
import { getFactoryLocationType } from './factory-location-types'

export type ContentUnit = 'L' | 'ml' | 'kg' | 'g' | 'pcs'
export type Dim = 'volume' | 'mass' | 'count'
export const CONTENT_UNITS: ContentUnit[] = ['L', 'ml', 'kg', 'g', 'pcs']

/** The app-wide oil density (1 kg ≈ 1.09 L) — same constant as lib/factory-units. */
export const LITRES_PER_KG_OIL = 1.09

export interface PackMaterial { name: string; qty: number; unit_cost: number }

/** A row of pos_factory_pack_formats. */
export interface PackFormatRow {
  id: string
  location_id?: string
  key: string
  version: number
  name: string
  content_qty: number | null
  content_unit: ContentUnit | null
  contains_format_id: string | null
  contains_qty: number | null
  materials: PackMaterial[]
  sale_price: number | null
  aliases: string[]
  is_default: boolean
  active: boolean
  sort_order: number
  superseded_at?: string | null
}

const UNIT_DIM: Record<ContentUnit, Dim> = { L: 'volume', ml: 'volume', kg: 'mass', g: 'mass', pcs: 'count' }
const UNIT_TO_BASE: Record<ContentUnit, number> = { L: 1, ml: 0.001, kg: 1, g: 0.001, pcs: 1 }
const num = (v: unknown) => { const n = Number(v); return Number.isFinite(n) ? n : 0 }
const round = (n: number, dp = 6) => { const f = 10 ** dp; return Math.round(n * f) / f }

export const isContentUnit = (u: unknown): u is ContentUnit => typeof u === 'string' && (CONTENT_UNITS as string[]).includes(u)
export const dimOfUnit = (u: ContentUnit): Dim => UNIT_DIM[u]
export const baseUnitOf = (d: Dim): 'L' | 'kg' | 'pcs' => (d === 'volume' ? 'L' : d === 'mass' ? 'kg' : 'pcs')

/** A quantity in a content unit → the base unit of its dimension (L, kg or pcs). */
export function toBase(qty: number, unit: ContentUnit): { dim: Dim; base: number } {
  return { dim: UNIT_DIM[unit], base: round(num(qty) * UNIT_TO_BASE[unit]) }
}

/** "0.25 L" → "250ml", "20 L" → "20L", "0.5 kg" → "500g". */
export function sizeLabel(qty: number, unit: ContentUnit): string {
  const { dim, base } = toBase(qty, unit)
  if (dim === 'volume') return base < 1 ? `${round(base * 1000, 2)}ml` : `${round(base, 3)}L`
  if (dim === 'mass') return base < 1 ? `${round(base * 1000, 2)}g` : `${round(base, 3)}kg`
  return `${round(base, 3)} pc`
}

const byIdMap = (rows: PackFormatRow[]) => new Map(rows.map(r => [r.id, r]))

/**
 * How much bulk product ONE unit of this format holds, in the base unit of its dimension. A multipack is N × its
 * child. Returns null for a broken chain (missing child, a loop, a dimension mismatch).
 */
export function contentOf(f: PackFormatRow, byId: Map<string, PackFormatRow>, depth = 0, seen: Set<string> = new Set()): { dim: Dim; base: number } | null {
  if (depth > 5 || seen.has(f.id)) return null
  if (f.content_qty != null && f.content_unit && isContentUnit(f.content_unit)) return toBase(f.content_qty, f.content_unit)
  if (f.contains_format_id && f.contains_qty && f.contains_qty >= 2) {
    const child = byId.get(f.contains_format_id)
    if (!child) return null
    const c = contentOf(child, byId, depth + 1, new Set(seen).add(f.id))
    return c ? { dim: c.dim, base: round(c.base * f.contains_qty) } : null
  }
  return null
}

/** Content expressed in the unit the factory's bulk cost is held in: kg for oil (litres ÷ 1.09), litres for liquids. */
export function contentInBulkBasis(
  f: PackFormatRow, byId: Map<string, PackFormatRow>, basis: 'kg' | 'L' | 'pcs', litresPerKg: number = LITRES_PER_KG_OIL,
): number | null {
  const c = contentOf(f, byId)
  if (!c) return null
  if (basis === 'pcs') return c.dim === 'count' ? c.base : null
  if (basis === 'L') return c.dim === 'volume' ? c.base : null
  if (c.dim === 'mass') return c.base
  if (c.dim === 'volume' && litresPerKg > 0) return round(c.base / litresPerKg)
  return null
}

/** How many leaf units one of this format holds (a 12-pack of bottles → 12; a bottle → 1). */
export function leafUnitsIn(f: PackFormatRow, byId: Map<string, PackFormatRow>, depth = 0): number | null {
  if (depth > 5) return null
  if (f.content_qty != null) return 1
  if (f.contains_format_id && f.contains_qty) {
    const child = byId.get(f.contains_format_id)
    const n = child ? leafUnitsIn(child, byId, depth + 1) : null
    return n == null ? null : n * f.contains_qty
  }
  return null
}

/** Packaging materials for ONE unit of this format, including everything inside a multipack. */
export function materialsCostOf(f: PackFormatRow, byId: Map<string, PackFormatRow>, depth = 0): number | null {
  if (depth > 5) return null
  const own = (f.materials || []).reduce((s, m) => s + num(m.qty) * num(m.unit_cost), 0)
  if (f.contains_format_id && f.contains_qty) {
    const child = byId.get(f.contains_format_id)
    const inner = child ? materialsCostOf(child, byId, depth + 1) : null
    return inner == null ? null : round(own + inner * f.contains_qty, 4)
  }
  return round(own, 4)
}

export interface FormatCost { content: number; materials: number; total: number; contentBase: number; basis: 'kg' | 'L' | 'pcs' }

/**
 * Cost of one unit of a format: its share of the bulk product + its packaging materials.
 * `bulkCostPerBase` is what one kg (oil) / litre (liquid) / piece of the bulk product costs, i.e. the factory's
 * existing cost per base unit AFTER the by-product credit. Returns null when the format can't be resolved.
 */
export function formatUnitCost(
  f: PackFormatRow, byId: Map<string, PackFormatRow>, bulkCostPerBase: number, basis: 'kg' | 'L' | 'pcs', litresPerKg: number = LITRES_PER_KG_OIL,
): FormatCost | null {
  const cb = contentInBulkBasis(f, byId, basis, litresPerKg)
  const mat = materialsCostOf(f, byId)
  if (cb == null || mat == null) return null
  const content = round(cb * num(bulkCostPerBase), 4)
  return { content, materials: mat, total: round(content + mat, 4), contentBase: cb, basis }
}

/** The base the factory's costing is held in: oil in kg, other liquids in litres, everything else per piece. */
export function costBasisFor(factoryType: string | null | undefined): 'kg' | 'L' | 'pcs' {
  const k = getCostingProfile(factoryType).kind
  return k === 'oil' ? 'kg' : k === 'liquid' ? 'L' : 'pcs'
}

// ── matching captures to formats ─────────────────────────────────────────────────────────────────────────────

const norm = (s: unknown) => String(s ?? '').toLowerCase().replace(/\s+/g, ' ').trim()
const SIZE_RE = /(\d+(?:\.\d+)?)\s*(ml|millilit(?:re|er)s?|l|ltrs?|lit(?:re|er)s?|kg|kgs|g|grams?)\b/i

/** "Sesame oil - Jerrycan (20L)" / "20 L" / "500ml" → { dim, base }; null when no size is written. */
export function parseSize(text: unknown): { dim: Dim; base: number } | null {
  const m = SIZE_RE.exec(String(text ?? ''))
  if (!m) return null
  const u = m[2].toLowerCase()
  const unit: ContentUnit = u.startsWith('ml') || u.startsWith('milli') ? 'ml' : u.startsWith('kg') ? 'kg' : u === 'g' || u.startsWith('gram') ? 'g' : 'L'
  const q = Number(m[1])
  return q > 0 ? toBase(q, unit) : null
}

export interface FormatMatch { format: PackFormatRow; how: 'name' | 'alias' | 'size' }

/**
 * Which format a capture belongs to. Exact name, then alias, then a size written in the name or in the container
 * size ("20L") matched against leaf formats. A multipack is only ever matched by name/alias — "12" is ambiguous.
 * Current versions win over superseded ones; the default wins a tie.
 */
export function matchFormat(formats: PackFormatRow[], productName: unknown, containerSize?: unknown): FormatMatch | null {
  if (formats.length === 0) return null
  const rank = (f: PackFormatRow) => (f.superseded_at ? 2 : 0) + (f.is_default ? 0 : 1)
  const sorted = [...formats].sort((a, b) => rank(a) - rank(b) || a.sort_order - b.sort_order)
  const n = norm(productName)
  if (n) {
    const byName = sorted.find(f => norm(f.name) === n)
    if (byName) return { format: byName, how: 'name' }
    const byAlias = sorted.find(f => (f.aliases || []).some(a => norm(a) === n))
    if (byAlias) return { format: byAlias, how: 'alias' }
  }
  const size = parseSize(productName) || parseSize(containerSize)
  if (size) {
    const hit = sorted.find(f => f.content_qty != null && f.content_unit && isContentUnit(f.content_unit) &&
      (() => { const c = toBase(f.content_qty!, f.content_unit!); return c.dim === size.dim && Math.abs(c.base - size.base) < 1e-9 })())
    if (hit) return { format: hit, how: 'size' }
  }
  return null
}

/**
 * The one name a pack goes by. A capture typed as an alias ("Mtungi 20 L", "500ml bottle") is renamed to its format's
 * name so every balance, cost and count lands on the same row. Only exact names, aliases, and sizes written inside a
 * pack-looking name are renamed; a name that matches nothing is returned untouched.
 */
export function canonicalPackName(formats: PackFormatRow[], productName: unknown): string | null {
  const raw = typeof productName === 'string' ? productName.trim() : ''
  if (!raw || formats.length === 0) return raw || null
  return matchPackName(formats, raw)?.name || raw
}

/** The format a product name IS (exact name, alias, or a size inside a pack-looking name) — null for anything else. */
export function matchPackName(formats: PackFormatRow[], productName: unknown): PackFormatRow | null {
  const raw = typeof productName === 'string' ? productName.trim() : ''
  if (!raw || formats.length === 0) return null
  const m = matchFormat(formats.filter(f => !f.superseded_at), raw)
  if (!m) return null
  if (m.how === 'size' && !PACKAGED_NAME.test(raw)) return null
  return m.format
}

export const isMultipack = (f: PackFormatRow | null | undefined): boolean => !!f && f.content_qty == null && !!f.contains_format_id && !!f.contains_qty

/** Capture type given to the bottles used up when cartons are packed. Never stored: made on the fly by expandPackCaptures. */
export const PACK_CONSUME = 'pack_consume'

/**
 * Packing a carton uses up its bottles. Returns the captures with every name made canonical, plus, for each approved
 * `packaging` capture of a multi-pack (a carton of 12), a stand-in `pack_consume` capture taking contains_qty × quantity
 * off the pack inside (which may itself be a multi-pack). Dispatching a carton later takes the carton off — its bottles
 * already left when it was packed. No multi-packs / no formats = just the canonical names.
 */
export function expandPackCaptures<T extends { type?: string | null; product_name?: string | null; quantity?: number | string | null }>(items: T[], formats: PackFormatRow[]): T[] {
  if (formats.length === 0) return items
  const live = formats.filter(f => !f.superseded_at)
  const byId = new Map(live.map(f => [f.id, f]))
  const canon = canonicalizePackNames(items, formats)
  const multis = live.filter(isMultipack)
  if (multis.length === 0) return canon
  const byName = new Map(multis.map(f => [f.name.trim().toLowerCase(), f]))
  const out: T[] = [...canon]
  for (const c of canon) {
    if (c.type !== 'packaging' && c.type !== PACK_CONSUME) continue
    let cur = byName.get((c.product_name || '').trim().toLowerCase())
    let qty = Number(c.quantity) || 0
    for (let depth = 0; cur && qty > 0 && depth < 4; depth++) {
      const child = byId.get(cur.contains_format_id as string)
      if (!child) break
      qty *= Number(cur.contains_qty) || 0
      out.push({ ...c, type: PACK_CONSUME, product_name: child.name, quantity: qty })
      cur = isMultipack(child) ? child : undefined
    }
  }
  return out
}

/** Multi-packs that hold this format directly, with how many each holds. */
export function parentPacksOf(formats: PackFormatRow[], child: PackFormatRow): { pack: PackFormatRow; per: number }[] {
  return formats.filter(f => !f.superseded_at && isMultipack(f) && f.contains_format_id === child.id).map(f => ({ pack: f, per: Number(f.contains_qty) }))
}

/** Same items with each product_name replaced by its pack format's name (see canonicalPackName). No formats = unchanged. */
export function canonicalizePackNames<T extends { product_name?: string | null }>(items: T[], formats: PackFormatRow[]): T[] {
  if (formats.length === 0) return items
  const cache = new Map<string, string | null>()
  return items.map(it => {
    const raw = it.product_name
    if (!raw) return it
    let nm = cache.get(raw)
    if (nm === undefined) { nm = canonicalPackName(formats, raw); cache.set(raw, nm) }
    return nm && nm !== raw ? { ...it, product_name: nm } : it
  })
}

/** The pack format a name belongs to, but only when it is NOT the factory's default size ("the new sizes"). */
export function nonDefaultFormatOf(formats: PackFormatRow[], productName: unknown): PackFormatRow | null {
  const m = matchFormat(formats.filter(f => !f.superseded_at), productName)
  return m && !m.format.is_default ? m.format : null
}

// ── defaults per factory type ────────────────────────────────────────────────────────────────────────────────

export interface FormatSeed {
  key: string; name: string; content_qty: number; content_unit: ContentUnit
  aliases: string[]; is_default: boolean; active: boolean; sort_order: number
}

const sizeKey = (qty: number, unit: ContentUnit) => 'pack-' + String(sizeLabel(qty, unit)).toLowerCase().replace(/[^a-z0-9]+/g, '')

/**
 * The starting list for a factory of this type, written the first time it is read. Only the size the factory
 * already uses is switched on (the default, plus any size the factory type already offers by name — e.g. a
 * groundnut factory's 1 L bottle — so today's screens and numbers are unchanged); the other common sizes are
 * listed but off, ready to switch on. `savedUnitLitres` is the pack size an owner already saved under Operating Costs —
 * it becomes the default so nobody's current costing moves.
 */
export function seedFormatsFor(factoryType: string | null | undefined, savedUnitLitres?: number | null): FormatSeed[] {
  const P = getCostingProfile(factoryType)
  const prefix = (P.defaultPackagedLabel.split(' - ')[0] || P.defaultPackagedLabel).trim()
  if (P.kind === 'count') {
    return [{ key: 'pack-unit', name: P.defaultPackagedLabel, content_qty: 1, content_unit: 'pcs', aliases: [], is_default: true, active: true, sort_order: 0 }]
  }
  const dflt = savedUnitLitres && savedUnitLitres > 0 ? savedUnitLitres : P.defaultUnitLitres || 1
  const common = P.kind === 'oil' ? [20, 2, 1, 0.5, 0.25] : [20, 5, 1.5, 1, 0.5, 0.25]
  // Sizes this factory type already offers on the capture screens (by pack name), so they stay on.
  const offeredToday = new Set<number>()
  for (const n of getFactoryLocationType(factoryType)?.oil?.can || []) { const sz = parseSize(n); if (sz && sz.dim === 'volume') offeredToday.add(sz.base) }
  const sizes = Array.from(new Set([dflt, ...common])).sort((a, b) => (a === dflt ? -1 : b === dflt ? 1 : b - a))
  return sizes.map((litres, i): FormatSeed => {
    const isDefault = litres === dflt
    const label = sizeLabel(litres, 'L')
    let name: string
    const aliases: string[] = []
    if (P.kind === 'oil') {
      // The default keeps the pack name the factory already logs under, so history maps onto it exactly.
      name = isDefault && litres === (P.defaultUnitLitres || 20) ? P.defaultPackagedLabel : prefix + ' - ' + (litres >= 5 ? 'Jerrycan' : 'Bottle') + ' (' + label + ')'
      if (isDefault && factoryType === 'sesame_oil') aliases.push('Mtungi 20 L', 'Matungi')
    } else {
      name = isDefault && litres === (P.defaultUnitLitres || 0.5) ? P.defaultPackagedLabel : `${P.defaultPackagedLabel} (${label})`
      if (isDefault && name !== P.defaultPackagedLabel) aliases.push(P.defaultPackagedLabel)
    }
    return { key: sizeKey(litres, 'L'), name, content_qty: litres, content_unit: 'L', aliases, is_default: isDefault, active: isDefault || offeredToday.has(litres), sort_order: i }
  })
}

// ── validating what a manager types ──────────────────────────────────────────────────────────────────────────

export interface FormatInput {
  name?: unknown; key?: unknown
  content_qty?: unknown; content_unit?: unknown
  contains_format_id?: unknown; contains_qty?: unknown
  materials?: unknown; sale_price?: unknown; aliases?: unknown
  is_default?: unknown; active?: unknown; sort_order?: unknown
}

export interface CleanFormat {
  key: string; name: string
  content_qty: number | null; content_unit: ContentUnit | null
  contains_format_id: string | null; contains_qty: number | null
  materials: PackMaterial[]; sale_price: number | null; aliases: string[]
  is_default: boolean; active: boolean; sort_order: number
}

export const slugKey = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50) || 'format'

const money = (v: unknown, max = 1e9): number | null => { const n = Number(v); return Number.isFinite(n) && n >= 0 && n <= max ? n : null }

/**
 * Turns raw input into a clean row, or says what is wrong in words a factory manager can act on.
 * `existing` = the factory's current formats (for the multipack child and loop check); `selfKey` = the key of the
 * format being edited, so it can never end up containing itself.
 */
export function sanitizeFormatInput(raw: FormatInput, existing: PackFormatRow[], selfKey?: string): { ok: true; value: CleanFormat } | { ok: false; error: string } {
  const name = typeof raw.name === 'string' ? raw.name.trim().replace(/\s+/g, ' ').slice(0, 120) : ''
  if (!name) return { ok: false, error: 'Give the pack a name' }
  const key = typeof raw.key === 'string' && raw.key.trim() ? slugKey(raw.key) : slugKey(name)

  const hasChild = raw.contains_format_id != null && raw.contains_format_id !== ''
  let content_qty: number | null = null, content_unit: ContentUnit | null = null
  let contains_format_id: string | null = null, contains_qty: number | null = null

  if (hasChild) {
    contains_format_id = String(raw.contains_format_id)
    const n = Number(raw.contains_qty)
    if (!Number.isInteger(n) || n < 2 || n > 1000) return { ok: false, error: 'A multi-pack holds a whole number of packs, at least 2' }
    contains_qty = n
    const child = existing.find(f => f.id === contains_format_id && !f.superseded_at)
    if (!child) return { ok: false, error: 'Pick a pack that exists in this factory to put inside it' }
    if (selfKey && child.key === selfKey) return { ok: false, error: 'A pack cannot contain itself' }
    // Walk what the child holds: it must not lead back to this pack, and must resolve to a real size.
    const byId = byIdMap(existing)
    const walk = (f: PackFormatRow, d = 0): boolean => {
      if (d > 5) return false
      if (selfKey && f.key === selfKey) return false
      return f.contains_format_id ? (() => { const c = byId.get(f.contains_format_id!); return c ? walk(c, d + 1) : false })() : true
    }
    if (!walk(child) || !contentOf(child, byId)) return { ok: false, error: 'That pack cannot be put inside this one' }
  } else {
    const q = Number(raw.content_qty)
    if (!Number.isFinite(q) || q <= 0 || q > 1e6) return { ok: false, error: 'Enter how much one pack holds (more than 0)' }
    if (!isContentUnit(raw.content_unit)) return { ok: false, error: 'Choose a unit: L, ml, kg, g or pieces' }
    content_qty = q; content_unit = raw.content_unit
  }

  const materials: PackMaterial[] = []
  if (raw.materials != null) {
    if (!Array.isArray(raw.materials) || raw.materials.length > 20) return { ok: false, error: 'At most 20 packaging materials per pack' }
    for (const m of raw.materials as any[]) {
      const mn = typeof m?.name === 'string' ? m.name.trim().slice(0, 80) : ''
      const qty = Number(m?.qty), cost = money(m?.unit_cost)
      if (!mn || !Number.isFinite(qty) || qty <= 0 || qty > 1e6 || cost == null) return { ok: false, error: 'Each material needs a name, a quantity above 0 and a cost' }
      materials.push({ name: mn, qty, unit_cost: cost })
    }
  }

  let sale_price: number | null = null
  if (raw.sale_price != null && raw.sale_price !== '') {
    sale_price = money(raw.sale_price)
    if (sale_price == null) return { ok: false, error: 'Enter a valid selling price' }
  }

  const aliases = Array.isArray(raw.aliases)
    ? Array.from(new Set((raw.aliases as unknown[]).map(a => String(a ?? '').trim().slice(0, 120)).filter(Boolean))).slice(0, 20)
    : []
  const so = Number(raw.sort_order)
  return {
    ok: true,
    value: {
      key, name, content_qty, content_unit, contains_format_id, contains_qty, materials, sale_price, aliases,
      is_default: raw.is_default === true, active: raw.active === undefined ? true : raw.active === true,
      sort_order: Number.isInteger(so) && so >= 0 && so < 10000 ? so : 0,
    },
  }
}

/** Contents changed → needs a new version (when the format has history). Name, price, materials, aliases, on/off don't. */
export function changesContents(prev: PackFormatRow, next: CleanFormat): boolean {
  return num(prev.content_qty) !== num(next.content_qty) || (prev.content_unit || null) !== next.content_unit ||
    (prev.contains_format_id || null) !== next.contains_format_id || num(prev.contains_qty) !== num(next.contains_qty)
}
