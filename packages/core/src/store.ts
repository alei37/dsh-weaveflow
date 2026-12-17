/**
 * WorkspaceStore — the single-writer, crash-safe, permission-aware board
 * engine behind the collaboration canvas. It owns:
 *
 *   -.dsh-canvas/index.yaml, roles.yaml, tickets.json, proposals.json, alerts.json
 *   - workflows/<board>/BOARD.md, layout.json, acl.yaml, ops.jsonl
 *   - workflows/<board>/nodes/<id>.md, nodes/<id>.notes.jsonl
 *
 * All public mutations are serialized through one queue. Every write is
 * atomic (tmp + fsync + rename). Markdown is patched losslessly; geometry is
 * only ever written to layout.json. Reads heal layout.json (backup + rebuild)
 * and keep the last good graph when BOARD.md is malformed.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  API_PREFIX,
  BRIEFING_REL,
  CANVAS_DIR,
  GRAPH_END,
  GRAPH_START,
  LAYOUT_SCHEMA_VERSION,
  type AclConfig,
  type ActivityActor,
  type ActivityEntry,
  type ActivitySource,
  type Alert,
  type ArtifactInput,
  type AssignResult,
  type AutomationRule,
  type BoardActivityResult,
  type BoardCreateRequest,
  type BoardCreateResult,
  type BoardGraph,
  type BoardIndex,
  type BoardLinkInfo,
  type BoardListing,
  type BoardMeta,
  type BoardSnapshot,
  type CanvasError,
  type CanvasEvent,
  type CanvasOp,
  type Capability,
  type Directive,
  type EdgeType,
  type FileSnapshot,
  type Grant,
  type GraphEdge,
  type GraphNode,
  type GroupLayout,
  type LayoutData,
  type MarkdownFileListing,
  type NodeDetail,
  type NodeFrontmatter,
  type NodeKind,
  type NodeLayout,
  type NodeStatus,
  type NodeSummary,
  type NoteAppendRequest,
  type NoteEntry,
  type OutputArtifact,
  type ParseIssue,
  type ParsedNode,
  type PatchActor,
  type PatchEffects,
  type PatchOptions,
  type PatchResult,
  type Preview,
  type PreviewDecisionResult,
  type PreviewVisual,
  type Proposal,
  type ProposalDecisionResult,
  type ProposalSummary,
  type ProposeRequest,
  type ProposeResult,
  type ReferenceContext,
  type ReferenceSpec,
  type RolesConfig,
  type StickyNote,
  type Ticket,
  type TicketInput,
  type TicketTarget,
  type UndoRedoResult,
  isEdgeType,
  isNodeKind,
  isNodeStatus,
  assetUrl,
} from './protocol';
import {
  appendDirective,
  appendNoteJsonl,
  asOptionalText,
  createNodeMarkdown,
  extractGraphBlock,
  hashLines,
  lineCount,
  parseNodeMarkdown,
  parseNotesJsonl,
  patchFrontMatter,
  replaceBody,
  replaceGraphBlock,
  replaceLines,
  renderGraphBlock,
  renderNewBoardMd,
  selectLines,
  sha256Hex,
  setNodeTitle,
  splitFrontMatter,
  splitLines,
  type AssetResolver,
} from './md-codec';
import {
  DEFAULT_GROUP_HEIGHT,
  DEFAULT_GROUP_WIDTH,
  DEFAULT_NODE_HEIGHT,
  DEFAULT_NODE_WIDTH,
  DEFAULT_STICKY_HEIGHT,
  DEFAULT_STICKY_WIDTH,
  clone,
  defaultBoardAcl,
  defaultRolesConfig,
  emptyLayout,
  isRecord,
  isValidScope,
  normalizeAcl,
  normalizeBoardId,
  normalizeBoardIndex,
  normalizeGrant,
  normalizeLayout,
  normalizeNodeId,
  normalizeRoles,
  parseAclYaml,
  parseBoardIndexYaml,
  parseLayoutJson,
  parseRolesYaml,
  reconcileLayoutWithGraph,
  renderAclYaml,
  renderBoardIndexYaml,
  renderLayoutJson,
  renderRolesYaml,
  slugify,
} from './schema';
import {
  can,
  canAny,
  describeOp,
  enrichPermissionTarget,
  isFrozenTarget,
  rolesOfSession,
  sessionCapabilities,
  type OpPermission,
  type PermissionQuery,
  type PermissionTarget,
} from './permissions';
import { TicketStore, splitOpsByTicket } from './tickets';
import { computeAutoLayout, fallbackGridLayout } from './layout';
import { computeBoardLayout } from './arrange';
import { checkLayout } from './layout-check';
import { toJsonCanvas } from './canvas-export';

// ---------------------------------------------------------------------------
// Public option types
// ---------------------------------------------------------------------------

export interface WorkspaceStoreOptions {
  /** Canonical absolute workspace root. */
  root: string;
  now?: () => Date;
  notifySession?: (sessionId: string, text: string) => Promise<void> | void;
  onChange?: (event: CanvasEvent) => void;
  logger?: {
    info?: (...args: unknown[]) => void;
    warn?: (...args: unknown[]) => void;
    error?: (...args: unknown[]) => void;
  };
  exportJsonCanvas?: boolean;
  assetRoots?: string[];
  roleTemplates?: RolesConfig;
}

export interface WorkspaceStoreBoardCounts {
  total: number;
  done: number;
  ready: number;
  running: number;
  waiting_review: number;
  blocked: number;
  failed: number;
}

// ---------------------------------------------------------------------------
// Internal types
// ---------------------------------------------------------------------------

const INDEX_REL = `${CANVAS_DIR}/index.yaml`;
const ROLES_REL = `${CANVAS_DIR}/roles.yaml`;
const TICKETS_REL = `${CANVAS_DIR}/tickets.json`;
const PROPOSALS_REL = `${CANVAS_DIR}/proposals.json`;
const ALERTS_REL = `${CANVAS_DIR}/alerts.json`;

const ALL_CAPABILITIES: Capability[] = [
  'read',
  'propose',
  'topology.write',
  'layout.write',
  'content.write',
  'runtime.write',
  'runtime.report',
  'review.write',
  'admin',
];

type HistorySource = ActivitySource;

interface HistoryRecord {
  id: string;
  rev: number;
  ts: string;
  actor: PatchActor;
  source: HistorySource;
  ops?: CanvasOp[];
  changes?: string[];
  ticket_id?: string;
  undoable: boolean;
  before?: Record<string, string | null>;
  after?: Record<string, string | null>;
  undo_of?: string;
}

interface InternalAlert extends Alert {
  previous_content?: string | null;
}

interface NodeRuntime {
  id: string;
  sourceRaw: string;
  sourceRel: string;
  internal: boolean;
  exists: boolean;
  absPath: string;
  raw: string | null;
  parsed: ParsedNode | null;
  fileIssues: ParseIssue[];
  outputs: OutputArtifact[];
  notes: NoteEntry[];
}

interface BoardState {
  meta: BoardMeta;
  boardDirRel: string;
  boardMdRel: string;
  layoutRel: string;
  aclRel: string;
  opsRel: string;
  automationRel: string;
  boardMd: string | null;
  graph: BoardGraph;
  graphError: ParseIssue | null;
  graphIssues: ParseIssue[];
  layout: LayoutData;
  layoutRecovered: boolean;
  acl: AclConfig;
  roles: RolesConfig;
  nodes: Map<string, NodeRuntime>;
  edges: GraphEdge[];
  rev: number;
  stamps: Map<string, string>;
  proposals: Proposal[];
  undoStack: HistoryRecord[];
  redoStack: HistoryRecord[];
  automationState: { notified: Record<string, string> };
  boardTitle: string;
  lastUpdatedAt: number;
  dirExists: boolean;
}

interface VirtualNode {
  id: string;
  sourceRaw: string;
  sourceRel: string;
  internal: boolean;
  exists: boolean;
  raw: string | null;
  parsed: ParsedNode | null;
  outputs: OutputArtifact[];
  notes: NoteEntry[];
}

interface VirtualContext {
  state: BoardState;
  graph: BoardGraph;
  layout: LayoutData;
  boardMd: string | null;
  boardTitle: string;
  nodes: Map<string, VirtualNode>;
  writes: Map<string, string | null>;
  boardDirty: boolean;
  layoutDirty: boolean;
  titleChanged?: string;
  changes: string[];
  nextRev: number;
  touchedNodeIds: Set<string>;
  touchedEdgeIds: Set<string>;
  touchedGroupIds: Set<string>;
  touchedStickyIds: Set<string>;
}

class OpError extends Error {
  code: string;
  details?: Record<string, unknown>;
  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'OpError';
    this.code = code;
    this.details = details;
  }
}

const NODE_KIND_SET = new Set<string>(['step', 'gate', 'group_ref', 'board_link', 'note', 'reference', 'artifact']);

const KNOWN_OPS = new Set<string>([
  'add_node',
  'remove_node',
  'update_node',
  'update_node_body',
  'replace_node_lines',
  'add_edge',
  'update_edge',
  'remove_edge',
  'set_board_title',
  'set_paused',
  'set_automation',
  'set_node_layout',
  'set_layout',
  'add_group',
  'update_group',
  'remove_group',
  'add_sticky',
  'update_sticky',
  'remove_sticky',
  'set_frozen',
  'attach_artifact',
  'detach_artifact',
  'pin_artifact',
  'append_directive',
  'gate_decision',
  'relink_source',
]);

const GRAPH_TOUCHING_OPS = new Set<string>([
  'add_node',
  'remove_node',
  'add_edge',
  'update_edge',
  'remove_edge',
  'set_board_title',
  'set_paused',
  'set_automation',
  'relink_source',
]);

let randomCounter = 0;

function randomTag(): string {
  randomCounter += 1;
  return `${Date.now().toString(36)}${randomCounter.toString(36)}${Math.floor(Math.random() * 0xffffff).toString(36)}`;
}

function errorObject(code: string, message: string, details?: Record<string, unknown>, currentRev?: number): CanvasError {
  return {
    code,
    message,
    ...(details ? { details } : {}),
    ...(currentRev !== undefined ? { current_rev: currentRev } : {}),
  };
}

function clipActivityText(value: unknown, max: number): string {
  const text = typeof value === 'string' ? value : String(value ?? '');
  const compact = text.replace(/\s+/g, ' ').trim();
  return compact.length <= max ? compact : `${compact.slice(0, max)}…`;
}

function activityNodeIdFromRel(rel: string): string | null {
  const match = /(?:^|\/)nodes\/([^/]+)\.md$/.exec(rel);
  return match && match[1] ? match[1] : null;
}

function normalizeActivityActor(value: unknown, fallback: ActivityActor): ActivityActor {
  if (!isRecord(value)) return fallback;
  const rawKind = value.kind;
  const kind: ActivityActor['kind'] =
    rawKind === 'human' || rawKind === 'session' || rawKind === 'system' ? rawKind : fallback.kind;
  const actor: ActivityActor = { kind };
  if (typeof value.session_id === 'string' && value.session_id) actor.session_id = value.session_id;
  if (typeof value.name === 'string' && value.name) actor.name = value.name;
  if (typeof value.role === 'string' && value.role) actor.role = value.role;
  return actor;
}

const NOTE_KIND_ACTIVITY_LABEL: Record<string, string> = {
  comment: '批注',
  review: '评审结论',
  qc: '质检意见',
  instruction: '指令',
};

