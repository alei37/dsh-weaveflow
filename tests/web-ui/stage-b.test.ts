import { describe, expect, it } from 'vitest'
import { createFlowDecorator } from '../../packages/web-ui/src/flow-decorate'
import type {
  BoardSnapshot,
  GraphEdge,
  GraphNode,
  GroupLayout,
  NodeSummary,
} from '@dsh-weaveflow/core/protocol'
import {
  buildFlowElements,
  CARD_DEFAULT_HEIGHT,
  CARD_DEFAULT_WIDTH,
  EDGE_PREFIX,
  NODE_PREFIX,
  STICKY_PREFIX,
  type FlowActions,
} from '../../packages/web-ui/src/flow'
import {
  isGateWaitingReview,
  statusPopoverFrozenNote,
  statusPopoverOptions,
} from '../../packages/web-ui/src/collab'

const actions: FlowActions = {
  renameNode() {},
  renameGroup() {},
  editSticky() {},
  toggleGroup() {},
  switchBoard() {},
  resizeNode() {},
  resizeGroup() {},
  resizeSticky() {},
  updateEdgeLabel() {},
  setEdgeType() {},
  deleteEdge() {},
  openSvgEditor() {},
  quickSetStatus() {},
  quickGateDecision() {},
  beginInteraction() {},
  endInteraction() {},
}

function summary(id: string, over: Partial<NodeSummary> = {}): NodeSummary {
  return {
    id,
    kind: 'step',
    title: `节点 ${id}`,
    status: 'pending',
    summary: '',
    tags: [],
    owner_session: null,
    owner_role: null,
    source: `nodes/${id}.md`,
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
    ...over,
  }
}

function snapshot(over: Partial<BoardSnapshot> = {}): BoardSnapshot {
  const graphNodes: GraphNode[] = [
    { id: 'a', kind: 'step', title: 'A' },
    { id: 'b', kind: 'gate', title: 'B', gate_mode: 'human' },
    { id: 'c', kind: 'step', title: 'C' },
  ]
  const graphEdges: GraphEdge[] = [
    { id: 'e1', from: 'a', to: 'b', edge_type: 'normal' },
    { id: 'e2', from: 'b', to: 'a', edge_type: 'conditional', condition: 'retry' },
    { id: 'e3', from: 'c', to: 'a', edge_type: 'loop_back' },
  ]
  const groups: GroupLayout[] = [{ id: 'g1', label: '阶段一', x: 20, y: 20, width: 600, height: 360 }]
  const base: BoardSnapshot = {
    workspaceKey: '/ws',
    board: { id: 'b1', title: 'Stage B', path: 'workflows/b1', pinned: false, archived: false },
    rev: 3,
    paused: false,
    graph: { schema_version: 1, board_id: 'b1', paused: false, nodes: graphNodes, edges: graphEdges },
    graph_error: null,
    nodes: [
      summary('a', { title: '步骤 A', status: 'ready', owner_session: 'session-1', outputs: [{ id: 'o1', path: 'out/a.png' }] }),
      summary('b', { kind: 'gate', title: '审批门 B', status: 'waiting_review', gate_mode: 'human', group_id: 'g1' }),
      summary('c', { title: '步骤 C', status: 'running' }),
    ],
    edges: graphEdges,
    layout: {
      schema_version: 1,
      rev: 3,
      groups,
      nodes: {
        a: { x: 40, y: 40, width: CARD_DEFAULT_WIDTH, height: CARD_DEFAULT_HEIGHT },
        b: { x: 360, y: 40, width: CARD_DEFAULT_WIDTH, height: CARD_DEFAULT_HEIGHT, group_id: 'g1' },
        c: { x: 40, y: 220, width: CARD_DEFAULT_WIDTH, height: CARD_DEFAULT_HEIGHT },
      },
      notes: [{ id: 'n1', text: '人工便签', x: 40, y: 420, width: 220, height: 120 }],
    },
    proposals: [],
    previews: [],
    alerts: [{ id: 'al1', board_id: 'b1', kind: 'OTHER', node_id: 'a', message: '注意', detected_at: '2026-01-01T00:00:00.000Z' }],
    acl_mode: 'open',
    board_links: {},
    my_roles: [],
    my_capabilities: ['read'],
    server_time: 1000,
  }
  return { ...base, ...over }
}

