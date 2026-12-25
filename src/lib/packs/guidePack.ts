/**
 * Confirmar Field Guides pack: every step panel of the 91 guides, plus the preview strip of each. The
 * images carry no text, so one pack serves both languages; the bilingual text itself ships with the app
 * shell. Stored inside `lepidoptera-id-packs-v1` (never evicted by Service Worker shell updates).
 */
import { guidePanels, loadNativeGuides, panelUrl, type GuideLocale, type NativeGuide } from '../confirmar/nativeGuides'
import { PACKS_CACHE } from '../inference/publicModels'
import { sha256Hex } from '../inference/sha256'
import { DownloadError, retry } from './resumable'
import { fetchAndCacheNonOpaque, VERIFIED_HEADER, type ExpectedImage, type MediaPackProgress } from './thumbnailPack'

export interface GuidePackStatus {
  /** Guides with every panel and the preview saved and verified. */
  cached: number
  /** Bytes of all saved images, including those of partly saved guides. */
  cachedBytes?: number
  total: number
  totalBytes: number
  /** Full-page plates of an older version, kept until the new pack is complete. */
  legacyPlates?: number
}

type GuideImage = ExpectedImage & { path: string }

const CONCURRENCY = 4

const imagesOf = (guide: NativeGuide): GuideImage[] => [...guidePanels(guide), guide.thumb]

