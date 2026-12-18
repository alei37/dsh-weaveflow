/**
 * Stage 4 (host) integration tests: briefing visibility for humans — human
 * notes/review verdicts (`recent_notes`) and incremental reads
 * (`since_rev` → `changes_since_rev`).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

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

const SESS_MAIN = 'sess_main';
const SESS_OTHER = 'sess_other';

function agentExec(sessionId = SESS_OTHER): any {
  return toolExec(sessionId, ws.root, {});
}

async function callTool(name: string, args: Record<string, unknown>, sessionId = SESS_OTHER): Promise<any> {
  const result = await runTool(host.tools, name, args, agentExec(sessionId));
  expect(result.data, result.value).toBeTruthy();
  return result.data;
}

async function setOpenAcl(boardId: string): Promise<void> {
  const response = await host.request('POST', '/acl', {
    body: {
      workspace: ws.canonicalRoot,
      sessionId: SESS_MAIN,
      board_id: boardId,
      action: 'set_mode',
      mode: 'open',
    },
  });
  expect(response.status, response.text).toBe(200);
  expect(response.json.ok, response.text).toBe(true);
}

async function patchViaHttp(boardId: string, ops: unknown[]): Promise<void> {
  const res = await humanPatch(host, boardId, ops, SESS_MAIN);
  expect(res.status, JSON.stringify(res.json)).toBe(200);
  expect(res.json.ok, JSON.stringify(res.json)).toBe(true);
}

async function setupBoard(id: string): Promise<void> {
  await createBoardViaHttp(host, { id, title: '简报' }, SESS_MAIN);
  await setOpenAcl(id);
  await patchViaHttp(id, [
    { op: 'add_node', node: { id: 'n1', title: '节点一', status: 'ready' } },
    { op: 'add_node', node: { id: 'n2', title: '节点二', status: 'ready' } },
  ]);
}

/** Human note through the HTTP route (records a `human` author). */
async function postNote(
  boardId: string,
  nodeId: string,
  text: string,
  extra: Record<string, unknown> = {},
): Promise<any> {
  const response = await host.request('POST', '/note', {
    body: {
      workspace: ws.canonicalRoot,
      board_id: boardId,
      node_id: nodeId,
      text,
      sessionId: SESS_MAIN,
      ...extra,
    },
  });
  expect(response.status, response.text).toBe(200);
  expect(response.json.ok, response.text).toBe(true);
  return response.json.note;
}

/** Keep ms-precision note/change timestamps apart for the incremental filter. */
function tick(ms = 6): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

beforeEach(async () => {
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
});

describe('Stage 4: briefing human notes', () => {
  it('surfaces human notes in recent_notes and keeps the recent_activity shape', async () => {
    await setupBoard('b4');

    const before = await callTool('canvas_read', { board_id: 'b4', view: 'briefing' });
    expect(before.ok).toBe(true);
    expect(before.recent_notes).toEqual([]);
    expect(before).not.toHaveProperty('changes_since_rev');
    expect(before.recent_activity.length).toBeGreaterThan(0);
    const first = before.recent_activity[0];
    for (const field of ['ts', 'actor', 'summary', 'node_ids', 'node_titles']) {
      expect(first, field).toHaveProperty(field);
    }
    expect(typeof first.summary).toBe('string');
    expect(Array.isArray(first.node_titles)).toBe(true);

    await tick();
    await postNote('b4', 'n1', '需要补充测试报告', { kind: 'review', verdict: 'fail' });

    const briefing = await callTool('canvas_read', { board_id: 'b4', view: 'briefing' });
    expect(briefing.ok).toBe(true);
    expect(briefing.recent_notes).toHaveLength(1);
    const note = briefing.recent_notes[0];
    expect(note.node_id).toBe('n1');
    expect(note.node_ids).toEqual(['n1']);
    expect(note.note_kind).toBe('review');
    expect(note.verdict).toBe('fail');
    expect(note.author).toMatchObject({ kind: 'human', name: 'human' });
    expect(typeof note.ts).toBe('string');
    expect(note.text).toContain('补充测试报告');

    // Human notes also appear in the merged activity feed without breaking it.
    expect(briefing.recent_activity.length).toBeLessThanOrEqual(10);
    const noteEntry = briefing.recent_activity.find(
      (entry: any) => Array.isArray(entry.node_ids) && entry.node_ids.includes('n1') &&
        String(entry.summary).includes('评审结论'),
    );
    expect(noteEntry, JSON.stringify(briefing.recent_activity)).toBeTruthy();
    expect(noteEntry.node_titles).toEqual(['节点一']);
    expect(noteEntry.actor.kind).toBe('human');
    expect(typeof noteEntry.summary).toBe('string');
    expect(noteEntry).not.toHaveProperty('before');
    expect(noteEntry).not.toHaveProperty('after');
    // Note entries carry no `source` (ActivityEntry.source is change-only);
    // change entries keep `source: 'patch'` exactly as before.
    expect(noteEntry.source).toBeUndefined();
    const changeEntry = briefing.recent_activity.find((entry: any) => entry.source === 'patch');
    expect(changeEntry, JSON.stringify(briefing.recent_activity)).toBeTruthy();
    expect(Array.isArray(changeEntry.node_titles)).toBe(true);
  });

  it('caps recent_notes at the 5 newest notes', async () => {
    await setupBoard('b6');
    for (let index = 0; index < 6; index += 1) {
      await postNote('b6', index % 2 === 0 ? 'n1' : 'n2', `批注 ${index}`, { kind: 'comment' });
    }
    const briefing = await callTool('canvas_read', { board_id: 'b6', view: 'briefing' });
    expect(briefing.recent_notes).toHaveLength(5);
    for (const note of briefing.recent_notes) {
      expect(typeof note.ts).toBe('string');
      expect(note.node_ids).toHaveLength(1);
      expect(note.note_kind).toBe('comment');
      expect(note.author.kind).toBe('human');
      expect(note.text).toContain('批注');
    }
  });
});

