/**
 * tools.ts — the eight `canvas_*` agent tools (Stage A: briefing view,
 * `canvas_create_board`, `canvas_auto_layout`, 22 schema-described high-frequency
 * CanvasOps and INVALID_OP field hints; Stage 2 adds hand-off fields and more
 * op branches).
 *
 * Every tool resolves its workspace from the calling agent's
 * `exec.agent.session.header.cwd` and acts as a `session` actor
 * (`{ kind: 'session', session_id: exec.agent.id }`). Failures are returned as
 * `{"ok":false,"error":{code,message}}` text (never thrown), and every output
 * is compact JSON text: no base64 blobs, no full diff dumps.
 *
 * Tool contract (DSH 0.3): raw JSON Schema `parameters`, `execute(args, exec)`
 * returning the canonical JSON value, and `output: { schema, render }` where
 * `render(args, value)` returns `[{ type: 'text', text }]`.
 */

import path from 'node:path';

import {
  EDGE_TYPES,
  NODE_KINDS,
  NODE_STATUSES,
  buildNodeNeighbors,
  checkLayout,
  recentProposalDecisions,
  suggestLayout,
  type BoardActivityResult,
  type BoardCreateRequest,
  type BoardCreateResult,
  type BoardSnapshot,
  type CanvasError,
  type CanvasOp,
  type Capability,
  type LayoutCheckResult,
  type NodeDetail,
  type NodeSummary,
  type PatchActor,
  type PatchResult,
  type ProposeResult,
} from '@dsh-weaveflow/core';

import {
  canonicalizePath,
  errorMessage,
  isRecord,
  type HostAdapter,
  type HostLoggerLike,
} from './host-adapter.js';
import {
  AGENT_OP_NAMES,
  AGENT_OPS_ITEMS_SCHEMA,
  enrichInvalidOpError,
  validateAgentOps,
} from './op-specs.js';
import {
  BRIEFING_ACTIVITY_LIMIT,
  BRIEFING_RECENT_NOTES,
  BRIEFING_SINCE_ACTIVITY_LIMIT,
  briefingActivityEntry,
  briefingChangesSince,
  briefingNoteEntry,
} from './briefing-window.js';
import { buildConflictContext, type ConflictContext } from './conflict-context.js';
import { decorateToolError } from './tool-guidance.js';
import type { WorkspaceRegistry, WorkspaceRuntime } from './workspaces.js';

const TOOL_NAMES = [
  'canvas_list_boards',
  'canvas_read',
  'canvas_create_board',
  'canvas_patch',
  'canvas_auto_layout',
  'canvas_propose',
  'canvas_note_append',
  'canvas_layout_check',
] as const;

