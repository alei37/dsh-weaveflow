import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fsp from 'node:fs/promises';
import path from 'node:path';

import {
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

function agentExec(sessionId = SESS_OTHER, cwd = ws.root): any {
  return toolExec(sessionId, cwd, {});
}

async function createViaHttp(input: Record<string, unknown> = {}): Promise<string> {
  const response = await host.request('POST', '/board', {
    body: { workspace: host.canonicalRoot, action: 'create', sessionId: SESS_MAIN, ...input },
  });
  expect(response.status, response.text).toBe(200);
  expect(response.json.ok).toBe(true);
  return response.json.board.id as string;
}

async function setOpenAcl(boardId: string): Promise<void> {
  const response = await host.request('POST', '/acl', {
    body: {
      workspace: host.canonicalRoot,
      board_id: boardId,
      acl: { schema_version: 1, mode: 'open', sessions: {}, auto_grants: [] },
      sessionId: SESS_MAIN,
    },
  });
  expect(response.status, response.text).toBe(200);
  expect(response.json.ok).toBe(true);
}

async function patchViaHttp(boardId: string, ops: unknown[]): Promise<void> {
  const res = await humanPatch(host, boardId, ops);
  expect(res.status, JSON.stringify(res.json)).toBe(200);
  expect(res.json.ok).toBe(true);
}

async function callTool(name: string, args: Record<string, unknown>, sessionId = SESS_OTHER): Promise<any> {
  const result = await runTool(host.tools, name, args, agentExec(sessionId));
  expect(result.data, result.value).toBeTruthy();
  return result.data;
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

describe('Stage A: agent-visible schema', () => {
  it('describes high-frequency ops with the compact schema and never exposes set_frozen to agents', () => {
    const allowed = [
      'add_node',
      'update_node',
      'remove_node',
      'update_node_body',
      'replace_node_lines',
      'add_edge',
      'update_edge',
      'remove_edge',
      'set_board_title',
      'set_paused',
      'add_group',
      'update_group',
      'remove_group',
      'set_node_layout',
      'add_sticky',
      'update_sticky',
      'remove_sticky',
      'attach_artifact',
      'detach_artifact',
      'pin_artifact',
      'append_directive',
      'gate_decision',
    ];
    for (const toolName of ['canvas_patch', 'canvas_propose']) {
      const definition = host.tools.get(toolName);
      const opsSchema = definition.parameters.properties.ops.items;
      expect(opsSchema.type).toBe('object');
      expect(opsSchema.oneOf).toBeUndefined();
      expect(opsSchema.required).toEqual(['op']);
      expect(opsSchema.additionalProperties).toBe(true);
      expect([...opsSchema.properties.op.enum].sort()).toEqual([...allowed].sort());
      // The compact description must still spell out the fields per op.
      const notes = String(opsSchema.description);
      for (const op of allowed) expect(notes, op).toContain(`${op}(`);
      expect(notes).toContain('add_node(node,layout?)');
      expect(notes).toContain('update_node(node_id,patch)');
      expect(notes).toContain('replace_node_lines(node_id,start_line,end_line,content)');
      expect(notes).toContain('gate_decision(node_id,decision(approve|reject),comment?,reopen_loop_back?');
      expect(notes).toContain('blocker_reason/next_action');
    }
    // Both tools share the exact same ops schema instance (no duplicated table).
    expect(host.tools.get('canvas_patch').parameters.properties.ops.items).toBe(
      host.tools.get('canvas_propose').parameters.properties.ops.items,
    );
    expect(host.tools.get('canvas_patch').parameters.properties.auto_layout.type).toBe('boolean');
    const allText = JSON.stringify(
      [...host.tools.entries()].map(([name, definition]) => ({ name, description: definition.description, parameters: definition.parameters })),
    );
    expect(allText).not.toContain('set_frozen');
    for (const [name, definition] of host.tools) {
      expect(definition.description, name).toContain('canvas_');
    }
  });

  it('returns INVALID_OP field hints for malformed operations', async () => {
    await createViaHttp({ id: 'b1', title: 'Schema' });
    await setOpenAcl('b1');
    const patch = await callTool('canvas_patch', {
      board_id: 'b1',
      ops: [{ op: 'add_node' }],
    });
    expect(patch.ok).toBe(false);
    expect(patch.error.code).toBe('INVALID_OP');
    expect(patch.error.details.op_index).toBe(0);
    expect(patch.error.details.op).toBe('add_node');
    expect(patch.error.details.expected_fields).toContain('node');
    expect(typeof patch.error.details.hint).toBe('string');
    expect(patch.error.details.hint.length).toBeGreaterThan(0);

    const missingEdgeEndpoint = await callTool('canvas_patch', {
      board_id: 'b1',
      ops: [{ op: 'add_edge', edge: { from: 'a' } }],
    });
    expect(missingEdgeEndpoint.error.code).toBe('INVALID_OP');
    expect(missingEdgeEndpoint.error.details.op_index).toBe(0);
    expect(missingEdgeEndpoint.error.details.expected_fields).toEqual(
      expect.arrayContaining(['edge', 'edge.from', 'edge.to']),
    );

    const badDecision = await callTool('canvas_patch', {
      board_id: 'b1',
      ops: [{ op: 'gate_decision', node_id: 'g', decision: 'maybe' }],
    });
    expect(badDecision.error.code).toBe('INVALID_OP');
    expect(badDecision.error.details.op).toBe('gate_decision');

    const propose = await callTool('canvas_propose', {
      board_id: 'b1',
      reason: '测试结构错误',
      ops: [{ op: 'update_node', node_id: 'n1' }],
    });
    expect(propose.ok).toBe(false);
    expect(propose.error.code).toBe('INVALID_OP');
    expect(propose.error.details.op_index).toBe(0);
    expect(propose.error.details.expected_fields).toEqual(expect.arrayContaining(['node_id', 'patch']));
  });
});

describe('Stage A: summary + briefing views', () => {
  it('summary includes compact group progress and sticky notes without geometry', async () => {
    await createViaHttp({ id: 'b2', title: '摘要' });
    await patchViaHttp('b2', [
      { op: 'add_group', group: { id: 'g1', label: '阶段一', x: 10, y: 20, width: 500, height: 300 } },
      {
        op: 'add_node',
        node: { id: 'done1', title: '完成节点', status: 'done', group_id: 'g1' },
        layout: { x: 30, y: 50, width: 280, height: 132, group_id: 'g1' },
      },
      {
        op: 'add_node',
        node: { id: 'todo1', title: '待办节点', status: 'pending', group_id: 'g1' },
        layout: { x: 340, y: 50, width: 280, height: 132, group_id: 'g1' },
      },
      { op: 'add_sticky', note: { id: 's1', text: '必须保留人工审批环节，不要跳过验收。'.repeat(20), x: 900, y: 120, width: 220, height: 120 } },
    ]);
    const summary = await callTool('canvas_read', { board_id: 'b2', view: 'summary' });
    expect(summary.ok).toBe(true);
    expect(Array.isArray(summary.groups)).toBe(true);
    const group = summary.groups.find((g: any) => g.id === 'g1');
    expect(group).toMatchObject({ id: 'g1', label: '阶段一', collapsed: false, frozen: false, member_count: 2, done_count: 1 });
    expect(group).not.toHaveProperty('x');
    expect(group).not.toHaveProperty('y');
    expect(group).not.toHaveProperty('width');
    expect(Array.isArray(summary.notes)).toBe(true);
    expect(summary.notes[0].id).toBe('s1');
    expect(typeof summary.notes[0].text).toBe('string');
    expect(summary.notes[0].text.length).toBeLessThanOrEqual(401);
    expect(summary.notes[0]).not.toHaveProperty('x');
    expect(summary.notes[0]).not.toHaveProperty('y');
    expect(summary.notes[0]).not.toHaveProperty('width');
  });

  it('briefing returns action-oriented progress, reasons, gates, pending counts and recent activity', async () => {
    await createViaHttp({ id: 'b3', title: '简报' });
    await setOpenAcl('b3');
    await patchViaHttp('b3', [
      { op: 'add_group', group: { id: 'g1', label: '阶段一' } },
      {
        op: 'add_node',
        node: { id: 'ready1', title: '可执行节点', status: 'ready', owner_session: SESS_MAIN, summary: '可以开始', group_id: 'g1' },
        layout: { x: 20, y: 40, width: 280, height: 132, group_id: 'g1' },
      },
      { op: 'add_node', node: { id: 'blocked1', title: '阻塞节点', status: 'blocked', summary: '等待上游依赖' } },
      { op: 'add_node', node: { id: 'failed1', title: '失败节点', status: 'failed', summary: '构建失败：缺少依赖' } },
      { op: 'add_node', node: { id: 'gate1', title: '验收门', kind: 'gate', gate_mode: 'human', status: 'waiting_review' } },
      { op: 'add_node', node: { id: 'done1', title: '完成节点', status: 'done' } },
      { op: 'add_node', node: { id: 'ready2', title: '无负责人节点', status: 'ready' } },
      { op: 'add_node', node: { id: 'blocked2', title: '有评审阻塞', status: 'blocked' } },
    ]);
    const noteResponse = await host.request('POST', '/note', {
      body: {
        workspace: ws.canonicalRoot,
        board_id: 'b3',
        node_id: 'blocked2',
        kind: 'review',
        verdict: 'fail',
        text: '评审未通过：缺少测试报告',
        sessionId: SESS_MAIN,
      },
    });
    expect(noteResponse.status, noteResponse.text).toBe(200);
    expect(noteResponse.json.ok).toBe(true);

    const proposal = await callTool('canvas_propose', {
      board_id: 'b3',
      reason: '调整摘要',
      ops: [{ op: 'update_node', node_id: 'ready1', patch: { summary: '更新后的摘要' } }],
    });
    expect(proposal.ok).toBe(true);

    const briefing = await callTool('canvas_read', { board_id: 'b3', view: 'briefing' });
    expect(briefing.ok).toBe(true);
    expect(briefing.board_id).toBe('b3');
    expect(briefing.progress.total).toBe(7);
    expect(briefing.progress.done).toBe(1);
    for (const key of ['pending', 'ready', 'running', 'waiting_review', 'blocked', 'done', 'failed']) {
      expect(typeof briefing.progress.counts[key]).toBe('number');
    }
    expect(briefing.progress.counts.ready).toBe(2);
    expect(briefing.progress.counts.blocked).toBe(2);
    expect(briefing.progress.counts.failed).toBe(1);
    expect(briefing.progress.counts.waiting_review).toBe(1);
    expect(briefing.ready).toHaveLength(2);
    const readyMain = briefing.ready.find((n: any) => n.id === 'ready1');
    expect(readyMain.owner_session).toBe(SESS_MAIN);
    const readyNoOwner = briefing.ready.find((n: any) => n.id === 'ready2');
    expect(readyNoOwner).toHaveProperty('owner_session');
    expect(readyNoOwner.owner_session).toBeNull();
    expect(briefing.blocked).toHaveLength(2);
    expect(briefing.blocked.find((n: any) => n.id === 'blocked1').reason).toContain('等待上游依赖');
    expect(briefing.blocked.find((n: any) => n.id === 'blocked2').reason).toContain('评审未通过');
    expect(briefing.failed[0]).toMatchObject({ id: 'failed1', status: 'failed' });
    expect(briefing.failed[0].reason).toContain('构建失败');
    expect(briefing.waiting_review).toHaveLength(1);
    expect(briefing.waiting_review[0]).toMatchObject({ id: 'gate1', kind: 'gate', gate_mode: 'human' });
    expect(briefing.pending_proposals).toBe(1);
    expect(briefing.pending_previews).toBe(0);
    expect(briefing.alerts).toBe(0);
    expect(Array.isArray(briefing.recent_activity)).toBe(true);
    expect(briefing.recent_activity.length).toBeGreaterThan(0);
    const entry = briefing.recent_activity[0];
    expect(typeof entry.ts).toBe('string');
    expect(entry.actor.kind).toBeTruthy();
    expect(typeof entry.summary).toBe('string');
    expect(Array.isArray(entry.node_ids)).toBe(true);
    expect(Array.isArray(entry.node_titles)).toBe(true);
    expect(entry).not.toHaveProperty('before');
    expect(entry).not.toHaveProperty('after');
    expect(JSON.stringify(briefing)).not.toContain('"body"');
    expect(JSON.stringify(briefing)).not.toContain('"x":');
  });
});

describe('Stage A: canvas_create_board', () => {
  it('bootstraps a grouped workflow board in an empty workspace with auto layout', async () => {
    const result = await callTool('canvas_create_board', {
      title: '发布计划',
      id: 'release',
      groups: [
        { id: 'prepare', label: '准备阶段' },
        { id: 'build', label: '执行阶段' },
      ],
      nodes: [
        { id: 'research', title: '调研', status: 'done', group_id: 'prepare', body: '# 调研\n\n需求与资料。\n', tags: ['research'], summary: '完成调研' },
        { id: 'design', title: '设计', status: 'ready', group_id: 'prepare', owner_session: SESS_OTHER, body: '# 设计\n' },
        { id: 'impl', title: '实现', status: 'pending', group_id: 'build', body: '# 实现\n' },
        { id: 'accept', title: '验收', kind: 'gate', gate_mode: 'human', status: 'waiting_review', group_id: 'build' },
      ],
      edges: [
        { from: 'research', to: 'design', label: '完成' },
        { from: 'design', to: 'impl', edge_type: 'normal' },
        { from: 'impl', to: 'accept', edge_type: 'conditional', condition: "status == 'done'" },
      ],
      auto_layout: true,
    });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(result.auto_layout).toBe(true);
    expect(result.board.id).toBe('release');
    expect(result.counts).toMatchObject({ nodes: 4, edges: 3, groups: 2 });
    expect(result.groups).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'prepare', label: '准备阶段', member_count: 2, done_count: 1 }),
        expect.objectContaining({ id: 'build', label: '执行阶段', member_count: 2 }),
      ]),
    );
    expect(result.edges).toHaveLength(3);
    expect(result.nodes.map((n: any) => n.id)).toEqual(expect.arrayContaining(['research', 'design', 'impl', 'accept']));
    expect(result.nodes.find((n: any) => n.id === 'research').group_id).toBe('prepare');

    const boardMd = await fsp.readFile(path.join(ws.root, 'workflows/release/BOARD.md'), 'utf8');
    expect(boardMd).toContain('workflow-graph');
    expect(boardMd).toContain('accept');
    expect(boardMd).not.toContain('positions');
    const researchMd = await fsp.readFile(path.join(ws.root, 'workflows/release/nodes/research.md'), 'utf8');
    expect(researchMd).toContain('# 调研');
    expect(researchMd).toContain('summary: 完成调研');
    const layout = JSON.parse(await fsp.readFile(path.join(ws.root, 'workflows/release/layout.json'), 'utf8'));
    expect(layout.groups).toHaveLength(2);
    expect(layout.nodes.research.group_id).toBe('prepare');
    // Group rectangles stay padded around their members.
    for (const group of layout.groups) {
      const members = Object.entries(layout.nodes).filter(([, node]: any) => node.group_id === group.id) as [string, any][];
      expect(members.length).toBeGreaterThan(0);
      for (const [, node] of members) {
        expect(node.x).toBeGreaterThanOrEqual(group.x);
        expect(node.y).toBeGreaterThanOrEqual(group.y);
        expect(node.x + node.width).toBeLessThanOrEqual(group.x + group.width);
        expect(node.y + node.height).toBeLessThanOrEqual(group.y + group.height);
      }
    }
    const check = await callTool('canvas_layout_check', { board_id: 'release' });
    expect(check.ok).toBe(true);
    expect(check.counts.overlaps).toBe(0);
    expect(check.counts.out_of_bounds).toBe(0);

    // A second create from an unprivileged session is rejected; open mode allows it.
    const forbidden = await callTool('canvas_create_board', { title: '第二次', id: 'second' });
    expect(forbidden.ok).toBe(false);
    expect(forbidden.error.code).toBe('FORBIDDEN');
    await setOpenAcl('release');
    const allowed = await callTool('canvas_create_board', {
      title: '第二次',
      id: 'second',
      template: 'pipeline',
    });
    expect(allowed.ok, JSON.stringify(allowed)).toBe(true);
    expect(allowed.board.id).toBe('second');
    expect(allowed.counts.nodes).toBe(3);
  });

  it('rejects invalid initial specs', async () => {
    const badGroup = await callTool('canvas_create_board', {
      title: '坏分组',
      nodes: [{ id: 'a', title: 'A', group_id: 'missing' }],
    });
    expect(badGroup.ok).toBe(false);
    expect(badGroup.error.code).toBe('GROUP_NOT_FOUND');
    const badEdge = await callTool('canvas_create_board', {
      title: '坏边',
      nodes: [{ id: 'a', title: 'A' }],
      edges: [{ from: 'a', to: 'missing' }],
    });
    expect(badEdge.ok).toBe(false);
    expect(badEdge.error.code).toBe('NODE_NOT_FOUND');
  });
});

