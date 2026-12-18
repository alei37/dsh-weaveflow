import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  BRIEFING_REL,
  WorkspaceStore,
  renderWorkspaceBriefing,
  type BoardMeta,
  type GroupLayout,
  type NodeSummary,
  type WorkspaceBriefingInput,
  type WorkspaceStoreOptions,
} from '../../packages/core/src/index';

const HUMAN = { kind: 'human' as const, name: 'tester' };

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

function makeGroup(id: string, label: string): GroupLayout {
  return { id, label, x: 0, y: 0, width: 400, height: 300 };
}

const META: BoardMeta = { id: 'main', title: '主流程', path: 'workflows/main', pinned: false, archived: false };

function makeInput(
  summaries: NodeSummary[],
  options: {
    groups?: GroupLayout[];
    other_boards?: WorkspaceBriefingInput['other_boards'];
    active?: boolean;
    state?: boolean;
  } = {},
): WorkspaceBriefingInput {
  const counts = { pending: 0, ready: 0, running: 0, waiting_review: 0, blocked: 0, done: 0, failed: 0 };
  for (const node of summaries) counts[node.status] += 1;
  return {
    timestamp: '2026-01-02T03:04:05.000Z',
    active_board:
      options.active === false
        ? null
        : {
            meta: META,
            state:
              options.state === false
                ? null
                : {
                    board_title: '主流程',
                    board_md_rel: 'workflows/main/BOARD.md',
                    paused: false,
                    rev: 7,
                    counts,
                    pending_proposals: 2,
                    pending_previews: 1,
                    groups: options.groups ?? [],
                    summaries,
                  },
          },
    other_boards: options.other_boards ?? [],
  };
}

