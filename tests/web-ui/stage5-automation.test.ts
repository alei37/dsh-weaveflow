/**
 * Stage 5.2 — visual automation-rule builder (`automation-presets.ts`,
 * `AutomationRulesEditor.tsx` and the settings-modal integration).
 *
 * Three layers:
 * 1. pure helpers: presets, evaluator-faithful validation, dedupe/cap/delete;
 * 2. behaviour against the real core evaluator: every preset expression must
 *    actually fire through `WorkspaceStore` (and `||` must not);
 * 3. server-render smoke test of the settings modal (no jsdom): the
 *    「添加规则」 trigger, the three preset labels and a delete button render.
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type {
  AutomationConfig,
  AutomationRule,
  BoardSnapshot,
  GroupLayout,
  NodeSummary,
  SessionInfo,
} from '@dsh-weaveflow/core/protocol'
import { WorkspaceStore } from '../../packages/core/src/index'
import {
  AUTOMATION_PRESETS,
  AUTOMATION_RULES_MAX,
  AUTOMATION_RULE_SYNTAX_HINT,
  appendRules,
  automationWithRules,
  buildRulesFromPreset,
  canonicalExpression,
  dedupeRules,
  isContradictoryExpression,
  isSupportedRuleExpression,
  normalizeNotify,
  parseStatusExpression,
  presetById,
  removeRule,
  ruleCountLabel,
  ruleExpressionHint,
  ruleKey,
  validatePresetDraft,
  validateRuleDraft,
} from '../../packages/web-ui/src/automation-presets'
import type { AutomationRuleWithEnabled } from '../../packages/web-ui/src/collab-settings'
import { CollabSettingsModal } from '../../packages/web-ui/src/CollabSettingsModal'
import type { CanvasStore } from '../../packages/web-ui/src/store'

/* ------------------------------------------------------------------ */
/* fixtures                                                            */
/* ------------------------------------------------------------------ */

const failedBlockedPreset = AUTOMATION_PRESETS[0]!
const readyPreset = AUTOMATION_PRESETS[1]!
const gatePreset = AUTOMATION_PRESETS[2]!

function rule(on: string, notify: string[], enabled?: boolean): AutomationRuleWithEnabled {
  const item: AutomationRuleWithEnabled = { on, notify }
  if (enabled !== undefined) item.enabled = enabled
  return item
}

/* ------------------------------------------------------------------ */
/* 1. presets                                                          */
/* ------------------------------------------------------------------ */

describe('AUTOMATION_PRESETS', () => {
  it('exposes exactly three one-click templates with evaluator-parseable expressions', () => {
    expect(AUTOMATION_PRESETS.map((item) => item.id)).toEqual([
      'failed-or-blocked',
      'ready',
      'gate-waiting-review',
    ])
    for (const preset of AUTOMATION_PRESETS) {
      expect(preset.exprs.length).toBeGreaterThanOrEqual(1)
      expect(preset.expression).toBe(preset.exprs[0])
      expect(preset.statuses.length).toBe(preset.exprs.length)
      for (const expression of preset.exprs) {
        expect(isSupportedRuleExpression(expression), `${preset.id}: ${expression}`).toBe(true)
      }
      expect(preset.hint.length).toBeGreaterThan(0)
      expect(preset.description.length).toBeGreaterThan(0)
    }
  })

  it('uses the exact evaluator syntax for each preset', () => {
    expect(failedBlockedPreset.exprs).toEqual(["status == 'failed'", "status == 'blocked'"])
    expect(failedBlockedPreset.multiRule).toBe(true)
    expect(readyPreset.exprs).toEqual(["status == 'ready'"])
    expect(readyPreset.multiRule).toBe(false)
    expect(gatePreset.exprs).toEqual(["status == 'waiting_review'"])
    expect(gatePreset.hint).toContain('审批门')
  })

  it('preset 1 expands to two rules because the evaluator has no OR', () => {
    expect(isSupportedRuleExpression("status == 'failed' || status == 'blocked'")).toBe(false)
    expect(failedBlockedPreset.hint).toContain('不支持 ||')
    expect(failedBlockedPreset.hint).toContain('2 条规则')
    const rules = buildRulesFromPreset(failedBlockedPreset, ['session-a'])
    expect(rules.map((item) => item.on)).toEqual(["status == 'failed'", "status == 'blocked'"])
    expect(rules).toHaveLength(2)
  })

  it('looks presets up by id', () => {
    expect(presetById('ready')?.label).toBe(readyPreset.label)
    expect(presetById('custom')).toBeUndefined()
    expect(presetById(null)).toBeUndefined()
  })
})