function posixNormalize(rel: string): string {
  return path.posix.normalize(rel.replace(/\\/g, '/')).replace(/^\.\//, '');
}

function briefingText(value: unknown, max = 160): string {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…`;
}

function isInsideRel(rel: string): boolean {
  if (!rel || rel.startsWith('/') || /^[a-zA-Z]:/.test(rel)) return false;
  const normalized = posixNormalize(rel);
  return normalized !== '..' && !normalized.startsWith('../') && !normalized.startsWith('/');
}

function statKey(st: fs.Stats | null): string {
  if (!st) return 'missing';
  return `${st.mtimeMs}:${st.size}`;
}

function ensureNewline(content: string | null): string | null {
  if (content === null) return null;
  return content;
}

function isTicketEditable(target: TicketTarget): boolean {
  return target.kind !== 'board';
}

function nodeStatusOf(node: { parsed: ParsedNode | null } | null | undefined): NodeStatus {
  return node?.parsed?.status ?? 'pending';
}

function evaluateStatusExpr(expr: string, status: NodeStatus): boolean {
  const terms = expr.split('&&');
  if (terms.length === 0) return false;
  for (const rawTerm of terms) {
    const term = rawTerm.trim();
    const match = /^status\s*(==|!=)\s*(['"]?)([A-Za-z_]+)\2$/.exec(term);
    if (!match) return false;
    if (match[1] === '==') {
      if (status !== match[3]) return false;
    } else if (status === match[3]) {
      return false;
    }
  }
  return true;
}

function evaluateEdgeCondition(
  condition: string,
  fromId: string,
  toId: string,
  statusOf: (nodeId: string) => NodeStatus | null,
): boolean {
  const text = condition.trim();
  if (text === '') return true;
  const terms = text.split('&&');
  for (const rawTerm of terms) {
    const term = rawTerm.trim();
    const match = /^(?:(?:from|source)\.status|node\.([A-Za-z0-9_\u4e00-\u9fff.-]+)\.status|status)\s*(==|!=)\s*(['"]?)([A-Za-z_]+)\3$/.exec(term);
    if (!match) return false;
    const targetId = match[1] ?? (term.startsWith('to.') ? toId : fromId);
    const value = statusOf(targetId);
    if (value === null) return false;
    if (match[2] === '==') {
      if (value !== match[4]) return false;
    } else if (value === match[4]) {
      return false;
    }
  }
  return true;
}

export class WorkspaceStore {
  readonly root: string;
  private readonly opts: WorkspaceStoreOptions;
  private readonly nowFn: () => Date;
  private readonly log: NonNullable<WorkspaceStoreOptions['logger']>;
  private readonly boards = new Map<string, BoardState>();
  private index: BoardIndex | null = null;
  private indexStamp = '';
  private roles: RolesConfig | null = null;
  private rolesStamp = '';
  private ticketStore: TicketStore | null = null;
  private ticketStamp = '';
  private ticketsLoaded = false;
  private proposalsByBoard = new Map<string, Proposal[]>();
  private proposalsStamp = '';
  private proposalsLoaded = false;
  private alertsByBoard = new Map<string, InternalAlert[]>();
  private alertsLoaded = false;
  private alertsStamp = '';
  private echo = new Map<string, { sha: string; at: number }>();
  private queue: Promise<unknown> = Promise.resolve();
  private disposed = false;
  private briefingDirty = false;
  private briefingTask: Promise<void> | null = null;
  private briefingTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: WorkspaceStoreOptions) {
    if (!options?.root || !path.isAbsolute(options.root)) {
      throw new Error('WorkspaceStore requires an absolute root');
    }
    this.root = path.resolve(options.root);
    this.opts = options;
    this.nowFn = options.now ?? (() => new Date());
    this.log = {
      info: options.logger?.info ?? (() => undefined),
      warn: options.logger?.warn ?? (() => undefined),
      error: options.logger?.error ?? (() => undefined),
    };
  }

  // -------------------------------------------------------------------------
  // Queue, time, ids, paths
  // -------------------------------------------------------------------------

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private nowIso(): string {
    return this.nowFn().toISOString();
  }

  private abs(rel: string): string {
    return path.resolve(this.root, rel);
  }

  private relOf(absPath: string): string {
    return path.relative(this.root, absPath).split(path.sep).join('/');
  }

  private async readText(rel: string): Promise<string | null> {
    try {
      return await fsp.readFile(this.abs(rel), 'utf8');
    } catch (error: any) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null;
      throw error;
    }
  }

  private async statRel(rel: string): Promise<fs.Stats | null> {
    try {
      return await fsp.stat(this.abs(rel));
    } catch (error: any) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null;
      throw error;
    }
  }

  private markEcho(rel: string, content: string | null): void {
    this.echo.set(rel, {
      sha: content === null ? 'deleted' : sha256Hex(content),
      at: Date.now(),
    });
    // Bound the map.
    if (this.echo.size > 500) {
      const cutoff = Date.now() - 10_000;
      for (const [key, value] of this.echo) {
        if (value.at < cutoff) this.echo.delete(key);
      }
    }
  }

  private isEcho(rel: string, content: string | null): boolean {
    const entry = this.echo.get(rel);
    if (!entry) return false;
    if (Date.now() - entry.at > 2500) return false;
    if (content === null) return entry.sha === 'deleted';
    return entry.sha === sha256Hex(content);
  }

  private async writeAtomic(rel: string, content: string, options: { echo?: boolean } = {}): Promise<void> {
    if (!isInsideRel(rel)) throw new OpError('INVALID_PATH', `非法路径：${rel}`);
    const abs = this.abs(rel);
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    const tmp = `${abs}.tmp-${process.pid}-${randomTag()}`;
    let handle: fsp.FileHandle | null = null;
    try {
      handle = await fsp.open(tmp, 'w');
      await handle.writeFile(content, 'utf8');
      try {
        await handle.sync();
      } catch {
        // fsync can fail on some virtual filesystems; the rename is still atomic.
      }
      await handle.close();
      handle = null;
      await fsp.rename(tmp, abs);
    } catch (error) {
      if (handle) {
        try {
          await handle.close();
        } catch {
          /* ignore */
        }
      }
      try {
        await fsp.unlink(tmp);
      } catch {
        /* ignore */
      }
      throw error;
    }
    if (options.echo !== false) this.markEcho(rel, content);
  }

  private async removeFile(rel: string): Promise<void> {
    try {
      await fsp.unlink(this.abs(rel));
    } catch (error: any) {
      if (error?.code !== 'ENOENT') throw error;
    }
    this.markEcho(rel, null);
  }

  private emit(boardId: string | undefined, reason: string): void {
    if (this.disposed) return;
    const state = boardId ? this.boards.get(boardId) : undefined;
    const event: CanvasEvent = {
      type: 'invalidate',
      workspaceKey: this.root,
      ...(boardId ? { board_id: boardId } : {}),
      ...(state ? { rev: state.rev } : {}),
      reason,
      ts: Date.now(),
    };
    try {
      this.opts.onChange?.(event);
    } catch (error) {
      this.log.warn?.('[weaveflow] onChange failed', error);
    }
    this.scheduleBriefingRefresh();
  }

  dispose(): void {
    this.disposed = true;
    this.briefingDirty = false;
    if (this.briefingTimer) {
      clearTimeout(this.briefingTimer);
      this.briefingTimer = null;
    }
    this.boards.clear();
    this.echo.clear();
  }

  // -------------------------------------------------------------------------
  // Workspace briefing (.dsh-canvas/BRIEFING.md)
  // -------------------------------------------------------------------------

  /**
   * Queue a coalesced, best-effort refresh of `.dsh-canvas/BRIEFING.md`.
   * Called from every `emit`; failures are logged and never escape.
   */
  private scheduleBriefingRefresh(): void {
    if (this.disposed) return;
    this.briefingDirty = true;
    if (this.briefingTask) return;
    if (this.briefingTimer) clearTimeout(this.briefingTimer);
    const timer = setTimeout(() => {
      this.briefingTimer = null;
      this.startBriefingRefresh();
    }, 250);
    timer.unref?.();
    this.briefingTimer = timer;
  }

  private startBriefingRefresh(): void {
    if (this.briefingTimer) {
      clearTimeout(this.briefingTimer);
      this.briefingTimer = null;
    }
    if (this.disposed || this.briefingTask) return;
    const run = async (): Promise<void> => {
      while (this.briefingDirty) {
        this.briefingDirty = false;
        try {
          await this.enqueue(() => this.writeWorkspaceBriefing());
        } catch (error) {
          this.log.warn?.('[weaveflow] 刷新工作区简报失败', error);
        }
      }
    };
    this.briefingTask = run()
      .catch((error) => {
        this.log.warn?.('[weaveflow] 刷新工作区简报失败', error);
      })
      .finally(() => {
        this.briefingTask = null;
        if (this.briefingDirty && !this.disposed) this.scheduleBriefingRefresh();
      });
  }

  /** Rebuild `.dsh-canvas/BRIEFING.md` now (best-effort; never throws). */
  async refreshWorkspaceBriefing(): Promise<void> {
    if (this.disposed) return;
    this.briefingDirty = true;
    while (!this.disposed && (this.briefingDirty || this.briefingTask)) {
      if (!this.briefingTask) this.startBriefingRefresh();
      if (this.briefingTask) await this.briefingTask;
      else break;
    }
  }

  /** Wait until every queued/in-flight briefing refresh has settled. */
  async flushWorkspaceBriefing(): Promise<void> {
    while (this.briefingTimer || this.briefingTask) {
      if (this.briefingTimer) {
        clearTimeout(this.briefingTimer);
        this.briefingTimer = null;
        if (this.briefingDirty && !this.briefingTask && !this.disposed) this.startBriefingRefresh();
      }
      if (this.briefingTask) await this.briefingTask;
    }
  }

  private async writeWorkspaceBriefing(): Promise<void> {
    try {
      if (this.disposed) return;
      const content = await this.renderWorkspaceBriefing();
      await this.writeAtomic(BRIEFING_REL, content, { echo: true });
    } catch (error) {
      this.log.warn?.('[weaveflow] 刷新工作区简报失败', error);
    }
  }

  private async renderWorkspaceBriefing(): Promise<string> {
    const index = await this.ensureIndex();
    await this.ensureRoles();
    const metas = index.boards;
    const activeId =
      index.default_board && metas.some((meta) => meta.id === index.default_board)
        ? index.default_board
        : (metas.find((meta) => !meta.archived)?.id ?? metas[0]?.id ?? null);
    const lines: string[] = [];
    lines.push('# 织流工作区简报', '');
    lines.push(`> 自动生成于 ${this.nowIso()}，由画板写入自动刷新，请勿手动编辑。`, '');
    if (!activeId) {
      lines.push('当前工作区还没有画板。', '');
      return lines.join('\n').replace(/\n+$/, '\n');
    }
    const meta = metas.find((item) => item.id === activeId)!;
    let state: BoardState | null = null;
    try {
      state = await this.ensureBoardState(meta);
    } catch (error) {
      this.log.warn?.('[weaveflow] 简报读取画板失败', meta.id, error);
    }
    if (!state) {
      lines.push('## 当前画板', '', `- 画板：${meta.title || meta.id}（${meta.id}）`, `- 路径：\`${meta.path}\``, '');
    } else {
      const pending = this.pendingProposalCounts(state);
      const summaries: NodeSummary[] = [];
      for (const graphNode of state.graph.nodes) {
        const node = state.nodes.get(graphNode.id);
        if (!node) continue;
        summaries.push(this.summarizeNode(state, graphNode, node, state.layout, pending, {}));
      }
      const counts: Record<NodeStatus, number> = {
        pending: 0,
        ready: 0,
        running: 0,
        waiting_review: 0,
        blocked: 0,
        done: 0,
        failed: 0,
      };
      for (const node of summaries) counts[node.status] += 1;
      const total = summaries.length;
      const pendingProposals = state.proposals.filter((proposal) => proposal.status === 'pending').length;
      lines.push(
        '## 当前画板',
        '',
        `- 画板：${state.boardTitle || meta.title || meta.id}（${meta.id}）`,
        `- 路径：\`${meta.path}\`（画板文件：\`${state.boardMdRel}\`）`,
        `- 状态：${state.graph.paused === true ? '已暂停自动推进' : '自动推进中'}；rev ${state.rev}`,
        '',
        `总进度：${counts.done}/${total}；ready ${counts.ready}、running ${counts.running}、waiting_review ${counts.waiting_review}、blocked ${counts.blocked}、failed ${counts.failed}、pending ${counts.pending}`,
        `待审批提议：${pendingProposals} 条`,
        '',
      );

      const approvals = summaries.filter((node) => node.status === 'waiting_review' && node.kind === 'gate');
      lines.push('## 待人工审批', '');
      if (approvals.length === 0) {
        lines.push('（暂无）');
      } else {
        for (const node of approvals.slice(0, 15)) {
          const parts = [
            `- ${briefingText(node.title)}（${node.id}）`,
            `审批门：${briefingText(node.gate_mode ?? 'human')}`,
            `来源：\`${node.source}\``,
          ];
          if (node.blocker_reason) parts.push(`阻塞原因：${briefingText(node.blocker_reason)}`);
          if (node.next_action) parts.push(`下一步：${briefingText(node.next_action)}`);
          if (node.summary) parts.push(`摘要：${briefingText(node.summary)}`);
          lines.push(parts.join(' · '));
        }
        if (approvals.length > 15) lines.push(`- …等 ${approvals.length} 个待人工审批节点`);
      }
      lines.push('');

      const blocked = summaries.filter((node) => node.status === 'blocked' || node.status === 'failed');
      lines.push('## 阻塞与失败节点', '');
      if (blocked.length === 0) {
        lines.push('（暂无）');
      } else {
        for (const node of blocked.slice(0, 15)) {
          const parts = [
            `- [${node.status}] ${briefingText(node.title)}（${node.id}）`,
            `来源：\`${node.source}\``,
          ];
          if (node.blocker_reason) parts.push(`阻塞原因：${briefingText(node.blocker_reason)}`);
          else if (node.next_action) parts.push(`下一步：${briefingText(node.next_action)}`);
          else if (node.summary) parts.push(`摘要：${briefingText(node.summary)}`);
          lines.push(parts.join(' · '));
        }
        if (blocked.length > 15) lines.push(`- …等 ${blocked.length} 个阻塞/失败节点`);
      }
      lines.push('');

      const ready = summaries.filter((node) => node.status === 'ready');
      lines.push('## 可执行下一步', '');
      if (ready.length === 0) {
        lines.push('（暂无）');
      } else {
        for (const node of ready.slice(0, 15)) {
          lines.push(
            `- ${briefingText(node.title)}（${node.id}） · 来源：\`${node.source}\` · 下一步：${briefingText(node.next_action ?? '（未填写）')} · 负责会话：${node.owner_session ? briefingText(node.owner_session) : '（未分配）'}`,
          );
        }
        if (ready.length > 15) lines.push(`- …等 ${ready.length} 个就绪节点`);
      }
      lines.push('');
    }

    const others = metas.filter((item) => item.id !== activeId && !item.archived);
    if (others.length > 0) {
      lines.push('## 其他画板', '');
      for (const other of others.slice(0, 15)) {
        let done = 0;
        let total = 0;
        let paused = false;
        try {
          const otherState = await this.ensureBoardState(other);
          paused = otherState.graph.paused === true;
          total = otherState.graph.nodes.length;
          for (const graphNode of otherState.graph.nodes) {
            if (nodeStatusOf(otherState.nodes.get(graphNode.id)) === 'done') done += 1;
          }
        } catch (error) {
          this.log.warn?.('[weaveflow] 简报读取其他画板失败', other.id, error);
        }
        lines.push(
          `- ${briefingText(other.title || other.id)}（${other.id}） · 路径：\`${other.path}\` · 进度：${done}/${total}${paused ? ' · 已暂停' : ''}`,
        );
      }
      if (others.length > 15) lines.push(`- …等 ${others.length} 个画板`);
      lines.push('');
    }
    return lines.join('\n').replace(/\n+$/, '\n');
  }

  // -------------------------------------------------------------------------
  // Internal metadata loading
  // -------------------------------------------------------------------------

  private async ensureInternal(): Promise<void> {
    if (!this.alertsLoaded) {
      const text = await this.readText(ALERTS_REL);
      this.alertsByBoard = new Map();
      if (text) {
        try {
          const parsed = JSON.parse(text);
          const alerts = Array.isArray(parsed?.alerts) ? parsed.alerts : [];
          for (const raw of alerts) {
            if (!isRecord(raw)) continue;
            const boardId = typeof raw.board_id === 'string' ? raw.board_id : '';
            if (!boardId) continue;
            const list = this.alertsByBoard.get(boardId) ?? [];
            list.push(raw as unknown as InternalAlert);
            this.alertsByBoard.set(boardId, list);
          }
        } catch (error) {
          this.log.warn?.('[weaveflow] alerts.json 解析失败', error);
        }
      }
      this.alertsStamp = statKey(await this.statRel(ALERTS_REL));
      this.alertsLoaded = true;
    }
    if (!this.proposalsLoaded) {
      const text = await this.readText(PROPOSALS_REL);
      this.proposalsByBoard = new Map();
      if (text) {
        try {
          const parsed = JSON.parse(text);
          const list = Array.isArray(parsed?.proposals) ? parsed.proposals : [];
          for (const raw of list) {
            if (!isRecord(raw) || typeof raw.board_id !== 'string') continue;
            const boardId = raw.board_id;
            const bucket = this.proposalsByBoard.get(boardId) ?? [];
            bucket.push(raw as unknown as Proposal);
            this.proposalsByBoard.set(boardId, bucket);
          }
        } catch (error) {
          this.log.warn?.('[weaveflow] proposals.json 解析失败', error);
        }
      }
      this.proposalsStamp = statKey(await this.statRel(PROPOSALS_REL));
      this.proposalsLoaded = true;
    }
    if (!this.ticketsLoaded) {
      const text = await this.readText(TICKETS_REL);
      if (text) {
        try {
          const parsed = JSON.parse(text);
          this.ticketStore = TicketStore.fromJSON(parsed);
        } catch (error) {
          this.log.warn?.('[weaveflow] tickets.json 解析失败', error);
          this.ticketStore = new TicketStore();
        }
      } else {
        this.ticketStore = new TicketStore();
      }
      this.ticketStamp = statKey(await this.statRel(TICKETS_REL));
      this.ticketsLoaded = true;
    }
    if (!this.ticketStore) this.ticketStore = new TicketStore();
  }

  private async saveTickets(): Promise<void> {
    if (!this.ticketStore) return;
    const content = JSON.stringify({ schema_version: 1, ...this.ticketStore.toJSON() }, null, 2) + '\n';
    await this.writeAtomic(TICKETS_REL, content, { echo: true });
    this.ticketStamp = statKey(await this.statRel(TICKETS_REL));
  }

  private async saveProposals(): Promise<void> {
    const all: Proposal[] = [];
    for (const list of this.proposalsByBoard.values()) all.push(...list);
    const content = JSON.stringify({ schema_version: 1, proposals: all }, null, 2) + '\n';
    await this.writeAtomic(PROPOSALS_REL, content, { echo: true });
    this.proposalsStamp = statKey(await this.statRel(PROPOSALS_REL));
  }

  private async saveAlerts(): Promise<void> {
    const all: InternalAlert[] = [];
    for (const list of this.alertsByBoard.values()) all.push(...list);
    const content = JSON.stringify({ schema_version: 1, alerts: all }, null, 2) + '\n';
    await this.writeAtomic(ALERTS_REL, content, { echo: true });
    this.alertsStamp = statKey(await this.statRel(ALERTS_REL));
  }

  private async ensureIndex(): Promise<BoardIndex> {
    const key = statKey(await this.statRel(INDEX_REL));
    if (!this.index || key !== this.indexStamp) {
      const text = await this.readText(INDEX_REL);
      if (text === null) {
        this.index = { schema_version: 1, boards: [] };
      } else {
        const parsed = parseBoardIndexYaml(text);
        this.index = parsed.index;
        if (parsed.issues.length > 0) {
          this.log.warn?.('[weaveflow] index.yaml 有问题', parsed.issues);
        }
      }
      this.indexStamp = key;
    }
    return this.index;
  }

  private async saveIndex(index?: BoardIndex): Promise<void> {
    if (index) this.index = index;
    if (!this.index) this.index = { schema_version: 1, boards: [] };
    const content = renderBoardIndexYaml(this.index);
    await this.writeAtomic(INDEX_REL, content, { echo: true });
    this.indexStamp = statKey(await this.statRel(INDEX_REL));
  }

  private async ensureRoles(): Promise<RolesConfig> {
    const key = statKey(await this.statRel(ROLES_REL));
    if (!this.roles || key !== this.rolesStamp) {
      const text = await this.readText(ROLES_REL);
      if (text === null) {
        const templates = this.opts.roleTemplates ?? defaultRolesConfig();
        this.roles = clone(templates);
        await this.writeAtomic(ROLES_REL, renderRolesYaml(this.roles), { echo: true });
        this.rolesStamp = statKey(await this.statRel(ROLES_REL));
      } else {
        const parsed = parseRolesYaml(text);
        if (parsed.issues.length > 0) this.log.warn?.('[weaveflow] roles.yaml 有问题', parsed.issues);
        this.roles = parsed.config;
        this.rolesStamp = key;
      }
    }
    return this.roles;
  }

  // -------------------------------------------------------------------------
  // Source resolution, parsing helpers
  // -------------------------------------------------------------------------

  private resolveSource(
    meta: BoardMeta,
    graphNode: GraphNode,
  ): { sourceRaw: string; sourceRel: string; internal: boolean; absPath: string; base: 'workspace' | 'board' } {
    const boardDir = meta.path;
    const explicitBase = typeof (graphNode as any).source_base === 'string' ? (graphNode as any).source_base : undefined;
    let sourceRaw = typeof graphNode.source === 'string' ? graphNode.source.trim() : '';
    if (!sourceRaw) sourceRaw = `nodes/${graphNode.id}.md`;
    sourceRaw = sourceRaw.replace(/\\/g, '/');
    let base: 'workspace' | 'board';
    if (explicitBase === 'workspace' || explicitBase === 'board') {
      base = explicitBase;
    } else if (sourceRaw.startsWith('nodes/') && !fs.existsSync(this.abs(posixNormalize(sourceRaw)))) {
      base = 'board';
    } else if (sourceRaw.startsWith('./')) {
      base = 'board';
    } else if (sourceRaw.startsWith('workflows/') || sourceRaw.startsWith('.dsh-canvas/')) {
      base = 'workspace';
    } else if (fs.existsSync(this.abs(posixNormalize(sourceRaw)))) {
      base = 'workspace';
    } else if (fs.existsSync(this.abs(posixNormalize(path.posix.join(boardDir, sourceRaw))))) {
      base = 'board';
    } else {
      base = sourceRaw.includes('/') && !sourceRaw.startsWith('nodes/') ? 'workspace' : 'board';
    }
    let sourceRel: string;
    if (base === 'workspace') sourceRel = posixNormalize(sourceRaw);
    else sourceRel = posixNormalize(path.posix.join(boardDir, sourceRaw));
    if (!isInsideRel(sourceRel)) {
      throw new OpError('INVALID_PATH', `节点 source 越出工作区：${sourceRaw}`);
    }
    const internal = sourceRel === posixNormalize(path.posix.join(boardDir, 'nodes', `${graphNode.id}.md`));
    return { sourceRaw: base === 'workspace' ? sourceRel : sourceRaw, sourceRel, internal, absPath: this.abs(sourceRel), base };
  }

  private resolveNewSource(meta: BoardMeta, nodeId: string, rawSource?: string | null): { sourceRaw: string; sourceRel: string; internal: boolean; base: 'workspace' | 'board' } {
    const boardDir = meta.path;
    let raw = (rawSource ?? '').trim().replace(/\\/g, '/');
    if (raw === '') {
      return {
        sourceRaw: `nodes/${nodeId}.md`,
        sourceRel: posixNormalize(path.posix.join(boardDir, 'nodes', `${nodeId}.md`)),
        internal: true,
        base: 'board',
      };
    }
    raw = raw.replace(/^\.\//, '');
    let base: 'workspace' | 'board';
    if (raw.startsWith('nodes/')) base = 'board';
    else if (raw.startsWith('workflows/') || raw.startsWith('.dsh-canvas/')) base = 'workspace';
    else if (fs.existsSync(this.abs(posixNormalize(raw)))) base = 'workspace';
    else if (fs.existsSync(this.abs(posixNormalize(path.posix.join(boardDir, raw))))) base = 'board';
    else if (raw.includes('/')) base = 'workspace';
    else base = 'board';
    const sourceRel = posixNormalize(base === 'workspace' ? raw : path.posix.join(boardDir, raw));
    if (!isInsideRel(sourceRel)) throw new OpError('INVALID_PATH', `节点 source 越出工作区：${rawSource}`);
    const internal = sourceRel === posixNormalize(path.posix.join(boardDir, 'nodes', `${nodeId}.md`));
    return { sourceRaw: base === 'workspace' ? sourceRel : raw, sourceRel, internal, base };
  }

  private makeAssetResolver(nodeSourceRel: string): AssetResolver {
    const nodeDir = path.posix.dirname(nodeSourceRel);
    const resolveCandidate = (rawPath: string, origin: 'frontmatter' | 'markdown'): string | null => {
      let clean = rawPath.trim();
      if (clean.startsWith('<') && clean.endsWith('>')) clean = clean.slice(1, -1);
      clean = clean.split('#')[0]?.split('?')[0] ?? clean;
      if (clean === '' || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(clean) || clean.startsWith('data:')) return null;
      if (clean.startsWith('/')) clean = clean.slice(1);
      let candidate: string;
      if (origin === 'markdown') {
        candidate = posixNormalize(path.posix.join(nodeDir, clean));
      } else {
        candidate = posixNormalize(clean);
        if (!fs.existsSync(this.abs(candidate))) {
          const alt = posixNormalize(path.posix.join(nodeDir, clean));
          if (isInsideRel(alt) && fs.existsSync(this.abs(alt))) return alt;
        }
      }
      return isInsideRel(candidate) ? candidate : null;
    };
    return {
      resolve: (rawPath, origin) => resolveCandidate(rawPath, origin) ?? posixNormalize(rawPath),
      exists: (rel) => isInsideRel(rel) && fs.existsSync(this.abs(rel)),
      mtime: (rel) => {
        try {
          return fs.statSync(this.abs(rel)).mtimeMs;
        } catch {
          return null;
        }
      },
    };
  }

  private parseNode(meta: BoardMeta, graphNode: GraphNode, sourceRel: string, raw: string): ParsedNode {
    const resolver = this.makeAssetResolver(sourceRel);
    return parseNodeMarkdown(raw, {
      fileName: path.posix.basename(sourceRel),
      resolver,
    });
  }

  private async loadNodeRuntime(state: BoardState, graphNode: GraphNode): Promise<NodeRuntime> {
    const resolved = this.resolveSource(state.meta, graphNode);
    let raw: string | null = null;
    try {
      raw = await fsp.readFile(resolved.absPath, 'utf8');
    } catch (error: any) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR' && error?.code !== 'EISDIR') throw error;
      raw = null;
    }
    const notesRel = posixNormalize(path.posix.join(state.boardDirRel, 'nodes', `${graphNode.id}.notes.jsonl`));
    const notesText = (await this.readText(notesRel)) ?? '';
    const { notes } = parseNotesJsonl(notesText);
    let parsed: ParsedNode | null = null;
    const fileIssues: ParseIssue[] = [];
    if (raw !== null) {
      try {
        parsed = this.parseNode(state.meta, graphNode, resolved.sourceRel, raw);
      } catch (error: any) {
        fileIssues.push({ code: 'NODE_PARSE', message: String(error?.message ?? error) });
      }
    }
    return {
      id: graphNode.id,
      sourceRaw: resolved.sourceRaw,
      sourceRel: resolved.sourceRel,
      internal: resolved.internal,
      exists: raw !== null,
      absPath: resolved.absPath,
      raw,
      parsed,
      fileIssues,
      outputs: parsed?.outputs ?? [],
      notes,
    };
  }

  // -------------------------------------------------------------------------
  // Board loading, stale detection, healing
  // -------------------------------------------------------------------------

  private createEmptyState(meta: BoardMeta): BoardState {
    const boardDirRel = meta.path;
    return {
      meta,
      boardDirRel,
      boardMdRel: `${boardDirRel}/BOARD.md`,
      layoutRel: `${boardDirRel}/layout.json`,
      aclRel: `${boardDirRel}/acl.yaml`,
      opsRel: `${boardDirRel}/ops.jsonl`,
      automationRel: `${boardDirRel}/.automation.json`,
      boardMd: null,
      graph: { schema_version: 1, board_id: meta.id, paused: false, nodes: [], edges: [] },
      graphError: null,
      graphIssues: [],
      layout: emptyLayout(),
      layoutRecovered: false,
      acl: defaultBoardAcl(),
      roles: this.roles ?? defaultRolesConfig(),
      nodes: new Map(),
      edges: [],
      rev: 0,
      stamps: new Map(),
      proposals: [],
      undoStack: [],
      redoStack: [],
      automationState: { notified: {} },
      boardTitle: meta.title,
      lastUpdatedAt: 0,
      dirExists: false,
    };
  }

  private effectiveFrozen(layout: LayoutData, nodeId: string): boolean {
    const node = layout.nodes[nodeId];
    if (node?.frozen) return true;
    if (node?.group_id) {
      const group = layout.groups.find((item) => item.id === node.group_id);
      if (group?.frozen) return true;
    }
    return false;
  }

  private async loadHistory(state: BoardState): Promise<void> {
    const text = (await this.readText(state.opsRel)) ?? '';
    const undo: HistoryRecord[] = [];
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const raw = JSON.parse(line) as HistoryRecord;
        if (raw && raw.undoable === true && raw.before && raw.after) undo.push(raw);
      } catch {
        // Tolerate a torn trailing line in ops.jsonl.
      }
    }
    state.undoStack = undo.slice(-50);
    state.redoStack = [];
  }

  private async reloadBoard(
    state: BoardState,
    options: {
      firstLoad?: boolean;
      revOverride?: number;
      persistLayout?: boolean;
      suppressFrozenAlert?: boolean;
      external?: boolean;
    } = {},
  ): Promise<boolean> {
    const oldNodes = state.nodes;
    const oldLayout = state.layout;
    const oldBoardMd = state.boardMd;
    const oldGraph = state.graph;
    const oldGraphError = state.graphError;
    const oldAcl = state.acl;
    const oldTitle = state.boardTitle;
    void oldGraph;
    void oldAcl;

    state.roles = await this.ensureRoles();
    const dirStat = await this.statRel(state.boardDirRel);
    state.dirExists = !!dirStat?.isDirectory();

    const boardMd = await this.readText(state.boardMdRel);
    state.boardMd = boardMd;

    // ---- graph ----
    let graphError: ParseIssue | null = null;
    let graphIssues: ParseIssue[] = [];
    let graph: BoardGraph | null = null;
    let h1Title = '';
    if (boardMd !== null) {
      const h1 = /^#\s+(.+?)\s*#*\s*$/m.exec(boardMd);
      if (h1) h1Title = h1[1].trim();
      const block = extractGraphBlock(boardMd);
      if (block.graph) {
        graph = block.graph;
        graphIssues = block.issues;
      } else if (block.hasBlock) {
        graphError = block.issues[0] ?? { code: 'GRAPH_PARSE', message: 'BOARD.md 的 workflow-graph 块解析失败', line: block.startLine || undefined };
        graphIssues = block.issues;
        graph = state.graph && (state.graph.nodes.length > 0 || state.graph.edges.length > 0) ? clone(state.graph) : null;
      } else {
        graphIssues = [];
      }
    } else if (!state.dirExists) {
      graphError = { code: 'BOARD_MISSING', message: `画板目录不存在：${state.boardDirRel}` };
    }
    if (!graph) graph = { schema_version: 1, board_id: state.meta.id, paused: false, nodes: [], edges: [] };
    graph = clone(graph);
    graph.board_id = state.meta.id;
    graph.nodes = Array.isArray(graph.nodes) ? graph.nodes : [];
    graph.edges = Array.isArray(graph.edges) ? graph.edges : [];
    const title = (typeof graph.title === 'string' && graph.title.trim()) || h1Title || state.meta.title || state.meta.id;
    graph.title = title;
    state.graph = graph;
    state.edges = graph.edges;
    state.graphError = graphError;
    state.graphIssues = graphIssues;
    state.boardTitle = title;

    // ---- layout ----
    const layoutText = await this.readText(state.layoutRel);
    let layout: LayoutData | null = null;
    let layoutRecovered = false;
    let persistLayout = !!options.persistLayout || !!options.revOverride;
    let recoveredAlert: ParseIssue | null = null;
    if (layoutText !== null) {
      const parsed = parseLayoutJson(layoutText);
      if (parsed.issues.some((issue) => issue.code === 'LAYOUT_PARSE' || issue.code === 'LAYOUT_NOT_OBJECT')) {
        // Corrupt layout: back up the broken bytes, then rebuild.
        const backupRel = `${state.layoutRel}.corrupt.${this.nowFn().getTime()}`;
        try {
          await this.writeAtomic(backupRel, layoutText, { echo: true });
        } catch (error) {
          this.log.warn?.('[weaveflow] 备份损坏 layout.json 失败', error);
        }
        layoutRecovered = true;
        persistLayout = true;
        recoveredAlert = parsed.issues[0] ?? { code: 'LAYOUT_PARSE', message: 'layout.json 损坏，已自动重建' };
        layout = null;
      } else {
        layout = parsed.layout;
      }
    } else if (state.dirExists) {
      layoutRecovered = true;
      persistLayout = true;
      layout = null;
    }
    if (!layout) {
      layout = state.dirExists
        ? await computeAutoLayout(graph).catch(() => fallbackGridLayout(graph))
        : emptyLayout();
      // A fresh/recovered layout has no meaningful saved viewport: leave it
      // absent so the client fits the graph into the panel on first open.
      delete layout.viewport;
    }
    const beforeReconcile = renderLayoutJson({ ...layout, rev: 0 });
    const reconciled = reconcileLayoutWithGraph(layout, graph);
    const afterReconcile = renderLayoutJson({ ...reconciled, rev: 0 });
    if (afterReconcile !== beforeReconcile) persistLayout = true;
    if (options.revOverride !== undefined) {
      state.rev = options.revOverride;
    } else if (reconciled.rev > state.rev) {
      state.rev = reconciled.rev;
    } else if (options.firstLoad) {
      state.rev = Math.max(0, reconciled.rev);
    }
    reconciled.rev = state.rev;
    state.layout = reconciled;
    state.layoutRecovered = layoutRecovered;

    // ---- acl ----
    const aclText = await this.readText(state.aclRel);
    if (aclText !== null) {
      const parsed = parseAclYaml(aclText);
      state.acl = parsed.config;
    } else {
      state.acl = defaultBoardAcl();
    }

    // ---- nodes ----
    const nodes = new Map<string, NodeRuntime>();
    for (const graphNode of graph.nodes) {
      try {
        nodes.set(graphNode.id, await this.loadNodeRuntime(state, graphNode));
      } catch (error: any) {
        nodes.set(graphNode.id, {
          id: graphNode.id,
          sourceRaw: graphNode.source ?? '',
          sourceRel: graphNode.source ?? '',
          internal: false,
          exists: false,
          absPath: '',
          raw: null,
          parsed: null,
          fileIssues: [{ code: 'NODE_LOAD', message: String(error?.message ?? error) }],
          outputs: [],
          notes: [],
        });
      }
    }
    state.nodes = nodes;

    // ---- external modification of frozen files ----
    if (!options.firstLoad && !options.suppressFrozenAlert && oldNodes.size > 0) {
      for (const [nodeId, oldNode] of oldNodes) {
        const newNode = nodes.get(nodeId);
        if (!newNode) continue;
        if (oldNode.raw === newNode.raw) continue;
        const frozen = this.effectiveFrozen(oldLayout, nodeId) || this.effectiveFrozen(reconciled, nodeId);
        if (!frozen) continue;
        if (this.isEcho(newNode.sourceRel, newNode.raw)) continue;
        const existing = (this.alertsByBoard.get(state.meta.id) ?? []).find(
          (alert) => alert.kind === 'FROZEN_EXTERNAL_MODIFY' && alert.node_id === nodeId,
        );
        if (existing) {
          existing.detected_at = this.nowIso();
          continue;
        }
        const alert: InternalAlert = {
          id: `alert_${randomTag()}`,
          board_id: state.meta.id,
          kind: 'FROZEN_EXTERNAL_MODIFY',
          node_id: nodeId,
          path: newNode.sourceRel,
          message: `冻结节点 ${graphNodeTitle(graph.nodes, nodeId) ?? nodeId} 的文件被外部修改：${newNode.sourceRel}`,
          detected_at: this.nowIso(),
          can_rollback: oldNode.raw !== null,
          previous_content: oldNode.raw,
        };
        const list = this.alertsByBoard.get(state.meta.id) ?? [];
        list.push(alert);
        this.alertsByBoard.set(state.meta.id, list);
        await this.saveAlerts();
      }
    }
    if (recoveredAlert) {
      await this.addAlertInternal(state.meta.id, {
        id: `alert_${randomTag()}`,
        board_id: state.meta.id,
        kind: 'LAYOUT_CORRUPT',
        path: state.layoutRel,
        message: `layout.json 损坏，已备份并自动重建（${recoveredAlert.message}）`,
        detected_at: this.nowIso(),
        can_rollback: false,
      });
    }

    // ---- persist healed / reconciled layout ----
    if (state.dirExists && persistLayout) {
      const desired = renderLayoutJson({ ...reconciled, rev: state.rev });
      const current = layoutText ?? null;
      if (current !== desired) {
        await this.writeAtomic(state.layoutRel, desired, { echo: true });
        this.markEcho(state.layoutRel, desired);
      }
    }

    // ---- stamps ----
    const stamps = new Map<string, string>();
    stamps.set(state.boardMdRel, statKey(await this.statRel(state.boardMdRel)));
    stamps.set(state.layoutRel, statKey(await this.statRel(state.layoutRel)));
    stamps.set(state.aclRel, statKey(await this.statRel(state.aclRel)));
    for (const node of nodes.values()) {
      if (node.sourceRel) stamps.set(node.sourceRel, statKey(await this.statRel(node.sourceRel)));
      const notesRel = posixNormalize(path.posix.join(state.boardDirRel, 'nodes', `${node.id}.notes.jsonl`));
      stamps.set(notesRel, statKey(await this.statRel(notesRel)));
    }
    stamps.set(state.automationRel, statKey(await this.statRel(state.automationRel)));
    state.stamps = stamps;
    state.lastUpdatedAt = this.nowFn().getTime();

    // ---- change detection ----
    const newLayoutRender = renderLayoutJson(state.layout);
    const changed =
      oldBoardMd !== boardMd ||
      (oldGraphError?.message ?? '') !== (graphError?.message ?? '') ||
      JSON.stringify(oldGraph) !== JSON.stringify(state.graph) ||
      oldTitle !== title ||
      JSON.stringify(oldLayout) !== newLayoutRender ||
      oldNodes.size !== nodes.size ||
      [...nodes.values()].some((node) => {
        const prev = oldNodes.get(node.id);
        return !prev || prev.raw !== node.raw || prev.sourceRel !== node.sourceRel || prev.notes.length !== node.notes.length;
      });
    return changed;
  }

  private async ensureBoardState(meta: BoardMeta): Promise<BoardState> {
    await this.ensureInternal();
    const existing = this.boards.get(meta.id);
    if (existing) {
      // Keep metadata fresh (title/path may change through index edits).
      const previousPath = existing.meta.path;
      existing.meta = { ...meta };
      if (previousPath !== meta.path) {
        existing.boardDirRel = meta.path;
        existing.boardMdRel = `${meta.path}/BOARD.md`;
        existing.layoutRel = `${meta.path}/layout.json`;
        existing.aclRel = `${meta.path}/acl.yaml`;
        existing.opsRel = `${meta.path}/ops.jsonl`;
        existing.automationRel = `${meta.path}/.automation.json`;
        await this.reloadBoard(existing, { firstLoad: true });
      }
      return existing;
    }
    const state = this.createEmptyState(meta);
    state.roles = await this.ensureRoles();
    state.proposals = this.proposalsByBoard.get(meta.id) ?? [];
    try {
      const autoText = await this.readText(state.automationRel);
      if (autoText) {
        const parsed = JSON.parse(autoText);
        if (isRecord(parsed) && isRecord(parsed.notified)) {
          const notified: Record<string, string> = {};
          for (const [key, value] of Object.entries(parsed.notified)) {
            if (typeof value === 'string') notified[key] = value;
          }
          state.automationState = { notified };
        }
      }
    } catch {
      /* ignore malformed automation state */
    }
    await this.loadHistory(state);
    this.boards.set(meta.id, state);
    await this.reloadBoard(state, { firstLoad: true });
    return state;
  }

  private async refreshBoardIfStale(state: BoardState): Promise<boolean> {
    await this.ensureRoles();
    const candidates: string[] = [state.boardMdRel, state.layoutRel, state.aclRel, state.automationRel];
    for (const node of state.nodes.values()) {
      candidates.push(node.sourceRel);
      candidates.push(posixNormalize(path.posix.join(state.boardDirRel, 'nodes', `${node.id}.notes.jsonl`)));
    }
    let stale = false;
    for (const rel of candidates) {
      if (!rel) continue;
      const key = statKey(await this.statRel(rel));
      if (state.stamps.get(rel) !== key) {
        stale = true;
        break;
      }
    }
    if (!stale) return false;
    const changed = await this.reloadBoard(state, { external: true });
    return changed;
  }

  private async addAlertInternal(boardId: string, alert: InternalAlert): Promise<void> {
    const list = this.alertsByBoard.get(boardId) ?? [];
    const duplicate = list.find(
      (item) => item.kind === alert.kind && item.node_id === alert.node_id && item.path === alert.path && item.message === alert.message,
    );
    if (duplicate) {
      duplicate.detected_at = alert.detected_at;
    } else {
      list.push(alert);
      this.alertsByBoard.set(boardId, list);
    }
    await this.saveAlerts();
  }

  private publicAlerts(boardId: string): Alert[] {
    return (this.alertsByBoard.get(boardId) ?? []).map((alert) => {
      const { previous_content: _previous, ...rest } = alert;
      return { ...rest, can_rollback: rest.can_rollback === true && (alert.previous_content !== undefined) };
    });
  }

  // -------------------------------------------------------------------------
  // Summaries
  // -------------------------------------------------------------------------

  private summarizeNode(
    state: BoardState,
    graphNode: GraphNode,
    node: NodeRuntime | VirtualNode,
    layout: LayoutData,
    pendingByNode: Map<string, number>,
    boardLinks: Record<string, BoardLinkInfo>,
  ): NodeSummary {
    const parsed = node.parsed;
    const issues: ParseIssue[] = [];
    const seen = new Set<string>();
    const pushIssue = (issue: ParseIssue) => {
      const key = `${issue.code}|${issue.message}|${issue.line ?? ''}`;
      if (seen.has(key)) return;
      seen.add(key);
      issues.push(issue);
    };
    for (const issue of (node as NodeRuntime).fileIssues ?? []) pushIssue(issue);
    if (parsed) {
      for (const issue of parsed.issues) pushIssue(issue);
    }
    if (!node.exists) {
      pushIssue({ code: 'MISSING_SOURCE', message: `节点文件不存在：${node.sourceRel || '(未配置 source)'}` });
    }
    const layoutNode = layout.nodes[node.id];
    const groupId = layoutNode?.group_id ?? null;
    const group = groupId ? layout.groups.find((item) => item.id === groupId) : undefined;
    const frozen = layoutNode?.frozen === true || group?.frozen === true;
    const frozenBy = layoutNode?.frozen ? layoutNode.frozen_by ?? null : group?.frozen ? group.frozen_by ?? null : null;
    const outputs = parsed?.outputs ?? node.outputs ?? [];
    const cover = outputs.find((item) => item.pinned === true) ?? outputs.find((item) => item.exists !== false) ?? outputs[0] ?? null;
    const review = [...node.notes].reverse().find((note) => note.kind === 'review') ?? null;
    const targetBoard = typeof graphNode.target_board === 'string' ? graphNode.target_board : undefined;
    return {
      id: node.id,
      kind: (NODE_KIND_SET.has(graphNode.kind) ? graphNode.kind : 'step') as NodeKind,
      title: (typeof graphNode.title === 'string' && graphNode.title.trim()) || parsed?.title || node.id,
      status: parsed?.status ?? 'pending',
      summary: parsed?.summary ?? '',
      blocker_reason: parsed?.blocker_reason ?? null,
      next_action: parsed?.next_action ?? null,
      tags: parsed?.tags ?? [],
      owner_session: parsed?.owner_session ?? null,
      owner_role: parsed?.owner_role ?? null,
      ...(typeof graphNode.gate_mode === 'string' && graphNode.gate_mode ? { gate_mode: graphNode.gate_mode } : {}),
      source: node.sourceRel,
      source_exists: node.exists,
      internal: node.internal,
      degraded: parsed?.degraded ?? false,
      issues,
      outputs,
      cover,
      group_id: groupId,
      frozen,
      frozen_by: frozenBy,
      notes_count: node.notes.length,
      pending_proposals: pendingByNode.get(node.id) ?? 0,
      has_directives: (parsed?.directives?.length ?? 0) > 0,
      ...(targetBoard ? { target_board: targetBoard, board_link: boardLinks[targetBoard] ?? null } : {}),
      review,
    };
  }

  private pendingProposalCounts(state: BoardState): Map<string, number> {
    const counts = new Map<string, number>();
    const pending = state.proposals.filter((proposal) => proposal.status === 'pending');
    for (const proposal of pending) {
      const ids = new Set<string>();
      for (const op of proposal.ops ?? []) {
        for (const id of this.opReferencedNodeIds(op)) ids.add(id);
      }
      for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    return counts;
  }

  private opReferencedNodeIds(op: CanvasOp): string[] {
    const ids: string[] = [];
    const anyOp = op as any;
    if (typeof anyOp?.node_id === 'string') ids.push(anyOp.node_id);
    if (anyOp?.op === 'add_node' && typeof anyOp.node?.id === 'string') ids.push(anyOp.node.id);
    if (anyOp?.op === 'add_edge') {
      if (typeof anyOp.edge?.from === 'string') ids.push(anyOp.edge.from);
      if (typeof anyOp.edge?.to === 'string') ids.push(anyOp.edge.to);
    }
    if (anyOp?.op === 'update_edge') {
      if (typeof anyOp.patch?.from === 'string') ids.push(anyOp.patch.from);
      if (typeof anyOp.patch?.to === 'string') ids.push(anyOp.patch.to);
    }
    if (Array.isArray(anyOp?.nodes)) {
      for (const item of anyOp.nodes) {
        if (typeof item?.id === 'string') ids.push(item.id);
      }
    }
    if (Array.isArray(anyOp?.targets)) {
      for (const item of anyOp.targets) {
        if (typeof item?.node_id === 'string') ids.push(item.node_id);
      }
    }
    return ids;
  }

  private proposalSummary(proposal: Proposal, state: BoardState): ProposalSummary {
    const summaries: string[] = [];
    for (const op of (proposal.ops ?? []).slice(0, 3)) {
      try {
        const info = describeOp(op, { graph: state.graph, layout: state.layout });
        summaries.push(info.summary);
      } catch {
        summaries.push((op as any)?.op ?? 'op');
      }
    }
    const more = (proposal.ops?.length ?? 0) > 3 ? ` 等 ${proposal.ops.length} 项` : '';
    return {
      id: proposal.id,
      board_id: proposal.board_id,
      session_id: proposal.session_id,
      ...(proposal.session_title ? { session_title: proposal.session_title } : {}),
      created_at: proposal.created_at,
      reason: proposal.reason,
      ...(proposal.requested_scope ? { requested_scope: proposal.requested_scope } : {}),
      status: proposal.status,
      op_count: proposal.ops?.length ?? 0,
      summary: summaries.join('；') + more,
    };
  }

  private ticketByTargetSession(targetSession: string): Ticket[] {
    return this.ticketStore?.list().filter((ticket) => ticket.target_session === targetSession) ?? [];
  }

  private boardMetaFromIndex(boardId: string): BoardMeta | null {
    if (!this.index) return null;
    return this.index.boards.find((board) => board.id === boardId) ?? null;
  }

  private async resolveBoardIdInternal(boardId?: string | null): Promise<string | null> {
    const index = await this.ensureIndex();
    if (index.boards.length === 0) return null;
    if (boardId && index.boards.some((board) => board.id === boardId)) return boardId;
    if (boardId && !index.boards.some((board) => board.id === boardId)) {
      // Allow resolving an archived board only when explicitly listed? No: unknown id fails.
      return null;
    }
    if (index.default_board && index.boards.some((board) => board.id === index.default_board)) return index.default_board;
    return index.boards.find((board) => !board.archived)?.id ?? index.boards[0]?.id ?? null;
  }

  // -------------------------------------------------------------------------
  // Public: boards
  // -------------------------------------------------------------------------

  async listBoards(): Promise<{ boards: BoardListing[]; default_board: string | null; issues: ParseIssue[] }> {
    return this.enqueue(async () => {
      await this.ensureInternal();
      const index = await this.ensureIndex();
      await this.ensureRoles();
      const issues: ParseIssue[] = [];
      const listings: BoardListing[] = [];
      for (const meta of index.boards) {
        try {
          const state = await this.ensureBoardState(meta);
          if (await this.refreshBoardIfStale(state)) {
            await this.runAutomation(state);
          }
          const total = state.graph.nodes.length;
          let done = 0;
          for (const graphNode of state.graph.nodes) {
            const node = state.nodes.get(graphNode.id);
            if (nodeStatusOf(node) === 'done') done += 1;
          }
          listings.push({
            id: meta.id,
            title: state.boardTitle || meta.title,
            path: meta.path,
            pinned: meta.pinned === true,
            archived: meta.archived === true,
            node_count: total,
            done_count: done,
            paused: state.graph.paused === true,
            ...(index.default_board === meta.id ? { default: true } : {}),
            updated_at: state.lastUpdatedAt,
            error: state.graphError,
          });
        } catch (error: any) {
          issues.push({ code: 'BOARD_LOAD', message: `画板 ${meta.id} 加载失败：${String(error?.message ?? error)}` });
          listings.push({
            id: meta.id,
            title: meta.title,
            path: meta.path,
            pinned: meta.pinned === true,
            archived: meta.archived === true,
            node_count: 0,
            done_count: 0,
            paused: false,
            error: { code: 'BOARD_LOAD', message: String(error?.message ?? error) },
            ...(index.default_board === meta.id ? { default: true } : {}),
          });
        }
      }
      return { boards: listings, default_board: index.default_board ?? null, issues };
    });
  }

  private async requireBoardState(boardId?: string | null): Promise<BoardState> {
    await this.ensureInternal();
    const index = await this.ensureIndex();
    await this.ensureRoles();
    let resolved = boardId ?? null;
    if (!resolved) resolved = await this.resolveBoardIdInternal(null);
    if (!resolved) throw new OpError('BOARD_NOT_FOUND', '工作区还没有画板，请先创建画板');
    const meta = index.boards.find((board) => board.id === resolved);
    if (!meta) throw new OpError('BOARD_NOT_FOUND', `画板不存在：${resolved}`);
    return this.ensureBoardState(meta);
  }

  async resolveBoardId(boardId?: string): Promise<string | null> {
    return this.enqueue(async () => {
      await this.ensureInternal();
      return this.resolveBoardIdInternal(boardId);
    });
  }

  // -------------------------------------------------------------------------
  // Automation
  // -------------------------------------------------------------------------

  private async notify(sessionId: string, text: string): Promise<void> {
    if (!sessionId) return;
    try {
      await this.opts.notifySession?.(sessionId, text);
    } catch (error) {
      this.log.warn?.('[weaveflow] notifySession failed', sessionId, error);
    }
  }

  private gateNotifyTargets(state: BoardState, graphNode: GraphNode): string[] {
    const targets = new Set<string>();
    const owner = state.nodes.get(graphNode.id)?.parsed?.owner_session;
    if (owner) targets.add(owner);
    const gateMode = typeof graphNode.gate_mode === 'string' && graphNode.gate_mode ? graphNode.gate_mode : 'human';
    if (gateMode.startsWith('role:')) {
      const role = gateMode.slice('role:'.length);
      for (const [sessionId, binding] of Object.entries(state.acl.sessions)) {
        if ((binding.roles ?? []).includes(role)) targets.add(sessionId);
      }
    }
    if (targets.size === 0) {
      // Fall back to sessions bound to the pipeline_controller role.
      for (const [sessionId, binding] of Object.entries(state.acl.sessions)) {
        if ((binding.roles ?? []).includes('pipeline_controller')) targets.add(sessionId);
      }
    }
    return [...targets];
  }

  private async runAutomation(state: BoardState): Promise<{ advanced: string[]; rules: PatchEffects['rules'] }> {
    const effects: PatchEffects['rules'] = [];
    const advanced: string[] = [];
    if (state.graph.paused === true || state.graphError) return { advanced, rules: effects };
    if (!state.dirExists) return { advanced, rules: effects };
    const autoMode = state.graph.automation?.auto_advance !== false;
    const statuses = new Map<string, NodeStatus>();
    for (const graphNode of state.graph.nodes) {
      statuses.set(graphNode.id, nodeStatusOf(state.nodes.get(graphNode.id)));
    }
    const statusOf = (id: string): NodeStatus | null => statuses.get(id) ?? null;
    const writes = new Map<string, string | null>();
    const notifications: { sessionId: string; text: string }[] = [];

    // ---- rules ----
    const activeKeys = new Set<string>();
    const rules = state.graph.automation?.rules ?? [];
    for (const rule of rules) {
      if (rule.enabled === false) continue;
      if (!rule.on || rule.notify.length === 0) continue;
      for (const graphNode of state.graph.nodes) {
        const status = statuses.get(graphNode.id) ?? 'pending';
        if (!evaluateStatusExpr(rule.on, status)) continue;
        const key = `${rule.on}|${graphNode.id}|${status}`;
        activeKeys.add(key);
        if (state.automationState.notified[key]) continue;
        const title = graphNode.title || state.nodes.get(graphNode.id)?.parsed?.title || graphNode.id;
        for (const sessionId of rule.notify) {
          const message = `[协作画布] 画板「${state.boardTitle}」节点「${title}」（${graphNode.id}）状态为 ${status}，命中规则 ${rule.on}。`;
          notifications.push({ sessionId, text: message });
          effects.push({ rule: rule.on, session: sessionId, node_id: graphNode.id, status });
        }
      }
    }
    const previousKeys = Object.keys(state.automationState.notified);
    let automationChanged = previousKeys.length !== activeKeys.size || previousKeys.some((key) => !activeKeys.has(key));

    // ---- readiness ----
    if (autoMode) {
      for (const graphNode of state.graph.nodes) {
        const node = state.nodes.get(graphNode.id);
        if (!node || !node.exists || !node.raw || !node.parsed) continue;
        // Externally linked Markdown files are never rewritten by automation.
        if (!node.internal) continue;
        // Never rewrite a file whose front matter failed to parse: the human
        // must fix it first (it would mask the error and destroy raw text).
        if (node.parsed.degraded) continue;
        if (node.parsed.status !== 'pending') continue;
        const frozen = this.effectiveFrozen(state.layout, graphNode.id);
        if (frozen) continue;
        const incoming = state.graph.edges.filter((edge) => edge.to === graphNode.id && edge.edge_type !== 'loop_back');
        const satisfied = incoming.every((edge) => {
          const fromStatus = statusOf(edge.from);
          if (fromStatus !== 'done') return false;
          if (edge.edge_type === 'conditional' || edge.condition) {
            return evaluateEdgeCondition(edge.condition ?? '', edge.from, graphNode.id, statusOf);
          }
          return true;
        });
        if (!satisfied) continue;
        const kind = graphNode.kind ?? 'step';
        const targetStatus: NodeStatus = kind === 'gate' ? 'waiting_review' : 'ready';
        let nextRaw: string;
        try {
          nextRaw = patchFrontMatter(node.raw, { status: targetStatus });
        } catch (error) {
          this.log.warn?.('[weaveflow] readiness patch failed', graphNode.id, error);
          continue;
        }
        writes.set(node.sourceRel, nextRaw);
        advanced.push(graphNode.id);
        const title = graphNode.title || node.parsed.title || graphNode.id;
        if (targetStatus === 'ready') {
          const owner = node.parsed.owner_session;
          if (owner) {
            notifications.push({
              sessionId: owner,
              text: `[协作画布] 画板「${state.boardTitle}」节点「${title}」（${graphNode.id}）已就绪，可以开始执行。`,
            });
          }
        } else {
          for (const sessionId of this.gateNotifyTargets(state, graphNode)) {
            notifications.push({
              sessionId,
              text: `[协作画布] 画板「${state.boardTitle}」审批门「${title}」（${graphNode.id}）等待审批。`,
            });
          }
        }
      }
    }

    if (writes.size > 0) {
      await this.commitWrites(state, writes, {
        source: 'automation',
        actor: { kind: 'system', name: 'automation' },
        ops: [],
        changes: advanced.map((id) => `auto:${id}`),
        pushUndo: false,
        clearRedo: false,
      });
    }
    if (automationChanged) {
      state.automationState = { notified: Object.fromEntries([...activeKeys].map((key) => [key, this.nowIso()])) };
      try {
        await this.writeAtomic(state.automationRel, JSON.stringify({ notified: state.automationState.notified }, null, 2) + '\n', { echo: true });
      } catch (error) {
        this.log.warn?.('[weaveflow] 保存 automation 状态失败', error);
      }
    }
    for (const item of notifications) {
      await this.notify(item.sessionId, item.text);
    }
    return { advanced, rules: effects };
  }

  // -------------------------------------------------------------------------
  // Commit pipeline
  // -------------------------------------------------------------------------

  private async readDiskOrNull(rel: string): Promise<string | null> {
    try {
      return await fsp.readFile(this.abs(rel), 'utf8');
    } catch {
      return null;
    }
  }

  private async writeJsonCanvasForState(state: BoardState): Promise<void> {
    if (this.opts.exportJsonCanvas === false) return;
    try {
      const pending = this.pendingProposalCounts(state);
      const nodes: NodeSummary[] = [];
      for (const graphNode of state.graph.nodes) {
        const node = state.nodes.get(graphNode.id);
        if (node) nodes.push(this.summarizeNode(state, graphNode, node, state.layout, pending, {}));
      }
      const content = toJsonCanvas({ graph: state.graph, layout: state.layout, nodes });
      await this.writeAtomic(`${state.boardDirRel}/${state.meta.id}.canvas`, content, { echo: true });
    } catch (error) {
      this.log.warn?.('[weaveflow] 导出 .canvas 失败', error);
    }
  }

  private async commitWrites(
    state: BoardState,
    writesInput: Map<string, string | null>,
    meta: {
      source: HistorySource;
      actor: PatchActor;
      ops?: CanvasOp[];
      ticket_id?: string;
      changes?: string[];
      pushUndo?: boolean;
      clearRedo?: boolean;
      undo_of?: string;
      silent?: boolean;
    },
  ): Promise<{ rev: number; changed: boolean }> {
    const writes = new Map<string, string | null>();
    for (const [rel, content] of writesInput) {
      if (!isInsideRel(rel)) throw new OpError('INVALID_PATH', `非法写入路径：${rel}`);
      if (rel.startsWith(`${CANVAS_DIR}/`)) continue; // internal files are handled by their own savers
      writes.set(posixNormalize(rel), content);
    }
    const layoutRel = state.layoutRel;
    const boardRel = state.boardMdRel;
    const nextRev = state.rev + 1;
    // Never accept a layout.json without the new revision.
    if (writes.has(layoutRel)) {
      const parsed = parseLayoutJson(writes.get(layoutRel) ?? '{}').layout;
      parsed.rev = nextRev;
      writes.set(layoutRel, renderLayoutJson(parsed));
    }
    const beforePaths = new Set<string>(writes.keys());
    if (!writes.has(layoutRel)) {
      beforePaths.add(layoutRel);
      writes.set(layoutRel, renderLayoutJson({ ...state.layout, rev: nextRev }));
    }
    if (writes.has(boardRel) && writes.get(boardRel) !== null && !writes.get(boardRel)?.endsWith('\n')) {
      writes.set(boardRel, ensureNewline(writes.get(boardRel) as string) as string);
    }
    const before: Record<string, string | null> = {};
    for (const rel of beforePaths) before[rel] = await this.readDiskOrNull(rel);

    // Detect actual changes.
    let anyChange = false;
    for (const [rel, content] of writes) {
      if ((before[rel] ?? null) !== content) {
        anyChange = true;
        break;
      }
    }
    if (!anyChange && meta.source === 'patch') {
      // The only difference may be the rev bump in layout.json; treat this as no-op.
      return { rev: state.rev, changed: false };
    }

    for (const [rel, content] of writes) {
      if (content === null) await this.removeFile(rel);
      else await this.writeAtomic(rel, content, { echo: true });
    }

    state.rev = nextRev;
    await this.reloadBoard(state, {
      revOverride: nextRev,
      persistLayout: true,
      suppressFrozenAlert: true,
      external: false,
    });

    // Capture after contents for history/undo.
    const after: Record<string, string | null> = {};
    const finalBefore: Record<string, string | null> = {};
    const candidatePaths = new Set<string>([...writes.keys(), layoutRel]);
    for (const rel of candidatePaths) {
      const afterContent = await this.readDiskOrNull(rel);
      const beforeContent = rel in before ? before[rel] : await this.readDiskOrNull(rel);
      if (beforeContent !== afterContent) {
        after[rel] = afterContent;
        finalBefore[rel] = beforeContent;
      }
    }
    if (Object.keys(after).length === 0) {
      // Only internal/rev changes happened; keep the rev bump but nothing to undo.
      await this.writeJsonCanvasForState(state);
      if (!meta.silent) this.emit(state.meta.id, meta.source);
      return { rev: state.rev, changed: true };
    }
    const totalSize = Object.values(after).reduce((sum, value) => sum + (value?.length ?? 0), 0) +
      Object.values(finalBefore).reduce((sum, value) => sum + (value?.length ?? 0), 0);
    const undoable = meta.pushUndo !== false && totalSize < 800_000;
    const record: HistoryRecord = {
      id: `op_${randomTag()}`,
      rev: nextRev,
      ts: this.nowIso(),
      actor: meta.actor,
      source: meta.source,
      ...(meta.ops && meta.ops.length > 0 ? { ops: meta.ops } : {}),
      ...(meta.changes && meta.changes.length > 0 ? { changes: meta.changes } : {}),
      ...(meta.ticket_id ? { ticket_id: meta.ticket_id } : {}),
      undoable,
      ...(undoable ? { before: finalBefore, after } : {}),
      ...(meta.undo_of ? { undo_of: meta.undo_of } : {}),
    };
    try {
      const line = JSON.stringify(record) + '\n';
      await fsp.mkdir(path.dirname(this.abs(state.opsRel)), { recursive: true });
      await fsp.appendFile(this.abs(state.opsRel), line, 'utf8');
    } catch (error) {
      this.log.warn?.('[weaveflow] 追加 ops.jsonl 失败', error);
    }
    if (undoable) {
      state.undoStack.push(record);
      if (state.undoStack.length > 50) state.undoStack.shift();
      if (meta.clearRedo !== false) state.redoStack = [];
    }
    await this.writeJsonCanvasForState(state);
    if (!meta.silent) this.emit(state.meta.id, meta.source);
    return { rev: state.rev, changed: true };
  }

  // -------------------------------------------------------------------------
  // Simulation / op application
  // -------------------------------------------------------------------------

  private cloneVirtual(state: BoardState, nextRev: number): VirtualContext {
    const nodes = new Map<string, VirtualNode>();
    for (const [id, node] of state.nodes) {
      nodes.set(id, {
        id,
        sourceRaw: node.sourceRaw,
        sourceRel: node.sourceRel,
        internal: node.internal,
        exists: node.exists,
        raw: node.raw,
        parsed: node.parsed ? clone(node.parsed) : null,
        outputs: clone(node.outputs),
        notes: clone(node.notes),
      });
    }
    return {
      state,
      graph: clone(state.graph),
      layout: clone(state.layout),
      boardMd: state.boardMd,
      boardTitle: state.boardTitle,
      nodes,
      writes: new Map(),
      boardDirty: false,
      layoutDirty: false,
      changes: [],
      nextRev,
      touchedNodeIds: new Set(),
      touchedEdgeIds: new Set(),
      touchedGroupIds: new Set(),
      touchedStickyIds: new Set(),
    };
  }

  private virtualNode(ctx: VirtualContext, nodeId: string): GraphNode {
    const node = ctx.graph.nodes.find((item) => item.id === nodeId);
    if (!node) throw new OpError('NODE_NOT_FOUND', `节点不存在：${nodeId}`);
    return node;
  }

  private virtualRuntime(ctx: VirtualContext, nodeId: string): VirtualNode {
    const graphNode = this.virtualNode(ctx, nodeId);
    let node = ctx.nodes.get(nodeId);
    if (!node) {
      const resolved = this.resolveSource(ctx.state.meta, graphNode);
      node = {
        id: nodeId,
        sourceRaw: resolved.sourceRaw,
        sourceRel: resolved.sourceRel,
        internal: resolved.internal,
        exists: false,
        raw: null,
        parsed: null,
        outputs: [],
        notes: [],
      };
      ctx.nodes.set(nodeId, node);
    }
    return node;
  }

  private setVirtualRaw(ctx: VirtualContext, nodeId: string, raw: string | null, options: { write?: boolean } = {}): void {
    const graphNode = this.virtualNode(ctx, nodeId);
    const node = this.virtualRuntime(ctx, nodeId);
    node.raw = raw;
    node.exists = raw !== null;
    if (raw !== null) {
      try {
        node.parsed = this.parseNode(ctx.state.meta, graphNode, node.sourceRel, raw);
        node.outputs = node.parsed.outputs;
      } catch {
        node.parsed = null;
        node.outputs = [];
      }
    } else {
      node.parsed = null;
      node.outputs = [];
    }
    if (options.write !== false) {
      ctx.writes.set(node.sourceRel, raw);
      ctx.touchedNodeIds.add(nodeId);
    }
  }

  private createNodeRawFor(
    ctx: VirtualContext,
    nodeId: string,
    input: {
      title: string;
      status?: NodeStatus;
      summary?: string;
      blocker_reason?: string | null;
      next_action?: string | null;
      tags?: string[];
      owner_session?: string | null;
      owner_role?: string | null;
      body?: string;
      outputs?: ArtifactInput[];
    },
  ): string {
    return createNodeMarkdown({
      id: nodeId,
      title: input.title,
      status: input.status ?? 'pending',
      summary: input.summary,
      blocker_reason: input.blocker_reason,
      next_action: input.next_action,
      tags: input.tags,
      owner_session: input.owner_session,
      owner_role: input.owner_role,
      outputs: input.outputs,
      body: input.body,
    });
  }

  private nextFreePosition(ctx: VirtualContext, width: number, height: number): { x: number; y: number } {
    let maxBottom = 60;
    let maxRight = 60;
    for (const node of Object.values(ctx.layout.nodes)) {
      maxBottom = Math.max(maxBottom, node.y + (node.height ?? DEFAULT_NODE_HEIGHT));
      maxRight = Math.max(maxRight, node.x + (node.width ?? DEFAULT_NODE_WIDTH));
    }
    // Prefer a new row below everything; keep it simple and deterministic.
    const index = Object.keys(ctx.layout.nodes).length;
    return { x: 80 + (index % 3) * (width + 48), y: maxBottom + 48 };
  }

  private ensureFrontMatterRaw(ctx: VirtualContext, nodeId: string, titleFallback?: string): string {
    const graphNode = this.virtualNode(ctx, nodeId);
    const node = this.virtualRuntime(ctx, nodeId);
    if (node.raw !== null) return node.raw;
    return this.createNodeRawFor(ctx, nodeId, {
      title: graphNode.title || titleFallback || nodeId,
      body: `# ${graphNode.title || titleFallback || nodeId}\n`,
    });
  }

  private async applyOp(ctx: VirtualContext, op: CanvasOp, actor: PatchActor): Promise<void> {
    const rawOp = op as any;
    if (!rawOp || typeof rawOp.op !== 'string') throw new OpError('INVALID_OP', '操作缺少 op 字段');
    if (!KNOWN_OPS.has(rawOp.op)) throw new OpError('INVALID_OP', `未知操作：${rawOp.op}`);
    const state = ctx.state;
    const actorLabel = actor.kind === 'human' ? 'human' : actor.kind === 'system' ? 'system' : actor.session_id || 'session';

    switch (op.op) {
      case 'add_node': {
        const input = op.node ?? {};
        let nodeId: string;
        if (input.id !== undefined && input.id !== null && String(input.id).trim() !== '') {
          const normalized = normalizeNodeId(input.id);
          if (!normalized) throw new OpError('INVALID_REQUEST', `节点 id 非法：${String(input.id)}`);
          if (ctx.graph.nodes.some((node) => node.id === normalized)) {
            throw new OpError('NODE_EXISTS', `节点已存在：${normalized}`);
          }
          nodeId = normalized;
        } else {
          const base = slugify(input.title || 'step', 'step').replace(/[^a-zA-Z0-9\u4e00-\u9fff_.-]/g, '-') || 'step';
          let candidate = base;
          let suffix = 2;
          while (ctx.graph.nodes.some((node) => node.id === candidate)) {
            candidate = `${base}-${suffix}`;
            suffix += 1;
          }
          nodeId = candidate;
        }
        const kindRaw = input.kind ?? 'step';
        if (!isNodeKind(kindRaw)) throw new OpError('INVALID_REQUEST', `未知节点类型：${String(kindRaw)}`);
        const statusRaw = input.status ?? 'pending';
        if (!isNodeStatus(statusRaw)) throw new OpError('INVALID_REQUEST', `未知状态：${String(statusRaw)}`);
        const title = String(input.title ?? '').trim() || nodeId;
        const resolved = this.resolveNewSource(state.meta, nodeId, input.source);
        let existingRaw: string | null = null;
        try {
          existingRaw = await fsp.readFile(this.abs(resolved.sourceRel), 'utf8');
        } catch {
          existingRaw = null;
        }
        let finalRaw: string;
        let created = false;
        if (existingRaw !== null) {
          finalRaw = existingRaw;
        } else {
          finalRaw = this.createNodeRawFor(ctx, nodeId, {
            title,
            status: statusRaw,
            summary: input.summary,
            blocker_reason: input.blocker_reason,
            next_action: input.next_action,
            tags: input.tags,
            owner_session: input.owner_session,
            owner_role: input.owner_role,
            body: input.body,
          });
          created = true;
        }
        const graphNode: GraphNode = {
          id: nodeId,
          kind: kindRaw,
          source: resolved.sourceRaw,
          title,
        };
        if (resolved.internal) {
          graphNode.source = `nodes/${nodeId}.md`;
        } else if (resolved.base === 'workspace') {
          graphNode.source_base = 'workspace';
        } else {
          graphNode.source_base = 'board';
        }
        if (kindRaw === 'gate') graphNode.gate_mode = input.gate_mode || 'human';
        else if (input.gate_mode) graphNode.gate_mode = input.gate_mode;
        if (input.target_board) graphNode.target_board = input.target_board;
        ctx.graph.nodes.push(graphNode);
        const node: VirtualNode = {
          id: nodeId,
          sourceRaw: resolved.sourceRaw,
          sourceRel: resolved.sourceRel,
          internal: resolved.internal,
          exists: finalRaw !== null,
          raw: finalRaw,
          parsed: existingRaw !== null ? null : null,
          outputs: [],
          notes: [],
        };
        ctx.nodes.set(nodeId, node);
        const parsed = this.parseNode(state.meta, graphNode, resolved.sourceRel, finalRaw);
        node.parsed = parsed;
        node.outputs = parsed.outputs;
        if (created) {
          ctx.writes.set(resolved.sourceRel, finalRaw);
          ctx.touchedNodeIds.add(nodeId);
        }
        // layout
        const layoutInput = op.layout ?? {};
        const groupId = layoutInput.group_id ?? null;
        let x = layoutInput.x;
        let y = layoutInput.y;
        if (groupId !== null) {
          const group = ctx.layout.groups.find((item) => item.id === groupId);
          if (!group) throw new OpError('GROUP_NOT_FOUND', `分组不存在：${groupId}`);
          if (x === undefined) x = group.x + 24 + ((ctx.layout.nodes ? Object.keys(ctx.layout.nodes).length : 0) % 4) * 24;
          if (y === undefined) y = group.y + 48 + ((ctx.layout.nodes ? Object.keys(ctx.layout.nodes).length : 0) % 4) * 20;
        } else {
          const free = this.nextFreePosition(ctx, layoutInput.width ?? DEFAULT_NODE_WIDTH, layoutInput.height ?? DEFAULT_NODE_HEIGHT);
          if (x === undefined) x = free.x;
          if (y === undefined) y = free.y;
        }
        const finalX = x ?? 80;
        const finalY = y ?? 80;
        ctx.layout.nodes[nodeId] = {
          x: Math.round(finalX),
          y: Math.round(finalY),
          width: Math.round(layoutInput.width ?? DEFAULT_NODE_WIDTH),
          height: Math.round(layoutInput.height ?? DEFAULT_NODE_HEIGHT),
          group_id: groupId,
          color: null,
          frozen: false,
          frozen_by: null,
        };
        ctx.layoutDirty = true;
        ctx.boardDirty = true;
        ctx.touchedNodeIds.add(nodeId);
        ctx.changes.push(`新增节点 ${title}（${nodeId}）`);
        break;
      }
      case 'remove_node': {
        const nodeId = op.node_id;
        const graphNode = this.virtualNode(ctx, nodeId);
        const node = this.virtualRuntime(ctx, nodeId);
        if (op.delete_file !== false && node.internal) {
          ctx.writes.set(node.sourceRel, null);
          const notesRel = posixNormalize(path.posix.join(state.boardDirRel, 'nodes', `${nodeId}.notes.jsonl`));
          ctx.writes.set(notesRel, null);
        }
        ctx.graph.nodes = ctx.graph.nodes.filter((item) => item.id !== nodeId);
        ctx.graph.edges = ctx.graph.edges.filter((edge) => edge.from !== nodeId && edge.to !== nodeId);
        delete ctx.layout.nodes[nodeId];
        ctx.nodes.delete(nodeId);
        ctx.boardDirty = true;
        ctx.layoutDirty = true;
        ctx.touchedNodeIds.add(nodeId);
        for (const edge of state.graph.edges) {
          if (edge.from === nodeId || edge.to === nodeId) ctx.touchedEdgeIds.add(edge.id);
        }
        ctx.changes.push(`删除节点 ${graphNode.title || nodeId}（${nodeId}）`);
        break;
      }
      case 'update_node': {
        const nodeId = op.node_id;
        const graphNode = this.virtualNode(ctx, nodeId);
        const patch = op.patch ?? {};
        if (patch.status !== undefined && !isNodeStatus(patch.status)) {
          throw new OpError('INVALID_REQUEST', `未知状态：${String(patch.status)}`);
        }
        if (patch.kind !== undefined && !isNodeKind(patch.kind)) {
          throw new OpError('INVALID_REQUEST', `未知节点类型：${String(patch.kind)}`);
        }
        if (patch.tags !== undefined && (!Array.isArray(patch.tags) || patch.tags.some((item) => typeof item !== 'string'))) {
          throw new OpError('INVALID_REQUEST', 'tags 必须是字符串数组');
        }
        let raw = this.ensureFrontMatterRaw(ctx, nodeId, patch.title);
        const fmUpdates: Record<string, unknown> = {};
        if (patch.title !== undefined) {
          const title = String(patch.title).trim();
          if (title === '') throw new OpError('INVALID_REQUEST', '标题不能为空');
          fmUpdates.title = title;
          graphNode.title = title;
          ctx.boardDirty = true;
        }
        if (patch.status !== undefined) fmUpdates.status = patch.status;
        if (patch.summary !== undefined) fmUpdates.summary = String(patch.summary);
        if (patch.blocker_reason !== undefined) fmUpdates.blocker_reason = asOptionalText(patch.blocker_reason);
        if (patch.next_action !== undefined) fmUpdates.next_action = asOptionalText(patch.next_action);
        if (patch.tags !== undefined) fmUpdates.tags = patch.tags;
        if (patch.owner_session !== undefined) fmUpdates.owner_session = patch.owner_session ?? null;
        if (patch.owner_role !== undefined) fmUpdates.owner_role = patch.owner_role ?? null;
        if (Object.keys(fmUpdates).length > 0) {
          raw = patchFrontMatter(raw, fmUpdates);
          if (patch.title !== undefined && /^#\s+/m.test(raw)) {
            raw = setNodeTitle(raw, String(patch.title).trim());
          }
          this.setVirtualRaw(ctx, nodeId, raw);
        }
        if (patch.kind !== undefined) {
          graphNode.kind = patch.kind;
          if (patch.kind === 'gate' && !graphNode.gate_mode) graphNode.gate_mode = 'human';
          ctx.boardDirty = true;
          ctx.layoutDirty = true;
        }
        if (patch.gate_mode !== undefined) {
          if (patch.gate_mode === null || patch.gate_mode === '') delete graphNode.gate_mode;
          else graphNode.gate_mode = String(patch.gate_mode);
          ctx.boardDirty = true;
        }
        if (patch.target_board !== undefined) {
          if (patch.target_board === null || patch.target_board === '') delete graphNode.target_board;
          else graphNode.target_board = String(patch.target_board);
          ctx.boardDirty = true;
        }
        if (patch.source !== undefined) {
          this.applyRelink(ctx, nodeId, String(patch.source));
        }
        ctx.touchedNodeIds.add(nodeId);
        ctx.changes.push(`更新节点 ${nodeId}`);
        break;
      }
      case 'update_node_body': {
        const nodeId = op.node_id;
        this.virtualNode(ctx, nodeId);
        const raw = this.ensureFrontMatterRaw(ctx, nodeId);
        let next: string;
        try {
          next = replaceBody(raw, String(op.content ?? ''));
        } catch (error: any) {
          throw new OpError('PARSE_ERROR', String(error?.message ?? error));
        }
        this.setVirtualRaw(ctx, nodeId, next);
        ctx.changes.push(`更新节点正文 ${nodeId}`);
        break;
      }
      case 'replace_node_lines': {
        const nodeId = op.node_id;
        this.virtualNode(ctx, nodeId);
        const node = this.virtualRuntime(ctx, nodeId);
        if (node.raw === null) throw new OpError('NODE_NOT_FOUND', `节点文件不存在，无法按行替换：${nodeId}`);
        let next: string;
        try {
          next = replaceLines(node.raw, op.start_line, op.end_line, String(op.content ?? ''));
        } catch (error: any) {
          throw new OpError('INVALID_REQUEST', String(error?.message ?? error));
        }
        this.setVirtualRaw(ctx, nodeId, next);
        ctx.changes.push(`替换节点 ${nodeId} 第 ${op.start_line}-${op.end_line} 行`);
        break;
      }
      case 'add_edge': {
        const input = op.edge;
        if (!input || typeof input.from !== 'string' || typeof input.to !== 'string') {
          throw new OpError('INVALID_REQUEST', '边缺少 from/to');
        }
        if (input.from === input.to) throw new OpError('INVALID_REQUEST', '不允许自环边');
        if (!ctx.graph.nodes.some((node) => node.id === input.from)) throw new OpError('NODE_NOT_FOUND', `节点不存在：${input.from}`);
        if (!ctx.graph.nodes.some((node) => node.id === input.to)) throw new OpError('NODE_NOT_FOUND', `节点不存在：${input.to}`);
        let edgeId: string;
        if (input.id !== undefined && input.id !== null && String(input.id).trim() !== '') {
          edgeId = String(input.id).trim();
          if (ctx.graph.edges.some((edge) => edge.id === edgeId)) throw new OpError('EDGE_EXISTS', `边已存在：${edgeId}`);
        } else {
          const base = `e_${input.from}_${input.to}`.replace(/[^a-zA-Z0-9\u4e00-\u9fff_.-]/g, '_');
          edgeId = base;
          let suffix = 2;
          while (ctx.graph.edges.some((edge) => edge.id === edgeId)) {
            edgeId = `${base}_${suffix}`;
            suffix += 1;
          }
        }
        if (input.edge_type !== undefined && !isEdgeType(input.edge_type)) {
          throw new OpError('INVALID_REQUEST', `未知边类型：${String(input.edge_type)}`);
        }
        const edge: GraphEdge = {
          id: edgeId,
          from: input.from,
          to: input.to,
          edge_type: input.edge_type ?? 'normal',
          ...(input.label !== undefined ? { label: String(input.label) } : {}),
          ...(input.condition !== undefined ? { condition: String(input.condition) } : {}),
        };
        ctx.graph.edges.push(edge);
        ctx.boardDirty = true;
        ctx.touchedEdgeIds.add(edgeId);
        ctx.changes.push(`新增边 ${edgeId}`);
        break;
      }
      case 'update_edge': {
        const edge = ctx.graph.edges.find((item) => item.id === op.edge_id);
        if (!edge) throw new OpError('EDGE_NOT_FOUND', `边不存在：${op.edge_id}`);
        const patch = op.patch ?? {};
        if (patch.edge_type !== undefined) {
          if (!isEdgeType(patch.edge_type)) throw new OpError('INVALID_REQUEST', `未知边类型：${String(patch.edge_type)}`);
          edge.edge_type = patch.edge_type;
        }
        if (patch.from !== undefined) {
          if (!ctx.graph.nodes.some((node) => node.id === patch.from)) throw new OpError('NODE_NOT_FOUND', `节点不存在：${patch.from}`);
          edge.from = patch.from;
        }
        if (patch.to !== undefined) {
          if (!ctx.graph.nodes.some((node) => node.id === patch.to)) throw new OpError('NODE_NOT_FOUND', `节点不存在：${patch.to}`);
          edge.to = patch.to;
        }
        if (edge.from === edge.to) throw new OpError('INVALID_REQUEST', '不允许自环边');
        if (patch.label !== undefined) {
          if (patch.label === '') delete edge.label;
          else edge.label = String(patch.label);
        }
        if (patch.condition !== undefined) {
          if (patch.condition === '') delete edge.condition;
          else edge.condition = String(patch.condition);
        }
        ctx.boardDirty = true;
        ctx.touchedEdgeIds.add(edge.id);
        ctx.changes.push(`更新边 ${edge.id}`);
        break;
      }
      case 'remove_edge': {
        const index = ctx.graph.edges.findIndex((item) => item.id === op.edge_id);
        if (index === -1) throw new OpError('EDGE_NOT_FOUND', `边不存在：${op.edge_id}`);
        ctx.graph.edges.splice(index, 1);
        ctx.boardDirty = true;
        ctx.touchedEdgeIds.add(op.edge_id);
        ctx.changes.push(`删除边 ${op.edge_id}`);
        break;
      }
      case 'set_board_title': {
        const title = String(op.title ?? '').trim();
        if (title === '') throw new OpError('INVALID_REQUEST', '画板标题不能为空');
        ctx.boardTitle = title;
        ctx.graph.title = title;
        ctx.titleChanged = title;
        ctx.boardDirty = true;
        ctx.changes.push(`重命名画板为「${title}」`);
        break;
      }
      case 'set_paused': {
        ctx.graph.paused = op.paused === true;
        ctx.boardDirty = true;
        ctx.changes.push(ctx.graph.paused ? '暂停画板自动推进' : '恢复画板自动推进');
        break;
      }
      case 'set_automation': {
        if (op.automation === null || op.automation === undefined) {
          delete ctx.graph.automation;
        } else {
          const auto: NonNullable<BoardGraph['automation']> = {};
          if (op.automation.auto_advance !== undefined) auto.auto_advance = op.automation.auto_advance === true;
          if (Array.isArray(op.automation.rules)) {
            auto.rules = op.automation.rules
              .filter((rule) => rule && typeof rule.on === 'string' && Array.isArray(rule.notify))
              .map((rule) => {
                const item: AutomationRule = {
                  on: rule.on,
                  notify: rule.notify.filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== ''),
                };
                if (rule.enabled === false) item.enabled = false;
                else if (rule.enabled === true) item.enabled = true;
                return item;
              })
              .filter((rule) => rule.on.trim() !== '' && rule.notify.length > 0);
          }
          ctx.graph.automation = auto;
        }
        ctx.boardDirty = true;
        ctx.changes.push('更新自动化规则');
        break;
      }
      case 'set_node_layout': {
        this.virtualNode(ctx, op.node_id);
        const entry = ctx.layout.nodes[op.node_id] ?? {
          x: 80,
          y: 80,
          width: DEFAULT_NODE_WIDTH,
          height: DEFAULT_NODE_HEIGHT,
          group_id: null,
          color: null,
          frozen: false,
          frozen_by: null,
        };
        const patch = op.patch ?? {};
        for (const key of ['x', 'y', 'width', 'height'] as const) {
          const value = (patch as any)[key];
          if (value !== undefined) {
            if (typeof value !== 'number' || !Number.isFinite(value)) throw new OpError('INVALID_REQUEST', `${key} 必须是有限数字`);
            (entry as any)[key] = Math.round(value);
          }
        }
        if (patch.width !== undefined) entry.width = Math.max(80, entry.width ?? DEFAULT_NODE_WIDTH);
        if (patch.height !== undefined) entry.height = Math.max(48, entry.height ?? DEFAULT_NODE_HEIGHT);
        if (patch.group_id !== undefined) {
          if (patch.group_id !== null) {
            const group = ctx.layout.groups.find((item) => item.id === patch.group_id);
            if (!group) throw new OpError('GROUP_NOT_FOUND', `分组不存在：${patch.group_id}`);
          }
          entry.group_id = patch.group_id;
        }
        if (patch.color !== undefined) entry.color = patch.color;
        if (patch.frozen !== undefined) entry.frozen = patch.frozen === true;
        if (patch.frozen_by !== undefined) entry.frozen_by = patch.frozen_by;
        ctx.layout.nodes[op.node_id] = entry;
        ctx.layoutDirty = true;
        ctx.touchedNodeIds.add(op.node_id);
        break;
      }
      case 'set_layout': {
        for (const item of op.nodes ?? []) {
          if (!item || typeof item.id !== 'string') continue;
          if (!ctx.graph.nodes.some((node) => node.id === item.id)) continue;
          const entry = ctx.layout.nodes[item.id] ?? { x: 80, y: 80, width: DEFAULT_NODE_WIDTH, height: DEFAULT_NODE_HEIGHT, group_id: null };
          if (typeof item.x === 'number' && Number.isFinite(item.x)) entry.x = Math.round(item.x);
          if (typeof item.y === 'number' && Number.isFinite(item.y)) entry.y = Math.round(item.y);
          if (typeof item.width === 'number' && Number.isFinite(item.width)) entry.width = Math.max(80, Math.round(item.width));
          if (typeof item.height === 'number' && Number.isFinite(item.height)) entry.height = Math.max(48, Math.round(item.height));
          if (item.group_id !== undefined) {
            if (item.group_id !== null && !ctx.layout.groups.some((group) => group.id === item.group_id)) {
              throw new OpError('GROUP_NOT_FOUND', `分组不存在：${item.group_id}`);
            }
            entry.group_id = item.group_id;
          }
          ctx.layout.nodes[item.id] = entry;
          ctx.layoutDirty = true;
          ctx.touchedNodeIds.add(item.id);
        }
        for (const item of op.groups ?? []) {
          const group = ctx.layout.groups.find((entry) => entry.id === item.id);
          if (!group) continue;
          if (typeof item.x === 'number' && Number.isFinite(item.x)) group.x = Math.round(item.x);
          if (typeof item.y === 'number' && Number.isFinite(item.y)) group.y = Math.round(item.y);
          if (typeof item.width === 'number' && Number.isFinite(item.width)) group.width = Math.max(80, Math.round(item.width));
          if (typeof item.height === 'number' && Number.isFinite(item.height)) group.height = Math.max(60, Math.round(item.height));
          if (item.collapsed !== undefined) group.collapsed = item.collapsed === true;
          ctx.layoutDirty = true;
          ctx.touchedGroupIds.add(item.id);
        }
        for (const item of op.notes ?? []) {
          const note = ctx.layout.notes.find((entry) => entry.id === item.id);
          if (!note) continue;
          if (typeof item.x === 'number' && Number.isFinite(item.x)) note.x = Math.round(item.x);
          if (typeof item.y === 'number' && Number.isFinite(item.y)) note.y = Math.round(item.y);
          if (typeof item.width === 'number' && Number.isFinite(item.width)) note.width = Math.max(80, Math.round(item.width));
          if (typeof item.height === 'number' && Number.isFinite(item.height)) note.height = Math.max(60, Math.round(item.height));
          if (typeof item.text === 'string') note.text = item.text;
          ctx.layoutDirty = true;
          ctx.touchedStickyIds.add(item.id);
        }
        if (op.viewport) {
          const v = op.viewport;
          if (typeof v.x === 'number' && typeof v.y === 'number' && typeof v.zoom === 'number' && Number.isFinite(v.zoom) && v.zoom > 0.05) {
            ctx.layout.viewport = { x: v.x, y: v.y, zoom: Math.min(4, Math.max(0.05, v.zoom)) };
            ctx.layoutDirty = true;
          }
        }
        ctx.changes.push('调整布局');
        break;
      }
      case 'add_group': {
        const input = op.group ?? {};
        let groupId = typeof input.id === 'string' && input.id.trim() !== '' ? input.id.trim() : '';
        if (groupId !== '') {
          if (ctx.layout.groups.some((group) => group.id === groupId)) throw new OpError('GROUP_EXISTS', `分组已存在：${groupId}`);
        } else {
          let n = 1;
          while (ctx.layout.groups.some((group) => group.id === `grp_${n}`)) n += 1;
          groupId = `grp_${n}`;
        }
        const group: GroupLayout = {
          id: groupId,
          label: String(input.label ?? '分组').trim() || '分组',
          x: Math.round(typeof input.x === 'number' ? input.x : 80),
          y: Math.round(typeof input.y === 'number' ? input.y : 80),
          width: Math.round(typeof input.width === 'number' && input.width > 0 ? Math.max(120, input.width) : DEFAULT_GROUP_WIDTH),
          height: Math.round(typeof input.height === 'number' && input.height > 0 ? Math.max(80, input.height) : DEFAULT_GROUP_HEIGHT),
          collapsed: input.collapsed === true,
          color: input.color ?? null,
          frozen: false,
          frozen_by: null,
        };
        ctx.layout.groups.push(group);
        ctx.layoutDirty = true;
        ctx.touchedGroupIds.add(groupId);
        ctx.changes.push(`新建分组「${group.label}」`);
        break;
      }
      case 'update_group': {
        const group = ctx.layout.groups.find((item) => item.id === op.group_id);
        if (!group) throw new OpError('GROUP_NOT_FOUND', `分组不存在：${op.group_id}`);
        const patch = op.patch ?? {};
        if (patch.label !== undefined) group.label = String(patch.label).trim() || group.label;
        for (const key of ['x', 'y', 'width', 'height'] as const) {
          const value = (patch as any)[key];
          if (value !== undefined) {
            if (typeof value !== 'number' || !Number.isFinite(value)) throw new OpError('INVALID_REQUEST', `${key} 必须是有限数字`);
            (group as any)[key] = Math.round(value);
          }
        }
        if (patch.width !== undefined) group.width = Math.max(120, group.width);
        if (patch.height !== undefined) group.height = Math.max(80, group.height);
        if (patch.collapsed !== undefined) group.collapsed = patch.collapsed === true;
        if (patch.color !== undefined) group.color = patch.color;
        if (patch.frozen !== undefined) group.frozen = patch.frozen === true;
        if (patch.frozen_by !== undefined) group.frozen_by = patch.frozen_by;
        ctx.layoutDirty = true;
        ctx.touchedGroupIds.add(group.id);
        ctx.changes.push(`更新分组「${group.label}」`);
        break;
      }
      case 'remove_group': {
        const group = ctx.layout.groups.find((item) => item.id === op.group_id);
        if (!group) throw new OpError('GROUP_NOT_FOUND', `分组不存在：${op.group_id}`);
        ctx.layout.groups = ctx.layout.groups.filter((item) => item.id !== op.group_id);
        for (const node of Object.values(ctx.layout.nodes)) {
          if (node.group_id === op.group_id) node.group_id = null;
        }
        ctx.layoutDirty = true;
        ctx.touchedGroupIds.add(op.group_id);
        ctx.changes.push(`删除分组「${group.label}」`);
        break;
      }
      case 'add_sticky': {
        const input = op.note ?? {};
        let noteId = typeof input.id === 'string' && input.id.trim() !== '' ? input.id.trim() : '';
        if (noteId !== '') {
          if (ctx.layout.notes.some((note) => note.id === noteId)) throw new OpError('NOTE_EXISTS', `便签已存在：${noteId}`);
        } else {
          let n = 1;
          while (ctx.layout.notes.some((note) => note.id === `note_${n}`)) n += 1;
          noteId = `note_${n}`;
        }
        const note: StickyNote = {
          id: noteId,
          text: String(input.text ?? ''),
          x: Math.round(typeof input.x === 'number' ? input.x : 80),
          y: Math.round(typeof input.y === 'number' ? input.y : 80),
          width: Math.round(typeof input.width === 'number' && input.width > 0 ? Math.max(80, input.width) : DEFAULT_STICKY_WIDTH),
          height: Math.round(typeof input.height === 'number' && input.height > 0 ? Math.max(60, input.height) : DEFAULT_STICKY_HEIGHT),
          color: input.color ?? null,
          frozen: false,
        };
        ctx.layout.notes.push(note);
        ctx.layoutDirty = true;
        ctx.touchedStickyIds.add(noteId);
        ctx.changes.push('新建便签');
        break;
      }
      case 'update_sticky': {
        const note = ctx.layout.notes.find((item) => item.id === op.note_id);
        if (!note) throw new OpError('NOTE_NOT_FOUND', `便签不存在：${op.note_id}`);
        const patch = op.patch ?? {};
        if (patch.text !== undefined) note.text = String(patch.text);
        for (const key of ['x', 'y', 'width', 'height'] as const) {
          const value = (patch as any)[key];
          if (value !== undefined && typeof value === 'number' && Number.isFinite(value)) (note as any)[key] = Math.round(value);
        }
        if (patch.color !== undefined) note.color = patch.color;
        ctx.layoutDirty = true;
        ctx.touchedStickyIds.add(note.id);
        break;
      }
      case 'remove_sticky': {
        if (!ctx.layout.notes.some((item) => item.id === op.note_id)) throw new OpError('NOTE_NOT_FOUND', `便签不存在：${op.note_id}`);
        ctx.layout.notes = ctx.layout.notes.filter((item) => item.id !== op.note_id);
        ctx.layoutDirty = true;
        ctx.touchedStickyIds.add(op.note_id);
        ctx.changes.push('删除便签');
        break;
      }
      case 'set_frozen': {
        if (actor.kind !== 'human') throw new OpError('FORBIDDEN', '只有人类可以冻结或解冻节点');
        const frozen = op.frozen === true;
        const frozenBy = frozen ? op.by || actor.name || 'human' : null;
        if (op.target_kind === 'node') {
          const entry = ctx.layout.nodes[op.target_id];
          if (!entry) throw new OpError('NODE_NOT_FOUND', `节点不存在：${op.target_id}`);
          entry.frozen = frozen;
          entry.frozen_by = frozenBy;
          ctx.touchedNodeIds.add(op.target_id);
        } else {
          const group = ctx.layout.groups.find((item) => item.id === op.target_id);
          if (!group) throw new OpError('GROUP_NOT_FOUND', `分组不存在：${op.target_id}`);
          group.frozen = frozen;
          group.frozen_by = frozenBy;
          ctx.touchedGroupIds.add(op.target_id);
        }
        ctx.layoutDirty = true;
        ctx.changes.push(frozen ? `冻结 ${op.target_id}` : `解冻 ${op.target_id}`);
        break;
      }
      case 'attach_artifact': {
        const nodeId = op.node_id;
        const graphNode = this.virtualNode(ctx, nodeId);
        const output = op.output;
        if (!output || typeof output.path !== 'string' || output.path.trim() === '') {
          throw new OpError('INVALID_REQUEST', '产出缺少 path');
        }
        const cleanPath = posixNormalize(output.path.trim());
        if (!isInsideRel(cleanPath)) throw new OpError('INVALID_PATH', `产出路径越出工作区：${output.path}`);
        const raw = this.ensureFrontMatterRaw(ctx, nodeId);
        const node = this.virtualRuntime(ctx, nodeId);
        const current = node.parsed?.frontmatter?.outputs;
        const outputs: ArtifactInput[] = Array.isArray(current) ? clone(current) : [];
        const id = output.id?.trim() || `img_${sha256Hex(cleanPath).slice(0, 8)}`;
        const existingIndex = outputs.findIndex((item: any) => item && (item.id === id || item.path === cleanPath));
        const entry: ArtifactInput = {
          id,
          path: cleanPath,
          ...(output.caption !== undefined ? { caption: output.caption } : existingIndex >= 0 ? (typeof outputs[existingIndex]?.caption === 'string' ? { caption: (outputs[existingIndex] as any).caption } : {}) : {}),
          ...(output.pinned !== undefined ? { pinned: output.pinned } : {}),
          ...(output.version !== undefined ? { version: output.version } : {}),
        };
        if (existingIndex >= 0) outputs[existingIndex] = { ...outputs[existingIndex], ...entry };
        else outputs.push(entry);
        const next = patchFrontMatter(raw, { outputs });
        this.setVirtualRaw(ctx, nodeId, next);
        ctx.changes.push(`节点 ${nodeId} 关联产出 ${cleanPath}`);
        void graphNode;
        break;
      }
      case 'detach_artifact': {
        const nodeId = op.node_id;
        this.virtualNode(ctx, nodeId);
        const node = this.virtualRuntime(ctx, nodeId);
        const raw = this.ensureFrontMatterRaw(ctx, nodeId);
        const current = node.parsed?.frontmatter?.outputs;
        const target = node.outputs.find((item) => item.id === op.output_id);
        if (!target) throw new OpError('ARTIFACT_NOT_FOUND', `产出不存在：${op.output_id}`);
        const outputs = Array.isArray(current) ? clone(current) : [];
        const filtered = outputs.filter((item: any) => item && item.id !== op.output_id && item.path !== target.path);
        let next = patchFrontMatter(raw, filtered.length > 0 ? { outputs: filtered } : { outputs: undefined as unknown as ArtifactInput[] });
        if (filtered.length === 0) {
          // Remove the `outputs:` key entirely when no artifacts remain.
          next = this.removeFrontMatterKey(raw, 'outputs');
        }
        if (target.origin === 'markdown') {
          // Detaching a markdown-embedded image: remove its markdown occurrence as well.
          const escaped = target.path.split('/').pop()?.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') ?? '';
          if (escaped) {
            const fm = splitFrontMatter(next);
            const re = new RegExp(`!\\[[^\\]]*\\]\\([^)]*${escaped}[^)]*\\)\\s*`, 'g');
            const body = fm.body.replace(re, '');
            next = replaceBody(next, body);
          }
        }
        this.setVirtualRaw(ctx, nodeId, next);
        ctx.changes.push(`节点 ${nodeId} 移除产出 ${target.path}`);
        break;
      }
      case 'pin_artifact': {
        const nodeId = op.node_id;
        this.virtualNode(ctx, nodeId);
        const node = this.virtualRuntime(ctx, nodeId);
        const target = node.outputs.find((item) => item.id === op.output_id);
        if (!target) throw new OpError('ARTIFACT_NOT_FOUND', `产出不存在：${op.output_id}`);
        const raw = this.ensureFrontMatterRaw(ctx, nodeId);
        const current = node.parsed?.frontmatter?.outputs;
        const outputs: ArtifactInput[] = Array.isArray(current) ? clone(current) : [];
        const existingIndex = outputs.findIndex((item: any) => item && (item.id === target.id || item.path === target.path));
        const entry: ArtifactInput = { ...target, pinned: true };
        delete (entry as any).exists;
        delete (entry as any).mtime;
        delete (entry as any).origin;
        if (existingIndex >= 0) outputs[existingIndex] = { ...outputs[existingIndex], ...entry };
        else outputs.unshift(entry);
        const next = patchFrontMatter(raw, { outputs });
        this.setVirtualRaw(ctx, nodeId, next);
        ctx.changes.push(`置顶产出 ${target.path}`);
        break;
      }
      case 'append_directive': {
        const nodeId = op.node_id;
        this.virtualNode(ctx, nodeId);
        const text = String(op.text ?? '').trim();
        if (text === '') throw new OpError('INVALID_REQUEST', '批注内容不能为空');
        const node = this.virtualRuntime(ctx, nodeId);
        const raw = this.ensureFrontMatterRaw(ctx, nodeId);
        const next = appendDirective(raw, text, actorLabel);
        this.setVirtualRaw(ctx, nodeId, next);
        ctx.changes.push(`节点 ${nodeId} 追加指令`);
        break;
      }
      case 'gate_decision': {
        const nodeId = op.node_id;
        const graphNode = this.virtualNode(ctx, nodeId);
        const gateMode = typeof graphNode.gate_mode === 'string' && graphNode.gate_mode ? graphNode.gate_mode : 'human';
        if (actor.kind !== 'human' && gateMode === 'human') {
          throw new OpError('FORBIDDEN', '人工审批门只能由人类放行或驳回');
        }
        const raw = this.ensureFrontMatterRaw(ctx, nodeId);
        const node = this.virtualRuntime(ctx, nodeId);
        const status: NodeStatus = op.decision === 'approve' ? 'done' : 'blocked';
        let next = patchFrontMatter(raw, { status });
        const comment = typeof op.comment === 'string' ? op.comment.trim() : '';
        const label = op.decision === 'approve' ? '审批通过' : '审批驳回';
        next = appendDirective(next, comment ? `${label}：${comment}` : label, actorLabel);
        this.setVirtualRaw(ctx, nodeId, next);
        ctx.changes.push(`节点 ${nodeId} ${label}`);
        break;
      }
      case 'relink_source': {
        const nodeId = op.node_id;
        this.virtualNode(ctx, nodeId);
        this.applyRelink(ctx, nodeId, String(op.source ?? ''));
        ctx.changes.push(`节点 ${nodeId} 重新关联 ${op.source}`);
        break;
      }
      default:
        throw new OpError('INVALID_OP', `未知操作：${(op as any).op}`);
    }
  }

  private removeFrontMatterKey(raw: string, key: string): string {
    const fm = splitFrontMatter(raw);
    if (!fm.hasFrontmatter || fm.closeLine === 0) return raw;
    const eol: '\n' | '\r\n' = raw.includes('\r\n') ? '\r\n' : '\n';
    const normalized = raw.replace(/\r\n/g, '\n');
    const hasTrailing = normalized.endsWith('\n');
    const lines = normalized.split('\n');
    if (hasTrailing && lines[lines.length - 1] === '') lines.pop();
    const yamlStart = 1;
    const yamlEnd = fm.closeLine - 1;
    const yaml = lines.slice(yamlStart, yamlEnd);
    const topRe = /^([A-Za-z0-9_][A-Za-z0-9_.-]*)\s*:/;
    let start = -1;
    for (let i = 0; i < yaml.length; i += 1) {
      const line = yaml[i] ?? '';
      if (/^\s/.test(line)) continue;
      const match = topRe.exec(line);
      if (match && match[1] === key) {
        start = i;
        break;
      }
    }
    if (start === -1) return raw;
    let end = start + 1;
    while (end < yaml.length) {
      const line = yaml[end] ?? '';
      if (line.trim() === '') break;
      if (/^\s/.test(line)) end += 1;
      else break;
    }
    yaml.splice(start, end - start);
    const out = [...lines.slice(0, yamlStart), ...yaml, ...lines.slice(yamlEnd)].join('\n') + (hasTrailing ? '\n' : '');
    return eol === '\r\n' ? out.replace(/\n/g, '\r\n') : out;
  }

  private applyRelink(ctx: VirtualContext, nodeId: string, source: string): void {
    const graphNode = this.virtualNode(ctx, nodeId);
    const rawSource = source.trim();
    if (rawSource === '') throw new OpError('INVALID_REQUEST', 'source 不能为空');
    const resolved = this.resolveNewSource(ctx.state.meta, nodeId, rawSource);
    graphNode.source = resolved.internal ? `nodes/${nodeId}.md` : resolved.sourceRaw;
    if (resolved.internal) delete (graphNode as any).source_base;
    else (graphNode as any).source_base = resolved.base;
    const node = this.virtualRuntime(ctx, nodeId);
    node.sourceRaw = graphNode.source;
    node.sourceRel = resolved.sourceRel;
    node.internal = resolved.internal;
    let raw: string | null = null;
    try {
      raw = fs.readFileSync(this.abs(resolved.sourceRel), 'utf8');
    } catch {
      raw = null;
    }
    node.exists = raw !== null;
    node.raw = raw;
    node.parsed = raw !== null ? this.parseNode(ctx.state.meta, graphNode, resolved.sourceRel, raw) : null;
    node.outputs = node.parsed?.outputs ?? [];
    // Notes sidecar follows the node id, not the file.
    node.notes = node.notes ?? [];
    ctx.boardDirty = true;
    ctx.layoutDirty = true;
    ctx.touchedNodeIds.add(nodeId);
    if (!ctx.boardMd) ctx.boardDirty = true;
  }

  private opTouchesGraph(op: CanvasOp): boolean {
    if (GRAPH_TOUCHING_OPS.has(op.op)) return true;
    if (op.op === 'update_node') {
      const patch = op.patch as Record<string, unknown>;
      return ['title', 'kind', 'source', 'gate_mode', 'target_board'].some((key) => patch[key] !== undefined);
    }
    return false;
  }

  private async finalizeVirtual(ctx: VirtualContext): Promise<{ files: Map<string, string | null>; visual: PreviewVisual; boardChanged: boolean; layoutChanged: boolean }> {
    const state = ctx.state;
    const graph = ctx.graph;
    const layout = reconcileLayoutWithGraph(ctx.layout, graph);
    layout.rev = ctx.nextRev;
    const files = new Map<string, string | null>();

    // Layout: only emit it when geometry/groups/notes or the node set changed.
    // A pure content edit leaves layout.json out so previews show only the md diff.
    const layoutChanged =
      ctx.layoutDirty ||
      Object.keys(layout.nodes).length !== Object.keys(state.layout.nodes).length ||
      ctx.layout.groups.length !== state.layout.groups.length ||
      ctx.layout.notes.length !== state.layout.notes.length;
    if (layoutChanged) {
      files.set(state.layoutRel, renderLayoutJson(layout));
    }

    // Board markdown
    let boardChanged = false;
    if (ctx.boardDirty || ctx.titleChanged !== undefined) {
      let boardMd = ctx.boardMd;
      if (boardMd === null) {
        boardMd = renderNewBoardMd(state.meta.id, ctx.boardTitle, graph, '');
      } else {
        boardMd = replaceGraphBlock(boardMd, graph);
        if (ctx.titleChanged !== undefined) boardMd = setNodeTitle(boardMd, ctx.titleChanged);
      }
      if (!boardMd.endsWith('\n')) boardMd += '\n';
      if (boardMd !== state.boardMd) {
        files.set(state.boardMdRel, boardMd);
        boardChanged = true;
      }
    }

    // Explicit node writes
    for (const [rel, content] of ctx.writes) files.set(rel, content);

    // Build visual state from virtual graph/layout/nodes.
    const stateForVisual: BoardState = {
      ...state,
      graph,
      layout,
      boardTitle: ctx.boardTitle,
      nodes: new Map(),
    };
    const pendingByNode = new Map<string, number>();
    const publicNodes: NodeSummary[] = [];
    for (const graphNode of graph.nodes) {
      const vnode = ctx.nodes.get(graphNode.id);
      if (!vnode) continue;
      const runtime: NodeRuntime = {
        id: vnode.id,
        sourceRaw: vnode.sourceRaw,
        sourceRel: vnode.sourceRel,
        internal: vnode.internal,
        exists: vnode.exists,
        absPath: this.abs(vnode.sourceRel),
        raw: vnode.raw,
        parsed: vnode.parsed,
        fileIssues: [],
        outputs: vnode.outputs,
        notes: vnode.notes,
      };
      (stateForVisual.nodes as Map<string, NodeRuntime>).set(vnode.id, runtime);
      publicNodes.push(this.summarizeNode(stateForVisual, graphNode, runtime, layout, pendingByNode, {}));
    }
    const visual: PreviewVisual = {
      graph: clone(graph),
      layout: clone(layout),
      nodes: publicNodes,
      changed: {
        node_ids: [...ctx.touchedNodeIds],
        edge_ids: [...ctx.touchedEdgeIds],
        group_ids: [...ctx.touchedGroupIds],
        sticky_ids: [...ctx.touchedStickyIds],
      },
    };
    return { files, visual, boardChanged, layoutChanged };
  }

  private async previewFiles(
    state: BoardState,
    virtualFiles: Map<string, string | null>,
  ): Promise<{ files: FileSnapshot[]; writes: Map<string, string | null> }> {
    const candidates = new Map<string, string | null>();
    for (const [rel, content] of virtualFiles) candidates.set(rel, content);
    const files: FileSnapshot[] = [];
    const writes = new Map<string, string | null>();
    for (const [rel, after] of candidates) {
      const before = await this.readDiskOrNull(rel);
      if (before === after) continue;
      files.push({ path: rel, before, after });
      writes.set(rel, after);
    }
    return { files, writes };
  }

  // -------------------------------------------------------------------------
  // Permissions
  // -------------------------------------------------------------------------

  private actorForOptions(actor: PatchActor): PatchActor {
    return actor;
  }

  private queryFor(state: BoardState): PermissionQuery {
    return { boardId: state.meta.id, graph: state.graph, layout: state.layout, acl: state.acl, roles: state.roles };
  }

  private nodeTarget(state: BoardState, nodeId: string): PermissionTarget {
    const graphNode = state.graph.nodes.find((node) => node.id === nodeId);
    const runtime = state.nodes.get(nodeId);
    return {
      nodeId,
      ...(graphNode
        ? {
            node: {
              id: graphNode.id,
              kind: graphNode.kind,
              tags: runtime?.parsed?.tags ?? [],
              owner_session: runtime?.parsed?.owner_session ?? null,
              group_id: state.layout.nodes[nodeId]?.group_id ?? null,
            },
          }
        : {}),
    };
  }

  private checkAutoLayoutPermission(state: BoardState, ctx: VirtualContext, actor: PatchActor): CanvasError | null {
    if (actor.kind === 'human' || actor.kind === 'system') return null;
    const query: PermissionQuery = { ...this.queryFor(state), graph: ctx.graph, layout: ctx.layout };
    for (const group of ctx.layout.groups) {
      const decision = can(actor, 'layout.write', { groupId: group.id }, query);
      if (!decision.allowed) {
        return errorObject(decision.code ?? 'FORBIDDEN', `自动排版需要对分组 ${group.id} 的 layout.write 权限：${decision.reason ?? '缺少授权'}`);
      }
    }
    for (const node of ctx.graph.nodes) {
      const vnode = ctx.nodes.get(node.id);
      const target: PermissionTarget = {
        nodeId: node.id,
        node: {
          id: node.id,
          kind: (typeof node.kind === 'string' ? node.kind : 'step') as NodeKind,
          tags: vnode?.parsed?.tags ?? [],
          owner_session: vnode?.parsed?.owner_session ?? null,
          group_id: ctx.layout.nodes[node.id]?.group_id ?? null,
        },
      };
      const decision = can(actor, 'layout.write', target, query);
      if (!decision.allowed) {
        return errorObject(decision.code ?? 'FORBIDDEN', `自动排版需要对节点 ${node.id} 的 layout.write 权限：${decision.reason ?? '缺少授权'}`);
      }
    }
    return null;
  }

  private checkOpPermissions(
    state: BoardState,
    actor: PatchActor,
    op: CanvasOp,
    opIndex: number,
    options: { skipPermissions: boolean },
  ): CanvasError | null {
    const query = this.queryFor(state);
    let info: OpPermission;
    try {
      info = describeOp(op, { graph: state.graph, layout: state.layout });
    } catch (error: any) {
      return errorObject('INVALID_OP', `无法分析操作：${String(error?.message ?? error)}`, { op_index: opIndex });
    }
    // Freeze mutations are human-only regardless of capabilities.
    const anyOp = op as any;
    if (
      (op.op === 'set_node_layout' || op.op === 'update_group') &&
      anyOp.patch &&
      (Object.prototype.hasOwnProperty.call(anyOp.patch, 'frozen') || Object.prototype.hasOwnProperty.call(anyOp.patch, 'frozen_by')) &&
      actor.kind !== 'human'
    ) {
      return errorObject('FORBIDDEN', '只有人类可以冻结或解冻节点', { op_index: opIndex, op: op.op, code: 'FROZEN_BY_HUMAN' });
    }
    if (op.op === 'set_frozen' && actor.kind !== 'human') {
      return errorObject('FORBIDDEN', '只有人类可以冻结或解冻节点', { op_index: opIndex, op: op.op });
    }
    if (actor.kind === 'human' || actor.kind === 'system') return null;
    const resolveNode = (id: string) => {
      const graphNode = state.graph.nodes.find((node) => node.id === id);
      if (!graphNode) return null;
      const runtime = state.nodes.get(id);
      return {
        id: graphNode.id,
        kind: graphNode.kind,
        tags: runtime?.parsed?.tags ?? [],
        owner_session: runtime?.parsed?.owner_session ?? null,
        group_id: state.layout.nodes[id]?.group_id ?? null,
      };
    };
    const targets = info.targets.map((target) => enrichPermissionTarget(target, resolveNode, state.graph));
    if (options.skipPermissions) {
      // Ticket-covered ops skip capability checks, but freeze and human-only
      // guards remain in force.
      if (info.humanOnly) return errorObject('FORBIDDEN', '该操作仅限人类执行', { op_index: opIndex, op: op.op });
      for (const target of targets) {
        const frozen = isFrozenTarget(target, state.layout);
        if (frozen.frozen) {
          return errorObject('FROZEN_BY_HUMAN', frozenMessage(state, target, opIndex, op.op), {
            op_index: opIndex,
            op: op.op,
            target: target.nodeId ?? target.groupId ?? target.edgeId,
          });
        }
      }
      return null;
    }
    if (info.humanOnly) {
      return errorObject('FORBIDDEN', '该操作仅限人类执行', { op_index: opIndex, op: op.op });
    }
    for (const target of targets) {
      const frozen = isFrozenTarget(target, state.layout);
      if (frozen.frozen) {
        return errorObject('FROZEN_BY_HUMAN', frozenMessage(state, target, opIndex, op.op), {
          op_index: opIndex,
          op: op.op,
          target: target.nodeId ?? target.groupId ?? target.edgeId,
        });
      }
      for (const requirement of info.requirements) {
        const decision = canAny(actor, requirement, target, query);
        if (!decision.allowed) {
          return errorObject('FORBIDDEN', decision.reason || `缺少权限：${requirement.join(' 或 ')}`, {
            op_index: opIndex,
            op: op.op,
            capability: requirement,
            ...(decision.code ? { reason_code: decision.code } : {}),
            ...(target.nodeId ? { node_id: target.nodeId } : {}),
            ...(target.groupId ? { group_id: target.groupId } : {}),
            ...(target.edgeId ? { edge_id: target.edgeId } : {}),
          });
        }
      }
    }
    return null;
  }

  private async staleTicketLineNodeIds(state: BoardState, ticket: Ticket): Promise<{ nodeId: string; lines: [number, number] }[]> {
    const stale: { nodeId: string; lines: [number, number] }[] = [];
    for (const target of ticket.targets ?? []) {
      if (target.kind !== 'node_lines') continue;
      if (!target.sha256) continue;
      const node = state.nodes.get(target.node_id);
      if (!node || node.raw === null) {
        stale.push({ nodeId: target.node_id, lines: target.lines });
        continue;
      }
      let actual: string;
      try {
        actual = hashLines(node.raw, target.lines[0], target.lines[1]);
      } catch {
        stale.push({ nodeId: target.node_id, lines: target.lines });
        continue;
      }
      if (actual !== target.sha256) stale.push({ nodeId: target.node_id, lines: target.lines });
    }
    return stale;
  }

  // -------------------------------------------------------------------------
  // Public: snapshot / node detail
  // -------------------------------------------------------------------------

  private async buildBoardLinks(state: BoardState): Promise<Record<string, BoardLinkInfo>> {
    const links: Record<string, BoardLinkInfo> = {};
    const index = await this.ensureIndex();
    for (const graphNode of state.graph.nodes) {
      if (graphNode.kind !== 'board_link' || !graphNode.target_board) continue;
      const targetId = String(graphNode.target_board);
      if (links[targetId]) continue;
      const meta = index.boards.find((board) => board.id === targetId);
      if (!meta) {
        links[targetId] = { board_id: targetId, title: targetId, done: 0, total: 0, paused: false, missing: true };
        continue;
      }
      try {
        const target = await this.ensureBoardState(meta);
        let done = 0;
        for (const node of target.graph.nodes) {
          if (nodeStatusOf(target.nodes.get(node.id)) === 'done') done += 1;
        }
        links[targetId] = {
          board_id: targetId,
          title: target.boardTitle || meta.title,
          done,
          total: target.graph.nodes.length,
          paused: target.graph.paused === true,
          missing: false,
        };
      } catch {
        links[targetId] = { board_id: targetId, title: meta.title, done: 0, total: 0, paused: false, missing: true };
      }
    }
    return links;
  }

  private async snapshotFor(state: BoardState, actor: PatchActor): Promise<BoardSnapshot> {
    const index = await this.ensureIndex();
    await this.ensureInternal();
    const pendingByNode = this.pendingProposalCounts(state);
    const boardLinks = await this.buildBoardLinks(state);
    const nodes: NodeSummary[] = [];
    for (const graphNode of state.graph.nodes) {
      const node = state.nodes.get(graphNode.id);
      if (!node) continue;
      nodes.push(this.summarizeNode(state, graphNode, node, state.layout, pendingByNode, boardLinks));
    }
    const proposals = [...state.proposals]
      .sort((a, b) => (a.created_at < b.created_at ? 1 : -1))
      .map((proposal) => this.proposalSummary(proposal, state));
    const previews = (this.ticketStore?.listPreviews(state.meta.id) ?? []).filter((preview) => preview.status === 'pending');
    const meta = index.boards.find((board) => board.id === state.meta.id) ?? state.meta;
    let myRoles: string[] = [];
    let myCapabilities: Capability[] = [];
    if (actor.kind === 'human' || actor.kind === 'system') {
      myCapabilities = [...ALL_CAPABILITIES];
    } else if (actor.session_id) {
      myRoles = rolesOfSession(actor.session_id, state.acl);
      myCapabilities = sessionCapabilities(actor.session_id, state.acl, state.roles);
    }
    return {
      workspaceKey: this.root,
      board: { ...meta, title: state.boardTitle || meta.title },
      rev: state.rev,
      paused: state.graph.paused === true,
      graph: clone(state.graph),
      graph_error: state.graphError,
      nodes,
      edges: clone(state.graph.edges),
      layout: clone(state.layout),
      proposals,
      previews,
      alerts: this.publicAlerts(state.meta.id),
      acl_mode: state.acl.mode,
      board_links: boardLinks,
      my_roles: myRoles,
      my_capabilities: myCapabilities,
      server_time: this.nowFn().getTime(),
      ...(state.layoutRecovered ? { layout_recovered: true } : {}),
    };
  }

  async getSnapshot(boardId: string | undefined, actor: PatchActor): Promise<BoardSnapshot> {
    return this.enqueue(async () => {
      const state = await this.requireBoardState(boardId);
      const stale = await this.refreshBoardIfStale(state);
      if (stale) await this.runAutomation(state);
      return this.snapshotFor(state, actor);
    });
  }

  async getNodeDetail(boardId: string, nodeId: string): Promise<NodeDetail> {
    return this.enqueue(async () => {
      const state = await this.requireBoardState(boardId);
      if (await this.refreshBoardIfStale(state)) await this.runAutomation(state);
      const node = state.nodes.get(nodeId);
      if (!node) throw new OpError('NODE_NOT_FOUND', `节点不存在：${nodeId}`);
      const pending = this.pendingProposalCounts(state);
      const summary = this.summarizeNode(state, this.virtualNodeFromState(state, nodeId), node, state.layout, pending, await this.buildBoardLinks(state));
      return {
        board_id: state.meta.id,
        node: summary,
        raw: node.raw,
        body: node.parsed?.body ?? null,
        body_start_line: node.parsed?.bodyStartLine ?? 1,
        total_lines: node.raw !== null ? lineCount(node.raw) : 0,
        parsed: node.parsed ? clone(node.parsed) : null,
        notes: clone(node.notes),
        directives: clone(node.parsed?.directives ?? []),
        file_path: node.sourceRel,
        frontmatter: node.parsed?.frontmatter ? clone(node.parsed.frontmatter) : null,
      };
    });
  }

  /**
   * Read-only collaboration activity feed: newest-first merge of `ops.jsonl`
   * change records and node `notes.jsonl` entries. No raw file contents or
   * geometry are exposed; `limit` is clamped to 1..200.
   */
  async getBoardActivity(
    boardId: string | undefined,
    options: { limit?: number; include_notes?: boolean } = {},
  ): Promise<BoardActivityResult> {
    return this.enqueue(async () => {
      const state = await this.requireBoardState(boardId);
      if (await this.refreshBoardIfStale(state)) await this.runAutomation(state);
      const includeNotes = options.include_notes !== false;
      const rawLimit = Number(options.limit ?? 30);
      const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.floor(rawLimit))) : 30;
      const entries: ActivityEntry[] = [];
      const opsText = (await this.readText(state.opsRel)) ?? '';
      for (const line of opsText.split(/\r?\n/)) {
        if (!line.trim()) continue;
        let raw: any;
        try {
          raw = JSON.parse(line);
        } catch {
          continue;
        }
        if (!isRecord(raw)) continue;
        const source: ActivitySource =
          raw.source === 'patch' ||
          raw.source === 'preview_accept' ||
          raw.source === 'undo' ||
          raw.source === 'redo' ||
          raw.source === 'automation'
            ? raw.source
            : 'patch';
        const fallbackActor: ActivityActor =
          source === 'automation'
            ? { kind: 'system', name: 'automation' }
            : { kind: 'human', name: 'human' };
        const actor = normalizeActivityActor(raw.actor, fallbackActor);
        const recordOps: CanvasOp[] = Array.isArray(raw.ops)
          ? (raw.ops.filter((item: unknown): item is CanvasOp => isRecord(item) && typeof item.op === 'string') as CanvasOp[])
          : [];
        const nodeIds: string[] = [];
        const pushNodeId = (id: unknown) => {
          if (typeof id === 'string' && id !== '' && !nodeIds.includes(id)) nodeIds.push(id);
        };
        for (const op of recordOps) {
          for (const nodeId of this.opReferencedNodeIds(op)) pushNodeId(nodeId);
        }
        for (const container of [raw.after, raw.before]) {
          if (!isRecord(container)) continue;
          for (const rel of Object.keys(container)) pushNodeId(activityNodeIdFromRel(rel));
        }
        if (Array.isArray(raw.changes)) {
          for (const change of raw.changes) {
            if (typeof change === 'string' && change.startsWith('auto:')) pushNodeId(change.slice(5));
          }
        }
        let summary = '';
        if (recordOps.length > 0) {
          const parts: string[] = [];
          for (const op of recordOps.slice(0, 3)) {
            try {
              parts.push(describeOp(op, { graph: state.graph, layout: state.layout }).summary);
            } catch {
              parts.push(typeof (op as any).op === 'string' ? String((op as any).op) : '操作');
            }
          }
          summary = parts.join('；');
          if (recordOps.length > 3) summary += ` 等 ${recordOps.length} 项`;
        } else if (source === 'automation') {
          summary = nodeIds.length > 0 ? `自动推进 ${nodeIds.length} 个节点` : '自动更新画板';
        } else if (source === 'undo') {
          summary = nodeIds.length > 0 ? `撤销变更（涉及 ${nodeIds.length} 个节点）` : '撤销上一步变更';
        } else if (source === 'redo') {
          summary = nodeIds.length > 0 ? `重做变更（涉及 ${nodeIds.length} 个节点）` : '重做变更';
        } else if (source === 'preview_accept') {
          summary = nodeIds.length > 0 ? `接受预览并写入 ${nodeIds.length} 个节点` : '接受预览并写入';
        } else if (nodeIds.length > 0) {
          summary = `更新节点 ${nodeIds.slice(0, 3).join('、')}${nodeIds.length > 3 ? ' 等' : ''}`;
        } else {
          summary = '更新画板';
        }
        const entry: ActivityEntry = {
          id: typeof raw.id === 'string' && raw.id ? raw.id : `op_${entries.length}`,
          kind: 'change',
          ts: typeof raw.ts === 'string' && raw.ts ? raw.ts : new Date(0).toISOString(),
          actor,
          source,
          node_ids: nodeIds,
          summary,
        };
        if (typeof raw.rev === 'number' && Number.isFinite(raw.rev)) entry.rev = raw.rev;
        if (nodeIds[0]) entry.node_id = nodeIds[0];
        if (recordOps.length > 0) entry.ops = recordOps.map((op) => op.op);
        if (typeof raw.ticket_id === 'string' && raw.ticket_id) entry.ticket_id = raw.ticket_id;
        entries.push(entry);
      }
      if (includeNotes) {
        for (const node of state.nodes.values()) {
          for (const note of node.notes ?? []) {
            const noteActor: ActivityActor =
              note.author.kind === 'session'
                ? {
                    kind: 'session',
                    ...(note.author.session_id ? { session_id: note.author.session_id } : {}),
                    ...(note.author.role ? { role: note.author.role } : {}),
                  }
                : note.author.kind === 'system'
                  ? { kind: 'system', ...(note.author.name ? { name: note.author.name } : {}) }
                  : { kind: 'human', ...(note.author.name ? { name: note.author.name } : {}) };
            const label = NOTE_KIND_ACTIVITY_LABEL[note.kind] ?? note.kind;
            const verdictPart = note.verdict ? `（${note.verdict}）` : '';
            entries.push({
              id: note.id,
              kind: 'note',
              ts: note.ts,
              actor: noteActor,
              node_id: note.node_id,
              node_ids: [note.node_id],
              summary: `${label}${verdictPart}：${clipActivityText(note.text, 120)}`,
              note_kind: note.kind,
              ...(note.verdict ? { verdict: note.verdict } : {}),
              text: clipActivityText(note.text, 800),
            });
          }
        }
      }
      entries.sort((a, b) => {
        if (a.ts !== b.ts) return a.ts < b.ts ? 1 : -1;
        const revDiff = (b.rev ?? 0) - (a.rev ?? 0);
        if (revDiff !== 0) return revDiff;
        return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
      });
      return { board_id: state.meta.id, rev: state.rev, entries: entries.slice(0, limit) };
    });
  }

  /**
   * Recompute the grouped compound layout and persist it as a declarative
   * `set_layout` patch (so permissions, freeze checks and rev/CAS apply).
   */
  async autoLayout(
    boardId: string | undefined,
    options: { direction?: 'RIGHT' | 'DOWN'; base_rev?: number } = {},
    actor: PatchActor,
  ): Promise<PatchResult> {
    const direction: 'RIGHT' | 'DOWN' = options.direction === 'DOWN' ? 'DOWN' : 'RIGHT';
    let computed: { boardId: string; rev: number; op: CanvasOp } | null = null;
    try {
      computed = await this.enqueue(async () => {
        const state = await this.requireBoardState(boardId);
        if (await this.refreshBoardIfStale(state)) await this.runAutomation(state);
        const arranged = await computeBoardLayout(state.graph, state.layout, { direction });
        const op: CanvasOp = {
          op: 'set_layout',
          nodes: state.graph.nodes.map((node) => {
            const rect = arranged.nodes[node.id];
            return {
              id: node.id,
              ...(rect ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : {}),
              group_id: arranged.nodes[node.id]?.group_id ?? null,
            };
          }),
          groups: arranged.groups.map((group) => ({
            id: group.id,
            x: group.x,
            y: group.y,
            width: group.width,
            height: group.height,
            collapsed: group.collapsed === true,
          })),
        };
        return { boardId: state.meta.id, rev: state.rev, op };
      });
    } catch (error: any) {
      return {
        ok: false,
        applied: false,
        board_id: boardId ?? '',
        error: errorObject(error?.code ?? 'BOARD_NOT_FOUND', String(error?.message ?? error)),
      };
    }
    if (!computed) {
      return { ok: false, applied: false, board_id: boardId ?? '', error: errorObject('INTERNAL_ERROR', '自动排版计算失败') };
    }
    return this.patch(computed.boardId, [computed.op], {
      actor,
      base_rev: options.base_rev ?? computed.rev,
    });
  }

  private virtualNodeFromState(state: BoardState, nodeId: string): GraphNode {
    return state.graph.nodes.find((node) => node.id === nodeId) ?? { id: nodeId, kind: 'step' };
  }

  // -------------------------------------------------------------------------
  // Public: patch / propose / decide
  // -------------------------------------------------------------------------

  async patch(boardId: string | undefined, ops: CanvasOp[], options: PatchOptions): Promise<PatchResult> {
    return this.enqueue(() => this.applyPatchInternal(boardId, ops, options));
  }

  private async applyPatchInternal(
    boardId: string | undefined,
    ops: CanvasOp[],
    options: PatchOptions,
  ): Promise<PatchResult> {
    const actor = this.actorForOptions(options.actor);
    let state: BoardState;
    try {
      state = await this.requireBoardState(boardId);
    } catch (error: any) {
      return { ok: false, applied: false, board_id: boardId ?? '', error: errorObject(error?.code ?? 'BOARD_NOT_FOUND', String(error?.message ?? error)) };
    }
    if (await this.refreshBoardIfStale(state)) await this.runAutomation(state);
    const bid = state.meta.id;
    if (!Array.isArray(ops)) {
      return { ok: false, applied: false, board_id: bid, rev: state.rev, error: errorObject('INVALID_REQUEST', 'ops 必须是数组') };
    }
    if (ops.length === 0) {
      return { ok: true, applied: false, board_id: bid, rev: state.rev, changes: [], effects: {} };
    }
    if (ops.length > 200) {
      return { ok: false, applied: false, board_id: bid, rev: state.rev, error: errorObject('INVALID_REQUEST', '单次最多 200 个操作') };
    }
    if (options.base_rev !== undefined && options.base_rev !== state.rev) {
      return {
        ok: false,
        applied: false,
        board_id: bid,
        rev: state.rev,
        error: errorObject('CONFLICT', `画板已更新（当前 rev ${state.rev}，请求基于 ${options.base_rev}），请读取最新状态后重试`, {
          current_rev: state.rev,
          expected_rev: options.base_rev,
        }, state.rev),
      };
    }

    // Ticket handling (sessions only).
    let ticket: Ticket | undefined;
    let usedTicket = false;
    let allowedIndices: Set<number> = new Set(ops.map((_, index) => index));
    let outOfScope: { index: number; op: CanvasOp; reason: string; code: string }[] = [];
    let previewMode = false;
    if (options.ticket_id && actor.kind === 'session') {
      ticket = this.ticketStore?.get(options.ticket_id);
      if (!ticket) {
        return { ok: false, applied: false, board_id: bid, rev: state.rev, error: errorObject('TICKET_INVALID', `ticket 不存在：${options.ticket_id}`) };
      }
      const stale = await this.staleTicketLineNodeIds(state, ticket);
      // splitOpsByTicket handles expiry/used/wrong board/wrong session/range.
      const split = splitOpsByTicket(ticket, ops, { boardId: bid, graph: state.graph, layout: state.layout }, actor.session_id ?? '', this.nowFn());
      if (!split.ok) {
        return { ok: false, applied: false, board_id: bid, rev: state.rev, error: split.error ?? errorObject('TICKET_INVALID', 'ticket 无效'), ticket };
      }
      if (stale.length > 0) {
        const first = stale[0];
        return {
          ok: false,
          applied: false,
          board_id: bid,
          rev: state.rev,
          error: errorObject('TICKET_STALE', `ticket 引用的行范围已变化（节点 ${first.nodeId} 第 ${first.lines[0]}-${first.lines[1]} 行），请重新选择并申请授权`, { node_id: first.nodeId, lines: first.lines }),
          ticket,
        };
      }
      allowedIndices = new Set(split.allowed.map((item) => item.index));
      outOfScope = split.outOfScope;
      previewMode = ticket.review_mode === 'preview_then_accept';
    } else if (options.ticket_id && actor.kind === 'human') {
      ticket = this.ticketStore?.get(options.ticket_id);
    }

    const allowedEntries = [...allowedIndices].sort((a, b) => a - b).map((index) => ({ index, op: ops[index] }));
    const allowedOps = allowedEntries.map((item) => item.op);
    const createOutOfScopeProposal = async (): Promise<{ proposal_id?: string; error?: CanvasError } | null> => {
      if (outOfScope.length === 0) return null;
      const proposal: Proposal = {
        id: `prop_${randomTag()}`,
        board_id: bid,
        session_id: actor.session_id ?? 'session',
        created_at: this.nowIso(),
        reason: `超出 ticket 范围（${ticket?.ticket_id ?? 'unknown'}）的变更，自动转为待审批提议`,
        ops: outOfScope.map((item) => item.op),
        base_rev: state.rev,
        status: 'pending',
      };
      state.proposals.push(proposal);
      this.proposalsByBoard.set(bid, state.proposals);
      await this.saveProposals();
      return {
        proposal_id: proposal.id,
        error: errorObject('TICKET_SCOPE', '部分操作超出 ticket 范围，已转为待审批提议', {
          out_of_scope_count: outOfScope.length,
          proposal_id: proposal.id,
        }),
      };
    };

    if (allowedOps.length === 0) {
      const scope = await createOutOfScopeProposal();
      if (outOfScope.length > 0) {
        this.emit(bid, 'proposal');
        return {
          ok: true,
          applied: false,
          board_id: bid,
          rev: state.rev,
          changes: [],
          ...(ticket ? { ticket } : {}),
          out_of_scope: {
            ops: outOfScope.map((item) => item.op),
            proposal_id: scope?.proposal_id,
            error: scope?.error,
          },
        };
      }
      return { ok: false, applied: false, board_id: bid, rev: state.rev, error: errorObject('NO_CHANGES', '没有可应用的操作') };
    }

    // Permission checks.
    for (const entry of allowedEntries) {
      const skipPermissions = !!ticket && actor.kind === 'session' && allowedIndices.has(entry.index) && outOfScope.every((item) => item.index !== entry.index) && options.ticket_id !== undefined;
      // Only ops actually covered by the ticket skip regular checks. Since
      // allowedIndices was derived from the ticket split, all allowed ops are covered.
      const check = this.checkOpPermissions(state, actor, entry.op, entry.index, { skipPermissions });
      if (check) {
        return { ok: false, applied: false, board_id: bid, rev: state.rev, error: check, ...(ticket ? { ticket } : {}) };
      }
      if (actor.kind === 'session' && !options.ticket_id) {
        // Agents proposing structural graph changes against a malformed board are blocked below.
      }
    }

    // Malformed BOARD.md blocks every op that would rewrite the graph block.
    if (state.graphError) {
      for (const entry of allowedEntries) {
        if (this.opTouchesGraph(entry.op)) {
          return {
            ok: false,
            applied: false,
            board_id: bid,
            rev: state.rev,
            error: errorObject('GRAPH_PARSE_ERROR', `BOARD.md 的 workflow-graph 块解析失败（第 ${state.graphError.line ?? '?'} 行），请先修复后再修改拓扑`, {
              path: state.boardMdRel,
              line: state.graphError.line,
              issue: state.graphError,
            }),
          };
        }
      }
    }

    // Simulate all allowed ops without touching disk.
    const ctx = this.cloneVirtual(state, state.rev + 1);
    try {
      for (const entry of allowedEntries) {
        await this.applyOp(ctx, entry.op, actor);
      }
    } catch (error: any) {
      if (error instanceof OpError) {
        return { ok: false, applied: false, board_id: bid, rev: state.rev, error: errorObject(error.code, error.message, error.details), ...(ticket ? { ticket } : {}) };
      }
      this.log.error?.('[weaveflow] op simulation failed', error);
      return { ok: false, applied: false, board_id: bid, rev: state.rev, error: errorObject('INVALID_REQUEST', String(error?.message ?? error)), ...(ticket ? { ticket } : {}) };
    }
    // Optional grouped auto layout in the same atomic commit. Tickets stay
    // strictly scope-locked, so combining auto_layout with a ticket is rejected.
    if (options.auto_layout === true) {
      if (options.ticket_id) {
        return {
          ok: false,
          applied: false,
          board_id: bid,
          rev: state.rev,
          error: errorObject('INVALID_REQUEST', 'ticket 作用域内不支持 auto_layout；请先在票据范围内完成修改，再通过 canvas_auto_layout 整理布局'),
          ...(ticket ? { ticket } : {}),
        };
      }
      const layoutError = this.checkAutoLayoutPermission(state, ctx, actor);
      if (layoutError) {
        return { ok: false, applied: false, board_id: bid, rev: state.rev, error: layoutError };
      }
      try {
        const arranged = await computeBoardLayout(ctx.graph, ctx.layout, { direction: 'RIGHT' });
        ctx.layout = arranged;
        ctx.layoutDirty = true;
        for (const node of ctx.graph.nodes) ctx.touchedNodeIds.add(node.id);
        for (const group of ctx.layout.groups) ctx.touchedGroupIds.add(group.id);
        ctx.changes.push(`自动排版：${ctx.graph.nodes.length} 个节点、${ctx.layout.groups.length} 个分组`);
      } catch (error: any) {
        return {
          ok: false,
          applied: false,
          board_id: bid,
          rev: state.rev,
          error: errorObject('INVALID_REQUEST', `自动排版失败：${String(error?.message ?? error)}`),
        };
      }
    }

    let finalized: Awaited<ReturnType<WorkspaceStore['finalizeVirtual']>>;
    try {
      finalized = await this.finalizeVirtual(ctx);
    } catch (error: any) {
      return { ok: false, applied: false, board_id: bid, rev: state.rev, error: errorObject('INVALID_REQUEST', String(error?.message ?? error)) };
    }

    // Review mode: preview instead of writing.
    if (previewMode && ticket) {
      const { files, writes } = await this.previewFiles(state, finalized.files);
      if (files.length === 0) {
        return { ok: true, applied: false, board_id: bid, rev: state.rev, changes: [], ticket, error: errorObject('NO_CHANGES', '变更没有产生文件差异') };
      }
      const previewId = `pv_${randomTag()}`;
      const preview: Preview = {
        id: previewId,
        ticket_id: ticket.ticket_id,
        board_id: bid,
        session_id: actor.session_id ?? '',
        created_at: this.nowIso(),
        description: `来自会话 ${actor.session_id ?? ''} 的变更预览（ticket ${ticket.ticket_id}）`,
        files,
        before_rev: state.rev,
        status: 'pending',
        visual: finalized.visual,
      };
      this.ticketStore?.addPreview(preview);
      this.ticketStore?.markUsed(ticket.ticket_id);
      await this.saveTickets();
      const scope = await createOutOfScopeProposal();
      this.emit(bid, 'preview');
      return {
        ok: true,
        applied: false,
        board_id: bid,
        rev: state.rev,
        preview_id: previewId,
        changes: finalized.visual.changed ? [] : [],
        effects: { preview_id: previewId },
        ticket: { ...ticket, status: 'used' },
        ...(outOfScope.length > 0
          ? { out_of_scope: { ops: outOfScope.map((item) => item.op), proposal_id: scope?.proposal_id, error: scope?.error } }
          : {}),
      };
    }

    // Commit.
    try {
      const committed = await this.commitWrites(state, finalized.files, {
        source: 'patch',
        actor,
        ops: allowedOps,
        ...(options.ticket_id ? { ticket_id: options.ticket_id } : {}),
        changes: ctx.changes,
        pushUndo: true,
      });
      if (ctx.titleChanged !== undefined) {
        await this.syncIndexTitle(state);
      }
      if (ticket && actor.kind === 'session') {
        this.ticketStore?.markUsed(ticket.ticket_id);
        await this.saveTickets();
        usedTicket = true;
      }
      const scope = await createOutOfScopeProposal();
      let effects: PatchEffects = {};
      if (committed.changed) {
        const auto = await this.runAutomation(state);
        effects = { ...auto };
      }
      if (outOfScope.length > 0) this.emit(bid, 'proposal');
      return {
        ok: true,
        applied: committed.changed,
        board_id: bid,
        rev: state.rev,
        changes: ctx.changes,
        effects,
        ...(ticket ? { ticket: usedTicket ? { ...ticket, status: 'used' } : ticket } : {}),
        ...(outOfScope.length > 0
          ? { out_of_scope: { ops: outOfScope.map((item) => item.op), proposal_id: scope?.proposal_id, error: scope?.error } }
          : {}),
      };
    } catch (error: any) {
      this.log.error?.('[weaveflow] commit failed', error);
      return { ok: false, applied: false, board_id: bid, rev: state.rev, error: errorObject('IO_ERROR', `写入失败：${String(error?.message ?? error)}`) };
    }
  }

  private async syncIndexTitle(state: BoardState): Promise<void> {
    const index = await this.ensureIndex();
    const entry = index.boards.find((board) => board.id === state.meta.id);
    if (!entry) return;
    if (entry.title !== state.boardTitle) {
      entry.title = state.boardTitle;
      state.meta.title = state.boardTitle;
      await this.saveIndex(index);
    }
    state.meta.title = state.boardTitle;
  }

  private async saveProposalList(state: BoardState): Promise<void> {
    this.proposalsByBoard.set(state.meta.id, state.proposals);
    await this.saveProposals();
  }

  async propose(boardId: string | undefined, input: ProposeRequest, actor: PatchActor): Promise<ProposeResult> {
    return this.enqueue(async () => {
      let state: BoardState;
      try {
        state = await this.requireBoardState(boardId ?? input.board_id);
      } catch (error: any) {
        return { ok: false, error: errorObject(error?.code ?? 'BOARD_NOT_FOUND', String(error?.message ?? error)) };
      }
      if (await this.refreshBoardIfStale(state)) await this.runAutomation(state);
      const ops = Array.isArray(input.ops) ? input.ops : [];
      if (ops.length === 0) return { ok: false, error: errorObject('INVALID_REQUEST', '提议必须包含至少一个操作') };
      if (ops.length > 100) return { ok: false, error: errorObject('INVALID_REQUEST', '单个提议最多 100 个操作') };
      const reason = String(input.reason ?? '').trim();
      if (reason === '') return { ok: false, error: errorObject('INVALID_REQUEST', '提议必须说明 reason') };
      for (let i = 0; i < ops.length; i += 1) {
        if (!ops[i] || typeof (ops[i] as any).op !== 'string' || !KNOWN_OPS.has((ops[i] as any).op)) {
          return { ok: false, error: errorObject('INVALID_OP', `第 ${i + 1} 个操作未知或缺少 op`) };
        }
      }
      const proposal: Proposal = {
        id: `prop_${randomTag()}`,
        board_id: state.meta.id,
        session_id: actor.session_id ?? 'session',
        created_at: this.nowIso(),
        reason,
        ...(input.requested_scope ? { requested_scope: input.requested_scope } : {}),
        ops,
        ...(input.base_rev !== undefined ? { base_rev: input.base_rev } : {}),
        status: 'pending',
      };
      state.proposals.push(proposal);
      await this.saveProposalList(state);
      this.emit(state.meta.id, 'proposal');
      return { ok: true, proposal_id: proposal.id, status: 'pending' };
    });
  }

  private deriveGrant(state: BoardState, proposal: Proposal): { capabilities: Capability[]; scope: string } {
    const caps = new Set<Capability>();
    const nodeIds = new Set<string>();
    let boardLevel = false;
    let edgeOrTopology = false;
    for (const op of proposal.ops) {
      try {
        const info = describeOp(op, { graph: state.graph, layout: state.layout });
        for (const requirement of info.requirements) {
          for (const cap of requirement) {
            if (cap !== 'admin' && cap !== 'read' && cap !== 'propose') caps.add(cap);
          }
        }
        if (op.op === 'add_node' || op.op === 'remove_node' || op.op === 'add_edge' || op.op === 'update_edge' || op.op === 'remove_edge' || op.op === 'set_board_title' || op.op === 'set_paused' || op.op === 'set_automation') {
          if (op.op === 'add_node' || op.op === 'remove_node' || op.op.startsWith('set_') || op.op.includes('edge')) edgeOrTopology = true;
        }
        if (op.op === 'add_node' || op.op === 'remove_node' || op.op === 'add_edge' || op.op === 'update_edge' || op.op === 'remove_edge' || op.op === 'set_board_title' || op.op === 'set_paused' || op.op === 'set_automation') {
          boardLevel = true;
        }
        const anyOp = op as any;
        if (typeof anyOp.node_id === 'string') nodeIds.add(anyOp.node_id);
        if (anyOp.op === 'add_node' && typeof anyOp.node?.id === 'string') nodeIds.add(anyOp.node.id);
        if (anyOp.op === 'update_edge' && anyOp.patch) {
          if (typeof anyOp.patch.from === 'string') nodeIds.add(anyOp.patch.from);
          if (typeof anyOp.patch.to === 'string') nodeIds.add(anyOp.patch.to);
        }
        if (anyOp.op === 'add_edge') {
          if (typeof anyOp.edge?.from === 'string') nodeIds.add(anyOp.edge.from);
          if (typeof anyOp.edge?.to === 'string') nodeIds.add(anyOp.edge.to);
        }
        if (Array.isArray(anyOp.nodes)) {
          for (const item of anyOp.nodes) {
            if (typeof item?.id === 'string') nodeIds.add(item.id);
          }
        }
      } catch {
        // Ignore unclassifiable ops; default scope below remains conservative.
      }
    }
    if (caps.size === 0) caps.add('content.write');
    const list = [...caps];
    if (boardLevel || edgeOrTopology || nodeIds.size === 0) return { capabilities: list, scope: '*' };
    const ids = [...nodeIds];
    const allInSameGroup = ids.every((id) => state.layout.nodes[id]?.group_id) &&
      new Set(ids.map((id) => state.layout.nodes[id]?.group_id)).size === 1;
    if (allInSameGroup) return { capabilities: list, scope: `group:${state.layout.nodes[ids[0]]?.group_id}` };
    const sessionId = proposal.session_id;
    const allOwned = ids.every((id) => state.nodes.get(id)?.parsed?.owner_session === sessionId);
    if (allOwned && sessionId) return { capabilities: list, scope: 'owner:self' };
    const valid = ids.filter((id) => /^[A-Za-z0-9_\u4e00-\u9fff.-]+$/.test(id));
    if (valid.length === ids.length) return { capabilities: list, scope: `nodes:[${ids.join(',')}]` };
    return { capabilities: list, scope: '*' };
  }

  async decideProposal(boardId: string | undefined, proposalId: string, decision: 'once' | 'grant' | 'reject', actor: PatchActor): Promise<ProposalDecisionResult> {
    return this.enqueue(async () => {
      if (actor.kind !== 'human' && actor.kind !== 'system') {
        return { ok: false, error: errorObject('FORBIDDEN', '只有人类可以审批提议') };
      }
      let state: BoardState;
      try {
        state = await this.requireBoardState(boardId);
      } catch (error: any) {
        return { ok: false, error: errorObject(error?.code ?? 'BOARD_NOT_FOUND', String(error?.message ?? error)) };
      }
      if (await this.refreshBoardIfStale(state)) await this.runAutomation(state);
      const proposal = state.proposals.find((item) => item.id === proposalId);
      if (!proposal) return { ok: false, error: errorObject('PROPOSAL_NOT_FOUND', `提议不存在：${proposalId}`) };
      if (proposal.status !== 'pending') {
        return { ok: false, error: errorObject('PROPOSAL_NOT_PENDING', `提议已处理（${proposal.status}）`) };
      }
      if (decision === 'reject') {
        proposal.status = 'rejected';
        proposal.decision = 'reject';
        proposal.decided_at = this.nowIso();
        proposal.decided_by = actor.name || 'human';
        await this.saveProposalList(state);
        this.emit(state.meta.id, 'proposal');
        return { ok: true, proposal: this.proposalSummary(proposal, state), applied: false };
      }
      // Apply the proposal with full human rights.
      const result = await this.applyPatchInternal(state.meta.id, proposal.ops, { actor: { kind: 'human', name: actor.name || 'human' } });
      if (!result.ok) {
        proposal.error = result.error?.message;
        await this.saveProposalList(state);
        this.emit(state.meta.id, 'proposal');
        return { ok: false, error: result.error };
      }
      proposal.status = 'approved';
      proposal.decision = decision;
      proposal.decided_at = this.nowIso();
      proposal.decided_by = actor.name || 'human';
      proposal.applied_rev = result.rev;
      let granted = false;
      if (decision === 'grant') {
        const grant = this.deriveGrant(state, proposal);
        const acl = clone(state.acl);
        acl.auto_grants = acl.auto_grants.filter((item) => !(item.session_id === proposal.session_id && item.scope === grant.scope));
        acl.auto_grants.push({
          session_id: proposal.session_id,
          capabilities: grant.capabilities,
          scope: grant.scope,
          granted_at: this.nowIso(),
          granted_by: actor.name || 'human',
          reason: `授权自提议 ${proposal.id}`,
        });
        await this.writeAtomic(state.aclRel, renderAclYaml(acl), { echo: true });
        state.acl = acl;
        granted = true;
      }
      await this.saveProposalList(state);
      this.emit(state.meta.id, 'proposal');
      return { ok: true, proposal: this.proposalSummary(proposal, state), applied: true, rev: result.rev, granted };
    });
  }

  // -------------------------------------------------------------------------
  // Notes
  // -------------------------------------------------------------------------

  async appendNote(boardId: string | undefined, input: NoteAppendRequest, actor: PatchActor): Promise<{ ok: boolean; note?: NoteEntry; error?: CanvasError }> {
    return this.enqueue(async () => {
      let state: BoardState;
      try {
        state = await this.requireBoardState(boardId ?? input.board_id);
      } catch (error: any) {
        return { ok: false, error: errorObject(error?.code ?? 'BOARD_NOT_FOUND', String(error?.message ?? error)) };
      }
      if (await this.refreshBoardIfStale(state)) await this.runAutomation(state);
      const node = state.nodes.get(input.node_id);
      if (!node) return { ok: false, error: errorObject('NODE_NOT_FOUND', `节点不存在：${input.node_id}`) };
      const text = String(input.text ?? '').trim();
      if (text === '') return { ok: false, error: errorObject('INVALID_REQUEST', '批注内容不能为空') };
      if (text.length > 20000) return { ok: false, error: errorObject('INVALID_REQUEST', '批注内容过长（最多 20000 字符）') };
      const kind: NoteEntry['kind'] = input.kind && ['comment', 'qc', 'instruction', 'review'].includes(input.kind) ? input.kind : 'comment';
      if (actor.kind === 'session' && (kind === 'review' || input.verdict !== undefined)) {
        const decision = can(actor, 'review.write', this.nodeTarget(state, input.node_id), this.queryFor(state));
        if (!decision.allowed) {
          return { ok: false, error: errorObject('FORBIDDEN', decision.reason || '缺少 review.write 权限，无法写入评审结论') };
        }
      }
      const notesRel = posixNormalize(path.posix.join(state.boardDirRel, 'nodes', `${input.node_id}.notes.jsonl`));
      const existing = (await this.readText(notesRel)) ?? '';
      const note: NoteEntry = {
        id: `note_${randomTag()}`,
        node_id: input.node_id,
        ts: this.nowIso(),
        author:
          actor.kind === 'session'
            ? {
                kind: 'session',
                session_id: actor.session_id,
                ...(rolesOfSession(actor.session_id ?? '', state.acl)[0] ? { role: rolesOfSession(actor.session_id ?? '', state.acl)[0] } : {}),
              }
            : actor.kind === 'system'
              ? { kind: 'system', name: actor.name || 'system' }
              : { kind: 'human', name: actor.name || 'human' },
        kind,
        text,
        ...(input.verdict ? { verdict: input.verdict } : {}),
        ...(input.data !== undefined ? { data: input.data } : {}),
      };
      await this.writeAtomic(notesRel, appendNoteJsonl(existing, note), { echo: true });
      node.notes.push(note);
      try {
        await this.reloadBoard(state, { revOverride: state.rev, persistLayout: false, suppressFrozenAlert: true, external: false });
      } catch {
        // The note is written; a reload failure should not lose it.
      }
      this.emit(state.meta.id, 'note');
      return { ok: true, note };
    });
  }

  // -------------------------------------------------------------------------
  // Public: boards management
  // -------------------------------------------------------------------------

  async createBoard(input: BoardCreateRequest, actor: PatchActor): Promise<BoardCreateResult> {
    return this.enqueue(async () => {
      if (actor.kind !== 'human' && actor.kind !== 'system') {
        return { ok: false, error: errorObject('FORBIDDEN', '只有人类可以创建画板') };
      }
      return this.createBoardInternal(input, actor);
    });
  }

  /**
   * Session/agent entry for `canvas_create_board`:
   * - no boards in the workspace yet → bootstrap allowed (nothing to authorize
   *   against);
   * - otherwise the session needs `topology.write` on at least one existing
   *   board (open mode grants all non-admin capabilities implicitly; role /
   *   grant based modes require an explicit grant).
   * Human/system callers always pass through.
   */
  async createBoardForAgent(input: BoardCreateRequest, actor: PatchActor): Promise<BoardCreateResult> {
    return this.enqueue(async () => {
      if (actor.kind === 'human' || actor.kind === 'system') return this.createBoardInternal(input, actor);
      await this.ensureInternal();
      const index = await this.ensureIndex();
      await this.ensureRoles();
      if (index.boards.length > 0) {
        let allowed = false;
        let lastReason = '缺少 topology.write 权限';
        for (const meta of index.boards) {
          try {
            const state = await this.ensureBoardState(meta);
            const decision = can(actor, 'topology.write', { boardLevel: true }, this.queryFor(state));
            if (decision.allowed) {
              allowed = true;
              break;
            }
            if (decision.reason) lastReason = decision.reason;
          } catch {
            // Unreadable boards do not block an otherwise authorized session.
          }
        }
        if (!allowed) {
          return {
            ok: false,
            error: errorObject(
              'FORBIDDEN',
              `当前会话缺少 topology.write 权限，无法创建新画板（${lastReason}）；可由人类在画布中创建，或授予 topology.write / 将 ACL 设为 open`,
              { required: 'topology.write', boards: index.boards.length },
            ),
          };
        }
      }
      return this.createBoardInternal(input, actor);
    });
  }

  private async createBoardInternal(input: BoardCreateRequest, actor: PatchActor): Promise<BoardCreateResult> {
    await this.ensureInternal();
    const index = await this.ensureIndex();
    await this.ensureRoles();
    const rawTitle = String(input.title ?? '').trim();
    const title = rawTitle || '未命名画板';
    let id: string;
    if (input.id !== undefined && String(input.id).trim() !== '') {
      const normalized = normalizeBoardId(input.id);
      if (!normalized) return { ok: false, error: errorObject('INVALID_REQUEST', '画板 id 只能包含字母、数字、下划线和连字符') };
      if (index.boards.some((board) => board.id === normalized)) {
        return { ok: false, error: errorObject('BOARD_EXISTS', `画板 id 已存在：${normalized}`) };
      }
      id = normalized;
    } else {
      const base = slugify(title, 'board').replace(/[^a-zA-Z0-9\u4e00-\u9fff-]/g, '-').replace(/^-+|-+$/g, '') || 'board';
      let candidate = /^[a-zA-Z0-9]/.test(base) ? base.slice(0, 40) : `board-${randomTag().slice(0, 6)}`;
      candidate = candidate.replace(/[^a-zA-Z0-9_-]/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '') || `board-${randomTag().slice(0, 6)}`;
      let suffix = 2;
      while (index.boards.some((board) => board.id === candidate)) {
        candidate = `${candidate.slice(0, 36)}-${suffix}`;
        suffix += 1;
      }
      id = candidate;
    }
    let boardPath: string;
    if (input.path !== undefined && String(input.path).trim() !== '') {
      boardPath = posixNormalize(String(input.path).trim());
      if (!isInsideRel(boardPath) || boardPath.startsWith(CANVAS_DIR) || boardPath.split('/').includes('..')) {
        return { ok: false, error: errorObject('INVALID_PATH', '画板路径必须位于工作区内') };
      }
    } else {
      boardPath = `workflows/${id}`;
    }
    if (fs.existsSync(this.abs(`${boardPath}/BOARD.md`))) {
      return { ok: false, error: errorObject('BOARD_EXISTS', `目录已存在画板文件：${boardPath}`) };
    }
    const graph: BoardGraph = {
      schema_version: 1,
      board_id: id,
      paused: false,
      title,
      nodes: [],
      edges: [],
      automation: { auto_advance: true },
    };
    const files: { id: string; title: string; rel: string; body?: string; kind?: NodeKind; gate_mode?: string; status?: NodeStatus }[] = [];
    const seenNodeIds = new Set<string>();
    for (const rawFile of input.files ?? []) {
      const rel = posixNormalize(String(rawFile));
      if (!isInsideRel(rel) || !rel.toLowerCase().endsWith('.md')) continue;
      if (!fs.existsSync(this.abs(rel))) continue;
      let base = slugify(path.posix.basename(rel, '.md'), 'node').replace(/[^a-zA-Z0-9\u4e00-\u9fff_.-]/g, '-');
      if (!/^[a-zA-Z0-9\u4e00-\u9fff]/.test(base)) base = `n-${base}`;
      let nodeId = base;
      let suffix = 2;
      while (seenNodeIds.has(nodeId)) {
        nodeId = `${base}-${suffix}`;
        suffix += 1;
      }
      seenNodeIds.add(nodeId);
      let titleText = path.posix.basename(rel, '.md');
      try {
        const raw = await fsp.readFile(this.abs(rel), 'utf8');
        const h1 = /^#\s+(.+?)\s*#*\s*$/m.exec(raw);
        if (h1) titleText = h1[1].trim();
        const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw);
        if (fm && !h1) {
          const t = /^title:\s*["']?(.+?)["']?\s*$/m.exec(fm[1] ?? '');
          if (t) titleText = t[1].trim();
        }
      } catch {
        /* keep filename title */
      }
      files.push({ id: nodeId, title: titleText, rel, kind: 'step' });
    }
    // Optional demo pipeline template.
    if ((input.template ?? 'blank') === 'pipeline' && files.length === 0) {
      files.push({ id: 'plan', title: '规划', rel: '', kind: 'step', status: 'pending', body: '# 规划\n\n明确目标、输入与验收标准，输出执行计划。\n' });
      files.push({ id: 'execute', title: '执行', rel: '', kind: 'step', status: 'pending', body: '# 执行\n\n按计划产出结果，并在产出图或正文中给出可验证的结果。\n' });
      files.push({ id: 'accept', title: '验收', rel: '', kind: 'gate', gate_mode: 'human', status: 'pending', body: '# 验收\n\n人工确认产出满足验收标准后放行。\n' });
    }
    const nodeWrites: { rel: string; content: string }[] = [];
    for (const item of files) {
      const graphNode: GraphNode = { id: item.id, kind: item.kind ?? 'step' };
      let sourceRel: string;
      if (item.rel === '') {
        sourceRel = posixNormalize(path.posix.join(boardPath, 'nodes', `${item.id}.md`));
        graphNode.title = item.title;
        graphNode.source = `nodes/${item.id}.md`;
        const content = createNodeMarkdown({
          id: item.id,
          title: item.title,
          status: item.status ?? 'pending',
          summary: '',
          body: item.body ?? `# ${item.title}\n`,
        });
        nodeWrites.push({ rel: sourceRel, content });
      } else {
        sourceRel = item.rel;
        graphNode.source = posixNormalize(item.rel);
        graphNode.source_base = 'workspace';
      }
      if (item.kind === 'gate') graphNode.gate_mode = item.gate_mode ?? 'human';
      graph.nodes.push(graphNode);
    }
    if (input.template === 'pipeline' && files.length === 3 && files.every((file) => file.rel === '')) {
      graph.edges.push({ id: 'e_plan_execute', from: 'plan', to: 'execute', edge_type: 'normal' });
      graph.edges.push({ id: 'e_execute_accept', from: 'execute', to: 'accept', edge_type: 'normal' });
    }

    // ---- Optional structured initial graph (AI project workflow creation) ----
    const customGroups = Array.isArray(input.groups) ? input.groups : [];
    const customNodes = Array.isArray(input.nodes) ? input.nodes : [];
    const customEdges = Array.isArray(input.edges) ? input.edges : [];
    if (!Array.isArray(input.groups) && input.groups !== undefined) return { ok: false, error: errorObject('INVALID_REQUEST', 'groups 必须是数组') };
    if (!Array.isArray(input.nodes) && input.nodes !== undefined) return { ok: false, error: errorObject('INVALID_REQUEST', 'nodes 必须是数组') };
    if (!Array.isArray(input.edges) && input.edges !== undefined) return { ok: false, error: errorObject('INVALID_REQUEST', 'edges 必须是数组') };

    const groupRecords: { id: string; label: string; collapsed: boolean; color: string | null; members: string[] }[] = [];
    const groupIds = new Set<string>();
    const groupByRef = new Map<string, string>();
    for (const rawGroup of customGroups) {
      if (!isRecord(rawGroup)) return { ok: false, error: errorObject('INVALID_REQUEST', '每个 group 必须是对象') };
      const rawId = typeof rawGroup.id === 'string' ? rawGroup.id.trim() : '';
      const label = (typeof rawGroup.label === 'string' ? rawGroup.label.trim() : '') || rawId || '分组';
      let gid = rawId;
      if (gid !== '') {
        if (groupIds.has(gid)) return { ok: false, error: errorObject('GROUP_EXISTS', `分组 id 重复：${gid}`) };
      } else {
        let n = 1;
        while (groupIds.has(`grp_${n}`)) n += 1;
        gid = `grp_${n}`;
      }
      groupIds.add(gid);
      groupByRef.set(gid, gid);
      if (!groupByRef.has(label)) groupByRef.set(label, gid);
      const members: string[] = [];
      if (rawGroup.members !== undefined) {
        if (!Array.isArray(rawGroup.members)) return { ok: false, error: errorObject('INVALID_REQUEST', `分组 ${gid} 的 members 必须是字符串数组`) };
        for (const member of rawGroup.members) {
          if (typeof member !== 'string' || member.trim() === '') return { ok: false, error: errorObject('INVALID_REQUEST', `分组 ${gid} 的成员 id 非法`) };
          if (!members.includes(member.trim())) members.push(member.trim());
        }
      }
      groupRecords.push({ id: gid, label, collapsed: rawGroup.collapsed === true, color: typeof rawGroup.color === 'string' ? rawGroup.color : null, members });
    }

    const usedNodeIds = new Set(graph.nodes.map((node) => node.id));
    const nodeGroupMap = new Map<string, string | null>();
    for (const rawNode of customNodes) {
      if (!isRecord(rawNode)) return { ok: false, error: errorObject('INVALID_REQUEST', '每个 node 必须是对象') };
      const rawTitle = typeof rawNode.title === 'string' ? rawNode.title.trim() : '';
      let nodeId = '';
      if (typeof rawNode.id === 'string' && rawNode.id.trim() !== '') {
        const normalized = normalizeNodeId(rawNode.id);
        if (!normalized) return { ok: false, error: errorObject('INVALID_REQUEST', `节点 id 非法：${String(rawNode.id)}`) };
        if (usedNodeIds.has(normalized)) {
          return { ok: false, error: errorObject('NODE_EXISTS', `节点已存在：${normalized}`) };
        }
        nodeId = normalized;
      } else {
        const base = slugify(rawTitle || 'step', 'step').replace(/[^a-zA-Z0-9\u4e00-\u9fff_.-]/g, '-') || 'step';
        let candidate = base;
        let suffix = 2;
        while (usedNodeIds.has(candidate)) {
          candidate = `${base}-${suffix}`;
          suffix += 1;
        }
        nodeId = candidate;
      }
      const kindRaw = rawNode.kind ?? 'step';
      if (!isNodeKind(kindRaw)) return { ok: false, error: errorObject('INVALID_REQUEST', `未知节点类型：${String(kindRaw)}`) };
      const statusRaw = rawNode.status ?? 'pending';
      if (!isNodeStatus(statusRaw)) return { ok: false, error: errorObject('INVALID_REQUEST', `未知状态：${String(statusRaw)}`) };
      let tags: string[] | undefined;
      if (rawNode.tags !== undefined) {
        if (!Array.isArray(rawNode.tags) || rawNode.tags.some((tag) => typeof tag !== 'string')) {
          return { ok: false, error: errorObject('INVALID_REQUEST', `节点 ${nodeId} 的 tags 必须是字符串数组`) };
        }
        tags = rawNode.tags;
      }
      let groupId: string | null = null;
      const groupRef = rawNode.group_id ?? (rawNode as any).group;
      if (typeof groupRef === 'string' && groupRef.trim() !== '') {
        const resolved = groupByRef.get(groupRef.trim());
        if (!resolved) return { ok: false, error: errorObject('GROUP_NOT_FOUND', `分组不存在：${groupRef.trim()}`) };
        groupId = resolved;
      }
      const titleText = rawTitle || nodeId;
      const graphNode: GraphNode = { id: nodeId, kind: kindRaw, title: titleText, source: `nodes/${nodeId}.md` };
      if (kindRaw === 'gate') graphNode.gate_mode = typeof rawNode.gate_mode === 'string' && rawNode.gate_mode ? rawNode.gate_mode : 'human';
      else if (typeof rawNode.gate_mode === 'string' && rawNode.gate_mode) graphNode.gate_mode = rawNode.gate_mode;
      if (typeof rawNode.target_board === 'string' && rawNode.target_board.trim()) graphNode.target_board = rawNode.target_board.trim();
      graph.nodes.push(graphNode);
      usedNodeIds.add(nodeId);
      nodeGroupMap.set(nodeId, groupId);
      nodeWrites.push({
        rel: posixNormalize(path.posix.join(boardPath, 'nodes', `${nodeId}.md`)),
        content: createNodeMarkdown({
          id: nodeId,
          title: titleText,
          status: statusRaw,
          summary: typeof rawNode.summary === 'string' ? rawNode.summary : undefined,
          blocker_reason:
            typeof rawNode.blocker_reason === 'string' || typeof rawNode.blocker_reason === 'number'
              ? asOptionalText(rawNode.blocker_reason)
              : null,
          next_action:
            typeof rawNode.next_action === 'string' || typeof rawNode.next_action === 'number'
              ? asOptionalText(rawNode.next_action)
              : null,
          tags,
          owner_session:
            typeof rawNode.owner_session === 'string'
              ? rawNode.owner_session
              : rawNode.owner_session === null
                ? null
                : undefined,
          owner_role:
            typeof rawNode.owner_role === 'string'
              ? rawNode.owner_role
              : rawNode.owner_role === null
                ? null
                : undefined,
          body: typeof rawNode.body === 'string' ? rawNode.body : `# ${titleText}\n`,
        }),
      });
    }
    // Explicit group.members claims nodes that did not set their own group_id.
    for (const group of groupRecords) {
      for (const member of group.members) {
        if (!usedNodeIds.has(member)) {
          return { ok: false, error: errorObject('NODE_NOT_FOUND', `分组 ${group.id} 的成员节点不存在：${member}`) };
        }
        if (!nodeGroupMap.has(member) || nodeGroupMap.get(member) === null) nodeGroupMap.set(member, group.id);
      }
    }
    const edgeIds = new Set(graph.edges.map((edge) => edge.id));
    for (const rawEdge of customEdges) {
      if (!isRecord(rawEdge)) return { ok: false, error: errorObject('INVALID_REQUEST', '每个 edge 必须是对象') };
      const from = typeof rawEdge.from === 'string' ? rawEdge.from.trim() : '';
      const to = typeof rawEdge.to === 'string' ? rawEdge.to.trim() : '';
      if (!from || !to) return { ok: false, error: errorObject('INVALID_REQUEST', 'edge 缺少 from / to') };
      if (!usedNodeIds.has(from) || !usedNodeIds.has(to)) {
        return { ok: false, error: errorObject('NODE_NOT_FOUND', `连线端点不存在：${from} → ${to}`) };
      }
      if (from === to) return { ok: false, error: errorObject('INVALID_REQUEST', '不允许自环边') };
      const edgeType = rawEdge.edge_type ?? 'normal';
      if (!isEdgeType(edgeType)) return { ok: false, error: errorObject('INVALID_REQUEST', `未知边类型：${String(edgeType)}`) };
      let eid = typeof rawEdge.id === 'string' ? rawEdge.id.trim() : '';
      if (eid !== '') {
        if (edgeIds.has(eid)) return { ok: false, error: errorObject('EDGE_EXISTS', `连线 id 重复：${eid}`) };
      } else {
        const base = `e_${from}_${to}`;
        let candidate = base;
        let suffix = 2;
        while (edgeIds.has(candidate)) {
          candidate = `${base}_${suffix}`;
          suffix += 1;
        }
        eid = candidate;
      }
      edgeIds.add(eid);
      const edge: GraphEdge = { id: eid, from, to, edge_type: edgeType };
      if (typeof rawEdge.label === 'string' && rawEdge.label.trim()) edge.label = rawEdge.label.trim();
      if (typeof rawEdge.condition === 'string' && rawEdge.condition.trim()) edge.condition = rawEdge.condition.trim();
      graph.edges.push(edge);
    }

    const useAutoLayout = input.auto_layout !== false;
    let layout: LayoutData;
    if (useAutoLayout) {
      const seed: LayoutData = {
        ...emptyLayout(0),
        groups: groupRecords.map((group) => ({
          id: group.id,
          label: group.label,
          x: 80,
          y: 80,
          width: DEFAULT_GROUP_WIDTH,
          height: DEFAULT_GROUP_HEIGHT,
          collapsed: group.collapsed,
          color: group.color,
          frozen: false,
          frozen_by: null,
        })),
      };
      for (const node of graph.nodes) {
        seed.nodes[node.id] = {
          x: 80,
          y: 80,
          width: DEFAULT_NODE_WIDTH,
          height: DEFAULT_NODE_HEIGHT,
          group_id: nodeGroupMap.get(node.id) ?? null,
          color: null,
          frozen: false,
          frozen_by: null,
        };
      }
      layout = await computeBoardLayout(graph, seed, { direction: 'RIGHT' });
    } else {
      layout = { ...emptyLayout(0), ...fallbackGridLayout(graph) };
      for (const group of groupRecords) {
        layout.groups.push({
          id: group.id,
          label: group.label,
          x: 40,
          y: 40,
          width: DEFAULT_GROUP_WIDTH,
          height: DEFAULT_GROUP_HEIGHT,
          collapsed: group.collapsed,
          color: group.color,
          frozen: false,
          frozen_by: null,
        });
      }
      for (const node of graph.nodes) {
        const existing = layout.nodes[node.id] ?? {
          x: 80,
          y: 80,
          width: DEFAULT_NODE_WIDTH,
          height: DEFAULT_NODE_HEIGHT,
        };
        layout.nodes[node.id] = { ...existing, group_id: nodeGroupMap.get(node.id) ?? null, color: null, frozen: false, frozen_by: null };
      }
      // Preserve the historic readable starter grid for tiny ungrouped boards.
      if (graph.nodes.length > 0 && graph.nodes.length <= 8 && graph.edges.length === 0 && groupRecords.length === 0) {
        graph.nodes.forEach((node, i) => {
          layout.nodes[node.id] = {
            ...layout.nodes[node.id],
            x: 80 + (i % 3) * (DEFAULT_NODE_WIDTH + 56),
            y: 100 + Math.floor(i / 3) * (DEFAULT_NODE_HEIGHT + 64),
            group_id: null,
          };
        });
      }
    }
    layout.rev = 0;
    // No saved viewport: the client fits the whole board into the panel.
    delete layout.viewport;

    const boardMd = renderNewBoardMd(
      id,
      title,
      graph,
      `> 本画板由 DSH 协作画布管理。拓扑与状态由 \`BOARD.md\` 与节点 Markdown 共同表达，几何布局保存在 \`layout.json\`。`,
    );
    const acl = defaultBoardAcl();
    await this.writeAtomic(`${boardPath}/BOARD.md`, boardMd, { echo: true });
    await this.writeAtomic(`${boardPath}/layout.json`, renderLayoutJson(layout), { echo: true });
    await this.writeAtomic(`${boardPath}/acl.yaml`, renderAclYaml(acl), { echo: true });
    await this.writeAtomic(`${boardPath}/ops.jsonl`, '', { echo: true });
    for (const write of nodeWrites) {
      await this.writeAtomic(write.rel, write.content, { echo: true });
    }
    const meta: BoardMeta = {
      id,
      title,
      path: boardPath,
      pinned: false,
      archived: false,
    };
    index.boards.push(meta);
    if (!index.default_board) index.default_board = id;
    await this.saveIndex(index);
    const state = await this.ensureBoardState(meta);
    const auto = await this.runAutomation(state);
    void auto;
    await this.writeJsonCanvasForState(state);
    this.emit(id, 'board-create');
    void actor;
    return { ok: true, board: meta, ...(useAutoLayout ? { auto_layout: true } : {}) };
  }

  async updateBoardMeta(boardId: string, patch: { title?: string; pinned?: boolean; archived?: boolean }, actor: PatchActor): Promise<{ ok: boolean; error?: CanvasError }> {
    return this.enqueue(async () => {
      if (actor.kind !== 'human' && actor.kind !== 'system') return { ok: false, error: errorObject('FORBIDDEN', '只有人类可以修改画板属性') };
      let state: BoardState;
      try {
        state = await this.requireBoardState(boardId);
      } catch (error: any) {
        return { ok: false, error: errorObject(error?.code ?? 'BOARD_NOT_FOUND', String(error?.message ?? error)) };
      }
      const index = await this.ensureIndex();
      const entry = index.boards.find((board) => board.id === boardId);
      if (!entry) return { ok: false, error: errorObject('BOARD_NOT_FOUND', `画板不存在：${boardId}`) };
      if (patch.title !== undefined) {
        const title = String(patch.title).trim();
        if (title === '') return { ok: false, error: errorObject('INVALID_REQUEST', '标题不能为空') };
        const result = await this.applyPatchInternal(boardId, [{ op: 'set_board_title', title }], { actor: { kind: 'human', name: actor.name || 'human' } });
        if (!result.ok) return { ok: false, error: result.error };
        entry.title = title;
      }
      if (patch.pinned !== undefined) entry.pinned = patch.pinned === true;
      if (patch.archived !== undefined) entry.archived = patch.archived === true;
      await this.saveIndex(index);
      this.emit(boardId, 'board-meta');
      return { ok: true };
    });
  }

  async deleteBoard(boardId: string, actor: PatchActor): Promise<{ ok: boolean; error?: CanvasError }> {
    return this.enqueue(async () => {
      if (actor.kind !== 'human' && actor.kind !== 'system') return { ok: false, error: errorObject('FORBIDDEN', '只有人类可以删除画板') };
      const index = await this.ensureIndex();
      const entry = index.boards.find((board) => board.id === boardId);
      if (!entry) return { ok: false, error: errorObject('BOARD_NOT_FOUND', `画板不存在：${boardId}`) };
      index.boards = index.boards.filter((board) => board.id !== boardId);
      if (index.default_board === boardId) {
        index.default_board = index.boards.find((board) => !board.archived)?.id ?? index.boards[0]?.id;
      }
      const dirRel = entry.path;
      if (dirRel && isInsideRel(dirRel) && fs.existsSync(this.abs(dirRel)) && !dirRel.startsWith(CANVAS_DIR)) {
        const trashRel = `${CANVAS_DIR}/trash/${boardId}-${this.nowFn().getTime()}`;
        try {
          await fsp.mkdir(path.dirname(this.abs(trashRel)), { recursive: true });
          await fsp.rename(this.abs(dirRel), this.abs(trashRel));
        } catch (error) {
          this.log.warn?.('[weaveflow] 移动画板目录到回收站失败', error);
        }
      }
      this.boards.delete(boardId);
      await this.saveIndex(index);
      this.emit(boardId, 'board-delete');
      return { ok: true };
    });
  }

  // -------------------------------------------------------------------------
  // Tickets
  // -------------------------------------------------------------------------

  private defaultCapsForTargets(targets: TicketTarget[], state: BoardState): Capability[] {
    const caps = new Set<Capability>();
    for (const target of targets) {
      switch (target.kind) {
        case 'node': {
          caps.add('content.write');
          caps.add('layout.write');
          const graphNode = state.graph.nodes.find((node) => node.id === target.node_id);
          if (graphNode?.kind === 'gate' && (graphNode.gate_mode ?? 'human') !== 'human') caps.add('review.write');
          break;
        }
        case 'node_lines':
          caps.add('content.write');
          break;
        case 'region':
          caps.add('content.write');
          caps.add('layout.write');
          break;
        case 'edge':
          caps.add('topology.write');
          break;
        case 'group':
          caps.add('layout.write');
          caps.add('content.write');
          break;
        case 'node_image':
          caps.add('content.write');
          break;
        case 'board':
          caps.add('content.write');
          caps.add('layout.write');
          caps.add('topology.write');
          caps.add('runtime.write');
          caps.add('runtime.report');
          caps.add('review.write');
          break;
      }
    }
    caps.delete('admin');
    if (caps.size === 0) caps.add('content.write');
    return [...caps];
  }

  async issueTicket(input: TicketInput): Promise<{ ok: boolean; ticket?: Ticket; error?: CanvasError }> {
    return this.enqueue(async () => {
      await this.ensureInternal();
      let state: BoardState;
      try {
        state = await this.requireBoardState(input.board_id);
      } catch (error: any) {
        return { ok: false, error: errorObject(error?.code ?? 'BOARD_NOT_FOUND', String(error?.message ?? error)) };
      }
      if (await this.refreshBoardIfStale(state)) await this.runAutomation(state);
      if (!input.target_session || typeof input.target_session !== 'string') {
        return { ok: false, error: errorObject('INVALID_REQUEST', '缺少 target_session') };
      }
      const rawTargets = Array.isArray(input.targets) ? input.targets : [];
      if (rawTargets.length === 0) return { ok: false, error: errorObject('INVALID_REQUEST', 'ticket 必须至少包含一个 target') };
      const targets: TicketTarget[] = [];
      for (const rawTarget of rawTargets) {
        const target = rawTarget as any;
        if (!target || typeof target.kind !== 'string') return { ok: false, error: errorObject('INVALID_REQUEST', 'target 缺少 kind') };
        switch (target.kind) {
          case 'node': {
            if (!state.nodes.has(target.node_id)) return { ok: false, error: errorObject('NODE_NOT_FOUND', `节点不存在：${target.node_id}`) };
            targets.push({ kind: 'node', node_id: target.node_id });
            break;
          }
          case 'node_lines': {
            const node = state.nodes.get(target.node_id);
            if (!node) return { ok: false, error: errorObject('NODE_NOT_FOUND', `节点不存在：${target.node_id}`) };
            if (node.raw === null) return { ok: false, error: errorObject('NODE_NOT_FOUND', `节点文件不存在：${target.node_id}`) };
            const lines = target.lines;
            if (!Array.isArray(lines) || lines.length !== 2) return { ok: false, error: errorObject('INVALID_REQUEST', 'node_lines.lines 必须是 [start, end]') };
            const start = Math.floor(Number(lines[0]));
            const end = Math.floor(Number(lines[1]));
            const total = lineCount(node.raw);
            if (!Number.isFinite(start) || !Number.isFinite(end) || start < 1 || end < start || end > total) {
              return { ok: false, error: errorObject('INVALID_REQUEST', `行范围无效：${String(lines[0])}-${String(lines[1])}（共 ${total} 行）`) };
            }
            const sha = hashLines(node.raw, start, end);
            targets.push({ kind: 'node_lines', node_id: target.node_id, lines: [start, end], sha256: sha });
            break;
          }
          case 'edge': {
            if (!state.graph.edges.some((edge) => edge.id === target.edge_id)) {
              return { ok: false, error: errorObject('EDGE_NOT_FOUND', `边不存在：${target.edge_id}`) };
            }
            targets.push({ kind: 'edge', edge_id: target.edge_id });
            break;
          }
          case 'group': {
            if (!state.layout.groups.some((group) => group.id === target.group_id)) {
              return { ok: false, error: errorObject('GROUP_NOT_FOUND', `分组不存在：${target.group_id}`) };
            }
            targets.push({ kind: 'group', group_id: target.group_id });
            break;
          }
          case 'region': {
            const ids = Array.isArray(target.node_ids) ? target.node_ids.filter((id: unknown) => typeof id === 'string') : [];
            if (ids.length === 0) return { ok: false, error: errorObject('INVALID_REQUEST', 'region 需要 node_ids') };
            for (const id of ids) {
              if (!state.nodes.has(id)) return { ok: false, error: errorObject('NODE_NOT_FOUND', `节点不存在：${id}`) };
            }
            targets.push({ kind: 'region', node_ids: ids });
            break;
          }
          case 'node_image': {
            const node = state.nodes.get(target.node_id);
            if (!node) return { ok: false, error: errorObject('NODE_NOT_FOUND', `节点不存在：${target.node_id}`) };
            const output = node.outputs.find((item) => item.id === target.output_id);
            if (!output) return { ok: false, error: errorObject('ARTIFACT_NOT_FOUND', `产出不存在：${target.output_id}`) };
            targets.push({ kind: 'node_image', node_id: target.node_id, output_id: target.output_id });
            break;
          }
          case 'board':
            targets.push({ kind: 'board' });
            break;
          default:
            return { ok: false, error: errorObject('INVALID_REQUEST', `未知 target 类型：${target.kind}`) };
        }
      }
      const defaultCaps = this.defaultCapsForTargets(targets, state);
      let allowed = defaultCaps;
      if (Array.isArray(input.allowed_capabilities) && input.allowed_capabilities.length > 0) {
        const requested = input.allowed_capabilities.filter((cap) => ALL_CAPABILITIES.includes(cap) && cap !== 'admin' && cap !== 'read' && cap !== 'propose');
        allowed = [...new Set(defaultCaps.filter((cap) => requested.includes(cap)))];
        if (allowed.length === 0) {
          return { ok: false, error: errorObject('INVALID_REQUEST', 'allowed_capabilities 与目标范围不匹配（不能授权未覆盖的能力）') };
        }
      }
      const ttlRaw = typeof input.ttl_seconds === 'number' ? Math.floor(input.ttl_seconds) : 1800;
      const ttl = Math.min(86400, Math.max(30, ttlRaw));
      const ticket = this.ticketStore!.issue(
        {
          board_id: state.meta.id,
          target_session: input.target_session,
          targets,
          allowed_capabilities: allowed,
          review_mode: input.review_mode === 'preview_then_accept' ? 'preview_then_accept' : 'direct',
          ttl_seconds: ttl,
          ...(input.instruction ? { instruction: input.instruction } : {}),
          ...(input.reference_tokens ? { reference_tokens: input.reference_tokens } : {}),
        },
        { now: this.nowFn() },
      );
      await this.saveTickets();
      return { ok: true, ticket };
    });
  }

  async decidePreview(boardId: string, previewId: string, decision: 'accept' | 'reject', actor: PatchActor): Promise<PreviewDecisionResult> {
    return this.enqueue(async () => {
      if (actor.kind !== 'human' && actor.kind !== 'system') {
        return { ok: false, error: errorObject('FORBIDDEN', '只有人类可以接受或拒绝预览') };
      }
      await this.ensureInternal();
      let state: BoardState;
      try {
        state = await this.requireBoardState(boardId);
      } catch (error: any) {
        return { ok: false, error: errorObject(error?.code ?? 'BOARD_NOT_FOUND', String(error?.message ?? error)) };
      }
      if (await this.refreshBoardIfStale(state)) await this.runAutomation(state);
      const preview = this.ticketStore?.getPreview(previewId);
      if (!preview || preview.board_id !== boardId) {
        return { ok: false, error: errorObject('PREVIEW_NOT_FOUND', `预览不存在：${previewId}`) };
      }
      if (preview.status !== 'pending') {
        return { ok: false, error: errorObject('PREVIEW_NOT_PENDING', `预览已处理（${preview.status}）`), preview };
      }
      if (decision === 'reject') {
        this.ticketStore?.updatePreview(previewId, { status: 'rejected' });
        await this.saveTickets();
        this.emit(boardId, 'preview');
        return { ok: true, preview: { ...preview, status: 'rejected' } };
      }
      // Ensure the preview is still applicable.
      for (const file of preview.files) {
        const current = await this.readDiskOrNull(file.path);
        if (current !== file.before) {
          this.ticketStore?.updatePreview(previewId, { status: 'conflict', error: `文件已变化：${file.path}` });
          await this.saveTickets();
          this.emit(boardId, 'preview');
          return {
            ok: false,
            error: errorObject('PREVIEW_CONFLICT', `画板文件在预览后被修改（${file.path}），请让会话重新发起预览`),
            preview: { ...preview, status: 'conflict', error: `文件已变化：${file.path}` },
          };
        }
      }
      if (preview.before_rev !== state.rev) {
        // Other mutations happened; if their files don't overlap the preview we
        // could still apply, but patches are small: require a clean base.
        this.ticketStore?.updatePreview(previewId, { status: 'conflict', error: `画板 rev 已变化（${preview.before_rev} → ${state.rev}）` });
        await this.saveTickets();
        this.emit(boardId, 'preview');
        return { ok: false, error: errorObject('PREVIEW_CONFLICT', '画板在预览后被其他人修改，请让会话重新发起预览'), preview };
      }
      const writes = new Map<string, string | null>();
      for (const file of preview.files) writes.set(file.path, file.after);
      try {
        await this.commitWrites(state, writes, {
          source: 'preview_accept',
          actor: { kind: 'human', name: actor.name || 'human' },
          ops: [],
          ...(preview.ticket_id ? { ticket_id: preview.ticket_id } : {}),
          changes: [`接受预览 ${previewId}`],
          pushUndo: true,
        });
        await this.syncIndexTitle(state);
        this.ticketStore?.updatePreview(previewId, { status: 'accepted' });
        await this.saveTickets();
        await this.runAutomation(state);
        return { ok: true, rev: state.rev, preview: { ...preview, status: 'accepted' } };
      } catch (error: any) {
        return { ok: false, error: errorObject('IO_ERROR', `应用预览失败：${String(error?.message ?? error)}`), preview };
      }
    });
  }

  // -------------------------------------------------------------------------
  // Undo / redo
  // -------------------------------------------------------------------------

  async undoRedo(boardId: string, direction: 'undo' | 'redo', actor: PatchActor): Promise<UndoRedoResult> {
    return this.enqueue(async () => {
      if (actor.kind !== 'human' && actor.kind !== 'system') {
        return { ok: false, error: errorObject('FORBIDDEN', '只有人类可以撤销或重做') };
      }
      let state: BoardState;
      try {
        state = await this.requireBoardState(boardId);
      } catch (error: any) {
        return { ok: false, error: errorObject(error?.code ?? 'BOARD_NOT_FOUND', String(error?.message ?? error)) };
      }
      if (await this.refreshBoardIfStale(state)) await this.runAutomation(state);
      if (direction === 'undo') {
        const record = state.undoStack.pop();
        if (!record || !record.before) return { ok: true, rev: state.rev, changed: false };
        const writes = new Map<string, string | null>(Object.entries(record.before));
        try {
          await this.commitWrites(state, writes, {
            source: 'undo',
            actor,
            ops: [],
            changes: [`撤销 rev ${record.rev}`],
            pushUndo: false,
            clearRedo: false,
            undo_of: record.id,
          });
        } catch (error: any) {
          state.undoStack.push(record);
          return { ok: false, error: errorObject('IO_ERROR', `撤销失败：${String(error?.message ?? error)}`) };
        }
        state.redoStack.push(record);
        if (state.redoStack.length > 50) state.redoStack.shift();
        await this.syncIndexTitle(state);
        await this.runAutomation(state);
        return { ok: true, rev: state.rev, changed: true };
      }
      const record = state.redoStack.pop();
      if (!record || !record.after) return { ok: true, rev: state.rev, changed: false };
      const writes = new Map<string, string | null>(Object.entries(record.after));
      try {
        await this.commitWrites(state, writes, {
          source: 'redo',
          actor,
          ops: [],
          changes: [`重做 rev ${record.rev}`],
          pushUndo: true,
          clearRedo: false,
          undo_of: record.id,
        });
      } catch (error: any) {
        state.redoStack.push(record);
        return { ok: false, error: errorObject('IO_ERROR', `重做失败：${String(error?.message ?? error)}`) };
      }
      await this.syncIndexTitle(state);
      await this.runAutomation(state);
      return { ok: true, rev: state.rev, changed: true };
    });
  }

  // -------------------------------------------------------------------------
  // Permissions / ACL / alerts
  // -------------------------------------------------------------------------

  async getPermissions(boardId: string, sessionId: string): Promise<{ roles: string[]; capabilities: Capability[] }> {
    return this.enqueue(async () => {
      const state = await this.requireBoardState(boardId);
      if (await this.refreshBoardIfStale(state)) await this.runAutomation(state);
      return {
        roles: rolesOfSession(sessionId, state.acl),
        capabilities: sessionCapabilities(sessionId, state.acl, state.roles),
      };
    });
  }

  async setAcl(boardId: string, aclInput: AclConfig, actor: PatchActor): Promise<{ ok: boolean; error?: CanvasError }> {
    return this.enqueue(async () => {
      if (actor.kind !== 'human' && actor.kind !== 'system') return { ok: false, error: errorObject('FORBIDDEN', '只有人类可以修改权限配置') };
      let state: BoardState;
      try {
        state = await this.requireBoardState(boardId);
      } catch (error: any) {
        return { ok: false, error: errorObject(error?.code ?? 'BOARD_NOT_FOUND', String(error?.message ?? error)) };
      }
      const normalized = normalizeAcl(aclInput);
      await this.writeAtomic(state.aclRel, renderAclYaml(normalized.config), { echo: true });
      state.acl = normalized.config;
      this.emit(state.meta.id, 'acl');
      return { ok: true };
    });
  }

  /**
   * Read the normalized ACL and roles of one board without mutating board
   * state (beyond the normal lazy `roles.yaml` default). Unknown boards throw
   * a `BOARD_NOT_FOUND` error.
   */
  async getAclState(boardId: string): Promise<{ board_id: string; acl: AclConfig; roles: RolesConfig }> {
    return this.enqueue(async () => {
      await this.ensureInternal();
      await this.ensureRoles();
      const state = await this.requireBoardState(boardId);
      const aclText = await this.readText(state.aclRel);
      const acl = aclText !== null ? parseAclYaml(aclText).config : defaultBoardAcl();
      const roles = this.roles ?? state.roles ?? defaultRolesConfig();
      return {
        board_id: state.meta.id,
        acl: clone(normalizeAcl(acl).config),
        roles: clone(normalizeRoles(roles).config),
      };
    });
  }

  async listAlerts(boardId?: string): Promise<Alert[]> {
    return this.enqueue(async () => {
      await this.ensureInternal();
      if (boardId) return this.publicAlerts(boardId);
      return [...this.alertsByBoard.keys()].flatMap((id) => this.publicAlerts(id));
    });
  }

  async resolveAlert(boardId: string, alertId: string, action: 'rollback' | 'dismiss', actor: PatchActor): Promise<{ ok: boolean; error?: CanvasError }> {
    return this.enqueue(async () => {
      if (actor.kind !== 'human' && actor.kind !== 'system') return { ok: false, error: errorObject('FORBIDDEN', '只有人类可以处理告警') };
      await this.ensureInternal();
      const list = this.alertsByBoard.get(boardId) ?? [];
      const alert = list.find((item) => item.id === alertId);
      if (!alert) return { ok: false, error: errorObject('ALERT_NOT_FOUND', `告警不存在：${alertId}`) };
      if (action === 'rollback') {
        if (alert.kind !== 'FROZEN_EXTERNAL_MODIFY' || typeof alert.previous_content !== 'string') {
          return { ok: false, error: errorObject('INVALID_REQUEST', '该告警不支持回滚') };
        }
        let state: BoardState;
        try {
          state = await this.requireBoardState(boardId);
        } catch (error: any) {
          return { ok: false, error: errorObject(error?.code ?? 'BOARD_NOT_FOUND', String(error?.message ?? error)) };
        }
        const node = alert.node_id ? state.nodes.get(alert.node_id) : undefined;
        if (!node) return { ok: false, error: errorObject('NODE_NOT_FOUND', '告警对应的节点已不存在') };
        try {
          await this.commitWrites(
            state,
            new Map<string, string | null>([[node.sourceRel, alert.previous_content]]),
            {
              source: 'patch',
              actor: { kind: 'human', name: actor.name || 'human' },
              ops: [],
              changes: [`回滚冻结节点 ${node.id}`],
              pushUndo: true,
            },
          );
        } catch (error: any) {
          return { ok: false, error: errorObject('IO_ERROR', `回滚失败：${String(error?.message ?? error)}`) };
        }
        this.alertsByBoard.set(
          boardId,
          list.filter((item) => item.id !== alertId),
        );
        await this.saveAlerts();
        this.emit(boardId, 'alert');
        return { ok: true };
      }
      this.alertsByBoard.set(
        boardId,
        list.filter((item) => item.id !== alertId),
      );
      await this.saveAlerts();
      this.emit(boardId, 'alert');
      return { ok: true };
    });
  }

  // -------------------------------------------------------------------------
  // Disk refresh / watcher helpers
  // -------------------------------------------------------------------------

  async refreshFromDisk(options: { paths?: string[]; external?: boolean } = {}): Promise<{ changed: boolean; board_ids: string[]; alerts: Alert[] }> {
    return this.enqueue(async () => {
      await this.ensureInternal();
      const oldIndexStamp = this.indexStamp;
      const oldRolesStamp = this.rolesStamp;
      await this.ensureIndex();
      await this.ensureRoles();
      const indexChanged = oldIndexStamp !== this.indexStamp;
      const rolesChanged = oldRolesStamp !== this.rolesStamp;
      const paths = options.paths?.map((item) => posixNormalize(this.relOf(path.isAbsolute(item) ? item : this.abs(item))));
      const affected = new Set<string>();
      for (const state of this.boards.values()) {
        if (rolesChanged) state.roles = this.roles ?? state.roles;
        if (!paths) {
          affected.add(state.meta.id);
          continue;
        }
        if (paths.some((rel) => rel === '.dsh-canvas' || rel.startsWith('.dsh-canvas/'))) {
          if (indexChanged) {
            // Board list changed; refresh all loaded boards' metadata.
            const index = await this.ensureIndex();
            for (const board of index.boards) {
              const loaded = this.boards.get(board.id);
              if (loaded) loaded.meta = { ...board };
            }
          }
          if (rolesChanged) {
            for (const loaded of this.boards.values()) loaded.roles = this.roles ?? loaded.roles;
          }
        }
        const externalTouched = paths.some((rel) => {
          for (const node of state.nodes.values()) {
            if (!node.sourceRel) continue;
            if (rel === node.sourceRel) return true;
            const dir = path.posix.dirname(node.sourceRel);
            if (dir !== '.' && rel.startsWith(`${dir}/`) && !rel.startsWith(`${state.boardDirRel}/`)) {
              // Only treat as this node's change when the file name matches.
              if (rel === node.sourceRel) return true;
            }
            const notesRel = posixNormalize(path.posix.join(state.boardDirRel, 'nodes', `${node.id}.notes.jsonl`));
            if (rel === notesRel) return true;
          }
          return false;
        });
        if (externalTouched || paths.some((rel) => rel === state.boardDirRel || rel.startsWith(`${state.boardDirRel}/`) || rel === INDEX_REL || rel === ROLES_REL)) {
          affected.add(state.meta.id);
        }
      }
      if (indexChanged) {
        // Newly added boards do not need eager loading; the index reload is enough
        // until a snapshot or tool call asks for them.
        for (const meta of this.index?.boards ?? []) {
          const loaded = this.boards.get(meta.id);
          if (loaded && loaded.meta.path !== meta.path) affected.add(meta.id);
        }
      }
      const boardIds: string[] = [];
      if (indexChanged || rolesChanged) {
        for (const state of this.boards.values()) {
          await this.ensureRoles();
          state.roles = this.roles ?? state.roles;
        }
      }
      for (const boardId of affected) {
        const state = this.boards.get(boardId);
        if (!state) continue;
        const changed = await this.reloadBoard(state, { external: true });
        if (changed) {
          boardIds.push(boardId);
          await this.runAutomation(state);
          this.emit(boardId, 'external');
        }
      }
      const alerts = [...this.alertsByBoard.keys()].flatMap((id) => this.publicAlerts(id));
      return { changed: boardIds.length > 0 || indexChanged || rolesChanged, board_ids: boardIds, alerts };
    });
  }

  // -------------------------------------------------------------------------
  // Assets, files, references
  // -------------------------------------------------------------------------

  async scanMarkdownFiles(): Promise<MarkdownFileListing> {
    return this.enqueue(async () => {
      const results: MarkdownFileListing['files'] = [];
      const skipDirs = new Set(['.git', 'node_modules', '.dsh-canvas', 'dist', 'build', '.next', '.cache', 'coverage']);
      const limit = 600;
      const walk = async (relDir: string, depth: number): Promise<void> => {
        if (results.length >= limit || depth > 6) return;
        let entries: fs.Dirent[];
        try {
          entries = await fsp.readdir(relDir ? this.abs(relDir) : this.root, { withFileTypes: true });
        } catch {
          return;
        }
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
          if (results.length >= limit) return;
          if (entry.name.startsWith('.') && entry.name !== '.') {
            if (skipDirs.has(entry.name)) continue;
            continue;
          }
          const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
          if (entry.isDirectory()) {
            if (skipDirs.has(entry.name)) continue;
            await walk(rel, depth + 1);
          } else if (entry.isFile() && /\.md$/i.test(entry.name)) {
            try {
              const st = await fsp.stat(this.abs(rel));
              let title: string | undefined;
              try {
                const head = await fsp.readFile(this.abs(rel), 'utf8');
                const h1 = /^#\s+(.+?)\s*#*\s*$/m.exec(head.slice(0, 4000));
                title = h1?.[1]?.trim();
              } catch {
                /* ignore */
              }
              results.push({ path: rel, ...(title ? { title } : {}), size: st.size, mtime: st.mtimeMs });
            } catch {
              /* ignore */
            }
          }
        }
      };
      await walk('', 0);
      return { files: results };
    });
  }

  async revokeTicket(ticketId: string): Promise<{ ok: boolean; error?: CanvasError }> {
    return this.enqueue(async () => {
      await this.ensureInternal();
      const ticket = this.ticketStore?.get(ticketId);
      if (!ticket) return { ok: false, error: errorObject('TICKET_INVALID', `ticket 不存在：${ticketId}`) };
      if (ticket.status === 'used') return { ok: false, error: errorObject('TICKET_USED', 'ticket 已被使用，无法撤销') };
      if (ticket.status === 'revoked') return { ok: false, error: errorObject('TICKET_REVOKED', 'ticket 已经被撤销') };
      if (this.ticketStore?.isExpired(ticket, this.nowFn())) {
        return { ok: false, error: errorObject('TICKET_EXPIRED', 'ticket 已过期，无需撤销') };
      }
      this.ticketStore?.revoke(ticketId);
      await this.saveTickets();
      return { ok: true };
    });
  }

  async buildReferences(
    boardId: string,
    refs: ReferenceSpec[],
  ): Promise<{ ok: boolean; contexts?: ReferenceContext[]; targets?: TicketTarget[]; default_capabilities?: Capability[]; error?: CanvasError }> {
    return this.enqueue(async () => {
      await this.ensureInternal();
      if (!Array.isArray(refs) || refs.length === 0) {
        return { ok: false, error: errorObject('INVALID_REQUEST', '至少需要一个引用') };
      }
      if (refs.length > 20) return { ok: false, error: errorObject('INVALID_REQUEST', '一次最多 20 个引用') };
      const contexts: ReferenceContext[] = [];
      const targets: TicketTarget[] = [];
      const caps = new Set<Capability>();
      const seenTokens = new Set<string>();
      for (const ref of refs) {
        let state: BoardState;
        try {
          const targetBoard = (ref as any).board_id || boardId;
          state = await this.requireBoardState(targetBoard);
          if (await this.refreshBoardIfStale(state)) await this.runAutomation(state);
        } catch (error: any) {
          return { ok: false, error: errorObject(error?.code ?? 'BOARD_NOT_FOUND', String(error?.message ?? error)) };
        }
        const graphNode = (id: string): GraphNode | undefined => state.graph.nodes.find((node) => node.id === id);
        const add = (capsToAdd: Capability[]) => {
          for (const cap of capsToAdd) caps.add(cap);
        };
        const nodeBlock = (id: string): { node: NodeRuntime; graphNode: GraphNode } | null => {
          const runtime = state.nodes.get(id);
          const gn = graphNode(id);
          if (!runtime || !gn) return null;
          return { node: runtime, graphNode: gn };
        };
        const edgeLines = (id: string): string[] => {
          const incoming = state.graph.edges.filter((edge) => edge.to === id);
          const outgoing = state.graph.edges.filter((edge) => edge.from === id);
          const fmt = (edge: GraphEdge) => {
            const label = edge.label ? `「${edge.label}」` : '';
            const cond = edge.condition ? ` if ${edge.condition}` : '';
            const type = edge.edge_type && edge.edge_type !== 'normal' ? ` [${edge.edge_type}]` : '';
            return `${edge.from} → ${edge.to}${label}${cond}${type}`;
          };
          const lines: string[] = [];
          if (incoming.length > 0) lines.push(`入边：${incoming.map(fmt).join('；')}`);
          if (outgoing.length > 0) lines.push(`出边：${outgoing.map(fmt).join('；')}`);
          return lines;
        };
        const nodeSummaryLines = (id: string): string[] => {
          const info = nodeBlock(id);
          if (!info) return [`- ${id}（缺失）`];
          const title = info.graphNode.title || info.node.parsed?.title || id;
          const status = nodeStatusOf(info.node);
          const owner = info.node.parsed?.owner_session || info.node.parsed?.owner_role || '未分配';
          const summary = info.node.parsed?.summary ? ` — ${info.node.parsed.summary}` : '';
          return [`- ${id}（${title}，${status}，负责人 ${owner}）${summary}`];
        };

        switch (ref.kind) {
          case 'node': {
            const info = nodeBlock(ref.node_id);
            if (!info) return { ok: false, error: errorObject('REF_NOT_FOUND', `节点不存在：${ref.node_id}`) };
            const token = `@node:${ref.node_id}`;
            if (seenTokens.has(token)) continue;
            seenTokens.add(token);
            const lines = [
              `### ${token}`,
              `- 画板：${state.meta.id}（${state.boardTitle}）`,
              `- 标题：${info.graphNode.title || info.node.parsed?.title || ref.node_id}`,
              `- 状态：${nodeStatusOf(info.node)}`,
              `- 负责人：${info.node.parsed?.owner_session || info.node.parsed?.owner_role || '未分配'}`,
              `- 标签：${info.node.parsed?.tags?.join(', ') || '无'}`,
              `- 摘要：${info.node.parsed?.summary || '（无）'}`,
              ...(info.node.outputs.length > 0 ? [`- 产出：${info.node.outputs.map((item) => `${item.path}${item.caption ? `（${item.caption}）` : ''}`).join('；')}`] : []),
              ...edgeLines(ref.node_id),
              `- 文件：${info.node.sourceRel}`,
              '需要完整正文时请调用 canvas_read(node_detail) 读取；修改范围仅限该节点文件。',
            ];
            contexts.push({ token, kind: 'node', text: lines.join('\n') });
            targets.push({ kind: 'node', node_id: ref.node_id });
            add(['content.write', 'layout.write']);
            break;
          }
          case 'node_lines': {
            const info = nodeBlock(ref.node_id);
            if (!info || info.node.raw === null) return { ok: false, error: errorObject('REF_NOT_FOUND', `节点或文件不存在：${ref.node_id}`) };
            const [a, b] = ref.lines;
            const start = Math.max(1, Math.min(Math.floor(a), Math.floor(b)));
            const end = Math.min(lineCount(info.node.raw), Math.max(Math.floor(a), Math.floor(b)));
            if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
              return { ok: false, error: errorObject('INVALID_REQUEST', '行范围无效') };
            }
            const token = `@node:${ref.node_id}#L${start}-L${end}`;
            if (seenTokens.has(token)) continue;
            seenTokens.add(token);
            const sha = hashLines(info.node.raw, start, end);
            const allLines = splitLines(info.node.raw);
            const ctxStart = Math.max(1, start - 5);
            const ctxEnd = Math.min(allLines.length, end + 5);
            const numbered: string[] = [];
            for (let i = ctxStart; i <= ctxEnd; i += 1) {
              const mark = i >= start && i <= end ? '>' : ' ';
              numbered.push(`${mark} ${String(i).padStart(4, '0')} | ${allLines[i - 1] ?? ''}`);
            }
            const lines = [
              `### ${token}`,
              `- 画板：${state.meta.id}（${state.boardTitle}）`,
              `- 节点：${ref.node_id}（${info.graphNode.title || info.node.parsed?.title || ref.node_id}）`,
              `- 选中行：L${start}-L${end}（含选中内容与前后各 5 行上下文；以 > 标记的是允许修改的行）`,
              `- 选中内容 sha256：${sha}`,
              '```text',
              ...numbered,
              '```',
              '修改时只能替换上述选中行范围（ticket 行范围锁定），上下文仅作参考。',
            ];
            contexts.push({ token, kind: 'node_lines', text: lines.join('\n'), sha256: sha, lines: [start, end] });
            targets.push({ kind: 'node_lines', node_id: ref.node_id, lines: [start, end], sha256: sha });
            add(['content.write']);
            break;
          }
          case 'node_image': {
            const info = nodeBlock(ref.node_id);
            if (!info) return { ok: false, error: errorObject('REF_NOT_FOUND', `节点不存在：${ref.node_id}`) };
            const output = info.node.outputs.find((item) => item.id === ref.output_id);
            if (!output) return { ok: false, error: errorObject('ARTIFACT_NOT_FOUND', `产出不存在：${ref.output_id}`) };
            const token = `@node:${ref.node_id}#img:${ref.output_id}`;
            if (seenTokens.has(token)) continue;
            seenTokens.add(token);
            const lines = [
              `### ${token}`,
              `- 画板：${state.meta.id}（${state.boardTitle}）`,
              `- 节点：${ref.node_id}（${info.graphNode.title || info.node.parsed?.title || ref.node_id}）`,
              `- 图片路径：${output.path}`,
              `- 图注：${output.caption || '（无）'}`,
              `- 版本：${output.version || '未标注'}`,
              `- 存在：${output.exists === false ? '否（MISSING_ASSET）' : '是'}`,
              `- 节点摘要：${info.node.parsed?.summary || '（无）'}`,
              '可针对这张图片提出修改建议或引用具体区域；如需重新生成图片，请把新文件写到工作区内并用 canvas_patch attach_artifact / pin_artifact 挂载。',
            ];
            contexts.push({ token, kind: 'node_image', text: lines.join('\n') });
            targets.push({ kind: 'node_image', node_id: ref.node_id, output_id: ref.output_id });
            add(['content.write']);
            break;
          }
          case 'region': {
            const ids = [...new Set(ref.node_ids ?? [])];
            if (ids.length === 0) return { ok: false, error: errorObject('INVALID_REQUEST', 'region 需要 node_ids') };
            for (const id of ids) {
              if (!state.nodes.has(id)) return { ok: false, error: errorObject('REF_NOT_FOUND', `节点不存在：${id}`) };
            }
            const token = `@region[${ids.join(',')}]`;
            if (seenTokens.has(token)) continue;
            seenTokens.add(token);
            const boxes = ids.map((id) => state.layout.nodes[id]).filter(Boolean) as NodeLayout[];
            const minX = Math.min(...boxes.map((box) => box.x));
            const minY = Math.min(...boxes.map((box) => box.y));
            const maxX = Math.max(...boxes.map((box) => box.x + (box.width ?? DEFAULT_NODE_WIDTH)));
            const maxY = Math.max(...boxes.map((box) => box.y + (box.height ?? DEFAULT_NODE_HEIGHT)));
            const internalEdges = state.graph.edges.filter((edge) => ids.includes(edge.from) && ids.includes(edge.to));
            const lines = [
              `### ${token}`,
              `- 画板：${state.meta.id}（${state.boardTitle}）`,
              `- 区域范围：x=${minX}, y=${minY}, width=${maxX - minX}, height=${maxY - minY}`,
              '- 包含节点：',
              ...ids.flatMap((id) => nodeSummaryLines(id)),
              ...(internalEdges.length > 0 ? [`- 区域内连线：${internalEdges.map((edge) => `${edge.from}→${edge.to}${edge.label ? `「${edge.label}」` : ''}${edge.condition ? ` if ${edge.condition}` : ''}`).join('；')}`] : []),
              '这是区域级引用：仅可修改上述节点及它们之间的连线/布局，不要改动区域外内容。',
            ];
            contexts.push({ token, kind: 'region', text: lines.join('\n') });
            targets.push({ kind: 'region', node_ids: ids });
            add(['content.write', 'layout.write']);
            break;
          }
          case 'group': {
            const group = state.layout.groups.find((item) => item.id === ref.group_id);
            if (!group) return { ok: false, error: errorObject('REF_NOT_FOUND', `分组不存在：${ref.group_id}`) };
            const members = state.graph.nodes.filter((node) => state.layout.nodes[node.id]?.group_id === group.id).map((node) => node.id);
            const token = `@group:${group.id}`;
            if (seenTokens.has(token)) continue;
            seenTokens.add(token);
            const lines = [
              `### ${token}`,
              `- 画板：${state.meta.id}（${state.boardTitle}）`,
              `- 分组：${group.label}（id=${group.id}）`,
              `- 范围：x=${group.x}, y=${group.y}, width=${group.width}, height=${group.height}`,
              `- 成员节点（${members.length}）：`,
              ...(members.length > 0 ? members.flatMap((id) => nodeSummaryLines(id)) : ['（空分组）']),
              '这是分组级引用：可以调整分组内节点、分组范围及布局，不要改动分组外内容。',
            ];
            contexts.push({ token, kind: 'group', text: lines.join('\n') });
            targets.push({ kind: 'group', group_id: group.id });
            add(['layout.write', 'content.write']);
            break;
          }
          case 'edge': {
            const edge = state.graph.edges.find((item) => item.id === ref.edge_id);
            if (!edge) return { ok: false, error: errorObject('REF_NOT_FOUND', `边不存在：${ref.edge_id}`) };
            const token = `@edge:${edge.id}`;
            if (seenTokens.has(token)) continue;
            seenTokens.add(token);
            const fromInfo = nodeBlock(edge.from);
            const toInfo = nodeBlock(edge.to);
            const lines = [
              `### ${token}`,
              `- 画板：${state.meta.id}（${state.boardTitle}）`,
              `- 连线：${edge.from} → ${edge.to}（id=${edge.id}）`,
              `- 类型：${edge.edge_type ?? 'normal'}`,
              `- 标签：${edge.label || '（无）'}`,
              `- 条件：${edge.condition || '（无）'}`,
              `- 起点节点：${edge.from}${fromInfo ? `（${fromInfo.graphNode.title || fromInfo.node.parsed?.title || edge.from}，${nodeStatusOf(fromInfo.node)}）` : '（缺失）'}`,
              `- 终点节点：${edge.to}${toInfo ? `（${toInfo.graphNode.title || toInfo.node.parsed?.title || edge.to}，${nodeStatusOf(toInfo.node)}）` : '（缺失）'}`,
              '这是连线级引用：可以修改该边的 label/condition/edge_type，或删除/重建这一条边；不要改动其他连线。',
            ];
            contexts.push({ token, kind: 'edge', text: lines.join('\n') });
            targets.push({ kind: 'edge', edge_id: edge.id });
            add(['topology.write']);
            break;
          }
          default:
            return { ok: false, error: errorObject('INVALID_REQUEST', `未知引用类型：${(ref as any)?.kind}`) };
        }
      }
      if (contexts.length === 0) return { ok: false, error: errorObject('INVALID_REQUEST', '引用为空或重复') };
      return { ok: true, contexts, targets, default_capabilities: [...caps] };
    });
  }

  // -------------------------------------------------------------------------
  // Session assignment (reference building + ticket)
  // -------------------------------------------------------------------------

  async assign(input: {
    board_id: string;
    session_id?: string;
    target_session?: string;
    references: ReferenceSpec[];
    instruction: string;
    allowed_capabilities?: Capability[];
    review_mode?: 'direct' | 'preview_then_accept';
    deliver: 'send' | 'draft' | 'none';
    include_image?: boolean;
    ttl_seconds?: number;
  }): Promise<AssignResult> {
    const instruction = String(input.instruction ?? '').trim();
    const targetSession = input.target_session || input.session_id;
    if (!targetSession) return { ok: false, error: errorObject('INVALID_REQUEST', '缺少目标会话') };
    if (instruction === '') return { ok: false, error: errorObject('INVALID_REQUEST', '请填写修改指令') };
    const refs = await this.buildReferences(input.board_id, input.references);
    if (!refs.ok || !refs.contexts || !refs.targets) return { ok: false, error: refs.error };
    const ticketResult = await this.issueTicket({
      board_id: input.board_id,
      target_session: targetSession,
      targets: refs.targets,
      ...(input.allowed_capabilities && input.allowed_capabilities.length > 0 ? { allowed_capabilities: input.allowed_capabilities } : { allowed_capabilities: refs.default_capabilities }),
      ...(input.review_mode ? { review_mode: input.review_mode } : {}),
      ...(input.ttl_seconds ? { ttl_seconds: input.ttl_seconds } : {}),
      instruction,
      reference_tokens: refs.contexts.map((context) => context.token),
    });
    if (!ticketResult.ok || !ticketResult.ticket) return { ok: false, error: ticketResult.error };
    const ticket = ticketResult.ticket;
    const text = composeAssignMessage(ticket, refs.contexts, instruction);
    return {
      ok: true,
      ticket,
      token_text: refs.contexts.map((context) => context.token).join(' '),
      message: text,
      delivered: false,
    };
  }

  // -------------------------------------------------------------------------
  // Watcher helpers
  // -------------------------------------------------------------------------

  watchedDirs(): string[] {
    const dirs = new Set<string>();
    dirs.add(this.root);
    const canvasAbs = this.abs(CANVAS_DIR);
    if (fs.existsSync(canvasAbs)) dirs.add(canvasAbs);
    for (const state of this.boards.values()) {
      const boardDir = this.abs(state.boardDirRel);
      if (fs.existsSync(boardDir)) dirs.add(boardDir);
      const nodesDir = this.abs(posixNormalize(path.posix.join(state.boardDirRel, 'nodes')));
      if (fs.existsSync(nodesDir)) dirs.add(nodesDir);
      for (const node of state.nodes.values()) {
        if (!node.internal && node.sourceRel) {
          const dir = path.dirname(this.abs(node.sourceRel));
          if (fs.existsSync(dir)) dirs.add(dir);
        }
      }
    }
    return [...dirs];
  }

  async frozenSources(): Promise<string[]> {
    return this.enqueue(async () => {
      await this.ensureInternal();
      const index = await this.ensureIndex();
      await this.ensureRoles();
      const files = new Set<string>();
      for (const meta of index.boards) {
        try {
          const state = await this.ensureBoardState(meta);
          if (state.acl.mode !== 'strict') continue;
          for (const node of state.nodes.values()) {
            if (this.effectiveFrozen(state.layout, node.id) && node.exists) files.add(node.sourceRel);
          }
        } catch {
          /* ignore broken board */
        }
      }
      return [...files].sort();
    });
  }

  /** Build a JSON Canvas 1.0 export for a board. */
  async exportJsonCanvas(boardId: string): Promise<{ ok: boolean; content?: string; error?: CanvasError }> {
    return this.enqueue(async () => {
      try {
        const state = await this.requireBoardState(boardId);
        if (await this.refreshBoardIfStale(state)) await this.runAutomation(state);
        const pending = this.pendingProposalCounts(state);
        const nodes: NodeSummary[] = [];
        for (const graphNode of state.graph.nodes) {
          const node = state.nodes.get(graphNode.id);
          if (!node) continue;
          nodes.push(this.summarizeNode(state, graphNode, node, state.layout, pending, {}));
        }
        const content = toJsonCanvas({ graph: state.graph, layout: state.layout, nodes });
        if (this.opts.exportJsonCanvas !== false) {
          try {
            await this.writeAtomic(`${state.boardDirRel}/${state.meta.id}.canvas`, content, { echo: true });
          } catch (error) {
            this.log.warn?.('[weaveflow] 写入 .canvas 失败', error);
          }
        }
        return { ok: true, content };
      } catch (error: any) {
        return { ok: false, error: errorObject(error?.code ?? 'BOARD_NOT_FOUND', String(error?.message ?? error)) };
      }
    });
  }
}

