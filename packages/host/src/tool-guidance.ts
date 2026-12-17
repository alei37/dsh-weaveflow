/**
 * tool-guidance.ts — pure helpers that turn a `canvas_patch` permission denial
 * into actionable guidance for the model: a concise Chinese `hint` plus a
 * ready-to-replay `canvas_propose` fallback payload.
 *
 * Kept free of I/O, store access and host state so `tools.ts` stays focused on
 * validation and call dispatch. Only `canvas_patch` is decorated; other tools
 * (including `canvas_propose` itself) return their errors untouched.
 */

/** Capabilities whose denial means "this session may not write this directly". */
export const WRITE_CAPABILITIES = [
  'topology.write',
  'layout.write',
  'content.write',
  'runtime.write',
  'review.write',
] as const;

const WRITE_CAPABILITY_SET: ReadonlySet<string> = new Set(WRITE_CAPABILITIES);
const WRITE_CAPABILITY_PATTERN = /(?:topology|layout|content|runtime|review)\.write/g;

export interface ProposeFallback {
  tool: 'canvas_propose';
  arguments: {
    board_id: string;
    reason: string;
    ops: unknown[];
    requested_scope?: string;
    base_rev?: number;
  };
  note: string;
}

export interface ToolErrorGuidance {
  hint: string;
  fallback: ProposeFallback;
}

export interface ToolErrorContext {
  /** Tool name; guidance is produced only for `canvas_patch`. */
  tool: string;
  /** Resolved board id (default board already applied). */
  boardId: string;
  /** Original `ops` array from the failed call (reused verbatim in fallback). */
  ops: unknown[];
  requestedScope?: string;
  baseRev?: number;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function errorDetails(error: unknown): Record<string, unknown> | undefined {
  const record = asRecord(error);
  return record ? asRecord(record.details) : undefined;
}

/** Capabilities attached to a denial (accepts `string[]` or a single string). */
export function denialCapabilities(error: unknown): string[] {
  const details = errorDetails(error);
  if (!details) return [];
  const raw = details.capability;
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [];
  const result: string[] = [];
  for (const item of list) {
    if (typeof item === 'string' && item !== '' && !result.includes(item)) result.push(item);
  }
  return result;
}

/**
 * True when a patch error is a structural / write-capability permission denial
 * that a human-approved proposal can route around:
 *  - `code === 'FORBIDDEN'`
 *  - not a frozen-node denial (`FROZEN_BY_HUMAN` stays as-is)
 *  - denial references a write capability (`topology.write` / `layout.write` /
 *    `content.write` / `runtime.write` / `review.write`) or is an ACL scope
 *    denial (`reason_code: 'FORBIDDEN'`) without a capability list.
 * `admin`-only and human-only denials (no capability, no ACL reason_code) are
 * excluded: those operations cannot be performed by a session at all.
 */
export function isStructuralPermissionDenial(error: unknown): boolean {
  const record = asRecord(error);
  if (!record || record.code !== 'FORBIDDEN') return false;
  const details = errorDetails(error) ?? {};
  if (details.code === 'FROZEN_BY_HUMAN' || details.reason_code === 'FROZEN_BY_HUMAN') return false;
  if (details.code === 'HUMAN_ONLY' || details.reason_code === 'HUMAN_ONLY') return false;
  const capabilities = denialCapabilities(error);
  if (capabilities.length > 0) return capabilities.some((capability) => WRITE_CAPABILITY_SET.has(capability));
  if (details.reason_code === 'FORBIDDEN') return true;
  // Some patch denials (e.g. `auto_layout` requiring layout.write) come back
  // without details; fall back to the capability named in the message.
  const message = typeof record.message === 'string' ? record.message : '';
  return /(?:topology|layout|content|runtime|review)\.write/.test(message);
}

function denialLabel(error: unknown): string {
  const capabilities = denialCapabilities(error);
  if (capabilities.length > 0) return capabilities.join(' / ');
  const details = errorDetails(error);
  const op = details && typeof details.op === 'string' ? details.op : '';
  if (op) return op;
  const record = asRecord(error);
  const message = record && typeof record.message === 'string' ? record.message : '';
  const named = message.match(WRITE_CAPABILITY_PATTERN);
  if (named && named.length > 0) return [...new Set(named)].join(' / ');
  return 'ACL';
}

/** Concise Chinese hint explaining the denial and the proposal workaround. */
export function buildProposeHint(error: unknown): string {
  return `当前会话缺少直接写入权限（${denialLabel(error)}）。可改用 canvas_propose 提交待人类审批的提议：复用本次 ops 并填写 reason。`;
}

/**
 * Build a `canvas_propose` call that is directly reusable from the arguments
 * `canvas_propose` accepts (`board_id`, `reason`, `ops`, optional
 * `requested_scope` / `base_rev`).
 */
export function buildProposeFallback(
  context: Pick<ToolErrorContext, 'boardId' | 'ops'> &
    Partial<Pick<ToolErrorContext, 'requestedScope' | 'baseRev'>> & { error?: unknown },
): ProposeFallback {
  const label = context.error !== undefined ? denialLabel(context.error) : 'ACL';
  const args: ProposeFallback['arguments'] = {
    board_id: context.boardId,
    reason: `缺少直接写入权限（${label}），申请通过提议执行本次修改。`,
    ops: context.ops,
    ...(context.requestedScope ? { requested_scope: context.requestedScope } : {}),
    ...(typeof context.baseRev === 'number' && Number.isFinite(context.baseRev)
      ? { base_rev: context.baseRev }
      : {}),
  };
  return {
    tool: 'canvas_propose',
    arguments: args,
    note: '将 fallback.arguments 原样传给 canvas_propose 即可创建待人类审批的提议（人类批准前不会应用）。',
  };
}

/**
 * Add `hint` + `fallback` to a structured tool error payload (e.g. a
 * `PatchResult` with `ok: false` and `error: { code: 'FORBIDDEN', ... }`).
 * Existing fields — including `error.code` / `message` / `details` — are left
 * untouched. Returns the payload unchanged when it is not a structural
 * permission denial or the tool is not `canvas_patch`.
 */
export function decorateToolError<T extends { error?: unknown }>(
  payload: T,
  context: ToolErrorContext,
): T & Partial<ToolErrorGuidance> {
  if (context.tool !== 'canvas_patch') return payload;
  if (!payload || !isStructuralPermissionDenial(payload.error)) return payload;
  return {
    ...payload,
    hint: buildProposeHint(payload.error),
    fallback: buildProposeFallback({ ...context, error: payload.error }),
  };
}
