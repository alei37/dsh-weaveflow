import { describe, expect, it } from 'vitest'
import {
  buildLoopPath,
  choosePorts,
  LOOP_CLEARANCE,
  LOOP_LANE_STEP,
  planEdgeRoute,
  type RoutingRect,
} from '../../packages/web-ui/src/routing'

function rect(x: number, y: number, width = 200, height = 100): RoutingRect {
  return { x, y, width, height }
}

describe('choosePorts', () => {
  it('picks facing horizontal handles when |dx| >= |dy|', () => {
    const left = rect(0, 100, 100, 60)
    const right = rect(300, 100, 100, 60)
    expect(choosePorts(left, right)).toEqual({ source: 'right', target: 'left' })
    expect(choosePorts(right, left)).toEqual({ source: 'left', target: 'right' })
  })

  it('picks facing vertical handles when |dy| > |dx|', () => {
    const top = rect(100, 0, 100, 60)
    const bottom = rect(100, 300, 100, 60)
    expect(choosePorts(top, bottom)).toEqual({ source: 'bottom', target: 'top' })
    expect(choosePorts(bottom, top)).toEqual({ source: 'top', target: 'bottom' })
  })

  it('prefers horizontal on diagonal ties and uses center deltas', () => {
    const from = rect(0, 0, 100, 100)
    expect(choosePorts(from, rect(200, 150, 100, 100))).toEqual({ source: 'right', target: 'left' })
    expect(choosePorts(from, rect(100, 200, 100, 100))).toEqual({ source: 'bottom', target: 'top' })
  })

  it('falls back to right/left when centers coincide', () => {
    const same = rect(10, 10, 100, 60)
    expect(choosePorts(same, { ...same })).toEqual({ source: 'right', target: 'left' })
    expect(choosePorts(rect(0, 0, 100, 100), rect(25, 25, 50, 50))).toEqual({
      source: 'right',
      target: 'left',
    })
  })

  it('ignores edgeType', () => {
    const a = rect(0, 100, 100, 60)
    const b = rect(300, 100, 100, 60)
    expect(choosePorts(a, b, 'loop_back')).toEqual(choosePorts(a, b, 'normal'))
  })
})

describe('planEdgeRoute', () => {
  it('returns chosen handles and null loop fields for non-loop edges', () => {
    const a = rect(0, 100, 100, 60)
    const b = rect(300, 100, 100, 60)
    expect(planEdgeRoute(a, b, 'normal', [a, b])).toEqual({
      sourceHandle: 'right',
      targetHandle: 'left',
      loopSide: null,
      loopLaneY: null,
    })
    const c = rect(100, 400, 100, 60)
    expect(planEdgeRoute(a, c, 'conditional', [a, c])).toEqual({
      sourceHandle: 'bottom',
      targetHandle: 'top',
      loopSide: null,
      loopLaneY: null,
    })
  })

  it('chooses the top lane on a tie and clears the span', () => {
    const a = rect(100, 100, 200, 100)
    const b = rect(500, 100, 200, 100)
    const plan = planEdgeRoute(a, b, 'loop_back', [a, b])
    expect(plan.sourceHandle).toBe('top')
    expect(plan.targetHandle).toBe('top')
    expect(plan.loopSide).toBe('top')
    expect(plan.loopLaneY).toBe(100 - LOOP_CLEARANCE)
    for (const r of [a, b]) {
      expect(plan.loopLaneY!).toBeLessThanOrEqual(r.y - LOOP_CLEARANCE)
    }
  })

  it('picks the bottom lane when a spanning rect makes the top detour longer', () => {
    const a = rect(100, 100, 200, 100)
    const b = rect(500, 100, 200, 100)
    const above = rect(300, -100, 100, 100)
    const all = [a, b, above]
    const plan = planEdgeRoute(a, b, 'loop_back', all)
    expect(plan.sourceHandle).toBe('bottom')
    expect(plan.targetHandle).toBe('bottom')
    expect(plan.loopSide).toBe('bottom')
    expect(plan.loopLaneY).toBe(200 + LOOP_CLEARANCE)
    for (const r of all) {
      expect(plan.loopLaneY!).toBeGreaterThanOrEqual(r.y + r.height + LOOP_CLEARANCE)
    }
  })

  it('clears every rect intersecting the horizontal span, not merely endpoints', () => {
    const a = rect(100, 100, 200, 100)
    const b = rect(500, 100, 200, 100)
    const above = rect(300, -200, 100, 300)
    const below = rect(300, 260, 100, 100)
    const outsideSpan = rect(900, -1000, 100, 50)
    const plan = planEdgeRoute(a, b, 'loop_back', [a, b, above, below, outsideSpan])
    expect(plan.loopSide).toBe('bottom')
    expect(plan.loopLaneY).toBe(360 + LOOP_CLEARANCE)
    for (const r of [a, b, above, below]) {
      expect(plan.loopLaneY!).toBeGreaterThanOrEqual(r.y + r.height + LOOP_CLEARANCE)
    }
    // Rects outside the horizontal span between endpoint centers are ignored.
    expect(planEdgeRoute(a, b, 'loop_back', [a, b, above, below])).toEqual(plan)
  })

  it('offsets consecutive loopIndex lanes outward by LOOP_LANE_STEP', () => {
    const a = rect(100, 100, 200, 100)
    const b = rect(500, 100, 200, 100)
    const p0 = planEdgeRoute(a, b, 'loop_back', [a, b], 0)
    const p1 = planEdgeRoute(a, b, 'loop_back', [a, b], 1)
    const p2 = planEdgeRoute(a, b, 'loop_back', [a, b], 2)
    expect(p1.loopSide).toBe(p0.loopSide)
    expect(p1.loopLaneY).toBe(p0.loopLaneY! - LOOP_LANE_STEP)
    expect(p2.loopLaneY).toBe(p0.loopLaneY! - 2 * LOOP_LANE_STEP)
    // Bottom lanes grow downward; top lanes shrink upward.
    const bottomIndex1 = planEdgeRoute(a, b, 'loop_back', [a, b, rect(300, -100, 100, 100)], 1)
    expect(bottomIndex1.loopSide).toBe('bottom')
    expect(bottomIndex1.loopLaneY).toBe(200 + LOOP_CLEARANCE + LOOP_LANE_STEP)
    // Negative / non-finite indices clamp to zero.
    expect(planEdgeRoute(a, b, 'loop_back', [a, b], -4)).toEqual(p0)
    expect(planEdgeRoute(a, b, 'loop_back', [a, b], Number.NaN)).toEqual(p0)
  })
})

