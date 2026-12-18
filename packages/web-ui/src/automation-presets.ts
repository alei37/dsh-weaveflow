/**
 * Pure helpers for visually building `automation.rules` in the collaboration
 * settings modal: one-click presets, evaluator-faithful validation, dedupe,
 * rule-count cap, delete and human-readable expression hints.
 *
 * No React, DOM or Node builtins here — unit-tested from
 * tests/web-ui/stage5-automation.test.ts.
 *
 * ## Evaluator contract (must stay in sync with core)
 *
 * `evaluateStatusExpr(expr, status)` in packages/core/src/store.ts splits the
 * expression on `&&` and matches each term with
 *
 *     /^status\s*(==|!=)\s*(['"]?)([A-Za-z_]+)\2$/
 *
 * i.e. `expr := term ('&&' term)*` and every term is a single `status`
 * comparison. There is **no** `||`, parentheses, `!` or any other field, so
 * "failed OR blocked" cannot be one expression: preset 1 emits two rules.
 *
 * We are deliberately a little stricter than the evaluator: an unknown status
 * name is rejected at validation time because such a rule can never match.
 */
import type {
  AutomationConfig,
  AutomationRule,
  NodeStatus,
} from '@dsh-weaveflow/core/protocol'
import { isNodeStatus, statusLabel } from '@dsh-weaveflow/core/protocol'
import type { AutomationRuleWithEnabled } from './collab-settings'

/* ------------------------------------------------------------------ */
/* Constants                                                           */
/* ------------------------------------------------------------------ */

/** Hard cap for `automation.rules` managed from the settings modal. */
export const AUTOMATION_RULES_MAX = 10

/** One-line syntax hint reused by the form, error messages and hints. */
export const AUTOMATION_RULE_SYNTAX_HINT =
  "支持 status == 'failed'、status != 'done' 等单字段比较，多个条件用 && 连接（核心评估器不支持 ||、括号或其它字段）。"

/* ------------------------------------------------------------------ */
/* Presets                                                             */
/* ------------------------------------------------------------------ */

export type AutomationPresetId = 'failed-or-blocked' | 'ready' | 'gate-waiting-review'

export interface AutomationPreset {
  id: AutomationPresetId
  label: string
  /** Evaluator expression shown for the preset; `exprs` is the source of truth. */
  expression: string
  /** One evaluator expression per generated rule (single rule unless `multiRule`). */
  exprs: string[]
  /** Statuses this preset matches, in evaluation order. */
  statuses: NodeStatus[]
  /** True when the preset expands to more than one rule (no `||` support). */
  multiRule: boolean
  description: string
  /** Extra UI hint, e.g. the gate-only caveat or the two-rule caveat. */
  hint: string
}

export const AUTOMATION_PRESETS: readonly AutomationPreset[] = [
  {
    id: 'failed-or-blocked',
    label: '节点失败或被阻塞',
    expression: "status == 'failed'",
    exprs: ["status == 'failed'", "status == 'blocked'"],
    statuses: ['failed', 'blocked'],
    multiRule: true,
    description: '任意节点进入失败（failed）或被阻塞（blocked）时通知指定会话。',
    hint: '核心评估器不支持 ||，因此该预设会保存为 2 条规则：status == \'failed\' 与 status == \'blocked\'。',
  },
  {
    id: 'ready',
    label: '节点进入就绪',
    expression: "status == 'ready'",
    exprs: ["status == 'ready'"],
    statuses: ['ready'],
    multiRule: false,
    description: '任意节点进入就绪（ready）时通知指定会话。',
    hint: '自动推进把待办节点的前置全部完成（且未冻结）后，节点会进入 ready。',
  },
  {
    id: 'gate-waiting-review',
    label: '审批门待审核',
    expression: "status == 'waiting_review'",
    exprs: ["status == 'waiting_review'"],
    statuses: ['waiting_review'],
    multiRule: false,
    description: '审批门进入待审核（waiting_review）时通知指定会话。',
    hint: '评估器只按状态匹配、不区分节点类型；只有审批门（gate）会被自动推进到 waiting_review，因此该规则实际只命中审批门。',
  },
]

