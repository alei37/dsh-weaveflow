import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  WorkspaceStore,
  claimUnassignedAllowed,
  defaultAclConfig,
  defaultBoardAcl,
  isValidClaimOp,
  normalizeAcl,
  parseAclYaml,
  renderAclYaml,
  type AclConfig,
  type AclMode,
  type CanvasOp,
  type PermissionNodeContext,
  type PermissionQuery,
  type WorkspaceStoreOptions,
} from '../../packages/core/src/index';

const HUMAN = { kind: 'human' as const, name: 'tester' };
const SESSION = (id: string) => ({ kind: 'session' as const, session_id: id });

function makeAcl(
  mode: AclMode,
  options: {
    allow?: boolean;
    sessions?: Record<string, { roles?: string[]; grants?: { capabilities: string[]; scope: string }[] }>;
  } = {},
): AclConfig {
  return {
    schema_version: 1,
    mode,
    ...(options.allow !== undefined ? { allow_claim_unassigned: options.allow } : {}),
    sessions: Object.fromEntries(
      Object.entries(options.sessions ?? {}).map(([id, binding]) => [
        id,
        { roles: binding.roles ?? [], grants: (binding.grants ?? []) as any },
      ]),
    ),
    auto_grants: [],
  };
}

describe('Stage 3 claim: pure helpers', () => {
  it('claimUnassignedAllowed follows explicit override and role_based default', () => {
    expect(claimUnassignedAllowed(makeAcl('role_based'))).toBe(true);
    expect(claimUnassignedAllowed(makeAcl('strict'))).toBe(false);
    expect(claimUnassignedAllowed(makeAcl('open'))).toBe(false);
    expect(claimUnassignedAllowed(makeAcl('role_based', { allow: true }))).toBe(true);
    expect(claimUnassignedAllowed(makeAcl('role_based', { allow: false }))).toBe(false);
    expect(claimUnassignedAllowed(makeAcl('strict', { allow: true }))).toBe(true);
    expect(claimUnassignedAllowed(makeAcl('strict', { allow: false }))).toBe(false);
    expect(claimUnassignedAllowed(makeAcl('open', { allow: true }))).toBe(true);
    expect(claimUnassignedAllowed(makeAcl('open', { allow: false }))).toBe(false);
    expect(claimUnassignedAllowed(defaultBoardAcl())).toBe(true);
    expect(defaultBoardAcl().allow_claim_unassigned).toBeUndefined();
  });

  function query(acl: AclConfig, frozen?: boolean): PermissionQuery {
    return {
      boardId: 'b1',
      graph: { schema_version: 1, board_id: 'b1', paused: false, nodes: [], edges: [] },
      layout: {
        schema_version: 1,
        rev: 1,
        groups: [],
        notes: [],
        nodes: frozen
          ? { n1: { x: 0, y: 0, width: 100, height: 100, group_id: null, frozen: true, frozen_by: 'human' } }
          : {},
      },
      acl,
      roles: { schema_version: 1, roles: {} },
    };
  }

  const readyNode: PermissionNodeContext = {
    id: 'n1',
    kind: 'step',
    tags: [],
    owner_session: null,
    group_id: null,
    status: 'ready',
    degraded: false,
  };
  const claimOp = (patch: Record<string, unknown>): CanvasOp =>
    ({ op: 'update_node', node_id: 'n1', patch }) as unknown as CanvasOp;
  const session = SESSION('sess-1');

  it('accepts a strictly structured claim on a ready unassigned node', () => {
    const q = query(makeAcl('role_based'));
    expect(
      isValidClaimOp(
        claimOp({ owner_session: 'sess-1', status: 'running', summary: '领取', next_action: '开始' }),
        session,
        readyNode,
        q,
      ),
    ).toEqual({ ok: true });
    expect(isValidClaimOp(claimOp({ owner_session: 'sess-1' }), session, readyNode, q)).toEqual({ ok: true });
    expect(
      isValidClaimOp(claimOp({ owner_session: 'sess-1', summary: '', next_action: null, status: 'running' }), session, readyNode, q),
    ).toEqual({ ok: true });
    expect(
      isValidClaimOp(
        claimOp({ owner_session: 'sess-1', status: 'running' }),
        session,
        readyNode,
        query(makeAcl('strict', { allow: true })),
      ),
    ).toEqual({ ok: true });
  });

  it('rejects non-claim ops, actors, ACLs, node states and malformed patches', () => {
    const q = query(makeAcl('role_based'));
    const valid = claimOp({ owner_session: 'sess-1', status: 'running' });
    const expectDenied = (op: CanvasOp, actor: any = session, node: any = readyNode, qq: PermissionQuery = q) => {
      expect(isValidClaimOp(op, actor, node, qq).ok).toBe(false);
    };
    expectDenied({ op: 'update_node_body', node_id: 'n1', content: 'x' } as CanvasOp);
    expectDenied(valid, HUMAN);
    expectDenied(valid, { kind: 'session' });
    expectDenied(valid, session, null);
    expectDenied(valid, session, { ...readyNode, id: 'other' });
    expectDenied(valid, session, { ...readyNode, status: 'pending' });
    expectDenied(valid, session, { ...readyNode, status: 'done' });
    expectDenied(valid, session, { ...readyNode, status: 'running' });
    expectDenied(valid, session, { ...readyNode, status: undefined });
    expectDenied(valid, session, { ...readyNode, degraded: true });
    expectDenied(valid, session, { ...readyNode, owner_session: 'other' });
    expectDenied(valid, session, readyNode, query(makeAcl('strict')));
    expectDenied(valid, session, readyNode, query(makeAcl('role_based', { allow: false })));
    expectDenied(valid, session, readyNode, query(makeAcl('role_based'), true));
    expectDenied(claimOp({}), session);
    expectDenied(claimOp({ status: 'running' }), session);
    expectDenied(claimOp({ summary: 'x', owner_session: 'sess-1', title: '改名' }), session);
    expectDenied(claimOp({ owner_session: 'other', status: 'running' }), session);
    expectDenied(claimOp({ owner_session: 'sess-1 ' }), session);
    expectDenied(claimOp({ owner_session: 'sess-1', status: 'done' }), session);
    expectDenied(claimOp({ owner_session: 'sess-1', status: 'blocked' }), session);
    expectDenied(claimOp({ owner_session: 'sess-1', summary: 123 }), session);
    expectDenied(claimOp({ owner_session: 'sess-1', next_action: 42 }), session);
  });
});

