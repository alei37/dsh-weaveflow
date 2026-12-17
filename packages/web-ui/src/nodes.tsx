/** Custom React Flow node components: cards, phase lanes, sticky notes and ghost previews. */
import React, { memo, useEffect, useRef, useState } from 'react'
import {
  Handle,
  NodeResizer,
  Position,
  type NodeProps,
  type NodeTypes,
} from '@xyflow/react'
import {
  assetUrl,
  kindLabel,
  statusLabel,
  type NodeStatus,
} from '@dsh-weaveflow/core/protocol'
import type { CardNodeData, GhostNodeData, GroupNodeData, StickyNodeData } from './flow'
import {
  IconAlert,
  IconArtifact,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconLock,
  IconPencil,
  IconProposals,
  IconX,
  KindGlyph,
} from './icons'
import { SafeImage } from './ui'
import {
  isGateWaitingReview,
  nodeReason,
  ownerMicroBadge,
  statusPopoverFrozenNote,
  statusPopoverOptions,
} from './collab'
import { cn, truncate } from './util'

function gateModeLabel(mode?: string): string {
  if (!mode || mode === 'human') return '人工审批'
  if (mode.startsWith('role:')) return `@${mode.slice(5)} 审批`
  return mode
}

function reviewVerdict(review: CardNodeData['node']['review']): 'pass' | 'fail' | 'info' | null {
  if (!review || review.kind !== 'review') return null
  return review.verdict ?? null
}

function verdictLabel(verdict: 'pass' | 'fail' | 'info'): string {
  if (verdict === 'pass') return '通过'
  if (verdict === 'fail') return '驳回'
  return '评审'
}

function stop(event: React.SyntheticEvent): void {
  event.stopPropagation()
}

/* -------------------------------- Card --------------------------------- */

