/**
 * Stage 3.1 — 统一「协同待办 / 回放条」(catch-up bar).
 *
 * Pure ordering / counts / labels / navigation / collapsed persistence / gate
 * payload helpers plus the SSR markup of the bar. No jsdom: the interactions
 * are covered by the pure model, the markup by `renderToStaticMarkup`.
 */
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type {
  BoardSnapshot,
  GraphEdge,
  NodeSummary,
  Preview,
  ProposalSummary,
} from '@dsh-weaveflow/core/protocol'
import {
  buildCatchUp,
  buildCatchUpGateOp,
  catchUpBreakdownText,
  catchUpCounts,
  catchUpItemAt,
  catchUpKindLabel,
  catchUpSummaryText,
  CATCHUP_KINDS,
  CATCHUP_AUTO_COLLAPSE_THRESHOLD,
  defaultCatchUpCollapsed,
  CATCHUP_COLLAPSED_STORAGE_KEY,
  loadCatchUpCollapsed,
  nextCatchUpIndex,
  parseCatchUpCollapsed,
  resolveCatchUpItem,
  saveCatchUpCollapsed,
  serializeCatchUpCollapsed,
  type CatchUpStorage,
} from '../../packages/web-ui/src/catchup'
import {
  createRecentChanges,
  formatRecentChange,
  latestEntryFor,
  markNodesRead,
  recordExternalChanges,
  unreadNodeIds,
} from '../../packages/web-ui/src/recent-changes'
import { CatchUpBar } from '../../packages/web-ui/src/CatchUpBar'

/* ------------------------------ fixtures ------------------------------ */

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

function proposal(id: string, over: Partial<ProposalSummary> = {}): ProposalSummary {
  return {
    id,
    board_id: 'board-1',
    session_id: 's-ai',
    session_title: 'AI 规划会话',
    created_at: '2026-12-18T10:00:00.000Z',
    reason: '新增一个验收门',
    requested_scope: 'node:gate',
    status: 'pending',
    op_count: 2,
    summary: '补充验收门并连线',
    ...over,
  }
}

function snapshot(
  nodes: NodeSummary[],
  options: {
    edges?: GraphEdge[]
    proposals?: ProposalSummary[]
    previews?: Preview[]
    notes?: { id: string; text: string }[]
  } = {},
): BoardSnapshot {
  const edges = options.edges ?? []
  return {
    workspaceKey: '/ws',
    board: { id: 'board-1', title: 'Board', path: 'workflows/board-1/BOARD.md', pinned: false, archived: false },
    rev: 7,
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
    layout: {
      schema_version: 1,
      rev: 1,
      groups: [],
      nodes: Object.fromEntries(nodes.map((node, index) => [node.id, { x: index * 300, y: 0, width: 280, height: 138 }])),
      notes: (options.notes ?? []).map((note, index) => ({ ...note, x: index * 200, y: 400, width: 180, height: 120 })),
    },
    proposals: options.proposals ?? [],
    previews: options.previews ?? [],
    alerts: [],
    acl_mode: 'open',
    board_links: {},
    my_roles: [],
    my_capabilities: ['read', 'topology.write'],
    server_time: 1,
  }
}

const NOW = Date.UTC(2026, 11, 19, 0, 0, 0)

function memoryStorage(initial: Record<string, string> = {}): CatchUpStorage & { dump(): Record<string, string> } {
  const map = new Map(Object.entries(initial))
  return {
    getItem(key: string) {
      return map.has(key) ? (map.get(key) as string) : null
    },
    setItem(key: string, value: string) {
      map.set(key, value)
    },
    dump() {
      return Object.fromEntries(map)
    },
  }
}

