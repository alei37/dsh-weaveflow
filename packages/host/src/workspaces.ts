/**
 * workspaces.ts — one `WorkspaceStore` per canonical workspace root, plus the
 * disk watcher and the SSE subscriber fan-out.
 *
 * Write path (canvas_patch / HTTP) → WorkspaceStore persists + emits
 * `onChange` → broadcast to SSE subscribers.
 * Read path (agent edits a `.md` directly) → fs.watch on the watched dirs →
 * 120ms debounce → `store.refreshFromDisk({ paths, external: true })` →
 * broadcast invalidate/alert. Echo suppression for the plugin's own writes is
 * the store's job.
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  WorkspaceStore,
  type Alert,
  type CanvasEvent,
  type SessionInfo,
} from '@dsh-weaveflow/core';

import {
  canonicalizePath,
  errorMessage,
  isPathInside,
  sessionRowId,
  sessionRowTitle,
  HostError,
  type HostAdapter,
  type HostLoggerLike,
  type SessionPromptPart,
  type SessionRowLike,
} from './host-adapter.js';

export interface HostConfig {
  /** Extra read-only roots the asset proxy (and store) may serve images from. */
  assetRoots: string[];
  /** Passed through to WorkspaceStore; `undefined` keeps the store default. */
  exportJsonCanvas?: boolean;
  /** fs.watch debounce window in milliseconds. */
  watcherDebounceMs: number;
  /** Cache lifetime for the strict-mode frozen-file guard map. */
  frozenCacheTtlMs: number;
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function expandHome(input: string): string {
  const value = input.trim();
  if (value === '~') return os.homedir();
  if (value.startsWith('~/')) return path.join(os.homedir(), value.slice(2));
  return value;
}

export function normalizeHostConfig(raw: unknown): HostConfig {
  const record = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const rawRoots = Array.isArray(record.assetRoots) ? record.assetRoots : [];
  const assetRoots: string[] = [];
  for (const entry of rawRoots) {
    if (typeof entry !== 'string' || entry.trim() === '') continue;
    const resolved = path.resolve(expandHome(entry));
    if (!assetRoots.includes(resolved)) assetRoots.push(resolved);
  }
  const config: HostConfig = {
    assetRoots,
    watcherDebounceMs: clampNumber(record.watcherDebounceMs, 20, 2000, 120),
    frozenCacheTtlMs: clampNumber(record.frozenCacheTtlMs, 200, 60000, 2000),
  };
  if (typeof record.exportJsonCanvas === 'boolean') config.exportJsonCanvas = record.exportJsonCanvas;
  return config;
}

export interface FrozenFileInfo {
  relPath: string;
  boardIds: string[];
}

export interface RefreshSummary {
  changed: boolean;
  board_ids: string[];
  alerts: Alert[];
}

export interface RuntimeOptions {
  root: string;
  adapter: HostAdapter;
  logger: HostLoggerLike;
  config: HostConfig;
}

/** One canonical workspace: store + watcher + SSE subscribers + guard cache. */
export class WorkspaceRuntime {
  readonly root: string;
  readonly store: WorkspaceStore;

  private readonly adapter: HostAdapter;
  private readonly logger: HostLoggerLike;
  private readonly config: HostConfig;

  private readonly subscribers = new Set<(event: CanvasEvent) => void>();
  private readonly watchers = new Map<string, fs.FSWatcher>();
  private readonly pendingPaths = new Set<string>();
  private debounceTimer: NodeJS.Timeout | null = null;
  private syncTimer: NodeJS.Timeout | null = null;
  private refreshPromise: Promise<void> | null = null;
  private disposed = false;

  private frozenCache: { at: number; map: Map<string, FrozenFileInfo> } | null = null;
  private allowedRootsCache: string[] | null = null;

