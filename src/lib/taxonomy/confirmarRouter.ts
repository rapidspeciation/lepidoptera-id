/**
 * Merged 5-tier Confirmar visual field-guide router combining:
 * - ithomiini_database TypeScript contract (Waves 2–7, superseding, ridge lean, 5-tier candidate routing)
 * - shiny-wings-gallery enhancements (continental Ecuador polygon, non-trapping side_empty, partial-subspecies humility)
 * - Dynamic Confirmar taxonomy index & structured `surface` enum filtering + audited PILOT10 bilingual field notes.
 */
import { ecuadorSideFromGps, ecuadorSideLeanFromGps, isInContinentalEcuador } from '../geo/countries'
import { SSP_MIN, SSP_SHARE } from '../inference/calibration'
import type { LocationFilter, SideAndes } from '../inference/types'
import { foldDiacritics, lookupOrder } from './taxonNames'

export type ConfirmarLocale = 'es' | 'en'
export type RoutingMode = 'subspecies_and_side' | 'side_only'
export type ConfirmarSurface = 'both' | 'upper' | 'under' | 'restricted'

export type RouteRawStatus =
  | 'active'
  | 'no_unlocked_museum_pair'
  | 'inseparable_in_photos'
  | 'not_reliably_separable_in_photos'
  | 'held_sex_confounded_small_n'
  | 'held_small_n_co_mimics'
  | 'held_suspect_reference_labels'
  | 'inseparable_or_unverified_refs'

export type RegionalRouteStatus =
  | 'active'
  | 'unavailable_deferred_ring'
  | 'inseparable_in_photos'
  | 'not_reliably_separable_in_photos'
  | 'held_sex_confounded_small_n'
  | 'held_small_n_co_mimics'
  | 'held_suspect_reference_labels'
  | 'inseparable_or_unverified_refs'
  | 'conflicting_subspecies_inputs'
  | 'conflicting_side_and_subspecies'
  | 'unknown_subspecies'
  | 'no_card_for_side'
  | 'unknown_pair'

export interface ConfirmarRoute {
  card_id: string | null
  status: RouteRawStatus
  side_andes: SideAndes[]
  side_default_for: SideAndes[]
  region_bucket: 'occidente' | 'oriente' | 'both'
  region_es: string
  region_en: string
  region_detail_es?: string
  region_detail_en?: string
  view_badge_es?: string
  view_badge_en?: string
  taxon_a: string
  taxon_b: string
  subspecies_a_aliases: string[]
  subspecies_b_aliases: string[]
  require_subspecies_a_match?: boolean
  require_subspecies_b_match?: boolean
}

export interface ConfirmarPair {
  pair_id: string
  wave: string
  routing_mode?: RoutingMode
  species_a: string
  species_b: string
  classification: string
  default_card_id: string | null
  supersedes?: string[]
  routes: ConfirmarRoute[]
}

export interface ConfirmarVisualManifest {
  schema: 'confirmar-visual-cards/1'
  counts: {
    total_pairs: number
    active_pairs: number
    active_cards: number
    non_active_pairs: number
    superseded_pairs?: number
    deferred_routes: number
  }
  superseded_pairs?: Record<string, string>
  pairs: Record<string, ConfirmarPair>
}

export interface ConfirmarAlternateCard {
  cardId: string
  regionBadge: string
  regionDetail: string | null
  sideAndes: SideAndes[]
}

export interface RegionalRouteResolution {
  pairId: string
  cardId: string | null
  status: RegionalRouteStatus
  regionFallback: boolean
  guideSide: SideAndes | null
  canSwitchRegion: boolean
  regionBadge: string | null
  regionDetail: string | null
  viewBadge: string | null
  taxonA: string
  taxonB: string
  altText: string | null
  honestNote: string | null
  alternateCards: ConfirmarAlternateCard[]
}

export interface PredictionSubspeciesInput {
  name: string
  p: number
}

export interface PredictionInput {
  name: string
  p: number
  subspecies?: PredictionSubspeciesInput[]
}

export type ConfirmarGuideSource =
  | 'compared'
  | 'compared_comimic'
  | 'runner_up'
  | 'runner_up_pair'
  | 'intraspecific'
  | 'top1_comimic'
  | 'runner_up_comimic'

export interface ConfirmarGuideOption {
  pairId: string
  label: string
}

export interface ConfirmarSideNote {
  pairId: string
  status: RegionalRouteStatus
  taxonA: string
  taxonB: string
  regionBadge: string | null
  honestNote: string
}

export interface ConfirmarCardMatch extends RegionalRouteResolution {
  displayKind: 'card' | 'honest_note' | 'side_empty' | 'hidden'
  source?: ConfirmarGuideSource
  guideOptions?: ConfirmarGuideOption[]
  sideNote?: ConfirmarSideNote | null
  chosenSide?: SideAndes | null
  alternateSide?: SideAndes | null
}

export interface ConfirmarFieldNoteEntry {
  severity: 'caution' | 'info'
  en: string
  es: string
}

export interface ConfirmarFieldNotesDoc {
  schema: string
  source: string
  notes: Record<string, ConfirmarFieldNoteEntry>
}

