/** Finds repeated photos and dorsal-ventral pairs from image hashes, model embeddings, catalog numbers and time. */
import type { DuplicateGroup, DvPair, EmbeddingModelId, SpecimenRecord, TaggedEmbedding } from '../types'

/** 64-bit difference hash of a 9 x 8 grayscale copy, as 16 hex digits. Needs no model. */
export function dHashFromGray(gray: ArrayLike<number>): string {
  let out = ''
  for (let r = 0; r < 8; r++) {
    let byte = 0
    for (let c = 0; c < 8; c++) byte = (byte << 1) | (gray[r * 9 + c] > gray[r * 9 + c + 1] ? 1 : 0)
    out += byte.toString(16).padStart(2, '0')
  }
  return out
}

function popcount(x: number): number {
  x -= (x >>> 1) & 0x55555555
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333)
  return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24
}
const words = (h: string): [number, number] => [parseInt(h.slice(0, 8), 16) | 0, parseInt(h.slice(8), 16) | 0]
export function hamming(a: string, b: string): number {
  const [x, y] = [words(a), words(b)]
  return popcount(x[0] ^ y[0]) + popcount(x[1] ^ y[1])
}

/** The 9 x 8 colours as hex digits, three bytes a cell. */
export function colorGrid(rgba: ArrayLike<number>): string {
  let out = ''
  for (let i = 0; i < 72 * 4; i++) if (i % 4 !== 3) out += rgba[i].toString(16).padStart(2, '0')
  return out
}

const digit = (code: number) => (code > 96 ? code - 87 : code - 48)
function cellsOf(hex: string): Uint8Array {
  const out = new Uint8Array(216)
  for (let i = 0; i < 216; i++) out[i] = digit(hex.charCodeAt(i * 2)) * 16 + digit(hex.charCodeAt(i * 2 + 1))
  return out
}
/**
 * Mean colour difference (0 to 255) of the quarter of the cells that differ most. Museum photos share a backdrop and a
 * pose, so the hash and a plain average call two species alike. The cells on the wings do not.
 * Stops early, with Infinity, once the answer must be above `limit`.
 */
export function colorDistance(a: Uint8Array | string, b: Uint8Array | string, limit = Infinity): number {
  const [x, y] = [typeof a === 'string' ? cellsOf(a) : a, typeof b === 'string' ? cellsOf(b) : b]
  const cells: number[] = []
  let sum = 0
  for (let i = 0; i < 216; i += 3) {
    const d = (Math.abs(x[i] - y[i]) + Math.abs(x[i + 1] - y[i + 1]) + Math.abs(x[i + 2] - y[i + 2])) / 3
    // The worst quarter is never below the plain average.
    if ((sum += d) > limit * 72) return Infinity
    cells.push(d)
  }
  return cells.sort((p, q) => q - p).slice(0, 18).reduce((n, d) => n + d, 0) / 18
}

const MODEL_ORDER: EmbeddingModelId[] = ['bioclip25h', 'student_W2', 'w1d_dinov3', 'w1c_dinov2']

/** Cosine of two photos under the best encoder BOTH have, or null. Vectors of different encoders never meet. */
export function sameModelCosine(a?: TaggedEmbedding[], b?: TaggedEmbedding[]): { modelId: EmbeddingModelId; cosine: number } | null {
  if (!a || !b) return null
  for (const modelId of MODEL_ORDER) {
    const x = a.find((e) => e.modelId === modelId)?.vector
    const y = b.find((e) => e.modelId === modelId)?.vector
    if (!x || !y || x.length !== y.length) continue
    let dot = 0
    for (let i = 0; i < x.length; i++) dot += x[i] * y[i]
    return { modelId, cosine: dot }
  }
  return null
}

export type MatchInput = Pick<SpecimenRecord, 'id' | 'dHash' | 'colors' | 'recorded' | 'exif' | 'ai'>
export type EmbeddingLookup = (id: string) => TaggedEmbedding[] | undefined

const BURST_MS = 10_000
const PAIR_MS = 120_000

const timeOf = (r: MatchInput) => (r.exif?.takenAt?.includes('T') ? Date.parse(r.exif.takenAt) : NaN)
const idOf = (r: MatchInput) => r.recorded.catalogNumber.trim().toLowerCase()

type ColorCheck = (limit: number) => boolean

