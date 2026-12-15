import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { API_PREFIX } from '../../packages/core/src/index';
import {
  createBoardViaHttp,
  createFakeHost,
  humanPatch,
  makeTempWorkspace,
  toolExec,
  runTool,
  type FakeHost,
} from './host-helpers';

let ws: { root: string; canonicalRoot: string; cleanup: () => Promise<void> };
let host: FakeHost;
let extraDirs: string[] = [];

async function setupHost(extra: Partial<Parameters<typeof createFakeHost>[0]> = {}): Promise<FakeHost> {
  return createFakeHost({
    root: ws.root,
    sessions: [
      { sessionId: 'sess_main', cwd: ws.root, title: '主会话' },
      { sessionId: 'sess_other', cwd: ws.root, title: '协作会话' },
    ],
    ...extra,
  });
}

beforeEach(async () => {
  extraDirs = [];
  ws = await makeTempWorkspace();
  host = await setupHost();
});

afterEach(async () => {
  await host.dispose();
  await ws.cleanup();
  for (const dir of extraDirs) {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

describe('host HTTP: context / board / node', () => {
  it('GET /context resolves the session workspace, boards and session metadata', async () => {
    const boardId = await createBoardViaHttp(host, { title: '发布流程', id: 'main' }, 'sess_main');
    expect(boardId).toBe('main');

    const response = await host.request('GET', '/context', { sessionId: 'sess_main' });
    expect(response.status).toBe(200);
    const body = response.json;
    expect(body.ok).toBe(true);
    expect(body.sessionId).toBe('sess_main');
    expect(body.workspaceKey).toBe(ws.canonicalRoot);
    expect(body.workspaceRoot).toBe(ws.canonicalRoot);
    expect(body.session_title).toBe('主会话');
    expect(body.default_board).toBe('main');
    expect(body.boards).toHaveLength(1);
    expect(body.boards[0]).toMatchObject({ id: 'main', title: '发布流程', default: true });
    expect(body.session).toMatchObject({ sessionId: 'sess_main', title: '主会话', in_workspace: true, is_current: true });
    expect(body.sessions).toHaveLength(2);
    const other = body.sessions.find((item: any) => item.sessionId === 'sess_other');
    expect(other).toMatchObject({ title: '协作会话', in_workspace: true, is_current: false });
    expect(other.displayTitle).toBe('协作会话');
  });

  it('GET /context rejects unknown sessions and missing sessionId', async () => {
    const missing = await host.request('GET', '/context');
    expect(missing.status).toBe(400);
    expect(missing.json).toMatchObject({ ok: false, error: { code: 'MISSING_SESSION' } });

    const unknown = await host.request('GET', '/context?sessionId=sess_ghost');
    expect(unknown.status).toBe(404);
    expect(unknown.json.ok).toBe(false);
    expect(unknown.json.error.code).toBe('SESSION_NOT_FOUND');
  });

  it('POST /board create/update_meta/delete and GET /board + /node', async () => {
    const created = await host.request('POST', '/board', {
      body: { workspace: ws.canonicalRoot, action: 'create', title: '发布流程', id: 'main', sessionId: 'sess_main' },
    });
    expect(created.status).toBe(200);
    expect(created.json.ok).toBe(true);
    expect(created.json.board).toMatchObject({ id: 'main', title: '发布流程' });
    expect(created.json.snapshot.board.id).toBe('main');

    const board = await host.request('GET', '/board', {
      workspace: ws.canonicalRoot,
      sessionId: 'sess_main',
    });
    expect(board.status).toBe(200);
    expect(board.json.ok).toBe(true);
    expect(board.json.snapshot.board.id).toBe('main');
    expect(board.json.snapshot.nodes).toEqual([]);
    expect(board.json.sessions).toHaveLength(2);

    const patch = await humanPatch(host, 'main', [
      {
        op: 'add_node',
        node: { id: 'prework', title: '预研', kind: 'step', body: '## 预研\n\n正文第一行\n正文第二行' },
        layout: { x: 10, y: 20 },
      },
    ]);
    expect(patch.status).toBe(200);
    expect(patch.json.ok).toBe(true);
    expect(patch.json.result.ok).toBe(true);
    expect(patch.json.result.applied).toBe(true);
    const revAfterAdd = patch.json.result.rev as number;
    expect(revAfterAdd).toBeGreaterThan(0);

    const boardAfter = await host.request('GET', '/board', {
      workspace: ws.canonicalRoot,
      sessionId: 'sess_main',
    });
    const node = boardAfter.json.snapshot.nodes.find((item: any) => item.id === 'prework');
    expect(node).toMatchObject({ id: 'prework', title: '预研', status: 'ready' });
    expect(boardAfter.json.snapshot.rev).toBe(revAfterAdd);

    const nodeRes = await host.request(
      'GET',
      `/node?workspace=${encodeURIComponent(ws.canonicalRoot)}&board=main&node=prework&sessionId=sess_main`,
    );
    expect(nodeRes.status).toBe(200);
    expect(nodeRes.json.ok).toBe(true);
    expect(nodeRes.json.detail.node.id).toBe('prework');
    expect(nodeRes.json.detail.body).toContain('正文第一行');
    expect(nodeRes.json.detail.file_path).toContain('prework.md');

    const missingNode = await host.request(
      'GET',
      `/node?workspace=${encodeURIComponent(ws.canonicalRoot)}&board=main&node=nope&sessionId=sess_main`,
    );
    expect(missingNode.status).toBe(404);
    expect(missingNode.json.error.code).toBe('NODE_NOT_FOUND');

    const meta = await host.request('POST', '/board', {
      body: {
        workspace: ws.canonicalRoot,
        action: 'update_meta',
        board_id: 'main',
        title: '新标题',
        pinned: true,
        sessionId: 'sess_main',
      },
    });
    expect(meta.status).toBe(200);
    expect(meta.json.ok).toBe(true);
    const afterMeta = await host.request('GET', '/board', {
      workspace: ws.canonicalRoot,
      sessionId: 'sess_main',
    });
    expect(afterMeta.json.snapshot.board.title).toBe('新标题');
    expect(afterMeta.json.snapshot.board.pinned).toBe(true);

    const deleted = await host.request('POST', '/board', {
      body: { workspace: ws.canonicalRoot, action: 'delete', board_id: 'main', sessionId: 'sess_main' },
    });
    expect(deleted.status).toBe(200);
    expect(deleted.json.ok).toBe(true);
    const afterDelete = await host.request('GET', '/board', {
      workspace: ws.canonicalRoot,
      sessionId: 'sess_main',
    });
    expect(afterDelete.status).toBe(404);
    expect(afterDelete.json.error.code).toBe('BOARD_NOT_FOUND');
  });

  it('POST /patch returns CONFLICT with the current rev when base_rev is stale', async () => {
    await createBoardViaHttp(host, { id: 'main' });
    const first = await host.request('POST', '/patch', {
      body: {
        workspace: ws.canonicalRoot,
        board_id: 'main',
        ops: [{ op: 'set_board_title', title: 'A' }],
        sessionId: 'sess_main',
      },
    });
    const rev = first.json.result.rev as number;
    const conflict = await host.request('POST', '/patch', {
      body: {
        workspace: ws.canonicalRoot,
        board_id: 'main',
        base_rev: rev - 1,
        ops: [{ op: 'set_board_title', title: 'B' }],
        sessionId: 'sess_main',
      },
    });
    expect(conflict.status).toBe(200);
    expect(conflict.json.ok).toBe(false);
    expect(conflict.json.result.ok).toBe(false);
    expect(conflict.json.error.code).toBe('CONFLICT');
    expect(conflict.json.error.details?.current_rev).toBe(rev);
  });
});

describe('host HTTP: write guards', () => {
  it('requires application/json and a same-origin Origin/Referer for writes', async () => {
    await createBoardViaHttp(host, { id: 'main' });

    const wrongType = await host.request('POST', '/patch', {
      body: { workspace: ws.canonicalRoot, board_id: 'main', ops: [], sessionId: 'sess_main' },
      contentType: 'text/plain',
    });
    expect(wrongType.status).toBe(415);
    expect(wrongType.json.ok).toBe(false);
    expect(wrongType.json.error.code).toBe('UNSUPPORTED_MEDIA_TYPE');

    const crossSite = await host.request('POST', '/patch', {
      body: { workspace: ws.canonicalRoot, board_id: 'main', ops: [], sessionId: 'sess_main' },
      origin: 'http://evil.example',
    });
    expect(crossSite.status).toBe(403);
    expect(crossSite.json.error.code).toBe('CROSS_SITE_REJECTED');

    const crossReferer = await host.request('POST', '/patch', {
      body: { workspace: ws.canonicalRoot, board_id: 'main', ops: [], sessionId: 'sess_main' },
      origin: null,
      headers: { referer: 'http://evil.example/page' },
    });
    expect(crossReferer.status).toBe(403);
    expect(crossReferer.json.error.code).toBe('CROSS_SITE_REJECTED');

    const secFetch = await host.request('POST', '/patch', {
      body: { workspace: ws.canonicalRoot, board_id: 'main', ops: [], sessionId: 'sess_main' },
      origin: null,
      headers: { 'sec-fetch-site': 'cross-site' },
    });
    expect(secFetch.status).toBe(403);
    expect(secFetch.json.error.code).toBe('CROSS_SITE_REJECTED');

    // Non-browser client (curl-like): no Origin/Referer/Sec-Fetch-Site, JSON body → allowed.
    const curlLike = await host.request('POST', '/patch', {
      body: { workspace: ws.canonicalRoot, board_id: 'main', ops: [], sessionId: 'sess_main' },
      origin: null,
    });
    expect(curlLike.status).toBe(200);
    expect(curlLike.json.ok).toBe(true);

    // Same-origin Referer without Origin is accepted too.
    const sameReferer = await host.request('POST', '/patch', {
      body: { workspace: ws.canonicalRoot, board_id: 'main', ops: [], sessionId: 'sess_main' },
      origin: null,
      headers: { referer: `${host.baseUrl}/some/page` },
    });
    expect(sameReferer.status).toBe(200);
    expect(sameReferer.json.ok).toBe(true);

    const badJson = await host.request('POST', '/patch', {
      rawBody: '{not json',
    });
    expect(badJson.status).toBe(400);
    expect(badJson.json.error.code).toBe('INVALID_JSON');
  });

  it('rejects unknown routes, wrong methods and oversized bodies', async () => {
    const notFound = await host.request('GET', '/nope');
    expect(notFound.status).toBe(404);
    expect(notFound.json.error.code).toBe('NOT_FOUND');

    const wrongMethod = await host.request('PUT', '/patch', { body: {} });
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.json.error.code).toBe('METHOD_NOT_ALLOWED');

    const huge = await host.request('POST', '/patch', {
      body: { workspace: ws.canonicalRoot, ops: [], pad: 'x'.repeat(4 * 1024 * 1024 + 16) },
    });
    expect(huge.status).toBe(413);
    expect(huge.json.error.code).toBe('PAYLOAD_TOO_LARGE');
  });
});

describe('host HTTP: asset proxy security', () => {
  it('serves whitelisted images and enforces containment, extension and SVG headers', async () => {
    await createBoardViaHttp(host, { id: 'main' });
    const assetsDir = path.join(ws.root, 'assets');
    await fsp.mkdir(assetsDir, { recursive: true });
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    await fsp.writeFile(path.join(assetsDir, 'pic.png'), pngBytes);
    await fsp.writeFile(path.join(assetsDir, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>');
    await fsp.writeFile(path.join(assetsDir, 'notes.txt'), 'secret text');

    // Symlink escape: link inside the workspace pointing at a PNG outside.
    const outsideDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'weaveflow-outside-'));
    extraDirs.push(outsideDir);
    await fsp.writeFile(path.join(outsideDir, 'secret.png'), pngBytes);
    await fsp.symlink(path.join(outsideDir, 'secret.png'), path.join(assetsDir, 'link.png'));

    // Traversal target next to the workspace root.
    const traversalName = `${path.basename(ws.root)}-outside.png`;
    const traversalFile = path.join(path.dirname(ws.root), traversalName);
    await fsp.writeFile(traversalFile, pngBytes);
    extraDirs.push(traversalFile);

    const okPng = await host.request(
      'GET',
      `/asset?workspace=${encodeURIComponent(ws.canonicalRoot)}&path=${encodeURIComponent('assets/pic.png')}&t=123&w=480`,
    );
    expect(okPng.status).toBe(200);
    expect(okPng.headers['content-type']).toBe('image/png');
    expect(okPng.headers['x-content-type-options']).toBe('nosniff');
    expect(okPng.headers['cache-control']).toContain('private');
    expect(okPng.headers['content-length']).toBe(String(pngBytes.length));
    expect(Buffer.from(okPng.text, 'binary').length).toBeGreaterThan(0);
    // Fetch decodes body as text; compare via byte fetch for exactness.
    const rawRes = await fetch(
      `${host.baseUrl}${API_PREFIX}/asset?workspace=${encodeURIComponent(ws.canonicalRoot)}&path=${encodeURIComponent('assets/pic.png')}`,
    );
    const rawBytes = Buffer.from(await rawRes.arrayBuffer());
    expect(rawBytes.equals(pngBytes)).toBe(true);

    const svg = await host.request(
      'GET',
      `/asset?workspace=${encodeURIComponent(ws.canonicalRoot)}&path=${encodeURIComponent('assets/icon.svg')}`,
    );
    expect(svg.status).toBe(200);
    expect(svg.headers['content-type']).toBe('image/svg+xml');
    expect(svg.headers['content-security-policy']).toBe('sandbox');
    expect(svg.headers['x-content-type-options']).toBe('nosniff');

    const badExt = await host.request(
      'GET',
      `/asset?workspace=${encodeURIComponent(ws.canonicalRoot)}&path=${encodeURIComponent('assets/notes.txt')}`,
    );
    expect(badExt.status).toBe(403);
    expect(badExt.json.error.code).toBe('ASSET_FORBIDDEN');

    const traversal = await host.request(
      'GET',
      `/asset?workspace=${encodeURIComponent(ws.canonicalRoot)}&path=${encodeURIComponent(`../${traversalName}`)}`,
    );
    expect(traversal.status).toBe(403);
    expect(traversal.json.error.code).toBe('ASSET_FORBIDDEN');

    // Lexical `..` is rejected even when it would resolve back inside the
    // workspace or to a nonexistent file outside (defense in depth).
    for (const lexicalPath of ['assets/../assets/pic.png', '../../etc/passwd']) {
      const lexical = await host.request(
        'GET',
        `/asset?workspace=${encodeURIComponent(ws.canonicalRoot)}&path=${encodeURIComponent(lexicalPath)}`,
      );
      expect(lexical.status, lexicalPath).toBe(403);
      expect(lexical.json.error.code, lexicalPath).toBe('ASSET_FORBIDDEN');
    }

    const symlinkEscape = await host.request(
      'GET',
      `/asset?workspace=${encodeURIComponent(ws.canonicalRoot)}&path=${encodeURIComponent('assets/link.png')}`,
    );
    expect(symlinkEscape.status).toBe(403);
    expect(symlinkEscape.json.error.code).toBe('ASSET_FORBIDDEN');

    const absolute = await host.request(
      'GET',
      `/asset?workspace=${encodeURIComponent(ws.canonicalRoot)}&path=${encodeURIComponent(path.join(outsideDir, 'secret.png'))}`,
    );
    expect(absolute.status).toBe(403);

    const missing = await host.request(
      'GET',
      `/asset?workspace=${encodeURIComponent(ws.canonicalRoot)}&path=${encodeURIComponent('assets/nope.png')}`,
    );
    expect(missing.status).toBe(404);

    // Unknown workspace (exists on disk but belongs to no session) → 403.
    const strangerDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'weaveflow-stranger-'));
    extraDirs.push(strangerDir);
    await fsp.writeFile(path.join(strangerDir, 'pic.png'), pngBytes);
    const stranger = await host.request(
      'GET',
      `/asset?workspace=${encodeURIComponent(strangerDir)}&path=${encodeURIComponent('pic.png')}`,
    );
    expect(stranger.status).toBe(403);
    expect(stranger.json.error.code).toBe('WORKSPACE_NOT_ALLOWED');

    const noWorkspace = await host.request('GET', `/asset?path=${encodeURIComponent('assets/pic.png')}`);
    expect(noWorkspace.status).toBe(400);
  });
});

