/**
 * Pure translation between the host's board snapshot / preview and React Flow
 * nodes + edges. No React, no DOM: safe to unit-test in node.
 */
import type { Edge, Node } from '@xyflow/react'
import type {
  BoardSnapshot,
  GroupLayout,
  GraphEdge,
  GraphNode,
  NodeKind,
  NodeLayout,
  NodeStatus,
  NodeSummary,
  OutputArtifact,
  Preview,
  StickyNote,
} from '@dsh-weaveflow/core/protocol'
import type { Lens } from './store'
import { ownerColor, ownerLabel } from './util'
import { planEdgeRoute, type PortSide, type RoutingRect } from './routing'
import { isNodeActiveRunning, nodeReason, type DependencyChain, type NodeReason } from './collab'

export const NODE_PREFIX = 'n:'
export const GROUP_PREFIX = 'g:'
export const STICKY_PREFIX = 's:'
export const EDGE_PREFIX = 'e:'
export const GHOST_PREFIX = 'ghost:'

export const CARD_DEFAULT_WIDTH = 280
export const CARD_DEFAULT_HEIGHT = 138
export const GATE_DEFAULT_HEIGHT = 150
export const ARTIFACT_DEFAULT_HEIGHT = 220
export const GROUP_DEFAULT_WIDTH = 520
export const GROUP_DEFAULT_HEIGHT = 340
export const STICKY_DEFAULT_WIDTH = 220
export const STICKY_DEFAULT_HEIGHT = 124

export function cardRfId(nodeId: string): string {
  return `${NODE_PREFIX}${nodeId}`
}
export function groupRfId(groupId: string): string {
  return `${GROUP_PREFIX}${groupId}`
}
export function stickyRfId(noteId: string): string {
  return `${STICKY_PREFIX}${noteId}`
}
export function edgeRfId(edgeId: string): string {
  return `${EDGE_PREFIX}${edgeId}`
}

export interface UnwrappedId {
  type: 'node' | 'group' | 'sticky' | 'edge' | 'ghost'
  id: string
}

export function unwrapId(rfId: string): UnwrappedId | null {
  if (rfId.startsWith('ghost:')) return { type: 'ghost', id: rfId.slice('ghost:'.length) }
  if (rfId.startsWith(NODE_PREFIX)) return { type: 'node', id: rfId.slice(NODE_PREFIX.length) }
  if (rfId.startsWith(GROUP_PREFIX)) return { type: 'group', id: rfId.slice(GROUP_PREFIX.length) }
  if (rfId.startsWith(STICKY_PREFIX)) return { type: 'sticky', id: rfId.slice(STICKY_PREFIX.length) }
  if (rfId.startsWith(EDGE_PREFIX)) return { type: 'edge', id: rfId.slice(EDGE_PREFIX.length) }
  return null
}

export interface FlowActions {
  renameNode(nodeId: string, title: string): void
  renameGroup(groupId: string, label: string): void
  editSticky(noteId: string, text: string): void
  toggleGroup(groupId: string): void
  switchBoard(boardId: string): void
  resizeNode(nodeId: string, rect: { x: number; y: number; width: number; height: number }): void
  resizeGroup(groupId: string, rect: { x: number; y: number; width: number; height: number }): void
  resizeSticky(noteId: string, rect: { x: number; y: number; width: number; height: number }): void
  updateEdgeLabel(edgeId: string, label: string): void
  setEdgeType(edgeId: string, type: 'normal' | 'conditional' | 'loop_back'): void
  deleteEdge(edgeId: string): void
  openSvgEditor?(nodeId: string, outputId: string, path: string): void
  /** Inline status switch from the card status pill popover. */
  quickSetStatus(nodeId: string, status: NodeStatus): void
  /** Gate quick actions from card corner or status popover. */
  quickGateDecision(nodeId: string, decision: 'approve' | 'reject'): void
  beginInteraction(): void
  endInteraction(): void
}

