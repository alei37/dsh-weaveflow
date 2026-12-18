/** Typed HTTP client for the `dsh-weaveflow` host plugin routes. */
import {
  API_PREFIX,
  type AclAutoGrant,
  type AclConfig,
  type AclMode,
  type ActivityEntry,
  type Alert,
  type AssignRequest,
  type AssignResult,
  type BoardCreateRequest,
  type BoardCreateResult,
  type BoardListing,
  type BoardMeta,
  type BoardSnapshot,
  type Capability,
  type CanvasError,
  type CanvasOp,
  type MarkdownFileListing,
  type NodeDetail,
  type PatchResult,
  type PreviewDecisionResult,
  type ProposalDecisionResult,
  type RolesConfig,
  type SessionInfo,
} from '@dsh-weaveflow/core/protocol'
import { exportFilenameFromDisposition, fallbackExportFilename } from './export-actions'

export class ApiError extends Error {
  readonly code: string
  readonly canvasError: CanvasError
  readonly status: number

  constructor(canvasError: CanvasError, status = 0) {
    super(canvasError.message || canvasError.code || '请求失败')
    this.name = 'ApiError'
    this.code = canvasError.code
    this.canvasError = canvasError
    this.status = status
  }
}

export function toCanvasError(error: unknown): CanvasError {
  if (error instanceof ApiError) return error.canvasError
  if (error && typeof error === 'object') {
    const anyErr = error as { error?: CanvasError; code?: string; message?: string }
    if (anyErr.error && typeof anyErr.error === 'object' && typeof anyErr.error.code === 'string') return anyErr.error
    if (typeof anyErr.code === 'string' && typeof anyErr.message === 'string') {
      return { code: anyErr.code, message: anyErr.message }
    }
    if (typeof anyErr.message === 'string') return { code: 'ERROR', message: anyErr.message }
  }
  return { code: 'ERROR', message: typeof error === 'string' ? error : '请求失败' }
}

function buildUrl(path: string, params?: Record<string, string | number | boolean | undefined | null>): string {
  const base = path.startsWith('http') || path.startsWith('/api/') ? path : `${API_PREFIX}${path}`
  if (!params) return base
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue
    search.set(key, String(value))
  }
  const query = search.toString()
  return query ? `${base}?${query}` : base
}

