/** Small shared helpers for the canvas client. Pure, DOM-safe. */
import { shortId } from './ids'

export function cn(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ')
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

export function formatRelativeTime(iso?: string | number | null, now = Date.now()): string {
  if (iso === undefined || iso === null || iso === '') return ''
  const ts = typeof iso === 'number' ? iso : Date.parse(iso)
  if (!Number.isFinite(ts)) return String(iso)
  const diff = now - ts
  if (diff < 0) {
    const ahead = -diff
    if (ahead < 60_000) return '刚刚'
    if (ahead < 3_600_000) return `${Math.round(ahead / 60_000)} 分钟后`
    if (ahead < 86_400_000) return `${Math.round(ahead / 3_600_000)} 小时后`
    return formatDateTime(ts)
  }
  if (diff < 45_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.max(1, Math.round(diff / 60_000))} 分钟前`
  if (diff < 86_400_000) return `${Math.max(1, Math.round(diff / 3_600_000))} 小时前`
  if (diff < 7 * 86_400_000) return `${Math.max(1, Math.round(diff / 86_400_000))} 天前`
  return formatDateTime(ts)
}

export function formatDateTime(input: string | number | Date | null | undefined): string {
  if (input === undefined || input === null || input === '') return ''
  const d = input instanceof Date ? input : new Date(input)
  if (Number.isNaN(d.getTime())) return String(input)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function formatClock(input: string | number | Date | null | undefined): string {
  if (input === undefined || input === null || input === '') return ''
  const d = input instanceof Date ? input : new Date(input)
  if (Number.isNaN(d.getTime())) return ''
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** Whether a keyboard event originates from an editable field. */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false
  const el = target as HTMLElement
  const tag = el.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (el.isContentEditable) return true
  return false
}

/**
 * Resolve a markdown image path relative to the markdown file that contains it
 * into a workspace-relative path. External URLs and absolute paths are returned
 * unchanged.
 */
export function resolveRelativePath(baseFile: string | null | undefined, src: string): string {
  if (!src) return src
  if (/^[a-z][a-z0-9+.-]*:/i.test(src) || src.startsWith('//')) return src
  const cleanSrc = src.replace(/[?#].*$/, '')
  if (cleanSrc.startsWith('/')) return normalizePath(cleanSrc)
  const baseDir = baseFile ? normalizePath(baseFile).split('/').slice(0, -1).join('/') : ''
  return normalizePath(baseDir ? `${baseDir}/${cleanSrc}` : cleanSrc)
}

export function normalizePath(path: string): string {
  const segments = path.replace(/\\/g, '/').split('/')
  const out: string[] = []
  for (const seg of segments) {
    if (!seg || seg === '.') continue
    if (seg === '..') {
      if (out.length > 0 && out[out.length - 1] !== '..') out.pop()
      else out.push('..')
    } else {
      out.push(seg)
    }
  }
  return out.join('/')
}

export function basename(path: string): string {
  const clean = path.replace(/\/+$/, '')
  const idx = clean.lastIndexOf('/')
  return idx >= 0 ? clean.slice(idx + 1) : clean
}

export function dirname(path: string): string {
  const clean = path.replace(/\/+$/, '')
  const idx = clean.lastIndexOf('/')
  return idx > 0 ? clean.slice(0, idx) : ''
}

const OWNER_PALETTE = [
  '#4f7cff',
  '#0ea5a4',
  '#f08c2e',
  '#a855f7',
  '#e05575',
  '#2f9e5f',
  '#0891b2',
  '#c084fc',
  '#d97706',
  '#3b82f6',
]

export function hashString(input: string): number {
  let hash = 0
  for (let i = 0; i < input.length; i++) {
    hash = (hash * 31 + input.charCodeAt(i)) | 0
  }
  return Math.abs(hash)
}

export function ownerColor(ownerSession?: string | null, ownerRole?: string | null): string {
  const key = ownerRole || ownerSession || ''
  if (!key) return '#94a3b8'
  return OWNER_PALETTE[hashString(key) % OWNER_PALETTE.length]!
}

export function ownerLabel(ownerSession?: string | null, ownerRole?: string | null): string {
  if (ownerRole) return `@${ownerRole}`
  if (ownerSession) return shortId(ownerSession, 18)
  return ''
}

export function truncate(text: string, max: number): string {
  if (text.length <= max) return text
  return `${text.slice(0, Math.max(0, max - 1))}…`
}

/** Meta + Ctrl detection. */
export function isPrimaryModifier(event: { metaKey?: boolean; ctrlKey?: boolean }): boolean {
  return Boolean(event.metaKey || event.ctrlKey)
}

/** Copy text to clipboard; falls back to execCommand on insecure contexts. */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    /* fall through to execCommand */
  }
  try {
    if (typeof document === 'undefined') return false
    const ta = document.createElement('textarea')
    ta.value = text
    ta.setAttribute('readonly', '')
    ta.style.position = 'fixed'
    ta.style.left = '-9999px'
    ta.style.top = '0'
    document.body.appendChild(ta)
    ta.select()
    const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false
    document.body.removeChild(ta)
    return ok
  } catch {
    return false
  }
}

export function errorMessage(error: unknown): string {
  if (!error) return '未知错误'
  if (typeof error === 'string') return error
  if (typeof error === 'object' && 'message' in error && typeof (error as { message?: unknown }).message === 'string') {
    return (error as { message: string }).message
  }
  return String(error)
}

export function ensureArray<T>(value: T[] | undefined | null): T[] {
  return Array.isArray(value) ? value : []
}

export function sameStringSet(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false
  for (const item of a) if (!b.has(item)) return false
  return true
}
