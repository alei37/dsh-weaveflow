/**
 * React Flow canvas: controlled nodes/edges built from the board snapshot,
 * optimistic drags with magnetic alignment, group drag/resize, selection bar,
 * double-click create menu, ELK arrange, and ghost preview overlay.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Background,
  BackgroundVariant,
  Controls,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  SelectionMode,
  ViewportPortal,
  useReactFlow,
  type Connection,
  type Edge,
  type Node,
  type OnEdgesChange,
  type OnNodesChange,
  type OnSelectionChangeParams,
  type Viewport,
} from '@xyflow/react'
import type {
  BoardSnapshot,
  CanvasOp,
  GroupLayout,
  NodeSummary,
  Preview,
  ReferenceSpec,
} from '@dsh-weaveflow/core/protocol'
import {
  buildFlowElements,
  buildGhostElements,
  CARD_DEFAULT_WIDTH,
  cardRfId,
  defaultCardHeight,
  edgeRfId,
  EDGE_PREFIX,
  FlowActions,
  groupRfId,
  GROUP_PREFIX,
  NODE_PREFIX,
  STICKY_PREFIX,
  stickyRfId,
  unwrapId,
  type CardNodeData,
} from './flow'
import { EDGE_TYPES_MAP } from './edges'
import { NODE_TYPES } from './nodes'
import { arrangeNodesWithElk, boundingBox, computeSnap, padRect, pointInRect, type AlignmentGuides, type Rect } from './layout'
import { CANVAS_THEME, EDGE_COLORS, STATUS_COLORS, useThemeMode } from './theme'
import {
  CanvasIcon,
  IconArrange,
  IconAt,
  IconCheck,
  IconCopy,
  IconFile,
  IconFit,
  IconGate,
  IconJump,
  IconLock,
  IconPencil,
  IconPlus,
  IconQuote,
  IconSticky,
  IconStep,
  IconTrash,
  IconUnlock,
  IconX,
} from './icons'
import { Spinner } from './ui'
import { randomId } from './ids'
import { cn } from './util'
import type { CanvasPanelApi } from './types'
import type { CanvasStore, CanvasStoreState } from './store'

export interface CanvasBoardProps {
  store: CanvasStore
  state: CanvasStoreState
  sessionId: string
  panel: CanvasPanelApi
  ghostPreview: Preview | null
  /** True while a drawer/sheet overlays the canvas (hides the floating selection bar). */
  overlayOpen?: boolean
}

const EMPTY_GUIDES: AlignmentGuides = { vertical: [], horizontal: [] }
const FIT_VIEW_OPTIONS = { padding: 0.2, maxZoom: 1.05, minZoom: 0.28 }
const GHOST_SELECTOR =
  '.react-flow__node, .react-flow__edge, .react-flow__controls, .react-flow__minimap, .react-flow__panel, .cc-selection-bar, .cc-context-menu, .cc-canvas-tools, .cc-canvas-empty, .cc-edge-defs'

export function CanvasBoard(props: CanvasBoardProps) {
  const { state } = props
  if (!state.snapshot) return null
  return (
    <ReactFlowProvider key={state.activeBoardId ?? 'board'}>
      <FlowInner {...props} snapshot={state.snapshot} />
    </ReactFlowProvider>
  )
}

interface FlowInnerProps extends CanvasBoardProps {
  snapshot: BoardSnapshot
}

