/**
 * Export a board as a JSON Canvas 1.0 document (https://jsoncanvas.org).
 *
 * Mapping:
 * - Layout groups → `group` nodes (id `group:<groupId>`), emitted first so
 *   they sit behind the content.
 * - Graph nodes → `text` nodes (id = node id), text rendered from the node
 *   summary (title, kind/status, summary, tags, owner, cover image).
 * - Sticky notes → `text` nodes (id `note:<noteId>`).
 * - Graph edges → edges between exported nodes (id = edge id), pointing
 *   right/left or bottom/top based on relative node positions. Edges whose
 *   endpoints are not both exported are skipped so the document stays valid.
 */
import {
  kindLabel,
  statusLabel,
  type BoardGraph,
  type GraphEdge,
  type GraphNode,
  type LayoutData,
  type NodeSummary,
} from './protocol';

const DEFAULT_NODE_WIDTH = 268;
const DEFAULT_NODE_HEIGHT = 132;
const DEFAULT_STICKY_WIDTH = 220;
const DEFAULT_STICKY_HEIGHT = 120;

export type JsonCanvasSide = 'top' | 'right' | 'bottom' | 'left';

export interface JsonCanvasNode {
  id: string;
  type: 'text' | 'file' | 'link' | 'group';
  x: number;
  y: number;
  width: number;
  height: number;
  color?: string;
  text?: string;
  file?: string;
  subpath?: string;
  url?: string;
  label?: string;
  background?: string;
  backgroundStyle?: 'cover' | 'ratio' | 'repeat';
}

export interface JsonCanvasEdge {
  id: string;
  fromNode: string;
  fromSide?: JsonCanvasSide;
  fromEnd?: 'none' | 'arrow';
  toNode: string;
  toSide?: JsonCanvasSide;
  toEnd?: 'none' | 'arrow';
  color?: string;
  label?: string;
}

export interface JsonCanvasDocument {
  nodes: JsonCanvasNode[];
  edges: JsonCanvasEdge[];
}

export interface JsonCanvasInput {
  graph: BoardGraph;
  layout: LayoutData;
  nodes: NodeSummary[];
}

