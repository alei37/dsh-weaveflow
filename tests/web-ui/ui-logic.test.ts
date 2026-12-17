import { describe, expect, it } from 'vitest'
import type {
  BoardSnapshot,
  GraphEdge,
  GraphNode,
  GroupLayout,
  NodeSummary,
  Preview,
  ReferenceSpec,
  StickyNote,
} from '@dsh-weaveflow/core/protocol'
import {
  buildFlowElements,
  buildGhostElements,
  CARD_DEFAULT_WIDTH,
  EDGE_PREFIX,
  GROUP_PREFIX,
  NODE_PREFIX,
  STICKY_PREFIX,
  unwrapId,
  type FlowActions,
} from '../../packages/web-ui/src/flow'
import { classifyFileChange, diffLines, diffStats, visibleDiffRows } from '../../packages/web-ui/src/diff'
import { boundingBox, computeSnap, fitViewportFor, fitZoomFor, padRect, viewportFramesBox } from '../../packages/web-ui/src/layout'
import {
  composeLocalReferenceText,
  expectedCapabilities,
  imageToken,
  linesToken,
  nodeToken,
  referenceLabel,
  referenceToken,
  selectionReferences,
} from '../../packages/web-ui/src/refs'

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
    title: id,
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
    { id: 'a', kind: 'step', title: 'Step A' },
    { id: 'b', kind: 'gate', title: 'Gate B', gate_mode: 'role:reviewer' },
    { id: 'c', kind: 'step', title: 'Step C' },
    { id: 'd', kind: 'step', title: 'Step D' },
  ]
  const graphEdges: GraphEdge[] = [
    { id: 'e1', from: 'a', to: 'b', edge_type: 'normal' },
    { id: 'e2', from: 'b', to: 'a', edge_type: 'loop_back', label: 'rework' },
    { id: 'e3', from: 'a', to: 'missing', edge_type: 'conditional', condition: 'ok' },
    { id: 'e4', from: 'b', to: 'd', edge_type: 'conditional', condition: 'retry' },
  ]
  const groups: GroupLayout[] = [{ id: 'g1', label: 'Group 1', x: 100, y: 80, width: 540, height: 360 }]
  const base: BoardSnapshot = {
    workspaceKey: '/ws',
    board: { id: 'board-1', title: 'Board One', path: 'workflows/board-1/BOARD.md', pinned: false, archived: false },
    rev: 7,
    paused: false,
    graph: { schema_version: 1, board_id: 'board-1', paused: false, nodes: graphNodes, edges: graphEdges },
    graph_error: null,
    nodes: [
      summary('a', { title: 'Step A', summary: 'first step', owner_session: 'session-1' }),
      summary('b', { kind: 'gate', title: 'Gate B', gate_mode: 'role:reviewer', group_id: 'g1' }),
      summary('c', { title: 'Step C', group_id: 'g1', frozen: true }),
      summary('d', { title: 'Step D', source_exists: false, source: 'nodes/d.md' }),
    ],
    edges: graphEdges,
    layout: {
      schema_version: 1,
      rev: 3,
      groups,
      nodes: {
        a: { x: 40, y: 40, width: 260, height: 138 },
        b: { x: 200, y: 180, width: 260, height: 150 },
        c: { x: 480, y: 180, width: 260, height: 138 },
      },
      notes: [{ id: 'n1', text: 'remember this', x: 30, y: 500, width: 220, height: 124 }],
    },
    proposals: [],
    previews: [],
    alerts: [],
    acl_mode: 'role_based',
    board_links: {},
    my_roles: [],
    my_capabilities: ['read'],
    server_time: 1000,
  }
  return { ...base, ...over }
}

