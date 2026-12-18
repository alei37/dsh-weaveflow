import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WorkspaceStore } from '../../packages/core/src/index';

const HUMAN = { kind: 'human' as const, name: 'tester' };

describe('gate rejection carries its reason as structured state', () => {
  let root: string;
  let store: WorkspaceStore;

  beforeEach(async () => {
    root = await fsp.mkdtemp(path.join(os.tmpdir(), 'weaveflow-gate-reason-'));
    store = new WorkspaceStore({ root });
  });

  afterEach(async () => {
    await store.close();
    await fsp.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
  });

  it('writes blocker_reason into the gate file, briefing and snapshot', async () => {
    await store.createBoard({ title: '驳回原因', id: 'main' }, HUMAN);
    await store.patch(
      'main',
      [
        { op: 'add_node', node: { id: 'impl', title: '实现', status: 'done' }, layout: { x: 20, y: 20 } },
        {
          op: 'add_node',
          node: { id: 'gate', title: '验收门', kind: 'gate', status: 'waiting_review' },
          layout: { x: 20, y: 160 },
        },
        { op: 'add_edge', edge: { id: 'e1', from: 'impl', to: 'gate' } },
      ],
      { actor: HUMAN },
    );

    const rejected = await store.patch(
      'main',
      [
        {
          op: 'gate_decision',
          node_id: 'gate',
          decision: 'reject',
          comment: '缺少回归测试，请补 e2e 用例',
          reopen_loop_back: false,
        },
      ],
      { actor: HUMAN },
    );
    expect(rejected.ok, rejected.error?.message).toBe(true);

    // 1) The gate's own markdown carries the reason as a first-class field.
    const raw = await fsp.readFile(path.join(root, 'workflows', 'main', 'nodes', 'gate.md'), 'utf8');
    expect(raw).toContain('status: blocked');
    expect(raw).toContain('blocker_reason: 缺少回归测试，请补 e2e 用例');

    // 2) Snapshot/briefing surfaces the same reason so AI tools see it.
    const snapshot = await store.getSnapshot('main', HUMAN);
    const gate = snapshot.nodes.find((node) => node.id === 'gate')!;
    expect(gate.status).toBe('blocked');
    expect(gate.blocker_reason).toBe('缺少回归测试，请补 e2e 用例');

    // 3) The directive audit line records who decided and why.
    expect(raw).toContain('审批驳回：缺少回归测试，请补 e2e 用例');
  });

  it('keeps a default reason for a bare rejection', async () => {
    await store.createBoard({ title: '空原因', id: 'main' }, HUMAN);
    await store.patch(
      'main',
      [{ op: 'add_node', node: { id: 'gate', title: '门', kind: 'gate', status: 'waiting_review' } }],
      { actor: HUMAN },
    );
    await store.patch('main', [{ op: 'gate_decision', node_id: 'gate', decision: 'reject', reopen_loop_back: false }], {
      actor: HUMAN,
    });
    const raw = await fsp.readFile(path.join(root, 'workflows', 'main', 'nodes', 'gate.md'), 'utf8');
    expect(raw).toContain('blocker_reason: 审批被驳回，请按评审意见返工后重新提交');
  });
});
