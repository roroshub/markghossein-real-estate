import { describe, it, expect, vi, beforeEach } from 'vitest'

// In-memory stand-in for the BLOG_CACHE KV binding.
const store = new Map<string, { value: string | ArrayBuffer; metadata?: unknown }>()
const waits: Promise<unknown>[] = []
let bound = true

const fakeKv = {
  async get(key: string, opts?: { type?: string }) {
    const e = store.get(key)
    if (!e) return null
    return opts?.type === 'json' ? JSON.parse(e.value as string) : e.value
  },
  async put(key: string, value: string | ArrayBuffer, opts?: { metadata?: unknown }) {
    store.set(key, { value, metadata: opts?.metadata })
  },
  async getWithMetadata(key: string) {
    const e = store.get(key)
    return { value: (e?.value as ArrayBuffer) ?? null, metadata: e?.metadata ?? null }
  },
}

vi.mock('@opennextjs/cloudflare', () => ({
  getCloudflareContext: () => ({
    env: bound ? { BLOG_CACHE: fakeKv } : {},
    ctx: { waitUntil: (p: Promise<unknown>) => waits.push(p) },
  }),
}))

const { cachedJson, bumpBlogVersion, cachedImage } = await import('../lib/cache')
const settle = () => Promise.all(waits.splice(0))

beforeEach(() => {
  store.clear()
  waits.length = 0
  bound = true
})

describe('cachedJson', () => {
  it('loads once, then serves from cache', async () => {
    const load = vi.fn(async () => [{ id: 1 }])
    expect(await cachedJson('k', load)).toEqual([{ id: 1 }])
    await settle()
    expect(await cachedJson('k', load)).toEqual([{ id: 1 }])
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('caches null results too', async () => {
    const load = vi.fn(async () => null)
    await cachedJson('missing', load)
    await settle()
    expect(await cachedJson('missing', load)).toBeNull()
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('reloads after an admin write bumps the version', async () => {
    let n = 0
    const load = vi.fn(async () => ++n)
    expect(await cachedJson('k', load)).toBe(1)
    await settle()
    await bumpBlogVersion()
    expect(await cachedJson('k', load)).toBe(2)
  })

  it('falls through to the loader when no KV is bound', async () => {
    bound = false
    const load = vi.fn(async () => 'x')
    await cachedJson('k', load)
    await cachedJson('k', load)
    expect(load).toHaveBeenCalledTimes(2)
  })
})

describe('cachedImage', () => {
  it('stores bytes and mime type', async () => {
    const load = vi.fn(async () => ({ mime: 'image/webp', data: new Uint8Array([1, 2, 3]) }))
    await cachedImage('a.webp', load)
    await settle()
    const hit = await cachedImage('a.webp', load)
    expect(hit?.mime).toBe('image/webp')
    expect(Array.from(hit!.data)).toEqual([1, 2, 3])
    expect(load).toHaveBeenCalledTimes(1)
  })
})