export interface ConfirmarTaxonomyCard {
  cardId: string
  pairId: string
  wave: string
  speciesA: string
  speciesB: string
  taxonA: string
  taxonB: string
  genusA: string
  genusB: string
  subfamilyA: string
  subfamilyB: string
  tribeA: string
  tribeB: string
  crossGenus: boolean
  crossSubfamily: boolean
  regionBucket: 'occidente' | 'oriente' | 'both'
  sideAndes: SideAndes[]
  regionEn: string
  regionEs: string
  regionDetailEn: string | null
  regionDetailEs: string | null
  viewBadgeEn: string | null
  viewBadgeEs: string | null
  surface: ConfirmarSurface
  surfaceCaution: boolean
  aliases: string[]
  /** Preview strip shared by both languages. */
  thumb: string
  panels: number
  panelBytes: number
  panelPaths: string[]
}

export interface ConfirmarTaxonomyTreeGenus {
  genus: string
  cardIds: string[]
  count: number
}

export interface ConfirmarTaxonomyTreeTribe {
  tribe: string
  count: number
  genera: ConfirmarTaxonomyTreeGenus[]
}

export interface ConfirmarTaxonomyTreeSubfamily {
  subfamily: string
  count: number
  tribes: ConfirmarTaxonomyTreeTribe[]
}

export interface ConfirmarTaxonomyIndex {
  schema: string
  counts: {
    cards: number
    pairs: number
    subfamilies: number
    tribes: number
    genera: number
    species: number
    crossGenus: number
    crossSubfamily: number
    panels: number
    panelBytes: number
  }
  tree: ConfirmarTaxonomyTreeSubfamily[]
  cards: ConfirmarTaxonomyCard[]
}

const norm = (value: string | null | undefined): string =>
  (value ?? '').trim().replace(/\s+/g, ' ').toLowerCase()

const RANK_MARKERS = new Set(['f.', 'ssp.', 'subsp.'])

export const normSubspecies = (value: string | null | undefined): string =>
  norm(value)
    .split(' ')
    .filter((word) => !RANK_MARKERS.has(word))
    .join(' ')
    .replace(/(\s*\?)+$/, '')

function normalizeSide(side: string | null | undefined): SideAndes | null {
  const s = norm(side)
  if (s === 'east' || s === 'este' || s === 'oriente') return 'East'
  if (s === 'west' || s === 'oeste' || s === 'occidente') return 'West'
  return null
}

function mapNonActiveStatus(raw: RouteRawStatus): Exclude<RegionalRouteStatus, 'active'> {
  if (raw === 'no_unlocked_museum_pair') return 'unavailable_deferred_ring'
  if (raw === 'active') return 'no_card_for_side'
  return raw
}

export function honestNoteForStatus(
  status: RegionalRouteStatus,
  locale: ConfirmarLocale,
): string | null {
  if (
    status === 'inseparable_in_photos' ||
    status === 'not_reliably_separable_in_photos' ||
    status === 'inseparable_or_unverified_refs'
  ) {
    return locale === 'en'
      ? "These two look almost identical in field photos; a photo alone can't tell them apart."
      : 'Estas dos especies son casi idénticas en fotos de campo; una foto sola no basta para separarlas.'
  }
  if (
    status === 'unavailable_deferred_ring' ||
    status === 'held_sex_confounded_small_n' ||
    status === 'held_small_n_co_mimics' ||
    status === 'held_suspect_reference_labels'
  ) {
    return locale === 'en'
      ? 'No checked visual guide for this region yet.'
      : 'Aún no hay una guía visual revisada para esta región.'
  }
  return null
}

const HONEST_NOTE_STATUSES = new Set<RegionalRouteStatus>([
  'unavailable_deferred_ring',
  'inseparable_in_photos',
  'not_reliably_separable_in_photos',
  'inseparable_or_unverified_refs',
  'held_sex_confounded_small_n',
  'held_small_n_co_mimics',
  'held_suspect_reference_labels',
])

function buildAlternates(pair: ConfirmarPair, locale: ConfirmarLocale): ConfirmarAlternateCard[] {
  return pair.routes
    .filter((r): r is ConfirmarRoute & { card_id: string } => r.status === 'active' && Boolean(r.card_id))
    .map((r) => ({
      cardId: r.card_id,
      regionBadge: locale === 'en' ? r.region_en : r.region_es,
      regionDetail: (locale === 'en' ? r.region_detail_en : r.region_detail_es) ?? null,
      sideAndes: r.side_andes,
    }))
}

function buildActiveResolution(
  pair: ConfirmarPair,
  route: ConfirmarRoute,
  locale: ConfirmarLocale,
  regionFallback: boolean,
  canSwitchRegion: boolean,
): RegionalRouteResolution {
  const regionBadge = locale === 'en' ? route.region_en : route.region_es
  const regionDetail = (locale === 'en' ? route.region_detail_en : route.region_detail_es) ?? null
  const viewBadge = (locale === 'en' ? route.view_badge_en : route.view_badge_es) ?? null
  const altText =
    locale === 'en'
      ? `Visual field guide comparing ${route.taxon_a} and ${route.taxon_b} (${regionBadge})`
      : `Guía visual de campo para comparar ${route.taxon_a} y ${route.taxon_b} (${regionBadge})`
  const alternateCards = buildAlternates(pair, locale)
  return {
    pairId: pair.pair_id,
    cardId: route.card_id,
    status: 'active',
    regionFallback,
    guideSide: route.side_andes.length === 1 ? route.side_andes[0] : null,
    canSwitchRegion: canSwitchRegion && alternateCards.length > 1,
    regionBadge,
    regionDetail,
    viewBadge,
    taxonA: route.taxon_a,
    taxonB: route.taxon_b,
    altText,
    honestNote: null,
    alternateCards,
  }
}

