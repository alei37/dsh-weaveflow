import { describe, expect, it } from 'vitest';
import {
  DEFAULT_GROUP_HEIGHT,
  DEFAULT_GROUP_WIDTH,
  DEFAULT_NODE_HEIGHT,
  DEFAULT_NODE_WIDTH,
  DEFAULT_STICKY_HEIGHT,
  DEFAULT_STICKY_WIDTH,
  asBoolean,
  asNumber,
  asString,
  asStringArray,
  clone,
  defaultAclConfig,
  defaultBoardAcl,
  defaultRolesConfig,
  emptyLayout,
  findNodeLayout,
  isRecord,
  isStatus,
  isValidScope,
  layoutHash,
  normalizeAcl,
  normalizeBoardId,
  normalizeBoardIndex,
  normalizeEdgeId,
  normalizeGrant,
  normalizeLayout,
  normalizeNodeId,
  normalizeRoles,
  parseAclYaml,
  parseBoardIndexYaml,
  parseLayoutJson,
  parseRolesYaml,
  reconcileLayoutWithGraph,
  renderAclYaml,
  renderBoardIndexYaml,
  renderLayoutJson,
  renderRolesYaml,
  slugify,
} from '../../packages/core/src/schema';
import type { AclConfig, BoardGraph, LayoutData, RolesConfig } from '../../packages/core/src/protocol';

describe('primitive helpers', () => {
  it('coerces records, strings, numbers, booleans and arrays', () => {
    expect(isRecord({})).toBe(true);
    expect(isRecord([])).toBe(false);
    expect(isRecord(null)).toBe(false);
    expect(isRecord('x')).toBe(false);
    expect(asString('a')).toBe('a');
    expect(asString(12)).toBe('12');
    expect(asString(null, 'fallback')).toBe('fallback');
    expect(asString({})).toBe('');
    expect(asNumber('42')).toBe(42);
    expect(asNumber('nope', 5)).toBe(5);
    expect(asNumber(Number.POSITIVE_INFINITY, 7)).toBe(7);
    expect(asBoolean(true, false)).toBe(true);
    expect(asBoolean('true', false)).toBe(false);
    expect(asBoolean(undefined, true)).toBe(true);
    expect(asStringArray(['a', 1, 'b', null])).toEqual(['a', 'b']);
    expect(asStringArray('a')).toEqual([]);
  });

  it('slugifies ids and validates identifiers', () => {
    expect(slugify('Hello World!')).toBe('hello-world');
    expect(slugify('中文 标题')).toBe('中文-标题');
    expect(slugify('---')).toBe('item');
    expect(slugify('', 'board')).toBe('board');
    expect(slugify('a'.repeat(80)).length).toBeLessThanOrEqual(48);

    expect(normalizeBoardId('demo_1')).toBe('demo_1');
    expect(normalizeBoardId('A-b')).toBe('A-b');
    expect(normalizeBoardId('-bad')).toBeNull();
    expect(normalizeBoardId('has space')).toBeNull();
    expect(normalizeBoardId('')).toBeNull();
    expect(normalizeBoardId('a'.repeat(65))).toBeNull();

    expect(normalizeNodeId('n1')).toBe('n1');
    expect(normalizeNodeId('中文-节点_1.a')).toBe('中文-节点_1.a');
    expect(normalizeNodeId('.bad')).toBeNull();
    expect(normalizeNodeId('a/b')).toBeNull();
    expect(normalizeEdgeId('e1')).toBe('e1');
    expect(normalizeEdgeId('bad id')).toBeNull();
  });

  it('deep clones values', () => {
    const value = { a: [1, { b: 2 }] };
    const copy = clone(value);
    expect(copy).toEqual(value);
    expect(copy).not.toBe(value);
    copy.a.push(3);
    expect(value.a).toHaveLength(2);
  });
});

