#!/usr/bin/env node
/**
 * Local HTTPS-ready static preview server for dist/ on 127.0.0.1:4177.
 * Sends COOP: same-origin + COEP: credentialless, proper MIME types, precompressed
 * asset support (.br / .gz), and SPA fallback. Fronted by Tailscale serve on :8443.
 */

import { createReadStream, existsSync, realpathSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, extname, join, normalize, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const DIST = resolve(__dirname, '../dist')
const HOST = process.env.HOST || '127.0.0.1'
const PORT = Number(process.env.PORT || 4177)
/** Optional folder with model files that are not public yet, served read-only below /staging-models/. */
const STAGING = process.env.STAGING_MODELS_DIR ? realpathSync(resolve(process.env.STAGING_MODELS_DIR)) : null

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
  '.gz': 'application/gzip',
  '.br': 'application/octet-stream',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
}

function sendFile(req, res, filePath, encoding = null, contentType = null) {
  const st = statSync(filePath)
  const ext = extname(filePath).toLowerCase()
  const headers = {
    'Content-Type': contentType || MIME[ext] || 'application/octet-stream',
    'Content-Length': st.size,
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Embedder-Policy': 'credentialless',
    'Cache-Control':
      /\/(?:sw\.js|index\.html)(?:\.gz|\.br)?$/.test(filePath)
        ? 'no-cache'
        : 'public, max-age=3600',
  }
  if (encoding) {
    headers['Content-Encoding'] = encoding
    headers['Vary'] = 'Accept-Encoding'
  }
  res.writeHead(200, headers)
  if (req.method === 'HEAD') {
    res.end()
    return
  }
  createReadStream(filePath).pipe(res)
}

/** One byte range per request, which is all a resumed download needs. */
function sendStaged(req, res, name) {
  const headers = {
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Embedder-Policy': 'credentialless',
    'Cache-Control': 'no-store',
    'Accept-Ranges': 'bytes',
  }
  const plain = (status, extra = {}) => {
    res.writeHead(status, { ...headers, ...extra, 'Content-Type': 'text/plain; charset=utf-8' })
    res.end()
  }
  if (!STAGING || name.includes('\0')) return plain(404)
  let file
  try {
    // Resolves links too, so nothing outside the folder can be reached.
    file = realpathSync(join(STAGING, normalize(`/${name}`)))
  } catch {
    return plain(404)
  }
  if (!file.startsWith(STAGING + sep) || !statSync(file).isFile()) return plain(404)
  const { size } = statSync(file)
  headers['Content-Type'] = MIME[extname(file).toLowerCase()] || 'application/octet-stream'
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '')
  let [start, end, status] = [0, size - 1, 200]
  if (m && (m[1] || m[2])) {
    status = 206
    start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]))
    if (m[1] && m[2]) end = Math.min(end, Number(m[2]))
    if (start > end) return plain(416, { 'Content-Range': `bytes */${size}` })
    headers['Content-Range'] = `bytes ${start}-${end}/${size}`
  }
  res.writeHead(status, { ...headers, 'Content-Length': size ? end - start + 1 : 0 })
  if (req.method === 'HEAD' || !size) return res.end()
  createReadStream(file, { start, end }).pipe(res)
}

const server = createServer((req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('Method Not Allowed')
    return
  }
  let pathname
  try {
    const url = new URL(req.url || '/', `http://${HOST}:${PORT}`)
    pathname = decodeURIComponent(url.pathname)
  } catch {
    res.writeHead(400, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'credentialless',
    })
    res.end('Bad Request')
    return
  }
  if (pathname.startsWith('/staging-models/')) return sendStaged(req, res, pathname.slice('/staging-models/'.length))
  if (pathname === '/') pathname = '/index.html'
  const safePath = normalize(pathname).replace(/^(\.\.(\/|\\|$))+/, '')
  let target = join(DIST, safePath)

  if (!target.startsWith(DIST)) {
    res.writeHead(403)
    res.end('Forbidden')
    return
  }

  if (existsSync(target) && statSync(target).isDirectory()) {
    target = join(target, 'index.html')
  }

  if (!extname(safePath) && !existsSync(target)) target = join(DIST, 'index.html')
  if (existsSync(target) && statSync(target).isFile()) {
    const ext = extname(target).toLowerCase()
    if (ext !== '.gz' && ext !== '.br') {
      res.setHeader('Vary', 'Accept-Encoding')
      const weights = new Map(String(req.headers['accept-encoding'] || '').toLowerCase()
        .split(',').map((token) => {
          const [name, weight = '1'] = token.trim().split(/\s*;\s*q\s*=\s*/)
          return [name, Number(weight)]
        }))
      const quality = (name) => weights.get(name) ?? weights.get('*') ?? 0
      for (const encoding of ['br', 'gzip'].sort((a, b) => quality(b) - quality(a))) {
        const sidecar = target + (encoding === 'gzip' ? '.gz' : '.br')
        if (quality(encoding) > 0 && existsSync(sidecar)) {
          return sendFile(req, res, sidecar, encoding, MIME[ext])
        }
      }
    }
    return sendFile(req, res, target)
  }

  res.writeHead(404, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Embedder-Policy': 'credentialless',
  })
  res.end('Not Found')
})

server.listen(PORT, HOST, () => {
  console.log(`Lepidoptera ID preview server running at http://${HOST}:${PORT} (dist: ${DIST})`)
})