function buildNullResolution(
  pair: ConfirmarPair,
  status: Exclude<RegionalRouteStatus, 'active'>,
  locale: ConfirmarLocale,
  route?: ConfirmarRoute | null,
): RegionalRouteResolution {
  const regionBadge = route ? (locale === 'en' ? route.region_en : route.region_es) : null
  const regionDetail = route ? ((locale === 'en' ? route.region_detail_en : route.region_detail_es) ?? null) : null
  return {
    pairId: pair.pair_id,
    cardId: null,
    status,
    regionFallback: false,
    guideSide: null,
    canSwitchRegion: false,
    regionBadge,
    regionDetail,
    viewBadge: null,
    taxonA: route?.taxon_a ?? pair.species_a,
    taxonB: route?.taxon_b ?? pair.species_b,
    altText: null,
    honestNote: honestNoteForStatus(status, locale),
    alternateCards: buildAlternates(pair, locale),
  }
}

function infraspecificPart(taxonNorm: string): string | null {
  const words = taxonNorm.split(' ')
  return words.length >= 3 ? words.slice(2).join(' ') : null
}

function aliasMatches(inputNorm: string, aliases: string[]): boolean {
  if (!inputNorm) return false
  const infra = infraspecificPart(inputNorm)
  return aliases.some((a) => {
    const na = normSubspecies(a)
    return na === inputNorm || (infra !== null && na === infra)
  })
}

function isSideOnlyPair(pair: ConfirmarPair): boolean {
  return (
    pair.routing_mode === 'side_only' ||
    pair.wave === 'wave3b_non_ithomiini' ||
    pair.wave === 'wave5_non_ithomiini'
  )
}

export function confirmarContextForLoc(
  loc: LocationFilter,
  manualSide: SideAndes | string | null = null,
): { hide: boolean; sideAndes: SideAndes | null; sideLean: SideAndes | null } {
  const manual = normalizeSide(manualSide)
  const hidden = { hide: true, sideAndes: null, sideLean: null }
  if (!loc) return { hide: false, sideAndes: manual, sideLean: null }
  if (loc.mode === 'country') {
    if (loc.iso && loc.iso.toUpperCase() !== 'EC') return hidden
    return { hide: false, sideAndes: manual, sideLean: null }
  }
  if (loc.mode === 'region') {
    if (loc.region === 'Galapagos') return hidden
    if (loc.region === 'Oriente') return { hide: false, sideAndes: 'East', sideLean: null }
    if (loc.region === 'Costa') return { hide: false, sideAndes: 'West', sideLean: null }
    return { hide: false, sideAndes: manual, sideLean: null }
  }
  if (loc.mode === 'coords') {
    if (!isInContinentalEcuador(loc.lat, loc.lon)) return hidden
    return {
      hide: false,
      sideAndes: ecuadorSideFromGps(loc.lat, loc.lon) || manual || null,
      sideLean: manual ? null : ecuadorSideLeanFromGps(loc.lat, loc.lon),
    }
  }
  return { hide: false, sideAndes: manual, sideLean: null }
}

