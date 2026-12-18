/**
 * Stage 5 — the automation engine extracted from `store.ts` is pure and
 * unit-testable: rules, readiness, gate routing and notified-key bookkeeping.
 */
import { describe, expect, it } from 'vitest';
import {
  automationNodeStatus,
  evaluateEdgeCondition,
  evaluateStatusExpr,
  planAutomation,
  resolveGateNotifyTargets,
  type AutomationNodeView,
  type AutomationPlanContext,
} from '../../packages/core/src/index';
import type { AclConfig, BoardGraph, LayoutData, ParsedNode } from '../../packages/core/src/index';

const ACL: AclConfig = { schema_version: 1, mode: 'role_based', sessions: {}, auto_grants: [] };
const LAYOUT: LayoutData = { schema_version: 1, rev: 1, groups: [], notes: [], nodes: {} };

function graph(over: Partial<BoardGraph> = {}): BoardGraph {
  return { schema_version: 1, board_id: 'b', paused: false, nodes: [], edges: [], ...over };
}

function parsed(over: Partial<ParsedNode> = {}): ParsedNode {
  return {
    raw: '',
    body: '',
    bodyStartLine: 1,
    totalLines: 1,
    hasFrontmatter: true,
    frontmatter: null,
    frontmatterRaw: '',
    bodySha256: '',
    title: 'N',
    status: 'pending',
    summary: '',
    tags: [],
    owner_session: null,
    owner_role: null,
    blocker_reason: null,
    next_action: null,
    outputs: [],
    directives: [],
    issues: [],
    degraded: false,
    ...over,
  };
}

function node(id: string, over: Partial<AutomationNodeView> & { status?: ParsedNode['status'] } = {}): AutomationNodeView {
  const { status = 'pending', ...rest } = over;
  return {
    id,
    sourceRel: `workflows/b/nodes/${id}.md`,
    internal: true,
    exists: true,
    raw: `---\nid: ${id}\ntitle: ${id}\nstatus: ${status}\n---\n# ${id}\n`,
    parsed: parsed({ title: id, status }),
    ...rest,
  };
}

function plan(over: Partial<AutomationPlanContext> = {}) {
  return planAutomation({
    graph: graph(),
    layout: LAYOUT,
    acl: ACL,
    boardTitle: '画板',
    dirExists: true,
    graphBroken: false,
    notified: {},
    now: '2026-05-05T00:00:00.000Z',
    nodes: new Map(),
    isFrozen: () => false,
    ...over,
  });
}

describe('Stage 5 automation: expressions', () => {
  it('evaluates &&-joined status expressions and rejects anything else', () => {
    expect(evaluateStatusExpr("status == 'failed'", 'failed')).toBe(true);
    expect(evaluateStatusExpr('status == failed', 'failed')).toBe(true);
    expect(evaluateStatusExpr('status != done', 'running')).toBe(true);
    expect(evaluateStatusExpr('status != done', 'done')).toBe(false);
    expect(evaluateStatusExpr("status == 'failed' && status != 'done'", 'failed')).toBe(true);
    expect(evaluateStatusExpr("status == 'failed' && status == 'blocked'", 'failed')).toBe(false);
    expect(evaluateStatusExpr("status == 'failed' || status == 'blocked'", 'blocked')).toBe(false);
    expect(evaluateStatusExpr('status in done', 'done')).toBe(false);
    expect(evaluateStatusExpr('', 'done')).toBe(false);
  });

  it('evaluates edge conditions including node.<id>.status', () => {
    const statusOf = (id: string) => (id === 'a' ? 'done' : id === 'b' ? 'running' : null);
    expect(evaluateEdgeCondition('', 'a', 'b', statusOf as any)).toBe(true);
    expect(evaluateEdgeCondition("from.status == 'done'", 'a', 'b', statusOf as any)).toBe(true);
    expect(evaluateEdgeCondition("source.status == 'done'", 'a', 'b', statusOf as any)).toBe(true);
    expect(evaluateEdgeCondition("status == 'done'", 'a', 'b', statusOf as any)).toBe(true);
    expect(evaluateEdgeCondition("node.b.status == 'running'", 'a', 'b', statusOf as any)).toBe(true);
    expect(evaluateEdgeCondition("node.b.status == 'done'", 'a', 'b', statusOf as any)).toBe(false);
    expect(evaluateEdgeCondition("node.zzz.status == 'done'", 'a', 'b', statusOf as any)).toBe(false);
    expect(evaluateEdgeCondition("from.status == 'done' && node.b.status == 'running'", 'a', 'b', statusOf as any)).toBe(true);
  });
});

