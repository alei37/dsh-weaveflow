/**
 * host-adapter.ts — the ONLY module that talks to DSH runtime services.
 *
 * DSH 0.3 services are reached structurally through the Cordis `ctx`
 * (`ctx.inject`, `ctx.get`, `ctx.on`). No `@deepseek-ai/*` import appears
 * anywhere in the plugin: every access here is defensive so that a missing
 * optional service produces a clear, localized error instead of crashing
 * plugin activation.
 *
 * Covered surfaces:
 *   - `sessionController.list({}, signal)`  → session rows (cwd, title, flags)
 *   - `sessionController.resolveAgent(id)`  → hidden/subagent sessions
 *   - `sessionController.prompt(request, signal)` → queue a message into a session
 *   - `tools.register(definition)`           → agent tool contributions
 *   - `ctx.on('tools/pre-execute', fn)`      → strict-mode frozen-file guard
 *   - `webServer.register(route)`            → HTTP prefix routes (RPC/SSE/asset)
 */

import fs from 'node:fs/promises';
import path from 'node:path';

export type AnyRecord = Record<string, any>;

export interface HostLoggerLike {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
  debug: (...args: unknown[]) => void;
}

export interface SessionRowLike {
  sessionId?: string;
  id?: string;
  cwd?: string;
  updatedAt?: number;
  running?: boolean;
  blank?: boolean;
  agentAvailable?: boolean;
  formatStatus?: string;
  parentSessionId?: string;
  origin?: unknown;
  projections?: {
    kind?: string;
    asOfSeq?: number;
    values?: Record<string, unknown>;
  };
  [key: string]: unknown;
}

export interface SessionPromptTextPart {
  type: 'text';
  text: string;
}

export interface SessionPromptImagePart {
  type: 'image';
  mediaType: string;
  data: string;
  name?: string;
}

export type SessionPromptPart = SessionPromptTextPart | SessionPromptImagePart;

export type PreToolDecisionLike =
  | { kind: 'allow' }
  | { kind: 'deny'; reason: string }
  | { kind: 'cancel' }
  | { kind: 'ask'; reason?: string };

export interface PreExecuteLike {
  readonly name?: string;
  readonly arguments?: unknown;
  readonly agent?: AnyRecord;
  readonly signal?: AbortSignal;
  readonly callId?: string;
  [key: string]: unknown;
}

export type PreExecuteNext = () => Promise<PreToolDecisionLike>;
export type PreExecuteListener = (
  exec: PreExecuteLike,
  next: PreExecuteNext,
) => Promise<PreToolDecisionLike> | PreToolDecisionLike;

export interface WebRouteLike {
  kind: 'prefix' | 'exact';
  path: string;
  auth?: 'required' | 'anonymous' | 'deny';
  handler: (req: AnyRecord, res: AnyRecord, peer?: unknown) => void | Promise<void>;
}

/** Error raised by host glue code; carries a stable code and HTTP-ish status. */
export class HostError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, status = 400, details?: Record<string, unknown>) {
    super(message);
    this.name = 'HostError';
    this.code = code;
    this.status = status;
    if (details !== undefined) this.details = details;
  }
}

export interface HostAdapter {
  readonly logger: HostLoggerLike;

  /** Cache or override a discovered DSH service (used by `ctx.inject` callbacks). */
  setService(name: string, service: unknown): void;
  /** Read a DSH service: cached → `ctx.get(name)` → `ctx[name]`. */
  getService(name: string): any | null;
  hasService(name: string): boolean;

  sessionControllerAvailable(): boolean;

