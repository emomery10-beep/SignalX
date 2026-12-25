// Private storage for factory photos (captures, shifts, downtime, waybills, quality checks, batch events).
//
// Photos used to be saved with a 10-year signed URL written into the row — anyone who ever saw the URL
// kept access for a decade — and, if the upload failed, the whole image was stored as base64 inside the
// table (then returned by every list call). Now a row stores only a reference, `sb://<bucket>/<path>`,
// and every API response swaps it for a short-lived signed URL at read time. Old rows (plain URLs or
// data: URLs) pass through untouched until scripts/factory-photos-migrate.mjs converts them.
//
// NOTE: a copy lives in lib/factory-photos.ts (root app) — the two apps are deployed separately. Change both
// together. The only difference: thumbnail creation at upload (storeThumb, needs `sharp`) exists only here.

export const PHOTO_REF_PREFIX = 'sb://'
export const PHOTO_URL_TTL_SECONDS = 60 * 60 // 1 hour: enough for a screen, useless as a shared link

// Signed URLs are cached per server instance for ~50 min (< the 1h TTL) so repeated list calls hand the
// browser the SAME url. A new url each call made the browser re-download every photo on every 30s poll
// (the main source of Supabase storage egress); a stable url lets the browser's HTTP cache serve it.
const URL_CACHE_MS = 50 * 60 * 1000
const URL_CACHE_MAX = 5000
const urlCache = new Map<string, { url: string; exp: number }>()
const cacheKey = (bucket: string, path: string) => [bucket, path].join("/")
function cacheGet(bucket: string, path: string): string | null {
  const hit = urlCache.get(cacheKey(bucket, path))
  if (!hit) return null
  if (hit.exp < Date.now()) { urlCache.delete(cacheKey(bucket, path)); return null }
  return hit.url
}
function cacheSet(bucket: string, path: string, url: string) {
  if (urlCache.size >= URL_CACHE_MAX) urlCache.delete(urlCache.keys().next().value as string)
  urlCache.set(cacheKey(bucket, path), { url, exp: Date.now() + URL_CACHE_MS })
}

export const isPhotoRef = (v: unknown): v is string => typeof v === 'string' && v.startsWith(PHOTO_REF_PREFIX)

function splitRef(ref: string): { bucket: string; path: string } | null {
  const rest = ref.slice(PHOTO_REF_PREFIX.length)
  const i = rest.indexOf('/')
  return i > 0 && i < rest.length - 1 ? { bucket: rest.slice(0, i), path: rest.slice(i + 1) } : null
}

/** Small copy of a photo (~480px, ~25 KB vs ~160 KB), written next to the original at upload time. */
export const thumbPath = (path: string) => path.replace(/\.jpg$/i, '_t.jpg')

export interface StoredPhoto { ok: boolean; ref: string; error: string }

/** Best effort: a missing/failed thumbnail must never fail the capture (readers fall back to the original). */
async function storeThumb(service: any, bucket: string, path: string, original: Buffer) {
  try {
    const sharp = (await import('sharp')).default
    const thumb = await sharp(original).rotate().resize({ width: 480, height: 480, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 68 }).toBuffer()
    await service.storage.from(bucket).upload(thumbPath(path), thumb, { contentType: 'image/jpeg', upsert: true })
  } catch { /* ignore */ }
}

/**
 * Uploads a base64 / data-URL image into a PRIVATE bucket and returns its reference. A missing bucket is
 * created (private) and the upload retried once, so a fresh environment still works. Never falls back to
 * storing the image in the database: on failure the caller returns an error and the client retries
 * (the offline queue keeps the capture).
 */
export async function storeFactoryPhoto(service: any, bucket: string, ownerId: string, name: string, image: string): Promise<StoredPhoto> {
  const base64 = image.replace(/^data:image\/\w+;base64,/, '')
  const buffer = Buffer.from(base64, 'base64')
  const path = `${ownerId}/${name}_${Date.now()}.jpg`
  const put = () => service.storage.from(bucket).upload(path, buffer, { contentType: 'image/jpeg', upsert: false })
  try {
    let { error } = await put()
    if (error) {
      await service.storage.createBucket(bucket, { public: false }).catch(() => null)
      ;({ error } = await put())
    }
    if (error) return { ok: false, ref: '', error: String(error.message || error) }
    await storeThumb(service, bucket, path, buffer)
    return { ok: true, ref: `${PHOTO_REF_PREFIX}${bucket}/${path}`, error: '' }
  } catch (e: any) {
    return { ok: false, ref: '', error: String(e?.message || e) }
  }
}

/** A reference becomes a short-lived signed URL; anything else (legacy URL, data: URL, empty) is returned as is. */
export async function signPhotoRef(service: any, value: string | null | undefined): Promise<string | null> {
  if (!value) return value ?? null
  if (!isPhotoRef(value)) return value
  const parts = splitRef(value)
  if (!parts) return null
  const cached = cacheGet(parts.bucket, parts.path)
  if (cached) return cached
  const { data, error } = await service.storage.from(parts.bucket).createSignedUrl(parts.path, PHOTO_URL_TTL_SECONDS)
  if (error || !data?.signedUrl) return null
  cacheSet(parts.bucket, parts.path, data.signedUrl)
  return data.signedUrl
}

