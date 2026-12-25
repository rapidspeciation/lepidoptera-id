import { describe, expect, it } from 'vitest'
import { chooseId, ctcLogProb, findId, parseIdLexicon, schemePattern, type Posteriors } from '../../src/curate/pipeline/idSchemes'
import { BIG_LINE_INPUT, labelSex, lineSize, readPinLabels, textBoxes } from '../../src/curate/pipeline/labelOcr'
import type { Rgba } from '../../src/curate/pipeline/image'
import type { RunModel, TensorLike } from '../../src/curate/pipeline/modelRun'

const generic = { id: 'generic' as const, pattern: '' }
const photo = (width: number, height: number): Rgba => ({ width, height, data: new Uint8ClampedArray(width * height * 4).fill(200) })
const num = (n: number, digits: number) => String(n).padStart(digits, '0')

describe('catalogue number schemes', () => {
  it('finds a number alone and inside a longer line', () => {
    expect(findId('SPEC - 0001', generic)).toEqual({ id: 'SPEC-0001', how: 'line' })
    expect(findId('Napo SPEC-0001 ♂', generic)).toEqual({ id: 'SPEC-0001', how: 'token' })
  })
  it('leaves dates, author years and heights alone', () => {
    for (const t of ['Oct. 1915', 'Cramer 1777', '500 m', 'Tena, 500 m', '12.XI.1999', 'Alt. 1200']) expect(findId(t, generic), t).toBeNull()
  })
  it('museum schemes only take their own prefix', () => {
    const id = `NHMUK${num(12, 9)}`
    expect(findId(id, { id: 'nhmuk', pattern: '' })?.id).toBe(id)
    expect(findId(id, { id: 'mecn', pattern: '' })).toBeNull()
  })
  it('refuses a pattern that is broken or matches nothing at all', () => {
    expect(schemePattern({ id: 'custom', pattern: '(' })).toBeNull()
    expect(schemePattern({ id: 'custom', pattern: 'X*' })).toBeNull()
    expect(findId('lot VOUCH-001', { id: 'custom', pattern: 'VOUCH-\\d{3}' })?.id).toBe('VOUCH-001')
  })
  it('reads the numbers of a table by its header, or the first column', () => {
    expect(parseIdLexicon('species,Catalog Number\nA b,SPEC-0001\nC d,SPEC-0002')).toEqual(['SPEC-0001', 'SPEC-0002'])
    expect(parseIdLexicon('SPEC-0001\tx\nSPEC-0002\ty')).toEqual(['SPEC-0001', 'SPEC-0002'])
  })
})

describe('list of known numbers', () => {
  const chars = ['blank', ...'0123456789SPEC-']
  /** One step per character, each followed by a blank. `also` gives a second character a share. */
  const view = (text: string, also: Record<number, [string, number]> = {}): Posteriors => {
    const classes = chars.length
    const probs = new Float32Array(text.length * 2 * classes).fill(1e-6)
    ;[...text].forEach((c, i) => {
      const [other, p] = also[i] ?? ['', 0]
      probs[i * 2 * classes + chars.indexOf(c)] = 1 - p
      if (other) probs[i * 2 * classes + chars.indexOf(other)] = p
      probs[(i * 2 + 1) * classes] = 1
    })
    return { probs, steps: text.length * 2, classes }
  }
  const line = (text: string, v: Posteriors) => [{ text, confidence: 0.99, view: v }]

  it('scores a text it saw above one it did not, and an unknown sign as impossible', () => {
    const v = view('SPEC-0001')
    expect(ctcLogProb(v, 'SPEC-0001', chars)).toBeCloseTo(0, 3)
    expect(ctcLogProb(v, 'SPEC-0007', chars)).toBeLessThan(-10)
    expect(ctcLogProb(v, 'SPEC_0001', chars)).toBe(-Infinity)
  })
  it('keeps a clear number sure, and lowers one with an equally likely neighbour', () => {
    const list = ['SPEC-0003', 'SPEC-0008']
    expect(chooseId(line('SPEC-0003', view('SPEC-0003')), generic, list, chars)).toMatchObject({ value: 'SPEC-0003', confidence: 0.99 })
    expect(chooseId(line('SPEC-0003', view('SPEC-0003', { 8: ['8', 0.45] })), generic, list, chars)!.confidence).toBeLessThanOrEqual(0.5)
  })
  it('offers the one listed neighbour of a misread number as unsure, and nothing for a stranger', () => {
    const v = view('SPEC-0003', { 8: ['8', 0.4] })
    expect(chooseId(line('SPEC-0003', v), generic, ['SPEC-0008'], chars)).toEqual({ value: 'SPEC-0008', confidence: 0.5, line: 0 })
    expect(chooseId(line('SPEC-0003', v), generic, ['SPEC-9999'], chars)).toBeNull()
  })
})

