/**
 * Layout helpers: ELK local arrangement, magnetic alignment snapping and
 * bounding boxes. Pure math + a lazily created ELK instance.
 */
import ELK from 'elkjs/lib/elk.bundled.js'

export interface ArrangeNode {
  id: string
  width: number
  height: number
}

export interface ArrangeEdge {
  from: string
  to: string
}

export interface Point {
  x: number
  y: number
}

export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

interface ElkLike {
  layout(graph: unknown): Promise<{
    children?: Array<{ id: string; x?: number; y?: number }>
  }>
}

let elkInstance: ElkLike | null = null

function getElk(): ElkLike {
  if (!elkInstance) {
    elkInstance = new ELK() as unknown as ElkLike
  }
  return elkInstance
}

const GRID_SPACING_X = 64
const GRID_SPACING_Y = 48

/** Deterministic grid fallback used when ELK fails or is unavailable. */
export function arrangeFallback(nodes: ArrangeNode[], direction: 'RIGHT' | 'DOWN' = 'RIGHT'): Record<string, Point> {
  const out: Record<string, Point> = {}
  const sorted = [...nodes]
  let cursorX = 16
  let cursorY = 16
  let rowHeight = 0
  let colWidth = 0
  if (direction === 'RIGHT') {
    for (const n of sorted) {
      out[n.id] = { x: cursorX, y: 16 }
      cursorX += n.width + GRID_SPACING_X
    }
    return out
  }
  const cols = Math.max(1, Math.ceil(Math.sqrt(sorted.length)))
  sorted.forEach((n, index) => {
    const col = index % cols
    const row = Math.floor(index / cols)
    if (col === 0 && row > 0) {
      cursorY += rowHeight + GRID_SPACING_Y
      cursorX = 16
      rowHeight = 0
      colWidth = 0
    }
    out[n.id] = { x: cursorX, y: cursorY }
    cursorX += n.width + GRID_SPACING_X
    rowHeight = Math.max(rowHeight, n.height)
    colWidth = Math.max(colWidth, n.width)
  })
  void colWidth
  return out
}

/**
 * Layered ELK layout for a set of nodes (optionally only the selected subset).
 * Positions are relative to a local origin (padding included); callers offset
 * them to the region they should occupy. Never throws.
 */
export async function arrangeNodesWithElk(
  nodes: ArrangeNode[],
  edges: ArrangeEdge[],
  direction: 'RIGHT' | 'DOWN' = 'RIGHT',
): Promise<Record<string, Point>> {
  if (nodes.length === 0) return {}
  const ids = new Set(nodes.map((n) => n.id))
  if (nodes.length === 1) return { [nodes[0]!.id]: { x: 0, y: 0 } }
  const seen = new Set<string>()
  const cleanEdges: Array<{ id: string; sources: string[]; targets: string[] }> = []
  edges.forEach((e, index) => {
    if (!ids.has(e.from) || !ids.has(e.to) || e.from === e.to) return
    const key = `${e.from}\u0000${e.to}`
    if (seen.has(key)) return
    seen.add(key)
    cleanEdges.push({ id: `e${index}`, sources: [e.from], targets: [e.to] })
  })
  try {
    const graph = {
      id: 'root',
      layoutOptions: {
        'elk.algorithm': 'layered',
        'elk.direction': direction,
        'elk.spacing.nodeNode': '48',
        'elk.layered.spacing.nodeNodeBetweenLayers': '72',
        'elk.layered.nodePlacement.strategy': 'BRANDES_KOEPF',
        'elk.layered.crossingMinimization.strategy': 'LAYER_SWEEP',
        'elk.edgeRouting': 'ORTHOGONAL',
        'elk.padding': '[top=16,left=16,bottom=16,right=16]',
      },
      children: nodes.map((n) => ({ id: n.id, width: Math.max(40, n.width), height: Math.max(40, n.height) })),
      edges: cleanEdges,
    }
    const result = await getElk().layout(graph)
    const out: Record<string, Point> = {}
    for (const child of result.children ?? []) {
      out[child.id] = { x: Math.round(child.x ?? 0), y: Math.round(child.y ?? 0) }
    }
    for (const n of nodes) {
      if (!out[n.id]) out[n.id] = { x: 0, y: 0 }
    }
    return out
  } catch (error) {
    console.warn('[dsh-weaveflow] ELK 排布失败，回退到网格布局', error)
    return arrangeFallback(nodes, direction)
  }
}

