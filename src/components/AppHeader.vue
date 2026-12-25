<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import {
  BookOpen,
  Check,
  Cloud,
  Cpu,
  Download,
  History,
  Info,
  LayoutGrid,
  Monitor,
  Moon,
  Search,
  Sun,
  WifiOff,
  X,
} from 'lucide-vue-next'
import { useI18n } from '../i18n'
import {
  aboutOpen,
  activeLocalModel,
  activeRoute,
  activeServerHost,
  currentRouteDecision,
  hasAnyLocalModel,
  inferenceMode,
  isOfflineReady,
  isOnline,
  modePopoverOpen,
  navigateTo,
  packSnapshot,
  resolvedTheme,
  runningRoute,
  setActiveLocalModel,
  setInferenceMode,
  setThemePref,
  themePref,
  type AppRoute,
  type ThemePreference,
} from '../lib/appState'
import type { InferenceMode } from '../lib/inference/types'

const { locale, setLocale, t } = useI18n()
const iconUrl = `${import.meta.env.BASE_URL}icons/icon.svg`

const themeMenuOpen = ref(false)
const headerEl = ref<HTMLElement | null>(null)
const modeButtonRef = ref<HTMLButtonElement | null>(null)

const navItems = computed<{ id: AppRoute; label: string; shortLabel: string; icon: typeof Search }[]>(() => [
  { id: 'identify', label: t('nav.identify'), shortLabel: t('nav.identify'), icon: Search },
  { id: 'guides', label: t('nav.guides'), shortLabel: t('nav.guides'), icon: BookOpen },
  { id: 'history', label: t('nav.history'), shortLabel: t('nav.history'), icon: History },
  { id: 'packs', label: t('nav.packs'), shortLabel: t('nav.packsShort'), icon: Download },
])

/** Curate is a desktop tab. The phone bar keeps its four tabs and reaches Curate from the menu. */
const desktopItems = computed(() => [
  ...navItems.value,
  { id: 'curate' as AppRoute, label: t('nav.curate'), shortLabel: t('nav.curate'), icon: LayoutGrid },
])

const statusPill = computed<{
  label: string
  shortLabel: string
  tone: 'ok' | 'guide' | 'warn' | 'danger'
  icon: 'local' | 'server' | 'offline'
}>(() => {
  if (runningRoute.value === 'local') {
    return { label: t('status.localRunning'), shortLabel: t('status.pillLocal'), tone: 'ok', icon: 'local' }
  }
  if (runningRoute.value === 'server') {
    return { label: t('status.serverRunning'), shortLabel: t('status.pillOnline'), tone: 'guide', icon: 'server' }
  }
  const route = currentRouteDecision.value
  if (route.kind === 'needs_download' || route.kind === 'offline_server_only') {
    return { label: t('status.offlineUnavailable'), shortLabel: t('status.pillOffline'), tone: 'warn', icon: 'offline' }
  }
  if (route.kind === 'local') {
    if (isOfflineReady.value) {
      return { label: t('status.offlineReady'), shortLabel: t('status.pillLocal'), tone: 'ok', icon: 'local' }
    }
    return { label: t('status.offlinePartial'), shortLabel: t('status.pillLocal'), tone: 'ok', icon: 'local' }
  }
  if (isOfflineReady.value) {
    return { label: t('status.offlineReady'), shortLabel: t('status.pillLocal'), tone: 'ok', icon: 'local' }
  }
  return { label: t('status.onlineServer'), shortLabel: t('status.pillOnline'), tone: 'guide', icon: 'server' }
})

const bothModelsInstalled = computed(
  () => packSnapshot.value.models.small && packSnapshot.value.models.full,
)

const missingMediaSummary = computed(() => {
  const s = packSnapshot.value
  const missing: string[] = []
  if (!s.models.small && !s.models.full) missing.push(t('packs.readinessModel'))
  if (!s.mediaKnown) return missing
  if (s.museum.cached < s.museum.total) missing.push(t('packs.readinessMuseum'))
  if (s.field.cached < s.field.total) missing.push(t('packs.readinessField'))
  if (s.guides.cached < s.guides.total) missing.push(t('packs.readinessGuides'))
  return missing
})