export const CardNode = memo(function CardNode(props: NodeProps) {
  const data = props.data as unknown as CardNodeData
  const { node, lens, showThumbs, actions } = data
  const status = node.status as NodeStatus
  const kind = node.kind
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(node.title)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const [statusOpen, setStatusOpen] = useState(false)
  const statusWrapRef = useRef<HTMLSpanElement | null>(null)

  useEffect(() => {
    if (!editing) setDraft(node.title)
  }, [node.title, editing])

  useEffect(() => {
    if (!statusOpen) return
    const onDown = (event: MouseEvent) => {
      if (!statusWrapRef.current?.contains(event.target as Node)) setStatusOpen(false)
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        setStatusOpen(false)
      }
    }
    document.addEventListener('mousedown', onDown, true)
    document.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('mousedown', onDown, true)
      document.removeEventListener('keydown', onKey, true)
    }
  }, [statusOpen])

  useEffect(() => {
    setStatusOpen(false)
  }, [node.frozen])

  useEffect(() => {
    if (editing) {
      inputRef.current?.focus()
      inputRef.current?.select()
    }
  }, [editing])

  const beginEdit = (event: React.MouseEvent) => {
    event.stopPropagation()
    event.preventDefault()
    setDraft(node.title)
    setEditing(true)
  }
  const commitEdit = () => {
    setEditing(false)
    const next = draft.trim()
    if (next && next !== node.title) actions.renameNode(data.nodeId, next)
    else setDraft(node.title)
  }
  const cancelEdit = () => {
    setEditing(false)
    setDraft(node.title)
  }

  const verdict = reviewVerdict(node.review)
  const isMissing = !node.source_exists
  const isDegraded = node.degraded
  const cover = showThumbs ? node.cover : null
  const extraImages = Math.max(0, (node.outputs?.length ?? 0) - (cover ? 1 : 0))
  const issues = node.issues ?? []
  const firstIssue = issues.length > 0 ? issues[0]! : null
  const issueDetails = issues.map((issue) => (issue.line ? `第 ${issue.line} 行：` : '') + issue.message).join('\n')
  const link = node.board_link
  const gateMode = kind === 'gate' ? gateModeLabel(node.gate_mode) : null
  const ownerDetail = node.owner_role ? `角色 ${node.owner_role}` : node.owner_session ?? ''
  const footTitle = [
    `状态：${statusLabel(status)}`,
    data.ownerLabel ? `负责：${data.ownerLabel}` : null,
    gateMode ? `审批：${gateMode}` : null,
  ]
    .filter((part): part is string => Boolean(part))
    .join(' · ')
  const gateWaiting = isGateWaitingReview({ kind, status })
  const statusOptions = statusPopoverOptions(node)
  const frozenNote = statusPopoverFrozenNote(node)
  const ownerMicro = ownerMicroBadge({ owner_session: node.owner_session, owner_role: node.owner_role })
  const outputCount = node.outputs?.length ?? 0
  const alertCount = data.alertCount ?? 0
  const showSignals = Boolean(ownerMicro) || outputCount > 0 || alertCount > 0
  const reason = data.reason ?? nodeReason(node as any)
  const showSummary = Boolean(node.summary?.trim()) && !(reason && reason.source === 'summary')

  return (
    <div
      className={cn(
        'cc-card',
        `cc-card-${kind}`,
        `cc-status-${status}`,
        `cc-lens-${lens}`,
        cover && 'cc-card-has-cover',
        isMissing && 'cc-card-missing',
        isDegraded && 'cc-card-degraded',
        reason && 'cc-card-has-reason',
        data.running && 'cc-card-running',
        props.selected && 'cc-card-selected',
      )}
      style={
        {
          '--cc-owner': data.ownerColor,
          ...(data.color ? { '--cc-card-tint': data.color } : {}),
        } as React.CSSProperties
      }
      data-node-id={data.nodeId}
      data-kind={kind}
      data-status={status}
      data-editing={editing ? 'true' : undefined}
    >
      <NodeResizer
        isVisible={Boolean(props.selected)}
        minWidth={190}
        minHeight={92}
        lineClassName="cc-resize-line"
        handleClassName="cc-resize-handle"
        onResizeStart={() => actions.beginInteraction()}
        onResizeEnd={(_event, params) => {
          actions.resizeNode(data.nodeId, params)
          actions.endInteraction()
        }}
      />
      <Handle type="source" position={Position.Top} id="top" className="cc-port cc-port-top" isConnectable={props.isConnectable} />
      <Handle type="source" position={Position.Right} id="right" className="cc-port cc-port-right" isConnectable={props.isConnectable} />
      <Handle type="source" position={Position.Bottom} id="bottom" className="cc-port cc-port-bottom" isConnectable={props.isConnectable} />
      <Handle type="source" position={Position.Left} id="left" className="cc-port cc-port-left" isConnectable={props.isConnectable} />
      <span className="cc-card-accent" aria-hidden="true" />

      <div className="cc-card-inner">
        <div className="cc-card-main">
          <div className="cc-card-head">
            <span className={cn('cc-kind-icon', `cc-kind-${kind}`)} title={kindLabel(kind)}>
              <KindGlyph kind={kind} size={14} />
            </span>
            {editing ? (
              <input
                ref={inputRef}
                className="cc-card-title-input nodrag nopan"
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                onBlur={commitEdit}
                onKeyDown={(event) => {
                  event.stopPropagation()
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    commitEdit()
                  } else if (event.key === 'Escape') {
                    event.preventDefault()
                    cancelEdit()
                  }
                }}
                onMouseDown={stop}
                onDoubleClick={stop}
                aria-label="节点标题"
              />
            ) : (
              <span
                className="cc-card-title"
                title={`${node.title}（双击改名）`}
                onDoubleClick={beginEdit}
              >
                {node.title || node.id}
              </span>
            )}
          </div>

          {showSummary ? (
            <div className="cc-card-summary" title={node.summary}>
              {node.summary}
            </div>
          ) : null}

          {kind === 'board_link' ? (
            <button
              type="button"
              className="cc-board-progress nodrag nopan"
              disabled={!node.target_board}
              onClick={(event) => {
                event.stopPropagation()
                if (node.target_board) actions.switchBoard(node.target_board)
              }}
              title={node.target_board ? `打开子画板 ${node.target_board}` : '未配置目标画板'}
            >
              {link ? (
                <>
                  <span className="cc-board-progress-text">
                    {link.missing ? '子画板缺失' : `${link.done}/${link.total} 完成`}
                    {link.paused ? ' · 已暂停' : ''}
                  </span>
                  <span className="cc-board-progress-track" aria-hidden="true">
                    <span
                      className="cc-board-progress-bar"
                      style={{ width: `${link.total > 0 ? Math.min(100, Math.round((link.done / link.total) * 100)) : 0}%` }}
                    />
                  </span>
                </>
              ) : (
                <span className="cc-board-progress-text">打开子画板 →</span>
              )}
            </button>
          ) : null}

          {reason ? (
            <div
              className={cn('cc-card-reason', `cc-card-reason-${reason.tone}`)}
              title={reason.text}
              data-reason-source={reason.source}
            >
              <span className="cc-card-reason-dot" aria-hidden="true" />
              <span className="cc-card-reason-text">{reason.text}</span>
            </div>
          ) : null}

          <div className="cc-card-foot" title={footTitle || undefined}>
            <span className="cc-status-wrap nodrag nopan" ref={statusWrapRef}>
              <button
                type="button"
                className={cn('cc-status-pill', 'cc-status-pill-btn', statusOpen && 'cc-status-pill-open')}
                title={
                  node.frozen
                    ? `状态：${statusLabel(status)}（节点已冻结${node.frozen_by ? ` · ${node.frozen_by}` : ''}，无法切换）`
                    : `状态：${statusLabel(status)}（点击切换）`
                }
                aria-haspopup="listbox"
                aria-expanded={statusOpen}
                aria-disabled={node.frozen || undefined}
                onMouseDown={stop}
                onClick={(event) => {
                  event.stopPropagation()
                  setStatusOpen((open) => !open)
                }}
              >
                <span className="cc-status-dot" />
                {statusLabel(status)}
              </button>
              {statusOpen ? (
                <div
                  className="cc-status-pop nodrag nopan"
                  role="listbox"
                  aria-label="切换节点状态"
                  onMouseDown={stop}
                  onClick={stop}
                  onDoubleClick={stop}
                >
                  {frozenNote ? (
                    <div className="cc-status-pop-note">
                      <IconLock size={11} />
                      <span>{frozenNote}</span>
                    </div>
                  ) : null}
                  {statusOptions.map((option) => (
                    <button
                      key={option.status}
                      type="button"
                      role="option"
                      aria-selected={option.active}
                      className={cn(
                        'cc-status-opt',
                        `cc-status-opt-${option.status}`,
                        option.active && 'cc-status-opt-active',
                      )}
                      disabled={option.disabled}
                      title={option.title}
                      onClick={(event) => {
                        event.stopPropagation()
                        if (option.disabled) return
                        setStatusOpen(false)
                        actions.quickSetStatus(data.nodeId, option.status)
                      }}
                    >
                      <span className="cc-status-dot" aria-hidden="true" />
                      <span>{option.label}</span>
                      {option.active ? <IconCheck size={11} className="cc-status-opt-check" /> : null}
                    </button>
                  ))}
                  {gateWaiting && !node.frozen ? (
                    <div className="cc-status-pop-gate">
                      <button
                        type="button"
                        className="cc-gate-quick-btn cc-gate-approve"
                        onClick={(event) => {
                          event.stopPropagation()
                          setStatusOpen(false)
                          actions.quickGateDecision(data.nodeId, 'approve')
                        }}
                      >
                        <IconCheck size={11} />
                        通过
                      </button>
                      <button
                        type="button"
                        className="cc-gate-quick-btn cc-gate-reject"
                        onClick={(event) => {
                          event.stopPropagation()
                          setStatusOpen(false)
                          actions.quickGateDecision(data.nodeId, 'reject')
                        }}
                      >
                        <IconX size={11} />
                        驳回
                      </button>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </span>
            {showSignals ? (
              <span className="cc-card-signals">
                {ownerMicro ? (
                  <span
                    className="cc-signal cc-signal-owner"
                    style={{ '--cc-signal-color': data.ownerColor } as React.CSSProperties}
                    title={ownerMicro.title}
                  >
                    {ownerMicro.text}
                  </span>
                ) : null}
                {outputCount > 0 ? (
                  <span className="cc-signal cc-signal-output" title={`${outputCount} 个产出物`}>
                    <IconArtifact size={10} />
                    {outputCount}
                  </span>
                ) : null}
                {alertCount > 0 ? (
                  <span className="cc-signal cc-signal-alert" title={`${alertCount} 条未忽略告警`}>
                    <IconAlert size={10} />
                    {alertCount}
                  </span>
                ) : null}
              </span>
            ) : null}
            {node.frozen ? (
              <span
                className="cc-card-ind cc-ind-frozen"
                title={node.frozen_by ? `已冻结 · ${node.frozen_by}` : '已冻结'}
              >
                <IconLock size={11} />
              </span>
            ) : null}
            {node.pending_proposals > 0 ? (
              <span className="cc-card-ind cc-ind-proposal" title={`${node.pending_proposals} 条待审提议`}>
                <IconProposals size={11} />
                {node.pending_proposals}
              </span>
            ) : null}
            {isMissing || isDegraded ? (
              <span className="cc-card-ind cc-ind-warn" title={isMissing ? '源文件缺失' : '解析降级'}>
                <IconAlert size={11} />
              </span>
            ) : null}
          </div>
        </div>

        {cover ? (
          <div className="cc-card-cover">
            <SafeImage
              src={assetUrlSafe(data, cover.path, cover.mtime)}
              alt={cover.caption || '产出图'}
              className="cc-card-cover-img"
              fallbackLabel={cover.path}
            />
            {/\.svg$/i.test(cover.path.split('?')[0] ?? cover.path) && data.actions.openSvgEditor ? (
              <button
                type="button"
                className="cc-cover-svg-btn nodrag nopan"
                title="在 SVG 图件工作台中编辑"
                aria-label="编辑 SVG 图件"
                onMouseDown={(event) => event.stopPropagation()}
                onDoubleClick={(event) => event.stopPropagation()}
                onClick={(event) => {
                  event.stopPropagation()
                  data.actions.openSvgEditor?.(data.nodeId, cover.id, cover.path)
                }}
              >
                <IconPencil size={12} />
              </button>
            ) : null}
            {extraImages > 0 ? <span className="cc-cover-more">+{extraImages}</span> : null}
            {cover.pinned ? (
              <span className="cc-cover-pin" title="封面图">
                <IconArtifact size={11} />
              </span>
            ) : null}
          </div>
        ) : null}
      </div>


      {gateWaiting ? (
        <div
          className="cc-gate-quick cc-gate-action-slot nodrag nopan"
          role="group"
          aria-label="审批门快捷操作"
          onMouseDown={stop}
          onClick={stop}
          onDoubleClick={stop}
        >
          <button
            type="button"
            className="cc-gate-quick-btn cc-gate-approve"
            disabled={Boolean(node.frozen)}
            title={node.frozen ? '审批门已冻结，无法操作' : '通过审批门'}
            onClick={(event) => {
              event.stopPropagation()
              if (node.frozen) return
              actions.quickGateDecision(data.nodeId, 'approve')
            }}
          >
            <IconCheck size={11} />
            通过
          </button>
          <button
            type="button"
            className="cc-gate-quick-btn cc-gate-reject"
            disabled={Boolean(node.frozen)}
            title={node.frozen ? '审批门已冻结，无法操作' : '驳回审批门'}
            onClick={(event) => {
              event.stopPropagation()
              if (node.frozen) return
              actions.quickGateDecision(data.nodeId, 'reject')
            }}
          >
            <IconX size={11} />
            驳回
          </button>
        </div>
      ) : null}


      <div className="cc-card-hoverinfo" aria-hidden="true">
        <div className="cc-hover-title">{node.title || node.id}</div>
        {node.summary ? (
          <div className="cc-hover-summary" title={node.summary}>
            {node.summary}
          </div>
        ) : null}
        {data.ownerLabel || ownerDetail ? (
          <div className="cc-hover-row">
            <span className="cc-hover-label">负责人</span>
            <span className="cc-hover-value" title={ownerDetail ? `负责：${ownerDetail}` : undefined}>
              {data.ownerLabel || ownerDetail}
            </span>
          </div>
        ) : null}
        {gateMode ? (
          <div className="cc-hover-row">
            <span className="cc-hover-label">审批</span>
            <span className="cc-hover-value" title={`审批方式：${gateMode}`}>
              {gateMode}
            </span>
          </div>
        ) : null}
        {node.frozen ? (
          <div className="cc-hover-row">
            <span className="cc-hover-label">冻结</span>
            <span className="cc-hover-value">{node.frozen_by ? `已冻结 · ${node.frozen_by}` : '已冻结'}</span>
          </div>
        ) : null}
        {node.pending_proposals > 0 ? (
          <div className="cc-hover-row">
            <span className="cc-hover-label">待审提议</span>
            <span className="cc-hover-value">{node.pending_proposals} 条</span>
          </div>
        ) : null}
        {verdict ? (
          <div className="cc-hover-row">
            <span className="cc-hover-label">评审</span>
            <span className="cc-hover-value">{verdictLabel(verdict)}</span>
          </div>
        ) : null}
        {node.notes_count > 0 ? (
          <div className="cc-hover-row">
            <span className="cc-hover-label">批注</span>
            <span className="cc-hover-value">{node.notes_count} 条</span>
          </div>
        ) : null}
        {node.has_directives ? (
          <div className="cc-hover-row">
            <span className="cc-hover-label">指令</span>
            <span className="cc-hover-value">含人工指令</span>
          </div>
        ) : null}
        {node.tags && node.tags.length > 0 ? (
          <div className="cc-hover-row">
            <span className="cc-hover-label">标签</span>
            <span className="cc-hover-value">{node.tags.map((tag) => `#${tag}`).join(' ')}</span>
          </div>
        ) : null}
        {node.source ? (
          <div className="cc-hover-row">
            <span className="cc-hover-label">源文件</span>
            <span className="cc-hover-value" title={node.source}>
              {node.source}
            </span>
          </div>
        ) : null}
        {link ? (
          <div className="cc-hover-row">
            <span className="cc-hover-label">子画板</span>
            <span className="cc-hover-value">
              {link.missing
                ? `缺失${link.title ? `：${link.title}` : node.target_board ? `：${node.target_board}` : ''}`
                : `${link.title || node.target_board || link.board_id} · ${link.done}/${link.total} 完成${link.paused ? ' · 已暂停' : ''}`}
            </span>
          </div>
        ) : kind === 'board_link' && node.target_board ? (
          <div className="cc-hover-row">
            <span className="cc-hover-label">子画板</span>
            <span className="cc-hover-value">{node.target_board}</span>
          </div>
        ) : null}
        {isMissing ? (
          <div className="cc-hover-row">
            <span className="cc-hover-label">异常</span>
            <span className="cc-hover-value" title={node.source || undefined}>
              源文件缺失{node.source ? `：${node.source}` : ''}
            </span>
          </div>
        ) : isDegraded ? (
          <div className="cc-hover-row">
            <span className="cc-hover-label">异常</span>
            <span className="cc-hover-value" title={issueDetails || undefined}>
              {issueDetails || 'front matter 解析失败'}
            </span>
          </div>
        ) : null}
      </div>

      {isMissing ? (
        <div className="cc-card-warning cc-warning-missing" title={node.source ? `源文件缺失：${node.source}` : '源文件缺失'}>
          <IconAlert size={12} />
          <span>源文件缺失{node.source ? `：${truncate(node.source, 42)}` : ''}</span>
        </div>
      ) : isDegraded ? (
        <div className="cc-card-warning cc-warning-degraded" title={issueDetails || 'front matter 解析失败'}>
          <IconAlert size={12} />
          <span>
            {firstIssue
              ? `${firstIssue.line ? `第 ${firstIssue.line} 行：` : ''}${truncate(firstIssue.message, 48)}`
              : 'front matter 解析失败'}
          </span>
        </div>
      ) : null}
    </div>
  )
})

/** The card builder is pure; asset URLs need the workspace key, which we stash on the data. */
function assetUrlSafe(data: CardNodeData, path: string, mtime?: number | null): string {
  if (!data.workspaceKey) return ''
  return assetUrl(data.workspaceKey, path, mtime)
}

/* ------------------------------ Group lane ------------------------------ */

export const GroupNode = memo(function GroupNode(props: NodeProps) {
  const data = props.data as unknown as GroupNodeData
  const { actions } = data
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(data.label)
  const inputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    if (!editing) setDraft(data.label)
  }, [data.label, editing])
  useEffect(() => {
    if (editing) {
      inputRef.current?.focus()
      inputRef.current?.select()
    }
  }, [editing])

  const commit = () => {
    setEditing(false)
    const next = draft.trim()
    if (next && next !== data.label) actions.renameGroup(data.groupId, next)
    else setDraft(data.label)
  }

  const lane = ((data.laneIndex ?? 0) % 10 + 10) % 10

  return (
    <div
      className={cn(
        'cc-group',
        `cc-lane-${lane}`,
        data.collapsed && 'cc-group-collapsed',
        data.frozen && 'cc-group-frozen',
        data.lens === 'owner' && 'cc-lens-owner',
        props.selected && 'cc-group-selected',
      )}
      style={data.color ? ({ '--cc-group-color': data.color } as React.CSSProperties) : undefined}
      data-group-id={data.groupId}
    >
      <NodeResizer
        isVisible={Boolean(props.selected) && !data.collapsed}
        minWidth={240}
        minHeight={140}
        lineClassName="cc-resize-line"
        handleClassName="cc-resize-handle"
        onResizeStart={() => actions.beginInteraction()}
        onResizeEnd={(_event, params) => {
          actions.resizeGroup(data.groupId, params)
          actions.endInteraction()
        }}
      />
      <div className="cc-group-head">
        <button
          type="button"
          className="cc-group-toggle nodrag nopan"
          onClick={(event) => {
            event.stopPropagation()
            actions.toggleGroup(data.groupId)
          }}
          title={data.collapsed ? '展开分组' : '折叠分组'}
          aria-label={data.collapsed ? '展开分组' : '折叠分组'}
        >
          {data.collapsed ? <IconChevronRight size={14} /> : <IconChevronDown size={14} />}
        </button>
        <span className="cc-group-dot" aria-hidden="true" />
        <span className="cc-group-index" aria-hidden="true">
          {String((data.laneIndex ?? 0) + 1).padStart(2, '0')}
        </span>
        {editing ? (
          <input
            ref={inputRef}
            className="cc-group-label-input nodrag nopan"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={commit}
            onKeyDown={(event) => {
              event.stopPropagation()
              if (event.key === 'Enter') {
                event.preventDefault()
                commit()
              } else if (event.key === 'Escape') {
                event.preventDefault()
                setEditing(false)
                setDraft(data.label)
              }
            }}
            onMouseDown={stop}
            aria-label="分组名称"
          />
        ) : (
          <span
            className="cc-group-label"
            title={`${data.label}（双击重命名）`}
            onDoubleClick={(event) => {
              event.stopPropagation()
              event.preventDefault()
              setDraft(data.label)
              setEditing(true)
            }}
          >
            {data.label}
          </span>
        )}
        <span className="cc-group-count" title={`${data.memberCount} 个节点，${data.doneCount ?? 0} 个已完成`}>
          {data.doneCount ?? 0}/{data.memberCount}
        </span>
        {data.frozen ? (
          <span className="cc-group-frozen-tag">
            <IconLock size={11} />
            已冻结
          </span>
        ) : null}
      </div>
      {data.collapsed ? (
        <div className="cc-group-collapsed-hint">
          已折叠 · {data.memberCount} 个节点（{data.doneCount ?? 0} 完成）
        </div>
      ) : null}
    </div>
  )
})

