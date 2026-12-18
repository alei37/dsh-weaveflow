/**
 * Drag hot path.
 *
 * `handleDrag` used to rescan the full node array for every dragged node
 * (`find` inside a loop → O(N²) per pointer move). The index is now built once
 * in `handleDragStart`, so each move is O(N) for the snap scan plus
 * O(members) for the group auto-expansion, and guide updates go through the
 * lightweight `GuidesStore` instead of board state.
 */
import { useCallback, useRef } from 'react'
import type { Node } from '@xyflow/react'
import type { BoardSnapshot, GroupLayout } from '@dsh-weaveflow/core/protocol'
import { boundingBox, computeSnap, type Rect } from './layout'
import { findGroupAtPoint, fitGroupRect } from './grouping'
import { CARD_DEFAULT_HEIGHT, CARD_DEFAULT_WIDTH, GROUP_DEFAULT_HEIGHT, GROUP_DEFAULT_WIDTH, unwrapId } from './flow'
import { EMPTY_GUIDES, type AlignmentGuides, type GuidesStore } from './CanvasGuides'

export interface DragIndex {
  byId: Map<string, Node>
  /** Absolute (flow-space) rects for every visible node. */
  abs: Map<string, Rect>
  groups: GroupLayout[]
  /** Node rf ids grouped by their layout group id. */
  members: Map<string, string[]>
}

function sizeOf(node: Node, fallbackW = CARD_DEFAULT_WIDTH, fallbackH = CARD_DEFAULT_HEIGHT): { w: number; h: number } {
  return {
    w: Number(node.width ?? (typeof node.style?.width === 'number' ? node.style.width : fallbackW)),
    h: Number(node.height ?? (typeof node.style?.height === 'number' ? node.style.height : fallbackH)),
  }
}

export function buildDragIndex(nodes: Node[], snapshot: BoardSnapshot): DragIndex {
  const byId = new Map<string, Node>()
  const abs = new Map<string, Rect>()
  for (const node of nodes) byId.set(node.id, node)
  for (const node of nodes) {
    if (node.id.startsWith('ghost:') || node.hidden) continue
    const parent = node.parentId ? byId.get(node.parentId) : undefined
    const { w, h } = sizeOf(node, node.type === 'group' ? GROUP_DEFAULT_WIDTH : CARD_DEFAULT_WIDTH, node.type === 'group' ? GROUP_DEFAULT_HEIGHT : CARD_DEFAULT_HEIGHT)
    const pos = parent ? { x: parent.position.x + node.position.x, y: parent.position.y + node.position.y } : node.position
    abs.set(node.id, { x: pos.x, y: pos.y, width: w, height: h })
  }
  const groups = snapshot.layout?.groups ?? []
  const members = new Map<string, string[]>()
  for (const node of nodes) {
    const unwrapped = unwrapId(node.id)
    if (!unwrapped || unwrapped.type !== 'node') continue
    const gid =
      snapshot.layout.nodes[unwrapped.id]?.group_id ??
      snapshot.nodes.find((item) => item.id === unwrapped.id)?.group_id ??
      null
    if (!gid) continue
    const bucket = members.get(gid)
    if (bucket) bucket.push(node.id)
    else members.set(gid, [node.id])
  }
  return { byId, abs, groups, members }
}

export interface DragFrame {
  dx: number
  dy: number
  guides: AlignmentGuides
  targetGroupId: string | null
  groupRects: Map<string, { x: number; y: number; width: number; height: number }>
}

export function computeDragFrame(input: {
  index: DragIndex
  dragged: Node[]
  snapshot: BoardSnapshot
  zoom: number
  expansions: Map<string, { x: number; y: number; width: number; height: number }>
}): DragFrame {
  const { index, dragged, snapshot, zoom, expansions } = input
  const draggedIds = new Set(dragged.map((node) => node.id))
  const posMap = new Map(dragged.map((node) => [node.id, node.position]))
  const draggedRects: Rect[] = dragged.map((node) => {
    const parent = node.parentId ? index.byId.get(node.parentId) : undefined
    const pos = posMap.get(node.id) ?? node.position
    const parentPos = parent ? posMap.get(parent.id) ?? parent.position : { x: 0, y: 0 }
    const { w, h } = sizeOf(node, node.type === 'group' ? GROUP_DEFAULT_WIDTH : CARD_DEFAULT_WIDTH, node.type === 'group' ? GROUP_DEFAULT_HEIGHT : CARD_DEFAULT_HEIGHT)
    return { x: parentPos.x + pos.x, y: parentPos.y + pos.y, width: w, height: h }
  })
  const box = boundingBox(draggedRects)
  if (!box) return { dx: 0, dy: 0, guides: EMPTY_GUIDES, targetGroupId: null, groupRects: new Map() }
  const others: Rect[] = []
  for (const [id, rect] of index.abs) {
    if (draggedIds.has(id)) continue
    if (id.startsWith('ghost:')) continue
    others.push(rect)
  }
  const snap = computeSnap(box, others, 6 / (zoom || 1))

  const groups = snapshot.layout?.groups ?? []
  let targetId: string | null = null
  const groupRects = new Map<string, { x: number; y: number; width: number; height: number }>()
  for (const node of dragged) {
    const unwrapped = unwrapId(node.id)
    if (!unwrapped || unwrapped.type !== 'node') continue
    const parent = node.parentId ? index.byId.get(node.parentId) : undefined
    const pos = posMap.get(node.id) ?? node.position
    const parentPos = parent ? posMap.get(parent.id) ?? parent.position : { x: 0, y: 0 }
    const { w, h } = sizeOf(node)
    const abs = { x: parentPos.x + pos.x + snap.dx, y: parentPos.y + pos.y + snap.dy, width: w, height: h }
    const center = { x: abs.x + abs.width / 2, y: abs.y + abs.height / 2 }
    const gid = findGroupAtPoint(center, groups)
    if (!gid) continue
    targetId = gid
    const group = groups.find((item) => item.id === gid)
    if (!group || group.collapsed) continue
    const live = expansions.get(gid)
    const base = {
      x: group.x,
      y: group.y,
      width: Math.max(group.width || GROUP_DEFAULT_WIDTH, live?.width ?? 0),
      height: Math.max(group.height || GROUP_DEFAULT_HEIGHT, live?.height ?? 0),
    }
    const memberRects: Rect[] = [abs]
    for (const memberId of index.members.get(gid) ?? []) {
      if (memberId === node.id) continue
      const member = index.byId.get(memberId)
      if (!member) continue
      const memberPos = posMap.get(memberId) ?? member.position
      const memberParent = member.parentId ? index.byId.get(member.parentId) : undefined
      const memberParentPos = memberParent ? posMap.get(memberParent.id) ?? memberParent.position : { x: 0, y: 0 }
      const memberSize = sizeOf(member)
      memberRects.push({ x: memberParentPos.x + memberPos.x, y: memberParentPos.y + memberPos.y, width: memberSize.w, height: memberSize.h })
    }
    const fit = fitGroupRect(base, memberRects, { growOnly: true })
    const prev = groupRects.get(gid)
    groupRects.set(gid, {
      x: group.x,
      y: group.y,
      width: Math.max(fit.x + fit.width - group.x, prev?.width ?? 0),
      height: Math.max(fit.y + fit.height - group.y, prev?.height ?? 0),
    })
  }
  return { dx: snap.dx, dy: snap.dy, guides: snap.guides, targetGroupId: targetId, groupRects }
}

