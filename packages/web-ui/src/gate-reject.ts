/**
 * Pure helpers for the gate-reject UX (Stage 1.1).
 *
 * A rejected gate re-opens its `loop_back` targets (core behavior). The modal
 * uses these helpers to preview which nodes will be re-activated, to build the
 * `gate_decision` op (with an optional `reopen_loop_back: false` opt-out) and
 * to compose the follow-up toast.
 */
import type { BoardSnapshot, CanvasOp, GraphEdge, NodeSummary } from '@dsh-weaveflow/core/protocol'

export interface LoopBackTarget {
  id: string
  title: string
  frozen: boolean
  degraded: boolean
  /** Edge points at a node that is missing from the snapshot. */
  external: boolean
}

export interface GateRejectHintOptions {
  /** Whether the gate will re-open its loop_back targets (default true). */
  reopen?: boolean
}

type GateRejectOp = Extract<CanvasOp, { op: 'gate_decision' }>

function oneLine(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
}

function nodeMap(snapshot: BoardSnapshot): Map<string, NodeSummary> {
  const map = new Map<string, NodeSummary>()
  for (const node of snapshot.nodes ?? []) {
    if (node && node.id) map.set(node.id, node)
  }
  return map
}

function loopBackEdges(snapshot: BoardSnapshot, gateId: string): GraphEdge[] {
  const edges = snapshot.edges ?? snapshot.graph?.edges ?? []
  return edges.filter(
    (edge): edge is GraphEdge =>
      Boolean(edge && edge.from === gateId && edge.edge_type === 'loop_back' && edge.to),
  )
}

/**
 * Non-frozen / frozen `loop_back` targets of a gate, deduped and ordered by the
 * snapshot node order (missing/external targets last, by id).
 */
export function loopBackTargets(
  snapshot: BoardSnapshot | null | undefined,
  gateId: string | null | undefined,
): LoopBackTarget[] {
  if (!snapshot || !gateId) return []
  const nodes = nodeMap(snapshot)
  const order = new Map<string, number>()
  ;(snapshot.nodes ?? []).forEach((node, index) => {
    if (node?.id) order.set(node.id, index)
  })
  const seen = new Set<string>()
  const targets: LoopBackTarget[] = []
  for (const edge of loopBackEdges(snapshot, gateId)) {
    if (seen.has(edge.to)) continue
    seen.add(edge.to)
    const node = nodes.get(edge.to)
    targets.push({
      id: edge.to,
      title: node ? oneLine(node.title) || node.id : edge.to,
      frozen: Boolean(node?.frozen),
      degraded: Boolean(node?.degraded),
      external: !node,
    })
  }
  targets.sort((a, b) => {
    const ai = order.get(a.id)
    const bi = order.get(b.id)
    if (ai === undefined && bi === undefined) return a.id.localeCompare(b.id)
    if (ai === undefined) return 1
    if (bi === undefined) return -1
    return ai - bi
  })
  return targets
}

function targetLabel(target: LoopBackTarget): string {
  const title = target.title && target.title !== target.id ? `「${target.title}」` : ''
  return `${title}（${target.id}）`
}

function targetNotes(target: LoopBackTarget): string[] {
  const notes: string[] = []
  if (target.frozen) notes.push('已冻结，不会自动重激活')
  if (target.external) notes.push('节点缺失，无法重激活')
  else if (target.degraded) notes.push('解析降级，可能无法重激活')
  return notes
}

/**
 * One-line explanation shown in the reject modal. `null` when the gate has no
 * loop_back targets (nothing to re-activate).
 */
export function gateRejectHint(
  targets: readonly LoopBackTarget[] | null | undefined,
  options: GateRejectHintOptions = {},
): string | null {
  const list = targets ?? []
  if (list.length === 0) return null
  const reopen = options.reopen !== false
  const prefix = reopen ? '驳回后将重新激活' : '驳回后不会重新激活'
  if (list.length === 1) {
    const target = list[0]!
    const notes = reopen ? targetNotes(target) : []
    const suffix = notes.length > 0 ? `（${notes.join('；')}）` : ''
    return `${prefix}回退节点${targetLabel(target)}${suffix}`
  }
  const names = list.map((target) => (target.title && target.title !== target.id ? `${target.title}（${target.id}）` : target.id)).join('、')
  let hint = `${prefix} ${list.length} 个回退节点：${names}`
  if (reopen) {
    const frozen = list.filter((target) => target.frozen).length
    const external = list.filter((target) => target.external).length
    const degraded = list.filter((target) => !target.external && target.degraded).length
    if (frozen > 0) hint += `；其中 ${frozen} 个已冻结，不会自动重激活`
    if (external > 0) hint += `；${external} 个节点缺失，无法重激活`
    if (degraded > 0) hint += `；${degraded} 个解析降级，可能无法重激活`
  }
  return hint
}

/**
 * Build the reject op. An empty comment is omitted so core writes its default
 * rejection reason; `reopen_loop_back: false` is sent only when the user
 * unchecked the re-activation option (core defaults to true).
 */
export function buildGateRejectOp(
  nodeId: string,
  comment?: string | null,
  options: GateRejectHintOptions = {},
): GateRejectOp {
  const trimmed = oneLine(comment)
  const op: GateRejectOp = {
    op: 'gate_decision',
    node_id: nodeId,
    decision: 'reject',
    ...(trimmed ? { comment: trimmed } : {}),
  }
  if (options.reopen === false) op.reopen_loop_back = false
  return op
}

/**
 * Success toast for a rejected gate. Mentions the re-opened target count when
 * the patch effects report it.
 */
export function gateRejectToast(
  targetCount: number,
  reopenedCount = 0,
  options: GateRejectHintOptions = {},
): string {
  const targets = Number.isFinite(targetCount) ? Math.max(0, Math.trunc(targetCount)) : 0
  const reopened = Number.isFinite(reopenedCount) ? Math.max(0, Math.trunc(reopenedCount)) : 0
  if (options.reopen === false || targets === 0) return '审批门已驳回'
  if (reopened > 0) return `审批门已驳回，${reopened} 个回退节点已重新就绪`
  return '审批门已驳回，回退节点已重新就绪'
}