import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  BRIEFING_REL,
  WorkspaceStore,
  createNodeMarkdown,
  extractGraphBlock,
  parseNodeMarkdown,
  patchFrontMatter,
  type WorkspaceStoreOptions,
} from '../../packages/core/src/index';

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

async function createBoard(title = '发布流程', id?: string): Promise<string> {
  const result = await store.createBoard({ title, ...(id ? { id } : {}) }, HUMAN);
  expect(result.ok, result.error?.message).toBe(true);
  return result.board!.id;
}

async function read(rel: string): Promise<string> {
  return fsp.readFile(path.join(root, rel), 'utf8');
}

beforeEach(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), 'weaveflow-stage2-'));
  store = await makeStore({ now: () => new Date('2026-01-02T03:04:05.000Z') });
});

afterEach(async () => {
  await store.flushWorkspaceBriefing();
  await store.close();
  await fsp.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
});

describe('Stage 2 handoff fields: codec', () => {
  it('parses blocker_reason/next_action from front matter (trim, coerce, empty/invalid -> null)', () => {
    const raw = [
      '---',
      'id: n1',
      'title: 节点',
      'status: blocked',
      'blocker_reason: "  等待上游接口  "',
      'next_action: 12345',
      '---',
      '# 节点',
      '',
      '正文保留。',
      '',
    ].join('\n');
    const parsed = parseNodeMarkdown(raw);
    expect(parsed.blocker_reason).toBe('等待上游接口');
    expect(parsed.next_action).toBe('12345');

    const empty = parseNodeMarkdown('---\nid: n2\ntitle: N2\nblocker_reason: "   "\nnext_action: null\n---\nbody\n');
    expect(empty.blocker_reason).toBeNull();
    expect(empty.next_action).toBeNull();

    const invalid = parseNodeMarkdown(
      '---\nid: n3\ntitle: N3\nblocker_reason:\n  - a\n  - b\nnext_action:\n  nested: true\n---\nbody\n',
    );
    expect(invalid.blocker_reason).toBeNull();
    expect(invalid.next_action).toBeNull();

    const missing = parseNodeMarkdown('# 只有正文\n');
    expect(missing.blocker_reason).toBeNull();
    expect(missing.next_action).toBeNull();
  });

  it('createNodeMarkdown writes only non-empty handoff fields', () => {
    const raw = createNodeMarkdown({
      id: 'n1',
      title: '节点',
      blocker_reason: '  等待接口  ',
      next_action: '联系后端',
      body: '# 节点\n\n正文。\n',
    });
    expect(raw).toContain('blocker_reason');
    expect(raw).toContain('next_action');
    expect(raw).toContain('# 节点');
    expect(raw).toContain('正文。');
    const parsed = parseNodeMarkdown(raw);
    expect(parsed.blocker_reason).toBe('等待接口');
    expect(parsed.next_action).toBe('联系后端');

    const bare = createNodeMarkdown({ id: 'n2', title: 'Bare', blocker_reason: '   ', next_action: '' });
    expect(bare).not.toContain('blocker_reason');
    expect(bare).not.toContain('next_action');
  });

  it('patchFrontMatter updates, clears via null/empty and preserves unrelated bytes', () => {
    const base = createNodeMarkdown({
      id: 'n3',
      title: '节点三',
      tags: ['a', 'b'],
      body: '# 节点三\n\n正文必须保留。\n',
    });
    const withFields = patchFrontMatter(base, { blocker_reason: '缺依赖', next_action: '补依赖' });
    expect(withFields).toContain('正文必须保留。');
    expect(withFields).toContain('tags:');
    const parsed1 = parseNodeMarkdown(withFields);
    expect(parsed1.blocker_reason).toBe('缺依赖');
    expect(parsed1.next_action).toBe('补依赖');
    expect(parsed1.tags).toEqual(['a', 'b']);

    const cleared = patchFrontMatter(withFields, { blocker_reason: null, next_action: '' });
    expect(cleared).toContain('blocker_reason: null');
    expect(cleared).toContain('正文必须保留。');
    const parsed2 = parseNodeMarkdown(cleared);
    expect(parsed2.blocker_reason).toBeNull();
    expect(parsed2.next_action).toBeNull();

    const commented = [
      '---',
      'id: n4',
      'title: N4',
      '# 保留这条注释',
      'custom: keep-me',
      '---',
      '# N4',
      '',
      '原始正文。',
      '',
    ].join('\n');
    const patched = patchFrontMatter(commented, { next_action: '下一步' });
    expect(patched).toContain('# 保留这条注释');
    expect(patched).toContain('custom: keep-me');
    expect(patched).toContain('原始正文。');
    expect(parseNodeMarkdown(patched).next_action).toBe('下一步');
  });
});

