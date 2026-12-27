'use client'
import { useState, useEffect, useCallback, useMemo } from 'react'
import { useLang } from '@/components/LanguageProvider'
import { formatMoney } from '@/lib/pos-format'
import { sizeLabel, CONTENT_UNITS, type PackFormatRow, type PackMaterial, type ContentUnit } from '@/lib/factory-pack-formats'

/**
 * Packaging Formats — the pack sizes THIS factory makes (250 ml … 20 L, a 12-pack carton…), edited by owner/manager.
 * Switched-on sizes are what the packing / dispatch screens offer; the costing reads them too (see
 * lib/factory-pack-formats). Reads and writes /api/pos/factory/pack-formats.
 *
 * NOTE: pos-askbiz has no Factory tab, so this lives in the root app only.
 */
const ACC = '#f59e0b'
const ACC_BG = 'rgba(245,158,11,.08)'
const ACC_BORDER = 'rgba(245,158,11,.25)'
const ACC_STRONG = '#b45309' // 5:1 on white — for controls whose state must be visible
const DANGER = '#dc2626'

type Fmt = PackFormatRow & { content?: { dim: string; base: number } | null }
interface Draft {
  id: string | null; name: string; kind: 'single' | 'multi'
  qty: string; unit: ContentUnit; childId: string; childQty: string
  price: string; materials: { name: string; qty: string; cost: string }[]
}

const emptyDraft = (): Draft => ({ id: null, name: '', kind: 'single', qty: '', unit: 'L', childId: '', childQty: '12', price: '', materials: [] })

const field: React.CSSProperties = { width: '100%', minHeight: 44, padding: '0 12px', borderRadius: 10, border: `1px solid ${ACC_BORDER}`, background: 'var(--sf)', color: 'var(--tx)', fontSize: 16, fontFamily: 'inherit', boxSizing: 'border-box' }
const label: React.CSSProperties = { display: 'block', minHeight: 0, fontSize: 12, fontWeight: 600, color: 'var(--tx2)', marginBottom: 4 }
const ghostBtn: React.CSSProperties = { minHeight: 44, padding: '0 14px', borderRadius: 10, border: `1px solid ${ACC_BORDER}`, background: 'transparent', color: 'var(--tx)', fontSize: 13, fontWeight: 600, cursor: 'pointer' }

