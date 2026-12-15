import { describe, expect, it } from 'vitest';
import { checkLayout, suggestLayout } from '../../packages/core/src/layout-check';
import { computeAutoLayout } from '../../packages/core/src/layout';
import type { BoardGraph, GroupLayout, LayoutData, NodeLayout } from '../../packages/core/src/protocol';

function graphOf(nodes: string[], edges: [string, string, string?][] = []): BoardGraph {
  return {
    schema_version: 1,
    board_id: 'b1',
    paused: false,
    nodes: nodes.map((id) => ({ id, kind: 'step' })),
    edges: edges.map(([from, to, id], index) => ({ id: id ?? `e${index + 1}`, from, to })),
  };
}

function layoutOf(
  nodes: Record<string, Partial<NodeLayout>>,
  groups: Partial<GroupLayout>[] = [],
  notes: LayoutData['notes'] = [],
): LayoutData {
  const normalized: Record<string, NodeLayout> = {};
  for (const [id, node] of Object.entries(nodes)) {
    normalized[id] = {
      x: node.x ?? 0,
      y: node.y ?? 0,
      width: node.width ?? 200,
      height: node.height ?? 100,
      group_id: node.group_id ?? null,
      color: null,
      frozen: false,
      frozen_by: null,
    };
  }
  return {
    schema_version: 1,
    rev: 1,
    groups: groups.map((group, index) => ({
      id: group.id ?? `g${index + 1}`,
      label: group.label ?? group.id ?? `g${index + 1}`,
      x: group.x ?? 0,
      y: group.y ?? 0,
      width: group.width ?? 400,
      height: group.height ?? 300,
      collapsed: false,
      color: null,
      frozen: false,
      frozen_by: null,
    })),
    nodes: normalized,
    notes,
  };
}

function overlaps(
  a: { x: number; y: number; width?: number; height?: number },
  b: { x: number; y: number; width?: number; height?: number },
): boolean {
  const aw = a.width ?? 200;
  const ah = a.height ?? 100;
  const bw = b.width ?? 200;
  const bh = b.height ?? 100;
  return a.x < b.x + bw && b.x < a.x + aw && a.y < b.y + bh && b.y < a.y + ah;
}

describe('checkLayout: overlaps', () => {
  it('reports pairwise overlaps with area and a non-overlapping suggestion', () => {
    const graph = graphOf(['a', 'b', 'c']);
    const layout = layoutOf({
      a: { x: 0, y: 0, width: 200, height: 100 },
      b: { x: 100, y: 50, width: 200, height: 100 },
      c: { x: 1000, y: 1000 },
    });
    const result = checkLayout(graph, layout);
    expect(result.overlaps).toHaveLength(1);
    const overlap = result.overlaps[0]!;
    expect(overlap.a).toBe('a');
    expect(overlap.b).toBe('b');
    expect(overlap.area).toBe(5000);
    expect(overlap.suggestion).toBeDefined();
    expect(overlap.suggestion!.node_id).toBe('b');
    const suggested = { x: overlap.suggestion!.x, y: overlap.suggestion!.y, width: 200, height: 100 };
    expect(Number.isInteger(suggested.x)).toBe(true);
    expect(Number.isInteger(suggested.y)).toBe(true);
    expect(overlaps(suggested, layout.nodes.a!)).toBe(false);
    expect(overlaps(suggested, layout.nodes.c!)).toBe(false);
    expect(result.suggestions.b).toEqual({ x: overlap.suggestion!.x, y: overlap.suggestion!.y });
    expect(result.out_of_bounds).toEqual([]);
    expect(result.crossings).toEqual([]);
    expect(result.dangling_edges).toEqual([]);
  });

  it('does not report touching edges or disjoint nodes', () => {
    const graph = graphOf(['a', 'b', 'c']);
    const layout = layoutOf({
      a: { x: 0, y: 0, width: 200, height: 100 },
      b: { x: 200, y: 0, width: 200, height: 100 }, // touches a's right edge
      c: { x: 0, y: 100, width: 200, height: 100 }, // touches a's bottom edge
    });
    const result = checkLayout(graph, layout);
    expect(result.overlaps).toEqual([]);
    expect(result.suggestions).toEqual({});
  });

  it('reports every overlapping pair in graph order and skips nodes without layout', () => {
    const graph = graphOf(['a', 'b', 'c', 'missing']);
    const layout = layoutOf({
      a: { x: 0, y: 0, width: 200, height: 100 },
      b: { x: 50, y: 0, width: 200, height: 100 },
      c: { x: 100, y: 0, width: 200, height: 100 },
    });
    const result = checkLayout(graph, layout);
    expect(result.overlaps.map((item) => [item.a, item.b])).toEqual([
      ['a', 'b'],
      ['a', 'c'],
      ['b', 'c'],
    ]);
    // a-b area: 150 * 100; a-c: 100 * 100; b-c: 150 * 100
    expect(result.overlaps.map((item) => item.area)).toEqual([15000, 10000, 15000]);
    // Moving b and c away leaves a in place.
    expect(Object.keys(result.suggestions).sort()).toEqual(['b', 'c']);
    const rectFor = (id: string) => {
      const spot = result.suggestions[id];
      if (!spot) return layout.nodes[id]!;
      return { x: spot.x, y: spot.y, width: 200, height: 100 };
    };
    expect(overlaps(rectFor('a'), rectFor('b'))).toBe(false);
    expect(overlaps(rectFor('a'), rectFor('c'))).toBe(false);
    expect(overlaps(rectFor('b'), rectFor('c'))).toBe(false);
  });

  it('applying suggestions removes the reported overlaps', () => {
    const graph = graphOf(['a', 'b']);
    const layout = layoutOf({
      a: { x: 0, y: 0, width: 200, height: 100 },
      b: { x: 60, y: 20, width: 200, height: 100 },
    });
    const first = checkLayout(graph, layout);
    expect(first.overlaps).toHaveLength(1);
    const next: LayoutData = JSON.parse(JSON.stringify(layout));
    for (const [id, spot] of Object.entries(first.suggestions)) {
      next.nodes[id]!.x = spot.x;
      next.nodes[id]!.y = spot.y;
    }
    expect(checkLayout(graph, next).overlaps).toEqual([]);
  });

  it('is deterministic', () => {
    const graph = graphOf(['a', 'b']);
    const layout = layoutOf({
      a: { x: 0, y: 0, width: 200, height: 100 },
      b: { x: 10, y: 10, width: 200, height: 100 },
    });
    expect(checkLayout(graph, layout)).toEqual(checkLayout(graph, layout));
  });
});

