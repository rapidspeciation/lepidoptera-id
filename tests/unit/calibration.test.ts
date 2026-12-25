import { summarizeHistoryResult } from '../../src/lib/storage/historyStore'
import { describe, expect, it } from 'vitest'
import leafMerges from '../../public/data/leaf_merges.json'
import {
  applyLeafMerges,
  evalBetaDisplay,
  fmtPctCalibrated,
  fmtPctFast,
  rankInferenceResult,
  SLOT1_BETA_DISPLAY_CAL,
} from '../../src/lib/inference/calibration'
import { cropBoxForScope, extractUprightWingBoxes, type Mask } from '../../src/lib/inference/offlineId'
import { buildTree } from '../../src/lib/taxonomy/taxonTree'
import type { RawInferenceOutput, TaxonomyData } from '../../src/lib/inference/types'

function makeRaw(
  modelKind: 'full' | 'small' | 'server',
  fullLeaves: [string, number][],
): RawInferenceOutput {
  return {
    source: modelKind === 'server' ? 'server' : 'local',
    modelKind,
    modelVersion: modelKind === 'small' ? 'small-W2-20261123' : 'slot1-3bb-20261211',
    scope: 'union',
    fullLeaves,
    leafDistributionComplete: true,
    wingBox: [0.1, 0.1, 0.9, 0.9],
    boxes: [{ index: 0, box: [0.1, 0.1, 0.9, 0.9], confidence: 0.95 }],
    cropStatus: 'success',
    betaCal: modelKind === 'small' ? null : SLOT1_BETA_DISPLAY_CAL,
    ms: 120,
  }
}

