# Deployment & Preview Guide

## 1. Trusted HTTPS Tailnet Preview (Recommended for Phone & Laptop Testing)

Modern PWA APIs (Service Worker, Cache Storage, `crypto.subtle` SHA-256 verification, `navigator.storage.persist()`, `COOP/COEP` multi-threaded WASM, and native Install App prompts) require a trusted HTTPS secure context (`window.isSecureContext === true`).

Start the production static server locally on port `4177` (which sends `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: credentialless`):

```bash
npm run build
node scripts/preview-server.mjs
```

For persistent, auto-restarting operation, run the static server as a `systemd --user` unit (`~/.config/systemd/user/lepidoptera-id-preview.service`):

```ini
[Unit]
Description=Lepidoptera ID static preview server
After=network.target

[Service]
Type=simple
WorkingDirectory=/path/to/lepidoptera-id
Environment=HOST=127.0.0.1
Environment=PORT=4177
ExecStart=/usr/bin/env node /path/to/lepidoptera-id/scripts/preview-server.mjs
Restart=on-failure
RestartSec=2

[Install]
WantedBy=default.target
```

Enable and start it:

```bash
systemctl --user daemon-reload
systemctl --user enable --now lepidoptera-id-preview.service
```

Expose it exclusively over your Tailnet on HTTPS port `8443` (leaving port `443` untouched):

```bash
tailscale serve --bg --https=8443 http://127.0.0.1:4177
```

Open **`https://<your-tailnet-host>.ts.net:8443`** on any device signed into the Tailnet.

To stop the Tailscale preview later:

```bash
tailscale serve --https=8443 off
```

---

## 2. Enabling Browser CORS on `<primary-server>` (`ithomiini-ikiam.com`)

By default, the app probes `https://ithomiini-ikiam.com/api/public/ai-id/health` before uploading any photo and automatically fails over to `https://fr4nzzch-butterfly-id.hf.space` if CORS is blocked.

To let browsers call `https://ithomiini-ikiam.com/api/public/ai-id` directly from your preview or production origin, add the origin to `PUBLIC_AIID_CORS_ORIGINS` on `<primary-server>` (comma-separated, no trailing slash):

```bash
PUBLIC_AIID_CORS_ORIGINS="https://<your-tailnet-host>.ts.net:8443,https://lepidoptera-id.pages.dev"
```

Restart the `ithomiini_database` backend service after updating the environment variable.

---

## 3. Public Static Hosting

- **Build command:** `npm run build`
- **Build output directory:** `dist`
- **Headers:** `public/_headers` is copied to `dist/_headers`, which Cloudflare and Netlify read. It enables cross-origin isolation (`SharedArrayBuffer`, multi-threaded ONNX Runtime WASM) and keeps `/sw.js` and the start page revalidated. On Nginx, set the same headers in the server block.
- **Do not let the host rewrite files.** The service worker checks every file against its build hash, so turn off HTML or script changes such as analytics injection, email obfuscation and Rocket Loader. A changed file makes the offline install fail.

### File size limit: read this before choosing Cloudflare

`dist/ort/ort-wasm-simd-threaded.asyncify.wasm` is 26.8 MB (26,781,914 bytes). It is the optional WebGPU runtime, downloaded with a model only on devices that support WebGPU. Cloudflare [Pages](https://developers.cloudflare.com/pages/platform/limits/) and [Workers Static Assets](https://developers.cloudflare.com/workers/platform/limits/) both reject any file over 25 MiB (26,214,400 bytes), so `dist/` cannot be deployed there unchanged.

- **Recommended:** a host without that limit, such as your own Nginx or Caddy server. Check the per-file limit of any other host first.
- **To stay on Cloudflare:** serve that one file from R2 or Hugging Face with CORS enabled, and remove it from `dist/ort/`. This needs a code change first: the app currently loads it from its own origin (`ORT_WEBGPU_FILES` in `src/lib/inference/publicModels.ts`).

Pages also redirects `/index.html` to `/`. The service worker already handles this by caching `./` under both names.

### Before making the repository public

`npm run verify-compliance` checks the current files only. Run `node scripts/verify-compliance.mjs --history` as well: the first commits contain private host names and local paths, so publish from a fresh history or a new repository.

---

## 4. GitHub Pages Caveats

If deploying to GitHub Pages:

1. **Single-threaded WASM fallback (COOP/COEP limitation):** GitHub Pages does not allow custom `Cross-Origin-Opener-Policy` or `Cross-Origin-Embedder-Policy` headers. `crossOriginIsolated` will be `false` and `SharedArrayBuffer` will be unavailable; ONNX Runtime Web automatically falls back to single-threaded SIMD WASM (`numThreads = 1`), which remains functional offline but runs slower on large models.
2. **Private repository public-Pages warning:** On standard GitHub plans, enabling GitHub Pages on a **private** repository publishes the built site **publicly** on `*.github.io` to anyone with the URL. Keep private pre-release testing on Tailscale HTTPS (`:8443`) or behind Cloudflare Access until you are ready for public release.
