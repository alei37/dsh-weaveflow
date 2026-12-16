/**
 * Pure port-selection and loop-back edge routing math. No DOM, no React:
 * safe to unit-test in node.
 *
 * All coordinates are absolute flow coordinates. Rectangles describe card
 * bounding boxes ({ x, y, width, height }).
 */

export type PortSide = 'top' | 'right' | 'bottom' | 'left'

export interface RoutingRect {
  x: number
  y: number
  width: number
  height: number
}

export interface EdgeRoutePlan {
  sourceHandle: PortSide
  targetHandle: PortSide
  loopSide: 'top' | 'bottom' | null
  loopLaneY: number | null
}

export interface LoopPath {
  path: string
  labelX: number
  labelY: number
}

/** Clearance kept between a loop lane and every node in the horizontal span. */
export const LOOP_CLEARANCE = 28
/** Extra distance between consecutive loop_back lanes (per loop index). */
export const LOOP_LANE_STEP = 16
/** Default corner radius for rounded loop-back detours. */
export const LOOP_CORNER_RADIUS = 14

const MIN_CORNER_RADIUS = 0.5
const TOP_LABEL_OFFSET = 10
const BOTTOM_LABEL_OFFSET = 16

function finite(value: number, fallback = 0): number {
  return Number.isFinite(value) ? value : fallback
}

function centerX(rect: RoutingRect): number {
  return rect.x + rect.width / 2
}

function centerY(rect: RoutingRect): number {
  return rect.y + rect.height / 2
}

/**
 * Pick the facing handle pair between two rects from the delta of their
 * centers. Horizontal wins when |dx| >= |dy|. Coincident centers fall back to
 * source right / target left. Loop-back detours are planned separately.
 */
export function choosePorts(
  from: RoutingRect,
  to: RoutingRect,
  _edgeType?: string,
): { source: PortSide; target: PortSide } {
  const dx = centerX(to) - centerX(from)
  const dy = centerY(to) - centerY(from)
  if (Math.abs(dx) >= Math.abs(dy)) {
    if (dx >= 0) return { source: 'right', target: 'left' }
    return { source: 'left', target: 'right' }
  }
  if (dy >= 0) return { source: 'bottom', target: 'top' }
  return { source: 'top', target: 'bottom' }
}

function normalizeLoopIndex(loopIndex: number): number {
  if (!Number.isFinite(loopIndex)) return 0
  return Math.max(0, Math.floor(loopIndex))
}

function intersectsXSpan(rect: RoutingRect, xMin: number, xMax: number): boolean {
  return rect.x <= xMax && rect.x + rect.width >= xMin
}

/**
 * Plan handles (and, for `loop_back`, a top or bottom detour lane) for one
 * edge. Non-loop edges use {@link choosePorts}. Loop-back edges route around
 * every rect intersecting the horizontal span between the endpoint centers;
 * the closer of the top/bottom lanes wins (ties prefer top).
 */
export function planEdgeRoute(
  from: RoutingRect,
  to: RoutingRect,
  edgeType: string | undefined,
  allRects: RoutingRect[],
  loopIndex = 0,
): EdgeRoutePlan {
  if (edgeType !== 'loop_back') {
    const ports = choosePorts(from, to, edgeType)
    return {
      sourceHandle: ports.source,
      targetHandle: ports.target,
      loopSide: null,
      loopLaneY: null,
    }
  }

  const fromCx = centerX(from)
  const toCx = centerX(to)
  const xMin = Math.min(fromCx, toCx)
  const xMax = Math.max(fromCx, toCx)
  let minTop = Infinity
  let maxBottom = -Infinity
  const consider = (rect: RoutingRect) => {
    const top = finite(rect.y)
    const bottom = top + finite(rect.height)
    if (top < minTop) minTop = top
    if (bottom > maxBottom) maxBottom = bottom
  }
  if (Array.isArray(allRects)) {
    for (const rect of allRects) {
      if (rect && intersectsXSpan(rect, xMin, xMax)) consider(rect)
    }
  }
  consider(from)
  consider(to)

  const index = normalizeLoopIndex(loopIndex)
  const topLane = minTop - LOOP_CLEARANCE - index * LOOP_LANE_STEP
  const bottomLane = maxBottom + LOOP_CLEARANCE + index * LOOP_LANE_STEP

  const fromTop = finite(from.y)
  const toTop = finite(to.y)
  const topDistance = Math.max(0, Math.min(fromTop, toTop) - topLane)
  const bottomDistance = Math.max(0, bottomLane - Math.max(fromTop + finite(from.height), toTop + finite(to.height)))

  if (topDistance <= bottomDistance) {
    return { sourceHandle: 'top', targetHandle: 'top', loopSide: 'top', loopLaneY: topLane }
  }
  return { sourceHandle: 'bottom', targetHandle: 'bottom', loopSide: 'bottom', loopLaneY: bottomLane }
}

