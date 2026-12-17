import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  createBoardViaHttp,
  createFakeHost,
  humanPatch,
  makeTempWorkspace,
  runTool,
  toolExec,
  type FakeHost,
} from './host-helpers';

let ws: { root: string; canonicalRoot: string; cleanup: () => Promise<void> };
let host: FakeHost;
let extraDirs: string[] = [];

const SESS_MAIN = 'sess_main';
const SESS_OTHER = 'sess_other';

async function setOpenAcl(boardId: string): Promise<void> {
  const response = await host.request('POST', '/acl', {
    body: {
      workspace: ws.canonicalRoot,
      board_id: boardId,
      acl: { schema_version: 1, mode: 'open', sessions: {}, auto_grants: [] },
      sessionId: SESS_MAIN,
    },
  });
  expect(response.status, response.text).toBe(200);
  expect(response.json.ok).toBe(true);
}

async function callTool(name: string, args: Record<string, unknown>, sessionId = SESS_OTHER): Promise<any> {
  const result = await runTool(host.tools, name, args, toolExec(sessionId, ws.root, {}));
  expect(result.data, result.value).toBeTruthy();
  return result.data;
}

beforeEach(async () => {
  extraDirs = [];
  ws = await makeTempWorkspace();
  host = await createFakeHost({
    root: ws.root,
    sessions: [
      { sessionId: SESS_MAIN, cwd: ws.root, title: '主会话' },
      { sessionId: SESS_OTHER, cwd: ws.root, title: '协作会话' },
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

/**
 * Seed board `main` with:
 *   - human add_node + update_node patches
 *   - human review note (POST /note)
 *   - session patch + session review note (agent tools as sess_other)
 *   - pending proposal from sess_other (must not show up as a change)
 */
async function seedBoard(): Promise<void> {
  await createBoardViaHttp(host, { title: '活动流', id: 'main' }, SESS_MAIN);
  await setOpenAcl('main');

  const add = await humanPatch(
    host,
    'main',
    [{ op: 'add_node', node: { id: 'prework', title: '预研', kind: 'step', body: '## 预研\n\n正文' } }],
    SESS_MAIN,
  );
  expect(add.status, JSON.stringify(add.json)).toBe(200);
  expect(add.json.ok).toBe(true);

  const update = await humanPatch(
    host,
    'main',
    [{ op: 'update_node', node_id: 'prework', patch: { summary: '已更新摘要' } }],
    SESS_MAIN,
  );
  expect(update.status, JSON.stringify(update.json)).toBe(200);
  expect(update.json.ok).toBe(true);

  // Human review note over HTTP.
  const humanNote = await host.request('POST', '/note', {
    body: {
      workspace: ws.canonicalRoot,
      board_id: 'main',
      node_id: 'prework',
      kind: 'review',
      verdict: 'pass',
      text: '看起来不错',
      sessionId: SESS_MAIN,
    },
  });
  expect(humanNote.status, humanNote.text).toBe(200);
  expect(humanNote.json.ok).toBe(true);

  // Session-authored change + note (agent tools as sess_other).
  const sessionPatch = await callTool('canvas_patch', {
    board_id: 'main',
    ops: [{ op: 'update_node', node_id: 'prework', patch: { summary: '协作会话更新' } }],
  });
  expect(sessionPatch.ok).toBe(true);

  const sessionNote = await callTool('canvas_note_append', {
    board_id: 'main',
    node_id: 'prework',
    kind: 'review',
    verdict: 'pass',
    text: '会话评审通过',
  });
  expect(sessionNote.ok).toBe(true);

  // Pending proposal from the other session: not part of the activity feed.
  const proposal = await callTool('canvas_propose', {
    board_id: 'main',
    reason: '调整摘要',
    ops: [{ op: 'update_node', node_id: 'prework', patch: { summary: '提议的新摘要' } }],
  });
  expect(proposal.ok).toBe(true);
  expect(proposal.proposal_id).toBeTruthy();
}

describe('host HTTP: GET /activity', () => {
  it('returns the merged newest-first feed with enriched actors and no raw file contents', async () => {
    await seedBoard();

    const response = await host.request('GET', '/activity?board=main&limit=20', {
      workspace: ws.canonicalRoot,
      sessionId: SESS_MAIN,
    });
    expect(response.status, response.text).toBe(200);
    const body = response.json;
    expect(body.ok).toBe(true);
    expect(body.board_id).toBe('main');
    expect(typeof body.rev).toBe('number');
    expect(Array.isArray(body.entries)).toBe(true);

    // rev mirrors the current board snapshot rev.
    const boardRes = await host.request('GET', '/board', {
      workspace: ws.canonicalRoot,
      sessionId: SESS_MAIN,
    });
    expect(body.rev).toBe(boardRes.json.snapshot.rev);

    // 2 human changes + 1 automation change + 1 session change + 2 notes;
    // the pending proposal adds nothing to the feed.
    expect(body.entries).toHaveLength(6);

    // Newest-first timestamps.
    for (let i = 1; i < body.entries.length; i += 1) {
      expect(body.entries[i - 1].ts >= body.entries[i].ts).toBe(true);
    }

    const changes = body.entries.filter((entry: any) => entry.kind === 'change');
    const notes = body.entries.filter((entry: any) => entry.kind === 'note');
    expect(changes).toHaveLength(4);
    expect(notes).toHaveLength(2);

    // Human add_node change.
    const addChange = changes.find(
      (entry: any) => entry.actor.kind === 'human' && Array.isArray(entry.ops) && entry.ops.includes('add_node'),
    );
    expect(addChange).toBeTruthy();
    expect(addChange).toMatchObject({ kind: 'change', source: 'patch', node_id: 'prework' });
    expect(typeof addChange.id).toBe('string');
    expect(typeof addChange.ts).toBe('string');
    expect(typeof addChange.summary).toBe('string');
    expect(addChange.summary.length).toBeGreaterThan(0);
    expect(addChange.node_ids).toContain('prework');
    expect(addChange.actor.kind).toBe('human');
    expect(addChange.actor).not.toHaveProperty('session_title');

    // Human update_node change.
    const humanUpdate = changes.find(
      (entry: any) =>
        entry.actor.kind === 'human' && Array.isArray(entry.ops) && entry.ops.includes('update_node'),
    );
    expect(humanUpdate).toBeTruthy();
    expect(humanUpdate.node_ids).toContain('prework');
    expect(humanUpdate.summary).toContain('prework');
    expect(humanUpdate.actor).not.toHaveProperty('session_title');

    // Session change actor gets session_title from the session list.
    const sessionChange = changes.find((entry: any) => entry.actor.kind === 'session');
    expect(sessionChange).toBeTruthy();
    expect(sessionChange.actor).toMatchObject({
      kind: 'session',
      session_id: SESS_OTHER,
      session_title: '协作会话',
    });
    expect(sessionChange.node_ids).toContain('prework');
    expect(sessionChange.source).toBe('patch');
    expect(sessionChange.ops).toContain('update_node');

    // Automation change (auto-readiness after add_node) stays a system actor.
    const automationChange = changes.find((entry: any) => entry.source === 'automation');
    expect(automationChange).toBeTruthy();
    expect(automationChange.actor).toMatchObject({ kind: 'system', name: 'automation' });
    expect(automationChange.actor).not.toHaveProperty('session_title');
    expect(automationChange.node_ids).toContain('prework');
    expect(automationChange.summary).toContain('自动');

    // Human note (POST /note).
    const humanNote = notes.find((entry: any) => entry.text === '看起来不错');
    expect(humanNote).toBeTruthy();
    expect(humanNote).toMatchObject({
      kind: 'note',
      note_kind: 'review',
      verdict: 'pass',
      text: '看起来不错',
      node_id: 'prework',
      node_ids: ['prework'],
    });
    expect(typeof humanNote.id).toBe('string');
    expect(typeof humanNote.ts).toBe('string');
    expect(typeof humanNote.summary).toBe('string');
    expect(humanNote.summary).toContain('评审');
    expect(humanNote.actor.kind).toBe('human');
    expect(humanNote.actor).not.toHaveProperty('session_title');

    // Session note (canvas_note_append as sess_other) gets session_title too.
    const sessionNote = notes.find((entry: any) => entry.actor.kind === 'session');
    expect(sessionNote).toBeTruthy();
    expect(sessionNote).toMatchObject({
      kind: 'note',
      note_kind: 'review',
      verdict: 'pass',
      text: '会话评审通过',
      node_id: 'prework',
    });
    expect(sessionNote.actor).toMatchObject({
      kind: 'session',
      session_id: SESS_OTHER,
      session_title: '协作会话',
    });

    // Raw without/after snapshots (and pending proposal text) never leak.
    for (const entry of body.entries) {
      expect(entry).not.toHaveProperty('before');
      expect(entry).not.toHaveProperty('after');
      expect(entry).not.toHaveProperty('changes');
    }
    const raw = JSON.stringify(body.entries);
    expect(raw).not.toContain('"before"');
    expect(raw).not.toContain('"after"');
    expect(raw).not.toContain('提议的新摘要');
  });

  it('honours limit (clamped), defaults to the default board and accepts board_id alias', async () => {
    await seedBoard();

    const full = await host.request('GET', '/activity?board=main&limit=20', {
      workspace: ws.canonicalRoot,
      sessionId: SESS_MAIN,
    });
    expect(full.status, full.text).toBe(200);
    expect(full.json.entries.length).toBeGreaterThan(1);

    // limit=1 → newest single entry.
    const limited = await host.request('GET', '/activity?board=main&limit=1', {
      workspace: ws.canonicalRoot,
      sessionId: SESS_MAIN,
    });
    expect(limited.status).toBe(200);
    expect(limited.json.entries).toHaveLength(1);
    expect(limited.json.entries[0]).toEqual(full.json.entries[0]);

    // Numeric limits are clamped to 1..100; junk falls back to the default (30).
    const clampedLow = await host.request('GET', '/activity?board=main&limit=0', {
      workspace: ws.canonicalRoot,
      sessionId: SESS_MAIN,
    });
    expect(clampedLow.status).toBe(200);
    expect(clampedLow.json.entries).toHaveLength(1);

    const clampedLowNegative = await host.request('GET', '/activity?board=main&limit=-7', {
      workspace: ws.canonicalRoot,
      sessionId: SESS_MAIN,
    });
    expect(clampedLowNegative.status).toBe(200);
    expect(clampedLowNegative.json.entries).toHaveLength(1);

    const clampedHigh = await host.request('GET', '/activity?board=main&limit=999', {
      workspace: ws.canonicalRoot,
      sessionId: SESS_MAIN,
    });
    expect(clampedHigh.status).toBe(200);
    expect(clampedHigh.json.entries).toHaveLength(full.json.entries.length);

    const junk = await host.request('GET', '/activity?board=main&limit=abc', {
      workspace: ws.canonicalRoot,
      sessionId: SESS_MAIN,
    });
    expect(junk.status).toBe(200);
    expect(junk.json.entries).toHaveLength(full.json.entries.length);

    // board_id alias resolves the same board.
    const viaAlias = await host.request('GET', '/activity?board_id=main&limit=20', {
      workspace: ws.canonicalRoot,
      sessionId: SESS_MAIN,
    });
    expect(viaAlias.status, viaAlias.text).toBe(200);
    expect(viaAlias.json.ok).toBe(true);
    expect(viaAlias.json.board_id).toBe('main');
    expect(viaAlias.json.entries).toHaveLength(full.json.entries.length);

    // No board param → default board; resolved via sessionId alone (no workspace).
    const defaultBoard = await host.request('GET', '/activity', { sessionId: SESS_MAIN });
    expect(defaultBoard.status, defaultBoard.text).toBe(200);
    expect(defaultBoard.json.ok).toBe(true);
    expect(defaultBoard.json.board_id).toBe('main');
    expect(defaultBoard.json.entries).toHaveLength(full.json.entries.length);
  });

  it('returns 404 BOARD_NOT_FOUND for a missing board and mirrors workspace/session guards', async () => {
    await createBoardViaHttp(host, { id: 'main' }, SESS_MAIN);

    const missingBoard = await host.request('GET', '/activity?board=ghost', {
      workspace: ws.canonicalRoot,
      sessionId: SESS_MAIN,
    });
    expect(missingBoard.status).toBe(404);
    expect(missingBoard.json).toMatchObject({
      ok: false,
      error: { code: 'BOARD_NOT_FOUND' },
    });
    expect(typeof missingBoard.json.error.message).toBe('string');
    expect(missingBoard.json.error.message).toContain('ghost');

    const ghostSession = await host.request('GET', '/activity?sessionId=sess_ghost');
    expect(ghostSession.status).toBe(404);
    expect(ghostSession.json.ok).toBe(false);
    expect(ghostSession.json.error.code).toBe('SESSION_NOT_FOUND');

    const noParams = await host.request('GET', '/activity');
    expect(noParams.status).toBe(400);
    expect(noParams.json.ok).toBe(false);
    expect(noParams.json.error.code).toBe('MISSING_WORKSPACE');

    // Existing directory that belongs to no known session → 403, never mounted.
    const strangerDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'weaveflow-activity-stranger-'));
    extraDirs.push(strangerDir);
    const stranger = await host.request(
      'GET',
      `/activity?workspace=${encodeURIComponent(strangerDir)}`,
    );
    expect(stranger.status).toBe(403);
    expect(stranger.json.ok).toBe(false);
    expect(stranger.json.error.code).toBe('WORKSPACE_NOT_ALLOWED');
  });

  it('returns 404 BOARD_NOT_FOUND for a workspace with no boards yet', async () => {
    const empty = await makeTempWorkspace();
    const other = await createFakeHost({
      root: empty.root,
      sessions: [{ sessionId: 'sess_empty', cwd: empty.root, title: '空工作区' }],
    });
    try {
      const res = await other.request('GET', '/activity', { sessionId: 'sess_empty' });
      expect(res.status).toBe(404);
      expect(res.json).toMatchObject({
        ok: false,
        error: { code: 'BOARD_NOT_FOUND' },
      });
      expect(res.json.error.message).toContain('还没有画板');
    } finally {
      await other.dispose();
      await empty.cleanup();
    }
  });

  it('keeps session actors unchanged when the session list is unavailable', async () => {
    await createBoardViaHttp(host, { title: '活动流', id: 'main' }, SESS_MAIN);
    await setOpenAcl('main');
    const add = await humanPatch(
      host,
      'main',
      [{ op: 'add_node', node: { id: 'prework', title: '预研', kind: 'step', body: '正文' } }],
      SESS_MAIN,
    );
    expect(add.status, JSON.stringify(add.json)).toBe(200);
    const sessionNote = await callTool('canvas_note_append', {
      board_id: 'main',
      node_id: 'prework',
      kind: 'review',
      verdict: 'pass',
      text: '会话评审通过',
    });
    expect(sessionNote.ok).toBe(true);

    const sessionController = host.ctx.sessionController;
    const originalList = sessionController.list;
    sessionController.list = async () => {
      throw new Error('session list unavailable');
    };
    try {
      const res = await host.request('GET', '/activity?board=main', {
        workspace: ws.canonicalRoot,
        sessionId: SESS_MAIN,
      });
      expect(res.status, res.text).toBe(200);
      expect(res.json.ok).toBe(true);
      const noteEntry = res.json.entries.find((entry: any) => entry.kind === 'note');
      expect(noteEntry).toBeTruthy();
      expect(noteEntry.actor).toMatchObject({ kind: 'session', session_id: SESS_OTHER });
      expect(noteEntry.actor).not.toHaveProperty('session_title');
      // Human and system entries are untouched as well.
      const humanChange = res.json.entries.find(
        (entry: any) => entry.kind === 'change' && entry.actor.kind === 'human',
      );
      expect(humanChange).toBeTruthy();
      expect(humanChange.actor).not.toHaveProperty('session_title');
      const automationChange = res.json.entries.find(
        (entry: any) => entry.kind === 'change' && entry.actor.kind === 'system',
      );
      expect(automationChange).toBeTruthy();
      expect(automationChange.actor).not.toHaveProperty('session_title');
    } finally {
      sessionController.list = originalList;
    }

    // Once the session list is back, enrichment resumes.
    const restored = await host.request('GET', '/activity?board=main', {
      workspace: ws.canonicalRoot,
      sessionId: SESS_MAIN,
    });
    expect(restored.status, restored.text).toBe(200);
    const restoredNote = restored.json.entries.find((entry: any) => entry.kind === 'note');
    expect(restoredNote.actor).toMatchObject({
      kind: 'session',
      session_id: SESS_OTHER,
      session_title: '协作会话',
    });
  });
});
