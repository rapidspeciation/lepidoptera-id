/**
 * Resumable HTTP fetch helper shared by model packs and media packs:
 * stall detection, online/offline pause & wake, exponential backoff, and Content-Range parsing.
 */

export type FailKind = 'network' | 'server' | 'refused' | 'changed' | 'corrupt' | 'cancelled'

export class DownloadError extends Error {
  constructor(
    readonly kind: FailKind,
    message: string = kind,
  ) {
    super(message)
    this.name = 'DownloadError'
  }
}

export const isQuotaError = (err: unknown): boolean =>
  /quota/i.test(`${(err as Error)?.name ?? ''} ${(err as Error)?.message ?? ''}`)

/** Stable code for the UI, which owns the translated message. Internal messages stay in the console. */
export type TransferErrorCode = 'quota' | 'network' | 'corrupt' | 'busy' | 'incomplete' | 'server' | 'failed'

export function transferErrorCode(err: unknown): TransferErrorCode {
  if (isQuotaError(err)) return 'quota'
  if (!(err instanceof DownloadError)) return 'failed'
  if (err.kind === 'network') return 'network'
  if (err.kind === 'corrupt' || err.kind === 'changed') return 'corrupt'
  if (err.message === 'another-model-download-active') return 'busy'
  if (err.message === 'Incomplete field pack') return 'incomplete'
  return err.kind === 'server' || /^HTTP \d/.test(err.message) ? 'server' : 'failed'
}

export const timing = {
  stall: 20_000,
  base: 1000,
  max: 30_000,
  serverTries: 6,
}

const hasWindow = () => typeof addEventListener === 'function'
const offlineNow = () => typeof navigator !== 'undefined' && navigator.onLine === false

export function nextTry(attempt: number, signal?: AbortSignal): Promise<void> {
  const backoff = Math.min(timing.max, timing.base * 2 ** Math.max(0, attempt - 1))
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', finish)
      if (hasWindow()) {
        removeEventListener('online', finish)
        if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible)
      }
      resolve()
    }
    const onVisible = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible' && !offlineNow()) finish()
    }
    signal?.addEventListener('abort', finish)
    if (hasWindow()) {
      addEventListener('online', finish)
      if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible)
    }
    timer = setTimeout(finish, offlineNow() ? Math.max(backoff, 60_000) : backoff)
  })
}

export async function request<T>(
  url: string,
  init: RequestInit,
  body: (r: Response, read: () => Promise<ReadableStreamReadResult<Uint8Array>>) => Promise<T>,
  signal?: AbortSignal,
  flowing: () => void = () => {},
  fetchImpl: typeof fetch = (...a) => globalThis.fetch(...a),
): Promise<T> {
  const ctl = new AbortController()
  const cancel = () => ctl.abort()
  signal?.addEventListener('abort', cancel)
  let timer: ReturnType<typeof setTimeout> | undefined
  let stalled = false
  const arm = () => {
    clearTimeout(timer)
    timer = setTimeout(() => {
      stalled = true
      ctl.abort()
    }, timing.stall)
  }
  const cut = () => ctl.abort()
  const net = (err: unknown) =>
    signal?.aborted
      ? new DownloadError('cancelled')
      : new DownloadError('network', stalled ? 'stalled' : String((err as Error)?.message ?? err))
  if (hasWindow()) addEventListener('offline', cut)
  try {
    if (signal?.aborted) throw new DownloadError('cancelled')
    arm()
    const r = await fetchImpl(url, { ...init, signal: ctl.signal }).catch((err) => Promise.reject(net(err)))
    arm()
    const reader = r.body?.getReader()
    let whole: Uint8Array | null = null
    let first = true
    const read = async (): Promise<ReadableStreamReadResult<Uint8Array>> => {
      let out: ReadableStreamReadResult<Uint8Array>
      try {
        if (!reader) {
          if (whole) return { done: true, value: undefined }
          whole = new Uint8Array(await r.arrayBuffer())
          out = { done: false, value: whole }
        } else {
          out = await reader.read()
        }
      } catch (err) {
        throw net(err)
      }
      arm()
      if (first && !out.done && out.value && out.value.length) {
        first = false
        flowing()
      }
      return out
    }
    try {
      return await body(r, read)
    } finally {
      reader?.cancel().catch(() => {})
    }
  } finally {
    clearTimeout(timer)
    ctl.abort()
    signal?.removeEventListener('abort', cancel)
    if (hasWindow()) removeEventListener('offline', cut)
  }
}

export function statusError(status: number, ok: number[]): DownloadError | null {
  if (ok.includes(status)) return null
  if (status >= 500 || status === 408 || status === 429) return new DownloadError('server', `HTTP ${status}`)
  return new DownloadError('refused', `HTTP ${status}`)
}

export async function retry<T>(
  step: (flowing: () => void) => Promise<T>,
  waiting: (on: boolean) => void = () => {},
  signal?: AbortSignal,
): Promise<T> {
  let server = 0
  let attempt = 0
  let waitingNow = false
  const flowing = () => {
    attempt = 0
    if (waitingNow) {
      waitingNow = false
      waiting(false)
    }
  }
  for (;;) {
    if (signal?.aborted) throw new DownloadError('cancelled')
    try {
      const out = await step(flowing)
      flowing()
      return out
    } catch (err) {
      const again =
        err instanceof DownloadError &&
        (err.kind === 'network' || (err.kind === 'server' && ++server < timing.serverTries)) &&
        !signal?.aborted
      if (!again) {
        if (waitingNow) waiting(false)
        throw signal?.aborted && !(err instanceof DownloadError && err.kind === 'cancelled')
          ? new DownloadError('cancelled')
          : err
      }
      if (!waitingNow) {
        waitingNow = true
        waiting(true)
      }
      await nextTry(++attempt, signal)
    }
  }
}

export function contentRange(v: string | null): { start: number; end: number; total: number | null } | null {
  const m = v && /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(v.trim())
  return m ? { start: Number(m[1]), end: Number(m[2]), total: m[3] === '*' ? null : Number(m[3]) } : null
}