function toggleModePopover() {
  themeMenuOpen.value = false
  modePopoverOpen.value = !modePopoverOpen.value
}

function toggleThemeMenu() {
  modePopoverOpen.value = false
  themeMenuOpen.value = !themeMenuOpen.value
}

function pickMode(mode: InferenceMode) {
  setInferenceMode(mode)
}

function pickTheme(pref: ThemePreference) {
  setThemePref(pref)
  themeMenuOpen.value = false
}

function toggleLocaleSingle() {
  setLocale(locale.value === 'en' ? 'es' : 'en')
}

function onDocClick(e: MouseEvent) {
  if (!headerEl.value) return
  if (!headerEl.value.contains(e.target as Node)) {
    modePopoverOpen.value = false
    themeMenuOpen.value = false
  }
}

function onKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape') {
    if (modePopoverOpen.value) {
      modePopoverOpen.value = false
      modeButtonRef.value?.focus()
    }
    if (themeMenuOpen.value) {
      themeMenuOpen.value = false
    }
  }
}

onMounted(() => {
  document.addEventListener('click', onDocClick)
  document.addEventListener('keydown', onKeydown)
})

onUnmounted(() => {
  document.removeEventListener('click', onDocClick)
  document.removeEventListener('keydown', onKeydown)
})
</script>

