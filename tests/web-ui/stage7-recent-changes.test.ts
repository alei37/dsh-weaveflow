/**
 * Stage B1 — 「上次查看以来」 unread external/AI changes.
 *
 * Pure ledger logic (record / merge / cap / mark read / formatting /
 * deterministic relative time / persistence) plus the ⋯ menu row helper, the
 * SSR markup of that menu section and the card marker wiring. No jsdom.
 */
import { readFileSync } from 'node:fs'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { BoardSnapshot, GraphEdge, NodeSummary } from '@dsh-weaveflow/core/protocol'
import {
  createRecentChanges,
  describeNodeChange,
  focusNodeIds,
  formatRecentChange,
  latestEntryFor,
  loadRecentChanges,
  markBoardRead,
  markNodesRead,
  MAX_RECENT_ENTRIES,
  parseRecentChanges,
  recentFocusMatch,
  recordExternalChanges,
  RECENT_CHANGES_STORAGE_KEY,
  relativeTimeLabel,
  saveRecentChanges,
  serializeRecentChanges,
  unreadCount,
  unreadNodeIds,
  type RecentChangesState,
  type RecentChangesStorage,
} from '../../packages/web-ui/src/recent-changes'
import { buildFlowElements, cardRfId, type CardNodeData, type FlowActions } from '../../packages/web-ui/src/flow'
import { RecentChangesMenu } from '../../packages/web-ui/src/CanvasTopbar'
import { moreMenuIndicators, recentChangeMenu } from '../../packages/web-ui/src/topbar-model'

/* ------------------------------ fixtures ------------------------------ */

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

function snapshot(nodes: NodeSummary[], edges: GraphEdge[] = []): BoardSnapshot {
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
      nodes: Object.fromEntries(nodes.map((node, index) => [node.id, { x: index * 320, y: 0, width: 280, height: 138 }])),
      notes: [],
    },
    proposals: [],
    previews: [],
    alerts: [],
    acl_mode: 'open',
    board_links: {},
    my_roles: [],
    my_capabilities: ['read'],
    server_time: 1,
  }
}

function withChanges(ids: string[], ts = 1_000, boardId = 'board-1'): RecentChangesState {
  return recordExternalChanges(createRecentChanges(), {
    boardId,
    ts,
    changes: ids.map((nodeId) => ({ nodeId, title: nodeId, actorLabel: 'AI', summary: '状态改为 进行中' })),
  })
}

/* ------------------------------ ledger -------------------------------- */

