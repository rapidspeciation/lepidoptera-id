/**
 * Pure zoom and pan arithmetic for PhotoLightbox (pinch, double-tap, wheel, drag pan, keyboard zoom).
 */

export interface ViewTransform {
  s: number
  x: number
  y: number
}

export const MIN_SCALE = 1
export const MAX_SCALE = 6
export const TAP_SCALE = 2.5
export const IDENTITY: ViewTransform = { s: 1, x: 0, y: 0 }

export function clampView(v: ViewTransform, w: number, h: number): ViewTransform {
  const s = Math.min(MAX_SCALE, Math.max(MIN_SCALE, v.s))
  const x = Math.min(0, Math.max(w - w * s, v.x))
  const y = Math.min(0, Math.max(h - h * s, v.y))
  return { s, x: s === 1 ? 0 : x, y: s === 1 ? 0 : y }
}

export function zoomAt(v: ViewTransform, to: number, px: number, py: number, w: number, h: number): ViewTransform {
  const s = Math.min(MAX_SCALE, Math.max(MIN_SCALE, to))
  const k = s / v.s
  return clampView({ s, x: px - (px - v.x) * k, y: py - (py - v.y) * k }, w, h)
}

export function toggleAt(v: ViewTransform, px: number, py: number, w: number, h: number): ViewTransform {
  return v.s > 1.01 ? IDENTITY : zoomAt(v, TAP_SCALE, px, py, w, h)
}

export function panBy(v: ViewTransform, dx: number, dy: number, w: number, h: number): ViewTransform {
  return clampView({ s: v.s, x: v.x + dx, y: v.y + dy }, w, h)
}

export function pinch(
  start: ViewTransform,
  d0: number,
  d1: number,
  cx: number,
  cy: number,
  w: number,
  h: number,
): ViewTransform {
  return zoomAt(start, start.s * (d1 / Math.max(1, d0)), cx, cy, w, h)
}

export function wheel(
  v: ViewTransform,
  deltaY: number,
  px: number,
  py: number,
  w: number,
  h: number,
): ViewTransform {
  return zoomAt(v, v.s * Math.exp(-deltaY * 0.0015), px, py, w, h)
}
