import { describe, expect, it } from 'vitest'
import {
  arrangeBoardWithGroups,
  type ArrangeBoardInput,
  type ArrangeNodeInput,
  type ArrangeResult,
} from '../../packages/web-ui/src/layout'

const PAD = { left: 24, top: 56, right: 24, bottom: 24 }
const EPS = 1e-6

interface Box {
  x: number
  y: number
  width: number
  height: number
}

function node(id: string, width: number, height: number, x?: number, y?: number): ArrangeNodeInput {
  return x === undefined || y === undefined ? { id, width, height } : { id, width, height, x, y }
}

function overlaps(a: Box, b: Box): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y
}

function expectNoOverlap(a: Box, b: Box, label: string): void {
  expect(overlaps(a, b), label).toBe(false)
}

/**
 * Verifies a group is an expanded compound container:
 * - every member stays inside the padded content box (left/right 24, top 56, bottom 24);
 * - the group is fitted tightly to its children plus padding (min 240x140).
 */
function expectExpandedGroup(result: ArrangeResult, groupId: string, memberIds: string[]): void {
  const group = result.groups[groupId]
  expect(group, `group ${groupId} present`).toBeDefined()
  if (!group) return
  const boxes = memberIds.map((id) => {
    const box = result.nodes[id]
    expect(box, `node ${id} present`).toBeDefined()
    return { id, x: box!.x, y: box!.y, width: box!.width, height: box!.height }
  })
  for (const box of boxes) {
    expect(box.x, `${box.id} left padding`).toBeGreaterThanOrEqual(group.x + PAD.left - EPS)
    expect(box.y, `${box.id} top padding`).toBeGreaterThanOrEqual(group.y + PAD.top - EPS)
    expect(box.x + box.width, `${box.id} right padding`).toBeLessThanOrEqual(
      group.x + group.width - PAD.right + EPS,
    )
    expect(box.y + box.height, `${box.id} bottom padding`).toBeLessThanOrEqual(
      group.y + group.height - PAD.bottom + EPS,
    )
  }
  const maxRight = Math.max(...boxes.map((box) => box.x + box.width))
  const maxBottom = Math.max(...boxes.map((box) => box.y + box.height))
  // Tight fit: width/height are exactly content + padding (unless the 240x140 floor wins).
  expect(group.width).toBe(Math.max(240, maxRight - group.x + PAD.right))
  expect(group.height).toBe(Math.max(140, maxBottom - group.y + PAD.bottom))
}

function expectInsideRect(child: Box, rect: Box, label: string): void {
  expect(child.x, `${label} left`).toBeGreaterThanOrEqual(rect.x - EPS)
  expect(child.y, `${label} top`).toBeGreaterThanOrEqual(rect.y - EPS)
  expect(child.x + child.width, `${label} right`).toBeLessThanOrEqual(rect.x + rect.width + EPS)
  expect(child.y + child.height, `${label} bottom`).toBeLessThanOrEqual(rect.y + rect.height + EPS)
}

