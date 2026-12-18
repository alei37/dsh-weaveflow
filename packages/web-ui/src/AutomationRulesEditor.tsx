/**
 * Visual editor for `automation.rules` inside the collaboration settings
 * modal: one-click preset templates, a lightweight add form (expression +
 * target sessions + enabled), per-rule enable/disable and two-step delete.
 *
 * Persistence stays in `CollabSettingsModal` (single `set_automation` patch
 * path), so this component only validates drafts and renders the rule list.
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { ruleEnabled, type AutomationRuleWithEnabled } from './collab-settings'
import {
  AUTOMATION_PRESETS,
  AUTOMATION_RULES_MAX,
  AUTOMATION_RULE_SYNTAX_HINT,
  isContradictoryExpression,
  isSupportedRuleExpression,
  presetById,
  ruleCountLabel,
  ruleExpressionHint,
  validatePresetDraft,
  validateRuleDraft,
} from './automation-presets'
import { IconAlert, IconCheck, IconPlus, IconTrash, IconX } from './icons'
import { Spinner } from './ui'
import { cn, errorMessage } from './util'
import { shortId } from './ids'

export interface AutomationRuleSession {
  id: string
  title: string
  isCurrent?: boolean
}

export interface AutomationRulesEditorProps {
  rules: AutomationRuleWithEnabled[]
  /** Workspace sessions from the modal's ACL/session list, current first. */
  sessions: AutomationRuleSession[]
  /** Modal-wide busy key (`rule:0`, `automation:add`, `delete:1`); null = idle. */
  busy: string | null
  /** Append rules through `set_automation`; resolve true when persisted. */
  onAddRules: (rules: AutomationRuleWithEnabled[]) => Promise<boolean>
  /** Delete one rule through `set_automation`; resolve true when persisted. */
  onRemoveRule: (index: number) => Promise<boolean>
  /** Toggle one rule's enabled flag (existing modal behavior). */
  onToggleRule: (index: number) => void
  disabled?: boolean
  maxRules?: number
}

type DraftPresetId = string

function defaultNotifyFor(sessions: AutomationRuleSession[]): string[] {
  const current = sessions.find((session) => session.isCurrent)
  const id = current?.id ?? sessions[0]?.id
  return id ? [id] : []
}

function notifyLabel(sessionId: string, sessions: AutomationRuleSession[]): string {
  const found = sessions.find((session) => session.id === sessionId)
  return found ? found.title : shortId(sessionId, 14)
}

