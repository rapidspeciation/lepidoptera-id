/**
 * How catalogue numbers look, and which of them a label line holds. A scheme is a pattern, a list the person imports
 * is a set of numbers that exist. With a list, the reader's own probabilities decide between numbers that look alike.
 */
export type IdSchemeId = 'generic' | 'nhmuk' | 'mecn' | 'usnm' | 'custom'
export interface IdSchemeChoice { id: IdSchemeId; /** Regular expression, for `custom` only. */ pattern: string }

/** `X` stands for a digit. */
export const ID_SCHEMES: Record<IdSchemeId, { example: string; source: string }> = {
  generic: { example: 'SPEC-XXXX', source: '[A-Z]{2,8}(?:[-_./]?[A-Z]{1,4})?[-_./]?\\d{3,10}[A-Z]?|\\d{5,10}' },
  nhmuk: { example: 'NHMUK-XXXXXXXXX', source: '(?:NHMUK|BMNH)(?:\\(E\\)|E)?[-_./#]?\\d{6,9}' },
  mecn: { example: 'MECN-XXXXX', source: 'MECN(?:[-_./]?[A-Z]{1,4})?[-_./]?\\d{3,7}' },
  usnm: { example: 'USNMENT-XXXXXXXX', source: 'USNM(?:ENT)?[-_./]?\\d{5,9}' },
  custom: { example: '', source: '' },
}

const MONTHS = /^(?:JAN|FEB|MAR|APR|ABR|MAY|MAI|JUN|JUL|AUG|AGO|SEP|SET|OCT|OKT|NOV|DEC|DIC|DEZ|ENE)[A-Z]*[-_./]?\d+$/
const WORD_AND_YEAR = /^[A-Z]+[-_./]?(?:1[789]|20)\d\d$/
const HEIGHT = /^(?:ALT|ELEV|EL)[-_./]?\d+M?$|^\d+M$/

/** Compared without spaces and in capitals. */
export const normalizeId = (text: string): string => text.normalize('NFKC').replace(/\s+/g, '').toUpperCase()

/** Null when the person's own pattern is empty, not valid, or would match an empty text. */
export function schemePattern(scheme: IdSchemeChoice): RegExp | null {
  const source = scheme.id === 'custom' ? scheme.pattern.trim() : ID_SCHEMES[scheme.id].source
  if (!source || source.length > 200) return null
  try {
    const re = new RegExp(`(?:${source})`, 'i')
    return re.test('') ? null : re
  } catch { return null }
}

export interface FoundId { id: string; how: 'line' | 'token' }

