/**
 * rpc.ts — Host HTTP API under `API_PREFIX` (`/api/plugins/dsh-weaveflow`).
 *
 * One prefix route (`auth: 'required'`) handles:
 *   GET  /context /board /board/export /node /files /sessions /activity /acl /asset /asset/svg /events(SSE)
 *   POST /patch /board /undo /proposal/decide /preview/decide /note
 *        /assign /ticket/revoke /alert /acl /asset/svg
 *
 * `/acl`:
 *   GET  returns the board ACL, role definitions, session list plus the
 *        requesting session's roles/capabilities (`board`/`board_id`, `sessionId`).
 *   POST keeps the legacy full-object path (`body.acl`) and adds action-based
 *        edits: `action: 'set_mode' | 'grant_session' | 'revoke_session' |
 *        'clear_auto_grants' | 'set_claim_unassigned'` (board_id required;
 *        optional actor `sessionId`). `set_claim_unassigned` takes a boolean
 *        `allow` and persists `allow_claim_unassigned` in acl.yaml.
 *
 * Security:
 *  - writes require `Content-Type: application/json` (415 otherwise) and a
 *    same-origin `Origin`/`Referer` (or no cross-site `Sec-Fetch-Site`); a
 *    missing Origin is allowed for non-browser clients such as curl.
 *  - JSON bodies are capped at 4 MiB.
 *  - `/asset` only serves whitelisted image extensions from real paths that
 *    stay inside the workspace root (or configured `assetRoots`); SVG answers
 *    with `Content-Security-Policy: sandbox` + `X-Content-Type-Options: nosniff`.
 *  - `/asset/svg` reads/writes workspace-relative `.svg` files confined to the
 *    workspace real root: content is validated (well-formed SVG, no `<script>`,
 *    inline `on*` handlers, `javascript:` URLs or `<!ENTITY>`), writes use
 *    optimistic concurrency (`expected_hash` → 409 `SVG_CONFLICT`), back up the
 *    previous version under `.dsh-canvas/trash/svg-backups/`, and are atomic
 *    (tmp + fsync + rename).
 *  - `workspace=` is only honored for already-mounted workspaces or a session's
 *    canonical cwd; arbitrary directories can never be mounted by query.
 */

import fsp from 'node:fs/promises';
import path from 'node:path';

import {
  ACL_MODES,
  API_PREFIX,
  type AclConfig,
  type AssignResult,
  type BoardCreateRequest,
  type BoardGraph,
  type BoardSnapshot,
  type CanvasError,
  type CanvasEvent,
  type CanvasOp,
  type Capability,
  type NoteAppendRequest,
  type PatchActor,
  type PatchResult,
  type ReferenceSpec,
  type SessionInfo,
  type Ticket,
  jsonCanvasFilename,
  toJsonCanvas,
} from '@dsh-weaveflow/core';

import {
  errorMessage,
  HostError,
  isPathInside,
  type HostAdapter,
  type HostLoggerLike,
  type SessionPromptImagePart,
  type SessionPromptPart,
} from './host-adapter.js';
import {
  createSvgBackup,
  resolveSvgTarget,
  sha256Hex,
  validateSvgContent,
  validateSvgPath,
  writeSvgAtomic,
} from './svg-asset.js';
import type { WorkspaceRegistry, WorkspaceRuntime } from './workspaces.js';

// ---------------------------------------------------------------------------
// HTTP primitives
// ---------------------------------------------------------------------------

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const EVENT_HEARTBEAT_MS = 15000;
const ASSET_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  svg: 'image/svg+xml',
};
const PROMPT_IMAGE_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

function statusForCode(code: string): number {
  const upper = String(code || '').toUpperCase();
  if (upper === 'BOARD_NOT_FOUND' || upper === 'NODE_NOT_FOUND' || upper === 'NOT_FOUND') return 404;
  if (upper.includes('CONFLICT')) return 409;
  if (
    upper.startsWith('FORBIDDEN') ||
    upper.startsWith('TICKET_') ||
    upper.startsWith('FROZEN') ||
    upper.startsWith('ACL_') ||
    upper.startsWith('UNAUTHORIZED')
  ) {
    return 403;
  }
  if (
    upper === 'INVALID_REQUEST' ||
    upper === 'INVALID_PATH' ||
    upper === 'INVALID_OPS' ||
    upper.startsWith('MISSING') ||
    upper.startsWith('INVALID') ||
    upper.endsWith('_NOT_FOUND')
  ) {
    return 400;
  }
  return 400;
}

export function toHttpError(error: unknown): HttpError {
  if (error instanceof HttpError) return error;
  if (error instanceof HostError) {
    return new HttpError(error.status, error.code, error.message, error.details);
  }
  if (error !== null && typeof error === 'object' && typeof (error as any).code === 'string') {
    const value = error as { code: string; message?: unknown; details?: Record<string, unknown> };
    const code = value.code;
    const message = typeof value.message === 'string' && value.message ? value.message : code;
    return new HttpError(statusForCode(code), code, message, value.details);
  }
  if (error instanceof Error) {
    return new HttpError(500, 'INTERNAL_ERROR', error.message || '服务器内部错误');
  }
  return new HttpError(500, 'INTERNAL_ERROR', '服务器内部错误');
}

function headerValue(headers: Record<string, any>, name: string): string {
  if (!headers || typeof headers !== 'object') return '';
  const value = headers[name] ?? headers[name.toLowerCase()];
  if (Array.isArray(value)) return value.length > 0 ? String(value[0] ?? '') : '';
  return typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value);
}

/**
 * Cross-site write guard (mirrors dsh-lectero): a browser request must carry a
 * same-origin `Origin`/`Referer`, or at least not announce a cross-site fetch;
 * non-browser clients may omit both. Content-Type must be `application/json`.
 */
export function assertWriteRequest(req: any): void {
  const headers = req?.headers;
  if (!headers || typeof headers !== 'object') return;
  const host = (headerValue(headers, 'x-forwarded-host') || headerValue(headers, 'host')).trim().toLowerCase();
  const origin = headerValue(headers, 'origin').trim();
  const referer = headerValue(headers, 'referer').trim();
  if (origin || referer) {
    let sourceHost = '';
    try {
      sourceHost = new URL(origin || referer).host.toLowerCase();
    } catch {
      throw new HttpError(403, 'CROSS_SITE_REJECTED', '跨站请求被拒绝');
    }
    if (!host || sourceHost !== host) throw new HttpError(403, 'CROSS_SITE_REJECTED', '跨站请求被拒绝');
  } else {
    const site = headerValue(headers, 'sec-fetch-site').trim().toLowerCase();
    if (site && site !== 'same-origin' && site !== 'none') {
      throw new HttpError(403, 'CROSS_SITE_REJECTED', '跨站请求被拒绝');
    }
  }
  const contentType = headerValue(headers, 'content-type');
  if (!contentType.trim().toLowerCase().startsWith('application/json')) {
    throw new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE', '写接口需要 Content-Type: application/json');
  }
}

function parseJsonText(text: string): Record<string, any> {
  if (text === '') return {};
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new HttpError(400, 'INVALID_JSON', '请求体必须是合法 JSON');
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, 'INVALID_JSON', '请求体必须是 JSON 对象');
  }
  return value as Record<string, any>;
}

export async function readJsonBody(req: any): Promise<Record<string, any>> {
  const provided = req?.body;
  if (provided !== undefined && provided !== null) {
    if (typeof provided === 'string') return parseJsonText(provided);
    if (Buffer.isBuffer(provided)) {
      if (provided.length > MAX_BODY_BYTES) throw new HttpError(413, 'PAYLOAD_TOO_LARGE', '请求体过大（上限 4 MiB）');
      return parseJsonText(provided.toString('utf8'));
    }
    if (typeof provided === 'object' && !Array.isArray(provided)) return provided as Record<string, any>;
    throw new HttpError(400, 'INVALID_JSON', '请求体必须是 JSON 对象');
  }
  if (!req || typeof req[Symbol.asyncIterator] !== 'function') return {};
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > MAX_BODY_BYTES) throw new HttpError(413, 'PAYLOAD_TOO_LARGE', '请求体过大（上限 4 MiB）');
    chunks.push(buffer);
  }
  return parseJsonText(Buffer.concat(chunks).toString('utf8'));
}

