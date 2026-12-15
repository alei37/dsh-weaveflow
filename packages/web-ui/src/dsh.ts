/**
 * Thin, defensive adapter over the DSH browser client services (`ctx`). Every
 * helper tolerates a missing service so the plugin never breaks the host page.
 */
import { TAB_KIND } from '@dsh-weaveflow/core/protocol'

let currentCtx: any = null
let currentSessionId: string | null = null

export function setDshContext(ctx: any): void {
  currentCtx = ctx ?? null
}

export function getDshContext(): any {
  return currentCtx
}

export function setDshSession(sessionId: string | null): void {
  currentSessionId = sessionId
}

export function getDshSession(): string | null {
  return currentSessionId
}

/**
 * Open (or focus) the canvas tab in the right sidebar for the current session.
 * `openTab` expands a collapsed column itself; we also expand defensively for
 * host versions where it might not.
 */
export function openCanvasTab(boardId?: string): boolean {
  const ctx = currentCtx
  try {
    const sr = ctx?.sidebarRight
    if (!sr || typeof sr.openTab !== 'function') return false
    try {
      if (typeof sr.isExpanded === 'function' && typeof sr.toggleExpanded === 'function' && !sr.isExpanded()) {
        sr.toggleExpanded()
      }
    } catch {
      /* expansion is best-effort; openTab below also expands */
    }
    sr.openTab(TAB_KIND, { params: boardId ? { boardId } : {} })
    return true
  } catch (error) {
    console.warn('[dsh-weaveflow] 打开画布标签页失败', error)
    return false
  }
}

/** Switch the foreground session to `sessionId` (keeps the canvas tab open). */
export function openSessionInHost(sessionId: string): boolean {
  const ctx = currentCtx
  try {
    if (ctx?.uiWorkspace && typeof ctx.uiWorkspace.openSession === 'function') {
      ctx.uiWorkspace.openSession(sessionId)
      return true
    }
    if (ctx?.sessions && typeof ctx.sessions.openSession === 'function') {
      ctx.sessions.openSession(sessionId)
      return true
    }
    return false
  } catch (error) {
    console.warn('[dsh-weaveflow] 跳转会话失败', error)
    return false
  }
}

export type ComposerInsertOutcome = 'inserted' | 'failed'

/**
 * Insert reference text into the session composer via the public DSH input
 * facade (`ctx.conversation.input.for(ctx.sessions.scope(sessionId))`).
 */
export function insertIntoComposer(sessionId: string | undefined, text: string): ComposerInsertOutcome {
  const ctx = currentCtx
  const sid = sessionId ?? currentSessionId
  if (!ctx || !sid) return 'failed'
  try {
    const resolver = ctx?.conversation?.input
    if (!resolver || typeof resolver.for !== 'function') return 'failed'
    let scope: any
    try {
      scope = ctx?.sessions?.scope?.(sid)
    } catch {
      scope = undefined
    }
    if (!scope) return 'failed'
    const input = resolver.for(scope)
    if (!input) return 'failed'
    let done = false
    try {
      if (typeof input.insertQuote === 'function') {
        done = input.insertQuote(text) === true
      }
    } catch {
      done = false
    }
    if (!done) {
      try {
        if (typeof input.setDraft === 'function') {
          input.setDraft(text)
          done = true
        }
      } catch {
        done = false
      }
    }
    if (!done) return 'failed'
    try {
      if (typeof input.focus === 'function') input.focus()
    } catch {
      /* focus is best-effort */
    }
    try {
      if (typeof input.notify === 'function') input.notify('info', '已插入画布引用')
    } catch {
      /* notice is best-effort */
    }
    return 'inserted'
  } catch (error) {
    console.warn('[dsh-weaveflow] 插入输入框失败', error)
    return 'failed'
  }
}
