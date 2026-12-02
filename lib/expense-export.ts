// Expense export — builds the CSV / PDF files for the Expenses tab.
// Shared by the download route and the "Save to Google Drive" route so both
// produce byte-identical files for the same filters.
import type { SupabaseClient } from '@supabase/supabase-js'
import { EXPENSE_CATEGORY_LIST } from '@/lib/expense-categories'

export type ExportFormat = 'csv' | 'pdf'

export interface ExportParams {
  format: ExportFormat
  from: string | null   // YYYY-MM-DD inclusive
  to: string | null     // YYYY-MM-DD inclusive
  category: string | null
  q: string | null
  sym: string           // currency symbol for display only
}

export interface ExpenseRow {
  id: string
  vendor: string
  date: string
  amount: number | string
  category: string
  notes: string | null
  receipt_url: string | null
  segment: string | null
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const MAX_ROWS = 5000

export function parseExportParams(src: { get(k: string): unknown }): ExportParams | { error: string } {
  const str = (k: string) => {
    const v = src.get(k)
    return typeof v === 'string' && v.length > 0 ? v : null
  }
  const format = str('format')
  if (format !== 'csv' && format !== 'pdf') return { error: 'format must be csv or pdf' }
  const from = str('from')
  const to = str('to')
  if ((from && !DATE_RE.test(from)) || (to && !DATE_RE.test(to))) return { error: 'Dates must be YYYY-MM-DD' }
  const category = str('category')
  if (category && category !== 'All' && !EXPENSE_CATEGORY_LIST.includes(category)) return { error: 'Unknown category' }
  const q = (str('q') || '').slice(0, 100) || null
  const sym = (str('sym') || '').slice(0, 6)
  return { format, from, to, category: category === 'All' ? null : category, q, sym }
}

export async function loadExpenses(db: SupabaseClient, ownerId: string, p: ExportParams): Promise<ExpenseRow[]> {
  let query = db
    .from('cfo_expenses')
    .select('id, vendor, date, amount, category, notes, receipt_url, segment')
    .eq('user_id', ownerId)
    .order('date', { ascending: false })
    .limit(MAX_ROWS)
  if (p.from) query = query.gte('date', p.from)
  if (p.to) query = query.lte('date', p.to)
  if (p.category) query = query.eq('category', p.category)
  const { data, error } = await query
  if (error) throw new Error(error.message)
  let rows = (data || []) as ExpenseRow[]
  if (p.q) {
    const needle = p.q.toLowerCase()
    rows = rows.filter(r =>
      r.vendor.toLowerCase().includes(needle) ||
      r.category.toLowerCase().includes(needle) ||
      (r.notes || '').toLowerCase().includes(needle))
  }
  return rows
}

// ── CSV ──────────────────────────────────────────────────────────────────────
// Cells that start with = + - @ tab or CR are executed as formulas by Excel /
// Sheets. Vendor and notes are user- or OCR-supplied, so neutralise them.
function csvCell(v: unknown): string {
  let s = v === null || v === undefined ? '' : String(v)
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`
  return `"${s.replace(/"/g, '""')}"`
}

function buildCsv(rows: ExpenseRow[]): Buffer {
  const header = ['Date', 'Vendor', 'Category', 'Amount', 'Notes', 'Applies to', 'Receipt link']
  const lines = [header.map(csvCell).join(',')]
  for (const r of rows) {
    lines.push([
      r.date,
      r.vendor,
      r.category,
      Number(r.amount).toFixed(2), // plain number so spreadsheets can sum it
      r.notes || '',
      r.segment === 'retail' ? 'Retail' : r.segment === 'factory' ? 'Factory' : 'Shared',
      r.receipt_url || '',
    ].map((c, i) => (i === 3 ? c : csvCell(c))).join(','))
  }
  // BOM so Excel opens UTF-8 (Swahili, Arabic, French vendor names) correctly.
  return Buffer.from('﻿' + lines.join('\r\n') + '\r\n', 'utf8')
}

// ── PDF ──────────────────────────────────────────────────────────────────────
// jsPDF's built-in fonts only cover Latin-1; anything else would print as
// garbage, so replace it rather than ship a corrupt-looking report.
const latin1 = (s: string) => s.replace(/[^\x20-\x7E -ÿ]/g, '?')
const money = (n: number) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