export function isDuplicate(
  a: MatchInput, b: MatchInput, look: EmbeddingLookup, distance = hamming(a.dHash!, b.dHash!),
  colorsWithin: ColorCheck = (limit) => !a.colors || !b.colors || colorDistance(a.colors, b.colors, limit) <= limit,
): boolean {
  if (a.recorded.side && b.recorded.side && a.recorded.side !== b.recorded.side) return false
  const cosine = () => sameModelCosine(look(a.id), look(b.id))?.cosine ?? null
  const [ia, ib] = [idOf(a), idOf(b)]
  if (ia && ib && ia !== ib) {
    // Two specimens of one species in the same pose come very close, so only copies of one photo count.
    return distance <= 2 && colorsWithin(1) && (cosine() ?? 1) >= 0.985
  }
  const close = Boolean(ia && ia === ib) || Math.abs(timeOf(a) - timeOf(b)) <= BURST_MS
  if (distance > (close ? 22 : 12)) return false
  const same = cosine()
  if (same !== null) return same >= (close ? 0.96 : 0.985)
  return distance <= (close ? 10 : 5) && colorsWithin(close ? 6 : 1.5)
}

/** Vectors of one encoder side by side, dimensions that differ most between photos first, so a comparison can stop early. */
interface Vectors { dim: number; row: Int32Array; data: Float32Array; square: Float64Array }
function vectorsOf(all: readonly (TaggedEmbedding[] | undefined)[], modelId: EmbeddingModelId): Vectors | null {
  const found = all.map((e) => e?.find((x) => x.modelId === modelId)?.vector)
  const dim = found.find(Boolean)?.length ?? 0
  const usable = found.filter((v) => v?.length === dim)
  if (!dim || found.some((v) => v && v.length !== dim)) return null
  const [mean, spread] = [new Float64Array(dim), new Float64Array(dim)]
  for (const v of usable) for (let k = 0; k < dim; k++) mean[k] += v![k] / usable.length
  for (const v of usable) for (let k = 0; k < dim; k++) spread[k] += (v![k] - mean[k]) ** 2
  const order = Array.from(spread.keys()).sort((x, y) => spread[y] - spread[x])
  const out: Vectors = { dim, row: new Int32Array(all.length).fill(-1), data: new Float32Array(usable.length * dim), square: new Float64Array(usable.length) }
  let at = 0
  found.forEach((v, i) => {
    if (!v) return
    for (let k = 0; k < dim; k++) { const x = v[order[k]]; out.data[at * dim + k] = x; out.square[at] += x * x }
    out.row[i] = at++
  })
  return out
}
/** Of every photo the 18 cells that differ most between photos, worst first. Those are the wings, not the backdrop. */
function gridsOf(cells: readonly (Uint8Array | null)[]): Uint8Array {
  const [mean, spread] = [new Float64Array(216), new Float64Array(72)]
  const some = cells.filter((c) => c !== null)
  for (const c of some) for (let k = 0; k < 216; k++) mean[k] += c[k] / some.length
  for (const c of some) for (let k = 0; k < 216; k++) spread[Math.floor(k / 3)] += Math.abs(c[k] - mean[k])
  const order = Array.from(spread.keys()).sort((x, y) => spread[y] - spread[x]).slice(0, 18)
  const out = new Uint8Array(cells.length * 54)
  cells.forEach((c, i) => { if (c) order.forEach((from, to) => { for (let k = 0; k < 3; k++) out[i * 54 + to * 3 + k] = c[from * 3 + k] }) })
  return out
}
/** False only when the colour distance is surely above `limit`: the worst 18 cells add up to no less than any other 18. */
function colorsCanMatch(grids: Uint8Array, a: number, b: number, limit: number): boolean {
  const most = limit * 54 + 1e-6
  const step = (b - a) * 54
  const end = a * 54 + 54
  let sum = 0
  for (let x = a * 54; x < end; x += 3) {
    sum += Math.abs(grids[x] - grids[x + step]) + Math.abs(grids[x + 1] - grids[x + step + 1]) + Math.abs(grids[x + 2] - grids[x + step + 2])
    if (sum > most) return false
  }
  return true
}

/** False only when the cosine is surely below `least`: |a - b|² = |a|² + |b|² - 2ab, and a sum of squares never shrinks. */
function canReach({ dim, data, square }: Vectors, a: number, b: number, least: number): boolean {
  const limit = square[a] + square[b] - 2 * least + 1e-4
  let [sum, x, y] = [0, a * dim, b * dim]
  for (const end = x + dim; x < end;) {
    const stop = Math.min(end, x + 16)
    for (; x < stop; x++, y++) { const d = data[x] - data[y]; sum += d * d }
    if (sum > limit) return false
  }
  return true
}

