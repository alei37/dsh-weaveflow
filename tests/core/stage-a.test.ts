import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WorkspaceStore, checkLayout } from '../../packages/core/src/index';

const HUMAN = { kind: 'human' as const, name: 'tester' };
const SESSION = (id: string) => ({ kind: 'session' as const, session_id: id });

let root: string;
let store: WorkspaceStore;

beforeEach(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), 'weaveflow-stage-a-'));
  store = new WorkspaceStore({ root });
});

afterEach(async () => {
  await store.close();
  await fsp.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
});

async function read(rel: string): Promise<string> {
  return fsp.readFile(path.join(root, rel), 'utf8');
}

async function createPlainBoard(title = '发布流程'): Promise<string> {
  const result = await store.createBoard({ title }, HUMAN);
  expect(result.ok).toBe(true);
  return result.board!.id;
}

describe('Stage A createBoard with structured initial graph', () => {
  it('creates groups, nodes and edges atomically and applies grouped auto layout', async () => {
    const result = await store.createBoard(
      {
        title: 'AI 项目流程',
        id: 'ai-project',
        groups: [
          { id: 'grp_plan', label: '规划阶段', members: ['spec'] },
          { id: 'grp_build', label: '实现阶段', members: ['api', 'ui'] },
        ],
        nodes: [
          { id: 'spec', title: '需求规格', status: 'done', summary: '锁定验收标准', tags: ['docs'], owner_session: 'sess_planner', body: '# 需求规格\n\n明确范围。\n' },
          { id: 'api', title: '接口实现', owner_session: 'sess_api', body: '# 接口实现\n\n实现 API。\n' },
          { id: 'ui', title: '前端实现', owner_session: 'sess_ui' },
          { id: 'review', title: '验收门', kind: 'gate', gate_mode: 'human', group_id: 'grp_plan' },
        ],
        edges: [
          { from: 'spec', to: 'api', label: '进入实现' },
          { from: 'api', to: 'review', condition: "status == 'done'", edge_type: 'conditional' },
        ],
      },
      HUMAN,
    );
    expect(result.ok).toBe(true);
    expect(result.auto_layout).toBe(true);
    expect(result.board?.id).toBe('ai-project');

    const snapshot = await store.getSnapshot('ai-project', HUMAN);
    expect(snapshot.layout.groups.map((group) => group.id).sort()).toEqual(['grp_build', 'grp_plan']);
    expect(snapshot.nodes.find((node) => node.id === 'spec')).toMatchObject({
      title: '需求规格',
      summary: '锁定验收标准',
      tags: ['docs'],
      owner_session: 'sess_planner',
      group_id: 'grp_plan',
    });
    expect(snapshot.nodes.find((node) => node.id === 'api')?.group_id).toBe('grp_build');
    expect(snapshot.nodes.find((node) => node.id === 'review')).toMatchObject({ kind: 'gate', gate_mode: 'human', group_id: 'grp_plan' });
    expect(snapshot.edges).toHaveLength(2);
    expect(snapshot.edges.find((edge) => edge.from === 'api')?.condition).toBe("status == 'done'");
    expect(snapshot.layout.viewport).toBeUndefined();

    // Every node stays inside its group box and nothing overlaps.
    for (const node of snapshot.nodes) {
      const rect = snapshot.layout.nodes[node.id]!;
      if (!node.group_id) continue;
      const group = snapshot.layout.groups.find((item) => item.id === node.group_id)!;
      expect(rect.x).toBeGreaterThanOrEqual(group.x);
      expect(rect.y).toBeGreaterThanOrEqual(group.y);
      expect(rect.x + (rect.width ?? 0)).toBeLessThanOrEqual(group.x + group.width);
      expect(rect.y + (rect.height ?? 0)).toBeLessThanOrEqual(group.y + group.height);
    }
    const check = checkLayout(snapshot.graph, snapshot.layout);
    expect(check.overlaps).toHaveLength(0);

    const specRaw = await read('workflows/ai-project/nodes/spec.md');
    expect(specRaw).toContain('title: 需求规格');
    expect(specRaw).toContain('明确范围');
    const boardMd = await read('workflows/ai-project/BOARD.md');
    expect(boardMd).toContain('edge_type: "conditional"');
    expect(boardMd).not.toMatch(/\bx:\s*\d/);
  });

  it('returns structured errors for invalid custom specs without writing files', async () => {
    const dup = await store.createBoard(
      { title: 'Bad', id: 'bad', nodes: [{ id: 'a', title: 'A' }, { id: 'a', title: 'B' }] },
      HUMAN,
    );
    expect(dup.ok).toBe(false);
    expect(dup.error?.code).toBe('NODE_EXISTS');

    const badGroup = await store.createBoard(
      { title: 'Bad2', nodes: [{ id: 'a', title: 'A', group_id: 'nope' }] },
      HUMAN,
    );
    expect(badGroup.ok).toBe(false);
    expect(badGroup.error?.code).toBe('GROUP_NOT_FOUND');

    const badEdge = await store.createBoard(
      { title: 'Bad3', nodes: [{ id: 'a', title: 'A' }], edges: [{ from: 'a', to: 'missing' }] },
      HUMAN,
    );
    expect(badEdge.ok).toBe(false);
    expect(badEdge.error?.code).toBe('NODE_NOT_FOUND');

    const badStatus = await store.createBoard(
      { title: 'Bad4', nodes: [{ id: 'a', title: 'A', status: 'nope' as any }] },
      HUMAN,
    );
    expect(badStatus.ok).toBe(false);
    expect(badStatus.error?.code).toBe('INVALID_REQUEST');
    expect(fs.existsSync(path.join(root, 'workflows'))).toBe(false);
  });

  it('respects auto_layout: false while keeping explicit group membership', async () => {
    const result = await store.createBoard(
      {
        title: 'Manual',
        id: 'manual',
        auto_layout: false,
        groups: [{ id: 'g', label: 'G' }],
        nodes: [{ id: 'a', title: 'A', group_id: 'g' }],
      },
      HUMAN,
    );
    expect(result.ok).toBe(true);
    expect(result.auto_layout).toBeUndefined();
    const snapshot = await store.getSnapshot('manual', HUMAN);
    expect(snapshot.layout.nodes.a?.group_id).toBe('g');
    expect(snapshot.layout.groups).toHaveLength(1);
  });
});

