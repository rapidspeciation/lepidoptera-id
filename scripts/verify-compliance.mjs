#!/usr/bin/env node
/**
 * Release compliance, PII, secret & asset gate for Lepidoptera ID:
 * 1. Fails immediately if any git-tracked file starts with `.work/` or is a tracked `.env` file.
 * 2. Scans git-tracked paths & contents, public/, and dist/ (if present) — decompressing `.gz` & `.br` — for:
 *    - Museum CAM IDs (`/CAM[\s_-]?\d{5,7}/i`, no trailing word boundary) across tracked, public/, dist/
 *    - Additional museum voucher IDs (`CAM|IKIAM|MECN|QCAZ|NHMUK|BMNH|FLMNH`) in public/ & dist/
 *    - Secrets & private keys (`ghp_`, `github_pat_`, `hf_`, `sk-`, `AIza`, `AKIA`, `xox*`, PEM private keys)
 *    - Personal emails (allowlisting `users.noreply.github.com` and license files)
 *    - Private local paths (`/home/<user>/`, `/Users/<user>/`, `/mnt/[cd]/`)
 *    - Private Tailnet domains, internal hostnames (`claudeclaw`, `franz-gpdwin4`), and CGNAT IPs (`100.64.0.0/10`)
 * 3. Allowlists reviewed image assets across all image extensions (while allowing `.gz`/`.br` transport
 *    sidecars for non-image text/data assets in dist/) and rejects EXIF/XMP/GPS metadata in shipped images.
 * 4. Audits structured JSON files in `public/data/` and `public/curate/` (and in `dist/`) for raw GPS/collector keys
 *    (`decimalLatitude`, `decimalLongitude`, `recordedBy`, `collector`, `catalogNumber`) and verifies
 *    every asset in `field_exemplars.json` has an allowlisted CC/PD license, valid licenseUrl,
 *    non-empty attribution, sourceUrl, and `inaturalist-open-data.s3.amazonaws.com` URLs.
 * 5. Verifies exact SHA-256 of `DINOv3-LICENSE.txt` and mandatory `"Built with DINOv3."` notice in
 *    `THIRD-PARTY.txt` AND (when `dist/` exists) in at least one compiled `dist/assets/*.js` or `dist/index.html`.
 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, dirname, extname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'

const __dirname = dirname(fileURLToPath(import.meta.url))
export const ROOT = resolve(__dirname, '..')

export const CAM_ID_REGEX = /CAM[\s_-]?\d{5,7}/i
export const VOUCHER_ID_REGEX = /(?:CAM|IKIAM|MECN|QCAZ|NHMUK|BMNH|FLMNH)[\s_-]?\d{5,7}/i
export const EXPECTED_DINOV3_SHA256 =
  '25d122eb8f5b880fd23c736fb6ea8018ee45c12237e00b8a86d14c653904999e'

export const IMAGE_EXTENSIONS = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.avif',
  '.gif',
  '.bmp',
  '.tiff',
  '.tif',
])

const ALLOWED_STATIC_ICONS = new Set([
  'icons/favicon-32.png',
  'icons/favicon-48.png',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/icon-maskable-512.png',
  'icons/apple-touch-icon.png',
])

export const SECRET_PATTERNS = [
  { name: 'github_pat_classic', regex: /\bghp_[A-Za-z0-9]{20,}\b/ },
  { name: 'github_pat_fine', regex: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { name: 'huggingface_token', regex: /\bhf_[A-Za-z0-9]{20,}\b/ },
  { name: 'openai_sk_key', regex: /\bsk-[A-Za-z0-9]{20,}\b/ },
  { name: 'google_api_key', regex: /\bAIza[0-9A-Za-z_-]{30,}\b/ },
  { name: 'aws_access_key', regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'slack_token', regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/ },
  { name: 'private_key_block', regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
]

export const PERSONAL_EMAIL_REGEX =
  /\b[A-Za-z0-9._%+-]+@(?:gmail\.com|estud\.usfq\.edu\.ec|usfq\.edu\.ec|sanger\.ac\.uk|outlook\.com|hotmail\.com|yahoo\.com|live\.com|icloud\.com|proton\.me|protonmail\.com)\b/gi

export const LOCAL_PATH_REGEX = /\/home\/[a-z0-9_.-]+\/|\/Users\/[A-Za-z0-9_.-]+\/|\/mnt\/[cd]\//

export const INFRA_HOST_PATTERNS = [
  { name: 'tailnet_host', regex: /\b[a-z0-9-]+\.tail[a-z0-9]+\.ts\.net\b/i },
  { name: 'internal_host', regex: /\b(?:claudeclaw|franz-gpdwin4)\b/i },
  { name: 'cgnat_ip', regex: /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+\b/ },
]

export const IMAGE_METADATA_MARKERS = [
  'Exif\0\0',
  'GPSInfo',
  'GPSLatitude',
  'http://ns.adobe.com/xap/',
]

export const FORBIDDEN_JSON_KEYS = new Set([
  'decimalLatitude',
  'decimalLongitude',
  'recordedBy',
  'collector',
  'catalogNumber',
])

export const ALLOWED_EXEMPLAR_LICENSES = new Set([
  'CC-BY',
  'CC-BY-SA',
  'CC-BY-NC',
  'CC-BY-NC-SA',
  'CC-BY-ND',
  'CC-BY-NC-ND',
  'CC0',
  'PD',
])

export function hasCamId(input) {
  return CAM_ID_REGEX.test(String(input || ''))
}

export function isTrackedWorkPath(relPath) {
  const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '')
  return norm === '.work' || norm.startsWith('.work/')
}

export function isForbiddenEnvFile(relPath) {
  const norm = String(relPath || '').replace(/\\/g, '/')
  const base = basename(norm).toLowerCase()
  if (base === '.env') return true
  if (!base.startsWith('.env.')) return false
  if (/^\.env\.(example|sample|template|dist)$/i.test(base)) return false
  return true
}

export function isLicenseFile(relPath) {
  const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '')
  const base = basename(norm)
  return (
    /^LICENSE(?:\..+)?$/i.test(base) ||
    /(?:^|\/)licenses\//i.test(norm)
  )
}

export function decompressBuffer(buf, filePath = '') {
  const lower = String(filePath || '').toLowerCase()
  try {
    if (lower.endsWith('.gz')) {
      return gunzipSync(buf)
    }
    if (lower.endsWith('.br')) {
      return brotliDecompressSync(buf)
    }
  } catch {
    // If file is already plain or non-standard, fall back to raw buffer scan
  }
  return buf
}

export function scanBufferForCam(buf, filePath = '') {
  const hits = []
  if (hasCamId(filePath)) {
    hits.push({ filePath, where: 'path', match: String(filePath).match(CAM_ID_REGEX)?.[0] || '' })
  }
  const data = decompressBuffer(buf, filePath)
  // Latin-1 decode preserves every ASCII byte in both UTF-8 text and binary/EXIF/XMP chunks
  const text = data.toString('latin1')
  const m = text.match(CAM_ID_REGEX)
  if (m) {
    hits.push({ filePath, where: 'content', match: m[0] })
  }
  return hits
}

export function scanBufferForVouchers(buf, filePath = '', decodedText = null) {
  const hits = []
  const pathMatch = String(filePath || '').match(VOUCHER_ID_REGEX)
  if (pathMatch) {
    hits.push({ filePath, where: 'path', match: pathMatch[0] })
  }
  const text = decodedText ?? decompressBuffer(buf, filePath).toString('latin1')
  const m = text.match(VOUCHER_ID_REGEX)
  if (m) {
    hits.push({ filePath, where: 'content', match: m[0] })
  }
  return hits
}

export function scanBufferForSecrets(buf, filePath = '', decodedText = null) {
  const hits = []
  const text = decodedText ?? decompressBuffer(buf, filePath).toString('latin1')
  for (const { name, regex } of SECRET_PATTERNS) {
    const m = text.match(regex)
    if (m) {
      hits.push({ filePath, rule: name, match: `${m[0].slice(0, 12)}...` })
    }
  }
  return hits
}

export function scanBufferForEmails(buf, filePath = '', decodedText = null) {
  if (isLicenseFile(filePath)) return []
  const hits = []
  const text = decodedText ?? decompressBuffer(buf, filePath).toString('latin1')
  const re = new RegExp(PERSONAL_EMAIL_REGEX.source, 'gi')
  let m
  while ((m = re.exec(text)) !== null) {
    const email = m[0]
    if (/users\.noreply\.github\.com$/i.test(email)) continue
    hits.push({ filePath, match: email })
    break
  }
  return hits
}

export function scanBufferForLocalPaths(buf, filePath = '', decodedText = null) {
  const hits = []
  const text = decodedText ?? decompressBuffer(buf, filePath).toString('latin1')
  const m = text.match(LOCAL_PATH_REGEX)
  if (m) {
    hits.push({ filePath, match: m[0] })
  }
  return hits
}

export function scanBufferForInfraHosts(buf, filePath = '', decodedText = null) {
  const hits = []
  const text = decodedText ?? decompressBuffer(buf, filePath).toString('latin1')
  for (const { name, regex } of INFRA_HOST_PATTERNS) {
    const m = text.match(regex)
    if (m) {
      hits.push({ filePath, rule: name, match: m[0] })
    }
  }
  return hits
}

export function scanImageBufferForMetadata(buf, filePath = '') {
  const hits = []
  const text = buf.toString('latin1')
  for (const marker of IMAGE_METADATA_MARKERS) {
    if (text.includes(marker)) {
      hits.push({ filePath, marker: marker.replace(/\0/g, '\\0') })
    }
  }
  return hits
}

export function scanJsonDataPrivacy(value, filePath = '') {
  const hits = []
  const stack = [{ node: value, path: '$' }]
  while (stack.length > 0) {
    const { node, path } = stack.pop()
    if (!node || typeof node !== 'object') continue
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        if (node[i] && typeof node[i] === 'object') {
          stack.push({ node: node[i], path: `${path}[${i}]` })
        }
      }
      continue
    }
    for (const [key, child] of Object.entries(node)) {
      if (FORBIDDEN_JSON_KEYS.has(key)) {
        hits.push({ filePath, key, path: `${path}.${key}` })
      }
      if (child && typeof child === 'object') {
        stack.push({ node: child, path: `${path}.${key}` })
      }
    }
  }
  return hits
}

export function validateFieldExemplarsDoc(doc, filePath = 'public/data/field_exemplars.json') {
  const errors = []
  if (!doc || typeof doc !== 'object' || !doc.assets || typeof doc.assets !== 'object') {
    return [`${filePath}: missing assets map`]
  }
  const entries = Object.entries(doc.assets)
  if (entries.length === 0) {
    return [`${filePath}: assets map is empty`]
  }
  for (const [id, asset] of entries) {
    if (!asset || typeof asset !== 'object') {
      errors.push(`${filePath}: asset ${id} is not an object`)
      continue
    }
    if (!ALLOWED_EXEMPLAR_LICENSES.has(String(asset.license || ''))) {
      errors.push(`${filePath}: asset ${id} has non-allowlisted license "${asset.license}"`)
    }
    if (
      typeof asset.licenseUrl !== 'string' ||
      !/^https:\/\/creativecommons\.org\/(licenses|publicdomain)\//.test(asset.licenseUrl)
    ) {
      errors.push(`${filePath}: asset ${id} has invalid licenseUrl "${asset.licenseUrl}"`)
    }
    if (typeof asset.attribution !== 'string' || asset.attribution.trim().length === 0) {
      errors.push(`${filePath}: asset ${id} missing non-empty attribution`)
    }
    if (typeof asset.sourceUrl !== 'string' || !asset.sourceUrl.startsWith('https://')) {
      errors.push(`${filePath}: asset ${id} has invalid sourceUrl "${asset.sourceUrl}"`)
    }
    const smallOk =
      typeof asset.smallUrl === 'string' &&
      asset.smallUrl.startsWith('https://inaturalist-open-data.s3.amazonaws.com/')
    const mediumOk =
      typeof asset.mediumUrl === 'string' &&
      asset.mediumUrl.startsWith('https://inaturalist-open-data.s3.amazonaws.com/')
    if (!smallOk || !mediumOk) {
      errors.push(
        `${filePath}: asset ${id} URLs must use https://inaturalist-open-data.s3.amazonaws.com/`,
      )
    }
  }
  return errors
}

export function buildImageAllowlist(rootDir) {
  const allowed = new Set(ALLOWED_STATIC_ICONS)
  const guidesPath = join(rootDir, 'confirmar/confirmar_native_guides.json')
  if (existsSync(guidesPath)) {
    const doc = JSON.parse(readFileSync(guidesPath, 'utf8'))
    for (const guide of Object.values(doc.guides || {})) {
      const paths = [guide.thumb?.path, ...(guide.steps || []).flatMap((s) => (s.panels || []).map((p) => p.path))]
      for (const path of paths) {
        if (/^confirmar\/(?:panels|thumbs)\/[a-z0-9_]+\.webp$/.test(path || '')) allowed.add(path)
      }
    }
  }
  const museumIdxPath = join(rootDir, 'data/museum_wings/index.json')
  if (existsSync(museumIdxPath)) {
    const idx = JSON.parse(readFileSync(museumIdxPath, 'utf8'))
    for (const list of Object.values(idx.taxa || {})) {
      for (const item of list) {
        if (item?.file) allowed.add(`data/museum_wings/${item.file}`)
      }
    }
  }
  return allowed
}

/**
 * Photographers and licenses reviewed for each field-photo guide. A credit that disappears from both
 * languages at once, or a license that silently changes, is only visible against this list.
 */
