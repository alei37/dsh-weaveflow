import { describe, expect, it } from 'vitest';
import { computeAutoLayout, fallbackGridLayout } from '../../packages/core/src/layout';
import { rectsOverlap } from '../../packages/core/src/layout';
import type { BoardGraph } from '../../packages/core/src/protocol';

function graph(nodes: string[], edges: [string, string, string?][] = []): BoardGraph {
  return {
    schema_version: 1,
    board_id: 'demo',
    paused: false,
    nodes: nodes.map((id) => ({ id, kind: 'step' })),
    edges: edges.map(([from, to, id], index) => ({ id: id ?? `e${index}`, from, to })),
  };
}

function overlapsOf(layout: { nodes: Record<string, { x: number; y: number; width?: number; height?: number }> }): [string, string][] {
  const ids = Object.keys(layout.nodes);
  const out: [string, string][] = [];
  for (let i = 0; i < ids.length; i += 1) {
    for (let j = i + 1; j < ids.length; j += 1) {
      const a = layout.nodes[ids[i]!]!;
      const b = layout.nodes[ids[j]!]!;
      if (
        rectsOverlap(
          { x: a.x, y: a.y, width: a.width ?? 268, height: a.height ?? 132 },
          { x: b.x, y: b.y, width: b.width ?? 268, height: b.height ?? 132 },
        )
      ) {
        out.push([ids[i]!, ids[j]!]);
      }
    }
  }
  return out;
}