describe('buildFlowElements', () => {
  const built = buildFlowElements(snapshot(), { showThumbs: true, lens: 'status', actions })

  it('renders groups before their children and maps node ids', () => {
    const groupIndex = built.nodes.findIndex((n) => n.id === `${GROUP_PREFIX}g1`)
    const childIndex = built.nodes.findIndex((n) => n.id === `${NODE_PREFIX}b`)
    expect(groupIndex).toBeGreaterThanOrEqual(0)
    expect(childIndex).toBeGreaterThan(groupIndex)
    expect(built.nodeIds.has('a')).toBe(true)
    expect(built.nodeIds.has('c')).toBe(true)
    expect(built.nodeIds.has('e1')).toBe(false)
  })

  it('places grouped cards relative to their group without extent locking', () => {
    const b = built.nodes.find((n) => n.id === `${NODE_PREFIX}b`)!
    expect(b.parentId).toBe(`${GROUP_PREFIX}g1`)
    expect(b.position).toEqual({ x: 100, y: 100 })
    expect(b.extent).toBeUndefined()
    expect(b.expandParent).toBe(false)
    const a = built.nodes.find((n) => n.id === `${NODE_PREFIX}a`)!
    expect(a.parentId).toBeUndefined()
    expect(a.position).toEqual({ x: 40, y: 40 })
  })

  it('carries card data for nodes, groups and stickies', () => {
    const a = built.nodes.find((n) => n.id === `${NODE_PREFIX}a`)!
    const data = a.data as unknown as { kind: string; nodeId: string; title: string; node: NodeSummary; workspaceKey: string; ownerLabel: string }
    expect(data.kind).toBe('card')
    expect(data.nodeId).toBe('a')
    expect(data.workspaceKey).toBe('/ws')
    expect(data.node.summary).toBe('first step')
    const group = built.nodes.find((n) => n.id === `${GROUP_PREFIX}g1`)!
    expect((group.data as unknown as { memberCount: number }).memberCount).toBe(2)
    const sticky = built.nodes.find((n) => n.id === `${STICKY_PREFIX}n1`)!
    expect((sticky.data as unknown as { text: string }).text).toBe('remember this')
  })

  it('maps edges, marks broken edges and reports dangling endpoints', () => {
    const e1 = built.edges.find((e) => e.id === `${EDGE_PREFIX}e1`)!
    expect(e1.source).toBe(`${NODE_PREFIX}a`)
    expect(e1.target).toBe(`${NODE_PREFIX}b`)
    // Absolute layout coords: a center (170, 109) -> b center (330, 255) is horizontal.
    expect(e1.sourceHandle).toBe('right')
    expect(e1.targetHandle).toBe('left')
    expect((e1.data as unknown as { loopSide?: string }).loopSide).toBeUndefined()
    expect((e1.data as unknown as { loopLaneY?: number }).loopLaneY).toBeUndefined()
    const e2 = built.edges.find((e) => e.id === `${EDGE_PREFIX}e2`)!
    const e2data = e2.data as unknown as {
      edgeType: string
      label: string
      loopSide?: string | null
      loopLaneY?: number | null
    }
    expect(e2data.edgeType).toBe('loop_back')
    expect(e2data.label).toBe('rework')
    // The first loop_back avoids the span (min top 0 from unpositioned d, max bottom 330 from b),
    // so the bottom lane (358) is closer than the top lane (-28).
    expect(e2.sourceHandle).toBe('bottom')
    expect(e2.targetHandle).toBe('bottom')
    expect(e2data.loopSide).toBe('bottom')
    expect(e2data.loopLaneY).toBe(358)
    expect(built.edges.some((e) => e.id === `${EDGE_PREFIX}e3`)).toBe(false)
    expect(built.dangling.map((e) => e.id)).toEqual(['e3'])
    const e4 = built.edges.find((e) => e.id === `${EDGE_PREFIX}e4`)!
    expect((e4.data as unknown as { edgeType: string }).edgeType).toBe('conditional')
    expect((e4.data as unknown as { condition: string }).condition).toBe('retry')
    expect((e4.data as unknown as { broken: boolean }).broken).toBe(true)
    expect(e4.sourceHandle).toBe('left')
    expect(e4.targetHandle).toBe('right')
    expect((e4.data as unknown as { loopSide?: string }).loopSide).toBeUndefined()
    expect(e4.className).toBe('cc-edge-broken')
    expect(built.edgeIds.has(`${EDGE_PREFIX}e1`)).toBe(true)
  })

  it('hides children of collapsed groups and keeps ghosts out', () => {
    const snap = snapshot()
    snap.layout.groups = [{ ...snap.layout.groups[0]!, collapsed: true }]
    const out = buildFlowElements(snap, { showThumbs: false, lens: 'owner', actions })
    const b = out.nodes.find((n) => n.id === `${NODE_PREFIX}b`)!
    expect(b.hidden).toBe(true)
    expect(b.parentId).toBe(`${GROUP_PREFIX}g1`)
    expect(b.position).toEqual({ x: 100, y: 100 })
    expect((b.data as unknown as { collapsedParent: boolean }).collapsedParent ?? true).not.toBe(false)
    const text = buildFlowElements(snap, { showThumbs: false, lens: 'review', actions })
    expect(text.nodes.find((n) => n.id === `${NODE_PREFIX}a`)!.data).toMatchObject({ lens: 'review', showThumbs: false })
  })

  it('filters graph nodes against summaries and falls back gracefully', () => {
    const snap = snapshot()
    snap.nodes = [summary('a')]
    const out = buildFlowElements(snap, { showThumbs: true, lens: 'status', actions })
    const ids = out.nodes.filter((n) => n.type === 'card').map((n) => n.id)
    // b and c missing from summaries but still in the graph → fallback summaries are rendered.
    expect(ids).toEqual([`${NODE_PREFIX}a`, `${NODE_PREFIX}b`, `${NODE_PREFIX}c`, `${NODE_PREFIX}d`])
  })
})