/* ------------------------------------------------------------------ */
/* 2. expression parsing / validation                                   */
/* ------------------------------------------------------------------ */

describe('status expression parsing (mirrors core evaluateStatusExpr)', () => {
  it('accepts every syntax the evaluator accepts', () => {
    expect(parseStatusExpression("status == 'done'")).toEqual([{ op: '==', status: 'done' }])
    expect(parseStatusExpression('status != "done"')).toEqual([{ op: '!=', status: 'done' }])
    expect(parseStatusExpression('status==failed')).toEqual([{ op: '==', status: 'failed' }])
    expect(parseStatusExpression("status == 'failed' && status != 'done'")).toEqual([
      { op: '==', status: 'failed' },
      { op: '!=', status: 'done' },
    ])
  })

  it('rejects syntax the evaluator cannot parse', () => {
    for (const expression of [
      '',
      '   ',
      "status = 'failed'",
      'status',
      "kind == 'gate'",
      "status == 'failed' || status == 'blocked'",
      "status == 'failed' &&",
      "status == 'failed' and status == 'blocked'",
      "(status == 'failed')",
      'status == true',
    ]) {
      expect(isSupportedRuleExpression(expression), JSON.stringify(expression)).toBe(false)
      expect(parseStatusExpression(expression)).toBeNull()
    }
  })

  it('rejects unknown status names that could never match', () => {
    expect(isSupportedRuleExpression("status == 'bogus'")).toBe(false)
    expect(isSupportedRuleExpression("status == 'faild'")).toBe(false)
  })

  it('canonicalizes equivalent expressions', () => {
    expect(canonicalExpression("status=='failed'")).toBe("status == 'failed'")
    expect(canonicalExpression('status == "failed"')).toBe("status == 'failed'")
    expect(canonicalExpression("  status   !=   'done'  ")).toBe("status != 'done'")
    expect(canonicalExpression('not an expression')).toBe('not an expression')
  })

  it('detects contradictory expressions (one node has one status)', () => {
    expect(isContradictoryExpression("status == 'failed' && status == 'blocked'")).toBe(true)
    expect(isContradictoryExpression("status == 'done' && status != 'done'")).toBe(true)
    expect(isContradictoryExpression("status == 'failed' && status != 'done'")).toBe(false)
    expect(isContradictoryExpression("status != 'done' && status != 'failed'")).toBe(false)
    expect(isContradictoryExpression("status == 'failed'")).toBe(false)
    expect(isContradictoryExpression('nonsense')).toBe(false)
  })
})

/* ------------------------------------------------------------------ */
/* 3. buildRulesFromPreset                                             */
/* ------------------------------------------------------------------ */

describe('buildRulesFromPreset', () => {
  it('builds one rule per expression with deduped, trimmed session ids', () => {
    expect(buildRulesFromPreset(readyPreset, ['s1', ' s2 ', 's1', ''])).toEqual([
      { on: "status == 'ready'", notify: ['s1', 's2'] },
    ])
    expect(buildRulesFromPreset(failedBlockedPreset, ['s1'])).toEqual([
      { on: "status == 'failed'", notify: ['s1'] },
      { on: "status == 'blocked'", notify: ['s1'] },
    ])
  })

  it('marks generated rules paused when enabled is false', () => {
    const rules = buildRulesFromPreset(failedBlockedPreset, ['s1'], { enabled: false })
    expect(rules).toHaveLength(2)
    for (const item of rules) expect(item.enabled).toBe(false)
    expect(buildRulesFromPreset(readyPreset, ['s1'], { enabled: true })[0]!.enabled).toBeUndefined()
  })

  it('returns no rules when there is no target session', () => {
    expect(buildRulesFromPreset(readyPreset, [])).toEqual([])
    expect(buildRulesFromPreset(readyPreset, ['', '   '])).toEqual([])
  })
})

