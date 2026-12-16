import { describe, expect, it } from 'vitest'
import {
  fitGroupRect,
  findGroupAtPoint,
  GROUP_PADDING,
  groupContainsPoint,
  resolveCardGroupDrop,
  tightGroupRect,
  type GroupRect,
  type RectLike,
} from '../../packages/web-ui/src/grouping'

function group(id: string, x: number, y: number, width: number, height: number, collapsed?: boolean): GroupRect {
  return collapsed === undefined ? { id, x, y, width, height } : { id, x, y, width, height, collapsed }
}

describe('GROUP_PADDING', () => {
  it('exposes the default padding with header space on top', () => {
    expect(GROUP_PADDING).toEqual({ left: 24, right: 24, top: 56, bottom: 24 })
  })
})

describe('groupContainsPoint', () => {
  const box = group('g', 100, 200, 300, 150)

  it('accepts points inside the rectangle', () => {
    expect(groupContainsPoint(box, { x: 250, y: 275 })).toBe(true)
  })

  it('treats all four edges and corners as inclusive', () => {
    expect(groupContainsPoint(box, { x: 100, y: 200 })).toBe(true) // top-left
    expect(groupContainsPoint(box, { x: 400, y: 200 })).toBe(true) // top-right
    expect(groupContainsPoint(box, { x: 100, y: 350 })).toBe(true) // bottom-left
    expect(groupContainsPoint(box, { x: 400, y: 350 })).toBe(true) // bottom-right
    expect(groupContainsPoint(box, { x: 100, y: 275 })).toBe(true) // left edge
    expect(groupContainsPoint(box, { x: 400, y: 275 })).toBe(true) // right edge
    expect(groupContainsPoint(box, { x: 250, y: 200 })).toBe(true) // top edge
    expect(groupContainsPoint(box, { x: 250, y: 350 })).toBe(true) // bottom edge
  })

  it('rejects points outside any edge', () => {
    expect(groupContainsPoint(box, { x: 99.9, y: 275 })).toBe(false)
    expect(groupContainsPoint(box, { x: 400.1, y: 275 })).toBe(false)
    expect(groupContainsPoint(box, { x: 250, y: 199.9 })).toBe(false)
    expect(groupContainsPoint(box, { x: 250, y: 350.1 })).toBe(false)
  })
})

describe('findGroupAtPoint', () => {
  it('returns the id of the group containing the point', () => {
    const groups = [group('a', 0, 0, 100, 100), group('b', 200, 0, 100, 100)]
    expect(findGroupAtPoint({ x: 50, y: 50 }, groups)).toBe('a')
    expect(findGroupAtPoint({ x: 250, y: 50 }, groups)).toBe('b')
  })

  it('returns null when no group contains the point', () => {
    expect(findGroupAtPoint({ x: 500, y: 500 }, [group('a', 0, 0, 100, 100)])).toBeNull()
    expect(findGroupAtPoint({ x: 0, y: 0 }, [])).toBeNull()
  })

  it('ignores collapsed groups even when the point is inside them', () => {
    const collapsed = group('collapsed', 0, 0, 400, 400, true)
    const open = group('open', 400, 300, 200, 200)
    expect(findGroupAtPoint({ x: 50, y: 50 }, [collapsed])).toBeNull()
    // Point shared by collapsed and open groups resolves to the open one.
    expect(findGroupAtPoint({ x: 450, y: 350 }, [collapsed, open])).toBe('open')
    expect(findGroupAtPoint({ x: 450, y: 350 }, [open, collapsed])).toBe('open')
  })

  it('prefers the smallest-area group when groups overlap', () => {
    const big = group('big', 0, 0, 800, 600)
    const small = group('small', 100, 100, 200, 150)
    expect(findGroupAtPoint({ x: 150, y: 150 }, [big, small])).toBe('small')
    expect(findGroupAtPoint({ x: 150, y: 150 }, [small, big])).toBe('small')
    // Outside the small group but inside the big one.
    expect(findGroupAtPoint({ x: 700, y: 500 }, [big, small])).toBe('big')
  })

  it('breaks equal-area ties deterministically by id ascending regardless of order', () => {
    const b = group('b', 0, 0, 100, 100)
    const a = group('a', 50, 50, 100, 100)
    expect(findGroupAtPoint({ x: 75, y: 75 }, [b, a])).toBe('a')
    expect(findGroupAtPoint({ x: 75, y: 75 }, [a, b])).toBe('a')
  })

  it('uses inclusive boundaries when hit-testing', () => {
    const groups = [group('a', 0, 0, 100, 100)]
    expect(findGroupAtPoint({ x: 0, y: 0 }, groups)).toBe('a')
    expect(findGroupAtPoint({ x: 100, y: 100 }, groups)).toBe('a')
    expect(findGroupAtPoint({ x: 100.0001, y: 50 }, groups)).toBeNull()
  })
})

