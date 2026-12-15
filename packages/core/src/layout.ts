/**
 * Automatic layout for a board graph.
 *
 * `computeAutoLayout` runs ELK's layered algorithm (LEFT→RIGHT by default) on
 * the graph nodes and edges and returns a fresh `LayoutData` containing only
 * positioned nodes (`groups: []`, `notes: []`, `rev: 0`). Any ELK failure falls
 * back to a deterministic grid (`fallbackGridLayout`), so callers never see a
 * rejection. Output is deterministic for the same graph and options.
 */
import ELK from 'elkjs/lib/elk.bundled.js';
import {
  LAYOUT_SCHEMA_VERSION,
  type BoardGraph,
  type LayoutData,
  type NodeLayout,
  type ViewportState,
} from './protocol';

export interface AutoLayoutOptions {
  /** Layering direction. Defaults to `RIGHT`. */
  direction?: 'RIGHT' | 'DOWN';
  /** Optional per-node sizes (fallback: 268×132, matching schema defaults). */
  sizes?: Record<string, { width: number; height: number }>;
}

/** Mirrors `DEFAULT_NODE_WIDTH` / `DEFAULT_NODE_HEIGHT` in schema.ts. */
const NODE_WIDTH = 268;
const NODE_HEIGHT = 132;
const ORIGIN_X = 60;
const ORIGIN_Y = 60;
const NODE_GAP = 56;
const LAYER_GAP = 96;

const DEFAULT_VIEWPORT: ViewportState = { x: 0, y: 0, zoom: 0.9 };

function resolveSize(
  nodeId: string,
  options?: AutoLayoutOptions,
): { width: number; height: number } {
  const size = options?.sizes?.[nodeId];
  const width = size && typeof size.width === 'number' && Number.isFinite(size.width) && size.width > 0 ? size.width : NODE_WIDTH;
  const height = size && typeof size.height === 'number' && Number.isFinite(size.height) && size.height > 0 ? size.height : NODE_HEIGHT;
  return { width, height };
}

function nodeLayout(
  x: number,
  y: number,
  width: number,
  height: number,
): NodeLayout {
  return {
    x,
    y,
    width,
    height,
    group_id: null,
    color: null,
    frozen: false,
    frozen_by: null,
  };
}

function uniqueGraphNodes(graph: BoardGraph): { id: string; kind: string }[] {
  const nodes: { id: string; kind: string }[] = [];
  const seen = new Set<string>();
  for (const node of Array.isArray(graph?.nodes) ? graph.nodes : []) {
    if (!node || typeof node.id !== 'string' || node.id === '') continue;
    if (seen.has(node.id)) continue;
    seen.add(node.id);
    nodes.push({ id: node.id, kind: String(node.kind ?? 'step') });
  }
  return nodes;
}

function emptyLayout(): LayoutData {
  return {
    schema_version: LAYOUT_SCHEMA_VERSION,
    rev: 0,
    viewport: { ...DEFAULT_VIEWPORT },
    groups: [],
    nodes: {},
    notes: [],
  };
}

/**
 * Deterministic grid fallback: 4 columns, 48px horizontal gap, 56px vertical
 * gap, origin (80, 100) — matches `reconcileLayoutWithGraph` in schema.ts.
 */
export function fallbackGridLayout(graph: BoardGraph): LayoutData {
  const layout = emptyLayout();
  const columns = 4;
  let placed = 0;
  for (const node of uniqueGraphNodes(graph)) {
    const col = placed % columns;
    const row = Math.floor(placed / columns);
    layout.nodes[node.id] = nodeLayout(
      80 + col * (NODE_WIDTH + 48),
      100 + row * (NODE_HEIGHT + 56),
      NODE_WIDTH,
      NODE_HEIGHT,
    );
    placed += 1;
  }
  return layout;
}