function sendJson(res: any, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body, 'utf8'),
  };
  if (typeof res.writeHead === 'function') res.writeHead(status, headers);
  else if (typeof res.setHeader === 'function') {
    for (const [key, value] of Object.entries(headers)) res.setHeader(key, value);
    res.statusCode = status;
  }
  res.end(body);
}

function sendError(res: any, error: unknown, logger?: HostLoggerLike): void {
  const httpError = toHttpError(error);
  if (httpError.status >= 500) logger?.warn?.(`请求错误 ${httpError.code}: ${httpError.message}`);
  try {
    if (res.headersSent || res.writableEnded) {
      try {
        res.end();
      } catch {
        // ignore
      }
      return;
    }
    sendJson(res, httpError.status, {
      ok: false,
      error: {
        code: httpError.code,
        message: httpError.message,
        ...(httpError.details !== undefined ? { details: httpError.details } : {}),
      },
    });
  } catch {
    // response already dead
  }
}

// ---------------------------------------------------------------------------
// Request field helpers
// ---------------------------------------------------------------------------

function getParam(url: URL, name: string): string {
  return (url.searchParams.get(name) ?? '').trim();
}

function strField(body: Record<string, any>, key: string): string {
  const value = body?.[key];
  return typeof value === 'string' ? value.trim() : '';
}

function pickSessionId(body: Record<string, any>): string {
  return strField(body, 'sessionId') || strField(body, 'session_id');
}

function actorHuman(sessionId?: string): PatchActor {
  return { kind: 'human', ...(sessionId ? { session_id: sessionId } : {}), name: 'human' };
}

function requireString(body: Record<string, any>, key: string): string {
  const value = strField(body, key);
  if (!value) throw new HttpError(400, `MISSING_${key.toUpperCase()}`, `缺少 ${key} 参数`);
  return value;
}

function canvasError(code: string, message: string, details?: Record<string, unknown>): CanvasError {
  return { code, message, ...(details !== undefined ? { details } : {}) };
}

// ---------------------------------------------------------------------------
// Runtime resolution helpers
// ---------------------------------------------------------------------------

async function resolveRuntimeQuery(
  registry: WorkspaceRegistry,
  workspace: string,
  sessionId: string,
): Promise<WorkspaceRuntime> {
  if (workspace) return registry.resolveWorkspace(workspace, sessionId ? { sessionId } : {});
  if (sessionId) return (await registry.resolveSession(sessionId)).runtime;
  throw new HttpError(400, 'MISSING_WORKSPACE', '缺少 workspace 或 sessionId 参数');
}

async function resolveRuntimeForUrl(registry: WorkspaceRegistry, url: URL): Promise<WorkspaceRuntime> {
  const workspace = getParam(url, 'workspace');
  const sessionId = getParam(url, 'sessionId');
  return resolveRuntimeQuery(registry, workspace, sessionId);
}

async function resolveRuntimeForBody(
  registry: WorkspaceRegistry,
  body: Record<string, any>,
  url: URL,
): Promise<WorkspaceRuntime> {
  const workspace = strField(body, 'workspace');
  const sessionId = pickSessionId(body) || getParam(url, 'sessionId');
  if (workspace) return registry.resolveWorkspace(workspace, sessionId ? { sessionId } : {});
  if (sessionId) return (await registry.resolveSession(sessionId)).runtime;
  throw new HttpError(400, 'MISSING_WORKSPACE', '缺少 workspace 或 sessionId 参数');
}

// ---------------------------------------------------------------------------
// Asset resolution
// ---------------------------------------------------------------------------

export interface ResolvedAsset {
  filePath: string;
  ext: string;
  mime: string;
  size: number;
  mtimeMs: number;
}

/**
 * Resolve a workspace-relative asset path to a real file inside the workspace
 * root (or a configured `assetRoots` entry) with a whitelisted image extension.
 * Throws `HttpError` (403 for traversal/escape/extension, 404 for missing).
 */
export async function resolveAssetFile(
  runtime: WorkspaceRuntime,
  rawPath: string,
  options: { mediaMimes?: Record<string, string> } = {},
): Promise<ResolvedAsset> {
  const mimeTable = options.mediaMimes ?? ASSET_MIME;
  const raw = typeof rawPath === 'string' ? rawPath.trim() : '';
  if (!raw || raw.includes('\0')) throw new HttpError(400, 'INVALID_PATH', '资源路径无效');
  if (path.isAbsolute(raw)) throw new HttpError(403, 'ASSET_FORBIDDEN', '不允许访问工作区外的资源');
  if (raw.split(/[\\/]+/).includes('..')) {
    throw new HttpError(403, 'ASSET_FORBIDDEN', '资源路径不允许包含上级目录（..）');
  }
  const roots = await runtime.allowedAssetRoots();
  let escaped = false;
  for (const root of roots) {
    const candidate = path.resolve(root, raw);
    if (!roots.some((allowedRoot) => isPathInside(allowedRoot, candidate))) {
      // Lexically outside the allowed roots: reject even when the target does
      // not exist, so traversal attempts always receive 403 rather than 404.
      escaped = true;
      continue;
    }
    let realFile: string;
    try {
      realFile = await fsp.realpath(candidate);
    } catch {
      continue;
    }
    if (!roots.some((allowedRoot) => isPathInside(allowedRoot, realFile))) {
      escaped = true;
      continue;
    }
    let stat;
    try {
      stat = await fsp.stat(realFile);
    } catch {
      continue;
    }
    if (!stat.isFile()) throw new HttpError(403, 'ASSET_FORBIDDEN', '该路径不是文件');
    const ext = path.extname(realFile).slice(1).toLowerCase();
    const mime = mimeTable[ext];
    if (!mime) throw new HttpError(403, 'ASSET_FORBIDDEN', '不支持的文件类型（仅允许图片）');
    return { filePath: realFile, ext, mime, size: stat.size, mtimeMs: stat.mtimeMs };
  }
  if (escaped) throw new HttpError(403, 'ASSET_FORBIDDEN', '拒绝访问工作区外的资源');
  throw new HttpError(404, 'ASSET_NOT_FOUND', '资源不存在');
}

