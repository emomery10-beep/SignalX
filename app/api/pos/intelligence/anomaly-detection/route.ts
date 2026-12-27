import { NextRequest, NextResponse } from 'next/server'
import { createServiceClient } from '@/lib/supabase/server'
import { resolvePosOwner } from '@/lib/pos-auth'
import { logUsage } from '@/lib/log-usage'
import { getDailyCache, setDailyCache } from '@/lib/ai-daily-cache'
import { loadCycleUnitCost, loadPackFormats, packUnitCost } from '@/lib/factory-unit-cost'
import { PACKAGED_NAME, getCostingProfile, isByproductName, isRawIntakeName } from '@/lib/factory-costing-profiles'
import { canonProductKey, computeGenericStock, foldPackCaptures } from '@/lib/factory-stock'

const GROQ_URL   = 'https://api.groq.com/openai/v1/chat/completions'
const GROQ_MODEL = 'llama-3.3-70b-versatile'
const ROUTE_KEY  = 'pos/anomaly-detection'

/**
 * POST /api/pos/intelligence/anomaly-detection
 *
 * Uses Claude AI to detect anomalies in POS data:
 * - Unusual sales patterns
 * - Cash discrepancies
 * - Inventory shrinkage
 * - Tax calculation errors
 * - Fraud indicators
 *
 * Body:
 *   analysis_type: 'sales' | 'cash' | 'inventory' | 'tax' | 'factory' | 'all'
 *   period_days?: number (default: 30)
 */
