/**
 * Pure rendering for `.dsh-canvas/BRIEFING.md` (the workspace briefing).
 *
 * The store gathers the active board's metadata, counts, groups, node
 * summaries and proposal counts plus the other boards' progress, then calls
 * `renderWorkspaceBriefing`. No filesystem or DSH access happens here, which
 * keeps the layout deterministic and easy to test.
 */
import { kindLabel } from './protocol';
import type { BoardMeta, GroupLayout, NodeStatus, NodeSummary } from './protocol';

export type BriefingStatusCounts = Record<NodeStatus, number>;

/** Sticky note shown to the AI as a human constraint. */
export interface BriefingNote {
  id: string;
  text: string;
  color?: string | null;
}

export interface BriefingRule {
  on: string;
  notify: string[];
  enabled?: boolean;
}

/** Automation configuration summary for the briefing. */
export interface BriefingAutomation {
  auto_advance: boolean;
  rules: BriefingRule[];
}

/** Child board linked through a `board_link` node. */
export interface BriefingBoardLink {
  id: string;
  title: string;
  done: number;
  total: number;
  blocked?: number;
  waiting_review?: number;
  paused?: boolean;
  missing?: boolean;
}

export interface BriefingBoardState {
  /** Effective board title (board heading / meta title / id). */
  board_title: string;
  /** Workspace-relative path of the active board's `BOARD.md`. */
  board_md_rel: string;
  paused: boolean;
  rev: number;
  counts: BriefingStatusCounts;
  pending_proposals: number;
  /** Pending `preview_then_accept` previews waiting for a human accept/reject. */
  pending_previews?: number;
  /** Group layout entries in `layout.groups` order. */
  groups: GroupLayout[];
  /** Public node summaries in graph order. */
  summaries: NodeSummary[];
  /** Sticky notes (human constraints) in layout order. */
  notes?: BriefingNote[];
  /** Auto-advance + rule summary so AI knows what happens without it. */
  automation?: BriefingAutomation;
  /** Child boards, only entries that need attention are rendered. */
  board_links?: BriefingBoardLink[];
}

export interface BriefingActiveBoard {
  meta: BoardMeta;
  /** `null` when the board state could not be loaded (metadata-only fallback). */
  state: BriefingBoardState | null;
}

export interface BriefingOtherBoard {
  id: string;
  title: string;
  path: string;
  paused: boolean;
  done: number;
  total: number;
}

export interface WorkspaceBriefingInput {
  /** ISO timestamp rendered in the header. */
  timestamp: string;
  active_board: BriefingActiveBoard | null;
  /** Other visible boards (not active, not archived), in index order. */
  other_boards?: BriefingOtherBoard[];
}

const MAX_SECTION_ITEMS = 15;
const RUNNING_SUMMARY_MAX = 80;

