/**
 * Shared harness for Host integration tests (no real DSH runtime):
 *   - fake Cordis `ctx` with `get` / `inject` / `on` + captured service registrations
 *   - fake `sessionController` (list / resolveAgent / prompt), `webServer`, `tools`
 *   - real `http.createServer` in front of the captured prefix route so the tests
 *     exercise actual Node req/res streams (JSON bodies, SSE, asset headers)
 *   - `apply()` from packages/host/src/index.ts mounts the plugin against a temp workspace
 */

import http from 'node:http';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

import { API_PREFIX } from '../../packages/core/src/index';
import { apply } from '../../packages/host/src/index';

export interface FakeSessionSpec {
  sessionId: string;
  cwd: string;
  title?: string;
  running?: boolean;
  blank?: boolean;
  agentAvailable?: boolean;
  updatedAt?: number;
}

export interface FakeHostOptions {
  root: string;
  sessions?: FakeSessionSpec[];
  withWebServer?: boolean;
  withTools?: boolean;
  withSessionController?: boolean;
  config?: Record<string, unknown>;
}

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  text: string;
  json: any;
}

export interface FakeHost {
  ctx: any;
  root: string;
  canonicalRoot: string;
  baseUrl: string;
  port: number;
  routes: any[];
  tools: Map<string, any>;
  prompts: any[];
  sessionRows: FakeSessionSpec[];
  request: (
    method: string,
    apiPath: string,
    options?: {
      body?: unknown;
      rawBody?: string;
      headers?: Record<string, string>;
      origin?: string | null;
      contentType?: string | null;
      sessionId?: string;
      workspace?: string;
      board?: string;
    },
  ) => Promise<HttpResponse>;
  openSse: (
    apiPath: string,
    options?: { workspace?: string; sessionId?: string; board?: string },
  ) => SseReader;
  emitPreExecute: (exec: any) => Promise<any>;
  dispose: () => Promise<void>;
}

export interface SseReader {
  events: { event: string; data: any; raw: string }[];
  comments: string[];
  waitFor: (predicate: (event: { event: string; data: any; raw: string }) => boolean, timeoutMs?: number) => Promise<{ event: string; data: any; raw: string }>;
  close: () => Promise<void>;
}

export function toolExec(sessionId: string, cwd: string, args: Record<string, unknown>, name = 'canvas_tool'): any {
  return {
    callId: 'call_test',
    name,
    arguments: args,
    agent: { id: sessionId, session: { id: sessionId, header: { id: sessionId, cwd } } },
    signal: new AbortController().signal,
  };
}

export async function runTool(
  tools: Map<string, any>,
  name: string,
  args: Record<string, unknown>,
  exec: any,
): Promise<{ value: string; data: any; rendered: any[] }> {
  const definition = tools.get(name);
  if (!definition) throw new Error(`tool not registered: ${name}`);
  const value = await definition.execute(args, exec);
  const rendered = definition.output.render(args, value);
  let data: any = null;
  try {
    data = typeof value === 'string' ? JSON.parse(value) : value;
  } catch {
    data = null;
  }
  return { value, data, rendered };
}