describe('Stage 4: briefing incremental changes (since_rev)', () => {
  it('returns only entries newer than the given rev plus new notes', async () => {
    await setupBoard('b5');
    const base = await callTool('canvas_read', { board_id: 'b5', view: 'briefing' });
    const sinceRev = base.rev;
    expect(typeof sinceRev).toBe('number');

    await tick();
    await postNote('b5', 'n1', '评审通过', { kind: 'review', verdict: 'pass' });
    await tick();
    await patchViaHttp('b5', [
      { op: 'update_node', node_id: 'n2', patch: { status: 'running', summary: '进行中' } },
    ]);

    const briefing = await callTool('canvas_read', { board_id: 'b5', view: 'briefing', since_rev: sinceRev });
    expect(briefing.ok).toBe(true);
    const changes = briefing.changes_since_rev;
    expect(changes).toBeTruthy();
    expect(changes.since_rev).toBe(sinceRev);
    expect(changes.current_rev).toBeGreaterThan(sinceRev);
    expect(changes.ops_summary).toHaveLength(1);
    const entry = changes.ops_summary[0];
    expect(entry.rev).toBeGreaterThan(sinceRev);
    expect(entry.source).toBe('patch');
    expect(entry.ops).toEqual(expect.arrayContaining(['update_node']));
    expect(entry.node_ids).toEqual(['n2']);
    expect(entry.node_titles).toEqual(['节点二']);
    expect(entry.actor.kind).toBeTruthy();
    expect(typeof entry.ts).toBe('string');
    expect(typeof entry.summary).toBe('string');
    expect(entry.summary.length).toBeGreaterThan(0);
    // Unique touched ids come from the newer entries only.
    expect(changes.node_ids).toEqual(['n2']);
    expect(changes.node_ids).not.toContain('n1');
    // Notes posted after that rev are included.
    expect(changes.notes).toHaveLength(1);
    expect(changes.notes[0]).toMatchObject({ node_id: 'n1', verdict: 'pass' });
    expect(changes.notes[0].text).toContain('评审通过');
    // Nothing older than since_rev leaks into ops_summary.
    for (const item of changes.ops_summary) expect(item.rev).toBeGreaterThan(sinceRev);

    const currentRev = briefing.rev;
    // Same rev: nothing changed since.
    const unchanged = await callTool('canvas_read', { board_id: 'b5', view: 'briefing', since_rev: currentRev });
    expect(unchanged.changes_since_rev).toMatchObject({
      since_rev: currentRev,
      current_rev: currentRev,
      ops_summary: [],
      node_ids: [],
      notes: [],
    });
  });

  it('returns an empty structure for out-of-range revs and ignores invalid values', async () => {
    await setupBoard('b7');
    const base = await callTool('canvas_read', { board_id: 'b7', view: 'briefing' });

    const ahead = await callTool('canvas_read', {
      board_id: 'b7',
      view: 'briefing',
      since_rev: base.rev + 99,
    });
    expect(ahead.ok).toBe(true);
    expect(ahead.changes_since_rev).toBeTruthy();
    expect(ahead.changes_since_rev.current_rev).toBe(base.rev);
    expect(ahead.changes_since_rev.ops_summary).toEqual([]);
    expect(ahead.changes_since_rev.node_ids).toEqual([]);
    expect(ahead.changes_since_rev.notes).toEqual([]);

    // Invalid (negative / non-numeric) values are ignored, never thrown.
    for (const invalid of [-1, 'nope', null]) {
      const result = await callTool('canvas_read', { board_id: 'b7', view: 'briefing', since_rev: invalid });
      expect(result.ok, String(invalid)).toBe(true);
      expect(result, String(invalid)).not.toHaveProperty('changes_since_rev');
    }

    // Non-briefing views ignore the argument entirely.
    const summary = await callTool('canvas_read', { board_id: 'b7', view: 'summary', since_rev: 0 });
    expect(summary.ok).toBe(true);
    expect(summary).not.toHaveProperty('changes_since_rev');
  });
});

