/**
 * React Flow canvas — v2 interaction model:
 *  - left-drag on blank pans, Shift+drag box-selects, Shift+click multi-selects;
 *  - single click selects only; double-click card body (or dock “详情” / menu) opens the drawer;
 *  - click-to-connect mode from the selection dock / node menu;
 *  - visible “+ 新建” toolbar, right-click create/node/edge/group/sticky menus;
 *  - phase navigator, zoom HUD, help/hints, minimap toggle, far-zoom LOD;
 *  - readable initial framing for large boards, magnetic snap, ELK arrange, ghost previews.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Background,
  BackgroundVariant,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  SelectionMode,
  ViewportPortal,
  useReactFlow,
  useViewport,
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
  EDGE_PREFIX,
  edgeRfId,
  FlowActions,
  groupRfId,
  GROUP_PREFIX,
  STICKY_PREFIX,
  stickyRfId,
  unwrapId,
  type CardNodeData,
} from './flow'
import { EDGE_TYPES_MAP, requestEdgeEdit } from './edges'
import { NODE_TYPES } from './nodes'
import {
  arrangeNodesWithElk,
  boundingBox,
  CANVAS_TOP_RESERVED,
  computeSnap,
  fitViewportFor,
  fitZoomFor,
  focusViewportFor,
  padRect,
  pointInRect,
  viewportFramesBox,
  type AlignmentGuides,
  type Rect,
} from './layout'
import { CANVAS_THEME, EDGE_COLORS, STATUS_COLORS, useThemeMode } from './theme'
import {
  CanvasIcon,
  IconArrange,
  IconAt,
  IconCheck,
  IconEye,
  IconFile,
  IconFit,
  IconGate,
  IconJump,
  IconLink,
  IconLock,
  IconMinus,
  IconPencil,
  IconPlus,
  IconQuote,
  IconRefresh,
  IconStep,
  IconSticky,
  IconTrash,
  IconUnlock,
  IconX,
} from './icons'
import { Spinner, hasOpenModal } from './ui'
import { randomId } from './ids'
import { cn, isEditableTarget } from './util'
import type { CanvasPanelApi } from './types'
import type { CanvasStore, CanvasStoreState } from './store'

export interface CanvasBoardProps {
  store: CanvasStore
  state: CanvasStoreState
  sessionId: string
  panel: CanvasPanelApi
  ghostPreview: Preview | null
  /** True while a drawer/sheet overlays the canvas (hides the floating selection dock). */
  overlayOpen?: boolean
}

const EMPTY_GUIDES: AlignmentGuides = { vertical: [], horizontal: [] }
const FIT_VIEW_OPTIONS = { padding: 0.16, maxZoom: 1.0, minZoom: 0.26 }
/** Below this fit-all zoom a board opens focused on its first phase at a readable zoom. */
const MIN_READABLE_FIT = 0.68
const READABLE_FOCUS_ZOOM = 0.86
const HINT_STORAGE_KEY = 'dsh-weaveflow:canvas-hint'

const GHOST_SELECTOR = [
  '.react-flow__node',
  '.react-flow__edge',
  '.react-flow__controls',
  '.react-flow__minimap',
  '.react-flow__panel',
  '.cc-selection-bar',
  '.cc-context-menu',
  '.cc-canvas-hud',
  '.cc-phase-nav',
  '.cc-canvas-hints',
  '.cc-connect-hint',
  '.cc-canvas-empty',
  '.cc-edge-defs',
].join(', ')

type CanvasMenu =
  | { kind: 'create'; x: number; y: number; flow: { x: number; y: number } }
  | { kind: 'node'; x: number; y: number; nodeId: string }
  | { kind: 'edge'; x: number; y: number; edgeId: string }
  | { kind: 'group'; x: number; y: number; groupId: string }
  | { kind: 'sticky'; x: number; y: number; noteId: string }

interface PhaseInfo {
  id: string
  label: string
  x: number
  y: number
  width: number
  height: number
  done: number
  count: number
  lane: number
}

function readHintVisible(): boolean {
  try {
    return localStorage.getItem(HINT_STORAGE_KEY) !== '1'
  } catch {
    return true
  }
}

/** Bounding box of the rendered graph in absolute flow coordinates. */
function contentBoxOf(nodes: Node[]): Rect | undefined {
  const boxes: Rect[] = []
  for (const n of nodes) {
    if (n.id.startsWith('ghost:') || n.hidden) continue
    const parent = n.parentId ? nodes.find((p) => p.id === n.parentId) : undefined
    const x = (n.position?.x ?? 0) + (parent?.position?.x ?? 0)
    const y = (n.position?.y ?? 0) + (parent?.position?.y ?? 0)
    const width = Number(n.width ?? (typeof n.style?.width === 'number' ? n.style.width : CARD_DEFAULT_WIDTH))
    const height = Number(n.height ?? (typeof n.style?.height === 'number' ? n.style.height : 150))
    if (Number.isFinite(x) && Number.isFinite(y) && width > 0 && height > 0) boxes.push({ x, y, width, height })
  }
  return boundingBox(boxes) ?? undefined
}

function nextEdgeType(type: 'normal' | 'conditional' | 'loop_back'): 'normal' | 'conditional' | 'loop_back' {
  return type === 'normal' ? 'conditional' : type === 'conditional' ? 'loop_back' : 'normal'
}

function edgeTypeLabel(type: string | undefined): string {
  return type === 'conditional' ? '条件边' : type === 'loop_back' ? '回环边' : '依赖边'
}

/** Mark the connect-mode source card (class only, no geometry changes). */
function markConnectSource(list: Node[], from: string | null): Node[] {
  const srcId = from ? cardRfId(from) : null
  let changed = false
  const next = list.map((node) => {
    const current = typeof node.className === 'string' ? node.className : ''
    const cleaned = current.replace(/\s*cc-connect-source\b/g, '').trim()
    const want = srcId !== null && node.id === srcId
    const className = want ? `${cleaned} cc-connect-source`.trim() : cleaned
    if (className === current) return node
    changed = true
    return { ...node, className: className || undefined }
  })
  return changed ? next : list
}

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