interface RequestOptions {
  method?: 'GET' | 'POST'
  body?: unknown
  params?: Record<string, string | number | boolean | undefined | null>
  timeoutMs?: number
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { method = 'GET', body, params, timeoutMs = 30_000 } = options
  const url = buildUrl(path, params)
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : undefined
  const timer = controller && timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : undefined
  let response: Response
  try {
    response = await fetch(url, {
      method,
      credentials: 'same-origin',
      cache: 'no-store',
      headers: {
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller?.signal,
    })
  } catch (error) {
    if (timer) clearTimeout(timer)
    const aborted = error && typeof error === 'object' && (error as { name?: string }).name === 'AbortError'
    throw new ApiError({
      code: aborted ? 'TIMEOUT' : 'NETWORK',
      message: aborted ? '画布服务响应超时，请稍后重试' : '无法连接画布服务（请确认 DSH 服务仍在运行）',
    })
  }
  if (timer) clearTimeout(timer)
  let text = ''
  try {
    text = await response.text()
  } catch {
    text = ''
  }
  let data: any = null
  if (text) {
    try {
      data = JSON.parse(text)
    } catch {
      throw new ApiError(
        { code: 'BAD_RESPONSE', message: `画布服务返回了无法解析的响应（HTTP ${response.status}）` },
        response.status,
      )
    }
  }
  if (!response.ok) {
    const err = data && typeof data === 'object' ? data.error : undefined
    const canvasError: CanvasError =
      err && typeof err === 'object'
        ? {
            code: typeof err.code === 'string' ? err.code : `HTTP_${response.status}`,
            message: typeof err.message === 'string' ? err.message : `请求失败（HTTP ${response.status}）`,
            details: err.details,
            current_rev: err.current_rev,
          }
        : { code: `HTTP_${response.status}`, message: `请求失败（HTTP ${response.status}）` }
    throw new ApiError(canvasError, response.status)
  }
  if (data && typeof data === 'object' && data.ok === false) {
    const err = data.error
    throw new ApiError(
      err && typeof err === 'object'
        ? {
            code: typeof err.code === 'string' ? err.code : 'ERROR',
            message: typeof err.message === 'string' ? err.message : '请求失败',
            details: err.details,
            current_rev: err.current_rev,
          }
        : { code: 'ERROR', message: '请求失败' },
      response.status,
    )
  }
  return data as T
}

/* ------------------------------------------------------------------ */
/* Response shapes from docs/INTERNAL_API.md §2                        */
/* ------------------------------------------------------------------ */

export interface ContextResponse {
  ok: boolean
  sessionId: string
  workspaceKey: string
  workspaceRoot: string
  session_title?: string
  default_board: string | null
  boards: BoardListing[]
  session?: SessionInfo
  sessions: SessionInfo[]
}

export interface BoardResponse {
  ok: boolean
  snapshot: BoardSnapshot
  sessions: SessionInfo[]
}

export interface ActivityResponse {
  ok: boolean
  board_id: string
  rev: number
  entries: ActivityEntry[]
}

export interface NodeResponse {
  ok: boolean
  detail: NodeDetail
}

export interface FilesResponse {
  ok: boolean
  files: MarkdownFileListing['files']
}

export interface BoardCreateResponse extends BoardCreateResult {
  snapshot?: BoardSnapshot
}

/* ------------------------------------------------------------------ */
/* Endpoints                                                           */
/* ------------------------------------------------------------------ */

export function getContext(sessionId: string): Promise<ContextResponse> {
  return request<ContextResponse>('/context', { params: { sessionId } })
}

export function getBoard(workspace: string, board: string, sessionId?: string): Promise<BoardResponse> {
  return request<BoardResponse>('/board', { params: { workspace, board, sessionId } })
}

/**
 * URL of the read-only JSON Canvas export endpoint. Exposed for tests and
 * error reporting; the browser panel uses {@link exportBoard}.
 */
export function exportBoardUrl(workspace: string, board: string, sessionId?: string): string {
  return buildUrl('/board/export', { format: 'jsoncanvas', workspace, board, sessionId })
}

/**
 * Download the board as a JSON Canvas 1.0 document.
 *
 * The endpoint answers with `application/json` + `content-disposition`, not
 * the usual `{ ok, ... }` envelope, so this bypasses {@link request}: it keeps
 * the raw body and the server-chosen filename (falling back to
 * `<board>.canvas`).
 */
export async function exportBoard(
  workspace: string,
  board: string,
  sessionId?: string,
): Promise<{ filename: string; text: string }> {
  const url = exportBoardUrl(workspace, board, sessionId)
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : undefined
  const timer = controller ? setTimeout(() => controller.abort(), 30_000) : undefined
  let response: Response
  try {
    response = await fetch(url, {
      method: 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
      signal: controller?.signal,
    })
  } catch (error) {
    if (timer) clearTimeout(timer)
    const aborted = error && typeof error === 'object' && (error as { name?: string }).name === 'AbortError'
    throw new ApiError({
      code: aborted ? 'TIMEOUT' : 'NETWORK',
      message: aborted ? '导出响应超时，请稍后重试' : '无法连接画布服务（请确认 DSH 服务仍在运行）',
    })
  }
  if (timer) clearTimeout(timer)
  if (!response.ok) {
    let code = `HTTP_${response.status}`
    let message = `导出失败（HTTP ${response.status}）`
    try {
      const body = await response.text()
      const data = body ? JSON.parse(body) : null
      const err = data && typeof data === 'object' ? data.error : null
      if (err && typeof err === 'object') {
        code = typeof err.code === 'string' ? err.code : code
        message = typeof err.message === 'string' ? err.message : message
      }
    } catch {
      /* keep the generic HTTP message */
    }
    throw new ApiError({ code, message }, response.status)
  }
  const text = await response.text()
  const filename = exportFilenameFromDisposition(
    response.headers?.get?.('content-disposition') ?? null,
    fallbackExportFilename(board),
  )
  return { filename, text }
}

export function getNode(workspace: string, board: string, node: string, sessionId?: string): Promise<NodeResponse> {
  return request<NodeResponse>('/node', { params: { workspace, board, node, sessionId } })
}

export function getActivity(
  workspace: string,
  board: string | undefined,
  sessionId?: string,
  limit = 30,
): Promise<ActivityResponse> {
  return request<ActivityResponse>('/activity', {
    params: { workspace, board: board ?? undefined, sessionId, limit },
    timeoutMs: 12_000,
  })
}

export function getFiles(workspace: string): Promise<FilesResponse> {
  return request<FilesResponse>('/files', { params: { workspace }, timeoutMs: 20_000 })
}

export function postPatch(input: {
  workspace: string
  board_id: string
  base_rev?: number
  ops: CanvasOp[]
  ticket_id?: string
  sessionId?: string
}): Promise<{ ok: boolean; result: PatchResult }> {
  return request('/patch', { method: 'POST', body: input })
}

export function postBoard(input: BoardCreateRequest & {
  workspace: string
  action: 'create'
}): Promise<BoardCreateResponse>
export function postBoard(input: {
  workspace: string
  action: 'update_meta'
  board_id: string
  title?: string
  pinned?: boolean
  archived?: boolean
}): Promise<{ ok: boolean }>
export function postBoard(input: {
  workspace: string
  action: 'delete'
  board_id: string
}): Promise<{ ok: boolean }>
export function postBoard(input: any): Promise<any> {
  return request('/board', { method: 'POST', body: input })
}

export function postUndo(
  workspace: string,
  board_id: string,
  direction: 'undo' | 'redo',
): Promise<{ ok: boolean; result: import('@dsh-weaveflow/core/protocol').UndoRedoResult }> {
  return request('/undo', { method: 'POST', body: { workspace, board_id, direction } })
}

export function postProposalDecide(
  workspace: string,
  board_id: string,
  proposal_id: string,
  decision: 'once' | 'grant' | 'reject',
  session_id?: string,
  reason?: string,
): Promise<{ ok: boolean; result: ProposalDecisionResult }> {
  const trimmedReason = typeof reason === 'string' ? reason.trim() : ''
  return request('/proposal/decide', {
    method: 'POST',
    body: {
      workspace,
      board_id,
      proposal_id,
      decision,
      ...(session_id ? { session_id } : {}),
      ...(trimmedReason ? { reason: trimmedReason } : {}),
    },
  })
}

export function postPreviewDecide(
  workspace: string,
  board_id: string,
  preview_id: string,
  decision: 'accept' | 'reject',
): Promise<{ ok: boolean; result: PreviewDecisionResult }> {
  return request('/preview/decide', {
    method: 'POST',
    body: { workspace, board_id, preview_id, decision },
  })
}

export function postNote(input: {
  workspace: string
  board_id: string
  node_id: string
  text: string
  kind?: import('@dsh-weaveflow/core/protocol').NoteEntry['kind']
  verdict?: import('@dsh-weaveflow/core/protocol').NoteEntry['verdict']
  data?: unknown
}): Promise<{ ok: boolean; note?: import('@dsh-weaveflow/core/protocol').NoteEntry }> {
  return request('/note', { method: 'POST', body: input })
}

export function postAssign(
  workspace: string,
  sessionId: string | undefined,
  payload: AssignRequest,
): Promise<{ ok: boolean; result: AssignResult }> {
  const body: Record<string, unknown> = {
    workspace,
    sessionId,
    board_id: payload.board_id,
    session_id: payload.session_id ?? sessionId,
    target_session: payload.target_session,
    references: payload.references,
    instruction: payload.instruction,
    review_mode: payload.review_mode,
    deliver: payload.deliver,
  }
  if (payload.allowed_capabilities) body.allowed_capabilities = payload.allowed_capabilities
  if (payload.include_image !== undefined) body.include_image = payload.include_image
  if (payload.ttl_seconds !== undefined) body.ttl_seconds = payload.ttl_seconds
  return request('/assign', { method: 'POST', body, timeoutMs: 60_000 })
}

export function postAlert(
  workspace: string,
  board_id: string,
  alert_id: string,
  action: 'rollback' | 'dismiss',
): Promise<{ ok: boolean; result?: { ok?: boolean; error?: CanvasError } }> {
  return request('/alert', { method: 'POST', body: { workspace, board_id, alert_id, action } })
}

export function postTicketRevoke(workspace: string, ticket_id: string): Promise<{ ok: boolean }> {
  return request('/ticket/revoke', { method: 'POST', body: { workspace, ticket_id } })
}

export type { Alert, BoardMeta }

/* ------------------------------------------------------------------ */
/* SVG workbench (Phase 3)                                             */
/* ------------------------------------------------------------------ */

export interface SvgAsset {
  ok: boolean
  workspace: string
  path: string
  content: string
  size: number
  mtime: number
  hash: string
}

export interface SaveSvgResult {
  ok: boolean
  workspace: string
  path: string
  hash: string
  size: number
  mtime: number
  backup?: string
}

/** GET /asset/svg — read a workspace-relative SVG file with its optimistic-concurrency hash. */
export function getSvgAsset(workspace: string, svgPath: string, sessionId?: string): Promise<SvgAsset> {
  return request<SvgAsset>('/asset/svg', { params: { workspace, path: svgPath, sessionId }, timeoutMs: 20_000 })
}

/**
 * POST /asset/svg — write a workspace-relative SVG file.
 * Pass `expected_hash` to guard against concurrent edits; omit it for save-as-new.
 */
export function saveSvgAsset(input: {
  workspace: string
  path: string
  content: string
  expected_hash?: string
  board_id?: string
  node_id?: string
  sessionId?: string
}): Promise<SaveSvgResult> {
  return request<SaveSvgResult>('/asset/svg', { method: 'POST', body: input, timeoutMs: 60_000 })
}

/* ------------------------------------------------------------------ */
/* Collaboration settings (ACL & auto grants)                          */
/* ------------------------------------------------------------------ */

/** GET /acl — board ACL, role definitions and workspace sessions. */
export interface AclStateResponse {
  ok: boolean
  board_id: string
  acl: AclConfig
  roles: RolesConfig
  sessions: SessionInfo[]
  my_roles: string[]
  my_capabilities: Capability[]
  auto_grants: AclAutoGrant[]
}

export type AclAction =
  | { action: 'set_mode'; mode: AclMode }
  | { action: 'set_claim_unassigned'; allow: boolean }
  | { action: 'grant_session'; session_id: string; roles: string[] }
  | { action: 'revoke_session'; session_id: string }
  | { action: 'clear_auto_grants' }

export type AclPostInput = { workspace: string; board_id: string; sessionId?: string } & AclAction

/** POST /acl — mutation response; `error` may also be nested under `result`. */
export interface AclMutationResponse {
  ok: boolean
  result?: { ok?: boolean; error?: CanvasError } | Record<string, unknown>
  acl?: AclConfig
  error?: CanvasError
}

export function getAcl(workspace: string, board: string, sessionId?: string): Promise<AclStateResponse> {
  return request<AclStateResponse>('/acl', {
    params: { workspace, board, sessionId },
    timeoutMs: 20_000,
  })
}

export function postAcl(input: AclPostInput): Promise<AclMutationResponse> {
  return request<AclMutationResponse>('/acl', { method: 'POST', body: input, timeoutMs: 20_000 })
}