  constructor(options: RuntimeOptions) {
    this.root = options.root;
    this.adapter = options.adapter;
    this.logger = options.logger;
    this.config = options.config;

    const storeOptions: Record<string, unknown> = {
      root: options.root,
      now: () => new Date(),
      onChange: (event: CanvasEvent) => {
        this.handleStoreChange(event);
      },
      notifySession: (
        sessionId: string,
        text: string,
        extra?: { image?: { path: string; mediaType: string; data: string } },
      ) => this.notifySession(sessionId, text, extra),
      logger: {
        info: (...args: unknown[]) => this.logger.info(...args),
        warn: (...args: unknown[]) => this.logger.warn(...args),
        error: (...args: unknown[]) => this.logger.error(...args),
      },
    };
    if (options.config.exportJsonCanvas !== undefined) {
      storeOptions.exportJsonCanvas = options.config.exportJsonCanvas;
    }
    if (options.config.assetRoots.length > 0) {
      storeOptions.assetRoots = options.config.assetRoots;
    }
    this.store = new WorkspaceStore(storeOptions as never);

    this.syncWatchers();
    this.ensurePeriodicSyncWeak();
  }

  // ---- events -------------------------------------------------------------

  /** Subscribe to store changes; returns the unsubscribe function. */
  subscribe(listener: (event: CanvasEvent) => void): () => void {
    this.subscribers.add(listener);
    if (this.subscribers.size > 0) this.ensurePeriodicSync();
    return () => {
      this.subscribers.delete(listener);
    };
  }

  subscriberCount(): number {
    return this.subscribers.size;
  }

  broadcast(event: CanvasEvent): void {
    for (const listener of [...this.subscribers]) {
      try {
        listener(event);
      } catch (error) {
        this.logger.warn(`SSE 推送失败：${errorMessage(error)}`);
      }
    }
  }

  private handleStoreChange(event: CanvasEvent): void {
    if (this.disposed) return;
    // Freeze/ACL changes arrive through store changes; re-read the guard set.
    this.frozenCache = null;
    const ts = typeof event?.ts === 'number' && Number.isFinite(event.ts) ? event.ts : Date.now();
    const normalized: CanvasEvent = {
      ...(event ?? { type: 'invalidate' }),
      type: event?.type ?? 'invalidate',
      workspaceKey: event?.workspaceKey || this.root,
      ts,
    };
    this.broadcast(normalized);
  }

  private async notifySession(
    sessionId: string,
    text: string,
    extra?: { image?: { path: string; mediaType: string; data: string } },
  ): Promise<void> {
    try {
      const parts: SessionPromptPart[] = [{ type: 'text', text: String(text ?? '') }];
      const image = extra?.image;
      if (
        image &&
        typeof image.data === 'string' &&
        image.data.length > 0 &&
        typeof image.mediaType === 'string' &&
        image.mediaType
      ) {
        parts.push({
          type: 'image',
          mediaType: image.mediaType,
          data: image.data,
          ...(typeof image.path === 'string' && image.path ? { name: path.basename(image.path) } : {}),
        });
      }
      await this.adapter.sendPrompt(sessionId, parts, { mode: 'queue' });
    } catch (error) {
      this.logger.warn(`通知会话 ${sessionId} 失败：${errorMessage(error)}`);
    }
  }

  // ---- watcher ------------------------------------------------------------

  private ensurePeriodicSyncWeak(): void {
    this.ensurePeriodicSync();
  }

  private ensurePeriodicSync(): void {
    if (this.syncTimer || this.disposed) return;
    this.syncTimer = setInterval(() => {
      if (this.disposed) return;
      this.syncWatchers();
    }, 15000);
    if (typeof this.syncTimer.unref === 'function') this.syncTimer.unref();
  }

  private isInsideWorkspace(absPath: string): boolean {
    return absPath === this.root || isPathInside(this.root, absPath);
  }

  private closeWatcher(dir: string, watcher: fs.FSWatcher): void {
    try {
      watcher.close();
    } catch {
      // ignore
    }
    if (this.watchers.get(dir) === watcher) this.watchers.delete(dir);
  }

