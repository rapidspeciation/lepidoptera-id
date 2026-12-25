/**
 * WGT1 binary 0.5° spatial GBIF prior (100 km Gaussian kernel, country, Ecuador regions,
 * and optional elevation factor). Applied ONCE client-side on unprioritized `full_leaves`.
 */
import type { EcRegion, LocationFilter } from '../inference/types'

const MAGIC = 0x31544757
export const LOW_G = 0.1

export const EC_REGIONS: readonly EcRegion[] = ['Costa', 'Sierra', 'Oriente', 'Galapagos']

export interface SpatialPriorCfg {
  variant?: 'exp' | 'ratio'
  a?: number
  b: number
  lam: number
  h_km?: number
  lamE?: number
  sigma?: number
}

export interface GeoPriorMeta {
  res: number
  tile_deg?: number
  tiles: string[]
  species: string[]
  n_records: number[]
  ec_regions: string[]
  ec_region_counts: Record<string, number[]>
  country_counts: Record<string, Record<string, number>>
  elev_lo?: (number | null)[]
  elev_hi?: (number | null)[]
  settings: {
    coords_only: SpatialPriorCfg
    coords_elev?: SpatialPriorCfg
    ec_region: SpatialPriorCfg
    country_only: SpatialPriorCfg
  }
}

export interface ParsedTile {
  nCells: number
  nPairs: number
  res: number
  cellId: Uint32Array
  offset: Uint32Array
  species: Uint16Array
  count: Uint16Array
}

export interface SpatialPrior {
  mode: 'coords' | 'country' | 'region'
  lam: number
  known(species: string): boolean
  weight(species: string): number
  low(species: string): boolean
  g(species: string): number | null
}

async function gunzipToArrayBuffer(resp: Response): Promise<ArrayBuffer> {
  if (!resp || resp.ok === false) throw new Error(`geo fetch failed (${resp?.status})`)
  const buf = await resp.arrayBuffer()
  const b = new Uint8Array(buf, 0, Math.min(2, buf.byteLength))
  if (!(b[0] === 0x1f && b[1] === 0x8b)) return buf
  if (typeof DecompressionStream !== 'undefined') {
    const ds = new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'))
    return await new Response(ds).arrayBuffer()
  }
  throw new Error('DecompressionStream not available')
}

export function parseTile(buf: ArrayBuffer): ParsedTile {
  const h = new DataView(buf)
  if (h.getUint32(0, true) !== MAGIC) throw new Error('bad tile magic')
  const nCells = h.getUint32(4, true)
  const nPairs = h.getUint32(8, true)
  const res = h.getFloat32(12, true)
  let o = 16
  const cellId = new Uint32Array(buf, o, nCells)
  o += 4 * nCells
  const offset = new Uint32Array(buf, o, nCells + 1)
  o += 4 * (nCells + 1)
  const species = new Uint16Array(buf, o, nPairs)
  o += 2 * nPairs
  const count = new Uint16Array(buf, o, nPairs)
  return { nCells, nPairs, res, cellId, offset, species, count }
}

export function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const r = Math.PI / 180
  const a1 = lat1 * r
  const a2 = lat2 * r
  const s =
    Math.sin((a2 - a1) / 2) ** 2 +
    Math.cos(a1) * Math.cos(a2) * Math.sin(((lon2 - lon1) * r) / 2) ** 2
  return 2 * 6371 * Math.asin(Math.sqrt(Math.min(1, s)))
}

export function plausibility(
  k: Float64Array,
  E: number,
  nRecords: number[],
  totalRecords: number,
  cfg: SpatialPriorCfg,
): Float32Array {
  const S = k.length
  const g = new Float32Array(S)
  for (let s = 0; s < S; s++) {
    const n = nRecords[s]
    if (n === 0) {
      g[s] = 1
      continue
    }
    if (cfg.variant === 'ratio' && cfg.a !== undefined && totalRecords > 0) {
      const ps = n / totalRecords
      const rho = (k[s] + cfg.a * ps) / ((E + cfg.a) * ps)
      g[s] = Math.min(1, rho / cfg.b)
    } else {
      g[s] = 1 - Math.exp(-k[s] / cfg.b)
    }
  }
  return g
}

