import { describe, expect, it } from 'vitest'
import type {
  AutomationConfig,
  BoardSnapshot,
  CanvasOp,
  GraphEdge,
  GraphNode,
  GroupLayout,
  NodeSummary,
  Preview,
  ProposalSummary,
  StickyNote,
} from '@dsh-weaveflow/core/protocol'
import {
  buildHandoffPatch,
  handoffDraftFromCurrent,
  hasHandoffChanges,
  normalizeHandoffOwner,
  normalizeHandoffText,
} from '../../packages/web-ui/src/handoff-edit'
import {
  PROPOSAL_ACTION_LABELS,
  PROPOSAL_TARGET_LABELS,
  proposalChangeSummaryText,
  summarizeProposalChanges,
} from '../../packages/web-ui/src/proposal-changes'
import {
  buildProposalPreview,
  decorateProposalElements,
  proposalPreviewBanner,
  proposalPreviewHasGhosts,
} from '../../packages/web-ui/src/proposal-preview'
import {
  canQuickSetStatus,
  isGateQuickActionable,
  quickStatusPatch,
  quickStatusToast,
} from '../../packages/web-ui/src/status-actions'
import {
  buildFlowElements,
  buildGhostElements,
  EDGE_PREFIX,
  GROUP_PREFIX,
  NODE_PREFIX,
  STICKY_PREFIX,
  type FlowActions,
} from '../../packages/web-ui/src/flow'

/* ------------------------------------------------------------------ */
/* fixtures                                                            */
/* ------------------------------------------------------------------ */

const actions: FlowActions = {
  renameNode() {},
  renameGroup() {},
  editSticky() {},
  toggleGroup() {},
  switchBoard() {},
  resizeNode() {},
  resizeGroup() {},
  resizeSticky() {},
  updateEdgeLabel() {},
  setEdgeType() {},
  deleteEdge() {},
  openSvgEditor() {},
  quickSetStatus() {},
  quickGateDecision() {},
  beginInteraction() {},
  endInteraction() {},
}

function summary(id: string, over: Partial<NodeSummary> = {}): NodeSummary {
  return {
    id,
    kind: 'step',
    title: id,
    status: 'pending',
    summary: '',
    tags: [],
    owner_session: null,
    owner_role: null,
    blocker_reason: null,
    next_action: null,
    source: `nodes/${id}.md`,
    source_exists: true,
    internal: false,
    degraded: false,
    issues: [],
    outputs: [],
    cover: null,
    group_id: null,
    frozen: false,
    frozen_by: null,
    notes_count: 0,
    pending_proposals: 0,
    has_directives: false,
    ...over,
  }
}

function snapshot(over: Partial<BoardSnapshot> = {}): BoardSnapshot {
  const graphNodes: GraphNode[] = [
    { id: 'a', kind: 'step', title: 'Step A' },
    { id: 'b', kind: 'gate', title: 'Gate B', gate_mode: 'human' },
    { id: 'c', kind: 'step', title: 'Step C' },
    { id: 'd', kind: 'step', title: 'Step D' },
  ]
  const graphEdges: GraphEdge[] = [
    { id: 'e1', from: 'a', to: 'b', edge_type: 'normal' },
    { id: 'e2', from: 'b', to: 'a', edge_type: 'loop_back', label: 'rework' },
    { id: 'e3', from: 'b', to: 'd', edge_type: 'normal' },
  ]
  const groups: GroupLayout[] = [
    { id: 'g1', label: '阶段一', x: 100, y: 80, width: 540, height: 360 },
    { id: 'g3', label: '阶段三', x: 700, y: 80, width: 400, height: 300 },
  ]
  const notes: StickyNote[] = [
    { id: 's1', text: '旧便签', x: 30, y: 500, width: 220, height: 124 },
    { id: 's3', text: '删除便签', x: 300, y: 500, width: 220, height: 124 },
  ]
  const automation: AutomationConfig = {
    auto_advance: true,
    rules: [
      { on: "status == 'failed'", notify: ['s1'], enabled: false },
      { on: "status == 'done'", notify: ['s2'], enabled: true },
    ],
  }
  const base: BoardSnapshot = {
    workspaceKey: '/ws',
    board: { id: 'board-1', title: '画板一', path: 'workflows/board-1/BOARD.md', pinned: false, archived: false },
    rev: 7,
    paused: false,
    graph: { schema_version: 1, board_id: 'board-1', paused: false, nodes: graphNodes, edges: graphEdges, automation },
    graph_error: null,
    nodes: [
      summary('a', {
        title: 'Step A',
        status: 'pending',
        summary: 'old summary',
        tags: ['old'],
        owner_session: null,
        blocker_reason: null,
        next_action: null,
        source: 'nodes/a.md',
        outputs: [{ id: 'o0', path: 'out/old.png' }],
      }),
      summary('b', {
        kind: 'gate',
        title: 'Gate B',
        status: 'waiting_review',
        gate_mode: 'human',
        group_id: 'g1',
      }),
      summary('c', { title: 'Step C', status: 'done', group_id: 'g1' }),
      summary('d', { title: 'Step D', status: 'pending' }),
    ],
    edges: graphEdges,
    layout: {
      schema_version: 1,
      rev: 3,
      groups,
      nodes: {
        a: { x: 0, y: 0, width: 280, height: 138 },
        b: { x: 300, y: 0, width: 280, height: 150, group_id: 'g1' },
        c: { x: 600, y: 0, width: 280, height: 138, group_id: 'g1' },
        d: { x: 900, y: 0, width: 280, height: 138 },
      },
      notes,
    },
    proposals: [],
    previews: [],
    alerts: [],
    acl_mode: 'role_based',
    board_links: {},
    my_roles: [],
    my_capabilities: ['read', 'topology.write'],
    server_time: 1000,
  }
  return { ...base, ...over }
}

