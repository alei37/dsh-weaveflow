import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { API_PREFIX } from '../../packages/core/src/index';
import {
  sha256Hex,
  validateSvgContent,
  validateSvgPath,
} from '../../packages/host/src/svg-asset';
import {
  createBoardViaHttp,
  createFakeHost,
  humanPatch,
  makeTempWorkspace,
  type FakeHost,
} from './host-helpers';

const SVG_OLD =
  '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20" fill="#3366ff"/></svg>';
const SVG_NEW =
  '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><circle cx="12" cy="12" r="10" fill="#ff6600"/></svg>';

let ws: { root: string; canonicalRoot: string; cleanup: () => Promise<void> };
let host: FakeHost;
let extraDirs: string[] = [];

function wsPath(rel: string): string {
  return path.join(ws.canonicalRoot, rel);
}

async function writeWsFile(rel: string, content: string | Buffer): Promise<void> {
  const abs = wsPath(rel);
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  await fsp.writeFile(abs, content);
}

async function readWsFile(rel: string): Promise<string> {
  return fsp.readFile(wsPath(rel), 'utf8');
}

function svgQuery(rel: string, extra = ''): string {
  return `/asset/svg?workspace=${encodeURIComponent(ws.canonicalRoot)}&path=${encodeURIComponent(rel)}${extra}`;
}

async function backupFiles(): Promise<string[]> {
  const dir = wsPath('.dsh-canvas/trash/svg-backups');
  try {
    return (await fsp.readdir(dir)).sort();
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return [];
    throw error;
  }
}

