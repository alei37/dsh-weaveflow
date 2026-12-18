import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WorkspaceStore, type WorkspaceStoreOptions } from '../../packages/core/src/index';

const HUMAN = { kind: 'human' as const, name: 'tester' };
const SESSION = (id: string) => ({ kind: 'session' as const, session_id: id });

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

async function createBoard(title = '发布流程'): Promise<string> {
  const result = await store.createBoard({ title }, HUMAN);
  expect(result.ok).toBe(true);
  return result.board!.id;
}

async function read(rel: string): Promise<string> {
  return fsp.readFile(path.join(root, rel), 'utf8');
}

beforeEach(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), 'weaveflow-test-'));
  store = await makeStore();
});

afterEach(async () => {
  await store.close();
  await fsp.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
});

describe('WorkspaceStore boards', () => {
  it('creates a board with expected on-disk files', async () => {
    const id = await createBoard('发布流程');
    expect(id).toMatch(/^[a-z0-9-]+$/);
    const files = await fsp.readdir(root, { recursive: true });
    const rels = files.map((item) => String(item).split(path.sep).join('/'));
    expect(rels).toContain('.dsh-canvas/index.yaml');
    expect(rels).toContain('.dsh-canvas/roles.yaml');
    expect(rels).toContain(`workflows/${id}/BOARD.md`);
    expect(rels).toContain(`workflows/${id}/layout.json`);
    expect(rels).toContain(`workflows/${id}/acl.yaml`);
    expect(rels).toContain(`workflows/${id}/ops.jsonl`);
    const boardMd = await read(`workflows/${id}/BOARD.md`);
    expect(boardMd).toContain('<!-- canvas:graph:start -->');
    expect(boardMd).toContain('workflow-graph');
    expect(boardMd).toContain('board_id:');
    expect(boardMd).not.toContain('"x"');
    const snapshot = await store.getSnapshot(id, HUMAN);
    expect(snapshot.board.id).toBe(id);
    expect(snapshot.nodes).toEqual([]);
    expect(snapshot.acl_mode).toBe('role_based');
  });

  it('leaves the viewport unset on new boards so the client can fit the graph', async () => {
    const id = await createBoard('视图适配');
    const snapshot = await store.getSnapshot(id, HUMAN);
    expect(snapshot.layout.viewport).toBeUndefined();
  });

  it('creates a pipeline template and auto-readies the entry node', async () => {
    const result = await store.createBoard({ title: 'Pipeline', id: 'pipe', template: 'pipeline' }, HUMAN);
    expect(result.ok).toBe(true);
    const snapshot = await store.getSnapshot('pipe', HUMAN);
    expect(snapshot.nodes.map((node) => node.id).sort()).toEqual(['accept', 'execute', 'plan']);
    const byId = Object.fromEntries(snapshot.nodes.map((node) => [node.id, node.status]));
    expect(byId.plan).toBe('ready');
    expect(byId.execute).toBe('pending');
    expect(byId.accept).toBe('pending');
    const boardMd = await read('workflows/pipe/BOARD.md');
    expect(boardMd).toContain('edge_type: "normal"');
    expect(boardMd).toContain('gate_mode: "human"');
  });

  it('links existing workspace markdown files without rewriting them', async () => {
    await fsp.mkdir(path.join(root, 'docs'), { recursive: true });
    const original = '# 需求文档\n\n用户故事正文。\n';
    await fsp.writeFile(path.join(root, 'docs/req.md'), original, 'utf8');
    const result = await store.createBoard({ title: '链接', files: ['docs/req.md'] }, HUMAN);
    expect(result.ok).toBe(true);
    const id = result.board!.id;
    const snapshot = await store.getSnapshot(id, HUMAN);
    const node = snapshot.nodes[0]!;
    expect(node.source).toBe('docs/req.md');
    expect(node.title).toBe('需求文档');
    expect(node.internal).toBe(false);
    expect(await read('docs/req.md')).toBe(original);
    // External markdown files are never rewritten by automation.
    expect(node.status).toBe('pending');
  });

  it('lists boards and resolves defaults', async () => {
    const a = await createBoard('A');
    const result = await store.createBoard({ title: 'B', id: 'board-b' }, HUMAN);
    expect(result.ok).toBe(true);
    const listed = await store.listBoards();
    expect(listed.boards.map((board) => board.id)).toEqual([a, 'board-b']);
    expect(listed.default_board).toBe(a);
    expect(await store.resolveBoardId()).toBe(a);
    expect(await store.resolveBoardId('board-b')).toBe('board-b');
    expect(await store.resolveBoardId('nope')).toBeNull();
  });

  it('updates metadata and archives/deletes boards safely', async () => {
    const id = await createBoard('Temp');
    expect((await store.updateBoardMeta(id, { title: '新标题', pinned: true }, HUMAN)).ok).toBe(true);
    const snapshot = await store.getSnapshot(id, HUMAN);
    expect(snapshot.board.title).toBe('新标题');
    expect(snapshot.board.pinned).toBe(true);
    expect(await read(`workflows/${id}/BOARD.md`)).toContain('# 新标题');
    expect((await store.updateBoardMeta(id, { archived: true }, HUMAN)).ok).toBe(true);
    expect((await store.deleteBoard(id, HUMAN)).ok).toBe(true);
    expect(await store.resolveBoardId(id)).toBeNull();
    const trash = await fsp.readdir(path.join(root, '.dsh-canvas/trash'));
    expect(trash.length).toBeGreaterThan(0);
  });
});

