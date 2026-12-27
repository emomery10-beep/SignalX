/**
 * Cost of one finished unit (e.g. a 20L jerrycan) over a COST CYCLE.
 *
 * One calculation for every screen — Factory Inventory, stock counts, the
 * inventory rows synced from captures, and the Costing tab — so they cannot
 * disagree. The numbers come from what the factory logged plus the rates its
 * owner saved for THAT factory; nothing here is a fixed per-product price.
 *
 *   material  = raw material fed to the press in the cycle × its purchase price per kg
 *   less cake = by-product (cake/husk/shell) made in the cycle × the price it really sold at
 *   labour / electricity / overhead = the factory's own daily rates × days in the cycle
 *   unit cost = (material − cake + labour + electricity + overhead) ÷ finished units made in the cycle
 *
 * The cycle is the last 28 days by default; the owner can change the number of
 * days or give an exact date range (saved in pos_factory_cost_settings.electricity_basis.cycle).
 * Days before the factory's first production are not charged, so a factory that
 * started last week is not billed 28 days of wages.
 *
 * NOTE: identical copy lives in pos-askbiz/lib/factory-unit-cost.ts — the two
 * apps are deployed separately. Change both together.
 */
import { getCostingProfile, isPackagedName, isByproductName, isRawIntakeName, oilKgPerUnit } from '@/lib/factory-costing-profiles'
import { normalizeCaptureUnits } from './factory-units'
import { canonProductKey, guessRawPricePerKg, coconutChain, copraCostPerKg, FACTORY_COUNT_REASON, type StockCount } from './factory-stock'
import { factoryCostDefaultsFor } from '@/lib/factory-cost-defaults'
import { dayOfInZone, factoryTimeZone, DEFAULT_FACTORY_TZ } from '@/lib/factory-time'
import { matchFormat, matchPackName, isMultipack, formatUnitCost, contentInBulkBasis, costBasisFor, seedFormatsFor, sizeLabel, type PackFormatRow } from './factory-pack-formats'

export const DEFAULT_CYCLE_DAYS = 28
export const MAX_CYCLE_DAYS = 366

export type FactoryCycle =
  | { mode: 'days'; days: number }
  | { mode: 'range'; from: string; to: string }

export interface UnitCostCapture {
  type?: string | null
  product_name?: string | null
  quantity?: number | string | null
  param_label?: string | null
  param_value?: number | string | null
  dispatch_price?: number | string | null
  created_at?: string | null
  batch_ref?: string | null
}

/** One dated change of a factory's cost rates: valid from `from` (a factory day) until the next row. */
export interface CostRateRow { from: string; staffPerDay: number; electricityPerDay: number; overhead: number }

export interface UnitCostSettings {
  configured: boolean
  /** Dated rate changes, oldest first. With these, each past day is costed at the rates that applied THEN. */
  history?: CostRateRow[]
  staffPerDay: number
  electricityPerDay: number
  overhead: number // per MONTH
}

export interface CycleUnitCost {
  factoryType: string | null // the type the costing used (saved type, else inferred from what was logged)
  from: string
  to: string
  cycleDays: number        // days in the chosen cycle
  chargedDays: number      // days actually charged (cycle clipped to the factory's first production)
  basis: 'cycle' | 'all_time' // 'all_time' = nothing was produced in the cycle, so the whole history is used
  rawKgFed: number
  rawCostPerKg: number
  material: number
  cakeKg: number
  cakePricePerKg: number
  cakeCredit: number
  labour: number
  electricity: number
  overhead: number
  pool: number
  unitsProduced: number
  unitCost: number
  /** Cost per unit WITHOUT the cake credit — what the CFO uses, because cake sales are already counted as revenue there. */
  unitCostBeforeCake: number
  /**
   * Cost per unit for EACH finished product (lower-cased name), before the cake credit. Present only when the
   * factory makes two or more finished products and every one has a known selling price: the shared cost is
   * then split in proportion to sales value, so a 5,000 cake no longer costs the same as a 50 bun. Otherwise
   * absent and the single `unitCostBeforeCake` applies to everything.
   */
  perProduct?: Record<string, number>
  sources: { labour: 'estimate' | 'actual' | 'mixed'; electricity: 'estimate' | 'actual' | 'mixed'; overhead: 'estimate' | 'actual' | 'mixed' }
  /** Cost per kg of each raw material (canonical lower-case product key): its own purchase price, else a known guess, else the overall average. */
  rawPrices?: Record<string, number>
  wasteCostPerKg: number   // what a kg of by-product is worth (its real sale price; 0 if it never sold)
  /** Cost of ONE of each pack format the factory has switched on (key = format key). Absent when no formats are known or nothing was costed. */
  formatCosts?: FormatCostLine[]
  /** What the format costs are measured in: per kg of oil, per litre of liquid, per piece. */
  costBasis?: 'kg' | 'L' | 'pcs'
  /** Cost of one kg / L / piece of finished product (after the cake credit, and before it). */
  costPerBase?: number
  costPerBaseBeforeCake?: number
  complete: boolean
  missing: string[]
}

