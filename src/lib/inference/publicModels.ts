/**
 * Pinned Hugging Face commit URLs, exact byte sizes, SHA-256 hashes, 32 MiB part hashes,
 * and self-hosted ONNX Runtime Web (1.30.0) runtime file descriptors.
 */
import type { InstalledModelId } from './types'

export const PACKS_CACHE = 'lepidoptera-id-packs-v1'
export const PART_BYTES = 32 * 1024 * 1024
export const PIECE_BYTES = 4 * 1024 * 1024

export type FileRole =
  | 'detector'
  | 'encoder'
  | 'student'
  | 'head'
  | 'head-meta'
  | 'dino-w1c'
  | 'dino-w1c-attn'
  | 'dino-w1d'
  | 'fusion-head'
  | 'fusion-head-meta'
  | 'fusion-v2-head'
  | 'fusion-v2-head-meta'
  | 'immature-head'
  | 'immature-hierarchy'
  | 'immature-calibrator'
  | 'immature-taxonomy'
  | 'immature-lifestage'

export interface PublicFile {
  name: string
  role: FileRole
  bytes: number
  sha256: string
  url: string
  parts: string[]
  version?: string
  input?: { size: number; values: 'clip' }
  notes?: { es?: string; en?: string }
}

export interface RuntimeFileDescriptor {
  name: string
  path: string
  bytes: number
  webgpu?: boolean
}

/** Exact measured onnxruntime-web@1.30.0 WASM runtime trio (14,314,404 B = 14.3 MB decimal). */
export const ORT_WASM_FILES: readonly RuntimeFileDescriptor[] = [
  { name: 'ort.wasm.min.mjs', path: 'ort/ort.wasm.min.mjs', bytes: 50_126 },
  { name: 'ort-wasm-simd-threaded.mjs', path: 'ort/ort-wasm-simd-threaded.mjs', bytes: 24_381 },
  { name: 'ort-wasm-simd-threaded.wasm', path: 'ort/ort-wasm-simd-threaded.wasm', bytes: 14_239_897 },
]

/** Exact measured onnxruntime-web@1.30.0 WebGPU runtime trio (26,901,320 B = 26.9 MB decimal). */
export const ORT_WEBGPU_FILES: readonly RuntimeFileDescriptor[] = [
  { name: 'ort.webgpu.min.mjs', path: 'ort/ort.webgpu.min.mjs', bytes: 66_349, webgpu: true },
  { name: 'ort-wasm-simd-threaded.asyncify.mjs', path: 'ort/ort-wasm-simd-threaded.asyncify.mjs', bytes: 53_057, webgpu: true },
  { name: 'ort-wasm-simd-threaded.asyncify.wasm', path: 'ort/ort-wasm-simd-threaded.asyncify.wasm', bytes: 26_781_914, webgpu: true },
]

export const DINOV3_LICENSE_PATH = 'licenses/DINOv3-LICENSE.txt'
export const DINOV3_LICENSE_BYTES = 7_503
export const DINOV3_LICENSE_SHA256 = '25d122eb8f5b880fd23c736fb6ea8018ee45c12237e00b8a86d14c653904999e'

export const SMALL_W2: PublicFile = {
  name: 'student_W2_int8.onnx',
  role: 'student',
  bytes: 26_327_311,
  sha256: '52c76bd7de48fa228be885c9fa3d1d9af112cd838b25fd2e80d7dbc63ea6cd74',
  version: 'small-W2-20261123',
  input: { size: 182, values: 'clip' },
  url: 'https://huggingface.co/fr4nzzch/butterfly-id-small-onnx/resolve/d56b55fab6c2f64258670a1f2e99dd187f43472b/student_W2_int8.onnx',
  parts: ['52c76bd7de48fa228be885c9fa3d1d9af112cd838b25fd2e80d7dbc63ea6cd74'],
  notes: {
    es: 'Mejor en fotos nuevas de iNaturalist: acierta la especie en el 84,7\u00a0% frente al 82,7\u00a0% de la versión anterior.',
    en: 'Better on new iNaturalist photos: species right in 84.7% vs. 82.7% for the previous version.',
  },
}