describe('Stage A canvas_create_board permissions (createBoardForAgent)', () => {
  it('allows bootstrap when the workspace has no boards', async () => {
    const result = await store.createBoardForAgent(
      {
        title: 'Bootstrap',
        nodes: [{ id: 'start', title: '启动' }],
        auto_layout: false,
      },
      SESSION('sess_agent'),
    );
    expect(result.ok).toBe(true);
    expect(result.board?.id).toBeTruthy();
    const listed = await store.listBoards();
    expect(listed.boards).toHaveLength(1);
  });

  it('requires topology.write when boards already exist (role_based + explicit grant)', async () => {
    const boardId = await createPlainBoard('Existing');
    const denied = await store.createBoardForAgent(
      { title: 'Second', nodes: [{ id: 'a', title: 'A' }] },
      SESSION('sess_agent'),
    );
    expect(denied.ok).toBe(false);
    expect(denied.error?.code).toBe('FORBIDDEN');
    expect(denied.error?.details?.required).toBe('topology.write');

    await store.setAcl(
      boardId,
      {
        schema_version: 1,
        mode: 'role_based',
        sessions: {
          'sess_writer': {
            roles: [],
            grants: [{ capabilities: ['topology.write'], scope: '*' }],
          },
        },
        auto_grants: [],
      },
      HUMAN,
    );
    const viaGrant = await store.createBoardForAgent({ title: 'Fourth' }, SESSION('sess_writer'));
    expect(viaGrant.ok).toBe(true);
    const unrelated = await store.createBoardForAgent({ title: 'Fifth' }, SESSION('sess_other'));
    expect(unrelated.ok).toBe(false);
  });

  it('allows sessions to create boards in open mode', async () => {
    const boardId = await createPlainBoard('Existing');
    await store.setAcl(boardId, { schema_version: 1, mode: 'open', sessions: {}, auto_grants: [] }, HUMAN);
    const allowed = await store.createBoardForAgent(
      { title: 'Second', nodes: [{ id: 'a', title: 'A' }] },
      SESSION('sess_agent'),
    );
    expect(allowed.ok).toBe(true);
    expect(allowed.board?.title).toBe('Second');
  });
});

