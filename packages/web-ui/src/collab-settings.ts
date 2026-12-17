/**
 * Pure view-model helpers for the collaboration settings modal: ACL mode
 * options, session role bindings, auto grants and automation rule toggles.
 *
 * No React, DOM or Node builtins here — unit-tested from
 * tests/web-ui/stage-c2.test.ts.
 */
import type {
  AclAutoGrant,
  AclConfig,
  AclMode,
  AutomationConfig,
  AutomationRule,
  Capability,
  RoleDefinition,
  RolesConfig,
  SessionInfo,
} from '@dsh-weaveflow/core/protocol'
import { CAPABILITY_LABELS } from './refs'
import { shortId } from './ids'

/* ------------------------------------------------------------------ */
/* ACL modes                                                           */
/* ------------------------------------------------------------------ */

export interface AclModeOption {
  id: AclMode
  label: string
  description: string
}

export const ACL_MODE_OPTIONS: readonly AclModeOption[] = [
  {
    id: 'open',
    label: '开放协作 · 会话可直接写入',
    description: '所有会话都获得除管理外的全部写入能力，可直接修改画板；适合个人或高度信任的协作。',
  },
  {
    id: 'role_based',
    label: '角色管控 · 按会话角色授权',
    description: '按会话绑定的显式角色与自动授权判定能力；未授权的操作会被拒绝，需走提议或审批。',
  },
  {
    id: 'strict',
    label: '严格模式 · 写入需审批/票据',
    description: '会话写入前必须获得人工审批或一次性票据，只有人类可以直接修改画板。',
  },
]

const MODE_LABELS: Record<AclMode, string> = {
  open: '开放协作',
  role_based: '角色管控',
  strict: '严格模式',
}

/**
 * Effective `allow_claim_unassigned` policy: explicit boolean wins; otherwise
 * role_based defaults to true and other modes default to false.
 */
export function allowClaimUnassigned(acl: AclConfig | null | undefined): boolean {
  if (!acl) return false
  const raw = (acl as AclConfig & { allow_claim_unassigned?: unknown }).allow_claim_unassigned
  if (typeof raw === 'boolean') return raw
  return acl.mode === 'role_based'
}

export function allowClaimUnassignedHint(acl: AclConfig | null | undefined): string {
  if (!acl) return '允许普通工作区会话认领未分配的 ready 节点。'
  const raw = (acl as AclConfig & { allow_claim_unassigned?: unknown }).allow_claim_unassigned
  const suffix =
    typeof raw === 'boolean'
      ? '当前为显式配置。'
      : acl.mode === 'role_based'
        ? '角色管控模式默认开启。'
        : '当前模式默认关闭，可手动开启。'
  return `允许普通会话认领未分配（owner_session 为空）的 ready 节点：只能将 owner_session 设为自己、status 改为 running 并更新 summary / next_action。${suffix}`
}

export function modeLabel(mode: AclMode | string | null | undefined): string {
  if (mode === 'open' || mode === 'role_based' || mode === 'strict') return MODE_LABELS[mode]
  return typeof mode === 'string' && mode ? mode : MODE_LABELS.role_based
}

export function modeToast(mode: AclMode | string): string {
  return `已切换为${modeLabel(mode)}`
}

/* ------------------------------------------------------------------ */
/* Roles                                                               */
/* ------------------------------------------------------------------ */

export interface RoleOption {
  name: string
  title: string
  description: string
  label: string
  grants: RoleDefinition['grants']
}

export function roleOptions(roles: RolesConfig | null | undefined): RoleOption[] {
  const definitions = roles?.roles ?? {}
  return Object.entries(definitions).map(([name, definition]) => {
    const title = typeof definition?.title === 'string' ? definition.title.trim() : ''
    return {
      name,
      title,
      description: typeof definition?.description === 'string' ? definition.description.trim() : '',
      label: title ? `${name} · ${title}` : name,
      grants: Array.isArray(definition?.grants) ? definition.grants : [],
    }
  })
}

/** Default role selection: `worker` when defined, otherwise the first role. */
export function defaultRoleName(roles: RolesConfig | null | undefined): string {
  const options = roleOptions(roles)
  if (options.some((option) => option.name === 'worker')) return 'worker'
  return options[0]?.name ?? ''
}

