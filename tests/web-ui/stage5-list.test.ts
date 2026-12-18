/**
 * Stage 3.3 — list view high-frequency actions (inline create + owner quick
 * switch) and the create-board 「让 AI 生成初始工作流」 mode.
 */
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type {
  BoardSnapshot,
  GraphEdge,
  GroupLayout,
  NodeSummary,
  SessionInfo,
} from '@dsh-weaveflow/core/protocol'
import { CanvasListView } from '../../packages/web-ui/src/CanvasListView'
import { CreateBoardModal } from '../../packages/web-ui/src/Modals'
import {
  buildNewNodeOp,
  canWriteTopology,
  newNodeLayout,
  nodeOwnerOptions,
  shouldSubmitOnEnter,
} from '../../packages/web-ui/src/list-actions'
import { AI_WORKFLOW_STAGES, buildAiWorkflowPrompt } from '../../packages/web-ui/src/board-ai'
import { statusFilterMatch } from '../../packages/web-ui/src/collab'
import type { CanvasStore } from '../../packages/web-ui/src/store'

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

const groups: GroupLayout[] = [
  { id: 'g1', label: '阶段一', x: 0, y: 0, width: 520, height: 340 },
  { id: 'g2', label: '阶段二', x: 600, y: 0, width: 520, height: 340 },
]

function snapshot(over: Partial<BoardSnapshot> = {}, nodes?: NodeSummary[]): BoardSnapshot {
  const list =
    nodes ??
    [
      summary('a', { title: 'Step A', status: 'running', owner_session: 'session-1', group_id: 'g1' }),
      summary('b', { title: 'Gate B', kind: 'gate', status: 'waiting_review', group_id: 'g1' }),
      summary('c', { title: 'Frozen C', status: 'blocked', frozen: true, group_id: 'g2' }),
    ]
  const edges: GraphEdge[] = [{ id: 'e1', from: 'a', to: 'b', edge_type: 'normal' }]
  return {
    workspaceKey: '/ws',
    board: { id: 'board-1', title: 'Board', path: 'workflows/board-1/BOARD.md', pinned: false, archived: false },
    rev: 3,
    paused: false,
    graph: {
      schema_version: 1,
      board_id: 'board-1',
      paused: false,
      nodes: list.map((node) => ({ id: node.id, kind: node.kind, title: node.title })),
      edges,
    },
    graph_error: null,
    nodes: list,
    edges,
    layout: {
      schema_version: 1,
      rev: 1,
      groups,
      nodes: {
        a: { x: 40, y: 80, width: 280, height: 138 },
        b: { x: 360, y: 80, width: 280, height: 150 },
        c: { x: 640, y: 80, width: 280, height: 138 },
      },
      notes: [],
    },
    proposals: [],
    previews: [],
    alerts: [],
    acl_mode: 'open',
    board_links: {},
    my_roles: [],
    my_capabilities: ['read', 'topology.write', 'layout.write'],
    server_time: 1,
    ...over,
  }
}

const sessions: SessionInfo[] = [
  {
    sessionId: 'session-1',
    title: 'design',
    displayTitle: '设计会话',
    cwd: '/ws',
    running: true,
    blank: false,
    agentAvailable: true,
    updatedAt: 1,
    in_workspace: true,
  },
  {
    sessionId: 'session-2',
    title: 'build',
    displayTitle: '构建会话',
    cwd: '/ws',
    running: false,
    blank: false,
    agentAvailable: true,
    updatedAt: 2,
    in_workspace: true,
  },
]

function renderList(snap: BoardSnapshot, extra: Record<string, unknown> = {}): string {
  return renderToStaticMarkup(
    React.createElement(CanvasListView, {
      snapshot: snap,
      filterMatch: statusFilterMatch(snap, 'all'),
      query: '',
      sessions,
      onOpenNode() {},
      onLocateNode() {},
      onGateDecision() {},
      onClearQuery() {},
      onQuickStatus() {},
      onAssignNode() {},
      onCreateNode() {},
      onSetOwner() {},
      ...extra,
    }),
  )
}

/* ------------------------------------------------------------------ */
/* 1. new node placement / create op builder                           */
/* ------------------------------------------------------------------ */