export default function FactoryPackFormats({ selectedLocation: selectedLocationProp, currencySymbol }: { selectedLocation?: string; currencySymbol: string }) {
  const { tc } = useLang()
  const p = (k: string, v?: Record<string, string | number>) => tc('pos_factory.pack_' + k, v)
  const fmtMoney = (sym: string, n: number) => formatMoney(sym, n)
  const selectedLocation = selectedLocationProp || ''
  const specific = !!selectedLocation && selectedLocation !== 'all'
  const qs = `?location_id=${encodeURIComponent(selectedLocation)}&all=1`
  const [formats, setFormats] = useState<Fmt[] | null>(null)
  const [canEdit, setCanEdit] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)

  const load = useCallback(async () => {
    setLoadError(null)
    try {
      const res = await fetch(`/api/pos/factory/pack-formats${qs}`)
      const d = await res.json().catch(() => ({}))
      if (!res.ok) { setLoadError(d.error || p('load_error')); setFormats([]); return }
      setFormats(d.formats || []); setCanEdit(!!d.can_edit)
    } catch { setLoadError(p('load_error')); setFormats([]) }
  }, [qs])

  useEffect(() => { if (specific) { setFormats(null); setDraft(null); load() } }, [specific, load])

  const byId = useMemo(() => new Map((formats || []).map(f => [f.id, f])), [formats])
  const singles = useMemo(() => (formats || []).filter(f => f.content_qty != null), [formats])

  const describe = (f: Fmt): string => {
    if (f.contains_format_id) {
      const child = byId.get(f.contains_format_id)
      const total = f.content ? (f.content.dim === 'volume' ? sizeLabel(f.content.base, 'L') : f.content.dim === 'mass' ? sizeLabel(f.content.base, 'kg') : `${f.content.base} ${p('u_pcs')}`) : ''
      return p('multi_desc', { n: f.contains_qty ?? '', name: child ? child.name : p('removed_child') }) + (total ? p('multi_total', { total }) : '')
    }
    return f.content_qty != null && f.content_unit ? p('holds_size', { size: sizeLabel(f.content_qty, f.content_unit) }) : ''
  }

  if (!specific) return null                       // needs one factory picked
  if (formats && !canEdit && !loadError) return null // floor staff never see the editor

  const openEdit = (f: Fmt) => {
    setError(null); setNote(null); setConfirmDelete(false)
    setDraft({
      id: f.id, name: f.name, kind: f.contains_format_id ? 'multi' : 'single',
      qty: f.content_qty != null ? String(f.content_qty) : '', unit: (f.content_unit || 'L') as ContentUnit,
      childId: f.contains_format_id || '', childQty: f.contains_qty != null ? String(f.contains_qty) : '12',
      price: f.sale_price != null ? String(f.sale_price) : '',
      materials: (f.materials || []).map((m: PackMaterial) => ({ name: m.name, qty: String(m.qty), cost: String(m.unit_cost) })),
    })
  }
  const openAdd = () => { setError(null); setNote(null); setConfirmDelete(false); setDraft(emptyDraft()) }
  const close = () => { setDraft(null); setError(null); setConfirmDelete(false) }

  const call = async (method: 'POST' | 'PATCH' | 'DELETE', body?: unknown, extra = '') => {
    const res = await fetch(`/api/pos/factory/pack-formats?location_id=${encodeURIComponent(selectedLocation)}${extra}`, {
      method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify({ ...(body as object), location_id: selectedLocation }) : undefined,
    })
    const d = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(d.error || p('save_error'))
    return d
  }

  const save = async () => {
    if (!draft) return
    setError(null); setNote(null)
    if (!draft.name.trim()) { setError(p('name_required')); return }
    const body: Record<string, unknown> = {
      name: draft.name.trim(), sale_price: draft.price.trim() === '' ? null : draft.price,
      materials: draft.materials.filter(m => m.name.trim() || m.qty || m.cost).map(m => ({ name: m.name, qty: m.qty === '' ? 1 : m.qty, unit_cost: m.cost === '' ? 0 : m.cost })),
    }
    if (draft.kind === 'single') { body.content_qty = draft.qty; body.content_unit = draft.unit; body.contains_format_id = null; body.contains_qty = null }
    else { body.contains_format_id = draft.childId; body.contains_qty = draft.childQty; body.content_qty = null; body.content_unit = null }
    setBusy(true)
    try {
      const d = draft.id ? await call('PATCH', { ...body, id: draft.id }) : await call('POST', body)
      setNote(d.versioned ? p('saved_version') : p('saved'))
      setDraft(null); await load()
    } catch (e: any) { setError(e.message || p('save_error')) } finally { setBusy(false) }
  }

  const toggle = async (f: Fmt) => {
    setError(null); setNote(null); setBusy(true)
    try { await call('PATCH', { id: f.id, active: !f.active }); await load() }
    catch (e: any) { setNote(null); setError(e.message || p('toggle_error')) } finally { setBusy(false) }
  }

  const remove = async () => {
    if (!draft?.id) return
    setBusy(true); setError(null)
    try { await call('DELETE', undefined, `&id=${encodeURIComponent(draft.id)}`); setNote(p('removed')); setDraft(null); setConfirmDelete(false); await load() }
    catch (e: any) { setError(e.message || p('remove_error')); setConfirmDelete(false) } finally { setBusy(false) }
  }

  const setMat = (i: number, patch: Partial<Draft['materials'][number]>) =>
    setDraft(d => d && ({ ...d, materials: d.materials.map((m, j) => j === i ? { ...m, ...patch } : m) }))

  return (
    <section aria-labelledby="pack-formats-h" style={{ padding: 14, borderRadius: 12, border: `1px solid ${ACC_BORDER}`, background: ACC_BG, marginBottom: 16 }}>
      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', marginBottom: 10 }}>
        <div style={{ minWidth: 200, flex: 1 }}>
          <h3 id="pack-formats-h" style={{ margin: 0, fontSize: 14, fontWeight: 700, color: 'var(--tx)' }}>{p('title')}</h3>
          <p style={{ margin: '2px 0 0', fontSize: 12, color: 'var(--tx2)', lineHeight: 1.5 }}>
            {p('intro')}
          </p>
        </div>
        {canEdit && !draft && <button type="button" onClick={openAdd} style={{ ...ghostBtn, background: ACC_STRONG, color: '#fff', border: 'none' }}>+ {p('add')}</button>}
      </div>

      <div aria-live="polite" role="status" style={{ minHeight: note ? undefined : 0 }}>
        {note && <div style={{ fontSize: 12, color: 'var(--tx2)', padding: '8px 10px', borderRadius: 8, border: '1px solid var(--b)', background: 'var(--sf)', marginBottom: 10 }}>✓ {note}</div>}
      </div>
      {error && !draft && <div role="alert" style={{ fontSize: 12, color: DANGER, marginBottom: 10 }}>{error}</div>}
      {loadError && (
        <div role="alert" style={{ fontSize: 12, color: DANGER, display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
          {loadError}
          <button type="button" onClick={load} style={ghostBtn}>{p('try_again')}</button>
        </div>
      )}

      {formats === null && !loadError && (
        <div aria-busy="true" style={{ display: 'grid', gap: 8 }}>
          {[0, 1, 2].map(i => <div key={i} style={{ height: 52, borderRadius: 10, background: 'var(--sf)', border: '1px solid var(--b)', opacity: 0.6 }} />)}
        </div>
      )}

      {formats && formats.length > 0 && (
        <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 8 }}>
          {formats.map(f => {
            const mat = (f.materials || []).reduce((s, m) => s + Number(m.qty) * Number(m.unit_cost), 0)
            const editing = draft?.id === f.id
            return (
              <li key={f.id} style={{ borderRadius: 10, border: `1px solid ${editing ? ACC : 'var(--b)'}`, background: 'var(--sf)', opacity: f.active ? 1 : 0.75 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 10px', minHeight: 56 }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--tx)', display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                      <span style={{ overflowWrap: 'anywhere' }}>{f.name}</span>
                      {f.is_default && <span style={{ fontSize: 11, fontWeight: 700, padding: '1px 8px', borderRadius: 9999, border: `1px solid ${ACC_STRONG}`, color: 'var(--tx2)' }}>{p('main')}</span>}
                      {!f.active && <span style={{ fontSize: 11, fontWeight: 600, padding: '1px 8px', borderRadius: 9999, border: '1px solid var(--b)', color: 'var(--tx3)' }}>{p('off')}</span>}
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--tx3)', marginTop: 2 }}>
                      {describe(f)}
                      {mat > 0 ? ' · ' + p('packaging_each', { amount: fmtMoney(currencySymbol, mat) }) : null}
                      {f.sale_price != null && ` · ${p('sells_at', { amount: fmtMoney(currencySymbol, f.sale_price) })}`}
                    </div>
                  </div>
                  <button
                    type="button" role="switch" aria-checked={f.active} aria-label={p(f.active ? 'switch_on_label' : 'switch_off_label', { name: f.name })}
                    disabled={busy || (f.is_default && f.active)} onClick={() => toggle(f)}
                    title={f.is_default ? p('main_always_on') : f.active ? p('switch_off') : p('switch_on')}
                    style={{ minWidth: 48, minHeight: 44, padding: 0, background: 'none', border: 'none', cursor: busy || (f.is_default && f.active) ? 'default' : 'pointer', opacity: f.is_default && f.active ? 0.5 : 1 }}
                  >
                    <span aria-hidden style={{ display: 'inline-block', position: 'relative', width: 40, height: 22, borderRadius: 9999, background: f.active ? ACC_STRONG : 'var(--b)', border: `1px solid ${f.active ? ACC_STRONG : 'var(--tx3)'}`, boxSizing: 'border-box', transition: 'background 160ms ease-out' }}>
                      <span style={{ position: 'absolute', top: 1, left: f.active ? 19 : 1, width: 18, height: 18, borderRadius: 9999, background: '#fff', boxShadow: '0 1px 2px rgba(0,0,0,.3)', transition: 'left 160ms ease-out' }} />
                    </span>
                  </button>
                  {canEdit && <button type="button" onClick={() => editing ? close() : openEdit(f)} aria-expanded={editing} style={ghostBtn}>{editing ? p('close') : p('edit')}</button>}
                </div>
                {editing && draft && renderForm()}
              </li>
            )
          })}
        </ul>
      )}

      {draft && draft.id === null && <div style={{ marginTop: 8, borderRadius: 10, border: `1px solid ${ACC}`, background: 'var(--sf)' }}>{renderForm()}</div>}

      {formats && formats.length === 0 && !loadError && <div style={{ fontSize: 12, color: 'var(--tx3)' }}>{p('none')}</div>}
    </section>
  )

  function renderForm() {
    if (!draft) return null
    const d = draft
    const isDefault = d.id ? !!byId.get(d.id)?.is_default : false
    const children = singles.filter(s => s.id !== d.id && s.active)
    return (
      <form onSubmit={e => { e.preventDefault(); save() }} style={{ padding: 12, borderTop: '1px solid var(--b)', display: 'grid', gap: 12 }}>
        <div>
          <label htmlFor="pf-name" style={label}>{p('name')} <span aria-hidden style={{ color: DANGER }}>*</span></label>
          <input id="pf-name" required value={d.name} onChange={e => setDraft({ ...d, name: e.target.value })} placeholder={p('name_ph')} style={field} autoComplete="off" />
        </div>

        <fieldset style={{ border: 'none', margin: 0, padding: 0 }}>
          <legend style={label}>{p('what')}</legend>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {(['single', 'multi'] as const).map(k => (
              <label key={k} style={{ flex: '1 1 150px', minHeight: 44, display: 'flex', alignItems: 'center', gap: 8, padding: '0 12px', borderRadius: 10, border: `1px solid ${d.kind === k ? ACC : ACC_BORDER}`, background: d.kind === k ? ACC_BG : 'transparent', fontSize: 13, color: 'var(--tx)', cursor: d.id && !isDefault ? 'pointer' : 'pointer' }}>
                <input type="radio" name="pf-kind" checked={d.kind === k} onChange={() => setDraft({ ...d, kind: k })} disabled={isDefault && k === 'multi'} />
                {k === 'single' ? p('kind_single') : p('kind_multi')}
              </label>
            ))}
          </div>
        </fieldset>

        {d.kind === 'single' ? (
          <div style={{ display: 'grid', gridTemplateColumns: 'minmax(90px,1fr) minmax(140px,2fr)', gap: 10 }}>
            <div>
              <label htmlFor="pf-qty" style={label}>{p('holds')} <span aria-hidden style={{ color: DANGER }}>*</span></label>
              <input id="pf-qty" required inputMode="decimal" type="number" min="0" step="any" value={d.qty} onChange={e => setDraft({ ...d, qty: e.target.value })} placeholder="0.5" style={field} />
            </div>
            <div>
              <label htmlFor="pf-unit" style={label}>{p('unit')}</label>
              <select id="pf-unit" value={d.unit} onChange={e => setDraft({ ...d, unit: e.target.value as ContentUnit })} style={field}>
                {CONTENT_UNITS.map(u => <option key={u} value={u}>{p('u_' + u)}</option>)}
              </select>
            </div>
          </div>
        ) : (
          <div style={{ display: 'grid', gridTemplateColumns: 'minmax(90px,1fr) minmax(140px,2fr)', gap: 10 }}>
            <div>
              <label htmlFor="pf-cq" style={label}>{p('how_many')} <span aria-hidden style={{ color: DANGER }}>*</span></label>
              <input id="pf-cq" required type="number" inputMode="numeric" min="2" step="1" value={d.childQty} onChange={e => setDraft({ ...d, childQty: e.target.value })} style={field} />
            </div>
            <div>
              <label htmlFor="pf-child" style={label}>{p('of_pack')} <span aria-hidden style={{ color: DANGER }}>*</span></label>
              <select id="pf-child" required value={d.childId} onChange={e => setDraft({ ...d, childId: e.target.value })} style={field}>
                <option value="">{p('choose')}</option>
                {children.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
              {children.length === 0 && <div style={{ fontSize: 12, color: 'var(--tx3)', marginTop: 4 }}>{p('need_single')}</div>}
            </div>
          </div>
        )}
        {d.id && <div style={{ fontSize: 12, color: 'var(--tx3)', marginTop: -4 }}>{p('version_note')}</div>}

        <div>
          <label htmlFor="pf-price" style={label}>{p('price', { symbol: currencySymbol })} <span style={{ fontWeight: 400, color: 'var(--tx3)' }}>{p('optional')}</span></label>
          <input id="pf-price" type="number" inputMode="decimal" min="0" step="any" value={d.price} onChange={e => setDraft({ ...d, price: e.target.value })} style={{ ...field, maxWidth: 220 }} />
        </div>

        <fieldset style={{ border: 'none', margin: 0, padding: 0 }}>
          <legend style={label}>{p('materials')} <span style={{ fontWeight: 400, color: 'var(--tx3)' }}>{p('materials_hint')}</span></legend>
          {d.materials.length === 0 && <div style={{ fontSize: 12, color: 'var(--tx3)', marginBottom: 6 }}>{p('no_materials')}</div>}
          <div style={{ display: 'grid', gap: 8 }}>
            {d.materials.map((m, i) => (
              <div key={i} style={{ display: 'grid', gridTemplateColumns: 'minmax(110px,3fr) minmax(56px,1fr) minmax(76px,1.4fr) 44px', gap: 6, alignItems: 'end' }}>
                <div><label htmlFor={`pf-mn-${i}`} style={{ ...label, fontWeight: 500 }}>{p('item')}</label><input id={`pf-mn-${i}`} value={m.name} onChange={e => setMat(i, { name: e.target.value })} placeholder={p('item_ph')} style={field} /></div>
                <div><label htmlFor={`pf-mq-${i}`} style={{ ...label, fontWeight: 500 }}>{p('qty')}</label><input id={`pf-mq-${i}`} type="number" inputMode="decimal" min="0" step="any" value={m.qty} onChange={e => setMat(i, { qty: e.target.value })} placeholder="1" style={field} /></div>
                <div><label htmlFor={`pf-mc-${i}`} style={{ ...label, fontWeight: 500 }}>{p('cost_each')}</label><input id={`pf-mc-${i}`} type="number" inputMode="decimal" min="0" step="any" value={m.cost} onChange={e => setMat(i, { cost: e.target.value })} style={field} /></div>
                <button type="button" aria-label={p('remove_material', { name: m.name || p('material_default') })} onClick={() => setDraft({ ...d, materials: d.materials.filter((_, j) => j !== i) })} style={{ ...ghostBtn, padding: 0, width: 44, color: 'var(--tx2)' }}>✕</button>
              </div>
            ))}
          </div>
          {d.materials.length < 20 && <button type="button" onClick={() => setDraft({ ...d, materials: [...d.materials, { name: '', qty: '1', cost: '' }] })} style={{ ...ghostBtn, marginTop: 8 }}>+ {p('add_material')}</button>}
        </fieldset>

        {error && <div role="alert" style={{ fontSize: 13, color: DANGER, padding: '8px 10px', borderRadius: 8, border: `1px solid ${DANGER}` }}>⚠ {error}</div>}

        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <button type="submit" disabled={busy} style={{ minHeight: 44, padding: '0 20px', borderRadius: 10, border: 'none', background: ACC_STRONG, color: '#fff', fontSize: 14, fontWeight: 700, cursor: busy ? 'default' : 'pointer', opacity: busy ? 0.6 : 1 }}>
            {busy ? p('saving') : d.id ? p('save_changes') : p('add')}
          </button>
          <button type="button" onClick={close} disabled={busy} style={ghostBtn}>{p('cancel')}</button>
          {d.id && !isDefault && (confirmDelete ? (
            <span style={{ marginLeft: 'auto', display: 'inline-flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <span style={{ fontSize: 12, color: 'var(--tx2)' }}>{p('remove_q')}</span>
              <button type="button" onClick={remove} disabled={busy} style={{ ...ghostBtn, color: '#fff', background: DANGER, border: 'none' }}>{p('remove_yes')}</button>
              <button type="button" onClick={() => setConfirmDelete(false)} style={ghostBtn}>{p('keep')}</button>
            </span>
          ) : (
            <button type="button" onClick={() => setConfirmDelete(true)} disabled={busy} style={{ ...ghostBtn, marginLeft: 'auto', color: DANGER, borderColor: DANGER }}>{p('remove')}</button>
          ))}
        </div>
      </form>
    )
  }
}