export interface CardNodeData extends Record<string, unknown> {
  kind: 'card'
  nodeId: string
  node: NodeSummary
  width: number
  height: number
  showThumbs: boolean
  lens: Lens
  color: string | null
  ownerColor: string
  ownerLabel: string
  workspaceKey: string
  /** True for status running or nodes owned by a running session. */
  running: boolean
  /** Count of board alerts attached to this node (not dismissed). */
  alertCount: number
  /** One-line blocker / review reason shown at the bottom for blocked/failed/waiting_review. */
  reason: NodeReason | null
  /** Unread external/AI change marker (Stage B1), hidden at far-zoom LOD. */
  unread: boolean
  /** Tooltip text for the unread marker, e.g. `AI · 2 分钟前 · 状态改为 进行中`. */
  unreadTitle?: string
  actions: FlowActions
}

export interface GroupNodeData extends Record<string, unknown> {
  kind: 'group'
  groupId: string
  label: string
  width: number
  height: number
  collapsed: boolean
  frozen: boolean
  color: string | null
  memberCount: number
  /** Members that reached status `done` (for lane progress labels). */
  doneCount: number
  /** Deterministic 0-based lane order (groups sorted by x, then id). */
  laneIndex: number
  /** 0-based stage order in `layout.groups` (drives the subtle `01` ordinal). */
  order: number
  lens: Lens
  actions: FlowActions
}

export interface StickyNodeData extends Record<string, unknown> {
  kind: 'sticky'
  noteId: string
  text: string
  color: string | null
  actions: FlowActions
}

export interface GhostNodeData extends Record<string, unknown> {
  kind: 'ghost'
  variant: 'node' | 'group' | 'sticky'
  title: string
  change: 'add' | 'update'
  width: number
  height: number
  text?: string
}

export interface EdgeNodeData extends Record<string, unknown> {
  kind: 'edge'
  edgeId: string
  label: string
  condition: string
  edgeType: 'normal' | 'conditional' | 'loop_back'
  broken: boolean
  ghost: boolean
  from: string
  to: string
  /** Detour side for a planned loop_back route (absent on other edges). */
  loopSide?: 'top' | 'bottom' | null
  /** Absolute flow Y of the loop-back lane (absent on non-loop edges). */
  loopLaneY?: number | null
  /** Incoming edge to an actively running node (animated flow dash in UI). */
  running?: boolean
  /** Both endpoints are done: render a calm, low-contrast completed edge. */
  done?: boolean
  /** Dependency-chain focus state when one node is selected. */
  depState?: 'hot' | 'dim' | null
  actions?: FlowActions
}

export interface BuildFlowOptions {
  showThumbs: boolean
  lens: Lens
  actions: FlowActions
  selectedNodeIds?: Set<string>
  selectedEdgeIds?: Set<string>
  /** Sessions currently running (for active-node breathing visuals). */
  runningSessionIds?: ReadonlySet<string>
  /** Node ids to flash briefly (SSE updates / quick locate). */
  pulseNodeIds?: ReadonlySet<string>
  /** Active status/alert filter result; non-matching cards/edges get dimmed. */
  filter?: { active: boolean; nodeIds: ReadonlySet<string>; edgeIds: ReadonlySet<string> } | null
  /** Upstream/downstream closure of the single selected node (focus mode). */
  dependency?: DependencyChain | null
  /** Nodes with unread external/AI changes since the last look (Stage B1). */
  unreadNodeIds?: ReadonlySet<string>
  /** Tooltip text per unread node id (see `formatRecentChange`). */
  unreadLabels?: Readonly<Record<string, string>>
}

export interface FlowElements {
  nodes: Node[]
  edges: Edge[]
  /** Edges whose endpoints are missing from the graph (not renderable). */
  dangling: GraphEdge[]
  nodeIds: Set<string>
  edgeIds: Set<string>
}

function fallbackSummary(g: GraphNode, layoutNode: NodeLayout | undefined, snapshot: BoardSnapshot): NodeSummary {
  const outputs = Array.isArray((g as { outputs?: OutputArtifact[] }).outputs) ? (g as { outputs?: OutputArtifact[] }).outputs! : []
  return {
    id: g.id,
    kind: (g.kind ?? 'step') as NodeKind,
    title: g.title || g.id,
    status: 'pending',
    summary: '',
    tags: [],
    owner_session: null,
    owner_role: null,
    gate_mode: g.gate_mode,
    source: g.source ?? '',
    source_exists: true,
    internal: false,
    degraded: false,
    issues: [],
    outputs,
    cover: outputs.find((o) => o.pinned) ?? outputs[0] ?? null,
    group_id: layoutNode?.group_id ?? null,
    frozen: Boolean(layoutNode?.frozen),
    frozen_by: layoutNode?.frozen_by ?? null,
    notes_count: 0,
    pending_proposals: 0,
    has_directives: false,
    target_board: g.target_board,
    board_link: g.target_board ? snapshot.board_links?.[g.target_board] ?? null : null,
    review: null,
  }
}

