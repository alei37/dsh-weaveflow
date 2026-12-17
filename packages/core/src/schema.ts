/**
 * Schema validation and normalization for the on-disk files. All parsers are
 * tolerant: a malformed structure yields issues and safe defaults instead of
 * throwing, except where the caller asks for strict validation.
 */
import {
  parseYamlMapping,
  sha256Hex,
  yamlStringify,
} from './md-codec';
import {
  ACL_MODES,
  LAYOUT_SCHEMA_VERSION,
  type AclConfig,
  type AclMode,
  type BoardGraph,
  type BoardIndex,
  type BoardMeta,
  type Grant,
  type GroupLayout,
  type LayoutData,
  type NodeLayout,
  type NodeStatus,
  type ParseIssue,
  type RolesConfig,
  type StickyNote,
  type ViewportState,
  isCapability,
  isNodeStatus,
} from './protocol';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function asString(value: unknown, fallback = ''): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return fallback;
}

export function asNumber(value: unknown, fallback = 0): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isFinite(n) ? n : fallback;
}

export function asBoolean(value: unknown, fallback = false): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

export function asStringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string');
  return [];
}

export function slugify(value: string, fallback = 'item'): string {
  const slug = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-+/g, '-')
    .slice(0, 48);
  return slug || fallback;
}

export function normalizeBoardId(value: unknown): string | null {
  const id = asString(value).trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(id)) return null;
  return id;
}

export function normalizeNodeId(value: unknown): string | null {
  const id = asString(value).trim();
  if (!/^[a-zA-Z0-9\u4e00-\u9fff][a-zA-Z0-9\u4e00-\u9fff_.-]{0,95}$/.test(id)) return null;
  return id;
}

export function normalizeEdgeId(value: unknown): string | null {
  return normalizeNodeId(value);
}

export function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

// ---------------------------------------------------------------------------
// index.yaml
// ---------------------------------------------------------------------------

export function normalizeBoardIndex(value: unknown): { index: BoardIndex; issues: ParseIssue[] } {
  const issues: ParseIssue[] = [];
  const record = isRecord(value) ? value : {};
  const boards: BoardMeta[] = [];
  const seen = new Set<string>();
  const rawBoards = Array.isArray(record.boards) ? record.boards : [];
  for (const raw of rawBoards) {
    if (!isRecord(raw)) continue;
    const id = normalizeBoardId(raw.id);
    if (!id || seen.has(id)) {
      issues.push({ code: 'INDEX_BOARD_ID_INVALID', message: `画板 id 缺失、非法或重复：${String(raw.id ?? '')}` });
      continue;
    }
    seen.add(id);
    const title = asString(raw.title).trim() || id;
    let path = asString(raw.path).trim();
    if (!path) path = `workflows/${id}`;
    path = path.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
    if (path.startsWith('/') || path.split('/').includes('..')) {
      issues.push({ code: 'INDEX_BOARD_PATH_INVALID', message: `画板 ${id} 的 path 必须位于工作区内：${path}` });
      continue;
    }
    boards.push({
      id,
      title,
      path,
      pinned: raw.pinned === true,
      archived: raw.archived === true,
    });
  }
  let defaultBoard = asString(record.default_board).trim() || undefined;
  if (defaultBoard && !boards.some((board) => board.id === defaultBoard)) defaultBoard = undefined;
  if (!defaultBoard && boards.length > 0) defaultBoard = boards.find((board) => !board.archived)?.id ?? boards[0].id;
  return {
    index: {
      schema_version: asNumber(record.schema_version, 1),
      ...(defaultBoard ? { default_board: defaultBoard } : {}),
      boards,
    },
    issues,
  };
}

export function parseBoardIndexYaml(text: string): { index: BoardIndex; issues: ParseIssue[] } {
  const parsed = parseYamlMapping(text, 1);
  if (!parsed.ok || !parsed.data) {
    return { index: { schema_version: 1, boards: [] }, issues: parsed.issues };
  }
  return normalizeBoardIndex(parsed.data);
}

export function renderBoardIndexYaml(index: BoardIndex): string {
  const ordered: Record<string, unknown> = {
    schema_version: index.schema_version ?? 1,
  };
  const boards = index.boards.map((board) => ({
    id: board.id,
    title: board.title,
    path: board.path,
    pinned: board.pinned === true,
    archived: board.archived === true,
  }));
  const defaultBoard = index.default_board && boards.some((board) => board.id === index.default_board)
    ? index.default_board
    : boards.find((board) => !board.archived)?.id;
  if (defaultBoard) ordered.default_board = defaultBoard;
  ordered.boards = boards;
  return yamlStringify(ordered, {
    lineWidth: 0,
    indent: 2,
    defaultStringType: 'QUOTE_DOUBLE',
    defaultKeyType: 'PLAIN',
  });
}

