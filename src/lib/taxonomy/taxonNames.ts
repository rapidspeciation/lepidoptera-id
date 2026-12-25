/**
 * Taxon synonym canonicalization, former-name tooltips, and diacritic-folded text search.
 */

export interface TaxonNameMap {
  species?: Record<string, string>
  leaves?: Record<string, string>
}

interface BuiltState {
  species: Record<string, string>
  leaves: Record<string, string>
  inverse: Map<string, Set<string>>
  spInverse: Map<string, Set<string>>
  genusInverse: Map<string, Set<string>>
}

const clean = (v: unknown) => String(v ?? '').trim().replace(/\s+/g, ' ')
const genusOf = (t: string) => t.split(' ')[0] || ''
const speciesOf = (t: string) => t.split(' ').slice(0, 2).join(' ')

export function foldDiacritics(s: string): string {
  return String(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
}

function build(map: TaxonNameMap | null | undefined): BuiltState {
  const species = { ...(map?.species || {}) }
  const leaves = { ...(map?.leaves || {}) }
  const inverse = new Map<string, Set<string>>()
  const spInverse = new Map<string, Set<string>>()
  const genusInverse = new Map<string, Set<string>>()
  const add = (m: Map<string, Set<string>>, from: string, to: string) => {
    if (!from || !to || from === to) return
    let s = m.get(to)
    if (!s) {
      s = new Set()
      m.set(to, s)
    }
    s.add(from)
  }
  for (const [o, n] of Object.entries(species)) {
    add(inverse, o, n)
    add(spInverse, o, n)
    add(genusInverse, genusOf(o), genusOf(n))
  }
  for (const [o, n] of Object.entries(leaves)) add(inverse, o, n)
  return { species, leaves, inverse, spInverse, genusInverse }
}

let state: BuiltState = build(null)
let version = 0
let loading: Promise<boolean> | null = null

export function setTaxonNameMap(map: TaxonNameMap | null): void {
  state = build(map)
  version += 1
  loading = Promise.resolve(true)
}

export const taxonNamesVersion = (): number => version

export function loadTaxonNames(opts: { fetchImpl?: typeof fetch; url?: string } = {}): Promise<boolean> {
  if (loading) return loading
  const fetchImpl = opts.fetchImpl ?? ((...a) => globalThis.fetch(...a))
  const base = (import.meta.env?.BASE_URL ?? './').replace(/\/?$/, '/')
  loading = Promise.resolve()
    .then(() => fetchImpl(opts.url || `${base}data/taxon_name_map.json`))
    .then((r) => (r.ok ? (r.json() as Promise<TaxonNameMap>) : null))
    .then((map) => {
      if (map && (map.species || map.leaves)) {
        state = build(map)
        version += 1
      }
      return true
    })
    .catch(() => false)
  return loading
}

export function canonical(name: string): string {
  const t = clean(name)
  if (!t) return t
  if (Object.hasOwn(state.leaves, t)) return state.leaves[t]
  if (Object.hasOwn(state.species, t)) return state.species[t]
  const p = t.split(' ')
  if (p.length >= 3) {
    const sp = `${p[0]} ${p[1]}`
    if (Object.hasOwn(state.species, sp)) return `${state.species[sp]} ${p.slice(2).join(' ')}`
  }
  return t
}

export function aliasesOf(name: string): string[] {
  const c = canonical(name)
  if (!c) return []
  const out = new Set(state.inverse.get(c) || [])
  const p = c.split(' ')
  if (p.length >= 3) {
    const rest = p.slice(2).join(' ')
    for (const old of state.spInverse.get(speciesOf(c)) || []) {
      const cand = `${old} ${rest}`
      if (canonical(cand) === c) out.add(cand)
    }
  }
  out.delete(c)
  return [...out].sort()
}

export function lookupOrder(name: string): string[] {
  const t = clean(name)
  if (!t) return []
  return [...new Set([t, canonical(t), ...aliasesOf(t)])]
}

export function formerNames(name: string): string[] {
  const t = clean(name)
  return t && canonical(t) === t ? aliasesOf(t) : []
}

export function formerlyText(name: string, locale: 'en' | 'es' = 'en', max = 2): string {
  const f = formerNames(name)
  if (!f.length) return ''
  const shown = f.slice(0, max).join(', ')
  if (locale === 'es') {
    return f.length > max ? `antes ${shown} y ${f.length - max} más` : `antes ${shown}`
  }
  return f.length > max ? `formerly ${shown} and ${f.length - max} more` : `formerly ${shown}`
}

export function canonicalLeaves(leaves: readonly [string, number][]): [string, number][] {
  const out = new Map<string, number>()
  for (const [name, p] of leaves || []) {
    const c = canonical(name)
    out.set(c, (out.get(c) ?? 0) + p)
  }
  return [...out.entries()]
}
