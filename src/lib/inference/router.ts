/**
 * Dual-mode inference router:
 * - Auto: Full + Immature on device (if ready & no OOM trip) -> Server if online -> Fast on device -> prompt download
 * - On-Device (`local`): explicit Fast / Full + Immature selector; NEVER sends the user photo over the network
 * - Server (`server`): uses probe-cached server client + 15s switch-to-local callback when a local model is installed
 */
import type { CropScope, InferenceMode, InstalledModelId, NormBox, RawInferenceOutput } from './types'

export type ResolvedRoute =
  | { kind: 'local'; model: InstalledModelId }
  | { kind: 'server' }
  | { kind: 'needs_download'; recommended: InstalledModelId; reason: 'offline_no_model' | 'local_no_model' }
  | { kind: 'offline_server_only'; canSwitchLocal: InstalledModelId | null }

export interface RouteDecisionInput {
  mode: InferenceMode
  online: boolean
  installed: Record<InstalledModelId, boolean>
  activeLocalModel: InstalledModelId
  fullOomTripped?: boolean
  /**
   * Bound to a photo/batch at intake when the UI promised on-device-only processing (no upload).
   * Even if `mode === 'auto'` and `fullOomTripped` triggers on photo 1, photo 2+ and crop re-runs
   * NEVER silently fall back to Server; they use Fast locally or require explicit user opt-in.
   */
  forceLocalOnly?: boolean
}

export function chooseInferenceRoute(input: RouteDecisionInput): ResolvedRoute {
  const { mode, online, installed, activeLocalModel, fullOomTripped = false, forceLocalOnly = false } = input
  const fullUsable = installed.full && !fullOomTripped

  if (mode === 'local') {
    if (installed.full && installed.small) {
      if (activeLocalModel === 'full' && !fullOomTripped) return { kind: 'local', model: 'full' }
      return { kind: 'local', model: 'small' }
    }
    if (fullUsable) return { kind: 'local', model: 'full' }
    if (installed.small) return { kind: 'local', model: 'small' }
    return { kind: 'needs_download', recommended: 'small', reason: 'local_no_model' }
  }

  if (forceLocalOnly) {
    // Photo/batch was promised on-device-only at intake: NEVER upload even if the global mode later
    // switches to 'server' for a different intake, until the user explicitly opts in per photo.
    if (fullUsable) return { kind: 'local', model: 'full' }
    if (installed.small) return { kind: 'local', model: 'small' }
    return { kind: 'needs_download', recommended: 'small', reason: 'local_no_model' }
  }

  if (mode === 'server') {
    if (online) return { kind: 'server' }
    return {
      kind: 'offline_server_only',
      canSwitchLocal: fullUsable ? 'full' : installed.small ? 'small' : null,
    }
  }

  // Auto: Full + Immature local -> Server when online -> Fast local -> prompt to download Fast
  if (fullUsable) return { kind: 'local', model: 'full' }
  if (online) return { kind: 'server' }
  if (installed.small) return { kind: 'local', model: 'small' }
  return {
    kind: 'needs_download',
    recommended: 'small',
    reason: 'offline_no_model',
  }
}

export interface RouterDeps {
  runLocal: (args: { blob: Blob; kind: InstalledModelId; scope: CropScope }) => Promise<RawInferenceOutput>
  runServer: (args: {
    blob: Blob
    scope: CropScope
    boxCoords?: NormBox | null
    signal?: AbortSignal
    onWaking?: (attempt: number) => void
    onSlowConnection?: () => void
  }) => Promise<RawInferenceOutput>
}

export interface ExecuteInferenceArgs {
  blob: Blob
  scope?: CropScope
  boxCoords?: NormBox | null
  routeInput: RouteDecisionInput
  signal?: AbortSignal
  onWaking?: (attempt: number) => void
  onSlowConnection?: (fallbackModel: InstalledModelId) => void
  onOomFallback?: (fallbackRoute: 'local:small') => void
}

