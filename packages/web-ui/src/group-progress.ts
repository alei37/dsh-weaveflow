/**
 * Pure helpers for group-head reading affordances: the thin completion bar and
 * the subtle stage ordinal. No React/DOM: safe to unit-test in node.
 */

/** Clamp a percentage into [0, 100]; non-finite values become 0. */
export function clampGroupPercent(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(100, value))
}

/**
 * Completion percentage of a group: doneCount / memberCount clamped to
 * [0, 100]; 0 when the group has no members or counts are invalid.
 */
export function groupProgressPercent(doneCount: number, memberCount: number): number {
  if (!Number.isFinite(memberCount) || memberCount <= 0) return 0
  const done = Number.isFinite(doneCount) ? Math.max(0, doneCount) : 0
  return clampGroupPercent((done / memberCount) * 100)
}

/**
 * Zero-based layout order → two-digit ordinal ("01", "02", …, "100").
 * Invalid / negative input falls back to the first ordinal.
 */
export function groupOrdinal(order: number | null | undefined): string {
  const safe = typeof order === 'number' && Number.isFinite(order) ? Math.max(0, Math.floor(order)) : 0
  return String(safe + 1).padStart(2, '0')
}

/** Accessible label for the group progress bar ("2/5 已完成"). */
export function groupProgressLabel(doneCount: number, memberCount: number): string {
  const total = Number.isFinite(memberCount) ? Math.max(0, Math.floor(memberCount)) : 0
  const rawDone = Number.isFinite(doneCount) ? Math.max(0, Math.floor(doneCount)) : 0
  const done = total > 0 ? Math.min(total, rawDone) : 0
  return `${done}/${total} 已完成`
}
