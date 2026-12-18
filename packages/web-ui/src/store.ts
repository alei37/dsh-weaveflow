/**
 * Per-session canvas store: context + board snapshot + SSE + mutations.
 *
 * One store is shared by the sidebar tab body and the session-header entry for
 * the same session (module singleton keyed by sessionId). The store is
 * reference-counted: when the last consumer detaches, SSE is closed and the
 * store is dropped after a grace period.
 */
import { useMemo, useSyncExternalStore } from 'react'
import { changedNodeIds } from './collab'
import {
  EVENTS_PATH,
  type AssignRequest,
  type AssignResult,
  type BoardCreateRequest,
  type BoardListing,
  type BoardMeta,
  type BoardSnapshot,
  type CanvasError,
  type CanvasEvent,
  type CanvasOp,
  type MarkdownFileListing,
  type NodeDetail,
  type NoteEntry,
  type PatchResult,
  type PreviewDecisionResult,
  type ProposalDecisionResult,
  type SessionInfo,
  type UndoRedoResult,
} from '@dsh-weaveflow/core/protocol'
import * as api from './api'
import { ApiError, toCanvasError } from './api'
import { applyOptimistic } from './optimistic'
import { pushToast } from './toast'

export type Lens = 'status' | 'owner' | 'review'
export type ConnectionStatus = 'idle' | 'connecting' | 'online' | 'reconnecting'
export type StorePhase = 'idle' | 'loading' | 'ready' | 'error'

export interface CanvasStoreState {
  sessionId: string | null
  workspaceKey: string | null
  workspaceRoot: string | null
  phase: StorePhase
  error: CanvasError | null
  boards: BoardListing[]
  defaultBoard: string | null
  activeBoardId: string | null
  snapshot: BoardSnapshot | null
  sessions: SessionInfo[]
  connection: ConnectionStatus
  syncing: boolean
  syncError: CanvasError | null
  refreshTick: number
  lens: Lens
  showThumbs: boolean
  lastContextAt: number
  /** Node ids touched by an external SSE-triggered snapshot refresh (flash ~1.5s). */
  flashNodeIds: string[]
  flashSeq: number
}

interface Prefs {
  lens: Lens
  showThumbs: boolean
}

const PREFS_KEY = 'dsh-weaveflow:prefs'

function loadPrefs(): Prefs {
  try {
    if (typeof localStorage === 'undefined') return { lens: 'status', showThumbs: true }
    const raw = localStorage.getItem(PREFS_KEY)
    const parsed = raw ? (JSON.parse(raw) as Partial<Prefs>) : null
    const lens: Lens = parsed?.lens === 'owner' || parsed?.lens === 'review' ? parsed.lens : 'status'
    return { lens, showThumbs: parsed?.showThumbs !== false }
  } catch {
    return { lens: 'status', showThumbs: true }
  }
}

function savePrefs(prefs: Prefs): void {
  try {
    if (typeof localStorage === 'undefined') return
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs))
  } catch {
    /* storage may be unavailable in private mode */
  }
}

function pickDefaultBoard(boards: BoardListing[], preferred?: string | null): string | null {
  if (boards.length === 0) return null
  if (preferred && boards.some((b) => b.id === preferred)) return preferred
  const active = boards.filter((b) => !b.archived)
  const pool = active.length > 0 ? active : boards
  const pinned = pool.find((b) => b.pinned)
  if (pinned) return pinned.id
  const def = pool.find((b) => b.default)
  if (def) return def.id
  return pool[0]!.id
}

function mergeBoardListing(boards: BoardListing[], snapshot: BoardSnapshot): BoardListing[] {
  const meta: BoardMeta = snapshot.board
  const existing = boards.find((b) => b.id === meta.id)
  const entry: BoardListing = {
    ...(existing ?? {
      id: meta.id,
      title: meta.title,
      path: meta.path,
      pinned: meta.pinned,
      archived: meta.archived,
      node_count: 0,
      done_count: 0,
      paused: false,
      updated_at: snapshot.server_time,
    }),
    title: meta.title,
    path: meta.path,
    pinned: meta.pinned,
    archived: meta.archived,
    node_count: snapshot.nodes.length,
    done_count: snapshot.nodes.filter((n) => n.status === 'done').length,
    paused: snapshot.paused,
    updated_at: snapshot.server_time,
  }
  if (existing) return boards.map((b) => (b.id === meta.id ? entry : b))
  return [...boards, entry]
}

