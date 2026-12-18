/**
 * Canvas keyboard layer + debounced nudge (Stage 2.2).
 *
 * Arrow-key nudges update the local React Flow positions on the same frame,
 * accumulate the delta, and flush one `set_node_layout` / `update_group` /
 * `update_sticky` batch after ~250 ms of quiet. A long key hold therefore
 * produces exactly one rev and one undo step instead of dozens.
 */
import { useCallback, useEffect, useRef } from 'react'
import type { Node } from '@xyflow/react'
import type { BoardSnapshot, CanvasOp } from '@dsh-weaveflow/core/protocol'
import { groupRfId, unwrapId } from './flow'
import { hasOpenModal } from './ui'
import { isEditableTarget } from './util'

export interface NudgeTargets {
  snapshot: BoardSnapshot
  dx: number
  dy: number
}

/** Build the batched layout ops for an accumulated nudge delta. */
export function nudgeOps(snapshot: BoardSnapshot, selectedNodes: ReadonlySet<string>, dx: number, dy: number): CanvasOp[] {
  const ops: CanvasOp[] = []
  const groupDeltas = new Map<string, { dx: number; dy: number }>()
  for (const rfId of selectedNodes) {
    const unwrapped = unwrapId(rfId)
    if (!unwrapped) continue
    if (unwrapped.type === 'node') {
      const layout = snapshot.layout.nodes[unwrapped.id]
      const summary = snapshot.nodes.find((item) => item.id === unwrapped.id)
      const groupId = layout?.group_id ?? summary?.group_id ?? null
      if (groupId && selectedNodes.has(groupRfId(groupId))) continue // moved with its selected group
      const group = groupId ? snapshot.layout.groups.find((item) => item.id === groupId) : undefined
      if (!layout || layout.frozen || group?.frozen) continue
      ops.push({ op: 'set_node_layout', node_id: unwrapped.id, patch: { x: Math.round(layout.x + dx), y: Math.round(layout.y + dy) } })
    } else if (unwrapped.type === 'sticky') {
      const note = snapshot.layout.notes.find((item) => item.id === unwrapped.id)
      if (!note) continue
      ops.push({ op: 'update_sticky', note_id: unwrapped.id, patch: { x: Math.round(note.x + dx), y: Math.round(note.y + dy) } })
    } else if (unwrapped.type === 'group') {
      const group = snapshot.layout.groups.find((item) => item.id === unwrapped.id)
      if (!group || group.frozen) continue
      ops.push({ op: 'update_group', group_id: unwrapped.id, patch: { x: Math.round(group.x + dx), y: Math.round(group.y + dy) } })
      groupDeltas.set(unwrapped.id, { dx, dy })
    }
  }
  if (groupDeltas.size > 0) {
    const movedChildren: Array<{ id: string; x: number; y: number }> = []
    const graphNodes = snapshot.graph?.nodes ?? snapshot.nodes.map((item) => ({ id: item.id }))
    for (const graphNode of graphNodes) {
      const layout = snapshot.layout.nodes[graphNode.id]
      const summary = snapshot.nodes.find((item) => item.id === graphNode.id)
      const groupId = layout?.group_id ?? summary?.group_id ?? null
      const delta = groupId ? groupDeltas.get(groupId) : undefined
      if (delta && layout) movedChildren.push({ id: graphNode.id, x: Math.round(layout.x + delta.dx), y: Math.round(layout.y + delta.dy) })
    }
    if (movedChildren.length > 0) ops.push({ op: 'set_layout', nodes: movedChildren })
  }
  return ops
}

/** Move the local React Flow nodes immediately (same frame as the key press). */
export function nudgeLocalNodes(nodes: Node[], selected: ReadonlySet<string>, dx: number, dy: number): Node[] {
  return nodes.map((node) => (selected.has(node.id) ? { ...node, position: { x: node.position.x + dx, y: node.position.y + dy } } : node))
}

export interface CanvasKeyboardHandlers {
  menu: boolean
  closeMenu(): void
  hasConnectSource(): boolean
  cancelConnect(): void
  helpOpen: boolean
  closeHelp(): void
  hasSelection(): boolean
  clearSelection(): void
  duplicateSelection(): void
  deleteSelection(): void
  nudge(dx: number, dy: number): void
  setSpaceHeld(value: boolean): void
  fitAll(): void
  setToolMode(mode: 'select' | 'pan'): void
  createNodeAtCenter(): void
  createGroupAtCenter(): void
  createStickyAtCenter(): void
  openHelp(): void
}