export const PUBLIC_FUSION_FILES: PublicFile[] = [
  {
    name: 'w1c_pre384_attn_fp16.onnx',
    role: 'dino-w1c-attn',
    bytes: 43_821_633,
    sha256: '916216d7e1053dfb77f523a9b7bb587b9216dee3a8dac880d3e1d0904c4e77d1',
    version: 'slot1-3bb-20261211',
    url: 'https://huggingface.co/fr4nzzch/butterfly-id-slot1-fusion-onnx/resolve/807f00aa25b06ce4e068b0aba5a45e5c53363d72/w1c_pre384_attn_fp16.onnx',
    parts: [
      'f1ef04881de4fab3ced81fcde532b5e8e267b77f333e9ba8e602df322bb39176',
      '29d581dc57c138d85f8b716b2dd896b2814feb87f5503ed8548beac598c42983',
    ],
  },
  {
    name: 'w1d_pre384_fp16.onnx',
    role: 'dino-w1d',
    bytes: 45_535_968,
    sha256: 'e556ca8cedda24c26696b02ec2e80024e9b13f743f151f682ed4e910dd3463b4',
    version: 'slot1-3bb-20261211',
    url: 'https://huggingface.co/fr4nzzch/butterfly-id-slot1-fusion-onnx/resolve/a33b02d114ddfd76969ba24a0b4bad91370f888f/w1d_pre384_fp16.onnx',
    parts: [
      'a7a2808a3025c7c432a68349c6b869306b1920f21b25413c55eafa01cd6359f8',
      '7bbb06a982284e03089787f9aa1eedf3b69ab8cec6133d1440c2b08d02bcac95',
    ],
  },
  {
    name: 'head_slot1_v3_26_int8.json',
    role: 'fusion-v2-head-meta',
    bytes: 851_730,
    sha256: '29da9c797eab7fe52a1c8a11140db876f42252f7e761bd7efb64e371e5b269b4',
    version: 'slot1-3bb-20261211',
    url: 'https://huggingface.co/fr4nzzch/butterfly-id-slot1-fusion-onnx/resolve/a33b02d114ddfd76969ba24a0b4bad91370f888f/head_slot1_v3_26_int8.json',
    parts: ['29da9c797eab7fe52a1c8a11140db876f42252f7e761bd7efb64e371e5b269b4'],
    notes: {
      es: 'Mejora fotos difíciles sin máscara de ala usando reencuadre por atención.',
      en: 'Improves hard photos without a wing mask using attention recrop.',
    },
  },
  {
    name: 'head_slot1_v3_26_mmi.onnx',
    role: 'fusion-v2-head',
    bytes: 35_059_372,
    sha256: '4c460b0ae0128763fe9841c331cc1185fee3047e302a2efb302fb6f5dfcb5a17',
    version: 'slot1-3bb-20261211',
    url: 'https://huggingface.co/fr4nzzch/butterfly-id-slot1-fusion-onnx/resolve/a33b02d114ddfd76969ba24a0b4bad91370f888f/head_slot1_v3_26_mmi.onnx',
    parts: [
      '9cd7a24b053a8a08555650d1d78def86d5685f5b586201c7928d9afe3aa3fecb',
      '7b47129aeb1ad6eaf429f85b31f6309883711c77a82b42e0cbbc529a2ebf2bba',
    ],
  },
]

