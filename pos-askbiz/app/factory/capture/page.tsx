'use client'
import { useState, useEffect, useRef, useCallback, useMemo } from 'react'
import { useRouter } from 'next/navigation'
import { usePosAuth } from '@/lib/hooks/usePosAuth'
import { useLang } from '@/components/LanguageProvider'
import { compressImageToDataUrl } from '@/lib/pos-image-compress'
import { fetchInventory } from '@/lib/pos-inventory-fetch'
import { bulkUpsertResourceFromApi, isResourceCacheStale } from '@/lib/pos-resource-cache'
import { hasPermission } from '@/lib/pos-permissions'
import { allowedUnitsFor, defaultUnitFor } from '@/lib/factory-units'
import { allowedFactoryProducts, isSeedOnlyStep, resolveFactoryType } from '@/lib/factory-product-rules'
import { matchFormat, sizeLabel, type PackFormatRow } from '@/lib/factory-pack-formats'
import { getCostingProfile } from '@/lib/factory-costing-profiles'
import { enqueueOfflineWrite, replayOfflineQueue, generateClientTxId, OfflineQueueQuotaError } from '@/lib/pos-offline-queue'

// ── Design tokens ────────────────────────────────────────────────────────────
const AMBER  = '#f59e0b'
const GREEN  = '#22c55e'
const RED    = '#ef4444'
const BLUE   = '#3b82f6'
const PURPLE = '#8b5cf6'
// Same sky-blue used for the "packaging" defect category on the Quality
// screen (factory_quality) — one concept, one color, across every factory
// screen that surfaces it, rather than picking an unrelated 5th hue.
const TEAL   = '#0ea5e9'

type CaptureType = 'intake' | 'intake_arrival' | 'intake_feed' | 'output' | 'wastage' | 'dispatch' | 'packaging'
type Stage = 'viewfinder' | 'confirm_type' | 'details' | 'success'

// Output and wastage captures can additionally be marked "sold" — covers
// both true waste sold as a byproduct, and a genuine co-product (press-cake,
// bran/germ, whey — several factory-type templates explicitly warn these
// are NOT wastage) that the live UI has nowhere else clean to go but
// 'output'. Kept in sync with SALE_ANNOTATABLE_TYPES in the capture API route.
const SALE_ANNOTATABLE_TYPES: CaptureType[] = ['output', 'wastage']

// A generic, free-form process-parameter reading (e.g. dairy's pasteurize
// temp/time) — intake/intake_arrival/intake_feed/output only. Kept in sync with
// PARAM_ANNOTATABLE_TYPES in the capture API route.
const PARAM_ANNOTATABLE_TYPES: CaptureType[] = ['intake', 'intake_arrival', 'intake_feed', 'output']

// Fallback container sizes for quick-pick chips on the packaging type's details screen when the factory has no
// pack formats loaded (and for count-type factories, alongside theirs) — a starting point, not a closed set; the field next to
// them is always typeable for anything not listed (50kg sack, 1kg tin, etc).
const CONTAINER_SIZE_CHIPS = ['5L', '10L', '20L', '1kg', '25kg', '50kg']

function buildTypes(tc: (key: string) => string): { id: CaptureType; label: string; color: string; bg: string; hint: string }[] {
  return [
    { id: 'intake_arrival',   label: tc('factory_capture.type_intake_arrival_label'),   color: BLUE,   bg: 'rgba(59,130,246,.15)',  hint: tc('factory_capture.type_intake_arrival_hint') },
    { id: 'intake_feed',      label: tc('factory_capture.type_intake_feed_label'),      color: '#06b6d4', bg: 'rgba(6,182,212,.15)',  hint: tc('factory_capture.type_intake_feed_hint') },
    { id: 'output',    label: tc('factory_capture.type_output_label'),    color: GREEN,  bg: 'rgba(34,197,94,.15)',   hint: tc('factory_capture.type_output_hint') },
    { id: 'packaging', label: tc('factory_capture.type_packaging_label'), color: TEAL,   bg: 'rgba(14,165,233,.15)',  hint: tc('factory_capture.type_packaging_hint') },
    { id: 'wastage',   label: tc('factory_capture.type_wastage_label'),   color: RED,    bg: 'rgba(239,68,68,.15)',   hint: tc('factory_capture.type_wastage_hint') },
    { id: 'dispatch',  label: tc('factory_capture.type_dispatch_label'),  color: PURPLE, bg: 'rgba(139,92,246,.15)',  hint: tc('factory_capture.type_dispatch_hint') },
  ]
}

// 'blocks' added for concrete-block/brick factories (pos_factory_recipes'
// suggested concrete_blocks recipe counts output in blocks — the unit
// picker had no way to say so before).
const UNITS = ['kg', 'pcs', 'litres', 'boxes', 'tonnes', 'g', 'packs', 'pallets', 'bags', 'blocks']

const WASTAGE_REASON_KEYS = ['reason_damaged', 'reason_spoiled', 'reason_qc_reject', 'reason_machine_fault', 'reason_contamination', 'reason_overproduction', 'reason_other']

interface InventoryItem { id: string; name: string; unit: string | null }

interface OpenHold {
  label: string
  releasable_at: string | null
  is_open: boolean
  capture?: { product_name: string | null } | null
}

// Same loose match as lib/factory-holds.ts's server-side matchHoldRule and
// factory/waybill's client-side check — a free-text dispatch product name
// checked against a free-text captured product name, so it errs toward
// catching the match.
function findMatchedHold(productName: string, holds: OpenHold[]): OpenHold | null {
  const p = productName.toLowerCase().trim()
  if (!p) return null
  const open = holds.filter(h => h.is_open && h.capture?.product_name)
  // Exact match first — see lib/factory-holds.ts's matchHoldRule for why.
  const exact = open.find(h => h.capture!.product_name!.toLowerCase().trim() === p)
  if (exact) return exact
  return open.find(h => p.includes(h.capture!.product_name!.toLowerCase()) || h.capture!.product_name!.toLowerCase().includes(p)) || null
}

// ── SVG icons ─────────────────────────────────────────────────────────────────
function IconCamera({ size = 28, color = '#fff' }: { size?: number; color?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/>
      <circle cx="12" cy="13" r="4"/>
    </svg>
  )
}
function IconCheck({ size = 28, color = '#fff' }: { size?: number; color?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
      <polyline points="20 6 9 17 4 12"/>
    </svg>
  )
}
function IconArrowLeft({ size = 20, color = '#fff' }: { size?: number; color?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <polyline points="15 18 9 12 15 6"/>
    </svg>
  )
}
function IconRotateCcw({ size = 20, color = '#fff' }: { size?: number; color?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <polyline points="1 4 1 10 7 10"/>
      <path d="M3.51 15a9 9 0 1 0 .49-4.5"/>
    </svg>
  )
}

