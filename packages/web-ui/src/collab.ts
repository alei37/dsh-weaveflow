/**
 * Pure collaboration helpers shared by the board UI: status filters, progress
 * counters, fuzzy board search, activity formatting, running/owner badges,
 * client-side snapshot diffing and assign instruction presets.
 *
 * No React, DOM, or Node builtins: safe to unit-test in a plain node run.
 */
import { NODE_STATUSES, statusLabel } from '@dsh-weaveflow/core/protocol'
import type {
  ActivityActor,
  ActivityEntry,
  BoardLinkInfo,
  BoardSnapshot,
  NodeStatus,
  NodeSummary,
} from '@dsh-weaveflow/core/protocol'

/* ------------------------------------------------------------------ */
/* 1. Status filters                                                   */
/* ------------------------------------------------------------------ */

export type StatusFilter = 'all' | 'frontier' | 'active' | 'review' | 'issues' | 'proposals'

export const STATUS_FILTERS: { id: StatusFilter; label: string; title: string }[] = [
  { id: 'all', label: '全部', title: '显示画板上的全部节点与连线' },
  {
    id: 'frontier',
    label: '当前前沿',
    title: '高亮 ready / 进行中 / 待评审 / 阻塞 / 失败节点及其直接上游连线，淡化已完成与远期待开始节点',
  },
  { id: 'active', label: '进行中', title: '只看就绪（ready）与运行中（running）的节点' },
  { id: 'review', label: '待审批', title: '只看等待人工评审（waiting_review）的节点' },
  {
    id: 'issues',
    label: '阻塞与异常',
    title: '只看阻塞、失败、源文件缺失、解析降级、存在解析问题或告警的节点',
  },
  { id: 'proposals', label: '待处理提议', title: '只看有待审批提议或待确认预览的节点' },
]

/**
 * Node statuses that form the "current frontier": work that is actionable now
 * (ready/running), waiting on a human (waiting_review) or needs attention
 * (blocked/failed). Everything else is either finished or far from start.
 */
export const FRONTIER_STATUSES: readonly NodeStatus[] = [
  'ready',
  'running',
  'waiting_review',
  'blocked',
  'failed',
] as const

/** True when the node sits on the current push frontier. */
export function isFrontierNode(
  node: Pick<NodeSummary, 'status'> | null | undefined,
): boolean {
  if (!node) return false
  return FRONTIER_STATUSES.includes(node.status)
}

export interface FilterMatch {
  filter: StatusFilter
  active: boolean
  nodeIds: Set<string>
  edgeIds: Set<string>
}

function nodeHasIssueAlert(snapshot: BoardSnapshot, nodeId: string): boolean {
  const alerts = snapshot.alerts ?? []
  for (const alert of alerts) {
    if (alert && alert.node_id === nodeId) return true
  }
  return false
}

function nodeHasPendingPreview(snapshot: BoardSnapshot, nodeId: string): boolean {
  const previews = snapshot.previews ?? []
  for (const preview of previews) {
    if (!preview || preview.status !== 'pending') continue
    const changedIds = preview.visual?.changed?.node_ids
    if (changedIds && changedIds.includes(nodeId)) return true
  }
  return false
}

function nodeMatchesFilter(snapshot: BoardSnapshot, node: NodeSummary, filter: StatusFilter): boolean {
  switch (filter) {
    case 'all':
      return true
    case 'frontier':
      return isFrontierNode(node)
    case 'active':
      return node.status === 'ready' || node.status === 'running'
    case 'review':
      return node.status === 'waiting_review'
    case 'issues':
      return (
        node.status === 'blocked' ||
        node.status === 'failed' ||
        !node.source_exists ||
        Boolean(node.degraded) ||
        (node.issues?.length ?? 0) > 0 ||
        nodeHasIssueAlert(snapshot, node.id)
      )
    case 'proposals':
      return (node.pending_proposals ?? 0) > 0 || nodeHasPendingPreview(snapshot, node.id)
  }
}

