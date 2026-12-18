/**
 * Stage 3.1 — 统一「协同待办 / 回放条」(catch-up bar).
 *
 * One deterministic, ordered list of everything on the current board that
 * deserves a second look:
 *
 *   unread   external / AI changes since the last look (newest first), fed by
 *            the `recent-changes.ts` ledger (`latestEntryFor` +
 *            `formatRecentChange`) so the bar and the cards agree,
 *   proposal pending `canvas_propose` proposals of this board (newest first),
 *   preview  pending `preview_then_accept` previews of this board (newest first),
 *   gate     `waiting_review` nodes — real gates additionally offer inline
 *            通过 / 驳回 through the same `gate_decision` path as the drawer,
 *   issue    `blocked` / `failed` nodes (blocked before failed, then title).
 *
 * Pure module: no React, no DOM, no timers. `Date.now()` is only a fallback —
 * callers pass `now` so SSR and tests stay deterministic. Persistence helpers
 * take an injectable storage and silently no-op when it is unavailable
 * (private mode / server render), mirroring `recent-changes.ts`.
 */
import type { BoardSnapshot, CanvasOp, NodeSummary, Preview, ProposalSummary } from '@dsh-weaveflow/core/protocol'
import { statusLabel } from '@dsh-weaveflow/core/protocol'
import {
  attentionIssueReason,
  attentionReviewLabel,
  isAttentionIssue,
  isAttentionReview,
} from './attention'
import { formatRecentChange, latestEntryFor, relativeTimeLabel, type RecentChangesState } from './recent-changes'

/* ------------------------------------------------------------------ */
/* Types                                                               */
/* ------------------------------------------------------------------ */

export type CatchUpKind = 'unread' | 'proposal' | 'preview' | 'gate' | 'issue'

/** Stable display order of the five kinds. */
export const CATCHUP_KINDS: readonly CatchUpKind[] = ['unread', 'proposal', 'preview', 'gate', 'issue'] as const

const KIND_LABELS: Record<CatchUpKind, string> = {
  unread: '未读',
  proposal: '提议',
  preview: '预览',
  gate: '待审',
  issue: '异常',
}

export interface CatchUpItem {
  /** Stable id: `unread:<node>`, `proposal:<id>`, `preview:<id>`, `gate:<node>`, `issue:<node>`. */
  id: string
  kind: CatchUpKind
  nodeId?: string
  proposalId?: string
  previewId?: string
  title: string
  detail: string
  /** Change / creation timestamp when one is known (unread + proposal). */
  ts?: number
  /** Gate rows only: inline 通过 / 驳回 is offered (real, editable gate). */
  canDecide?: boolean
}

export interface CatchUpCounts {
  total: number
  unread: number
  proposal: number
  preview: number
  gate: number
  issue: number
}