function proposal(ops: CanvasOp[] | undefined, over: Partial<ProposalSummary> = {}): ProposalSummary {
  return {
    id: 'p1',
    board_id: 'board-1',
    session_id: 'session-1',
    session_title: '设计会话',
    created_at: '2026-01-01T00:00:00Z',
    reason: '调整流程',
    status: 'pending',
    op_count: ops ? ops.length : 0,
    summary: '调整流程',
    ops,
    ...over,
  }
}

/* ------------------------------------------------------------------ */
/* 1. handoff-edit.ts                                                   */
/* ------------------------------------------------------------------ */

describe('handoff-edit helpers', () => {
  const current = {
    status: 'pending' as const,
    owner_session: null as string | null,
    blocker_reason: null as string | null,
    next_action: 'old next' as string | null,
  }

  it('normalizes text and owner values', () => {
    expect(normalizeHandoffText('  hello  ')).toBe('hello')
    expect(normalizeHandoffText('   ')).toBeNull()
    expect(normalizeHandoffText(null)).toBeNull()
    expect(normalizeHandoffOwner('  session-1 ')).toBe('session-1')
    expect(normalizeHandoffOwner('')).toBeNull()
    expect(normalizeHandoffOwner(null)).toBeNull()
  })

  it('builds drafts from current values', () => {
    expect(handoffDraftFromCurrent(current)).toEqual({
      status: 'pending',
      owner_session: null,
      blocker_reason: '',
      next_action: 'old next',
    })
    expect(handoffDraftFromCurrent(null)).toEqual({
      status: 'pending',
      owner_session: null,
      blocker_reason: '',
      next_action: '',
    })
  })

  it('returns null when nothing changed', () => {
    const draft = { status: 'pending' as const, owner_session: null, blocker_reason: '   ', next_action: 'old next' }
    expect(buildHandoffPatch(current, draft)).toBeNull()
    expect(hasHandoffChanges(current, draft)).toBe(false)
  })

  it('includes only changed keys and trims text fields', () => {
    const draft = {
      status: 'pending' as const,
      owner_session: null,
      blocker_reason: '  等待接口联调  ',
      next_action: 'old next',
    }
    expect(buildHandoffPatch(current, draft)).toEqual({ blocker_reason: '等待接口联调' })
    expect(hasHandoffChanges(current, draft)).toBe(true)
  })

  it('collapses blank text fields to null', () => {
    expect(
      buildHandoffPatch(
        { blocker_reason: '旧卡点', next_action: '旧下一步' },
        { blocker_reason: '   ', next_action: '' },
      ),
    ).toEqual({ blocker_reason: null, next_action: null })
  })

  it('maps a cleared owner to owner_session: null', () => {
    expect(
      buildHandoffPatch({ owner_session: 'session-1' }, { owner_session: '   ' }),
    ).toEqual({ owner_session: null })
    expect(
      buildHandoffPatch({ owner_session: 'session-1' }, { owner_session: null }),
    ).toEqual({ owner_session: null })
  })

  it('sets a new owner session id', () => {
    expect(buildHandoffPatch({ owner_session: null }, { owner_session: 'session-2' })).toEqual({
      owner_session: 'session-2',
    })
  })

  it('includes status changes and does not duplicate unchanged owner/text', () => {
    const draft = {
      status: 'running' as const,
      owner_session: 'session-2',
      blocker_reason: '',
      next_action: 'old next',
    }
    expect(buildHandoffPatch(current, draft)).toEqual({ status: 'running', owner_session: 'session-2' })
  })

  it('combines all changed handoff keys', () => {
    expect(
      buildHandoffPatch(
        { status: 'blocked', owner_session: 'session-1', blocker_reason: '卡住', next_action: '等待' },
        { status: 'ready', owner_session: 'session-2', blocker_reason: ' 已解决 ', next_action: '' },
      ),
    ).toEqual({
      status: 'ready',
      owner_session: 'session-2',
      blocker_reason: '已解决',
      next_action: null,
    })
  })

  it('ignores unchanged whitespace-padded current text', () => {
    expect(
      buildHandoffPatch({ blocker_reason: '  等待接口  ' }, { blocker_reason: '等待接口' }),
    ).toBeNull()
  })
})

/* ------------------------------------------------------------------ */
/* 2. status-actions.ts                                                 */
/* ------------------------------------------------------------------ */

describe('status-actions helpers', () => {
  it('builds the shared quick status patch and toast', () => {
    expect(quickStatusPatch('n1', 'running')).toEqual([
      { op: 'update_node', node_id: 'n1', patch: { status: 'running' } },
    ])
    expect(quickStatusToast('running')).toBe('状态已切换为「进行中」')
    expect(quickStatusToast('blocked')).toBe('状态已切换为「阻塞」')
  })

  it('guards frozen nodes and non-gate nodes', () => {
    expect(canQuickSetStatus({ frozen: false })).toBe(true)
    expect(canQuickSetStatus({ frozen: true })).toBe(false)
    expect(canQuickSetStatus(null)).toBe(false)
    expect(isGateQuickActionable({ kind: 'gate', status: 'waiting_review', frozen: false })).toBe(true)
    expect(isGateQuickActionable({ kind: 'gate', status: 'waiting_review', frozen: true })).toBe(false)
    expect(isGateQuickActionable({ kind: 'gate', status: 'done' })).toBe(false)
    expect(isGateQuickActionable({ kind: 'step', status: 'waiting_review' })).toBe(false)
  })
})

/* ------------------------------------------------------------------ */
/* 3. proposal-changes.ts                                               */
/* ------------------------------------------------------------------ */

