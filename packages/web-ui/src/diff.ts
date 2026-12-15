/** Client-side line diff for preview review (no dependencies). */
export interface DiffLine {
  type: 'same' | 'add' | 'del'
  text: string
  oldLine?: number
  newLine?: number
}

export interface FileDiffStats {
  added: number
  removed: number
}

export function splitLines(text: string | null | undefined): string[] {
  if (text === null || text === undefined) return []
  const normalized = String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  if (normalized === '') return []
  const lines = normalized.split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

/**
 * Compute a line diff (LCS) between two file snapshots. Returns every line in
 * order with its type and old/new line numbers. Large files fall back to a
 * coarse delete-all/add-all diff to keep the UI responsive.
 */
export function diffLines(before: string | null | undefined, after: string | null | undefined): DiffLine[] {
  const a = splitLines(before)
  const b = splitLines(after)
  const n = a.length
  const m = b.length
  if (n === 0 && m === 0) return []
  if (n * m > 4_000_000) {
    const out: DiffLine[] = []
    for (let i = 0; i < n; i++) out.push({ type: 'del', text: a[i]!, oldLine: i + 1 })
    for (let j = 0; j < m; j++) out.push({ type: 'add', text: b[j]!, newLine: j + 1 })
    return out
  }
  // LCS lengths, stored row-major (n+1) x (m+1) in a flat array.
  const width = m + 1
  const dp = new Uint32Array((n + 1) * width)
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      if (a[i] === b[j]) dp[i * width + j] = dp[(i + 1) * width + j + 1]! + 1
      else {
        const down = dp[(i + 1) * width + j]!
        const right = dp[i * width + j + 1]!
        dp[i * width + j] = down >= right ? down : right
      }
    }
  }
  const out: DiffLine[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ type: 'same', text: a[i]!, oldLine: i + 1, newLine: j + 1 })
      i++
      j++
    } else if (dp[(i + 1) * width + j]! >= dp[i * width + j + 1]!) {
      out.push({ type: 'del', text: a[i]!, oldLine: i + 1 })
      i++
    } else {
      out.push({ type: 'add', text: b[j]!, newLine: j + 1 })
      j++
    }
  }
  while (i < n) {
    out.push({ type: 'del', text: a[i]!, oldLine: i + 1 })
    i++
  }
  while (j < m) {
    out.push({ type: 'add', text: b[j]!, newLine: j + 1 })
    j++
  }
  return out
}

export function diffStats(lines: DiffLine[]): FileDiffStats {
  let added = 0
  let removed = 0
  for (const line of lines) {
    if (line.type === 'add') added++
    else if (line.type === 'del') removed++
  }
  return { added, removed }
}

export type FileChangeKind = 'added' | 'deleted' | 'modified' | 'unchanged'

export function classifyFileChange(before: string | null | undefined, after: string | null | undefined): FileChangeKind {
  const had = before !== null && before !== undefined
  const has = after !== null && after !== undefined
  if (!had && has) return 'added'
  if (had && !has) return 'deleted'
  if ((before ?? '') === (after ?? '')) return 'unchanged'
  return 'modified'
}

export interface Hunk {
  /** Inclusive index range in the diff line array. */
  start: number
  end: number
}

/**
 * Collapse long unchanged runs: keep `context` lines around changes and return
 * the visible line indices plus hunk separators for the hidden gaps.
 */
export function visibleDiffRows(
  lines: DiffLine[],
  context = 3,
): Array<{ kind: 'line'; line: DiffLine; index: number } | { kind: 'gap'; hidden: number }> {
  const keep = new Array<boolean>(lines.length).fill(false)
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.type !== 'same') {
      for (let k = Math.max(0, i - context); k <= Math.min(lines.length - 1, i + context); k++) keep[k] = true
    }
  }
  if (lines.length <= 40) keep.fill(true)
  const rows: Array<{ kind: 'line'; line: DiffLine; index: number } | { kind: 'gap'; hidden: number }> = []
  let hidden = 0
  for (let i = 0; i < lines.length; i++) {
    if (keep[i]) {
      if (hidden > 0) {
        rows.push({ kind: 'gap', hidden })
        hidden = 0
      }
      rows.push({ kind: 'line', line: lines[i]!, index: i })
    } else {
      hidden++
    }
  }
  if (hidden > 0) rows.push({ kind: 'gap', hidden })
  return rows
}
