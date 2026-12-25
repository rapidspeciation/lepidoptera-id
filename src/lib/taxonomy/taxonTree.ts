/**
 * WAI-ARIA candidate taxonomy tree builder, keyboard navigation model,
 * and offline 15,300-taxon vocabulary search for the standalone All Taxa browser.
 */
import type { IdentifyResult } from '../inference/types'
import { canonical, foldDiacritics, formerNames } from './taxonNames'

export const SUBSP_MIN = 0.05
export const GENUS_LIMIT = 4

export const genusOf = (t: string): string => String(t || '').trim().split(/\s+/)[0] || ''
export const speciesOf = (t: string): string => String(t || '').trim().split(/\s+/).slice(0, 2).join(' ')
export const rankOf = (t: string): 'genus' | 'species' | 'subspecies' | '' => {
  const n = String(t || '').trim().split(/\s+/).filter(Boolean).length
  return n >= 3 ? 'subspecies' : n === 2 ? 'species' : n === 1 ? 'genus' : ''
}

export interface SubspeciesNode {
  taxon: string
  rank: 'subspecies'
  prob: number
  oor: boolean
  extra?: boolean
}

export interface SpeciesNode {
  taxon: string
  rank: 'species'
  prob: number
  oor: boolean
  subspecies: SubspeciesNode[]
  extra?: boolean
}

export interface GenusNode {
  taxon: string
  rank: 'genus'
  prob: number | null
  oor: boolean
  species: SpeciesNode[]
}

export type TreeRowKind =
  | 'genus'
  | 'species'
  | 'subspecies'
  | 'all-species'
  | 'all-subspecies'
  | 'more-genera'

export interface FlatTreeRow {
  key: string
  kind: TreeRowKind
  level: 1 | 2 | 3
  taxon: string
  rank?: 'genus' | 'species' | 'subspecies'
  prob?: number | null
  oor?: boolean
  extra?: boolean
  parent: string | null
  expandable?: boolean
  open?: boolean
  count?: number
}

export const byProbThenName = (a: { prob: number; taxon: string }, b: { prob: number; taxon: string }) =>
  b.prob - a.prob || a.taxon.localeCompare(b.taxon)

export function buildTree(pred: Pick<IdentifyResult, 'genus' | 'species'> | null | undefined): GenusNode[] {
  if (!pred) return []
  const genusProb = new Map<string, number>()
  const genusOor = new Map<string, boolean>()
  for (const [g, p, oor] of pred.genus || []) {
    if (!genusProb.has(g)) {
      genusProb.set(g, p)
      genusOor.set(g, !!oor)
    }
  }
  const all = new Set(genusProb.keys())
  for (const [sp] of pred.species || []) all.add(genusOf(sp))
  const ordered = [...all].sort((a, b) => {
    const pa = genusProb.has(a)
    const pb = genusProb.has(b)
    if (pa && pb) return genusProb.get(b)! - genusProb.get(a)!
    if (pa) return -1
    if (pb) return 1
    return a.localeCompare(b)
  })
  return ordered.map((g) => ({
    taxon: g,
    rank: 'genus',
    prob: genusProb.has(g) ? genusProb.get(g)! : null,
    oor: !!genusOor.get(g),
    species: (pred.species || [])
      .filter(([sp]) => genusOf(sp) === g)
      .map(([sp, p, oor, subs]): SpeciesNode => ({
        taxon: sp,
        rank: 'species',
        prob: p,
        oor: !!oor,
        subspecies: (subs || [])
          .filter((x, i) => i === 0 || x[1] >= SUBSP_MIN)
          .map(([t, p2, o]): SubspeciesNode => ({ taxon: t, rank: 'subspecies', prob: p2, oor: !!o })),
      }))
      .sort((a, b) => b.prob - a.prob),
  }))
}

