/** Shared UI primitives: modal, confirm dialog, toasts, error boundary, images. */
import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { dismissToast, getToastsSnapshot, subscribeToasts, type ToastItem } from './toast'
import {
  IconAlert,
  IconArtifact,
  IconCheck,
  IconClose,
  IconInfo,
  IconRefresh,
} from './icons'
import { cn } from './util'

/* ------------------------------- Spinner ------------------------------- */

export function Spinner({ size = 14, className }: { size?: number; className?: string }) {
  return (
    <span
      className={cn('cc-spinner', className)}
      style={{ width: size, height: size }}
      role="status"
      aria-label="加载中"
    />
  )
}

/* ------------------------------- SafeImage ----------------------------- */

export interface SafeImageProps {
  src: string | null | undefined
  alt?: string
  className?: string
  fallbackLabel?: string
  onClick?: () => void
  loading?: 'lazy' | 'eager'
}

/** Image that degrades to a placeholder when the asset is missing/corrupt. */
export function SafeImage({ src, alt, className, fallbackLabel, onClick, loading = 'lazy' }: SafeImageProps) {
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    setFailed(false)
  }, [src])
  if (!src || failed) {
    return (
      <div className={cn('cc-img-missing', className)} title={fallbackLabel || alt || ''} onClick={onClick}>
        <IconArtifact size={22} />
        <span className="cc-img-missing-title">图片缺失</span>
        {fallbackLabel ? <span className="cc-img-missing-path">{fallbackLabel}</span> : null}
      </div>
    )
  }
  return (
    <img
      src={src}
      alt={alt ?? ''}
      className={className}
      loading={loading}
      draggable={false}
      onError={() => setFailed(true)}
      onClick={onClick}
    />
  )
}

/* --------------------------- Modal escape stack ------------------------ */

const modalStack: symbol[] = []

/** Register an overlay for Escape handling; only the topmost receives it. */
export function useModalEscape(onClose: () => void, active = true): void {
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  useEffect(() => {
    if (!active) return
    const id = Symbol('cc-modal')
    modalStack.push(id)
    const handler = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      if (modalStack[modalStack.length - 1] !== id) return
      event.preventDefault()
      event.stopPropagation()
      closeRef.current()
    }
    document.addEventListener('keydown', handler, true)
    return () => {
      document.removeEventListener('keydown', handler, true)
      const index = modalStack.indexOf(id)
      if (index >= 0) modalStack.splice(index, 1)
    }
  }, [active])
}

/** True while any overlay registered via useModalEscape is mounted. */
export function hasOpenModal(): boolean {
  if (modalStack.length > 0) return true
  if (typeof document !== 'undefined' && document.querySelector('.cc-svg-editor')) return true
  return false
}

/* -------------------------------- Modal -------------------------------- */

export interface ModalProps {
  title: React.ReactNode
  subtitle?: React.ReactNode
  icon?: React.ReactNode
  onClose: () => void
  children: React.ReactNode
  footer?: React.ReactNode
  width?: number
  className?: string
  bodyClassName?: string
  closable?: boolean
  /** Escape closes the modal (topmost only). */
  escape?: boolean
}

export function Modal({
  title,
  subtitle,
  icon,
  onClose,
  children,
  footer,
  width = 560,
  className,
  bodyClassName,
  closable = true,
  escape = true,
}: ModalProps) {
  useModalEscape(onClose, escape)
  return (
    <div
      className="cc-modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && closable) onClose()
      }}
    >
      <div
        className={cn('cc-modal', className)}
        style={{ width }}
        role="dialog"
        aria-modal="true"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header className="cc-modal-head">
          {icon ? <span className="cc-modal-icon">{icon}</span> : null}
          <div className="cc-modal-heading">
            <div className="cc-modal-title">{title}</div>
            {subtitle ? <div className="cc-modal-subtitle">{subtitle}</div> : null}
          </div>
          {closable ? (
            <button type="button" className="cc-btn cc-btn-ghost cc-btn-icon cc-modal-close" onClick={onClose} aria-label="关闭">
              <IconClose size={16} />
            </button>
          ) : null}
        </header>
        <div className={cn('cc-modal-body', bodyClassName)}>{children}</div>
        {footer ? <footer className="cc-modal-foot">{footer}</footer> : null}
      </div>
    </div>
  )
}

/* ----------------------------- ConfirmDialog --------------------------- */

export interface ConfirmRequest {
  title: string
  message?: string
  confirmLabel?: string
  cancelLabel?: string
  danger?: boolean
  run: () => void | Promise<void>
}

