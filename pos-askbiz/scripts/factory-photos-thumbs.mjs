// One-off: creates the small preview copy (<name>_t.jpg, ~480px) for factory photos uploaded before thumbnails
// existed, so lists stop downloading ~160 KB originals for 44px previews (lib/factory-photos.ts falls back to the
// original until a thumbnail exists). Dry run by default; add --apply to write.
//
// Cost note: this downloads each original ONCE (~312 MB for factory-captures) — that counts toward Supabase
// egress, so run it in a fresh billing month / with headroom. Safe to re-run: existing thumbnails are skipped.
//
//   NEXT_PUBLIC_SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... node scripts/factory-photos-thumbs.mjs
//   NEXT_PUBLIC_SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... node scripts/factory-photos-thumbs.mjs --apply
import { createClient } from '@supabase/supabase-js'
import sharp from 'sharp'

const APPLY = process.argv.includes('--apply')
const url = process.env.NEXT_PUBLIC_SUPABASE_URL
const key = process.env.SUPABASE_SERVICE_ROLE_KEY
if (!url || !key) { console.error('Set NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY'); process.exit(1) }
const db = createClient(url, key, { auth: { persistSession: false } })

const BUCKETS = ['factory-captures', 'factory-batch-events', 'factory-quality-photos', 'factory-shift-photos', 'factory-downtime-photos', 'factory-waybill-photos']
const thumbOf = p => p.replace(/\.jpg$/i, '_t.jpg')
const totals = { made: 0, had: 0, failed: 0 }

async function walk(bucket, prefix = '') {
  const out = []
  for (let offset = 0; ; offset += 1000) {
    const { data, error } = await db.storage.from(bucket).list(prefix, { limit: 1000, offset })
    if (error) { console.error(`${bucket}/${prefix}: ${error.message}`); break }
    if (!data?.length) break
    for (const it of data) {
      if (it.id) out.push(prefix ? `${prefix}/${it.name}` : it.name) // file
      else out.push(...await walk(bucket, prefix ? `${prefix}/${it.name}` : it.name)) // folder
    }
    if (data.length < 1000) break
  }
  return out
}

for (const bucket of BUCKETS) {
  const files = await walk(bucket)
  const set = new Set(files)
  const todo = files.filter(p => /\.jpg$/i.test(p) && !/_t\.jpg$/i.test(p) && !set.has(thumbOf(p)))
  totals.had += files.filter(p => /_t\.jpg$/i.test(p)).length
  console.log(`${bucket}: ${files.length} files, ${todo.length} need a thumbnail`)
  if (!APPLY) continue
  for (const p of todo) {
    try {
      const { data: blob, error } = await db.storage.from(bucket).download(p)
      if (error || !blob) throw error || new Error('empty')
      const thumb = await sharp(Buffer.from(await blob.arrayBuffer())).rotate()
        .resize({ width: 480, height: 480, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 68 }).toBuffer()
      const { error: upErr } = await db.storage.from(bucket).upload(thumbOf(p), thumb, { contentType: 'image/jpeg', upsert: true })
      if (upErr) throw upErr
      totals.made++
    } catch (e) { totals.failed++; console.error(`  ${bucket}/${p}: ${e?.message || e}`) }
  }
}
console.log(APPLY ? `Done: ${totals.made} thumbnails created, ${totals.failed} failed.` : 'Dry run only — re-run with --apply to create them.')
