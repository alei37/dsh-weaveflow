/**
 * Stage A (core side): proposal decision echo loop, briefing exposure of human
 * sticky notes / automation / child-board attention, and richer node neighbors.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  BRIEFING_REL,
  WorkspaceStore,
  buildNodeNeighbors,
  buildProposalDecisionNotification,
  jsonCanvasFilename,
  recentProposalDecisions,
  renderWorkspaceBriefing,
  type BoardSnapshot,
  type CanvasOp,
  type GraphEdge,
  type NodeSummary,
  type ProposalSummary,
} from '../../packages/core/src/index';
import type { BriefingStatusCounts } from '../../packages/core/src/briefing';

const HUMAN = { kind: 'human' as const, name: 'tester' };
const SESSION = (id: string) => ({ kind: 'session' as const, session_id: id });
const EMPTY_COUNTS: BriefingStatusCounts = {
  pending: 0,
  ready: 0,
  running: 0,
  waiting_review: 0,
  blocked: 0,
  done: 0,
  failed: 0,
};

describe('Stage A: proposal decision echo', () => {
  let root: string;
  let store: WorkspaceStore;
  let notifications: { sessionId: string; text: string }[];

  beforeEach(async () => {
    root = await fsp.mkdtemp(path.join(os.tmpdir(), 'weaveflow-stage7-core-'));
    notifications = [];
    store = new WorkspaceStore({
      root,
      notifySession: (sessionId, text) => {
        notifications.push({ sessionId, text });
      },
    });
    const created = await store.createBoard({ title: '回声', id: 'main' }, HUMAN);
    expect(created.ok).toBe(true);
    await store.patch('main', [{ op: 'add_node', node: { id: 'a', title: '节点 A', status: 'ready' } }], {
      actor: HUMAN,
    });
  });

  afterEach(async () => {
    await store.close();
    await fsp.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
  });

  async function propose(reason = '调整摘要'): Promise<string> {
    const proposed = await store.propose(
      'main',
      { board_id: 'main', reason, ops: [{ op: 'update_node', node_id: 'a', patch: { summary: '新摘要' } }] as CanvasOp[] },
      SESSION('sess-prop'),
    );
    expect(proposed.ok, proposed.error?.message).toBe(true);
    return proposed.proposal_id!;
  }

  it('records the rejection reason and notifies the proposing session', async () => {
    const proposalId = await propose();
    const result = await store.decideProposal('main', proposalId, 'reject', HUMAN, { reason: '  与验收标准不符  ' });
    expect(result.ok, result.error?.message).toBe(true);
    expect(result.proposal?.status).toBe('rejected');
    expect(result.proposal?.decision).toBe('reject');
    expect(result.proposal?.decision_reason).toBe('与验收标准不符');
    expect(result.proposal?.decided_at).toBeTruthy();

    expect(notifications).toHaveLength(1);
    expect(notifications[0]!.sessionId).toBe('sess-prop');
    expect(notifications[0]!.text).toContain(proposalId);
    expect(notifications[0]!.text).toContain('拒绝');
    expect(notifications[0]!.text).toContain('与验收标准不符');

    // Persisted and re-read from proposals.json.
    const snapshot = await store.getSnapshot('main', HUMAN);
    const summary = snapshot.proposals.find((proposal) => proposal.id === proposalId)!;
    expect(summary.decision_reason).toBe('与验收标准不符');
    expect(summary.decided_by).toBe('tester');
  });

  it('rejects without a reason (explicit empty) and still echoes the decision', async () => {
    const proposalId = await propose();
    const result = await store.decideProposal('main', proposalId, 'reject', HUMAN);
    expect(result.ok).toBe(true);
    expect(result.proposal?.decision_reason).toBeUndefined();
    expect(notifications[0]!.text).toContain('未填写原因');
  });

  it('notifies the proposer with the applied rev on approval', async () => {
    const proposalId = await propose();
    const result = await store.decideProposal('main', proposalId, 'once', HUMAN);
    expect(result.ok, result.error?.message).toBe(true);
    expect(result.applied).toBe(true);
    expect(result.proposal?.status).toBe('approved');
    expect(result.proposal?.applied_rev).toBe(result.rev);
    expect(notifications).toHaveLength(1);
    expect(notifications[0]!.sessionId).toBe('sess-prop');
    expect(notifications[0]!.text).toContain('批准');
    expect(notifications[0]!.text).toContain(`rev ${result.rev}`);
  });

  it('caps and trims decision reasons at 500 chars', async () => {
    const proposalId = await propose();
    const long = '原'.repeat(600);
    const result = await store.decideProposal('main', proposalId, 'reject', HUMAN, { reason: long });
    expect(result.proposal?.decision_reason?.length).toBe(500);
  });
});

describe('Stage A: proposal notification builders', () => {
  it('builds reject / approve / grant messages', () => {
    const rejected = buildProposalDecisionNotification({
      boardTitle: '画板',
      proposalId: 'prop_1',
      decision: 'reject',
      status: 'rejected',
      reason: '原因 A',
    })!;
    expect(rejected).toContain('prop_1');
    expect(rejected).toContain('原因 A');
    expect(rejected).toContain('重新提交');

    const noReason = buildProposalDecisionNotification({
      boardTitle: '画板',
      proposalId: 'prop_2',
      decision: 'reject',
      status: 'rejected',
    })!;
    expect(noReason).toContain('未填写原因');

    const approved = buildProposalDecisionNotification({
      boardTitle: '画板',
      proposalId: 'prop_3',
      decision: 'once',
      status: 'approved',
      appliedRev: 42,
    })!;
    expect(approved).toContain('rev 42');

    const granted = buildProposalDecisionNotification({
      boardTitle: '画板',
      proposalId: 'prop_4',
      decision: 'grant',
      status: 'approved',
      appliedRev: 7,
      granted: true,
    })!;
    expect(granted).toContain('授权');

    expect(
      buildProposalDecisionNotification({ boardTitle: '画板', proposalId: '', decision: 'reject', status: 'rejected' }),
    ).toBeNull();
  });

  it('projects recent decisions newest-first and skips pending/superseded', () => {
    const base = {
      board_id: 'main',
      reason: 'r',
      op_count: 1,
      summary: 's',
      session_id: 's1',
    };
    const proposals: ProposalSummary[] = [
      { ...base, id: 'p1', status: 'pending', created_at: '2026-01-01T00:00:00.000Z' },
      {
        ...base,
        id: 'p2',
        status: 'rejected',
        created_at: '2026-01-03T00:00:00.000Z',
        decision: 'reject',
        decision_reason: '缺测试',
        decided_at: '2026-01-03T01:00:00.000Z',
      },
      {
        ...base,
        id: 'p3',
        status: 'approved',
        created_at: '2026-01-02T00:00:00.000Z',
        decision: 'once',
        applied_rev: 9,
      },
      { ...base, id: 'p4', status: 'superseded', created_at: '2026-01-04T00:00:00.000Z' },
    ];
    const recent = recentProposalDecisions(proposals, 10);
    expect(recent.map((item) => item.id)).toEqual(['p2', 'p3']);
    expect(recent[0]!.decision_reason).toBe('缺测试');
    expect(recent[1]!.applied_rev).toBe(9);
    expect(recentProposalDecisions(proposals, 1).map((item) => item.id)).toEqual(['p2']);
    expect(recentProposalDecisions(undefined)).toEqual([]);
  });
});

/* ------------------------------ neighbors ------------------------------ */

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