export default function FactoryCapturePage() {
  const router = useRouter()
  const { session, ready: authReady } = usePosAuth()
  const { tc } = useLang()
  const TYPES = buildTypes(tc)
  const WASTAGE_REASONS = WASTAGE_REASON_KEYS.map(k => tc('factory_capture.' + k))

  // Stage
  const [stage, setStage]       = useState<Stage>('viewfinder')
  const [captureType, setCaptureType] = useState<CaptureType | null>(null)

  // Camera
  const videoRef   = useRef<HTMLVideoElement>(null)
  const canvasRef  = useRef<HTMLCanvasElement>(null)
  const streamRef  = useRef<MediaStream | null>(null)
  const fileRef    = useRef<HTMLInputElement>(null)
  const [cameraOn, setCameraOn]       = useState(false)
  const [cameraErr, setCameraErr]     = useState('')
  const [photoUrl, setPhotoUrl]       = useState('')
  const [flashActive, setFlashActive] = useState(false)

  // Details form
  const [inventory, setInventory] = useState<InventoryItem[]>([])
  const [product, setProduct]     = useState('')
  const [quantity, setQuantity]   = useState('')
  const [unit, setUnit]           = useState('kg')
  // True once the person taps a unit themselves — from then on we never change it for them.
  const [unitTouched, setUnitTouched] = useState(false)
  const [notes, setNotes]         = useState('')
  const [selectedReason, setSelectedReason] = useState('')
  const [saving, setSaving]       = useState(false)
  const [saveError, setSaveError] = useState('')
  const [pendingSync, setPendingSync] = useState(false)

  // Sale annotation — output/wastage only (SALE_ANNOTATABLE_TYPES)
  const [markSold, setMarkSold]     = useState(false)
  const [salePrice, setSalePrice]   = useState('')
  const [buyerName, setBuyerName]   = useState('')

  // Dispatch WhatsApp — dispatch only. Price is deliberately NOT captured
  // here: the dispatcher must never see or set the dispatch price — the
  // approver enters it (with an auto-filled default) at approval time.
  // See app/factory/approvals/page.tsx and the PATCH handler below.
  const [dispatchWhatsApp, setDispatchWhatsApp] = useState('')
  // Who bought it (dispatch) / who supplied it (raw-material delivery), picked from names used before or typed new.
  const [partyName, setPartyName] = useState('')
  const [parties, setParties] = useState<{ id: string; name: string; phone: string | null }[]>([])
  const [showProductDropdown, setShowProductDropdown] = useState(false)
  const [filteredProducts, setFilteredProducts] = useState<string[]>([])

  // Feed cost tracking — intake_feed only
  const [feedCostPerKg, setFeedCostPerKg] = useState('')

  // Intake arrival price tracking — intake_arrival only
  const [intakePricePerKg, setIntakePricePerKg] = useState('')

  // Not-yet-releasable hold check for dispatch captures — warn and require
  // an explicit tap-through, same policy as factory/waybill.
  const [openHolds, setOpenHolds] = useState<OpenHold[]>([])
  const [pendingHoldWarning, setPendingHoldWarning] = useState<OpenHold | null>(null)

  // Process-parameter reading — intake/output only (PARAM_ANNOTATABLE_TYPES)
  const [recordParam, setRecordParam] = useState(false)
  const [paramLabel, setParamLabel] = useState('')
  const [paramValue, setParamValue] = useState('')
  const [paramUnit, setParamUnit] = useState('')

  // Production run tagging (intake/output) + intermediate flag (output) —
  // activates pos_factory_production_runs so co-outputs/an intake-then-
  // output pair can be grouped, and lets a mid-process sellable product
  // (parboiled paddy, dried parchment coffee) be marked as such.
  const [runRef, setRunRef] = useState('')
  const [locationFactoryType, setLocationFactoryType] = useState<string | null>(null)
  const [newLine, setNewLine] = useState('')
  const [addingLine, setAddingLine] = useState(false)
  const [lineError, setLineError] = useState('')
  const canAddProductLine = hasPermission(session?.role, 'inventory.manage') && !isSeedOnlyStep(locationFactoryType, captureType)
  // Oil and liquid factories weigh raw material and product (kg / litres), so piece counts can't be mixed into the totals.
  const unitChoices = allowedUnitsFor(locationFactoryType, captureType, product) || UNITS.slice(0, 5)
  // Finished packs (e.g. a 20L sesame jerrycan) start on pieces; raw material and bulk product start on kg.
  // Applies only until the person picks a unit themselves.
  useEffect(() => {
    if (unitTouched || !captureType || captureType === 'packaging') return
    setUnit(defaultUnitFor(locationFactoryType, captureType, product))
  }, [product, captureType, locationFactoryType, unitTouched])
  // This factory's pack formats (Operating Costs → Pack sizes). null until loaded / if unavailable = the old lists.
  const [packFormats, setPackFormats] = useState<{ active: PackFormatRow[]; off: PackFormatRow[] } | null>(null)
  const productOptions = allowedFactoryProducts(locationFactoryType, captureType, inventory.map(i => i.name), packFormats || undefined)
  // Packing quick-picks: the switched-on single packs' sizes. Oil / liquid factories get only their own sizes; count
  // factories keep the general chips too.
  const sizeChips = useMemo(() => {
    const fromFormats = Array.from(new Set((packFormats?.active || [])
      .filter(f => f.content_qty != null && f.content_unit && f.content_unit !== 'pcs' && !f.superseded_at)
      .map(f => sizeLabel(f.content_qty!, f.content_unit!))))
    const countFactory = getCostingProfile(locationFactoryType).kind === 'count'
    if (fromFormats.length === 0) return CONTAINER_SIZE_CHIPS
    return countFactory ? Array.from(new Set([...fromFormats, ...CONTAINER_SIZE_CHIPS])) : fromFormats
  }, [packFormats, locationFactoryType])
  // Choosing a pack by name fills in its container size (still editable). Only fills a blank or its own earlier fill.
  const [autoSize, setAutoSize] = useState('')
  useEffect(() => {
    if (captureType !== 'packaging' || !product || !packFormats) return
    const m = matchFormat(packFormats.active, product)
    if (!m || m.format.content_qty == null || !m.format.content_unit) return
    const size = sizeLabel(m.format.content_qty, m.format.content_unit)
    setUnit(u => (!u.trim() || u === autoSize) ? size : u)
    setAutoSize(size)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [product, captureType, packFormats])
  const [isIntermediate, setIsIntermediate] = useState(false)

  // Managers/owner only — floor staff pick from the list, never add to it.
  async function addProductLine() {
    const name = newLine.trim()
    if (!name || !session) return
    setAddingLine(true); setLineError('')
    try {
      const res = await fetch('/api/pos/factory/product-lines', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...session.headers },
        body: JSON.stringify({ name, unit }),
      })
      const d = await res.json()
      if (!res.ok) { setLineError(d?.error || 'Could not add'); return }
      setInventory(prev => prev.some(i => i.id === d.product.id) ? prev : [...prev, d.product])
      setProduct(d.product.name)
      setNewLine('')
    } catch { setLineError(tc('factory_capture.error_network')) }
    finally { setAddingLine(false) }
  }

  // ── Auth + inventory load ──────────────────────────────────────────────
  useEffect(() => {
    const kind = captureType === 'dispatch' ? 'customer' : captureType === 'intake_arrival' ? 'supplier' : null
    if (!kind || !session) { setParties([]); return }
    fetch(`/api/pos/factory/parties?kind=${kind}`, { headers: session.headers })
      .then(r => (r.ok ? r.json() : { parties: [] }))
      .then(d => setParties(d.parties || []))
      .catch(() => setParties([]))
  }, [captureType, session])

  useEffect(() => {
    if (!authReady || !session) return
    // Scope to the factory sector — without this the query returns the
    // owner's whole catalog (see app/api/pos/inventory/route.ts), which is
    // how retail products (coffee, rice, tea...) were showing up as raw
    // material choices here.
    fetchInventory({ ownerId: session.ownerId, staffId: session.staffId || '', sector: 'factory' })
      .then(d => setInventory((d.inventory || []).slice(0, 60)))
      .catch(() => {})
    fetch('/api/pos/config', { headers: session.headers })
      .then(r => r.json())
      .then(d => setLocationFactoryType(resolveFactoryType(d?.location_factory_type, d?.factory_type)))
      .catch(() => {})
    fetch('/api/pos/factory/pack-formats', { headers: session.headers })
      .then(r => (r.ok ? r.json() : null))
      .then(d => { if (d && Array.isArray(d.formats)) setPackFormats({ active: d.formats, off: Array.isArray(d.off) ? d.off : [] }) })
      .catch(() => {})
    fetch('/api/pos/factory/capture-holds?status=open', { headers: session.headers })
      .then(r => r.json())
      .then(d => setOpenHolds(d.holds || []))
      .catch(() => {})
    openCamera()

    // Background prefetch so recent captures are visible offline (throttled).
    isResourceCacheStale('factory_captures', session.ownerId, 6 * 60 * 60 * 1000).then(stale => {
      if (stale) bulkUpsertResourceFromApi('factory_captures', '/api/pos/factory/capture', session.ownerId, session.staffId || '', { listKey: 'captures' }).catch(() => {})
    }).catch(() => {})

    return () => stopCamera()
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authReady, session])

  // ── Offline queue replay ────────────────────────────────────────────────
  useEffect(() => {
    if (!session) return
    const replay = () => replayOfflineQueue(session.ownerId, session.staffId || '').catch(() => {})
    replay()
    window.addEventListener('online', replay)
    return () => window.removeEventListener('online', replay)
  }, [session])

  // Open camera as soon as ready
  useEffect(() => {
    if (authReady && session && stage === 'viewfinder') openCamera()
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authReady, session])

  // ── Camera ────────────────────────────────────────────────────────────────
  const openCamera = useCallback(async () => {
    setCameraErr('')
    // Stop any existing stream first
    if (streamRef.current) { streamRef.current.getTracks().forEach(t => t.stop()); streamRef.current = null }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment', width: { ideal: 1920 }, height: { ideal: 1080 } },
      })
      streamRef.current = stream
      if (videoRef.current) {
        videoRef.current.srcObject = stream
        videoRef.current.play().catch(() => {})
      }
      setCameraOn(true)
    } catch (err: any) {
      const denied = err?.name === 'NotAllowedError'
      setCameraErr(denied ? tc('factory_capture.camera_access_denied') : tc('factory_capture.camera_unavailable'))
      setCameraOn(false)
    }
  }, [tc])

  function stopCamera() {
    streamRef.current?.getTracks().forEach(t => t.stop())
    streamRef.current = null
    setCameraOn(false)
  }

  // Compressed (previously raw canvas JPEG at full camera resolution) —
  // uncompressed photos would blow through the offline outbox's IndexedDB
  // quota fast once queued.
  async function capture() {
    if (!canvasRef.current || !videoRef.current) return
    const v = videoRef.current
    const c = canvasRef.current
    c.width = v.videoWidth; c.height = v.videoHeight
    c.getContext('2d')?.drawImage(v, 0, 0)
    const url = await compressImageToDataUrl(c, { maxEdge: 1600, quality: 0.82 })
    setPhotoUrl(url)
    // Flash animation
    setFlashActive(true)
    setTimeout(() => setFlashActive(false), 180)
    stopCamera()
    setStage('confirm_type')
  }

  async function handleFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (!file) return
    try {
      setPhotoUrl(await compressImageToDataUrl(file, { maxEdge: 1600, quality: 0.82 }))
      stopCamera()
      setStage('confirm_type')
    } catch { /* leave photoUrl unset — user can retake */ }
    e.target.value = ''
  }

  function retake() {
    setPhotoUrl('')
    setCaptureType(null)
    setStage('viewfinder')
    openCamera()
  }

  function proceedToDetails(t: CaptureType) {
    setCaptureType(t)
    // Packaging's "unit" is a container size (20L, 1kg bag…), not one of
    // the generic weight/count units — leave it blank so the details screen
    // shows the typeable size field instead of defaulting to something
    // meaningless like "kg".
    setUnit(t === 'packaging' ? '' : 'kg')
    setUnitTouched(false)
    setMarkSold(false)
    setSalePrice('')
    setBuyerName('')
    setPartyName('')
    setPendingHoldWarning(null)
    setRecordParam(false)
    setParamLabel('')
    setParamValue('')
    setParamUnit('')
    setRunRef('')
    setIsIntermediate(false)
    setStage('details')
  }

  // ── Submit ────────────────────────────────────────────────────────────────
  async function submit() {
    if (!captureType || !photoUrl || !session) return
    const resolvedNotes = captureType === 'wastage' ? selectedReason || notes.trim() : notes.trim()
    if (!product.trim() || product === '__other__' || !productOptions.includes(product.trim())) { setSaveError(tc('factory_capture.error_select_product')); return }
    if (!quantity || isNaN(Number(quantity)) || Number(quantity) <= 0) { setSaveError(tc('factory_capture.error_valid_quantity')); return }
    if (captureType === 'wastage' && !resolvedNotes) { setSaveError(tc('factory_capture.error_wastage_reason')); return }
    if (captureType === 'dispatch' && !notes.trim()) { setSaveError(tc('factory_capture.error_destination')); return }
    if (captureType === 'packaging' && !unit.trim()) { setSaveError(tc('factory_capture.error_container_size')); return }
    if (markSold && salePrice && (isNaN(Number(salePrice)) || Number(salePrice) < 0)) { setSaveError(tc('factory_capture.error_valid_price')); return }
    if (recordParam && (!paramLabel.trim() || !paramValue || isNaN(Number(paramValue)))) { setSaveError(tc('factory_capture.error_param_incomplete')); return }
    if (captureType === 'dispatch') {
      const matched = findMatchedHold(product, openHolds)
      if (matched && !pendingHoldWarning) { setPendingHoldWarning(matched); return }
    }
    setSaving(true); setSaveError(''); setPendingSync(false); setPendingHoldWarning(null)
    const clientTxId = generateClientTxId('capture')
    const sellingThisType = SALE_ANNOTATABLE_TYPES.includes(captureType)
    const body = {
      type: captureType,
      image: photoUrl,
      product_name: product.trim(),
      quantity: Number(quantity),
      batch_ref: unit,
      notes: resolvedNotes || null,
      client_tx_id: clientTxId,
      ...(sellingThisType && markSold && salePrice ? { sale_price: Number(salePrice) } : {}),
      ...(sellingThisType && markSold && buyerName.trim() ? { buyer_name: buyerName.trim() } : {}),
      ...(PARAM_ANNOTATABLE_TYPES.includes(captureType) && recordParam && paramLabel.trim() && paramValue
        ? { param_label: paramLabel.trim(), param_value: Number(paramValue), param_unit: paramUnit.trim() || undefined }
        : {}),
      ...((captureType === 'intake' || captureType === 'intake_arrival' || captureType === 'intake_feed' || captureType === 'output' || captureType === 'packaging' || captureType === 'dispatch') && runRef.trim() ? { run_ref: runRef.trim() } : {}),
      ...(captureType === 'output' && isIntermediate ? { is_intermediate: true } : {}),
      ...(captureType === 'dispatch' && dispatchWhatsApp.trim() ? { buyer_name: dispatchWhatsApp.trim() } : {}),
      ...((captureType === 'dispatch' || captureType === 'intake_arrival') && partyName.trim() ? { party_name: partyName.trim() } : {}),
      ...(captureType === 'intake_feed' && feedCostPerKg.trim() && !isNaN(Number(feedCostPerKg)) ? { param_label: 'feed_cost_per_kg', param_value: Number(feedCostPerKg) } : {}),
      ...(captureType === 'intake_arrival' && intakePricePerKg.trim() && !isNaN(Number(intakePricePerKg)) ? { param_label: 'intake_price_per_kg', param_value: Number(intakePricePerKg) } : {}),
    }
    try {
      const res = await fetch('/api/pos/factory/capture', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...session.headers },
        body: JSON.stringify(body),
      })
      if (!res.ok) {
        const d = await res.json()
        setSaveError(d.error || tc('factory_capture.error_failed_save'))
        setSaving(false)
        return
      }
      setStage('success')
    } catch {
      // Network failure (not a rejected request) — queue for replay, since
      // the capture (with its photo) is already compressed and self-contained.
      try {
        await enqueueOfflineWrite({
          client_tx_id: clientTxId, owner_id: session.ownerId, staff_id: session.staffId || '',
          endpoint: '/api/pos/factory/capture', method: 'POST', body, created_at: new Date().toISOString(),
        })
        setPendingSync(true)
        setStage('success')
      } catch (queueErr) {
        setSaveError(queueErr instanceof OfflineQueueQuotaError ? queueErr.message : tc('factory_capture.error_network'))
      }
    } finally {
      setSaving(false)
    }
  }

  function reset() {
    setStage('viewfinder')
    setCaptureType(null)
    setPhotoUrl('')
    setProduct('')
    setQuantity('')
    setUnit('kg')
    setUnitTouched(false)
    setNotes('')
    setSelectedReason('')
    setSaveError('')
    setPendingSync(false)
    setMarkSold(false)
    setSalePrice('')
    setBuyerName('')
    setPartyName('')
    setPendingHoldWarning(null)
    setRecordParam(false)
    setParamLabel('')
    setParamValue('')
    setParamUnit('')
    setRunRef('')
    setIsIntermediate(false)
    openCamera()
  }

  // ── Numpad ────────────────────────────────────────────────────────────────
  function numpadPress(v: string) {
    setQuantity(prev => {
      if (v === '⌫') return prev.slice(0, -1)
      if (v === '.' && prev.includes('.')) return prev
      if (v === '.' && prev === '') return '0.'
      if (prev === '0' && v !== '.') return v
      return prev + v
    })
  }

  const selectedType = captureType ? TYPES.find(t => t.id === captureType)! : null

  if (!authReady || !session) return (
    <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', background: '#0a0f1e' }}>
      <div style={{ width: 36, height: 36, border: '3px solid rgba(245,158,11,.3)', borderTopColor: AMBER, borderRadius: '50%', animation: 'spin 0.7s linear infinite' }} />
    </div>
  )

  // ══════════════════════════════════════════════════════════════════════════
  // SCREEN 1 — LIVE VIEWFINDER (fullscreen camera, type pills at bottom)
  // ══════════════════════════════════════════════════════════════════════════
  if (stage === 'viewfinder') return (
    <div style={{ position: 'fixed', inset: 0, background: '#000', fontFamily: 'system-ui, sans-serif' }}>
      {/* Hidden inputs */}
      <input ref={fileRef} type="file" accept="image/*" capture="environment" onChange={handleFile} style={{ display: 'none' }} />
      <canvas ref={canvasRef} style={{ display: 'none' }} />

      {/* Live video */}
      <video ref={videoRef} autoPlay playsInline muted style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover' }} />

      {/* Flash overlay */}
      <div style={{ position: 'absolute', inset: 0, background: '#fff', opacity: flashActive ? 1 : 0, transition: 'opacity 60ms', pointerEvents: 'none' }} />

      {/* Corner grid guide (subtle) */}
      <div style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }}>
        {[['top', 'left'], ['top', 'right'], ['bottom', 'left'], ['bottom', 'right']].map(([v, h]) => (
          <div key={v + h} style={{
            position: 'absolute', [v]: 80, [h]: 28,
            width: 28, height: 28,
            borderTop: v === 'top' ? '2px solid rgba(255,255,255,0.4)' : 'none',
            borderBottom: v === 'bottom' ? '2px solid rgba(255,255,255,0.4)' : 'none',
            borderLeft: h === 'left' ? '2px solid rgba(255,255,255,0.4)' : 'none',
            borderRight: h === 'right' ? '2px solid rgba(255,255,255,0.4)' : 'none',
          }} />
        ))}
      </div>

      {/* Top bar */}
      <div style={{ position: 'absolute', top: 0, left: 0, right: 0, padding: '48px 20px 16px', background: 'linear-gradient(to bottom, rgba(0,0,0,0.7), transparent)', display: 'flex', alignItems: 'center', gap: 14 }}>
        <button onClick={() => router.push('/factory')} style={{ width: 38, height: 38, borderRadius: '50%', background: 'rgba(255,255,255,0.15)', backdropFilter: 'blur(8px)', border: '1px solid rgba(255,255,255,0.2)', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <IconArrowLeft size={18} />
        </button>
        <div>
          <div style={{ color: '#fff', fontWeight: 700, fontSize: 16, lineHeight: 1 }}>{tc('factory_capture.viewfinder_title')}</div>
          <div style={{ color: 'rgba(255,255,255,0.6)', fontSize: 12, marginTop: 2 }}>
            {captureType ? tc('factory_capture.viewfinder_type_selected', { label: TYPES.find(t => t.id === captureType)!.label }) : tc('factory_capture.viewfinder_prompt')}
          </div>
        </div>
      </div>

      {/* Camera error state */}
      {cameraErr && (
        <div style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 16, padding: 32 }}>
          <div style={{ width: 72, height: 72, borderRadius: '50%', background: 'rgba(239,68,68,.15)', border: '2px solid rgba(239,68,68,.4)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            <IconCamera size={32} color={RED} />
          </div>
          <div style={{ color: '#fff', fontWeight: 700, fontSize: 16, textAlign: 'center' }}>{cameraErr}</div>
          <button onClick={() => fileRef.current?.click()} style={{ background: AMBER, border: 'none', color: '#1a1206', padding: '14px 28px', borderRadius: 12, cursor: 'pointer', fontWeight: 800, fontSize: 15 }}>{tc('factory_capture.choose_photo_instead')}</button>
        </div>
      )}

      {/* Bottom controls */}
      <div style={{ position: 'absolute', bottom: 0, left: 0, right: 0, padding: '20px 20px 44px', background: 'linear-gradient(to top, rgba(0,0,0,0.85), transparent)' }}>
        {/* Type selector pills */}
        <div style={{ display: 'flex', gap: 8, marginBottom: 28, justifyContent: 'center' }}>
          {TYPES.map(t => {
            const active = captureType === t.id
            return (
              <button key={t.id} onClick={() => setCaptureType(prev => prev === t.id ? null : t.id)}
                style={{ padding: '7px 16px', borderRadius: 24, border: `1.5px solid ${active ? t.color : 'rgba(255,255,255,0.25)'}`, background: active ? t.bg : 'rgba(0,0,0,0.3)', backdropFilter: 'blur(8px)', color: active ? t.color : 'rgba(255,255,255,0.75)', fontSize: 13, fontWeight: active ? 700 : 500, cursor: 'pointer', transition: 'all 150ms', whiteSpace: 'nowrap' }}>
                {t.label}
              </button>
            )
          })}
        </div>

        {/* Shutter row */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 32 }}>
          {/* Gallery fallback */}
          <button onClick={() => fileRef.current?.click()} style={{ width: 48, height: 48, borderRadius: '50%', background: 'rgba(255,255,255,0.15)', backdropFilter: 'blur(8px)', border: '1px solid rgba(255,255,255,0.2)', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="rgba(255,255,255,0.8)" strokeWidth="1.8" strokeLinecap="round"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>
          </button>
          {/* Shutter */}
          <button onClick={capture} disabled={!cameraOn}
            style={{ width: 76, height: 76, borderRadius: '50%', background: cameraOn ? '#fff' : 'rgba(255,255,255,0.3)', border: '4px solid rgba(255,255,255,0.4)', cursor: cameraOn ? 'pointer' : 'not-allowed', transition: 'transform 100ms, background 100ms', boxShadow: cameraOn ? '0 0 0 6px rgba(255,255,255,0.12)' : 'none' }}
            onMouseDown={e => { if (cameraOn) e.currentTarget.style.transform = 'scale(0.92)' }}
            onMouseUp={e => { e.currentTarget.style.transform = 'scale(1)' }}
          />
          {/* Placeholder for symmetry */}
          <div style={{ width: 48 }} />
        </div>
      </div>

      <style>{`@keyframes spin { to { transform: rotate(360deg) } }`}</style>
    </div>
  )

  // ══════════════════════════════════════════════════════════════════════════
  // SCREEN 2 — CONFIRM TYPE (photo preview + 4 big type cards)
  // ══════════════════════════════════════════════════════════════════════════
  if (stage === 'confirm_type') return (
    <div style={{ minHeight: '100vh', background: '#0a0f1e', color: '#f1f5f9', fontFamily: 'system-ui, sans-serif', display: 'flex', flexDirection: 'column' }}>
      <canvas ref={canvasRef} style={{ display: 'none' }} />

      {/* Top bar */}
      <div style={{ background: 'rgba(0,0,0,0.4)', backdropFilter: 'blur(12px)', borderBottom: '1px solid rgba(255,255,255,0.08)', padding: '48px 20px 14px', display: 'flex', alignItems: 'center', gap: 14, flexShrink: 0 }}>
        <button onClick={retake} style={{ width: 38, height: 38, borderRadius: '50%', background: 'rgba(255,255,255,0.1)', border: '1px solid rgba(255,255,255,0.15)', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <IconArrowLeft size={18} />
        </button>
        <div>
          <div style={{ fontWeight: 700, fontSize: 16 }}>{tc('factory_capture.confirm_title')}</div>
          <div style={{ fontSize: 12, color: 'rgba(255,255,255,0.45)', marginTop: 1 }}>{tc('factory_capture.confirm_subtitle')}</div>
        </div>
        <button onClick={retake} style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 6, background: 'rgba(255,255,255,0.1)', border: '1px solid rgba(255,255,255,0.15)', color: 'rgba(255,255,255,0.7)', padding: '7px 14px', borderRadius: 20, cursor: 'pointer', fontSize: 13 }}>
          <IconRotateCcw size={14} /> {tc('factory_capture.retake')}
        </button>
      </div>

      {/* Photo strip */}
      {photoUrl && (
        <div style={{ position: 'relative', height: 200, flexShrink: 0, overflow: 'hidden' }}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={photoUrl} alt={tc('factory_capture.photo_alt')} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
          <div style={{ position: 'absolute', inset: 0, background: 'linear-gradient(to bottom, transparent 40%, #0a0f1e)' }} />
          {/* Checkmark badge */}
          <div style={{ position: 'absolute', bottom: 12, right: 16, width: 32, height: 32, borderRadius: '50%', background: GREEN, display: 'flex', alignItems: 'center', justifyContent: 'center', boxShadow: `0 0 0 4px rgba(34,197,94,.25)` }}>
            <IconCheck size={16} />
          </div>
        </div>
      )}

      {/* Type cards */}
      <div style={{ flex: 1, padding: '20px 20px 40px', display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
        {TYPES.map(t => (
          <button key={t.id} onClick={() => proceedToDetails(t.id)}
            style={{ background: t.bg, border: `1.5px solid ${t.color}50`, borderRadius: 18, padding: '28px 16px', cursor: 'pointer', textAlign: 'center', transition: 'transform 120ms, border-color 120ms', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10 }}
            onMouseDown={e => { e.currentTarget.style.transform = 'scale(0.96)' }}
            onMouseUp={e => { e.currentTarget.style.transform = 'scale(1)' }}
            onTouchStart={e => { e.currentTarget.style.transform = 'scale(0.96)' }}
            onTouchEnd={e => { e.currentTarget.style.transform = 'scale(1)' }}
            onMouseEnter={e => { e.currentTarget.style.borderColor = t.color }}
            onMouseLeave={e => { e.currentTarget.style.borderColor = `${t.color}50` }}
          >
            {/* Coloured circle icon */}
            <div style={{ width: 52, height: 52, borderRadius: '50%', background: `${t.color}20`, border: `2px solid ${t.color}60`, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
              {t.id === 'intake'    && <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke={t.color} strokeWidth="2" strokeLinecap="round"><path d="M12 2v10M8 10l4 4 4-4"/><rect x="3" y="16" width="18" height="6" rx="1"/></svg>}
              {t.id === 'output'    && <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke={t.color} strokeWidth="2" strokeLinecap="round"><path d="M12 22V12M8 14l4-4 4 4"/><rect x="3" y="2" width="18" height="6" rx="1"/></svg>}
              {t.id === 'packaging' && <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke={t.color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4a2 2 0 0 0 1-1.73V8z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/></svg>}
              {t.id === 'wastage'   && <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke={t.color} strokeWidth="2" strokeLinecap="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>}
              {t.id === 'dispatch'  && <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke={t.color} strokeWidth="2" strokeLinecap="round"><rect x="1" y="3" width="15" height="13" rx="1"/><path d="M16 8h4l3 5v3h-7V8z"/><circle cx="5.5" cy="18.5" r="2.5"/><circle cx="18.5" cy="18.5" r="2.5"/></svg>}
            </div>
            <div style={{ fontWeight: 800, fontSize: 16, color: t.color }}>{t.label}</div>
            <div style={{ fontSize: 11, color: 'rgba(255,255,255,0.45)', lineHeight: 1.3 }}>{t.hint}</div>
          </button>
        ))}
      </div>
    </div>
  )

  // ══════════════════════════════════════════════════════════════════════════
  // SCREEN 3 — DETAILS (quantity numpad + product + notes)
  // ══════════════════════════════════════════════════════════════════════════
  if (stage === 'details' && selectedType) return (
    <div style={{ minHeight: '100vh', background: '#0a0f1e', color: '#f1f5f9', fontFamily: 'system-ui, sans-serif', display: 'flex', flexDirection: 'column' }}>
      {/* Top bar */}
      <div style={{ background: 'rgba(0,0,0,0.4)', backdropFilter: 'blur(12px)', borderBottom: '1px solid rgba(255,255,255,0.08)', padding: '48px 20px 14px', display: 'flex', alignItems: 'center', gap: 12, flexShrink: 0 }}>
        <button onClick={() => setStage('confirm_type')} style={{ width: 38, height: 38, borderRadius: '50%', background: 'rgba(255,255,255,0.1)', border: '1px solid rgba(255,255,255,0.15)', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <IconArrowLeft size={18} />
        </button>
        {/* Photo thumb + type badge */}
        {photoUrl && (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={photoUrl} alt="" style={{ width: 40, height: 40, borderRadius: 10, objectFit: 'cover', border: `2px solid ${selectedType.color}60`, flexShrink: 0 }} />
        )}
        <div style={{ flex: 1 }}>
          <div style={{ fontWeight: 700, fontSize: 15 }}>{tc('factory_capture.details_title')}</div>
          <div style={{ fontSize: 12, marginTop: 1 }}>
            <span style={{ color: selectedType.color, fontWeight: 700 }}>{selectedType.label}</span>
            <span style={{ color: 'rgba(255,255,255,0.4)' }}> · {selectedType.hint}</span>
          </div>
        </div>
      </div>

      <div style={{ flex: 1, overflowY: 'auto', padding: '20px 20px 40px' }}>
        {/* Product selector — predefined + custom */}
        <div style={{ marginBottom: 20 }}>
          <div style={{ fontSize: 11, fontWeight: 600, color: 'rgba(255,255,255,0.45)', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 8 }}>{tc('factory_capture.product_label')}</div>
          {/* Pick-only: staff cannot type a new product line. New lines are added
              by the admin in Inventory (see lib/factory-product-rules.ts). */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {productOptions.length === 0 && (
              <div style={{ fontSize: 13, color: 'rgba(255,255,255,0.55)', padding: '12px 4px' }}>{tc('factory_capture.error_no_products_configured')}</div>
            )}
            {productOptions.length > 0 && (
              <select
                value={productOptions.includes(product) ? product : ''}
                onChange={e => setProduct(e.target.value)}
                style={{ width: '100%', background: 'rgba(255,255,255,0.06)', border: `1.5px solid ${product ? selectedType.color : 'rgba(255,255,255,0.12)'}`, borderRadius: 12, color: '#f1f5f9', padding: '14px 16px', fontSize: 15, fontWeight: 600, outline: 'none', minHeight: 48, boxSizing: 'border-box' }}
              >
                {!productOptions.includes(product) && <option value="" style={{ background: '#0a0f1e' }}>{tc('factory_capture.product_label')}</option>}
                {productOptions.map(p => (
                  <option key={p} value={p} style={{ background: '#0a0f1e', color: '#f1f5f9' }}>{p}</option>
                ))}
              </select>
            )}
          </div>
          {canAddProductLine && (
            <div style={{ marginTop: 12 }}>
              <div style={{ fontSize: 11, fontWeight: 600, color: 'rgba(255,255,255,0.45)', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 6 }}>{tc('factory_capture.add_product_line')}</div>
              <div style={{ display: 'flex', gap: 8 }}>
                <input
                  value={newLine}
                  onChange={e => setNewLine(e.target.value)}
                  placeholder={tc('factory_capture.new_product_placeholder')}
                  style={{ flex: 1, minWidth: 0, background: 'rgba(255,255,255,0.06)', border: '1.5px solid rgba(255,255,255,0.12)', borderRadius: 12, color: '#f1f5f9', padding: '12px 14px', fontSize: 14, outline: 'none' }}
                />
                <button
                  onClick={addProductLine}
                  disabled={addingLine || !newLine.trim()}
                  style={{ padding: '0 18px', borderRadius: 12, border: 'none', background: selectedType.color, color: '#fff', fontWeight: 700, fontSize: 14, cursor: 'pointer', opacity: addingLine || !newLine.trim() ? 0.5 : 1, minHeight: 44 }}
                >
                  {tc('factory_capture.add_product_btn')}
                </button>
              </div>
              {lineError && <div style={{ color: '#f87171', fontSize: 12, marginTop: 6 }}>{lineError}</div>}
            </div>
          )}
        </div>

        {/* Quantity display */}
        <div style={{ marginBottom: 8 }}>
          <div style={{ fontSize: 11, fontWeight: 600, color: 'rgba(255,255,255,0.45)', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 8 }}>{tc('factory_capture.quantity_label')}</div>
          <div style={{ background: 'rgba(255,255,255,0.05)', border: `1.5px solid ${quantity ? selectedType.color + '60' : 'rgba(255,255,255,0.1)'}`, borderRadius: 12, padding: '14px 20px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', minHeight: 56 }}>
            <span style={{ fontSize: 32, fontWeight: 800, color: quantity ? '#f1f5f9' : 'rgba(255,255,255,0.2)', lineHeight: 1 }}>{quantity || '0'}</span>
            {/* Unit pills — packaging's "unit" is a container size, entered
                in its own dedicated field below instead, so a plain label
                stands in here to say what the number above means. */}
            {captureType === 'packaging' ? (
              <span style={{ fontSize: 12, color: 'rgba(255,255,255,0.35)', fontWeight: 500 }}>{tc('factory_capture.container_count_label')}</span>
            ) : (
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', justifyContent: 'flex-end', maxWidth: 160 }}>
                {unitChoices.map(u => (
                  <button key={u} onClick={() => { setUnit(u); setUnitTouched(true) }} style={{ padding: '4px 10px', borderRadius: 20, border: `1.5px solid ${unit === u ? selectedType.color : 'rgba(255,255,255,0.15)'}`, background: unit === u ? `${selectedType.color}20` : 'transparent', color: unit === u ? selectedType.color : 'rgba(255,255,255,0.5)', fontSize: 11, fontWeight: unit === u ? 700 : 400, cursor: 'pointer' }}>
                    {u}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* Numpad */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 8, marginBottom: 20 }}>
          {['1','2','3','4','5','6','7','8','9','.','0','⌫'].map(key => (
            <button key={key} onClick={() => numpadPress(key)}
              style={{ background: key === '⌫' ? 'rgba(239,68,68,0.1)' : 'rgba(255,255,255,0.06)', border: `1px solid ${key === '⌫' ? 'rgba(239,68,68,0.25)' : 'rgba(255,255,255,0.1)'}`, borderRadius: 12, padding: '16px 0', fontSize: key === '⌫' ? 18 : 22, fontWeight: 700, color: key === '⌫' ? RED : '#f1f5f9', cursor: 'pointer', transition: 'transform 80ms' }}
              onMouseDown={e => { e.currentTarget.style.transform = 'scale(0.93)' }}
              onMouseUp={e => { e.currentTarget.style.transform = 'scale(1)' }}
              onTouchStart={e => { e.currentTarget.style.transform = 'scale(0.93)' }}
              onTouchEnd={e => { e.currentTarget.style.transform = 'scale(1)' }}
            >
              {key}
            </button>
          ))}
        </div>

        {/* Wastage reason picker */}
        {captureType === 'wastage' && (
          <div style={{ marginBottom: 20 }}>
            <div style={{ fontSize: 11, fontWeight: 600, color: 'rgba(255,255,255,0.45)', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 8 }}>{tc('factory_capture.reason_label')} <span style={{ color: RED }}>*</span></div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
              {WASTAGE_REASONS.map(r => (
                <button key={r} onClick={() => setSelectedReason(prev => prev === r ? '' : r)}
                  style={{ padding: '8px 14px', borderRadius: 20, border: `1.5px solid ${selectedReason === r ? RED : 'rgba(255,255,255,0.15)'}`, background: selectedReason === r ? 'rgba(239,68,68,0.15)' : 'transparent', color: selectedReason === r ? RED : 'rgba(255,255,255,0.6)', fontSize: 13, fontWeight: selectedReason === r ? 700 : 400, cursor: 'pointer' }}>
                  {r}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Packaging container size — required, mirrors the wastage-reason /
            dispatch-destination pattern below: a typed value plus quick-pick
            chips for the sizes that come up most (5L/10L/20L jerry cans and
            similar), free-text for anything else. */}
        {captureType === 'packaging' && (
          <div style={{ marginBottom: 20 }}>
            <div style={{ fontSize: 11, fontWeight: 600, color: 'rgba(255,255,255,0.45)', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 8 }}>
              {tc('factory_capture.container_size_label')} <span style={{ color: RED }}>*</span>
            </div>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 8 }}>
              {sizeChips.map(c => (
                <button key={c} onClick={() => setUnit(c)}
                  style={{ padding: '6px 12px', borderRadius: 20, border: `1.5px solid ${unit === c ? TEAL : 'rgba(255,255,255,0.15)'}`, background: unit === c ? `${TEAL}20` : 'transparent', color: unit === c ? TEAL : 'rgba(255,255,255,0.6)', fontSize: 12, fontWeight: unit === c ? 700 : 400, cursor: 'pointer' }}>
                  {c}
                </button>
              ))}
            </div>
            <input
              value={unit}
              onChange={e => setUnit(e.target.value)}
              placeholder={tc('factory_capture.container_size_placeholder')}
              style={{ width: '100%', background: 'rgba(255,255,255,0.06)', border: `1.5px solid ${unit.trim() ? TEAL + '60' : 'rgba(255,255,255,0.12)'}`, borderRadius: 10, color: '#f1f5f9', padding: '11px 12px', fontSize: 14, outline: 'none', boxSizing: 'border-box' }}
            />
          </div>
        )}

        {/* Intermediate flag — output only. A real, separately-sellable
            mid-process product (parboiled paddy, dried parchment coffee)
            rather than a final one — see the production-run field below,
            which is what actually lets its yield be attributed correctly
            against only the intake that continued toward it. */}
        {captureType === 'output' && (
          <button type="button" onClick={() => setIsIntermediate(v => !v)}
            style={{ display: 'flex', alignItems: 'center', gap: 10, width: '100%', marginBottom: 14, background: isIntermediate ? 'rgba(14,165,233,0.1)' : 'rgba(255,255,255,0.05)', border: `1.5px solid ${isIntermediate ? TEAL + '60' : 'rgba(255,255,255,0.12)'}`, borderRadius: 12, padding: '12px 14px', cursor: 'pointer', textAlign: 'left' }}>
            <div style={{ width: 20, height: 20, borderRadius: 6, flexShrink: 0, border: `1.5px solid ${isIntermediate ? TEAL : 'rgba(255,255,255,0.3)'}`, background: isIntermediate ? TEAL : 'transparent', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
              {isIntermediate && <IconCheck size={13} color="#fff" />}
            </div>
            <div>
              <div style={{ fontSize: 14, fontWeight: 700, color: isIntermediate ? TEAL : '#f1f5f9' }}>{tc('factory_capture.intermediate_toggle_label')}</div>
              <div style={{ fontSize: 11, color: 'rgba(255,255,255,0.4)', marginTop: 1 }}>{tc('factory_capture.intermediate_toggle_hint')}</div>
            </div>
          </button>
        )}

        {/* Sale annotation — output/wastage only. Covers both true waste
            sold as a byproduct, and a co-product (press-cake, bran, whey…)
            that several factory-type templates explicitly warn shouldn't be
            logged as wastage — it lives under 'output' instead, so this
            needs to be reachable from both types. */}
        {SALE_ANNOTATABLE_TYPES.includes(captureType) && (
          <div style={{ marginBottom: 20 }}>
            <button type="button" onClick={() => setMarkSold(v => !v)}
              style={{ display: 'flex', alignItems: 'center', gap: 10, width: '100%', background: markSold ? 'rgba(34,197,94,0.1)' : 'rgba(255,255,255,0.05)', border: `1.5px solid ${markSold ? GREEN + '60' : 'rgba(255,255,255,0.12)'}`, borderRadius: 12, padding: '12px 14px', cursor: 'pointer', textAlign: 'left' }}>
              <div style={{ width: 20, height: 20, borderRadius: 6, flexShrink: 0, border: `1.5px solid ${markSold ? GREEN : 'rgba(255,255,255,0.3)'}`, background: markSold ? GREEN : 'transparent', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                {markSold && <IconCheck size={13} color="#fff" />}
              </div>
              <div>
                <div style={{ fontSize: 14, fontWeight: 700, color: markSold ? GREEN : '#f1f5f9' }}>{tc('factory_capture.sold_toggle_label')}</div>
                <div style={{ fontSize: 11, color: 'rgba(255,255,255,0.4)', marginTop: 1 }}>{tc('factory_capture.sold_toggle_hint')}</div>
              </div>
            </button>

            {markSold && (
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginTop: 10 }}>
                <div>
                  <label style={{ display: 'block', fontSize: 11, fontWeight: 600, color: 'rgba(255,255,255,0.45)', marginBottom: 6 }}>{tc('factory_capture.buyer_label')}</label>
                  <input
                    value={buyerName}
                    onChange={e => setBuyerName(e.target.value)}
                    placeholder={tc('factory_capture.buyer_placeholder')}
                    style={{ width: '100%', background: 'rgba(255,255,255,0.06)', border: '1.5px solid rgba(255,255,255,0.12)', borderRadius: 10, color: '#f1f5f9', padding: '11px 12px', fontSize: 14, outline: 'none', boxSizing: 'border-box' }}
                  />
                </div>
                <div>
                  <label style={{ display: 'block', fontSize: 11, fontWeight: 600, color: 'rgba(255,255,255,0.45)', marginBottom: 6 }}>{tc('factory_capture.price_label')}</label>
                  <input
                    type="number" inputMode="decimal" min="0"
                    value={salePrice}
                    onChange={e => setSalePrice(e.target.value)}
                    placeholder="0"
                    style={{ width: '100%', background: 'rgba(255,255,255,0.06)', border: '1.5px solid rgba(255,255,255,0.12)', borderRadius: 10, color: '#f1f5f9', padding: '11px 12px', fontSize: 14, outline: 'none', boxSizing: 'border-box' }}
                  />
                </div>
              </div>
            )}
          </div>
        )}

        {/* Dispatch destination, price, WhatsApp */}
        {captureType === 'dispatch' && (
          <>
            <div style={{ marginBottom: 20 }}>
              <div style={{ fontSize: 11, fontWeight: 600, color: 'rgba(255,255,255,0.45)', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 8 }}>{tc('factory_capture.destination_label')} <span style={{ color: RED }}>*</span></div>
              <input
                value={notes}
                onChange={e => setNotes(e.target.value)}
                placeholder={tc('factory_capture.destination_placeholder')}
                style={{ width: '100%', background: 'rgba(255,255,255,0.06)', border: `1.5px solid ${notes ? PURPLE + '60' : 'rgba(255,255,255,0.12)'}`, borderRadius: 12, color: '#f1f5f9', padding: '14px 16px', fontSize: 15, outline: 'none', boxSizing: 'border-box' }}
              />
            </div>
            <div style={{ marginBottom: 20 }}>
              <div style={{ fontSize: 11, fontWeight: 600, color: 'rgba(255,255,255,0.45)', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 8 }}>{tc('factory_capture.customer_label')}</div>
              <input
                list="factory-customers"
                value={partyName}
                onChange={e => {
                  setPartyName(e.target.value)
                  const hit = parties.find(p => p.name.toLowerCase() === e.target.value.trim().toLowerCase())
                  if (hit?.phone && !dispatchWhatsApp) setDispatchWhatsApp(hit.phone)
                }}
                placeholder={tc('factory_capture.customer_placeholder')}
                style={{ width: '100%', background: 'rgba(255,255,255,0.06)', border: `1.5px solid ${partyName ? PURPLE + '60' : 'rgba(255,255,255,0.12)'}`, borderRadius: 12, color: '#f1f5f9', padding: '14px 16px', fontSize: 15, outline: 'none', boxSizing: 'border-box' }}
              />
              <datalist id="factory-customers">{parties.map(p => <option key={p.id} value={p.name} />)}</datalist>
            </div>
            <div style={{ marginBottom: 20 }}>
              <div style={{ fontSize: 11, fontWeight: 600, color: 'rgba(255,255,255,0.45)', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 8 }}>📱 WhatsApp number (optional)</div>
              <input
                type="tel"
                value={dispatchWhatsApp}
                onChange={e => setDispatchWhatsApp(e.target.value.replace(/\D/g, ''))}
                placeholder="Customer WhatsApp (e.g. 254712345678)"
                style={{ width: '100%', background: 'rgba(255,255,255,0.06)', border: `1.5px solid ${dispatchWhatsApp ? PURPLE + '60' : 'rgba(255,255,255,0.12)'}`, borderRadius: 12, color: '#f1f5f9', padding: '14px 16px', fontSize: 15, outline: 'none', boxSizing: 'border-box' }}
              />
              <div style={{ fontSize: 11, color: '#64748b', marginTop: 6 }}>We'll send a WhatsApp notification when this dispatch is approved</div>
            </div>
          </>
        )}

        {/* Intake arrival price tracking — intake_arrival only */}
        {captureType === 'intake_arrival' && (
          <div style={{ marginBottom: 20 }}>
            <div style={{ fontSize: 11, fontWeight: 600, color: 'rgba(255,255,255,0.45)', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 8 }}>{tc('factory_capture.supplier_label')}</div>
            <input
              list="factory-suppliers"
              value={partyName}
              onChange={e => setPartyName(e.target.value)}
              placeholder={tc('factory_capture.supplier_placeholder')}
              style={{ width: '100%', background: 'rgba(255,255,255,0.06)', border: `1.5px solid ${partyName ? GREEN + '60' : 'rgba(255,255,255,0.12)'}`, borderRadius: 12, color: '#f1f5f9', padding: '14px 16px', fontSize: 15, outline: 'none', boxSizing: 'border-box', marginBottom: 20 }}
            />
            <datalist id="factory-suppliers">{parties.map(p => <option key={p.id} value={p.name} />)}</datalist>
            <div style={{ fontSize: 11, fontWeight: 600, color: 'rgba(255,255,255,0.45)', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 8 }}>💵 Purchase price per kg</div>
            <input
              type="number"
              inputMode="decimal"
              value={intakePricePerKg}
              onChange={e => setIntakePricePerKg(e.target.value)}
              placeholder="Purchase price per kg (e.g. 110 for KSh 110)"
              style={{ width: '100%', background: 'rgba(255,255,255,0.06)', border: `1.5px solid ${intakePricePerKg ? GREEN + '60' : 'rgba(255,255,255,0.12)'}`, borderRadius: 12, color: '#f1f5f9', padding: '14px 16px', fontSize: 15, outline: 'none', boxSizing: 'border-box' }}
            />
            {intakePricePerKg && quantity && <div style={{ fontSize: 12, color: '#64748b', marginTop: 6 }}>Total purchased: {(parseFloat(intakePricePerKg) * parseFloat(quantity)).toLocaleString()} KSh</div>}
          </div>
        )}

        {/* Feed cost tracking — intake_feed only */}
        {captureType === 'intake_feed' && (
          <div style={{ marginBottom: 20 }}>
            <div style={{ fontSize: 11, fontWeight: 600, color: 'rgba(255,255,255,0.45)', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 8 }}>💵 Cost per kg (optional)</div>
            <input
              type="number"
              inputMode="decimal"
              value={feedCostPerKg}
              onChange={e => setFeedCostPerKg(e.target.value)}
              placeholder="Cost per kg (e.g. 50 for KSh 50)"
              style={{ width: '100%', background: 'rgba(255,255,255,0.06)', border: `1.5px solid ${feedCostPerKg ? GREEN + '60' : 'rgba(255,255,255,0.12)'}`, borderRadius: 12, color: '#f1f5f9', padding: '14px 16px', fontSize: 15, outline: 'none', boxSizing: 'border-box' }}
            />
            {feedCostPerKg && quantity && <div style={{ fontSize: 12, color: '#64748b', marginTop: 6 }}>Total cost: {(parseFloat(feedCostPerKg) * parseFloat(quantity)).toLocaleString()} KSh</div>}
          </div>
        )}

        {/* Process-parameter reading — intake/output only. Generic and
            free-form (no auto-detection): any factory type can use it for
            whatever measurement its own process needs (a temperature, a
            moisture %, a soak time), not just dairy's pasteurize CCP. */}
        {PARAM_ANNOTATABLE_TYPES.includes(captureType) && (
          <div style={{ marginBottom: 20 }}>
            <button type="button" onClick={() => setRecordParam(v => !v)}
              style={{ display: 'flex', alignItems: 'center', gap: 10, width: '100%', background: recordParam ? 'rgba(59,130,246,0.1)' : 'rgba(255,255,255,0.05)', border: `1.5px solid ${recordParam ? BLUE + '60' : 'rgba(255,255,255,0.12)'}`, borderRadius: 12, padding: '12px 14px', cursor: 'pointer', textAlign: 'left' }}>
              <div style={{ width: 20, height: 20, borderRadius: 6, flexShrink: 0, border: `1.5px solid ${recordParam ? BLUE : 'rgba(255,255,255,0.3)'}`, background: recordParam ? BLUE : 'transparent', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                {recordParam && <IconCheck size={13} color="#fff" />}
              </div>
              <div>
                <div style={{ fontSize: 14, fontWeight: 700, color: recordParam ? BLUE : '#f1f5f9' }}>{tc('factory_capture.param_toggle_label')}</div>
                <div style={{ fontSize: 11, color: 'rgba(255,255,255,0.4)', marginTop: 1 }}>{tc('factory_capture.param_toggle_hint')}</div>
              </div>
            </button>

            {recordParam && (
              <div style={{ display: 'grid', gridTemplateColumns: '1.4fr 1fr 0.8fr', gap: 8, marginTop: 10 }}>
                <div>
                  <label style={{ display: 'block', fontSize: 11, fontWeight: 600, color: 'rgba(255,255,255,0.45)', marginBottom: 6 }}>{tc('factory_capture.param_label_field')}</label>
                  <input
                    value={paramLabel}
                    onChange={e => setParamLabel(e.target.value)}
                    placeholder={tc('factory_capture.param_label_placeholder')}
                    style={{ width: '100%', background: 'rgba(255,255,255,0.06)', border: '1.5px solid rgba(255,255,255,0.12)', borderRadius: 10, color: '#f1f5f9', padding: '11px 12px', fontSize: 14, outline: 'none', boxSizing: 'border-box' }}
                  />
                </div>
                <div>
                  <label style={{ display: 'block', fontSize: 11, fontWeight: 600, color: 'rgba(255,255,255,0.45)', marginBottom: 6 }}>{tc('factory_capture.param_value_field')}</label>
                  <input
                    type="number" inputMode="decimal"
                    value={paramValue}
                    onChange={e => setParamValue(e.target.value)}
                    placeholder="0"
                    style={{ width: '100%', background: 'rgba(255,255,255,0.06)', border: '1.5px solid rgba(255,255,255,0.12)', borderRadius: 10, color: '#f1f5f9', padding: '11px 12px', fontSize: 14, outline: 'none', boxSizing: 'border-box' }}
                  />
                </div>
                <div>
                  <label style={{ display: 'block', fontSize: 11, fontWeight: 600, color: 'rgba(255,255,255,0.45)', marginBottom: 6 }}>{tc('factory_capture.param_unit_field')}</label>
                  <input
                    value={paramUnit}
                    onChange={e => setParamUnit(e.target.value)}
                    placeholder={tc('factory_capture.param_unit_placeholder')}
                    style={{ width: '100%', background: 'rgba(255,255,255,0.06)', border: '1.5px solid rgba(255,255,255,0.12)', borderRadius: 10, color: '#f1f5f9', padding: '11px 12px', fontSize: 14, outline: 'none', boxSizing: 'border-box' }}
                  />
                </div>
              </div>
            )}
          </div>
        )}

        {/* Optional notes for intake/output */}
        {(captureType === 'intake' || captureType === 'output') && (
          <div style={{ marginBottom: 20 }}>
            <div style={{ fontSize: 11, fontWeight: 600, color: 'rgba(255,255,255,0.45)', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 8 }}>{tc('factory_capture.notes_label')} <span style={{ color: 'rgba(255,255,255,0.25)' }}>{tc('factory_capture.notes_optional')}</span></div>
            <input
              value={notes}
              onChange={e => setNotes(e.target.value)}
              placeholder={captureType === 'intake' ? tc('factory_capture.notes_intake_placeholder') : tc('factory_capture.notes_output_placeholder')}
              style={{ width: '100%', background: 'rgba(255,255,255,0.06)', border: '1.5px solid rgba(255,255,255,0.12)', borderRadius: 12, color: '#f1f5f9', padding: '14px 16px', fontSize: 15, outline: 'none', boxSizing: 'border-box' }}
            />
          </div>
        )}

        {/* Production run — intake/output only, optional. Type the same
            reference on the intake and its resulting output(s) to group
            them, same find-or-create pattern as Batch's batch_ref. */}
        {(captureType === 'intake' || captureType === 'intake_arrival' || captureType === 'intake_feed' || captureType === 'output' || captureType === 'packaging' || captureType === 'dispatch') && (
          <div style={{ marginBottom: 20 }}>
            <div style={{ fontSize: 11, fontWeight: 600, color: 'rgba(255,255,255,0.45)', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 8 }}>
              {tc('factory_capture.run_ref_label')} <span style={{ color: 'rgba(255,255,255,0.25)' }}>{tc('factory_capture.notes_optional')}</span>
            </div>
            <input
              value={runRef}
              onChange={e => setRunRef(e.target.value)}
              placeholder={tc('factory_capture.run_ref_placeholder')}
              style={{ width: '100%', background: 'rgba(255,255,255,0.06)', border: '1.5px solid rgba(255,255,255,0.12)', borderRadius: 12, color: '#f1f5f9', padding: '14px 16px', fontSize: 15, outline: 'none', boxSizing: 'border-box' }}
            />
          </div>
        )}

        {pendingHoldWarning && (
          <div style={{ background: 'rgba(245,158,11,0.1)', border: `1.5px solid ${AMBER}50`, borderRadius: 12, padding: '14px 16px', marginBottom: 16 }}>
            <div style={{ fontSize: 14, fontWeight: 700, color: AMBER, marginBottom: 4 }}>
              {tc('factory_capture.hold_warning_title', { label: pendingHoldWarning.label })}
            </div>
            <div style={{ fontSize: 12, color: 'rgba(255,255,255,0.5)', marginBottom: 12 }}>
              {pendingHoldWarning.releasable_at
                ? tc('factory_capture.hold_warning_days', { count: Math.max(0, Math.ceil((new Date(pendingHoldWarning.releasable_at).getTime() - Date.now()) / 86400000)) })
                : tc('factory_capture.hold_warning_regulatory')}
            </div>
            <div style={{ display: 'flex', gap: 10 }}>
              <button onClick={() => setPendingHoldWarning(null)} style={{ flex: 1, background: 'rgba(255,255,255,0.08)', border: 'none', color: '#f1f5f9', padding: '10px', borderRadius: 8, cursor: 'pointer', fontWeight: 700, fontSize: 13 }}>
                {tc('factory_capture.hold_warning_cancel')}
              </button>
              <button onClick={submit} style={{ flex: 1, background: AMBER, border: 'none', color: '#1a1206', padding: '10px', borderRadius: 8, cursor: 'pointer', fontWeight: 700, fontSize: 13 }}>
                {tc('factory_capture.hold_warning_override')}
              </button>
            </div>
          </div>
        )}

        {saveError && (
          <div style={{ background: 'rgba(239,68,68,0.1)', border: '1px solid rgba(239,68,68,0.3)', borderRadius: 10, padding: '12px 16px', color: RED, fontSize: 13, marginBottom: 16 }}>{saveError}</div>
        )}

        {/* Submit */}
        <button onClick={submit} disabled={saving}
          style={{ width: '100%', background: saving ? 'rgba(255,255,255,0.1)' : selectedType.color, border: 'none', color: saving ? 'rgba(255,255,255,0.4)' : (captureType === 'output' || captureType === 'dispatch' ? '#fff' : '#1a1206'), padding: '16px', borderRadius: 14, cursor: saving ? 'not-allowed' : 'pointer', fontWeight: 800, fontSize: 17, transition: 'all 150ms', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 10 }}>
          {saving ? (
            <div style={{ width: 22, height: 22, border: '3px solid rgba(255,255,255,.3)', borderTopColor: '#fff', borderRadius: '50%', animation: 'spin 0.7s linear infinite' }} />
          ) : (
            <><IconCheck size={20} color={captureType === 'output' || captureType === 'dispatch' ? '#fff' : '#1a1206'} /> {tc('factory_capture.submit_prefix')} {selectedType.label}</>
          )}
        </button>
      </div>

      <style>{`@keyframes spin { to { transform: rotate(360deg) } }`}</style>
    </div>
  )

  // ══════════════════════════════════════════════════════════════════════════
  // SCREEN 4 — SUCCESS
  // ══════════════════════════════════════════════════════════════════════════
  if (stage === 'success' && selectedType) return (
    <div style={{ minHeight: '100vh', background: '#0a0f1e', color: '#f1f5f9', fontFamily: 'system-ui, sans-serif', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', padding: 32, textAlign: 'center' }}>
      {/* Pulsing circle */}
      <div style={{ position: 'relative', marginBottom: 28 }}>
        <div style={{ width: 96, height: 96, borderRadius: '50%', background: `${selectedType.color}15`, position: 'absolute', inset: -16, animation: 'pulse 1.8s ease-out infinite' }} />
        <div style={{ width: 96, height: 96, borderRadius: '50%', background: `${selectedType.color}25`, border: `3px solid ${selectedType.color}`, display: 'flex', alignItems: 'center', justifyContent: 'center', position: 'relative' }}>
          <IconCheck size={44} color={selectedType.color} />
        </div>
      </div>

      <div style={{ fontSize: 26, fontWeight: 800, marginBottom: 8 }}>{tc('factory_capture.success_title')}</div>
      <div style={{ fontSize: 15, color: 'rgba(255,255,255,0.5)', marginBottom: 6 }}>
        <span style={{ color: selectedType.color, fontWeight: 700 }}>{selectedType.label}</span>
        {quantity && ` · ${quantity} ${unit}`}
        {product && ` · ${product}`}
      </div>
      {markSold && SALE_ANNOTATABLE_TYPES.includes(captureType) && (salePrice || buyerName) && (
        <div style={{ fontSize: 13, color: GREEN, marginBottom: 6, fontWeight: 600 }}>
          {buyerName.trim()
            ? tc('factory_capture.sold_confirmation_with_buyer', { buyer: buyerName, price: salePrice || '—' })
            : tc('factory_capture.sold_confirmation_no_buyer', { price: salePrice || '—' })}
        </div>
      )}
      <div style={{ fontSize: 12, color: pendingSync ? RED : 'rgba(255,255,255,0.3)', marginBottom: 40 }}>
        {pendingSync ? tc('factory_capture.success_pending_sync') : tc('factory_capture.success_awaiting')}
      </div>

      {/* Photo preview */}
      {photoUrl && (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={photoUrl} alt="" style={{ width: 160, height: 120, objectFit: 'cover', borderRadius: 14, border: `2px solid ${selectedType.color}40`, marginBottom: 36 }} />
      )}

      <div style={{ display: 'flex', flexDirection: 'column', gap: 12, width: '100%', maxWidth: 320 }}>
        <button onClick={reset}
          style={{ width: '100%', background: selectedType.color, border: 'none', color: captureType === 'output' || captureType === 'dispatch' ? '#fff' : '#1a1206', padding: '16px', borderRadius: 14, cursor: 'pointer', fontWeight: 800, fontSize: 16 }}>
          {tc('factory_capture.log_another')}
        </button>
        <button onClick={() => router.push('/factory')}
          style={{ width: '100%', background: 'rgba(255,255,255,0.07)', border: '1px solid rgba(255,255,255,0.12)', color: 'rgba(255,255,255,0.7)', padding: '14px', borderRadius: 14, cursor: 'pointer', fontWeight: 600, fontSize: 15 }}>
          {tc('factory_capture.back_to_hub')}
        </button>
      </div>

      <style>{`
        @keyframes spin { to { transform: rotate(360deg) } }
        @keyframes pulse { 0% { opacity: 0.6; transform: scale(1); } 100% { opacity: 0; transform: scale(1.8); } }
      `}</style>
    </div>
  )

  return null
}