describe('proposal-changes', () => {
  it('gracefully handles proposals without ops', () => {
    const result = summarizeProposalChanges(proposal(undefined, { op_count: 3 }), snapshot())
    expect(result.hasOps).toBe(false)
    expect(result.items).toEqual([])
    expect(result.counts.total).toBe(0)
    expect(result.counts.add).toBe(0)
    expect(result.counts.targets.node).toBe(0)
    expect(summarizeProposalChanges(null, snapshot()).hasOps).toBe(false)
    // empty array is treated the same as missing ops
    expect(summarizeProposalChanges(proposal([]), snapshot()).hasOps).toBe(false)
  })

  it('summarizes representative ops with counts and readable Chinese labels', () => {
    const ops: CanvasOp[] = [
      { op: 'add_node', node: { id: 'x', title: '构建', kind: 'step', status: 'ready', summary: '编译项目' } },
      { op: 'update_node', node_id: 'a', patch: { status: 'running', owner_session: 'session-1' } },
      { op: 'remove_edge', edge_id: 'e1' },
    ]
    const result = summarizeProposalChanges(proposal(ops), snapshot())
    expect(result.hasOps).toBe(true)
    expect(result.items).toHaveLength(3)
    expect(result.counts).toMatchObject({
      total: 3,
      add: 1,
      remove: 1,
      update: 1,
      move: 0,
      content: 0,
      other: 0,
    })
    expect(result.counts.targets.node).toBe(2)
    expect(result.counts.targets.edge).toBe(1)
    expect(proposalChangeSummaryText(result.counts)).toBe('3 个操作 · 新增 1 / 修改 1 / 删除 1')
    expect(result.items[0]).toMatchObject({
      index: 0,
      op: 'add_node',
      target: 'node',
      action: 'add',
      label: '节点「构建」',
      nodeIds: ['x'],
    })
    expect(result.items[0]!.detail).toContain('类型 步骤')
    expect(result.items[0]!.detail).toContain('状态 就绪')
    expect(result.items[0]!.detail).toContain('摘要 「编译项目」')
    expect(result.items[1]).toMatchObject({
      index: 1,
      op: 'update_node',
      target: 'node',
      action: 'update',
      label: '节点「Step A」',
      nodeIds: ['a'],
    })
    expect(result.items[1]!.changedFields).toEqual(['status', 'owner_session'])
    expect(result.items[1]!.detail).toBe('状态 待开始 → 进行中；负责人 未分配 → 会话 session-1')
    expect(result.items[2]).toMatchObject({
      index: 2,
      op: 'remove_edge',
      target: 'edge',
      action: 'remove',
      label: '连线「Step A → Gate B」',
      edgeIds: ['e1'],
    })
    expect(result.items[2]!.detail).toBe('移除连线')
  })

  it('describes every CanvasOp supported by the protocol', () => {
    const ops: CanvasOp[] = [
      {
        op: 'add_node',
        node: { id: 'x', title: '新节点X', kind: 'step', status: 'ready', summary: '新摘要', tags: ['new'] },
        layout: { x: 10, y: 20, width: 300, height: 150, group_id: 'g1' },
      },
      {
        op: 'update_node',
        node_id: 'a',
        patch: {
          status: 'running',
          owner_session: 'session-2',
          title: 'Step A2',
          summary: 'new summary',
          next_action: '继续',
          blocker_reason: '等待接口',
          tags: ['urgent'],
        },
      },
      { op: 'update_node_body', node_id: 'a', content: '第一行\n第二行' },
      { op: 'replace_node_lines', node_id: 'b', start_line: 2, end_line: 4, content: '替换行\n第三行' },
      { op: 'remove_node', node_id: 'c' },
      {
        op: 'add_edge',
        edge: { id: 'e-new', from: 'x', to: 'a', label: 'then', condition: 'ok', edge_type: 'conditional' },
      },
      { op: 'update_edge', edge_id: 'e1', patch: { label: 'then', edge_type: 'conditional' } },
      { op: 'remove_edge', edge_id: 'e2' },
      {
        op: 'set_node_layout',
        node_id: 'a',
        patch: { x: 100, y: 120, width: 300, height: 160, group_id: 'g1', color: '#ff0000' },
      },
      {
        op: 'set_layout',
        nodes: [{ id: 'b', x: 10, y: 20 }],
        groups: [{ id: 'g1', x: 5, y: 6, collapsed: true }],
        notes: [{ id: 's1', text: 'updated sticky' }],
        viewport: { x: 12, y: 34, zoom: 1.25 },
      },
      {
        op: 'add_group',
        group: { id: 'g2', label: '阶段二', x: 10, y: 20, width: 300, height: 200, frozen: true },
      },
      { op: 'update_group', group_id: 'g1', patch: { label: '阶段一改', collapsed: true, color: '#00ff00' } },
      { op: 'remove_group', group_id: 'g3' },
      { op: 'add_sticky', note: { id: 's2', text: '新便签内容', x: 5, y: 6 } },
      { op: 'update_sticky', note_id: 's1', patch: { text: '改后的便签', x: 50 } },
      { op: 'remove_sticky', note_id: 's3' },
      {
        op: 'attach_artifact',
        node_id: 'a',
        output: { id: 'o1', path: 'out/chart.png', caption: '图表', pinned: true },
      },
      { op: 'detach_artifact', node_id: 'a', output_id: 'o0' },
      { op: 'pin_artifact', node_id: 'a', output_id: 'o0' },
      { op: 'append_directive', node_id: 'a', text: '请补充测试' },
      { op: 'gate_decision', node_id: 'b', decision: 'approve', comment: '看起来不错' },
      { op: 'gate_decision', node_id: 'b', decision: 'reject' },
      { op: 'set_frozen', target_kind: 'node', target_id: 'b', frozen: true, by: 'human' },
      { op: 'set_frozen', target_kind: 'group', target_id: 'g1', frozen: false },
      { op: 'relink_source', node_id: 'a', source: 'nodes/a2.md' },
      { op: 'set_board_title', title: '新标题' },
      { op: 'set_paused', paused: true },
      {
        op: 'set_automation',
        automation: { auto_advance: false, rules: [{ on: "status == 'failed'", notify: ['s1'], enabled: true }] },
      },
      { op: 'mystery_op', foo: 1 } as unknown as CanvasOp,
    ]
    const result = summarizeProposalChanges(proposal(ops), snapshot())
    expect(result.hasOps).toBe(true)
    expect(result.items).toHaveLength(ops.length)
    const byIndex = (index: number) => result.items[index]!
    const opsSeen = new Set(result.items.map((item) => item.op))
    expect(opsSeen).toEqual(
      new Set([
        'add_node',
        'update_node',
        'update_node_body',
        'replace_node_lines',
        'remove_node',
        'add_edge',
        'update_edge',
        'remove_edge',
        'set_node_layout',
        'set_layout',
        'add_group',
        'update_group',
        'remove_group',
        'add_sticky',
        'update_sticky',
        'remove_sticky',
        'attach_artifact',
        'detach_artifact',
        'pin_artifact',
        'append_directive',
        'gate_decision',
        'set_frozen',
        'relink_source',
        'set_board_title',
        'set_paused',
        'set_automation',
        'mystery_op',
      ]),
    )

    // 0 add_node
    expect(byIndex(0)).toMatchObject({ op: 'add_node', target: 'node', action: 'add', label: '节点「新节点X」', nodeIds: ['x'] })
    expect(byIndex(0).detail).toContain('类型 步骤')
    expect(byIndex(0).detail).toContain('状态 就绪')
    expect(byIndex(0).detail).toContain('摘要 「新摘要」')
    expect(byIndex(0).detail).toContain('标签 #new')
    expect(byIndex(0).detail).toContain('位置 10, 20')
    expect(byIndex(0).detail).toContain('尺寸 300×150')
    expect(byIndex(0).detail).toContain('分组「阶段一」')

    // 1 update_node (only changed keys, old → new)
    const update = byIndex(1)
    expect(update).toMatchObject({ op: 'update_node', target: 'node', action: 'update', label: '节点「Step A」', nodeIds: ['a'] })
    expect(update.changedFields).toEqual(
      expect.arrayContaining(['status', 'owner_session', 'title', 'summary', 'next_action', 'blocker_reason', 'tags']),
    )
    expect(update.changedFields).not.toContain('kind')
    expect(update.detail).toContain('状态 待开始 → 进行中')
    expect(update.detail).toContain('负责人 未分配 → 会话 session-2')
    expect(update.detail).toContain('标题 「Step A」 → 「Step A2」')
    expect(update.detail).toContain('摘要 「old summary」 → 「new summary」')
    expect(update.detail).toContain('下一步 （空） → 「继续」')
    expect(update.detail).toContain('卡点原因 （空） → 「等待接口」')
    expect(update.detail).toContain('标签 #old → #urgent')

    // 2 update_node_body
    expect(byIndex(2)).toMatchObject({
      op: 'update_node_body',
      target: 'node',
      action: 'content',
      label: '节点「Step A」正文',
      nodeIds: ['a'],
      changedFields: ['content'],
    })
    expect(byIndex(2).detail).toContain('字数 → 6 字')
    expect(byIndex(2).detail).toContain('首行「第一行」')

    // 3 replace_node_lines
    expect(byIndex(3)).toMatchObject({
      op: 'replace_node_lines',
      target: 'node',
      action: 'content',
      label: '节点「Gate B」第 2–4 行',
    })
    expect(byIndex(3).detail).toContain('替换为 2 行')
    expect(byIndex(3).detail).toContain('首行「替换行」')

    // 4 remove_node
    expect(byIndex(4)).toMatchObject({
      op: 'remove_node',
      target: 'node',
      action: 'remove',
      label: '节点「Step C」',
      nodeIds: ['c'],
    })
    expect(byIndex(4).detail).toContain('移除节点')

    // 5 add_edge
    expect(byIndex(5)).toMatchObject({
      op: 'add_edge',
      target: 'edge',
      action: 'add',
      label: '连线「新节点X → Step A」',
      edgeIds: ['e-new'],
      nodeIds: ['x', 'a'],
    })
    expect(byIndex(5).detail).toContain('条件边')
    expect(byIndex(5).detail).toContain('标签「then」')
    expect(byIndex(5).detail).toContain('条件「ok」')

    // 6 update_edge
    const edgeUpdate = byIndex(6)
    expect(edgeUpdate).toMatchObject({
      op: 'update_edge',
      target: 'edge',
      action: 'update',
      label: '连线「Step A → Gate B」',
      edgeIds: ['e1'],
    })
    expect(edgeUpdate.changedFields).toEqual(['label', 'edge_type'])
    expect(edgeUpdate.detail).toBe('标签 （空） → 「then」；类型 依赖边 → 条件边')

    // 7 remove_edge
    expect(byIndex(7)).toMatchObject({
      op: 'remove_edge',
      target: 'edge',
      action: 'remove',
      label: '连线「Gate B → Step A」',
      edgeIds: ['e2'],
      nodeIds: ['b', 'a'],
    })

    // 8 set_node_layout
    const layout = byIndex(8)
    expect(layout).toMatchObject({
      op: 'set_node_layout',
      target: 'node',
      action: 'move',
      label: '节点「Step A」布局',
      nodeIds: ['a'],
    })
    expect(layout.changedFields).toEqual(['x', 'y', 'width', 'height', 'group_id', 'color'])
    expect(layout.detail).toBe(
      '坐标 (0, 0) → (100, 120) · 尺寸 280×138 → 300×160 · 分组「未分组」→「阶段一」 · 颜色 默认 → #ff0000',
    )

    // 9 set_layout
    const batch = byIndex(9)
    expect(batch).toMatchObject({
      op: 'set_layout',
      target: 'board',
      action: 'move',
      label: '画板布局',
      nodeIds: ['b'],
      groupIds: ['g1'],
    })
    expect(batch.detail).toBe('更新 1 个节点位置 · 更新 1 个分组位置 · 更新 1 张便签 · 视口 (12, 34) · 1.25×')

    // 10 add_group
    expect(byIndex(10)).toMatchObject({
      op: 'add_group',
      target: 'group',
      action: 'add',
      label: '分组「阶段二」',
      groupIds: ['g2'],
    })
    expect(byIndex(10).detail).toBe('位置 10, 20 · 尺寸 300×200 · 已冻结')

    // 11 update_group
    const groupUpdate = byIndex(11)
    expect(groupUpdate).toMatchObject({
      op: 'update_group',
      target: 'group',
      action: 'update',
      label: '分组「阶段一」',
      groupIds: ['g1'],
    })
    expect(groupUpdate.changedFields).toEqual(['label', 'collapsed', 'color'])
    expect(groupUpdate.detail).toBe('名称 「阶段一」 → 「阶段一改」；折叠 否 → 是；颜色 默认 → #00ff00')

    // 12 remove_group
    expect(byIndex(12)).toMatchObject({
      op: 'remove_group',
      target: 'group',
      action: 'remove',
      label: '分组「阶段三」',
      groupIds: ['g3'],
    })

    // 13 add_sticky
    expect(byIndex(13)).toMatchObject({
      op: 'add_sticky',
      target: 'sticky',
      action: 'add',
      label: '便签「新便签内容」',
    })
    expect(byIndex(13).detail).toContain('位置 5, 6')
    expect(byIndex(13).detail).toContain('文本 5 字')

    // 14 update_sticky
    const stickyUpdate = byIndex(14)
    expect(stickyUpdate).toMatchObject({
      op: 'update_sticky',
      target: 'sticky',
      action: 'move',
      label: '便签「旧便签」',
    })
    expect(stickyUpdate.changedFields).toEqual(['text', 'x'])
    expect(stickyUpdate.detail).toBe('文本 「旧便签」 → 「改后的便签」；X 30 → 50')

    // 15 remove_sticky
    expect(byIndex(15)).toMatchObject({
      op: 'remove_sticky',
      target: 'sticky',
      action: 'remove',
      label: '便签「删除便签」',
    })

    // 16 attach_artifact
    expect(byIndex(16)).toMatchObject({
      op: 'attach_artifact',
      target: 'artifact',
      action: 'add',
      label: '节点「Step A」产出图「chart.png」',
      nodeIds: ['a'],
    })
    expect(byIndex(16).detail).toBe('路径 out/chart.png · 说明 「图表」 · 设为封面 · ID o1')

    // 17 detach_artifact
    expect(byIndex(17)).toMatchObject({
      op: 'detach_artifact',
      target: 'artifact',
      action: 'remove',
      label: '节点「Step A」产出图「old.png」',
    })
    expect(byIndex(17).detail).toBe('移除产出图 out/old.png')

    // 18 pin_artifact
    expect(byIndex(18)).toMatchObject({
      op: 'pin_artifact',
      target: 'artifact',
      action: 'update',
      label: '节点「Step A」产出图「old.png」',
    })
    expect(byIndex(18).detail).toBe('设为封面')

    // 19 append_directive
    expect(byIndex(19)).toMatchObject({
      op: 'append_directive',
      target: 'node',
      action: 'content',
      label: '节点「Step A」指令',
      nodeIds: ['a'],
    })
    expect(byIndex(19).detail).toBe('追加指令「请补充测试」')

    // 20/21 gate_decision
    expect(byIndex(20)).toMatchObject({ op: 'gate_decision', target: 'node', action: 'update', label: '审批门「Gate B」' })
    expect(byIndex(20).detail).toBe('审批通过 · 意见「看起来不错」')
    // A rejected gate also re-opens its `loop_back` target (core default), so the
    // change list names the node that becomes ready again.
    expect(byIndex(21).detail).toBe('审批驳回 · 回退节点「Step A」重新就绪')
    expect(byIndex(21).changedFields).toContain('blocker_reason')

    // 22/23 set_frozen
    expect(byIndex(22)).toMatchObject({
      op: 'set_frozen',
      target: 'node',
      action: 'update',
      label: '节点「Gate B」',
      nodeIds: ['b'],
    })
    expect(byIndex(22).detail).toBe('冻结（human）')
    expect(byIndex(23)).toMatchObject({
      op: 'set_frozen',
      target: 'group',
      action: 'update',
      label: '分组「阶段一」',
      groupIds: ['g1'],
    })
    expect(byIndex(23).detail).toBe('解锁')

    // 24 relink_source
    expect(byIndex(24)).toMatchObject({
      op: 'relink_source',
      target: 'node',
      action: 'update',
      label: '节点「Step A」源文件',
    })
    expect(byIndex(24).detail).toBe('nodes/a.md → nodes/a2.md')

    // 25 set_board_title
    expect(byIndex(25)).toMatchObject({ op: 'set_board_title', target: 'board', action: 'update', label: '画板标题' })
    expect(byIndex(25).detail).toBe('「画板一」 → 「新标题」')

    // 26 set_paused
    expect(byIndex(26)).toMatchObject({ op: 'set_paused', target: 'board', action: 'update', label: '画板自动流转' })
    expect(byIndex(26).detail).toBe('暂停自动流转（原运行中）')

    // 27 set_automation: auto_advance + rule count + enable diff
    expect(byIndex(27)).toMatchObject({
      op: 'set_automation',
      target: 'automation',
      action: 'update',
      label: '自动化配置',
    })
    expect(byIndex(27).detail).toContain('自动推进 启用 → 停用')
    expect(byIndex(27).detail).toContain('规则 2 → 1 条')
    expect(byIndex(27).detail).toContain('启用 1 / 停用 0')
    expect(byIndex(27).detail).toContain("规则「status == 'failed'」停用 → 启用")

    // 28 unknown fallback
    expect(byIndex(28)).toMatchObject({
      op: 'mystery_op',
      target: 'other',
      action: 'other',
      label: '未知操作 mystery_op',
    })
    expect(byIndex(28).detail).toBeTruthy()

    // labels used by the UI are defined for every action/target
    expect(PROPOSAL_ACTION_LABELS).toMatchObject({ add: '新增', remove: '删除', update: '修改', move: '移动', content: '内容', other: '其他' })
    expect(PROPOSAL_TARGET_LABELS).toMatchObject({ node: '节点', edge: '连线', group: '分组', sticky: '便签', artifact: '产出图' })
  })

  it('handles cleared automation and malformed snapshot gracefully', () => {
    const cleared = summarizeProposalChanges(proposal([{ op: 'set_automation', automation: null }]), snapshot())
    expect(cleared.items[0]!.detail).toBe('清除全部自动化规则')
    const noSnapshot = summarizeProposalChanges(proposal([{ op: 'update_node', node_id: 'ghost', patch: { status: 'done' } }]), null)
    expect(noSnapshot.hasOps).toBe(true)
    expect(noSnapshot.items[0]!.label).toBe('节点「ghost」')
    expect(noSnapshot.items[0]!.detail).toBe('状态 未设置 → 完成')
  })

  it('ignores unchanged patch fields and handles missing nodes', () => {
    const result = summarizeProposalChanges(
      proposal([
        { op: 'update_node', node_id: 'a', patch: { title: 'Step A', status: 'pending' } },
        { op: 'add_edge', edge: { from: 'a', to: 'b' } },
      ]),
      snapshot(),
    )
    expect(result.items[0]!.changedFields).toEqual([])
    expect(result.items[0]!.detail).toBe('没有字段发生变化')
    expect(result.items[1]!.label).toBe('连线「Step A → Gate B」')
    expect(result.items[1]!.detail).toBe('依赖边')
  })
})

