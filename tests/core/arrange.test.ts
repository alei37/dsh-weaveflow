import { describe, expect, it } from 'vitest'
import {
  arrangeBoardWithGroups,
  computeBoardLayout,
  DEFAULT_NODE_HEIGHT,
  DEFAULT_NODE_WIDTH,
  type ArrangeBoardInput,
  type ArrangeEdgeInput,
  type ArrangeGroupInput,
  type ArrangeNodeInput,
  type ArrangeResult,
  type BoardGraph,
  type ComputeBoardLayoutOptions,
  type GroupLayout,
  type LayoutData,
  type NodeLayout,
} from '../../packages/core/src'

// Compile-time check: these names must be exported from the core index.
type CoreArrangeExports = [
  ArrangeNodeInput,
  ArrangeEdgeInput,
  ArrangeGroupInput,
  ArrangeBoardInput,
  ArrangeResult,
  ComputeBoardLayoutOptions,
]

const PAD = { left: 24, top: 56, right: 24, bottom: 24 }
const EPS = 1e-6

interface Box {
  x: number
  y: number
  width: number
  height: number
}

function boxesOverlap(a: Box, b: Box): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y
}

function expectNoOverlap(a: Box, b: Box, label: string): void {
  expect(boxesOverlap(a, b), label).toBe(false)
}

function makeGraph(
  nodes: Array<string | { id: string; title?: string }>,
  edges: Array<[string, string] | { from: string; to: string }> = [],
): BoardGraph {
  return {
    schema_version: 1,
    board_id: 'test-board',
    paused: false,
    nodes: nodes.map((node) => (typeof node === 'string' ? { id: node, kind: 'step' } : { id: node.id, kind: 'step', ...(node.title ? { title: node.title } : {}) })),
    edges: edges.map((edge, index) => {
      const [from, to] = Array.isArray(edge) ? edge : [edge.from, edge.to]
      return { id: `e${index}`, from, to }
    }),
  }
}

function layoutNode(partial: Partial<NodeLayout> & { width: number; height: number }): NodeLayout {
  return { x: 0, y: 0, group_id: null, color: null, frozen: false, frozen_by: null, ...partial }
}

function layoutGroup(partial: Partial<GroupLayout> & { id: string }): GroupLayout {
  return {
    label: partial.id,
    x: 0,
    y: 0,
    width: 300,
    height: 200,
    collapsed: false,
    color: null,
    frozen: false,
    frozen_by: null,
    ...partial,
  }
}

function makeLayout(partial: Partial<LayoutData> = {}): LayoutData {
  return {
    schema_version: 1,
    rev: 0,
    viewport: { x: 0, y: 0, zoom: 0.9 },
    groups: [],
    nodes: {},
    notes: [],
    ...partial,
  }
}

function assertNoNodeOverlaps(result: LayoutData): void {
  const entries = Object.entries(result.nodes)
  for (let i = 0; i < entries.length; i += 1) {
    for (let j = i + 1; j < entries.length; j += 1) {
      const [aId, a] = entries[i]!
      const [bId, b] = entries[j]!
      expectNoOverlap(
        { x: a.x, y: a.y, width: a.width ?? DEFAULT_NODE_WIDTH, height: a.height ?? DEFAULT_NODE_HEIGHT },
        { x: b.x, y: b.y, width: b.width ?? DEFAULT_NODE_WIDTH, height: b.height ?? DEFAULT_NODE_HEIGHT },
        `${aId} vs ${bId}`,
      )
    }
  }
}

