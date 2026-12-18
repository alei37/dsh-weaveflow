import { describe, expect, it } from 'vitest'
import type { BoardSnapshot, GraphEdge, GraphNode, NodeSummary } from '@dsh-weaveflow/core/protocol'
import { dependencyChain } from '../../packages/web-ui/src/collab'
import { buildFlowElements, cardRfId, stickyRfId } from '../../packages/web-ui/src/flow'
import { createFlowDecorator } from '../../packages/web-ui/src/flow-decorate'
import { buildDragIndex, computeDragFrame } from '../../packages/web-ui/src/useCanvasDrag'
import type { FlowActions } from '../../packages/web-ui/src/flow'
import type { Node } from '@xyflow/react'

const actions: FlowActions = {
  renameNode() {}, renameGroup() {}, editSticky() {}, toggleGroup() {}, switchBoard() {},
  resizeNode() {}, resizeGroup() {}, resizeSticky() {}, updateEdgeLabel() {}, setEdgeType() {},
  deleteEdge() {}, openSvgEditor() {}, quickSetStatus() {}, quickGateDecision() {}, beginInteraction() {}, endInteraction() {},
}

function node(id: string, extra: Partial<NodeSummary> = {}): NodeSummary {
  return {
    id, kind: 'step', title: id.toUpperCase(), status: 'pending', summary: '', tags: [],
    owner_session: null, owner_role: null, source: `workflows/main/nodes/${id}.md`, source_exists: true,
    internal: false, degraded: false, issues: [], outputs: [], cover: null, group_id: null,
    frozen: false, frozen_by: null, notes_count: 0, pending_proposals: 0, has_directives: false,
    ...extra,
  }
}

const graph: GraphNode[] = ['a', 'b', 'c', 'd', 'e', 'x', 'y'].map((id) => ({ id, kind: 'step', source: `workflows/main/nodes/${id}.md` }))
const edges: GraphEdge[] = [
  { id: 'e1', from: 'a', to: 'b', edge_type: 'normal' },
  { id: 'e2', from: 'b', to: 'c', edge_type: 'normal' },
  { id: 'e3', from: 'c', to: 'd', edge_type: 'normal' },
  { id: 'e4', from: 'd', to: 'e', edge_type: 'normal' },
  { id: 'e5', from: 'x', to: 'y', edge_type: 'normal' },
]
function snapshot(): BoardSnapshot {
  return {
    workspaceKey: '/tmp/ws',
    board: { id: 'main', title: 'Main', path: 'workflows/main', pinned: false, archived: false },
    rev: 1, paused: false, graph_error: null, edges,
    graph: { schema_version: 1, board_id: 'main', paused: false, nodes: graph, edges },
    nodes: [node('a', { status: 'done' }), node('b', { status: 'running' }), node('c', { status: 'waiting_review' }), node('d'), node('e'), node('x'), node('y')],
    layout: {
      schema_version: 1, rev: 1,
      groups: [{ id: 'g1', label: 'G', x: 0, y: 0, width: 420, height: 300 }],
      nodes: {
        a: { x: 20, y: 30, width: 200, height: 120, group_id: 'g1' },
        b: { x: 20, y: 170, width: 200, height: 120, group_id: 'g1' },
        c: { x: 500, y: 30, width: 200, height: 120 },
        d: { x: 500, y: 170, width: 200, height: 120 },
        e: { x: 800, y: 30, width: 200, height: 120 },
        x: { x: 20, y: 600, width: 200, height: 120 },
        y: { x: 300, y: 600, width: 200, height: 120 },
      },
      notes: [{ id: 'n1', text: 'note', x: 0, y: 400, width: 200, height: 120 }],
      viewport: { x: 0, y: 0, zoom: 1 },
    },
    proposals: [], previews: [], alerts: [], acl_mode: 'role_based', board_links: {},
    my_roles: [], my_capabilities: [], server_time: 0,
  }
}

const EMPTY_DECORATION = { selectedNodeIds: new Set<string>(), selectedEdgeIds: new Set<string>(), pulseNodeIds: new Set<string>(), dependency: null }