describe('checkLayout: out_of_bounds', () => {
  it('computes overflow in every direction', () => {
    const graph = graphOf(['left', 'right', 'inside']);
    const layout = layoutOf(
      {
        left: { x: 80, y: 150, width: 200, height: 100, group_id: 'g1' },
        right: { x: 350, y: 320, width: 200, height: 100, group_id: 'g1' },
        inside: { x: 280, y: 150, width: 200, height: 100, group_id: 'g1' },
      },
      [{ id: 'g1', x: 100, y: 100, width: 400, height: 300 }],
    );
    const result = checkLayout(graph, layout);
    expect(result.out_of_bounds).toHaveLength(2);
    expect(result.out_of_bounds[0]).toEqual({
      node_id: 'left',
      group_id: 'g1',
      overflow: { left: 20, top: 0, right: 0, bottom: 0 },
    });
    expect(result.out_of_bounds[1]).toEqual({
      node_id: 'right',
      group_id: 'g1',
      overflow: { left: 0, top: 0, right: 50, bottom: 20 },
    });
    // Suggestions bring nodes inside the group with padding.
    expect(result.suggestions.left).toBeDefined();
    expect(result.suggestions.right).toBeDefined();
    const group = layout.groups[0]!;
    for (const id of ['left', 'right']) {
      const spot = result.suggestions[id]!;
      const rect = { x: spot.x, y: spot.y, width: 200, height: 100 };
      expect(rect.x).toBeGreaterThanOrEqual(group.x);
      expect(rect.y).toBeGreaterThanOrEqual(group.y);
      expect(rect.x + rect.width).toBeLessThanOrEqual(group.x + group.width);
      expect(rect.y + rect.height).toBeLessThanOrEqual(group.y + group.height);
    }
    // Inside node: no suggestion.
    expect(result.suggestions.inside).toBeUndefined();
  });

  it('ignores nodes without a group or with a dangling group id', () => {
    const graph = graphOf(['a', 'b']);
    const layout = layoutOf(
      {
        a: { x: 0, y: 0, group_id: null },
        b: { x: 0, y: 0, group_id: 'ghost' },
      },
      [{ id: 'g1', x: 100, y: 100, width: 300, height: 300 }],
    );
    const result = checkLayout(graph, layout);
    expect(result.out_of_bounds).toEqual([]);
  });

  it('avoids colliding with other nodes when suggesting a clamped spot', () => {
    const graph = graphOf(['a', 'b']);
    const layout = layoutOf(
      {
        a: { x: -50, y: 100, width: 200, height: 100, group_id: 'g1' },
        b: { x: 16, y: 100, width: 200, height: 100, group_id: 'g1' },
      },
      [{ id: 'g1', x: 0, y: 0, width: 800, height: 600 }],
    );
    const result = checkLayout(graph, layout);
    expect(result.out_of_bounds.map((item) => item.node_id)).toEqual(['a']);
    const spot = result.suggestions.a!;
    const rect = { x: spot.x, y: spot.y, width: 200, height: 100 };
    expect(overlaps(rect, layout.nodes.b!)).toBe(false);
    expect(rect.x).toBeGreaterThanOrEqual(0);
    expect(rect.x + rect.width).toBeLessThanOrEqual(800);
    expect(rect.y).toBeGreaterThanOrEqual(0);
    expect(rect.y + rect.height).toBeLessThanOrEqual(600);
  });

  it('centers a node that cannot fit inside a tiny group', () => {
    const graph = graphOf(['a']);
    const layout = layoutOf(
      { a: { x: 0, y: 0, width: 200, height: 100, group_id: 'g1' } },
      [{ id: 'g1', x: 100, y: 100, width: 120, height: 80 }],
    );
    const result = checkLayout(graph, layout);
    expect(result.out_of_bounds).toHaveLength(1);
    expect(result.suggestions.a).toEqual({ x: 60, y: 90 });
  });
});

