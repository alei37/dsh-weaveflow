/**
 * Per-board 「上次查看以来」 ledger for external / AI changes (Stage B1).
 *
 * Pure module: no React, no DOM, no timers. Time is always passed in as
 * `nowMs`/`ts` so tests and SSR stay deterministic; the only optional
 * side-effecting helpers are `loadRecentChanges` / `saveRecentChanges`, which
 * take an injectable storage and silently no-op when it is unavailable
 * (private mode / server render).
 *
 * The state is a small immutable value: callers keep it in `useState` and the
 * helpers return either the same reference (nothing changed) or a new one, so
 * React can skip renders cheaply.
 */
import { statusLabel, type BoardSnapshot, type NodeSummary } from '@dsh-weaveflow/core/protocol'
import { truncate } from './util'

export interface RecentChangeInput {
  nodeId: string
  title?: string | null
  /** Display label of who changed the node, e.g. a session title or `外部变更`. */
  actorLabel?: string | null
  /** One-line description of what changed (see {@link describeNodeChange}). */
  summary?: string | null
}

export interface RecentChangeEntry {
  nodeId: string
  title: string
  actorLabel: string
  summary: string
  ts: number
}

export interface BoardRecentChanges {
  /** Unread marker per node id (how many external changes accumulated). */
  unread: Record<string, number>
  /** Latest-first timeline, capped at {@link MAX_RECENT_ENTRIES}. */
  entries: RecentChangeEntry[]
}

export interface RecentChangesState {
  version: number
  boards: Record<string, BoardRecentChanges>
}

/** How many timeline entries one board keeps (`~20` as specified). */
export const MAX_RECENT_ENTRIES = 20
export const RECENT_CHANGES_VERSION = 1
export const RECENT_CHANGES_STORAGE_KEY = 'dsh-weaveflow:recent-changes'

/** Minimal storage surface so tests can inject a fake and SSR stays safe. */
export interface RecentChangesStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

const DEFAULT_ACTOR = '外部变更'
const DEFAULT_SUMMARY = '内容已更新'
const EMPTY_BOARD: BoardRecentChanges = { unread: {}, entries: [] }

export function createRecentChanges(): RecentChangesState {
  return { version: RECENT_CHANGES_VERSION, boards: {} }
}

function boardState(state: RecentChangesState | null | undefined, boardId: string): BoardRecentChanges {
  if (!state || !boardId) return EMPTY_BOARD
  const board = state.boards?.[boardId]
  if (!board) return EMPTY_BOARD
  return {
    unread: board.unread && typeof board.unread === 'object' ? board.unread : {},
    entries: Array.isArray(board.entries) ? board.entries : [],
  }
}

function cleanLabel(value: string | null | undefined, fallback: string): string {
  const text = typeof value === 'string' ? value.trim() : ''
  return text || fallback
}

/**
 * Record a batch of external changes for one board: every node gets one more
 * unread marker and the entries are prepended to the latest-first timeline
 * (capped at {@link MAX_RECENT_ENTRIES}). Duplicate node ids in one batch are
 * collapsed so a single refresh never doubles the marker.
 */
export function recordExternalChanges(
  state: RecentChangesState,
  input: { boardId: string; changes: RecentChangeInput[]; ts: number },
): RecentChangesState {
  const boardId = typeof input?.boardId === 'string' ? input.boardId.trim() : ''
  if (!boardId) return state
  const changes = Array.isArray(input.changes) ? input.changes : []
  const ts = Number.isFinite(input.ts) ? (input.ts as number) : 0
  const current = boardState(state, boardId)
  const unread = { ...current.unread }
  const fresh: RecentChangeEntry[] = []
  const seen = new Set<string>()
  for (const change of changes) {
    if (!change || typeof change.nodeId !== 'string') continue
    const nodeId = change.nodeId.trim()
    if (!nodeId || seen.has(nodeId)) continue
    seen.add(nodeId)
    unread[nodeId] = (unread[nodeId] ?? 0) + 1
    fresh.push({
      nodeId,
      title: cleanLabel(change.title, nodeId),
      actorLabel: cleanLabel(change.actorLabel, DEFAULT_ACTOR),
      summary: cleanLabel(change.summary, DEFAULT_SUMMARY),
      ts,
    })
  }
  if (fresh.length === 0) return state
  const entries = [...fresh, ...current.entries].slice(0, MAX_RECENT_ENTRIES)
  return {
    ...state,
    version: RECENT_CHANGES_VERSION,
    boards: { ...state.boards, [boardId]: { unread, entries } },
  }
}

