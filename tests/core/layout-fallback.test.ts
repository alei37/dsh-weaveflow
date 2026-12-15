import { describe, expect, it, vi } from 'vitest';

// Simulate an ELK failure: computeAutoLayout must swallow it and use the grid.
vi.mock('elkjs/lib/elk.bundled.js', () => {
  class BrokenElk {
    async layout(): Promise<never> {
      throw new Error('elk exploded');
    }
  }
  return { default: BrokenElk };
});

import { computeAutoLayout, fallbackGridLayout } from '../../packages/core/src/layout';
import type { BoardGraph } from '../../packages/core/src/protocol';

const graph: BoardGraph = {
  schema_version: 1,
  board_id: 'demo',
  paused: false,
  nodes: [
    { id: 'a', kind: 'step' },
    { id: 'b', kind: 'step' },
    { id: 'c', kind: 'gate' },
  ],
  edges: [
    { id: 'e1', from: 'a', to: 'b' },
    { id: 'e2', from: 'b', to: 'c' },
  ],
};

describe('computeAutoLayout fallback', () => {
  it('falls back to fallbackGridLayout when elkjs throws', async () => {
    const layout = await computeAutoLayout(graph);
    expect(layout).toEqual(fallbackGridLayout(graph));
    expect(Object.keys(layout.nodes)).toEqual(['a', 'b', 'c']);
  });

  it('does not throw for empty graphs even when elkjs is broken', async () => {
    const empty: BoardGraph = { schema_version: 1, board_id: 'demo', paused: false, nodes: [], edges: [] };
    const layout = await computeAutoLayout(empty);
    expect(layout.nodes).toEqual({});
  });
});