describe('Stage 3 claim: ACL yaml roundtrip', () => {
  it('preserves explicit booleans only and omits the field by default', () => {
    expect(defaultAclConfig().allow_claim_unassigned).toBeUndefined();
    expect('allow_claim_unassigned' in defaultBoardAcl()).toBe(false);
    const trueAcl = makeAcl('strict', { allow: true });
    const falseAcl = makeAcl('role_based', { allow: false });
    const plainAcl = makeAcl('role_based');

    const trueYaml = renderAclYaml(trueAcl);
    expect(trueYaml).toContain('allow_claim_unassigned: true');
    expect(parseAclYaml(trueYaml).config).toEqual(trueAcl);
    const falseYaml = renderAclYaml(falseAcl);
    expect(falseYaml).toContain('allow_claim_unassigned: false');
    expect(parseAclYaml(falseYaml).config).toEqual(falseAcl);
    const plainYaml = renderAclYaml(plainAcl);
    expect(plainYaml).not.toContain('allow_claim_unassigned');
    expect(parseAclYaml(plainYaml).config).toEqual(plainAcl);
    expect('allow_claim_unassigned' in parseAclYaml(plainYaml).config).toBe(false);

    // Non-boolean values are ignored (field omitted).
    for (const bad of ['true', 'false', 1, 0, null]) {
      const normalized = normalizeAcl({ schema_version: 1, mode: 'role_based', allow_claim_unassigned: bad });
      expect('allow_claim_unassigned' in normalized.config).toBe(false);
    }
    expect(normalizeAcl({ schema_version: 1, mode: 'role_based', allow_claim_unassigned: true }).config.allow_claim_unassigned).toBe(true);
    expect(normalizeAcl({ schema_version: 1, mode: 'role_based', allow_claim_unassigned: false }).config.allow_claim_unassigned).toBe(false);
  });
});