async function buildPdf(rows: ExpenseRow[], p: ExportParams): Promise<Buffer> {
  const { jsPDF } = await import('jspdf')
  const doc = new jsPDF({ unit: 'mm', format: 'a4' })
  const W = doc.internal.pageSize.getWidth()
  const H = doc.internal.pageSize.getHeight()
  const M = 14
  const sym = /^[\x20-\x7E]*$/.test(p.sym) ? p.sym : ''
  const symSpace = sym && /\w$/.test(sym) ? sym + ' ' : sym
  const fmt = (n: number) => symSpace + money(n)
  const total = rows.reduce((s, r) => s + Number(r.amount), 0)

  let y = M
  doc.setFont('helvetica', 'bold'); doc.setFontSize(18); doc.setTextColor(30)
  doc.text('Expense report', M, y + 6); y += 12
  doc.setFont('helvetica', 'normal'); doc.setFontSize(10); doc.setTextColor(90)
  const period = p.from || p.to ? `${p.from || 'start'}  to  ${p.to || 'today'}` : 'All dates'
  doc.text(`Period: ${period}`, M, y); y += 5
  if (p.category) { doc.text(`Category: ${latin1(p.category)}`, M, y); y += 5 }
  if (p.q) { doc.text(`Search: ${latin1(p.q)}`, M, y); y += 5 }
  doc.text(`${rows.length} expense${rows.length === 1 ? '' : 's'}   |   Total ${fmt(total)}`, M, y); y += 8

  const newPage = () => { doc.addPage(); y = M }
  const ensure = (h: number) => { if (y + h > H - 16) newPage() }

  // Summary by category
  const byCat = new Map<string, number>()
  for (const r of rows) byCat.set(r.category, (byCat.get(r.category) || 0) + Number(r.amount))
  if (byCat.size > 0) {
    doc.setFont('helvetica', 'bold'); doc.setFontSize(11); doc.setTextColor(30)
    ensure(10); doc.text('Summary by category', M, y); y += 6
    doc.setFont('helvetica', 'normal'); doc.setFontSize(10)
    for (const [cat, amt] of Array.from(byCat.entries()).sort((a, b) => b[1] - a[1])) {
      ensure(6)
      doc.setTextColor(60); doc.text(latin1(cat), M, y)
      doc.text(fmt(amt), W - M, y, { align: 'right' })
      y += 5.5
    }
    y += 5
  }

  // Line items
  const colDate = M, colVendor = M + 26, colCat = M + 104, colAmt = W - M
  const header = () => {
    doc.setFillColor(238, 240, 245); doc.rect(M - 1, y - 4.5, W - 2 * M + 2, 7, 'F')
    doc.setFont('helvetica', 'bold'); doc.setFontSize(9); doc.setTextColor(60)
    doc.text('Date', colDate, y); doc.text('Vendor', colVendor, y); doc.text('Category', colCat, y)
    doc.text('Amount', colAmt, y, { align: 'right' })
    y += 6
  }
  ensure(16); header()
  doc.setFont('helvetica', 'normal'); doc.setFontSize(9)
  for (const r of rows) {
    const vendor = doc.splitTextToSize(latin1(r.vendor), 74) as string[]
    const note = r.notes ? (doc.splitTextToSize(latin1(r.notes), 74) as string[]).slice(0, 2) : []
    const h = vendor.length * 4.2 + note.length * 3.8 + 2.5
    if (y + h > H - 16) { newPage(); header(); doc.setFont('helvetica', 'normal'); doc.setFontSize(9) }
    doc.setTextColor(30)
    doc.text(r.date, colDate, y)
    doc.text(vendor, colVendor, y)
    doc.text(latin1(r.category).slice(0, 28), colCat, y)
    doc.text(fmt(Number(r.amount)), colAmt, y, { align: 'right' })
    let ny = y + vendor.length * 4.2
    if (note.length) { doc.setTextColor(130); doc.setFontSize(8); doc.text(note, colVendor, ny); ny += note.length * 3.8; doc.setFontSize(9) }
    doc.setDrawColor(230); doc.line(M, ny - 1.2, W - M, ny - 1.2)
    y = ny + 1.3
  }
  ensure(10)
  doc.setFont('helvetica', 'bold'); doc.setFontSize(10); doc.setTextColor(30)
  doc.text('Total', colCat, y + 3); doc.text(fmt(total), colAmt, y + 3, { align: 'right' })

  const pages = doc.getNumberOfPages()
  for (let i = 1; i <= pages; i++) {
    doc.setPage(i); doc.setFont('helvetica', 'normal'); doc.setFontSize(8); doc.setTextColor(150)
    doc.text(`Generated by AskBiz on ${new Date().toISOString().slice(0, 10)}`, M, H - 8)
    doc.text(`Page ${i} of ${pages}`, W - M, H - 8, { align: 'right' })
  }
  return Buffer.from(doc.output('arraybuffer'))
}

export async function buildExport(rows: ExpenseRow[], p: ExportParams): Promise<{ filename: string; mime: string; body: Buffer }> {
  const stamp = `${p.from || 'all'}_to_${p.to || new Date().toISOString().slice(0, 10)}`
  if (p.format === 'csv') {
    return { filename: `askbiz-expenses_${stamp}.csv`, mime: 'text/csv; charset=utf-8', body: buildCsv(rows) }
  }
  return { filename: `askbiz-expenses_${stamp}.pdf`, mime: 'application/pdf', body: await buildPdf(rows, p) }
}
