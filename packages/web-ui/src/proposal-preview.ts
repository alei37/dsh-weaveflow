/**
 * Pure "proposal preview" simulation: takes a pending proposal's `ops` and a
 * board snapshot and computes a synthetic `Preview` whose visual carries the
 * best-effort post-apply graph + layout. Added nodes/edges/groups/stickies are
 * listed in `visual.changed` so the existing `buildGhostElements` renders them
 * as dashed ghosts; existing modified/removed nodes/edges are tracked as
 * "affected" so the canvas can highlight them.
 *
 * No React / DOM here: safe to unit-test in node.
 */
import type {
  BoardGraph,
  BoardSnapshot,
  CanvasOp,
  GraphEdge,
  GraphNode,
  GroupLayout,
  LayoutData,
  NodeSummary,
  Preview,
  ProposalSummary,
  StickyNote,
} from '@dsh-weaveflow/core/protocol'
import type { Edge, Node } from '@xyflow/react'
import {
  CARD_DEFAULT_HEIGHT,
  CARD_DEFAULT_WIDTH,
  EDGE_PREFIX,
  GATE_DEFAULT_HEIGHT,
  GHOST_PREFIX,
  GROUP_DEFAULT_HEIGHT,
  GROUP_DEFAULT_WIDTH,
  GROUP_PREFIX,
  NODE_PREFIX,
  STICKY_DEFAULT_HEIGHT,
  STICKY_DEFAULT_WIDTH,
  STICKY_PREFIX,
} from './flow'

export interface ProposalPreviewSummary {
  addedNodes: number
  updatedNodes: number
  removedNodes: number
  addedEdges: number
  updatedEdges: number
  removedEdges: number
  groups: number
  stickies: number
  other: number
}

export interface ProposalPreview {
  proposalId: string
  preview: Preview
  /** Existing nodes touched (updated or removed) — highlight candidates. */
  affectedNodeIds: string[]
  /** Existing edges touched (updated or removed) — highlight candidates. */
  affectedEdgeIds: string[]
  /** Existing groups touched (updated or removed) — highlight candidates. */
  affectedGroupIds: string[]
  /** Added ids (ghost candidates, also mirrored into `preview.visual.changed`). */
  addedNodeIds: string[]
  addedEdgeIds: string[]
  addedGroupIds: string[]
  addedStickyIds: string[]
  removedNodeIds: string[]
  removedEdgeIds: string[]
  summary: ProposalPreviewSummary
}

/* ------------------------------ misc helpers ---------------------------- */

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function addUnique(list: string[], id: string): void {
  if (id && !list.includes(id)) list.push(id)
}

function removeValue(list: string[], id: string): void {
  const index = list.indexOf(id)
  if (index >= 0) list.splice(index, 1)
}

function cloneSummary(node: NodeSummary): NodeSummary {
  return {
    ...node,
    tags: Array.isArray(node.tags) ? [...node.tags] : [],
    outputs: Array.isArray(node.outputs) ? node.outputs.map((output) => ({ ...output })) : [],
    issues: Array.isArray(node.issues) ? node.issues.map((issue) => ({ ...issue })) : [],
  }
}

function summaryFromGraphNode(node: GraphNode): NodeSummary {
  return {
    id: node.id,
    kind: node.kind ?? 'step',
    title: text(node.title) || node.id,
    status: 'pending',
    summary: '',
    tags: [],
    owner_session: null,
    owner_role: null,
    blocker_reason: null,
    next_action: null,
    gate_mode: node.gate_mode,
    source: node.source ?? `nodes/${node.id}.md`,
    source_exists: true,
    internal: false,
    degraded: false,
    issues: [],
    outputs: [],
    cover: null,
    group_id: null,
    frozen: false,
    frozen_by: null,
    notes_count: 0,
    pending_proposals: 0,
    has_directives: false,
    target_board: node.target_board,
    board_link: null,
    review: null,
  }
}

