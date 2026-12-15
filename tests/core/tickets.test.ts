import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TICKET_TTL_SECONDS,
  TICKET_ERROR_CODES,
  TicketStore,
  defaultAllowedCapabilities,
  newPreviewId,
  newTicketId,
  splitOpsByTicket,
  staleLineTargets,
  ticketLineTargets,
  validateTicket,
  type TicketCheckState,
  type TicketState,
} from '../../packages/core/src/tickets';
import type {
  BoardGraph,
  CanvasOp,
  Capability,
  LayoutData,
  Preview,
  Ticket,
  TicketTarget,
} from '../../packages/core/src/protocol';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const GRAPH: BoardGraph = {
  schema_version: 1,
  board_id: 'b1',
  paused: false,
  nodes: [
    { id: 'a', kind: 'step' },
    { id: 'b', kind: 'gate', gate_mode: 'human' },
    { id: 'c', kind: 'step' },
    { id: 'd', kind: 'gate', gate_mode: 'role:qc' },
    { id: 'e', kind: 'step' },
    { id: 'f', kind: 'gate' },
  ],
  edges: [
    { id: 'e1', from: 'a', to: 'b' },
    { id: 'e2', from: 'b', to: 'c' },
    { id: 'e3', from: 'c', to: 'd' },
    { id: 'e4', from: 'd', to: 'e' },
  ],
};

const LAYOUT: LayoutData = {
  schema_version: 1,
  rev: 2,
  groups: [
    { id: 'g1', label: 'G1', x: 0, y: 0, width: 600, height: 300, frozen: false },
    { id: 'g2', label: 'G2', x: 700, y: 0, width: 400, height: 300, frozen: false },
  ],
  nodes: {
    a: { x: 10, y: 10, width: 200, height: 100, group_id: 'g1', frozen: false, frozen_by: null, color: null },
    b: { x: 300, y: 10, width: 200, height: 100, group_id: 'g1', frozen: false, frozen_by: null, color: null },
    c: { x: 10, y: 200, width: 200, height: 100, group_id: null, frozen: false, frozen_by: null, color: null },
    d: { x: 720, y: 10, width: 200, height: 100, group_id: 'g2', frozen: false, frozen_by: null, color: null },
    e: { x: 720, y: 200, width: 200, height: 100, group_id: null, frozen: false, frozen_by: null, color: null },
    f: { x: 400, y: 200, width: 200, height: 100, group_id: null, frozen: false, frozen_by: null, color: null },
  },
  notes: [],
};

const NOW = new Date('2026-01-15T10:00:00.000Z');
const NOW_ISO = NOW.toISOString();

function state(overrides: Partial<TicketCheckState> = {}): TicketCheckState {
  return { boardId: 'b1', graph: GRAPH, layout: LAYOUT, ...overrides };
}