<template>
  <header ref="headerEl" class="app-header">
    <div class="app-header__inner">
      <!-- Brand button (opens About) -->
      <button
        type="button"
        class="brand-btn"
        :aria-label="t('nav.about')"
        :title="t('nav.about')"
        @click="aboutOpen = true"
      >
        <img :src="iconUrl" alt="" width="34" height="34" class="brand-btn__mark" />
        <span class="brand-btn__wordmark">{{ t('app.title') }}</span>
      </button>

      <!-- Desktop primary nav (>=1000px) -->
      <nav class="desktop-nav" :aria-label="t('app.title')">
        <button
          v-for="item in desktopItems"
          :key="item.id"
          type="button"
          class="desktop-nav__link"
          :class="{ 'is-active': activeRoute === item.id }"
          :aria-current="activeRoute === item.id ? 'page' : undefined"
          @click="navigateTo(item.id)"
        >
          <component :is="item.icon" :size="18" :stroke-width="2" aria-hidden="true" />
          <span class="desktop-nav__label" :data-short="item.shortLabel"><span>{{ item.label }}</span></span>
        </button>
      </nav>

      <!-- Right utility controls -->
      <div class="header-utils">
        <!-- Operational mode status pill -->
        <div class="popover-anchor">
          <button
            ref="modeButtonRef"
            type="button"
            class="status-pill"
            :class="`status-pill--${statusPill.tone}`"
            :aria-expanded="modePopoverOpen"
            aria-haspopup="dialog"
            :title="statusPill.label"
            :aria-label="`${t('status.modeStatusDetail')}: ${statusPill.label}`"
            @click.stop="toggleModePopover"
          >
            <Cpu v-if="statusPill.icon === 'local'" :size="16" :stroke-width="2" aria-hidden="true" />
            <Cloud v-else-if="statusPill.icon === 'server'" :size="16" :stroke-width="2" aria-hidden="true" />
            <WifiOff v-else :size="16" :stroke-width="2" aria-hidden="true" />
            <span class="status-pill__text status-pill__text--full">{{ statusPill.label }}</span>
            <span class="status-pill__text status-pill__text--short" aria-hidden="true">{{ statusPill.shortLabel }}</span>
          </button>

          <!-- Engine & status popover -->
          <div
            v-if="modePopoverOpen"
            class="header-popover card"
            role="dialog"
            :aria-label="t('status.modeLabel')"
            @click.stop
          >
            <div class="header-popover__head">
              <span class="text-control" style="font-weight: 600">{{ t('status.modeLabel') }}</span>
              <button
                type="button"
                class="icon-btn"
                :aria-label="t('status.closeMenu')"
                @click="modePopoverOpen = false"
              >
                <X :size="18" :stroke-width="2" aria-hidden="true" />
              </button>
            </div>

            <div class="mode-radios" role="radiogroup" :aria-label="t('status.modeLabel')">
              <button
                v-for="opt in [
                  { id: 'auto' as InferenceMode, title: t('status.modeAuto'), desc: t('status.modeAutoDesc') },
                  { id: 'local' as InferenceMode, title: t('status.modeLocal'), desc: t('status.modeLocalDesc') },
                  { id: 'server' as InferenceMode, title: t('status.modeServer'), desc: t('status.modeServerDesc') },
                ]"
                :key="opt.id"
                type="button"
                role="radio"
                :aria-checked="inferenceMode === opt.id"
                class="mode-radio"
                :class="{ 'is-selected': inferenceMode === opt.id }"
                @click="pickMode(opt.id)"
              >
                <span class="mode-radio__top">
                  <span class="mode-radio__title">{{ opt.title }}</span>
                  <Check v-if="inferenceMode === opt.id" :size="16" :stroke-width="2.5" aria-hidden="true" />
                </span>
                <span class="text-meta mode-radio__desc">{{ opt.desc }}</span>
              </button>
            </div>

            <!-- Installed local model switch when both are downloaded -->
            <div v-if="bothModelsInstalled" class="popover-sub">
              <div class="text-meta" style="font-weight: 600; margin-bottom: 6px">
                {{ t('status.activeModelLabel') }}
              </div>
              <div class="seg-row" role="radiogroup" :aria-label="t('status.activeModelLabel')">
                <button
                  type="button"
                  role="radio"
                  :aria-checked="activeLocalModel === 'small'"
                  class="btn seg-btn"
                  :class="{ 'is-chosen': activeLocalModel === 'small' }"
                  @click="setActiveLocalModel('small')"
                >
                  {{ t('status.modelFast') }}
                </button>
                <button
                  type="button"
                  role="radio"
                  :aria-checked="activeLocalModel === 'full'"
                  class="btn seg-btn"
                  :class="{ 'is-chosen': activeLocalModel === 'full' }"
                  @click="setActiveLocalModel('full')"
                >
                  {{ t('status.modelFull') }}
                </button>
              </div>
            </div>

            <!-- Compact offline readiness summary -->
            <div class="fact-box popover-facts">
              <div class="fact-box__row">
                <span class="fact-box__label">{{ t('packs.endpointActive') }}</span>
                <span class="fact-box__value mono-num">{{ isOnline ? activeServerHost : t('status.waitingConnection') }}</span>
              </div>
              <div v-if="missingMediaSummary.length" class="fact-box__row">
                <span class="fact-box__label">{{ t('packs.notInstalled') }}</span>
                <span class="fact-box__value">{{ missingMediaSummary.join(' · ') }}</span>
              </div>
            </div>

            <div class="popover-footer">
              <button
                type="button"
                class="btn btn--subtle"
                style="width: 100%"
                @click="modePopoverOpen = false; navigateTo('packs')"
              >
                <Download :size="16" :stroke-width="2" aria-hidden="true" />
                <span>{{ hasAnyLocalModel ? t('packs.managePacks') : t('status.goToPacks') }}</span>
              </button>
            </div>
          </div>
        </div>

        <!-- Language segmented toggle (>=360px) -->
        <div class="lang-group" role="group" :aria-label="t('nav.languageLabel')">
          <button
            type="button"
            class="lang-btn"
            :class="{ 'is-active': locale === 'en' }"
            :aria-pressed="locale === 'en'"
            aria-label="English"
            @click="setLocale('en')"
          >
            EN
          </button>
          <button
            type="button"
            class="lang-btn"
            :class="{ 'is-active': locale === 'es' }"
            :aria-pressed="locale === 'es'"
            aria-label="Español"
            @click="setLocale('es')"
          >
            ES
          </button>
        </div>

        <!-- Single compact language switch (<360px) -->
        <button
          type="button"
          class="icon-btn lang-single"
          :aria-label="`${t('nav.languageLabel')}: ${locale.toUpperCase()}`"
          @click="toggleLocaleSingle"
        >
          {{ locale.toUpperCase() }}
        </button>

        <!-- Theme menu button -->
        <div class="popover-anchor">
          <button
            type="button"
            class="icon-btn"
            :aria-label="`${t('nav.themeLabel')}: ${t(`nav.theme${themePref.charAt(0).toUpperCase() + themePref.slice(1)}`)}`"
            :title="t('nav.themeLabel')"
            :aria-expanded="themeMenuOpen"
            aria-haspopup="menu"
            @click.stop="toggleThemeMenu"
          >
            <Moon v-if="resolvedTheme === 'dark'" :size="20" :stroke-width="2" aria-hidden="true" />
            <Sun v-else :size="20" :stroke-width="2" aria-hidden="true" />
          </button>

          <div
            v-if="themeMenuOpen"
            class="theme-popover card"
            role="menu"
            :aria-label="t('nav.themeLabel')"
            @click.stop
          >
            <button
              v-for="opt in [
                { id: 'light' as ThemePreference, label: t('nav.themeLight'), icon: Sun },
                { id: 'dark' as ThemePreference, label: t('nav.themeDark'), icon: Moon },
                { id: 'system' as ThemePreference, label: t('nav.themeSystem'), icon: Monitor },
              ]"
              :key="opt.id"
              type="button"
              role="menuitemradio"
              :aria-checked="themePref === opt.id"
              class="theme-opt"
              :class="{ 'is-active': themePref === opt.id }"
              @click="pickTheme(opt.id)"
            >
              <component :is="opt.icon" :size="18" :stroke-width="2" aria-hidden="true" />
              <span>{{ opt.label }}</span>
              <Check v-if="themePref === opt.id" :size="16" :stroke-width="2.5" class="theme-opt__check" aria-hidden="true" />
            </button>
            <div class="theme-divider" />
            <button
              type="button"
              role="menuitem"
              class="theme-opt theme-opt--phone"
              @click="themeMenuOpen = false; navigateTo('curate')"
            >
              <LayoutGrid :size="18" :stroke-width="2" aria-hidden="true" />
              <span>{{ t('nav.curateFull') }}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              class="theme-opt"
              @click="themeMenuOpen = false; aboutOpen = true"
            >
              <Info :size="18" :stroke-width="2" aria-hidden="true" />
              <span>{{ t('nav.about') }}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  </header>

  <!-- Mobile fixed bottom navigation (<1000px) -->
  <nav class="mobile-bottom-nav" :aria-label="t('app.title')">
    <button
      v-for="item in navItems"
      :key="item.id"
      type="button"
      class="mobile-nav-btn"
      :class="{ 'is-active': activeRoute === item.id }"
      :aria-current="activeRoute === item.id ? 'page' : undefined"
      :aria-label="item.label"
      @click="navigateTo(item.id)"
    >
      <component :is="item.icon" :size="20" :stroke-width="2" aria-hidden="true" />
      <span class="mobile-nav-btn__label">{{ item.shortLabel }}</span>
    </button>
  </nav>