  /** Reconcile `fs.watch` handles with the directories the store wants watched. */
  syncWatchers(): void {
    if (this.disposed) return;
    const dirs = new Set<string>();
    dirs.add(this.root);
    let watchedDirs: string[] = [];
    try {
      watchedDirs = this.store.watchedDirs() ?? [];
    } catch (error) {
      this.logger.debug(`读取 watchedDirs 失败：${errorMessage(error)}`);
      watchedDirs = [];
    }
    for (const dir of watchedDirs) {
      if (typeof dir !== 'string' || !dir.trim()) continue;
      const abs = path.isAbsolute(dir) ? path.resolve(dir) : path.resolve(this.root, dir);
      if (!this.isInsideWorkspace(abs)) continue;
      dirs.add(abs);
      const parent = path.dirname(abs);
      if (parent !== abs && this.isInsideWorkspace(parent)) dirs.add(parent);
    }
    for (const [dir, watcher] of [...this.watchers]) {
      if (!dirs.has(dir)) this.closeWatcher(dir, watcher);
    }
    for (const dir of dirs) {
      if (this.watchers.has(dir)) continue;
      let isDirectory = false;
      try {
        isDirectory = fs.statSync(dir).isDirectory();
      } catch {
        isDirectory = false;
      }
      if (!isDirectory) continue;
      try {
        const watcher = fs.watch(dir, { persistent: false }, (_eventType, filename) => {
          if (this.disposed) return;
          const name = typeof filename === 'string' ? filename : filename ? String(filename) : '';
          this.scheduleRefresh(name ? path.join(dir, name) : dir);
        });
        watcher.on('error', (error) => {
          this.logger.warn(`目录监听出错 ${dir}：${errorMessage(error)}`);
          this.closeWatcher(dir, watcher);
        });
        this.watchers.set(dir, watcher);
      } catch (error) {
        this.logger.debug(`无法监听目录 ${dir}：${errorMessage(error)}`);
      }
    }
  }

  private scheduleRefresh(filePath: string | null): void {
    if (this.disposed) return;
    if (filePath) this.pendingPaths.add(filePath);
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.runWatcherRefresh();
    }, this.config.watcherDebounceMs);
    if (typeof this.debounceTimer.unref === 'function') this.debounceTimer.unref();
  }

  private async runWatcherRefresh(): Promise<void> {
    if (this.disposed) return;
    if (this.refreshPromise) {
      try {
        await this.refreshPromise;
      } catch {
        // ignore
      }
      return;
    }
    const paths = [...this.pendingPaths];
    this.pendingPaths.clear();
    this.refreshPromise = (async () => {
      try {
        const result = await this.store.refreshFromDisk({
          ...(paths.length > 0 ? { paths } : {}),
          external: true,
        });
        this.frozenCache = null;
        this.publishRefreshResult(result);
      } catch (error) {
        this.logger.warn(`外部变更刷新失败：${errorMessage(error)}`);
      } finally {
        this.refreshPromise = null;
      }
      this.syncWatchers();
    })();
    try {
      await this.refreshPromise;
    } catch {
      // ignore
    }
  }

  private publishRefreshResult(result: unknown): void {
    if (!result || typeof result !== 'object') return;
    const value = result as { changed?: unknown; board_ids?: unknown; alerts?: unknown };
    const alerts: Alert[] = Array.isArray(value.alerts) ? (value.alerts as Alert[]) : [];
    if (value.changed === true) {
      const ids = Array.isArray(value.board_ids) ? value.board_ids : [];
      const boardIds: (string | undefined)[] =
        ids.length > 0 ? ids.filter((id): id is string => typeof id === 'string') : [undefined];
      if (boardIds.length === 0) boardIds.push(undefined);
      for (const boardId of boardIds) {
        this.broadcast({
          type: 'invalidate',
          workspaceKey: this.root,
          ...(boardId ? { board_id: boardId } : {}),
          reason: 'external-change',
          ts: Date.now(),
        });
      }
    }
    for (const alert of alerts) {
      if (!alert || typeof alert !== 'object') continue;
      this.broadcast({
        type: 'alert',
        workspaceKey: this.root,
        ...(alert.board_id ? { board_id: alert.board_id } : {}),
        reason: 'external-change',
        alert,
        ts: Date.now(),
      });
    }
  }

  /**
   * Force a synchronous disk refresh before operations whose correctness
   * depends on the latest file state (ticket line-hash checks, reference
   * building, human patches carrying a ticket).
   */
  async forceRefresh(): Promise<RefreshSummary> {
    if (this.disposed) return { changed: false, board_ids: [], alerts: [] };
    try {
      const result = await this.store.refreshFromDisk({ external: true });
      const summary: RefreshSummary = {
        changed: result?.changed === true,
        board_ids: Array.isArray(result?.board_ids) ? result.board_ids : [],
        alerts: Array.isArray(result?.alerts) ? result.alerts : [],
      };
      this.frozenCache = null;
      this.publishRefreshResult(summary);
      return summary;
    } catch (error) {
      this.logger.warn(`强制刷新工作区失败：${errorMessage(error)}`);
      return { changed: false, board_ids: [], alerts: [] };
    }
  }

  // ---- frozen guard cache -------------------------------------------------

  /**
   * Map of canonical absolute node-file paths that strict-mode boards must not
   * let agents rewrite through ordinary file tools. `store.frozenSources()`
   * already returns workspace-relative paths for frozen nodes on boards whose
   * `acl.yaml` mode is `strict`, so it is used directly as the guarded set.
   */
  async getFrozenGuardMap(): Promise<Map<string, FrozenFileInfo>> {
    const now = Date.now();
    if (this.frozenCache && now - this.frozenCache.at < this.config.frozenCacheTtlMs) {
      return this.frozenCache.map;
    }
    const map = new Map<string, FrozenFileInfo>();
    let rels: string[] = [];
    try {
      const sources = await this.store.frozenSources();
      rels = Array.isArray(sources) ? sources : [];
    } catch {
      rels = [];
    }
    for (const rel of rels) {
      if (typeof rel !== 'string' || !rel.trim()) continue;
      const abs = path.resolve(this.root, rel);
      if (!this.isInsideWorkspace(abs)) continue;
      const canonical = await canonicalizePath(abs);
      const info: FrozenFileInfo = { relPath: rel, boardIds: [] };
      map.set(canonical, info);
      map.set(abs, info);
    }
    this.frozenCache = { at: Date.now(), map };
    return map;
  }

  invalidateFrozenCache(): void {
    this.frozenCache = null;
  }

  // ---- assets -------------------------------------------------------------

  /** Canonical roots the asset proxy may serve from (workspace + configured roots). */
  async allowedAssetRoots(): Promise<string[]> {
    if (this.allowedRootsCache) return this.allowedRootsCache;
    const roots = [this.root];
    for (const root of this.config.assetRoots) {
      try {
        const canonical = await canonicalizePath(root);
        if (!roots.includes(canonical)) roots.push(canonical);
      } catch {
        // ignore missing configured root
      }
    }
    this.allowedRootsCache = roots;
    return roots;
  }

  // ---- lifecycle ----------------------------------------------------------

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }
    for (const [dir, watcher] of [...this.watchers]) this.closeWatcher(dir, watcher);
    this.watchers.clear();
    this.subscribers.clear();
    try {
      this.store.dispose();
    } catch (error) {
      this.logger.warn(`释放 WorkspaceStore 失败：${errorMessage(error)}`);
    }
  }
}

