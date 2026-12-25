/** Reads a museum table (CSV, TSV or JSON) or a file name, and matches table rows to the photos of a session. */
import type { RecordedMeta, Sex, Side, SpecimenRecord } from '../types'
import { emptyRecorded } from '../types'

export function parseDelimited(text: string): string[][] {
  const src = text.replace(/^\uFEFF/, '')
  const head = src.slice(0, src.search(/\r|\n|$/))
  const count = (d: string) => head.split(d).length
  const sep = ['\t', ';', ','].reduce((best, d) => (count(d) > count(best) ? d : best), ',')
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  for (let i = 0; i < src.length; i++) {
    const c = src[i]
    if (quoted) {
      if (c !== '"') cell += c
      else if (src[i + 1] === '"') { cell += '"'; i++ } else quoted = false
    } else if (c === '"' && !cell) quoted = true
    else if (c === sep) { row.push(cell); cell = '' }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++
      rows.push([...row, cell]); row = []; cell = ''
    } else cell += c
  }
  if (cell || row.length) rows.push([...row, cell])
  return rows.map((r) => r.map((x) => x.trim())).filter((r) => r.some(Boolean))
}

type Field = Exclude<keyof RecordedMeta, 'source'> | 'filename' | 'genus' | 'epithet' | 'infraspecific'

/** Column names seen in Darwin Core exports, museum spreadsheets and Spanish templates, without case or punctuation. */
const ALIASES: Record<Field, string[]> = {
  filename: ['filename', 'file', 'image', 'imagename', 'photo', 'photoname', 'archivo', 'nombrearchivo', 'foto', 'imagen'],
  catalogNumber: ['catalognumber', 'specimenid', 'specimen', 'id', 'voucher', 'barcode', 'code', 'codigo', 'numerocatalogo', 'numerodecatalogo'],
  scientificName: ['scientificname', 'taxon', 'taxonname', 'species', 'name', 'nombrecientifico', 'especie'],
  genus: ['genus', 'genero'],
  epithet: ['specificepithet', 'epithet', 'epitetoespecifico'],
  infraspecific: ['infraspecificepithet', 'subspecies', 'subespecie'],
  sex: ['sex', 'sexo'],
  side: ['side', 'view', 'aspect', 'surface', 'lado', 'vista'],
  locality: ['locality', 'location', 'site', 'verbatimlocality', 'localidad', 'sitio'],
  recordedBy: ['recordedby', 'collector', 'collectedby', 'recolector', 'colector'],
  eventDate: ['eventdate', 'date', 'collectiondate', 'datecollected', 'fecha', 'fechacolecta'],
}
const keyOf = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z]/g, '')

export function mapHeaders(headers: string[]): Partial<Record<Field, number>> {
  const keys = headers.map(keyOf)
  const out: Partial<Record<Field, number>> = {}
  for (const field of Object.keys(ALIASES) as Field[]) {
    const at = ALIASES[field].map((a) => keys.indexOf(a)).find((i) => i >= 0)
    if (at !== undefined) out[field] = at
  }
  return out
}

export function parseSex(raw: string): Sex | null {
  const s = raw.trim().toLowerCase()
  if (/^(m|male|males|macho|♂)$/.test(s)) return 'male'
  return /^(f|female|females|hembra|♀)$/.test(s) ? 'female' : null
}
export function parseSide(raw: string): Side | null {
  const s = raw.trim().toLowerCase()
  if (/^(d|dorsal|dorsum|up|upper|upperside)$/.test(s)) return 'dorsal'
  return /^(v|ventral|venter|under|underside)$/.test(s) ? 'ventral' : null
}

export interface TableRow { filename: string; meta: RecordedMeta }

function toRow(get: (f: Field) => string): TableRow {
  let name = get('scientificName')
  if (!name.includes(' ') && get('genus')) name = [get('genus'), get('epithet') || name].filter(Boolean).join(' ')
  const sub = get('infraspecific')
  if (sub && /^[a-z-]+$/.test(sub) && name.split(' ').length === 2) name += ` ${sub}`
  return {
    filename: get('filename'),
    meta: {
      catalogNumber: get('catalogNumber'), scientificName: name, sex: parseSex(get('sex')), side: parseSide(get('side')),
      locality: get('locality'), recordedBy: get('recordedBy'), eventDate: get('eventDate'), source: 'table',
    },
  }
}