/* -------------------------------- Sticky ------------------------------- */

const STICKY_TONE_COUNT = 4
const STICKY_DARK_INK = '#1f2937'
const STICKY_LIGHT_INK = '#fffdf5'

/** Deterministic paper tone (0-3) for stickies without an explicit color. */
function stickyTone(noteId: string): number {
  let hash = 0
  for (let index = 0; index < noteId.length; index += 1) {
    hash = (Math.imul(hash, 31) + noteId.charCodeAt(index)) >>> 0
  }
  return hash % STICKY_TONE_COUNT
}

/** Parse #rgb / #rrggbb / #rrggbbaa into RGB channels; null when not a hex color. */
function parseHexColor(color: string): [number, number, number] | null {
  const value = color.trim().replace(/^#/, '')
  if (!/^(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(value)) return null
  const hex = value.length === 3 ? value.split('').map((part) => part + part).join('') : value.slice(0, 6)
  return [
    Number.parseInt(hex.slice(0, 2), 16),
    Number.parseInt(hex.slice(2, 4), 16),
    Number.parseInt(hex.slice(4, 6), 16),
  ]
}

/** Pick a readable ink for a hex background using WCAG relative luminance. */
function readableInk(color: string): string | null {
  const rgb = parseHexColor(color)
  if (!rgb) return null
  const [r, g, b] = rgb.map((channel) => {
    const value = channel / 255
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  }) as [number, number, number]
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b
  return luminance > 0.5 ? STICKY_DARK_INK : STICKY_LIGHT_INK
}

export const StickyNode = memo(function StickyNode(props: NodeProps) {
  const data = props.data as unknown as StickyNodeData
  const { actions } = data
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(data.text)
  const textRef = useRef<HTMLTextAreaElement | null>(null)

  useEffect(() => {
    if (!editing) setDraft(data.text)
  }, [data.text, editing])
  useEffect(() => {
    if (editing) {
      textRef.current?.focus()
      textRef.current?.select()
    }
  }, [editing])

  const commit = () => {
    setEditing(false)
    if (draft !== data.text) actions.editSticky(data.noteId, draft)
  }
  const cancel = () => {
    setEditing(false)
    setDraft(data.text)
  }

  const customColor = data.color && data.color.trim() ? data.color.trim() : null
  const ink = customColor ? readableInk(customColor) : null
  const stickyStyle = customColor
    ? ({
        '--cc-sticky-bg': customColor,
        '--cc-sticky-tint': customColor,
        ...(ink ? { '--cc-sticky-ink': ink } : {}),
      } as React.CSSProperties)
    : undefined

  return (
    <div
      className={cn(
        'cc-sticky',
        !customColor && `cc-sticky-tone-${stickyTone(data.noteId)}`,
        !data.text && 'cc-sticky-empty',
        props.selected && 'cc-sticky-selected',
      )}
      style={stickyStyle}
    >
      <NodeResizer
        isVisible={Boolean(props.selected)}
        minWidth={140}
        minHeight={70}
        lineClassName="cc-resize-line"
        handleClassName="cc-resize-handle"
        onResizeStart={() => actions.beginInteraction()}
        onResizeEnd={(_event, params) => {
          actions.resizeSticky(data.noteId, params)
          actions.endInteraction()
        }}
      />
      {editing ? (
        <textarea
          ref={textRef}
          className="cc-sticky-input nodrag nopan nowheel"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commit}
          onMouseDown={stop}
          onKeyDown={(event) => {
            event.stopPropagation()
            if (event.key === 'Escape') {
              event.preventDefault()
              cancel()
            } else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
              event.preventDefault()
              commit()
            }
          }}
          placeholder="写点提醒…"
          aria-label="便签内容"
        />
      ) : (
        <div
          className="cc-sticky-text"
          onDoubleClick={(event) => {
            event.stopPropagation()
            event.preventDefault()
            setDraft(data.text)
            setEditing(true)
          }}
          title="双击编辑便签"
        >
          {data.text || '双击编辑便签…'}
        </div>
      )}
    </div>
  )
})