/** Clear the unread marker of specific nodes; the timeline is kept as history. */
export function markNodesRead(
  state: RecentChangesState,
  boardId: string,
  nodeIds: Iterable<string>,
): RecentChangesState {
  const current = boardState(state, boardId)
  if (Object.keys(current.unread).length === 0) return state
  const nextUnread = { ...current.unread }
  let changed = false
  for (const raw of nodeIds) {
    const nodeId = typeof raw === 'string' ? raw.trim() : ''
    if (!nodeId || nextUnread[nodeId] === undefined) continue
    delete nextUnread[nodeId]
    changed = true
  }
  if (!changed) return state
  return { ...state, boards: { ...state.boards, [boardId]: { unread: nextUnread, entries: current.entries } } }
}

/** 「标记已读」: clear every unread marker of the board. */
export function markBoardRead(state: RecentChangesState, boardId: string): RecentChangesState {
  const current = boardState(state, boardId)
  if (Object.keys(current.unread).length === 0) return state
  return {
    ...state,
    boards: { ...state.boards, [boardId]: { unread: {}, entries: current.entries } },
  }
}

/** Number of nodes with at least one unread external change on the board. */
export function unreadCount(state: RecentChangesState, boardId: string): number {
  return Object.keys(boardState(state, boardId).unread).length
}

/** Unread node ids in timeline (latest-first) order. */
export function unreadNodeIds(state: RecentChangesState, boardId: string): string[] {
  const current = boardState(state, boardId)
  const out: string[] = []
  const seen = new Set<string>()
  for (const entry of current.entries) {
    if (!entry || !(entry.nodeId in current.unread) || seen.has(entry.nodeId)) continue
    seen.add(entry.nodeId)
    out.push(entry.nodeId)
  }
  // Defensive: an unread id whose timeline entry was capped away still counts.
  for (const nodeId of Object.keys(current.unread)) {
    if (!seen.has(nodeId)) {
      seen.add(nodeId)
      out.push(nodeId)
    }
  }
  return out
}

/** Node ids the 「聚焦最近变动」 transient filter should highlight. */
export function focusNodeIds(state: RecentChangesState, boardId: string): string[] {
  return unreadNodeIds(state, boardId)
}

/** Latest recorded change for one node, or null. */
export function latestEntryFor(
  state: RecentChangesState,
  boardId: string,
  nodeId: string,
): RecentChangeEntry | null {
  if (!nodeId) return null
  for (const entry of boardState(state, boardId).entries) {
    if (entry && entry.nodeId === nodeId) return entry
  }
  return null
}

/**
 * Compact relative timestamp that never reads the clock: pass `nowMs` in so
 * callers and tests stay deterministic.
 */
