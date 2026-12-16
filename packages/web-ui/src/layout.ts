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

/* ---------------------- grouped compound arrangement ---------------------- */

export interface ArrangeNodeInput {
  id: string
  width: number
  height: number
  /**
   * Optional original top-left position. Only used to preserve the relative
   * placement of children inside a collapsed group; ignored by ELK layouts.
   */
  x?: number
  y?: number
}

export interface ArrangeEdgeInput {
  from: string
  to: string
}

export interface ArrangeGroupInput {
  id: string
  x: number
  y: number
  width: number
  height: number
  collapsed?: boolean
  memberIds: string[]
}

export interface ArrangeBoardInput {
  nodes: ArrangeNodeInput[]
  edges: ArrangeEdgeInput[]
  groups: ArrangeGroupInput[]
  direction?: 'RIGHT' | 'DOWN'
}

export interface ArrangeResult {
  nodes: Record<string, { x: number; y: number; width: number; height: number }>
  groups: Record<string, { x: number; y: number; width: number; height: number }>
}

const GROUP_MIN_WIDTH = 240
const GROUP_MIN_HEIGHT = 140
const GROUP_PADDING = { left: 24, top: 56, right: 24, bottom: 24 }
const INTERNAL_SPACING_NODE_NODE = 48
const INTERNAL_SPACING_LAYERS = 64
const TOP_SPACING_NODE_NODE = 56
const TOP_SPACING_LAYERS = 72
const TOP_MARGIN = 40
const TOP_FALLBACK_GAP = 80
const COLLAPSED_FALLBACK_PAD = 24

interface ArrangeEntity {
  key: string
  width: number
  height: number
}

interface GroupPlan {
  id: string
  width: number
  height: number
  /** Expanded: member coords relative to the content origin. Collapsed: offsets from the group origin. */
  children: Array<{ id: string; relX: number; relY: number }>
  expanded: boolean
}

function entityKey(kind: 'g' | 'n', id: string): string {
  return `${kind}:${id}`
}

function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  if (max < min) return min
  return Math.min(Math.max(value, min), max)
}

