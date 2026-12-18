import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  WorkspaceStore,
  buildNodeNeighbors,
  type BoardSnapshot,
  type GraphEdge,
  type NodeSummary,
} from '../../packages/core/src/index';

const HUMAN = { kind: 'human' as const, name: 'tester' };

function makeSummary(partial: Partial<NodeSummary> & { id: string }): NodeSummary {
  return {
    kind: 'step',
    title: partial.id,
    status: 'pending',
    summary: '',
    tags: [],
    owner_session: null,
    owner_role: null,
    source: `workflows/main/nodes/${partial.id}.md`,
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
    ...partial,
  };
}

function makeSnapshot(nodes: NodeSummary[], edges: GraphEdge[]): BoardSnapshot {
  return {
    workspaceKey: '/tmp/ws',
    board: { id: 'main', title: '主流程', path: 'workflows/main', pinned: false, archived: false },
    rev: 1,
    paused: false,
    graph: {
      schema_version: 1,
      board_id: 'main',
      paused: false,
      nodes: nodes.map((node) => ({ id: node.id, kind: node.kind, source: node.source })),
      edges,
    },
    graph_error: null,
    nodes,
    edges,
    layout: { schema_version: 1, rev: 1, groups: [], nodes: {}, notes: [] },
    proposals: [],
    previews: [],
    alerts: [],
    acl_mode: 'role_based',
    board_links: {},
    my_roles: [],
    my_capabilities: [],
    server_time: 0,
  };
}

function reviewNote(nodeId: string, verdict: 'pass' | 'fail' | 'info') {
  return {
    id: `note_${nodeId}`,
    node_id: nodeId,
    ts: '2026-01-02T03:04:05.000Z',
    author: { kind: 'human' as const, name: 'tester' },
    kind: 'review' as const,
    text: '评审',
    verdict,
  };
}