describe('Stage 5 automation: gate routing', () => {
  it('routes to owner, role holders, then pipeline_controller', () => {
    const gate = { id: 'g', kind: 'gate', gate_mode: 'role:qc' } as any;
    const acl: AclConfig = {
      schema_version: 1,
      mode: 'role_based',
      sessions: {
        's-owner': { roles: [] },
        's-qc': { roles: ['qc'] },
        's-other': { roles: ['worker'] },
      },
      auto_grants: [],
    };
    expect([...resolveGateNotifyTargets({ graphNode: gate, ownerSession: 's-owner', acl })].sort()).toEqual([
      's-owner',
      's-qc',
    ]);
    // Fallback to pipeline_controller when nothing else matches.
    const noMatch: AclConfig = { ...acl, sessions: { 's-ctrl': { roles: ['pipeline_controller'] } } };
    expect(resolveGateNotifyTargets({ graphNode: gate, ownerSession: null, acl: noMatch })).toEqual(['s-ctrl']);
    // Human gates with an owner only notify the owner.
    const humanGate = { id: 'g', kind: 'gate', gate_mode: 'human' } as any;
    expect(resolveGateNotifyTargets({ graphNode: humanGate, ownerSession: 's-owner', acl })).toEqual(['s-owner']);
  });

  it('defaults an unparsed runtime status to pending', () => {
    expect(automationNodeStatus(null)).toBe('pending');
    expect(automationNodeStatus(node('a', { parsed: null }))).toBe('pending');
    expect(automationNodeStatus(node('a', { status: 'running' }))).toBe('running');
  });
});