/** Ref data the move handler needs, built once per drag start. */
export interface DragSession {
  index: DragIndex
}

export function useCanvasDrag(options: {
  rf: { getZoom(): number }
  nodesRef: React.MutableRefObject<Node[]>
  snapRef: React.MutableRefObject<BoardSnapshot>
  guides: GuidesStore
  setNodes: React.Dispatch<React.SetStateAction<Node[]>>
  setDropTargetId: React.Dispatch<React.SetStateAction<string | null>>
  interactingRef: React.MutableRefObject<boolean>
  expansionsRef: React.MutableRefObject<Map<string, { x: number; y: number; width: number; height: number }>>
  onDrop: (dragged: Node[]) => void
}) {
  const sessionRef = useRef<DragSession | null>(null)
  const { rf, nodesRef, snapRef, guides, setNodes, setDropTargetId, interactingRef, expansionsRef, onDrop } = options

  const onDragStart = useCallback(() => {
    interactingRef.current = true
    guides.clear()
    setDropTargetId(null)
    expansionsRef.current.clear()
    sessionRef.current = { index: buildDragIndex(nodesRef.current, snapRef.current) }
  }, [expansionsRef, guides, interactingRef, nodesRef, setDropTargetId, snapRef])

  const onDrag = useCallback(
    (_event: unknown, node: Node, dragged: Node[]) => {
      const session = sessionRef.current
      if (!session) return
      const list = (dragged && dragged.length > 0 ? dragged : [node]).filter((item) => !item.id.startsWith('ghost:'))
      if (list.length === 0) return
      const frame = computeDragFrame({
        index: session.index,
        dragged: list,
        snapshot: snapRef.current,
        zoom: rf.getZoom(),
        expansions: expansionsRef.current,
      })
      for (const [gid, rect] of frame.groupRects) expansionsRef.current.set(gid, rect)
      setDropTargetId((prev) => (prev === frame.targetGroupId ? prev : frame.targetGroupId))
      guides.set(frame.guides)
      if (frame.dx !== 0 || frame.dy !== 0 || frame.groupRects.size > 0) {
        const draggedIds = new Set(list.map((item) => item.id))
        setNodes((prev) =>
          prev.map((item) => {
            let next = item
            if (draggedIds.has(item.id) && (frame.dx !== 0 || frame.dy !== 0)) {
              next = { ...next, position: { x: next.position.x + frame.dx, y: next.position.y + frame.dy } }
            }
            const unwrapped = unwrapId(item.id)
            if (unwrapped && unwrapped.type === 'group') {
              const rect = frame.groupRects.get(unwrapped.id)
              if (rect) {
                const curW = Number(next.width ?? next.style?.width ?? 0)
                const curH = Number(next.height ?? next.style?.height ?? 0)
                if (Math.abs(curW - rect.width) >= 0.5 || Math.abs(curH - rect.height) >= 0.5) {
                  next = { ...next, width: rect.width, height: rect.height, style: { ...next.style, width: rect.width, height: rect.height } }
                }
              }
            }
            return next
          }),
        )
      }
    },
    [expansionsRef, guides, rf, setDropTargetId, setNodes, snapRef],
  )

  const onDragStop = useCallback(
    (_event: unknown, node: Node, dragged: Node[]) => {
      interactingRef.current = false
      sessionRef.current = null
      guides.clear()
      setDropTargetId(null)
      const list = (dragged && dragged.length > 0 ? dragged : [node]).filter((item) => !item.id.startsWith('ghost:'))
      if (list.length > 0) onDrop(list)
      expansionsRef.current.clear()
    },
    [expansionsRef, guides, interactingRef, onDrop, setDropTargetId],
  )

  return { onDragStart, onDrag, onDragStop }
}