describe('Stage 3 briefing: pure renderer', () => {
  it('renders group progress, running nodes, ordering, footer and timestamp deterministically', () => {
    const longSummary = '长'.repeat(100);
    const summaries = [
      makeSummary({ id: 'p1', title: '准备完成', status: 'done', group_id: 'g_prep' }),
      makeSummary({ id: 'p2', title: '准备就绪', status: 'ready', group_id: 'g_prep', next_action: '开工' }),
      makeSummary({ id: 'd1', title: '开发完成', status: 'done', group_id: 'g_dev' }),
      makeSummary({
        id: 'd2',
        title: '开发中任务',
        status: 'running',
        group_id: 'g_dev',
        owner_session: 'sess-dev',
        summary: longSummary,
        next_action: '提交补丁',
      }),
      makeSummary({ id: 'd3', title: '开发待办', status: 'pending', group_id: 'g_dev' }),
      makeSummary({
        id: 'd4',
        title: '开发阻塞',
        status: 'blocked',
        group_id: 'g_dev',
        blocker_reason: '等待接口',
      }),
      makeSummary({ id: 'c1', title: '验收任务', status: 'ready', group_id: 'g_check', next_action: '验收' }),
      makeSummary({ id: 'loose', title: '未分组任务', status: 'pending' }),
      makeSummary({ id: 'r2', title: '空闲运行', status: 'running' }),
    ];
    const input = makeInput(summaries, {
      groups: [makeGroup('g_prep', '准备'), makeGroup('g_dev', '开发'), makeGroup('g_check', '验收')],
      other_boards: [
        { id: 'other', title: '其他流程', path: 'workflows/other', paused: true, done: 1, total: 2 },
      ],
    });
    const text = renderWorkspaceBriefing(input);
    expect(renderWorkspaceBriefing(input)).toBe(text);
    expect(text).toContain('# 织流工作区简报');
    expect(text).toContain('2026-01-02T03:04:05.000Z');
    expect(text).toContain('总进度：2/9；ready 2、running 2、waiting_review 0、blocked 1、failed 0、pending 2');
    expect(text).toContain('阶段进度：准备 1/2 · 开发 1/4 · 验收 0/1 · 未分组 0/2');
    // Group progress sits after the totals lines and before the approvals section.
    const progressAt = text.indexOf('阶段进度：');
    expect(progressAt).toBeGreaterThan(text.indexOf('总进度：'));
    expect(progressAt).toBeGreaterThan(text.indexOf('待审批提议：2 条'));
    expect(progressAt).toBeLessThan(text.indexOf('## 待人工审批'));

    // Section order.
    const order = [
      '## 当前画板',
      '## 待人工审批',
      '## 进行中',
      '## 阻塞与失败节点',
      '## 可执行下一步',
      '## 其他画板',
      '## AI 协作约定',
    ];
    let previous = -1;
    for (const header of order) {
      const at = text.indexOf(header);
      expect(at, `missing or out-of-order section ${header}`).toBeGreaterThan(previous);
      previous = at;
    }

    const runningSection = text.slice(text.indexOf('## 进行中'), text.indexOf('## 阻塞与失败节点'));
    expect(runningSection).toContain(
      `- 开发中任务（d2） · 负责会话：sess-dev · 摘要：${'长'.repeat(80)}… · 来源：\`workflows/main/nodes/d2.md\` · 下一步：提交补丁`,
    );
    expect(runningSection).not.toContain('长'.repeat(81));
    expect(runningSection).toContain(
      '- 空闲运行（r2） · 负责会话：（未分配） · 摘要：（无摘要） · 来源：`workflows/main/nodes/r2.md`',
    );

    const otherSection = text.slice(text.indexOf('## 其他画板'), text.indexOf('## AI 协作约定'));
    expect(otherSection).toContain('- 其他流程（other） · 路径：`workflows/other` · 进度：1/2 · 已暂停');

    const footer = text.slice(text.indexOf('## AI 协作约定'));
    expect(footer).toContain('`canvas_read(view="briefing")`');
    expect(footer).toContain('`canvas_patch`');
    expect(footer).toContain('`update_node`');
    expect(footer).toContain('`owner_session`');
    expect(footer).toContain('`status: "running"`');
    expect(footer).toContain('`next_action`');
    expect(footer).toContain('`blocker_reason`');
    expect(footer).toContain('`canvas_propose`');
    expect(footer.trimEnd().split('\n').filter((line) => line.startsWith('- ')).length).toBe(3);
    expect(text.endsWith('\n')).toBe(true);
    expect(text.endsWith('\n\n')).toBe(false);
  });

  it('shows （暂无） in 进行中 when no node is running', () => {
    const text = renderWorkspaceBriefing(makeInput([makeSummary({ id: 'a', status: 'ready' })]));
    const runningSection = text.slice(text.indexOf('## 进行中'), text.indexOf('## 阻塞与失败节点'));
    expect(runningSection).toBe('## 进行中\n\n（暂无）\n\n');
  });

  it('handles group progress fallbacks: no groups, no nodes, label fallback, ungrouped only', () => {
    const noGroups = renderWorkspaceBriefing(
      makeInput([
        makeSummary({ id: 'a', status: 'done' }),
        makeSummary({ id: 'b', status: 'pending' }),
      ]),
    );
    expect(noGroups).toContain('阶段进度：未分组 1/2');
    expect(noGroups.split('\n').filter((line) => line.startsWith('阶段进度：')).length).toBe(1);

    const empty = renderWorkspaceBriefing(makeInput([]));
    expect(empty).not.toContain('阶段进度：');

    const blankLabel = renderWorkspaceBriefing(
      makeInput([makeSummary({ id: 'a', status: 'done', group_id: 'g_blank' })], {
        groups: [makeGroup('g_blank', '   ')],
      }),
    );
    expect(blankLabel).toContain('阶段进度：g_blank 1/1');
    expect(blankLabel).not.toContain('未分组');

    const groupedNoUngrouped = renderWorkspaceBriefing(
      makeInput([makeSummary({ id: 'a', status: 'done', group_id: 'g1' })], { groups: [makeGroup('g1', '开发')] }),
    );
    expect(groupedNoUngrouped).toContain('阶段进度：开发 1/1');
    expect(groupedNoUngrouped).not.toContain('未分组');
    expect(groupedNoUngrouped.split('\n').filter((line) => line.startsWith('阶段进度：')).length).toBe(1);
  });

  it('caps each section at 15 entries and emits one overflow line', () => {
    const summaries: NodeSummary[] = [];
    for (let i = 0; i < 16; i += 1) {
      summaries.push(
        makeSummary({ id: `gate${i}`, title: `审批${i}`, kind: 'gate', status: 'waiting_review', gate_mode: 'human' }),
      );
      summaries.push(makeSummary({ id: `run${i}`, title: `运行${i}`, status: 'running', owner_session: 'sess' }));
      summaries.push(makeSummary({ id: `blk${i}`, title: `阻塞${i}`, status: 'blocked', blocker_reason: '原因' }));
      summaries.push(makeSummary({ id: `rdy${i}`, title: `就绪${i}`, status: 'ready', next_action: '开工' }));
    }
    const others = Array.from({ length: 16 }, (_, i) => ({
      id: `other${i}`,
      title: `其他${i}`,
      path: `workflows/other${i}`,
      paused: false,
      done: 0,
      total: 0,
    }));
    const text = renderWorkspaceBriefing(makeInput(summaries, { other_boards: others }));
    expect(text).toContain('- …等 16 个待评审/待审批节点');
    expect(text).toContain('- …等 16 个进行中节点');
    expect(text).toContain('- …等 16 个阻塞/失败节点');
    expect(text).toContain('- …等 16 个就绪节点');
    expect(text).toContain('- …等 16 个画板');
    const runningSection = text.slice(text.indexOf('## 进行中'), text.indexOf('## 阻塞与失败节点'));
    const bullets = runningSection.split('\n').filter((line) => line.startsWith('- '));
    expect(bullets.length).toBe(16);
    expect(bullets.at(-1)).toBe('- …等 16 个进行中节点');
    const readySection = text.slice(text.indexOf('## 可执行下一步'), text.indexOf('## 其他画板'));
    expect(readySection.split('\n').filter((line) => line.startsWith('- ')).length).toBe(16);
  });

  it('renders the no-board fallback and metadata-only fallback', () => {
    const empty = renderWorkspaceBriefing({
      timestamp: '2026-01-02T03:04:05.000Z',
      active_board: null,
      other_boards: [],
    });
    expect(empty).toContain('# 织流工作区简报');
    expect(empty).toContain('2026-01-02T03:04:05.000Z');
    expect(empty).toContain('当前工作区还没有画板。');
    expect(empty).toContain('## AI 协作约定');
    expect(empty.split('\n').length).toBeLessThanOrEqual(100);
    expect(renderWorkspaceBriefing({ timestamp: '2026-01-02T03:04:05.000Z', active_board: null })).toBe(empty);

    const metadataOnly = renderWorkspaceBriefing(makeInput([], { state: false }));
    expect(metadataOnly).toContain('## 当前画板');
    expect(metadataOnly).toContain('- 画板：主流程（main）');
    expect(metadataOnly).toContain('- 路径：`workflows/main`');
    expect(metadataOnly).not.toContain('总进度：');
    expect(metadataOnly).not.toContain('阶段进度：');
    expect(metadataOnly).toContain('## AI 协作约定');
  });
});