function assertTopLevelNoOverlaps(result: LayoutData): void {
  const groupIds = new Set(result.groups.map((group) => group.id))
  const top: Array<{ id: string; box: Box }> = []
  for (const group of result.groups) {
    top.push({ id: `group:${group.id}`, box: { x: group.x, y: group.y, width: group.width, height: group.height } })
  }
  for (const [id, node] of Object.entries(result.nodes)) {
    if (node.group_id && groupIds.has(node.group_id)) continue
    top.push({
      id: `node:${id}`,
      box: { x: node.x, y: node.y, width: node.width ?? DEFAULT_NODE_WIDTH, height: node.height ?? DEFAULT_NODE_HEIGHT },
    })
  }
  for (let i = 0; i < top.length; i += 1) {
    for (let j = i + 1; j < top.length; j += 1) {
      expectNoOverlap(top[i]!.box, top[j]!.box, `${top[i]!.id} vs ${top[j]!.id}`)
    }
  }
}

/** Expanded group: every member inside the padded content box and the group tightly fitted to them. */
function expectExpandedGroup(result: LayoutData, groupId: string, memberIds: string[]): void {
  const group = result.groups.find((item) => item.id === groupId)
  expect(group, `group ${groupId} present`).toBeDefined()
  if (!group) return
  const boxes = memberIds.map((id) => {
    const box = result.nodes[id]
    expect(box, `node ${id} present`).toBeDefined()
    return { id, x: box!.x, y: box!.y, width: box!.width ?? DEFAULT_NODE_WIDTH, height: box!.height ?? DEFAULT_NODE_HEIGHT }
  })
  for (const box of boxes) {
    expect(box.x, `${box.id} left padding`).toBeGreaterThanOrEqual(group.x + PAD.left - EPS)
    expect(box.y, `${box.id} top padding`).toBeGreaterThanOrEqual(group.y + PAD.top - EPS)
    expect(box.x + box.width, `${box.id} right padding`).toBeLessThanOrEqual(group.x + group.width - PAD.right + EPS)
    expect(box.y + box.height, `${box.id} bottom padding`).toBeLessThanOrEqual(group.y + group.height - PAD.bottom + EPS)
  }
  const maxRight = Math.max(...boxes.map((box) => box.x + box.width))
  const maxBottom = Math.max(...boxes.map((box) => box.y + box.height))
  expect(group.width).toBe(Math.max(240, maxRight - group.x + PAD.right))
  expect(group.height).toBe(Math.max(140, maxBottom - group.y + PAD.bottom))
}

function expectInsideRect(child: Box, rect: Box, label: string): void {
  expect(child.x, `${label} left`).toBeGreaterThanOrEqual(rect.x - EPS)
  expect(child.y, `${label} top`).toBeGreaterThanOrEqual(rect.y - EPS)
  expect(child.x + child.width, `${label} right`).toBeLessThanOrEqual(rect.x + rect.width + EPS)
  expect(child.y + child.height, `${label} bottom`).toBeLessThanOrEqual(rect.y + rect.height + EPS)
}

function toBox(node: NodeLayout): Box {
  return {
    x: node.x,
    y: node.y,
    width: node.width ?? DEFAULT_NODE_WIDTH,
    height: node.height ?? DEFAULT_NODE_HEIGHT,
  }
}

describe('arrangeBoardWithGroups (core export)', () => {
  it('is importable from the core index with its types and behaves like the grouped arrangement', async () => {
    const input: ArrangeBoardInput = {
      nodes: [
        { id: 'a', width: 120, height: 60 },
        { id: 'b', width: 120, height: 60 },
      ],
      edges: [{ from: 'a', to: 'b' }],
      groups: [{ id: 'g', x: 0, y: 0, width: 300, height: 200, memberIds: ['a'] }],
    }
    const result: ArrangeResult = await arrangeBoardWithGroups(input)
    expect(Object.keys(result.nodes).sort()).toEqual(['a', 'b'])
    expect(Object.keys(result.groups)).toEqual(['g'])
    expect(result.groups.g!.width).toBeGreaterThanOrEqual(240)
    expect(result.groups.g!.height).toBeGreaterThanOrEqual(140)
    // Deterministic for the same input.
    expect(await arrangeBoardWithGroups(input)).toEqual(result)
  })
})

