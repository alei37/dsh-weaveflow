/**
 * One-time assignment tickets, previews, and per-op ticket scope splitting.
 *
 * A ticket authorizes a target session to apply a limited set of operations to
 * a limited set of targets on one board. Ticket-level failures (missing /
 * expired / used / revoked / wrong board or session / stale node lines) fail
 * the whole call; per-op violations are reported as `outOfScope` entries and
 * can be routed to the proposal flow by the store.
 *
 * Host-only module (uses `node:crypto` for line-selection hashes). The line
 * hash mirrors `md-codec.hashLines`: sha256 hex of the 1-based inclusive lines
 * joined with `\n`, with CRLF normalized and a trailing newline not counted as
 * an extra line.
 */
import { createHash } from 'node:crypto';
import {
  CAPABILITIES,
  isCapability,
  type BoardGraph,
  type CanvasError,
  type CanvasOp,
  type Capability,
  type LayoutData,
  type Preview,
  type Ticket,
  type TicketInput,
  type TicketTarget,
} from './protocol';
import { describeOp, type OpPermission, type PermissionTarget } from './permissions';

export interface TicketState {
  next: number;
  tickets: Ticket[];
  previews: Preview[];
}

export const TICKET_ERROR_CODES = {
  invalid: 'TICKET_INVALID',
  expired: 'TICKET_EXPIRED',
  used: 'TICKET_USED',
  revoked: 'TICKET_REVOKED',
  scope: 'TICKET_SCOPE',
  stale: 'TICKET_STALE',
} as const;

export const TICKET_SCOPE_CODES = {
  humanOnly: 'HUMAN_ONLY',
  capability: 'CAPABILITY',
  outOfScope: 'OUT_OF_SCOPE',
} as const;

/** Default lifetime of a ticket: 30 minutes. */
export const DEFAULT_TICKET_TTL_SECONDS = 1800;

// ---------------------------------------------------------------------------
// Id helpers
// ---------------------------------------------------------------------------

function sequenceHex(sequence: number): string {
  const n = typeof sequence === 'number' && Number.isFinite(sequence) ? Math.max(0, Math.floor(sequence)) : 0;
  return n.toString(16).padStart(4, '0');
}

export function newTicketId(sequence: number): string {
  return `tkt_${sequenceHex(sequence)}`;
}