/* ------------------------------------------------------------------ */
/* 4. validateRuleDraft                                               */
/* ------------------------------------------------------------------ */

describe('validateRuleDraft', () => {
  it('requires a non-empty expression', () => {
    const result = validateRuleDraft({ expression: '  ', notify: ['s1'] })
    expect(result.ok).toBe(false)
    expect(result.errors.map((item) => item.code)).toEqual(['EMPTY_EXPRESSION'])
    expect(result.errors[0]!.message).toContain('请填写规则表达式')
    expect(result.rule).toBeUndefined()
  })

  it('explains unsupported syntax and points at && / no ||', () => {
    const result = validateRuleDraft({
      expression: "status == 'failed' || status == 'blocked'",
      notify: ['s1'],
    })
    expect(result.ok).toBe(false)
    expect(result.errors[0]!.code).toBe('INVALID_EXPRESSION')
    expect(result.errors[0]!.message).toContain('不支持 ||')
    expect(result.errors[0]!.message).toContain('&&')
  })

  it('rejects contradictory && combinations', () => {
    const result = validateRuleDraft({
      expression: "status == 'failed' && status == 'blocked'",
      notify: ['s1'],
    })
    expect(result.ok).toBe(false)
    expect(result.errors[0]!.code).toBe('IMPOSSIBLE_EXPRESSION')
    expect(result.errors[0]!.message).toContain('多条规则')
  })

  it('requires at least one notify session', () => {
    const result = validateRuleDraft({ expression: "status == 'failed'", notify: [] })
    expect(result.ok).toBe(false)
    expect(result.errors[0]!.code).toBe('NO_NOTIFY')
  })

  it('dedupes identical (expression + notify) rules, ignoring whitespace/quotes/order', () => {
    const existing = [rule("status=='failed'", ['s2', 's1'])]
    for (const draft of [
      { expression: "status == 'failed'", notify: ['s1', 's2'] },
      { expression: 'status=="failed"', notify: ['s2', 's1'] },
    ]) {
      const result = validateRuleDraft(draft, { existing })
      expect(result.ok).toBe(false)
      expect(result.errors.map((item) => item.code)).toEqual(['DUPLICATE_RULE'])
      expect(result.errors[0]!.message).toContain('已存在相同表达式与通知会话的规则')
    }
  })

  it('allows the same expression with a different notify list', () => {
    const existing = [rule("status == 'failed'", ['s1'])]
    const result = validateRuleDraft(
      { expression: "status == 'failed'", notify: ['s2'] },
      { existing },
    )
    expect(result.ok).toBe(true)
    expect(result.rule).toEqual({ on: "status == 'failed'", notify: ['s2'] })
  })

  it('normalizes the stored rule and preserves the disabled flag', () => {
    const result = validateRuleDraft(
      { expression: "  status == 'ready'  ", notify: [' s1 ', 's1'], enabled: false },
      {},
    )
    expect(result.ok).toBe(true)
    expect(result.rule).toEqual({ on: "status == 'ready'", notify: ['s1'], enabled: false })
  })

  it('enforces the total rule cap with a clear message', () => {
    const existing = Array.from({ length: AUTOMATION_RULES_MAX }, (_, index) =>
      rule("status == 'ready'", [`s${index}`]),
    )
    const result = validateRuleDraft({ expression: "status == 'failed'", notify: ['s1'] }, { existing })
    expect(result.ok).toBe(false)
    expect(result.errors.map((item) => item.code)).toEqual(['RULE_LIMIT'])
    expect(result.errors[0]!.message).toContain(`最多支持 ${AUTOMATION_RULES_MAX} 条自动化规则`)
  })

  it('accounts for multi-rule presets in the cap (incomingCount)', () => {
    const existing = Array.from({ length: AUTOMATION_RULES_MAX - 1 }, (_, index) =>
      rule("status == 'ready'", [`s${index}`]),
    )
    const result = validateRuleDraft(
      { expression: "status == 'failed'", notify: ['s1'] },
      { existing, incomingCount: 2 },
    )
    expect(result.ok).toBe(false)
    expect(result.errors[0]!.code).toBe('RULE_LIMIT')
    expect(result.errors[0]!.message).toContain('本次需要新增 2 条')
  })
})