// ---------------------------------------------------------------------------
// layout.json
// ---------------------------------------------------------------------------

export const DEFAULT_NODE_WIDTH = 268;
export const DEFAULT_NODE_HEIGHT = 132;
export const DEFAULT_GROUP_WIDTH = 520;
export const DEFAULT_GROUP_HEIGHT = 280;
export const DEFAULT_STICKY_WIDTH = 220;
export const DEFAULT_STICKY_HEIGHT = 120;

export function emptyLayout(rev = 0): LayoutData {
  return {
    schema_version: LAYOUT_SCHEMA_VERSION,
    rev,
    viewport: { x: 0, y: 0, zoom: 0.9 },
    groups: [],
    nodes: {},
    notes: [],
  };
}

function normalizeViewport(value: unknown): ViewportState | undefined {
  if (!isRecord(value)) return undefined;
  return {
    x: asNumber(value.x, 0),
    y: asNumber(value.y, 0),
    zoom: asNumber(value.zoom, 1) || 1,
  };
}

export function normalizeLayout(value: unknown): { layout: LayoutData; issues: ParseIssue[] } {
  const issues: ParseIssue[] = [];
  const record = isRecord(value) ? value : {};
  if (!isRecord(value)) issues.push({ code: 'LAYOUT_NOT_OBJECT', message: 'layout.json 必须是 JSON 对象' });
  const groups: GroupLayout[] = [];
  const rawGroups = Array.isArray(record.groups) ? record.groups : [];
  for (const raw of rawGroups) {
    if (!isRecord(raw)) continue;
    const id = asString(raw.id).trim();
    if (!id) continue;
    groups.push({
      id,
      label: asString(raw.label).trim() || id,
      x: asNumber(raw.x, 0),
      y: asNumber(raw.y, 0),
      width: Math.max(80, asNumber(raw.width, DEFAULT_GROUP_WIDTH)),
      height: Math.max(60, asNumber(raw.height, DEFAULT_GROUP_HEIGHT)),
      collapsed: raw.collapsed === true,
      color: typeof raw.color === 'string' ? raw.color : null,
      frozen: raw.frozen === true,
      frozen_by: typeof raw.frozen_by === 'string' ? raw.frozen_by : null,
    });
  }
  const nodes: Record<string, NodeLayout> = {};
  const rawNodes = isRecord(record.nodes) ? record.nodes : {};
  for (const [id, raw] of Object.entries(rawNodes)) {
    if (!isRecord(raw)) continue;
    const layout: NodeLayout = {
      x: asNumber(raw.x, 0),
      y: asNumber(raw.y, 0),
      width: Math.max(60, asNumber(raw.width, DEFAULT_NODE_WIDTH)),
      height: Math.max(40, asNumber(raw.height, DEFAULT_NODE_HEIGHT)),
      group_id: typeof raw.group_id === 'string' && raw.group_id.trim() !== '' ? raw.group_id.trim() : null,
      color: typeof raw.color === 'string' ? raw.color : null,
      frozen: raw.frozen === true,
      frozen_by: typeof raw.frozen_by === 'string' ? raw.frozen_by : null,
    };
    nodes[id] = layout;
  }
  const notes: StickyNote[] = [];
  const rawNotes = Array.isArray(record.notes) ? record.notes : [];
  for (const raw of rawNotes) {
    if (!isRecord(raw)) continue;
    const id = asString(raw.id).trim();
    if (!id) continue;
    notes.push({
      id,
      text: asString(raw.text),
      x: asNumber(raw.x, 0),
      y: asNumber(raw.y, 0),
      width: Math.max(80, asNumber(raw.width, DEFAULT_STICKY_WIDTH)),
      height: Math.max(60, asNumber(raw.height, DEFAULT_STICKY_HEIGHT)),
      color: typeof raw.color === 'string' ? raw.color : null,
      frozen: raw.frozen === true,
    });
  }
  const rev = Math.max(0, Math.floor(asNumber(record.rev, 0)));
  const viewport = normalizeViewport(record.viewport);
  const layout: LayoutData = {
    schema_version: asNumber(record.schema_version, LAYOUT_SCHEMA_VERSION),
    rev,
    ...(viewport ? { viewport } : {}),
    groups,
    nodes,
    notes,
  };
  // Drop dangling group references.
  const groupIds = new Set(groups.map((group) => group.id));
  for (const node of Object.values(layout.nodes)) {
    if (node.group_id && !groupIds.has(node.group_id)) node.group_id = null;
  }
  return { layout, issues };
}