const REVIEWED_PHOTO_CREDITS = {
  w3b_01: ['@rogerritt CC BY', '@desertnaturalist CC BY'],
  w3b_05: ['@birdingjulia CC BY', '@rogerritt CC BY', '@danielmesa1 CC BY'],
  w3b_08: ['@rogerritt CC BY', '@desertnaturalist CC BY', '@yoannisd CC BY', '@yeny1 CC BY'],
  w3b_09: ['@rogerritt CC BY', '@eneas_jr CC BY-SA', '@demianhiss CC BY'],
  w3b_11: ['@pbedell CC BY-SA', '@yeny1 CC BY', '@rogerritt CC BY'],
  w3b_12: ['@desertnaturalist CC BY', '@jackieriley CC BY', '@adrien_jailloux CC BY', '@yeny1 CC BY'],
  w3b_13: ['@rogerritt CC BY', '@desertnaturalist CC BY', '@judygva CC BY-SA'],
  w3b_16: ['@desertnaturalist CC BY', '@phoekman CC BY'],
  w5_02: ['@yeny1 CC BY'],
  w5_05: ['@quilicotriste CC BY'],
  w5_06: ['@quilicotriste CC BY', '@desertnaturalist CC BY'],
  w5_10: ['@luiz_loureiro CC BY', '@desertnaturalist CC BY'],
  w8b_04: ['@tommy_andriollo CC BY', '@rogerritt CC BY', '@desertnaturalist CC BY'],
  w8f_02: ['@desertnaturalist CC BY', '@rogerritt CC BY', '@jonathan_ramos_a_ CC BY', '@yeny1 CC BY'],
  w8f_03: ['@desertnaturalist CC BY', '@helio-lourencini CC BY', '@yeny1 CC BY'],
  w8f_04: ['@rogerritt CC BY', '@desertnaturalist CC BY', '@russnamitz CC0', '@swhitebread CC BY'],
  w8f_05: ['@desertnaturalist CC BY', '@portioid CC BY'],
}
/** For a guide added later, until its credits are reviewed and listed above. */
const MIN_PHOTO_CREDITS = 2

