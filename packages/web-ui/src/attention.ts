/**
 * "需我处理" (attention) aggregation for the topbar focus button.
 *
 * Pure: no React, no DOM, no Node builtins. The summary is derived only from
 * the board snapshot so the topbar badge updates live with SSE refreshes:
 *   - gates:     waiting_review nodes (gates need approve/reject; ordinary
 *                step/artifact nodes need review) — same set as BRIEFING.md
 *   - issues:    blocked / failed nodes
 *   - proposals: pending proposals of the current board (newest first)
 *   - previews:  pending previews of the current board (newest first)
 */
import { kindLabel, statusLabel } from '@dsh-weaveflow/core/protocol'
import type { BoardSnapshot, NodeSummary, Preview, ProposalSummary } from '@dsh-weaveflow/core/protocol'

export interface AttentionCounts {
  gates: number
  issues: number
  proposals: number
  previews: number
  total: number
}

export interface AttentionSummary {
  gates: NodeSummary[]
  issues: NodeSummary[]
  proposals: ProposalSummary[]
  previews: Preview[]
  counts: AttentionCounts
  /** Total number of attention items (sum of the four categories). */
  total: number
}

export const ATTENTION_EMPTY_TEXT = '当前没有需要你处理的事项'
export const ATTENTION_BUTTON_LABEL = '需我处理'

/** A gate node waiting for a human approve/reject decision. */
export function isAttentionGate(node: NodeSummary | null | undefined): boolean {
  return Boolean(node && node.kind === 'gate' && node.status === 'waiting_review')
}

/**
 * Any node waiting for review: gates are approved/rejected, while ordinary
 * `step` / `artifact` nodes are simply reviewed. `BRIEFING.md`,
 * `canvas_read(view="briefing")` and the attention panel all use this set so a
 * non-gate `waiting_review` node never goes missing.
 */
export function isAttentionReview(node: NodeSummary | null | undefined): boolean {
  return Boolean(node && node.status === 'waiting_review')
}

/** A blocked or failed node. */
export function isAttentionIssue(node: NodeSummary | null | undefined): boolean {
  return Boolean(node && (node.status === 'blocked' || node.status === 'failed'))
}

/** Human-readable gate approval mode, matching NodeDrawer's `gateModeLabel`. */
export function attentionGateModeLabel(mode?: string | null): string {
  if (!mode || mode === 'human') return '人工审批'
  if (mode.startsWith('role:')) return `@${mode.slice(5)} 审批`
  return mode
}

/**
 * Row meta label for a `waiting_review` node: `审批门：人工审批`,
 * `审批门：@qc 审批` for gates, `节点待评审（步骤）` for other kinds.
 */
export function attentionReviewLabel(node: NodeSummary | null | undefined): string {
  if (!node) return ''
  if (node.kind === 'gate') return `审批门：${attentionGateModeLabel(node.gate_mode)}`
  return `节点待评审（${kindLabel(node.kind)}）`
}

function oneLineText(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
}

/** Short reason for a blocked/failed node (structured handoff first, then fallbacks). */
export function attentionIssueReason(node: NodeSummary | null | undefined): string {
  if (!node) return ''
  const blocker = oneLineText(node.blocker_reason)
  if (blocker) return blocker
  const next = oneLineText(node.next_action)
  if (next) return next
  const summary = oneLineText(node.summary)
  if (summary) return summary
  const issue = Array.isArray(node.issues) && node.issues.length > 0 ? oneLineText(node.issues[0]?.message) : ''
  if (issue) return issue
  if (node.source_exists === false) return '源文件缺失'
  if (node.degraded) return 'front matter 解析失败'
  return node.status === 'blocked' ? '节点已阻塞，等待处理' : '节点执行失败'
}

/** Short status text for an issue node: 阻塞 / 失败. */
export function attentionIssueStatusLabel(node: NodeSummary): string {
  return statusLabel(node.status === 'failed' ? 'failed' : 'blocked')
}

function newestFirst<T extends { created_at?: string }>(items: T[]): T[] {
  return [...items].sort((a, b) => String(b.created_at ?? '').localeCompare(String(a.created_at ?? '')))
}

function boardIdOf(snapshot: BoardSnapshot): string | null {
  return snapshot.board?.id ?? null
}

/**
 * Aggregate everything that needs a human on this board. Deterministic order:
 * nodes follow `snapshot.nodes` order; pending proposals/previews follow the
 * same newest-first `created_at` ordering as ProposalsPanel.
 */
export function buildAttentionSummary(snapshot: BoardSnapshot | null | undefined): AttentionSummary {
  const empty: AttentionSummary = {
    gates: [],
    issues: [],
    proposals: [],
    previews: [],
    counts: { gates: 0, issues: 0, proposals: 0, previews: 0, total: 0 },
    total: 0,
  }
  if (!snapshot) return empty
  const gates: NodeSummary[] = []
  const issues: NodeSummary[] = []
  for (const node of snapshot.nodes ?? []) {
    if (!node) continue
    if (isAttentionReview(node)) gates.push(node)
    else if (isAttentionIssue(node)) issues.push(node)
  }
  const boardId = boardIdOf(snapshot)
  const proposals = newestFirst(
    (snapshot.proposals ?? []).filter(
      (proposal): proposal is ProposalSummary =>
        Boolean(proposal && proposal.status === 'pending' && (boardId === null || proposal.board_id === boardId)),
    ),
  )
  const previews = newestFirst(
    (snapshot.previews ?? []).filter(
      (preview): preview is Preview =>
        Boolean(preview && preview.status === 'pending' && (boardId === null || preview.board_id === boardId)),
    ),
  )
  const counts: AttentionCounts = {
    gates: gates.length,
    issues: issues.length,
    proposals: proposals.length,
    previews: previews.length,
    total: gates.length + issues.length + proposals.length + previews.length,
  }
  return { gates, issues, proposals, previews, counts, total: counts.total }
}