export interface PatchOptions {
  baseRev?: number
  silent?: boolean
  successToast?: string
  /** Disable the local-first snapshot for this patch (defaults to enabled). */
  optimistic?: boolean
  /**
   * Target board. Defaults to the active board, but a queued edit (e.g. a
   * debounced arrow-key nudge) must keep the board it was started on so a
   * board switch inside the quiet window cannot land the ops on the new board.
   */
  boardId?: string
}

const ERROR_TOASTS: Record<string, string> = {
  FROZEN_BY_HUMAN: '目标已被人类冻结，无法修改',
  FORBIDDEN: '当前操作被权限策略拒绝',
  PERMISSION_DENIED: '当前操作被权限策略拒绝',
  NOT_FOUND: '目标已不存在，已刷新画板',
  TICKET_INVALID: '票据无效',
  TICKET_EXPIRED: '票据已过期',
  TICKET_USED: '票据已使用',
  TICKET_SCOPE: '修改超出票据允许的范围',
}

export class CanvasStore {
  private readonly storeKey: string
  private listeners = new Set<() => void>()
  private state: CanvasStoreState
  private started = false
  private refCount = 0
  private teardownTimer: ReturnType<typeof setTimeout> | null = null
  private refreshTimer: ReturnType<typeof setTimeout> | null = null
  private contextTimer: ReturnType<typeof setTimeout> | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private es: EventSource | null = null
  private snapSeq = 0
  private contextSeq = 0
  private contextLoading = false
  private patchChain: Promise<unknown> = Promise.resolve()
  private revs = new Map<string, number>()
  /**
   * Revs produced by this client's own patches/undo. Used to tell external
   * (AI / other session) snapshot updates apart from local edits when marking
   * 「上次查看以来」 unread changes (Stage B1).
   */
  private localRevs = new Map<string, number[]>()
  private pendingBoardId: string | null = null
  private lastBoardId: string | null = null
  private recoveredBoards = new Map<string, number>()
  private notifiedAlerts = new Set<string>()
  private disposed = false
  private lastContextFetch = 0
  private sseRefreshPending = false

  constructor(sessionId: string) {
    const prefs = loadPrefs()
    this.storeKey = sessionId
    this.state = {
      sessionId,
      workspaceKey: null,
      workspaceRoot: null,
      phase: 'idle',
      error: null,
      boards: [],
      defaultBoard: null,
      activeBoardId: null,
      snapshot: null,
      sessions: [],
      connection: 'idle',
      syncing: false,
      syncError: null,
      refreshTick: 0,
      lens: prefs.lens,
      showThumbs: prefs.showThumbs,
      lastContextAt: 0,
      flashNodeIds: [],
      flashSeq: 0,
    }
  }

  /* ---------------------------- subscription --------------------------- */

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getState = (): CanvasStoreState => this.state

  private set(patch: Partial<CanvasStoreState>): void {
    this.state = { ...this.state, ...patch }
    for (const listener of Array.from(this.listeners)) {
      try {
        listener()
      } catch {
        /* a broken listener must not break the store */
      }
    }
  }

  /* ------------------------------ lifecycle ---------------------------- */

  attach(sessionId: string, boardId?: string): void {
    if (this.teardownTimer) {
      clearTimeout(this.teardownTimer)
      this.teardownTimer = null
    }
    this.refCount++
    if (boardId) this.pendingBoardId = boardId
    if (!this.started) {
      void this.init(sessionId)
    } else if (boardId && this.state.workspaceKey && boardId !== this.state.activeBoardId) {
      if (this.state.boards.length === 0) {
        // Context is still loading; init()/refreshContext() will pick the pending board.
        this.pendingBoardId = boardId
      } else if (this.state.boards.some((b) => b.id === boardId)) {
        this.selectBoard(boardId)
      }
    }
  }

  detach(): void {
    this.refCount = Math.max(0, this.refCount - 1)
    if (this.refCount > 0) return
    if (this.teardownTimer) clearTimeout(this.teardownTimer)
    this.teardownTimer = setTimeout(() => {
      this.teardownTimer = null
      if (this.refCount > 0) return
      this.dispose()
      if (getStoreIfPresent(this.storeKey) === this) stores.delete(this.storeKey)
    }, 5000)
  }

  dispose(): void {
    this.disposed = true
    this.closeEvents()
    if (this.refreshTimer) clearTimeout(this.refreshTimer)
    if (this.contextTimer) clearTimeout(this.contextTimer)
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    if (this.teardownTimer) clearTimeout(this.teardownTimer)
    this.refreshTimer = null
    this.contextTimer = null
    this.reconnectTimer = null
    this.teardownTimer = null
    this.snapSeq++
    this.contextSeq++
  }

