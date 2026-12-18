/**
 * Stage 3.1 — 协同待办 / 回放条 (catch-up bar).
 *
 * A compact, low-noise overlay above the canvas: one 36px line with the
 * canonical summary; four or more rows start collapsed so the bar never eats
 * a narrow sidebar. One line with the
 * canonical summary (`catchUpSummaryText`), `‹ 上一处 / 下一处 ›`,
 * `全部已读` and `收起 / 展开`, plus — once expanded — at most six scrollable
 * rows. Gate rows expose inline 通过 / 驳回; both go through the panel's
 * existing gate path (`store.patch([{ op: 'gate_decision', … }])` and the
 * reject modal), so no board data is ever changed from local-only state.
 *
 * Collapsed state is per board and persisted through the injectable
 * `catchUp.ts` storage helpers (SSR-safe: no `localStorage` access at import
 * time, and no-op without storage).
 */
import React, { useCallback, useEffect, useState } from 'react'
import { cn } from './util'
import {
  catchUpBreakdownText,
  catchUpCounts,
  catchUpItemAt,
  catchUpKindLabel,
  catchUpSummaryText,
  loadCatchUpCollapsed,
  nextCatchUpIndex,
  resolveCatchUpItem,
  saveCatchUpCollapsed,
  type CatchUpItem,
  type CatchUpStorage,
} from './catchup'

export interface CatchUpBarProps {
  /** Current board id (scopes the collapsed flag). */
  boardId: string
  items: readonly CatchUpItem[]
  /** Highlighted row; defaults to the first item. */
  currentId?: string | null
  /** Injectable storage for tests / previews; omit for `localStorage`. */
  storage?: CatchUpStorage | null
  onSelect(item: CatchUpItem): void
  /** `‹ 上一处 / 下一处 ›`; defaults to `onSelect` of the target item. */
  onNavigate?(item: CatchUpItem, direction: 'next' | 'prev'): void
  onApprove?(nodeId: string): void
  onReject?(nodeId: string): void
  /** 「全部已读」: clear every unread marker of the board. */
  onMarkAllRead?(): void
}

export function CatchUpBar({
  boardId,
  items,
  currentId,
  storage,
  onSelect,
  onNavigate,
  onApprove,
  onReject,
  onMarkAllRead,
}: CatchUpBarProps) {
  // A long queue (audit R4) starts collapsed: the one-line summary already
  // carries the counts, and 4+ rows on a 480px sidebar would cover the canvas.
  const [collapsed, setCollapsed] = useState<boolean>(() =>
    loadCatchUpCollapsed(boardId, storage, items.length),
  )

  // Re-read the per-board flag when the panel switches boards.
  useEffect(() => {
    setCollapsed(loadCatchUpCollapsed(boardId, storage, items.length))
  }, [boardId]) // eslint-disable-line react-hooks/exhaustive-deps

  const toggle = useCallback(() => {
    const next = !collapsed
    setCollapsed(next)
    saveCatchUpCollapsed(boardId, next, storage)
  }, [boardId, collapsed, storage])

  const counts = catchUpCounts(items)
  const active = resolveCatchUpItem(items, currentId ?? null)
  const summary = catchUpSummaryText(items)
  const breakdown = catchUpBreakdownText(items)

  const navigate = useCallback(
    (direction: 'next' | 'prev') => {
      const index = nextCatchUpIndex(items, active?.id ?? null, direction)
      const target = catchUpItemAt(items, index)
      if (!target) return
      if (onNavigate) onNavigate(target, direction)
      else onSelect(target)
    },
    [active?.id, items, onNavigate, onSelect],
  )

  if (!items || items.length === 0) return null

  return (
    <div
      className={cn('cc-catchup', collapsed && 'cc-catchup-collapsed')}
      data-cc-catchup
      data-collapsed={collapsed ? 'true' : 'false'}
      data-total={counts.total}
      data-unread={counts.unread}
      role="region"
      aria-label="协同待办"
    >
      <div className="cc-catchup-bar" role="toolbar" aria-label="协同待办操作">
        <span className="cc-catchup-summary" title={summary}>
          <span className="cc-catchup-total">{`🔔 ${counts.total} 处待回看`}</span>
          <span className="cc-catchup-breakdown">{breakdown}</span>
        </span>
        <span className="cc-catchup-spacer" aria-hidden="true" />
        <button
          type="button"
          className="cc-catchup-nav"
          data-catchup-nav="prev"
          aria-label="上一处待办"
          title="上一处待办"
          onClick={() => navigate('prev')}
        >
          <span className="cc-catchup-nav-icon" aria-hidden="true">
            ‹
          </span>
          <span className="cc-catchup-nav-label">上一处</span>
        </button>
        <button
          type="button"
          className="cc-catchup-nav"
          data-catchup-nav="next"
          aria-label="下一处待办"
          title="下一处待办"
          onClick={() => navigate('next')}
        >
          <span className="cc-catchup-nav-label">下一处</span>
          <span className="cc-catchup-nav-icon" aria-hidden="true">
            ›
          </span>
        </button>
        <button
          type="button"
          className="cc-catchup-read"
          data-catchup-action="read-all"
          title="把当前画板的未读变更全部标记为已读"
          disabled={!onMarkAllRead || counts.unread === 0}
          onClick={() => onMarkAllRead?.()}
        >
          全部已读
        </button>
        <button
          type="button"
          className="cc-catchup-toggle"
          data-catchup-action="toggle"
          aria-expanded={!collapsed}
          title={collapsed ? '展开待办明细' : '收起待办明细'}
          onClick={toggle}
        >
          {collapsed ? '展开' : '收起'}
        </button>
      </div>

      {collapsed ? null : (
        <div className="cc-catchup-list" role="list" aria-label="待办明细">
          {items.map((item) => {
            const isActive = active?.id === item.id
            return (
              <div
                key={item.id}
                className={cn('cc-catchup-row', isActive && 'cc-catchup-row-active')}
                data-item-id={item.id}
                data-kind={item.kind}
                role="listitem"
                aria-current={isActive ? 'true' : undefined}
              >
                <button
                  type="button"
                  className="cc-catchup-row-main"
                  title={`${catchUpKindLabel(item.kind)}：${item.title}${item.detail ? ` · ${item.detail}` : ''}`}
                  onClick={() => onSelect(item)}
                >
                  <span className="cc-catchup-row-kind">{catchUpKindLabel(item.kind)}</span>
                  <span className="cc-catchup-row-title">{item.title}</span>
                  {item.detail ? <span className="cc-catchup-row-detail">{item.detail}</span> : null}
                </button>
                {item.kind === 'gate' && item.canDecide && item.nodeId ? (
                  <span className="cc-catchup-row-actions">
                    <button
                      type="button"
                      className="cc-catchup-act cc-catchup-act-approve"
                      data-catchup-gate="approve"
                      data-node-id={item.nodeId}
                      title="通过审批门（写入画板记录）"
                      onClick={() => onApprove?.(item.nodeId as string)}
                    >
                      通过
                    </button>
                    <button
                      type="button"
                      className="cc-catchup-act cc-catchup-act-reject"
                      data-catchup-gate="reject"
                      data-node-id={item.nodeId}
                      title="驳回审批门（填写原因并回退回环节点）"
                      onClick={() => onReject?.(item.nodeId as string)}
                    >
                      驳回
                    </button>
                  </span>
                ) : null}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
