/**
 * Online server inference client:
 * - Probes primary `/health` once per session / endpoint change WITHOUT uploading a photo.
 * - 45s cooldown on CORS-blocked / unreachable primary (`https://ithomiini-ikiam.com/api/public/ai-id`)
 *   with automatic failover to `https://fr4nzzch-butterfly-id.hf.space`.
 * - Bounded HF Space wake retries (25 × 3s), concurrency = 2, abort on cancel/switch,
 *   15s slow-connection callback to offer "Use on-device model".
 * - CropScope mapping: 'union' -> auto, number i -> box=[x1,y1,x2,y2], 'whole' -> yolo=off.
 * - Strict full_leaves validation (`leaf_distribution_complete && length >= 1000 && |sum - 1| <= 1e-3`).
 */
import { canonicalLeaves, loadTaxonNames } from '../taxonomy/taxonNames'
import { parseBetaDisplayCal } from './calibration'
import { parseImmatureId } from './immature'
import type {
  BetaDisplayCal,
  CropScope,
  CropStatus,
  LifeStageFlag,
  NormBox,
  RawInferenceOutput,
  WingBox,
} from './types'

export const DEFAULT_PRIMARY_ENDPOINT = 'https://ithomiini-ikiam.com/api/public/ai-id'
export const DEFAULT_FALLBACK_ENDPOINT = 'https://fr4nzzch-butterfly-id.hf.space'
export const PRIMARY_COOLDOWN_MS = 45_000
export const PRIMARY_TIMEOUT_MS = 15_000
export const HEALTH_TIMEOUT_MS = 4_000
export const SLOW_CALLBACK_MS = 15_000
export const WAKE_RETRIES = 25
export const WAKE_DELAY_MS = 3_000
export const PREDICT_CONCURRENCY = 2
export const MIN_FULL_LEAVES = 1_000

const ENDPOINTS_STORAGE_KEY = 'lep-id:endpoints'
const TRANSIENT_STATUSES = new Set([502, 503, 504, 429])
const VALID_CROP_STATUSES = new Set<CropStatus>([
  'success',
  'centre_crop_fallback',
  'whole_image',
  'single_box',
  'reviewed_full_image_override',
])

export interface EndpointConfig {
  primary: string
  fallback: string
}

export function isValidHttpsEndpoint(url: string): boolean {
  try {
    const u = new URL(url.trim())
    return u.protocol === 'https:' || (u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost'))
  } catch {
    return false
  }
}

export function normalizeEndpoint(url: string): string {
  return url.trim().replace(/\/+$/, '')
}

export function hostOfEndpoint(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

export function loadEndpointConfig(): EndpointConfig {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(ENDPOINTS_STORAGE_KEY) : null
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<EndpointConfig>
      if (parsed.primary && isValidHttpsEndpoint(parsed.primary)) {
        return {
          primary: normalizeEndpoint(parsed.primary),
          fallback:
            parsed.fallback && isValidHttpsEndpoint(parsed.fallback)
              ? normalizeEndpoint(parsed.fallback)
              : DEFAULT_FALLBACK_ENDPOINT,
        }
      }
    }
  } catch {
    /* ignore */
  }
  return {
    primary: DEFAULT_PRIMARY_ENDPOINT,
    fallback: DEFAULT_FALLBACK_ENDPOINT,
  }
}

export function saveEndpointConfig(cfg: EndpointConfig): void {
  const clean: EndpointConfig = {
    primary: normalizeEndpoint(cfg.primary),
    fallback: normalizeEndpoint(cfg.fallback),
  }
  if (!isValidHttpsEndpoint(clean.primary)) throw new Error('Invalid primary endpoint URL')
  if (clean.fallback && !isValidHttpsEndpoint(clean.fallback)) throw new Error('Invalid fallback endpoint URL')
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(ENDPOINTS_STORAGE_KEY, JSON.stringify(clean))
    }
  } catch {
    /* ignore */
  }
  resetServerProbeState()
}

