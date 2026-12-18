/**
 * Right-side sheets: proposals / previews / alerts list and the preview review
 * sheet (client-side line diff + visual change summary; ghost nodes are drawn
 * on the canvas behind the sheet).
 */
import React, { useMemo, useState } from 'react'
import {
  type Alert,
  type BoardSnapshot,
  type Preview,
  type ProposalSummary,
  type SessionInfo,
} from '@dsh-weaveflow/core/protocol'
import { classifyFileChange, diffLines, diffStats, visibleDiffRows, type FileChangeKind } from './diff'
import { EmptyState, Spinner, useModalEscape, type ConfirmRequest } from './ui'
import {
  IconAlert,
  IconArtifact,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconClose,
  IconEye,
  IconJump,
  IconProposals,
  IconRefresh,
  IconX,
} from './icons'
import { shortId } from './ids'
import { cn, formatDateTime, formatRelativeTime, truncate } from './util'
import type { CanvasStore } from './store'
import type { ProposalsTab } from './types'
import { ProposalDiffView } from './ProposalDiffView'
import { ProposalRejectModal } from './ProposalRejectModal'

type ConfirmFn = (request: ConfirmRequest) => void

const PROPOSAL_STATUS: Record<string, { label: string; cls: string }> = {
  pending: { label: '待审', cls: 'cc-badge-verdict-info' },
  approved: { label: '已批准', cls: 'cc-badge-verdict-pass' },
  rejected: { label: '已拒绝', cls: 'cc-badge-verdict-fail' },
  superseded: { label: '已取代', cls: 'cc-badge-muted' },
  conflict: { label: '冲突', cls: 'cc-badge-verdict-fail' },
}

const PREVIEW_STATUS: Record<string, { label: string; cls: string }> = {
  pending: { label: '待确认', cls: 'cc-badge-verdict-info' },
  accepted: { label: '已接受', cls: 'cc-badge-verdict-pass' },
  rejected: { label: '已拒绝', cls: 'cc-badge-verdict-fail' },
  conflict: { label: '冲突', cls: 'cc-badge-verdict-fail' },
}

const ALERT_KIND_LABELS: Record<string, string> = {
  FROZEN_EXTERNAL_MODIFY: '冻结节点被外部修改',
  PARSE_ERROR: '解析错误',
  LAYOUT_CORRUPT: '布局文件损坏',
  OTHER: '告警',
}

const FILE_CHANGE_LABELS: Record<FileChangeKind, string> = {
  added: '新增',
  deleted: '删除',
  modified: '修改',
  unchanged: '无变化',
}

export interface ProposalsPanelProps {
  store: CanvasStore
  snapshot: BoardSnapshot
  sessions: SessionInfo[]
  initialTab?: ProposalsTab
  onClose: () => void
  onOpenPreview: (previewId: string) => void
  onOpenNode: (nodeId: string) => void
  onConfirm: ConfirmFn
  /** Preview a pending proposal's ops on the canvas (optional). */
  onPreviewProposal?: (proposal: ProposalSummary) => void
  /** Id of the proposal currently shown as canvas preview, if any. */
  previewingProposalId?: string | null
}

function sessionTitle(sessions: SessionInfo[], sessionId: string): string {
  const found = (sessions ?? []).find((session) => session.sessionId === sessionId)
  return found?.displayTitle || found?.title || `会话 ${shortId(sessionId)}`
}