describe('Stage 3 node context: buildNodeNeighbors (pure)', () => {
  const nodes: NodeSummary[] = [
    makeSummary({
      id: 'a',
      title: '上游A',
      status: 'done',
      summary: 'A 摘要',
      outputs: [
        { id: 'o1', path: 'out/a.md', caption: '产物A' },
        { id: 'o2', path: 'out/b.md' },
      ],
      review: reviewNote('a', 'pass'),
    }),
    makeSummary({ id: 'b', title: '目标B', status: 'running' }),
    makeSummary({ id: 'c', title: '下游C', kind: 'gate', status: 'waiting_review', gate_mode: 'human' }),
    makeSummary({ id: 'd', title: '下游D', kind: 'note', status: 'pending' }),
    makeSummary({ id: 'e', title: '上游E', status: 'ready', review: reviewNote('e', 'fail') }),
    makeSummary({ id: 'f', title: '上游F', status: 'pending', review: reviewNote('f', 'info') }),
    makeSummary({ id: 'g', title: '上游G', status: 'pending', review: null }),
    makeSummary({ id: 'iso', title: '孤立', status: 'pending' }),
  ];
  const edges: GraphEdge[] = [
    { id: 'e1', from: 'a', to: 'b', label: '完成后', condition: 'from.status == "done"', edge_type: 'conditional' },
    { id: 'e2', from: 'a', to: 'b' },
    { id: 'e3', from: 'ghost', to: 'b', label: '忽略' },
    { id: 'e4', from: 'b', to: 'c', label: '下一步' },
    { id: 'e5', from: 'b', to: 'c', edge_type: 'loop_back' },
    { id: 'e6', from: 'b', to: 'ghost' },
    { id: 'e7', from: 'b', to: 'd' },
    { id: 'e8', from: 'c', to: 'a', edge_type: 'loop_back' },
    { id: 'e9', from: 'e', to: 'b' },
    { id: 'e10', from: 'f', to: 'b' },
    { id: 'e11', from: 'g', to: 'b' },
  ];
  const snapshot = makeSnapshot(nodes, edges);

  it('returns direct upstream neighbors with outputs, verdict, condition, label and edge type', () => {
    const { upstream, downstream } = buildNodeNeighbors(snapshot, 'b');
    expect(upstream.map((node) => node.id)).toEqual(['a', 'a', 'e', 'f', 'g']);
    expect(upstream).toHaveLength(5);
    expect(downstream.map((node) => node.id)).toEqual(['c', 'c', 'd']);
    expect(downstream).toHaveLength(3);
    expect(upstream[0]).toEqual({
      id: 'a',
      title: '上游A',
      status: 'done',
      summary: 'A 摘要',
      outputs: [
        { path: 'out/a.md', caption: '产物A' },
        { path: 'out/b.md', caption: '' },
      ],
      latest_review_verdict: 'pass',
      owner_session: null,
      blocker_reason: null,
      next_action: null,
      condition: 'from.status == "done"',
      label: '完成后',
      edge_type: 'conditional',
    });
    // Parallel edge yields a second entry with its own edge info.
    expect(upstream[1]).toMatchObject({
      id: 'a',
      title: '上游A',
      condition: null,
      label: null,
      edge_type: 'normal',
      latest_review_verdict: 'pass',
    });
    expect(upstream[2]).toMatchObject({ id: 'e', latest_review_verdict: 'fail' });
    expect(upstream[3]).toMatchObject({ id: 'f', latest_review_verdict: 'info' });
    expect(upstream[4]).toMatchObject({ id: 'g', latest_review_verdict: null });
  });

  it('returns direct downstream neighbors with kind, status and edge info', () => {
    const { upstream, downstream } = buildNodeNeighbors(snapshot, 'b');
    expect(upstream.map((node) => node.id)).toEqual(['a', 'a', 'e', 'f', 'g']);
    expect(downstream[0]).toEqual({
      id: 'c',
      title: '下游C',
      kind: 'gate',
      status: 'waiting_review',
      owner_session: null,
      gate_mode: 'human',
      next_action: null,
      condition: null,
      label: '下一步',
      edge_type: 'normal',
    });
    expect(downstream[1]).toMatchObject({ id: 'c', kind: 'gate', label: null, edge_type: 'loop_back' });
    expect(downstream[2]).toMatchObject({ id: 'd', kind: 'note', status: 'pending', edge_type: 'normal' });
  });

  it('handles cycles, self-loops, missing endpoints and unknown nodes', () => {
    // Cycle a -> b -> c -> a.
    const a = buildNodeNeighbors(snapshot, 'a');
    expect(a.upstream.map((node) => node.id)).toEqual(['c']);
    expect(a.upstream[0]).toMatchObject({ id: 'c', edge_type: 'loop_back', label: null, condition: null });
    expect(a.downstream.map((node) => node.id)).toEqual(['b', 'b']);
    const c = buildNodeNeighbors(snapshot, 'c');
    expect(c.upstream.map((node) => node.id)).toEqual(['b', 'b']);
    expect(c.downstream.map((node) => node.id)).toEqual(['a']);

    // Isolated node and unknown node ids are empty.
    expect(buildNodeNeighbors(snapshot, 'iso')).toEqual({ upstream: [], downstream: [] });
    expect(buildNodeNeighbors(snapshot, 'ghost')).toEqual({ upstream: [], downstream: [] });
    expect(buildNodeNeighbors(snapshot, '')).toEqual({ upstream: [], downstream: [] });

    // Missing endpoints are skipped on both sides.
    const partial = makeSnapshot(
      [makeSummary({ id: 'x', title: 'X' }), makeSummary({ id: 'y', title: 'Y' })],
      [
        { id: 'm1', from: 'missing', to: 'x', label: '无起点' },
        { id: 'm2', from: 'x', to: 'missing', label: '无终点' },
      ],
    );
    expect(buildNodeNeighbors(partial, 'x')).toEqual({ upstream: [], downstream: [] });

    // Self-loop appears on both sides (direct edge is preserved).
    const selfSnapshot = makeSnapshot(
      [makeSummary({ id: 's', title: 'S', status: 'running' })],
      [{ id: 'loop', from: 's', to: 's', label: '自环', condition: 'x', edge_type: 'loop_back' }],
    );
    const self = buildNodeNeighbors(selfSnapshot, 's');
    expect(self.upstream).toHaveLength(1);
    expect(self.upstream[0]).toMatchObject({ id: 's', label: '自环', condition: 'x', edge_type: 'loop_back' });
    expect(self.downstream).toEqual([
      {
        id: 's',
        title: 'S',
        kind: 'step',
        status: 'running',
        owner_session: null,
        gate_mode: null,
        next_action: null,
        condition: 'x',
        label: '自环',
        edge_type: 'loop_back',
      },
    ]);
  });
});

