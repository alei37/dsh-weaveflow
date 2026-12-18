import { describe, expect, it } from 'vitest'
import type { BoardSnapshot } from '@dsh-weaveflow/core/protocol'
import { applyOptimistic } from '../../packages/web-ui/src/optimistic'
import { nudgeLocalNodes, nudgeOps, resolveNudgeBoard } from '../../packages/web-ui/src/useCanvasKeyboard'
import { getPanMode, setPanMode, subscribePanMode, togglePanMode } from '../../packages/web-ui/src/canvas-prefs'
import { reconnectPatch, visitedNodeId } from '../../packages/web-ui/src/flow'

function snapshot(): BoardSnapshot {
  return {
    workspaceKey: '/tmp/ws',
    board: { id: 'main', title: 'Main', path: 'workflows/main', pinned: false, archived: false },
    rev: 7,
    paused: false,
    graph_error: null,
    graph: {
      schema_version: 1,
      board_id: 'main',
      paused: false,
      nodes: [
        { id: 'a', kind: 'step', source: 'a.md' },
        { id: 'b', kind: 'step', source: 'b.md' },
      ],
      edges: [{ id: 'e1', from: 'a', to: 'b', edge_type: 'normal', label: 'old' }],
    },
    edges: [{ id: 'e1', from: 'a', to: 'b', edge_type: 'normal', label: 'old' }],
    nodes: [
      {
        id: 'a', kind: 'step', title: 'A', status: 'pending', summary: '', tags: [], owner_session: 's1',
        owner_role: null, source: 'a.md', source_exists: true, internal: false, degraded: false, issues: [],
        outputs: [], cover: null, group_id: 'g1', frozen: false, frozen_by: null, notes_count: 0,
        pending_proposals: 0, has_directives: false,
      },
      {
        id: 'b', kind: 'step', title: 'B', status: 'pending', summary: '', tags: [], owner_session: null,
        owner_role: null, source: 'b.md', source_exists: true, internal: false, degraded: false, issues: [],
        outputs: [], cover: null, group_id: null, frozen: false, frozen_by: null, notes_count: 0,
        pending_proposals: 0, has_directives: false,
      },
    ],
    layout: {
      schema_version: 1, rev: 3,
      groups: [{ id: 'g1', label: 'G', x: 10, y: 20, width: 400, height: 300, collapsed: false }],
      nodes: { a: { x: 100, y: 100, width: 200, height: 120, group_id: 'g1' }, b: { x: 300, y: 40, width: 200, height: 120 } },
      notes: [{ id: 'n1', text: 'note', x: 5, y: 6, width: 200, height: 120 }],
      viewport: { x: 0, y: 0, zoom: 1 },
    },
    proposals: [], previews: [], alerts: [], acl_mode: 'role_based', board_links: {},
    my_roles: [], my_capabilities: [], server_time: 0,
  }
}

describe('optimistic patch whitelist', () => {
  it('applies status / title immediately without touching the input snapshot', () => {
    const snap = snapshot()
    const next = applyOptimistic(snap, [{ op: 'update_node', node_id: 'a', patch: { status: 'running', title: 'A2' } }])!
    expect(next).not.toBeNull()
    expect(next.nodes.find((n) => n.id === 'a')).toMatchObject({ status: 'running', title: 'A2' })
    expect(next.rev).toBe(snap.rev)
    expect(snap.nodes.find((n) => n.id === 'a')!.status).toBe('pending')
    expect(next.nodes.find((n) => n.id === 'b')).toBe(snap.nodes.find((n) => n.id === 'b'))
  })

  it('applies layout / group collapse / sticky / edge label', () => {
    const snap = snapshot()
    expect(applyOptimistic(snap, [{ op: 'set_node_layout', node_id: 'a', patch: { x: 150, y: 90 } }])!.layout.nodes.a)
      .toMatchObject({ x: 150, y: 90, width: 200 })
    expect(applyOptimistic(snap, [{ op: 'update_group', group_id: 'g1', patch: { collapsed: true } }])!.layout.groups[0]!.collapsed)
      .toBe(true)
    expect(applyOptimistic(snap, [{ op: 'update_sticky', note_id: 'n1', patch: { x: 60 } }])!.layout.notes[0]!.x).toBe(60)
    const relabeled = applyOptimistic(snap, [{ op: 'update_edge', edge_id: 'e1', patch: { label: 'new' } }])!
    expect(relabeled.edges[0]).toMatchObject({ label: 'new', edge_type: 'normal', from: 'a', to: 'b' })
    expect(relabeled.graph.edges[0]!.label).toBe('new')
  })

  it('bails out for structural or unknown ops so the UI never invents state', () => {
    const snap = snapshot()
    expect(applyOptimistic(snap, [{ op: 'add_node', node: { id: 'z', title: 'Z' } }])).toBeNull()
    expect(applyOptimistic(snap, [{ op: 'remove_edge', edge_id: 'e1' }])).toBeNull()
    expect(applyOptimistic(snap, [{ op: 'update_node', node_id: 'missing', patch: { status: 'done' } }])).toBeNull()
    // group_id moves need server-authored child geometry.
    expect(applyOptimistic(snap, [{ op: 'set_node_layout', node_id: 'b', patch: { x: 1, group_id: 'g1' } }])).toBeNull()
    expect(applyOptimistic(null, [{ op: 'update_node', node_id: 'a', patch: { status: 'done' } }])).toBeNull()
  })
})