/* ------------------------------------------------------------------ */
/* 4. proposal-preview.ts                                               */
/* ------------------------------------------------------------------ */

describe('proposal-preview', () => {
  const base = snapshot()

  it('returns null for proposals without ops', () => {
    expect(buildProposalPreview(base, proposal(undefined))).toBeNull()
    expect(buildProposalPreview(base, proposal([]))).toBeNull()
    expect(buildProposalPreview(null, proposal([{ op: 'set_paused', paused: true }]))).toBeNull()
  })

  it('builds a synthetic preview with added ghosts and affected ids', () => {
    const ops: CanvasOp[] = [
      {
        op: 'add_node',
        node: { id: 'x', title: 'New X', kind: 'step', status: 'ready', summary: 'fresh' },
        layout: { x: 500, y: 200, width: 280, height: 138 },
      },
      { op: 'add_edge', edge: { id: 'e9', from: 'x', to: 'a', edge_type: 'conditional', label: 'then' } },
      { op: 'update_node', node_id: 'b', patch: { status: 'done', title: 'Gate B2' } },
      { op: 'set_node_layout', node_id: 'a', patch: { x: 100, y: 50 } },
      { op: 'add_group', group: { id: 'gx', label: '新阶段', x: 600, y: 100, width: 400, height: 300 } },
      { op: 'add_sticky', note: { id: 'sx', text: 'proposal note', x: 10, y: 20 } },
      { op: 'update_edge', edge_id: 'e1', patch: { label: 'go' } },
    ]
    const pp = buildProposalPreview(base, proposal(ops))!
    expect(pp).not.toBeNull()
    expect(pp.proposalId).toBe('p1')
    expect(pp.preview.id).toBe('proposal:p1')
    expect(pp.preview.status).toBe('pending')
    expect(pp.preview.board_id).toBe('board-1')
    expect(pp.preview.visual?.changed).toEqual({
      node_ids: ['x'],
      edge_ids: ['e9'],
      group_ids: ['gx'],
      sticky_ids: ['sx'],
    })
    expect(pp.addedNodeIds).toEqual(['x'])
    expect(pp.addedEdgeIds).toEqual(['e9'])
    expect(pp.addedGroupIds).toEqual(['gx'])
    expect(pp.addedStickyIds).toEqual(['sx'])
    expect(pp.affectedNodeIds).toEqual(['b', 'a'])
    expect(pp.affectedEdgeIds).toEqual(['e1'])
    expect(pp.affectedGroupIds).toEqual([])
    expect(pp.summary).toEqual({
      addedNodes: 1,
      updatedNodes: 2,
      removedNodes: 0,
      addedEdges: 1,
      updatedEdges: 1,
      removedEdges: 0,
      groups: 1,
      stickies: 1,
      other: 0,
    })

    const graph = pp.preview.visual!.graph!
    expect(graph.nodes.map((node) => node.id)).toContain('x')
    expect(graph.nodes.find((node) => node.id === 'b')?.title).toBe('Gate B2')
    expect(graph.edges.find((edge) => edge.id === 'e9')).toMatchObject({
      from: 'x',
      to: 'a',
      edge_type: 'conditional',
      label: 'then',
    })
    expect(graph.edges.find((edge) => edge.id === 'e1')?.label).toBe('go')
    expect(pp.preview.visual!.layout?.nodes.x).toMatchObject({ x: 500, y: 200, width: 280, height: 138, group_id: null })
    expect(pp.preview.visual!.layout?.nodes.a).toMatchObject({ x: 100, y: 50 })
    expect(pp.preview.visual!.layout?.groups.find((group) => group.id === 'gx')?.label).toBe('新阶段')
    expect(pp.preview.visual!.layout?.notes.find((note) => note.id === 'sx')?.text).toBe('proposal note')
    const nodeSummaries = pp.preview.visual!.nodes ?? []
    expect(nodeSummaries.find((node) => node.id === 'x')?.title).toBe('New X')
    expect(nodeSummaries.find((node) => node.id === 'x')?.status).toBe('ready')
    expect(nodeSummaries.find((node) => node.id === 'b')?.status).toBe('done')

    // Existing ghost builder renders the additions from the synthetic preview.
    expect(proposalPreviewHasGhosts(pp)).toBe(true)
    const ghost = buildGhostElements(base, pp.preview as Preview)
    expect(ghost.hasVisual).toBe(true)
    const ghostNode = ghost.nodes.find((node) => node.id === `ghost:${NODE_PREFIX}x`)!
    expect(ghostNode).toBeTruthy()
    const ghostNodeData = ghostNode.data as unknown as { variant: string; change: string; title: string }
    expect(ghostNodeData.variant).toBe('node')
    expect(ghostNodeData.change).toBe('add')
    expect(ghostNodeData.title).toBe('New X')
    expect(ghost.nodes.some((node) => node.id === `ghost:${GROUP_PREFIX}gx`)).toBe(true)
    expect(ghost.nodes.some((node) => node.id === `ghost:${STICKY_PREFIX}sx`)).toBe(true)
    expect(ghost.edges.map((edge) => edge.id)).toEqual([`ghost:${EDGE_PREFIX}e9`])
    // Updated existing nodes are NOT ghosted as additions.
    expect(ghost.nodes.some((node) => node.id === `ghost:${NODE_PREFIX}a`)).toBe(false)
    expect(ghost.nodes.some((node) => node.id === `ghost:${NODE_PREFIX}b`)).toBe(false)

    // Banner text summarizes additions + updates.
    const banner = proposalPreviewBanner(pp)
    expect(banner).toBe(
      '正在预览提议：新增 1 节点 · 修改 2 节点 · 新增 1 连线 · 修改 1 连线 · 分组 1 处 · 便签 1 处（紫色虚线为应用后新增）',
    )
  })

  it('tracks update-only proposals without ghosts and highlights affected elements', () => {
    const pp = buildProposalPreview(base, proposal([{ op: 'update_node', node_id: 'b', patch: { status: 'done' } }]))!
    expect(pp.preview.visual?.changed).toEqual({ node_ids: [], edge_ids: [], group_ids: [], sticky_ids: [] })
    expect(pp.affectedNodeIds).toEqual(['b'])
    expect(pp.summary).toMatchObject({ addedNodes: 0, updatedNodes: 1, addedEdges: 0, updatedEdges: 0, removedEdges: 0 })
    expect(proposalPreviewHasGhosts(pp)).toBe(false)

    const built = buildFlowElements(base, { showThumbs: true, lens: 'status', actions })
    const decorated = decorateProposalElements(built.nodes, built.edges, pp)
    const bNode = decorated.nodes.find((node) => node.id === `${NODE_PREFIX}b`)!
    expect(bNode.className).toContain('cc-node-proposal-affected')
    expect(bNode.className).toContain('cc-rf-card-node')
    const aNode = decorated.nodes.find((node) => node.id === `${NODE_PREFIX}a`)!
    expect(aNode.className).not.toContain('cc-node-proposal-affected')
    // Untouched nodes/edges keep object identity.
    expect(aNode).toBe(built.nodes.find((node) => node.id === `${NODE_PREFIX}a`))
    expect(decorated.edges.find((edge) => edge.id === `${EDGE_PREFIX}e1`)).toBe(
      built.edges.find((edge) => edge.id === `${EDGE_PREFIX}e1`),
    )
    // Ghost nodes/edges are never decorated.
    const ghostNodes = [{ id: `ghost:${NODE_PREFIX}b`, type: 'ghost', position: { x: 0, y: 0 }, data: {} }]
    const ghostEdges = [{ id: `ghost:${EDGE_PREFIX}e1`, source: 'ghost:n:b', target: 'n:a' }]
    const ghostDecorated = decorateProposalElements(ghostNodes as never[], ghostEdges as never[], pp)
    expect(ghostDecorated.nodes[0]).toBe(ghostNodes[0])
    expect(ghostDecorated.edges[0]).toBe(ghostEdges[0])
    expect(ghostDecorated.nodes[0]!.className).toBeUndefined()
    expect(ghostDecorated.edges[0]!.className).toBeUndefined()
  })

  it('removes a node together with its edges and tracks affected ids', () => {
    const pp = buildProposalPreview(base, proposal([{ op: 'remove_node', node_id: 'a' }]))!
    const graph = pp.preview.visual!.graph!
    expect(graph.nodes.some((node) => node.id === 'a')).toBe(false)
    expect(graph.edges.some((edge) => edge.id === 'e1' || edge.id === 'e2')).toBe(false)
    expect(graph.edges.map((edge) => edge.id)).toEqual(['e3'])
    expect(pp.affectedNodeIds).toEqual(['a'])
    expect(pp.affectedEdgeIds).toEqual(['e1', 'e2'])
    expect(pp.removedNodeIds).toEqual(['a'])
    expect(pp.removedEdgeIds).toEqual(['e1', 'e2'])
    expect(pp.summary).toMatchObject({ removedNodes: 1, removedEdges: 2, addedNodes: 0, updatedNodes: 0, addedEdges: 0 })
    expect(pp.preview.visual?.nodes?.some((node) => node.id === 'a')).toBe(false)
    // Affect edges that disappear are highlighted via affectedEdgeIds, and removed node stays highlighted.
    const built = buildFlowElements(base, { showThumbs: true, lens: 'status', actions })
    const decorated = decorateProposalElements(built.nodes, built.edges, pp)
    expect(decorated.nodes.find((node) => node.id === `${NODE_PREFIX}a`)!.className).toContain('cc-node-proposal-affected')
    expect(decorated.edges.find((edge) => edge.id === `${EDGE_PREFIX}e1`)!.className).toContain('cc-edge-proposal-affected')
    expect(decorated.edges.find((edge) => edge.id === `${EDGE_PREFIX}e3`)!.className ?? '').not.toContain('cc-edge-proposal-affected')
  })

  it('places an added node inside an existing group when group_id is provided', () => {
    const pp = buildProposalPreview(
      base,
      proposal([{ op: 'add_node', node: { id: 'y', title: 'Y', kind: 'step' }, layout: { group_id: 'g1' } }]),
    )!
    expect(pp.preview.visual!.layout!.nodes.y).toMatchObject({
      // g1 already houses b and c, so the new node cascades after two members.
      x: 100 + 24 + 2 * 24,
      y: 80 + 44 + 2 * 24,
      width: 280,
      height: 138,
      group_id: 'g1',
    })
    expect(pp.preview.visual!.nodes?.find((node) => node.id === 'y')?.group_id).toBe('g1')
  })

  it('ignores unknown / malformed ops gracefully', () => {
    const pp = buildProposalPreview(base, proposal([{ op: 'mystery_op', x: 1 } as unknown as CanvasOp]))!
    expect(pp).not.toBeNull()
    expect(pp.summary.other).toBe(1)
    expect(pp.addedNodeIds).toEqual([])
    expect(pp.affectedNodeIds).toEqual([])
    expect(pp.preview.visual?.graph?.nodes.map((node) => node.id)).toEqual(['a', 'b', 'c', 'd'])
    const banner = proposalPreviewBanner(pp)
    expect(banner).toContain('其他 1 项')
    expect(proposalPreviewBanner(null)).toBe('')
  })

  it('grids group / sticky updates and removals into summary counts', () => {
    const pp = buildProposalPreview(
      base,
      proposal([
        { op: 'update_group', group_id: 'g1', patch: { label: '改' } },
        { op: 'remove_group', group_id: 'g3' },
        { op: 'update_sticky', note_id: 's1', patch: { text: '改' } },
        { op: 'remove_sticky', note_id: 's3' },
      ]),
    )!
    expect(pp.affectedGroupIds).toEqual(['g1', 'g3'])
    expect(pp.summary.groups).toBe(2)
    expect(pp.summary.stickies).toBe(2)
    expect(pp.preview.visual?.layout?.groups.map((group) => group.id)).toEqual(['g1'])
    expect(pp.preview.visual?.layout?.notes.map((note) => note.id)).toEqual(['s1'])
    expect(pp.preview.visual?.layout?.groups[0]!.label).toBe('改')
    expect(pp.preview.visual?.layout?.notes[0]!.text).toBe('改')
  })

  it('applies artifact, directive, gate, relink and automation ops to the visual', () => {
    const pp = buildProposalPreview(
      base,
      proposal([
        { op: 'attach_artifact', node_id: 'a', output: { id: 'o9', path: 'out/new.png', pinned: true } },
        { op: 'gate_decision', node_id: 'b', decision: 'approve' },
        { op: 'relink_source', node_id: 'a', source: 'nodes/a2.md' },
        { op: 'set_paused', paused: true },
        { op: 'set_board_title', title: '新标题' },
        { op: 'append_directive', node_id: 'a', text: '补充测试' },
      ]),
    )!
    const nodes = pp.preview.visual!.nodes ?? []
    const a = nodes.find((node) => node.id === 'a')!
    expect(a.outputs.some((output) => output.id === 'o9' && output.pinned)).toBe(true)
    expect(a.source).toBe('nodes/a2.md')
    expect(a.has_directives).toBe(true)
    expect(nodes.find((node) => node.id === 'b')?.status).toBe('done')
    expect(pp.preview.visual?.graph?.paused).toBe(true)
    expect(pp.preview.visual?.graph?.nodes.find((node) => node.id === 'a')?.source).toBe('nodes/a2.md')
    expect(pp.summary.other).toBe(2)
    expect(pp.affectedNodeIds).toEqual(['a', 'b'])
  })

  it('previews a gate rejection as blocked + loop_back target ready', () => {
    const pp = buildProposalPreview(
      base,
      proposal([{ op: 'gate_decision', node_id: 'b', decision: 'reject', comment: '补充回归' }]),
    )!
    const nodes = pp.preview.visual!.nodes ?? []
    const gate = nodes.find((node) => node.id === 'b')!
    expect(gate.status).toBe('blocked')
    expect(gate.blocker_reason).toBe('补充回归')
    // b -> a is a loop_back edge in the fixture, so a becomes ready again.
    expect(nodes.find((node) => node.id === 'a')?.status).toBe('ready')
    expect(pp.affectedNodeIds).toEqual(['b', 'a'])
  })

  it('honors reopen_loop_back: false and the default reject reason in previews', () => {
    const optedOut = buildProposalPreview(
      base,
      proposal([{ op: 'gate_decision', node_id: 'b', decision: 'reject', reopen_loop_back: false }]),
    )!
    const nodes = optedOut.preview.visual!.nodes ?? []
    expect(nodes.find((node) => node.id === 'b')!.blocker_reason).toBe(
      '审批被驳回，请按评审意见返工后重新提交',
    )
    expect(nodes.find((node) => node.id === 'a')?.status).not.toBe('ready')
    expect(optedOut.affectedNodeIds).toEqual(['b'])
  })

  it('does not double-count or throw on duplicate / added-then-removed elements', () => {
    const pp = buildProposalPreview(
      base,
      proposal([
        { op: 'add_node', node: { id: 'z', title: 'Z' } },
        { op: 'remove_node', node_id: 'z' },
        { op: 'remove_edge', edge_id: 'missing' },
        { op: 'update_edge', edge_id: 'missing', patch: { label: 'x' } },
      ]),
    )!
    expect(pp.addedNodeIds).toEqual([])
    expect(pp.affectedNodeIds).toEqual([])
    expect(pp.affectedEdgeIds).toEqual([])
    expect(pp.summary.addedNodes).toBe(0)
    expect(pp.summary.removedNodes).toBe(0)
    expect(pp.summary.removedEdges).toBe(0)
    expect(pp.summary.updatedEdges).toBe(0)
  })
})