export function createGuidePackManager(opts: {
  baseUrl?: string
  cacheStorage?: CacheStorage
  fetchImpl?: typeof fetch
} = {}) {
  const baseUrl =
    opts.baseUrl ??
    (typeof location !== 'undefined'
      ? new URL((import.meta.env?.BASE_URL ?? './'), location.href).href
      : 'http://localhost/')
  const fetchImpl = opts.fetchImpl ?? ((...a) => globalThis.fetch(...a))
  const openPacks = () => (opts.cacheStorage ?? globalThis.caches).open(PACKS_CACHE)
  const getDoc = () => loadNativeGuides(baseUrl, fetchImpl)

  /** The bucket belongs to the whole origin, so only files below this deployment's own folder are ours. */
  const root = new URL('./', baseUrl)
  const urlOf = (image: GuideImage) => panelUrl(image, root.href)
  const isUnder = (...folders: string[]) => (url: string) => {
    const { origin, pathname } = new URL(url)
    return origin === root.origin && folders.some((f) => pathname.startsWith(`${root.pathname}confirmar/${f}/`))
  }
  const isImage = isUnder('panels', 'thumbs')
  /** Full-page EN and ES plates saved by versions before the single bilingual pack. */
  const isLegacyPlate = isUnder('cards')

  async function urlsIn(cache: Cache): Promise<string[]> {
    return (await cache.keys()).map((req) => req.url)
  }

  async function deleteWhere(cache: Cache, unwanted: (url: string) => boolean): Promise<void> {
    for (const req of await cache.keys()) if (unwanted(req.url)) await cache.delete(req)
  }

  /** Files saved before downloads were checked, and found correct since. */
  const checkedLater = new Set<string>()

  async function isVerified(cache: Cache, image: GuideImage): Promise<boolean> {
    const url = urlOf(image)
    const hit = await cache.match(url)
    if (!hit) return false
    if (hit.headers.get(VERIFIED_HEADER) === image.sha256 || checkedLater.has(url)) return true
    const body = await hit.arrayBuffer()
    const good = body.byteLength === image.bytes && (await sha256Hex(body)) === image.sha256
    if (good) checkedLater.add(url)
    return good
  }

  /** URLs of the saved images whose content is the reviewed one. */
  async function savedImages(cache: Cache, images: GuideImage[]): Promise<Set<string>> {
    const present = new Set(await urlsIn(cache))
    const found = await Promise.all(
      images.map(async (image) => (present.has(urlOf(image)) && (await isVerified(cache, image)) ? [urlOf(image)] : [])),
    )
    return new Set(found.flat())
  }

  async function inventory() {
    const [doc, cache] = await Promise.all([getDoc(), openPacks()])
    const guides = Object.values(doc.guides)
    const saved = await savedImages(cache, guides.flatMap(imagesOf))
    const complete = guides.filter((g) => imagesOf(g).every((i) => saved.has(urlOf(i))))
    return { doc, cache, guides, saved, complete }
  }

  async function cachedGuideIds(): Promise<Set<string>> {
    return new Set((await inventory()).complete.map((g) => g.cardId))
  }

  async function status(): Promise<GuidePackStatus> {
    const { doc, cache, guides, saved, complete } = await inventory()
    const legacyPlates = (await urlsIn(cache)).filter(isLegacyPlate).length
    return {
      cached: complete.length,
      cachedBytes: guides.flatMap(imagesOf).reduce((sum, i) => sum + (saved.has(urlOf(i)) ? i.bytes : 0), 0),
      total: doc.counts.guides,
      totalBytes: doc.counts.panelBytes + doc.counts.thumbBytes,
      ...(legacyPlates ? { legacyPlates } : {}),
    }
  }

  async function countCachedGuides(): Promise<number> {
    return (await cachedGuideIds()).size
  }

  /** True when every step panel of this guide is saved, which is all that reading or exporting it needs. */
  async function isGuideCached(cardId: string): Promise<boolean> {
    const guide = (await getDoc()).guides[cardId]
    if (!guide) return false
    const cache = await openPacks()
    return (await Promise.all(guidePanels(guide).map((p) => isVerified(cache, p)))).every(Boolean)
  }

  /** The older version's full-page plate of this guide, preferably in this language. */
  async function legacyPlateUrl(cardId: string, locale: GuideLocale): Promise<string | null> {
    const cache = await openPacks()
    for (const lang of locale === 'es' ? ['es', 'en'] : ['en', 'es']) {
      const url = new URL(`confirmar/cards/${lang}/${cardId}.webp`, root).href
      if (await cache.match(url, { ignoreSearch: true })) return url
    }
    return null
  }

  /**
   * Whether files of an older version are saved, and if so whether this version's pack can already
   * replace them. Without the guide list nothing can be compared, so the old files count as needed.
   */
  async function upgradeState(): Promise<'none' | 'incomplete' | 'complete'> {
    const saved = await urlsIn(await openPacks())
    const legacy = saved.some(isLegacyPlate)
    if (!legacy) {
      const images = saved.filter(isImage)
      const doc = images.length ? await getDoc().catch(() => null) : null
      if (!doc) return 'none'
      const wanted = new Set(Object.values(doc.guides).flatMap(imagesOf).map(urlOf))
      if (images.every((url) => wanted.has(url))) return 'none'
    }
    const current = await inventory().catch(() => null)
    return current && current.complete.length === current.guides.length ? 'complete' : 'incomplete'
  }

  /** Frees the files of older versions, but only once every file that replaces them is verified. */
  async function pruneSuperseded(): Promise<void> {
    const { cache, guides, complete } = await inventory()
    if (complete.length < guides.length) return
    const wanted = new Set(guides.flatMap(imagesOf).map(urlOf))
    await deleteWhere(cache, (url) => isLegacyPlate(url) || (isImage(url) && !wanted.has(url)))
  }

  async function downloadGuides(
    onProgress: (p: MediaPackProgress) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const { doc, cache, guides, saved } = await inventory()
    if (signal?.aborted) throw new DownloadError('cancelled')
    const images = guides.flatMap(imagesOf)

    const totalCount = images.length
    const totalBytes = doc.counts.panelBytes + doc.counts.thumbBytes
    let doneCount = 0
    let doneBytes = 0
    const waiting = new Set<GuideImage>()
    const report = () =>
      onProgress({ doneCount, totalCount, doneBytes, totalBytes, waiting: waiting.size > 0 })

    const missing: GuideImage[] = []
    for (const image of images) {
      if (!saved.has(urlOf(image))) missing.push(image)
      else {
        doneCount++
        doneBytes += image.bytes
      }
    }
    report()

    // The first failure stops the other workers, and nothing returns before their last write has settled.
    const group = new AbortController()
    const stop = () => group.abort()
    signal?.addEventListener('abort', stop)
    if (signal?.aborted) stop()

    async function worker(): Promise<void> {
      for (let image = missing.shift(); image; image = missing.shift()) {
        const current = image
        const url = urlOf(current)
        // A damaged copy must go first: the Service Worker would answer this very request with it.
        await cache.delete(url)
        await retry(
          () => fetchAndCacheNonOpaque(cache, url, { fetchImpl, signal: group.signal, externalCors: false, expected: current }),
          (on) => {
            if (on) waiting.add(current)
            else waiting.delete(current)
            report()
          },
          group.signal,
        )
        doneCount++
        doneBytes += current.bytes
        report()
      }
    }

    const workers = Array.from({ length: CONCURRENCY }, worker)
    try {
      await Promise.all(workers)
    } finally {
      stop()
      signal?.removeEventListener('abort', stop)
      await Promise.allSettled(workers)
    }
    if (signal?.aborted) throw new DownloadError('cancelled')
    // Without Web Locks, another tab may have deleted files that were already counted.
    if ((await savedImages(cache, images)).size < totalCount) throw new DownloadError('changed')
    await pruneSuperseded()
  }

  async function removeGuides(): Promise<void> {
    await deleteWhere(await openPacks(), (url) => isLegacyPlate(url) || isImage(url))
  }

  return {
    status,
    cachedGuideIds,
    countCachedGuides,
    isGuideCached,
    legacyPlateUrl,
    upgradeState,
    pruneSuperseded,
    downloadGuides,
    removeGuides,
  }
}