export function resolveRegionalRoute(
  manifest: ConfirmarVisualManifest,
  input: {
    pairId: string
    sideAndes?: SideAndes | string | null
    sideLean?: SideAndes | string | null
    subspeciesA?: string | null
    subspeciesB?: string | null
    locale: ConfirmarLocale
    preferredCardId?: string | null
  },
): RegionalRouteResolution {
  const canonicalPairId = manifest.pairs[input.pairId]
    ? input.pairId
    : (manifest.superseded_pairs?.[input.pairId] ?? input.pairId)
  const pair = manifest.pairs[canonicalPairId]
  if (!pair) {
    return {
      pairId: input.pairId,
      cardId: null,
      status: 'unknown_pair',
      regionFallback: false,
      guideSide: null,
      canSwitchRegion: false,
      regionBadge: null,
      regionDetail: null,
      viewBadge: null,
      taxonA: '',
      taxonB: '',
      altText: null,
      honestNote: null,
      alternateCards: [],
    }
  }

  const locale = input.locale
  const side = normalizeSide(input.sideAndes)
  const sspA = normSubspecies(input.subspeciesA)
  const sspB = normSubspecies(input.subspeciesB)

  if (pair.routes.length === 1 && pair.routes[0].status === 'not_reliably_separable_in_photos') {
    return buildNullResolution(pair, 'not_reliably_separable_in_photos', locale, pair.routes[0])
  }

  const lean = side ? null : normalizeSide(input.sideLean)
  const guides = pair.routes.filter((r) => r.status === 'active')
  if (lean && guides.length > 0 && !guides.some((r) => r.side_andes.includes(lean))) {
    return buildNullResolution(pair, 'no_card_for_side', locale)
  }

  const routeRejectsSubspecies = (route: ConfirmarRoute): boolean =>
    !isSideOnlyPair(pair) &&
    ((Boolean(route.require_subspecies_a_match) && sspA.length > 0 && !aliasMatches(sspA, route.subspecies_a_aliases)) ||
      (Boolean(route.require_subspecies_b_match) && sspB.length > 0 && !aliasMatches(sspB, route.subspecies_b_aliases)))

  // Step 1: Subspecies match (with partial-subspecies humility from gallery router)
  const hasSspInput = !isSideOnlyPair(pair) && (sspA.length > 0 || sspB.length > 0)
  if (hasSspInput) {
    const eligibleRoutes = pair.routes.filter((r) => !routeRejectsSubspecies(r))
    const matchesA = sspA ? eligibleRoutes.filter((r) => aliasMatches(sspA, r.subspecies_a_aliases)) : []
    const matchesB = sspB ? eligibleRoutes.filter((r) => aliasMatches(sspB, r.subspecies_b_aliases)) : []

    if (matchesA.length > 0 && matchesB.length > 0) {
      const intersection = matchesA.filter((r) => matchesB.includes(r))
      if (intersection.length === 0) {
        return buildNullResolution(pair, 'conflicting_subspecies_inputs', locale)
      }
      const route = (side ? intersection.find((r) => r.side_andes.includes(side)) : null) ?? intersection[0]
      if (side && !route.side_andes.includes(side)) {
        return buildNullResolution(pair, 'conflicting_side_and_subspecies', locale, route)
      }
      if (route.status !== 'active') {
        return buildNullResolution(pair, mapNonActiveStatus(route.status), locale, route)
      }
      return buildActiveResolution(pair, route, locale, false, false)
    }

    const matched = matchesA.length > 0 ? matchesA : matchesB
    if (matched.length > 0) {
      const partial = matchesA.length > 0 ? sspB.length > 0 : sspA.length > 0
      if (!side && partial && input.preferredCardId) {
        const chosen = pair.routes.find(
          (r) => r.status === 'active' && r.card_id === input.preferredCardId && !routeRejectsSubspecies(r),
        )
        if (chosen) return buildActiveResolution(pair, chosen, locale, false, true)
      }
      const route = (side ? matched.find((r) => r.side_andes.includes(side)) : null) ?? matched[0]
      if (side && !route.side_andes.includes(side)) {
        return buildNullResolution(pair, 'conflicting_side_and_subspecies', locale, route)
      }
      if (route.status !== 'active') {
        return buildNullResolution(pair, mapNonActiveStatus(route.status), locale, route)
      }
      const ask = !side && partial
      return buildActiveResolution(pair, route, locale, ask, ask)
    }

    if (
      !side ||
      pair.routes.some((r) => r.status === 'active' && r.side_default_for.includes(side) && routeRejectsSubspecies(r))
    ) {
      return buildNullResolution(pair, 'unknown_subspecies', locale)
    }
  }

  // Step 2: Side-only match
  if (side) {
    const activeForSide = pair.routes.filter(
      (r) => r.status === 'active' && r.side_default_for.includes(side) && !routeRejectsSubspecies(r),
    )
    if (activeForSide.length === 1) {
      return buildActiveResolution(pair, activeForSide[0], locale, false, false)
    }
    const nonActiveForSide = pair.routes.find((r) => r.status !== 'active' && r.side_andes.includes(side))
    if (nonActiveForSide) {
      return buildNullResolution(pair, mapNonActiveStatus(nonActiveForSide.status), locale, nonActiveForSide)
    }
    return buildNullResolution(pair, 'no_card_for_side', locale)
  }

  // Step 3: Unknown region fallback
  if (input.preferredCardId) {
    const chosen = pair.routes.find((r) => r.status === 'active' && r.card_id === input.preferredCardId)
    if (chosen) return buildActiveResolution(pair, chosen, locale, false, true)
  }
  if (pair.default_card_id) {
    const defRoute = pair.routes.find((r) => r.status === 'active' && r.card_id === pair.default_card_id)
    if (defRoute) return buildActiveResolution(pair, defRoute, locale, true, true)
  }
  const firstNonActive = pair.routes.find((r) => r.status !== 'active')
  if (firstNonActive) {
    return buildNullResolution(pair, mapNonActiveStatus(firstNonActive.status), locale, firstNonActive)
  }
  return buildNullResolution(pair, 'no_card_for_side', locale)
}

function dominantSubspecies(pred: PredictionInput | undefined): string | null {
  const list = pred?.subspecies
  if (!list || list.length === 0) return null
  const best = list[0]
  if (!best?.name?.trim()) return null
  if (best.p < SSP_MIN || (pred.p > 0 && best.p < SSP_SHARE * pred.p)) return null
  return best.name.trim()
}

function parentSpeciesOf(taxon: string): string {
  const parts = taxon.trim().split(/\s+/)
  return parts.length >= 2 ? `${parts[0]} ${parts[1]}` : taxon.trim()
}

interface PairLookupMatch {
  pair: ConfirmarPair
  subspeciesA: string | null
  subspeciesB: string | null
}

