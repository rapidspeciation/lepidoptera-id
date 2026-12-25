import { computed, ref } from 'vue'
import { en } from './en'
import { es } from './es'

export type Locale = 'en' | 'es'

const LOCALE_KEY = 'lep-id:locale'
const DICTS = { en, es } as const

function detectInitialLocale(): Locale {
  try {
    const saved = typeof localStorage !== 'undefined' ? localStorage.getItem(LOCALE_KEY) : null
    if (saved === 'en' || saved === 'es') return saved
  } catch {
    /* ignore */
  }
  const nav = typeof navigator !== 'undefined' ? (navigator.language || 'en').toLowerCase() : 'en'
  return nav.startsWith('es') ? 'es' : 'en'
}

export const currentLocale = ref<Locale>(detectInitialLocale())

export function setLocale(loc: Locale): void {
  currentLocale.value = loc
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(LOCALE_KEY, loc)
    if (typeof document !== 'undefined') document.documentElement.lang = loc
  } catch {
    /* ignore */
  }
}

function resolvePath(dict: Record<string, unknown>, key: string): string {
  const parts = key.split('.')
  let cur: unknown = dict
  for (const part of parts) {
    if (cur && typeof cur === 'object' && part in (cur as Record<string, unknown>)) {
      cur = (cur as Record<string, unknown>)[part]
    } else {
      return key
    }
  }
  return typeof cur === 'string' ? cur : key
}

export function translate(
  key: string,
  params?: Record<string, string | number>,
  locale: Locale = currentLocale.value,
): string {
  const raw = resolvePath(DICTS[locale] as unknown as Record<string, unknown>, key)
  if (!params) return raw
  return raw.replace(/\{(\w+)\}/g, (_, k) => (k in params ? String(params[k]) : `{${k}}`))
}

/** Format bytes strictly in decimal MB (`bytes / 1_000_000`, 1 decimal place, localized). */
export function formatDecimalMb(
  bytes: number,
  locale: Locale = currentLocale.value,
  approx = false,
): string {
  const mb = Math.max(0, bytes) / 1_000_000
  const formatted = new Intl.NumberFormat(locale === 'es' ? 'es-EC' : 'en-US', {
    minimumFractionDigits: mb >= 100 ? 0 : 1,
    maximumFractionDigits: 1,
  }).format(mb)
  return `${approx ? '≈' : ''}${formatted} MB`
}

export function formatCount(n: number, locale: Locale = currentLocale.value): string {
  return new Intl.NumberFormat(locale === 'es' ? 'es-EC' : 'en-US').format(n)
}

/**
 * Format probability share as localized percentage:
 * - Calibrated (Slot 1 Full/Server): uses `<1%` and `>99%` bounds.
 * - Uncalibrated (Fast student): uses `<1%` floor and caps at `99%` (never prints `>99%`!).
 */
export function formatPercent(
  p: number,
  locale: Locale = currentLocale.value,
  opts: { calibrated?: boolean } = {},
): string {
  if (!Number.isFinite(p)) return ''
  const sp = locale === 'es' ? '\u00a0%' : '%'
  if (p > 0 && p < 0.005) return `<1${sp}`
  if (opts.calibrated) {
    if (p >= 0.995) return `>99${sp}`
    return `${Math.round(p * 100)}${sp}`
  }
  const rounded = Math.min(99, Math.round(p * 100))
  return `${rounded}${sp}`
}

export function useI18n() {
  const locale = computed({
    get: () => currentLocale.value,
    set: (v: Locale) => setLocale(v),
  })
  const t = (key: string, params?: Record<string, string | number>) =>
    translate(key, params, currentLocale.value)
  const fmtMb = (bytes: number, approx = false) =>
    formatDecimalMb(bytes, currentLocale.value, approx)
  const fmtPct = (p: number, calibrated = false) =>
    formatPercent(p, currentLocale.value, { calibrated })
  const fmtNum = (n: number) => formatCount(n, currentLocale.value)
  return { locale, setLocale, t, fmtMb, fmtPct, fmtNum }
}