describe('Stage 3 node context: store integration', () => {
  let root: string;
  let store: WorkspaceStore;

  beforeEach(async () => {
    root = await fsp.mkdtemp(path.join(os.tmpdir(), 'weaveflow-stage3-node-context-'));
    store = new WorkspaceStore({ root });
  });

  afterEach(async () => {
    await store.close();
    await fsp.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
  });

  it('builds neighbors from a real BoardSnapshot', async () => {
    const created = await store.createBoard({ title: '主流程', id: 'main' }, HUMAN);
    expect(created.ok, created.error?.message).toBe(true);
    const added = await store.patch(
      'main',
      [
        {
          op: 'add_node',
          node: { id: 'a', title: '上游A', status: 'done', summary: 'A 摘要', body: '# 上游A\n\n正文。\n' },
        },
        { op: 'add_node', node: { id: 'b', title: '目标B', status: 'running', summary: 'B 摘要' } },
        { op: 'add_node', node: { id: 'c', title: '下游C', kind: 'gate', status: 'waiting_review' } },
        {
          op: 'add_edge',
          edge: { id: 'e1', from: 'a', to: 'b', label: '完成后', condition: 'from.status == "done"', edge_type: 'conditional' },
        },
        { op: 'add_edge', edge: { id: 'e2', from: 'b', to: 'c', label: '回退', edge_type: 'loop_back' } },
        { op: 'add_edge', edge: { id: 'e3', from: 'c', to: 'a' } },
        {
          op: 'attach_artifact',
          node_id: 'a',
          output: { id: 'o1', path: 'docs/spec.md', caption: '规格说明' },
        },
        {
          op: 'attach_artifact',
          node_id: 'a',
          output: { id: 'o2', path: 'docs/plan.md' },
        },
      ],
      { actor: HUMAN },
    );
    expect(added.ok, added.error?.message).toBe(true);
    const note = await store.appendNote(
      'main',
      { board_id: 'main', node_id: 'a', kind: 'review', text: '合格', verdict: 'pass' },
      HUMAN,
    );
    expect(note.ok, note.error?.message).toBe(true);

    const snapshot = await store.getSnapshot('main', HUMAN);
    const b = buildNodeNeighbors(snapshot, 'b');
    expect(b.upstream).toHaveLength(1);
    const upstream = b.upstream[0]!;
    expect(upstream).toMatchObject({
      id: 'a',
      title: '上游A',
      status: 'done',
      summary: 'A 摘要',
      latest_review_verdict: 'pass',
      condition: 'from.status == "done"',
      label: '完成后',
      edge_type: 'conditional',
    });
    expect(upstream.outputs).toEqual([
      { path: 'docs/spec.md', caption: '规格说明' },
      { path: 'docs/plan.md', caption: '' },
    ]);
    expect(b.downstream).toEqual([
      {
        id: 'c',
        title: '下游C',
        kind: 'gate',
        status: 'waiting_review',
        owner_session: null,
        gate_mode: 'human',
        next_action: null,
        condition: null,
        label: '回退',
        edge_type: 'loop_back',
      },
    ]);

    const a = buildNodeNeighbors(snapshot, 'a');
    expect(a.upstream).toHaveLength(1);
    expect(a.upstream[0]).toMatchObject({
      id: 'c',
      title: '下游C',
      status: 'waiting_review',
      condition: null,
      label: null,
      edge_type: 'normal',
      latest_review_verdict: null,
      outputs: [],
      summary: '',
    });
    expect(a.downstream.map((node) => node.id)).toEqual(['b']);
    expect(a.downstream[0]).toMatchObject({ id: 'b', kind: 'step', status: 'running', edge_type: 'conditional' });
    expect(buildNodeNeighbors(snapshot, 'missing')).toEqual({ upstream: [], downstream: [] });
  });
});