/** The number in a line: the whole line, or one word of it that nothing but signs follows. */
export function findId(text: string, scheme: IdSchemeChoice): FoundId | null {
  const re = schemePattern(scheme)
  if (!re) return null
  const whole = new RegExp(`^${re.source}$`, 'i')
  const loose = scheme.id === 'generic'
  const ok = (t: string) => whole.test(t) && (!loose || !(MONTHS.test(t) || WORD_AND_YEAR.test(t) || HEIGHT.test(t)))
  const line = normalizeId(text)
  // Without a museum prefix to go by, a word in small letters before a number is a place, a month or a name.
  if (ok(line) && !(loose && /[a-z]{2}/.test(text))) return { id: line, how: 'line' }
  const words = text.normalize('NFKC').split(/[\s,;:♂♀|()[\]]+/).map((w) => w.replace(/^[-_./#]+|[-_./#]+$/g, '')).filter(Boolean)
  for (let n = 1; n <= (loose ? 1 : 3); n++) {
    for (let i = 0; i + n <= words.length; i++) {
      const raw = words.slice(i, i + n).join('')
      const t = raw.toUpperCase()
      // A bare number inside a longer line is a height, a lot or a date far more often than a catalogue number.
      if (ok(t) && !(loose && /^\d+$|[a-z]{2}/.test(raw))) return { id: t, how: 'token' }
    }
  }
  return null
}

const ID_HEADERS = /^(?:id|catalog(?:ue)?_?(?:number|no)|catalogo|numero(?:_de)?_?catalogo|specimen_?(?:id|number)|barcode|voucher|code|codigo)$/i

/** Numbers of an imported CSV or TSV: the column named like one, else the first. Written as in the table. */
export function parseIdLexicon(text: string): string[] {
  const rows = text.replace(/^\ufeff/, '').split(/\r?\n/).filter((l) => l.trim())
  if (!rows.length) return []
  const sep = rows[0].includes('\t') ? '\t' : rows[0].includes(';') && !rows[0].includes(',') ? ';' : ','
  const cells = (l: string) => l.split(sep).map((c) => c.trim().replace(/^"|"$/g, '').trim())
  const at = cells(rows[0]).findIndex((h) => ID_HEADERS.test(h.normalize('NFD').replace(/\p{M}/gu, '').replace(/[\s-]+/g, '_')))
  const out = new Map<string, string>()
  for (const row of at < 0 ? rows : rows.slice(1)) {
    const id = cells(row)[Math.max(0, at)] ?? ''
    if (/\d/.test(id) && id.length <= 40) out.set(normalizeId(id), id)
  }
  return [...out.values()]
}

/** Softmax of one line view. `classes` columns per step, blank first. */
export interface Posteriors { probs: Float32Array; steps: number; classes: number }

/**
 * log P(text | view) with the CTC forward algorithm, rescaled at each step. Works for any alphabet: a character the
 * reader does not know makes the text impossible.
 */
export function ctcLogProb({ probs, steps, classes }: Posteriors, text: string, chars: readonly string[]): number {
  const label = [...text].map((c) => chars.indexOf(c))
  if (!steps || !label.length || label.some((l) => l <= 0)) return -Infinity
  const S = 2 * label.length + 1
  const ext = new Int32Array(S)
  label.forEach((l, i) => { ext[2 * i + 1] = l })
  let alpha = new Float64Array(S)
  let next = new Float64Array(S)
  alpha[0] = probs[0]
  alpha[1] = probs[ext[1]]
  let scale = 0
  for (let t = 1; t < steps; t++) {
    let max = 0
    for (let s = 0; s < S; s++) {
      let a = alpha[s] + (s ? alpha[s - 1] : 0)
      if (s >= 3 && s % 2 === 1 && ext[s] !== ext[s - 2]) a += alpha[s - 2]
      next[s] = a * probs[t * classes + ext[s]]
      if (next[s] > max) max = next[s]
    }
    if (!max) return -Infinity
    for (let s = 0; s < S; s++) next[s] /= max
    scale += Math.log(max)
    ;[alpha, next] = [next, alpha]
  }
  const end = alpha[S - 1] + alpha[S - 2]
  return end > 0 ? Math.log(end) + scale : -Infinity
}

export function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]
    for (let j = 1; j <= b.length; j++) cur.push(Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)))
    prev = cur
  }
  return prev[b.length]
}

/** Below this difference (nats) two numbers of the list look the same to the reader. */
export const MARGIN_MIN = 1
/** Shown as unsure from here down. */
export const UNSURE = 0.5
const NEAR = 2

export interface IdLine { text: string; confidence: number; view: Posteriors | null }
export interface IdPick { value: string; confidence: number; line: number }

/** The catalogue number of a label. With a list, only numbers of the list count. */
export function chooseId(lines: readonly IdLine[], scheme: IdSchemeChoice, lexicon: readonly string[], chars: readonly string[]): IdPick | null {
  const known = new Map(lexicon.map((id) => [normalizeId(id), id]))
  const found = lines.flatMap((l, line) => {
    const f = findId(l.text, scheme) ?? (known.has(normalizeId(l.text)) ? { id: normalizeId(l.text), how: 'line' as const } : null)
    return f ? [{ ...f, line, confidence: l.confidence, view: l.view }] : []
  }).sort((a, b) => Number(b.how === 'line') - Number(a.how === 'line') || b.confidence - a.confidence)
  if (!known.size) return found[0] ? { value: found[0].id, confidence: found[0].confidence, line: found[0].line } : null

  for (const f of found) {
    const near = [...known.keys()].filter((k) => k !== f.id && Math.abs(k.length - f.id.length) <= NEAR && editDistance(k, f.id) <= NEAR)
    // The view covers the whole line, so its probability only says something about a number that fills the line.
    const score = (id: string) => (f.view && f.how === 'line' ? ctcLogProb(f.view, id, chars) : -Infinity)
    const rivals = near.map((id) => ({ id, score: score(id) })).sort((a, b) => b.score - a.score)
    if (known.has(f.id)) {
      const close = rivals[0] && f.how === 'line' && score(f.id) - rivals[0].score < MARGIN_MIN
      return { value: known.get(f.id)!, confidence: close ? Math.min(f.confidence, UNSURE) : f.confidence, line: f.line }
    }
    const [best, second] = rivals
    if (best && Number.isFinite(best.score) && editDistance(best.id, f.id) === 1 && best.score - (second?.score ?? -Infinity) >= MARGIN_MIN) {
      return { value: known.get(best.id)!, confidence: Math.min(f.confidence, UNSURE), line: f.line }
    }
  }
  return null
}
