/**
 * Turns the text lines of a label into fields: species, date, locality and, for envelopes only, sex.
 * TypeScript port of the reference label parsers (dates and sex, line roles, places, taxon names). Every rule prefers
 * no answer to a guess. The sex of a pin label never comes from here, see `structureLabel`.
 */
import { canonical, foldDiacritics } from '../../lib/taxonomy/taxonNames'
import type { NormBox } from '../../lib/inference/types'
import type { OcrField, OcrResult, Sex } from '../types'
import { turnBox } from './image'
import type { LabelLine, LabelReading } from './labelOcr'
import { md5 } from './md5'

/** Without accents, in small letters, one space between words. Signs such as ♂ stay. */
const fold = (s: string) => foldDiacritics(s).replace(/\s+/g, ' ')
/** Letters and digits only. */
const foldWords = (s: string) => fold(s).replace(/[^a-z0-9]+/g, ' ').trim()

// ---- lines ----
/** One printed row can arrive in pieces ("Mechanitis" and "polymnia"). They are joined before anything is read. */
export function joinRows(lines: readonly LabelLine[], turn: number, aspect: number): LabelLine[] {
  const sideways = turn % 180 !== 0
  // Widths in units of the height, so gaps and heights compare.
  const k = sideways ? 1 / aspect : aspect
  const rows: { parts: LabelLine[]; up: NormBox[] }[] = []
  for (const line of lines) {
    const box = turnBox(line.box, turn)
    const row = rows.find((r) => r.up.some((b) => {
      const [h, g] = [b[3] - b[1], box[3] - box[1]]
      const shared = Math.min(b[3], box[3]) - Math.max(b[1], box[1])
      const gap = Math.max(box[0] - b[2], b[0] - box[2]) * k
      return shared >= 0.5 * Math.min(h, g) && Math.max(h, g) <= 2 * Math.min(h, g) && gap > -0.5 * h && gap <= 1.5 * Math.max(h, g)
    }))
    if (row) { row.parts.push(line); row.up.push(box) } else rows.push({ parts: [line], up: [box] })
  }
  return rows.map(({ parts, up }) => {
    const order = parts.map((_, i) => i).sort((a, b) => up[a][0] - up[b][0])
    return { text: order.map((i) => parts[i].text.trim()).join(' '), confidence: Math.min(...parts.map((p) => p.confidence)), box: around(parts.map((p) => p.box)) }
  })
}
const around = (boxes: readonly NormBox[]): NormBox => [
  Math.min(...boxes.map((b) => b[0])), Math.min(...boxes.map((b) => b[1])), Math.max(...boxes.map((b) => b[2])), Math.max(...boxes.map((b) => b[3])),
]

// ---- dates ----
const ROMAN = ['i', 'ii', 'iii', 'iv', 'v', 'vi', 'vii', 'viii', 'ix', 'x', 'xi', 'xii']
/** English, Spanish, French, German, Portuguese, Italian. */
const MONTH_NAMES = new Map([
  'jan january ene enero janv janvier januar janner janeiro gen gennaio',
  'feb february febrero fev fevr fevrier februar fevereiro febbraio',
  'mar march marzo mars marz maerz mrz marco',
  'apr april abr abril avr avril aprile',
  'may mayo mai maio mag maggio',
  'jun june junio juin juni junho giu giugno',
  'jul july julio juil juill juillet juli julho lug luglio',
  'aug august ago agosto aout ag',
  'sep sept september septiembre setiembre septembre set setembro settembre',
  'oct october octubre octobre okt oktober out outubro ott ottobre',
  'nov november noviembre novembre novembro',
  'dec december dic diciembre decembre dez dezember dezembro dicembre',
].flatMap((names, i) => names.split(' ').map((n) => [n, i + 1] as const)))
const longest = (a: string, b: string) => b.length - a.length
const NAME = [...MONTH_NAMES.keys()].sort(longest).join('|')
const ROM = [...ROMAN].sort(longest).join('|')
const YEAR = '(\\d{4}|\\d{3}|\\d{2})(?!\\d)'
const YEAR_LONG = '(\\d{4}|\\d{3})(?!\\d)'

