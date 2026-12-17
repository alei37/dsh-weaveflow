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

async function setupHost(): Promise<FakeHost> {
  return createFakeHost({
    root: ws.root,
    sessions: [
      { sessionId: 'sess_main', cwd: ws.root, title: '主会话' },
      { sessionId: 'sess_other', cwd: ws.root, title: '协作会话' },
    ],
  });
}

/** Agent tool execution as `sess_other` in the temp workspace. */
function agentExec(): any {
  return toolExec('sess_other', ws.root, {});
}

async function openAcl(): Promise<void> {
  const response = await host.request('POST', '/acl', {
    body: {
      workspace: ws.canonicalRoot,
      board_id: 'main',
      acl: { schema_version: 1, mode: 'open', sessions: {}, auto_grants: [] },
      sessionId: 'sess_main',
    },
  });
  expect(response.json.ok).toBe(true);
}

async function strictAcl(): Promise<void> {
  const response = await host.request('POST', '/acl', {
    body: {
      workspace: ws.canonicalRoot,
      board_id: 'main',
      acl: { schema_version: 1, mode: 'strict', sessions: {}, auto_grants: [] },
      sessionId: 'sess_main',
    },
  });
  expect(response.json.ok).toBe(true);
}

beforeEach(async () => {
  ws = await makeTempWorkspace();
  host = await setupHost();
});

afterEach(async () => {
  await host.dispose();
  await ws.cleanup();
});

describe('agent tools: registration', () => {
  it('registers all eight canvas_* tools with valid schemas and text rendering', async () => {
    const names = [...host.tools.keys()].sort();
    expect(names).toEqual(
      [
        'canvas_auto_layout',
        'canvas_create_board',
        'canvas_layout_check',
        'canvas_list_boards',
        'canvas_note_append',
        'canvas_patch',
        'canvas_propose',
        'canvas_read',
      ].sort(),
    );
    for (const [name, definition] of host.tools) {
      expect(definition.name).toBe(name);
      expect(typeof definition.description).toBe('string');
      expect(definition.parameters).toMatchObject({ type: 'object' });
      expect(definition.output?.schema).toEqual({ type: 'string' });
      const rendered = definition.output.render({}, 'hello');
      expect(Array.isArray(rendered)).toBe(true);
      expect(rendered[0]).toEqual({ type: 'text', text: 'hello' });
      expect(typeof definition.execute).toBe('function');
    }
    // No tool may require human-only semantics: read/patch parameter schemas are object-rooted.
    expect(host.tools.get('canvas_patch').parameters.required).toContain('ops');
    expect(host.tools.get('canvas_read').parameters.properties.view.enum).toEqual([
      'briefing',
      'summary',
      'subgraph',
      'node_detail',
      'layout',
      'proposals',
    ]);
  });

  it('tools fail soft with {ok:false,error} when the agent has no workspace', async () => {
    const result = await runTool(host.tools, 'canvas_list_boards', {}, { agent: { id: 'sess_x' }, signal: new AbortController().signal });
    expect(result.data.ok).toBe(false);
    expect(result.data.error.code).toBe('NO_WORKSPACE');
  });
});

