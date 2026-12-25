/**
 * Reference photo resolver with full Wings Gallery parity & offline pack support:
 * - Resolves cached pack responses from `lepidoptera-id-packs-v1` first!
 * - Museum: 154 pre-cropped wing-only museum WebPs (credit "Ikiam / Wellcome Sanger Institute", 0 CAM IDs)
 *   + live attributed GBIF specimen fallback when online.
 * - Field: curated metadata-only `field_exemplars.json` (verified iNat S3 small.jpg + CC licenses & credits)
 *   + live iNaturalist Research Grade API fallback when online.
 * - Preserves country filtering + "Show all places" fallback, preferred subspecies first,
 *   grouped top-3 species for genus rows, and external guide links (BoA / Sangay / Noreste / Cotacachi).
 */
import { byPlace, countryName } from '../geo/countries'
import { PACKS_CACHE } from '../inference/publicModels'
import { type FieldExemplarAsset, mediaMetadata } from '../packs/thumbnailPack'
import { loadTaxonNames, lookupOrder } from '../taxonomy/taxonNames'

export interface ReferencePhoto {
  id: string
  url: string
  thumb: string
  taxon: string
  level: 'subspecies' | 'species'
  source: 'museum_wings' | 'gbif' | 'field_exemplars' | 'inat'
  viewLabel?: string
  credit: string
  license?: string | null
  licenseUrl?: string | null
  sourceUrl?: string | null
  country?: string | null
  place?: string | null
  cachedOffline?: boolean
}

export interface ReferenceResult {
  photos: ReferencePhoto[]
  source: 'museum_wings' | 'gbif' | 'field_exemplars' | 'inat' | 'none'
  level: 'subspecies' | 'species' | 'none'
  countryFilter: string | null
  placeFallback: boolean
  preferredSubspecies: string | null
}

type LinkMap = Record<string, string>
type TaxonLinksDoc = { boa?: LinkMap; eu_fiche?: Record<string, LinkMap>; eu_thumb?: Record<string, LinkMap> }

export interface ExternalGuideLink {
  site: string
  label: string
  url: string
}

/** License of a photo as a short label and a link. GBIF often gives only a URL; an unknown URL gets no label. */
export function licenseInfo(
  photo: Pick<ReferencePhoto, 'license' | 'licenseUrl'>,
): { label: string | null; url: string | null } | null {
  const raw = photo.license?.trim()
  if (!raw) return null
  const isUrl = /^https?:\/\//i.test(raw)
  const url = photo.licenseUrl ?? (isUrl ? raw : null)
  if (!isUrl) return { label: raw, url }
  const cc = /creativecommons\.org\/(licenses|publicdomain)\/([a-z-]+)(?:\/(\d\.\d))?/i.exec(raw)
  if (!cc) return { label: null, url }
  const code = cc[2].toLowerCase()
  if (code === 'zero') return { label: 'CC0', url }
  if (cc[1].toLowerCase() === 'publicdomain') return { label: 'Public Domain', url }
  return { label: ['CC', code.toUpperCase(), cc[3]].filter(Boolean).join(' '), url }
}

/** Credit line without a trailing "(CC ...)", because the license is shown next to it as a link. */
export function creditWithoutLicense(photo: ReferencePhoto, museumCredit: string): string {
  const base = photo.source === 'museum_wings' ? museumCredit : photo.credit
  return photo.license ? base.replace(/\s*\((?:CC|PD)[^)]*\)/i, '').trim() : base
}

/** Name searches on the general sites. Each one opens the taxon page or a list with it on top. */
export function taxonSearchLinks(taxon: string, locale: 'en' | 'es'): ExternalGuideLink[] {
  const q = encodeURIComponent(taxon)
  return [
    { site: 'inaturalist', label: 'iNaturalist', url: `https://www.inaturalist.org/taxa/search?q=${q}` },
    { site: 'gbif', label: 'GBIF', url: `https://www.gbif.org/species/search?q=${q}` },
    {
      site: 'wikipedia',
      label: 'Wikipedia',
      url: `https://${locale}.wikipedia.org/w/index.php?search=${encodeURIComponent(binomialOf(taxon))}`,
    },
  ]
}