describe('Stage A: auto layout tools', () => {
  it('canvas_auto_layout resolves overlaps and respects permissions and base rev', async () => {
    await createViaHttp({ id: 'al', title: '布局' });
    await patchViaHttp('al', [
      { op: 'add_group', group: { id: 'g1', label: '阶段一', x: 20, y: 20, width: 420, height: 300 } },
      { op: 'add_node', node: { id: 'a', title: 'A', status: 'ready', group_id: 'g1' }, layout: { x: 30, y: 40, width: 280, height: 132, group_id: 'g1' } },
      { op: 'add_node', node: { id: 'b', title: 'B', status: 'ready', group_id: 'g1' }, layout: { x: 40, y: 50, width: 280, height: 132, group_id: 'g1' } },
      { op: 'add_node', node: { id: 'c', title: 'C', status: 'ready', group_id: 'g1' }, layout: { x: 42, y: 52, width: 280, height: 132, group_id: 'g1' } },
      { op: 'add_edge', edge: { from: 'a', to: 'b' } },
    ]);
    // Unprivileged session in role_based mode is denied.
    const denied = await callTool('canvas_auto_layout', { board_id: 'al' });
    expect(denied.ok).toBe(false);
    expect(denied.error.code).toBe('FORBIDDEN');

    await setOpenAcl('al');
    const before = await callTool('canvas_read', { board_id: 'al', view: 'layout' });
    const stale = await callTool('canvas_auto_layout', { board_id: 'al', base_rev: before.rev - 1 });
    expect(stale.ok).toBe(false);
    expect(stale.error.code).toBe('CONFLICT');

    const arranged = await callTool('canvas_auto_layout', { board_id: 'al', direction: 'RIGHT' });
    expect(arranged.ok, JSON.stringify(arranged)).toBe(true);
    expect(arranged.layout_check.overlaps).toBe(0);
    expect(arranged.layout_check.out_of_bounds).toBe(0);
    expect(arranged.layout_check.crossings).toBe(0);
    const after = await callTool('canvas_read', { board_id: 'al', view: 'layout' });
    const a = after.layout.nodes.a;
    const b = after.layout.nodes.b;
    const c = after.layout.nodes.c;
    expect(new Set([`${a.x},${a.y}`, `${b.x},${b.y}`, `${c.x},${c.y}`]).size).toBe(3);
    const group = after.layout.groups.find((g: any) => g.id === 'g1');
    for (const node of [a, b, c]) {
      expect(node.x).toBeGreaterThanOrEqual(group.x);
      expect(node.y).toBeGreaterThanOrEqual(group.y);
      expect(node.x + node.width).toBeLessThanOrEqual(group.x + group.width);
      expect(node.y + node.height).toBeLessThanOrEqual(group.y + group.height);
    }
  });

  it('canvas_patch auto_layout lays out added nodes in the same commit and rejects with a ticket', async () => {
    await createViaHttp({ id: 'ap', title: '自动整理' });
    await setOpenAcl('ap');
    const patched = await callTool('canvas_patch', {
      board_id: 'ap',
      auto_layout: true,
      ops: [
        { op: 'add_node', node: { id: 'x', title: 'X', status: 'ready' }, layout: { x: 100, y: 100, width: 280, height: 132 } },
        { op: 'add_node', node: { id: 'y', title: 'Y', status: 'ready' }, layout: { x: 100, y: 100, width: 280, height: 132 } },
        { op: 'add_edge', edge: { from: 'x', to: 'y' } },
      ],
    });
    expect(patched.ok, JSON.stringify(patched)).toBe(true);
    expect(patched.applied).toBe(true);
    expect(patched.changes.some((change: string) => change.includes('自动排版'))).toBe(true);
    const snapshot = await callTool('canvas_read', { board_id: 'ap', view: 'layout' });
    const x = snapshot.layout.nodes.x;
    const y = snapshot.layout.nodes.y;
    expect(x.x !== y.x || x.y !== y.y).toBe(true);

    // An active ticket forbids auto_layout; verify via a direct ticket issued by the human.
    const ticketResponse = await host.request('POST', '/assign', {
      body: {
        workspace: ws.canonicalRoot,
        board_id: 'ap',
        session_id: SESS_MAIN,
        target_session: SESS_OTHER,
        references: [{ kind: 'node', node_id: 'x' }],
        instruction: '更新摘要',
        allowed_capabilities: ['content.write'],
        review_mode: 'direct',
        deliver: 'send',
        ttl_seconds: 300,
      },
    });
    expect(ticketResponse.status, ticketResponse.text).toBe(200);
    expect(ticketResponse.json.ok, ticketResponse.text).toBe(true);
    const ticketId = ticketResponse.json.result?.ticket?.ticket_id ?? ticketResponse.json.ticket?.ticket_id;
    expect(typeof ticketId).toBe('string');
    const rejected = await callTool('canvas_patch', {
      board_id: 'ap',
      ticket_id: ticketId,
      auto_layout: true,
      ops: [{ op: 'update_node', node_id: 'x', patch: { summary: '票据内修改' } }],
    });
    expect(rejected.ok).toBe(false);
    expect(rejected.error.code).toBe('INVALID_REQUEST');
  });
});