describe('arrangeBoardWithGroups', () => {
  it('lays out expanded groups with tight padded containment, mapped cross-group edges and no overlaps', async () => {
    const input: ArrangeBoardInput = {
      nodes: [
        node('a1', 200, 100),
        node('a2', 180, 120),
        node('a3', 220, 90),
        node('b1', 200, 100),
        node('b2', 160, 100),
        node('u1', 240, 110),
      ],
      edges: [
        { from: 'a1', to: 'a2' },
        { from: 'a2', to: 'a3' },
        { from: 'b1', to: 'b2' },
        { from: 'a3', to: 'b1' }, // cross-group
        { from: 'b2', to: 'u1' }, // group -> ungrouped
        { from: 'a1', to: 'u1' }, // group -> ungrouped
        { from: 'a3', to: 'b1' }, // duplicate cross-group
        { from: 'a2', to: 'a2' }, // self edge
        { from: 'ghost', to: 'a1' }, // unknown endpoint
      ],
      groups: [
        { id: 'g1', x: 0, y: 0, width: 300, height: 200, memberIds: ['a1', 'a2', 'a3'] },
        // 'a3' is already claimed by g1; 'missing' is unknown; the rest is ignored.
        { id: 'g2', x: 600, y: 0, width: 300, height: 200, memberIds: ['b1', 'b2', 'a3', 'missing'] },
      ],
    }
    const before = JSON.stringify(input)
    const first = await arrangeBoardWithGroups(input)
    const second = await arrangeBoardWithGroups(input)

    // Deterministic for identical input and inputs are not mutated.
    expect(second).toEqual(first)
    expect(JSON.stringify(input)).toBe(before)

    // Every node and group is present with its input dimensions.
    expect(Object.keys(first.nodes).sort()).toEqual(['a1', 'a2', 'a3', 'b1', 'b2', 'u1'])
    expect(Object.keys(first.groups).sort()).toEqual(['g1', 'g2'])
    for (const spec of input.nodes) {
      expect(first.nodes[spec.id]!.width).toBe(spec.width)
      expect(first.nodes[spec.id]!.height).toBe(spec.height)
    }

    // First claiming group wins: a3 stays inside g1, g2 fits only b1/b2.
    expectExpandedGroup(first, 'g1', ['a1', 'a2', 'a3'])
    expectExpandedGroup(first, 'g2', ['b1', 'b2'])
    const a3 = first.nodes.a3!
    const g2 = first.groups.g2!
    expect(a3.x >= g2.x && a3.x + a3.width <= g2.x + g2.width && a3.y >= g2.y && a3.y + a3.height <= g2.y + g2.height).toBe(false)

    // Top-level entities never overlap each other.
    const g1 = first.groups.g1!
    const u1 = first.nodes.u1!
    expectNoOverlap(g1, g2, 'g1 vs g2')
    expectNoOverlap(g1, u1, 'g1 vs u1')
    expectNoOverlap(g2, u1, 'g2 vs u1')

    // Outer margin starts at ~40,40.
    expect(Math.min(g1.x, g2.x, u1.x)).toBe(40)
    expect(Math.min(g1.y, g2.y, u1.y)).toBe(40)

    // Cross-group edges drive the top-level order for direction RIGHT.
    expect(g2.x).toBeGreaterThan(g1.x)
    expect(u1.x).toBeGreaterThan(g2.x)
  })

  it('keeps collapsed group size, preserves clamped relative child offsets and moves the group', async () => {
    const input: ArrangeBoardInput = {
      nodes: [
        // Original absolute positions relative to g1 origin (500, 100).
        node('c1', 120, 60, 560, 180),
        node('c2', 140, 60, 760, 220),
        node('c3', 100, 50, 1300, 700), // far outside: clamped inside the collapsed rect
        node('d1', 180, 100),
        node('d2', 180, 100),
        node('u', 200, 100),
      ],
      edges: [
        { from: 'c1', to: 'c2' },
        { from: 'd1', to: 'd2' },
        { from: 'c2', to: 'd1' },
        { from: 'd2', to: 'u' },
      ],
      groups: [
        { id: 'g1', x: 500, y: 100, width: 400, height: 300, collapsed: true, memberIds: ['c1', 'c2', 'c3'] },
        { id: 'g2', x: 0, y: 0, width: 300, height: 200, memberIds: ['d1', 'd2'] },
      ],
    }
    const first = await arrangeBoardWithGroups(input)
    const second = await arrangeBoardWithGroups(input)
    expect(second).toEqual(first)

    expect(Object.keys(first.nodes).sort()).toEqual(['c1', 'c2', 'c3', 'd1', 'd2', 'u'])
    expect(Object.keys(first.groups).sort()).toEqual(['g1', 'g2'])

    // Collapsed group keeps its larger current dimensions.
    const g1 = first.groups.g1!
    expect(g1.width).toBe(400)
    expect(g1.height).toBe(300)

    const c1 = first.nodes.c1!
    const c2 = first.nodes.c2!
    const c3 = first.nodes.c3!
    // Fitting children keep their offset relative to the original group origin.
    expect(c1.x - g1.x).toBe(60)
    expect(c1.y - g1.y).toBe(80)
    expect(c2.x - g1.x).toBe(260)
    expect(c2.y - g1.y).toBe(120)
    // Out-of-bounds child is clamped inside the collapsed rect (400x300).
    expect(c3.x - g1.x).toBe(300)
    expect(c3.y - g1.y).toBe(250)
    for (const child of [c1, c2, c3]) expectInsideRect(child, g1, 'collapsed child')

    // Relative ordering is preserved and the children travel with the group.
    expect(c1.x).toBeLessThan(c2.x)
    expect(c1.y).toBeLessThan(c2.y)
    expect(c2.x).toBeLessThan(c3.x)
    expect(c2.y).toBeLessThan(c3.y)
    expect(g1.x).not.toBe(500)

    // Other group expands normally and no top-level boxes overlap.
    expectExpandedGroup(first, 'g2', ['d1', 'd2'])
    const g2 = first.groups.g2!
    const u = first.nodes.u!
    expectNoOverlap(g1, g2, 'g1 vs g2')
    expectNoOverlap(g1, u, 'g1 vs u')
    expectNoOverlap(g2, u, 'g2 vs u')
  })

  it('keeps collapsed children deterministic and inside even without original coordinates', async () => {
    const input: ArrangeBoardInput = {
      nodes: [node('c1', 120, 60), node('c2', 100, 50)],
      edges: [],
      groups: [{ id: 'g1', x: 0, y: 0, width: 400, height: 300, collapsed: true, memberIds: ['c1', 'c2'] }],
    }
    const first = await arrangeBoardWithGroups(input)
    const second = await arrangeBoardWithGroups(input)
    expect(second).toEqual(first)
    const g1 = first.groups.g1!
    expect(g1.width).toBe(400)
    expect(g1.height).toBe(300)
    const c1 = first.nodes.c1!
    const c2 = first.nodes.c2!
    expectInsideRect(c1, g1, 'c1')
    expectInsideRect(c2, g1, 'c2')
    expect(c1.x).toBeLessThan(c2.x)
  })

  it('preserves empty groups with current size (min 240x140) as top-level entities', async () => {
    const input: ArrangeBoardInput = {
      nodes: [node('n', 220, 100)],
      edges: [],
      groups: [
        { id: 'emptyExpanded', x: 10, y: 10, width: 320, height: 200, memberIds: [] },
        { id: 'emptyCollapsed', x: 50, y: 50, width: 100, height: 80, collapsed: true, memberIds: ['ghost'] },
      ],
    }
    const first = await arrangeBoardWithGroups(input)
    const second = await arrangeBoardWithGroups(input)
    expect(second).toEqual(first)

    expect(Object.keys(first.nodes)).toEqual(['n'])
    expect(Object.keys(first.groups).sort()).toEqual(['emptyCollapsed', 'emptyExpanded'])

    const emptyExpanded = first.groups.emptyExpanded!
    const emptyCollapsed = first.groups.emptyCollapsed!
    expect(emptyExpanded.width).toBe(320)
    expect(emptyExpanded.height).toBe(200)
    // Unknown member ids are ignored; current dims below the floor become 240x140.
    expect(emptyCollapsed.width).toBe(240)
    expect(emptyCollapsed.height).toBe(140)

    const n = first.nodes.n!
    expectNoOverlap(emptyExpanded, emptyCollapsed, 'emptyExpanded vs emptyCollapsed')
    expectNoOverlap(emptyExpanded, n, 'emptyExpanded vs n')
    expectNoOverlap(emptyCollapsed, n, 'emptyCollapsed vs n')
  })
})