function briefingText(value: unknown, max = 160): string {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…`;
}

function renderGroupProgress(groups: GroupLayout[], summaries: NodeSummary[]): string | null {
  const known = new Set(groups.map((group) => group.id));
  const doneByGroup = new Map<string, number>();
  const totalByGroup = new Map<string, number>();
  let ungroupedTotal = 0;
  let ungroupedDone = 0;
  for (const node of summaries) {
    const groupId = node.group_id;
    if (typeof groupId === 'string' && groupId !== '' && known.has(groupId)) {
      totalByGroup.set(groupId, (totalByGroup.get(groupId) ?? 0) + 1);
      if (node.status === 'done') doneByGroup.set(groupId, (doneByGroup.get(groupId) ?? 0) + 1);
    } else {
      ungroupedTotal += 1;
      if (node.status === 'done') ungroupedDone += 1;
    }
  }
  const parts: string[] = [];
  for (const group of groups) {
    const rawLabel = typeof group.label === 'string' && group.label.trim() !== '' ? group.label : group.id;
    parts.push(
      `${briefingText(rawLabel)} ${doneByGroup.get(group.id) ?? 0}/${totalByGroup.get(group.id) ?? 0}`,
    );
  }
  if (ungroupedTotal > 0) parts.push(`未分组 ${ungroupedDone}/${ungroupedTotal}`);
  if (parts.length === 0) return null;
  return `阶段进度：${parts.join(' · ')}`;
}

function renderActiveBoard(meta: BoardMeta, state: BriefingBoardState): string[] {
  const lines: string[] = [];
  const counts = state.counts;
  const total = state.summaries.length;
  const done = counts.done;
  lines.push(
    `- 画板：${briefingText(state.board_title)}（${meta.id}）`,
    `- 路径：\`${meta.path}\`（画板文件：\`${state.board_md_rel}\`）`,
    `- 状态：${state.paused ? '已暂停自动推进' : '自动推进中'}；rev ${state.rev}`,
    '',
    `总进度：${done}/${total}；ready ${counts.ready}、running ${counts.running}、waiting_review ${counts.waiting_review}、blocked ${counts.blocked}、failed ${counts.failed}、pending ${counts.pending}`,
    `待审批提议：${state.pending_proposals} 条`,
    `待接受预览：${state.pending_previews ?? 0} 条`,
  );
  const groupProgress = renderGroupProgress(state.groups, state.summaries);
  if (groupProgress) lines.push(groupProgress);
  lines.push('');

  const summaries = state.summaries;

  // Every `waiting_review` node needs a human: gates get approve/reject, while
  // ordinary step/artifact nodes need a review. This set matches the header
  // counter and `canvas_read(view="briefing")`'s `waiting_review` array.
  const approvals = summaries.filter((node) => node.status === 'waiting_review');
  lines.push('## 待人工审批', '');
  if (approvals.length === 0) {
    lines.push('（暂无）');
  } else {
    for (const node of approvals.slice(0, MAX_SECTION_ITEMS)) {
      const reviewLabel =
        node.kind === 'gate' ? `审批门：${briefingText(node.gate_mode ?? 'human')}` : `节点待评审（${kindLabel(node.kind)}）`;
      const parts = [
        `- ${briefingText(node.title)}（${node.id}）`,
        reviewLabel,
        `来源：\`${node.source}\``,
      ];
      if (node.blocker_reason) parts.push(`阻塞原因：${briefingText(node.blocker_reason)}`);
      if (node.next_action) parts.push(`下一步：${briefingText(node.next_action)}`);
      if (node.summary) parts.push(`摘要：${briefingText(node.summary)}`);
      lines.push(parts.join(' · '));
    }
    if (approvals.length > MAX_SECTION_ITEMS) lines.push(`- …等 ${approvals.length} 个待评审/待审批节点`);
  }
  lines.push('');

  const running = summaries.filter((node) => node.status === 'running');
  lines.push('## 进行中', '');
  if (running.length === 0) {
    lines.push('（暂无）');
  } else {
    for (const node of running.slice(0, MAX_SECTION_ITEMS)) {
      const summary = briefingText(node.summary, RUNNING_SUMMARY_MAX) || '（无摘要）';
      const parts = [
        `- ${briefingText(node.title)}（${node.id}）`,
        `负责会话：${node.owner_session ? briefingText(node.owner_session) : '（未分配）'}`,
        `摘要：${summary}`,
        `来源：\`${node.source}\``,
      ];
      if (node.next_action) parts.push(`下一步：${briefingText(node.next_action)}`);
      lines.push(parts.join(' · '));
    }
    if (running.length > MAX_SECTION_ITEMS) lines.push(`- …等 ${running.length} 个进行中节点`);
  }
  lines.push('');

  const blocked = summaries.filter((node) => node.status === 'blocked' || node.status === 'failed');
  lines.push('## 阻塞与失败节点', '');
  if (blocked.length === 0) {
    lines.push('（暂无）');
  } else {
    for (const node of blocked.slice(0, MAX_SECTION_ITEMS)) {
      const parts = [
        `- [${node.status}] ${briefingText(node.title)}（${node.id}）`,
        `来源：\`${node.source}\``,
      ];
      if (node.blocker_reason) parts.push(`阻塞原因：${briefingText(node.blocker_reason)}`);
      else if (node.next_action) parts.push(`下一步：${briefingText(node.next_action)}`);
      else if (node.summary) parts.push(`摘要：${briefingText(node.summary)}`);
      lines.push(parts.join(' · '));
    }
    if (blocked.length > MAX_SECTION_ITEMS) lines.push(`- …等 ${blocked.length} 个阻塞/失败节点`);
  }
  lines.push('');

  const ready = summaries.filter((node) => node.status === 'ready');
  lines.push('## 可执行下一步', '');
  if (ready.length === 0) {
    lines.push('（暂无）');
  } else {
    for (const node of ready.slice(0, MAX_SECTION_ITEMS)) {
      lines.push(
        `- ${briefingText(node.title)}（${node.id}） · 来源：\`${node.source}\` · 下一步：${briefingText(node.next_action ?? '（未填写）')} · 负责会话：${node.owner_session ? briefingText(node.owner_session) : '（未分配）'}`,
      );
    }
    if (ready.length > MAX_SECTION_ITEMS) lines.push(`- …等 ${ready.length} 个就绪节点`);
  }
  lines.push('');
  lines.push(...renderStickyNotes(state.notes));
  lines.push(...renderAutomation(state.automation));
  lines.push(...renderBoardLinks(state.board_links));
  return lines;
}

const MAX_NOTES = 5;
const MAX_RULES = 5;
const MAX_LINKS = 5;

