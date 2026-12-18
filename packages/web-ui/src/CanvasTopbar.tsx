/**
 * Rebuilt topbar for the narrow DSH right sidebar.
 *
 * Resident row (≤44px) keeps only four controls:
 *   1. board switch + compact `done/total` progress badge (opens board menu)
 *   2. 画布 / 清单 view toggle
 *   3. 「需我处理」 attention button + live count badge (opens popover)
 *   4. 「⋯」 more menu (lens, quick locate/activity/undo/redo, filters,
 *      phase jump, canvas ops, connection detail)
 *
 * All secondary controls now live inside the ⋯ menu / popovers; the search and
 * activity popovers themselves stay in CanvasPanel (anchored to the panel, not
 * to the menu) so they survive the menu unmounting. This component owns only
 * topbar-local overlay state (board menu, more menu, attention popover, filter
 * panel popover) and closes it on outside click, Esc and route (board) change.
 */
import React, { useEffect, useState } from 'react'
import type { BoardListing, BoardSnapshot, SessionInfo } from '@dsh-weaveflow/core/protocol'
import { AttentionPopover } from './AttentionPopover'
import {
  ATTENTION_BUTTON_LABEL,
  type AttentionSummary,
} from './attention'
import { frontierFocusTarget, type BoardProgress, type StatusFilter } from './collab'
import type { PhaseInfo } from './phases'
import {
  connectionMeta,
  menuFilterOptions,
  moreMenuIndicators,
  progressBreakdown,
  progressPercent,
  progressText,
  recentChangeMenu,
  statusFilterLabel,
} from './topbar-model'
import { Spinner } from './ui'
import { cn } from './util'
import type { ConnectionStatus, Lens } from './store'
import type { ProposalsTab } from './types'
import {
  CanvasIcon,
  IconActivity,
  IconAlert,
  IconBell,
  IconCanvas,
  IconCheck,
  IconChevronDown,
  IconExternal,
  IconEye,
  IconEyeOff,
  IconFilter,
  IconInfo,
  IconLayers,
  IconList,
  IconMessage,
  IconMore,
  IconPause,
  IconPencil,
  IconPin,
  IconPlay,
  IconPlus,
  IconRedo,
  IconRefresh,
  IconSearch,
  IconSettings,
  IconTrash,
  IconUndo,
  IconUser,
} from './icons'

const LENS_OPTIONS: Array<{ id: Lens; label: string; icon: React.ReactNode; title: string }> = [
  { id: 'status', label: '状态', icon: <IconInfo size={13} />, title: '按节点状态着色' },
  { id: 'owner', label: '负责人', icon: <IconUser size={13} />, title: '按负责人着色' },
  { id: 'review', label: '评审', icon: <IconMessage size={13} />, title: '突出评审结论、批注与告警' },
]

export interface CanvasTopbarProps {
  boards: BoardListing[]
  activeBoardId: string | null
  activeBoard: BoardListing | null
  snap: BoardSnapshot | null
  progress: BoardProgress
  attention: AttentionSummary
  phases: PhaseInfo[]
  sessions: SessionInfo[]
  viewMode: 'canvas' | 'list'
  lens: Lens
  showThumbs: boolean
  connection: ConnectionStatus
  syncing: boolean
  syncError: string | null
  statusFilter: StatusFilter
  filterCounts: Record<StatusFilter, number>
  defaultProposalsTab: ProposalsTab
  searchOpen: boolean
  activityOpen: boolean
  proposalsOpen: boolean
  /** Nodes changed externally/AI since the last look (Stage B1). */
  recentUnread?: number
  /** Whether the transient 「聚焦最近变动」 filter is applied. */
  recentFocused?: boolean
  /** True while a JSON Canvas export request is in flight. */
  exportBusy?: boolean