export function AutomationRulesEditor({
  rules,
  sessions,
  busy,
  onAddRules,
  onRemoveRule,
  onToggleRule,
  disabled = false,
  maxRules = AUTOMATION_RULES_MAX,
}: AutomationRulesEditorProps) {
  const [formOpen, setFormOpen] = useState(false)
  const [presetId, setPresetId] = useState<DraftPresetId>(AUTOMATION_PRESETS[0]?.id ?? 'custom')
  const [expression, setExpression] = useState('')
  const [notify, setNotify] = useState<string[]>([])
  const [enabled, setEnabled] = useState(true)
  const [formError, setFormError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [confirmIndex, setConfirmIndex] = useState<number | null>(null)
  const [deleting, setDeleting] = useState(false)

  const locked = disabled || busy !== null
  const atCap = rules.length >= maxRules
  const preset = presetId === 'custom' ? undefined : presetById(presetId)
  const customExpression = presetId === 'custom'
  const expressionUnsupported =
    customExpression &&
    expression.trim() !== '' &&
    (!isSupportedRuleExpression(expression) || isContradictoryExpression(expression))

  const defaultNotify = useMemo(() => defaultNotifyFor(sessions), [sessions])

  // The ACL/session list may arrive after the form is opened; keep the
  // selection valid and drop sessions that no longer exist.
  useEffect(() => {
    if (!formOpen) return
    const available = new Set(sessions.map((session) => session.id))
    setNotify((previous) => {
      const next = previous.filter((id) => available.has(id))
      if (next.length > 0) return next.length === previous.length ? previous : next
      if (sessions.length === 0) return next.length === previous.length ? previous : next
      return defaultNotify
    })
  }, [sessions, formOpen, defaultNotify])

  useEffect(() => {
    if (confirmIndex !== null && confirmIndex >= rules.length) setConfirmIndex(null)
  }, [rules.length, confirmIndex])

  const resetForm = useCallback(() => {
    setFormOpen(false)
    setExpression('')
    setFormError(null)
    setConfirmIndex(null)
  }, [])

  const openForm = useCallback(
    (id?: string) => {
      if (locked) return
      setPresetId(id ?? AUTOMATION_PRESETS[0]?.id ?? 'custom')
      setExpression('')
      setNotify((previous) => (previous.length > 0 ? previous : defaultNotify))
      setEnabled(true)
      setFormError(null)
      setConfirmIndex(null)
      setFormOpen(true)
    },
    [locked, defaultNotify],
  )

  const toggleNotify = (sessionId: string) => {
    setNotify((previous) =>
      previous.includes(sessionId)
        ? previous.filter((id) => id !== sessionId)
        : [...previous, sessionId],
    )
  }

  const handleSave = async () => {
    if (saving || locked) return
    setFormError(null)
    let incoming: AutomationRuleWithEnabled[]
    if (presetId === 'custom') {
      const result = validateRuleDraft(
        { expression, notify, enabled },
        { existing: rules, maxRules },
      )
      if (!result.ok || !result.rule) {
        setFormError(result.errors[0]?.message ?? '规则校验失败。')
        return
      }
      incoming = [result.rule]
    } else {
      const chosen = presetById(presetId)
      if (!chosen) {
        setFormError('未知的预设模板，请重新选择。')
        return
      }
      const result = validatePresetDraft(chosen, notify, { existing: rules, maxRules, enabled })
      if (!result.ok) {
        setFormError(result.errors[0]?.message ?? '规则校验失败。')
        return
      }
      incoming = result.rules
    }
    setSaving(true)
    try {
      const ok = await onAddRules(incoming)
      if (ok) resetForm()
    } catch (error) {
      setFormError(errorMessage(error))
    } finally {
      setSaving(false)
    }
  }

  const handleDelete = async (index: number) => {
    if (deleting || locked) return
    setDeleting(true)
    setFormError(null)
    try {
      const ok = await onRemoveRule(index)
      if (ok) setConfirmIndex(null)
    } catch (error) {
      setFormError(errorMessage(error))
    } finally {
      setDeleting(false)
    }
  }

  return (
    <div className="cc-automation-editor">
      <div className="cc-automation-toolbar">
        <button
          type="button"
          className="cc-btn cc-btn-sm cc-btn-primary"
          onClick={() => openForm()}
          disabled={locked || atCap || formOpen}
          title={atCap ? `已达 ${maxRules} 条规则上限，请先删除不需要的规则` : '添加一条自动化规则'}
        >
          <IconPlus size={12} />
          添加规则
        </button>
        <span className="cc-automation-count" aria-live="polite">
          {ruleCountLabel(rules.length, maxRules)}
        </span>
      </div>

      <div className="cc-automation-presets" role="group" aria-label="快捷添加自动化规则">
        <span className="cc-automation-presets-label">快捷添加</span>
        {AUTOMATION_PRESETS.map((item) => (
          <button
            key={item.id}
            type="button"
            className={cn('cc-automation-preset', formOpen && presetId === item.id && 'cc-automation-preset-active')}
            onClick={() => openForm(item.id)}
            disabled={locked || atCap}
            title={item.description}
          >
            {item.label}
          </button>
        ))}
      </div>

      {formError ? (
        <div className="cc-automation-error" role="alert">
          <IconAlert size={13} />
          <span>{formError}</span>
        </div>
      ) : null}

      {formOpen ? (
        <div className="cc-automation-form" role="group" aria-label="添加自动化规则">
          <div className="cc-automation-form-head">
            <span className="cc-automation-form-title">添加自动化规则</span>
            <button
              type="button"
              className="cc-icon-btn"
              aria-label="收起添加规则表单"
              title="收起"
              onClick={resetForm}
              disabled={saving}
            >
              <IconX size={14} />
            </button>
          </div>

          <div className="cc-field">
            <label className="cc-field-label" htmlFor="cc-automation-preset-select">
              模板
            </label>
            <select
              id="cc-automation-preset-select"
              className="cc-input cc-select"
              value={presetId}
              disabled={saving || locked}
              onChange={(event) => {
                setPresetId(event.target.value)
                setFormError(null)
              }}
            >
              {AUTOMATION_PRESETS.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.label}
                </option>
              ))}
              <option value="custom">自定义表达式</option>
            </select>
          </div>

          {preset ? (
            <div className="cc-automation-preset-detail">
              <div className="cc-automation-exprs">
                {preset.exprs.map((item) => (
                  <code key={item} className="cc-automation-expr" title={item}>
                    {item}
                  </code>
                ))}
                {preset.multiRule ? (
                  <span className="cc-automation-multirule">{preset.exprs.length} 条规则</span>
                ) : null}
              </div>
              <div className="cc-automation-hint">
                {preset.description}
                {preset.hint}
              </div>
            </div>
          ) : (
            <div className="cc-field">
              <label className="cc-field-label" htmlFor="cc-automation-expression">
                表达式
              </label>
              <input
                id="cc-automation-expression"
                className={cn('cc-input', expressionUnsupported && 'cc-input-warn')}
                value={expression}
                placeholder="status == 'failed'"
                spellCheck={false}
                autoComplete="off"
                disabled={saving || locked}
                aria-invalid={expressionUnsupported}
                aria-describedby="cc-automation-expression-hint"
                onChange={(event) => {
                  setExpression(event.target.value)
                  setFormError(null)
                }}
              />
              <div
                id="cc-automation-expression-hint"
                className={cn('cc-field-hint', expressionUnsupported && 'cc-field-hint-warn')}
              >
                {ruleExpressionHint(expression)}
              </div>
              <div className="cc-automation-hint">{AUTOMATION_RULE_SYNTAX_HINT}</div>
            </div>
          )}

          <div className="cc-field">
            <span className="cc-field-label">
              通知会话
              <span className="cc-automation-selected-count">已选 {notify.length}</span>
            </span>
            {sessions.length === 0 ? (
              <div className="cc-automation-hint">暂无可用会话；读取权限后会列出工作区会话。</div>
            ) : (
              <div className="cc-automation-sessions" role="group" aria-label="选择通知会话">
                {sessions.map((session) => (
                  <label key={session.id} className="cc-automation-session" title={session.id}>
                    <input
                      type="checkbox"
                      checked={notify.includes(session.id)}
                      disabled={saving || locked}
                      onChange={() => toggleNotify(session.id)}
                    />
                    <span className="cc-automation-session-title">{session.title}</span>
                    {session.isCurrent ? (
                      <span className="cc-settings-chip cc-settings-chip-current">当前</span>
                    ) : null}
                    <code className="cc-automation-session-id">{shortId(session.id, 10)}</code>
                  </label>
                ))}
              </div>
            )}
          </div>

          <label className="cc-automation-enabled">
            <input
              type="checkbox"
              checked={enabled}
              disabled={saving || locked}
              onChange={(event) => setEnabled(event.target.checked)}
            />
            保存后立即启用
          </label>

          <div className="cc-automation-form-actions">
            <button
              type="button"
              className="cc-btn cc-btn-sm cc-btn-ghost"
              onClick={resetForm}
              disabled={saving}
            >
              取消
            </button>
            <button
              type="button"
              className="cc-btn cc-btn-sm cc-btn-primary"
              onClick={() => void handleSave()}
              disabled={saving || locked || sessions.length === 0}
            >
              {saving ? <Spinner size={11} /> : <IconCheck size={12} />}
              保存规则
            </button>
          </div>
        </div>
      ) : null}

      <div className="cc-automation-rules" aria-label="自动化规则列表">
        {rules.length === 0 ? (
          <div className="cc-settings-hint">
            尚无自动化规则。点击「添加规则」或上方快捷模板创建；规则保存在 BOARD.md 的 automation.rules 中。
          </div>
        ) : (
          rules.map((rule, index) => {
            const on = ruleEnabled(rule)
            const notifyIds = Array.isArray(rule.notify) ? rule.notify : []
            const confirm = confirmIndex === index
            const toggleKey = `rule:${index}`
            if (confirm) {
              return (
                <div key={`${rule.on}-${index}`} className="cc-rule-confirm-row" role="group" aria-label="确认删除规则">
                  <span className="cc-rule-confirm-text">
                    删除规则 <code className="cc-settings-rule-code">{rule.on}</code> ？
                  </span>
                  <div className="cc-rule-confirm-actions">
                    <button
                      type="button"
                      className="cc-btn cc-btn-sm cc-btn-danger"
                      onClick={() => void handleDelete(index)}
                      disabled={deleting || locked}
                    >
                      {deleting ? <Spinner size={11} /> : <IconTrash size={12} />}
                      删除
                    </button>
                    <button
                      type="button"
                      className="cc-btn cc-btn-sm cc-btn-ghost"
                      onClick={() => setConfirmIndex(null)}
                      disabled={deleting}
                    >
                      取消
                    </button>
                  </div>
                </div>
              )
            }
            return (
              <div key={`${rule.on}-${index}`} className={cn('cc-settings-rule', !on && 'cc-settings-rule-off')}>
                <div className="cc-settings-rule-main">
                  <code className="cc-settings-rule-code" title={rule.on}>
                    {rule.on}
                  </code>
                  <span
                    className="cc-settings-rule-notify"
                    title={notifyIds.length > 0 ? notifyIds.join('、') : '未配置通知会话'}
                  >
                    通知：{notifyIds.length > 0 ? notifyIds.map((id) => notifyLabel(id, sessions)).join('、') : '—'}
                  </span>
                </div>
                <div className="cc-rule-actions">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={on}
                    aria-label={`启用规则 ${rule.on}`}
                    title={on ? '点击暂停该规则' : '点击启用该规则'}
                    className={cn('cc-settings-switch', on && 'cc-settings-switch-on')}
                    disabled={locked}
                    onClick={() => onToggleRule(index)}
                  >
                    <span className="cc-settings-switch-thumb">
                      {busy === toggleKey ? <Spinner size={9} /> : null}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="cc-btn cc-btn-sm cc-btn-danger-ghost cc-rule-delete"
                    aria-label={`删除规则 ${rule.on}`}
                    title="删除该规则"
                    disabled={locked}
                    onClick={() => {
                      setConfirmIndex(index)
                      setFormError(null)
                    }}
                  >
                    <IconTrash size={12} />
                    删除
                  </button>
                </div>
              </div>
            )
          })
        )}
      </div>
    </div>
  )
}

export default AutomationRulesEditor