async function buildReferenceImagePart(
  runtime: WorkspaceRuntime,
  boardId: string,
  references: ReferenceSpec[],
  logger: HostLoggerLike,
): Promise<SessionPromptImagePart | null> {
  const imageRef = references.find(
    (ref) =>
      ref !== null &&
      typeof ref === 'object' &&
      ref.kind === 'node_image' &&
      typeof (ref as any).node_id === 'string' &&
      typeof (ref as any).output_id === 'string',
  ) as { node_id: string; output_id: string } | undefined;
  if (!imageRef) return null;
  try {
    const detail = await runtime.store.getNodeDetail(boardId, imageRef.node_id);
    const output =
      (detail.node.outputs ?? []).find((item) => item.id === imageRef.output_id) ??
      (detail.parsed?.outputs ?? []).find((item) => item.id === imageRef.output_id);
    if (!output || typeof output.path !== 'string' || !output.path.trim()) {
      logger.warn(`附带引用图片失败：节点 ${imageRef.node_id} 找不到产出 ${imageRef.output_id}`);
      return null;
    }
    const nodeDir = detail.file_path ? path.posix.dirname(detail.file_path) : '';
    let resolved: ResolvedAsset | null = null;
    const candidates = [output.path];
    if (nodeDir && nodeDir !== '.') candidates.push(path.posix.join(nodeDir, output.path));
    for (const candidate of candidates) {
      try {
        resolved = await resolveAssetFile(runtime, candidate, { mediaMimes: PROMPT_IMAGE_MIME });
        break;
      } catch {
        // try next candidate
      }
    }
    if (!resolved) {
      logger.warn(`附带引用图片失败：无法读取图片 ${output.path}（仅支持 png/jpg/webp/gif）`);
      return null;
    }
    const data = await fsp.readFile(resolved.filePath);
    return {
      type: 'image',
      mediaType: resolved.mime,
      data: data.toString('base64'),
      name: path.basename(resolved.filePath),
    };
  } catch (error) {
    logger.warn(`附带引用图片失败（已降级为纯文本）：${errorMessage(error)}`);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Route handlers
// ---------------------------------------------------------------------------

export interface RpcDeps {
  adapter: HostAdapter;
  registry: WorkspaceRegistry;
  logger: HostLoggerLike;
}

export interface RpcOptions {
  heartbeatMs?: number;
}

async function handleContext(deps: RpcDeps, url: URL, res: any): Promise<void> {
  const sessionId = getParam(url, 'sessionId');
  const workspace = getParam(url, 'workspace');
  if (!sessionId) {
    if (!workspace) throw new HttpError(400, 'MISSING_SESSION', '缺少 sessionId 参数');
    const runtime = await deps.registry.resolveWorkspace(workspace);
    runtime.syncWatchers();
    const listing = await runtime.store.listBoards();
    const sessions = await deps.registry.listSessionsSafe(runtime.root);
    sendJson(res, 200, {
      ok: true,
      sessionId: '',
      workspaceKey: runtime.root,
      workspaceRoot: runtime.root,
      session_title: '',
      default_board: listing.default_board,
      boards: listing.boards,
      issues: listing.issues,
      session: null,
      sessions,
    });
    return;
  }
  const resolved = await deps.registry.resolveSession(sessionId);
  const runtime = resolved.runtime;
  runtime.syncWatchers();
  const listing = await runtime.store.listBoards();
  const sessions = await deps.registry.listSessionsSafe(runtime.root, sessionId);
  const session = sessions.find((item) => item.sessionId === sessionId) ?? resolved.session;
  const sessionTitle = resolved.title || session.title || '';
  sendJson(res, 200, {
    ok: true,
    sessionId,
    workspaceKey: runtime.root,
    workspaceRoot: runtime.root,
    session_title: sessionTitle,
    default_board: listing.default_board,
    boards: listing.boards,
    issues: listing.issues,
    session,
    sessions,
  });
}

async function handleBoardGet(deps: RpcDeps, url: URL, res: any): Promise<void> {
  const sessionId = getParam(url, 'sessionId');
  const workspace = getParam(url, 'workspace');
  const runtime = await resolveRuntimeQuery(deps.registry, workspace, sessionId);
  const boardParam = getParam(url, 'board');
  const snapshot = await runtime.store.getSnapshot(
    boardParam || undefined,
    actorHuman(sessionId || undefined),
  );
  const sessions = await deps.registry.listSessionsSafe(runtime.root, sessionId || undefined);
  sendJson(res, 200, { ok: true, snapshot, sessions });
}

/** Activity limit: default 30; numeric values are clamped to 1..100, junk falls back. */
function activityLimit(url: URL): number {
  const raw = getParam(url, 'limit');
  if (!raw) return 30;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return 30;
  return Math.max(1, Math.min(100, Math.floor(parsed)));
}

async function handleActivityGet(deps: RpcDeps, url: URL, res: any): Promise<void> {
  const sessionId = getParam(url, 'sessionId');
  const workspace = getParam(url, 'workspace');
  const runtime = await resolveRuntimeQuery(deps.registry, workspace, sessionId);
  const boardParam = getParam(url, 'board') || getParam(url, 'board_id');
  const boardId = await runtime.store.resolveBoardId(boardParam || undefined);
  if (!boardId) {
    throw new HttpError(
      404,
      'BOARD_NOT_FOUND',
      boardParam ? `画板不存在：${boardParam}` : '工作区还没有画板，请先创建画板',
    );
  }
  const activity = await runtime.store.getBoardActivity(boardId, {
    limit: activityLimit(url),
    include_notes: true,
  });
  // Best-effort session title enrichment for session actors: a missing/empty
  // session list simply leaves the core actor unchanged.
  let sessions: SessionInfo[] = [];
  try {
    sessions = await deps.registry.listSessionsSafe(runtime.root, sessionId || undefined);
  } catch {
    sessions = [];
  }
  const titles = new Map<string, string>();
  for (const session of sessions) {
    const title = (session.displayTitle || session.title || '').trim();
    if (session.sessionId && title) titles.set(session.sessionId, title);
  }
  const entries = activity.entries.map((entry) => {
    if (entry.actor.kind !== 'session' || !entry.actor.session_id) return entry;
    const title = titles.get(entry.actor.session_id);
    if (!title) return entry;
    return { ...entry, actor: { ...entry.actor, session_title: title } };
  });
  sendJson(res, 200, {
    ok: true,
    board_id: activity.board_id,
    rev: activity.rev,
    entries,
  });
}

async function handleNodeGet(deps: RpcDeps, url: URL, res: any): Promise<void> {
  const sessionId = getParam(url, 'sessionId');
  const workspace = getParam(url, 'workspace');
  const runtime = await resolveRuntimeQuery(deps.registry, workspace, sessionId);
  const boardParam = getParam(url, 'board');
  const nodeId = getParam(url, 'node');
  if (!nodeId) throw new HttpError(400, 'MISSING_NODE', '缺少 node 参数');
  const boardId = await runtime.store.resolveBoardId(boardParam || undefined);
  if (!boardId) {
    throw new HttpError(
      404,
      'BOARD_NOT_FOUND',
      boardParam ? `画板不存在：${boardParam}` : '工作区还没有画板，请先创建画板',
    );
  }
  const detail = await runtime.store.getNodeDetail(boardId, nodeId);
  sendJson(res, 200, { ok: true, detail });
}

async function handleFilesGet(deps: RpcDeps, url: URL, res: any): Promise<void> {
  const sessionId = getParam(url, 'sessionId');
  const workspace = getParam(url, 'workspace');
  const runtime = await resolveRuntimeQuery(deps.registry, workspace, sessionId);
  const listing = await runtime.store.scanMarkdownFiles();
  sendJson(res, 200, { ok: true, files: listing.files ?? [] });
}

async function handleSessionsGet(deps: RpcDeps, url: URL, res: any): Promise<void> {
  const sessionId = getParam(url, 'sessionId');
  const workspace = getParam(url, 'workspace');
  const runtime = await resolveRuntimeQuery(deps.registry, workspace, sessionId);
  const sessions = await deps.registry.listSessions(runtime.root, sessionId || undefined);
  sendJson(res, 200, { ok: true, sessions });
}

async function handleAssetGet(deps: RpcDeps, url: URL, res: any, method: string): Promise<void> {
  const workspace = getParam(url, 'workspace');
  const sessionId = getParam(url, 'sessionId');
  if (!workspace) throw new HttpError(400, 'MISSING_WORKSPACE', '缺少 workspace 参数');
  const runtime = await deps.registry.resolveWorkspace(workspace, sessionId ? { sessionId } : {});
  const rawPath = url.searchParams.get('path') ?? '';
  if (!rawPath.trim()) throw new HttpError(400, 'MISSING_PATH', '缺少 path 参数');
  const info = await resolveAssetFile(runtime, rawPath);
  const data = await fsp.readFile(info.filePath);
  const headers: Record<string, string | number> = {
    'content-type': info.mime,
    'content-length': data.length,
    'cache-control': 'private, max-age=3600',
    'x-content-type-options': 'nosniff',
    'last-modified': new Date(info.mtimeMs).toUTCString(),
  };
  if (info.ext === 'svg') headers['content-security-policy'] = 'sandbox';
  if (method === 'HEAD') {
    res.writeHead(200, headers);
    res.end();
    return;
  }
  res.writeHead(200, headers);
  res.end(data);
}

/**
 * Validate a workspace-relative SVG path, throwing the mapped `HttpError`.
 */
function svgPathOrThrow(rawPath: unknown): string {
  const result = validateSvgPath(rawPath);
  if (!result.ok) throw new HttpError(result.status, result.code, result.message);
  return result.path;
}

/**
 * Validate SVG text for POST /asset/svg, throwing 400 `SVG_INVALID` with a
 * clear message when the content is rejected.
 */
function svgContentOrThrow(content: unknown): string {
  if (typeof content !== 'string') throw new HttpError(400, 'SVG_INVALID', 'SVG 内容必须是字符串');
  const validation = validateSvgContent(content);
  if (!validation.ok) throw new HttpError(400, 'SVG_INVALID', validation.message);
  return content;
}

/** Normalize a node output path to a workspace-relative POSIX path. */
function normalizeOutputRelPath(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  let clean = raw.trim().replace(/\\/g, '/');
  if (clean.startsWith('./')) clean = clean.slice(2);
  if (clean.startsWith('/')) clean = clean.slice(1);
  const normalized = path.posix.normalize(clean);
  return normalized === '.' ? '' : normalized;
}

async function handleSvgAssetGet(deps: RpcDeps, url: URL, res: any): Promise<void> {
  const workspace = getParam(url, 'workspace');
  const sessionId = getParam(url, 'sessionId');
  const runtime = await resolveRuntimeQuery(deps.registry, workspace, sessionId);
  const relPath = svgPathOrThrow(url.searchParams.get('path') ?? '');
  const target = await resolveSvgTarget(runtime.root, relPath, 'read');
  if (!target.ok) throw new HttpError(target.status, target.code, target.message);
  let bytes: Buffer;
  try {
    bytes = await fsp.readFile(target.filePath);
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new HttpError(404, 'ASSET_NOT_FOUND', '资源不存在');
    }
    throw error;
  }
  let mtime = target.mtimeMs ?? 0;
  try {
    mtime = (await fsp.stat(target.filePath)).mtimeMs;
  } catch {
    // Keep the stat captured while resolving.
  }
  sendJson(res, 200, {
    ok: true,
    workspace: runtime.root,
    path: target.relPath,
    content: bytes.toString('utf8'),
    size: bytes.length,
    mtime,
    hash: sha256Hex(bytes),
  });
}

async function handleSvgAssetPost(
  deps: RpcDeps,
  body: Record<string, any>,
  url: URL,
  res: any,
): Promise<void> {
  const sessionId = pickSessionId(body) || getParam(url, 'sessionId');
  const runtime = await resolveRuntimeForBody(deps.registry, body, url);
  const relPath = svgPathOrThrow(body.path);
  const content = svgContentOrThrow(body.content);

  const hasExpected = body.expected_hash !== undefined && body.expected_hash !== null;
  let expectedHash = '';
  if (hasExpected) {
    if (typeof body.expected_hash !== 'string') {
      throw new HttpError(400, 'INVALID_REQUEST', 'expected_hash 必须是字符串');
    }
    expectedHash = body.expected_hash.trim().toLowerCase();
  }

  // With `expected_hash` the target must already exist; touching it is resolved
  // in read mode so a missing file reports a clean 409 SVG_CONFLICT.
  let target: Extract<Awaited<ReturnType<typeof resolveSvgTarget>>, { ok: true }>;
  if (hasExpected) {
    const readTarget = await resolveSvgTarget(runtime.root, relPath, 'read');
    if (!readTarget.ok) {
      if (readTarget.code === 'ASSET_NOT_FOUND') {
        throw new HttpError(409, 'SVG_CONFLICT', 'SVG 文件不存在，无法按预期版本保存', {
          current_hash: null,
          size: null,
          mtime: null,
        });
      }
      throw new HttpError(readTarget.status, readTarget.code, readTarget.message);
    }
    target = readTarget;
  } else {
    const writeTarget = await resolveSvgTarget(runtime.root, relPath, 'write');
    if (!writeTarget.ok) {
      throw new HttpError(writeTarget.status, writeTarget.code, writeTarget.message);
    }
    target = writeTarget;
  }

  let currentBytes: Buffer | null = null;
  let currentMtimeMs: number | null = target.mtimeMs;
  if (target.exists) {
    try {
      currentBytes = await fsp.readFile(target.filePath);
      try {
        currentMtimeMs = (await fsp.stat(target.filePath)).mtimeMs;
      } catch {
        // Keep the stat captured while resolving.
      }
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        currentBytes = null;
        currentMtimeMs = null;
      } else {
        throw error;
      }
    }
  }
  const currentHash = currentBytes ? sha256Hex(currentBytes) : null;

  if (hasExpected && (!currentBytes || currentHash !== expectedHash)) {
    throw new HttpError(
      409,
      'SVG_CONFLICT',
      `SVG 文件已被修改，无法按预期版本保存（当前哈希：${currentHash ?? '文件不存在'}），请重新加载后再保存`,
      {
        current_hash: currentHash,
        size: currentBytes ? currentBytes.length : null,
        mtime: currentBytes ? currentMtimeMs : null,
      },
    );
  }

  let backupRel: string | undefined;
  if (currentBytes) {
    try {
      const backup = await createSvgBackup(runtime.root, relPath, currentBytes);
      backupRel = backup.relPath;
    } catch (error) {
      throw new HttpError(500, 'SVG_BACKUP_FAILED', `备份原 SVG 失败：${errorMessage(error)}`);
    }
  }

  try {
    await writeSvgAtomic(target.filePath, content);
  } catch (error) {
    throw new HttpError(500, 'SVG_WRITE_FAILED', `写入 SVG 失败：${errorMessage(error)}`);
  }

  let mtime = Date.now();
  try {
    mtime = (await fsp.stat(target.filePath)).mtimeMs;
  } catch {
    // Fall back to the wall clock if the stat raced.
  }
  const newBytes = Buffer.from(content, 'utf8');
  const newHash = sha256Hex(newBytes);
  const boardId = strField(body, 'board_id') || undefined;
  const nodeId = strField(body, 'node_id') || undefined;

  if (boardId) {
    try {
      const resolvedBoard = (await runtime.store.resolveBoardId(boardId)) ?? boardId;
      const snapshot = await runtime.store.getSnapshot(
        resolvedBoard,
        actorHuman(sessionId || undefined),
      );
      let node = nodeId ? snapshot.nodes.find((item) => item.id === nodeId) : undefined;
      if (!node) {
        node = snapshot.nodes.find((item) =>
          (item.outputs ?? []).some((output) => normalizeOutputRelPath(output.path) === relPath),
        );
      }
      if (node?.source) {
        await runtime.store.refreshFromDisk({ paths: [node.source] });
      }
    } catch (error) {
      deps.logger.warn(`SVG 更新后刷新节点产出失败：${errorMessage(error)}`);
    }
  }

  runtime.broadcast({
    type: 'invalidate',
    workspaceKey: runtime.root,
    ...(boardId ? { board_id: boardId } : {}),
    reason: 'svg-asset-updated',
    ts: Date.now(),
  });

  sendJson(res, 200, {
    ok: true,
    workspace: runtime.root,
    path: relPath,
    hash: newHash,
    size: newBytes.length,
    mtime,
    ...(backupRel ? { backup: backupRel } : {}),
  });
}