export interface RegistryOptions {
  adapter: HostAdapter;
  logger: HostLoggerLike;
  config?: HostConfig;
}

export interface ResolvedSessionWorkspace {
  runtime: WorkspaceRuntime;
  sessionId: string;
  cwd: string;
  title: string;
  row: SessionRowLike | null;
  session: SessionInfo;
}

/** Registry of mounted workspaces, keyed by canonical workspace root. */
export class WorkspaceRegistry {
  readonly adapter: HostAdapter;
  readonly logger: HostLoggerLike;
  readonly config: HostConfig;

  private readonly runtimes = new Map<string, WorkspaceRuntime>();
  private readonly creating = new Map<string, Promise<WorkspaceRuntime>>();
  private readonly cwdCache = new Map<string, { at: number; canonical: string }>();
  private closed = false;

  constructor(options: RegistryOptions) {
    this.adapter = options.adapter;
    this.logger = options.logger;
    this.config = options.config ?? normalizeHostConfig({});
  }

  private async canonicalCwd(raw: string): Promise<string> {
    const now = Date.now();
    const hit = this.cwdCache.get(raw);
    if (hit && now - hit.at < 10000) return hit.canonical;
    const canonical = await canonicalizePath(raw);
    if (this.cwdCache.size > 1000) this.cwdCache.clear();
    this.cwdCache.set(raw, { at: now, canonical });
    return canonical;
  }