describe('list-actions: new node op + placement', () => {
  const snap = snapshot()

  it('trims the title, rejects empty titles and keeps the node on the step/pending defaults', () => {
    const op = buildNewNodeOp(snap, '  新 节点  ') as Extract<ReturnType<typeof buildNewNodeOp>, { op: 'add_node' }>
    expect(op.op).toBe('add_node')
    expect(op.node.title).toBe('新 节点')
    expect(op.node.kind).toBe('step')
    expect(op.node.status).toBe('pending')
    expect(op.layout?.width).toBe(268)
    expect(op.layout?.height).toBe(132)
    expect(buildNewNodeOp(snap, '   ')).toBeNull()
    expect(buildNewNodeOp(snap, '')).toBeNull()
  })

  it('places a grouped node below the group members, inside the group bounds', () => {
    const op = buildNewNodeOp(snap, '新步骤', 'g1') as Extract<ReturnType<typeof buildNewNodeOp>, { op: 'add_node' }>
    expect(op.layout?.group_id).toBe('g1')
    // group y=0 + top padding 56, lowest member bottom = 80 + 150 = 230 → 230 + 24 gap
    expect(op.layout?.x).toBe(24)
    expect(op.layout?.y).toBe(254)
    expect((op.layout?.x ?? 0) >= groups[0]!.x).toBe(true)
    expect((op.layout?.y ?? 0) > groups[0]!.y).toBe(true)
  })

  it('places an ungrouped node below the whole board', () => {
    const layout = newNodeLayout(snap, null)
    expect(layout.group_id).toBeNull()
    // lowest bottom = 80 + 150 = 230, leftmost x = 40
    expect(layout.x).toBe(40)
    expect(layout.y).toBe(254)
    expect(newNodeLayout(snap, 'missing-group').group_id).toBeNull()
  })

  it('falls back to a safe origin for empty boards and empty groups', () => {
    expect(newNodeLayout(snapshot({ layout: { schema_version: 1, rev: 1, groups: [], nodes: {}, notes: [] } }, []), null)).toEqual({
      x: 80,
      y: 80,
      width: 268,
      height: 132,
      group_id: null,
    })
    const emptyGroup: GroupLayout = { id: 'gx', label: '空分组', x: 100, y: 200, width: 400, height: 260 }
    const layout = newNodeLayout(snapshot({ layout: { schema_version: 1, rev: 1, groups: [emptyGroup], nodes: {}, notes: [] } }, []), 'gx')
    expect(layout).toEqual({ x: 124, y: 280, width: 268, height: 132, group_id: 'gx' })
  })

  it('ignores Enter while an IME composition is active (and Shift+Enter)', () => {
    expect(shouldSubmitOnEnter({ key: 'Enter' })).toBe(true)
    expect(shouldSubmitOnEnter({ key: 'Enter', nativeEvent: { isComposing: true } })).toBe(false)
    expect(shouldSubmitOnEnter({ key: 'Enter', keyCode: 229 })).toBe(false)
    expect(shouldSubmitOnEnter({ key: 'Enter', shiftKey: true })).toBe(false)
    expect(shouldSubmitOnEnter({ key: 'Escape' })).toBe(false)
  })

  it('detects read-only snapshots for the create controls', () => {
    expect(canWriteTopology(snapshot())).toBe(true)
    expect(canWriteTopology(snapshot({ my_capabilities: ['read'] }))).toBe(false)
    expect(canWriteTopology({ my_capabilities: undefined } as unknown as BoardSnapshot)).toBe(true)
  })
})

/* ------------------------------------------------------------------ */
/* 2. owner quick-switch options                                       */
/* ------------------------------------------------------------------ */

describe('list-actions: owner options', () => {
  it('always offers 未分配 first and marks the current owner', () => {
    const options = nodeOwnerOptions(sessions, 'session-1')
    expect(options[0]).toEqual({ value: '', label: '未分配', title: '不指定负责人', active: false })
    expect(options.map((option) => option.value)).toEqual(['', 'session-1', 'session-2'])
    expect(options.find((option) => option.value === 'session-1')?.active).toBe(true)
    expect(options.find((option) => option.value === 'session-2')?.active).toBe(false)
    expect(options.find((option) => option.value === 'session-2')?.label).toBe('构建会话')
  })

  it('marks 未分配 active for unowned nodes and keeps unknown owners selectable', () => {
    const unowned = nodeOwnerOptions(sessions, null)
    expect(unowned[0]!.active).toBe(true)
    const unknown = nodeOwnerOptions(sessions, 'session-gone')
    expect(unknown.map((option) => option.value)).toEqual(['', 'session-1', 'session-2', 'session-gone'])
    expect(unknown.at(-1)?.active).toBe(true)
    expect(unknown.at(-1)?.title).toContain('不在当前工作区会话列表')
  })

  it('handles missing session lists', () => {
    expect(nodeOwnerOptions(null, 'x').map((option) => option.value)).toEqual(['', 'x'])
  })

  it('scopes options to this workspace and keeps the current owner visible', () => {
    const mixed: SessionInfo[] = [
      ...sessions,
      {
        sessionId: 'other-ws',
        title: 'other',
        displayTitle: '别的项目会话',
        cwd: '/elsewhere',
        running: false,
        blank: false,
        agentAvailable: true,
        updatedAt: 2,
        in_workspace: false,
      },
    ]
    expect(nodeOwnerOptions(mixed, null).map((option) => option.value)).toEqual(['', 'session-1', 'session-2'])
    // A current owner outside the workspace stays selectable.
    expect(nodeOwnerOptions(mixed, 'other-ws').map((option) => option.value)).toEqual([
      '',
      'session-1',
      'session-2',
      'other-ws',
    ])
    expect(nodeOwnerOptions(mixed, 'other-ws').at(-1)?.active).toBe(true)
  })

  it('falls back to the full list when no session reports in_workspace', () => {
    const unknown: SessionInfo[] = sessions.map((session) => ({ ...session, in_workspace: undefined as unknown as boolean }))
    expect(nodeOwnerOptions(unknown, null).map((option) => option.value)).toEqual(['', 'session-1', 'session-2'])
  })
})

