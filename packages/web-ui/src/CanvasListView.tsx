/** Lightweight list / overview view sharing board filter and search state. */
import React from 'react'
import {
  kindLabel,
  statusLabel,
  type BoardSnapshot,
  type NodeStatus,
  type SessionInfo,
} from '@dsh-weaveflow/core/protocol'
import {
  IconCheck,
  IconJump,
  IconPlus,
  IconProposals,
  IconX,
  KindGlyph,
} from './icons'
import { NodeStatusMenu } from './NodeStatusMenu'
import { ListAssignButton } from './ListAssignButton'
import {
  listViewSections,
  ownerMicroBadge,
  type FilterMatch,
  type ListItem,
  type ListSection,
} from './collab'
import { canWriteTopology, nodeOwnerOptions, shouldSubmitOnEnter } from './list-actions'
import { cn, ownerColor, truncate } from './util'

export interface CanvasListViewProps {
  snapshot: BoardSnapshot
  filterMatch: FilterMatch
  query: string
  /** Workspace sessions offered by the per-row owner quick switch. */
  sessions?: SessionInfo[]
  onOpenNode: (nodeId: string) => void
  onLocateNode: (nodeId: string) => void
  onGateDecision: (nodeId: string, decision: 'approve' | 'reject') => void
  onClearQuery: () => void
  /** Quick status switch from a list row (same behavior as the card popover). */
  onQuickStatus?: (nodeId: string, status: NodeStatus) => void
  /** Open the assign popover for a list row ("让 AI 处理"). */
  onAssignNode?: (nodeId: string) => void
  /**
   * Create a node from the inline create row. Receives the trimmed title and
   * the selected group id (`null` = 未分组); returning `false` keeps the draft.
   */
  onCreateNode?: (title: string, groupId: string | null) => void | boolean | Promise<void | boolean>
  /** Quick owner switch from a list row; `null` clears the owner. */
  onSetOwner?: (nodeId: string, ownerSession: string | null) => void
}

/* ------------------------- inline create row -------------------------- */