describe('Stage B: flow liveness, filter dimming and pulse', () => {
  it('marks actively running nodes and incoming running edges from status or owner session', () => {
    const snap = snapshot()
    const built = buildFlowElements(snap, {
      showThumbs: true,
      lens: 'status',
      actions,
      runningSessionIds: new Set(['session-1']),
    })
    const cardA = built.nodes.find((n) => n.id === `${NODE_PREFIX}a`)!
    const cardB = built.nodes.find((n) => n.id === `${NODE_PREFIX}b`)!
    const cardC = built.nodes.find((n) => n.id === `${NODE_PREFIX}c`)!
    expect((cardA.data as any).running).toBe(true) // owner session running
    expect((cardA.data as any).alertCount).toBe(1)
    expect(cardA.className).toContain('cc-node-running')
    expect((cardB.data as any).running).toBe(false)
    expect((cardC.data as any).running).toBe(true) // status running even without session
    expect(cardC.className).toContain('cc-node-running')

    const e1 = built.edges.find((e) => e.id === `${EDGE_PREFIX}e1`)! // a -> b, target b not running
    const e2 = built.edges.find((e) => e.id === `${EDGE_PREFIX}e2`)! // b -> a, target a running
    const e3 = built.edges.find((e) => e.id === `${EDGE_PREFIX}e3`)! // c -> a, target a running
    expect((e1.data as any).running).toBeUndefined()
    expect(e1.className ?? '').not.toContain('cc-edge-running')
    expect((e2.data as any).running).toBe(true)
    expect(e2.className).toContain('cc-edge-running')
    expect((e3.data as any).running).toBe(true)
    expect(e3.className).toContain('cc-edge-running')

    const idle = buildFlowElements(snap, { showThumbs: true, lens: 'status', actions })
    expect((idle.nodes.find((n) => n.id === `${NODE_PREFIX}a`)!.data as any).running).toBe(false)
    expect((idle.nodes.find((n) => n.id === `${NODE_PREFIX}c`)!.data as any).running).toBe(true)
  })

  it('adds pulse classes for cards and sticky notes only to requested ids', () => {
    const base = buildFlowElements(snapshot(), { showThumbs: true, lens: 'status', actions })
    const built = createFlowDecorator().decorate(base.nodes, base.edges, {
      selectedNodeIds: new Set(),
      selectedEdgeIds: new Set(),
      pulseNodeIds: new Set(['a', 'n1']),
      dependency: null,
    })
    expect(built.nodes.find((n) => n.id === `${NODE_PREFIX}a`)!.className).toContain('cc-node-pulse')
    expect(built.nodes.find((n) => n.id === `${NODE_PREFIX}b`)!.className).not.toContain('cc-node-pulse')
    expect(built.nodes.find((n) => n.id === `${STICKY_PREFIX}n1`)!.className).toContain('cc-node-pulse')
  })

  it('dims non-matching cards, stickies and edges while keeping matched nodes and incident edges clear', () => {
    const built = buildFlowElements(snapshot(), {
      showThumbs: true,
      lens: 'status',
      actions,
      filter: { active: true, nodeIds: new Set(['b']), edgeIds: new Set(['e1', 'e2']) },
    })
    const cardA = built.nodes.find((n) => n.id === `${NODE_PREFIX}a`)!
    const cardB = built.nodes.find((n) => n.id === `${NODE_PREFIX}b`)!
    const sticky = built.nodes.find((n) => n.id === `${STICKY_PREFIX}n1`)!
    expect(cardA.className).toContain('cc-node-dimmed')
    expect(cardB.className).not.toContain('cc-node-dimmed')
    expect(sticky.className).toContain('cc-node-dimmed')
    expect(built.edges.find((e) => e.id === `${EDGE_PREFIX}e1`)!.className ?? '').not.toContain('cc-edge-dimmed')
    expect(built.edges.find((e) => e.id === `${EDGE_PREFIX}e2`)!.className ?? '').not.toContain('cc-edge-dimmed')
    expect(built.edges.find((e) => e.id === `${EDGE_PREFIX}e3`)!.className ?? '').toContain('cc-edge-dimmed')
  })

  it('inactive filters do not dim anything', () => {
    const built = buildFlowElements(snapshot(), {
      showThumbs: true,
      lens: 'status',
      actions,
      filter: { active: false, nodeIds: new Set(), edgeIds: new Set() },
    })
    expect(built.nodes.find((n) => n.id === `${NODE_PREFIX}a`)!.className).not.toContain('cc-node-dimmed')
    expect(built.nodes.find((n) => n.id === `${STICKY_PREFIX}n1`)!.className).not.toContain('cc-node-dimmed')
    expect(built.edges.find((e) => e.id === `${EDGE_PREFIX}e1`)!.className ?? '').not.toContain('cc-edge-dimmed')
  })
})

describe('Stage B: inline status popover and gate quick actions', () => {
  it('lists all seven statuses with the current one active and others enabled', () => {
    const options = statusPopoverOptions({ status: 'ready', frozen: false, frozen_by: null })
    expect(options.map((o) => o.status)).toEqual([
      'pending',
      'ready',
      'running',
      'waiting_review',
      'blocked',
      'done',
      'failed',
    ])
    expect(options.find((o) => o.status === 'ready')).toMatchObject({
      active: true,
      disabled: true,
      label: '就绪',
      title: '当前状态',
    })
    expect(options.find((o) => o.status === 'done')).toMatchObject({ active: false, disabled: false })
    expect(options.find((o) => o.status === 'done')!.title).toContain('切换为')
    expect(statusPopoverFrozenNote({ frozen: false, frozen_by: null })).toBeNull()
    expect(statusPopoverOptions(null)).toEqual([])
  })

  it('disables every option for frozen nodes and explains the freeze', () => {
    const options = statusPopoverOptions({ status: 'ready', frozen: true, frozen_by: 'human:alice' })
    expect(options.every((o) => o.disabled)).toBe(true)
    expect(options.every((o) => o.title.includes('已冻结'))).toBe(true)
    expect(options.find((o) => o.status === 'ready')!.active).toBe(true)
    expect(statusPopoverFrozenNote({ frozen: true, frozen_by: 'human:alice' })).toBe('已冻结（human:alice），无法修改状态')
    expect(statusPopoverFrozenNote({ frozen: true, frozen_by: null })).toBe('已冻结，无法修改状态')
  })

  it('shows gate quick actions only for waiting_review gates', () => {
    expect(isGateWaitingReview({ kind: 'gate', status: 'waiting_review' })).toBe(true)
    expect(isGateWaitingReview({ kind: 'gate', status: 'ready' })).toBe(false)
    expect(isGateWaitingReview({ kind: 'step', status: 'waiting_review' })).toBe(false)
    expect(isGateWaitingReview(null)).toBe(false)
  })
})