export function defaultExpansion(
  tree: GenusNode[],
  opts: { topSpecies?: string; selected?: string } = {},
) {
  const genera = new Set<string>()
  const species = new Set<string>()
  const allSpecies = new Set<string>()
  const allSubspecies = new Set<string>()
  if (tree.length) {
    genera.add(tree[0].taxon)
    if (tree[0].species.length) species.add(tree[0].species[0].taxon)
  }
  if (opts.topSpecies) {
    const lc = opts.topSpecies.toLowerCase()
    for (const g of tree) {
      for (const s of g.species) {
        if (s.taxon.toLowerCase() === lc) {
          genera.add(g.taxon)
          species.add(s.taxon)
        }
      }
    }
  }
  if (opts.selected) {
    const rank = rankOf(opts.selected)
    const g = genusOf(opts.selected)
    const sp = speciesOf(opts.selected)
    const gNode = tree.find((x) => x.taxon === g)
    if (gNode && rank !== 'genus') {
      genera.add(g)
      const sNode = gNode.species.find((x) => x.taxon === sp)
      if (!sNode) allSpecies.add(g)
      if (rank === 'subspecies') {
        species.add(sp)
        if (!sNode || !sNode.subspecies.some((x) => x.taxon === opts.selected)) allSubspecies.add(sp)
      }
    }
  }
  return { genera, species, allSpecies, allSubspecies }
}

export function expandEverything(tree: GenusNode[]) {
  const genera = new Set<string>()
  const species = new Set<string>()
  for (const g of tree) {
    genera.add(g.taxon)
    for (const s of g.species) species.add(s.taxon)
  }
  return { genera, species }
}

export function probIndex(pred: Pick<IdentifyResult, 'genus' | 'genusAll' | 'species' | 'speciesAll' | 'subspecies' | 'subspeciesAll'> | null | undefined) {
  const sp = new Map<string, { prob: number; oor: boolean }>()
  const ss = new Map<string, { prob: number; oor: boolean }>()
  const ge = new Map<string, { prob: number; oor: boolean }>()
  for (const [t, p, o] of pred?.genusAll || pred?.genus || []) if (!ge.has(t)) ge.set(t, { prob: p, oor: !!o })
  for (const [t, p, o] of pred?.speciesAll || pred?.species || []) if (!sp.has(t)) sp.set(t, { prob: p, oor: !!o })
  for (const [t, p, o] of pred?.subspeciesAll || pred?.subspecies || []) if (!ss.has(t)) ss.set(t, { prob: p, oor: !!o })
  for (const [, , , subs] of pred?.species || []) {
    for (const [t, p, o] of subs || []) if (!ss.has(t)) ss.set(t, { prob: p, oor: !!o })
  }
  return {
    genus: (t: string) => ge.get(t) ?? null,
    species: (t: string) => sp.get(t) ?? null,
    subspecies: (t: string) => ss.get(t) ?? null,
    any: (t: string) => {
      const r = rankOf(t)
      if (r === 'genus') return ge.get(t) ?? null
      if (r === 'species') return sp.get(t) ?? null
      if (r === 'subspecies') return ss.get(t) ?? null
      return null
    },
  }
}

export function extraRows(
  candidates: string[],
  shown: string[],
  probOf: (name: string) => { prob: number; oor: boolean } | null,
  rank: 'species' | 'subspecies',
): (SpeciesNode | SubspeciesNode)[] {
  const seen = new Set(shown.map(canonical))
  const out: (SpeciesNode | SubspeciesNode)[] = []
  for (const taxon of candidates) {
    const key = canonical(taxon)
    if (seen.has(key)) continue
    seen.add(key)
    const hit = probOf(taxon)
    if (rank === 'species') {
      out.push({ taxon, rank: 'species', prob: hit ? hit.prob : -1, oor: !!hit?.oor, subspecies: [], extra: true })
    } else {
      out.push({ taxon, rank: 'subspecies', prob: hit ? hit.prob : -1, oor: !!hit?.oor, extra: true })
    }
  }
  return out.sort(byProbThenName)
}

export function speciesCandidates(pred: Pick<IdentifyResult, 'species' | 'speciesAll'> | null | undefined, genus: string): string[] {
  const prefix = `${genus} `
  return (pred?.speciesAll || pred?.species || []).map((r) => r[0]).filter((t) => t.startsWith(prefix))
}

export function subspeciesCandidates(pred: Pick<IdentifyResult, 'subspecies' | 'subspeciesAll'> | null | undefined, species: string): string[] {
  const prefix = `${species} `
  return (pred?.subspeciesAll || pred?.subspecies || [])
    .map((r) => r[0])
    .filter((t) => t.startsWith(prefix) && t.split(/\s+/).length >= 3)
}