/** The window-level keydown map, extracted so `CanvasBoard` stays wiring-only. */
export function useCanvasKeyboard(handlers: CanvasKeyboardHandlers): void {
  const ref = useRef(handlers)
  ref.current = handlers

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const h = ref.current
      if (event.key === 'Escape') {
        if (h.menu) {
          event.stopPropagation()
          h.closeMenu()
          return
        }
        if (h.hasConnectSource()) {
          event.stopPropagation()
          h.cancelConnect()
          return
        }
        if (h.helpOpen) {
          event.stopPropagation()
          h.closeHelp()
          return
        }
        if (h.hasSelection()) {
          event.preventDefault()
          h.clearSelection()
        }
      }
      if (isEditableTarget(event.target)) return
      if (hasOpenModal()) return
      const mod = event.metaKey || event.ctrlKey
      if (mod) {
        if (event.altKey) return
        if (event.key.toLowerCase() === 'd') {
          event.preventDefault()
          h.duplicateSelection()
        }
        return
      }
      if (event.altKey) return
      if (event.code === 'Space' || event.key === ' ') {
        const targetEl = event.target as Element | null
        if (targetEl && typeof targetEl.closest === 'function' && targetEl.closest('button, a, input, textarea, select, [contenteditable="true"]')) return
        event.preventDefault()
        if (!event.repeat) h.setSpaceHeld(true)
        return
      }
      if (event.key === 'Delete' || event.key === 'Backspace') {
        if (h.hasSelection()) {
          event.preventDefault()
          h.deleteSelection()
        }
        return
      }
      if (event.key.startsWith('Arrow')) {
        if (!h.hasSelection()) return
        event.preventDefault()
        const step = event.shiftKey ? 10 : 1
        if (event.key === 'ArrowLeft') h.nudge(-step, 0)
        else if (event.key === 'ArrowRight') h.nudge(step, 0)
        else if (event.key === 'ArrowUp') h.nudge(0, -step)
        else if (event.key === 'ArrowDown') h.nudge(0, step)
        return
      }
      if (event.key === '?') {
        h.openHelp()
        return
      }
      if (event.shiftKey) return
      const key = event.key.toLowerCase()
      if (key === 'f') {
        event.preventDefault()
        h.fitAll()
      } else if (key === 'v') {
        h.setToolMode('select')
      } else if (key === 'h') {
        h.setToolMode('pan')
      } else if (key === 'n') {
        event.preventDefault()
        h.createNodeAtCenter()
      } else if (key === 'g') {
        event.preventDefault()
        h.createGroupAtCenter()
      } else if (key === 's') {
        event.preventDefault()
        h.createStickyAtCenter()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  useEffect(() => {
    const onUp = (event: KeyboardEvent) => {
      if (event.code === 'Space' || event.key === ' ') ref.current.setSpaceHeld(false)
    }
    const onBlur = () => ref.current.setSpaceHeld(false)
    window.addEventListener('keyup', onUp)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('keyup', onUp)
      window.removeEventListener('blur', onBlur)
    }
  }, [])
}

/** Debounced nudge queue: immediate local move, one patch per quiet window. */
/**
 * A nudge must land on the board it was started on, never on the board the
 * user switched to inside the 250 ms quiet window.
 */
export function resolveNudgeBoard(captured: string | null | undefined, current: string | null | undefined): string | null {
  const target = typeof captured === 'string' && captured !== '' ? captured : current
  return typeof target === 'string' && target !== '' ? target : null
}

interface PendingNudge {
  dx: number
  dy: number
  boardId: string | null
  snapshot: BoardSnapshot | null
  selection: ReadonlySet<string>
}

const EMPTY_PENDING: PendingNudge = { dx: 0, dy: 0, boardId: null, snapshot: null, selection: new Set() }

export function useNudgeQueue(options: {
  selectedRef: React.MutableRefObject<{ nodes: Set<string>; edges: Set<string> }>
  snapRef: React.MutableRefObject<BoardSnapshot>
  /** Board currently displayed; captured on the first nudge of a batch. */
  boardIdRef?: React.MutableRefObject<string | null>
  setNodes: React.Dispatch<React.SetStateAction<Node[]>>
  commit: (ops: CanvasOp[], boardId: string | null) => void
  delayMs?: number
}) {
  const { selectedRef, snapRef, boardIdRef, setNodes, commit, delayMs = 250 } = options
  const pending = useRef<PendingNudge>({ ...EMPTY_PENDING })
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Keep the latest commit in a ref: callers usually pass an inline arrow, and
  // an unstable dependency would re-create `flush` (and re-run the unmount
  // effect) on every render, flushing and splitting the nudge batch.
  const commitRef = useRef(commit)
  commitRef.current = commit

  const flush = useCallback(() => {
    if (timer.current) {
      clearTimeout(timer.current)
      timer.current = null
    }
    const batch = pending.current
    pending.current = { ...EMPTY_PENDING }
    if (batch.dx === 0 && batch.dy === 0) return
    const targetBoard = resolveNudgeBoard(batch.boardId, boardIdRef?.current ?? null)
    if (!targetBoard) return
    // Build the ops against the snapshot the gesture started on: after a board
    // switch `snapRef.current` already points at the new board.
    const snapshot = batch.snapshot ?? snapRef.current
    const ops = nudgeOps(snapshot, batch.selection, batch.dx, batch.dy)
    if (ops.length > 0) commitRef.current(ops, targetBoard)
  }, [boardIdRef, snapRef])

  const nudge = useCallback(
    (dx: number, dy: number) => {
      const selection = selectedRef.current.nodes
      if (selection.size === 0) return
      pending.current = {
        dx: pending.current.dx + dx,
        dy: pending.current.dy + dy,
        // Freeze the gesture's origin on the first key press of the batch.
        boardId: pending.current.boardId ?? boardIdRef?.current ?? null,
        snapshot: pending.current.snapshot ?? snapRef.current,
        selection: pending.current.boardId === null ? new Set(selection) : pending.current.selection,
      }
      setNodes((prev) => nudgeLocalNodes(prev, selection, dx, dy))
      if (timer.current) clearTimeout(timer.current)
      timer.current = setTimeout(flush, delayMs)
    },
    [boardIdRef, delayMs, flush, selectedRef, setNodes, snapRef],
  )

  // Flush (not drop) on unmount so a nudge right before closing the panel still
  // lands on its original board. A ref keeps this effect mount-only.
  const flushRef = useRef(flush)
  flushRef.current = flush
  useEffect(() => () => {
    flushRef.current()
  }, [])

  return { nudge, flush }
}