</template>

<style scoped>
.app-header {
  position: sticky;
  top: 0;
  z-index: 40;
  background-color: var(--bg-surface);
  border-bottom: 1px solid var(--border-subtle);
  padding-top: env(safe-area-inset-top, 0px);
}

.app-header__inner {
  max-width: calc(var(--content-max-width) + var(--gutter-desktop) * 2);
  margin: 0 auto;
  height: var(--header-height-desktop);
  padding: 0 var(--gutter-desktop);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-4);
}

.brand-btn {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  min-width: var(--touch-target);
  min-height: var(--touch-target);
  padding: 4px 6px 4px 4px;
  border: 1px solid transparent;
  border-radius: var(--radius-control);
  background: transparent;
  cursor: pointer;
  flex-shrink: 0;
}

.brand-btn:hover {
  background-color: var(--bg-recessed);
}

.brand-btn__mark {
  width: 34px;
  height: 34px;
  border-radius: 6px;
  display: block;
}

.brand-btn__wordmark {
  font-size: 1.125rem;
  line-height: 1.25rem;
  font-weight: 700;
  color: var(--ink-primary);
  letter-spacing: -0.01em;
  white-space: nowrap;
}

.desktop-nav {
  display: flex;
  align-items: stretch;
  gap: var(--space-2);
  height: 100%;
}

