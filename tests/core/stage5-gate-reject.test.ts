/**
 * Stage 5 — rejecting a gate must close the human → AI loop:
 *  - `blocker_reason` is written on the rejected gate (comment or default);
 *  - `loop_back` targets are re-opened as `ready` with the reason as
 *    `next_action` (+ directive) unless frozen / degraded / external;
 *  - `reopen_loop_back: false` opts out;
 *  - owner sessions of re-opened nodes are notified after the commit;
 *  - `effects.reopened_loop_back` reports what happened.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  WorkspaceStore,
  parseNodeMarkdown,
  type CanvasOp,
  type WorkspaceStoreOptions,
} from '../../packages/core/src/index';

const HUMAN = { kind: 'human' as const, name: 'tester' };

let root: string;
let store: WorkspaceStore;
let notifications: { sessionId: string; text: string }[];

async function makeStore(extra: Partial<WorkspaceStoreOptions> = {}): Promise<WorkspaceStore> {
  notifications = [];
  return new WorkspaceStore({
    root,
    notifySession: (sessionId, text) => {
      notifications.push({ sessionId, text });
    },
    ...extra,
  });
}

async function read(rel: string): Promise<string> {
  return fsp.readFile(path.join(root, rel), 'utf8');
}

/** A gate `accept` with work node `impl`, `impl -> accept` and `accept -> impl` loop_back. */
async function makeLoopBoard(id = 'loop'): Promise<string> {
  const created = await store.createBoard({ title: '驳回闭环', id }, HUMAN);
  expect(created.ok, created.error?.message).toBe(true);
  const setup = await store.patch(
    id,
    [
      { op: 'add_group', group: { id: 'g1', label: '实现' } },
      {
        op: 'add_node',
        node: {
          id: 'impl',
          title: '实现功能',
          kind: 'step',
          status: 'done',
          owner_session: 'sess-impl',
          summary: '实现完成',
        },
        layout: { x: 0, y: 0, width: 260, height: 130, group_id: 'g1' },
      },
      {
        op: 'add_node',
        node: { id: 'accept', title: '验收评审', kind: 'gate', status: 'waiting_review' },
        layout: { x: 360, y: 0, width: 260, height: 130, group_id: 'g1' },
      },
      { op: 'add_edge', edge: { id: 'e_impl_accept', from: 'impl', to: 'accept', edge_type: 'normal' } },
      { op: 'add_edge', edge: { id: 'e_accept_impl', from: 'accept', to: 'impl', edge_type: 'loop_back', label: '返工' } },
      { op: 'set_paused', paused: true },
    ],
    { actor: HUMAN },
  );
  expect(setup.ok, setup.error?.message).toBe(true);
  return id;
}

async function nodeOf(boardId: string, nodeId: string) {
  const snap = await store.getSnapshot(boardId, HUMAN);
  return snap.nodes.find((node) => node.id === nodeId)!;
}

beforeEach(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), 'weaveflow-gate-reject-'));
  store = await makeStore();
});

afterEach(async () => {
  await store.close();
  await fsp.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
});

