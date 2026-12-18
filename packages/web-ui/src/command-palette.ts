/**
 * Stage 3.2 — 画布快捷命令面板 (Cmd/Ctrl+K) command model.
 *
 * Pure module: builds the grouped command list, filters it, maps the five view
 * filters onto the existing canvas filter machinery and reduces keyboard input.
 * No React / DOM, so the whole palette keyboard + ordering contract is unit
 * tested without jsdom; the component only renders this list and dispatches.
 *
 * Command order is deterministic: 节点/便签 (fuzzy `searchBoard` hits, only
 * while a query is typed) → 画板 → 视角 → 视图与操作, following
 * {@link PALETTE_GROUPS}. Static groups are filtered by the same query as the
 * node hits so typing narrows everything at once.
 */
import type { BoardListing, BoardSnapshot } from '@dsh-weaveflow/core/protocol'
import { searchBoard, type StatusFilter } from './collab'

/* ------------------------------------------------------------------ */
/* Groups                                                              */
/* ------------------------------------------------------------------ */

export type PaletteGroupId = 'node' | 'board' | 'view' | 'action'

/** Display order of the palette groups (also the keyboard-nav order). */
export const PALETTE_GROUPS: readonly { id: PaletteGroupId; label: string }[] = [
  { id: 'node', label: '节点 / 便签' },
  { id: 'board', label: '画板' },
  { id: 'view', label: '视角' },
  { id: 'action', label: '视图与操作' },
]

/* ------------------------------------------------------------------ */
/* Commands                                                            */
/* ------------------------------------------------------------------ */

/** Everything the palette can do; the component dispatches on `type`. */
export type PaletteAction =
  | { type: 'focus'; kind: 'node' | 'sticky'; id: string }
  | { type: 'switch-board'; boardId: string }
  | { type: 'status-filter'; filter: StatusFilter }
  | { type: 'focus-recent' }
  | { type: 'running-filter' }
  | { type: 'view'; mode: 'canvas' | 'list' }
  | { type: 'create-node' }
  | { type: 'arrange' }
  | { type: 'export' }

export interface PaletteCommand {
  id: string
  group: PaletteGroupId
  title: string
  detail?: string
  /** Extra searchable text (ids, tags, field names, filter keys). */
  keywords?: string[]
  shortcut?: string
  disabled?: boolean
  action: PaletteAction
}

export interface PaletteGroup {
  id: PaletteGroupId
  label: string
  items: PaletteCommand[]
}

/* ------------------------------------------------------------------ */
/* View filters (maps onto statusFilter / recent focus / running view) */
/* ------------------------------------------------------------------ */

export type PaletteFilterId = 'frontier' | 'issues' | 'review' | 'unread' | 'running'

export interface PaletteViewSpec {
  id: PaletteFilterId
  commandId: string
  title: string
  detail: string
}

export const PALETTE_VIEW_SPECS: readonly PaletteViewSpec[] = [
  {
    id: 'frontier',
    commandId: 'view-frontier',
    title: '聚焦当前前沿',
    detail: '高亮就绪 / 进行中 / 待评审 / 阻塞 / 失败的节点及其直接上游',
  },
  {
    id: 'issues',
    commandId: 'view-issues',
    title: '只看阻塞与异常',
    detail: '阻塞、失败、源文件缺失或存在解析问题的节点',
  },
  {
    id: 'review',
    commandId: 'view-review',
    title: '只看待审批',
    detail: '等待人工评审的审批门与节点',
  },
  {
    id: 'unread',
    commandId: 'view-unread',
    title: '聚焦未读变更',
    detail: '只高亮上次查看以来被外部 / AI 改动的节点',
  },
  {
    id: 'running',
    commandId: 'view-running',
    title: '只看 AI 运行中',
    detail: '只高亮运行中的节点及其负责人会话',
  },
]

/**
 * The four status filters go through `statusFilter`; 「未读变更」 reuses the
 * transient recent focus and 「AI 运行中」 the transient running filter.
 */
export function viewFilterAction(id: PaletteFilterId): PaletteAction {
  switch (id) {
    case 'unread':
      return { type: 'focus-recent' }
    case 'running':
      return { type: 'running-filter' }
    case 'issues':
      return { type: 'status-filter', filter: 'issues' }
    case 'review':
      return { type: 'status-filter', filter: 'review' }
    case 'frontier':
      return { type: 'status-filter', filter: 'frontier' }
    default:
      return { type: 'status-filter', filter: 'frontier' }
  }
}

/* ------------------------------------------------------------------ */
/* Build                                                               */
/* ------------------------------------------------------------------ */

export interface PaletteInput {
  snapshot: BoardSnapshot | null | undefined
  boards?: readonly BoardListing[]
  activeBoardId?: string | null
  viewMode?: 'canvas' | 'list'
  /** Typed query; empty shows only the static groups. */
  query?: string
  unreadCount?: number
  runningCount?: number
  /** Max fuzzy node/sticky hits (default 8, capped by `searchBoard`). */
  nodeLimit?: number
}

