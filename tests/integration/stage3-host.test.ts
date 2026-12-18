/**
 * Stage 3 host integration tests:
 *  - canvas_read node_detail neighbor context (`include_neighbors`)
 *  - canvas_patch permission-denial guidance (`hint` + `canvas_propose` fallback)
 *  - ACL HTTP `set_claim_unassigned` action and claim behavior
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fsp from 'node:fs/promises';
import path from 'node:path';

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

function agentExec(sessionId = SESS_OTHER): any {
  return toolExec(sessionId, ws.root, {});
}

async function callTool(name: string, args: Record<string, unknown>, sessionId = SESS_OTHER): Promise<any> {
  const result = await runTool(host.tools, name, args, agentExec(sessionId));
  expect(result.data, result.value).toBeTruthy();
  return result.data;
}

async function postAcl(body: Record<string, unknown>, sessionId = SESS_MAIN): Promise<{ status: number; json: any; text: string }> {
  const response = await host.request('POST', '/acl', {
    body: { workspace: ws.canonicalRoot, sessionId, ...body },
  });
  return { status: response.status, json: response.json, text: response.text };
}

async function getAcl(query: string, sessionId = SESS_MAIN): Promise<{ status: number; json: any; text: string }> {
  const response = await host.request('GET', `/acl?${query}`, {
    workspace: ws.canonicalRoot,
    sessionId,
  });
  return { status: response.status, json: response.json, text: response.text };
}

function aclPath(boardId: string): string {
  return path.join(ws.root, 'workflows', boardId, 'acl.yaml');
}

async function readAclFile(boardId: string): Promise<string> {
  return fsp.readFile(aclPath(boardId), 'utf8');
}

async function grantRole(boardId: string, sessionId: string, roles: string[]): Promise<void> {
  const response = await postAcl({
    board_id: boardId,
    action: 'grant_session',
    session_id: sessionId,
    roles,
  });
  expect(response.status, response.text).toBe(200);
  expect(response.json.ok).toBe(true);
}

beforeEach(async () => {
  ws = await makeTempWorkspace();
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
  await ws.cleanup();
});

describe('Stage 3 host: canvas_read node_detail neighbors', () => {
  it('exposes include_neighbors in the tool schema', () => {
    const definition = host.tools.get('canvas_read');
    const param = definition.parameters.properties.include_neighbors;
    expect(param).toBeTruthy();
    expect(param.type).toBe('boolean');
    expect(String(param.description)).toContain('node_detail');
    expect(String(param.description)).toContain('默认 true');
    expect(definition.description).toContain('include_neighbors=false');
  });

  it('includes direct upstream/downstream context by default and omits it only on explicit false', async () => {
    await createBoardViaHttp(host, { id: 'nb', title: '邻域' }, SESS_MAIN);
    const setup = await humanPatch(host, 'nb', [
      {
        op: 'add_node',
        node: {
          id: 'a',
          title: '上游节点',
          kind: 'step',
          status: 'done',
          summary: '上游摘要',
          body: 'A 正文-不应出现在邻居里',
        },
      },
      {
        op: 'add_node',
        node: { id: 'b', title: '中心节点', kind: 'step', status: 'running', body: 'B 正文' },
      },
      {
        op: 'add_node',
        node: {
          id: 'c',
          title: '下游节点',
          kind: 'gate',
          gate_mode: 'human',
          status: 'pending',
          body: 'C 正文',
        },
      },
      {
        op: 'attach_artifact',
        node_id: 'a',
        output: { path: 'artifacts/upstream.md', caption: '上游产出说明' },
      },
      {
        op: 'add_edge',
        edge: {
          id: 'e_ab',
          from: 'a',
          to: 'b',
          label: '完成后执行',
          condition: 'a.status == done',
          edge_type: 'normal',
        },
      },
      {
        op: 'add_edge',
        edge: {
          id: 'e_bc',
          from: 'b',
          to: 'c',
          label: '通过后验收',
          condition: 'b.status == done',
          edge_type: 'normal',
        },
      },
    ]);
    expect(setup.status, JSON.stringify(setup.json)).toBe(200);
    expect(setup.json.ok).toBe(true);

    // A human review verdict on the upstream node feeds latest_review_verdict.
    const note = await host.request('POST', '/note', {
      body: {
        workspace: ws.canonicalRoot,
        board_id: 'nb',
        node_id: 'a',
        kind: 'review',
        verdict: 'pass',
        text: '上游评审通过',
        sessionId: SESS_MAIN,
      },
    });
    expect(note.status, note.text).toBe(200);
    expect(note.json.ok).toBe(true);

    // Default (parameter omitted): neighbors are included.
    const detail = await callTool('canvas_read', { board_id: 'nb', view: 'node_detail', node_id: 'b' });
    expect(detail.ok).toBe(true);
    expect(detail.node.id).toBe('b');
    expect(detail.body).toContain('B 正文');
    expect(detail.upstream).toEqual([
      {
        id: 'a',
        title: '上游节点',
        status: 'done',
        summary: '上游摘要',
        outputs: [{ path: 'artifacts/upstream.md', caption: '上游产出说明' }],
        latest_review_verdict: 'pass',
        owner_session: null,
        blocker_reason: null,
        next_action: null,
        condition: 'a.status == done',
        label: '完成后执行',
        edge_type: 'normal',
      },
    ]);
    expect(detail.downstream).toEqual([
      {
        id: 'c',
        title: '下游节点',
        kind: 'gate',
        status: 'pending',
        owner_session: null,
        gate_mode: 'human',
        next_action: null,
        condition: 'b.status == done',
        label: '通过后验收',
        edge_type: 'normal',
      },
    ]);
    // Neighbor context stays compact: no node bodies and no binary payloads.
    const neighborsText = JSON.stringify({ upstream: detail.upstream, downstream: detail.downstream });
    expect(neighborsText).not.toContain('A 正文');
    expect(neighborsText).not.toContain('C 正文');
    expect(neighborsText).not.toContain('base64');

    // Explicit true is the same as the default.
    const explicit = await callTool('canvas_read', {
      board_id: 'nb',
      view: 'node_detail',
      node_id: 'b',
      include_neighbors: true,
    });
    expect(explicit.upstream).toEqual(detail.upstream);
    expect(explicit.downstream).toEqual(detail.downstream);

    // Non-boolean values keep the default (only explicit false disables).
    const nonBoolean = await callTool('canvas_read', {
      board_id: 'nb',
      view: 'node_detail',
      node_id: 'b',
      include_neighbors: 'no',
    });
    expect(nonBoolean.upstream).toEqual(detail.upstream);
    expect(nonBoolean.downstream).toEqual(detail.downstream);

    // Explicit false omits the fields entirely while keeping the detail payload.
    const disabled = await callTool('canvas_read', {
      board_id: 'nb',
      view: 'node_detail',
      node_id: 'b',
      include_neighbors: false,
    });
    expect(disabled.ok).toBe(true);
    expect(disabled.node.id).toBe('b');
    expect(disabled.body).toContain('B 正文');
    expect(disabled).not.toHaveProperty('upstream');
    expect(disabled).not.toHaveProperty('downstream');

    // Unknown node error is unchanged and carries no neighbor payload.
    const missing = await callTool('canvas_read', {
      board_id: 'nb',
      view: 'node_detail',
      node_id: 'ghost',
    });
    expect(missing.ok).toBe(false);
    expect(missing.error.code).toBe('NODE_NOT_FOUND');
    expect(missing).not.toHaveProperty('upstream');
    expect(missing).not.toHaveProperty('downstream');
  });
});

describe('Stage 3 host: briefing running + groups progress', () => {
  it('exposes running nodes and group done/total progress matching BRIEFING.md', async () => {
    const definition = host.tools.get('canvas_read');
    const schemaText = JSON.stringify(definition.parameters.properties.view.description ?? '') + ' ' + String(definition.description ?? '');
    expect(schemaText).toContain('running');
    expect(schemaText).toContain('groups');
    expect(schemaText).toContain('id/label/done/total');

    await createBoardViaHttp(host, { id: 'br', title: '简报对齐' }, SESS_MAIN);
    const setup = await humanPatch(host, 'br', [
      { op: 'add_group', group: { id: 'g_prep', label: '准备' } },
      { op: 'add_group', group: { id: 'g_build', label: '实现' } },
      {
        op: 'add_node',
        node: { id: 'done1', title: '完成项', kind: 'step', status: 'done' },
        layout: { group_id: 'g_prep' },
      },
      {
        op: 'add_node',
        node: {
          id: 'run1',
          title: '进行中任务',
          kind: 'step',
          status: 'running',
          owner_session: SESS_OTHER,
          summary: '正在实现',
          next_action: '补充测试',
        },
        layout: { group_id: 'g_build' },
      },
      {
        op: 'add_node',
        node: { id: 'ready1', title: '就绪项', kind: 'step', status: 'ready', owner_session: SESS_MAIN, summary: '等待开始' },
        layout: { group_id: 'g_build' },
      },
      {
        op: 'add_node',
        node: {
          id: 'free1',
          title: '未分组项',
          kind: 'step',
          status: 'running',
          owner_session: SESS_OTHER,
          summary: '未分组进行中',
        },
      },
    ]);
    expect(setup.status, JSON.stringify(setup.json)).toBe(200);
    expect(setup.json.ok, JSON.stringify(setup.json)).toBe(true);

    const briefing = await callTool('canvas_read', { board_id: 'br', view: 'briefing' });
    expect(briefing.ok).toBe(true);
    expect(briefing.running).toHaveLength(2);
    expect(briefing.running.find((n: any) => n.id === 'run1')).toMatchObject({
      id: 'run1',
      title: '进行中任务',
      status: 'running',
      owner_session: SESS_OTHER,
      summary: '正在实现',
      next_action: '补充测试',
      group_id: 'g_build',
    });
    expect(briefing.running.find((n: any) => n.id === 'free1')).toMatchObject({
      id: 'free1',
      title: '未分组项',
      owner_session: SESS_OTHER,
      summary: '未分组进行中',
    });
    expect(briefing.groups).toEqual([
      { id: 'g_prep', label: '准备', done: 1, total: 1 },
      { id: 'g_build', label: '实现', done: 0, total: 2 },
      { id: '', label: '未分组', done: 0, total: 1 },
    ]);
    // Coordinates/body are still absent from the briefing payload.
    expect(JSON.stringify(briefing)).not.toContain('"x":');
  });

  it('omits the ungrouped bucket when every node belongs to a configured group', async () => {
    await createBoardViaHttp(host, { id: 'br2', title: '分组齐全' }, SESS_MAIN);
    const setup = await humanPatch(host, 'br2', [
      { op: 'add_group', group: { id: 'g1', label: '阶段一' } },
      { op: 'add_node', node: { id: 'n1', title: '节点一', kind: 'step', status: 'done' }, layout: { group_id: 'g1' } },
    ]);
    expect(setup.status, JSON.stringify(setup.json)).toBe(200);
    const briefing = await callTool('canvas_read', { board_id: 'br2', view: 'briefing' });
    expect(briefing.groups).toEqual([{ id: 'g1', label: '阶段一', done: 1, total: 1 }]);
    expect(briefing.running).toEqual([]);
  });
});

describe('Stage 3 host: canvas_patch proposal fallback hint', () => {
  async function setupFallbackBoard(): Promise<void> {
    await createBoardViaHttp(host, { id: 'fb', title: '回退' }, SESS_MAIN);
    const setup = await humanPatch(host, 'fb', [
      {
        op: 'add_node',
        node: { id: 'n1', title: '节点 1', status: 'ready', owner_session: SESS_MAIN, body: '正文' },
      },
      {
        op: 'add_node',
        node: {
          id: 'gate1',
          title: '人工审批门',
          kind: 'gate',
          gate_mode: 'human',
          status: 'waiting_review',
        },
      },
    ]);
    expect(setup.status, JSON.stringify(setup.json)).toBe(200);
    expect(setup.json.ok).toBe(true);
  }

  it('decorates structural FORBIDDEN denials with hint + reusable canvas_propose fallback', async () => {
    await setupFallbackBoard();

    const ops = [{ op: 'add_node', node: { id: 'x', title: '新节点', kind: 'step', status: 'ready' } }];
    const denied = await callTool('canvas_patch', { board_id: 'fb', ops });
    expect(denied.ok).toBe(false);
    expect(denied.applied).toBe(false);
    expect(denied.board_id).toBe('fb');
    expect(denied.error.code).toBe('FORBIDDEN');
    expect(typeof denied.error.message).toBe('string');
    expect(denied.error.message.length).toBeGreaterThan(0);
    // Existing error details are preserved.
    expect(denied.error.details).toMatchObject({ op_index: 0, op: 'add_node' });
    expect(denied.error.details.capability).toEqual(expect.arrayContaining(['topology.write']));

    // New guidance fields.
    expect(typeof denied.hint).toBe('string');
    expect(denied.hint).toContain('canvas_propose');
    expect(denied.hint).toContain('topology.write');
    expect(denied.hint).toContain('reason');
    expect(denied.fallback).toMatchObject({
      tool: 'canvas_propose',
      arguments: { board_id: 'fb' },
    });
    expect(denied.fallback.arguments.ops).toEqual(ops);
    expect(typeof denied.fallback.arguments.reason).toBe('string');
    expect(denied.fallback.arguments.reason.length).toBeGreaterThan(0);
    expect(typeof denied.fallback.note).toBe('string');
    expect(denied.fallback.note.length).toBeGreaterThan(0);

    // Replaying the fallback arguments creates a pending proposal.
    const proposed = await callTool('canvas_propose', denied.fallback.arguments);
    expect(proposed.ok, JSON.stringify(proposed)).toBe(true);
    expect(proposed.status).toBe('pending');
    expect(typeof proposed.proposal_id).toBe('string');
    expect(proposed.proposal_id.length).toBeGreaterThan(0);

    const proposals = await callTool('canvas_read', { board_id: 'fb', view: 'proposals' });
    expect(proposals.ok).toBe(true);
    const pending = proposals.pending_proposals.find((item: any) => item.id === proposed.proposal_id);
    expect(pending).toBeTruthy();
    expect(pending.reason).toBe(denied.fallback.arguments.reason);
    expect(pending.op_count).toBe(ops.length);

    // remove_node with the default board resolves board_id in the fallback.
    const removeOps = [{ op: 'remove_node', node_id: 'n1' }];
    const deniedRemove = await callTool('canvas_patch', { ops: removeOps });
    expect(deniedRemove.ok).toBe(false);
    expect(deniedRemove.error.code).toBe('FORBIDDEN');
    expect(deniedRemove.fallback?.tool).toBe('canvas_propose');
    expect(deniedRemove.fallback.arguments.board_id).toBe('fb');
    expect(deniedRemove.fallback.arguments.ops).toEqual(removeOps);

    // base_rev from the original call is passed through (accepted by canvas_propose).
    const layout = await callTool('canvas_read', { board_id: 'fb', view: 'layout' });
    const baseRevOps = [{ op: 'add_edge', edge: { from: 'n1', to: 'gate1' } }];
    const deniedWithRev = await callTool('canvas_patch', {
      board_id: 'fb',
      base_rev: layout.rev,
      ops: baseRevOps,
    });
    expect(deniedWithRev.ok).toBe(false);
    expect(deniedWithRev.error.code).toBe('FORBIDDEN');
    expect(deniedWithRev.fallback?.tool).toBe('canvas_propose');
    expect(deniedWithRev.fallback.arguments.base_rev).toBe(layout.rev);
    expect(deniedWithRev.fallback.arguments.ops).toEqual(baseRevOps);
  });

  it('decorates owner-scope status denials but leaves non-permission and human-only errors alone', async () => {
    await setupFallbackBoard();
    await grantRole('fb', SESS_OTHER, ['worker']);

    // Worker's owner:self grant does not cover a node owned by sess_main.
    const statusOps = [{ op: 'update_node', node_id: 'n1', patch: { status: 'running' } }];
    const deniedStatus = await callTool('canvas_patch', { board_id: 'fb', ops: statusOps });
    expect(deniedStatus.ok).toBe(false);
    expect(deniedStatus.error.code).toBe('FORBIDDEN');
    expect(deniedStatus.error.details.capability).toEqual(
      expect.arrayContaining(['runtime.write', 'runtime.report']),
    );
    expect(deniedStatus.fallback?.tool).toBe('canvas_propose');
    expect(deniedStatus.fallback.arguments.ops).toEqual(statusOps);
    expect(deniedStatus.fallback.arguments.board_id).toBe('fb');

    // Non-permission INVALID_OP keeps its original shape (no top-level guidance).
    const invalid = await callTool('canvas_patch', { board_id: 'fb', ops: [{ op: 'add_node' }] });
    expect(invalid.ok).toBe(false);
    expect(invalid.error.code).toBe('INVALID_OP');
    expect(invalid.error.details.op_index).toBe(0);
    expect(typeof invalid.error.details.hint).toBe('string');
    expect(invalid).not.toHaveProperty('fallback');
    expect(invalid).not.toHaveProperty('hint');

    // Stale base_rev → CONFLICT (no propose fallback, but a rev-diff hint since
    // the caller opted into rev checking by passing base_rev).
    const layout = await callTool('canvas_read', { board_id: 'fb', view: 'layout' });
    const stale = await callTool('canvas_patch', {
      board_id: 'fb',
      base_rev: layout.rev - 1,
      ops: [{ op: 'update_node', node_id: 'n1', patch: { summary: '过期写入' } }],
    });
    expect(stale.ok).toBe(false);
    expect(stale.error.code).toBe('CONFLICT');
    expect(stale).not.toHaveProperty('fallback');
    expect(typeof stale.hint).toBe('string');
    expect(stale.hint).toContain('base_rev');

    // Human-only gate decision: FORBIDDEN without capability/reason_code → no fallback.
    const humanOnly = await callTool('canvas_patch', {
      board_id: 'fb',
      ops: [{ op: 'gate_decision', node_id: 'gate1', decision: 'approve' }],
    });
    expect(humanOnly.ok).toBe(false);
    expect(humanOnly.error.code).toBe('FORBIDDEN');
    expect(humanOnly).not.toHaveProperty('fallback');
    expect(humanOnly).not.toHaveProperty('hint');

    // Frozen node: FROZEN_BY_HUMAN stays as-is without fallback.
    const freeze = await humanPatch(host, 'fb', [
      { op: 'set_frozen', target_kind: 'node', target_id: 'n1', frozen: true, by: 'human' },
    ]);
    expect(freeze.status, JSON.stringify(freeze.json)).toBe(200);
    expect(freeze.json.ok).toBe(true);
    const frozen = await callTool('canvas_patch', {
      board_id: 'fb',
      ops: [{ op: 'update_node', node_id: 'n1', patch: { summary: '冻结后写入' } }],
    });
    expect(frozen.ok).toBe(false);
    expect(frozen.error.code).toBe('FROZEN_BY_HUMAN');
    expect(frozen).not.toHaveProperty('fallback');
    expect(frozen).not.toHaveProperty('hint');

    // Other tools are never decorated, even on FORBIDDEN.
    const noteDenied = await callTool('canvas_note_append', {
      board_id: 'fb',
      node_id: 'n1',
      kind: 'review',
      verdict: 'fail',
      text: '越权评审',
    });
    expect(noteDenied.ok).toBe(false);
    expect(noteDenied.error.code).toBe('FORBIDDEN');
    expect(noteDenied).not.toHaveProperty('fallback');
    expect(noteDenied).not.toHaveProperty('hint');
  });

  it('decorates auto_layout layout.write denials that arrive without error.details', async () => {
    await createBoardViaHttp(host, { id: 'al', title: '自动排版回退' }, SESS_MAIN);
    const setup = await humanPatch(host, 'al', [
      { op: 'add_node', node: { id: 'n1', title: '节点 1', status: 'ready', body: '正文' } },
    ]);
    expect(setup.status, JSON.stringify(setup.json)).toBe(200);
    // Give the agent topology.write only (no layout.write) so the ops pass but auto_layout is denied.
    const legacy = await postAcl({
      board_id: 'al',
      acl: {
        schema_version: 1,
        mode: 'role_based',
        sessions: {
          [SESS_OTHER]: {
            roles: [],
            grants: [{ capabilities: ['topology.write'], scope: '*' }],
          },
        },
        auto_grants: [],
      },
    });
    expect(legacy.status, legacy.text).toBe(200);
    expect(legacy.json.ok).toBe(true);

    const ops = [{ op: 'add_node', node: { id: 'x', title: '新节点', kind: 'step', status: 'ready' } }];
    const denied = await callTool('canvas_patch', { board_id: 'al', auto_layout: true, ops });
    expect(denied.ok).toBe(false);
    expect(denied.applied).toBe(false);
    expect(denied.error.code).toBe('FORBIDDEN');
    expect(denied.error.message).toContain('layout.write');
    expect(denied.error.details).toBeUndefined();
    expect(denied.hint).toContain('layout.write');
    expect(denied.fallback?.tool).toBe('canvas_propose');
    expect(denied.fallback.arguments.board_id).toBe('al');
    expect(denied.fallback.arguments.ops).toEqual(ops);
    // Only canvas_propose-accepted arguments are emitted (no auto_layout/ticket_id).
    expect(denied.fallback.arguments).not.toHaveProperty('auto_layout');
    expect(denied.fallback.arguments).not.toHaveProperty('ticket_id');

    const proposed = await callTool('canvas_propose', denied.fallback.arguments);
    expect(proposed.ok, JSON.stringify(proposed)).toBe(true);
    expect(proposed.status).toBe('pending');
  });
});

describe('Stage 3 host: ACL set_claim_unassigned action', () => {
  it('persists allow_claim_unassigned, preserves other ACL fields, and gates unassigned-node claims', async () => {
    await createBoardViaHttp(host, { id: 'cl', title: '认领' }, SESS_MAIN);
    const setup = await humanPatch(host, 'cl', [
      { op: 'add_node', node: { id: 'u1', title: '待认领 1', status: 'ready', body: '1' } },
      { op: 'add_node', node: { id: 'u2', title: '待认领 2', status: 'ready', body: '2' } },
      { op: 'add_node', node: { id: 'u3', title: '待认领 3', status: 'ready', body: '3' } },
    ]);
    expect(setup.status, JSON.stringify(setup.json)).toBe(200);
    expect(setup.json.ok).toBe(true);
    const legacy = await postAcl({
      board_id: 'cl',
      acl: {
        schema_version: 1,
        mode: 'role_based',
        sessions: { [SESS_OTHER]: { roles: ['worker'] } },
        auto_grants: [{ session_id: SESS_OTHER, capabilities: ['review.write'], scope: '*' }],
      },
    });
    expect(legacy.status, legacy.text).toBe(200);
    expect(legacy.json.ok).toBe(true);

    // Default (field undefined) in role_based mode: worker may claim a ready unassigned node.
    const initial = await getAcl('board=cl', SESS_MAIN);
    expect(initial.status, initial.text).toBe(200);
    expect(initial.json.acl.allow_claim_unassigned).toBeUndefined();
    expect(initial.json.acl.sessions[SESS_OTHER].roles).toEqual(['worker']);
    expect(initial.json.auto_grants).toHaveLength(1);

    const claimOps = [{ op: 'update_node', node_id: 'u1', patch: { owner_session: SESS_OTHER, status: 'running' } }];
    const claimed = await callTool('canvas_patch', { board_id: 'cl', ops: claimOps });
    expect(claimed.ok, JSON.stringify(claimed)).toBe(true);
    const claimedDetail = await callTool('canvas_read', { board_id: 'cl', view: 'node_detail', node_id: 'u1' });
    expect(claimedDetail.node.owner_session).toBe(SESS_OTHER);
    expect(claimedDetail.node.status).toBe('running');

    // set false persists to acl.yaml, returns acl with the field, preserves the session binding.
    const setFalse = await postAcl({ board_id: 'cl', action: 'set_claim_unassigned', allow: false });
    expect(setFalse.status, setFalse.text).toBe(200);
    expect(setFalse.json.ok).toBe(true);
    expect(setFalse.json.result.ok).toBe(true);
    expect(setFalse.json.acl.allow_claim_unassigned).toBe(false);
    expect(setFalse.json.acl.sessions[SESS_OTHER].roles).toEqual(['worker']);
    expect(setFalse.json.acl.auto_grants).toEqual([
      expect.objectContaining({ session_id: SESS_OTHER, capabilities: ['review.write'], scope: '*' }),
    ]);
    expect(await readAclFile('cl')).toContain('allow_claim_unassigned: false');

    const afterFalse = await getAcl('board=cl', SESS_MAIN);
    expect(afterFalse.status, afterFalse.text).toBe(200);
    expect(afterFalse.json.acl.allow_claim_unassigned).toBe(false);
    expect(afterFalse.json.acl.sessions[SESS_OTHER].roles).toEqual(['worker']);
    expect(afterFalse.json.auto_grants).toHaveLength(1);

    // Claiming another unassigned node is now denied (and gets the propose fallback hint).
    const deniedOps = [{ op: 'update_node', node_id: 'u2', patch: { owner_session: SESS_OTHER, status: 'running' } }];
    const denied = await callTool('canvas_patch', { board_id: 'cl', ops: deniedOps });
    expect(denied.ok).toBe(false);
    expect(denied.error.code).toBe('FORBIDDEN');
    expect(denied.fallback?.tool).toBe('canvas_propose');
    expect(denied.fallback.arguments.ops).toEqual(deniedOps);

    // Invalid allow payloads → 400 INVALID_REQUEST without touching acl.yaml.
    for (const allow of ['false', 1, null, {}]) {
      const bad = await postAcl({ board_id: 'cl', action: 'set_claim_unassigned', allow });
      expect(bad.status, bad.text).toBe(400);
      expect(bad.json).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } });
    }
    const missingAllow = await postAcl({ board_id: 'cl', action: 'set_claim_unassigned' });
    expect(missingAllow.status, missingAllow.text).toBe(400);
    expect(missingAllow.json.error.code).toBe('INVALID_REQUEST');
    expect(await readAclFile('cl')).toContain('allow_claim_unassigned: false');

    // set_mode preserves allow_claim_unassigned; explicit true works even in strict mode.
    const setMode = await postAcl({ board_id: 'cl', action: 'set_mode', mode: 'strict' });
    expect(setMode.status, setMode.text).toBe(200);
    expect(setMode.json.acl.mode).toBe('strict');
    expect(setMode.json.acl.allow_claim_unassigned).toBe(false);

    const setTrue = await postAcl({ board_id: 'cl', action: 'set_claim_unassigned', allow: true });
    expect(setTrue.status, setTrue.text).toBe(200);
    expect(setTrue.json.ok).toBe(true);
    expect(setTrue.json.acl.allow_claim_unassigned).toBe(true);
    expect(setTrue.json.acl.mode).toBe('strict');
    expect(await readAclFile('cl')).toContain('allow_claim_unassigned: true');

    const strictClaim = await callTool('canvas_patch', {
      board_id: 'cl',
      ops: [{ op: 'update_node', node_id: 'u3', patch: { owner_session: SESS_OTHER, status: 'running' } }],
    });
    expect(strictClaim.ok, JSON.stringify(strictClaim)).toBe(true);
    const strictDetail = await callTool('canvas_read', { board_id: 'cl', view: 'node_detail', node_id: 'u3' });
    expect(strictDetail.node.owner_session).toBe(SESS_OTHER);
    expect(strictDetail.node.status).toBe('running');

    // Action aliases are not accepted: only the canonical set_claim_unassigned exists.
    const alias = await postAcl({ board_id: 'cl', action: 'set_claim_policy', allow: true });
    expect(alias.status, alias.text).toBe(400);
    expect(alias.json.error.code).toBe('INVALID_ACTION');
    expect(alias.json.error.message).toContain('set_claim_unassigned');
  });
});