const binomialOf = (t: string) => String(t || '').trim().split(/\s+/).slice(0, 2).join(' ')
const isTrinomial = (t: string) => String(t || '').trim().split(/\s+/).length >= 3

function validPreferredSsp(taxon: string, preferred?: string | null): string {
  const t = String(taxon || '').trim()
  const p = String(preferred || '').trim()
  if (!t || !p || isTrinomial(t) || !isTrinomial(p)) return ''
  return binomialOf(p).toLowerCase() === t.toLowerCase() ? p : ''
}

function licenseUrlFromInat(code: string | null | undefined): string | null {
  const c = String(code || '').toLowerCase()
  if (c === 'cc0') return 'https://creativecommons.org/publicdomain/zero/1.0/'
  if (c.startsWith('cc-')) return `https://creativecommons.org/licenses/${c.slice(3)}/4.0/`
  return null
}

/** iNaturalist licenses that allow showing a credited photo. No code means all rights reserved. */
const INAT_LICENSES = ['cc0', 'cc-by', 'cc-by-sa', 'cc-by-nc', 'cc-by-nc-sa', 'cc-by-nd', 'cc-by-nc-nd']

function inatPhotoSize(url: string, size: 'small' | 'medium' | 'large'): string {
  return String(url || '').replace(/\/(square|thumb|small|medium|large|original)\.(jpe?g|png|gif)/i, `/${size}.$2`)
}