function cloneGraph(snapshot: BoardSnapshot): BoardGraph {
  const graph = snapshot.graph
  const graphNodes: GraphNode[] =
    graph && Array.isArray(graph.nodes)
      ? graph.nodes.map((node) => ({ ...node }))
      : (snapshot.nodes ?? []).map((node) => ({
          id: node.id,
          kind: node.kind,
          title: node.title,
          source: node.source,
          gate_mode: node.gate_mode,
          target_board: node.target_board,
        }))
  const edgeSource = snapshot.edges && snapshot.edges.length > 0 ? snapshot.edges : graph?.edges ?? []
  const graphEdges: GraphEdge[] = edgeSource.map((edge) => ({ ...edge }))
  return {
    schema_version: graph?.schema_version ?? 1,
    board_id: graph?.board_id ?? snapshot.board?.id ?? '',
    paused: graph?.paused ?? snapshot.paused ?? false,
    nodes: graphNodes,
    edges: graphEdges,
    ...(graph?.automation ? { automation: { ...graph.automation, rules: graph.automation.rules ? graph.automation.rules.map((rule) => ({ ...rule, notify: [...(rule.notify ?? [])] })) : undefined } } : {}),
  }
}

function cloneLayout(snapshot: BoardSnapshot): LayoutData {
  const layout = snapshot.layout
  const nodes: Record<string, NonNullable<LayoutData['nodes']>[string]> = {}
  for (const [id, value] of Object.entries(layout?.nodes ?? {})) nodes[id] = { ...value }
  return {
    schema_version: layout?.schema_version ?? 1,
    rev: layout?.rev ?? snapshot.rev ?? 0,
    ...(layout?.viewport ? { viewport: { ...layout.viewport } } : {}),
    groups: (layout?.groups ?? []).map((group) => ({ ...group })),
    nodes,
    notes: (layout?.notes ?? []).map((note) => ({ ...note })),
  }
}

function nextFreeSpot(layout: LayoutData): { x: number; y: number } {
  let maxRight = -Infinity
  let minY = Infinity
  for (const node of Object.values(layout.nodes)) {
    const x = numberOr(node.x, 0)
    const y = numberOr(node.y, 0)
    maxRight = Math.max(maxRight, x + numberOr(node.width, CARD_DEFAULT_WIDTH))
    minY = Math.min(minY, y)
  }
  if (!Number.isFinite(maxRight)) return { x: 80, y: 80 }
  return { x: Math.round(maxRight + 60), y: Number.isFinite(minY) ? Math.round(minY) : 80 }
}

/* ----------------------------- preview builder -------------------------- */

/**
 * Simulate applying `proposal.ops` on top of `snapshot` and return a synthetic
 * Preview + affected/added id lists. Returns null when the proposal has no ops
 * (older proposals) or no ops could be read. Never throws.
 */
