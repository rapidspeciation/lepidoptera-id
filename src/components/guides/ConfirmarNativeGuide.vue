<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { AlertTriangle, Download, ImageOff, Info, Maximize2 } from 'lucide-vue-next'
import { useI18n } from '../../i18n'
import { isOnline, openLightbox, packManager, packSnapshot } from '../../lib/appState'
import {
  GUIDE_KICKER, guidePanels, licenseNotice, loadNativeGuides, panelUrl,
  type NativeGuide, type NativeGuidePanel, type NativeGuideStep,
} from '../../lib/confirmar/nativeGuides'
import { fieldNoteForCard, loadConfirmarFieldNotes, type ConfirmarFieldNotesDoc } from '../../lib/taxonomy/confirmarRouter'
import GuidePanelOverlay from './GuidePanelOverlay.vue'
import GuidePdfActions from './GuidePdfActions.vue'

/** A complete Confirmar guide: text, labels and arrows are live, so a language switch needs no download. */
const props = defineProps<{
  cardId: string
  /** The dialog names the region in its own switch, so the guide does not repeat it. */
  hasRegionSwitcher?: boolean
}>()
const emit = defineEmits<{ (e: 'open-packs'): void; (e: 'loaded'): void }>()

const { locale, t, fmtMb } = useI18n()

const guide = ref<NativeGuide | null>(null)
const loadFailed = ref(false)
/** Panel paths whose image did not load. Cleared to try again after reconnecting or saving the pack. */
const broken = ref<Set<string>>(new Set())

async function load() {
  const id = props.cardId
  loadFailed.value = false
  const doc = await loadNativeGuides().catch(() => null)
  if (id !== props.cardId) return
  guide.value = doc?.guides[id] ?? null
  loadFailed.value = !guide.value
  if (guide.value) emit('loaded')
}
watch(() => props.cardId, () => {
  broken.value = new Set()
  void load()
}, { immediate: true })
watch(() => [isOnline.value, packSnapshot.value.guides.cachedBytes], () => {
  broken.value = new Set()
  if (loadFailed.value) void load()
})

/** Checked in the field after the guide was written. The guide cards only show its first two lines. */
const fieldNotes = ref<ConfirmarFieldNotesDoc | null>(null)
void loadConfirmarFieldNotes().then((notes) => { fieldNotes.value = notes }, () => {})
const auditNote = computed(() => fieldNoteForCard(fieldNotes.value, props.cardId, locale.value))

/**
 * Full-page plate saved by an older version. It stands in for the step pictures while those are neither
 * saved nor reachable, so nobody loses a guide by updating the app without a connection.
 */
const legacyPlate = ref<string | null>(null)
watch(
  () => [props.cardId, locale.value, isOnline.value, broken.value.size > 0, packSnapshot.value.guides.cachedBytes],
  async (_now, _before, onCleanup) => {
    let stale = false
    onCleanup(() => { stale = true })
    const find = async () => {
      if (isOnline.value && !broken.value.size) return null
      if (await packManager.guides.isGuideCached(props.cardId)) return null
      return stale ? null : packManager.guides.legacyPlateUrl(props.cardId, locale.value)
    }
    const url = await find().catch(() => null)
    if (!stale) legacyPlate.value = url
  },
  { immediate: true },
)

function enlargePlate() {
  const g = guide.value!
  openLightbox([{
    id: legacyPlate.value!, url: legacyPlate.value!, alt: pairName.value, title: pairName.value, italicTitle: true,
    credit: g[locale.value].footer,
  }])
}

const pairName = computed(() => (guide.value ? `${guide.value.taxonA} vs. ${guide.value.taxonB}` : ''))
const license = computed(() => (guide.value ? licenseNotice(guide.value, locale.value) : null))

/** "Wingspan: 57–63 mm" as its two parts, so a narrow box breaks between them and never inside the value. */
function splitWingspan(text: string | null): { label: string; value: string } | null {
  if (!text) return null
  const at = text.indexOf(':') + 1
  return { label: text.slice(0, at), value: text.slice(at).trim() }
}