function findPairForSpecies(
  manifest: ConfirmarVisualManifest,
  pred1: PredictionInput,
  pred2: PredictionInput,
): PairLookupMatch | null {
  const n1 = norm(pred1.name)
  const n2 = norm(pred2.name)
  if (!n1 || !n2 || n1 === n2) return null
  let fallbackMatch: PairLookupMatch | null = null
  for (const pair of Object.values(manifest.pairs)) {
    const pa = norm(pair.species_a)
    const pb = norm(pair.species_b)
    let match: PairLookupMatch | null = null
    if (n1 === pa && n2 === pb) {
      match = { pair, subspeciesA: dominantSubspecies(pred1), subspeciesB: dominantSubspecies(pred2) }
    } else if (n1 === pb && n2 === pa) {
      match = { pair, subspeciesA: dominantSubspecies(pred2), subspeciesB: dominantSubspecies(pred1) }
    }
    if (!match) continue
    if (pair.routes.some((r) => r.status === 'active')) return match
    fallbackMatch = match
  }
  return fallbackMatch
}

function findIntraspecificPair(manifest: ConfirmarVisualManifest, topPred: PredictionInput): PairLookupMatch | null {
  const topNorm = norm(topPred.name)
  if (!topNorm) return null
  const ssps = topPred.subspecies ?? []
  const topSsp = dominantSubspecies(topPred)
  const topSspNorm = normSubspecies(topSsp)
  for (const pair of Object.values(manifest.pairs)) {
    const parentA = norm(parentSpeciesOf(pair.species_a))
    const parentB = norm(parentSpeciesOf(pair.species_b))
    if (parentA !== parentB || parentA !== topNorm) continue
    const pa = norm(pair.species_a)
    const pb = norm(pair.species_b)
    if (ssps.length > 0) {
      if (!topSspNorm) continue
      const topInfra = infraspecificPart(topSspNorm) ?? topSspNorm
      const isTopA = topSspNorm === pa || topInfra === infraspecificPart(pa)
      const isTopB = topSspNorm === pb || topInfra === infraspecificPart(pb)
      if (!isTopA && !isTopB) continue
      return { pair, subspeciesA: isTopA ? pair.species_a : null, subspeciesB: isTopB ? pair.species_b : null }
    }
    return { pair, subspeciesA: null, subspeciesB: null }
  }
  return null
}

const LATER_RUNNER_UPS: [number, number][] = [
  [2, 0.05],
  [3, 0.01],
]

function displayKindOf(resolution: RegionalRouteResolution): 'card' | 'honest_note' | 'hidden' {
  if (resolution.status === 'active' && resolution.cardId) return 'card'
  return HONEST_NOTE_STATUSES.has(resolution.status) && resolution.honestNote ? 'honest_note' : 'hidden'
}

function buildSideNote(resolution: RegionalRouteResolution | null | undefined): ConfirmarSideNote | null {
  if (!resolution || displayKindOf(resolution) !== 'honest_note' || !resolution.honestNote) return null
  return {
    pairId: resolution.pairId,
    status: resolution.status,
    taxonA: resolution.taxonA,
    taxonB: resolution.taxonB,
    regionBadge: resolution.regionBadge,
    honestNote: resolution.honestNote,
  }
}

function optionLabel(pair: ConfirmarPair, anchorNorm: string): string {
  const a = norm(pair.species_a)
  const b = norm(pair.species_b)
  if (a === anchorNorm) return pair.species_b
  if (b === anchorNorm) return pair.species_a
  const parentA = norm(parentSpeciesOf(pair.species_a))
  const parentB = norm(parentSpeciesOf(pair.species_b))
  if (parentA === parentB && parentA === anchorNorm) {
    const fa = infraspecificPart(a) ?? pair.species_a
    const fb = infraspecificPart(b) ?? pair.species_b
    return `${fa} / ${fb}`
  }
  return `${pair.species_a} vs. ${pair.species_b}`
}

export interface ConfirmarResolveInput {
  topPredictions: PredictionInput[]
  comparedSpecies?: string | null
  sideAndes?: SideAndes | string | null
  sideLean?: SideAndes | string | null
  locale: ConfirmarLocale
  preferredCardId?: string | null
  preferredPairId?: string | null
}

