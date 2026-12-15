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
  pending: '#94a3b8',
  ready: '#0ea5e9',
  running: '#6366f1',
  waiting_review: '#f59e0b',
  blocked: '#f97316',
  done: '#22c55e',
  failed: '#ef4444',
}

/** Marker / minimap colors that work on both themes. */
export const EDGE_COLORS = {
  normal: '#8b95a7',
  conditional: '#8b5cf6',
  loop_back: '#f59e0b',
  broken: '#ef4444',
  ghost: '#7c5cff',
} as const

export const KIND_COLORS: Record<string, string> = {
  step: '#4f7cff',
  gate: '#f59e0b',
  group_ref: '#0ea5a4',
  board_link: '#8b5cf6',
  note: '#64748b',
  reference: '#0891b2',
  artifact: '#e05575',
}

export const CANVAS_THEME = {
  light: {
    dots: '#d8dde7',
    bg: '#f5f6f9',
    minimapBg: '#ffffff',
    minimapMask: 'rgba(238, 242, 248, 0.74)',
    minimapStroke: '#d6dbe6',
  },
  dark: {
    dots: '#2f333c',
    bg: '#15161a',
    minimapBg: '#1c1e23',
    minimapMask: 'rgba(10, 11, 14, 0.62)',
    minimapStroke: '#2a2d34',
  },
} as const
