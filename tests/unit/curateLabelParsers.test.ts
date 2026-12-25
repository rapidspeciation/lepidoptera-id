import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { auditReportHtml, EXPORT_COLUMNS, toDelimited, type AuditStrings } from '../../src/curate/io/exports'
import { createPlaceFinder, createTaxonFinder, joinRows, localityScore, museumAt, parseDate, parseSex, structureLabel } from '../../src/curate/pipeline/labelParsers'
import type { LabelLine, LabelReading } from '../../src/curate/pipeline/labelOcr'
import { md5 } from '../../src/curate/pipeline/md5'
import { newRecord } from '../../src/curate/types'

const json = (p: string) => JSON.parse(readFileSync(p, 'utf8'))
const place = createPlaceFinder(json('public/curate/gazetteer.json'))
const vocab = json('public/data/taxon_vocab.json') as { leaves: string[] }
const map = json('public/data/taxon_name_map.json') as { species: Record<string, string>; leaves: Record<string, string> }
const taxon = createTaxonFinder({ leaves: vocab.leaves, synonyms: { ...map.species, ...map.leaves } })
const date = (...lines: string[]) => parseDate(lines, 2026)?.iso ?? null
const sex = (...lines: string[]) => parseSex(lines)?.sex ?? null

describe('md5', () => {
  // From Python's hashlib.
  it.each([
    ['', 'd41d8cd98f00b204e9800998ecf8427e'], ['w:napo', '958e4b5a91e3123ccbc3fa53d4ea5f16'], ['c3:^ec', '3abb9d59397cf43e7033cab8685bb013'],
    ['x'.repeat(70), '7d56c0f83fd1e320d60ea2f13dfdeedd'], ['ñandú', '97e5094e8302a2129151f075165779e2'],
  ])('%s', (text, hex) => expect(md5(text)).toBe(hex))
})

describe('dates on labels', () => {
  it.each([
    ['12.XI.1999', '1999-11-12'], ['12.X1.1999', '1999-11-12'], ['4.V111.1949', '1949-08-04'], ['26.XI.930', '1930-11-26'], ['3. März 1912', '1912-03-03'],
    ['12 ene 2023', '2023-01-12'], ['May 14, 1962', '1962-05-14'], ['14/2/1984', '1984-02-14'], ['2/14/1984', '1984-02-14'], ['2019-03-07', '2019-03-07'],
    ['X. 1915', '1915-10'], ['Tena 1987', '1987'],
  ])('%s', (text, iso) => expect(date(text)).toBe(iso))
  it('leaves out heights, authors and impossible days', () => {
    expect(date('1900 m')).toBeNull()
    expect(date('(Hewitson, 1855)')).toBeNull()
    expect(date('31/2/1999')).toBeNull()
  })
  it('takes the collection date before the determination date', () => {
    expect(date('det. H. Smith 3.V.2001', '12.XI.1999')).toBe('1999-11-12')
  })
})

describe('sex in the text of an envelope', () => {
  it('takes signs and whole words only', () => {
    expect([sex('♂'), sex('Hembra'), sex('sex: male')]).toEqual(['male', 'female', 'male'])
    expect([sex('M. Bates'), sex('1200 m'), sex('ex ♀'), sex('♂♀'), sex('♂', '♀'), sex('Allotype ♀'), sex('♂4')]).toEqual(Array(7).fill(null))
  })
})

describe('places', () => {
  // Same answers as the Python resolver on the same table.
  it.each([
    ['Ecuador. Napo. Tena, 500 m', 'Tena', 'EC'], ['Rio Grande, Texas', 'Rio Grande, Texas', 'US'], ['Las Mesitas New Mex.', 'Las Mesitas, New Mexico', 'US'],
    ['Mex.', 'Mexico', 'MX'], ['San José, Costa Rica', 'San Jose, Costa Rica', 'CR'], ['Nat. Hist. Museum London, Bolivia', 'Bolivia', 'BO'],
  ])('%s', (text, name, iso) => expect(place(text)).toMatchObject({ name, countryIso: iso }))
  it('gives no answer for a name that several places share', () => expect(place('Rio Grande')).toBeNull())
  it('scores lines like the Python locality model', () => {
    const w = Array.from({ length: 1040 }, (_, i) => (((i * 37) % 101) - 50) / 25)
    const score = (t: string, i: number, f = {}) => localityScore(t, i, 5, { taxon: false, date: false, sex: false, place: Boolean(place(t)), ...f }, w)
    expect(score('Ecuador. Napo. Tena, 500 m', 0)).toBeCloseTo(0.35975, 4)
    expect(score('Río Yarapa, Perú', 1)).toBeCloseTo(0.10565, 4)
    expect(score('leg. H. Smith', 2)).toBeCloseTo(0.37958, 4)
    expect(score('12.XI.1999', 3, { date: true })).toBeCloseTo(0.03123, 4)
    expect(score('Mechanitis polymnia', 4, { taxon: true })).toBeCloseTo(0.81447, 4)
  })
  it('knows when a photo was taken at a museum', () => {
    const table = json('public/curate/museum_hq.json')
    expect(museumAt({ lat: 51.497, lon: -0.177 }, table)).toMatch(/London/)
    expect(museumAt({ lat: -5, lon: -100 }, table)).toBeNull()
  })
})