describe('Stage 5 automation: planner', () => {
  it('stays inert on paused boards and broken graph blocks', () => {
    const nodes = new Map([['a', node('a', { status: 'done' })], ['b', node('b')]]);
    const g = graph({
      nodes: [
        { id: 'a', kind: 'step' },
        { id: 'b', kind: 'step' },
      ] as any,
      edges: [{ id: 'e1', from: 'a', to: 'b', edge_type: 'normal' }] as any,
      paused: true,
    });
    expect(plan({ graph: g, nodes }).writes.size).toBe(0);
    expect(plan({ graph: { ...g, paused: false }, nodes, graphBroken: true }).writes.size).toBe(0);
    expect(plan({ graph: { ...g, paused: false }, nodes, dirExists: false }).writes.size).toBe(0);
  });

  it('advances satisfied pending nodes and notifies owners of ready ones', () => {
    const nodes = new Map([
      ['a', node('a', { status: 'done' })],
      ['b', node('b', { parsed: parsed({ title: '执行', status: 'pending', owner_session: 's-dev' }) })],
      ['c', node('c')],
    ]);
    const g = graph({
      nodes: [
        { id: 'a', kind: 'step' },
        { id: 'b', kind: 'step' },
        { id: 'c', kind: 'step' },
      ] as any,
      edges: [
        { id: 'e1', from: 'a', to: 'b', edge_type: 'normal' },
        { id: 'e2', from: 'b', to: 'c', edge_type: 'normal' },
      ] as any,
    });
    const result = plan({ graph: g, nodes });
    expect(result.advanced).toEqual(['b']);
    expect([...result.writes.keys()]).toEqual(['workflows/b/nodes/b.md']);
    expect(result.writes.get('workflows/b/nodes/b.md')).toContain('status: ready');
    expect(result.notifications).toEqual([
      { sessionId: 's-dev', text: '[协作画布] 画板「画板」节点「执行」（b）已就绪，可以开始执行。' },
    ]);
  });

  it('moves satisfied gates to waiting_review and notifies approvers', () => {
    const nodes = new Map([
      ['a', node('a', { status: 'done' })],
      ['gate', node('gate', { parsed: parsed({ title: '验收', status: 'pending' }) })],
    ]);
    const g = graph({
      nodes: [
        { id: 'a', kind: 'step' },
        { id: 'gate', kind: 'gate', gate_mode: 'human' },
      ] as any,
      edges: [{ id: 'e1', from: 'a', to: 'gate', edge_type: 'normal' }] as any,
    });
    const acl: AclConfig = {
      schema_version: 1,
      mode: 'role_based',
      sessions: { 's-ctrl': { roles: ['pipeline_controller'] } },
      auto_grants: [],
    };
    const result = plan({ graph: g, nodes, acl });
    expect(result.advanced).toEqual(['gate']);
    expect(result.writes.get('workflows/b/nodes/gate.md')).toContain('status: waiting_review');
    expect(result.notifications[0]!.sessionId).toBe('s-ctrl');
    expect(result.notifications[0]!.text).toContain('等待审批');
  });

  it('respects conditional edge conditions and loop_back exclusions', () => {
    const nodes = new Map([
      ['a', node('a', { status: 'done' })],
      ['b', node('b')],
      ['c', node('c')],
    ]);
    const g = graph({
      nodes: [
        { id: 'a', kind: 'step' },
        { id: 'b', kind: 'step' },
        { id: 'c', kind: 'step' },
      ] as any,
      edges: [
        { id: 'e1', from: 'a', to: 'b', edge_type: 'conditional', condition: "from.status == 'done'" },
        { id: 'e2', from: 'a', to: 'c', edge_type: 'conditional', condition: "from.status == 'failed'" },
        // A loop_back edge never gates readiness.
        { id: 'e3', from: 'c', to: 'c', edge_type: 'loop_back' },
      ] as any,
    });
    const result = plan({ graph: g, nodes });
    expect(result.advanced).toEqual(['b']);
  });

  it('skips frozen, degraded, external and already-parsed-status nodes', () => {
    const nodes = new Map([
      ['a', node('a', { status: 'done' })],
      ['frozen', node('frozen')],
      ['degraded', node('degraded', { parsed: parsed({ status: 'pending', degraded: true }) })],
      ['external', node('external', { internal: false })],
      ['running', node('running', { parsed: parsed({ status: 'running' }) })],
    ]);
    const g = graph({
      nodes: ['frozen', 'degraded', 'external', 'running'].map((id) => ({ id, kind: 'step' })) as any,
      edges: ['frozen', 'degraded', 'external', 'running'].map((id, index) => ({
        id: `e${index}`,
        from: 'a',
        to: id,
        edge_type: 'normal',
      })) as any,
    });
    const result = plan({ graph: g, nodes, isFrozen: (id) => id === 'frozen' });
    expect(result.advanced).toEqual([]);
    expect(result.writes.size).toBe(0);
  });

  it('evaluates rules once per node/status and reports the effects', () => {
    const nodes = new Map([
      ['ok', node('ok', { status: 'done' })],
      ['bad', node('bad', { status: 'failed' })],
    ]);
    const g = graph({
      nodes: [
        { id: 'ok', kind: 'step' },
        { id: 'bad', kind: 'step', title: '构建' },
      ] as any,
      automation: {
        auto_advance: false,
        rules: [{ on: "status == 'failed'", notify: ['s-debug', 's-lead'], enabled: true }],
      },
    });
    const result = plan({ graph: g, nodes });
    expect(result.rules).toEqual([
      { rule: "status == 'failed'", session: 's-debug', node_id: 'bad', status: 'failed' },
      { rule: "status == 'failed'", session: 's-lead', node_id: 'bad', status: 'failed' },
    ]);
    expect(result.notifications.map((item) => item.sessionId)).toEqual(['s-debug', 's-lead']);
    expect(result.notifications[0]!.text).toBe(
      '[协作画布] 画板「画板」节点「构建」（bad）状态为 failed，命中规则 status == \'failed\'。',
    );
    expect(result.notifiedChanged).toBe(true);
    expect(result.notified).toEqual({ "status == 'failed'|bad|failed": '2026-05-05T00:00:00.000Z' });
    // Already-notified keys do not fire again.
    const again = plan({ graph: g, nodes, notified: result.notified });
    expect(again.rules).toEqual([]);
    expect(again.notifiedChanged).toBe(false);
  });

  it('ignores disabled rules and clears stale notified keys', () => {
    const nodes = new Map([['bad', node('bad', { status: 'failed' })]]);
    const g = graph({
      nodes: [{ id: 'bad', kind: 'step' }] as any,
      automation: { auto_advance: false, rules: [{ on: "status == 'failed'", notify: ['s'], enabled: false }] },
    });
    const result = plan({ graph: g, nodes, notified: { "status == 'failed'|bad|failed": 'x' } });
    expect(result.rules).toEqual([]);
    expect(result.notifiedChanged).toBe(true);
    expect(result.notified).toEqual({});
  });
});