describe('board index', () => {
  it('normalizes boards, paths and defaults tolerantly', () => {
    const { index, issues } = normalizeBoardIndex({
      schema_version: 1,
      default_board: 'missing',
      boards: [
        { id: 'b1', title: 'Board 1', path: './workflows/b1/', pinned: true },
        { id: 'b2', path: 'workflows/b2', archived: true },
        { id: 'bad id', title: 'nope' },
        { id: 'b3', path: '../escape' },
        { id: 'b1', title: 'dup' },
      ],
    });
    expect(index.boards.map((board) => board.id)).toEqual(['b1', 'b2']);
    expect(index.boards[0]).toEqual({ id: 'b1', title: 'Board 1', path: 'workflows/b1', pinned: true, archived: false });
    expect(index.boards[1]).toEqual({ id: 'b2', title: 'b2', path: 'workflows/b2', pinned: false, archived: true });
    // default_board fell back to the first non-archived board.
    expect(index.default_board).toBe('b1');
    const codes = issues.map((issue) => issue.code);
    expect(codes).toContain('INDEX_BOARD_ID_INVALID');
    expect(codes).toContain('INDEX_BOARD_PATH_INVALID');
    // Absolute path also rejected.
    expect(normalizeBoardIndex({ boards: [{ id: 'x', path: '/abs' }] }).index.boards).toEqual([]);
  });

  it('accepts an explicit valid default and computes one when absent', () => {
    expect(
      normalizeBoardIndex({ default_board: 'b2', boards: [{ id: 'b1' }, { id: 'b2', archived: true }] }).index.default_board,
    ).toBe('b2');
    expect(normalizeBoardIndex({ boards: [{ id: 'b1', archived: true }, { id: 'b2' }] }).index.default_board).toBe('b2');
    const onlyArchived = normalizeBoardIndex({ boards: [{ id: 'b1', archived: true }] }).index.default_board;
    expect(onlyArchived).toBe('b1');
    expect(normalizeBoardIndex(null).index).toEqual({ schema_version: 1, boards: [] });
  });

  it('parses and renders YAML round-trips', () => {
    const bad = parseBoardIndexYaml('boards: [oops\n');
    expect(bad.index.boards).toEqual([]);
    expect(bad.issues.length).toBeGreaterThan(0);

    const text = renderBoardIndexYaml({
      schema_version: 1,
      default_board: 'b2',
      boards: [
        { id: 'b1', title: 'One', path: 'workflows/b1', pinned: true, archived: false },
        { id: 'b2', title: 'Two', path: 'workflows/b2', pinned: false, archived: true },
      ],
    });
    const parsed = parseBoardIndexYaml(text);
    expect(parsed.issues).toEqual([]);
    expect(parsed.index.default_board).toBe('b2');
    expect(parsed.index.boards.map((b) => [b.id, b.title, b.pinned, b.archived])).toEqual([
      ['b1', 'One', true, false],
      ['b2', 'Two', false, true],
    ]);

    // Unknown default_board is dropped from the rendered YAML and first non-archived wins.
    const text2 = renderBoardIndexYaml({
      schema_version: 1,
      default_board: 'ghost',
      boards: [
        { id: 'b1', title: 'One', path: 'workflows/b1', pinned: false, archived: false },
        { id: 'b2', title: 'Two', path: 'workflows/b2', pinned: false, archived: true },
      ],
    });
    expect(parseBoardIndexYaml(text2).index.default_board).toBe('b1');
  });
});