describe('resolveCardGroupDrop', () => {
  const groups = [
    group('left', 0, 0, 200, 200),
    group('right', 400, 0, 200, 200),
    group('folded', 800, 0, 200, 200, true),
  ]

  it('moves a card into a group when its center lands inside another group', () => {
    expect(resolveCardGroupDrop({ cardCenter: { x: 450, y: 100 }, currentGroupId: 'left', groups })).toEqual({
      groupId: 'right',
      changed: true,
    })
  })

  it('reports no change when dropping back into the current group', () => {
    expect(resolveCardGroupDrop({ cardCenter: { x: 150, y: 150 }, currentGroupId: 'left', groups })).toEqual({
      groupId: 'left',
      changed: false,
    })
  })

  it('detects leaving a group onto empty canvas', () => {
    expect(resolveCardGroupDrop({ cardCenter: { x: 300, y: 300 }, currentGroupId: 'left', groups })).toEqual({
      groupId: null,
      changed: true,
    })
  })

  it('reports no change when dropping on empty canvas from no group', () => {
    expect(resolveCardGroupDrop({ cardCenter: { x: 300, y: 300 }, currentGroupId: null, groups })).toEqual({
      groupId: null,
      changed: false,
    })
  })

  it('treats a collapsed group as outside, so leaving into a collapsed group changes', () => {
    expect(resolveCardGroupDrop({ cardCenter: { x: 850, y: 100 }, currentGroupId: 'left', groups })).toEqual({
      groupId: null,
      changed: true,
    })
    expect(resolveCardGroupDrop({ cardCenter: { x: 850, y: 100 }, currentGroupId: null, groups })).toEqual({
      groupId: null,
      changed: false,
    })
  })

  it('treats an inclusive boundary center as inside the group', () => {
    expect(resolveCardGroupDrop({ cardCenter: { x: 200, y: 200 }, currentGroupId: null, groups })).toEqual({
      groupId: 'left',
      changed: true,
    })
  })

  it('enters the smallest overlapping group', () => {
    const nested = [group('outer', 0, 0, 500, 500), group('inner', 100, 100, 100, 100)]
    expect(resolveCardGroupDrop({ cardCenter: { x: 150, y: 150 }, currentGroupId: 'outer', groups: nested })).toEqual({
      groupId: 'inner',
      changed: true,
    })
  })
})

