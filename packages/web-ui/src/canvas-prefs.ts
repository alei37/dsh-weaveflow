/**
 * Persistent canvas interaction preferences (Stage 2.4).
 *
 * `wheel` keeps the classic mouse behaviour (wheel zooms, drag pans).
 * `trackpad` turns two-finger scrolling into panning and keeps pinch /
 * Ctrl+wheel for zoom — the natural mapping on laptops, still usable in the
 * 480–760px sidebar. Stored per browser profile, SSR-safe.
 */
export type PanMode = 'wheel' | 'trackpad'

const STORAGE_KEY = 'dsh.weaveflow.panMode'
const listeners = new Set<() => void>()
let cached: PanMode | null = null

function read(): PanMode {
  if (cached) return cached
  try {
    const value = typeof localStorage === 'undefined' ? null : localStorage.getItem(STORAGE_KEY)
    cached = value === 'trackpad' ? 'trackpad' : 'wheel'
  } catch {
    cached = 'wheel'
  }
  return cached
}

export function getPanMode(): PanMode {
  return read()
}

export function setPanMode(mode: PanMode): void {
  cached = mode === 'trackpad' ? 'trackpad' : 'wheel'
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(STORAGE_KEY, cached)
  } catch {
    /* private mode — keep the in-memory value */
  }
  for (const listener of listeners) listener()
}

export function subscribePanMode(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function togglePanMode(): PanMode {
  const next: PanMode = read() === 'trackpad' ? 'wheel' : 'trackpad'
  setPanMode(next)
  return next
}
