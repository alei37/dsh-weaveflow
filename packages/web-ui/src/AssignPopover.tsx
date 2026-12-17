/**
 * "让 AI 改" dialog: reference chips + instruction + target session + review
 * mode + deliver mode + capability scope. Calls POST /assign through the store.
 */
import React, { useMemo, useState } from 'react'
import {
  CAPABILITIES,
  type AssignResult,
  type BoardSnapshot,
  type Capability,
  type ReferenceSpec,
  type SessionInfo,
} from '@dsh-weaveflow/core/protocol'
import {
  CAPABILITY_LABELS,
  expectedCapabilities,
  referenceLabel,
  referenceToken,
  REVIEW_MODE_HINTS,
  REVIEW_MODE_LABELS,
} from './refs'
import { insertIntoComposer } from './dsh'
import { Modal, Spinner } from './ui'
import { IconAlert, IconAt, IconJump, IconSend, IconX } from './icons'
import { shortId } from './ids'
import { cn, copyText } from './util'
import type { CanvasStore } from './store'
import { ASSIGN_PRESETS, DEFAULT_ASSIGN_INSTRUCTION, applyInstructionPreset } from './collab'
import type { ToastKind } from './toast'

export interface AssignPopoverProps {
  store: CanvasStore
  snapshot: BoardSnapshot
  sessions: SessionInfo[]
  sessionId: string
  refs: ReferenceSpec[]
  title?: string
  initialInstruction?: string
  targetNodeId?: string
  onClose: () => void
  onToast: (text: string, kind?: ToastKind) => void
  onAssigned?: (result: AssignResult) => void
}

const DEFAULT_INSTRUCTION = DEFAULT_ASSIGN_INSTRUCTION

function sessionName(session: SessionInfo): string {
  return session.displayTitle || session.title || `会话 ${shortId(session.sessionId)}`
}