function graphNodesOf(snapshot: BoardSnapshot): GraphNode[] {
  if (snapshot.graph && Array.isArray(snapshot.graph.nodes)) return snapshot.graph.nodes
  return (snapshot.nodes ?? []).map((n) => ({
    id: n.id,
    kind: n.kind,
    title: n.title,
    source: n.source,
    gate_mode: n.gate_mode,
    target_board: n.target_board,
  }))
}

function graphEdgesOf(snapshot: BoardSnapshot): GraphEdge[] {
  if (snapshot.edges && snapshot.edges.length > 0) return snapshot.edges
  if (snapshot.graph && Array.isArray(snapshot.graph.edges)) return snapshot.graph.edges
  return []
}

export function defaultCardHeight(kind: NodeKind, node: NodeSummary | undefined, showThumbs: boolean): number {
  if (kind === 'gate') return GATE_DEFAULT_HEIGHT
  if (kind === 'artifact') return showThumbs && node?.cover ? ARTIFACT_DEFAULT_HEIGHT : CARD_DEFAULT_HEIGHT
  return CARD_DEFAULT_HEIGHT
}

/** Convert a snapshot into React Flow nodes + edges. */
export function buildFlowElements(snapshot: BoardSnapshot, options: BuildFlowOptions): FlowElements {
  const { showThumbs, lens, actions } = options
  const selectedNodeIds = options.selectedNodeIds ?? new Set<string>()
  const selectedEdgeIds = options.selectedEdgeIds ?? new Set<string>()
  const graphNodes = graphNodesOf(snapshot)
  const graphEdges = graphEdgesOf(snapshot)
  const summaryMap = new Map<string, NodeSummary>()
  for (const n of snapshot.nodes ?? []) summaryMap.set(n.id, n)
  const layoutNodes = snapshot.layout?.nodes ?? {}
  const groups: GroupLayout[] = Array.isArray(snapshot.layout?.groups) ? snapshot.layout.groups : []
  const groupMap = new Map<string, GroupLayout>()
  for (const g of groups) groupMap.set(g.id, g)
  const nodeIds = new Set<string>(graphNodes.map((n) => n.id))

  // Deterministic lane order: groups sorted by x, then id. Never written back.
  const laneIndexById = new Map<string, number>()
  ;[...groups]
    .sort((a, b) => (a.x ?? 0) - (b.x ?? 0) || String(a.id).localeCompare(String(b.id)))
    .forEach((group, index) => laneIndexById.set(group.id, index))

  // Resolve the group membership of every graph node (layout wins over summary).
  const memberCount = new Map<string, number>()
  const doneCount = new Map<string, number>()
  const groupOf = new Map<string, string>()
  for (const g of graphNodes) {
    const ln = layoutNodes[g.id]
    const s = summaryMap.get(g.id)
    const gid = ln?.group_id ?? s?.group_id ?? null
    if (gid && groupMap.has(gid)) {
      groupOf.set(g.id, gid)
      memberCount.set(gid, (memberCount.get(gid) ?? 0) + 1)
      if (s?.status === 'done') doneCount.set(gid, (doneCount.get(gid) ?? 0) + 1)
    }
  }

  const alertCountByNode = new Map<string, number>()
  for (const alert of snapshot.alerts ?? []) {
    if (alert && alert.node_id) alertCountByNode.set(alert.node_id, (alertCountByNode.get(alert.node_id) ?? 0) + 1)
  }
  const pulseIds = options.pulseNodeIds
  const runningSessionIds = options.runningSessionIds
  const filter = options.filter ?? null
  const dependency = options.dependency ?? null
  const unreadNodeIds = options.unreadNodeIds
  const unreadLabels = options.unreadLabels

  const nodes: Node[] = []

  // 1. Groups first: React Flow requires parents before children.
  for (const [order, group] of groups.entries()) {
    const width = Number.isFinite(group.width) && group.width > 0 ? group.width : GROUP_DEFAULT_WIDTH
    const height = Number.isFinite(group.height) && group.height > 0 ? group.height : GROUP_DEFAULT_HEIGHT
    const data: GroupNodeData = {
      kind: 'group',
      groupId: group.id,
      label: group.label || '未命名分组',
      width,
      height,
      collapsed: Boolean(group.collapsed),
      frozen: Boolean(group.frozen),
      color: group.color ?? null,
      memberCount: memberCount.get(group.id) ?? 0,
      doneCount: doneCount.get(group.id) ?? 0,
      laneIndex: laneIndexById.get(group.id) ?? 0,
      order,
      lens,
      actions,
    }
    nodes.push({
      id: groupRfId(group.id),
      type: 'group',
      position: { x: group.x ?? 0, y: group.y ?? 0 },
      width,
      height,
      style: { width, height },
      data,
      draggable: true,
      selectable: true,
      connectable: false,
      deletable: false,
      selected: selectedNodeIds.has(groupRfId(group.id)),
      zIndex: -1,
      className: `cc-rf-group-node cc-lane-${(laneIndexById.get(group.id) ?? 0) % 10}`,
    })
  }

  // 2. Cards.
  const rectByNodeId = new Map<string, RoutingRect>()
  for (const g of graphNodes) {
    const s = summaryMap.get(g.id) ?? fallbackSummary(g, layoutNodes[g.id], snapshot)
    const ln = layoutNodes[g.id]
    const kind: NodeKind = g.kind ?? s.kind ?? 'step'
    const width = Number.isFinite(ln?.width) && (ln?.width ?? 0) > 0 ? ln!.width! : CARD_DEFAULT_WIDTH
    const height = Number.isFinite(ln?.height) && (ln?.height ?? 0) > 0 ? ln!.height! : defaultCardHeight(kind, s, showThumbs)
    const gid = groupOf.get(g.id)
    const group = gid ? groupMap.get(gid) : undefined
    const collapsed = Boolean(group?.collapsed)
    const absX = ln?.x ?? 0
    const absY = ln?.y ?? 0
    rectByNodeId.set(g.id, { x: absX, y: absY, width, height })
    const running = isNodeActiveRunning(s, runningSessionIds)
    const reason = nodeReason(s as NodeSummary & { blocker_reason?: string | null; next_action?: string | null })
    const unread = Boolean(unreadNodeIds?.has(g.id))
    const data: CardNodeData = {
      kind: 'card',
      nodeId: g.id,
      node: s,
      width,
      height,
      showThumbs,
      lens,
      color: ln?.color ?? null,
      ownerColor: ownerColor(s.owner_session, s.owner_role),
      ownerLabel: ownerLabel(s.owner_session, s.owner_role),
      workspaceKey: snapshot.workspaceKey ?? '',
      running,
      alertCount: alertCountByNode.get(g.id) ?? 0,
      reason,
      unread,
      unreadTitle: unread ? unreadLabels?.[g.id] : undefined,
      actions,
    }
    const rfId = cardRfId(g.id)
    const cardClasses = ['cc-rf-card-node', `cc-node-kind-${s.kind || 'step'}`]
    if (pulseIds?.has(g.id)) cardClasses.push('cc-node-pulse')
    if (unread) cardClasses.push('cc-node-unread')
    if (filter?.active && !filter.nodeIds.has(g.id)) cardClasses.push('cc-node-dimmed')
    if (running) cardClasses.push('cc-node-running')
    if (dependency) {
      if (g.id === dependency.focusId) cardClasses.push('cc-node-focus', 'cc-node-dep-related')
      else if (dependency.nodeIds.has(g.id)) {
        cardClasses.push('cc-node-dep-related')
        if (dependency.upstream.has(g.id)) cardClasses.push('cc-node-up')
        if (dependency.downstream.has(g.id)) cardClasses.push('cc-node-down')
      } else cardClasses.push('cc-node-dep-dim')
    }
    const base: Node = {
      id: rfId,
      type: 'card',
      position: group ? { x: absX - (group.x ?? 0), y: absY - (group.y ?? 0) } : { x: absX, y: absY },
      width,
      height,
      style: { width, height },
      data,
      draggable: true,
      selectable: true,
      connectable: true,
      deletable: false,
      selected: selectedNodeIds.has(rfId),
      hidden: collapsed,
      zIndex: group ? 1 : 0,
      className: cardClasses.join(' '),
    }
    if (group) {
      base.parentId = groupRfId(group.id)
      base.expandParent = false
    }
    nodes.push(base)
  }

  // 3. Sticky notes.
  const notes: StickyNote[] = Array.isArray(snapshot.layout?.notes) ? snapshot.layout.notes : []
  for (const note of notes) {
    const width = Number.isFinite(note.width) && note.width > 0 ? note.width : STICKY_DEFAULT_WIDTH
    const height = Number.isFinite(note.height) && note.height > 0 ? note.height : STICKY_DEFAULT_HEIGHT
    const data: StickyNodeData = {
      kind: 'sticky',
      noteId: note.id,
      text: note.text ?? '',
      color: note.color ?? null,
      actions,
    }
    const rfId = stickyRfId(note.id)
    const stickyClasses = ['cc-rf-sticky-node']
    if (pulseIds?.has(note.id)) stickyClasses.push('cc-node-pulse')
    if (filter?.active) stickyClasses.push('cc-node-dimmed')
    nodes.push({
      id: rfId,
      type: 'sticky',
      position: { x: note.x ?? 0, y: note.y ?? 0 },
      width,
      height,
      style: { width, height },
      data,
      draggable: true,
      selectable: true,
      connectable: false,
      deletable: false,
      selected: selectedNodeIds.has(rfId),
      zIndex: 2,
      className: stickyClasses.join(' '),
    })
  }

  // 4. Edges.
  const edges: Edge[] = []
  const dangling: GraphEdge[] = []
  const edgeIds = new Set<string>()
  const allRects = Array.from(rectByNodeId.values())
  let loopCounter = 0
  for (const e of graphEdges) {
    if (!nodeIds.has(e.from) || !nodeIds.has(e.to)) {
      dangling.push(e)
      continue
    }
    const fromSummary = summaryMap.get(e.from)
    const toSummary = summaryMap.get(e.to)
    const broken = Boolean(
      (fromSummary && (!fromSummary.source_exists || fromSummary.degraded)) ||
        (toSummary && (!toSummary.source_exists || toSummary.degraded)),
    )
    const edgeType = e.edge_type === 'conditional' || e.edge_type === 'loop_back' ? e.edge_type : 'normal'
    const rfId = edgeRfId(e.id)
    edgeIds.add(rfId)
    const isLoop = edgeType === 'loop_back'
    const loopIndex = isLoop ? loopCounter : 0
    if (isLoop) loopCounter += 1
    const fromRect = rectByNodeId.get(e.from)
    const toRect = rectByNodeId.get(e.to)
    let sourceHandle: PortSide = 'right'
    let targetHandle: PortSide = 'left'
    let loopSide: 'top' | 'bottom' | null = null
    let loopLaneY: number | null = null
    if (fromRect && toRect) {
      const plan = planEdgeRoute(fromRect, toRect, edgeType, allRects, loopIndex)
      sourceHandle = plan.sourceHandle
      targetHandle = plan.targetHandle
      loopSide = plan.loopSide
      loopLaneY = plan.loopLaneY
    }
    const edgeRunning = Boolean(toSummary && isNodeActiveRunning(toSummary, runningSessionIds))
    const edgeDone = fromSummary?.status === 'done' && toSummary?.status === 'done'
    const depState: 'hot' | 'dim' | null = dependency
      ? dependency.edgeIds.has(e.id)
        ? 'hot'
        : 'dim'
      : null
    const data: EdgeNodeData = {
      kind: 'edge',
      edgeId: e.id,
      label: e.label ?? '',
      condition: e.condition ?? '',
      edgeType,
      broken,
      ghost: false,
      from: e.from,
      to: e.to,
      actions,
      ...(loopSide !== null ? { loopSide } : {}),
      ...(loopLaneY !== null ? { loopLaneY } : {}),
      ...(edgeRunning ? { running: true } : {}),
      ...(edgeDone ? { done: true } : {}),
      ...(depState ? { depState } : {}),
    }
    const edgeClasses: string[] = []
    if (broken) edgeClasses.push('cc-edge-broken')
    if (edgeRunning) edgeClasses.push('cc-edge-running')
    if (edgeDone) edgeClasses.push('cc-edge-done')
    if (depState === 'hot') edgeClasses.push('cc-edge-dep-hot')
    if (depState === 'dim') edgeClasses.push('cc-edge-dep-dim')
    if (filter?.active && !filter.edgeIds.has(e.id)) edgeClasses.push('cc-edge-dimmed')
    edges.push({
      id: rfId,
      type: 'canvas',
      source: cardRfId(e.from),
      target: cardRfId(e.to),
      sourceHandle,
      targetHandle,
      data,
      selectable: true,
      focusable: true,
      deletable: false,
      selected: selectedEdgeIds.has(rfId),
      zIndex: 0,
      className: edgeClasses.length > 0 ? edgeClasses.join(' ') : undefined,
    })
  }

  return { nodes, edges, dangling, nodeIds, edgeIds }
}

