/**
 * Stage 3.2 — 画布快捷命令面板 (⌘K).
 *
 * Pure command model (grouping / filtering / ordering / disabled flags), the
 * five view-filter mappings, the keyboard reducer and the SSR markup of the
 * palette itself. No jsdom.
 */
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type {
  BoardListing,
  BoardSnapshot,
  GraphEdge,
  NodeSummary,
} from '@dsh-weaveflow/core/protocol'
import {
  PALETTE_GROUPS,
  PALETTE_VIEW_SPECS,
  buildPaletteCommands,
  commandMatchesQuery,
  filterPaletteCommands,
  flattenPaletteCommands,
  groupPaletteCommands,
  normalizePaletteIndex,
  paletteEmptyText,
  paletteShortcutAction,
  reducePaletteKey,
  viewFilterAction,
  type PaletteCommand,
} from '../../packages/web-ui/src/command-palette'
import { CommandPalette } from '../../packages/web-ui/src/CommandPalette'
import { runningNodesMatch } from '../../packages/web-ui/src/collab'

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

function snapshot(): BoardSnapshot {
  const nodes = [
    summary('design', { title: '设计评审', status: 'running', tags: ['review'], owner_role: '设计' }),
    summary('impl', { title: '实现功能', status: 'ready' }),
    summary('blocked', { title: '接口联调', status: 'blocked', blocker_reason: '等待上游' }),
  ]
  const edges: GraphEdge[] = [{ id: 'e1', from: 'design', to: 'impl', edge_type: 'normal' }]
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
    layout: {
      schema_version: 1,
      rev: 1,
      groups: [],
      nodes: { design: { x: 0, y: 0, width: 280, height: 138 }, impl: { x: 320, y: 0, width: 280, height: 138 } },
      notes: [{ id: 'n1', text: '复盘：本周迭代验收要点', x: 0, y: 400, width: 200, height: 130 }],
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

const boards: BoardListing[] = [
  {
    id: 'board-1',
    title: '发布流程',
    path: 'workflows/board-1/BOARD.md',
    pinned: true,
    archived: false,
    node_count: 3,
    done_count: 1,
    paused: false,
  },
  {
    id: 'board-2',
    title: '调研归档',
    path: 'workflows/board-2/BOARD.md',
    pinned: false,
    archived: true,
    node_count: 5,
    done_count: 5,
    paused: true,
  },
]

/* ------------------------------ tests -------------------------------- */

describe('buildPaletteCommands — grouping and ordering', () => {
  it('emits boards → views → actions (no node group) for an empty query', () => {
    const commands = buildPaletteCommands({
      snapshot: snapshot(),
      boards,
      activeBoardId: 'board-1',
      viewMode: 'canvas',
    })
    const groups = groupPaletteCommands(commands)
    expect(groups.map((group) => group.id)).toEqual(['board', 'view', 'action'])
    expect(PALETTE_GROUPS.map((group) => group.id)).toEqual(['node', 'board', 'view', 'action'])
    expect(groups[0]!.items.map((item) => item.id)).toEqual(['board:board-1', 'board:board-2'])
    expect(groups[1]!.items.map((item) => item.id)).toEqual(PALETTE_VIEW_SPECS.map((spec) => spec.commandId))
    expect(groups[2]!.items.map((item) => item.id)).toEqual(['view-list', 'create-node', 'arrange', 'export'])
  })

  it('puts fuzzy node/sticky hits first while typing', () => {
    const commands = buildPaletteCommands({
      snapshot: snapshot(),
      boards,
      activeBoardId: 'board-1',
      query: '评审',
    })
    expect(commands[0]!.group).toBe('node')
    expect(commands[0]!.title).toBe('设计评审')
    expect(commands[0]!.action).toEqual({ type: 'focus', kind: 'node', id: 'design' })
    expect(commandMatchesQuery(commands[0]!, '评审')).toBe(true)
  })

  it('matches sticky notes through searchBoard', () => {
    const commands = buildPaletteCommands({ snapshot: snapshot(), query: '验收要点' })
    expect(commands.some((command) => command.action.type === 'focus' && command.action.kind === 'sticky')).toBe(true)
  })

  it('filters the static groups with the same query', () => {
    const commands = buildPaletteCommands({
      snapshot: snapshot(),
      boards,
      activeBoardId: 'board-1',
      query: '前沿',
    })
    expect(commands.map((command) => command.id)).toEqual(['view-frontier'])
  })

  it('respects the node limit', () => {
    const commands = buildPaletteCommands({ snapshot: snapshot(), query: '节点', nodeLimit: 1 })
    expect(commands.filter((command) => command.group === 'node').length).toBeLessThanOrEqual(1)
  })
})

describe('buildPaletteCommands — command flags', () => {
  it('disables the current board and annotates archived/paused boards', () => {
    const commands = buildPaletteCommands({ snapshot: snapshot(), boards, activeBoardId: 'board-1' })
    const current = commands.find((command) => command.id === 'board:board-1')!
    const other = commands.find((command) => command.id === 'board:board-2')!
    // The current board stays actionable (the panel no-ops) so the first row is
    // never a dead Enter target; its detail still marks it as the current one.
    expect(current.disabled).toBeUndefined()
    expect(current.detail).toContain('当前画板')
    expect(other.disabled).toBeUndefined()
    expect(other.detail).toContain('已归档')
    expect(other.detail).toContain('已暂停')
  })

  it('disables unread / running views at zero count and shows counts otherwise', () => {
    const idle = buildPaletteCommands({ snapshot: snapshot(), unreadCount: 0, runningCount: 0 })
    expect(idle.find((command) => command.id === 'view-unread')!.disabled).toBe(true)
    expect(idle.find((command) => command.id === 'view-running')!.disabled).toBe(true)

    const busy = buildPaletteCommands({ snapshot: snapshot(), unreadCount: 3, runningCount: 2 })
    const unread = busy.find((command) => command.id === 'view-unread')!
    const running = busy.find((command) => command.id === 'view-running')!
    expect(unread.disabled).toBe(false)
    expect(unread.detail).toContain('（3）')
    expect(running.disabled).toBe(false)
    expect(running.detail).toContain('（2）')
  })

  it('offers the opposite view and disables board-only actions without a board', () => {
    const canvas = buildPaletteCommands({ snapshot: snapshot(), viewMode: 'canvas' })
    expect(canvas.find((command) => command.id === 'view-list')!.title).toBe('切换到清单视图')
    const list = buildPaletteCommands({ snapshot: snapshot(), viewMode: 'list' })
    expect(list.find((command) => command.id === 'view-canvas')!.title).toBe('切换到画布视图')

    const empty = buildPaletteCommands({ snapshot: null })
    expect(empty.find((command) => command.id === 'create-node')!.disabled).toBe(true)
    expect(empty.find((command) => command.id === 'export')!.disabled).toBe(true)
    expect(empty.find((command) => command.id === 'arrange')!.disabled).toBe(true)
    // One action is always available: the view toggle.
    expect(empty.find((command) => command.id === 'view-list')!.disabled).toBeUndefined()
  })

  it('enables arrange only with at least two nodes', () => {
    const one = snapshot()
    one.nodes = [one.nodes[0]!]
    expect(buildPaletteCommands({ snapshot: one }).find((command) => command.id === 'arrange')!.disabled).toBe(true)
    expect(buildPaletteCommands({ snapshot: snapshot() }).find((command) => command.id === 'arrange')!.disabled).toBe(
      false,
    )
  })
})

describe('view filter mapping', () => {
  it('maps the four status filters onto statusFilter and the two transient ones onto their own action', () => {
    expect(viewFilterAction('frontier')).toEqual({ type: 'status-filter', filter: 'frontier' })
    expect(viewFilterAction('issues')).toEqual({ type: 'status-filter', filter: 'issues' })
    expect(viewFilterAction('review')).toEqual({ type: 'status-filter', filter: 'review' })
    expect(viewFilterAction('unread')).toEqual({ type: 'focus-recent' })
    expect(viewFilterAction('running')).toEqual({ type: 'running-filter' })
    expect(PALETTE_VIEW_SPECS.map((spec) => spec.id)).toEqual(['frontier', 'issues', 'review', 'unread', 'running'])
  })

  it('exposes the mapped action on the built view commands', () => {
    const commands = buildPaletteCommands({ snapshot: snapshot(), unreadCount: 1, runningCount: 1 })
    expect(commands.find((command) => command.id === 'view-frontier')!.action).toEqual(viewFilterAction('frontier'))
    expect(commands.find((command) => command.id === 'view-unread')!.action).toEqual({ type: 'focus-recent' })
    expect(commands.find((command) => command.id === 'view-running')!.action).toEqual({ type: 'running-filter' })
  })
})

describe('filtering helpers', () => {
  const sample: PaletteCommand[] = [
    { id: 'a', group: 'action', title: '自动整理画板布局', detail: '用 ELK 重新排布', keywords: ['arrange'], action: { type: 'arrange' } },
    { id: 'b', group: 'board', title: '发布流程', detail: '当前画板', keywords: ['board-1'], action: { type: 'switch-board', boardId: 'board-1' } },
  ]

  it('keeps everything for an empty query and filters case-insensitively', () => {
    expect(filterPaletteCommands(sample, '')).toHaveLength(2)
    expect(filterPaletteCommands(sample, '  ')).toHaveLength(2)
    expect(filterPaletteCommands(sample, 'ELK').map((command) => command.id)).toEqual(['a'])
    expect(filterPaletteCommands(sample, 'board-1').map((command) => command.id)).toEqual(['b'])
    expect(filterPaletteCommands(sample, '画板').map((command) => command.id)).toEqual(['a', 'b'])
  })

  it('requires every token to match', () => {
    expect(filterPaletteCommands(sample, '自动 布局').map((command) => command.id)).toEqual(['a'])
    expect(filterPaletteCommands(sample, '自动 不存在')).toEqual([])
    expect(commandMatchesQuery(sample[0]!, 'ARRANGE')).toBe(true)
    expect(commandMatchesQuery(sample[0]!, 'nothing')).toBe(false)
  })

  it('drops empty groups and flattens in display order', () => {
    const commands = buildPaletteCommands({ snapshot: snapshot(), query: '阻塞' })
    const groups = groupPaletteCommands(commands)
    expect(groups.every((group) => group.items.length > 0)).toBe(true)
    const flat = flattenPaletteCommands(groups)
    expect(flat.map((command) => command.id)).toEqual(commands.map((command) => command.id))
    expect(flattenPaletteCommands([])).toEqual([])
  })

  it('explains an empty result', () => {
    expect(paletteEmptyText('')).toContain('输入关键词')
    expect(paletteEmptyText('zzz')).toContain('没有匹配')
  })
})

describe('keyboard reducer', () => {
  it('moves and wraps with ↑ / ↓', () => {
    expect(reducePaletteKey({ key: 'ArrowDown', index: 0, count: 3 })).toEqual({ type: 'move', index: 1 })
    expect(reducePaletteKey({ key: 'ArrowDown', index: 2, count: 3 })).toEqual({ type: 'move', index: 0 })
    expect(reducePaletteKey({ key: 'ArrowUp', index: 0, count: 3 })).toEqual({ type: 'move', index: 2 })
    expect(reducePaletteKey({ key: 'ArrowUp', index: 1, count: 3 })).toEqual({ type: 'move', index: 0 })
  })

  it('jumps with Home / End and clamps a stale index', () => {
    expect(reducePaletteKey({ key: 'Home', index: 4, count: 5 })).toEqual({ type: 'move', index: 0 })
    expect(reducePaletteKey({ key: 'End', index: 0, count: 5 })).toEqual({ type: 'move', index: 4 })
    expect(reducePaletteKey({ key: 'ArrowDown', index: 9, count: 3 })).toEqual({ type: 'move', index: 1 })
  })

  it('runs on Enter, closes on Escape and ignores typing', () => {
    expect(reducePaletteKey({ key: 'Enter', index: 2, count: 4 })).toEqual({ type: 'run', index: 2 })
    expect(reducePaletteKey({ key: 'Escape', index: 2, count: 4 })).toEqual({ type: 'close' })
    expect(reducePaletteKey({ key: 'a', index: 2, count: 4 })).toEqual({ type: 'ignore' })
    expect(reducePaletteKey({ key: 'Shift', index: 2, count: 4 })).toEqual({ type: 'ignore' })
  })

  it('never runs or moves on an empty list', () => {
    expect(reducePaletteKey({ key: 'Enter', index: 0, count: 0 })).toEqual({ type: 'ignore' })
    expect(reducePaletteKey({ key: 'ArrowDown', index: 0, count: 0 })).toEqual({ type: 'move', index: 0 })
    expect(reducePaletteKey({ key: 'Escape', index: 0, count: 0 })).toEqual({ type: 'close' })
  })

  it('normalizes any index into range', () => {
    expect(normalizePaletteIndex(0, 0)).toBe(0)
    expect(normalizePaletteIndex(-1, 3)).toBe(2)
    expect(normalizePaletteIndex(4, 3)).toBe(1)
    expect(normalizePaletteIndex(Number.NaN, 3)).toBe(0)
  })

  it('toggles open/close on ⌘K / Ctrl+K and ignores everything else', () => {
    expect(paletteShortcutAction({ key: 'k', metaKey: true, open: false })).toBe('open')
    expect(paletteShortcutAction({ key: 'K', ctrlKey: true, open: false })).toBe('open')
    expect(paletteShortcutAction({ key: 'k', metaKey: true, open: true })).toBe('close')
    expect(paletteShortcutAction({ key: 'k', open: false })).toBe('ignore')
    expect(paletteShortcutAction({ key: 'j', metaKey: true, open: false })).toBe('ignore')
    expect(paletteShortcutAction({ key: 'Escape', open: true })).toBe('ignore')
  })
})

describe('「只看 AI 运行中」 filter machinery', () => {
  it('highlights running nodes and running-session owners, keeping internal edges', () => {
    const board = snapshot()
    const running = runningNodesMatch(board, null)
    expect([...running.nodeIds]).toEqual(['design'])
    expect(running.active).toBe(true)
    expect(running.edgeIds.size).toBe(0) // impl is not running → edge dimmed

    board.nodes[1] = summary('impl', { title: '实现功能', status: 'ready', owner_session: 's-live' })
    const withSession = runningNodesMatch(board, new Set(['s-live']))
    expect(withSession.nodeIds.has('impl')).toBe(true)
    expect(withSession.edgeIds.size).toBe(1)
    expect(withSession.filter).toBe('active')
  })

  it('stays inactive when nothing runs', () => {
    const idle = snapshot()
    idle.nodes = idle.nodes.map((node) => ({ ...node, status: 'pending' as const, owner_session: null }))
    expect(runningNodesMatch(idle, new Set()).active).toBe(false)
    expect(runningNodesMatch(null, null).active).toBe(false)
  })
})

describe('CommandPalette server render', () => {
  it('renders the search box, grouped commands and data hooks when open', () => {
    const html = renderToStaticMarkup(
      React.createElement(CommandPalette, {
        open: true,
        snapshot: snapshot(),
        boards,
        activeBoardId: 'board-1',
        viewMode: 'canvas' as const,
        unreadCount: 2,
        runningCount: 1,
        onClose() {},
        onRun() {},
      }),
    )
    expect(html).toContain('data-cc-command')
    expect(html).toContain('aria-label="命令面板"')
    expect(html).toContain('aria-label="命令面板搜索"')
    expect(html).toContain('data-command-group="board"')
    expect(html).toContain('data-command-group="view"')
    expect(html).toContain('data-command-group="action"')
    expect(html).not.toContain('data-command-group="node"')
    expect(html).toContain('data-command-id="view-frontier"')
    expect(html).toContain('data-command-id="view-unread"')
    expect(html).toContain('data-command-id="arrange"')
    expect(html).toContain('data-command-id="board:board-1"')
    expect(html).toContain('当前画板')
    expect(html).toContain('条命令')
  })

  it('renders nothing while closed', () => {
    const html = renderToStaticMarkup(
      React.createElement(CommandPalette, {
        open: false,
        snapshot: snapshot(),
        onClose() {},
        onRun() {},
      }),
    )
    expect(html).toBe('')
  })
})
