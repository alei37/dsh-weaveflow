import { describe, expect, it } from 'vitest';
import {
  jsonCanvasDocument,
  toJsonCanvas,
  type JsonCanvasDocument,
  type JsonCanvasEdge,
  type JsonCanvasNode,
} from '../../packages/core/src/canvas-export';
import type { BoardGraph, LayoutData, NodeSummary } from '../../packages/core/src/protocol';

function summary(id: string, overrides: Partial<NodeSummary> = {}): NodeSummary {
  return {
    id,
    kind: 'step',
    title: id,
    status: 'pending',
    summary: '',
    tags: [],
    owner_session: null,
    owner_role: null,
    source: `nodes/${id}.md`,
    source_exists: true,
    internal: false,
    degraded: false,
    issues: [],
    outputs: [],
    cover: null,
    group_id: null,
    frozen: false,
    frozen_by: null,
    notes_count: 0,
    pending_proposals: 0,
    has_directives: false,
    ...overrides,
  };
}

const GRAPH: BoardGraph = {
  schema_version: 1,
  board_id: 'b1',
  paused: false,
  nodes: [
    { id: 'a', kind: 'step', title: 'Graph title a' },
    { id: 'b', kind: 'gate', gate_mode: 'role:qc' },
    { id: 'c', kind: 'note', title: 'Graph title c' },
  ],
  edges: [
    { id: 'e1', from: 'a', to: 'b', label: 'next', condition: 'ok' },
    { id: 'e2', from: 'b', to: 'c', edge_type: 'conditional' },
    { id: 'e3', from: 'a', to: 'ghost' },
    { id: 'e4', from: 'b', to: 'a', edge_type: 'loop_back' },
    { id: 'e5', from: 'c', to: 'a' },
  ],
};

const LAYOUT: LayoutData = {
  schema_version: 1,
  rev: 4,
  groups: [
    { id: 'g1', label: 'Group One', x: 40, y: 20, width: 700, height: 300, collapsed: false, color: '2', frozen: false },
    { id: 'g2', label: '', x: 800, y: 20, width: 300, height: 300, collapsed: false, color: null, frozen: true },
  ],
  nodes: {
    a: { x: 60, y: 60, width: 268, height: 132, group_id: 'g1', color: '4', frozen: false, frozen_by: null },
    b: { x: 400, y: 60, width: 268, height: 132, group_id: 'g1', color: null, frozen: false, frozen_by: null },
    // c intentionally has no layout entry: it falls back to the deterministic grid.
  },
  notes: [
    { id: 'n1', text: 'Remember this', x: 100, y: 400, width: 220, height: 120, color: '3', frozen: false },
    { id: 'n2', text: 'Plain note', x: 400, y: 400, width: 220, height: 120, color: null, frozen: false },
  ],
};

const SUMMARIES: NodeSummary[] = [
  summary('a', {
    kind: 'step',
    title: 'Alpha',
    status: 'running',
    summary: 'Does A',
    tags: ['ui', 'core'],
    owner_session: 'sess_1',
    group_id: 'g1',
    cover: { id: 'img_1', path: 'out/a.png', caption: 'Cover A', pinned: true },
  }),
  summary('b', {
    kind: 'gate',
    title: 'Beta Gate',
    status: 'waiting_review',
    owner_role: 'qc',
    gate_mode: 'role:qc',
  }),
];

function parse(input: Parameters<typeof toJsonCanvas>[0] = { graph: GRAPH, layout: LAYOUT, nodes: SUMMARIES }): JsonCanvasDocument {
  return JSON.parse(toJsonCanvas(input)) as JsonCanvasDocument;
}

function nodeById(doc: JsonCanvasDocument, id: string): JsonCanvasNode | undefined {
  return doc.nodes.find((node) => node.id === id);
}

