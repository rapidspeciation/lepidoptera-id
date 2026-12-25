import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TaxonomyData } from '../../src/lib/inference/types'
import {
  creditWithoutLicense,
  licenseInfo,
  taxonSearchLinks,
  type ReferencePhoto,
} from '../../src/lib/media/refPhotos'
import { guidesForTaxon, type ConfirmarTaxonomyIndex } from '../../src/lib/taxonomy/confirmarRouter'
import { setTaxonNameMap } from '../../src/lib/taxonomy/taxonNames'
import { taxonLineage } from '../../src/lib/taxonomy/taxonomyData'

const readJson = <T>(rel: string): T => JSON.parse(readFileSync(resolve(__dirname, '../../public', rel), 'utf8')) as T
const taxonomy = readJson<TaxonomyData>('data/taxonomy.json')
const { cards } = readJson<ConfirmarTaxonomyIndex>('confirmar/confirmar_taxonomy_index.json')

beforeEach(() => setTaxonNameMap(null))

describe('taxonLineage', () => {
  it('places a subspecies through its species, subfamily first', () => {
    expect(taxonLineage(taxonomy, 'Mechanitis polymnia proceriformis')).toEqual([
      { rank: 'subfamily', name: 'Danainae' },
      { rank: 'tribe', name: 'Ithomiini' },
    ])
  })

  it('finds a species that the file lists under its former name', () => {
    setTaxonNameMap({ species: { 'Mechanitis polymnia': 'Mechanitis nova' } })
    expect(taxonLineage(taxonomy, 'Mechanitis nova')).toHaveLength(2)
  })

  it('skips negative indexes, unknown species and genera instead of guessing', () => {
    const doc: TaxonomyData = {
      head: '',
      tribes: ['Tribini'],
      subfamilies: ['Subinae'],
      species: { 'Aus bus': [-1, 0], 'Aus cus': [-1, -1] },
    }
    expect(taxonLineage(doc, 'Aus bus')).toEqual([{ rank: 'subfamily', name: 'Subinae' }])
    expect(taxonLineage(doc, 'Aus cus')).toEqual([])
    expect(taxonLineage(doc, 'Aus dus')).toEqual([])
    expect(taxonLineage(doc, 'Aus')).toEqual([])
    expect(taxonLineage(null, 'Aus bus')).toEqual([])
  })
})

describe('loadTaxonomyData', () => {
  afterEach(() => vi.resetModules())

  it('shares one request and retries after a failure', async () => {
    vi.resetModules()
    const { loadTaxonomyData } = await import('../../src/lib/taxonomy/taxonomyData')
    const fail = vi.fn(async () => new Response('', { status: 503 }))
    expect(await loadTaxonomyData('./', fail)).toBeNull()
    const ok = vi.fn(async () => Response.json(taxonomy))
    const [a, b] = await Promise.all([loadTaxonomyData('./', ok), loadTaxonomyData('./', ok)])
    expect(a).toBe(b)
    expect(ok).toHaveBeenCalledTimes(1)
    expect(ok).toHaveBeenCalledWith('./data/taxonomy.json', { credentials: 'same-origin' })
  })
})

