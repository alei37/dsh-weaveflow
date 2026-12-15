/** Theme detection (DSH sets `data-ds-dark-theme` on <body>) + palette constants. */
import { useEffect, useState } from 'react'

export type ThemeMode = 'light' | 'dark'

function readTheme(): ThemeMode {
  try {
    if (typeof document !== 'undefined' && document.body && document.body.hasAttribute('data-ds-dark-theme')) return 'dark'
  } catch {
    /* ignore */
  }
  return 'light'
}

export function useThemeMode(): ThemeMode {
  const [mode, setMode] = useState<ThemeMode>(() => readTheme())
  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined' || !document.body) return
    const observer = new MutationObserver(() => {
      const next = readTheme()
      setMode((prev) => (prev === next ? prev : next))
    })
    observer.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] })
    return () => observer.disconnect()
  }, [])
  return mode
}

export const STATUS_COLORS: Record<string, string> = {
  pending: '#7f8a9f',
  ready: '#52a8f2',
  running: '#7d8df8',
  waiting_review: '#e2a63f',
  blocked: '#ef8a4a',
  done: '#46b37e',
  failed: '#ef5f68',
}

/** Marker / minimap colors that work on both themes. */
export const EDGE_COLORS = {
  normal: '#75819a',
  conditional: '#a78bfa',
  loop_back: '#e2a84b',
  broken: '#ef5f68',
  ghost: '#9b83ff',
} as const

export const KIND_COLORS: Record<string, string> = {
  step: '#6b9cff',
  gate: '#e2a84b',
  group_ref: '#4fb8b0',
  board_link: '#a78bfa',
  note: '#8b94a7',
  reference: '#5aa9d6',
  artifact: '#e07a99',
}

/**
 * Calm, colour-blind-friendly accents derived deterministically from a group's
 * horizontal order (01, 02, …). Used for phase lanes and the phase navigator.
 */
export const LANE_COLORS: readonly string[] = [
  '#6b9cff',
  '#5fb8cf',
  '#6fbf8b',
  '#d9a85a',
  '#a48ef0',
  '#e07a8b',
  '#57b8b2',
  '#e08f5b',
  '#8f9bb3',
  '#9aa7f0',
]

export function laneColor(index: number): string {
  const n = LANE_COLORS.length
  return LANE_COLORS[((index % n) + n) % n]!
}

export const CANVAS_THEME = {
  light: {
    dots: '#d7dde9',
    bg: '#f3f5f9',
    minimapBg: '#ffffff',
    minimapMask: 'rgba(240, 243, 248, 0.72)',
    minimapStroke: '#d6dbe6',
  },
  dark: {
    dots: '#252b38',
    bg: '#0d1016',
    minimapBg: '#12151c',
    minimapMask: 'rgba(8, 10, 14, 0.7)',
    minimapStroke: '#252b38',
  },
} as const