/** Structured tool-level failure that is safe to expose to the model. */
class ToolIssue extends Error {
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'ToolIssue';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

function safeStringify(value: unknown): string {
  try {
    const text = JSON.stringify(value);
    return typeof text === 'string' ? text : 'null';
  } catch {
    return JSON.stringify({ error: '输出无法序列化' });
  }
}

function errorPayload(error: unknown): { ok: false; error: CanvasError } {
  if (error instanceof ToolIssue) {
    return {
      ok: false,
      error: {
        code: error.code,
        message: error.message,
        ...(error.details !== undefined ? { details: error.details } : {}),
      },
    };
  }
  if (error !== null && typeof error === 'object' && typeof (error as any).code === 'string') {
    const value = error as { code: string; message?: unknown; details?: Record<string, unknown> };
    return {
      ok: false,
      error: {
        code: value.code,
        message: typeof value.message === 'string' && value.message ? value.message : value.code,
        ...(value.details !== undefined ? { details: value.details } : {}),
      },
    };
  }
  return {
    ok: false,
    error: { code: 'INTERNAL_ERROR', message: errorMessage(error) || '内部错误' },
  };
}

function errorText(error: unknown): string {
  return safeStringify(errorPayload(error));
}

function truncate(value: unknown, max: number): string {
  const text = typeof value === 'string' ? value : String(value ?? '');
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…[已截断，共 ${text.length} 字符]`;
}

function countLines(text: unknown): number | null {
  if (typeof text !== 'string') return null;
  if (text === '') return 0;
  return text.split(/\r?\n/).length;
}

function summarizeNoteData(data: unknown): unknown {
  if (data === undefined || data === null) return undefined;
  let text = '';
  try {
    text = JSON.stringify(data) ?? '';
  } catch {
    return '[无法序列化]';
  }
  if (text.length > 1500 || text.includes(';base64,')) return { omitted: true, length: text.length };
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

// ---------------------------------------------------------------------------
// Agent-facing CanvasOp specs (compact schema + structural validation) live in
// ./op-specs.ts; tools.ts only wires them into the tool parameter schemas.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Stage A: board creation / auto-layout parameter schemas
// ---------------------------------------------------------------------------

const CREATE_GROUP_ITEM_SCHEMA = {
  type: 'object',
  properties: {
    id: { type: 'string', description: '分组 id（可选，缺省自动生成 grp_N）' },
    label: { type: 'string', description: '分组名称' },
    collapsed: { type: 'boolean', description: '是否折叠（默认 false）' },
    color: { type: 'string', description: '分组颜色（可选）' },
    members: {
      type: 'array',
      items: { type: 'string' },
      description: '成员节点 id（也可在 node.group_id 指定）',
    },
  },
  additionalProperties: false,
};

const CREATE_NODE_ITEM_SCHEMA = {
  type: 'object',
  properties: {
    id: { type: 'string', description: '节点 id（可选，缺省由标题生成）' },
    title: { type: 'string', description: '节点标题' },
    kind: { type: 'string', enum: [...NODE_KINDS], description: '节点类型，默认 step' },
    status: { type: 'string', enum: [...NODE_STATUSES], description: '初始状态，默认 pending' },
    summary: { type: 'string', description: '摘要' },
    tags: { type: 'array', items: { type: 'string' }, description: '标签' },
    owner_session: { type: 'string', description: '负责会话 id（可选）' },
    owner_role: { type: 'string', description: '负责角色（可选）' },
    gate_mode: { type: 'string', description: '审批门模式（gate 节点，默认 human）' },
    target_board: { type: 'string', description: 'board_link 目标画板 id' },
    body: { type: 'string', description: 'Markdown 正文' },
    group_id: { type: 'string', description: '所属分组 id（可选）' },
  },
  additionalProperties: false,
};

const CREATE_EDGE_ITEM_SCHEMA = {
  type: 'object',
  properties: {
    id: { type: 'string', description: '边 id（可选）' },
    from: { type: 'string', description: '起点节点 id' },
    to: { type: 'string', description: '终点节点 id' },
    label: { type: 'string', description: '边标签' },
    condition: { type: 'string', description: '条件表达式' },
    edge_type: { type: 'string', enum: [...EDGE_TYPES], description: '边类型，默认 normal' },
  },
  required: ['from', 'to'],
  additionalProperties: false,
};

const CREATE_PARAMS = {
  type: 'object',
  properties: {
    title: { type: 'string', description: '画板标题' },
    id: { type: 'string', description: '画板 id（仅字母、数字、下划线、连字符；可选，缺省由标题生成）' },
    template: {
      type: 'string',
      enum: ['blank', 'pipeline'],
      description: '模板：blank（默认，空白或仅使用 groups/nodes/edges）/ pipeline（内置 规划→执行→验收 起步流水线）',
    },
    groups: {
      type: 'array',
      items: CREATE_GROUP_ITEM_SCHEMA,
      description: '初始分组（可选）',
    },
    nodes: {
      type: 'array',
      items: CREATE_NODE_ITEM_SCHEMA,
      description: '初始节点（可选；写入 workflows/<board>/nodes/<id>.md）',
    },
    edges: {
      type: 'array',
      items: CREATE_EDGE_ITEM_SCHEMA,
      description: '初始连线（可选；from/to 必须是 nodes 中的节点 id）',
    },
    auto_layout: {
      type: 'boolean',
      default: true,
      description: '创建后是否自动排版（默认 true；false 时使用简单网格布局）',
    },
  },
  additionalProperties: false,
};

const AUTO_LAYOUT_PARAMS = {
  type: 'object',
  properties: {
    board_id: { type: 'string', description: '画板 id；省略则使用默认画板' },
    direction: {
      type: 'string',
      enum: ['RIGHT', 'DOWN'],
      default: 'RIGHT',
      description: '排版方向：RIGHT（默认，从左到右）或 DOWN（从上到下）',
    },
    base_rev: {
      type: 'number',
      description: '读取时的画板 rev（可选）；不一致会返回 CONFLICT 错误',
    },
  },
  additionalProperties: false,
};


/** Compact group progress projections (never geometry). */
function compactGroups(snapshot: BoardSnapshot) {
  const stats = new Map<string, { members: number; done: number }>();
  for (const node of snapshot.nodes ?? []) {
    const gid = node.group_id;
    if (!gid) continue;
    const entry = stats.get(gid) ?? { members: 0, done: 0 };
    entry.members += 1;
    if (node.status === 'done') entry.done += 1;
    stats.set(gid, entry);
  }
  return (snapshot.layout?.groups ?? []).map((group) => ({
    id: group.id,
    label: group.label ?? '',
    collapsed: group.collapsed === true,
    frozen: group.frozen === true,
    member_count: stats.get(group.id)?.members ?? 0,
    done_count: stats.get(group.id)?.done ?? 0,
  }));
}

function compactStickyNotes(snapshot: BoardSnapshot) {
  return (snapshot.layout?.notes ?? []).map((note) => ({
    id: note.id,
    text: truncate(note.text ?? '', 400),
  }));
}

const BRIEFING_STICKY_LIMIT = 10;
const BRIEFING_RULES_LIMIT = 10;
const BRIEFING_LINKS_LIMIT = 10;
const BRIEFING_SHORT_TEXT = 200;

/**
 * Sticky notes are human constraints written on the canvas. The briefing view
 * keeps the first 10 (id/text/color only, no geometry) and reports how many
 * were dropped, so the model knows to ask for `view="summary"` for the rest.
 */
function briefingStickyNotes(snapshot: BoardSnapshot) {
  const notes = snapshot.layout?.notes ?? [];
  return {
    sticky_notes: notes.slice(0, BRIEFING_STICKY_LIMIT).map((note) => ({
      id: note.id,
      text: truncate(note.text ?? '', BRIEFING_SHORT_TEXT),
      ...(note.color ? { color: note.color } : {}),
    })),
    ...(notes.length > BRIEFING_STICKY_LIMIT
      ? { sticky_notes_truncated: notes.length - BRIEFING_STICKY_LIMIT }
      : {}),
  };
}

/**
 * What the board does without the agent: auto-advance flag plus the active
 * automation rules (`enabled === false` rules are skipped). `active_rules_count`
 * is the true total; `rules` is capped so the payload stays small.
 */
function briefingAutomation(snapshot: BoardSnapshot) {
  const automation = snapshot.graph?.automation;
  const rules = Array.isArray(automation?.rules) ? automation.rules : [];
  const active = rules.filter((rule) => rule.enabled !== false);
  return {
    auto_advance: automation?.auto_advance !== false,
    active_rules_count: active.length,
    rules: active.slice(0, BRIEFING_RULES_LIMIT).map((rule) => ({
      on: String(rule.on ?? ''),
      notify: Array.isArray(rule.notify) ? rule.notify.map((item) => String(item)) : [],
    })),
  };
}

/**
 * Child boards reachable through `board_link` nodes, only those needing
 * attention: the target board is missing, or it has blocked / waiting-review
 * nodes. Healthy children stay out of the briefing payload.
 */
function briefingBoardLinks(snapshot: BoardSnapshot) {
  const links = Object.values(snapshot.board_links ?? {}).filter(
    (link) => link.missing === true || (link.blocked ?? 0) > 0 || (link.waiting_review ?? 0) > 0,
  );
  return {
    board_links: links.slice(0, BRIEFING_LINKS_LIMIT).map((link) => ({
      board_id: link.board_id,
      title: link.title,
      done: link.done,
      total: link.total,
      paused: link.paused,
      missing: link.missing,
      blocked: link.blocked ?? 0,
      waiting_review: link.waiting_review ?? 0,
    })),
    ...(links.length > BRIEFING_LINKS_LIMIT
      ? { board_links_truncated: links.length - BRIEFING_LINKS_LIMIT }
      : {}),
  };
}

/**
 * Per-group phase progress for the briefing view, matching BRIEFING.md's
 * `阶段进度` line: groups in `layout.groups` order, plus an `未分组` bucket
 * only when ungrouped nodes exist. Keeps only id/label/done/total (no coords).
 */
function briefingGroups(snapshot: BoardSnapshot): Array<{ id: string; label: string; done: number; total: number }> {
  const groups = snapshot.layout?.groups ?? [];
  const known = new Set(groups.map((group) => group.id));
  const totalByGroup = new Map<string, number>();
  const doneByGroup = new Map<string, number>();
  let ungroupedTotal = 0;
  let ungroupedDone = 0;
  for (const node of snapshot.nodes ?? []) {
    const groupId = node.group_id;
    if (typeof groupId === 'string' && groupId !== '' && known.has(groupId)) {
      totalByGroup.set(groupId, (totalByGroup.get(groupId) ?? 0) + 1);
      if (node.status === 'done') doneByGroup.set(groupId, (doneByGroup.get(groupId) ?? 0) + 1);
    } else {
      ungroupedTotal += 1;
      if (node.status === 'done') ungroupedDone += 1;
    }
  }
  const result = groups.map((group) => ({
    id: group.id,
    label: (typeof group.label === 'string' && group.label.trim() !== '' ? group.label.trim() : '') || group.id,
    done: doneByGroup.get(group.id) ?? 0,
    total: totalByGroup.get(group.id) ?? 0,
  }));
  if (ungroupedTotal > 0) result.push({ id: '', label: '未分组', done: ungroupedDone, total: ungroupedTotal });
  return result;
}

function briefingReason(node: NodeSummary): string {
  const blocker = typeof node.blocker_reason === 'string' ? node.blocker_reason.trim() : '';
  const next = typeof node.next_action === 'string' ? node.next_action.trim() : '';
  if (node.status === 'waiting_review') {
    if (next) return truncate(next, 300);
    if (blocker) return truncate(blocker, 300);
  } else if (node.status === 'blocked' || node.status === 'failed') {
    if (blocker) return truncate(blocker, 300);
    if (next) return truncate(next, 300);
  }
  const summary = typeof node.summary === 'string' ? node.summary.trim() : '';
  if (summary) return truncate(summary, 300);
  const reviewText = node.review && typeof node.review.text === 'string' ? node.review.text.trim() : '';
  if (reviewText) return truncate(reviewText, 300);
  const issue = node.issues?.[0]?.message;
  if (typeof issue === 'string' && issue.trim()) return truncate(issue.trim(), 300);
  return `状态为 ${node.status}，未填写原因`;
}

function briefingNode(node: NodeSummary) {
  return {
    id: node.id,
    title: node.title,
    kind: node.kind,
    status: node.status,
    owner_session: node.owner_session ?? null,
    owner_role: node.owner_role ?? null,
    group_id: node.group_id ?? null,
    source: node.source,
    blocker_reason: node.blocker_reason ?? null,
    next_action: node.next_action ?? null,
    ...(node.summary ? { summary: truncate(node.summary, 240) } : {}),
    ...(node.gate_mode ? { gate_mode: node.gate_mode } : {}),
    ...(node.tags && node.tags.length > 0 ? { tags: node.tags } : {}),
  };
}

function briefingProblemNode(node: NodeSummary) {
  return {
    id: node.id,
    title: node.title,
    kind: node.kind,
    status: node.status,
    owner_session: node.owner_session ?? null,
    source: node.source,
    reason: briefingReason(node),
    blocker_reason: node.blocker_reason ?? null,
    next_action: node.next_action ?? null,
  };
}

// Briefing activity projections (recent_activity / recent_notes /
// changes_since_rev) live in ./briefing-window.ts; the stale-base_rev conflict
// payload built from them lives in ./conflict-context.ts. Both modules are pure
// so this file only wires them into the canvas_read / canvas_patch payloads.

// ---------------------------------------------------------------------------
// Context + board resolution
// ---------------------------------------------------------------------------

interface ToolContext {
  runtime: WorkspaceRuntime;
  actor: PatchActor;
  sessionId: string;
}

async function resolveToolContext(registry: WorkspaceRegistry, exec: any): Promise<ToolContext> {
  if (exec?.signal?.aborted) throw new ToolIssue('CANCELLED', '工具调用已取消');
  const agent = exec?.agent;
  const cwdRaw = agent?.session?.header?.cwd;
  if (typeof cwdRaw !== 'string' || !cwdRaw.trim()) {
    throw new ToolIssue('NO_WORKSPACE', '无法确定当前会话工作区（缺少 exec.agent.session.header.cwd）');
  }
  const sessionId =
    typeof agent?.id === 'string' && agent.id
      ? agent.id
      : typeof agent?.session?.id === 'string' && agent.session.id
        ? agent.session.id
        : typeof agent?.session?.header?.id === 'string'
          ? agent.session.header.id
          : '';
  if (!sessionId) throw new ToolIssue('NO_SESSION', '无法确定当前会话 ID（缺少 exec.agent.id）');
  const root = await canonicalizePath(cwdRaw);
  const runtime = await registry.ensure(root);
  const actor: PatchActor = { kind: 'session', session_id: sessionId };
  return { runtime, actor, sessionId };
}

async function resolveBoard(runtime: WorkspaceRuntime, boardId: unknown): Promise<string> {
  const raw = typeof boardId === 'string' && boardId.trim() ? boardId.trim() : undefined;
  let resolved: string | null = null;
  try {
    resolved = await runtime.store.resolveBoardId(raw);
  } catch (error) {
    throw new ToolIssue('BOARD_NOT_FOUND', errorMessage(error));
  }
  if (!resolved) {
    throw new ToolIssue(
      'BOARD_NOT_FOUND',
      raw ? `画板不存在：${raw}` : '工作区还没有画板，请先在画布中创建画板',
    );
  }
  return resolved;
}

// ---------------------------------------------------------------------------
// Compact projections (never include image binaries)
// ---------------------------------------------------------------------------

function compactIssue(issue: { code?: unknown; message?: unknown; line?: unknown }) {
  return {
    code: typeof issue.code === 'string' ? issue.code : 'ISSUE',
    message: truncate(issue.message, 200),
    ...(typeof issue.line === 'number' ? { line: issue.line } : {}),
  };
}

function compactNode(node: NodeSummary) {
  const out: Record<string, unknown> = {
    id: node.id,
    title: node.title,
    kind: node.kind,
    status: node.status,
  };
  if (node.summary) out.summary = truncate(node.summary, 240);
  // Structured hand-off fields are what a fresh session needs to pick the node
  // up (why it is stuck / what to do next); keep them next to the summary.
  if (typeof node.blocker_reason === 'string' && node.blocker_reason.trim() !== '') {
    out.blocker_reason = truncate(node.blocker_reason, 200);
  }
  if (typeof node.next_action === 'string' && node.next_action.trim() !== '') {
    out.next_action = truncate(node.next_action, 200);
  }
  if (node.tags && node.tags.length > 0) out.tags = node.tags;
  if (node.owner_session) out.owner_session = node.owner_session;
  if (node.owner_role) out.owner_role = node.owner_role;
  if (node.gate_mode) out.gate_mode = node.gate_mode;
  if (node.source) out.source = node.source;
  if (node.source_exists === false) out.source_exists = false;
  if (node.group_id) out.group_id = node.group_id;
  if (node.frozen) {
    out.frozen = true;
    if (node.frozen_by) out.frozen_by = node.frozen_by;
  }
  if (node.notes_count) out.notes_count = node.notes_count;
  if (node.pending_proposals) out.pending_proposals = node.pending_proposals;
  if (node.has_directives) out.has_directives = true;
  if (node.degraded) out.degraded = true;
  if (node.issues && node.issues.length > 0) out.issues = node.issues.slice(0, 5).map(compactIssue);
  if (node.outputs && node.outputs.length > 0) {
    out.outputs = node.outputs.map((output) => ({
      id: output.id,
      path: output.path,
      ...(output.caption ? { caption: truncate(output.caption, 160) } : {}),
      ...(output.pinned === true ? { pinned: true } : {}),
      ...(output.exists === false ? { exists: false } : {}),
      ...(typeof output.mtime === 'number' ? { mtime: output.mtime } : {}),
    }));
  }
  if (node.review) {
    out.review = {
      id: node.review.id,
      kind: node.review.kind,
      ...(node.review.verdict ? { verdict: node.review.verdict } : {}),
      text: truncate(node.review.text, 240),
      ts: node.review.ts,
    };
  }
  if (node.target_board) out.target_board = node.target_board;
  if (node.board_link) out.board_link = node.board_link;
  return out;
}

function compactEdges(edges: { id: string; from: string; to: string; label?: string; condition?: string; edge_type?: string }[]) {
  return edges.map((edge) => ({
    id: edge.id,
    from: edge.from,
    to: edge.to,
    ...(edge.label ? { label: edge.label } : {}),
    ...(edge.condition ? { condition: edge.condition } : {}),
    ...(edge.edge_type && edge.edge_type !== 'normal' ? { edge_type: edge.edge_type } : {}),
  }));
}

function compactBoardListing(board: {
  id: string;
  title: string;
  path: string;
  pinned: boolean;
  archived: boolean;
  node_count: number;
  done_count: number;
  paused: boolean;
  default?: boolean;
  updated_at?: number;
  error?: unknown;
}) {
  return {
    id: board.id,
    title: board.title,
    path: board.path,
    pinned: board.pinned,
    archived: board.archived,
    node_count: board.node_count,
    done_count: board.done_count,
    paused: board.paused,
    ...(board.default ? { default: true } : {}),
    ...(typeof board.updated_at === 'number' ? { updated_at: board.updated_at } : {}),
    ...(board.error ? { error: board.error } : {}),
  };
}

function compactDetail(detail: NodeDetail) {
  const maxBody = 64 * 1024;
  const rawBody = typeof detail.body === 'string' ? detail.body : '';
  const truncated = rawBody.length > maxBody;
  const body = truncated ? rawBody.slice(0, maxBody) : rawBody;
  const notes = detail.notes ?? [];
  const directives = detail.directives ?? [];
  const data = detail.frontmatter ?? null;
  return {
    board_id: detail.board_id,
    node: compactNode(detail.node),
    file_path: detail.file_path,
    frontmatter: data,
    body,
    body_start_line: detail.body_start_line,
    total_lines: detail.total_lines,
    ...(truncated ? { body_truncated: true, body_length: rawBody.length } : {}),
    ...(detail.raw === null ? { raw_missing: true } : {}),
    notes: notes.slice(-50).map((note) => {
      const summarized = summarizeNoteData(note.data);
      return {
        id: note.id,
        ts: note.ts,
        author: note.author,
        kind: note.kind,
        ...(note.verdict ? { verdict: note.verdict } : {}),
        text: truncate(note.text, 4000),
        ...(summarized !== undefined ? { data: summarized } : {}),
      };
    }),
    notes_total: notes.length,
    directives: directives.slice(-50).map((directive) => ({
      ...(directive.time ? { time: directive.time } : {}),
      ...(directive.author ? { author: directive.author } : {}),
      text: truncate(directive.text, 2000),
      line: directive.line,
    })),
    outputs: detail.node.outputs ?? [],
    issues: detail.node.issues ?? [],
  };
}


// ---------------------------------------------------------------------------
// Tool implementations
// ---------------------------------------------------------------------------

async function listBoardsTool(registry: WorkspaceRegistry, exec: any): Promise<string> {
  const { runtime, sessionId } = await resolveToolContext(registry, exec);
  const listing = await runtime.store.listBoards();
  const boards = [];
  for (const board of listing.boards) {
    let myRoles: string[] = [];
    let myCapabilities: Capability[] = [];
    try {
      const permissions = await runtime.store.getPermissions(board.id, sessionId);
      myRoles = permissions.roles ?? [];
      myCapabilities = permissions.capabilities ?? [];
    } catch {
      // Permissions are informational; a broken ACL must not hide the listing.
    }
    boards.push({
      ...compactBoardListing(board),
      ...(board.default ? { default: true } : {}),
      my_roles: myRoles,
      my_capabilities: myCapabilities,
    });
  }
  return safeStringify({
    ok: true,
    workspace: runtime.root,
    default_board: listing.default_board,
    boards,
    ...(listing.issues && listing.issues.length > 0 ? { issues: listing.issues } : {}),
  });
}

async function readTool(registry: WorkspaceRegistry, args: Record<string, any>, exec: any): Promise<string> {
  const viewRaw = typeof args.view === 'string' ? args.view.trim() : '';
  const view = viewRaw || 'summary';
  if (!['summary', 'subgraph', 'node_detail', 'layout', 'proposals', 'briefing'].includes(view)) {
    throw new ToolIssue('INVALID_ARGS', 'view 必须是 briefing / summary / subgraph / node_detail / layout / proposals');
  }
  const { runtime, actor } = await resolveToolContext(registry, exec);
  const boardId = await resolveBoard(runtime, args.board_id);

  if (view === 'briefing') {
    const snapshot = await runtime.store.getSnapshot(boardId, actor);
    const counts: Record<string, number> = {};
    for (const status of NODE_STATUSES) counts[status] = 0;
    for (const node of snapshot.nodes ?? []) counts[node.status] = (counts[node.status] ?? 0) + 1;
    const titleById = new Map((snapshot.nodes ?? []).map((node) => [node.id, node.title]));
    // `since_rev` is briefing-only; invalid values are ignored (never throw).
    const sinceRev =
      typeof args.since_rev === 'number' && Number.isFinite(args.since_rev) && args.since_rev >= 0
        ? Math.floor(args.since_rev)
        : undefined;
    const activity = await runtime.store.getBoardActivity(boardId, {
      limit: sinceRev === undefined ? BRIEFING_ACTIVITY_LIMIT : BRIEFING_SINCE_ACTIVITY_LIMIT,
      include_notes: true,
    });
    const activityEntries = activity?.entries ?? [];
    const recentActivity = activityEntries
      .slice(0, BRIEFING_ACTIVITY_LIMIT)
      .map((entry) => briefingActivityEntry(entry, titleById));
    const recentNotes = activityEntries
      .filter((entry) => entry.kind === 'note')
      .slice(0, BRIEFING_RECENT_NOTES)
      .map(briefingNoteEntry);
    return safeStringify({
      ok: true,
      board_id: snapshot.board.id,
      rev: snapshot.rev,
      workspace: snapshot.workspaceKey || runtime.root,
      board: {
        id: snapshot.board.id,
        title: snapshot.board.title,
        path: snapshot.board.path,
        paused: snapshot.paused,
      },
      paused: snapshot.paused,
      acl_mode: snapshot.acl_mode,
      my_roles: snapshot.my_roles ?? [],
      my_capabilities: snapshot.my_capabilities ?? [],
      progress: {
        total: (snapshot.nodes ?? []).length,
        done: counts.done ?? 0,
        counts,
      },
      groups: briefingGroups(snapshot),
      // Human constraints (sticky notes), what the board does without the
      // agent (automation) and child boards that need attention.
      ...briefingStickyNotes(snapshot),
      automation: briefingAutomation(snapshot),
      ...briefingBoardLinks(snapshot),
      ready: (snapshot.nodes ?? []).filter((node) => node.status === 'ready').map(briefingNode),
      running: (snapshot.nodes ?? []).filter((node) => node.status === 'running').map(briefingNode),
      blocked: (snapshot.nodes ?? []).filter((node) => node.status === 'blocked').map(briefingProblemNode),
      failed: (snapshot.nodes ?? []).filter((node) => node.status === 'failed').map(briefingProblemNode),
      waiting_review: (snapshot.nodes ?? []).filter((node) => node.status === 'waiting_review').map(briefingNode),
      pending_proposals: (snapshot.proposals ?? []).filter((proposal) => proposal.status === 'pending').length,
      pending_previews: (snapshot.previews ?? []).filter((preview) => preview.status === 'pending').length,
      alerts: (snapshot.alerts ?? []).length,
      ...(snapshot.graph_error ? { graph_error: snapshot.graph_error } : {}),
      recent_activity: recentActivity,
      recent_notes: recentNotes,
      ...(sinceRev === undefined
        ? {}
        : { changes_since_rev: briefingChangesSince(activityEntries, titleById, sinceRev, snapshot.rev) }),
    });
  }

  if (view === 'summary') {
    const listing = await runtime.store.listBoards();
    const snapshot = await runtime.store.getSnapshot(boardId, actor);
    return safeStringify({
      ok: true,
      workspace: runtime.root,
      board_id: snapshot.board.id,
      board: {
        id: snapshot.board.id,
        title: snapshot.board.title,
        path: snapshot.board.path,
        paused: snapshot.paused,
        pinned: snapshot.board.pinned,
        archived: snapshot.board.archived,
      },
      rev: snapshot.rev,
      acl_mode: snapshot.acl_mode,
      my_roles: snapshot.my_roles,
      my_capabilities: snapshot.my_capabilities,
      ...(snapshot.graph_error ? { graph_error: snapshot.graph_error } : {}),
      default_board: listing.default_board,
      boards: listing.boards.map((board) => ({
        ...compactBoardListing(board),
        ...(board.default ? { default: true } : {}),
      })),
      counts: {
        nodes: snapshot.nodes.length,
        edges: snapshot.edges.length,
        pending_proposals: (snapshot.proposals ?? []).filter((p) => p.status === 'pending').length,
        pending_previews: (snapshot.previews ?? []).filter((p) => p.status === 'pending').length,
        alerts: (snapshot.alerts ?? []).length,
      },
      nodes: snapshot.nodes.map(compactNode),
      edges: compactEdges(snapshot.edges),
      groups: compactGroups(snapshot),
      notes: compactStickyNotes(snapshot),
    });
  }

  if (view === 'subgraph') {
    const nodeId = typeof args.node_id === 'string' ? args.node_id.trim() : '';
    if (!nodeId) throw new ToolIssue('INVALID_ARGS', 'subgraph 视图需要 node_id');
    const depthRaw = Number(args.depth ?? 1);
    const depth = Number.isFinite(depthRaw) ? Math.min(3, Math.max(1, Math.floor(depthRaw))) : 1;
    const snapshot = await runtime.store.getSnapshot(boardId, actor);
    if (!snapshot.nodes.some((node) => node.id === nodeId)) {
      throw new ToolIssue('NODE_NOT_FOUND', `节点不存在：${nodeId}`);
    }
    const adjacency = new Map<string, Set<string>>();
    for (const edge of snapshot.edges) {
      if (!adjacency.has(edge.from)) adjacency.set(edge.from, new Set());
      if (!adjacency.has(edge.to)) adjacency.set(edge.to, new Set());
      adjacency.get(edge.from)!.add(edge.to);
      adjacency.get(edge.to)!.add(edge.from);
    }
    const selected = new Set<string>([nodeId]);
    let frontier: string[] = [nodeId];
    for (let step = 0; step < depth; step += 1) {
      const next: string[] = [];
      for (const current of frontier) {
        for (const neighbor of adjacency.get(current) ?? []) {
          if (!selected.has(neighbor)) {
            selected.add(neighbor);
            next.push(neighbor);
          }
        }
      }
      if (next.length === 0) break;
      frontier = next;
    }
    const nodes = snapshot.nodes.filter((node) => selected.has(node.id)).map(compactNode);
    const edges = compactEdges(
      snapshot.edges.filter((edge) => selected.has(edge.from) && selected.has(edge.to)),
    );
    const layout: Record<string, unknown> = {};
    for (const id of selected) layout[id] = snapshot.layout.nodes[id] ?? null;
    return safeStringify({
      ok: true,
      board_id: snapshot.board.id,
      rev: snapshot.rev,
      node_id: nodeId,
      depth,
      nodes,
      edges,
      layout,
    });
  }

  if (view === 'node_detail') {
    const nodeId = typeof args.node_id === 'string' ? args.node_id.trim() : '';
    if (!nodeId) throw new ToolIssue('INVALID_ARGS', 'node_detail 视图需要 node_id');
    const detail = await runtime.store.getNodeDetail(boardId, nodeId);
    // Direct upstream/downstream context is on by default; only an explicit
    // `include_neighbors: false` opts out (any other non-boolean value keeps it).
    const includeNeighbors = args.include_neighbors !== false;
    let neighbors: { upstream: unknown[]; downstream: unknown[] } | undefined;
    if (includeNeighbors) {
      const snapshot = await runtime.store.getSnapshot(boardId, actor);
      neighbors = buildNodeNeighbors(snapshot, nodeId);
    }
    return safeStringify({
      ok: true,
      ...compactDetail(detail),
      ...(neighbors ? { upstream: neighbors.upstream, downstream: neighbors.downstream } : {}),
    });
  }

  if (view === 'layout') {
    const snapshot = await runtime.store.getSnapshot(boardId, actor);
    return safeStringify({
      ok: true,
      board_id: snapshot.board.id,
      rev: snapshot.rev,
      layout: snapshot.layout,
    });
  }

  // proposals
  const snapshot = await runtime.store.getSnapshot(boardId, actor);
  return safeStringify({
    ok: true,
    board_id: snapshot.board.id,
    rev: snapshot.rev,
    pending_proposals: (snapshot.proposals ?? [])
      .filter((proposal) => proposal.status === 'pending')
      .map((proposal) => ({
        id: proposal.id,
        status: proposal.status,
        session_id: proposal.session_id,
        ...(proposal.session_title ? { session_title: proposal.session_title } : {}),
        created_at: proposal.created_at,
        reason: truncate(proposal.reason, 1000),
        ...(proposal.requested_scope ? { requested_scope: proposal.requested_scope } : {}),
        op_count: proposal.op_count,
        summary: truncate(proposal.summary, 1000),
      })),
    pending_previews: (snapshot.previews ?? [])
      .filter((preview) => preview.status === 'pending')
      .map((preview) => ({
        id: preview.id,
        ticket_id: preview.ticket_id,
        board_id: preview.board_id,
        session_id: preview.session_id,
        created_at: preview.created_at,
        ...(preview.description ? { description: truncate(preview.description, 600) } : {}),
        before_rev: preview.before_rev,
        files: (preview.files ?? []).map((file) => ({
          path: file.path,
          before_lines: countLines(file.before),
          after_lines: countLines(file.after),
        })),
      })),
    // Echo loop: what the human already decided (and why), so the model reads
    // `decision_reason` instead of re-submitting the same rejected change.
    recent_decisions: recentProposalDecisions(snapshot.proposals, 10),
    decisions_hint:
      'recent_decisions 为最近已决提议（最新在前，最多 10 条）；重试被拒绝的修改前先读 decision_reason（人类给出的原因），已批准的 applied_rev 可直接作为下一次 canvas_patch 的 base_rev。',
    alerts: snapshot.alerts ?? [],
  });
}

/**
 * Build the stale-`base_rev` CONFLICT enrichment: the same incremental window
 * as `canvas_read(view="briefing", since_rev=base_rev)` plus a one-line hint.
 * Runs only on conflict (two extra store reads), and swallows read failures so
 * an activity/read error can never replace the original CONFLICT response.
 */
async function conflictEnrichment(
  runtime: WorkspaceRuntime,
  boardId: string,
  actor: PatchActor,
  error: CanvasError,
  baseRev: number,
): Promise<ConflictContext | null> {
  try {
    const snapshot = await runtime.store.getSnapshot(boardId, actor);
    const activity = await runtime.store.getBoardActivity(boardId, {
      limit: BRIEFING_SINCE_ACTIVITY_LIMIT,
      include_notes: true,
    });
    const entries = activity?.entries ?? [];
    const currentRev = snapshot.rev;
    const titleById = new Map((snapshot.nodes ?? []).map((node) => [node.id, node.title]));
    const changes = briefingChangesSince(entries, titleById, baseRev, currentRev);
    const count =
      baseRev <= currentRev
        ? entries.filter(
            (entry) => entry.kind === 'change' && typeof entry.rev === 'number' && entry.rev > baseRev,
          ).length
        : 0;
    return buildConflictContext({ error, currentRev, baseRev, count, changes });
  } catch {
    // Keep the plain conflict shape rather than turning it into INTERNAL_ERROR.
    return null;
  }
}

async function patchTool(registry: WorkspaceRegistry, args: Record<string, any>, exec: any): Promise<string> {
  const { runtime, actor } = await resolveToolContext(registry, exec);
  const boardId = await resolveBoard(runtime, args.board_id);
  if (!Array.isArray(args.ops)) throw new ToolIssue('INVALID_OPS', 'ops 必须是数组');
  const opIssue = validateAgentOps(args.ops);
  if (opIssue) {
    if (opIssue.kind === 'INVALID_OPS') throw new ToolIssue('INVALID_OPS', opIssue.message);
    return safeStringify({ ok: false, applied: false, board_id: boardId, error: opIssue.error });
  }
  let baseRev: number | undefined;
  if (args.base_rev !== undefined && args.base_rev !== null) {
    if (typeof args.base_rev !== 'number' || !Number.isFinite(args.base_rev)) {
      throw new ToolIssue('INVALID_BASE_REV', 'base_rev 必须是数字');
    }
    baseRev = args.base_rev;
  }
  let autoLayout = false;
  if (args.auto_layout !== undefined && args.auto_layout !== null) {
    if (typeof args.auto_layout !== 'boolean') throw new ToolIssue('INVALID_ARGS', 'auto_layout 必须是布尔值');
    autoLayout = args.auto_layout;
  }
  const ticketId = typeof args.ticket_id === 'string' && args.ticket_id.trim() ? args.ticket_id.trim() : undefined;
  if (ticketId) await runtime.forceRefresh();
  let result: PatchResult & Partial<ConflictContext> = await runtime.store.patch(boardId, args.ops as CanvasOp[], {
    actor,
    ...(baseRev !== undefined ? { base_rev: baseRev } : {}),
    ...(ticketId ? { ticket_id: ticketId } : {}),
    ...(autoLayout ? { auto_layout: true } : {}),
  });
  if (!result.ok && result.error) {
    const enriched = enrichInvalidOpError(result.error, args.ops);
    if (enriched !== result.error) result = { ...result, error: enriched };
    // Permission denials get a ready-to-replay `canvas_propose` fallback while
    // keeping the original error object intact.
    result = decorateToolError(result, {
      tool: 'canvas_patch',
      boardId,
      ops: args.ops,
      ...(baseRev !== undefined ? { baseRev } : {}),
    });
    // A stale `base_rev` is recoverable: tell the model what changed since its
    // base and how to proceed. Only when the caller opted into rev checking —
    // conflicts without `base_rev` keep the exact old shape.
    if (result.error?.code === 'CONFLICT' && baseRev !== undefined) {
      const context = await conflictEnrichment(runtime, boardId, actor, result.error, baseRev);
      if (context) result = { ...result, ...context };
    }
  }
  runtime.syncWatchers();
  return safeStringify(result);
}

async function proposeTool(registry: WorkspaceRegistry, args: Record<string, any>, exec: any): Promise<string> {
  const { runtime, actor } = await resolveToolContext(registry, exec);
  const boardId = await resolveBoard(runtime, args.board_id);
  if (!Array.isArray(args.ops)) throw new ToolIssue('INVALID_OPS', 'ops 必须是数组');
  const opIssue = validateAgentOps(args.ops);
  if (opIssue) {
    if (opIssue.kind === 'INVALID_OPS') throw new ToolIssue('INVALID_OPS', opIssue.message);
    throw new ToolIssue('INVALID_OP', opIssue.error.message, opIssue.error.details);
  }
  const reason = typeof args.reason === 'string' ? args.reason.trim() : '';
  if (!reason) throw new ToolIssue('MISSING_REASON', '请填写提议理由 reason');
  const requestedScope =
    typeof args.requested_scope === 'string' && args.requested_scope.trim()
      ? args.requested_scope.trim()
      : undefined;
  let baseRev: number | undefined;
  if (args.base_rev !== undefined && args.base_rev !== null) {
    if (typeof args.base_rev !== 'number' || !Number.isFinite(args.base_rev)) {
      throw new ToolIssue('INVALID_BASE_REV', 'base_rev 必须是数字');
    }
    baseRev = args.base_rev;
  }
  const result: ProposeResult = await runtime.store.propose(
    boardId,
    {
      board_id: boardId,
      reason,
      ops: args.ops as CanvasOp[],
      ...(requestedScope ? { requested_scope: requestedScope } : {}),
      ...(baseRev !== undefined ? { base_rev: baseRev } : {}),
    },
    actor,
  );
  runtime.syncWatchers();
  if (!result.ok && result.error) {
    const enriched = enrichInvalidOpError(result.error, args.ops);
    return safeStringify({ ...result, error: enriched });
  }
  return safeStringify(result);
}

async function noteAppendTool(registry: WorkspaceRegistry, args: Record<string, any>, exec: any): Promise<string> {
  const { runtime, actor } = await resolveToolContext(registry, exec);
  const boardId = await resolveBoard(runtime, args.board_id);
  const nodeId = typeof args.node_id === 'string' ? args.node_id.trim() : '';
  if (!nodeId) throw new ToolIssue('MISSING_NODE_ID', '缺少 node_id');
  const text = typeof args.text === 'string' ? args.text : '';
  if (!text.trim()) throw new ToolIssue('MISSING_TEXT', '批注内容不能为空');
  let kind: 'comment' | 'qc' | 'instruction' | 'review' = 'review';
  if (args.kind !== undefined && args.kind !== null && args.kind !== '') {
    if (typeof args.kind !== 'string' || !['comment', 'qc', 'instruction', 'review'].includes(args.kind)) {
      throw new ToolIssue('INVALID_KIND', 'kind 必须是 comment / qc / instruction / review');
    }
    kind = args.kind as 'comment' | 'qc' | 'instruction' | 'review';
  }
  let verdict: 'pass' | 'fail' | 'info' | undefined;
  if (args.verdict !== undefined && args.verdict !== null && args.verdict !== '') {
    if (typeof args.verdict !== 'string' || !['pass', 'fail', 'info'].includes(args.verdict)) {
      throw new ToolIssue('INVALID_VERDICT', 'verdict 必须是 pass / fail / info');
    }
    verdict = args.verdict as 'pass' | 'fail' | 'info';
  }
  const result = await runtime.store.appendNote(
    boardId,
    {
      board_id: boardId,
      node_id: nodeId,
      kind,
      text,
      ...(verdict ? { verdict } : {}),
      ...(args.data !== undefined ? { data: args.data } : {}),
    },
    actor,
  );
  runtime.syncWatchers();
  return safeStringify(result);
}

async function layoutCheckTool(registry: WorkspaceRegistry, args: Record<string, any>, exec: any): Promise<string> {
  const { runtime, actor } = await resolveToolContext(registry, exec);
  const boardId = await resolveBoard(runtime, args.board_id);
  const snapshot = await runtime.store.getSnapshot(boardId, actor);
  const check: LayoutCheckResult = checkLayout(snapshot.graph, snapshot.layout);
  let suggestions: Record<string, { x: number; y: number }> = check.suggestions ?? {};
  const overlapCount = check.overlaps?.length ?? 0;
  const outOfBoundsCount = check.out_of_bounds?.length ?? 0;
  if (
    Object.keys(suggestions).length === 0 &&
    (overlapCount > 0 || outOfBoundsCount > 0) &&
    args.include_suggestions !== false
  ) {
    try {
      suggestions = await suggestLayout(snapshot.graph, snapshot.layout);
    } catch {
      suggestions = {};
    }
  }
  const limit = <T,>(items: T[] | undefined, max = 100): T[] => (items ?? []).slice(0, max);
  return safeStringify({
    ok: true,
    board_id: snapshot.board.id,
    rev: snapshot.rev,
    counts: {
      overlaps: overlapCount,
      out_of_bounds: outOfBoundsCount,
      crossings: check.crossings?.length ?? 0,
      dangling_edges: check.dangling_edges?.length ?? 0,
    },
    overlaps: limit(check.overlaps),
    out_of_bounds: limit(check.out_of_bounds),
    crossings: limit(check.crossings),
    dangling_edges: limit(check.dangling_edges),
    suggestions,
  });
}

async function createBoardTool(registry: WorkspaceRegistry, args: Record<string, any>, exec: any): Promise<string> {
  const { runtime, actor } = await resolveToolContext(registry, exec);
  if (args.title !== undefined && args.title !== null && typeof args.title !== 'string') {
    throw new ToolIssue('INVALID_ARGS', 'title 必须是字符串');
  }
  if (args.id !== undefined && args.id !== null && typeof args.id !== 'string') {
    throw new ToolIssue('INVALID_ARGS', 'id 必须是字符串');
  }
  if (args.template !== undefined && args.template !== null && args.template !== 'blank' && args.template !== 'pipeline') {
    throw new ToolIssue('INVALID_ARGS', 'template 必须是 blank 或 pipeline');
  }
  for (const key of ['groups', 'nodes', 'edges'] as const) {
    if (args[key] !== undefined && args[key] !== null && !Array.isArray(args[key])) {
      throw new ToolIssue('INVALID_ARGS', `${key} 必须是数组`);
    }
  }
  if (args.auto_layout !== undefined && args.auto_layout !== null && typeof args.auto_layout !== 'boolean') {
    throw new ToolIssue('INVALID_ARGS', 'auto_layout 必须是布尔值');
  }
  const input: BoardCreateRequest = {
    ...(typeof args.title === 'string' ? { title: args.title } : {}),
    ...(typeof args.id === 'string' ? { id: args.id } : {}),
    ...(args.template === 'blank' || args.template === 'pipeline' ? { template: args.template } : {}),
    ...(Array.isArray(args.groups) ? { groups: args.groups } : {}),
    ...(Array.isArray(args.nodes) ? { nodes: args.nodes } : {}),
    ...(Array.isArray(args.edges) ? { edges: args.edges } : {}),
    ...(typeof args.auto_layout === 'boolean' ? { auto_layout: args.auto_layout } : {}),
  };
  const result = await runtime.store.createBoardForAgent(input, actor);
  runtime.syncWatchers();
  if (!result.ok || !result.board) {
    return safeStringify({ ok: false, error: result.error ?? { code: 'INTERNAL_ERROR', message: '创建画板失败' } });
  }
  const snapshot = await runtime.store.getSnapshot(result.board.id, actor);
  return safeStringify({
    ok: true,
    board: result.board,
    rev: snapshot.rev,
    auto_layout: result.auto_layout === true,
    counts: {
      nodes: snapshot.nodes.length,
      edges: snapshot.edges.length,
      groups: (snapshot.layout.groups ?? []).length,
    },
    groups: compactGroups(snapshot),
    nodes: snapshot.nodes.map((node) => ({
      id: node.id,
      title: node.title,
      kind: node.kind,
      status: node.status,
      owner_session: node.owner_session ?? null,
      group_id: node.group_id ?? null,
    })),
    edges: compactEdges(snapshot.edges),
  });
}

async function autoLayoutTool(registry: WorkspaceRegistry, args: Record<string, any>, exec: any): Promise<string> {
  const { runtime, actor } = await resolveToolContext(registry, exec);
  const boardId = await resolveBoard(runtime, args.board_id);
  let direction: 'RIGHT' | 'DOWN' = 'RIGHT';
  if (args.direction !== undefined && args.direction !== null) {
    if (args.direction !== 'RIGHT' && args.direction !== 'DOWN') {
      throw new ToolIssue('INVALID_ARGS', 'direction 必须是 RIGHT 或 DOWN');
    }
    direction = args.direction;
  }
  let baseRev: number | undefined;
  if (args.base_rev !== undefined && args.base_rev !== null) {
    if (typeof args.base_rev !== 'number' || !Number.isFinite(args.base_rev)) {
      throw new ToolIssue('INVALID_BASE_REV', 'base_rev 必须是数字');
    }
    baseRev = args.base_rev;
  }
  const result = await runtime.store.autoLayout(
    boardId,
    { direction, ...(baseRev !== undefined ? { base_rev: baseRev } : {}) },
    actor,
  );
  runtime.syncWatchers();
  if (!result.ok) return safeStringify(result);
  const snapshot = await runtime.store.getSnapshot(boardId, actor);
  const check = checkLayout(snapshot.graph, snapshot.layout);
  return safeStringify({
    ...result,
    board_id: boardId,
    layout_check: {
      overlaps: check.overlaps?.length ?? 0,
      out_of_bounds: check.out_of_bounds?.length ?? 0,
      crossings: check.crossings?.length ?? 0,
      dangling_edges: check.dangling_edges?.length ?? 0,
    },
    counts: {
      nodes: snapshot.nodes.length,
      edges: snapshot.edges.length,
      groups: (snapshot.layout.groups ?? []).length,
    },
  });
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

const EMPTY_OBJECT = { type: 'object', properties: {}, additionalProperties: false };

const READ_PARAMS = {
  type: 'object',
  properties: {
    view: {
      type: 'string',
      enum: ['briefing', 'summary', 'subgraph', 'node_detail', 'layout', 'proposals'],
      description:
        '视图：briefing=态势简报（进度、groups 阶段进度 id/label/done/total、sticky_notes 人类便签（最多 10 条，超出以 sticky_notes_truncated 给出条数）、automation 自动推进与生效规则（auto_advance / active_rules_count / rules：on + notify）、board_links 需关注的子画板（missing 或 blocked>0 或 waiting_review>0，最多 10 个）、可执行 ready、running 进行中节点（含 owner_session/summary/next_action）、阻塞/失败原因+交接字段 blocker_reason/next_action、待审批门、待审提议/预览数、最近 10 条变更 recent_activity、最近 5 条人类批注/评审结论 recent_notes；传 since_rev 时另返回 changes_since_rev 增量）；summary=紧凑拓扑（节点/边/分组进度/便签，无坐标）；subgraph=某节点邻域（需 node_id/depth）；node_detail=节点正文+批注/产出清单（需 node_id）；layout=坐标与分组；proposals=待审提议与预览，并含 recent_decisions（最近已决提议：decision_reason / applied_rev）与 decisions_hint',
    },
    board_id: { type: 'string', description: '画板 id；省略则使用默认画板' },
    node_id: { type: 'string', description: 'subgraph / node_detail 视图必填' },
    depth: { type: 'number', description: 'subgraph 视图的邻居层数（1-3，默认 1）' },
    include_neighbors: {
      type: 'boolean',
      description: 'node_detail 是否附带直接上下游上下文，默认 true；设为 false 可精简输出',
    },
    since_rev: {
      type: 'integer',
      minimum: 0,
      description:
        '仅 briefing：返回自该 rev 以来的变更（changes_since_rev：ops_summary 最近 50 条、涉及 node_ids、新批注最多 20 条；活动窗口（最近 200 条）已滚过锚点时返回 truncated=true 与 hint，此时以完整 briefing 为准）；配合上次读到的 rev 使用，其它视图忽略；超出当前 rev 时返回空结构',
    },
  },
  required: ['view'],
  additionalProperties: false,
};

const PATCH_PARAMS = {
  type: 'object',
  properties: {
    board_id: { type: 'string', description: '画板 id；省略则使用默认画板' },
    base_rev: { type: 'number', description: '读取时的画板 rev；不一致会返回 CONFLICT 错误' },
    ops: {
      type: 'array',
      items: AGENT_OPS_ITEMS_SCHEMA,
      description:
        `声明式操作数组（CanvasOp）。items.description 以紧凑记法列出 22 种高频操作及字段：${AGENT_OP_NAMES.join(' / ')}；冻结/解冻仅人类可在画布上操作，不提供给 Agent 工具。`,
    },
    ticket_id: { type: 'string', description: '人类指派签发的一次性票据 id；修改必须落在票据范围内' },
    auto_layout: {
      type: 'boolean',
      description: '为 true 时在本次 patch 提交内按分组复合 ELK 自动排版整板（需要 layout.write；批量增删节点/连线后推荐；带 ticket_id 时不可用，请改用 canvas_auto_layout）',
    },
  },
  required: ['ops'],
  additionalProperties: false,
};

const PROPOSE_PARAMS = {
  type: 'object',
  properties: {
    board_id: { type: 'string', description: '画板 id；省略则使用默认画板' },
    reason: { type: 'string', description: '为什么提议这些修改（给人类审批时阅读）' },
    requested_scope: { type: 'string', description: '期望的授权范围（可选，如 group:grp_stage1 / node:x）' },
    ops: {
      type: 'array',
      items: AGENT_OPS_ITEMS_SCHEMA,
      description: '同 canvas_patch 的 ops 数组（items.description 以紧凑记法列出 22 种高频操作结构）',
    },
    base_rev: { type: 'number', description: '读取时的画板 rev（可选）' },
  },
  required: ['reason', 'ops'],
  additionalProperties: false,
};

const NOTE_PARAMS = {
  type: 'object',
  properties: {
    board_id: { type: 'string', description: '画板 id；省略则使用默认画板' },
    node_id: { type: 'string', description: '节点 id' },
    text: { type: 'string', description: '批注 / 评审结论正文' },
    kind: {
      type: 'string',
      enum: ['comment', 'review', 'qc', 'instruction'],
      description: '批注类型，默认 review',
    },
    verdict: { type: 'string', enum: ['pass', 'fail', 'info'], description: '评审结论（可选）' },
    data: { type: 'object', additionalProperties: true, description: '附加结构化数据（可选，避免大对象/图片 base64）' },
  },
  required: ['node_id', 'text'],
  additionalProperties: false,
};

const LAYOUT_PARAMS = {
  type: 'object',
  properties: {
    board_id: { type: 'string', description: '画板 id；省略则使用默认画板' },
    include_suggestions: {
      type: 'boolean',
      description: '是否在存在重叠/越界时计算建议坐标（默认 true）',
    },
  },
  additionalProperties: false,
};

function makeTool(
  name: string,
  description: string,
  parameters: unknown,
  run: (args: Record<string, any>, exec: any) => Promise<string>,
): unknown {
  return {
    name,
    description,
    parameters,
    output: {
      schema: { type: 'string' },
      render: (_args: unknown, value: unknown) => [
        { type: 'text', text: typeof value === 'string' ? value : safeStringify(value) },
      ],
    },
    async execute(args: unknown, exec: any): Promise<string> {
      try {
        const normalized: Record<string, any> = isRecord(args) ? args : {};
        const value = await run(normalized, exec);
        return typeof value === 'string' ? value : safeStringify(value);
      } catch (error) {
        return errorText(error);
      }
    },
  };
}

/**
 * Register the canvas agent tools on the adapter's `tools` service.
 * Returns a combined disposer; individual registration failures are logged and
 * skipped so a partially available host still gets the remaining tools.
 */
export function registerAgentTools(deps: {
  adapter: HostAdapter;
  registry: WorkspaceRegistry;
  logger: HostLoggerLike;
}): () => void {
  const { adapter, registry, logger } = deps;
  const definitions: { name: string; definition: unknown }[] = [
    {
      name: 'canvas_list_boards',
      definition: makeTool(
        'canvas_list_boards',
        '列出当前工作区的协作画布（id、标题、进度、暂停、默认画板）及当前会话在每个画板的角色/能力。协作闭环：canvas_list_boards → canvas_read(view="briefing") 看态势或 view="summary" 看拓扑 → 改动前用 node_detail 读目标节点 → canvas_patch 更新状态/摘要/产出（或 canvas_note_append 追加评审结论）→ 结构修改无权限时用 canvas_propose；工作区还没有画板时可用 canvas_create_board 建板。',
        EMPTY_OBJECT,
        (_args, exec) => listBoardsTool(registry, exec),
      ),
    },
    {
      name: 'canvas_read',
      definition: makeTool(
        'canvas_read',
        '分层读取协作画布（避免上下文爆炸）；先用 canvas_list_boards 确认画板，读取后按需用 canvas_patch / canvas_note_append / canvas_propose：view=briefing 返回行动导向态势简报（进度、groups 阶段进度摘要 id/label/done/total（与 BRIEFING.md 一致）、sticky_notes 便签（人类约束，id/text/color，最多 10 条，超出以 sticky_notes_truncated 计数）、automation 自动流转（auto_advance / active_rules_count / rules 的 on+notify，仅生效规则）、board_links 需关注的子画板（missing 或 blocked>0 或 waiting_review>0）、ready 可执行节点含 owner_session、running 进行中节点含 owner_session/summary/next_action、阻塞/失败原因与交接字段 blocker_reason/next_action、waiting_review 待审批门、待审提议/预览数、最近 10 条 ops.jsonl 变更摘要与最近 5 条人类批注/评审 recent_notes；可传 since_rev 只取 changes_since_rev 增量（自该 rev 以来的变更 ops_summary、涉及 node_ids 与新批注，最多 50/20 条；窗口滚过锚点时带 truncated=true 与 hint，此时改用完整 briefing）；blocker_reason/next_action 可通过 canvas_patch 的 add_node/update_node 写入）；view=summary 返回紧凑拓扑、分组进度（id/label/collapsed/frozen/member_count/done_count）与便签（id/text），不含坐标与正文；subgraph 节点邻域；node_detail 读取节点正文/front matter/批注/指令/产出（修改前先读它），默认附带直接上下游上下文 upstream/downstream（include_neighbors=false 可精简）；layout 返回坐标/分组；proposals 返回待审提议与预览并附 recent_decisions（最近已决提议的 decision_reason/applied_rev）与 decisions_hint。先 briefing/summary 定位，再按需 node_detail。',
        READ_PARAMS,
        (args, exec) => readTool(registry, args, exec),
      ),
    },
    {
      name: 'canvas_create_board',
      definition: makeTool(
        'canvas_create_board',
        '用 canvas_create_board 创建项目工作流画板（新建前可先 canvas_list_boards 查看）：可用 template=pipeline（规划→执行→验收 3 节点起步）或直接传入 groups / nodes / edges 一次创建初始工作流，默认自动分组复合排版（auto_layout=true）。工作区尚无画板时任何会话可直接创建；已有画板时当前会话需具备 topology.write（open 模式自动具备，或由人类角色/授权），否则会被拒绝并提示改用 canvas_propose 或请人类创建/授权。',
        CREATE_PARAMS,
        (args, exec) => createBoardTool(registry, args, exec),
      ),
    },
    {
      name: 'canvas_patch',
      definition: makeTool(
        'canvas_patch',
        `用声明式操作修改协作画布（节点属性/正文/交接字段 blocker_reason/next_action、连线、分组、布局、便签、产出物、指令、审批门、画板标题/暂停）。ops.items 用 op.enum + 紧凑字段记法（? 表示可选）列出 22 种高频操作：${AGENT_OP_NAMES.join(' / ')}；结构不合法会返回 INVALID_OP 并在 error.details 给出 op_index / expected_fields / field_hints。缺少直接写入权限时返回 FORBIDDEN，并附带 hint 与 fallback（可直接复用为 canvas_propose 的参数）。必须带 base_rev 做并发校验（带 base_rev 的写入遇到 CONFLICT 时保留原 error 并附 changes_since_rev 与 hint，可据此以新 base_rev 重试或先用 canvas_read(view="briefing") 复核）；批量增删节点/连线后建议传 auto_layout=true（或随后调用 canvas_auto_layout）自动整理整板；带 ticket_id 时修改必须严格落在票据范围且不能同时自动排版。不要直接编辑节点的 .md 文件；冻结/解冻仅由人类在画布上操作。`,
        PATCH_PARAMS,
        (args, exec) => patchTool(registry, args, exec),
      ),
    },
    {
      name: 'canvas_auto_layout',
      definition: makeTool(
        'canvas_auto_layout',
        '对整张画板执行确定性的分组复合 ELK 自动排版：组内排布 → 计算分组包围盒 → 组间排列，保证节点位于所属分组内且不重叠；返回 PatchResult 与 layout_check（overlaps/out_of_bounds/crossings/dangling_edges）。需要 layout.write 权限，遵守冻结与并发 base_rev（冲突返回 CONFLICT）；适合在 canvas_patch 批量增删节点/连线之后一步整理（也可直接在 canvas_patch 传 auto_layout=true），整理后用 canvas_layout_check 复核。',
        AUTO_LAYOUT_PARAMS,
        (args, exec) => autoLayoutTool(registry, args, exec),
      ),
    },
    {
      name: 'canvas_propose',
      definition: makeTool(
        'canvas_propose',
        `提交一组带理由的变更提议，等待人类在画布上审批（once / grant / reject）。只读会话也可使用；当缺少 topology.write 或希望人类先确认较大结构改动时，用它代替 canvas_patch。ops 使用与 canvas_patch 完全相同的 ops.items 紧凑结构（22 种高频操作：${AGENT_OP_NAMES.join(' / ')}），结构不合法同样返回 INVALID_OP 与字段提示。`,
        PROPOSE_PARAMS,
        (args, exec) => proposeTool(registry, args, exec),
      ),
    },
    {
      name: 'canvas_note_append',
      definition: makeTool(
        'canvas_note_append',
        '向节点追加侧车批注 / 评审结论（nodes/<id>.notes.jsonl）。kind=comment/qc/instruction/review，verdict=pass/fail/info（review/qc 或带 verdict 需要 review.write）。标准闭环：读取节点并检查后，用本工具写评审结论，再用 canvas_patch 更新节点状态/摘要或让自动流转接手。',
        NOTE_PARAMS,
        (args, exec) => noteAppendTool(registry, args, exec),
      ),
    },
    {
      name: 'canvas_layout_check',
      definition: makeTool(
        'canvas_layout_check',
        '纯计算几何体检：返回重叠节点对、越出分组的节点、交叉边、悬空边及建议坐标（suggestions），供排版前后校验，无需无头浏览器；发现重叠/越界并需要自动整理时调用 canvas_auto_layout。',
        LAYOUT_PARAMS,
        (args, exec) => layoutCheckTool(registry, args, exec),
      ),
    },
  ];

  const disposers: (() => void)[] = [];
  const registered: string[] = [];
  for (const entry of definitions) {
    const result = adapter.registerTool(entry.definition);
    if (result.ok) {
      disposers.push(result.dispose);
      registered.push(entry.name);
    } else {
      logger.warn(`Agent 工具 ${entry.name} 注册失败：${result.error ?? '未知错误'}`);
    }
  }
  if (registered.length > 0) logger.info(`已注册 Agent 工具：${registered.join(', ')}`);
  return () => {
    for (const dispose of disposers.splice(0).reverse()) {
      try {
        dispose();
      } catch (error) {
        logger.warn(`释放 Agent 工具失败：${errorMessage(error)}`);
      }
    }
  };
}

export { TOOL_NAMES };