describe('unwrapId', () => {
  it('unwraps node, group, sticky and edge ids', () => {
    expect(unwrapId(`${NODE_PREFIX}x`)).toEqual({ type: 'node', id: 'x' })
    expect(unwrapId(`${GROUP_PREFIX}g`)).toEqual({ type: 'group', id: 'g' })
    expect(unwrapId(`${STICKY_PREFIX}s`)).toEqual({ type: 'sticky', id: 's' })
    expect(unwrapId(`${EDGE_PREFIX}e`)).toEqual({ type: 'edge', id: 'e' })
    expect(unwrapId('ghost:n:x')).toEqual({ type: 'ghost', id: 'n:x' })
    expect(unwrapId('unknown')).toBeNull()
  })
})

describe('buildGhostElements', () => {
  const base = snapshot()

  it('returns nothing without a preview or visual', () => {
    expect(buildGhostElements(base, null)).toEqual({ nodes: [], edges: [], hasVisual: false })
    const preview: Preview = {
      id: 'pv1',
      ticket_id: 't1',
      board_id: 'board-1',
      session_id: 'session-1',
      created_at: '2026-01-01T00:00:00Z',
      files: [],
      before_rev: 6,
      status: 'pending',
    }
    expect(buildGhostElements(base, preview)).toEqual({ nodes: [], edges: [], hasVisual: false })
  })

  it('builds dashed ghost nodes and edges for a preview visual', () => {
    const preview: Preview = {
      id: 'pv1',
      ticket_id: 't1',
      board_id: 'board-1',
      session_id: 'session-1',
      created_at: '2026-01-01T00:00:00Z',
      files: [],
      before_rev: 6,
      status: 'pending',
      visual: {
        graph: {
          schema_version: 1,
          board_id: 'board-1',
          paused: false,
          nodes: [
            { id: 'a', kind: 'step', title: 'Step A (renamed)' },
            { id: 'x', kind: 'step', title: 'Brand New X' },
          ],
          edges: [{ id: 'e9', from: 'a', to: 'x', edge_type: 'conditional', label: 'then' }],
        },
        nodes: [summary('x', { title: 'Brand New X' })],
        changed: { node_ids: ['a', 'x'], edge_ids: ['e9'] },
      },
    }
    const ghost = buildGhostElements(base, preview)
    expect(ghost.hasVisual).toBe(true)
    expect(ghost.nodes.every((n) => n.id.startsWith('ghost:') && n.type === 'ghost')).toBe(true)
    const x = ghost.nodes.find((n) => n.id === `ghost:${NODE_PREFIX}x`)!
    expect((x.data as unknown as { variant: string; change: string }).variant).toBe('node')
    expect((x.data as unknown as { change: string }).change).toBe('add')
    expect((x.data as unknown as { title: string }).title).toBe('Brand New X')
    const a = ghost.nodes.find((n) => n.id === `ghost:${NODE_PREFIX}a`)!
    expect((a.data as unknown as { change: string }).change).toBe('update')
    expect(ghost.edges.length).toBe(1)
    expect(ghost.edges[0]!.id).toBe(`ghost:${EDGE_PREFIX}e9`)
    expect(ghost.edges[0]!.sourceHandle).toBe('out')
    expect(ghost.edges[0]!.targetHandle).toBe('in')
    expect((ghost.edges[0]!.data as unknown as { ghost: boolean }).ghost).toBe(true)
    expect((ghost.edges[0]!.data as unknown as { edgeType: string }).edgeType).toBe('conditional')
  })
})