export function relativeTimeLabel(ts: number, nowMs: number): string {
  if (!Number.isFinite(ts)) return ''
  const now = Number.isFinite(nowMs) ? nowMs : 0
  const diff = Math.max(0, now - ts)
  if (diff < 45_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.max(1, Math.round(diff / 60_000))} 分钟前`
  if (diff < 86_400_000) return `${Math.max(1, Math.round(diff / 3_600_000))} 小时前`
  if (diff < 7 * 86_400_000) return `${Math.max(1, Math.round(diff / 86_400_000))} 天前`
  const date = new Date(ts)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/**
 * `AI · 2 分钟前 · 状态改为 进行中` for card tooltips / hover summaries.
 * Pass `nowMs` explicitly for deterministic rendering/tests; the `Date.now()`
 * default is only for one-off consumers.
 */
export function formatRecentChange(entry: RecentChangeEntry | null | undefined, nowMs: number = Date.now()): string {
  if (!entry) return ''
  const actor = cleanLabel(entry.actorLabel, DEFAULT_ACTOR)
  const ago = relativeTimeLabel(entry.ts, nowMs)
  const summary = cleanLabel(entry.summary, DEFAULT_SUMMARY)
  return [actor, ago, summary].filter(Boolean).join(' · ')
}

/**
 * One-line description of what changed between two snapshots of the same node.
 * Kept deterministic and terse: it ends up in a tooltip next to the unread dot.
 */
export function describeNodeChange(
  before: NodeSummary | null | undefined,
  after: NodeSummary | null | undefined,
): string {
  if (!after) return '节点已移除'
  if (!before) return '新增节点'
  const parts: string[] = []
  if (before.status !== after.status) parts.push(`状态改为 ${statusLabel(after.status)}`)
  if ((before.title ?? '') !== (after.title ?? '')) parts.push(`标题改为「${truncate(after.title ?? '', 24)}」`)
  if ((before.summary ?? '') !== (after.summary ?? '')) parts.push('摘要已更新')
  if ((before.owner_session ?? null) !== (after.owner_session ?? null)) parts.push('负责人变更')
  if (Boolean(before.frozen) !== Boolean(after.frozen)) parts.push(after.frozen ? '已冻结' : '已解冻')
  if (parts.length === 0) parts.push(DEFAULT_SUMMARY)
  return parts.join(' · ')
}

export interface RecentFocusMatch {
  active: boolean
  nodeIds: Set<string>
  edgeIds: Set<string>
}

/**
 * Transient 「聚焦最近变动」 dim target: only unread nodes stay highlighted and
 * an edge stays visible only when both endpoints are unread. Returns
 * `active: false` when nothing unread is present on the board, so callers fall
 * back to the regular status filter.
 */
export function recentFocusMatch(
  snapshot: BoardSnapshot | null | undefined,
  nodeIds: Iterable<string>,
): RecentFocusMatch {
  const wanted = new Set<string>()
  for (const id of nodeIds) if (typeof id === 'string' && id) wanted.add(id)
  const present = new Set<string>()
  for (const node of snapshot?.nodes ?? []) {
    if (node && wanted.has(node.id)) present.add(node.id)
  }
  const edgeIds = new Set<string>()
  for (const edge of snapshot?.edges ?? []) {
    if (edge && present.has(edge.from) && present.has(edge.to)) edgeIds.add(edge.id)
  }
  return { active: present.size > 0, nodeIds: present, edgeIds }
}

/* ------------------------------------------------------------------ */
/* Optional persistence (localStorage by default, injectable for tests) */
/* ------------------------------------------------------------------ */

function defaultStorage(): RecentChangesStorage | null {
  try {
    if (typeof localStorage === 'undefined') return null
    const storage = localStorage as unknown as RecentChangesStorage
    return typeof storage.getItem === 'function' && typeof storage.setItem === 'function' ? storage : null
  } catch {
    return null
  }
}

export function serializeRecentChanges(state: RecentChangesState): string {
  return JSON.stringify(state)
}

/** Tolerant parser: junk fields are dropped instead of throwing. */
export function parseRecentChanges(raw: unknown): RecentChangesState {
  const state = createRecentChanges()
  if (!raw) return state
  let data: unknown = raw
  if (typeof raw === 'string') {
    try {
      data = JSON.parse(raw)
    } catch {
      return state
    }
  }
  if (!data || typeof data !== 'object') return state
  const boards = (data as { boards?: unknown }).boards
  if (!boards || typeof boards !== 'object') return state
  for (const [boardId, value] of Object.entries(boards as Record<string, unknown>)) {
    if (!boardId || !value || typeof value !== 'object') continue
    const rawBoard = value as { unread?: unknown; entries?: unknown }
    const unread: Record<string, number> = {}
    if (rawBoard.unread && typeof rawBoard.unread === 'object') {
      for (const [nodeId, count] of Object.entries(rawBoard.unread as Record<string, unknown>)) {
        const value = typeof count === 'number' ? count : Number(count)
        if (!nodeId || !Number.isFinite(value) || value <= 0) continue
        unread[nodeId] = Math.floor(value)
      }
    }
    const entries: RecentChangeEntry[] = []
    if (Array.isArray(rawBoard.entries)) {
      for (const entry of rawBoard.entries) {
        if (!entry || typeof entry !== 'object') continue
        const item = entry as Partial<RecentChangeEntry>
        if (typeof item.nodeId !== 'string' || !item.nodeId) continue
        const ts = typeof item.ts === 'number' && Number.isFinite(item.ts) ? item.ts : 0
        entries.push({
          nodeId: item.nodeId,
          title: cleanLabel(item.title, item.nodeId),
          actorLabel: cleanLabel(item.actorLabel, DEFAULT_ACTOR),
          summary: cleanLabel(item.summary, DEFAULT_SUMMARY),
          ts,
        })
        if (entries.length >= MAX_RECENT_ENTRIES) break
      }
    }
    if (Object.keys(unread).length === 0 && entries.length === 0) continue
    state.boards[boardId] = { unread, entries }
  }
  return state
}

export function loadRecentChanges(storage?: RecentChangesStorage | null): RecentChangesState {
  const target = storage === undefined ? defaultStorage() : storage
  if (!target) return createRecentChanges()
  try {
    const raw = target.getItem(RECENT_CHANGES_STORAGE_KEY)
    return raw ? parseRecentChanges(raw) : createRecentChanges()
  } catch {
    return createRecentChanges()
  }
}

export function saveRecentChanges(state: RecentChangesState, storage?: RecentChangesStorage | null): void {
  const target = storage === undefined ? defaultStorage() : storage
  if (!target) return
  try {
    target.setItem(RECENT_CHANGES_STORAGE_KEY, serializeRecentChanges(state))
  } catch {
    /* quota / private mode: unread markers are a nicety, never fatal */
  }
}
