/**
 * One queue for every heavy model run of the workbench. The Field Mode worker and the Curate worker never hold models
 * at the same time: whoever goes next first makes the other one leave. Identify always wins. A Curate run it interrupts
 * starts again afterwards.
 */
import { watch, type Ref } from 'vue'
import type { ColorCard, Morphometrics, WingAttributes, WingFound } from '../types'
import type { CuratePackId } from './curateCatalog'
import type { Rgba } from './image'
import type { LabelOptions, LabelReading } from './labelOcr'
import type { MuseumSexInput } from './museumSex'

export type CurateTask =
  | { type: 'wings'; image: Rgba }
  /** These two need no model and run here to keep the page free. */
  | { type: 'card'; image: Rgba; fullWidth: number }
  | { type: 'measure'; image: Rgba; fullWidth: number; wings: WingFound[]; card: ColorCard | null; turn?: number }
  | { type: 'museumSex'; input: MuseumSexInput }
  | { type: 'envelope' | 'pinlabel'; image: Rgba; options: LabelOptions }
export interface CurateResults { wings: WingAttributes; card: ColorCard | null; measure: Morphometrics; museumSex: Float32Array; envelope: LabelReading; pinlabel: LabelReading }
export interface CurateRequest { id: number; pack: CuratePackId; baseUrl: string; task: CurateTask }
export type CurateReply = { id: number; ok: true; result: unknown } | { id: number; ok: false; error: string }
type WorkerLike = Pick<Worker, 'postMessage' | 'terminate'> & { onmessage: ((ev: MessageEvent<CurateReply>) => void) | null; onerror: ((ev: ErrorEvent) => void) | null }

export const CURATE_IDLE_MS = 60_000

export interface SchedulerOptions {
  /** Set while Identify runs a model in the Field Mode worker. */
  fieldRoute: Readonly<Ref<unknown>>
  releaseField: () => void
  baseUrl: string
  createWorker?: () => WorkerLike
  idleMs?: number
}

class Preempted extends Error {}

export function createCurateScheduler(opts: SchedulerOptions) {
  const create = opts.createWorker ?? (() => new Worker(new URL('./curateWorker.ts', import.meta.url), { type: 'module', name: 'curate' }) as WorkerLike)
  let worker: WorkerLike | null = null
  let stop: ((why: Error) => void) | null = null
  let idle: ReturnType<typeof setTimeout> | null = null
  let nextId = 0
  let last: Promise<unknown> = Promise.resolve()

  function release(why: Error = new Error('Curate models released')): void {
    if (idle) clearTimeout(idle)
    idle = null
    worker?.terminate()
    worker = null
    stop?.(why)
    stop = null
  }
  // Before Identify posts its first message, so both never load models together.
  const unwatch = watch(opts.fieldRoute, (route) => { if (route) release(new Preempted()) }, { flush: 'sync' })
  const fieldFree = () => new Promise<void>((ok) => {
    if (!opts.fieldRoute.value) return ok()
    const off = watch(opts.fieldRoute, (route) => { if (!route) { off(); ok() } }, { flush: 'sync' })
  })
  function queued<T>(job: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const run = last.then(async () => {
      signal?.throwIfAborted()
      return job()
    })
    last = run.catch(() => {})
    return run
  }

  function once(pack: CuratePackId, task: CurateTask): Promise<unknown> {
    return new Promise((ok, no) => {
      const id = ++nextId
      worker ??= create()
      stop = no
      worker.onmessage = ({ data }) => {
        if (data.id !== id) return
        stop = null
        if (data.ok) ok(data.result)
        else no(new Error(data.error))
      }
      worker.onerror = (ev) => release(new Error(ev.message || 'Curate worker failed'))
      // Copied, not moved: an interrupted run needs its photo again.
      worker.postMessage({ id, pack, baseUrl: opts.baseUrl, task } satisfies CurateRequest)
    })
  }

  return {
    /** Runs one task with the models of one pack. */
    run: <K extends CurateTask['type']>(pack: CuratePackId, task: Extract<CurateTask, { type: K }>, signal?: AbortSignal): Promise<CurateResults[K]> => queued(async () => {
      if (idle) clearTimeout(idle)
      for (;;) {
        await fieldFree()
        signal?.throwIfAborted()
        if (!worker) opts.releaseField()
        try {
          const out = (await once(pack, task)) as CurateResults[K]
          idle = setTimeout(() => release(), opts.idleMs ?? CURATE_IDLE_MS)
          return out
        } catch (err) {
          if (!(err instanceof Preempted)) { release(); throw err }
        }
      }
    }, signal),
    /** Runs a Field Mode model for the workbench, with the Curate models out of memory. */
    field: <T>(job: () => Promise<T>, signal?: AbortSignal): Promise<T> => queued(async () => {
      await fieldFree()
      release()
      return job()
    }, signal),
    release: () => release(),
    get active() { return worker !== null },
    dispose() { unwatch(); release() },
  }
}
export type CurateScheduler = ReturnType<typeof createCurateScheduler>