describe('Stage 3 briefing: store integration', () => {
  let root: string;
  let store: WorkspaceStore;

  async function makeStore(extra: Partial<WorkspaceStoreOptions> = {}): Promise<WorkspaceStore> {
    return new WorkspaceStore({ root, ...extra });
  }

  async function createBoard(title: string, id?: string): Promise<string> {
    const result = await store.createBoard({ title, ...(id ? { id } : {}) }, HUMAN);
    expect(result.ok, result.error?.message).toBe(true);
    return result.board!.id;
  }

  async function readBriefing(): Promise<string> {
    return fsp.readFile(path.join(root, BRIEFING_REL), 'utf8');
  }

  beforeEach(async () => {
    root = await fsp.mkdtemp(path.join(os.tmpdir(), 'weaveflow-stage3-briefing-'));
    store = await makeStore({ now: () => new Date('2026-01-02T03:04:05.000Z') });
  });

  afterEach(async () => {
    await store.flushWorkspaceBriefing();
    await store.close();
    await fsp.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
  });

  it('keeps the empty-workspace fallback and footer', async () => {
    await store.refreshWorkspaceBriefing();
    const text = await readBriefing();
    expect(text).toContain('# 织流工作区简报');
    expect(text).toContain('2026-01-02T03:04:05.000Z');
    expect(text).toContain('当前工作区还没有画板。');
    expect(text).toContain('## AI 协作约定');
    expect(text.split('\n').length).toBeLessThanOrEqual(100);
  });

  it('writes group progress, running section and footer after a board change', async () => {
    const mainId = await createBoard('主流程', 'main');
    await createBoard('其他流程', 'other');
    const added = await store.patch(
      mainId,
      [
        { op: 'add_group', group: { id: 'g_prep', label: '准备' } },
        { op: 'add_group', group: { id: 'g_dev', label: '开发' } },
        { op: 'add_group', group: { id: 'g_check', label: '验收' } },
      ],
      { actor: HUMAN },
    );
    expect(added.ok, added.error?.message).toBe(true);
    const nodes = await store.patch(
      mainId,
      [
        { op: 'add_node', node: { id: 'p1', title: '准备完成', status: 'done' }, layout: { group_id: 'g_prep' } },
        { op: 'add_node', node: { id: 'p2', title: '准备就绪', status: 'ready', next_action: '开工' }, layout: { group_id: 'g_prep' } },
        { op: 'add_node', node: { id: 'd1', title: '开发完成', status: 'done' }, layout: { group_id: 'g_dev' } },
        {
          op: 'add_node',
          node: {
            id: 'dev_run',
            title: '开发中任务',
            status: 'running',
            owner_session: 'sess-dev',
            summary: '正在实现核心模块',
            next_action: '提交补丁',
            body: '# 开发中任务\n\n内联正文不应出现。\n',
          },
        },
        { op: 'add_node', node: { id: 'd3', title: '开发待办', status: 'pending' }, layout: { group_id: 'g_dev' } },
        {
          op: 'add_node',
          node: { id: 'd4', title: '开发阻塞', status: 'blocked', blocker_reason: '等待接口' },
          layout: { group_id: 'g_dev' },
        },
        { op: 'add_node', node: { id: 'c1', title: '验收任务', status: 'ready', next_action: '验收' }, layout: { group_id: 'g_check' } },
        { op: 'add_node', node: { id: 'loose', title: '未分组任务', status: 'pending' } },
      ],
      { actor: HUMAN },
    );
    expect(nodes.ok, nodes.error?.message).toBe(true);
    // Fix dev_run into the dev group via a human update? No: add_node above has no layout for dev_run;
    // put it in g_dev through a second patch so the group count includes it.
    const grouped = await store.patch(
      mainId,
      [{ op: 'set_node_layout', node_id: 'dev_run', patch: { group_id: 'g_dev' } }],
      { actor: HUMAN },
    );
    expect(grouped.ok, grouped.error?.message).toBe(true);
    const otherAdded = await store.patch(
      'other',
      [{ op: 'add_node', node: { id: 'o1', title: '其他完成', status: 'done' } }],
      { actor: HUMAN },
    );
    expect(otherAdded.ok, otherAdded.error?.message).toBe(true);

    await store.flushWorkspaceBriefing();
    const text = await readBriefing();
    expect(text.split('\n').length).toBeLessThanOrEqual(100);
    expect(text).toContain('总进度：2/8；ready 4、running 1、waiting_review 0、blocked 1、failed 0、pending 0');
    expect(text).toContain('阶段进度：准备 1/2 · 开发 1/4 · 验收 0/1 · 未分组 0/1');
    expect(text).toContain('## 进行中');
    expect(text).toContain(
      '- 开发中任务（dev_run） · 负责会话：sess-dev · 摘要：正在实现核心模块 · 来源：`workflows/main/nodes/dev_run.md` · 下一步：提交补丁',
    );
    expect(text).not.toContain('内联正文不应出现');
    expect(text).toContain('## AI 协作约定');
    expect(text).toContain('`canvas_read(view="briefing")`');
    expect(text).toContain('## 其他画板');
    expect(text).toContain('- 其他流程（other） · 路径：`workflows/other` · 进度：1/1');

    const groupAt = text.indexOf('阶段进度：');
    expect(groupAt).toBeGreaterThan(text.indexOf('待审批提议：'));
    expect(groupAt).toBeLessThan(text.indexOf('## 待人工审批'));
    const order = ['## 待人工审批', '## 进行中', '## 阻塞与失败节点', '## 可执行下一步', '## 其他画板', '## AI 协作约定'];
    let previous = -1;
    for (const header of order) {
      const at = text.indexOf(header);
      expect(at, `section ${header}`).toBeGreaterThan(previous);
      previous = at;
    }

    // Deterministic for a fixed clock.
    const first = await readBriefing();
    await store.refreshWorkspaceBriefing();
    expect(await readBriefing()).toBe(first);

    // Finishing the running node flips 进行中 back to （暂无） and updates group progress.
    const finished = await store.patch(
      mainId,
      [{ op: 'update_node', node_id: 'dev_run', patch: { status: 'done' } }],
      { actor: HUMAN },
    );
    expect(finished.ok, finished.error?.message).toBe(true);
    await store.flushWorkspaceBriefing();
    const after = await readBriefing();
    expect(after).toContain('## 进行中\n\n（暂无）\n\n');
    expect(after).toContain('阶段进度：准备 1/2 · 开发 2/4 · 验收 0/1 · 未分组 0/1');
  });
});
