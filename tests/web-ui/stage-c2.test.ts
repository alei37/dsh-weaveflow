import { describe, expect, it } from 'vitest'
import type {
  AclAutoGrant,
  AclConfig,
  AutomationConfig,
  RolesConfig,
  SessionInfo,
} from '@dsh-weaveflow/core/protocol'
import {
  ACL_MODE_OPTIONS,
  allowClaimUnassigned,
  allowClaimUnassignedHint,
  asAutomationView,
  autoAdvanceEnabled,
  autoGrantLabel,
  autoGrantsForSession,
  automationWithAutoAdvance,
  automationWithRuleEnabled,
  defaultRoleName,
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
  ruleEnabled,
  ruleToggleToast,
  sessionDisplayTitle,
  sessionPermissions,
  sessionTitleFor,
  toggleAutomationRule,
} from '../../packages/web-ui/src/collab-settings'

/* ------------------------------------------------------------------ */
/* fixtures                                                            */
/* ------------------------------------------------------------------ */

function rolesFixture(): RolesConfig {
  return {
    schema_version: 1,
    roles: {
      pipeline_controller: {
        title: '流程控制',
        description: '可维护拓扑',
        grants: [{ capabilities: ['read', 'topology.write'], scope: '*' }],
      },
      qc_reviewer: { title: 'QC 质检', grants: [{ capabilities: ['read', 'review.write'], scope: '*' }] },
      worker: { title: '节点执行者', grants: [{ capabilities: ['read', 'content.write'], scope: 'owner:self' }] },
      observer: { grants: [{ capabilities: ['read'], scope: '*' }] },
    },
  }
}

function aclFixture(over: Partial<AclConfig> = {}): AclConfig {
  return {
    schema_version: 1,
    mode: 'role_based',
    sessions: {
      'session-current': { roles: ['worker'] },
      'session-other': { roles: ['qc_reviewer'] },
    },
    auto_grants: [],
    ...over,
  }
}

function sessionFixture(sessionId: string, over: Partial<SessionInfo> = {}): SessionInfo {
  return {
    sessionId,
    title: `标题 ${sessionId}`,
    displayTitle: `显示 ${sessionId}`,
    cwd: '/workspace',
    running: false,
    blank: false,
    agentAvailable: true,
    updatedAt: 1000,
    in_workspace: true,
    ...over,
  }
}

function autoGrant(over: Partial<AclAutoGrant> = {}): AclAutoGrant {
  return {
    session_id: 'session-other',
    capabilities: ['content.write'],
    scope: 'owner:self',
    reason: '审批通过',
    granted_at: '2026-01-01T00:00:00.000Z',
    ...over,
  }
}

/* ------------------------------------------------------------------ */
/* mode options                                                        */
/* ------------------------------------------------------------------ */

describe('ACL mode options', () => {
  it('offers open / role_based / strict with the user-facing labels', () => {
    expect(ACL_MODE_OPTIONS.map((option) => option.id)).toEqual(['open', 'role_based', 'strict'])
    expect(ACL_MODE_OPTIONS.map((option) => option.label)).toEqual([
      '开放协作 · 会话可直接写入',
      '角色管控 · 按会话角色授权',
      '严格模式 · 写入需审批/票据',
    ])
    for (const option of ACL_MODE_OPTIONS) {
      expect(option.description.length).toBeGreaterThan(8)
    }
  })

  it('maps mode ids to labels and toast text', () => {
    expect(modeLabel('open')).toBe('开放协作')
    expect(modeLabel('role_based')).toBe('角色管控')
    expect(modeLabel('strict')).toBe('严格模式')
    expect(modeLabel(null)).toBe('角色管控')
    expect(modeToast('strict')).toBe('已切换为严格模式')
    expect(modeToast('open')).toBe('已切换为开放协作')
  })
})

/* ------------------------------------------------------------------ */
/* role selection                                                      */
/* ------------------------------------------------------------------ */