/* ------------------------------ zoom HUD -------------------------------- */

function ZoomHud({
  arranging,
  onArrange,
  onFit,
  showMinimap,
  onToggleMinimap,
}: {
  arranging: boolean
  onArrange: () => void
  onFit: () => void
  showMinimap: boolean
  onToggleMinimap: () => void
}) {
  const rf = useReactFlow()
  const { zoom } = useViewport()
  const pct = Math.max(5, Math.round((zoom || 1) * 100))
  return (
    <div className="cc-canvas-hud cc-canvas-hud-right" role="toolbar" aria-label="画布视图">
      <div className="cc-zoom-group">
        <button
          type="button"
          className="cc-hud-btn cc-hud-icon"
          title="缩小"
          aria-label="缩小"
          onClick={() => {
            void rf.zoomOut({ duration: 140 })
          }}
        >
          <IconMinus size={14} />
        </button>
        <button
          type="button"
          className="cc-zoom-pct"
          title="适应全部节点（F）"
          aria-label={`当前缩放 ${pct}%，点击适应画布`}
          onClick={onFit}
        >
          {pct}%
        </button>
        <button
          type="button"
          className="cc-hud-btn cc-hud-icon"
          title="放大"
          aria-label="放大"
          onClick={() => {
            void rf.zoomIn({ duration: 140 })
          }}
        >
          <IconPlus size={14} />
        </button>
      </div>
      <span className="cc-hud-sep" />
      <button
        type="button"
        className="cc-hud-btn"
        title="适应全部节点（F）"
        onClick={onFit}
      >
        <IconFit size={14} />
        <span>适应</span>
      </button>
      <button
        type="button"
        className="cc-hud-btn"
        title="缩放到 100%"
        onClick={() => {
          void rf.zoomTo(1, { duration: 200 })
        }}
      >
        1:1
      </button>
      <button
        type="button"
        className="cc-hud-btn"
        title="自动整理全部节点（ELK 分层排布）"
        aria-label="整理全部节点"
        disabled={arranging}
        onClick={onArrange}
      >
        {arranging ? <Spinner size={12} /> : <IconArrange size={14} />}
        <span>整理</span>
      </button>
      <span className="cc-hud-sep" />
      <button
        type="button"
        className={cn('cc-hud-btn cc-hud-icon', showMinimap && 'cc-hud-on')}
        title={showMinimap ? '隐藏小地图' : '显示小地图'}
        aria-label="切换小地图"
        aria-pressed={showMinimap}
        onClick={onToggleMinimap}
      >
        <IconEye size={14} />
      </button>
    </div>
  )
}

/* --------------------------- far-zoom LOD watcher ------------------------ */

function LodWatcher({ onChange }: { onChange: (far: boolean) => void }) {
  const { zoom } = useViewport()
  const far = (zoom || 1) < 0.56
  useEffect(() => {
    onChange(far)
  }, [far, onChange])
  return null
}

/* ---------------------------- phase navigator ---------------------------- */

function PhaseNav({
  phases,
  activeId,
  onFocus,
}: {
  phases: PhaseInfo[]
  activeId: string | null
  onFocus: (groupId: string) => void
}) {
  if (phases.length === 0) return null
  return (
    <nav className="cc-phase-nav" aria-label="阶段导航">
      {phases.map((phase) => (
        <button
          key={phase.id}
          type="button"
          className={cn('cc-phase-chip', `cc-lane-${phase.lane}`, activeId === phase.id && 'cc-phase-chip-active')}
          onClick={() => onFocus(phase.id)}
          title={`${phase.label} · ${phase.count} 个节点，${phase.done} 个已完成（点击聚焦阶段）`}
        >
          <span className="cc-phase-dot" aria-hidden="true" />
          <span className="cc-phase-label">{phase.label}</span>
          <span className="cc-phase-count">
            {phase.done}/{phase.count}
          </span>
        </button>
      ))}
    </nav>
  )
}

