/**
 * Compact "让 AI 处理" row action for the list view. Opens the same assign
 * popover as the card/drawer "让 AI 改" action (seeded with the node reference).
 */
import React from 'react'
import { IconAt } from './icons'

export interface ListAssignButtonProps {
  nodeId: string
  title?: string
  disabled?: boolean
  onAssign?: (nodeId: string) => void
}

export function ListAssignButton({ nodeId, title, disabled, onAssign }: ListAssignButtonProps) {
  return (
    <button
      type="button"
      className="cc-btn cc-btn-sm cc-list-assign-btn"
      disabled={disabled}
      title={`引用该节点并让 AI 处理${title ? `「${title}」` : ''}`}
      onClick={(event) => {
        event.stopPropagation()
        if (disabled) return
        onAssign?.(nodeId)
      }}
    >
      <IconAt size={12} />
      让 AI 处理
    </button>
  )
}