export function buildProposalPreview(
  snapshot: BoardSnapshot | null | undefined,
  proposal: (Pick<ProposalSummary, 'id' | 'ops' | 'reason' | 'session_id' | 'board_id' | 'created_at'> & { status?: string }) | null | undefined,
): ProposalPreview | null {
  if (!snapshot || !proposal) return null
  const ops = Array.isArray(proposal.ops) ? proposal.ops : []
  if (ops.length === 0) return null

  const graph = cloneGraph(snapshot)
  const layout = cloneLayout(snapshot)
  const summaries = new Map<string, NodeSummary>()
  for (const node of snapshot.nodes ?? []) {
    if (node && typeof node.id === 'string') summaries.set(node.id, cloneSummary(node))
  }

  const baseNodeIds = new Set(graph.nodes.map((node) => node.id))
  const baseEdgeIds = new Set(graph.edges.map((edge) => edge.id))
  const baseGroupIds = new Set(layout.groups.map((group) => group.id))

  const affectedNodeIds: string[] = []
  const affectedEdgeIds: string[] = []
  const affectedGroupIds: string[] = []
  const addedNodeIds: string[] = []
  const addedEdgeIds: string[] = []
  const addedGroupIds: string[] = []
  const addedStickyIds: string[] = []
  const removedNodeIds: string[] = []
  const removedEdgeIds: string[] = []
  const updatedNodeIds = new Set<string>()
  const updatedEdgeIds = new Set<string>()
  const groupTouched = new Set<string>()
  const stickyTouched = new Set<string>()
  let otherCount = 0

  const touchNode = (id: string) => {
    if (!id || !baseNodeIds.has(id)) return
    addUnique(affectedNodeIds, id)
    updatedNodeIds.add(id)
  }
  const touchEdge = (id: string) => {
    if (!id || !baseEdgeIds.has(id)) return
    addUnique(affectedEdgeIds, id)
    updatedEdgeIds.add(id)
  }
  const ensureSummary = (id: string): NodeSummary => {
    const existing = summaries.get(id)
    if (existing) return existing
    const graphNode = graph.nodes.find((node) => node.id === id)
    const created = graphNode ? summaryFromGraphNode(graphNode) : summaryFromGraphNode({ id, kind: 'step', title: id })
    summaries.set(id, created)
    return created
  }

  const applyNodePatch = (id: string, patch: Record<string, unknown>) => {
    const graphNode = graph.nodes.find((node) => node.id === id)
    if (graphNode) {
      for (const key of ['title', 'kind', 'gate_mode', 'source', 'target_board'] as const) {
        if (patch[key] !== undefined) (graphNode as unknown as Record<string, unknown>)[key] = patch[key]
      }
    }
    const summary = ensureSummary(id)
    const next = cloneSummary(summary)
    if (patch.title !== undefined) next.title = String(patch.title)
    if (patch.status !== undefined) next.status = patch.status as NodeSummary['status']
    if (patch.summary !== undefined) next.summary = String(patch.summary)
    if (patch.tags !== undefined) next.tags = Array.isArray(patch.tags) ? patch.tags.map(String) : []
    if (patch.owner_session !== undefined) next.owner_session = (patch.owner_session as string | null) ?? null
    if (patch.owner_role !== undefined) next.owner_role = (patch.owner_role as string | null) ?? null
    if (patch.blocker_reason !== undefined) next.blocker_reason = (patch.blocker_reason as string | null) ?? null
    if (patch.next_action !== undefined) next.next_action = (patch.next_action as string | null) ?? null
    if (patch.gate_mode !== undefined) next.gate_mode = String(patch.gate_mode)
    if (patch.kind !== undefined) next.kind = patch.kind as NodeSummary['kind']
    if (patch.source !== undefined) next.source = String(patch.source)
    if (patch.target_board !== undefined) next.target_board = String(patch.target_board)
    summaries.set(id, next)
  }

  ops.forEach((rawOp, index) => {
    if (!rawOp || typeof rawOp !== 'object') {
      otherCount += 1
      return
    }
    const op = rawOp as CanvasOp
    try {
      switch (op.op) {
        case 'add_node': {
          const node = op.node ?? {}
          const id = text(node.id) || `proposal-node-${index}`
          if (graph.nodes.some((item) => item.id === id)) {
            if (patchHasFields(node)) {
              applyNodePatch(id, node as Record<string, unknown>)
              touchNode(id)
            }
            break
          }
          const kind = node.kind ?? 'step'
          const layoutHint = op.layout ?? {}
          const groupId = layoutHint.group_id ?? null
          let fallback: { x: number; y: number }
          const group = groupId ? layout.groups.find((item) => item.id === groupId) : undefined
          if (group) {
            const memberCount = Object.values(layout.nodes).filter((item) => item.group_id === groupId).length
            fallback = {
              x: numberOr(group.x, 0) + 24 + memberCount * 24,
              y: numberOr(group.y, 0) + 44 + memberCount * 24,
            }
          } else if (Object.keys(layout.nodes).length > 0) {
            fallback = nextFreeSpot(layout)
          } else {
            fallback = { x: 80 + index * 32, y: 80 + index * 24 }
          }
          const width = numberOr(layoutHint.width, CARD_DEFAULT_WIDTH)
          const height = numberOr(layoutHint.height, kind === 'gate' ? GATE_DEFAULT_HEIGHT : CARD_DEFAULT_HEIGHT)
          layout.nodes[id] = {
            x: Math.round(numberOr(layoutHint.x, fallback.x)),
            y: Math.round(numberOr(layoutHint.y, fallback.y)),
            width,
            height,
            group_id: groupId,
          }
          graph.nodes.push({
            id,
            kind,
            title: text(node.title) || id,
            source: node.source,
            gate_mode: node.gate_mode,
            target_board: node.target_board,
          })
          summaries.set(id, {
            id,
            kind,
            title: text(node.title) || id,
            status: node.status ?? 'pending',
            summary: text(node.summary),
            tags: Array.isArray(node.tags) ? node.tags.map(String) : [],
            owner_session: node.owner_session ?? null,
            owner_role: node.owner_role ?? null,
            blocker_reason: node.blocker_reason ?? null,
            next_action: node.next_action ?? null,
            gate_mode: node.gate_mode,
            source: node.source ?? `nodes/${id}.md`,
            source_exists: true,
            internal: false,
            degraded: false,
            issues: [],
            outputs: [],
            cover: null,
            group_id: groupId,
            frozen: false,
            frozen_by: null,
            notes_count: 0,
            pending_proposals: 0,
            has_directives: false,
            target_board: node.target_board,
            board_link: null,
            review: null,
          })
          addUnique(addedNodeIds, id)
          break
        }
        case 'remove_node': {
          const id = op.node_id
          const cascaded = graph.edges.filter((edge) => edge.from === id || edge.to === id).map((edge) => edge.id)
          if (cascaded.length > 0) {
            graph.edges = graph.edges.filter((edge) => !cascaded.includes(edge.id))
            for (const edgeId of cascaded) {
              if (baseEdgeIds.has(edgeId)) {
                addUnique(affectedEdgeIds, edgeId)
                addUnique(removedEdgeIds, edgeId)
                updatedEdgeIds.delete(edgeId)
              }
              removeValue(addedEdgeIds, edgeId)
            }
          }
          graph.nodes = graph.nodes.filter((node) => node.id !== id)
          summaries.delete(id)
          delete layout.nodes[id]
          if (baseNodeIds.has(id)) {
            addUnique(affectedNodeIds, id)
            addUnique(removedNodeIds, id)
            updatedNodeIds.delete(id)
          }
          removeValue(addedNodeIds, id)
          break
        }
        case 'update_node': {
          applyNodePatch(op.node_id, (op.patch ?? {}) as Record<string, unknown>)
          touchNode(op.node_id)
          break
        }
        case 'update_node_body':
        case 'replace_node_lines': {
          touchNode(op.node_id)
          break
        }
        case 'add_edge': {
          const edge = op.edge ?? { from: '', to: '' }
          const id = text(edge.id) || `proposal-edge-${index}`
          if (!graph.edges.some((item) => item.id === id)) {
            graph.edges.push({
              id,
              from: edge.from,
              to: edge.to,
              ...(edge.label !== undefined ? { label: edge.label } : {}),
              ...(edge.condition !== undefined ? { condition: edge.condition } : {}),
              ...(edge.edge_type !== undefined ? { edge_type: edge.edge_type } : {}),
            })
            if (!baseEdgeIds.has(id)) addUnique(addedEdgeIds, id)
          }
          break
        }
        case 'update_edge': {
          const edge = graph.edges.find((item) => item.id === op.edge_id)
          if (edge && op.patch) {
            for (const key of ['label', 'condition', 'edge_type', 'from', 'to'] as const) {
              if (op.patch[key] !== undefined) (edge as unknown as Record<string, unknown>)[key] = op.patch[key]
            }
          }
          touchEdge(op.edge_id)
          break
        }
        case 'remove_edge': {
          graph.edges = graph.edges.filter((edge) => edge.id !== op.edge_id)
          if (baseEdgeIds.has(op.edge_id)) {
            addUnique(affectedEdgeIds, op.edge_id)
            addUnique(removedEdgeIds, op.edge_id)
            updatedEdgeIds.delete(op.edge_id)
          }
          removeValue(addedEdgeIds, op.edge_id)
          break
        }
        case 'set_node_layout': {
          const current = layout.nodes[op.node_id] ?? {}
          const next = { ...current }
          for (const [key, value] of Object.entries(op.patch ?? {})) {
            if (value !== undefined) (next as Record<string, unknown>)[key] = value
          }
          layout.nodes[op.node_id] = next
          if (op.patch?.frozen !== undefined || op.patch?.frozen_by !== undefined) {
            const summary = summaries.get(op.node_id)
            if (summary) {
              if (op.patch.frozen !== undefined) summary.frozen = Boolean(op.patch.frozen)
              if (op.patch.frozen_by !== undefined) summary.frozen_by = op.patch.frozen_by ?? null
            }
          }
          touchNode(op.node_id)
          break
        }
        case 'set_layout': {
          for (const item of op.nodes ?? []) {
            if (!item || !item.id) continue
            const current = layout.nodes[item.id] ?? {}
            const next = { ...current }
            for (const key of ['x', 'y', 'width', 'height', 'group_id'] as const) {
              if (item[key] !== undefined) (next as Record<string, unknown>)[key] = item[key]
            }
            layout.nodes[item.id] = next
            touchNode(item.id)
          }
          for (const item of op.groups ?? []) {
            if (!item || !item.id) continue
            const group = layout.groups.find((entry) => entry.id === item.id)
            if (group) {
              for (const key of ['x', 'y', 'width', 'height', 'collapsed'] as const) {
                if (item[key] !== undefined) (group as unknown as Record<string, unknown>)[key] = item[key]
              }
            }
            if (baseGroupIds.has(item.id)) addUnique(affectedGroupIds, item.id)
            groupTouched.add(item.id)
          }
          for (const item of op.notes ?? []) {
            if (!item || !item.id) continue
            const note = layout.notes.find((entry) => entry.id === item.id)
            if (note) {
              for (const key of ['x', 'y', 'width', 'height', 'text'] as const) {
                if (item[key] !== undefined) (note as unknown as Record<string, unknown>)[key] = item[key]
              }
            }
            stickyTouched.add(item.id)
          }
          if (op.viewport) layout.viewport = { ...op.viewport }
          if ((op.nodes?.length ?? 0) + (op.groups?.length ?? 0) + (op.notes?.length ?? 0) === 0) otherCount += 1
          break
        }
        case 'add_group': {
          const raw = (op.group ?? {}) as Record<string, unknown>
          const id = text(raw.id) || `proposal-group-${index}`
          if (layout.groups.some((group) => group.id === id)) break
          const { members: rawMembers, ...rest } = raw
          const nextGroup: GroupLayout = {
            ...(rest as Partial<GroupLayout>),
            id,
            label: text(raw.label) || id,
            x: numberOr(raw.x, 0),
            y: numberOr(raw.y, 0),
            width: numberOr(raw.width, GROUP_DEFAULT_WIDTH),
            height: numberOr(raw.height, GROUP_DEFAULT_HEIGHT),
            collapsed: Boolean(raw.collapsed),
            color: typeof raw.color === 'string' ? raw.color : null,
            frozen: Boolean(raw.frozen),
            frozen_by: typeof raw.frozen_by === 'string' ? raw.frozen_by : null,
          }
          layout.groups.push(nextGroup)
          if (Array.isArray(rawMembers)) {
            for (const member of rawMembers) {
              const memberId = text(member)
              if (!memberId) continue
              if (layout.nodes[memberId] || baseNodeIds.has(memberId)) {
                layout.nodes[memberId] = { ...(layout.nodes[memberId] ?? {}), group_id: id }
              }
            }
          }
          addUnique(addedGroupIds, id)
          groupTouched.add(id)
          break
        }
        case 'update_group': {
          const group = layout.groups.find((item) => item.id === op.group_id)
          const patch = (op.patch ?? {}) as Record<string, unknown>
          if (group) {
            for (const [key, value] of Object.entries(patch)) {
              if (key === 'members' || value === undefined) continue
              ;(group as unknown as Record<string, unknown>)[key] = value
            }
            if (Array.isArray(patch.members)) {
              const members = new Set(patch.members.map((member) => text(member)).filter(Boolean))
              for (const [nodeId, nodeLayout] of Object.entries(layout.nodes)) {
                if (nodeLayout.group_id === op.group_id && !members.has(nodeId)) nodeLayout.group_id = null
              }
              for (const memberId of members) {
                if (memberId && (layout.nodes[memberId] || baseNodeIds.has(memberId))) {
                  layout.nodes[memberId] = { ...(layout.nodes[memberId] ?? {}), group_id: op.group_id }
                }
              }
            }
          }
          if (baseGroupIds.has(op.group_id)) addUnique(affectedGroupIds, op.group_id)
          groupTouched.add(op.group_id)
          break
        }
        case 'remove_group': {
          layout.groups = layout.groups.filter((group) => group.id !== op.group_id)
          for (const nodeLayout of Object.values(layout.nodes)) {
            if (nodeLayout.group_id === op.group_id) nodeLayout.group_id = null
          }
          if (baseGroupIds.has(op.group_id)) addUnique(affectedGroupIds, op.group_id)
          removeValue(addedGroupIds, op.group_id)
          groupTouched.add(op.group_id)
          break
        }
        case 'add_sticky': {
          const note = (op.note ?? {}) as Record<string, unknown>
          const id = text(note.id) || `proposal-sticky-${index}`
          if (layout.notes.some((item) => item.id === id)) break
          layout.notes.push({
            ...(note as Partial<StickyNote>),
            id,
            text: typeof note.text === 'string' ? note.text : '',
            x: numberOr(note.x, 0),
            y: numberOr(note.y, 0),
            width: numberOr(note.width, STICKY_DEFAULT_WIDTH),
            height: numberOr(note.height, STICKY_DEFAULT_HEIGHT),
            color: typeof note.color === 'string' ? note.color : null,
          })
          addUnique(addedStickyIds, id)
          stickyTouched.add(id)
          break
        }
        case 'update_sticky': {
          const note = layout.notes.find((item) => item.id === op.note_id)
          const patch = (op.patch ?? {}) as Record<string, unknown>
          if (note) {
            for (const [key, value] of Object.entries(patch)) {
              if (value === undefined) continue
              ;(note as unknown as Record<string, unknown>)[key] = value
            }
          }
          stickyTouched.add(op.note_id)
          break
        }
        case 'remove_sticky': {
          layout.notes = layout.notes.filter((note) => note.id !== op.note_id)
          removeValue(addedStickyIds, op.note_id)
          stickyTouched.add(op.note_id)
          break
        }
        case 'set_frozen': {
          if (op.target_kind === 'group') {
            const group = layout.groups.find((item) => item.id === op.target_id)
            if (group) {
              group.frozen = op.frozen
              group.frozen_by = op.frozen ? op.by ?? group.frozen_by ?? null : null
            }
            if (baseGroupIds.has(op.target_id)) addUnique(affectedGroupIds, op.target_id)
            groupTouched.add(op.target_id)
          } else {
            const summary = summaries.get(op.target_id)
            if (summary) {
              summary.frozen = op.frozen
              summary.frozen_by = op.frozen ? op.by ?? summary.frozen_by ?? null : null
            }
            const nodeLayout = layout.nodes[op.target_id]
            if (nodeLayout) {
              nodeLayout.frozen = op.frozen
              nodeLayout.frozen_by = op.frozen ? op.by ?? nodeLayout.frozen_by ?? null : null
            }
            touchNode(op.target_id)
          }
          break
        }
        case 'attach_artifact': {
          const summary = ensureSummary(op.node_id)
          const output = op.output ?? { path: '' }
          const outputId = text(output.id) || `proposal-output-${index}`
          summary.outputs = [
            ...(summary.outputs ?? []),
            {
              id: outputId,
              path: output.path ?? '',
              ...(output.caption !== undefined ? { caption: output.caption } : {}),
              ...(output.pinned !== undefined ? { pinned: output.pinned } : {}),
              ...(output.version !== undefined ? { version: output.version } : {}),
            },
          ]
          touchNode(op.node_id)
          break
        }
        case 'detach_artifact': {
          const summary = ensureSummary(op.node_id)
          summary.outputs = (summary.outputs ?? []).filter((output) => output.id !== op.output_id)
          if (summary.cover?.id === op.output_id) summary.cover = null
          touchNode(op.node_id)
          break
        }
        case 'pin_artifact': {
          const summary = ensureSummary(op.node_id)
          summary.outputs = (summary.outputs ?? []).map((output) =>
            output.id === op.output_id ? { ...output, pinned: true } : { ...output },
          )
          const pinned = summary.outputs.find((output) => output.id === op.output_id)
          if (pinned) summary.cover = { ...pinned }
          touchNode(op.node_id)
          break
        }
        case 'append_directive': {
          const summary = summaries.get(op.node_id)
          if (summary) summary.has_directives = true
          touchNode(op.node_id)
          break
        }
        case 'gate_decision': {
          const summary = summaries.get(op.node_id)
          if (summary) {
            summary.status = op.decision === 'approve' ? 'done' : 'blocked'
            summary.has_directives = true
            if (op.decision === 'reject') {
              summary.blocker_reason = (typeof op.comment === 'string' && op.comment.trim())
                || '审批被驳回，请按评审意见返工后重新提交'
            }
          }
          touchNode(op.node_id)
          // A rejected gate re-opens its `loop_back` targets (core default), so
          // the ghost preview shows them as ready and affected.
          if (op.decision === 'reject' && op.reopen_loop_back !== false) {
            for (const edge of graph.edges ?? []) {
              if (edge.from !== op.node_id || edge.edge_type !== 'loop_back') continue
              const target = summaries.get(edge.to)
              if (!target) continue
              target.status = 'ready'
              touchNode(edge.to)
            }
          }
          break
        }
        case 'relink_source': {
          const graphNode = graph.nodes.find((node) => node.id === op.node_id)
          if (graphNode) graphNode.source = op.source
          const summary = summaries.get(op.node_id)
          if (summary) summary.source = String(op.source ?? '')
          touchNode(op.node_id)
          break
        }
        case 'set_board_title': {
          otherCount += 1
          break
        }
        case 'set_paused': {
          graph.paused = Boolean(op.paused)
          otherCount += 1
          break
        }
        case 'set_automation': {
          graph.automation = op.automation ?? undefined
          otherCount += 1
          break
        }
        default: {
          otherCount += 1
          break
        }
      }
    } catch {
      otherCount += 1
    }
  })

  const summary: ProposalPreviewSummary = {
    addedNodes: addedNodeIds.length,
    updatedNodes: updatedNodeIds.size,
    removedNodes: removedNodeIds.length,
    addedEdges: addedEdgeIds.length,
    updatedEdges: updatedEdgeIds.size,
    removedEdges: removedEdgeIds.length,
    groups: groupTouched.size,
    stickies: stickyTouched.size,
    other: otherCount,
  }

  const preview: Preview = {
    id: `proposal:${proposal.id}`,
    ticket_id: proposal.id,
    board_id: snapshot.board?.id ?? proposal.board_id ?? '',
    session_id: proposal.session_id ?? '',
    created_at: proposal.created_at ?? '',
    description: proposal.reason ?? '',
    files: [],
    before_rev: snapshot.rev ?? 0,
    status: 'pending',
    visual: {
      graph,
      layout,
      nodes: [...summaries.values()],
      changed: {
        node_ids: [...addedNodeIds],
        edge_ids: [...addedEdgeIds],
        group_ids: [...addedGroupIds],
        sticky_ids: [...addedStickyIds],
      },
    },
  }

  return {
    proposalId: proposal.id,
    preview,
    affectedNodeIds,
    affectedEdgeIds,
    affectedGroupIds,
    addedNodeIds,
    addedEdgeIds,
    addedGroupIds,
    addedStickyIds,
    removedNodeIds,
    removedEdgeIds,
    summary,
  }
}