/* ------------------------------------------------------------------ */
/* 5. validatePresetDraft                                             */
/* ------------------------------------------------------------------ */

describe('validatePresetDraft', () => {
  it('requires a notify session', () => {
    const result = validatePresetDraft(readyPreset, [])
    expect(result.ok).toBe(false)
    expect(result.errors[0]!.code).toBe('NO_NOTIFY')
    expect(result.rules).toEqual([])
  })

  it('generates both rules for preset 1', () => {
    const result = validatePresetDraft(failedBlockedPreset, ['s1', 's2'], { enabled: true })
    expect(result.ok).toBe(true)
    expect(result.rules.map((item) => item.on)).toEqual([
      "status == 'failed'",
      "status == 'blocked'",
    ])
    for (const item of result.rules) expect(item.notify).toEqual(['s1', 's2'])
  })

  it('reports duplicates when every generated rule already exists', () => {
    const existing = buildRulesFromPreset(failedBlockedPreset, ['s1'])
    const result = validatePresetDraft(failedBlockedPreset, ['s1'], { existing })
    expect(result.ok).toBe(false)
    expect(result.errors[0]!.code).toBe('DUPLICATE_RULE')
  })

  it('allows partial duplicates and counts only the new rules against the cap', () => {
    const existing = [rule("status == 'failed'", ['s1'])]
    const result = validatePresetDraft(failedBlockedPreset, ['s1'], { existing })
    expect(result.ok).toBe(true)
    expect(result.rules).toHaveLength(2)
    expect(appendRules(existing, result.rules).added).toBe(1)
  })

  it('rejects the preset when the two rules would exceed the cap', () => {
    const existing = Array.from({ length: AUTOMATION_RULES_MAX - 1 }, (_, index) =>
      rule("status == 'ready'", [`s${index}`]),
    )
    const result = validatePresetDraft(failedBlockedPreset, ['s1'], { existing })
    expect(result.ok).toBe(false)
    expect(result.errors[0]!.code).toBe('RULE_LIMIT')
    expect(result.errors[0]!.message).toContain('本次需要新增 2 条')
  })
})

/* ------------------------------------------------------------------ */
/* 6. dedupe / append / delete                                        */
/* ------------------------------------------------------------------ */

