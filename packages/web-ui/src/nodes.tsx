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
  IconBell,
  IconChevronDown,
  IconChevronRight,
  IconCheck,
  IconLock,
  IconMessage,
  IconProposals,
  IconUser,
  IconX,
  KindGlyph,
} from './icons'
import { SafeImage } from './ui'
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

  useEffect(() => {
    if (!editing) setDraft(node.title)
  }, [node.title, editing])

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
  const showReviewLens = lens === 'review'
  const firstIssue = node.issues && node.issues.length > 0 ? node.issues[0]! : null
  const link = node.board_link
  const gateMode = kind === 'gate' ? gateModeLabel(node.gate_mode) : null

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
      <Handle type="target" position={Position.Left} id="in" className="cc-handle cc-handle-in" isConnectable={props.isConnectable} />
      <Handle type="source" position={Position.Right} id="out" className="cc-handle cc-handle-out" isConnectable={props.isConnectable} />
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
            <span className="cc-status-pill" title={`状态：${statusLabel(status)}`}>
              <span className="cc-status-dot" />
              {statusLabel(status)}
            </span>
          </div>

          <div className="cc-card-meta">
            {data.ownerLabel ? (
              <span className="cc-owner-badge" title={`负责：${node.owner_role ? `角色 ${node.owner_role}` : node.owner_session ?? ''}`}>
                <IconUser size={11} />
                {data.ownerLabel}
              </span>
            ) : null}
            {gateMode ? <span className="cc-meta-chip cc-gate-mode">{gateMode}</span> : null}
            {node.frozen ? (
              <span className="cc-badge cc-badge-frozen" title={node.frozen_by ? `冻结来源：${node.frozen_by}` : '已冻结'}>
                <IconLock size={11} />
                冻结
              </span>
            ) : null}
            {node.pending_proposals > 0 ? (
              <span className="cc-badge cc-badge-proposal" title={`${node.pending_proposals} 条待审提议`}>
                <IconProposals size={11} />
                待审 {node.pending_proposals}
              </span>
            ) : null}
            {showReviewLens && node.notes_count > 0 ? (
              <span className="cc-badge cc-badge-notes" title={`${node.notes_count} 条批注`}>
                <IconMessage size={11} />
                {node.notes_count}
              </span>
            ) : null}
            {showReviewLens && node.has_directives ? (
              <span className="cc-badge cc-badge-directive" title="含人工指令">
                <IconBell size={11} />
                指令
              </span>
            ) : null}
            {verdict ? (
              <span className={cn('cc-badge', `cc-badge-verdict-${verdict}`)} title="最新评审结论">
                {verdict === 'pass' ? <IconCheck size={11} /> : verdict === 'fail' ? <IconX size={11} /> : <IconMessage size={11} />}
                {verdict === 'pass' ? '通过' : verdict === 'fail' ? '驳回' : '评审'}
              </span>
            ) : null}
            {isMissing ? (
              <span className="cc-badge cc-badge-danger" title="源文件缺失">
                <IconAlert size={11} />
                断链
              </span>
            ) : null}
            {isDegraded && !isMissing ? (
              <span className="cc-badge cc-badge-warn" title="解析降级">
                <IconAlert size={11} />
                降级
              </span>
            ) : null}
          </div>

          {node.summary ? <div className="cc-card-summary">{node.summary}</div> : null}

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
                  <span className="cc-board-progress-track">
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
        </div>

        {cover ? (
          <div className="cc-card-cover">
            <SafeImage
              src={assetUrlSafe(data, cover.path, cover.mtime)}
              alt={cover.caption || '产出图'}
              className="cc-card-cover-img"
              fallbackLabel={cover.path}
            />
            {extraImages > 0 ? <span className="cc-cover-more">+{extraImages}</span> : null}
            {cover.pinned ? (
              <span className="cc-cover-pin" title="封面图">
                <IconArtifact size={11} />
              </span>
            ) : null}
          </div>
        ) : null}
      </div>

      {isMissing ? (
        <div className="cc-card-warning cc-warning-missing">
          <IconAlert size={12} />
          <span>源文件缺失{node.source ? `：${truncate(node.source, 42)}` : ''}</span>
        </div>
      ) : isDegraded ? (
        <div className="cc-card-warning cc-warning-degraded" title={node.issues.map((i) => (i.line ? `第 ${i.line} 行：` : '') + i.message).join('\n')}>
          <IconAlert size={12} />
          <span>
            {firstIssue
              ? `${firstIssue.line ? `第 ${firstIssue.line} 行：` : ''}${truncate(firstIssue.message, 48)}`
              : 'front matter 解析失败'}
          </span>
        </div>
      ) : null}

      <span className="cc-card-open-hint" aria-hidden="true">
        双击查看详情
      </span>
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

  return (
    <div
      className={cn('cc-sticky', !data.text && 'cc-sticky-empty', props.selected && 'cc-sticky-selected')}
      style={data.color ? ({ '--cc-sticky-tint': data.color } as React.CSSProperties) : undefined}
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
      <span className="cc-sticky-bar" aria-hidden="true" />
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