/** Board with one of each catch-up kind, used by the ordering + SSR tests. */
function fullBoard(extra: { proposals?: ProposalSummary[]; previews?: Preview[] } = {}): BoardSnapshot {
  const nodes = [
    summary('impl', { title: '实现功能', status: 'running', owner_session: 's-ai' }),
    summary('gate', { title: 'Alpha 验收门', kind: 'gate', status: 'waiting_review', gate_mode: 'human' }),
    summary('review', { title: 'Beta 设计评审', status: 'waiting_review' }),
    summary('frozen-gate', { title: 'Gamma 冻结门', kind: 'gate', status: 'waiting_review', frozen: true }),
    summary('blocked-b', { title: 'B 阻塞节点', status: 'blocked', blocker_reason: '等待上游接口' }),
    summary('blocked-a', { title: 'A 阻塞节点', status: 'blocked' }),
    summary('failed', { title: 'C 失败节点', status: 'failed' }),
    summary('done', { title: '已完成节点', status: 'done' }),
  ]
  return snapshot(nodes, {
    edges: [edge('e1', 'impl', 'gate'), edge('e2', 'gate', 'impl', 'loop_back')],
    previews: extra.previews ?? [],
    proposals: extra.proposals ?? [
      proposal('p-old', { created_at: '2026-12-17T09:00:00.000Z', summary: '较早的提议' }),
      proposal('p-new', { created_at: '2026-12-18T09:00:00.000Z', summary: '最新的提议' }),
      proposal('p-accepted', { status: 'approved', summary: '已批准的提议' }),
      proposal('p-other-board', { board_id: 'board-2', summary: '其它画板的提议' }),
    ],
  })
}

/** Board used for the canonical count / summary assertions. */
function summaryBoard(): BoardSnapshot {
  const nodes = [
    summary('u1', { title: '未读一', status: 'running' }),
    summary('u2', { title: '未读二', status: 'ready' }),
    summary('g1', { title: '唯一验收门', kind: 'gate', status: 'waiting_review' }),
    summary('i1', { title: '唯一阻塞', status: 'blocked', blocker_reason: '缺少输入' }),
    summary('ok', { title: '完成', status: 'done' }),
  ]
  return snapshot(nodes, { proposals: [proposal('p1', { summary: '新增一步' })] })
}

/* ------------------------------ tests -------------------------------- */