describe('diff helpers', () => {
  it('computes line diff, stats and change kinds', () => {
    const lines = diffLines('one\ntwo\nthree\n', 'one\n2\nthree\nfour\n')
    expect(diffStats(lines)).toEqual({ added: 2, removed: 1 })
    expect(classifyFileChange(null, 'x')).toBe('added')
    expect(classifyFileChange('x', null)).toBe('deleted')
    expect(classifyFileChange('x', 'y')).toBe('modified')
    expect(classifyFileChange('x', 'x')).toBe('unchanged')
  })

  it('collapses long unchanged runs into gaps', () => {
    const before = Array.from({ length: 60 }, (_, i) => `line ${i}`).join('\n')
    const after = before.replace('line 30', 'line thirty')
    const rows = visibleDiffRows(diffLines(before, after), 2)
    expect(rows.some((row) => row.kind === 'gap')).toBe(true)
    expect(rows.filter((row) => row.kind === 'line' && (row.line.type === 'add' || row.line.type === 'del')).length).toBe(2)
  })
})

describe('layout helpers', () => {
  it('snaps a dragged rect to a neighbour and reports guide lines', () => {
    const others = [{ x: 100, y: 100, width: 200, height: 100 }]
    const dragged = { x: 103, y: 300, width: 200, height: 100 }
    const result = computeSnap(dragged, others, 6)
    expect(result.dx).toBe(-3)
    expect(result.dy).toBe(0)
    expect(result.guides.vertical).toContain(100)
    expect(result.guides.vertical).toContain(300)
  })

  it('returns no snap outside the threshold', () => {
    const others = [{ x: 500, y: 500, width: 200, height: 100 }]
    const result = computeSnap({ x: 0, y: 0, width: 100, height: 60 }, others, 6)
    expect(result.dx).toBe(0)
    expect(result.dy).toBe(0)
    expect(result.guides).toEqual({ vertical: [], horizontal: [] })
  })

  it('bounding boxes and padding', () => {
    const box = boundingBox([
      { x: 0, y: 10, width: 100, height: 50 },
      { x: 150, y: 0, width: 50, height: 100 },
    ])
    expect(box).toEqual({ x: 0, y: 0, width: 200, height: 100 })
    expect(padRect(box!, { left: 10, top: 20, right: 10, bottom: 20 })).toEqual({ x: -10, y: -20, width: 220, height: 140 })
  })

  it('fits a large graph below the top HUD band without clipping it', () => {
    const box = { x: 10, y: 20, width: 3300, height: 1300 }
    const container = { width: 1960, height: 900 }
    const zoomFit = fitZoomFor(box, container)
    expect(zoomFit).toBeLessThan(0.68)
    const vp = fitViewportFor(box, container, { padding: 0.16, topReserved: 96, maxZoom: 1 })
    expect(vp.zoom).toBeCloseTo(zoomFit, 6)
    // Entire graph is inside the canvas and its top is below the 96px HUD band.
    const top = vp.y + box.y * vp.zoom
    const left = vp.x + box.x * vp.zoom
    const right = vp.x + (box.x + box.width) * vp.zoom
    const bottom = vp.y + (box.y + box.height) * vp.zoom
    expect(top).toBeGreaterThanOrEqual(96)
    expect(left).toBeGreaterThanOrEqual(0)
    expect(right).toBeLessThanOrEqual(container.width)
    expect(bottom).toBeLessThanOrEqual(container.height)
  })

  it('honours a saved viewport only when it still frames the whole graph', () => {
    const box = { x: 0, y: 0, width: 1000, height: 500 }
    const container = { width: 1000, height: 700 }
    expect(viewportFramesBox({ x: 0, y: 0, zoom: 0.8 }, box, container)).toBe(true)
    expect(viewportFramesBox({ x: -500, y: 0, zoom: 1 }, box, container)).toBe(false)
    expect(viewportFramesBox({ x: 0, y: 0, zoom: 0.4 }, box, container)).toBe(true)
  })
})

