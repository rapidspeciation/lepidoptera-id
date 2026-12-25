/**
 * Service Worker registration, idle "Update ready" notification (`SKIP_WAITING` handoff),
 * and reactive online/offline state.
 */
import { onMounted, onUnmounted, ref, watch } from 'vue'
import { refreshPackSnapshot, updateBlocked } from '../appState'

export function deferUntilIdle(action: () => void) {
  if (!updateBlocked.value) return action()
  const stop = watch(updateBlocked, (busy) => {
    if (busy) return
    stop()
    action()
  })
}

export function useSwRegister() {
  const isOnline = ref<boolean>(typeof navigator === 'undefined' ? true : navigator.onLine)
  const swRegistered = ref<boolean>(false)
  const updateReady = ref<boolean>(false)
  let waitingWorker: ServiceWorker | null = null

  const onOnline = () => {
    isOnline.value = true
  }
  const onOffline = () => {
    isOnline.value = false
  }

  function applyUpdate(): void {
    if (updateBlocked.value) return
    if (waitingWorker) {
      waitingWorker.postMessage({ type: 'SKIP_WAITING' })
    } else if (typeof location !== 'undefined') {
      location.reload()
    }
  }

  function dismissUpdate(): void {
    updateReady.value = false
  }

  async function register(): Promise<void> {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return
    if (typeof window !== 'undefined' && !window.isSecureContext) return
    try {
      const reg = await navigator.serviceWorker.register('./sw.js', { scope: './' })
      swRegistered.value = true

      if (reg.waiting) {
        waitingWorker = reg.waiting
        updateReady.value = true
      }
      reg.addEventListener('updatefound', () => {
        const next = reg.installing
        if (!next) return
        next.addEventListener('statechange', () => {
          if (next.state === 'installed' && navigator.serviceWorker.controller) {
            waitingWorker = next
            updateReady.value = true
          }
        })
      })
      let hadController = Boolean(navigator.serviceWorker.controller)
      let reloading = false
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (!hadController) {
          hadController = true
          void refreshPackSnapshot(false)
          return
        }
        if (reloading) return
        reloading = true
        deferUntilIdle(() => location.reload())
      })
    } catch {
      /* SW unavailable in dev or insecure context */
    }
  }

  function reportIdle(event: MessageEvent) {
    if (event.data?.type === 'CAN_UPDATE') event.ports[0]?.postMessage(!updateBlocked.value)
  }

  onMounted(() => {
    navigator.serviceWorker?.addEventListener('message', reportIdle)
    if (typeof window !== 'undefined') {
      window.addEventListener('online', onOnline)
      window.addEventListener('offline', onOffline)
    }
    void register()
  })

  onUnmounted(() => {
    navigator.serviceWorker?.removeEventListener('message', reportIdle)
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', onOnline)
      window.removeEventListener('offline', onOffline)
    }
  })

  return {
    isOnline,
    swRegistered,
    updateReady,
    applyUpdate,
    dismissUpdate,
  }
}