describe('species names', () => {
  it('reads names with one wrong letter, an author or an old name', () => {
    expect(taxon('Mechanitis polymnia')).toBe('Mechanitis polymnia')
    expect(taxon('Mechanitis polymnla')).toBe('Mechanitis polymnia')
    expect(taxon('Mechanitis polymnia Linnaeus')).toBe('Mechanitis polymnia')
    expect(taxon('Agraulis vanillae')).toBe('Dione vanillae')
  })
  it('makes nothing up', () => {
    for (const t of ['Mechanitis', 'Mechanitis sp.', 'Mechanitis cf. polymnia', 'Quito Ecuador', 'leg. H. Smith']) expect(taxon(t)).toBeNull()
  })
})

const line = (text: string, x: number, y: number, w = 0.2, h = 0.05): LabelLine => ({ text, confidence: 0.9, box: [x, y, x + w, y + h] })
const reading = (o: Partial<LabelReading>): LabelReading => ({ pack: 'envelope', lines: [], id: null, turn: { turn: 0, sure: true }, sex: null, ...o })

describe('a whole label', () => {
  const lines = [line('polymnia', 0.32, 0.1), line('Mechanitis', 0.1, 0.1), line('Ecuador. Napo. Tena', 0.1, 0.2, 0.4), line('12.X1.1999', 0.1, 0.3), line('♀', 0.1, 0.4, 0.03)]
  it('joins the pieces of a row, also on a photo that lies on its side', () => {
    expect(joinRows(lines, 0, 1)[0].text).toBe('Mechanitis polymnia')
    // Text that runs down the photo: a turn of 270 sets it upright.
    const down = [line('Mechanitis', 0.8, 0.1, 0.05, 0.2), line('polymnia', 0.8, 0.32, 0.05, 0.2)]
    expect(joinRows(down, 270, 1).map((r) => r.text)).toEqual(['Mechanitis polymnia'])
    expect(joinRows([line('A side', 0.1, 0.1), line('B side', 0.6, 0.1)], 0, 1)).toHaveLength(2)
  })
  it('fills every field of an envelope', () => {
    const o = structureLabel(reading({ lines, id: { value: 'SPEC-0001', confidence: 0.8, line: 2 } }), { taxon, place, tagger: null }, 1, 2026)
    expect(o.scientificName?.value).toBe('Mechanitis polymnia')
    expect(o.scientificName?.box?.[0]).toBeCloseTo(0.1)
    expect(o.scientificName?.box?.[2]).toBeCloseTo(0.52)
    expect(o).toMatchObject({ date: { value: '1999-11-12' }, locality: { value: 'Ecuador. Napo. Tena' }, countryCode: 'EC', sex: { value: 'female' }, turn: 0, turnSure: true })
    expect(o.catalogNumber?.box).toEqual(lines[2].box)
  })
  it('takes the sex of a pin label from the sex models and never from the text', () => {
    const tables = { taxon, place, tagger: null }
    expect(structureLabel(reading({ pack: 'pinlabel', lines }), tables, 1).sex).toBeNull()
    const call = { value: 'male' as const, confidence: 0.97, box: [0, 0, 1, 1] as [number, number, number, number] }
    expect(structureLabel(reading({ pack: 'pinlabel', lines, sex: call }), tables, 1).sex).toEqual(call)
  })
  it('works without any table', () => {
    const o = structureLabel(reading({ lines }), { taxon: null, place: null, tagger: null }, 1)
    expect(o).toMatchObject({ scientificName: null, locality: null, countryCode: null, date: { value: '1999-11-12' } })
  })
})

describe('Phase 2 columns and report', () => {
  const r = { ...newRecord({ file: new File(['x'], 'a.jpg'), relativePath: 'in/a.jpg' }, 'image'), path: 'in/SPEC-0001.jpg', rotation: 90 as const, exportOnlyRotation: true }
  r.ocr = structureLabel(reading({ lines: [line('Mechanitis polymnia', 0.1, 0.1), line('♀', 0.1, 0.4, 0.03)] }), { taxon, place, tagger: null }, 1)
  r.museumSex = { tier: 'Estimated', sex: 'male', confidence: 0.93, reason: null }
  r.sexMismatch = { recorded: 'female', predicted: 'male', source: 'ai' }
  r.ocrMismatch = { level: 'species', recorded: 'Mechanitis polymnia', predicted: 'Mechanitis lysimnia', p: 0.9 }
  it('fills them', () => {
    const [head, row] = toDelimited([r], '\t').split('\r\n').map((l) => l.split('\t'))
    const at = (k: string) => row[head.indexOf(k)]
    expect(head).toHaveLength(EXPORT_COLUMNS.length)
    expect([at('newFileName'), at('ocrScientificName'), at('ocrSex'), at('sex'), at('sexEstimate'), at('sexEstimateStatus'), at('rotation'), at('rotationExportOnly'), at('ocrMismatch')])
      .toEqual(['in/SPEC-0001.jpg', 'Mechanitis polymnia', 'female', '', 'male', 'Provisional · Estimated', '90', 'yes', 'species'])
  })
  it('lists label and sex mismatches in the report', () => {
    const s = { lang: 'en', status: {}, onLabel: 'On the label', sex: 'Sex', recorded: 'Recorded', predicted: 'AI', sexes: { male: 'Male', female: 'Female' }, sexSource: { ai: 'Estimated', ocr: 'Label' } } as unknown as AuditStrings
    const html = auditReportHtml([r], new Map(), s, String)
    expect(html).toContain('Mechanitis lysimnia')
    expect(html).toContain('Recorded: Female. Estimated: <b>Male</b>')
  })
})