function buildElkEdges(
  edges: ArrangeEdgeInput[],
  ids: Set<string>,
): Array<{ id: string; sources: string[]; targets: string[] }> {
  const seen = new Set<string>()
  const out: Array<{ id: string; sources: string[]; targets: string[] }> = []
  for (const edge of edges) {
    if (!edge || typeof edge.from !== 'string' || typeof edge.to !== 'string') continue
    if (!ids.has(edge.from) || !ids.has(edge.to) || edge.from === edge.to) continue
    const key = `${edge.from}\u0000${edge.to}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ id: `e${out.length}`, sources: [edge.from], targets: [edge.to] })
  }
  return out
}

/**
 * Run ELK's layered algorithm on a flat node set. Returns null instead of
 * throwing when ELK fails or omits a node, so callers can apply a deterministic
 * fallback. Coordinates are raw (callers normalize them).
 */
async function elkLayered(
  nodes: Array<{ id: string; width: number; height: number }>,
  edges: ArrangeEdgeInput[],
  direction: 'RIGHT' | 'DOWN',
  spacingNodeNode: number,
  spacingLayers: number,
): Promise<Record<string, Point> | null> {
  if (nodes.length === 0) return {}
  const ids = new Set(nodes.map((n) => n.id))
  const cleanEdges = buildElkEdges(edges, ids)
  try {
    const graph = {
      id: 'root',
      layoutOptions: {
        'elk.algorithm': 'layered',
        'elk.direction': direction,
        'elk.spacing.nodeNode': String(spacingNodeNode),
        'elk.layered.spacing.nodeNodeBetweenLayers': String(spacingLayers),
        'elk.layered.nodePlacement.strategy': 'BRANDES_KOEPF',
        'elk.layered.crossingMinimization.strategy': 'LAYER_SWEEP',
        'elk.edgeRouting': 'ORTHOGONAL',
        'elk.padding': '[top=0,left=0,bottom=0,right=0]',
      },
      children: nodes.map((n) => ({
        id: n.id,
        width: Math.max(1, n.width),
        height: Math.max(1, n.height),
      })),
      edges: cleanEdges,
    }
    const result = await getElk().layout(graph)
    const raw = new Map<string, Point>()
    for (const child of result.children ?? []) {
      if (!child || typeof child.id !== 'string') continue
      if (typeof child.x !== 'number' || typeof child.y !== 'number') continue
      if (!Number.isFinite(child.x) || !Number.isFinite(child.y)) continue
      raw.set(child.id, { x: child.x, y: child.y })
    }
    const out: Record<string, Point> = {}
    for (const node of nodes) {
      const point = raw.get(node.id)
      if (!point) return null
      out[node.id] = point
    }
    return out
  } catch (error) {
    console.warn('[dsh-weaveflow] ELK 分组排布失败，回退到确定性布局', error)
    return null
  }
}

/** Shift positions so the top-left-most point sits at (originX, originY). */
function normalizePositions(
  positions: Record<string, Point>,
  originX: number,
  originY: number,
  round: boolean,
): Record<string, Point> {
  let minX = Infinity
  let minY = Infinity
  for (const point of Object.values(positions)) {
    minX = Math.min(minX, point.x)
    minY = Math.min(minY, point.y)
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return {}
  const out: Record<string, Point> = {}
  for (const [id, point] of Object.entries(positions)) {
    const x = point.x - minX + originX
    const y = point.y - minY + originY
    out[id] = { x: round ? Math.round(x) : x, y: round ? Math.round(y) : y }
  }
  return out
}

/** Deterministic zero-origin fallback used inside an expanded group. */
function internalFallback(
  nodes: ArrangeNodeInput[],
  direction: 'RIGHT' | 'DOWN',
): Record<string, Point> {
  const positions = arrangeFallback(nodes, direction)
  const out: Record<string, Point> = {}
  for (const node of nodes) {
    const point = positions[node.id] ?? { x: 16, y: 16 }
    out[node.id] = { x: point.x - 16, y: point.y - 16 }
  }
  return out
}

/** Deterministic top-level fallback: one row (RIGHT) or column (DOWN) with an 80px gap. */
function topFallback(
  entities: ArrangeEntity[],
  direction: 'RIGHT' | 'DOWN',
): Record<string, Point> {
  const out: Record<string, Point> = {}
  let x = TOP_MARGIN
  let y = TOP_MARGIN
  for (const entity of entities) {
    out[entity.key] = { x, y }
    if (direction === 'DOWN') y += entity.height + TOP_FALLBACK_GAP
    else x += entity.width + TOP_FALLBACK_GAP
  }
  return out
}

/**
 * Defensive non-overlap pass for top-level entities. ELK already separates
 * entities, so this only moves boxes when an anomalous result would overlap a
 * previously placed entity (shift right by 80px). Deterministic in input order.
 */
function separateTopLevel(
  entities: ArrangeEntity[],
  positions: Record<string, Point>,
): Record<string, Point> {
  const placed: Rect[] = []
  const out: Record<string, Point> = {}
  for (const entity of entities) {
    const start = positions[entity.key] ?? { x: TOP_MARGIN, y: TOP_MARGIN }
    let x = Math.round(start.x)
    let y = Math.round(start.y)
    for (let attempt = 0; attempt <= entities.length; attempt += 1) {
      const rect: Rect = { x, y, width: entity.width, height: entity.height }
      const hit = placed.find((other) => rectsOverlap(rect, other))
      if (!hit) break
      x = Math.round(hit.x + hit.width + TOP_FALLBACK_GAP)
    }
    const rect: Rect = { x, y, width: entity.width, height: entity.height }
    placed.push(rect)
    out[entity.key] = { x, y }
  }
  return out
}

function collapsedChildOffsets(
  group: ArrangeGroupInput,
  groupWidth: number,
  groupHeight: number,
  memberIds: string[],
  nodeById: Map<string, ArrangeNodeInput>,
): Array<{ id: string; relX: number; relY: number }> {
  const out: Array<{ id: string; relX: number; relY: number }> = []
  let fallbackCursorX = COLLAPSED_FALLBACK_PAD
  for (const memberId of memberIds) {
    const node = nodeById.get(memberId)
    if (!node) continue
    const hasOriginalX = typeof node.x === 'number' && Number.isFinite(node.x)
    const hasOriginalY = typeof node.y === 'number' && Number.isFinite(node.y)
    const desiredX = hasOriginalX ? (node.x as number) - group.x : fallbackCursorX
    if (!hasOriginalX) fallbackCursorX += node.width + COLLAPSED_FALLBACK_PAD
    const desiredY = hasOriginalY ? (node.y as number) - group.y : COLLAPSED_FALLBACK_PAD
    const maxX = Math.max(0, groupWidth - node.width)
    const maxY = Math.max(0, groupHeight - node.height)
    out.push({
      id: memberId,
      relX: clampNumber(desiredX, 0, maxX),
      relY: clampNumber(desiredY, 0, maxY),
    })
  }
  return out
}

/**
 * Pure grouped arrangement for the "one-click arrange" canvas action.
 *
 * Two-stage layout:
 * 1. Each expanded non-empty group is laid out internally with ELK (layered,
 *    following `input.direction`), then sized from its children plus padding
 *    (left/right 24, top 56, bottom 24; min 240x140). Collapsed groups and empty
 *    groups keep their current size (min 240x140). Collapsed children preserve
 *    their original offset from the group origin, clamped inside the group rect,
 *    and travel with the group.
 * 2. Groups and ungrouped nodes become top-level entities. Edges are mapped to
 *    their entities (self-entity edges dropped, duplicates removed) and laid
 *    out with ELK layered (nodeNode 56, between layers 72, outer origin 40,40).
 *
 * Every input node/group appears in the result. ELK failures fall back to a
 * deterministic row/column; output is deterministic for the same input.
 */
export async function arrangeBoardWithGroups(input: ArrangeBoardInput): Promise<ArrangeResult> {
  const direction: 'RIGHT' | 'DOWN' = input?.direction === 'DOWN' ? 'DOWN' : 'RIGHT'
  const rawNodes = Array.isArray(input?.nodes) ? input.nodes : []
  const rawGroups = Array.isArray(input?.groups) ? input.groups : []
  const rawEdges = Array.isArray(input?.edges) ? input.edges : []

  // 1. Sanitize inputs. Duplicate node/group ids keep the first occurrence.
  const nodes: ArrangeNodeInput[] = []
  const nodeById = new Map<string, ArrangeNodeInput>()
  for (const node of rawNodes) {
    if (!node || typeof node.id !== 'string' || node.id === '' || nodeById.has(node.id)) continue
    const width = Number.isFinite(node.width) && node.width > 0 ? node.width : 1
    const height = Number.isFinite(node.height) && node.height > 0 ? node.height : 1
    const clean: ArrangeNodeInput = { id: node.id, width, height }
    if (typeof node.x === 'number' && Number.isFinite(node.x)) clean.x = node.x
    if (typeof node.y === 'number' && Number.isFinite(node.y)) clean.y = node.y
    nodes.push(clean)
    nodeById.set(clean.id, clean)
  }

  const groups: ArrangeGroupInput[] = []
  const groupById = new Map<string, ArrangeGroupInput>()
  for (const group of rawGroups) {
    if (!group || typeof group.id !== 'string' || group.id === '' || groupById.has(group.id)) continue
    const clean: ArrangeGroupInput = {
      id: group.id,
      x: Number.isFinite(group.x) ? group.x : 0,
      y: Number.isFinite(group.y) ? group.y : 0,
      width: Number.isFinite(group.width) ? group.width : GROUP_MIN_WIDTH,
      height: Number.isFinite(group.height) ? group.height : GROUP_MIN_HEIGHT,
      collapsed: group.collapsed === true,
      memberIds: Array.isArray(group.memberIds)
        ? group.memberIds.filter((id): id is string => typeof id === 'string')
        : [],
    }
    groups.push(clean)
    groupById.set(clean.id, clean)
  }

  const edges: ArrangeEdgeInput[] = []
  for (const edge of rawEdges) {
    if (!edge || typeof edge.from !== 'string' || typeof edge.to !== 'string') continue
    edges.push({ from: edge.from, to: edge.to })
  }

  // 2. Membership: first group listing a known node id claims it.
  const claimedBy = new Map<string, string>()
  const membersByGroup = new Map<string, string[]>()
  for (const group of groups) {
    const members: string[] = []
    for (const memberId of group.memberIds) {
      if (!nodeById.has(memberId)) continue
      if (claimedBy.has(memberId)) continue
      claimedBy.set(memberId, group.id)
      members.push(memberId)
    }
    membersByGroup.set(group.id, members)
  }

  // 3. Per-group plan: internal ELK for expanded non-empty groups, current
  //    size + clamped relative offsets for collapsed/empty groups.
  const plans = new Map<string, GroupPlan>()
  for (const group of groups) {
    const memberIds = membersByGroup.get(group.id) ?? []
    if (group.collapsed || memberIds.length === 0) {
      const width = Math.max(GROUP_MIN_WIDTH, group.width)
      const height = Math.max(GROUP_MIN_HEIGHT, group.height)
      plans.set(group.id, {
        id: group.id,
        width,
        height,
        children: collapsedChildOffsets(group, width, height, memberIds, nodeById),
        expanded: false,
      })
      continue
    }

    const members = memberIds.map((id) => nodeById.get(id)!).filter(Boolean)
    const memberSet = new Set(memberIds)
    const internalEdges = edges.filter((edge) => memberSet.has(edge.from) && memberSet.has(edge.to))
    let rawPositions: Record<string, Point> | null
    if (members.length === 1) {
      rawPositions = { [members[0]!.id]: { x: 0, y: 0 } }
    } else {
      rawPositions = await elkLayered(
        members.map((node) => ({ id: node.id, width: node.width, height: node.height })),
        internalEdges,
        direction,
        INTERNAL_SPACING_NODE_NODE,
        INTERNAL_SPACING_LAYERS,
      )
    }
    if (!rawPositions) rawPositions = internalFallback(members, direction)
    const positions = normalizePositions(rawPositions, 0, 0, true)

    const children: Array<{ id: string; relX: number; relY: number }> = []
    let maxChildRight = 0
    let maxChildBottom = 0
    for (const node of members) {
      const point = positions[node.id] ?? { x: 0, y: 0 }
      const relX = Math.max(0, Math.round(point.x))
      const relY = Math.max(0, Math.round(point.y))
      children.push({ id: node.id, relX, relY })
      maxChildRight = Math.max(maxChildRight, relX + node.width)
      maxChildBottom = Math.max(maxChildBottom, relY + node.height)
    }
    const width = Math.max(GROUP_MIN_WIDTH, maxChildRight + GROUP_PADDING.left + GROUP_PADDING.right)
    const height = Math.max(GROUP_MIN_HEIGHT, maxChildBottom + GROUP_PADDING.top + GROUP_PADDING.bottom)
    plans.set(group.id, { id: group.id, width, height, children, expanded: true })
  }

  // 4. Top-level entities: every group, then every ungrouped node.
  const entities: ArrangeEntity[] = []
  for (const group of groups) {
    const plan = plans.get(group.id)!
    entities.push({ key: entityKey('g', group.id), width: plan.width, height: plan.height })
  }
  const nodeEntityKey = new Map<string, string>()
  for (const node of nodes) {
    const groupId = claimedBy.get(node.id)
    if (groupId) {
      nodeEntityKey.set(node.id, entityKey('g', groupId))
      continue
    }
    const key = entityKey('n', node.id)
    nodeEntityKey.set(node.id, key)
    entities.push({ key, width: node.width, height: node.height })
  }

  const mappedEdges: ArrangeEdgeInput[] = []
  for (const edge of edges) {
    const from = nodeEntityKey.get(edge.from)
    const to = nodeEntityKey.get(edge.to)
    if (!from || !to || from === to) continue
    mappedEdges.push({ from, to })
  }

  // 5. Top-level layout.
  let entityPositions: Record<string, Point> = {}
  if (entities.length === 1) {
    entityPositions = { [entities[0]!.key]: { x: TOP_MARGIN, y: TOP_MARGIN } }
  } else if (entities.length > 1) {
    const elkPositions = await elkLayered(
      entities.map((entity) => ({ id: entity.key, width: entity.width, height: entity.height })),
      mappedEdges,
      direction,
      TOP_SPACING_NODE_NODE,
      TOP_SPACING_LAYERS,
    )
    entityPositions = elkPositions
      ? normalizePositions(elkPositions, TOP_MARGIN, TOP_MARGIN, true)
      : topFallback(entities, direction)
    entityPositions = separateTopLevel(entities, entityPositions)
  }

  // 6. Materialize absolute node and group rects.
  const nodeResult: ArrangeResult['nodes'] = {}
  const groupResult: ArrangeResult['groups'] = {}
  const groupPositions = new Map<string, Point>()
  for (const group of groups) {
    const plan = plans.get(group.id)!
    const point = entityPositions[entityKey('g', group.id)] ?? { x: TOP_MARGIN, y: TOP_MARGIN }
    const x = Math.round(point.x)
    const y = Math.round(point.y)
    groupPositions.set(group.id, { x, y })
    groupResult[group.id] = { x, y, width: plan.width, height: plan.height }
  }
  for (const node of nodes) {
    const groupId = claimedBy.get(node.id)
    if (!groupId) {
      const point = entityPositions[entityKey('n', node.id)] ?? { x: TOP_MARGIN, y: TOP_MARGIN }
      nodeResult[node.id] = {
        x: Math.round(point.x),
        y: Math.round(point.y),
        width: node.width,
        height: node.height,
      }
      continue
    }
    const plan = plans.get(groupId)!
    const groupPoint = groupPositions.get(groupId)!
    const child = plan.children.find((item) => item.id === node.id)
    if (!child) {
      nodeResult[node.id] = { x: groupPoint.x, y: groupPoint.y, width: node.width, height: node.height }
      continue
    }
    const x = plan.expanded ? groupPoint.x + GROUP_PADDING.left + child.relX : groupPoint.x + child.relX
    const y = plan.expanded ? groupPoint.y + GROUP_PADDING.top + child.relY : groupPoint.y + child.relY
    nodeResult[node.id] = { x, y, width: node.width, height: node.height }
  }

  return { nodes: nodeResult, groups: groupResult }
}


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