export function elevationFactor(
  z: number | null | undefined,
  lo: (number | null)[] | undefined,
  hi: (number | null)[] | undefined,
  sigma: number,
): Float32Array | null {
  if (z === null || z === undefined || !Number.isFinite(z) || !lo || !hi) return null
  const S = lo.length
  const e = new Float32Array(S).fill(1)
  for (let s = 0; s < S; s++) {
    const l = lo[s]
    const h = hi[s]
    if (l === null || h === null) continue
    const d = Math.max(l - z, 0) + Math.max(z - h, 0)
    e[s] = Math.exp(-0.5 * (d / sigma) ** 2)
  }
  return e
}

export function makePrior(
  mode: 'coords' | 'country' | 'region',
  g: Float32Array,
  lam: number,
  index: Map<string, number>,
  elev?: Float32Array | null,
  lamE = 0,
): SpatialPrior {
  return {
    mode,
    lam,
    known: (sp: string) => index.has(sp),
    weight(sp: string): number {
      const i = index.get(sp)
      if (i === undefined) return 1
      let w = 1 - lam + lam * g[i]
      if (elev && lamE > 0) w *= 1 - lamE + lamE * elev[i]
      return w
    },
    low: (sp: string) => {
      const i = index.get(sp)
      return i !== undefined && g[i] < LOW_G
    },
    g: (sp: string) => {
      const i = index.get(sp)
      return i === undefined ? null : g[i]
    },
  }
}

export interface PriorQueryInput {
  lat?: number
  lon?: number
  ecRegion?: EcRegion
  country?: string
  elev?: number | null
}

export class GeoPrior {
  readonly base: string
  private readonly fetchImpl: typeof fetch
  meta!: GeoPriorMeta
  S = 0
  total = 0
  tileSet = new Set<string>()
  index = new Map<string, number>()
  private tiles = new Map<string, Promise<ParsedTile>>()
  private _ecTotals: Float64Array | null = null

  constructor(baseUrl: string, fetchImpl?: typeof fetch) {
    this.base = baseUrl.replace(/\/$/, '')
    this.fetchImpl = fetchImpl || ((...a) => globalThis.fetch(...a))
  }

  initFromMeta(meta: GeoPriorMeta): this {
    this.meta = meta
    this.S = meta.species.length
    this.total = meta.n_records.reduce((a, b) => a + b, 0)
    this.tileSet = new Set(meta.tiles)
    this.index = new Map(meta.species.map((n, i) => [n, i]))
    return this
  }

  async load(): Promise<this> {
    const r = await this.fetchImpl(`${this.base}/meta.json.gz`)
    const meta = JSON.parse(new TextDecoder().decode(await gunzipToArrayBuffer(r))) as GeoPriorMeta
    return this.initFromMeta(meta)
  }

  async tile(name: string): Promise<ParsedTile | null> {
    if (!this.tileSet.has(name)) return null
    if (!this.tiles.has(name)) {
      const p = (async () => {
        let res = await this.fetchImpl(`${this.base}/${name}.bin.gz`).catch(() => null)
        if (!res || !res.ok) {
          res = await this.fetchImpl(`${this.base}/tiles/${name}.bin.gz`)
        }
        return parseTile(await gunzipToArrayBuffer(res))
      })()
      p.catch(() => this.tiles.delete(name))
      this.tiles.set(name, p)
    }
    return this.tiles.get(name)!
  }