describe('Stage 2 handoff fields: store', () => {
  it('persists handoff fields through add_node/update_node and clears them', async () => {
    const id = await createBoard('交接字段');
    const added = await store.patch(
      id,
      [
        {
          op: 'add_node',
          node: {
            id: 'a',
            title: 'A',
            status: 'blocked',
            summary: '旧摘要',
            blocker_reason: '  等待接口  ',
            next_action: ' 联系后端 ',
            body: '# A\n\n正文保留。\n',
          },
        },
      ],
      { actor: HUMAN },
    );
    expect(added.ok, added.error?.message).toBe(true);
    const rel = `workflows/${id}/nodes/a.md`;
    const initial = await read(rel);
    expect(initial).toContain('等待接口');
    expect(initial).toContain('联系后端');
    expect(initial).toContain('正文保留。');

    let snap = await store.getSnapshot(id, HUMAN);
    let node = snap.nodes.find((item) => item.id === 'a')!;
    expect(node.blocker_reason).toBe('等待接口');
    expect(node.next_action).toBe('联系后端');
    expect(node.summary).toBe('旧摘要');
    const detail1 = await store.getNodeDetail(id, 'a');
    expect(detail1.parsed?.blocker_reason).toBe('等待接口');
    expect(detail1.parsed?.next_action).toBe('联系后端');

    // Clearing via empty string -> YAML null; next_action is untouched when absent from patch.
    const clearedOne = await store.patch(
      id,
      [{ op: 'update_node', node_id: 'a', patch: { blocker_reason: '   ' } }],
      { actor: HUMAN },
    );
    expect(clearedOne.ok, clearedOne.error?.message).toBe(true);
    snap = await store.getSnapshot(id, HUMAN);
    node = snap.nodes.find((item) => item.id === 'a')!;
    expect(node.blocker_reason).toBeNull();
    expect(node.next_action).toBe('联系后端');
    let text = await read(rel);
    expect(text).toContain('blocker_reason: null');
    expect(text).toContain('next_action');
    expect(text).toContain('联系后端');
    expect(text).toContain('# A');
    expect(text).toContain('正文保留。');

    // Clearing via null + setting a new blocker_reason in the same patch.
    const clearedTwo = await store.patch(
      id,
      [{ op: 'update_node', node_id: 'a', patch: { blocker_reason: '新阻塞原因', next_action: null } }],
      { actor: HUMAN },
    );
    expect(clearedTwo.ok, clearedTwo.error?.message).toBe(true);
    snap = await store.getSnapshot(id, HUMAN);
    node = snap.nodes.find((item) => item.id === 'a')!;
    expect(node.blocker_reason).toBe('新阻塞原因');
    expect(node.next_action).toBeNull();
    text = await read(rel);
    expect(text).toContain('新阻塞原因');
    expect(text).toContain('next_action: null');
    expect(text).toContain('正文保留。');
    const detail2 = await store.getNodeDetail(id, 'a');
    expect(detail2.parsed?.blocker_reason).toBe('新阻塞原因');
    expect(detail2.parsed?.next_action).toBeNull();
    expect(detail2.node.blocker_reason).toBe('新阻塞原因');
    expect(detail2.node.next_action).toBeNull();

    // A patch that does not mention the handoff fields leaves them intact.
    await store.patch(
      id,
      [{ op: 'update_node', node_id: 'a', patch: { summary: '新摘要' } }],
      { actor: HUMAN },
    );
    snap = await store.getSnapshot(id, HUMAN);
    node = snap.nodes.find((item) => item.id === 'a')!;
    expect(node.blocker_reason).toBe('新阻塞原因');
    expect(node.next_action).toBeNull();
    expect(node.summary).toBe('新摘要');
  });

  it('exposes blocker_reason/next_action as null on newly added plain nodes', async () => {
    const id = await createBoard('空字段');
    await store.patch(id, [{ op: 'add_node', node: { id: 'plain', title: 'Plain' } }], { actor: HUMAN });
    const snap = await store.getSnapshot(id, HUMAN);
    const node = snap.nodes.find((item) => item.id === 'plain')!;
    expect(node.blocker_reason).toBeNull();
    expect(node.next_action).toBeNull();
    const raw = await read(`workflows/${id}/nodes/plain.md`);
    expect(raw).not.toContain('blocker_reason');
    expect(raw).not.toContain('next_action');
  });
});