describe('Stage 4: canvas_read schema', () => {
  it('exposes since_rev and documents recent_notes / changes_since_rev', () => {
    const definition = host.tools.get('canvas_read');
    const sinceRev = definition.parameters.properties.since_rev;
    expect(sinceRev).toBeTruthy();
    expect(sinceRev.type).toBe('integer');
    expect(sinceRev.minimum).toBe(0);
    expect(String(sinceRev.description)).toContain('briefing');
    expect(String(sinceRev.description)).toContain('changes_since_rev');

    const viewDescription = String(definition.parameters.properties.view.description);
    for (const token of ['recent_notes', 'since_rev', 'changes_since_rev', 'running', 'groups', 'id/label/done/total']) {
      expect(viewDescription, token).toContain(token);
    }
    for (const token of ['recent_notes', 'since_rev', 'changes_since_rev']) {
      expect(String(definition.description), token).toContain(token);
    }
    // The view enum itself is unchanged.
    expect(definition.parameters.properties.view.enum).toEqual([
      'briefing',
      'summary',
      'subgraph',
      'node_detail',
      'layout',
      'proposals',
    ]);
  });
});

describe('Stage 4: since_rev window truncation', () => {
  it(
    'flags truncated (and suppresses stale notes) when the anchor rev left the activity window',
    async () => {
      const id = 'truncated';
      await setupBoard(id);
      await patchViaHttp(id, [{ op: 'set_paused', paused: true }]);
      // An early note that must not be replayed as "new" once its anchor has
      // rolled out of the capped activity window.
      const early = '早期批注：不要重复喂给我';
      await postNote(id, 'n1', early);
      const earlyBriefing = await callTool('canvas_read', { board_id: id, view: 'briefing' });
      const earlyRev = earlyBriefing.rev as number;
      expect(earlyRev).toBeGreaterThanOrEqual(1);

      // 210 single-op patches → more activity entries than the 200-entry window.
      for (let i = 0; i < 210; i += 1) {
        await patchViaHttp(id, [{ op: 'update_node', node_id: 'n1', patch: { summary: `返工进度 ${i}` } }]);
      }

      const briefing = await callTool('canvas_read', {
        board_id: id,
        view: 'briefing',
        since_rev: earlyRev,
      });
      expect(briefing.rev).toBeGreaterThan(earlyRev + 200);
      const changes = briefing.changes_since_rev;
      expect(changes.truncated).toBe(true);
      expect(changes.window).toBeLessThanOrEqual(200);
      expect(String(changes.hint)).toContain('活动窗口已截断');
      expect(changes.ops_summary.length).toBeGreaterThan(0);
      expect(changes.ops_summary.length).toBeLessThanOrEqual(50);
      // The out-of-window note is clamped out instead of being replayed.
      expect(changes.notes.map((note: any) => note.text)).not.toContain(early);
      expect(briefing.recent_notes.map((note: any) => note.text)).not.toContain(early);

      // A near-head anchor still returns an exact, non-truncated diff.
      const recent = await callTool('canvas_read', {
        board_id: id,
        view: 'briefing',
        since_rev: briefing.rev - 2,
      });
      const recentChanges = recent.changes_since_rev;
      expect(recentChanges.truncated).toBeUndefined();
      expect(recentChanges.hint).toBeUndefined();
      expect(recentChanges.ops_summary.length).toBe(2);
    },
    60_000,
  );
});