function formatNumber(value: number): string {
  if (!Number.isFinite(value)) return '0'
  const rounded = Math.round(value * 1000) / 1000
  return Object.is(rounded, -0) ? '0' : String(rounded)
}

function formatExact(value: number): string {
  if (!Number.isFinite(value)) return '0'
  return Object.is(value, -0) ? '0' : String(value)
}

/**
 * Build a rounded orthogonal loop-back path: vertical from the source handle
 * to the lane, horizontal across to the target x, vertical to the target
 * handle. Corners are quadratic curves of `cornerRadius`, clamped to the
 * available horizontal span and vertical runs; when there is no room the
 * path falls back to a sharp three-segment polyline.
 */
export function buildLoopPath(
  sx: number,
  sy: number,
  tx: number,
  ty: number,
  laneY: number,
  side: 'top' | 'bottom',
  cornerRadius = LOOP_CORNER_RADIUS,
): LoopPath {
  const x1 = finite(sx)
  const y1 = finite(sy)
  const x2 = finite(tx)
  const y2 = finite(ty)
  const lane = finite(laneY)
  const radiusLimit = Number.isFinite(cornerRadius) ? Math.max(0, cornerRadius) : LOOP_CORNER_RADIUS

  const labelX = (x1 + x2) / 2
  const labelY = side === 'top' ? lane - TOP_LABEL_OFFSET : lane + BOTTOM_LABEL_OFFSET

  const horizontal = Math.abs(x2 - x1)
  const firstRun = Math.abs(lane - y1)
  const secondRun = Math.abs(y2 - lane)
  const radius = Math.max(0, Math.min(radiusLimit, horizontal / 2, firstRun, secondRun))

  if (!(radius >= MIN_CORNER_RADIUS)) {
    const path = [
      `M${formatExact(x1)} ${formatExact(y1)}`,
      `L${formatExact(x1)} ${formatExact(lane)}`,
      `L${formatExact(x2)} ${formatExact(lane)}`,
      `L${formatExact(x2)} ${formatExact(y2)}`,
    ].join(' ')
    return { path, labelX, labelY }
  }

  const dirStart = lane >= y1 ? 1 : -1
  const dirEnd = y2 >= lane ? 1 : -1
  const dirX = x2 >= x1 ? 1 : -1
  const path = [
    `M${formatExact(x1)} ${formatExact(y1)}`,
    `L${formatNumber(x1)} ${formatNumber(lane - dirStart * radius)}`,
    `Q${formatNumber(x1)} ${formatNumber(lane)} ${formatNumber(x1 + dirX * radius)} ${formatNumber(lane)}`,
    `L${formatNumber(x2 - dirX * radius)} ${formatNumber(lane)}`,
    `Q${formatNumber(x2)} ${formatNumber(lane)} ${formatNumber(x2)} ${formatNumber(lane + dirEnd * radius)}`,
    `L${formatExact(x2)} ${formatExact(y2)}`,
  ].join(' ')
  return { path, labelX, labelY }
}