export function statusFilterMatch(
  snapshot: BoardSnapshot | null | undefined,
  filter: StatusFilter,
): FilterMatch {
  if (!snapshot) {
    return { filter, active: filter !== 'all', nodeIds: new Set(), edgeIds: new Set() }
  }
  const nodeIds = new Set<string>()
  const edgeIds = new Set<string>()
  const nodes = snapshot.nodes ?? []
  const edges = snapshot.edges ?? []
  const active = filter !== 'all'

  if (filter === 'all') {
    for (const node of nodes) nodeIds.add(node.id)
    for (const edge of edges) edgeIds.add(edge.id)
    return { filter, active: false, nodeIds, edgeIds }
  }

  for (const node of nodes) {
    if (nodeMatchesFilter(snapshot, node, filter)) nodeIds.add(node.id)
  }
  for (const edge of edges) {
    // The frontier keeps only the direct upstream edges of frontier nodes:
    // an edge leaving a done/pending node *into* the frontier is the link that
    // explains what unblocked the work ahead. Downstream and unrelated edges
    // are dimmed.
    const keep = filter === 'frontier' ? nodeIds.has(edge.to) : nodeIds.has(edge.from) || nodeIds.has(edge.to)
    if (keep) edgeIds.add(edge.id)
  }
  return { filter, active: true, nodeIds, edgeIds }
}

/**
 * First frontier node in snapshot order (used by "聚焦当前前沿") or null when
 * the board has no frontier node.
 */
export function frontierFocusTarget(snapshot: BoardSnapshot | null | undefined): string | null {
  for (const node of snapshot?.nodes ?? []) {
    if (node && isFrontierNode(node)) return node.id
  }
  return null
}

/* ------------------------------------------------------------------ */
/* 2. Progress                                                         */
/* ------------------------------------------------------------------ */

export interface BoardProgress {
  total: number
  done: number
  percent: number
  counts: Record<NodeStatus, number>
}

export function boardProgress(snapshot: BoardSnapshot | null | undefined): BoardProgress {
  const counts = {} as Record<NodeStatus, number>
  for (const status of NODE_STATUSES) counts[status] = 0
  const nodes = snapshot?.nodes ?? []
  for (const node of nodes) {
    if (node && Object.prototype.hasOwnProperty.call(counts, node.status)) {
      counts[node.status] += 1
    }
  }
  const total = nodes.length
  const done = counts.done
  const percent = total > 0 ? Math.round((done / total) * 100) : 0
  return { total, done, percent, counts }
}

/**
 * Compact sub-board progress label for `board_link` cards, e.g.
 * `3/8 完成 · 阻塞 1 · 待审 2 · 已暂停`. Missing child boards win over counts.
 */
export function boardLinkProgressLabel(link: BoardLinkInfo | null | undefined): string {
  if (!link) return ''
  if (link.missing) return '子画板缺失'
  const parts = [`${link.done}/${link.total} 完成`]
  const blocked = link.blocked ?? 0
  if (blocked > 0) parts.push(`阻塞 ${blocked}`)
  const waiting = link.waiting_review ?? 0
  if (waiting > 0) parts.push(`待审 ${waiting}`)
  if (link.paused) parts.push('已暂停')
  return parts.join(' · ')
}

/* ------------------------------------------------------------------ */
/* 3. Search                                                           */
/* ------------------------------------------------------------------ */

export interface SearchHit {
  kind: 'node' | 'sticky'
  id: string
  title: string
  snippet: string
  score: number
  field: 'title' | 'id' | 'tag' | 'owner' | 'summary' | 'note'
}

type SearchField = SearchHit['field']

const FIELD_BASE: Record<SearchField, number> = {
  title: 110,
  id: 95,
  tag: 85,
  owner: 60,
  note: 55,
  summary: 35,
}

const FIELD_PRIORITY: Record<SearchField, number> = {
  title: 0,
  id: 1,
  tag: 2,
  owner: 3,
  note: 4,
  summary: 5,
}

interface HayField {
  field: SearchField
  text: string
}

interface TokenMatch {
  score: number
  field: SearchField
  priority: number
}

interface FieldScore {
  score: number
  field: SearchField
}

/** Case-insensitive match of one lowercase token against one haystack field. */
function matchToken(token: string, haystack: string): { quality: number; firstIndex: number } | null {
  if (!token || !haystack) return null
  const hay = haystack.toLowerCase()
  if (hay === token) return { quality: 1.5, firstIndex: 0 }
  const idx = hay.indexOf(token)
  if (idx === 0) return { quality: 1.1, firstIndex: 0 }
  if (idx > 0) return { quality: 1, firstIndex: idx }
  // In-order character subsequence (e.g. "rch" matches "research").
  if (token.length < 2) return null
  let t = 0
  let firstIndex = -1
  for (let i = 0; i < hay.length && t < token.length; i++) {
    if (hay[i] === token[t]) {
      if (firstIndex < 0) firstIndex = i
      t += 1
    }
  }
  if (t === token.length) return { quality: 0.5, firstIndex: Math.max(0, firstIndex) }
  return null
}

