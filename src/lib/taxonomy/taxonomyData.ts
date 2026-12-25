/**
 * One shared copy of `data/taxonomy.json` (species -> tribe and subfamily), used by the result ranking in Identify
 * and by the taxon header in Guides. A failed fetch is not remembered, so it is tried again on the next call.
 */
import type { TaxonomyData } from '../inference/types'
import { lookupOrder } from './taxonNames'

let taxonomyJob: Promise<TaxonomyData | null> | null = null

export function loadTaxonomyData(
  baseUrl = (import.meta.env?.BASE_URL ?? './'),
  fetchImpl: typeof fetch = (...a) => globalThis.fetch(...a),
): Promise<TaxonomyData | null> {
  taxonomyJob ??= fetchImpl(`${baseUrl.replace(/\/?$/, '/')}data/taxonomy.json`, { credentials: 'same-origin' })
    .then((r) => (r.ok ? (r.json() as Promise<TaxonomyData>) : null))
    .catch(() => null)
    .then((data) => {
      if (!data) taxonomyJob = null
      return data
    })
  return taxonomyJob
}

/**
 * Known ranks above a species or subspecies, highest first. Unknown ranks are left out, and a genus gets none
 * because the file only places species and its genus may be split between tribes.
 */
export function taxonLineage(
  taxonomy: TaxonomyData | null | undefined,
  taxon: string,
): { rank: 'subfamily' | 'tribe'; name: string }[] {
  const words = taxon.trim().split(/\s+/)
  if (!taxonomy || words.length < 2) return []
  const species = lookupOrder(words.slice(0, 2).join(' ')).find((name) => Object.hasOwn(taxonomy.species, name))
  if (!species) return []
  const [tribe, subfamily] = taxonomy.species[species]
  const out: { rank: 'subfamily' | 'tribe'; name: string }[] = []
  if (taxonomy.subfamilies[subfamily]) out.push({ rank: 'subfamily', name: taxonomy.subfamilies[subfamily] })
  if (taxonomy.tribes[tribe]) out.push({ rank: 'tribe', name: taxonomy.tribes[tribe] })
  return out
}
