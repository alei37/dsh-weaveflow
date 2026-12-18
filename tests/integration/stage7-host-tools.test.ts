/**
 * Stage 7 (host side) integration tests: the AI-facing actionability work.
 *
 *   - `compactNode` exposes the structured hand-off fields `blocker_reason` /
 *     `next_action` in `summary` / `subgraph` / `node_detail.node`.
 *   - `canvas_read(view="briefing")` adds `sticky_notes` (capped),
 *     `automation` (active rules only) and attention-only `board_links`.
 *   - `canvas_read(view="proposals")` echoes decided proposals
 *     (`recent_decisions` / `decisions_hint`) so a rejected session reads the
 *     human's `decision_reason` instead of retrying blindly.
 *   - `canvas_patch` enriches a stale `base_rev` CONFLICT with
 *     `changes_since_rev` + `hint`, while conflicts without `base_rev` keep the
 *     exact old shape (exercised against a stubbed store).
 */
import fsp from 'node:fs/promises';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { registerAgentTools } from '../../packages/host/src/tools';
import { buildConflictContext, conflictHint } from '../../packages/host/src/conflict-context';
import {
  createBoardViaHttp,
  createFakeHost,
  humanPatch,
  makeTempWorkspace,
  runTool,
  toolExec,
  type FakeHost,
} from './host-helpers';

let ws: { root: string; canonicalRoot: string; cleanup: () => Promise<void> };
let host: FakeHost;

const SESS_MAIN = 'sess_main';
const SESS_OTHER = 'sess_other';
const THROTTLE = { maxRetries: 5, retryDelay: 25 };

function agentExec(sessionId = SESS_OTHER): any {
  return toolExec(sessionId, ws.root, {});
}

async function callTool(
  name: string,
  args: Record<string, unknown>,
  sessionId = SESS_OTHER,
): Promise<any> {
  const result = await runTool(host.tools, name, args, agentExec(sessionId));
  expect(result.data, result.value).toBeTruthy();
  return result.data;
}

async function setOpenAcl(boardId: string): Promise<void> {
  const response = await host.request('POST', '/acl', {
    body: {
      workspace: ws.canonicalRoot,
      sessionId: SESS_MAIN,
      board_id: boardId,
      action: 'set_mode',
      mode: 'open',
    },
  });
  expect(response.status, response.text).toBe(200);
  expect(response.json.ok, response.text).toBe(true);
}

async function patchViaHttp(boardId: string, ops: unknown[]): Promise<void> {
  const res = await humanPatch(host, boardId, ops, SESS_MAIN);
  expect(res.status, JSON.stringify(res.json)).toBe(200);
  expect(res.json.ok, JSON.stringify(res.json)).toBe(true);
}

/** Create a board, open its ACL and apply the initial human ops. */
async function withBoard(id: string, title: string, ops: unknown[] = []): Promise<void> {
  await createBoardViaHttp(host, { id, title }, SESS_MAIN);
  await setOpenAcl(id);
  if (ops.length > 0) await patchViaHttp(id, ops);
}

beforeEach(async () => {
  ws = await makeTempWorkspace('weaveflow-stage7-');
  host = await createFakeHost({
    root: ws.root,
    sessions: [
      { sessionId: SESS_MAIN, cwd: ws.root, title: '主会话' },
      { sessionId: SESS_OTHER, cwd: ws.root, title: '协作会话' },
    ],
  });
});

afterEach(async () => {
  await host.dispose();
  await fsp.rm(ws.root, { recursive: true, force: true, ...THROTTLE });
});