function sha(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

describe('host HTTP: SVG asset read/write API', () => {
  beforeEach(async () => {
    extraDirs = [];
    ws = await makeTempWorkspace();
    host = await createFakeHost({
      root: ws.root,
      sessions: [
        { sessionId: 'sess_main', cwd: ws.root, title: '主会话' },
        { sessionId: 'sess_other', cwd: ws.root, title: '协作会话' },
      ],
    });
  });

  afterEach(async () => {
    await host.dispose();
    await ws.cleanup();
    for (const dir of extraDirs) {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('GET returns normalized path, content, size, mtime and sha256 hash', async () => {
    await writeWsFile('assets/figure.svg', SVG_OLD);
    const stat = await fsp.stat(wsPath('assets/figure.svg'));

    const res = await host.request('GET', svgQuery('./assets/figure.svg'));
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/json');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.json).toMatchObject({
      ok: true,
      workspace: ws.canonicalRoot,
      path: 'assets/figure.svg',
      content: SVG_OLD,
      size: Buffer.byteLength(SVG_OLD, 'utf8'),
      hash: sha(SVG_OLD),
    });
    expect(typeof res.json.mtime).toBe('number');
    expect(Math.abs(res.json.mtime - stat.mtimeMs)).toBeLessThan(1000);

    // sessionId-only resolution + lexical normalization (`assets//./figure.svg`).
    const bySession = await host.request(
      'GET',
      `/asset/svg?sessionId=sess_main&path=${encodeURIComponent('assets//./figure.svg')}`,
    );
    expect(bySession.status).toBe(200);
    expect(bySession.json).toMatchObject({
      ok: true,
      workspace: ws.canonicalRoot,
      path: 'assets/figure.svg',
      content: SVG_OLD,
      hash: sha(SVG_OLD),
    });

    // missing path parameter / missing workspace.
    const noPath = await host.request('GET', `/asset/svg?workspace=${encodeURIComponent(ws.canonicalRoot)}`);
    expect(noPath.status).toBe(400);
    expect(noPath.json.error.code).toBe('MISSING_PATH');
    const noWorkspace = await host.request('GET', '/asset/svg?path=assets/figure.svg');
    expect(noWorkspace.status).toBe(400);
    expect(noWorkspace.json.error.code).toBe('MISSING_WORKSPACE');
  });

  it('POST with matching expected_hash updates the file and snapshots old bytes into backups', async () => {
    await writeWsFile('assets/figure.svg', SVG_OLD);
    const oldHash = sha(SVG_OLD);

    const res = await host.request('POST', '/asset/svg', {
      body: {
        workspace: ws.canonicalRoot,
        path: 'assets/figure.svg',
        content: SVG_NEW,
        // Case-insensitive hex accepted.
        expected_hash: oldHash.toUpperCase(),
        sessionId: 'sess_main',
      },
    });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({
      ok: true,
      workspace: ws.canonicalRoot,
      path: 'assets/figure.svg',
      hash: sha(SVG_NEW),
      size: Buffer.byteLength(SVG_NEW, 'utf8'),
    });
    expect(typeof res.json.mtime).toBe('number');
    expect(res.json.backup).toMatch(
      /^\.dsh-canvas\/trash\/svg-backups\/figure-\d{8}-\d{6}-[0-9a-f]{8}\.svg$/,
    );
    expect(await readWsFile('assets/figure.svg')).toBe(SVG_NEW);

    const backups = await backupFiles();
    expect(backups).toHaveLength(1);
    expect(res.json.backup).toBe(`.dsh-canvas/trash/svg-backups/${backups[0]}`);
    const backupContent = await readWsFile(res.json.backup);
    expect(backupContent).toBe(SVG_OLD);
    expect(sha(backupContent)).toBe(oldHash);

    // GET reflects the update and matches the file on disk.
    const getAfter = await host.request('GET', svgQuery('assets/figure.svg'));
    expect(getAfter.status).toBe(200);
    expect(getAfter.json.content).toBe(SVG_NEW);
    expect(getAfter.json.hash).toBe(res.json.hash);
    expect(getAfter.json.size).toBe(res.json.size);
    expect(getAfter.json.mtime).toBe(res.json.mtime);

    // Atomic write leaves no tmp files behind.
    expect(await fsp.readdir(wsPath('assets'))).toEqual(['figure.svg']);

    // Old content recoverable from the backup: restore it and GET returns it.
    await writeWsFile('assets/figure.svg', backupContent);
    const restored = await host.request('GET', svgQuery('assets/figure.svg'));
    expect(restored.status).toBe(200);
    expect(restored.json.content).toBe(SVG_OLD);
    expect(restored.json.hash).toBe(oldHash);

    // Overwrite without expected_hash also snapshots the previous version and
    // uses a fresh unique backup name.
    const second = await host.request('POST', '/asset/svg', {
      body: {
        workspace: ws.canonicalRoot,
        path: 'assets/figure.svg',
        content: SVG_NEW,
        sessionId: 'sess_main',
      },
    });
    expect(second.status).toBe(200);
    expect(second.json.ok).toBe(true);
    expect(second.json.backup).toMatch(
      /^\.dsh-canvas\/trash\/svg-backups\/figure-\d{8}-\d{6}-[0-9a-f]{8}(?:-\d+)?\.svg$/,
    );
    expect(second.json.backup).not.toBe(res.json.backup);
    const backupsAfter = await backupFiles();
    expect(backupsAfter).toHaveLength(2);
    expect(await readWsFile(second.json.backup)).toBe(SVG_OLD);
  });

  it('POST with stale expected_hash returns 409 SVG_CONFLICT without writing or backing up', async () => {
    await writeWsFile('assets/figure.svg', SVG_OLD);
    const stat = await fsp.stat(wsPath('assets/figure.svg'));

    const conflict = await host.request('POST', '/asset/svg', {
      body: {
        workspace: ws.canonicalRoot,
        path: 'assets/figure.svg',
        content: SVG_NEW,
        expected_hash: 'f'.repeat(64),
        sessionId: 'sess_main',
      },
    });
    expect(conflict.status).toBe(409);
    expect(conflict.json.ok).toBe(false);
    expect(conflict.json.error.code).toBe('SVG_CONFLICT');
    expect(conflict.json.error.details).toMatchObject({
      current_hash: sha(SVG_OLD),
      size: Buffer.byteLength(SVG_OLD, 'utf8'),
    });
    expect(typeof conflict.json.error.details.mtime).toBe('number');
    expect(Math.abs(conflict.json.error.details.mtime - stat.mtimeMs)).toBeLessThan(1000);
    expect(await readWsFile('assets/figure.svg')).toBe(SVG_OLD);
    expect(await backupFiles()).toEqual([]);
    expect(await fsp.readdir(wsPath('assets'))).toEqual(['figure.svg']);

    // expected_hash against a missing file also conflicts (never creates).
    const missing = await host.request('POST', '/asset/svg', {
      body: {
        workspace: ws.canonicalRoot,
        path: 'assets/new.svg',
        content: SVG_NEW,
        expected_hash: sha(SVG_OLD),
        sessionId: 'sess_main',
      },
    });
    expect(missing.status).toBe(409);
    expect(missing.json.error.code).toBe('SVG_CONFLICT');
    expect(missing.json.error.details).toEqual({ current_hash: null, size: null, mtime: null });
    await expect(fsp.stat(wsPath('assets/new.svg'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await backupFiles()).toEqual([]);
  });

  it('POST rejects invalid or unsafe SVG content with 400 SVG_INVALID and leaves the file untouched', async () => {
    await writeWsFile('assets/figure.svg', SVG_OLD);
    const oldHash = sha(SVG_OLD);

    const invalidCases: [string, unknown, RegExp][] = [
      ['empty', '   ', /为空/],
      ['non-string', 123, /字符串/],
      ['no svg root', '<div><rect/></div>', /根元素/],
      ['plain text', 'plain text', /根元素|文本/],
      ['mismatched tags', '<svg><g><rect></g></svg>', /不匹配|未闭合/],
      ['unclosed tag', '<svg><rect></svg>', /未闭合|不匹配/],
      ['script tag', '<svg><script>alert(1)</script></svg>', /script/i],
      ['uppercase script', '<svg><SCRIPT>alert(1)</SCRIPT></svg>', /script/i],
      ['inline onclick', '<svg><rect onclick="x()"/></svg>', /内联事件属性/],
      ['inline onload', '<svg onload="x()"></svg>', /内联事件属性/],
      ['camelCase event attr', '<svg><rect onMouseOver="x()"/></svg>', /内联事件属性/],
      ['javascript href', '<svg><a href="javascript:alert(1)"><rect/></a></svg>', /javascript/i],
      [
        'entity-encoded javascript href',
        '<svg><a xlink:href="JaVa&#x09;ScRiPt:alert(1)"><rect/></a></svg>',
        /javascript/i,
      ],
      ['javascript url in style', '<svg><rect style="fill:url(javascript:alert(1))"/></svg>', /javascript/i],
      [
        'entity declaration',
        '<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg>&xxe;</svg>',
        /实体|ENTITY/i,
      ],
      ['external doctype', '<!DOCTYPE svg SYSTEM "http://evil.example/x.dtd"><svg/>', /DTD|实体|SYSTEM/i],
      ['multiple roots', '<svg/><svg/>', /一个根元素/],
      ['trailing text', '<svg/>oops', /文本/],
      ['unclosed comment', '<svg><!-- oops</svg>', /注释/],
      ['unclosed attribute quote', '<svg><rect width="10></rect></svg>', /引号|不允许出现/],
      ['oversized content', `<svg>${'a'.repeat(3 * 1024 * 1024)}</svg>`, /过大/],
    ];

    for (const [label, content, pattern] of invalidCases) {
      const res = await host.request('POST', '/asset/svg', {
        body: {
          workspace: ws.canonicalRoot,
          path: 'assets/figure.svg',
          content,
          expected_hash: oldHash,
          sessionId: 'sess_main',
        },
      });
      expect(res.status, label).toBe(400);
      expect(res.json.ok, label).toBe(false);
      expect(res.json.error.code, label).toBe('SVG_INVALID');
      expect(res.json.error.message, label).toMatch(pattern);
      expect(await readWsFile('assets/figure.svg'), label).toBe(SVG_OLD);
    }
    expect(await backupFiles()).toEqual([]);
    expect(await fsp.readdir(wsPath('assets'))).toEqual(['figure.svg']);

    // Sanity: comments, CDATA, PI, doctype, self-closing tags and entity text
    // are all accepted.
    const rich = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!-- figure -->',
      '<!DOCTYPE svg>',
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">',
      '<style><![CDATA[ .a { fill: red; } ]]></style>',
      '<g id="layer"><rect data-note="onload is text" width="10" height="10"/></g>',
      '<text>Hello &amp; world</text>',
      '</svg>',
    ].join('\n');
    const ok = await host.request('POST', '/asset/svg', {
      body: {
        workspace: ws.canonicalRoot,
        path: 'assets/rich.svg',
        content: rich,
        sessionId: 'sess_main',
      },
    });
    expect(ok.status).toBe(200);
    expect(ok.json.ok).toBe(true);
    expect(ok.json.backup).toBeUndefined();
    expect(await readWsFile('assets/rich.svg')).toBe(rich);
  });

  it('GET/POST enforce path, extension, symlink and workspace containment', async () => {
    await writeWsFile('assets/figure.svg', SVG_OLD);
    await writeWsFile('assets/notes.txt', 'secret text');

    const outsideDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'weaveflow-svg-outside-'));
    extraDirs.push(outsideDir);
    const outsideSvg = path.join(outsideDir, 'secret.svg');
    await fsp.writeFile(outsideSvg, SVG_OLD);

    const traversalFile = path.join(
      path.dirname(ws.canonicalRoot),
      `${path.basename(ws.canonicalRoot)}-outside.svg`,
    );
    await fsp.writeFile(traversalFile, SVG_OLD);
    extraDirs.push(traversalFile);

    await fsp.mkdir(wsPath('links'), { recursive: true });
    await fsp.symlink(outsideSvg, wsPath('links/escape.svg'));
    await fsp.symlink(outsideDir, wsPath('links/escape-dir'));
    await fsp.symlink(wsPath('assets/notes.txt'), wsPath('links/alias.svg'));

    // Workspace that exists on disk but belongs to no known session.
    const strangerDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'weaveflow-svg-stranger-'));
    extraDirs.push(strangerDir);
    await fsp.writeFile(path.join(strangerDir, 'a.svg'), SVG_OLD);

    const getCases: [string, number, string][] = [
      ['/etc/passwd.svg', 403, 'ASSET_FORBIDDEN'],
      [path.join(outsideDir, 'secret.svg'), 403, 'ASSET_FORBIDDEN'],
      ['../escape.svg', 403, 'ASSET_FORBIDDEN'],
      ['assets/../assets/figure.svg', 403, 'ASSET_FORBIDDEN'],
      ['assets/notes.txt', 403, 'ASSET_FORBIDDEN'],
      ['assets/nope.svg', 404, 'ASSET_NOT_FOUND'],
      ['links/escape.svg', 403, 'ASSET_FORBIDDEN'],
      ['links/alias.svg', 403, 'ASSET_FORBIDDEN'],
      ['links/escape-dir/secret.svg', 403, 'ASSET_FORBIDDEN'],
    ];
    for (const [rel, status, code] of getCases) {
      const res = await host.request('GET', svgQuery(rel));
      expect(res.status, `GET ${rel}`).toBe(status);
      expect(res.json?.error?.code, `GET ${rel}`).toBe(code);
    }

    const nul = await host.request(
      'GET',
      `/asset/svg?workspace=${encodeURIComponent(ws.canonicalRoot)}&path=${encodeURIComponent('assets/a\0.svg')}`,
    );
    expect(nul.status).toBe(400);
    expect(nul.json.error.code).toBe('INVALID_PATH');

    const stranger = await host.request(
      'GET',
      `/asset/svg?workspace=${encodeURIComponent(strangerDir)}&path=${encodeURIComponent('a.svg')}`,
    );
    expect(stranger.status).toBe(403);
    expect(stranger.json.error.code).toBe('WORKSPACE_NOT_ALLOWED');

    const postCases: [string, number, string][] = [
      [path.join(outsideDir, 'secret.svg'), 403, 'ASSET_FORBIDDEN'],
      ['../escape.svg', 403, 'ASSET_FORBIDDEN'],
      ['assets/notes.txt', 403, 'ASSET_FORBIDDEN'],
      ['links/escape.svg', 403, 'ASSET_FORBIDDEN'],
      ['links/alias.svg', 403, 'ASSET_FORBIDDEN'],
      ['links/escape-dir/new.svg', 403, 'ASSET_FORBIDDEN'],
      ['missing-dir/new.svg', 400, 'INVALID_PATH'],
    ];
    for (const [rel, status, code] of postCases) {
      const res = await host.request('POST', '/asset/svg', {
        body: {
          workspace: ws.canonicalRoot,
          path: rel,
          content: SVG_NEW,
          sessionId: 'sess_main',
        },
      });
      expect(res.status, `POST ${rel}`).toBe(status);
      expect(res.json.error.code, `POST ${rel}`).toBe(code);
    }

    // Nothing leaked outside or was created through an escaped parent.
    expect(await fsp.readFile(outsideSvg, 'utf8')).toBe(SVG_OLD);
    expect(await fsp.readFile(traversalFile, 'utf8')).toBe(SVG_OLD);
    expect(await readWsFile('assets/notes.txt')).toBe('secret text');
    await expect(fsp.stat(wsPath('links/escape-dir/new.svg'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(fsp.stat(wsPath('missing-dir'))).rejects.toMatchObject({ code: 'ENOENT' });

    const strangerPost = await host.request('POST', '/asset/svg', {
      body: { workspace: strangerDir, path: 'a.svg', content: SVG_NEW },
    });
    expect(strangerPost.status).toBe(403);
    expect(strangerPost.json.error.code).toBe('WORKSPACE_NOT_ALLOWED');
    expect(await fsp.readFile(path.join(strangerDir, 'a.svg'), 'utf8')).toBe(SVG_OLD);
  });

  it('POST save-as-new creates a new SVG (no backup) and GET returns it', async () => {
    await fsp.mkdir(wsPath('assets'), { recursive: true });
    const res = await host.request('POST', '/asset/svg', {
      body: {
        workspace: ws.canonicalRoot,
        path: './assets/new.svg',
        content: SVG_NEW,
        sessionId: 'sess_main',
      },
    });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({
      ok: true,
      workspace: ws.canonicalRoot,
      path: 'assets/new.svg',
      hash: sha(SVG_NEW),
      size: Buffer.byteLength(SVG_NEW, 'utf8'),
    });
    expect(typeof res.json.mtime).toBe('number');
    expect('backup' in res.json).toBe(false);
    expect(await readWsFile('assets/new.svg')).toBe(SVG_NEW);
    expect(await backupFiles()).toEqual([]);

    const get = await host.request('GET', svgQuery('assets/new.svg'));
    expect(get.status).toBe(200);
    expect(get.json.content).toBe(SVG_NEW);
    expect(get.json.hash).toBe(res.json.hash);
    expect(get.json.size).toBe(res.json.size);

    // A root-level save-as-new also works (parent is the workspace root).
    const rootLevel = await host.request('POST', '/asset/svg', {
      body: { workspace: ws.canonicalRoot, path: 'root.svg', content: SVG_NEW, sessionId: 'sess_main' },
    });
    expect(rootLevel.status).toBe(200);
    expect(await readWsFile('root.svg')).toBe(SVG_NEW);
  });

  it('POST refreshes the referencing node output mtime and broadcasts an SSE invalidate', async () => {
    const boardId = await createBoardViaHttp(host, { id: 'main', title: 'SVG 工作台' });
    expect(boardId).toBe('main');

    await writeWsFile('assets/figure.svg', SVG_OLD);
    const oldTime = new Date(Date.now() - 60_000);
    await fsp.utimes(wsPath('assets/figure.svg'), oldTime, oldTime);
    const oldStat = await fsp.stat(wsPath('assets/figure.svg'));

    const added = await humanPatch(host, 'main', [
      {
        op: 'add_node',
        node: { id: 'figure', title: '图表', kind: 'step', body: '# 图表\n' },
      },
    ]);
    expect(added.status).toBe(200);
    expect(added.json.ok).toBe(true);

    // Reference the SVG from the node's output front matter.
    const nodeMd = [
      '---',
      'id: figure',
      'title: 图表',
      'status: pending',
      'outputs:',
      '  - path: assets/figure.svg',
      '    caption: 主图',
      '---',
      '',
      '# 图表',
      '',
    ].join('\n');
    await writeWsFile('workflows/main/nodes/figure.md', nodeMd);

    const beforeBoard = await host.request('GET', '/board', {
      workspace: ws.canonicalRoot,
      sessionId: 'sess_main',
    });
    expect(beforeBoard.status).toBe(200);
    const beforeNode = beforeBoard.json.snapshot.nodes.find((item: any) => item.id === 'figure');
    expect(beforeNode).toBeTruthy();
    const beforeOutput = beforeNode.outputs.find((item: any) => item.path === 'assets/figure.svg');
    expect(beforeOutput).toBeTruthy();
    expect(beforeOutput.exists).toBe(true);
    expect(Math.abs(beforeOutput.mtime - oldStat.mtimeMs)).toBeLessThan(1);

    const sse = host.openSse('/events', {
      workspace: ws.canonicalRoot,
      sessionId: 'sess_main',
      board: 'main',
    });
    const waitForSvgEvents = async (count: number): Promise<any> => {
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        const matched = sse.events.filter(
          (event) =>
            event.event === 'change' &&
            event.data?.reason === 'svg-asset-updated' &&
            event.data?.board_id === 'main',
        );
        if (matched.length >= count) return matched[count - 1];
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error(
        `timeout waiting for ${count} svg-asset-updated events (saw ${JSON.stringify(
          sse.events.map((event) => ({ event: event.event, reason: event.data?.reason })),
        )})`,
      );
    };
    try {
      const hello = await sse.waitFor((event) => event.event === 'hello');
      expect(hello.data).toMatchObject({
        type: 'hello',
        workspaceKey: ws.canonicalRoot,
        board_id: 'main',
      });

      // 1) board_id without node_id: the referencing node is found via outputs[].path.
      const update = await host.request('POST', '/asset/svg', {
        body: {
          workspace: ws.canonicalRoot,
          path: 'assets/figure.svg',
          content: SVG_NEW,
          expected_hash: sha(SVG_OLD),
          board_id: 'main',
          sessionId: 'sess_main',
        },
      });
      expect(update.status).toBe(200);
      expect(update.json.ok).toBe(true);
      expect(update.json.backup).toBeTruthy();

      const event = await waitForSvgEvents(1);
      expect(event.data).toMatchObject({
        type: 'invalidate',
        workspaceKey: ws.canonicalRoot,
        board_id: 'main',
        reason: 'svg-asset-updated',
      });
      expect(typeof event.data.ts).toBe('number');

      const newStat = await fsp.stat(wsPath('assets/figure.svg'));
      const afterBoard = await host.request('GET', '/board', {
        workspace: ws.canonicalRoot,
        sessionId: 'sess_main',
      });
      expect(afterBoard.status).toBe(200);
      const afterNode = afterBoard.json.snapshot.nodes.find((item: any) => item.id === 'figure');
      const afterOutput = afterNode.outputs.find((item: any) => item.path === 'assets/figure.svg');
      expect(afterOutput.exists).toBe(true);
      expect(afterOutput.mtime).toBeGreaterThan(beforeOutput.mtime);
      expect(Math.abs(afterOutput.mtime - newStat.mtimeMs)).toBeLessThan(1);
      expect(afterNode.cover?.path).toBe('assets/figure.svg');
      expect(afterNode.cover?.mtime).toBe(afterOutput.mtime);

      // The existing thumbnail proxy now serves the updated bytes.
      const asset = await host.request(
        'GET',
        `/asset?workspace=${encodeURIComponent(ws.canonicalRoot)}&path=${encodeURIComponent('assets/figure.svg')}`,
      );
      expect(asset.status).toBe(200);
      expect(asset.text).toBe(SVG_NEW);

      // 2) board_id + node_id refreshes the explicitly selected node too.
      const past = new Date(Date.now() - 30_000);
      await fsp.utimes(wsPath('assets/figure.svg'), past, past);
      const update2 = await host.request('POST', '/asset/svg', {
        body: {
          workspace: ws.canonicalRoot,
          path: 'assets/figure.svg',
          content: SVG_OLD,
          expected_hash: update.json.hash,
          board_id: 'main',
          node_id: 'figure',
          sessionId: 'sess_main',
        },
      });
      expect(update2.status).toBe(200);
      expect(update2.json.ok).toBe(true);
      expect(update2.json.backup).toBeTruthy();
      await waitForSvgEvents(2);

      const restoredStat = await fsp.stat(wsPath('assets/figure.svg'));
      const boardAfter2 = await host.request('GET', '/board', {
        workspace: ws.canonicalRoot,
        sessionId: 'sess_main',
      });
      const nodeAfter2 = boardAfter2.json.snapshot.nodes.find((item: any) => item.id === 'figure');
      const outputAfter2 = nodeAfter2.outputs.find((item: any) => item.path === 'assets/figure.svg');
      expect(outputAfter2.mtime).toBeGreaterThan(beforeOutput.mtime);
      expect(Math.abs(outputAfter2.mtime - restoredStat.mtimeMs)).toBeLessThan(1);
    } finally {
      await sse.close();
    }
  });

  it('POST still succeeds when board_id cannot be resolved (refresh failure is contained)', async () => {
    await fsp.mkdir(wsPath('assets'), { recursive: true });
    const res = await host.request('POST', '/asset/svg', {
      body: {
        workspace: ws.canonicalRoot,
        path: 'assets/standalone.svg',
        content: SVG_NEW,
        board_id: 'ghost',
        node_id: 'ghost-node',
        sessionId: 'sess_main',
      },
    });
    expect(res.status).toBe(200);
    expect(res.json.ok).toBe(true);
    expect(res.json.backup).toBeUndefined();
    expect(await readWsFile('assets/standalone.svg')).toBe(SVG_NEW);
  });
});

describe('svg-asset validators (pure)', () => {
  it('validateSvgPath normalizes relative paths and rejects unsafe inputs', () => {
    expect(validateSvgPath('  assets//sub/./plot.SVG  ')).toEqual({
      ok: true,
      path: 'assets/sub/plot.SVG',
    });
    expect(validateSvgPath('')).toMatchObject({ ok: false, status: 400, code: 'MISSING_PATH' });
    expect(validateSvgPath('a\0.svg')).toMatchObject({ ok: false, status: 400, code: 'INVALID_PATH' });
    expect(validateSvgPath('/etc/x.svg')).toMatchObject({ ok: false, status: 403, code: 'ASSET_FORBIDDEN' });
    expect(validateSvgPath('C:\\tmp\\x.svg')).toMatchObject({
      ok: false,
      status: 403,
      code: 'ASSET_FORBIDDEN',
    });
    expect(validateSvgPath('../x.svg')).toMatchObject({ ok: false, status: 403, code: 'ASSET_FORBIDDEN' });
    expect(validateSvgPath('a/../b.svg')).toMatchObject({ ok: false, status: 403, code: 'ASSET_FORBIDDEN' });
    expect(validateSvgPath('assets/notes.txt')).toMatchObject({
      ok: false,
      status: 403,
      code: 'ASSET_FORBIDDEN',
    });
    expect(validateSvgPath('assets/a.svg/')).toMatchObject({
      ok: false,
      status: 403,
      code: 'ASSET_FORBIDDEN',
    });
  });

  it('validateSvgContent accepts valid SVG and rejects active content', () => {
    expect(validateSvgContent(SVG_OLD)).toEqual({ ok: true });
    expect(
      validateSvgContent(
        '<?xml version="1.0"?><!-- c --><svg xmlns="http://www.w3.org/2000/svg"><g><rect x="0" y="0" data-x="a>b"/></g><style><![CDATA[ a { fill: red; } ]]></style><text>a &amp; b</text></svg>',
      ),
    ).toEqual({ ok: true });
    expect(validateSvgContent(null)).toMatchObject({ ok: false, message: expect.stringContaining('字符串') });
    const rejected = [
      '<SVG xmlns="http://www.w3.org/2000/svg"/>',
      '<svg><g></svg>',
      '<svg><rect></svg>',
      '<svg><!-- open',
      '<svg><script>x</script></svg>',
      '<svg><rect onClick="x()"/></svg>',
      '<svg><a href="javascript:alert(1)"/></svg>',
      '<svg><a href="&#106;avascript:alert(1)"/></svg>',
      '<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]><svg/>',
      '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd"><svg/>',
    ];
    for (const content of rejected) {
      expect(validateSvgContent(content).ok, content).toBe(false);
    }
    expect(sha256Hex('abc')).toBe(sha('abc'));
  });
});
