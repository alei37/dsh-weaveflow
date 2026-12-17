/**
 * Shared quick-status operations for cards and list rows. Pure helpers so the
 * card, the list view and the tests all produce the exact same patch/toast.
 */
import { statusLabel, type CanvasOp, type NodeStatus } from '@dsh-weaveflow/core/protocol'

/** Patch op for switching a node's status (no-op guard lives at the call site). */
export function quickStatusPatch(nodeId: string, status: NodeStatus): CanvasOp[] {
  return [{ op: 'update_node', node_id: nodeId, patch: { status } }]
}

/** Success toast shown after a quick status change. */
export function quickStatusToast(status: NodeStatus): string {
  return `状态已切换为「${statusLabel(status)}」`
}

/** Frozen nodes cannot be switched from the quick-status controls. */
export function canQuickSetStatus(node: { frozen?: boolean } | null | undefined): boolean {
  return Boolean(node) && !node?.frozen
}

/** Gate quick decisions are offered only while the gate waits for review. */
export function isGateQuickActionable(
  node: { kind?: string; status?: NodeStatus; frozen?: boolean } | null | undefined,
): boolean {
  return Boolean(node) && node?.kind === 'gate' && node?.status === 'waiting_review' && !node?.frozen
}