export function parseLayoutJson(text: string): { layout: LayoutData; issues: ParseIssue[] } {
  try {
    const parsed = JSON.parse(text);
    if (!isRecord(parsed)) {
      return { layout: emptyLayout(), issues: [{ code: 'LAYOUT_NOT_OBJECT', message: 'layout.json 必须是 JSON 对象' }] };
    }
    return normalizeLayout(parsed);
  } catch (error: any) {
    const message = String(error?.message ?? error);
    const lineMatch = /position (\d+)/.exec(message);
    let line: number | undefined;
    if (lineMatch) {
      const pos = Number(lineMatch[1]);
      line = text.slice(0, pos).split('\n').length;
    }
    return { layout: emptyLayout(), issues: [{ code: 'LAYOUT_PARSE', message: `layout.json 解析失败：${message}`, ...(line ? { line } : {}) }] };
  }
}

export function renderLayoutJson(layout: LayoutData): string {
  // Keep a stable, readable key order and compact-ish formatting.
  const ordered = {
    schema_version: layout.schema_version ?? LAYOUT_SCHEMA_VERSION,
    rev: layout.rev ?? 0,
    ...(layout.viewport ? { viewport: layout.viewport } : {}),
    groups: layout.groups.map((group) => ({
      id: group.id,
      label: group.label,
      x: Math.round(group.x),
      y: Math.round(group.y),
      width: Math.round(group.width),
      height: Math.round(group.height),
      collapsed: group.collapsed === true,
      color: group.color ?? null,
      frozen: group.frozen === true,
      frozen_by: group.frozen_by ?? null,
    })),
    nodes: Object.fromEntries(
      Object.entries(layout.nodes)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([id, node]) => [
          id,
          {
            x: Math.round(node.x),
            y: Math.round(node.y),
            width: Math.round(node.width ?? DEFAULT_NODE_WIDTH),
            height: Math.round(node.height ?? DEFAULT_NODE_HEIGHT),
            group_id: node.group_id ?? null,
            color: node.color ?? null,
            frozen: node.frozen === true,
            frozen_by: node.frozen_by ?? null,
          },
        ]),
    ),
    notes: layout.notes.map((note) => ({
      id: note.id,
      text: note.text,
      x: Math.round(note.x),
      y: Math.round(note.y),
      width: Math.round(note.width),
      height: Math.round(note.height),
      color: note.color ?? null,
    })),
  };
  return JSON.stringify(ordered, null, 2) + '\n';
}

/** Ensure every graph node has a layout entry; place new ones on a grid. */
export function reconcileLayoutWithGraph(layout: LayoutData, graph: BoardGraph): LayoutData {
  const next = clone(layout);
  let index = 0;
  for (const node of graph.nodes) {
    if (next.nodes[node.id]) continue;
    const col = index % 4;
    const row = Math.floor(index / 4);
    next.nodes[node.id] = {
      x: 80 + col * (DEFAULT_NODE_WIDTH + 48),
      y: 100 + row * (DEFAULT_NODE_HEIGHT + 56),
      width: DEFAULT_NODE_WIDTH,
      height: DEFAULT_NODE_HEIGHT,
      group_id: null,
      color: null,
      frozen: false,
      frozen_by: null,
    };
    index += 1;
  }
  return next;
}

export function findNodeLayout(layout: LayoutData, nodeId: string): NodeLayout | null {
  return layout.nodes[nodeId] ?? null;
}

export function layoutHash(layout: LayoutData): string {
  return sha256Hex(renderLayoutJson(layout));
}

// ---------------------------------------------------------------------------
// roles.yaml / acl.yaml
// ---------------------------------------------------------------------------