describe('layout schema', () => {
  it('exposes the documented default sizes and empty layout', () => {
    expect(DEFAULT_NODE_WIDTH).toBe(268);
    expect(DEFAULT_NODE_HEIGHT).toBe(132);
    expect(DEFAULT_GROUP_WIDTH).toBe(520);
    expect(DEFAULT_GROUP_HEIGHT).toBe(280);
    expect(DEFAULT_STICKY_WIDTH).toBe(220);
    expect(DEFAULT_STICKY_HEIGHT).toBe(120);
    expect(emptyLayout(3)).toEqual({
      schema_version: 1,
      rev: 3,
      viewport: { x: 0, y: 0, zoom: 0.9 },
      groups: [],
      nodes: {},
      notes: [],
    });
  });

  it('normalizes layout structures with safe defaults and issues', () => {
    const invalid = normalizeLayout(undefined);
    expect(invalid.issues[0]!.code).toBe('LAYOUT_NOT_OBJECT');
    expect(invalid.layout.groups).toEqual([]);
    expect(invalid.layout.nodes).toEqual({});
    expect(invalid.layout.notes).toEqual([]);
    expect(invalid.layout.rev).toBe(0);

    const { layout, issues } = normalizeLayout({
      schema_version: 2,
      rev: -4,
      viewport: { x: '10', y: 20, zoom: 0 },
      groups: [
        { id: 'g1', label: '', x: '5', y: 6, width: 10, height: 10, collapsed: true, color: '#abc', frozen: true, frozen_by: 'human' },
        { id: '' },
        'junk',
      ],
      nodes: {
        a: { x: 1, y: 2, width: 1, height: 1, group_id: 'g1' },
        b: { x: 3, y: 4, group_id: 'ghost' },
        c: { x: 5, y: 6, color: 7 },
        bad: 'nope',
      },
      notes: [
        { id: 'n1', text: 'hi', x: 1, y: 2, width: 1, height: 1, color: 'red', frozen: true },
        { id: '' },
      ],
    });
    expect(issues).toEqual([]);
    expect(layout.schema_version).toBe(2);
    expect(layout.rev).toBe(0);
    expect(layout.viewport).toEqual({ x: 10, y: 20, zoom: 1 });
    expect(layout.groups).toEqual([
      {
        id: 'g1',
        label: 'g1',
        x: 5,
        y: 6,
        width: 80,
        height: 60,
        collapsed: true,
        color: '#abc',
        frozen: true,
        frozen_by: 'human',
      },
    ]);
    expect(layout.nodes.a).toEqual({
      x: 1,
      y: 2,
      width: 60,
      height: 40,
      group_id: 'g1',
      color: null,
      frozen: false,
      frozen_by: null,
    });
    // dangling group reference dropped
    expect(layout.nodes.b!.group_id).toBeNull();
    expect(layout.nodes.b!.width).toBe(DEFAULT_NODE_WIDTH);
    expect(layout.nodes.c!.group_id).toBeNull();
    expect(layout.nodes.c!.color).toBeNull();
    expect(layout.nodes.bad).toBeUndefined();
    expect(layout.notes).toEqual([
      { id: 'n1', text: 'hi', x: 1, y: 2, width: 80, height: 60, color: 'red', frozen: true },
    ]);
  });

  it('parses layout JSON with error reporting', () => {
    const bad = parseLayoutJson('{\n  "nodes": {\n    "a": oops\n  }\n}');
    expect(bad.layout).toEqual(emptyLayout());
    expect(bad.issues[0]!.code).toBe('LAYOUT_PARSE');
    expect(bad.issues[0]!.message).toContain('layout.json 解析失败');

    const array = parseLayoutJson('[1,2,3]');
    expect(array.issues[0]!.code).toBe('LAYOUT_NOT_OBJECT');

    const expected: LayoutData = {
      schema_version: 1,
      rev: 2,
      viewport: { x: 1, y: 2, zoom: 1.2 },
      groups: [
        {
          id: 'g1',
          label: 'G',
          x: 10,
          y: 20,
          width: 300,
          height: 200,
          collapsed: false,
          color: '1',
          frozen: false,
          frozen_by: null,
        },
      ],
      nodes: {
        b: { x: 1, y: 2, width: 200, height: 100, group_id: null, color: null, frozen: false, frozen_by: null },
        a: { x: 3.6, y: 4.4, width: 268, height: 132, group_id: 'g1', color: '#fff', frozen: true, frozen_by: 'human' },
      },
      notes: [{ id: 'n1', text: 't', x: 0, y: 0, width: 220, height: 120, color: null, frozen: false }],
    };
    const rendered = renderLayoutJson(expected);
    const parsed = parseLayoutJson(rendered);
    expect(parsed.issues).toEqual([]);
    expect(parsed.layout.rev).toBe(2);
    expect(parsed.layout.viewport).toEqual({ x: 1, y: 2, zoom: 1.2 });
    // geometry is rounded on render
    expect(parsed.layout.nodes.a).toMatchObject({ x: 4, y: 4, group_id: 'g1', frozen: true, frozen_by: 'human' });
    expect(parsed.layout.nodes.b).toMatchObject({ x: 1, y: 2 });
    expect(parsed.layout.groups[0]).toMatchObject({ id: 'g1', width: 300, height: 200 });
    expect(JSON.parse(rendered).nodes.a.frozen).toBe(true);
    // node keys are sorted in the rendered JSON
    expect(Object.keys(JSON.parse(rendered).nodes)).toEqual(['a', 'b']);
  });

  it('reconciles missing graph nodes on a grid without touching existing ones', () => {
    const graph: BoardGraph = {
      schema_version: 1,
      board_id: 'b',
      paused: false,
      nodes: [{ id: 'a', kind: 'step' }, { id: 'b', kind: 'step' }, { id: 'c', kind: 'gate' }],
      edges: [],
    };
    const base: LayoutData = {
      ...emptyLayout(2),
      nodes: {
        a: {
          x: 500,
          y: 600,
          width: 300,
          height: 150,
          group_id: null,
          color: '#123',
          frozen: true,
          frozen_by: 'human',
        },
      },
    };
    const reconciled = reconcileLayoutWithGraph(base, graph);
    expect(reconciled.rev).toBe(2);
    expect(reconciled.nodes.a).toEqual(base.nodes.a);
    expect(Object.keys(reconciled.nodes)).toEqual(['a', 'b', 'c']);
    expect(reconciled.nodes.b).toMatchObject({ group_id: null, frozen: false, frozen_by: null, color: null });
    expect(reconciled.nodes.b!.x).not.toBe(reconciled.nodes.c!.x);
    // input not mutated
    expect(base.nodes.b).toBeUndefined();
    // idempotent
    expect(reconcileLayoutWithGraph(reconciled, graph)).toEqual(reconciled);

    expect(findNodeLayout(reconciled, 'a')).toEqual(base.nodes.a);
    expect(findNodeLayout(reconciled, 'missing')).toBeNull();
  });

  it('hashes layouts deterministically', () => {
    const a = emptyLayout(1);
    const b = emptyLayout(1);
    expect(layoutHash(a)).toBe(layoutHash(b));
    expect(layoutHash(a)).toMatch(/^[0-9a-f]{64}$/);
    b.nodes.n1 = { x: 50, y: 60, width: 268, height: 132, group_id: null, color: null, frozen: false, frozen_by: null };
    expect(layoutHash(a)).not.toBe(layoutHash(b));
  });
});

