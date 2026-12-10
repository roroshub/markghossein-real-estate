import { getCloudflareContext } from '@opennextjs/cloudflare'

// Read-through cache for blog data in Workers KV (binding BLOG_CACHE).
//
// Why: every page view (and every crawler hit) used to query Neon directly,
// which kept the database awake ~20 hours a day and billed compute for it.
// With this cache the database is only touched on a miss, a few times a day.
//
// Freshness: post data keys include a version number. Any admin write
// (create / update / delete) bumps the version, so the next request sees the
// change everywhere within about a minute (KV propagation). Entries also
// expire on their own after DATA_TTL as a safety net.
//
// If the binding is missing (e.g. a plain `next dev` without it) every helper
// falls straight through to the loader, so the site still works uncached.

const VERSION_KEY = 'blog:version'
const DATA_TTL = 60 * 60 * 24 // 1 day
const IMAGE_TTL = 60 * 60 * 24 * 30 // 30 days; image keys are immutable

type KV = {
  get(key: string, opts?: { type?: string; cacheTtl?: number }): Promise<unknown>
  put(key: string, value: string | ArrayBuffer, opts?: { expirationTtl?: number; metadata?: unknown }): Promise<void>
  getWithMetadata<M>(key: string, opts?: { type: 'arrayBuffer'; cacheTtl?: number }): Promise<{ value: ArrayBuffer | null; metadata: M | null }>
}

function kv(): KV | null {
  try {
    const env = getCloudflareContext().env as unknown as { BLOG_CACHE?: KV }
    return env.BLOG_CACHE ?? null
  } catch {
    return null
  }
}

// Keep a cache write alive after the response is sent, without delaying it.
function background(p: Promise<unknown>) {
  const safe = p.catch((err) => console.error('[cache] write failed', err))
  try {
    getCloudflareContext().ctx.waitUntil(safe)
  } catch {
    /* not on a Worker: the promise still runs */
  }
}

async function version(store: KV): Promise<string> {
  // cacheTtl lets the edge reuse the value briefly instead of reading KV every time.
  const v = (await store.get(VERSION_KEY, { cacheTtl: 60 })) as string | null
  return v ?? '0'
}

/** Cache a JSON-serialisable result of `load` under `key` until the next admin write. */
export async function cachedJson<T>(key: string, load: () => Promise<T>): Promise<T> {
  const store = kv()
  if (!store) return load()

  let fullKey: string
  try {
    fullKey = `blog:v${await version(store)}:${key}`
    const hit = (await store.get(fullKey, { type: 'json' })) as { v: T } | null
    if (hit) return hit.v
  } catch (err) {
    console.error('[cache] read failed', err)
    return load()
  }

  const value = await load()
  background(store.put(fullKey, JSON.stringify({ v: value }), { expirationTtl: DATA_TTL }))
  return value
}

/** Call after any change to posts so cached reads pick it up. */
export async function bumpBlogVersion(): Promise<void> {
  const store = kv()
  if (!store) return
  try {
    await store.put(VERSION_KEY, String(Date.now()))
  } catch (err) {
    console.error('[cache] version bump failed', err)
  }
}

type ImageMeta = { mime: string }

/** Cache image bytes by their immutable key. */
export async function cachedImage(
  key: string,
  load: () => Promise<{ mime: string; data: Uint8Array } | null>,
): Promise<{ mime: string; data: Uint8Array } | null> {
  const store = kv()
  if (!store) return load()

  const fullKey = `img:${key}`
  try {
    const hit = await store.getWithMetadata<ImageMeta>(fullKey, { type: 'arrayBuffer', cacheTtl: 3600 })
    if (hit.value && hit.metadata) return { mime: hit.metadata.mime, data: new Uint8Array(hit.value) }
  } catch (err) {
    console.error('[cache] image read failed', err)
    return load()
  }

  const img = await load()
  if (img) {
    const buf = img.data.buffer.slice(img.data.byteOffset, img.data.byteOffset + img.data.byteLength) as ArrayBuffer
    background(store.put(fullKey, buf, { expirationTtl: IMAGE_TTL, metadata: { mime: img.mime } satisfies ImageMeta }))
  }
  return img
}