  /* -------------------------------- init ------------------------------- */

  private async init(sessionId: string): Promise<void> {
    this.started = true
    this.set({ sessionId, phase: 'loading', error: null })
    try {
      const ctx = await api.getContext(sessionId)
      if (this.disposed) return
      if (!ctx.workspaceKey) {
        throw new ApiError({ code: 'NO_WORKSPACE', message: '无法解析当前会话所在的工作区' })
      }
      const boards = Array.isArray(ctx.boards) ? ctx.boards : []
      this.lastContextFetch = Date.now()
      this.set({
        sessionId,
        workspaceKey: ctx.workspaceKey,
        workspaceRoot: ctx.workspaceRoot ?? '',
        boards,
        defaultBoard: ctx.default_board ?? null,
        sessions: Array.isArray(ctx.sessions) ? ctx.sessions : [],
        error: null,
        lastContextAt: Date.now(),
      })
      this.connectEvents(ctx.workspaceKey, sessionId)
      const preferred = this.pendingBoardId ?? this.lastBoardId
      const target = pickDefaultBoard(boards, preferred)
      this.pendingBoardId = null
      if (target) {
        this.lastBoardId = target
        await this.loadBoard(target, 'switch')
      } else {
        this.set({ phase: 'ready', activeBoardId: null, snapshot: null, syncing: false })
      }
    } catch (error) {
      if (this.disposed) return
      const err = toCanvasError(error)
      this.set({ phase: 'error', error: err, syncing: false })
    }
  }

  /* ------------------------------- boards ------------------------------ */

  selectBoard(boardId: string): void {
    if (!this.state.workspaceKey) {
      this.pendingBoardId = boardId
      return
    }
    if (boardId === this.state.activeBoardId && this.state.snapshot) return
    if (this.state.boards.length > 0 && !this.state.boards.some((b) => b.id === boardId)) {
      pushToast(`画板「${boardId}」不存在或已被删除`, 'warning')
      return
    }
    this.pendingBoardId = null
    this.lastBoardId = boardId
    void this.loadBoard(boardId, 'switch')
  }

  private async loadBoard(boardId: string, mode: 'switch' | 'refresh'): Promise<void> {
    const { workspaceKey, sessionId } = this.state
    if (!workspaceKey) return
    const seq = ++this.snapSeq
    const flashBase = mode === 'refresh' ? this.state.snapshot : null
    const flashFromSse = mode === 'refresh' && this.sseRefreshPending
    this.sseRefreshPending = false
    if (mode === 'switch') {
      this.set({ activeBoardId: boardId, snapshot: null, syncing: true, syncError: null, phase: 'loading', error: null, flashNodeIds: [] })
    } else {
      this.set({ syncing: true })
    }
    try {
      const res = await api.getBoard(workspaceKey, boardId, sessionId ?? undefined)
      if (this.disposed || seq !== this.snapSeq) return
      if (this.state.activeBoardId !== boardId) return
      const snap = res.snapshot
      if (!snap || typeof snap !== 'object') {
        throw new ApiError({ code: 'EMPTY_SNAPSHOT', message: '服务未返回有效的画板快照' })
      }
      const rev = typeof snap.rev === 'number' ? snap.rev : 0
      this.revs.set(boardId, Math.max(this.revs.get(boardId) ?? 0, rev))
      const sessions = Array.isArray(res.sessions) && res.sessions.length > 0 ? res.sessions : this.state.sessions
      let flashPatch: Partial<CanvasStoreState> = {}
      if (flashFromSse && flashBase && flashBase.board?.id === snap.board?.id) {
        const changed = changedNodeIds(flashBase, snap)
        if (changed.length > 0) {
          flashPatch = { flashNodeIds: changed, flashSeq: this.state.flashSeq + 1 }
        }
      }
      this.set({
        snapshot: snap,
        phase: 'ready',
        error: null,
        syncError: null,
        syncing: false,
        refreshTick: this.state.refreshTick + 1,
        sessions,
        boards: mergeBoardListing(this.state.boards, snap),
        ...flashPatch,
        lastContextAt: this.state.lastContextAt,
      })
      if (snap.layout_recovered && this.recoveredBoards.get(boardId) !== rev) {
        this.recoveredBoards.set(boardId, rev)
        pushToast('布局文件损坏，已自动恢复为初始布局', 'warning')
      }
    } catch (error) {
      if (this.disposed || seq !== this.snapSeq) return
      const err = toCanvasError(error)
      if (this.state.snapshot && this.state.activeBoardId === boardId) {
        this.set({ syncing: false, syncError: err })
      } else {
        this.set({ phase: 'error', error: err, syncing: false, syncError: null })
      }
    }
  }