/* -------------------------------- Ghost -------------------------------- */

export const GhostNode = memo(function GhostNode(props: NodeProps) {
  const data = props.data as unknown as GhostNodeData
  const tag = data.change === 'add' ? '新增预览' : '变更预览'
  if (data.variant === 'group') {
    return (
      <div className="cc-ghost cc-ghost-group">
        <div className="cc-ghost-tag">{tag} · 分组</div>
        <div className="cc-ghost-title">{data.title}</div>
      </div>
    )
  }
  if (data.variant === 'sticky') {
    return (
      <div className="cc-ghost cc-ghost-sticky">
        <div className="cc-ghost-tag">{tag} · 便签</div>
        <div className="cc-ghost-text">{data.text}</div>
      </div>
    )
  }
  return (
    <div className="cc-ghost cc-ghost-card">
      <Handle type="target" position={Position.Left} id="in" className="cc-handle cc-handle-in" />
      <Handle type="source" position={Position.Right} id="out" className="cc-handle cc-handle-out" />
      <div className="cc-ghost-tag">{tag}</div>
      <div className="cc-ghost-title">{data.title}</div>
      {data.text ? <div className="cc-ghost-text">{data.text}</div> : null}
    </div>
  )
})

export const NODE_TYPES = {
  card: CardNode,
  group: GroupNode,
  sticky: StickyNode,
  ghost: GhostNode,
} as unknown as NodeTypes
