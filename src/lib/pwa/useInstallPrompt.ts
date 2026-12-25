/**
 * PWA installation composable:
 * - Captures `beforeinstallprompt` (Chrome, Edge, Android) and triggers only on explicit user tap.
 * - Tracks 14-day dismiss cooldown in `localStorage`.
 * - Detects iOS Safari for the 3-step Add to Home Screen guide.
 * - Detects standalone installed mode and suppresses all install prompts when already installed.
 */
import { computed, onMounted, onUnmounted, ref } from 'vue'

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>
}

const DISMISS_KEY = 'lep-id:install-dismissed-until'
export const DISMISS_DAYS = 14
const DISMISS_MS = DISMISS_DAYS * 24 * 60 * 60 * 1000

export function detectStandalone(): boolean {
  if (typeof window === 'undefined') return false
  const mq =
    typeof window.matchMedia === 'function' && window.matchMedia('(display-mode: standalone)').matches
  const iosStandalone = Boolean((navigator as Navigator & { standalone?: boolean }).standalone)
  return mq || iosStandalone
}

export function detectIosSafari(): boolean {
  if (typeof navigator === 'undefined') return false
  const ua = navigator.userAgent || ''
  const isIos =
    /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && (navigator.maxTouchPoints ?? 0) > 1)
  const isSafari = /Safari/.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS/.test(ua)
  return isIos && isSafari
}

export function isDismissedNow(now = Date.now()): boolean {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(DISMISS_KEY) : null
    return raw ? Number(raw) > now : false
  } catch {
    return false
  }
}

export function useInstallPrompt() {
  const deferredPrompt = ref<BeforeInstallPromptEvent | null>(null)
  const isStandalone = ref<boolean>(detectStandalone())
  const isIosSafari = ref<boolean>(detectIosSafari())
  const dismissed = ref<boolean>(isDismissedNow())
  const showIosSheet = ref<boolean>(false)

  const canPromptNative = computed(() => !isStandalone.value && deferredPrompt.value !== null)
  const canInstallManually = computed(
    () => !isStandalone.value && (deferredPrompt.value !== null || isIosSafari.value),
  )
  const shouldShowBanner = computed(() => canInstallManually.value && !dismissed.value)

  const onBeforeInstall = (ev: Event) => {
    ev.preventDefault()
    deferredPrompt.value = ev as BeforeInstallPromptEvent
  }

  const onInstalled = () => {
    isStandalone.value = true
    deferredPrompt.value = null
    showIosSheet.value = false
  }

  function dismissFor14Days(): void {
    dismissed.value = true
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(DISMISS_KEY, String(Date.now() + DISMISS_MS))
      }
    } catch {
      /* ignore */
    }
  }

  async function triggerInstall(): Promise<'accepted' | 'dismissed' | 'ios_sheet' | 'unavailable'> {
    if (isStandalone.value) return 'unavailable'
    if (deferredPrompt.value) {
      const ev = deferredPrompt.value
      deferredPrompt.value = null
      try {
        await ev.prompt()
        const choice = await ev.userChoice
        if (choice.outcome === 'accepted') isStandalone.value = true
        return choice.outcome
      } catch {
        return 'unavailable'
      }
    }
    if (isIosSafari.value) {
      showIosSheet.value = true
      return 'ios_sheet'
    }
    return 'unavailable'
  }

  onMounted(() => {
    if (typeof window === 'undefined') return
    window.addEventListener('beforeinstallprompt', onBeforeInstall)
    window.addEventListener('appinstalled', onInstalled)
  })

  onUnmounted(() => {
    if (typeof window === 'undefined') return
    window.removeEventListener('beforeinstallprompt', onBeforeInstall)
    window.removeEventListener('appinstalled', onInstalled)
  })

  return {
    isStandalone,
    isIosSafari,
    canPromptNative,
    canInstallManually,
    shouldShowBanner,
    showIosSheet,
    dismissFor14Days,
    triggerInstall,
  }
}