.desktop-nav__link {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  min-height: var(--touch-target);
  padding: 0 var(--space-3);
  border: 0;
  background: transparent;
  color: var(--ink-secondary);
  font-family: var(--font-sans);
  font-size: var(--text-control);
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}

.desktop-nav__link:hover {
  color: var(--ink-primary);
  background-color: var(--bg-recessed);
}

.desktop-nav__link.is-active {
  background-color: var(--bg-recessed);
  color: var(--accent-primary);
  font-weight: 700;
}

.desktop-nav__link.is-active::after {
  content: '';
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: 3px;
  background-color: var(--accent-primary);
}

.header-utils {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex-shrink: 0;
}

.popover-anchor {
  position: relative;
}

.status-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: var(--touch-target);
  min-width: var(--touch-target);
  max-width: 210px;
  padding: 0 var(--space-3);
  border-radius: var(--radius-pill);
  border: 1px solid var(--border-control);
  background-color: var(--bg-recessed);
  color: var(--ink-primary);
  font-family: var(--font-sans);
  font-size: var(--text-meta);
  font-weight: 600;
  cursor: pointer;
}

.status-pill--ok {
  border-color: var(--semantic-ok);
  color: var(--semantic-ok);
}

.status-pill--guide {
  border-color: var(--semantic-guide);
  color: var(--semantic-guide);
}

.status-pill--warn {
  border-color: var(--semantic-warn);
  color: var(--semantic-warn);
}

.status-pill__text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.status-pill__text--short {
  display: none;
}

.lang-group {
  display: inline-flex;
  border: 1px solid var(--border-control);
  border-radius: var(--radius-control);
  overflow: hidden;
}

.lang-btn {
  min-width: var(--touch-target);
  min-height: var(--touch-target);
  border: 0;
  background-color: var(--bg-surface);
  color: var(--ink-secondary);
  font-family: var(--font-sans);
  font-size: var(--text-meta);
  font-weight: 600;
  cursor: pointer;
  padding: 0 var(--space-2);
}

.lang-btn + .lang-btn {
  border-left: 1px solid var(--border-subtle);
}

.lang-btn.is-active {
  background-color: var(--bg-recessed);
  color: var(--accent-primary);
  box-shadow: var(--selected-bar);
  font-weight: 700;
}

.lang-single {
  display: none;
  font-size: var(--text-meta);
  font-weight: 700;
}

.header-popover {
  position: absolute;
  top: calc(100% + 8px);
  right: 0;
  width: min(340px, calc(100vw - 24px));
  z-index: 60;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.22);
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.header-popover__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
}

.mode-radios {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.mode-radio {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  min-height: var(--touch-target);
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-control);
  border: 1px solid var(--border-subtle);
  background-color: var(--bg-surface);
  color: var(--ink-primary);
  text-align: left;
  cursor: pointer;
  font-family: var(--font-sans);
}

.mode-radio.is-selected {
  border-color: var(--accent-primary);
  border-left: 4px solid var(--accent-primary);
  background-color: var(--bg-recessed);
}

.mode-radio__top {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: var(--text-control);
  font-weight: 600;
}

.mode-radio__desc {
  text-align: left;
}

.popover-sub {
  padding-top: var(--space-1);
}

.seg-row {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: var(--space-2);
}

.seg-btn {
  font-size: var(--text-meta);
  padding: var(--space-2);
}

.popover-facts {
  font-size: var(--text-meta);
}