export function resolveConfirmarVisualCard(
  manifest: ConfirmarVisualManifest,
  input: ConfirmarResolveInput,
): ConfirmarCardMatch | null {
  const preds = input.topPredictions
  if (!manifest || !preds || preds.length === 0) return null

  const top1 = preds[0]
  const top1Norm = norm(top1.name)
  const resolve = (found: PairLookupMatch, allowPreferredCard = true): RegionalRouteResolution =>
    resolveRegionalRoute(manifest, {
      pairId: found.pair.pair_id,
      sideAndes: input.sideAndes,
      sideLean: input.sideLean,
      subspeciesA: found.subspeciesA,
      subspeciesB: found.subspeciesB,
      locale: input.locale,
      preferredCardId: allowPreferredCard ? input.preferredCardId : null,
    })
  const finish = (
    resolution: RegionalRouteResolution,
    source: ConfirmarGuideSource,
    guideOptions: ConfirmarGuideOption[] = [],
    sideNote: ConfirmarSideNote | null = null,
  ): ConfirmarCardMatch => ({ ...resolution, displayKind: displayKindOf(resolution), source, guideOptions, sideNote })

  const pickCard = (
    cards: { resolution: RegionalRouteResolution; source: ConfirmarGuideSource }[],
    anchorNorm: string,
    sideNote: ConfirmarSideNote | null,
  ): ConfirmarCardMatch => {
    const chosen = cards.find((c) => c.resolution.pairId === input.preferredPairId) ?? cards[0]
    const guideOptions: ConfirmarGuideOption[] =
      cards.length > 1
        ? cards.map((c) => ({
            pairId: c.resolution.pairId,
            label: optionLabel(manifest.pairs[c.resolution.pairId], anchorNorm),
          }))
        : []
    return finish(chosen.resolution, chosen.source, guideOptions, sideNote)
  }

  const findComimics = (anchor: PredictionInput, seenPairIds: Set<string>): RegionalRouteResolution[] => {
    const anchorNorm = norm(anchor.name)
    if (!anchorNorm) return []
    const anchorSsp = dominantSubspecies(anchor)
    const out: RegionalRouteResolution[] = []
    for (const pair of Object.values(manifest.pairs)) {
      if (seenPairIds.has(pair.pair_id)) continue
      const isA = norm(pair.species_a) === anchorNorm
      const isB = norm(pair.species_b) === anchorNorm
      if (isA === isB || !pair.routes.some((r) => r.status === 'active')) continue
      seenPairIds.add(pair.pair_id)
      const resolution = resolve({ pair, subspeciesA: isA ? anchorSsp : null, subspeciesB: isB ? anchorSsp : null }, false)
      if (displayKindOf(resolution) !== 'card' || resolution.regionFallback) continue
      const partnerName = isA ? pair.species_b : pair.species_a
      const partnerSsp = dominantSubspecies(preds.find((p) => norm(p.name) === norm(partnerName)))
      if (partnerSsp) {
        const check = resolve(
          { pair, subspeciesA: isA ? anchorSsp : partnerSsp, subspeciesB: isB ? anchorSsp : partnerSsp },
          false,
        )
        if (displayKindOf(check) !== 'card' || check.cardId !== resolution.cardId) continue
      }
      out.push(resolution)
    }
    return out
  }

  // Tier 0: Explicit compared candidate C
  if (input.comparedSpecies && norm(input.comparedSpecies) !== top1Norm) {
    const comparedNorm = norm(input.comparedSpecies)
    const comparedPred = preds.find((p) => norm(p.name) === comparedNorm) ?? { name: input.comparedSpecies, p: 0 }
    const directFound = findPairForSpecies(manifest, top1, comparedPred)
    const directRes = directFound ? resolve(directFound) : null
    if (directRes && displayKindOf(directRes) === 'card') return finish(directRes, 'compared')

    const seenPairIds = new Set<string>(directFound ? [directFound.pair.pair_id] : [])
    const comparedCards: { resolution: RegionalRouteResolution; source: ConfirmarGuideSource }[] = []
    for (let i = 1; i < preds.length; i++) {
      const other = preds[i]
      if (norm(other.name) === comparedNorm) continue
      if (i > 1 && other.p < 0.01) continue
      const found = findPairForSpecies(manifest, comparedPred, other)
      if (!found || seenPairIds.has(found.pair.pair_id)) continue
      seenPairIds.add(found.pair.pair_id)
      const resolution = resolve(found)
      if (displayKindOf(resolution) === 'card') comparedCards.push({ resolution, source: 'compared' })
    }
    const intra = findIntraspecificPair(manifest, comparedPred)
    if (intra && !seenPairIds.has(intra.pair.pair_id)) {
      seenPairIds.add(intra.pair.pair_id)
      const resolution = resolve(intra)
      if (displayKindOf(resolution) === 'card') comparedCards.push({ resolution, source: 'compared' })
    }
    for (const resolution of findComimics(comparedPred, seenPairIds)) {
      comparedCards.push({ resolution, source: 'compared_comimic' })
    }
    if (comparedCards.length > 0) return pickCard(comparedCards, comparedNorm, buildSideNote(directRes))
    return directRes ? finish(directRes, 'compared') : null
  }

  // Tier 1: (#1, #2), intraspecific of #1, (#1, #3 >= 5%), (#1, #4 >= 1%)
  const candidates: { found: PairLookupMatch; source: ConfirmarGuideSource }[] = []
  const pushCandidate = (found: PairLookupMatch | null, source: ConfirmarGuideSource) => {
    if (found && !candidates.some((c) => c.found.pair.pair_id === found.pair.pair_id)) {
      candidates.push({ found, source })
    }
  }
  if (preds.length >= 2) pushCandidate(findPairForSpecies(manifest, top1, preds[1]), 'runner_up')
  pushCandidate(findIntraspecificPair(manifest, top1), 'intraspecific')
  for (const [index, minP] of LATER_RUNNER_UPS) {
    const pred = preds[index]
    if (pred && pred.p >= minP) pushCandidate(findPairForSpecies(manifest, top1, pred), 'runner_up')
  }
  const resolved = candidates.map((c) => ({ ...c, resolution: resolve(c.found) }))
  const firstNote = resolved.find((r) => displayKindOf(r.resolution) === 'honest_note') ?? null
  const seenPairIds = new Set(candidates.map((c) => c.found.pair.pair_id))

  // Tier 2: #1 unranked fail-closed co-mimics
  const comimics = findComimics(top1, seenPairIds)
  const cards = [
    ...resolved.filter((r) => displayKindOf(r.resolution) === 'card'),
    ...comimics.map((resolution) => ({ resolution, source: 'top1_comimic' as const })),
  ]
  if (cards.length > 0) return pickCard(cards, top1Norm, buildSideNote(firstNote?.resolution))

  // Tier 3: Runner-up pairs (preds[i], preds[j])
  const fallbackCards: { resolution: RegionalRouteResolution; source: ConfirmarGuideSource }[] = []
  for (let i = 1; i < preds.length; i++) {
    if (preds[i].p < 0.05) continue
    for (let j = i + 1; j < preds.length; j++) {
      if (preds[j].p < 0.01) continue
      const found = findPairForSpecies(manifest, preds[i], preds[j])
      if (!found || seenPairIds.has(found.pair.pair_id)) continue
      seenPairIds.add(found.pair.pair_id)
      const resolution = resolve(found)
      if (displayKindOf(resolution) === 'card') fallbackCards.push({ resolution, source: 'runner_up_pair' })
    }
  }

  // Tier 4: Strong #2 intraspecific + co-mimics
  if (
    fallbackCards.length === 0 &&
    preds.length >= 2 &&
    (preds[1].p >= 0.15 || (top1.p > 0 && preds[1].p >= 0.5 * top1.p))
  ) {
    const intra2 = findIntraspecificPair(manifest, preds[1])
    if (intra2 && !seenPairIds.has(intra2.pair.pair_id)) {
      seenPairIds.add(intra2.pair.pair_id)
      const resolution = resolve(intra2)
      if (displayKindOf(resolution) === 'card') fallbackCards.push({ resolution, source: 'intraspecific' })
    }
    for (const resolution of findComimics(preds[1], seenPairIds)) {
      fallbackCards.push({ resolution, source: 'runner_up_comimic' })
    }
  }
  if (fallbackCards.length > 0) return pickCard(fallbackCards, top1Norm, buildSideNote(firstNote?.resolution))

  // Tier 5: Honest note fallback
  const first = resolved[0]
  return first ? finish(first.resolution, first.source) : null
}