describe('Stage A: neighbor handoff fields', () => {
  it('exposes owner/blocker/next_action upstream and owner/gate_mode/next_action downstream', () => {
    const upstream = makeSummary({
      id: 'up',
      title: '上游',
      status: 'blocked',
      owner_session: 'sess-up',
      blocker_reason: '缺数据',
      next_action: '补齐数据后重试',
    });
    const downstream = makeSummary({
      id: 'down',
      title: '下游',
      kind: 'gate',
      status: 'waiting_review',
      owner_session: 'sess-down',
      gate_mode: 'role:qc',
      next_action: '等待质检',
    });
    const focus = makeSummary({ id: 'focus', title: '焦点' });
    const snapshot = makeSnapshot(
      [upstream, focus, downstream],
      [
        { id: 'e1', from: 'up', to: 'focus', edge_type: 'normal' },
        { id: 'e2', from: 'focus', to: 'down', edge_type: 'normal' },
      ],
    );
    const neighbors = buildNodeNeighbors(snapshot, 'focus');
    expect(neighbors.upstream).toHaveLength(1);
    expect(neighbors.upstream[0]).toMatchObject({
      id: 'up',
      owner_session: 'sess-up',
      blocker_reason: '缺数据',
      next_action: '补齐数据后重试',
    });
    expect(neighbors.downstream[0]).toMatchObject({
      id: 'down',
      owner_session: 'sess-down',
      gate_mode: 'role:qc',
      next_action: '等待质检',
    });
    // Absent handoff fields stay null (never undefined), so JSON stays stable.
    const bare = makeSnapshot([makeSummary({ id: 'plain' })], []);
    expect(buildNodeNeighbors(bare, 'plain').upstream).toEqual([]);
  });
});

/* ------------------------------- briefing ------------------------------- */