export function AssignPopover(props: AssignPopoverProps) {
  const { store, snapshot, sessionId, title, onClose, onToast } = props
  const [items, setItems] = useState<ReferenceSpec[]>(() => [...props.refs])
  const [instruction, setInstruction] = useState(props.initialInstruction ?? DEFAULT_INSTRUCTION)

  const sessions = useMemo<SessionInfo[]>(() => {
    const list = Array.isArray(props.sessions) ? [...props.sessions] : []
    return list.sort(
      (a, b) =>
        Number(Boolean(b.in_workspace)) * 2 + Number(Boolean(b.running)) - (Number(Boolean(a.in_workspace)) * 2 + Number(Boolean(a.running))) ||
        (a.displayTitle || a.title || '').localeCompare(b.displayTitle || b.title || ''),
    )
  }, [props.sessions])

  const ownerSession = useMemo(() => {
    if (!props.targetNodeId) return null
    return snapshot.nodes.find((n) => n.id === props.targetNodeId)?.owner_session ?? null
  }, [snapshot.nodes, props.targetNodeId])

  const [targetSession, setTargetSession] = useState<string>(() => {
    if (ownerSession) return ownerSession
    return sessionId || sessions[0]?.sessionId || ''
  })
  const [reviewMode, setReviewMode] = useState<'direct' | 'preview_then_accept'>('preview_then_accept')
  const [deliver, setDeliver] = useState<'send' | 'draft'>('send')
  const [caps, setCaps] = useState<Capability[]>(() => expectedCapabilities(props.refs))
  const [includeImage, setIncludeImage] = useState<boolean>(() => props.refs.some((ref) => ref.kind === 'node_image'))
  const [ttlMinutes, setTtlMinutes] = useState(30)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const toggleCap = (cap: Capability) => {
    setCaps((prev) => (prev.includes(cap) ? prev.filter((c) => c !== cap) : [...prev, cap]))
  }
  const removeRef = (index: number) => {
    setItems((prev) => (prev.length <= 1 ? prev : prev.filter((_, i) => i !== index)))
  }

  const submit = async () => {
    const text = instruction.trim()
    if (!text) {
      setError('请填写要交给 AI 的指令')
      return
    }
    if (items.length === 0) {
      setError('至少保留一个引用')
      return
    }
    setSubmitting(true)
    setError(null)
    try {
      const references: ReferenceSpec[] = items.map((ref) => ({ ...ref, board_id: snapshot.board.id }))
      const result = await store.assign({
        board_id: snapshot.board.id,
        session_id: sessionId || undefined,
        // A draft is inserted into the CURRENT session's composer, so its ticket
        // must be bound to the current session or sending it would fail TICKET_SCOPE.
        target_session: deliver === 'draft' ? sessionId || undefined : targetSession || undefined,
        references,
        instruction: text,
        allowed_capabilities: caps.length > 0 ? caps : undefined,
        review_mode: reviewMode,
        deliver,
        include_image: includeImage || undefined,
        ttl_seconds: Math.max(60, Math.round(ttlMinutes * 60)),
      })
      if (!result.ok) {
        setError(result.error?.message ?? '指派失败，请稍后重试')
        props.onAssigned?.(result)
        return
      }
      if (deliver === 'draft') {
        // The draft carries the full task text (ticket id, references, instruction)
        // so the human can review and send it from the composer.
        const draftText = result.message || result.token_text || ''
        const inserted = draftText ? insertIntoComposer(sessionId, draftText) : false
        if (inserted) {
          onToast('指令草稿已填入当前对话输入框', 'success')
        } else {
          const copied = draftText ? await copyText(draftText) : false
          onToast(copied ? '已复制指令草稿，请粘贴到对话输入框' : '指令草稿已生成，但无法自动填入输入框', 'warning')
        }
      } else if (deliver === 'send') {
        onToast(result.delivered ? '已发送给目标会话' : '工单已创建，但目标会话不可用，消息未发送', result.delivered ? 'success' : 'warning')
      } else {
        onToast('指派完成', 'success')
      }
      props.onAssigned?.(result)
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : '指派失败')
    } finally {
      setSubmitting(false)
    }
  }

  const targetMissing =
    targetSession &&
    targetSession !== sessionId &&
    targetSession !== ownerSession &&
    !sessions.some((session) => session.sessionId === targetSession)

  const footer = (
    <div className="cc-assign-foot">
      <button type="button" className="cc-btn cc-btn-ghost" onClick={onClose} disabled={submitting}>
        取消
      </button>
      <button type="button" className="cc-btn cc-btn-primary" onClick={() => void submit()} disabled={submitting || items.length === 0}>
        {submitting ? <Spinner size={13} /> : deliver === 'send' ? <IconSend size={14} /> : <IconAt size={14} />}
        {deliver === 'send' ? '发送给 AI 会话' : '生成指令草稿'}
      </button>
    </div>
  )

  return (
    <Modal
      title="让 AI 改"
      subtitle={title ? `引用：${title}` : '把引用内容与指令交给 AI 会话'}
      icon={<IconAt size={18} />}
      onClose={onClose}
      width={540}
      className="cc-assign-modal"
      closable={!submitting}
      footer={footer}
    >
      <div className="cc-assign">
        <div className="cc-assign-section">
          <div className="cc-field-label">引用（{items.length}）</div>
          <div className="cc-ref-chips">
            {items.map((ref, index) => (
              <span className="cc-ref-chip" key={`${referenceToken(ref, snapshot.board.id)}-${index}`} title={referenceLabel(ref, snapshot)}>
                <span className="cc-ref-chip-token">{referenceToken(ref, snapshot.board.id)}</span>
                <span className="cc-ref-chip-label">{referenceLabel(ref, snapshot)}</span>
                {items.length > 1 ? (
                  <button type="button" className="cc-ref-chip-remove" onClick={() => removeRef(index)} aria-label="移除该引用">
                    <IconX size={11} />
                  </button>
                ) : null}
              </span>
            ))}
          </div>
          <div className="cc-field-hint">引用会作为 @ 令牌写进消息；服务端会按引用校验权限与内容哈希。</div>
        </div>

        <div className="cc-assign-section">
          <label className="cc-field-label" htmlFor="cc-assign-instruction">
            指令
          </label>
          <div className="cc-preset-row" role="group" aria-label="快捷指令预设">
            <span className="cc-preset-label">快捷</span>
            {ASSIGN_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                className="cc-preset-chip"
                title={preset.text}
                onClick={() => setInstruction((current) => applyInstructionPreset(current, preset.text))}
              >
                {preset.label}
              </button>
            ))}
          </div>
          <textarea
            id="cc-assign-instruction"
            className="cc-input cc-textarea cc-assign-textarea"
            rows={4}
            autoFocus
            value={instruction}
            onChange={(event) => setInstruction(event.target.value)}
            placeholder="告诉 AI 需要改什么、改成什么样…"
          />
        </div>

        <div className="cc-assign-section cc-assign-grid">
          <label className="cc-field">
            <span className="cc-field-label">目标会话</span>
            <select
              className="cc-input cc-select"
              value={targetSession}
              disabled={deliver === 'draft'}
              onChange={(event) => setTargetSession(event.target.value)}
            >
              {!targetSession ? <option value="">自动选择（由服务端决定）</option> : null}
              {sessionId && !sessions.some((s) => s.sessionId === sessionId) ? (
                <option value={sessionId}>当前会话（{shortId(sessionId)}）</option>
              ) : null}
              {ownerSession && !sessions.some((s) => s.sessionId === ownerSession) && ownerSession !== sessionId ? (
                <option value={ownerSession}>节点负责会话（{shortId(ownerSession)}）</option>
              ) : null}
              {sessions.map((session) => (
                <option key={session.sessionId} value={session.sessionId}>
                  {sessionName(session)}
                  {session.sessionId === sessionId ? '（当前会话）' : ''}
                  {session.sessionId === ownerSession ? '（节点负责人）' : ''}
                  {session.running ? ' · 运行中' : ''}
                </option>
              ))}
            </select>
            {targetMissing ? (
              <span className="cc-field-hint cc-field-hint-warn">
                <IconAlert size={11} /> 该会话不在当前工作区列表中，消息可能无法送达。
              </span>
            ) : null}
          </label>
          <label className="cc-field">
            <span className="cc-field-label">工单有效期（分钟）</span>
            <input
              className="cc-input"
              type="number"
              min={1}
              max={480}
              step={1}
              value={ttlMinutes}
              onChange={(event) => setTtlMinutes(Number.isFinite(event.target.valueAsNumber) ? event.target.valueAsNumber : 30)}
            />
          </label>
        </div>

        <div className="cc-assign-section">
          <div className="cc-field-label">写入方式</div>
          <div className="cc-choice-row">
            {(['preview_then_accept', 'direct'] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                className={cn('cc-choice', reviewMode === mode && 'cc-choice-active')}
                onClick={() => setReviewMode(mode)}
                aria-pressed={reviewMode === mode}
              >
                <span className="cc-choice-title">{REVIEW_MODE_LABELS[mode]}</span>
                <span className="cc-choice-hint">{REVIEW_MODE_HINTS[mode]}</span>
              </button>
            ))}
          </div>
        </div>

        <div className="cc-assign-section">
          <div className="cc-field-label">发送方式</div>
          <div className="cc-choice-row cc-choice-row-compact">
            <button
              type="button"
              className={cn('cc-choice', deliver === 'send' && 'cc-choice-active')}
              onClick={() => setDeliver('send')}
              aria-pressed={deliver === 'send'}
            >
              <span className="cc-choice-title">
                <IconSend size={12} /> 发送到目标会话
              </span>
              <span className="cc-choice-hint">直接投递给目标会话的 AI。</span>
            </button>
            <button
              type="button"
              className={cn('cc-choice', deliver === 'draft' && 'cc-choice-active')}
              onClick={() => {
                setDeliver('draft')
                if (sessionId) setTargetSession(sessionId)
              }}
              aria-pressed={deliver === 'draft'}
            >
              <span className="cc-choice-title">
                <IconJump size={12} /> 回填到当前输入框
              </span>
              <span className="cc-choice-hint">生成带令牌的指令草稿到当前会话输入框，由你确认后再发送。</span>
            </button>
          </div>
        </div>

        <div className="cc-assign-section">
          <div className="cc-field-label">授权能力范围</div>
          <div className="cc-cap-chips">
            {CAPABILITIES.map((cap) => (
              <button
                key={cap}
                type="button"
                className={cn('cc-chip-btn', caps.includes(cap) && 'cc-chip-btn-active')}
                onClick={() => toggleCap(cap)}
                aria-pressed={caps.includes(cap)}
                title={cap}
              >
                {CAPABILITY_LABELS[cap]}
              </button>
            ))}
          </div>
          <div className="cc-field-hint">默认按引用类型给出最小能力；可按需增减，未勾选时由服务端按引用推导。</div>
          <label className="cc-checkbox-row">
            <input type="checkbox" checked={includeImage} onChange={(event) => setIncludeImage(event.target.checked)} />
            <span>把引用节点的产出图原图一并交给 AI（include_image）</span>
          </label>
        </div>

        {error ? (
          <div className="cc-inline-error cc-assign-error" role="alert">
            <IconAlert size={13} />
            <span>{error}</span>
          </div>
        ) : null}
      </div>
    </Modal>
  )
}
