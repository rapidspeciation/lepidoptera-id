<script setup lang="ts">
import { ref, computed } from 'vue'
import { Check, Download, PlusSquare, Share, X } from 'lucide-vue-next'
import { useI18n } from '../i18n'
import { useDialogLayer } from '../lib/ui/focusTrap'

const props = defineProps<{
  show: boolean
  showIosSheet?: boolean
  sheetOnly?: boolean
  compact?: boolean
}>()

const emit = defineEmits<{
  (e: 'install'): void
  (e: 'dismiss'): void
  (e: 'close-ios'): void
}>()

const { t } = useI18n()
const iconUrl = `${import.meta.env.BASE_URL}icons/icon.svg`
const sheetRef = ref<HTMLElement | null>(null)
const closeBtnRef = ref<HTMLButtonElement | null>(null)
let backdropDown = false

const onKeydown = props.sheetOnly
  ? useDialogLayer(computed(() => !!props.showIosSheet), () => emit('close-ios'), sheetRef, closeBtnRef).onKeydown
  : undefined

function onBackdropDown(e: PointerEvent) {
  backdropDown = e.target === e.currentTarget
}
function onBackdropUp(e: PointerEvent) {
  if (backdropDown && e.target === e.currentTarget) emit('close-ios')
  backdropDown = false
}
</script>

<template>
  <div v-if="show" class="install-bar card" role="region" :aria-label="t('install.installBtn')">
    <div class="install-bar__lead">
      <img :src="iconUrl" alt="" width="28" height="28" class="install-bar__mark" />
      <span class="text-control install-bar__text">{{ t('install.bannerText') }}</span>
    </div>
    <div class="install-bar__actions">
      <button type="button" class="btn btn--primary" @click="emit('install')">
        <Download :size="18" :stroke-width="2" aria-hidden="true" />
        <span>{{ t('install.installBtn') }}</span>
      </button>
      <button v-if="!compact" type="button" class="btn btn--subtle" @click="emit('dismiss')">
        {{ t('install.notNow') }}
      </button>
    </div>
  </div>

  <Teleport v-if="sheetOnly" to="body">
    <div
      v-if="showIosSheet"
      class="modal-backdrop"
      @pointerdown="onBackdropDown"
      @pointerup="onBackdropUp"
      @keydown="onKeydown"
    >
      <div
        ref="sheetRef"
        class="ios-sheet card"
        role="dialog"
        aria-modal="true"
        :aria-label="t('install.iosTitle')"
      >
        <div class="ios-sheet__head">
          <h2 class="text-section">{{ t('install.iosTitle') }}</h2>
          <button
            ref="closeBtnRef"
            type="button"
            class="icon-btn"
            :aria-label="t('install.close')"
            @click="emit('close-ios')"
          >
            <X :size="20" :stroke-width="2" aria-hidden="true" />
          </button>
        </div>

        <ol class="ios-steps fact-box">
          <li class="fact-box__row ios-step">
            <Share :size="20" :stroke-width="2" class="ios-step__icon" aria-hidden="true" />
            <span>1. {{ t('install.iosStep1') }}</span>
          </li>
          <li class="fact-box__row ios-step">
            <PlusSquare :size="20" :stroke-width="2" class="ios-step__icon" aria-hidden="true" />
            <span>2. {{ t('install.iosStep2') }}</span>
          </li>
          <li class="fact-box__row ios-step">
            <Check :size="20" :stroke-width="2" class="ios-step__icon" aria-hidden="true" />
            <span>3. {{ t('install.iosStep3') }}</span>
          </li>
        </ol>

        <p class="text-control">{{ t('install.bannerText') }}</p>
        <div class="ios-sheet__foot">
          <button type="button" class="btn btn--primary" style="width: 100%" @click="emit('close-ios')">
            {{ t('install.done') }}
          </button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.install-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  padding: var(--space-2) var(--space-3);
  min-height: 52px;
  border-left: 4px solid var(--accent-primary);
  flex-wrap: wrap;
}

.install-bar__lead {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-width: 0;
  flex: 1 1 220px;
}

.install-bar__mark {
  width: 28px;
  height: 28px;
  border-radius: 6px;
  flex-shrink: 0;
}

.install-bar__text {
  color: var(--ink-primary);
}

.install-bar__actions {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex-wrap: wrap;
}

.modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 80;
  background-color: var(--scrim);
  display: flex;
  align-items: flex-end;
  justify-content: center;
  padding: var(--space-4);
}

.ios-sheet {
  width: 100%;
  max-width: 420px;
  border-radius: var(--radius-dialog);
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding-bottom: calc(var(--space-4) + env(safe-area-inset-bottom, 0px));
}

.ios-sheet__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
}

.ios-steps {
  list-style: none;
  padding: var(--space-2) var(--space-3);
}

.ios-step {
  justify-content: flex-start;
  align-items: center;
  gap: var(--space-3);
  padding: var(--space-2) 0;
}

.ios-step__icon {
  color: var(--accent-primary);
  flex-shrink: 0;
}

.ios-sheet__foot {
  display: flex;
}
</style>
