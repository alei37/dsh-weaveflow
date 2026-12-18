/**
 * Local-first optimistic snapshots (Stage 2.1).
 *
 * High-frequency, structurally predictable edits (status / title / collapse /
 * drag landing / nudge / edge relabel) are applied to the local snapshot
 * immediately so the canvas responds within one frame instead of waiting
 * 60–150 ms for the server round-trip. Anything outside this whitelist returns
 * `null` and keeps the normal network path, so the optimistic view can never
 * invent structure the server might reject (new nodes, deletes, proposals …).
 * On failure/conflict the caller restores the snapshot captured before the
 * optimistic apply.
 */
import type { BoardSnapshot, CanvasOp, GraphEdge, NodeLayout, NodeSummary, StickyNote } from '@dsh-weaveflow/core/protocol'

const NODE_PATCH_KEYS = new Set(['title', 'status', 'summary', 'owner_session', 'owner_role', 'next_action', 'blocker_reason'])
const LAYOUT_PATCH_KEYS = new Set(['x', 'y', 'width', 'height'])
const GROUP_PATCH_KEYS = new Set(['x', 'y', 'width', 'height', 'label', 'collapsed'])
const NOTE_PATCH_KEYS = new Set(['x', 'y', 'width', 'height'])
const EDGE_PATCH_KEYS = new Set(['label', 'condition', 'edge_type', 'from', 'to'])

function pick<T extends Record<string, unknown>>(source: T | undefined, allowed: Set<string>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (!source) return out
  for (const [key, value] of Object.entries(source)) if (allowed.has(key) && value !== undefined) out[key] = value
  return out
}

function patchNodes(snapshot: BoardSnapshot, nodeId: string, patch: Record<string, unknown>): BoardSnapshot | null {
  const index = (snapshot.nodes ?? []).findIndex((node) => node.id === nodeId)
  if (index < 0) return null
  const nodes = snapshot.nodes.slice()
  nodes[index] = { ...nodes[index], ...(patch as Partial<NodeSummary>) }
  return { ...snapshot, nodes }
}

function patchLayoutNode(snapshot: BoardSnapshot, nodeId: string, patch: Record<string, unknown>): BoardSnapshot | null {
  const existing = snapshot.layout?.nodes?.[nodeId]
  if (!existing) return null
  const layout = {
    ...snapshot.layout,
    nodes: { ...snapshot.layout.nodes, [nodeId]: { ...existing, ...(patch as Partial<NodeLayout>) } },
  }
  return { ...snapshot, layout }
}

function patchGroup(snapshot: BoardSnapshot, groupId: string, patch: Record<string, unknown>): BoardSnapshot | null {
  const groups = snapshot.layout?.groups ?? []
  const index = groups.findIndex((group) => group.id === groupId)
  if (index < 0) return null
  const next = groups.slice()
  next[index] = { ...next[index], ...patch }
  return { ...snapshot, layout: { ...snapshot.layout, groups: next } }
}

function patchNote(snapshot: BoardSnapshot, noteId: string, patch: Record<string, unknown>): BoardSnapshot | null {
  const notes = snapshot.layout?.notes ?? []
  const index = notes.findIndex((note) => note.id === noteId)
  if (index < 0) return null
  const next = notes.slice()
  next[index] = { ...next[index], ...(patch as Partial<StickyNote>) }
  return { ...snapshot, layout: { ...snapshot.layout, notes: next } }
}

function patchEdge(snapshot: BoardSnapshot, edgeId: string, patch: Record<string, unknown>): BoardSnapshot | null {
  const edges = snapshot.edges ?? []
  const index = edges.findIndex((edge) => edge.id === edgeId)
  if (index < 0) return null
  const nextEdges = edges.slice()
  nextEdges[index] = { ...nextEdges[index], ...(patch as Partial<GraphEdge>) }
  const graphEdges = snapshot.graph?.edges
  const graphIndex = Array.isArray(graphEdges) ? graphEdges.findIndex((edge) => edge.id === edgeId) : -1
  if (graphIndex < 0) return { ...snapshot, edges: nextEdges }
  const nextGraphEdges = graphEdges!.slice()
  nextGraphEdges[graphIndex] = { ...nextGraphEdges[graphIndex], ...(patch as Partial<GraphEdge>) }
  return { ...snapshot, edges: nextEdges, graph: { ...snapshot.graph, edges: nextGraphEdges } }
}

/**
 * Apply the whitelisted ops to a copy of the snapshot.
 * Returns `null` when any op is not safe to show optimistically.
 */
export function applyOptimistic(snapshot: BoardSnapshot | null | undefined, ops: CanvasOp[]): BoardSnapshot | null {
  if (!snapshot || !Array.isArray(ops) || ops.length === 0) return null
  let next: BoardSnapshot = snapshot
  for (const op of ops) {
    if (!op || typeof op !== 'object') return null
    if (op.op === 'update_node') {
      const patch = pick(op.patch as Record<string, unknown>, NODE_PATCH_KEYS)
      if (Object.keys(patch).length === 0) return null
      const applied = patchNodes(next, op.node_id, patch)
      if (!applied) return null
      next = applied
    } else if (op.op === 'set_node_layout') {
      const patch = pick(op.patch as Record<string, unknown>, LAYOUT_PATCH_KEYS)
      if (Object.keys(patch).length === 0) return null
      // group_id moves change parent geometry; let the server author it.
      if (op.patch && 'group_id' in op.patch) return null
      const applied = patchLayoutNode(next, op.node_id, patch)
      if (!applied) return null
      next = applied
    } else if (op.op === 'update_group') {
      const patch = pick(op.patch as Record<string, unknown>, GROUP_PATCH_KEYS)
      if (Object.keys(patch).length === 0) return null
      const applied = patchGroup(next, op.group_id, patch)
      if (!applied) return null
      next = applied
    } else if (op.op === 'update_sticky') {
      const patch = pick(op.patch as Record<string, unknown>, NOTE_PATCH_KEYS)
      if (Object.keys(patch).length === 0) return null
      const applied = patchNote(next, op.note_id, patch)
      if (!applied) return null
      next = applied
    } else if (op.op === 'update_edge') {
      const patch = pick(op.patch as Record<string, unknown>, EDGE_PATCH_KEYS)
      if (Object.keys(patch).length === 0) return null
      const applied = patchEdge(next, op.edge_id, patch)
      if (!applied) return null
      next = applied
    } else {
      return null
    }
  }
  return next
}