describe('buildCatchUp — ordering', () => {
  it('orders unread → proposal → gate → issue with the documented sorting', () => {
    const board = fullBoard()
    const ledger = recordExternalChanges(createRecentChanges(), {
      boardId: 'board-1',
      changes: [{ nodeId: 'impl', title: '实现功能', actorLabel: 'AI', summary: '状态改为 进行中' }],
      ts: NOW - 60_000,
    })
    const items = buildCatchUp(board, {
      // Deliberately reversed: timestamps must win.
      unreadNodeIds: ['gate', 'impl'],
      unreadTs: { gate: NOW - 600_000, impl: NOW - 60_000 },
      recentChanges: ledger,
      now: NOW,
    })
    expect(items.map((item) => item.kind)).toEqual([
      'unread',
      'unread',
      'proposal',
      'proposal',
      'gate',
      'gate',
      'gate',
      'issue',
      'issue',
      'issue',
    ])
    expect(items.slice(0, 2).map((item) => item.nodeId)).toEqual(['impl', 'gate'])
    expect(items.slice(2, 4).map((item) => item.proposalId)).toEqual(['p-new', 'p-old'])
    expect(items.slice(4, 7).map((item) => item.title)).toEqual([
      'Alpha 验收门',
      'Beta 设计评审',
      'Gamma 冻结门',
    ])
    expect(items.slice(7).map((item) => item.title)).toEqual(['A 阻塞节点', 'B 阻塞节点', 'C 失败节点'])
  })

  it('derives unread detail from the ledger (formatRecentChange)', () => {
    const board = fullBoard()
    const ledger = recordExternalChanges(createRecentChanges(), {
      boardId: 'board-1',
      changes: [{ nodeId: 'impl', title: '实现功能', actorLabel: 'AI 会话', summary: '状态改为 进行中' }],
      ts: NOW - 120_000,
    })
    const items = buildCatchUp(board, {
      unreadNodeIds: unreadNodeIds(ledger, 'board-1'),
      recentChanges: ledger,
      now: NOW,
    })
    const unread = items[0]
    expect(unread.id).toBe('unread:impl')
    expect(unread.title).toBe('实现功能')
    expect(unread.detail).toBe(formatRecentChange(latestEntryFor(ledger, 'board-1', 'impl'), NOW))
    expect(unread.detail).toContain('AI 会话')
    expect(unread.ts).toBe(NOW - 120_000)
  })

  it('prefers explicit labels over the ledger detail', () => {
    const items = buildCatchUp(fullBoard(), {
      unreadNodeIds: ['impl'],
      labels: { impl: 'AI · 5 分钟前 · 摘要已更新' },
      now: NOW,
    })
    expect(items[0].detail).toBe('AI · 5 分钟前 · 摘要已更新')
  })

  it('drops unread ids whose node left the board', () => {
    const items = buildCatchUp(fullBoard(), { unreadNodeIds: ['impl', 'ghost-node'], now: NOW })
    expect(items.filter((item) => item.kind === 'unread').map((item) => item.nodeId)).toEqual(['impl'])
  })

  it('unread items read through the ledger disappear after markNodesRead', () => {
    const board = summaryBoard()
    let ledger = recordExternalChanges(createRecentChanges(), {
      boardId: 'board-1',
      changes: [
        { nodeId: 'u1', title: '未读一' },
        { nodeId: 'u2', title: '未读二' },
      ],
      ts: NOW,
    })
    const boardArgs = () => ({
      unreadNodeIds: unreadNodeIds(ledger, 'board-1'),
      recentChanges: ledger,
      now: NOW,
    })
    expect(buildCatchUp(board, boardArgs()).filter((item) => item.kind === 'unread')).toHaveLength(2)
    ledger = markNodesRead(ledger, 'board-1', ['u1'])
    const after = buildCatchUp(board, boardArgs())
    expect(after.filter((item) => item.kind === 'unread').map((item) => item.nodeId)).toEqual(['u2'])
    expect(after.some((item) => item.nodeId === 'u1' && item.kind === 'unread')).toBe(false)
  })

  it('offers inline decisions only for real, editable gates', () => {
    const items = buildCatchUp(fullBoard(), { now: NOW })
    const byTitle = new Map(items.filter((item) => item.kind === 'gate').map((item) => [item.title, item]))
    expect(byTitle.get('Alpha 验收门')?.canDecide).toBe(true)
    expect(byTitle.get('Beta 设计评审')?.canDecide).toBe(false)
    expect(byTitle.get('Gamma 冻结门')?.canDecide).toBe(false)
    expect(byTitle.get('Gamma 冻结门')?.detail).toContain('已冻结')
  })

  it('only lists pending proposals of the current board', () => {
    const items = buildCatchUp(fullBoard(), { now: NOW })
    const proposals = items.filter((item) => item.kind === 'proposal')
    expect(proposals.map((item) => item.proposalId)).toEqual(['p-new', 'p-old'])
    expect(proposals.every((item) => item.id.startsWith('proposal:'))).toBe(true)
  })

  it('returns [] for a missing snapshot or empty lists', () => {
    expect(buildCatchUp(null)).toEqual([])
    expect(buildCatchUp(undefined)).toEqual([])
    expect(buildCatchUp(snapshot([summary('a', { title: 'A', status: 'done' })]))).toEqual([])
  })
})

describe('counts and labels', () => {
  it('counts each kind and builds the canonical summary line', () => {
    const items = buildCatchUp(summaryBoard(), {
      unreadNodeIds: ['u1', 'u2'],
      labels: { u1: 'AI · 刚刚 · 状态改为 进行中', u2: 'AI · 3 分钟前 · 摘要已更新' },
      now: NOW,
    })
    expect(catchUpCounts(items)).toEqual({ total: 5, unread: 2, proposal: 1, preview: 0, gate: 1, issue: 1 })
    expect(catchUpSummaryText(items)).toBe('🔔 5 处待回看 · 未读 2 · 提议 1 · 待审 1 · 异常 1')
    expect(catchUpBreakdownText(items)).toBe(' · 未读 2 · 提议 1 · 待审 1 · 异常 1')
  })

  it('has an empty summary / zero counts for no items', () => {
    expect(catchUpSummaryText([])).toBe('')
    expect(catchUpBreakdownText([])).toBe('')
    expect(catchUpCounts([])).toEqual({ total: 0, unread: 0, proposal: 0, preview: 0, gate: 0, issue: 0 })
  })

  it('labels every kind', () => {
    expect(catchUpKindLabel('unread')).toBe('未读')
    expect(catchUpKindLabel('proposal')).toBe('提议')
    expect(catchUpKindLabel('gate')).toBe('待审')
    expect(catchUpKindLabel('issue')).toBe('异常')
  })
})