describe('Stage 2 automation rule enabled flag', () => {
  it('skips disabled rules, fires true/undefined rules, and preserves the flag on disk', async () => {
    const id = await createBoard('自动化规则');
    const result = await store.patch(
      id,
      [
        {
          op: 'set_automation',
          automation: {
            auto_advance: true,
            rules: [
              { on: "status == 'failed'", notify: ['sess-disabled'], enabled: false },
              { on: "status == 'failed'", notify: ['sess-enabled'], enabled: true },
              { on: "status == 'failed'", notify: ['sess-default'] },
            ],
          },
        },
      ],
      { actor: HUMAN },
    );
    expect(result.ok, result.error?.message).toBe(true);
    let snap = await store.getSnapshot(id, HUMAN);
    const rules = snap.graph.automation?.rules ?? [];
    expect(rules).toHaveLength(3);
    expect(rules.find((rule) => rule.notify[0] === 'sess-disabled')!.enabled).toBe(false);
    expect(rules.find((rule) => rule.notify[0] === 'sess-enabled')!.enabled).toBe(true);
    expect(rules.find((rule) => rule.notify[0] === 'sess-default')!.enabled).toBeUndefined();

    const reparsed = extractGraphBlock(await read(`workflows/${id}/BOARD.md`));
    expect(reparsed.graph?.automation?.rules?.find((rule) => rule.notify[0] === 'sess-disabled')?.enabled).toBe(false);
    expect(reparsed.graph?.automation?.rules?.find((rule) => rule.notify[0] === 'sess-enabled')?.enabled).toBe(true);
    expect(reparsed.graph?.automation?.rules?.find((rule) => rule.notify[0] === 'sess-default')?.enabled).toBeUndefined();

    const failed = await store.patch(
      id,
      [{ op: 'add_node', node: { id: 'a', title: 'A', status: 'failed' } }],
      { actor: HUMAN },
    );
    expect(failed.ok, failed.error?.message).toBe(true);
    expect(notifications.some((item) => item.sessionId === 'sess-disabled')).toBe(false);
    expect(notifications.filter((item) => item.sessionId === 'sess-enabled')).toHaveLength(1);
    expect(notifications.filter((item) => item.sessionId === 'sess-default')).toHaveLength(1);
    expect(failed.effects?.rules?.some((rule) => rule.session === 'sess-disabled')).toBe(false);

    // A fresh store reading the same workspace still sees the flag.
    const second = await makeStore();
    try {
      const secondSnap = await second.getSnapshot(id, HUMAN);
      const secondRules = secondSnap.graph.automation?.rules ?? [];
      expect(secondRules.find((rule) => rule.notify[0] === 'sess-disabled')!.enabled).toBe(false);
      expect(secondRules.find((rule) => rule.notify[0] === 'sess-enabled')!.enabled).toBe(true);
    } finally {
      second.dispose();
    }
  });

  it('drops automationState keys of disabled rules and sanitizes set_automation rules', async () => {
    const id = await createBoard('自动化状态');
    await store.patch(
      id,
      [
        {
          op: 'set_automation',
          automation: { rules: [{ on: "status == 'failed'", notify: ['sess-a'] }] },
        },
      ],
      { actor: HUMAN },
    );
    await store.patch(id, [{ op: 'add_node', node: { id: 'a', title: 'A', status: 'failed' } }], { actor: HUMAN });
    expect(notifications.filter((item) => item.sessionId === 'sess-a')).toHaveLength(1);
    const autoRel = `workflows/${id}/.automation.json`;
    const before = JSON.parse(await read(autoRel));
    expect(Object.keys(before.notified).length).toBe(1);

    // Disable the rule and add another failed node: the old key disappears,
    // the disabled rule is not notified, and the flag survives sanitization.
    await store.patch(
      id,
      [
        {
          op: 'set_automation',
          automation: {
            rules: [{ on: "status == 'failed'", notify: ['sess-a', '', 7 as any], enabled: false }],
          },
        },
      ],
      { actor: HUMAN },
    );
    const snap = await store.getSnapshot(id, HUMAN);
    const rule = snap.graph.automation?.rules?.[0];
    expect(rule).toMatchObject({ on: "status == 'failed'", notify: ['sess-a'], enabled: false });
    const afterDisable = JSON.parse(await read(autoRel));
    expect(Object.keys(afterDisable.notified)).toEqual([]);

    await store.patch(id, [{ op: 'add_node', node: { id: 'b', title: 'B', status: 'failed' } }], { actor: HUMAN });
    expect(notifications.filter((item) => item.sessionId === 'sess-a')).toHaveLength(1);
    const after = JSON.parse(await read(autoRel));
    expect(Object.keys(after.notified)).toEqual([]);
  });
});

