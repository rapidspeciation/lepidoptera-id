/** Darwin Core CSV and TSV, and a printable mismatch report that needs no other file. */
import { scaleOf, wingAreas } from '../pipeline/morphometrics'
import { firstPath } from './renamePlan'
import type { ExportColumnConfig, MismatchInfo, Sex, SexMismatch, SpecimenRecord, WingPosition } from '../types'

const pct = (p?: number) => (p === undefined ? '' : p.toFixed(4))
const fixed = (v: number | null | undefined, digits: number) => (v === null || v === undefined ? '' : v.toFixed(digits))
const mm2 = (p: WingPosition) => (r: SpecimenRecord) => fixed(wingAreas(r)[p]?.mm2, 2)

/** The name the curator settled on, else the recorded one. Unreviewed AI names are never exported as the identification. */
export const finalName = (r: SpecimenRecord): string => r.review.taxon || r.recorded.scientificName

export const EXPORT_COLUMNS: ExportColumnConfig[] = [
  { key: 'catalogNumber', value: (r) => r.recorded.catalogNumber },
  { key: 'scientificName', value: finalName },
  { key: 'recordedScientificName', value: (r) => r.recorded.scientificName },
  { key: 'sex', value: (r) => r.recorded.sex },
  { key: 'side', value: (r) => r.recorded.side },
  { key: 'locality', value: (r) => r.recorded.locality },
  { key: 'recordedBy', value: (r) => r.recorded.recordedBy },
  { key: 'eventDate', value: (r) => r.recorded.eventDate },
  ...[0, 1, 2].flatMap((i): ExportColumnConfig[] => [
    { key: `aiSpecies${i + 1}`, value: (r) => r.ai?.top[i]?.name },
    { key: `aiProbability${i + 1}`, value: (r) => pct(r.ai?.top[i]?.p) },
  ]),
  { key: 'aiModel', value: (r) => r.ai?.modelVersion },
  { key: 'labelMismatch', value: (r) => (r.mismatch ? r.mismatch.level : r.ai && r.recorded.scientificName ? 'no' : '') },
  { key: 'ocrCatalogNumber', value: (r) => r.ocr?.catalogNumber?.value },
  { key: 'ocrScientificName', value: (r) => r.ocr?.scientificName?.value },
  { key: 'ocrLocality', value: (r) => r.ocr?.locality?.value },
  { key: 'mimicryRing', value: (r) => r.mimicry?.ring ?? r.mimicry?.rings?.join(' | ') },
  { key: 'mimicryStatus', value: (r) => r.mimicry?.status },
  // Square millimetres appear only once the curator has confirmed the scale.
  { key: 'lfwAreaMm2', value: mm2('forewing_left') },
  { key: 'rfwAreaMm2', value: mm2('forewing_right') },
  { key: 'lhwAreaMm2', value: mm2('hindwing_left') },
  { key: 'rhwAreaMm2', value: mm2('hindwing_right') },
  { key: 'pxPerMm', value: (r) => fixed(scaleOf(r).pxPerMm, 4) },
  { key: 'scaleMethod', value: (r) => { const s = scaleOf(r); return s.status === 'unit_unverified' ? `${s.method} (unit_unverified)` : s.method } },
  { key: 'transparencyPct', value: (r) => (r.morphometrics?.transparency.status === 'ok' ? fixed(r.morphometrics.transparency.pct, 2) : '') },
  { key: 'transparencyStatus', value: (r) => { const t = r.morphometrics?.transparency; return t?.status === 'abstain' ? `abstain: ${t.reason}` : t?.status } },
  { key: 'deltaE2000Before', value: (r) => (r.colorCard ? fixed(r.colorCard.deltaE2000Before, 2) : '') },
  { key: 'deltaE2000After', value: (r) => (r.colorCard ? fixed(r.colorCard.deltaE2000After, 2) : '') },
  { key: 'colorCheckerClipped', value: (r) => (r.colorCard ? (r.colorCard.highlightClipped ? 'yes' : 'no') : '') },
  { key: 'photoLatitude', value: (r) => r.exif?.gps?.lat.toFixed(6) },
  { key: 'photoLongitude', value: (r) => r.exif?.gps?.lon.toFixed(6) },
  { key: 'photoDateTime', value: (r) => r.exif?.takenAt },
  { key: 'camera', value: (r) => [r.exif?.make, r.exif?.model].filter(Boolean).join(' ') },
  { key: 'originalFileName', value: firstPath },
  { key: 'newFileName', value: (r) => (r.path && r.path !== firstPath(r) ? r.path : '') },
  { key: 'companionFiles', value: (r) => r.companions.join(' | ') },
  { key: 'photoIssues', value: (r) => [...(r.qc?.issues ?? []), ...(r.problem ? [r.problem] : [])].join(' | ') },
  { key: 'duplicateGroup', value: (r) => r.duplicateGroup },
  { key: 'otherSide', value: (r) => r.dvPartner },
  { key: 'flagged', value: (r) => (r.review.flagged ? 'yes' : 'no') },
  { key: 'reviewStatus', value: (r) => r.review.status },
  { key: 'speciesVerified', value: (r) => (r.review.verified || r.review.status === 'kept_label' || r.review.status === 'manual' ? 'yes' : 'no') },
  { key: 'ocrDate', value: (r) => r.ocr?.date?.value },
  { key: 'ocrCountryCode', value: (r) => r.ocr?.countryCode },
  { key: 'ocrSex', value: (r) => r.ocr?.sex?.value },
  { key: 'ocrText', value: (r) => r.ocr?.lines.map((l) => l.text).join(' | ') },
  { key: 'ocrMismatch', value: (r) => (r.ocrMismatch ? r.ocrMismatch.level : r.ocr?.scientificName && r.ai && !r.recorded.scientificName ? 'no' : '') },
  { key: 'sideEstimate', value: (r) => r.attributes?.side },
  // Never mixed with the recorded sex: the estimate is provisional.
  { key: 'sexEstimate', value: (r) => (r.museumSex?.tier === 'Estimated' ? r.museumSex.sex : '') },
  { key: 'sexEstimateConfidence', value: (r) => (r.museumSex?.tier === 'Estimated' ? pct(r.museumSex.confidence ?? undefined) : '') },
  { key: 'sexEstimateStatus', value: (r) => (r.museumSex?.tier === 'Estimated' ? 'Provisional · Estimated' : r.museumSex ? 'Abstain' : '') },
  { key: 'sexMismatch', value: (r) => (r.sexMismatch ? r.sexMismatch.source : '') },
  { key: 'rotation', value: (r) => r.rotation },
  { key: 'rotationExportOnly', value: (r) => (r.exportOnlyRotation ? 'yes' : 'no') },
  { key: 'photoTakenAtMuseum', value: (r) => r.ocr?.atMuseum },
]