function scoreFields(fields: HayField[], tokens: string[]): FieldScore | null {
  let total = 0
  let best: TokenMatch | null = null
  for (const token of tokens) {
    let tokenBest: TokenMatch | null = null
    for (const hay of fields) {
      const matched = matchToken(token, hay.text)
      if (!matched) continue
      const score = FIELD_BASE[hay.field] * matched.quality
      const priority = FIELD_PRIORITY[hay.field]
      if (
        !tokenBest ||
        score > tokenBest.score ||
        (score === tokenBest.score && priority < tokenBest.priority)
      ) {
        tokenBest = { score, field: hay.field, priority }
      }
    }
    if (!tokenBest) return null
    total += tokenBest.score
    if (
      !best ||
      tokenBest.score > best.score ||
      (tokenBest.score === best.score && tokenBest.priority < best.priority)
    ) {
      best = tokenBest
    }
  }
  if (!best) return null
  return { score: total, field: best.field }
}

function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function truncateSnippet(text: string, tokens: string[], max = 72): string {
  const clean = collapse(text)
  if (clean.length <= max) return clean
  const lower = clean.toLowerCase()
  let index = -1
  for (const token of tokens) {
    const i = lower.indexOf(token)
    if (i >= 0 && (index < 0 || i < index)) index = i
  }
  let start = 0
  if (index > Math.floor(max * 0.6)) start = Math.max(0, index - Math.floor(max / 3))
  let end = Math.min(clean.length, start + max)
  if (end === clean.length) start = Math.max(0, end - max)
  const slice = clean.slice(start, end).trim()
  return `${start > 0 ? '…' : ''}${slice}${end < clean.length ? '…' : ''}`
}

function nodeFields(node: NodeSummary): HayField[] {
  const fields: HayField[] = []
  if (node.title) fields.push({ field: 'title', text: node.title })
  if (node.id) fields.push({ field: 'id', text: node.id })
  for (const tag of node.tags ?? []) {
    if (tag) fields.push({ field: 'tag', text: tag })
  }
  if (node.owner_role) fields.push({ field: 'owner', text: node.owner_role })
  if (node.owner_session) fields.push({ field: 'owner', text: node.owner_session })
  if (node.summary) fields.push({ field: 'summary', text: node.summary })
  return fields
}

function nodeSnippet(node: NodeSummary, field: SearchField, tokens: string[]): string {
  const summary = collapse(node.summary ?? '')
  const tags = (node.tags ?? []).filter((tag) => Boolean(tag))
  const tagLine = tags.map((tag) => `#${tag}`).join(' ')
  const owner = collapse(node.owner_role || node.owner_session || '')
  const title = collapse(node.title || node.id || '')
  let chosen = ''
  if (field === 'summary' && summary) chosen = summary
  else if (field === 'owner' && owner) chosen = `负责人：${owner}`
  else if (field === 'tag' && tagLine) chosen = tagLine
  if (!chosen) chosen = summary || tagLine || (owner ? `负责人：${owner}` : '') || title
  return truncateSnippet(chosen, tokens)
}

export function searchBoard(
  snapshot: BoardSnapshot | null | undefined,
  query: string,
  options?: { limit?: number },
): SearchHit[] {
  if (!snapshot) return []
  const tokens = String(query ?? '')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
  if (tokens.length === 0) return []

  const rawLimit = options?.limit
  const limit =
    typeof rawLimit === 'number' && Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(50, Math.trunc(rawLimit)))
      : 12

  const hits: SearchHit[] = []
  const seen = new Set<string>()

  for (const node of snapshot.nodes ?? []) {
    if (!node || !node.id) continue
    const key = `node:${node.id}`
    if (seen.has(key)) continue
    const fields = nodeFields(node)
    if (fields.length === 0) continue
    const matched = scoreFields(fields, tokens)
    if (!matched) continue
    seen.add(key)
    hits.push({
      kind: 'node',
      id: node.id,
      title: collapse(node.title || node.id),
      snippet: nodeSnippet(node, matched.field, tokens),
      score: matched.score,
      field: matched.field,
    })
  }

  for (const note of snapshot.layout?.notes ?? []) {
    if (!note || !note.id) continue
    const key = `sticky:${note.id}`
    if (seen.has(key)) continue
    const text = collapse(note.text ?? '')
    if (!text) continue
    const matched = scoreFields([{ field: 'note', text }], tokens)
    if (!matched) continue
    seen.add(key)
    const title = text.length > 24 ? `${text.slice(0, 24)}…` : text
    hits.push({
      kind: 'sticky',
      id: note.id,
      title: title || '便签',
      snippet: truncateSnippet(text, tokens, 84),
      score: matched.score,
      field: 'note',
    })
  }

  hits.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    if (a.kind !== b.kind) return a.kind === 'node' ? -1 : 1
    const byTitle = a.title.localeCompare(b.title, 'zh')
    if (byTitle !== 0) return byTitle
    return a.id.localeCompare(b.id, 'zh')
  })
  return hits.slice(0, limit)
}

