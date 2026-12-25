export const ROOT: string
export const CAM_ID_REGEX: RegExp
export const EXPECTED_DINOV3_SHA256: string
export const IMAGE_EXTENSIONS: Set<string>
export function hasCamId(input: string): boolean
export function scanBufferForCam(
  buf: Buffer,
  filePath?: string,
): { filePath: string; where: 'path' | 'content'; match: string }[]
export function buildImageAllowlist(rootDir: string): Set<string>
export function checkConfirmarGuides(rootDir: string, label?: string): string[]
export function isAllowedImagePath(relPath: string, allowlist: Set<string>): boolean
export function verifyCompliance(repoRoot?: string): {
  ok: boolean
  errors: string[]
  stats: {
    trackedScanned: number
    publicScanned: number
    distScanned: number
    imagesVerified: number
  }
}
export function scanGitHistory(repoRoot?: string): { ok: boolean; errors: string[]; commits: number }
export function isDataJsonFile(rel: string): boolean
