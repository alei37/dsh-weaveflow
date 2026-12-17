/**
 * Pure permission evaluation for the collaboration canvas.
 *
 * This module is host-only (it imports nothing Node-specific, but it is not
 * part of the browser protocol surface). All functions are deterministic and
 * side-effect free.
 *
 * Model (see docs/INTERNAL_API.md):
 * - `human` and `system` actors pass every capability and freeze check.
 * - A `session` actor has implicit `read` / `propose`; everything else is
 *   derived from `acl.mode`, role grants, direct session grants and
 *   `auto_grants`. Freezing a node/group blocks session writes with
 *   `FROZEN_BY_HUMAN`.
 * - Human freeze is supreme: no non-human actor can bypass a freeze, even
 *   with an `admin` role, and only humans/system can satisfy `set_frozen`.
 * - `admin` is human-only in evaluation: it stays a recognized capability
 *   (grants may declare it, `sessionCapabilities` may list it) but `can`
 *   always denies it for sessions. `open` mode never grants `admin` implicitly.
 */
import {
  CAPABILITIES,
  type AclConfig,
  type BoardGraph,
  type CanvasOp,
  type Capability,
  type Grant,
  type GraphNode,
  type LayoutData,
  type NodeKind,
  type NodeStatus,
  type NodeSummary,
  type PatchActor,
  type RolesConfig,
  isCapability,
} from './protocol';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface PermissionNodeContext {
  id: string;
  kind: NodeKind;
  tags: string[];
  owner_session: string | null;
  group_id: string | null;
  /** Effective parsed node status, when the caller could resolve the node file. */
  status?: NodeStatus;
  /** True when the node file exists but was parsed in degraded mode. */
  degraded?: boolean;
}

export interface PermissionTarget {
  nodeId?: string;
  groupId?: string;
  edgeId?: string;
  /** Node context for scope checks (`owner:self`, `tag:`, `kind:`). */
  node?: PermissionNodeContext | null;
  boardLevel?: boolean;
  /**
   * Optional edge endpoints, used for edge ops (including `add_edge`, where the
   * edge does not exist in the graph yet) and for freeze checks on endpoints.
   */
  edge?: { id?: string; from: string; to: string } | null;
  /**
   * Optional extra resolved node contexts referenced by the target (edge
   * endpoints of a rewired `update_edge`, or other nodes that take part in the
   * target). Used to resolve `owner:self` / `tag:` / `kind:` / `nodes:[...]`
   * selectors without re-reading the workspace.
   */
  nodes?: PermissionNodeContext[];
}

export interface PermissionQuery {
  boardId: string;
  graph: BoardGraph;
  layout: LayoutData;
  acl: AclConfig;
  roles: RolesConfig;
  /**
   * Optional node summaries for scope resolution (`owner_session`, `tags`,
   * `kind`, `group_id`). Node files are the source of truth for these fields
   * and they are not part of `BoardGraph`, so the store should either pass the
   * summaries here or attach `target.node` via `enrichPermissionTarget`.
   */
  nodes?: NodeSummary[];
}

export interface PermissionDecision {
  allowed: boolean;
  code?: string;
  reason?: string;
  matched?: Grant;
}

export interface OpPermission {
  /** Each inner array is an any-of requirement; every requirement must pass. */
  requirements: Capability[][];
  targets: PermissionTarget[];
  summary: string;
  humanOnly?: boolean;
}

export const PERMISSION_CODES = {
  forbidden: 'FORBIDDEN',
  frozen: 'FROZEN_BY_HUMAN',
  humanOnly: 'HUMAN_ONLY',
  sessionRequired: 'SESSION_REQUIRED',
  unknownCapability: 'UNKNOWN_CAPABILITY',
} as const;

/** Capabilities every session holds implicitly. */
export const IMPLICIT_CAPABILITIES: readonly Capability[] = ['read', 'propose'];

/** Capabilities granted implicitly to every session in `open` mode. */
export const OPEN_MODE_CAPABILITIES: readonly Capability[] = CAPABILITIES.filter((cap) => cap !== 'admin');

// ---------------------------------------------------------------------------
// Session grants
// ---------------------------------------------------------------------------

export function rolesOfSession(sessionId: string, acl: AclConfig): string[] {
  if (typeof sessionId !== 'string' || sessionId === '') return [];
  const raw = acl?.sessions?.[sessionId]?.roles;
  if (!Array.isArray(raw)) return [];
  const result: string[] = [];
  for (const role of raw) {
    if (typeof role === 'string' && role !== '' && !result.includes(role)) result.push(role);
  }
  return result;
}

function cloneGrant(grant: Grant): Grant {
  return { capabilities: [...grant.capabilities], scope: grant.scope };
}

/**
 * Effective grants of a session, in deterministic order:
 * open-mode grant (when `acl.mode === 'open'`), role grants (in session role
 * order, then role definition order), direct session grants, auto grants.
 * Exact duplicates (same scope and capability set) are collapsed.
 */