export function resolveRoleSelection(
  roles: RolesConfig | null | undefined,
  selected: string | null | undefined,
): string {
  const options = roleOptions(roles)
  if (selected && options.some((option) => option.name === selected)) return selected
  return defaultRoleName(roles)
}

export function roleChipLabel(roles: RolesConfig | null | undefined, roleName: string): string {
  const definition = roles?.roles?.[roleName]
  const title = typeof definition?.title === 'string' ? definition.title.trim() : ''
  return title ? `${roleName} · ${title}` : roleName
}

/* ------------------------------------------------------------------ */
/* Sessions, explicit roles & auto grants                              */
/* ------------------------------------------------------------------ */

export function explicitRolesOf(acl: AclConfig | null | undefined, sessionId: string): string[] {
  const raw = acl?.sessions?.[sessionId]?.roles
  if (!Array.isArray(raw)) return []
  const roles: string[] = []
  for (const role of raw) {
    if (typeof role === 'string' && role.trim() !== '' && !roles.includes(role)) roles.push(role)
  }
  return roles
}

export function autoGrantsForSession(
  autoGrants: readonly AclAutoGrant[] | null | undefined,
  sessionId: string,
): AclAutoGrant[] {
  if (!Array.isArray(autoGrants) || !sessionId) return []
  return autoGrants.filter((grant) => Boolean(grant) && grant.session_id === sessionId)
}

/** Union existing explicit roles with a newly selected role, preserving order. */
export function mergeGrantRoles(existing: readonly string[] | null | undefined, selected: string): string[] {
  const merged: string[] = []
  for (const role of [...(existing ?? []), selected]) {
    if (typeof role === 'string' && role.trim() !== '' && !merged.includes(role)) merged.push(role)
  }
  return merged
}

export function grantButtonLabel(existing: readonly string[], selected: string): string {
  if (!selected) return '授予'
  if (existing.includes(selected)) return '已绑定'
  return existing.length > 0 ? '添加角色' : '授予'
}

export interface SessionPermissionSummary {
  explicitRoles: string[]
  autoGrants: AclAutoGrant[]
  /** Union of capabilities granted automatically to this session. */
  autoCapabilities: Capability[]
  /** Distinct scopes of the automatic grants for this session. */
  autoScopes: string[]
}

export function sessionPermissions(
  acl: AclConfig | null | undefined,
  autoGrants: readonly AclAutoGrant[] | null | undefined,
  sessionId: string,
): SessionPermissionSummary {
  const grants = autoGrantsForSession(autoGrants, sessionId)
  const capabilities: Capability[] = []
  const scopes: string[] = []
  for (const grant of grants) {
    for (const capability of Array.isArray(grant.capabilities) ? grant.capabilities : []) {
      if (!capabilities.includes(capability)) capabilities.push(capability)
    }
    if (typeof grant.scope === 'string' && grant.scope && !scopes.includes(grant.scope)) scopes.push(grant.scope)
  }
  return { explicitRoles: explicitRolesOf(acl, sessionId), autoGrants: grants, autoCapabilities: capabilities, autoScopes: scopes }
}

export function capabilityLabel(capability: string): string {
  return CAPABILITY_LABELS[capability as Capability] ?? capability
}

export function autoGrantLabel(grant: AclAutoGrant): string {
  const capabilities = (Array.isArray(grant.capabilities) ? grant.capabilities : [])
    .map((capability) => capabilityLabel(capability))
    .join('、')
  const scope = grant.scope || '*'
  return `自动：${capabilities || '无能力'} @ ${scope}`
}

export function sessionDisplayTitle(session: SessionInfo | null | undefined): string {
  if (!session) return '会话'
  const title = (session.displayTitle ?? '').trim() || (session.title ?? '').trim()
  return title || shortId(session.sessionId)
}

export function sessionTitleFor(
  sessions: readonly SessionInfo[] | null | undefined,
  sessionId: string,
): string {
  const found = (sessions ?? []).find((session) => session.sessionId === sessionId)
  return found ? sessionDisplayTitle(found) : `会话 ${shortId(sessionId, 14)}`
}

