/**
 * Stage 3 — topbar information architecture, attention aggregation, group
 * progress, dependency focus hint and the ghost-edge handle fix.
 */
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type {
  BoardListing,
  BoardSnapshot,
  GraphEdge,
  GraphNode,
  GroupLayout,
  NodeSummary,
  Preview,
  ProposalSummary,
} from '@dsh-weaveflow/core/protocol'
import {
  ATTENTION_EMPTY_TEXT,
  attentionGateModeLabel,
  attentionIssueReason,
  attentionReviewLabel,
  buildAttentionSummary,
} from '../../packages/web-ui/src/attention'
import { dependencyChain } from '../../packages/web-ui/src/collab'
import { dependencyFocusHint } from '../../packages/web-ui/src/focus-hint'
import {
  clampGroupPercent,
  groupOrdinal,
  groupProgressLabel,
  groupProgressPercent,
} from '../../packages/web-ui/src/group-progress'
import {
  connectionMeta,
  moreMenuIndicators,
  progressBreakdown,
  progressPercent,
  progressText,
  statusFilterLabel,
} from '../../packages/web-ui/src/topbar-model'
import {
  EDGE_PREFIX,
  GROUP_PREFIX,
  NODE_PREFIX,
  buildFlowElements,
  buildGhostElements,
  type FlowActions,
} from '../../packages/web-ui/src/flow'
import { CanvasTopbar } from '../../packages/web-ui/src/CanvasTopbar'
import { DependencyFocusHint } from '../../packages/web-ui/src/DependencyFocusHint'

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

function proposal(id: string, over: Partial<ProposalSummary> = {}): ProposalSummary {
  return {
    id,
    board_id: 'board-1',
    session_id: 's1',
    session_title: `会话 ${id}`,
    created_at: '2026-01-01T00:00:00Z',
    reason: `原因 ${id}`,
    status: 'pending',
    op_count: 1,
    summary: `摘要 ${id}`,
    ...over,
  }
}

function preview(id: string, over: Partial<Preview> = {}): Preview {
  return {
    id,
    ticket_id: `t-${id}`,
    board_id: 'board-1',
    session_id: 's1',
    created_at: '2026-01-01T00:00:00Z',
    description: `预览 ${id}`,
    files: [],
    before_rev: 1,
    status: 'pending',
    ...over,
  }
}

function snapshot(over: Partial<BoardSnapshot> = {}): BoardSnapshot {
  const graphNodes: GraphNode[] = [
    { id: 'a', kind: 'step', title: 'Step A' },
    { id: 'b', kind: 'gate', title: 'Gate B', gate_mode: 'human' },
  ]
  const graphEdges: GraphEdge[] = []
  const groups: GroupLayout[] = []
  const base: BoardSnapshot = {
    workspaceKey: '/ws',
    board: { id: 'board-1', title: '画板一', path: 'workflows/board-1/BOARD.md', pinned: false, archived: false },
    rev: 3,
    paused: false,
    graph: { schema_version: 1, board_id: 'board-1', paused: false, nodes: graphNodes, edges: graphEdges },
    graph_error: null,
    nodes: [summary('a', { status: 'done' }), summary('b', { kind: 'gate', status: 'waiting_review' })],
    edges: graphEdges,
    layout: {
      schema_version: 1,
      rev: 1,
      groups,
      nodes: {
        a: { x: 0, y: 0, width: 280, height: 138 },
        b: { x: 320, y: 0, width: 280, height: 150 },
      },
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
    ...over,
  }
  return base
}

function stripHtml(html: string): string {
  return html.replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]+>/g, '')
}

/* ------------------------------------------------------------------ */
/* 1. attention.ts — 需我处理 aggregation                             */
/* ------------------------------------------------------------------ */