export interface CatchUpOptions {
  /** Pending previews waiting for a human accept/reject (defaults to `snapshot.previews`). */
  previews?: readonly Preview[]
  /** Unread node ids, newest first (see `unreadNodeIds`). */
  unreadNodeIds?: Iterable<string>
  /** Per-node detail text (e.g. `formatRecentChange` output). */
  labels?: Record<string, string>
  /** Per-node change timestamp, used for newest-first ordering. */
  unreadTs?: Record<string, number>
  /**
   * Optional ledger: when given, per-node timestamps and detail labels are
   * derived with `latestEntryFor` / `formatRecentChange`. Explicit
   * `labels` / `unreadTs` entries win.
   */
  recentChanges?: RecentChangesState | null
  /** Board id of the ledger (`snapshot.board.id` by default). */
  boardId?: string | null
  /** Clock for relative labels; pass it for deterministic output. */
  now?: number
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function oneLine(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
}

function titleKey(node: NodeSummary): string {
  return oneLine(node.title) || node.id
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** Short label for one catch-up kind (also used by the bar row badges). */
export function catchUpKindLabel(kind: CatchUpKind): string {
  return KIND_LABELS[kind] ?? kind
}

/* ------------------------------------------------------------------ */
/* 1. Build the ordered list                                           */
/* ------------------------------------------------------------------ */

/**
 * Ordered catch-up list:
 * unread (newest first) → proposals (newest first) → gates (by title) →
 * issues (blocked before failed, by title). Items whose node disappeared from
 * the snapshot are dropped so every action stays locatable.
 */
export function buildCatchUp(
  snapshot: BoardSnapshot | null | undefined,
  options: CatchUpOptions = {},
): CatchUpItem[] {
  if (!snapshot) return []
  const nodes = snapshot.nodes ?? []
  const byId = new Map<string, NodeSummary>()
  for (const node of nodes) {
    if (node && node.id) byId.set(node.id, node)
  }
  const boardId = options.boardId ?? snapshot.board?.id ?? null
  const now = finite(options.now) ?? Date.now()
  const labels = options.labels ?? {}
  const unreadTs = options.unreadTs ?? {}
  const ledger = options.recentChanges ?? null

  /* ---- unread: one item per node still on the board ---- */
  const unreadRows: { item: CatchUpItem; order: number }[] = []
  const seen = new Set<string>()
  let order = 0
  for (const raw of options.unreadNodeIds ?? []) {
    const nodeId = typeof raw === 'string' ? raw.trim() : ''
    if (!nodeId || seen.has(nodeId)) continue
    seen.add(nodeId)
    const node = byId.get(nodeId)
    if (!node) continue
    const entry = ledger && boardId ? latestEntryFor(ledger, boardId, nodeId) : null
    const ts = finite(unreadTs[nodeId]) ?? finite(entry?.ts)
    const detail = oneLine(labels[nodeId]) || (entry ? formatRecentChange(entry, now) : '内容已更新')
    const item: CatchUpItem = {
      id: `unread:${nodeId}`,
      kind: 'unread',
      nodeId,
      title: titleKey(node),
      detail,
    }
    if (ts !== undefined) item.ts = ts
    unreadRows.push({ item, order })
    order += 1
  }
  unreadRows.sort((a, b) => {
    const at = a.item.ts ?? 0
    const bt = b.item.ts ?? 0
    if (bt !== at) return bt - at
    return a.order - b.order
  })
  const unread = unreadRows.map((row) => row.item)

  /* ---- proposals: pending proposals of this board, newest first ---- */
  const proposals = (snapshot.proposals ?? [])
    .filter(
      (proposal): proposal is ProposalSummary =>
        Boolean(
          proposal &&
            proposal.status === 'pending' &&
            proposal.id &&
            (boardId === null || proposal.board_id === boardId),
        ),
    )
    .sort((a, b) => {
      const byDate = String(b.created_at ?? '').localeCompare(String(a.created_at ?? ''))
      if (byDate !== 0) return byDate
      return a.id.localeCompare(b.id)
    })
  const proposalItems: CatchUpItem[] = proposals.map((proposal) => {
    const ts = finite(Date.parse(proposal.created_at))
    const ago = ts === undefined ? '' : relativeTimeLabel(ts, now)
    const detailParts = [
      oneLine(proposal.session_title) || '提议会话',
      `${Math.max(0, Math.trunc(proposal.op_count ?? 0))} 项变更`,
      ago,
    ].filter(Boolean)
    const item: CatchUpItem = {
      id: `proposal:${proposal.id}`,
      kind: 'proposal',
      proposalId: proposal.id,
      title: oneLine(proposal.summary) || oneLine(proposal.reason) || `提议 ${proposal.id}`,
      detail: detailParts.join(' · '),
    }
    if (ts !== undefined) item.ts = ts
    return item
  })

  /* ---- previews: pending preview_then_accept previews, newest first ---- */
  const previewItems: CatchUpItem[] = (options.previews ?? snapshot.previews ?? [])
    .filter(
      (preview) =>
        Boolean(preview && preview.status === 'pending' && preview.id) &&
        (boardId === null || !preview.board_id || preview.board_id === boardId),
    )
    .sort((a, b) => {
      const byDate = String(b.created_at ?? '').localeCompare(String(a.created_at ?? ''))
      return byDate !== 0 ? byDate : String(a.id).localeCompare(String(b.id))
    })
    .map((preview) => {
      const ts = finite(Date.parse(preview.created_at))
      const ago = ts === undefined ? '' : relativeTimeLabel(ts, now)
      const files = Array.isArray(preview.files) ? preview.files.length : 0
      const item: CatchUpItem = {
        id: `preview:${preview.id}`,
        kind: 'preview',
        previewId: preview.id,
        title: oneLine(preview.description) || `AI 变更预览 ${preview.id}`,
        detail: ['待接受', `${files} 个文件`, ago].filter(Boolean).join(' · '),
      }
      if (ts !== undefined) item.ts = ts
      return item
    })

  /* ---- gates: every waiting_review node, by title ---- */
  const reviewNodes = nodes
    .filter((node): node is NodeSummary => Boolean(node && isAttentionReview(node)))
    .sort((a, b) => titleKey(a).localeCompare(titleKey(b), 'zh') || a.id.localeCompare(b.id))
  const gateItems: CatchUpItem[] = reviewNodes.map((node) => {
    const detailParts = [attentionReviewLabel(node), oneLine(node.next_action)].filter(Boolean)
    if (node.frozen) detailParts.push('已冻结，无法直接审批')
    return {
      id: `gate:${node.id}`,
      kind: 'gate',
      nodeId: node.id,
      title: titleKey(node),
      detail: detailParts.join(' · '),
      canDecide: node.kind === 'gate' && !node.frozen,
    }
  })

  /* ---- issues: blocked before failed, then by title ---- */
  const issueNodes = nodes
    .filter((node): node is NodeSummary => Boolean(node && isAttentionIssue(node)))
    .sort((a, b) => {
      const rank = (node: NodeSummary) => (node.status === 'blocked' ? 0 : 1)
      const byRank = rank(a) - rank(b)
      if (byRank !== 0) return byRank
      return titleKey(a).localeCompare(titleKey(b), 'zh') || a.id.localeCompare(b.id)
    })
  const issueItems: CatchUpItem[] = issueNodes.map((node) => {
    const reason = attentionIssueReason(node)
    return {
      id: `issue:${node.id}`,
      kind: 'issue',
      nodeId: node.id,
      title: titleKey(node),
      detail: reason ? `${statusLabel(node.status)}：${reason}` : statusLabel(node.status),
    }
  })

  return [...unread, ...proposalItems, ...previewItems, ...gateItems, ...issueItems]
}

/* ------------------------------------------------------------------ */
/* 2. Counts, labels and navigation                                    */
/* ------------------------------------------------------------------ */

export function catchUpCounts(items: readonly CatchUpItem[] | null | undefined): CatchUpCounts {
  const counts: CatchUpCounts = { total: 0, unread: 0, proposal: 0, preview: 0, gate: 0, issue: 0 }
  for (const item of items ?? []) {
    if (!item) continue
    counts.total += 1
    if (item.kind in KIND_LABELS) counts[item.kind] += 1
  }
  return counts
}

/** Kind breakdown suffix of the summary line, e.g. ` · 未读 1 · 提议 1 · 待审 1`. */
export function catchUpBreakdownText(items: readonly CatchUpItem[] | null | undefined): string {
  const counts = catchUpCounts(items)
  const parts: string[] = []
  for (const kind of CATCHUP_KINDS) {
    if (counts[kind] > 0) parts.push(`${KIND_LABELS[kind]} ${counts[kind]}`)
  }
  return parts.length > 0 ? ` · ${parts.join(' · ')}` : ''
}

/**
 * Canonical single-line bar text, e.g.
 * `🔔 4 处待回看 · 未读 1 · 提议 1 · 预览 1 · 待审 1`. Empty string when nothing is
 * pending (the bar is hidden then).
 */
export function catchUpSummaryText(items: readonly CatchUpItem[] | null | undefined): string {
  const counts = catchUpCounts(items)
  if (counts.total === 0) return ''
  return `🔔 ${counts.total} 处待回看${catchUpBreakdownText(items)}`
}

/** Item currently highlighted by the bar (falls back to the first one). */
export function resolveCatchUpItem(
  items: readonly CatchUpItem[] | null | undefined,
  currentId: string | null | undefined,
): CatchUpItem | null {
  const list = items ?? []
  if (list.length === 0) return null
  if (currentId) {
    const found = list.find((item) => item && item.id === currentId)
    if (found) return found
  }
  return list[0] ?? null
}

/**
 * `‹ 上一处 / 下一处 ›` target with wrap-around. Returns -1 for an empty list;
 * an unknown `currentId` starts from the first (next) or last (previous) item.
 */
export function nextCatchUpIndex(
  items: readonly CatchUpItem[] | null | undefined,
  currentId: string | null | undefined,
  direction: 'next' | 'prev',
): number {
  const list = items ?? []
  if (list.length === 0) return -1
  const index = currentId ? list.findIndex((item) => item && item.id === currentId) : -1
  const step = direction === 'prev' ? -1 : 1
  if (index < 0) return direction === 'prev' ? list.length - 1 : 0
  return (index + step + list.length) % list.length
}

/** Item at `index`, or null when the index is out of range. */
export function catchUpItemAt(
  items: readonly CatchUpItem[] | null | undefined,
  index: number,
): CatchUpItem | null {
  const list = items ?? []
  if (!Number.isFinite(index)) return null
  const at = Math.trunc(index)
  if (at < 0 || at >= list.length) return null
  return list[at] ?? null
}

/* ------------------------------------------------------------------ */
/* 3. Gate decisions (same payload as the drawer / reject modal)       */
/* ------------------------------------------------------------------ */

type GateDecisionOp = Extract<CanvasOp, { op: 'gate_decision' }>

/**
 * `gate_decision` op for the inline gate actions. Rejection always sends
 * `reopen_loop_back: true` explicitly so the reason + loop-back re-activation
 * is recorded in the board ledger exactly as the reject modal does (core
 * defaults to true; the explicit field keeps the payload self-describing).
 */
export function buildCatchUpGateOp(
  nodeId: string,
  decision: 'approve' | 'reject',
  comment?: string | null,
): GateDecisionOp {
  const id = oneLine(nodeId)
  if (decision === 'approve') {
    return { op: 'gate_decision', node_id: id, decision: 'approve' }
  }
  const reason = oneLine(comment)
  return {
    op: 'gate_decision',
    node_id: id,
    decision: 'reject',
    ...(reason ? { comment: reason } : {}),
    reopen_loop_back: true,
  }
}

/* ------------------------------------------------------------------ */
/* 4. Collapsed state persistence (per board, SSR-safe)                */
/* ------------------------------------------------------------------ */

/** localStorage key holding `{ [boardId]: boolean }`. */
export const CATCHUP_COLLAPSED_STORAGE_KEY = 'dsh-weaveflow:catch-up-collapsed'

/** Minimal storage surface so tests can inject a fake and SSR stays safe. */
export interface CatchUpStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

function defaultStorage(): CatchUpStorage | null {
  try {
    if (typeof localStorage === 'undefined') return null
    const storage = localStorage as unknown as CatchUpStorage
    return typeof storage.getItem === 'function' && typeof storage.setItem === 'function' ? storage : null
  } catch {
    return null
  }
}

/** Tolerant parser: junk fields are dropped instead of throwing. */
export function parseCatchUpCollapsed(raw: unknown): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  if (!raw) return out
  let data: unknown = raw
  if (typeof raw === 'string') {
    try {
      data = JSON.parse(raw)
    } catch {
      return out
    }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return out
  for (const [boardId, value] of Object.entries(data as Record<string, unknown>)) {
    const id = boardId.trim()
    if (!id || typeof value !== 'boolean') continue
    out[id] = value
  }
  return out
}

export function serializeCatchUpCollapsed(state: Record<string, boolean>): string {
  const clean: Record<string, boolean> = {}
  for (const [boardId, value] of Object.entries(state ?? {})) {
    const id = typeof boardId === 'string' ? boardId.trim() : ''
    if (id && typeof value === 'boolean') clean[id] = value
  }
  return JSON.stringify(clean)
}

/** Whether the bar is collapsed for `boardId` (false by default / no storage). */
/** Above this many items the bar starts collapsed (counts stay visible). */
export const CATCHUP_AUTO_COLLAPSE_THRESHOLD = 3

/** First-visit collapse policy: a long queue must not eat the canvas. */
export function defaultCatchUpCollapsed(itemCount: number): boolean {
  return Number.isFinite(itemCount) && itemCount > CATCHUP_AUTO_COLLAPSE_THRESHOLD
}

export function loadCatchUpCollapsed(
  boardId: string | null | undefined,
  storage?: CatchUpStorage | null,
  itemCount = 0,
): boolean {
  const id = typeof boardId === 'string' ? boardId.trim() : ''
  const target = storage === undefined ? defaultStorage() : storage
  const fallback = defaultCatchUpCollapsed(itemCount)
  if (!id || !target) return fallback
  try {
    const raw = target.getItem(CATCHUP_COLLAPSED_STORAGE_KEY)
    if (!raw) return fallback
    const stored = parseCatchUpCollapsed(raw)[id]
    // An explicit expand/collapse always wins over the count-based default.
    return stored === undefined ? fallback : stored === true
  } catch {
    return fallback
  }
}

/** Persist the collapsed flag of one board, keeping the other boards intact. */
export function saveCatchUpCollapsed(
  boardId: string | null | undefined,
  collapsed: boolean,
  storage?: CatchUpStorage | null,
): void {
  const id = typeof boardId === 'string' ? boardId.trim() : ''
  const target = storage === undefined ? defaultStorage() : storage
  if (!id || !target) return
  try {
    const raw = target.getItem(CATCHUP_COLLAPSED_STORAGE_KEY)
    const state = parseCatchUpCollapsed(raw)
    if (state[id] === Boolean(collapsed)) return
    state[id] = Boolean(collapsed)
    target.setItem(CATCHUP_COLLAPSED_STORAGE_KEY, serializeCatchUpCollapsed(state))
  } catch {
    /* quota / private mode: a collapsed bar is a nicety, never fatal */
  }
}
