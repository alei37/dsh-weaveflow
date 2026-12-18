/**
 * Stage 5 — a `waiting_review` node must be visible in all three human/AI
 * surfaces with the same membership:
 *   - `BRIEFING.md` (the 「待人工审批」 section rendered by `briefing.ts`),
 *   - `canvas_read(view="briefing").waiting_review` (host tool),
 *   - the topbar 「需我处理」 aggregation (`attention.ts`).
 * Gates are labelled with their approval mode, plain nodes as 待评审.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fsp from 'node:fs/promises';
import path from 'node:path';

import { buildAttentionSummary } from '../../packages/web-ui/src/attention';
import { BRIEFING_REL } from '../../packages/core/src/protocol';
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

async function briefingTool(extra: Record<string, unknown> = {}): Promise<any> {
  const result = await runTool(
    host.tools,
    'canvas_read',
    { board_id: 'review', view: 'briefing', ...extra },
    toolExec(SESS_MAIN, ws.root, {}),
  );
  return result.data;
}

/** BRIEFING.md is refreshed with a coalesced debounce, so poll briefly. */
async function readBriefing(): Promise<string> {
  const file = path.join(ws.root, BRIEFING_REL);
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      return await fsp.readFile(file, 'utf8');
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  throw new Error(`BRIEFING.md was not written: ${file}`);
}

/**
 * BRIEFING.md is refreshed asynchronously after a patch (the store debounces
 * the write), so a direct read can observe the previous revision on a slow CI
 * runner. Poll until the expected briefing state shows up.
 */
async function waitForBriefing(check: (text: string) => boolean, timeoutMs = 10000): Promise<string> {
  const file = path.join(ws.root, BRIEFING_REL);
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    try {
      last = await fsp.readFile(file, 'utf8');
      if (check(last)) return last;
    } catch {
      /* not written yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(
    `BRIEFING.md did not reach the expected state within ${timeoutMs}ms (last ${last.length} chars):\n${last.slice(0, 800)}`,
  );
}

async function boardSnapshot(): Promise<any> {
  const response = await host.request('GET', '/board', {
    workspace: ws.canonicalRoot,
    sessionId: SESS_MAIN,
  });
  expect(response.status, response.text).toBe(200);
  return response.json.snapshot;
}

beforeEach(async () => {
  ws = await makeTempWorkspace();
  host = await createFakeHost({ root: ws.root, sessions: [{ sessionId: SESS_MAIN, cwd: ws.root, title: '主会话' }] });
  await createBoardViaHttp(host, { id: 'review', title: '评审可见性' }, SESS_MAIN);
  const setup = await humanPatch(host, 'review', [
    { op: 'add_node', node: { id: 'impl', title: '实现', kind: 'step', status: 'done', summary: '已完成' } },
    { op: 'add_node', node: { id: 'gate1', title: '验收门', kind: 'gate', status: 'waiting_review', gate_mode: 'human' } },
    {
      op: 'add_node',
      node: {
        id: 'gate2',
        title: '质检门',
        kind: 'gate',
        status: 'waiting_review',
        gate_mode: 'role:qc',
      },
    },
    {
      op: 'add_node',
      node: {
        id: 'step_review',
        title: '图表待评审',
        kind: 'artifact',
        status: 'waiting_review',
        summary: '等待人工看图',
        next_action: '确认配色与字号',
      },
    },
    { op: 'add_node', node: { id: 'blocked1', title: '阻塞项', kind: 'step', status: 'blocked', blocker_reason: '缺数据' } },
    { op: 'add_edge', edge: { id: 'e1', from: 'impl', to: 'gate1', edge_type: 'normal' } },
  ]);
  expect(setup.status, JSON.stringify(setup.json)).toBe(200);
  expect(setup.json.ok, JSON.stringify(setup.json)).toBe(true);
});

afterEach(async () => {
  await host.dispose();
  await ws.cleanup();
});

describe('Stage 5: waiting_review visibility across surfaces', () => {
  it('lists every waiting_review node in the briefing tool, BRIEFING.md and attention', async () => {
    const briefing = await briefingTool();
    expect(briefing.ok).toBe(true);
    expect(briefing.waiting_review.map((node: any) => node.id).sort()).toEqual(['gate1', 'gate2', 'step_review']);

    const text = await waitForBriefing((value) => value.includes('图表待评审（step_review）'));
    const section = text.slice(text.indexOf('## 待人工审批'), text.indexOf('## 进行中'));
    expect(section).toContain('验收门（gate1）');
    expect(section).toContain('审批门：human');
    expect(section).toContain('质检门（gate2）');
    expect(section).toContain('审批门：role:qc');
    // The non-gate node is no longer invisible: it shows up with a review label.
    expect(section).toContain('图表待评审（step_review）');
    expect(section).toContain('节点待评审（结果图）');
    expect(section).toContain('确认配色与字号');
    expect(section).not.toContain('阻塞项（blocked1）');

    const snapshot = await boardSnapshot();
    const attention = buildAttentionSummary(snapshot);
    expect(attention.gates.map((node) => node.id).sort()).toEqual(['gate1', 'gate2', 'step_review']);
    expect(attention.issues.map((node) => node.id)).toEqual(['blocked1']);
    // Header counter, tool array and attention bucket agree on the membership.
    expect(briefing.progress.counts.waiting_review).toBe(attention.gates.length);
    expect(briefing.progress.counts.waiting_review).toBe(3);
  });

  it('keeps gate-specific metadata only on gates', async () => {
    const briefing = await briefingTool();
    const byId = Object.fromEntries(briefing.waiting_review.map((node: any) => [node.id, node]));
    expect(byId.gate1.gate_mode).toBe('human');
    expect(byId.gate2.gate_mode).toBe('role:qc');
    expect(byId.step_review.gate_mode).toBeUndefined();
    expect(byId.step_review.next_action).toBe('确认配色与字号');

    const snapshot = await boardSnapshot();
    const attention = buildAttentionSummary(snapshot);
    const step = attention.gates.find((node) => node.id === 'step_review')!;
    expect(step.kind).toBe('artifact');
    expect(step.status).toBe('waiting_review');
  });

  it('drops the node from all surfaces once it leaves waiting_review', async () => {
    const done = await humanPatch(host, 'review', [
      { op: 'update_node', node_id: 'step_review', patch: { status: 'done' } },
    ]);
    expect(done.json.ok, JSON.stringify(done.json)).toBe(true);

    const briefing = await briefingTool();
    expect(briefing.waiting_review.map((node: any) => node.id).sort()).toEqual(['gate1', 'gate2']);
    const text = await waitForBriefing((value) => {
      const approval = value.slice(value.indexOf('## 待人工审批'), value.indexOf('## 进行中'));
      return value.includes('## 待人工审批') && !approval.includes('图表待评审');
    });
    const section = text.slice(text.indexOf('## 待人工审批'), text.indexOf('## 进行中'));
    expect(section).not.toContain('图表待评审');
    const attention = buildAttentionSummary(await boardSnapshot());
    expect(attention.gates.map((node) => node.id)).not.toContain('step_review');
  });
});