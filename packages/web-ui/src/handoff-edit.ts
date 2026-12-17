/**
 * Pure helpers for the editable "协作交接" (collaboration handoff) card in the
 * node drawer. Keeps the diff logic unit-testable without React or the store.
 */
import type { CanvasOp, NodeStatus } from '@dsh-weaveflow/core/protocol'

/** The `patch` payload of an `update_node` op. */
export type UpdateNodePatch = Extract<CanvasOp, { op: 'update_node' }>['patch']

/** Server-side handoff fields (node summary subset). */
export interface HandoffCurrent {
  status?: NodeStatus
  owner_session?: string | null
  blocker_reason?: string | null
  next_action?: string | null
}

/** Local editable drafts for the handoff fields. */
export interface HandoffDraft {
  status: NodeStatus
  owner_session: string | null
  blocker_reason: string
  next_action: string
}

/** Trim a text field and collapse blank values to null. */
export function normalizeHandoffText(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

/** Normalize an owner session id: blank / null means unassigned (null). */
export function normalizeHandoffOwner(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

/** Build editable drafts from the server-side handoff values. */
export function handoffDraftFromCurrent(current: HandoffCurrent | null | undefined): HandoffDraft {
  return {
    status: current?.status ?? 'pending',
    owner_session: normalizeHandoffOwner(current?.owner_session),
    blocker_reason: normalizeHandoffText(current?.blocker_reason) ?? '',
    next_action: normalizeHandoffText(current?.next_action) ?? '',
  }
}

/**
 * Build an `update_node` patch containing ONLY the handoff keys that actually
 * changed. Text fields are trimmed and blank values become `null`; clearing the
 * owner becomes `owner_session: null`. Returns `null` when nothing changed.
 */
export function buildHandoffPatch(
  current: HandoffCurrent | null | undefined,
  draft: Partial<HandoffDraft> | null | undefined,
): UpdateNodePatch | null {
  const base = current ?? {}
  const next = draft ?? {}
  const patch: UpdateNodePatch = {}

  if (next.status !== undefined && next.status !== base.status) {
    patch.status = next.status
  }

  if ('owner_session' in next) {
    const before = normalizeHandoffOwner(base.owner_session)
    const after = normalizeHandoffOwner(next.owner_session)
    if (before !== after) patch.owner_session = after
  }

  if ('blocker_reason' in next) {
    const before = normalizeHandoffText(base.blocker_reason)
    const after = normalizeHandoffText(next.blocker_reason)
    if (before !== after) patch.blocker_reason = after
  }

  if ('next_action' in next) {
    const before = normalizeHandoffText(base.next_action)
    const after = normalizeHandoffText(next.next_action)
    if (before !== after) patch.next_action = after
  }

  return Object.keys(patch).length > 0 ? patch : null
}

/** Whether the drafts differ from the current server-side handoff values. */
export function hasHandoffChanges(
  current: HandoffCurrent | null | undefined,
  draft: Partial<HandoffDraft> | null | undefined,
): boolean {
  return buildHandoffPatch(current, draft) !== null
}
