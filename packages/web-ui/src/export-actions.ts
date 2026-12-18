/**
 * JSON Canvas download helpers (Stage B3).
 *
 * The pure pieces (filename parsing / sanitising / support check) live here so
 * they can be unit-tested without a DOM; `downloadJsonCanvas` is the only
 * function that touches the browser and it no-ops under SSR.
 */

export const DEFAULT_EXPORT_FILENAME = 'board.canvas'
const MAX_FILENAME_LENGTH = 120
const UNSAFE_FILENAME_CHARS = /[\u0000-\u001f\u007f<>:"|?*\\/]+/g

/** Fallback `<boardId>.canvas`, sanitised for a download attribute. */
export function fallbackExportFilename(boardId: string | null | undefined): string {
  const id = typeof boardId === 'string' ? boardId.trim() : ''
  return sanitizeDownloadFilename(id ? `${id}.canvas` : DEFAULT_EXPORT_FILENAME, DEFAULT_EXPORT_FILENAME)
}

/**
 * Resolve the filename of a `Content-Disposition` header.
 * Supports `filename="a b.canvas"`, bare `filename=a.canvas` and RFC 5987
 * `filename*=UTF-8''a%20b.canvas`; falls back to the sanitised fallback when
 * the header is missing or unusable.
 */
export function exportFilenameFromDisposition(
  header: string | null | undefined,
  fallback: string = DEFAULT_EXPORT_FILENAME,
): string {
  const raw = typeof header === 'string' ? header : ''
  let name = ''
  if (raw) {
    const extended = /filename\*\s*=\s*([^;]+)/i.exec(raw)
    if (extended?.[1]) {
      let value = extended[1].trim().replace(/^["']|["']$/g, '')
      const parts = value.split("''")
      if (parts.length === 2) value = parts[1] ?? ''
      try {
        name = decodeURIComponent(value)
      } catch {
        name = value
      }
    }
    if (!name) {
      const plain = /filename\s*=\s*("([^"]*)"|'([^']*)'|([^;]+))/i.exec(raw)
      name = (plain?.[2] ?? plain?.[3] ?? plain?.[4] ?? '').trim()
    }
  }
  return sanitizeDownloadFilename(name, fallback)
}

/**
 * Strip directory components and characters that are illegal in download
 * filenames; guarantees a non-empty ASCII-safe result and caps the length.
 */
export function sanitizeDownloadFilename(name: string | null | undefined, fallback: string = DEFAULT_EXPORT_FILENAME): string {
  const clean = (input: string | null | undefined): string => {
    let value = typeof input === 'string' ? input : ''
    value = value.trim()
    if (!value) return ''
    // Browsers ignore paths, but keeping the basename avoids confusing UIs.
    const base = value.split(/[\\/]/).pop() ?? ''
    value = base.replace(UNSAFE_FILENAME_CHARS, '-').replace(/\s+/g, ' ').trim()
    value = value.replace(/^\.+/, '').replace(/[.\s]+$/, '')
    if (!value) return ''
    return value.slice(0, MAX_FILENAME_LENGTH)
  }
  return clean(name) || clean(fallback) || DEFAULT_EXPORT_FILENAME
}

/** Whether this environment can turn a Blob into a download (SSR-safe). */
export function canDownloadFiles(): boolean {
  return (
    typeof document !== 'undefined' &&
    typeof document.createElement === 'function' &&
    typeof Blob !== 'undefined' &&
    typeof URL !== 'undefined' &&
    typeof URL.createObjectURL === 'function'
  )
}

/**
 * Trigger a browser download for the exported JSON Canvas text.
 * Returns false (instead of throwing) when the environment cannot download,
 * so callers can surface a friendly toast.
 */
export function downloadJsonCanvas(file: { filename: string; text: string }): boolean {
  if (!canDownloadFiles()) return false
  const filename = sanitizeDownloadFilename(file?.filename)
  const text = typeof file?.text === 'string' ? file.text : ''
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json;charset=utf-8' }))
  try {
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = filename
    anchor.rel = 'noopener'
    anchor.style.display = 'none'
    const body = document.body
    if (body) body.appendChild(anchor)
    anchor.click()
    anchor.remove()
  } finally {
    // Revoke on the next macrotask: revoking synchronously can cancel the
    // download on some Chromium/Safari builds.
    setTimeout(() => {
      try {
        URL.revokeObjectURL(url)
      } catch {
        /* object URL already gone */
      }
    }, 0)
  }
  return true
}