import { execFileSync } from 'node:child_process'
import { copyFileSync, cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { brotliCompressSync, gzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import * as complianceMod from '../../scripts/verify-compliance.mjs'

const {
  buildImageAllowlist,
  checkConfirmarGuides,
  checkDistDinov3Notice,
  hasCamId,
  isAllowedImagePath,
  isForbiddenEnvFile,
  isTrackedWorkPath,
  scanBufferForCam,
  scanBufferForEmails,
  scanBufferForInfraHosts,
  scanBufferForLocalPaths,
  scanBufferForSecrets,
  scanBufferForVouchers,
  scanImageBufferForMetadata,
  scanGitHistory,
  scanJsonDataPrivacy,
  validateFieldExemplarsDoc,
  verifyCompliance,
} = complianceMod as unknown as Omit<typeof complianceMod, 'verifyCompliance'> & {
  checkDistDinov3Notice: (distDir: string) => string[]
  isForbiddenEnvFile: (relPath: string) => boolean
  isTrackedWorkPath: (relPath: string) => boolean
  scanBufferForEmails: (buf: Buffer, filePath?: string) => { filePath: string; match: string }[]
  scanBufferForInfraHosts: (
    buf: Buffer,
    filePath?: string,
  ) => { filePath: string; rule: string; match: string }[]
  scanBufferForLocalPaths: (buf: Buffer, filePath?: string) => { filePath: string; match: string }[]
  scanBufferForSecrets: (
    buf: Buffer,
    filePath?: string,
  ) => { filePath: string; rule: string; match: string }[]
  scanBufferForVouchers: (
    buf: Buffer,
    filePath?: string,
  ) => { filePath: string; where: 'path' | 'content'; match: string }[]
  scanImageBufferForMetadata: (
    buf: Buffer,
    filePath?: string,
  ) => { filePath: string; marker: string }[]
  scanJsonDataPrivacy: (
    value: unknown,
    filePath?: string,
  ) => { filePath: string; key: string; path: string }[]
  validateFieldExemplarsDoc: (doc: unknown, filePath?: string) => string[]
  verifyCompliance: (repoRoot?: string) => {
    ok: boolean
    errors: string[]
    stats: {
      trackedScanned: number
      publicScanned: number
      distScanned: number
      imagesVerified: number
      jsonDataVerified: number
    }
  }
}

const REPO_ROOT = resolve(__dirname, '../..')

describe('verify-compliance release gate', () => {
  it('catches suffixed, spaced, underscored, and hyphenated CAM IDs (no trailing word boundary)', () => {
    expect(hasCamId('CAM040123d-ab12.webp')).toBe(true)
    expect(hasCamId('CAM 036744')).toBe(true)
    expect(hasCamId('cam_070573.jpg')).toBe(true)
    expect(hasCamId('specimen CAM-12345 dorsal')).toBe(true)
    expect(hasCamId('aeria-eurimedia-b81ec691.webp')).toBe(false)
    expect(hasCamId('camera-button')).toBe(false)
  })

  it('decompresses .gz and .br buffers and detects hidden CAM IDs inside compressed payloads', () => {
    const gz = gzipSync(Buffer.from('{"specimen":"CAM 036744","name":"Ithomia salapia"}'))
    const hits = scanBufferForCam(gz, 'public/data/leak.json.gz')
    expect(hits.length).toBe(1)
    expect(hits[0].where).toBe('content')
    expect(hits[0].match).toBe('CAM 036744')

    const br = brotliCompressSync(Buffer.from('{"voucher":"CAM_091234"}'))
    const brHits = scanBufferForCam(br, 'dist/data/leak.json.br')
    expect(brHits.length).toBe(1)
    expect(brHits[0].match).toBe('CAM_091234')
  })

  it('detects additional museum voucher IDs in public/ & dist/ while passing clean taxa', () => {
    for (const id of ['IKIAM012345', 'MECN-54321', 'QCAZ_102938', 'NHMUK 1234567', 'BMNH12345', 'FLMNH-998877']) {
      const hits = scanBufferForVouchers(Buffer.from(`specimen ${id} wing`), 'public/data/sample.json')
      expect(hits.length, `expected hit for ${id}`).toBeGreaterThan(0)
    }
    expect(scanBufferForVouchers(Buffer.from('Ikiam / Wellcome Sanger Institute'), 'public/data/ok.json')).toEqual([])
  })

  it('detects secrets, API tokens, PEM private keys, and tracked .env files', () => {
    const secretFixtures = [
      'token=ghp_1234567890abcdefghij123456',
      'token=github_pat_11ABCDEFG_1234567890abcdefghij',
      'hf_abcdefghijklmnopqrstuvwxyz123456',
      'sk-1234567890abcdefghijklmnopqr',
      'AIzaSyD1234567890abcdefghijklmnopqrs',
      'AKIAIOSFODNN7EXAMPLE',
      'xoxb-1234567890-abcdefghij',
      '-----BEGIN RSA PRIVATE KEY-----\nMIIE...',
    ]
    for (const fixture of secretFixtures) {
      expect(scanBufferForSecrets(Buffer.from(fixture), 'src/config.ts').length, fixture).toBeGreaterThan(0)
    }
    expect(scanBufferForSecrets(Buffer.from('const ok = "normal_value_123"'), 'src/config.ts')).toEqual([])

    expect(isForbiddenEnvFile('.env')).toBe(true)
    expect(isForbiddenEnvFile('.env.local')).toBe(true)
    expect(isForbiddenEnvFile('sub/.env.production')).toBe(true)
    expect(isForbiddenEnvFile('.env.example')).toBe(false)
    expect(isForbiddenEnvFile('src/env.ts')).toBe(false)
  })

  it('detects personal emails while allowlisting users.noreply.github.com and license files', () => {
    for (const email of [
      'researcher@gmail.com',
      'student@estud.usfq.edu.ec',
      'prof@usfq.edu.ec',
      'scientist@sanger.ac.uk',
      'person@outlook.com',
      'person@hotmail.com',
    ]) {
      expect(scanBufferForEmails(Buffer.from(`Contact: ${email}`), 'README.md').length, email).toBe(1)
    }
    expect(
      scanBufferForEmails(Buffer.from('12345+dev@users.noreply.github.com'), 'README.md'),
    ).toEqual([])
    expect(
      scanBufferForEmails(Buffer.from('author@gmail.com'), 'public/licenses/THIRD-PARTY.txt'),
    ).toEqual([])
  })

  it('detects private local paths (/home/..., /Users/..., /mnt/c/) and passes clean relative paths', () => {
    expect(scanBufferForLocalPaths(Buffer.from('const p = "/home/alice/project/file"'), 'tests/e2e/run.mjs').length).toBe(1)
    expect(scanBufferForLocalPaths(Buffer.from('const p = "/Users/bob/Code/app"'), 'DEPLOYMENT.md').length).toBe(1)
    expect(scanBufferForLocalPaths(Buffer.from('const p = "/mnt/c/Users/lab"'), 'scripts/run.mjs').length).toBe(1)
    expect(scanBufferForLocalPaths(Buffer.from('https://api.example.com/users/123/profile'), 'src/api.ts')).toEqual([])
    expect(scanBufferForLocalPaths(Buffer.from('WorkingDirectory=/path/to/lepidoptera-id'), 'DEPLOYMENT.md')).toEqual([])
  })

  it('detects private Tailnet domains, internal hosts, and CGNAT IPs while allowing placeholders', () => {
    expect(scanBufferForInfraHosts(Buffer.from('https://box-1.tailf5d2f1.ts.net:8443'), 'DEPLOYMENT.md').length).toBe(1)
    expect(scanBufferForInfraHosts(Buffer.from('deploy to claudeclaw now'), 'DEPLOYMENT.md').length).toBe(1)
    expect(scanBufferForInfraHosts(Buffer.from('ssh franz-gpdwin4'), 'DEPLOYMENT.md').length).toBe(1)
    expect(scanBufferForInfraHosts(Buffer.from('http://100.72.14.9:8080'), 'DEPLOYMENT.md').length).toBe(1)

    expect(
      scanBufferForInfraHosts(
        Buffer.from('https://<your-tailnet-host>.ts.net:8443 on <primary-server> via 127.0.0.1'),
        'DEPLOYMENT.md',
      ),
    ).toEqual([])
  })

  it('rejects EXIF/XMP/GPS metadata markers in shipped image buffers', () => {
    expect(scanImageBufferForMetadata(Buffer.from('RIFF....WEBPExif\0\0data'), 'public/confirmar/panels/a.webp').length).toBe(1)
    expect(scanImageBufferForMetadata(Buffer.from('binary GPSInfo chunk'), 'public/icons/icon-192.png').length).toBe(1)
    expect(scanImageBufferForMetadata(Buffer.from('binary GPSLatitude value'), 'public/a.webp').length).toBe(1)
    expect(scanImageBufferForMetadata(Buffer.from('XMP http://ns.adobe.com/xap/1.0/'), 'public/a.webp').length).toBe(1)
    expect(scanImageBufferForMetadata(Buffer.from('RIFF\x10\x00\x00\x00WEBPVP8 clean'), 'public/a.webp')).toEqual([])
  })

  it('rejects raw GPS/collector keys in structured data JSON and validates field_exemplars.json schema', () => {
    const dirtyJson = {
      taxa: {
        'Ithomia salapia': [{ decimalLatitude: -0.64, decimalLongitude: -77.81, recordedBy: 'Field Collector' }],
      },
      meta: { collector: 'Jane', catalogNumber: 'V-999' },
    }
    const hits = scanJsonDataPrivacy(dirtyJson, 'public/data/bad.json')
    expect(hits.map((h) => h.key).sort()).toEqual([
      'catalogNumber',
      'collector',
      'decimalLatitude',
      'decimalLongitude',
      'recordedBy',
    ])
    expect(scanJsonDataPrivacy({ schema: 'ok', taxa: { 'Ithomia salapia': ['EC'] } }, 'public/data/ok.json')).toEqual([])

    const badExemplars = {
      assets: {
        '101': {
          license: 'ARR',
          licenseUrl: 'http://example.com/license',
          attribution: '',
          sourceUrl: 'http://insecure.example/1',
          smallUrl: 'https://evil.example/1/small.jpg',
          mediumUrl: 'https://evil.example/1/medium.jpg',
        },
      },
    }
    const exErrors = validateFieldExemplarsDoc(badExemplars)
    expect(exErrors.length).toBeGreaterThanOrEqual(5)

    const goodExemplars = {
      assets: {
        '101': {
          license: 'CC-BY',
          licenseUrl: 'https://creativecommons.org/licenses/by/4.0/',
          attribution: '(c) Observer (CC-BY)',
          sourceUrl: 'https://www.inaturalist.org/photos/101',
          smallUrl: 'https://inaturalist-open-data.s3.amazonaws.com/photos/101/small.jpg',
          mediumUrl: 'https://inaturalist-open-data.s3.amazonaws.com/photos/101/medium.jpg',
        },
      },
    }
    expect(validateFieldExemplarsDoc(goodExemplars)).toEqual([])
  })

  it('rejects unauthorized WebP/JPEG/AVIF images while allowlisting reviewed assets and non-image .gz/.br sidecars', () => {
    const allowlist = buildImageAllowlist(resolve(REPO_ROOT, 'public'))
    expect(isAllowedImagePath('icons/icon-192.png', allowlist)).toBe(true)
    expect(isAllowedImagePath('confirmar/panels/p01_east_napo_s1_a.webp', allowlist)).toBe(true)
    expect(isAllowedImagePath('confirmar/panels/p02_s2_ab.webp', allowlist)).toBe(true)
    expect(isAllowedImagePath('confirmar/thumbs/w7_21.webp', allowlist)).toBe(true)
    expect([...allowlist].filter((path) => path.startsWith('confirmar/'))).toHaveLength(369 + 91)
    // The retired full-page plates may not come back
    expect(isAllowedImagePath('confirmar/cards/en/p01_east_napo.webp', allowlist)).toBe(false)
    expect(isAllowedImagePath('confirmar/thumbs/es/w7_21.webp', allowlist)).toBe(false)
    // Transport sidecars for non-image text/data assets in dist/ are allowed
    expect(isAllowedImagePath('assets/index-abc123.js.gz', allowlist)).toBe(true)
    expect(isAllowedImagePath('assets/index-abc123.css.br', allowlist)).toBe(true)
    expect(isAllowedImagePath('data/taxon_vocab.json.gz', allowlist)).toBe(true)
    // Unauthorized fixtures across formats (including compressed unauthorized image)
    expect(isAllowedImagePath('data/field/unreviewed.webp', allowlist)).toBe(false)
    expect(isAllowedImagePath('data/field/106486566.jpg', allowlist)).toBe(false)
    expect(isAllowedImagePath('data/field/106486566.jpg.gz', allowlist)).toBe(false)
    expect(isAllowedImagePath('data/museum_wings/CAM040123d-ab12.webp', allowlist)).toBe(false)
    expect(isAllowedImagePath('photos/random.avif', allowlist)).toBe(false)
  })

  it('rejects Confirmar guides that are missing, uncredited or altered', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lep-guides-'))
    try {
      cpSync(join(REPO_ROOT, 'public/confirmar'), join(dir, 'confirmar'), { recursive: true })
      const guidesPath = join(dir, 'confirmar/confirmar_native_guides.json')
      const original = readFileSync(guidesPath, 'utf8')
      type Guide = { layoutKind: string; en: { footer: string }; es: { footer: string } }
      const check = (change: (guides: Record<string, Guide>) => void) => {
        const doc = JSON.parse(original)
        change(doc.guides)
        writeFileSync(guidesPath, JSON.stringify(doc))
        const errors = checkConfirmarGuides(dir, 'public')
        writeFileSync(guidesPath, original)
        return errors
      }
      expect(check(() => {})).toEqual([])

      // Missing, or present without a reviewed card
      expect(check((g) => { delete g.w6_01 })).toEqual(['Missing Confirmar guide in public: w6_01'])
      expect(check((g) => { g.extra = g.w6_01 })).toEqual(['Confirmar guide without an active card in public: extra'])

      // Photo credit
      const field = Object.entries(JSON.parse(original).guides as Record<string, Guide>).find(([, g]) => g.layoutKind === 'field_cc')![0]
      expect(check((g) => { g[field].en.footer = ' ' })).toEqual([`Missing photo credit in public guide ${field} (en)`])
      for (const footer of ['Photos: iNaturalist', 'Photos: A. Person, CC BY 4.0', 'Photos: Ikiam collection']) {
        expect(check((g) => { g[field].es.footer = footer }), footer).toEqual([
          `Missing iNaturalist CC attribution in public guide ${field} (es): "${footer.replace('Photos: ', '')}"`,
        ])
      }

      // Every photographer counts: w3b_12 has four, w3b_09 has a ShareAlike photo
      const edit = (id: string, locales: ('en' | 'es')[], from: string | RegExp, to: string) => check((g) => {
        for (const loc of locales) {
          const before = g[id][loc].footer
          g[id][loc].footer = before.replace(from, to)
          expect(g[id][loc].footer, `${id} ${loc}`).not.toBe(before)
        }
      })
      const both: ('en' | 'es')[] = ['en', 'es']
      const jackie = '@jackieriley (iNaturalist, CC BY) · '
      expect(edit('w3b_12', ['en'], jackie, '')).toContain('Photo credits differ between EN and ES in public guide w3b_12')
      expect(edit('w3b_12', both, jackie, '')).toEqual(both.map((loc) =>
        `Photo credits differ from the reviewed ones in public guide w3b_12 (${loc}): 3 listed, 4 expected`))
      expect(edit('w3b_09', both, / · (?:Card|Ficha) CC BY-SA$/, '')).toEqual(both.map((loc) =>
        `ShareAlike photos and card license disagree in public guide w3b_09 (${loc})`))
      expect(edit('w3b_09', ['es'], 'Ficha CC BY-SA', 'Ficha CC BY')).toHaveLength(2)
      expect(edit('w3b_09', both, '@eneas_jr (iNaturalist, CC BY-SA)', '@eneas_jr (iNaturalist, CC BY)').join()).toMatch(/reviewed ones.*ShareAlike/)
      for (const license of ['CC BY-NC', 'CC BY-ND', 'CC BY-NC-SA', 'all rights reserved']) {
        const text = `@yeny1 (iNaturalist, ${license})`
        expect(edit('w3b_12', both, '@yeny1 (iNaturalist, CC BY)', text), license).toEqual(both.map((loc) =>
          `Missing iNaturalist CC attribution in public guide w3b_12 (${loc}): "${text}"`))
      }
      expect(edit('w3b_12', ['en'], '@yeny1 (iNaturalist, CC BY)', '@yeny1 (iNaturalist)')).toHaveLength(1)

      // The license of the card itself, on field-photo and studio guides alike
      const cardLicense = (id: string, license: string) => check((g) => {
        g[id].en.footer += ` · Card ${license}`
        g[id].es.footer += ` · Ficha ${license}`
      })
      for (const license of ['CC0', 'CC BY']) expect(cardLicense('w3b_01', license), license).toEqual([])
      for (const id of ['w3b_01', 'w6_01']) {
        for (const license of ['CC BY-NC', 'CC BY-ND', 'CC BY-NC-SA', 'CC BY-SA 4.0']) {
          expect(cardLicense(id, license), `${id} ${license}`).toEqual(both.map((loc) =>
            `Unsupported card license in public guide ${id} (${loc}): "${license}"`))
        }
      }

      // A reviewed guide cannot leave the credit check by changing its layout
      const reviewed = Object.entries(JSON.parse(original).guides as Record<string, Guide>).filter(([, g]) => g.layoutKind === 'field_cc')
      expect(reviewed).toHaveLength(17)
      for (const [id] of reviewed) {
        expect(check((g) => { g[id].layoutKind = 'studio_dv' })).toEqual([
          `Reviewed field-photo guide ${id} in public is labelled "studio_dv" instead of "field_cc"`,
        ])
      }
      expect(check((g) => { g.w6_01.en.footer = 'Photos: CAM040123' })).toEqual(['Specimen ID in public Confirmar guides: CAM040123'])

      // Panel images
      const rel = 'confirmar/panels/w6_01_s1_a.webp'
      const panel = readFileSync(join(dir, rel))
      writeFileSync(join(dir, rel), Buffer.concat([panel.subarray(0, -1), Buffer.from([panel[panel.length - 1] ^ 1])]))
      expect(checkConfirmarGuides(dir, 'dist')).toEqual([`Confirmar image differs from its reviewed file in dist: ${rel}`])
      rmSync(join(dir, rel))
      expect(checkConfirmarGuides(dir, 'dist')).toEqual([`Missing Confirmar image in dist: ${rel}`])

      rmSync(guidesPath)
      expect(checkConfirmarGuides(dir, 'dist')).toEqual(['Missing Confirmar guides or manifest in dist/confirmar/'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('enforces strict dist/ DINOv3 UI check (requires BOTH THIRD-PARTY.txt AND compiled JS/HTML)', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'lep-dist-check-'))
    try {
      mkdirSync(join(tmp, 'licenses'), { recursive: true })
      mkdirSync(join(tmp, 'assets'), { recursive: true })
      copyFileSync(
        join(REPO_ROOT, 'public/licenses/DINOv3-LICENSE.txt'),
        join(tmp, 'licenses/DINOv3-LICENSE.txt'),
      )
      writeFileSync(join(tmp, 'licenses/THIRD-PARTY.txt'), 'Built with DINOv3.\n')
      writeFileSync(join(tmp, 'index.html'), '<html><body>Lepidoptera ID</body></html>')
      writeFileSync(join(tmp, 'assets/app.js'), 'console.log("hello")')

      // Fails when THIRD-PARTY.txt has notice but compiled JS/HTML lacks it
      const failMissingUi = checkDistDinov3Notice(tmp)
      expect(failMissingUi.some((e) => e.includes('compiled dist/assets/*.js or dist/index.html'))).toBe(true)

      // Passes once compiled JS (even gzipped or plain) contains "Built with DINOv3."
      writeFileSync(join(tmp, 'assets/app.js'), 'console.log("Built with DINOv3.")')
      expect(checkDistDinov3Notice(tmp)).toEqual([])
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('fails immediately if any git-tracked file starts with .work/', () => {
    expect(isTrackedWorkPath('.work/notes.md')).toBe(true)
    expect(isTrackedWorkPath('.work/ui_verify/r1/shot.png')).toBe(true)
    expect(isTrackedWorkPath('src/work/ok.ts')).toBe(false)

    const tmpRepo = mkdtempSync(join(tmpdir(), 'lep-work-track-'))
    try {
      execFileSync('git', ['init', '-q', tmpRepo])
      mkdirSync(join(tmpRepo, '.work'), { recursive: true })
      mkdirSync(join(tmpRepo, 'public/licenses'), { recursive: true })
      writeFileSync(join(tmpRepo, '.work/leak.md'), 'internal draft')
      copyFileSync(
        join(REPO_ROOT, 'public/licenses/DINOv3-LICENSE.txt'),
        join(tmpRepo, 'public/licenses/DINOv3-LICENSE.txt'),
      )
      writeFileSync(join(tmpRepo, 'public/licenses/THIRD-PARTY.txt'), 'Built with DINOv3.\n')
      execFileSync('git', ['-C', tmpRepo, 'add', '-f', '.work/leak.md'])

      const res = verifyCompliance(tmpRepo)
      expect(res.ok).toBe(false)
      expect(res.errors.some((e) => e.includes('Tracked .work/ artifact is forbidden: .work/leak.md'))).toBe(true)
    } finally {
      rmSync(tmpRepo, { recursive: true, force: true })
    }
  })

  it('fails instead of passing when git cannot list tracked files or lists none', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lep-no-git-'))
    try {
      const noRepo = verifyCompliance(dir)
      expect(noRepo.ok).toBe(false)
      expect(noRepo.errors[0]).toMatch(/Cannot list git-tracked files/)

      execFileSync('git', ['init', '-q', dir])
      const empty = verifyCompliance(dir)
      expect(empty.ok).toBe(false)
      expect(empty.errors[0]).toMatch(/returned no tracked files/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('finds a private host that was committed once and later removed (--history)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lep-history-'))
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args])
    try {
      git('init', '-q')
      writeFileSync(join(dir, 'notes.md'), 'clean\n')
      git('add', 'notes.md')
      git('commit', '-q', '-m', 'one')
      expect(scanGitHistory(dir)).toEqual({ ok: true, errors: [], commits: 1 })

      const host = ['box.tail1a2b3c', 'ts.net'].join('.')
      writeFileSync(join(dir, 'notes.md'), `see https://${host}\n`)
      git('commit', '-q', '-am', 'two')
      writeFileSync(join(dir, 'notes.md'), 'clean\n')
      git('commit', '-q', '-am', 'three')

      const res = scanGitHistory(dir)
      expect(res.commits).toBe(3)
      expect(res.errors).toHaveLength(1)
      expect(res.errors[0]).toContain('notes.md')
      expect(res.errors[0]).toContain(host)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('passes real compliance verification on live public/ assets (0 leaks, 0 unauthorized images, valid DINOv3 license)', () => {
    const res = verifyCompliance(REPO_ROOT)
    expect(res.errors).toEqual([])
    expect(res.ok).toBe(true)
    // 6 PNG icons + 369 Confirmar panels + 91 Confirmar thumbs + 154 sanitized museum wing WebPs = 620
    expect(res.stats.imagesVerified).toBe(620)
    expect(res.stats.jsonDataVerified).toBeGreaterThan(0)
  })
})
