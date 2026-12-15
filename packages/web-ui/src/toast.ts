/** Tiny global toast store shared by the panel and header entry. */
export type ToastKind = 'info' | 'success' | 'warning' | 'error'

export interface ToastAction {
  label: string
  run: () => void
}

export interface ToastItem {
  id: number
  kind: ToastKind
  text: string
  action?: ToastAction
}

const MAX_TOASTS = 5
let toasts: ToastItem[] = []
let seq = 0
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of Array.from(listeners)) {
    try {
      listener()
    } catch {
      /* listener must never break the toast store */
    }
  }
}

export function subscribeToasts(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function getToastsSnapshot(): ToastItem[] {
  return toasts
}

export function dismissToast(id: number): void {
  const next = toasts.filter((t) => t.id !== id)
  if (next.length === toasts.length) return
  toasts = next
  emit()
}

export function pushToast(
  text: string,
  kind: ToastKind = 'info',
  options: { timeout?: number; action?: ToastAction } = {},
): number {
  const id = ++seq
  const item: ToastItem = { id, kind, text, action: options.action }
  toasts = [...toasts.slice(-(MAX_TOASTS - 1)), item]
  emit()
  const ttl = options.timeout ?? (kind === 'error' ? 7000 : kind === 'warning' ? 5500 : 4200)
  if (ttl > 0 && typeof setTimeout === 'function') {
    setTimeout(() => dismissToast(id), ttl)
  }
  return id
}