  async refreshSnapshot(): Promise<void> {
    const boardId = this.state.activeBoardId
    if (!boardId || !this.state.workspaceKey) return
    await this.loadBoard(boardId, 'refresh')
  }

  scheduleRefresh(delay = 180): void {
    if (this.disposed) return
    if (this.refreshTimer) clearTimeout(this.refreshTimer)
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null
      void this.refreshSnapshot()
    }, delay)
  }

  async refreshContext(): Promise<void> {
    const sessionId = this.state.sessionId
    if (!sessionId || this.contextLoading || this.disposed) return
    this.contextLoading = true
    const seq = ++this.contextSeq
    try {
      const ctx = await api.getContext(sessionId)
      if (this.disposed || seq !== this.contextSeq) return
      const boards = Array.isArray(ctx.boards) ? ctx.boards : []
      const patch: Partial<CanvasStoreState> = {
        boards,
        defaultBoard: ctx.default_board ?? null,
        sessions: Array.isArray(ctx.sessions) ? ctx.sessions : this.state.sessions,
        lastContextAt: Date.now(),
      }
      const active = this.state.activeBoardId
      if (active && !boards.some((b) => b.id === active)) {
        const next = pickDefaultBoard(boards, ctx.default_board)
        if (next) {
          this.set(patch)
          this.lastBoardId = next
          await this.loadBoard(next, 'switch')
          return
        }
        this.snapSeq++
        this.set({ ...patch, activeBoardId: null, snapshot: null, phase: 'ready' })
        return
      }
      if (!active && boards.length > 0) {
        this.set(patch)
        const next = pickDefaultBoard(boards, ctx.default_board)
        if (next) {
          this.lastBoardId = next
          await this.loadBoard(next, 'switch')
        }
        return
      }
      this.set(patch)
    } catch {
      /* context refresh failures are non-fatal; the snapshot remains usable */
    } finally {
      this.contextLoading = false
    }
  }

  scheduleContextRefresh(delay = 1500): void {
    if (this.disposed) return
    if (this.contextTimer) return
    this.contextTimer = setTimeout(() => {
      this.contextTimer = null
      if (Date.now() - this.lastContextFetch < 1000) return
      void this.refreshContext()
    }, delay)
  }

  async createBoard(input: BoardCreateRequest): Promise<{ ok: boolean; board?: BoardMeta; error?: CanvasError }> {
    const { workspaceKey } = this.state
    if (!workspaceKey) return { ok: false, error: { code: 'NO_WORKSPACE', message: '工作区尚未就绪' } }
    try {
      const res = await api.postBoard({
        workspace: workspaceKey,
        action: 'create',
        title: input.title,
        id: input.id,
        path: input.path,
        files: input.files,
        template: input.template,
      })
      const board = res.board
      if (board && res.snapshot) {
        const snap = res.snapshot
        this.snapSeq++
        this.revs.set(board.id, snap.rev ?? 0)
        this.lastBoardId = board.id
        this.set({
          activeBoardId: board.id,
          snapshot: snap,
          phase: 'ready',
          error: null,
          syncError: null,
          syncing: false,
          refreshTick: this.state.refreshTick + 1,
          boards: mergeBoardListing(this.state.boards, snap),
        })
        pushToast(`已创建画板「${board.title}」`, 'success')
        void this.refreshContext()
        return { ok: true, board }
      }
      await this.refreshContext()
      if (board) {
        this.selectBoard(board.id)
        pushToast(`已创建画板「${board.title}」`, 'success')
        return { ok: true, board }
      }
      return { ok: false, error: { code: 'CREATE_FAILED', message: '创建画板失败' } }
    } catch (error) {
      const err = toCanvasError(error)
      pushToast(err.message, 'error')
      return { ok: false, error: err }
    }
  }

  async updateBoardMeta(
    boardId: string,
    patch: { title?: string; pinned?: boolean; archived?: boolean },
  ): Promise<{ ok: boolean; error?: CanvasError }> {
    const { workspaceKey } = this.state
    if (!workspaceKey) return { ok: false, error: { code: 'NO_WORKSPACE', message: '工作区尚未就绪' } }
    try {
      await api.postBoard({ workspace: workspaceKey, action: 'update_meta', board_id: boardId, ...patch })
      pushToast(
        patch.archived === true
          ? '画板已归档'
          : patch.archived === false
            ? '画板已取消归档'
            : patch.pinned === true
              ? '画板已置顶'
              : patch.pinned === false
                ? '已取消置顶'
                : '画板已更新',
        'success',
      )
      await this.refreshContext()
      if (this.state.activeBoardId === boardId) await this.refreshSnapshot()
      return { ok: true }
    } catch (error) {
      const err = toCanvasError(error)
      pushToast(err.message, 'error')
      return { ok: false, error: err }
    }
  }

  async deleteBoard(boardId: string): Promise<{ ok: boolean; error?: CanvasError }> {
    const { workspaceKey } = this.state
    if (!workspaceKey) return { ok: false, error: { code: 'NO_WORKSPACE', message: '工作区尚未就绪' } }
    try {
      await api.postBoard({ workspace: workspaceKey, action: 'delete', board_id: boardId })
      pushToast('画板已删除', 'success')
      this.revs.delete(boardId)
      if (this.state.activeBoardId === boardId) {
        this.snapSeq++
        this.set({ activeBoardId: null, snapshot: null, phase: 'ready' })
      }
      await this.refreshContext()
      return { ok: true }
    } catch (error) {
      const err = toCanvasError(error)
      pushToast(err.message, 'error')
      return { ok: false, error: err }
    }
  }

  /* -------------------------------- patch ------------------------------ */

  /** Remember a rev this client itself produced (bounded per board). */
  private noteLocalRev(boardId: string, rev: number): void {
    if (!boardId || !Number.isFinite(rev)) return
    const list = this.localRevs.get(boardId) ?? []
    if (!list.includes(rev)) list.push(rev)
    if (list.length > 64) list.splice(0, list.length - 64)
    this.localRevs.set(boardId, list)
  }

  /**
   * True when `rev` was produced by one of this client's own mutations, so a
   * snapshot refresh landing on it must not raise unread markers.
   */
  isLocalRev(boardId: string | null | undefined, rev: number): boolean {
    if (!boardId || !Number.isFinite(rev)) return false
    return (this.localRevs.get(boardId) ?? []).includes(rev)
  }

  patch(ops: CanvasOp[], options: PatchOptions = {}): Promise<PatchResult> {
    // Capture target board at call time so a queued patch never lands on a
    // board the user just switched to.
    const workspace = this.state.workspaceKey
    const boardId = options.boardId ?? this.state.activeBoardId
    const sessionId = this.state.sessionId ?? undefined
    const snapshot = boardId === this.state.activeBoardId ? this.state.snapshot : null
    const explicitBaseRev = options.baseRev

    const run = async (): Promise<PatchResult> => {
      if (!workspace || !boardId) {
        return { ok: false, applied: false, board_id: '', error: { code: 'NO_BOARD', message: '当前没有打开的协作画板' } }
      }
      // Resolve the CAS base at execution time so rapid queued edits (holding
      // an arrow key, fast inspector edits, duplicate-then-nudge) use the rev
      // produced by the previous queued patch instead of a stale captured rev.
      const baseRev = explicitBaseRev ?? this.revs.get(boardId) ?? snapshot?.rev
      // Local-first: apply whitelisted single-step ops to the snapshot right
      // away; the authoritative refresh reconciles a few dozen ms later.
      const before = this.state.snapshot
      const optimistic = options.optimistic === false ? null : applyOptimistic(before, ops)
      if (optimistic && this.state.activeBoardId === boardId) this.set({ snapshot: optimistic })
      const rollback = () => {
        if (optimistic && this.state.activeBoardId === boardId && this.state.snapshot === optimistic) {
          this.set({ snapshot: before })
        }
      }
      try {
        const res = await api.postPatch({ workspace, board_id: boardId, base_rev: baseRev, ops, sessionId })
        const result = res.result
        if (result && result.ok && result.applied) {
          if (typeof result.rev === 'number') {
            this.revs.set(boardId, Math.max(this.revs.get(boardId) ?? 0, result.rev))
            this.noteLocalRev(boardId, result.rev)
          }
          if (options.successToast) pushToast(options.successToast, 'success')
          if (this.state.activeBoardId === boardId) this.scheduleRefresh(40)
          return result
        }
        const err = result?.error ?? { code: 'PATCH_FAILED', message: '修改未能应用' }
        rollback()
        this.reportPatchError(err, boardId)
        return result ?? { ok: false, applied: false, board_id: boardId, error: err }
      } catch (error) {
        const err = toCanvasError(error)
        rollback()
        this.reportPatchError(err, boardId)
        return { ok: false, applied: false, board_id: boardId, error: err }
      }
    }

    const next = this.patchChain.then(run, run)
    this.patchChain = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  private reportPatchError(error: CanvasError, boardId: string): void {
    const code = error.code || 'ERROR'
    if (code === 'CONFLICT') {
      const rev = error.current_rev
      pushToast(
        `画板已被其他会话更新${typeof rev === 'number' ? `（服务端 rev ${rev}）` : ''}，已刷新最新内容，请重试`,
        'warning',
      )
      this.revs.delete(boardId)
      if (this.state.activeBoardId === boardId) this.scheduleRefresh(20)
      return
    }
    const friendly = ERROR_TOASTS[code]
    const text = friendly ?? error.message ?? '操作失败'
    pushToast(text, 'error')
    if (this.state.activeBoardId === boardId) this.scheduleRefresh(120)
  }

  async undoRedo(direction: 'undo' | 'redo'): Promise<UndoRedoResult> {
    const { workspaceKey, activeBoardId, snapshot } = this.state
    if (!workspaceKey || !activeBoardId) {
      return { ok: false, error: { code: 'NO_BOARD', message: '当前没有打开的协作画板' } }
    }
    // Chain behind pending patches so undo observes their writes.
    const run = async (): Promise<UndoRedoResult> => {
      try {
        const res = await api.postUndo(workspaceKey, activeBoardId, direction)
        const result = res.result
        if (result && result.ok) {
          if (result.changed === false) {
            pushToast(direction === 'undo' ? '没有可撤销的操作' : '没有可重做的操作', 'info')
          } else {
            pushToast(direction === 'undo' ? '已撤销上一步操作' : '已重做操作', 'success')
          }
          if (typeof result.rev === 'number') {
            this.revs.set(activeBoardId, Math.max(this.revs.get(activeBoardId) ?? 0, result.rev))
            this.noteLocalRev(activeBoardId, result.rev)
          } else {
            this.revs.delete(activeBoardId)
          }
          if (this.state.activeBoardId === activeBoardId) await this.refreshSnapshot()
          return result
        }
        const err = result?.error ?? { code: 'UNDO_FAILED', message: '撤销失败' }
        pushToast(ERROR_TOASTS[err.code] ?? err.message ?? '撤销失败', 'error')
        return result ?? { ok: false, error: err }
      } catch (error) {
        const err = toCanvasError(error)
        this.reportPatchError(err, activeBoardId)
        return { ok: false, error: err }
      }
    }
    const next = this.patchChain.then(run, run)
    this.patchChain = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  async decideProposal(
    proposalId: string,
    decision: 'once' | 'grant' | 'reject',
    reason?: string,
  ): Promise<ProposalDecisionResult> {
    const { workspaceKey, activeBoardId, sessionId } = this.state
    if (!workspaceKey || !activeBoardId) return { ok: false, error: { code: 'NO_BOARD', message: '当前没有打开的协作画板' } }
    try {
      const res = await api.postProposalDecide(
        workspaceKey,
        activeBoardId,
        proposalId,
        decision,
        sessionId ?? undefined,
        reason,
      )
      const result = res.result
      if (result && result.ok) {
        pushToast(
          decision === 'once'
            ? '已批准并应用该提议'
            : decision === 'grant'
              ? '已批准并授权该会话管理此范围'
              : '已拒绝该提议',
          'success',
        )
        if (typeof result.rev === 'number') this.noteLocalRev(activeBoardId, result.rev)
        this.revs.delete(activeBoardId)
        if (this.state.activeBoardId === activeBoardId) await this.refreshSnapshot()
        void this.refreshContext()
        return result
      }
      const err = result?.error ?? { code: 'PROPOSAL_FAILED', message: '处理提议失败' }
      pushToast(ERROR_TOASTS[err.code] ?? err.message ?? '处理提议失败', 'error')
      return result ?? { ok: false, error: err }
    } catch (error) {
      const err = toCanvasError(error)
      this.reportPatchError(err, activeBoardId)
      return { ok: false, error: err }
    }
  }

  async decidePreview(previewId: string, decision: 'accept' | 'reject'): Promise<PreviewDecisionResult> {
    const { workspaceKey, activeBoardId } = this.state
    if (!workspaceKey || !activeBoardId) return { ok: false, error: { code: 'NO_BOARD', message: '当前没有打开的协作画板' } }
    try {
      const res = await api.postPreviewDecide(workspaceKey, activeBoardId, previewId, decision)
      const result = res.result
      if (result && result.ok) {
        pushToast(decision === 'accept' ? '已接受预览并写入画板' : '已拒绝预览，磁盘未变更', 'success')
        if (typeof result.rev === 'number' && decision === 'accept') this.noteLocalRev(activeBoardId, result.rev)
        this.revs.delete(activeBoardId)
        if (this.state.activeBoardId === activeBoardId) await this.refreshSnapshot()
        return result
      }
      const err = result?.error ?? { code: 'PREVIEW_FAILED', message: '处理预览失败' }
      pushToast(ERROR_TOASTS[err.code] ?? err.message ?? '处理预览失败', 'error')
      return result ?? { ok: false, error: err }
    } catch (error) {
      const err = toCanvasError(error)
      this.reportPatchError(err, activeBoardId)
      return { ok: false, error: err }
    }
  }

  async resolveAlert(alertId: string, action: 'rollback' | 'dismiss'): Promise<boolean> {
    const { workspaceKey, activeBoardId } = this.state
    if (!workspaceKey || !activeBoardId) return false
    try {
      const res = await api.postAlert(workspaceKey, activeBoardId, alertId, action)
      const result = res.result
      if (result && result.ok === false) {
        const err = result.error ?? { code: 'ALERT_FAILED', message: '处理告警失败' }
        pushToast(err.message ?? '处理告警失败', 'error')
        return false
      }
      this.notifiedAlerts.delete(alertId)
      pushToast(action === 'rollback' ? '已回滚被修改的文件' : '已忽略该告警', 'success')
      this.revs.delete(activeBoardId)
      if (this.state.activeBoardId === activeBoardId) await this.refreshSnapshot()
      return true
    } catch (error) {
      const err = toCanvasError(error)
      pushToast(err.message, 'error')
      return false
    }
  }

  async appendNote(
    nodeId: string,
    input: { text: string; kind?: NoteEntry['kind']; verdict?: NoteEntry['verdict']; data?: unknown },
  ): Promise<{ ok: boolean; note?: NoteEntry; error?: CanvasError }> {
    const { workspaceKey, activeBoardId } = this.state
    if (!workspaceKey || !activeBoardId) return { ok: false, error: { code: 'NO_BOARD', message: '当前没有打开的协作画板' } }
    try {
      const res = await api.postNote({
        workspace: workspaceKey,
        board_id: activeBoardId,
        node_id: nodeId,
        text: input.text,
        kind: input.kind,
        verdict: input.verdict,
        data: input.data,
      })
      pushToast('批注已添加', 'success')
      if (this.state.activeBoardId === activeBoardId) this.scheduleRefresh(20)
      return { ok: true, note: res.note }
    } catch (error) {
      const err = toCanvasError(error)
      pushToast(ERROR_TOASTS[err.code] ?? err.message, 'error')
      return { ok: false, error: err }
    }
  }

  async assign(request: Omit<AssignRequest, 'board_id'> & { board_id?: string }): Promise<AssignResult> {
    const { workspaceKey, activeBoardId, sessionId } = this.state
    if (!workspaceKey || !activeBoardId) return { ok: false, error: { code: 'NO_BOARD', message: '当前没有打开的协作画板' } }
    const payload: AssignRequest = {
      ...request,
      board_id: request.board_id ?? activeBoardId,
      session_id: request.session_id ?? sessionId ?? undefined,
    }
    try {
      const res = await api.postAssign(workspaceKey, sessionId ?? undefined, payload)
      const result = res.result
      if (result && result.ok) {
        this.scheduleRefresh(60)
        return result
      }
      return result ?? { ok: false, error: { code: 'ASSIGN_FAILED', message: '指派失败' } }
    } catch (error) {
      const err = toCanvasError(error)
      return { ok: false, error: err }
    }
  }

  async fetchNode(nodeId: string): Promise<NodeDetail> {
    const { workspaceKey, activeBoardId, sessionId } = this.state
    if (!workspaceKey || !activeBoardId) {
      throw new ApiError({ code: 'NO_BOARD', message: '当前没有打开的协作画板' })
    }
    const res = await api.getNode(workspaceKey, activeBoardId, nodeId, sessionId ?? undefined)
    if (!res.detail) throw new ApiError({ code: 'EMPTY_DETAIL', message: '服务未返回节点详情' })
    return res.detail
  }

  async scanFiles(): Promise<MarkdownFileListing['files']> {
    const { workspaceKey } = this.state
    if (!workspaceKey) throw new ApiError({ code: 'NO_WORKSPACE', message: '工作区尚未就绪' })
    const res = await api.getFiles(workspaceKey)
    return Array.isArray(res.files) ? res.files : []
  }

  /* -------------------------------- prefs ------------------------------ */

  setLens(lens: Lens): void {
    if (this.state.lens === lens) return
    this.set({ lens })
    savePrefs({ lens, showThumbs: this.state.showThumbs })
  }

  setShowThumbs(showThumbs: boolean): void {
    if (this.state.showThumbs === showThumbs) return
    this.set({ showThumbs })
    savePrefs({ lens: this.state.lens, showThumbs })
  }

  /* --------------------------------- SSE ------------------------------- */

  private connectEvents(workspaceKey: string, sessionId: string): void {
    this.closeEvents()
    if (typeof EventSource === 'undefined') {
      this.set({ connection: 'reconnecting' })
      return
    }
    const url = `${EVENTS_PATH}?workspace=${encodeURIComponent(workspaceKey)}&sessionId=${encodeURIComponent(sessionId)}`
    let es: EventSource
    try {
      es = new EventSource(url)
    } catch {
      this.set({ connection: 'reconnecting' })
      this.scheduleReconnect(workspaceKey, sessionId)
      return
    }
    this.es = es
    this.set({ connection: 'connecting' })
    es.onopen = () => {
      if (this.es !== es) return
      this.set({ connection: 'online' })
    }
    es.onerror = () => {
      if (this.es !== es) return
      this.set({ connection: 'reconnecting' })
      if (es.readyState === 2) {
        this.closeEvents()
        this.scheduleReconnect(workspaceKey, sessionId)
      }
    }
    const onEvent = (raw: Event, hello: boolean) => {
      if (this.es !== es) return
      this.set({ connection: 'online' })
      this.handleServerEvent(raw as MessageEvent, hello)
    }
    es.addEventListener('hello', (e) => onEvent(e, true))
    es.addEventListener('change', (e) => onEvent(e, false))
  }

  private scheduleReconnect(workspaceKey: string, sessionId: string): void {
    if (this.disposed || this.reconnectTimer) return
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (this.disposed || this.refCount <= 0) return
      if (this.state.workspaceKey) this.connectEvents(workspaceKey, sessionId)
    }, 3000)
  }

  private closeEvents(): void {
    if (this.es) {
      try {
        this.es.close()
      } catch {
        /* ignore */
      }
      this.es = null
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }

  private handleServerEvent(raw: MessageEvent, hello: boolean): void {
    let event: CanvasEvent | null = null
    try {
      event = JSON.parse(String(raw.data)) as CanvasEvent
    } catch {
      event = null
    }
    if (hello) {
      this.scheduleRefresh(40)
      this.scheduleContextRefresh(1000)
      return
    }
    if (event?.alert && event.alert.id && !this.notifiedAlerts.has(event.alert.id)) {
      this.notifiedAlerts.add(event.alert.id)
      pushToast(`画布告警：${event.alert.message}`, 'warning', {
        action: { label: '查看', run: () => pushToast('可在画布工具栏的「提议与告警」面板中处理告警', 'info') },
      })
    }
    const boardId = event?.board_id
    const active = this.state.activeBoardId
    if (!boardId || boardId === active) {
      if (!hello) this.sseRefreshPending = true
      this.scheduleRefresh(hello ? 40 : 220)
    }
    this.scheduleContextRefresh(1800)
  }
}

