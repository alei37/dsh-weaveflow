/**
 * 「需我处理」 popover body (Stage 3.1).
 *
 * Extracted from CanvasTopbar so the popover can be rendered and asserted in
 * server-render tests without opening topbar-local menu state. The parent keeps
 * open/close state and supplies the callbacks.
 */
import React from 'react'
import type { SessionInfo } from '@dsh-weaveflow/core/protocol'
import {
  ATTENTION_BUTTON_LABEL,
  ATTENTION_EMPTY_TEXT,
  attentionIssueReason,
  attentionIssueStatusLabel,
  attentionReviewLabel,
  type AttentionSummary,
} from './attention'
import { shortId } from './ids'
import { attentionActions, type AttentionActionId } from './topbar-model'
import type { ProposalsTab } from './types'
import { IconCrosshair, IconFilter, IconProposals, IconX } from './icons'
import { cn } from './util'

export interface AttentionPopoverProps {
  attention: AttentionSummary
  sessions: SessionInfo[]
  /** False when no board snapshot is loaded (footer actions disable). */
  hasSnapshot: boolean
  defaultProposalsTab: ProposalsTab
  /** First blocked/failed or waiting_review node, for 「定位问题节点」. */
  primaryNodeId: string | null
  onClose: () => void
  onOpenProposals: (tab?: ProposalsTab) => void
  onLocateNode: (nodeId: string) => void
  onOpenPreview: (previewId: string) => void
  /** Apply the `frontier` status filter and locate the first frontier node. */
  onFocusFrontier: () => void
}

const ACTION_ICONS: Record<AttentionActionId, React.ReactNode> = {
  all: <IconProposals size={13} />,
  'locate-issue': <IconCrosshair size={13} />,
  frontier: <IconFilter size={13} />,
}

function sessionLabel(sessions: SessionInfo[], sessionId: string): string {
  const found = (sessions ?? []).find((session) => session.sessionId === sessionId)
  return found?.displayTitle || found?.title || `会话 ${shortId(sessionId)}`
}

export function AttentionPopover({
  attention,
  sessions,
  hasSnapshot,
  defaultProposalsTab,
  primaryNodeId,
  onClose,
  onOpenProposals,
  onLocateNode,
  onOpenPreview,
  onFocusFrontier,
}: AttentionPopoverProps) {
  const actions = attentionActions({ hasSnapshot, hasPrimaryNode: Boolean(primaryNodeId) })
  const runAction = (id: AttentionActionId) => {
    switch (id) {
      case 'all':
        onOpenProposals(defaultProposalsTab)
        return
      case 'locate-issue':
        if (primaryNodeId) onLocateNode(primaryNodeId)
        return
      case 'frontier':
        onFocusFrontier()
        return
    }
  }

  return (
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
          onClick={onClose}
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
                  className={cn('cc-attention-item', 'cc-attention-gate', node.kind !== 'gate' && 'cc-attention-review')}
                  data-node-id={node.id}
                  data-kind={node.kind}
                  title={`定位节点：${node.title || node.id}`}
                  onClick={() => onLocateNode(node.id)}
                >
                  <span className="cc-attention-item-row">
                    <span className="cc-attention-item-kind">{node.kind === 'gate' ? '审批门' : '待评审'}</span>
                    <span className="cc-attention-item-title">{node.title || node.id}</span>
                    <span className="cc-attention-item-meta">{attentionReviewLabel(node)}</span>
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
                    onClick={() => onLocateNode(node.id)}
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
                  onClick={() => onOpenProposals('proposals')}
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
                    onClick={() => onOpenPreview(preview.id)}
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
        {actions.map((action) => (
          <button
            key={action.id}
            type="button"
            className={cn(
              'cc-attention-action',
              action.primary && 'cc-attention-action-primary',
              action.id === 'frontier' && 'cc-attention-action-frontier',
            )}
            data-action={action.id}
            title={action.title}
            disabled={action.disabled}
            onClick={() => runAction(action.id)}
          >
            {ACTION_ICONS[action.id]}
            {action.label}
          </button>
        ))}
      </div>
    </div>
  )
}