describe('checkLayout: crossings', () => {
  it('detects crossing edge segments at their intersection point', () => {
    const graph = graphOf(['a', 'b', 'c', 'd'], [
      ['a', 'd', 'e1'],
      ['b', 'c', 'e2'],
    ]);
    const layout = layoutOf({
      a: { x: 0, y: 0, width: 100, height: 100 },
      b: { x: 0, y: 300, width: 100, height: 100 },
      c: { x: 400, y: 0, width: 100, height: 100 },
      d: { x: 400, y: 300, width: 100, height: 100 },
    });
    const result = checkLayout(graph, layout);
    expect(result.crossings).toEqual([{ edge_a: 'e1', edge_b: 'e2', x: 250, y: 200 }]);
  });

  it('rounds crossing coordinates to two decimals', () => {
    const graph = graphOf(['a', 'b', 'c', 'd'], [
      ['a', 'd', 'e1'],
      ['b', 'c', 'e2'],
    ]);
    const layout = layoutOf({
      a: { x: 0, y: 0, width: 100, height: 100 }, // center (50, 50)
      b: { x: 0, y: 300, width: 100, height: 100 }, // center (50, 350)
      c: { x: 400, y: 0, width: 100, height: 100 }, // center (450, 50)
      d: { x: 401, y: 300, width: 100, height: 100 }, // center (451, 350)
    });
    const result = checkLayout(graph, layout);
    expect(result.crossings).toHaveLength(1);
    // Lines (50,50)->(451,350) and (50,350)->(450,50).
    expect(result.crossings[0]!.x).toBeCloseTo(250.25, 2);
    expect(result.crossings[0]!.y).toBeCloseTo(199.81, 2);
    expect(result.crossings[0]!.x).toBe(Math.round(result.crossings[0]!.x * 100) / 100);
    expect(result.crossings[0]!.y).toBe(Math.round(result.crossings[0]!.y * 100) / 100);
  });

  it('does not report edges sharing an endpoint or parallel edges', () => {
    const graph = graphOf(['a', 'b', 'c', 'd'], [
      ['a', 'c', 'shared1'],
      ['a', 'd', 'shared2'],
      ['b', 'd', 'p1'],
    ]);
    const layout = layoutOf({
      a: { x: 0, y: 0, width: 100, height: 100 },
      b: { x: 0, y: 300, width: 100, height: 100 },
      c: { x: 400, y: 0, width: 100, height: 100 },
      d: { x: 400, y: 300, width: 100, height: 100 },
    });
    const result = checkLayout(graph, layout);
    expect(result.crossings).toEqual([]);
  });

  it('ignores edges with missing endpoints, self loops, and duplicate edges', () => {
    const graph = graphOf(['a', 'b'], [
      ['a', 'missing', 'dangling'],
      ['a', 'b', 'e1'],
      ['a', 'b', 'e2'],
      ['a', 'a', 'self'],
    ]);
    const layout = layoutOf({
      a: { x: 0, y: 0, width: 100, height: 100 },
      b: { x: 300, y: 0, width: 100, height: 100 },
    });
    const result = checkLayout(graph, layout);
    expect(result.crossings).toEqual([]);
    expect(result.dangling_edges).toEqual([{ edge_id: 'dangling', missing: 'missing' }]);
  });
});

describe('checkLayout: dangling edges', () => {
  it('lists every missing endpoint by node id in edge order', () => {
    const graph = graphOf(['a', 'b'], [
      ['a', 'b', 'ok'],
      ['a', 'ghost', 'e_missing_to'],
      ['ghost1', 'ghost2', 'e_missing_both'],
      ['ghost3', 'b', 'e_missing_from'],
    ]);
    const layout = layoutOf({
      a: { x: 0, y: 0 },
      b: { x: 500, y: 0 },
    });
    const result = checkLayout(graph, layout);
    expect(result.dangling_edges).toEqual([
      { edge_id: 'e_missing_to', missing: 'ghost' },
      { edge_id: 'e_missing_both', missing: 'ghost1' },
      { edge_id: 'e_missing_both', missing: 'ghost2' },
      { edge_id: 'e_missing_from', missing: 'ghost3' },
    ]);
  });
});