/* ------------------------------------------------------------------ */
/* 4. Activity helpers                                                 */
/* ------------------------------------------------------------------ */

export function activityNodeTarget(
  entry: Pick<ActivityEntry, 'node_id' | 'node_ids'> | null | undefined,
): string | null {
  if (!entry) return null
  if (typeof entry.node_id === 'string' && entry.node_id) return entry.node_id
  const first = entry.node_ids?.[0]
  if (typeof first === 'string' && first) return first
  return null
}

export function activityActorLabel(
  actor: Pick<ActivityActor, 'kind' | 'session_id' | 'name'> | null | undefined,
  sessions?: { sessionId: string; title?: string; displayTitle?: string }[],
): string {
  if (!actor) return '系统'
  const name = typeof actor.name === 'string' ? actor.name.trim() : ''
  switch (actor.kind) {
    case 'human':
      return name || '人类'
    case 'system':
      return name || '自动化'
    case 'session': {
      const sid = typeof actor.session_id === 'string' ? actor.session_id.trim() : ''
      if (sid && sessions) {
        const match = sessions.find((session) => session.sessionId === sid)
        if (match) {
          const title = (match.displayTitle ?? '').trim() || (match.title ?? '').trim()
          if (title) return title
        }
      }
      if (name) return name
      if (!sid) return '会话 …'
      const short = sid.length > 6 ? `…${sid.slice(-6)}` : sid
      return `会话 ${short}`
    }
    default:
      return name || '系统'
  }
}

export function formatActivityTime(ts: string): string {
  if (typeof ts !== 'string') return ''
  const raw = ts.trim()
  if (!raw) return ''
  const pad = (n: number) => (n < 10 ? `0${n}` : String(n))
  const parsed = new Date(raw)
  if (!Number.isNaN(parsed.getTime())) {
    return `${pad(parsed.getHours())}:${pad(parsed.getMinutes())}:${pad(parsed.getSeconds())}`
  }
  // Fallback: recover the time component straight from the original string.
  const matched = raw.match(/(?:^|[T\s])(\d{1,2}):(\d{2})(?::(\d{2}))?/)
  if (!matched) return ''
  return `${matched[1].padStart(2, '0')}:${matched[2]}:${matched[3] ?? '00'}`
}

/* ------------------------------------------------------------------ */
/* 5. Running / owner badges                                           */
/* ------------------------------------------------------------------ */

export function isNodeActiveRunning(
  node: Pick<NodeSummary, 'status' | 'owner_session'> | null | undefined,
  runningSessionIds: ReadonlySet<string> | null | undefined,
): boolean {
  if (!node) return false
  if (node.status === 'running') return true
  return Boolean(node.owner_session && runningSessionIds?.has(node.owner_session))
}

function initials(label: string): string {
  const chars = Array.from(label.trim())
  const head = chars.slice(0, 2).join('').toUpperCase()
  return head || 'AI'
}