export const PUBLIC_IMMATURE_FILES: PublicFile[] = [
  {
    name: 'head_immature_c1_s101_int8.onnx',
    role: 'immature-head',
    bytes: 885_688,
    sha256: 'bb5dccb1ad7175aadb74f0f3204eb42ab0eddded94e665b23ce2c05fa4be4b22',
    version: 'immlep_v1_c1_s101_int8',
    url: 'https://huggingface.co/fr4nzzch/butterfly-id-slot1-fusion-onnx/resolve/181ee2114c26df003a18be073e65c8eaadf6b28c/immature_v1/head_immature_c1_s101_int8.onnx',
    parts: ['bb5dccb1ad7175aadb74f0f3204eb42ab0eddded94e665b23ce2c05fa4be4b22'],
  },
  {
    name: 'w2_hierarchy_meta.json',
    role: 'immature-hierarchy',
    bytes: 29_305,
    sha256: '43f3b20f87eb3d58094ed5eb132519eb1db86aa80c8c9ebae73abc2476029f36',
    version: 'immlep_v1_c1_s101_int8',
    url: 'https://huggingface.co/fr4nzzch/butterfly-id-slot1-fusion-onnx/resolve/181ee2114c26df003a18be073e65c8eaadf6b28c/immature_v1/w2_hierarchy_meta.json',
    parts: ['43f3b20f87eb3d58094ed5eb132519eb1db86aa80c8c9ebae73abc2476029f36'],
  },
  {
    name: 'w2_calibrator_frozen.json',
    role: 'immature-calibrator',
    bytes: 914,
    sha256: 'caef746355d62ea93133fdacb91c3424b09fa934a816d324c584e367f19e44c6',
    version: 'immlep_v1_c1_s101_int8',
    url: 'https://huggingface.co/fr4nzzch/butterfly-id-slot1-fusion-onnx/resolve/181ee2114c26df003a18be073e65c8eaadf6b28c/immature_v1/w2_calibrator_frozen.json',
    parts: ['caef746355d62ea93133fdacb91c3424b09fa934a816d324c584e367f19e44c6'],
  },
  {
    name: 'immature_taxonomy_names.json',
    role: 'immature-taxonomy',
    bytes: 29_697,
    sha256: '7eaec1b6922c9bf3e95e8991962e2353d3057b2d28262483f039528a1f7dcb32',
    version: 'immlep_v1_c1_s101_int8',
    url: 'https://huggingface.co/fr4nzzch/butterfly-id-slot1-fusion-onnx/resolve/181ee2114c26df003a18be073e65c8eaadf6b28c/immature_v1/immature_taxonomy_names.json',
    parts: ['7eaec1b6922c9bf3e95e8991962e2353d3057b2d28262483f039528a1f7dcb32'],
  },
  {
    name: 'lifestage_head_cs6t_fp16.bin',
    role: 'immature-lifestage',
    bytes: 1_065_304,
    sha256: '26446fa4f5fe6aa8cabc54e274ff645d8212ef68e65b91298ec433b30e424324',
    version: 'immlep_v1_c1_s101_int8',
    url: 'https://huggingface.co/fr4nzzch/butterfly-id-slot1-fusion-onnx/resolve/8874ae5843d7c813147b2fe195d007448934ff45/immature_v1/lifestage_head_cs6t_fp16.bin',
    parts: ['26446fa4f5fe6aa8cabc54e274ff645d8212ef68e65b91298ec433b30e424324'],
  },
]