/** Signs the named photo fields on a row or list of rows (one batched call per bucket). Returns new objects. */
export async function signPhotoFields<T extends Record<string, any>>(service: any, rows: T[], fields: string[]): Promise<T[]> {
  const byBucket = new Map<string, Set<string>>()
  for (const r of rows) for (const f of fields) {
    const v = r?.[f]
    if (!isPhotoRef(v)) continue
    const p = splitRef(v)
    if (!p) continue
    if (!byBucket.has(p.bucket)) byBucket.set(p.bucket, new Set())
    byBucket.get(p.bucket)!.add(p.path)
  }
  const signed = new Map<string, string>() // ref → url
  await Promise.all([...byBucket].map(async ([bucket, paths]) => {
    const list: string[] = []
    for (const p of paths) {
      const hit = cacheGet(bucket, p)
      if (hit) signed.set(`${PHOTO_REF_PREFIX}${bucket}/${p}`, hit)
      else list.push(p)
    }
    if (!list.length) return
    const { data } = await service.storage.from(bucket).createSignedUrls(list, PHOTO_URL_TTL_SECONDS)
    for (const d of data || []) if (d?.signedUrl && d.path) { signed.set(`${PHOTO_REF_PREFIX}${bucket}/${d.path}`, d.signedUrl); cacheSet(bucket, d.path, d.signedUrl) }
  }))
  return rows.map(r => {
    const copy: Record<string, any> = { ...r }
    for (const f of fields) if (isPhotoRef(copy[f])) copy[f] = signed.get(copy[f]) ?? null
    return copy as T
  })
}

/** Convenience for a single row. */
export async function signPhotoRow<T extends Record<string, any>>(service: any, row: T, fields: string[]): Promise<T> {
  return (await signPhotoFields(service, [row], fields))[0]
}

/**
 * Replaces every `sb://` photo reference anywhere inside an API payload (rows, nested joins, arrays) with a
 * short-lived signed URL. Returns a copy; non-reference values are untouched. Use on the way out of any
 * route that returns rows with photo columns, so no handler has to know which fields hold photos.
 */
export async function signPayload<T>(service: any, payload: T): Promise<T> {
  const refs = new Set<string>()
  const collect = (v: any, depth: number) => {
    if (depth > 6 || v === null || typeof v !== 'object') { if (isPhotoRef(v)) refs.add(v); return }
    for (const k of Object.keys(v)) collect(v[k], depth + 1)
  }
  collect(payload, 0)
  if (refs.size === 0) return payload

  // Lists show small previews, so every ref is signed twice: the original, and its thumbnail (written at
  // upload). A photo with no thumbnail yet (older rows, until scripts/factory-photos-thumbs.mjs runs) simply
  // falls back to the original. The browser then downloads ~25 KB per preview instead of ~160 KB; the
  // original stays available next to it as `<key>_full` for zoom/detail views.
  const byBucket = new Map<string, string[]>()
  for (const r of refs) {
    const p = splitRef(r)
    if (!p) continue
    byBucket.set(p.bucket, [...(byBucket.get(p.bucket) || []), p.path, thumbPath(p.path)])
  }
  const signed = new Map<string, string>()
  await Promise.all([...byBucket].map(async ([bucket, paths]) => {
    const list: string[] = []
    for (const p of paths) {
      const hit = cacheGet(bucket, p)
      if (hit) signed.set(`${PHOTO_REF_PREFIX}${bucket}/${p}`, hit)
      else list.push(p)
    }
    if (!list.length) return
    const { data } = await service.storage.from(bucket).createSignedUrls(list, PHOTO_URL_TTL_SECONDS)
    for (const d of data || []) if (d?.signedUrl && d.path) { signed.set(`${PHOTO_REF_PREFIX}${bucket}/${d.path}`, d.signedUrl); cacheSet(bucket, d.path, d.signedUrl) }
  }))
  const urls = (ref: string) => {
    const p = splitRef(ref)
    if (!p) return { full: null as string | null, thumb: null as string | null }
    return {
      full: signed.get(ref) ?? null,
      thumb: signed.get(`${PHOTO_REF_PREFIX}${p.bucket}/${thumbPath(p.path)}`) ?? null,
    }
  }
  const swap = (v: any, depth: number): any => {
    if (isPhotoRef(v)) { const u = urls(v); return u.thumb ?? u.full }
    if (depth > 6 || v === null || typeof v !== 'object') return v
    if (Array.isArray(v)) return v.map(x => swap(x, depth + 1))
    const out: Record<string, any> = {}
    for (const k of Object.keys(v)) {
      const x = v[k]
      if (isPhotoRef(x)) {
        const u = urls(x)
        out[k] = u.thumb ?? u.full
        out[`${k}_full`] = u.full
      } else out[k] = swap(x, depth + 1)
    }
    return out
  }
  return swap(payload, 0)
}