/* ------------------------------------------------------------------ */
/* 3. CanvasListView SSR: inline create + owner control                */
/* ------------------------------------------------------------------ */

describe('CanvasListView high-frequency controls', () => {
  it('renders the inline create row above the first group', () => {
    const html = renderList(snapshot())
    expect(html).toContain('class="cc-list-create"')
    expect(html).toContain('placeholder="新建节点标题，回车创建"')
    expect(html).toContain('aria-label="新建节点标题"')
    expect(html).toContain('aria-label="选择分组"')
    expect(html).toContain('>未分组</option>')
    expect(html).toContain('>阶段一</option>')
    expect(html).toContain('>阶段二</option>')
    expect(html).toContain('cc-list-create-submit')
    expect(html).toContain('新建节点')
    // the create row precedes the first section
    expect(html.indexOf('cc-list-create')).toBeLessThan(html.indexOf('cc-list-section'))
  })

  it('renders a per-row owner quick switch with 未分配 + workspace sessions', () => {
    const html = renderList(snapshot())
    expect(html).toContain('cc-list-owner-select')
    expect(html).toContain('aria-label="设置负责人：Step A"')
    expect(html).toMatch(/value="session-1"[^>]*selected=""/)
    expect(html).toContain('设计会话')
    expect(html).toContain('构建会话')
    expect(html).toContain('未分配')
    // frozen row disables the owner switch and explains why
    expect(html).toMatch(/aria-label="设置负责人：Frozen C"[^>]*disabled=""/)
    expect(html).toContain('节点已冻结，无法修改负责人')
    // existing row actions stay untouched
    expect(html).toContain('让 AI 处理')
    expect(html).toContain('定位画布')
    expect(html).toContain('详情')
  })

  it('disables create + owner controls for read-only sessions', () => {
    const html = renderList(snapshot({ my_capabilities: ['read'] }))
    expect(html).toMatch(/aria-label="新建节点标题"[^>]*disabled=""/)
    expect(html).toMatch(/aria-label="选择分组"[^>]*disabled=""/)
    expect(html).toContain('只读会话：缺少拓扑修改权限')
    expect(html).toMatch(/aria-label="设置负责人：Step A"[^>]*disabled=""/)
  })
})

/* ------------------------------------------------------------------ */
/* 4. CreateBoardModal AI mode + prompt builder                        */
/* ------------------------------------------------------------------ */

const fakeStore = {
  getState: () => ({ sessionId: 'session-1' }),
} as unknown as CanvasStore

describe('CreateBoardModal AI workflow mode', () => {
  it('builds a structured prompt with title, id, stages and tool instructions', () => {
    const prompt = buildAiWorkflowPrompt({ title: '数据流水线', boardId: 'pipe-1' })
    expect(prompt).toContain('数据流水线')
    expect(prompt).toContain('pipe-1')
    expect(prompt).toContain('workflows/pipe-1/BOARD.md')
    expect(prompt).toContain('layout.json')
    for (const stage of AI_WORKFLOW_STAGES) expect(prompt).toContain(stage)
    expect(prompt).toContain('只调用一次 canvas_create_board')
    expect(prompt).toContain('groups / nodes / edges')
    expect(prompt).toContain('canvas_auto_layout')
    // empty input still yields a usable prompt
    const blank = buildAiWorkflowPrompt({})
    expect(blank).toContain('请按目标自拟')
    expect(blank).toContain('<board-id>')
  })

  it('shows the AI guidance and 插入提示词到当前会话 action in ai mode', () => {
    const html = renderToStaticMarkup(
      React.createElement(CreateBoardModal, {
        store: fakeStore,
        boards: [],
        onClose() {},
        onCreated() {},
        initialMode: 'ai',
      }),
    )
    expect(html).toContain('让 AI 生成初始工作流')
    expect(html).toContain('canvas_create_board')
    expect(html).toContain('canvas_auto_layout')
    expect(html).toContain('规划')
    expect(html).toContain('执行')
    expect(html).toContain('验收')
    expect(html).toContain('插入提示词到当前会话')
    expect(html).toContain('data-action="insert-ai-prompt"')
    expect(html).toContain('不会自动创建画板')
  })

  it('keeps the blank / pipeline / files flows and the fourth tile', () => {
    const html = renderToStaticMarkup(
      React.createElement(CreateBoardModal, {
        store: fakeStore,
        boards: [],
        onClose() {},
        onCreated() {},
      }),
    )
    expect(html).toContain('空白画板')
    expect(html).toContain('流水线模板')
    expect(html).toContain('从已有 .md 创建')
    expect(html).toContain('让 AI 生成初始工作流')
    expect(html).toContain('创建画板')
    expect(html).not.toContain('data-action="insert-ai-prompt"')
  })
})