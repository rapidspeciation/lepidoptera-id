/** Rename planning: new names from a template, and a safe order of moves. No file is touched here. */
import type { OcrField, Sex, Side, SpecimenRecord } from '../types'
import { UNSURE } from '../pipeline/idSchemes'

export type SpeciesSource = 'reviewed' | 'ocr' | 'ai'

export interface NameParts {
  specimen_id: string
  side: Side | ''
  species: string
  genus: string
  sex: Sex | ''
  locality: string
  date: string
  original: string
}
export const TEMPLATE_FIELDS = ['specimen_id', 'side', 'species', 'genus', 'sex', 'locality', 'date', 'original'] as const
export const DEFAULT_TEMPLATE = '{specimen_id}_{side}_{species}_{sex}'

/** The number of a specimen, from the table or file name, else from a label that could be read well. All its photos share it. */
export const specimenKey = (r: Pick<SpecimenRecord, 'recorded' | 'ocr'>): string => r.recorded.catalogNumber || sure(r.ocr?.catalogNumber)

/** Text the label reader itself was unsure about never ends up in a file name. */
const sure = <T extends OcrField>(f: T | null | undefined): T['value'] | '' => (f && f.confidence > UNSURE ? f.value : '')

/**
 * What a record offers to a template. The species comes only from the chosen source. Everything else comes from the
 * table or file name, and from the label where those say nothing. The sex estimate is provisional and is never used.
 */
export function partsOf(r: SpecimenRecord, source: SpeciesSource): NameParts {
  const { recorded, ocr, attributes } = r
  const species = source === 'ocr' ? sure(ocr?.scientificName)
    : source === 'ai' ? r.ai?.species ?? r.ai?.genus ?? ''
    : r.review.taxon || recorded.scientificName
  const seen = attributes?.side === 'dorsal' || attributes?.side === 'ventral' ? attributes.side : ''
  return {
    specimen_id: specimenKey(r),
    side: recorded.side ?? seen,
    species,
    genus: species.trim().split(/\s+/)[0],
    sex: recorded.sex ?? sure(ocr?.sex),
    locality: recorded.locality || sure(ocr?.locality),
    date: recorded.eventDate || sure(ocr?.date),
    original: splitPath(currentPath(r)).stem,
  }
}

const MAX_STEM = 120
const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)$/i

/** Safe on Windows, macOS and Linux. */
export function safeName(raw: string): string {
  // eslint-disable-next-line no-control-regex
  let s = raw.normalize('NFC').replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, '-').replace(/\s+/g, '-')
  s = s.replace(/([-_])[-_]*(?=[-_])/g, '').replace(/^[-_. ]+|[-_. ]+$/g, '')
  s = [...s].slice(0, MAX_STEM).join('').replace(/[-_. ]+$/, '')
  return RESERVED.test(s) ? `${s}_` : s
}

/** Empty when no field of the template has a value. Unknown fields count as empty. */
export function renderTemplate(template: string, parts: NameParts): string {
  let filled = false
  const out = template.replace(/\{(\w+)\}/g, (_, key: string) => {
    const v = safeName(String(parts[key as keyof NameParts] ?? ''))
    if (v) filled = true
    return v
  })
  return filled ? safeName(out) : ''
}

export const splitPath = (path: string) => {
  const cut = path.lastIndexOf('/') + 1
  const name = path.slice(cut)
  const dot = name.lastIndexOf('.')
  return { dir: path.slice(0, cut), name, stem: dot > 0 ? name.slice(0, dot) : name, ext: dot > 0 ? name.slice(dot) : '' }
}

/** Where a file of this record is now. Records keep the path they were first opened with as their id. */
export const currentPath = (r: Pick<SpecimenRecord, 'id' | 'path'>): string => r.path ?? r.id