function CreateRow({
  groups,
  canCreate,
  onCreate,
}: {
  groups: BoardSnapshot['layout']['groups']
  canCreate: boolean
  onCreate: (title: string, groupId: string | null) => void | boolean | Promise<void | boolean>
}) {
  const [title, setTitle] = React.useState('')
  const [groupId, setGroupId] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const trimmed = title.trim()

  const submit = async () => {
    if (!trimmed || busy || !canCreate) return
    setBusy(true)
    try {
      const result = await onCreate(trimmed, groupId || null)
      if (result !== false) {
        setTitle('')
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <form
      className="cc-list-create"
      aria-label="新建节点"
      onSubmit={(event) => {
        event.preventDefault()
        void submit()
      }}
    >
      <input
        className="cc-list-create-input"
        value={title}
        onChange={(event) => setTitle(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            setTitle('')
            return
          }
          if (event.key === 'Enter') {
            // Always swallow the browser's implicit form submit: while an IME
            // composition is active Enter confirms the candidate, not the node.
            event.preventDefault()
            if (shouldSubmitOnEnter(event)) void submit()
          }
        }}
        placeholder="新建节点标题，回车创建"
        aria-label="新建节点标题"
        disabled={!canCreate}
        title={canCreate ? undefined : '只读会话：缺少拓扑修改权限'}
        spellCheck={false}
      />
      <select
        className="cc-list-create-group"
        value={groupId}
        onChange={(event) => setGroupId(event.target.value)}
        aria-label="选择分组"
        disabled={!canCreate}
        title="新节点放入哪个分组（默认未分组）"
      >
        <option value="">未分组</option>
        {groups.map((group) => (
          <option key={group.id} value={group.id}>
            {group.label || group.id}
          </option>
        ))}
      </select>
      <button
        type="submit"
        className="cc-btn cc-btn-sm cc-btn-primary cc-list-create-submit"
        disabled={!canCreate || !trimmed || busy}
        title={canCreate ? '创建节点（回车）' : '只读会话：缺少拓扑修改权限'}
      >
        <IconPlus size={12} />
        新建节点
      </button>
    </form>
  )
}

function ListRow({
  item,
  sessions,
  readOnly,
  onOpen,
  onLocate,
  onGateDecision,
  onQuickStatus,
  onAssignNode,
  onSetOwner,
}: {
  item: ListItem
  sessions: SessionInfo[]
  readOnly: boolean
  onOpen: () => void
  onLocate: () => void
  onGateDecision: (decision: 'approve' | 'reject') => void
  onQuickStatus: (status: NodeStatus) => void
  onAssignNode: () => void
  onSetOwner: (ownerSession: string | null) => void
}) {
  const owner = ownerMicroBadge({ owner_session: item.owner_session, owner_role: item.owner_role })
  const ownerOptions = nodeOwnerOptions(sessions, item.owner_session)
  const ownerLocked = item.frozen || readOnly
  const ownerTitle = item.frozen
    ? '节点已冻结，无法修改负责人'
    : readOnly
      ? '只读会话：缺少拓扑修改权限'
      : `负责人：${owner?.title.replace(/^负责人：/, '') ?? '未分配'}（可快速切换）`
  const onKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    if (event.target !== event.currentTarget) return
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      onOpen()
    }
  }
  return (
    <article
      className={cn(
        'cc-list-item',
        `cc-list-item-${item.status}`,
        item.reason && 'cc-list-item-has-reason',
        item.gateWaiting && 'cc-list-item-gate',
      )}
      data-node-id={item.id}
      data-status={item.status}
      role="button"
      tabIndex={0}
      aria-label={`${item.title} · ${statusLabel(item.status)}，打开节点详情`}
      onClick={onOpen}
      onKeyDown={onKeyDown}
    >
      <div className="cc-list-item-top">
        <span className={cn('cc-list-kind', `cc-list-kind-${item.kind}`)} title={kindLabel(item.kind)}>
          <KindGlyph kind={item.kind} size={13} />
        </span>
        <span className="cc-list-item-title" title={item.title}>
          {item.title}
        </span>
        <NodeStatusMenu
          nodeId={item.id}
          status={item.status}
          frozen={item.frozen}
          kind={item.kind}
          compact
          onQuickStatus={(nodeId, status) => {
            if (nodeId === item.id) onQuickStatus(status)
          }}
          onGateDecision={(nodeId, decision) => {
            if (nodeId === item.id) onGateDecision(decision)
          }}
        />
      </div>
      <div className="cc-list-item-meta">
        {item.owner_role && owner ? (
          <span
            className="cc-list-owner"
            style={{ '--cc-signal-color': ownerColor(item.owner_session, item.owner_role) } as React.CSSProperties}
            title={owner.title}
          >
            {owner.text} {owner.title.replace(/^负责人：/, '')}
          </span>
        ) : null}
        <span
          className="cc-list-owner-switch"
          style={{ '--cc-signal-color': ownerColor(item.owner_session, item.owner_role) } as React.CSSProperties}
        >
          <select
            className="cc-list-owner-select"
            value={item.owner_session ?? ''}
            aria-label={`设置负责人：${item.title}`}
            title={ownerTitle}
            disabled={ownerLocked}
            onClick={(event) => event.stopPropagation()}
            onMouseDown={(event) => event.stopPropagation()}
            onChange={(event) => {
              event.stopPropagation()
              onSetOwner(event.target.value || null)
            }}
          >
            {ownerOptions.map((option) => (
              <option key={option.value || '__none__'} value={option.value} title={option.title}>
                {option.label}
              </option>
            ))}
          </select>
        </span>
        {item.frozen ? <span className="cc-list-chip">已冻结</span> : null}
        {item.outputs_count > 0 ? (
          <span className="cc-list-chip" title={`${item.outputs_count} 个产出物`}>
            产出 {item.outputs_count}
          </span>
        ) : null}
        {item.pending_proposals > 0 ? (
          <span className="cc-list-chip cc-list-chip-warn" title={`${item.pending_proposals} 条待审提议`}>
            <IconProposals size={10} />
            {item.pending_proposals}
          </span>
        ) : null}
        {item.tags.slice(0, 3).map((tag) => (
          <span className="cc-list-tag" key={tag}>
            #{tag}
          </span>
        ))}
      </div>
      {item.summary && !(item.reason && item.reason.text === item.summary) ? (
        <div className="cc-list-item-summary" title={item.summary}>
          {truncate(item.summary, 120)}
        </div>
      ) : null}
      {item.reason ? (
        <div
          className={cn('cc-list-item-reason', `cc-list-item-reason-${item.reason.tone}`)}
          title={item.reason.text}
        >
          <span className="cc-card-reason-dot" aria-hidden="true" />
          <span>{truncate(item.reason.text, 140)}</span>
        </div>
      ) : null}
      <div className="cc-list-item-actions">
        {item.gateWaiting ? (
          <div className="cc-gate-quick cc-list-gate-slot nodrag nopan" role="group" aria-label="审批门快捷操作">
            <button
              type="button"
              className="cc-gate-quick-btn cc-gate-approve"
              disabled={item.frozen}
              title={item.frozen ? '审批门已冻结，无法操作' : '通过审批门'}
              onClick={(event) => {
                event.stopPropagation()
                if (!item.frozen) onGateDecision('approve')
              }}
            >
              <IconCheck size={11} />
              通过
            </button>
            <button
              type="button"
              className="cc-gate-quick-btn cc-gate-reject"
              disabled={item.frozen}
              title={item.frozen ? '审批门已冻结，无法操作' : '驳回审批门'}
              onClick={(event) => {
                event.stopPropagation()
                if (!item.frozen) onGateDecision('reject')
              }}
            >
              <IconX size={11} />
              驳回
            </button>
          </div>
        ) : null}
        <span className="cc-list-item-actions-spacer" />
        <div className="cc-list-row-actions">
          <ListAssignButton nodeId={item.id} title={item.title} onAssign={() => onAssignNode()} />
          <button
            type="button"
            className="cc-list-action"
            title="切换到画布并居中定位该节点"
            onClick={(event) => {
              event.stopPropagation()
              onLocate()
            }}
          >
            <IconJump size={12} />
            定位画布
          </button>
          <button
            type="button"
            className="cc-list-action"
            title="打开节点详情抽屉"
            onClick={(event) => {
              event.stopPropagation()
              onOpen()
            }}
          >
            详情
          </button>
        </div>
      </div>
    </article>
  )
}