export function presetById(id: string | null | undefined): AutomationPreset | undefined {
  if (!id) return undefined
  return AUTOMATION_PRESETS.find((preset) => preset.id === id)
}

/* ------------------------------------------------------------------ */
/* Expression parsing (mirror of core evaluateStatusExpr)              */
/* ------------------------------------------------------------------ */

const STATUS_TERM_RE = /^status\s*(==|!=)\s*(['"]?)([A-Za-z_]+)\2$/

export interface StatusTerm {
  op: '==' | '!='
  status: NodeStatus
}

/**
 * Parse an expression exactly the way core does (`&&`-separated single-status
 * comparisons), plus a known-status check. Returns `null` for anything core
 * would not understand (or could never match).
 */
export function parseStatusExpression(expression: string): StatusTerm[] | null {
  if (typeof expression !== 'string') return null
  const trimmed = expression.trim()
  if (trimmed === '') return null
  const terms: StatusTerm[] = []
  for (const rawTerm of trimmed.split('&&')) {
    const match = STATUS_TERM_RE.exec(rawTerm.trim())
    if (!match) return null
    const status = match[3]
    if (!isNodeStatus(status)) return null
    terms.push({ op: match[1] as '==' | '!=', status })
  }
  return terms.length > 0 ? terms : null
}

export function isSupportedRuleExpression(expression: string): boolean {
  return parseStatusExpression(expression) !== null
}

/** Semantic duplicate detection: `status=='failed'` and `"status == 'failed'"` agree. */
export function canonicalExpression(expression: string): string {
  const terms = parseStatusExpression(expression)
  if (!terms) return typeof expression === 'string' ? expression.trim() : ''
  return terms.map((term) => `status ${term.op} '${term.status}'`).join(' && ')
}

/**
 * A single node only has one status, so `status == 'failed' && status ==
 * 'blocked'` can never fire. This catches users who try to write OR with `&&`.
 */
export function isContradictoryExpression(expression: string): boolean {
  const terms = parseStatusExpression(expression)
  if (!terms) return false
  const equalStatuses = new Set<string>()
  for (const term of terms) {
    if (term.op !== '==') continue
    if (equalStatuses.size > 0 && !equalStatuses.has(term.status)) return true
    equalStatuses.add(term.status)
  }
  if (equalStatuses.size > 0) {
    for (const term of terms) {
      if (term.op === '!=' && equalStatuses.has(term.status)) return true
    }
  }
  return false
}

/* ------------------------------------------------------------------ */
/* Validation                                                          */
/* ------------------------------------------------------------------ */

export type RuleDraftErrorCode =
  | 'EMPTY_EXPRESSION'
  | 'INVALID_EXPRESSION'
  | 'IMPOSSIBLE_EXPRESSION'
  | 'NO_NOTIFY'
  | 'DUPLICATE_RULE'
  | 'RULE_LIMIT'

export interface RuleDraftError {
  code: RuleDraftErrorCode
  message: string
}

export interface RuleDraft {
  expression: string
  notify: readonly string[]
  /** Omitted/true = active; false = saved paused. */
  enabled?: boolean
}

export interface RuleValidationOptions {
  /** Rules already on the board (duplicate detection + cap). */
  existing?: readonly AutomationRuleLike[]
  /** Total rule cap; defaults to AUTOMATION_RULES_MAX. */
  maxRules?: number
  /** How many rules the draft appends (presets may append 2); defaults to 1. */
  incomingCount?: number
}

export interface RuleDraftValidation {
  ok: boolean
  errors: RuleDraftError[]
  /** Normalized rule; only present when `ok`. */
  rule?: AutomationRuleWithEnabled
}

export interface PresetDraftValidation {
  ok: boolean
  errors: RuleDraftError[]
  /** Generated rules (also on failure, so the caller can show the expressions). */
  rules: AutomationRuleWithEnabled[]
}

function expressionError(expression: string): RuleDraftError | null {
  const trimmed = typeof expression === 'string' ? expression.trim() : ''
  if (trimmed === '') {
    return { code: 'EMPTY_EXPRESSION', message: "请填写规则表达式，例如 status == 'failed'。" }
  }
  if (!isSupportedRuleExpression(trimmed)) {
    return {
      code: 'INVALID_EXPRESSION',
      message: `无法解析该表达式。${AUTOMATION_RULE_SYNTAX_HINT}`,
    }
  }
  if (isContradictoryExpression(trimmed)) {
    return {
      code: 'IMPOSSIBLE_EXPRESSION',
      message:
        '同一节点只有一个状态，用 && 组合不同的 status == 条件永远不会命中；如需同时命中多个状态，请添加多条规则（评估器不支持 ||）。',
    }
  }
  return null
}

/** Clean, trim, dedupe and drop empty session ids — input order is preserved. */
export function normalizeNotify(notify: readonly unknown[] | null | undefined): string[] {
  const seen = new Set<string>()
  const ids: string[] = []
  if (!Array.isArray(notify)) return ids
  for (const entry of notify) {
    if (typeof entry !== 'string') continue
    const id = entry.trim()
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    ids.push(id)
  }
  return ids
}

function normalizeRule(rule: AutomationRuleLike): AutomationRuleWithEnabled {
  const next: AutomationRuleWithEnabled = {
    on: typeof rule.on === 'string' ? rule.on.trim() : '',
    notify: normalizeNotify(rule.notify),
  }
  if (rule.enabled === false) next.enabled = false
  else if (rule.enabled === true) next.enabled = true
  return next
}

function ruleLimitError(existingCount: number, max: number, incomingCount: number): RuleDraftError {
  return {
    code: 'RULE_LIMIT',
    message: `最多支持 ${max} 条自动化规则（当前 ${existingCount} 条，本次需要新增 ${incomingCount} 条），请先删除不需要的规则。`,
  }
}

/**
 * Validate one draft rule: non-empty + evaluator-parseable expression, at
 * least one notify session, no duplicate (expression + notify), rule cap.
 */
export function validateRuleDraft(
  draft: RuleDraft,
  options: RuleValidationOptions = {},
): RuleDraftValidation {
  const errors: RuleDraftError[] = []
  const existing = options.existing ?? []
  const max = options.maxRules ?? AUTOMATION_RULES_MAX
  const incomingCount = Math.max(1, options.incomingCount ?? 1)

  const exprError = expressionError(draft?.expression ?? '')
  if (exprError) errors.push(exprError)
  const notify = normalizeNotify(draft?.notify)
  if (notify.length === 0) {
    errors.push({ code: 'NO_NOTIFY', message: '请至少选择一个通知会话。' })
  }

  const candidate: AutomationRuleWithEnabled = {
    on: typeof draft?.expression === 'string' ? draft.expression.trim() : '',
    notify,
  }
  if (draft?.enabled === false) candidate.enabled = false

  if (errors.length === 0) {
    const key = ruleKey(candidate)
    if (existing.some((rule) => ruleKey(rule) === key)) {
      errors.push({
        code: 'DUPLICATE_RULE',
        message: `已存在相同表达式与通知会话的规则：${candidate.on}`,
      })
    }
  }
  if (existing.length + incomingCount > max) {
    errors.push(ruleLimitError(existing.length, max, incomingCount))
  }

  return errors.length === 0
    ? { ok: true, errors, rule: candidate }
    : { ok: false, errors }
}

/**
 * Validate a preset against the current rule list. Duplicates are tolerated as
 * long as at least one generated rule is new; the cap only counts new rules.
 */
export function validatePresetDraft(
  preset: AutomationPreset,
  sessionIds: readonly string[],
  options: RuleValidationOptions & { enabled?: boolean } = {},
): PresetDraftValidation {
  const errors: RuleDraftError[] = []
  const existing = options.existing ?? []
  const max = options.maxRules ?? AUTOMATION_RULES_MAX
  const enabled = options.enabled

  if (!preset) {
    return { ok: false, errors: [{ code: 'INVALID_EXPRESSION', message: '未知的预设模板。' }], rules: [] }
  }

  const rules = buildRulesFromPreset(preset, sessionIds, { enabled })
  const notify = normalizeNotify(sessionIds)
  if (notify.length === 0) {
    errors.push({ code: 'NO_NOTIFY', message: '请至少选择一个通知会话。' })
  }
  for (const expression of preset.exprs) {
    const exprError = expressionError(expression)
    if (exprError) errors.push(exprError)
  }

  if (errors.length === 0) {
    const fresh = rules.filter((rule) => !existing.some((item) => ruleKey(item) === ruleKey(rule)))
    if (fresh.length === 0) {
      errors.push({
        code: 'DUPLICATE_RULE',
        message: `该预设生成的规则已存在（${rules.map((rule) => rule.on).join('、')}）。`,
      })
    } else if (existing.length + fresh.length > max) {
      errors.push(ruleLimitError(existing.length, max, fresh.length))
    }
  }

  return { ok: errors.length === 0, errors, rules }
}

/* ------------------------------------------------------------------ */
/* Rule building / dedupe / cap / delete                               */
/* ------------------------------------------------------------------ */

export interface AutomationRuleLike {
  on: string
  notify: readonly string[]
  enabled?: boolean
}

/** Stable identity for duplicate detection: canonical expression + sorted notify. */
export function ruleKey(rule: AutomationRuleLike | null | undefined): string {
  if (!rule) return ''
  const expression = canonicalExpression(rule.on)
  const notify = [...normalizeNotify(rule.notify)].sort().join(',')
  return `${expression}||${notify}`
}

/** Keep the first occurrence of each (expression + notify) pair. */
export function dedupeRules<T extends AutomationRuleLike>(rules: readonly T[] | null | undefined): T[] {
  const seen = new Set<string>()
  const kept: T[] = []
  for (const rule of Array.isArray(rules) ? rules : []) {
    // Malformed rules (blank expression / no notify target) can never fire and
    // are dropped, mirroring the core set_automation normalization.
    if (!rule || typeof rule.on !== 'string' || rule.on.trim() === '') continue
    if (normalizeNotify(rule.notify).length === 0) continue
    const key = ruleKey(rule)
    if (seen.has(key)) continue
    seen.add(key)
    kept.push(rule)
  }
  return kept
}

export interface BuildPresetOptions {
  /** false saves the generated rules paused; true/undefined keeps them active. */
  enabled?: boolean
}

export function buildRulesFromPreset(
  preset: AutomationPreset,
  sessionIds: readonly string[],
  options: BuildPresetOptions = {},
): AutomationRuleWithEnabled[] {
  if (!preset) return []
  const notify = normalizeNotify(sessionIds)
  if (notify.length === 0) return []
  return preset.exprs.map((expression) => {
    const rule: AutomationRuleWithEnabled = { on: expression, notify: [...notify] }
    if (options.enabled === false) rule.enabled = false
    return rule
  })
}

export interface AppendRulesResult<R extends AutomationRuleLike = AutomationRuleWithEnabled> {
  rules: R[]
  /** Number of incoming rules actually appended. */
  added: number
  /** Incoming rules skipped because an identical (expression + notify) exists. */
  duplicates: number
  /** Incoming rules skipped because the cap was reached. */
  overflow: number
  /** Incoming entries without a usable `on`/`notify` (defensive). */
  invalid: number
  capped: boolean
}

/**
 * Append incoming rules to an existing list, deduping by (expression + notify)
 * and enforcing the total cap. Never mutates its arguments.
 */
export function appendRules<R extends AutomationRuleLike = AutomationRuleWithEnabled>(
  existing: readonly R[] | null | undefined,
  incoming: readonly R[] | null | undefined,
  options: { max?: number } = {},
): AppendRulesResult<R> {
  const max = Math.max(0, options.max ?? AUTOMATION_RULES_MAX)
  const rules: R[] = dedupeRules(existing ?? [])
  const seen = new Set(rules.map((rule) => ruleKey(rule)))
  const appended: R[] = []
  let duplicates = 0
  let overflow = 0
  let invalid = 0

  for (const rule of Array.isArray(incoming) ? incoming : []) {
    if (!rule || typeof rule.on !== 'string' || normalizeNotify(rule.notify).length === 0) {
      invalid += 1
      continue
    }
    const key = ruleKey(rule)
    if (seen.has(key)) {
      duplicates += 1
      continue
    }
    if (rules.length + appended.length >= max) {
      overflow += 1
      continue
    }
    seen.add(key)
    appended.push(rule)
  }

  return {
    rules: [...rules, ...appended],
    added: appended.length,
    duplicates,
    overflow,
    invalid,
    capped: overflow > 0,
  }
}

/** Immutable delete; an out-of-range index returns a copy of the input. */
export function removeRule<R extends AutomationRuleLike>(
  rules: readonly R[] | null | undefined,
  index: number,
): R[] {
  const next = Array.isArray(rules) ? [...rules] : []
  if (!Number.isInteger(index) || index < 0 || index >= next.length) return next
  next.splice(index, 1)
  return next
}

/* ------------------------------------------------------------------ */
/* Persistence payload & hints                                         */
/* ------------------------------------------------------------------ */

/**
 * Build the `set_automation` payload: keep every other automation field
 * (`auto_advance`, future keys) and replace only `rules`.
 */
export function automationWithRules(
  automation: AutomationConfig | null | undefined,
  rules: readonly AutomationRuleLike[] | null | undefined,
): AutomationConfig {
  const normalized: AutomationRule[] = []
  for (const rule of Array.isArray(rules) ? rules : []) {
    if (!rule || typeof rule.on !== 'string') continue
    const item: AutomationRule = { on: rule.on.trim(), notify: normalizeNotify(rule.notify) }
    if (rule.enabled === false) item.enabled = false
    else if (rule.enabled === true) item.enabled = true
    normalized.push(item)
  }
  return { ...(automation ?? {}), rules: normalized }
}

/** Human-readable explanation of what a rule expression matches. */
export function ruleExpressionHint(expression: string): string {
  const trimmed = typeof expression === 'string' ? expression.trim() : ''
  if (trimmed === '') return '填写表达式后显示命中说明。'
  const terms = parseStatusExpression(trimmed)
  if (!terms) return `无法解析。${AUTOMATION_RULE_SYNTAX_HINT}`
  const parts = terms.map(
    (term) => `${term.op === '==' ? '状态 =' : '状态 ≠'} ${statusLabel(term.status)}（${term.status}）`,
  )
  let hint = `命中条件：${parts.join(' 且 ')}。`
  if (terms.some((term) => term.op === '==' && term.status === 'waiting_review')) {
    hint += '评估器只按状态匹配、不区分节点类型；只有审批门（gate）会被自动推进到 waiting_review。'
  }
  if (isContradictoryExpression(trimmed)) {
    hint += ' 注意：该表达式包含互相矛盾的条件，实际永远不会命中。'
  }
  return hint
}

/** `规则 3/10` style label, shared by the editor and tests. */
export function ruleCountLabel(count: number, max: number = AUTOMATION_RULES_MAX): string {
  return `规则 ${Math.max(0, count)}/${max}`
}