export function ConfirmDialog({ request, onClose }: { request: ConfirmRequest; onClose: () => void }) {
  const [busy, setBusy] = useState(false)
  const onOk = async () => {
    if (busy) return
    setBusy(true)
    try {
      await request.run()
    } catch (error) {
      console.error('[dsh-weaveflow] 确认操作失败', error)
    } finally {
      setBusy(false)
      onClose()
    }
  }
  return (
    <Modal
      title={request.title}
      icon={<IconAlert size={18} />}
      onClose={busy ? () => {} : onClose}
      width={420}
      className="cc-confirm-modal"
      footer={
        <>
          <button type="button" className="cc-btn" onClick={onClose} disabled={busy}>
            {request.cancelLabel ?? '取消'}
          </button>
          <button
            type="button"
            className={cn('cc-btn', request.danger ? 'cc-btn-danger' : 'cc-btn-primary')}
            onClick={onOk}
            disabled={busy}
          >
            {busy ? <Spinner size={12} /> : null}
            {request.confirmLabel ?? '确定'}
          </button>
        </>
      }
    >
      {request.message ? <p className="cc-confirm-text">{request.message}</p> : null}
    </Modal>
  )
}

/* ------------------------------- Toasts -------------------------------- */

function ToastIcon({ kind }: { kind: ToastItem['kind'] }) {
  if (kind === 'success') return <IconCheck size={15} />
  if (kind === 'warning' || kind === 'error') return <IconAlert size={15} />
  return <IconInfo size={15} />
}

export function Toasts() {
  const items = useSyncExternalStore(subscribeToasts, getToastsSnapshot, getToastsSnapshot)
  if (items.length === 0) return null
  return (
    <div className="cc-toasts" role="status" aria-live="polite">
      {items.map((toast) => (
        <div key={toast.id} className={`cc-toast cc-toast-${toast.kind}`}>
          <span className="cc-toast-icon">
            <ToastIcon kind={toast.kind} />
          </span>
          <span className="cc-toast-text">{toast.text}</span>
          {toast.action ? (
            <button
              type="button"
              className="cc-toast-action"
              onClick={() => {
                try {
                  toast.action?.run()
                } finally {
                  dismissToast(toast.id)
                }
              }}
            >
              {toast.action.label}
            </button>
          ) : null}
          <button
            type="button"
            className="cc-toast-close"
            aria-label="关闭提示"
            onClick={() => dismissToast(toast.id)}
          >
            <IconClose size={12} />
          </button>
        </div>
      ))}
    </div>
  )
}

/* ------------------------------ EmptyState ----------------------------- */

export function EmptyState({
  icon,
  title,
  description,
  action,
  className,
  compact,
}: {
  icon?: React.ReactNode
  title: string
  description?: React.ReactNode
  action?: React.ReactNode
  className?: string
  compact?: boolean
}) {
  return (
    <div className={cn('cc-empty', compact && 'cc-empty-compact', className)}>
      {icon ? <div className="cc-empty-icon">{icon}</div> : null}
      <div className="cc-empty-title">{title}</div>
      {description ? <div className="cc-empty-desc">{description}</div> : null}
      {action ? <div className="cc-empty-action">{action}</div> : null}
    </div>
  )
}

/* ----------------------------- ErrorBoundary --------------------------- */

interface ErrorBoundaryProps {
  children: React.ReactNode
  title?: string
  compact?: boolean
}

interface ErrorBoundaryState {
  error: Error | null
  nonce: number
}

/**
 * React.Component is constructible in every real React runtime. Some minimal
 * test harnesses stub React with plain functions; fall back to a plain class in
 * that case so simply *loading* the bundle never throws.
 */
function pickBoundaryBase(): typeof React.Component {
  try {
    class Probe extends (React.Component as any) {}
    void Probe
    return React.Component
  } catch {
    return class {} as unknown as typeof React.Component
  }
}

const BoundaryBase = pickBoundaryBase() as unknown as new (
  props: ErrorBoundaryProps,
) => React.Component<ErrorBoundaryProps, ErrorBoundaryState>

/** Catches render errors in the plugin UI so the host page never crashes. */
export class ErrorBoundary extends BoundaryBase {
  state: ErrorBoundaryState = { error: null, nonce: 0 }

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return { error }
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error('[dsh-weaveflow] 界面渲染异常', error, info)
  }

  private reset = (): void => {
    this.setState((prev) => ({ error: null, nonce: prev.nonce + 1 }))
  }

  render(): React.ReactNode {
    if (this.state.error) {
      return (
        <div className={cn('cc-error-boundary', this.props.compact && 'cc-error-boundary-compact')} role="alert">
          <div className="cc-error-boundary-icon">
            <IconAlert size={26} />
          </div>
          <div className="cc-error-boundary-title">{this.props.title ?? '画布界面遇到了一点问题'}</div>
          <div className="cc-error-boundary-message">{this.state.error.message || String(this.state.error)}</div>
          <div className="cc-error-boundary-hint">画布数据保存在磁盘上，重新渲染不会丢失任何内容。</div>
          <button type="button" className="cc-btn cc-btn-primary" onClick={this.reset}>
            <IconRefresh size={14} />
            重新渲染
          </button>
        </div>
      )
    }
    return <React.Fragment key={this.state.nonce}>{this.props.children}</React.Fragment>
  }
}

/* ----------------------------- tiny helpers ---------------------------- */

export function useStableCallback<T extends (...args: any[]) => any>(fn: T): T {
  const ref = useRef(fn)
  ref.current = fn
  return useCallback(((...args: any[]) => ref.current(...args)) as T, [])
}