const PHOTO_CREDIT = /^@[\w.-]+ \(iNaturalist, (?:CC0|CC BY|CC BY-SA)\)$/
const CARD_LICENSE = /^(?:Card|Ficha)\s+(CC.*)$/i
const ALLOWED_CARD_LICENSES = new Set(['CC0', 'CC BY', 'CC BY-SA'])

/** Checks the "Photos: @a (iNaturalist, CC BY) · … · Card CC BY-SA" line of a field-photo guide in both languages. */
function checkFieldCredits(id, guide, label) {
  const errors = []
  const read = (loc) => {
    const parts = (guide[loc]?.footer || '').replace(/^\s*(?:Photos|Fotos):\s*/, '').split('·').map((s) => s.trim())
    const card = parts.length > 1 ? parts[parts.length - 1].match(CARD_LICENSE) : null
    if (card) parts.pop()
    for (const part of parts) {
      if (!PHOTO_CREDIT.test(part)) {
        errors.push(`Missing iNaturalist CC attribution in ${label} guide ${id} (${loc}): "${part}"`)
      }
    }
    return { credits: parts.map((s) => s.replace(/^(@[\w.-]+) \(iNaturalist, (.+)\)$/, '$1 $2')), card: card?.[1] ?? null }
  }
  const en = read('en')
  const es = read('es')
  if (errors.length) return errors

  if (en.credits.join() !== es.credits.join() || en.card !== es.card) {
    errors.push(`Photo credits differ between EN and ES in ${label} guide ${id}`)
  }
  const reviewed = Object.hasOwn(REVIEWED_PHOTO_CREDITS, id) ? REVIEWED_PHOTO_CREDITS[id] : null
  for (const [loc, { credits, card }] of [['en', en], ['es', es]]) {
    if (reviewed ? credits.join() !== reviewed.join() : credits.length < MIN_PHOTO_CREDITS) {
      errors.push(`Photo credits differ from the reviewed ones in ${label} guide ${id} (${loc}): ${credits.length} listed, ${reviewed?.length ?? `at least ${MIN_PHOTO_CREDITS}`} expected`)
    }
    // ShareAlike passes on to the guide made from the photo.
    if (credits.some((c) => c.endsWith(' CC BY-SA')) !== (card === 'CC BY-SA')) {
      errors.push(`ShareAlike photos and card license disagree in ${label} guide ${id} (${loc})`)
    }
  }
  return errors
}