function stripSessionPrefix(value: string): string {
  let out = value.trim().replace(/^[@$#]+/, '')
  for (let i = 0; i < 4; i++) {
    const next = out
      .replace(/^(?:session|sess|ses)[-_:]?/i, '')
      .replace(/^[-_:@]+/, '')
      .trim()
    if (next === out) break
    out = next
  }
  return out.replace(/^[-_:@]+/, '')
}

export function ownerMicroBadge(
  node: Pick<NodeSummary, 'owner_session' | 'owner_role'> | null | undefined,
): { text: string; title: string } | null {
  if (!node) return null
  const roleRaw = typeof node.owner_role === 'string' ? node.owner_role.trim() : ''
  const sessionRaw = typeof node.owner_session === 'string' ? node.owner_session.trim() : ''
  if (!roleRaw && !sessionRaw) return null
  if (roleRaw) {
    const cleaned = roleRaw
      .replace(/^@+/, '')
      .replace(/^role:/i, '')
      .replace(/^[\s@:_-]+/, '')
      .trim()
    return { text: initials(cleaned), title: `负责人：${roleRaw}` }
  }
  const cleaned = stripSessionPrefix(sessionRaw)
  return { text: initials(cleaned), title: `负责人：${sessionRaw}` }
}

/* ------------------------------------------------------------------ */
/* 6. Client-store diff helper                                         */
/* ------------------------------------------------------------------ */

function nodeSignature(node: NodeSummary): string {
  return JSON.stringify([
    node.title ?? '',
    node.status ?? '',
    node.summary ?? '',
    (node.tags ?? []).join('\u0001'),
    node.owner_session ?? '',
    node.owner_role ?? '',
    Boolean(node.frozen),
    node.frozen_by ?? '',
    node.notes_count ?? 0,
    node.pending_proposals ?? 0,
    Boolean(node.degraded),
    Boolean(node.source_exists),
    (node.issues ?? []).map((issue) => issue?.message ?? '').join('\u0001'),
    (node.outputs ?? [])
      .map((output) =>
        [output?.id ?? '', output?.path ?? '', output?.mtime ?? '', output?.caption ?? ''].join('\u0002'),
      )
      .join('\u0001'),
    node.review
      ? [node.review.id ?? '', node.review.verdict ?? '', node.review.text ?? ''].join('\u0002')
      : null,
  ])
}

export function changedNodeIds(
  prev: BoardSnapshot | null | undefined,
  next: BoardSnapshot | null | undefined,
): string[] {
  if (!next) return []
  // First load: don't flash everything as newly changed.
  if (!prev) return []
  if ((prev.board?.id ?? '') !== (next.board?.id ?? '')) return []
  const prevNodes = new Map<string, NodeSummary>()
  for (const node of prev.nodes ?? []) {
    if (node && node.id) prevNodes.set(node.id, node)
  }
  const changed: string[] = []
  const seen = new Set<string>()
  for (const node of next.nodes ?? []) {
    if (!node || !node.id || seen.has(node.id)) continue
    seen.add(node.id)
    const before = prevNodes.get(node.id)
    if (!before || nodeSignature(before) !== nodeSignature(node)) changed.push(node.id)
  }
  return changed
}

/* ------------------------------------------------------------------ */
/* 7. Assign instruction presets                                       */
/* ------------------------------------------------------------------ */

export const DEFAULT_ASSIGN_INSTRUCTION = '请根据引用内容完成修改，并同步更新节点的状态与摘要。'

export const ASSIGN_PRESETS: { id: string; label: string; text: string }[] = [
  {
    id: 'execute',
    label: '执行并回填',
    text: '请执行该节点描述的工作，完成后回填节点摘要与产出物，并将状态更新为 done。',
  },
  {
    id: 'review',
    label: '质检评审',
    text: '请对该节点的产出进行质检评审，并用 canvas_note_append 追加带 verdict 的评审结论；如有问题请列出阻塞原因。',
  },
  {
    id: 'split',
    label: '拆分子步骤',
    text: '请将该节点拆分为可执行的子步骤节点并补充依赖连线，保持原有引用范围与权限约束。',
  },
  {
    id: 'diagnose',
    label: '诊断阻塞',
    text: '请诊断该节点阻塞或失败的原因，给出修复方案；如需要结构修改请通过 canvas_propose 提交提议。',
  },
]

export function applyInstructionPreset(current: string, preset: string): string {
  const value = typeof current === 'string' ? current : ''
  const trimmed = value.trim()
  if (!preset) return value
  if (!trimmed || trimmed === DEFAULT_ASSIGN_INSTRUCTION) return preset
  if (value.includes(preset)) return value
  return `${value.replace(/\s+$/, '')}\n\n${preset}`
}


/* ------------------------------------------------------------------ */
/* 9. Inline card status popover / gate quick action state             */
/* ------------------------------------------------------------------ */

export interface StatusPopoverOption {
  status: NodeStatus
  label: string
  active: boolean
  disabled: boolean
  title: string
}

/**
 * Status options shown by the CardNode status pill popover. Frozen nodes
 * disable every option and explain why; the current status is always disabled.
 */
export function statusPopoverOptions(
  node: Pick<NodeSummary, 'status' | 'frozen' | 'frozen_by'> | null | undefined,
): StatusPopoverOption[] {
  if (!node) return []
  const frozen = Boolean(node.frozen)
  return NODE_STATUSES.map((option) => {
    const active = node.status === option
    const label = statusLabel(option)
    return {
      status: option,
      label,
      active,
      disabled: frozen || active,
      title: frozen
        ? `节点已冻结${node.frozen_by ? `（${node.frozen_by}）` : ''}，无法切换状态`
        : active
          ? '当前状态'
          : `切换为「${label}」`,
    }
  })
}

/** Frozen note shown in the status popover (null when the node is editable). */
export function statusPopoverFrozenNote(
  node: Pick<NodeSummary, 'frozen' | 'frozen_by'> | null | undefined,
): string | null {
  if (!node?.frozen) return null
  return `已冻结${node.frozen_by ? `（${node.frozen_by}）` : ''}，无法修改状态`
}

/** Gate quick actions (card corner + popover) are shown only while waiting review. */
export function isGateWaitingReview(node: Pick<NodeSummary, 'kind' | 'status'> | null | undefined): boolean {
  return node?.kind === 'gate' && node.status === 'waiting_review'
}


/* ------------------------------------------------------------------ */
/* Stage 1: reasons, dependency chain, filter counts, list view        */
/* ------------------------------------------------------------------ */

export type ReasonTone = 'danger' | 'warn'

export interface NodeReason {
  text: string
  tone: ReasonTone
  source: 'blocker_reason' | 'next_action' | 'summary' | 'issue' | 'fallback'
}

type NodeReasonInput = Pick<NodeSummary, 'status' | 'summary' | 'issues' | 'source_exists' | 'degraded'> & {
  blocker_reason?: string | null
  next_action?: string | null
}

function oneLineText(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
}

/**
 * One-line reason strip for cards in blocked / failed / waiting_review state.
 * Prefers the structured hand-off fields; falls back to summary, first issue,
 * then a stable status hint.
 */
export function nodeReason(node: NodeReasonInput | null | undefined): NodeReason | null {
  if (!node) return null
  const status = node.status
  if (status !== 'blocked' && status !== 'failed' && status !== 'waiting_review') return null
  const tone: ReasonTone = status === 'waiting_review' ? 'warn' : 'danger'
  if (status === 'waiting_review') {
    const next = oneLineText(node.next_action)
    if (next) return { text: next, tone, source: 'next_action' }
  }
  const blocker = oneLineText(node.blocker_reason)
  if (blocker) return { text: blocker, tone, source: 'blocker_reason' }
  if (status !== 'waiting_review') {
    const next = oneLineText(node.next_action)
    if (next) return { text: next, tone, source: 'next_action' }
  }
  const summary = oneLineText(node.summary)
  if (summary) return { text: summary, tone, source: 'summary' }
  const issue = Array.isArray(node.issues) && node.issues.length > 0 ? oneLineText(node.issues[0]?.message) : ''
  if (issue) return { text: issue, tone, source: 'issue' }
  if (node.source_exists === false) return { text: '源文件缺失', tone, source: 'fallback' }
  if (node.degraded) return { text: 'front matter 解析失败', tone, source: 'fallback' }
  const fallback =
    status === 'waiting_review' ? '等待人工审批' : status === 'blocked' ? '节点已阻塞，等待处理' : '节点执行失败'
  return { text: fallback, tone, source: 'fallback' }
}

type NodeNextActionInput = Pick<NodeSummary, 'status'> & { next_action?: string | null }

/**
 * One-line `next_action` strip for cards in ready / running state. Returns the
 * collapsed text only when the node is on the push frontier and the field has
 * real content; `null` for every other status (done/pending/waiting_review/
 * blocked/failed) or for empty/whitespace-only values.
 */
export function nodeNextAction(node: NodeNextActionInput | null | undefined): string | null {
  if (!node) return null
  if (node.status !== 'ready' && node.status !== 'running') return null
  const text = oneLineText(node.next_action)
  return text || null
}

export interface DependencyChain {
  focusId: string
  upstream: Set<string>
  downstream: Set<string>
  nodeIds: Set<string>
  edgeIds: Set<string>
}

/**
 * Upstream + downstream dependency closure of one focused node. Edges with
 * both endpoints inside the related node set are considered part of the chain.
 */
export function dependencyChain(
  snapshot: BoardSnapshot | null | undefined,
  focusNodeId: string | null | undefined,
): DependencyChain | null {
  if (!snapshot || !focusNodeId) return null
  const nodes = new Set((snapshot.nodes ?? []).map((node) => node.id))
  if (!nodes.has(focusNodeId)) return null
  const edges = snapshot.edges ?? snapshot.graph?.edges ?? []
  const incoming = new Map<string, string[]>()
  const outgoing = new Map<string, string[]>()
  for (const edge of edges) {
    if (!edge || !nodes.has(edge.from) || !nodes.has(edge.to) || edge.from === edge.to) continue
    const out = outgoing.get(edge.from)
    if (out) out.push(edge.to)
    else outgoing.set(edge.from, [edge.to])
    const inc = incoming.get(edge.to)
    if (inc) inc.push(edge.from)
    else incoming.set(edge.to, [edge.from])
  }
  const walk = (start: string, adj: Map<string, string[]>): Set<string> => {
    const seen = new Set<string>()
    const queue = [start]
    while (queue.length > 0) {
      const current = queue.shift()!
      for (const next of adj.get(current) ?? []) {
        if (next === start || seen.has(next)) continue
        seen.add(next)
        queue.push(next)
      }
    }
    return seen
  }
  const upstream = walk(focusNodeId, incoming)
  const downstream = walk(focusNodeId, outgoing)
  const nodeIds = new Set<string>([focusNodeId, ...upstream, ...downstream])
  const edgeIds = new Set<string>()
  for (const edge of edges) {
    if (edge && nodeIds.has(edge.from) && nodeIds.has(edge.to)) edgeIds.add(edge.id)
  }
  return { focusId: focusNodeId, upstream, downstream, nodeIds, edgeIds }
}

/** Number of nodes matching each topbar filter (used by the narrow popover). */
export function filterCounts(snapshot: BoardSnapshot | null | undefined): Record<StatusFilter, number> {
  const counts = {
    all: 0,
    frontier: 0,
    active: 0,
    review: 0,
    issues: 0,
    proposals: 0,
  } as Record<StatusFilter, number>
  if (!snapshot) return counts
  counts.all = (snapshot.nodes ?? []).length
  for (const filter of STATUS_FILTERS) {
    if (filter.id === 'all') continue
    counts[filter.id] = statusFilterMatch(snapshot, filter.id).nodeIds.size
  }
  return counts
}

export interface ListItem {
  id: string
  title: string
  kind: NodeSummary['kind']
  status: NodeSummary['status']
  summary: string
  reason: NodeReason | null
  owner_session: string | null
  owner_role: string | null
  tags: string[]
  source: string
  frozen: boolean
  pending_proposals: number
  notes_count: number
  outputs_count: number
  gateWaiting: boolean
  gate_mode: string | null
  source_exists: boolean
  degraded: boolean
}

export interface ListSection {
  id: string
  label: string
  color: string | null
  done: number
  total: number
  items: ListItem[]
}

function topoOrderNodes(
  snapshot: BoardSnapshot,
  members: NodeSummary[],
): NodeSummary[] {
  const byId = new Map(members.map((node) => [node.id, node]))
  const index = new Map(members.map((node, i) => [node.id, i]))
  const indegree = new Map<string, number>(members.map((node) => [node.id, 0]))
  const outgoing = new Map<string, string[]>(members.map((node) => [node.id, []]))
  const seenEdges = new Set<string>()
  for (const edge of snapshot.edges ?? []) {
    if (!byId.has(edge.from) || !byId.has(edge.to) || edge.from === edge.to) continue
    const key = `${edge.from}\u0000${edge.to}`
    if (seenEdges.has(key)) continue
    seenEdges.add(key)
    outgoing.get(edge.from)!.push(edge.to)
    indegree.set(edge.to, (indegree.get(edge.to) ?? 0) + 1)
  }
  const ready = members.filter((node) => (indegree.get(node.id) ?? 0) === 0).map((node) => node.id)
  const ordered: string[] = []
  const placed = new Set<string>()
  while (ready.length > 0) {
    ready.sort((a, b) => (index.get(a) ?? 0) - (index.get(b) ?? 0))
    const id = ready.shift()!
    if (placed.has(id)) continue
    placed.add(id)
    ordered.push(id)
    for (const to of outgoing.get(id) ?? []) {
      const next = (indegree.get(to) ?? 0) - 1
      indegree.set(to, next)
      if (next === 0) ready.push(to)
    }
  }
  for (const node of members) {
    if (!placed.has(node.id)) ordered.push(node.id)
  }
  return ordered.map((id) => byId.get(id)!).filter(Boolean)
}

function toListItem(node: NodeSummary): ListItem {
  return {
    id: node.id,
    title: node.title || node.id,
    kind: node.kind,
    status: node.status,
    summary: oneLineText(node.summary),
    reason: nodeReason(node as NodeSummary & { blocker_reason?: string | null; next_action?: string | null }),
    owner_session: node.owner_session,
    owner_role: node.owner_role,
    tags: [...(node.tags ?? [])],
    source: node.source,
    frozen: Boolean(node.frozen),
    pending_proposals: node.pending_proposals ?? 0,
    notes_count: node.notes_count ?? 0,
    outputs_count: (node.outputs ?? []).length,
    gateWaiting: isGateWaitingReview(node),
    gate_mode: node.gate_mode ?? null,
    source_exists: node.source_exists !== false,
    degraded: Boolean(node.degraded),
  }
}

/**
 * List-view sections: groups in lane order (then ungrouped), nodes in
 * topological order inside each section. Shares the board's active filter and
 * search query: non-matching nodes are omitted and empty sections disappear.
 */
export function listViewSections(
  snapshot: BoardSnapshot | null | undefined,
  options: { filter?: FilterMatch | null; query?: string | null } = {},
): ListSection[] {
  if (!snapshot) return []
  const nodes = snapshot.nodes ?? []
  if (nodes.length === 0) return []
  const filter = options.filter ?? null
  const query = (options.query ?? '').trim()
  let queryIds: Set<string> | null = null
  if (query) {
    queryIds = new Set(
      searchBoard(snapshot, query, { limit: 50 })
        .filter((hit) => hit.kind === 'node')
        .map((hit) => hit.id),
    )
  }
  const visible = (node: NodeSummary): boolean => {
    if (filter?.active && !filter.nodeIds.has(node.id)) return false
    if (queryIds && !queryIds.has(node.id)) return false
    return true
  }
  const groups = [...(snapshot.layout?.groups ?? [])].sort(
    (a, b) => (a.x ?? 0) - (b.x ?? 0) || String(a.id).localeCompare(String(b.id)),
  )
  const groupIds = new Set(groups.map((group) => group.id))
  const nodesByGroup = new Map<string, NodeSummary[]>()
  for (const node of nodes) {
    const gid = node.group_id && groupIds.has(node.group_id) ? node.group_id : ''
    const list = nodesByGroup.get(gid)
    if (list) list.push(node)
    else nodesByGroup.set(gid, [node])
  }
  const buildSection = (
    id: string,
    label: string,
    color: string | null,
    all: NodeSummary[],
  ): ListSection | null => {
    if (all.length === 0) return null
    const ordered = topoOrderNodes(snapshot, all)
    const items = ordered.filter(visible).map(toListItem)
    if (items.length === 0) return null
    return {
      id,
      label,
      color,
      done: all.filter((node) => node.status === 'done').length,
      total: all.length,
      items,
    }
  }
  const sections: ListSection[] = []
  if (groups.length === 0) {
    const section = buildSection('__all__', '全部节点', null, nodes)
    return section ? [section] : []
  }
  for (const group of groups) {
    const section = buildSection(
      group.id,
      group.label || group.id,
      group.color ?? null,
      nodesByGroup.get(group.id) ?? [],
    )
    if (section) sections.push(section)
  }
  const ungrouped = nodesByGroup.get('') ?? []
  if (ungrouped.length > 0) {
    const section = buildSection('__ungrouped__', '未分组', null, ungrouped)
    if (section) sections.push(section)
  }
  return sections
}

/* ------------------------------------------------------------------ */
/* 10. Transient 「只看 AI 运行中」 filter (Stage 3)                    */
/* ------------------------------------------------------------------ */

/**
 * Transient 「只看 AI 运行中」 dim target: a node stays highlighted while it is
 * `running` or owned by a session that is running right now, and an edge stays
 * visible only when both endpoints run. Same `FilterMatch` shape as
 * `recentFocusMatch` so the canvas keeps one dimming code path; `active` is
 * false when nothing runs, letting callers fall back to the status filter.
 */
export function runningNodesMatch(
  snapshot: BoardSnapshot | null | undefined,
  runningSessionIds?: ReadonlySet<string> | null,
): FilterMatch {
  const nodeIds = new Set<string>()
  for (const node of snapshot?.nodes ?? []) {
    if (node && isNodeActiveRunning(node, runningSessionIds)) nodeIds.add(node.id)
  }
  const edgeIds = new Set<string>()
  for (const edge of snapshot?.edges ?? []) {
    if (edge && nodeIds.has(edge.from) && nodeIds.has(edge.to)) edgeIds.add(edge.id)
  }
  return { filter: 'active', active: nodeIds.size > 0, nodeIds, edgeIds }
}