export function flattenTree(
  tree: GenusNode[],
  state: {
    genera: Set<string>
    species: Set<string>
    allSpecies?: Set<string>
    allSubspecies?: Set<string>
    showAllGenera?: boolean
    genusLimit?: number
    keepGenera?: Set<string>
    extraSpecies?: (g: GenusNode) => SpeciesNode[]
    extraSubspecies?: (s: SpeciesNode) => SubspeciesNode[]
  },
): FlatTreeRow[] {
  const allSpecies = state.allSpecies ?? new Set<string>()
  const allSubspecies = state.allSubspecies ?? new Set<string>()
  const showAllGenera = state.showAllGenera ?? false
  const genusLimit = state.genusLimit ?? GENUS_LIMIT
  const keepGenera = state.keepGenera ?? new Set<string>()
  const extraSpecies = state.extraSpecies ?? (() => [])
  const extraSubspecies = state.extraSubspecies ?? (() => [])

  const rows: FlatTreeRow[] = []
  const visible = tree.filter((g, i) => showAllGenera || i < genusLimit || keepGenera.has(g.taxon))
  const hidden = tree.length - visible.length

  const pushSpecies = (s: SpeciesNode, gKey: string, extra: boolean) => {
    const key = `s:${s.taxon}`
    const more = extraSubspecies(s)
    const open = state.species.has(s.taxon)
    const row: FlatTreeRow = {
      key,
      kind: 'species',
      level: 2,
      taxon: s.taxon,
      rank: 'species',
      prob: s.prob,
      oor: s.oor,
      extra,
      parent: gKey,
      expandable: s.subspecies.length > 0 || s.subspecies.length + more.length > 1,
      open,
    }
    rows.push(row)
    if (!open) return
    const before = rows.length
    for (const ss of s.subspecies) {
      rows.push({
        key: `ss:${ss.taxon}`,
        kind: 'subspecies',
        level: 3,
        taxon: ss.taxon,
        rank: 'subspecies',
        prob: ss.prob,
        oor: ss.oor,
        extra,
        parent: key,
      })
    }
    const showMore = allSubspecies.has(s.taxon)
    if (showMore) {
      for (const ss of more) {
        rows.push({
          key: `ss:${ss.taxon}`,
          kind: 'subspecies',
          level: 3,
          taxon: ss.taxon,
          rank: 'subspecies',
          prob: ss.prob,
          oor: ss.oor,
          extra: true,
          parent: key,
        })
      }
    }
    const count = s.subspecies.length + more.length
    if (more.length && count > 1) {
      rows.push({
        key: `as:${s.taxon}`,
        kind: 'all-subspecies',
        level: 3,
        taxon: s.taxon,
        open: showMore,
        count,
        parent: key,
      })
    }
    if (rows.length === before) row.open = false
  }

  for (const g of visible) {
    const key = `g:${g.taxon}`
    const more = extraSpecies(g)
    const open = state.genera.has(g.taxon)
    rows.push({
      key,
      kind: 'genus',
      level: 1,
      taxon: g.taxon,
      rank: 'genus',
      prob: g.prob,
      oor: g.oor,
      extra: false,
      parent: null,
      expandable: g.species.length > 0 || g.species.length + more.length > 1,
      open,
    })
    if (!open) continue
    for (const s of g.species) pushSpecies(s, key, false)
    const showMore = allSpecies.has(g.taxon)
    if (showMore) for (const s of more) pushSpecies(s, key, true)
    const count = g.species.length + more.length
    if (more.length && count > 1) {
      rows.push({
        key: `ag:${g.taxon}`,
        kind: 'all-species',
        level: 2,
        taxon: g.taxon,
        open: showMore,
        count,
        parent: key,
      })
    }
  }
  if (hidden > 0 || (showAllGenera && tree.length > genusLimit)) {
    rows.push({
      key: 'more-genera',
      kind: 'more-genera',
      level: 1,
      taxon: '',
      open: showAllGenera,
      count: hidden,
      parent: null,
    })
  }
  return rows
}

export type TreeKeyAction = { focus: string } | { toggle: true } | { select: true } | null