describe('reference helpers', () => {
  const snap = snapshot()
  const refs: ReferenceSpec[] = [
    { kind: 'node', node_id: 'a' },
    { kind: 'node_lines', node_id: 'a', lines: [2, 5] },
    { kind: 'node_image', node_id: 'b', output_id: 'fig1' },
    { kind: 'group', group_id: 'g1' },
    { kind: 'edge', edge_id: 'e1' },
    { kind: 'region', node_ids: ['a', 'b'] },
  ]

  it('builds canonical tokens', () => {
    expect(nodeToken('a')).toBe('@node:a')
    expect(linesToken('a', [2, 5])).toBe('@node:a#L2-L5')
    expect(imageToken('b', 'fig1')).toBe('@node:b#img:fig1')
    expect(referenceToken({ kind: 'edge', edge_id: 'e1' })).toBe('@edge:e1')
    expect(referenceToken({ kind: 'group', group_id: 'g1' }, 'board-1')).toBe('@group:g1')
    expect(referenceToken({ kind: 'node', node_id: 'a', board_id: 'other' }, 'board-1')).toBe('@board:other/@node:a')
  })

  it('labels references and composes message text', () => {
    expect(referenceLabel({ kind: 'node', node_id: 'a' }, snap)).toContain('Step A')
    expect(referenceLabel({ kind: 'group', group_id: 'g1' }, snap)).toContain('Group 1')
    expect(referenceLabel({ kind: 'edge', edge_id: 'e1' }, snap)).toContain('Step A')
    const text = composeLocalReferenceText([{ kind: 'node', node_id: 'a' }], snap, '请更新摘要')
    expect(text).toContain('@node:a')
    expect(text).toContain('请更新摘要')
    expect(composeLocalReferenceText([{ kind: 'node', node_id: 'a' }], snap)).toContain('请基于以上画布对象进行处理')
  })

  it('derives default capabilities from references', () => {
    expect(expectedCapabilities([{ kind: 'node', node_id: 'a' }])).toContain('content.write')
    expect(expectedCapabilities([{ kind: 'edge', edge_id: 'e1' }])).toContain('topology.write')
    expect(expectedCapabilities([{ kind: 'region', node_ids: ['a', 'b'] }])).toContain('layout.write')
    expect(new Set(expectedCapabilities(refs))).toEqual(
      new Set(['content.write', 'topology.write', 'layout.write']),
    )
  })

  it('builds references from a selection', () => {
    expect(selectionReferences({ nodeIds: ['a'], boardId: 'board-1' })).toEqual([
      { kind: 'node', node_id: 'a', board_id: 'board-1' },
    ])
    expect(selectionReferences({ nodeIds: ['a', 'b'] })).toEqual([{ kind: 'region', node_ids: ['a', 'b'] }])
    expect(selectionReferences({ nodeIds: ['a'], edgeId: 'e1' }).map((r) => r.kind)).toEqual(['edge', 'region'])
    expect(selectionReferences({ nodeIds: ['a'], groupId: 'g1' }).map((r) => r.kind)).toEqual(['group', 'region'])
    expect(selectionReferences({ nodeIds: [], groupId: 'g1' })).toEqual([{ kind: 'group', group_id: 'g1' }])
  })
})

describe('defaults', () => {
  it('card width default is stable for templates', () => {
    expect(CARD_DEFAULT_WIDTH).toBe(280)
  })
})