describe('host HTTP: SSE', () => {
  it('streams hello then change events and stops on client close', async () => {
    await createBoardViaHttp(host, { id: 'main' });
    const sse = host.openSse('/events', {
      workspace: ws.canonicalRoot,
      sessionId: 'sess_main',
      board: 'main',
    });
    try {
      const hello = await sse.waitFor((event) => event.event === 'hello');
      expect(hello.data).toMatchObject({ type: 'hello', workspaceKey: ws.canonicalRoot, board_id: 'main' });
      expect(typeof hello.data.ts).toBe('number');

      await humanPatch(host, 'main', [{ op: 'set_board_title', title: 'SSE 标题' }]);
      const change = await sse.waitFor((event) => event.event === 'change');
      expect(change.data.type).toBe('invalidate');
      expect(change.data.workspaceKey).toBe(ws.canonicalRoot);
      expect(change.data.board_id).toBe('main');

      // Events for a different board are filtered out.
      await host.request('POST', '/board', {
        body: { workspace: ws.canonicalRoot, action: 'create', title: '第二个', id: 'other', sessionId: 'sess_main' },
      });
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(sse.events.some((event) => event.event === 'change' && event.data?.board_id === 'other')).toBe(false);
    } finally {
      await sse.close();
    }
    // Server stays healthy after the SSE client disconnects.
    const after = await host.request('GET', '/board', {
      workspace: ws.canonicalRoot,
      sessionId: 'sess_main',
    });
    expect(after.status).toBe(200);
    expect(after.json.ok).toBe(true);
  });
});