export function grantsOfSession(sessionId: string, acl: AclConfig, roles: RolesConfig): Grant[] {
  const out: Grant[] = [];
  const seen = new Set<string>();
  const push = (grant: Grant | null | undefined): void => {
    if (!grant || !Array.isArray(grant.capabilities) || typeof grant.scope !== 'string' || grant.scope === '') return;
    const capabilities = grant.capabilities.filter((cap): cap is Capability => isCapability(cap));
    if (capabilities.length === 0) return;
    const key = `${grant.scope}\u0000${[...capabilities].sort().join(',')}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ capabilities, scope: grant.scope });
  };
  if (acl?.mode === 'open') {
    push({ capabilities: [...OPEN_MODE_CAPABILITIES], scope: '*' });
  }
  if (typeof sessionId === 'string' && sessionId !== '') {
    for (const roleName of rolesOfSession(sessionId, acl)) {
      const role = roles?.roles?.[roleName];
      if (!role || !Array.isArray(role.grants)) continue;
      for (const grant of role.grants) push(grant);
    }
    const binding = acl?.sessions?.[sessionId];
    if (binding && Array.isArray(binding.grants)) {
      for (const grant of binding.grants) push(grant);
    }
    for (const auto of acl?.auto_grants ?? []) {
      if (auto && auto.session_id === sessionId) push(auto);
    }
  }
  return out;
}

export function sessionCapabilities(sessionId: string, acl: AclConfig, roles: RolesConfig): Capability[] {
  const set = new Set<Capability>(IMPLICIT_CAPABILITIES);
  for (const grant of grantsOfSession(sessionId, acl, roles)) {
    for (const cap of grant.capabilities) {
      if (isCapability(cap)) set.add(cap);
    }
  }
  return CAPABILITIES.filter((cap) => set.has(cap));
}

// ---------------------------------------------------------------------------
// Freeze checks
// ---------------------------------------------------------------------------

function findGroup(layout: LayoutData | undefined, groupId: string | null | undefined) {
  if (!layout || !groupId) return undefined;
  return (layout.groups ?? []).find((group) => group && group.id === groupId);
}

export function isFrozenTarget(
  target: PermissionTarget,
  layout: LayoutData,
): { frozen: boolean; scope?: 'node' | 'group' } {
  if (!target) return { frozen: false };
  const nodeIds: string[] = [];
  const addId = (id: string | null | undefined): void => {
    if (typeof id === 'string' && id !== '' && !nodeIds.includes(id)) nodeIds.push(id);
  };
  // A pure group target (groupId only) checks the group itself and ignores any
  // member node context; anything carrying node/edge identity checks nodes.
  const pureGroupTarget =
    target.groupId !== undefined &&
    target.nodeId === undefined &&
    target.edgeId === undefined &&
    (target.edge === undefined || target.edge === null) &&
    !(Array.isArray(target.nodes) && target.nodes.length > 0);
  const hasNodeOrEdgeContext =
    !pureGroupTarget &&
    (target.nodeId !== undefined ||
      (target.node !== undefined && target.node !== null) ||
      target.edgeId !== undefined ||
      (target.edge !== undefined && target.edge !== null) ||
      (Array.isArray(target.nodes) && target.nodes.length > 0));

  if (hasNodeOrEdgeContext) {
    addId(target.nodeId);
    if (target.node) addId(target.node.id);
    if (target.edge) {
      addId(target.edge.from);
      addId(target.edge.to);
    }
    for (const ctx of target.nodes ?? []) addId(ctx?.id);

    // 1. Node freeze takes precedence over the group freeze.
    for (const id of nodeIds) {
      if (layout?.nodes?.[id]?.frozen === true) return { frozen: true, scope: 'node' };
    }
    // 2. Group freeze of the node's layout group (or explicit group context).
    const groupIds = new Set<string>();
    for (const id of nodeIds) {
      const layoutNode = layout?.nodes?.[id];
      if (layoutNode?.group_id) groupIds.add(layoutNode.group_id);
    }
    if (target.node) {
      if (!target.node.id || nodeIds.includes(target.node.id)) {
        if (target.node.group_id) groupIds.add(target.node.group_id);
      }
    }
    for (const ctx of target.nodes ?? []) {
      if (ctx && ctx.id && nodeIds.includes(ctx.id) && ctx.group_id) groupIds.add(ctx.group_id);
    }
    for (const groupId of groupIds) {
      if (findGroup(layout, groupId)?.frozen === true) return { frozen: true, scope: 'group' };
    }
    // 3. A node target may also point at a group (e.g. membership changes). We
    //    only inspect the group if this is not a pure group target; pure group
    //    targets are handled below so that frozen member nodes never block a
    //    group-level operation.
    return { frozen: false };
  }

  if (target.groupId !== undefined) {
    if (findGroup(layout, target.groupId)?.frozen === true) return { frozen: true, scope: 'group' };
    return { frozen: false };
  }
  return { frozen: false };
}

// ---------------------------------------------------------------------------
// Claiming unassigned ready nodes
// ---------------------------------------------------------------------------

/**
 * Whether sessions may claim an unassigned `ready` node in one `update_node`
 * op. Explicit `true` always allows (even in `strict`); explicit `false` always
 * denies; when omitted, only `role_based` allows (and `open` needs no claim
 * rule because sessions are already broadly writable).
 */
export function claimUnassignedAllowed(acl: AclConfig): boolean {
  if (!acl) return false;
  if (acl.allow_claim_unassigned === true) return true;
  if (acl.allow_claim_unassigned === false) return false;
  return acl.mode === 'role_based';
}

/**
 * Capabilities an ordinary (role-less) session gets implicitly on nodes it
 * owns, when claiming unassigned nodes is allowed. This closes the claim flow:
 * a fresh session that claimed a node via the narrow claim fallback must be
 * able to report progress (`runtime.report`) and update the node content /
 * outputs (`content.write`) within `owner:self`.
 */
export const IMPLICIT_OWNER_CAPABILITIES: readonly Capability[] = ['content.write', 'runtime.report'];

/**
 * True when `sessionId` is an ordinary session without any role configured in
 * `acl.yaml` and the ACL allows claiming unassigned nodes (so an owner may
 * follow up on a node it owns). Explicit `allow_claim_unassigned: false`
 * disables this implicit owner grant; explicit roles keep their configured
 * grants (no implicit widening); frozen targets are still denied before this
 * is consulted.
 */
export function hasImplicitOwnerGrant(sessionId: string, acl: AclConfig): boolean {
  if (typeof sessionId !== 'string' || sessionId === '') return false;
  if (!claimUnassignedAllowed(acl)) return false;
  return rolesOfSession(sessionId, acl).length === 0;
}

export interface ClaimOpDecision {
  ok: boolean;
  reason?: string;
}

const CLAIM_PATCH_KEYS: ReadonlySet<string> = new Set(['owner_session', 'status', 'summary', 'next_action']);

/**
 * Validate the narrow "claim an unassigned ready node" operation:
 * - only a session actor, only `update_node`;
 * - the ACL must permit claiming (`claimUnassignedAllowed`);
 * - the target node must exist, be `ready`, not degraded, unowned, and not
 *   frozen (node or group);
 * - `patch` must be a non-empty subset of `owner_session`, `status`,
 *   `summary`, `next_action`, with `owner_session` present and strictly equal
 *   to the acting session id; `status`, when present, must be `running`;
 *   `summary` must be a string and `next_action` a string or null.
 *
 * The caller still applies the op through the normal pipeline (base_rev,
 * graph health, format validation and automation are never bypassed).
 */
export function isValidClaimOp(
  op: CanvasOp,
  actor: PatchActor,
  node: PermissionNodeContext | null,
  query: PermissionQuery,
): ClaimOpDecision {
  if (!actor || actor.kind !== 'session') return { ok: false, reason: '只有会话可以认领节点' };
  if (!op || op.op !== 'update_node') return { ok: false, reason: '认领仅支持 update_node 操作' };
  if (!claimUnassignedAllowed(query?.acl)) return { ok: false, reason: '当前 ACL 未允许会话认领未分配节点' };
  const sessionId = typeof actor.session_id === 'string' ? actor.session_id : '';
  if (sessionId === '') return { ok: false, reason: '会话身份缺失' };
  if (!node || node.id !== op.node_id) return { ok: false, reason: '目标节点不存在' };
  if (node.status !== 'ready') return { ok: false, reason: '只有 ready 状态的节点可以认领' };
  if (node.degraded === true) return { ok: false, reason: '节点文件解析降级，不能认领' };
  const owner = typeof node.owner_session === 'string' ? node.owner_session.trim() : '';
  if (owner !== '') return { ok: false, reason: '节点已有负责会话' };
  if (isFrozenTarget({ nodeId: node.id, node }, query.layout).frozen) {
    return { ok: false, reason: '目标已被人工冻结' };
  }
  const rawPatch: unknown = (op as { patch?: unknown }).patch;
  if (!rawPatch || typeof rawPatch !== 'object' || Array.isArray(rawPatch)) {
    return { ok: false, reason: '认领补丁不能为空' };
  }
  const patch = rawPatch as Record<string, unknown>;
  const keys = Object.keys(patch);
  if (keys.length === 0) return { ok: false, reason: '认领补丁不能为空' };
  for (const key of keys) {
    if (!CLAIM_PATCH_KEYS.has(key)) return { ok: false, reason: `认领补丁包含不允许的字段：${key}` };
  }
  if (!Object.prototype.hasOwnProperty.call(patch, 'owner_session')) {
    return { ok: false, reason: '认领必须设置 owner_session' };
  }
  if (patch.owner_session !== sessionId) return { ok: false, reason: 'owner_session 必须等于当前会话' };
  if (patch.status !== undefined && patch.status !== 'running') {
    return { ok: false, reason: '认领时 status 只能设为 running' };
  }
  if (patch.summary !== undefined && typeof patch.summary !== 'string') {
    return { ok: false, reason: 'summary 必须是字符串' };
  }
  if (patch.next_action !== undefined && patch.next_action !== null && typeof patch.next_action !== 'string') {
    return { ok: false, reason: 'next_action 必须是字符串或 null' };
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Scope matching
// ---------------------------------------------------------------------------

function scopeNodesList(scope: string): string[] | null {
  const match = /^nodes:\[(.*)\]$/.exec(scope);
  if (!match) return null;
  return (match[1] ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '');
}

function graphNodeExtra(node: GraphNode | undefined): { tags: string[]; owner_session: string | null; group_id: string | null } {
  const record = (node ?? {}) as Record<string, unknown>;
  const tags = Array.isArray(record.tags) ? record.tags.filter((tag): tag is string => typeof tag === 'string') : [];
  const owner = typeof record.owner_session === 'string' && record.owner_session.trim() !== '' ? record.owner_session.trim() : null;
  const group = typeof record.group_id === 'string' && record.group_id.trim() !== '' ? record.group_id.trim() : null;
  return { tags, owner_session: owner, group_id: group };
}

function findSummaryNode(query: PermissionQuery, nodeId: string): NodeSummary | undefined {
  const list = query.nodes;
  if (!Array.isArray(list) || list.length === 0) return undefined;
  for (const summary of list) {
    if (summary && summary.id === nodeId) return summary;
  }
  return undefined;
}

interface ResolvedNodeContext {
  id: string;
  /** `null` when the target carries no node context (e.g. an un-enriched edge target). */
  kind: NodeKind | null;
  tags: string[];
  owner_session: string | null;
  group_id: string | null;
}

function isEdgeTarget(target: PermissionTarget): boolean {
  return target.edgeId !== undefined || (target.edge !== undefined && target.edge !== null);
}

function resolveNodeContext(nodeId: string, target: PermissionTarget, query: PermissionQuery): ResolvedNodeContext {
  const explicit = target.node && target.node.id === nodeId ? target.node : undefined;
  const listed = target.nodes?.find((ctx) => ctx && ctx.id === nodeId);
  const edgeTarget = isEdgeTarget(target);
  // Edge targets only carry node context when the caller enriched them
  // (`target.node` / `target.nodes` via `enrichPermissionTarget`). Without it,
  // `owner:self` / `tag:` / `kind:` must not match, while `group:` and
  // `nodes:[...]` still resolve from the layout / endpoints.
  const summary = edgeTarget ? undefined : findSummaryNode(query, nodeId);
  const graphNode = edgeTarget ? undefined : query.graph?.nodes?.find((node) => node.id === nodeId);
  const extra = graphNodeExtra(graphNode);
  const layoutNode = query.layout?.nodes?.[nodeId];
  const tagsSource =
    explicit && explicit.tags.length > 0
      ? explicit.tags
      : listed && listed.tags.length > 0
        ? listed.tags
        : summary && summary.tags.length > 0
          ? summary.tags
          : extra.tags;
  const owner =
    explicit?.owner_session ??
    listed?.owner_session ??
    summary?.owner_session ??
    extra.owner_session ??
    null;
  const kindSource = explicit?.kind ?? listed?.kind ?? summary?.kind ?? graphNode?.kind ?? null;
  const groupId =
    layoutNode?.group_id ??
    explicit?.group_id ??
    listed?.group_id ??
    summary?.group_id ??
    extra.group_id ??
    null;
  return {
    id: nodeId,
    kind: kindSource ?? null,
    tags: [...tagsSource],
    owner_session: owner ?? null,
    group_id: groupId ?? null,
  };
}

function targetNodeIds(target: PermissionTarget, query: PermissionQuery): string[] {
  const ids: string[] = [];
  const add = (id: string | null | undefined, allowEmpty = false): void => {
    if (typeof id !== 'string') return;
    if (id === '' && !allowEmpty) return;
    if (!ids.includes(id)) ids.push(id);
  };
  add(target.nodeId);
  // A synthetic node context (e.g. `add_node`) may have an empty id; keep it as
  // a candidate so `kind:` / `tag:` / `owner:self` scopes can inspect it.
  if (target.node) add(target.node.id, true);
  for (const ctx of target.nodes ?? []) add(ctx?.id, true);
  if (target.edgeId !== undefined || (target.edge !== undefined && target.edge !== null)) {
    let edge = target.edge ?? null;
    if (!edge && target.edgeId !== undefined) {
      edge = query.graph?.edges?.find((candidate) => candidate.id === target.edgeId) ?? null;
      if (edge) edge = { id: edge.id, from: edge.from, to: edge.to };
    }
    if (edge) {
      add(edge.from);
      add(edge.to);
    }
  }
  if (target.groupId !== undefined && target.groupId !== '') {
    const layoutNodes = query.layout?.nodes ?? {};
    for (const [id, layoutNode] of Object.entries(layoutNodes)) {
      if (layoutNode && layoutNode.group_id === target.groupId) add(id);
    }
    if (target.node && target.node.group_id === target.groupId) add(target.node.id);
  }
  return ids;
}

function scopeMatches(
  scope: string,
  target: PermissionTarget,
  actorSessionId: string,
  query: PermissionQuery,
): boolean {
  const raw = (scope ?? '').trim();
  if (raw === '' || raw === '*') return true;

  const nodeIds = targetNodeIds(target, query);
  const contexts = nodeIds.map((id) => resolveNodeContext(id, target, query));

  if (raw === 'owner:self') {
    return actorSessionId !== '' && contexts.some((ctx) => ctx.owner_session === actorSessionId);
  }
  if (raw.startsWith('owner:')) {
    const owner = raw.slice('owner:'.length);
    return owner !== '' && contexts.some((ctx) => ctx.owner_session === owner);
  }
  if (raw.startsWith('group:')) {
    const groupId = raw.slice('group:'.length);
    if (groupId === '') return false;
    if (target.groupId !== undefined && target.groupId === groupId) return true;
    if (target.node && target.node.group_id === groupId) return true;
    return contexts.some((ctx) => ctx.group_id === groupId);
  }
  if (raw.startsWith('tag:')) {
    const tag = raw.slice('tag:'.length);
    if (tag === '') return false;
    return contexts.some((ctx) => ctx.tags.includes(tag));
  }
  if (raw.startsWith('kind:')) {
    const kind = raw.slice('kind:'.length);
    if (kind === '') return false;
    return contexts.some((ctx) => ctx.kind !== null && ctx.kind === kind);
  }
  if (raw.startsWith('nodes:')) {
    const list = scopeNodesList(raw);
    if (!list || list.length === 0) return false;
    if (target.nodeId !== undefined && list.includes(target.nodeId)) return true;
    if (target.node && list.includes(target.node.id)) return true;
    if (target.groupId !== undefined && list.includes(target.groupId)) return true;
    return nodeIds.some((id) => list.includes(id));
  }
  return false;
}

// ---------------------------------------------------------------------------
// Capability evaluation
// ---------------------------------------------------------------------------

/**
 * Check one capability on one target. `human` / `system` always pass (including
 * frozen targets and `admin`). For sessions:
 * - `read` and `propose` are implicit (allowed even on frozen targets).
 * - Writes on a frozen node/group fail with `FROZEN_BY_HUMAN` — no capability
 *   (`admin` included) bypasses the freeze for a session.
 * - `admin` is human-only: sessions are always denied with `FORBIDDEN`.
 * - Everything else must be covered by a grant whose scope matches the target.
 */
export function can(
  actor: PatchActor,
  capability: Capability,
  target: PermissionTarget,
  query: PermissionQuery,
): PermissionDecision {
  if (!actor) return { allowed: false, code: PERMISSION_CODES.sessionRequired, reason: '缺少操作者身份' };
  if (actor.kind === 'human') return { allowed: true, reason: '人工操作始终允许' };
  if (actor.kind === 'system') return { allowed: true, reason: '系统操作始终允许' };
  if (!isCapability(capability)) {
    return { allowed: false, code: PERMISSION_CODES.unknownCapability, reason: `未知权限：${String(capability)}` };
  }
  const freezeExempt = capability === 'read' || capability === 'propose';
  if (!freezeExempt) {
    const frozen = isFrozenTarget(target, query.layout);
    if (frozen.frozen) {
      return {
        allowed: false,
        code: PERMISSION_CODES.frozen,
        reason: frozen.scope === 'group' ? '目标所在分组已被人工冻结' : '目标已被人工冻结',
      };
    }
  }
  if (capability === 'read' || capability === 'propose') {
    return { allowed: true, reason: 'read / propose 为会话隐式权限' };
  }
  // `admin` is recognized as a capability (grants may declare it) but is
  // human-only: no session can satisfy it, so no session can bypass a freeze
  // or toggle `set_frozen` even with an explicit admin role grant.
  if (capability === 'admin') {
    return {
      allowed: false,
      code: PERMISSION_CODES.forbidden,
      reason: 'admin 仅限人工或系统操作者，会话不可获得',
    };
  }
  const sessionId = typeof actor.session_id === 'string' ? actor.session_id : '';
  if (sessionId === '') {
    return { allowed: false, code: PERMISSION_CODES.sessionRequired, reason: '会话身份缺失，无法校验权限' };
  }
  const grants = grantsOfSession(sessionId, query.acl, query.roles);
  for (const grant of grants) {
    if (!grant.capabilities.includes(capability)) continue;
    if (scopeMatches(grant.scope, target, sessionId, query)) {
      return { allowed: true, matched: grant, reason: `授权 ${grant.scope}` };
    }
  }
  // Role-less ordinary sessions that claimed / own a node may follow up within
  // `owner:self` when the ACL allows claiming. Freeze and `admin` checks above
  // still win; `allow_claim_unassigned: false` disables this fallback.
  if (
    hasImplicitOwnerGrant(sessionId, query.acl) &&
    IMPLICIT_OWNER_CAPABILITIES.includes(capability) &&
    scopeMatches('owner:self', target, sessionId, query)
  ) {
    return {
      allowed: true,
      matched: { capabilities: [...IMPLICIT_OWNER_CAPABILITIES], scope: 'owner:self' },
      reason: '节点负责人隐式授权 owner:self',
    };
  }
  return { allowed: false, code: PERMISSION_CODES.forbidden, reason: `缺少权限 ${capability}（作用域未覆盖目标）` };
}

/** Any-of capabilities: allowed when at least one capability is allowed. */
export function canAny(
  actor: PatchActor,
  capabilities: Capability[],
  target: PermissionTarget,
  query: PermissionQuery,
): PermissionDecision {
  if (!Array.isArray(capabilities) || capabilities.length === 0) {
    return { allowed: false, code: PERMISSION_CODES.forbidden, reason: '未声明所需权限' };
  }
  let denied: PermissionDecision | null = null;
  for (const capability of capabilities) {
    const decision = can(actor, capability, target, query);
    if (decision.allowed) return decision;
    if (!denied || decision.code === PERMISSION_CODES.frozen) denied = decision;
  }
  const last = denied ?? { allowed: false, code: PERMISSION_CODES.forbidden, reason: '缺少所需权限' };
  if (last.code === PERMISSION_CODES.frozen) return last;
  return {
    allowed: false,
    code: last.code ?? PERMISSION_CODES.forbidden,
    reason: `需要任一权限：${capabilities.join(' / ')}（${last.reason ?? last.code ?? '拒绝'}）`,
  };
}

/**
 * Enrich a target with node contexts resolved by the caller (usually from
 * `NodeSummary`s). This fills `target.node` for node targets and
 * `target.nodes` for edge endpoints, which makes `owner:self`, `tag:` and
 * `kind:` selectors work even when the graph itself does not carry those
 * fields.
 */
export function enrichPermissionTarget(
  target: PermissionTarget,
  resolveNode: (nodeId: string) => PermissionNodeContext | null | undefined,
  graph?: BoardGraph,
): PermissionTarget {
  const next: PermissionTarget = { ...target };
  const primaryId = target.nodeId ?? target.node?.id;
  if (typeof primaryId === 'string' && primaryId !== '') {
    const resolved = resolveNode(primaryId);
    if (resolved) {
      const base = target.node && target.node.id === primaryId ? target.node : null;
      next.node = {
        id: primaryId,
        kind: base?.kind ?? resolved.kind ?? 'step',
        tags: base && base.tags.length > 0 ? [...base.tags] : [...(resolved.tags ?? [])],
        owner_session: base?.owner_session ?? resolved.owner_session ?? null,
        group_id: base?.group_id ?? resolved.group_id ?? null,
        ...(resolved.status !== undefined
          ? { status: resolved.status }
          : base?.status !== undefined
            ? { status: base.status }
            : {}),
        ...(resolved.degraded !== undefined
          ? { degraded: resolved.degraded }
          : base?.degraded !== undefined
            ? { degraded: base.degraded }
            : {}),
      };
    }
  }
  const extraIds: string[] = [];
  const add = (id: string | null | undefined): void => {
    if (typeof id === 'string' && id !== '' && !extraIds.includes(id)) extraIds.push(id);
  };
  for (const ctx of target.nodes ?? []) add(ctx?.id);
  if (target.edge) {
    add(target.edge.from);
    add(target.edge.to);
  } else if (target.edgeId !== undefined && graph) {
    const edge = graph.edges?.find((candidate) => candidate.id === target.edgeId);
    if (edge) {
      add(edge.from);
      add(edge.to);
    }
  }
  if (extraIds.length > 0) {
    const nodes: PermissionNodeContext[] = [];
    for (const id of extraIds) {
      const existing = target.nodes?.find((ctx) => ctx && ctx.id === id);
      const resolved = resolveNode(id);
      if (resolved) {
        nodes.push({
          id,
          kind: existing?.kind ?? resolved.kind ?? 'step',
          tags: existing && existing.tags.length > 0 ? [...existing.tags] : [...(resolved.tags ?? [])],
          owner_session: existing?.owner_session ?? resolved.owner_session ?? null,
          group_id: existing?.group_id ?? resolved.group_id ?? null,
          ...(resolved.status !== undefined
            ? { status: resolved.status }
            : existing?.status !== undefined
              ? { status: existing.status }
              : {}),
          ...(resolved.degraded !== undefined
            ? { degraded: resolved.degraded }
            : existing?.degraded !== undefined
              ? { degraded: existing.degraded }
              : {}),
        });
      } else if (existing) {
        nodes.push(existing);
      }
    }
    if (nodes.length > 0) next.nodes = nodes;
  }
  return next;
}

// ---------------------------------------------------------------------------
// Operation -> capability mapping
// ---------------------------------------------------------------------------

function boardTarget(): PermissionTarget {
  return { boardLevel: true };
}

function groupTarget(groupId: string | undefined): PermissionTarget {
  return { groupId };
}

function stateNodeContext(
  nodeId: string,
  state: { graph: BoardGraph; layout: LayoutData },
): PermissionNodeContext {
  const graphNode = state.graph?.nodes?.find((node) => node.id === nodeId);
  const extra = graphNodeExtra(graphNode);
  const layoutNode = state.layout?.nodes?.[nodeId];
  const groupId = layoutNode?.group_id ?? extra.group_id ?? null;
  return {
    id: nodeId,
    kind: graphNode?.kind ?? 'step',
    tags: [...extra.tags],
    owner_session: extra.owner_session,
    group_id: groupId ?? null,
  };
}

function nodeTarget(nodeId: string, state: { graph: BoardGraph; layout: LayoutData }): PermissionTarget {
  return { nodeId, node: stateNodeContext(nodeId, state) };
}

function edgeTarget(
  edgeId: string | undefined,
  state: { graph: BoardGraph; layout: LayoutData },
  patched?: { from?: string; to?: string },
): PermissionTarget {
  const graphEdge = edgeId !== undefined ? state.graph?.edges?.find((edge) => edge.id === edgeId) : undefined;
  const from = patched?.from ?? graphEdge?.from;
  const to = patched?.to ?? graphEdge?.to;
  const target: PermissionTarget = {};
  if (edgeId !== undefined) target.edgeId = edgeId;
  if (from !== undefined && to !== undefined) {
    target.edge = { ...(edgeId !== undefined ? { id: edgeId } : {}), from, to };
  }
  // Rewiring an edge to new endpoints touches those nodes as well.
  const extraIds: string[] = [];
  if (patched?.from !== undefined && patched.from !== '' && patched.from !== graphEdge?.from) extraIds.push(patched.from);
  if (patched?.to !== undefined && patched.to !== '' && patched.to !== graphEdge?.to) extraIds.push(patched.to);
  if (extraIds.length > 0) {
    target.nodes = extraIds.map((id) => stateNodeContext(id, state));
  }
  return target;
}

/** Fields of `update_node.patch` that require `content.write`. */
const UPDATE_NODE_CONTENT_FIELDS = [
  'title',
  'summary',
  'tags',
  'owner_session',
  'owner_role',
  'gate_mode',
  'target_board',
  'kind',
  'source',
] as const;

export function describeOp(
  op: CanvasOp,
  state: { graph: BoardGraph; layout: LayoutData },
): OpPermission {
  switch (op.op) {
    case 'add_node': {
      const explicitId = typeof op.node?.id === 'string' && op.node.id.trim() !== '' ? op.node.id.trim() : undefined;
      const tags = Array.isArray(op.node?.tags)
        ? op.node.tags.filter((tag): tag is string => typeof tag === 'string')
        : [];
      const kind: NodeKind = op.node?.kind ?? 'step';
      const groupId = typeof op.layout?.group_id === 'string' && op.layout.group_id !== '' ? op.layout.group_id : null;
      // New nodes match `*`, `group:<layout.group_id>`, `kind:`, `tag:`,
      // `nodes:[...]` containing the explicit id, and `owner:self` when the op
      // explicitly assigns `owner_session` to the acting session.
      const ownerSession =
        typeof op.node?.owner_session === 'string' && op.node.owner_session.trim() !== ''
          ? op.node.owner_session.trim()
          : null;
      const nodeContext: PermissionNodeContext = {
        id: explicitId ?? '',
        kind,
        tags,
        owner_session: ownerSession,
        group_id: groupId,
      };
      const target: PermissionTarget = { node: nodeContext };
      if (explicitId !== undefined) target.nodeId = explicitId;
      return {
        requirements: [['topology.write']],
        targets: [target],
        summary: `新增节点${explicitId ? ` ${explicitId}` : ''}`,
      };
    }
    case 'remove_node':
      return {
        requirements: [['topology.write']],
        targets: [nodeTarget(op.node_id, state)],
        summary: `删除节点 ${op.node_id}`,
      };
    case 'add_edge': {
      const target = edgeTarget(op.edge?.id, state, { from: op.edge?.from, to: op.edge?.to });
      return {
        requirements: [['topology.write']],
        targets: [target],
        summary: `新增连线 ${op.edge?.from ?? '?'} → ${op.edge?.to ?? '?'}`,
      };
    }
    case 'update_edge':
      return {
        requirements: [['topology.write']],
        targets: [edgeTarget(op.edge_id, state, op.patch)],
        summary: `修改连线 ${op.edge_id}`,
      };
    case 'remove_edge':
      return {
        requirements: [['topology.write']],
        targets: [edgeTarget(op.edge_id, state)],
        summary: `删除连线 ${op.edge_id}`,
      };
    case 'set_board_title':
      return {
        requirements: [['topology.write']],
        targets: [boardTarget()],
        summary: '修改画板标题',
      };
    case 'set_automation':
      return {
        requirements: [['topology.write']],
        targets: [boardTarget()],
        summary: '修改自动化规则',
      };
    case 'relink_source':
      return {
        requirements: [['topology.write']],
        targets: [nodeTarget(op.node_id, state)],
        summary: `重连节点 ${op.node_id} 的源文件`,
      };
    case 'update_node': {
      const patch = (op.patch ?? {}) as Record<string, unknown>;
      const hasContent = UPDATE_NODE_CONTENT_FIELDS.some((field) => patch[field] !== undefined);
      const hasStatus = patch.status !== undefined;
      const requirements: Capability[][] = [];
      if (hasContent || !hasStatus) requirements.push(['content.write']);
      if (hasStatus) requirements.push(['runtime.write', 'runtime.report']);
      return {
        requirements,
        targets: [nodeTarget(op.node_id, state)],
        summary: `更新节点 ${op.node_id}${hasStatus ? '（含状态）' : ''}`,
      };
    }
    case 'update_node_body':
      return {
        requirements: [['content.write']],
        targets: [nodeTarget(op.node_id, state)],
        summary: `更新节点 ${op.node_id} 正文`,
      };
    case 'replace_node_lines':
      return {
        requirements: [['content.write']],
        targets: [nodeTarget(op.node_id, state)],
        summary: `替换节点 ${op.node_id} 第 ${op.start_line}-${op.end_line} 行`,
      };
    case 'append_directive':
      return {
        requirements: [['content.write']],
        targets: [nodeTarget(op.node_id, state)],
        summary: `向节点 ${op.node_id} 追加指令`,
      };
    case 'attach_artifact':
      return {
        requirements: [['content.write']],
        targets: [nodeTarget(op.node_id, state)],
        summary: `向节点 ${op.node_id} 附加产物`,
      };
    case 'detach_artifact':
      return {
        requirements: [['content.write']],
        targets: [nodeTarget(op.node_id, state)],
        summary: `从节点 ${op.node_id} 移除产物 ${op.output_id}`,
      };
    case 'pin_artifact':
      return {
        requirements: [['content.write']],
        targets: [nodeTarget(op.node_id, state)],
        summary: `在节点 ${op.node_id} 固定产物 ${op.output_id}`,
      };
    case 'set_node_layout': {
      const requirements: Capability[][] = [['layout.write']];
      const patch = (op.patch ?? {}) as Record<string, unknown>;
      // Freeze state must not be toggled through a layout grant.
      if (patch.frozen !== undefined || patch.frozen_by !== undefined) requirements.push(['admin']);
      return {
        requirements,
        targets: [nodeTarget(op.node_id, state)],
        summary: `调整节点 ${op.node_id} 布局`,
      };
    }
    case 'set_layout': {
      const targets: PermissionTarget[] = [];
      for (const entry of op.nodes ?? []) {
        if (entry && typeof entry.id === 'string' && entry.id !== '') targets.push(nodeTarget(entry.id, state));
      }
      for (const entry of op.groups ?? []) {
        if (entry && typeof entry.id === 'string' && entry.id !== '') targets.push(groupTarget(entry.id));
      }
      const touchesBoardLevel = (op.notes?.length ?? 0) > 0 || op.viewport !== undefined || targets.length === 0;
      if (touchesBoardLevel) targets.push(boardTarget());
      return {
        requirements: [['layout.write']],
        targets,
        summary: '批量调整布局',
      };
    }
    case 'add_group':
      return {
        requirements: [['layout.write']],
        targets: [groupTarget(op.group?.id)],
        summary: `新增分组${op.group?.id ? ` ${op.group.id}` : ''}`,
      };
    case 'update_group': {
      const requirements: Capability[][] = [['layout.write']];
      const patch = (op.patch ?? {}) as Record<string, unknown>;
      if (patch.frozen !== undefined || patch.frozen_by !== undefined) requirements.push(['admin']);
      return {
        requirements,
        targets: [groupTarget(op.group_id)],
        summary: `修改分组 ${op.group_id}`,
      };
    }
    case 'remove_group':
      return {
        requirements: [['layout.write']],
        targets: [groupTarget(op.group_id)],
        summary: `删除分组 ${op.group_id}`,
      };
    case 'add_sticky':
      return {
        requirements: [['layout.write']],
        targets: [boardTarget()],
        summary: '新增便签',
      };
    case 'update_sticky':
      return {
        requirements: [['layout.write']],
        targets: [boardTarget()],
        summary: `修改便签 ${op.note_id}`,
      };
    case 'remove_sticky':
      return {
        requirements: [['layout.write']],
        targets: [boardTarget()],
        summary: `删除便签 ${op.note_id}`,
      };
    case 'set_paused':
      return {
        requirements: [['runtime.write']],
        targets: [boardTarget()],
        summary: op.paused ? '暂停画板' : '恢复画板',
      };
    case 'gate_decision': {
      const graphNode = state.graph?.nodes?.find((node) => node.id === op.node_id);
      const gateMode = typeof graphNode?.gate_mode === 'string' ? graphNode.gate_mode.trim() : '';
      const humanOnly = gateMode === '' || gateMode === 'human';
      return {
        requirements: [['review.write']],
        targets: [nodeTarget(op.node_id, state)],
        summary: `审批门 ${op.node_id}：${op.decision === 'approve' ? '通过' : '驳回'}`,
        ...(humanOnly ? { humanOnly: true } : {}),
      };
    }
    case 'set_frozen': {
      // `admin` is human-only in evaluation (see `can`), so sessions can never
      // satisfy this requirement: freezing/unfreezing is a human-only action
      // and human freeze is supreme.
      const target = op.target_kind === 'group' ? groupTarget(op.target_id) : nodeTarget(op.target_id, state);
      return {
        requirements: [['admin']],
        targets: [target],
        summary: `${op.frozen ? '冻结' : '解冻'}${op.target_kind === 'group' ? '分组' : '节点'} ${op.target_id}`,
      };
    }
    default: {
      const unknownOp = op as { op?: string };
      throw new Error(`未知画布操作：${String(unknownOp.op)}`);
    }
  }
}

/**
 * Evaluate an `OpPermission` for `actor`:
 * - `human` / `system` always pass.
 * - `humanOnly` ops are rejected for sessions with code `HUMAN_ONLY`.
 * - Every target must satisfy every any-of requirement group.
 */
export function checkOpPermission(
  actor: PatchActor,
  permission: OpPermission,
  query: PermissionQuery,
): PermissionDecision {
  if (!actor) return { allowed: false, code: PERMISSION_CODES.sessionRequired, reason: '缺少操作者身份' };
  if (actor.kind === 'human') return { allowed: true, reason: '人工操作始终允许' };
  if (actor.kind === 'system') return { allowed: true, reason: '系统操作始终允许' };
  if (permission.humanOnly) {
    return {
      allowed: false,
      code: PERMISSION_CODES.humanOnly,
      reason: `操作「${permission.summary}」仅限人工确认`,
    };
  }
  const requirements = permission.requirements ?? [];
  if (requirements.length === 0) return { allowed: true, reason: '无需额外权限' };
  const targets = permission.targets && permission.targets.length > 0 ? permission.targets : [boardTarget()];
  let matched: Grant | undefined;
  let frozen: PermissionDecision | null = null;
  for (const target of targets) {
    for (const requirement of requirements) {
      const decision = canAny(actor, requirement, target, query);
      if (!decision.allowed) {
        if (decision.code === PERMISSION_CODES.frozen) {
          frozen = decision;
          continue;
        }
        return decision;
      }
      if (decision.matched && !matched) matched = decision.matched;
    }
  }
  if (frozen) return frozen;
  return matched ? { allowed: true, matched } : { allowed: true };
}

/** True when a grant's scope matches a single target (exposed for tests/tools). */
export function scopeMatchesTarget(
  scope: string,
  target: PermissionTarget,
  actorSessionId: string,
  query: PermissionQuery,
): boolean {
  return scopeMatches(scope, target, actorSessionId, query);
}