async function handleEventsGet(
  deps: RpcDeps,
  req: any,
  res: any,
  url: URL,
  options: RpcOptions,
): Promise<void> {
  const sessionId = getParam(url, 'sessionId');
  const workspace = getParam(url, 'workspace');
  const runtime = await resolveRuntimeQuery(deps.registry, workspace, sessionId);
  runtime.syncWatchers();
  const board = getParam(url, 'board') || undefined;
  const heartbeatMs =
    typeof options.heartbeatMs === 'number' && Number.isFinite(options.heartbeatMs) && options.heartbeatMs > 0
      ? options.heartbeatMs
      : EVENT_HEARTBEAT_MS;

  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  const hello: CanvasEvent = {
    type: 'hello',
    workspaceKey: runtime.root,
    ...(board ? { board_id: board } : {}),
    reason: 'connected',
    ts: Date.now(),
  };

  let closed = false;
  let unsubscribe: () => void = () => {};
  let timer: NodeJS.Timeout | null = null;

  const cleanup = (): void => {
    if (closed) return;
    closed = true;
    try {
      unsubscribe();
    } catch {
      // ignore
    }
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    try {
      if (typeof req?.off === 'function') {
        req.off('close', cleanup);
        req.off('aborted', cleanup);
      }
      if (typeof res?.off === 'function') res.off('close', cleanup);
    } catch {
      // ignore
    }
    try {
      if (!res.writableEnded) res.end();
    } catch {
      // ignore
    }
  };

  const write = (chunk: string): boolean => {
    if (closed) return false;
    try {
      res.write(chunk);
      return true;
    } catch {
      cleanup();
      return false;
    }
  };

  res.write(`retry: 3000\n\nevent: hello\ndata: ${JSON.stringify(hello)}\n\n`);

  unsubscribe = runtime.subscribe((event: CanvasEvent) => {
    if (closed) return;
    if (board && event.board_id && event.board_id !== board) return;
    const payload: CanvasEvent = {
      ...event,
      workspaceKey: event.workspaceKey || runtime.root,
      ts: typeof event.ts === 'number' ? event.ts : Date.now(),
    };
    write(`event: change\ndata: ${JSON.stringify(payload)}\n\n`);
  });

  timer = setInterval(() => {
    if (closed) return;
    write(': ping\n\n');
  }, heartbeatMs);
  if (typeof timer.unref === 'function') timer.unref();

  if (typeof req?.on === 'function') {
    req.on('close', cleanup);
    req.on('aborted', cleanup);
  }
  if (typeof res?.on === 'function') {
    res.on('close', cleanup);
    res.on('error', cleanup);
  }
  if (res?.writableEnded || res?.destroyed) cleanup();
}

