/**
 * Editable "协作交接" card at the top of the node drawer: status, owner and the
 * blocking/next-action handoff fields. Pure diff logic lives in handoff-edit.ts.
 */
import React, { useEffect, useId, useMemo, useState } from 'react'
import {
  NODE_STATUSES,
  statusLabel,
  type NodeStatus,
  type NodeSummary,
  type SessionInfo,
} from '@dsh-weaveflow/core/protocol'
import {
  buildHandoffPatch,
  handoffDraftFromCurrent,
  hasHandoffChanges,
  normalizeHandoffText,
  type HandoffCurrent,
  type HandoffDraft,
} from './handoff-edit'
import { IconAlert, IconCheck, IconInfo, IconLock, IconRefresh } from './icons'
import { shortId } from './ids'
import { Spinner } from './ui'
import type { CanvasStore } from './store'
import { cn } from './util'

export interface HandoffEditorProps {
  summary: NodeSummary
  sessions: SessionInfo[]
  store: CanvasStore
  /** Called after a successful save so the drawer can refresh node detail. */
  onSaved: () => void
}

function sessionOptionLabel(session: SessionInfo): string {
  return session.displayTitle || session.title || `会话 ${shortId(session.sessionId)}`
}

function currentOf(summary: NodeSummary): HandoffCurrent {
  return {
    status: summary.status,
    owner_session: summary.owner_session ?? null,
    blocker_reason: summary.blocker_reason ?? null,
    next_action: summary.next_action ?? null,
  }
}