const ISO_DAY = /(?<!\d)(\d{4})-(\d{1,2})-(\d{1,2})(?!\d)/
const NUMERIC = new RegExp(`(?<!\\d)(\\d{1,2})\\s*[/.\\-]\\s*(\\d{1,2})\\s*[/.\\-]\\s*${YEAR}`)
type Parts = { y: string; m: number; d: number | null }
/** In order of trust. The first pattern that gives a possible date wins. */
const DATE_FORMS: [RegExp, (m: RegExpMatchArray) => Parts | null][] = [
  [ISO_DAY, (m) => ({ y: m[1], m: +m[2], d: +m[3] })],
  [new RegExp(`(?<!\\d)(\\d{1,2})\\s*[./\\- ]\\s*(${ROM})\\.?\\s*[./\\- ]\\s*${YEAR}`), (m) => ({ y: m[3], m: ROMAN.indexOf(m[2]) + 1, d: +m[1] })],
  [new RegExp(`(?<!\\d)(\\d{1,2})\\.?\\s*[./\\- ]?\\s*(${NAME})\\.?\\s*[,./\\- ]+\\s*${YEAR}`), (m) => ({ y: m[3], m: MONTH_NAMES.get(m[2])!, d: +m[1] })],
  [new RegExp(`(?<![a-z])(${NAME})\\.?\\s+(\\d{1,2})\\s*,\\s*${YEAR}`), (m) => ({ y: m[3], m: MONTH_NAMES.get(m[1])!, d: +m[2] })],
  // Day first, unless only the second number can be the day.
  [NUMERIC, (m) => (+m[2] <= 12 ? { y: m[3], m: +m[2], d: +m[1] } : +m[1] <= 12 ? { y: m[3], m: +m[1], d: +m[2] } : null)],
  [/(?<!\d)(\d{4})-(\d{2})(?!\d)/, (m) => ({ y: m[1], m: +m[2], d: null })],
  [new RegExp(`(?<![a-z0-9])(${ROM})\\.?\\s*[./\\- ]\\s*${YEAR_LONG}`), (m) => ({ y: m[2], m: ROMAN.indexOf(m[1]) + 1, d: null })],
  [new RegExp(`(?<![a-z])(${NAME})\\.?\\s*[./\\- ]+\\s*${YEAR_LONG}`), (m) => ({ y: m[2], m: MONTH_NAMES.get(m[1])!, d: null })],
]
const COLLECTOR_START = /^\s*(?:leg\.?|coll\.?|colln\.?|captured\s+by)\b/
const AUTHOR_YEAR = /\([a-z.\- ]{2,35},?\s*\[?(?:1[789]\d{2}|20[0-2]\d)\]?\)|\b(?:linnaeus|cramer|fabricius|hewitson|hubner|staudinger|standinger|prunner|ribbe|neukirchen|bates|godman|salvin|felder|druce|butler|weym|haensch)\b[., ]+\s*\[?(?:1[789]\d{2}|20[0-2]\d)\]?/
const STAMP = /\b(?:b\.?\s*m\.?|bmnh|nhmuk|mgcl|flmnh|accession|photographed|allie\s+stone|database|usnment|rmnh|ethz|ethh|mcz|fmnh|sdnhm|sonhm|lot\s+no)\b|#\s*(?:19|20)\d{2}|\b(?:19|20)\d{2}\s*[—-]\s*(?!\d{2}-\d{2}\b)\d{2,4}\b/
const OLD_MUSEUM = /\b(?:ethz|ethh|nhmuk|bmnh|b\.m\.|rmnh|mcz|fmnh|cnhm|usnm|sdnhm|sonhm|flmnh|coll\.|colln|det\.|verzameling|kontrolliert)/
/** What the date is about. A determination or a purchase counts least. */
const DATE_KINDS: [number, RegExp][] = [
  [20, /\bem\.|\bemerg(?:ed|ence)?\b|\beclos(?:ed|ion)?\b|\bex\s+pupa\b|\bschlupf|\bnacio\b|\bhatched\b/],
  [20, /\b(?:died|death|dead|killed|murio|muert[oa]|mort|gestorben)\b|†/],
  [10, /\bdet\.|\bdeterminavit\b|\bdetermined\b|\breceived\b|\bpurchased\b|\baccessioned\b|\bentered\b/],
]

/** Reader mistakes inside dates: "12.X1.1999", "4.V111.1949", "7.9:20". */
export function fixDateText(folded: string): string {
  return folded
    .replace(/(?<!\d)(\d{1,2})[./-](\d{1,2}):(\d{2,4})(?!\d)/g, '$1.$2.$3')
    .replace(/∥/g, 'ii')
    .replace(new RegExp(`(?<!\\d)(\\d{1,2})\\s*[./\\- ]\\s*([ivx1l]{1,4})([./\\- ]?)\\s*${YEAR}`, 'g'), (all, day, mark, sep, year) => {
      if (!/[ivx]/.test(mark) || (/[1l]/.test(mark) && !sep)) return all
      const month = mark.replace(/[1l]/g, 'i')
      return ROMAN.includes(month) ? `${day}.${month}.${year}` : all
    })
}