describe('checkLayout: robustness and combination', () => {
  it('handles empty graphs and layouts', () => {
    const result = checkLayout(graphOf([]), layoutOf({}));
    expect(result).toEqual({
      overlaps: [],
      out_of_bounds: [],
      crossings: [],
      dangling_edges: [],
      suggestions: {},
    });
  });

  it('does not mutate inputs and reports all problem kinds together', () => {
    const graph = graphOf(['a', 'b', 'c', 'd'], [
      ['a', 'd', 'e1'],
      ['b', 'c', 'e2'],
      ['a', 'ghost', 'e3'],
    ]);
    const layout = layoutOf(
      {
        a: { x: 0, y: 0, width: 100, height: 100, group_id: 'g1' },
        b: { x: 0, y: 300, width: 100, height: 100 },
        c: { x: 400, y: 0, width: 100, height: 100 },
        d: { x: 400, y: 300, width: 100, height: 100 },
      },
      [{ id: 'g1', x: -20, y: 60, width: 160, height: 160 }],
    );
    const before = JSON.parse(JSON.stringify({ graph, layout }));
    const result = checkLayout(graph, layout);
    expect(JSON.parse(JSON.stringify({ graph, layout }))).toEqual(before);
    expect(result.out_of_bounds).toEqual([
      { node_id: 'a', group_id: 'g1', overflow: { left: 0, top: 60, right: 0, bottom: 0 } },
    ]);
    expect(result.crossings).toEqual([{ edge_a: 'e1', edge_b: 'e2', x: 250, y: 200 }]);
    expect(result.dangling_edges).toEqual([{ edge_id: 'e3', missing: 'ghost' }]);
    expect(result.overlaps).toEqual([]);
    // b and c are inside graph but have no group.
    expect(result.suggestions.a).toEqual({ x: 0, y: 76 });
  });

  it('reports overlaps inside a group even when the group is also violated', () => {
    const graph = graphOf(['a', 'b']);
    const layout = layoutOf(
      {
        a: { x: 90, y: 100, width: 200, height: 100, group_id: 'g1' },
        b: { x: 110, y: 100, width: 200, height: 100, group_id: 'g1' },
      },
      [{ id: 'g1', x: 100, y: 100, width: 400, height: 300 }],
    );
    const result = checkLayout(graph, layout);
    expect(result.out_of_bounds.map((item) => item.node_id)).toEqual(['a']);
    expect(result.overlaps.map((item) => [item.a, item.b])).toEqual([['a', 'b']]);
    // b already moved by overlap suggestion? a gets oob suggestion first; the overlap moves b if free.
    expect(result.suggestions.a).toBeDefined();
    expect(result.suggestions.b).toBeDefined();
  });
});

describe('suggestLayout', () => {
  it('returns auto-layout positions for every graph node', async () => {
    const graph = graphOf(['a', 'b', 'c'], [
      ['a', 'b'],
      ['b', 'c'],
    ]);
    const suggestions = await suggestLayout(graph);
    const auto = await computeAutoLayout(graph);
    expect(Object.keys(suggestions)).toEqual(['a', 'b', 'c']);
    for (const id of ['a', 'b', 'c']) {
      expect(suggestions[id]).toEqual({ x: auto.nodes[id]!.x, y: auto.nodes[id]!.y });
    }
    // The suggestion can be applied to make the layout overlap-free.
    const layout = layoutOf({
      a: { x: 0, y: 0, width: 268, height: 132 },
      b: { x: 0, y: 0, width: 268, height: 132 },
      c: { x: 0, y: 0, width: 268, height: 132 },
    });
    expect(checkLayout(graph, layout).overlaps).toHaveLength(3);
    for (const [id, spot] of Object.entries(suggestions)) {
      layout.nodes[id]!.x = spot.x;
      layout.nodes[id]!.y = spot.y;
    }
    const after = checkLayout(graph, layout);
    expect(after.overlaps).toEqual([]);
    expect(after.dangling_edges).toEqual([]);
  });

  it('ignores the existing layout and handles empty graphs', async () => {
    expect(await suggestLayout(graphOf([]))).toEqual({});
    const graph = graphOf(['a', 'b'], [['a', 'b']]);
    const weird = layoutOf({ a: { x: 9999, y: -9999 }, b: { x: -50, y: 0 } });
    expect(await suggestLayout(graph, weird)).toEqual(await suggestLayout(graph));
  });
});