export const PUBLIC_FILES: PublicFile[] = [
  {
    name: 'wing_seg_s2.onnx',
    role: 'detector',
    bytes: 11_081_888,
    sha256: '32763314aa910988a50c80569b5803075aeae5544a4cdc7e20a6524f5ea9e836',
    url: 'https://huggingface.co/fr4nzzch/butterfly-wing-detector-onnx/resolve/793b7de4db0de23778cbd3cccc70fa3f3544497e/wing_seg_s2.onnx',
    parts: ['32763314aa910988a50c80569b5803075aeae5544a4cdc7e20a6524f5ea9e836'],
  },
  {
    name: 'bioclip25h_visual_int8.onnx',
    role: 'encoder',
    bytes: 637_881_455,
    sha256: 'bf27f8e52aa74c295fb725b98fb6bd2fd467f7d4a9e1e2e7f04c610f1245cca1',
    url: 'https://huggingface.co/fr4nzzch/bioclip-2.5-vith14-visual-int8-onnx/resolve/988bf8dfda58c7df8150c3d1fe3a425244641ded/bioclip25h_visual_int8.onnx',
    parts: [
      '9f612177342619a27ae6c23e69cb50da25ab792d11860e5dda6fc35b708171df',
      '4fc1094aba6be1264d29e6aa2c26c75eadcd5277143aee24ecd3fee62fceca9b',
      '0f42176f5fcf12bcdf098c414ad4dde11f1238b431bafa4898283ce63fc84a88',
      '748d384d3d86e94369fe01551c3c4dd0df6a87a3cef94a2ace05e83ba86d52ef',
      '1d7001ec95601f37936de9afa352698d53bf40801cc05edcdd243043b9ab2c81',
      '38146d6811a8bb80efa4b5ae2bd9434fb34341d2d7336a3f1305f63aa663cc04',
      'eda8862d04c9cd94ce0212b6501ebade23a47edc9e99b926d3b6f2feeb45a128',
      '58a9da120dd02a4addb4e2da35c0eb7231ed6bd35fb60433fc6fe262b3e2d815',
      'c33ff5f5d59bf45c9a7666cbc3b38d5c134bc8d88acff861db516277d8be12c5',
      '4ff7bfa2e823587217ca304f24e32de0e1d39f73d2621e448d3c676bbd5b2bf3',
      'a308e6cbace0acd44c3d643f802b65aa5ffdbdd4867ade72f0bc8084140f8329',
      'f154747ec814c9325253e1e575f97aaaf0451aa7d43bc76bcc62d5f9eddcf540',
      '08394c60c8871db29f0fd7c72db5c4ef0df302062c77359b00fbb10fd27ec8a6',
      '2c71e874f52f6c12ecf3fb96d270d8260820bae89ea39789542700020a67c352',
      '13217752bfa84ff31cf15f09c1237b3bb505f01d0875b7b6c272eb20948ec8a8',
      'e05a4da3969aacad186463b32f6692c87da53acce21353d5a81b149f6f943bd8',
      'fec33ed4f0e3f42e57c1e5d0a0d7aae326819dccb9624c3393cd6c006a030c1f',
      '894d82bbc18cb9ff2853c5e635de6ff2bd85e608f3b6451a6039011d493a2a4a',
      '51c94d579fc662f45a666e9a2ede41528817248204c832b98b161abb0310c1da',
      '06859b7555c752d749d5dfd38dc0de70296ddafc51d4e931c34c6a0e1185e81c',
    ],
  },
  {
    name: 'head_6fa6ab78.json',
    role: 'head-meta',
    bytes: 748_736,
    sha256: '9c0845ecc74ad420ea199a168328c47470ea408f5964a3897452c57a571d3735',
    url: 'https://huggingface.co/fr4nzzch/butterfly-id-classifier/resolve/4bb06f9080809ca6b3196f49baeea78870a8d1ec/offline/head_6fa6ab78.json',
    parts: ['9c0845ecc74ad420ea199a168328c47470ea408f5964a3897452c57a571d3735'],
  },
  {
    name: 'head_6fa6ab78_fp16.bin',
    role: 'head',
    bytes: 31_430_656,
    sha256: 'd20188e14a19a11eb6f8b82543017ef78314dd89e3e57814d101fe6373112660',
    url: 'https://huggingface.co/fr4nzzch/butterfly-id-classifier/resolve/4bb06f9080809ca6b3196f49baeea78870a8d1ec/offline/head_6fa6ab78_fp16.bin',
    parts: ['d20188e14a19a11eb6f8b82543017ef78314dd89e3e57814d101fe6373112660'],
  },
  SMALL_W2,
  ...PUBLIC_FUSION_FILES,
  ...PUBLIC_IMMATURE_FILES,
]

export const SMALL_PACK_ROLES: readonly FileRole[] = ['detector', 'student', 'head-meta', 'head']

export const FULL_PACK_ROLES: readonly FileRole[] = [
  'detector',
  'encoder',
  'dino-w1c-attn',
  'dino-w1d',
  'fusion-v2-head-meta',
  'fusion-v2-head',
  'immature-head',
  'immature-hierarchy',
  'immature-calibrator',
  'immature-taxonomy',
  'immature-lifestage',
]

export const SHARED_PACK_ROLES: readonly FileRole[] = ['detector']

/** Every model pack this build knows, by id. Packs of lazily loaded features register themselves here. */
export const modelPacks = new Map<string, readonly string[]>([
  ['small', SMALL_PACK_ROLES],
  ['full', FULL_PACK_ROLES],
])

export function rolesForModelPack(kind: string): readonly string[] {
  return modelPacks.get(kind) ?? []
}

/**
 * Roles that some pack other than `kind` still needs: it is downloading now, or all of its files are stored.
 * `recorded` holds packs saved by a feature that is not loaded in this visit.
 */