describe('Stage 5: gate_decision reject → loop_back reopening', () => {
  it('writes blocker_reason, reopens the loop_back target and notifies its owner', async () => {
    const id = await makeLoopBoard();
    const result = await store.patch(
      id,
      [{ op: 'gate_decision', node_id: 'accept', decision: 'reject', comment: '缺少回归测试，请补充后重提' }],
      { actor: HUMAN },
    );
    expect(result.ok, result.error?.message).toBe(true);
    expect(result.applied).toBe(true);
    expect(result.effects?.reopened_loop_back).toEqual(['impl']);
    expect(result.changes?.some((line) => line.includes('回退节点 impl'))).toBe(true);

    const gate = await nodeOf(id, 'accept');
    expect(gate.status).toBe('blocked');
    expect(gate.blocker_reason).toBe('缺少回归测试，请补充后重提');

    const impl = await nodeOf(id, 'impl');
    expect(impl.status).toBe('ready');
    expect(impl.next_action).toBe('缺少回归测试，请补充后重提');
    expect(impl.owner_session).toBe('sess-impl');

    // The human wording also lands in the node body as a directive so the
    // agent reads it from `node_detail` even without the reason bar.
    const raw = await read(`workflows/${id}/nodes/impl.md`);
    expect(raw).toContain('审批驳回返工：缺少回归测试，请补充后重提');
    const parsed = parseNodeMarkdown(raw);
    expect(parsed.directives.at(-1)?.text).toContain('缺少回归测试，请补充后重提');
    // Gate itself records the decision as a directive too.
    const gateRaw = await read(`workflows/${id}/nodes/accept.md`);
    expect(gateRaw).toContain('审批驳回：缺少回归测试，请补充后重提');

    // Exactly one structured notification for the owner, sent after the commit.
    expect(notifications).toHaveLength(1);
    expect(notifications[0]!.sessionId).toBe('sess-impl');
    expect(notifications[0]!.text).toContain('验收评审');
    expect(notifications[0]!.text).toContain('accept');
    expect(notifications[0]!.text).toContain('impl');
    expect(notifications[0]!.text).toContain('缺少回归测试');
    expect(notifications[0]!.text).toContain('已重新就绪');
  });

  it('uses a default reject reason when the comment is blank', async () => {
    const id = await makeLoopBoard();
    const result = await store.patch(id, [{ op: 'gate_decision', node_id: 'accept', decision: 'reject' }], {
      actor: HUMAN,
    });
    expect(result.ok, result.error?.message).toBe(true);
    const gate = await nodeOf(id, 'accept');
    expect(gate.blocker_reason).toBe('审批被驳回，请按评审意见返工后重新提交');
    const impl = await nodeOf(id, 'impl');
    expect(impl.status).toBe('ready');
    expect(impl.next_action).toBe('审批被驳回，请按评审意见返工后重新提交');
    expect(notifications).toHaveLength(1);
    expect(notifications[0]!.text).toContain('审批被驳回，请按评审意见返工后重新提交');
  });

  it('honors reopen_loop_back: false and never reopens on approval', async () => {
    const optedOut = await makeLoopBoard('opt-out');
    const noReopen = await store.patch(
      optedOut,
      [{ op: 'gate_decision', node_id: 'accept', decision: 'reject', comment: '先记录', reopen_loop_back: false }],
      { actor: HUMAN },
    );
    expect(noReopen.ok, noReopen.error?.message).toBe(true);
    expect(noReopen.effects?.reopened_loop_back).toBeUndefined();
    expect((await nodeOf(optedOut, 'accept')).blocker_reason).toBe('先记录');
    expect((await nodeOf(optedOut, 'impl')).status).toBe('done');
    expect((await nodeOf(optedOut, 'impl')).next_action).toBeNull();
    expect(notifications).toHaveLength(0);

    const approved = await makeLoopBoard('approved');
    const approve = await store.patch(
      approved,
      [{ op: 'gate_decision', node_id: 'accept', decision: 'approve', comment: '验收通过' }],
      { actor: HUMAN },
    );
    expect(approve.ok, approve.error?.message).toBe(true);
    expect(approve.effects?.reopened_loop_back).toBeUndefined();
    const gate = await nodeOf(approved, 'accept');
    expect(gate.status).toBe('done');
    expect(gate.blocker_reason).toBeNull();
    expect((await nodeOf(approved, 'impl')).status).toBe('done');
    expect(notifications).toHaveLength(0);
  });

  it('skips frozen, degraded and externally linked loop_back targets', async () => {
    // 1) Frozen node.
    const frozenBoard = await makeLoopBoard('frozen-target');
    await store.patch(frozenBoard, [{ op: 'set_frozen', target_kind: 'node', target_id: 'impl', frozen: true }], {
      actor: HUMAN,
    });
    let res = await store.patch(
      frozenBoard,
      [{ op: 'gate_decision', node_id: 'accept', decision: 'reject', comment: '冻结目标' }],
      { actor: HUMAN },
    );
    expect(res.ok, res.error?.message).toBe(true);
    expect(res.effects?.reopened_loop_back).toBeUndefined();
    expect((await nodeOf(frozenBoard, 'impl')).status).toBe('done');
    expect((await nodeOf(frozenBoard, 'impl')).next_action).toBeNull();
    expect(notifications).toHaveLength(0);

    // 2) Frozen group.
    const groupBoard = await makeLoopBoard('frozen-group');
    await store.patch(groupBoard, [{ op: 'set_frozen', target_kind: 'group', target_id: 'g1', frozen: true }], {
      actor: HUMAN,
    });
    res = await store.patch(
      groupBoard,
      [{ op: 'gate_decision', node_id: 'accept', decision: 'reject', comment: '冻结分组' }],
      { actor: HUMAN },
    );
    expect(res.ok, res.error?.message).toBe(true);
    expect(res.effects?.reopened_loop_back).toBeUndefined();
    expect(notifications).toHaveLength(0);

    // 3) Degraded front matter.
    const degradedBoard = await makeLoopBoard('degraded-target');
    await fsp.writeFile(
      path.join(root, `workflows/${degradedBoard}/nodes/impl.md`),
      '---\nid: impl\ntitle: 实现功能\nstatus: [unclosed\n---\n# 实现功能\n',
      'utf8',
    );
    await store.getSnapshot(degradedBoard, HUMAN);
    expect((await nodeOf(degradedBoard, 'impl')).degraded).toBe(true);
    res = await store.patch(
      degradedBoard,
      [{ op: 'gate_decision', node_id: 'accept', decision: 'reject', comment: '降级目标' }],
      { actor: HUMAN },
    );
    expect(res.ok, res.error?.message).toBe(true);
    expect(res.effects?.reopened_loop_back).toBeUndefined();
    expect(notifications).toHaveLength(0);

    // 4) Externally linked Markdown is never rewritten.
    const externalBoard = await makeLoopBoard('external-target');
    await fsp.writeFile(path.join(root, 'external-impl.md'), '# 外部文件\n\n不受画布管理。\n', 'utf8');
    res = await store.patch(
      externalBoard,
      [
        {
          op: 'add_node',
          node: { id: 'ext', title: '外部实现', kind: 'step', status: 'done', source: 'external-impl.md' },
          layout: { x: 0, y: 300, width: 260, height: 130 },
        },
        { op: 'add_edge', edge: { id: 'e_ext_loop', from: 'accept', to: 'ext', edge_type: 'loop_back' } },
      ],
      { actor: HUMAN },
    );
    expect(res.ok, res.error?.message).toBe(true);
    const before = await read('external-impl.md');
    res = await store.patch(
      externalBoard,
      [{ op: 'gate_decision', node_id: 'accept', decision: 'reject', comment: '外部目标' }],
      { actor: HUMAN },
    );
    expect(res.ok, res.error?.message).toBe(true);
    // `impl` (internal) is still reopened, but the external file is untouched.
    expect(res.effects?.reopened_loop_back).toEqual(['impl']);
    expect(await read('external-impl.md')).toBe(before);
  });

  it('reopens several loop_back targets once and dedupes owner notifications', async () => {
    const id = await makeLoopBoard('multi');
    const extra = await store.patch(
      id,
      [
        {
          op: 'add_node',
          node: { id: 'impl2', title: '实现第二版', kind: 'step', status: 'done', owner_session: 'sess-impl' },
          layout: { x: 0, y: 300, width: 260, height: 130 },
        },
        { op: 'add_edge', edge: { id: 'e_accept_impl2', from: 'accept', to: 'impl2', edge_type: 'loop_back' } },
      ],
      { actor: HUMAN },
    );
    expect(extra.ok, extra.error?.message).toBe(true);
    const res = await store.patch(
      id,
      [{ op: 'gate_decision', node_id: 'accept', decision: 'reject', comment: '两个节点都要返工' }],
      { actor: HUMAN },
    );
    expect(res.ok, res.error?.message).toBe(true);
    expect(res.effects?.reopened_loop_back).toEqual(['impl', 'impl2']);
    expect((await nodeOf(id, 'impl2')).status).toBe('ready');
    expect((await nodeOf(id, 'impl2')).next_action).toBe('两个节点都要返工');
    expect(notifications).toHaveLength(1);
    expect(notifications[0]!.sessionId).toBe('sess-impl');
  });

  it('keeps the rejection when the target has no owner session', async () => {
    const id = await makeLoopBoard('no-owner');
    const detach = await store.patch(id, [{ op: 'update_node', node_id: 'impl', patch: { owner_session: null } }], {
      actor: HUMAN,
    });
    expect(detach.ok, detach.error?.message).toBe(true);
    const res = await store.patch(
      id,
      [{ op: 'gate_decision', node_id: 'accept', decision: 'reject', comment: '无人负责' }],
      { actor: HUMAN },
    );
    expect(res.ok, res.error?.message).toBe(true);
    expect(res.effects?.reopened_loop_back).toEqual(['impl']);
    expect((await nodeOf(id, 'impl')).status).toBe('ready');
    expect(notifications).toHaveLength(0);
  });

  it('works through a batch containing other ops without dropping the reopen', async () => {
    const id = await makeLoopBoard('batch');
    const res = await store.patch(
      id,
      [
        { op: 'update_node', node_id: 'impl', patch: { summary: '批次内先更新' } },
        { op: 'gate_decision', node_id: 'accept', decision: 'reject', comment: '批次驳回' },
        { op: 'add_sticky', note: { id: 'n1', text: '返工提醒', x: 10, y: 10 } } as CanvasOp,
      ],
      { actor: HUMAN },
    );
    expect(res.ok, res.error?.message).toBe(true);
    expect(res.effects?.reopened_loop_back).toEqual(['impl']);
    const impl = await nodeOf(id, 'impl');
    expect(impl.status).toBe('ready');
    expect(impl.summary).toBe('批次内先更新');
    expect(impl.next_action).toBe('批次驳回');
  });
});