describe('attention summary', () => {
  it('returns an empty summary for a missing snapshot', () => {
    for (const value of [null, undefined]) {
      const empty = buildAttentionSummary(value)
      expect(empty.gates).toEqual([])
      expect(empty.issues).toEqual([])
      expect(empty.proposals).toEqual([])
      expect(empty.previews).toEqual([])
      expect(empty.counts).toEqual({ gates: 0, issues: 0, proposals: 0, previews: 0, total: 0 })
      expect(empty.total).toBe(0)
    }
  })

  it('aggregates every waiting_review node (gates and plain nodes) plus blocked/failed nodes', () => {
    const snap = snapshot({
      nodes: [
        summary('n1', { status: 'done' }),
        summary('blocked-b', { title: '阻塞 B', status: 'blocked', blocker_reason: '等待  上游\n产出' }),
        summary('gate-1', { kind: 'gate', status: 'waiting_review', gate_mode: 'role:reviewer' }),
        summary('failed-c', { title: '失败 C', status: 'failed', next_action: '重试构建' }),
        summary('gate-2', { kind: 'gate', status: 'waiting_review', gate_mode: 'human' }),
        summary('step-review', { kind: 'step', status: 'waiting_review' }),
        summary('gate-done', { kind: 'gate', status: 'done' }),
      ],
    })
    const out = buildAttentionSummary(snap)
    expect(out.gates.map((node) => node.id)).toEqual(['gate-1', 'gate-2', 'step-review'])
    expect(out.issues.map((node) => node.id)).toEqual(['blocked-b', 'failed-c'])
    expect(out.counts).toEqual({ gates: 3, issues: 2, proposals: 0, previews: 0, total: 5 })
    expect(out.total).toBe(5)
    // helpers used by the popover rows
    expect(attentionGateModeLabel('human')).toBe('人工审批')
    expect(attentionGateModeLabel(undefined)).toBe('人工审批')
    expect(attentionGateModeLabel('role:reviewer')).toBe('@reviewer 审批')
    expect(attentionGateModeLabel('custom-mode')).toBe('custom-mode')
    expect(attentionReviewLabel(out.gates[0])).toBe('审批门：@reviewer 审批')
    expect(attentionReviewLabel(out.gates[2])).toBe('节点待评审（步骤）')
    expect(out.issues[0] && attentionIssueReason(out.issues[0])).toBe('等待 上游 产出')
    expect(out.issues[1] && attentionIssueReason(out.issues[1])).toBe('重试构建')
  })

  it('keeps only pending proposals/previews on this board, newest first', () => {
    const snap = snapshot({
      proposals: [
        proposal('old', { created_at: '2026-01-01T00:00:00Z' }),
        proposal('new', { created_at: '2026-01-03T00:00:00Z' }),
        proposal('mid', { created_at: '2026-01-02T00:00:00Z' }),
        proposal('approved', { status: 'approved', created_at: '2026-01-09T00:00:00Z' }),
        proposal('other-board', { board_id: 'board-2', created_at: '2026-01-09T00:00:00Z' }),
      ],
      previews: [
        preview('p-old', { created_at: '2026-01-01T00:00:00Z' }),
        preview('p-new', { created_at: '2026-01-05T00:00:00Z' }),
        preview('p-rejected', { status: 'rejected', created_at: '2026-01-06T00:00:00Z' }),
        preview('p-other', { board_id: 'board-2', created_at: '2026-01-07T00:00:00Z' }),
      ],
    })
    const out = buildAttentionSummary(snap)
    expect(out.proposals.map((item) => item.id)).toEqual(['new', 'mid', 'old'])
    expect(out.previews.map((item) => item.id)).toEqual(['p-new', 'p-old'])
    expect(out.counts).toEqual({ gates: 1, issues: 0, proposals: 3, previews: 2, total: 6 })
    expect(out.total).toBe(6)
    expect(ATTENTION_EMPTY_TEXT).toBe('当前没有需要你处理的事项')
  })

  it('reports zero total when nothing needs attention', () => {
    const snap = snapshot({
      nodes: [summary('a', { status: 'done' }), summary('b', { status: 'running' })],
    })
    const out = buildAttentionSummary(snap)
    expect(out.total).toBe(0)
    expect(out.counts.total).toBe(0)
    expect(out.gates).toEqual([])
    expect(out.issues).toEqual([])
  })
})

/* ------------------------------------------------------------------ */
/* 2. focus-hint.ts — dependency focus hint                            */
/* ------------------------------------------------------------------ */