/**
 * What ONE pack of this product costs: its own split if the factory prices products separately, else its pack
 * format's cost (size-aware), else the single per-can cost. `beforeCake` = the figure the CFO uses.
 */
export function packUnitCost(cc: CycleUnitCost | null | undefined, formats: PackFormatRow[], productName: string | null | undefined, beforeCake = false): number {
  if (!cc) return 0
  const key = (productName || '').trim().toLowerCase()
  if (cc.perProduct?.[key] != null) return cc.perProduct[key]
  if (cc.formatCosts?.length) {
    const m = matchFormat(formats.filter(f => !f.superseded_at), productName)
    const line = m ? cc.formatCosts.find(l => l.key === m.format.key) : undefined
    if (line) return beforeCake ? line.unitCostBeforeCake : line.unitCost
  }
  return beforeCake ? cc.unitCostBeforeCake : cc.unitCost
}

/** The cost of one pack of a format: what is inside it (at the factory's cost per kg/L) plus its packaging materials. */
export interface FormatCostLine {
  key: string; name: string; size: string | null; isDefault: boolean
  /** Per pack, after the cake credit (what Costing and Inventory show). */
  unitCost: number
  /** Per pack, before the cake credit (what the CFO uses). */
  unitCostBeforeCake: number
  content: number; materials: number
}

const num = (v: unknown) => Number(v) || 0
const dayDiff = (a: string, b: string) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86_400_000)
const shiftDay = (day: string, delta: number) => new Date(Date.parse(day + 'T00:00:00Z') + delta * 86_400_000).toISOString().slice(0, 10)
const isDay = (s: unknown): s is string => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s + 'T00:00:00Z'))

/** Reads the saved cycle out of electricity_basis; anything missing or invalid = the 28-day default. */
export function parseCycle(basis: unknown): FactoryCycle {
  const c = (basis && typeof basis === 'object' ? (basis as any).cycle : null) as any
  if (c && c.mode === 'range' && isDay(c.from) && isDay(c.to) && c.from <= c.to && dayDiff(c.from, c.to) < MAX_CYCLE_DAYS) {
    return { mode: 'range', from: c.from, to: c.to }
  }
  const d = Math.floor(Number(c?.days))
  if (c && c.mode === 'days' && Number.isFinite(d) && d >= 1 && d <= MAX_CYCLE_DAYS) return { mode: 'days', days: d }
  return { mode: 'days', days: DEFAULT_CYCLE_DAYS }
}

/** The calendar window (days on the factory's clock, inclusive) a cycle covers. */
export function cycleWindow(cycle: FactoryCycle, now: number = Date.now(), tz: string = DEFAULT_FACTORY_TZ): { from: string; to: string; days: number } {
  if (cycle.mode === 'range') return { from: cycle.from, to: cycle.to, days: dayDiff(cycle.from, cycle.to) + 1 }
  const to = dayOfInZone(now, tz)
  return { from: shiftDay(to, -(cycle.days - 1)), to, days: cycle.days }
}

const PRODUCTION_TYPES = new Set(['intake_feed', 'intake', 'output', 'packaging', 'wastage'])