export async function createFakeHost(options: FakeHostOptions): Promise<FakeHost> {
  const root = options.root;
  const canonicalRoot = await fsp.realpath(root);
  const sessionRows: FakeSessionSpec[] = options.sessions ?? [
    { sessionId: 'sess_main', cwd: root, title: '主会话' },
    { sessionId: 'sess_other', cwd: root, title: '协作会话' },
  ];
  const routes: any[] = [];
  const tools = new Map<string, any>();
  const prompts: any[] = [];
  const listeners = new Map<string, Set<(...args: any[]) => any>>();
  const services: Record<string, any> = {};

  if (options.withSessionController !== false) {
    services.sessionController = {
      async list(_request: any, _signal: AbortSignal) {
        return {
          items: sessionRows.map((row) => ({
            sessionId: row.sessionId,
            cwd: row.cwd,
            updatedAt: row.updatedAt ?? Date.now(),
            running: row.running ?? false,
            blank: row.blank ?? false,
            agentAvailable: row.agentAvailable ?? true,
            projections: {
              kind: 'sequenced',
              asOfSeq: 1,
              values: { title: row.title ?? '' },
            },
          })),
        };
      },
      async resolveAgent(sessionId: string) {
        const row = sessionRows.find((item) => item.sessionId === sessionId);
        if (!row) return { error: { code: 'session/not-found', message: `session ${sessionId} not found` } };
        return {
          agent: {
            id: row.sessionId,
            session: { id: row.sessionId, header: { id: row.sessionId, cwd: row.cwd } },
          },
        };
      },
      async prompt(request: any, _signal: AbortSignal) {
        prompts.push(request);
        return { accepted: true };
      },
    };
  }
  if (options.withWebServer !== false) {
    services.webServer = {
      register(route: any) {
        routes.push(route);
        return () => {
          const index = routes.indexOf(route);
          if (index >= 0) routes.splice(index, 1);
        };
      },
    };
  }
  if (options.withTools !== false) {
    services.tools = {
      register(definition: any) {
        tools.set(definition.name, definition);
        return () => {
          if (tools.get(definition.name) === definition) tools.delete(definition.name);
        };
      },
    };
  }

  const ctx: any = {
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    get(name: string) {
      return services[name] ?? null;
    },
    inject(names: string[], callback: (serviceCtx: any) => void) {
      for (const name of names) {
        if (!services[name]) continue;
        const serviceCtx = {
          get: (key: string) => services[key] ?? null,
          [name]: services[name],
        };
        try {
          callback(serviceCtx);
        } catch {
          // apply() contains its own errors; keep the fake permissive
        }
      }
      return () => {};
    },
    on(event: string, handler: (...args: any[]) => any) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(handler);
      return () => {
        listeners.get(event)?.delete(handler);
      };
    },
  };
  for (const [key, value] of Object.entries(services)) ctx[key] = value;

  const disposePlugin = apply(ctx, { ...(options.config ?? {}) });

  const server = http.createServer((req, res) => {
    const route = routes[0];
    if (!route) {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: { code: 'NO_ROUTE', message: 'route not registered' } }));
      return;
    }
    Promise.resolve(route.handler(req, res)).catch((error) => {
      try {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: { code: 'TEST_CRASH', message: String(error?.message ?? error) } }));
      } catch {
        // ignore
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  const port = address.port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const request: FakeHost['request'] = async (method, apiPath, reqOptions = {}) => {
    const url = new URL(apiPath.startsWith('http') ? apiPath : `${API_PREFIX}${apiPath}`, baseUrl);
    if (reqOptions.workspace !== undefined) url.searchParams.set('workspace', reqOptions.workspace);
    if (reqOptions.sessionId !== undefined) url.searchParams.set('sessionId', reqOptions.sessionId);
    const headers: Record<string, string> = { ...(reqOptions.headers ?? {}) };
    const upper = method.toUpperCase();
    let body: string | undefined;
    if (upper === 'POST' || upper === 'PUT' || upper === 'PATCH') {
      const contentType = reqOptions.contentType === undefined ? 'application/json' : reqOptions.contentType;
      if (contentType !== null) headers['content-type'] = contentType;
      body = reqOptions.rawBody !== undefined ? reqOptions.rawBody : JSON.stringify(reqOptions.body ?? {});
    }
    if (reqOptions.origin !== null && !('origin' in headers) && !('Origin' in headers)) {
      headers.origin = reqOptions.origin ?? baseUrl;
    }
    const response = await fetch(url, {
      method: upper,
      headers,
      ...(body !== undefined ? { body } : {}),
    });
    const text = await response.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    const responseHeaders: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      responseHeaders[key.toLowerCase()] = value;
    });
    return { status: response.status, headers: responseHeaders, text, json };
  };

  const openSse: FakeHost['openSse'] = (apiPath, sseOptions = {}) => {
    const url = new URL(`${API_PREFIX}${apiPath}`, baseUrl);
    if (sseOptions.workspace !== undefined) url.searchParams.set('workspace', sseOptions.workspace);
    if (sseOptions.sessionId !== undefined) url.searchParams.set('sessionId', sseOptions.sessionId);
    if (sseOptions.board !== undefined) url.searchParams.set('board', sseOptions.board);
    const controller = new AbortController();
    const events: SseReader['events'] = [];
    const comments: string[] = [];
    let buffer = '';
    const waiters: { predicate: (event: { event: string; data: any; raw: string }) => boolean; resolve: (event: { event: string; data: any; raw: string }) => void }[] = [];
    let closed = false;
    const flush = (chunk: string): void => {
      buffer += chunk;
      let index = buffer.indexOf('\n\n');
      while (index >= 0) {
        const raw = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        index = buffer.indexOf('\n\n');
        if (raw.startsWith(':')) {
          comments.push(raw);
          continue;
        }
        let eventName = 'message';
        const dataLines: string[] = [];
        for (const line of raw.split('\n')) {
          if (line.startsWith('event:')) eventName = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
        }
        let data: any = null;
        if (dataLines.length > 0) {
          try {
            data = JSON.parse(dataLines.join('\n'));
          } catch {
            data = dataLines.join('\n');
          }
        }
        const event = { event: eventName, data, raw };
        events.push(event);
        for (const waiter of [...waiters]) {
          if (waiter.predicate(event)) {
            waiters.splice(waiters.indexOf(waiter), 1);
            waiter.resolve(event);
          }
        }
      }
    };
    const ready = fetch(url, { headers: { accept: 'text/event-stream' }, signal: controller.signal }).then(async (response) => {
      if (!response.ok || !response.body) {
        throw new Error(`SSE failed: HTTP ${response.status}`);
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      (async () => {
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            flush(decoder.decode(value, { stream: true }));
          }
        } catch {
          // aborted
        }
      })();
      return response;
    });
    const waitFor: SseReader['waitFor'] = (predicate, timeoutMs = 4000) => {
      const existing = events.find((event) => predicate(event));
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`SSE waitFor timeout (events: ${JSON.stringify(events.map((e) => e.event))})`));
        }, timeoutMs);
        waiters.push({
          predicate,
          resolve: (event) => {
            clearTimeout(timer);
            resolve(event);
          },
        });
      });
    };
    return {
      events,
      comments,
      waitFor,
      async close() {
        if (closed) return;
        closed = true;
        try {
          controller.abort();
        } catch {
          // ignore
        }
        try {
          await ready;
        } catch {
          // ignore abort/close errors
        }
      },
      async _ready() {
        await ready;
      },
    } as SseReader & { _ready: () => Promise<void> };
  };

  const emitPreExecute = async (exec: any): Promise<any> => {
    const handlers = [...(listeners.get('tools/pre-execute') ?? [])];
    const dispatch = (index: number): Promise<any> => {
      if (index >= handlers.length) return Promise.resolve({ kind: 'allow' });
      const handler = handlers[index]!;
      return Promise.resolve(handler(exec, () => dispatch(index + 1)));
    };
    return dispatch(0);
  };

  return {
    ctx,
    root,
    canonicalRoot,
    baseUrl,
    port,
    routes,
    tools,
    prompts,
    sessionRows,
    request,
    openSse,
    emitPreExecute,
    async dispose() {
      try {
        disposePlugin();
      } catch {
        // ignore
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await new Promise((resolve) => setTimeout(resolve, 20));
    },
  };
}