describe('Stage A: briefing sticky notes / automation / child boards', () => {
  it('renders sticky notes, active automation rules and child-board attention', () => {
    const text = renderWorkspaceBriefing({
      timestamp: '2026-05-05T00:00:00.000Z',
      active_board: {
        meta: { id: 'main', title: '主流程', path: 'workflows/main', pinned: false, archived: false },
        state: {
          board_title: '主流程',
          board_md_rel: 'workflows/main/BOARD.md',
          paused: false,
          rev: 3,
          counts: { ...EMPTY_COUNTS, ready: 1, blocked: 1 },
          pending_proposals: 0,
          groups: [],
          summaries: [
            makeSummary({ id: 'a', title: '节点 A', status: 'blocked', blocker_reason: '缺数据' }),
          ],
          notes: [
            { id: 'n1', text: '全局约束：先评审再发布', color: '#fde68a' },
            { id: 'n2', text: '第二条便签' },
          ],
          automation: {
            auto_advance: true,
            rules: [
              { on: "status == 'failed'", notify: ['sess_debug'], enabled: true },
              { on: "status == 'blocked'", notify: ['sess_lead'], enabled: false },
            ],
          },
          board_links: [
            { id: 'child', title: '子流程', done: 2, total: 6, blocked: 1, waiting_review: 2 },
            { id: 'healthy', title: '健康子板', done: 3, total: 3, blocked: 0, waiting_review: 0 },
          ],
        },
      },
    });
    expect(text).toContain('## 画布便签（人类约束）');
    expect(text).toContain('全局约束：先评审再发布');
    expect(text).toContain('第二条便签');
    expect(text).toContain('## 自动流转');
    expect(text).toContain('自动推进：开启 · 生效规则：1 条');
    expect(text).toContain("status == 'failed' → 通知：sess_debug");
    expect(text).not.toContain("status == 'blocked' → 通知");
    expect(text).toContain('## 子画板联动');
    expect(text).toContain('进度：2/6');
    expect(text).toContain('1 个阻塞');
    expect(text).toContain('2 个待审批');
    expect(text).not.toContain('健康子板');
  });

  it('omits the new sections when there is nothing to say', () => {
    const text = renderWorkspaceBriefing({
      timestamp: '2026-05-05T00:00:00.000Z',
      active_board: {
        meta: { id: 'main', title: '主流程', path: 'workflows/main', pinned: false, archived: false },
        state: {
          board_title: '主流程',
          board_md_rel: 'workflows/main/BOARD.md',
          paused: false,
          rev: 1,
          counts: EMPTY_COUNTS,
          pending_proposals: 0,
          groups: [],
          summaries: [],
        },
      },
    });
    expect(text).not.toContain('画布便签');
    expect(text).not.toContain('自动流转');
    expect(text).not.toContain('子画板联动');
  });

  it('writes notes, automation and child-board attention into BRIEFING.md through the store', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'weaveflow-stage7-briefing-'));
    const store = new WorkspaceStore({ root });
    try {
      // Create the parent first so it stays the workspace's default (active) board.
      expect((await store.createBoard({ title: '主流程', id: 'main' }, HUMAN)).ok).toBe(true);
      expect((await store.createBoard({ title: '子流程', id: 'child' }, HUMAN)).ok).toBe(true);
      expect(
        (
          await store.patch(
            'child',
            [
              { op: 'add_node', node: { id: 'c1', title: '子节点', status: 'blocked', blocker_reason: '等待输入' } },
              { op: 'set_paused', paused: true },
            ],
            { actor: HUMAN },
          )
        ).ok,
      ).toBe(true);
      const setup = await store.patch(
        'main',
        [
          {
            op: 'add_node',
            node: { id: 'link', title: '子画板', kind: 'board_link', target_board: 'child', status: 'running' },
          },
          { op: 'add_sticky', note: { id: 'note', text: '发布前必须评审', x: 10, y: 10 } },
          {
            op: 'set_automation',
            automation: { auto_advance: false, rules: [{ on: "status == 'failed'", notify: ['sess_debug'] }] },
          },
        ],
        { actor: HUMAN },
      );
      expect(setup.ok, setup.error?.message).toBe(true);

      const snapshot = await store.getSnapshot('main', HUMAN);
      expect(snapshot.board_links.child).toMatchObject({ blocked: 1, waiting_review: 0, done: 0, total: 1 });

      await store.flushWorkspaceBriefing();
      const text = await fsp.readFile(path.join(root, BRIEFING_REL), 'utf8');
      expect(text).toContain('画布便签');
      expect(text).toContain('发布前必须评审');
      expect(text).toContain('自动推进：关闭');
      expect(text).toContain("status == 'failed' → 通知：sess_debug");
      expect(text).toContain('子画板联动');
      expect(text).toContain('1 个阻塞');
    } finally {
      await store.close();
      await fsp.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
    }
  });
});

describe('Stage A: JSON Canvas export helpers', () => {
  it('builds a safe ASCII download filename', () => {
    expect(jsonCanvasFilename('发布流程', 'main')).toBe('main.canvas');
    expect(jsonCanvasFilename('Release Flow', 'main')).toBe('Release-Flow-main.canvas');
    expect(jsonCanvasFilename('../危险/名称', 'board_1')).toBe('board_1.canvas');
    expect(jsonCanvasFilename('', '')).toBe('board.canvas');
  });
});