describe('computeBoardLayout', () => {
  it('lays out grouped nodes in tight padded group boxes without overlaps and preserves metadata, notes, viewport and rev', async () => {
    const graph = makeGraph(
      ['a1', 'a2', 'a3', 'b1', 'b2', 'u1'],
      [
        ['a1', 'a2'],
        ['a2', 'a3'],
        ['b1', 'b2'],
        ['a3', 'b1'],
        ['b2', 'u1'],
      ],
    )
    const layout = makeLayout({
      rev: 7,
      viewport: { x: 12.5, y: -3, zoom: 0.77 },
      notes: [
        { id: 'note1', text: 'hello', x: 5, y: 6, width: 220, height: 120, color: '#ffffff', frozen: true },
        { id: 'note2', text: 'world', x: 40, y: 50, width: 180, height: 90, color: null, frozen: false },
      ],
      groups: [
        layoutGroup({
          id: 'g1',
          label: 'Group 1',
          x: 0,
          y: 0,
          width: 300,
          height: 200,
          collapsed: false,
          color: '#123456',
          frozen: true,
          frozen_by: 'bob',
        }),
        layoutGroup({
          id: 'g2',
          label: 'Group 2',
          x: 600,
          y: 0,
          width: 300,
          height: 200,
          collapsed: false,
          color: null,
          frozen: false,
          frozen_by: null,
        }),
      ],
      nodes: {
        a1: layoutNode({ x: 10, y: 10, width: 200, height: 100, group_id: 'g1', color: '#ff0000', frozen: true, frozen_by: 'alice' }),
        a2: layoutNode({ x: 180, y: 10, width: 180, height: 120, group_id: 'g1' }),
        a3: layoutNode({ x: 400, y: 10, width: 220, height: 90, group_id: 'g1', color: '#00ff00' }),
        b1: layoutNode({ x: 620, y: 20, width: 200, height: 100, group_id: 'g2', color: '#0000ff' }),
        b2: layoutNode({ x: 840, y: 20, width: 160, height: 100, group_id: 'g2' }),
        u1: layoutNode({ x: 1000, y: 30, width: 240, height: 110, group_id: null, frozen: true }),
      },
    })
    const before = JSON.stringify({ graph, layout })

    const first = await computeBoardLayout(graph, layout)
    const second = await computeBoardLayout(graph, layout)

    // Deterministic, returns a new object, does not mutate inputs.
    expect(second).toEqual(first)
    expect(JSON.stringify({ graph, layout })).toBe(before)
    expect(first).not.toBe(layout)

    // Every graph node and layout group is present.
    expect(Object.keys(first.nodes).sort()).toEqual(['a1', 'a2', 'a3', 'b1', 'b2', 'u1'])
    expect(first.groups.map((group) => group.id)).toEqual(['g1', 'g2'])

    // Expanded groups fit tightly around their members.
    expectExpandedGroup(first, 'g1', ['a1', 'a2', 'a3'])
    expectExpandedGroup(first, 'g2', ['b1', 'b2'])

    // No node overlaps, no top-level (group vs group / group vs ungrouped node) overlaps.
    assertNoNodeOverlaps(first)
    assertTopLevelNoOverlaps(first)

    // Node dimensions and metadata are preserved.
    expect(first.nodes.a1).toMatchObject({
      width: 200,
      height: 100,
      group_id: 'g1',
      color: '#ff0000',
      frozen: true,
      frozen_by: 'alice',
    })
    expect(first.nodes.a2).toMatchObject({ width: 180, height: 120, group_id: 'g1', color: null, frozen: false, frozen_by: null })
    expect(first.nodes.a3).toMatchObject({ width: 220, height: 90, group_id: 'g1', color: '#00ff00' })
    expect(first.nodes.b1).toMatchObject({ width: 200, height: 100, group_id: 'g2', color: '#0000ff' })
    expect(first.nodes.b2).toMatchObject({ width: 160, height: 100, group_id: 'g2' })
    expect(first.nodes.u1).toMatchObject({ width: 240, height: 110, group_id: null, color: null, frozen: true, frozen_by: null })

    // Group metadata is preserved.
    expect(first.groups[0]).toMatchObject({
      id: 'g1',
      label: 'Group 1',
      collapsed: false,
      color: '#123456',
      frozen: true,
      frozen_by: 'bob',
    })
    expect(first.groups[1]).toMatchObject({
      id: 'g2',
      label: 'Group 2',
      collapsed: false,
      color: null,
      frozen: false,
      frozen_by: null,
    })

    // schema_version, rev, viewport and notes are unchanged.
    expect(first.schema_version).toBe(layout.schema_version)
    expect(first.rev).toBe(7)
    expect(first.viewport).toEqual({ x: 12.5, y: -3, zoom: 0.77 })
    expect(first.notes).toEqual(layout.notes)

    // Positions actually changed from the original layout.
    expect(first.nodes.a1!.x).not.toBe(10)
    expect(first.nodes.b1!.x).not.toBe(620)
  })

  it('preserves collapsed group size and clamped child offsets while the group moves', async () => {
    const graph = makeGraph(
      ['c1', 'c2', 'c3', 'd1', 'd2', 'u'],
      [
        ['c1', 'c2'],
        ['d1', 'd2'],
        ['c2', 'd1'],
        ['d2', 'u'],
      ],
    )
    const layout = makeLayout({
      groups: [
        layoutGroup({
          id: 'g1',
          label: 'Collapsed',
          x: 500,
          y: 100,
          width: 400,
          height: 300,
          collapsed: true,
          color: '#abcdef',
          frozen: true,
          frozen_by: 'carol',
        }),
        layoutGroup({ id: 'g2', label: 'Expanded', x: 0, y: 0, width: 300, height: 200 }),
      ],
      nodes: {
        // Offsets relative to g1 origin (500, 100): (60, 80), (260, 120), far outside.
        c1: layoutNode({ x: 560, y: 180, width: 120, height: 60, group_id: 'g1' }),
        c2: layoutNode({ x: 760, y: 220, width: 140, height: 60, group_id: 'g1' }),
        c3: layoutNode({ x: 1300, y: 700, width: 100, height: 50, group_id: 'g1' }),
        d1: layoutNode({ x: 10, y: 10, width: 180, height: 100, group_id: 'g2' }),
        d2: layoutNode({ x: 220, y: 10, width: 180, height: 100, group_id: 'g2' }),
        u: layoutNode({ x: 900, y: 900, width: 200, height: 100, group_id: null }),
      },
    })

    const result = await computeBoardLayout(graph, layout)
    expect(await computeBoardLayout(graph, layout)).toEqual(result)

    const g1 = result.groups.find((group) => group.id === 'g1')!
    const g2 = result.groups.find((group) => group.id === 'g2')!
    const c1 = result.nodes.c1!
    const c2 = result.nodes.c2!
    const c3 = result.nodes.c3!
    const u = result.nodes.u!

    // Collapsed group keeps its current (above-minimum) size and metadata.
    expect(g1).toMatchObject({ width: 400, height: 300, collapsed: true, label: 'Collapsed', color: '#abcdef', frozen: true, frozen_by: 'carol' })

    // Children keep their original offset from the group origin.
    expect(c1.x - g1.x).toBe(60)
    expect(c1.y - g1.y).toBe(80)
    expect(c2.x - g1.x).toBe(260)
    expect(c2.y - g1.y).toBe(120)
    // Out-of-bounds child is clamped inside the collapsed rect.
    expect(c3.x - g1.x).toBe(300)
    expect(c3.y - g1.y).toBe(250)
    for (const [id, child] of [['c1', c1], ['c2', c2], ['c3', c3]] as const) {
      expectInsideRect(
        { x: child.x, y: child.y, width: child.width!, height: child.height! },
        { x: g1.x, y: g1.y, width: g1.width, height: g1.height },
        id,
      )
    }
    // Group id metadata preserved for collapsed children too.
    expect(c1.group_id).toBe('g1')
    expect(c3.group_id).toBe('g1')

    // The group moved to the arranged origin; children travelled with it.
    expect(g1.x).not.toBe(500)
    expect(g1.y).not.toBe(100)
    expect(c1.x).toBeLessThan(c2.x)
    expect(c2.x).toBeLessThan(c3.x)
    expect(c1.y).toBeLessThan(c2.y)
    expect(c2.y).toBeLessThan(c3.y)

    // The other group expands normally and top-level boxes do not overlap.
    expectExpandedGroup(result, 'g2', ['d1', 'd2'])
    expect(g2.width).toBeGreaterThan(0)
    assertNoNodeOverlaps(result)
    expectNoOverlap(g1, g2, 'g1 vs g2')
    expectNoOverlap(g1, { x: u.x, y: u.y, width: u.width!, height: u.height! }, 'g1 vs u')
    expectNoOverlap(g2, { x: u.x, y: u.y, width: u.width!, height: u.height! }, 'g2 vs u')
  })

  it('uses default sizes for missing/invalid layout geometry, places nodes without layout and drops stale layout nodes', async () => {
    const graph = makeGraph(
      ['sized', 'missing', 'bad-size', 'bad-group'],
      [
        ['missing', 'sized'],
        ['bad-size', 'missing'],
        ['bad-group', 'bad-size'],
      ],
    )
    const layout = makeLayout({
      rev: 3,
      viewport: { x: -10, y: 20, zoom: 0.5 },
      notes: [{ id: 'n1', text: 'note', x: 1, y: 2, width: 220, height: 120, color: '#ffffff', frozen: false }],
      groups: [
        layoutGroup({
          id: 'empty',
          label: 'Empty Group',
          x: 0,
          y: 0,
          width: 320,
          height: 200,
          color: '#eeeeee',
          frozen: true,
        }),
      ],
      nodes: {
        sized: layoutNode({ x: 10, y: 20, width: 300, height: 150, color: '#abcabc' }),
        'bad-size': layoutNode({ x: 5, y: 5, width: 0, height: -10, color: '#defdef', frozen: true }),
        'bad-group': layoutNode({ x: 30, y: 40, width: 180, height: 90, group_id: 'ghost', frozen_by: 'carol' }),
        stale: layoutNode({ x: 100, y: 100, width: 200, height: 100, group_id: 'empty' }),
      },
    })

    const result = await computeBoardLayout(graph, layout)
    expect(await computeBoardLayout(graph, layout)).toEqual(result)

    // Stale layout nodes are dropped; every graph node is present.
    expect(Object.keys(result.nodes).sort()).toEqual(['bad-group', 'bad-size', 'missing', 'sized'])

    // Node without layout is placed with defaults and default metadata.
    const missing = result.nodes.missing!
    expect(missing.width).toBe(DEFAULT_NODE_WIDTH)
    expect(missing.height).toBe(DEFAULT_NODE_HEIGHT)
    expect(Number.isFinite(missing.x)).toBe(true)
    expect(Number.isFinite(missing.y)).toBe(true)
    expect(missing).toMatchObject({ group_id: null, color: null, frozen: false, frozen_by: null })

    // Invalid sizes fall back to defaults while other metadata is preserved.
    expect(result.nodes['bad-size']).toMatchObject({
      width: DEFAULT_NODE_WIDTH,
      height: DEFAULT_NODE_HEIGHT,
      color: '#defdef',
      frozen: true,
    })
    // Valid size and metadata are kept.
    expect(result.nodes.sized).toMatchObject({ width: 300, height: 150, color: '#abcabc' })
    // Dangling group reference becomes null; other metadata is preserved.
    expect(result.nodes['bad-group']).toMatchObject({
      width: 180,
      height: 90,
      group_id: null,
      frozen_by: 'carol',
    })

    // The empty layout group is preserved with its size and metadata.
    expect(result.groups).toHaveLength(1)
    const emptyGroup = result.groups[0]!
    expect(emptyGroup).toMatchObject({
      id: 'empty',
      label: 'Empty Group',
      width: 320,
      height: 200,
      color: '#eeeeee',
      frozen: true,
      collapsed: false,
    })
    expect(Number.isFinite(emptyGroup.x)).toBe(true)
    expect(Number.isFinite(emptyGroup.y)).toBe(true)

    // No overlaps, including the empty group vs ungrouped nodes.
    assertNoNodeOverlaps(result)
    assertTopLevelNoOverlaps(result)

    // Unchanged fields preserved.
    expect(result.schema_version).toBe(1)
    expect(result.rev).toBe(3)
    expect(result.viewport).toEqual({ x: -10, y: 20, zoom: 0.5 })
    expect(result.notes).toEqual(layout.notes)
  })

  it('keeps cross-group edges from causing overlaps for RIGHT and DOWN layouts', async () => {
    const graph = makeGraph(
      ['a1', 'a2', 'b1', 'b2', 'c1', 'c2', 'u1', 'u2'],
      [
        ['a1', 'b1'],
        ['b1', 'c1'],
        ['c1', 'a2'],
        ['a2', 'b2'],
        ['b2', 'c2'],
        ['c2', 'u1'],
        ['u1', 'u2'],
        ['u2', 'a1'],
        ['a1', 'b1'], // duplicate
        ['b1', 'b1'], // self edge
        ['ghost', 'a1'], // unknown endpoint
      ],
    )
    const layout = makeLayout({
      groups: [
        layoutGroup({ id: 'g1', label: 'G1', x: 0, y: 0, width: 300, height: 200, color: '#111111' }),
        layoutGroup({ id: 'g2', label: 'G2', x: 400, y: 0, width: 300, height: 200, color: '#222222' }),
        layoutGroup({ id: 'g3', label: 'G3', x: 800, y: 0, width: 300, height: 200, collapsed: true, color: '#333333', frozen_by: 'dave' }),
      ],
      nodes: {
        a1: layoutNode({ x: 10, y: 10, width: 180, height: 90, group_id: 'g1' }),
        a2: layoutNode({ x: 230, y: 10, width: 170, height: 100, group_id: 'g1' }),
        b1: layoutNode({ x: 410, y: 10, width: 180, height: 90, group_id: 'g2' }),
        b2: layoutNode({ x: 630, y: 10, width: 160, height: 110, group_id: 'g2' }),
        c1: layoutNode({ x: 820, y: 20, width: 120, height: 60, group_id: 'g3' }),
        c2: layoutNode({ x: 960, y: 40, width: 120, height: 60, group_id: 'g3' }),
        u1: layoutNode({ x: 1200, y: 20, width: 200, height: 100, group_id: null }),
        u2: layoutNode({ x: 1450, y: 20, width: 200, height: 100, group_id: null }),
      },
    })

    const right = await computeBoardLayout(graph, layout)
    const rightExplicit = await computeBoardLayout(graph, layout, { direction: 'RIGHT' })
    const down = await computeBoardLayout(graph, layout, { direction: 'DOWN' })

    // Default direction is RIGHT; deterministic.
    expect(right).toEqual(rightExplicit)
    expect(await computeBoardLayout(graph, layout, { direction: 'DOWN' })).toEqual(down)

    for (const [label, result] of [['RIGHT', right], ['DOWN', down]] as const) {
      expect(Object.keys(result.nodes).sort(), label).toEqual(['a1', 'a2', 'b1', 'b2', 'c1', 'c2', 'u1', 'u2'])
      expect(result.groups.map((group) => group.id), label).toEqual(['g1', 'g2', 'g3'])
      expectExpandedGroup(result, 'g1', ['a1', 'a2'])
      expectExpandedGroup(result, 'g2', ['b1', 'b2'])
      // Collapsed g3 keeps its size and metadata.
      const g3 = result.groups.find((group) => group.id === 'g3')!
      expect(g3, label).toMatchObject({ width: 300, height: 200, collapsed: true, color: '#333333', frozen_by: 'dave' })
      assertNoNodeOverlaps(result)
      assertTopLevelNoOverlaps(result)
      // Every child stays inside its group, ungrouped nodes are outside groups.
      const g1 = result.groups.find((group) => group.id === 'g1')!
      const g2 = result.groups.find((group) => group.id === 'g2')!
      expectInsideRect(toBox(result.nodes.a1!), { x: g1.x + PAD.left, y: g1.y + PAD.top, width: g1.width - PAD.left - PAD.right, height: g1.height - PAD.top - PAD.bottom }, `${label} a1`)
      expectInsideRect(toBox(result.nodes.b2!), { x: g2.x + PAD.left, y: g2.y + PAD.top, width: g2.width - PAD.left - PAD.right, height: g2.height - PAD.top - PAD.bottom }, `${label} b2`)
      expectInsideRect(toBox(result.nodes.c1!), g3, `${label} c1`)
      expectInsideRect(toBox(result.nodes.c2!), g3, `${label} c2`)
      expect(result.nodes.u1!.group_id).toBeNull()
      expect(result.nodes.u2!.group_id).toBeNull()
    }

    // The direction option is honored (RIGHT and DOWN produce different layouts).
    expect(right).not.toEqual(down)
    // The ungrouped chain u1 -> u2 advances along the main axis of each direction.
    expect(right.nodes.u2!.x).toBeGreaterThan(right.nodes.u1!.x)
    expect(down.nodes.u2!.y).toBeGreaterThan(down.nodes.u1!.y)
  })

  it('deduplicates graph node ids and skips invalid ids', async () => {
    const graph: BoardGraph = {
      schema_version: 1,
      board_id: 'dups',
      paused: false,
      nodes: [
        { id: 'a', kind: 'step' },
        { id: 'a', kind: 'step' },
        { id: '', kind: 'step' },
      ],
      edges: [{ id: 'e0', from: 'a', to: 'a' }],
    }
    const layout = makeLayout({
      nodes: {
        a: layoutNode({ x: 1, y: 2, width: 200, height: 100, color: '#123123' }),
        '': layoutNode({ width: 50, height: 50 }),
      },
    })
    const result = await computeBoardLayout(graph, layout, { direction: 'LEFT' as ComputeBoardLayoutOptions['direction'] })
    expect(Object.keys(result.nodes)).toEqual(['a'])
    expect(result.nodes.a).toMatchObject({ width: 200, height: 100, color: '#123123', group_id: null })
    expect(Number.isFinite(result.nodes.a!.x)).toBe(true)
    expect(Number.isFinite(result.nodes.a!.y)).toBe(true)
    // Invalid direction falls back to RIGHT (single node at the top-left origin).
    expect(result.nodes.a!.x).toBe(40)
    expect(result.nodes.a!.y).toBe(40)
  })

  it('handles an empty graph while preserving groups, notes, viewport and rev', async () => {
    const graph = makeGraph([])
    const layout = makeLayout({
      rev: 9,
      viewport: { x: 1, y: 2, zoom: 0.8 },
      notes: [{ id: 'n1', text: 'sticky', x: 3, y: 4, width: 220, height: 120, color: '#ffffff', frozen: true }],
      groups: [layoutGroup({ id: 'g', label: 'G', x: 100, y: 100, width: 320, height: 200, color: '#456456' })],
      nodes: { stale: layoutNode({ x: 0, y: 0, width: 200, height: 100, group_id: 'g' }) },
    })
    const result = await computeBoardLayout(graph, layout)
    expect(result.nodes).toEqual({})
    expect(result.groups).toHaveLength(1)
    expect(result.groups[0]).toMatchObject({ id: 'g', label: 'G', width: 320, height: 200, color: '#456456' })
    expect(result.groups[0]!.x).toBe(40)
    expect(result.groups[0]!.y).toBe(40)
    expect(result.schema_version).toBe(1)
    expect(result.rev).toBe(9)
    expect(result.viewport).toEqual({ x: 1, y: 2, zoom: 0.8 })
    expect(result.notes).toEqual(layout.notes)
  })
})
