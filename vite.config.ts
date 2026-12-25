import { gzipSync } from 'node:zlib'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import vue from '@vitejs/plugin-vue'
import { defineConfig, type Plugin } from 'vite'
import {
  buildCurateManifest, CURATE_MANIFEST, curateOwnership, isCurateModule, type GraphBundle,
} from './scripts/curate-graph'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = __dirname

const ORT_RUNTIME_FILES = [
  'ort.wasm.min.mjs',
  'ort-wasm-simd-threaded.mjs',
  'ort-wasm-simd-threaded.wasm',
  'ort.webgpu.min.mjs',
  'ort-wasm-simd-threaded.asyncify.mjs',
  'ort-wasm-simd-threaded.asyncify.wasm',
]

function syncOrtRuntimeFiles(): void {
  const srcDir = resolve(ROOT, 'node_modules/onnxruntime-web/dist')
  const dstDir = resolve(ROOT, 'public/ort')
  if (!existsSync(srcDir)) return
  mkdirSync(dstDir, { recursive: true })
  const manifest: Record<string, { bytes: number; sha256: string }> = {}
  for (const file of ORT_RUNTIME_FILES) {
    const src = join(srcDir, file)
    if (!existsSync(src)) continue
    const dst = join(dstDir, file)
    const buf = readFileSync(src)
    let needsCopy = true
    if (existsSync(dst)) {
      const existing = readFileSync(dst)
      if (existing.length === buf.length && existing.equals(buf)) needsCopy = false
    }
    if (needsCopy) copyFileSync(src, dst)
    manifest[file] = {
      bytes: buf.length,
      sha256: createHash('sha256').update(buf).digest('hex'),
    }
  }
  const manifestPath = join(dstDir, 'manifest.json')
  writeFileSync(manifestPath, `${JSON.stringify({ version: '1.30.0', files: manifest }, null, 2)}\n`)
}

function walkFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    const st = statSync(full)
    if (st.isDirectory()) walkFiles(full, out)
    else out.push(full)
  }
  return out
}

const textAsset = /\.(html|m?js|css|json|svg|txt|webmanifest)$/i

function shouldPrecacheInShell(relPath: string): boolean {
  const p = relPath.replace(/\\/g, '/')
  // `_headers` and `.nojekyll` are host configuration: static hosts read them and never serve them.
  if (p === 'sw.js' || p === '_headers' || p === '.nojekyll') return false
  if (p.startsWith('ort/')) return false
  if (p.startsWith('curate/')) return false
  if (p.startsWith('confirmar/panels/')) return false
  if (p.startsWith('data/museum_wings/') && p.endsWith('.webp')) return false
  return true
}

function ortAndSwPlugin(): Plugin {
  let outDir = resolve(ROOT, 'dist')
  let curateExclusive = new Set<string>()
  return {
    name: 'lepidoptera-id-ort-and-sw',
    configResolved(cfg) {
      outDir = resolve(ROOT, cfg.build.outDir)
    },
    configureServer() {
      syncOrtRuntimeFiles()
    },
    buildStart() {
      syncOrtRuntimeFiles()
    },
    writeBundle(_options, bundle) {
      curateExclusive = curateOwnership(bundle as unknown as GraphBundle).curateExclusive
    },
    closeBundle() {
      const swPath = join(outDir, 'sw.js')
      if (!existsSync(swPath)) return
      const files = walkFiles(outDir)
        .map((f) => relative(outDir, f).replace(/\\/g, '/'))
        // Keep canonical gzip datasets such as geo_prior/meta.json.gz.
        .filter((rel) => !rel.endsWith('.gz') || !existsSync(join(outDir, rel.slice(0, -3))))
        .filter((rel) => shouldPrecacheInShell(rel) && !curateExclusive.has(rel))
        .sort()

      if (curateExclusive.size) {
        const tables = walkFiles(join(outDir, 'curate')).map((f) => relative(outDir, f).replace(/\\/g, '/')).filter((f) => f.endsWith('.json'))
        const manifest = buildCurateManifest([...curateExclusive, ...tables], (rel) => readFileSync(join(outDir, rel)))
        mkdirSync(join(outDir, 'curate'), { recursive: true })
        writeFileSync(join(outDir, CURATE_MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`)
      }

      const template = readFileSync(join(ROOT, 'public/sw.js'), 'utf8')
      const hash = createHash('sha256').update(template)
      const integrity: Record<string, string> = {}
      for (const rel of files) {
        hash.update(rel)
        const contents = readFileSync(join(outDir, rel))
        hash.update(contents)
        integrity['./' + rel] = 'sha256-' + createHash('sha256').update(contents).digest('base64')
      }
      const buildHash = hash.digest('hex').slice(0, 12)
      const isOptionalThumb = (rel: string) => rel.startsWith('confirmar/thumbs/')
      // `./` is stored as `./index.html` too: Cloudflare Pages redirects /index.html to /.
      const criticalAssets = [
        './',
        ...files.filter((f) => !isOptionalThumb(f) && f !== 'index.html').map((f) => `./${f}`),
      ]
      const optionalAssets = files.filter(isOptionalThumb).map((f) => `./${f}`)

      integrity['./'] = integrity['./index.html']
      delete integrity['./index.html']
      const injected = template
        .replace('/*__ASSET_INTEGRITY__*/{}', JSON.stringify(integrity))
        .replace(/__BUILD_HASH__/g, buildHash)
        .replace('/*__CRITICAL_SHELL_ASSETS__*/[]', JSON.stringify(criticalAssets, null, 2))
        .replace('/*__OPTIONAL_SHELL_ASSETS__*/[]', JSON.stringify(optionalAssets, null, 2))
      writeFileSync(swPath, injected, 'utf8')
      for (const file of walkFiles(outDir)) {
        if (textAsset.test(file)) writeFileSync(file + '.gz', gzipSync(readFileSync(file), { level: 9 }))
      }
    },
  }
}

/** Only for readable names: the precache lists are decided from the module graph above. */
const chunkName = (chunk: { moduleIds: readonly string[] }) =>
  `assets/${chunk.moduleIds.some(isCurateModule) ? 'curate-' : ''}[name]-[hash].js`

const ISOLATION_HEADERS = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'credentialless',
}

export default defineConfig({
  base: './',
  plugins: [vue(), ortAndSwPlugin()],
  resolve: {
    alias: {
      '@': resolve(ROOT, 'src'),
    },
  },
  worker: {
    format: 'es',
    rollupOptions: { output: { entryFileNames: chunkName, chunkFileNames: chunkName } },
  },
  server: {
    headers: ISOLATION_HEADERS,
  },
  preview: {
    headers: ISOLATION_HEADERS,
  },
  build: {
    target: 'es2022',
    sourcemap: false,
    rollupOptions: {
      output: {
        chunkFileNames: chunkName,
        assetFileNames: (asset) =>
          `assets/${[...asset.originalFileNames, ...asset.names].some((n) => /src\/curate\/|^Curate/.test(n)) ? 'curate-' : ''}[name]-[hash][extname]`,
      },
    },
  },
})