describe('text lines', () => {
  it('never hands the line detector more than its limit', () => {
    for (const [w, h] of [[8000, 6000], [3200, 2400], [6000, 700], [1600, 1200]]) {
      const [a, b] = lineSize(w, h)
      expect(a * b).toBeLessThanOrEqual(BIG_LINE_INPUT)
      expect([a % 32, b % 32]).toEqual([0, 0])
    }
    expect(lineSize(640, 320)).toEqual([640, 320])
  })
  it('turns a blob of the map into a box around it', () => {
    const map = new Float32Array(100 * 50)
    for (let y = 20; y < 30; y++) for (let x = 20; x < 80; x++) map[y * 100 + x] = 0.9
    const [box, ...rest] = textBoxes(map, 100, 50, 200, 100)
    expect(rest).toEqual([])
    expect(box[0][0]).toBeLessThan(40)
    expect(box[2][0]).toBeGreaterThan(158)
  })
})

describe('sex on pinned labels', () => {
  const logits = (none: number, m: number, f: number) => new Float32Array([none, m, f].map((p) => Math.log(p)))
  const models = (first: Float32Array, second: Float32Array, calls: string[] = []): RunModel => async (file) => {
    calls.push(file)
    return {
      sex_logits: { data: file === 'slip_sex_v4.onnx' ? second : first, dims: [1, 3] },
      glyph_heatmap_logits: { data: new Float32Array(2048), dims: [1, 2, 32, 32] },
    }
  }
  const [male, female, none] = [logits(0.005, 0.99, 0.005), logits(0.005, 0.005, 0.99), logits(0.99, 0.005, 0.005)]
  it('needs both models', async () => {
    expect((await labelSex(photo(80, 60), true, models(male, male))).sex).toBe('male')
    expect((await labelSex(photo(80, 60), true, models(male, female))).sex).toBeNull()
    expect((await labelSex(photo(80, 60), true, models(male, none))).sex).toBeNull()
  })
  it('does not ask the second model when the first is not sure', async () => {
    const calls: string[] = []
    expect((await labelSex(photo(80, 60), true, models(logits(0.1, 0.85, 0.05), male, calls))).sex).toBeNull()
    expect(calls).not.toContain('slip_sex_v4.onnx')
  })

  /** One label in the photo whose text reads as a male sign, with whatever the sex models say. */
  const pin = (sex: Float32Array, role = [5, 0, 0, 0]): RunModel => async (file, feeds) => {
    if (file === 'museum_layout_det.onnx') {
      return {
        cls_logits: { data: new Float32Array([-9, 9, -9, -9]), dims: [1, 1, 4] },
        pred_boxes: { data: new Float32Array([200, 200, 440, 440]), dims: [1, 1, 4] },
        ctr_logits: { data: new Float32Array([9]), dims: [1, 1, 1] },
        role_logits: { data: new Float32Array(role), dims: [1, 4] },
      }
    }
    if (file === 'label_orient_4way_v3.onnx') return { orient_logits: { data: new Float32Array([9, 0, 0, 0]), dims: [1, 4] } }
    if (file === 'line_det.onnx') {
      const [, , h, w] = (feeds as TensorLike).dims
      const map = new Float32Array(w * h)
      for (let y = h >> 2; y < h >> 1; y++) for (let x = w >> 3; x < w - (w >> 3); x++) map[y * w + x] = 0.95
      return { out: { data: map, dims: [1, 1, h, w] } }
    }
    if (file.startsWith('slip_sex')) return models(sex, sex)(file, feeds)
    return { out: { data: new Float32Array([0, 1, 1, 0]), dims: [1, 2, 2] } }
  }
  const options = { scheme: generic, lexicon: [], chars: ['blank', '♂'] }
  it('never takes the sign the text reader saw', async () => {
    const r = await readPinLabels(photo(640, 640), pin(none), options)
    expect(r.lines.map((l) => l.text)).toEqual(['♂'])
    expect(r.sex).toBeNull()
  })
  it('names the sex both models see, with the label it came from', async () => {
    const r = await readPinLabels(photo(640, 640), pin(male), options)
    expect(r.sex?.value).toBe('male')
    expect(r.sex!.box[0]).toBeCloseTo(0.29, 1)
  })
  it('reads nothing from a whole drawer', async () => {
    expect(await readPinLabels(photo(640, 640), pin(male, [0, 0, 0, 5]), options)).toMatchObject({ lines: [], sex: null })
  })
})
