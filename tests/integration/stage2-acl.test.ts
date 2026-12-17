import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fsp from 'node:fs/promises';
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

async function postAcl(body: Record<string, unknown>, sessionId = SESS_MAIN): Promise<{ status: number; json: any; text: string }> {
  const response = await host.request('POST', '/acl', {
    body: { workspace: ws.canonicalRoot, sessionId, ...body },
  });
  return { status: response.status, json: response.json, text: response.text };
}

async function getAcl(
  query: string,
  sessionId = SESS_MAIN,
): Promise<{ status: number; json: any; text: string }> {
  const response = await host.request('GET', `/acl?${query}`, {
    workspace: ws.canonicalRoot,
    sessionId,
  });
  return { status: response.status, json: response.json, text: response.text };
}

function aclPath(boardId = 'main'): string {
  return path.join(ws.root, 'workflows', boardId, 'acl.yaml');
}

async function readAclFile(boardId = 'main'): Promise<string> {
  return fsp.readFile(aclPath(boardId), 'utf8');
}

async function boardSnapshot(boardId = 'main'): Promise<any> {
  const response = await host.request('GET', `/board?board=${boardId}`, {
    workspace: ws.canonicalRoot,
    sessionId: SESS_MAIN,
  });
  expect(response.status, response.text).toBe(200);
  return response.json.snapshot;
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

describe('host HTTP: ACL API (Stage 2)', () => {
  it('GET /acl returns acl, roles, sessions, my_roles, my_capabilities and 404 for unknown boards', async () => {
    await createBoardViaHttp(host, { id: 'main', title: '权限' }, SESS_MAIN);

    const plain = await getAcl('board=main', SESS_OTHER);
    expect(plain.status, plain.text).toBe(200);
    expect(plain.json.ok).toBe(true);
    expect(plain.json.board_id).toBe('main');
    expect(plain.json.acl).toMatchObject({
      schema_version: 1,
      mode: 'role_based',
      sessions: {},
    });
    expect(Array.isArray(plain.json.acl.auto_grants)).toBe(true);
    expect(plain.json.roles?.roles?.worker).toBeTruthy();
    expect(plain.json.roles.roles.pipeline_controller).toBeTruthy();
    expect(Array.isArray(plain.json.sessions)).toBe(true);
    expect(plain.json.sessions.map((item: any) => item.sessionId)).toEqual(
      expect.arrayContaining([SESS_MAIN, SESS_OTHER]),
    );
    expect(plain.json.sessions.find((item: any) => item.sessionId === SESS_OTHER)).toMatchObject({
      title: '协作会话',
    });
    expect(plain.json.my_roles).toEqual([]);
    expect(plain.json.my_capabilities).toEqual(expect.arrayContaining(['read', 'propose']));
    expect(plain.json.my_capabilities).not.toContain('topology.write');
    expect(plain.json.auto_grants).toEqual([]);

    // Without a sessionId, my_roles / my_capabilities stay empty.
    const anonymous = await host.request('GET', '/acl?board=main', { workspace: ws.canonicalRoot });
    expect(anonymous.status, anonymous.text).toBe(200);
    expect(anonymous.json.my_roles).toEqual([]);
    expect(anonymous.json.my_capabilities).toEqual([]);

    // Grant a role through the action API and inspect the session view.
    const granted = await postAcl({
      board_id: 'main',
      action: 'grant_session',
      session_id: SESS_OTHER,
      roles: ['pipeline_controller'],
    });
    expect(granted.status, granted.text).toBe(200);
    expect(granted.json.acl.sessions[SESS_OTHER].roles).toEqual(['pipeline_controller']);

    const asOther = await getAcl('board=main', SESS_OTHER);
    expect(asOther.status, asOther.text).toBe(200);
    expect(asOther.json.my_roles).toEqual(['pipeline_controller']);
    expect(asOther.json.my_capabilities).toEqual(
      expect.arrayContaining(['read', 'propose', 'topology.write', 'layout.write', 'content.write']),
    );
    expect(asOther.json.acl.sessions[SESS_OTHER].roles).toEqual(['pipeline_controller']);

    // board_id alias and default board resolution work.
    const viaAlias = await getAcl('board_id=main', SESS_OTHER);
    expect(viaAlias.status, viaAlias.text).toBe(200);
    expect(viaAlias.json.board_id).toBe('main');
    const defaultBoard = await getAcl('', SESS_OTHER);
    expect(defaultBoard.status, defaultBoard.text).toBe(200);
    expect(defaultBoard.json.board_id).toBe('main');

    // Unknown board → 404 BOARD_NOT_FOUND.
    const missingBoard = await getAcl('board=ghost', SESS_MAIN);
    expect(missingBoard.status).toBe(404);
    expect(missingBoard.json).toMatchObject({ ok: false, error: { code: 'BOARD_NOT_FOUND' } });
    expect(missingBoard.json.error.message).toContain('ghost');

    // Unknown session → 404; missing workspace/session params → 400.
    const ghostSession = await host.request('GET', '/acl?sessionId=sess_ghost');
    expect(ghostSession.status).toBe(404);
    expect(ghostSession.json.error.code).toBe('SESSION_NOT_FOUND');
    const noParams = await host.request('GET', '/acl');
    expect(noParams.status).toBe(400);
    expect(noParams.json.error.code).toBe('MISSING_WORKSPACE');
  });

  it('set_mode open/role_based/strict persists to acl.yaml and affects snapshots', async () => {
    await createBoardViaHttp(host, { id: 'main', title: '模式' }, SESS_MAIN);

    // Start with a session binding + auto grant so we can verify set_mode preserves them.
    const legacy = await postAcl({
      board_id: 'main',
      acl: {
        schema_version: 1,
        mode: 'role_based',
        sessions: { [SESS_OTHER]: { roles: ['worker'] } },
        auto_grants: [
          { session_id: SESS_OTHER, capabilities: ['review.write'], scope: '*' },
        ],
      },
    });
    expect(legacy.status, legacy.text).toBe(200);
    expect(legacy.json.ok).toBe(true);

    for (const mode of ['open', 'strict', 'role_based'] as const) {
      const response = await postAcl({ board_id: 'main', action: 'set_mode', mode });
      expect(response.status, response.text).toBe(200);
      expect(response.json.ok).toBe(true);
      expect(response.json.result.ok).toBe(true);
      expect(response.json.acl.mode).toBe(mode);

      // Persisted to acl.yaml.
      const aclText = await readAclFile();
      expect(aclText).toContain(mode);
      expect(aclText).toContain(SESS_OTHER);
      expect(aclText).toContain('review.write');

      // Affects the board snapshot and the GET /acl view.
      const snapshot = await boardSnapshot();
      expect(snapshot.acl_mode).toBe(mode);
      const view = await getAcl('board=main', SESS_OTHER);
      expect(view.status, view.text).toBe(200);
      expect(view.json.acl.mode).toBe(mode);
      // sessions / auto_grants preserved across set_mode.
      expect(view.json.acl.sessions[SESS_OTHER].roles).toEqual(['worker']);
      expect(view.json.auto_grants).toHaveLength(1);
      expect(view.json.auto_grants[0]).toMatchObject({ session_id: SESS_OTHER, capabilities: ['review.write'] });
    }

    // Invalid mode → 400 INVALID_MODE with available modes.
    const badMode = await postAcl({ board_id: 'main', action: 'set_mode', mode: 'banana' });
    expect(badMode.status).toBe(400);
    expect(badMode.json).toMatchObject({ ok: false, error: { code: 'INVALID_MODE' } });
    expect(badMode.json.error.details.available_modes).toEqual(['role_based', 'open', 'strict']);

    const missingMode = await postAcl({ board_id: 'main', action: 'set_mode' });
    expect(missingMode.status).toBe(400);
    expect(missingMode.json.error.code).toBe('INVALID_MODE');

    // Unknown action → 400 INVALID_ACTION.
    const badAction = await postAcl({ board_id: 'main', action: 'explode' });
    expect(badAction.status).toBe(400);
    expect(badAction.json).toMatchObject({ ok: false, error: { code: 'INVALID_ACTION' } });
  });

  it('grant_session / revoke_session / clear_auto_grants manage bindings and effective permissions', async () => {
    await createBoardViaHttp(host, { id: 'main', title: '授权' }, SESS_MAIN);
    await humanPatch(host, 'main', [
      { op: 'add_node', node: { id: 'n1', title: '节点', kind: 'step', body: '正文' } },
    ]);
    expect(await readAclFile()).toContain('role_based');

    // role_based without a role grant: session patch is forbidden.
    const denied = await callTool('canvas_patch', {
      board_id: 'main',
      ops: [{ op: 'update_node', node_id: 'n1', patch: { summary: '无权修改' } }],
    });
    expect(denied.ok).toBe(false);
    expect(denied.error.code).toBe('FORBIDDEN');

    // Invalid role → 400 INVALID_ROLE with available roles.
    const badRole = await postAcl({
      board_id: 'main',
      action: 'grant_session',
      session_id: SESS_OTHER,
      roles: ['ghost_role'],
    });
    expect(badRole.status).toBe(400);
    expect(badRole.json).toMatchObject({ ok: false, error: { code: 'INVALID_ROLE' } });
    expect(badRole.json.error.message).toContain('ghost_role');
    expect(badRole.json.error.details.available_roles).toEqual(
      expect.arrayContaining(['worker', 'pipeline_controller', 'layout_artist', 'qc_reviewer', 'observer']),
    );

    // Invalid roles payloads.
    const badRoles = await postAcl({
      board_id: 'main',
      action: 'grant_session',
      session_id: SESS_OTHER,
      roles: 'worker',
    });
    expect(badRoles.status).toBe(400);
    expect(badRoles.json.error.code).toBe('INVALID_ROLES');
    const emptyRole = await postAcl({
      board_id: 'main',
      action: 'grant_session',
      session_id: SESS_OTHER,
      roles: [''],
    });
    expect(emptyRole.status).toBe(400);
    expect(emptyRole.json.error.code).toBe('INVALID_ROLES');

    // Missing target session.
    const missingSession = await postAcl({ board_id: 'main', action: 'grant_session' });
    expect(missingSession.status).toBe(400);
    expect(missingSession.json.error.code).toBe('MISSING_SESSION_ID');

    // Grant pipeline_controller: binding persisted and patch becomes allowed.
    const granted = await postAcl({
      board_id: 'main',
      action: 'grant_session',
      session_id: SESS_OTHER,
      roles: ['pipeline_controller'],
    });
    expect(granted.status, granted.text).toBe(200);
    expect(granted.json.ok).toBe(true);
    expect(granted.json.result.ok).toBe(true);
    expect(granted.json.acl.sessions[SESS_OTHER].roles).toEqual(['pipeline_controller']);
    expect(await readAclFile()).toContain('pipeline_controller');

    const allowed = await callTool('canvas_patch', {
      board_id: 'main',
      ops: [{ op: 'update_node', node_id: 'n1', patch: { summary: '授权后修改' } }],
    });
    expect(allowed.ok, JSON.stringify(allowed)).toBe(true);
    expect(allowed.applied).toBe(true);

    // Granting again merges roles (union) and preserves existing grants.
    const merged = await postAcl({
      board_id: 'main',
      action: 'grant_session',
      session_id: SESS_OTHER,
      roles: ['observer'],
    });
    expect(merged.status, merged.text).toBe(200);
    expect(merged.json.acl.sessions[SESS_OTHER].roles).toEqual(['pipeline_controller', 'observer']);

    // Default role is worker (when roles omitted) for a fresh session.
    const defaultRole = await postAcl({
      board_id: 'main',
      action: 'grant_session',
      session_id: 'sess_worker',
    });
    expect(defaultRole.status, defaultRole.text).toBe(200);
    expect(defaultRole.json.acl.sessions.sess_worker.roles).toEqual(['worker']);

    // Seed auto grants + an explicit session binding via loose ACL object:
    // also exercises preservation of direct session grants on merge.
    const seeded = await postAcl({
      board_id: 'main',
      acl: {
        schema_version: 1,
        mode: 'role_based',
        sessions: {
          sess_worker: { roles: ['worker'] },
          [SESS_OTHER]: {
            roles: ['observer'],
            grants: [{ capabilities: ['review.write'], scope: '*' }],
          },
        },
        auto_grants: [
          { session_id: SESS_OTHER, capabilities: ['runtime.write'], scope: '*' },
          { session_id: 'sess_third', capabilities: ['review.write'], scope: '*' },
        ],
      },
    });
    expect(seeded.status, seeded.text).toBe(200);

    const mergeGrants = await postAcl({
      board_id: 'main',
      action: 'grant_session',
      session_id: SESS_OTHER,
      roles: ['qc_reviewer'],
    });
    expect(mergeGrants.status, mergeGrants.text).toBe(200);
    expect(mergeGrants.json.acl.sessions[SESS_OTHER].roles).toEqual(['observer', 'qc_reviewer']);
    expect(mergeGrants.json.acl.sessions[SESS_OTHER].grants).toEqual([
      { capabilities: ['review.write'], scope: '*' },
    ]);

    // GET /acl session view reflects the union of roles.
    const viewBefore = await getAcl('board=main', SESS_OTHER);
    expect(viewBefore.json.my_roles).toEqual(['observer', 'qc_reviewer']);

    // revoke_session removes the binding and matching auto_grants (idempotent).
    const revoked = await postAcl({
      board_id: 'main',
      action: 'revoke_session',
      session_id: SESS_OTHER,
    });
    expect(revoked.status, revoked.text).toBe(200);
    expect(revoked.json.ok).toBe(true);
    const afterRevoke = await getAcl('board=main', SESS_OTHER);
    expect(afterRevoke.status, afterRevoke.text).toBe(200);
    expect(afterRevoke.json.acl.sessions[SESS_OTHER]).toBeUndefined();
    expect(afterRevoke.json.acl.sessions.sess_worker.roles).toEqual(['worker']);
    expect(afterRevoke.json.auto_grants).toEqual([
      { session_id: 'sess_third', capabilities: ['review.write'], scope: '*' },
    ]);
    expect(afterRevoke.json.my_roles).toEqual([]);
    expect(afterRevoke.json.my_capabilities).not.toContain('topology.write');
    expect(afterRevoke.json.my_capabilities).not.toContain('review.write');

    const revokedAgain = await postAcl({
      board_id: 'main',
      action: 'revoke_session',
      session_id: SESS_OTHER,
    });
    expect(revokedAgain.status, revokedAgain.text).toBe(200);
    expect(revokedAgain.json.ok).toBe(true);

    const missingRevoke = await postAcl({ board_id: 'main', action: 'revoke_session' });
    expect(missingRevoke.status).toBe(400);
    expect(missingRevoke.json.error.code).toBe('MISSING_SESSION_ID');

    // clear_auto_grants empties auto_grants only.
    const cleared = await postAcl({ board_id: 'main', action: 'clear_auto_grants' });
    expect(cleared.status, cleared.text).toBe(200);
    expect(cleared.json.ok).toBe(true);
    expect(cleared.json.acl.auto_grants).toEqual([]);
    expect(cleared.json.acl.sessions.sess_worker.roles).toEqual(['worker']);
    const afterClear = await getAcl('board=main', SESS_OTHER);
    expect(afterClear.json.auto_grants).toEqual([]);
    expect(afterClear.json.acl.sessions.sess_worker.roles).toEqual(['worker']);
  });

  it('keeps the legacy POST /acl full-object path working', async () => {
    await createBoardViaHttp(host, { id: 'main', title: '兼容' }, SESS_MAIN);

    const body = {
      schema_version: 1,
      mode: 'strict',
      sessions: { [SESS_OTHER]: { roles: ['observer'] } },
      auto_grants: [{ session_id: SESS_OTHER, capabilities: ['content.write'], scope: '*' }],
    };
    const response = await postAcl({ board_id: 'main', acl: body });
    expect(response.status, response.text).toBe(200);
    expect(response.json.ok).toBe(true);
    expect(response.json.result.ok).toBe(true);
    // Legacy response shape is unchanged (no `acl` key added).
    expect(response.json).not.toHaveProperty('acl');

    expect(await readAclFile()).toContain('strict');
    const snapshot = await boardSnapshot();
    expect(snapshot.acl_mode).toBe('strict');
    const view = await getAcl('board=main', SESS_OTHER);
    expect(view.status, view.text).toBe(200);
    expect(view.json.acl).toMatchObject({
      schema_version: 1,
      mode: 'strict',
      sessions: { [SESS_OTHER]: { roles: ['observer'] } },
    });
    expect(view.json.auto_grants).toEqual([
      { session_id: SESS_OTHER, capabilities: ['content.write'], scope: '*' },
    ]);
    expect(view.json.my_roles).toEqual(['observer']);
    expect(view.json.my_capabilities).toEqual(expect.arrayContaining(['read', 'propose']));
    // content.write comes from the auto grant; the observer role itself adds no writes.
    expect(view.json.my_capabilities).toEqual(expect.arrayContaining(['content.write']));
    expect(view.json.my_capabilities).not.toContain('topology.write');

    const invalid = await postAcl({ board_id: 'main', acl: 'nope' });
    expect(invalid.status).toBe(400);
    expect(invalid.json.error.code).toBe('INVALID_ACL');
    const missing = await postAcl({ board_id: 'main' });
    // No action and no acl → legacy validation error (not 500).
    expect(missing.status).toBe(400);
    expect(missing.json.error.code).toBe('INVALID_ACL');
  });
});

describe('Stage 2: agent-visible schema (22 ops)', () => {
  const NEW_OPS = [
    'remove_node',
    'update_group',
    'remove_group',
    'add_sticky',
    'update_sticky',
    'remove_sticky',
    'detach_artifact',
    'pin_artifact',
    'set_board_title',
    'set_paused',
  ];
  const ALL_OPS = [
    'add_node',
    'update_node',
    'remove_node',
    'update_node_body',
    'replace_node_lines',
    'add_edge',
    'update_edge',
    'remove_edge',
    'set_board_title',
    'set_paused',
    'add_group',
    'update_group',
    'remove_group',
    'set_node_layout',
    'add_sticky',
    'update_sticky',
    'remove_sticky',
    'attach_artifact',
    'detach_artifact',
    'pin_artifact',
    'append_directive',
    'gate_decision',
  ];

  it('exposes 22 oneOf branches including the 10 new ops and hand-off fields', () => {
    for (const toolName of ['canvas_patch', 'canvas_propose']) {
      const definition = host.tools.get(toolName);
      const opsSchema = definition.parameters.properties.ops.items;
      expect(Array.isArray(opsSchema.oneOf)).toBe(true);
      expect(opsSchema.oneOf).toHaveLength(22);
      const consts = opsSchema.oneOf.map((branch: any) => branch.properties?.op?.const);
      expect(consts.sort()).toEqual([...ALL_OPS].sort());
      for (const op of NEW_OPS) expect(consts).toContain(op);
      expect(consts).not.toContain('set_frozen');
      for (const branch of opsSchema.oneOf) {
        expect(branch.properties.op.const).toBeTruthy();
        expect(branch.required).toContain('op');
      }
    }

    const patchSchema = host.tools.get('canvas_patch').parameters.properties.ops.items;
    const addNode = patchSchema.oneOf.find((branch: any) => branch.properties.op.const === 'add_node');
    for (const field of ['blocker_reason', 'next_action']) {
      expect(addNode.properties.node.properties[field]).toMatchObject({ type: ['string', 'null'] });
    }
    expect(addNode.properties.node.properties.blocker_reason).toBeTruthy();
    const updateNode = patchSchema.oneOf.find((branch: any) => branch.properties.op.const === 'update_node');
    for (const field of ['blocker_reason', 'next_action']) {
      expect(updateNode.properties.patch.properties[field]).toMatchObject({ type: ['string', 'null'] });
    }

    // Tool descriptions list all 22 ops explicitly and never expose set_frozen.
    const patchDesc = host.tools.get('canvas_patch').description;
    expect(patchDesc).toContain('22');
    for (const op of ALL_OPS) expect(patchDesc).toContain(op);
    expect(patchDesc).not.toContain('set_frozen');
    expect(host.tools.get('canvas_propose').description).toContain('22');
    expect(host.tools.get('canvas_read').description).toContain('blocker_reason');
    expect(host.tools.get('canvas_read').description).toContain('next_action');
    expect(host.tools.get('canvas_read').description).toContain('add_node/update_node');
    const patchParamsDesc = host.tools.get('canvas_patch').parameters.properties.ops.description;
    for (const op of ALL_OPS) expect(patchParamsDesc).toContain(op);
    const allText = JSON.stringify(
      [...host.tools.entries()].map(([name, definition]) => ({
        name,
        description: definition.description,
        parameters: definition.parameters,
      })),
    );
    expect(allText).not.toContain('set_frozen');
  });

  it('returns INVALID_OP with expected_fields + field_hints for malformed new ops', async () => {
    await createBoardViaHttp(host, { id: 'b1', title: 'Schema' }, SESS_MAIN);
    await postAcl({ board_id: 'b1', action: 'set_mode', mode: 'open' });

    const cases: { op: Record<string, unknown>; fields: string[] }[] = [
      { op: { op: 'remove_node' }, fields: ['node_id'] },
      { op: { op: 'remove_node', node_id: 42 }, fields: ['node_id'] },
      { op: { op: 'update_group', group_id: 'g1' }, fields: ['group_id', 'patch'] },
      { op: { op: 'update_group', patch: {} }, fields: ['group_id', 'patch'] },
      { op: { op: 'remove_group' }, fields: ['group_id'] },
      { op: { op: 'add_sticky' }, fields: ['note'] },
      { op: { op: 'add_sticky', note: 'text' }, fields: ['note'] },
      { op: { op: 'update_sticky', note_id: 's1' }, fields: ['note_id', 'patch'] },
      { op: { op: 'update_sticky', patch: {} }, fields: ['note_id', 'patch'] },
      { op: { op: 'remove_sticky' }, fields: ['note_id'] },
      { op: { op: 'detach_artifact', node_id: 'n1' }, fields: ['node_id', 'output_id'] },
      { op: { op: 'detach_artifact', output_id: 'o1' }, fields: ['node_id', 'output_id'] },
      { op: { op: 'pin_artifact', node_id: 'n1' }, fields: ['node_id', 'output_id'] },
      { op: { op: 'set_board_title' }, fields: ['title'] },
      { op: { op: 'set_board_title', title: '   ' }, fields: ['title'] },
      { op: { op: 'set_paused' }, fields: ['paused'] },
      { op: { op: 'set_paused', paused: 'yes' }, fields: ['paused'] },
    ];

    for (const item of cases) {
      const patch = await callTool('canvas_patch', { board_id: 'b1', ops: [item.op] });
      expect(patch.ok, JSON.stringify(item.op)).toBe(false);
      expect(patch.error.code, JSON.stringify(item.op)).toBe('INVALID_OP');
      expect(patch.error.details.op_index).toBe(0);
      expect(patch.error.details.op).toBe(item.op.op);
      expect(patch.error.details.expected_fields, JSON.stringify(item.op)).toEqual(
        expect.arrayContaining(item.fields),
      );
      expect(typeof patch.error.details.field_hints).toBe('object');
      for (const field of item.fields) {
        expect(typeof patch.error.details.field_hints[field], `${item.op.op}.${field}`).toBe('string');
      }
      expect(typeof patch.error.details.hint).toBe('string');
      expect(patch.error.details.hint.length).toBeGreaterThan(0);
    }

    // canvas_propose enriches errors the same way.
    const propose = await callTool('canvas_propose', {
      board_id: 'b1',
      reason: '结构错误',
      ops: [{ op: 'update_sticky', note_id: 's1' }],
    });
    expect(propose.ok).toBe(false);
    expect(propose.error.code).toBe('INVALID_OP');
    expect(propose.error.details.op).toBe('update_sticky');
    expect(propose.error.details.expected_fields).toEqual(expect.arrayContaining(['note_id', 'patch']));
    expect(typeof propose.error.details.field_hints.patch).toBe('string');

    // New ops actually apply through canvas_patch once well-formed.
    const applied = await callTool('canvas_patch', {
      board_id: 'b1',
      ops: [
        { op: 'add_node', node: { id: 'n1', title: 'N1', status: 'blocked', blocker_reason: '等待接口', next_action: '联系后端' } },
        { op: 'add_group', group: { id: 'g1', label: '组', x: 10, y: 10, width: 300, height: 200 } },
        { op: 'update_group', group_id: 'g1', patch: { label: '新组名' } },
        { op: 'add_sticky', note: { id: 's1', text: '便签', x: 400, y: 40, width: 200, height: 100 } },
        { op: 'update_sticky', note_id: 's1', patch: { text: '更新便签' } },
        { op: 'add_sticky', note: { id: 's2', text: '待删' } },
        { op: 'remove_sticky', note_id: 's2' },
        { op: 'set_board_title', title: '改名后' },
        { op: 'set_paused', paused: true },
        { op: 'remove_group', group_id: 'g1' },
      ],
    });
    expect(applied.ok, JSON.stringify(applied)).toBe(true);
    expect(applied.applied).toBe(true);
    const snapshot = await boardSnapshot('b1');
    expect(snapshot.board.title).toBe('改名后');
    expect(snapshot.paused).toBe(true);
    expect(snapshot.layout.groups).toEqual([]);
    expect(snapshot.layout.notes.map((note: any) => note.id)).toEqual(['s1']);
    expect(snapshot.layout.notes[0].text).toBe('更新便签');

    const removed = await callTool('canvas_patch', {
      board_id: 'b1',
      ops: [{ op: 'remove_node', node_id: 'n1', delete_file: true }],
    });
    expect(removed.ok, JSON.stringify(removed)).toBe(true);
    const afterRemove = await boardSnapshot('b1');
    expect(afterRemove.nodes.find((node: any) => node.id === 'n1')).toBeUndefined();
  });
});

describe('Stage 2: briefing hand-off fields', () => {
  it('exposes blocker_reason/next_action and prefers structured reasons', async () => {
    await createBoardViaHttp(host, { id: 'b2', title: '简报' }, SESS_MAIN);
    await postAcl({ board_id: 'b2', action: 'set_mode', mode: 'open' });

    const created = await callTool('canvas_patch', {
      board_id: 'b2',
      ops: [
        {
          op: 'add_node',
          node: {
            id: 'blocked1',
            title: '阻塞节点',
            status: 'blocked',
            summary: '旧摘要',
            blocker_reason: '等待上游接口',
            next_action: '联系后端确认',
          },
        },
        {
          op: 'add_node',
          node: { id: 'failed1', title: '失败节点', status: 'failed', next_action: '重试构建' },
        },
        {
          op: 'add_node',
          node: {
            id: 'gate1',
            title: '验收门',
            kind: 'gate',
            gate_mode: 'human',
            status: 'waiting_review',
            blocker_reason: '审批人缺席',
            next_action: '等待人工确认范围',
          },
        },
        {
          op: 'add_node',
          node: {
            id: 'gate2',
            title: '审批门2',
            kind: 'gate',
            gate_mode: 'human',
            status: 'waiting_review',
            blocker_reason: '审批人缺席',
          },
        },
        { op: 'add_node', node: { id: 'ready1', title: '就绪节点', status: 'ready' } },
      ],
    });
    expect(created.ok, JSON.stringify(created)).toBe(true);

    const briefing = await callTool('canvas_read', { board_id: 'b2', view: 'briefing' });
    expect(briefing.ok, JSON.stringify(briefing)).toBe(true);

    const blocked = briefing.blocked.find((node: any) => node.id === 'blocked1');
    expect(blocked).toMatchObject({
      id: 'blocked1',
      blocker_reason: '等待上游接口',
      next_action: '联系后端确认',
      owner_session: null,
    });
    expect(blocked.reason).toContain('等待上游接口');
    expect(blocked.reason).not.toContain('旧摘要');
    expect(typeof blocked.source).toBe('string');

    const failed = briefing.failed.find((node: any) => node.id === 'failed1');
    expect(failed).toMatchObject({
      id: 'failed1',
      blocker_reason: null,
      next_action: '重试构建',
    });
    expect(failed.reason).toContain('重试构建');

    const gate1 = briefing.waiting_review.find((node: any) => node.id === 'gate1');
    expect(gate1).toMatchObject({
      id: 'gate1',
      owner_session: null,
      blocker_reason: '审批人缺席',
      next_action: '等待人工确认范围',
      gate_mode: 'human',
    });
    expect(typeof gate1.source).toBe('string');

    const gate2 = briefing.waiting_review.find((node: any) => node.id === 'gate2');
    expect(gate2).toMatchObject({ blocker_reason: '审批人缺席', next_action: null });

    const ready = briefing.ready.find((node: any) => node.id === 'ready1');
    expect(ready).toHaveProperty('blocker_reason', null);
    expect(ready).toHaveProperty('next_action', null);
    expect(typeof ready.source).toBe('string');

    // Updating hand-off fields via canvas_patch is reflected in the next briefing.
    const updated = await callTool('canvas_patch', {
      board_id: 'b2',
      ops: [
        {
          op: 'update_node',
          node_id: 'blocked1',
          patch: { blocker_reason: '新阻塞原因', next_action: null },
        },
        {
          op: 'update_node',
          node_id: 'gate2',
          patch: { next_action: '改为下一步' },
        },
      ],
    });
    expect(updated.ok, JSON.stringify(updated)).toBe(true);

    const briefing2 = await callTool('canvas_read', { board_id: 'b2', view: 'briefing' });
    const blocked2 = briefing2.blocked.find((node: any) => node.id === 'blocked1');
    expect(blocked2).toMatchObject({
      blocker_reason: '新阻塞原因',
      next_action: null,
    });
    expect(blocked2.reason).toContain('新阻塞原因');

    const gate2b = briefing2.waiting_review.find((node: any) => node.id === 'gate2');
    expect(gate2b).toMatchObject({
      blocker_reason: '审批人缺席',
      next_action: '改为下一步',
    });
  });
});
