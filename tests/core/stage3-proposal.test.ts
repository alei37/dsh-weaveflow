import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  WorkspaceStore,
  type CanvasOp,
} from '../../packages/core/src/index';

const HUMAN = { kind: 'human' as const, name: 'tester' };
const SESSION = (id: string) => ({ kind: 'session' as const, session_id: id });

describe('Stage 3 proposals: ProposalSummary.ops', () => {
  let root: string;
  let store: WorkspaceStore;

  beforeEach(async () => {
    root = await fsp.mkdtemp(path.join(os.tmpdir(), 'weaveflow-stage3-proposal-'));
    store = new WorkspaceStore({ root });
  });

  afterEach(async () => {
    await store.close();
    await fsp.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
  });

  it('exposes cloned structured ops alongside summary and op_count', async () => {
    const created = await store.createBoard({ title: '提议测试', id: 'main' }, HUMAN);
    expect(created.ok, created.error?.message).toBe(true);
    const added = await store.patch(
      'main',
      [{ op: 'add_node', node: { id: 'a', title: '节点A', status: 'ready' } }],
      { actor: HUMAN },
    );
    expect(added.ok, added.error?.message).toBe(true);

    const ops: CanvasOp[] = [
      { op: 'update_node', node_id: 'a', patch: { summary: '提议摘要' } },
      { op: 'add_sticky', note: { id: 's1', text: '便签内容', x: 10, y: 20 } },
    ];
    const proposed = await store.propose('main', { board_id: 'main', reason: '调整摘要', ops }, SESSION('sess-prop'));
    expect(proposed.ok, proposed.error?.message).toBe(true);

    const snapshot = await store.getSnapshot('main', HUMAN);
    const summary = snapshot.proposals.find((proposal) => proposal.id === proposed.proposal_id)!;
    expect(summary).toBeDefined();
    expect(summary.op_count).toBe(2);
    expect(summary.ops).toEqual(ops);

    // Snapshot consumers receive a copy, not the store's live array.
    summary.ops![0] = { op: 'update_node', node_id: 'a', patch: { summary: '被客户端篡改' } } as CanvasOp;
    summary.ops!.push({ op: 'add_sticky', note: { text: '注入' } } as CanvasOp);
    const again = await store.getSnapshot('main', HUMAN);
    const againSummary = again.proposals.find((proposal) => proposal.id === proposed.proposal_id)!;
    expect(againSummary.ops).toEqual(ops);
    expect(againSummary.op_count).toBe(2);

    // Proposal without ops still reports an empty array.
    const snap2 = await store.getSnapshot('main', HUMAN);
    expect(Array.isArray(snap2.proposals[0]!.ops)).toBe(true);
  });
});