function FlowInner({ store, state, panel, ghostPreview, snapshot, overlayOpen }: FlowInnerProps) {
  const rf = useReactFlow()
  const theme = useThemeMode()
  const palette = CANVAS_THEME[theme]

  /* ------------------------- deferred sync state ------------------------ */

  const [syncSnap, setSyncSnap] = useState<BoardSnapshot>(snapshot)
  const interactingRef = useRef(false)
  const pendingSnapRef = useRef<BoardSnapshot | null>(null)
  const snapRef = useRef<BoardSnapshot>(snapshot)
  snapRef.current = snapshot

  useEffect(() => {
    if (interactingRef.current) {
      pendingSnapRef.current = snapshot
      return
    }
    setSyncSnap((prev) => (prev === snapshot ? prev : snapshot))
  }, [snapshot])

  const flushPendingSnapshot = useCallback(() => {
    const pending = pendingSnapRef.current
    if (pending) {
      pendingSnapRef.current = null
      setSyncSnap(pending)
    }
  }, [])

  /* --------------------------- selection / refs ------------------------- */

  const [selection, setSelection] = useState<{ nodes: string[]; edges: string[] }>({ nodes: [], edges: [] })
  const selectionRef = useRef<{ nodes: Set<string>; edges: Set<string> }>({ nodes: new Set(), edges: new Set() })
  const [guides, setGuides] = useState<AlignmentGuides>(EMPTY_GUIDES)
  const [menu, setMenu] = useState<{ x: number; y: number; flow: { x: number; y: number } } | null>(null)
  const [arranging, setArranging] = useState(false)
  const wrapRef = useRef<HTMLDivElement | null>(null)
  const pendingOpenRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const nodesRef = useRef<Node[]>([])
  const edgesRef = useRef<Edge[]>([])

  const cancelPendingOpen = useCallback(() => {
    if (pendingOpenRef.current) {
      clearTimeout(pendingOpenRef.current)
      pendingOpenRef.current = null
    }
  }, [])

  /* ------------------------------- actions ------------------------------ */

  const actions = useMemo<FlowActions>(
    () => ({
      renameNode: (nodeId, title) => {
        void store.patch([{ op: 'update_node', node_id: nodeId, patch: { title } }])
      },
      renameGroup: (groupId, label) => {
        void store.patch([{ op: 'update_group', group_id: groupId, patch: { label } }])
      },
      editSticky: (noteId, text) => {
        void store.patch([{ op: 'update_sticky', note_id: noteId, patch: { text } }])
      },
      toggleGroup: (groupId) => {
        const group = snapRef.current.layout.groups.find((g) => g.id === groupId)
        if (!group) return
        void store.patch([{ op: 'update_group', group_id: groupId, patch: { collapsed: !group.collapsed } }])
      },
      switchBoard: (boardId) => {
        panel.switchBoard(boardId)
      },
      resizeNode: (nodeId, rect) => {
        const snap = snapRef.current
        const group =
          snap.layout.groups.find((g) => groupRfId(g.id) === nodesRef.current.find((n) => n.id === cardRfId(nodeId))?.parentId) ??
          (() => {
            const gid = snap.layout.nodes[nodeId]?.group_id ?? snap.nodes.find((n) => n.id === nodeId)?.group_id ?? null
            return gid ? snap.layout.groups.find((g) => g.id === gid) : undefined
          })()
        const x = Math.round(rect.x + (group?.x ?? 0))
        const y = Math.round(rect.y + (group?.y ?? 0))
        void store.patch([
          {
            op: 'set_node_layout',
            node_id: nodeId,
            patch: { x, y, width: Math.round(rect.width), height: Math.round(rect.height) },
          },
        ])
      },
      resizeGroup: (groupId, rect) => {
        void store.patch([
          {
            op: 'update_group',
            group_id: groupId,
            patch: {
              x: Math.round(rect.x),
              y: Math.round(rect.y),
              width: Math.round(rect.width),
              height: Math.round(rect.height),
            },
          },
        ])
      },
      resizeSticky: (noteId, rect) => {
        void store.patch([
          {
            op: 'update_sticky',
            note_id: noteId,
            patch: {
              x: Math.round(rect.x),
              y: Math.round(rect.y),
              width: Math.round(rect.width),
              height: Math.round(rect.height),
            },
          },
        ])
      },
      updateEdgeLabel: (edgeId, label) => {
        void store.patch([{ op: 'update_edge', edge_id: edgeId, patch: { label } }])
      },
      setEdgeType: (edgeId, type) => {
        void store.patch([{ op: 'update_edge', edge_id: edgeId, patch: { edge_type: type } }])
      },
      deleteEdge: (edgeId) => {
        const edge = snapRef.current.edges.find((e) => e.id === edgeId)
        const from = edge ? snapRef.current.nodes.find((n) => n.id === edge.from)?.title ?? edge.from : ''
        const to = edge ? snapRef.current.nodes.find((n) => n.id === edge.to)?.title ?? edge.to : ''
        panel.confirm({
          title: '删除连线',
          message: edge ? `确定删除连线「${from} → ${to}」吗？` : `确定删除连线 ${edgeId} 吗？`,
          confirmLabel: '删除',
          danger: true,
          run: async () => {
            await store.patch([{ op: 'remove_edge', edge_id: edgeId }])
          },
        })
      },
      beginInteraction: () => {
        interactingRef.current = true
      },
      endInteraction: () => {
        interactingRef.current = false
        flushPendingSnapshot()
      },
    }),
    [store, panel, flushPendingSnapshot],
  )

  /* ---------------------------- derived elements ------------------------ */

  const built = useMemo(
    () =>
      buildFlowElements(syncSnap, {
        showThumbs: state.showThumbs,
        lens: state.lens,
        actions,
        selectedNodeIds: selectionRef.current.nodes,
        selectedEdgeIds: selectionRef.current.edges,
      }),
    [syncSnap, state.showThumbs, state.lens, actions],
  )
  const ghost = useMemo(() => buildGhostElements(syncSnap, ghostPreview), [syncSnap, ghostPreview])
  const builtNodes = useMemo(() => (ghost.nodes.length > 0 ? [...built.nodes, ...ghost.nodes] : built.nodes), [built, ghost])
  const builtEdges = useMemo(() => (ghost.edges.length > 0 ? [...built.edges, ...ghost.edges] : built.edges), [built, ghost])

  const [nodes, setNodes] = useState<Node[]>(() => builtNodes)
  const [edges, setEdges] = useState<Edge[]>(() => builtEdges)
  nodesRef.current = nodes
  edgesRef.current = edges

  useEffect(() => {
    setNodes(builtNodes)
    setEdges(builtEdges)
  }, [builtNodes, builtEdges])

  const initialViewport = useMemo<Viewport | undefined>(() => {
    const vp = snapshot.layout?.viewport
    if (vp && Number.isFinite(vp.x) && Number.isFinite(vp.y) && Number.isFinite(vp.zoom) && vp.zoom > 0.05 && vp.zoom < 4) {
      return { x: vp.x, y: vp.y, zoom: vp.zoom }
    }
    return undefined
  }, [])

  // Frame the graph once node sizes have been measured: always when there is no
  // saved viewport, and also when the saved viewport would clip the graph in the
  // current (often narrower) sidebar pane.
  useEffect(() => {
    const timer = setTimeout(() => {
      try {
        let needsFit = !initialViewport
        if (!needsFit && initialViewport) {
          const wrap = wrapRef.current
          const rect = wrap?.getBoundingClientRect()
          if (rect && rect.width > 0 && rect.height > 0 && built.nodes.length > 0) {
            const boxes: Rect[] = []
            for (const n of built.nodes) {
              if (n.id.startsWith('ghost:') || n.hidden) continue
              const parent = n.parentId ? built.nodes.find((p) => p.id === n.parentId) : undefined
              const x = n.position.x + (parent?.position.x ?? 0)
              const y = n.position.y + (parent?.position.y ?? 0)
              const width = Number(n.width ?? (typeof n.style?.width === 'number' ? n.style.width : CARD_DEFAULT_WIDTH))
              const height = Number(n.height ?? (typeof n.style?.height === 'number' ? n.style.height : 138))
              boxes.push({ x, y, width, height })
            }
            const box = boundingBox(boxes)
            if (box) {
              const vp = initialViewport
              const left = vp.x + box.x * vp.zoom
              const top = vp.y + box.y * vp.zoom
              const right = vp.x + (box.x + box.width) * vp.zoom
              const bottom = vp.y + (box.y + box.height) * vp.zoom
              needsFit = left < -4 || top < -4 || right > rect.width + 4 || bottom > rect.height + 4
            }
          }
        }
        if (needsFit) void rf.fitView(FIT_VIEW_OPTIONS)
      } catch {
        /* framing is best-effort */
      }
    }, 160)
    return () => clearTimeout(timer)
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  /* ------------------------------ handlers ------------------------------ */

  const handleNodesChange: OnNodesChange = useCallback((changes) => {
    setNodes((prev) => changes.applyTo(prev))
  }, [])
  const handleEdgesChange: OnEdgesChange = useCallback((changes) => {
    setEdges((prev) => changes.applyTo(prev))
  }, [])

  const handleSelectionChange = useCallback((params: OnSelectionChangeParams) => {
    const nodeIds = params.nodes.filter((n) => !n.id.startsWith('ghost:')).map((n) => n.id)
    const edgeIds = params.edges.map((e) => e.id)
    selectionRef.current = { nodes: new Set(nodeIds), edges: new Set(edgeIds) }
    setSelection((prev) => {
      if (
        prev.nodes.length === nodeIds.length &&
        prev.edges.length === edgeIds.length &&
        prev.nodes.every((v, i) => v === nodeIds[i]) &&
        prev.edges.every((v, i) => v === edgeIds[i])
      ) {
        return prev
      }
      return { nodes: nodeIds, edges: edgeIds }
    })
  }, [])

  const handleNodeClick = useCallback(
    (event: React.MouseEvent, node: Node) => {
      if (node.type !== 'card') return
      if (event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return
      const target = event.target as Element | null
      if (target && typeof target.closest === 'function' && target.closest('button, input, textarea, select, a, .nodrag')) return
      if (event.detail > 1) {
        cancelPendingOpen()
        return
      }
      cancelPendingOpen()
      const nodeId = unwrapId(node.id)?.id
      if (!nodeId) return
      pendingOpenRef.current = setTimeout(() => {
        pendingOpenRef.current = null
        panel.openDrawer(nodeId)
      }, 180)
    },
    [panel, cancelPendingOpen],
  )

  const handlePaneClick = useCallback(() => {
    cancelPendingOpen()
    setMenu(null)
    panel.closeDrawer()
  }, [panel, cancelPendingOpen])

  const handleDragStart = useCallback(() => {
    cancelPendingOpen()
    interactingRef.current = true
    setGuides(EMPTY_GUIDES)
  }, [cancelPendingOpen])

  const handleDrag = useCallback(
    (_event: React.MouseEvent | MouseEvent | TouchEvent, node: Node, dragged: Node[]) => {
      const list = dragged && dragged.length > 0 ? dragged : [node]
      const draggedIds = new Set(list.map((n) => n.id).filter((id) => !id.startsWith('ghost:')))
      if (draggedIds.size === 0) return
      const current = nodesRef.current
      const posMap = new Map<string, { x: number; y: number }>()
      for (const n of list) posMap.set(n.id, n.position)
      const absRectOf = (n: Node): Rect => {
        const w = Number(n.width ?? (typeof n.style?.width === 'number' ? n.style.width : CARD_DEFAULT_WIDTH))
        const h = Number(n.height ?? (typeof n.style?.height === 'number' ? n.style.height : 138))
        const parent = n.parentId ? current.find((x) => x.id === n.parentId) : undefined
        const pos = posMap.get(n.id) ?? n.position
        const parentPos = parent ? posMap.get(parent.id) ?? parent.position : { x: 0, y: 0 }
        return { x: parentPos.x + pos.x, y: parentPos.y + pos.y, width: w, height: h }
      }
      const draggedRects = current.filter((n) => draggedIds.has(n.id)).map(absRectOf)
      const box = boundingBox(draggedRects)
      if (!box) return
      const others = current
        .filter((n) => !draggedIds.has(n.id) && !n.hidden && !n.id.startsWith('ghost:'))
        .map(absRectOf)
      const zoom = rf.getZoom() || 1
      const snap = computeSnap(box, others, 6 / zoom)
      if (snap.dx !== 0 || snap.dy !== 0) {
        setNodes((prev) =>
          prev.map((n) =>
            draggedIds.has(n.id) ? { ...n, position: { x: n.position.x + snap.dx, y: n.position.y + snap.dy } } : n,
          ),
        )
      }
      setGuides((prev) =>
        prev.vertical.join(',') === snap.guides.vertical.join(',') &&
        prev.horizontal.join(',') === snap.guides.horizontal.join(',')
          ? prev
          : snap.guides,
      )
    },
    [rf],
  )

  const handleDragStop = useCallback(
    (_event: React.MouseEvent | MouseEvent | TouchEvent, node: Node, dragged: Node[]) => {
      interactingRef.current = false
      setGuides(EMPTY_GUIDES)
      const current = nodesRef.current
      const list = (dragged && dragged.length > 0 ? dragged : [node]).filter((n) => !n.id.startsWith('ghost:'))
      const snap = snapRef.current
      if (list.length > 0) {
        const finalPos = new Map<string, { x: number; y: number }>()
        for (const n of list) finalPos.set(n.id, n.position)
        const finalSize = new Map<string, { w: number; h: number }>()
        for (const n of list) {
          finalSize.set(n.id, {
            w: Number(n.width ?? (typeof n.style?.width === 'number' ? n.style.width : CARD_DEFAULT_WIDTH)),
            h: Number(n.height ?? (typeof n.style?.height === 'number' ? n.style.height : 138)),
          })
        }
        const ops: CanvasOp[] = []
        const movedGroups: Array<{ group: GroupLayout; dx: number; dy: number }> = []

        for (const dn of list) {
          const unwrapped = unwrapId(dn.id)
          if (!unwrapped || unwrapped.type !== 'group') continue
          const g = snap.layout.groups.find((x) => x.id === unwrapped.id)
          if (!g) continue
          const pos = finalPos.get(dn.id) ?? dn.position
          const dx = Math.round(pos.x - g.x)
          const dy = Math.round(pos.y - g.y)
          if (dx === 0 && dy === 0) continue
          ops.push({ op: 'update_group', group_id: g.id, patch: { x: Math.round(pos.x), y: Math.round(pos.y) } })
          movedGroups.push({ group: g, dx, dy })
        }
        if (movedGroups.length > 0) {
          const movedChildren: Array<{ id: string; x: number; y: number }> = []
          const graphNodes = snap.graph?.nodes ?? snap.nodes.map((n) => ({ id: n.id }))
          for (const { group, dx, dy } of movedGroups) {
            for (const gn of graphNodes) {
              const ln = snap.layout.nodes[gn.id]
              const s = snap.nodes.find((n) => n.id === gn.id)
              const gid = ln?.group_id ?? s?.group_id ?? null
              if (gid === group.id && ln) {
                movedChildren.push({ id: gn.id, x: Math.round(ln.x + dx), y: Math.round(ln.y + dy) })
              }
            }
          }
          if (movedChildren.length > 0) ops.push({ op: 'set_layout', nodes: movedChildren })
        }

        for (const dn of list) {
          const unwrapped = unwrapId(dn.id)
          if (!unwrapped || unwrapped.type === 'group' || unwrapped.type === 'edge') continue
          if (unwrapped.type === 'node') {
            const n = current.find((x) => x.id === dn.id)
            if (!n) continue
            const pos = finalPos.get(dn.id) ?? n.position
            const size = finalSize.get(dn.id) ?? { w: CARD_DEFAULT_WIDTH, h: 138 }
            const parentGroup = n.parentId ? snap.layout.groups.find((g) => groupRfId(g.id) === n.parentId) : undefined
            let absX = pos.x
            let absY = pos.y
            let nextGroupId: string | null | undefined
            if (parentGroup) {
              absX = parentGroup.x + pos.x
              absY = parentGroup.y + pos.y
            } else {
              const center = { x: absX + size.w / 2, y: absY + size.h / 2 }
              const target = snap.layout.groups.find(
                (g) => !g.collapsed && pointInRect(center, { x: g.x, y: g.y, width: g.width, height: g.height }),
              )
              const prevGroupId = snap.layout.nodes[unwrapped.id]?.group_id ?? snap.nodes.find((s) => s.id === unwrapped.id)?.group_id ?? null
              if (target && target.id !== prevGroupId) nextGroupId = target.id
              else if (!target && prevGroupId) nextGroupId = null
            }
            const prev = snap.layout.nodes[unwrapped.id]
            const x = Math.round(absX)
            const y = Math.round(absY)
            const moved = !prev || Math.abs(prev.x - x) > 0.5 || Math.abs(prev.y - y) > 0.5
            if (moved || nextGroupId !== undefined) {
              const patch: { x: number; y: number; group_id?: string | null } = { x, y }
              if (nextGroupId !== undefined) patch.group_id = nextGroupId
              ops.push({ op: 'set_node_layout', node_id: unwrapped.id, patch })
            }
          } else if (unwrapped.type === 'sticky') {
            const pos = finalPos.get(dn.id) ?? dn.position
            const prev = snap.layout.notes.find((s) => s.id === unwrapped.id)
            if (!prev || Math.abs(prev.x - Math.round(pos.x)) > 0.5 || Math.abs(prev.y - Math.round(pos.y)) > 0.5) {
              ops.push({ op: 'update_sticky', note_id: unwrapped.id, patch: { x: Math.round(pos.x), y: Math.round(pos.y) } })
            }
          }
        }
        if (ops.length > 0) void store.patch(ops)
      }
      // Apply any snapshot that arrived during the drag.
      pendingSnapRef.current = snapshotRefLatest.current
      flushPendingSnapshot()
    },
    [store, flushPendingSnapshot],
  )

  // Keep the latest snapshot in a ref for drag stop (the prop in the callback closure can be stale).
  const snapshotRefLatest = useRef(snapshot)
  snapshotRefLatest.current = snapshot

  const handleConnect = useCallback(
    (connection: Connection) => {
      const source = connection.source ? unwrapId(connection.source) : null
      const target = connection.target ? unwrapId(connection.target) : null
      if (!source || !target || source.type !== 'node' || target.type !== 'node') return
      if (source.id === target.id) {
        panel.toast('不能把节点连到自己', 'warning')
        return
      }
      const snap = snapRef.current
      if ((snap.edges ?? []).some((e) => e.from === source.id && e.to === target.id)) {
        panel.toast('这条连线已经存在', 'info')
        return
      }
      void store.patch([{ op: 'add_edge', edge: { from: source.id, to: target.id, edge_type: 'normal' } }], {
        successToast: '已添加连线',
      })
    },
    [store, panel],
  )

  /* --------------------------- double click menu ------------------------ */

  const handleDoubleClick = useCallback(
    (event: React.MouseEvent) => {
      const target = event.target as Element | null
      if (target && typeof target.closest === 'function' && target.closest(GHOST_SELECTOR)) return
      const rect = wrapRef.current?.getBoundingClientRect()
      if (!rect) return
      event.preventDefault()
      const flow = rf.screenToFlowPosition({ x: event.clientX, y: event.clientY })
      const x = Math.max(8, Math.min(event.clientX - rect.left, rect.width - 216))
      const y = Math.max(8, Math.min(event.clientY - rect.top, rect.height - 208))
      setMenu({ x, y, flow: { x: Math.round(flow.x), y: Math.round(flow.y) } })
    },
    [rf],
  )

  useEffect(() => {
    if (!menu) return
    const onDown = (event: MouseEvent) => {
      const target = event.target as Element | null
      if (target && typeof target.closest === 'function' && target.closest('.cc-context-menu')) return
      setMenu(null)
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        setMenu(null)
      }
    }
    document.addEventListener('mousedown', onDown, true)
    document.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('mousedown', onDown, true)
      document.removeEventListener('keydown', onKey, true)
    }
  }, [menu])

  /* ----------------------------- canvas tools --------------------------- */

  const centerFlow = useCallback(() => {
    const rect = wrapRef.current?.getBoundingClientRect()
    if (!rect) return { x: 120, y: 120 }
    const point = rf.screenToFlowPosition({ x: rect.left + rect.width / 2 - 130, y: rect.top + rect.height / 2 - 70 })
    return { x: Math.round(point.x), y: Math.round(point.y) }
  }, [rf])

  const arrangeAll = useCallback(async () => {
    const snap = snapRef.current
    const graphNodes = snap.graph?.nodes ?? snap.nodes.map((n) => ({ id: n.id, kind: n.kind }))
    if (graphNodes.length === 0) {
      panel.toast('画板里还没有节点', 'info')
      return
    }
    setArranging(true)
    try {
      const layoutNodes = snap.layout.nodes
      const summaryMap = new Map(snap.nodes.map((n) => [n.id, n]))
      const nodesForElk = graphNodes.map((g) => ({
        id: g.id,
        width: layoutNodes[g.id]?.width ?? CARD_DEFAULT_WIDTH,
        height: layoutNodes[g.id]?.height ?? defaultCardHeight((g as { kind?: string }).kind as CardNodeData['node']['kind'] ?? 'step', summaryMap.get(g.id), state.showThumbs),
      }))
      const ids = new Set(nodesForElk.map((n) => n.id))
      const edgesForElk = (snap.edges ?? [])
        .filter((e) => ids.has(e.from) && ids.has(e.to))
        .map((e) => ({ from: e.from, to: e.to }))
      const positions = await arrangeNodesWithElk(nodesForElk, edgesForElk, 'RIGHT')
      const ops: CanvasOp[] = [
        {
          op: 'set_layout',
          nodes: nodesForElk.map((n) => ({
            id: n.id,
            x: Math.round((positions[n.id]?.x ?? 0) + 40),
            y: Math.round((positions[n.id]?.y ?? 0) + 40),
            width: n.width,
            height: n.height,
          })),
        },
      ]
      await store.patch(ops, { successToast: '已整理全部节点（可 Ctrl+Z 撤销）' })
    } finally {
      setArranging(false)
    }
  }, [store, panel, state.showThumbs])

  /* --------------------------- selection actions ------------------------ */

  const snap = snapshot
  const cardIds = selection.nodes.filter((id) => id.startsWith(NODE_PREFIX)).map((id) => id.slice(NODE_PREFIX.length))
  const groupIds = selection.nodes.filter((id) => id.startsWith(GROUP_PREFIX)).map((id) => id.slice(GROUP_PREFIX.length))
  const stickyIds = selection.nodes.filter((id) => id.startsWith(STICKY_PREFIX)).map((id) => id.slice(STICKY_PREFIX.length))
  const edgeIds = selection.edges.filter((id) => id.startsWith(EDGE_PREFIX)).map((id) => id.slice(EDGE_PREFIX.length))
  const summaryOf = (id: string): NodeSummary | undefined => snap.nodes.find((n) => n.id === id)
  const singleCard = cardIds.length === 1 && groupIds.length === 0 && stickyIds.length === 0 && edgeIds.length === 0 ? summaryOf(cardIds[0]!) : undefined
  const singleGroup = groupIds.length === 1 && cardIds.length === 0 && stickyIds.length === 0 && edgeIds.length === 0 ? snap.layout.groups.find((g) => g.id === groupIds[0]) : undefined
  const singleEdge = edgeIds.length === 1 && cardIds.length === 0 && groupIds.length === 0 && stickyIds.length === 0 ? snap.edges.find((e) => e.id === edgeIds[0]) : undefined
  const singleSticky = stickyIds.length === 1 && cardIds.length === 0 && groupIds.length === 0 && edgeIds.length === 0 ? snap.layout.notes.find((n) => n.id === stickyIds[0]) : undefined
  const selectionCount = selection.nodes.length + selection.edges.length
  const selectionTitle =
    selectionCount === 0
      ? ''
      : singleCard
        ? '节点'
        : singleGroup
          ? '分组'
          : singleEdge
            ? '连线'
            : singleSticky
              ? '便签'
              : `已选 ${selectionCount} 项`

  const deleteNodes = (ids: string[]) => {
    const currentSnap = snapRef.current
    const idSet = new Set(ids)
    const edgeOps: CanvasOp[] = (currentSnap.edges ?? [])
      .filter((e) => idSet.has(e.from) || idSet.has(e.to))
      .map((e) => ({ op: 'remove_edge', edge_id: e.id }))
    const nodeOps: CanvasOp[] = ids.map((id) => ({ op: 'remove_node', node_id: id }))
    panel.confirm({
      title: ids.length === 1 ? `删除节点「${summaryOf(ids[0]!)?.title ?? ids[0]}」？` : `删除 ${ids.length} 个节点？`,
      message: '节点及其连线将从画板移除；为保护内容，磁盘上的节点 .md 文件会保留。',
      confirmLabel: '删除',
      danger: true,
      run: async () => {
        const result = await store.patch([...edgeOps, ...nodeOps])
        if (result.ok) panel.closeDrawerFor(ids)
      },
    })
  }

  const deleteEdgeIds = (ids: string[]) => {
    panel.confirm({
      title: ids.length === 1 ? '删除连线' : `删除 ${ids.length} 条连线？`,
      message: '连线将从 BOARD.md 的拓扑中移除。',
      confirmLabel: '删除',
      danger: true,
      run: async () => {
        await store.patch(ids.map((id) => ({ op: 'remove_edge', edge_id: id })))
      },
    })
  }

  const deleteGroup = (groupId: string) => {
    const group = snap.layout.groups.find((g) => g.id === groupId)
    panel.confirm({
      title: `删除分组「${group?.label ?? groupId}」？`,
      message: '只删除分组框，组内节点会保留在画布上。',
      confirmLabel: '删除分组',
      danger: true,
      run: async () => {
        await store.patch([{ op: 'remove_group', group_id: groupId }])
      },
    })
  }

  const deleteStickies = (ids: string[]) => {
    panel.confirm({
      title: ids.length === 1 ? '删除便签' : `删除 ${ids.length} 张便签？`,
      message: '便签内容将被移除，且无法恢复。',
      confirmLabel: '删除',
      danger: true,
      run: async () => {
        await store.patch(ids.map((id) => ({ op: 'remove_sticky', note_id: id })))
      },
    })
  }

  const setFrozenNodes = (ids: string[], frozen: boolean) => {
    const ops: CanvasOp[] = ids.map((id) => ({ op: 'set_frozen', target_kind: 'node', target_id: id, frozen, by: 'human' }))
    void store.patch(ops, { successToast: frozen ? '已冻结所选节点，AI 无法修改' : '已解锁所选节点' })
  }

  const createGroupFromSelection = () => {
    const ids = cardIds
    if (ids.length === 0) return
    const rects: Rect[] = ids.map((id) => {
      const ln = snapRef.current.layout.nodes[id]
      const s = summaryOf(id)
      return {
        x: ln?.x ?? 0,
        y: ln?.y ?? 0,
        width: ln?.width ?? CARD_DEFAULT_WIDTH,
        height: ln?.height ?? defaultCardHeight(s?.kind ?? 'step', s, state.showThumbs),
      }
    })
    const box = boundingBox(rects)
    if (!box) return
    const padded = padRect(box, { left: 28, top: 56, right: 28, bottom: 28 })
    const groupId = randomId('grp', 6)
    const ops: CanvasOp[] = [
      {
        op: 'add_group',
        group: {
          id: groupId,
          label: '新分组',
          x: Math.round(padded.x),
          y: Math.round(padded.y),
          width: Math.round(padded.width),
          height: Math.round(padded.height),
        },
      },
      { op: 'set_layout', nodes: ids.map((id) => ({ id, group_id: groupId })) },
    ]
    void store.patch(ops, { successToast: '已创建分组（双击标题可重命名）' })
  }

  const openAssignForSelection = () => {
    const refs: ReferenceSpec[] = []
    if (singleCard) refs.push({ kind: 'node', node_id: singleCard.id })
    else if (cardIds.length > 0) refs.push({ kind: 'region', node_ids: [...cardIds] })
    if (singleGroup) refs.push({ kind: 'group', group_id: singleGroup.id })
    if (singleEdge) refs.push({ kind: 'edge', edge_id: singleEdge.id })
    if (refs.length === 0) return
    panel.openAssign(refs, {
      title: singleCard ? singleCard.title : cardIds.length > 1 ? `${cardIds.length} 个节点的区域` : undefined,
      targetNodeId: singleCard?.id,
    })
  }

  const insertSelectionReference = () => {
    const refs: ReferenceSpec[] = []
    if (singleCard) refs.push({ kind: 'node', node_id: singleCard.id })
    else if (cardIds.length > 0) refs.push({ kind: 'region', node_ids: [...cardIds] })
    if (singleGroup) refs.push({ kind: 'group', group_id: singleGroup.id })
    if (singleEdge) refs.push({ kind: 'edge', edge_id: singleEdge.id })
    if (refs.length > 0) panel.insertReference(refs)
  }

  const allSelectedFrozen = cardIds.length > 0 && cardIds.every((id) => Boolean(summaryOf(id)?.frozen))

  const selectionBar = selectionCount > 0 && !menu && !overlayOpen

  const miniMapColor = useCallback(
    (node: Node) => {
      if (node.type === 'group') return theme === 'dark' ? '#2a2e37' : '#e7ebf2'
      if (node.type === 'sticky') return '#f5d76e'
      if (node.type === 'ghost') return '#8b5cf6'
      const data = node.data as unknown as CardNodeData
      if (data.node?.degraded || !data.node?.source_exists) return '#f59e0b'
      return STATUS_COLORS[data.node?.status] ?? '#94a3b8'
    },
    [theme],
  )

  const guideOffset = 10000

  return (
    <div
      ref={wrapRef}
      className={cn('cc-flow-wrap', ghostPreview ? 'cc-flow-ghost-wrap' : undefined)}
      onDoubleClick={handleDoubleClick}
    >
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={NODE_TYPES}
        edgeTypes={EDGE_TYPES_MAP}
        onNodesChange={handleNodesChange}
        onEdgesChange={handleEdgesChange}
        onConnect={handleConnect}
        onNodeClick={handleNodeClick}
        onNodeDragStart={handleDragStart}
        onNodeDrag={handleDrag}
        onNodeDragStop={handleDragStop}
        onSelectionChange={handleSelectionChange}
        onPaneClick={handlePaneClick}
        defaultViewport={initialViewport}
        fitView={!initialViewport}
        fitViewOptions={FIT_VIEW_OPTIONS}
        minZoom={0.2}
        maxZoom={2.5}
        panOnDrag={[1, 2]}
        panOnScroll={false}
        panActivationKeyCode="Space"
        selectionOnDrag
        selectionMode={SelectionMode.Partial}
        multiSelectionKeyCode="Shift"
        deleteKeyCode={null}
        zoomOnDoubleClick={false}
        nodesDraggable
        nodesConnectable
        elementsSelectable
        onlyRenderVisibleElements={false}
        proOptions={{ hideAttribution: true }}
        connectionRadius={30}
        className="cc-flow"
      >
        <Background variant={BackgroundVariant.Dots} gap={22} size={1.5} color={palette.dots} />
        <Controls showInteractive={false} position="bottom-left" className="cc-rf-controls" />
        <MiniMap
          position="bottom-right"
          pannable
          zoomable
          nodeColor={miniMapColor}
          nodeStrokeColor="transparent"
          nodeStrokeWidth={0}
          nodeBorderRadius={4}
          bgColor={palette.minimapBg}
          maskColor={palette.minimapMask}
          maskStrokeColor={palette.minimapStroke}
          className="cc-rf-minimap"
          ariaLabel="画布缩略图"
        />
        <ViewportPortal>
          {guides.vertical.map((x, index) => (
            <div
              key={`v-${index}-${x}`}
              className="cc-helper-line cc-helper-line-v"
              style={{ transform: `translate(${x}px, -${guideOffset}px)`, height: guideOffset * 2 }}
            />
          ))}
          {guides.horizontal.map((y, index) => (
            <div
              key={`h-${index}-${y}`}
              className="cc-helper-line cc-helper-line-h"
              style={{ transform: `translate(-${guideOffset}px, ${y}px)`, width: guideOffset * 2 }}
            />
          ))}
        </ViewportPortal>
      </ReactFlow>

      <svg className="cc-edge-defs" width="0" height="0" aria-hidden="true" focusable="false">
        <defs>
          <marker id="cc-arrow-normal" viewBox="0 0 10 10" refX="8.6" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
            <path d="M0 0L10 5L0 10z" fill={EDGE_COLORS.normal} />
          </marker>
          <marker id="cc-arrow-conditional" viewBox="0 0 10 10" refX="8.6" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
            <path d="M0 0L10 5L0 10z" fill={EDGE_COLORS.conditional} />
          </marker>
          <marker id="cc-arrow-loop_back" viewBox="0 0 10 10" refX="8.6" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
            <path d="M0 0L10 5L0 10z" fill={EDGE_COLORS.loop_back} />
          </marker>
          <marker id="cc-arrow-broken" viewBox="0 0 10 10" refX="8.6" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
            <path d="M0 0L10 5L0 10z" fill={EDGE_COLORS.broken} />
          </marker>
          <marker id="cc-arrow-ghost" viewBox="0 0 10 10" refX="8.6" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
            <path d="M0 0L10 5L0 10z" fill={EDGE_COLORS.ghost} />
          </marker>
        </defs>
      </svg>

      <div className="cc-canvas-tools">
        <button
          type="button"
          className="cc-canvas-tool"
          title="适应画布（显示全部节点）"
          aria-label="适应画布"
          onClick={() => {
            void rf.fitView(FIT_VIEW_OPTIONS)
          }}
        >
          <IconFit size={16} />
        </button>
        <button
          type="button"
          className="cc-canvas-tool"
          title="整理全部节点（ELK 自动排布）"
          aria-label="整理全部节点"
          disabled={arranging || built.nodes.length === 0}
          onClick={() => {
            void arrangeAll()
          }}
        >
          {arranging ? <Spinner size={14} /> : <IconArrange size={16} />}
        </button>
      </div>

      {built.nodes.length === 0 && built.edges.length === 0 && !ghostPreview ? (
        <div className="cc-canvas-empty">
          <div className="cc-canvas-empty-card">
            <div className="cc-canvas-empty-icon">
              <CanvasIcon size={28} />
            </div>
            <div className="cc-canvas-empty-title">这张画板还是空的</div>
            <div className="cc-canvas-empty-desc">双击画布空白处打开创建菜单，或从这里开始：</div>
            <div className="cc-canvas-empty-actions">
              <button type="button" className="cc-btn cc-btn-primary cc-btn-sm" onClick={() => panel.createStepAt(centerFlow(), 'step')}>
                <IconPlus size={13} />
                新建步骤
              </button>
              <button type="button" className="cc-btn cc-btn-sm" onClick={() => panel.createStepAt(centerFlow(), 'gate')}>
                <IconGate size={13} />
                新建审批门
              </button>
              <button type="button" className="cc-btn cc-btn-sm" onClick={() => panel.createStickyAt(centerFlow())}>
                <IconSticky size={13} />
                新建便签
              </button>
              <button type="button" className="cc-btn cc-btn-sm" onClick={() => panel.linkFileAt(centerFlow())}>
                <IconFile size={13} />
                链接已有 .md
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {selectionBar ? (
        <div className="cc-selection-bar" role="toolbar" aria-label="选区操作" onMouseDown={(event) => event.stopPropagation()}>
          <span className="cc-selection-label">{selectionTitle}</span>

          {singleCard ? (
            <>
              <button type="button" className="cc-btn cc-btn-primary cc-btn-sm" onClick={openAssignForSelection} title="引用该节点并指派给 AI 会话修改">
                <IconAt size={13} />
                让 AI 改
              </button>
              <button type="button" className="cc-btn cc-btn-sm" onClick={insertSelectionReference} title="把引用令牌插入当前对话输入框">
                <IconQuote size={13} />
                插入对话
              </button>
              <button type="button" className="cc-btn cc-btn-sm" onClick={() => panel.openDrawer(singleCard.id)}>
                详情
              </button>
              {singleCard.owner_session ? (
                <button type="button" className="cc-btn cc-btn-sm" onClick={() => panel.openSession(singleCard.owner_session!)} title={`跳转到负责会话 ${singleCard.owner_session}`}>
                  <IconJump size={13} />
                  负责会话
                </button>
              ) : null}
              {singleCard.kind === 'gate' ? (
                <>
                  <button
                    type="button"
                    className="cc-btn cc-btn-sm cc-btn-ok"
                    onClick={() => {
                      void store.patch([{ op: 'gate_decision', node_id: singleCard.id, decision: 'approve' }], { successToast: '审批门已通过' })
                    }}
                  >
                    <IconCheck size={13} />
                    通过
                  </button>
                  <button
                    type="button"
                    className="cc-btn cc-btn-sm cc-btn-danger-ghost"
                    onClick={() => {
                      const nodeId = singleCard.id
                      panel.confirm({
                        title: `驳回审批门「${singleCard.title}」？`,
                        message: '驳回将记录审批结论并通知相关会话。',
                        confirmLabel: '驳回',
                        danger: true,
                        run: async () => {
                          await store.patch([{ op: 'gate_decision', node_id: nodeId, decision: 'reject' }])
                        },
                      })
                    }}
                  >
                    <IconX size={13} />
                    驳回
                  </button>
                </>
              ) : null}
              <button
                type="button"
                className="cc-btn cc-btn-sm"
                onClick={() => setFrozenNodes([singleCard.id], !singleCard.frozen)}
                title={singleCard.frozen ? '解锁该节点' : '冻结后 AI 无法修改该节点'}
              >
                {singleCard.frozen ? <IconUnlock size={13} /> : <IconLock size={13} />}
                {singleCard.frozen ? '解锁' : '冻结'}
              </button>
              {singleCard.group_id ? (
                <button
                  type="button"
                  className="cc-btn cc-btn-sm"
                  onClick={() => {
                    void store.patch([{ op: 'set_node_layout', node_id: singleCard.id, patch: { group_id: null } }], {
                      successToast: '已移出分组',
                    })
                  }}
                >
                  移出分组
                </button>
              ) : null}
              <button type="button" className="cc-btn cc-btn-sm cc-btn-danger-ghost" onClick={() => deleteNodes([singleCard.id])} title="删除节点">
                <IconTrash size={13} />
                删除
              </button>
            </>
          ) : null}

          {!singleCard && cardIds.length > 0 ? (
            <>
              <button type="button" className="cc-btn cc-btn-primary cc-btn-sm" onClick={openAssignForSelection}>
                <IconAt size={13} />
                区域让 AI 改
              </button>
              <button type="button" className="cc-btn cc-btn-sm" onClick={insertSelectionReference}>
                <IconQuote size={13} />
                插入对话
              </button>
              <button type="button" className="cc-btn cc-btn-sm" onClick={createGroupFromSelection} title="把所选节点收进一个分组框">
                创建分组
              </button>
              <button type="button" className="cc-btn cc-btn-sm" onClick={() => panel.arrangeSelection([...cardIds], 'RIGHT')} title="仅对所选节点横向自动排布">
                <IconArrange size={13} />
                横向排布
              </button>
              <button type="button" className="cc-btn cc-btn-sm" onClick={() => panel.arrangeSelection([...cardIds], 'DOWN')} title="仅对所选节点纵向自动排布">
                纵向排布
              </button>
              <button type="button" className="cc-btn cc-btn-sm" onClick={() => setFrozenNodes(cardIds, !allSelectedFrozen)}>
                {allSelectedFrozen ? <IconUnlock size={13} /> : <IconLock size={13} />}
                {allSelectedFrozen ? '解锁所选' : '冻结所选'}
              </button>
              <button type="button" className="cc-btn cc-btn-sm cc-btn-danger-ghost" onClick={() => deleteNodes(cardIds)}>
                <IconTrash size={13} />
                删除
              </button>
            </>
          ) : null}

          {singleGroup ? (
            <>
              {cardIds.length === 0 ? (
                <>
                  <button type="button" className="cc-btn cc-btn-primary cc-btn-sm" onClick={openAssignForSelection}>
                    <IconAt size={13} />
                    分组让 AI 改
                  </button>
                  <button type="button" className="cc-btn cc-btn-sm" onClick={insertSelectionReference}>
                    <IconQuote size={13} />
                    插入对话
                  </button>
                  <button
                    type="button"
                    className="cc-btn cc-btn-sm"
                    onClick={() => {
                      void store.patch([{ op: 'update_group', group_id: singleGroup.id, patch: { collapsed: !singleGroup.collapsed } }])
                    }}
                  >
                    {singleGroup.collapsed ? '展开分组' : '折叠分组'}
                  </button>
                  <button
                    type="button"
                    className="cc-btn cc-btn-sm"
                    onClick={() => {
                      void store.patch(
                        [{ op: 'set_frozen', target_kind: 'group', target_id: singleGroup.id, frozen: !singleGroup.frozen, by: 'human' }],
                        { successToast: singleGroup.frozen ? '分组已解锁' : '分组已冻结，组内节点均受保护' },
                      )
                    }}
                  >
                    {singleGroup.frozen ? <IconUnlock size={13} /> : <IconLock size={13} />}
                    {singleGroup.frozen ? '解锁分组' : '冻结分组'}
                  </button>
                  <button type="button" className="cc-btn cc-btn-sm cc-btn-danger-ghost" onClick={() => deleteGroup(singleGroup.id)}>
                    <IconTrash size={13} />
                    删除分组
                  </button>
                </>
              ) : null}
            </>
          ) : null}

          {!singleGroup && groupIds.length > 0 && cardIds.length === 0 ? (
            <>
              <button
                type="button"
                className="cc-btn cc-btn-sm cc-btn-danger-ghost"
                onClick={() => {
                  panel.confirm({
                    title: `删除 ${groupIds.length} 个分组？`,
                    message: '只删除分组框，组内节点会保留在画布上。',
                    confirmLabel: '删除',
                    danger: true,
                    run: async () => {
                      await store.patch(groupIds.map((id) => ({ op: 'remove_group', group_id: id })))
                    },
                  })
                }}
              >
                <IconTrash size={13} />
                删除分组
              </button>
            </>
          ) : null}

          {singleEdge ? (
            <>
              <button type="button" className="cc-btn cc-btn-primary cc-btn-sm" onClick={openAssignForSelection}>
                <IconAt size={13} />
                连线让 AI 改
              </button>
              <button type="button" className="cc-btn cc-btn-sm" onClick={insertSelectionReference}>
                <IconQuote size={13} />
                插入对话
              </button>
              <span className="cc-selection-sep" />
              {(['normal', 'conditional', 'loop_back'] as const).map((type) => (
                <button
                  key={type}
                  type="button"
                  className={cn('cc-btn cc-btn-sm cc-type-btn', (singleEdge.edge_type ?? 'normal') === type && 'cc-btn-active')}
                  onClick={() => {
                    void store.patch([{ op: 'update_edge', edge_id: singleEdge.id, patch: { edge_type: type } }])
                  }}
                >
                  {type === 'normal' ? '依赖边' : type === 'conditional' ? '条件边' : '回环边'}
                </button>
              ))}
              <button type="button" className="cc-btn cc-btn-sm cc-btn-danger-ghost" onClick={() => deleteEdgeIds([singleEdge.id])}>
                <IconTrash size={13} />
                删除
              </button>
            </>
          ) : null}

          {!singleEdge && edgeIds.length > 0 ? (
            <button type="button" className="cc-btn cc-btn-sm cc-btn-danger-ghost" onClick={() => deleteEdgeIds(edgeIds)}>
              <IconTrash size={13} />
              删除连线
            </button>
          ) : null}

          {singleSticky ? (
            <button type="button" className="cc-btn cc-btn-sm cc-btn-danger-ghost" onClick={() => deleteStickies([singleSticky.id])}>
              <IconTrash size={13} />
              删除便签
            </button>
          ) : null}
          {!singleSticky && stickyIds.length > 0 ? (
            <button type="button" className="cc-btn cc-btn-sm cc-btn-danger-ghost" onClick={() => deleteStickies(stickyIds)}>
              <IconTrash size={13} />
              删除便签
            </button>
          ) : null}

          {singleCard && (singleCard.frozen || singleCard.pending_proposals > 0) ? (
            <span className="cc-selection-hint">
              {singleCard.frozen ? '已冻结：AI 无法修改' : `${singleCard.pending_proposals} 条提议待审`}
            </span>
          ) : null}
        </div>
      ) : null}

      {menu ? (
        <div
          className="cc-context-menu"
          style={{ left: menu.x, top: menu.y }}
          role="menu"
          onMouseDown={(event) => event.stopPropagation()}
        >
          <div className="cc-context-title">在此处创建</div>
          <button
            type="button"
            className="cc-context-item"
            role="menuitem"
            onClick={() => {
              const pos = menu.flow
              setMenu(null)
              panel.createStepAt(pos, 'step')
            }}
          >
            <IconStep size={15} />
            新建步骤节点
          </button>
          <button
            type="button"
            className="cc-context-item"
            role="menuitem"
            onClick={() => {
              const pos = menu.flow
              setMenu(null)
              panel.createStepAt(pos, 'gate')
            }}
          >
            <IconGate size={15} />
            新建审批门
          </button>
          <button
            type="button"
            className="cc-context-item"
            role="menuitem"
            onClick={() => {
              const pos = menu.flow
              setMenu(null)
              panel.createStickyAt(pos)
            }}
          >
            <IconSticky size={15} />
            新建便签
          </button>
          <div className="cc-context-sep" />
          <button
            type="button"
            className="cc-context-item"
            role="menuitem"
            onClick={() => {
              const pos = menu.flow
              setMenu(null)
              panel.linkFileAt(pos)
            }}
          >
            <IconFile size={15} />
            链接已有 .md
          </button>
        </div>
      ) : null}
    </div>
  )
}
