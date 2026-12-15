/**
 * tools.ts — the six `canvas_*` agent tools.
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
  checkLayout,
  suggestLayout,
  type CanvasOp,
  type Capability,
  type LayoutCheckResult,
  type NodeDetail,
  type NodeSummary,
  type PatchActor,
  type PatchResult,
  type ProposeResult,
  type ReferenceSpec,
  type CanvasError,
} from '@dsh-weaveflow/core';

import {
  canonicalizePath,
  errorMessage,
  isRecord,
  type HostAdapter,
  type HostLoggerLike,
} from './host-adapter.js';
import type { WorkspaceRegistry, WorkspaceRuntime } from './workspaces.js';

const TOOL_NAMES = [
  'canvas_list_boards',
  'canvas_read',
  'canvas_patch',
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
  if (!['summary', 'subgraph', 'node_detail', 'layout', 'proposals'].includes(view)) {
    throw new ToolIssue('INVALID_ARGS', 'view 必须是 summary / subgraph / node_detail / layout / proposals');
  }
  const { runtime, actor } = await resolveToolContext(registry, exec);
  const boardId = await resolveBoard(runtime, args.board_id);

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
    return safeStringify({ ok: true, ...compactDetail(detail) });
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
    alerts: snapshot.alerts ?? [],
  });
}

async function patchTool(registry: WorkspaceRegistry, args: Record<string, any>, exec: any): Promise<string> {
  const { runtime, actor } = await resolveToolContext(registry, exec);
  const boardId = await resolveBoard(runtime, args.board_id);
  if (!Array.isArray(args.ops)) throw new ToolIssue('INVALID_OPS', 'ops 必须是数组');
  for (const op of args.ops) {
    if (!isRecord(op) || typeof op.op !== 'string') {
      throw new ToolIssue('INVALID_OPS', '每个操作必须是带 op 字段的对象');
    }
  }
  let baseRev: number | undefined;
  if (args.base_rev !== undefined && args.base_rev !== null) {
    if (typeof args.base_rev !== 'number' || !Number.isFinite(args.base_rev)) {
      throw new ToolIssue('INVALID_BASE_REV', 'base_rev 必须是数字');
    }
    baseRev = args.base_rev;
  }
  const ticketId = typeof args.ticket_id === 'string' && args.ticket_id.trim() ? args.ticket_id.trim() : undefined;
  if (ticketId) await runtime.forceRefresh();
  const result: PatchResult = await runtime.store.patch(boardId, args.ops as CanvasOp[], {
    actor,
    ...(baseRev !== undefined ? { base_rev: baseRev } : {}),
    ...(ticketId ? { ticket_id: ticketId } : {}),
  });
  runtime.syncWatchers();
  return safeStringify(result);
}

async function proposeTool(registry: WorkspaceRegistry, args: Record<string, any>, exec: any): Promise<string> {
  const { runtime, actor } = await resolveToolContext(registry, exec);
  const boardId = await resolveBoard(runtime, args.board_id);
  if (!Array.isArray(args.ops)) throw new ToolIssue('INVALID_OPS', 'ops 必须是数组');
  for (const op of args.ops) {
    if (!isRecord(op) || typeof op.op !== 'string') {
      throw new ToolIssue('INVALID_OPS', '每个操作必须是带 op 字段的对象');
    }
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

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

const EMPTY_OBJECT = { type: 'object', properties: {}, additionalProperties: false };

const READ_PARAMS = {
  type: 'object',
  properties: {
    view: {
      type: 'string',
      enum: ['summary', 'subgraph', 'node_detail', 'layout', 'proposals'],
      description:
        '视图：summary=画板+节点/边拓扑；subgraph=某节点邻域（需 node_id/depth）；node_detail=节点正文+批注+产出清单（需 node_id）；layout=坐标与分组；proposals=待审提议与预览',
    },
    board_id: { type: 'string', description: '画板 id；省略则使用默认画板' },
    node_id: { type: 'string', description: 'subgraph / node_detail 视图必填' },
    depth: { type: 'number', description: 'subgraph 视图的邻居层数（1-3，默认 1）' },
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
      items: { type: 'object', additionalProperties: true },
      description:
        '声明式操作数组（CanvasOp）。常用：add_node / update_node / update_node_body / replace_node_lines / remove_node / add_edge / update_edge / set_node_layout / add_group / set_frozen / attach_artifact / gate_decision / append_directive 等',
    },
    ticket_id: { type: 'string', description: '人类指派签发的一次性票据 id；修改必须落在票据范围内' },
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
      items: { type: 'object', additionalProperties: true },
      description: '同 canvas_patch 的 ops 数组',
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
        '列出当前工作区的协作画布：画板 id、标题、节点进度、是否暂停、默认画板，以及当前会话在每个画板的角色与能力。',
        EMPTY_OBJECT,
        (_args, exec) => listBoardsTool(registry, exec),
      ),
    },
    {
      name: 'canvas_read',
      definition: makeTool(
        'canvas_read',
        '读取协作画布（分层视图，避免上下文爆炸）：view=summary 返回画板拓扑（节点/边，不含图片二进制）；subgraph 返回某节点 depth 层邻域；node_detail 返回节点正文、front matter、批注、指令与产出图元数据；layout 返回坐标/分组；proposals 返回待审提议与预览。修改前先用 node_detail 读取目标节点完整正文。',
        READ_PARAMS,
        (args, exec) => readTool(registry, args, exec),
      ),
    },
    {
      name: 'canvas_patch',
      definition: makeTool(
        'canvas_patch',
        '用声明式操作修改协作画布（节点、正文、边、布局、状态、产出图、审批门等）。必须带 base_rev 做并发校验；Git 式返回 PatchResult（含 error / out_of_scope / ticket）。若人类在画布上指派了任务，会带 ticket_id，修改必须严格落在票据范围内；越界操作会被拆出为待审 Proposal。不要直接编辑画板节点的 .md 文件。',
        PATCH_PARAMS,
        (args, exec) => patchTool(registry, args, exec),
      ),
    },
    {
      name: 'canvas_propose',
      definition: makeTool(
        'canvas_propose',
        '提交一组带理由的变更提议，等待人类在画布上批准（once / grant / reject）。只读会话也可调用；适用于需要人类审批的较大改动。',
        PROPOSE_PARAMS,
        (args, exec) => proposeTool(registry, args, exec),
      ),
    },
    {
      name: 'canvas_note_append',
      definition: makeTool(
        'canvas_note_append',
        '向节点追加结构化批注 / 评审结论（写入 nodes/<id>.notes.jsonl 侧车文件）。kind 可为 comment / review / qc / instruction；verdict 可为 pass / fail / info。',
        NOTE_PARAMS,
        (args, exec) => noteAppendTool(registry, args, exec),
      ),
    },
    {
      name: 'canvas_layout_check',
      definition: makeTool(
        'canvas_layout_check',
        '纯计算几何体检：返回重叠节点对、越出分组的节点、交叉边、悬空边及建议坐标（suggestions），供绘图 agent 调整布局，无需无头浏览器。',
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