// An account with no factory type on record is typed from what it has actually logged
// (sesame, coconut/copra, groundnut, sunflower, palm); with no such clue it gets the generic profile.
const TYPE_CLUES: [RegExp, string][] = [
  [/sesame/i, 'sesame_oil'], [/coconut|copra/i, 'coconut_oil'], [/groundnut|peanut/i, 'groundnut_oil'],
  [/sunflower/i, 'sunflower_oil'], [/palm/i, 'palm_oil'],
]
export function effectiveType(factoryType: string | null | undefined, captures: UnitCostCapture[]): string | null {
  if (factoryType && factoryType !== 'other') return factoryType
  for (const [re, t] of TYPE_CLUES) if (captures.some(c => re.test(c.product_name || ''))) return t
  return factoryType || null
}

/** Money actually spent (expenses tagged to this factory), by month 'YYYY-MM'. A month with an actual amount
 *  replaces the per-day estimate for that category, pro-rated to the cycle's days in that month. */
export interface UnitCostActuals {
  labour?: Record<string, number>
  electricity?: Record<string, number>
  overhead?: Record<string, number>
}

const daysInMonthOf = (ym: string) => { const [y, m] = ym.split('-').map(Number); return new Date(Date.UTC(y, m, 0)).getUTCDate() }

export function computeCycleUnitCost(
  captures: UnitCostCapture[],
  settings: UnitCostSettings,
  cycle: FactoryCycle,
  factoryType: string | null | undefined,
  now: number = Date.now(),
  actuals?: UnitCostActuals,
  tz: string = DEFAULT_FACTORY_TZ,
  currency?: string | null,
  counts: StockCount[] = [],
  // The factory's current pack formats (empty = every pack counts as one default unit, as before).
  formats: PackFormatRow[] = [],
): CycleUnitCost {
  const type = effectiveType(factoryType, captures)
  const P = getCostingProfile(type)
  // ── Pack formats. The reference unit stays what it always was (a 20 L can for oil, the profile's default bottle
  // for water), so `unitCost` keeps its meaning and the default pack reproduces today's numbers. Other sizes are
  // priced from the cost per kg/L of finished product, and when units have to be COUNTED (no oil pressed logged)
  // a pack counts by what is in it, so 4 bottles of 250 ml are one litre, not four cans.
  const costBasis = costBasisFor(type)
  const refBase = P.kind === 'oil' && P.defaultUnitLitres ? oilKgPerUnit(P.defaultUnitLitres) : P.kind === 'liquid' ? (P.defaultUnitLitres || 0) : 1
  const liveFormats = formats.filter(f => !f.superseded_at)
  const fById = new Map(liveFormats.map(f => [f.id, f]))
  const leafFormats = liveFormats.filter(f => f.content_qty != null)
  // `packing` = a packaging capture. A carton packed is bottles ALREADY counted when they were packed, so packing one adds
  // no new product (weight 0); dispatching one ships everything inside it (its full content).
  const weightOf = (n: string, packing = false): number => {
    if (P.kind === 'count' || !(refBase > 0) || liveFormats.length === 0) return 1
    const named = matchPackName(liveFormats, n)
    if (named && isMultipack(named)) {
      if (packing) return 0
      const cbm = contentInBulkBasis(named, fById, costBasis)
      return cbm && cbm > 0 ? cbm / refBase : 1
    }
    if (leafFormats.length === 0) return 1
    const m = matchFormat(leafFormats, n)
    const cb = m ? contentInBulkBasis(m.format, fById, costBasis) : null
    if (!cb || !(cb > 0)) return 1
    const w = cb / refBase
    return Math.abs(w - 1) < 0.005 ? 1 : w
  }
  const dayOfCap = (c: UnitCostCapture) => (c.created_at ? dayOfInZone(new Date(c.created_at).getTime(), tz) : '')
  const name = (c: UnitCostCapture) => (c.product_name || '').trim()
  const isRaw = (c: UnitCostCapture) => isRawIntakeName(P, name(c))
  const isBy = (c: UnitCostCapture) => isByproductName(P, name(c))
  // A carton / multi-pack is a finished pack whatever the factory called it.
  const isUnit = (c: UnitCostCapture) => (isPackagedName(P, name(c)) && !isBy(c)) || (c.type === 'packaging' && !isBy(c)) || (!isBy(c) && formats.length > 0 && matchPackName(formats, name(c)) !== null)

  // Purchase price per kg of each raw product (quantity-weighted over ALL history) and overall.
  const byName = new Map<string, { cost: number; kg: number }>()
  let allCost = 0, allKg = 0
  for (const c of captures) {
    if (c.type === 'intake_arrival' && c.param_label === 'intake_price_per_kg' && num(c.param_value) > 0 && num(c.quantity) > 0 && isRaw(c)) {
      const k = canonProductKey(name(c))
      const e = byName.get(k) || { cost: 0, kg: 0 }
      e.cost += num(c.param_value) * num(c.quantity); e.kg += num(c.quantity)
      byName.set(k, e)
      allCost += num(c.param_value) * num(c.quantity); allKg += num(c.quantity)
    }
  }
  const overallPrice = allKg > 0 ? allCost / allKg : 0
  // A product's own price first; else a known guess for that product (whole coconut); only then the overall
  // average — never another product's price when the product itself is known.
  // Coconut: copra dried from the owner's own nuts costs (nuts per kg × nut price); the ratio is worked out from
  // nut counts (lib/factory-stock coconutChain). Bought copra keeps its price; the pool is blended.
  const chain = coconutChain(captures as any[], counts)
  const nutE = chain ? byName.get(chain.nutKey) : undefined
  const blendedCopra = copraCostPerKg(chain, nutE && nutE.kg > 0 ? nutE.cost / nutE.kg : 0)
  const priceOf = (c: UnitCostCapture) => {
    if (blendedCopra && canonProductKey(name(c)) === 'copra') return blendedCopra
    const e = byName.get(canonProductKey(name(c)))
    if (e && e.kg > 0) return e.cost / e.kg
    const g = guessRawPricePerKg(name(c), currency)
    return g > 0 ? g : overallPrice
  }
  const rawPrices: Record<string, number> = {}
  for (const c of captures) {
    if ((c.type === 'intake_arrival' || c.type === 'intake_feed' || c.type === 'intake') && isRaw(c)) {
      const k = canonProductKey(name(c)); if (k && !(k in rawPrices)) rawPrices[k] = Math.round(priceOf(c) * 100) / 100
    }
  }

  // What by-product really sells for (all history). Sesame keeps its long-standing KSh 30/kg
  // fallback; any other factory gets no guessed price — 0 until it actually sells some.
  let byRev = 0, byQty = 0
  for (const c of captures) {
    if (c.type === 'dispatch' && isBy(c) && num(c.dispatch_price) > 0 && num(c.quantity) > 0) { byRev += num(c.quantity) * num(c.dispatch_price); byQty += num(c.quantity) }
  }
  const cakePrice = byQty > 0 ? byRev / byQty : (type === 'sesame_oil' ? 30 : 0)

  // Quantity-weighted selling price of each finished product (all history): the weight for splitting shared cost.
  const priceByProduct = new Map<string, number>()
  {
    const acc = new Map<string, { rev: number; qty: number }>()
    for (const c of captures) {
      if (c.type !== 'dispatch' || !(num(c.dispatch_price) > 0) || !(num(c.quantity) > 0) || !isUnit(c)) continue
      const k = name(c).toLowerCase()
      const e = acc.get(k) || { rev: 0, qty: 0 }
      e.rev += num(c.quantity) * num(c.dispatch_price); e.qty += num(c.quantity)
      acc.set(k, e)
    }
    for (const [k, e] of acc) priceByProduct.set(k, e.rev / e.qty)
  }

  // The factory's first day of production: days before it are never charged.
  let firstProd = ''
  for (const c of captures) {
    if (c.type && PRODUCTION_TYPES.has(c.type)) {
      const d = dayOfCap(c)
      if (d && (!firstProd || d < firstProd)) firstProd = d
    }
  }

  const firstFeed = captures
    .filter(c => c.type === 'intake_feed' && c.created_at)
    .reduce((m, c) => Math.min(m, new Date(c.created_at!).getTime()), Infinity)

  const build = (from: string, to: string, cycleDays: number, basis: CycleUnitCost['basis']): CycleUnitCost => {
    let fedKg = 0, material = 0, canPackOut = 0, canDispatched = 0, cakeKg = 0, oilKg = 0
    const madeBy = new Map<string, number>()       // finished product → units packed/made in the cycle
    const dispatchedBy = new Map<string, number>() // finished product → units dispatched in the cycle (fallback when nothing is packed)
    for (const c of captures) {
      const d = dayOfCap(c)
      if (!d || d < from || d > to) continue
      const q = num(c.quantity)
      if (q <= 0) continue
      const legacyFeed = c.type === 'intake' && !!c.created_at && new Date(c.created_at).getTime() >= firstFeed
      if ((c.type === 'intake_feed' || legacyFeed) && isRaw(c)) { fedKg += q; material += q * priceOf(c) }
      if (isUnit(c)) {
        const pk = name(c).toLowerCase()
        if (c.type === 'packaging' || c.type === 'output') { canPackOut += q * weightOf(name(c), true); madeBy.set(pk, (madeBy.get(pk) || 0) + q) }
        else if (c.type === 'dispatch') { canDispatched += q * weightOf(name(c)); dispatchedBy.set(pk, (dispatchedBy.get(pk) || 0) + q) }
      }
      if ((c.type === 'wastage' || c.type === 'output') && isBy(c)) cakeKg += q
      if (c.type === 'output' && P.kind === 'oil' && P.product && P.product.test(name(c)) && !isBy(c) && !isPackagedName(P, name(c))) oilKg += q
    }
    // An oil factory's cost per can is what the OIL PRESSED cost: the material fed made that oil, so the cost is
    // spread over oil kg ÷ kg per can (a 20L can = 18.35 kg). Counting packed cans instead breaks as soon as packing
    // and pressing are logged at different times or in different amounts — then the same material is shared over
    // cans it never made. Only when no oil output was logged do packed (then dispatched) cans stand in.
    const kgPerCan = P.kind === 'oil' && P.defaultUnitLitres ? oilKgPerUnit(P.defaultUnitLitres) : 0
    const oilEq = kgPerCan > 0 && oilKg > 0 ? oilKg / kgPerCan : 0
    const units = oilEq > 0 ? Math.round(oilEq * 10) / 10 : (canPackOut > 0 ? Math.round(canPackOut * 1000) / 1000 : Math.round(canDispatched * 1000) / 1000)
    const start = firstProd && firstProd > from ? firstProd : from
    const charged = units > 0 || fedKg > 0 ? Math.max(1, dayDiff(start, to) + 1) : 0
    // Per category: months with real tagged spend use it (pro-rated to the charged days in that month);
    // every other month uses the factory's saved per-day estimate.
    // `perDay` may be one flat rate or a function of the day (when the factory's rates changed over time).
    const blend = (perDay: number | ((day: string) => number), actual?: Record<string, number>): { total: number; source: 'estimate' | 'actual' | 'mixed' } => {
      if (charged === 0) return { total: 0, source: 'estimate' }
      const perMonth = new Map<string, number>()
      const estimateByMonth = new Map<string, number>() // sum of the per-day estimate over that month's charged days
      for (let i = 0; i < charged; i++) {
        const day = shiftDay(to, -i)
        const ym = day.slice(0, 7)
        perMonth.set(ym, (perMonth.get(ym) || 0) + 1)
        estimateByMonth.set(ym, (estimateByMonth.get(ym) || 0) + (typeof perDay === 'function' ? perDay(day) : perDay))
      }
      let total = 0, withActual = 0
      for (const [ym, days] of perMonth) {
        const a = actual?.[ym] || 0
        if (a > 0) { total += a * (days / daysInMonthOf(ym)); withActual++ } else total += estimateByMonth.get(ym) || 0
      }
      return { total, source: withActual === 0 ? 'estimate' : withActual === perMonth.size ? 'actual' : 'mixed' }
    }
    // The rates in force on a given day: the latest dated change on or before it (the earliest known row for
    // days before the first change). No history = today's saved rates for every day, as before.
    const hist = (settings.history || []).slice().sort((a, b) => a.from.localeCompare(b.from))
    const rateOn = (pick: (r: CostRateRow) => number, fallback: number) => (day: string): number => {
      if (hist.length === 0) return fallback
      let row = hist[0]
      for (const r of hist) { if (r.from <= day) row = r; else break }
      return pick(row)
    }
    const lB = blend(rateOn(r => r.staffPerDay, settings.staffPerDay), actuals?.labour)
    const eB = blend(rateOn(r => r.electricityPerDay, settings.electricityPerDay), actuals?.electricity)
    const oB = blend(rateOn(r => r.overhead / 26, settings.overhead / 26), actuals?.overhead)
    const labour = lB.total
    const electricity = eB.total
    const overhead = oB.total
    const cakeCredit = Math.min(material, cakeKg * cakePrice)
    const pool = Math.max(0, material - cakeCredit) + labour + electricity + overhead
    const poolBeforeCake = material + labour + electricity + overhead
    const missing: string[] = []
    if (!(overallPrice > 0) && !Object.values(rawPrices).some(v => v > 0)) missing.push('raw_material_price')
    if (!(units > 0)) missing.push('finished_goods_output')
    if (!settings.configured && !(lB.source === 'actual' && eB.source === 'actual')) missing.push('labour_electricity_rates')
    // Joint-cost split by sales value, only when it can be done honestly (2+ finished products, all priced).
    let perProduct: Record<string, number> | undefined
    const produced = canPackOut > 0 ? madeBy : dispatchedBy
    if (oilEq <= 0 && units > 0 && produced.size >= 2) {
      let weightSum = 0
      let allPriced = true
      for (const [pk, qty] of produced) {
        const price = priceByProduct.get(pk)
        if (!(price && price > 0)) { allPriced = false; break }
        weightSum += qty * price
      }
      if (allPriced && weightSum > 0) {
        perProduct = {}
        for (const [pk] of produced) perProduct[pk] = Math.round((poolBeforeCake * (priceByProduct.get(pk) as number)) / weightSum)
      }
    }
    // Cost of each pack format: per-kg/L cost × what is in it + its materials.
    let formatPart: Pick<CycleUnitCost, 'formatCosts' | 'costBasis' | 'costPerBase' | 'costPerBaseBeforeCake'> = {}
    if (units > 0 && refBase > 0 && liveFormats.length > 0) {
      const perBase = pool / units / refBase
      const perBaseBefore = poolBeforeCake / units / refBase
      const lines: FormatCostLine[] = []
      for (const f of liveFormats.filter(x => x.active || x.is_default).sort((a, b) => a.sort_order - b.sort_order)) {
        const a = formatUnitCost(f, fById, perBase, costBasis)
        const b = formatUnitCost(f, fById, perBaseBefore, costBasis)
        if (!a || !b) continue
        lines.push({
          key: f.key, name: f.name, size: f.content_qty != null && f.content_unit ? sizeLabel(f.content_qty, f.content_unit) : null, isDefault: f.is_default,
          unitCost: Math.round(a.total * 100) / 100, unitCostBeforeCake: Math.round(b.total * 100) / 100, content: Math.round(a.content * 100) / 100, materials: a.materials,
        })
      }
      if (lines.length > 0) formatPart = { formatCosts: lines, costBasis, costPerBase: Math.round(perBase * 10000) / 10000, costPerBaseBeforeCake: Math.round(perBaseBefore * 10000) / 10000 }
    }
    return {
      factoryType: type, from, to, cycleDays, chargedDays: charged, basis,
      rawKgFed: Math.round(fedKg * 100) / 100, rawCostPerKg: Math.round((fedKg > 0 ? material / fedKg : overallPrice) * 100) / 100,
      material: Math.round(material), cakeKg: Math.round(cakeKg * 100) / 100, cakePricePerKg: Math.round(cakePrice * 100) / 100,
      cakeCredit: Math.round(cakeCredit), labour: Math.round(labour), electricity: Math.round(electricity), overhead: Math.round(overhead),
      pool: Math.round(pool), unitsProduced: units, unitCost: units > 0 ? Math.round(pool / units) : 0,
      unitCostBeforeCake: units > 0 ? Math.round(poolBeforeCake / units) : 0,
      ...(perProduct ? { perProduct } : {}),
      sources: { labour: lB.source, electricity: eB.source, overhead: oB.source },
      rawPrices,
      wasteCostPerKg: Math.round(cakePrice * 100) / 100,
      ...formatPart,
      complete: missing.length === 0, missing,
    }
  }

  const w = cycleWindow(cycle, now, tz)
  const inCycle = build(w.from, w.to, w.days, 'cycle')
  if (inCycle.unitsProduced > 0 || !firstProd) return inCycle
  // Nothing was finished in this cycle (a quiet month): value stock on the whole history instead of showing 0.
  const today = dayOfInZone(now, tz)
  const all = build(firstProd, today, dayDiff(firstProd, today) + 1, 'all_time')
  return all.unitsProduced > 0 ? all : inCycle
}

