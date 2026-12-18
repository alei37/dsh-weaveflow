/**
 * Theme detection + palette constants.
 *
 * CSS tokens in app.css are driven by the same sources checked here:
 *   body[data-ds-dark-theme], .dark (html/body), [data-theme="dark"] (html/body),
 *   [data-cc-theme="dark"] (html/body) and prefers-color-scheme: dark.
 * Explicit light markers (data-cc-theme="light" / data-theme="light" on html or
 * body) always win. The `.cc-root` element's own `data-cc-theme` attribute is
 * written from this hook, so it is intentionally NOT read back here (avoids a
 * feedback loop when the host theme changes).
 */
import { useEffect, useState } from 'react'

export type ThemeMode = 'light' | 'dark'

const DARK_QUERY = '(prefers-color-scheme: dark)'

function attr(el: Element | null, name: string): string | null {
  try {
    return el ? el.getAttribute(name) : null
  } catch {
    return null
  }
}

function hasClass(el: Element | null, name: string): boolean {
  try {
    return Boolean(el && el.classList && el.classList.contains(name))
  } catch {
    return false
  }
}

/** Read the current theme from host markers + OS preference. */
export function readThemeMode(): ThemeMode {
  try {
    if (typeof document === 'undefined') return 'light'
    const html = document.documentElement
    const body = document.body
    const hosts = [html, body].filter(Boolean) as Element[]

    // Explicit light markers win over every dark source (including OS dark).
    for (const el of hosts) {
      if (attr(el, 'data-cc-theme') === 'light' || attr(el, 'data-theme') === 'light') return 'light'
    }
    // Explicit dark markers.
    for (const el of hosts) {
      if (attr(el, 'data-cc-theme') === 'dark' || attr(el, 'data-theme') === 'dark') return 'dark'
      if (hasClass(el, 'dark')) return 'dark'
    }
    // Host dark theme attribute on <body>.
    if (body && body.hasAttribute('data-ds-dark-theme')) return 'dark'
    // OS fallback.
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      try {
        if (window.matchMedia(DARK_QUERY).matches) return 'dark'
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
  return 'light'
}

export function useThemeMode(): ThemeMode {
  const [mode, setMode] = useState<ThemeMode>(() => readThemeMode())
  useEffect(() => {
    if (typeof document === 'undefined') return
    const refresh = () => {
      const next = readThemeMode()
      setMode((prev) => (prev === next ? prev : next))
    }
    refresh()

    let observer: MutationObserver | null = null
    if (typeof MutationObserver !== 'undefined') {
      observer = new MutationObserver(refresh)
      const options: MutationObserverInit = {
        attributes: true,
        attributeFilter: ['class', 'style', 'data-ds-dark-theme', 'data-theme', 'data-cc-theme'],
      }
      if (document.documentElement) observer.observe(document.documentElement, options)
      if (document.body) observer.observe(document.body, options)
    }

    let mq: MediaQueryList | null = null
    const onMediaChange = () => refresh()
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      try {
        mq = window.matchMedia(DARK_QUERY)
        if (typeof mq.addEventListener === 'function') mq.addEventListener('change', onMediaChange)
        else if (typeof mq.addListener === 'function') mq.addListener(onMediaChange)
      } catch {
        mq = null
      }
    }

    return () => {
      observer?.disconnect()
      if (mq) {
        try {
          if (typeof mq.removeEventListener === 'function') mq.removeEventListener('change', onMediaChange)
          else if (typeof mq.removeListener === 'function') mq.removeListener(onMediaChange)
        } catch {
          /* ignore */
        }
      }
    }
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
    dots: '#d7ddea',
    bg: '#f3f5fa',
    minimapBg: '#ffffff',
    minimapMask: 'rgba(243, 245, 250, 0.72)',
    minimapStroke: '#d7ddea',
  },
  dark: {
    /* L0 canvas: one step below the L1 frame (#10151e); dots stay legible
       without competing with cards. */
    dots: '#222a38',
    bg: '#0c1017',
    minimapBg: '#121822',
    minimapMask: 'rgba(12, 16, 23, 0.72)',
    minimapStroke: '#222a38',
  },
} as const