describe('role options and defaults', () => {
  it('defaults to worker when defined, otherwise the first role', () => {
    expect(defaultRoleName(rolesFixture())).toBe('worker')
    const withoutWorker: RolesConfig = {
      schema_version: 1,
      roles: {
        qc_reviewer: { grants: [] },
        observer: { grants: [] },
      },
    }
    expect(defaultRoleName(withoutWorker)).toBe('qc_reviewer')
    expect(defaultRoleName({ schema_version: 1, roles: {} })).toBe('')
    expect(defaultRoleName(null)).toBe('')
  })

  it('keeps a valid user selection and falls back when it disappears', () => {
    const roles = rolesFixture()
    expect(resolveRoleSelection(roles, 'qc_reviewer')).toBe('qc_reviewer')
    expect(resolveRoleSelection(roles, 'observer')).toBe('observer')
    expect(resolveRoleSelection(roles, 'gone')).toBe('worker')
    expect(resolveRoleSelection(roles, undefined)).toBe('worker')
  })

  it('builds select labels with titles and falls back to the bare role name', () => {
    const roles = rolesFixture()
    const options = roleOptions(roles)
    expect(options.map((option) => option.name)).toEqual([
      'pipeline_controller',
      'qc_reviewer',
      'worker',
      'observer',
    ])
    expect(options.find((option) => option.name === 'worker')?.label).toBe('worker · 节点执行者')
    expect(options.find((option) => option.name === 'observer')?.label).toBe('observer')
    expect(options.find((option) => option.name === 'worker')?.description).toBe('')
    expect(roleChipLabel(roles, 'worker')).toBe('worker · 节点执行者')
    expect(roleChipLabel(roles, 'custom')).toBe('custom')
  })
})

/* ------------------------------------------------------------------ */
/* explicit grants                                                     */
/* ------------------------------------------------------------------ */

describe('explicit role grants', () => {
  it('unions existing roles with the selected role and preserves order', () => {
    expect(mergeGrantRoles([], 'worker')).toEqual(['worker'])
    expect(mergeGrantRoles(['worker'], 'worker')).toEqual(['worker'])
    expect(mergeGrantRoles(['worker'], 'qc_reviewer')).toEqual(['worker', 'qc_reviewer'])
    expect(mergeGrantRoles(['worker', 'qc_reviewer'], 'worker')).toEqual(['worker', 'qc_reviewer'])
    expect(mergeGrantRoles(null, '')).toEqual([])
  })

  it('labels the grant button based on existing bindings', () => {
    expect(grantButtonLabel([], '')).toBe('授予')
    expect(grantButtonLabel([], 'worker')).toBe('授予')
    expect(grantButtonLabel(['worker'], 'worker')).toBe('已绑定')
    expect(grantButtonLabel(['worker'], 'qc_reviewer')).toBe('添加角色')
    expect(grantButtonLabel(['worker', 'qc_reviewer'], 'observer')).toBe('添加角色')
  })

  it('reads explicit roles defensively from the ACL', () => {
    const acl = aclFixture()
    expect(explicitRolesOf(acl, 'session-current')).toEqual(['worker'])
    expect(explicitRolesOf(acl, 'unknown')).toEqual([])
    expect(explicitRolesOf(null, 'session-current')).toEqual([])
    expect(explicitRolesOf({ ...acl, sessions: { s: { roles: ['worker', 'worker', '  ', 'observer'] } } }, 's')).toEqual([
      'worker',
      'observer',
    ])
  })
})

/* ------------------------------------------------------------------ */
/* auto grants                                                         */
/* ------------------------------------------------------------------ */