describe('navigation', () => {
  const items = buildCatchUp(summaryBoard(), {
    unreadNodeIds: ['u1', 'u2'],
    labels: { u1: 'x', u2: 'y' },
    now: NOW,
  })

  it('wraps around in both directions', () => {
    expect(nextCatchUpIndex(items, items[0]!.id, 'next')).toBe(1)
    expect(nextCatchUpIndex(items, items[items.length - 1]!.id, 'next')).toBe(0)
    expect(nextCatchUpIndex(items, items[0]!.id, 'prev')).toBe(items.length - 1)
    expect(nextCatchUpIndex(items, items[2]!.id, 'prev')).toBe(1)
  })

  it('starts from the first / last item when the highlight is unknown', () => {
    expect(nextCatchUpIndex(items, null, 'next')).toBe(0)
    expect(nextCatchUpIndex(items, 'missing', 'next')).toBe(0)
    expect(nextCatchUpIndex(items, null, 'prev')).toBe(items.length - 1)
    expect(nextCatchUpIndex(items, 'missing', 'prev')).toBe(items.length - 1)
  })

  it('returns -1 for an empty list and clamps out-of-range lookups', () => {
    expect(nextCatchUpIndex([], null, 'next')).toBe(-1)
    expect(catchUpItemAt(items, 0)?.id).toBe(items[0]!.id)
    expect(catchUpItemAt(items, items.length)).toBeNull()
    expect(catchUpItemAt(items, -1)).toBeNull()
    expect(catchUpItemAt(items, Number.NaN)).toBeNull()
  })

  it('falls back to the first item for a stale highlight', () => {
    expect(resolveCatchUpItem(items, null)?.id).toBe(items[0]!.id)
    expect(resolveCatchUpItem(items, 'stale')?.id).toBe(items[0]!.id)
    expect(resolveCatchUpItem(items, items[2]!.id)?.id).toBe(items[2]!.id)
    expect(resolveCatchUpItem([], 'anything')).toBeNull()
  })
})

describe('collapsed state persistence', () => {
  it('round-trips per board and keeps other boards', () => {
    const storage = memoryStorage()
    expect(loadCatchUpCollapsed('board-1', storage)).toBe(false)
    saveCatchUpCollapsed('board-1', true, storage)
    expect(loadCatchUpCollapsed('board-1', storage)).toBe(true)
    expect(loadCatchUpCollapsed('board-2', storage)).toBe(false)
    saveCatchUpCollapsed('board-2', true, storage)
    saveCatchUpCollapsed('board-1', false, storage)
    expect(loadCatchUpCollapsed('board-1', storage)).toBe(false)
    expect(loadCatchUpCollapsed('board-2', storage)).toBe(true)
    expect(Object.keys(JSON.parse(storage.dump()[CATCHUP_COLLAPSED_STORAGE_KEY]!))).toEqual([
      'board-1',
      'board-2',
    ])
  })

  it('starts collapsed for long queues but lets an explicit choice win', () => {
    // Short queue: expanded (counts + rows fit comfortably).
    expect(defaultCatchUpCollapsed(0)).toBe(false)
    expect(defaultCatchUpCollapsed(CATCHUP_AUTO_COLLAPSE_THRESHOLD)).toBe(false)
    // Long queue: collapsed so the bar does not cover a 480px canvas.
    expect(defaultCatchUpCollapsed(CATCHUP_AUTO_COLLAPSE_THRESHOLD + 1)).toBe(true)
    expect(loadCatchUpCollapsed('board-1', memoryStorage(), 4)).toBe(true)
    // Explicit expand persists even with a long queue.
    const storage = memoryStorage()
    saveCatchUpCollapsed('board-1', false, storage)
    expect(loadCatchUpCollapsed('board-1', storage, 9)).toBe(false)
    saveCatchUpCollapsed('board-2', true, storage)
    expect(loadCatchUpCollapsed('board-2', storage, 1)).toBe(true)
    // Without storage the count-based default still applies.
    expect(loadCatchUpCollapsed('board-1', null, 5)).toBe(true)
  })

  it('renders a long queue collapsed on first visit', () => {
    const board = fullBoard()
    const items = buildCatchUp(board, { now: NOW })
    expect(items.length).toBeGreaterThan(CATCHUP_AUTO_COLLAPSE_THRESHOLD)
    const html = renderToStaticMarkup(
      React.createElement(CatchUpBar, {
        boardId: 'board-1',
        items,
        storage: memoryStorage(),
        onSelect() {},
        onMarkAllRead() {},
      }),
    )
    expect(html).toContain('data-collapsed="true"')
    expect(html).toContain(`data-total="${items.length}"`)
    expect(html).not.toContain('cc-catchup-row')
    expect(html).toContain('展开')
  })

  it('parses tolerantly and never throws without storage', () => {
    expect(parseCatchUpCollapsed('not json')).toEqual({})
    expect(parseCatchUpCollapsed(null)).toEqual({})
    expect(parseCatchUpCollapsed({ a: true, b: 'yes', ' ': true, c: false })).toEqual({ a: true, c: false })
    expect(serializeCatchUpCollapsed({ a: true, bad: 'x' as unknown as boolean })).toBe('{"a":true}')
    expect(loadCatchUpCollapsed('board-1', null)).toBe(false)
    saveCatchUpCollapsed('board-1', true, null)
    expect(loadCatchUpCollapsed('', null)).toBe(false)
  })
})

