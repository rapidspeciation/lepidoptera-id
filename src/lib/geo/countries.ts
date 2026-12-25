/**
 * Offline country lookup (countries.json polygons), continental Ecuador polygon + coastline guard,
 * conservative Ecuador East/West Andes divide & ridge lean, and Neotropical country neighbor ranking.
 */
import type { SideAndes } from '../inference/types'

export interface CountryShapes {
  schema: 'ithomiini-countries/1'
  scale: number
  countries: Record<string, { box: [number, number, number, number]; rings: number[][] }>
}

const BORDERS: Record<string, string[]> = {
  MX: ['GT', 'BZ'],
  GT: ['BZ', 'SV', 'HN'],
  SV: ['HN'],
  HN: ['NI'],
  NI: ['CR'],
  CR: ['PA'],
  PA: ['CO'],
  CO: ['VE', 'BR', 'PE', 'EC'],
  VE: ['BR', 'GY', 'TT', 'AW', 'CW', 'BQ'],
  GY: ['BR', 'SR'],
  SR: ['BR', 'GF'],
  GF: ['BR'],
  EC: ['PE'],
  PE: ['BR', 'BO', 'CL'],
  BO: ['BR', 'PY', 'AR', 'CL'],
  BR: ['PY', 'AR', 'UY'],
  PY: ['AR'],
  UY: ['AR'],
  AR: ['CL'],
  TT: ['GD'],
  CU: ['JM', 'BS', 'HT', 'KY'],
  JM: ['HT', 'KY'],
  HT: ['DO', 'TC'],
  DO: ['PR'],
  PR: ['VI', 'VG'],
  BS: ['TC'],
  VG: ['VI', 'AI'],
  AI: ['MF', 'SX'],
  MF: ['SX', 'BL'],
  SX: ['BL'],
  KN: ['AG', 'MS'],
  AG: ['MS', 'GP'],
  MS: ['GP'],
  GP: ['DM'],
  DM: ['MQ'],
  MQ: ['LC'],
  LC: ['VC', 'BB'],
  VC: ['GD', 'BB'],
  AW: ['CW'],
  CW: ['BQ'],
}

const NEAR = new Map<string, Set<string>>()
for (const [a, list] of Object.entries(BORDERS)) {
  for (const b of list) {
    if (!NEAR.has(a)) NEAR.set(a, new Set())
    if (!NEAR.has(b)) NEAR.set(b, new Set())
    NEAR.get(a)!.add(b)
    NEAR.get(b)!.add(a)
  }
}

export const neighboursOf = (iso: string): string[] => [...(NEAR.get(iso) ?? [])].sort()

export interface PlacePreference {
  home: string[]
  range?: string[] | null
}

export function countryRank(country: string | null | undefined, place: PlacePreference): number {
  const range = place.range?.length ? place.range : null
  if (!place.home.length && !range) return 0
  if (range && country && range.includes(country)) return place.home.includes(country) ? 0 : 1
  const shift = range ? 2 : 0
  if (!country) return shift + 3
  if (place.home.includes(country)) return shift
  if (place.home.some((h) => NEAR.get(h)?.has(country))) return shift + 1
  return shift + 2
}

export function byPlace<T>(
  items: T[],
  place: PlacePreference,
  countryOf: (x: T) => string | null | undefined,
  tie?: (a: T, b: T) => number,
): T[] {
  const rank = new Map(items.map((x) => [x, countryRank(countryOf(x), place)]))
  return items
    .map((x, i) => ({ x, i }))
    .sort((a, b) => rank.get(a.x)! - rank.get(b.x)! || (tie ? tie(a.x, b.x) : 0) || a.i - b.i)
    .map(({ x }) => x)
}

function insideRing(ring: number[], x: number, y: number): boolean {
  let odd = false
  for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) {
    const xi = ring[i]
    const yi = ring[i + 1]
    const xj = ring[j]
    const yj = ring[j + 1]
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) odd = !odd
  }
  return odd
}