function oneLine(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
}

function tokenize(query: unknown): string[] {
  return String(query ?? '')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
}

/** True when every whitespace token appears in the command's searchable text. */
export function commandMatchesQuery(command: PaletteCommand, query: string): boolean {
  const tokens = tokenize(query)
  if (tokens.length === 0) return true
  const haystack = [command.title, command.detail ?? '', ...(command.keywords ?? [])]
    .join(' ')
    .toLowerCase()
  return tokens.every((token) => haystack.includes(token))
}

/** Filter commands by a query (empty query keeps everything). */
export function filterPaletteCommands(
  commands: readonly PaletteCommand[] | null | undefined,
  query: string,
): PaletteCommand[] {
  const list = (commands ?? []).filter(Boolean)
  const tokens = tokenize(query)
  if (tokens.length === 0) return [...list]
  return list.filter((command) => commandMatchesQuery(command, query))
}

function nodeCommands(
  snapshot: BoardSnapshot | null | undefined,
  query: string,
  nodeLimit: number,
  tokens: string[],
): PaletteCommand[] {
  if (!snapshot || query.trim() === '') return []
  return searchBoard(snapshot, query, { limit: nodeLimit }).map((hit) => ({
    id: `${hit.kind}:${hit.id}`,
    group: 'node',
    title: hit.title,
    detail: [hit.kind === 'sticky' ? '便签' : '节点', hit.snippet].filter(Boolean).join(' · '),
    // Keep the raw query tokens so the palette-level re-filter never drops a
    // hit that `searchBoard` matched by subsequence (e.g. "rch" → research).
    keywords: [hit.id, hit.field, ...tokens],
    action: { type: 'focus', kind: hit.kind, id: hit.id },
  }))
}

function boardCommands(
  boards: readonly BoardListing[] | undefined,
  activeBoardId: string | null | undefined,
): PaletteCommand[] {
  return (boards ?? [])
    .filter((board) => Boolean(board && board.id))
    .map((board) => {
      const current = board.id === activeBoardId
      const detail = [
        current ? '当前画板' : `${board.node_count ?? 0} 个节点 · ${board.done_count ?? 0} 完成`,
        board.archived ? '已归档' : '',
        board.paused ? '已暂停' : '',
        board.id,
      ]
        .filter(Boolean)
        .join(' · ')
      return {
        id: `board:${board.id}`,
        group: 'board' as const,
        title: oneLine(board.title) || board.id,
        detail,
        keywords: [board.id],
        action: { type: 'switch-board' as const, boardId: board.id },
      }
    })
}

function viewCommands(unreadCount: number, runningCount: number): PaletteCommand[] {
  return PALETTE_VIEW_SPECS.map((spec) => {
    const count = spec.id === 'unread' ? unreadCount : spec.id === 'running' ? runningCount : null
    const detail = count !== null && count > 0 ? `${spec.detail}（${count}）` : spec.detail
    const disabled = (spec.id === 'unread' && unreadCount <= 0) || (spec.id === 'running' && runningCount <= 0)
    return {
      id: spec.commandId,
      group: 'view' as const,
      title: spec.title,
      detail,
      keywords: [spec.id],
      disabled,
      action: viewFilterAction(spec.id),
    }
  })
}

function actionCommands(
  snapshot: BoardSnapshot | null | undefined,
  viewMode: 'canvas' | 'list',
  nodeCount: number,
): PaletteCommand[] {
  const hasBoard = Boolean(snapshot)
  const viewTarget = viewMode === 'list' ? 'canvas' : 'list'
  return [
    {
      id: viewTarget === 'list' ? 'view-list' : 'view-canvas',
      group: 'action',
      title: viewTarget === 'list' ? '切换到清单视图' : '切换到画布视图',
      detail: viewTarget === 'list' ? '按分组与拓扑顺序查看节点' : '在流程画布上查看、拖拽与连线',
      action: { type: 'view', mode: viewTarget },
    },
    {
      id: 'create-node',
      group: 'action',
      title: '新建步骤节点',
      detail: '在当前画板已有节点的右侧创建并选中一个步骤节点',
      disabled: !hasBoard,
      action: { type: 'create-node' },
    },
    {
      id: 'arrange',
      group: 'action',
      title: '自动整理画板布局',
      detail: '用 ELK 重新排布全部节点（可 Ctrl+Z 撤销）',
      disabled: nodeCount < 2,
      action: { type: 'arrange' },
    },
    {
      id: 'export',
      group: 'action',
      title: '导出 JSON Canvas',
      detail: '下载 .canvas 文件，可在其他白板工具中打开',
      disabled: !hasBoard,
      action: { type: 'export' },
    },
  ]
}

/**
 * Full palette model for one render: node hits first (only while typing), then
 * boards, view filters and actions. The list is already filtered by `query`.
 */