describe('Stage 7 host: compactNode hand-off fields', () => {
  it('exposes blocker_reason / next_action in summary, subgraph and node_detail', async () => {
    await withBoard('hand', '交接字段', [
      {
        op: 'add_node',
        node: {
          id: 'stuck',
          title: '阻塞项',
          status: 'blocked',
          blocker_reason: '缺少设计稿',
          next_action: '补充设计稿后重跑',
        },
      },
      { op: 'add_node', node: { id: 'plain', title: '普通项', status: 'ready' } },
    ]);

    const summary = await callTool('canvas_read', { board_id: 'hand', view: 'summary' });
    expect(summary.ok).toBe(true);
    const stuck = summary.nodes.find((node: any) => node.id === 'stuck');
    expect(stuck.blocker_reason).toBe('缺少设计稿');
    expect(stuck.next_action).toBe('补充设计稿后重跑');
    // Empty fields stay absent (compact payload, no null noise).
    const plain = summary.nodes.find((node: any) => node.id === 'plain');
    expect(plain).not.toHaveProperty('blocker_reason');
    expect(plain).not.toHaveProperty('next_action');

    // subgraph projects nodes through the same helper.
    const subgraph = await callTool('canvas_read', {
      board_id: 'hand',
      view: 'subgraph',
      node_id: 'stuck',
    });
    expect(subgraph.ok).toBe(true);
    const subgraphNode = subgraph.nodes.find((node: any) => node.id === 'stuck');
    expect(subgraphNode).toMatchObject({
      blocker_reason: '缺少设计稿',
      next_action: '补充设计稿后重跑',
    });

    // node_detail.node goes through compactNode as well.
    const detail = await callTool('canvas_read', {
      board_id: 'hand',
      view: 'node_detail',
      node_id: 'stuck',
    });
    expect(detail.ok).toBe(true);
    expect(detail.node.blocker_reason).toBe('缺少设计稿');
    expect(detail.node.next_action).toBe('补充设计稿后重跑');
  });

  it('truncates long hand-off text at ~200 chars like the summary field', async () => {
    const longReason = '原因'.repeat(120); // 240 chars
    await withBoard('hand2', '长交接', [
      {
        op: 'add_node',
        node: { id: 'n1', title: '长原因', status: 'blocked', blocker_reason: longReason },
      },
    ]);
    const summary = await callTool('canvas_read', { board_id: 'hand2', view: 'summary' });
    const node = summary.nodes.find((item: any) => item.id === 'n1');
    expect(node.blocker_reason).not.toBe(longReason);
    expect(node.blocker_reason.startsWith('原因')).toBe(true);
    expect(node.blocker_reason).toContain('已截断');
    expect(node.blocker_reason.length).toBeLessThan(longReason.length + 40);
  });
});

describe('Stage 7 host: briefing sticky notes', () => {
  it('caps sticky_notes at 10, reports the overflow count and keeps text compact', async () => {
    const notes = Array.from({ length: 12 }, (_, index) => ({
      op: 'add_sticky',
      note: {
        id: `s${index + 1}`,
        text: `人类约束 ${index + 1}`,
        x: 40,
        y: 40 + index * 10,
        width: 220,
        height: 120,
        ...(index === 0 ? { color: 'amber' } : {}),
      },
    }));
    await withBoard('sticky', '便签简报', notes);

    const briefing = await callTool('canvas_read', { board_id: 'sticky', view: 'briefing' });
    expect(briefing.ok).toBe(true);
    expect(briefing.sticky_notes).toHaveLength(10);
    expect(briefing.sticky_notes.map((note: any) => note.id)).toEqual([
      's1',
      's2',
      's3',
      's4',
      's5',
      's6',
      's7',
      's8',
      's9',
      's10',
    ]);
    expect(briefing.sticky_notes_truncated).toBe(2);
    const first = briefing.sticky_notes[0];
    expect(first.text).toContain('人类约束 1');
    expect(first.color).toBe('amber');
    // No geometry / freeze fields leak into the briefing.
    for (const key of ['x', 'y', 'width', 'height', 'frozen']) {
      expect(first).not.toHaveProperty(key);
    }
    expect(briefing.sticky_notes[1]).not.toHaveProperty('color');

    // Long note text is truncated (~200 chars) instead of payload-bloating.
    const longText = '很长的便签约束'.repeat(40); // 280 chars
    await patchViaHttp('sticky', [{ op: 'update_sticky', note_id: 's1', patch: { text: longText } }]);
    const updated = await callTool('canvas_read', { board_id: 'sticky', view: 'briefing' });
    const updatedFirst = updated.sticky_notes.find((note: any) => note.id === 's1');
    expect(updatedFirst.text).not.toBe(longText);
    expect(updatedFirst.text).toContain('已截断');
    expect(updatedFirst.text.length).toBeLessThan(longText.length);
    // Still capped after the update.
    expect(updated.sticky_notes).toHaveLength(10);
  });
});