async function handlePatchPost(deps: RpcDeps, body: Record<string, any>, url: URL, res: any): Promise<void> {
  const sessionId = pickSessionId(body) || getParam(url, 'sessionId');
  const runtime = await resolveRuntimeForBody(deps.registry, body, url);
  const boardIdInput = strField(body, 'board_id') || strField(body, 'board');
  if (!boardIdInput) throw new HttpError(400, 'MISSING_BOARD_ID', '缺少 board_id 参数');
  const ops = body.ops;
  if (!Array.isArray(ops)) throw new HttpError(400, 'INVALID_OPS', 'ops 必须是数组');
  for (const op of ops) {
    if (op === null || typeof op !== 'object' || Array.isArray(op) || typeof op.op !== 'string') {
      throw new HttpError(400, 'INVALID_OPS', '每个操作必须是带 op 字段的对象');
    }
  }
  let baseRev: number | undefined;
  if (body.base_rev !== undefined && body.base_rev !== null) {
    if (typeof body.base_rev !== 'number' || !Number.isFinite(body.base_rev)) {
      throw new HttpError(400, 'INVALID_BASE_REV', 'base_rev 必须是数字');
    }
    baseRev = body.base_rev;
  }
  const ticketId = strField(body, 'ticket_id') || undefined;
  const resolvedBoard = await runtime.store.resolveBoardId(boardIdInput);
  const boardId = resolvedBoard ?? boardIdInput;
  if (ticketId) await runtime.forceRefresh();
  const result: PatchResult = await runtime.store.patch(boardId, ops as CanvasOp[], {
    actor: actorHuman(sessionId || undefined),
    ...(baseRev !== undefined ? { base_rev: baseRev } : {}),
    ...(ticketId ? { ticket_id: ticketId } : {}),
  });
  runtime.syncWatchers();
  sendJson(res, 200, {
    ok: result.ok !== false,
    result,
    ...(result.error ? { error: result.error } : {}),
  });
}

/**
 * Read-only board export (`GET /board/export?format=jsoncanvas`): serializes the
 * board as a JSON Canvas 1.0 document for Obsidian & friends. Only `read` is
 * required, so any session (and the browser panel) may download it.
 */