export function parseMetadataTable(text: string): { rows: TableRow[]; fields: Field[] } {
  let table: string[][]
  if (/^\s*[[{]/.test(text)) {
    const doc = JSON.parse(text) as unknown
    const list = (Array.isArray(doc) ? doc : Object.values(doc as object).find(Array.isArray) ?? []) as Record<string, unknown>[]
    const headers = [...new Set(list.flatMap((o) => Object.keys(o ?? {})))]
    table = [headers, ...list.map((o) => headers.map((h) => (o[h] == null ? '' : String(o[h]).trim())))]
  } else table = parseDelimited(text)
  const [headers = [], ...body] = table
  const map = mapHeaders(headers)
  if (map.filename === undefined && map.catalogNumber === undefined) return { rows: [], fields: [] }
  return {
    rows: body.map((r) => toRow((f) => (map[f] === undefined ? '' : r[map[f]!] ?? ''))),
    fields: Object.keys(map) as Field[],
  }
}

const stem = (name: string) => name.replace(/^.*[\\/]/, '').replace(/\.[a-z0-9]{2,4}$/i, '').toLowerCase()
const idKey = (s: string) => s.toLowerCase().replace(/[\s_-]+/g, '')

/** Row for each photo: by file name first, then by catalog number when the row has no file name. */
export function matchRows(rows: readonly TableRow[], records: readonly Pick<SpecimenRecord, 'id' | 'fileName' | 'recorded'>[]) {
  const byName = new Map(rows.filter((r) => r.filename).map((r) => [stem(r.filename), r]))
  const byId = new Map(rows.filter((r) => !r.filename && r.meta.catalogNumber).map((r) => [idKey(r.meta.catalogNumber), r]))
  const used = new Set<TableRow>()
  const matched = new Map<string, RecordedMeta>()
  for (const rec of records) {
    const own = parseFileName(rec.fileName)
    const row = byName.get(stem(rec.fileName)) ?? byId.get(idKey(own.catalogNumber || rec.recorded.catalogNumber))
    if (!row) continue
    used.add(row)
    // One row can cover both sides of a specimen, so the side in the file name stays. So does a name the table leaves out.
    matched.set(rec.id, { ...row.meta, scientificName: row.meta.scientificName || rec.recorded.scientificName, side: row.meta.side ?? own.side, sex: row.meta.sex ?? own.sex, catalogNumber: row.meta.catalogNumber || own.catalogNumber })
  }
  return { matched, unmatchedRows: rows.length - used.size }
}

/** Reads names like `SPEC-0001_Heliconius_erato_D_male.jpg`. `genera` (lower case) keeps ordinary words out. */
export function parseFileName(fileName: string, genera?: ReadonlySet<string>): RecordedMeta {
  const base = fileName.replace(/^.*[\\/]/, '').replace(/\.[a-z0-9]{2,4}$/i, '')
  const out = emptyRecorded()
  const id = /(?:^|[_\s.])([A-Za-z]{2,10}[-_ ]?\d{3,}[A-Za-z]?)(?=$|[_\s.-])/.exec(base)
  // Camera counters are not catalog numbers.
  if (id && !/^(IMG|DSC|DSCN|DSCF|PXL|MVI|DCIM|GOPR|IMGP|CRW|HEIC)/i.test(id[1])) out.catalogNumber = id[1]
  const words = base.replace(id && out.catalogNumber ? id[1] : '\0', ' ').split(/[\s_.()-]+/).filter(Boolean)
  for (let i = 0; i + 1 < words.length; i++) {
    if (!/^[A-Z][a-z]{2,}$/.test(words[i]) || !/^[a-z]{3,}$/.test(words[i + 1])) continue
    if (genera ? !genera.has(words[i].toLowerCase()) : parseSide(words[i]) || parseSex(words[i])) continue
    if (parseSide(words[i + 1]) || parseSex(words[i + 1])) continue
    const third = words[i + 2]
    const sub = third && /^[a-z]{4,}$/.test(third) && !parseSide(third) && !parseSex(third) ? ` ${third}` : ''
    out.scientificName = `${words[i]} ${words[i + 1]}${sub}`
    break
  }
  for (const w of words) {
    out.side ??= parseSide(w)
    out.sex ??= parseSex(w)
  }
  if (out.catalogNumber || out.scientificName || out.side || out.sex) out.source = 'filename'
  return out
}