function ListSectionBlock({
  section,
  sessions,
  readOnly,
  onOpenNode,
  onLocateNode,
  onGateDecision,
  onQuickStatus,
  onAssignNode,
  onSetOwner,
}: {
  section: ListSection
  sessions: SessionInfo[]
  readOnly: boolean
  onOpenNode: (nodeId: string) => void
  onLocateNode: (nodeId: string) => void
  onGateDecision: (nodeId: string, decision: 'approve' | 'reject') => void
  onQuickStatus: (nodeId: string, status: NodeStatus) => void
  onAssignNode: (nodeId: string) => void
  onSetOwner: (nodeId: string, ownerSession: string | null) => void
}) {
  return (
    <section
      className="cc-list-section"
      data-group-id={section.id}
      aria-label={`${section.label}（${section.done}/${section.total} 完成）`}
    >
      <header className="cc-list-section-head">
        <span
          className={cn('cc-list-section-dot', !section.color && 'cc-list-section-dot-default')}
          style={section.color ? ({ '--cc-list-dot': section.color } as React.CSSProperties) : undefined}
          aria-hidden="true"
        />
        <h3 className="cc-list-section-title">{section.label}</h3>
        <span className="cc-list-section-progress" title={`${section.done}/${section.total} 已完成`}>
          {section.done}/{section.total}
        </span>
      </header>
      <div className="cc-list-items">
        {section.items.map((item) => (
          <ListRow
            key={item.id}
            item={item}
            sessions={sessions}
            readOnly={readOnly}
            onOpen={() => onOpenNode(item.id)}
            onLocate={() => onLocateNode(item.id)}
            onGateDecision={(decision) => onGateDecision(item.id, decision)}
            onQuickStatus={(status) => onQuickStatus(item.id, status)}
            onAssignNode={() => onAssignNode(item.id)}
            onSetOwner={(ownerSession) => onSetOwner(item.id, ownerSession)}
          />
        ))}
      </div>
    </section>
  )
}

