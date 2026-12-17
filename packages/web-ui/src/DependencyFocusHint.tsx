/**
 * Minimal floating pill shown at the top center of the canvas while a single
 * node's dependency chain is focused. Clicking the "Esc 退出" button (or
 * pressing Esc) clears the selection and hides the hint.
 */
import React from 'react'
import { dependencyFocusHint, type FocusHintChain } from './focus-hint'

export interface DependencyFocusHintProps {
  chain: FocusHintChain | null | undefined
  onExit: () => void
}

export function DependencyFocusHint({ chain, onExit }: DependencyFocusHintProps) {
  const text = dependencyFocusHint(chain)
  if (!text || !chain) return null
  const upstream = chain.upstream?.size ?? 0
  const downstream = chain.downstream?.size ?? 0
  return (
    <div
      className="cc-focus-hint"
      role="status"
      aria-label={text}
      data-upstream={upstream}
      data-downstream={downstream}
    >
      <span className="cc-focus-hint-text">
        聚焦依赖链：{upstream} 上游 · {downstream} 下游 ·{' '}
      </span>
      <button
        type="button"
        className="cc-focus-hint-exit"
        title="退出依赖链聚焦（Esc）"
        aria-label="退出依赖链聚焦"
        onClick={onExit}
      >
        Esc 退出
      </button>
    </div>
  )
}
