/**
 * Gate reject modal (Stage 1.1): optional rejection comment, preview of the
 * `loop_back` nodes that will be re-activated and an opt-out switch.
 */
import React, { useEffect, useRef, useState } from 'react'
import type { BoardSnapshot, NodeSummary, PatchResult } from '@dsh-weaveflow/core/protocol'
import { Modal, Spinner } from './ui'
import { IconAlert, IconX } from './icons'
import {
  buildGateRejectOp,
  gateRejectHint,
  gateRejectToast,
  loopBackTargets,
} from './gate-reject'
import type { ToastKind } from './toast'
import { cn, errorMessage, isPrimaryModifier } from './util'

export interface GateRejectModalProps {
  node: Pick<NodeSummary, 'id' | 'title' | 'kind' | 'frozen'>
  snapshot: BoardSnapshot
  /** Applies the reject op (usually `store.patch`) and resolves with the result. */
  onSubmit: (op: ReturnType<typeof buildGateRejectOp>) => Promise<PatchResult>
  onClose: () => void
  onToast?: (text: string, kind?: ToastKind) => void
}

export function GateRejectModal({ node, snapshot, onSubmit, onClose, onToast }: GateRejectModalProps) {
  const targets = loopBackTargets(snapshot, node.id)
  const [comment, setComment] = useState('')
  const [reopen, setReopen] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)

  useEffect(() => {
    textareaRef.current?.focus()
  }, [])

  const hint = targets.length > 0 ? gateRejectHint(targets, { reopen }) : null
  const title = `驳回审批门「${node.title || node.id}」`

  const submit = async () => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      const result = await onSubmit(buildGateRejectOp(node.id, comment, { reopen }))
      if (!result || !result.ok) {
        setError(result?.error?.message ?? '驳回失败，请重试')
        return
      }
      const reopened = result.effects?.reopened_loop_back?.length ?? 0
      onToast?.(gateRejectToast(targets.length, reopened, { reopen }), 'success')
      onClose()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const footer = (
    <div className="cc-modal-actions">
      <button type="button" className="cc-btn cc-btn-ghost" onClick={onClose} disabled={busy}>
        取消
      </button>
      <button type="button" className="cc-btn cc-btn-primary cc-gate-reject-submit" onClick={() => void submit()} disabled={busy}>
        {busy ? <Spinner size={13} /> : <IconX size={13} />}
        驳回
      </button>
    </div>
  )

  return (
    <Modal
      title={title}
      subtitle={`审批门：${node.id}${node.frozen ? '（已冻结）' : ''}`}
      icon={<IconX size={18} />}
      onClose={onClose}
      width={460}
      className="cc-gate-reject-modal"
      footer={footer}
      closable={!busy}
      escape={!busy}
    >
      <div className="cc-gate-reject">
        <label className="cc-field">
          <span className="cc-field-label">驳回原因</span>
          <textarea
            ref={textareaRef}
            className="cc-gate-reject-comment"
            value={comment}
            onChange={(event) => setComment(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && isPrimaryModifier(event)) {
                event.preventDefault()
                void submit()
              }
            }}
            placeholder="简短说明驳回原因（可留空使用默认说明）"
            aria-label="驳回原因"
            maxLength={200}
            rows={3}
          />
          <span className="cc-gate-reject-count">{comment.length}/200</span>
        </label>

        {targets.length > 0 ? (
          <label className="cc-gate-reject-opt">
            <input
              type="checkbox"
              checked={reopen}
              onChange={(event) => setReopen(event.target.checked)}
              aria-label="驳回后重新激活回退节点"
            />
            <span>驳回后重新激活回退节点</span>
          </label>
        ) : null}

        {hint ? (
          <div className={cn('cc-gate-reject-hint', !reopen && 'cc-gate-reject-hint-off')} role="note">
            {hint}
          </div>
        ) : null}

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