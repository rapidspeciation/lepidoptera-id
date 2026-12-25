/**
 * Decides which built files belong only to the lazy Curate Workbench, from the module graph Rollup emitted and never
 * from file names. Field Mode precaches everything else. Curate downloads its own set from `curate/manifest.json`.
 */
import { createHash } from 'node:crypto'

export const CURATE_ENTRY = 'src/curate/CurateWorkbench.vue'
export const CURATE_MANIFEST = 'curate/manifest.json'

/** The parts of Rollup's output bundle this needs. Workers are assets: their code is scanned for file names. */
export interface GraphFile {
  type: 'chunk' | 'asset'
  fileName: string
  code?: string
  source?: string | Uint8Array
  isEntry?: boolean
  facadeModuleId?: string | null
  moduleIds?: readonly string[]
  imports?: readonly string[]
  dynamicImports?: readonly string[]
  viteMetadata?: { importedCss?: ReadonlySet<string>; importedAssets?: ReadonlySet<string> }
}
export type GraphBundle = Record<string, GraphFile>

const slash = (s: string) => s.replace(/\\/g, '/')
export const isCurateModule = (id: string) => slash(id).includes('/src/curate/')
const isCurateEntry = (f?: GraphFile) => slash(f?.facadeModuleId ?? '').split('?')[0].endsWith(`/${CURATE_ENTRY}`)

function textOf(f: GraphFile): string {
  if (f.type === 'chunk') return f.code ?? ''
  if (!/\.(m?js|css)$/.test(f.fileName) || !f.source) return ''
  return typeof f.source === 'string' ? f.source : Buffer.from(f.source).toString('utf8')
}

function reach(bundle: GraphBundle, roots: string[], skip: (f: GraphFile) => boolean): Set<string> {
  // Workers, their chunks and images are only linked by name. Chunks and CSS have real edges, and Vite's preload
  // list would otherwise make the entry point look like it needs every lazy stylesheet.
  const named = Object.values(bundle).filter((f) => f.type === 'asset' && !f.fileName.endsWith('.css'))
  const seen = new Set<string>()
  const queue = [...roots]
  while (queue.length) {
    const name = queue.pop()!
    const file = bundle[name]
    if (!file || seen.has(name) || skip(file)) continue
    seen.add(name)
    queue.push(
      ...(file.imports ?? []),
      ...(file.dynamicImports ?? []),
      ...(file.viteMetadata?.importedCss ?? []),
      ...(file.viteMetadata?.importedAssets ?? []),
    )
    const text = textOf(file)
    for (const other of named) {
      if (!seen.has(other.fileName) && text.includes(other.fileName.split('/').pop()!)) queue.push(other.fileName)
    }
  }
  return seen
}

export function curateOwnership(bundle: GraphBundle) {
  const files = Object.values(bundle)
  const entries = files.filter((f) => f.type === 'chunk' && f.isEntry).map((f) => f.fileName)
  const curate = files.filter(isCurateEntry).map((f) => f.fileName)
  const fieldReachable = reach(bundle, entries, isCurateEntry)
  const curateReachable = reach(bundle, curate, () => false)
  const curateExclusive = new Set([...curateReachable].filter((f) => !fieldReachable.has(f)))
  return { fieldReachable, curateReachable, curateExclusive }
}

export interface CurateManifestFile {
  path: string
  /** Address to download and store: tables without a hash in their name carry `?v=<sha12>`. */
  url: string
  sha256: string
  bytes: number
}

export function buildCurateManifest(paths: Iterable<string>, read: (path: string) => Uint8Array) {
  const files: CurateManifestFile[] = [...paths].filter((p) => p !== CURATE_MANIFEST).sort().map((path) => {
    const data = read(path)
    const sha256 = createHash('sha256').update(data).digest('hex')
    return { path, url: path.startsWith('curate/') ? `${path}?v=${sha256.slice(0, 12)}` : path, sha256, bytes: data.length }
  })
  const manifestHash = createHash('sha256').update(files.map((f) => `${f.url} ${f.sha256} ${f.bytes}\n`).join('')).digest('hex')
  return { schema: 'lepidoptera-id-curate/1', manifestHash, files }
}
