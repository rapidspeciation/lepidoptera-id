/**
 * Wraps one JPEG in a minimal single-page PDF 1.4. The JPEG bytes go in unchanged (`/DCTDecode`), and
 * the page keeps the image's proportions at A4 width, so a guide is never cut across a wing.
 */
const A4_WIDTH_PT = 595.28

/** Museum specimen codes must never leave the app, not even in document properties. */
const SPECIMEN_ID = /(?:CAM|IKIAM|MECN|QCAZ|NHMUK|BMNH|FLMNH)[\s_-]?\d{5,7}/gi

export function toSafeAscii(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(SPECIMEN_ID, '')
    .replace(/[^\x20-\x7e]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

const pdfString = (text: string) => `(${toSafeAscii(text).replace(/[\\()]/g, '\\$&')})`

export function jpegToPdf(
  jpegBytes: Uint8Array,
  widthPx: number,
  heightPx: number,
  meta: { title?: string; creator?: string } = {},
): Uint8Array {
  if (!(widthPx > 0 && heightPx > 0)) throw new Error('Invalid image size')
  if (jpegBytes[0] !== 0xff || jpegBytes[1] !== 0xd8) throw new Error('Not a JPEG')

  const pageW = A4_WIDTH_PT
  const pageH = Math.round((pageW * heightPx * 100) / widthPx) / 100
  const content = `q ${pageW} 0 0 ${pageH} 0 0 cm /Im0 Do Q`

  const encoder = new TextEncoder()
  const chunks: Uint8Array[] = []
  const offsets: number[] = []
  let length = 0
  const write = (part: string | Uint8Array) => {
    const bytes = typeof part === 'string' ? encoder.encode(part) : part
    chunks.push(bytes)
    length += bytes.length
  }
  const object = (...parts: (string | Uint8Array)[]) => {
    offsets.push(length)
    write(`${offsets.length} 0 obj\n`)
    parts.forEach(write)
    write('\nendobj\n')
  }

  // The second line marks the file as binary for transfer tools.
  write('%PDF-1.4\n%')
  write(new Uint8Array([0xe2, 0xe3, 0xcf, 0xd3, 0x0a]))
  object('<< /Type /Catalog /Pages 2 0 R >>')
  object('<< /Type /Pages /Kids [3 0 R] /Count 1 >>')
  object(
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageW} ${pageH}] ` +
      '/Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>',
  )
  object(
    `<< /Type /XObject /Subtype /Image /Width ${widthPx} /Height ${heightPx} /ColorSpace /DeviceRGB ` +
      `/BitsPerComponent 8 /Filter /DCTDecode /Length ${jpegBytes.length} >>\nstream\n`,
    jpegBytes,
    '\nendstream',
  )
  object(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`)
  object(`<< /Title ${pdfString(meta.title ?? '')} /Creator ${pdfString(meta.creator ?? 'Lepidoptera ID')} >>`)

  const xrefAt = length
  write(`xref\n0 ${offsets.length + 1}\n0000000000 65535 f \n`)
  for (const offset of offsets) write(`${String(offset).padStart(10, '0')} 00000 n \n`)
  write(`trailer\n<< /Size ${offsets.length + 1} /Root 1 0 R /Info 6 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`)

  const out = new Uint8Array(length)
  let at = 0
  for (const chunk of chunks) {
    out.set(chunk, at)
    at += chunk.length
  }
  return out
}