export function HandoffEditor({ summary, sessions, store, onSaved }: HandoffEditorProps) {
  const baseId = useId()
  const blockerId = `${baseId}-blocker`
  const nextId = `${baseId}-next`
  const [baseline, setBaseline] = useState<HandoffCurrent>(() => currentOf(summary))
  const [draft, setDraft] = useState<HandoffDraft>(() => handoffDraftFromCurrent(currentOf(summary)))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Reset the drafts whenever the server-side handoff fields change (save,
  // snapshot refresh, node switch). Unrelated snapshot updates do not touch it,
  // and a failed save leaves the summary untouched so drafts are preserved.
  useEffect(() => {
    const next = currentOf(summary)
    setBaseline(next)
    setDraft(handoffDraftFromCurrent(next))
  }, [summary.id, summary.status, summary.owner_session, summary.blocker_reason, summary.next_action])

  const patch = useMemo(() => buildHandoffPatch(baseline, draft), [baseline, draft])
  const dirty = hasHandoffChanges(baseline, draft)
  const frozen = Boolean(summary.frozen)

  const sessionList = Array.isArray(sessions) ? sessions : []
  const knownOwner = new Set(sessionList.map((session) => session.sessionId))
  const currentOwner = draft.owner_session ?? ''

  const updateDraft = (partial: Partial<HandoffDraft>) => {
    setDraft((prev) => ({ ...prev, ...partial }))
    if (error) setError(null)
  }

  const reset = () => {
    setDraft(handoffDraftFromCurrent(baseline))
    setError(null)
  }

  const save = async () => {
    if (busy || !patch) return
    setBusy(true)
    setError(null)
    try {
      const result = await store.patch([{ op: 'update_node', node_id: summary.id, patch }], {
        successToast: '协作交接已更新',
      })
      if (result && (result.ok || result.applied)) {
        // Normalize the drafts/baseline immediately so the save button disables
        // right away; the drawer reload + snapshot refresh confirms server state.
        const savedDraft: HandoffDraft = {
          status: draft.status,
          owner_session: (draft.owner_session ?? '').trim() || null,
          blocker_reason: normalizeHandoffText(draft.blocker_reason) ?? '',
          next_action: normalizeHandoffText(draft.next_action) ?? '',
        }
        setBaseline({
          status: savedDraft.status,
          owner_session: savedDraft.owner_session,
          blocker_reason: normalizeHandoffText(savedDraft.blocker_reason),
          next_action: normalizeHandoffText(savedDraft.next_action),
        })
        setDraft(savedDraft)
        onSaved()
      } else {
        setError(result?.error?.message ?? '保存失败，请重试')
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '保存失败，请重试')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="cc-drawer-handoff cc-handoff-editor" aria-label="协作交接" data-frozen={frozen ? 'true' : undefined}>
      <div className="cc-drawer-handoff-title">
        <IconInfo size={12} />
        <span>协作交接</span>
        {frozen ? (
          <span
            className="cc-handoff-frozen"
            role="note"
            title="节点已冻结：会话侧不可修改，人类仍可通过画布或此面板编辑，解锁请使用画布冻结按钮"
          >
            <IconLock size={10} />
            已冻结 · 仅人类可改
          </span>
        ) : null}
        {dirty ? <span className="cc-handoff-dirty">未保存</span> : null}
        <span className="cc-drawer-spacer" />
        <span className="cc-handoff-hint">
          {frozen ? '冻结约束会话，人类仍可编辑' : '状态、负责人与卡点对协作会话可见'}
        </span>
      </div>

      <div className="cc-handoff-grid">
        <label className="cc-handoff-field">
          <span className="cc-handoff-label">状态</span>
          <select
            className="cc-input cc-select cc-handoff-input"
            name="status"
            aria-label="状态"
            value={draft.status}
            disabled={busy}
            onChange={(event) => updateDraft({ status: event.target.value as HandoffDraft['status'] })}
          >
            {NODE_STATUSES.map((status: NodeStatus) => (
              <option key={status} value={status}>
                {statusLabel(status)}
              </option>
            ))}
          </select>
        </label>

        <label className="cc-handoff-field">
          <span className="cc-handoff-label">负责人</span>
          <select
            className="cc-input cc-select cc-handoff-input"
            name="owner_session"
            aria-label="负责人"
            value={currentOwner}
            disabled={busy}
            onChange={(event) => updateDraft({ owner_session: event.target.value })}
          >
            <option value="">未分配</option>
            {sessionList.map((session) => (
              <option key={session.sessionId} value={session.sessionId}>
                {sessionOptionLabel(session)}
              </option>
            ))}
            {currentOwner && !knownOwner.has(currentOwner) ? (
              <option value={currentOwner}>会话 {shortId(currentOwner)}</option>
            ) : null}
          </select>
        </label>
      </div>

      <div className={cn('cc-drawer-handoff-row', 'cc-drawer-handoff-blocker', 'cc-handoff-field')}>
        <label className="cc-drawer-handoff-label" htmlFor={blockerId}>
          卡点原因
        </label>
        <textarea
          id={blockerId}
          className="cc-handoff-textarea"
          name="blocker_reason"
          aria-label="卡点原因"
          rows={2}
          value={draft.blocker_reason}
          disabled={busy}
          placeholder="阻塞原因（留空表示无卡点）"
          onChange={(event) => updateDraft({ blocker_reason: event.target.value })}
        />
      </div>

      <div className={cn('cc-drawer-handoff-row', 'cc-drawer-handoff-next', 'cc-handoff-field')}>
        <label className="cc-drawer-handoff-label" htmlFor={nextId}>
          下一步 / 期望动作
        </label>
        <textarea
          id={nextId}
          className="cc-handoff-textarea"
          name="next_action"
          aria-label="下一步 / 期望动作"
          rows={2}
          value={draft.next_action}
          disabled={busy}
          placeholder="下一步要做什么（留空表示未填写）"
          onChange={(event) => updateDraft({ next_action: event.target.value })}
        />
      </div>

      {error ? (
        <div className="cc-handoff-error" role="alert">
          <IconAlert size={12} />
          <span>{error}</span>
        </div>
      ) : null}

      <div className="cc-handoff-actions">
        <button
          type="button"
          className="cc-btn cc-btn-primary cc-btn-sm cc-handoff-save"
          disabled={!dirty || busy}
          onClick={() => void save()}
          title="保存状态、负责人与交接说明"
        >
          {busy ? <Spinner size={12} /> : <IconCheck size={13} />}
          保存交接
        </button>
        <button
          type="button"
          className="cc-btn cc-btn-sm cc-handoff-reset"
          disabled={!dirty || busy}
          onClick={reset}
          title="还原为当前已保存的交接内容"
        >
          <IconRefresh size={12} />
          还原
        </button>
        {dirty ? <span className="cc-handoff-dirty-hint">有未保存的修改</span> : null}
      </div>
    </div>
  )
}