export interface AlignmentGuides {
  vertical: number[]
  horizontal: number[]
}

export interface SnapResult {
  dx: number
  dy: number
  guides: AlignmentGuides
}

/**
 * Magnetic alignment: compare left/center/right and top/center/bottom of the
 * dragged rect with every other rect. Returns the smallest snap delta within
 * `threshold` and the guide lines (in flow coordinates) that match after the
 * snap.
 */
export function computeSnap(rect: Rect, others: Rect[], threshold: number): SnapResult {
  const draggedV = [rect.x, rect.x + rect.width / 2, rect.x + rect.width]
  const draggedH = [rect.y, rect.y + rect.height / 2, rect.y + rect.height]
  let bestDx: number | null = null
  let bestDy: number | null = null
  for (const other of others) {
    const targetV = [other.x, other.x + other.width / 2, other.x + other.width]
    const targetH = [other.y, other.y + other.height / 2, other.y + other.height]
    for (const d of draggedV) {
      for (const t of targetV) {
        const delta = t - d
        if (Math.abs(delta) <= threshold && (bestDx === null || Math.abs(delta) < Math.abs(bestDx))) bestDx = delta
      }
    }
    for (const d of draggedH) {
      for (const t of targetH) {
        const delta = t - d
        if (Math.abs(delta) <= threshold && (bestDy === null || Math.abs(delta) < Math.abs(bestDy))) bestDy = delta
      }
    }
  }
  const dx = bestDx ?? 0
  const dy = bestDy ?? 0
  const verticalSet = new Set<number>()
  const horizontalSet = new Set<number>()
  if (bestDx !== null) {
    for (const other of others) {
      const targetV = [other.x, other.x + other.width / 2, other.x + other.width]
      for (const d of draggedV) {
        for (const t of targetV) {
          if (Math.abs(t - (d + dx)) < 0.5) verticalSet.add(Math.round(t * 100) / 100)
        }
      }
    }
  }
  if (bestDy !== null) {
    for (const other of others) {
      const targetH = [other.y, other.y + other.height / 2, other.y + other.height]
      for (const d of draggedH) {
        for (const t of targetH) {
          if (Math.abs(t - (d + dy)) < 0.5) horizontalSet.add(Math.round(t * 100) / 100)
        }
      }
    }
  }
  return { dx, dy, guides: { vertical: Array.from(verticalSet), horizontal: Array.from(horizontalSet) } }
}

export function boundingBox(rects: Rect[]): Rect | null {
  if (rects.length === 0) return null
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const r of rects) {
    minX = Math.min(minX, r.x)
    minY = Math.min(minY, r.y)
    maxX = Math.max(maxX, r.x + r.width)
    maxY = Math.max(maxY, r.y + r.height)
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY }
}

export function padRect(rect: Rect, pad: { left: number; top: number; right: number; bottom: number }): Rect {
  return {
    x: rect.x - pad.left,
    y: rect.y - pad.top,
    width: rect.width + pad.left + pad.right,
    height: rect.height + pad.top + pad.bottom,
  }
}

export function rectCenter(rect: Rect): Point {
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
}

export function pointInRect(point: Point, rect: Rect): boolean {
  return point.x >= rect.x && point.x <= rect.x + rect.width && point.y >= rect.y && point.y <= rect.y + rect.height
}

export function rectsOverlap(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y
}

/* Grouped compound arrangement now lives in `@dsh-weaveflow/core`; re-exported
 * here so existing web-ui imports keep working. Use the browser-safe `./arrange`
 * subpath: the core root barrel also re-exports node-only modules
 * (store/md-codec/tickets), which cannot be bundled into the browser client. */