describe('Stage 7 host: briefing automation', () => {
  it('reports auto_advance, active_rules_count without disabled rules, and caps rules', async () => {
    const activeOn = Array.from({ length: 11 }, (_, index) => `status == 's${index}'`);
    const disabledOn = "status == 'disabled_rule'";
    const rules = [
      ...activeOn.map((on) => ({ on, notify: ['sess_main'] })),
      { on: disabledOn, notify: ['sess_other'], enabled: false },
    ];
    await withBoard('auto_rules', '自动流转', [
      { op: 'set_automation', automation: { auto_advance: false, rules } },
    ]);

    const briefing = await callTool('canvas_read', { board_id: 'auto_rules', view: 'briefing' });
    expect(briefing.ok).toBe(true);
    expect(briefing.automation.auto_advance).toBe(false);
    // True total counts only enabled rules; the visible list is capped at 10.
    expect(briefing.automation.active_rules_count).toBe(11);
    expect(briefing.automation.rules).toHaveLength(10);
    expect(briefing.automation.rules.map((rule: any) => rule.on)).toEqual(activeOn.slice(0, 10));
    expect(briefing.automation.rules.map((rule: any) => rule.on)).not.toContain(disabledOn);
    for (const rule of briefing.automation.rules) {
      // Exactly {on, notify}: no internal `enabled` flag in the payload.
      expect(Object.keys(rule).sort()).toEqual(['notify', 'on']);
      expect(rule.notify).toEqual(['sess_main']);
    }

    // A board without automation config defaults to auto-advance and no rules.
    await withBoard('auto_default', '默认自动');
    const defaults = await callTool('canvas_read', { board_id: 'auto_default', view: 'briefing' });
    expect(defaults.automation).toEqual({ auto_advance: true, active_rules_count: 0, rules: [] });
  });
});

describe('Stage 7 host: briefing child board links', () => {
  it('includes only child boards that need attention and reports their counts', async () => {
    await createBoardViaHttp(host, { id: 'child_bad', title: '异常子画板' }, SESS_MAIN);
    await patchViaHttp('child_bad', [
      { op: 'add_node', node: { id: 'c_blocked', title: '阻塞', status: 'blocked', blocker_reason: '等待接口' } },
      { op: 'add_node', node: { id: 'c_review', title: '待审批', status: 'waiting_review' } },
      { op: 'add_node', node: { id: 'c_done', title: '完成', status: 'done' } },
      { op: 'add_node', node: { id: 'c_pending', title: '待办', status: 'pending' } },
    ]);
    await createBoardViaHttp(host, { id: 'child_ok', title: '健康子画板' }, SESS_MAIN);
    await patchViaHttp('child_ok', [
      { op: 'add_node', node: { id: 'ok_done', title: '健康完成', status: 'done' } },
    ]);
    await withBoard('parent7', '父画板', [
      { op: 'add_node', node: { id: 'link_bad', title: '异常子画板', kind: 'board_link', target_board: 'child_bad' } },
      { op: 'add_node', node: { id: 'link_ok', title: '健康子画板', kind: 'board_link', target_board: 'child_ok' } },
      { op: 'add_node', node: { id: 'link_ghost', title: '缺失子画板', kind: 'board_link', target_board: 'ghost_board' } },
    ]);

    const briefing = await callTool('canvas_read', { board_id: 'parent7', view: 'briefing' });
    expect(briefing.ok).toBe(true);
    expect(briefing.board_links).toHaveLength(2);
    const bad = briefing.board_links.find((link: any) => link.board_id === 'child_bad');
    expect(bad).toEqual({
      board_id: 'child_bad',
      title: '异常子画板',
      done: 1,
      total: 4,
      paused: false,
      missing: false,
      blocked: 1,
      waiting_review: 1,
    });
    const ghost = briefing.board_links.find((link: any) => link.board_id === 'ghost_board');
    expect(ghost).toMatchObject({ missing: true, done: 0, total: 0, blocked: 0, waiting_review: 0 });
    // A healthy child (nothing blocked / waiting) is omitted entirely.
    expect(briefing.board_links.map((link: any) => link.board_id)).not.toContain('child_ok');
  });

  it('caps board_links at 10 and reports the overflow count', async () => {
    const links = Array.from({ length: 11 }, (_, index) => ({
      op: 'add_node',
      node: { id: `gl${index}`, title: `缺失 ${index}`, kind: 'board_link', target_board: `ghost_${index}` },
    }));
    await withBoard('parent_many', '多子画板', links);
    const briefing = await callTool('canvas_read', { board_id: 'parent_many', view: 'briefing' });
    expect(briefing.board_links).toHaveLength(10);
    expect(briefing.board_links_truncated).toBe(1);
    for (const link of briefing.board_links) expect(link.missing).toBe(true);
  });
});