export function newPreviewId(sequence: number): string {
  return `pv_${sequenceHex(sequence)}`;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function cloneValue<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function uniqueCapabilities(values: unknown): Capability[] {
  const set = new Set<Capability>();
  if (Array.isArray(values)) {
    for (const value of values) {
      if (isCapability(value)) set.add(value);
    }
  }
  return CAPABILITIES.filter((cap) => set.has(cap));
}

function isTicketTarget(value: unknown): value is TicketTarget {
  if (!isRecord(value)) return false;
  switch (value.kind) {
    case 'node':
      return typeof value.node_id === 'string' && value.node_id !== '';
    case 'node_lines':
      return (
        typeof value.node_id === 'string' &&
        value.node_id !== '' &&
        Array.isArray(value.lines) &&
        value.lines.length === 2 &&
        typeof value.lines[0] === 'number' &&
        typeof value.lines[1] === 'number'
      );
    case 'edge':
      return typeof value.edge_id === 'string' && value.edge_id !== '';
    case 'group':
      return typeof value.group_id === 'string' && value.group_id !== '';
    case 'region':
      return Array.isArray(value.node_ids) && value.node_ids.every((id) => typeof id === 'string');
    case 'node_image':
      return typeof value.node_id === 'string' && typeof value.output_id === 'string';
    case 'board':
      return true;
    default:
      return false;
  }
}

function normalizeTicket(raw: unknown): Ticket | null {
  if (!isRecord(raw)) return null;
  const ticketId = typeof raw.ticket_id === 'string' ? raw.ticket_id.trim() : '';
  if (ticketId === '') return null;
  const targets = Array.isArray(raw.targets) ? raw.targets.filter(isTicketTarget).map((t) => cloneValue(t)) : [];
  return {
    ticket_id: ticketId,
    board_id: typeof raw.board_id === 'string' ? raw.board_id : '',
    issued_by: 'human',
    target_session: typeof raw.target_session === 'string' ? raw.target_session : '',
    targets,
    allowed_capabilities: uniqueCapabilities(raw.allowed_capabilities),
    review_mode: raw.review_mode === 'preview_then_accept' ? 'preview_then_accept' : 'direct',
    expires_at: typeof raw.expires_at === 'string' ? raw.expires_at : new Date(0).toISOString(),
    created_at: typeof raw.created_at === 'string' ? raw.created_at : new Date(0).toISOString(),
    status: raw.status === 'used' || raw.status === 'revoked' ? raw.status : 'active',
    ...(typeof raw.instruction === 'string' ? { instruction: raw.instruction } : {}),
    ...(Array.isArray(raw.reference_tokens)
      ? { reference_tokens: raw.reference_tokens.filter((token): token is string => typeof token === 'string') }
      : {}),
  };
}

function normalizePreview(raw: unknown): Preview | null {
  if (!isRecord(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (id === '') return null;
  const status = raw.status;
  const normalized: Preview = {
    id,
    ticket_id: typeof raw.ticket_id === 'string' ? raw.ticket_id : '',
    board_id: typeof raw.board_id === 'string' ? raw.board_id : '',
    session_id: typeof raw.session_id === 'string' ? raw.session_id : '',
    created_at: typeof raw.created_at === 'string' ? raw.created_at : new Date(0).toISOString(),
    files: Array.isArray(raw.files) ? cloneValue(raw.files as Preview['files']) : [],
    before_rev: typeof raw.before_rev === 'number' && Number.isFinite(raw.before_rev) ? raw.before_rev : 0,
    status:
      status === 'accepted' || status === 'rejected' || status === 'conflict' || status === 'pending'
        ? status
        : 'pending',
  };
  if (typeof raw.description === 'string') normalized.description = raw.description;
  if (typeof raw.error === 'string') normalized.error = raw.error;
  if (isRecord(raw.visual)) normalized.visual = cloneValue(raw.visual as Preview['visual']);
  return normalized;
}

function normalizeState(value: unknown): TicketState {
  if (!isRecord(value)) return { next: 1, tickets: [], previews: [] };
  const rawTickets = Array.isArray(value.tickets) ? value.tickets : [];
  const tickets = rawTickets.map(normalizeTicket).filter((ticket): ticket is Ticket => ticket !== null);
  const rawPreviews = Array.isArray(value.previews) ? value.previews : [];
  const previews = rawPreviews.map(normalizePreview).filter((preview): preview is Preview => preview !== null);
  let next = typeof value.next === 'number' && Number.isFinite(value.next) ? Math.floor(value.next) : 1;
  next = Math.max(1, next);
  for (const ticket of tickets) {
    const match = /^tkt_([0-9a-fA-F]+)$/.exec(ticket.ticket_id);
    if (match) next = Math.max(next, parseInt(match[1] ?? '0', 16) + 1);
  }
  return { next, tickets, previews };
}

// ---------------------------------------------------------------------------
// TicketStore
// ---------------------------------------------------------------------------

export class TicketStore {
  private state: TicketState;

  constructor(state?: TicketState) {
    this.state = normalizeState(state);
  }

  issue(input: TicketInput, options?: { now?: Date; nowIso?: string }): Ticket {
    const now = options?.now instanceof Date && !Number.isNaN(options.now.getTime()) ? options.now : new Date();
    const nowIso = typeof options?.nowIso === 'string' && options.nowIso !== '' ? options.nowIso : now.toISOString();
    const targets = Array.isArray(input.targets)
      ? input.targets.filter(isTicketTarget).map((target) => cloneValue(target))
      : [];
    const rawTtl = input.ttl_seconds;
    const ttlSeconds =
      typeof rawTtl === 'number' && Number.isFinite(rawTtl) ? Math.max(0, rawTtl) : DEFAULT_TICKET_TTL_SECONDS;
    const expiresAt = new Date(now.getTime() + ttlSeconds * 1000).toISOString();

    let sequence = this.state.next;
    let ticketId = newTicketId(sequence);
    while (this.state.tickets.some((ticket) => ticket.ticket_id === ticketId)) {
      sequence += 1;
      ticketId = newTicketId(sequence);
    }
    this.state.next = sequence + 1;

    const explicitCaps = uniqueCapabilities(input.allowed_capabilities);
    const allowed = explicitCaps.length > 0 ? explicitCaps : defaultAllowedCapabilities(targets);
    const ticket: Ticket = {
      ticket_id: ticketId,
      board_id: input.board_id,
      issued_by: 'human',
      target_session: input.target_session,
      targets,
      allowed_capabilities: allowed,
      review_mode: input.review_mode === 'preview_then_accept' ? 'preview_then_accept' : 'direct',
      expires_at: expiresAt,
      created_at: nowIso,
      status: 'active',
      ...(typeof input.instruction === 'string' && input.instruction !== '' ? { instruction: input.instruction } : {}),
      ...(Array.isArray(input.reference_tokens) && input.reference_tokens.length > 0
        ? { reference_tokens: input.reference_tokens.filter((token): token is string => typeof token === 'string') }
        : {}),
    };
    this.state.tickets.push(ticket);
    return cloneValue(ticket);
  }

  get(id: string): Ticket | undefined {
    const found = this.state.tickets.find((ticket) => ticket.ticket_id === id);
    return found ? cloneValue(found) : undefined;
  }

  list(boardId?: string): Ticket[] {
    const source = typeof boardId === 'string' ? this.state.tickets.filter((ticket) => ticket.board_id === boardId) : this.state.tickets;
    return source.map((ticket) => cloneValue(ticket));
  }

  revoke(id: string): boolean {
    const ticket = this.state.tickets.find((candidate) => candidate.ticket_id === id);
    if (!ticket) return false;
    if (ticket.status !== 'active') return false;
    ticket.status = 'revoked';
    return true;
  }

  markUsed(id: string): void {
    const ticket = this.state.tickets.find((candidate) => candidate.ticket_id === id);
    if (!ticket) return;
    if (ticket.status === 'active') ticket.status = 'used';
  }

  isExpired(ticket: Ticket, now?: Date): boolean {
    const current = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
    const expires = Date.parse(ticket?.expires_at ?? '');
    if (!Number.isFinite(expires)) return true;
    return current.getTime() >= expires;
  }

  /**
   * Drop terminal tickets that are already expired and terminal previews older
   * than 7 days. Active tickets are kept even after expiry so the caller can
   * still report `TICKET_EXPIRED`; used/revoked tickets are kept until they
   * expire so the caller can still report `TICKET_USED` / `TICKET_REVOKED`.
   */
  prune(now?: Date): void {
    const current = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
    this.state.tickets = this.state.tickets.filter((ticket) => {
      if (ticket.status === 'active') return true;
      return !this.isExpired(ticket, current);
    });
    const retentionMs = 7 * 24 * 60 * 60 * 1000;
    this.state.previews = this.state.previews.filter((preview) => {
      if (preview.status === 'pending' || preview.status === 'conflict') return true;
      const created = Date.parse(preview.created_at ?? '');
      if (!Number.isFinite(created)) return true;
      return current.getTime() - created < retentionMs;
    });
  }

  addPreview(preview: Preview): void {
    const copy = cloneValue(preview);
    const index = this.state.previews.findIndex((existing) => existing.id === copy.id);
    if (index === -1) this.state.previews.push(copy);
    else this.state.previews[index] = copy;
  }

  getPreview(id: string): Preview | undefined {
    const found = this.state.previews.find((preview) => preview.id === id);
    return found ? cloneValue(found) : undefined;
  }

  listPreviews(boardId?: string, status?: Preview['status']): Preview[] {
    return this.state.previews
      .filter((preview) => {
        if (typeof boardId === 'string' && preview.board_id !== boardId) return false;
        if (typeof status === 'string' && preview.status !== status) return false;
        return true;
      })
      .map((preview) => cloneValue(preview));
  }

  updatePreview(id: string, patch: Partial<Preview>): Preview | undefined {
    const index = this.state.previews.findIndex((preview) => preview.id === id);
    if (index === -1) return undefined;
    const existing = this.state.previews[index]!;
    const merged: Preview = { ...existing, ...cloneValue(patch), id: existing.id };
    this.state.previews[index] = merged;
    return cloneValue(merged);
  }

  removePreview(id: string): boolean {
    const index = this.state.previews.findIndex((preview) => preview.id === id);
    if (index === -1) return false;
    this.state.previews.splice(index, 1);
    return true;
  }

  toJSON(): TicketState {
    return {
      next: this.state.next,
      tickets: this.state.tickets.map((ticket) => cloneValue(ticket)),
      previews: this.state.previews.map((preview) => cloneValue(preview)),
    };
  }

  static fromJSON(value: unknown): TicketStore {
    return new TicketStore(normalizeState(value));
  }
}

// ---------------------------------------------------------------------------
// Ticket validation & line targets
// ---------------------------------------------------------------------------

export interface TicketCheckState {
  boardId: string;
  graph: BoardGraph;
  layout: LayoutData;
  /**
   * Optional reader returning the current raw Markdown of a node file (`null`
   * when the file is missing). When provided, `splitOpsByTicket` verifies
   * `node_lines` targets that carry `sha256` and fails the ticket with
   * `TICKET_STALE` before analyzing ops. Alternatively the store can call
   * `staleLineTargets(ticket, readRaw)` itself.
   */
  lineRead?: (nodeId: string) => string | null;
}

export interface TicketSplit {
  ok: boolean;
  error?: CanvasError;
  allowed: { index: number; op: CanvasOp; req: OpPermission }[];
  outOfScope: { index: number; op: CanvasOp; reason: string; code: string }[];
}

export interface TicketLineTarget {
  node_id: string;
  lines: [number, number];
  sha256?: string;
}

export interface StaleLineTarget {
  node_id: string;
  lines: [number, number];
  expected_sha256: string;
  actual_sha256: string | null;
  reason: 'missing_file' | 'lines_out_of_range' | 'hash_mismatch';
}

/** Default capabilities a ticket gets from its targets. */
export function defaultAllowedCapabilities(targets: TicketTarget[]): Capability[] {
  const set = new Set<Capability>(['content.write']);
  for (const target of targets ?? []) {
    if (!target) continue;
    if (target.kind === 'node' || target.kind === 'group' || target.kind === 'region' || target.kind === 'board') {
      set.add('layout.write');
    }
  }
  return CAPABILITIES.filter((cap) => set.has(cap));
}

/** The `node_lines` targets of a ticket (for `staleLineTargets`). */
export function ticketLineTargets(ticket: Ticket | undefined | null): TicketLineTarget[] {
  const result: TicketLineTarget[] = [];
  for (const target of ticket?.targets ?? []) {
    if (!target || target.kind !== 'node_lines') continue;
    result.push({
      node_id: target.node_id,
      lines: [target.lines[0], target.lines[1]],
      ...(typeof target.sha256 === 'string' ? { sha256: target.sha256 } : {}),
    });
  }
  return result;
}

function selectableLines(raw: string): string[] {
  const normalized = raw.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function lineCountOf(raw: string): number {
  if (raw === '') return 0;
  return selectableLines(raw).length;
}

function hashLineSelection(raw: string, startLine: number, endLine: number): string {
  const lines = selectableLines(raw);
  const start = Math.max(1, Math.min(startLine, endLine, lines.length || 1));
  const end = Math.max(start, Math.min(Math.max(startLine, endLine), lines.length));
  return createHash('sha256').update(lines.slice(start - 1, end).join('\n'), 'utf8').digest('hex');
}

/**
 * Verify the `sha256` of every `node_lines` target that carries one against
 * the current file content. Returns one entry per stale target (empty array =
 * fresh). Targets without `sha256` are never stale.
 */
export function staleLineTargets(
  ticket: Ticket | undefined | null,
  readRaw: (nodeId: string) => string | null,
): StaleLineTarget[] {
  const result: StaleLineTarget[] = [];
  if (!ticket) return result;
  for (const target of ticket.targets ?? []) {
    if (!target || target.kind !== 'node_lines') continue;
    if (typeof target.sha256 !== 'string' || target.sha256 === '') continue;
    const lines: [number, number] = [target.lines[0], target.lines[1]];
    const raw = readRaw(target.node_id);
    if (raw === null || raw === undefined) {
      result.push({
        node_id: target.node_id,
        lines,
        expected_sha256: target.sha256,
        actual_sha256: null,
        reason: 'missing_file',
      });
      continue;
    }
    const total = lineCountOf(raw);
    if (!Number.isInteger(lines[0]) || !Number.isInteger(lines[1]) || lines[0] < 1 || lines[1] < lines[0] || lines[1] > total) {
      result.push({
        node_id: target.node_id,
        lines,
        expected_sha256: target.sha256,
        actual_sha256: null,
        reason: 'lines_out_of_range',
      });
      continue;
    }
    const actual = hashLineSelection(raw, lines[0], lines[1]);
    if (actual !== target.sha256) {
      result.push({
        node_id: target.node_id,
        lines,
        expected_sha256: target.sha256,
        actual_sha256: actual,
        reason: 'hash_mismatch',
      });
    }
  }
  return result;
}

/** Ticket-level validation (missing / board / session / used / revoked / expired). */
export function validateTicket(
  ticket: Ticket | undefined | null,
  state: Pick<TicketCheckState, 'boardId'>,
  sessionId: string,
  now?: Date,
): CanvasError | null {
  if (!ticket) {
    return { code: TICKET_ERROR_CODES.invalid, message: '票据不存在或无效' };
  }
  if (ticket.board_id !== state.boardId) {
    return {
      code: TICKET_ERROR_CODES.scope,
      message: `票据不属于画板 ${state.boardId}`,
      details: { ticket_board_id: ticket.board_id, board_id: state.boardId },
    };
  }
  if (ticket.target_session !== sessionId) {
    return {
      code: TICKET_ERROR_CODES.scope,
      message: '票据不属于当前会话',
      details: { target_session: ticket.target_session, session_id: sessionId },
    };
  }
  if (ticket.status === 'used') {
    return {
      code: TICKET_ERROR_CODES.used,
      message: '票据已使用，不能重复使用',
      details: { ticket_id: ticket.ticket_id },
    };
  }
  if (ticket.status === 'revoked') {
    return {
      code: TICKET_ERROR_CODES.revoked,
      message: '票据已被撤销',
      details: { ticket_id: ticket.ticket_id },
    };
  }
  if (ticket.status !== 'active') {
    return { code: TICKET_ERROR_CODES.invalid, message: `票据状态无效：${String(ticket.status)}` };
  }
  const current = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const expires = Date.parse(ticket.expires_at ?? '');
  if (!Number.isFinite(expires) || current.getTime() >= expires) {
    return {
      code: TICKET_ERROR_CODES.expired,
      message: '票据已过期，请重新分配',
      details: { ticket_id: ticket.ticket_id, expires_at: ticket.expires_at },
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Op <-> ticket scope matching
// ---------------------------------------------------------------------------

function opTargetNodeIds(target: PermissionTarget): string[] {
  const ids: string[] = [];
  const add = (id: string | undefined): void => {
    if (typeof id === 'string' && id !== '' && !ids.includes(id)) ids.push(id);
  };
  add(target.nodeId);
  if (target.node) add(target.node.id);
  for (const ctx of target.nodes ?? []) add(ctx?.id);
  return ids;
}

function groupOfNode(nodeId: string, opTarget: PermissionTarget, state: TicketCheckState): string | null {
  const layoutNode = state.layout?.nodes?.[nodeId];
  if (layoutNode?.group_id) return layoutNode.group_id;
  if (opTarget.node && opTarget.node.id === nodeId && opTarget.node.group_id) return opTarget.node.group_id;
  const graphNode = (state.graph?.nodes ?? []).find((node) => node.id === nodeId) as Record<string, unknown> | undefined;
  const graphGroup = typeof graphNode?.group_id === 'string' && graphNode.group_id !== '' ? graphNode.group_id : null;
  return graphGroup;
}

function opTargetEdge(
  opTarget: PermissionTarget,
  state: TicketCheckState,
): { from: string; to: string } | null {
  if (opTarget.edge) return { from: opTarget.edge.from, to: opTarget.edge.to };
  if (opTarget.edgeId !== undefined) {
    const edge = state.graph?.edges?.find((candidate) => candidate.id === opTarget.edgeId);
    if (edge) return { from: edge.from, to: edge.to };
  }
  return null;
}

function ticketEdgeEndpoints(
  target: Extract<TicketTarget, { kind: 'edge' }>,
  state: TicketCheckState,
): { from: string; to: string } | null {
  const edge = state.graph?.edges?.find((candidate) => candidate.id === target.edge_id);
  return edge ? { from: edge.from, to: edge.to } : null;
}

function isEdgeOp(op: CanvasOp): boolean {
  return op.op === 'add_edge' || op.op === 'update_edge' || op.op === 'remove_edge';
}

function isLayoutOp(op: CanvasOp): boolean {
  return op.op === 'set_node_layout' || op.op === 'set_layout';
}

/** Whether a single op target is covered by a single ticket target. */
function ticketTargetCoversOpTarget(
  ticketTarget: TicketTarget,
  opTarget: PermissionTarget,
  op: CanvasOp,
  state: TicketCheckState,
): boolean {
  const nodeIds = opTargetNodeIds(opTarget);
  const isEdgeTarget = opTarget.edgeId !== undefined || (opTarget.edge !== undefined && opTarget.edge !== null);
  switch (ticketTarget.kind) {
    case 'board':
      return true;
    case 'node':
      return nodeIds.includes(ticketTarget.node_id);
    case 'node_lines':
      return (
        op.op === 'replace_node_lines' &&
        op.node_id === ticketTarget.node_id &&
        Number.isInteger(op.start_line) &&
        Number.isInteger(op.end_line) &&
        op.start_line >= 1 &&
        op.start_line <= op.end_line &&
        op.start_line >= ticketTarget.lines[0] &&
        op.end_line <= ticketTarget.lines[1]
      );
    case 'edge': {
      const targetEdgeId = opTarget.edgeId ?? opTarget.edge?.id;
      if (isEdgeOp(op) && targetEdgeId !== undefined && targetEdgeId === ticketTarget.edge_id) return true;
      if (!isLayoutOp(op)) return false;
      const endpoints = ticketEdgeEndpoints(ticketTarget, state);
      if (!endpoints) return false;
      return nodeIds.some((id) => id === endpoints.from || id === endpoints.to);
    }
    case 'group': {
      if (opTarget.groupId !== undefined) return opTarget.groupId === ticketTarget.group_id;
      // Edge ops are not covered by a group ticket: only group layout ops and
      // ops on member nodes are.
      if (isEdgeTarget) return false;
      return nodeIds.some((id) => groupOfNode(id, opTarget, state) === ticketTarget.group_id);
    }
    case 'region': {
      const listed = new Set(ticketTarget.node_ids ?? []);
      if (isEdgeTarget) {
        if (!isEdgeOp(op)) return false;
        const edge = opTargetEdge(opTarget, state);
        return edge !== null && listed.has(edge.from) && listed.has(edge.to);
      }
      if (opTarget.groupId !== undefined) {
        for (const nodeId of listed) {
          if (groupOfNode(nodeId, opTarget, state) === opTarget.groupId) return true;
        }
        return false;
      }
      return nodeIds.some((id) => listed.has(id));
    }
    case 'node_image':
      return (
        (op.op === 'attach_artifact' || op.op === 'detach_artifact' || op.op === 'pin_artifact') &&
        op.node_id === ticketTarget.node_id
      );
    default:
      return false;
  }
}

function describeTicketTarget(target: TicketTarget): string {
  switch (target.kind) {
    case 'node':
      return `节点 ${target.node_id}`;
    case 'node_lines':
      return `节点 ${target.node_id} 第 ${target.lines[0]}-${target.lines[1]} 行`;
    case 'edge':
      return `连线 ${target.edge_id}`;
    case 'group':
      return `分组 ${target.group_id}`;
    case 'region':
      return `区域 [${(target.node_ids ?? []).join(',')}]`;
    case 'node_image':
      return `节点 ${target.node_id} 产物 ${target.output_id}`;
    case 'board':
      return '画板';
    default:
      return '未知目标';
  }
}

function describeOpTarget(target: PermissionTarget): string {
  if (target.edgeId !== undefined || target.edge) {
    const id = target.edgeId ?? target.edge?.id;
    if (id !== undefined) return `连线 ${id}`;
    if (target.edge) return `连线 ${target.edge.from}→${target.edge.to}`;
    return '连线';
  }
  if (target.nodeId !== undefined && target.nodeId !== '') return `节点 ${target.nodeId}`;
  if (target.node && target.node.id) return `节点 ${target.node.id}`;
  if (target.groupId !== undefined) return `分组 ${target.groupId}`;
  if (target.boardLevel) return '画板';
  return '未知目标';
}

function missingCapabilityRequirement(permission: OpPermission, ticket: Ticket): Capability[] | null {
  const allowed = new Set<Capability>(ticket.allowed_capabilities ?? []);
  for (const requirement of permission.requirements ?? []) {
    if (!Array.isArray(requirement) || requirement.length === 0) continue;
    if (!requirement.some((cap) => allowed.has(cap))) return requirement;
  }
  return null;
}

function hasBoardTarget(ticket: Ticket): boolean {
  return (ticket.targets ?? []).some((target) => target && target.kind === 'board');
}

/**
 * Analyze ops against a ticket. Returns `ok:false` only for ticket-level
 * failures; per-op violations are listed in `outOfScope`. If
 * `state.lineRead` is provided, `node_lines` targets with `sha256` are checked
 * first and a mismatch fails the ticket with code `TICKET_STALE`.
 */
export function splitOpsByTicket(
  ticket: Ticket | undefined,
  ops: CanvasOp[],
  state: TicketCheckState,
  sessionId: string,
  now?: Date,
): TicketSplit {
  const list = Array.isArray(ops) ? ops : [];
  const ticketError = validateTicket(ticket, state, sessionId, now);
  if (ticketError || !ticket) {
    return {
      ok: false,
      error: ticketError ?? { code: TICKET_ERROR_CODES.invalid, message: '票据不存在或无效' },
      allowed: [],
      outOfScope: [],
    };
  }
  if (typeof state.lineRead === 'function') {
    const stale = staleLineTargets(ticket, state.lineRead);
    if (stale.length > 0) {
      return {
        ok: false,
        error: {
          code: TICKET_ERROR_CODES.stale,
          message: '票据引用的节点行内容已变化，票据已失效，请重新分配',
          details: { ticket_id: ticket.ticket_id, stale },
        },
        allowed: [],
        outOfScope: [],
      };
    }
  }

  const allowed: TicketSplit['allowed'] = [];
  const outOfScope: TicketSplit['outOfScope'] = [];
  const boardWide = hasBoardTarget(ticket);
  const opState = { graph: state.graph, layout: state.layout };

  list.forEach((op, index) => {
    let permission: OpPermission;
    try {
      permission = describeOp(op, opState);
    } catch (error: any) {
      outOfScope.push({
        index,
        op,
        reason: `无法识别操作：${String(error?.message ?? error)}`,
        code: 'UNKNOWN_OP',
      });
      return;
    }
    if (permission.humanOnly) {
      outOfScope.push({
        index,
        op,
        reason: `操作「${permission.summary}」仅限人工确认，不能通过票据执行`,
        code: TICKET_SCOPE_CODES.humanOnly,
      });
      return;
    }
    const missing = missingCapabilityRequirement(permission, ticket);
    if (missing) {
      outOfScope.push({
        index,
        op,
        reason: `票据未授权所需能力：${missing.join(' 或 ')}`,
        code: TICKET_SCOPE_CODES.capability,
      });
      return;
    }
    if (!boardWide) {
      const targets = permission.targets.length > 0 ? permission.targets : [{ boardLevel: true } as PermissionTarget];
      const violating: string[] = [];
      for (const target of targets) {
        const covered = ticket.targets.some((ticketTarget) =>
          ticketTargetCoversOpTarget(ticketTarget, target, op, state),
        );
        if (!covered) violating.push(describeOpTarget(target));
      }
      if (violating.length > 0) {
        outOfScope.push({
          index,
          op,
          reason: `操作目标超出票据范围：${violating.join('、')}（票据目标：${ticket.targets.map(describeTicketTarget).join('、') || '无'}）`,
          code: TICKET_SCOPE_CODES.outOfScope,
        });
        return;
      }
    }
    allowed.push({ index, op, req: permission });
  });

  return { ok: true, allowed, outOfScope };
}