  /** Get or lazily create the runtime for a canonical workspace root. */
  async ensure(root: string): Promise<WorkspaceRuntime> {
    if (this.closed) throw new HostError('PLUGIN_DISPOSED', '插件已卸载，无法挂载工作区', 503);
    const canonical = await canonicalizePath(root);
    const existing = this.runtimes.get(canonical);
    if (existing) return existing;
    const pending = this.creating.get(canonical);
    if (pending) return pending;
    const creation = (async () => {
      let isDirectory = false;
      try {
        isDirectory = (await fsp.stat(canonical)).isDirectory();
      } catch {
        isDirectory = false;
      }
      if (!isDirectory) {
        throw new HostError('WORKSPACE_NOT_FOUND', `工作区目录不存在：${canonical}`, 404);
      }
      let runtime: WorkspaceRuntime;
      try {
        runtime = new WorkspaceRuntime({
          root: canonical,
          adapter: this.adapter,
          logger: this.logger,
          config: this.config,
        });
      } catch (error) {
        throw new HostError('WORKSPACE_INIT_FAILED', `初始化工作区失败：${errorMessage(error)}`, 500);
      }
      if (this.closed) {
        runtime.dispose();
        throw new HostError('PLUGIN_DISPOSED', '插件已卸载，无法挂载工作区', 503);
      }
      this.runtimes.set(canonical, runtime);
      this.logger.info(`工作区已挂载：${canonical}`);
      return runtime;
    })();
    this.creating.set(canonical, creation);
    try {
      return await creation;
    } finally {
      this.creating.delete(canonical);
    }
  }

  /** Synchronously look up an already-mounted runtime by canonical root. */
  getKnown(workspaceKey: string): WorkspaceRuntime | undefined {
    const raw = String(workspaceKey ?? '').trim();
    if (!raw) return undefined;
    const direct = this.runtimes.get(raw) ?? this.runtimes.get(path.resolve(raw));
    if (direct) return direct;
    for (const runtime of this.runtimes.values()) {
      if (runtime.root === raw) return runtime;
    }
    return undefined;
  }

  /**
   * Resolve the runtime for a workspace key. Only already-mounted workspaces
   * or directories that belong to a known session are accepted — an arbitrary
   * `workspace=` query parameter can never mount an unrelated directory.
   */
  async resolveWorkspace(
    workspaceKey: string,
    options: { sessionId?: string; signal?: AbortSignal } = {},
  ): Promise<WorkspaceRuntime> {
    const raw = String(workspaceKey ?? '').trim();
    if (raw) {
      const canonical = await canonicalizePath(raw);
      const known = this.runtimes.get(canonical) ?? this.runtimes.get(path.resolve(raw));
      if (known) return known;
      if (options.sessionId) {
        try {
          const resolved = await this.adapter.resolveSessionCwd(options.sessionId, options.signal);
          if (resolved.cwd) {
            const match = this.runtimes.get(resolved.cwd);
            if (match) return match;
            if (resolved.cwd === canonical) return this.ensure(resolved.cwd);
          }
        } catch {
          // fall through to scanning rows
        }
      }
      let matchedBySession = false;
      try {
        const rows = await this.adapter.listSessionRows(options.signal);
        for (const row of rows) {
          if (typeof row.cwd !== 'string' || !row.cwd.trim()) continue;
          let cwdCanonical: string;
          try {
            cwdCanonical = await this.canonicalCwd(row.cwd);
          } catch {
            continue;
          }
          if (cwdCanonical === canonical || path.resolve(row.cwd) === path.resolve(raw)) {
            matchedBySession = true;
            break;
          }
        }
      } catch {
        // sessionController unavailable: only already-mounted workspaces usable.
      }
      if (matchedBySession) return this.ensure(canonical);
      let exists = false;
      try {
        exists = (await fsp.stat(canonical)).isDirectory();
      } catch {
        exists = false;
      }
      if (!exists) {
        throw new HostError('WORKSPACE_NOT_FOUND', `工作区不存在：${raw}`, 404);
      }
      throw new HostError('WORKSPACE_NOT_ALLOWED', '该工作区未关联任何已知会话，拒绝访问', 403);
    }
    if (options.sessionId) {
      const resolved = await this.resolveSession(options.sessionId, options.signal);
      return resolved.runtime;
    }
    throw new HostError('MISSING_WORKSPACE', '缺少 workspace 或 sessionId 参数', 400);
  }