/** Every active Confirmar card has a complete, credited bilingual guide whose images are the reviewed files. */
export function checkConfirmarGuides(rootDir, label = 'public') {
  const errors = []
  const guidesPath = join(rootDir, 'confirmar/confirmar_native_guides.json')
  const manifestPath = join(rootDir, 'confirmar/confirmar_visual_manifest.json')
  if (!existsSync(guidesPath) || !existsSync(manifestPath)) {
    return [`Missing Confirmar guides or manifest in ${label}/confirmar/`]
  }
  const text = readFileSync(guidesPath, 'utf8')
  const guides = JSON.parse(text).guides || {}
  const voucher = text.match(VOUCHER_ID_REGEX)
  if (voucher) errors.push(`Specimen ID in ${label} Confirmar guides: ${voucher[0]}`)

  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const active = Object.values(manifest.pairs || {})
    .flatMap((pair) => pair.routes || [])
    .filter((route) => route.status === 'active' && route.card_id)
    .map((route) => route.card_id)
  for (const id of active) if (!guides[id]) errors.push(`Missing Confirmar guide in ${label}: ${id}`)
  for (const id of Object.keys(guides)) if (!active.includes(id)) errors.push(`Confirmar guide without an active card in ${label}: ${id}`)

  for (const [id, guide] of Object.entries(guides)) {
    for (const loc of ['en', 'es']) {
      const footer = guide[loc]?.footer?.trim() || ''
      if (!footer) errors.push(`Missing photo credit in ${label} guide ${id} (${loc})`)
      for (const part of footer.split('·')) {
        const license = part.trim().match(CARD_LICENSE)?.[1]
        if (license && !ALLOWED_CARD_LICENSES.has(license)) {
          errors.push(`Unsupported card license in ${label} guide ${id} (${loc}): "${license}"`)
        }
      }
    }
    // Under another layout, the reviewed credits below would never be checked.
    if (Object.hasOwn(REVIEWED_PHOTO_CREDITS, id) && guide.layoutKind !== 'field_cc') {
      errors.push(`Reviewed field-photo guide ${id} in ${label} is labelled "${guide.layoutKind}" instead of "field_cc"`)
    }
    if (guide.layoutKind === 'field_cc' && guide.en?.footer?.trim() && guide.es?.footer?.trim()) {
      errors.push(...checkFieldCredits(id, guide, label))
    }
    for (const image of [guide.thumb, ...(guide.steps || []).flatMap((step) => step.panels || [])]) {
      const full = join(rootDir, image?.path || '')
      if (!image?.path || !existsSync(full)) {
        errors.push(`Missing Confirmar image in ${label}: ${image?.path || id}`)
        continue
      }
      const buf = readFileSync(full)
      if (createHash('sha256').update(buf).digest('hex') !== image.sha256) errors.push(`Confirmar image differs from its reviewed file in ${label}: ${image.path}`)
      for (const hit of scanImageBufferForMetadata(buf, image.path)) errors.push(`Forbidden image metadata (${hit.marker}) in ${label}/${hit.filePath}`)
    }
  }
  return errors
}