function sha(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function issueTicket(
  store: TicketStore,
  targets: TicketTarget[],
  caps?: Capability[],
  extra: Partial<{ ttl_seconds: number; review_mode: 'direct' | 'preview_then_accept'; instruction: string; reference_tokens: string[] }> = {},
): Ticket {
  return store.issue(
    {
      board_id: 'b1',
      target_session: 's1',
      targets,
      ...(caps ? { allowed_capabilities: caps } : {}),
      ...extra,
    },
    { now: NOW },
  );
}

const nodeT = (id: string): TicketTarget => ({ kind: 'node', node_id: id });
const linesT = (id: string, lines: [number, number], sha256?: string): TicketTarget => ({
  kind: 'node_lines',
  node_id: id,
  lines,
  ...(sha256 ? { sha256 } : {}),
});
const edgeT = (id: string): TicketTarget => ({ kind: 'edge', edge_id: id });
const groupT = (id: string): TicketTarget => ({ kind: 'group', group_id: id });
const regionT = (ids: string[]): TicketTarget => ({ kind: 'region', node_ids: ids });
const imageT = (node: string, output = 'img_1'): TicketTarget => ({ kind: 'node_image', node_id: node, output_id: output });
const boardT: TicketTarget = { kind: 'board' };

const updateBody = (node: string, content = 'x'): CanvasOp => ({ op: 'update_node_body', node_id: node, content });
const replaceLines = (node: string, start: number, end: number): CanvasOp => ({
  op: 'replace_node_lines',
  node_id: node,
  start_line: start,
  end_line: end,
  content: 'new',
});
const setNodeLayout = (node: string, patch: { x?: number; frozen?: boolean } = { x: 1 }): CanvasOp => ({
  op: 'set_node_layout',
  node_id: node,
  patch,
});
const updateEdge = (edgeId: string, patch: { label?: string; from?: string; to?: string } = { label: 'x' }): CanvasOp => ({
  op: 'update_edge',
  edge_id: edgeId,
  patch,
});
const removeEdge = (edgeId: string): CanvasOp => ({ op: 'remove_edge', edge_id: edgeId });
const addEdge = (from: string, to: string, id?: string): CanvasOp => ({
  op: 'add_edge',
  edge: { ...(id ? { id } : {}), from, to },
});
const updateGroup = (id: string): CanvasOp => ({ op: 'update_group', group_id: id, patch: { label: 'x' } });
const removeGroup = (id: string): CanvasOp => ({ op: 'remove_group', group_id: id });
const addNode = (id?: string, groupId?: string): CanvasOp => ({
  op: 'add_node',
  node: { ...(id ? { id } : {}), title: 'N' },
  ...(groupId !== undefined ? { layout: { group_id: groupId } } : {}),
});
const updateNodeContent = (node: string): CanvasOp => ({ op: 'update_node', node_id: node, patch: { title: 'T' } });
const updateNodeStatus = (node: string): CanvasOp => ({ op: 'update_node', node_id: node, patch: { status: 'done' } });

function preview(overrides: Partial<Preview> = {}): Preview {
  return {
    id: 'pv_0001',
    ticket_id: 'tkt_0001',
    board_id: 'b1',
    session_id: 's1',
    created_at: NOW_ISO,
    files: [{ path: 'boards/b1.md', before: 'a', after: 'b' }],
    before_rev: 1,
    status: 'pending',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Id helpers
// ---------------------------------------------------------------------------

describe('id helpers', () => {
  it('formats ticket ids as sequence hex with at least 4 digits', () => {
    expect(newTicketId(0)).toBe('tkt_0000');
    expect(newTicketId(1)).toBe('tkt_0001');
    expect(newTicketId(16)).toBe('tkt_0010');
    expect(newTicketId(255)).toBe('tkt_00ff');
    expect(newTicketId(4096)).toBe('tkt_1000');
    expect(newTicketId(-5)).toBe('tkt_0000');
    expect(newTicketId(Number.NaN)).toBe('tkt_0000');
    expect(newTicketId(3.9)).toBe('tkt_0003');
    expect(newTicketId(1)).not.toBe(newTicketId(2));
  });

  it('formats preview ids', () => {
    expect(newPreviewId(1)).toBe('pv_0001');
    expect(newPreviewId(16)).toBe('pv_0010');
    expect(newPreviewId(0)).toBe('pv_0000');
  });
});

// ---------------------------------------------------------------------------
// TicketStore: issue
// ---------------------------------------------------------------------------

describe('TicketStore.issue', () => {
  it('fills defaults and uses the injected clock', () => {
    const store = new TicketStore();
    const ticket = store.issue(
      { board_id: 'b1', target_session: 's1', targets: [nodeT('a')] },
      { now: NOW, nowIso: NOW_ISO },
    );
    expect(ticket.ticket_id).toBe('tkt_0001');
    expect(ticket.board_id).toBe('b1');
    expect(ticket.target_session).toBe('s1');
    expect(ticket.issued_by).toBe('human');
    expect(ticket.status).toBe('active');
    expect(ticket.review_mode).toBe('direct');
    expect(ticket.created_at).toBe(NOW_ISO);
    expect(ticket.expires_at).toBe(new Date(NOW.getTime() + DEFAULT_TICKET_TTL_SECONDS * 1000).toISOString());
    expect(ticket.allowed_capabilities).toEqual(['layout.write', 'content.write']);
    expect(ticket.targets).toEqual([nodeT('a')]);
    expect(ticket.instruction).toBeUndefined();
    expect(ticket.reference_tokens).toBeUndefined();

    // Second ticket advances the sequence.
    const second = store.issue({ board_id: 'b1', target_session: 's2', targets: [nodeT('b')] }, { now: NOW });
    expect(second.ticket_id).toBe('tkt_0002');
    expect(second.created_at).toBe(NOW_ISO);
    expect(store.get('tkt_0001')).toEqual(ticket);
  });

  it('derives default capabilities from targets', () => {
    expect(defaultAllowedCapabilities([nodeT('a')])).toEqual(['layout.write', 'content.write']);
    expect(defaultAllowedCapabilities([groupT('g1')])).toEqual(['layout.write', 'content.write']);
    expect(defaultAllowedCapabilities([regionT(['a'])])).toEqual(['layout.write', 'content.write']);
    expect(defaultAllowedCapabilities([boardT])).toEqual(['layout.write', 'content.write']);
    expect(defaultAllowedCapabilities([edgeT('e1')])).toEqual(['content.write']);
    expect(defaultAllowedCapabilities([linesT('a', [1, 2])])).toEqual(['content.write']);
    expect(defaultAllowedCapabilities([imageT('a')])).toEqual(['content.write']);
    expect(defaultAllowedCapabilities([edgeT('e1'), nodeT('a')])).toEqual(['layout.write', 'content.write']);
    expect(defaultAllowedCapabilities([])).toEqual(['content.write']);

    const store = new TicketStore();
    expect(issueTicket(store, [edgeT('e1')]).allowed_capabilities).toEqual(['content.write']);
    expect(issueTicket(store, [imageT('a')]).allowed_capabilities).toEqual(['content.write']);
    expect(issueTicket(store, [linesT('a', [1, 2])]).allowed_capabilities).toEqual(['content.write']);
  });

  it('normalizes explicit capabilities, review mode, ttl and optional fields', () => {
    const store = new TicketStore();
    const ticket = store.issue(
      {
        board_id: 'b1',
        target_session: 's1',
        targets: [nodeT('a')],
        allowed_capabilities: ['content.write', 'bogus' as Capability, 'topology.write', 'content.write'],
        review_mode: 'preview_then_accept',
        ttl_seconds: 60,
        instruction: 'do the thing',
        reference_tokens: ['ref_1', 'ref_2'],
      },
      { now: NOW, nowIso: NOW_ISO },
    );
    expect(ticket.allowed_capabilities).toEqual(['topology.write', 'content.write']);
    expect(ticket.review_mode).toBe('preview_then_accept');
    expect(ticket.expires_at).toBe(new Date(NOW.getTime() + 60_000).toISOString());
    expect(ticket.instruction).toBe('do the thing');
    expect(ticket.reference_tokens).toEqual(['ref_1', 'ref_2']);

    // Empty / invalid capability list falls back to defaults.
    const fallback = store.issue(
      { board_id: 'b1', target_session: 's1', targets: [nodeT('a')], allowed_capabilities: [] },
      { now: NOW },
    );
    expect(fallback.allowed_capabilities).toEqual(['layout.write', 'content.write']);
    const bogusOnly = store.issue(
      { board_id: 'b1', target_session: 's1', targets: [nodeT('a')], allowed_capabilities: ['bogus' as Capability] },
      { now: NOW },
    );
    expect(bogusOnly.allowed_capabilities).toEqual(['layout.write', 'content.write']);

    // ttl_seconds 0 expires immediately; negative clamps to 0; non-finite uses default.
    const zero = store.issue({ board_id: 'b1', target_session: 's1', targets: [nodeT('a')], ttl_seconds: 0 }, { now: NOW });
    expect(zero.expires_at).toBe(NOW_ISO);
    expect(store.isExpired(zero, NOW)).toBe(true);
    const negative = store.issue({ board_id: 'b1', target_session: 's1', targets: [nodeT('a')], ttl_seconds: -10 }, { now: NOW });
    expect(negative.expires_at).toBe(NOW_ISO);
    const nan = store.issue(
      { board_id: 'b1', target_session: 's1', targets: [nodeT('a')], ttl_seconds: Number.NaN },
      { now: NOW },
    );
    expect(nan.expires_at).toBe(new Date(NOW.getTime() + DEFAULT_TICKET_TTL_SECONDS * 1000).toISOString());
  });

  it('clones targets so later input mutation does not affect the stored ticket', () => {
    const store = new TicketStore();
    const targets: TicketTarget[] = [{ kind: 'region', node_ids: ['a', 'b'] }];
    const ticket = store.issue({ board_id: 'b1', target_session: 's1', targets }, { now: NOW });
    (targets[0] as { node_ids: string[] }).node_ids.push('c');
    expect(ticket.targets).toEqual([{ kind: 'region', node_ids: ['a', 'b'] }]);
    expect(store.get(ticket.ticket_id)!.targets).toEqual([{ kind: 'region', node_ids: ['a', 'b'] }]);
    ticket.status = 'revoked';
    expect(store.get(ticket.ticket_id)!.status).toBe('active');
  });

  it('filters malformed targets from the input', () => {
    const store = new TicketStore();
    const ticket = store.issue(
      {
        board_id: 'b1',
        target_session: 's1',
        targets: [nodeT('a'), { kind: 'bogus' } as unknown as TicketTarget, { kind: 'node', node_id: '' } as TicketTarget],
      },
      { now: NOW },
    );
    expect(ticket.targets).toEqual([nodeT('a')]);
  });
});

// ---------------------------------------------------------------------------
// TicketStore: get / list / revoke / markUsed / isExpired / prune
// ---------------------------------------------------------------------------

describe('TicketStore lifecycle', () => {
  it('gets, lists, revokes and marks tickets used', () => {
    const store = new TicketStore();
    const t1 = issueTicket(store, [nodeT('a')]);
    const t2 = store.issue({ board_id: 'b2', target_session: 's2', targets: [nodeT('b')] }, { now: NOW });

    expect(store.get('missing')).toBeUndefined();
    expect(store.list().map((ticket) => ticket.ticket_id)).toEqual([t1.ticket_id, t2.ticket_id]);
    expect(store.list('b2').map((ticket) => ticket.ticket_id)).toEqual([t2.ticket_id]);
    expect(store.list('nope')).toEqual([]);

    // revoke
    expect(store.revoke('missing')).toBe(false);
    expect(store.revoke(t1.ticket_id)).toBe(true);
    expect(store.get(t1.ticket_id)!.status).toBe('revoked');
    expect(store.revoke(t1.ticket_id)).toBe(false);

    // markUsed
    store.markUsed(t1.ticket_id); // revoked stays revoked
    expect(store.get(t1.ticket_id)!.status).toBe('revoked');
    store.markUsed('missing'); // no-op
    store.markUsed(t2.ticket_id);
    expect(store.get(t2.ticket_id)!.status).toBe('used');
    store.markUsed(t2.ticket_id); // idempotent
    expect(store.get(t2.ticket_id)!.status).toBe('used');
    expect(store.revoke(t2.ticket_id)).toBe(false); // used cannot be revoked
  });

  it('detects expiry', () => {
    const store = new TicketStore();
    const ticket = issueTicket(store, [nodeT('a')], undefined, { ttl_seconds: 60 });
    expect(store.isExpired(ticket, new Date(NOW.getTime() + 59_999))).toBe(false);
    expect(store.isExpired(ticket, new Date(NOW.getTime() + 60_000))).toBe(true);
    expect(store.isExpired(ticket, new Date(NOW.getTime() + 61_000))).toBe(true);
    expect(store.isExpired({ ...ticket, expires_at: 'not-a-date' })).toBe(true);
  });

  it('prunes terminal tickets once expired and old terminal previews', () => {
    const store = new TicketStore();
    const activeExpired = issueTicket(store, [nodeT('a')], undefined, { ttl_seconds: 10 });
    const usedExpired = issueTicket(store, [nodeT('b')], undefined, { ttl_seconds: 10 });
    const usedFresh = issueTicket(store, [nodeT('c')], undefined, { ttl_seconds: 7200 });
    const revokedExpired = issueTicket(store, [nodeT('d')], undefined, { ttl_seconds: 10 });
    store.markUsed(usedExpired.ticket_id);
    store.markUsed(usedFresh.ticket_id);
    store.revoke(revokedExpired.ticket_id);

    store.addPreview(preview({ id: 'pv_0001', status: 'pending', created_at: NOW_ISO }));
    store.addPreview(preview({ id: 'pv_0002', status: 'accepted', created_at: '2026-01-05T10:00:00.000Z' }));
    store.addPreview(preview({ id: 'pv_0003', status: 'rejected', created_at: '2026-01-14T10:00:00.000Z' }));
    store.addPreview(preview({ id: 'pv_0004', status: 'conflict', created_at: '2020-01-01T00:00:00.000Z' }));

    const later = new Date(NOW.getTime() + 3600 * 1000);
    store.prune(later);

    const remaining = store.list().map((ticket) => ticket.ticket_id);
    // Active tickets are kept (to report TICKET_EXPIRED); terminal expired tickets are removed.
    expect(remaining).toContain(activeExpired.ticket_id);
    expect(remaining).toContain(usedFresh.ticket_id);
    expect(remaining).not.toContain(usedExpired.ticket_id);
    expect(remaining).not.toContain(revokedExpired.ticket_id);
    // Pending/conflict previews never pruned; accepted older than 7 days pruned; recent rejected kept.
    expect(store.listPreviews().map((item) => item.id)).toEqual(['pv_0001', 'pv_0003', 'pv_0004']);

    const muchLater = new Date(NOW.getTime() + 8 * 24 * 3600 * 1000);
    store.prune(muchLater);
    expect(store.listPreviews().map((item) => item.id)).toEqual(['pv_0001', 'pv_0004']);
  });
});

// ---------------------------------------------------------------------------
// TicketStore: previews + serialization
// ---------------------------------------------------------------------------

describe('TicketStore previews', () => {
  it('adds, reads, lists, updates and removes previews', () => {
    const store = new TicketStore();
    const p1 = preview({ id: 'pv_0001' });
    const p2 = preview({ id: 'pv_0002', board_id: 'b2', status: 'accepted' });
    store.addPreview(p1);
    store.addPreview(p2);

    expect(store.getPreview('pv_0001')).toEqual(p1);
    expect(store.getPreview('nope')).toBeUndefined();
    expect(store.listPreviews().map((p) => p.id)).toEqual(['pv_0001', 'pv_0002']);
    expect(store.listPreviews('b1').map((p) => p.id)).toEqual(['pv_0001']);
    expect(store.listPreviews(undefined, 'accepted').map((p) => p.id)).toEqual(['pv_0002']);
    expect(store.listPreviews('b1', 'accepted')).toEqual([]);

    // Re-adding the same id replaces the stored preview.
    store.addPreview(preview({ id: 'pv_0001', description: 'replaced' }));
    expect(store.getPreview('pv_0001')!.description).toBe('replaced');

    const updated = store.updatePreview('pv_0001', { status: 'rejected', error: 'nope', id: 'hijack' });
    expect(updated).toMatchObject({ id: 'pv_0001', status: 'rejected', error: 'nope' });
    expect(store.getPreview('pv_0001')!.status).toBe('rejected');
    expect(store.updatePreview('missing', { status: 'accepted' })).toBeUndefined();

    // Returned copies are detached from store state.
    updated!.status = 'pending';
    expect(store.getPreview('pv_0001')!.status).toBe('rejected');

    expect(store.removePreview('pv_0002')).toBe(true);
    expect(store.removePreview('pv_0002')).toBe(false);
    expect(store.listPreviews().map((p) => p.id)).toEqual(['pv_0001']);
  });
});

describe('TicketStore serialization', () => {
  it('round-trips state and keeps sequences monotonic', () => {
    const store = new TicketStore();
    const t1 = issueTicket(store, [nodeT('a')], ['content.write'], { instruction: 'go', reference_tokens: ['ref_1'] });
    const t2 = issueTicket(store, [edgeT('e1')]);
    store.markUsed(t2.ticket_id);
    store.addPreview(preview({ id: 'pv_0003' }));

    const state1: TicketState = store.toJSON();
    expect(state1.next).toBe(3);
    expect(state1.tickets.map((ticket) => ticket.ticket_id)).toEqual([t1.ticket_id, t2.ticket_id]);
    expect(state1.previews.map((p) => p.id)).toEqual(['pv_0003']);

    const restored = TicketStore.fromJSON(JSON.parse(JSON.stringify(state1)));
    expect(restored.toJSON()).toEqual(state1);
    expect(restored.get(t1.ticket_id)!.instruction).toBe('go');
    expect(restored.get(t1.ticket_id)!.reference_tokens).toEqual(['ref_1']);
    expect(restored.get(t2.ticket_id)!.status).toBe('used');
    expect(restored.getPreview('pv_0003')).toBeDefined();

    // New ticket continues the persisted sequence, not a fresh one.
    const t3 = issueTicket(restored, [nodeT('b')]);
    expect(t3.ticket_id).toBe('tkt_0003');

    // toJSON returns detached copies.
    const snapshot = restored.toJSON();
    snapshot.tickets[0]!.status = 'revoked';
    snapshot.previews.length = 0;
    expect(restored.get(t1.ticket_id)!.status).toBe('active');
    expect(restored.getPreview('pv_0003')).toBeDefined();
  });

  it('tolerates malformed persisted state', () => {
    expect(TicketStore.fromJSON(null).toJSON()).toEqual({ next: 1, tickets: [], previews: [] });
    expect(TicketStore.fromJSON('garbage').toJSON()).toEqual({ next: 1, tickets: [], previews: [] });
    expect(TicketStore.fromJSON({ tickets: 'nope', previews: 4, next: 'x' }).toJSON()).toEqual({
      next: 1,
      tickets: [],
      previews: [],
    });

    const loaded = TicketStore.fromJSON({
      next: 1,
      tickets: [
        { ticket_id: 'tkt_0007', board_id: 'b1', target_session: 's1', targets: [nodeT('a')], allowed_capabilities: ['content.write'], status: 'active' },
        { ticket_id: '', board_id: 'b1' },
        { board_id: 'b1' },
        'not-a-ticket',
      ],
      previews: [
        { id: 'pv_0009', board_id: 'b1', status: 'pending', files: [], before_rev: 0 },
        { id: '' },
        null,
      ],
    });
    // next must advance past the highest ticket sequence suffix even when persisted next is stale.
    // Preview ids do not consume ticket sequence numbers.
    expect(loaded.toJSON().next).toBe(8);
    expect(loaded.list().map((ticket) => ticket.ticket_id)).toEqual(['tkt_0007']);
    const ticket = loaded.get('tkt_0007')!;
    expect(ticket.issued_by).toBe('human');
    expect(ticket.review_mode).toBe('direct');
    expect(ticket.status).toBe('active');
    expect(ticket.targets).toEqual([nodeT('a')]);
    expect(ticket.allowed_capabilities).toEqual(['content.write']);
    const previews = loaded.listPreviews();
    expect(previews.map((p) => p.id)).toEqual(['pv_0009']);
    expect(previews[0]!.status).toBe('pending');
    expect(previews[0]!.files).toEqual([]);
    expect(loaded.getPreview('pv_0009')!.before_rev).toBe(0);
  });

  it('constructor accepts a TicketState and rejects invalid values', () => {
    const store = new TicketStore({
      next: 5,
      tickets: [issueTicket(new TicketStore(), [nodeT('a')])],
      previews: [],
    });
    expect(store.toJSON().next).toBe(5);
    // Invalid ticket target shapes are dropped on load.
    const strict = new TicketStore({
      next: 2,
      tickets: [
        {
          ...issueTicket(new TicketStore(), [nodeT('a')]),
          targets: [nodeT('a'), { kind: 'node_lines', node_id: 'a', lines: [1] } as unknown as TicketTarget, { kind: 'unknown' } as unknown as TicketTarget],
        },
      ],
      previews: [],
    });
    expect(strict.list()[0]!.targets).toEqual([nodeT('a')]);
  });
});

// ---------------------------------------------------------------------------
// Line targets and staleness
// ---------------------------------------------------------------------------

describe('ticketLineTargets and staleLineTargets', () => {
  const RAW = 'line1\nline2\nline3\nline4\n';

  function ticketWith(targets: TicketTarget[]): Ticket {
    return issueTicket(new TicketStore(), targets, ['content.write', 'layout.write']);
  }

  it('lists node_lines targets only', () => {
    const ticket = ticketWith([
      linesT('a', [2, 3], sha('line2\nline3')),
      nodeT('b'),
      linesT('c', [1, 2]),
      edgeT('e1'),
    ]);
    expect(ticketLineTargets(ticket)).toEqual([
      { node_id: 'a', lines: [2, 3], sha256: sha('line2\nline3') },
      { node_id: 'c', lines: [1, 2] },
    ]);
    expect(ticketLineTargets(undefined)).toEqual([]);
    // Returned tuples are copies.
    const listed = ticketLineTargets(ticket);
    listed[0]!.lines[0] = 99;
    expect(ticketLineTargets(ticket)[0]!.lines[0]).toBe(2);
  });

  it('verifies sha256 against the current lines (LF and CRLF)', () => {
    const ticket = ticketWith([linesT('a', [2, 3], sha('line2\nline3'))]);
    expect(staleLineTargets(ticket, () => RAW)).toEqual([]);
    // CRLF files normalize to the same selection hash.
    expect(staleLineTargets(ticket, () => RAW.replace(/\n/g, '\r\n'))).toEqual([]);
    // Trailing newline is not an extra line: [4,4] hashes "line4".
    const lastLine = ticketWith([linesT('a', [4, 4], sha('line4'))]);
    expect(staleLineTargets(lastLine, () => RAW)).toEqual([]);
  });

  it('reports hash mismatches, missing files and out-of-range selections', () => {
    const ticket = ticketWith([
      linesT('a', [2, 3], sha('line2\nline3')),
      linesT('b', [1, 1], sha('old')),
      linesT('c', [2, 10], sha('x')),
      linesT('d', [1, 2], sha('line1\nline2')),
    ]);
    const files: Record<string, string | null> = {
      a: 'line1\nCHANGED\nline3\nline4\n',
      b: null,
      c: RAW,
      d: RAW,
    };
    const stale = staleLineTargets(ticket, (id) => files[id] ?? null);
    expect(stale).toHaveLength(3);
    expect(stale[0]).toEqual({
      node_id: 'a',
      lines: [2, 3],
      expected_sha256: sha('line2\nline3'),
      actual_sha256: sha('CHANGED\nline3'),
      reason: 'hash_mismatch',
    });
    expect(stale[1]).toEqual({
      node_id: 'b',
      lines: [1, 1],
      expected_sha256: sha('old'),
      actual_sha256: null,
      reason: 'missing_file',
    });
    expect(stale[2]).toEqual({
      node_id: 'c',
      lines: [2, 10],
      expected_sha256: sha('x'),
      actual_sha256: null,
      reason: 'lines_out_of_range',
    });
  });

  it('ignores targets without sha256 and non-line targets', () => {
    const ticket = ticketWith([linesT('a', [2, 3]), nodeT('b'), edgeT('e1')]);
    expect(staleLineTargets(ticket, () => null)).toEqual([]);
    expect(staleLineTargets(undefined, () => 'anything')).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// validateTicket
// ---------------------------------------------------------------------------

describe('validateTicket', () => {
  const ticket = () => issueTicket(new TicketStore(), [nodeT('a')], undefined, { ttl_seconds: 60 });

  it('returns null for a valid active ticket', () => {
    expect(validateTicket(ticket(), state(), 's1', NOW)).toBeNull();
    expect(validateTicket(ticket(), state(), 's1', new Date(NOW.getTime() + 59_000))).toBeNull();
  });

  it('reports each ticket-level failure with its code', () => {
    const missing = validateTicket(undefined, state(), 's1', NOW);
    expect(missing?.code).toBe(TICKET_ERROR_CODES.invalid);
    expect(missing?.code).toBe('TICKET_INVALID');

    const wrongBoard = validateTicket(ticket(), state({ boardId: 'other' }), 's1', NOW);
    expect(wrongBoard?.code).toBe('TICKET_SCOPE');

    const wrongSession = validateTicket(ticket(), state(), 'intruder', NOW);
    expect(wrongSession?.code).toBe('TICKET_SCOPE');

    const used = { ...ticket(), status: 'used' as const };
    expect(validateTicket(used, state(), 's1', NOW)?.code).toBe('TICKET_USED');

    const revoked = { ...ticket(), status: 'revoked' as const };
    expect(validateTicket(revoked, state(), 's1', NOW)?.code).toBe('TICKET_REVOKED');

    const expired = validateTicket(ticket(), state(), 's1', new Date(NOW.getTime() + 61_000));
    expect(expired?.code).toBe('TICKET_EXPIRED');
    // Exactly at expiry counts as expired.
    expect(validateTicket(ticket(), state(), 's1', new Date(NOW.getTime() + 60_000))?.code).toBe('TICKET_EXPIRED');

    const badDate = { ...ticket(), expires_at: 'garbage' };
    expect(validateTicket(badDate, state(), 's1', NOW)?.code).toBe('TICKET_EXPIRED');
  });
});

// ---------------------------------------------------------------------------
// splitOpsByTicket: ticket-level
// ---------------------------------------------------------------------------

describe('splitOpsByTicket ticket-level failures', () => {
  it('returns ok:false with empty lists for missing/expired/used/revoked/wrong scope tickets', () => {
    const store = new TicketStore();
    const ops = [updateBody('a')];

    const missing = splitOpsByTicket(undefined, ops, state(), 's1', NOW);
    expect(missing.ok).toBe(false);
    expect(missing.error?.code).toBe('TICKET_INVALID');
    expect(missing.allowed).toEqual([]);
    expect(missing.outOfScope).toEqual([]);

    const ticket = issueTicket(store, [nodeT('a')], undefined, { ttl_seconds: 60 });

    const wrongBoard = splitOpsByTicket(ticket, ops, state({ boardId: 'b2' }), 's1', NOW);
    expect(wrongBoard.ok).toBe(false);
    expect(wrongBoard.error?.code).toBe('TICKET_SCOPE');

    const wrongSession = splitOpsByTicket(ticket, ops, state(), 's2', NOW);
    expect(wrongSession.ok).toBe(false);
    expect(wrongSession.error?.code).toBe('TICKET_SCOPE');

    const expired = splitOpsByTicket(ticket, ops, state(), 's1', new Date(NOW.getTime() + 120_000));
    expect(expired.ok).toBe(false);
    expect(expired.error?.code).toBe('TICKET_EXPIRED');

    store.markUsed(ticket.ticket_id);
    const used = splitOpsByTicket(store.get(ticket.ticket_id), ops, state(), 's1', NOW);
    expect(used.ok).toBe(false);
    expect(used.error?.code).toBe('TICKET_USED');

    const revokedTicket = issueTicket(store, [nodeT('a')]);
    store.revoke(revokedTicket.ticket_id);
    const revoked = splitOpsByTicket(store.get(revokedTicket.ticket_id), ops, state(), 's1', NOW);
    expect(revoked.ok).toBe(false);
    expect(revoked.error?.code).toBe('TICKET_REVOKED');
  });

  it('fails with TICKET_STALE when lineRead detects a changed selection', () => {
    const store = new TicketStore();
    const raw = 'l1\nl2\nl3\nl4\n';
    const ticket = issueTicket(store, [linesT('a', [2, 3], sha('l2\nl3'))], ['content.write']);
    const ops = [replaceLines('a', 2, 3)];

    // Fresh content: ok.
    const fresh = splitOpsByTicket(ticket, ops, state({ lineRead: () => raw }), 's1', NOW);
    expect(fresh.ok).toBe(true);
    expect(fresh.allowed.map((item) => item.index)).toEqual([0]);

    // Changed content: whole ticket fails before per-op analysis.
    const changed = splitOpsByTicket(ticket, ops, state({ lineRead: () => 'l1\nCHANGED\nl3\nl4\n' }), 's1', NOW);
    expect(changed.ok).toBe(false);
    expect(changed.error?.code).toBe('TICKET_STALE');
    expect(changed.allowed).toEqual([]);
    expect(changed.outOfScope).toEqual([]);
    const details = changed.error?.details as { ticket_id?: string; stale?: { node_id: string; reason: string }[] };
    expect(details.ticket_id).toBe(ticket.ticket_id);
    expect(details.stale?.[0]).toMatchObject({ node_id: 'a', reason: 'hash_mismatch' });

    // Missing file: stale too.
    const missing = splitOpsByTicket(ticket, ops, state({ lineRead: () => null }), 's1', NOW);
    expect(missing.ok).toBe(false);
    expect(missing.error?.code).toBe('TICKET_STALE');

    // Without lineRead the stale check is left to the caller.
    const unchecked = splitOpsByTicket(ticket, ops, state(), 's1', NOW);
    expect(unchecked.ok).toBe(true);
    expect(unchecked.allowed.map((item) => item.index)).toEqual([0]);

    // Stale fails the whole ticket even when the op is unrelated to the node lines.
    const unrelated = splitOpsByTicket(ticket, [updateBody('a')], state({ lineRead: () => 'x\n' }), 's1', NOW);
    expect(unrelated.ok).toBe(false);
    expect(unrelated.error?.code).toBe('TICKET_STALE');

    // Tickets without sha256 are never stale.
    const noSha = issueTicket(store, [linesT('a', [2, 3])], ['content.write']);
    const uncheckedNoSha = splitOpsByTicket(noSha, ops, state({ lineRead: () => null }), 's1', NOW);
    expect(uncheckedNoSha.ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// splitOpsByTicket: target kinds
// ---------------------------------------------------------------------------

describe('splitOpsByTicket node target', () => {
  it('allows all content/layout ops on the node and rejects others', () => {
    const store = new TicketStore();
    const ticket = issueTicket(store, [nodeT('a')]); // default: layout.write + content.write
    const ops: CanvasOp[] = [
      updateBody('a'),
      updateNodeContent('a'),
      replaceLines('a', 1, 2),
      {
        op: 'append_directive',
        node_id: 'a',
        text: 'do',
      },
      { op: 'attach_artifact', node_id: 'a', output: { path: 'out/a.png' } },
      setNodeLayout('a'),
      updateBody('b'), // index 6: wrong node
      { op: 'remove_node', node_id: 'a' }, // index 7: needs topology.write
    ];
    const split = splitOpsByTicket(ticket, ops, state(), 's1', NOW);
    expect(split.ok).toBe(true);
    expect(split.allowed.map((item) => item.index)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(split.outOfScope.map((item) => item.index)).toEqual([6, 7]);
    expect(split.outOfScope[0]!.code).toBe('OUT_OF_SCOPE');
    expect(split.outOfScope[0]!.reason).toContain('超出票据范围');
    expect(split.outOfScope[1]!.code).toBe('CAPABILITY');
    expect(split.outOfScope[1]!.reason).toContain('topology.write');
    // Allowed entries carry the op permission.
    expect(split.allowed[0]!.req.requirements).toEqual([['content.write']]);
    expect(split.allowed[5]!.req.requirements).toEqual([['layout.write']]);
  });

  it('honours explicit allowed_capabilities', () => {
    const store = new TicketStore();
    const ticket = issueTicket(store, [nodeT('a')], ['topology.write']);
    const ops: CanvasOp[] = [
      { op: 'remove_node', node_id: 'a' },
      updateBody('a'),
      { op: 'add_node', node: { title: 'N' }, layout: { group_id: 'g1' } },
    ];
    const split = splitOpsByTicket(ticket, ops, state(), 's1', NOW);
    expect(split.allowed.map((item) => item.index)).toEqual([0]);
    expect(split.outOfScope.map((item) => item.code)).toEqual(['CAPABILITY', 'OUT_OF_SCOPE']);
  });

  it('splits update_node content vs status requirements', () => {
    const store = new TicketStore();
    const contentOnly = issueTicket(store, [nodeT('a')]);
    const ops: CanvasOp[] = [updateNodeContent('a'), updateNodeStatus('a'), { op: 'update_node', node_id: 'a', patch: { title: 'T', status: 'done' } }];
    const split = splitOpsByTicket(contentOnly, ops, state(), 's1', NOW);
    expect(split.allowed.map((item) => item.index)).toEqual([0]);
    expect(split.outOfScope.map((item) => item.code)).toEqual(['CAPABILITY', 'CAPABILITY']);

    const withReport = issueTicket(store, [nodeT('a')], ['content.write', 'runtime.report']);
    const split2 = splitOpsByTicket(withReport, ops, state(), 's1', NOW);
    expect(split2.allowed.map((item) => item.index)).toEqual([0, 1, 2]);
    expect(split2.outOfScope).toEqual([]);
  });

  it('keeps deterministic indices and does not mutate inputs', () => {
    const store = new TicketStore();
    const ticket = issueTicket(store, [nodeT('a')]);
    const ops: CanvasOp[] = [updateBody('a'), updateBody('b'), updateBody('a'), updateBody('b')];
    const frozenOps = JSON.parse(JSON.stringify(ops));
    const split = splitOpsByTicket(ticket, ops, state(), 's1', NOW);
    expect(split.allowed.map((item) => item.index)).toEqual([0, 2]);
    expect(split.outOfScope.map((item) => item.index)).toEqual([1, 3]);
    expect(ops).toEqual(frozenOps);
    expect(split.allowed[0]!.op).toEqual(ops[0]);
    // Empty ops list is trivially ok.
    expect(splitOpsByTicket(ticket, [], state(), 's1', NOW)).toEqual({ ok: true, allowed: [], outOfScope: [] });
  });

  it('rejects freeze toggles through set_node_layout unless admin is allowed', () => {
    const store = new TicketStore();
    const ticket = issueTicket(store, [nodeT('a')]);
    const split = splitOpsByTicket(ticket, [setNodeLayout('a', { frozen: true })], state(), 's1', NOW);
    expect(split.allowed).toEqual([]);
    expect(split.outOfScope[0]!.code).toBe('CAPABILITY');
    const adminTicket = issueTicket(store, [nodeT('a')], ['layout.write', 'admin']);
    expect(splitOpsByTicket(adminTicket, [setNodeLayout('a', { frozen: true })], state(), 's1', NOW).allowed).toHaveLength(1);
  });
});

describe('splitOpsByTicket node_lines target', () => {
  it('only allows replace_node_lines inside [lines[0], lines[1]] on that node', () => {
    const store = new TicketStore();
    const ticket = issueTicket(store, [linesT('a', [5, 10])], ['content.write', 'layout.write']);
    const ops: CanvasOp[] = [
      replaceLines('a', 6, 8), // 0 allowed
      replaceLines('a', 5, 10), // 1 allowed exactly
      replaceLines('a', 1, 5), // 2 starts before
      replaceLines('a', 10, 12), // 3 ends after
      replaceLines('a', 8, 7), // 4 invalid range
      replaceLines('a', 0, 2), // 5 invalid start
      replaceLines('b', 6, 8), // 6 wrong node
      updateBody('a'), // 7 not replace_node_lines
      updateNodeContent('a'), // 8 not replace_node_lines
      setNodeLayout('a'), // 9 layout not allowed for node_lines
    ];
    const split = splitOpsByTicket(ticket, ops, state(), 's1', NOW);
    expect(split.ok).toBe(true);
    expect(split.allowed.map((item) => item.index)).toEqual([0, 1]);
    expect(split.outOfScope.map((item) => item.index)).toEqual([2, 3, 4, 5, 6, 7, 8, 9]);
    for (const item of split.outOfScope) expect(item.code).toBe('OUT_OF_SCOPE');
  });

  it('requires content.write in allowed capabilities', () => {
    const store = new TicketStore();
    const ticket = issueTicket(store, [linesT('a', [1, 3])], ['layout.write']);
    const split = splitOpsByTicket(ticket, [replaceLines('a', 1, 2)], state(), 's1', NOW);
    expect(split.allowed).toEqual([]);
    expect(split.outOfScope[0]!.code).toBe('CAPABILITY');
  });
});

describe('splitOpsByTicket edge target', () => {
  it('allows edge ops and layout on endpoints with explicit capabilities', () => {
    const store = new TicketStore();
    const ticket = issueTicket(store, [edgeT('e1')], ['topology.write', 'layout.write', 'content.write']);
    const ops: CanvasOp[] = [
      updateEdge('e1'), // 0 allowed
      removeEdge('e1'), // 1 allowed
      addEdge('a', 'b', 'e1'), // 2 allowed (same edge id)
      addEdge('a', 'b', 'e9'), // 3 new id not covered
      updateEdge('e2'), // 4 other edge
      setNodeLayout('a'), // 5 endpoint a allowed
      setNodeLayout('b'), // 6 endpoint b allowed
      setNodeLayout('c'), // 7 not an endpoint
      { op: 'set_layout', nodes: [{ id: 'a', x: 1 }] }, // 8 endpoint allowed
      { op: 'set_layout', nodes: [{ id: 'a', x: 1 }, { id: 'c', x: 2 }] }, // 9 mixed -> violates
      updateBody('a'), // 10 content on endpoint not allowed by edge target
      { op: 'remove_node', node_id: 'a' }, // 11 not allowed
      updateGroup('g1'), // 12 group op not allowed
    ];
    const split = splitOpsByTicket(ticket, ops, state(), 's1', NOW);
    expect(split.allowed.map((item) => item.index)).toEqual([0, 1, 2, 5, 6, 8]);
    expect(split.outOfScope.map((item) => item.index)).toEqual([3, 4, 7, 9, 10, 11, 12]);
    expect(split.outOfScope.every((item) => item.code === 'OUT_OF_SCOPE')).toBe(true);
  });

  it('uses the edge target default capabilities (content.write only)', () => {
    const store = new TicketStore();
    const ticket = issueTicket(store, [edgeT('e1')]);
    expect(ticket.allowed_capabilities).toEqual(['content.write']);
    const split = splitOpsByTicket(ticket, [updateEdge('e1'), setNodeLayout('a')], state(), 's1', NOW);
    expect(split.allowed).toEqual([]);
    expect(split.outOfScope.map((item) => item.code)).toEqual(['CAPABILITY', 'CAPABILITY']);
  });

  it('handles edge targets missing from the graph', () => {
    const store = new TicketStore();
    const ticket = issueTicket(store, [edgeT('ghost')], ['topology.write', 'layout.write']);
    const split = splitOpsByTicket(ticket, [updateEdge('ghost'), setNodeLayout('a')], state(), 's1', NOW);
    expect(split.allowed.map((item) => item.index)).toEqual([0]);
    expect(split.outOfScope.map((item) => item.index)).toEqual([1]);
  });
});

describe('splitOpsByTicket group target', () => {
  const caps: Capability[] = ['topology.write', 'layout.write', 'content.write'];

  it('allows group layout ops and node ops for member nodes', () => {
    const store = new TicketStore();
    const ticket = issueTicket(store, [groupT('g1')], caps); // g1 = {a, b}
    const ops: CanvasOp[] = [
      updateGroup('g1'), // 0 allowed
      removeGroup('g1'), // 1 allowed
      { op: 'set_layout', groups: [{ id: 'g1', x: 1 }] }, // 2 allowed
      setNodeLayout('a'), // 3 allowed
      updateBody('b'), // 4 allowed
      { op: 'remove_node', node_id: 'a' }, // 5 allowed
      addNode('n1', 'g1'), // 6 allowed (new node placed in g1)
      updateNodeStatus('a'), // 7 runtime cap missing
      setNodeLayout('c'), // 8 not in group
      updateGroup('g2'), // 9 other group
      addNode('n2', 'g2'), // 10 other group
      updateEdge('e1'), // 11 edge ops not covered by group ticket
      addEdge('a', 'b'), // 12 not covered
      updateBody('c'), // 13 not in group
    ];
    const split = splitOpsByTicket(ticket, ops, state(), 's1', NOW);
    expect(split.allowed.map((item) => item.index)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(split.outOfScope[0]).toMatchObject({ index: 7, code: 'CAPABILITY' });
    for (const item of split.outOfScope.slice(1)) {
      expect(item.code).toBe('OUT_OF_SCOPE');
    }
    expect(split.outOfScope.map((item) => item.index)).toEqual([7, 8, 9, 10, 11, 12, 13]);
  });

  it('default caps allow group layout and content ops but not topology', () => {
    const store = new TicketStore();
    const ticket = issueTicket(store, [groupT('g1')]);
    expect(ticket.allowed_capabilities).toEqual(['layout.write', 'content.write']);
    const split = splitOpsByTicket(
      ticket,
      [updateGroup('g1'), updateBody('a'), { op: 'remove_node', node_id: 'a' }, addNode('n1', 'g1')],
      state(),
      's1',
      NOW,
    );
    expect(split.allowed.map((item) => item.index)).toEqual([0, 1]);
    expect(split.outOfScope.map((item) => item.code)).toEqual(['CAPABILITY', 'CAPABILITY']);
  });

  it('filters set_layout across a group target', () => {
    const store = new TicketStore();
    const ticket = issueTicket(store, [groupT('g1')], caps);
    const ops: CanvasOp[] = [
      { op: 'set_layout', groups: [{ id: 'g1', x: 9 }], nodes: [{ id: 'a', x: 1 }] },
      { op: 'set_layout', groups: [{ id: 'g1' }], nodes: [{ id: 'c' }] },
    ];
    const split = splitOpsByTicket(ticket, ops, state(), 's1', NOW);
    expect(split.allowed.map((item) => item.index)).toEqual([0]);
    expect(split.outOfScope.map((item) => item.index)).toEqual([1]);
  });
});

describe('splitOpsByTicket region target', () => {
  const caps: Capability[] = ['topology.write', 'layout.write', 'content.write'];

  it('allows ops on listed nodes, edges inside the region, and the containing group', () => {
    const store = new TicketStore();
    const ticket = issueTicket(store, [regionT(['a', 'b'])], caps);
    const ops: CanvasOp[] = [
      updateBody('a'), // 0 allowed
      setNodeLayout('b'), // 1 allowed
      { op: 'remove_node', node_id: 'a' }, // 2 allowed
      updateEdge('e1'), // 3 a->b allowed
      addEdge('a', 'b'), // 4 allowed
      { op: 'update_edge', edge_id: 'e1', patch: { label: 'x' } }, // 5 allowed
      updateBody('c'), // 6 c not listed
      updateEdge('e2'), // 7 b->c, c not listed
      addEdge('a', 'c'), // 8 c not listed
      { op: 'update_edge', edge_id: 'e1', patch: { to: 'c' } }, // 9 rewires to c -> outside
      updateGroup('g1'), // 10 group containing a,b allowed
      updateGroup('g2'), // 11 not allowed
      { op: 'set_layout', groups: [{ id: 'g1', x: 1 }] }, // 12 allowed
      setNodeLayout('c'), // 13 not listed
      addNode('n1', 'g1'), // 14 new node id not listed
    ];
    const split = splitOpsByTicket(ticket, ops, state(), 's1', NOW);
    expect(split.allowed.map((item) => item.index)).toEqual([0, 1, 2, 3, 4, 5, 10, 12]);
    expect(split.outOfScope.map((item) => item.index)).toEqual([6, 7, 8, 9, 11, 13, 14]);
    expect(split.outOfScope.every((item) => item.code === 'OUT_OF_SCOPE')).toBe(true);
  });

  it('edges inside the region are allowed even when endpoints are listed in reverse order', () => {
    const store = new TicketStore();
    const ticket = issueTicket(store, [regionT(['b', 'a'])], ['topology.write']);
    const split = splitOpsByTicket(ticket, [updateEdge('e1')], state(), 's1', NOW);
    expect(split.allowed.map((item) => item.index)).toEqual([0]);
  });

  it('region ticket with no listed nodes allows no node/edge ops', () => {
    const store = new TicketStore();
    const ticket = issueTicket(store, [regionT([])], caps);
    const split = splitOpsByTicket(ticket, [updateBody('a'), updateGroup('g1')], state(), 's1', NOW);
    expect(split.allowed).toEqual([]);
    expect(split.outOfScope.map((item) => item.code)).toEqual(['OUT_OF_SCOPE', 'OUT_OF_SCOPE']);
  });
});

describe('splitOpsByTicket node_image target', () => {
  it('allows only artifact ops on the image node', () => {
    const store = new TicketStore();
    const ticket = issueTicket(store, [imageT('a', 'img_1')]);
    expect(ticket.allowed_capabilities).toEqual(['content.write']);
    const ops: CanvasOp[] = [
      { op: 'attach_artifact', node_id: 'a', output: { path: 'out/a.png' } }, // 0 allowed
      { op: 'detach_artifact', node_id: 'a', output_id: 'img_1' }, // 1 allowed
      { op: 'pin_artifact', node_id: 'a', output_id: 'img_1' }, // 2 allowed
      { op: 'attach_artifact', node_id: 'b', output: { path: 'out/b.png' } }, // 3 other node
      updateBody('a'), // 4 not artifact op
      setNodeLayout('a'), // 5 layout not allowed by target
    ];
    const split = splitOpsByTicket(ticket, ops, state(), 's1', NOW);
    expect(split.allowed.map((item) => item.index)).toEqual([0, 1, 2]);
    expect(split.outOfScope.map((item) => item.index)).toEqual([3, 4, 5]);
    expect(split.outOfScope.map((item) => item.code)).toEqual(['OUT_OF_SCOPE', 'OUT_OF_SCOPE', 'CAPABILITY']);

    // A layout-capable node_image ticket still cannot run layout ops.
    const layoutImage = issueTicket(store, [imageT('a')], ['content.write', 'layout.write']);
    const split2 = splitOpsByTicket(layoutImage, [setNodeLayout('a')], state(), 's1', NOW);
    expect(split2.outOfScope[0]!.code).toBe('OUT_OF_SCOPE');
  });
});

describe('splitOpsByTicket board target', () => {
  it('covers every target but still enforces capabilities and humanOnly', () => {
    const store = new TicketStore();
    const ticket = issueTicket(store, [boardT]);
    expect(ticket.allowed_capabilities).toEqual(['layout.write', 'content.write']);
    const ops: CanvasOp[] = [
      updateBody('a'), // 0 allowed
      updateBody('e'), // 1 allowed
      updateGroup('g2'), // 2 allowed
      { op: 'remove_node', node_id: 'a' }, // 3 needs topology
      { op: 'set_paused', paused: true }, // 4 needs runtime.write
      { op: 'gate_decision', node_id: 'b', decision: 'approve' }, // 5 humanOnly
      updateNodeStatus('a'), // 6 needs runtime
    ];
    const split = splitOpsByTicket(ticket, ops, state(), 's1', NOW);
    expect(split.allowed.map((item) => item.index)).toEqual([0, 1, 2]);
    expect(split.outOfScope.map((item) => item.code)).toEqual([
      'CAPABILITY',
      'CAPABILITY',
      'HUMAN_ONLY',
      'CAPABILITY',
    ]);
  });

  it('allows role-gate decisions but never human gates; freeze needs admin', () => {
    const store = new TicketStore();
    const ticket = issueTicket(store, [boardT], [
      'topology.write',
      'layout.write',
      'content.write',
      'runtime.write',
      'review.write',
    ]);
    const ops: CanvasOp[] = [
      { op: 'gate_decision', node_id: 'b', decision: 'approve' }, // 0 human gate
      { op: 'gate_decision', node_id: 'f', decision: 'reject' }, // 1 unset gate_mode
      { op: 'gate_decision', node_id: 'd', decision: 'approve' }, // 2 role gate
      { op: 'remove_node', node_id: 'e' }, // 3 topology allowed
      { op: 'set_frozen', target_kind: 'node', target_id: 'e', frozen: true }, // 4 admin not granted
      { op: 'set_paused', paused: false }, // 5 runtime allowed
    ];
    const split = splitOpsByTicket(ticket, ops, state(), 's1', NOW);
    expect(split.allowed.map((item) => item.index)).toEqual([2, 3, 5]);
    expect(split.outOfScope.map((item) => item.index)).toEqual([0, 1, 4]);
    expect(split.outOfScope[0]!.code).toBe('HUMAN_ONLY');
    expect(split.outOfScope[1]!.code).toBe('HUMAN_ONLY');
    expect(split.outOfScope[2]!.code).toBe('CAPABILITY');

    const adminTicket = issueTicket(store, [boardT], ['admin']);
    expect(
      splitOpsByTicket(
        adminTicket,
        [{ op: 'set_frozen', target_kind: 'node', target_id: 'e', frozen: true }],
        state(),
        's1',
        NOW,
      ).allowed,
    ).toHaveLength(1);
  });
});

describe('splitOpsByTicket gate_decision humanOnly', () => {
  it('rejects human gates even when review.write is allowed and the node is targeted', () => {
    const store = new TicketStore();
    const ticket = issueTicket(store, [nodeT('b')], ['content.write', 'layout.write', 'review.write']);
    const split = splitOpsByTicket(ticket, [{ op: 'gate_decision', node_id: 'b', decision: 'approve' }], state(), 's1', NOW);
    expect(split.allowed).toEqual([]);
    expect(split.outOfScope[0]!.code).toBe('HUMAN_ONLY');
  });

  it('allows role gates when the node ticket covers them and review.write is allowed', () => {
    const store = new TicketStore();
    const ticket = issueTicket(store, [nodeT('d')], ['review.write']);
    const split = splitOpsByTicket(ticket, [{ op: 'gate_decision', node_id: 'd', decision: 'approve' }], state(), 's1', NOW);
    expect(split.allowed.map((item) => item.index)).toEqual([0]);
    expect(split.outOfScope).toEqual([]);
  });
});