export function restoreDefaultEndpoints(): EndpointConfig {
  try {
    if (typeof localStorage !== 'undefined') localStorage.removeItem(ENDPOINTS_STORAGE_KEY)
  } catch {
    /* ignore */
  }
  resetServerProbeState()
  return { primary: DEFAULT_PRIMARY_ENDPOINT, fallback: DEFAULT_FALLBACK_ENDPOINT }
}

/**
 * Strict validation of server full leaf distribution before client-side geo re-ranking:
 * requires `leaf_distribution_complete === true`, `full_leaves.length >= 1000`,
 * unique non-empty names, finite non-negative probabilities, and `|sum - 1| <= 1e-3`.
 */
export function validateFullLeaves(result: {
  leaf_distribution_complete?: unknown
  full_leaves?: unknown
  leaves?: unknown
  mock?: unknown
}): { leaves: [string, number][]; complete: boolean } {
  const full = result?.full_leaves
  if (
    result?.leaf_distribution_complete === true &&
    !result?.mock &&
    Array.isArray(full) &&
    full.length >= MIN_FULL_LEAVES
  ) {
    let total = 0
    const seen = new Set<string>()
    let valid = true
    for (const entry of full) {
      if (
        !Array.isArray(entry) ||
        entry.length !== 2 ||
        typeof entry[0] !== 'string' ||
        !entry[0] ||
        seen.has(entry[0]) ||
        typeof entry[1] !== 'number' ||
        !Number.isFinite(entry[1]) ||
        entry[1] < 0
      ) {
        valid = false
        break
      }
      seen.add(entry[0])
      total += entry[1]
    }
    if (valid && Math.abs(total - 1) <= 1e-3) {
      return { leaves: full as [string, number][], complete: true }
    }
  }
  const fallback = Array.isArray(result?.leaves)
    ? (result.leaves as unknown[]).filter(
        (e): e is [string, number] =>
          Array.isArray(e) && e.length === 2 && typeof e[0] === 'string' && typeof e[1] === 'number',
      )
    : []
  return { leaves: fallback, complete: false }
}

function normalizeLifeStage(raw: unknown): LifeStageFlag | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const flag = typeof o.flag === 'string' ? o.flag : ''
  const notAdult = Number(o.not_adult ?? o.notAdult ?? 0)
  if (!flag || !Number.isFinite(notAdult)) return null
  return { flag, notAdult }
}

function parseBoxes(raw: unknown): WingBox[] {
  if (!Array.isArray(raw)) return []
  const out: WingBox[] = []
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i]
    if (Array.isArray(item) && item.length >= 4) {
      const box = item.slice(0, 4).map(Number) as NormBox
      if (box.every(Number.isFinite)) {
        out.push({ index: out.length, box, confidence: Number(item[4] ?? 1) || 1 })
      }
    } else if (item && typeof item === 'object' && Array.isArray((item as { box?: unknown }).box)) {
      const box = ((item as { box: unknown[] }).box).slice(0, 4).map(Number) as NormBox
      if (box.length === 4 && box.every(Number.isFinite)) {
        out.push({ index: out.length, box, confidence: Number((item as { confidence?: unknown }).confidence ?? 1) || 1 })
      }
    }
  }
  return out
}

export interface ServerClientOptions {
  endpoints?: EndpointConfig
  fetchImpl?: typeof fetch
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  onStateChange?: () => void
}

interface ProbeState {
  probedKey: string | null
  primaryHealthy: boolean
  primaryCooldownUntil: number
}

const sharedProbe: ProbeState = {
  probedKey: null,
  primaryHealthy: true,
  primaryCooldownUntil: 0,
}

/** `modelVersion` when the server names no revision. */
const UNNAMED_REVISION = 'server'

type PredictionIdentity =
  | { kind: 'revision'; value: string }
  | { kind: 'head'; value: string }
  | { kind: 'unnamed' }

interface MetadataCal {
  revision: string | null
  head: string | null
  cal: BetaDisplayCal | null
}

/** Session outcomes per `${base}|${identityKey}`. Failures are kept too, so weak signal never re-waits per photo. */
const metadataBetaCache = new Map<string, BetaDisplayCal | null>()
/** Last identity key each endpoint answered with: tells whether the next upload needs `/metadata` at all. */
const lastRevision = new Map<string, string>()