export async function POST(req: NextRequest) {
  const ownerId = await resolvePosOwner(req)
  if (!ownerId) return NextResponse.json({ error: 'Unauthorised' }, { status: 401 })

  const isRefresh = new URL(req.url).searchParams.get('refresh') === 'true'
  if (!isRefresh) {
    const cached = await getDailyCache(ownerId, ROUTE_KEY)
    if (cached) return NextResponse.json(cached)
  }

  const service = createServiceClient()
  const body = await req.json() as any

  const analysisType = body.analysis_type || 'all'
  const periodDays = body.period_days || 30

  const startDate = new Date()
  startDate.setDate(startDate.getDate() - periodDays)

  try {
    // Gather data for analysis
    const analysisData: Record<string, any> = {}

    if (analysisType === 'sales' || analysisType === 'all') {
      analysisData.sales = await getSalesData(service, ownerId, startDate)
    }

    if (analysisType === 'cash' || analysisType === 'all') {
      analysisData.cash = await getCashData(service, ownerId, startDate)
    }

    if (analysisType === 'inventory' || analysisType === 'all') {
      analysisData.inventory = await getInventoryData(service, ownerId, startDate)
    }

    if (analysisType === 'tax' || analysisType === 'all') {
      analysisData.tax = await getTaxData(service, ownerId, startDate)
    }

    if (analysisType === 'factory' || analysisType === 'all') {
      analysisData.factory = await getFactoryData(service, ownerId, startDate)
    }

    if (analysisType === 'logistics' || analysisType === 'all') {
      analysisData.logistics = await getLogisticsData(service, ownerId, startDate)
    }

    // Use Claude to analyze the data
    const prompt = buildAnalysisPrompt(analysisData, periodDays)

    const groqRes = await fetch(GROQ_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.GROQ_API_KEY}` },
      body: JSON.stringify({ model: GROQ_MODEL, max_tokens: 1024, messages: [{ role: 'user', content: prompt }] }),
    })
    const groqData = await groqRes.json()
    logUsage({ route: 'pos/intelligence/anomaly-detection', model: GROQ_MODEL, usage: { input_tokens: groqData.usage?.prompt_tokens || 0, output_tokens: groqData.usage?.completion_tokens || 0 }, userId: ownerId })

    // Extract analysis from response
    const analysis = groqData.choices?.[0]?.message?.content || ''

    // Parse anomalies from response
    const anomalies = parseAnomalies(analysis)

    // Store analysis results
    await service.from('pos_intelligence_logs').insert({
      owner_id: ownerId,
      analysis_type: analysisType,
      analysis_date: new Date().toISOString(),
      period_days: periodDays,
      analysis_data_json: analysisData,
      findings_json: anomalies,
      raw_analysis: analysis,
    })

    const result = {
      analysis_date: new Date().toISOString(),
      period_analyzed: `${periodDays} days`,
      analysis_type: analysisType,
      anomalies: anomalies,
      raw_analysis: analysis,
      recommendations: generateRecommendations(anomalies),
    }
    setDailyCache(ownerId, ROUTE_KEY, result)
    return NextResponse.json(result)
  } catch (error: any) {
    console.error('AI analysis error:', error)
    return NextResponse.json({ error: error.message || 'Analysis failed' }, { status: 500 })
  }
}

async function getSalesData(service: any, ownerId: string, startDate: Date) {
  const { data: transactions } = await service
    .from('pos_transactions')
    .select('created_at, total_amount, payment_method, payment_status')
    .eq('owner_id', ownerId)
    .gte('created_at', startDate.toISOString())

  if (!transactions) return null

  // Calculate daily averages
  const byDay: Record<string, { count: number; total: number }> = {}

  for (const tx of transactions) {
    const day = tx.created_at?.split('T')[0]
    if (!byDay[day]) byDay[day] = { count: 0, total: 0 }
    byDay[day].count++
    byDay[day].total += tx.total_amount || 0
  }

  const dailyAvg = Object.values(byDay).reduce((sum, d) => sum + d.total, 0) / Object.keys(byDay).length

  return {
    total_transactions: transactions.length,
    daily_average_revenue: dailyAvg,
    days_analyzed: Object.keys(byDay).length,
    by_day: byDay,
    payment_methods: transactions.reduce(
      (acc: Record<string, number>, tx: any) => {
        const method = tx.payment_method || 'unknown'
        acc[method] = (acc[method] || 0) + 1
        return acc
      },
      {} as Record<string, number>
    ),
  }
}

async function getCashData(service: any, ownerId: string, startDate: Date) {
  const { data: shifts } = await service
    .from('pos_shifts')
    .select('opening_balance, closing_balance, expected_balance, variance_amount, variance_reason')
    .eq('owner_id', ownerId)
    .gte('opened_at', startDate.toISOString())
    .not('closed_at', 'is', null)

  if (!shifts) return null

  const variances = shifts.map((s: any) => ({
    variance: s.variance_amount || 0,
    reason: s.variance_reason,
  }))

  const avgVariance = variances.reduce((sum: number, v: any) => sum + Math.abs(v.variance), 0) / variances.length

  return {
    total_shifts: shifts.length,
    average_variance: avgVariance,
    shifts_with_variance: variances.filter((v: any) => v.variance !== 0).length,
    largest_variance: Math.max(...variances.map((v: any) => Math.abs(v.variance))),
    variance_reasons: variances.map((v: any) => v.reason).filter(Boolean),
  }
}

async function getInventoryData(service: any, ownerId: string, startDate: Date) {
  const { data: items } = await service
    .from('pos_items')
    .select('id, name, qty, cost_price, unit_price')
    .eq('owner_id', ownerId)

  if (!items) return null

  // Calculate inventory value
  const totalValue = items.reduce((sum: number, item: any) => sum + ((item.cost_price || 0) * (item.qty || 0)), 0)
  const lowStockItems = items.filter((item: any) => (item.qty || 0) < 5)

  return {
    total_items: items.length,
    low_stock_items: lowStockItems.length,
    total_inventory_value: totalValue,
    items_below_threshold: lowStockItems.map((item: any) => ({ name: item.name, qty: item.qty })),
  }
}

async function getTaxData(service: any, ownerId: string, startDate: Date) {
  const { data: transactions } = await service
    .from('pos_transactions')
    .select('total_amount, total_tax, tax_rate')
    .eq('owner_id', ownerId)
    .gte('created_at', startDate.toISOString())

  if (!transactions) return null

  const totalRevenue = transactions.reduce((sum: number, t: any) => sum + (t.total_amount || 0), 0)
  const totalTax = transactions.reduce((sum: number, t: any) => sum + (t.total_tax || 0), 0)

  return {
    total_revenue: totalRevenue,
    total_tax_collected: totalTax,
    effective_tax_rate: totalRevenue > 0 ? ((totalTax / totalRevenue) * 100).toFixed(2) : 0,
    transactions_analyzed: transactions.length,
  }
}

async function getFactoryData(service: any, ownerId: string, startDate: Date) {
  const { data: captures } = await service
    .from('pos_factory_captures')
    .select('type, status, quantity, created_at, approved_at, batch_ref, product_name, dispatch_price, param_label, param_value, location_id, rejection_reason')
    .eq('owner_id', ownerId)
    .gte('created_at', startDate.toISOString())

  if (!captures || captures.length === 0) return null

  const byType: Record<string, { count: number; totalQty: number }> = {}
  let pending = 0, approved = 0, rejected = 0

  for (const c of captures) {
    const t = c.type || 'unknown'
    if (!byType[t]) byType[t] = { count: 0, totalQty: 0 }
    byType[t].count++
    byType[t].totalQty += c.quantity || 0
    if (c.status === 'pending') pending++
    else if (c.status === 'approved') approved++
    else if (c.status === 'rejected') rejected++
  }

  const total = captures.length

  // Efficiency maths uses APPROVED captures only (a pending or rejected capture is not stock) and compares
  // quantities, not row counts. Raw material fed to production is 'intake_feed' (older accounts logged 'intake');
  // 'intake_arrival' is delivery, not consumption.
  const approvedCaps = foldPackCaptures(captures.filter((c: any) => c.status === 'approved') as any[]) as any[]
  // What the factory makes decides what is raw material, by-product and a finished pack.
  const { data: locRows } = await service.from('pos_locations').select('factory_type').eq('owner_id', ownerId).eq('kind', 'factory')
  const { data: profRow } = await service.from('profiles').select('factory_type').eq('id', ownerId).maybeSingle()
  const typeCounts = new Map<string, number>()
  for (const l of (locRows || []) as any[]) if (l.factory_type && l.factory_type !== 'other') typeCounts.set(l.factory_type, (typeCounts.get(l.factory_type) || 0) + 1)
  const fType = [...typeCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || (profRow as any)?.factory_type || null
  const prof = getCostingProfile(fType)
  const isBy = (c: any) => isByproductName(prof, c.product_name) || /cake|husk|shell|waste|fib(re|er)/i.test(c.product_name || '')
  const sumQ = (list: any[]) => list.reduce((s: number, c: any) => s + (Number(c.quantity) || 0), 0)
  // Raw material fed to production: raw products only ('intake_feed'; older accounts logged 'intake'). Cake fed back
  // to the press is not new raw material.
  const fedCaps = approvedCaps.filter((c: any) => (c.type === 'intake_feed' || c.type === 'intake') && isRawIntakeName(prof, c.product_name) && !isBy(c))
  const fedQty = sumQ(fedCaps)
  // Real loss = wastage of material/product. Wastage of a by-product (cake, husk, shell) is the by-product being
  // made — a saleable recovery, not waste — and is reported separately.
  const lossQty = sumQ(approvedCaps.filter((c: any) => c.type === 'wastage' && !isBy(c)))
  const byproductQty = sumQ(approvedCaps.filter((c: any) => c.type === 'wastage' && isBy(c)))
  const wastageQty = lossQty
  // Extraction yield: oil pressed ÷ the raw material fed in most (copra, not the nuts dried into it — same mass twice).
  const fedByKey = new Map<string, number>()
  for (const c of fedCaps) fedByKey.set(canonProductKey(c.product_name), (fedByKey.get(canonProductKey(c.product_name)) || 0) + (Number(c.quantity) || 0))
  const mainFed = [...fedByKey.entries()].sort((a, b) => b[1] - a[1])[0]
  const oilOutQty = sumQ(approvedCaps.filter((c: any) => c.type === 'output' && prof.product && prof.product.test(c.product_name || '') && !PACKAGED_NAME.test(c.product_name || '') && !isBy(c)))
  const outputQty = oilOutQty
  // Voided-after-approval are counted apart from review rejections.
  const voidedCaps = captures.filter((c: any) => c.status === 'rejected' && /^voided after approval/i.test(c.rejection_reason || ''))
  const rejectedAtReview = rejected - voidedCaps.length
  // Data gaps that make every other number less trustworthy.
  const ledger = computeGenericStock(captures.filter((c: any) => c.status === 'approved') as any[])
  const ledgerGaps = ledger.filter(r => r.shortfall > 0).map(r => `${r.name}: ${r.shortfall} more went out than was logged in`)
  const unpricedDeliveries = approvedCaps.filter((c: any) => c.type === 'intake_arrival' && !(c.param_label === 'intake_price_per_kg' && Number(c.param_value) > 0)).length
  const looseDispatches = prof.kind === 'oil' ? approvedCaps.filter((c: any) => c.type === 'dispatch' && !PACKAGED_NAME.test(c.product_name || '') && !isBy(c)) : []

  // Average approval lag (hours)
  const approvedWithTimes = captures.filter((c: any) => c.approved_at && c.created_at)
  const avgApprovalLagHrs = approvedWithTimes.length > 0
    ? (approvedWithTimes.reduce((sum: number, c: any) => {
        return sum + (new Date(c.approved_at).getTime() - new Date(c.created_at).getTime()) / 3_600_000
      }, 0) / approvedWithTimes.length).toFixed(1)
    : null

  // Things that are anomalies by definition, worked out here rather than left for the model to guess at:
  // dispatches sold for less than they cost to make, approvals that overrode the stock check, and approvals
  // taken back (voided) after the fact.
  let belowCost = { count: 0, shortfall: 0, examples: [] as string[] }
  try {
    // Each factory is costed on its own (its own cost per kg and pack sizes): a 500 ml bottle sold at 250 is
    // not "below the cost of a 20 L can".
    const { data: locs } = await service.from('pos_locations').select('id, factory_type').eq('owner_id', ownerId).eq('kind', 'factory')
    const scopes: { id: string | null; type: string | null }[] = (locs || []).length > 0 ? (locs as any[]).map(l => ({ id: l.id as string, type: (l.factory_type as string) || null })) : [{ id: null, type: null }]
    const { data: sold } = await service.from('pos_factory_captures')
      .select('product_name, quantity, dispatch_price, location_id')
      .eq('owner_id', ownerId).eq('status', 'approved').eq('type', 'dispatch').gt('dispatch_price', 0)
      .gte('created_at', startDate.toISOString()).limit(2000)
    for (const sc of scopes) {
      const cost = await loadCycleUnitCost(service, ownerId, sc.id)
      if (!cost || !(cost.unitCostBeforeCake > 0)) continue
      const formats = await loadPackFormats(service, sc.id, cost.factoryType || sc.type)
      for (const d of ((sold || []) as any[]).filter(x => sc.id == null || x.location_id === sc.id)) {
        const key = String(d.product_name || '').trim().toLowerCase()
        const isPack = PACKAGED_NAME.test(key) && !/waste|cake|husk|shell/.test(key)
        const unit = cost.perProduct?.[key] != null ? cost.perProduct[key] : (isPack ? packUnitCost(cost, formats, d.product_name, true) : 0)
        if (unit > 0 && Number(d.dispatch_price) < unit) {
          belowCost.count++
          belowCost.shortfall += (unit - Number(d.dispatch_price)) * (Number(d.quantity) || 0)
          if (belowCost.examples.length < 3) belowCost.examples.push(`${d.product_name}: sold at ${d.dispatch_price}, costs ${Math.round(unit * 100) / 100}`)
        }
      }
    }
    belowCost.shortfall = Math.round(belowCost.shortfall)
  } catch (e) { console.error('anomaly below-cost check failed:', e) }
  const { data: auditRows } = await service.from('pos_audit_log')
    .select('event, metadata').eq('owner_id', ownerId).in('event', ['capture.approved', 'capture.voided'])
    .gte('created_at', startDate.toISOString()).limit(3000)
  const overStockOverrides = ((auditRows || []) as any[]).filter(r => r.event === 'capture.approved' && r.metadata?.over_stock_override).length
  const voidedApprovals = ((auditRows || []) as any[]).filter(r => r.event === 'capture.voided').length

  return {
    dispatches_sold_below_cost: belowCost,
    approvals_overriding_stock_check: overStockOverrides,
    approvals_voided_after_the_fact: voidedApprovals,
    total_captures: total,
    by_type: byType,
    status_breakdown: { pending, approved, rejected },
    // Real process loss as a share of raw material fed (approved, by quantity). By-product made is NOT loss.
    wastage_rate_pct: fedQty > 0 ? +((wastageQty / fedQty) * 100).toFixed(1) : null,
    by_product_recovered_kg: Math.round(byproductQty),
    rejection_rate_pct: (approved + rejected) > 0 ? +((rejectedAtReview / (approved + rejected)) * 100).toFixed(1) : 0,
    voided_after_approval_count: voidedCaps.length,
    // Oil pressed ÷ the main raw material fed (approved, kg).
    output_vs_intake_ratio: fedQty > 0 && outputQty > 0 && mainFed && mainFed[1] > 0 ? +(outputQty / mainFed[1]).toFixed(2) : null,
    main_raw_material: mainFed ? mainFed[0] : null,
    deliveries_approved_without_a_price: unpricedDeliveries,
    stock_ledger_gaps: ledgerGaps.slice(0, 5),
    dispatches_of_loose_material_not_jerrycans: looseDispatches.length ? { count: looseDispatches.length, examples: looseDispatches.slice(0, 3).map((c: any) => `${c.product_name}: ${c.quantity} @ ${c.dispatch_price ?? '—'}`) } : 0,
    avg_approval_lag_hours: avgApprovalLagHrs,
    pending_approvals: pending,
    unique_batches: new Set(captures.map((c: any) => c.batch_ref).filter(Boolean)).size,
    unique_products: new Set(captures.map((c: any) => c.product_name).filter(Boolean)).size,
  }
}

async function getLogisticsData(service: any, ownerId: string, startDate: Date) {
  const [{ data: parcels }, { data: trucks }] = await Promise.all([
    service
      .from('pos_parcels')
      .select('status, fee_charged, payment_status, created_at, delivered_at, dispatched_at, fail_reason, destination_city')
      .eq('owner_id', ownerId)
      .gte('created_at', startDate.toISOString()),
    service
      .from('pos_trucks')
      .select('plate_number, status, make_model')
      .eq('owner_id', ownerId),
  ])

  if (!parcels || parcels.length === 0) return null

  const byStatus: Record<string, number> = {}
  let totalRevenue = 0, unpaidRevenue = 0, failedCount = 0, deliveredCount = 0

  for (const p of parcels) {
    byStatus[p.status] = (byStatus[p.status] || 0) + 1
    totalRevenue += p.fee_charged || 0
    if (p.payment_status === 'unpaid') unpaidRevenue += p.fee_charged || 0
    if (p.status === 'failed_delivery') failedCount++
    if (p.status === 'delivered' || p.status === 'collected') deliveredCount++
  }

  const completedTotal = deliveredCount + failedCount
  const failRate = completedTotal > 0 ? +((failedCount / completedTotal) * 100).toFixed(1) : 0

  // Average delivery time (dispatched → delivered)
  const deliveredWithTimes = parcels.filter((p: any) => p.delivered_at && p.dispatched_at)
  const avgDeliveryHrs = deliveredWithTimes.length > 0
    ? +(deliveredWithTimes.reduce((sum: number, p: any) => sum + (new Date(p.delivered_at).getTime() - new Date(p.dispatched_at).getTime()) / 3_600_000, 0) / deliveredWithTimes.length).toFixed(1)
    : null

  // Parcels stuck > 48h
  const now = Date.now()
  const stuckCount = parcels.filter((p: any) => ['received', 'at_branch'].includes(p.status) && (now - new Date(p.created_at).getTime()) > 48 * 3600000).length

  // By destination city
  const byCity: Record<string, number> = {}
  for (const p of parcels) {
    const city = p.destination_city || 'Unknown'
    byCity[city] = (byCity[city] || 0) + 1
  }

  // Fail reasons
  const failReasons: Record<string, number> = {}
  for (const p of parcels.filter((p: any) => p.fail_reason)) {
    failReasons[p.fail_reason] = (failReasons[p.fail_reason] || 0) + 1
  }

  return {
    total_parcels: parcels.length,
    status_breakdown: byStatus,
    total_revenue: totalRevenue,
    unpaid_revenue: unpaidRevenue,
    unpaid_rate_pct: totalRevenue > 0 ? +((unpaidRevenue / totalRevenue) * 100).toFixed(1) : 0,
    delivery_fail_rate_pct: failRate,
    fail_reasons: failReasons,
    avg_delivery_hours: avgDeliveryHrs,
    parcels_stuck_over_48h: stuckCount,
    by_destination: byCity,
    fleet: {
      total_trucks: trucks?.length || 0,
      available: trucks?.filter((t: any) => t.status === 'available').length || 0,
      in_transit: trucks?.filter((t: any) => t.status === 'in_transit').length || 0,
      maintenance: trucks?.filter((t: any) => t.status === 'maintenance').length || 0,
    },
  }
}

function buildAnalysisPrompt(data: Record<string, any>, periodDays: number): string {
  const focusAreas = [
    '1. Sales trends (normal vs unusual patterns)',
    '2. Cash discrepancies and possible causes',
    '3. Inventory health and shrinkage',
    '4. Tax calculation accuracy',
    '5. Potential fraud indicators',
  ]
  if (data.factory) {
    focusAreas.push(
      '6. Factory production efficiency (output vs intake ratio)',
      '7. Wastage rate — is it rising above baseline?',
      '8. Approval bottlenecks (pending captures, slow approval lag)',
      '9. Rejection spikes — potential quality control issues',
      '10. Batch-level anomalies in production flow',
      '11. Dispatches sold below their cost to make (dispatches_sold_below_cost) — name the product and the loss',
      '13. Stock ledger gaps, deliveries with no price, and dispatches of loose material instead of jerrycans — these make cost and stock figures unreliable; name them',
      '12. Approvals that overrode the stock check, or were voided after approval — repeated use can point to missing records or fraud',
    )
  }
  if (data.logistics) {
    const n = focusAreas.length + 1
    focusAreas.push(
      `${n}. Delivery failure rate — is it above 15%? What are the top reasons?`,
      `${n+1}. Parcel throughput anomalies — unusual spikes or drops in volume`,
      `${n+2}. Revenue at risk — unpaid parcels, stuck parcels over 48h`,
      `${n+3}. Fleet utilization — trucks in maintenance vs available`,
      `${n+4}. Delivery speed — average delivery time trends`,
      `${n+5}. Route/destination imbalances — any city disproportionately failing?`,
    )
  }

  return `Analyze this POS business data for anomalies and patterns. Focus on:
${focusAreas.join('\n')}

Period analyzed: Last ${periodDays} days

Data:
${JSON.stringify(data, null, 2)}

Provide:
- Top 3–5 anomalies (if any)
- Risk level (Low/Medium/High) for each
- Root cause hypothesis for each anomaly
- Recommended actions

Format as JSON with "anomalies" array containing {issue, risk_level, hypothesis, action}.`
}

function parseAnomalies(analysis: string): any[] {
  try {
    // Try to extract JSON from the response
    const jsonMatch = analysis.match(/\{[\s\S]*"anomalies"[\s\S]*\}/)
    if (jsonMatch) {
      return JSON.parse(jsonMatch[0]).anomalies
    }
  } catch (e) {
    console.error('Failed to parse anomalies:', e)
  }

  // Fallback: extract anomalies from text
  return [
    {
      issue: 'Unable to parse structured anomalies',
      risk_level: 'Low',
      hypothesis: 'Analysis completed but format unclear',
      action: 'Review raw analysis above',
    },
  ]
}

function generateRecommendations(anomalies: any[]): string[] {
  const recommendations: string[] = []

  for (const anomaly of anomalies) {
    if (anomaly.risk_level === 'High') {
      recommendations.push(`🔴 URGENT: ${anomaly.issue} - ${anomaly.action}`)
    } else if (anomaly.risk_level === 'Medium') {
      recommendations.push(`🟡 Review: ${anomaly.issue} - ${anomaly.action}`)
    }
  }

  return recommendations.length > 0
    ? recommendations
    : ['✅ No significant anomalies detected - business operating normally']
}