describe('recent-changes ledger', () => {
  it('starts empty and reports no unread nodes', () => {
    const state = createRecentChanges()
    expect(state.boards).toEqual({})
    expect(unreadCount(state, 'board-1')).toBe(0)
    expect(unreadNodeIds(state, 'board-1')).toEqual([])
    expect(focusNodeIds(state, 'board-1')).toEqual([])
    expect(latestEntryFor(state, 'board-1', 'a')).toBeNull()
  })

  it('records external changes per node and merges repeated calls', () => {
    let state = withChanges(['a'], 1_000)
    expect(unreadCount(state, 'board-1')).toBe(1)
    expect(unreadCount(state, 'board-2')).toBe(0)

    // A second refresh touching the same node and another one: counts merge.
    state = recordExternalChanges(state, {
      boardId: 'board-1',
      ts: 2_000,
      changes: [
        { nodeId: 'a', title: 'A', actorLabel: 'AI', summary: '摘要已更新' },
        { nodeId: 'b', title: 'B', actorLabel: 'AI', summary: '状态改为 完成' },
      ],
    })
    expect(unreadCount(state, 'board-1')).toBe(2)
    expect(state.boards['board-1']!.unread).toEqual({ a: 2, b: 1 })
    // Latest-first timeline: the newest batch is on top, capped at 20.
    expect(state.boards['board-1']!.entries.slice(0, 2).map((entry) => entry.nodeId)).toEqual(['a', 'b'])
    expect(state.boards['board-1']!.entries.length).toBe(3)
    // Boards are isolated from each other.
    expect(unreadCount(state, 'board-2')).toBe(0)
  })

  it('collapses duplicate node ids inside one batch and ignores empty input', () => {
    const state = recordExternalChanges(createRecentChanges(), {
      boardId: 'board-1',
      ts: 500,
      changes: [
        { nodeId: 'a' },
        { nodeId: 'a' },
        { nodeId: '' },
        { nodeId: 'b' },
      ],
    })
    expect(state.boards['board-1']!.unread).toEqual({ a: 1, b: 1 })
    expect(state.boards['board-1']!.entries.length).toBe(2)

    // No board / no changes keeps the same reference (React-friendly).
    const untouched = createRecentChanges()
    expect(recordExternalChanges(untouched, { boardId: '', ts: 1, changes: [{ nodeId: 'a' }] })).toBe(untouched)
    expect(recordExternalChanges(untouched, { boardId: 'board-1', ts: 1, changes: [] })).toBe(untouched)
  })

  it('caps the per-board timeline at MAX_RECENT_ENTRIES (latest first)', () => {
    const ids = Array.from({ length: MAX_RECENT_ENTRIES + 8 }, (_, index) => `n${index}`)
    const state = withChanges(ids, 5_000)
    const entries = state.boards['board-1']!.entries
    expect(entries.length).toBe(MAX_RECENT_ENTRIES)
    // The newest batch sits at the front of the timeline; only 20 entries fit.
    expect(entries[0]!.nodeId).toBe('n0')
    expect(entries[entries.length - 1]!.nodeId).toBe(`n${MAX_RECENT_ENTRIES - 1}`)
    // Every change still counts towards unread even when its entry was capped.
    expect(unreadCount(state, 'board-1')).toBe(ids.length)
    expect(unreadNodeIds(state, 'board-1')).toHaveLength(ids.length)
  })

  it('marks single nodes read, then the whole board, keeping the timeline', () => {
    let state = withChanges(['a', 'b', 'c'], 900)
    const afterA = markNodesRead(state, 'board-1', ['a'])
    expect(afterA).not.toBe(state)
    expect(afterA.boards['board-1']!.unread).toEqual({ b: 1, c: 1 })
    expect(unreadCount(afterA, 'board-1')).toBe(2)
    // Timeline is history, not unread state: entries survive the clear.
    expect(afterA.boards['board-1']!.entries).toHaveLength(3)
    // Idempotent: clearing an already-read node returns the same reference.
    expect(markNodesRead(afterA, 'board-1', ['a'])).toBe(afterA)
    // Unknown board is a no-op too.
    expect(markNodesRead(afterA, 'board-2', ['b'])).toBe(afterA)

    const afterBoard = markBoardRead(afterA, 'board-1')
    expect(unreadCount(afterBoard, 'board-1')).toBe(0)
    expect(unreadNodeIds(afterBoard, 'board-1')).toEqual([])
    expect(afterBoard.boards['board-1']!.entries).toHaveLength(3)
    expect(markBoardRead(afterBoard, 'board-1')).toBe(afterBoard)
  })

  it('orders unread node ids by their latest change and returns the newest entry per node', () => {
    let state = withChanges(['a', 'b'], 1_000)
    state = recordExternalChanges(state, {
      boardId: 'board-1',
      ts: 3_000,
      changes: [{ nodeId: 'a', title: 'A2', actorLabel: 'AI', summary: '状态改为 完成' }],
    })
    expect(unreadNodeIds(state, 'board-1')).toEqual(['a', 'b'])
    expect(focusNodeIds(state, 'board-1')).toEqual(['a', 'b'])
    const latest = latestEntryFor(state, 'board-1', 'a')
    expect(latest?.title).toBe('A2')
    expect(latest?.ts).toBe(3_000)
    expect(latestEntryFor(state, 'board-1', 'zzz')).toBeNull()
  })
})