/** Non-trapping manual side switch: returns `displayKind: 'side_empty'` when the chosen side has no guide. */
export function resolveConfirmarForSide(
  manifest: ConfirmarVisualManifest,
  input: ConfirmarResolveInput,
  chosenSide: SideAndes | string | null,
  unchosen: { sideAndes: SideAndes | null; sideLean: SideAndes | null } = { sideAndes: null, sideLean: null },
): ConfirmarCardMatch | null {
  const m = resolveConfirmarVisualCard(manifest, input)
  const side = normalizeSide(chosenSide)
  const manual = !!side && normalizeSide(input.sideAndes) === side && !normalizeSide(unchosen.sideAndes)
  if (m && m.displayKind !== 'hidden') return manual ? { ...m, chosenSide: side } : m
  if (!manual) return m
  const fallback = resolveConfirmarVisualCard(manifest, {
    ...input,
    sideAndes: null,
    sideLean: unchosen.sideLean ?? null,
    preferredCardId: null,
  })
  if (!fallback || fallback.displayKind !== 'card' || !fallback.guideSide || fallback.guideSide === side) return m
  return { ...(m || fallback), displayKind: 'side_empty', chosenSide: side, alternateSide: fallback.guideSide }
}

export interface ConfirmarFilterOptions {
  query?: string
  region?: 'all' | 'west' | 'east' | 'both'
  surface?: 'all' | ConfirmarSurface
  subfamily?: string | null
  tribe?: string | null
  genus?: string | null
}

export function filterConfirmarCards(
  cards: readonly ConfirmarTaxonomyCard[],
  opts: ConfirmarFilterOptions = {},
): ConfirmarTaxonomyCard[] {
  const q = foldDiacritics(opts.query || '')
  const tokens = q ? q.split(/\s+/).filter(Boolean) : []
  return cards.filter((c) => {
    if (opts.subfamily && c.subfamilyA !== opts.subfamily && c.subfamilyB !== opts.subfamily) return false
    if (opts.tribe && c.tribeA !== opts.tribe && c.tribeB !== opts.tribe) return false
    if (opts.genus && c.genusA !== opts.genus && c.genusB !== opts.genus) return false
    if (opts.region && opts.region !== 'all') {
      if (opts.region === 'west' && !c.sideAndes.includes('West')) return false
      if (opts.region === 'east' && !c.sideAndes.includes('East')) return false
      if (opts.region === 'both' && c.regionBucket !== 'both') return false
    }
    if (opts.surface && opts.surface !== 'all' && c.surface !== opts.surface) return false
    if (tokens.length > 0) {
      const hay = foldDiacritics(
        [
          c.speciesA,
          c.speciesB,
          c.taxonA,
          c.taxonB,
          c.genusA,
          c.genusB,
          c.tribeA,
          c.tribeB,
          c.subfamilyA,
          c.subfamilyB,
          c.regionEn,
          c.regionEs,
          ...c.aliases,
        ].join(' '),
      )
      if (!tokens.every((tok) => hay.includes(tok))) return false
    }
    return true
  })
}

