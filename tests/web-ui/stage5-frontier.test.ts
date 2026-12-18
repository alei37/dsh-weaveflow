/**
 * Stage 3.1 — current push frontier: filter semantics, card `next_action`
 * strip, attention popover frontier action and review labels.
 */
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { ReactFlowProvider } from '@xyflow/react'
import type {
  BoardSnapshot,
  GraphEdge,
  GroupLayout,
  NodeSummary,
  SessionInfo,
} from '@dsh-weaveflow/core/protocol'
import {
  FRONTIER_STATUSES,
  STATUS_FILTERS,
  filterCounts,
  frontierFocusTarget,
  isFrontierNode,
  nodeNextAction,
  statusFilterMatch,
} from '../../packages/web-ui/src/collab'
import {
  attentionActions,
  menuFilterOptions,
  moreMenuIndicators,
  statusFilterLabel,
} from '../../packages/web-ui/src/topbar-model'
import { buildAttentionSummary } from '../../packages/web-ui/src/attention'
import { AttentionPopover } from '../../packages/web-ui/src/AttentionPopover'
import { CardNode } from '../../packages/web-ui/src/nodes'
import { CSS as STYLE_CSS } from '../../packages/web-ui/src/styles'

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

function edge(id: string, from: string, to: string, edgeType: GraphEdge['edge_type'] = 'normal'): GraphEdge {
  return { id, from, to, edge_type: edgeType }
}

function snapshot(nodes: NodeSummary[], edges: GraphEdge[] = []): BoardSnapshot {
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
      edges,
    },
    graph_error: null,
    nodes,
    edges,
    layout: { schema_version: 1, rev: 1, groups: [], nodes: {}, notes: [] },
    proposals: [],
    previews: [],
    alerts: [],
    acl_mode: 'open',
    board_links: {},
    my_roles: [],
    my_capabilities: ['read', 'topology.write', 'layout.write'],
    server_time: 1,
  }
}

function frontierSnapshot(): BoardSnapshot {
  const nodes = [
    summary('done', { status: 'done', title: 'Done stage' }),
    summary('gate', { kind: 'gate', status: 'waiting_review', title: 'Gate', gate_mode: 'human' }),
    summary('ready', { status: 'ready', title: 'Ready stage' }),
    summary('run', { status: 'running', title: 'Running stage' }),
    summary('pend', { status: 'pending', title: 'Far pending' }),
    summary('blocked', { status: 'blocked', title: 'Blocked stage' }),
    summary('failed', { status: 'failed', title: 'Failed stage' }),
  ]
  const edges = [
    edge('e-done-gate', 'done', 'gate'),
    edge('e-pend-pend', 'pend', 'pend'),
    edge('e-done-pend', 'done', 'pend'),
    edge('e-gate-run', 'gate', 'run'),
    edge('e-ready-blocked', 'ready', 'blocked'),
  ]
  return snapshot(nodes, edges)
}

/* ------------------------------------------------------------------ */
/* 1. frontier filter                                                   */
/* ------------------------------------------------------------------ */