export function ProposalsPanel(props: ProposalsPanelProps) {
  const { store, snapshot, onClose } = props
  const [tab, setTab] = useState<ProposalsTab>(props.initialTab ?? 'proposals')
  const [busyId, setBusyId] = useState<string | null>(null)
  /** Proposal whose reject-reason dialog is open (Stage B2). */
  const [rejectTarget, setRejectTarget] = useState<ProposalSummary | null>(null)
  useModalEscape(onClose, true)

  const proposals = useMemo<ProposalSummary[]>(() => {
    const list = (snapshot.proposals ?? []).filter((proposal) => proposal.board_id === snapshot.board.id)
    return [...list].sort((a, b) => {
      const pendingDiff = Number(b.status === 'pending') - Number(a.status === 'pending')
      if (pendingDiff !== 0) return pendingDiff
      return String(b.created_at ?? '').localeCompare(String(a.created_at ?? ''))
    })
  }, [snapshot.proposals, snapshot.board.id])

  const previews = useMemo<Preview[]>(() => {
    const list = (snapshot.previews ?? []).filter((preview) => preview.board_id === snapshot.board.id)
    return [...list].sort((a, b) => {
      const pendingDiff = Number(b.status === 'pending') - Number(a.status === 'pending')
      if (pendingDiff !== 0) return pendingDiff
      return String(b.created_at ?? '').localeCompare(String(a.created_at ?? ''))
    })
  }, [snapshot.previews, snapshot.board.id])

  const alerts = (snapshot.alerts ?? []).filter((alert) => alert.board_id === snapshot.board.id)
  const pendingProposalCount = proposals.filter((p) => p.status === 'pending').length
  const pendingPreviewCount = previews.filter((p) => p.status === 'pending').length

  const runProposal = async (proposal: ProposalSummary, decision: 'once' | 'grant' | 'reject'): Promise<void> => {
    setBusyId(proposal.id)
    try {
      await store.decideProposal(proposal.id, decision)
    } finally {
      setBusyId(null)
    }
  }

  const askProposal = (proposal: ProposalSummary, decision: 'once' | 'grant' | 'reject') => {
    if (decision === 'once') {
      void runProposal(proposal, 'once')
      return
    }
    if (decision === 'grant') {
      props.onConfirm({
        title: '批准并授权该会话？',
        message: `会话「${proposal.session_title || shortId(proposal.session_id)}」将获得范围「${proposal.requested_scope || '默认范围'}」的持续授权，可在该范围内继续修改画板而无需逐次审批。`,
        confirmLabel: '批准并授权',
        run: async () => {
          await runProposal(proposal, 'grant')
        },
      })
      return
    }
    // Reject collects an optional reason instead of the generic confirm shell.
    setRejectTarget(proposal)
  }

  const runPreview = async (preview: Preview, decision: 'accept' | 'reject'): Promise<void> => {
    setBusyId(preview.id)
    try {
      await store.decidePreview(preview.id, decision)
    } finally {
      setBusyId(null)
    }
  }

  const askPreview = (preview: Preview, decision: 'accept' | 'reject') => {
    if (decision === 'accept') {
      props.onConfirm({
        title: '接受该预览并写入画板？',
        message: `将把 ${preview.files.length} 个文件的变更写入工作区，并刷新画板。`,
        confirmLabel: '接受并写入',
        run: async () => {
          await runPreview(preview, 'accept')
        },
      })
    } else {
      props.onConfirm({
        title: '拒绝该预览？',
        message: '拒绝后不会写入任何文件，AI 会话会收到拒绝结果。',
        confirmLabel: '拒绝预览',
        danger: true,
        run: async () => {
          await runPreview(preview, 'reject')
        },
      })
    }
  }

  const askAlertRollback = (alert: Alert) => {
    props.onConfirm({
      title: '回滚被修改的文件？',
      message: '将使用最近一次快照恢复该文件；此操作不可撤销。',
      confirmLabel: '回滚',
      danger: true,
      run: async () => {
        await store.resolveAlert(alert.id, 'rollback')
      },
    })
  }

  const renderProposals = () => {
    if (proposals.length === 0) {
      return (
        <EmptyState
          icon={<IconProposals size={26} />}
          title="还没有提议"
          description="当 AI 会话需要修改画板（增删节点、连线、改状态）时，会先生成提议等待你审批。"
        />
      )
    }
    return (
      <div className="cc-proposal-list">
        {proposals.map((proposal) => {
          const status = PROPOSAL_STATUS[proposal.status] ?? { label: proposal.status, cls: 'cc-badge-muted' }
          const pending = proposal.status === 'pending'
          const busy = busyId === proposal.id
          return (
            <div className={cn('cc-proposal-card', pending && 'cc-proposal-card-pending')} key={proposal.id}>
              <div className="cc-proposal-head">
                <span className={cn('cc-badge', status.cls)}>{status.label}</span>
                <span className="cc-proposal-session">
                  {proposal.session_title || sessionTitle(props.sessions, proposal.session_id)}
                </span>
                <span className="cc-drawer-spacer" />
                <span className="cc-proposal-time" title={formatDateTime(proposal.created_at)}>
                  {formatRelativeTime(proposal.created_at)}
                </span>
              </div>
              <div className="cc-proposal-reason">{proposal.reason}</div>
              <div className="cc-proposal-summary">{proposal.summary}</div>
              <div className="cc-proposal-meta">
                <span className="cc-meta-chip">{proposal.op_count} 个操作</span>
                {proposal.requested_scope ? <span className="cc-meta-chip">申请范围：{proposal.requested_scope}</span> : null}
                <span className="cc-meta-chip cc-mono">{shortId(proposal.id)}</span>
              </div>
              {proposal.status === 'rejected' && proposal.decision_reason ? (
                <div
                  className="cc-proposal-decision"
                  title={`${proposal.decision_reason}${proposal.decided_at ? ` · ${formatDateTime(proposal.decided_at)}` : ''}`}
                  data-decision-reason={proposal.decision_reason}
                >
                  <span className="cc-proposal-decision-label">拒绝原因</span>
                  <span className="cc-proposal-decision-text">{truncate(proposal.decision_reason, 120)}</span>
                </div>
              ) : null}
              <ProposalDiffView
                proposal={proposal}
                snapshot={snapshot}
                onPreviewProposal={props.onPreviewProposal}
                previewing={props.previewingProposalId === proposal.id}
              />
              {pending ? (
                <div className="cc-proposal-actions">
                  <button type="button" className="cc-btn cc-btn-primary cc-btn-sm" disabled={busy} onClick={() => askProposal(proposal, 'once')} title="只应用本次提议包含的操作">
                    {busy ? <Spinner size={12} /> : <IconCheck size={13} />}
                    批准一次
                  </button>
                  <button type="button" className="cc-btn cc-btn-sm" disabled={busy} onClick={() => askProposal(proposal, 'grant')} title="批准本次修改，并授权该会话在申请范围内继续修改">
                    <IconEye size={13} />
                    批准并授权
                  </button>
                  <button
                    type="button"
                    className="cc-btn cc-btn-sm cc-btn-danger-ghost"
                    disabled={busy}
                    data-reject-proposal={proposal.id}
                    onClick={() => askProposal(proposal, 'reject')}
                  >
                    <IconX size={13} />
                    拒绝
                  </button>
                </div>
              ) : null}
            </div>
          )
        })}
      </div>
    )
  }

  const renderPreviews = () => {
    if (previews.length === 0) {
      return (
        <EmptyState
          icon={<IconArtifact size={26} />}
          title="还没有待审预览"
          description="当 AI 在「先预览再写入」模式下修改文件时，会先产出差异预览，由你确认后才写入磁盘。"
        />
      )
    }
    return (
      <div className="cc-proposal-list">
        {previews.map((preview) => {
          const status = PREVIEW_STATUS[preview.status] ?? { label: preview.status, cls: 'cc-badge-muted' }
          const pending = preview.status === 'pending'
          const busy = busyId === preview.id
          const changed = preview.visual?.changed
          const changedNodes = (changed?.node_ids ?? [])
            .map((id) => (preview.visual?.nodes ?? snapshot.nodes).find((node) => node.id === id)?.title || id)
            .slice(0, 4)
          return (
            <div className={cn('cc-proposal-card', pending && 'cc-proposal-card-pending')} key={preview.id}>
              <div className="cc-proposal-head">
                <span className={cn('cc-badge', status.cls)}>{status.label}</span>
                <span className="cc-proposal-session">{preview.description || 'AI 生成的变更预览'}</span>
                <span className="cc-drawer-spacer" />
                <span className="cc-proposal-time" title={formatDateTime(preview.created_at)}>
                  {formatRelativeTime(preview.created_at)}
                </span>
              </div>
              <div className="cc-proposal-meta">
                <span className="cc-meta-chip">{preview.files.length} 个文件</span>
                <span className="cc-meta-chip">会话 {shortId(preview.session_id)}</span>
                <span className="cc-meta-chip">基于 rev {preview.before_rev}</span>
              </div>
              {changedNodes.length > 0 ? (
                <div className="cc-preview-changed">
                  <span className="cc-muted-text">涉及节点：</span>
                  {changedNodes.map((title) => (
                    <span className="cc-tag" key={title}>
                      {title}
                    </span>
                  ))}
                  {(changed?.node_ids?.length ?? 0) > changedNodes.length ? (
                    <span className="cc-muted-text">等 {changed?.node_ids?.length} 个</span>
                  ) : null}
                </div>
              ) : null}
              {preview.error ? (
                <div className="cc-inline-error">
                  <IconAlert size={12} />
                  {preview.error}
                </div>
              ) : null}
              <div className="cc-proposal-actions">
                <button type="button" className="cc-btn cc-btn-primary cc-btn-sm" onClick={() => props.onOpenPreview(preview.id)}>
                  <IconEye size={13} />
                  {pending ? '查看差异并决定' : '查看差异'}
                </button>
                {pending ? (
                  <>
                    <button type="button" className="cc-btn cc-btn-sm cc-btn-ok" disabled={busy} onClick={() => askPreview(preview, 'accept')}>
                      {busy ? <Spinner size={12} /> : <IconCheck size={13} />}
                      接受
                    </button>
                    <button type="button" className="cc-btn cc-btn-sm cc-btn-danger-ghost" disabled={busy} onClick={() => askPreview(preview, 'reject')}>
                      <IconX size={13} />
                      拒绝
                    </button>
                  </>
                ) : null}
              </div>
            </div>
          )
        })}
      </div>
    )
  }

  const renderAlerts = () => {
    if (alerts.length === 0) {
      return <EmptyState icon={<IconAlert size={26} />} title="没有告警" description="冻结节点被外部修改、front matter 解析失败或 layout.json 损坏时会在这里提示。" />
    }
    return (
      <div className="cc-proposal-list">
        {alerts.map((alert) => (
          <div className="cc-alert-card" key={alert.id}>
            <div className="cc-alert-head">
              <IconAlert size={14} />
              <span className="cc-alert-kind">{ALERT_KIND_LABELS[alert.kind] ?? alert.kind}</span>
              <span className="cc-drawer-spacer" />
              <span className="cc-proposal-time" title={formatDateTime(alert.detected_at)}>
                {formatRelativeTime(alert.detected_at)}
              </span>
            </div>
            <div className="cc-alert-message">{alert.message}</div>
            {alert.path ? (
              <div className="cc-alert-path" title={alert.path}>
                <IconArtifact size={12} /> {alert.path}
              </div>
            ) : null}
            <div className="cc-alert-actions">
              {alert.node_id && snapshot.nodes.some((node) => node.id === alert.node_id) ? (
                <button type="button" className="cc-btn cc-btn-sm" onClick={() => props.onOpenNode(alert.node_id!)}>
                  <IconJump size={12} />
                  打开节点
                </button>
              ) : null}
              {alert.can_rollback ? (
                <button type="button" className="cc-btn cc-btn-sm cc-btn-danger-ghost" onClick={() => askAlertRollback(alert)}>
                  <IconRefresh size={12} />
                  回滚
                </button>
              ) : null}
              <button
                type="button"
                className="cc-btn cc-btn-sm"
                onClick={() => {
                  void store.resolveAlert(alert.id, 'dismiss')
                }}
              >
                忽略
              </button>
            </div>
          </div>
        ))}
      </div>
    )
  }

  return (
    <>
      <aside className="cc-sheet cc-proposals-sheet" role="dialog" aria-label="提议与告警" onMouseDown={(event) => event.stopPropagation()}>
      <header className="cc-sheet-head">
        <div className="cc-sheet-title-row">
          <span className="cc-sheet-icon">
            <IconProposals size={18} />
          </span>
          <h3 className="cc-sheet-title">提议 · 预览 · 告警</h3>
          <span className="cc-drawer-spacer" />
          <button type="button" className="cc-icon-btn" onClick={onClose} title="关闭（Esc）" aria-label="关闭">
            <IconClose size={16} />
          </button>
        </div>
        <div className="cc-drawer-tabs cc-sheet-tabs" role="tablist" aria-label="面板分类">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'proposals'}
            className={cn('cc-drawer-tab', tab === 'proposals' && 'cc-drawer-tab-active')}
            onClick={() => setTab('proposals')}
          >
            <IconProposals size={14} />
            提议
            {pendingProposalCount > 0 ? <span className="cc-tab-count">{pendingProposalCount}</span> : null}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'previews'}
            className={cn('cc-drawer-tab', tab === 'previews' && 'cc-drawer-tab-active')}
            onClick={() => setTab('previews')}
          >
            <IconEye size={14} />
            预览
            {pendingPreviewCount > 0 ? <span className="cc-tab-count">{pendingPreviewCount}</span> : null}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'alerts'}
            className={cn('cc-drawer-tab', tab === 'alerts' && 'cc-drawer-tab-active')}
            onClick={() => setTab('alerts')}
          >
            <IconAlert size={14} />
            告警
            {alerts.length > 0 ? <span className="cc-tab-count">{alerts.length}</span> : null}
          </button>
        </div>
      </header>
      <div className="cc-sheet-body">
        {tab === 'proposals' ? renderProposals() : null}
        {tab === 'previews' ? renderPreviews() : null}
        {tab === 'alerts' ? renderAlerts() : null}
      </div>
      </aside>
      {rejectTarget ? (
        <ProposalRejectModal
          proposal={rejectTarget}
          onSubmit={(reason) => store.decideProposal(rejectTarget.id, 'reject', reason)}
          onClose={() => setRejectTarget(null)}
        />
      ) : null}
    </>
  )
}