/* ---------------------------------------------------------------------- */
/* Registry                                                                */
/* ---------------------------------------------------------------------- */

const stores = new Map<string, CanvasStore>()

function getStoreIfPresent(key: string): CanvasStore | undefined {
  return stores.get(key)
}

export function getStore(sessionId: string): CanvasStore {
  let store = stores.get(sessionId)
  if (!store) {
    store = new CanvasStore(sessionId)
    stores.set(sessionId, store)
  }
  return store
}

/** React hook: resolve the shared store for a session, attach, and subscribe. */
export function useCanvasStore(
  sessionId: string | undefined | null,
  boardId?: string,
): { store: CanvasStore; state: CanvasStoreState } {
  const sid = sessionId || '__no_session__'
  const store = useMemo(() => getStore(sid), [sid])
  const state = useSyncExternalStore(store.subscribe, store.getState, store.getState)

  // Attach/detach is intentionally not a hook that re-runs on every boardId
  // change: the tab body calls it in its own effect with its initial params.
  return { store, state }
}

/** Attach the store with an optional initial board, returning the detach fn. */
export function attachStore(store: CanvasStore, sessionId: string, boardId?: string): () => void {
  store.attach(sessionId, boardId)
  return () => store.detach()
}

export { loadPrefs, savePrefs, pickDefaultBoard }