describe('WorkspaceStore patch semantics', () => {
  it('adds nodes, edges and edits content losslessly', async () => {
    const id = await createBoard('流程');
    const result = await store.patch(
      id,
      [
        {
          op: 'add_node',
          node: { id: 'prework', title: '前置检查', kind: 'step', summary: '收集输入', tags: ['准备'], body: '# 前置检查\n\n正文第一行。\n' },
          layout: { x: 100, y: 120 },
        },
        { op: 'add_node', node: { id: 'build', title: '构建', kind: 'step', summary: '产出镜像', owner_session: 'session-worker' } },
        { op: 'add_edge', edge: { from: 'prework', to: 'build', label: '输入就绪' } },
      ],
      { actor: HUMAN },
    );
    expect(result.ok).toBe(true);
    expect(result.applied).toBe(true);
    const snapshot = await store.getSnapshot(id, HUMAN);
    expect(snapshot.nodes.map((node) => node.id).sort()).toEqual(['build', 'prework']);
    const prework = snapshot.nodes.find((node) => node.id === 'prework')!;
    expect(prework.status).toBe('ready');
    expect(prework.summary).toBe('收集输入');
    expect(prework.source).toBe(`workflows/${id}/nodes/prework.md`);
    expect(snapshot.edges[0]!.label).toBe('输入就绪');
    const md = await read(`workflows/${id}/nodes/prework.md`);
    expect(md).toContain('tags:');
    expect(md).toContain('准备');
    expect(md).toContain('# 前置检查');
    expect(md).not.toContain('"x"');
    expect(await read(`workflows/${id}/BOARD.md`)).toContain('label: "输入就绪"');
    // Geometry only in layout.json.
    const layout = JSON.parse(await read(`workflows/${id}/layout.json`));
    expect(layout.nodes.prework.x).toBe(100);
    expect(layout.nodes.prework.group_id).toBeNull();
  });

  it('update_node keeps unrelated bytes (comment lines, body, directives)', async () => {
    const id = await createBoard('流程');
    await store.patch(id, [{ op: 'add_node', node: { id: 'a', title: 'A', body: '# A\n\n保留我。\n' } }], { actor: HUMAN });
    const rel = `workflows/${id}/nodes/a.md`;
    const before = await read(rel);
    const withComment = before.replace('id: a', 'id: a\n# 这是一条注释\ncustom_key: keep-me');
    await fsp.writeFile(path.join(root, rel), withComment, 'utf8');
    await store.patch(id, [{ op: 'update_node', node_id: 'a', patch: { status: 'running', summary: '进行中', title: 'A2' } }], { actor: HUMAN });
    const after = await read(rel);
    expect(after).toContain('# 这是一条注释');
    expect(after).toContain('custom_key: keep-me');
    expect(after).toMatch(/status: "?running"?/);
    expect(after).toMatch(/summary: "?进行中"?/);
    expect(after).toContain('保留我。');
    expect(after).toContain('# A2');
    const detail = await store.getNodeDetail(id, 'a');
    expect(detail.parsed?.status).toBe('running');
    expect(detail.parsed?.summary).toBe('进行中');
    expect(detail.parsed?.title).toBe('A2');
  });

  it('update_node_body preserves frontmatter and appends directives', async () => {
    const id = await createBoard('流程');
    await store.patch(id, [{ op: 'add_node', node: { id: 'a', title: 'A', status: 'running' } }], { actor: HUMAN });
    await store.patch(id, [{ op: 'update_node_body', node_id: 'a', content: '# 新正文\n\n内容。\n' }], { actor: HUMAN });
    await store.patch(id, [{ op: 'append_directive', node_id: 'a', text: '请补充验收标准' }], { actor: HUMAN });
    const md = await read(`workflows/${id}/nodes/a.md`);
    expect(md).toMatch(/status: "?running"?/);
    expect(md).toContain('# 新正文');
    expect(md).toContain('<!-- canvas:directives:start -->');
    expect(md).toContain('请补充验收标准');
    const detail = await store.getNodeDetail(id, 'a');
    expect(detail.directives.length).toBe(1);
    expect(detail.directives[0]!.text).toBe('请补充验收标准');
    expect(detail.total_lines).toBeGreaterThan(3);
  });

  it('replace_node_lines only replaces the selected lines', async () => {
    const id = await createBoard('流程');
    await store.patch(id, [{ op: 'add_node', node: { id: 'a', title: 'A', body: '# A\n\nline one\nline two\nline three\n' } }], { actor: HUMAN });
    const detail = await store.getNodeDetail(id, 'a');
    const raw = detail.raw!;
    const lines = raw.split('\n');
    const lineOne = lines.findIndex((line) => line === 'line one') + 1;
    const lineTwo = lines.findIndex((line) => line === 'line two') + 1;
    await store.patch(id, [{ op: 'replace_node_lines', node_id: 'a', start_line: lineOne, end_line: lineTwo, content: 'LINE ONE\nLINE TWO' }], { actor: HUMAN });
    const after = await read(`workflows/${id}/nodes/a.md`);
    expect(after).toContain('LINE ONE\nLINE TWO');
    expect(after).not.toContain('line one');
    expect(after).toContain('line three');
    const bad = await store.patch(id, [{ op: 'replace_node_lines', node_id: 'a', start_line: 999, end_line: 1000, content: 'x' }], { actor: HUMAN });
    expect(bad.ok).toBe(false);
    expect(bad.error?.code).toBe('INVALID_REQUEST');
  });

  it('rejects unsupported edits to frozen nodes for agents and allows humans', async () => {
    const id = await createBoard('流程');
    await store.patch(id, [{ op: 'add_node', node: { id: 'a', title: 'A' } }], { actor: HUMAN });
    await store.setAcl(
      id,
      {
        schema_version: 1,
        mode: 'open',
        sessions: {},
        auto_grants: [],
      },
      HUMAN,
    );
    const freeze = await store.patch(id, [{ op: 'set_frozen', target_kind: 'node', target_id: 'a', frozen: true }], { actor: HUMAN });
    expect(freeze.ok).toBe(true);
    const denied = await store.patch(id, [{ op: 'update_node_body', node_id: 'a', content: 'x' }], { actor: SESSION('s1') });
    expect(denied.ok).toBe(false);
    expect(denied.error?.code).toBe('FROZEN_BY_HUMAN');
    const deniedUnfreeze = await store.patch(id, [{ op: 'set_frozen', target_kind: 'node', target_id: 'a', frozen: false }], { actor: SESSION('s1') });
    expect(deniedUnfreeze.ok).toBe(false);
    const humanEdit = await store.patch(id, [{ op: 'update_node_body', node_id: 'a', content: 'human can edit' }], { actor: HUMAN });
    expect(humanEdit.ok).toBe(true);
    const unfreeze = await store.patch(id, [{ op: 'set_frozen', target_kind: 'node', target_id: 'a', frozen: false }], { actor: HUMAN });
    expect(unfreeze.ok).toBe(true);
    expect(await read(`workflows/${id}/nodes/a.md`)).toContain('human can edit');
  });

  it('detects stale base_rev conflicts', async () => {
    const id = await createBoard('流程');
    await store.patch(id, [{ op: 'add_node', node: { id: 'a', title: 'A' } }], { actor: HUMAN });
    const snap1 = await store.getSnapshot(id, HUMAN);
    await store.patch(id, [{ op: 'update_node', node_id: 'a', patch: { status: 'done' } }], { actor: HUMAN });
    const conflict = await store.patch(id, [{ op: 'update_node', node_id: 'a', patch: { status: 'failed' } }], { actor: HUMAN, base_rev: snap1.rev });
    expect(conflict.ok).toBe(false);
    expect(conflict.error?.code).toBe('CONFLICT');
    expect(conflict.error?.current_rev).toBe(snap1.rev + 1);
    const ok = await store.patch(id, [{ op: 'update_node', node_id: 'a', patch: { status: 'failed' } }], { actor: HUMAN, base_rev: snap1.rev + 1 });
    expect(ok.ok).toBe(true);
  });

  it('undoes and redoes human edits through ops.jsonl snapshots', async () => {
    const id = await createBoard('流程');
    await store.patch(id, [{ op: 'add_node', node: { id: 'a', title: 'A' } }], { actor: HUMAN });
    await store.patch(id, [{ op: 'update_node_body', node_id: 'a', content: 'first' }], { actor: HUMAN });
    expect(await read(`workflows/${id}/nodes/a.md`)).toContain('first');
    const undo = await store.undoRedo(id, 'undo', HUMAN);
    expect(undo.ok).toBe(true);
    expect(undo.changed).toBe(true);
    expect(await read(`workflows/${id}/nodes/a.md`)).not.toContain('first');
    const redo = await store.undoRedo(id, 'redo', HUMAN);
    expect(redo.ok).toBe(true);
    expect(redo.changed).toBe(true);
    expect(await read(`workflows/${id}/nodes/a.md`)).toContain('first');
    const agentUndo = await store.undoRedo(id, 'undo', SESSION('s1'));
    expect(agentUndo.ok).toBe(false);
  });

  it('applies layout ops, groups, stickies and frozen group semantics', async () => {
    const id = await createBoard('流程');
    await store.patch(
      id,
      [
        { op: 'add_node', node: { id: 'a', title: 'A' } },
        { op: 'add_node', node: { id: 'b', title: 'B' } },
        { op: 'add_group', group: { id: 'grp_design', label: '设计', x: 40, y: 60, width: 600, height: 360 } },
      ],
      { actor: HUMAN },
    );
    await store.patch(
      id,
      [
        { op: 'set_layout', nodes: [{ id: 'a', x: 80, y: 120, group_id: 'grp_design' }, { id: 'b', x: 400, y: 120 }] },
        { op: 'add_sticky', note: { id: 'note_1', text: '注意：先评审', x: 60, y: 420 } },
        { op: 'set_frozen', target_kind: 'group', target_id: 'grp_design', frozen: true },
      ],
      { actor: HUMAN },
    );
    const snap = await store.getSnapshot(id, HUMAN);
    expect(snap.layout.groups[0]!.frozen).toBe(true);
    expect(snap.layout.notes[0]!.text).toBe('注意：先评审');
    expect(snap.nodes.find((node) => node.id === 'a')!.frozen).toBe(true);
    expect(snap.nodes.find((node) => node.id === 'b')!.frozen).toBe(false);
    // group frozen blocks agent content edit even in open mode
    await store.setAcl(id, { schema_version: 1, mode: 'open', sessions: {}, auto_grants: [] }, HUMAN);
    const denied = await store.patch(id, [{ op: 'update_node', node_id: 'a', patch: { summary: 'x' } }], { actor: SESSION('s1') });
    expect(denied.ok).toBe(false);
    expect(denied.error?.code).toBe('FROZEN_BY_HUMAN');
    // A frozen group is also immutable for agents.
    const frozenGroupEdit = await store.patch(id, [{ op: 'update_group', group_id: 'grp_design', patch: { label: '设计 v2' } }], { actor: SESSION('s1') });
    expect(frozenGroupEdit.ok).toBe(false);
    expect(frozenGroupEdit.error?.code).toBe('FROZEN_BY_HUMAN');
    // Non-frozen node outside the group can still be edited by agents in open mode.
    const outsideEdit = await store.patch(id, [{ op: 'update_node', node_id: 'b', patch: { summary: '组外可改' } }], { actor: SESSION('s1') });
    expect(outsideEdit.ok).toBe(true);
    // The human unfreezes the group, then agents may edit it.
    await store.patch(id, [{ op: 'set_frozen', target_kind: 'group', target_id: 'grp_design', frozen: false }], { actor: HUMAN });
    const moved = await store.patch(id, [{ op: 'update_group', group_id: 'grp_design', patch: { label: '设计 v2' } }], { actor: SESSION('s1') });
    expect(moved.ok).toBe(true);
    const layout = JSON.parse(await read(`workflows/${id}/layout.json`));
    expect(layout.groups[0].label).toBe('设计 v2');
    expect(layout.nodes.a.group_id).toBe('grp_design');
  });

  it('handles artifact attach, pin, detach and markdown image extraction', async () => {
    const id = await createBoard('流程');
    await fsp.mkdir(path.join(root, 'figs'), { recursive: true });
    await fsp.writeFile(path.join(root, 'figs/a.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    await fsp.writeFile(path.join(root, 'figs/b.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    await store.patch(
      id,
      [{ op: 'add_node', node: { id: 'a', title: 'A', body: '# A\n\n![图一](../figs/a.png)\n' } }],
      { actor: HUMAN },
    );
    let snap = await store.getSnapshot(id, HUMAN);
    let node = snap.nodes.find((item) => item.id === 'a')!;
    expect(node.outputs.length).toBe(1);
    expect(node.outputs[0]!.path).toBe(`workflows/${id}/figs/a.png`.replace(`workflows/${id}/figs/a.png`, 'workflows/' + id + '/figs/a.png'));
    // The markdown image relative path resolves against the node file's directory;
    // create the file where it resolves.
    const resolved = node.outputs[0]!.path;
    expect(resolved).toContain('figs/a.png');
    await store.patch(id, [{ op: 'attach_artifact', node_id: 'a', output: { path: 'figs/b.png', caption: '图二', pinned: true } }], { actor: HUMAN });
    snap = await store.getSnapshot(id, HUMAN);
    node = snap.nodes.find((item) => item.id === 'a')!;
    const b = node.outputs.find((item) => item.path === 'figs/b.png')!;
    expect(b.pinned).toBe(true);
    expect(node.cover?.path).toBe('figs/b.png');
    await store.patch(id, [{ op: 'detach_artifact', node_id: 'a', output_id: b.id }], { actor: HUMAN });
    snap = await store.getSnapshot(id, HUMAN);
    node = snap.nodes.find((item) => item.id === 'a')!;
    expect(node.outputs.find((item) => item.path === 'figs/b.png')).toBeUndefined();
  });

  it('relinks a missing source and marks it present', async () => {
    const id = await createBoard('流程');
    await store.patch(id, [{ op: 'add_node', node: { id: 'a', title: 'A' } }], { actor: HUMAN });
    const rel = `workflows/${id}/nodes/a.md`;
    await fsp.rename(path.join(root, rel), path.join(root, 'external-a.md'));
    let snap = await store.refreshFromDisk({});
    expect(snap.changed).toBe(true);
    const nodeMissing = (await store.getSnapshot(id, HUMAN)).nodes.find((node) => node.id === 'a')!;
    expect(nodeMissing.source_exists).toBe(false);
    expect(nodeMissing.issues.some((issue) => issue.code === 'MISSING_SOURCE')).toBe(true);
    const relink = await store.patch(id, [{ op: 'relink_source', node_id: 'a', source: 'external-a.md' }], { actor: HUMAN });
    expect(relink.ok).toBe(true);
    const node = (await store.getSnapshot(id, HUMAN)).nodes.find((item) => item.id === 'a')!;
    expect(node.source_exists).toBe(true);
    expect(node.source).toBe('external-a.md');
  });

  it('emits change events and supports external edits', async () => {
    const events: string[] = [];
    await store.close();
    store = await makeStore({ onChange: (event) => events.push(`${event.reason}:${event.board_id ?? ''}`) });
    const id = await createBoard('流程');
    await store.patch(id, [{ op: 'add_node', node: { id: 'a', title: 'A' } }], { actor: HUMAN });
    expect(events.some((event) => event.startsWith('patch'))).toBe(true);
    const rel = `workflows/${id}/nodes/a.md`;
    const raw = await read(rel);
    const edited = raw.replace('status: ready', 'status: done\nsummary: 外部摘要');
    expect(edited).not.toBe(raw);
    await fsp.writeFile(path.join(root, rel), edited, 'utf8');
    const refreshed = await store.refreshFromDisk({ paths: [rel] });
    expect(refreshed.changed).toBe(true);
    const snap = await store.getSnapshot(id, HUMAN);
    // graph.title stays authoritative for the card; frontmatter updates are visible in detail.
    const detail = await store.getNodeDetail(id, 'a');
    expect(detail.parsed?.summary).toBe('外部摘要');
    expect(detail.parsed?.status).toBe('done');
    expect(snap.nodes[0]!.title).toBe('A');
  });

  it('recovers from a corrupt layout.json with a backup and auto layout', async () => {
    const id = await createBoard('流程');
    await store.patch(id, [{ op: 'add_node', node: { id: 'a', title: 'A' } }], { actor: HUMAN });
    await fsp.writeFile(path.join(root, `workflows/${id}/layout.json`), '{ not valid json', 'utf8');
    const snap = await store.getSnapshot(id, HUMAN);
    expect(snap.layout_recovered).toBe(true);
    const backups = (await fsp.readdir(path.join(root, `workflows/${id}`))).filter((name) => name.includes('layout.json.corrupt'));
    expect(backups.length).toBeGreaterThan(0);
    const layout = JSON.parse(await read(`workflows/${id}/layout.json`));
    expect(layout.nodes.a).toBeTruthy();
    expect(snap.layout.nodes.a).toBeTruthy();
  });

  it('keeps the last good graph when BOARD.md is malformed and blocks topology writes', async () => {
    const id = await createBoard('流程');
    await store.patch(
      id,
      [
        { op: 'add_node', node: { id: 'a', title: 'A' } },
        { op: 'add_node', node: { id: 'b', title: 'B' } },
        { op: 'add_edge', edge: { from: 'a', to: 'b' } },
      ],
      { actor: HUMAN },
    );
    const boardRel = `workflows/${id}/BOARD.md`;
    const original = await read(boardRel);
    const broken = original.replace('nodes:', 'nodes: [oops');
    await fsp.writeFile(path.join(root, boardRel), broken, 'utf8');
    const snap = await store.getSnapshot(id, HUMAN);
    expect(snap.graph_error).toBeTruthy();
    expect(snap.graph_error?.line).toBeGreaterThan(0);
    expect(snap.nodes.length).toBe(2);
    expect(snap.edges.length).toBe(1);
    const blocked = await store.patch(id, [{ op: 'add_node', node: { id: 'c', title: 'C' } }], { actor: HUMAN });
    expect(blocked.ok).toBe(false);
    expect(blocked.error?.code).toBe('GRAPH_PARSE_ERROR');
    // Content edits still work on the last good graph.
    const content = await store.patch(id, [{ op: 'update_node', node_id: 'a', patch: { summary: '仍可改正文' } }], { actor: HUMAN });
    expect(content.ok).toBe(true);
    // Fixing the file clears the error.
    await fsp.writeFile(path.join(root, boardRel), original, 'utf8');
    const healed = await store.getSnapshot(id, HUMAN);
    expect(healed.graph_error).toBeNull();
  });

  it('degrades only the node with broken frontmatter and reports a line number', async () => {
    const id = await createBoard('流程');
    await store.patch(id, [{ op: 'add_node', node: { id: 'a', title: 'A' } }, { op: 'add_node', node: { id: 'b', title: 'B' } }], { actor: HUMAN });
    const rel = `workflows/${id}/nodes/a.md`;
    const raw = await read(rel);
    const edited = raw.replace(/status: "?ready"?/, 'status: [unclosed');
    expect(edited).not.toBe(raw);
    await fsp.writeFile(path.join(root, rel), edited, 'utf8');
    const snap = await store.getSnapshot(id, HUMAN);
    const a = snap.nodes.find((node) => node.id === 'a')!;
    const b = snap.nodes.find((node) => node.id === 'b')!;
    expect(a.degraded).toBe(true);
    expect(a.issues.some((issue) => issue.code === 'YAML_PARSE' && typeof issue.line === 'number')).toBe(true);
    expect(b.degraded).toBe(false);
    expect(snap.graph.nodes.length).toBe(2);
    // Raw file was not rewritten.
    expect(await read(rel)).toContain('status: [unclosed');
  });
});

describe('WorkspaceStore permissions and tickets', () => {
  async function boardWithNode(): Promise<string> {
    const id = await createBoard('权限');
    await store.patch(id, [{ op: 'add_node', node: { id: 'a', title: 'A', owner_session: 'session-worker' } }], { actor: HUMAN });
    return id;
  }

  it('denies unrelated sessions, allows implicit owner follow-up and role grants', async () => {
    const id = await boardWithNode();
    // An unrelated, un-granted session cannot touch a node owned by someone else.
    const before = await store.patch(
      id,
      [{ op: 'update_node', node_id: 'a', patch: { summary: 'x' } }],
      { actor: SESSION('session-other') },
    );
    expect(before.ok).toBe(false);
    expect(before.error?.code).toBe('FORBIDDEN');
    // Under the default role_based ACL a role-less owner may follow up on its
    // own node within owner:self (implicit owner grant; claim flow closure).
    const implicitOwner = await store.patch(
      id,
      [{ op: 'update_node', node_id: 'a', patch: { summary: '隐式 owner 更新' } }],
      { actor: SESSION('session-worker') },
    );
    expect(implicitOwner.ok, implicitOwner.error?.message).toBe(true);
    expect((await store.getSnapshot(id, HUMAN)).nodes.find((node) => node.id === 'a')?.summary).toBe('隐式 owner 更新');
    const acl = {
      schema_version: 1,
      mode: 'role_based' as const,
      sessions: { 'session-worker': { roles: ['worker'], grants: [] } },
      auto_grants: [],
    };
    expect((await store.setAcl(id, acl, HUMAN)).ok).toBe(true);
    // worker has content.write on owner:self; node owner matches.
    const own = await store.patch(id, [{ op: 'update_node', node_id: 'a', patch: { summary: 'worker 更新' } }], { actor: SESSION('session-worker') });
    expect(own.ok).toBe(true);
    // status update via runtime.report is permitted by the worker grant.
    const status = await store.patch(id, [{ op: 'update_node', node_id: 'a', patch: { status: 'running' } }], { actor: SESSION('session-worker') });
    expect(status.ok).toBe(true);
    // another session cannot.
    const other = await store.patch(id, [{ op: 'update_node', node_id: 'a', patch: { summary: 'x' } }], { actor: SESSION('session-other') });
    expect(other.ok).toBe(false);
    expect(other.error?.code).toBe('FORBIDDEN');
  });

  it('enforces human-only gates and human-only ticket ops', async () => {
    const id = await createBoard('门');
    await store.patch(id, [{ op: 'add_node', node: { id: 'gate', title: '验收', kind: 'gate' } }], { actor: HUMAN });
    await store.setAcl(
      id,
      {
        schema_version: 1,
        mode: 'open',
        sessions: {},
        auto_grants: [],
      },
      HUMAN,
    );
    const denied = await store.patch(id, [{ op: 'gate_decision', node_id: 'gate', decision: 'approve' }], { actor: SESSION('s1') });
    expect(denied.ok).toBe(false);
    expect(denied.error?.code).toBe('FORBIDDEN');
    const approved = await store.patch(id, [{ op: 'gate_decision', node_id: 'gate', decision: 'approve', comment: 'LGTM' }], { actor: HUMAN });
    expect(approved.ok).toBe(true);
    const snap = await store.getSnapshot(id, HUMAN);
    expect(snap.nodes.find((node) => node.id === 'gate')!.status).toBe('done');
    expect(await read(`workflows/${id}/nodes/gate.md`)).toContain('审批通过：LGTM');
  });

  it('issues scoped tickets, applies allowed ops once, and routes out-of-scope ops to proposals', async () => {
    const id = await boardWithNode();
    await store.patch(id, [{ op: 'add_node', node: { id: 'b', title: 'B' } }], { actor: HUMAN });
    const refs = await store.buildReferences(id, [{ kind: 'node', node_id: 'a' }]);
    expect(refs.ok).toBe(true);
    expect(refs.contexts![0]!.token).toBe('@node:a');
    const ticketResult = await store.issueTicket({
      board_id: id,
      target_session: 'session-worker',
      targets: refs.targets!,
      allowed_capabilities: ['content.write'],
      review_mode: 'direct',
    });
    expect(ticketResult.ok).toBe(true);
    const ticket = ticketResult.ticket!;
    expect(ticket.ticket_id).toMatch(/^tkt_/);
    // Allowed op on targeted node
    const ok = await store.patch(
      id,
      [{ op: 'update_node', node_id: 'a', patch: { summary: 'ticket 修改' } }],
      { actor: SESSION('session-worker'), ticket_id: ticket.ticket_id },
    );
    expect(ok.ok).toBe(true);
    expect(ok.applied).toBe(true);
    expect((await store.getSnapshot(id, HUMAN)).nodes.find((node) => node.id === 'a')!.summary).toBe('ticket 修改');
    // Ticket is one-time
    const reused = await store.patch(
      id,
      [{ op: 'update_node', node_id: 'a', patch: { summary: '第二次' } }],
      { actor: SESSION('session-worker'), ticket_id: ticket.ticket_id },
    );
    expect(reused.ok).toBe(false);
    expect(reused.error?.code).toBe('TICKET_USED');
    // Wrong session
    const ticket2 = (
      await store.issueTicket({
        board_id: id,
        target_session: 'session-worker',
        targets: [{ kind: 'node', node_id: 'a' }],
        allowed_capabilities: ['content.write'],
      })
    ).ticket!;
    const wrong = await store.patch(
      id,
      [{ op: 'update_node', node_id: 'a', patch: { summary: 'x' } }],
      { actor: SESSION('session-other'), ticket_id: ticket2.ticket_id },
    );
    expect(wrong.ok).toBe(false);
    expect(wrong.error?.code).toBe('TICKET_SCOPE');
    // Out of scope: node b not in ticket → proposal created, allowed ops still apply
    const ticket3 = (
      await store.issueTicket({
        board_id: id,
        target_session: 'session-worker',
        targets: [{ kind: 'node', node_id: 'a' }],
        allowed_capabilities: ['content.write'],
      })
    ).ticket!;
    const mixed = await store.patch(
      id,
      [
        { op: 'update_node', node_id: 'a', patch: { summary: 'ok' } },
        { op: 'update_node', node_id: 'b', patch: { summary: 'out' } },
      ],
      { actor: SESSION('session-worker'), ticket_id: ticket3.ticket_id },
    );
    expect(mixed.ok).toBe(true);
    expect(mixed.applied).toBe(true);
    expect(mixed.out_of_scope?.ops.length).toBe(1);
    expect(mixed.out_of_scope?.proposal_id).toMatch(/^prop_/);
    const snap = await store.getSnapshot(id, HUMAN);
    expect(snap.nodes.find((node) => node.id === 'b')!.summary).toBe('');
    expect(snap.proposals.filter((proposal) => proposal.status === 'pending').length).toBe(1);
    expect(await read(`workflows/${id}/nodes/b.md`)).not.toContain('out');
    // Proposals can be approved exactly, or granted persistently.
    const proposal = snap.proposals.find((item) => item.status === 'pending')!;
    const decided = await store.decideProposal(id, proposal.id, 'once', HUMAN);
    expect(decided.ok).toBe(true);
    expect(decided.applied).toBe(true);
    expect((await store.getSnapshot(id, HUMAN)).nodes.find((node) => node.id === 'b')!.summary).toBe('out');
  });

  it('preview_then_accept writes nothing until the human accepts', async () => {
    const id = await boardWithNode();
    const ticket = (
      await store.issueTicket({
        board_id: id,
        target_session: 'session-worker',
        targets: [{ kind: 'node', node_id: 'a' }],
        allowed_capabilities: ['content.write'],
        review_mode: 'preview_then_accept',
      })
    ).ticket!;
    const before = await read(`workflows/${id}/nodes/a.md`);
    const result = await store.patch(
      id,
      [{ op: 'update_node', node_id: 'a', patch: { summary: '需要预览' } }],
      { actor: SESSION('session-worker'), ticket_id: ticket.ticket_id },
    );
    expect(result.ok).toBe(true);
    expect(result.applied).toBe(false);
    expect(result.preview_id).toMatch(/^pv_/);
    expect(await read(`workflows/${id}/nodes/a.md`)).toBe(before);
    const snap = await store.getSnapshot(id, HUMAN);
    expect(snap.previews.length).toBe(1);
    expect(snap.previews[0]!.files.length).toBeGreaterThan(0);
    expect(snap.previews[0]!.visual?.nodes?.find((node) => node.id === 'a')?.summary).toBe('需要预览');
    // The workspace briefing must expose pending previews to the AI (parity
    // with `canvas_read(view="briefing").pending_previews`).
    await store.refreshWorkspaceBriefing();
    expect(await read('.dsh-canvas/BRIEFING.md')).toContain('待接受预览：1 条');
    // A second preview from the same ticket must fail (ticket used).
    const again = await store.patch(
      id,
      [{ op: 'update_node', node_id: 'a', patch: { summary: '再次' } }],
      { actor: SESSION('session-worker'), ticket_id: ticket.ticket_id },
    );
    expect(again.ok).toBe(false);
    expect(again.error?.code).toBe('TICKET_USED');
    const accepted = await store.decidePreview(id, result.preview_id!, 'accept', HUMAN);
    expect(accepted.ok).toBe(true);
    expect(await read(`workflows/${id}/nodes/a.md`)).toContain('需要预览');
    const after = await store.getSnapshot(id, HUMAN);
    expect(after.previews.length).toBe(0);
    await store.refreshWorkspaceBriefing();
    expect(await read('.dsh-canvas/BRIEFING.md')).toContain('待接受预览：0 条');
    // Rejected preview leaves files unchanged.
    const ticket2 = (
      await store.issueTicket({
        board_id: id,
        target_session: 'session-worker',
        targets: [{ kind: 'node', node_id: 'a' }],
        allowed_capabilities: ['content.write'],
        review_mode: 'preview_then_accept',
      })
    ).ticket!;
    const r2 = await store.patch(id, [{ op: 'update_node', node_id: 'a', patch: { summary: '不写' } }], { actor: SESSION('session-worker'), ticket_id: ticket2.ticket_id });
    const rawBeforeReject = await read(`workflows/${id}/nodes/a.md`);
    const rejected = await store.decidePreview(id, r2.preview_id!, 'reject', HUMAN);
    expect(rejected.ok).toBe(true);
    expect(await read(`workflows/${id}/nodes/a.md`)).toBe(rawBeforeReject);
  });

  it('locks node_lines tickets to the exact selection and invalidates stale hashes', async () => {
    const id = await createBoard('行范围');
    await store.patch(
      id,
      [{ op: 'add_node', node: { id: 'a', title: 'A', body: '# A\n\nalpha\nbeta\ngamma\n' } }],
      { actor: HUMAN },
    );
    const detail = await store.getNodeDetail(id, 'a');
    const lines = detail.raw!.split('\n');
    const alpha = lines.indexOf('alpha') + 1;
    const beta = lines.indexOf('beta') + 1;
    const refs = await store.buildReferences(id, [{ kind: 'node_lines', node_id: 'a', lines: [alpha, beta] }]);
    expect(refs.ok).toBe(true);
    expect(refs.contexts![0]!.token).toBe(`@node:a#L${alpha}-L${beta}`);
    expect(refs.contexts![0]!.sha256).toBeTruthy();
    expect(refs.targets![0]).toMatchObject({ kind: 'node_lines', node_id: 'a', lines: [alpha, beta] });
    const ticket = (
      await store.issueTicket({
        board_id: id,
        target_session: 'session-worker',
        targets: refs.targets!,
        allowed_capabilities: ['content.write'],
      })
    ).ticket!;
    // Out-of-range ops go to proposal, in-range ops apply.
    const inside = await store.patch(
      id,
      [{ op: 'replace_node_lines', node_id: 'a', start_line: alpha, end_line: beta, content: 'ALPHA\nBETA' }],
      { actor: SESSION('session-worker'), ticket_id: ticket.ticket_id },
    );
    expect(inside.ok).toBe(true);
    expect(inside.applied).toBe(true);
    expect(await read(`workflows/${id}/nodes/a.md`)).toContain('ALPHA\nBETA\ngamma');
    // A second ticket selecting lines, then a human edits those lines, then the ticket becomes stale.
    const ticket2 = (
      await store.issueTicket({
        board_id: id,
        target_session: 'session-worker',
        targets: [{ kind: 'node_lines', node_id: 'a', lines: [alpha, beta] }],
        allowed_capabilities: ['content.write'],
      })
    ).ticket!;
    const detail2 = await store.getNodeDetail(id, 'a');
    const lines2 = detail2.raw!.split('\n');
    const gamma = lines2.indexOf('gamma') + 1;
    await store.patch(id, [{ op: 'replace_node_lines', node_id: 'a', start_line: gamma, end_line: gamma, content: 'GAMMA' }], { actor: HUMAN });
    // Node was reloaded; the line numbers of alpha/beta didn't move, but make sure hash is still valid,
    // then modify the selected region via a human edit below to force staleness.
    const staleResult = await store.patch(
      id,
      [{ op: 'replace_node_lines', node_id: 'a', start_line: alpha, end_line: beta, content: 'HACK' }],
      { actor: SESSION('session-worker'), ticket_id: ticket2.ticket_id },
    );
    // The line range is still valid because gamma is after beta.
    expect(staleResult.ok).toBe(true);
    // Now issue another ticket and change the lines before it applies.
    const ticket3 = (
      await store.issueTicket({
        board_id: id,
        target_session: 'session-worker',
        targets: [{ kind: 'node_lines', node_id: 'a', lines: [alpha, beta] }],
        allowed_capabilities: ['content.write'],
      })
    ).ticket!;
    await store.patch(id, [{ op: 'replace_node_lines', node_id: 'a', start_line: alpha, end_line: beta, content: 'HUMAN' }], { actor: HUMAN });
    const stale = await store.patch(
      id,
      [{ op: 'replace_node_lines', node_id: 'a', start_line: alpha, end_line: beta, content: 'LATE' }],
      { actor: SESSION('session-worker'), ticket_id: ticket3.ticket_id },
    );
    expect(stale.ok).toBe(false);
    expect(stale.error?.code).toBe('TICKET_STALE');
  });

  it('builds region, group, edge and image references', async () => {
    const id = await createBoard('引用');
    await fsp.mkdir(path.join(root, 'figs'), { recursive: true });
    await fsp.writeFile(path.join(root, 'figs/a.png'), 'x');
    await store.patch(
      id,
      [
        { op: 'add_node', node: { id: 'a', title: 'A', body: '# A\n\n![图](../figs/a.png)\n' } },
        { op: 'add_node', node: { id: 'b', title: 'B' } },
        { op: 'add_edge', edge: { from: 'a', to: 'b', label: '下一步', condition: "status == 'done'", edge_type: 'conditional' } },
        { op: 'add_group', group: { id: 'g1', label: '组', x: 0, y: 0 } },
        { op: 'set_layout', nodes: [{ id: 'a', x: 10, y: 10, group_id: 'g1' }, { id: 'b', x: 300, y: 10 }] },
      ],
      { actor: HUMAN },
    );
    const region = await store.buildReferences(id, [{ kind: 'region', node_ids: ['a', 'b'] }]);
    expect(region.ok).toBe(true);
    expect(region.contexts![0]!.token).toBe('@region[a,b]');
    const group = await store.buildReferences(id, [{ kind: 'group', group_id: 'g1' }]);
    expect(group.ok).toBe(true);
    expect(group.contexts![0]!.token).toBe('@group:g1');
    expect(group.contexts![0]!.text).toContain('a（A');
    const edge = await store.buildReferences(id, [{ kind: 'edge', edge_id: 'e_a_b' }]);
    expect(edge.ok).toBe(true);
    expect(edge.contexts![0]!.text).toContain("条件：status == 'done'");
    const detail = await store.getNodeDetail(id, 'a');
    const image = detail.node.outputs.find((item) => item.path.includes('figs/a.png'))!;
    expect(image).toBeTruthy();
    const imgRef = await store.buildReferences(id, [{ kind: 'node_image', node_id: 'a', output_id: image.id }]);
    expect(imgRef.ok).toBe(true);
    expect(imgRef.contexts![0]!.token).toBe(`@node:a#img:${image.id}`);
    expect(imgRef.targets![0]).toEqual({ kind: 'node_image', node_id: 'a', output_id: image.id });
    // assign composes a ticket and message
    const assign = await store.assign({
      board_id: id,
      target_session: 'session-worker',
      references: [{ kind: 'node', node_id: 'a' }],
      instruction: '把摘要改得更简洁',
      review_mode: 'preview_then_accept',
      deliver: 'draft',
    });
    expect(assign.ok).toBe(true);
    expect(assign.message).toContain('ticket_id');
    expect(assign.message).toContain('@node:a');
    expect(assign.message).toContain('先预览再写入');
    expect(assign.token_text).toBe('@node:a');
  });

  it('checks review.write permission for review notes', async () => {
    const id = await boardWithNode();
    const denied = await store.appendNote(id, { board_id: id, node_id: 'a', kind: 'review', text: '不合格', verdict: 'fail' }, SESSION('s1'));
    expect(denied.ok).toBe(false);
    expect(denied.error?.code).toBe('FORBIDDEN');
    const comment = await store.appendNote(id, { board_id: id, node_id: 'a', kind: 'comment', text: '只是评论' }, SESSION('s1'));
    expect(comment.ok).toBe(true);
    await store.setAcl(
      id,
      {
        schema_version: 1,
        mode: 'role_based',
        sessions: { qc: { roles: ['qc_reviewer'] } },
        auto_grants: [],
      },
      HUMAN,
    );
    const review = await store.appendNote(id, { board_id: id, node_id: 'a', kind: 'review', text: '合格', verdict: 'pass' }, SESSION('qc'));
    expect(review.ok).toBe(true);
    const detail = await store.getNodeDetail(id, 'a');
    expect(detail.notes.length).toBe(2);
    expect(detail.node.review?.verdict).toBe('pass');
    expect(await read(`workflows/${id}/nodes/a.notes.jsonl`)).toContain('"verdict":"pass"');
  });

  it('applies automation rules and gate waiting_review notifications', async () => {
    const id = await createBoard('自动化');
    await store.patch(
      id,
      [
        { op: 'add_node', node: { id: 'a', title: 'A' } },
        { op: 'add_node', node: { id: 'gate', title: '验收', kind: 'gate', status: 'pending' } },
        { op: 'add_edge', edge: { from: 'a', to: 'gate' } },
        { op: 'set_automation', automation: { auto_advance: true, rules: [{ on: "status == 'failed'", notify: ['session-debug'] }] } },
      ],
      { actor: HUMAN },
    );
    await store.patch(id, [{ op: 'update_node', node_id: 'a', patch: { status: 'done' } }], { actor: HUMAN });
    const snap = await store.getSnapshot(id, HUMAN);
    expect(snap.nodes.find((node) => node.id === 'gate')!.status).toBe('waiting_review');
    await store.patch(id, [{ op: 'update_node', node_id: 'a', patch: { status: 'failed' } }], { actor: HUMAN });
    const fired = notifications.filter((item) => item.sessionId === 'session-debug' && item.text.includes('failed'));
    expect(fired.length).toBe(1);
    // Does not re-fire for the same condition.
    await store.patch(id, [{ op: 'update_node', node_id: 'a', patch: { summary: 'tick' } }], { actor: HUMAN });
    expect(notifications.filter((item) => item.sessionId === 'session-debug' && item.text.includes('failed')).length).toBe(1);
    // Pausing blocks auto-advance.
    await store.patch(id, [{ op: 'set_paused', paused: true }, { op: 'add_node', node: { id: 'fresh', title: 'Fresh' } }], { actor: HUMAN });
    const paused = await store.getSnapshot(id, HUMAN);
    expect(paused.paused).toBe(true);
    expect(paused.nodes.find((node) => node.id === 'fresh')!.status).toBe('pending');
  });

  it('records a frozen external modification alert and rolls it back', async () => {
    const id = await boardWithNode();
    await store.patch(id, [{ op: 'set_frozen', target_kind: 'node', target_id: 'a', frozen: true }], { actor: HUMAN });
    const rel = `workflows/${id}/nodes/a.md`;
    const original = await read(rel);
    const edited = original.replace(/title: "?A"?/, 'title: 被外部改了');
    expect(edited).not.toBe(original);
    await fsp.writeFile(path.join(root, rel), edited, 'utf8');
    const refreshed = await store.refreshFromDisk({ paths: [rel] });
    expect(refreshed.changed).toBe(true);
    expect(refreshed.alerts.some((alert) => alert.kind === 'FROZEN_EXTERNAL_MODIFY')).toBe(true);
    const snap = await store.getSnapshot(id, HUMAN);
    expect(snap.alerts.length).toBe(1);
    expect(snap.alerts[0]!.can_rollback).toBe(true);
    const rollback = await store.resolveAlert(id, snap.alerts[0]!.id, 'rollback', HUMAN);
    expect(rollback.ok).toBe(true);
    expect(await read(rel)).toBe(original);
    expect((await store.getSnapshot(id, HUMAN)).alerts.length).toBe(0);
    const detail = await store.getNodeDetail(id, 'a');
    expect(detail.parsed?.title).toBe('A');
  });

  it('strict mode exposes frozen sources only for strict boards', async () => {
    const id = await boardWithNode();
    await store.patch(id, [{ op: 'set_frozen', target_kind: 'node', target_id: 'a', frozen: true }], { actor: HUMAN });
    expect(await store.frozenSources()).toEqual([]);
    await store.setAcl(id, { schema_version: 1, mode: 'strict', sessions: {}, auto_grants: [] }, HUMAN);
    expect(await store.frozenSources()).toEqual([`workflows/${id}/nodes/a.md`]);
  });

  it('derives a group-scoped grant from an approved proposal', async () => {
    const id = await createBoard('授权');
    await store.patch(
      id,
      [
        { op: 'add_node', node: { id: 'a', title: 'A' } },
        { op: 'add_node', node: { id: 'b', title: 'B' } },
        { op: 'add_group', group: { id: 'g1', label: '组' } },
        { op: 'set_layout', nodes: [{ id: 'a', group_id: 'g1' }, { id: 'b', group_id: 'g1' }] },
      ],
      { actor: HUMAN },
    );
    const proposal = await store.propose(
      id,
      {
        board_id: id,
        reason: '需要调整组内摘要',
        ops: [
          { op: 'update_node', node_id: 'a', patch: { summary: 'a' } },
          { op: 'update_node', node_id: 'b', patch: { summary: 'b' } },
        ],
      },
      SESSION('session-new'),
    );
    expect(proposal.ok).toBe(true);
    const decided = await store.decideProposal(id, proposal.proposal_id!, 'grant', HUMAN);
    expect(decided.ok).toBe(true);
    expect(decided.granted).toBe(true);
    const aclText = await read(`workflows/${id}/acl.yaml`);
    expect(aclText).toContain('session-new');
    expect(aclText).toContain('group:g1');
    const followUp = await store.patch(id, [{ op: 'update_node', node_id: 'a', patch: { summary: '后续修改' } }], { actor: SESSION('session-new') });
    expect(followUp.ok).toBe(true);
  });

  it('restores boards, nodes, notes, proposals and tickets from disk after reopen', async () => {
    const id = await createBoard('持久化');
    await store.patch(id, [{ op: 'add_node', node: { id: 'a', title: 'A', body: '# A\n' } }], { actor: HUMAN });
    await store.patch(id, [{ op: 'update_node', node_id: 'a', patch: { summary: '摘要-v1' } }], { actor: HUMAN });
    const note = await store.appendNote(id, { board_id: id, node_id: 'a', kind: 'comment', text: '持久化批注' }, HUMAN);
    expect(note.ok).toBe(true);
    const proposal = await store.propose(
      id,
      { board_id: id, reason: '持久化提议', ops: [{ op: 'update_node', node_id: 'a', patch: { summary: '提议摘要' } }] },
      SESSION('session-keep'),
    );
    expect(proposal.ok).toBe(true);
    const ticket = await store.issueTicket({
      board_id: id,
      target_session: 'session-keep',
      targets: [{ kind: 'node', node_id: 'a' }],
      allowed_capabilities: ['content.write'],
      review_mode: 'direct',
      ttl_seconds: 3600,
    });
    expect(ticket.ok).toBe(true);
    const ticketId = ticket.ticket!.ticket_id;

    // Simulate a process restart: dispose the store and construct a fresh one
    // against the same workspace root.
    await store.close();
    store = await makeStore();
    const boards = await store.listBoards();
    expect(boards.boards.map((board) => board.id)).toContain(id);
    const snapshot = await store.getSnapshot(id, HUMAN);
    expect(snapshot.nodes.find((node) => node.id === 'a')?.summary).toBe('摘要-v1');
    expect(snapshot.nodes.find((node) => node.id === 'a')?.notes_count).toBe(1);
    expect((snapshot.proposals ?? []).map((item) => item.id)).toContain(proposal.proposal_id);
    const detail = await store.getNodeDetail(id, 'a');
    expect(detail.notes.map((item) => item.text)).toContain('持久化批注');

    // The ticket issued before the restart is still valid after reopening.
    const viaTicket = await store.patch(
      id,
      [{ op: 'update_node', node_id: 'a', patch: { summary: '票据修改' } }],
      { actor: SESSION('session-keep'), ticket_id: ticketId },
    );
    expect(viaTicket.ok, viaTicket.error?.message).toBe(true);
    expect((await store.getSnapshot(id, HUMAN)).nodes.find((node) => node.id === 'a')?.summary).toBe('票据修改');
  });

  it('scans workspace markdown files with titles and skips hidden/internal directories', async () => {
    await fsp.writeFile(path.join(root, 'root.md'), '# 根文档\n\n正文');
    await fsp.mkdir(path.join(root, 'docs'), { recursive: true });
    await fsp.writeFile(path.join(root, 'docs', 'guide.md'), '# 指南\n');
    await fsp.writeFile(path.join(root, 'docs', 'plain.md'), '没有标题的正文\n');
    await fsp.writeFile(path.join(root, 'docs', 'UPPER.MD'), '# 大写扩展名\n');
    await fsp.writeFile(path.join(root, 'docs', 'notes.txt'), 'not markdown');
    await fsp.mkdir(path.join(root, 'node_modules', 'pkg'), { recursive: true });
    await fsp.writeFile(path.join(root, 'node_modules', 'pkg', 'ignored.md'), '# ignored');
    await fsp.writeFile(path.join(root, '.hidden.md'), '# hidden');

    const listing = await store.scanMarkdownFiles();
    const byPath = Object.fromEntries(listing.files.map((file) => [file.path, file]));
    expect(Object.keys(byPath).sort()).toEqual(['docs/UPPER.MD', 'docs/guide.md', 'docs/plain.md', 'root.md']);
    expect(byPath['root.md']!.title).toBe('根文档');
    expect(byPath['docs/UPPER.MD']!.title).toBe('大写扩展名');
    expect(byPath['docs/plain.md']!.title).toBeUndefined();
    expect(byPath['root.md']!.size).toBeGreaterThan(0);
    expect(typeof byPath['root.md']!.mtime).toBe('number');
  });

  it('exports JSON Canvas and reports session capabilities', async () => {
    const id = await createBoard('导出测试');
    const patched = await store.patch(
      id,
      [
        { op: 'add_node', node: { id: 'a', title: '节点 A', body: '# 节点 A\n' } },
        { op: 'add_node', node: { id: 'b', title: '节点 B', body: '# 节点 B\n' } },
        { op: 'add_edge', edge: { id: 'e1', from: 'a', to: 'b' } },
      ],
      { actor: HUMAN },
    );
    expect(patched.ok).toBe(true);
    const exported = await store.exportJsonCanvas(id);
    expect(exported.ok, exported.error?.message).toBe(true);
    const doc = JSON.parse(exported.content!) as { nodes: { id: string; type: string }[]; edges: { id: string }[] };
    expect(doc.nodes.map((node) => node.id)).toEqual(expect.arrayContaining(['a', 'b']));
    expect(doc.edges.map((edge) => edge.id)).toContain('e1');

    const permissions = await store.getPermissions(id, 'session-reader');
    expect(permissions.roles).toEqual([]);
    expect(permissions.capabilities).toEqual(expect.arrayContaining(['read', 'propose']));
    expect(await store.listAlerts(id)).toEqual([]);
  });
});