function patchHasFields(node: Record<string, unknown>): boolean {
  return Object.keys(node).some((key) => key !== 'id' && node[key] !== undefined)
}

/** Whether the preview should render any dashed ghosts (additions only). */
export function proposalPreviewHasGhosts(preview: ProposalPreview | null | undefined): boolean {
  if (!preview) return false
  return (
    preview.addedNodeIds.length + preview.addedEdgeIds.length + preview.addedGroupIds.length + preview.addedStickyIds.length > 0
  )
}

/* ------------------------------ decorators ------------------------------ */

function addClass(className: unknown, cls: string): string | null {
  const current = typeof className === 'string' ? className : ''
  if (current.split(/\s+/).includes(cls)) return null
  return current ? `${current} ${cls}` : cls
}

/**
 * Add proposal highlight classes to existing React Flow nodes/edges. Ghost
 * nodes/edges (`ghost:*`) are never decorated; untouched elements keep their
 * original object identity.
 */
export function decorateProposalElements(
  nodes: Node[],
  edges: Edge[],
  preview: ProposalPreview | null | undefined,
): { nodes: Node[]; edges: Edge[] } {
  if (!preview) return { nodes, edges }
  const affectedNodes = new Set(preview.affectedNodeIds ?? [])
  const affectedEdges = new Set(preview.affectedEdgeIds ?? [])
  const affectedGroups = new Set(preview.affectedGroupIds ?? [])
  const nextNodes = (nodes ?? []).map((node) => {
    const id = String(node.id ?? '')
    if (id.startsWith(GHOST_PREFIX)) return node
    let cls: string | null = null
    if (id.startsWith(NODE_PREFIX)) {
      if (affectedNodes.has(id.slice(NODE_PREFIX.length))) cls = addClass(node.className, 'cc-node-proposal-affected')
    } else if (id.startsWith(GROUP_PREFIX)) {
      if (affectedGroups.has(id.slice(GROUP_PREFIX.length))) cls = addClass(node.className, 'cc-group-proposal-affected')
    }
    if (!cls) return node
    return { ...node, className: cls }
  })
  const nextEdges = (edges ?? []).map((edge) => {
    const id = String(edge.id ?? '')
    if (id.startsWith(GHOST_PREFIX) || !id.startsWith(EDGE_PREFIX)) return edge
    if (!affectedEdges.has(id.slice(EDGE_PREFIX.length))) return edge
    const cls = addClass(edge.className, 'cc-edge-proposal-affected')
    if (!cls) return edge
    return { ...edge, className: cls }
  })
  return { nodes: nextNodes, edges: nextEdges }
}