describe('Stage 7 host: proposals recent decisions', () => {
  async function proposeUpdate(boardId: string, summary: string): Promise<string> {
    const proposed = await callTool('canvas_propose', {
      board_id: boardId,
      reason: '优化摘要',
      ops: [{ op: 'update_node', node_id: 'n1', patch: { summary } }],
    });
    expect(proposed.ok, JSON.stringify(proposed)).toBe(true);
    expect(typeof proposed.proposal_id).toBe('string');
    return proposed.proposal_id as string;
  }

  async function decide(
    boardId: string,
    proposalId: string,
    decision: 'once' | 'grant' | 'reject',
    reason?: string,
  ): Promise<any> {
    const response = await host.request('POST', '/proposal/decide', {
      body: {
        workspace: ws.canonicalRoot,
        board_id: boardId,
        proposal_id: proposalId,
        decision,
        ...(reason !== undefined ? { reason } : {}),
        sessionId: SESS_MAIN,
      },
    });
    expect(response.status, response.text).toBe(200);
    expect(response.json.ok, response.text).toBe(true);
    return response.json.result;
  }

  it('echoes the human rejection reason in recent_decisions', async () => {
    await withBoard('dec_reject', '拒绝回显', [
      { op: 'add_node', node: { id: 'n1', title: '节点', status: 'ready', summary: '初版' } },
    ]);
    const proposalId = await proposeUpdate('dec_reject', '提议版本');

    const pending = await callTool('canvas_read', { board_id: 'dec_reject', view: 'proposals' });
    expect(pending.pending_proposals.map((item: any) => item.id)).toEqual([proposalId]);
    expect(pending.recent_decisions).toEqual([]);
    expect(String(pending.decisions_hint)).toContain('decision_reason');

    const reason = '方案未覆盖回滚策略，请补充后再提交';
    await decide('dec_reject', proposalId, 'reject', reason);

    const after = await callTool('canvas_read', { board_id: 'dec_reject', view: 'proposals' });
    expect(after.pending_proposals).toEqual([]);
    expect(after.recent_decisions).toHaveLength(1);
    const rejected = after.recent_decisions[0];
    expect(rejected).toMatchObject({
      id: proposalId,
      status: 'rejected',
      decision: 'reject',
      decision_reason: reason,
      session_id: SESS_OTHER,
    });
    expect(rejected.reason).toBe('优化摘要');
    expect(typeof rejected.decided_at).toBe('string');
    expect(rejected).not.toHaveProperty('applied_rev');
  });

  it('echoes applied_rev for an approved proposal', async () => {
    await withBoard('dec_approve', '批准回显', [
      { op: 'add_node', node: { id: 'n1', title: '节点', status: 'ready', summary: '初版' } },
    ]);
    const proposalId = await proposeUpdate('dec_approve', '批准后的摘要');
    const result = await decide('dec_approve', proposalId, 'once');
    expect(result.applied).toBe(true);

    const view = await callTool('canvas_read', { board_id: 'dec_approve', view: 'proposals' });
    expect(view.recent_decisions).toHaveLength(1);
    const approved = view.recent_decisions[0];
    expect(approved).toMatchObject({ id: proposalId, status: 'approved', decision: 'once' });
    expect(typeof approved.applied_rev).toBe('number');
    expect(approved.applied_rev).toBeGreaterThan(0);
    expect(approved).not.toHaveProperty('decision_reason');

    // The approval really applied: the node summary is the proposed one.
    const detail = await callTool('canvas_read', {
      board_id: 'dec_approve',
      view: 'node_detail',
      node_id: 'n1',
    });
    expect(detail.node.summary).toBe('批准后的摘要');
  });
});