export function normalizeGrant(raw: unknown): Grant | null {
  if (!isRecord(raw)) return null;
  const capsRaw = Array.isArray(raw.capabilities) ? raw.capabilities : Array.isArray(raw.caps) ? raw.caps : [];
  const capabilities = capsRaw.filter((cap) => isCapability(cap));
  let scope = typeof raw.scope === 'string' && raw.scope.trim() !== '' ? raw.scope.trim() : '*';
  if (!isValidScope(scope)) return null;
  if (capabilities.length === 0) return null;
  return { capabilities: [...new Set(capabilities)], scope };
}

export const SCOPE_SYNTAX = /^(?:\*|owner:self|group:[A-Za-z0-9_\u4e00-\u9fff.-]+|tag:[A-Za-z0-9_\u4e00-\u9fff.-]+|kind:[a-z_]+|nodes:\[[^\]\s]*(?:,[^\]\s]+)*\])$/;

export function isValidScope(scope: string): boolean {
  if (!SCOPE_SYNTAX.test(scope)) return false;
  if (scope.startsWith('nodes:[')) {
    const inner = scope.slice('nodes:['.length, -1).trim();
    if (inner === '') return false;
    return inner.split(',').every((id) => /^[A-Za-z0-9_\u4e00-\u9fff.-]+$/.test(id.trim()));
  }
  return true;
}

export function normalizeRoles(value: unknown): { config: RolesConfig; issues: ParseIssue[] } {
  const issues: ParseIssue[] = [];
  const record = isRecord(value) ? value : {};
  const roles: RolesConfig['roles'] = {};
  const rawRoles = isRecord(record.roles) ? record.roles : {};
  for (const [name, raw] of Object.entries(rawRoles)) {
    if (!/^[A-Za-z0-9_\u4e00-\u9fff.-]+$/.test(name)) {
      issues.push({ code: 'ROLE_NAME_INVALID', message: `角色名非法：${name}` });
      continue;
    }
    if (!isRecord(raw)) continue;
    const rawGrants = Array.isArray(raw.grants) ? raw.grants : [];
    const grants = rawGrants.map(normalizeGrant).filter((grant): grant is Grant => grant !== null);
    if (grants.length !== rawGrants.length) {
      issues.push({ code: 'ROLE_GRANT_INVALID', message: `角色 ${name} 含无法识别的 grant`, });
    }
    roles[name] = {
      title: asString(raw.title) || undefined,
      description: asString(raw.description) || undefined,
      grants,
    };
  }
  return { config: { schema_version: asNumber(record.schema_version, 1), roles }, issues };
}

export function parseRolesYaml(text: string): { config: RolesConfig; issues: ParseIssue[] } {
  const parsed = parseYamlMapping(text, 1);
  if (!parsed.ok || !parsed.data) {
    return { config: { schema_version: 1, roles: {} }, issues: parsed.issues };
  }
  return normalizeRoles(parsed.data);
}

export function renderRolesYaml(config: RolesConfig): string {
  return yamlStringify(
    {
      schema_version: config.schema_version ?? 1,
      roles: Object.fromEntries(
        Object.entries(config.roles).map(([name, role]) => [
          name,
          {
            ...(role.title ? { title: role.title } : {}),
            ...(role.description ? { description: role.description } : {}),
            grants: role.grants.map((grant) => ({ capabilities: grant.capabilities, scope: grant.scope })),
          },
        ]),
      ),
    },
    { lineWidth: 0, indent: 2, defaultStringType: 'QUOTE_DOUBLE', defaultKeyType: 'PLAIN' },
  );
}

export function normalizeAcl(value: unknown): { config: AclConfig; issues: ParseIssue[] } {
  const issues: ParseIssue[] = [];
  const record = isRecord(value) ? value : {};
  const modeRaw = asString(record.mode, 'role_based');
  const mode: AclMode = (ACL_MODES as readonly string[]).includes(modeRaw) ? (modeRaw as AclMode) : 'role_based';
  if (modeRaw !== mode) issues.push({ code: 'ACL_MODE_INVALID', message: `未知 acl mode "${modeRaw}"，按 role_based 处理` });
  const sessions: AclConfig['sessions'] = {};
  const rawSessions = isRecord(record.sessions) ? record.sessions : {};
  for (const [sessionId, raw] of Object.entries(rawSessions)) {
    if (!isRecord(raw)) continue;
    const grantsRaw = Array.isArray(raw.grants) ? raw.grants : [];
    const grants = grantsRaw.map(normalizeGrant).filter((grant): grant is Grant => grant !== null);
    sessions[sessionId] = {
      roles: asStringArray(raw.roles),
      grants,
    };
  }
  const autoGrants: AclConfig['auto_grants'] = [];
  const rawAuto = Array.isArray(record.auto_grants) ? record.auto_grants : [];
  for (const raw of rawAuto) {
    if (!isRecord(raw)) continue;
    const grant = normalizeGrant(raw);
    const sessionId = asString(raw.session_id).trim();
    if (!grant || !sessionId) continue;
    autoGrants.push({
      ...grant,
      session_id: sessionId,
      granted_at: asString(raw.granted_at) || undefined,
      granted_by: asString(raw.granted_by) || undefined,
      reason: asString(raw.reason) || undefined,
    });
  }
  return {
    config: {
      schema_version: asNumber(record.schema_version, 1),
      mode,
      ...(typeof record.allow_claim_unassigned === 'boolean'
        ? { allow_claim_unassigned: record.allow_claim_unassigned }
        : {}),
      sessions,
      auto_grants: autoGrants,
    },
    issues,
  };
}

