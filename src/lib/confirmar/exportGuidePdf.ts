/** Builds a guide's PDF on the device and downloads it or hands it to the system share sheet. */
import { jpegToPdf, toSafeAscii } from './jpegToPdf'
import { GUIDE_KICKER, type GuideLocale, type NativeGuide } from './nativeGuides'
import { renderGuideJpeg, type RenderedGuide } from './renderGuideCanvas'

export type ExportMode = 'download' | 'share'

/** A finished file, with the message that goes with it. */
export interface PreparedPdf {
  file: File
  title: string
  text: string
}

export type ShareOutcome = 'shared' | 'dismissed' | 'needs_tap' | 'failed'

export type ExportResult =
  | { ok: true; outcome: 'downloaded' | 'shared' | 'dismissed'; filename: string }
  /** The tap expired while the PDF was drawn, so sharing needs a new one. */
  | { ok: true; outcome: 'needs_tap'; filename: string; prepared: PreparedPdf }
  /** `offline_uncached`: the step panels are neither saved nor reachable. */
  | { ok: false; code: 'offline_uncached' | 'failed' }

export interface ExportDeps {
  online: boolean
  isGuideCached: (cardId: string) => Promise<boolean>
  render?: (guide: NativeGuide, locale: GuideLocale) => Promise<RenderedGuide>
}

const slug = (text: string) =>
  toSafeAscii(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')

export function guidePdfFilename(guide: Pick<NativeGuide, 'taxonA' | 'taxonB'>, locale: GuideLocale): string {
  return `confirmar-${slug(guide.taxonA)}-vs-${slug(guide.taxonB)}-${locale}.pdf`
}

/** Whether this device can share PDF files, for example to WhatsApp on a phone. */
export function canSharePdf(): boolean {
  try {
    if (typeof navigator === 'undefined' || typeof navigator.share !== 'function') return false
    const probe = new File(['%PDF-1.4'], 'guide.pdf', { type: 'application/pdf' })
    return navigator.canShare?.({ files: [probe] }) ?? false
  } catch {
    return false
  }
}

/** Opens the share sheet. Browsers allow it only shortly after a tap. */
export async function sharePreparedPdf({ file, title, text }: PreparedPdf): Promise<ShareOutcome> {
  try {
    await navigator.share({ files: [file], title, text })
    return 'shared'
  } catch (err) {
    const name = (err as Error)?.name
    if (name === 'AbortError') return 'dismissed'
    if (name === 'NotAllowedError') return 'needs_tap'
    console.warn('Sharing the guide PDF failed', err)
    return 'failed'
  }
}

export function downloadFile(file: File): void {
  const url = URL.createObjectURL(file)
  const link = document.createElement('a')
  link.href = url
  link.download = file.name
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

export async function exportGuidePdf(
  guide: NativeGuide,
  locale: GuideLocale,
  mode: ExportMode,
  deps: ExportDeps,
): Promise<ExportResult> {
  if (!deps.online && !(await deps.isGuideCached(guide.cardId).catch(() => false))) {
    return { ok: false, code: 'offline_uncached' }
  }
  const filename = guidePdfFilename(guide, locale)
  const title = `${guide.taxonA} vs. ${guide.taxonB}`
  try {
    const { jpeg, width, height } = await (deps.render ?? renderGuideJpeg)(guide, locale)
    const pdf = jpegToPdf(jpeg, width, height, { title, creator: 'Lepidoptera ID' })
    const file = new File([pdf as BlobPart], filename, { type: 'application/pdf' })
    if (mode === 'share' && navigator.canShare?.({ files: [file] })) {
      const prepared = { file, title, text: `${GUIDE_KICKER[locale]}: ${title}` }
      const outcome = await sharePreparedPdf(prepared)
      if (outcome === 'needs_tap') return { ok: true, outcome, filename, prepared }
      if (outcome !== 'failed') return { ok: true, outcome, filename }
      // The share sheet itself is broken: the file is still delivered.
    }
    downloadFile(file)
    return { ok: true, outcome: 'downloaded', filename }
  } catch (err) {
    console.warn('Guide PDF export failed', err)
    return { ok: false, code: 'failed' }
  }
}
