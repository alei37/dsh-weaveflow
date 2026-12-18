/**
 * Stage B: read-only JSON Canvas export (`GET /board/export`).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createBoardViaHttp, createFakeHost, humanPatch, makeTempWorkspace, type FakeHost } from './host-helpers';

let ws: { root: string; canonicalRoot: string; cleanup: () => Promise<void> };
let host: FakeHost;

const SESS_MAIN = 'sess_main';

beforeEach(async () => {
  ws = await makeTempWorkspace();
  host = await createFakeHost({ root: ws.root, sessions: [{ sessionId: SESS_MAIN, cwd: ws.root, title: '主会话' }] });
});

afterEach(async () => {
  await host.dispose();
  await ws.cleanup();
});

async function exportBoard(query: string): Promise<{ status: number; headers: Record<string, string>; text: string; json: any }> {
  return host.request('GET', `/board/export?${query}`, { sessionId: SESS_MAIN });
}

describe('Stage B: JSON Canvas export', () => {
  it('serializes groups, nodes, sticky notes and edges with download headers', async () => {
    const boardId = await createBoardViaHttp(host, { id: 'export', title: '导出画板' }, SESS_MAIN);
    const setup = await humanPatch(host, boardId, [
      { op: 'add_group', group: { id: 'g1', label: '阶段一', x: 40, y: 40, width: 420, height: 260 } },
      {
        op: 'add_node',
        node: { id: 'a', title: '规划', kind: 'step', status: 'done', summary: '确认目标' },
        layout: { x: 70, y: 90, width: 220, height: 130, group_id: 'g1' },
      },
      {
        op: 'add_node',
        node: { id: 'b', title: '实现', kind: 'step', status: 'running' },
        layout: { x: 320, y: 90, width: 220, height: 130, group_id: 'g1' },
      },
      { op: 'add_sticky', note: { id: 'note1', text: '发布前必须评审', x: 520, y: 60 } },
      { op: 'add_edge', edge: { id: 'e1', from: 'a', to: 'b', edge_type: 'normal', label: '完成后' } },
    ]);
    expect(setup.status, JSON.stringify(setup.json)).toBe(200);

    const response = await exportBoard(`workspace=${encodeURIComponent(ws.canonicalRoot)}&board=${boardId}&format=jsoncanvas`);
    expect(response.status, response.text).toBe(200);
    expect(response.headers['content-type']).toContain('application/json');
    expect(response.headers['content-disposition']).toMatch(/^attachment; filename="[A-Za-z0-9_.-]+\.canvas"$/);
    expect(response.headers['x-content-type-options']).toBe('nosniff');

    const doc = JSON.parse(response.text);
    expect(Array.isArray(doc.nodes)).toBe(true);
    expect(Array.isArray(doc.edges)).toBe(true);
    const ids = doc.nodes.map((node: any) => node.id);
    expect(ids).toContain('group:g1');
    expect(ids).toContain('a');
    expect(ids).toContain('b');
    expect(ids).toContain('note:note1');
    const group = doc.nodes.find((node: any) => node.id === 'group:g1');
    expect(group.type).toBe('group');
    const sticky = doc.nodes.find((node: any) => node.id === 'note:note1');
    expect(sticky.type).toBe('text');
    expect(sticky.text).toContain('发布前必须评审');
    expect(doc.edges).toHaveLength(1);
    expect(doc.edges[0]).toMatchObject({ id: 'e1', fromNode: 'a', toNode: 'b' });
    expect(doc.edges[0].label).toContain('完成后');
  });

  it('defaults to jsoncanvas and remains read-only', async () => {
    const boardId = await createBoardViaHttp(host, { id: 'export2', title: 'Export Two' }, SESS_MAIN);
    const response = await exportBoard(`workspace=${encodeURIComponent(ws.canonicalRoot)}&board=${boardId}`);
    expect(response.status, response.text).toBe(200);
    expect(response.headers['content-disposition']).toContain('Export-Two-export2.canvas');
    expect(() => JSON.parse(response.text)).not.toThrow();

    // The export must not bump the board rev (read-only).
    const before = await host.request('GET', '/board', { workspace: ws.canonicalRoot, board: boardId, sessionId: SESS_MAIN });
    const revBefore = before.json.snapshot.rev;
    await exportBoard(`workspace=${encodeURIComponent(ws.canonicalRoot)}&board=${boardId}&format=jsoncanvas`);
    const after = await host.request('GET', '/board', { workspace: ws.canonicalRoot, board: boardId, sessionId: SESS_MAIN });
    expect(after.json.snapshot.rev).toBe(revBefore);
  });

  it('rejects unknown formats and unknown boards', async () => {
    const boardId = await createBoardViaHttp(host, { id: 'export3', title: '导出三' }, SESS_MAIN);
    const badFormat = await exportBoard(`workspace=${encodeURIComponent(ws.canonicalRoot)}&board=${boardId}&format=pdf`);
    expect(badFormat.status).toBe(400);
    expect(badFormat.json?.error?.code ?? badFormat.json?.code).toBe('INVALID_FORMAT');

    const missing = await exportBoard(`workspace=${encodeURIComponent(ws.canonicalRoot)}&board=does-not-exist`);
    expect(missing.status).toBeGreaterThanOrEqual(400);
    expect(missing.headers['content-disposition']).toBeUndefined();
  });
});