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
import {
  ATTENTION_BUTTON_LABEL,
  ATTENTION_EMPTY_TEXT,
  attentionGateModeLabel,
  attentionIssueReason,
  attentionIssueStatusLabel,
  type AttentionSummary,
} from './attention'
import { STATUS_FILTERS, type BoardProgress, type StatusFilter } from './collab'
import type { PhaseInfo } from './phases'
import { shortId } from './ids'
import {
  connectionMeta,
  moreMenuIndicators,
  progressBreakdown,
  progressPercent,
  progressText,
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
  IconCrosshair,
  IconEye,
  IconEyeOff,
  IconFilter,
  IconInfo,
  IconList,
  IconMessage,
  IconMore,
  IconPause,
  IconPencil,
  IconPin,
  IconPlay,
  IconPlus,
  IconProposals,
  IconRedo,
  IconRefresh,
  IconSearch,
  IconSettings,
  IconTrash,
  IconUndo,
  IconUser,
  IconX,
} from './icons'

const LENS_OPTIONS: Array<{ id: Lens; label: string; icon: React.ReactNode; title: string }> = [
  { id: 'status', label: '状态', icon: <IconInfo size={13} />, title: '按节点状态着色' },
  { id: 'owner', label: '负责人', icon: <IconUser size={13} />, title: '按负责人着色' },
  { id: 'review', label: '评审', icon: <IconMessage size={13} />, title: '突出评审结论、批注与告警' },
]