describe('agent tools: canvas_list_boards / canvas_read', () => {
  it('lists boards with default and permissions, and reads summary/node_detail/layout/proposals/subgraph', async () => {
    await createBoardViaHttp(host, { id: 'main', title: '发布流程' });
    await humanPatch(host, 'main', [
      { op: 'set_board_title', title: '发布流程 v2' },
      {
        op: 'add_node',
        node: { id: 'a', title: '节点 A', kind: 'step', body: '## A\n\nA 正文第一行\nA 正文第二行', summary: 'A 摘要', tags: ['core'] },
        layout: { x: 0, y: 0 },
      },
      {
        op: 'add_node',
        node: { id: 'b', title: '节点 B', kind: 'gate', gate_mode: 'human', body: '## B\n\nB 正文' },
        layout: { x: 400, y: 0 },
      },
      {
        op: 'add_node',
        node: { id: 'c', title: '节点 C', kind: 'step', body: '## C\n\nC 正文' },
        layout: { x: 800, y: 0 },
      },
      { op: 'add_edge', edge: { id: 'e_ab', from: 'a', to: 'b', label: '完成后审批', edge_type: 'normal' } },
    ]);

    const list = await runTool(host.tools, 'canvas_list_boards', {}, agentExec());
    expect(list.data.ok).toBe(true);
    expect(list.data.workspace).toBe(ws.canonicalRoot);
    expect(list.data.default_board).toBe('main');
    expect(list.data.boards).toHaveLength(1);
    const board = list.data.boards[0];
    expect(board).toMatchObject({ id: 'main', title: '发布流程 v2', default: true, node_count: 3, paused: false });
    expect(Array.isArray(board.my_roles)).toBe(true);
    expect(Array.isArray(board.my_capabilities)).toBe(true);
    expect(list.rendered[0].type).toBe('text');
    expect(list.rendered[0].text).toBe(list.value);

    const summary = await runTool(host.tools, 'canvas_read', { view: 'summary' }, agentExec());
    expect(summary.data.ok).toBe(true);
    expect(summary.data.board_id).toBe('main');
    expect(summary.data.board.title).toBe('发布流程 v2');
    expect(summary.data.nodes.map((n: any) => n.id)).toEqual(['a', 'b', 'c']);
    const nodeA = summary.data.nodes.find((n: any) => n.id === 'a');
    expect(nodeA).toMatchObject({ title: '节点 A', summary: 'A 摘要', tags: ['core'] });
    expect(['ready', 'pending']).toContain(nodeA.status);
    expect(summary.data.nodes.find((n: any) => n.id === 'b').gate_mode).toBe('human');
    expect(summary.data.edges).toEqual([
      { id: 'e_ab', from: 'a', to: 'b', label: '完成后审批' },
    ]);
    expect(summary.data.counts.nodes).toBe(3);
    expect(summary.data.default_board).toBe('main');
    // Never dump image binaries: no data: URLs anywhere in the summary text.
    expect(summary.value).not.toContain('data:image');
    expect(summary.value).not.toContain('base64');

    const detail = await runTool(host.tools, 'canvas_read', { view: 'node_detail', node_id: 'a' }, agentExec());
    expect(detail.data.ok).toBe(true);
    expect(detail.data.node.id).toBe('a');
    expect(detail.data.body).toContain('A 正文第一行');
    expect(detail.data.body_start_line).toBeGreaterThan(1);
    expect(detail.data.file_path).toContain('a.md');
    expect(detail.data.outputs).toEqual([]);
    expect(detail.data.notes).toEqual([]);

    const detailExplicitBoard = await runTool(
      host.tools,
      'canvas_read',
      { view: 'node_detail', node_id: 'b', board_id: 'main' },
      agentExec(),
    );
    expect(detailExplicitBoard.data.node.id).toBe('b');

    const missingNode = await runTool(host.tools, 'canvas_read', { view: 'node_detail', node_id: 'nope' }, agentExec());
    expect(missingNode.data.ok).toBe(false);
    expect(missingNode.data.error.code).toBe('NODE_NOT_FOUND');

    const layout = await runTool(host.tools, 'canvas_read', { view: 'layout' }, agentExec());
    expect(layout.data.ok).toBe(true);
    expect(layout.data.layout.nodes.a).toMatchObject({ x: 0, y: 0 });
    expect(layout.data.layout.nodes.b).toMatchObject({ x: 400, y: 0 });

    const subgraph = await runTool(
      host.tools,
      'canvas_read',
      { view: 'subgraph', node_id: 'a', depth: 1 },
      agentExec(),
    );
    expect(subgraph.data.ok).toBe(true);
    expect(subgraph.data.nodes.map((n: any) => n.id).sort()).toEqual(['a', 'b']);
    expect(subgraph.data.edges.map((e: any) => e.id)).toEqual(['e_ab']);
    expect(subgraph.data.layout.a).toMatchObject({ x: 0, y: 0 });

    const proposals = await runTool(host.tools, 'canvas_read', { view: 'proposals' }, agentExec());
    expect(proposals.data.ok).toBe(true);
    expect(proposals.data.pending_proposals).toEqual([]);
    expect(proposals.data.pending_previews).toEqual([]);

    const badView = await runTool(host.tools, 'canvas_read', { view: 'everything' }, agentExec());
    expect(badView.data.ok).toBe(false);
    expect(badView.data.error.code).toBe('INVALID_ARGS');
  });

  it('truncates node_detail bodies over 64 KiB and never returns raw base64 image data', async () => {
    await createBoardViaHttp(host, { id: 'main' });
    const bigBody = `${'x'.repeat(70 * 1024)}\n`;
    await humanPatch(host, 'main', [
      { op: 'add_node', node: { id: 'big', title: '大节点', kind: 'step', body: bigBody } },
    ]);
    const detail = await runTool(host.tools, 'canvas_read', { view: 'node_detail', node_id: 'big' }, agentExec());
    expect(detail.data.ok).toBe(true);
    expect(detail.data.body.length).toBe(64 * 1024);
    expect(detail.data.body_truncated).toBe(true);
    expect(detail.data.body_length).toBeGreaterThan(64 * 1024);
  });
});