describe('dedupeRules / appendRules / removeRule', () => {
  it('dedupes semantically identical rules, keeping the first', () => {
    const input = [
      rule("status=='failed'", ['s2', 's1'], false),
      rule("status == 'failed'", ['s1', 's2'], true),
      rule("status == 'failed'", ['s1']),
      rule("status == 'ready'", ['s1']),
    ]
    const result = dedupeRules(input)
    expect(result).toHaveLength(3)
    expect(result[0]!.enabled).toBe(false)
    expect(result[0]!.notify).toEqual(['s2', 's1'])
    expect(result[1]!.notify).toEqual(['s1'])
    expect(result[2]!.on).toBe("status == 'ready'")
  })

  it('skips malformed rules defensively', () => {
    const input = [null, { on: '', notify: ['s1'] }, { on: "status == 'ready'", notify: [] }, rule("status == 'ready'", ['s1'])] as unknown as AutomationRuleWithEnabled[]
    expect(dedupeRules(input)).toHaveLength(1)
  })

  it('appends rules without mutating the inputs', () => {
    const existing = [rule("status == 'failed'", ['s1'])]
    const incoming = [rule("status == 'ready'", ['s1']), rule("status == 'failed'", ['s1'])]
    const result = appendRules(existing, incoming, { max: 10 })
    expect(result.rules.map((item) => item.on)).toEqual([
      "status == 'failed'",
      "status == 'ready'",
    ])
    expect(result.added).toBe(1)
    expect(result.duplicates).toBe(1)
    expect(result.overflow).toBe(0)
    expect(result.capped).toBe(false)
    expect(existing).toHaveLength(1)
    expect(incoming).toHaveLength(2)
  })

  it('truncates at the cap and reports overflow', () => {
    const result = appendRules([], [rule("status == 'ready'", ['a']), rule("status == 'ready'", ['b'])], {
      max: 1,
    })
    expect(result.rules).toHaveLength(1)
    expect(result.added).toBe(1)
    expect(result.overflow).toBe(1)
    expect(result.capped).toBe(true)
  })

  it('counts invalid incoming rules and accepts null lists', () => {
    const invalid = [{ on: "status == 'ready'", notify: [''] }] as AutomationRuleWithEnabled[]
    expect(appendRules(null, invalid).invalid).toBe(1)
    expect(appendRules(null, []).rules).toEqual([])
    expect(appendRules(undefined, undefined).added).toBe(0)
  })

  it('deletes by index immutably and ignores out-of-range indexes', () => {
    const rules = [
      rule("status == 'failed'", ['s1']),
      rule("status == 'ready'", ['s1']),
      rule("status == 'blocked'", ['s1']),
    ]
    const removed = removeRule(rules, 1)
    expect(removed.map((item) => item.on)).toEqual([
      "status == 'failed'",
      "status == 'blocked'",
    ])
    expect(rules).toHaveLength(3)
    expect(removeRule(rules, 9)).toHaveLength(3)
    expect(removeRule(rules, 9)).not.toBe(rules)
    expect(removeRule(null, 0)).toEqual([])
    expect(removeRule([], -1)).toEqual([])
    expect(removeRule([rule("status == 'ready'", ['s1'])], 0)).toEqual([])
  })

  it('persists deletion through the same set_automation payload shape', () => {
    const automation: AutomationConfig = {
      auto_advance: false,
      rules: [
        { on: "status == 'failed'", notify: ['s1'] },
        { on: "status == 'ready'", notify: ['s1'], enabled: false },
      ],
    }
    const next = automationWithRules(automation, removeRule(automation.rules ?? [], 0))
    expect(next.auto_advance).toBe(false)
    expect(next.rules).toEqual([{ on: "status == 'ready'", notify: ['s1'], enabled: false }])
    expect(automation.rules).toHaveLength(2)
  })
})

/* ------------------------------------------------------------------ */
/* 7. persistence payload & hints                                     */
/* ------------------------------------------------------------------ */

describe('automationWithRules', () => {
  it('preserves auto_advance and replaces only rules', () => {
    const automation: AutomationConfig = { auto_advance: false }
    const next = automationWithRules(automation, buildRulesFromPreset(readyPreset, ['s1']))
    expect(next).toEqual({
      auto_advance: false,
      rules: [{ on: "status == 'ready'", notify: ['s1'] }],
    })
    expect(automation).toEqual({ auto_advance: false })
  })

  it('normalizes notify ids and keeps the enabled flag', () => {
    const next = automationWithRules(null, [
      { on: " status == 'failed' ", notify: [' s1 ', 's1'], enabled: false } as AutomationRule,
    ])
    expect(next).toEqual({
      rules: [{ on: "status == 'failed'", notify: ['s1'], enabled: false }],
    })
  })

  it('writes an empty list when every rule is deleted', () => {
    expect(automationWithRules({ auto_advance: true, rules: [] }, [])).toEqual({
      auto_advance: true,
      rules: [],
    })
  })
})

