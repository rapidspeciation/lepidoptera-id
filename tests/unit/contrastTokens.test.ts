import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const TOKENS_CSS = readFileSync(resolve(__dirname, '../../src/styles/tokens.css'), 'utf8')

function extractThemeBlock(css: string, selectorRegex: RegExp): Record<string, string> {
  const m = selectorRegex.exec(css)
  if (!m) throw new Error(`Missing CSS block for ${selectorRegex}`)
  const body = m[1]
  const tokens: Record<string, string> = {}
  const re = /(--[a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{6})\s*;/g
  let match: RegExpExecArray | null
  while ((match = re.exec(body)) !== null) {
    tokens[match[1]] = match[2].toUpperCase()
  }
  return tokens
}

function relativeLuminance(hex: string): number {
  const r = parseInt(hex.slice(1, 3), 16) / 255
  const g = parseInt(hex.slice(3, 5), 16) / 255
  const b = parseInt(hex.slice(5, 7), 16) / 255
  const lin = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
}

function contrastRatio(hexA: string, hexB: string): number {
  const la = relativeLuminance(hexA)
  const lb = relativeLuminance(hexB)
  const lighter = Math.max(la, lb)
  const darker = Math.min(la, lb)
  return (lighter + 0.05) / (darker + 0.05)
}

const BACKGROUNDS = ['--bg-canvas', '--bg-surface', '--bg-recessed'] as const
const TEXT_AND_SEMANTIC = [
  '--ink-primary',
  '--ink-secondary',
  '--ink-muted',
  '--accent-primary',
  '--accent-warm',
  '--semantic-ok',
  '--semantic-warn',
  '--semantic-guide',
  '--semantic-danger',
] as const
const BORDERS_AND_FOCUS = ['--border-subtle', '--border-control', '--focus-ring'] as const
const PROSE_TOKENS = ['--ink-primary', '--ink-secondary'] as const

describe('WCAG 2.1 contrast tokens (all 74 pairs across Light & Dark)', () => {
  const light = extractThemeBlock(TOKENS_CSS, /:root,\s*\[data-theme='light'\]\s*\{([\s\S]*?)\n\}/)
  const dark = extractThemeBlock(TOKENS_CSS, /\[data-theme='dark'\]\s*\{([\s\S]*?)\n\}/)

  it('defines all 17 required palette tokens in both light and dark themes', () => {
    expect(Object.keys(light).length).toBe(17)
    expect(Object.keys(dark).length).toBe(17)
  })

  it('passes all 74 WCAG ratios (>= 4.5:1 text/semantic, >= 3.0:1 borders/focus, >= 7:1 prose)', () => {
    let checked = 0

    for (const [themeName, tokens] of [
      ['light', light],
      ['dark', dark],
    ] as const) {
      for (const fg of TEXT_AND_SEMANTIC) {
        for (const bg of BACKGROUNDS) {
          const ratio = contrastRatio(tokens[fg], tokens[bg])
          expect(ratio, `${themeName} ${fg} (${tokens[fg]}) on ${bg} (${tokens[bg]})`).toBeGreaterThanOrEqual(4.5)
          if ((PROSE_TOKENS as readonly string[]).includes(fg)) {
            expect(ratio, `${themeName} prose ${fg} on ${bg}`).toBeGreaterThanOrEqual(7.0)
          }
          checked++
        }
      }

      for (const border of BORDERS_AND_FOCUS) {
        for (const bg of BACKGROUNDS) {
          const ratio = contrastRatio(tokens[border], tokens[bg])
          expect(ratio, `${themeName} ${border} (${tokens[border]}) on ${bg} (${tokens[bg]})`).toBeGreaterThanOrEqual(
            3.0,
          )
          checked++
        }
      }

      const primaryBtnRatio = contrastRatio(tokens['--accent-primary-ink'], tokens['--accent-primary'])
      expect(primaryBtnRatio, `${themeName} --accent-primary-ink on --accent-primary`).toBeGreaterThanOrEqual(4.5)
      checked++
    }

    // 2 themes * (9 text/semantic * 3 bg + 3 borders/focus * 3 bg + 1 primary button) = 74 ratios
    expect(checked).toBe(74)
  })

  it('keeps caution notes readable on their amber tint, and the tint apart from the page around it', () => {
    for (const tokens of [light, dark]) {
      const tint = tokens['--bg-warn-tint']
      expect(contrastRatio(tokens['--semantic-warn'], tint)).toBeGreaterThanOrEqual(4.5)
      expect(contrastRatio(tokens['--ink-primary'], tint)).toBeGreaterThanOrEqual(7)
      const [r, , b] = [1, 3, 5].map((i) => parseInt(tint.slice(i, i + 2), 16))
      expect(r - b).toBeGreaterThan(20)
    }
  })

  it('keeps check marks readable on solid status badges', () => {
    for (const tokens of [light, dark]) {
      for (const bg of ['--semantic-ok', '--semantic-danger']) {
        expect(contrastRatio(tokens['--accent-primary-ink'], tokens[bg])).toBeGreaterThanOrEqual(4.5)
      }
    }
  })

  it('uses the page background as the browser and splash color in both themes', () => {
    const read = (rel: string) => readFileSync(resolve(__dirname, '../..', rel), 'utf8')
    const manifest = JSON.parse(read('public/manifest.webmanifest'))
    expect(manifest.theme_color.toUpperCase()).toBe(light['--bg-canvas'])
    expect(manifest.background_color.toUpperCase()).toBe(light['--bg-canvas'])
    expect(read('index.html')).toContain(`<meta name="theme-color" content="${light['--bg-canvas']}" />`)
    for (const rel of ['index.html', 'src/lib/appState.ts']) {
      expect(read(rel), rel).toContain(`'${dark['--bg-canvas']}' : '${light['--bg-canvas']}'`)
    }
  })

  it('fills only the main button and thin bars with the solid accent, and never colors a title with the warm accent', () => {
    const root = resolve(__dirname, '../../src')
    const files = (readdirSync(root, { recursive: true }) as string[]).filter((f) => /\.(vue|css)$/.test(f))
    const solid: string[] = []
    for (const file of files) {
      const css = readFileSync(resolve(root, file), 'utf8').split(/<style[^>]*>/).slice(file.endsWith('.vue') ? 1 : 0).join('')
      for (const [, selector, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        const name = selector.replace(/\/\*[\s\S]*?\*\//g, '').trim()
        if (/background(-color)?:\s*var\(--accent-primary\)/.test(body)) solid.push(name)
        if (/title|wordmark|heading/.test(name)) expect(body, `${file} ${name}`).not.toContain('--accent-warm')
      }
    }
    expect(solid.sort()).toEqual([
      '.btn--primary',
      '.desktop-nav__link.is-active::after',
      '.mobile-nav-btn.is-active::before',
      '.prob-fill',
      '.progress-fill',
      '.storage-meter__fill',
    ])
  })
})