/** What a stocked product is to this factory: raw material, finished unit, by-product, bulk intermediate (pressed oil before packing) or other. */
export type StockRole = 'raw' | 'finished' | 'byproduct' | 'bulk' | 'other'
export function stockRoleOf(factoryType: string | null | undefined, productName: string | null | undefined, formats: PackFormatRow[] = []): StockRole {
  const P = getCostingProfile(factoryType)
  const n = productName || ''
  if (isByproductName(P, n)) return 'byproduct'
  // A pack format the factory defined (a carton called whatever it likes) is a finished good.
  if (formats.length > 0 && matchPackName(formats, n)) return 'finished'
  if (P.kind !== 'count' && isPackagedName(P, n)) return 'finished'
  if (P.kind === 'count') return 'finished'
  if (isRawIntakeName(P, n)) return 'raw'
  if (P.product && P.product.test(n)) return 'bulk'
  return 'other'
}

// ── Server side: load a factory's captures, saved rates and cycle, and cost it ─────────────

async function fetchAllCaptures(service: any, ownerId: string, locationId: string | null, factoryType: string | null): Promise<UnitCostCapture[]> {
  const out: UnitCostCapture[] = []
  for (let from = 0; from < 50_000; from += 1000) {
    let q = service.from('pos_factory_captures')
      .select('type, product_name, quantity, batch_ref, param_label, param_value, dispatch_price, created_at')
      .eq('owner_id', ownerId).eq('status', 'approved')
    if (locationId) q = q.eq('location_id', locationId)
    const { data, error } = await q.order('created_at', { ascending: true }).range(from, from + 999)
    if (error || !data) break
    out.push(...(data as UnitCostCapture[]))
    if (data.length < 1000) break
  }
  // One unit for every quantity (g/tonnes/oil litres → kg; piece counts left out) so costs and yields compare like with like.
  return normalizeCaptureUnits(out, factoryType).captures
}