describe('auto grants', () => {
  it('merges auto-granted capabilities and scopes per session', () => {
    const grants: AclAutoGrant[] = [
      autoGrant({ session_id: 'session-other', capabilities: ['content.write'], scope: 'owner:self' }),
      autoGrant({ session_id: 'session-other', capabilities: ['content.write', 'review.write'], scope: 'owner:self' }),
      autoGrant({ session_id: 'session-other', capabilities: ['layout.write'], scope: 'nodes:a,b' }),
      autoGrant({ session_id: 'session-current', capabilities: ['read'], scope: '*' }),
    ]
    const acl = aclFixture()
    const summary = sessionPermissions(acl, grants, 'session-other')
    expect(summary.explicitRoles).toEqual(['qc_reviewer'])
    expect(summary.autoGrants).toHaveLength(3)
    expect(summary.autoCapabilities).toEqual(['content.write', 'review.write', 'layout.write'])
    expect(summary.autoScopes).toEqual(['owner:self', 'nodes:a,b'])
    expect(autoGrantsForSession(grants, 'session-current')).toHaveLength(1)
    expect(autoGrantsForSession(grants, 'missing')).toEqual([])
    expect(autoGrantsForSession(null, 'session-other')).toEqual([])
  })

  it('labels auto grants with localized capability names and scope', () => {
    const grant = autoGrant({ capabilities: ['content.write', 'review.write'], scope: 'owner:self' })
    expect(autoGrantLabel(grant)).toBe('自动：内容修改、评审写入 @ owner:self')
    expect(autoGrantLabel(autoGrant({ capabilities: [], scope: '' }))).toBe('自动：无能力 @ *')
  })
})

/* ------------------------------------------------------------------ */
/* session ordering & labels                                           */
/* ------------------------------------------------------------------ */

describe('session ordering and labels', () => {
  it('puts the current session first, then running sessions, then most recent', () => {
    const sessions = [
      sessionFixture('old', { updatedAt: 10 }),
      sessionFixture('running-old', { running: true, updatedAt: 20 }),
      sessionFixture('running-new', { running: true, updatedAt: 30 }),
      sessionFixture('current', { updatedAt: 5 }),
      sessionFixture('recent', { updatedAt: 40 }),
    ]
    const ordered = orderSessions(sessions, 'current')
    expect(ordered.map((session) => session.sessionId)).toEqual([
      'current',
      'running-new',
      'running-old',
      'recent',
      'old',
    ])
    expect(isCurrentSession(ordered[0], 'current')).toBe(true)
    expect(isCurrentSession(ordered[2], 'current')).toBe(false)
  })

  it('adds the current session when the host list does not include it yet', () => {
    const ordered = orderSessions([sessionFixture('other')], 'brand-new')
    expect(ordered.map((session) => session.sessionId)).toEqual(['brand-new', 'other'])
    expect(ordered[0]?.title).toBe('当前会话')
    expect(isCurrentSession(ordered[0], 'brand-new')).toBe(true)
  })

  it('falls back to the session id when no title is available', () => {
    const bare = sessionFixture('abcdefghijklmnopqrstuvwxyz', { title: '', displayTitle: '' })
    expect(sessionDisplayTitle(bare)).toContain('…')
    expect(sessionTitleFor([sessionFixture('abc')], 'abc')).toBe('显示 abc')
    expect(sessionTitleFor([], 'abc')).toBe('会话 abc')
  })
})

/* ------------------------------------------------------------------ */
/* automation rules                                                    */
/* ------------------------------------------------------------------ */

