/**
 * Proposal reject reason dialog (Stage B2).
 *
 * Reuses the shared `.cc-modal` shell: a modest textarea (≤200 chars, blank is
 * allowed) whose trimmed content travels with the reject decision so the
 * proposing session — and later humans — can recall why. Submission errors are
 * shown inline and keep the dialog open.
 */
import React, { useEffect, useRef, useState } from 'react'
import type { ProposalDecisionResult, ProposalSummary } from '@dsh-weaveflow/core/protocol'
import { Modal, Spinner } from './ui'
import { IconAlert, IconX } from './icons'
import { errorMessage, isPrimaryModifier, truncate } from './util'

export const PROPOSAL_REJECT_REASON_MAX = 200

/** Trimmed reason, or undefined when the human intentionally left it blank. */
export function normalizeRejectReason(value: string | null | undefined): string | undefined {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text) return undefined
  return text.slice(0, PROPOSAL_REJECT_REASON_MAX)
}

export interface ProposalRejectModalProps {
  proposal: Pick<
    ProposalSummary,
    'id' | 'summary' | 'reason' | 'session_title' | 'session_id' | 'requested_scope'
  >
  /** Sends the reject decision; resolves with the store result (ok=false shows an error). */
  onSubmit: (reason: string | undefined) => Promise<ProposalDecisionResult>
  onClose: () => void
}

function proposalSubject(proposal: ProposalRejectModalProps['proposal']): string {
  const text = (proposal.summary || proposal.reason || '').trim()
  return truncate(text || proposal.id, 120)
}

export function ProposalRejectModal({ proposal, onSubmit, onClose }: ProposalRejectModalProps) {
  const [comment, setComment] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)

  useEffect(() => {
    textareaRef.current?.focus()
  }, [])

  const submit = async () => {
    if (submitting) return
    setSubmitting(true)
    setError(null)
    try {
      const result = await onSubmit(normalizeRejectReason(comment))
      if (!result || result.ok === false) {
        setError(result?.error?.message ?? '拒绝失败，请重试')
        return
      }
      onClose()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSubmitting(false)
    }
  }

  const footer = (
    <div className="cc-modal-actions">
      <span className="cc-modal-foot-info">留空表示不带原因</span>
      <button type="button" className="cc-btn cc-btn-ghost" onClick={onClose} disabled={submitting}>
        取消
      </button>
      <button
        type="button"
        className="cc-btn cc-btn-danger cc-proposal-reject-submit"
        onClick={() => void submit()}
        disabled={submitting}
      >
        {submitting ? <Spinner size={13} /> : <IconX size={13} />}
        拒绝
      </button>
    </div>
  )

  return (
    <Modal
      title="拒绝该提议？"
      subtitle={`提议：${proposalSubject(proposal)}`}
      icon={<IconX size={18} />}
      onClose={onClose}
      width={440}
      className="cc-proposal-reject-modal"
      footer={footer}
      closable={!submitting}
      escape={!submitting}
    >
      <div className="cc-proposal-reject">
        <label className="cc-field">
          <span className="cc-field-label">拒绝原因（可选）</span>
          <textarea
            ref={textareaRef}
            className="cc-input cc-textarea cc-proposal-reject-reason"
            value={comment}
            onChange={(event) => setComment(event.target.value.slice(0, PROPOSAL_REJECT_REASON_MAX))}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && isPrimaryModifier(event)) {
                event.preventDefault()
                void submit()
              }
            }}
            placeholder="说明为什么拒绝（可留空），发起会话会收到这条原因"
            aria-label="拒绝原因（可选）"
            maxLength={PROPOSAL_REJECT_REASON_MAX}
            rows={3}
          />
          <span className="cc-proposal-reject-count">
            {comment.length}/{PROPOSAL_REJECT_REASON_MAX}
          </span>
        </label>

        <div className="cc-proposal-reject-hint" role="note">
          拒绝后提议中的修改不会应用，发起会话会收到拒绝结果
          {normalizeRejectReason(comment) ? '以及你填写的原因。' : '。'}
        </div>

        {error ? (
          <div className="cc-inline-error" role="alert">
            <IconAlert size={13} />
            <span>{error}</span>
          </div>
        ) : null}
      </div>
    </Modal>
  )
}