export function isAllowedImagePath(relPath, allowlist) {
  const p = relPath.replace(/\\/g, '/').replace(/^\/+/, '')
  const lower = p.toLowerCase()
  // Allow `.gz`/`.br` transport sidecars for non-image text/data assets (e.g. `.js.gz`, `.json.gz`),
  // while still validating the inner path if someone compresses an image asset.
  if (lower.endsWith('.gz') || lower.endsWith('.br')) {
    const inner = p.replace(/\.(gz|br)$/i, '')
    const innerExt = extname(inner).toLowerCase()
    if (!IMAGE_EXTENSIONS.has(innerExt)) return true
    if (hasCamId(inner)) return false
    return allowlist.has(inner)
  }
  const ext = extname(p).toLowerCase()
  if (!IMAGE_EXTENSIONS.has(ext)) return true
  if (hasCamId(p)) return false
  return allowlist.has(p)
}

export function checkDistDinov3Notice(distDir) {
  const errors = []
  const distThirdParty = join(distDir, 'licenses/THIRD-PARTY.txt')
  if (!existsSync(distThirdParty)) {
    errors.push('Built dist/ missing dist/licenses/THIRD-PARTY.txt')
  } else {
    const txt = readFileSync(distThirdParty, 'utf8')
    if (!txt.includes('Built with DINOv3.')) {
      errors.push('dist/licenses/THIRD-PARTY.txt missing mandatory "Built with DINOv3." notice')
    }
  }

  const distDinoLicense = join(distDir, 'licenses/DINOv3-LICENSE.txt')
  if (!existsSync(distDinoLicense)) {
    errors.push('Built dist/ missing dist/licenses/DINOv3-LICENSE.txt')
  } else {
    const actualSha = createHash('sha256').update(readFileSync(distDinoLicense)).digest('hex')
    if (actualSha !== EXPECTED_DINOV3_SHA256) {
      errors.push(
        `dist/licenses/DINOv3-LICENSE.txt SHA-256 mismatch: expected ${EXPECTED_DINOV3_SHA256}, got ${actualSha}`,
      )
    }
  }

  const distFiles = walkFiles(distDir)
  const uiBundleFiles = distFiles.filter((f) => {
    const rel = relative(distDir, f).replace(/\\/g, '/')
    return (
      /^index\.html(?:\.(?:gz|br))?$/i.test(rel) ||
      /^assets\/[^/]+\.(?:m?js)(?:\.(?:gz|br))?$/i.test(rel)
    )
  })
  const uiNoticeFound = uiBundleFiles.some((f) =>
    decompressBuffer(readFileSync(f), f).toString('utf8').includes('Built with DINOv3.'),
  )
  if (!uiNoticeFound) {
    errors.push(
      'Built dist/ missing mandatory "Built with DINOv3." notice in compiled dist/assets/*.js or dist/index.html',
    )
  }
  return errors
}