export function resetServerProbeState(): void {
  sharedProbe.probedKey = null
  sharedProbe.primaryHealthy = true
  sharedProbe.primaryCooldownUntil = 0
  metadataBetaCache.clear()
  lastRevision.clear()
}

export function createServerClient(opts: ServerClientOptions = {}) {
  const fetchImpl = opts.fetchImpl ?? ((...a) => globalThis.fetch(...a))
  const now = opts.now ?? (() => Date.now())
  const sleep = opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)))
  const getConfig = () => opts.endpoints ?? loadEndpointConfig()
  const notifyState = () => {
    try {
      opts.onStateChange?.()
    } catch {
      /* ignore */
    }
  }

  const isPrimaryInCooldown = () => {
    const cfg = getConfig()
    return !!cfg.fallback && now() < sharedProbe.primaryCooldownUntil
  }

  const enterPrimaryCooldown = () => {
    const cfg = getConfig()
    if (cfg.fallback) {
      sharedProbe.primaryHealthy = false
      sharedProbe.primaryCooldownUntil = now() + PRIMARY_COOLDOWN_MS
      notifyState()
    }
  }

  function resolveCachedActiveEndpoint(cfg: EndpointConfig): { usePrimary: boolean; activeEndpoint: string } {
    const key = `${cfg.primary}|${cfg.fallback}`
    const cooldownActive = Boolean(cfg.fallback) && now() < sharedProbe.primaryCooldownUntil
    if (sharedProbe.probedKey === key) {
      // While healthy -> primary. While unhealthy & inside cooldown -> fallback.
      // Once cooldown expires -> primary will be re-probed on the next request.
      const usePrimary = !cfg.fallback || !cooldownActive
      return { usePrimary, activeEndpoint: usePrimary ? cfg.primary : cfg.fallback }
    }
    const usePrimary = !cooldownActive
    return { usePrimary, activeEndpoint: usePrimary ? cfg.primary : cfg.fallback || cfg.primary }
  }

  async function fetchWithTimeout(
    url: string,
    init: RequestInit,
    timeoutMs: number,
    outerSignal?: AbortSignal,
  ): Promise<Response> {
    const ac = new AbortController()
    const onOuterAbort = () => ac.abort(outerSignal?.reason)
    if (outerSignal?.aborted) throw outerSignal.reason ?? new DOMException('Aborted', 'AbortError')
    outerSignal?.addEventListener('abort', onOuterAbort, { once: true })
    const timer =
      timeoutMs > 0
        ? setTimeout(() => ac.abort(Object.assign(new Error('Request timed out'), { name: 'TimeoutError', transient: true })), timeoutMs)
        : null
    try {
      return await fetchImpl(url, { ...init, signal: ac.signal })
    } finally {
      if (timer) clearTimeout(timer)
      outerSignal?.removeEventListener('abort', onOuterAbort)
    }
  }

  /** Never rejects: a missing calibration means raw shares, not a failed identification. */
  async function fetchMetadataCal(base: string, signal?: AbortSignal): Promise<MetadataCal> {
    try {
      const res = await fetchWithTimeout(
        `${base}/metadata`,
        { method: 'GET', mode: 'cors', cache: 'no-store' },
        HEALTH_TIMEOUT_MS,
        signal,
      )
      if (!res.ok) return { revision: null, head: null, cal: null }
      const meta = (await res.json()) as Record<string, unknown>
      return {
        revision: typeof meta?.pipeline_revision === 'string' ? meta.pipeline_revision : null,
        head: typeof meta?.head === 'string' ? meta.head : null,
        cal: parseBetaDisplayCal(meta?.beta_calibration),
      }
    } catch {
      return { revision: null, head: null, cal: null }
    }
  }

  /** Start `/metadata` beside the upload unless this endpoint's current revision is already settled. */
  function prefetchMetadata(base: string, signal?: AbortSignal): Promise<MetadataCal> | null {
    const rev = lastRevision.get(base)
    if (rev !== undefined && metadataBetaCache.has(`${base}|${rev}`)) return null
    return fetchMetadataCal(base, signal)
  }

  function identityCacheKey(identity: PredictionIdentity): string {
    return identity.kind === 'unnamed' ? 'unnamed' : `${identity.kind}:${identity.value}`
  }

  async function resolveMetadataCal(
    base: string,
    identity: PredictionIdentity,
    prefetched: Promise<MetadataCal> | null,
    signal?: AbortSignal,
  ): Promise<BetaDisplayCal | null> {
    const idKey = identityCacheKey(identity)
    const key = `${base}|${idKey}`
    if (!metadataBetaCache.has(key)) {
      const meta = await (prefetched ?? fetchMetadataCal(base, signal))
      if (signal?.aborted) return null
      // Match explicit pipeline revisions first (never accepting a conflicting revision even if head matches),
      // compare heads only for head-only predictions, and accept unnamed metadata only when both sides are unnamed.
      const matches =
        identity.kind === 'revision'
          ? meta.revision === identity.value
          : identity.kind === 'head'
            ? meta.head === identity.value
            : !meta.revision && !meta.head
      metadataBetaCache.set(key, matches ? meta.cal : null)
    }
    lastRevision.set(base, idKey)
    return metadataBetaCache.get(key) ?? null
  }

  /** Probe primary `/health` once per session / endpoint change (and again after 45s cooldown expires) without uploading any photo. */
  async function probePrimary(force = false): Promise<{ healthy: boolean; activeEndpoint: string; ms: number }> {
    const cfg = getConfig()
    const key = `${cfg.primary}|${cfg.fallback}`
    if (!force && sharedProbe.probedKey === key && (sharedProbe.primaryHealthy || isPrimaryInCooldown())) {
      const { usePrimary, activeEndpoint } = resolveCachedActiveEndpoint(cfg)
      return { healthy: usePrimary, activeEndpoint, ms: 0 }
    }
    const t0 = now()
    try {
      const res = await fetchWithTimeout(`${cfg.primary}/health`, { method: 'GET', mode: 'cors', cache: 'no-store' }, HEALTH_TIMEOUT_MS)
      const ok = res.ok
      sharedProbe.probedKey = key
      if (ok) {
        sharedProbe.primaryHealthy = true
        sharedProbe.primaryCooldownUntil = 0
        notifyState()
        return { healthy: true, activeEndpoint: cfg.primary, ms: Math.max(0, now() - t0) }
      }
      enterPrimaryCooldown()
      return { healthy: false, activeEndpoint: cfg.fallback || cfg.primary, ms: Math.max(0, now() - t0) }
    } catch {
      sharedProbe.probedKey = key
      enterPrimaryCooldown()
      return { healthy: false, activeEndpoint: cfg.fallback || cfg.primary, ms: Math.max(0, now() - t0) }
    }
  }

  async function testConnection(): Promise<{
    ok: boolean
    usedFallback: boolean
    host: string
    ms: number
  }> {
    const cfg = getConfig()
    const p = await probePrimary(true)
    if (p.healthy) return { ok: true, usedFallback: false, host: hostOfEndpoint(cfg.primary), ms: p.ms }
    if (!cfg.fallback) return { ok: false, usedFallback: false, host: hostOfEndpoint(cfg.primary), ms: p.ms }
    const t0 = now()
    try {
      const res = await fetchWithTimeout(`${cfg.fallback}/health`, { method: 'GET', mode: 'cors', cache: 'no-store' }, HEALTH_TIMEOUT_MS)
      if (res.ok) return { ok: true, usedFallback: true, host: hostOfEndpoint(cfg.fallback), ms: Math.max(0, now() - t0) }
    } catch {
      /* fallback unreachable */
    }
    return { ok: false, usedFallback: true, host: hostOfEndpoint(cfg.fallback), ms: Math.max(0, now() - t0) }
  }

  function activeHost(): string {
    const cfg = getConfig()
    return hostOfEndpoint(resolveCachedActiveEndpoint(cfg).activeEndpoint)
  }

  function configuredHosts(): { primary: string; fallback: string | null } {
    const cfg = getConfig()
    const primary = hostOfEndpoint(cfg.primary)
    const fallback = cfg.fallback ? hostOfEndpoint(cfg.fallback) : null
    return { primary, fallback: fallback && fallback !== primary ? fallback : null }
  }

  async function predict(input: {
    blob: Blob
    scope?: CropScope
    boxCoords?: NormBox | null
    signal?: AbortSignal
    onWaking?: (attempt: number) => void
    onSlowConnection?: () => void
  }): Promise<RawInferenceOutput> {
    const cfg = getConfig()
    const scope = input.scope ?? 'union'
    const t0 = now()

    const slowTimer = input.onSlowConnection
      ? setTimeout(() => {
          if (!input.signal?.aborted) input.onSlowConnection?.()
        }, SLOW_CALLBACK_MS)
      : null

    const makeForm = () => {
      const form = new FormData()
      // Fixed name: the original often holds a collector, locality or voucher and must stay on the device.
      form.append('images', input.blob, 'photo.jpg')
      if (scope === 'whole') {
        form.append('yolo', 'off')
      } else if (typeof scope === 'number' && input.boxCoords) {
        form.append('box', JSON.stringify(input.boxCoords))
      }
      return form
    }

    const postOnce = async (base: string, timeoutMs: number) => {
      const res = await fetchWithTimeout(
        `${base}/predict_raw`,
        { method: 'POST', mode: 'cors', body: makeForm() },
        timeoutMs,
        input.signal,
      )
      if (!res.ok) {
        const err = Object.assign(new Error(`Backend ${res.status}`), {
          status: res.status,
          transient: TRANSIENT_STATUSES.has(res.status),
          failover: res.status >= 500 || res.status === 429,
        })
        throw err
      }
      return (await res.json()) as Record<string, unknown>
    }

    const isHttpWakeStatus = (e: unknown) => {
      if (!e || typeof e !== 'object') return false
      const st = (e as { status?: number }).status
      return typeof st === 'number' && TRANSIENT_STATUSES.has(st)
    }

    const isNetworkError = (e: unknown) => {
      if (!e || typeof e !== 'object') return false
      const err = e as { name?: string; status?: number; message?: string }
      if (err.name === 'AbortError' || typeof err.status === 'number') return false
      return /Failed to fetch|NetworkError|Load failed|TimeoutError|ERR_INTERNET_DISCONNECTED/i.test(
        `${err.name ?? ''} ${err.message ?? ''}`,
      )
    }

    const isTransient = (e: unknown) => isHttpWakeStatus(e) || isNetworkError(e)

    const postWithWake = async (base: string) => {
      let lastErr: unknown
      let networkAttempts = 0
      for (let attempt = 0; attempt <= WAKE_RETRIES; attempt++) {
        if (input.signal?.aborted) throw new DOMException('Aborted', 'AbortError')
        try {
          return await postOnce(base, 0)
        } catch (err) {
          lastErr = err
          if (isNetworkError(err)) {
            networkAttempts++
            // Do not hang 75s when actually offline; fail fast as networkUnreachable after at most 1 retry if online
            const browserOffline = typeof navigator !== 'undefined' && navigator.onLine === false
            if (browserOffline || networkAttempts >= 2) {
              throw Object.assign(err instanceof Error ? err : new Error(String(err)), {
                networkUnreachable: true,
              })
            }
            input.onWaking?.(attempt + 1)
            await sleep(WAKE_DELAY_MS)
            continue
          }
          if (!isHttpWakeStatus(err) || attempt === WAKE_RETRIES) break
          input.onWaking?.(attempt + 1)
          await sleep(WAKE_DELAY_MS)
        }
      }
      throw lastErr
    }

    try {
      // Probe primary once per session without uploading photo so CORS-blocked primary never wastes an upload!
      const probe = await probePrimary(false)
      let json: Record<string, unknown>
      let usedBase = probe.activeEndpoint
      let metadata = prefetchMetadata(usedBase, input.signal)

      if (probe.healthy && cfg.fallback && usedBase === cfg.primary) {
        try {
          json = await postOnce(cfg.primary, PRIMARY_TIMEOUT_MS)
        } catch (err) {
          if (input.signal?.aborted) throw err
          const shouldFailover =
            isTransient(err) || Boolean((err as { failover?: boolean })?.failover)
          if (!shouldFailover) throw err
          enterPrimaryCooldown()
          usedBase = cfg.fallback
          metadata = prefetchMetadata(usedBase, input.signal)
          json = await postWithWake(cfg.fallback)
        }
      } else {
        json = await postWithWake(usedBase)
      }

      await loadTaxonNames().catch(() => false)
      const r = ((json.results as unknown[])?.[0] ?? {}) as Record<string, unknown>
      const { leaves, complete } = validateFullLeaves(r)
      const canonLeaves = canonicalLeaves(leaves)
      const boxes = parseBoxes(r.boxes)
      const wingBox =
        Array.isArray(r.wing_box) && r.wing_box.length === 4
          ? (r.wing_box.map(Number) as NormBox)
          : null
      const inlineBetaCal = parseBetaDisplayCal(r.beta_calibration ?? json.beta_calibration)
      const explicitRevision =
        typeof r.pipeline_revision === 'string' && r.pipeline_revision
          ? r.pipeline_revision
          : typeof json.model_version === 'string' && json.model_version
            ? json.model_version
            : null
      const explicitHead =
        typeof r.head === 'string' && r.head
          ? r.head
          : typeof r.head_version === 'string' && r.head_version
            ? r.head_version
            : null
      const predictionIdentity: PredictionIdentity = explicitRevision
        ? { kind: 'revision', value: explicitRevision }
        : explicitHead
          ? { kind: 'head', value: explicitHead }
          : { kind: 'unnamed' }
      const modelVersion = explicitRevision ?? explicitHead ?? UNNAMED_REVISION
      const betaCal =
        inlineBetaCal ??
        (json.mock ? null : await resolveMetadataCal(usedBase, predictionIdentity, metadata, input.signal))
      const serverCropStatus =
        typeof r.crop_status === 'string' && VALID_CROP_STATUSES.has(r.crop_status as CropStatus)
          ? (r.crop_status as CropStatus)
          : null

      return {
        source: 'server',
        modelKind: 'server',
        modelVersion,
        endpointHost: hostOfEndpoint(usedBase),
        scope,
        fullLeaves: canonLeaves,
        leafDistributionComplete: complete,
        wingBox,
        boxes,
        cropStatus:
          serverCropStatus ??
          (scope === 'whole'
            ? 'whole_image'
            : typeof scope === 'number'
              ? 'single_box'
              : wingBox
                ? 'success'
                : 'centre_crop_fallback'),
        attnRecrop: Boolean(r.attn_recrop),
        immatureId: parseImmatureId(r.immature_id),
        lifeStage: normalizeLifeStage(r.life_stage),
        betaCal,
        ms: Math.max(0, now() - t0),
      }
    } finally {
      if (slowTimer) clearTimeout(slowTimer)
    }
  }

  /** Run a batch of server predictions with concurrency=2, streaming results as each lands. */
  async function predictBatch<T extends { blob: Blob }>(
    items: readonly T[],
    callbacks: {
      signal?: AbortSignal
      onStart?: (index: number) => void
      onResult?: (raw: RawInferenceOutput, index: number) => void
      onError?: (err: unknown, index: number) => void
      onWaking?: (index: number, attempt: number) => void
      onSlowConnection?: (index: number) => void
    } = {},
  ): Promise<void> {
    let next = 0
    const worker = async () => {
      while (next < items.length) {
        if (callbacks.signal?.aborted) return
        const i = next++
        try {
          callbacks.onStart?.(i)
          const raw = await predict({
            blob: items[i].blob,
            signal: callbacks.signal,
            onWaking: (a) => callbacks.onWaking?.(i, a),
            onSlowConnection: () => callbacks.onSlowConnection?.(i),
          })
          callbacks.onResult?.(raw, i)
        } catch (err) {
          callbacks.onError?.(err, i)
        }
      }
    }
    const n = Math.max(1, Math.min(PREDICT_CONCURRENCY, items.length))
    await Promise.all(Array.from({ length: n }, worker))
  }

  return {
    probePrimary,
    testConnection,
    activeHost,
    configuredHosts,
    isPrimaryInCooldown,
    predict,
    predictBatch,
  }
}