describe('agent tools: canvas_patch / canvas_propose / canvas_note_append / canvas_layout_check', () => {
  it('patches in open ACL mode and reports CONFLICT on stale base_rev', async () => {
    await createBoardViaHttp(host, { id: 'main' });
    await openAcl();
    await humanPatch(host, 'main', [
      { op: 'add_node', node: { id: 'prework', title: '预研', kind: 'step', body: '旧正文' } },
    ]);

    const summary = await runTool(host.tools, 'canvas_read', { view: 'summary' }, agentExec());
    const rev = summary.data.rev as number;

    const patched = await runTool(
      host.tools,
      'canvas_patch',
      {
        board_id: 'main',
        base_rev: rev,
        ops: [{ op: 'update_node_body', node_id: 'prework', content: '## 新正文\n\n来自 agent 的内容' }],
      },
      agentExec(),
    );
    expect(patched.data.ok).toBe(true);
    expect(patched.data.applied).toBe(true);
    expect(patched.data.rev).toBe(rev + 1);
    const detail = await runTool(host.tools, 'canvas_read', { view: 'node_detail', node_id: 'prework' }, agentExec());
    expect(detail.data.body).toContain('来自 agent 的内容');

    const conflict = await runTool(
      host.tools,
      'canvas_patch',
      {
        board_id: 'main',
        base_rev: rev,
        ops: [{ op: 'update_node_body', node_id: 'prework', content: '过期写入' }],
      },
      agentExec(),
    );
    expect(conflict.data.ok).toBe(false);
    expect(conflict.data.applied).toBe(false);
    expect(conflict.data.error.code).toBe('CONFLICT');
    expect(conflict.data.error.details?.current_rev).toBe(rev + 1);
    const afterConflict = await runTool(host.tools, 'canvas_read', { view: 'node_detail', node_id: 'prework' }, agentExec());
    expect(afterConflict.data.body).toContain('来自 agent 的内容');
    expect(afterConflict.data.body).not.toContain('过期写入');
  });

  it('denies writes in role_based mode without a ticket', async () => {
    await createBoardViaHttp(host, { id: 'main' });
    await humanPatch(host, 'main', [
      { op: 'add_node', node: { id: 'prework', title: '预研', kind: 'step', body: '正文' } },
    ]);
    const denied = await runTool(
      host.tools,
      'canvas_patch',
      {
        board_id: 'main',
        ops: [{ op: 'update_node_body', node_id: 'prework', content: '越权内容' }],
      },
      agentExec(),
    );
    expect(denied.data.ok).toBe(false);
    expect(denied.data.applied).toBe(false);
    expect(denied.data.error).toBeTruthy();
    expect(denied.data.error.code).toMatch(/FORBIDDEN|CAPABILITY/);
  });

  it('applies ticket-scoped patches, splits out-of-scope ops into proposals, and enforces one-time use', async () => {
    await createBoardViaHttp(host, { id: 'main', title: '发布流程' });
    await humanPatch(host, 'main', [
      { op: 'add_node', node: { id: 'prework', title: '预研', kind: 'step', body: '旧正文' } },
    ]);

    const assign = await host.request('POST', '/assign', {
      body: {
        workspace: ws.canonicalRoot,
        sessionId: 'sess_main',
        board_id: 'main',
        target_session: 'sess_other',
        references: [{ kind: 'node', node_id: 'prework' }],
        instruction: '更新预研正文',
        deliver: 'none',
        allowed_capabilities: ['content.write'],
      },
    });
    expect(assign.json.ok).toBe(true);
    const ticketId = assign.json.result.ticket.ticket_id as string;

    const scoped = await runTool(
      host.tools,
      'canvas_patch',
      {
        board_id: 'main',
        ticket_id: ticketId,
        ops: [{ op: 'update_node_body', node_id: 'prework', content: 'ticket 内更新' }],
      },
      agentExec(),
    );
    expect(scoped.data.ok).toBe(true);
    expect(scoped.data.applied).toBe(true);

    // One-time ticket cannot be reused.
    const reused = await runTool(
      host.tools,
      'canvas_patch',
      {
        board_id: 'main',
        ticket_id: ticketId,
        ops: [{ op: 'update_node_body', node_id: 'prework', content: '再次使用' }],
      },
      agentExec(),
    );
    expect(reused.data.ok).toBe(false);
    expect(reused.data.error.code).toBe('TICKET_USED');

    // Out-of-scope ops are split off into a pending proposal; in-scope ops still apply.
    const assign2 = await host.request('POST', '/assign', {
      body: {
        workspace: ws.canonicalRoot,
        sessionId: 'sess_main',
        board_id: 'main',
        target_session: 'sess_other',
        references: [{ kind: 'node', node_id: 'prework' }],
        instruction: '更新预研并改标题',
        deliver: 'none',
        allowed_capabilities: ['content.write'],
      },
    });
    const ticket2 = assign2.json.result.ticket.ticket_id as string;
    const split = await runTool(
      host.tools,
      'canvas_patch',
      {
        board_id: 'main',
        ticket_id: ticket2,
        ops: [
          { op: 'update_node_body', node_id: 'prework', content: '混合更新' },
          { op: 'set_board_title', title: '越权标题' },
        ],
      },
      agentExec(),
    );
    expect(split.data.ok).toBe(true);
    expect(split.data.applied).toBe(true);
    expect(split.data.out_of_scope).toBeTruthy();
    expect(split.data.out_of_scope.ops).toHaveLength(1);
    expect(split.data.out_of_scope.proposal_id).toBeTruthy();

    const board = await host.request('GET', '/board', {
      workspace: ws.canonicalRoot,
      sessionId: 'sess_main',
    });
    expect(board.json.snapshot.board.title).toBe('发布流程');
    expect(board.json.snapshot.proposals.some((p: any) => p.status === 'pending')).toBe(true);
    expect(
      board.json.snapshot.nodes.find((n: any) => n.id === 'prework').title,
    ).toBe('预研');

    const proposals = await runTool(host.tools, 'canvas_read', { view: 'proposals' }, agentExec());
    expect(proposals.data.pending_proposals.length).toBeGreaterThanOrEqual(1);
  });

  it('preview_then_accept tickets create a pending preview accepted through POST /preview/decide', async () => {
    await createBoardViaHttp(host, { id: 'main' });
    await humanPatch(host, 'main', [
      { op: 'add_node', node: { id: 'prework', title: '预研', kind: 'step', body: '原正文' } },
    ]);
    const assign = await host.request('POST', '/assign', {
      body: {
        workspace: ws.canonicalRoot,
        sessionId: 'sess_main',
        board_id: 'main',
        target_session: 'sess_other',
        references: [{ kind: 'node', node_id: 'prework' }],
        instruction: '先预览再改',
        deliver: 'none',
        review_mode: 'preview_then_accept',
        allowed_capabilities: ['content.write'],
      },
    });
    const ticketId = assign.json.result.ticket.ticket_id as string;
    const previewPatch = await runTool(
      host.tools,
      'canvas_patch',
      {
        board_id: 'main',
        ticket_id: ticketId,
        ops: [{ op: 'update_node_body', node_id: 'prework', content: '预览中的正文' }],
      },
      agentExec(),
    );
    expect(previewPatch.data.ok).toBe(true);
    expect(previewPatch.data.applied).toBe(false);
    expect(previewPatch.data.preview_id).toBeTruthy();
    const previewId = previewPatch.data.preview_id as string;

    // The body is not on disk yet.
    const before = await runTool(host.tools, 'canvas_read', { view: 'node_detail', node_id: 'prework' }, agentExec());
    expect(before.data.body).toContain('原正文');
    expect(before.data.body).not.toContain('预览中的正文');

    const view = await runTool(host.tools, 'canvas_read', { view: 'proposals' }, agentExec());
    expect(view.data.pending_previews.some((p: any) => p.id === previewId)).toBe(true);

    const accept = await host.request('POST', '/preview/decide', {
      body: {
        workspace: ws.canonicalRoot,
        board_id: 'main',
        preview_id: previewId,
        decision: 'accept',
        sessionId: 'sess_main',
      },
    });
    expect(accept.status).toBe(200);
    expect(accept.json.ok).toBe(true);
    expect(accept.json.result.ok).toBe(true);

    const after = await runTool(host.tools, 'canvas_read', { view: 'node_detail', node_id: 'prework' }, agentExec());
    expect(after.data.body).toContain('预览中的正文');
  });

  it('proposes changes and appends notes through tools', async () => {
    await createBoardViaHttp(host, { id: 'main' });
    await humanPatch(host, 'main', [
      { op: 'add_node', node: { id: 'prework', title: '预研', kind: 'step', body: '正文' } },
    ]);
    const propose = await runTool(
      host.tools,
      'canvas_propose',
      {
        board_id: 'main',
        reason: '补充摘要',
        ops: [{ op: 'update_node', node_id: 'prework', patch: { summary: '提议的摘要' } }],
      },
      agentExec(),
    );
    expect(propose.data.ok).toBe(true);
    expect(propose.data.proposal_id).toBeTruthy();

    // A session without review.write cannot record a review verdict in role_based mode...
    const deniedReview = await runTool(
      host.tools,
      'canvas_note_append',
      { board_id: 'main', node_id: 'prework', kind: 'review', verdict: 'fail', text: '越权评审' },
      agentExec(),
    );
    expect(deniedReview.data.ok).toBe(false);
    expect(deniedReview.data.error.code).toBe('FORBIDDEN');

    // ...but plain comments are allowed, and review notes work once the board is open.
    const comment = await runTool(
      host.tools,
      'canvas_note_append',
      { board_id: 'main', node_id: 'prework', kind: 'comment', text: '补充一下背景' },
      agentExec(),
    );
    expect(comment.data.ok).toBe(true);
    expect(comment.data.note).toMatchObject({ node_id: 'prework', kind: 'comment', text: '补充一下背景' });
    expect(comment.data.note.author).toMatchObject({ kind: 'session', session_id: 'sess_other' });

    await openAcl();
    const note = await runTool(
      host.tools,
      'canvas_note_append',
      {
        board_id: 'main',
        node_id: 'prework',
        kind: 'review',
        verdict: 'fail',
        text: '缺少结论段',
        data: { line: 3 },
      },
      agentExec(),
    );
    expect(note.data.ok).toBe(true);
    expect(note.data.note).toMatchObject({ node_id: 'prework', kind: 'review', verdict: 'fail', text: '缺少结论段' });
    expect(note.data.note.author).toMatchObject({ kind: 'session', session_id: 'sess_other' });

    const detail = await runTool(host.tools, 'canvas_read', { view: 'node_detail', node_id: 'prework' }, agentExec());
    expect(detail.data.notes).toHaveLength(2);
    expect(detail.data.notes[1].data).toEqual({ line: 3 });
  });

  it('canvas_layout_check reports overlaps and dangling edges', async () => {
    await createBoardViaHttp(host, { id: 'main' });
    await humanPatch(host, 'main', [
      { op: 'add_node', node: { id: 'a', title: 'A', kind: 'step', body: 'A' }, layout: { x: 0, y: 0 } },
      { op: 'add_node', node: { id: 'b', title: 'B', kind: 'step', body: 'B' }, layout: { x: 10, y: 10 } },
    ]);
    const result = await runTool(host.tools, 'canvas_layout_check', { board_id: 'main' }, agentExec());
    expect(result.data.ok).toBe(true);
    expect(result.data.board_id).toBe('main');
    expect(typeof result.data.rev).toBe('number');
    expect(result.data.counts.overlaps).toBeGreaterThanOrEqual(1);
    expect(result.data.overlaps.map((o: any) => [o.a, o.b].sort())).toContainEqual(['a', 'b']);
    expect(result.data.suggestions).toBeTruthy();
    expect(Array.isArray(result.data.crossings)).toBe(true);
    expect(Array.isArray(result.data.dangling_edges)).toBe(true);
    expect(Array.isArray(result.data.out_of_bounds)).toBe(true);
  });
});

