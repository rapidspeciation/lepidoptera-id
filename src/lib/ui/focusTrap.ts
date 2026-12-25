/**
 * Accessible dialog/sheet layer manager:
 * - Cyclic Tab focus trap inside container
 * - Initial focus on Close button
 * - Scroll lock (ref-counted for stacked layers)
 * - Escape and browser/Android Back (`popstate`) close ONLY the top layer
 * - Restores trigger focus on close
 */
import { nextTick, onUnmounted, watch, type Ref } from 'vue'

interface LayerEntry {
  id: number
  close: () => void
  pushedHistory: boolean
}

const stack: LayerEntry[] = []
let seq = 0
let scrollLockCount = 0
let ignoringNextPop = false
let globalWired = false

function lockScroll(): void {
  scrollLockCount++
  if (scrollLockCount === 1 && typeof document !== 'undefined') {
    document.body.style.overflow = 'hidden'
  }
}

function unlockScroll(): void {
  scrollLockCount = Math.max(0, scrollLockCount - 1)
  if (scrollLockCount === 0 && typeof document !== 'undefined') {
    document.body.style.overflow = ''
  }
}

function ensureGlobalListeners(): void {
  if (globalWired || typeof window === 'undefined') return
  globalWired = true

  window.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'Escape' && stack.length > 0) {
      e.preventDefault()
      e.stopPropagation()
      const top = stack[stack.length - 1]
      top.close()
    }
  })

  window.addEventListener('popstate', () => {
    if (ignoringNextPop) {
      ignoringNextPop = false
      return
    }
    if (stack.length > 0) {
      const top = stack[stack.length - 1]
      top.pushedHistory = false
      top.close()
    }
  })
}

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ')

export function trapTabKey(e: KeyboardEvent, container: HTMLElement | null): void {
  if (e.key !== 'Tab' || !container) return
  const nodes = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => el.offsetParent !== null || el === document.activeElement,
  )
  if (!nodes.length) return
  const first = nodes[0]
  const last = nodes[nodes.length - 1]
  if (e.shiftKey) {
    if (document.activeElement === first || !container.contains(document.activeElement)) {
      e.preventDefault()
      last.focus()
    }
  } else {
    if (document.activeElement === last || !container.contains(document.activeElement)) {
      e.preventDefault()
      first.focus()
    }
  }
}

export function useDialogLayer(
  isOpen: Ref<boolean>,
  onClose: () => void,
  containerRef: Ref<HTMLElement | null>,
  initialFocusRef?: Ref<HTMLElement | null>,
) {
  let entry: LayerEntry | null = null
  let prevFocus: HTMLElement | null = null

  function activate() {
    if (entry || typeof window === 'undefined') return
    ensureGlobalListeners()
    prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const id = ++seq
    let pushedHistory = false
    try {
      window.history.pushState({ lepLayer: id }, '')
      pushedHistory = true
    } catch {
      /* ignore history restrictions */
    }
    entry = { id, close: onClose, pushedHistory }
    stack.push(entry)
    lockScroll()

    void nextTick(() => {
      const target = initialFocusRef?.value ?? containerRef.value?.querySelector<HTMLElement>(FOCUSABLE_SELECTOR)
      target?.focus()
    })
  }

  function deactivate() {
    if (!entry) return
    const idx = stack.indexOf(entry)
    if (idx >= 0) stack.splice(idx, 1)
    const shouldPop = entry.pushedHistory
    entry = null
    unlockScroll()
    if (shouldPop && typeof window !== 'undefined') {
      try {
        ignoringNextPop = true
        window.history.back()
        setTimeout(() => {
          ignoringNextPop = false
        }, 120)
      } catch {
        ignoringNextPop = false
      }
    }
    if (prevFocus && typeof prevFocus.focus === 'function') {
      const toFocus = prevFocus
      prevFocus = null
      requestAnimationFrame(() => toFocus.focus())
    }
  }

  watch(
    isOpen,
    (open) => {
      if (open) activate()
      else deactivate()
    },
    { immediate: true },
  )

  onUnmounted(() => {
    deactivate()
  })

  function onKeydown(e: KeyboardEvent) {
    trapTabKey(e, containerRef.value)
  }

  return { onKeydown }
}
