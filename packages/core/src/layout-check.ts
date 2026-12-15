/**
 * Layout diagnostics: overlapping nodes, nodes outside their group bounds,
 * crossing edge segments, dangling edges, plus suggested coordinates.
 *
 * Coordinates come from `layout.nodes`. Edges are checked as straight segments
 * between node centers of the current layout. All output is deterministic for
 * the same graph + layout.
 */
import type { BoardGraph, LayoutCheckResult, LayoutData } from './protocol';
import { computeAutoLayout, rectsOverlap } from './layout';

const DEFAULT_NODE_WIDTH = 268;
const DEFAULT_NODE_HEIGHT = 132;
/** Padding kept between a node and its group bounds when clamping. */
const GROUP_PADDING = 16;
/** Gap used when searching free spots. */
const GAP = 40;

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface Point {
  x: number;
  y: number;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function nodeRect(layout: LayoutData | undefined, nodeId: string): Rect | null {
  const node = layout?.nodes?.[nodeId];
  if (!node || typeof node.x !== 'number' || typeof node.y !== 'number') return null;
  if (!Number.isFinite(node.x) || !Number.isFinite(node.y)) return null;
  const width = typeof node.width === 'number' && Number.isFinite(node.width) && node.width > 0 ? node.width : DEFAULT_NODE_WIDTH;
  const height = typeof node.height === 'number' && Number.isFinite(node.height) && node.height > 0 ? node.height : DEFAULT_NODE_HEIGHT;
  return { x: node.x, y: node.y, width, height };
}

function collides(rect: Rect, ignoreId: string, placed: Map<string, Rect>): boolean {
  for (const [id, other] of placed) {
    if (id === ignoreId) continue;
    if (rectsOverlap(rect, other)) return true;
  }
  return false;
}

function clamp(value: number, min: number, max: number, fallback: number): number {
  if (min > max) return fallback;
  return Math.min(Math.max(value, min), max);
}

/** Ring-search for a free spot starting at (startX, startY). */
function findFreeSpot(
  rect: Rect,
  placed: Map<string, Rect>,
  ignoreId: string,
  startX: number,
  startY: number,
): { x: number; y: number } {
  const maxRing = 48;
  for (let ring = 0; ring <= maxRing; ring += 1) {
    for (let row = 0; row <= ring; row += 1) {
      for (let col = 0; col <= ring; col += 1) {
        if (Math.max(row, col) !== ring) continue;
        const x = Math.round(startX + col * (rect.width + GAP));
        const y = Math.round(startY + row * (rect.height + GAP));
        if (!collides({ x, y, width: rect.width, height: rect.height }, ignoreId, placed)) return { x, y };
      }
    }
  }
  return { x: Math.round(startX), y: Math.round(startY) };
}

/** Search for a free spot that stays inside `group` bounds. */
function findFreeSpotInGroup(
  rect: Rect,
  group: Rect,
  placed: Map<string, Rect>,
  ignoreId: string,
  startX: number,
  startY: number,
): { x: number; y: number } | null {
  const minX = group.x + GROUP_PADDING;
  const minY = group.y + GROUP_PADDING;
  const maxX = group.x + group.width - GROUP_PADDING - rect.width;
  const maxY = group.y + group.height - GROUP_PADDING - rect.height;
  for (let row = 0; row <= 48; row += 1) {
    for (let col = 0; col <= 48; col += 1) {
      const x = Math.round(startX + col * (rect.width + GAP));
      const y = Math.round(startY + row * (rect.height + GAP));
      if (x < minX || y < minY) continue;
      if (maxX >= minX && x > maxX) continue;
      if (maxY >= minY && y > maxY) continue;
      if (!collides({ x, y, width: rect.width, height: rect.height }, ignoreId, placed)) return { x, y };
    }
  }
  return null;
}

/** Strict interior intersection of segments a1→a2 and b1→b2. */
function segmentIntersection(a1: Point, a2: Point, b1: Point, b2: Point): Point | null {
  const d1x = a2.x - a1.x;
  const d1y = a2.y - a1.y;
  const d2x = b2.x - b1.x;
  const d2y = b2.y - b1.y;
  const denom = d1x * d2y - d1y * d2x;
  if (Math.abs(denom) < 1e-9) return null;
  const t = ((b1.x - a1.x) * d2y - (b1.y - a1.y) * d2x) / denom;
  const u = ((b1.x - a1.x) * d1y - (b1.y - a1.y) * d1x) / denom;
  if (t <= 1e-9 || t >= 1 - 1e-9 || u <= 1e-9 || u >= 1 - 1e-9) return null;
  return { x: a1.x + t * d1x, y: a1.y + t * d1y };
}

export function checkLayout(graph: BoardGraph, layout: LayoutData): LayoutCheckResult {
  const result: LayoutCheckResult = {
    overlaps: [],
    out_of_bounds: [],
    crossings: [],
    dangling_edges: [],
    suggestions: {},
  };
  const graphNodes = (Array.isArray(graph?.nodes) ? graph.nodes : []).filter(
    (node) => node && typeof node.id === 'string' && node.id !== '',
  );
  const seen = new Set<string>();
  const ids: string[] = [];
  const rects = new Map<string, Rect>();
  for (const node of graphNodes) {
    if (seen.has(node.id)) continue;
    seen.add(node.id);
    const rect = nodeRect(layout, node.id);
    if (!rect) continue;
    ids.push(node.id);
    rects.set(node.id, rect);
  }
  const placed = new Map<string, Rect>(rects);
  const groupsById = new Map<string, Rect>();
  for (const group of Array.isArray(layout?.groups) ? layout.groups : []) {
    if (!group || typeof group.id !== 'string') continue;
    if (typeof group.x !== 'number' || typeof group.y !== 'number') continue;
    if (typeof group.width !== 'number' || typeof group.height !== 'number') continue;
    groupsById.set(group.id, { x: group.x, y: group.y, width: group.width, height: group.height });
  }

  // 1. Nodes that stick out of their layout group.
  for (const id of ids) {
    const layoutNode = layout.nodes?.[id];
    const groupId = layoutNode?.group_id;
    if (typeof groupId !== 'string' || groupId === '') continue;
    const group = groupsById.get(groupId);
    const rect = rects.get(id);
    if (!group || !rect) continue;
    const overflow = {
      left: Math.max(0, group.x - rect.x),
      top: Math.max(0, group.y - rect.y),
      right: Math.max(0, rect.x + rect.width - (group.x + group.width)),
      bottom: Math.max(0, rect.y + rect.height - (group.y + group.height)),
    };
    if (overflow.left === 0 && overflow.top === 0 && overflow.right === 0 && overflow.bottom === 0) continue;
    result.out_of_bounds.push({ node_id: id, group_id: groupId, overflow });
    if (!result.suggestions[id]) {
      const fallbackX = group.x + Math.round((group.width - rect.width) / 2);
      const fallbackY = group.y + Math.round((group.height - rect.height) / 2);
      const clampedX = Math.round(
        clamp(rect.x, group.x + GROUP_PADDING, group.x + group.width - GROUP_PADDING - rect.width, fallbackX),
      );
      const clampedY = Math.round(
        clamp(rect.y, group.y + GROUP_PADDING, group.y + group.height - GROUP_PADDING - rect.height, fallbackY),
      );
      let spot: { x: number; y: number } = { x: clampedX, y: clampedY };
      if (collides({ x: spot.x, y: spot.y, width: rect.width, height: rect.height }, id, placed)) {
        const inside = findFreeSpotInGroup(rect, group, placed, id, clampedX, clampedY);
        if (inside) spot = inside;
      }
      result.suggestions[id] = spot;
      placed.set(id, { ...rect, x: spot.x, y: spot.y });
    }
  }

  // 2. Pairwise node overlaps (raw layout positions).
  for (let i = 0; i < ids.length; i += 1) {
    for (let j = i + 1; j < ids.length; j += 1) {
      const aId = ids[i]!;
      const bId = ids[j]!;
      const ra = rects.get(aId)!;
      const rb = rects.get(bId)!;
      if (!rectsOverlap(ra, rb)) continue;
      const dx = Math.min(ra.x + ra.width, rb.x + rb.width) - Math.max(ra.x, rb.x);
      const dy = Math.min(ra.y + ra.height, rb.y + rb.height) - Math.max(ra.y, rb.y);
      const entry: LayoutCheckResult['overlaps'][number] = {
        a: aId,
        b: bId,
        area: round2(dx * dy),
      };
      // Move `b` when it has no suggestion yet; otherwise move `a` if free.
      let moveId: string | null = null;
      if (!result.suggestions[bId]) moveId = bId;
      else if (!result.suggestions[aId]) moveId = aId;
      if (moveId !== null) {
        const otherId = moveId === bId ? aId : bId;
        const otherRect = placed.get(otherId) ?? rects.get(otherId)!;
        const movingRect = placed.get(moveId) ?? rects.get(moveId)!;
        const spot = findFreeSpot(movingRect, placed, moveId, otherRect.x + otherRect.width + GAP, otherRect.y);
        result.suggestions[moveId] = spot;
        placed.set(moveId, { ...movingRect, x: spot.x, y: spot.y });
        entry.suggestion = { node_id: moveId, x: spot.x, y: spot.y };
      }
      result.overlaps.push(entry);
    }
  }

  // 3. Edge segment crossings (straight lines between node centers).
  const segments: { id: string; a: Point; b: Point }[] = [];
  for (const edge of Array.isArray(graph?.edges) ? graph.edges : []) {
    if (!edge || typeof edge.from !== 'string' || typeof edge.to !== 'string') continue;
    if (edge.from === edge.to) continue;
    const ra = rects.get(edge.from);
    const rb = rects.get(edge.to);
    if (!ra || !rb) continue;
    segments.push({
      id: String(edge.id ?? ''),
      a: { x: ra.x + ra.width / 2, y: ra.y + ra.height / 2 },
      b: { x: rb.x + rb.width / 2, y: rb.y + rb.height / 2 },
    });
  }
  for (let i = 0; i < segments.length; i += 1) {
    for (let j = i + 1; j < segments.length; j += 1) {
      const ea = segments[i]!;
      const eb = segments[j]!;
      const hit = segmentIntersection(ea.a, ea.b, eb.a, eb.b);
      if (!hit) continue;
      result.crossings.push({
        edge_a: ea.id,
        edge_b: eb.id,
        x: round2(hit.x),
        y: round2(hit.y),
      });
    }
  }

  // 4. Dangling edges: endpoints missing from the graph.
  const nodeIds = new Set<string>();
  for (const node of graphNodes) nodeIds.add(node.id);
  for (const edge of Array.isArray(graph?.edges) ? graph.edges : []) {
    if (!edge) continue;
    const edgeId = String(edge.id ?? '');
    if (typeof edge.from !== 'string' || !nodeIds.has(edge.from)) {
      result.dangling_edges.push({ edge_id: edgeId, missing: String(edge.from ?? '') });
    }
    if (typeof edge.to !== 'string' || !nodeIds.has(edge.to)) {
      result.dangling_edges.push({ edge_id: edgeId, missing: String(edge.to ?? '') });
    }
  }

  return result;
}

/**
 * Suggested node positions ("fix layout") computed with `computeAutoLayout`.
 * Returns coordinates for every graph node.
 */
export async function suggestLayout(
  graph: BoardGraph,
  layout?: LayoutData,
): Promise<Record<string, { x: number; y: number }>> {
  void layout;
  const auto = await computeAutoLayout(graph);
  const suggestions: Record<string, { x: number; y: number }> = {};
  const seen = new Set<string>();
  for (const node of Array.isArray(graph?.nodes) ? graph.nodes : []) {
    if (!node || typeof node.id !== 'string' || node.id === '' || seen.has(node.id)) continue;
    seen.add(node.id);
    const positioned = auto.nodes[node.id];
    if (positioned) suggestions[node.id] = { x: positioned.x, y: positioned.y };
  }
  return suggestions;
}
