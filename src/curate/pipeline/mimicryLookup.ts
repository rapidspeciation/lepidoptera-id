/** Mimicry ring of a named taxon, from the published table. Photos are never used to guess a ring. */
import { lookupOrder } from '../../lib/taxonomy/taxonNames'
import type { MimicryRing } from '../types'

type Entry = { ring?: string; status: 'monomorphic' | 'polymorphic' | 'sex_dependent'; rings?: string[]; maleRing?: string; femaleRing?: string }
export interface MimicryTable { schema: string; species: Record<string, Entry>; subspecies: Record<string, Entry> }
export const MIMICRY_TABLE = 'curate/mimicry_dore2022.json'
const SOURCE = 'Doré et al. (2022)' as const

/** The subspecies decides when the table has it, else the species. A ring is named only when there is just one. */
export function mimicryOf(taxon: string, table: MimicryTable): MimicryRing {
  const names = lookupOrder(taxon)
  const species = names.map((n) => n.split(' ').slice(0, 2).join(' ')).flatMap(lookupOrder)
  const own = <T>(o: Record<string, T>, k: string): T | undefined => (Object.hasOwn(o, k) ? o[k] : undefined)
  const hit = names.map((n) => own(table.subspecies, n)).find(Boolean) ?? species.map((n) => own(table.species, n)).find(Boolean)
  if (!hit) return { ring: null, status: 'unknown', source: SOURCE }
  return { ring: hit.status === 'monomorphic' ? hit.ring ?? null : null, status: hit.status, ...(hit.rings ? { rings: [...hit.rings] } : {}), source: SOURCE }
}

export async function loadMimicry(readTable: <T>(path: string) => Promise<T | null>): Promise<MimicryTable | null> {
  return readTable<MimicryTable>(MIMICRY_TABLE).catch(() => null)
}