describe('toJsonCanvas structure', () => {
  it('returns valid JSON with nodes and edges arrays', () => {
    const text = toJsonCanvas({ graph: GRAPH, layout: LAYOUT, nodes: SUMMARIES });
    expect(typeof text).toBe('string');
    const doc = JSON.parse(text) as JsonCanvasDocument;
    expect(Array.isArray(doc.nodes)).toBe(true);
    expect(Array.isArray(doc.edges)).toBe(true);
    expect(text.endsWith('\n')).toBe(true);
    // deterministic
    expect(toJsonCanvas({ graph: GRAPH, layout: LAYOUT, nodes: SUMMARIES })).toBe(text);
    // node ids unique
    const ids = doc.nodes.map((node) => node.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('emits groups first as group nodes with prefixed ids', () => {
    const doc = parse();
    expect(doc.nodes[0]).toEqual({
      id: 'group:g1',
      type: 'group',
      x: 40,
      y: 20,
      width: 700,
      height: 300,
      label: 'Group One',
      color: '2',
    });
    expect(doc.nodes[1]).toEqual({
      id: 'group:g2',
      type: 'group',
      x: 800,
      y: 20,
      width: 300,
      height: 300,
      label: 'g2', // label falls back to the group id
    });
    expect(doc.nodes[1]!.color).toBeUndefined();
  });

  it('renders graph nodes as text nodes in graph order', () => {
    const doc = parse();
    const textIds = doc.nodes.filter((node) => node.id === 'a' || node.id === 'b' || node.id === 'c').map((node) => node.id);
    expect(textIds).toEqual(['a', 'b', 'c']);

    const a = nodeById(doc, 'a')!;
    expect(a.type).toBe('text');
    expect({ x: a.x, y: a.y, width: a.width, height: a.height }).toEqual({ x: 60, y: 60, width: 268, height: 132 });
    expect(a.color).toBe('4');
    expect(a.text).toContain('**Alpha**');
    expect(a.text).toContain('步骤 · 进行中');
    expect(a.text).toContain('Does A');
    expect(a.text).toContain('#ui #core');
    expect(a.text).toContain('sess_1');
    expect(a.text).toContain('![Cover A](out/a.png)');

    const b = nodeById(doc, 'b')!;
    expect(b.color).toBeUndefined();
    expect(b.text).toContain('**Beta Gate**');
    expect(b.text).toContain('审批门 · 待审核');
    expect(b.text).toContain('qc');
    expect(b.text).not.toContain('![');
  });

  it('falls back to the graph title and a deterministic grid position when layout/summary is missing', () => {
    const doc = parse();
    const c = nodeById(doc, 'c')!;
    // no summary for c -> graph title, kind label from graph (note -> 说明)
    expect(c.text).toContain('**Graph title c**');
    expect(c.text).toContain('说明 · 待开始');
    // fallback grid slot 0
    expect({ x: c.x, y: c.y, width: c.width, height: c.height }).toEqual({ x: 80, y: 100, width: 268, height: 132 });

    // Without a title the node id is used.
    const doc2 = parse({
      graph: { schema_version: 1, board_id: 'b', paused: false, nodes: [{ id: 'solo', kind: 'step' }], edges: [] },
      layout: { schema_version: 1, rev: 0, groups: [], nodes: {}, notes: [] },
      nodes: [],
    });
    expect(nodeById(doc2, 'solo')!.text).toContain('**solo**');
  });

  it('renders sticky notes as text nodes with note: ids', () => {
    const doc = parse();
    const n1 = nodeById(doc, 'note:n1')!;
    expect(n1).toEqual({
      id: 'note:n1',
      type: 'text',
      x: 100,
      y: 400,
      width: 220,
      height: 120,
      text: 'Remember this',
      color: '3',
    });
    const n2 = nodeById(doc, 'note:n2')!;
    expect(n2.color).toBeUndefined();
    expect(n2.text).toBe('Plain note');
  });

  it('rounds fractional geometry and applies default sizes', () => {
    const doc = parse({
      graph: { schema_version: 1, board_id: 'b', paused: false, nodes: [{ id: 'x', kind: 'step' }, { id: 'y', kind: 'step' }], edges: [] },
      layout: {
        schema_version: 1,
        rev: 0,
        groups: [{ id: 'g', label: 'G', x: 1.4, y: 2.6, width: 300.5, height: 200.4 }],
        nodes: {
          x: { x: 10.6, y: 20.2 }, // width/height omitted
          y: { x: 300, y: 10, width: 150.4, height: 80.6, color: '' },
        },
        notes: [],
      },
      nodes: [],
    });
    const x = nodeById(doc, 'x')!;
    expect({ x: x.x, y: x.y, width: x.width, height: x.height }).toEqual({ x: 11, y: 20, width: 268, height: 132 });
    const y = nodeById(doc, 'y')!;
    expect({ x: y.x, y: y.y, width: y.width, height: y.height }).toEqual({ x: 300, y: 10, width: 150, height: 81 });
    expect(y.color).toBeUndefined();
    expect(nodeById(doc, 'group:g')).toMatchObject({ x: 1, y: 3, width: 301, height: 200 });
  });
});

describe('toJsonCanvas edges', () => {
  it('emits edges only when both endpoints are exported nodes', () => {
    const doc = parse();
    const edgeIds = doc.edges.map((edge) => edge.id);
    // e1 (a->b), e2 (b->c), e4 (b->a), e5 (c->a) exist; e3 targets ghost and is skipped.
    expect(edgeIds).toEqual(['e1', 'e2', 'e4', 'e5']);
    const ids = new Set(doc.nodes.map((node) => node.id));
    for (const edge of doc.edges) {
      expect(ids.has(edge.fromNode)).toBe(true);
      expect(ids.has(edge.toNode)).toBe(true);
    }
  });

  it('computes sides from relative positions and includes labels', () => {
    const doc = parse();
    const e1 = doc.edges.find((edge) => edge.id === 'e1')!;
    expect(e1).toEqual({
      id: 'e1',
      fromNode: 'a',
      fromSide: 'right',
      fromEnd: 'none',
      toNode: 'b',
      toSide: 'left',
      toEnd: 'arrow',
      label: 'next · ok',
    });
    const e4 = doc.edges.find((edge) => edge.id === 'e4')!;
    expect(e4).toMatchObject({
      fromNode: 'b',
      fromSide: 'left',
      toNode: 'a',
      toSide: 'right',
      color: '1', // loop_back
    });
    const e2 = doc.edges.find((edge) => edge.id === 'e2')!;
    expect(e2).toMatchObject({ fromNode: 'b', toNode: 'c', color: '3' }); // conditional
    // c is at the fallback grid (80,100); b is at (400,60) -> c is left of b.
    expect(e2.fromSide).toBe('left');
    expect(e2.toSide).toBe('right');
    const e5 = doc.edges.find((edge) => edge.id === 'e5')!;
    expect(e5).toMatchObject({ fromNode: 'c', toNode: 'a' });
    expect(e5.label).toBeUndefined();
    expect(e5.color).toBeUndefined();
  });

  it('uses vertical sides for vertical edges', () => {
    const doc = parse({
      graph: {
        schema_version: 1,
        board_id: 'b',
        paused: false,
        nodes: [{ id: 'top', kind: 'step' }, { id: 'bottom', kind: 'step' }],
        edges: [{ id: 'down', from: 'top', to: 'bottom' }, { id: 'up', from: 'bottom', to: 'top' }],
      },
      layout: {
        schema_version: 1,
        rev: 0,
        groups: [],
        nodes: {
          top: { x: 100, y: 0, width: 200, height: 100 },
          bottom: { x: 100, y: 400, width: 200, height: 100 },
        },
        notes: [],
      },
      nodes: [],
    });
    const down = doc.edges.find((edge) => edge.id === 'down')!;
    expect(down).toMatchObject({ fromSide: 'bottom', toSide: 'top' });
    const up = doc.edges.find((edge) => edge.id === 'up')!;
    expect(up).toMatchObject({ fromSide: 'top', toSide: 'bottom' });
  });

  it('keeps edge labels and conditions, handles missing/duplicate ids', () => {
    const doc = parse({
      graph: {
        schema_version: 1,
        board_id: 'b',
        paused: false,
        nodes: [{ id: 'a', kind: 'step' }, { id: 'b', kind: 'step' }],
        edges: [
          { id: '', from: 'a', to: 'b', label: 'only label' } as unknown as BoardGraph['edges'][number],
          { id: 'dup', from: 'a', to: 'b', condition: 'x > 1' },
          { id: 'dup', from: 'b', to: 'a', label: 'second dup' },
        ],
      },
      layout: {
        schema_version: 1,
        rev: 0,
        groups: [],
        nodes: {
          a: { x: 0, y: 0, width: 100, height: 50 },
          b: { x: 300, y: 0, width: 100, height: 50 },
        },
        notes: [],
      },
      nodes: [],
    });
    expect(doc.edges).toHaveLength(3);
    expect(doc.edges[0]!.id).toBe('edge_0');
    expect(doc.edges[0]!.label).toBe('only label');
    expect(doc.edges[1]!.id).toBe('dup');
    expect(doc.edges[1]!.label).toBe('x > 1');
    expect(doc.edges[2]!.id).toBe('dup#2');
    expect(doc.edges[2]!.label).toBe('second dup');
    expect(new Set(doc.edges.map((edge) => edge.id)).size).toBe(3);
  });
});

describe('toJsonCanvas robustness', () => {
  it('handles missing layout entries, malformed nodes, duplicates and empty inputs', () => {
    const empty = parse({
      graph: { schema_version: 1, board_id: 'b', paused: false, nodes: [], edges: [] },
      layout: { schema_version: 1, rev: 0, groups: [], nodes: {}, notes: [] },
      nodes: [],
    });
    expect(empty).toEqual({ nodes: [], edges: [] });

    const doc = parse({
      graph: {
        schema_version: 1,
        board_id: 'b',
        paused: false,
        nodes: [
          { id: 'a', kind: 'step' },
          { id: 'a', kind: 'step' },
          { id: '', kind: 'step' },
          null as unknown as BoardGraph['nodes'][number],
        ],
        edges: [
          { id: 'e', from: 'a', to: 'missing' },
          { id: 'self', from: 'a', to: 'a' },
        ],
      },
      layout: {
        schema_version: 1,
        rev: 0,
        groups: [{ id: '', label: 'x', x: 0, y: 0, width: 10, height: 10 }],
        nodes: {},
        notes: [{ id: 'n', text: '', x: 0, y: 0, width: 10, height: 10 }],
      },
      nodes: [],
    });
    expect(doc.nodes.map((node) => node.id)).toEqual(['a', 'note:n']);
    expect(doc.edges).toEqual([{ id: 'self', fromNode: 'a', fromSide: 'right', fromEnd: 'none', toNode: 'a', toSide: 'left', toEnd: 'arrow' }]);
  });

  it('jsonCanvasDocument returns the same object shape as parsing toJsonCanvas', () => {
    const input = { graph: GRAPH, layout: LAYOUT, nodes: SUMMARIES };
    expect(jsonCanvasDocument(input)).toEqual(JSON.parse(toJsonCanvas(input)));
  });

  it('escapes special characters in text content through JSON serialization', () => {
    const doc = parse({
      graph: { schema_version: 1, board_id: 'b', paused: false, nodes: [{ id: 'a', kind: 'note' }], edges: [] },
      layout: {
        schema_version: 1,
        rev: 0,
        groups: [],
        nodes: { a: { x: 0, y: 0, width: 100, height: 100 } },
        notes: [{ id: 'n', text: 'quotes " here\nand newline', x: 0, y: 0, width: 10, height: 10 }],
      },
      nodes: [summary('a', { title: 'T "quoted"', summary: 'line1\nline2' })],
    });
    expect(nodeById(doc, 'a')!.text).toContain('**T "quoted"**');
    expect(nodeById(doc, 'a')!.text).toContain('line1\nline2');
    expect(nodeById(doc, 'note:n')!.text).toBe('quotes " here\nand newline');
  });

  it('edges use the exported edge shape', () => {
    const doc = parse();
    for (const edge of doc.edges as JsonCanvasEdge[]) {
      expect(typeof edge.id).toBe('string');
      expect(typeof edge.fromNode).toBe('string');
      expect(typeof edge.toNode).toBe('string');
      expect(['top', 'right', 'bottom', 'left']).toContain(edge.fromSide);
      expect(['top', 'right', 'bottom', 'left']).toContain(edge.toSide);
    }
  });
});