describe('host HTTP: assign / ticket / notes / undo / acl / files / sessions', () => {
  it('POST /assign builds references, issues a ticket, composes a message, and delivers to the target session', async () => {
    await createBoardViaHttp(host, { id: 'main', title: '发布流程' });
    const added = await humanPatch(host, 'main', [
      {
        op: 'add_node',
        node: { id: 'prework', title: '预研', kind: 'step', body: '## 预研\n\n第一行\n第二行' },
        layout: { x: 0, y: 0 },
      },
    ]);
    expect(added.json.ok).toBe(true);

    const draft = await host.request('POST', '/assign', {
      body: {
        workspace: ws.canonicalRoot,
        sessionId: 'sess_main',
        board_id: 'main',
        target_session: 'sess_other',
        references: [{ kind: 'node', node_id: 'prework' }],
        instruction: '请把预研结论补全',
        deliver: 'draft',
        review_mode: 'preview_then_accept',
        allowed_capabilities: ['content.write'],
      },
    });
    expect(draft.status).toBe(200);
    expect(draft.json.ok).toBe(true);
    const draftResult = draft.json.result;
    expect(draftResult.ok).toBe(true);
    expect(draftResult.ticket.ticket_id).toMatch(/^tkt_/);
    expect(draftResult.ticket.target_session).toBe('sess_other');
    expect(draftResult.ticket.board_id).toBe('main');
    expect(draftResult.ticket.review_mode).toBe('preview_then_accept');
    expect(draftResult.ticket.allowed_capabilities).toEqual(['content.write']);
    expect(draftResult.ticket.targets).toEqual([{ kind: 'node', node_id: 'prework' }]);
    expect(draftResult.token_text).toContain('@node:prework');
    expect(draftResult.message).toContain(draftResult.ticket.ticket_id);
    expect(draftResult.message).toContain('@node:prework');
    expect(draftResult.message).toContain('请把预研结论补全');
    expect(draftResult.delivered).toBe(false);
    expect(host.prompts).toHaveLength(0);

    const sent = await host.request('POST', '/assign', {
      body: {
        workspace: ws.canonicalRoot,
        sessionId: 'sess_main',
        board_id: 'main',
        target_session: 'sess_other',
        references: [{ kind: 'node', node_id: 'prework' }],
        instruction: '请补全第二行',
        deliver: 'send',
      },
    });
    expect(sent.status).toBe(200);
    expect(sent.json.ok).toBe(true);
    expect(sent.json.result.delivered).toBe(true);
    expect(host.prompts).toHaveLength(1);
    const prompt = host.prompts[0];
    expect(prompt.sessionId).toBe('sess_other');
    expect(prompt.mode).toBe('queue');
    expect(typeof prompt.requestId).toBe('string');
    expect(prompt.requestId.length).toBeGreaterThan(8);
    expect(prompt.content).toHaveLength(1);
    expect(prompt.content[0].type).toBe('text');
    expect(prompt.content[0].text).toContain(sent.json.result.ticket.ticket_id);
    expect(prompt.content[0].text).toContain('请补全第二行');

    // A second delivery gets a fresh requestId.
    const sentAgain = await host.request('POST', '/assign', {
      body: {
        workspace: ws.canonicalRoot,
        sessionId: 'sess_main',
        board_id: 'main',
        target_session: 'sess_other',
        references: [{ kind: 'node', node_id: 'prework' }],
        instruction: '再补一次',
        deliver: 'send',
      },
    });
    expect(sentAgain.json.ok).toBe(true);
    expect(host.prompts).toHaveLength(2);
    expect(host.prompts[1].requestId).not.toBe(prompt.requestId);

    // Ticket revoke.
    const ticketId = draftResult.ticket.ticket_id as string;
    const revoked = await host.request('POST', '/ticket/revoke', {
      body: { workspace: ws.canonicalRoot, ticket_id: ticketId },
    });
    expect(revoked.status).toBe(200);
    expect(revoked.json.ok).toBe(true);
    const revokedAgain = await host.request('POST', '/ticket/revoke', {
      body: { workspace: ws.canonicalRoot, ticket_id: ticketId },
    });
    expect(revokedAgain.json.ok).toBe(false);
    expect(revokedAgain.json.error.code).toBe('TICKET_REVOKED');

    // Validation errors.
    const badDeliver = await host.request('POST', '/assign', {
      body: {
        workspace: ws.canonicalRoot,
        sessionId: 'sess_main',
        board_id: 'main',
        target_session: 'sess_other',
        references: [{ kind: 'node', node_id: 'prework' }],
        instruction: 'x',
        deliver: 'teleport',
      },
    });
    expect(badDeliver.status).toBe(400);
    const noRefs = await host.request('POST', '/assign', {
      body: {
        workspace: ws.canonicalRoot,
        sessionId: 'sess_main',
        board_id: 'main',
        target_session: 'sess_other',
        references: [],
        instruction: 'x',
        deliver: 'draft',
      },
    });
    expect(noRefs.status).toBe(400);
    expect(noRefs.json.error.code).toBe('MISSING_REFERENCES');
  });

  it('assign with include_image attaches an image content part for a node_image reference', async () => {
    await createBoardViaHttp(host, { id: 'main' });
    const assetsDir = path.join(ws.root, 'assets');
    await fsp.mkdir(assetsDir, { recursive: true });
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7, 6]);
    await fsp.writeFile(path.join(assetsDir, 'fig1.png'), png);
    await humanPatch(host, 'main', [
      { op: 'add_node', node: { id: 'prework', title: '预研', kind: 'step', body: '正文' } },
      {
        op: 'attach_artifact',
        node_id: 'prework',
        output: { id: 'fig1', path: 'assets/fig1.png', caption: '关键图表' },
      },
    ]);
    const response = await host.request('POST', '/assign', {
      body: {
        workspace: ws.canonicalRoot,
        sessionId: 'sess_main',
        board_id: 'main',
        target_session: 'sess_other',
        references: [{ kind: 'node_image', node_id: 'prework', output_id: 'fig1' }],
        instruction: '请基于这张图优化排版',
        deliver: 'send',
        include_image: true,
      },
    });
    expect(response.status).toBe(200);
    expect(response.json.ok).toBe(true);
    expect(response.json.result.delivered).toBe(true);
    expect(host.prompts).toHaveLength(1);
    const parts = host.prompts[0].content;
    expect(parts.length).toBeGreaterThanOrEqual(2);
    expect(parts[0].type).toBe('text');
    const imagePart = parts.find((part: any) => part.type === 'image');
    expect(imagePart).toBeTruthy();
    expect(imagePart.mediaType).toBe('image/png');
    expect(imagePart.name).toBe('fig1.png');
    expect(Buffer.from(imagePart.data, 'base64').equals(png)).toBe(true);
  });

  it('handles notes, undo, acl, files and sessions routes', async () => {
    await createBoardViaHttp(host, { id: 'main' });
    await humanPatch(host, 'main', [
      { op: 'add_node', node: { id: 'prework', title: '预研', kind: 'step', body: '正文' } },
    ]);

    const note = await host.request('POST', '/note', {
      body: {
        workspace: ws.canonicalRoot,
        board_id: 'main',
        node_id: 'prework',
        text: '看起来不错',
        kind: 'review',
        verdict: 'pass',
        sessionId: 'sess_main',
      },
    });
    expect(note.status).toBe(200);
    expect(note.json.ok).toBe(true);
    expect(note.json.note).toMatchObject({ node_id: 'prework', kind: 'review', verdict: 'pass', text: '看起来不错' });
    const nodeRes = await host.request(
      'GET',
      `/node?workspace=${encodeURIComponent(ws.canonicalRoot)}&board=main&node=prework&sessionId=sess_main`,
    );
    expect(nodeRes.json.detail.notes).toHaveLength(1);
    expect(nodeRes.json.detail.notes[0].author.kind).toBe('human');

    // Undo the last graph change (add_node).
    const undo = await host.request('POST', '/undo', {
      body: { workspace: ws.canonicalRoot, board_id: 'main', direction: 'undo', sessionId: 'sess_main' },
    });
    expect(undo.status).toBe(200);
    expect(undo.json.ok).toBe(true);
    expect(undo.json.result.ok).toBe(true);
    const boardAfterUndo = await host.request('GET', '/board', {
      workspace: ws.canonicalRoot,
      sessionId: 'sess_main',
    });
    expect(boardAfterUndo.json.snapshot.nodes).toEqual([]);
    const redo = await host.request('POST', '/undo', {
      body: { workspace: ws.canonicalRoot, board_id: 'main', direction: 'redo', sessionId: 'sess_main' },
    });
    expect(redo.json.ok).toBe(true);
    const boardAfterRedo = await host.request('GET', '/board', {
      workspace: ws.canonicalRoot,
      sessionId: 'sess_main',
    });
    expect(boardAfterRedo.json.snapshot.nodes.map((n: any) => n.id)).toEqual(['prework']);

    // ACL update.
    const acl = await host.request('POST', '/acl', {
      body: {
        workspace: ws.canonicalRoot,
        board_id: 'main',
        acl: { schema_version: 1, mode: 'strict', sessions: {}, auto_grants: [] },
        sessionId: 'sess_main',
      },
    });
    expect(acl.status).toBe(200);
    expect(acl.json.ok).toBe(true);
    const boardStrict = await host.request('GET', '/board', {
      workspace: ws.canonicalRoot,
      sessionId: 'sess_main',
    });
    expect(boardStrict.json.snapshot.acl_mode).toBe('strict');

    // Files listing scans workspace markdown.
    await fsp.mkdir(path.join(ws.root, 'docs'), { recursive: true });
    await fsp.writeFile(path.join(ws.root, 'docs', 'spec.md'), '# 规格\n\n内容\n');
    const files = await host.request(
      'GET',
      `/files?workspace=${encodeURIComponent(ws.canonicalRoot)}&sessionId=sess_main`,
    );
    expect(files.status).toBe(200);
    expect(files.json.ok).toBe(true);
    expect(files.json.files.some((file: any) => file.path === 'docs/spec.md')).toBe(true);

    // Sessions listing.
    const sessions = await host.request(
      'GET',
      `/sessions?workspace=${encodeURIComponent(ws.canonicalRoot)}&sessionId=sess_main`,
    );
    expect(sessions.status).toBe(200);
    expect(sessions.json.ok).toBe(true);
    const main = sessions.json.sessions.find((item: any) => item.sessionId === 'sess_main');
    expect(main).toMatchObject({ in_workspace: true, is_current: true, title: '主会话' });
    expect(sessions.json.sessions.some((item: any) => item.sessionId === 'sess_other')).toBe(true);
  });

  it('proposals can be created by an agent tool and decided through POST /proposal/decide', async () => {
    await createBoardViaHttp(host, { id: 'main' });
    await humanPatch(host, 'main', [
      { op: 'add_node', node: { id: 'prework', title: '预研', kind: 'step', body: '正文' } },
    ]);
    const propose = await runTool(
      host.tools,
      'canvas_propose',
      {
        board_id: 'main',
        reason: '想补充预研摘要',
        ops: [{ op: 'update_node', node_id: 'prework', patch: { summary: '新的摘要' } }],
      },
      toolExec('sess_other', ws.root, {}),
    );
    expect(propose.data.ok).toBe(true);
    expect(propose.data.proposal_id).toBeTruthy();
    const proposalId = propose.data.proposal_id as string;

    const decide = await host.request('POST', '/proposal/decide', {
      body: {
        workspace: ws.canonicalRoot,
        board_id: 'main',
        proposal_id: proposalId,
        decision: 'once',
        sessionId: 'sess_main',
      },
    });
    expect(decide.status).toBe(200);
    expect(decide.json.ok).toBe(true);
    expect(decide.json.result.ok).toBe(true);
    expect(decide.json.result.applied).toBe(true);
    const board = await host.request('GET', '/board', {
      workspace: ws.canonicalRoot,
      sessionId: 'sess_main',
    });
    const node = board.json.snapshot.nodes.find((item: any) => item.id === 'prework');
    expect(node.summary).toBe('新的摘要');
  });
});