describe('guidesForTaxon', () => {
  it('lists plates of the exact subspecies first, then the other plates of its species', () => {
    const found = guidesForTaxon(cards, 'Heliconius erato cyrbia')
    expect(found[0]).toMatchObject({ scope: 'exact', card: { cardId: 'p01_west' } })
    expect(found.some((m) => m.scope === 'species')).toBe(true)
    const scopes = found.map((m) => m.scope)
    expect(scopes).toEqual([...scopes].sort())
    expect(new Set(found.map((m) => m.card.cardId)).size).toBe(found.length)
    for (const { card } of found) expect([card.speciesA, card.speciesB]).toContain('Heliconius erato')
  })

  it('finds the species plate for a subspecies that no plate names', () => {
    const found = guidesForTaxon(cards, 'Mechanitis polymnia unlisted')
    expect(found.length).toBeGreaterThan(0)
    for (const { card, scope } of found) {
      expect(scope).toBe('species')
      expect([card.speciesA, card.speciesB]).toContain('Mechanitis polymnia')
    }
  })

  it('counts a plate that lists the subspecies by its last name alone as exact', () => {
    const plate = guidesForTaxon(cards, 'Mechanitis polymnia proceriformis').find((m) => m.card.cardId === 'w4_07')
    expect(plate?.scope).toBe('exact')
  })

  it('covers every plate of a species or genus, and nothing for an unknown taxon', () => {
    const species = guidesForTaxon(cards, 'Heliconius erato')
    expect(species).toHaveLength(
      cards.filter((c) => [c.speciesA, c.speciesB].includes('Heliconius erato')).length,
    )
    expect(species.every((m) => m.scope === 'exact')).toBe(true)
    expect(guidesForTaxon(cards, 'Heliconius')).toHaveLength(
      cards.filter((c) => [c.genusA, c.genusB].includes('Heliconius')).length,
    )
    expect(guidesForTaxon(cards, 'Abablemma bilineata')).toEqual([])
    expect(guidesForTaxon(cards, '')).toEqual([])
  })

  it('never adds up words from the two sides of a plate', () => {
    // "erato" is one side of p01 and "melpomene" the other
    expect(guidesForTaxon(cards, 'Heliconius melpomene erato').every((m) => m.scope === 'species')).toBe(true)
  })
})

describe('photo credits and links', () => {
  const photo = (over: Partial<ReferencePhoto>): ReferencePhoto => ({
    id: 'x',
    url: 'u',
    thumb: 't',
    taxon: 'Aus bus',
    level: 'species',
    source: 'inat',
    credit: '(c) A. Person, some rights reserved (CC BY-NC)',
    ...over,
  })

  it('names Creative Commons URLs and leaves any other license URL unnamed', () => {
    expect(licenseInfo(photo({ license: 'http://creativecommons.org/licenses/by-nc/4.0/legalcode' }))).toEqual({
      label: 'CC BY-NC 4.0',
      url: 'http://creativecommons.org/licenses/by-nc/4.0/legalcode',
    })
    expect(licenseInfo(photo({ license: 'https://creativecommons.org/publicdomain/zero/1.0/' }))?.label).toBe('CC0')
    expect(licenseInfo(photo({ license: 'https://museum.example/terms' }))).toEqual({
      label: null,
      url: 'https://museum.example/terms',
    })
    expect(licenseInfo(photo({ license: '© All rights reserved' }))).toEqual({ label: '© All rights reserved', url: null })
    expect(licenseInfo(photo({ license: null }))).toBeNull()
  })

  it('drops the repeated license from the credit only when the license is shown beside it', () => {
    expect(creditWithoutLicense(photo({ license: 'CC-BY-NC' }), 'M')).toBe('(c) A. Person, some rights reserved')
    expect(creditWithoutLicense(photo({ license: null }), 'M')).toContain('(CC BY-NC)')
    expect(creditWithoutLicense(photo({ license: 'odd (license' }), 'M')).toBe('(c) A. Person, some rights reserved')
    expect(creditWithoutLicense(photo({ source: 'museum_wings' }), 'Museum')).toBe('Museum')
  })

  it('links the full name, and the species on Wikipedia in the chosen language', () => {
    const links = Object.fromEntries(taxonSearchLinks('Aus bus cus', 'es').map((l) => [l.site, l.url]))
    expect(links.inaturalist).toBe('https://www.inaturalist.org/taxa/search?q=Aus%20bus%20cus')
    expect(links.gbif).toBe('https://www.gbif.org/species/search?q=Aus%20bus%20cus')
    expect(links.wikipedia).toBe('https://es.wikipedia.org/w/index.php?search=Aus%20bus')
  })
})
