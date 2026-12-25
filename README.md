# Lepidoptera ID

Standalone offline-first Progressive Web App for Neotropical butterfly and moth identification, wing-to-reference comparison, and bilingual **Confirmar** visual field guides.

**Live app:** [rapidspeciation.github.io/lepidoptera-id](https://rapidspeciation.github.io/lepidoptera-id/)

**Built with DINOv3.**

## Key Features

- **Dual-Mode Identification Engine (`Auto` / `On-Device` / `Server`):**
  - Runs ONNX Runtime Web inside a dedicated Web Worker (`src/workers/inference.worker.ts`) with resumable 32 MiB SHA-256 part verification and 4 MiB HTTP Range checkpoints.
  - Supports **Fast** (`student_W2` + `head_6fa6ab78`, 83.9 MB incl. WASM runtime) and **Full + Immature** (3-backbone Slot 1 fusion + ImmLep-v1 caterpillar/pupa/egg stage routing, 790.6 MB incl. WASM runtime; +26.9 MB WebGPU runtime when supported).
  - Optional online Server inference with `/health` primary probing, 45s CORS/unreachable cooldown, automatic failover to Hugging Face Space, and EXIF/GPS stripping before upload.
- **Sticky Side-by-Side Comparison & Crop Scopes:**
  - Numbered two-tone wing-box overlays, individual wing vs. union vs. whole-photo scopes (full offline & server parity), and Zoom-to-wings framing.
  - Field references (curated verified iNaturalist Open Data metadata + live Research Grade fallback) and Museum references (154 pre-cropped wing-only plates + live GBIF fallback) with country filtering, preferred subspecies, and full-viewport `PhotoLightbox`.
- **Client-Side 100 km Geographic Prior:**
  - Instant `Any ↔ Country ↔ Ecuador Region ↔ GPS/Map` re-ranking using WGT1 binary spatial GBIF tiles with zero model re-inference.
- **Confirmar Guides (91) & All Taxa (15,300) Browser:**
  - Collapsible taxonomy tree, diacritic-folded offline search across species and synonyms, region & structured surface filters, and audited bilingual field notes.
  - Guides are native pages: text, labels and arrows are drawn live over language-neutral panels, so EN ↔ ES switches instantly and all text works offline without any pack.
  - Any guide exports to PDF on demand, on the device, in the current language (offline once its panels are saved). No PDFs are shipped or downloaded.
- **Offline Packs & Local History:**
  - Manage downloadable AI models, museum wing crops, field thumbnails, and one bilingual Confirmar guides pack (91 guides, 369 step panels and 91 previews, 6.3 MB) in a protected Cache Storage bucket (`lepidoptera-id-packs-v1`) alongside a 30-photo on-device IndexedDB history log with one-tap reprocessing.

## Licenses & Attribution (ADR-0005)

| Component / Asset | License | Notice / Source |
|---|---|---|
| Application source code | MIT | See [LICENSE](LICENSE) |
| Full + Immature representations (DINOv3) | Meta DINOv3 License | **Built with DINOv3.** Full text in [public/licenses/DINOv3-LICENSE.txt](public/licenses/DINOv3-LICENSE.txt) |
| BioCLIP 2.5 ViT-H/14 visual encoder | MIT | Upstream `imageomics/bioclip-2.5-vith14` |
| ONNX Runtime Web (`1.30.0`) | MIT | Self-hosted from `onnxruntime-web` |
| Museum wing-only plates (154) & Confirmar studio guides (74) | Project attribution | Ikiam / Wellcome Sanger Institute |
| Confirmar field-photo guides (17) | Creative Commons | iNaturalist photos, credited in the footer of each guide and its PDF |
| Field exemplar thumbnails | Creative Commons / Public Domain | Unmodified iNaturalist Open Data S3 URLs with per-photo creator, license, and observation links |
| Third-party notices | Various | See [public/licenses/THIRD-PARTY.txt](public/licenses/THIRD-PARTY.txt) |

## Development & Verification

```bash
# Install dependencies
npm install

# Refresh generated data assets (museum wing index, Confirmar guides, panels and thumbnails, field metadata)
npm run prepare-assets

# Start local dev server (with COOP/COEP headers)
npm run dev

# Run unit tests (Vitest)
npm run test

# Type-check and build production bundle (dist/ + injected sw.js shell precache)
npm run build

# Run release compliance gate (asset allowlist, license SHA-256, mandatory notices)
npm run verify-compliance

# Serve production dist/ locally on http://127.0.0.1:4177
npm run preview
```