  /** Resolve a session's cwd via `sessionController` and ensure its runtime. */
  async resolveSession(sessionId: string, signal?: AbortSignal): Promise<ResolvedSessionWorkspace> {
    const sid = String(sessionId ?? '').trim();
    if (!sid) throw new HostError('MISSING_SESSION', '缺少 sessionId 参数', 400);
    const resolved = await this.adapter.resolveSessionCwd(sid, signal);
    if (!resolved.cwd) {
      throw new HostError(
        'SESSION_NOT_FOUND',
        `无法解析会话工作区：${sid}（请确认会话存在且已绑定工作目录）`,
        404,
      );
    }
    const runtime = await this.ensure(resolved.cwd);
    const title = resolved.title || sessionRowTitle(resolved.row) || '';
    const row = resolved.row;
    const session: SessionInfo = {
      sessionId: sid,
      title,
      displayTitle: title || `会话 ${sid.slice(0, 8)}`,
      cwd: resolved.cwd,
      running: row?.running === true,
      blank: row?.blank === true,
      agentAvailable: row?.agentAvailable === true,
      updatedAt:
        typeof row?.updatedAt === 'number' && Number.isFinite(row.updatedAt) ? row.updatedAt : 0,
      ...(typeof row?.parentSessionId === 'string' && row.parentSessionId
        ? { parentSessionId: row.parentSessionId }
        : {}),
      ...(typeof row?.origin === 'string' && row.origin ? { origin: row.origin } : {}),
      in_workspace: true,
      is_current: true,
    };
    return { runtime, sessionId: sid, cwd: resolved.cwd, title, row, session };
  }

  /** All visible sessions with `in_workspace` / `is_current` flags for the UI. */
  async listSessions(
    workspaceKey: string,
    currentSessionId?: string,
    signal?: AbortSignal,
  ): Promise<SessionInfo[]> {
    const rows = await this.adapter.listSessionRows(signal);
    let key = '';
    if (workspaceKey) {
      try {
        key = await canonicalizePath(workspaceKey);
      } catch {
        key = path.resolve(workspaceKey);
      }
    }
    const infos: SessionInfo[] = [];
    for (const row of rows) {
      const sid = sessionRowId(row);
      if (!sid) continue;
      const title = sessionRowTitle(row);
      const rawCwd = typeof row.cwd === 'string' ? row.cwd : '';
      let canonicalCwd = '';
      if (rawCwd) {
        try {
          canonicalCwd = await this.canonicalCwd(rawCwd);
        } catch {
          canonicalCwd = path.resolve(rawCwd);
        }
      }
      const info: SessionInfo = {
        sessionId: sid,
        title,
        displayTitle: title || `会话 ${sid.slice(0, 8)}`,
        cwd: canonicalCwd || rawCwd,
        running: row.running === true,
        blank: row.blank === true,
        agentAvailable: row.agentAvailable === true,
        updatedAt:
          typeof row.updatedAt === 'number' && Number.isFinite(row.updatedAt) ? row.updatedAt : 0,
        ...(typeof row.parentSessionId === 'string' && row.parentSessionId
          ? { parentSessionId: row.parentSessionId }
          : {}),
        ...(typeof row.origin === 'string' && row.origin ? { origin: row.origin } : {}),
        in_workspace: Boolean(canonicalCwd && key && canonicalCwd === key),
        ...(currentSessionId ? { is_current: sid === currentSessionId } : {}),
      };
      infos.push(info);
    }
    return infos;
  }

  /** Like `listSessions`, but a missing session service degrades to `[]`. */
  async listSessionsSafe(
    workspaceKey: string,
    currentSessionId?: string,
    signal?: AbortSignal,
  ): Promise<SessionInfo[]> {
    try {
      return await this.listSessions(workspaceKey, currentSessionId, signal);
    } catch (error) {
      this.logger.debug(`会话列表不可用：${errorMessage(error)}`);
      return [];
    }
  }

  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    for (const runtime of this.runtimes.values()) {
      try {
        runtime.dispose();
      } catch (error) {
        this.logger.warn(`释放工作区失败：${errorMessage(error)}`);
      }
    }
    this.runtimes.clear();
    this.creating.clear();
    this.cwdCache.clear();
  }

  async close(): Promise<void> {
    this.dispose();
  }
}