/**
 * Gives the same groups as `isDuplicate` on every pair, but only looks at pairs that can pass: photos of one specimen,
 * photos of one burst, photos of almost the same shade, and photos with vectors that no catalog number tells apart.
 * Yields now and then, so a big session does not freeze the page.
 */
function* scanDuplicates(records: readonly MatchInput[], look: EmbeddingLookup): Generator<void, DuplicateGroup[]> {
  const items = records.filter((r) => r.dHash)
  const n = items.length
  const [high, low] = [new Int32Array(n), new Int32Array(n)]
  items.forEach((r, i) => { [high[i], low[i]] = words(r.dHash!) })
  const time = Float64Array.from(items, timeOf)
  const byId = new Map<string, number[]>()
  /** 0 without a catalog number. */
  const specimen = new Int32Array(n)
  items.forEach((r, i) => {
    const id = idOf(r)
    if (!id) return
    const group = byId.get(id) ?? []
    if (!group.length) byId.set(id, group)
    group.push(i)
    specimen[i] = group[0] + 1
  })
  const side = Uint8Array.from(items, (r) => (r.recorded.side === 'dorsal' ? 1 : r.recorded.side === 'ventral' ? 2 : 0))
  const cells = items.map((r) => (r.colors ? cellsOf(r.colors) : null))
  const grids = gridsOf(cells)
  const own = items.map((r) => look(r.id))
  const models = MODEL_ORDER.map((id) => vectorsOf(own, id))

  const every = Array.from({ length: n }, (_, i) => i)
  /** Vectors of unexpected lengths cannot be lined up, so these photos are compared one by one. */
  const odd = every.filter((i) => own[i]?.some((e) => !models[MODEL_ORDER.indexOf(e.modelId)]))

  const parent = Int32Array.from(every)
  const root = (i: number): number => {
    while (parent[i] !== i) i = parent[i] = parent[parent[i]]
    return i
  }
  const sameColors = (i: number, j: number, limit: number) => !cells[i] || !cells[j] || (colorsCanMatch(grids, i, j, limit) && colorDistance(cells[i]!, cells[j]!, limit) <= limit)
  /** Whether the vectors both photos have are this close, or null without a common encoder. */
  const sameVectors = (i: number, j: number, least: number): boolean | null => {
    if (!own[i] || !own[j]) return null
    if (odd.length) { const same = sameModelCosine(own[i], own[j]); return same && same.cosine >= least }
    for (const m of models) {
      if (!m || m.row[i] < 0 || m.row[j] < 0) continue
      return canReach(m, m.row[i], m.row[j], least) && sameModelCosine(own[i], own[j])!.cosine >= least
    }
    return null
  }
  const compare = (i: number, j: number): void => {
    // 1 and 2 are the two sides, 0 is unknown.
    if ((side[i] | side[j]) === 3) return
    const d = popcount(high[i] ^ high[j]) + popcount(low[i] ^ low[j])
    if (d > 22) return
    if (specimen[i] && specimen[j] && specimen[i] !== specimen[j]) {
      if (d > 2 || root(i) === root(j) || !sameColors(i, j, 1) || sameVectors(i, j, 0.985) === false) return
    } else {
      const close = Boolean(specimen[i] && specimen[i] === specimen[j]) || Math.abs(time[i] - time[j]) <= BURST_MS
      if (d > (close ? 22 : 12) || root(i) === root(j)) return
      const same = sameVectors(i, j, close ? 0.96 : 0.985)
      if (same === false || (same === null && (d > (close ? 10 : 5) || !sameColors(i, j, close ? 6 : 1.5)))) return
    }
    parent[root(j)] = root(i)
  }
  /** Pairs whose values, in sorted order, are at most `reach` apart. */
  function* neighbours(list: number[], value: ArrayLike<number>, reach: number, skip: (i: number, j: number) => boolean = () => false): Generator<void> {
    list.sort((a, b) => value[a] - value[b])
    for (let a = 0; a < list.length; a++) {
      const [i, end] = [list[a], value[list[a]] + reach]
      for (let b = a + 1; b < list.length && value[list[b]] <= end; b++) if (!skip(i, list[b])) compare(i, list[b])
      yield
    }
  }

  for (const group of byId.values()) for (let a = 0; a < group.length; a++) { for (let b = a + 1; b < group.length; b++) compare(group[a], group[b]); yield }
  yield* neighbours(every.filter((i) => !Number.isNaN(time[i])), time, BURST_MS)
  // The mean colour distance is never below the distance of the means.
  const shade = Int32Array.from(cells, (c) => (c ? c.reduce((x, y) => x + y, 0) : 0))
  // Photos of one specimen or one burst have met already, and the others need nearly the same hash here.
  yield* neighbours(every.filter((i) => cells[i]), shade, 216 * 1.5, (i, j) => popcount(high[i] ^ high[j]) + popcount(low[i] ^ low[j]) > 5)
  for (const i of every) if (!cells[i]) { for (const j of every) if (i !== j) compare(i, j); yield }
  for (const m of models) {
    if (!m) continue
    const first = Float32Array.from(every, (i) => (m.row[i] < 0 ? 0 : m.data[m.row[i] * m.dim]))
    const most = m.square.reduce((x, y) => Math.max(x, y), 0)
    yield* neighbours(every.filter((i) => m.row[i] >= 0), first, Math.sqrt(Math.max(0, 2 * most - 2 * 0.985) + 1e-3), (i, j) => specimen[i] > 0 && specimen[j] > 0)
  }
  for (const i of odd) { for (const j of every) if (i !== j) compare(i, j); yield }

  const groups = new Map<number, string[]>()
  items.forEach((r, i) => { const k = root(i); const g = groups.get(k); if (g) g.push(r.id); else groups.set(k, [r.id]) })
  return [...groups.values()].filter((m) => m.length > 1).map((members) => ({ id: members[0], members }))
}