describe('flow decorator (click / pulse keep memo identity)', () => {
  it('keeps unchanged elements referentially stable across decorations', () => {
    const base = buildFlowElements(snapshot(), { showThumbs: true, lens: 'status', actions })
    const decorator = createFlowDecorator()
    const first = decorator.decorate(base.nodes, base.edges, EMPTY_DECORATION)
    const second = decorator.decorate(base.nodes, base.edges, EMPTY_DECORATION)
    expect(second.nodes).toBe(first.nodes)
    expect(second.edges).toBe(first.edges)

    const selected = decorator.decorate(base.nodes, base.edges, { ...EMPTY_DECORATION, selectedNodeIds: new Set([cardRfId('b')]) })
    const beforeById = new Map(first.nodes.map((item) => [item.id, item]))
    const afterById = new Map(selected.nodes.map((item) => [item.id, item]))
    expect(afterById.get(cardRfId('b'))).not.toBe(beforeById.get(cardRfId('b')))
    expect(afterById.get(cardRfId('b'))!.selected).toBe(true)
    // Every unselected card / group / sticky keeps the exact same object.
    expect(afterById.get(cardRfId('a'))).toBe(beforeById.get(cardRfId('a')))
    expect(afterById.get(cardRfId('c'))).toBe(beforeById.get(cardRfId('c')))
    expect(afterById.get(stickyRfId('n1'))).toBe(beforeById.get(stickyRfId('n1')))
  })

  it('decorates pulse and dependency only on affected ids', () => {
    const snap = snapshot()
    const base = buildFlowElements(snap, { showThumbs: true, lens: 'status', actions })
    const decorator = createFlowDecorator()
    decorator.decorate(base.nodes, base.edges, EMPTY_DECORATION)
    const chain = dependencyChain(snap, 'b')!
    const decorated = decorator.decorate(base.nodes, base.edges, {
      selectedNodeIds: new Set([cardRfId('b')]),
      selectedEdgeIds: new Set(),
      pulseNodeIds: new Set(['a']),
      dependency: chain,
    })
    const byId = new Map(decorated.nodes.map((item) => [item.id, item]))
    expect(byId.get(cardRfId('b'))!.className).toContain('cc-node-focus')
    expect(byId.get(cardRfId('a'))!.className).toContain('cc-node-pulse')
    expect(byId.get(cardRfId('a'))!.className).toContain('cc-node-dep-related')
    const edgeById = new Map(decorated.edges.map((item) => [item.id, item]))
    const hot = [...chain.edgeIds][0]!
    expect(edgeById.get(`e:${hot}`)!.className).toContain('cc-edge-dep-hot')
    expect((edgeById.get(`e:${hot}`)!.data as any).depState).toBe('hot')
    expect((edgeById.get('e:e5')!.data as any).depState).toBe('dim')
  })
})

describe('drag index (O(N) hot path)', () => {
  it('indexes parents, groups and members once', () => {
    const base = buildFlowElements(snapshot(), { showThumbs: true, lens: 'status', actions })
    const index = buildDragIndex(base.nodes as Node[], snapshot())
    expect(index.members.get('g1')!.sort()).toEqual(['n:a', 'n:b'])
    expect(index.abs.get('n:a')).toMatchObject({ x: 20, y: 30, width: 200, height: 120 })
    // Child nodes are indexed by absolute (flow-space) position, not parent-relative.
    expect(index.abs.get('n:b')!.y).toBe(170)
    expect(index.groups).toHaveLength(1)
  })

  it('computes a drag frame without rescanning every node per dragged id', () => {
    const snap = snapshot()
    const base = buildFlowElements(snap, { showThumbs: true, lens: 'status', actions })
    const index = buildDragIndex(base.nodes as Node[], snap)
    const dragged = base.nodes.filter((item) => item.id === 'n:c').map((item) => ({ ...item, position: { x: item.position.x + 24, y: item.position.y + 8 } }))
    const frame = computeDragFrame({ index, dragged, snapshot: snap, zoom: 1, expansions: new Map() })
    expect(Number.isFinite(frame.dx)).toBe(true)
    expect(Number.isFinite(frame.dy)).toBe(true)
    expect(frame.guides).toHaveProperty('vertical')
    expect(frame.guides).toHaveProperty('horizontal')
    expect(frame.targetGroupId).toBeNull()
  })

  it('keeps a dragged member inside its group and requests an expansion', () => {
    const snap = snapshot()
    const base = buildFlowElements(snap, { showThumbs: true, lens: 'status', actions })
    const index = buildDragIndex(base.nodes as Node[], snap)
    const dragged = base.nodes.filter((item) => item.id === 'n:b').map((item) => ({ ...item, position: { x: item.position.x + 220, y: item.position.y + 10 } }))
    const frame = computeDragFrame({ index, dragged, snapshot: snap, zoom: 1, expansions: new Map() })
    expect(frame.targetGroupId).toBe('g1')
    const rect = frame.groupRects.get('g1')
    expect(rect).toBeDefined()
    expect(rect!.width).toBeGreaterThan(420)
  })
})