/**
 * A factory's current pack formats. Before its list has been written (nobody has opened Pack sizes yet) the starting
 * list for its type stands in, so costs per size are available from day one. Never throws: no table / no rows =
 * the starting list; the caller treats [] as "every pack is one default unit".
 */
export async function loadPackFormats(service: any, locationId: string | null, factoryType: string | null): Promise<PackFormatRow[]> {
  if (locationId) {
    try {
      const { data, error } = await service.from('pos_factory_pack_formats')
        .select('id, location_id, key, version, name, content_qty, content_unit, contains_format_id, contains_qty, materials, sale_price, aliases, is_default, active, sort_order, superseded_at')
        .eq('location_id', locationId).is('superseded_at', null).order('sort_order')
      if (!error && data && data.length > 0) return data as PackFormatRow[]
    } catch { /* fall through to the starting list */ }
  }
  return seedFormatsFor(factoryType).map((s, i): PackFormatRow => ({
    id: 'seed-' + s.key, key: s.key, version: 1, name: s.name, content_qty: s.content_qty, content_unit: s.content_unit,
    contains_format_id: null, contains_qty: null, materials: [], sale_price: null, aliases: s.aliases, is_default: s.is_default, active: s.active, sort_order: i,
  }))
}

async function ownerCountry(service: any, ownerId: string): Promise<{ country: string | null; profileType: string | null; currency: string | null }> {
  const { data } = await service.from('profiles').select('country_code, currency, factory_type').eq('id', ownerId).maybeSingle()
  const currency = (data as any)?.currency || null
  return { country: (data as any)?.country_code || (currency === 'KES' ? 'KE' : null), profileType: (data as any)?.factory_type || null, currency }
}