describe('dependencyFocusHint', () => {
  it('returns null without a chain or with zero related nodes', () => {
    expect(dependencyFocusHint(null)).toBeNull()
    expect(dependencyFocusHint(undefined)).toBeNull()
    expect(dependencyFocusHint({ upstream: new Set(), downstream: new Set() })).toBeNull()
  })

  it('formats the exact hint text with upstream/downstream counts', () => {
    expect(dependencyFocusHint({ upstream: new Set(['a', 'b']), downstream: new Set(['c', 'd', 'e']) })).toBe(
      '聚焦依赖链：2 上游 · 3 下游 · Esc 退出',
    )
    expect(dependencyFocusHint({ upstream: new Set(), downstream: new Set(['c']) })).toBe(
      '聚焦依赖链：0 上游 · 1 下游 · Esc 退出',
    )
    expect(dependencyFocusHint({ upstream: new Set(['a']), downstream: new Set() })).toBe(
      '聚焦依赖链：1 上游 · 0 下游 · Esc 退出',
    )
  })

  it('works with the real dependencyChain closure', () => {
    const snap = snapshot({
      nodes: [summary('a'), summary('b'), summary('c'), summary('d')],
      edges: [
        { id: 'e1', from: 'a', to: 'b', edge_type: 'normal' },
        { id: 'e2', from: 'b', to: 'c', edge_type: 'normal' },
      ],
    })
    const focusB = dependencyChain(snap, 'b')!
    expect(dependencyFocusHint(focusB)).toBe('聚焦依赖链：1 上游 · 1 下游 · Esc 退出')
    const focusA = dependencyChain(snap, 'a')!
    expect(dependencyFocusHint(focusA)).toBe('聚焦依赖链：0 上游 · 2 下游 · Esc 退出')
    const isolated = dependencyChain(snap, 'd')!
    expect(isolated.upstream.size + isolated.downstream.size).toBe(0)
    expect(dependencyFocusHint(isolated)).toBeNull()
    expect(dependencyFocusHint(dependencyChain(snap, 'missing'))).toBeNull()
  })

  it('renders the hint component with data attributes and exact visible text', () => {
    const html = renderToStaticMarkup(
      React.createElement(DependencyFocusHint, {
        chain: { upstream: new Set(['a', 'b']), downstream: new Set(['c', 'd', 'e']) },
        onExit() {},
      }),
    )
    expect(html).toContain('class="cc-focus-hint"')
    expect(html).toContain('data-upstream="2"')
    expect(html).toContain('data-downstream="3"')
    expect(html).toContain('class="cc-focus-hint-exit"')
    expect(stripHtml(html).trim()).toBe('聚焦依赖链：2 上游 · 3 下游 · Esc 退出')
    // Hidden when the chain has no related nodes.
    expect(
      renderToStaticMarkup(
        React.createElement(DependencyFocusHint, {
          chain: { upstream: new Set(), downstream: new Set() },
          onExit() {},
        }),
      ),
    ).toBe('')
  })
})

/* ------------------------------------------------------------------ */
/* 3. group-progress.ts + group order from flow.ts                     */
/* ------------------------------------------------------------------ */