describe('agent tools: strict-mode pre-execute guard', () => {
  async function freezeNode(nodeId: string): Promise<void> {
    const frozen = await humanPatch(host, 'main', [
      { op: 'set_frozen', target_kind: 'node', target_id: nodeId, frozen: true, by: 'human' },
    ]);
    expect(frozen.json.ok).toBe(true);
  }

  function nodeFilePath(nodeId: string): string {
    return path.join(ws.root, 'workflows', 'main', 'nodes', `${nodeId}.md`);
  }

  it('denies write/edit/apply_patch to frozen strict boards but allows everything else', async () => {
    await createBoardViaHttp(host, { id: 'main' });
    await humanPatch(host, 'main', [
      { op: 'add_node', node: { id: 'frozen_n', title: '冻结节点', kind: 'step', body: '冻结正文' } },
      { op: 'add_node', node: { id: 'free_n', title: '普通节点', kind: 'step', body: '普通正文' } },
    ]);
    const frozenFile = nodeFilePath('frozen_n');
    const freeFile = nodeFilePath('free_n');
    // Sanity: the node files exist where we expect them.
    expect(await fsp.readFile(frozenFile, 'utf8')).toContain('冻结正文');
    expect(await fsp.readFile(freeFile, 'utf8')).toContain('普通正文');

    const frozenCtx = {
      name: 'write',
      arguments: { file_path: frozenFile, content: '篡改' },
      agent: { id: 'sess_other', session: { header: { cwd: ws.root } } },
      signal: new AbortController().signal,
    };

    // Non-strict board (default role_based): guard does not intercept.
    const beforeStrict = await host.emitPreExecute(frozenCtx);
    expect(beforeStrict.kind).toBe('allow');

    await freezeNode('frozen_n');
    // Still role_based: frozen is enforced by canvas_patch, not by pre-execute.
    const stillRoleBased = await host.emitPreExecute(frozenCtx);
    expect(stillRoleBased.kind).toBe('allow');

    await strictAcl();

    // write to the frozen node (absolute path) → deny.
    const denyWrite = await host.emitPreExecute(frozenCtx);
    expect(denyWrite.kind).toBe('deny');
    expect(denyWrite.reason).toContain('FROZEN_BY_HUMAN');
    expect(denyWrite.reason).toContain('frozen_n.md');

    // Relative path resolved against the session cwd → deny.
    const denyRelative = await host.emitPreExecute({
      name: 'edit',
      arguments: { file_path: 'workflows/main/nodes/frozen_n.md', old_string: '冻结', new_string: '解冻' },
      agent: { id: 'sess_other', session: { header: { cwd: ws.root } } },
      signal: new AbortController().signal,
    });
    expect(denyRelative.kind).toBe('deny');
    expect(denyRelative.reason).toContain('FROZEN_BY_HUMAN');

    // apply_patch parsing: Update File / Delete File / Move to.
    const denyPatch = await host.emitPreExecute({
      name: 'apply_patch',
      arguments: {
        input: ['*** Begin Patch', '*** Update File: workflows/main/nodes/frozen_n.md', '@@', '-old', '+new', '*** End Patch'].join('\n'),
      },
      agent: { id: 'sess_other', session: { header: { cwd: ws.root } } },
      signal: new AbortController().signal,
    });
    expect(denyPatch.kind).toBe('deny');
    expect(denyPatch.reason).toContain('FROZEN_BY_HUMAN');

    const denyMove = await host.emitPreExecute({
      name: 'apply_patch',
      arguments: {
        input: ['*** Begin Patch', '*** Update File: workflows/main/nodes/free_n.md', '*** Move to: workflows/main/nodes/frozen_n.md', '*** End Patch'].join('\n'),
      },
      agent: { id: 'sess_other', session: { header: { cwd: ws.root } } },
      signal: new AbortController().signal,
    });
    expect(denyMove.kind).toBe('deny');

    // Non-frozen node file → allow.
    const allowFree = await host.emitPreExecute({
      name: 'write',
      arguments: { file_path: freeFile, content: '普通更新' },
      agent: { id: 'sess_other', session: { header: { cwd: ws.root } } },
      signal: new AbortController().signal,
    });
    expect(allowFree.kind).toBe('allow');

    // Unrelated file → allow.
    const allowOther = await host.emitPreExecute({
      name: 'edit',
      arguments: { file_path: path.join(ws.root, 'README.md'), old_string: 'a', new_string: 'b' },
      agent: { id: 'sess_other', session: { header: { cwd: ws.root } } },
      signal: new AbortController().signal,
    });
    expect(allowOther.kind).toBe('allow');

    // Other tools (read / canvas_patch / bash) are never intercepted.
    for (const toolName of ['read', 'canvas_patch', 'bash']) {
      const decision = await host.emitPreExecute({
        name: toolName,
        arguments: { file_path: frozenFile, command: 'echo hi' },
        agent: { id: 'sess_other', session: { header: { cwd: ws.root } } },
        signal: new AbortController().signal,
      });
      expect(decision.kind).toBe('allow');
    }

    // The file was never modified by the denied calls.
    expect(await fsp.readFile(frozenFile, 'utf8')).toContain('冻结正文');
  });

  it('unfreezing a node or leaving strict mode re-allows direct file writes', async () => {
    await createBoardViaHttp(host, { id: 'main' });
    await humanPatch(host, 'main', [
      { op: 'add_node', node: { id: 'n1', title: '节点', kind: 'step', body: '正文' } },
    ]);
    await freezeNode('n1');
    await strictAcl();
    const exec = {
      name: 'write',
      arguments: { file_path: 'workflows/main/nodes/n1.md', content: 'x' },
      agent: { id: 'sess_other', session: { header: { cwd: ws.root } } },
      signal: new AbortController().signal,
    };
    expect((await host.emitPreExecute(exec)).kind).toBe('deny');

    const unfreeze = await humanPatch(host, 'main', [
      { op: 'set_frozen', target_kind: 'node', target_id: 'n1', frozen: false },
    ]);
    expect(unfreeze.json.ok).toBe(true);
    expect((await host.emitPreExecute(exec)).kind).toBe('allow');

    await freezeNode('n1');
    expect((await host.emitPreExecute(exec)).kind).toBe('deny');
    // Switching the board back to open mode disables the strict pre-execute guard.
    await openAcl();
    expect((await host.emitPreExecute(exec)).kind).toBe('allow');
  });
});