/** Create an isolated temp workspace directory and return both raw and canonical paths. */
export async function makeTempWorkspace(prefix = 'weaveflow-host-'): Promise<{ root: string; canonicalRoot: string; cleanup: () => Promise<void> }> {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  const canonicalRoot = await fsp.realpath(root);
  return {
    root,
    canonicalRoot,
    async cleanup() {
      try {
        await fsp.rm(root, { recursive: true, force: true });
      } catch {
        // ignore
      }
    },
  };
}

/** Create a board through the HTTP API as the human session. */
export async function createBoardViaHttp(
  host: FakeHost,
  input: { title?: string; id?: string; template?: 'blank' | 'pipeline' } = {},
  sessionId = 'sess_main',
): Promise<string> {
  const response = await host.request('POST', '/board', {
    body: { workspace: host.canonicalRoot, action: 'create', sessionId, ...input },
  });
  if (response.status !== 200 || !response.json?.ok) {
    throw new Error(`createBoard failed: HTTP ${response.status} ${response.text}`);
  }
  return response.json.board.id as string;
}

/** Apply a human patch (HTTP) and return the parsed body. */
export async function humanPatch(
  host: FakeHost,
  boardId: string,
  ops: unknown[],
  sessionId = 'sess_main',
): Promise<{ status: number; json: any }> {
  const response = await host.request('POST', '/patch', {
    body: { workspace: host.canonicalRoot, board_id: boardId, ops, sessionId },
  });
  return { status: response.status, json: response.json };
}