export function buildPaletteCommands(input: PaletteInput): PaletteCommand[] {
  const query = String(input.query ?? '').trim()
  const tokens = tokenize(query)
  const nodeLimit = Number.isFinite(input.nodeLimit)
    ? Math.max(1, Math.min(20, Math.trunc(input.nodeLimit as number)))
    : 8
  const nodes = nodeCommands(input.snapshot, query, nodeLimit, tokens)
  const staticCommands = [
    ...boardCommands(input.boards, input.activeBoardId ?? input.snapshot?.board.id ?? null),
    ...viewCommands(
      Number.isFinite(input.unreadCount) ? Math.max(0, Math.trunc(input.unreadCount as number)) : 0,
      Number.isFinite(input.runningCount) ? Math.max(0, Math.trunc(input.runningCount as number)) : 0,
    ),
    ...actionCommands(
      input.snapshot,
      input.viewMode === 'list' ? 'list' : 'canvas',
      (input.snapshot?.nodes ?? []).length,
    ),
  ]
  return [...nodes, ...(query ? filterPaletteCommands(staticCommands, query) : staticCommands)]
}

/* ------------------------------------------------------------------ */
/* Grouping (render + keyboard order)                                  */
/* ------------------------------------------------------------------ */

/** Non-empty groups in display order (empty groups disappear entirely). */
export function groupPaletteCommands(commands: readonly PaletteCommand[] | null | undefined): PaletteGroup[] {
  const list = (commands ?? []).filter(Boolean)
  const groups: PaletteGroup[] = []
  for (const meta of PALETTE_GROUPS) {
    const items = list.filter((command) => command.group === meta.id)
    if (items.length > 0) groups.push({ id: meta.id, label: meta.label, items })
  }
  return groups
}

/** Flattened commands in on-screen order; index = keyboard cursor. */
export function flattenPaletteCommands(groups: readonly PaletteGroup[] | null | undefined): PaletteCommand[] {
  const out: PaletteCommand[] = []
  for (const group of groups ?? []) {
    if (group && Array.isArray(group.items)) out.push(...group.items)
  }
  return out
}

/* ------------------------------------------------------------------ */
/* Keyboard reducer                                                    */
/* ------------------------------------------------------------------ */

/** Wrap an arbitrary index into `[0, count)`; 0 when the list is empty. */
export function normalizePaletteIndex(index: number, count: number): number {
  if (!Number.isFinite(count) || Math.trunc(count) <= 0) return 0
  const total = Math.trunc(count)
  const at = Number.isFinite(index) ? Math.trunc(index) : 0
  return ((at % total) + total) % total
}

export type PaletteKeyOutcome =
  | { type: 'move'; index: number }
  | { type: 'run'; index: number }
  | { type: 'close' }
  | { type: 'ignore' }

/**
 * Panel-level ⌘K / Ctrl+K contract: opens when closed, closes when open, and
 * leaves every other key alone. Kept pure so the shortcut is tested with the
 * rest of the keyboard model instead of only through the DOM listener.
 */
export function paletteShortcutAction(input: {
  key: string
  metaKey?: boolean
  ctrlKey?: boolean
  open: boolean
}): 'open' | 'close' | 'ignore' {
  const mod = Boolean(input?.metaKey || input?.ctrlKey)
  if (!mod || String(input?.key ?? '').toLowerCase() !== 'k') return 'ignore'
  return input.open ? 'close' : 'open'
}

/**
 * Keyboard contract: ↑/↓ wrap around, Home/End jump, Enter runs the highlighted
 * command, Esc closes, everything else is left to the input (typing filters).
 */
export function reducePaletteKey(input: { key: string; index: number; count: number }): PaletteKeyOutcome {
  const count = Number.isFinite(input?.count) ? Math.max(0, Math.trunc(input.count)) : 0
  const key = String(input?.key ?? '')
  const index = normalizePaletteIndex(input?.index, count)
  if (key === 'Escape') return { type: 'close' }
  if (key === 'Enter') return count > 0 ? { type: 'run', index } : { type: 'ignore' }
  if (key === 'ArrowDown') return { type: 'move', index: count > 0 ? (index + 1) % count : 0 }
  if (key === 'ArrowUp') return { type: 'move', index: count > 0 ? (index - 1 + count) % count : 0 }
  if (key === 'Home') return { type: 'move', index: 0 }
  if (key === 'End') return { type: 'move', index: count > 0 ? count - 1 : 0 }
  return { type: 'ignore' }
}

/* ------------------------------------------------------------------ */
/* Copy                                                                */
/* ------------------------------------------------------------------ */

export const PALETTE_PLACEHOLDER = '搜索节点、便签、画板或命令…'

export const PALETTE_FOOTER_HINT = '↑↓ 选择 · Enter 执行 · Esc 关闭'

export function paletteEmptyText(query: string): string {
  return query.trim()
    ? '没有匹配的节点或命令，试试标题、标签、ID、负责人或「前沿 / 阻塞 / 待审 / 未读 / 运行中」'
    : '输入关键词搜索节点、便签、画板与命令'
}