describe('fallbackGridLayout', () => {
  it('positions every node on a deterministic non-overlapping grid', () => {
    const g = graph(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i']);
    const layout = fallbackGridLayout(g);
    expect(layout.schema_version).toBe(1);
    expect(layout.rev).toBe(0);
    expect(layout.groups).toEqual([]);
    expect(layout.notes).toEqual([]);
    expect(Object.keys(layout.nodes)).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i']);
    expect(overlapsOf(layout)).toEqual([]);
    for (const node of Object.values(layout.nodes)) {
      expect(node.width).toBe(268);
      expect(node.height).toBe(132);
      expect(node.group_id).toBeNull();
      expect(node.frozen).toBe(false);
    }
    // Deterministic and independent of repeated calls.
    expect(fallbackGridLayout(g)).toEqual(layout);
    // 4 columns -> e wraps to row 1.
    expect(layout.nodes.e!.x).toBe(layout.nodes.a!.x);
    expect(layout.nodes.e!.y).toBeGreaterThan(layout.nodes.a!.y);
    expect(layout.nodes.b!.x).toBeGreaterThan(layout.nodes.a!.x);
  });

  it('handles empty graphs, duplicate ids and malformed nodes', () => {
    expect(fallbackGridLayout(graph([])).nodes).toEqual({});
    const g: BoardGraph = {
      schema_version: 1,
      board_id: 'x',
      paused: false,
      nodes: [
        { id: 'a', kind: 'step' },
        { id: 'a', kind: 'step' },
        { id: '', kind: 'step' },
        { id: 'b', kind: 'gate' },
      ],
      edges: [],
    };
    const layout = fallbackGridLayout(g);
    expect(Object.keys(layout.nodes)).toEqual(['a', 'b']);
    expect(layout.nodes.b!.x).toBeGreaterThan(layout.nodes.a!.x);
  });
});

describe('computeAutoLayout', () => {
  it('lays out a chain left-to-right by default with no overlap', async () => {
    const g = graph(['a', 'b', 'c'], [
      ['a', 'b'],
      ['b', 'c'],
    ]);
    const layout = await computeAutoLayout(g);
    expect(layout.rev).toBe(0);
    expect(layout.schema_version).toBe(1);
    expect(layout.groups).toEqual([]);
    expect(layout.notes).toEqual([]);
    expect(Object.keys(layout.nodes)).toEqual(['a', 'b', 'c']);
    expect(overlapsOf(layout)).toEqual([]);
    // RIGHT layout: layers advance along x.
    expect(layout.nodes.b!.x).toBeGreaterThan(layout.nodes.a!.x);
    expect(layout.nodes.c!.x).toBeGreaterThan(layout.nodes.b!.x);
    for (const node of Object.values(layout.nodes)) {
      expect(Number.isFinite(node.x)).toBe(true);
      expect(Number.isFinite(node.y)).toBe(true);
      expect(node.x).toBeGreaterThanOrEqual(0);
      expect(layout.viewport).toBeDefined();
    }
  });

  it('is deterministic across runs', async () => {
    const g = graph(['a', 'b', 'c', 'd', 'e'], [
      ['a', 'b'],
      ['a', 'c'],
      ['b', 'd'],
      ['c', 'd'],
      ['d', 'e'],
    ]);
    const first = await computeAutoLayout(g);
    const second = await computeAutoLayout(g);
    expect(first).toEqual(second);
  });

  it('supports DOWN direction', async () => {
    const g = graph(['a', 'b', 'c'], [
      ['a', 'b'],
      ['b', 'c'],
    ]);
    const layout = await computeAutoLayout(g, { direction: 'DOWN' });
    expect(layout.nodes.b!.y).toBeGreaterThan(layout.nodes.a!.y);
    expect(layout.nodes.c!.y).toBeGreaterThan(layout.nodes.b!.y);
    expect(overlapsOf(layout)).toEqual([]);
  });

  it('honours custom sizes and avoids overlap', async () => {
    const g = graph(['a', 'b', 'c'], [
      ['a', 'b'],
      ['b', 'c'],
    ]);
    const layout = await computeAutoLayout(g, {
      sizes: { a: { width: 400, height: 200 }, b: { width: 300, height: 90 } },
    });
    expect(layout.nodes.a!.width).toBe(400);
    expect(layout.nodes.a!.height).toBe(200);
    expect(layout.nodes.b!.width).toBe(300);
    expect(layout.nodes.b!.height).toBe(90);
    expect(layout.nodes.c!.width).toBe(268);
    expect(layout.nodes.c!.height).toBe(132);
    expect(overlapsOf(layout)).toEqual([]);
  });

  it('handles disconnected nodes and duplicate edges', async () => {
    const g = graph(['a', 'b', 'c', 'd', 'e'], [
      ['a', 'b'],
      ['a', 'b'],
      ['c', 'd'],
    ]);
    const layout = await computeAutoLayout(g);
    expect(Object.keys(layout.nodes).sort()).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(overlapsOf(layout)).toEqual([]);
  });

  it('ignores dangling edges, self loops and duplicate node ids', async () => {
    const g: BoardGraph = {
      schema_version: 1,
      board_id: 'x',
      paused: false,
      nodes: [
        { id: 'a', kind: 'step' },
        { id: 'a', kind: 'gate' },
        { id: 'b', kind: 'step' },
      ],
      edges: [
        { id: 'e1', from: 'a', to: 'missing' },
        { id: 'e2', from: 'missing', to: 'b' },
        { id: 'e3', from: 'a', to: 'a' },
        { id: 'e4', from: 'a', to: 'b' },
      ],
    };
    const layout = await computeAutoLayout(g);
    expect(Object.keys(layout.nodes)).toEqual(['a', 'b']);
    expect(overlapsOf(layout)).toEqual([]);
    expect(layout.nodes.b!.x).toBeGreaterThan(layout.nodes.a!.x);
  });

  it('returns an empty layout for an empty graph', async () => {
    const layout = await computeAutoLayout(graph([]));
    expect(layout.nodes).toEqual({});
    expect(layout.groups).toEqual([]);
    expect(layout.notes).toEqual([]);
    expect(layout.rev).toBe(0);
  });

  it('is stable for large graphs with no overlaps', async () => {
    const ids = Array.from({ length: 24 }, (_, i) => `n${i}`);
    const edges: [string, string][] = [];
    for (let i = 0; i < ids.length - 1; i += 1) edges.push([ids[i]!, ids[i + 1]!]);
    for (let i = 0; i < ids.length - 4; i += 4) edges.push([ids[i]!, ids[i + 4]!]);
    const big: BoardGraph = {
      schema_version: 1,
      board_id: 'big',
      paused: false,
      nodes: ids.map((id) => ({ id, kind: 'step' })),
      edges: edges.map(([from, to], i) => ({ id: `e${i}`, from, to })),
    };
    const layout = await computeAutoLayout(big);
    expect(Object.keys(layout.nodes)).toHaveLength(ids.length);
    expect(overlapsOf(layout)).toEqual([]);
  });
});