/** Spreadsheets run cells that start like a formula, so text cells of that kind get a leading apostrophe. */
function safe(raw: string): string {
  return /^[=+@\t\r]/.test(raw) || (/^-/.test(raw) && !Number.isFinite(Number(raw))) ? `'${raw}` : raw
}

export function toDelimited(records: readonly SpecimenRecord[], sep: ',' | '\t', columns = EXPORT_COLUMNS): string {
  const cell = (v: unknown) => {
    const s = safe(v === null || v === undefined ? '' : String(v))
    if (sep === '\t') return s.replace(/[\t\r\n]+/g, ' ')
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
  }
  const lines = [columns.map((c) => c.key), ...records.map((r) => columns.map((c) => cell(c.value(r))))]
  return `${lines.map((l) => l.join(sep)).join('\r\n')}\r\n`
}

/** The table for a ZIP, where photos carry new names that the folder does not have. `names` goes by record id. */
export const tableWithNames = (records: readonly SpecimenRecord[], names: ReadonlyMap<string, string>): string =>
  `\uFEFF${toDelimited(records, ',', EXPORT_COLUMNS.map((col) => (col.key === 'newFileName' ? { ...col, value: (r) => names.get(r.id) ?? col.value(r) } : col)))}`

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

export interface AuditStrings {
  lang: string
  title: string
  summary: string
  recorded: string
  predicted: string
  decision: string
  photo: string
  empty: string
  print: string
  status: Record<SpecimenRecord['review']['status'], string>
  onLabel: string
  sex: string
  sexes: Record<Sex, string>
  sexSource: Record<SexMismatch['source'], string>
  /** Label and value of everything measured on a photo. */
  measures?: (r: SpecimenRecord) => [string, string][]
}

