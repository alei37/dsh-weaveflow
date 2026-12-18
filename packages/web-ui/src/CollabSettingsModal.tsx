/**
 * 协作设置弹窗：无需手改 YAML 即可管理画板权限模式（acl.yaml）、会话角色
 * 授权、自动授权与 BOARD.md 自动化规则（auto_advance / rules）。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  AclAutoGrant,
  AclConfig,
  AclMode,
  BoardSnapshot,
  RolesConfig,
} from '@dsh-weaveflow/core/protocol'
import { Modal, Spinner } from './ui'
import {
  IconAlert,
  IconAt,
  IconCheck,
  IconLock,
  IconPlay,
  IconPlus,
  IconRefresh,
  IconSettings,
  IconTrash,
  IconUser,
  IconX,
} from './icons'
import { cn, errorMessage, formatDateTime, formatRelativeTime } from './util'
import { shortId } from './ids'
import { pushToast } from './toast'
import type { CanvasStore } from './store'
import {
  ACL_MODE_OPTIONS,
  allowClaimUnassigned,
  allowClaimUnassignedHint,
  asAutomationView,
  autoAdvanceEnabled,
  autoGrantLabel,
  automationWithAutoAdvance,
  automationWithRuleEnabled,
  capabilityLabel,
  explicitRolesOf,
  grantButtonLabel,
  isCurrentSession,
  mergeGrantRoles,
  modeLabel,
  modeToast,
  orderSessions,
  resolveRoleSelection,
  roleChipLabel,
  roleOptions,
  ruleToggleToast,
  sessionDisplayTitle,
  sessionPermissions,
  sessionTitleFor,
  type AutomationRuleWithEnabled,
} from './collab-settings'
import { AutomationRulesEditor, type AutomationRuleSession } from './AutomationRulesEditor'
import {
  AUTOMATION_RULES_MAX,
  appendRules,
  automationWithRules,
  removeRule,
} from './automation-presets'
import {
  getAcl,
  postAcl,
  type AclAction,
  type AclMutationResponse,
  type AclStateResponse,
} from './api'

export interface CollabSettingsModalProps {
  store: CanvasStore
  snapshot: BoardSnapshot
  sessionId: string
  workspaceKey: string
  onClose: () => void
}

function normalizeAclState(
  response: AclStateResponse,
  boardId: string,
  fallbackMode: AclMode,
): AclStateResponse {
  const rawAcl = response.acl && typeof response.acl === 'object' ? response.acl : null
  const rawAllowClaim = (rawAcl as (AclConfig & { allow_claim_unassigned?: unknown }) | null)?.allow_claim_unassigned
  const acl: AclConfig = {
    schema_version: rawAcl?.schema_version ?? 1,
    mode: rawAcl?.mode ?? fallbackMode,
    sessions: rawAcl?.sessions && typeof rawAcl.sessions === 'object' ? rawAcl.sessions : {},
    auto_grants: Array.isArray(rawAcl?.auto_grants) ? rawAcl.auto_grants : [],
    ...(typeof rawAllowClaim === 'boolean' ? { allow_claim_unassigned: rawAllowClaim } : {}),
  }
  const rawRoles = response.roles && typeof response.roles === 'object' ? response.roles : null
  const roles: RolesConfig = {
    schema_version: rawRoles?.schema_version ?? 1,
    roles: rawRoles?.roles && typeof rawRoles.roles === 'object' ? rawRoles.roles : {},
  }
  return {
    ok: response.ok !== false,
    board_id: response.board_id || boardId,
    acl,
    roles,
    sessions: Array.isArray(response.sessions) ? response.sessions : [],
    my_roles: Array.isArray(response.my_roles) ? response.my_roles : [],
    my_capabilities: Array.isArray(response.my_capabilities) ? response.my_capabilities : [],
    auto_grants: Array.isArray(response.auto_grants) ? response.auto_grants : acl.auto_grants,
  }
}

function mutationError(response: AclMutationResponse): string | null {
  if (response.error) return response.error.message || response.error.code || '操作失败'
  const result = response.result as { ok?: boolean; error?: { message?: string; code?: string } } | undefined
  if (result && result.ok === false) return result.error?.message || result.error?.code || '操作失败'
  if (response.ok === false) return '操作失败'
  return null
}

export function CollabSettingsModal({
  store,
  snapshot,
  sessionId,
  workspaceKey,
  onClose,
}: CollabSettingsModalProps) {
  const boardId = snapshot.board.id
  const [aclState, setAclState] = useState<AclStateResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [roleChoice, setRoleChoice] = useState<Record<string, string>>({})
  const seqRef = useRef(0)
  const busyRef = useRef<string | null>(null)
  const mountedRef = useRef(true)
  const fallbackModeRef = useRef<AclMode>(snapshot.acl_mode)
  fallbackModeRef.current = snapshot.acl_mode

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      seqRef.current += 1
    }
  }, [])

  const setBusyKey = useCallback((key: string | null) => {
    busyRef.current = key
    setBusy(key)
  }, [])

  const loadAcl = useCallback(
    async (options: { silent?: boolean } = {}) => {
      const seq = ++seqRef.current
      if (!options.silent) setLoading(true)
      setLoadError(null)
      try {
        const response = await getAcl(workspaceKey, boardId, sessionId)
        if (!mountedRef.current || seq !== seqRef.current) return
        setAclState(normalizeAclState(response, boardId, fallbackModeRef.current))
      } catch (error) {
        if (!mountedRef.current || seq !== seqRef.current) return
        setLoadError(errorMessage(error))
      } finally {
        if (mountedRef.current && seq === seqRef.current) setLoading(false)
      }
    },
    [workspaceKey, boardId, sessionId],
  )

  useEffect(() => {
    setAclState(null)
    setRoleChoice({})
    setLoadError(null)
    void loadAcl()
  }, [loadAcl])

  const acl = aclState?.acl ?? null
  const roles = aclState?.roles ?? null
  const autoGrants = useMemo<AclAutoGrant[]>(() => {
    if (!aclState) return []
    if (Array.isArray(aclState.auto_grants)) return aclState.auto_grants
    return Array.isArray(aclState.acl?.auto_grants) ? aclState.acl.auto_grants : []
  }, [aclState])
  const myRoles = aclState?.my_roles ?? []
  const myCapabilities = aclState?.my_capabilities ?? []
  const roleOpts = useMemo(() => roleOptions(roles), [roles])
  const effectiveMode = acl?.mode ?? snapshot.acl_mode ?? 'role_based'

  const sessionRows = useMemo(() => {
    if (!aclState) return []
    return orderSessions(aclState.sessions, sessionId).map((session) => {
      const summary = sessionPermissions(acl, autoGrants, session.sessionId)
      return {
        session,
        title: sessionDisplayTitle(session),
        isCurrent: isCurrentSession(session, sessionId),
        explicitRoles: summary.explicitRoles,
        autoGrants: summary.autoGrants,
        selectedRole: resolveRoleSelection(roles, roleChoice[session.sessionId]),
      }
    })
  }, [aclState, acl, autoGrants, roles, roleChoice, sessionId])

  const automationSessions = useMemo<AutomationRuleSession[]>(() => {
    return orderSessions(aclState?.sessions ?? [], sessionId).map((session) => ({
      id: session.sessionId,
      title: sessionDisplayTitle(session),
      isCurrent: isCurrentSession(session, sessionId),
    }))
  }, [aclState, sessionId])

  const automationView = useMemo(() => asAutomationView(snapshot.graph.automation), [snapshot.graph.automation])
  const autoAdvance = autoAdvanceEnabled(snapshot.graph.automation)
  const rules = (automationView?.rules ?? []) as AutomationRuleWithEnabled[]

  const runMutation = useCallback(
    async (key: string, action: AclAction, successText: string, failLabel: string) => {
      if (busyRef.current) return
      setBusyKey(key)
      try {
        const response = await postAcl({ workspace: workspaceKey, board_id: boardId, sessionId, ...action })
        const failure = mutationError(response)
        if (failure) throw new Error(failure)
        if (response.acl && response.acl.mode) {
          const nextAcl = response.acl
          setAclState((prev) =>
            prev
              ? {
                  ...prev,
                  acl: nextAcl,
                  auto_grants: Array.isArray(nextAcl.auto_grants) ? nextAcl.auto_grants : prev.auto_grants,
                }
              : prev,
          )
        }
        pushToast(successText, 'success')
        await loadAcl({ silent: true })
      } catch (error) {
        pushToast(`${failLabel}失败：${errorMessage(error)}`, 'error')
      } finally {
        if (mountedRef.current) setBusyKey(null)
        else busyRef.current = null
      }
    },
    [workspaceKey, boardId, sessionId, loadAcl, setBusyKey],
  )

  const changeMode = (mode: AclMode) => {
    void runMutation(`mode:${mode}`, { action: 'set_mode', mode }, modeToast(mode), '切换权限模式')
  }

  const grantRole = (targetSessionId: string, role: string) => {
    if (!role) return
    const existing = explicitRolesOf(acl, targetSessionId)
    if (existing.includes(role)) return
    const nextRoles = mergeGrantRoles(existing, role)
    if (nextRoles.length === 0) return
    void runMutation(
      `grant:${targetSessionId}`,
      { action: 'grant_session', session_id: targetSessionId, roles: nextRoles },
      `已授予会话角色：${nextRoles.join('、')}`,
      '授予角色',
    )
  }

  const revokeSession = (targetSessionId: string) => {
    void runMutation(
      `revoke:${targetSessionId}`,
      { action: 'revoke_session', session_id: targetSessionId },
      '已撤销该会话的角色授权',
      '撤销角色',
    )
  }

  const clearAutoGrants = () => {
    void runMutation('clear_auto', { action: 'clear_auto_grants' }, '已清除全部自动授权', '清除自动授权')
  }

  const toggleClaimPolicy = () => {
    if (!acl) return
    const next = !allowClaimUnassigned(acl)
    void runMutation(
      'claim_policy',
      { action: 'set_claim_unassigned', allow: next },
      next ? '已允许普通会话认领未分配的 ready 节点' : '已关闭未分配节点认领',
      '更新认领策略',
    )
  }

  const toggleAutoAdvance = async () => {
    if (busyRef.current) return
    const next = !autoAdvanceEnabled(snapshot.graph.automation)
    setBusyKey('auto_advance')
    try {
      await store.patch(
        [{ op: 'set_automation', automation: automationWithAutoAdvance(snapshot.graph.automation, next) }],
        { successToast: next ? '已开启自动推进' : '已暂停自动推进' },
      )
    } catch (error) {
      pushToast(`更新自动化失败：${errorMessage(error)}`, 'error')
    } finally {
      if (mountedRef.current) setBusyKey(null)
      else busyRef.current = null
    }
  }

  const toggleRule = async (index: number) => {
    if (busyRef.current) return
    const automation = snapshot.graph.automation
    const rule = (automation?.rules ?? [])[index] as AutomationRuleWithEnabled | undefined
    if (!rule) return
    const { automation: nextAutomation, enabled } = automationWithRuleEnabled(automation, index)
    setBusyKey(`rule:${index}`)
    try {
      await store.patch(
        [{ op: 'set_automation', automation: nextAutomation }],
        { successToast: ruleToggleToast(rule, enabled) },
      )
    } catch (error) {
      pushToast(`更新自动化规则失败：${errorMessage(error)}`, 'error')
    } finally {
      if (mountedRef.current) setBusyKey(null)
      else busyRef.current = null
    }
  }

  const addAutomationRules = useCallback(
    async (incoming: AutomationRuleWithEnabled[]): Promise<boolean> => {
      if (busyRef.current) return false
      setBusyKey('automation:add')
      try {
        const automation = snapshot.graph.automation
        const existing = (automation?.rules ?? []) as AutomationRuleWithEnabled[]
        const appended = appendRules(existing, incoming, { max: AUTOMATION_RULES_MAX })
        if (appended.added === 0) {
          pushToast(
            appended.duplicates > 0 ? '这些规则已存在，未重复添加' : '没有可添加的规则',
            'info',
          )
          return false
        }
        const result = await store.patch(
          [{ op: 'set_automation', automation: automationWithRules(automation, appended.rules) }],
          { successToast: `已添加 ${appended.added} 条自动化规则` },
        )
        if (appended.capped) {
          pushToast(`规则已达 ${AUTOMATION_RULES_MAX} 条上限，仅添加 ${appended.added} 条`, 'warning')
        }
        return result?.ok !== false
      } catch (error) {
        pushToast(`添加自动化规则失败：${errorMessage(error)}`, 'error')
        return false
      } finally {
        if (mountedRef.current) setBusyKey(null)
        else busyRef.current = null
      }
    },
    [snapshot.graph.automation, store, setBusyKey],
  )

  const removeAutomationRule = useCallback(
    async (index: number): Promise<boolean> => {
      if (busyRef.current) return false
      const automation = snapshot.graph.automation
      const currentRules = (automation?.rules ?? []) as AutomationRuleWithEnabled[]
      const target = currentRules[index]
      if (!target) return false
      setBusyKey(`delete:${index}`)
      try {
        const result = await store.patch(
          [
            {
              op: 'set_automation',
              automation: automationWithRules(automation, removeRule(currentRules, index)),
            },
          ],
          { successToast: `已删除自动化规则：${target.on}` },
        )
        return result?.ok !== false
      } catch (error) {
        pushToast(`删除自动化规则失败：${errorMessage(error)}`, 'error')
        return false
      } finally {
        if (mountedRef.current) setBusyKey(null)
        else busyRef.current = null
      }
    },
    [snapshot.graph.automation, store, setBusyKey],
  )

  const locked = busy !== null

  return (
    <Modal
      title="协作设置（权限与自动化）"
      subtitle={`管理画板「${snapshot.board.title || boardId}」的协作权限、会话角色与自动化规则；修改即时生效，无需手改 YAML。`}
      icon={<IconSettings size={18} />}
      onClose={onClose}
      width={760}
      className="cc-settings-modal"
      bodyClassName="cc-settings-body"
      footer={
        <div className="cc-modal-actions">
          <span className="cc-modal-foot-info">权限写入画板的 acl.yaml，自动化写入 BOARD.md 的 workflow-graph。</span>
          <button type="button" className="cc-btn cc-btn-ghost" onClick={onClose}>
            关闭
          </button>
          <button
            type="button"
            className="cc-btn"
            onClick={() => void loadAcl()}
            disabled={loading || locked}
            title="重新读取画板权限与会话列表"
          >
            {loading ? <Spinner size={13} /> : <IconRefresh size={13} />}
            重新读取权限
          </button>
        </div>
      }
    >
      {loadError ? (
        <div className="cc-settings-state cc-settings-error" role="alert">
          <IconAlert size={15} />
          <span className="cc-settings-error-text">
            读取协作权限失败：{loadError}
            <span className="cc-settings-error-hint">可重试；自动化设置仍可直接修改。</span>
          </span>
          <button
            type="button"
            className="cc-btn cc-btn-sm"
            onClick={() => void loadAcl()}
            disabled={loading || locked}
          >
            {loading ? <Spinner size={11} /> : <IconRefresh size={12} />}
            重试
          </button>
        </div>
      ) : null}

      {/* ------------------------- A. 协作权限模式 ------------------------- */}
      <section className="cc-settings-section" aria-label="协作权限模式">
        <div className="cc-settings-section-head">
          <div className="cc-settings-section-heading">
            <div className="cc-settings-section-title">
              <IconLock size={14} />
              协作权限模式
            </div>
            <div className="cc-settings-section-desc">
              决定会话能否直接写入画板，以及写入前是否需要角色授权或人工审批。
            </div>
          </div>
          <span className="cc-settings-current" title={`acl.mode = ${effectiveMode}`}>
            当前：{modeLabel(effectiveMode)}
          </span>
        </div>
        <div className="cc-settings-modes" role="radiogroup" aria-label="协作权限模式">
          {ACL_MODE_OPTIONS.map((option) => {
            const active = effectiveMode === option.id
            const key = `mode:${option.id}`
            return (
              <button
                key={option.id}
                type="button"
                role="radio"
                aria-checked={active}
                className={cn('cc-settings-mode', active && 'cc-settings-mode-active')}
                disabled={!acl || loading || locked}
                onClick={() => {
                  if (!active && acl) changeMode(option.id)
                }}
              >
                <span className="cc-settings-mode-radio" aria-hidden="true">
                  {busy === key ? <Spinner size={10} /> : active ? <IconCheck size={11} /> : null}
                </span>
                <span className="cc-settings-mode-main">
                  <span className="cc-settings-mode-title">{option.label}</span>
                  <span className="cc-settings-mode-desc">{option.description}</span>
                </span>
              </button>
            )
          })}
        </div>
        <div className="cc-settings-toggle-row" style={{ marginTop: 8 }}>
          <div className="cc-settings-toggle-main">
            <div className="cc-settings-toggle-title">允许普通会话认领未分配的 ready 节点</div>
            <div className="cc-settings-toggle-desc">{allowClaimUnassignedHint(acl)}</div>
          </div>
          <button
            type="button"
            role="switch"
            aria-label="允许会话认领未分配节点"
            aria-checked={allowClaimUnassigned(acl)}
            title={allowClaimUnassigned(acl) ? '点击关闭未分配节点认领' : '点击允许未分配节点认领'}
            className={cn('cc-settings-switch', allowClaimUnassigned(acl) && 'cc-settings-switch-on')}
            disabled={!acl || loading || locked}
            onClick={toggleClaimPolicy}
          >
            <span className="cc-settings-switch-thumb">
              {busy === 'claim_policy' ? <Spinner size={9} /> : null}
            </span>
          </button>
        </div>
      </section>

      {loading && !aclState ? (
        <div className="cc-settings-state cc-settings-loading">
          <Spinner size={14} />
          正在读取权限配置与会话列表…
        </div>
      ) : null}

      {aclState ? (
        <>
          {/* ------------------------- B. 会话授权 ------------------------- */}
          <section className="cc-settings-section" aria-label="会话授权">
            <div className="cc-settings-section-head">
              <div className="cc-settings-section-heading">
                <div className="cc-settings-section-title">
                  <IconUser size={14} />
                  会话授权
                </div>
                <div className="cc-settings-section-desc">
                  为最近的工作区会话绑定角色；角色能力由 roles 配置定义，授予时会保留会话已有角色。
                </div>
              </div>
            </div>

            <div className="cc-settings-myroles">
              <span className="cc-settings-myroles-label">当前会话</span>
              <code className="cc-settings-session-id" title={sessionId}>
                {shortId(sessionId, 18)}
              </code>
              {myRoles.length > 0 ? (
                myRoles.map((role) => (
                  <span key={role} className="cc-settings-chip cc-settings-chip-role" title={`当前会话角色：${role}`}>
                    {roleChipLabel(roles, role)}
                  </span>
                ))
              ) : (
                <span className="cc-settings-session-none">未绑定角色</span>
              )}
              {myCapabilities.length > 0 ? (
                <span
                  className="cc-settings-myroles-caps"
                  title={`当前会话能力：${myCapabilities.map((capability) => capabilityLabel(capability)).join('、')}`}
                >
                  能力 {myCapabilities.length} 项
                </span>
              ) : null}
            </div>

            {sessionRows.length === 0 ? (
              <div className="cc-settings-hint">暂无近期会话</div>
            ) : (
              <div className="cc-settings-sessions">
                {sessionRows.map((row) => {
                  const sid = row.session.sessionId
                  const grantKey = `grant:${sid}`
                  const revokeKey = `revoke:${sid}`
                  const canRevoke = row.explicitRoles.length > 0 || row.autoGrants.length > 0
                  const alreadyBound = row.selectedRole !== '' && row.explicitRoles.includes(row.selectedRole)
                  return (
                    <div
                      key={sid}
                      className={cn('cc-settings-session', row.isCurrent && 'cc-settings-session-current')}
                    >
                      <div className="cc-settings-session-head">
                        <span className="cc-settings-session-title" title={row.title}>
                          {row.title}
                        </span>
                        {row.isCurrent ? (
                          <span className="cc-settings-chip cc-settings-chip-current">当前</span>
                        ) : null}
                        {row.session.running ? (
                          <span className="cc-settings-chip cc-settings-chip-run">
                            <span className="cc-settings-run-dot" aria-hidden="true" />
                            运行中
                          </span>
                        ) : null}
                        <code className="cc-settings-session-id" title={sid}>
                          {shortId(sid, 16)}
                        </code>
                      </div>

                      <div className="cc-settings-session-bindings">
                        {row.explicitRoles.length > 0 ? (
                          row.explicitRoles.map((role) => (
                            <span
                              key={role}
                              className="cc-settings-chip cc-settings-chip-role"
                              title={`显式角色：${role}`}
                            >
                              {roleChipLabel(roles, role)}
                            </span>
                          ))
                        ) : (
                          <span className="cc-settings-session-none">未绑定显式角色</span>
                        )}
                        {row.autoGrants.map((grant, index) => (
                          <span
                            key={`auto-${index}`}
                            className="cc-settings-chip cc-settings-chip-auto"
                            title={[
                              grant.reason ? `原因：${grant.reason}` : '',
                              grant.granted_by ? `来源：${grant.granted_by}` : '',
                              grant.granted_at ? `时间：${formatDateTime(grant.granted_at)}` : '',
                              `能力：${(grant.capabilities ?? []).join('、') || '—'}`,
                              `范围：${grant.scope || '*'}`,
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                          >
                            {autoGrantLabel(grant)}
                          </span>
                        ))}
                      </div>

                      <div className="cc-settings-session-controls">
                        <select
                          className="cc-input cc-select cc-settings-role-select"
                          aria-label={`为会话 ${row.title} 选择角色`}
                          value={row.selectedRole}
                          disabled={locked || roleOpts.length === 0}
                          onChange={(event) =>
                            setRoleChoice((prev) => ({ ...prev, [sid]: event.target.value }))
                          }
                        >
                          {roleOpts.length === 0 ? <option value="">暂无可用角色</option> : null}
                          {roleOpts.map((option) => (
                            <option key={option.name} value={option.name}>
                              {option.label}
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          className="cc-btn cc-btn-sm cc-btn-primary"
                          disabled={!row.selectedRole || alreadyBound || locked}
                          title={
                            alreadyBound
                              ? '该角色已绑定到此会话'
                              : row.explicitRoles.length > 0
                                ? '在保留已有角色的前提下追加该角色'
                                : '为该会话授予所选角色'
                          }
                          onClick={() => grantRole(sid, row.selectedRole)}
                        >
                          {busy === grantKey ? <Spinner size={11} /> : <IconPlus size={12} />}
                          {grantButtonLabel(row.explicitRoles, row.selectedRole)}
                        </button>
                        {canRevoke ? (
                          <button
                            type="button"
                            className="cc-btn cc-btn-sm cc-btn-danger-ghost"
                            disabled={locked}
                            title="撤销该会话的显式角色授权"
                            onClick={() => revokeSession(sid)}
                          >
                            {busy === revokeKey ? <Spinner size={11} /> : <IconX size={12} />}
                            撤销角色
                          </button>
                        ) : null}
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </section>

          {/* ------------------------- C. 自动授权 ------------------------- */}
          <section className="cc-settings-section" aria-label="自动授权">
            <div className="cc-settings-section-head">
              <div className="cc-settings-section-heading">
                <div className="cc-settings-section-title">
                  <IconAt size={14} />
                  自动授权
                </div>
                <div className="cc-settings-section-desc">
                  自动授权由 AI 代理或会话运行时在审批通过后创建，用于限定会话在特定范围内的能力；可随时清除。
                </div>
              </div>
              <button
                type="button"
                className="cc-btn cc-btn-sm cc-btn-danger-ghost"
                disabled={autoGrants.length === 0 || locked}
                onClick={clearAutoGrants}
                title={autoGrants.length === 0 ? '当前没有自动授权' : '清除全部会话的自动授权'}
              >
                {busy === 'clear_auto' ? <Spinner size={11} /> : <IconTrash size={12} />}
                清除全部自动授权
              </button>
            </div>

            {autoGrants.length === 0 ? (
              <div className="cc-settings-hint">暂无自动授权。</div>
            ) : (
              <div className="cc-settings-autolist">
                {autoGrants.map((grant, index) => {
                  const capabilities = Array.isArray(grant.capabilities) ? grant.capabilities : []
                  const meta = [
                    grant.reason ? `原因：${grant.reason}` : '',
                    grant.granted_by ? `来源：${grant.granted_by}` : '',
                    grant.granted_at ? formatRelativeTime(grant.granted_at) : '',
                  ].filter(Boolean)
                  return (
                    <div key={`${grant.session_id}-${grant.scope}-${index}`} className="cc-settings-auto">
                      <div className="cc-settings-auto-head">
                        <span className="cc-settings-session-title" title={grant.session_id}>
                          {sessionTitleFor(aclState.sessions, grant.session_id)}
                        </span>
                        <code className="cc-settings-session-id" title={grant.session_id}>
                          {shortId(grant.session_id, 16)}
                        </code>
                      </div>
                      <div className="cc-settings-auto-caps">
                        {capabilities.length > 0 ? (
                          capabilities.map((capability, capIndex) => (
                            <span
                              key={`${capability}-${capIndex}`}
                              className="cc-settings-chip cc-settings-chip-auto"
                              title={capability}
                            >
                              {capabilityLabel(capability)}
                            </span>
                          ))
                        ) : (
                          <span className="cc-settings-session-none">无能力</span>
                        )}
                        <span className="cc-settings-chip">范围：{grant.scope || '*'}</span>
                      </div>
                      {meta.length > 0 ? (
                        <div className="cc-settings-auto-meta">
                          {meta.map((item, metaIndex) => (
                            <span key={metaIndex}>{item}</span>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  )
                })}
              </div>
            )}
          </section>
        </>
      ) : null}

      {/* ------------------------- D. 自动化规则 ------------------------- */}
      <section className="cc-settings-section" aria-label="自动化规则">
        <div className="cc-settings-section-head">
          <div className="cc-settings-section-heading">
            <div className="cc-settings-section-title">
              <IconPlay size={14} />
              自动化规则
            </div>
            <div className="cc-settings-section-desc">
              控制待办自动推进与状态命中通知；保存在 BOARD.md 的 workflow-graph automation 中，也可由 AI 用
              canvas_patch 修改。
            </div>
          </div>
        </div>

        <div className="cc-settings-automation">
          <div className="cc-settings-toggle-row">
            <div className="cc-settings-toggle-main">
              <div className="cc-settings-toggle-title">
                自动推进（待办/前置完成后自动进入 ready / waiting_review）
              </div>
              <div className="cc-settings-toggle-desc">
                对应 automation.auto_advance；关闭后新完成的待办不会自动进入 ready / waiting_review，规则通知仍按配置生效。
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={autoAdvance}
              aria-label="自动推进"
              className={cn('cc-settings-switch', autoAdvance && 'cc-settings-switch-on')}
              disabled={locked}
              onClick={() => void toggleAutoAdvance()}
            >
              <span className="cc-settings-switch-thumb">
                {busy === 'auto_advance' ? <Spinner size={9} /> : null}
              </span>
            </button>
          </div>

          <AutomationRulesEditor
            rules={rules}
            sessions={automationSessions}
            busy={busy}
            maxRules={AUTOMATION_RULES_MAX}
            onAddRules={addAutomationRules}
            onRemoveRule={removeAutomationRule}
            onToggleRule={(index) => void toggleRule(index)}
          />
        </div>
      </section>
    </Modal>
  )
}