export {
  arrangeBoardWithGroups,
  type ArrangeNodeInput,
  type ArrangeEdgeInput,
  type ArrangeGroupInput,
  type ArrangeBoardInput,
  type ArrangeResult,
} from '@dsh-weaveflow/core/arrange'

/* ----------------------- readable viewport planning ---------------------- */

export interface ViewportState {
  x: number
  y: number
  zoom: number
}

/** Extra space kept clear at the top of the canvas for the overlay toolbars. */
export const CANVAS_TOP_RESERVED = 96

/** Fit-all zoom for a graph bounding box inside a canvas of the given size. */
export function fitZoomFor(
  bbox: { width: number; height: number },
  container: { width: number; height: number },
  padding = 0.16,
): number {
  if (!(bbox.width > 0) || !(bbox.height > 0) || !(container.width > 0) || !(container.height > 0)) return 1
  const usableW = container.width * (1 - padding * 2)
  const usableH = Math.max(60, container.height - CANVAS_TOP_RESERVED - 12) * (1 - padding)
  return Math.min(1.05, usableW / bbox.width, usableH / bbox.height)
}

/**
 * Compute a readable viewport focused on `target` (e.g. the first phase lane):
 * fixed readable zoom, target centred horizontally when it fits, aligned to the
 * top reserved band, and centred vertically when the whole target fits.
 */
export function focusViewportFor(
  target: Rect,
  container: { width: number; height: number },
  options: { zoom?: number; topReserved?: number; padding?: number } = {},
): ViewportState {
  const zoom = options.zoom ?? 0.86
  const topReserved = options.topReserved ?? CANVAS_TOP_RESERVED
  const padding = options.padding ?? 16
  const usableW = Math.max(120, container.width - padding * 2)
  const usableH = Math.max(120, container.height - topReserved - padding)
  const scaledW = target.width * zoom
  const scaledH = target.height * zoom
  const screenLeft = scaledW <= usableW ? padding + (usableW - scaledW) / 2 : padding
  const screenTop = scaledH <= usableH ? topReserved + (usableH - scaledH) / 2 : topReserved
  return {
    x: Math.round(screenLeft - target.x * zoom),
    y: Math.round(screenTop - target.y * zoom),
    zoom,
  }
}

/** Fit a bounding box into the usable canvas area (below HUD/phase navigator). */
export function fitViewportFor(
  bbox: Rect,
  container: { width: number; height: number },
  options: { padding?: number; topReserved?: number; maxZoom?: number } = {},
): ViewportState {
  const padding = options.padding ?? 0.16
  const topReserved = options.topReserved ?? 0
  const maxZoom = options.maxZoom ?? 1
  const usableW = Math.max(120, container.width * (1 - padding * 2))
  const regionH = Math.max(120, container.height - topReserved - 12)
  const usableH = Math.max(80, regionH * (1 - padding))
  const zoom = Math.min(maxZoom, usableW / Math.max(1, bbox.width), usableH / Math.max(1, bbox.height))
  const screenLeft = container.width * padding + (usableW - bbox.width * zoom) / 2
  const screenTop = topReserved + (regionH - bbox.height * zoom) / 2
  return {
    x: Math.round(screenLeft - bbox.x * zoom),
    y: Math.round(screenTop - bbox.y * zoom),
    zoom,
  }
}

/** True when the saved viewport shows every node rectangle inside the canvas. */
export function viewportFramesBox(saved: ViewportState, box: Rect, container: { width: number; height: number }, margin = 4): boolean {
  const left = saved.x + box.x * saved.zoom
  const top = saved.y + box.y * saved.zoom
  const right = saved.x + (box.x + box.width) * saved.zoom
  const bottom = saved.y + (box.y + box.height) * saved.zoom
  return left >= -margin && top >= -margin && right <= container.width + margin && bottom <= container.height + margin
}