describe('plugin activation robustness', () => {
  it('activates without webServer/tools/sessionController and tools work without sessionController', async () => {
    // Seed a board with the full host first.
    await createBoardViaHttp(host, { id: 'main', title: '只读测试' });
    await host.dispose();

    const minimal = await createFakeHost({
      root: ws.root,
      sessions: [],
      withWebServer: false,
      withTools: true,
      withSessionController: false,
    });
    try {
      // No webServer: route registration is skipped, tools still registered.
      expect(minimal.routes).toHaveLength(0);
      expect(minimal.tools.size).toBe(8);
      // No sessionController: tools resolve workspace from fs cwd only and still work.
      const result = await runTool(
        minimal.tools,
        'canvas_list_boards',
        {},
        toolExec('sess_any', ws.root, {}),
      );
      expect(result.data.ok).toBe(true);
      expect(result.data.boards.map((b: any) => b.id)).toEqual(['main']);
    } finally {
      await minimal.dispose();
    }

    // Nothing at all: apply() must not throw and dispose must be safe.
    const empty = await createFakeHost({
      root: ws.root,
      sessions: [],
      withWebServer: false,
      withTools: false,
      withSessionController: false,
    });
    expect(empty.routes).toHaveLength(0);
    await empty.dispose();

    // Restore outer host for afterEach disposal (dispose is idempotent).
    host = await setupHost();
  });
});