const meta = computed(() => guide.value?.[locale.value] ?? null)

/** Field-photo guides print one wingspan line for both species. */
const sharedWingspan = computed(() =>
  guide.value?.layoutKind === 'field_cc' ? splitWingspan(meta.value?.wingspanA ?? null) : null,
)
const species = computed(() => {
  const g = guide.value
  const m = meta.value
  if (!g || !m) return []
  const pills = (side: string) => (m.subspeciesPills ?? []).filter((p) => p.startsWith(side))
  return [
    { side: 'a', name: g.taxonA, alsoCalled: m.speciesSubtitleA, subspecies: m.subspeciesA, pills: pills('A'), wingspan: sharedWingspan.value ? null : splitWingspan(m.wingspanA) },
    { side: 'b', name: g.taxonB, alsoCalled: null, subspecies: m.subspeciesB, pills: pills('B'), wingspan: splitWingspan(m.wingspanB) },
  ]
})

const notes = computed(() =>
  [
    { kind: 'note', note: meta.value?.fieldNote },
    { kind: 'tip', note: meta.value?.fieldTip },
  ].flatMap(({ kind, note }) => (note ? [{ kind, ...note }] : [])),
)

const columns = (step: NativeGuideStep) => {
  const text = step[locale.value]
  return [
    { side: 'a', name: guide.value!.taxonA, caption: text.captionA },
    { side: 'b', name: guide.value!.taxonB, caption: text.captionB },
  ]
}

function panelAlt(step: NativeGuideStep, panel: NativeGuidePanel): string {
  const g = guide.value!
  const name = panel.side === 'a' ? g.taxonA : panel.side === 'b' ? g.taxonB : `${g.taxonA} vs. ${g.taxonB}`
  return `${name}: ${step[locale.value].title}`
}

function markBroken(panel: NativeGuidePanel) {
  broken.value = new Set(broken.value).add(panel.path)
}

function enlarge(panel: NativeGuidePanel) {
  const g = guide.value!
  openLightbox(
    g.steps.flatMap((step) => step.panels.map((p) => ({
      id: p.path,
      url: panelUrl(p),
      alt: panelAlt(step, p),
      title: p.side === 'a' ? g.taxonA : p.side === 'b' ? g.taxonB : `${g.taxonA} vs. ${g.taxonB}`,
      italicTitle: true,
      subtitle: step[locale.value].title,
      credit: g[locale.value].footer,
      guidePanel: p,
    }))),
    guidePanels(g).indexOf(panel),
  )
}
</script>