describe('automation toggles', () => {
  const automation: AutomationConfig = {
    auto_advance: true,
    rules: [
      { on: "status == 'failed'", notify: ['session-a', 'session-b'] },
      { on: "status == 'done'", notify: ['session-a'] },
    ] as AutomationConfig['rules'],
  }

  it('treats missing auto_advance as enabled', () => {
    expect(autoAdvanceEnabled({})).toBe(true)
    expect(autoAdvanceEnabled({ auto_advance: true })).toBe(true)
    expect(autoAdvanceEnabled({ auto_advance: false })).toBe(false)
    expect(autoAdvanceEnabled(null)).toBe(true)
    expect(autoAdvanceEnabled(undefined)).toBe(true)
  })

  it('toggles auto_advance while preserving rules and rule enabled flags', () => {
    const withEnabled = {
      auto_advance: true,
      rules: [
        { on: "status == 'failed'", notify: ['a'], enabled: false },
        { on: "status == 'done'", notify: ['b'], enabled: true },
      ],
    } as AutomationConfig
    const next = automationWithAutoAdvance(withEnabled, false) as {
      auto_advance?: boolean
      rules?: Array<{ on: string; enabled?: boolean }>
    }
    expect(next.auto_advance).toBe(false)
    expect(next.rules).toHaveLength(2)
    expect(next.rules?.[0]?.enabled).toBe(false)
    expect(next.rules?.[1]?.enabled).toBe(true)
    expect(automationWithAutoAdvance(null, true)).toEqual({ auto_advance: true })
  })

  it('maps rule enabled toggles: undefined/true are on, false is off', () => {
    expect(ruleEnabled({})).toBe(true)
    expect(ruleEnabled({ enabled: true })).toBe(true)
    expect(ruleEnabled({ enabled: false })).toBe(false)

    const toggled = toggleAutomationRule(automation.rules, 0)
    expect(toggled.enabled).toBe(false)
    expect(toggled.rules[0]).toMatchObject({ on: "status == 'failed'", enabled: false })
    expect(toggled.rules[1]).toEqual({ on: "status == 'done'", notify: ['session-a'] })

    const reEnabled = toggleAutomationRule(toggled.rules, 0)
    expect(reEnabled.enabled).toBe(true)
    expect(reEnabled.rules[0]?.enabled).toBe(true)

    const forced = toggleAutomationRule(automation.rules, 1, false)
    expect(forced.enabled).toBe(false)
    expect(forced.rules[1]).toMatchObject({ on: "status == 'done'", enabled: false })
    expect(forced.rules[0]).toEqual({ on: "status == 'failed'", notify: ['session-a', 'session-b'] })
  })

  it('returns the full set_automation payload with the rule flag changed', () => {
    const result = automationWithRuleEnabled(automation, 1)
    expect(result.enabled).toBe(false)
    const payload = result.automation as {
      auto_advance?: boolean
      rules?: Array<{ on: string; notify: string[]; enabled?: boolean }>
    }
    expect(payload.auto_advance).toBe(true)
    expect(payload.rules?.[0]).toEqual({ on: "status == 'failed'", notify: ['session-a', 'session-b'] })
    expect(payload.rules?.[1]).toMatchObject({ on: "status == 'done'", enabled: false })
  })

  it('handles missing rules and exposes the view helper', () => {
    expect(toggleAutomationRule(undefined, 0)).toEqual({ rules: [], enabled: false })
    expect(automationWithRuleEnabled(null, 0).automation).toEqual({ rules: [] })
    const view = asAutomationView(automation)
    expect(view?.rules).toHaveLength(2)
    expect(asAutomationView(null)).toBeNull()
    expect(ruleToggleToast({ on: "status == 'failed'" }, false)).toBe("已暂停自动化规则：status == 'failed'")
    expect(ruleToggleToast({ on: "status == 'done'" }, true)).toBe("已启用自动化规则：status == 'done'")
  })
})


describe('allow_claim_unassigned policy helper', () => {
  const base = (over: Record<string, unknown> = {}): AclConfig =>
    ({ schema_version: 1, mode: 'role_based', sessions: {}, auto_grants: [], ...over }) as AclConfig

  it('defaults true in role_based and false in other modes, explicit boolean wins', () => {
    expect(allowClaimUnassigned(base())).toBe(true)
    expect(allowClaimUnassigned(base({ mode: 'open' }))).toBe(false)
    expect(allowClaimUnassigned(base({ mode: 'strict' }))).toBe(false)
    expect(allowClaimUnassigned(base({ allow_claim_unassigned: false }))).toBe(false)
    expect(allowClaimUnassigned(base({ mode: 'strict', allow_claim_unassigned: true }))).toBe(true)
    expect(allowClaimUnassigned(null)).toBe(false)
  })

  it('explains whether the current value is explicit or mode-derived', () => {
    expect(allowClaimUnassignedHint(base())).toContain('角色管控模式默认开启')
    expect(allowClaimUnassignedHint(base({ allow_claim_unassigned: false }))).toContain('显式配置')
    expect(allowClaimUnassignedHint(base({ mode: 'strict' }))).toContain('当前模式默认关闭')
    expect(allowClaimUnassignedHint(null)).toContain('允许普通工作区会话')
  })
})