describe('gate decision payloads', () => {
  it('approves with the plain gate_decision op', () => {
    expect(buildCatchUpGateOp('gate-1', 'approve')).toEqual({
      op: 'gate_decision',
      node_id: 'gate-1',
      decision: 'approve',
    })
  })

  it('rejects with an explicit reason + loop-back re-activation', () => {
    expect(buildCatchUpGateOp('gate-1', 'reject', '  产出不符合验收标准  ')).toEqual({
      op: 'gate_decision',
      node_id: 'gate-1',
      decision: 'reject',
      comment: '产出不符合验收标准',
      reopen_loop_back: true,
    })
    expect(buildCatchUpGateOp('gate-1', 'reject', '   ')).toEqual({
      op: 'gate_decision',
      node_id: 'gate-1',
      decision: 'reject',
      reopen_loop_back: true,
    })
  })
})

describe('CatchUpBar server render', () => {
  it('renders the summary line, rows and inline gate actions when expanded', () => {
    const items = buildCatchUp(fullBoard(), {
      unreadNodeIds: ['impl'],
      labels: { impl: 'AI · 刚刚 · 状态改为 进行中' },
      now: NOW,
    })
    const html = renderToStaticMarkup(
      React.createElement(CatchUpBar, {
        boardId: 'board-1',
        items,
        currentId: items[0]!.id,
        storage: memoryStorage({ [CATCHUP_COLLAPSED_STORAGE_KEY]: JSON.stringify({ 'board-1': false }) }),
        onSelect() {},
        onNavigate() {},
        onApprove() {},
        onReject() {},
        onMarkAllRead() {},
      }),
    )
    expect(html).toContain('data-cc-catchup')
    expect(html).toContain('data-collapsed="false"')
    expect(html).toContain('处待回看')
    expect(html).toContain('未读 1')
    expect(html).toContain('全部已读')
    expect(html).toContain('收起')
    expect(html).toContain('data-catchup-nav="prev"')
    expect(html).toContain('data-catchup-nav="next"')
    expect(html).toContain('data-item-id="gate:gate"')
    expect(html).toContain('data-catchup-gate="approve"')
    expect(html).toContain('data-catchup-gate="reject"')
    // Only the editable gate offers inline decisions (the frozen one does not).
    expect(html.split('data-catchup-gate="approve"').length - 1).toBe(1)
    expect(html.split('data-catchup-gate="reject"').length - 1).toBe(1)
    expect(html).toContain('cc-catchup-row-active')
  })

  it('renders collapsed from storage without any rows', () => {
    const storage = memoryStorage({ [CATCHUP_COLLAPSED_STORAGE_KEY]: JSON.stringify({ 'board-1': true }) })
    const items = buildCatchUp(summaryBoard(), { unreadNodeIds: ['u1'], labels: { u1: 'x' }, now: NOW })
    const html = renderToStaticMarkup(
      React.createElement(CatchUpBar, {
        boardId: 'board-1',
        items,
        storage,
        onSelect() {},
        onMarkAllRead() {},
      }),
    )
    expect(html).toContain('data-collapsed="true"')
    expect(html).toContain('展开')
    expect(html).not.toContain('cc-catchup-list')
    expect(html).not.toContain('cc-catchup-row')
  })

  it('renders nothing when there is nothing to catch up on', () => {
    const html = renderToStaticMarkup(
      React.createElement(CatchUpBar, {
        boardId: 'board-1',
        items: [],
        storage: memoryStorage(),
        onSelect() {},
      }),
    )
    expect(html).toBe('')
  })
})