  async localCounts(lat: number, lon: number, hKm: number): Promise<{ k: Float64Array; E: number }> {
    const { res, tile_deg: T } = this.meta
    const ncol = Math.round(360 / res)
    const R = 3 * hKm
    const dLat = R / 111 + res
    const cosl = Math.max(0.05, Math.cos((lat * Math.PI) / 180))
    const dLon = Math.min(180, R / (111 * cosl) + res)
    const names = new Set<string>()
    if (!T) {
      names.add('world')
    } else {
      for (let a = Math.floor((lat - dLat) / T) * T; a <= lat + dLat; a += T) {
        for (let o = Math.floor((lon - dLon) / T) * T; o <= lon + dLon; o += T) {
          const oo = ((((o + 180) % 360) + 360) % 360) - 180
          if (a >= -90 && a < 90) names.add(`${a}_${oo}`)
        }
      }
    }
    const k = new Float64Array(this.S)
    let E = 0
    for (const name of names) {
      const t = await this.tile(name)
      if (!t) continue
      for (let c = 0; c < t.nCells; c++) {
        const id = t.cellId[c]
        const row = Math.floor(id / ncol)
        const col = id % ncol
        const clat = (row + 0.5) * res - 90
        const clon = (col + 0.5) * res - 180
        if (Math.abs(clat - lat) > dLat) continue
        const d = haversineKm(lat, lon, clat, clon)
        if (d > R) continue
        const w = Math.exp(-0.5 * (d / hKm) ** 2)
        for (let j = t.offset[c]; j < t.offset[c + 1]; j++) {
          const v = w * t.count[j]
          k[t.species[j]] += v
          E += v
        }
      }
    }
    return { k, E }
  }

  async plausibilityFor(input: PriorQueryInput | null): Promise<{
    mode: 'coords' | 'country' | 'region'
    g: Float32Array
    cfg: SpatialPriorCfg
  } | null> {
    if (!input) return null
    const m = this.meta
    const st = m.settings
    if (Number.isFinite(input.lat) && Number.isFinite(input.lon)) {
      const cfg = Number.isFinite(input.elev) && st.coords_elev ? st.coords_elev : st.coords_only
      const { k, E } = await this.localCounts(input.lat!, input.lon!, cfg.h_km ?? 100)
      return { mode: 'coords', g: plausibility(k, E, m.n_records, this.total, cfg), cfg }
    }
    if (input.ecRegion) {
      const j = m.ec_regions.indexOf(input.ecRegion)
      if (j < 0) throw new Error(`Unknown Ecuador region: ${input.ecRegion}`)
      const k = new Float64Array(this.S)
      let E = 0
      for (const [s, v] of Object.entries(m.ec_region_counts)) {
        k[Number(s)] = v[j]
        E += v[j]
      }
      return { mode: 'region', g: plausibility(k, E, m.n_records, this.total, st.ec_region), cfg: st.ec_region }
    }
    if (input.country) {
      const k = new Float64Array(this.S)
      let E = 0
      for (const [s, d] of Object.entries(m.country_counts)) {
        const v = d[input.country] || 0
        k[Number(s)] = v
        E += v
      }
      return { mode: 'country', g: plausibility(k, E, m.n_records, this.total, st.country_only), cfg: st.country_only }
    }
    return null
  }

  async prior(input: PriorQueryInput | null): Promise<SpatialPrior | null> {
    const p = await this.plausibilityFor(input)
    if (!p) return null
    const elevCfg = this.meta.settings.coords_elev
    const sigma = p.cfg.sigma ?? elevCfg?.sigma ?? 500
    const lamE =
      input && Number.isFinite(input.elev) ? (p.cfg.lamE ?? elevCfg?.lamE ?? 0.5) : 0
    const e =
      lamE > 0 && input
        ? elevationFactor(input.elev, this.meta.elev_lo, this.meta.elev_hi, sigma)
        : null
    return makePrior(p.mode, p.g, p.cfg.lam, this.index, e, e ? lamE : 0)
  }

  suggestEcRegion(speciesProbs: [string, number][], top = 200): { region: EcRegion; score: number } | null {
    const m = this.meta
    if (!m?.ec_region_counts) return null
    const R = m.ec_regions.length
    if (!this._ecTotals) {
      const t = new Float64Array(R)
      for (const v of Object.values(m.ec_region_counts)) for (let j = 0; j < R; j++) t[j] += v[j]
      this._ecTotals = t
    }
    const sc = new Float64Array(R)
    for (const [sp, p] of speciesProbs.slice(0, top)) {
      const i = this.index.get(sp)
      const v = i === undefined ? null : m.ec_region_counts[String(i)]
      if (!v) continue
      for (let j = 0; j < R; j++) {
        if (this._ecTotals[j] > 0) sc[j] += (p * v[j]) / this._ecTotals[j]
      }
    }
    let best = -1
    for (let j = 0; j < R; j++) if (sc[j] > 0 && (best < 0 || sc[j] > sc[best])) best = j
    return best < 0 ? null : { region: m.ec_regions[best] as EcRegion, score: sc[best] }
  }
}