describe('ruleExpressionHint', () => {
  it('describes what a rule matches in Chinese', () => {
    expect(ruleExpressionHint("status == 'failed'")).toContain('失败（failed）')
    expect(ruleExpressionHint("status != 'done'")).toContain('≠ 完成（done）')
    expect(ruleExpressionHint("status == 'failed' && status != 'done'")).toContain('且')
  })

  it('explains the gate-only caveat for waiting_review', () => {
    const hint = ruleExpressionHint("status == 'waiting_review'")
    expect(hint).toContain('审批门')
    expect(hint).toContain('waiting_review')
  })

  it('explains unsupported syntax instead of guessing', () => {
    const hint = ruleExpressionHint("status == 'failed' || status == 'blocked'")
    expect(hint).toContain('无法解析')
    expect(hint).toContain('不支持 ||')
    expect(hint).toContain(AUTOMATION_RULE_SYNTAX_HINT)
  })

  it('reports empty and contradictory expressions', () => {
    expect(ruleExpressionHint('')).toContain('填写表达式')
    expect(ruleExpressionHint("status == 'failed' && status == 'blocked'")).toContain('永远不会命中')
  })

  it('formats the rule count label', () => {
    expect(ruleCountLabel(3, AUTOMATION_RULES_MAX)).toBe('规则 3/10')
    expect(ruleCountLabel(-1, AUTOMATION_RULES_MAX)).toBe('规则 0/10')
  })
})

/* ------------------------------------------------------------------ */
/* 8. behaviour against the real core evaluator                        */
/* ------------------------------------------------------------------ */

const HUMAN = { kind: 'human' as const, name: 'tester' }

describe('preset expressions fire through WorkspaceStore automation', () => {
  let root: string
  let store: WorkspaceStore
  let notifications: { sessionId: string; text: string }[]

  beforeEach(async () => {
    root = await fsp.mkdtemp(path.join(os.tmpdir(), 'weaveflow-stage5-automation-'))
    notifications = []
    store = new WorkspaceStore({
      root,
      notifySession: (sessionId, text) => {
        notifications.push({ sessionId, text })
      },
    })
  })

  afterEach(async () => {
    await store.close()
    await fsp.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 })
  })

  async function createBoard(title: string): Promise<string> {
    const result = await store.createBoard({ title }, HUMAN)
    expect(result.ok).toBe(true)
    return result.board!.id
  }

  function textsFor(sessionId: string): string[] {
    return notifications.filter((item) => item.sessionId === sessionId).map((item) => item.text)
  }

  it('preset 1 fires for both failed and blocked nodes', async () => {
    const boardId = await createBoard('预设一')
    await store.patch(
      boardId,
      [
        { op: 'add_node', node: { id: 'a', title: 'A' } },
        { op: 'add_node', node: { id: 'b', title: 'B' } },
        {
          op: 'set_automation',
          automation: { rules: buildRulesFromPreset(failedBlockedPreset, ['sess-oncall']) },
        },
      ],
      { actor: HUMAN },
    )
    await store.patch(boardId, [{ op: 'update_node', node_id: 'a', patch: { status: 'failed' } }], {
      actor: HUMAN,
    })
    expect(textsFor('sess-oncall').some((text) => text.includes('failed'))).toBe(true)

    await store.patch(boardId, [{ op: 'update_node', node_id: 'b', patch: { status: 'blocked' } }], {
      actor: HUMAN,
    })
    expect(textsFor('sess-oncall').some((text) => text.includes('blocked'))).toBe(true)
    expect(textsFor('sess-oncall')).toHaveLength(2)
  })

  it('a single || expression never fires (the core evaluator has no OR)', async () => {
    const boardId = await createBoard('无 OR')
    await store.patch(
      boardId,
      [
        { op: 'add_node', node: { id: 'c', title: 'C' } },
        {
          op: 'set_automation',
          automation: {
            rules: [{ on: "status == 'failed' || status == 'blocked'", notify: ['sess-or'] }],
          },
        },
      ],
      { actor: HUMAN },
    )
    await store.patch(boardId, [{ op: 'update_node', node_id: 'c', patch: { status: 'blocked' } }], {
      actor: HUMAN,
    })
    await store.patch(boardId, [{ op: 'update_node', node_id: 'c', patch: { status: 'failed' } }], {
      actor: HUMAN,
    })
    expect(textsFor('sess-or')).toEqual([])
  })

  it('the waiting_review preset fires when a gate auto-advances', async () => {
    const boardId = await createBoard('审批门')
    await store.patch(
      boardId,
      [
        { op: 'add_node', node: { id: 'a', title: 'A' } },
        { op: 'add_node', node: { id: 'gate', title: '验收门', kind: 'gate', status: 'pending' } },
        { op: 'add_edge', edge: { from: 'a', to: 'gate' } },
        {
          op: 'set_automation',
          automation: { rules: buildRulesFromPreset(gatePreset, ['sess-review']) },
        },
      ],
      { actor: HUMAN },
    )
    await store.patch(boardId, [{ op: 'update_node', node_id: 'a', patch: { status: 'done' } }], {
      actor: HUMAN,
    })
    // Automation evaluates rules before readiness in the same pass, so the gate
    // becomes waiting_review first; the next automation pass notifies.
    const advanced = await store.getSnapshot(boardId, HUMAN)
    expect(advanced.nodes.find((node) => node.id === 'gate')!.status).toBe('waiting_review')
    await store.patch(
      boardId,
      [{ op: 'update_node', node_id: 'gate', patch: { summary: '等待验收' } }],
      { actor: HUMAN },
    )
    const fired = textsFor('sess-review')
    expect(fired.length).toBeGreaterThanOrEqual(1)
    expect(fired.some((text) => text.includes('waiting_review'))).toBe(true)
    expect(fired.some((text) => text.includes('验收门'))).toBe(true)
  })

  it('rules created as paused are persisted but do not fire', async () => {
    const boardId = await createBoard('暂停规则')
    await store.patch(
      boardId,
      [
        { op: 'add_node', node: { id: 'd', title: 'D' } },
        {
          op: 'set_automation',
          automation: {
            rules: buildRulesFromPreset(failedBlockedPreset, ['sess-off'], { enabled: false }),
          },
        },
      ],
      { actor: HUMAN },
    )
    const snapshot = await store.getSnapshot(boardId, HUMAN)
    expect(snapshot.graph.automation?.rules).toHaveLength(2)
    for (const item of snapshot.graph.automation?.rules ?? []) expect(item.enabled).toBe(false)
    await store.patch(boardId, [{ op: 'update_node', node_id: 'd', patch: { status: 'failed' } }], {
      actor: HUMAN,
    })
    expect(textsFor('sess-off')).toEqual([])
  })
})