/**
 * Executes an identification request along the resolved route, with clean local-only OOM fallback
 * from `Full + Immature` -> `Fast` while preserving the user's photo.
 * NEVER silently uploads to the server after resolving a local route.
 */
export async function executeRoutedInference(
  deps: RouterDeps,
  args: ExecuteInferenceArgs,
): Promise<{ route: ResolvedRoute; result: RawInferenceOutput }> {
  const scope = args.scope ?? 'union'
  const route = chooseInferenceRoute(args.routeInput)

  if (route.kind === 'needs_download') {
    if (
      args.routeInput.forceLocalOnly &&
      args.routeInput.installed.full &&
      args.routeInput.fullOomTripped
    ) {
      throw Object.assign(new Error('Full on-device model unavailable after memory limit'), {
        code: 'LOCAL_FAILED',
        failedModel: 'full' as InstalledModelId,
        canTryFast: false,
        canSendToServer: args.routeInput.mode !== 'local' && args.routeInput.online,
      })
    }
    throw Object.assign(new Error('No offline model installed'), { code: 'NEEDS_DOWNLOAD', route })
  }
  if (route.kind === 'offline_server_only') {
    throw Object.assign(new Error('Offline in Server mode'), { code: 'OFFLINE_SERVER_ONLY', route })
  }

  if (route.kind === 'local') {
    try {
      const result = await deps.runLocal({ blob: args.blob, kind: route.model, scope })
      return { route, result }
    } catch (err) {
      // Stay strictly on-device when a local route was promised:
      // only fall back automatically to Fast if already installed locally; NEVER silently POST to server!
      if (route.model === 'full' && args.routeInput.installed.small) {
        args.onOomFallback?.('local:small')
        const fallbackRoute: ResolvedRoute = { kind: 'local', model: 'small' }
        try {
          const result = await deps.runLocal({ blob: args.blob, kind: 'small', scope })
          return { route: fallbackRoute, result }
        } catch (smallErr) {
          throw Object.assign(
            smallErr instanceof Error ? smallErr : new Error(String(smallErr)),
            {
              code: 'LOCAL_FAILED',
              failedModel: 'small' as InstalledModelId,
              canTryFast: false,
              canSendToServer: args.routeInput.mode !== 'local' && args.routeInput.online,
            },
          )
        }
      }
      throw Object.assign(err instanceof Error ? err : new Error(String(err)), {
        code: 'LOCAL_FAILED',
        failedModel: route.model,
        canTryFast: route.model === 'full' && args.routeInput.installed.small,
        canSendToServer: args.routeInput.mode !== 'local' && args.routeInput.online,
      })
    }
  }

  const fallbackLocal: InstalledModelId | null = args.routeInput.installed.small
    ? 'small'
    : args.routeInput.installed.full && !args.routeInput.fullOomTripped
      ? 'full'
      : null

  try {
    const result = await deps.runServer({
      blob: args.blob,
      scope,
      boxCoords: args.boxCoords,
      signal: args.signal,
      onWaking: args.onWaking,
      onSlowConnection:
        fallbackLocal && args.onSlowConnection
          ? () => args.onSlowConnection!(fallbackLocal)
          : undefined,
    })
    return { route, result }
  } catch (err) {
    // In Auto mode, if the browser reported online (e.g. captive portal / dead signal)
    // but the server is completely unreachable, cleanly fall back to an installed local model!
    const netUnreachable = Boolean((err as { networkUnreachable?: boolean })?.networkUnreachable)
    if (args.routeInput.mode === 'auto' && netUnreachable && fallbackLocal && !args.signal?.aborted) {
      const localRoute: ResolvedRoute = { kind: 'local', model: fallbackLocal }
      const result = await deps.runLocal({ blob: args.blob, kind: fallbackLocal, scope })
      return { route: localRoute, result }
    }
    throw err
  }
}
