/**
 * Pure helpers for the rebuilt topbar: connection wording, compact progress
 * text and the active-state indicators shown on the resident buttons.
 */
import { STATUS_FILTERS, type BoardProgress, type StatusFilter } from './collab'
import type { ConnectionStatus } from './store'

export interface ConnectionMeta {
  label: string
  title: string
}

export function connectionMeta(connection: ConnectionStatus): ConnectionMeta {
  switch (connection) {
    case 'online':
      return { label: '实时同步', title: '已通过 SSE 与画板服务保持实时同步' }
    case 'connecting':
      return { label: '连接中…', title: '正在建立实时连接…' }
    case 'reconnecting':
      return { label: '重连中…', title: '实时连接断开，正在自动重连…' }
    default:
      return { label: '离线', title: '尚未连接实时通道' }
  }
}

export function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(100, value))
}

/** Compact `done/total` label for the board switch badge. */
export function progressText(done: number, total: number): string {
  const safeDone = Number.isFinite(done) ? Math.max(0, done) : 0
  const safeTotal = Number.isFinite(total) ? Math.max(0, total) : 0
  return `${safeDone}/${safeTotal}`
}

/** Clamped, rounded completion percentage for the tiny in-button track. */
export function progressPercent(done: number, total: number): number {
  if (!Number.isFinite(done) || !Number.isFinite(total) || total <= 0) return 0
  return Math.round(clampPercent((done / total) * 100))
}

/** Detailed progress tooltip previously on `.cc-top-progress`. */
export function progressBreakdown(progress: BoardProgress | null | undefined): string {
  if (!progress) return ''
  const c = progress.counts
  return `完成 ${progress.done}/${progress.total} · 待开始 ${c.pending} · 可执行 ${c.ready} · 进行中 ${c.running} · 待审批 ${c.waiting_review} · 阻塞 ${c.blocked} · 失败 ${c.failed}`
}

export function statusFilterLabel(filter: StatusFilter): string {
  return STATUS_FILTERS.find((item) => item.id === filter)?.label ?? '全部'
}

export interface MenuFilterOption {
  id: StatusFilter
  label: string
  title: string
}

/**
 * Filter radio rows shown in the ⋯ menu and the standalone filter popover.
 * Delegates to {@link STATUS_FILTERS} so a new filter (e.g. `frontier`) is
 * picked up by every entry point at once.
 */
export function menuFilterOptions(): MenuFilterOption[] {
  return STATUS_FILTERS.map((filter) => ({ id: filter.id, label: filter.label, title: filter.title }))
}

export type RecentChangeActionId = 'focus' | 'mark-read'

export interface RecentChangeRow {
  id: RecentChangeActionId
  label: string
  title: string
  /** Unread node count shown next to the row (0 disables both rows). */
  count: number
  disabled: boolean
  /** Pressed state of the transient 「聚焦最近变动」 toggle. */
  pressed: boolean
}

export interface RecentChangeMenu {
  hint: string
  count: number
  rows: RecentChangeRow[]
}

/**
 * 「最近变动」 section of the ⋯ menu (Stage B1): unread count, the transient
 * focus toggle and 「标记已读」. Pure so the disabled/count behaviour is
 * testable without rendering the menu.
 */
export function recentChangeMenu(options: { unreadCount: number; focused?: boolean }): RecentChangeMenu {
  const raw = Number.isFinite(options?.unreadCount) ? Math.floor(options.unreadCount) : 0
  const count = Math.max(0, raw)
  const focused = Boolean(options?.focused)
  const disabled = count === 0
  return {
    hint: count > 0 ? `未读 ${count}` : '暂无未读',
    count,
    rows: [
      {
        id: 'focus',
        label: '聚焦最近变动',
        title: disabled
          ? '当前没有未读的外部 / AI 变动'
          : `只看 ${count} 个自上次查看以来被外部 / AI 修改的节点（再次点击取消）`,
        count,
        disabled,
        pressed: focused,
      },
      {
        id: 'mark-read',
        label: '标记已读',
        title: disabled ? '没有需要标记的未读变动' : `把当前画板的 ${count} 个未读变动全部标记为已读`,
        count,
        disabled,
        pressed: false,
      },
    ],
  }
}

export type AttentionActionId = 'all' | 'locate-issue' | 'frontier'

export interface AttentionActionOption {
  id: AttentionActionId
  label: string
  title: string
  primary: boolean
  disabled: boolean
}

/**
 * Footer actions of the 「需我处理」 popover. `frontier` is the Stage 3.1
 * one-click push-frontier focus: it switches the status filter to `frontier`
 * and (when a target exists) locates the first frontier node.
 */
export function attentionActions(options: {
  hasSnapshot: boolean
  hasPrimaryNode: boolean
}): AttentionActionOption[] {
  const hasSnapshot = Boolean(options.hasSnapshot)
  return [
    {
      id: 'all',
      label: '查看全部待办',
      title: '打开提议与预览面板处理全部待办',
      primary: true,
      disabled: !hasSnapshot,
    },
    {
      id: 'locate-issue',
      label: '定位问题节点',
      title: '定位到第一个阻塞 / 失败或待评审节点',
      primary: false,
      disabled: !options.hasPrimaryNode,
    },
    {
      id: 'frontier',
      label: '聚焦当前前沿',
      title: '高亮 ready / 进行中 / 待评审 / 阻塞 / 失败节点及其直接上游连线，淡化已完成与远期待开始节点',
      primary: false,
      disabled: !hasSnapshot,
    },
  ]
}

export interface MoreMenuIndicators {
  /** A status/alert filter is applied (shown as a dot on the ⋯ button). */
  filterActive: boolean
  /** At least one item needs a human (shown as the attention badge). */
  attentionActive: boolean
  /** Whether the ⋯ button shows its small indicator dot. */
  dot: boolean
}

export function moreMenuIndicators(
  statusFilter: StatusFilter,
  attentionTotal: number,
  options?: { recentFocused?: boolean },
): MoreMenuIndicators {
  const filterActive = statusFilter !== 'all'
  const attentionActive = Number.isFinite(attentionTotal) && attentionTotal > 0
  // The ⋯ dot also flags the transient 「聚焦最近变动」 filter.
  const recentActive = Boolean(options?.recentFocused)
  return { filterActive, attentionActive, dot: filterActive || recentActive }
}