describe('frontier status filter', () => {
  it('registers 「当前前沿」 right after 全部 with the mandated wording', () => {
    expect(STATUS_FILTERS.map((filter) => filter.id).slice(0, 2)).toEqual(['all', 'frontier'])
    const frontier = STATUS_FILTERS.find((filter) => filter.id === 'frontier')!
    expect(frontier.label).toBe('当前前沿')
    expect(frontier.title).toContain('直接上游连线')
    expect(frontier.title).toContain('淡化已完成与远期待开始节点')
    expect(statusFilterLabel('frontier')).toBe('当前前沿')
  })

  it('keeps ready / running / waiting_review / blocked / failed nodes', () => {
    expect([...FRONTIER_STATUSES]).toEqual(['ready', 'running', 'waiting_review', 'blocked', 'failed'])
    const match = statusFilterMatch(frontierSnapshot(), 'frontier')
    expect(match.filter).toBe('frontier')
    expect(match.active).toBe(true)
    expect([...match.nodeIds].sort()).toEqual(['blocked', 'failed', 'gate', 'ready', 'run'])
    expect(match.nodeIds.has('done')).toBe(false)
    expect(match.nodeIds.has('pend')).toBe(false)
  })

  it('keeps only direct upstream edges whose target is on the frontier', () => {
    const match = statusFilterMatch(frontierSnapshot(), 'frontier')
    // done → gate and gate → run and ready → blocked are upstream into the
    // frontier; pending → pending and done → pending are not.
    expect([...match.edgeIds].sort()).toEqual(['e-done-gate', 'e-gate-run', 'e-ready-blocked'])
    expect(match.edgeIds.has('e-pend-pend')).toBe(false)
    expect(match.edgeIds.has('e-done-pend')).toBe(false)
  })

  it('counts and menu helpers pick the frontier filter up automatically', () => {
    const counts = filterCounts(frontierSnapshot())
    expect(counts.frontier).toBe(5)
    expect(counts.all).toBe(7)
    expect(counts.active).toBe(2)
    expect(menuFilterOptions().map((option) => option.id)).toEqual(STATUS_FILTERS.map((filter) => filter.id))
    expect(menuFilterOptions().find((option) => option.id === 'frontier')?.label).toBe('当前前沿')
    expect(moreMenuIndicators('frontier', 0)).toEqual({ filterActive: true, attentionActive: false, dot: true })
  })

  it('handles empty and missing snapshots', () => {
    const empty = statusFilterMatch(null, 'frontier')
    expect(empty.active).toBe(true)
    expect(empty.nodeIds.size).toBe(0)
    expect(empty.edgeIds.size).toBe(0)
    const blank = statusFilterMatch(snapshot([]), 'frontier')
    expect(blank.nodeIds.size).toBe(0)
    expect(filterCounts(null)).toEqual({ all: 0, frontier: 0, active: 0, review: 0, issues: 0, proposals: 0 })
    expect(frontierFocusTarget(null)).toBeNull()
  })

  it('focuses the first frontier node in snapshot order', () => {
    expect(frontierFocusTarget(frontierSnapshot())).toBe('gate')
    expect(isFrontierNode({ status: 'done' })).toBe(false)
    expect(isFrontierNode({ status: 'running' })).toBe(true)
    expect(frontierFocusTarget(snapshot([summary('a', { status: 'done' }), summary('b', { status: 'pending' })]))).toBeNull()
  })
})

/* ------------------------------------------------------------------ */
/* 2. card next_action strip                                            */
/* ------------------------------------------------------------------ */

function cardActions() {
  return {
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
    quickSetStatus() {},
    quickGateDecision() {},
    beginInteraction() {},
    endInteraction() {},
  }
}

function cardHtml(node: NodeSummary, extra: { reason?: unknown; alertCount?: number } = {}): string {
  const props = {
    id: `n:${node.id}`,
    type: 'card',
    selected: false,
    isConnectable: true,
    zIndex: 0,
    positionAbsoluteX: 0,
    positionAbsoluteY: 0,
    dragging: false,
    draggable: true,
    selectable: true,
    deletable: true,
    data: {
      kind: 'card',
      nodeId: node.id,
      node,
      width: 280,
      height: 138,
      showThumbs: false,
      lens: 'status',
      color: null,
      ownerColor: '#4f7cff',
      ownerLabel: '',
      workspaceKey: '',
      running: node.status === 'running',
      alertCount: extra.alertCount ?? 0,
      reason: extra.reason ?? null,
      actions: cardActions(),
    },
  }
  return renderToStaticMarkup(
    React.createElement(ReactFlowProvider, null, React.createElement(CardNode, props as never)),
  )
}