describe('group progress helpers', () => {
  it('computes clamped percentages (0 members, full, overflow, invalid)', () => {
    expect(groupProgressPercent(0, 0)).toBe(0)
    expect(groupProgressPercent(3, 0)).toBe(0)
    expect(groupProgressPercent(0, 4)).toBe(0)
    expect(groupProgressPercent(2, 4)).toBe(50)
    expect(groupProgressPercent(4, 4)).toBe(100)
    expect(groupProgressPercent(5, 4)).toBe(100)
    expect(groupProgressPercent(150, 100)).toBe(100)
    expect(groupProgressPercent(-2, 4)).toBe(0)
    expect(groupProgressPercent(Number.NaN, 4)).toBe(0)
    expect(groupProgressPercent(1, Number.NaN)).toBe(0)
    expect(clampGroupPercent(-5)).toBe(0)
    expect(clampGroupPercent(105)).toBe(100)
    expect(clampGroupPercent(Number.POSITIVE_INFINITY)).toBe(0)
  })

  it('formats two-digit ordinals with safe fallbacks', () => {
    expect(groupOrdinal(0)).toBe('01')
    expect(groupOrdinal(1)).toBe('02')
    expect(groupOrdinal(9)).toBe('10')
    expect(groupOrdinal(99)).toBe('100')
    expect(groupOrdinal(-1)).toBe('01')
    expect(groupOrdinal(Number.NaN)).toBe('01')
    expect(groupOrdinal(undefined)).toBe('01')
    expect(groupOrdinal(null)).toBe('01')
  })

  it('builds an accessible progress label and clamps done to total', () => {
    expect(groupProgressLabel(0, 0)).toBe('0/0 已完成')
    expect(groupProgressLabel(2, 5)).toBe('2/5 已完成')
    expect(groupProgressLabel(7, 5)).toBe('5/5 已完成')
    expect(groupProgressLabel(-1, 5)).toBe('0/5 已完成')
  })

  it('passes layout.groups order into group node data (not x-sorted laneIndex)', () => {
    const snap = snapshot({
      nodes: [summary('a', { status: 'done', group_id: 'g-late' }), summary('b', { group_id: 'g-late' })],
      layout: {
        schema_version: 1,
        rev: 1,
        groups: [
          { id: 'g-late', label: '后阶段', x: 700, y: 80, width: 500, height: 320 },
          { id: 'g-early', label: '前阶段', x: 100, y: 80, width: 500, height: 320 },
        ],
        nodes: {
          a: { x: 720, y: 120, width: 280, height: 138, group_id: 'g-late' },
          b: { x: 1020, y: 120, width: 280, height: 138, group_id: 'g-late' },
        },
        notes: [],
      },
    })
    const built = buildFlowElements(snap, { showThumbs: true, lens: 'status', actions })
    const late = built.nodes.find((node) => node.id === `${GROUP_PREFIX}g-late`)!
    const early = built.nodes.find((node) => node.id === `${GROUP_PREFIX}g-early`)!
    const lateData = late.data as unknown as { order: number; laneIndex: number; memberCount: number; doneCount: number }
    const earlyData = early.data as unknown as { order: number; laneIndex: number; memberCount: number; doneCount: number }
    expect(lateData.order).toBe(0)
    expect(earlyData.order).toBe(1)
    expect(earlyData.laneIndex).toBe(0)
    expect(lateData.laneIndex).toBe(1)
    expect(lateData.memberCount).toBe(2)
    expect(lateData.doneCount).toBe(1)
  })
})

/* ------------------------------------------------------------------ */
/* 4. topbar-model.ts                                                  */
/* ------------------------------------------------------------------ */

describe('topbar model helpers', () => {
  it('maps connection states to labels/titles', () => {
    expect(connectionMeta('online')).toEqual({ label: '实时同步', title: '已通过 SSE 与画板服务保持实时同步' })
    expect(connectionMeta('connecting')).toEqual({ label: '连接中…', title: '正在建立实时连接…' })
    expect(connectionMeta('reconnecting')).toEqual({ label: '重连中…', title: '实时连接断开，正在自动重连…' })
    expect(connectionMeta('idle')).toEqual({ label: '离线', title: '尚未连接实时通道' })
  })

  it('formats compact progress text and percent', () => {
    expect(progressText(2, 4)).toBe('2/4')
    expect(progressText(-1, 2)).toBe('0/2')
    expect(progressText(Number.NaN, 2)).toBe('0/2')
    expect(progressPercent(0, 0)).toBe(0)
    expect(progressPercent(1, 2)).toBe(50)
    expect(progressPercent(3, 2)).toBe(100)
    expect(progressPercent(1, 3)).toBe(33)
    expect(progressPercent(-1, 2)).toBe(0)
  })

  it('builds the detailed progress breakdown title', () => {
    const progress = {
      total: 7,
      done: 2,
      percent: 29,
      counts: { pending: 1, ready: 1, running: 1, waiting_review: 1, blocked: 0, done: 2, failed: 1 },
    }
    expect(progressBreakdown(progress)).toBe(
      '完成 2/7 · 待开始 1 · 可执行 1 · 进行中 1 · 待审批 1 · 阻塞 0 · 失败 1',
    )
    expect(progressBreakdown(null)).toBe('')
  })

  it('reports filter labels and indicator flags', () => {
    expect(statusFilterLabel('all')).toBe('全部')
    expect(statusFilterLabel('issues')).toBe('阻塞与异常')
    expect(statusFilterLabel('proposals')).toBe('待处理提议')
    expect(moreMenuIndicators('all', 0)).toEqual({ filterActive: false, attentionActive: false, dot: false })
    expect(moreMenuIndicators('all', 3)).toEqual({ filterActive: false, attentionActive: true, dot: false })
    expect(moreMenuIndicators('review', 0)).toEqual({ filterActive: true, attentionActive: false, dot: true })
    expect(moreMenuIndicators('review', 2)).toEqual({ filterActive: true, attentionActive: true, dot: true })
  })
})