export function parseAclYaml(text: string): { config: AclConfig; issues: ParseIssue[] } {
  const parsed = parseYamlMapping(text, 1);
  if (!parsed.ok || !parsed.data) {
    return { config: defaultAclConfig(), issues: parsed.issues };
  }
  return normalizeAcl(parsed.data);
}

export function defaultAclConfig(): AclConfig {
  return { schema_version: 1, mode: 'role_based', sessions: {}, auto_grants: [] };
}

export function renderAclYaml(config: AclConfig): string {
  const ordered: Record<string, unknown> = {
    schema_version: config.schema_version ?? 1,
    mode: config.mode,
    ...(typeof config.allow_claim_unassigned === 'boolean'
      ? { allow_claim_unassigned: config.allow_claim_unassigned }
      : {}),
    sessions: Object.fromEntries(
      Object.entries(config.sessions).map(([sessionId, binding]) => [
        sessionId,
        {
          roles: binding.roles ?? [],
          ...(binding.grants && binding.grants.length > 0
            ? { grants: binding.grants.map((grant) => ({ capabilities: grant.capabilities, scope: grant.scope })) }
            : {}),
        },
      ]),
    ),
  };
  if (config.auto_grants.length > 0) {
    ordered.auto_grants = config.auto_grants.map((grant) => ({
      session_id: grant.session_id,
      capabilities: grant.capabilities,
      scope: grant.scope,
      ...(grant.granted_at ? { granted_at: grant.granted_at } : {}),
      ...(grant.granted_by ? { granted_by: grant.granted_by } : {}),
      ...(grant.reason ? { reason: grant.reason } : {}),
    }));
  }
  return yamlStringify(ordered, {
    lineWidth: 0,
    indent: 2,
    defaultStringType: 'QUOTE_DOUBLE',
    defaultKeyType: 'PLAIN',
  });
}

/** Default role templates shipped in a fresh `.dsh-canvas/roles.yaml`. */
export function defaultRolesConfig(): RolesConfig {
  return {
    schema_version: 1,
    roles: {
      pipeline_controller: {
        title: '流程控制',
        description: '可维护拓扑、推进状态与更新布局。',
        grants: [
          { capabilities: ['read', 'propose', 'topology.write', 'layout.write', 'runtime.write', 'content.write', 'review.write'], scope: '*' },
        ],
      },
      layout_artist: {
        title: '绘图排版',
        description: '只改布局与便签，不碰节点正文。',
        grants: [
          { capabilities: ['read', 'propose', 'layout.write'], scope: '*' },
        ],
      },
      qc_reviewer: {
        title: 'QC 质检',
        description: '对全图节点追加评审结论。',
        grants: [
          { capabilities: ['read', 'propose', 'review.write'], scope: '*' },
        ],
      },
      worker: {
        title: '节点执行者',
        description: '只能更新自己负责的节点正文与状态。',
        grants: [
          { capabilities: ['read', 'propose', 'content.write', 'runtime.report', 'layout.write'], scope: 'owner:self' },
          { capabilities: ['read', 'propose', 'review.write'], scope: 'owner:self' },
        ],
      },
      observer: {
        title: '观察者',
        description: '只读并可提交变更提议。',
        grants: [{ capabilities: ['read', 'propose'], scope: '*' }],
      },
    },
  };
}

export function defaultBoardAcl(): AclConfig {
  return defaultAclConfig();
}

export function isStatus(value: unknown): value is NodeStatus {
  return isNodeStatus(value);
}