/** True when two node rectangles overlap with a positive area. */
export function rectsOverlap(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

/**
 * Lay out graph nodes with ELK's layered algorithm. Groups, stickies and the
 * viewport are not considered; the returned layout has `rev: 0`,
 * `groups: []`, `notes: []` and one entry per unique graph node. Never throws:
 * any ELK error (or invalid output) returns `fallbackGridLayout(graph)`.
 */
export async function computeAutoLayout(
  graph: BoardGraph,
  options?: AutoLayoutOptions,
): Promise<LayoutData> {
  const nodes = uniqueGraphNodes(graph);
  if (nodes.length === 0) return emptyLayout();
  const direction = options?.direction === 'DOWN' ? 'DOWN' : 'RIGHT';
  const nodeIds = new Set(nodes.map((node) => node.id));

  try {
    const elk = new ELK();
    const children = nodes.map((node) => {
      const size = resolveSize(node.id, options);
      return { id: node.id, width: size.width, height: size.height };
    });
    const edges = (Array.isArray(graph?.edges) ? graph.edges : [])
      .filter(
        (edge) =>
          edge &&
          typeof edge.from === 'string' &&
          typeof edge.to === 'string' &&
          edge.from !== edge.to &&
          nodeIds.has(edge.from) &&
          nodeIds.has(edge.to),
      )
      .map((edge, index) => ({
        id: `edge_${index}_${String(edge.id ?? '')}`,
        sources: [edge.from],
        targets: [edge.to],
      }));

    const result = await elk.layout({
      id: 'root',
      layoutOptions: {
        'elk.algorithm': 'layered',
        'elk.direction': direction,
        'elk.padding': `[top=${ORIGIN_Y},left=${ORIGIN_X},bottom=${ORIGIN_Y},right=${ORIGIN_X}]`,
        'elk.spacing.nodeNode': String(NODE_GAP),
        'elk.layered.spacing.nodeNodeBetweenLayers': String(LAYER_GAP),
        'elk.layered.nodePlacement.strategy': 'NETWORK_SIMPLEX',
        'elk.separateConnectedComponents': 'true',
        'elk.spacing.componentComponent': String(LAYER_GAP),
        'elk.edgeRouting': 'ORTHOGONAL',
      },
      children,
      edges,
    });

    const positioned = new Map<string, { x: number; y: number; width?: number; height?: number }>();
    for (const child of Array.isArray(result?.children) ? result.children : []) {
      if (!child || typeof child.id !== 'string') continue;
      if (typeof child.x !== 'number' || typeof child.y !== 'number') continue;
      if (!Number.isFinite(child.x) || !Number.isFinite(child.y)) continue;
      positioned.set(child.id, {
        x: child.x,
        y: child.y,
        ...(typeof child.width === 'number' && Number.isFinite(child.width) ? { width: child.width } : {}),
        ...(typeof child.height === 'number' && Number.isFinite(child.height) ? { height: child.height } : {}),
      });
    }

    const layout = emptyLayout();
    for (const node of nodes) {
      const pos = positioned.get(node.id);
      if (!pos) throw new Error(`elkjs did not position node ${node.id}`);
      const fallbackSize = resolveSize(node.id, options);
      layout.nodes[node.id] = nodeLayout(
        Math.round(pos.x),
        Math.round(pos.y),
        pos.width !== undefined && pos.width > 0 ? pos.width : fallbackSize.width,
        pos.height !== undefined && pos.height > 0 ? pos.height : fallbackSize.height,
      );
    }
    // Guard against degenerate ELK output: if any pair overlaps, use the grid.
    const placed = Object.values(layout.nodes).map((rect) => ({
      x: rect.x,
      y: rect.y,
      width: rect.width ?? NODE_WIDTH,
      height: rect.height ?? NODE_HEIGHT,
    }));
    if (placed.some((rect) => !Number.isFinite(rect.x) || !Number.isFinite(rect.y))) {
      throw new Error('elkjs returned non-finite coordinates');
    }
    for (let i = 0; i < placed.length; i += 1) {
      for (let j = i + 1; j < placed.length; j += 1) {
        if (rectsOverlap(placed[i]!, placed[j]!)) throw new Error('elkjs returned overlapping nodes');
      }
    }
    return layout;
  } catch {
    return fallbackGridLayout(graph);
  }
}