/* ---------------------------- Preview review --------------------------- */

export interface PreviewReviewProps {
  store: CanvasStore
  snapshot: BoardSnapshot
  sessions: SessionInfo[]
  previewId: string
  onClose: () => void
  onConfirm: ConfirmFn
}

export function PreviewReview(props: PreviewReviewProps) {
  const { store, snapshot, previewId } = props
  const preview = (snapshot.previews ?? []).find((item) => item.id === previewId) ?? null
  const [busy, setBusy] = useState<'accept' | 'reject' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({})
  useModalEscape(props.onClose, true)

  const fileEntries = useMemo(() => {
    if (!preview) return []
    return preview.files.map((file) => {
      const kind = classifyFileChange(file.before, file.after)
      const lines = diffLines(file.before, file.after)
      const stats = diffStats(lines)
      return { file, kind, lines, stats, rows: visibleDiffRows(lines, 3) }
    })
  }, [preview])

  const decide = async (decision: 'accept' | 'reject'): Promise<boolean> => {
    setBusy(decision)
    setError(null)
    try {
      const result = await store.decidePreview(previewId, decision)
      if (!result.ok) {
        setError(result.error?.message ?? '处理预览失败')
        return false
      }
      return true
    } finally {
      setBusy(null)
    }
  }

  const askDecide = (decision: 'accept' | 'reject') => {
    if (!preview) return
    if (decision === 'accept') {
      props.onConfirm({
        title: '接受预览并写入画板？',
        message: `将把 ${preview.files.length} 个文件的变更写入工作区，并更新画板到新版本。`,
        confirmLabel: '接受并写入',
        run: async () => {
          const ok = await decide('accept')
          if (ok) props.onClose()
        },
      })
    } else {
      props.onConfirm({
        title: '拒绝该预览？',
        message: '拒绝后不会写入任何文件，AI 会话会收到拒绝结果。',
        confirmLabel: '拒绝预览',
        danger: true,
        run: async () => {
          const ok = await decide('reject')
          if (ok) props.onClose()
        },
      })
    }
  }

  const headerBadge = preview ? PREVIEW_STATUS[preview.status] ?? { label: preview.status, cls: 'cc-badge-muted' } : null
  const pending = preview?.status === 'pending'
  const changed = preview?.visual?.changed

  return (
    <aside className="cc-sheet cc-preview-sheet" role="dialog" aria-label="预览审阅" onMouseDown={(event) => event.stopPropagation()}>
      <header className="cc-sheet-head">
        <div className="cc-sheet-title-row">
          <span className="cc-sheet-icon">
            <IconEye size={18} />
          </span>
          <h3 className="cc-sheet-title">预览审阅</h3>
          {headerBadge ? <span className={cn('cc-badge', headerBadge.cls)}>{headerBadge.label}</span> : null}
          <span className="cc-drawer-spacer" />
          <button type="button" className="cc-icon-btn" onClick={props.onClose} title="关闭（Esc）" aria-label="关闭">
            <IconClose size={16} />
          </button>
        </div>
        {preview ? (
          <div className="cc-sheet-subtitle">
            <span>{preview.description || 'AI 生成的变更预览'}</span>
            <span className="cc-muted-text">
              {sessionTitle(props.sessions, preview.session_id)} · {formatRelativeTime(preview.created_at)} · 基于 rev {preview.before_rev}
            </span>
          </div>
        ) : null}
      </header>

      <div className="cc-sheet-body cc-preview-body">
        {!preview ? (
          <EmptyState
            icon={<IconEye size={26} />}
            title="预览已不存在"
            description="它可能已被接受、拒绝，或画板已刷新。"
          />
        ) : (
          <>
            {preview.error ? (
              <div className="cc-warning-box">
                <div className="cc-warning-title">
                  <IconAlert size={14} />
                  预览问题
                </div>
                <div className="cc-warning-text">{preview.error}</div>
              </div>
            ) : null}

            {changed ? (
              <div className="cc-preview-visual">
                <div className="cc-section-title">画布上的幽灵预览</div>
                <div className="cc-preview-visual-body">
                  <span className="cc-muted-text">画布左侧以紫色虚线显示应用后的节点与连线：</span>
                  {(changed.node_ids ?? []).length > 0 ? (
                    <div className="cc-preview-changed">
                      <span className="cc-muted-text">节点</span>
                      {(changed.node_ids ?? []).map((id) => {
                        const node = (preview.visual?.nodes ?? snapshot.nodes).find((item) => item.id === id)
                        return (
                          <span className={cn('cc-tag', node ? undefined : 'cc-tag-removed')} key={id}>
                            {node?.title || id}
                            {node ? '' : '（移除）'}
                          </span>
                        )
                      })}
                    </div>
                  ) : null}
                  {(changed.edge_ids ?? []).length > 0 ? (
                    <div className="cc-preview-changed">
                      <span className="cc-muted-text">连线</span>
                      {(changed.edge_ids ?? []).map((id) => (
                        <span className="cc-tag" key={id}>
                          {shortId(id)}
                        </span>
                      ))}
                    </div>
                  ) : null}
                  {(changed.group_ids ?? []).length + (changed.sticky_ids ?? []).length > 0 ? (
                    <div className="cc-preview-changed">
                      <span className="cc-muted-text">分组 / 便签</span>
                      {(changed.group_ids ?? []).map((id) => (
                        <span className="cc-tag" key={id}>
                          分组 {shortId(id)}
                        </span>
                      ))}
                      {(changed.sticky_ids ?? []).map((id) => (
                        <span className="cc-tag" key={id}>
                          便签 {shortId(id)}
                        </span>
                      ))}
                    </div>
                  ) : null}
                </div>
              </div>
            ) : null}

            <div className="cc-preview-files">
              <div className="cc-section-title">
                文件差异（{preview.files.length} 个文件）
              </div>
              {fileEntries.length === 0 ? (
                <div className="cc-muted-text">这次预览没有文件变更。</div>
              ) : (
                fileEntries.map(({ file, kind, stats, rows }) => {
                  const isCollapsed = collapsed[file.path] ?? kind === 'unchanged'
                  return (
                    <div className={cn('cc-diff-file', `cc-diff-file-${kind}`)} key={file.path}>
                      <button
                        type="button"
                        className="cc-diff-file-head"
                        onClick={() => setCollapsed((prev) => ({ ...prev, [file.path]: !isCollapsed }))}
                        aria-expanded={!isCollapsed}
                      >
                        {isCollapsed ? <IconChevronRight size={14} /> : <IconChevronDown size={14} />}
                        <span className="cc-diff-path" title={file.path}>
                          {file.path}
                        </span>
                        <span className={cn('cc-diff-kind', `cc-diff-kind-${kind}`)}>{FILE_CHANGE_LABELS[kind]}</span>
                        <span className="cc-diff-stats">
                          <span className="cc-diff-added">+{stats.added}</span>
                          <span className="cc-diff-removed">-{stats.removed}</span>
                        </span>
                      </button>
                      {!isCollapsed ? (
                        <div className="cc-diff-body">
                          {rows.length === 0 ? (
                            <div className="cc-diff-empty">（空文件）</div>
                          ) : (
                            rows.map((row, rowIndex) =>
                              row.kind === 'gap' ? (
                                <div className="cc-diff-gap" key={`gap-${rowIndex}`}>
                                  ··· 省略 {row.hidden} 行 ···
                                </div>
                              ) : (
                                <div className={cn('cc-diff-line', `cc-diff-line-${row.line.type}`)} key={`line-${rowIndex}`}>
                                  <span className="cc-diff-no">{row.line.type === 'add' ? '' : row.line.oldLine ?? ''}</span>
                                  <span className="cc-diff-no">{row.line.type === 'del' ? '' : row.line.newLine ?? ''}</span>
                                  <span className="cc-diff-sign">{row.line.type === 'add' ? '+' : row.line.type === 'del' ? '-' : ' '}</span>
                                  <span className="cc-diff-text">{row.line.text || ' '}</span>
                                </div>
                              ),
                            )
                          )}
                        </div>
                      ) : null}
                    </div>
                  )
                })
              )}
            </div>

            {error ? (
              <div className="cc-inline-error" role="alert">
                <IconAlert size={13} />
                {error}
              </div>
            ) : null}
          </>
        )}
      </div>

      {preview ? (
        <footer className="cc-sheet-foot">
          {pending ? (
            <>
              <span className="cc-sheet-foot-hint">接受后文件才会写入磁盘；拒绝不会产生任何改动。</span>
              <button type="button" className="cc-btn cc-btn-danger-ghost" disabled={busy !== null} onClick={() => askDecide('reject')}>
                {busy === 'reject' ? <Spinner size={13} /> : <IconX size={14} />}
                拒绝
              </button>
              <button type="button" className="cc-btn cc-btn-primary" disabled={busy !== null} onClick={() => askDecide('accept')}>
                {busy === 'accept' ? <Spinner size={13} /> : <IconCheck size={14} />}
                接受并写入
              </button>
            </>
          ) : (
            <>
              <span className="cc-sheet-foot-hint">该预览已处理，仅供查看。</span>
              <button type="button" className="cc-btn" onClick={props.onClose}>
                关闭
              </button>
            </>
          )}
        </footer>
      ) : null}
    </aside>
  )
}
