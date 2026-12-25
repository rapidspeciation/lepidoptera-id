import { describe, expect, it } from 'vitest'
import {
  ecuadorSideFromGps,
  ecuadorSideLeanFromGps,
  isInContinentalEcuador,
} from '../../src/lib/geo/countries'
import { elevationFactor, GeoPrior, type GeoPriorMeta } from '../../src/lib/geo/geoSpatial'
import { rankInferenceResult, SLOT1_BETA_DISPLAY_CAL } from '../../src/lib/inference/calibration'
import type { RawInferenceOutput } from '../../src/lib/inference/types'

function makeSyntheticMeta(): GeoPriorMeta {
  return {
    res: 0.5,
    tiles: ['world'],
    species: ['Mechanitis messenoides', 'Heliconius erato', 'Pieris rapae'],
    n_records: [500, 1000, 5000],
    ec_regions: ['Costa', 'Sierra', 'Oriente', 'Galapagos'],
    ec_region_counts: {
      '0': [0, 5, 250, 0], // Mechanitis messenoides -> Oriente
      '1': [120, 20, 180, 0], // Heliconius erato -> Costa & Oriente
      '2': [0, 0, 0, 0], // Pieris rapae -> not in Ecuador
    },
    country_counts: {
      '0': { EC: 255, PE: 200 },
      '1': { EC: 320, CO: 400 },
      '2': { US: 3000, GB: 2000 },
    },
    elev_lo: [200, 0, 0],
    elev_hi: [1400, 1600, 2500],
    settings: {
      coords_only: { b: 10, lam: 0.95, h_km: 100 },
      coords_elev: { b: 10, lam: 0.95, h_km: 100, lamE: 0.7, sigma: 350 },
      ec_region: { b: 30, lam: 0.99 },
      country_only: { b: 30, lam: 0.98 },
    },
  }
}

describe('Spatial geographic prior, Ecuador regions, elevation, and Any->Country->Any invariance', () => {
  it('re-ranks cleanly across Ecuador regions and preserves exact Any -> Country -> Any invariance without re-inferring', async () => {
    const gp = new GeoPrior('http://local').initFromMeta(makeSyntheticMeta())
    const raw: RawInferenceOutput = {
      source: 'local',
      modelKind: 'full',
      modelVersion: 'slot1-3bb-20261211',
      scope: 'union',
      fullLeaves: [
        ['Pieris rapae', 0.52],
        ['Mechanitis messenoides messenoides', 0.48],
      ],
      leafDistributionComplete: true,
      wingBox: null,
      boxes: [],
      cropStatus: 'success',
      betaCal: SLOT1_BETA_DISPLAY_CAL,
      ms: 85,
    }
    const snapshotBefore = JSON.stringify(raw.fullLeaves)

    const any1 = rankInferenceResult(raw, { prior: null })
    expect(any1.species[0][0]).toBe('Pieris rapae')
    expect(any1.species[0][2]).toBe(0) // not OOR when Anywhere

    const ecPrior = await gp.prior({ country: 'EC' })
    const inEc = rankInferenceResult(raw, { prior: ecPrior })
    expect(inEc.species[0][0]).toBe('Mechanitis messenoides')
    expect(inEc.species[1][0]).toBe('Pieris rapae')
    expect(inEc.species[1][2]).toBe(1) // flagged outside region in EC

    const orientePrior = await gp.prior({ ecRegion: 'Oriente' })
    const inOriente = rankInferenceResult(raw, { prior: orientePrior })
    expect(inOriente.species[0][0]).toBe('Mechanitis messenoides')

    // Returning to Any must reproduce the exact original ranking & probabilities with zero mutation
    const any2 = rankInferenceResult(raw, { prior: null })
    expect(any2.species).toEqual(any1.species)
    expect(any2.displayConfidence).toEqual(any1.displayConfidence)
    expect(JSON.stringify(raw.fullLeaves)).toBe(snapshotBefore)
  })

  it('applies elevation factor smoothly when elevation is outside a species range', async () => {
    const e = elevationFactor(2600, [200, 1800], [1200, 3000], 400)!
    expect(e[0]).toBeLessThan(0.05) // 1400 m above lowland upper bound
    expect(e[1]).toBe(1) // inside highland range

    const gp = new GeoPrior('http://local').initFromMeta(makeSyntheticMeta())
    const lowPrior = await gp.prior({ country: 'EC', elev: 500 })
    const highPrior = await gp.prior({ country: 'EC', elev: 2800 })
    expect(lowPrior!.weight('Mechanitis messenoides')).toBeGreaterThan(highPrior!.weight('Mechanitis messenoides'))
  })

  it('classifies continental Ecuador polygon, East/West Andes divide, and ridge lean accurately', () => {
    // Tena (Napo, Amazon) -> continental EC, East
    expect(isInContinentalEcuador(-0.99, -77.81)).toBe(true)
    expect(ecuadorSideFromGps(-0.99, -77.81)).toBe('East')

    // Mindo (West slope) -> continental EC, West
    expect(isInContinentalEcuador(-0.05, -78.78)).toBe(true)
    expect(ecuadorSideFromGps(-0.05, -78.78)).toBe('West')

    // Quito (inter-Andean valley) -> continental EC, neutral (neither forced East nor West)
    expect(isInContinentalEcuador(-0.18, -78.47)).toBe(true)
    expect(ecuadorSideFromGps(-0.18, -78.47)).toBeNull()
    expect(ecuadorSideLeanFromGps(-0.18, -78.47)).toBeNull()

    // West-slope cloud forest corridor point (~0.25° west of ridge at lat 0) -> null side, West lean
    expect(ecuadorSideFromGps(0, -78.65)).toBeNull()
    expect(ecuadorSideLeanFromGps(0, -78.65)).toBe('West')

    // Galápagos & Lima -> outside continental Ecuador
    expect(isInContinentalEcuador(-0.74, -90.31)).toBe(false)
    expect(isInContinentalEcuador(-12.04, -77.04)).toBe(false)
  })
})