  onSwitchView: (mode: 'canvas' | 'list') => void
  onSetLens: (lens: Lens) => void
  onToggleThumbs: () => void
  onTogglePaused: () => void
  onRefresh: () => void
  onOpenSettings: () => void
  onUndo: () => void
  onRedo: () => void
  onOpenSearch: () => void
  /** ⌘K command palette (Stage 3.2); omitted in SSR/snapshot renders. */
  onOpenCommand?: () => void
  onToggleActivity: () => void
  onSetStatusFilter: (filter: StatusFilter) => void
  onFocusPhase: (groupId: string) => void
  onSelectBoard: (boardId: string) => void
  onCreateBoard: () => void
  onRenameBoard: (board: BoardListing) => void
  onTogglePin: (board: BoardListing) => void
  onToggleArchive: (board: BoardListing) => void
  onDeleteBoard: (board: BoardListing) => void
  onOpenProposals: (tab?: ProposalsTab) => void
  onOpenPreview: (previewId: string) => void
  onLocateNode: (nodeId: string) => void
  /** 「聚焦最近变动」: dim everything except unread nodes. */
  onFocusRecent?: () => void
  /** 「标记已读」: clear every unread marker of the board. */
  onMarkRecentRead?: () => void
  /** 「导出 JSON Canvas (.canvas)」. */
  onExportBoard?: () => void
}

/**
 * 「最近变动」 section of the ⋯ menu. Exported for SSR tests: it holds the
 * unread count, the focus toggle and 「标记已读」 without any panel state.
 */
export function RecentChangesMenu(props: {
  unread: number
  focused: boolean
  onFocus: () => void
  onMarkRead: () => void
}) {
  const menu = recentChangeMenu({ unreadCount: props.unread, focused: props.focused })
  return (
    <div className="cc-menu-section" role="group" aria-label="最近变动">
      <div className="cc-menu-heading">
        <span>最近变动</span>
        <span className="cc-menu-heading-hint">{menu.hint}</span>
      </div>
      <div className="cc-menu-recent">
        {menu.rows.map((row) => (
          <button
            key={row.id}
            type="button"
            role="menuitem"
            className={cn(
              'cc-context-item cc-menu-recent-item',
              row.id === 'focus' && row.pressed && 'cc-menu-recent-on',
            )}
            aria-pressed={row.id === 'focus' ? row.pressed : undefined}
            disabled={row.disabled}
            title={row.title}
            data-recent-action={row.id}
            data-recent-count={row.count}
            onClick={() => {
              if (row.disabled) return
              if (row.id === 'focus') props.onFocus()
              else props.onMarkRead()
            }}
          >
            {row.id === 'focus' ? <IconBell size={15} /> : <IconCheck size={15} />}
            {row.label}
            <span className="cc-menu-recent-count">{row.count}</span>
          </button>
        ))}
      </div>
    </div>
  )
}