<template>
  <div v-if="loadFailed" class="native-guide__failed fact-box" role="alert">
    <span class="text-control">{{ t('nativeGuide.loadFailed') }}</span>
    <button type="button" class="btn btn--subtle" @click="load">{{ t('packs.retry') }}</button>
  </div>

  <article v-else-if="guide && meta" class="native-guide" :lang="locale" :data-card-id="guide.cardId">
    <header class="native-guide__head">
      <div class="native-guide__topline">
        <span class="native-guide__kicker">{{ GUIDE_KICKER[locale] }}</span>
        <span v-if="!hasRegionSwitcher" class="badge">{{ meta.region }}</span>
        <span v-if="meta.viewBadge" class="badge">{{ meta.viewBadge }}</span>
        <span v-if="sharedWingspan" class="badge wingspan">{{ sharedWingspan.label }} <span class="wingspan__value">{{ sharedWingspan.value }}</span></span>
      </div>

      <div class="native-guide__pair">
        <div v-for="s in species" :key="s.side" class="species-box" :class="`species-box--${s.side}`">
          <span class="taxon-italic species-box__name">{{ s.name }}</span>
          <span v-if="s.alsoCalled" class="taxon-italic species-box__sub">{{ s.alsoCalled }}</span>
          <span v-if="s.subspecies" class="species-box__sub">{{ s.subspecies }}</span>
          <span v-for="pill in s.pills" :key="pill" class="species-box__sub">{{ pill }}</span>
          <span v-if="s.wingspan" class="badge wingspan species-box__wingspan">{{ s.wingspan.label }} <span class="wingspan__value">{{ s.wingspan.value }}</span></span>
        </div>
      </div>

      <p v-if="meta.subtitle" class="native-guide__subtitle">{{ meta.subtitle }}</p>
      <p v-if="meta.regionDetail" class="text-meta native-guide__subtitle">{{ meta.regionDetail }}</p>
    </header>

    <figure v-if="legacyPlate" class="legacy-plate">
      <button type="button" class="guide-panel" :aria-label="`${t('compare.openLightbox')}: ${pairName}`" @click="enlargePlate">
        <img :src="legacyPlate" :alt="pairName" class="guide-panel__img" decoding="async" @error="legacyPlate = null" />
        <Maximize2 :size="16" :stroke-width="2" class="guide-panel__zoom" aria-hidden="true" />
      </button>
      <figcaption class="legacy-plate__note text-meta">
        <span>{{ t('nativeGuide.legacyPlate') }}</span>
        <button v-if="isOnline" type="button" class="btn btn--subtle" @click="broken = new Set()">{{ t('packs.retry') }}</button>
      </figcaption>
    </figure>

    <section v-for="step in guide.steps" :key="step.num" class="guide-step">
      <div class="guide-step__head">
        <span class="guide-step__num mono-num" aria-hidden="true">{{ step.num }}</span>
        <h3 class="guide-step__title">{{ step[locale].title }}</h3>
        <span v-if="step[locale].view" class="badge">{{ step[locale].view }}</span>
      </div>

      <p v-if="step[locale].caution" class="guide-step__caution">
        <AlertTriangle :size="16" :stroke-width="2" aria-hidden="true" />
        <span>{{ step[locale].caution }}</span>
      </p>

      <!-- With one wide panel both captions sit below it; otherwise each caption follows its own panel -->
      <div class="guide-step__grid" :class="{ 'is-single': step.singleStage }">
        <div v-for="(panel, i) in legacyPlate ? [] : step.panels" :key="panel.path" class="guide-panel-frame" :style="{ order: i }">
          <div v-if="broken.has(panel.path)" class="guide-panel guide-panel--missing" :style="{ aspectRatio: `${panel.width} / ${panel.height}` }">
            <ImageOff :size="22" :stroke-width="2" aria-hidden="true" />
            <span class="text-meta">
              {{ isOnline ? t('nativeGuide.panelFailed') : t('nativeGuide.panelOffline', { size: fmtMb(packSnapshot.guides.totalBytes) }) }}
            </span>
            <button v-if="isOnline" type="button" class="btn btn--subtle" @click="broken = new Set()">{{ t('packs.retry') }}</button>
            <button v-else type="button" class="btn btn--subtle" @click="emit('open-packs')">
              <Download :size="16" :stroke-width="2" aria-hidden="true" />
              <span>{{ t('packs.heading') }}</span>
            </button>
          </div>
          <button
            v-else
            type="button"
            class="guide-panel"
            :style="{ aspectRatio: `${panel.width} / ${panel.height}` }"
            :aria-label="`${t('compare.openLightbox')}: ${panelAlt(step, panel)}`"
            @click="enlarge(panel)"
          >
            <img
              :src="panelUrl(panel)"
              :width="panel.width"
              :height="panel.height"
              :alt="panelAlt(step, panel)"
              class="guide-panel__img"
              loading="lazy"
              decoding="async"
              @error="markBroken(panel)"
            />
            <GuidePanelOverlay :panel="panel" />
            <Maximize2 :size="16" :stroke-width="2" class="guide-panel__zoom" aria-hidden="true" />
          </button>
        </div>
        <div v-for="(col, i) in columns(step)" :key="col.side" class="guide-caption" :class="`guide-caption--${col.side}`" :style="{ order: i }">
          <span class="taxon-italic guide-caption__name">{{ col.name }}</span>
          <p class="guide-caption__text">
            <component
              :is="span.bold ? 'strong' : 'span'"
              v-for="(span, k) in col.caption"
              :key="k"
              :class="{ 'taxon-italic': span.italic }"
            >{{ span.text }}</component>
          </p>
        </div>
      </div>
    </section>

    <aside v-if="auditNote" class="guide-note guide-note--audit" :class="{ 'guide-note--amber': auditNote.severity === 'caution' }">
      <AlertTriangle v-if="auditNote.severity === 'caution'" :size="18" :stroke-width="2" class="guide-note__icon" aria-hidden="true" />
      <Info v-else :size="18" :stroke-width="2" class="guide-note__icon" aria-hidden="true" />
      <p class="guide-note__body">{{ auditNote.text }}</p>
    </aside>
    <aside
      v-for="n in notes"
      :key="n.kind"
      class="guide-note"
      :class="[`guide-note--${n.kind}`, { 'guide-note--amber': n.amber }]"
    >
      <AlertTriangle v-if="n.amber" :size="18" :stroke-width="2" class="guide-note__icon" aria-hidden="true" />
      <Info v-else :size="18" :stroke-width="2" class="guide-note__icon" aria-hidden="true" />
      <div>
        <strong class="guide-note__title">{{ n.title }}</strong>
        <p class="guide-note__body">{{ n.body }}</p>
      </div>
    </aside>

    <footer class="native-guide__foot">
      <div class="text-meta native-guide__credit">
        <p>{{ meta.footer }}</p>
        <p v-if="license" class="native-guide__license">
          {{ license.edited }}<template v-for="url in license.urls" :key="url"> · <a :href="`https://${url}/`" target="_blank" rel="noopener noreferrer license">{{ url }}</a></template>
        </p>
      </div>
      <div class="native-guide__actions">
        <GuidePdfActions :card-id="guide.cardId" @open-packs="emit('open-packs')" />
      </div>
    </footer>
  </article>
  <p v-else class="text-meta" role="status">{{ t('nativeGuide.loading') }}</p>