describe('grants and scopes', () => {
  it('validates scope syntax', () => {
    expect(isValidScope('*')).toBe(true);
    expect(isValidScope('owner:self')).toBe(true);
    expect(isValidScope('group:g1')).toBe(true);
    expect(isValidScope('group:中文-1')).toBe(true);
    expect(isValidScope('tag:ui')).toBe(true);
    expect(isValidScope('kind:gate')).toBe(true);
    expect(isValidScope('nodes:[a,b]')).toBe(true);
    expect(isValidScope('nodes:[n1.x,n2-y]')).toBe(true);
    expect(isValidScope('')).toBe(false);
    expect(isValidScope('bad')).toBe(false);
    expect(isValidScope('nodes:[]')).toBe(false);
    expect(isValidScope('nodes:[a,]')).toBe(false);
    expect(isValidScope('nodes:[a, b]')).toBe(false);
    expect(isValidScope('owner:other')).toBe(false);
    expect(isValidScope('kind:bad-kind')).toBe(false);
  });

  it('normalizes grants tolerantly', () => {
    expect(normalizeGrant({ capabilities: ['content.write', 'content.write', 'bogus'], scope: 'group:g1' })).toEqual({
      capabilities: ['content.write'],
      scope: 'group:g1',
    });
    expect(normalizeGrant({ caps: ['read'], scope: ' * ' })).toEqual({ capabilities: ['read'], scope: '*' });
    expect(normalizeGrant({ capabilities: ['read'] })).toEqual({ capabilities: ['read'], scope: '*' });
    expect(normalizeGrant({ capabilities: ['read'], scope: '  ' })).toEqual({ capabilities: ['read'], scope: '*' });
    expect(normalizeGrant({ capabilities: ['read'], scope: 'weird' })).toBeNull();
    expect(normalizeGrant({ capabilities: [] })).toBeNull();
    expect(normalizeGrant({ capabilities: ['bogus'] })).toBeNull();
    expect(normalizeGrant('nope')).toBeNull();
  });
});