export function findDuplicates(records: readonly MatchInput[], look: EmbeddingLookup = () => undefined): DuplicateGroup[] {
  const scan = scanDuplicates(records, look)
  for (;;) { const step = scan.next(); if (step.done) return step.value }
}
const SLICE_MS = 20
/** The same in short slices, so the page stays usable. */
export async function findDuplicatesSoftly(records: readonly MatchInput[], look: EmbeddingLookup): Promise<DuplicateGroup[]> {
  const scan = scanDuplicates(records, look)
  for (let until = performance.now() + SLICE_MS; ;) {
    const step = scan.next()
    if (step.done) return step.value
    if (performance.now() < until) continue
    await new Promise((ok) => setTimeout(ok))
    until = performance.now() + SLICE_MS
  }
}

/**
 * Two sides of one specimen: the same catalog number with opposite sides, or else neighbouring photos taken close in
 * time that the AI gives the same species and similar, but not equal, embeddings.
 */
export function findDvPairs(records: readonly MatchInput[], look: EmbeddingLookup = () => undefined): DvPair[] {
  const pairs: DvPair[] = []
  const used = new Set<string>()
  const add = (a: MatchInput, b: MatchInput, basis: DvPair['basis']) => {
    const flip = a.recorded.side === 'ventral' || b.recorded.side === 'dorsal'
    pairs.push({ dorsal: (flip ? b : a).id, ventral: (flip ? a : b).id, basis })
    used.add(a.id).add(b.id)
  }
  const byId = new Map<string, MatchInput[]>()
  for (const r of records) { const id = idOf(r); const group = byId.get(id); if (group) group.push(r); else if (id) byId.set(id, [r]) }
  for (const group of byId.values()) {
    const ventral = group.filter((r) => r.recorded.side === 'ventral')
    for (const d of group.filter((r) => r.recorded.side === 'dorsal')) {
      const v = ventral.find((r) => !used.has(r.id))
      if (v) add(d, v, 'catalogNumber')
    }
  }
  const times = new Map(records.map((r) => [r, timeOf(r)]))
  const ordered = [...records].sort((a, b) => (times.get(a)! || 0) - (times.get(b)! || 0) || a.id.localeCompare(b.id, undefined, { numeric: true }))
  for (let i = 0; i + 1 < ordered.length; i++) {
    const [a, b] = [ordered[i], ordered[i + 1]]
    if (used.has(a.id) || used.has(b.id)) continue
    if (idOf(a) && idOf(b) && idOf(a) !== idOf(b)) continue
    if (a.recorded.side && a.recorded.side === b.recorded.side) continue
    if (!(Math.abs(times.get(a)! - times.get(b)!) <= PAIR_MS)) continue
    const species = a.ai?.top[0]?.name
    if (!species || species !== b.ai?.top[0]?.name) continue
    const sim = sameModelCosine(look(a.id), look(b.id))
    if (sim && sim.cosine >= 0.7 && sim.cosine < 0.96) add(a, b, 'similarity')
  }
  return pairs
}
