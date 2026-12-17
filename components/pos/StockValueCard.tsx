'use client'
// What the stock on the shelf is worth, split by type of item (raw material, in production, finished,
// by-product…). Numbers come from lib/inventory-valuation, the same function the CFO view uses.
// "Download CSV" gives an accountant or bank a dated, line-by-line list.
import React, { useMemo, useState } from 'react'
import { useLang } from '@/components/LanguageProvider'
import { formatMoney } from '@/lib/pos-format'
import { valueInventory, valuationCsv, type ValuationBucket, type ValuationItem } from '@/lib/inventory-valuation'

interface Props {
  items: ValuationItem[]
  currencySymbol: string
  accent: string
  factoryTypeFor: (locationId?: string | null) => string | null | undefined
  /** True when the list may have been cut at the page limit, so the total can only be a lower bound. */
  maybeTruncated?: boolean
}

export default function StockValueCard({ items, currencySymbol, accent, factoryTypeFor, maybeTruncated }: Props) {
  const { tc } = useLang()
  const t = (k: string, v?: Record<string, string | number>) => tc('pos_app.sv_' + k, v)
  const fmt = (n: number) => formatMoney(currencySymbol, n)
  const [open, setOpen] = useState(false)

  const val = useMemo(() => valueInventory(items, factoryTypeFor), [items, factoryTypeFor])
  const label = (b: ValuationBucket) => (b === 'untagged' ? t('untagged') : tc('pos_app.so_role_' + b))
  const tagged = val.rows.some(r => r.bucket !== 'untagged')
  const max = Math.max(1, ...val.rows.map(r => r.value_cost))

  function download() {
    const today = new Date().toISOString().slice(0, 10)
    const csv = valuationCsv(val, label, [t('csv_item'), t('csv_sku'), t('csv_type'), t('csv_qty'), t('csv_unit'), t('csv_cost'), t('csv_price'), t('csv_value_cost'), t('csv_value_retail')], today)
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }))
    const a = document.createElement('a')
    a.href = url; a.download = 'stock-value-' + today + '.csv'
    document.body.appendChild(a); a.click(); a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  if (items.length === 0) return null
  const num: React.CSSProperties = { fontVariantNumeric: 'tabular-nums' }
  const btn: React.CSSProperties = { minHeight: 44, padding: '0 16px', borderRadius: 10, fontSize: 15, fontWeight: 600, cursor: 'pointer', fontFamily: 'inherit', border: '1px solid var(--b)', background: 'transparent', color: 'var(--tx2)' }

  return (
    <section aria-label={t('title')} style={{ background: 'var(--sf)', border: '1px solid var(--b)', borderRadius: 12, marginBottom: 16 }}>
      <button onClick={() => setOpen(o => !o)} aria-expanded={open} style={{ width: '100%', boxSizing: 'border-box', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: '14px 16px', minHeight: 56, background: 'transparent', border: 'none', cursor: 'pointer', fontFamily: 'inherit', textAlign: 'left', color: 'inherit' }}>
        <span>
          <span style={{ display: 'block', fontSize: 14, color: 'var(--tx2)' }}>{t('title')}</span>
          <span style={{ ...num, display: 'block', fontSize: 22, fontWeight: 700, color: 'var(--tx)' }}>
            {val.unpriced > 0 || maybeTruncated ? t('at_least', { amt: fmt(val.total_cost) }) : fmt(val.total_cost)}
          </span>
          {val.unpriced > 0 && <span style={{ display: 'block', fontSize: 13, color: '#a16207' }}>{t('unpriced', { n: val.unpriced })}</span>}
          {maybeTruncated && <span style={{ display: 'block', fontSize: 13, color: '#a16207' }}>{t('truncated')}</span>}
        </span>
        <span aria-hidden style={{ color: 'var(--tx2)', fontSize: 14, fontWeight: 600 }}>{open ? t('hide') : t('show')}</span>
      </button>

      {open && (
        <div style={{ padding: '0 16px 16px' }}>
          {!tagged && <div style={{ fontSize: 14, color: 'var(--tx2)', marginBottom: 10 }}>{t('tag_hint')}</div>}
          <div style={{ border: '1px solid var(--b)', borderRadius: 10, overflow: 'hidden' }}>
            {val.rows.map((r, i) => (
              <div key={r.bucket} style={{ padding: '10px 14px', borderTop: i ? '1px solid var(--b)' : 'none' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'baseline' }}>
                  <span style={{ fontSize: 15, fontWeight: 600, color: 'var(--tx)' }}>{label(r.bucket)}</span>
                  <span style={{ ...num, fontSize: 15, fontWeight: 700, color: 'var(--tx)' }}>{fmt(r.value_cost)}</span>
                </div>
                <div style={{ height: 6, borderRadius: 3, background: 'var(--b)', margin: '6px 0' }} aria-hidden>
                  <div style={{ height: 6, borderRadius: 3, background: accent, width: Math.max(2, Math.round((r.value_cost / max) * 100)) + '%' }} />
                </div>
                <div style={{ ...num, fontSize: 13, color: 'var(--tx2)' }}>
                  {t('row_sub', { n: r.items })}
                  {r.value_retail > 0 ? ' · ' + t('row_retail', { amt: fmt(r.value_retail) }) : ''}
                  {r.unpriced > 0 ? ' · ' + t('row_unpriced', { n: r.unpriced }) : ''}
                </div>
              </div>
            ))}
          </div>
          <div style={{ fontSize: 13, color: 'var(--tx2)', margin: '10px 0' }}>{t('how')}</div>
          <button onClick={download} style={btn}>{t('download')}</button>
        </div>
      )}
    </section>
  )
}