/* ---------------------------------------------------------------------- */
/* Ghost preview elements                                                  */
/* ---------------------------------------------------------------------- */

export interface GhostElements {
  nodes: Node[]
  edges: Edge[]
  hasVisual: boolean
}

/** Build dashed ghost nodes/edges from a pending preview's `visual`. */
export function buildGhostElements(snapshot: BoardSnapshot, preview: Preview | null | undefined): GhostElements {
  const empty: GhostElements = { nodes: [], edges: [], hasVisual: false }
  const visual = preview?.visual
  if (!preview || !visual) return empty
  const ghostGraph = visual.graph
  const visualLayout = visual.layout
  if (!ghostGraph && !visualLayout) return empty
  const visualNodes = visual.nodes ?? []
  const summaryMap = new Map(visualNodes.map((n) => [n.id, n]))
  const changed = visual.changed ?? {}
  const changedNodeIds = new Set(changed.node_ids ?? [])
  const changedEdgeIds = new Set(changed.edge_ids ?? [])
  const changedGroupIds = new Set(changed.group_ids ?? [])
  const changedStickyIds = new Set(changed.sticky_ids ?? [])
  const hasFilter = changedNodeIds.size + changedEdgeIds.size + changedGroupIds.size + changedStickyIds.size > 0
  const realNodeIds = new Set((snapshot.nodes ?? []).map((n) => n.id))
  const realEdgeIds = new Set((snapshot.edges ?? []).map((e) => e.id))
  const realGroupIds = new Set((snapshot.layout?.groups ?? []).map((g) => g.id))
  const realStickyIds = new Set((snapshot.layout?.notes ?? []).map((n) => n.id))

  const ghostGraphNodes = ghostGraph?.nodes ?? []
  const ghostNodeById = new Map(ghostGraphNodes.map((n) => [n.id, n]))
  const ghostNodeRfIds = new Map<string, string>()
  const nodes: Node[] = []

  // Ghost groups (only changed ones).
  const groups = visualLayout?.groups ?? []
  for (const group of groups) {
    if (hasFilter && !changedGroupIds.has(group.id)) continue
    if (!hasFilter && !changedGroupIds.has(group.id) && ghostGraphNodes.length > 0) continue
    const rfId = `ghost:${GROUP_PREFIX}${group.id}`
    const change: 'add' | 'update' = realGroupIds.has(group.id) ? 'update' : 'add'
    const width = group.width || GROUP_DEFAULT_WIDTH
    const height = group.height || GROUP_DEFAULT_HEIGHT
    const data: GhostNodeData = {
      kind: 'ghost',
      variant: 'group',
      title: group.label || group.id,
      change,
      width,
      height,
    }
    nodes.push({
      id: rfId,
      type: 'ghost',
      position: { x: group.x ?? 0, y: group.y ?? 0 },
      width,
      height,
      style: { width, height },
      data,
      draggable: false,
      selectable: false,
      connectable: false,
      focusable: false,
      zIndex: 997,
      className: 'cc-rf-ghost-node',
    })
  }

  // Ghost cards.
  ghostGraphNodes.forEach((gn, index) => {
    if (hasFilter && !changedNodeIds.has(gn.id)) return
    const ln = visualLayout?.nodes?.[gn.id] ?? snapshot.layout?.nodes?.[gn.id]
    const summary = summaryMap.get(gn.id) ?? (snapshot.nodes ?? []).find((n) => n.id === gn.id)
    const kind: NodeKind = gn.kind ?? summary?.kind ?? 'step'
    const width = ln?.width ?? (kind === 'gate' ? CARD_DEFAULT_WIDTH : CARD_DEFAULT_WIDTH)
    const height = ln?.height ?? defaultCardHeight(kind, summary, false)
    const change: 'add' | 'update' = realNodeIds.has(gn.id) ? 'update' : 'add'
    const title = summary?.title || gn.title || gn.id
    const rfId = `ghost:${NODE_PREFIX}${gn.id}`
    ghostNodeRfIds.set(gn.id, rfId)
    const data: GhostNodeData = {
      kind: 'ghost',
      variant: 'node',
      title,
      change,
      width,
      height,
      text: summary?.summary ?? '',
    }
    nodes.push({
      id: rfId,
      type: 'ghost',
      position: { x: ln?.x ?? 80 + index * 32, y: ln?.y ?? 80 + index * 24 },
      width,
      height,
      style: { width, height },
      data,
      draggable: false,
      selectable: false,
      connectable: false,
      focusable: false,
      zIndex: 1000,
      className: 'cc-rf-ghost-node',
    })
  })

  // Ghost stickies.
  const stickies = visualLayout?.notes ?? []
  for (const note of stickies) {
    if (!changedStickyIds.has(note.id)) continue
    const rfId = `ghost:${STICKY_PREFIX}${note.id}`
    const change: 'add' | 'update' = realStickyIds.has(note.id) ? 'update' : 'add'
    const width = note.width || STICKY_DEFAULT_WIDTH
    const height = note.height || STICKY_DEFAULT_HEIGHT
    const data: GhostNodeData = {
      kind: 'ghost',
      variant: 'sticky',
      title: '便签',
      change,
      width,
      height,
      text: note.text ?? '',
    }
    nodes.push({
      id: rfId,
      type: 'ghost',
      position: { x: note.x ?? 0, y: note.y ?? 0 },
      width,
      height,
      style: { width, height },
      data,
      draggable: false,
      selectable: false,
      connectable: false,
      focusable: false,
      zIndex: 998,
      className: 'cc-rf-ghost-node',
    })
  }

  // Ghost edges.
  const ghostEdges = ghostGraph?.edges ?? []
  const realGraphNodeIds = new Set(graphNodesOf(snapshot).map((n) => n.id))
  const edges: Edge[] = []
  for (const e of ghostEdges) {
    if (hasFilter && !changedEdgeIds.has(e.id)) continue
    if (!ghostNodeById.has(e.from) && !realGraphNodeIds.has(e.from)) continue
    if (!ghostNodeById.has(e.to) && !realGraphNodeIds.has(e.to)) continue
    // A ghost edge to an unmodified real node is noise unless it is new/changed.
    const source = ghostNodeRfIds.get(e.from) ?? cardRfId(e.from)
    const target = ghostNodeRfIds.get(e.to) ?? cardRfId(e.to)
    // Ghost cards expose target `in` / source `out` handles, while real
    // CardNodes expose the four side ports (top/right/bottom/left). An edge
    // endpoint must use the handle id of whichever node it actually attaches to.
    const sourceHandle = ghostNodeRfIds.has(e.from) ? 'out' : 'right'
    const targetHandle = ghostNodeRfIds.has(e.to) ? 'in' : 'left'
    const edgeType = e.edge_type === 'conditional' || e.edge_type === 'loop_back' ? e.edge_type : 'normal'
    const data: EdgeNodeData = {
      kind: 'edge',
      edgeId: e.id,
      label: e.label ?? '',
      condition: e.condition ?? '',
      edgeType,
      broken: false,
      ghost: true,
      from: e.from,
      to: e.to,
    }
    edges.push({
      id: `ghost:${EDGE_PREFIX}${e.id}`,
      type: 'canvas',
      source,
      target,
      sourceHandle,
      targetHandle,
      data,
      selectable: false,
      focusable: false,
      deletable: false,
      zIndex: 999,
      className: 'cc-edge-ghost',
      animated: false,
      hidden: !realEdgeIds.has(e.id) ? false : false,
    })
  }

  return { nodes, edges, hasVisual: true }
}