describe('Stage 3 claim: store integration', () => {
  let root: string;
  let store: WorkspaceStore;
  let boardCounter = 0;

  async function makeStore(extra: Partial<WorkspaceStoreOptions> = {}): Promise<WorkspaceStore> {
    return new WorkspaceStore({ root, ...extra });
  }

  async function createBoardWith(
    nodes: Parameters<WorkspaceStore['patch']>[1] = [],
    groups: CanvasOp[] = [],
    options: { paused?: boolean } = {},
  ): Promise<string> {
    boardCounter += 1;
    const id = `claim-${boardCounter}`;
    const created = await store.createBoard({ title: `认领测试 ${boardCounter}`, id }, HUMAN);
    expect(created.ok, created.error?.message).toBe(true);
    if (groups.length > 0 || nodes.length > 0) {
      const added = await store.patch(
        id,
        [...groups, ...nodes, ...(options.paused ? [{ op: 'set_paused', paused: true } as CanvasOp] : [])],
        { actor: HUMAN },
      );
      expect(added.ok, added.error?.message).toBe(true);
    }
    return id;
  }

  function addReadyNode(id: string, extra: Record<string, unknown> = {}, layout?: { group_id?: string }): CanvasOp {
    return {
      op: 'add_node',
      node: { id, title: `节点${id}`, status: 'ready', ...extra },
      ...(layout ? { layout } : {}),
    } as CanvasOp;
  }

  async function snapshotNode(boardId: string, nodeId: string) {
    const snap = await store.getSnapshot(boardId, HUMAN);
    return snap.nodes.find((node) => node.id === nodeId)!;
  }

  beforeEach(async () => {
    root = await fsp.mkdtemp(path.join(os.tmpdir(), 'weaveflow-stage3-claim-'));
    store = await makeStore();
  });

  afterEach(async () => {
    await store.close();
    await fsp.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
  });

  it('allows a session to claim an unassigned ready node in default role_based, then use owner:self grants', async () => {
    const id = await createBoardWith([addReadyNode('a', { summary: '初始摘要' }), addReadyNode('b')]);
    const acl = makeAcl('role_based', {
      sessions: { 'sess-worker': { roles: ['worker'] }, 'other-sess': { roles: ['worker'] } },
    });
    expect((await store.setAcl(id, acl, HUMAN)).ok).toBe(true);
    // Default role_based omits the flag entirely.
    expect('allow_claim_unassigned' in (await store.getAclState(id)).acl).toBe(false);
    expect(await fsp.readFile(path.join(root, `workflows/${id}/acl.yaml`), 'utf8')).not.toContain('allow_claim_unassigned');

    const claim = await store.patch(
      id,
      [
        {
          op: 'update_node',
          node_id: 'a',
          patch: { owner_session: 'sess-worker', status: 'running', summary: '已领取', next_action: '开始实现' },
        },
      ],
      { actor: SESSION('sess-worker') },
    );
    expect(claim.ok, claim.error?.message).toBe(true);
    expect(claim.applied).toBe(true);
    let node = await snapshotNode(id, 'a');
    expect(node).toMatchObject({
      owner_session: 'sess-worker',
      status: 'running',
      summary: '已领取',
      next_action: '开始实现',
    });
    const raw = await fsp.readFile(path.join(root, `workflows/${id}/nodes/a.md`), 'utf8');
    expect(raw).toContain('owner_session: sess-worker');
    expect(raw).toContain('status: running');

    // The owner:self worker grants now cover status/summary updates and body writes.
    const done = await store.patch(
      id,
      [{ op: 'update_node', node_id: 'a', patch: { status: 'done', summary: '已完成' } }],
      { actor: SESSION('sess-worker') },
    );
    expect(done.ok, done.error?.message).toBe(true);
    node = await snapshotNode(id, 'a');
    expect(node).toMatchObject({ status: 'done', summary: '已完成', owner_session: 'sess-worker' });

    const body = await store.patch(
      id,
      [{ op: 'update_node_body', node_id: 'a', content: '# 节点a\n\n新的正文。\n' }],
      { actor: SESSION('sess-worker') },
    );
    expect(body.ok, body.error?.message).toBe(true);
    expect(await fsp.readFile(path.join(root, `workflows/${id}/nodes/a.md`), 'utf8')).toContain('新的正文。');

    // A session with no roles at all may still claim under the default role_based rule
    // and can follow up on the node it now owns (implicit owner:self grant).
    const freeClaim = await store.patch(
      id,
      [{ op: 'update_node', node_id: 'b', patch: { owner_session: 'sess-free', status: 'running' } }],
      { actor: SESSION('sess-free') },
    );
    expect(freeClaim.ok, freeClaim.error?.message).toBe(true);
    node = await snapshotNode(id, 'b');
    expect(node).toMatchObject({ owner_session: 'sess-free', status: 'running' });
    const freeFollowUp = await store.patch(
      id,
      [{ op: 'update_node', node_id: 'b', patch: { summary: '认领后可更新' } }],
      { actor: SESSION('sess-free') },
    );
    expect(freeFollowUp.ok, freeFollowUp.error?.message).toBe(true);
    expect((await snapshotNode(id, 'b')).summary).toBe('认领后可更新');
    // Already claimed nodes cannot be claimed again.
    const secondClaim = await store.patch(
      id,
      [{ op: 'update_node', node_id: 'b', patch: { owner_session: 'other-sess', status: 'running' } }],
      { actor: SESSION('other-sess') },
    );
    expect(secondClaim.ok).toBe(false);
    expect(secondClaim.error?.code).toBe('FORBIDDEN');
  });

  it('lets a session absent from acl.yaml claim, update content/outputs and finish or block a node end to end', async () => {
    const id = await createBoardWith([addReadyNode('work'), addReadyNode('other'), addReadyNode('blocked_work')], [], {
      paused: true,
    });
    // Completely absent from acl.yaml: no roles, no direct grants, no auto grants.
    await store.setAcl(id, makeAcl('role_based', { sessions: {} }), HUMAN);
    const actor = SESSION('sess-newcomer');

    // 1. Claim a ready unassigned node.
    let res = await store.patch(
      id,
      [
        {
          op: 'update_node',
          node_id: 'work',
          patch: { owner_session: 'sess-newcomer', status: 'running', summary: '认领开工', next_action: '执行任务' },
        },
      ],
      { actor },
    );
    expect(res.ok, res.error?.message).toBe(true);
    expect(await snapshotNode(id, 'work')).toMatchObject({
      owner_session: 'sess-newcomer',
      status: 'running',
      summary: '认领开工',
      next_action: '执行任务',
    });

    // 2. Update the node body (content.write owner:self).
    res = await store.patch(
      id,
      [{ op: 'update_node_body', node_id: 'work', content: '# 节点work\n\n实施记录已更新。\n' }],
      { actor },
    );
    expect(res.ok, res.error?.message).toBe(true);
    expect(await fsp.readFile(path.join(root, `workflows/${id}/nodes/work.md`), 'utf8')).toContain('实施记录已更新');

    // 3. Report progress fields and attach an output artifact (content.write owner:self).
    res = await store.patch(
      id,
      [
        { op: 'update_node', node_id: 'work', patch: { summary: '实施完成', next_action: '提交评审' } },
        {
          op: 'attach_artifact',
          node_id: 'work',
          output: { id: 'out_report', path: 'out/report.md', caption: '实施报告' },
        },
      ],
      { actor },
    );
    expect(res.ok, res.error?.message).toBe(true);
    let node = await snapshotNode(id, 'work');
    expect(node).toMatchObject({ owner_session: 'sess-newcomer', summary: '实施完成', next_action: '提交评审' });
    expect(await fsp.readFile(path.join(root, `workflows/${id}/nodes/work.md`), 'utf8')).toContain('out/report.md');

    // 4. Mark done (runtime.report owner:self).
    res = await store.patch(
      id,
      [{ op: 'update_node', node_id: 'work', patch: { status: 'done', summary: '已完成' } }],
      { actor },
    );
    expect(res.ok, res.error?.message).toBe(true);
    node = await snapshotNode(id, 'work');
    expect(node).toMatchObject({ status: 'done', summary: '已完成', owner_session: 'sess-newcomer' });

    // 5. Claim another ready node and mark it blocked with a blocker_reason.
    res = await store.patch(
      id,
      [{ op: 'update_node', node_id: 'blocked_work', patch: { owner_session: 'sess-newcomer', status: 'running' } }],
      { actor },
    );
    expect(res.ok, res.error?.message).toBe(true);
    res = await store.patch(
      id,
      [
        {
          op: 'update_node',
          node_id: 'blocked_work',
          patch: { status: 'blocked', blocker_reason: '缺少接口文档' },
        },
      ],
      { actor },
    );
    expect(res.ok, res.error?.message).toBe(true);
    expect(await snapshotNode(id, 'blocked_work')).toMatchObject({
      status: 'blocked',
      blocker_reason: '缺少接口文档',
      owner_session: 'sess-newcomer',
    });

    // 6. Still cannot modify nodes that do not belong to this session.
    res = await store.patch(
      id,
      [{ op: 'update_node_body', node_id: 'other', content: '# 节点other\n\n不该写入的内容。\n' }],
      { actor },
    );
    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe('FORBIDDEN');
    expect(await fsp.readFile(path.join(root, `workflows/${id}/nodes/other.md`), 'utf8')).not.toContain('不该写入的内容');
    res = await store.patch(
      id,
      [{ op: 'update_node', node_id: 'other', patch: { status: 'done', summary: '越权修改' } }],
      { actor },
    );
    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe('FORBIDDEN');
    expect(await snapshotNode(id, 'other')).toMatchObject({ status: 'ready', summary: '' });

    // 7. Freeze still wins over the implicit owner grant (node and group freeze).
    res = await store.patch(
      id,
      [{ op: 'set_frozen', target_kind: 'node', target_id: 'work', frozen: true }],
      { actor: HUMAN },
    );
    expect(res.ok, res.error?.message).toBe(true);
    res = await store.patch(
      id,
      [{ op: 'update_node', node_id: 'work', patch: { summary: '冻结后不应成功' } }],
      { actor },
    );
    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe('FROZEN_BY_HUMAN');
    expect((await snapshotNode(id, 'work')).summary).toBe('已完成');

    // 8. `allow_claim_unassigned: false` disables both claiming and the implicit follow-up grant.
    res = await store.patch(
      id,
      [{ op: 'set_frozen', target_kind: 'node', target_id: 'work', frozen: false }],
      { actor: HUMAN },
    );
    expect(res.ok, res.error?.message).toBe(true);
    await store.setAcl(id, makeAcl('role_based', { allow: false, sessions: {} }), HUMAN);
    res = await store.patch(
      id,
      [{ op: 'update_node', node_id: 'work', patch: { summary: '关闭认领后不应成功' } }],
      { actor },
    );
    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe('FORBIDDEN');
    res = await store.patch(
      id,
      [{ op: 'update_node', node_id: 'other', patch: { owner_session: 'sess-newcomer', status: 'running' } }],
      { actor },
    );
    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe('FORBIDDEN');
  });

  it('accepts a minimal claim patch with only owner_session', async () => {
    const id = await createBoardWith([addReadyNode('a')]);
    await store.setAcl(id, makeAcl('role_based'), HUMAN);
    const res = await store.patch(
      id,
      [{ op: 'update_node', node_id: 'a', patch: { owner_session: 'sess-min' } }],
      { actor: SESSION('sess-min') },
    );
    expect(res.ok, res.error?.message).toBe(true);
    expect(await snapshotNode(id, 'a')).toMatchObject({ owner_session: 'sess-min', status: 'ready' });
  });

  it('denies invalid claim shapes on non-ready, owned, frozen, degraded or malformed targets', async () => {
    const id = await createBoardWith(
      [
        addReadyNode('pending_node', { status: 'pending' }),
        addReadyNode('done_node', { status: 'done' }),
        addReadyNode('running_node', { status: 'running' }),
        addReadyNode('owned_node', { owner_session: 'other-sess' }),
        addReadyNode('frozen_node'),
        addReadyNode('group_node'),
        addReadyNode('title_node'),
        addReadyNode('tags_node'),
        addReadyNode('other_owner_node'),
        addReadyNode('done_status_node'),
        addReadyNode('blocked_status_node'),
        addReadyNode('missing_owner_node'),
        addReadyNode('summary_node'),
        addReadyNode('next_action_node'),
        addReadyNode('degraded_node'),
      ],
      [
        { op: 'add_group', group: { id: 'g_frozen', label: '冻结阶段' } } as CanvasOp,
      ],
      { paused: true },
    );
    // Paused boards skip auto-readiness so pending/running/blocked fixtures keep their status.
    // Place group_node inside g_frozen and freeze both the node and the group.
    const setup = await store.patch(
      id,
      [
        { op: 'set_node_layout', node_id: 'group_node', patch: { group_id: 'g_frozen' } },
        { op: 'set_frozen', target_kind: 'node', target_id: 'frozen_node', frozen: true },
        { op: 'set_frozen', target_kind: 'group', target_id: 'g_frozen', frozen: true },
      ],
      { actor: HUMAN },
    );
    expect(setup.ok, setup.error?.message).toBe(true);
    // Make degraded_node unparseable on disk.
    await fsp.writeFile(
      path.join(root, `workflows/${id}/nodes/degraded_node.md`),
      '---\nid: degraded_node\ntitle: 降级节点\nstatus: ready\nsummary: [unclosed\n---\n# 降级节点\n',
      'utf8',
    );
    await store.getSnapshot(id, HUMAN);
    expect((await snapshotNode(id, 'degraded_node')).degraded).toBe(true);

    const acl = makeAcl('role_based', {
      sessions: { 'sess-worker': { roles: ['worker'] }, 'other-sess': { roles: ['worker'] } },
    });
    expect((await store.setAcl(id, acl, HUMAN)).ok).toBe(true);

    const expectDenied = async (
      nodeId: string,
      patch: Record<string, unknown>,
      code = 'FORBIDDEN',
    ): Promise<{ error: any; node: any }> => {
      const res = await store.patch(id, [{ op: 'update_node', node_id: nodeId, patch } as CanvasOp], {
        actor: SESSION('sess-worker'),
      });
      expect(res.ok, `${nodeId} should be denied`).toBe(false);
      expect(res.error?.code).toBe(code);
      if (code === 'FORBIDDEN') {
        expect(res.error?.message).toContain('缺少权限');
        expect(res.error?.details?.op).toBe('update_node');
        expect(res.error?.details?.op_index).toBe(0);
        expect(res.error?.details?.reason_code).toBe('FORBIDDEN');
        expect(Array.isArray(res.error?.details?.capability)).toBe(true);
      } else {
        expect(res.error?.details?.op).toBe('update_node');
      }
      return { error: res.error, node: await snapshotNode(id, nodeId) };
    };

    const claim = { owner_session: 'sess-worker', status: 'running' };
    const pending = await expectDenied('pending_node', claim);
    expect(pending.node).toMatchObject({ owner_session: null, status: 'pending' });
    const done = await expectDenied('done_node', claim);
    expect(done.node).toMatchObject({ owner_session: null, status: 'done' });
    const running = await expectDenied('running_node', claim);
    expect(running.node).toMatchObject({ owner_session: null, status: 'running' });
    const owned = await expectDenied('owned_node', claim);
    expect(owned.node).toMatchObject({ owner_session: 'other-sess', status: 'ready' });

    const frozen = await expectDenied('frozen_node', claim, 'FROZEN_BY_HUMAN');
    expect(frozen.node).toMatchObject({ owner_session: null, status: 'ready' });
    const groupFrozen = await expectDenied('group_node', claim, 'FROZEN_BY_HUMAN');
    expect(groupFrozen.node).toMatchObject({ owner_session: null, status: 'ready' });

    const extraTitle = await expectDenied('title_node', { ...claim, title: '改名' });
    expect(extraTitle.node.title).toBe('节点title_node');
    const extraTags = await expectDenied('tags_node', { ...claim, tags: ['x'] });
    expect(extraTags.node.tags).toEqual([]);
    const wrongOwner = await expectDenied('other_owner_node', { owner_session: 'somebody', status: 'running' });
    expect(wrongOwner.node.owner_session).toBeNull();
    const wrongDone = await expectDenied('done_status_node', { owner_session: 'sess-worker', status: 'done' });
    expect(wrongDone.node).toMatchObject({ owner_session: null, status: 'ready' });
    const wrongBlocked = await expectDenied('blocked_status_node', { owner_session: 'sess-worker', status: 'blocked' });
    expect(wrongBlocked.node).toMatchObject({ owner_session: null, status: 'ready' });
    const noOwner = await expectDenied('missing_owner_node', { status: 'running', summary: 'x' });
    expect(noOwner.node).toMatchObject({ owner_session: null, status: 'ready' });
    const badSummary = await expectDenied('summary_node', { owner_session: 'sess-worker', summary: 123 });
    expect(badSummary.node.summary).toBe('');
    const badNext = await expectDenied('next_action_node', { owner_session: 'sess-worker', next_action: 42 });
    expect(badNext.node.next_action).toBeNull();
    const degraded = await expectDenied('degraded_node', claim);
    expect(degraded.node).toMatchObject({ owner_session: null, status: 'pending', degraded: true });
    const missing = await store.patch(
      id,
      [{ op: 'update_node', node_id: 'ghost_node', patch: claim } as CanvasOp],
      { actor: SESSION('sess-worker') },
    );
    expect(missing.ok).toBe(false);
    expect(missing.error?.code).toBe('FORBIDDEN');
  });

  it('honors allow_claim_unassigned: false in role_based, true in strict, and leaves open mode unaffected', async () => {
    // role_based + explicit false
    const falseBoard = await createBoardWith([
      addReadyNode('a'),
      addReadyNode('owned', { owner_session: 'sess-worker' }),
      addReadyNode('owned_free', { owner_session: 'sess-free' }),
    ]);
    await store.setAcl(
      falseBoard,
      makeAcl('role_based', {
        allow: false,
        sessions: { 'sess-worker': { roles: ['worker'] } },
      }),
      HUMAN,
    );
    const denied = await store.patch(
      falseBoard,
      [{ op: 'update_node', node_id: 'a', patch: { owner_session: 'sess-worker', status: 'running' } }],
      { actor: SESSION('sess-worker') },
    );
    expect(denied.ok).toBe(false);
    expect(denied.error?.code).toBe('FORBIDDEN');
    expect(await snapshotNode(falseBoard, 'a')).toMatchObject({ owner_session: null, status: 'ready' });
    // Normal grants on an already-owned node still work.
    const normal = await store.patch(
      falseBoard,
      [{ op: 'update_node', node_id: 'owned', patch: { summary: '正常修改' } }],
      { actor: SESSION('sess-worker') },
    );
    expect(normal.ok, normal.error?.message).toBe(true);
    expect((await snapshotNode(falseBoard, 'owned')).summary).toBe('正常修改');
    // A role-less owner has no implicit follow-up grant when claiming is disabled.
    const freeDenied = await store.patch(
      falseBoard,
      [{ op: 'update_node', node_id: 'owned_free', patch: { summary: '不应成功' } }],
      { actor: SESSION('sess-free') },
    );
    expect(freeDenied.ok).toBe(false);
    expect(freeDenied.error?.code).toBe('FORBIDDEN');

    // strict + explicit true
    const strictTrue = await createBoardWith([addReadyNode('a')]);
    await store.setAcl(strictTrue, makeAcl('strict', { allow: true }), HUMAN);
    const strictClaim = await store.patch(
      strictTrue,
      [{ op: 'update_node', node_id: 'a', patch: { owner_session: 'sess-norole', status: 'running' } }],
      { actor: SESSION('sess-norole') },
    );
    expect(strictClaim.ok, strictClaim.error?.message).toBe(true);
    expect(await snapshotNode(strictTrue, 'a')).toMatchObject({ owner_session: 'sess-norole', status: 'running' });
    const strictFollow = await store.patch(
      strictTrue,
      [{ op: 'update_node', node_id: 'a', patch: { summary: '无权限' } }],
      { actor: SESSION('sess-norole') },
    );
    expect(strictFollow.ok, strictFollow.error?.message).toBe(true);
    expect((await snapshotNode(strictTrue, 'a')).summary).toBe('无权限');

    // strict + default (undefined) denies
    const strictDefault = await createBoardWith([addReadyNode('a')]);
    await store.setAcl(strictDefault, makeAcl('strict'), HUMAN);
    const strictDenied = await store.patch(
      strictDefault,
      [{ op: 'update_node', node_id: 'a', patch: { owner_session: 'sess-x', status: 'running' } }],
      { actor: SESSION('sess-x') },
    );
    expect(strictDenied.ok).toBe(false);
    expect(strictDenied.error?.code).toBe('FORBIDDEN');

    // open mode: sessions already hold broad grants, even with allow_claim_unassigned: false.
    const openBoard = await createBoardWith([addReadyNode('a')]);
    await store.setAcl(openBoard, makeAcl('open', { allow: false }), HUMAN);
    const openUpdate = await store.patch(
      openBoard,
      [{ op: 'update_node', node_id: 'a', patch: { owner_session: 'sess-open', status: 'running', summary: '直接更新' } }],
      { actor: SESSION('sess-open') },
    );
    expect(openUpdate.ok, openUpdate.error?.message).toBe(true);
    expect(await snapshotNode(openBoard, 'a')).toMatchObject({
      owner_session: 'sess-open',
      status: 'running',
      summary: '直接更新',
    });
  });

  it('roundtrips allow_claim_unassigned through setAcl/getAclState and acl.yaml', async () => {
    const id = await createBoardWith([]);
    expect((await store.setAcl(id, makeAcl('strict', { allow: true }), HUMAN)).ok).toBe(true);
    expect((await store.getAclState(id)).acl).toEqual(makeAcl('strict', { allow: true }));
    expect(await fsp.readFile(path.join(root, `workflows/${id}/acl.yaml`), 'utf8')).toContain('allow_claim_unassigned: true');

    expect((await store.setAcl(id, makeAcl('role_based', { allow: false }), HUMAN)).ok).toBe(true);
    expect((await store.getAclState(id)).acl).toEqual(makeAcl('role_based', { allow: false }));
    expect(await fsp.readFile(path.join(root, `workflows/${id}/acl.yaml`), 'utf8')).toContain('allow_claim_unassigned: false');

    expect((await store.setAcl(id, makeAcl('role_based'), HUMAN)).ok).toBe(true);
    const plain = (await store.getAclState(id)).acl;
    expect(plain.allow_claim_unassigned).toBeUndefined();
    expect('allow_claim_unassigned' in plain).toBe(false);
    expect(await fsp.readFile(path.join(root, `workflows/${id}/acl.yaml`), 'utf8')).not.toContain('allow_claim_unassigned');
  });
});