/**
 * Unit cost for one factory (locationId) or, with no location, for the owner's factories combined
 * (a single factory = that factory; several = total pool ÷ total units). null if there is nothing to cost.
 */
export async function loadCycleUnitCost(service: any, ownerId: string, locationId: string | null, now: number = Date.now()): Promise<CycleUnitCost | null> {
  try {
    const { country, profileType, currency } = await ownerCountry(service, ownerId)
    let factories: { id: string | null; type: string | null }[] = []
    if (locationId) {
      const { data } = await service.from('pos_locations').select('id, kind, factory_type').eq('id', locationId).eq('owner_id', ownerId).maybeSingle()
      if (data && data.kind === 'factory') factories = [{ id: data.id, type: data.factory_type || null }]
    } else {
      const { data } = await service.from('pos_locations').select('id, kind, factory_type').eq('owner_id', ownerId).eq('kind', 'factory')
      factories = ((data || []) as any[]).map(l => ({ id: l.id as string, type: (l.factory_type as string) || null }))
    }
    if (factories.length === 0) factories = [{ id: null, type: null }] // legacy account with no factory branch rows
    const results: CycleUnitCost[] = []
    for (const f of factories) {
      const type = f.type && f.type !== 'other' ? f.type : (profileType && profileType !== 'other' ? profileType : null)
      const caps = await fetchAllCaptures(service, ownerId, f.id, type)
      if (caps.length === 0) continue
      let cq = service.from('pos_stock_adjustments').select('product_name, counted_qty, created_at').eq('owner_id', ownerId).eq('reason', FACTORY_COUNT_REASON)
      if (f.id) cq = cq.eq('location_id', f.id)
      const { data: countRows } = await cq
      let settings: UnitCostSettings = factoryCostDefaultsFor(country, type)
      let basis: unknown = null
      if (f.id) {
        const { data: row } = await service.from('pos_factory_cost_settings').select('staff_per_day, electricity_per_day, overhead, electricity_basis').eq('location_id', f.id).maybeSingle()
        if (row) {
          settings = { configured: true, staffPerDay: num(row.staff_per_day), electricityPerDay: num(row.electricity_per_day), overhead: num(row.overhead) }
          basis = row.electricity_basis
          // Dated rate changes (table exists once migration 20261024000003 is applied; absent = no history).
          const { data: hrows, error: herr } = await service.from('pos_factory_cost_rate_history')
            .select('effective_from, staff_per_day, electricity_per_day, overhead').eq('location_id', f.id).order('effective_from', { ascending: true })
          if (!herr && hrows && hrows.length > 0) settings.history = hrows.map((h: any) => ({ from: String(h.effective_from), staffPerDay: num(h.staff_per_day), electricityPerDay: num(h.electricity_per_day), overhead: num(h.overhead) }))
        }
      }
      const formats = await loadPackFormats(service, f.id, type)
      results.push(computeCycleUnitCost(caps, settings, parseCycle(basis), type, now, undefined, factoryTimeZone(country), currency, (countRows || []) as StockCount[], formats))
    }
    if (results.length === 0) return null
    if (results.length === 1) return results[0]
    const sum = (k: 'material' | 'cakeCredit' | 'labour' | 'electricity' | 'overhead' | 'pool' | 'unitsProduced' | 'rawKgFed') => results.reduce((s, r) => s + r[k], 0)
    const units = sum('unitsProduced')
    const first = results[0]
    return {
      ...first, formatCosts: undefined, costBasis: undefined, costPerBase: undefined, costPerBaseBeforeCake: undefined, // per-size costs belong to one factory; they are not summed
      material: sum('material'), cakeCredit: sum('cakeCredit'), labour: sum('labour'), electricity: sum('electricity'),
      overhead: sum('overhead'), pool: sum('pool'), unitsProduced: units, rawKgFed: sum('rawKgFed'),
      unitCost: units > 0 ? Math.round(sum('pool') / units) : 0,
      unitCostBeforeCake: units > 0 ? Math.round((sum('pool') + sum('cakeCredit')) / units) : 0,
      complete: results.every(r => r.complete), missing: Array.from(new Set(results.flatMap(r => r.missing))),
    }
  } catch (e) {
    console.error('loadCycleUnitCost failed:', e)
    return null
  }
}