</template>

<style scoped>
.native-guide {
  --species-a: var(--accent-primary);
  --species-b: var(--semantic-guide);
  container: native-guide / inline-size;
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: var(--space-4);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-card);
  background-color: var(--bg-canvas);
  color: var(--ink-primary);
}

.native-guide__failed,
.native-guide__topline {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2);
}

.native-guide__head {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.native-guide__kicker {
  margin-right: auto;
  font-size: var(--text-control);
  font-weight: 700;
  color: var(--ink-muted);
}

.native-guide__pair,
.guide-step__grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--space-3);
}

.species-box {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--space-1);
  padding: var(--space-3);
  border: 1px solid var(--species-a);
  border-top-width: 4px;
  border-radius: var(--radius-control);
  background-color: var(--bg-surface);
  text-align: center;
}

.species-box--b {
  border-color: var(--species-b);
}

.species-box__name {
  font-size: var(--text-section);
  line-height: var(--lh-section);
  font-weight: 700;
  color: var(--species-a);
  overflow-wrap: anywhere;
}

.species-box--b .species-box__name {
  color: var(--species-b);
}

.species-box__sub {
  font-size: var(--text-meta);
  line-height: var(--lh-meta);
  color: var(--ink-secondary);
}

.wingspan {
  flex-wrap: wrap;
  justify-content: center;
  text-align: center;
  font-variant-numeric: tabular-nums;
}

.wingspan__value {
  white-space: nowrap;
}

.species-box__wingspan {
  margin-top: auto;
}

.legacy-plate {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  margin: 0;
}

.legacy-plate__note {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2);
}

.native-guide__subtitle {
  margin: 0;
  color: var(--ink-secondary);
  text-align: center;
}

.guide-step {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: var(--space-4);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-card);
  background-color: var(--bg-surface);
}

.guide-step__head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2);
}

.guide-step__num {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  width: 28px;
  height: 28px;
  border-radius: 50%;
  background-color: var(--ink-primary);
  color: var(--bg-surface);
  font-weight: 700;
}

.guide-step__title {
  flex: 1 1 200px;
  margin: 0;
  font-size: var(--text-body);
  line-height: var(--lh-body);
  font-weight: 700;
}