describe('Stage 2 getAclState', () => {
  it('returns normalized default acl/roles, reflects setAcl, and rejects unknown boards', async () => {
    const id = await createBoard('权限');
    const initial = await store.getAclState(id);
    expect(initial.board_id).toBe(id);
    expect(initial.acl).toEqual({
      schema_version: 1,
      mode: 'role_based',
      sessions: {},
      auto_grants: [],
    });
    expect(initial.roles.schema_version).toBe(1);
    expect(initial.roles.roles.worker).toBeTruthy();
    expect(initial.roles.roles.pipeline_controller).toBeTruthy();

    // Mutating the returned clone must not leak into the store.
    initial.acl.mode = 'strict';
    initial.acl.sessions.hacked = { roles: ['worker'] };
    initial.roles.roles.worker.title = 'hacked';
    const again = await store.getAclState(id);
    expect(again.acl.mode).toBe('role_based');
    expect(again.acl.sessions).toEqual({});
    expect(again.roles.roles.worker.title).not.toBe('hacked');

    const set = await store.setAcl(
      id,
      {
        schema_version: 1,
        mode: 'open',
        sessions: { s1: { roles: ['worker'] } },
        auto_grants: [
          { session_id: 's2', capabilities: ['read', 'propose'], scope: '*' },
        ],
      },
      HUMAN,
    );
    expect(set.ok).toBe(true);
    const after = await store.getAclState(id);
    expect(after.board_id).toBe(id);
    expect(after.acl.mode).toBe('open');
    expect(after.acl.sessions.s1.roles).toEqual(['worker']);
    expect(after.acl.auto_grants).toHaveLength(1);
    expect(after.acl.auto_grants[0]).toMatchObject({ session_id: 's2', capabilities: ['read', 'propose'], scope: '*' });

    // Later ACL updates are visible immediately.
    await store.setAcl(id, { schema_version: 1, mode: 'strict', sessions: {}, auto_grants: [] }, HUMAN);
    expect((await store.getAclState(id)).acl.mode).toBe('strict');

    // Missing acl.yaml falls back to the normalized default.
    await fsp.unlink(path.join(root, `workflows/${id}/acl.yaml`));
    const fallback = await store.getAclState(id);
    expect(fallback.acl).toEqual({
      schema_version: 1,
      mode: 'role_based',
      sessions: {},
      auto_grants: [],
    });

    await expect(store.getAclState('ghost-board')).rejects.toMatchObject({ code: 'BOARD_NOT_FOUND' });
    await expect(store.getAclState('ghost-board')).rejects.toThrow(/ghost-board/);
  });
});