describe('buildLoopPath', () => {
  it('builds a rounded top detour with label above the lane', () => {
    const result = buildLoopPath(200, 100, 600, 100, 72, 'top')
    expect(result.path).toBe('M200 100 L200 86 Q200 72 214 72 L586 72 Q600 72 600 86 L600 100')
    expect(result.path.startsWith('M200 100')).toBe(true)
    expect(result.path.endsWith('L600 100')).toBe(true)
    expect(result.labelX).toBe(400)
    expect(result.labelY).toBe(62)
  })

  it('builds a rounded bottom detour with label below the lane', () => {
    const result = buildLoopPath(200, 200, 600, 200, 228, 'bottom')
    expect(result.path).toBe('M200 200 L200 214 Q200 228 214 228 L586 228 Q600 228 600 214 L600 200')
    expect(result.labelX).toBe(400)
    expect(result.labelY).toBe(244)
  })

  it('handles right-to-left and vertical-offset endpoints', () => {
    const result = buildLoopPath(600, 100, 200, 140, 72, 'top')
    expect(result.path).toBe('M600 100 L600 86 Q600 72 586 72 L214 72 Q200 72 200 86 L200 140')
    expect(result.labelX).toBe(400)
    expect(result.labelY).toBe(62)
  })

  it('clamps the corner radius to the horizontal span and vertical runs', () => {
    const narrow = buildLoopPath(0, 100, 10, 100, 72, 'top')
    expect(narrow.path).toBe('M0 100 L0 77 Q0 72 5 72 L5 72 Q10 72 10 77 L10 100')
    expect(narrow.path).toContain('Q')
    const shallow = buildLoopPath(0, 100, 200, 100, 96, 'top')
    expect(shallow.path).toBe('M0 100 L0 100 Q0 96 4 96 L196 96 Q200 96 200 100 L200 100')
    const fixed = buildLoopPath(0, 100, 200, 100, 72, 'top', 8)
    expect(fixed.path).toContain('Q0 72 8 72')
    expect(fixed.path).toContain('Q200 72 200 80')
  })

  it('falls back to sharp corners when the radius is too small', () => {
    expect(buildLoopPath(100, 100, 300, 100, 50, 'top', 0).path).toBe('M100 100 L100 50 L300 50 L300 100')
    expect(buildLoopPath(100, 100, 300, 100, 150, 'bottom', 0).path).toBe('M100 100 L100 150 L300 150 L300 100')
    const tiny = buildLoopPath(100, 100, 100.4, 100, 50, 'top')
    expect(tiny.path).not.toContain('Q')
    expect(tiny.path).toBe('M100 100 L100 50 L100.4 50 L100.4 100')
    const coincident = buildLoopPath(100, 100, 100, 100, 50, 'top')
    expect(coincident.path).not.toContain('Q')
  })

  it('always returns deterministic finite numbers', () => {
    const first = buildLoopPath(0, 0, 320, 180, -28, 'top')
    const second = buildLoopPath(0, 0, 320, 180, -28, 'top')
    expect(first).toEqual(second)
    const degenerate = buildLoopPath(Number.NaN, 100, Number.POSITIVE_INFINITY, 100, Number.NaN, 'bottom')
    for (const value of [degenerate.labelX, degenerate.labelY]) expect(Number.isFinite(value)).toBe(true)
    expect(degenerate.path).not.toMatch(/NaN|Infinity/)
    for (const result of [first, second]) {
      expect(result.path).not.toMatch(/NaN|Infinity/)
    }
  })
})