/* ------------------------------------------------------------------ */
/* 9. SSR smoke test of the settings modal                            */
/* ------------------------------------------------------------------ */

function nodeSummary(id: string, over: Partial<NodeSummary> = {}): NodeSummary {
  return {
    id,
    kind: 'step',
    title: id,
    status: 'pending',
    summary: '',
    tags: [],
    owner_session: null,
    owner_role: null,
    blocker_reason: null,
    next_action: null,
    source: `nodes/${id}.md`,
    source_exists: true,
    internal: false,
    degraded: false,
    issues: [],
    outputs: [],
    cover: null,
    group_id: null,
    frozen: false,
    frozen_by: null,
    notes_count: 0,
    pending_proposals: 0,
    has_directives: false,
    ...over,
  }
}

function snapshotWith(automation: AutomationConfig | undefined): BoardSnapshot {
  const nodes = [
    nodeSummary('a', { title: 'Step A', status: 'running' }),
    nodeSummary('gate', { title: 'Gate', kind: 'gate', status: 'waiting_review' }),
  ]
  const groups: GroupLayout[] = []
  return {
    workspaceKey: '/ws',
    board: { id: 'board-1', title: 'Board', path: 'workflows/board-1/BOARD.md', pinned: false, archived: false },
    rev: 3,
    paused: false,
    graph: {
      schema_version: 1,
      board_id: 'board-1',
      paused: false,
      nodes: nodes.map((node) => ({ id: node.id, kind: node.kind, title: node.title })),
      edges: [{ id: 'e1', from: 'a', to: 'gate', edge_type: 'normal' }],
      ...(automation ? { automation } : {}),
    },
    graph_error: null,
    nodes,
    edges: [{ id: 'e1', from: 'a', to: 'gate', edge_type: 'normal' }],
    layout: {
      schema_version: 1,
      rev: 1,
      groups,
      nodes: {
        a: { x: 0, y: 0, width: 280, height: 138 },
        gate: { x: 320, y: 0, width: 280, height: 138 },
      },
      notes: [],
    },
    proposals: [],
    previews: [],
    alerts: [],
    acl_mode: 'open',
    board_links: {},
    my_roles: [],
    my_capabilities: ['read', 'topology.write'],
    server_time: 1,
  }
}

