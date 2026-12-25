<script setup lang="ts">
import { computed, defineAsyncComponent, ref, watch, type Component } from 'vue'
import { AlertTriangle, RefreshCw, X } from 'lucide-vue-next'
import InstallBanner from './components/InstallBanner.vue'
import AppHeader from './components/AppHeader.vue'
import AboutModal from './components/about/AboutModal.vue'
import GuidesBrowserView from './components/guides/GuidesBrowserView.vue'
import HistoryView from './components/history/HistoryView.vue'
import IdentifyWorkspace from './components/identify/IdentifyWorkspace.vue'
import PhotoLightbox from './components/identify/PhotoLightbox.vue'
import OfflinePacksView from './components/packs/OfflinePacksView.vue'
import { useI18n } from './i18n'
import {
  aboutOpen,
  updateBlocked,
  activeRoute,
  closeLightbox,
  fullOomNotice,
  isOnline,
  lightboxState,
} from './lib/appState'
import { useInstallPrompt } from './lib/pwa/useInstallPrompt'
import { useSwRegister } from './lib/pwa/useSwRegister'

const { t } = useI18n()
const sw = useSwRegister()
const install = useInstallPrompt()

watch(
  () => sw.isOnline.value,
  (online) => {
    isOnline.value = online
  },
  { immediate: true },
)

/** Curate is not part of the offline shell, so it can be missing offline or after a new release. */
const curateFailed = ref(false)
const CurateWorkbench = defineAsyncComponent<Component>(() =>
  import('./curate/CurateWorkbench.vue').catch(() => {
    curateFailed.value = true
    return { render: () => null }
  }),
)
const reload = () => location.reload()

const showUpdateToast = computed(
  () => sw.updateReady.value && !updateBlocked.value,
)
</script>

<template>
  <a href="#main-content" class="skip-link">{{ t('app.skipToContent') }}</a>

  <AppHeader />

  <main id="main-content" class="app-main" :class="{ 'app-main--wide': activeRoute === 'curate' }" tabindex="-1">
    <!-- Calm OOM crash-loop recovery notice -->
    <div v-if="fullOomNotice" class="global-notice card card--warn" role="status">
      <AlertTriangle :size="20" :stroke-width="2" class="notice-icon" aria-hidden="true" />
      <p class="text-control" style="margin: 0; flex: 1">{{ t('status.oomFallbackNotice') }}</p>
      <button
        type="button"
        class="icon-btn"
        :aria-label="t('status.dismiss')"
        @click="fullOomNotice = false"
      >
        <X :size="18" :stroke-width="2" aria-hidden="true" />
      </button>
    </div>

    <!-- Dismissible idle SW update banner (suppressed while actively comparing photos) -->
    <div v-if="showUpdateToast" class="global-notice card card--guide" role="status">
      <RefreshCw :size="20" :stroke-width="2" class="notice-icon--guide" aria-hidden="true" />
      <span class="text-control" style="flex: 1">{{ t('status.updateReady') }}</span>
      <button type="button" class="btn btn--primary" @click="sw.applyUpdate()">
        {{ t('status.reloadNow') }}
      </button>
      <button
        type="button"
        class="icon-btn"
        :aria-label="t('status.dismiss')"
        @click="sw.dismissUpdate()"
      >
        <X :size="18" :stroke-width="2" aria-hidden="true" />
      </button>
    </div>

    <div v-if="curateFailed && activeRoute === 'curate'" class="global-notice card card--warn" role="alert">
      <span class="text-control" style="flex: 1">{{ t('status.curateConnect') }}</span>
      <button type="button" class="btn btn--primary" :disabled="!isOnline" @click="reload">
        {{ t('status.reloadNow') }}
      </button>
    </div>

    <!-- Keep Identify mounted so session photos, selection, and scroll survive tab switches -->
    <KeepAlive>
      <IdentifyWorkspace
        v-if="activeRoute === 'identify'"
        :install-prompt="install"
      />
      <GuidesBrowserView v-else-if="activeRoute === 'guides'" />
      <HistoryView v-else-if="activeRoute === 'history'" />
      <CurateWorkbench v-else-if="activeRoute === 'curate'" />
      <OfflinePacksView v-else :install-prompt="install" />
    </KeepAlive>
  </main>

  <InstallBanner
    sheet-only
    :show="false"
    :show-ios-sheet="install.showIosSheet.value"
    @close-ios="install.showIosSheet.value = false"
  />
  <AboutModal :open="aboutOpen" @close="aboutOpen = false" />

  <PhotoLightbox
    :open="lightboxState.open"
    :items="lightboxState.items"
    :index="lightboxState.index"
    @close="closeLightbox"
    @update:index="(i) => (lightboxState.index = i)"
  />
</template>

<style scoped>
.skip-link {
  position: absolute;
  left: -9999px;
  top: 0;
  z-index: 100;
  display: inline-flex;
  align-items: center;
  min-height: var(--touch-target);
  background-color: var(--bg-surface);
  color: var(--accent-primary);
  border: 1px solid var(--accent-primary);
  padding: var(--space-2) var(--space-4);
  font-weight: 600;
  text-decoration: none;
}

.skip-link:focus {
  left: var(--space-2);
  top: var(--space-2);
}

.app-main {
  max-width: calc(var(--content-max-width) + var(--gutter-desktop) * 2);
  margin: 0 auto;
  padding: 4px var(--gutter-desktop) var(--space-6);
  outline: none;
}

.app-main--wide {
  max-width: none;
}

.global-notice {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  padding: var(--space-2) var(--space-3);
  margin-bottom: var(--space-3);
}

.notice-icon {
  color: var(--semantic-warn);
  flex-shrink: 0;
}

.notice-icon--guide {
  color: var(--semantic-guide);
  flex-shrink: 0;
}

@media (max-width: 999px) {
  .app-main {
    padding: 4px var(--gutter-tablet) calc(var(--bottom-nav-height) + env(safe-area-inset-bottom, 0px) + var(--space-4));
    scroll-padding-bottom: calc(var(--bottom-nav-height) + env(safe-area-inset-bottom, 0px) + var(--space-4));
  }
}

@media (max-width: 767px) {
  .app-main {
    padding-inline: var(--gutter-phone);
  }
}
</style>
