/**
 * Server-render smoke tests for the Stage 2 web-ui components (no jsdom):
 * catches broken imports/JSX/hooks and verifies the ARIA/text hooks browser
 * tests rely on.
 */
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type {
  BoardSnapshot,
  GroupLayout,
  NodeSummary,
  ProposalSummary,
  SessionInfo,
} from '@dsh-weaveflow/core/protocol'
import { HandoffEditor } from '../../packages/web-ui/src/HandoffEditor'
import { ProposalDiffView } from '../../packages/web-ui/src/ProposalDiffView'
import { CanvasListView } from '../../packages/web-ui/src/CanvasListView'
import { NodeStatusMenu } from '../../packages/web-ui/src/NodeStatusMenu'
import type { CanvasStore } from '../../packages/web-ui/src/store'
import type { FilterMatch } from '../../packages/web-ui/src/collab'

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

function snapshot(): BoardSnapshot {
  const nodes = [
    summary('a', { title: 'Step A', status: 'running' }),
    summary('b', { title: 'Gate B', kind: 'gate', status: 'waiting_review', group_id: 'g1' }),
  ]
  const groups: GroupLayout[] = [{ id: 'g1', label: '阶段一', x: 0, y: 0, width: 500, height: 300 }]
  return {
    workspaceKey: '/ws',
    board: { id: 'board-1', title: 'Board', path: 'workflows/board-1/BOARD.md', pinned: false, archived: false },
    rev: 3,
    paused: false,
    graph: {
      schema_version: 1,
      board_id: 'board-1',
      paused: false,
      nodes: nodes.map((node) => ({ id: node.id, kind: node.kind, title: node.title })),
      edges: [{ id: 'e1', from: 'a', to: 'b', edge_type: 'normal' }],
    },
    graph_error: null,
    nodes,
    edges: [{ id: 'e1', from: 'a', to: 'b', edge_type: 'normal' }],
    layout: {
      schema_version: 1,
      rev: 1,
      groups,
      nodes: { a: { x: 0, y: 0, width: 280, height: 138 }, b: { x: 100, y: 100, width: 280, height: 150, group_id: 'g1' } },
      notes: [],
    },
    proposals: [],
    previews: [],
    alerts: [],
    acl_mode: 'open',
    board_links: {},
    my_roles: [],
    my_capabilities: ['read', 'topology.write'],
    server_time: 1,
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

function proposal(ops: ProposalSummary['ops']): ProposalSummary {
  return {
    id: 'p1',
    board_id: 'board-1',
    session_id: 'session-1',
    session_title: '设计会话',
    created_at: '2026-01-01T00:00:00Z',
    reason: '调整流程',
    status: 'pending',
    op_count: ops?.length ?? 0,
    summary: '调整流程',
    ops,
  }
}

describe('Stage 2 components (server render)', () => {
  it('renders the editable handoff card with all 7 statuses and placeholders', () => {
    const store = { patch: async () => ({ ok: true, applied: true }) } as unknown as CanvasStore
    const html = renderToStaticMarkup(
      React.createElement(HandoffEditor, {
        summary: summary('a', { title: 'Step A', owner_session: 'session-1' }),
        sessions,
        store,
        onSaved() {},
      }),
    )
    expect(html).toContain('aria-label="协作交接"')
    expect(html).toContain('保存交接')
    expect(html).toContain('还原')
    expect(html).toContain('name="status"')
    expect(html).toContain('name="owner_session"')
    expect(html).toContain('name="blocker_reason"')
    expect(html).toContain('name="next_action"')
    expect(html).toContain('placeholder="阻塞原因（留空表示无卡点）"')
    expect(html).toContain('placeholder="下一步要做什么（留空表示未填写）"')
    // all 7 status labels as <option>s
    for (const label of ['待开始', '就绪', '进行中', '待审核', '阻塞', '完成', '失败']) {
      expect(html).toContain(`>${label}</option>`)
    }
    // current owner shows as selected option and sessions are listed
    expect(html).toContain('设计会话')
    expect(html).toContain('构建会话')
    expect(html).toContain('未分配')
    expect(html).toContain('value="session-1" selected=""')
    // existing colored stage-1 classes are preserved
    expect(html).toContain('cc-drawer-handoff-blocker')
    expect(html).toContain('cc-drawer-handoff-next')
    expect(html).toContain('cc-drawer-handoff-label')
  })

  it('keeps all handoff fields editable for humans and shows the frozen notice for frozen nodes', () => {
    const store = { patch: async () => ({ ok: true, applied: true }) } as unknown as CanvasStore
    const html = renderToStaticMarkup(
      React.createElement(HandoffEditor, {
        summary: summary('a', { frozen: true, frozen_by: 'human' }),
        sessions,
        store,
        onSaved() {},
      }),
    )
    expect(html).toContain('已冻结 · 仅人类可改')
    expect(html).toContain('cc-handoff-frozen')
    // Frozen nodes are session-read-only, but the human-facing handoff editor
    // stays fully editable (no split between status and handoff text fields).
    expect(html).not.toMatch(/name="status"[^>]*disabled=""/)
    expect(html).not.toMatch(/name="owner_session"[^>]*disabled=""/)
    expect(html).not.toMatch(/name="blocker_reason"[^>]*disabled=""/)
    expect(html).not.toMatch(/name="next_action"[^>]*disabled=""/)
    expect(html).toContain('data-frozen="true"')
    // save is disabled when nothing changed
    expect(html).toMatch(/cc-handoff-save[^>]*disabled=""/)
  })

  it('renders proposal diff toggle, count summary, changes and preview action', () => {
    const html = renderToStaticMarkup(
      React.createElement(ProposalDiffView, {
        proposal: proposal([
          { op: 'add_node', node: { id: 'x', title: '构建', kind: 'step' } },
          { op: 'update_node', node_id: 'a', patch: { status: 'done' } },
          { op: 'remove_edge', edge_id: 'e1' },
        ]),
        snapshot: snapshot(),
        onPreviewProposal() {},
      }),
    )
    expect(html).toContain('cc-proposal-diff')
    expect(html).toContain('aria-expanded="false"')
    expect(html).toContain('展开变更 (3)')
    expect(html).toContain('3 个操作 · 新增 1 / 修改 1 / 删除 1')
    expect(html).toContain('在画布中预览')
    expect(html).toContain('cc-proposal-preview-btn')
  })

  it('shows the muted hint for old proposals without ops', () => {
    const html = renderToStaticMarkup(
      React.createElement(ProposalDiffView, {
        proposal: proposal(undefined),
        snapshot: snapshot(),
        onPreviewProposal() {},
      }),
    )
    expect(html).toContain('旧提议未记录操作详情，仅显示摘要')
    expect(html).not.toContain('展开变更')
    expect(html).not.toContain('在画布中预览')
  })

  it('renders list rows with compact status menu and "让 AI 处理" action', () => {
    const filterMatch: FilterMatch = { filter: 'all', active: false, nodeIds: new Set(), edgeIds: new Set() }
    const html = renderToStaticMarkup(
      React.createElement(CanvasListView, {
        snapshot: snapshot(),
        filterMatch,
        query: '',
        onOpenNode() {},
        onLocateNode() {},
        onGateDecision() {},
        onClearQuery() {},
        onQuickStatus() {},
        onAssignNode() {},
      }),
    )
    expect(html).toContain('cc-list-status-pill')
    expect(html).toContain('cc-list-status-btn')
    expect(html).toContain('aria-haspopup="listbox"')
    expect(html).toContain('aria-expanded="false"')
    expect(html).toContain('cc-list-row-actions')
    expect(html).toContain('cc-list-assign-btn')
    expect(html).toContain('让 AI 处理')
    expect(html).toContain('定位画布')
    expect(html).toContain('详情')
    expect(html).toContain('data-node-id="a"')
    expect(html).toContain('data-status="running"')
    // status text remains visible in the row
    expect(html).toContain('进行中')
    expect(html).toContain('待审核')
  })

  it('renders the card status menu with preserved classes and frozen note', () => {
    const html = renderToStaticMarkup(
      React.createElement(NodeStatusMenu, {
        nodeId: 'a',
        status: 'running',
        frozen: false,
        kind: 'step',
        onQuickStatus() {},
        onGateDecision() {},
      }),
    )
    expect(html).toContain('cc-status-wrap')
    expect(html).toContain('cc-status-pill cc-status-pill-btn')
    expect(html).toContain('aria-haspopup="listbox"')
    expect(html).not.toContain('cc-list-status-btn')
  })
})