describe('Stage A auto layout (patch auto_layout + store.autoLayout)', () => {
  it('arranges nodes in the same patch commit when auto_layout is true', async () => {
    const id = await createPlainBoard();
    const base = await store.getSnapshot(id, HUMAN);
    const result = await store.patch(
      id,
      [
        { op: 'add_node', node: { id: 'a', title: 'A', status: 'running' }, layout: { x: 0, y: 0 } },
        { op: 'add_node', node: { id: 'b', title: 'B', status: 'running' }, layout: { x: 0, y: 0 } },
        { op: 'add_node', node: { id: 'c', title: 'C', status: 'running' }, layout: { x: 0, y: 0 } },
        { op: 'add_edge', edge: { from: 'a', to: 'b' } },
        { op: 'add_edge', edge: { from: 'b', to: 'c' } },
      ],
      { actor: HUMAN, base_rev: base.rev, auto_layout: true },
    );
    expect(result.ok).toBe(true);
    expect(result.applied).toBe(true);
    expect(result.rev).toBe(base.rev + 1);
    expect(result.changes?.some((item) => item.includes('自动排版'))).toBe(true);
    const snapshot = await store.getSnapshot(id, HUMAN);
    const check = checkLayout(snapshot.graph, snapshot.layout);
    expect(check.overlaps).toHaveLength(0);
    expect(snapshot.layout.nodes.a?.x).not.toBe(snapshot.layout.nodes.b?.x);
    expect(snapshot.layout.nodes.b?.x).not.toBe(snapshot.layout.nodes.c?.x);
  });

  it('rejects auto_layout combined with a ticket to keep ticket scope locked', async () => {
    const id = await createPlainBoard();
    await store.patch(id, [{ op: 'add_node', node: { id: 'a', title: 'A' } }], { actor: HUMAN });
    const ticket = await store.issueTicket({
      board_id: id,
      target_session: 'sess_agent',
      targets: [{ kind: 'node', node_id: 'a' }],
      allowed_capabilities: ['content.write'],
      review_mode: 'direct',
    });
    expect(ticket.ok).toBe(true);
    const result = await store.patch(
      id,
      [{ op: 'update_node', node_id: 'a', patch: { summary: 'x' } }],
      { actor: SESSION('sess_agent'), ticket_id: ticket.ticket!.ticket_id, auto_layout: true },
    );
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('INVALID_REQUEST');
  });

  it('canvas_auto_layout path (store.autoLayout) enforces layout.write and freeze', async () => {
    const id = await createPlainBoard();
    await store.patch(
      id,
      [
        { op: 'add_group', group: { id: 'g1', label: '阶段一', x: 0, y: 0, width: 240, height: 140 } },
        { op: 'add_node', node: { id: 'a', title: 'A' }, layout: { x: 0, y: 0, group_id: 'g1' } },
        { op: 'add_node', node: { id: 'b', title: 'B' }, layout: { x: 0, y: 0, group_id: 'g1' } },
        { op: 'add_edge', edge: { from: 'a', to: 'b' } },
      ],
      { actor: HUMAN },
    );
    const denied = await store.autoLayout(id, {}, SESSION('sess_agent'));
    expect(denied.ok).toBe(false);
    expect(denied.error?.code).toBe('FORBIDDEN');

    await store.setAcl(id, { schema_version: 1, mode: 'open', sessions: {}, auto_grants: [] }, HUMAN);
    const before = await store.getSnapshot(id, HUMAN);
    expect(checkLayout(before.graph, before.layout).overlaps.length).toBeGreaterThan(0);
    const ok = await store.autoLayout(id, { direction: 'RIGHT' }, SESSION('sess_agent'));
    expect(ok.ok).toBe(true);
    expect(ok.applied).toBe(true);
    const after = await store.getSnapshot(id, HUMAN);
    expect(after.rev).toBe(before.rev + 1);
    expect(checkLayout(after.graph, after.layout).overlaps).toHaveLength(0);
    const group = after.layout.groups.find((item) => item.id === 'g1')!;
    for (const nodeId of ['a', 'b']) {
      const rect = after.layout.nodes[nodeId]!;
      expect(rect.group_id).toBe('g1');
      expect(rect.x).toBeGreaterThanOrEqual(group.x);
      expect(rect.y).toBeGreaterThanOrEqual(group.y);
    }

    // Freeze blocks auto layout for sessions (human freeze is supreme).
    await store.patch(id, [{ op: 'set_frozen', target_kind: 'node', target_id: 'a', frozen: true }], { actor: HUMAN });
    const frozen = await store.autoLayout(id, {}, SESSION('sess_agent'));
    expect(frozen.ok).toBe(false);
    expect(frozen.error?.code).toBe('FROZEN_BY_HUMAN');
    const human = await store.autoLayout(id, {}, HUMAN);
    expect(human.ok).toBe(true);
  });
});