function fakeStore(): CanvasStore {
  return {
    patch: async () => ({ ok: true, applied: true, board_id: 'board-1' }),
  } as unknown as CanvasStore
}

function renderModal(automation?: AutomationConfig): string {
  return renderToStaticMarkup(
    React.createElement(CollabSettingsModal, {
      store: fakeStore(),
      snapshot: snapshotWith(automation),
      sessionId: 'session-1',
      workspaceKey: '/ws',
      onClose: () => {},
    }),
  )
}

describe('CollabSettingsModal SSR (automation rule builder)', () => {
  it('renders the add-rule trigger, the three preset labels and a delete button', () => {
    const html = renderModal({
      auto_advance: true,
      rules: [{ on: "status == 'failed'", notify: ['session-1'] }],
    })
    expect(html).toContain('自动化规则')
    expect(html).toContain('添加规则')
    expect(html).toContain('快捷添加')
    for (const preset of AUTOMATION_PRESETS) expect(html).toContain(preset.label)
    expect(html).toContain(`规则 1/${AUTOMATION_RULES_MAX}`)
    expect(html).toContain("status == &#x27;failed&#x27;")
    expect(html).toContain('cc-rule-delete')
    expect(html).toContain('删除规则')
    // The enable/disable switch from the previous version is still there.
    expect(html).toContain('启用规则')
    // The 400–650px sidebar modal must not introduce a second overlay/modal.
    expect(html.match(/cc-settings-modal/g)?.length).toBe(1)
    expect(html.match(/cc-modal-backdrop/g)?.length).toBe(1)
  })

  it('renders without automation rules (empty state) and without a store interaction', () => {
    const html = renderModal(undefined)
    expect(html).toContain('自动化规则')
    expect(html).toContain('添加规则')
    expect(html).toContain(`规则 0/${AUTOMATION_RULES_MAX}`)
    expect(html).toContain('尚无自动化规则')
  })
})

/* ------------------------------------------------------------------ */
/* 10. notify normalization edge cases                                */
/* ------------------------------------------------------------------ */

describe('normalizeNotify', () => {
  it('trims, dedupes and drops non-strings', () => {
    expect(normalizeNotify([' s1 ', 's1', '', 7 as unknown as string, null as unknown as string])).toEqual([
      's1',
    ])
    expect(normalizeNotify(undefined)).toEqual([])
    expect(normalizeNotify('s1' as unknown as string[])).toEqual([])
  })

  it('builds a stable rule key independent of expression formatting', () => {
    expect(ruleKey({ on: "status=='failed'", notify: ['b', 'a'] })).toBe(
      ruleKey({ on: 'status == "failed"', notify: ['a', 'b'] }),
    )
    expect(ruleKey({ on: "status == 'failed'", notify: ['a'] })).not.toBe(
      ruleKey({ on: "status == 'failed'", notify: ['b'] }),
    )
    expect(ruleKey(null)).toBe('')
  })
})

/* keep the fixture helpers referenced (they document the sessions shape) */
const sessionFixture: SessionInfo = {
  sessionId: 'session-1',
  title: 'design',
  displayTitle: '设计会话',
  cwd: '/ws',
  running: true,
  blank: false,
  agentAvailable: true,
  updatedAt: 1,
  in_workspace: true,
}
void sessionFixture
void fs