// ---------------------------------------------------------------------------
// Free helpers
// ---------------------------------------------------------------------------

function graphNodeTitle(nodes: GraphNode[], id: string): string | undefined {
  const node = nodes.find((item) => item.id === id);
  if (!node) return undefined;
  return typeof node.title === 'string' && node.title.trim() ? node.title : undefined;
}

function frozenMessage(state: BoardState, target: PermissionTarget, opIndex: number, op: string): string {
  const id = target.nodeId ?? target.groupId ?? target.edgeId ?? '?';
  const layoutNode = target.nodeId ? state.layout.nodes[target.nodeId] : undefined;
  const group = layoutNode?.group_id ? state.layout.groups.find((item) => item.id === layoutNode.group_id) : undefined;
  if (layoutNode?.frozen) return `节点 ${id} 已被 ${layoutNode.frozen_by || '人类'} 冻结（FROZEN_BY_HUMAN），Agent 不可修改；如需修改请先让人类解冻。`;
  if (group?.frozen) return `分组 ${group.id} 已被 ${group.frozen_by || '人类'} 冻结（FROZEN_BY_HUMAN），Agent 不可修改其中的节点 ${id}；如需修改请先让人类解冻。`;
  return `目标 ${id} 已被冻结（FROZEN_BY_HUMAN），Agent 不可修改（操作 ${op}，第 ${opIndex + 1} 项）。`;
}