function fullYear(text: string, now: number, old: boolean): number | null {
  const y = +text
  const full = text.length === 4 ? y : text.length === 3 ? (y >= 750 ? 1000 + y : 0) : y <= now % 100 && !(old && y <= 26) ? 2000 + y : 1900 + y
  return full >= 1700 && full <= now ? full : null
}
const pad = (n: number) => String(n).padStart(2, '0')
function isoDate(y: number, m: number, d: number | null): string | null {
  if (m < 1 || m > 12) return null
  if (d === null) return `${y}-${pad(m)}`
  return d >= 1 && d <= new Date(Date.UTC(y, m, 0)).getUTCDate() ? `${y}-${pad(m)}-${pad(d)}` : null
}

/** The collection date as `YYYY-MM-DD`, `YYYY-MM` or `YYYY`, and the line it came from. */
export function parseDate(lines: readonly string[], now = new Date().getFullYear()): { iso: string; line: number } | null {
  const old = OLD_MUSEUM.test(fold(lines.join(' ')))
  let best: { iso: string; line: number; score: number } | null = null
  lines.forEach((raw, line) => {
    const plain = fold(raw)
    if (!plain || (AUTHOR_YEAR.test(plain) && !COLLECTOR_START.test(plain))) return
    const text = fixDateText(plain)
    let iso: string | null = null
    for (const [re, read] of DATE_FORMS) {
      const m = text.match(re)
      const p = m && read(m)
      const y = p && fullYear(p.y, now, old)
      iso = p && y ? isoDate(y, p.m, p.d) : null
      if (iso) break
    }
    const stamp = STAMP.test(plain)
    if (!iso && !stamp && !NUMERIC.test(text) && !ISO_DAY.test(text) && text.length <= 32) {
      // A year alone. Heights such as "1900 m" are not years.
      const y = text.replace(/\b\d{3,4}\s*(?:m|ft|km|mm|cm)\b\.?/g, ' ').match(/(?<!\d)(1[89]\d{2}|20[0-2]\d)(?!\d)/)?.[1]
      if (y && +y >= 1820 && +y <= now) iso = y
    }
    if (!iso) return
    const kind = DATE_KINDS.find(([, re]) => re.test(plain))?.[0] ?? 30
    const score = kind + (iso.length === 10 ? 3 : iso.length === 7 ? 2 : 0) - (stamp && !ISO_DAY.test(text) ? 15 : 0)
    if (!best || score > best.score) best = { iso, line, score }
  })
  const found = best as { iso: string; line: number } | null
  return found && { iso: found.iso, line: found.line }
}

// ---- sex, for envelopes ----
const MALE = /♂|\b(?:males?|machos?|mannchen|maennchen)\b/
const FEMALE = /♀|\b(?:females?|femelles?|hembras?|weibchen)\b/
/** "ex ♀": the sex of the mother. */
const PARENT = /\b(?:ex|from|progeny\s+of|offspring\s+of|brood\s+of|reared\s+from|eggs?\s+from|laid\s+by)\s+(?:[♀♂]|(?:females?|males?|femelles?|hembras?|machos?)\b)/g
const BOTH = /♂\s*[×x+&/,]?\s*♀|♀\s*[×x+&/,]?\s*♂|\bin\s+copula\b|\bpair\s+in\s+cop\b/
const OTHER_SEX = /\b(?:allotype|alotipo|allotypus|allotyp)\b|\bcompared\s+with\b|\bshould\s+have\s+a\s+[♂♀]|\bopposite\s+sex\b/

/** Only a sign or a whole word counts. "M." is a first name and "1200 m" a height. */
export function parseSex(lines: readonly string[]): { sex: Sex; line: number } | null {
  const seen: Record<Sex, number[]> = { male: [], female: [] }
  for (const [i, raw] of lines.entries()) {
    const text = fold(raw)
    if (BOTH.test(text)) return null
    if (OTHER_SEX.test(text)) continue
    const own = text.replace(PARENT, ' ')
    if (MALE.test(own)) seen.male.push(i)
    if (FEMALE.test(own)) seen.female.push(i)
  }
  const sex: Sex | null = seen.male.length ? (seen.female.length ? null : 'male') : seen.female.length ? 'female' : null
  if (!sex) return null
  const line = seen[sex][0]
  // A sign stuck to a letter or digit is usually a misread mark.
  return /[a-z0-9][♂♀]|[♂♀][a-z0-9]/i.test(lines[line]) ? null : { sex, line }
}