function sessionLabel(sessions: SessionInfo[], sessionId: string): string {
  const found = (sessions ?? []).find((session) => session.sessionId === sessionId)
  return found?.displayTitle || found?.title || `会话 ${shortId(sessionId)}`
}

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

  onSwitchView: (mode: 'canvas' | 'list') => void
  onSetLens: (lens: Lens) => void
  onToggleThumbs: () => void
  onTogglePaused: () => void
  onRefresh: () => void
  onOpenSettings: () => void
  onUndo: () => void
  onRedo: () => void
  onOpenSearch: () => void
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
  const indicators = moreMenuIndicators(statusFilter, attention.total)
  const primaryNode = attention.issues[0] ?? attention.gates[0] ?? null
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
        <div
          className="cc-attention-pop"
          role="dialog"
          aria-label={ATTENTION_BUTTON_LABEL}
          data-total={attention.total}
          onMouseDown={(event) => event.stopPropagation()}
        >
          <div className="cc-attention-head">
            <div className="cc-attention-title">
              <span className="cc-attention-title-main">{ATTENTION_BUTTON_LABEL}</span>
              <span className="cc-attention-sub">
                {attention.total > 0 ? `共 ${attention.total} 项待处理` : '一切就绪'}
              </span>
            </div>
            <button
              type="button"
              className="cc-attention-close"
              aria-label="关闭需我处理"
              title="关闭"
              onClick={() => setAttentionOpen(false)}
            >
              <IconX size={12} />
            </button>
          </div>
          <div className="cc-attention-chips" aria-label="分类计数">
            <span className={cn('cc-attention-chip', 'cc-attention-chip-gates', attention.counts.gates > 0 && 'cc-attention-chip-on')}>
              待审批 {attention.counts.gates}
            </span>
            <span className={cn('cc-attention-chip', 'cc-attention-chip-issues', attention.counts.issues > 0 && 'cc-attention-chip-on')}>
              阻塞/失败 {attention.counts.issues}
            </span>
            <span className={cn('cc-attention-chip', 'cc-attention-chip-proposals', attention.counts.proposals > 0 && 'cc-attention-chip-on')}>
              待处理提议 {attention.counts.proposals}
            </span>
            <span className={cn('cc-attention-chip', 'cc-attention-chip-previews', attention.counts.previews > 0 && 'cc-attention-chip-on')}>
              待确认预览 {attention.counts.previews}
            </span>
          </div>
          {attention.total === 0 ? (
            <div className="cc-attention-empty">{ATTENTION_EMPTY_TEXT}</div>
          ) : (
            <div className="cc-attention-body">
              {attention.gates.length > 0 ? (
                <section className="cc-attention-section" aria-label="待审批门">
                  <div className="cc-attention-section-title">待审批（{attention.gates.length}）</div>
                  {attention.gates.map((node) => (
                    <button
                      key={node.id}
                      type="button"
                      className="cc-attention-item cc-attention-gate"
                      data-node-id={node.id}
                      title={`定位节点：${node.title || node.id}`}
                      onClick={() => {
                        setAttentionOpen(false)
                        props.onLocateNode(node.id)
                      }}
                    >
                      <span className="cc-attention-item-row">
                        <span className="cc-attention-item-kind">审批门</span>
                        <span className="cc-attention-item-title">{node.title || node.id}</span>
                        <span className="cc-attention-item-meta">{attentionGateModeLabel(node.gate_mode)}</span>
                        <span className="cc-attention-locate">定位</span>
                      </span>
                    </button>
                  ))}
                </section>
              ) : null}
              {attention.issues.length > 0 ? (
                <section className="cc-attention-section" aria-label="阻塞与异常">
                  <div className="cc-attention-section-title">阻塞与异常（{attention.issues.length}）</div>
                  {attention.issues.map((node) => {
                    const reason = attentionIssueReason(node)
                    return (
                      <button
                        key={node.id}
                        type="button"
                        className="cc-attention-item cc-attention-issue"
                        data-node-id={node.id}
                        data-status={node.status}
                        title={`定位节点：${node.title || node.id}`}
                        onClick={() => {
                          setAttentionOpen(false)
                          props.onLocateNode(node.id)
                        }}
                      >
                        <span className="cc-attention-item-row">
                          <span
                            className={cn(
                              'cc-attention-item-kind',
                              node.status === 'failed' ? 'cc-attention-kind-failed' : 'cc-attention-kind-blocked',
                            )}
                          >
                            {attentionIssueStatusLabel(node)}
                          </span>
                          <span className="cc-attention-item-title">{node.title || node.id}</span>
                          <span className="cc-attention-locate">定位</span>
                        </span>
                        {reason ? <span className="cc-attention-item-desc">{reason}</span> : null}
                      </button>
                    )
                  })}
                </section>
              ) : null}
              {attention.proposals.length > 0 ? (
                <section className="cc-attention-section" aria-label="待处理提议">
                  <div className="cc-attention-section-title">待处理提议（{attention.proposals.length}）</div>
                  {attention.proposals.map((proposal) => (
                    <button
                      key={proposal.id}
                      type="button"
                      className="cc-attention-item cc-attention-proposal"
                      data-proposal-id={proposal.id}
                      title="打开待审提议"
                      onClick={() => {
                        setAttentionOpen(false)
                        props.onOpenProposals('proposals')
                      }}
                    >
                      <span className="cc-attention-item-row">
                        <span className="cc-attention-item-kind">提议</span>
                        <span className="cc-attention-item-title">
                          {proposal.session_title || sessionLabel(sessions, proposal.session_id)}
                        </span>
                        <span className="cc-attention-locate">查看</span>
                      </span>
                      <span className="cc-attention-item-desc">{proposal.reason || proposal.summary || '待审提议'}</span>
                    </button>
                  ))}
                </section>
              ) : null}
              {attention.previews.length > 0 ? (
                <section className="cc-attention-section" aria-label="待确认预览">
                  <div className="cc-attention-section-title">待确认预览（{attention.previews.length}）</div>
                  {attention.previews.map((preview) => {
                    const who = sessionLabel(sessions, preview.session_id)
                    return (
                      <button
                        key={preview.id}
                        type="button"
                        className="cc-attention-item cc-attention-preview"
                        data-preview-id={preview.id}
                        title="打开预览审阅"
                        onClick={() => {
                          setAttentionOpen(false)
                          props.onOpenPreview(preview.id)
                        }}
                      >
                        <span className="cc-attention-item-row">
                          <span className="cc-attention-item-kind">预览</span>
                          <span className="cc-attention-item-title">{preview.description || who}</span>
                          <span className="cc-attention-locate">查看</span>
                        </span>
                        <span className="cc-attention-item-desc">{preview.description ? who : '待确认变更预览'}</span>
                      </button>
                    )
                  })}
                </section>
              ) : null}
            </div>
          )}
          <div className="cc-attention-actions">
            <button
              type="button"
              className="cc-attention-action cc-attention-action-primary"
              data-action="all"
              disabled={!snap}
              onClick={() => {
                setAttentionOpen(false)
                props.onOpenProposals(defaultProposalsTab)
              }}
            >
              <IconProposals size={13} />
              查看全部待办
            </button>
            <button
              type="button"
              className="cc-attention-action"
              data-action="locate-issue"
              disabled={!primaryNode}
              onClick={() => {
                if (!primaryNode) return
                setAttentionOpen(false)
                props.onLocateNode(primaryNode.id)
              }}
            >
              <IconCrosshair size={13} />
              定位问题节点
            </button>
          </div>
        </div>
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
                title="快速定位（Ctrl/⌘ K 或 /）"
                onClick={() => {
                  setMoreOpen(false)
                  props.onOpenSearch()
                }}
              >
                <IconSearch size={14} />
                <span>快速定位</span>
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
              {STATUS_FILTERS.map((filter) => {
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
          {STATUS_FILTERS.map((filter) => {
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
