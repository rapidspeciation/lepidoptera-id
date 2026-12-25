/**
 * Measures what a first Field Mode visit downloads from a built `dist/`: the static boot graph of index.html and
 * the two service worker precache lists. Used by the build budget test and from the command line.
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, posix, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'

function readList(sw, name) {
  const m = new RegExp(`const ${name} = (\\[[\\s\\S]*?\\]);`).exec(sw)
  if (!m) throw new Error(`${name} not found in sw.js`)
  return JSON.parse(m[1]).map((f) => (f === './' ? 'index.html' : f.replace(/^\.\//, '')))
}

/** Scripts, module preloads and stylesheets named in index.html, plus every module they import statically. */
export function staticBootFiles(dist) {
  const html = readFileSync(join(dist, 'index.html'), 'utf8')
  const queue = [...html.matchAll(/(?:src|href)="\.\/(assets\/[^"]+\.(?:js|css))"/g)].map((m) => m[1])
  const seen = new Set()
  while (queue.length) {
    const file = queue.pop()
    if (seen.has(file)) continue
    seen.add(file)
    if (!file.endsWith('.js')) continue
    const code = readFileSync(join(dist, file), 'utf8')
    for (const m of code.matchAll(/(?:^|[;}\s])(?:import|export)\s*(?:[\w*${}\s,]+from\s*)?["'](\.\/[^"']+)["']/g)) {
      queue.push(posix.join(posix.dirname(file), m[1]))
    }
  }
  return ['index.html', ...[...seen].sort()]
}

export function measureShell(dist) {
  const sw = readFileSync(join(dist, 'sw.js'), 'utf8')
  const wire = (f) => statSync(existsSync(join(dist, `${f}.gz`)) ? join(dist, `${f}.gz`) : join(dist, f)).size
  const sum = (files, size) => files.reduce((n, f) => n + size(f), 0)
  const critical = readList(sw, 'CRITICAL_SHELL_ASSETS')
  const optional = readList(sw, 'OPTIONAL_SHELL_ASSETS')
  const boot = staticBootFiles(dist)
  return {
    boot: { files: boot, gzipBytes: sum(boot, (f) => gzipSync(readFileSync(join(dist, f)), { level: 9 }).length) },
    critical: { files: critical, wireBytes: sum(critical, wire), rawBytes: sum(critical, (f) => statSync(join(dist, f)).size) },
    optional: { files: optional, wireBytes: sum(optional, wire) },
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dist = resolve(process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), '../dist'))
  const m = measureShell(dist)
  console.log(`static boot   ${m.boot.files.length} files, ${m.boot.gzipBytes} B gzip: ${m.boot.files.join(', ')}`)
  for (const f of m.boot.files) console.log(`  ${f}: ${statSync(join(dist, f)).size} B raw, ${gzipSync(readFileSync(join(dist, f)), { level: 9 }).length} B gzip`)
  console.log(`critical      ${m.critical.files.length} files, ${m.critical.wireBytes} B wire, ${m.critical.rawBytes} B raw`)
  console.log(`optional      ${m.optional.files.length} files, ${m.optional.wireBytes} B`)
}