export function rolesHeldByOthers(
  kind: string,
  files: Record<string, Pick<StoredFileEntry, 'role'>>,
  active: ReadonlySet<string> = new Set(),
  recorded: Record<string, readonly string[]> = {},
): Set<string> {
  const stored = new Set<string>(Object.values(files).map((f) => f.role))
  const held = new Set<string>()
  for (const [id, roles] of [...Object.entries(recorded), ...modelPacks]) {
    if (id !== kind && (active.has(id) || (roles.length > 0 && roles.every((r) => stored.has(r))))) {
      for (const role of roles) held.add(role)
    }
  }
  return held
}

export function filesForModelPack(kind: string): PublicFile[] {
  const roles = new Set<string>(rolesForModelPack(kind))
  return PUBLIC_FILES.filter((f) => roles.has(f.role))
}

export function runtimeFilesForDevice(hasWebGpu: boolean): readonly RuntimeFileDescriptor[] {
  return hasWebGpu ? [...ORT_WASM_FILES, ...ORT_WEBGPU_FILES] : ORT_WASM_FILES
}

export interface StoredFileEntry {
  etag: string
  bytes: number
  role: FileRole
  parts?: string[]
  version?: string
  sha256?: string
  slot?: string
  input?: { size: number }
}

export interface MissingModelBytes {
  /** Exact bytes still needing to be downloaded (weights + missing ORT runtime + license). */
  missingBytes: number
  /** Full pack size including weights + runtime files for this device. */
  totalPackBytes: number
  missingModelFiles: PublicFile[]
  missingRuntimeFiles: RuntimeFileDescriptor[]
  needsDinoLicense: boolean
}

/**
 * Compute exact missing bytes dynamically from installed files + cached ORT runtime files +
 * WebGPU capability (`'gpu' in navigator`). Excludes already-cached shared `wing_seg_s2.onnx` and `ort/*`.
 */
export function calculateMissingModelBytes(
  kind: InstalledModelId,
  storedFiles: Record<string, StoredFileEntry> | null | undefined,
  cachedRuntimePaths: ReadonlySet<string>,
  opts: { hasWebGpu?: boolean; hasDinoLicense?: boolean } = {},
): MissingModelBytes {
  const hasWebGpu =
    opts.hasWebGpu ?? (typeof navigator !== 'undefined' && 'gpu' in navigator)
  const modelFiles = filesForModelPack(kind)
  const runtimeFiles = runtimeFilesForDevice(hasWebGpu)
  const needsLicenseForKind = kind === 'full'
  const needsDinoLicense = needsLicenseForKind && !opts.hasDinoLicense

  const missingModelFiles = modelFiles.filter((f) => {
    const have = storedFiles?.[f.name]
    if (!have) return true
    if (have.sha256 && f.sha256) return have.sha256 !== f.sha256 || have.bytes !== f.bytes
    return have.bytes !== f.bytes
  })
  const missingRuntimeFiles = runtimeFiles.filter((rf) => !cachedRuntimePaths.has(rf.path))

  const modelTotal = modelFiles.reduce((s, f) => s + f.bytes, 0)
  const runtimeTotal = runtimeFiles.reduce((s, f) => s + f.bytes, 0)
  const licenseTotal = needsLicenseForKind ? DINOV3_LICENSE_BYTES : 0

  const missingBytes =
    missingModelFiles.reduce((s, f) => s + f.bytes, 0) +
    missingRuntimeFiles.reduce((s, f) => s + f.bytes, 0) +
    (needsDinoLicense ? DINOV3_LICENSE_BYTES : 0)

  return {
    missingBytes,
    totalPackBytes: modelTotal + runtimeTotal + licenseTotal,
    missingModelFiles,
    missingRuntimeFiles,
    needsDinoLicense,
  }
}

export const MODEL_PAGES = {
  detector: 'https://huggingface.co/fr4nzzch/butterfly-wing-detector-onnx',
  encoder: 'https://huggingface.co/fr4nzzch/bioclip-2.5-vith14-visual-int8-onnx',
  upstreamBioclip: 'https://huggingface.co/imageomics/bioclip-2.5-vith14',
  small: 'https://huggingface.co/fr4nzzch/butterfly-id-small-onnx',
  head: 'https://huggingface.co/fr4nzzch/butterfly-id-classifier',
  fusion: 'https://huggingface.co/fr4nzzch/butterfly-id-slot1-fusion-onnx',
  dinov3License: 'https://github.com/facebookresearch/dinov3/blob/main/LICENSE.md',
} as const