.popover-footer {
  display: flex;
}

.theme-popover {
  position: absolute;
  top: calc(100% + 8px);
  right: 0;
  width: 210px;
  padding: var(--space-2);
  z-index: 60;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.22);
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.theme-opt {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-height: var(--touch-target);
  padding: var(--space-2) var(--space-3);
  border: 1px solid transparent;
  border-radius: var(--radius-control);
  background: transparent;
  color: var(--ink-primary);
  font-family: var(--font-sans);
  font-size: var(--text-control);
  cursor: pointer;
  width: 100%;
  text-align: left;
}

.theme-opt:hover {
  background-color: var(--bg-recessed);
}

.theme-opt.is-active {
  background-color: var(--bg-recessed);
  border-color: var(--border-control);
  font-weight: 600;
}

.theme-opt__check {
  margin-left: auto;
  color: var(--accent-primary);
}

.theme-divider {
  height: 1px;
  background-color: var(--border-subtle);
  margin: 4px 0;
}

.mobile-bottom-nav {
  display: none;
}

@media (min-width: 1000px) {
  .theme-opt--phone {
    display: none;
  }
}

/* Five tabs in Spanish: short names first, then no icons. */
@media (max-width: 1279px) {
  .desktop-nav {
    gap: 0;
  }

  .desktop-nav__link {
    padding: 0 10px;
  }

  .desktop-nav__label > span,
  .status-pill__text--full {
    display: none;
  }

  .desktop-nav__label::after {
    content: attr(data-short);
  }

  .status-pill__text--short {
    display: inline;
  }
}

@media (max-width: 1099px) {
  .desktop-nav__link svg {
    display: none;
  }
}

@media (max-width: 999px) {
  .app-header__inner {
    height: var(--header-height-phone);
    padding: 0 var(--gutter-tablet);
    gap: var(--space-2);
  }

  .desktop-nav {
    display: none;
  }

  .header-utils {
    flex: 1;
    min-width: 0;
    justify-content: flex-end;
    gap: 6px;
  }

  .header-utils > .popover-anchor:first-child {
    min-width: 0;
    flex: 0 1 auto;
  }

  .status-pill {
    max-width: min(156px, 100%);
    padding: 0 10px;
  }

  .mobile-bottom-nav {
    position: fixed;
    left: 0;
    right: 0;
    bottom: 0;
    z-index: 45;
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    min-height: calc(var(--bottom-nav-height) + env(safe-area-inset-bottom, 0px));
    padding-bottom: env(safe-area-inset-bottom, 0px);
    background-color: var(--bg-surface);
    border-top: 1px solid var(--border-subtle);
  }

  .mobile-nav-btn {
    position: relative;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 2px;
    min-height: var(--bottom-nav-height);
    border: 0;
    background: transparent;
    color: var(--ink-secondary);
    font-family: var(--font-sans);
    font-size: 0.75rem;
    font-weight: 500;
    cursor: pointer;
    padding: 4px 2px;
  }

  .mobile-nav-btn.is-active {
    background-color: var(--bg-recessed);
    color: var(--accent-primary);
    font-weight: 700;
  }

  .mobile-nav-btn.is-active::before {
    content: '';
    position: absolute;
    top: 0;
    left: 0;
    right: 0;
    height: 3px;
    background-color: var(--accent-primary);
  }

  .mobile-nav-btn__label {
    line-height: 1.1;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 100%;
  }
}

@media (max-width: 767px) {
  .app-header__inner {
    padding-inline: var(--gutter-phone);
  }
}

@media (max-width: 639px) {
  .brand-btn__wordmark {
    display: none;
  }
}

@media (max-width: 400px) {
  .status-pill {
    max-width: none;
    padding: 0 10px;
  }

  .status-pill__text--full {
    display: none;
  }

  .status-pill__text--short {
    display: inline;
  }
}

@media (max-width: 359px) {
  .lang-group {
    display: none;
  }

  .lang-single {
    display: inline-flex;
  }
}
</style>