/* ------------------------------------------------------------------ */
/* 5. Ghost edges use handles that exist on real/ghost nodes           */
/* ------------------------------------------------------------------ */

describe('ghost preview edges (Stage 2 fix)', () => {
  it('uses real side ports for real cards and in/out for ghost cards', () => {
    const base = snapshot({
      nodes: [summary('a', { status: 'done' }), summary('b')],
      graph: {
        schema_version: 1,
        board_id: 'board-1',
        paused: false,
        nodes: [
          { id: 'a', kind: 'step', title: 'A' },
          { id: 'b', kind: 'step', title: 'B' },
        ],
        edges: [],
      },
      edges: [],
    })
    const ghostPreview: Preview = {
      id: 'pv1',
      ticket_id: 't1',
      board_id: 'board-1',
      session_id: 's1',
      created_at: '2026-01-01T00:00:00Z',
      files: [],
      before_rev: 1,
      status: 'pending',
      visual: {
        graph: {
          schema_version: 1,
          board_id: 'board-1',
          paused: false,
          nodes: [
            { id: 'a', kind: 'step', title: 'A' },
            { id: 'b', kind: 'step', title: 'B' },
            { id: 'x', kind: 'step', title: 'New X' },
          ],
          edges: [
            // real -> ghost
            { id: 'e-real-ghost', from: 'b', to: 'x', edge_type: 'normal' },
            // ghost -> real
            { id: 'e-ghost-real', from: 'x', to: 'a', edge_type: 'conditional' },
            // ghost -> ghost
            { id: 'e-ghost-ghost', from: 'x', to: 'x', edge_type: 'normal' },
            // real -> real
            { id: 'e-real-real', from: 'a', to: 'b', edge_type: 'normal' },
          ],
        },
        changed: { node_ids: ['x'], edge_ids: ['e-real-ghost', 'e-ghost-real', 'e-ghost-ghost', 'e-real-real'] },
      },
    }
    const ghost = buildGhostElements(base, ghostPreview)
    const edge = (id: string) => ghost.edges.find((item) => item.id === `ghost:${EDGE_PREFIX}${id}`)!
    const realToGhost = edge('e-real-ghost')
    expect(realToGhost.source).toBe(`n:b`)
    expect(realToGhost.target).toBe(`ghost:${NODE_PREFIX}x`)
    expect(realToGhost.sourceHandle).toBe('right')
    expect(realToGhost.targetHandle).toBe('in')

    const ghostToReal = edge('e-ghost-real')
    expect(ghostToReal.source).toBe(`ghost:${NODE_PREFIX}x`)
    expect(ghostToReal.target).toBe(`n:a`)
    expect(ghostToReal.sourceHandle).toBe('out')
    expect(ghostToReal.targetHandle).toBe('left')

    const ghostToGhost = edge('e-ghost-ghost')
    expect(ghostToGhost.sourceHandle).toBe('out')
    expect(ghostToGhost.targetHandle).toBe('in')

    const realToReal = edge('e-real-real')
    expect(realToReal.sourceHandle).toBe('right')
    expect(realToReal.targetHandle).toBe('left')
  })
})

/* ------------------------------------------------------------------ */
/* 6. CanvasTopbar render smoke (resident controls, no legacy row)     */
/* ------------------------------------------------------------------ */

