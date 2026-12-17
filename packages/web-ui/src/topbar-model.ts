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

export interface MoreMenuIndicators {
  /** A status/alert filter is applied (shown as a dot on the ⋯ button). */
  filterActive: boolean
  /** At least one item needs a human (shown as the attention badge). */
  attentionActive: boolean
  /** Whether the ⋯ button shows its small indicator dot. */
  dot: boolean
}

export function moreMenuIndicators(statusFilter: StatusFilter, attentionTotal: number): MoreMenuIndicators {
  const filterActive = statusFilter !== 'all'
  const attentionActive = Number.isFinite(attentionTotal) && attentionTotal > 0
  return { filterActive, attentionActive, dot: filterActive }
}
