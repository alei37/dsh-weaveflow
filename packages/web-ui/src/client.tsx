/**
 * DSH client plugin entry for dsh-weaveflow.
 *
 * Registers the right-sidebar tab type (`weaveflow`), its body and title
 * slots, and a session-header utility button that opens the canvas. Every host
 * service is accessed defensively so a missing service can never crash the
 * host page.
 */
import React, { useEffect } from 'react'
import { TAB_ID, TAB_KIND } from '@dsh-weaveflow/core/protocol'
import { CSS } from './styles'
import { CanvasPanel } from './CanvasPanel'
import { CanvasIcon } from './icons'
import { EmptyState, ErrorBoundary } from './ui'
import { attachStore, useCanvasStore } from './store'
import { openCanvasTab, setDshContext, setDshSession } from './dsh'
import { pushToast } from './toast'

export const name = 'dsh-weaveflow'
export const inject = ['slots', 'sidebarRightTabs', 'sidebarRight']

const STYLE_ID = 'dsh-weaveflow-styles'

/** Inject the plugin stylesheet once per document. */
export function injectStyles(): void {
  if (typeof document === 'undefined' || !document.head) return
  try {
    const existing = document.getElementById(STYLE_ID)
    if (existing) {
      if (existing.textContent !== CSS) existing.textContent = CSS
      return
    }
    const style = document.createElement('style')
    style.id = STYLE_ID
    style.setAttribute('data-dsh-weaveflow', 'styles')
    style.textContent = CSS
    document.head.appendChild(style)
  } catch (error) {
    console.warn('[dsh-weaveflow] 注入样式失败', error)
  }
}

interface SlotProps {
  sessionId?: string
  hostSessionId?: string
  useTabInfo?: () => { tab?: { id?: string; kind?: string; navigation?: { params?: unknown } } } | undefined
}

function resolveSessionId(props: SlotProps): string | null {
  const value = props.sessionId ?? props.hostSessionId
  return typeof value === 'string' && value.length > 0 ? value : null
}

function readBoardIdParam(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null
  const boardId = (value as { boardId?: unknown }).boardId
  return typeof boardId === 'string' && boardId.length > 0 ? boardId : null
}

/* ------------------------------ tab body ------------------------------- */

function CanvasTabBody(props: SlotProps) {
  const sessionId = resolveSessionId(props)
  const tabInfo = typeof props.useTabInfo === 'function' ? props.useTabInfo() : undefined
  const boardId = readBoardIdParam(tabInfo?.tab?.navigation?.params)

  useEffect(() => {
    setDshSession(sessionId)
  }, [sessionId])

  if (!sessionId) {
    return (
      <div className="cc-root">
        <div className="cc-state">
          <EmptyState
            icon={<CanvasIcon size={30} />}
            title="无法确定当前会话"
            description="协作画布需要绑定到会话才能读写工作区。请从会话中重新打开这个标签页。"
          />
        </div>
      </div>
    )
  }

  return (
    <div className="cc-root">
      <ErrorBoundary title="协作画布加载出错">
        <CanvasPanel sessionId={sessionId} boardId={boardId} />
      </ErrorBoundary>
    </div>
  )
}

/* ------------------------------ tab title ------------------------------ */

function CanvasTabTitle(props: SlotProps) {
  const sessionId = resolveSessionId(props)
  const { state } = useCanvasStore(sessionId)
  const title = state.snapshot?.board?.title
  return <span className="cc-tab-title">{title ? `织流 · ${title}` : '织流画布'}</span>
}

/* ---------------------------- header button ---------------------------- */

function CanvasHeaderButton(props: SlotProps) {
  const sessionId = resolveSessionId(props)
  const { store, state } = useCanvasStore(sessionId)

  useEffect(() => {
    if (!sessionId) return
    return attachStore(store, sessionId)
  }, [store, sessionId])

  const snap = state.snapshot
  let pending = 0
  if (snap) {
    pending += (snap.proposals ?? []).filter((proposal) => proposal.board_id === snap.board.id && proposal.status === 'pending').length
    pending += (snap.previews ?? []).filter((preview) => preview.board_id === snap.board.id && preview.status === 'pending').length
    pending += (snap.alerts ?? []).length
  }

  const onClick = () => {
    setDshSession(sessionId)
    const opened = openCanvasTab()
    if (!opened) pushToast('无法打开协作画布标签页：宿主侧边栏接口不可用', 'warning')
  }

  return (
    <button
      type="button"
      className="cc-header-btn"
      onClick={onClick}
      title={pending > 0 ? `打开协作画布（${pending} 项待办）` : '打开协作画布'}
      aria-label="打开协作画布"
    >
      <CanvasIcon size={15} />
      <span className="cc-header-btn-label">画布</span>
      {pending > 0 ? <span className="cc-header-btn-badge">{pending > 99 ? '99+' : pending}</span> : null}
    </button>
  )
}

/* -------------------------------- apply -------------------------------- */

function safeRegister(ctx: any, fn: () => unknown, label: string): void {
  const run = () => {
    const dispose = fn()
    return typeof dispose === 'function' ? (dispose as () => void) : undefined
  }
  try {
    if (typeof ctx?.effect === 'function') ctx.effect(run, `dsh-weaveflow: ${label}`)
    else run()
  } catch (error) {
    console.warn(`[dsh-weaveflow] 注册失败（${label}）`, error)
  }
}

export function apply(ctx: any): void {
  setDshContext(ctx)
  injectStyles()
  if (!ctx) return

  safeRegister(
    ctx,
    () =>
      ctx.sidebarRightTabs?.register({
        id: TAB_ID,
        kind: TAB_KIND,
        priority: 'builtin',
        title: () => '织流 · 协作画布',
        guide: [
          {
            id: 'weaveflow',
            order: 40,
            title: () => '织流 · 协作画布',
            description: () => '在画布上编排 AI 节点、审批门、便签与产出图',
            icon: CanvasIcon,
          },
        ],
      }),
    'sidebar tab type',
  )

  safeRegister(
    ctx,
    () =>
      ctx.slots?.inject('sidebar.right.pane.tab', () =>
        ctx.slots.register(
          {
            name: 'sidebar.right.pane.tab',
            key: TAB_ID,
            inject: (sessionId: string) => ({ hostSessionId: sessionId }),
          },
          CanvasTabBody,
        ),
      ),
    'sidebar tab body',
  )

  safeRegister(
    ctx,
    () =>
      ctx.slots?.inject('sidebar.right.pane.tab.title', () =>
        ctx.slots.register(
          {
            name: 'sidebar.right.pane.tab.title',
            key: TAB_ID,
            inject: (sessionId: string) => ({ hostSessionId: sessionId }),
          },
          CanvasTabTitle,
        ),
      ),
    'sidebar tab title',
  )

  safeRegister(
    ctx,
    () =>
      ctx.slots?.inject('conversation.session.header.utilities', () =>
        ctx.slots.register(
          {
            name: 'conversation.session.header.utilities',
            id: 'weaveflow',
            order: -7,
            inject: (sessionId: string) => ({ hostSessionId: sessionId }),
          },
          CanvasHeaderButton,
        ),
      ),
    'header utility button',
  )
}

export default { name, inject, apply }