async function handleBoardExportGet(deps: RpcDeps, url: URL, res: any): Promise<void> {
  const sessionId = getParam(url, 'sessionId');
  const runtime = await resolveRuntimeForUrl(deps.registry, url);
  const format = (getParam(url, 'format') || 'jsoncanvas').toLowerCase();
  if (format !== 'jsoncanvas' && format !== 'canvas') {
    throw new HttpError(400, 'INVALID_FORMAT', 'format 必须是 jsoncanvas');
  }
  const boardIdInput = getParam(url, 'board') || getParam(url, 'board_id');
  const resolved = await runtime.store.resolveBoardId(boardIdInput);
  const boardId = resolved ?? boardIdInput;
  const snapshot = await runtime.store.getSnapshot(boardId, actorHuman(sessionId || undefined));
  const body = toJsonCanvas({
    graph: snapshot.graph as BoardGraph,
    layout: snapshot.layout,
    nodes: snapshot.nodes ?? [],
  });
  const filename = jsonCanvasFilename(snapshot.board?.title, snapshot.board?.id ?? boardId ?? 'board');
  res.writeHead(200, {
    'content-type': 'application/json; charset=utf-8',
    'content-disposition': `attachment; filename="${filename}"`,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(body);
}

async function handleBoardPost(deps: RpcDeps, body: Record<string, any>, url: URL, res: any): Promise<void> {
  const sessionId = pickSessionId(body) || getParam(url, 'sessionId');
  const runtime = await resolveRuntimeForBody(deps.registry, body, url);
  const actor = actorHuman(sessionId || undefined);
  const action = strField(body, 'action');

  if (action === 'create') {
    const input: BoardCreateRequest = {};
    if (typeof body.title === 'string') input.title = body.title;
    if (typeof body.id === 'string') input.id = body.id;
    if (typeof body.path === 'string') input.path = body.path;
    if (Array.isArray(body.files)) {
      input.files = body.files.filter((item: unknown): item is string => typeof item === 'string');
    }
    if (body.template === 'blank' || body.template === 'pipeline') input.template = body.template;
    const result = await runtime.store.createBoard(input, actor);
    if (!result.ok || !result.board) {
      sendJson(res, 200, {
        ok: false,
        error: result.error ?? canvasError('BOARD_CREATE_FAILED', '创建画板失败'),
      });
      return;
    }
    runtime.syncWatchers();
    let snapshot: BoardSnapshot | null = null;
    try {
      snapshot = await runtime.store.getSnapshot(result.board.id, actor);
    } catch (error) {
      deps.logger.warn(`读取新画板快照失败：${errorMessage(error)}`);
    }
    sendJson(res, 200, { ok: true, board: result.board, snapshot });
    return;
  }

  if (action === 'update_meta') {
    const boardId = requireString(body, 'board_id');
    const patch: { title?: string; pinned?: boolean; archived?: boolean } = {};
    if (typeof body.title === 'string') patch.title = body.title;
    if (typeof body.pinned === 'boolean') patch.pinned = body.pinned;
    if (typeof body.archived === 'boolean') patch.archived = body.archived;
    const result = await runtime.store.updateBoardMeta(boardId, patch, actor);
    runtime.syncWatchers();
    sendJson(res, 200, {
      ok: result.ok !== false,
      result,
      ...(result.error ? { error: result.error } : {}),
    });
    return;
  }

  if (action === 'delete') {
    const boardId = requireString(body, 'board_id');
    const result = await runtime.store.deleteBoard(boardId, actor);
    runtime.syncWatchers();
    sendJson(res, 200, {
      ok: result.ok !== false,
      result,
      ...(result.error ? { error: result.error } : {}),
    });
    return;
  }

  throw new HttpError(400, 'INVALID_ACTION', 'action 必须是 create / update_meta / delete');
}

async function handleUndoPost(deps: RpcDeps, body: Record<string, any>, url: URL, res: any): Promise<void> {
  const sessionId = pickSessionId(body) || getParam(url, 'sessionId');
  const runtime = await resolveRuntimeForBody(deps.registry, body, url);
  const boardId = requireString(body, 'board_id');
  const direction = strField(body, 'direction') || 'undo';
  if (direction !== 'undo' && direction !== 'redo') {
    throw new HttpError(400, 'INVALID_DIRECTION', 'direction 必须是 undo 或 redo');
  }
  const resolved = (await runtime.store.resolveBoardId(boardId)) ?? boardId;
  const result = await runtime.store.undoRedo(resolved, direction, actorHuman(sessionId || undefined));
  sendJson(res, 200, {
    ok: result.ok !== false,
    result,
    ...(result.error ? { error: result.error } : {}),
  });
}

async function handleProposalDecidePost(
  deps: RpcDeps,
  body: Record<string, any>,
  url: URL,
  res: any,
): Promise<void> {
  const sessionId = pickSessionId(body) || getParam(url, 'sessionId');
  const runtime = await resolveRuntimeForBody(deps.registry, body, url);
  const boardId = requireString(body, 'board_id');
  const proposalId = requireString(body, 'proposal_id');
  const decision = strField(body, 'decision');
  if (decision !== 'once' && decision !== 'grant' && decision !== 'reject') {
    throw new HttpError(400, 'INVALID_DECISION', 'decision 必须是 once / grant / reject');
  }
  const resolved = (await runtime.store.resolveBoardId(boardId)) ?? boardId;
  const reason = typeof body.reason === 'string' ? body.reason : undefined;
  const result = await runtime.store.decideProposal(
    resolved,
    proposalId,
    decision,
    actorHuman(sessionId || undefined),
    reason === undefined ? {} : { reason },
  );
  sendJson(res, 200, {
    ok: result.ok !== false,
    result,
    ...(result.error ? { error: result.error } : {}),
  });
}

async function handlePreviewDecidePost(
  deps: RpcDeps,
  body: Record<string, any>,
  url: URL,
  res: any,
): Promise<void> {
  const sessionId = pickSessionId(body) || getParam(url, 'sessionId');
  const runtime = await resolveRuntimeForBody(deps.registry, body, url);
  const boardId = requireString(body, 'board_id');
  const previewId = requireString(body, 'preview_id');
  const decision = strField(body, 'decision');
  if (decision !== 'accept' && decision !== 'reject') {
    throw new HttpError(400, 'INVALID_DECISION', 'decision 必须是 accept 或 reject');
  }
  const resolved = (await runtime.store.resolveBoardId(boardId)) ?? boardId;
  const result = await runtime.store.decidePreview(
    resolved,
    previewId,
    decision,
    actorHuman(sessionId || undefined),
  );
  sendJson(res, 200, {
    ok: result.ok !== false,
    result,
    ...(result.error ? { error: result.error } : {}),
  });
}

async function handleNotePost(deps: RpcDeps, body: Record<string, any>, url: URL, res: any): Promise<void> {
  const sessionId = pickSessionId(body) || getParam(url, 'sessionId');
  const runtime = await resolveRuntimeForBody(deps.registry, body, url);
  const boardId = requireString(body, 'board_id');
  const nodeId = requireString(body, 'node_id');
  const text = typeof body.text === 'string' ? body.text : '';
  if (!text.trim()) throw new HttpError(400, 'MISSING_TEXT', '批注内容不能为空');
  const kind = strField(body, 'kind');
  if (kind && !['comment', 'qc', 'instruction', 'review'].includes(kind)) {
    throw new HttpError(400, 'INVALID_KIND', 'kind 必须是 comment / qc / instruction / review');
  }
  const verdict = strField(body, 'verdict');
  if (verdict && !['pass', 'fail', 'info'].includes(verdict)) {
    throw new HttpError(400, 'INVALID_VERDICT', 'verdict 必须是 pass / fail / info');
  }
  const resolved = (await runtime.store.resolveBoardId(boardId)) ?? boardId;
  const input: NoteAppendRequest = {
    board_id: resolved,
    node_id: nodeId,
    text,
    ...(kind ? { kind: kind as NoteAppendRequest['kind'] } : {}),
    ...(verdict ? { verdict: verdict as NoteAppendRequest['verdict'] } : {}),
    ...(body.data !== undefined ? { data: body.data } : {}),
  };
  const result = await runtime.store.appendNote(resolved, input, actorHuman(sessionId || undefined));
  sendJson(res, 200, {
    ok: result.ok !== false,
    ...(result.note ? { note: result.note } : {}),
    ...(result.error ? { error: result.error } : {}),
  });
}

async function handleRevokePost(deps: RpcDeps, body: Record<string, any>, url: URL, res: any): Promise<void> {
  const runtime = await resolveRuntimeForBody(deps.registry, body, url);
  const ticketId = requireString(body, 'ticket_id');
  const result = await runtime.store.revokeTicket(ticketId);
  sendJson(res, 200, {
    ok: result.ok !== false,
    ...(result.error ? { error: result.error } : {}),
  });
}

async function handleAlertPost(deps: RpcDeps, body: Record<string, any>, url: URL, res: any): Promise<void> {
  const sessionId = pickSessionId(body) || getParam(url, 'sessionId');
  const runtime = await resolveRuntimeForBody(deps.registry, body, url);
  const boardId = requireString(body, 'board_id');
  const alertId = requireString(body, 'alert_id');
  const action = strField(body, 'action');
  if (action !== 'rollback' && action !== 'dismiss') {
    throw new HttpError(400, 'INVALID_ACTION', 'action 必须是 rollback 或 dismiss');
  }
  const resolved = (await runtime.store.resolveBoardId(boardId)) ?? boardId;
  const result = await runtime.store.resolveAlert(
    resolved,
    alertId,
    action,
    actorHuman(sessionId || undefined),
  );
  sendJson(res, 200, {
    ok: result.ok !== false,
    result,
    ...(result.error ? { error: result.error } : {}),
  });
}

function cloneAclConfig(acl: AclConfig | null | undefined): AclConfig {
  const sessions: AclConfig['sessions'] = {};
  for (const [sessionKey, binding] of Object.entries(acl?.sessions ?? {})) {
    if (!binding || typeof binding !== 'object') continue;
    sessions[sessionKey] = {
      roles: Array.isArray(binding.roles) ? [...binding.roles] : [],
      ...(Array.isArray(binding.grants)
        ? {
            grants: binding.grants.map((grant) => ({
              capabilities: [...grant.capabilities],
              scope: grant.scope,
            })),
          }
        : {}),
    };
  }
  return {
    schema_version: typeof acl?.schema_version === 'number' ? acl.schema_version : 1,
    mode: acl?.mode ?? 'role_based',
    sessions,
    ...(typeof acl?.allow_claim_unassigned === 'boolean'
      ? { allow_claim_unassigned: acl.allow_claim_unassigned }
      : {}),
    auto_grants: (acl?.auto_grants ?? []).map((grant) => ({
      ...grant,
      capabilities: [...grant.capabilities],
    })),
  };
}

async function handleAclGet(deps: RpcDeps, url: URL, res: any): Promise<void> {
  const sessionId = getParam(url, 'sessionId');
  const workspace = getParam(url, 'workspace');
  const runtime = await resolveRuntimeQuery(deps.registry, workspace, sessionId);
  const boardParam = getParam(url, 'board') || getParam(url, 'board_id');
  const boardId = await runtime.store.resolveBoardId(boardParam || undefined);
  if (!boardId) {
    throw new HttpError(
      404,
      'BOARD_NOT_FOUND',
      boardParam ? `画板不存在：${boardParam}` : '工作区还没有画板，请先创建画板',
    );
  }
  const aclState = await runtime.store.getAclState(boardId);
  let sessions: SessionInfo[] = [];
  try {
    sessions = await deps.registry.listSessionsSafe(runtime.root, sessionId || undefined);
  } catch {
    sessions = [];
  }
  const boundRoles =
    sessionId && Array.isArray(aclState.acl?.sessions?.[sessionId]?.roles)
      ? [...(aclState.acl.sessions[sessionId]!.roles as string[])]
      : [];
  let myRoles: string[] = boundRoles;
  let myCapabilities: Capability[] = [];
  if (sessionId) {
    try {
      const snapshot = await runtime.store.getSnapshot(boardId, {
        kind: 'session',
        session_id: sessionId,
      });
      if (Array.isArray(snapshot.my_roles)) myRoles = snapshot.my_roles;
      if (Array.isArray(snapshot.my_capabilities)) myCapabilities = snapshot.my_capabilities;
    } catch {
      myCapabilities = [];
    }
  }
  sendJson(res, 200, {
    ok: true,
    board_id: boardId,
    acl: aclState.acl,
    roles: aclState.roles,
    sessions,
    my_roles: myRoles,
    my_capabilities: myCapabilities,
    auto_grants: aclState.acl?.auto_grants ?? [],
  });
}

async function handleAclPost(deps: RpcDeps, body: Record<string, any>, url: URL, res: any): Promise<void> {
  const sessionId = pickSessionId(body) || getParam(url, 'sessionId');
  const runtime = await resolveRuntimeForBody(deps.registry, body, url);
  const boardId = requireString(body, 'board_id');
  const action = typeof body.action === 'string' ? body.action.trim() : '';

  if (action) {
    const resolved = (await runtime.store.resolveBoardId(boardId)) ?? boardId;
    const aclState = await runtime.store.getAclState(resolved);
    const nextAcl = cloneAclConfig(aclState.acl);
    const availableRoles = Object.keys(aclState.roles?.roles ?? {});

    if (action === 'set_mode') {
      const mode = strField(body, 'mode');
      if (!(ACL_MODES as readonly string[]).includes(mode)) {
        throw new HttpError(
          400,
          'INVALID_MODE',
          `未知 ACL 模式：${mode || '(空)'}（应为 ${ACL_MODES.join(' / ')}）`,
          { available_modes: [...ACL_MODES] },
        );
      }
      nextAcl.mode = mode as AclConfig['mode'];
    } else if (action === 'grant_session') {
      const targetSessionId = strField(body, 'session_id') || strField(body, 'target_session_id');
      if (!targetSessionId) throw new HttpError(400, 'MISSING_SESSION_ID', '缺少 session_id 参数');
      const rolesInput = body.roles;
      if (rolesInput !== undefined && rolesInput !== null && !Array.isArray(rolesInput)) {
        throw new HttpError(400, 'INVALID_ROLES', 'roles 必须是字符串数组');
      }
      const requestedRoles: string[] = [];
      for (const rawRole of Array.isArray(rolesInput) ? rolesInput : []) {
        if (typeof rawRole !== 'string' || !rawRole.trim()) {
          throw new HttpError(400, 'INVALID_ROLES', 'roles 必须是非空字符串数组');
        }
        const role = rawRole.trim();
        if (!availableRoles.includes(role)) {
          throw new HttpError(400, 'INVALID_ROLE', `未知角色：${role}`, {
            available_roles: availableRoles,
          });
        }
        if (!requestedRoles.includes(role)) requestedRoles.push(role);
      }
      let roles = requestedRoles;
      if (roles.length === 0) {
        if (availableRoles.includes('worker')) roles = ['worker'];
        else if (availableRoles.length > 0) roles = [availableRoles[0]!];
        else throw new HttpError(400, 'INVALID_ROLE', '角色配置为空，无法授权', { available_roles: [] });
      }
      const existing = nextAcl.sessions[targetSessionId];
      const mergedRoles = [...(existing?.roles ?? [])];
      for (const role of roles) {
        if (!mergedRoles.includes(role)) mergedRoles.push(role);
      }
      nextAcl.sessions[targetSessionId] = {
        ...(existing ?? {}),
        roles: mergedRoles,
        ...(existing?.grants
          ? {
              grants: existing.grants.map((grant) => ({
                capabilities: [...grant.capabilities],
                scope: grant.scope,
              })),
            }
          : {}),
      };
    } else if (action === 'revoke_session') {
      const targetSessionId = strField(body, 'session_id') || strField(body, 'target_session_id');
      if (!targetSessionId) throw new HttpError(400, 'MISSING_SESSION_ID', '缺少 session_id 参数');
      delete nextAcl.sessions[targetSessionId];
      nextAcl.auto_grants = nextAcl.auto_grants.filter((grant) => grant.session_id !== targetSessionId);
    } else if (action === 'clear_auto_grants') {
      nextAcl.auto_grants = [];
    } else if (action === 'set_claim_unassigned') {
      const allow = body.allow;
      if (typeof allow !== 'boolean') {
        throw new HttpError(400, 'INVALID_REQUEST', 'allow 必须是布尔值（true / false）');
      }
      nextAcl.allow_claim_unassigned = allow;
    } else {
      throw new HttpError(
        400,
        'INVALID_ACTION',
        `未知 ACL action：${action}（应为 set_mode / grant_session / revoke_session / clear_auto_grants / set_claim_unassigned）`,
      );
    }

    const result = await runtime.store.setAcl(
      resolved,
      nextAcl,
      actorHuman(sessionId || undefined),
    );
    runtime.invalidateFrozenCache();
    let updatedAcl: AclConfig | undefined;
    if (result.ok !== false) {
      try {
        updatedAcl = (await runtime.store.getAclState(resolved)).acl;
      } catch {
        updatedAcl = nextAcl;
      }
    }
    sendJson(res, 200, {
      ok: result.ok !== false,
      result,
      ...(updatedAcl ? { acl: updatedAcl } : {}),
      ...(result.error ? { error: result.error } : {}),
    });
    return;
  }

  const acl = body.acl;
  if (acl === null || typeof acl !== 'object' || Array.isArray(acl)) {
    throw new HttpError(400, 'INVALID_ACL', 'acl 必须是对象');
  }
  const resolved = (await runtime.store.resolveBoardId(boardId)) ?? boardId;
  const result = await runtime.store.setAcl(
    resolved,
    acl as AclConfig,
    actorHuman(sessionId || undefined),
  );
  runtime.invalidateFrozenCache();
  sendJson(res, 200, {
    ok: result.ok !== false,
    result,
    ...(result.error ? { error: result.error } : {}),
  });
}

async function handleAssignPost(deps: RpcDeps, body: Record<string, any>, url: URL, res: any): Promise<void> {
  const humanSessionId = pickSessionId(body) || getParam(url, 'sessionId');
  const runtime = await resolveRuntimeForBody(deps.registry, body, url);
  const boardIdInput = requireString(body, 'board_id');
  const deliver = strField(body, 'deliver') || 'draft';
  if (deliver !== 'send' && deliver !== 'draft' && deliver !== 'none') {
    throw new HttpError(400, 'INVALID_DELIVER', 'deliver 必须是 send / draft / none');
  }
  const instruction = typeof body.instruction === 'string' ? body.instruction : '';
  if (!instruction.trim()) throw new HttpError(400, 'MISSING_INSTRUCTION', '请填写修改指令');
  const references = body.references;
  if (!Array.isArray(references) || references.length === 0) {
    throw new HttpError(400, 'MISSING_REFERENCES', '至少需要一个引用');
  }
  for (const ref of references) {
    if (ref === null || typeof ref !== 'object' || Array.isArray(ref) || typeof ref.kind !== 'string') {
      throw new HttpError(400, 'INVALID_REFERENCES', 'references 格式无效');
    }
  }
  const targetSession = strField(body, 'target_session') || humanSessionId;
  if (!targetSession) throw new HttpError(400, 'MISSING_TARGET_SESSION', '缺少 target_session');
  const resolvedBoard = await runtime.store.resolveBoardId(boardIdInput);
  const boardId = resolvedBoard ?? boardIdInput;
  const allowedCaps: Capability[] | undefined = Array.isArray(body.allowed_capabilities)
    ? body.allowed_capabilities.filter(
        (item: unknown): item is Capability => typeof item === 'string' && item.length > 0,
      )
    : undefined;
  const reviewMode: 'direct' | 'preview_then_accept' | undefined =
    body.review_mode === 'direct' || body.review_mode === 'preview_then_accept'
      ? body.review_mode
      : undefined;
  const ttlSeconds =
    typeof body.ttl_seconds === 'number' && Number.isFinite(body.ttl_seconds)
      ? body.ttl_seconds
      : undefined;
  // Fresh line hashes for `node_lines` references (TICKET_STALE safety).
  await runtime.forceRefresh();
  const assignResult: AssignResult = await runtime.store.assign({
    board_id: boardId,
    ...(humanSessionId ? { session_id: humanSessionId } : {}),
    target_session: targetSession,
    references: references as ReferenceSpec[],
    instruction,
    ...(allowedCaps && allowedCaps.length > 0 ? { allowed_capabilities: allowedCaps } : {}),
    ...(reviewMode ? { review_mode: reviewMode } : {}),
    deliver,
    ...(body.include_image === true ? { include_image: true } : {}),
    ...(ttlSeconds !== undefined ? { ttl_seconds: ttlSeconds } : {}),
  });
  if (!assignResult.ok || !assignResult.ticket) {
    const error = assignResult.error ?? canvasError('ASSIGN_FAILED', '指派失败');
    sendJson(res, 200, { ok: false, error, result: { ...assignResult, ok: false, error } });
    return;
  }
  if (deliver !== 'send') {
    sendJson(res, 200, { ok: true, result: { ...assignResult, delivered: false } });
    return;
  }
  try {
    const parts: SessionPromptPart[] = [
      { type: 'text', text: String(assignResult.message ?? '') },
    ];
    if (body.include_image === true) {
      const imagePart = await buildReferenceImagePart(
        runtime,
        boardId,
        references as ReferenceSpec[],
        deps.logger,
      );
      if (imagePart) parts.push(imagePart);
    }
    await deps.adapter.sendPrompt(targetSession, parts, { mode: 'queue' });
    sendJson(res, 200, {
      ok: true,
      result: { ...assignResult, delivered: true, ticket: assignResult.ticket as Ticket },
    });
  } catch (error) {
    const httpError = toHttpError(error);
    const deliverError =
      httpError.code === 'SESSION_PROMPT_FAILED' || httpError.code === 'SESSION_SERVICE_UNAVAILABLE'
        ? httpError
        : new HttpError(502, 'DELIVER_FAILED', `发送到会话失败：${httpError.message}`);
    deps.logger.warn(`指派消息发送失败：${deliverError.message}`);
    const canvasErr = canvasError(deliverError.code, deliverError.message);
    sendJson(res, 200, {
      ok: false,
      error: canvasErr,
      result: { ...assignResult, delivered: false, ok: false, error: canvasErr },
    });
  }
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export function createCanvasHttpHandler(
  deps: RpcDeps,
  options: RpcOptions = {},
): (req: any, res: any) => Promise<void> {
  return async function canvasHttpHandler(req: any, res: any): Promise<void> {
    const rawUrl = String(req?.url ?? '');
    let url: URL;
    try {
      url = new URL(rawUrl, 'http://localhost');
    } catch {
      sendError(res, new HttpError(400, 'INVALID_URL', 'URL 无效'), deps.logger);
      return;
    }
    let routePath: string;
    try {
      routePath = decodeURIComponent(url.pathname);
    } catch {
      sendError(res, new HttpError(400, 'INVALID_REQUEST', 'URL 路径编码无效'), deps.logger);
      return;
    }
    if (routePath !== API_PREFIX && !routePath.startsWith(`${API_PREFIX}/`)) {
      sendError(res, new HttpError(404, 'NOT_FOUND', '未知路由'), deps.logger);
      return;
    }
    routePath = routePath.slice(API_PREFIX.length) || '/';
    if (routePath.length > 1 && routePath.endsWith('/')) routePath = routePath.replace(/\/+$/, '');

    const method = String(req?.method ?? 'GET').toUpperCase();
    const isWrite = WRITE_METHODS.has(method);

    try {
      if (isWrite) assertWriteRequest(req);

      if (method === 'GET' || method === 'HEAD') {
        switch (routePath) {
          case '/context':
            return await handleContext(deps, url, res);
          case '/board':
            return await handleBoardGet(deps, url, res);
          case '/board/export':
            return await handleBoardExportGet(deps, url, res);
          case '/node':
            return await handleNodeGet(deps, url, res);
          case '/files':
            return await handleFilesGet(deps, url, res);
          case '/sessions':
            return await handleSessionsGet(deps, url, res);
          case '/activity':
            return await handleActivityGet(deps, url, res);
          case '/acl':
            return await handleAclGet(deps, url, res);
          case '/asset':
            return await handleAssetGet(deps, url, res, method);
          case '/asset/svg':
            return await handleSvgAssetGet(deps, url, res);
          case '/events':
            return await handleEventsGet(deps, req, res, url, options);
          default:
            throw new HttpError(404, 'NOT_FOUND', '未知路由');
        }
      }

      if (method === 'POST') {
        switch (routePath) {
          case '/patch': {
            const body = await readJsonBody(req);
            return await handlePatchPost(deps, body, url, res);
          }
          case '/board': {
            const body = await readJsonBody(req);
            return await handleBoardPost(deps, body, url, res);
          }
          case '/undo': {
            const body = await readJsonBody(req);
            return await handleUndoPost(deps, body, url, res);
          }
          case '/proposal/decide': {
            const body = await readJsonBody(req);
            return await handleProposalDecidePost(deps, body, url, res);
          }
          case '/preview/decide': {
            const body = await readJsonBody(req);
            return await handlePreviewDecidePost(deps, body, url, res);
          }
          case '/note': {
            const body = await readJsonBody(req);
            return await handleNotePost(deps, body, url, res);
          }
          case '/assign': {
            const body = await readJsonBody(req);
            return await handleAssignPost(deps, body, url, res);
          }
          case '/ticket/revoke': {
            const body = await readJsonBody(req);
            return await handleRevokePost(deps, body, url, res);
          }
          case '/alert': {
            const body = await readJsonBody(req);
            return await handleAlertPost(deps, body, url, res);
          }
          case '/acl': {
            const body = await readJsonBody(req);
            return await handleAclPost(deps, body, url, res);
          }
          case '/asset/svg': {
            const body = await readJsonBody(req);
            return await handleSvgAssetPost(deps, body, url, res);
          }
          default:
            throw new HttpError(404, 'NOT_FOUND', '未知路由');
        }
      }

      throw new HttpError(405, 'METHOD_NOT_ALLOWED', `不支持的请求方法：${method}`);
    } catch (error) {
      if (error instanceof HttpError && error.status === 404 && method !== 'GET' && method !== 'HEAD') {
        // Distinguish unknown route from known-but-wrong-method without a big table.
        sendError(res, error, deps.logger);
        return;
      }
      sendError(res, error, deps.logger);
    }
  };
}

/**
 * Register the prefix route on the DSH web server. Returns the disposer.
 */
export function registerCanvasRoutes(deps: RpcDeps, options: RpcOptions = {}): () => void {
  const handler = createCanvasHttpHandler(deps, options);
  return deps.adapter.registerRoute({
    kind: 'prefix',
    path: API_PREFIX,
    auth: 'required',
    handler,
  });
}