export function composeAssignMessage(ticket: Ticket, contexts: ReferenceContext[], instruction: string): string {
  const reviewNote =
    ticket.review_mode === 'preview_then_accept'
      ? '当前 ticket 为「先预览再写入」模式：调用 canvas_patch 不会直接落盘，而是生成 preview，等待人类在画布中 Accept 后才生效；你先提交预览并说明改动即可。'
      : '当前 ticket 为「直接写入」模式：调用 canvas_patch 落盘后，结果会实时同步到人类画布。';
  const caps = ticket.allowed_capabilities.join(', ');
  const lines = [
    `[协作画布任务] 画板：${ticket.board_id}；ticket：${ticket.ticket_id}；到期：${ticket.expires_at}`,
    '',
    '你在本次任务中获得了受限的画布写权限，只能修改下面引用所覆盖的范围：',
    ...contexts.map((context) => context.text),
    '',
    '## 执行要求',
    `- 使用 \`canvas_patch\` 提交修改，必须携带 \`ticket_id: "${ticket.ticket_id}"\`、\`board_id: "${ticket.board_id}"\`，并带上你读到的 \`base_rev\`。`,
    `- 允许的能力：${caps}。越界修改会被拒绝或转为待审批提议。`,
    `- ${reviewNote}`,
    '- 修改节点正文时保持 front matter 完整；不要直接编辑 layout.json 或 BOARD.md 以外的内部文件。',
    '- 完成后简要说明改了什么；如需要更多上下文，用 `canvas_read`（view=node_detail）读取。',
    '',
    '## 人类指令',
    instruction,
    '',
    `引用：${contexts.map((context) => context.token).join(' ')}`,
  ];
  return lines.join('\n');
}

export default WorkspaceStore;
