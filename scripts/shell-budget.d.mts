export function staticBootFiles(dist: string): string[]
export function measureShell(dist: string): {
  boot: { files: string[]; gzipBytes: number }
  critical: { files: string[]; wireBytes: number; rawBytes: number }
  optional: { files: string[]; wireBytes: number }
}