describe('Stage 7 host: canvas_patch CONFLICT enrichment', () => {
  it('attaches changes_since_rev and a retry hint for a stale base_rev', async () => {
    await withBoard('cf', '冲突', [
      { op: 'add_node', node: { id: 'n1', title: '节点一', status: 'ready', summary: '初版' } },
    ]);
    const layout = await callTool('canvas_read', { board_id: 'cf', view: 'layout' });
    const staleRev = layout.rev as number;
    expect(typeof staleRev).toBe('number');

    // The human moves the board forward after the agent read the rev.
    await patchViaHttp('cf', [
      { op: 'update_node', node_id: 'n1', patch: { summary: '人类改过' } },
    ]);

    const stale = await callTool('canvas_patch', {
      board_id: 'cf',
      base_rev: staleRev,
      ops: [{ op: 'update_node', node_id: 'n1', patch: { summary: '过期写入' } }],
    });
    expect(stale.ok).toBe(false);
    expect(stale.applied).toBe(false);
    expect(stale.error.code).toBe('CONFLICT');
    // The original error object keeps its exact shape (no new error fields).
    expect(Object.keys(stale.error).sort()).toEqual(['code', 'current_rev', 'details', 'message']);
    expect(stale.error.details).toMatchObject({
      current_rev: expect.any(Number),
      expected_rev: staleRev,
    });

    const changes = stale.changes_since_rev;
    expect(changes).toBeTruthy();
    expect(changes.since_rev).toBe(staleRev);
    expect(changes.current_rev).toBe(stale.error.details.current_rev);
    expect(changes.current_rev).toBeGreaterThan(staleRev);
    expect(changes.ops_summary.length).toBeGreaterThanOrEqual(1);
    for (const entry of changes.ops_summary) {
      expect(entry.rev).toBeGreaterThan(staleRev);
    }
    expect(changes.ops_summary.some((entry: any) => entry.node_ids.includes('n1'))).toBe(true);
    expect(changes.ops_summary.some((entry: any) => entry.node_titles.includes('节点一'))).toBe(true);

    expect(typeof stale.hint).toBe('string');
    expect(stale.hint).toContain(`base_rev=${staleRev}`);
    expect(stale.hint).toContain(`rev 已到 ${changes.current_rev}`);
    expect(stale.hint).toContain('canvas_read(view="briefing")');
    expect(stale.hint).toContain('changes_since_rev.ops_summary');
  });

  it('keeps the plain CONFLICT shape when no base_rev was passed (stubbed store)', async () => {
    // The real store can only produce CONFLICT when base_rev was supplied, so
    // the "no base_rev" guard is exercised against a stub that always conflicts.
    const snapshotCalls: string[] = [];
    const stubStore = {
      async resolveBoardId() {
        return 'stub';
      },
      async patch() {
        return {
          ok: false,
          applied: false,
          board_id: 'stub',
          rev: 9,
          error: {
            code: 'CONFLICT',
            message: '画板已更新（当前 rev 9，请求基于 7）',
            details: { current_rev: 9, expected_rev: 7 },
            current_rev: 9,
          },
        };
      },
      async getSnapshot() {
        snapshotCalls.push('getSnapshot');
        return { rev: 9, nodes: [], board: { id: 'stub' } };
      },
      async getBoardActivity() {
        snapshotCalls.push('getBoardActivity');
        return { board_id: 'stub', rev: 9, entries: [] };
      },
    };
    const stubRuntime = {
      root: ws.root,
      store: stubStore,
      syncWatchers() {},
      async forceRefresh() {},
    };
    const tools = new Map<string, any>();
    const adapter = {
      registerTool(definition: any) {
        tools.set(definition.name, definition);
        return { ok: true as const, dispose: () => tools.delete(definition.name) };
      },
    } as any;
    const registry = { async ensure() { return stubRuntime; } } as any;
    registerAgentTools({
      adapter,
      registry,
      logger: { info() {}, warn() {}, error() {}, debug() {} } as any,
    });
    const exec = agentExec();

    const withBase = await runTool(
      tools,
      'canvas_patch',
      { board_id: 'stub', base_rev: 7, ops: [{ op: 'set_paused', paused: true }] },
      exec,
    );
    expect(withBase.data.ok).toBe(false);
    expect(withBase.data.error.code).toBe('CONFLICT');
    expect(withBase.data.changes_since_rev).toMatchObject({ since_rev: 7, current_rev: 9 });
    expect(typeof withBase.data.hint).toBe('string');
    expect(snapshotCalls).toEqual(['getSnapshot', 'getBoardActivity']);

    snapshotCalls.length = 0;
    const withoutBase = await runTool(
      tools,
      'canvas_patch',
      { board_id: 'stub', ops: [{ op: 'set_paused', paused: true }] },
      exec,
    );
    expect(withoutBase.data.ok).toBe(false);
    expect(withoutBase.data.error.code).toBe('CONFLICT');
    expect(withoutBase.data).not.toHaveProperty('changes_since_rev');
    expect(withoutBase.data).not.toHaveProperty('hint');
    // No extra reads on a conflict the caller cannot recover from.
    expect(snapshotCalls).toEqual([]);
  });
});