describe('fitGroupRect', () => {
  const current: RectLike = { x: 0, y: 0, width: 200, height: 200 }

  it('expands on the right side, honoring right padding', () => {
    const member: RectLike = { x: 250, y: 100, width: 50, height: 40 }
    expect(fitGroupRect(current, [member])).toEqual({
      x: 0,
      y: 0,
      width: 324,
      height: 200,
      changed: true,
    })
  })

  it('expands on the left side, honoring left padding', () => {
    const member: RectLike = { x: -100, y: 100, width: 40, height: 40 }
    expect(fitGroupRect(current, [member])).toEqual({
      x: -124,
      y: 0,
      width: 324,
      height: 200,
      changed: true,
    })
  })

  it('expands on the top side, honoring top padding of 56', () => {
    const member: RectLike = { x: 100, y: -100, width: 40, height: 40 }
    // Padded member top = -100 - 56 = -156, so the group grows up by 156.
    expect(fitGroupRect(current, [member])).toEqual({
      x: 0,
      y: -156,
      width: 200,
      height: 356,
      changed: true,
    })
  })

  it('expands on the bottom side, honoring bottom padding', () => {
    const member: RectLike = { x: 100, y: 250, width: 40, height: 40 }
    expect(fitGroupRect(current, [member])).toEqual({
      x: 0,
      y: 0,
      width: 200,
      height: 314,
      changed: true,
    })
  })

  it('grows all four sides at once around multiple members', () => {
    const members: RectLike[] = [
      { x: -100, y: 100, width: 40, height: 40 },
      { x: 250, y: 100, width: 40, height: 40 },
      { x: 100, y: 250, width: 40, height: 40 },
      { x: 100, y: -100, width: 40, height: 40 },
    ]
    expect(fitGroupRect(current, members)).toEqual({
      x: -124,
      y: -156,
      width: 438,
      height: 470,
      changed: true,
    })
  })

  it('never shrinks when growOnly is true (default) and members fit inside', () => {
    const big: RectLike = { x: 0, y: 0, width: 400, height: 300 }
    const member: RectLike = { x: 100, y: 100, width: 80, height: 40 }
    expect(fitGroupRect(big, [member])).toEqual({
      x: 0,
      y: 0,
      width: 400,
      height: 300,
      changed: false,
    })
  })

  it('keeps the current bounds that stick out when growing toward a member', () => {
    const big: RectLike = { x: 0, y: 0, width: 400, height: 300 }
    const member: RectLike = { x: -100, y: 100, width: 40, height: 40 }
    expect(fitGroupRect(big, [member], { growOnly: true })).toEqual({
      x: -124,
      y: 0,
      width: 524,
      height: 300,
      changed: true,
    })
  })

  it('returns tight member bounds + padding when growOnly is false, shrinking the current rect', () => {
    const big: RectLike = { x: 0, y: 0, width: 400, height: 300 }
    const member: RectLike = { x: 100, y: 100, width: 80, height: 40 }
    expect(fitGroupRect(big, [member], { growOnly: false })).toEqual({
      x: 76,
      y: 44,
      width: 128,
      height: 120,
      changed: true,
    })
  })

  it('returns current unchanged when there are no members (either mode)', () => {
    const fractional: RectLike = { x: 10.25, y: 20.5, width: 300.75, height: 180.5 }
    expect(fitGroupRect(fractional, [])).toEqual({ ...fractional, changed: false })
    expect(fitGroupRect(fractional, [], { growOnly: false })).toEqual({ ...fractional, changed: false })
  })

  it('merges partial padding overrides with GROUP_PADDING', () => {
    const member: RectLike = { x: 100, y: 100, width: 80, height: 40 }
    // Only top is overridden: left/right stay 24 and bottom stays 24.
    expect(fitGroupRect(current, [member], { growOnly: false, padding: { top: 10 } })).toEqual({
      x: 76,
      y: 90,
      width: 128,
      height: 74,
      changed: true,
    })
  })

  it('rounds changed bounds to integers', () => {
    const tiny: RectLike = { x: 0, y: 0, width: 10, height: 10 }
    const member: RectLike = { x: 100.6, y: 200.4, width: 50.3, height: 30.2 }
    expect(fitGroupRect(tiny, [member], { growOnly: false })).toEqual({
      x: 77,
      y: 144,
      width: 98,
      height: 110,
      changed: true,
    })
  })

  it('applies the 0.5 changed threshold and returns original values when unchanged', () => {
    // Padded bounds are (0.4, 0, 100, 100): only x differs by 0.4 (<= 0.5).
    const near: RectLike = { x: 24.4, y: 56, width: 52, height: 20 }
    const base: RectLike = { x: 0, y: 0, width: 100, height: 100 }
    expect(fitGroupRect(base, [near], { growOnly: false })).toEqual({ ...base, changed: false })

    // Padded bounds are (0.6, 0, 100, 100): x differs by 0.6 (> 0.5) -> changed, rounded.
    const far: RectLike = { x: 24.6, y: 56, width: 52, height: 20 }
    expect(fitGroupRect(base, [far], { growOnly: false })).toEqual({
      x: 1,
      y: 0,
      width: 100,
      height: 100,
      changed: true,
    })
  })

  it('preserves original fractional current values when unchanged', () => {
    const fractionalBase: RectLike = { x: 0.25, y: 0.25, width: 100.4, height: 100.4 }
    // Padded bounds differ from fractionalBase by well under 0.5.
    const member: RectLike = { x: 24.2, y: 56.2, width: 52.2, height: 20.2 }
    expect(fitGroupRect(fractionalBase, [member], { growOnly: false })).toEqual({
      ...fractionalBase,
      changed: false,
    })
  })

  it('returns tight padded bounds around multiple members when growOnly is false', () => {
    const members: RectLike[] = [
      { x: 100, y: 100, width: 100, height: 100 },
      { x: 400, y: 300, width: 100, height: 100 },
    ]
    expect(fitGroupRect(current, members, { growOnly: false })).toEqual({
      x: 76,
      y: 44,
      width: 448,
      height: 380,
      changed: true,
    })
  })
})

