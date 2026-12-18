import { describe, expect, it } from 'vitest'
import type {
  BoardSnapshot,
  GraphEdge,
  GraphNode,
  GroupLayout,
  NodeSummary,
} from '@dsh-weaveflow/core/protocol'
import {
  dependencyChain,
  filterCounts,
  listViewSections,
  nodeReason,
  statusFilterMatch,
} from '../../packages/web-ui/src/collab'
import {
  buildFlowElements,
  CARD_DEFAULT_HEIGHT,
  CARD_DEFAULT_WIDTH,
  type FlowActions,
} from '../../packages/web-ui/src/flow'
import { createFlowDecorator } from '../../packages/web-ui/src/flow-decorate'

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
    { id: 'd', kind: 'step', title: 'D' },
  ]
  const graphEdges: GraphEdge[] = [
    { id: 'e1', from: 'a', to: 'b', edge_type: 'normal' },
    { id: 'e2', from: 'b', to: 'c', edge_type: 'conditional', condition: 'ok' },
    { id: 'e3', from: 'd', to: 'b', edge_type: 'normal' },
  ]
  const groups: GroupLayout[] = [
    { id: 'g1', label: '阶段一', x: 20, y: 20, width: 600, height: 360 },
    { id: 'g2', label: '阶段二', x: 680, y: 20, width: 480, height: 320 },
  ]
  const base: BoardSnapshot = {
    workspaceKey: '/ws',
    board: { id: 'b1', title: 'Stage C1', path: 'workflows/b1', pinned: false, archived: false },
    rev: 4,
    paused: false,
    graph: { schema_version: 1, board_id: 'b1', paused: false, nodes: graphNodes, edges: graphEdges },
    graph_error: null,
    nodes: [
      summary('a', { title: '需求', status: 'done', group_id: 'g1', summary: '已完成访谈' }),
      summary('b', { kind: 'gate', title: '评审门', status: 'waiting_review', group_id: 'g1', summary: '等待确认范围' }),
      summary('c', { title: '实现', status: 'blocked', group_id: 'g1', summary: '实现受阻' }),
      summary('d', { title: '外部调研', status: 'ready', group_id: null, tags: ['research'] }),
    ],
    edges: graphEdges,
    layout: {
      schema_version: 1,
      rev: 4,
      groups,
      nodes: {
        a: { x: 40, y: 40, width: CARD_DEFAULT_WIDTH, height: CARD_DEFAULT_HEIGHT, group_id: 'g1' },
        b: { x: 360, y: 40, width: CARD_DEFAULT_WIDTH, height: CARD_DEFAULT_HEIGHT, group_id: 'g1' },
        c: { x: 360, y: 220, width: CARD_DEFAULT_WIDTH, height: CARD_DEFAULT_HEIGHT, group_id: 'g1' },
        d: { x: 40, y: 420, width: CARD_DEFAULT_WIDTH, height: CARD_DEFAULT_HEIGHT },
      },
      notes: [],
    },
    proposals: [],
    previews: [],
    alerts: [],
    acl_mode: 'open',
    board_links: {},
    my_roles: [],
    my_capabilities: ['read'],
    server_time: 1,
  }
  return { ...base, ...over }
}

describe('nodeReason', () => {
  it('returns null for normal statuses', () => {
    expect(nodeReason(summary('a', { status: 'pending', summary: 'x' }))).toBeNull()
    expect(nodeReason(summary('a', { status: 'done' }))).toBeNull()
    expect(nodeReason(null)).toBeNull()
  })

  it('prefers blocker_reason for blocked/failed and next_action for waiting_review', () => {
    expect(
      nodeReason({ ...summary('a', { status: 'blocked', summary: '摘要' }), blocker_reason: '等待 接口 权限 ' }),
    ).toEqual({ text: '等待 接口 权限', tone: 'danger', source: 'blocker_reason' })
    expect(
      nodeReason({ ...summary('a', { status: 'failed', summary: '摘要' }), next_action: '重试构建' }),
    ).toEqual({ text: '重试构建', tone: 'danger', source: 'next_action' })
    expect(
      nodeReason({
        ...summary('b', { status: 'waiting_review', summary: '摘要' }),
        blocker_reason: '阻塞旧值',
        next_action: '等待人工确认范围',
      }),
    ).toEqual({ text: '等待人工确认范围', tone: 'warn', source: 'next_action' })
    expect(
      nodeReason({ ...summary('b', { status: 'waiting_review', summary: '摘要' }), blocker_reason: '审批人缺席' }),
    ).toEqual({ text: '审批人缺席', tone: 'warn', source: 'blocker_reason' })
  })

  it('falls back to summary, first issue, then stable hints', () => {
    expect(nodeReason(summary('c', { status: 'blocked', summary: '  实现\n受阻  ' }))).toEqual({
      text: '实现 受阻',
      tone: 'danger',
      source: 'summary',
    })
    expect(
      nodeReason(summary('c', { status: 'failed', summary: '', issues: [{ message: 'YAML 解析失败' } as any] })),
    ).toEqual({ text: 'YAML 解析失败', tone: 'danger', source: 'issue' })
    expect(nodeReason(summary('c', { status: 'waiting_review', summary: '' }))).toEqual({
      text: '等待人工审批',
      tone: 'warn',
      source: 'fallback',
    })
    expect(nodeReason(summary('c', { status: 'failed', summary: '', source_exists: false }))?.source).toBe('fallback')
  })
})

