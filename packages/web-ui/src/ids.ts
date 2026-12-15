/**
 * Browser-safe identifier helpers. Never use `crypto.randomUUID` or
 * `crypto.subtle`: the DSH Web UI may be served over plain HTTP on a LAN where
 * neither is available (non-secure context).
 */
let counter = 0

export function randomId(prefix = 'id', length = 8): string {
  counter = (counter + 1) % 0xffffff
  const rand = Math.random().toString(36).slice(2, 2 + length).padEnd(length, '0')
  return `${prefix}_${rand}${counter.toString(36)}`
}

/** Short, human friendly id for session badges. */
export function shortId(id?: string | null, max = 16): string {
  if (!id) return ''
  if (id.length <= max) return id
  return `${id.slice(0, Math.max(4, max - 5))}…${id.slice(-3)}`
}