describe('roles config', () => {
  it('normalizes roles and reports invalid entries', () => {
    const { config, issues } = normalizeRoles({
      schema_version: 1,
      roles: {
        worker: {
          title: 'Worker',
          description: 'does things',
          grants: [
            { capabilities: ['content.write'], scope: 'owner:self' },
            { capabilities: ['bad'], scope: '*' },
          ],
        },
        'bad name': { grants: [] },
        'empty-role': { grants: 'not-array' },
        'not-object': 'junk',
      },
    });
    expect(Object.keys(config.roles)).toEqual(['worker', 'empty-role']);
    expect(config.roles.worker).toEqual({
      title: 'Worker',
      description: 'does things',
      grants: [{ capabilities: ['content.write'], scope: 'owner:self' }],
    });
    expect(config.roles['empty-role']).toEqual({ title: undefined, description: undefined, grants: [] });
    expect(issues.map((issue) => issue.code)).toEqual(['ROLE_GRANT_INVALID', 'ROLE_NAME_INVALID']);
    // grant count mismatch triggers ROLE_GRANT_INVALID
    expect(issues[0]!.message).toContain('worker');
  });

  it('parses and renders roles YAML round-trips', () => {
    const bad = parseRolesYaml('roles: [oops\n');
    expect(bad.config.roles).toEqual({});
    expect(bad.issues.length).toBeGreaterThan(0);

    const config: RolesConfig = {
      schema_version: 1,
      roles: {
        worker: {
          title: 'Worker',
          description: 'desc',
          grants: [
            { capabilities: ['content.write', 'layout.write'], scope: 'owner:self' },
            { capabilities: ['review.write'], scope: 'nodes:[a,b]' },
          ],
        },
        observer: { grants: [{ capabilities: ['read', 'propose'], scope: '*' }] },
      },
    };
    const text = renderRolesYaml(config);
    const parsed = parseRolesYaml(text);
    expect(parsed.issues).toEqual([]);
    expect(parsed.config).toEqual(config);
  });

  it('ships sensible default role templates', () => {
    const config = defaultRolesConfig();
    expect(Object.keys(config.roles).sort()).toEqual([
      'layout_artist',
      'observer',
      'pipeline_controller',
      'qc_reviewer',
      'worker',
    ]);
    expect(config.roles.pipeline_controller!.grants[0]!.capabilities).toContain('topology.write');
    expect(config.roles.pipeline_controller!.grants[0]!.capabilities).toContain('runtime.write');
    expect(config.roles.pipeline_controller!.grants[0]!.capabilities).not.toContain('admin');
    expect(config.roles.layout_artist!.grants[0]!.capabilities).not.toContain('content.write');
    expect(config.roles.qc_reviewer!.grants[0]!.capabilities).toContain('review.write');
    expect(config.roles.worker!.grants.every((grant) => grant.scope === 'owner:self')).toBe(true);
    expect(config.roles.worker!.grants.map((grant) => grant.capabilities)).toEqual([
      ['read', 'propose', 'content.write', 'runtime.report', 'layout.write'],
      ['read', 'propose', 'review.write'],
    ]);
    // Default templates parse back through YAML unchanged.
    expect(parseRolesYaml(renderRolesYaml(config)).config).toEqual(config);
  });
});