describe('tightGroupRect', () => {
  it('returns null when there are no members', () => {
    expect(tightGroupRect([])).toBeNull()
  })

  it('returns tight bounds around members with padding', () => {
    const members: RectLike[] = [
      { x: 100, y: 100, width: 200, height: 200 },
      { x: 400, y: 300, width: 100, height: 100 },
    ]
    expect(tightGroupRect(members)).toEqual({
      x: 76,
      y: 44,
      width: 448,
      height: 380,
    })
  })

  it('enforces the default minimum size of 240x140 with top-left anchored', () => {
    // Padded bounds: x=-24, y=-56, width=58, height=90 -> grows right/down.
    expect(tightGroupRect([{ x: 0, y: 0, width: 10, height: 10 }])).toEqual({
      x: -24,
      y: -56,
      width: 240,
      height: 140,
    })
  })

  it('applies min width and min height independently', () => {
    const wide = tightGroupRect([{ x: 0, y: 0, width: 300, height: 10 }])
    expect(wide).toEqual({ x: -24, y: -56, width: 348, height: 140 })

    const tall = tightGroupRect([{ x: 0, y: 0, width: 10, height: 200 }])
    expect(tall).toEqual({ x: -24, y: -56, width: 240, height: 280 })
  })

  it('honors custom minWidth, minHeight and partial padding overrides', () => {
    const member: RectLike = { x: 10, y: 20, width: 30, height: 40 }
    // Padding left/right 8 (overridden), top 8 (overridden), bottom 24 (default).
    const rect = tightGroupRect([member], {
      minWidth: 100,
      minHeight: 50,
      padding: { left: 8, right: 8, top: 8 },
    })
    // Padded: x=2, y=12, width=46, height=72 -> width clamps to 100, height stays 72.
    expect(rect).toEqual({ x: 2, y: 12, width: 100, height: 72 })
  })

  it('merges a partial top override while keeping default side paddings', () => {
    const member: RectLike = { x: 0, y: 0, width: 300, height: 300 }
    expect(tightGroupRect([member], { padding: { top: 10 } })).toEqual({
      x: -24,
      y: -10,
      width: 348,
      height: 334,
    })
  })

  it('uses default left/right/bottom padding when only min sizes are supplied', () => {
    const member: RectLike = { x: 0, y: 0, width: 10, height: 10 }
    expect(tightGroupRect([member], { minWidth: 50, minHeight: 60 })).toEqual({
      x: -24,
      y: -56,
      width: 58,
      height: 90,
    })
  })

  it('rounds fractional bounds to integers', () => {
    const member: RectLike = { x: 100.6, y: 200.4, width: 300.3, height: 200.2 }
    // Padded: x=76.6, y=144.4, width=348.3, height=280.2 -> rounded.
    expect(tightGroupRect([member])).toEqual({
      x: 77,
      y: 144,
      width: 348,
      height: 280,
    })
  })
})