function walkFiles(dir, out = []) {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === '.git' || entry === '.work') continue
    const full = join(dir, entry)
    const st = statSync(full)
    if (st.isDirectory()) walkFiles(full, out)
    else out.push(full)
  }
  return out
}

/** Throws when Git cannot list anything: an unread inventory must never look like a clean one. */
function listTrackedFiles(repoRoot) {
  const out = execFileSync('git', ['-C', repoRoot, 'ls-files', '-z'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  const files = out.split('\0').filter(Boolean)
  if (!files.length) throw new Error('git ls-files returned no tracked files')
  return files
}

/**
 * Scan every line ever added on any branch, remote branch or tag for private hosts and local paths.
 * The normal check only sees current files, but publishing the repo publishes its history too.
 */
export function scanGitHistory(repoRoot = ROOT) {
  const out = execFileSync(
    'git',
    ['-C', repoRoot, '-c', 'core.quotePath=false', 'log', '--branches', '--remotes', '--tags',
      '-p', '-m', '--no-color', '--no-ext-diff', '--no-renames', '--unified=0', '--format=%x01%H%n%B'],
    { encoding: 'latin1', maxBuffer: 1024 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  const errors = []
  let commits = 0
  for (const chunk of out.split('\x01').slice(1)) {
    commits++
    const [head, ...diffs] = chunk.split(/^diff --git /m)
    const commit = head.slice(0, 10)
    const parts = [['commit message', head.slice(head.indexOf('\n') + 1)]]
    for (const diff of diffs) {
      const file = diff.match(/^\+\+\+ b\/(.+)$/m)?.[1]?.trim()
      if (!file || isSelfComplianceFile(file)) continue
      parts.push([file, diff.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++ ')).join('\n')])
    }
    for (const [file, text] of parts) {
      for (const hit of [
        ...scanBufferForInfraHosts(null, file, text).map((h) => ({ ...h, what: `Private infra/host (${h.rule})` })),
        ...scanBufferForLocalPaths(null, file, text).map((h) => ({ ...h, what: 'Private local path' })),
      ]) {
        errors.push(`${hit.what} in git history: ${commit} ${file} (${hit.match})`)
      }
    }
  }
  if (!commits) throw new Error('git log returned no commits')
  return { ok: errors.length === 0, errors, commits }
}

function isSelfComplianceFile(rel) {
  const norm = rel.replace(/\\/g, '/')
  return norm === 'tests/unit/verifyCompliance.test.ts' || norm === 'scripts/verify-compliance.mjs'
}

export function isDataJsonFile(rel) {
  const norm = rel.replace(/\\/g, '/')
  return /^(?:data|curate)\/.+\.json(?:\.(?:gz|br))?$/i.test(norm)
}

function runCommonContentScans(buf, displayPath, scopeLabel, errors, opts = {}) {
  const data = decompressBuffer(buf, displayPath)
  const text = data.toString('latin1')

  if (hasCamId(displayPath)) {
    errors.push(`CAM ID hit in ${scopeLabel} path: ${displayPath} (${displayPath.match(CAM_ID_REGEX)?.[0] || ''})`)
  }
  const camMatch = text.match(CAM_ID_REGEX)
  if (camMatch) {
    errors.push(`CAM ID hit in ${scopeLabel} content: ${displayPath} (${camMatch[0]})`)
  }
  if (opts.checkVouchers) {
    for (const hit of scanBufferForVouchers(buf, displayPath, text)) {
      // Avoid double-reporting pure CAM hits already reported above
      if (!CAM_ID_REGEX.test(hit.match)) {
        errors.push(`Museum voucher ID hit in ${scopeLabel} ${hit.where}: ${hit.filePath} (${hit.match})`)
      }
    }
  }
  for (const hit of scanBufferForSecrets(buf, displayPath, text)) {
    errors.push(`Secret (${hit.rule}) hit in ${scopeLabel}: ${hit.filePath} (${hit.match})`)
  }
  for (const hit of scanBufferForEmails(buf, displayPath, text)) {
    errors.push(`Personal email hit in ${scopeLabel}: ${hit.filePath} (${hit.match})`)
  }
  for (const hit of scanBufferForLocalPaths(buf, displayPath, text)) {
    errors.push(`Private local path hit in ${scopeLabel}: ${hit.filePath} (${hit.match})`)
  }
  for (const hit of scanBufferForInfraHosts(buf, displayPath, text)) {
    errors.push(`Private infra/host (${hit.rule}) hit in ${scopeLabel}: ${hit.filePath} (${hit.match})`)
  }
}

function scanDataJsonBuffer(buf, rel, prefix, errors) {
  const displayPath = `${prefix}/${rel}`
  let parsed
  try {
    parsed = JSON.parse(decompressBuffer(buf, displayPath).toString('utf8'))
  } catch (err) {
    errors.push(`Invalid JSON in ${displayPath}: ${err instanceof Error ? err.message : String(err)}`)
    return
  }
  for (const hit of scanJsonDataPrivacy(parsed, displayPath)) {
    errors.push(`Forbidden GPS/collector JSON key "${hit.key}" in ${displayPath} at ${hit.path}`)
  }
  if (rel === 'data/field_exemplars.json' || rel === 'data/field_exemplars.json.gz') {
    for (const err of validateFieldExemplarsDoc(parsed, displayPath)) {
      errors.push(err)
    }
  }
}

export function verifyCompliance(repoRoot = ROOT) {
  const errors = []
  const stats = {
    trackedScanned: 0,
    publicScanned: 0,
    distScanned: 0,
    imagesVerified: 0,
    jsonDataVerified: 0,
  }

  const publicDir = join(repoRoot, 'public')
  const distDir = join(repoRoot, 'dist')
  const publicAllowlist = buildImageAllowlist(publicDir)

  // 1. Scan git-tracked files
  let tracked
  try {
    tracked = listTrackedFiles(repoRoot)
  } catch (err) {
    errors.push(`Cannot list git-tracked files, so nothing was verified: ${err instanceof Error ? err.message : String(err)}`)
    return { ok: false, errors, stats }
  }
  for (const rel of tracked) {
    if (isTrackedWorkPath(rel)) {
      errors.push(`Tracked .work/ artifact is forbidden: ${rel}`)
      continue
    }
    if (isForbiddenEnvFile(rel)) {
      errors.push(`Tracked .env file is forbidden: ${rel}`)
    }
    const full = join(repoRoot, rel)
    if (!existsSync(full) || statSync(full).isDirectory()) continue
    stats.trackedScanned++
    if (isSelfComplianceFile(rel)) continue
    const buf = readFileSync(full)
    runCommonContentScans(buf, rel, 'tracked', errors, { checkVouchers: false })
    const ext = extname(rel).toLowerCase()
    if (IMAGE_EXTENSIONS.has(ext)) {
      const pubRel = rel.startsWith('public/') ? rel.slice('public/'.length) : rel
      if (!isAllowedImagePath(pubRel, publicAllowlist)) {
        errors.push(`Unauthorized tracked image: ${rel}`)
      }
    }
  }

  // 2. Scan public/
  if (!existsSync(publicDir)) {
    errors.push('Missing public/ directory')
  } else {
    for (const full of walkFiles(publicDir)) {
      const rel = relative(publicDir, full).replace(/\\/g, '/')
      stats.publicScanned++
      const buf = readFileSync(full)
      runCommonContentScans(buf, `public/${rel}`, 'public', errors, { checkVouchers: true })
      const ext = extname(rel).toLowerCase()
      if (!isAllowedImagePath(rel, publicAllowlist)) {
        errors.push(`Unauthorized image in public/: ${rel}`)
      } else if (IMAGE_EXTENSIONS.has(ext)) {
        stats.imagesVerified++
        for (const metaHit of scanImageBufferForMetadata(buf, `public/${rel}`)) {
          errors.push(`Forbidden image metadata (${metaHit.marker}) in ${metaHit.filePath}`)
        }
      }
      if (isDataJsonFile(rel)) {
        stats.jsonDataVerified++
        scanDataJsonBuffer(buf, rel, 'public', errors)
      }
    }
  }

  errors.push(...checkConfirmarGuides(publicDir, 'public'))

  // 3. Scan dist/ if present
  if (existsSync(distDir)) {
    errors.push(...checkConfirmarGuides(distDir, 'dist'))
    const distAllowlist = buildImageAllowlist(distDir)
    for (const full of walkFiles(distDir)) {
      const rel = relative(distDir, full).replace(/\\/g, '/')
      stats.distScanned++
      const buf = readFileSync(full)
      runCommonContentScans(buf, `dist/${rel}`, 'dist', errors, { checkVouchers: true })
      const ext = extname(rel).toLowerCase()
      if (!isAllowedImagePath(rel, distAllowlist)) {
        errors.push(`Unauthorized image in dist/: ${rel}`)
      } else if (IMAGE_EXTENSIONS.has(ext)) {
        for (const metaHit of scanImageBufferForMetadata(buf, `dist/${rel}`)) {
          errors.push(`Forbidden image metadata (${metaHit.marker}) in ${metaHit.filePath}`)
        }
      }
      if (isDataJsonFile(rel)) {
        scanDataJsonBuffer(buf, rel, 'dist', errors)
      }
    }
  }

  // 4. Verify DINOv3-LICENSE.txt exact SHA-256 and mandatory "Built with DINOv3." notice
  const dinoLicensePath = join(publicDir, 'licenses/DINOv3-LICENSE.txt')
  if (!existsSync(dinoLicensePath)) {
    errors.push('Missing public/licenses/DINOv3-LICENSE.txt')
  } else {
    const actualSha = createHash('sha256').update(readFileSync(dinoLicensePath)).digest('hex')
    if (actualSha !== EXPECTED_DINOV3_SHA256) {
      errors.push(
        `DINOv3-LICENSE.txt SHA-256 mismatch: expected ${EXPECTED_DINOV3_SHA256}, got ${actualSha}`,
      )
    }
  }

  const thirdPartyPath = join(publicDir, 'licenses/THIRD-PARTY.txt')
  if (!existsSync(thirdPartyPath)) {
    errors.push('Missing public/licenses/THIRD-PARTY.txt')
  } else {
    const txt = readFileSync(thirdPartyPath, 'utf8')
    if (!txt.includes('Built with DINOv3.')) {
      errors.push('public/licenses/THIRD-PARTY.txt missing mandatory "Built with DINOv3." notice')
    }
  }

  // 5. Strict dist/ DINOv3 check (requires BOTH THIRD-PARTY.txt AND compiled JS/HTML)
  if (existsSync(distDir)) {
    for (const err of checkDistDinov3Notice(distDir)) {
      errors.push(err)
    }
  }

  return { ok: errors.length === 0, errors, stats }
}

const isCli =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))

if (isCli) {
  if (process.argv.includes('--history')) {
    const history = scanGitHistory(ROOT)
    if (!history.ok) {
      console.error(`GIT HISTORY CHECK FAILED (${history.commits} commits). Publish from a fresh history:`)
      for (const e of history.errors) console.error(`  - ${e}`)
      process.exit(1)
    }
    console.log(`GIT HISTORY CHECK PASSED (${history.commits} commits, no private hosts or local paths)`)
  }
  const res = verifyCompliance(ROOT)
  if (!res.ok) {
    console.error('COMPLIANCE CHECK FAILED:')
    for (const e of res.errors) console.error(`  - ${e}`)
    process.exit(1)
  }
  console.log(
    `COMPLIANCE CHECK PASSED (tracked=${res.stats.trackedScanned}, public=${res.stats.publicScanned}, dist=${res.stats.distScanned}, verifiedImages=${res.stats.imagesVerified}, jsonData=${res.stats.jsonDataVerified}, DINOv3 license SHA-256 verified)`,
  )
}