export function priorInput(loc: LocationFilter): PriorQueryInput | null {
  if (!loc) return null
  if (loc.mode === 'coords') return { lat: loc.lat, lon: loc.lon, elev: loc.elev ?? null }
  if (loc.mode === 'region') return { ecRegion: loc.region, elev: loc.elev ?? null }
  if (loc.mode === 'country') return { country: loc.iso, elev: loc.elev ?? null }
  return null
}

export function locKey(loc: LocationFilter): string {
  if (!loc) return ''
  const e = Number.isFinite(loc.elev) ? `@${Math.round(loc.elev!)}` : ''
  if (loc.mode === 'coords') return `c:${loc.lat.toFixed(4)},${loc.lon.toFixed(4)}${e}`
  if (loc.mode === 'region') return `r:${loc.region}${e}`
  return `n:${loc.iso}${e}`
}

export function suggestLocations(
  presence: Record<string, string[]> | null | undefined,
  rawLeaves: [string, number][],
  n = 3,
  top = 200,
): { kind: 'country'; iso: string; score: number }[] {
  if (!presence) return []
  const spMap = new Map<string, number>()
  for (const [name, p] of rawLeaves) {
    const sp = name.trim().split(/\s+/).slice(0, 2).join(' ')
    spMap.set(sp, (spMap.get(sp) ?? 0) + p)
  }
  const spSorted = [...spMap.entries()].sort((a, b) => b[1] - a[1])
  const total = spSorted.reduce((a, [, p]) => a + p, 0) || 1
  const mass = new Map<string, number>()
  for (const [name, p] of spSorted.slice(0, top)) {
    for (const c of presence[name] || []) mass.set(c, (mass.get(c) ?? 0) + p)
  }
  return [...mass.entries()]
    .map(([iso, m]) => ({ kind: 'country' as const, iso, score: m / total }))
    .sort((a, b) => b.score - a.score)
    .slice(0, n)
}

export function fmtLatLon(lat: number, lon: number, digits = 2): string {
  return `${Math.abs(lat).toFixed(digits)} ${lat < 0 ? 'S' : 'N'}, ${Math.abs(lon).toFixed(digits)} ${lon < 0 ? 'W' : 'E'}`
}

const DEFAULT_BASE = () => `${(import.meta.env?.BASE_URL ?? './').replace(/\/?$/, '/')}data/geo_prior`

let _gp: Promise<GeoPrior> | null = null
let _presence: Promise<Record<string, string[]>> | null = null
const _priors = new Map<string, SpatialPrior | null>()

export function getGeoPrior(fetchImpl?: typeof fetch): Promise<GeoPrior> {
  if (!_gp) {
    _gp = new GeoPrior(DEFAULT_BASE(), fetchImpl).load()
    _gp.catch(() => {
      _gp = null
    })
  }
  return _gp
}

export function getCountryPresence(fetchImpl?: typeof fetch): Promise<Record<string, string[]>> {
  if (!_presence) {
    _presence = (fetchImpl || ((...a) => globalThis.fetch(...a)))(`${DEFAULT_BASE()}/country_presence.json`).then(
      (r) => {
        if (!r.ok) throw new Error(`country presence ${r.status}`)
        return r.json() as Promise<Record<string, string[]>>
      },
    )
    _presence.catch(() => {
      _presence = null
    })
  }
  return _presence
}

export async function resolvePrior(
  loc: LocationFilter,
  gpPromise: Promise<GeoPrior> = getGeoPrior(),
): Promise<SpatialPrior | null> {
  const key = locKey(loc)
  if (!key) return null
  if (_priors.has(key)) return _priors.get(key)!
  const gp = await gpPromise
  const prior = await gp.prior(priorInput(loc))
  _priors.set(key, prior)
  if (_priors.size > 32) {
    const oldest = _priors.keys().next().value
    if (oldest !== undefined) _priors.delete(oldest)
  }
  return prior
}

export function resetGeoSpatialCache(): void {
  _gp = null
  _presence = null
  _priors.clear()
}