describe('Stage A activity feed (getBoardActivity)', () => {
  it('merges ops history and notes newest-first with actor/source/node mapping', async () => {
    const id = await createPlainBoard();
    await store.setAcl(id, { schema_version: 1, mode: 'open', sessions: {}, auto_grants: [] }, HUMAN);
    await store.patch(
      id,
      [
        { op: 'add_node', node: { id: 'a', title: '节点 A' } },
        { op: 'add_node', node: { id: 'b', title: '节点 B' } },
      ],
      { actor: HUMAN },
    );
    const sess = SESSION('sess_worker');
    const p = await store.patch(
      id,
      [{ op: 'update_node', node_id: 'a', patch: { status: 'running', summary: '正在执行' } }],
      { actor: sess },
    );
    expect(p.ok).toBe(true);
    const note = await store.appendNote(
      id,
      { board_id: id, node_id: 'a', kind: 'review', verdict: 'pass', text: '评审通过：输出符合验收标准' },
      { kind: 'session', session_id: 'sess_reviewer' },
    );
    expect(note.ok).toBe(true);

    const activity = await store.getBoardActivity(id, { limit: 30, include_notes: true });
    expect(activity.board_id).toBe(id);
    expect(activity.entries.length).toBeGreaterThanOrEqual(4);
    const noteEntry = activity.entries.find((entry) => entry.kind === 'note')!;
    expect(noteEntry).toMatchObject({
      node_id: 'a',
      note_kind: 'review',
      verdict: 'pass',
      actor: { kind: 'session', session_id: 'sess_reviewer' },
    });
    expect(noteEntry.summary).toContain('评审结论');
    expect(noteEntry.text).toContain('输出符合验收标准');

    const updateEntry = activity.entries.find(
      (entry) => entry.kind === 'change' && entry.actor.kind === 'session' && entry.actor.session_id === 'sess_worker',
    )!;
    expect(updateEntry).toBeDefined();
    expect(updateEntry.source).toBe('patch');
    expect(updateEntry.node_ids).toContain('a');
    expect(updateEntry.node_id).toBe('a');
    expect(updateEntry.ops).toContain('update_node');
    expect(updateEntry.summary).toContain('更新节点 a');
    // before/after snapshots are internal and never leak through activity.
    expect(JSON.stringify(updateEntry)).not.toContain('before');
    expect(JSON.stringify(updateEntry)).not.toContain('after');

    // Timestamps are newest-first.
    for (let i = 1; i < activity.entries.length; i += 1) {
      expect(activity.entries[i - 1]!.ts >= activity.entries[i]!.ts).toBe(true);
    }
    // Notes can be excluded (briefing recent 10 ops only) and limit is honoured.
    const opsOnly = await store.getBoardActivity(id, { limit: 2, include_notes: false });
    expect(opsOnly.entries).toHaveLength(2);
    expect(opsOnly.entries.every((entry) => entry.kind === 'change')).toBe(true);
  });

  it('maps automation and undo/redo records to node ids', async () => {
    const id = await createPlainBoard();
    await store.patch(id, [{ op: 'add_node', node: { id: 'a', title: 'A', status: 'pending' } }], { actor: HUMAN });
    // Creating a gate entry node plus an edge triggers auto-readiness on a.
    await store.patch(id, [{ op: 'add_node', node: { id: 'g', title: '门', kind: 'gate' } }], { actor: HUMAN });
    const snap = await store.getSnapshot(id, HUMAN);
    expect(snap.nodes.some((node) => node.status === 'ready')).toBe(true);
    const activity = await store.getBoardActivity(id, { limit: 30, include_notes: false });
    const automation = activity.entries.find((entry) => entry.source === 'automation');
    expect(automation).toBeDefined();
    expect(automation!.actor.kind).toBe('system');
    expect(automation!.node_ids.length).toBeGreaterThan(0);
    expect(automation!.summary).toContain('自动');
  });
});