/** A name that an earlier photo of the session had first gets a number behind it, so that every record keeps its own id. */
export function uniqueId(path: string, taken: (id: string) => boolean): string {
  let id = path
  for (let n = 2; taken(id); n++) id = `${path}#${n}`
  return id
}
/** The path a photo was opened with, without that number. */
export const firstPath = (r: Pick<SpecimenRecord, 'id'>): string => r.id.replace(/#\d+$/, '')

export interface RenameRow {
  recordId: string
  from: string
  /** Same as `from` when the template gives no name. */
  to: string
  companions: { from: string; to: string }[]
}

/** With `number`, photos that would get the same name become name, name_2, name_3. */
export function buildRenameRows(
  records: readonly SpecimenRecord[],
  template: string,
  partsOf: (r: SpecimenRecord) => NameParts,
  number = true,
): RenameRow[] {
  const used = new Map<string, number>()
  return records.map((r) => {
    const from = currentPath(r)
    const p = splitPath(from)
    let stem = renderTemplate(template, partsOf(r))
    if (stem && number) {
      const base = stem
      for (;;) {
        const k = fold(`${p.dir}${stem}`)
        if (!used.has(k)) { used.set(k, 1); break }
        const n = used.get(fold(`${p.dir}${base}`))! + 1
        used.set(fold(`${p.dir}${base}`), n)
        stem = `${base}_${n}`
      }
    }
    return {
      recordId: r.id,
      from,
      to: stem ? `${p.dir}${stem}${p.ext}` : from,
      companions: r.companions.map((c) => ({ from: c, to: stem ? `${splitPath(c).dir}${stem}${splitPath(c).ext}` : c })),
    }
  })
}

export interface RenameOp {
  recordId: string
  role: 'photo' | 'companion'
  src: string
  dst: string
}
export interface PlannedOp extends RenameOp {
  /** Set when another file of the batch needs this name first (swaps, cycles, chains and changes of case only). */
  tmp: string | null
}
export type RefusalReason = 'missing' | 'taken' | 'duplicate'
export interface RenamePlan {
  ops: PlannedOp[]
  refused: { op: RenameOp; reason: RefusalReason }[]
}

/** Windows and macOS folders treat names that differ only in case as the same. */
export const fold = (path: string): string => path.normalize('NFC').toLowerCase()

export const opsOf = (rows: readonly RenameRow[]): RenameOp[] => rows.flatMap((r) => [
  { recordId: r.recordId, role: 'photo' as const, src: r.from, dst: r.to },
  ...r.companions.map((c) => ({ recordId: r.recordId, role: 'companion' as const, src: c.from, dst: c.to })),
])

export function planRenames(ops: readonly RenameOp[], existingPaths: Iterable<string>, batchId: string): RenamePlan {
  const existing = new Set([...existingPaths].map(fold))
  let live = ops.filter((o) => o.src !== o.dst)
  const refused: RenamePlan['refused'] = []
  const targets = new Map<string, number>()
  for (const o of live) targets.set(fold(o.dst), (targets.get(fold(o.dst)) ?? 0) + 1)
  // A file that stays keeps its name taken, and a RAW never leaves without its JPEG. Both can block more files, so repeat.
  for (;;) {
    const leaving = new Set(live.map((o) => fold(o.src)))
    const lost = new Set(refused.map((r) => r.op.recordId))
    const bad = live.flatMap((op): RenamePlan['refused'] => {
      if (!existing.has(fold(op.src))) return [{ op, reason: 'missing' }]
      if (targets.get(fold(op.dst))! > 1) return [{ op, reason: 'duplicate' }]
      if (existing.has(fold(op.dst)) && !leaving.has(fold(op.dst))) return [{ op, reason: 'taken' }]
      if (lost.has(op.recordId)) return [{ op, reason: refused.find((r) => r.op.recordId === op.recordId)!.reason }]
      return []
    })
    if (!bad.length) break
    refused.push(...bad)
    const out = new Set(bad.map((b) => b.op))
    live = live.filter((o) => !out.has(o))
  }
  const wanted = new Set(live.map((o) => fold(o.dst)))
  return { refused, ops: live.map((o, i) => ({ ...o, tmp: wanted.has(fold(o.src)) ? `${o.src}.curate-tmp-${batchId}-${i}` : null })) }
}