export function isCurrentSession(
  session: Pick<SessionInfo, 'sessionId' | 'is_current'> | null | undefined,
  currentSessionId: string | null | undefined,
): boolean {
  if (!session) return false
  return Boolean(session.is_current) || (Boolean(currentSessionId) && session.sessionId === currentSessionId)
}

function syntheticCurrentSession(sessionId: string): SessionInfo {
  return {
    sessionId,
    title: '当前会话',
    displayTitle: '当前会话',
    cwd: '',
    running: false,
    blank: false,
    agentAvailable: false,
    updatedAt: 0,
    in_workspace: true,
    is_current: true,
  }
}

/**
 * Order sessions for the ACL list: current session first, then running
 * sessions, then most recently updated. The current session is always present
 * even when the host's `sessions` list hasn't caught up yet.
 */
export function orderSessions(
  sessions: readonly SessionInfo[] | null | undefined,
  currentSessionId: string | null | undefined,
): SessionInfo[] {
  const list = [...(sessions ?? [])].filter(
    (session): session is SessionInfo => Boolean(session) && typeof session.sessionId === 'string' && session.sessionId !== '',
  )
  if (currentSessionId && !list.some((session) => session.sessionId === currentSessionId)) {
    list.unshift(syntheticCurrentSession(currentSessionId))
  }
  return list.sort((a, b) => {
    const currentDiff = Number(isCurrentSession(b, currentSessionId)) - Number(isCurrentSession(a, currentSessionId))
    if (currentDiff !== 0) return currentDiff
    const runningDiff = Number(Boolean(b.running)) - Number(Boolean(a.running))
    if (runningDiff !== 0) return runningDiff
    return (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
  })
}

/* ------------------------------------------------------------------ */
/* Automation rules                                                    */
/* ------------------------------------------------------------------ */

/** Core adds an optional `enabled` flag to AutomationRule; treat missing as on. */
export interface AutomationRuleWithEnabled extends AutomationRule {
  enabled?: boolean
}

export interface AutomationConfigView extends Omit<AutomationConfig, 'rules'> {
  rules?: AutomationRuleWithEnabled[]
}

export function asAutomationView(automation: AutomationConfig | null | undefined): AutomationConfigView | null {
  if (!automation) return null
  return {
    ...automation,
    rules: Array.isArray(automation.rules) ? (automation.rules as AutomationRuleWithEnabled[]) : undefined,
  }
}

export function ruleEnabled(rule: Pick<AutomationRuleWithEnabled, 'enabled'> | null | undefined): boolean {
  return rule?.enabled !== false
}

export function autoAdvanceEnabled(automation: AutomationConfig | null | undefined): boolean {
  return automation?.auto_advance !== false
}

/** Toggle one rule; `next` forces a state, otherwise the current state flips. */
export function toggleAutomationRule(
  rules: readonly AutomationRuleWithEnabled[] | null | undefined,
  index: number,
  next?: boolean,
): { rules: AutomationRuleWithEnabled[]; enabled: boolean } {
  const list = Array.isArray(rules) ? rules : []
  const current = list[index]
  if (!current) return { rules: [...list], enabled: false }
  const enabled = typeof next === 'boolean' ? next : !ruleEnabled(current)
  return {
    enabled,
    rules: list.map((rule, i) => (i === index ? { ...rule, enabled } : rule)),
  }
}

/** Build the `set_automation` payload while preserving the rest of the config. */
export function automationWithAutoAdvance(
  automation: AutomationConfig | null | undefined,
  next: boolean,
): AutomationConfig {
  return { ...(automation ?? {}), auto_advance: next }
}

export function automationWithRuleEnabled(
  automation: AutomationConfig | null | undefined,
  index: number,
  next?: boolean,
): { automation: AutomationConfig; enabled: boolean } {
  const rules = (automation?.rules ?? []) as AutomationRuleWithEnabled[]
  const result = toggleAutomationRule(rules, index, next)
  return {
    enabled: result.enabled,
    automation: { ...(automation ?? {}), rules: result.rules },
  }
}

export function ruleToggleToast(rule: Pick<AutomationRule, 'on'> | null | undefined, enabled: boolean): string {
  return `${enabled ? '已启用' : '已暂停'}自动化规则${rule?.on ? `：${rule.on}` : ''}`
}
