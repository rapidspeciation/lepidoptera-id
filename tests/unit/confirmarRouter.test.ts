import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  confirmarContextForLoc,
  fieldNoteForCard,
  filterConfirmarCards,
  resolveConfirmarForSide,
  resolveConfirmarVisualCard,
  type ConfirmarFieldNotesDoc,
  type ConfirmarTaxonomyIndex,
  type ConfirmarVisualManifest,
} from '../../src/lib/taxonomy/confirmarRouter'

const PUBLIC = resolve(__dirname, '../../public')
const manifest = JSON.parse(
  readFileSync(resolve(PUBLIC, 'confirmar/confirmar_visual_manifest.json'), 'utf8'),
) as ConfirmarVisualManifest
const taxonomyIndex = JSON.parse(
  readFileSync(resolve(PUBLIC, 'confirmar/confirmar_taxonomy_index.json'), 'utf8'),
) as ConfirmarTaxonomyIndex
const fieldNotes = JSON.parse(
  readFileSync(resolve(PUBLIC, 'data/confirmar_field_notes.json'), 'utf8'),
) as ConfirmarFieldNotesDoc

describe('Confirmar 5-tier router, EC polygon, side_empty, honest_note, and PILOT10 notes', () => {
  it('routes all 5 tiers: runner_up, intraspecific, top1_comimic, runner_up_pair, and honest_note', () => {
    // Tier 1: (#1, #2) runner_up -> p01 East Napo
    const tier1 = resolveConfirmarVisualCard(manifest, {
      topPredictions: [
        { name: 'Heliconius erato', p: 0.65 },
        { name: 'Heliconius melpomene', p: 0.3 },
      ],
      sideAndes: 'East',
      locale: 'en',
    })
    expect(tier1?.displayKind).toBe('card')
    expect(tier1?.cardId).toBe('p01_east_napo')
    expect(tier1?.source).toBe('runner_up')

    // Tier 1b: intraspecific subspecies pair (p07 Hypothyris euclea intermedia vs pyrippe)
    const intra = resolveConfirmarVisualCard(manifest, {
      topPredictions: [
        {
          name: 'Hypothyris euclea',
          p: 0.85,
          subspecies: [{ name: 'Hypothyris euclea intermedia', p: 0.6 }],
        },
        { name: 'Pieris rapae', p: 0.1 },
      ],
      sideAndes: 'East',
      locale: 'es',
    })
    expect(intra?.displayKind).toBe('card')
    expect(intra?.pairId).toBe('p07')
    expect(intra?.source).toBe('intraspecific')

    // Tier 2: #1 fail-closed co-mimic when partner is not ranked (with explicit side)
    const comimic = resolveConfirmarVisualCard(manifest, {
      topPredictions: [
        { name: 'Heliconius erato', p: 0.9 },
        { name: 'Pieris rapae', p: 0.05 },
      ],
      sideAndes: 'West',
      locale: 'en',
    })
    expect(comimic?.displayKind).toBe('card')
    expect(comimic?.cardId).toBe('p01_west')
    expect(comimic?.source).toBe('top1_comimic')

    // Tier 3: runner_up_pair when #1 has zero active guides
    const runnerPair = resolveConfirmarVisualCard(manifest, {
      topPredictions: [
        { name: 'Pieris rapae', p: 0.6 },
        { name: 'Heliconius erato', p: 0.2 },
        { name: 'Heliconius melpomene', p: 0.15 },
      ],
      sideAndes: 'East',
      locale: 'en',
    })
    expect(runnerPair?.displayKind).toBe('card')
    expect(runnerPair?.source).toBe('runner_up_pair')

    // Tier 5: honest_note for an inseparable pair in the real manifest
    const inseparablePair = Object.values(manifest.pairs).find((p) =>
      p.routes.some((r) => r.status === 'not_reliably_separable_in_photos'),
    )
    expect(inseparablePair).toBeDefined()
    const honestEn = resolveConfirmarVisualCard(manifest, {
      topPredictions: [
        { name: inseparablePair!.species_a, p: 0.55 },
        { name: inseparablePair!.species_b, p: 0.4 },
      ],
      locale: 'en',
    })
    const honestEs = resolveConfirmarVisualCard(manifest, {
      topPredictions: [
        { name: inseparablePair!.species_a, p: 0.55 },
        { name: inseparablePair!.species_b, p: 0.4 },
      ],
      locale: 'es',
    })
    expect(honestEn?.displayKind).toBe('honest_note')
    expect(honestEn?.honestNote).toContain("photo alone can't tell them apart")
    expect(honestEs?.displayKind).toBe('honest_note')
    expect(honestEs?.honestNote).toContain('una foto sola no basta')
  })

  it('hides Ecuador guides outside continental Ecuador and maps EC regions accurately', () => {
    expect(confirmarContextForLoc({ mode: 'country', iso: 'PE' }).hide).toBe(true)
    expect(confirmarContextForLoc({ mode: 'region', region: 'Galapagos' }).hide).toBe(true)
    expect(confirmarContextForLoc({ mode: 'coords', lat: -0.74, lon: -90.31 }).hide).toBe(true)
    expect(confirmarContextForLoc({ mode: 'region', region: 'Oriente' })).toEqual({
      hide: false,
      sideAndes: 'East',
      sideLean: null,
    })
    expect(confirmarContextForLoc({ mode: 'region', region: 'Costa' })).toEqual({
      hide: false,
      sideAndes: 'West',
      sideLean: null,
    })
  })

  it('returns non-trapping side_empty when user manually switches to a side with no guide', () => {
    // Pick a real East-only pair from the manifest
    const eastOnly = Object.values(manifest.pairs).find((p) => {
      const actives = p.routes.filter((r) => r.status === 'active')
      return actives.length === 1 && actives[0].side_andes.length === 1 && actives[0].side_andes[0] === 'East'
    })
    expect(eastOnly).toBeDefined()
    const res = resolveConfirmarForSide(
      manifest,
      {
        topPredictions: [
          { name: eastOnly!.species_a, p: 0.6 },
          { name: eastOnly!.species_b, p: 0.35 },
        ],
        sideAndes: 'West',
        locale: 'en',
      },
      'West',
      { sideAndes: null, sideLean: null },
    )
    expect(res?.displayKind).toBe('side_empty')
    expect(res?.chosenSide).toBe('West')
    expect(res?.alternateSide).toBe('East')
  })

  it('serves all 5 audited PILOT10 bilingual field notes by cardId in EN and ES', () => {
    const expectedIds = ['p01_east_napo', 'w7_21', 'w3b_12', 'w6_06', 'w6_01']
    for (const id of expectedIds) {
      const en = fieldNoteForCard(fieldNotes, id, 'en')
      const es = fieldNoteForCard(fieldNotes, id, 'es')
      expect(en?.text.length).toBeGreaterThan(30)
      expect(es?.text.length).toBeGreaterThan(30)
      expect(`${en?.text} ${es?.text}`).not.toMatch(/field-audit|auditoría de campo/i)
    }
    expect(fieldNoteForCard(fieldNotes, 'p01_east_napo', 'en')?.text.toLowerCase()).toContain('upperside-only')
    expect(fieldNoteForCard(fieldNotes, 'w7_21', 'en')?.text.toLowerCase()).toContain('closed-wing')
    expect(fieldNoteForCard(fieldNotes, 'w3b_12', 'en')?.text.toLowerCase()).toContain('western-slope')
    expect(fieldNoteForCard(fieldNotes, 'w6_06', 'en')?.text.toLowerCase()).toContain('open translucent')
    expect(fieldNoteForCard(fieldNotes, 'w6_01', 'en')?.text.toLowerCase()).toContain('detached museum wings')
    expect(fieldNoteForCard(fieldNotes, 'p03', 'en')).toBeNull()
  })

  it('dynamically computes Confirmar taxonomy counts and filters by structured surface enum', () => {
    expect(taxonomyIndex.counts.cards).toBe(91)
    expect(taxonomyIndex.counts.subfamilies).toBeGreaterThanOrEqual(8)
    expect(taxonomyIndex.counts.tribes).toBeGreaterThanOrEqual(13)
    expect(taxonomyIndex.counts.genera).toBe(38)

    const restricted = filterConfirmarCards(taxonomyIndex.cards, { surface: 'restricted' })
    expect(restricted.length).toBeGreaterThanOrEqual(1)
    expect(restricted.every((c) => c.surface === 'restricted')).toBe(true)

    const under = filterConfirmarCards(taxonomyIndex.cards, { surface: 'under' })
    expect(under.length).toBeGreaterThanOrEqual(13)
    expect(under.every((c) => c.surface === 'under')).toBe(true)
    expect(under.some((c) => c.cardId === 'w8f_03')).toBe(true)

    const searchHits = filterConfirmarCards(taxonomyIndex.cards, { query: 'erato napo' })
    expect(searchHits.some((c) => c.cardId === 'p01_east_napo')).toBe(true)

    // Wave 8 regional complements coexist cleanly with West/East originals
    const aeriaEast = resolveConfirmarVisualCard(manifest, {
      topPredictions: [
        { name: 'Aeria eurimedia', p: 0.6 },
        { name: 'Scada zibia', p: 0.35 },
      ],
      sideAndes: 'East',
      locale: 'en',
    })
    expect(aeriaEast?.cardId).toBe('w8_04')
    expect(aeriaEast?.viewBadge).toBe('Dorsal & ventral views')

    const mechWest = resolveConfirmarVisualCard(manifest, {
      topPredictions: [
        { name: 'Mechanitis lysimnia', p: 0.6 },
        { name: 'Mechanitis polymnia', p: 0.35 },
      ],
      sideAndes: 'West',
      locale: 'es',
    })
    expect(mechWest?.cardId).toBe('w8b_03')
    expect(mechWest?.viewBadge).toBe('Vistas dorsal y ventral')
  })
})