describe('CanvasTopbar render', () => {
  const boards: BoardListing[] = [
    {
      id: 'board-1',
      title: '画板一',
      path: 'workflows/board-1/BOARD.md',
      pinned: false,
      archived: false,
      node_count: 2,
      done_count: 1,
      paused: false,
    },
  ]
  const snap = snapshot()
  const props = {
    boards,
    activeBoardId: 'board-1',
    activeBoard: boards[0]!,
    snap,
    progress: {
      total: 2,
      done: 1,
      percent: 50,
      counts: { pending: 0, ready: 0, running: 0, waiting_review: 1, blocked: 0, done: 1, failed: 0 },
    },
    attention: buildAttentionSummary(snap),
    phases: [{ id: 'g1', label: '阶段一', x: 0, y: 0, width: 500, height: 300, done: 1, count: 2, lane: 0 }],
    sessions: [],
    viewMode: 'canvas' as const,
    lens: 'status' as const,
    showThumbs: true,
    connection: 'online' as const,
    syncing: false,
    syncError: null,
    statusFilter: 'all' as const,
    filterCounts: { all: 2, frontier: 1, active: 0, review: 1, issues: 0, proposals: 0 },
    defaultProposalsTab: 'proposals' as const,
    searchOpen: false,
    activityOpen: false,
    proposalsOpen: false,
    onSwitchView() {},
    onSetLens() {},
    onToggleThumbs() {},
    onTogglePaused() {},
    onRefresh() {},
    onOpenSettings() {},
    onUndo() {},
    onRedo() {},
    onOpenSearch() {},
    onToggleActivity() {},
    onSetStatusFilter() {},
    onFocusPhase() {},
    onSelectBoard() {},
    onCreateBoard() {},
    onRenameBoard() {},
    onTogglePin() {},
    onToggleArchive() {},
    onDeleteBoard() {},
    onOpenProposals() {},
    onOpenPreview() {},
    onLocateNode() {},
  }

  it('renders only the four resident controls and keeps secondary controls out of the row', () => {
    const html = renderToStaticMarkup(React.createElement(CanvasTopbar, props))
    // 1) board switch + compact progress badge with tiny track
    expect(html).toContain('class="cc-board-select"')
    expect(html).toContain('class="cc-board-select-count"')
    expect(html).toContain('class="cc-board-select-count-text">1/2<')
    expect(html).toContain('class="cc-board-select-count-track"')
    expect(html).toContain('width:50%')
    // 2) view toggle
    expect(html).toContain('class="cc-view-toggle"')
    expect(html).toContain('cc-view-toggle-btn')
    // 3) attention button + badge
    expect(html).toContain('aria-label="需我处理"')
    expect(html).toContain('class="cc-attention-btn cc-attention-btn-pending"')
    expect(html).toContain('class="cc-attention-count"')
    expect(html).toContain('data-attention-total="1"')
    // 4) more menu button
    expect(html).toContain('class="cc-top-btn cc-top-icon cc-more-btn"')
    expect(html).toContain('aria-label="更多画布操作"')
    expect(html).toContain('aria-haspopup="menu"')

    // Legacy always-visible rows/buttons are gone (menus/popovers are closed).
    expect(html).not.toContain('cc-top-progress')
    expect(html).not.toContain('cc-phase-strip')
    expect(html).not.toContain('cc-top-filters')
    expect(html).not.toContain('cc-filter-btn')
    expect(html).not.toContain('cc-search-btn')
    expect(html).not.toContain('cc-activity-btn')
    expect(html).not.toContain('cc-top-pending')
    expect(html).not.toContain('cc-top-more')
    expect(html).not.toContain('cc-topbar-menu')
    expect(html).not.toContain('cc-attention-pop')
    expect(html).not.toContain('cc-lens')
    expect(html).not.toContain('cc-connection')
    // The topbar left side only hosts the board switch.
    const left = html.slice(html.indexOf('cc-topbar-left'), html.indexOf('cc-topbar-right'))
    expect(left.match(/<button/g)?.length).toBe(1)
  })
})