  /** `sessionController.list({}, signal)` → raw rows (empty array on empty value). */
  listSessionRows(signal?: AbortSignal): Promise<SessionRowLike[]>;
  /** `sessionController.resolveAgent(id)` → normalized `{ agent }` or `{ error }`. */
  resolveAgent(sessionId: string): Promise<{ agent?: AnyRecord; error?: unknown }>;
  /**
   * Resolve a session's workspace cwd: list row `cwd` first, then
   * `resolveAgent` (hidden/subagent sessions). Returns canonical realpath.
   */
  resolveSessionCwd(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<{ cwd: string | null; title: string; row: SessionRowLike | null }>;

  /** Queue a prompt (text + optional image parts) into a session. */
  sendPrompt(
    sessionId: string,
    content: SessionPromptPart[],
    options?: { signal?: AbortSignal; mode?: 'queue' | 'steer'; timeoutMs?: number },
  ): Promise<{ accepted: boolean }>;

  /** Register an HTTP route with `ctx.webServer.register`. */
  registerRoute(route: WebRouteLike): () => void;

  /** Register an agent tool with `ctx.tools.register`. */
  registerTool(definition: unknown): { ok: boolean; dispose: () => void; error?: string };

  /** Register the `tools/pre-execute` waterfall guard via `ctx.on`. */
  onPreExecute(listener: PreExecuteListener): () => void;
}

// ---------------------------------------------------------------------------
// Small shared utilities (also used by rpc/tools/workspaces)
// ---------------------------------------------------------------------------

const LOG_PREFIX = '[dsh-weaveflow]';

export function createHostLogger(base: HostLoggerLike | AnyRecord | undefined, label = LOG_PREFIX): HostLoggerLike {
  const write = (level: 'info' | 'warn' | 'error' | 'debug') => (...args: unknown[]): void => {
    const fn = typeof base?.[level] === 'function' ? base[level].bind(base) : undefined;
    if (fn) {
      try {
        fn(label, ...args);
        return;
      } catch {
        // fall through to console
      }
    }
    if (level === 'error') console.error(label, ...args);
    else if (level === 'warn') console.warn(label, ...args);
    else if (level === 'debug') {
      if (typeof process !== 'undefined' && process.env?.DSH_COLLAB_CANVAS_DEBUG) console.debug(label, ...args);
    } else console.log(label, ...args);
  };
  return {
    info: write('info'),
    warn: write('warn'),
    error: write('error'),
    debug: write('debug'),
  };
}

export function isRecord(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

let requestCounter = 0;

/**
 * Unique request id for `sessionController.prompt`. Uses a random fallback
 * (never `crypto.randomUUID`, which is unavailable on plain HTTP LAN pages).
 */
export function newRequestId(prefix = 'req'): string {
  requestCounter = (requestCounter + 1) % 0xffffff;
  return `${prefix}_${Date.now().toString(36)}_${requestCounter.toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/** Canonicalize a path with `fs.realpath`, falling back to `path.resolve`. */
export async function canonicalizePath(input: string, base?: string): Promise<string> {
  const raw = String(input ?? '');
  const resolved = base && !path.isAbsolute(raw) ? path.resolve(base, raw) : path.resolve(raw);
  try {
    return await fs.realpath(resolved);
  } catch {
    return resolved;
  }
}

/** True when `child` is strictly inside (or equal to) `parent`; both canonical. */
export function isPathInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  if (rel === '') return true;
  if (rel.startsWith('..' + path.sep) || rel === '..') return false;
  return !path.isAbsolute(rel);
}

/** Combine an external abort signal with a timeout; returns a live signal. */
export function deadlineSignal(timeoutMs: number, external?: AbortSignal): AbortSignal {
  const timeout =
    typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(Math.max(1, timeoutMs))
      : undefined;
  if (!external) return timeout ?? new AbortController().signal;
  if (!timeout) return external;
  if (typeof AbortSignal.any === 'function') {
    try {
      return AbortSignal.any([external, timeout]);
    } catch {
      return external;
    }
  }
  return external;
}

export function sessionRowId(row: SessionRowLike | null | undefined): string {
  if (!row) return '';
  if (typeof row.sessionId === 'string' && row.sessionId) return row.sessionId;
  if (typeof row.id === 'string' && row.id) return row.id;
  return '';
}

export function sessionRowTitle(row: SessionRowLike | null | undefined): string {
  const title = row?.projections?.values?.title;
  return typeof title === 'string' ? title.trim() : '';
}

/** Read a property from `ctx` (or `ctx.get(name)`), swallowing host quirks. */
function readServiceFrom(ctx: any, name: string): any | null {
  if (!ctx) return null;
  try {
    if (typeof ctx.get === 'function') {
      const value = ctx.get(name);
      if (value !== undefined && value !== null) return value;
    }
  } catch {
    // ignore
  }
  try {
    const value = ctx[name];
    if (value !== undefined && value !== null) return value;
  } catch {
    // ignore
  }
  return null;
}

function toDisposer(value: any): () => void {
  if (!value) return () => {};
  if (typeof value === 'function') return () => { try { value(); } catch { /* ignore */ } };
  if (typeof value?.dispose === 'function') return () => { try { value.dispose(); } catch { /* ignore */ } };
  return () => {};
}

/**
 * Create the host adapter over a Cordis plugin context. The context is read
 * lazily; services may appear later (the plugin wraps registrations in
 * `ctx.inject`).
 */
export function createHostAdapter(ctx: any, logger: HostLoggerLike): HostAdapter {
  const overrides = new Map<string, any>();

  const getService = (name: string): any | null => {
    if (overrides.has(name)) {
      const cached = overrides.get(name);
      if (cached !== undefined && cached !== null) return cached;
    }
    const value = readServiceFrom(ctx, name);
    if (value !== undefined && value !== null) overrides.set(name, value);
    return value ?? null;
  };

  const setService = (name: string, service: unknown): void => {
    if (service === undefined || service === null) overrides.delete(name);
    else overrides.set(name, service);
  };

  const adapter: HostAdapter = {
    logger,
    setService,
    getService,
    hasService: (name) => getService(name) !== null,
    sessionControllerAvailable() {
      return typeof getService('sessionController')?.list === 'function';
    },

    async listSessionRows(signal) {
      const sc = getService('sessionController');
      if (!sc || typeof sc.list !== 'function') {
        throw new HostError('SESSION_SERVICE_UNAVAILABLE', '会话服务（sessionController）不可用', 503);
      }
      let value: any;
      try {
        value = await sc.list({}, deadlineSignal(15000, signal));
      } catch (error) {
        throw new HostError('SESSION_LIST_FAILED', `读取会话列表失败：${errorMessage(error)}`, 502);
      }
      const items = Array.isArray(value) ? value : Array.isArray(value?.items) ? value.items : [];
      return items.filter((item: unknown): item is SessionRowLike => isRecord(item));
    },

    async resolveAgent(sessionId) {
      const sc = getService('sessionController');
      if (!sc || typeof sc.resolveAgent !== 'function') {
        throw new HostError('SESSION_SERVICE_UNAVAILABLE', '会话服务（sessionController）不可用', 503);
      }
      try {
        const result = await sc.resolveAgent(sessionId);
        if (isRecord(result)) {
          if (isRecord(result.agent)) return { agent: result.agent };
          if (result.error !== undefined) return { error: result.error };
          // Some versions return the Agent directly.
          if (isRecord(result.session) || result.id !== undefined) return { agent: result };
        }
        return { error: new HostError('SESSION_NOT_FOUND', `会话不存在：${sessionId}`, 404) };
      } catch (error) {
        return { error };
      }
    },

    async resolveSessionCwd(sessionId, signal) {
      let row: SessionRowLike | null = null;
      let title = '';
      try {
        const rows = await adapter.listSessionRows(signal);
        row = rows.find((item) => sessionRowId(item) === sessionId) ?? null;
        if (row) title = sessionRowTitle(row);
      } catch {
        // sessionController may be missing or list may fail; try resolveAgent below.
      }
      let cwd = typeof row?.cwd === 'string' && row.cwd.trim() !== '' ? row.cwd.trim() : null;
      if (!cwd) {
        try {
          const resolved = await adapter.resolveAgent(sessionId);
          const agentCwd = resolved.agent?.session?.header?.cwd;
          if (typeof agentCwd === 'string' && agentCwd.trim() !== '') cwd = agentCwd.trim();
        } catch {
          // ignore; reported below.
        }
      }
      if (!cwd) return { cwd: null, title, row };
      return { cwd: await canonicalizePath(cwd), title, row };
    },

    async sendPrompt(sessionId, content, options = {}) {
      const sc = getService('sessionController');
      if (!sc || typeof sc.prompt !== 'function') {
        throw new HostError('SESSION_SERVICE_UNAVAILABLE', '会话服务（sessionController）不可用，无法向会话发送消息', 503);
      }
      const request = {
        requestId: newRequestId('canvas_assign'),
        sessionId,
        mode: options.mode ?? 'queue',
        content,
      };
      try {
        const value = await sc.prompt(request, deadlineSignal(options.timeoutMs ?? 30000, options.signal));
        return { accepted: value?.accepted !== false };
      } catch (error) {
        throw new HostError(
          'SESSION_PROMPT_FAILED',
          `向会话 ${sessionId} 发送消息失败：${errorMessage(error)}`,
          502,
        );
      }
    },

    registerRoute(route) {
      const webServer = getService('webServer');
      if (!webServer || typeof webServer.register !== 'function') {
        logger.warn('webServer 服务不可用，HTTP 路由未注册');
        return () => {};
      }
      try {
        const disposer = webServer.register({
          kind: route.kind,
          path: route.path,
          auth: route.auth ?? 'required',
          handler: route.handler,
        });
        logger.info(`HTTP 路由已注册: ${route.kind} ${route.path}`);
        return toDisposer(disposer);
      } catch (error) {
        logger.error(`HTTP 路由注册失败 ${route.path}: ${errorMessage(error)}`);
        return () => {};
      }
    },

    registerTool(definition) {
      const tools = getService('tools');
      if (!tools || typeof tools.register !== 'function') {
        logger.warn('tools 服务不可用，Agent 工具未注册');
        return { ok: false, dispose: () => {}, error: 'TOOLS_UNAVAILABLE' };
      }
      try {
        const disposer = tools.register(definition);
        return { ok: true, dispose: toDisposer(disposer) };
      } catch (error) {
        logger.error(`Agent 工具注册失败: ${errorMessage(error)}`);
        return { ok: false, dispose: () => {}, error: errorMessage(error) };
      }
    },

    onPreExecute(listener) {
      const on = ctx?.on;
      if (typeof on !== 'function') {
        logger.warn('ctx.on 不可用，tools/pre-execute 冻结写保护未注册');
        return () => {};
      }
      try {
        const disposer = on.call(ctx, 'tools/pre-execute', async (exec: PreExecuteLike, next: PreExecuteNext) => {
          let decision: PreToolDecisionLike | undefined;
          try {
            decision = await listener(exec, next);
          } catch (error) {
            logger.warn(`tools/pre-execute 守卫异常（放行）：${errorMessage(error)}`);
            return next();
          }
          if (decision === undefined) return next();
          return decision;
        });
        logger.info('tools/pre-execute 冻结写保护已注册');
        return toDisposer(disposer);
      } catch (error) {
        logger.warn(`tools/pre-execute 注册失败：${errorMessage(error)}`);
        return () => {};
      }
    },
  };

  return adapter;
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  if (isRecord(error) && typeof error.message === 'string') return error.message;
  if (typeof error === 'string') return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}