/** Offline point-in-polygon Neotropical country lookup (with ~25 km coastal snap). */
export function countryIn(shapes: CountryShapes, lat: number, lon: number): string | null {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null
  const x = lon * shapes.scale
  const y = lat * shapes.scale
  const near = 0.25 * shapes.scale
  let best: string | null = null
  let bestD = near * near
  for (const [iso, c] of Object.entries(shapes.countries)) {
    const [x0, y0, x1, y1] = c.box
    if (x < x0 - near || x > x1 + near || y < y0 - near || y > y1 + near) continue
    let odd = false
    for (const ring of c.rings) if (insideRing(ring, x, y)) odd = !odd
    if (odd) return iso
    for (const ring of c.rings) {
      for (let i = 0; i < ring.length; i += 2) {
        const d = (ring[i] - x) ** 2 + (ring[i + 1] - y) ** 2
        if (d < bestD) {
          bestD = d
          best = iso
        }
      }
    }
  }
  return best
}

let shapesMemo: Promise<CountryShapes> | null = null

export function loadCountryShapes(
  baseUrl = (import.meta.env?.BASE_URL ?? './'),
  fetchImpl: typeof fetch = (...a) => globalThis.fetch(...a),
): Promise<CountryShapes> {
  const base = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`
  shapesMemo ??= fetchImpl(`${base}data/countries.json`, { credentials: 'same-origin' })
    .then((r) => (r.ok ? (r.json() as Promise<CountryShapes>) : Promise.reject(new Error(`HTTP ${r.status}`))))
    .catch((err) => {
      shapesMemo = null
      throw err
    })
  return shapesMemo
}

export function resetCountryShapesCache(): void {
  shapesMemo = null
}

// ---- Continental Ecuador polygon + conservative East/West Andes divide ----

const RIDGE_BAND_DEG = 0.35
const RIDGE_CLEAR_DEG = 0.2

function ridgeLonAt(lat: number, lon: number): number | null {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null
  if (lat > 1.5 || lat < -5.1 || lon < -81.2 || lon > -75.0) return null
  return lat > 0 ? -78.4 + 0.85 * lat : -78.4 + 0.24 * lat
}

/**
 * Conservative continental-Ecuador East/West Andes classifier from GPS coordinates.
 * Returns null outside continental Ecuador or inside the inter-Andean crest corridor
 * so valley towns (Quito, Tulcán, Cuenca, Loja, Otavalo, Riobamba) are never forced onto a slope.
 */
export function ecuadorSideFromGps(lat: number, lon: number): SideAndes | null {
  const ridgeLon = ridgeLonAt(lat, lon)
  if (ridgeLon === null) return null
  if (lon > ridgeLon + RIDGE_BAND_DEG) return 'East'
  if (lon < ridgeLon - RIDGE_BAND_DEG) return 'West'
  return null
}

/**
 * Inside the inter-Andean corridor: returns the slope a point clearly leans toward (~22 km off crest),
 * null near the ridge line or wherever ecuadorSideFromGps already answers.
 */
export function ecuadorSideLeanFromGps(lat: number, lon: number): SideAndes | null {
  const ridgeLon = ridgeLonAt(lat, lon)
  if (ridgeLon === null || ecuadorSideFromGps(lat, lon)) return null
  if (lon >= ridgeLon + RIDGE_CLEAR_DEG) return 'East'
  if (lon <= ridgeLon - RIDGE_CLEAR_DEG) return 'West'
  return null
}

const EC_SCALE = 1000
const EC_CONTINENTAL_RINGS: number[][] = [
  [
    -75284, -107, -75340, -142, -75476, -157, -75626, -123, -75632, -158, -75491, -248, -75425, -409, -75263, -555,
    -75259, -590, -75284, -707, -75250, -952, -75272, -967, -75348, -967, -75408, -924, -75571, -1531, -76090, -2133,
    -76679, -2563, -77861, -2982, -77938, -3047, -78183, -3350, -78195, -3380, -78161, -3432, -78158, -3465, -78226,
    -3489, -78284, -3399, -78345, -3397, -78398, -3595, -78400, -3674, -78421, -3706, -78420, -3777, -78471, -3843,
    -78509, -3952, -78550, -3987, -78603, -4157, -78679, -4326, -78685, -4384, -78653, -4458, -78686, -4562, -78862,
    -4665, -78908, -4714, -78926, -4771, -78919, -4858, -78975, -4873, -79033, -4969, -79076, -4991, -79187, -4958,
    -79268, -4958, -79331, -4928, -79456, -4766, -79502, -4671, -79516, -4539, -79639, -4455, -79797, -4476, -80140,
    -4296, -80197, -4311, -80293, -4417, -80383, -4464, -80424, -4461, -80479, -4430, -80488, -4394, -80353, -4208,
    -80454, -4205, -80488, -4166, -80510, -4070, -80490, -4010, -80437, -3979, -80303, -4005, -80267, -3949, -80194,
    -3906, -80179, -3878, -80229, -3739, -80221, -3613, -80244, -3577, -80274, -3425, -80325, -3388, -80160, -3324,
    -80027, -3228, -79963, -3158, -79922, -3090, -79823, -2777, -79730, -2579, -79746, -2485, -79822, -2357, -79842,
    -2067, -79893, -2146, -79880, -2424, -79926, -2549, -79989, -2579, -80030, -2557, -80007, -2354, -80053, -2391,
    -80127, -2528, -80249, -2631, -80285, -2707, -80450, -2626, -80685, -2397, -80839, -2349, -80932, -2269, -80963,
    -2189, -80770, -2077, -80761, -1935, -80763, -1823, -80835, -1632, -80801, -1383, -80820, -1286, -80902, -1079,
    -80841, -975, -80624, -899, -80554, -848, -80505, -684, -80455, -585, -80358, -625, -80282, -621, -80385, -584,
    -80468, -436, -80482, -368, -80321, -166, -80237, -113, -80133, -6, -80046, 155, -80025, 410, -80088, 785,
    -80036, 835, -79904, 860, -79796, 922, -79741, 980, -79613, 971, -79465, 1060, -79229, 1105, -78900, 1206,
    -78827, 1296, -78860, 1455, -78737, 1359, -78682, 1283, -78512, 1199, -78312, 1046, -78181, 969, -78037, 899,
    -77830, 825, -77703, 838, -77649, 724, -77601, 690, -77468, 637, -77423, 425, -77396, 394, -77293, 360,
    -77114, 355, -77002, 296, -76829, 248, -76768, 242, -76739, 251, -76729, 272, -76603, 241, -76495, 235,
    -76427, 261, -76413, 379, -76388, 405, -76311, 448, -76271, 439, -76068, 346, -75880, 151, -75777, 89,
    -75617, 63, -75464, -38, -75284, -107,
  ],
  [
    -80132, -2973, -80151, -3012, -80273, -2996, -80250, -2812, -80224, -2753, -80081, -2669, -79997, -2674, -79909,
    -2726, -80013, -2820, -80093, -2846, -80132, -2973,
  ],
  [-78909, 1253, -78966, 1245, -78992, 1293, -78900, 1360, -78909, 1253],
]

const COAST_TOL_DEG = 0.05
const isCoastPoint = (x: number, y: number) => x < -78820 && y >= -3388 && y <= 1360

function segmentDistance(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax
  const dy = by - ay
  const len2 = dx * dx + dy * dy
  const t = len2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0
  return Math.hypot(px - ax - t * dx, py - ay - t * dy)
}

/** True inside continental Ecuador (or <= 0.05° off its Pacific coast); false for Galápagos, Colombia, Peru, etc. */
export function isInContinentalEcuador(lat: number, lon: number): boolean {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return false
  const x = lon * EC_SCALE
  const y = lat * EC_SCALE
  let odd = false
  for (const ring of EC_CONTINENTAL_RINGS) if (insideRing(ring, x, y)) odd = !odd
  if (odd) return true
  const tol = COAST_TOL_DEG * EC_SCALE
  for (const ring of EC_CONTINENTAL_RINGS) {
    for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) {
      if (!isCoastPoint(ring[j], ring[j + 1]) || !isCoastPoint(ring[i], ring[i + 1])) continue
      if (segmentDistance(x, y, ring[j], ring[j + 1], ring[i], ring[i + 1]) <= tol) return true
    }
  }
  return false
}

const displayNameCache = new Map<string, Intl.DisplayNames>()

export function countryName(iso: string | null | undefined, locale: 'en' | 'es' = 'en'): string {
  if (!iso) return ''
  try {
    let dn = displayNameCache.get(locale)
    if (!dn) {
      dn = new Intl.DisplayNames([locale], { type: 'region' })
      displayNameCache.set(locale, dn)
    }
    return dn.of(iso.toUpperCase()) || iso
  } catch {
    return iso
  }
}

export function countryListFromPresence(
  presence: Record<string, string[]> | null | undefined,
  locale: 'en' | 'es' = 'en',
): { iso: string; name: string }[] {
  const set = new Set<string>()
  for (const cs of Object.values(presence || {})) {
    for (const c of cs) set.add(c)
  }
  return [...set]
    .map((iso) => ({ iso, name: countryName(iso, locale) }))
    .sort((a, b) => a.name.localeCompare(b.name, locale))
}