export interface TaxonGuideMatch {
  card: ConfirmarTaxonomyCard
  /** `species`: the plate covers the same species, but not the exact subspecies that was asked for. */
  scope: 'exact' | 'species'
}

/**
 * Plates for one taxon: those that name it (or list it as an alias) first, then, for a subspecies, the other plates
 * of its species. Names are compared word by word on one side at a time, so two half matches never add up to a hit.
 */
export function guidesForTaxon(cards: readonly ConfirmarTaxonomyCard[], taxon: string): TaxonGuideMatch[] {
  const wordsOf = (s: string) => foldDiacritics(s).split(/[^a-z-]+/).filter(Boolean)
  const names = lookupOrder(taxon).map(wordsOf).filter((w) => w.length > 0)
  const rank = wordsOf(taxon).length
  if (!names.length || rank === 0) return []
  const species = new Set(names.map((w) => w.slice(0, 2).join(' ')))
  const exact: TaxonGuideMatch[] = []
  const broader: TaxonGuideMatch[] = []
  const seen = new Set<string>()
  for (const card of cards) {
    if (seen.has(card.cardId)) continue
    seen.add(card.cardId)
    const ofSpecies = [card.speciesA, card.speciesB].some((s) => species.has(wordsOf(s).join(' ')))
    const named =
      rank === 1
        ? [card.genusA, card.genusB].some((g) => names.some((w) => w[0] === wordsOf(g)[0]))
        : [card.taxonA, card.taxonB, ...card.aliases].some((label) => {
            const words = wordsOf(label)
            // Some plates of the right species list a subspecies by its last name alone.
            if (words.length === 1) return ofSpecies && names.some((w) => w.length > 2 && w[2] === words[0])
            return names.some((w) => w.every((part) => words.includes(part)))
          })
    if (named || (rank === 2 && ofSpecies)) exact.push({ card, scope: 'exact' })
    else if (ofSpecies) broader.push({ card, scope: 'species' })
  }
  return [...exact, ...broader]
}

export function fieldNoteForCard(
  notesDoc: ConfirmarFieldNotesDoc | null | undefined,
  cardId: string | null | undefined,
  locale: ConfirmarLocale,
): { severity: 'caution' | 'info'; text: string } | null {
  if (!notesDoc || !cardId) return null
  const entry = notesDoc.notes?.[cardId]
  if (!entry) return null
  // The card's icon already says "caution" or "note", so the audit prefix would only repeat it.
  const text = (locale === 'es' ? entry.es : entry.en)?.replace(
    /^(?:Field-audit (?:caution|note)|(?:Aviso|Nota) de auditoría de campo):\s*/i,
    '',
  )
  return text ? { severity: entry.severity, text: text[0].toUpperCase() + text.slice(1) } : null
}

let manifestMemo: Promise<ConfirmarVisualManifest> | null = null
let taxonomyIndexMemo: Promise<ConfirmarTaxonomyIndex> | null = null
let fieldNotesMemo: Promise<ConfirmarFieldNotesDoc> | null = null

export function loadConfirmarManifest(
  baseUrl = (import.meta.env?.BASE_URL ?? './'),
  fetchImpl: typeof fetch = (...a) => globalThis.fetch(...a),
): Promise<ConfirmarVisualManifest> {
  const base = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`
  manifestMemo ??= fetchImpl(`${base}confirmar/confirmar_visual_manifest.json`, { credentials: 'same-origin' })
    .then((r) => (r.ok ? (r.json() as Promise<ConfirmarVisualManifest>) : Promise.reject(new Error(`HTTP ${r.status}`))))
    .catch((err) => {
      manifestMemo = null
      throw err
    })
  return manifestMemo
}

export function loadConfirmarTaxonomyIndex(
  baseUrl = (import.meta.env?.BASE_URL ?? './'),
  fetchImpl: typeof fetch = (...a) => globalThis.fetch(...a),
): Promise<ConfirmarTaxonomyIndex> {
  const base = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`
  taxonomyIndexMemo ??= fetchImpl(`${base}confirmar/confirmar_taxonomy_index.json`, { credentials: 'same-origin' })
    .then((r) => (r.ok ? (r.json() as Promise<ConfirmarTaxonomyIndex>) : Promise.reject(new Error(`HTTP ${r.status}`))))
    .catch((err) => {
      taxonomyIndexMemo = null
      throw err
    })
  return taxonomyIndexMemo
}

export function loadConfirmarFieldNotes(
  baseUrl = (import.meta.env?.BASE_URL ?? './'),
  fetchImpl: typeof fetch = (...a) => globalThis.fetch(...a),
): Promise<ConfirmarFieldNotesDoc> {
  const base = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`
  fieldNotesMemo ??= fetchImpl(`${base}data/confirmar_field_notes.json`, { credentials: 'same-origin' })
    .then((r) => (r.ok ? (r.json() as Promise<ConfirmarFieldNotesDoc>) : Promise.reject(new Error(`HTTP ${r.status}`))))
    .catch((err) => {
      fieldNotesMemo = null
      throw err
    })
  return fieldNotesMemo
}