export function createRefPhotoClient(opts: {
  baseUrl?: string
  fetchImpl?: typeof fetch
  cacheStorage?: CacheStorage
} = {}) {
  const baseUrl =
    opts.baseUrl ??
    (typeof location !== 'undefined'
      ? new URL((import.meta.env?.BASE_URL ?? './'), location.href).href
      : 'http://localhost/')
  const at = (rel: string) => new URL(rel.replace(/^\/+/, ''), baseUrl).href
  const fetchImpl = opts.fetchImpl ?? ((...a) => globalThis.fetch(...a))
  const getCaches = () => opts.cacheStorage ?? globalThis.caches

  let linksMemo: Promise<TaxonLinksDoc | null> | null = null
  const gbifCache = new Map<string, Promise<ReferencePhoto[]>>()
  const inatCache = new Map<string, Promise<ReferencePhoto[]>>()

  const metadata = mediaMetadata(baseUrl, opts.fetchImpl)
  const loadMuseum = () => metadata.loadMuseumIndex().catch(() => null)
  const loadField = () => metadata.loadFieldExemplars().catch(() => null)

  const loadLinks = () => {
    linksMemo ??= fetchImpl(at('data/taxon_links.json'), { credentials: 'same-origin' })
      .then((r) => (r.ok ? (r.json() as Promise<TaxonLinksDoc>) : null))
      .catch(() => null)
    return linksMemo
  }

  async function isUrlCached(url: string): Promise<boolean> {
    try {
      const cache = await getCaches()?.open(PACKS_CACHE)
      return Boolean(cache && (await cache.match(url)))
    } catch {
      return false
    }
  }

  async function gbifMuseumFallback(taxon: string, max = 6): Promise<ReferencePhoto[]> {
    const key = `${taxon}|${max}`
    if (gbifCache.has(key)) return gbifCache.get(key)!
    const job = (async (): Promise<ReferencePhoto[]> => {
      try {
        const matchRes = await fetchImpl(
          `https://api.gbif.org/v1/species/match?name=${encodeURIComponent(taxon)}`,
        )
        if (!matchRes.ok) return []
        const matchData = (await matchRes.json()) as { usageKey?: number; matchType?: string; rank?: string }
        if (!matchData.usageKey) return []
        if (
          isTrinomial(taxon) &&
          (matchData.matchType === 'HIGHERRANK' ||
            (matchData.rank && !['SUBSPECIES', 'VARIETY', 'FORM'].includes(matchData.rank.toUpperCase())))
        ) {
          return []
        }
        const occRes = await fetchImpl(
          `https://api.gbif.org/v1/occurrence/search?taxon_key=${matchData.usageKey}&media_type=StillImage&basis_of_record=PRESERVED_SPECIMEN&limit=16`,
        )
        if (!occRes.ok) return []
        const occData = (await occRes.json()) as {
          results?: {
            key?: number
            countryCode?: string
            recordedBy?: string
            license?: string
            media?: { type?: string; identifier?: string; rightsHolder?: string; license?: string }[]
          }[]
        }
        const out: ReferencePhoto[] = []
        const seen = new Set<string>()
        for (const occ of occData.results || []) {
          for (const m of occ.media || []) {
            if (m.type && m.type !== 'StillImage') continue
            if (!m.identifier || seen.has(m.identifier)) continue
            seen.add(m.identifier)
            out.push({
              id: `gbif-${occ.key ?? out.length}`,
              url: m.identifier,
              thumb: m.identifier,
              taxon,
              level: isTrinomial(taxon) ? 'subspecies' : 'species',
              source: 'gbif',
              viewLabel: 'museum specimen',
              credit: m.rightsHolder || occ.recordedBy || 'GBIF Specimen',
              license: m.license || occ.license || null,
              licenseUrl: m.license?.startsWith('http') ? m.license : null,
              sourceUrl: occ.key ? `https://www.gbif.org/occurrence/${occ.key}` : 'https://www.gbif.org',
              country: occ.countryCode || null,
            })
            if (out.length >= max) return out
          }
        }
        return out
      } catch {
        return []
      }
    })()
    gbifCache.set(key, job)
    return job
  }

  async function inatLiveFallback(taxon: string, max = 8): Promise<ReferencePhoto[]> {
    const key = `${taxon}|${max}`
    if (inatCache.has(key)) return inatCache.get(key)!
    const job = (async (): Promise<ReferencePhoto[]> => {
      try {
        const params = new URLSearchParams({
          taxon_name: taxon,
          quality_grade: 'research',
          photos: 'true',
          photo_license: INAT_LICENSES.join(','),
          per_page: String(Math.min(12, max)),
          order_by: 'votes',
        })
        const res = await fetchImpl(`https://api.inaturalist.org/v1/observations?${params}`, {
          headers: { Accept: 'application/json' },
        })
        if (!res.ok) return []
        const json = (await res.json()) as {
          results?: {
            id?: number
            uri?: string
            place_guess?: string
            taxon?: { name?: string; iconic_taxon_name?: string }
            photos?: { id?: number; url?: string; attribution?: string; license_code?: string }[]
          }[]
        }
        const out: ReferencePhoto[] = []
        for (const obs of json.results || []) {
          const sourceUrl = obs.uri?.startsWith('https://')
            ? obs.uri
            : obs.id
              ? `https://www.inaturalist.org/observations/${obs.id}`
              : null
          // The search matches observations with ANY licensed photo, so check each photo itself.
          const ph = obs.photos?.find(
            (p) => p.url && p.attribution?.trim() && INAT_LICENSES.includes(p.license_code?.toLowerCase() ?? ''),
          )
          if (!ph?.url || !ph.license_code || !ph.attribution || !sourceUrl) continue
          if (obs.taxon?.iconic_taxon_name && obs.taxon.iconic_taxon_name !== 'Insecta') continue
          out.push({
            id: `inat-${obs.id ?? ph.id ?? out.length}`,
            url: inatPhotoSize(ph.url, 'large'),
            thumb: inatPhotoSize(ph.url, 'small'),
            taxon: obs.taxon?.name || taxon,
            level: isTrinomial(obs.taxon?.name || taxon) ? 'subspecies' : 'species',
            source: 'inat',
            credit: ph.attribution,
            license: ph.license_code.toUpperCase(),
            licenseUrl: licenseUrlFromInat(ph.license_code),
            sourceUrl,
            place: obs.place_guess || null,
          })
          if (out.length >= max) break
        }
        return out
      } catch {
        return []
      }
    })()
    inatCache.set(key, job)
    return job
  }

  /** Resolve Museum references: bundled 154 wing-only crops (cached first) -> live GBIF specimen fallback when online. */
  async function museumReferences(
    taxon: string,
    optsArg: { max?: number; preferredSubspecies?: string | null; online?: boolean } = {},
  ): Promise<ReferenceResult> {
    const max = optsArg.max ?? 6
    const online = optsArg.online ?? (typeof navigator === 'undefined' ? true : navigator.onLine)
    await loadTaxonNames().catch(() => false)
    const pref = validPreferredSsp(taxon, optsArg.preferredSubspecies)
    const spName = binomialOf(taxon)
    const idx = await loadMuseum()
    const photos: ReferencePhoto[] = []
    const seen = new Set<string>()

    if (idx) {
      const namesToCheck = [...new Set([...(pref ? lookupOrder(pref) : []), ...lookupOrder(taxon), ...lookupOrder(spName)])]
      for (const name of namesToCheck) {
        const hits = idx.taxa[name]
        if (!hits?.length) continue
        for (const rec of hits) {
          const url = at(rec.path)
          if (seen.has(url)) continue
          seen.add(url)
          const cachedOffline = await isUrlCached(url)
          if (!online && !cachedOffline) continue
          photos.push({
            id: `mw-${rec.sha256.slice(0, 10)}`,
            url,
            thumb: url,
            taxon: rec.taxon,
            level: isTrinomial(rec.taxon) ? 'subspecies' : 'species',
            source: 'museum_wings',
            viewLabel: rec.view,
            credit: rec.credit,
            cachedOffline,
          })
          if (photos.length >= max) break
        }
        if (photos.length >= max) break
      }
    }

    if (photos.length > 0) {
      return {
        photos,
        source: 'museum_wings',
        level: photos[0].level,
        countryFilter: null,
        placeFallback: false,
        preferredSubspecies: pref || null,
      }
    }

    if (online) {
      const gbif = await gbifMuseumFallback(pref || taxon, max)
      if (!gbif.length && (pref || isTrinomial(taxon))) {
        const spGbif = await gbifMuseumFallback(spName, max)
        if (spGbif.length) {
          return {
            photos: spGbif,
            source: 'gbif',
            level: 'species',
            countryFilter: null,
            placeFallback: false,
            preferredSubspecies: null,
          }
        }
      }
      if (gbif.length) {
        return {
          photos: gbif,
          source: 'gbif',
          level: gbif[0].level,
          countryFilter: null,
          placeFallback: false,
          preferredSubspecies: pref || null,
        }
      }
    }

    return {
      photos: [],
      source: 'none',
      level: 'none',
      countryFilter: null,
      placeFallback: false,
      preferredSubspecies: null,
    }
  }

  /** Resolve Field references: cached pack first -> curated field_exemplars -> live iNat Research Grade when online. */
  async function fieldReferences(
    taxon: string,
    optsArg: {
      max?: number
      countryIso?: string | null
      showAllPlaces?: boolean
      preferredSubspecies?: string | null
      online?: boolean
      locale?: 'en' | 'es'
    } = {},
  ): Promise<ReferenceResult> {
    const max = optsArg.max ?? 8
    const online = optsArg.online ?? (typeof navigator === 'undefined' ? true : navigator.onLine)
    const countryIso = optsArg.showAllPlaces ? null : (optsArg.countryIso?.toUpperCase() || null)
    const pref = validPreferredSsp(taxon, optsArg.preferredSubspecies)
    const spName = binomialOf(taxon)
    await loadTaxonNames().catch(() => false)

    const doc = await loadField()
    const rawItems: { asset: FieldExemplarAsset; taxon: string; level: 'subspecies' | 'species' }[] = []
    const seenIds = new Set<string>()

    if (doc) {
      const addFromName = (name: string, level: 'subspecies' | 'species') => {
        for (const n of lookupOrder(name)) {
          const entry = doc.taxa[n]
          if (!entry) continue
          for (const pid of entry.photoIds) {
            if (seenIds.has(pid)) continue
            const asset = doc.assets[pid]
            if (!asset) continue
            seenIds.add(pid)
            rawItems.push({ asset, taxon: n, level })
          }
        }
      }
      if (pref) addFromName(pref, 'subspecies')
      if (isTrinomial(taxon)) addFromName(taxon, 'subspecies')
      addFromName(spName, 'species')
    }

    const mapped: ReferencePhoto[] = []
    for (const item of rawItems) {
      const cachedOffline = await isUrlCached(item.asset.smallUrl)
      if (!online && !cachedOffline) continue
      mapped.push({
        id: `fe-${item.asset.photoId}`,
        url: online ? item.asset.mediumUrl : item.asset.smallUrl,
        thumb: item.asset.smallUrl,
        taxon: item.taxon,
        level: item.level,
        source: 'field_exemplars',
        credit: item.asset.attribution,
        license: item.asset.license,
        licenseUrl: item.asset.licenseUrl,
        sourceUrl: item.asset.sourceUrl,
        country: item.asset.country,
        place: item.asset.country ? countryName(item.asset.country, optsArg.locale ?? 'en') : null,
        cachedOffline,
      })
    }

    if (mapped.length > 0) {
      let placeFallback = false
      let ordered = mapped
      if (countryIso) {
        const inCountry = mapped.filter((p) => p.country?.toUpperCase() === countryIso)
        if (inCountry.length > 0) {
          ordered = inCountry
        } else {
          placeFallback = true
          ordered = byPlace(mapped, { home: [countryIso] }, (p) => p.country)
        }
      }
      return {
        photos: ordered.slice(0, max),
        source: 'field_exemplars',
        level: ordered[0].level,
        countryFilter: countryIso && !placeFallback ? countryIso : null,
        placeFallback,
        preferredSubspecies: pref || null,
      }
    }

    if (online) {
      const live = await inatLiveFallback(pref || taxon, max)
      if (live.length) {
        return {
          photos: live,
          source: 'inat',
          level: live[0].level,
          countryFilter: null,
          placeFallback: Boolean(countryIso),
          preferredSubspecies: pref || null,
        }
      }
      if (pref || isTrinomial(taxon)) {
        const spLive = await inatLiveFallback(spName, max)
        if (spLive.length) {
          return {
            photos: spLive,
            source: 'inat',
            level: 'species',
            countryFilter: null,
            placeFallback: Boolean(countryIso),
            preferredSubspecies: null,
          }
        }
      }
    }

    return {
      photos: [],
      source: 'none',
      level: 'none',
      countryFilter: null,
      placeFallback: false,
      preferredSubspecies: null,
    }
  }

  /** Grouped top-3 species comparison photos when the user selects a Genus row in the Candidate Tree. */
  async function genusGroupReferences(
    topSpecies: readonly string[],
    sourceKind: 'field' | 'museum',
    optsArg: { countryIso?: string | null; showAllPlaces?: boolean; online?: boolean } = {},
  ): Promise<{ taxon: string; photos: ReferencePhoto[] }[]> {
    const picks = topSpecies.slice(0, 3)
    const results = await Promise.all(
      picks.map(async (sp) => {
        const res =
          sourceKind === 'museum'
            ? await museumReferences(sp, { max: 2, online: optsArg.online })
            : await fieldReferences(sp, {
                max: 2,
                countryIso: optsArg.countryIso,
                showAllPlaces: optsArg.showAllPlaces,
                online: optsArg.online,
              })
        return { taxon: sp, photos: res.photos }
      }),
    )
    return results
  }

  /**
   * External field guide links (Butterflies of America, Sangay, Noreste, Cotacachi). The three Ecuadorian
   * sites sit one level deeper: `eu_fiche` holds their species pages and `eu_thumb` their genus pages.
   */
  async function externalLinksFor(taxon: string): Promise<ExternalGuideLink[]> {
    await loadTaxonNames().catch(() => false)
    const links = await loadLinks()
    if (!links) return []
    const sp = binomialOf(taxon)
    const genus = taxon.split(/\s+/)[0] || ''
    const names = [...new Set([...lookupOrder(taxon), ...lookupOrder(sp), genus])].filter(Boolean)
    const sites: [site: string, label: string, maps: (Record<string, string> | undefined)[]][] = [
      ['boa', 'Butterflies of America', [links.boa]],
      ['sangay', 'Butterflies of Sangay', [links.eu_fiche?.sangay, links.eu_thumb?.sangay]],
      ['noreste', 'Mariposas del Noreste', [links.eu_fiche?.noreste, links.eu_thumb?.noreste]],
      ['cotacachi', 'Mariposas de Cotacachi', [links.eu_fiche?.cotacachi, links.eu_thumb?.cotacachi]],
    ]
    const out: ExternalGuideLink[] = []
    for (const [site, label, maps] of sites) {
      // The most exact name wins; for the same name, the species page goes before the thumbnails.
      const url = names.flatMap((n) => maps.map((map) => map?.[n])).find(Boolean)
      if (url) out.push({ site, label, url })
    }
    return out
  }

  return {
    museumReferences,
    fieldReferences,
    genusGroupReferences,
    externalLinksFor,
  }
}