/* --------------------- previews (preview_then_accept) ------------------ */

function preview(id: string, over: Partial<Preview> = {}): Preview {
  return {
    id,
    ticket_id: `ticket-${id}`,
    board_id: 'board-1',
    session_id: 'sess-ai',
    created_at: NOW.toString(),
    status: 'pending',
    files: [{ path: 'workflows/board-1/nodes/impl.md', before: '# old', after: '# new' }],
    before_rev: 6,
    ...over,
  }
}

describe('buildCatchUp — pending previews', () => {
  it('places previews after proposals and before gates, newest first', () => {
    const board = fullBoard({
      proposals: [proposal('p-1', { summary: '待审提议', created_at: new Date(NOW - 120_000).toISOString() })],
      previews: [
        preview('pv-new', {
          created_at: new Date(NOW - 30_000).toISOString(),
          description: '补充 e2e 用例',
          files: [
            { path: 'a.md', before: null, after: 'x' },
            { path: 'b.md', before: 'y', after: 'z' },
          ],
        }),
        preview('pv-old', { created_at: new Date(NOW - 900_000).toISOString(), description: '旧预览' }),
        preview('pv-done', { status: 'accepted' }),
        preview('pv-other', { board_id: 'board-2', created_at: new Date(NOW - 10_000).toISOString() }),
      ],
    })
    const items = buildCatchUp(board, { now: NOW })
    const kinds = items.map((item) => item.kind)
    expect(kinds.indexOf('preview')).toBeGreaterThan(kinds.indexOf('proposal'))
    expect(kinds.indexOf('preview')).toBeLessThan(kinds.indexOf('gate'))
    expect(items.filter((item) => item.kind === 'preview').map((item) => item.previewId)).toEqual(['pv-new', 'pv-old'])
    expect(items.find((item) => item.previewId === 'pv-new')?.detail).toContain('待接受 · 2 个文件')
    expect(items.find((item) => item.previewId === 'pv-new')?.title).toBe('补充 e2e 用例')
  })

  it('counts and labels previews in the summary line', () => {
    const board = fullBoard({
      previews: [preview('pv-1', { created_at: new Date(NOW).toISOString() })],
    })
    const items = buildCatchUp(board, { now: NOW })
    const counts = catchUpCounts(items)
    expect(counts.preview).toBe(1)
    expect(counts.total).toBe(items.length)
    expect(catchUpBreakdownText(items)).toContain('预览 1')
    expect(catchUpSummaryText(items)).toContain('预览 1')
    expect(catchUpKindLabel('preview')).toBe('预览')
    expect(CATCHUP_KINDS).toEqual(['unread', 'proposal', 'preview', 'gate', 'issue'])
  })

  it('has no preview rows when the snapshot has no pending preview', () => {
    const board = fullBoard({ previews: [preview('pv-acc', { status: 'accepted' })] })
    expect(catchUpCounts(buildCatchUp(board, { now: NOW })).preview).toBe(0)
  })

  it('renders the preview row in the bar without gate decisions', () => {
    const board = fullBoard({ previews: [preview('pv-ssr', { description: '补验收断言' })] })
    const items = buildCatchUp(board, { now: NOW })
    const html = renderToStaticMarkup(
      React.createElement(CatchUpBar, {
        boardId: 'board-1',
        items,
        storage: memoryStorage({ [CATCHUP_COLLAPSED_STORAGE_KEY]: JSON.stringify({ 'board-1': false }) }),
        onSelect() {},
        onApprove() {},
        onReject() {},
        onMarkAllRead() {},
      }),
    )
    expect(html).toContain('data-item-id="preview:pv-ssr"')
    expect(html).toContain('data-kind="preview"')
    expect(html).toContain('>预览<')
    expect(html).toContain('待接受 · 1 个文件')
    // Preview rows are not gates: no inline approve/reject inside the row.
    const previewRow = html.split('data-item-id="preview:pv-ssr"')[1].split('</div>')[0]
    expect(previewRow).not.toContain('data-catchup-gate')
  })
})