// ---- places ----
interface Place { name: string; country_iso: string; admin1?: string; lat: number; lon: number; uncertainty_km: number; aliases?: string[] }
export interface Gazetteer { countries: Place[]; admin1: Place[]; localities: Place[]; ambiguous_homonyms: Record<string, Place[]> }
export interface MuseumTable { institutions: { code: string; name: string; lat: number; lon: number }[] }
export interface PlaceMatch { name: string; level: 'locality' | 'admin1' | 'country'; countryIso: string; lat: number; lon: number; uncertaintyKm: number }

const MUSEUM_TEXT = [
  /\bmus(?:eum|\.)\s+(?:of\s+)?comp(?:arative|\.)\s+zool(?:ogy|\.)(?:[,\s]*cambridge[,\s]*(?:mass\.?|ma\b)?)?/g,
  /\bharvard\s+university\b|\bnaturalis\s+biodiversity\s+center\b|\bnaturalis\b(?:\s+leiden\b)?|\brijksmuseum\s+van\s+natuurlijke\s+historie\b/g,
  /\bfield\s+museum(?:\s+of\s+natural\s+history)?\b(?:\s+chicago\b)?|\bsmithsonian\s+institution\b|\bnational\s+museum\s+of\s+natural\s+history\b/g,
  /\bbritish\s+museum\s*\(?\s*natural\s+history\s*\)?|\bnatural\s+history\s+museum\s*,?\s*london\b|\bmuseum\s+national\s+d['’]histoire\s+naturelle\b(?:\s+paris\b)?/g,
  /\b(?:bmnh(?:\(e\))?|nhmuk|usnm|fmnh|rmnh|zma|mcz|amnh|sdnhm|ethz|mnhn|ypm|cmnh|ansp|lacm|cas|flmnh|mgcl|zsm|mfn|zmb|mzh|luomus|umzc)(?![a-z])(?:\s*[:#-]?\s*[a-z0-9-]+)?/g,
  /\bex\s+coll(?:ection|\.)?[^,;\n|]*|\bcoll(?:ection|\.)\s+[a-z][^,;\n|]*|\bdet(?:ermined|\.)\s+(?:by\s+)?[^,;\n|]*/g,
  /\b(?:holotype|lectotype|paratype|syntype|allotype|neotype|paralectotype|cotype|type\s+specimen|type)\b|\b(?:leg\.|coll\.)\s*$/g,
  /\b(?:mcguire\s+center|florida\s+museum\s+of\s+natural\s+history)\b/g,
]
type Alias = [phrase: string, place: Place]
const aliasesOf = (list: readonly Place[]): Alias[] =>
  list.flatMap((p) => (p.aliases ?? [p.name]).map((a): Alias => [fold(a), p])).sort((a, b) => b[0].length - a[0].length)
/** Where a whole phrase stands in a folded text. */
function spanOf(text: string, phrase: string, from = 0): [number, number] | null {
  for (let i = text.indexOf(phrase, from); i >= 0; i = text.indexOf(phrase, i + 1)) {
    const end = i + phrase.length
    if (!/[a-z0-9]/.test(text[i - 1] ?? '') && !/[a-z0-9]/.test(text[end] ?? '')) return [i, end]
  }
  return null
}

/** Finds the most exact place a text names. A name shared by several places counts only with its country or province. */
export function createPlaceFinder(g: Gazetteer) {
  const countries = aliasesOf(g.countries)
  const admin1 = aliasesOf(g.admin1)
  const localities = aliasesOf(g.localities)
  const homonyms = Object.entries(g.ambiguous_homonyms).map(([n, o]) => [fold(n), o] as const).sort((a, b) => b[0].length - a[0].length)
  const match = (p: Place, level: PlaceMatch['level']): PlaceMatch =>
    ({ name: p.name, level, countryIso: p.country_iso, lat: p.lat, lon: p.lon, uncertaintyKm: p.uncertainty_km })
  return (raw: string, countryIso: string | null = null): PlaceMatch | null => {
    let text = fold(raw)
    for (const re of MUSEUM_TEXT) text = text.replace(re, ' ')
    text = text.replace(/[,;:|/]+/g, ', ').replace(/(?:,\s*){2,}/g, ', ').replace(/\s+/g, ' ').trim()
    const provinces = admin1.flatMap(([a, p]) => { const at = spanOf(text, a); return at ? [{ p, at }] : [] })
    // "Mex." inside "New Mex." is not Mexico.
    const country = countryIso
      ? g.countries.find((c) => c.country_iso === countryIso)
      : countries.find(([a]) => {
        for (let at = spanOf(text, a); at; at = spanOf(text, a, at[1])) if (!provinces.some((v) => v.at[0] <= at![0] && at![1] <= v.at[1])) return true
        return false
      })?.[1]
    const province = provinces.find((v) => !country || v.p.country_iso === country.country_iso)?.p
    const iso = country?.country_iso ?? province?.country_iso
    const place = localities.find(([a, p]) => (!iso || p.country_iso === iso) && spanOf(text, a))?.[1]
    if (place) return match(place, 'locality')
    const shared = homonyms.find(([n]) => spanOf(text, n))?.[1]
    if (shared) {
      const near = province ? shared.filter((o) => o.country_iso === province.country_iso && fold(o.admin1 ?? '') === fold(province.admin1 ?? '')) : []
      const same = country ? shared.filter((o) => o.country_iso === country.country_iso) : []
      return near.length === 1 ? match(near[0], 'locality') : same.length === 1 ? match(same[0], 'locality') : null
    }
    return province ? match(province, 'admin1') : country ? match(country, 'country') : null
  }
}
export type PlaceFinder = ReturnType<typeof createPlaceFinder>

/** The museum a position lies at, within 10 km. Such a position is where the photo was taken, not where the insect lived. */
export function museumAt(gps: { lat: number; lon: number }, table: MuseumTable): string | null {
  const rad = Math.PI / 180
  for (const m of table.institutions) {
    const a = Math.sin(((m.lat - gps.lat) * rad) / 2) ** 2 + Math.cos(gps.lat * rad) * Math.cos(m.lat * rad) * Math.sin(((m.lon - gps.lon) * rad) / 2) ** 2
    if (2 * 6371.0088 * Math.asin(Math.min(1, Math.sqrt(a))) <= 10) return m.name
  }
  return null
}

// ---- species names ----
/** Older genera that museum labels still carry, and where their species are now. */
const OLD_GENERA: Record<string, string[]> = {
  terias: ['eurema', 'pyrisitia', 'abaeis'], prepona: ['agrias', 'archaeoprepona'], agrias: ['prepona'], archonias: ['catasticta'], catasticta: ['archonias'],
  thessalia: ['chlosyne'], chlosyne: ['thessalia'], leucothyris: ['oleria'], dircenna: ['callithomia'], callithomia: ['dircenna'], princeps: ['papilio'],
  papilio: ['heraclides', 'pterourus'], thecla: ['arawacus'], danais: ['danaus'], callidryas: ['phoebis'], laparus: ['heliconius'], cynthia: ['vanessa'],
  argynnis: ['speyeria'], speyeria: ['argynnis'], pieris: ['ascia'], ceratinia: ['hypothyris', 'ithomia', 'napeogenes'],
}
const BINOMIAL = /^[A-Z][a-z]+(?: [a-z]+){1,2}$/

/** "wrightii" and "wrighti", "bolivianus" and "boliviana". */
function spelling(word: string): string {
  let t = word.replace(/y/g, 'i')
  if (t.length >= 4 && t.endsWith('ii')) t = t.slice(0, -1)
  return t.length >= 5 && /u[sm]$/.test(t) ? `${t.slice(0, -2)}a` : t
}
function oneEdit(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false
  let i = 0
  while (i < a.length && a[i] === b[i]) i++
  return a.slice(i + 1) === b.slice(i + 1) || a.slice(i) === b.slice(i + 1) || a.slice(i + 1) === b.slice(i)
}
/** A word of the list, by one letter at most and only when a single word fits. `edits` counts letters. */
function closest(word: string, words: Iterable<string>, has: (w: string) => boolean, epithet: boolean): { word: string; edits: number } | null | 'unclear' {
  if (has(word)) return { word, edits: 0 }
  const list = [...words]
  if (epithet) {
    const same = list.filter((w) => spelling(w) === spelling(word))
    if (same.length) return same.length === 1 ? { word: same[0], edits: 0 } : 'unclear'
  }
  const near = word.length < 4 ? [] : list.filter((w) => oneEdit(word, w))
  return near.length === 1 ? { word: near[0], edits: 1 } : near.length ? 'unclear' : null
}

function taxonWords(text: string): string[] {
  const raw = text.trim()
  if (/(?:^|\s)(?:cf\.|aff\.|nr\.|sp\.|spp\.|indet\.|\?)(?:\s|$)/i.test(raw)) return []
  const plain = foldDiacritics(raw)
    .replace(/\([^)]*\)/g, ' ').replace(/[♂♀]|\b(?:male|female|macho|hembra|femelle)\b/g, ' ').replace(/,?\s*\b(?:17|18|19|20)\d{2}\b.*$/, '')
    .replace(/\b(?:det\.|ex\s+coll\.|coll\.|leg\.).*$/, '').replace(/\b(?:ssp\.|subsp\.|subspecies\b|var\.|f\.|forma\b|ab\.|aberr\.)/g, ' ')
  const out: string[] = []
  for (const [i, w] of plain.split(/[\s,;/:[\]{}"'|]+/).filter(Boolean).entries()) {
    // From the third word on, a dot means an author ("Hb.").
    if (i >= 2 && /[.&]/.test(w)) break
    const word = w.replace(/^[.-]+|[.-]+$/g, '')
    if (/^[a-z]+$/.test(word)) out.push(word)
    else if (out.length >= 2) break
    if (out.length === 4) break
  }
  return out
}

export interface TaxonNames { leaves: readonly string[]; synonyms: Readonly<Record<string, string>> }
export function createTaxonFinder({ leaves, synonyms }: TaxonNames) {
  const species = new Map<string, Map<string, string>>()
  const subspecies = new Map<string, Map<string, string>>()
  const put = (m: Map<string, Map<string, string>>, key: string, word: string, name: string) => { (m.get(key) ?? m.set(key, new Map()).get(key)!).set(word, name) }
  for (const leaf of leaves) {
    if (!BINOMIAL.test(leaf)) continue
    const [g, s, sub] = leaf.toLowerCase().split(' ')
    put(species, g, s, leaf.split(' ').slice(0, 2).join(' '))
    if (sub) put(subspecies, `${g} ${s}`, sub, leaf)
  }
  const former = new Map(Object.entries(synonyms).filter(([a, b]) => a !== b && BINOMIAL.test(a) && BINOMIAL.test(b)).map(([a, b]) => [a.toLowerCase(), b]))
  const genera = new Set([...species.keys(), ...Object.keys(OLD_GENERA)])
  const generaByLength = new Map<number, string[]>()
  for (const g of genera) generaByLength.set(g.length, [...(generaByLength.get(g.length) ?? []), g])

  /** `null`: the genus has no such species. `'unclear'`: it has, but not without a doubt. */
  function within(genus: string, rest: string[], edits: number, author: boolean): string | null | 'unclear' {
    const names = species.get(genus)
    const s = names && closest(rest[0], names.keys(), (w) => names.has(w), true)
    if (!s || s === 'unclear') return s ?? null
    if (edits + s.edits > 1) return null
    if (!rest[1]) return names.get(s.word)!
    const subs = subspecies.get(`${genus} ${s.word}`)
    const hit = subs ? closest(rest[1], subs.keys(), (w) => subs.has(w), true) : null
    if (hit && hit !== 'unclear') return subs!.get(hit.word)!
    // A third word that is no subspecies: an author when it has a capital, else a name we do not know.
    return !hit && author ? names.get(s.word)! : 'unclear'
  }
  /** The accepted name a text stands for. A species is never made up from a genus, nor a subspecies from a species. */
  return (text: string): string | null => {
    const words = taxonWords(text)
    if (words.length < 2) return null
    const author = /^[A-ZÀ-Þ]/.test(text.trim().split(/[\s,;]+/)[2] ?? '')
    const three = words.length >= 3 && former.get(words.slice(0, 3).join(' '))
    if (three) return three
    const two = former.get(words.slice(0, 2).join(' '))
    if (two && (words.length === 2 || author)) return two
    const near = [-1, 0, 1].flatMap((d) => generaByLength.get(words[0].length + d) ?? [])
    const g = closest(words[0], near, (w) => genera.has(w), false)
    if (!g || g === 'unclear') return null
    const direct = within(g.word, words.slice(1), g.edits, author)
    if (direct) return direct === 'unclear' ? null : direct
    const moved = (OLD_GENERA[g.word] ?? []).map((n) => within(n, words.slice(1), g.edits, author)).filter((n): n is string => n !== null && n !== 'unclear')
    return moved.length === 1 ? moved[0] : null
  }
}
export type TaxonFinder = ReturnType<typeof createTaxonFinder>

// ---- which line says what ----
const BOILERPLATE = /\b(?:nhmuk|bmnh|rmnh|fmnh|cnhm|sdnhm|sonhm|usnment|u\.s\.n\.m|mczent|mcz|ethz|ethh|ethh-znt|mgcl|flmnh|uf|accession|photographed|database|collection|museum|nat\.\s*hist|allie\s+stone|lot\s+no|type\s+no|holotyp|paratyp|syntyp|emu\s+catalog|pres\.\s*by|kontrolliert|verzameling|lectotyp|nymphalidae|pieridae|papilionidae|lycaenidae|hesperiidae|riodinidae|satyrinae|danainae|coliadinae|heliconiinae|ithomiini|satyrini|danaini|pyrginae|pyrgini|morphini|lepidoptera|methanol|colorchecker|made\s+in\s+china|bretini|aberration)\b|^(?:cm|mm|in|#|\d{5,}|[0-9\s.-]{1,20}|[a-z]{1,2})$/
const RULER = /10\s*11\s*12|13\s*14\s*15|16\s*17\s*18|^[\d\s]{8,}$/
const HEIGHT_ONLY = /^[\d\s.,\-—~]+(?:m|ft|m\.s\.n\.m\.?|feet)\.?$/
const CODE = /^[a-z0-9#\-./_]{1,3}\d{3,}[a-z0-9#\-./_\s]*$/
const COLLECTOR = /\b(?:coll\.|colln\.?|leg\.|det\.|strecker|neave|tatchell|bessemer|cockayne|kettlewell|goodson|wymann|kesselring|schmitt|baron|for\s+pavel|ex\s+emi|bright[-\s]sale\b)/
/** As the locality model was trained: with a letter right after the dot ("leg.Smith"). */
const COLLECTOR_TRAINED = new RegExp(`${COLLECTOR.source}\\b`)
const PLACE_WORD = /\b(?:rio|san|santa|el|la|las|los|puerto|monte|cerro|prov|dept|km|near|betw|slope|isle)\b/
const REARED = /\breared\b|\bcriad[oa]\b|\bcrianza\b|\belevage\b|\bgezuchtet\b|\bex\s+(?:pupae?|chrysalis|larvae?|ovo|egg)\b|(?<![a-z.])e\.\s*[plo]\.(?![a-z])|\b(?:greenhouse|invernadero|conservatory|glasshouse|mariposario|captive|captivity|cautiverio|terrarium|enclosure|aviary|insectary|insectario|cage|breeding|emerged|eclosed|crispr)\b|\bbutterfly\s+(?:house|pavilion|garden|farm|cent(?:er|re)|zoo)\b/

const isBoilerplate = (line: string): boolean => {
  const s = fold(line)
  return s.length <= 1 || BOILERPLATE.test(s) || RULER.test(s) || HEIGHT_ONLY.test(s) || AUTHOR_YEAR.test(s) || CODE.test(s)
}

export const HASH_DIM = 1024
export interface LineFacts { taxon: boolean; date: boolean; sex: boolean; place: boolean }
/** How much a line looks like a locality, 0 to 1: letter groups and words hashed as in the training code, and 16 plain facts. */
export function localityScore(line: string, index: number, count: number, facts: LineFacts, w: ArrayLike<number>): number {
  const text = line.trim()
  const low = fold(text)
  const words = foldWords(text)
  const share = (re: RegExp) => (text.match(re)?.length ?? 0) / Math.max(1, text.length)
  const flags = [
    1, index / Math.max(1, count), Math.min(1, text.length / 40), +isBoilerplate(text), +COLLECTOR_TRAINED.test(low), +facts.taxon, +facts.date, +facts.sex,
    +facts.place, +facts.place, +facts.place, share(/\d/g), share(/\p{L}/gu), +/[,:-]/.test(text), +PLACE_WORD.test(words), +REARED.test(low),
  ]
  let z = flags.reduce((sum, v, i) => sum + v * w[HASH_DIM + i], 0)
  const grams = words.split(' ').filter(Boolean).map((t) => `w:${t}`)
  const padded = `^${words}$`
  for (const n of [3, 4]) for (let i = 0; i + n <= padded.length; i++) grams.push(`c${n}:${padded.slice(i, i + n)}`)
  for (const g of grams) z += w[parseInt(md5(g).slice(0, 8), 16) % HASH_DIM] / Math.sqrt(grams.length)
  return 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z))))
}

export interface LabelTables {
  taxon: TaxonFinder | null
  place: PlaceFinder | null
  /** Weights of the locality model, which only the pin-label pack brings. */
  tagger: ArrayLike<number> | null
}

/** Fields of one reading. `aspect` is width through height of the photo. */
export function structureLabel(reading: LabelReading, tables: LabelTables, aspect: number, now?: number): OcrResult {
  const rows = joinRows(reading.lines, reading.turn?.turn ?? 0, aspect)
  const text = rows.map((r) => r.text)
  const field = (value: string, at: readonly number[]): OcrField => ({
    value,
    confidence: at.length ? Math.min(...at.map((i) => rows[i].confidence)) : 0,
    box: at.length ? around(at.map((i) => rows[i].box)) : null,
  })

  // Species: a line, two lines, or two or three words in a row. A subspecies wins over a species.
  const tries: { text: string; at: number[] }[] = text.slice(0, 18).map((t, i) => ({ text: t, at: [i] }))
  for (let i = 0; i + 1 < Math.min(17, text.length); i++) tries.push({ text: `${text[i]} ${text[i + 1]}`, at: [i, i + 1] })
  const words = text.flatMap((t, i) => t.split(/[^\p{L}.-]+/u).filter((w) => w.length >= 2).map((w) => ({ w, i })))
  for (let i = 0; i < Math.min(45, words.length); i++) {
    for (const k of [3, 2]) if (i + k <= words.length) tries.push({ text: words.slice(i, i + k).map((x) => x.w).join(' '), at: [...new Set(words.slice(i, i + k).map((x) => x.i))] })
  }
  let taxon: { name: string; at: number[] } | null = null
  for (const t of tables.taxon ? tries : []) {
    const name = tables.taxon!(t.text)
    if (!name) continue
    const full = name.split(' ').length === 3
    if (full || !taxon) taxon = { name, at: t.at }
    if (full) break
  }
  const taxonLines = new Set<number>(taxon?.at)
  if (taxon) {
    const parts = foldWords(taxon.name).split(' ')
    text.forEach((t, i) => {
      const own = [...new Set(foldWords(t).split(' ').filter(Boolean))]
      if (own.length && own.length <= 4 && own.filter((w) => parts.includes(w)).length >= Math.min(own.length, 2)) taxonLines.add(i)
    })
  }

  const date = parseDate(text, now)
  const written = parseSex(text)
  const facts: LineFacts[] = text.map((t, i) => ({
    taxon: taxonLines.has(i), date: parseDate([t], now) !== null, sex: t.trim().length <= 8 && parseSex([t]) !== null, place: Boolean(tables.place?.(t)),
  }))

  // Locality: by the model when there is one, else the lines that name a known place.
  let where: number[] = []
  if (tables.tagger) {
    const scored = text.flatMap((t, i) => {
      if (isBoilerplate(t) || facts[i].taxon) return []
      const p = localityScore(t, i, text.length, facts[i], tables.tagger!)
      return [{ i, p, total: p + (facts[i].place ? 0.2 : 0) }]
    }).sort((a, b) => b.total - a.total)
    where = scored.filter((s) => s.p >= 0.48 || s.total >= 0.62).slice(0, 3).map((s) => s.i).sort((a, b) => a - b)
    if (!where.length && scored[0]?.total >= 0.35) where = [scored[0].i]
  }
  if (!where.length && tables.place) {
    const free = text.flatMap((t, i) => (isBoilerplate(t) || COLLECTOR.test(fold(t)) || facts[i].taxon || facts[i].sex || (facts[i].date && !facts[i].place) ? [] : [i]))
    const named = free.filter((i) => facts[i].place)
    where = (named.length ? named : free.filter((i) => foldWords(text[i]).replace(/[^a-z]/g, '').length >= 5)).slice(0, 2)
  }
  const locality = where.map((i) => text[i]).join(', ')
  const own = locality && tables.place ? tables.place(locality) : null
  const place = own ?? tables.place?.(text.join(' | ')) ?? null

  // Pin labels: the two sex models decide, never the text. An envelope has its sign in the text.
  const sex = reading.pack === 'pinlabel'
    ? reading.sex
    : written && { ...field(written.sex, [written.line]), value: written.sex }
  return {
    pack: reading.pack,
    lines: rows,
    catalogNumber: reading.id && { value: reading.id.value, confidence: reading.id.confidence, box: reading.lines[reading.id.line]?.box ?? null },
    scientificName: taxon && field(canonical(taxon.name), taxon.at),
    locality: locality ? field(locality, where) : null,
    countryCode: place?.countryIso ?? null,
    date: date && field(date.iso, [date.line]),
    sex,
    ...(reading.turn ? { turn: reading.turn.turn, turnSure: reading.turn.sure } : {}),
  }
}