describe('dependencyChain', () => {
  it('computes upstream, downstream, related nodes and only edges inside the closure', () => {
    const chain = dependencyChain(snapshot(), 'b')!
    expect(chain.focusId).toBe('b')
    expect([...chain.upstream].sort()).toEqual(['a', 'd'])
    expect([...chain.downstream].sort()).toEqual(['c'])
    expect([...chain.nodeIds].sort()).toEqual(['a', 'b', 'c', 'd'])
    expect([...chain.edgeIds].sort()).toEqual(['e1', 'e2', 'e3'])
    expect(chain.nodeIds.has('x')).toBe(false)
  })

  it('excludes sibling upstream branches from the downstream closure', () => {
    const chain = dependencyChain(snapshot(), 'a')!
    expect([...chain.upstream]).toEqual([])
    expect([...chain.downstream].sort()).toEqual(['b', 'c'])
    expect([...chain.nodeIds].sort()).toEqual(['a', 'b', 'c'])
    expect([...chain.edgeIds].sort()).toEqual(['e1', 'e2'])
  })

  it('handles cycles and missing focus nodes without looping forever', () => {
    const base = snapshot()
    const edges: GraphEdge[] = [
      { id: 'e1', from: 'a', to: 'b', edge_type: 'normal' },
      { id: 'e2', from: 'b', to: 'a', edge_type: 'normal' },
    ]
    const chain = dependencyChain({ ...base, edges, graph: { ...base.graph, edges } }, 'a')!
    expect([...chain.downstream]).toEqual(['b'])
    expect([...chain.upstream]).toEqual(['b'])
    expect([...chain.edgeIds].sort()).toEqual(['e1', 'e2'])
    expect(dependencyChain(base, 'missing')).toBeNull()
    expect(dependencyChain(null, 'a')).toBeNull()
  })
})

describe('filterCounts & listViewSections', () => {
  it('counts matching nodes for every filter', () => {
    const snap = snapshot()
    const counts = filterCounts(snap)
    expect(counts.all).toBe(4)
    expect(counts.active).toBe(1)
    expect(counts.review).toBe(1)
    expect(counts.issues).toBe(1)
    expect(counts.proposals).toBe(0)
    expect(filterCounts(null).all).toBe(0)
  })

  it('groups sections in lane order, orders nodes topologically and tracks full progress', () => {
    const snap = snapshot()
    const sections = listViewSections(snap)
    expect(sections.map((s) => s.id)).toEqual(['g1', '__ungrouped__'])
    const g1 = sections[0]!
    expect(g1.label).toBe('阶段一')
    expect(g1.done).toBe(1)
    expect(g1.total).toBe(3)
    expect(g1.items.map((i) => i.id)).toEqual(['a', 'b', 'c'])
    expect(g1.items.find((i) => i.id === 'b')?.gateWaiting).toBe(true)
    expect(g1.items.find((i) => i.id === 'b')?.reason?.tone).toBe('warn')
    expect(g1.items.find((i) => i.id === 'c')?.reason?.tone).toBe('danger')
    expect(sections[1]!.items.map((i) => i.id)).toEqual(['d'])
  })

  it('shares active filter and search query state with canvas', () => {
    const snap = snapshot()
    const review = listViewSections(snap, { filter: statusFilterMatch(snap, 'review') })
    expect(review.map((s) => s.id)).toEqual(['g1'])
    expect(review[0]!.items.map((i) => i.id)).toEqual(['b'])
    const searched = listViewSections(snap, { query: '调研' })
    expect(searched.map((s) => s.id)).toEqual(['__ungrouped__'])
    expect(searched[0]!.items[0]!.id).toBe('d')
    const filteredSearch = listViewSections(snap, {
      filter: statusFilterMatch(snap, 'review'),
      query: '调研',
    })
    expect(filteredSearch).toEqual([])
  })

  it('falls back to a single section when there are no groups and tolerates cycles', () => {
    const base = snapshot()
    const snap: BoardSnapshot = {
      ...base,
      layout: { ...base.layout, groups: [] },
      nodes: base.nodes.map((n) => ({ ...n, group_id: null })),
      edges: [
        { id: 'e1', from: 'a', to: 'b', edge_type: 'normal' },
        { id: 'e2', from: 'b', to: 'a', edge_type: 'normal' },
      ],
      graph: { ...base.graph, edges: [
        { id: 'e1', from: 'a', to: 'b', edge_type: 'normal' },
        { id: 'e2', from: 'b', to: 'a', edge_type: 'normal' },
      ] },
    }
    const sections = listViewSections(snap)
    expect(sections).toHaveLength(1)
    expect(sections[0]!.id).toBe('__all__')
    expect(sections[0]!.items.map((i) => i.id).sort()).toEqual(['a', 'b', 'c', 'd'])
    expect(listViewSections(null)).toEqual([])
  })
})

