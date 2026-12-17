/**
 * Structured change list for a proposal card: expandable list of human-readable
 * ops, count summary and a subtle "在画布中预览" action. Pure description lives
 * in proposal-changes.ts.
 */
import React, { useId, useMemo, useState } from 'react'
import type { BoardSnapshot, ProposalSummary } from '@dsh-weaveflow/core/protocol'
import {
  PROPOSAL_ACTION_LABELS,
  PROPOSAL_TARGET_LABELS,
  proposalChangeSummaryText,
  summarizeProposalChanges,
} from './proposal-changes'
import { IconChevronDown, IconChevronRight, IconEye } from './icons'
import { cn } from './util'

export interface ProposalDiffViewProps {
  proposal: ProposalSummary
  snapshot: BoardSnapshot
  /** Activate the canvas preview for a pending proposal. */
  onPreviewProposal?: (proposal: ProposalSummary) => void
  /** True while this proposal is the active canvas preview. */
  previewing?: boolean
}

export function ProposalDiffView({ proposal, snapshot, onPreviewProposal, previewing }: ProposalDiffViewProps) {
  const [open, setOpen] = useState(false)
  const listId = useId()
  const summary = useMemo(() => summarizeProposalChanges(proposal, snapshot), [proposal, snapshot])

  if (!summary.hasOps) {
    return (
      <div className="cc-proposal-diff cc-proposal-diff-empty">
        <span className="cc-proposal-diff-hint">旧提议未记录操作详情，仅显示摘要</span>
      </div>
    )
  }

  const pending = proposal.status === 'pending'
  const canPreview = pending && Boolean(onPreviewProposal)
  return (
    <div className="cc-proposal-diff" data-proposal-id={proposal.id} data-op-count={summary.items.length}>
      <div className="cc-proposal-diff-head">
        <button
          type="button"
          className="cc-proposal-diff-toggle"
          aria-expanded={open}
          aria-controls={listId}
          onClick={() => setOpen((value) => !value)}
        >
          {open ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
          {open ? '收起变更' : `展开变更 (${summary.items.length})`}
        </button>
        {onPreviewProposal ? (
          <button
            type="button"
            className={cn('cc-btn cc-btn-sm cc-proposal-preview-btn', previewing && 'cc-proposal-preview-btn-active')}
            disabled={!pending}
            title={pending ? '在画布上预览应用后的效果' : '仅待审提议可在画布中预览'}
            aria-pressed={previewing ?? false}
            onClick={() => {
              if (!canPreview) return
              onPreviewProposal?.(proposal)
            }}
          >
            <IconEye size={12} />
            {previewing ? '正在预览' : '在画布中预览'}
          </button>
        ) : null}
      </div>
      <div className="cc-proposal-diff-count">{proposalChangeSummaryText(summary.counts)}</div>
      {open ? (
        <div className="cc-proposal-diff-body" id={listId}>
          <ul className="cc-proposal-change-list" aria-label="提议变更列表">
            {summary.items.map((item) => (
              <li
                key={`${item.index}-${item.op}`}
                className={cn('cc-proposal-change', `cc-proposal-change-action-${item.action}`)}
                data-op={item.op}
                data-target={item.target}
                data-action={item.action}
              >
                <div className="cc-proposal-change-head">
                  <span className={cn('cc-proposal-change-badge', `cc-proposal-change-${item.action}`)}>
                    {PROPOSAL_ACTION_LABELS[item.action]}
                  </span>
                  <span className="cc-proposal-change-target">{PROPOSAL_TARGET_LABELS[item.target]}</span>
                  <span className="cc-proposal-change-label" title={item.label}>
                    {item.label}
                  </span>
                </div>
                {item.detail ? (
                  <div className="cc-proposal-change-detail" title={item.detail}>
                    {item.detail}
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  )
}