describe('Stage 2 workspace briefing (.dsh-canvas/BRIEFING.md)', () => {
  it('reports no boards when the workspace is empty', async () => {
    await store.refreshWorkspaceBriefing();
    const text = await read(BRIEFING_REL);
    expect(text).toContain('# 织流工作区简报');
    expect(text).toContain('2026-01-02T03:04:05.000Z');
    expect(text).toContain('当前工作区还没有画板。');
    expect(text.split('\n').length).toBeLessThanOrEqual(100);
  });

  it('writes after every board change with progress, approvals, blocked/failed and ready handoffs', async () => {
    const mainId = await createBoard('主流程', 'main');
    const otherId = await createBoard('其他流程', 'other');

    const added = await store.patch(
      mainId,
      [
        {
          op: 'add_node',
          node: {
            id: 'blocked1',
            title: '阻塞节点',
            status: 'blocked',
            summary: '旧摘要',
            blocker_reason: '等待上游接口',
            next_action: '联系后端',
            body: '# 阻塞节点\n\n内联正文不应出现。\n',
          },
        },
        {
          op: 'add_node',
          node: {
            id: 'failed1',
            title: '失败节点',
            status: 'failed',
            next_action: '重试构建',
            body: '# 失败节点\n\n失败正文也不应出现。\n',
          },
        },
        {
          op: 'add_node',
          node: {
            id: 'gate1',
            title: '验收门',
            kind: 'gate',
            gate_mode: 'human',
            status: 'waiting_review',
            summary: '审批摘要',
            blocker_reason: '审批人缺席',
            next_action: '等待人工确认',
            body: '# 验收门\n\n门正文。\n',
          },
        },
        {
          op: 'add_node',
          node: {
            id: 'gate2',
            title: '审批门2',
            kind: 'gate',
            gate_mode: 'role:qc',
            status: 'waiting_review',
            blocker_reason: '审批人缺席',
            body: '# 审批门2\n\n门2正文。\n',
          },
        },
        {
          op: 'add_node',
          node: {
            id: 'ready1',
            title: '就绪节点',
            status: 'ready',
            owner_session: 'sess_worker',
            next_action: '开始实现',
            summary: '即将开始',
            body: '# 就绪节点\n\n就绪正文。\n',
          },
        },
      ],
      { actor: HUMAN },
    );
    expect(added.ok, added.error?.message).toBe(true);

    // A done node on the other board so the "other boards" line has progress.
    const otherAdded = await store.patch(
      otherId,
      [{ op: 'add_node', node: { id: 'o1', title: '其他完成', status: 'done' } }],
      { actor: HUMAN },
    );
    expect(otherAdded.ok, otherAdded.error?.message).toBe(true);

    await store.flushWorkspaceBriefing();
    const briefing = await read(BRIEFING_REL);
    const lines = briefing.split('\n');
    expect(lines.length).toBeLessThanOrEqual(100);

    expect(briefing).toContain('# 织流工作区简报');
    expect(briefing).toContain('2026-01-02T03:04:05.000Z');
    expect(briefing).toContain('## 当前画板');
    expect(briefing).toContain('主流程');
    expect(briefing).toContain('（main）');
    expect(briefing).toContain('`workflows/main`');
    expect(briefing).toContain('自动推进中');
    expect(briefing).toContain('总进度：0/5；ready 1、running 0、waiting_review 2、blocked 1、failed 1、pending 0');
    expect(briefing).toContain('待审批提议：0 条');

    expect(briefing).toContain('## 待人工审批');
    const approvalSection = briefing.slice(briefing.indexOf('## 待人工审批'), briefing.indexOf('## 阻塞与失败节点'));
    expect(approvalSection).toContain('验收门');
    expect(approvalSection).toContain('gate1');
    expect(approvalSection).toContain('审批门：human');
    expect(approvalSection).toContain('`workflows/main/nodes/gate1.md`');
    expect(approvalSection).toContain('审批人缺席');
    expect(approvalSection).toContain('等待人工确认');
    expect(approvalSection).toContain('审批摘要');
    expect(approvalSection).toContain('审批门2');
    expect(approvalSection).toContain('gate2');
    expect(approvalSection).toContain('审批门：role:qc');
    expect(approvalSection).toContain('`workflows/main/nodes/gate2.md`');

    expect(briefing).toContain('## 阻塞与失败节点');
    const blockedSection = briefing.slice(briefing.indexOf('## 阻塞与失败节点'), briefing.indexOf('## 可执行下一步'));
    expect(blockedSection).toContain('[blocked] 阻塞节点');
    expect(blockedSection).toContain('blocked1');
    expect(blockedSection).toContain('`workflows/main/nodes/blocked1.md`');
    expect(blockedSection).toContain('等待上游接口');
    expect(blockedSection).not.toContain('旧摘要');
    expect(blockedSection).toContain('[failed] 失败节点');
    expect(blockedSection).toContain('failed1');
    expect(blockedSection).toContain('`workflows/main/nodes/failed1.md`');
    expect(blockedSection).toContain('重试构建');

    expect(briefing).toContain('## 可执行下一步');
    const readySection = briefing.slice(briefing.indexOf('## 可执行下一步'), briefing.indexOf('## 其他画板'));
    expect(readySection).toContain('就绪节点');
    expect(readySection).toContain('ready1');
    expect(readySection).toContain('`workflows/main/nodes/ready1.md`');
    expect(readySection).toContain('开始实现');
    expect(readySection).toContain('sess_worker');

    expect(briefing).toContain('## 其他画板');
    const otherSection = briefing.slice(briefing.indexOf('## 其他画板'));
    expect(otherSection).toContain('其他流程');
    expect(otherSection).toContain('other');
    expect(otherSection).toContain('`workflows/other`');
    expect(otherSection).toContain('1/1');
    expect(otherSection).not.toContain('主流程');

    // No node bodies, no YAML/front matter dumps.
    expect(briefing).not.toContain('内联正文不应出现');
    expect(briefing).not.toContain('失败正文也不应出现');
    expect(briefing).not.toContain('门正文');
    expect(briefing).not.toContain('就绪正文');
    expect(briefing).not.toContain('owner_session:');

    // Flushing the briefing must not modify board state files or create alerts.
    const tracked = [
      `workflows/${mainId}/BOARD.md`,
      `workflows/${mainId}/layout.json`,
      `workflows/${mainId}/acl.yaml`,
      `workflows/${mainId}/nodes/blocked1.md`,
      `workflows/${mainId}/nodes/gate1.md`,
      `workflows/${mainId}/nodes/ready1.md`,
      `workflows/${otherId}/BOARD.md`,
      `workflows/${otherId}/layout.json`,
    ];
    const before = new Map<string, string>();
    for (const rel of tracked) before.set(rel, await read(rel));
    await store.flushWorkspaceBriefing();
    for (const rel of tracked) expect(await read(rel)).toBe(before.get(rel));
    const refreshed = await store.refreshFromDisk({ paths: [BRIEFING_REL] });
    expect(refreshed.changed).toBe(false);
    expect(refreshed.alerts).toEqual([]);
    expect((await store.getSnapshot(mainId, HUMAN)).alerts).toEqual([]);
  });

  it('reflects later patches and proposal counts on the next flush', async () => {
    const id = await createBoard('主流程', 'main');
    await store.patch(
      id,
      [
        { op: 'add_node', node: { id: 'blocked1', title: '阻塞节点', status: 'blocked', blocker_reason: '等待上游接口', next_action: '联系后端' } },
        { op: 'add_node', node: { id: 'gate1', title: '验收门', kind: 'gate', gate_mode: 'human', status: 'waiting_review', next_action: '等待人工确认' } },
        { op: 'add_node', node: { id: 'ready1', title: '就绪节点', status: 'ready', next_action: '开始实现', owner_session: 'sess_worker' } },
      ],
      { actor: HUMAN },
    );
    await store.flushWorkspaceBriefing();
    const first = await read(BRIEFING_REL);
    expect(first).toContain('总进度：0/3；ready 1、running 0、waiting_review 1、blocked 1、failed 0、pending 0');
    expect(first).toContain('等待上游接口');
    expect(first).toContain('验收门');

    const updated = await store.patch(
      id,
      [
        { op: 'update_node', node_id: 'blocked1', patch: { blocker_reason: '新的阻塞原因', next_action: null } },
        { op: 'update_node', node_id: 'gate1', patch: { status: 'done' } },
        { op: 'update_node', node_id: 'ready1', patch: { status: 'done' } },
        { op: 'add_node', node: { id: 'ready2', title: '新就绪节点', status: 'ready', next_action: '执行新任务', owner_session: 'sess_new' } },
        { op: 'set_paused', paused: true },
      ],
      { actor: HUMAN },
    );
    expect(updated.ok, updated.error?.message).toBe(true);
    const proposal = await store.propose(
      id,
      {
        board_id: id,
        reason: '调整交接字段',
        ops: [{ op: 'update_node', node_id: 'ready2', patch: { next_action: '改一下' } }],
      },
      SESSION('sess_prop'),
    );
    expect(proposal.ok, proposal.error?.message).toBe(true);

    await store.flushWorkspaceBriefing();
    const second = await read(BRIEFING_REL);
    expect(second).not.toBe(first);
    expect(second).toContain('已暂停自动推进');
    expect(second).toContain('总进度：2/4；ready 1、running 0、waiting_review 0、blocked 1、failed 0、pending 0');
    expect(second).toContain('待审批提议：1 条');
    expect(second).toContain('新的阻塞原因');
    expect(second).not.toContain('等待上游接口');
    expect(second).not.toContain('验收门');
    const approvalSection = second.slice(second.indexOf('## 待人工审批'), second.indexOf('## 阻塞与失败节点'));
    expect(approvalSection).not.toContain('验收门');
    const readySection = second.slice(second.indexOf('## 可执行下一步'), second.length);
    expect(readySection).toContain('新就绪节点');
    expect(readySection).toContain('ready2');
    expect(readySection).toContain('执行新任务');
    expect(readySection).toContain('sess_new');
    expect(readySection).not.toContain('就绪节点（ready1）');
    expect(second.split('\n').length).toBeLessThanOrEqual(100);
  });

  it('never fails the primary operation when the briefing cannot be written', async () => {
    const warnings: unknown[][] = [];
    const local = new WorkspaceStore({
      root,
      logger: { warn: (...args: unknown[]) => warnings.push(args) },
    });
    try {
      // Make .dsh-canvas/BRIEFING.md a directory so the atomic rename fails.
      await fsp.mkdir(path.join(root, BRIEFING_REL), { recursive: true });
      const created = await local.createBoard({ id: 'b1', title: 'B1' }, HUMAN);
      expect(created.ok, created.error?.message).toBe(true);
      await expect(local.flushWorkspaceBriefing()).resolves.toBeUndefined();
      const patched = await local.patch(
        'b1',
        [{ op: 'add_node', node: { id: 'n1', title: 'N1', status: 'blocked', blocker_reason: '失败原因' } }],
        { actor: HUMAN },
      );
      expect(patched.ok, patched.error?.message).toBe(true);
      await expect(local.flushWorkspaceBriefing()).resolves.toBeUndefined();
      expect(warnings.some((args) => String(args[0] ?? '').includes('简报'))).toBe(true);
      const snap = await local.getSnapshot('b1', HUMAN);
      expect(snap.nodes.find((node) => node.id === 'n1')!.status).toBe('blocked');
    } finally {
      local.dispose();
    }
  });
});
