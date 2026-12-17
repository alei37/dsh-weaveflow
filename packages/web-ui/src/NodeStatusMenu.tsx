/**
 * Reusable status pill + 7-status popover extracted from the canvas card so the
 * list view rows can offer the exact same quick status switch. Card mode keeps
 * the original `.cc-status-pill cc-status-pill-btn` markup; `compact` renders a
 * smaller trigger used by `CanvasListView` rows (`cc-list-status-pill`).
 */
import React, { useEffect, useRef, useState } from 'react'
import { statusLabel, type NodeKind, type NodeStatus } from '@dsh-weaveflow/core/protocol'
import {
  statusPopoverFrozenNote,
  statusPopoverOptions,
} from './collab'
import { IconCheck, IconLock, IconX } from './icons'
import { isGateQuickActionable } from './status-actions'
import { cn } from './util'

export interface NodeStatusMenuProps {
  nodeId: string
  status: NodeStatus
  frozen?: boolean
  frozenBy?: string | null
  kind?: NodeKind
  onQuickStatus: (nodeId: string, status: NodeStatus) => void
  onGateDecision?: (nodeId: string, decision: 'approve' | 'reject') => void
  /** Compact trigger for list rows instead of the card footer pill. */
  compact?: boolean
  className?: string
}

function stop(event: React.SyntheticEvent): void {
  event.stopPropagation()
}

export function NodeStatusMenu(props: NodeStatusMenuProps) {
  const { nodeId, status, frozen = false, frozenBy = null, kind, onQuickStatus, onGateDecision, compact = false, className } = props
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLSpanElement | null>(null)

  useEffect(() => {
    if (!open) return
    const onDown = (event: MouseEvent) => {
      if (!wrapRef.current?.contains(event.target as Node)) setOpen(false)
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        setOpen(false)
      }
    }
    const onBlur = () => setOpen(false)
    document.addEventListener('mousedown', onDown, true)
    document.addEventListener('keydown', onKey, true)
    window.addEventListener('blur', onBlur)
    return () => {
      document.removeEventListener('mousedown', onDown, true)
      document.removeEventListener('keydown', onKey, true)
      window.removeEventListener('blur', onBlur)
    }
  }, [open])

  useEffect(() => {
    setOpen(false)
  }, [frozen])

  const frozenNode = { status, frozen: Boolean(frozen), frozen_by: frozenBy ?? null }
  const statusOptions = statusPopoverOptions(frozenNode)
  const frozenNote = statusPopoverFrozenNote(frozenNode)
  const gateWaiting = isGateQuickActionable({ kind: kind ?? 'step', status, frozen: Boolean(frozen) })

  return (
    <span
      className={cn('cc-status-wrap nodrag nopan', compact && 'cc-list-status-wrap', className)}
      ref={wrapRef}
      onMouseDown={stop}
      onClick={stop}
      onDoubleClick={stop}
    >
      <button
        type="button"
        className={cn(
          'cc-status-pill',
          'cc-status-pill-btn',
          compact && 'cc-list-status-pill',
          compact && 'cc-list-status-btn',
          open && 'cc-status-pill-open',
        )}
        data-node-id={nodeId}
        data-status={status}
        title={
          frozen
            ? `状态：${statusLabel(status)}（节点已冻结${frozenBy ? ` · ${frozenBy}` : ''}，无法切换）`
            : `状态：${statusLabel(status)}（点击切换）`
        }
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-disabled={frozen || undefined}
        onMouseDown={stop}
        onClick={(event) => {
          event.stopPropagation()
          setOpen((value) => !value)
        }}
      >
        <span className="cc-status-dot" />
        {statusLabel(status)}
      </button>
      {open ? (
        <div
          className={cn('cc-status-pop nodrag nopan', compact && 'cc-list-status-pop')}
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
                setOpen(false)
                onQuickStatus(nodeId, option.status)
              }}
            >
              <span className="cc-status-dot" aria-hidden="true" />
              <span>{option.label}</span>
              {option.active ? <IconCheck size={11} className="cc-status-opt-check" /> : null}
            </button>
          ))}
          {gateWaiting && onGateDecision ? (
            <div className="cc-status-pop-gate">
              <button
                type="button"
                className="cc-gate-quick-btn cc-gate-approve"
                onClick={(event) => {
                  event.stopPropagation()
                  setOpen(false)
                  onGateDecision(nodeId, 'approve')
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
                  setOpen(false)
                  onGateDecision(nodeId, 'reject')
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
  )
}