describe('Model-keyed calibration, leaf merges, ties, and crop scopes', () => {
  it('applies V3-11 Beta calibration ONLY to Slot 1 Full/Server and NEVER to Fast (small)', () => {
    const leaves: [string, number][] = [
      ['Mechanitis messenoides messenoides', 0.85],
      ['Melinaea menophilus zaneka', 0.15],
    ]
    const fullRes = rankInferenceResult(makeRaw('full', leaves))
    const serverRes = rankInferenceResult(makeRaw('server', leaves))
    const fastRes = rankInferenceResult(makeRaw('small', leaves))

    expect(fullRes.calibrated).toBe(true)
    expect(fullRes.modelBadge).toBeNull()
    expect(fullRes.displayConfidence?.species).toBeCloseTo(
      evalBetaDisplay(0.85, SLOT1_BETA_DISPLAY_CAL.species),
      3,
    )
    expect(serverRes.calibrated).toBe(true)
    expect(serverRes.displayConfidence?.species).toBe(fullRes.displayConfidence?.species)

    // Fast student model: strictly uncalibrated with plain "Fast model" badge
    expect(fastRes.calibrated).toBe(false)
    expect(fastRes.modelBadge).toBe('fast_model')
    expect(fastRes.displayConfidence).toBeNull()
  })

  it('calibrates ONLY #1 species and #1 genus, keeping #2/#3 sibling genera at honest raw shares (Opus R2 F1)', () => {
    const leaves: [string, number][] = [
      ['Heliconius numata bicoloratus', 0.78],
      ['Heliconius numata euphone', 0.05],
      ['Melinaea menophilus', 0.11],
      ['Melinaea menophilus zaneka', 0.02],
      ['Mechanitis polymnia', 0.02],
      ['Hypothyris euclea', 0.02],
    ]
    const res = rankInferenceResult(makeRaw('server', leaves))
    expect(res.calibrated).toBe(true)
    expect(res.displayConfidence).not.toBeNull()
    const dc = res.displayConfidence!

    // #1 genus (Heliconius, raw 0.83) receives top-1 Beta calibration
    expect(dc.genusName).toBe('Heliconius')
    expect(dc.genus).toBeCloseTo(evalBetaDisplay(0.83, SLOT1_BETA_DISPLAY_CAL.genus), 3)
    expect(Object.keys(dc.genera)).toEqual(['Heliconius'])
    expect(dc.genera.Heliconius).toBe(dc.genus)

    // #2 (Melinaea, 0.13) and #3 (Mechanitis, 0.02) MUST NOT be calibrated or inflated!
    expect(dc.genera.Melinaea).toBeUndefined()
    expect(dc.genera.Mechanitis).toBeUndefined()
    const melinaeaRow = res.genus.find(([g]) => g === 'Melinaea')
    const mechanitisRow = res.genus.find(([g]) => g === 'Mechanitis')
    expect(melinaeaRow?.[1]).toBeCloseTo(0.13, 3)
    expect(mechanitisRow?.[1]).toBeCloseTo(0.02, 3)
    // Raw sibling genus shares sum to <= 1.0
    const rawGenusSum = res.genusAll.reduce((acc, [, p]) => acc + p, 0)
    expect(rawGenusSum).toBeLessThanOrEqual(1.0005)
  })

  it('uses only the calibration that belongs to the server revision, through ranking and History', () => {
    const run = (modelVersion: string, modelKind: 'server' | 'full' = 'server') =>
      rankInferenceResult({
        source: modelKind === 'full' ? 'local' : 'server',
        modelKind,
        modelVersion,
        scope: 'union',
        fullLeaves: [['Heliconius numata', 0.7], ['Heliconius erato', 0.1], ['Melinaea mothone', 0.2]],
        leafDistributionComplete: true,
        wingBox: null,
        boxes: [],
        cropStatus: 'success',
        betaCal: null,
        ms: 1,
      })

    // Live 3m values: species 0.70 -> 91 %, genus 0.80 -> 80 %. The genus is raised to its own species.
    for (const rev of ['3m-fp32-s1701-20261217', '3m_bio_d2s_d2l_eq_s1701']) {
      const dc = run(rev).displayConfidence!
      expect(dc.species).toBeCloseTo(evalBetaDisplay(0.7, { a: 0.62916, b: 1.026281, c: 1.305153 }), 3)
      expect(dc.genus).toBe(dc.species)
      expect(dc.genera.Heliconius).toBe(dc.species)
    }

    const unknown = run('4x-some-future-model')
    expect(unknown).toMatchObject({ calibrated: false, modelBadge: null, displayConfidence: null })
    expect(summarizeHistoryResult(unknown)).toMatchObject({ prob: 0.7, calibrated: false })

    // Near misses are different models: no calibration in the result or in History.
    for (const rev of [
      '3m-fp32-s17010', '3m-fp32-s1701-retrained', 'x3m-fp32-s1701', '3m_bio_d2s_d2l_eq_s17010',
      'experimental-slot1-retrained', 'slot1-server-20261211-b', 'slot1-3bb2',
    ]) {
      const near = run(rev)
      expect(near, rev).toMatchObject({ calibrated: false, displayConfidence: null })
      expect(summarizeHistoryResult(near), rev).toMatchObject({ prob: 0.7, calibrated: false })
    }

    const slot1 = evalBetaDisplay(0.7, SLOT1_BETA_DISPLAY_CAL.species)
    expect(run('slot1-server-20261211').displayConfidence!.species).toBeCloseTo(slot1, 3)
    expect(run('any', 'full').displayConfidence!.species).toBeCloseTo(slot1, 3)
  })

  it('keeps every parent share at or above its children when the top species sits in the second genus', () => {
    const res = rankInferenceResult({
      ...makeRaw('server', [['A a', 0.3], ['B b', 0.18], ['B c', 0.17], ['C d', 0.2], ['D e', 0.15]]),
      modelVersion: '3m-fp32-s1701-20261217',
      betaCal: null,
    })
    const tree = buildTree(res)
    const share = Object.fromEntries(tree.flatMap((g) => [g, ...g.species]).map((n) => [n.taxon, n.prob]))
    expect(share).toMatchObject({ A: 0.3, 'A a': 0.3, B: 0.35, 'B b': 0.18, 'B c': 0.17 })
    for (const g of tree) for (const s of g.species) expect(g.prob!).toBeGreaterThanOrEqual(s.prob!)

    // The calibrated genus (B) is not the parent of the calibrated species (A a), so no genus A value may undercut it.
    const dc = res.displayConfidence!
    expect(dc.species).toBeCloseTo(0.7138, 4)
    expect(dc.genera).toEqual({ B: dc.genus })
    // Neither rank is certain enough for a headline, so History shows the raw share.
    expect(res.headline.kind).toBe('unsure')
    expect(summarizeHistoryResult(res)).toMatchObject({ title: 'A a', prob: 0.3, calibrated: false })
  })

  it('formats <1% and >99% for calibrated scores, and caps Fast scores at 99% (never >99%)', () => {
    expect(fmtPctCalibrated(0.002)).toBe('<1%')
    expect(fmtPctCalibrated(0.998)).toBe('>99%')
    expect(fmtPctCalibrated(0.742)).toBe('74%')

    expect(fmtPctFast(0.002)).toBe('<1%')
    expect(fmtPctFast(0.999)).toBe('99%')
    expect(fmtPctFast(1.0)).toBe('99%')
  })

  it('bundles all 48 Option 1A leaf merges and conserves probability mass when merging', () => {
    expect(leafMerges.count).toBe(48)
    expect(Object.keys(leafMerges.merges).length).toBe(48)
    const [srcLeaf, dstLeaf] = Object.entries(leafMerges.merges)[0]
    const merged = applyLeafMerges(
      [
        [srcLeaf, 0.3],
        [dstLeaf, 0.5],
        ['Greta andromica', 0.2],
      ],
      leafMerges.merges,
    )
    const map = new Map(merged)
    expect(map.has(srcLeaf)).toBe(false)
    expect(map.get(dstLeaf)).toBeCloseTo(0.8, 6)
    expect([...map.values()].reduce((a, b) => a + b, 0)).toBeCloseTo(1.0, 6)
  })

  it('detects two-genera tie and tribe/subfamily fallback rungs when genus is uncertain', () => {
    const tax: TaxonomyData = {
      head: 'test',
      tribes: ['Ithomiini', 'UNKNOWN_tribe_Foo'],
      subfamilies: ['Danainae'],
      species: {
        'Mechanitis messenoides': [0, 0],
        'Melinaea menophilus': [0, 0],
        'Hypothyris euclea': [0, 0],
      },
    }
    const leaves: [string, number][] = [
      ['Mechanitis messenoides', 0.48],
      ['Melinaea menophilus', 0.38],
      ['Hypothyris euclea', 0.14],
    ]
    const res = rankInferenceResult(makeRaw('full', leaves), { taxonomy: tax })
    expect(res.headline).toEqual({ kind: 'tribe', name: 'Ithomiini', p: 1 })
    expect(res.twoGeneraTie).not.toBeNull()
    expect(res.twoGeneraTie![0].genus).toBe('Mechanitis')
    expect(res.twoGeneraTie![1].genus).toBe('Melinaea')
    expect(res.rungs).toHaveLength(2)
    expect(res.rungs[0]).toMatchObject({ kind: 'genus', name: 'Mechanitis', sure: false })
    expect(res.rungs[1]).toMatchObject({ kind: 'tribe', name: 'Ithomiini', sure: true })
  })

  it('exposes individual upright wing boxes before union and respects explicit CropScope', () => {
    const makeMask = (uid: string, bbox: [number, number, number, number], conf: number): Mask => ({
      uid,
      confidence: conf,
      bbox,
      raster: new Uint8Array(64 * 64),
      fill: 0.5,
      clamp: 0,
    })
    const boxes = extractUprightWingBoxes(
      [makeMask('p000', [0.1, 0.2, 0.4, 0.6], 0.92), makeMask('p001', [0.5, 0.2, 0.8, 0.7], 0.88)],
      1,
    )
    expect(boxes).toHaveLength(2)

    const unionScope = cropBoxForScope(boxes, 1000, 1000, 'union')
    expect(unionScope.status).toBe('success')
    expect(unionScope.box).toEqual([100, 200, 800, 700])

    const box0Scope = cropBoxForScope(boxes, 1000, 1000, 0)
    expect(box0Scope.status).toBe('single_box')
    expect(box0Scope.box).toEqual([100, 200, 400, 600])

    const box1Scope = cropBoxForScope(boxes, 1000, 1000, 1)
    expect(box1Scope.status).toBe('single_box')
    expect(box1Scope.box).toEqual([500, 200, 800, 700])

    const wholeScope = cropBoxForScope(boxes, 1000, 1000, 'whole')
    expect(wholeScope.status).toBe('whole_image')
    expect(wholeScope.box).toEqual([0, 0, 1000, 1000])
  })
})