export function CanvasTopbar(props: CanvasTopbarProps) {
  const {
    boards,
    activeBoardId,
    activeBoard,
    snap,
    progress,
    attention,
    phases,
    sessions,
    viewMode,
    lens,
    showThumbs,
    connection,
    syncing,
    syncError,
    statusFilter,
    filterCounts,
    defaultProposalsTab,
    searchOpen,
    activityOpen,
    proposalsOpen,
    recentUnread = 0,
    recentFocused = false,
    exportBusy = false,
  } = props

  const [boardMenuOpen, setBoardMenuOpen] = useState(false)
  const [boardMenuId, setBoardMenuId] = useState<string | null>(null)
  const [attentionOpen, setAttentionOpen] = useState(false)
  const [moreOpen, setMoreOpen] = useState(false)
  const [filterMenuOpen, setFilterMenuOpen] = useState(false)
  const [activePhaseId, setActivePhaseId] = useState<string | null>(null)

  const closeMenus = () => {
    setBoardMenuOpen(false)
    setBoardMenuId(null)
    setAttentionOpen(false)
    setMoreOpen(false)
    setFilterMenuOpen(false)
  }

  /* ---- close local popovers on route (board) change ------------------- */
  useEffect(() => {
    setBoardMenuOpen(false)
    setBoardMenuId(null)
    setAttentionOpen(false)
    setMoreOpen(false)
    setFilterMenuOpen(false)
  }, [activeBoardId])

  /* ---- keep local popovers closed when panel-level popovers open ----- */
  useEffect(() => {
    if (!searchOpen && !activityOpen && !proposalsOpen) return
    setBoardMenuOpen(false)
    setBoardMenuId(null)
    setAttentionOpen(false)
    setMoreOpen(false)
    setFilterMenuOpen(false)
  }, [searchOpen, activityOpen, proposalsOpen])

  /* ---- active phase follows the current phases list ------------------- */
  useEffect(() => {
    setActivePhaseId((prev) => (prev && phases.some((phase) => phase.id === prev) ? prev : (phases[0]?.id ?? null)))
  }, [phases])

  /* ---- Esc closes any topbar-local popover (capture, before canvas) --- */
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      if (!attentionOpen && !moreOpen && !filterMenuOpen && !boardMenuOpen && !boardMenuId) return
      event.preventDefault()
      event.stopPropagation()
      closeMenus()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [attentionOpen, moreOpen, filterMenuOpen, boardMenuOpen, boardMenuId])

  /* ---- outside click closes any topbar-local popover ------------------ */
  useEffect(() => {
    if (!attentionOpen && !moreOpen && !filterMenuOpen && !boardMenuOpen && !boardMenuId) return
    const onDown = (event: MouseEvent) => {
      const target = event.target as Element | null
      const closest = (selector: string): boolean =>
        Boolean(target && typeof target.closest === 'function' && target.closest(selector))
      if (boardMenuOpen && !closest('.cc-board-menu') && !closest('.cc-board-select')) setBoardMenuOpen(false)
      if (boardMenuId && !closest('.cc-board-option-menu')) setBoardMenuId(null)
      if (moreOpen && !closest('.cc-topbar-menu') && !closest('.cc-more-btn')) setMoreOpen(false)
      if (attentionOpen && !closest('.cc-attention-pop') && !closest('.cc-attention-btn')) setAttentionOpen(false)
      if (filterMenuOpen && !closest('.cc-filter-pop') && !closest('.cc-filter-panel-trigger')) setFilterMenuOpen(false)
    }
    document.addEventListener('mousedown', onDown, true)
    return () => document.removeEventListener('mousedown', onDown, true)
  }, [attentionOpen, moreOpen, filterMenuOpen, boardMenuOpen, boardMenuId])

  /* ---- derived display values ----------------------------------------- */
  const done = snap ? progress.done : (activeBoard?.done_count ?? 0)
  const total = snap ? progress.total : (activeBoard?.node_count ?? 0)
  const badgeText = progressText(done, total)
  const badgePercent = progressPercent(done, total)
  const badgeTitle = snap
    ? progressBreakdown(progress)
    : activeBoard
      ? `完成 ${done}/${total}`
      : ''
  const conn = connectionMeta(connection)
  const indicators = moreMenuIndicators(statusFilter, attention.total, { recentFocused })
  const primaryNode = attention.issues[0] ?? attention.gates[0] ?? null
  const frontierTargetId = snap ? frontierFocusTarget(snap) : null
  const activeFilterLabel = statusFilterLabel(statusFilter)

  const toggleBoardMenu = () => {
    setBoardMenuId(null)
    setMoreOpen(false)
    setAttentionOpen(false)
    setFilterMenuOpen(false)
    setBoardMenuOpen((open) => !open)
  }

  const toggleAttention = () => {
    setBoardMenuOpen(false)
    setBoardMenuId(null)
    setMoreOpen(false)
    setFilterMenuOpen(false)
    setAttentionOpen((open) => !open)
  }

  const toggleMore = () => {
    setBoardMenuOpen(false)
    setBoardMenuId(null)
    setAttentionOpen(false)
    setFilterMenuOpen(false)
    setMoreOpen((open) => !open)
  }

  const switchView = (mode: 'canvas' | 'list') => {
    closeMenus()
    props.onSwitchView(mode)
  }

  return (
    <header className="cc-topbar" aria-label="画布顶栏">
      <div className="cc-topbar-left">
        <div className="cc-board-switch">
          <button
            type="button"
            className="cc-board-select"
            aria-haspopup="menu"
            aria-expanded={boardMenuOpen}
            title="切换画板"
            onClick={toggleBoardMenu}
          >
            {activeBoard?.pinned ? (
              <IconPin size={12} className="cc-board-select-pin" />
            ) : (
              <CanvasIcon size={14} className="cc-board-select-icon" />
            )}
            <span className="cc-board-select-title">{activeBoard?.title || activeBoardId || '未选择画板'}</span>
            {activeBoard || snap ? (
              <span
                className="cc-board-select-count"
                title={badgeTitle || undefined}
                aria-label={`画板进度：完成 ${done} / ${total}`}
              >
                <span className="cc-board-select-count-text">{badgeText}</span>
                <span className="cc-board-select-count-track" aria-hidden="true">
                  <span className="cc-board-select-count-bar" style={{ width: `${badgePercent}%` }} />
                </span>
              </span>
            ) : null}
            <IconChevronDown size={13} className="cc-board-select-caret" />
          </button>

          {boardMenuOpen ? (
            <div
              className="cc-board-menu"
              role="menu"
              aria-label="画板列表"
              onMouseDown={(event) => event.stopPropagation()}
            >
              {boards.length === 0 ? <div className="cc-board-menu-empty">还没有画板</div> : null}
              {boards.map((board) => {
                const active = board.id === activeBoardId
                return (
                  <div className={cn('cc-board-option', active && 'cc-board-option-active')} key={board.id}>
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={active}
                      className="cc-board-option-main"
                      onClick={() => {
                        closeMenus()
                        if (!active) props.onSelectBoard(board.id)
                      }}
                      title={`${board.title || board.id} · ${board.node_count} 个节点${board.archived ? ' · 已归档' : ''}${board.paused ? ' · 已暂停' : ''}`}
                    >
                      {board.pinned ? <IconPin size={12} className="cc-board-option-pin" /> : null}
                      <span className="cc-board-option-title">{board.title || board.id}</span>
                      {board.error ? <IconAlert size={12} className="cc-board-option-warn" /> : null}
                      {board.archived ? <span className="cc-board-option-meta">归档</span> : null}
                      {board.paused ? <span className="cc-board-option-meta">暂停</span> : null}
                      <span className="cc-board-option-meta">
                        {board.done_count}/{board.node_count}
                      </span>
                    </button>
                    <button
                      type="button"
                      className="cc-board-option-more"
                      aria-label={`${board.title || board.id} 的画板操作`}
                      title="画板操作"
                      aria-haspopup="menu"
                      aria-expanded={boardMenuId === board.id}
                      onClick={(event) => {
                        event.stopPropagation()
                        setBoardMenuId((prev) => (prev === board.id ? null : board.id))
                      }}
                    >
                      <IconMore size={13} />
                    </button>
                    {boardMenuId === board.id ? (
                      <div
                        className="cc-board-option-menu cc-boardtab-menu"
                        role="menu"
                        onMouseDown={(event) => event.stopPropagation()}
                      >
                        <button
                          type="button"
                          role="menuitem"
                          className="cc-context-item"
                          onClick={() => {
                            setBoardMenuId(null)
                            setBoardMenuOpen(false)
                            props.onRenameBoard(board)
                          }}
                        >
                          <IconPencil size={13} />
                          重命名
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          className="cc-context-item"
                          onClick={() => {
                            setBoardMenuOpen(false)
                            setBoardMenuId(null)
                            props.onTogglePin(board)
                          }}
                        >
                          <IconPin size={13} />
                          {board.pinned ? '取消置顶' : '置顶画板'}
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          className="cc-context-item"
                          onClick={() => {
                            setBoardMenuOpen(false)
                            setBoardMenuId(null)
                            props.onToggleArchive(board)
                          }}
                        >
                          <IconEyeOff size={13} />
                          {board.archived ? '取消归档' : '归档画板'}
                        </button>
                        <div className="cc-context-sep" />
                        <button
                          type="button"
                          role="menuitem"
                          className="cc-context-item cc-context-danger"
                          onClick={() => {
                            setBoardMenuOpen(false)
                            setBoardMenuId(null)
                            props.onDeleteBoard(board)
                          }}
                        >
                          <IconTrash size={13} />
                          删除画板
                        </button>
                      </div>
                    ) : null}
                  </div>
                )
              })}
              <div className="cc-board-menu-foot">
                <button
                  type="button"
                  className="cc-board-menu-new"
                  onClick={() => {
                    setBoardMenuOpen(false)
                    props.onCreateBoard()
                  }}
                >
                  <IconPlus size={13} />
                  新建画板
                </button>
              </div>
            </div>
          ) : null}
        </div>
      </div>

      <div className="cc-topbar-right">
        <div className="cc-view-toggle" role="tablist" aria-label="画布与清单视图切换">
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === 'canvas'}
            className={cn('cc-view-toggle-btn', viewMode === 'canvas' && 'cc-view-toggle-btn-active')}
            title="画布视图"
            onClick={() => switchView('canvas')}
          >
            <IconCanvas size={14} />
            <span>画布</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === 'list'}
            className={cn('cc-view-toggle-btn', viewMode === 'list' && 'cc-view-toggle-btn-active')}
            title="清单 / 概览视图（共享当前筛选与搜索）"
            onClick={() => switchView('list')}
          >
            <IconList size={14} />
            <span>清单</span>
          </button>
        </div>

        <button
          type="button"
          className={cn(
            'cc-attention-btn',
            attentionOpen && 'cc-attention-btn-open',
            attention.total > 0 && 'cc-attention-btn-pending',
          )}
          aria-label={ATTENTION_BUTTON_LABEL}
          aria-haspopup="dialog"
          aria-expanded={attentionOpen}
          title={`${ATTENTION_BUTTON_LABEL}（${attention.total} 项）`}
          data-attention-total={attention.total}
          onClick={toggleAttention}
        >
          <IconBell size={14} className="cc-attention-icon" />
          <span className="cc-attention-label">{ATTENTION_BUTTON_LABEL}</span>
          <span className="cc-attention-count" aria-label={`${attention.total} 项`}>
            {attention.total}
          </span>
        </button>

        <button
          type="button"
          className={cn('cc-top-btn cc-top-icon cc-more-btn', moreOpen && 'cc-top-btn-on')}
          aria-label="更多画布操作"
          aria-haspopup="menu"
          aria-expanded={moreOpen}
          title="更多画布操作"
          onClick={toggleMore}
        >
          <IconMore size={16} />
          {indicators.dot ? <span className="cc-more-dot" aria-hidden="true" /> : null}
        </button>
      </div>

      {/* --------------------- attention popover --------------------- */}
      {attentionOpen ? (
        <AttentionPopover
          attention={attention}
          sessions={sessions}
          hasSnapshot={Boolean(snap)}
          defaultProposalsTab={defaultProposalsTab}
          primaryNodeId={primaryNode?.id ?? null}
          onClose={() => setAttentionOpen(false)}
          onOpenProposals={(tab) => {
            setAttentionOpen(false)
            props.onOpenProposals(tab)
          }}
          onLocateNode={(nodeId) => {
            setAttentionOpen(false)
            props.onLocateNode(nodeId)
          }}
          onOpenPreview={(previewId) => {
            setAttentionOpen(false)
            props.onOpenPreview(previewId)
          }}
          onFocusFrontier={() => {
            setAttentionOpen(false)
            props.onSetStatusFilter('frontier')
            if (frontierTargetId) props.onLocateNode(frontierTargetId)
          }}
        />
      ) : null}

      {/* ------------------------ more menu ------------------------ */}
      {moreOpen ? (
        <div
          className="cc-topbar-menu cc-topbar-menu-rich"
          role="menu"
          aria-label="更多画布操作"
          onMouseDown={(event) => event.stopPropagation()}
        >
          <div className="cc-menu-section" role="group" aria-label="快捷操作">
            <div className="cc-menu-heading">快捷操作</div>
            <div className="cc-menu-actions">
              <button
                type="button"
                role="menuitem"
                className={cn('cc-menu-action cc-menu-action-search', searchOpen && 'cc-menu-action-on')}
                disabled={!snap}
                title="快速定位节点 / 便签（/）"
                onClick={() => {
                  setMoreOpen(false)
                  props.onOpenSearch()
                }}
              >
                <IconSearch size={14} />
                <span>快速定位</span>
                <kbd>/</kbd>
              </button>
              <button
                type="button"
                role="menuitem"
                className="cc-menu-action cc-menu-action-command"
                disabled={!snap || !props.onOpenCommand}
                title="命令面板：节点 / 画板 / 视角 / 操作（Ctrl/⌘ K）"
                onClick={() => {
                  setMoreOpen(false)
                  props.onOpenCommand?.()
                }}
              >
                <IconLayers size={14} />
                <span>命令面板</span>
                <kbd>⌘K</kbd>
              </button>
              <button
                type="button"
                role="menuitem"
                className={cn('cc-menu-action cc-menu-action-activity', activityOpen && 'cc-menu-action-on')}
                disabled={!snap}
                title="查看协作动态（点击定位节点）"
                onClick={() => {
                  setMoreOpen(false)
                  props.onToggleActivity()
                }}
              >
                <IconActivity size={14} />
                <span>动态</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="cc-menu-action cc-menu-action-undo"
                disabled={!snap}
                title="撤销（Ctrl+Z）"
                onClick={() => props.onUndo()}
              >
                <IconUndo size={14} />
                <span>撤销</span>
                <kbd>⌘Z</kbd>
              </button>
              <button
                type="button"
                role="menuitem"
                className="cc-menu-action cc-menu-action-redo"
                disabled={!snap}
                title="重做（Ctrl+Shift+Z / Ctrl+Y）"
                onClick={() => props.onRedo()}
              >
                <IconRedo size={14} />
                <span>重做</span>
                <kbd>⇧⌘Z</kbd>
              </button>
            </div>
          </div>

          <div className="cc-menu-section" role="group" aria-label="视角透镜">
            <div className="cc-menu-heading">视角透镜</div>
            <div className="cc-lens cc-menu-lens" role="radiogroup" aria-label="画板视角">
              {LENS_OPTIONS.map((option) => {
                const active = lens === option.id
                return (
                  <button
                    key={option.id}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    aria-pressed={active}
                    className={cn('cc-lens-btn', active && 'cc-lens-btn-active')}
                    title={option.title}
                    data-lens={option.id}
                    onClick={() => props.onSetLens(option.id)}
                  >
                    {option.icon}
                    <span>{option.label}</span>
                  </button>
                )
              })}
            </div>
          </div>

          <div className="cc-menu-section" role="group" aria-label="筛选">
            <div className="cc-menu-heading">
              <span>筛选</span>
              <span className="cc-menu-heading-hint">当前：{activeFilterLabel}</span>
              <button
                type="button"
                className="cc-filter-btn cc-filter-panel-trigger"
                aria-label="打开筛选面板"
                title="在独立面板中筛选"
                disabled={!snap}
                onClick={() => {
                  setMoreOpen(false)
                  setFilterMenuOpen(true)
                }}
              >
                <IconFilter size={12} />
              </button>
            </div>
            <div className="cc-menu-filters" role="group" aria-label="状态与告警筛选">
              {menuFilterOptions().map((filter) => {
                const active = statusFilter === filter.id
                return (
                  <button
                    key={filter.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={active}
                    className={cn('cc-filter-option', active && 'cc-filter-option-active')}
                    disabled={!snap}
                    title={filter.title}
                    data-filter={filter.id}
                    onClick={() => props.onSetStatusFilter(filter.id)}
                  >
                    <span className="cc-filter-option-label">
                      <span className="cc-filter-option-check" aria-hidden="true">
                        {active ? <IconCheck size={11} /> : null}
                      </span>
                      {filter.label}
                    </span>
                    <span className="cc-filter-option-count">{filterCounts[filter.id] ?? 0}</span>
                  </button>
                )
              })}
            </div>
          </div>

          <RecentChangesMenu
            unread={recentUnread}
            focused={recentFocused}
            onFocus={() => {
              setMoreOpen(false)
              props.onFocusRecent?.()
            }}
            onMarkRead={() => {
              setMoreOpen(false)
              props.onMarkRecentRead?.()
            }}
          />

          <div className="cc-menu-section" role="group" aria-label="阶段快速跳转">
            <div className="cc-menu-heading">阶段快速跳转</div>
            {phases.length === 0 ? (
              <div className="cc-menu-empty">暂无分组阶段</div>
            ) : (
              <div className="cc-menu-phases">
                {phases.map((phase) => {
                  const active = activePhaseId === phase.id
                  return (
                    <button
                      key={phase.id}
                      type="button"
                      role="menuitem"
                      className={cn(
                        'cc-menu-phase',
                        `cc-lane-${phase.lane}`,
                        active && 'cc-menu-phase-active',
                      )}
                      title={`${phase.label} · ${phase.count} 个节点，${phase.done} 个已完成（点击聚焦阶段）`}
                      data-phase-id={phase.id}
                      onClick={() => {
                        setMoreOpen(false)
                        setActivePhaseId(phase.id)
                        props.onFocusPhase(phase.id)
                      }}
                    >
                      <span className="cc-menu-phase-dot" aria-hidden="true" />
                      <span className="cc-menu-phase-label">{phase.label}</span>
                      <span className="cc-menu-phase-count">
                        {phase.done}/{phase.count}
                      </span>
                    </button>
                  )
                })}
              </div>
            )}
          </div>

          <div className="cc-menu-section" role="group" aria-label="画布操作">
            <div className="cc-menu-heading">画布操作</div>
            <button
              type="button"
              role="menuitem"
              className="cc-context-item"
              onClick={() => {
                setMoreOpen(false)
                props.onToggleThumbs()
              }}
            >
              {showThumbs ? <IconEye size={15} /> : <IconEyeOff size={15} />}
              {showThumbs ? '隐藏卡片缩略图' : '显示卡片缩略图'}
            </button>
            {snap ? (
              <button
                type="button"
                role="menuitem"
                className="cc-context-item"
                onClick={() => {
                  setMoreOpen(false)
                  props.onTogglePaused()
                }}
              >
                {snap.paused ? <IconPlay size={15} /> : <IconPause size={15} />}
                {snap.paused ? '恢复自动流转' : '暂停自动流转'}
              </button>
            ) : null}
            <button
              type="button"
              role="menuitem"
              className="cc-context-item"
              onClick={() => {
                setMoreOpen(false)
                props.onRefresh()
              }}
            >
              <IconRefresh size={15} />
              刷新画板与工作区
            </button>
            <button
              type="button"
              role="menuitem"
              className="cc-context-item"
              disabled={!snap || exportBusy}
              title={
                exportBusy
                  ? '正在导出…'
                  : '把当前画板导出为 JSON Canvas 1.0 文件（Obsidian 等工具可直接打开）'
              }
              data-menu-action="export-jsoncanvas"
              onClick={() => {
                setMoreOpen(false)
                props.onExportBoard?.()
              }}
            >
              <IconExternal size={15} />
              导出 JSON Canvas (.canvas)
            </button>
            {snap ? (
              <button
                type="button"
                role="menuitem"
                className="cc-context-item"
                onClick={() => {
                  setMoreOpen(false)
                  props.onOpenSettings()
                }}
              >
                <IconSettings size={15} />
                协作设置 · 权限与自动化
              </button>
            ) : null}
          </div>

          <div className="cc-menu-section cc-menu-section-connection" role="group" aria-label="连接状态">
            <div className="cc-menu-heading">连接状态</div>
            <div
              className={cn('cc-topbar-status', `cc-conn-${connection}`)}
              role="status"
              title={conn.title}
              aria-label={`实时连接：${conn.label}`}
            >
              <span className="cc-connection-dot" aria-hidden="true" />
              {syncing ? <Spinner size={11} /> : null}
              {syncError ? <IconAlert size={12} className="cc-sync-error" /> : null}
              <span className="cc-conn-label">{conn.label}</span>
              {syncing ? <span className="cc-topbar-status-tag">同步中…</span> : null}
              <span className="cc-topbar-status-desc">
                {syncError ? `同步出错：${syncError}` : conn.title}
              </span>
            </div>
          </div>
        </div>
      ) : null}

      {/* ------------- filter panel popover (kept from old topbar) ------ */}
      {filterMenuOpen ? (
        <div
          className="cc-filter-pop"
          role="dialog"
          aria-label="状态与告警筛选"
          onMouseDown={(event) => event.stopPropagation()}
        >
          <div className="cc-filter-pop-head">
            <span>状态与告警筛选</span>
            <span className="cc-filter-pop-total">{snap?.nodes.length ?? 0} 节点</span>
          </div>
          {menuFilterOptions().map((filter) => {
            const active = statusFilter === filter.id
            return (
              <button
                key={filter.id}
                type="button"
                role="menuitemradio"
                aria-checked={active}
                className={cn('cc-filter-option', active && 'cc-filter-option-active')}
                title={filter.title}
                disabled={!snap}
                onClick={() => {
                  props.onSetStatusFilter(filter.id)
                  setFilterMenuOpen(false)
                }}
              >
                <span className="cc-filter-option-label">{filter.label}</span>
                <span className="cc-filter-option-count">{filterCounts[filter.id] ?? 0}</span>
              </button>
            )
          })}
        </div>
      ) : null}
    </header>
  )
}