/* ------------------------------- FlowInner ------------------------------- */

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

  /* --------------------------- interaction state ------------------------ */

  const [selection, setSelection] = useState<{ nodes: string[]; edges: string[] }>({ nodes: [], edges: [] })
  const selectionRef = useRef<{ nodes: Set<string>; edges: Set<string> }>({ nodes: new Set(), edges: new Set() })
  const [guides, setGuides] = useState<AlignmentGuides>(EMPTY_GUIDES)
  const [menu, setMenu] = useState<CanvasMenu | null>(null)
  const [connectFrom, setConnectFrom] = useState<string | null>(null)
  const connectRef = useRef<string | null>(null)
  connectRef.current = connectFrom
  const [arranging, setArranging] = useState(false)
  const [lodFar, setLodFar] = useState(false)
  const [showMinimap, setShowMinimap] = useState(true)
  const [activePhaseId, setActivePhaseId] = useState<string | null>(null)
  const [helpOpen, setHelpOpen] = useState(false)
  const [hintBar, setHintBar] = useState<boolean>(() => readHintVisible())
  const wrapRef = useRef<HTMLDivElement | null>(null)
  const nodesRef = useRef<Node[]>([])
  const edgesRef = useRef<Edge[]>([])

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

  const [nodes, setNodes] = useState<Node[]>(() => markConnectSource(builtNodes, null))
  const [edges, setEdges] = useState<Edge[]>(() => builtEdges)
  nodesRef.current = nodes
  edgesRef.current = edges

  useEffect(() => {
    setNodes(markConnectSource(builtNodes, connectRef.current))
    setEdges(builtEdges)
  }, [builtNodes, builtEdges])

  // Apply / clear the connect-source highlight without rebuilding the graph.
  useEffect(() => {
    setNodes((prev) => markConnectSource(prev, connectFrom))
  }, [connectFrom])

  /* ------------------------------ phases -------------------------------- */

  const phases = useMemo<PhaseInfo[]>(() => {
    const groups: GroupLayout[] = Array.isArray(snapshot.layout?.groups) ? [...snapshot.layout.groups] : []
    groups.sort((a, b) => (a.x ?? 0) - (b.x ?? 0) || String(a.id).localeCompare(String(b.id)))
    const summary = new Map((snapshot.nodes ?? []).map((n) => [n.id, n]))
    const graphIds = (snapshot.graph?.nodes ?? (snapshot.nodes ?? []).map((n) => ({ id: n.id }))).map((n) => n.id)
    return groups.map((group, index) => {
      const members = graphIds.filter(
        (id) => (snapshot.layout?.nodes?.[id]?.group_id ?? summary.get(id)?.group_id ?? null) === group.id,
      )
      const done = members.filter((id) => summary.get(id)?.status === 'done').length
      return {
        id: group.id,
        label: group.label || group.id,
        x: group.x ?? 0,
        y: group.y ?? 0,
        width: group.width || 330,
        height: group.height || 320,
        done,
        count: members.length,
        lane: ((index % 10) + 10) % 10,
      }
    })
  }, [snapshot])

  useEffect(() => {
    setActivePhaseId((prev) => (prev && phases.some((p) => p.id === prev) ? prev : (phases[0]?.id ?? null)))
  }, [phases])

  /* --------------------------- initial framing --------------------------- */

  const initialViewport = useMemo<Viewport | undefined>(() => {
    const vp = snapshot.layout?.viewport
    if (vp && Number.isFinite(vp.x) && Number.isFinite(vp.y) && Number.isFinite(vp.zoom) && vp.zoom > 0.05 && vp.zoom < 4) {
      return { x: vp.x, y: vp.y, zoom: vp.zoom }
    }
    return undefined
  }, [])

  const focusedOnceRef = useRef(false)
  useEffect(() => {
    if (focusedOnceRef.current) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    let attempts = 0

    const fitLater = () => {
      timer = setTimeout(() => {
        if (cancelled) return
        try {
          const current = contentBoxOf(built.nodes)
          const currentWrap = wrapRef.current
          if (current && currentWrap) {
            const r = currentWrap.getBoundingClientRect()
            if (r.width >= 60 && r.height >= 60) {
              void rf.setViewport(
                fitViewportFor(current, { width: r.width, height: r.height }, { padding: 0.16, topReserved: CANVAS_TOP_RESERVED, maxZoom: 1 }),
                { duration: 0 },
              )
              return
            }
          }
          void rf.fitView(FIT_VIEW_OPTIONS)
        } catch {
          /* best effort */
        }
      }, 80)
    }

    const frame = () => {
      if (cancelled || focusedOnceRef.current) return
      const wrap = wrapRef.current
      const rect = wrap?.getBoundingClientRect()
      // The right-sidebar tab mounts before its pane reaches its final width and
      // before React Flow has measured nodes, so keep retrying briefly instead
      // of giving up on the first (zero-size) layout pass.
      if (!wrap || !rect || rect.width < 60 || rect.height < 60 || built.nodes.length === 0) {
        if (attempts++ < 100) timer = setTimeout(frame, 50)
        return
      }
      focusedOnceRef.current = true
      const container = { width: rect.width, height: rect.height }
      const box = contentBoxOf(built.nodes)
      const zoomFit = box ? fitZoomFor(box, container) : 1

      try {
        if (initialViewport) {
          // A saved viewport is honoured when it still frames every node.
          if (!box || viewportFramesBox(initialViewport, box, container)) return
          if (zoomFit < MIN_READABLE_FIT) {
            void rf.setViewport(
              {
                x: Math.round(16 - box.x * READABLE_FOCUS_ZOOM),
                y: Math.round(CANVAS_TOP_RESERVED - box.y * READABLE_FOCUS_ZOOM),
                zoom: READABLE_FOCUS_ZOOM,
              },
              { duration: 0 },
            )
            return
          }
          fitLater()
          return
        }
        // No saved viewport: small boards fit as before; large boards open at a
        // readable zoom anchored to the top-left of the board (below the HUD and
        // phase navigator), with the minimap providing the overview.
        if (zoomFit >= MIN_READABLE_FIT) {
          fitLater()
          return
        }
        if (box) {
          void rf.setViewport(
            {
              x: Math.round(16 - box.x * READABLE_FOCUS_ZOOM),
              y: Math.round(CANVAS_TOP_RESERVED - box.y * READABLE_FOCUS_ZOOM),
              zoom: READABLE_FOCUS_ZOOM,
            },
            { duration: 0 },
          )
          return
        }
        fitLater()
      } catch {
        fitLater()
      }
    }
    timer = setTimeout(frame, 0)
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
    }
  }, [built.nodes.length]) // eslint-disable-line react-hooks/exhaustive-deps

  const focusPhase = useCallback(
    (groupId: string) => {
      setActivePhaseId(groupId)
      const group = snapRef.current.layout.groups.find((g) => g.id === groupId)
      const rect = wrapRef.current?.getBoundingClientRect()
      if (!group || !rect) return
      const vp = focusViewportFor(
        { x: group.x ?? 0, y: group.y ?? 0, width: group.width || 330, height: group.height || 320 },
        { width: rect.width, height: rect.height },
        { zoom: READABLE_FOCUS_ZOOM },
      )
      void rf.setViewport(vp, { duration: 480 })
    },
    [rf],
  )

  const fitAll = useCallback(() => {
    const rect = wrapRef.current?.getBoundingClientRect()
    const box = contentBoxOf(built.nodes)
    if (rect && box && rect.width >= 60 && rect.height >= 60) {
      const vp = fitViewportFor(box, { width: rect.width, height: rect.height }, { padding: 0.16, topReserved: CANVAS_TOP_RESERVED, maxZoom: 1 })
      void rf.setViewport(vp, { duration: 180 })
      return
    }
    try {
      void rf.fitView(FIT_VIEW_OPTIONS)
    } catch {
      /* best effort */
    }
  }, [rf, built.nodes])
  const fitAllRef = useRef<() => void>(() => {})
  fitAllRef.current = fitAll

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

  const tryConnect = useCallback(
    (from: string, to: string): boolean => {
      if (from === to) {
        panel.toast('不能把节点连到自己', 'warning')
        return false
      }
      const snapNow = snapRef.current
      if ((snapNow.edges ?? []).some((e) => e.from === from && e.to === to)) {
        panel.toast('这条连线已经存在', 'info')
        return false
      }
      void store.patch([{ op: 'add_edge', edge: { from, to, edge_type: 'normal' } }], {
        successToast: '已添加连线',
      })
      return true
    },
    [store, panel],
  )

  const handleConnect = useCallback(
    (connection: Connection) => {
      const source = connection.source ? unwrapId(connection.source) : null
      const target = connection.target ? unwrapId(connection.target) : null
      if (!source || !target || source.type !== 'node' || target.type !== 'node') return
      tryConnect(source.id, target.id)
    },
    [tryConnect],
  )

  const startConnect = useCallback(
    (nodeId: string) => {
      setMenu(null)
      panel.closeDrawer()
      setConnectFrom(nodeId)
    },
    [panel],
  )

  const handleNodeClick = useCallback(
    (_event: React.MouseEvent, node: Node) => {
      const from = connectRef.current
      if (!from) return // plain click: React Flow handles selection only
      if (node.type !== 'card') return
      const targetId = unwrapId(node.id)?.id
      if (!targetId) return
      if (targetId === from) {
        panel.toast('不能把节点连到自己', 'warning')
        return
      }
      setConnectFrom(null)
      tryConnect(from, targetId)
    },
    [panel, tryConnect],
  )

  const handleNodeDoubleClick = useCallback(
    (event: React.MouseEvent, node: Node) => {
      if (connectRef.current) return
      if (node.type !== 'card') return
      const target = event.target as Element | null
      if (target && typeof target.closest === 'function' && target.closest('button, input, textarea, select, a, .nodrag')) return
      const nodeId = unwrapId(node.id)?.id
      if (!nodeId) return
      event.stopPropagation()
      panel.openDrawer(nodeId)
    },
    [panel],
  )

  const handlePaneClick = useCallback(() => {
    setMenu(null)
    if (connectRef.current) {
      setConnectFrom(null)
      return
    }
    panel.closeDrawer()
  }, [panel])

  const handleDragStart = useCallback(() => {
    interactingRef.current = true
    setGuides(EMPTY_GUIDES)
    if (connectRef.current) setConnectFrom(null)
  }, [])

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
        const h = Number(n.height ?? (typeof n.style?.height === 'number' ? n.style.height : 150))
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
            h: Number(n.height ?? (typeof n.style?.height === 'number' ? n.style.height : 150)),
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
            const size = finalSize.get(dn.id) ?? { w: CARD_DEFAULT_WIDTH, h: 150 }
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

  /* --------------------------- context menus ---------------------------- */

  const menuPos = useCallback((clientX: number, clientY: number, height: number): { x: number; y: number } => {
    const rect = wrapRef.current?.getBoundingClientRect()
    if (!rect) return { x: 12, y: 12 }
    return {
      x: Math.max(8, Math.min(clientX - rect.left, Math.max(8, rect.width - 232))),
      y: Math.max(8, Math.min(clientY - rect.top, Math.max(8, rect.height - height))),
    }
  }, [])

  const viewportCenterFlow = useCallback((): { x: number; y: number } => {
    const rect = wrapRef.current?.getBoundingClientRect()
    if (!rect) return { x: 160, y: 160 }
    const point = rf.screenToFlowPosition({
      x: rect.left + rect.width / 2 - 145,
      y: rect.top + Math.max(rect.height, 320) / 2 - 75,
    })
    return { x: Math.round(point.x), y: Math.round(point.y) }
  }, [rf])

  const handleDoubleClick = useCallback(
    (event: React.MouseEvent) => {
      const target = event.target as Element | null
      if (target && typeof target.closest === 'function' && target.closest(GHOST_SELECTOR)) return
      const rect = wrapRef.current?.getBoundingClientRect()
      if (!rect) return
      event.preventDefault()
      const flow = rf.screenToFlowPosition({ x: event.clientX, y: event.clientY })
      setMenu({
        kind: 'create',
        ...menuPos(event.clientX, event.clientY, 196),
        flow: { x: Math.round(flow.x), y: Math.round(flow.y) },
      })
    },
    [rf, menuPos],
  )

  const handlePaneContextMenu = useCallback(
    (event: React.MouseEvent | MouseEvent) => {
      event.preventDefault()
      setConnectFrom(null)
      const flow = rf.screenToFlowPosition({ x: event.clientX, y: event.clientY })
      setMenu({
        kind: 'create',
        ...menuPos(event.clientX, event.clientY, 196),
        flow: { x: Math.round(flow.x), y: Math.round(flow.y) },
      })
    },
    [rf, menuPos],
  )

  const handleNodeContextMenu = useCallback(
    (event: React.MouseEvent, node: Node) => {
      event.preventDefault()
      if (connectRef.current) return
      const unwrapped = unwrapId(node.id)
      if (!unwrapped || unwrapped.type === 'ghost') return
      if (unwrapped.type === 'node') {
        setMenu({ kind: 'node', nodeId: unwrapped.id, ...menuPos(event.clientX, event.clientY, 300) })
      } else if (unwrapped.type === 'group') {
        setMenu({ kind: 'group', groupId: unwrapped.id, ...menuPos(event.clientX, event.clientY, 250) })
      } else if (unwrapped.type === 'sticky') {
        setMenu({ kind: 'sticky', noteId: unwrapped.id, ...menuPos(event.clientX, event.clientY, 128) })
      }
    },
    [menuPos],
  )

  const handleEdgeContextMenu = useCallback(
    (event: React.MouseEvent, edge: Edge) => {
      event.preventDefault()
      if (connectRef.current) return
      const unwrapped = unwrapId(edge.id)
      if (!unwrapped || unwrapped.type !== 'edge') return
      setMenu({ kind: 'edge', edgeId: unwrapped.id, ...menuPos(event.clientX, event.clientY, 218) })
    },
    [menuPos],
  )

  const triggerInlineEdit = useCallback((rfId: string, selector: string) => {
    const root = wrapRef.current
    if (!root) return
    const escaped = rfId.replace(/"/g, '\\"')
    const el = root.querySelector(`.react-flow__node[data-id="${escaped}"] ${selector}`) as HTMLElement | null
    if (el) el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, view: window }))
  }, [])

  const openCreateMenuFromButton = useCallback(
    (event: React.MouseEvent<HTMLButtonElement>) => {
      event.stopPropagation()
      if (menu?.kind === 'create') {
        setMenu(null)
        return
      }
      const wrapRect = wrapRef.current?.getBoundingClientRect()
      const btnRect = event.currentTarget.getBoundingClientRect()
      setMenu({
        kind: 'create',
        ...(wrapRect
          ? {
              x: Math.max(8, Math.min(btnRect.left - wrapRect.left, wrapRect.width - 232)),
              y: Math.max(8, Math.min(btnRect.bottom - wrapRect.top + 8, wrapRect.height - 196)),
            }
          : { x: 12, y: 48 }),
        flow: viewportCenterFlow(),
      })
    },
    [menu, viewportCenterFlow],
  )

  useEffect(() => {
    if (!menu) return
    const onDown = (event: MouseEvent) => {
      const target = event.target as Element | null
      if (target && typeof target.closest === 'function' && target.closest('.cc-context-menu')) return
      setMenu(null)
    }
    document.addEventListener('mousedown', onDown, true)
    return () => document.removeEventListener('mousedown', onDown, true)
  }, [menu])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (menu) {
          event.stopPropagation()
          setMenu(null)
          return
        }
        if (connectRef.current) {
          event.stopPropagation()
          setConnectFrom(null)
          return
        }
      }
      if (isEditableTarget(event.target)) return
      if (event.metaKey || event.ctrlKey || event.altKey) return
      if (event.key === 'f' || event.key === 'F') {
        if (hasOpenModal()) return
        event.preventDefault()
        fitAll()
      } else if (event.key === '?') {
        setHelpOpen(true)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [menu, rf, fitAll])

  const dismissHints = useCallback(() => {
    setHelpOpen(false)
    setHintBar(false)
    try {
      localStorage.setItem(HINT_STORAGE_KEY, '1')
    } catch {
      /* ignore */
    }
  }, [])

  /* ----------------------------- canvas tools --------------------------- */

  const fitLaterAfterFrame = useCallback(() => {
    setTimeout(() => {
      try {
        fitAllRef.current()
      } catch {
        /* best effort */
      }
    }, 200)
  }, [])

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
      fitLaterAfterFrame()
    } finally {
      setArranging(false)
    }
  }, [store, panel, state.showThumbs, fitLaterAfterFrame])

  /* --------------------------- selection actions ------------------------ */

  const snap = snapshot
  const cardIds = selection.nodes.filter((id) => id.startsWith('n:')).map((id) => id.slice(2))
  const groupIds = selection.nodes.filter((id) => id.startsWith('g:')).map((id) => id.slice(2))
  const stickyIds = selection.nodes.filter((id) => id.startsWith('s:')).map((id) => id.slice(2))
  const edgeIds = selection.edges.filter((id) => id.startsWith('e:')).map((id) => id.slice(2))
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
      if (node.type === 'group') return theme === 'dark' ? 'rgba(126, 142, 176, 0.22)' : 'rgba(120, 134, 160, 0.22)'
      if (node.type === 'sticky') return theme === 'dark' ? '#9c7c45' : '#d8b25e'
      if (node.type === 'ghost') return '#9b83ff'
      const data = node.data as unknown as CardNodeData
      if (data.node?.degraded || !data.node?.source_exists) return '#e2a63f'
      return STATUS_COLORS[data.node?.status] ?? '#7f8a9f'
    },
    [theme],
  )

  const guideOffset = 10000
  const menuCard = menu?.kind === 'node' ? snap.nodes.find((n) => n.id === menu.nodeId) : undefined
  const menuEdge = menu?.kind === 'edge' ? (snap.edges ?? []).find((e) => e.id === menu.edgeId) : undefined
  const menuGroup = menu?.kind === 'group' ? snap.layout.groups.find((g) => g.id === menu.groupId) : undefined
  const menuSticky = menu?.kind === 'sticky' ? snap.layout.notes.find((n) => n.id === menu.noteId) : undefined
  const connectSource = connectFrom ? snap.nodes.find((n) => n.id === connectFrom) : undefined

  return (
    <div
      ref={wrapRef}
      className={cn(
        'cc-flow-wrap',
        ghostPreview && 'cc-flow-ghost-wrap',
        lodFar && 'cc-flow-lod-far',
        connectFrom && 'cc-connect-mode',
        selectionBar && 'cc-has-selection',
      )}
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
        onNodeDoubleClick={handleNodeDoubleClick}
        onNodeContextMenu={handleNodeContextMenu}
        onEdgeContextMenu={handleEdgeContextMenu}
        onPaneContextMenu={handlePaneContextMenu}
        onNodeDragStart={handleDragStart}
        onNodeDrag={handleDrag}
        onNodeDragStop={handleDragStop}
        onSelectionChange={handleSelectionChange}
        onPaneClick={handlePaneClick}
        defaultViewport={initialViewport}
        fitView={false}
        fitViewOptions={FIT_VIEW_OPTIONS}
        minZoom={0.2}
        maxZoom={2.5}
        panOnDrag
        panOnScroll={false}
        panActivationKeyCode="Space"
        selectionOnDrag={false}
        selectionKeyCode="Shift"
        selectionMode={SelectionMode.Partial}
        multiSelectionKeyCode="Shift"
        deleteKeyCode={null}
        zoomOnDoubleClick={false}
        nodesDraggable
        nodesConnectable
        elementsSelectable
        onlyRenderVisibleElements={false}
        proOptions={{ hideAttribution: true }}
        connectionRadius={36}
        className="cc-flow"
      >
        <Background variant={BackgroundVariant.Dots} gap={24} size={1.3} color={palette.dots} />
        {showMinimap ? (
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
        ) : null}
        <LodWatcher onChange={setLodFar} />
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
          <marker id="cc-arrow-normal" viewBox="0 0 10 10" refX="8.6" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0 0L10 5L0 10z" fill={EDGE_COLORS.normal} />
          </marker>
          <marker id="cc-arrow-conditional" viewBox="0 0 10 10" refX="8.6" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0 0L10 5L0 10z" fill={EDGE_COLORS.conditional} />
          </marker>
          <marker id="cc-arrow-loop_back" viewBox="0 0 10 10" refX="8.6" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0 0L10 5L0 10z" fill={EDGE_COLORS.loop_back} />
          </marker>
          <marker id="cc-arrow-broken" viewBox="0 0 10 10" refX="8.6" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0 0L10 5L0 10z" fill={EDGE_COLORS.broken} />
          </marker>
          <marker id="cc-arrow-ghost" viewBox="0 0 10 10" refX="8.6" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0 0L10 5L0 10z" fill={EDGE_COLORS.ghost} />
          </marker>
        </defs>
      </svg>

      {/* ------------------------------ HUD ------------------------------ */}
      <div className="cc-canvas-hud cc-canvas-hud-left" role="toolbar" aria-label="画布新建">
        <button
          type="button"
          className="cc-hud-btn cc-hud-primary cc-create-btn"
          title="新建节点 / 审批门 / 便签 / 链接 .md（在视图中心创建）"
          aria-haspopup="menu"
          aria-expanded={menu?.kind === 'create'}
          onClick={openCreateMenuFromButton}
        >
          <IconPlus size={15} />
          <span>新建</span>
          <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true" className="cc-hud-caret">
            <path d="M2 3.6L5 6.6L8 3.6" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
        <button
          type="button"
          className={cn('cc-hud-btn cc-hud-icon cc-hud-help', helpOpen && 'cc-hud-on')}
          title="画布操作帮助（?）"
          aria-label="画布操作帮助"
          aria-expanded={helpOpen}
          onClick={() => setHelpOpen((v) => !v)}
        >
          ?
        </button>
      </div>

      <ZoomHud
        arranging={arranging}
        onArrange={() => {
          void arrangeAll()
        }}
        onFit={fitAll}
        showMinimap={showMinimap}
        onToggleMinimap={() => setShowMinimap((v) => !v)}
      />

      {phases.length > 0 && !connectFrom ? <PhaseNav phases={phases} activeId={activePhaseId ?? phases[0]?.id ?? null} onFocus={focusPhase} /> : null}

      {connectFrom ? (
        <div className="cc-connect-hint" role="status">
          <span className="cc-connect-dot" aria-hidden="true" />
          <span className="cc-connect-hint-text">
            点击目标节点，为「{connectSource?.title || connectFrom}」完成连线
          </span>
          <kbd>Esc</kbd>
          <button type="button" className="cc-connect-cancel" onClick={() => setConnectFrom(null)}>
            取消
          </button>
        </div>
      ) : null}

      {built.nodes.length === 0 && built.edges.length === 0 && !ghostPreview ? (
        <div className="cc-canvas-empty">
          <div className="cc-canvas-empty-card">
            <div className="cc-canvas-empty-icon">
              <CanvasIcon size={28} />
            </div>
            <div className="cc-canvas-empty-title">这张画板还是空的</div>
            <div className="cc-canvas-empty-desc">双击画布空白处、右键单击，或点击左上角「+ 新建」开始：</div>
            <div className="cc-canvas-empty-actions">
              <button type="button" className="cc-btn cc-btn-primary cc-btn-sm" onClick={() => panel.createStepAt(viewportCenterFlow(), 'step')}>
                <IconPlus size={13} />
                新建步骤
              </button>
              <button type="button" className="cc-btn cc-btn-sm" onClick={() => panel.createStepAt(viewportCenterFlow(), 'gate')}>
                <IconGate size={13} />
                新建审批门
              </button>
              <button type="button" className="cc-btn cc-btn-sm" onClick={() => panel.createStickyAt(viewportCenterFlow())}>
                <IconSticky size={13} />
                新建便签
              </button>
              <button type="button" className="cc-btn cc-btn-sm" onClick={() => panel.linkFileAt(viewportCenterFlow())}>
                <IconFile size={13} />
                链接已有 .md
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {!helpOpen && hintBar && !connectFrom && !selectionBar && (built.nodes.length > 0 || built.edges.length > 0) ? (
        <div className="cc-canvas-hintbar" role="note" aria-label="画布操作提示">
          <span className="cc-hintbar-items">
            <span>
              <kbd>左键拖动</kbd> 平移
            </span>
            <span>
              <kbd>滚轮</kbd> 缩放
            </span>
            <span>
              <kbd>Shift</kbd> 框选
            </span>
            <span>
              <kbd>双击 / 右键</kbd> 新建
            </span>
            <span>
              <kbd>双击卡片</kbd> 详情
            </span>
          </span>
          <button type="button" className="cc-hintbar-more" onClick={() => setHelpOpen(true)}>
            更多快捷键
          </button>
          <button type="button" className="cc-hintbar-close" aria-label="关闭操作提示" title="关闭操作提示" onClick={dismissHints}>
            ×
          </button>
        </div>
      ) : null}

      {helpOpen ? (
        <div className="cc-canvas-hints" role="note" aria-label="画布操作提示">
          <div className="cc-hints-head">
            <span>画布操作</span>
            <button type="button" className="cc-hints-close" onClick={dismissHints} title="关闭提示；之后可点击「?」重新打开">
              知道了
            </button>
          </div>
          <ul className="cc-hints-list">
            <li>
              <kbd>左键拖动空白</kbd>
              <span>平移画布（<kbd>Space</kbd> + 拖动亦可）</span>
            </li>
            <li>
              <kbd>滚轮</kbd>
              <span>缩放画布</span>
            </li>
            <li>
              <kbd>Shift</kbd>
              <span>+ 拖动框选多个节点，+ 单击加选</span>
            </li>
            <li>
              <kbd>双击 / 右键空白</kbd>
              <span>新建步骤、审批门、便签</span>
            </li>
            <li>
              <kbd>拖动节点边缘圆点</kbd>
              <span>或选中后点「连线」再点目标</span>
            </li>
            <li>
              <kbd>单击节点</kbd>
              <span>选中 ·</span>
              <kbd>双击节点</kbd>
              <span>查看详情 · 双击标题改名</span>
            </li>
            <li>
              <kbd>Ctrl/⌘+Z</kbd>
              <span>撤销 ·</span>
              <kbd>Ctrl/⌘+Shift+Z</kbd>
              <span>重做 ·</span>
              <kbd>F</kbd>
              <span>适应画布</span>
            </li>
          </ul>
        </div>
      ) : null}

      {/* --------------------------- selection dock --------------------------- */}
      {selectionBar ? (
        <div
          className="cc-selection-bar"
          role="toolbar"
          aria-label="选区操作"
          onMouseDown={(event) => event.stopPropagation()}
          onDoubleClick={(event) => event.stopPropagation()}
        >
          <span className="cc-selection-label">{selectionTitle}</span>
          <div className="cc-selection-actions">
            {singleCard ? (
              <>
                <button type="button" className="cc-btn cc-btn-primary cc-btn-sm" onClick={openAssignForSelection} title="引用该节点并指派给 AI 会话修改">
                  <IconAt size={13} />
                  让 AI 改
                </button>
                <button type="button" className="cc-btn cc-btn-sm" onClick={() => startConnect(singleCard.id)} title="进入连线模式：点击目标节点完成连线">
                  <IconLink size={13} />
                  连线
                </button>
                <button type="button" className="cc-btn cc-btn-sm" onClick={() => panel.openDrawer(singleCard.id)} title="打开节点详情（也可双击节点）">
                  <IconEye size={13} />
                  详情
                </button>
                <button type="button" className="cc-btn cc-btn-sm" onClick={insertSelectionReference} title="把引用令牌插入当前对话输入框">
                  <IconQuote size={13} />
                  插入对话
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

            {singleGroup && cardIds.length === 0 ? (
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
                  onClick={() => setTimeout(() => triggerInlineEdit(groupRfId(singleGroup.id), '.cc-group-label'), 30)}
                  title="重命名分组（也可双击分组标题）"
                >
                  <IconPencil size={13} />
                  重命名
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

            {!singleGroup && groupIds.length > 0 && cardIds.length === 0 && stickyIds.length === 0 && edgeIds.length === 0 ? (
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
                <button
                  type="button"
                  className="cc-btn cc-btn-sm"
                  onClick={() => setTimeout(() => requestEdgeEdit(singleEdge.id), 30)}
                  title="编辑连线标签（也可双击标签）"
                >
                  <IconPencil size={13} />
                  编辑标签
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

            {!singleEdge && edgeIds.length > 0 && cardIds.length === 0 && groupIds.length === 0 && stickyIds.length === 0 ? (
              <button type="button" className="cc-btn cc-btn-sm cc-btn-danger-ghost" onClick={() => deleteEdgeIds(edgeIds)}>
                <IconTrash size={13} />
                删除连线
              </button>
            ) : null}

            {singleSticky ? (
              <>
                <button
                  type="button"
                  className="cc-btn cc-btn-sm"
                  onClick={() => setTimeout(() => triggerInlineEdit(stickyRfId(singleSticky.id), '.cc-sticky-text'), 30)}
                  title="编辑便签（也可双击便签）"
                >
                  <IconPencil size={13} />
                  编辑便签
                </button>
                <button type="button" className="cc-btn cc-btn-sm cc-btn-danger-ghost" onClick={() => deleteStickies([singleSticky.id])}>
                  <IconTrash size={13} />
                  删除便签
                </button>
              </>
            ) : null}
            {!singleSticky && stickyIds.length > 0 && cardIds.length === 0 && groupIds.length === 0 && edgeIds.length === 0 ? (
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
        </div>
      ) : null}

      {/* ---------------------------- context menu ---------------------------- */}
      {menu ? (
        <div
          className={cn('cc-context-menu', `cc-context-menu-${menu.kind}`)}
          style={{ left: menu.x, top: menu.y }}
          role="menu"
          onMouseDown={(event) => event.stopPropagation()}
          onContextMenu={(event) => event.preventDefault()}
        >
          {menu.kind === 'create' ? (
            <>
              <div className="cc-context-title">在画布此处新建</div>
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
            </>
          ) : null}

          {menu.kind === 'node' && menuCard ? (
            <>
              <div className="cc-context-title cc-context-title-ellipsis" title={menuCard.title}>
                {menuCard.title || menuCard.id}
              </div>
              <button
                type="button"
                className="cc-context-item"
                role="menuitem"
                onClick={() => {
                  setMenu(null)
                  panel.openDrawer(menuCard.id)
                }}
              >
                <IconEye size={15} />
                查看详情
              </button>
              <button
                type="button"
                className="cc-context-item"
                role="menuitem"
                onClick={() => {
                  setMenu(null)
                  panel.openAssign([{ kind: 'node', node_id: menuCard.id }], { title: menuCard.title, targetNodeId: menuCard.id })
                }}
              >
                <IconAt size={15} />
                让 AI 改
              </button>
              <button
                type="button"
                className="cc-context-item"
                role="menuitem"
                onClick={() => startConnect(menuCard.id)}
              >
                <IconLink size={15} />
                连线到其他节点
              </button>
              <button
                type="button"
                className="cc-context-item"
                role="menuitem"
                onClick={() => {
                  setMenu(null)
                  setFrozenNodes([menuCard.id], !menuCard.frozen)
                }}
              >
                {menuCard.frozen ? <IconUnlock size={15} /> : <IconLock size={15} />}
                {menuCard.frozen ? '解锁节点' : '冻结节点'}
              </button>
              {menuCard.group_id ? (
                <button
                  type="button"
                  className="cc-context-item"
                  role="menuitem"
                  onClick={() => {
                    setMenu(null)
                    void store.patch([{ op: 'set_node_layout', node_id: menuCard.id, patch: { group_id: null } }], {
                      successToast: '已移出分组',
                    })
                  }}
                >
                  <IconX size={15} />
                  移出分组
                </button>
              ) : null}
              <div className="cc-context-sep" />
              <button
                type="button"
                className="cc-context-item cc-context-danger"
                role="menuitem"
                onClick={() => {
                  setMenu(null)
                  deleteNodes([menuCard.id])
                }}
              >
                <IconTrash size={15} />
                删除节点
              </button>
            </>
          ) : null}

          {menu.kind === 'edge' && menuEdge ? (
            <>
              <div className="cc-context-title">连线{menuEdge.label ? ` · ${menuEdge.label}` : ''}</div>
              <button
                type="button"
                className="cc-context-item"
                role="menuitem"
                onClick={() => {
                  setMenu(null)
                  setTimeout(() => requestEdgeEdit(menuEdge.id), 20)
                }}
              >
                <IconPencil size={15} />
                编辑标签
              </button>
              <button
                type="button"
                className="cc-context-item"
                role="menuitem"
                onClick={() => {
                  setMenu(null)
                  actions.setEdgeType(menuEdge.id, nextEdgeType((menuEdge.edge_type ?? 'normal') as 'normal' | 'conditional' | 'loop_back'))
                }}
              >
                <IconRefresh size={15} />
                切换为{edgeTypeLabel(nextEdgeType((menuEdge.edge_type ?? 'normal') as 'normal' | 'conditional' | 'loop_back'))}
                <span className="cc-context-hint">当前{edgeTypeLabel(menuEdge.edge_type)}</span>
              </button>
              <button
                type="button"
                className="cc-context-item"
                role="menuitem"
                onClick={() => {
                  setMenu(null)
                  panel.openAssign([{ kind: 'edge', edge_id: menuEdge.id }], { title: menuEdge.label || '连线' })
                }}
              >
                <IconAt size={15} />
                让 AI 改
              </button>
              <div className="cc-context-sep" />
              <button
                type="button"
                className="cc-context-item cc-context-danger"
                role="menuitem"
                onClick={() => {
                  setMenu(null)
                  deleteEdgeIds([menuEdge.id])
                }}
              >
                <IconTrash size={15} />
                删除连线
              </button>
            </>
          ) : null}

          {menu.kind === 'group' && menuGroup ? (
            <>
              <div className="cc-context-title cc-context-title-ellipsis" title={menuGroup.label}>
                {menuGroup.label || menuGroup.id}
              </div>
              <button
                type="button"
                className="cc-context-item"
                role="menuitem"
                onClick={() => {
                  setMenu(null)
                  setTimeout(() => triggerInlineEdit(groupRfId(menuGroup.id), '.cc-group-label'), 20)
                }}
              >
                <IconPencil size={15} />
                重命名分组
              </button>
              <button
                type="button"
                className="cc-context-item"
                role="menuitem"
                onClick={() => {
                  setMenu(null)
                  actions.toggleGroup(menuGroup.id)
                }}
              >
                <IconArrange size={15} />
                {menuGroup.collapsed ? '展开分组' : '折叠分组'}
              </button>
              <button
                type="button"
                className="cc-context-item"
                role="menuitem"
                onClick={() => {
                  setMenu(null)
                  panel.openAssign([{ kind: 'group', group_id: menuGroup.id }], { title: menuGroup.label || menuGroup.id })
                }}
              >
                <IconAt size={15} />
                分组让 AI 改
              </button>
              <button
                type="button"
                className="cc-context-item"
                role="menuitem"
                onClick={() => {
                  setMenu(null)
                  void store.patch(
                    [{ op: 'set_frozen', target_kind: 'group', target_id: menuGroup.id, frozen: !menuGroup.frozen, by: 'human' }],
                    { successToast: menuGroup.frozen ? '分组已解锁' : '分组已冻结，组内节点均受保护' },
                  )
                }}
              >
                {menuGroup.frozen ? <IconUnlock size={15} /> : <IconLock size={15} />}
                {menuGroup.frozen ? '解锁分组' : '冻结分组'}
              </button>
              <div className="cc-context-sep" />
              <button
                type="button"
                className="cc-context-item cc-context-danger"
                role="menuitem"
                onClick={() => {
                  setMenu(null)
                  deleteGroup(menuGroup.id)
                }}
              >
                <IconTrash size={15} />
                删除分组
              </button>
            </>
          ) : null}

          {menu.kind === 'sticky' && menuSticky ? (
            <>
              <div className="cc-context-title">便签</div>
              <button
                type="button"
                className="cc-context-item"
                role="menuitem"
                onClick={() => {
                  setMenu(null)
                  setTimeout(() => triggerInlineEdit(stickyRfId(menuSticky.id), '.cc-sticky-text'), 20)
                }}
              >
                <IconPencil size={15} />
                编辑便签
              </button>
              <button
                type="button"
                className="cc-context-item cc-context-danger"
                role="menuitem"
                onClick={() => {
                  setMenu(null)
                  deleteStickies([menuSticky.id])
                }}
              >
                <IconTrash size={15} />
                删除便签
              </button>
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