export function treeKeyAction(rows: FlatTreeRow[], key: string, keyName: string): TreeKeyAction {
  const i = rows.findIndex((r) => r.key === key)
  if (i < 0) return rows.length ? { focus: rows[0].key } : null
  const r = rows[i]
  switch (keyName) {
    case 'ArrowDown':
      return { focus: rows[Math.min(rows.length - 1, i + 1)].key }
    case 'ArrowUp':
      return { focus: rows[Math.max(0, i - 1)].key }
    case 'Home':
      return { focus: rows[0].key }
    case 'End':
      return { focus: rows[rows.length - 1].key }
    case 'ArrowRight':
      if (r.expandable && !r.open) return { toggle: true }
      if (r.expandable && rows[i + 1]) return { focus: rows[i + 1].key }
      return null
    case 'ArrowLeft':
      if (r.expandable && r.open) return { toggle: true }
      if (r.parent) return { focus: r.parent }
      return null
    case 'Enter':
    case ' ':
      return { select: true }
    default:
      return null
  }
}

export function genusMembers(pred: Pick<IdentifyResult, 'species' | 'speciesAll'> | null | undefined, genus: string, n = 3): string[] {
  const prefix = `${genus} `
  return (pred?.speciesAll || pred?.species || [])
    .filter((r) => r[0].startsWith(prefix))
    .sort((a, b) => b[1] - a[1])
    .slice(0, n)
    .map((r) => r[0])
}

export function filterTreeRowsByQuery(tree: GenusNode[], query: string): GenusNode[] {
  const q = foldDiacritics(query)
  if (!q) return tree
  const matches = (taxon: string) => {
    if (foldDiacritics(taxon).includes(q)) return true
    return formerNames(taxon).some((alias) => foldDiacritics(alias).includes(q))
  }
  const out: GenusNode[] = []
  for (const g of tree) {
    if (matches(g.taxon)) {
      out.push(g)
      continue
    }
    const keptSpecies: SpeciesNode[] = []
    for (const s of g.species) {
      if (matches(s.taxon)) {
        keptSpecies.push(s)
      } else {
        const keptSsp = s.subspecies.filter((ss) => matches(ss.taxon))
        if (keptSsp.length) keptSpecies.push({ ...s, subspecies: keptSsp })
      }
    }
    if (keptSpecies.length) out.push({ ...g, species: keptSpecies })
  }
  return out
}

// ---- Standalone offline All Taxa (15,300) search ----

export interface TaxonVocabDoc {
  schema: string
  counts: {
    leaves: number
    species: number
    subspecies: number
    genera: number
    tribes: number
    subfamilies: number
    aliases: number
  }
  genera: string[]
  leaves: string[]
  aliases: Record<string, string>
}

export interface VocabSearchHit {
  taxon: string
  rank: 'genus' | 'species' | 'subspecies'
  matchedAlias: string | null
}

export function searchTaxonVocab(vocab: TaxonVocabDoc | null | undefined, query: string, limit = 60): VocabSearchHit[] {
  if (!vocab) return []
  const q = foldDiacritics(query)
  if (!q) {
    return vocab.leaves.slice(0, limit).map((taxon) => ({
      taxon,
      rank: rankOf(taxon) || 'species',
      matchedAlias: null,
    }))
  }
  const tokens = q.split(/\s+/).filter(Boolean)
  const matchesTokens = (text: string) => {
    const folded = foldDiacritics(text)
    return tokens.every((tok) => folded.includes(tok))
  }
  const prefixHits: VocabSearchHit[] = []
  const substrHits: VocabSearchHit[] = []
  const seen = new Set<string>()

  const pushHit = (taxon: string, rank: 'genus' | 'species' | 'subspecies', matchedAlias: string | null) => {
    if (seen.has(taxon)) return
    seen.add(taxon)
    const folded = foldDiacritics(taxon)
    if (folded.startsWith(q)) prefixHits.push({ taxon, rank, matchedAlias })
    else substrHits.push({ taxon, rank, matchedAlias })
  }

  for (const g of vocab.genera) {
    if (matchesTokens(g)) pushHit(g, 'genus', null)
    if (prefixHits.length >= limit) break
  }
  for (const leaf of vocab.leaves) {
    if (matchesTokens(leaf)) {
      pushHit(leaf, rankOf(leaf) || 'species', null)
      if (prefixHits.length + substrHits.length >= limit * 3) break
    }
  }
  for (const [alias, canon] of Object.entries(vocab.aliases || {})) {
    if (matchesTokens(alias)) {
      pushHit(canon, rankOf(canon) || 'species', alias)
    }
  }
  return [...prefixHits, ...substrHits].slice(0, limit)
}