/* --------------------------- formatting ------------------------------- */

describe('recent change formatting', () => {
  it('formats a compact one-liner with deterministic relative time', () => {
    const now = 10 * 60_000
    const entry = { nodeId: 'a', title: 'A', actorLabel: 'AI', summary: '状态改为 进行中', ts: now - 2 * 60_000 }
    expect(formatRecentChange(entry, now)).toBe('AI · 2 分钟前 · 状态改为 进行中')
    expect(formatRecentChange(null, now)).toBe('')
    // Missing actor/summary fall back to quiet defaults.
    const bare = { nodeId: 'a', title: 'A', actorLabel: '', summary: '', ts: now - 5_000 }
    expect(formatRecentChange(bare, now)).toBe('外部变更 · 刚刚 · 内容已更新')
  })

  it('never reads the clock: the same ts/now pair always yields the same label', () => {
    const ts = Date.parse('2026-01-01T00:00:00Z')
    const cases: Array<[number, string]> = [
      [ts + 10_000, '刚刚'],
      [ts + 5 * 60_000, '5 分钟前'],
      [ts + 3 * 3_600_000, '3 小时前'],
      [ts + 2 * 86_400_000, '2 天前'],
    ]
    for (const [now, expected] of cases) {
      expect(relativeTimeLabel(ts, now)).toBe(expected)
      expect(relativeTimeLabel(ts, now)).toBe(relativeTimeLabel(ts, now))
    }
    // Older than a week falls back to a stable date string.
    expect(relativeTimeLabel(ts, ts + 30 * 86_400_000)).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    // Future timestamps clamp to 刚刚 instead of negative durations.
    expect(relativeTimeLabel(ts, ts - 60_000)).toBe('刚刚')
  })

  it('describes what changed between two snapshots of a node', () => {
    const before = summary('a', { title: '旧标题', status: 'pending', summary: '旧摘要' })
    const after = summary('a', { title: '新标题', status: 'running', summary: '新摘要' })
    expect(describeNodeChange(before, after)).toBe('状态改为 进行中 · 标题改为「新标题」 · 摘要已更新')
    expect(describeNodeChange(undefined, after)).toBe('新增节点')
    expect(describeNodeChange(before, undefined)).toBe('节点已移除')
    expect(describeNodeChange(before, { ...before })).toBe('内容已更新')
    expect(describeNodeChange(summary('a'), summary('a', { owner_session: 'session-1' }))).toBe('负责人变更')
    expect(describeNodeChange(summary('a'), summary('a', { frozen: true }))).toBe('已冻结')
  })
})

/* -------------------------- focus + card wiring ------------------------ */