describe('Stage 7 host: conflict context (pure)', () => {
  it('passes the error through and handles a caller-ahead base_rev', () => {
    const error = { code: 'CONFLICT', message: 'm', details: { current_rev: 5, expected_rev: 9 } };
    const changes = { since_rev: 9, current_rev: 5, ops_summary: [], node_ids: [], notes: [] };
    const context = buildConflictContext({ error, currentRev: 5, baseRev: 9, count: 0, changes });
    // The original error object is reused, never rebuilt.
    expect(context.error).toBe(error);
    expect(context.changes_since_rev).toBe(changes);
    expect(context.hint).toContain('超出当前版本');
    expect(context.hint).toContain('canvas_read(view="briefing")');

    // The normal branch names the current rev, the caller's base and the count.
    const hint = conflictHint(8, 3, 4);
    expect(hint).toContain('rev 已到 8');
    expect(hint).toContain('base_rev=3');
    expect(hint).toContain('4 处变更');
    expect(hint).toContain('changes_since_rev.ops_summary');
  });
});

describe('Stage 7 host: tool descriptions', () => {
  it('documents the new briefing/proposal fields and the conflict diff', () => {
    const read = host.tools.get('canvas_read');
    const viewDescription = String(read.parameters.properties.view.description);
    for (const token of [
      'sticky_notes',
      'sticky_notes_truncated',
      'automation',
      'active_rules_count',
      'board_links',
      'recent_decisions',
      'decision_reason',
      'applied_rev',
    ]) {
      expect(viewDescription, token).toContain(token);
    }
    // The Stage 4 contract tokens stay intact.
    for (const token of ['recent_notes', 'since_rev', 'changes_since_rev', 'running', 'groups', 'id/label/done/total']) {
      expect(viewDescription, token).toContain(token);
    }
    for (const token of ['sticky_notes', 'automation', 'board_links', 'recent_decisions']) {
      expect(String(read.description), token).toContain(token);
    }

    const patchDescription = String(host.tools.get('canvas_patch').description);
    expect(patchDescription).toContain('CONFLICT');
    expect(patchDescription).toContain('changes_since_rev');
  });
});