export function CanvasListView({
  snapshot,
  filterMatch,
  query,
  sessions,
  onOpenNode,
  onLocateNode,
  onGateDecision,
  onClearQuery,
  onQuickStatus,
  onAssignNode,
  onCreateNode,
  onSetOwner,
}: CanvasListViewProps) {
  const sections = React.useMemo(
    () => listViewSections(snapshot, { filter: filterMatch, query: query.trim() ? query : null }),
    [snapshot, filterMatch, query],
  )
  const groups = React.useMemo(
    () =>
      [...(snapshot.layout?.groups ?? [])].sort(
        (a, b) => (a.x ?? 0) - (b.x ?? 0) || String(a.id).localeCompare(String(b.id)),
      ),
    [snapshot.layout?.groups],
  )
  const sessionList = sessions ?? []
  const readOnly = !canWriteTopology(snapshot)
  const total = sections.reduce((sum, section) => sum + section.items.length, 0)
  const trimmed = query.trim()
  return (
    <div className="cc-list-view" role="region" aria-label="工作流清单视图">
      <div className="cc-list-toolbar">
        <div className="cc-list-toolbar-main">
          <span className="cc-list-toolbar-title">工作流清单</span>
          <span className="cc-list-toolbar-count">
            {total} 个节点{filterMatch.active || trimmed ? ' · 已筛选' : ''}
          </span>
        </div>
        {trimmed ? (
          <span className="cc-list-query-chip" title={`当前搜索：${trimmed}`}>
            搜索：{truncate(trimmed, 28)}
            <button
              type="button"
              className="cc-list-query-clear"
              aria-label="清除搜索条件"
              title="清除搜索条件"
              onClick={onClearQuery}
            >
              <IconX size={11} />
            </button>
          </span>
        ) : null}
      </div>
      <div className="cc-list-scroll">
        <CreateRow
          groups={groups}
          canCreate={!readOnly}
          onCreate={(title, groupId) => onCreateNode?.(title, groupId)}
        />
        {sections.length === 0 ? (
          <div className="cc-list-empty">
            <div className="cc-list-empty-title">
              {snapshot.nodes.length === 0 ? '画板还没有节点' : '当前筛选条件下没有匹配的节点'}
            </div>
            <div className="cc-list-empty-hint">
              {snapshot.nodes.length === 0
                ? '切回画布视图，双击空白处或使用底部工具坞新建节点。'
                : '试试切换到其他筛选条件，或清除搜索关键词。'}
            </div>
          </div>
        ) : (
          sections.map((section) => (
            <ListSectionBlock
              key={section.id}
              section={section}
              sessions={sessionList}
              readOnly={readOnly}
              onOpenNode={onOpenNode}
              onLocateNode={onLocateNode}
              onGateDecision={onGateDecision}
              onQuickStatus={(nodeId, status) => onQuickStatus?.(nodeId, status)}
              onAssignNode={(nodeId) => onAssignNode?.(nodeId)}
              onSetOwner={(nodeId, ownerSession) => onSetOwner?.(nodeId, ownerSession)}
            />
          ))
        )}
      </div>
    </div>
  )
}