export const hasMismatch = (r: SpecimenRecord): boolean => Boolean(r.mismatch || r.ocrMismatch || r.sexMismatch)

/** `thumbs` holds data: addresses, so the saved file opens anywhere. */
export function auditReportHtml(records: readonly SpecimenRecord[], thumbs: ReadonlyMap<string, string>, s: AuditStrings, formatPct: (p: number) => string): string {
  const species = (m: MismatchInfo | null, from: string) => (m ? `<div><dt>${esc(from)}</dt><dd><i>${esc(m.recorded)}</i></dd></div>
<div class="ai"><dt>${esc(s.predicted)}</dt><dd><i>${esc(m.predicted)}</i> <b>${esc(formatPct(m.p))}</b></dd></div>
` : '')
  const sex = (m: SexMismatch | null) => (m ? `<div class="ai"><dt>${esc(s.sex)}</dt><dd>${esc(s.recorded)}: ${esc(s.sexes[m.recorded])}. ${esc(s.sexSource[m.source])}: <b>${esc(s.sexes[m.predicted])}</b></dd></div>
` : '')
  const rows = records.filter(hasMismatch).map((r) => `<article>
${thumbs.has(r.id) ? `<img src="${esc(thumbs.get(r.id))}" alt="${esc(r.fileName)}">` : '<div class="none"></div>'}
<div><h2>${esc(r.recorded.catalogNumber || r.fileName)}</h2>${r.recorded.catalogNumber ? `<p class="file">${esc(r.fileName)}</p>` : ''}
<dl>${species(r.mismatch, s.recorded)}${species(r.ocrMismatch, s.onLabel)}${sex(r.sexMismatch)}${(s.measures?.(r) ?? []).map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>
`).join('')}<div><dt>${esc(s.decision)}</dt><dd>${esc(s.status[r.review.status])}${r.review.taxon ? `: <i>${esc(r.review.taxon)}</i>` : ''}</dd></div></dl></div>
</article>`)
  return `<!doctype html>
<html lang="${esc(s.lang)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(s.title)}</title><style>
body{font:15px/1.4 system-ui,sans-serif;color:#1c1b1a;background:#faf8f3;margin:0 auto;max-width:900px;padding:24px}
header{display:flex;flex-wrap:wrap;gap:4px 16px;align-items:baseline;border-bottom:2px solid #0c4aa3;padding-bottom:8px;margin-bottom:16px}
h1{font-size:24px;margin:0}header p{margin:0;flex:1}h2{font-size:16px;margin:0}
button{font:inherit;padding:8px 14px;border:1px solid #0c4aa3;border-radius:6px;background:#fff;color:#0c4aa3;cursor:pointer}
article{display:grid;grid-template-columns:240px 1fr;gap:16px;background:#fff;border:1px solid #827d73;border-left:4px solid #88091d;border-radius:8px;padding:12px;margin-bottom:12px;break-inside:avoid}
img,.none{width:240px;height:170px;object-fit:contain;background:#efece4;border-radius:6px}.file{margin:0;color:#625e57;font-size:13px}
dl{margin:8px 0 0;border:1px solid #827d73;border-radius:6px;background:#efece4;padding:4px 10px}
dl div{display:flex;gap:12px;padding:5px 0;border-bottom:1px solid #827d73}dl div:last-child{border:0}dt{flex:0 0 150px;color:#45423d;font-size:13px}dd{margin:0}.ai dd{color:#88091d}
@media(max-width:600px){article{grid-template-columns:1fr}}
@media print{@page{margin:14mm}body{background:#fff;padding:0;max-width:none}button{display:none}article,dl{background:#fff;border-color:#999}img,.none{background:#fff;width:200px;height:140px}article{grid-template-columns:200px 1fr;border-left:3px solid #88091d}}
</style></head><body><header><h1>${esc(s.title)}</h1><p>${esc(s.summary)}</p><button onclick="print()">${esc(s.print)}</button></header>
${rows.join('\n') || `<p>${esc(s.empty)}</p>`}
</body></html>
`
}

export function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 30_000)
}