function renderStickyNotes(notes: BriefingNote[] | undefined): string[] {
  if (!Array.isArray(notes) || notes.length === 0) return [];
  const lines: string[] = ['## 画布便签（人类约束）', ''];
  for (const note of notes.slice(0, MAX_NOTES)) {
    const text = briefingText(note.text, 160);
    if (text === '') continue;
    lines.push(`- [${briefingText(note.id, 40)}] ${text}`);
  }
  if (notes.length > MAX_NOTES) lines.push(`- …等 ${notes.length} 条便签`);
  lines.push('');
  return lines;
}

function renderAutomation(automation: BriefingAutomation | undefined): string[] {
  if (!automation) return [];
  const rules = Array.isArray(automation.rules) ? automation.rules : [];
  const active = rules.filter((rule) => rule.enabled !== false);
  const lines: string[] = [
    '## 自动流转',
    '',
    `- 自动推进：${automation.auto_advance ? '开启' : '关闭'} · 生效规则：${active.length} 条`,
  ];
  for (const rule of active.slice(0, MAX_RULES)) {
    const on = briefingText(rule.on, 80);
    if (on === '') continue;
    const notify = (rule.notify ?? []).map((item) => briefingText(item, 60)).filter(Boolean).join('、');
    lines.push(`- ${on} → 通知：${notify || '（未指定会话）'}`);
  }
  if (active.length > MAX_RULES) lines.push(`- …等 ${active.length} 条规则`);
  lines.push('');
  return lines;
}

function renderBoardLinks(links: BriefingBoardLink[] | undefined): string[] {
  if (!Array.isArray(links)) return [];
  const attention = links.filter(
    (link) => link.missing === true || (link.blocked ?? 0) > 0 || (link.waiting_review ?? 0) > 0,
  );
  if (attention.length === 0) return [];
  const lines: string[] = ['## 子画板联动', ''];
  for (const link of attention.slice(0, MAX_LINKS)) {
    const parts = [
      `- 「${briefingText(link.title || link.id, 80)}」（${briefingText(link.id, 60)}）`,
      `进度：${link.done}/${link.total}`,
    ];
    if (link.missing === true) parts.push('目标画板缺失');
    if ((link.blocked ?? 0) > 0) parts.push(`${link.blocked} 个阻塞`);
    if ((link.waiting_review ?? 0) > 0) parts.push(`${link.waiting_review} 个待审批`);
    if (link.paused === true) parts.push('已暂停');
    lines.push(parts.join(' · '));
  }
  if (attention.length > MAX_LINKS) lines.push(`- …等 ${attention.length} 个子画板`);
  lines.push('');
  return lines;
}

function renderOtherBoards(others: BriefingOtherBoard[]): string[] {
  if (others.length === 0) return [];
  const lines: string[] = ['## 其他画板', ''];
  for (const other of others.slice(0, MAX_SECTION_ITEMS)) {
    lines.push(
      `- ${briefingText(other.title || other.id)}（${other.id}） · 路径：\`${other.path}\` · 进度：${other.done}/${other.total}${other.paused ? ' · 已暂停' : ''}`,
    );
  }
  if (others.length > MAX_SECTION_ITEMS) lines.push(`- …等 ${others.length} 个画板`);
  lines.push('');
  return lines;
}

function renderCollaborationGuidelines(): string[] {
  return [
    '## AI 协作约定',
    '',
    '- 行动前先读 `canvas_read(view="briefing")`（或本文件），确认节点状态与负责会话后再动手。',
    '- 认领未分配的 `ready` 节点时，用 `canvas_patch` 的 `update_node` 设置 `owner_session` 为自己、`status: "running"` 并填写 `next_action`。',
    '- 执行或评审结束后及时更新 `status` 与 `summary`；受阻时填写 `blocker_reason` 与 `next_action`；结构改动无权限时改用 `canvas_propose`。',
    '',
  ];
}

/** Render the complete workspace briefing markdown text (deterministic; ends with `\n`). */
export function renderWorkspaceBriefing(input: WorkspaceBriefingInput): string {
  const lines: string[] = ['# 织流工作区简报', ''];
  lines.push(`> 自动生成于 ${input.timestamp}，由画板写入自动刷新，请勿手动编辑。`, '');
  const active = input.active_board ?? null;
  if (!active) {
    lines.push('当前工作区还没有画板。', '');
  } else if (!active.state) {
    lines.push('## 当前画板', '', `- 画板：${briefingText(active.meta.title || active.meta.id)}（${active.meta.id}）`, `- 路径：\`${active.meta.path}\``, '');
  } else {
    lines.push('## 当前画板', '');
    lines.push(...renderActiveBoard(active.meta, active.state));
  }
  lines.push(...renderOtherBoards(input.other_boards ?? []));
  lines.push(...renderCollaborationGuidelines());
  return lines.join('\n').replace(/\n+$/, '\n');
}
