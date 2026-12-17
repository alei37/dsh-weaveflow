import { describe, expect, it } from 'vitest';
import {
  can,
  canAny,
  checkOpPermission,
  describeOp,
  enrichPermissionTarget,
  grantsOfSession,
  isFrozenTarget,
  rolesOfSession,
  scopeMatchesTarget,
  sessionCapabilities,
  type PermissionNodeContext,
  type PermissionQuery,
  type PermissionTarget,
} from '../../packages/core/src/permissions';
import {
  CAPABILITIES,
  type AclAutoGrant,
  type AclConfig,
  type AclMode,
  type BoardGraph,
  type CanvasOp,
  type Capability,
  type Grant,
  type LayoutData,
  type NodeSummary,
  type PatchActor,
  type RolesConfig,
} from '../../packages/core/src/protocol';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const GRAPH: BoardGraph = {
  schema_version: 1,
  board_id: 'b1',
  paused: false,
  nodes: [
    { id: 'a', kind: 'step', tags: ['ui'], owner_session: 's1', group_id: 'g1' },
    { id: 'b', kind: 'gate', gate_mode: 'human', tags: [], owner_session: 's2', group_id: 'g1' },
    { id: 'c', kind: 'step', tags: ['be'], owner_session: 's9', group_id: null },
    { id: 'd', kind: 'gate', gate_mode: 'role:qc', tags: [], owner_session: 's2', group_id: null },
    { id: 'e', kind: 'step', tags: ['ui', 'be'], owner_session: 's3', group_id: 'g2' },
    { id: 'f', kind: 'gate', tags: [], owner_session: 's3', group_id: null },
  ],
  edges: [
    { id: 'e1', from: 'a', to: 'b' },
    { id: 'e2', from: 'b', to: 'c' },
    { id: 'e3', from: 'a', to: 'd' },
    { id: 'e4', from: 'b', to: 'e' },
    { id: 'e5', from: 'c', to: 'd' },
  ],
};

const LAYOUT: LayoutData = {
  schema_version: 1,
  rev: 3,
  groups: [
    { id: 'g1', label: 'G1', x: 0, y: 0, width: 600, height: 400, frozen: false },
    { id: 'g2', label: 'G2', x: 700, y: 0, width: 400, height: 400, frozen: false },
  ],
  nodes: {
    a: { x: 10, y: 10, width: 200, height: 100, group_id: 'g1', frozen: false, frozen_by: null, color: null },
    b: { x: 300, y: 10, width: 200, height: 100, group_id: 'g1', frozen: false, frozen_by: null, color: null },
    c: { x: 10, y: 200, width: 200, height: 100, group_id: null, frozen: false, frozen_by: null, color: null },
    d: { x: 300, y: 200, width: 200, height: 100, group_id: null, frozen: false, frozen_by: null, color: null },
    e: { x: 720, y: 20, width: 200, height: 100, group_id: 'g2', frozen: false, frozen_by: null, color: null },
    f: { x: 720, y: 200, width: 200, height: 100, group_id: null, frozen: false, frozen_by: null, color: null },
  },
  notes: [],
};

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function withLayout(mutate: (layout: LayoutData) => void): LayoutData {
  const layout = clone(LAYOUT);
  mutate(layout);
  return layout;
}

function summaryFor(id: string): NodeSummary {
  const node = GRAPH.nodes.find((candidate) => candidate.id === id)!;
  const layoutNode = LAYOUT.nodes[id];
  return {
    id,
    kind: node.kind,
    title: id,
    status: 'pending',
    summary: '',
    tags: (node.tags as string[] | undefined) ?? [],
    owner_session: (node.owner_session as string | null | undefined) ?? null,
    owner_role: null,
    ...(node.gate_mode ? { gate_mode: node.gate_mode } : {}),
    source: `nodes/${id}.md`,
    source_exists: true,
    internal: false,
    degraded: false,
    issues: [],
    outputs: [],
    cover: null,
    group_id: layoutNode?.group_id ?? null,
    frozen: layoutNode?.frozen === true,
    frozen_by: null,
    notes_count: 0,
    pending_proposals: 0,
    has_directives: false,
  };
}

const SUMMARIES: NodeSummary[] = GRAPH.nodes.map((node) => summaryFor(node.id));

const ROLES: RolesConfig = {
  schema_version: 1,
  roles: {
    pipeline_controller: {
      grants: [
        {
          capabilities: ['read', 'propose', 'topology.write', 'layout.write', 'runtime.write', 'content.write', 'review.write'],
          scope: '*',
        },
      ],
    },
    layout_artist: { grants: [{ capabilities: ['read', 'propose', 'layout.write'], scope: '*' }] },
    qc_reviewer: { grants: [{ capabilities: ['read', 'propose', 'review.write'], scope: '*' }] },
    worker: {
      grants: [
        { capabilities: ['read', 'propose', 'content.write', 'runtime.report', 'layout.write'], scope: 'owner:self' },
        { capabilities: ['read', 'propose', 'review.write'], scope: 'owner:self' },
      ],
    },
    observer: { grants: [{ capabilities: ['read', 'propose'], scope: '*' }] },
    admin_role: { grants: [{ capabilities: ['admin', 'read'], scope: '*' }] },
  },
};

function makeAcl(
  mode: AclMode,
  sessions: Record<string, { roles?: string[]; grants?: Grant[] }> = {},
  auto: AclAutoGrant[] = [],
): AclConfig {
  const normalized: AclConfig['sessions'] = {};
  for (const [id, binding] of Object.entries(sessions)) {
    normalized[id] = { roles: binding.roles ?? [], grants: binding.grants ?? [] };
  }
  return { schema_version: 1, mode, sessions: normalized, auto_grants: auto };
}

function query(acl: AclConfig, overrides: Partial<PermissionQuery> = {}): PermissionQuery {
  return { boardId: 'b1', graph: GRAPH, layout: LAYOUT, acl, roles: ROLES, nodes: SUMMARIES, ...overrides };
}

function ctxFor(id: string): PermissionNodeContext {
  const summary = summaryFor(id);
  return {
    id,
    kind: summary.kind,
    tags: summary.tags,
    owner_session: summary.owner_session,
    group_id: summary.group_id,
  };
}

function nodeTarget(id: string): PermissionTarget {
  return { nodeId: id, node: ctxFor(id) };
}

function groupTarget(id: string): PermissionTarget {
  return { groupId: id };
}

function edgeTarget(id: string): PermissionTarget {
  return { edgeId: id };
}

const boardTarget = (): PermissionTarget => ({ boardLevel: true });

const human: PatchActor = { kind: 'human', name: 'human' };
const system: PatchActor = { kind: 'system' };
const session = (id: string): PatchActor => ({ kind: 'session', session_id: id });

const WORKER_ACL = makeAcl('role_based', {
  s1: { roles: ['worker'] },
  s2: { roles: ['worker'] },
});

// ---------------------------------------------------------------------------
// Grants / roles / capabilities
// ---------------------------------------------------------------------------