describe('recent focus filter', () => {
  const nodes = [summary('a', { title: 'A' }), summary('b', { title: 'B' }), summary('c', { title: 'C' })]
  const edges: GraphEdge[] = [
    { id: 'e-ab', from: 'a', to: 'b', edge_type: 'normal' },
    { id: 'e-bc', from: 'b', to: 'c', edge_type: 'normal' },
  ]
  const snap = snapshot(nodes, edges)

  it('keeps only unread nodes (and their internal edges) highlighted', () => {
    const focus = recentFocusMatch(snap, ['a', 'b', 'missing'])
    expect(focus.active).toBe(true)
    expect([...focus.nodeIds].sort()).toEqual(['a', 'b'])
    expect([...focus.edgeIds]).toEqual(['e-ab'])
  })

  it('reports inactive when nothing unread exists on the board', () => {
    const focus = recentFocusMatch(snap, ['missing'])
    expect(focus.active).toBe(false)
    expect(focus.nodeIds.size).toBe(0)
    expect(focus.edgeIds.size).toBe(0)
    expect(recentFocusMatch(null, ['a']).active).toBe(false)
  })

  it('flows unread markers into the React Flow card data (independent of LOD)', () => {
    const built = buildFlowElements(snap, {
      showThumbs: true,
      lens: 'status',
      actions,
      unreadNodeIds: new Set(['a']),
      unreadLabels: { a: 'AI · 2 分钟前 · 状态改为 进行中' },
    })
    const cardA = built.nodes.find((node) => node.id === cardRfId('a'))
    const cardB = built.nodes.find((node) => node.id === cardRfId('b'))
    expect((cardA!.data as CardNodeData).unread).toBe(true)
    expect((cardA!.data as CardNodeData).unreadTitle).toBe('AI · 2 分钟前 · 状态改为 进行中')
    expect(cardA!.className).toContain('cc-node-unread')
    expect((cardB!.data as CardNodeData).unread).toBe(false)
    expect((cardB!.data as CardNodeData).unreadTitle).toBeUndefined()
    expect(cardB!.className).not.toContain('cc-node-unread')

    // Without unread input the card data stays falsy: the marker is optional.
    const plain = buildFlowElements(snap, { showThumbs: true, lens: 'status', actions })
    expect((plain.nodes.find((node) => node.id === cardRfId('a'))!.data as CardNodeData).unread).toBe(false)
  })

  it('renders the marker with data-unread="1" and hides it at far-zoom LOD via CSS', () => {
    const nodesSource = readFileSync(new URL('../../packages/web-ui/src/nodes.tsx', import.meta.url), 'utf8')
    expect(nodesSource).toContain('className="cc-card-unread-dot"')
    expect(nodesSource).toContain('data-unread="1"')
    // The marker is absolutely positioned (no layout shift) and hidden in far LOD.
    const css = readFileSync(
      new URL('../../packages/web-ui/src/styles/recent-changes.css', import.meta.url),
      'utf8',
    )
    expect(css).toContain('.cc-card-unread-dot {')
    expect(css).toContain('position: absolute;')
    expect(css).toContain('.cc-flow-wrap.cc-flow-lod-far .cc-card-unread-dot')
    expect(css).toMatch(/\.cc-flow-wrap\.cc-flow-lod-far \.cc-card-unread-dot \{\s*display: none/)
  })
})

/* ---------------------------- menu helper ----------------------------- */

describe('recent changes menu rows', () => {
  it('exposes focus + mark-read rows with the unread count', () => {
    const menu = recentChangeMenu({ unreadCount: 3, focused: false })
    expect(menu.count).toBe(3)
    expect(menu.hint).toBe('未读 3')
    expect(menu.rows.map((row) => row.id)).toEqual(['focus', 'mark-read'])
    expect(menu.rows.map((row) => row.label)).toEqual(['聚焦最近变动', '标记已读'])
    for (const row of menu.rows) {
      expect(row.disabled).toBe(false)
      expect(row.count).toBe(3)
      expect(row.title.length).toBeGreaterThan(0)
    }
    expect(menu.rows[0]!.pressed).toBe(false)
    expect(recentChangeMenu({ unreadCount: 3, focused: true }).rows[0]!.pressed).toBe(true)
  })

  it('disables both rows when nothing is unread and clamps junk counts', () => {
    const empty = recentChangeMenu({ unreadCount: 0 })
    expect(empty.rows.every((row) => row.disabled)).toBe(true)
    expect(empty.count).toBe(0)
    expect(empty.hint).toBe('暂无未读')
    expect(recentChangeMenu({ unreadCount: Number.NaN }).count).toBe(0)
    expect(recentChangeMenu({ unreadCount: -5 }).count).toBe(0)
    expect(recentChangeMenu({ unreadCount: 2.9 }).count).toBe(2)
  })

  it('flags the ⋯ dot when the transient recent focus is applied', () => {
    expect(moreMenuIndicators('all', 0, { recentFocused: true }).dot).toBe(true)
    expect(moreMenuIndicators('all', 0, { recentFocused: false }).dot).toBe(false)
    // Backwards compatible: no options keeps the old status-filter behaviour.
    expect(moreMenuIndicators('all', 0)).toEqual({ filterActive: false, attentionActive: false, dot: false })
  })

  it('renders the menu section with testable hooks', () => {
    const html = renderToStaticMarkup(
      React.createElement(RecentChangesMenu, {
        unread: 2,
        focused: true,
        onFocus() {},
        onMarkRead() {},
      }),
    )
    expect(html).toContain('aria-label="最近变动"')
    expect(html).toContain('data-recent-action="focus"')
    expect(html).toContain('data-recent-action="mark-read"')
    expect(html).toContain('data-recent-count="2"')
    expect(html).toContain('aria-pressed="true"')
    expect(html).toContain('cc-menu-recent-on')
    expect(html).toContain('未读 2')
    const tag = (markup: string, action: string): string =>
      markup.match(new RegExp(`<button[^>]*data-recent-action="${action}"[^>]*>`))?.[0] ?? ''
    expect(tag(html, 'focus')).not.toContain('disabled')
    expect(tag(html, 'mark-read')).not.toContain('disabled')

    const empty = renderToStaticMarkup(
      React.createElement(RecentChangesMenu, { unread: 0, focused: false, onFocus() {}, onMarkRead() {} }),
    )
    expect(tag(empty, 'focus')).toContain('disabled')
    expect(tag(empty, 'mark-read')).toContain('disabled')
    expect(empty).toContain('暂无未读')
  })
})

/* ---------------------------- persistence ----------------------------- */

function fakeStorage(): RecentChangesStorage & { data: Map<string, string> } {
  const data = new Map<string, string>()
  return {
    data,
    getItem(key) {
      return data.get(key) ?? null
    },
    setItem(key, value) {
      data.set(key, value)
    },
  }
}

describe('recent changes persistence', () => {
  it('round-trips through serialize/parse', () => {
    const state = withChanges(['a', 'b'], 1_234)
    const parsed = parseRecentChanges(serializeRecentChanges(state))
    expect(parsed).toEqual(state)
  })

  it('parses junk defensively instead of throwing', () => {
    expect(parseRecentChanges('not json')).toEqual(createRecentChanges())
    expect(parseRecentChanges(null)).toEqual(createRecentChanges())
    expect(parseRecentChanges({ boards: 'nope' })).toEqual(createRecentChanges())
    const partial = parseRecentChanges({
      boards: {
        'board-1': {
          unread: { a: '2', b: 0, c: -1, '': 3 },
          entries: [{ nodeId: 'a', ts: 10 }, { nodeId: 'b', ts: 'bad' }, { nope: true }],
        },
      },
    })
    expect(partial.boards['board-1']!.unread).toEqual({ a: 2 })
    expect(partial.boards['board-1']!.entries).toEqual([
      { nodeId: 'a', title: 'a', actorLabel: '外部变更', summary: '内容已更新', ts: 10 },
      { nodeId: 'b', title: 'b', actorLabel: '外部变更', summary: '内容已更新', ts: 0 },
    ])
  })

  it('loads and saves through an injected storage', () => {
    const storage = fakeStorage()
    expect(loadRecentChanges(storage)).toEqual(createRecentChanges())
    const state = withChanges(['a'], 777)
    saveRecentChanges(state, storage)
    expect(storage.data.get(RECENT_CHANGES_STORAGE_KEY)).toBe(serializeRecentChanges(state))
    expect(loadRecentChanges(storage)).toEqual(state)
  })

  it('is SSR-safe: no storage means no read/write and no crash', () => {
    expect(loadRecentChanges(null)).toEqual(createRecentChanges())
    expect(() => saveRecentChanges(withChanges(['a']), null)).not.toThrow()
    const throwing: RecentChangesStorage = {
      getItem() {
        throw new Error('denied')
      },
      setItem() {
        throw new Error('denied')
      },
    }
    expect(loadRecentChanges(throwing)).toEqual(createRecentChanges())
    expect(() => saveRecentChanges(withChanges(['a']), throwing)).not.toThrow()
  })
})