.guide-step__caution {
  display: flex;
  align-items: flex-start;
  gap: var(--space-2);
  margin: 0;
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--semantic-warn);
  border-radius: var(--radius-control);
  background-color: var(--bg-warn-tint);
  color: var(--semantic-warn);
  font-size: var(--text-control);
  line-height: var(--lh-control);
  font-weight: 600;
}

.guide-step__caution svg,
.guide-note__icon {
  flex-shrink: 0;
}

.guide-step__grid.is-single .guide-panel-frame {
  grid-column: 1 / -1;
}

/* Two columns: both panels first, then both captions */
.guide-step__grid:not(.is-single) .guide-caption,
.guide-step__grid.is-single .guide-caption {
  order: 2 !important;
}

.guide-panel {
  position: relative;
  display: block;
  width: 100%;
  padding: 0;
  overflow: hidden;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-control);
  /* The panel images are drawn on this archival mat, in both themes. */
  background-color: #ece8dd;
  cursor: zoom-in;
}

.guide-panel--missing {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--space-2);
  min-height: 150px;
  padding: var(--space-2);
  border-style: dashed;
  background-color: var(--bg-recessed);
  color: var(--ink-muted);
  text-align: center;
  cursor: default;
}

.guide-panel__img {
  display: block;
  width: 100%;
  height: 100%;
}

.guide-panel__zoom {
  position: absolute;
  right: 6px;
  bottom: 6px;
  box-sizing: content-box;
  padding: 4px;
  border-radius: var(--radius-tag);
  background-color: var(--bg-surface);
  color: var(--ink-primary);
  opacity: 0;
}

.guide-panel:hover .guide-panel__zoom,
.guide-panel:focus-visible .guide-panel__zoom {
  opacity: 1;
}

.guide-caption {
  padding-left: var(--space-3);
  border-left: 3px solid var(--species-a);
}

.guide-caption--b {
  border-left-color: var(--species-b);
}

.guide-caption__name,
.guide-caption strong {
  color: var(--species-a);
}

.guide-caption--b .guide-caption__name,
.guide-caption--b strong {
  color: var(--species-b);
}

.guide-caption__name {
  font-size: var(--text-meta);
  line-height: var(--lh-meta);
}

.guide-caption__text {
  margin: 0;
  font-size: var(--text-control);
  line-height: 1.4;
}

.guide-note {
  display: flex;
  align-items: flex-start;
  gap: var(--space-2);
  padding: var(--space-3);
  border: 1px solid var(--accent-primary);
  border-radius: var(--radius-card);
  background-color: var(--bg-surface);
}

.guide-note__icon,
.guide-note__title {
  color: var(--accent-primary);
}

.guide-note--amber {
  border-color: var(--semantic-warn);
  background-color: var(--bg-warn-tint);
}

.guide-note--amber .guide-note__icon,
.guide-note--amber .guide-note__title {
  color: var(--semantic-warn);
}

.guide-note__body {
  margin: 2px 0 0;
  font-size: var(--text-control);
  line-height: 1.45;
}

.native-guide__foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--space-2) var(--space-4);
}

.native-guide__credit {
  flex: 1 1 240px;
  overflow-wrap: anywhere;
}

.native-guide__credit p {
  margin: 0;
}

.native-guide__actions {
  margin-left: auto;
}

/* Narrow: one column, each panel followed by its own caption */
@container native-guide (max-width: 559px) {
  .guide-step {
    padding: var(--space-3);
  }

  .guide-step__grid {
    grid-template-columns: minmax(0, 1fr);
  }

  .guide-step__grid:not(.is-single) .guide-caption--a {
    order: 0 !important;
  }

  .guide-step__grid:not(.is-single) .guide-caption--b {
    order: 1 !important;
  }

  .species-box {
    padding: var(--space-2);
  }

  .native-guide__head {
    gap: var(--space-2);
  }

  .species-box__name {
    font-size: var(--text-body);
    line-height: var(--lh-body);
  }
}

@media (max-width: 767px) {
  .native-guide {
    padding: var(--space-2);
  }
}
</style>
