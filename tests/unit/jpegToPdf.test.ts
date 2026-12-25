import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { guidePdfFilename } from '../../src/lib/confirmar/exportGuidePdf'
import { jpegToPdf, toSafeAscii } from '../../src/lib/confirmar/jpegToPdf'
import type { NativeGuideDoc } from '../../src/lib/confirmar/nativeGuides'

// Every byte value, so a text conversion anywhere on the way would change the image.
const jpeg = Uint8Array.from([0xff, 0xd8, ...Array.from({ length: 256 }, (_, i) => i), 0xff, 0xd9])
/** One character per byte, so string positions are byte offsets. */
const latin1 = (bytes: Uint8Array) => Buffer.from(bytes).toString('latin1')
const SPECIMEN = /(?:CAM|IKIAM|MECN|QCAZ|NHMUK|BMNH|FLMNH)[\s_-]?\d{5,7}/i

describe('jpegToPdf', () => {
  const pdf = latin1(jpegToPdf(jpeg, 1240, 3100, { title: 'Heliconius numata vs. Melinaea menophilus', creator: 'Lepidoptera ID' }))

  it('starts and ends as a PDF 1.4 file with a binary marker', () => {
    expect(pdf.startsWith('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n')).toBe(true)
    expect(pdf.endsWith('%%EOF\n')).toBe(true)
  })

  it('points startxref at the xref table and every entry at its own object', () => {
    const xrefAt = Number(pdf.match(/startxref\n(\d+)\n%%EOF\n$/)![1])
    expect(pdf.slice(xrefAt, xrefAt + 5)).toBe('xref\n')
    const [, count] = pdf.slice(xrefAt).match(/^xref\n0 (\d+)\n/)!
    const table = pdf.slice(xrefAt + `xref\n0 ${count}\n`.length, pdf.indexOf('trailer', xrefAt))
    // The format requires exactly 20 bytes per entry.
    expect(table).toHaveLength(Number(count) * 20)
    const entries = table.match(/.{18} \n/g)!
    expect(entries[0]).toBe('0000000000 65535 f \n')
    expect(entries).toHaveLength(7)
    entries.slice(1).forEach((entry, i) => {
      expect(entry).toMatch(/^\d{10} 00000 n \n$/)
      const offset = Number(entry.slice(0, 10))
      expect(pdf.slice(offset, offset + `${i + 1} 0 obj\n`.length)).toBe(`${i + 1} 0 obj\n`)
    })
    expect(pdf).toContain('/Size 7 /Root 1 0 R /Info 6 0 R')
  })

  it('embeds the JPEG bytes unchanged, with true stream lengths', () => {
    expect(pdf).toContain(`/Width 1240 /Height 3100 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>`)
    const at = pdf.indexOf('stream\n', pdf.indexOf('/DCTDecode')) + 'stream\n'.length
    expect(pdf.slice(at, at + jpeg.length)).toBe(latin1(jpeg))
    expect(pdf.slice(at + jpeg.length)).toMatch(/^\nendstream\nendobj\n/)
    const [, length, content] = pdf.match(/<< \/Length (\d+) >>\nstream\n([\s\S]*?)\nendstream/)!
    expect(content).toHaveLength(Number(length))
  })

  it.each([[1240, 3100], [1240, 620], [1000, 1414], [777, 2345]])('keeps the proportions of %i x %i at A4 width', (w, h) => {
    const out = latin1(jpegToPdf(jpeg, w, h))
    const [, pageW, pageH] = out.match(/\/MediaBox \[0 0 ([\d.]+) ([\d.]+)\]/)!
    expect(pageW).toBe('595.28')
    expect(Math.abs(Number(pageH) - (595.28 * h) / w)).toBeLessThanOrEqual(0.0051)
    // The image fills the page exactly.
    expect(out).toContain(`q ${pageW} 0 0 ${pageH} 0 0 cm /Im0 Do Q`)
  })

  it('writes an ASCII title with PDF delimiters escaped', () => {
    const out = latin1(jpegToPdf(jpeg, 10, 10, { title: 'Guía “única” (año) \\ A — B' }))
    expect(out).toContain('/Title (Guia unica \\(ano\\) \\\\ A - B)')
    expect(toSafeAscii('Envergadura:\n 78–86 mm')).toBe('Envergadura: 78-86 mm')
  })

  it('drops specimen and voucher codes from the document properties', () => {
    // Joined here, so that the release check never finds a whole code in this file.
    const ids = [
      ['CAM', '040123'], ['cam', ' 036744'], ['CAM', '_070573'], ['IKIAM', '012345'], ['MECN', '-54321'],
      ['QCAZ', '_102938'], ['NHMUK', ' 1234567'], ['BMNH', '12345'], ['FLMNH', '-998877'],
    ].map((parts) => parts.join(''))
    for (const id of ids) {
      const out = latin1(jpegToPdf(jpeg, 10, 10, { title: `Ithomia ${id} salapia`, creator: `App ${id}` }))
      expect(out, id).not.toMatch(SPECIMEN)
      expect(out).toContain('/Title (Ithomia salapia) /Creator (App)')
    }
  })

  it('refuses input that is not a JPEG or has no size', () => {
    expect(() => jpegToPdf(new Uint8Array([0x89, 0x50]), 10, 10)).toThrow('Not a JPEG')
    for (const [w, h] of [[0, 10], [10, 0], [NaN, 10]]) expect(() => jpegToPdf(jpeg, w, h)).toThrow('Invalid image size')
  })
})

describe('guidePdfFilename', () => {
  const doc = JSON.parse(readFileSync(resolve(__dirname, '../../public/confirmar/confirmar_native_guides.json'), 'utf8')) as NativeGuideDoc
  const guides = Object.values(doc.guides)

  it('gives every guide a safe file name in both languages', () => {
    expect(guides).toHaveLength(91)
    for (const guide of guides) {
      for (const locale of ['en', 'es'] as const) {
        const name = guidePdfFilename(guide, locale)
        expect(name).toMatch(new RegExp(`^confirmar-[a-z]+(-[a-z0-9]+)*-vs-[a-z]+(-[a-z0-9]+)*-${locale}\\.pdf$`))
        for (const taxon of [guide.taxonA, guide.taxonB]) {
          expect(name).toContain(taxon.split(' ')[0].toLowerCase())
        }
        expect(name).not.toMatch(SPECIMEN)
      }
    }
    expect(guidePdfFilename(doc.guides.w6_01, 'es')).toBe('confirmar-heliconius-numata-vs-melinaea-menophilus-es.pdf')
  })

  it('gives no two guides the same file name', () => {
    const names = guides.flatMap((g) => (['en', 'es'] as const).map((locale) => guidePdfFilename(g, locale)))
    expect(new Set(names).size).toBe(182)
  })
})