/* -------------------------------- banner -------------------------------- */

/**
 * Concise banner text for the canvas while a proposal preview is active.
 */
export function proposalPreviewBanner(preview: ProposalPreview | null | undefined): string {
  if (!preview) return ''
  const s = preview.summary
  const parts: string[] = []
  if (s.addedNodes > 0) parts.push(`新增 ${s.addedNodes} 节点`)
  if (s.updatedNodes > 0) parts.push(`修改 ${s.updatedNodes} 节点`)
  if (s.removedNodes > 0) parts.push(`删除 ${s.removedNodes} 节点`)
  if (s.addedEdges > 0) parts.push(`新增 ${s.addedEdges} 连线`)
  if (s.updatedEdges > 0) parts.push(`修改 ${s.updatedEdges} 连线`)
  if (s.removedEdges > 0) parts.push(`删除 ${s.removedEdges} 连线`)
  if (s.groups > 0) parts.push(`分组 ${s.groups} 处`)
  if (s.stickies > 0) parts.push(`便签 ${s.stickies} 处`)
  if (s.other > 0) parts.push(`其他 ${s.other} 项`)
  if (parts.length === 0) return '正在预览提议（紫色虚线为应用后新增）'
  return `正在预览提议：${parts.join(' · ')}（紫色虚线为应用后新增）`
}