function finite(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function round(value: number): number {
  return Math.round(value);
}

function colorOf(value: string | null | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function nodeText(node: GraphNode, summary: NodeSummary | undefined): string {
  const title = summary?.title || (typeof node.title === 'string' && node.title !== '' ? node.title : node.id);
  const kind = summary?.kind ?? node.kind;
  const status = summary?.status ?? 'pending';
  const meta: string[] = [kindLabel(kind), statusLabel(status)];
  const owner = summary?.owner_session || summary?.owner_role;
  if (owner) meta.push(String(owner));
  const lines: string[] = [`**${title}**`, meta.join(' · ')];
  if (summary?.summary) lines.push('', summary.summary);
  if (summary?.tags && summary.tags.length > 0) lines.push('', summary.tags.map((tag) => `#${tag}`).join(' '));
  const cover = summary?.cover;
  if (cover && typeof cover.path === 'string' && cover.path !== '') {
    lines.push('', `![${cover.caption ?? title}](${cover.path})`);
  }
  return lines.join('\n');
}

function relativeSides(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
): { fromSide: JsonCanvasSide; toSide: JsonCanvasSide } {
  const acx = a.x + a.width / 2;
  const acy = a.y + a.height / 2;
  const bcx = b.x + b.width / 2;
  const bcy = b.y + b.height / 2;
  const dx = bcx - acx;
  const dy = bcy - acy;
  if (Math.abs(dx) >= Math.abs(dy)) {
    return dx >= 0 ? { fromSide: 'right', toSide: 'left' } : { fromSide: 'left', toSide: 'right' };
  }
  return dy >= 0 ? { fromSide: 'bottom', toSide: 'top' } : { fromSide: 'top', toSide: 'bottom' };
}

function edgeLabel(edge: GraphEdge): string | undefined {
  const label = typeof edge.label === 'string' && edge.label.trim() !== '' ? edge.label.trim() : '';
  const condition = typeof edge.condition === 'string' && edge.condition.trim() !== '' ? edge.condition.trim() : '';
  if (label && condition) return `${label} · ${condition}`;
  return label || condition || undefined;
}

/** Build the JSON Canvas document object. */
export function jsonCanvasDocument(input: JsonCanvasInput): JsonCanvasDocument {
  const graph = input?.graph;
  const layout = input?.layout;
  const summaries = new Map<string, NodeSummary>();
  for (const summary of Array.isArray(input?.nodes) ? input.nodes : []) {
    if (summary && typeof summary.id === 'string') summaries.set(summary.id, summary);
  }

  const canvasNodes: JsonCanvasNode[] = [];
  const nodeRects = new Map<string, { x: number; y: number; width: number; height: number }>();
  const emitted = new Set<string>();

  // 1. Groups (behind everything else).
  for (const group of Array.isArray(layout?.groups) ? layout.groups : []) {
    if (!group || typeof group.id !== 'string' || group.id === '') continue;
    const id = `group:${group.id}`;
    if (emitted.has(id)) continue;
    emitted.add(id);
    const node: JsonCanvasNode = {
      id,
      type: 'group',
      x: round(finite(group.x, 0)),
      y: round(finite(group.y, 0)),
      width: round(finite(group.width, 520)),
      height: round(finite(group.height, 280)),
      label: group.label || group.id,
    };
    const color = colorOf(group.color);
    if (color) node.color = color;
    canvasNodes.push(node);
  }

  // 2. Graph nodes as text nodes (in graph order).
  const graphNodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
  let missingIndex = 0;
  for (const graphNode of graphNodes) {
    if (!graphNode || typeof graphNode.id !== 'string' || graphNode.id === '') continue;
    if (emitted.has(graphNode.id)) continue;
    const layoutNode = layout?.nodes?.[graphNode.id];
    let rect: { x: number; y: number; width: number; height: number };
    if (layoutNode && Number.isFinite(layoutNode.x) && Number.isFinite(layoutNode.y)) {
      rect = {
        x: round(layoutNode.x),
        y: round(layoutNode.y),
        width: round(finite(layoutNode.width, DEFAULT_NODE_WIDTH)),
        height: round(finite(layoutNode.height, DEFAULT_NODE_HEIGHT)),
      };
    } else {
      // Deterministic fallback grid for nodes that have no layout entry yet.
      const col = missingIndex % 4;
      const row = Math.floor(missingIndex / 4);
      rect = {
        x: 80 + col * (DEFAULT_NODE_WIDTH + 48),
        y: 100 + row * (DEFAULT_NODE_HEIGHT + 56),
        width: DEFAULT_NODE_WIDTH,
        height: DEFAULT_NODE_HEIGHT,
      };
      missingIndex += 1;
    }
    emitted.add(graphNode.id);
    nodeRects.set(graphNode.id, rect);
    const textNode: JsonCanvasNode = {
      id: graphNode.id,
      type: 'text',
      ...rect,
      text: nodeText(graphNode, summaries.get(graphNode.id)),
    };
    const color = colorOf(layoutNode?.color);
    if (color) textNode.color = color;
    canvasNodes.push(textNode);
  }

  // 3. Sticky notes as text nodes.
  for (const note of Array.isArray(layout?.notes) ? layout.notes : []) {
    if (!note || typeof note.id !== 'string' || note.id === '') continue;
    const id = `note:${note.id}`;
    if (emitted.has(id)) continue;
    emitted.add(id);
    const textNode: JsonCanvasNode = {
      id,
      type: 'text',
      x: round(finite(note.x, 0)),
      y: round(finite(note.y, 0)),
      width: round(finite(note.width, DEFAULT_STICKY_WIDTH)),
      height: round(finite(note.height, DEFAULT_STICKY_HEIGHT)),
      text: String(note.text ?? ''),
    };
    const color = colorOf(note.color);
    if (color) textNode.color = color;
    canvasNodes.push(textNode);
  }

  // 4. Edges (only when both endpoint nodes are exported).
  const canvasEdges: JsonCanvasEdge[] = [];
  const edgeIds = new Set<string>();
  const graphEdges = Array.isArray(graph?.edges) ? graph.edges : [];
  graphEdges.forEach((edge, index) => {
    if (!edge || typeof edge.from !== 'string' || typeof edge.to !== 'string') return;
    const fromRect = nodeRects.get(edge.from);
    const toRect = nodeRects.get(edge.to);
    if (!fromRect || !toRect) return;
    let id = typeof edge.id === 'string' && edge.id !== '' ? edge.id : `edge_${index}`;
    if (edgeIds.has(id)) id = `${id}#${index}`;
    edgeIds.add(id);
    const { fromSide, toSide } = relativeSides(fromRect, toRect);
    const canvasEdge: JsonCanvasEdge = {
      id,
      fromNode: edge.from,
      fromSide,
      fromEnd: 'none',
      toNode: edge.to,
      toSide,
      toEnd: 'arrow',
    };
    const label = edgeLabel(edge);
    if (label) canvasEdge.label = label;
    if (edge.edge_type === 'loop_back') canvasEdge.color = '1';
    else if (edge.edge_type === 'conditional') canvasEdge.color = '3';
    canvasEdges.push(canvasEdge);
  });

  return { nodes: canvasNodes, edges: canvasEdges };
}

/** Serialize a board as a JSON Canvas 1.0 document (valid JSON). */
export function toJsonCanvas(input: JsonCanvasInput): string {
  return `${JSON.stringify(jsonCanvasDocument(input), null, 2)}\n`;
}

/**
 * Safe download filename for a board export: `<title>-<boardId>.canvas` with
 * filesystem/path characters stripped, falling back to the board id. Kept
 * ASCII-only so the `Content-Disposition` header never needs encoding.
 */
export function jsonCanvasFilename(title: string | null | undefined, boardId: string): string {
  const id = String(boardId ?? '')
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'board';
  const slug = String(title ?? '')
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return `${slug ? `${slug}-` : ''}${id}.canvas`;
}