describe('nudge debounce helpers', () => {
  it('moves only selected local nodes on the same frame', () => {
    const nodes = [
      { id: 'n:a', position: { x: 10, y: 10 }, data: {} },
      { id: 'n:b', position: { x: 20, y: 20 }, data: {} },
    ] as any
    const moved = nudgeLocalNodes(nodes, new Set(['n:a']), 1, 0)
    expect(moved[0]).not.toBe(nodes[0])
    expect(moved[0]!.position).toEqual({ x: 11, y: 10 })
    expect(moved[1]).toBe(nodes[1])
  })

  it('batches a selection + selected group into one op set', () => {
    const snap = snapshot()
    const ops = nudgeOps(snap, new Set(['n:b', 'g:g1']), 10, -4)
    expect(ops).toEqual([
      { op: 'set_node_layout', node_id: 'b', patch: { x: 310, y: 36 } },
      { op: 'update_group', group_id: 'g1', patch: { x: 20, y: 16 } },
      { op: 'set_layout', nodes: [{ id: 'a', x: 110, y: 96 }] },
    ])
  })

  it('skips frozen targets and children already moved by a selected group', () => {
    const snap = snapshot()
    snap.layout.nodes.a!.frozen = true
    expect(nudgeOps(snap, new Set(['n:a']), 5, 5)).toEqual([])
    expect(nudgeOps(snap, new Set(['n:a', 'g:g1']), 5, 5)).toContainEqual({
      op: 'update_group',
      group_id: 'g1',
      patch: { x: 15, y: 25 },
    })
    snap.layout.nodes.a!.frozen = false
    const withGroup = nudgeOps(snap, new Set(['n:a', 'g:g1']), 5, 5)
    expect(withGroup.filter((op) => op.op === 'set_node_layout')).toHaveLength(0)
  })
})

describe('pan mode preference', () => {
  it('defaults to wheel, toggles and notifies subscribers', () => {
    setPanMode('wheel')
    expect(getPanMode()).toBe('wheel')
    let calls = 0
    const off = subscribePanMode(() => { calls += 1 })
    expect(togglePanMode()).toBe('trackpad')
    expect(getPanMode()).toBe('trackpad')
    expect(calls).toBe(1)
    setPanMode('trackpad')
    expect(getPanMode()).toBe('trackpad')
    off()
    setPanMode('wheel')
    expect(calls).toBe(2)
    expect(getPanMode()).toBe('wheel')
  })
})

describe('edge reconnect patch', () => {
  it('rewires from/to only, preserving label / type / condition on the server side', () => {
    const op = reconnectPatch({ id: 'e:e1', source: 'n:a', target: 'n:b' }, { source: 'n:a', target: 'n:c' })
    expect(op).toEqual({ op: 'update_edge', edge_id: 'e1', patch: { from: 'a', to: 'c' } })
    expect(op && 'label' in op.patch).toBe(false)
    expect(op && 'edge_type' in op.patch).toBe(false)
  })

  it('ignores no-op, incomplete and non-edge drags', () => {
    expect(reconnectPatch({ id: 'e:e1', source: 'n:a', target: 'n:b' }, { source: 'n:a', target: 'n:b' })).toBeNull()
    expect(reconnectPatch({ id: 'e:e1', source: 'n:a', target: 'n:b' }, { source: 'n:a', target: null })).toBeNull()
    expect(reconnectPatch({ id: 'e:e1', source: 'n:a', target: 'n:b' }, { source: 'g:g1', target: 'n:b' })).toBeNull()
    expect(reconnectPatch({ id: 'n:a', source: 'n:a', target: 'n:b' }, { source: 'n:a', target: 'n:c' })).toBeNull()
  })
})


describe('nudge board capture (audit R2)', () => {
  it('keeps the board the gesture started on', () => {
    expect(resolveNudgeBoard('board-1', 'board-2')).toBe('board-1')
    expect(resolveNudgeBoard(null, 'board-2')).toBe('board-2')
    expect(resolveNudgeBoard('', 'board-2')).toBe('board-2')
    expect(resolveNudgeBoard(null, null)).toBeNull()
    expect(resolveNudgeBoard('', undefined)).toBeNull()
  })
})


describe('visitedNodeId (audit R3)', () => {
  it('only a single card selection counts as visited', () => {
    expect(visitedNodeId(['n:a'])).toBe('a')
    expect(visitedNodeId(['g:g1'])).toBeNull()
    expect(visitedNodeId(['s:s1'])).toBeNull()
    expect(visitedNodeId([])).toBeNull()
    expect(visitedNodeId(['n:a', 'n:b'])).toBeNull()
    expect(visitedNodeId(['ghost:a'])).toBeNull()
    expect(visitedNodeId(['a'])).toBeNull()
  })
})