describe('acl config', () => {
  it('normalizes acl config with defaults and issues', () => {
    const empty = normalizeAcl(undefined);
    expect(empty.issues).toEqual([]);
    expect(empty.config).toEqual(defaultAclConfig());

    const { config, issues } = normalizeAcl({
      mode: 'weird',
      sessions: {
        s1: {
          roles: ['worker', 7],
          grants: [{ capabilities: ['content.write'], scope: 'owner:self' }, { capabilities: [], scope: '*' }],
        },
        s2: 'not-a-binding',
      },
      auto_grants: [
        {
          session_id: 's1',
          capabilities: ['layout.write'],
          scope: 'group:g1',
          granted_at: '2026-01-01T00:00:00.000Z',
          granted_by: 'human',
          reason: 'because',
        },
        { session_id: '', capabilities: ['read'], scope: '*' },
        { session_id: 's2', capabilities: ['bad'], scope: '*' },
        'junk',
      ],
    });
    expect(issues.map((issue) => issue.code)).toEqual(['ACL_MODE_INVALID']);
    expect(config.mode).toBe('role_based');
    expect(config.sessions).toEqual({
      s1: { roles: ['worker'], grants: [{ capabilities: ['content.write'], scope: 'owner:self' }] },
    });
    expect(config.auto_grants).toEqual([
      {
        session_id: 's1',
        capabilities: ['layout.write'],
        scope: 'group:g1',
        granted_at: '2026-01-01T00:00:00.000Z',
        granted_by: 'human',
        reason: 'because',
      },
    ]);

    for (const mode of ['open', 'strict', 'role_based'] as const) {
      expect(normalizeAcl({ mode }).config.mode).toBe(mode);
    }
  });

  it('parses and renders acl YAML round-trips', () => {
    const bad = parseAclYaml('mode: [oops\n');
    expect(bad.config).toEqual(defaultAclConfig());
    expect(bad.issues.length).toBeGreaterThan(0);

    const acl: AclConfig = {
      schema_version: 1,
      mode: 'strict',
      sessions: {
        s1: {
          roles: ['worker'],
          grants: [{ capabilities: ['content.write'], scope: 'nodes:[a,b]' }],
        },
        s2: { roles: [] },
      },
      auto_grants: [
        { session_id: 's2', capabilities: ['layout.write'], scope: '*', granted_by: 'human', granted_at: '2026-01-01T00:00:00.000Z' },
        { session_id: 's3', capabilities: ['review.write'], scope: 'owner:self', reason: 'qc' },
      ],
    };
    const text = renderAclYaml(acl);
    const parsed = parseAclYaml(text);
    expect(parsed.issues).toEqual([]);
    // Parsing normalizes absent optional fields (grants: [], undefined meta keys omitted).
    expect(parsed.config).toEqual({
      schema_version: 1,
      mode: 'strict',
      sessions: {
        s1: { roles: ['worker'], grants: [{ capabilities: ['content.write'], scope: 'nodes:[a,b]' }] },
        s2: { roles: [], grants: [] },
      },
      auto_grants: [
        { session_id: 's2', capabilities: ['layout.write'], scope: '*', granted_by: 'human', granted_at: '2026-01-01T00:00:00.000Z' },
        { session_id: 's3', capabilities: ['review.write'], scope: 'owner:self', reason: 'qc' },
      ],
    });
    // session without grants omits the grants key
    const yamlText = renderAclYaml({ ...acl, auto_grants: [] });
    expect(yamlText).toContain('s2:');
    expect(yamlText).not.toContain('auto_grants');
  });

  it('provides default acl helpers and status guard', () => {
    expect(defaultAclConfig()).toEqual({ schema_version: 1, mode: 'role_based', sessions: {}, auto_grants: [] });
    expect(defaultBoardAcl()).toEqual(defaultAclConfig());
    expect(defaultBoardAcl()).not.toBe(defaultBoardAcl());
    expect(isStatus('done')).toBe(true);
    expect(isStatus('pending')).toBe(true);
    expect(isStatus('bogus')).toBe(false);
    expect(isStatus(undefined)).toBe(false);
  });
});