describe('card next_action strip', () => {
  it('only surfaces next_action for ready / running nodes', () => {
    expect(nodeNextAction({ status: 'ready', next_action: '补充验收用例' })).toBe('补充验收用例')
    expect(nodeNextAction({ status: 'running', next_action: '  等待  上游  ' })).toBe('等待 上游')
    expect(nodeNextAction({ status: 'done', next_action: '不要显示' })).toBeNull()
    expect(nodeNextAction({ status: 'pending', next_action: '不要显示' })).toBeNull()
    expect(nodeNextAction({ status: 'waiting_review', next_action: '不要显示' })).toBeNull()
    expect(nodeNextAction({ status: 'blocked', next_action: '不要显示' })).toBeNull()
    expect(nodeNextAction({ status: 'failed', next_action: '不要显示' })).toBeNull()
    expect(nodeNextAction({ status: 'ready', next_action: '   ' })).toBeNull()
    expect(nodeNextAction({ status: 'ready', next_action: null })).toBeNull()
  })

  it('renders one info line for ready and running cards', () => {
    const html = cardHtml(summary('a', { status: 'ready', next_action: '补充回归测试并回填摘要' }))
    expect(html).toContain('data-next-action="1"')
    expect(html).toContain('cc-card-next')
    expect(html).toContain('cc-card-has-next')
    expect(html).toContain('补充回归测试并回填摘要')
    expect(html).toContain('title="补充回归测试并回填摘要"')

    const running = cardHtml(summary('b', { status: 'running', next_action: '等待上游产出' }))
    expect(running).toContain('data-next-action="1"')
    expect(running).toContain('等待上游产出')
  })

  it('hides the strip for done, blocked and empty next_action', () => {
    expect(cardHtml(summary('c', { status: 'done', next_action: '完成后提醒' }))).not.toContain('cc-card-next')
    expect(cardHtml(summary('d', { status: 'blocked', next_action: '修复构建' }))).not.toContain('cc-card-next')
    expect(cardHtml(summary('e', { status: 'ready', next_action: '   ' }))).not.toContain('cc-card-next')
    expect(cardHtml(summary('f', { status: 'ready' }))).not.toContain('data-next-action')
  })

  it('keeps the blocked reason bar (same slot, danger tone) instead of the strip', () => {
    const html = cardHtml(summary('g', { status: 'blocked', blocker_reason: '等待上游产出' }))
    expect(html).toContain('cc-card-reason')
    expect(html).toContain('cc-card-reason-danger')
    expect(html).toContain('等待上游产出')
    expect(html).not.toContain('data-next-action')
  })

  it('hides the strip in far-zoom LOD exactly like the reason bar', () => {
    expect(STYLE_CSS).toContain('.cc-flow-wrap.cc-flow-lod-far .cc-card-next')
    expect(STYLE_CSS).toContain('.cc-flow-wrap.cc-flow-lod-far .cc-card-reason')
    const rule = STYLE_CSS.slice(STYLE_CSS.indexOf('.cc-flow-wrap.cc-flow-lod-far .cc-card-next'))
    expect(rule.slice(0, 80)).toContain('display: none')
  })
})

/* ------------------------------------------------------------------ */
/* 3. attention popover footer + review labels                          */
/* ------------------------------------------------------------------ */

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
]

describe('attention popover frontier action', () => {
  const baseSnap = frontierSnapshot()
  const snap: BoardSnapshot = {
    ...baseSnap,
    nodes: [...baseSnap.nodes, summary('step-review', { status: 'waiting_review', title: 'Review step' })],
  }
  const attention = buildAttentionSummary(snap)
  const basePopoverProps = {
    attention,
    sessions,
    hasSnapshot: true,
    defaultProposalsTab: 'proposals' as const,
    primaryNodeId: 'blocked',
    onClose() {},
    onOpenProposals() {},
    onLocateNode() {},
    onOpenPreview() {},
    onFocusFrontier() {},
  }

  it('offers 聚焦当前前沿 next to the existing footer actions', () => {
    const actions = attentionActions({ hasSnapshot: true, hasPrimaryNode: true })
    expect(actions.map((action) => action.id)).toEqual(['all', 'locate-issue', 'frontier'])
    expect(actions.find((action) => action.id === 'frontier')?.label).toBe('聚焦当前前沿')
    expect(attentionActions({ hasSnapshot: false, hasPrimaryNode: false }).every((action) => action.disabled)).toBe(true)
  })

  it('renders the third footer action and the review labels', () => {
    const html = renderToStaticMarkup(React.createElement(AttentionPopover, basePopoverProps))
    expect(html).toContain('class="cc-attention-pop"')
    expect(html).toContain('data-action="all"')
    expect(html).toContain('data-action="locate-issue"')
    expect(html).toContain('data-action="frontier"')
    expect(html).toContain('聚焦当前前沿')
    expect(html).toContain('cc-attention-action-frontier')
    // gates and plain waiting_review nodes both render, with distinct meta text
    expect(html).toContain('审批门：人工审批')
    expect(html).toContain('待评审')
    expect(html).toContain('节点待评审（步骤）')
    expect(html).toContain('cc-attention-review')
  })

  it('disables the frontier action without a snapshot and locate without a target', () => {
    const html = renderToStaticMarkup(
      React.createElement(AttentionPopover, {
        ...basePopoverProps,
        hasSnapshot: false,
        primaryNodeId: null,
      }),
    )
    expect(html).toMatch(/data-action="frontier"[^>]*disabled=""/)
    expect(html).toMatch(/data-action="locate-issue"[^>]*disabled=""/)
  })
})