describe('flow dependency & reason data', () => {
  it('marks focused chain classes, dims unrelated cards/edges and exposes reason + done edge state', () => {
    const snap = snapshot()
    const chain = dependencyChain(snap, 'b')!
    const base = buildFlowElements(snap, { showThumbs: true, lens: 'status', actions })
    const built = createFlowDecorator().decorate(base.nodes, base.edges, {
      selectedNodeIds: new Set(),
      selectedEdgeIds: new Set(),
      pulseNodeIds: new Set(),
      dependency: chain,
    })
    const byId = new Map(built.nodes.filter((n) => n.type === 'card').map((n) => [(n.data as any).nodeId, n]))
    expect(byId.get('b')!.className).toContain('cc-node-focus')
    expect(byId.get('a')!.className).toContain('cc-node-up')
    expect(byId.get('c')!.className).toContain('cc-node-down')
    expect(byId.get('d')!.className).toContain('cc-node-up')
    expect(byId.get('b')!.data.reason).toMatchObject({ tone: 'warn', text: '等待确认范围' })
    expect(byId.get('a')!.data.reason).toBeNull()
    expect(byId.get('d')!.className).toContain('cc-node-dep-related')

    const single = dependencyChain(snap, 'a')!
    const baseA = buildFlowElements(snap, { showThumbs: true, lens: 'status', actions })
    const builtA = createFlowDecorator().decorate(baseA.nodes, baseA.edges, {
      selectedNodeIds: new Set(),
      selectedEdgeIds: new Set(),
      pulseNodeIds: new Set(),
      dependency: single,
    })
    const cardsA = new Map(builtA.nodes.filter((n) => n.type === 'card').map((n) => [(n.data as any).nodeId, n]))
    expect(cardsA.get('d')!.className).toContain('cc-node-dep-dim')
    const edgeById = new Map(builtA.edges.map((e) => [(e.data as any).edgeId, e]))
    expect(edgeById.get('e1')!.className).toContain('cc-edge-dep-hot')
    expect(edgeById.get('e3')!.className).toContain('cc-edge-dep-dim')
    expect((edgeById.get('e1')!.data as any).depState).toBe('hot')
    expect((edgeById.get('e3')!.data as any).depState).toBe('dim')
  })

  it('marks completed edges done only when both endpoints are done', () => {
    const snap = snapshot()
    const nodes = snap.nodes.map((n) => (n.id === 'a' || n.id === 'b' ? { ...n, status: 'done' as const } : n))
    const built = buildFlowElements({ ...snap, nodes }, { showThumbs: true, lens: 'status', actions })
    const e1 = built.edges.find((e) => (e.data as any).edgeId === 'e1')!
    const e2 = built.edges.find((e) => (e.data as any).edgeId === 'e2')!
    expect(e1.className).toContain('cc-edge-done')
    expect((e1.data as any).done).toBe(true)
    expect(e2.className ?? '').not.toContain('cc-edge-done')
  })
})