describe('rolesOfSession, grantsOfSession, sessionCapabilities', () => {
  it('returns the roles bound to a session', () => {
    const acl = makeAcl('role_based', { s1: { roles: ['worker', 'qc_reviewer', 'worker'] } });
    expect(rolesOfSession('s1', acl)).toEqual(['worker', 'qc_reviewer']);
    expect(rolesOfSession('missing', acl)).toEqual([]);
    expect(rolesOfSession('', acl)).toEqual([]);
  });

  it('merges role grants, direct grants and auto grants in deterministic order without exact duplicates', () => {
    const acl = makeAcl(
      'role_based',
      {
        s1: {
          roles: ['worker', 'layout_artist'],
          grants: [
            { capabilities: ['topology.write'], scope: 'group:g1' },
            { capabilities: ['content.write', 'layout.write'], scope: 'owner:self' }, // duplicate of role grant subset
          ],
        },
        s2: { roles: ['observer'] },
      },
      [
        { session_id: 's1', capabilities: ['runtime.write'], scope: '*', granted_at: '2026-01-01T00:00:00.000Z' },
        { session_id: 's2', capabilities: ['admin'], scope: '*' },
      ],
    );
    const grants = grantsOfSession('s1', acl, ROLES);
    // worker role grants (2) + layout_artist (1) + direct (2) + auto (1)
    expect(grants.map((grant) => grant.scope)).toEqual(['owner:self', 'owner:self', '*', 'group:g1', 'owner:self', '*']);
    expect(grants[0]!.capabilities).toContain('content.write');
    expect(grants[1]!.capabilities).toEqual(['read', 'propose', 'review.write']);
    expect(grants[2]!.capabilities).toEqual(['read', 'propose', 'layout.write']);
    expect(grants[3]!.capabilities).toEqual(['topology.write']);
    expect(grants[5]!.capabilities).toEqual(['runtime.write']);
    // unrelated auto grant excluded
    expect(grantsOfSession('s2', acl, ROLES).map((grant) => grant.capabilities)).toEqual([
      ['read', 'propose'],
      ['admin'],
    ]);
  });

  it('ignores unknown roles and filters invalid capabilities', () => {
    const acl = makeAcl('role_based', {
      s1: { roles: ['nope'], grants: [{ capabilities: ['bogus' as Capability, 'content.write'], scope: '*' }] },
    });
    expect(grantsOfSession('s1', acl, ROLES)).toEqual([{ capabilities: ['content.write'], scope: '*' }]);
    expect(sessionCapabilities('s1', acl, ROLES)).toEqual(['read', 'propose', 'content.write']);
  });

  it('derives session capabilities in canonical order', () => {
    const acl = makeAcl('role_based', { s1: { roles: ['worker'] } });
    expect(sessionCapabilities('s1', acl, ROLES)).toEqual([
      'read',
      'propose',
      'layout.write',
      'content.write',
      'runtime.report',
      'review.write',
    ]);
    expect(sessionCapabilities('unknown', makeAcl('role_based'), ROLES)).toEqual(['read', 'propose']);
  });

  it('open mode grants every non-admin capability on * to any session', () => {
    const acl = makeAcl('open');
    const expected = CAPABILITIES.filter((cap) => cap !== 'admin');
    expect(sessionCapabilities('anyone', acl, ROLES)).toEqual([...expected]);
    const grants = grantsOfSession('anyone', acl, ROLES);
    expect(grants).toHaveLength(1);
    expect(grants[0]).toEqual({ capabilities: [...expected], scope: '*' });

    const q = query(acl);
    const actor = session('anyone');
    for (const cap of ['topology.write', 'layout.write', 'content.write', 'runtime.write', 'runtime.report', 'review.write'] as Capability[]) {
      expect(can(actor, cap, nodeTarget('a'), q).allowed).toBe(true);
      expect(can(actor, cap, boardTarget(), q).allowed).toBe(true);
    }
    const admin = can(actor, 'admin', boardTarget(), q);
    expect(admin.allowed).toBe(false);
    expect(admin.code).toBe('FORBIDDEN');
    expect(can(human, 'admin', boardTarget(), q).allowed).toBe(true);
  });

  it('admin is recognized but human-only: sessions never pass admin even with an explicit role grant', () => {
    const acl = makeAcl('open', { s1: { roles: ['admin_role'] } });
    // The grant is visible to capability discovery...
    expect(sessionCapabilities('s1', acl, ROLES)).toContain('admin');
    expect(sessionCapabilities('s2', acl, ROLES)).not.toContain('admin');
    const q = query(acl);
    // ...but evaluation denies admin for every non-human actor.
    const explicit = can(session('s1'), 'admin', boardTarget(), q);
    expect(explicit.allowed).toBe(false);
    expect(explicit.code).toBe('FORBIDDEN');
    expect(can(session('s2'), 'admin', boardTarget(), q).allowed).toBe(false);
    expect(can(human, 'admin', boardTarget(), q).allowed).toBe(true);
  });

  it('strict mode uses the same role/grant union as role_based', () => {
    const acl = makeAcl('strict', { s1: { roles: ['layout_artist'] } });
    expect(sessionCapabilities('s1', acl, ROLES)).toEqual(['read', 'propose', 'layout.write']);
    const q = query(acl);
    expect(can(session('s1'), 'layout.write', nodeTarget('a'), q).allowed).toBe(true);
    expect(can(session('s1'), 'content.write', nodeTarget('a'), q).allowed).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// can / canAny basics
// ---------------------------------------------------------------------------

describe('can: actors and implicit capabilities', () => {
  it('human and system actors pass every capability (including admin) on frozen targets', () => {
    const layout = withLayout((l) => {
      l.nodes.a!.frozen = true;
      l.groups[0]!.frozen = true;
    });
    const q = query(makeAcl('role_based'), { layout });
    for (const cap of CAPABILITIES) {
      expect(can(human, cap, nodeTarget('a'), q).allowed).toBe(true);
      expect(can(system, cap, nodeTarget('a'), q).allowed).toBe(true);
      expect(can(human, cap, groupTarget('g1'), q).allowed).toBe(true);
      expect(can(human, cap, boardTarget(), q).allowed).toBe(true);
    }
  });

  it('read and propose are implicit for any session, even with no grants and on frozen targets', () => {
    const layout = withLayout((l) => {
      l.nodes.a!.frozen = true;
    });
    const q = query(makeAcl('role_based', { s1: { roles: ['observer'] } }), { layout });
    expect(can(session('s1'), 'read', nodeTarget('a'), q).allowed).toBe(true);
    expect(can(session('s1'), 'propose', nodeTarget('a'), q).allowed).toBe(true);
    expect(can(session('nobody'), 'read', nodeTarget('a'), q).allowed).toBe(true);
    expect(can(session('nobody'), 'propose', boardTarget(), q).allowed).toBe(true);
    expect(can(session('nobody'), 'content.write', nodeTarget('a'), q).allowed).toBe(false);
  });

  it('rejects unknown capabilities and sessions without a session id', () => {
    const q = query(makeAcl('role_based'));
    const unknown = can(session('s1'), 'bogus' as Capability, nodeTarget('a'), q);
    expect(unknown.allowed).toBe(false);
    expect(unknown.code).toBe('UNKNOWN_CAPABILITY');
    const noId = can({ kind: 'session' }, 'content.write', nodeTarget('a'), q);
    expect(noId.allowed).toBe(false);
    expect(noId.code).toBe('SESSION_REQUIRED');
  });

  it('observer role gets read/propose only', () => {
    const q = query(makeAcl('role_based', { s1: { roles: ['observer'] } }));
    expect(can(session('s1'), 'content.write', nodeTarget('a'), q).allowed).toBe(false);
    expect(can(session('s1'), 'layout.write', nodeTarget('a'), q).allowed).toBe(false);
  });

  it('reports the matched grant', () => {
    const q = query(makeAcl('role_based', { s1: { roles: ['pipeline_controller'] } }));
    const decision = can(session('s1'), 'topology.write', nodeTarget('a'), q);
    expect(decision.allowed).toBe(true);
    expect(decision.matched).toEqual({
      capabilities: ['read', 'propose', 'topology.write', 'layout.write', 'runtime.write', 'content.write', 'review.write'],
      scope: '*',
    });
  });
});

// ---------------------------------------------------------------------------
// Freeze checks
// ---------------------------------------------------------------------------

describe('isFrozenTarget and freeze gating', () => {
  it('detects node freeze and group freeze', () => {
    const layout = withLayout((l) => {
      l.nodes.a!.frozen = true;
      l.groups[1]!.frozen = true; // g2
    });
    expect(isFrozenTarget(nodeTarget('a'), layout)).toEqual({ frozen: true, scope: 'node' });
    expect(isFrozenTarget(nodeTarget('b'), layout)).toEqual({ frozen: false });
    expect(isFrozenTarget(nodeTarget('e'), layout)).toEqual({ frozen: true, scope: 'group' });
    expect(isFrozenTarget(groupTarget('g2'), layout)).toEqual({ frozen: true, scope: 'group' });
    expect(isFrozenTarget(groupTarget('g1'), layout)).toEqual({ frozen: false });
    expect(isFrozenTarget(boardTarget(), layout)).toEqual({ frozen: false });
  });

  it('node freeze wins over group freeze for a node target', () => {
    const layout = withLayout((l) => {
      l.nodes.a!.frozen = true;
      l.groups[0]!.frozen = true;
    });
    expect(isFrozenTarget(nodeTarget('a'), layout)).toEqual({ frozen: true, scope: 'node' });
    expect(isFrozenTarget(nodeTarget('b'), layout)).toEqual({ frozen: true, scope: 'group' });
  });

  it('a pure group target only checks the group, not frozen member nodes', () => {
    const layout = withLayout((l) => {
      l.nodes.a!.frozen = true;
    });
    expect(isFrozenTarget(groupTarget('g1'), layout)).toEqual({ frozen: false });
    expect(isFrozenTarget({ groupId: 'g1', node: ctxFor('a') }, layout)).toEqual({ frozen: false });
  });

  it('edge targets check endpoint nodes when edge context is present', () => {
    const layout = withLayout((l) => {
      l.nodes.a!.frozen = true;
    });
    expect(isFrozenTarget({ edgeId: 'e1', edge: { id: 'e1', from: 'a', to: 'b' } }, layout)).toEqual({
      frozen: true,
      scope: 'node',
    });
    // Without endpoint context an edge id alone is not frozen.
    expect(isFrozenTarget({ edgeId: 'e1' }, layout)).toEqual({ frozen: false });
  });

  it('blocks session writes with FROZEN_BY_HUMAN on frozen nodes and groups', () => {
    const layout = withLayout((l) => {
      l.nodes.a!.frozen = true;
      l.groups[1]!.frozen = true; // g2
    });
    const acl = makeAcl('role_based', {
      s1: { roles: ['worker'] },
      s3: { roles: ['pipeline_controller'] },
    });
    const q = query(acl, { layout });
    // Owned node a is frozen: content.write denied with FROZEN_BY_HUMAN.
    const content = can(session('s1'), 'content.write', nodeTarget('a'), q);
    expect(content.allowed).toBe(false);
    expect(content.code).toBe('FROZEN_BY_HUMAN');
    // layout.write on frozen node also denied.
    const layoutDecision = can(session('s1'), 'layout.write', nodeTarget('a'), q);
    expect(layoutDecision.code).toBe('FROZEN_BY_HUMAN');
    // reads still allowed.
    expect(can(session('s1'), 'read', nodeTarget('a'), q).allowed).toBe(true);
    // Node e in frozen group g2 is blocked for the controller too.
    const frozenGroup = can(session('s3'), 'content.write', nodeTarget('e'), q);
    expect(frozenGroup.allowed).toBe(false);
    expect(frozenGroup.code).toBe('FROZEN_BY_HUMAN');
    expect(frozenGroup.reason).toContain('分组');
    // Group target g2 frozen.
    expect(can(session('s3'), 'layout.write', groupTarget('g2'), q).code).toBe('FROZEN_BY_HUMAN');
    // Unfrozen node c still works.
    expect(can(session('s3'), 'content.write', nodeTarget('c'), q).allowed).toBe(true);
    // Human bypasses freeze.
    expect(can(human, 'content.write', nodeTarget('a'), q).allowed).toBe(true);
    expect(can(system, 'layout.write', groupTarget('g2'), q).allowed).toBe(true);
  });

  it('freezes group layout operations and nodes placed in a frozen group', () => {
    const layout = withLayout((l) => {
      l.groups[0]!.frozen = true; // g1
    });
    const q = query(makeAcl('role_based', { s1: { roles: ['pipeline_controller'] } }), { layout });
    expect(can(session('s1'), 'layout.write', nodeTarget('a'), q).code).toBe('FROZEN_BY_HUMAN');
    expect(can(session('s1'), 'content.write', nodeTarget('b'), q).code).toBe('FROZEN_BY_HUMAN');
    expect(can(session('s1'), 'topology.write', nodeTarget('a'), q).code).toBe('FROZEN_BY_HUMAN');
    expect(can(session('s1'), 'layout.write', groupTarget('g1'), q).code).toBe('FROZEN_BY_HUMAN');
    // Node c is outside the frozen group.
    expect(can(session('s1'), 'content.write', nodeTarget('c'), q).allowed).toBe(true);
  });

  it('does not let a role-granted admin bypass human freeze', () => {
    const layout = withLayout((l) => {
      l.nodes.a!.frozen = true;
    });
    const q = query(makeAcl('role_based', { s1: { roles: ['admin_role'] }, s2: { roles: ['layout_artist'] } }), { layout });
    // Frozen target: FROZEN_BY_HUMAN wins over any admin grant.
    const frozen = can(session('s1'), 'admin', nodeTarget('a'), q);
    expect(frozen.allowed).toBe(false);
    expect(frozen.code).toBe('FROZEN_BY_HUMAN');
    // Unfrozen target: admin is still human-only.
    const unfrozen = can(session('s1'), 'admin', nodeTarget('c'), q);
    expect(unfrozen.allowed).toBe(false);
    expect(unfrozen.code).toBe('FORBIDDEN');
    // No role-based write gets through on the frozen node.
    expect(can(session('s1'), 'content.write', nodeTarget('a'), q).code).toBe('FROZEN_BY_HUMAN');
    // Only humans can unfreeze.
    expect(can(human, 'admin', nodeTarget('a'), q).allowed).toBe(true);
    const denied = can(session('s2'), 'admin', nodeTarget('a'), q);
    expect(denied.allowed).toBe(false);
    expect(denied.code).toBe('FROZEN_BY_HUMAN');
  });

  it('add_node into a frozen group is blocked', () => {
    const layout = withLayout((l) => {
      l.groups[1]!.frozen = true; // g2
    });
    const q = query(makeAcl('role_based', { s1: { roles: ['pipeline_controller'] } }), { layout });
    const op: CanvasOp = { op: 'add_node', node: { id: 'n1', title: 'New', kind: 'step' }, layout: { group_id: 'g2' } };
    const permission = describeOp(op, { graph: GRAPH, layout });
    const decision = checkOpPermission(session('s1'), permission, q);
    expect(decision.allowed).toBe(false);
    expect(decision.code).toBe('FROZEN_BY_HUMAN');
    // Into an unfrozen group works.
    const okOp: CanvasOp = { op: 'add_node', node: { id: 'n1' }, layout: { group_id: 'g1' } };
    expect(checkOpPermission(session('s1'), describeOp(okOp, { graph: GRAPH, layout }), q).allowed).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Scope selectors
// ---------------------------------------------------------------------------

describe('scope selectors', () => {
  const starAcl = makeAcl('role_based', { s_star: { roles: ['pipeline_controller'] } });

  it('* matches every target', () => {
    const q = query(starAcl);
    const actor = session('s_star');
    expect(can(actor, 'content.write', nodeTarget('a'), q).allowed).toBe(true);
    expect(can(actor, 'topology.write', edgeTarget('e1'), q).allowed).toBe(true);
    expect(can(actor, 'layout.write', groupTarget('g1'), q).allowed).toBe(true);
    expect(can(actor, 'topology.write', boardTarget(), q).allowed).toBe(true);
  });

  it('owner:self matches nodes owned by the session', () => {
    const acl = makeAcl('role_based', {
      s1: {
        grants: [
          { capabilities: ['content.write', 'layout.write', 'topology.write'], scope: 'owner:self' },
        ],
      },
    });
    const q = query(acl);
    const actor = session('s1');
    const own = can(actor, 'content.write', nodeTarget('a'), q);
    expect(own.allowed).toBe(true);
    expect(own.matched?.scope).toBe('owner:self');
    // c is owned by s9
    expect(can(actor, 'content.write', nodeTarget('c'), q).allowed).toBe(false);
    // b is owned by s2
    expect(can(actor, 'content.write', nodeTarget('b'), q).allowed).toBe(false);
    // read is implicit even on others' nodes
    expect(can(actor, 'read', nodeTarget('b'), q).allowed).toBe(true);
    // A group target matches when a member is owned by the session.
    expect(can(actor, 'layout.write', groupTarget('g1'), q).allowed).toBe(true);
    expect(can(actor, 'layout.write', groupTarget('g2'), q).allowed).toBe(false);
    // A board target never matches owner:self.
    expect(can(actor, 'topology.write', boardTarget(), q).allowed).toBe(false);
  });

  it('owner:self on edge targets requires endpoint node context (enriched)', () => {
    const acl = makeAcl('role_based', {
      s1: { grants: [{ capabilities: ['topology.write', 'content.write'], scope: 'owner:self' }] },
    });
    const q = query(acl, { nodes: undefined });
    const actor = session('s1');
    // Un-enriched edge target: no node context -> non-match.
    expect(can(actor, 'topology.write', edgeTarget('e1'), q).allowed).toBe(false);
    // Enriched edge target: endpoint a is owned by s1.
    const enriched = enrichPermissionTarget(edgeTarget('e1'), (id) => SUMMARIES.find((s) => s.id === id) ?? null, GRAPH);
    expect(enriched.nodes?.map((n) => n.id).sort()).toEqual(['a', 'b']);
    expect(can(actor, 'topology.write', enriched, q).allowed).toBe(true);
    // Edge e2 (b -> c) has no endpoint owned by s1.
    const other = enrichPermissionTarget(edgeTarget('e2'), (id) => SUMMARIES.find((s) => s.id === id) ?? null, GRAPH);
    expect(can(actor, 'topology.write', other, q).allowed).toBe(false);
  });

  it('group:<id> matches nodes, edges with an endpoint in the group, and the group itself', () => {
    const acl = makeAcl('role_based', {
      s_g1: { grants: [{ capabilities: ['content.write', 'layout.write', 'topology.write'], scope: 'group:g1' }] },
    });
    const q = query(acl);
    const actor = session('s_g1');
    expect(can(actor, 'content.write', nodeTarget('a'), q).allowed).toBe(true);
    expect(can(actor, 'layout.write', nodeTarget('b'), q).allowed).toBe(true);
    expect(can(actor, 'content.write', nodeTarget('c'), q).allowed).toBe(false);
    expect(can(actor, 'content.write', nodeTarget('e'), q).allowed).toBe(false);
    // group target g1
    expect(can(actor, 'layout.write', groupTarget('g1'), q).allowed).toBe(true);
    expect(can(actor, 'layout.write', groupTarget('g2'), q).allowed).toBe(false);
    // edge e1 (a -> b) has endpoints in g1; edge e2 (b -> c) has b in g1; edge e5 (c -> d) none.
    expect(can(actor, 'topology.write', edgeTarget('e1'), q).allowed).toBe(true);
    expect(can(actor, 'topology.write', edgeTarget('e2'), q).allowed).toBe(true);
    expect(can(actor, 'topology.write', edgeTarget('e5'), q).allowed).toBe(false);
    // board is not covered
    expect(can(actor, 'topology.write', boardTarget(), q).allowed).toBe(false);
  });

  it('tag:<name> matches nodes and edges by tag', () => {
    const acl = makeAcl('role_based', {
      s_tag: { grants: [{ capabilities: ['content.write', 'topology.write'], scope: 'tag:ui' }] },
    });
    const q = query(acl);
    const actor = session('s_tag');
    expect(can(actor, 'content.write', nodeTarget('a'), q).allowed).toBe(true); // ui
    expect(can(actor, 'content.write', nodeTarget('e'), q).allowed).toBe(true); // ui + be
    expect(can(actor, 'content.write', nodeTarget('c'), q).allowed).toBe(false); // be
    expect(can(actor, 'content.write', nodeTarget('b'), q).allowed).toBe(false); // no tags
    // Edge targets without node context do not match tag scopes.
    expect(can(actor, 'topology.write', edgeTarget('e1'), q).allowed).toBe(false);
    // Enriched edge e1 (a has ui) matches.
    const enriched = enrichPermissionTarget(edgeTarget('e1'), (id) => SUMMARIES.find((s) => s.id === id) ?? null, GRAPH);
    expect(can(actor, 'topology.write', enriched, q).allowed).toBe(true);
    const enrichedE5 = enrichPermissionTarget(edgeTarget('e5'), (id) => SUMMARIES.find((s) => s.id === id) ?? null, GRAPH);
    expect(can(actor, 'topology.write', enrichedE5, q).allowed).toBe(false);
    // Group target matches when a member carries the tag.
    expect(can(actor, 'content.write', groupTarget('g1'), q).allowed).toBe(true);
  });

  it('kind:<type> matches nodes by kind', () => {
    const acl = makeAcl('role_based', {
      s_gate: { grants: [{ capabilities: ['review.write', 'content.write'], scope: 'kind:gate' }] },
    });
    const q = query(acl);
    const actor = session('s_gate');
    expect(can(actor, 'review.write', nodeTarget('b'), q).allowed).toBe(true); // gate
    expect(can(actor, 'review.write', nodeTarget('d'), q).allowed).toBe(true); // gate
    expect(can(actor, 'review.write', nodeTarget('a'), q).allowed).toBe(false); // step
    expect(can(actor, 'content.write', nodeTarget('a'), q).allowed).toBe(false);
    // Edge targets without node context do not match kind scopes.
    expect(can(actor, 'content.write', edgeTarget('e2'), q).allowed).toBe(false);
    const enriched = enrichPermissionTarget(edgeTarget('e2'), (id) => SUMMARIES.find((s) => s.id === id) ?? null, GRAPH);
    expect(can(actor, 'content.write', enriched, q).allowed).toBe(true);
  });

  it('nodes:[a,b] matches listed nodes and edges with either endpoint listed', () => {
    const acl = makeAcl('role_based', {
      s_nodes: { grants: [{ capabilities: ['content.write', 'layout.write', 'topology.write'], scope: 'nodes:[a,c]' }] },
    });
    const q = query(acl);
    const actor = session('s_nodes');
    expect(can(actor, 'content.write', nodeTarget('a'), q).allowed).toBe(true);
    expect(can(actor, 'content.write', nodeTarget('c'), q).allowed).toBe(true);
    expect(can(actor, 'content.write', nodeTarget('b'), q).allowed).toBe(false);
    // edges: e1 (a,b) either endpoint a listed; e5 (c,d) either endpoint c listed; e4 (b,e) neither.
    expect(can(actor, 'topology.write', edgeTarget('e1'), q).allowed).toBe(true);
    expect(can(actor, 'topology.write', edgeTarget('e5'), q).allowed).toBe(true);
    expect(can(actor, 'topology.write', edgeTarget('e4'), q).allowed).toBe(false);
    // group g1 contains listed node a -> matches; g2 contains none.
    expect(can(actor, 'layout.write', groupTarget('g1'), q).allowed).toBe(true);
    expect(can(actor, 'layout.write', groupTarget('g2'), q).allowed).toBe(false);
    // board target never matches a nodes list.
    expect(can(actor, 'topology.write', boardTarget(), q).allowed).toBe(false);
  });

  it('accepts node context on the target without summaries in the query', () => {
    const acl = makeAcl('role_based', {
      s1: { grants: [{ capabilities: ['content.write'], scope: 'owner:self' }] },
    });
    const q = query(acl, { nodes: undefined });
    expect(can(session('s1'), 'content.write', nodeTarget('a'), q).allowed).toBe(true);
    expect(can(session('s1'), 'content.write', nodeTarget('c'), q).allowed).toBe(false);
  });

  it('unknown scope syntax never matches targets', () => {
    const q = query(starAcl);
    expect(scopeMatchesTarget('weird:1', nodeTarget('a'), 's_star', q)).toBe(false);
    expect(scopeMatchesTarget('owner:', nodeTarget('a'), 's_star', q)).toBe(false);
    expect(scopeMatchesTarget('nodes:[]', nodeTarget('a'), 's_star', q)).toBe(false);
    expect(scopeMatchesTarget('', boardTarget(), 's_star', q)).toBe(true);
    expect(scopeMatchesTarget('*', boardTarget(), 's_star', q)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// add_node scope matching
// ---------------------------------------------------------------------------

describe('add_node scope matching', () => {
  function addNodeOp(node: Extract<CanvasOp, { op: 'add_node' }>['node'], groupId?: string): CanvasOp {
    return { op: 'add_node', node, ...(groupId !== undefined ? { layout: { group_id: groupId } } : {}) };
  }
  const state = { graph: GRAPH, layout: LAYOUT };

  it('* allows adding any node', () => {
    const q = query(makeAcl('role_based', { s: { roles: ['pipeline_controller'] } }));
    const permission = describeOp(addNodeOp({ title: 'New' }, 'g1'), state);
    expect(permission.requirements).toEqual([['topology.write']]);
    expect(checkOpPermission(session('s'), permission, q).allowed).toBe(true);
  });

  it('group:<id> matches the given layout.group_id', () => {
    const acl = makeAcl('role_based', {
      s: { grants: [{ capabilities: ['topology.write'], scope: 'group:g1' }] },
    });
    const q = query(acl);
    expect(checkOpPermission(session('s'), describeOp(addNodeOp({ title: 'N' }, 'g1'), state), q).allowed).toBe(true);
    expect(checkOpPermission(session('s'), describeOp(addNodeOp({ title: 'N' }, 'g2'), state), q).allowed).toBe(false);
    expect(checkOpPermission(session('s'), describeOp(addNodeOp({ title: 'N' }), state), q).allowed).toBe(false);
  });

  it('kind:<kind> matches the new node kind (default step)', () => {
    const acl = makeAcl('role_based', {
      s: { grants: [{ capabilities: ['topology.write'], scope: 'kind:step' }] },
    });
    const q = query(acl);
    expect(checkOpPermission(session('s'), describeOp(addNodeOp({ title: 'N' }), state), q).allowed).toBe(true);
    expect(checkOpPermission(session('s'), describeOp(addNodeOp({ title: 'N', kind: 'step' }), state), q).allowed).toBe(true);
    expect(checkOpPermission(session('s'), describeOp(addNodeOp({ title: 'N', kind: 'gate' }), state), q).allowed).toBe(false);
  });

  it('tag:<tag> matches tags on the new node', () => {
    const acl = makeAcl('role_based', {
      s: { grants: [{ capabilities: ['topology.write'], scope: 'tag:ui' }] },
    });
    const q = query(acl);
    expect(checkOpPermission(session('s'), describeOp(addNodeOp({ title: 'N', tags: ['ui', 'x'] }), state), q).allowed).toBe(true);
    expect(checkOpPermission(session('s'), describeOp(addNodeOp({ title: 'N', tags: ['x'] }), state), q).allowed).toBe(false);
    expect(checkOpPermission(session('s'), describeOp(addNodeOp({ title: 'N' }), state), q).allowed).toBe(false);
  });

  it('nodes:[...] matches only an explicit id in the list', () => {
    const acl = makeAcl('role_based', {
      s: { grants: [{ capabilities: ['topology.write'], scope: 'nodes:[a,n1]' }] },
    });
    const q = query(acl);
    expect(checkOpPermission(session('s'), describeOp(addNodeOp({ id: 'n1', title: 'N' }), state), q).allowed).toBe(true);
    expect(checkOpPermission(session('s'), describeOp(addNodeOp({ id: 'n2', title: 'N' }), state), q).allowed).toBe(false);
    expect(checkOpPermission(session('s'), describeOp(addNodeOp({ title: 'N' }), state), q).allowed).toBe(false);
  });

  it('owner:self matches only when the op explicitly assigns owner_session to the session', () => {
    const acl = makeAcl('role_based', {
      s1: { grants: [{ capabilities: ['topology.write'], scope: 'owner:self' }] },
    });
    const q = query(acl);
    expect(
      checkOpPermission(session('s1'), describeOp(addNodeOp({ title: 'N', owner_session: 's1' }), state), q).allowed,
    ).toBe(true);
    expect(
      checkOpPermission(session('s1'), describeOp(addNodeOp({ title: 'N', owner_session: 's2' }), state), q).allowed,
    ).toBe(false);
    expect(checkOpPermission(session('s1'), describeOp(addNodeOp({ title: 'N' }), state), q).allowed).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// describeOp mapping
// ---------------------------------------------------------------------------

describe('describeOp', () => {
  const state = { graph: GRAPH, layout: LAYOUT };

  it('maps topology operations', () => {
    const removeNode = describeOp({ op: 'remove_node', node_id: 'a' }, state);
    expect(removeNode.requirements).toEqual([['topology.write']]);
    expect(removeNode.targets).toEqual([nodeTarget('a')]);

    const addEdge = describeOp({ op: 'add_edge', edge: { id: 'e9', from: 'a', to: 'c', label: 'next' } }, state);
    expect(addEdge.requirements).toEqual([['topology.write']]);
    expect(addEdge.targets[0]).toMatchObject({ edgeId: 'e9', edge: { id: 'e9', from: 'a', to: 'c' } });

    const updateEdge = describeOp({ op: 'update_edge', edge_id: 'e1', patch: { from: 'a', to: 'c' } }, state);
    expect(updateEdge.requirements).toEqual([['topology.write']]);
    expect(updateEdge.targets[0]!.edgeId).toBe('e1');
    expect(updateEdge.targets[0]!.edge).toMatchObject({ from: 'a', to: 'c' });
    // Rewiring to node c adds c as an explicit extra endpoint context. But e1 is a->b and patch sets to c only,
    // so from stays a and c is the new endpoint.
    const updateEdgeIds = updateEdge.targets[0]!.nodes?.map((n) => n.id) ?? [];
    expect(updateEdgeIds).toContain('c');
    expect(updateEdgeIds).not.toContain('a');

    const removeEdge = describeOp({ op: 'remove_edge', edge_id: 'e1' }, state);
    expect(removeEdge.requirements).toEqual([['topology.write']]);
    expect(removeEdge.targets[0]).toMatchObject({ edgeId: 'e1', edge: { from: 'a', to: 'b' } });

    for (const [op, expectedTarget] of [
      [{ op: 'set_board_title', title: 'T' }, boardTarget()],
      [{ op: 'set_automation', automation: null }, boardTarget()],
      [{ op: 'relink_source', node_id: 'a', source: 'nodes/a.md' }, nodeTarget('a')],
    ] as [CanvasOp, PermissionTarget][]) {
      const permission = describeOp(op, state);
      expect(permission.requirements).toEqual([['topology.write']]);
      expect(permission.targets).toEqual([expectedTarget]);
    }
  });

  it('maps content operations', () => {
    const ops: CanvasOp[] = [
      { op: 'update_node_body', node_id: 'a', content: 'x' },
      { op: 'replace_node_lines', node_id: 'a', start_line: 2, end_line: 3, content: 'x' },
      { op: 'append_directive', node_id: 'a', text: 'do it' },
      { op: 'attach_artifact', node_id: 'a', output: { path: 'out/a.png' } },
      { op: 'detach_artifact', node_id: 'a', output_id: 'img_1' },
      { op: 'pin_artifact', node_id: 'a', output_id: 'img_1' },
    ];
    for (const op of ops) {
      const permission = describeOp(op, state);
      expect(permission.requirements).toEqual([['content.write']]);
      expect(permission.targets).toEqual([nodeTarget('a')]);
      expect(permission.humanOnly).toBeUndefined();
    }
  });

  it('splits update_node content fields and status', () => {
    const contentOnly = describeOp({ op: 'update_node', node_id: 'a', patch: { title: 'T', tags: ['x'], summary: 's' } }, state);
    expect(contentOnly.requirements).toEqual([['content.write']]);
    expect(contentOnly.targets).toEqual([nodeTarget('a')]);

    const statusOnly = describeOp({ op: 'update_node', node_id: 'a', patch: { status: 'done' } }, state);
    expect(statusOnly.requirements).toEqual([['runtime.write', 'runtime.report']]);

    const both = describeOp(
      {
        op: 'update_node',
        node_id: 'a',
        patch: { title: 'T', status: 'done', owner_role: 'qc', gate_mode: 'role:qc', kind: 'gate', source: 'nodes/a.md', target_board: 'b2' },
      },
      state,
    );
    expect(both.requirements).toEqual([['content.write'], ['runtime.write', 'runtime.report']]);

    const empty = describeOp({ op: 'update_node', node_id: 'a', patch: {} }, state);
    expect(empty.requirements).toEqual([['content.write']]);
  });

  it('maps layout operations', () => {
    const nodeLayout = describeOp({ op: 'set_node_layout', node_id: 'a', patch: { x: 1, y: 2 } }, state);
    expect(nodeLayout.requirements).toEqual([['layout.write']]);
    expect(nodeLayout.targets).toEqual([nodeTarget('a')]);

    const frozenLayout = describeOp({ op: 'set_node_layout', node_id: 'a', patch: { frozen: true } }, state);
    expect(frozenLayout.requirements).toEqual([['layout.write'], ['admin']]);
    const frozenByLayout = describeOp({ op: 'set_node_layout', node_id: 'a', patch: { frozen_by: 'human' } }, state);
    expect(frozenByLayout.requirements).toEqual([['layout.write'], ['admin']]);

    const setLayoutNodes = describeOp(
      { op: 'set_layout', nodes: [{ id: 'a', x: 1 }, { id: 'b', y: 2 }], groups: [{ id: 'g1', x: 3 }] },
      state,
    );
    expect(setLayoutNodes.requirements).toEqual([['layout.write']]);
    expect(setLayoutNodes.targets).toEqual([nodeTarget('a'), nodeTarget('b'), groupTarget('g1')]);

    const setLayoutNotes = describeOp({ op: 'set_layout', nodes: [{ id: 'a' }], notes: [{ id: 'n1', text: 'hi' }] }, state);
    expect(setLayoutNotes.targets).toEqual([nodeTarget('a'), boardTarget()]);

    const setLayoutViewport = describeOp({ op: 'set_layout', viewport: { x: 0, y: 0, zoom: 1 } }, state);
    expect(setLayoutViewport.targets).toEqual([boardTarget()]);

    const setLayoutEmpty = describeOp({ op: 'set_layout' }, state);
    expect(setLayoutEmpty.targets).toEqual([boardTarget()]);

    const addGroup = describeOp({ op: 'add_group', group: { id: 'g9', label: 'G9' } }, state);
    expect(addGroup.requirements).toEqual([['layout.write']]);
    expect(addGroup.targets).toEqual([groupTarget('g9')]);
    const addGroupNoId = describeOp({ op: 'add_group', group: { label: 'G10' } }, state);
    expect(addGroupNoId.targets).toEqual([{ groupId: undefined }]);

    const updateGroup = describeOp({ op: 'update_group', group_id: 'g1', patch: { label: 'x' } }, state);
    expect(updateGroup.requirements).toEqual([['layout.write']]);
    expect(updateGroup.targets).toEqual([groupTarget('g1')]);
    const updateGroupFrozen = describeOp({ op: 'update_group', group_id: 'g1', patch: { frozen: false } }, state);
    expect(updateGroupFrozen.requirements).toEqual([['layout.write'], ['admin']]);

    const removeGroup = describeOp({ op: 'remove_group', group_id: 'g1' }, state);
    expect(removeGroup.requirements).toEqual([['layout.write']]);
    expect(removeGroup.targets).toEqual([groupTarget('g1')]);

    for (const op of [
      { op: 'add_sticky', note: { text: 'hi' } },
      { op: 'update_sticky', note_id: 'n1', patch: { text: 'ho' } },
      { op: 'remove_sticky', note_id: 'n1' },
    ] as CanvasOp[]) {
      const permission = describeOp(op, state);
      expect(permission.requirements).toEqual([['layout.write']]);
      expect(permission.targets).toEqual([boardTarget()]);
    }
  });

  it('maps runtime, review, admin and pause operations', () => {
    const pause = describeOp({ op: 'set_paused', paused: true }, state);
    expect(pause.requirements).toEqual([['runtime.write']]);
    expect(pause.targets).toEqual([boardTarget()]);

    const humanGate = describeOp({ op: 'gate_decision', node_id: 'b', decision: 'approve' }, state);
    expect(humanGate.requirements).toEqual([['review.write']]);
    expect(humanGate.targets).toEqual([nodeTarget('b')]);
    expect(humanGate.humanOnly).toBe(true);

    const unsetGate = describeOp({ op: 'gate_decision', node_id: 'f', decision: 'reject' }, state);
    expect(unsetGate.humanOnly).toBe(true);

    const roleGate = describeOp({ op: 'gate_decision', node_id: 'd', decision: 'approve', comment: 'ok' }, state);
    expect(roleGate.requirements).toEqual([['review.write']]);
    expect(roleGate.humanOnly).toBeUndefined();

    const missingGate = describeOp({ op: 'gate_decision', node_id: 'zzz', decision: 'approve' }, state);
    expect(missingGate.humanOnly).toBe(true);

    const freezeNode = describeOp({ op: 'set_frozen', target_kind: 'node', target_id: 'a', frozen: true }, state);
    expect(freezeNode.requirements).toEqual([['admin']]);
    expect(freezeNode.targets).toEqual([nodeTarget('a')]);

    const freezeGroup = describeOp({ op: 'set_frozen', target_kind: 'group', target_id: 'g1', frozen: false }, state);
    expect(freezeGroup.requirements).toEqual([['admin']]);
    expect(freezeGroup.targets).toEqual([groupTarget('g1')]);
  });

  it('throws for unknown operations', () => {
    expect(() => describeOp({ op: 'does_not_exist' } as unknown as CanvasOp, state)).toThrow(/未知画布操作/);
  });
});

// ---------------------------------------------------------------------------
// checkOpPermission
// ---------------------------------------------------------------------------

describe('checkOpPermission', () => {
  const state = { graph: GRAPH, layout: LAYOUT };

  it('allows human and system actors even for humanOnly ops', () => {
    const q = query(makeAcl('role_based'));
    const permission = describeOp({ op: 'gate_decision', node_id: 'b', decision: 'approve' }, state);
    expect(permission.humanOnly).toBe(true);
    expect(checkOpPermission(human, permission, q).allowed).toBe(true);
    expect(checkOpPermission(system, permission, q).allowed).toBe(true);
  });

  it('rejects humanOnly ops for sessions with HUMAN_ONLY', () => {
    const q = query(makeAcl('role_based', { s: { roles: ['qc_reviewer', 'pipeline_controller'] } }));
    const humanGate = describeOp({ op: 'gate_decision', node_id: 'b', decision: 'approve' }, state);
    const decision = checkOpPermission(session('s'), humanGate, q);
    expect(decision.allowed).toBe(false);
    expect(decision.code).toBe('HUMAN_ONLY');

    // Role gates are allowed with review.write.
    const roleGate = describeOp({ op: 'gate_decision', node_id: 'd', decision: 'approve' }, state);
    const allowed = checkOpPermission(session('s'), roleGate, q);
    expect(allowed.allowed).toBe(true);
    expect(allowed.matched?.scope).toBe('*');
  });

  it('requires review.write for a role gate', () => {
    const q = query(makeAcl('role_based', { s: { roles: ['observer'] } }));
    const roleGate = describeOp({ op: 'gate_decision', node_id: 'd', decision: 'approve' }, state);
    const decision = checkOpPermission(session('s'), roleGate, q);
    expect(decision.allowed).toBe(false);
    expect(decision.code).toBe('FORBIDDEN');
  });

  it('requires every target to pass (set_layout across scopes)', () => {
    const acl = makeAcl('role_based', {
      s1: { grants: [{ capabilities: ['layout.write'], scope: 'owner:self' }] },
    });
    const q = query(acl);
    // a is owned by s1; b is owned by s2.
    const ownOnly = describeOp({ op: 'set_layout', nodes: [{ id: 'a', x: 5 }] }, state);
    expect(checkOpPermission(session('s1'), ownOnly, q).allowed).toBe(true);
    const mixed = describeOp({ op: 'set_layout', nodes: [{ id: 'a', x: 5 }, { id: 'b', x: 5 }] }, state);
    const denied = checkOpPermission(session('s1'), mixed, q);
    expect(denied.allowed).toBe(false);
    expect(denied.code).toBe('FORBIDDEN');
    // A board-level sticky in the same set_layout also fails for owner:self.
    const withNote = describeOp({ op: 'set_layout', nodes: [{ id: 'a' }], notes: [{ id: 'n1', text: 'x' }] }, state);
    expect(checkOpPermission(session('s1'), withNote, q).allowed).toBe(false);
  });

  it('evaluates split update_node requirements for a worker', () => {
    const q = query(WORKER_ACL);
    // worker s1 owns a; content + status both pass on a.
    const both = describeOp({ op: 'update_node', node_id: 'a', patch: { title: 'T', status: 'running' } }, state);
    expect(checkOpPermission(session('s1'), both, q).allowed).toBe(true);
    // worker s1 does not own b.
    const other = describeOp({ op: 'update_node', node_id: 'b', patch: { title: 'T' } }, state);
    expect(checkOpPermission(session('s1'), other, q).allowed).toBe(false);
    // layout_artist has no runtime.report/runtime.write.
    const artistQuery = query(makeAcl('role_based', { s2: { roles: ['layout_artist'] } }));
    const statusOnly = describeOp({ op: 'update_node', node_id: 'a', patch: { status: 'done' } }, state);
    expect(checkOpPermission(session('s2'), statusOnly, artistQuery).allowed).toBe(false);
    // worker status-only on own node is allowed through runtime.report.
    expect(checkOpPermission(session('s1'), statusOnly, q).allowed).toBe(true);
  });

  it('allows any-of capabilities (runtime.write | runtime.report)', () => {
    const acl = makeAcl('role_based', {
      s_report: { grants: [{ capabilities: ['runtime.report'], scope: '*' }] },
      s_write: { grants: [{ capabilities: ['runtime.write'], scope: '*' }] },
      s_none: { grants: [{ capabilities: ['content.write'], scope: '*' }] },
    });
    const q = query(acl);
    const status = describeOp({ op: 'update_node', node_id: 'a', patch: { status: 'done' } }, state);
    expect(checkOpPermission(session('s_report'), status, q).allowed).toBe(true);
    expect(checkOpPermission(session('s_write'), status, q).allowed).toBe(true);
    expect(checkOpPermission(session('s_none'), status, q).allowed).toBe(false);
  });

  it('requires admin for set_frozen, which only human/system actors can satisfy', () => {
    const acl = makeAcl('role_based', {
      s_admin: { roles: ['admin_role'] },
      s_ctrl: { roles: ['pipeline_controller'] },
    });
    const q = query(acl);
    // Freezing an unfrozen node: role-granted admin is denied for sessions.
    const freeze = describeOp({ op: 'set_frozen', target_kind: 'node', target_id: 'a', frozen: true }, state);
    expect(freeze.requirements).toEqual([['admin']]);
    const adminDenied = checkOpPermission(session('s_admin'), freeze, q);
    expect(adminDenied.allowed).toBe(false);
    expect(adminDenied.code).toBe('FORBIDDEN');
    expect(checkOpPermission(session('s_ctrl'), freeze, q).allowed).toBe(false);
    // Unfreezing a frozen node: FROZEN_BY_HUMAN for sessions, even with an admin role.
    const frozenLayout = withLayout((l) => {
      l.nodes.a!.frozen = true;
    });
    const frozenState = { graph: GRAPH, layout: frozenLayout };
    const qFrozen = query(acl, { layout: frozenLayout });
    const unfreeze = describeOp({ op: 'set_frozen', target_kind: 'node', target_id: 'a', frozen: false }, frozenState);
    const frozenDenied = checkOpPermission(session('s_admin'), unfreeze, qFrozen);
    expect(frozenDenied.allowed).toBe(false);
    expect(frozenDenied.code).toBe('FROZEN_BY_HUMAN');
    expect(checkOpPermission(session('s_ctrl'), unfreeze, qFrozen).allowed).toBe(false);
    // Toggling a frozen node's freeze flag directly (even "freezing" again) is frozen for sessions.
    const refreeze = describeOp({ op: 'set_frozen', target_kind: 'node', target_id: 'a', frozen: true }, frozenState);
    expect(checkOpPermission(session('s_admin'), refreeze, qFrozen).code).toBe('FROZEN_BY_HUMAN');
    // Humans and system actors may freeze and unfreeze.
    expect(checkOpPermission(human, freeze, q).allowed).toBe(true);
    expect(checkOpPermission(human, unfreeze, qFrozen).allowed).toBe(true);
    expect(checkOpPermission(system, freeze, q).allowed).toBe(true);
  });

  it('rejects layout.write grants that try to toggle freeze through set_node_layout', () => {
    const q = query(makeAcl('role_based', { s: { roles: ['layout_artist'] } }));
    const normal = describeOp({ op: 'set_node_layout', node_id: 'a', patch: { x: 10 } }, state);
    expect(checkOpPermission(session('s'), normal, q).allowed).toBe(true);
    const sneaky = describeOp({ op: 'set_node_layout', node_id: 'a', patch: { frozen: true } }, state);
    expect(checkOpPermission(session('s'), sneaky, q).allowed).toBe(false);
    const sneakyGroup = describeOp({ op: 'update_group', group_id: 'g1', patch: { frozen: true } }, state);
    expect(checkOpPermission(session('s'), sneakyGroup, q).allowed).toBe(false);
  });

  it('open mode sessions can perform board-level layout ops', () => {
    const q = query(makeAcl('open'));
    const sticky = describeOp({ op: 'add_sticky', note: { text: 'hi' } }, state);
    expect(checkOpPermission(session('anyone'), sticky, q).allowed).toBe(true);
    const pause = describeOp({ op: 'set_paused', paused: true }, state);
    expect(checkOpPermission(session('anyone'), pause, q).allowed).toBe(true);
    const freeze = describeOp({ op: 'set_frozen', target_kind: 'node', target_id: 'a', frozen: true }, state);
    expect(checkOpPermission(session('anyone'), freeze, q).allowed).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// canAny and enrichPermissionTarget
// ---------------------------------------------------------------------------

describe('canAny and enrichPermissionTarget', () => {
  it('returns the first allowed decision and reports frozen targets', () => {
    const acl = makeAcl('role_based', {
      s: { grants: [{ capabilities: ['runtime.report', 'layout.write'], scope: '*' }] },
    });
    const q = query(acl);
    expect(canAny(session('s'), ['runtime.write', 'runtime.report'], nodeTarget('a'), q).allowed).toBe(true);
    expect(canAny(session('s'), ['topology.write', 'admin'], nodeTarget('a'), q).allowed).toBe(false);
    expect(canAny(session('s'), [], nodeTarget('a'), q).allowed).toBe(false);

    const frozenLayout = withLayout((l) => {
      l.nodes.a!.frozen = true;
    });
    const frozenQuery = query(acl, { layout: frozenLayout });
    const frozenDecision = canAny(session('s'), ['content.write', 'layout.write'], nodeTarget('a'), frozenQuery);
    expect(frozenDecision.allowed).toBe(false);
    expect(frozenDecision.code).toBe('FROZEN_BY_HUMAN');
    // read passes even on frozen targets.
    expect(canAny(session('s'), ['read', 'content.write'], nodeTarget('a'), frozenQuery).allowed).toBe(true);
  });

  it('enriches node targets without mutating the input', () => {
    const target: PermissionTarget = { nodeId: 'a' };
    const resolver = (id: string) => SUMMARIES.find((s) => s.id === id) ?? null;
    const enriched = enrichPermissionTarget(target, resolver, GRAPH);
    expect(enriched).not.toBe(target);
    expect(target.node).toBeUndefined();
    expect(enriched.node).toEqual({ ...ctxFor('a'), status: 'pending', degraded: false });
    // Without summary data, the existing node context is preserved.
    const existing: PermissionTarget = { nodeId: 'a', node: ctxFor('a') };
    expect(enrichPermissionTarget(existing, () => null, GRAPH).node).toEqual(ctxFor('a'));
    // Graph node ids that do not exist stay untouched.
    const unknown = enrichPermissionTarget({ nodeId: 'zzz' }, resolver, GRAPH);
    expect(unknown.node).toBeUndefined();
  });

  it('enriches edge targets with endpoint node contexts', () => {
    const resolver = (id: string) => SUMMARIES.find((s) => s.id === id) ?? null;
    const enriched = enrichPermissionTarget({ edgeId: 'e1' }, resolver, GRAPH);
    expect(enriched.edgeId).toBe('e1');
    expect(enriched.nodes?.map((n) => n.id)).toEqual(['a', 'b']);
    expect(enriched.nodes?.[0]).toEqual({ ...ctxFor('a'), status: 'pending', degraded: false });
    // Explicit edge endpoints on the target are used when graph lookup fails (add_edge).
    const newEdge = enrichPermissionTarget({ edge: { id: 'e9', from: 'd', to: 'e' } }, resolver, GRAPH);
    expect(newEdge.nodes?.map((n) => n.id)).toEqual(['d', 'e']);
    // Group targets are left as-is.
    const group = enrichPermissionTarget({ groupId: 'g1' }, resolver, GRAPH);
    expect(group.nodes).toBeUndefined();
    expect(group.node).toBeUndefined();
  });

  it('lets enriched describeOp targets satisfy owner:self for update_edge', () => {
    const acl = makeAcl('role_based', {
      s1: { grants: [{ capabilities: ['topology.write'], scope: 'owner:self' }] },
    });
    const q = query(acl, { nodes: undefined });
    const resolver = (id: string) => SUMMARIES.find((s) => s.id === id) ?? null;
    // e1 = a(s1) -> b(s2): one endpoint is owned by s1.
    const permission = describeOp({ op: 'update_edge', edge_id: 'e1', patch: { label: 'x' } }, { graph: GRAPH, layout: LAYOUT });
    const enriched = { ...permission, targets: permission.targets.map((t) => enrichPermissionTarget(t, resolver, GRAPH)) };
    expect(checkOpPermission(session('s1'), enriched, q).allowed).toBe(true);
    // e2 = b(s2) -> c(s9): no endpoint owned by s1.
    const other = describeOp({ op: 'update_edge', edge_id: 'e2', patch: { label: 'x' } }, { graph: GRAPH, layout: LAYOUT });
    const otherEnriched = { ...other, targets: other.targets.map((t) => enrichPermissionTarget(t, resolver, GRAPH)) };
    expect(checkOpPermission(session('s1'), otherEnriched, q).allowed).toBe(false);
  });
});
