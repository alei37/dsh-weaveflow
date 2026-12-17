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
  ConnectionMode,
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
  type OnConnectEnd,
  type OnConnectStart,
  type OnEdgesChange,
  type OnNodesChange,
  type OnSelectionChangeParams,
  type Viewport,
} from '@xyflow/react'
import {
  type BoardSnapshot,
  type CanvasOp,
  type GroupLayout,
  type NodeStatus,
  type NodeSummary,
  type Preview,
  type ReferenceSpec,
} from '@dsh-weaveflow/core/protocol'
import {
  buildFlowElements,
  buildGhostElements,
  CARD_DEFAULT_HEIGHT,
  CARD_DEFAULT_WIDTH,
  cardRfId,
  defaultCardHeight,
  EDGE_PREFIX,
  edgeRfId,
  FlowActions,
  groupRfId,
  GROUP_DEFAULT_HEIGHT,
  GROUP_DEFAULT_WIDTH,
  GROUP_PREFIX,
  STICKY_DEFAULT_HEIGHT,
  STICKY_DEFAULT_WIDTH,
  STICKY_PREFIX,
  stickyRfId,
  unwrapId,
  type CardNodeData,
} from './flow'
import { EDGE_TYPES_MAP, requestEdgeEdit } from './edges'
import { NODE_TYPES } from './nodes'
import { dependencyChain } from './collab'
import { DependencyFocusHint } from './DependencyFocusHint'
import {
  arrangeBoardWithGroups,
  arrangeNodesWithElk,
  boundingBox,
  computeSnap,
  fitViewportFor,
  focusViewportFor,
  padRect,
  pointInRect,
  viewportFramesBox,
  type AlignmentGuides,
  type Rect,
} from './layout'
import { findGroupAtPoint, fitGroupRect, resolveCardGroupDrop } from './grouping'
import { CANVAS_THEME, EDGE_COLORS, STATUS_COLORS, useThemeMode } from './theme'
import {
  CanvasIcon,
  IconArrange,
  IconAt,
  IconCheck,
  IconCursor,
  IconEye,
  IconFile,
  IconFit,
  IconGate,
  IconGroup,
  IconHand,
  IconHelp,
  IconJump,
  IconLink,
  IconLock,
  IconMap,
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
import type { FilterMatch } from './collab'
import type { CanvasPanelApi } from './types'
import type { CanvasStore, CanvasStoreState } from './store'
import { decorateProposalElements, proposalPreviewHasGhosts, type ProposalPreview } from './proposal-preview'
import { canQuickSetStatus, quickStatusPatch, quickStatusToast } from './status-actions'

export interface CanvasBoardProps {
  store: CanvasStore
  state: CanvasStoreState
  sessionId: string
  panel: CanvasPanelApi
  ghostPreview: Preview | null
  /** Synthetic preview of a pending proposal's ops (adds ghosts + highlights). */
  proposalPreview?: ProposalPreview | null
  /** True while a drawer/sheet overlays the canvas (hides the floating selection dock). */
  overlayOpen?: boolean
  /** Lets the topbar phase chips drive the canvas viewport. */
  phaseFocusRef?: React.MutableRefObject<((groupId: string) => void) | null>
  /** Lets search / activity locate a node or sticky note (smooth center + flash). */
  focusNodeRef?: React.MutableRefObject<CanvasFocusHandler | null>
  /** Active status/alert filter (dim non-matching cards and edges). */
  filterMatch?: FilterMatch | null
}

export interface CanvasFocusTarget {
  kind: 'node' | 'sticky'
  id: string
}

export type CanvasFocusHandler = (target: CanvasFocusTarget) => void

type ToolMode = 'select' | 'pan'


const EMPTY_GUIDES: AlignmentGuides = { vertical: [], horizontal: [] }
const FIT_VIEW_OPTIONS = { padding: 0.16, maxZoom: 1.0, minZoom: 0.26 }
/** Below this fit-all zoom a board opens focused on its first phase at a readable zoom. */
const MIN_READABLE_FIT = 0.68
const READABLE_FOCUS_ZOOM = 0.86
const BOARD_TOP_PADDING = 20
const HELP_CLOSE_SELECTOR = '.cc-help-pop, .cc-dock'

const GHOST_SELECTOR = [
  '.react-flow__node',
  '.react-flow__edge',
  '.react-flow__controls',
  '.react-flow__minimap',
  '.react-flow__panel',
  '.cc-selection-bar',
  '.cc-context-menu',
  '.cc-help-pop',
  '.cc-dock',
  '.cc-connect-hint',
  '.cc-canvas-empty',
  '.cc-edge-defs',
].join(', ')

function eventPoint(event: MouseEvent | TouchEvent): { x: number; y: number } {
  if ('changedTouches' in event) {
    const touch = event.changedTouches[0] ?? event.touches[0]
    if (touch) return { x: touch.clientX, y: touch.clientY }
  }
  const mouse = event as MouseEvent
  return { x: mouse.clientX, y: mouse.clientY }
}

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

/* --------------------------- far-zoom LOD watcher ------------------------ */

function LodWatcher({ onChange }: { onChange: (far: boolean) => void }) {
  const { zoom } = useViewport()
  const far = (zoom || 1) < 0.56
  useEffect(() => {
    onChange(far)
  }, [far, onChange])
  return null
}

/* ----------------------------- floating dock ----------------------------- */

function FloatingDock({
  arranging,
  onArrange,
  onFit,
  toolMode,
  onToolMode,
  onCreateNode,
  onCreateGroup,
  onCreateSticky,
  showMinimap,
  onToggleMinimap,
  helpOpen,
  onToggleHelp,
}: {
  arranging: boolean
  onArrange: () => void
  onFit: () => void
  toolMode: ToolMode
  onToolMode: (mode: ToolMode) => void
  onCreateNode: () => void
  onCreateGroup: () => void
  onCreateSticky: () => void
  showMinimap: boolean
  onToggleMinimap: () => void
  helpOpen: boolean
  onToggleHelp: () => void
}) {
  const rf = useReactFlow()
  const { zoom } = useViewport()
  const pct = Math.max(5, Math.round((zoom || 1) * 100))
  return (
    <div className="cc-dock" role="toolbar" aria-label="画布工具">
      <div className="cc-dock-group" role="group" aria-label="画布模式">
        <button
          type="button"
          className={cn('cc-dock-btn', toolMode === 'select' && 'cc-dock-btn-on')}
          aria-pressed={toolMode === 'select'}
          title="选择工具（V）：左键框选，拖动节点"
          onClick={() => onToolMode('select')}
        >
          <IconCursor size={16} />
          <span className="cc-dock-label">选择</span>
        </button>
        <button
          type="button"
          className={cn('cc-dock-btn', toolMode === 'pan' && 'cc-dock-btn-on')}
          aria-pressed={toolMode === 'pan'}
          title="抓手工具（H / 按住 Space）：左键平移画布"
          onClick={() => onToolMode('pan')}
        >
          <IconHand size={16} />
          <span className="cc-dock-label">抓手</span>
        </button>
      </div>
      <span className="cc-dock-sep" />
      <button type="button" className="cc-dock-btn cc-dock-primary" title="新建步骤节点（N）" onClick={onCreateNode}>
        <IconPlus size={16} />
        <span className="cc-dock-label">新建节点</span>
      </button>
      <button type="button" className="cc-dock-btn" title="新建分组（G）" onClick={onCreateGroup}>
        <IconGroup size={16} />
        <span className="cc-dock-label">新建分组</span>
      </button>
      <button type="button" className="cc-dock-btn" title="新建便签（S）" onClick={onCreateSticky}>
        <IconSticky size={16} />
        <span className="cc-dock-label">新建便签</span>
      </button>
      <span className="cc-dock-sep" />
      <button
        type="button"
        className="cc-dock-btn"
        title="一键整理：ELK 自动排布并保持分组结构"
        aria-label="一键整理"
        disabled={arranging}
        onClick={onArrange}
      >
        {arranging ? <Spinner size={13} /> : <IconArrange size={16} />}
        <span className="cc-dock-label">整理</span>
      </button>
      <span className="cc-dock-sep" />
      <div className="cc-dock-group cc-dock-zoom" role="group" aria-label="缩放">
        <button
          type="button"
          className="cc-dock-btn cc-dock-icon"
          title="缩小"
          aria-label="缩小"
          onClick={() => {
            void rf.zoomOut({ duration: 140 })
          }}
        >
          <IconMinus size={15} />
        </button>
        <button
          type="button"
          className="cc-dock-zoom-pct"
          title="缩放到 100%"
          aria-label={`当前缩放 ${pct}%，点击重置为 100%`}
          onClick={() => {
            void rf.zoomTo(1, { duration: 180 })
          }}
        >
          {pct}%
        </button>
        <button
          type="button"
          className="cc-dock-btn cc-dock-icon"
          title="放大"
          aria-label="放大"
          onClick={() => {
            void rf.zoomIn({ duration: 140 })
          }}
        >
          <IconPlus size={15} />
        </button>
      </div>
      <button type="button" className="cc-dock-btn" title="适应全部节点（F）" aria-label="适应视图" onClick={onFit}>
        <IconFit size={15} />
        <span className="cc-dock-label">适应</span>
      </button>
      <span className="cc-dock-sep" />
      <button
        type="button"
        className={cn('cc-dock-btn cc-dock-icon', showMinimap && 'cc-dock-btn-on')}
        title={showMinimap ? '隐藏小地图' : '显示小地图'}
        aria-label="切换小地图"
        aria-pressed={showMinimap}
        onClick={onToggleMinimap}
      >
        <IconMap size={15} />
      </button>
      <button
        type="button"
        className={cn('cc-dock-btn cc-dock-icon', helpOpen && 'cc-dock-btn-on')}
        title="画布快捷键与帮助（?）"
        aria-label="画布操作帮助"
        aria-haspopup="dialog"
        aria-expanded={helpOpen}
        onClick={onToggleHelp}
      >
        <IconHelp size={15} />
      </button>
    </div>
  )
}

/* ------------------------------- FlowInner ------------------------------- */

function FlowInner({ store, state, panel, ghostPreview, proposalPreview, snapshot, overlayOpen, phaseFocusRef, focusNodeRef, filterMatch }: FlowInnerProps) {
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
  const [helpOpen, setHelpOpen] = useState(false)
  const [toolMode, setToolMode] = useState<ToolMode>('select')
  const [connecting, setConnecting] = useState(false)
  const [spaceHeld, setSpaceHeld] = useState(false)
  const [dropTargetId, setDropTargetId] = useState<string | null>(null)
  const connectStartRef = useRef<{ x: number; y: number } | null>(null)
  const dragExpansionsRef = useRef<Map<string, { x: number; y: number; width: number; height: number }>>(new Map())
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
      openSvgEditor: (nodeId, outputId, path) => {
        panel.openSvgEditor(nodeId, outputId, path)
      },
      quickSetStatus: (nodeId, status) => {
        const node = snapRef.current.nodes.find((item) => item.id === nodeId)
        if (!canQuickSetStatus(node)) return
        void store.patch(quickStatusPatch(nodeId, status), {
          successToast: quickStatusToast(status),
        })
      },
      quickGateDecision: (nodeId, decision) => {
        const node = snapRef.current.nodes.find((item) => item.id === nodeId)
        if (!node || node.frozen) return
        if (decision === 'approve') {
          void store.patch([{ op: 'gate_decision', node_id: nodeId, decision: 'approve' }], { successToast: '审批门已通过' })
          return
        }
        panel.confirm({
          title: `驳回审批门「${node.title || nodeId}」？`,
          message: '驳回将记录审批结论并通知相关会话。',
          confirmLabel: '驳回',
          danger: true,
          run: async () => {
            await store.patch([{ op: 'gate_decision', node_id: nodeId, decision: 'reject' }])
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

  /* --------------------- collaboration liveness + pulse ----------------- */

  const runningSessionIds = useMemo(
    () => new Set((state.sessions ?? []).filter((session) => session.running).map((session) => session.sessionId)),
    [state.sessions],
  )
  const [pulseIds, setPulseIds] = useState<Set<string>>(() => new Set())
  const pulseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pulseNodes = useCallback((ids: string[], durationMs = 1500) => {
    if (ids.length === 0) return
    if (pulseTimerRef.current) clearTimeout(pulseTimerRef.current)
    setPulseIds(new Set(ids))
    pulseTimerRef.current = setTimeout(() => {
      pulseTimerRef.current = null
      setPulseIds(new Set())
    }, durationMs)
  }, [])
  useEffect(
    () => () => {
      if (pulseTimerRef.current) clearTimeout(pulseTimerRef.current)
      pulseTimerRef.current = null
    },
    [],
  )
  useEffect(() => {
    if (state.flashSeq > 0 && state.flashNodeIds.length > 0) pulseNodes(state.flashNodeIds, 1500)
  }, [state.flashSeq, pulseNodes]) // eslint-disable-line react-hooks/exhaustive-deps

  /* ------------------------- locate & flash target ---------------------- */

  const focusNodeTarget = useCallback<CanvasFocusHandler>(
    (target) => {
      const snap = snapRef.current
      const wrap = wrapRef.current
      if (!wrap) return
      let box: { x: number; y: number; width: number; height: number } | null = null
      if (target.kind === 'sticky') {
        const note = (snap.layout.notes ?? []).find((item) => item.id === target.id)
        if (note) {
          box = {
            x: note.x ?? 0,
            y: note.y ?? 0,
            width: note.width ?? STICKY_DEFAULT_WIDTH,
            height: note.height ?? STICKY_DEFAULT_HEIGHT,
          }
        }
      } else {
        const ln = snap.layout.nodes?.[target.id]
        if (ln) {
          box = {
            x: ln.x ?? 0,
            y: ln.y ?? 0,
            width: ln.width ?? CARD_DEFAULT_WIDTH,
            height: ln.height ?? CARD_DEFAULT_HEIGHT,
          }
        }
      }
      if (!box) return
      const rect = wrap.getBoundingClientRect()
      if (rect.width < 40 || rect.height < 40) return
      const currentZoom = Math.min(2, Math.max(0.3, rf.getZoom() || READABLE_FOCUS_ZOOM))
      const zoom = Math.max(currentZoom, READABLE_FOCUS_ZOOM)
      void rf.setCenter(box.x + box.width / 2, box.y + box.height / 2, { zoom, duration: 340 })
      pulseNodes([target.id], 1500)
    },
    [rf, pulseNodes],
  )
  useEffect(() => {
    if (!focusNodeRef) return
    focusNodeRef.current = focusNodeTarget
    return () => {
      if (focusNodeRef.current === focusNodeTarget) focusNodeRef.current = null
    }
  }, [focusNodeRef, focusNodeTarget])

  /* ---------------------------- derived elements ------------------------ */

  const dependency = useMemo(() => {
    if (selection.nodes.length !== 1) return null
    const unwrapped = unwrapId(selection.nodes[0]!)
    if (!unwrapped || unwrapped.type !== 'node') return null
    return dependencyChain(syncSnap, unwrapped.id)
  }, [selection.nodes, syncSnap])

  const built = useMemo(
    () =>
      buildFlowElements(syncSnap, {
        showThumbs: state.showThumbs,
        lens: state.lens,
        actions,
        selectedNodeIds: selectionRef.current.nodes,
        selectedEdgeIds: selectionRef.current.edges,
        runningSessionIds,
        pulseNodeIds: pulseIds,
        filter: filterMatch
          ? { active: filterMatch.active, nodeIds: filterMatch.nodeIds, edgeIds: filterMatch.edgeIds }
          : null,
        dependency,
      }),
    [syncSnap, state.showThumbs, state.lens, actions, runningSessionIds, pulseIds, filterMatch, dependency],
  )
  const proposalGhostSource = useMemo(
    () => (proposalPreview && proposalPreviewHasGhosts(proposalPreview) ? proposalPreview.preview : null),
    [proposalPreview],
  )
  const ghost = useMemo(() => {
    const fromPreview = buildGhostElements(syncSnap, ghostPreview)
    const fromProposal = buildGhostElements(syncSnap, proposalGhostSource)
    if (fromProposal.nodes.length === 0 && fromProposal.edges.length === 0) return fromPreview
    return {
      nodes: [...fromPreview.nodes, ...fromProposal.nodes],
      edges: [...fromPreview.edges, ...fromProposal.edges],
      hasVisual: fromPreview.hasVisual || fromProposal.hasVisual,
    }
  }, [syncSnap, ghostPreview, proposalGhostSource])
  const decorated = useMemo(
    () =>
      proposalPreview
        ? decorateProposalElements(built.nodes, built.edges, proposalPreview)
        : { nodes: built.nodes, edges: built.edges },
    [built, proposalPreview],
  )
  const builtNodes = useMemo(
    () => (ghost.nodes.length > 0 ? [...decorated.nodes, ...ghost.nodes] : decorated.nodes),
    [decorated, ghost],
  )
  const builtEdges = useMemo(
    () => (ghost.edges.length > 0 ? [...decorated.edges, ...ghost.edges] : decorated.edges),
    [decorated, ghost],
  )

  const [nodes, setNodes] = useState<Node[]>(() => markConnectSource(builtNodes, null))
  const [edges, setEdges] = useState<Edge[]>(() => builtEdges)
  nodesRef.current = nodes
  edgesRef.current = edges
  const displayNodes = useMemo(() => {
    if (!dropTargetId) return nodes
    const targetRf = groupRfId(dropTargetId)
    return nodes.map((n) =>
      n.id === targetRf ? { ...n, className: cn(n.className, 'cc-group-drop-target') } : n,
    )
  }, [nodes, dropTargetId])

  useEffect(() => {
    setNodes(markConnectSource(builtNodes, connectRef.current))
    setEdges(builtEdges)
  }, [builtNodes, builtEdges])

  // Apply / clear the connect-source highlight without rebuilding the graph.
  useEffect(() => {
    setNodes((prev) => markConnectSource(prev, connectFrom))
  }, [connectFrom])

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
                fitViewportFor(current, { width: r.width, height: r.height }, { padding: 0.16, topReserved: BOARD_TOP_PADDING, maxZoom: 1 }),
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
      const zoomFit = box ? fitViewportFor(box, container, { padding: 0.16, topReserved: BOARD_TOP_PADDING, maxZoom: 1 }).zoom : 1

      try {
        if (initialViewport) {
          // A saved viewport is honoured when it still frames every node.
          if (!box || viewportFramesBox(initialViewport, box, container)) return
          if (zoomFit < MIN_READABLE_FIT) {
            void rf.setViewport(
              {
                x: Math.round(16 - box.x * READABLE_FOCUS_ZOOM),
                y: Math.round(BOARD_TOP_PADDING - box.y * READABLE_FOCUS_ZOOM),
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
        // readable zoom anchored to the top-left of the board, with the minimap
        // providing the overview.
        if (zoomFit >= MIN_READABLE_FIT) {
          fitLater()
          return
        }
        if (box) {
          void rf.setViewport(
            {
              x: Math.round(16 - box.x * READABLE_FOCUS_ZOOM),
              y: Math.round(BOARD_TOP_PADDING - box.y * READABLE_FOCUS_ZOOM),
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
      const group = snapRef.current.layout.groups.find((g) => g.id === groupId)
      const rect = wrapRef.current?.getBoundingClientRect()
      if (!group || !rect) return
      const vp = focusViewportFor(
        { x: group.x ?? 0, y: group.y ?? 0, width: group.width || 330, height: group.height || 320 },
        { width: rect.width, height: rect.height },
        { zoom: READABLE_FOCUS_ZOOM, topReserved: BOARD_TOP_PADDING },
      )
      void rf.setViewport(vp, { duration: 480 })
    },
    [rf],
  )

  useEffect(() => {
    if (!phaseFocusRef) return
    phaseFocusRef.current = focusPhase
    return () => {
      if (phaseFocusRef.current === focusPhase) phaseFocusRef.current = null
    }
  }, [phaseFocusRef, focusPhase])

  const fitAll = useCallback(() => {
    const rect = wrapRef.current?.getBoundingClientRect()
    const box = contentBoxOf(built.nodes)
    if (rect && box && rect.width >= 60 && rect.height >= 60) {
      const vp = fitViewportFor(box, { width: rect.width, height: rect.height }, { padding: 0.16, topReserved: BOARD_TOP_PADDING, maxZoom: 1 })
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

  const clearSelection = useCallback(() => {
    if (selectionRef.current.nodes.size === 0 && selectionRef.current.edges.size === 0) return
    selectionRef.current = { nodes: new Set(), edges: new Set() }
    setSelection({ nodes: [], edges: [] })
    setNodes((prev) => {
      let changed = false
      const next = prev.map((node) => {
        if (!node.selected) return node
        changed = true
        return { ...node, selected: false }
      })
      return changed ? next : prev
    })
    setEdges((prev) => {
      let changed = false
      const next = prev.map((edge) => {
        if (!edge.selected) return edge
        changed = true
        return { ...edge, selected: false }
      })
      return changed ? next : prev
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

  const handleConnectStart: OnConnectStart = useCallback((event) => {
    const pt = eventPoint(event)
    connectStartRef.current = { x: pt.x, y: pt.y }
    setConnecting(true)
    setConnectFrom(null)
  }, [])

  const handleConnectEnd: OnConnectEnd = useCallback(
    (event, state) => {
      setConnecting(false)
      const start = connectStartRef.current
      connectStartRef.current = null
      const fromNode = state?.fromNode
      if (!fromNode) return
      if (state.toNode || state.toHandle) return
      const source = unwrapId(fromNode.id)
      if (!source || source.type !== 'node') return
      const pt = eventPoint(event)
      if (start && Math.hypot(pt.x - start.x, pt.y - start.y) < 12) return
      const wrap = wrapRef.current
      if (!wrap) return
      const rect = wrap.getBoundingClientRect()
      if (pt.x < rect.left || pt.x > rect.right || pt.y < rect.top || pt.y > rect.bottom) return
      const target = event.target as Element | null
      if (
        target &&
        typeof target.closest === 'function' &&
        target.closest('.cc-dock, .cc-help-pop, .cc-selection-bar, .cc-context-menu, .cc-connect-hint, .cc-drawer, .cc-sheet')
      ) {
        return
      }
      const flow = rf.screenToFlowPosition({ x: pt.x, y: pt.y })
      const snapNow = snapRef.current
      const groupId = findGroupAtPoint({ x: flow.x, y: flow.y }, snapNow.layout.groups)
      const nodeId = randomId('step', 5)
      const ops: CanvasOp[] = [
        {
          op: 'add_node',
          node: {
            id: nodeId,
            kind: 'step',
            title: '新步骤',
            status: 'pending',
            body: '## 说明\n\n在这里记录这一步的目标、做法与产出。\n',
          },
          layout: {
            x: Math.round(flow.x - CARD_DEFAULT_WIDTH / 2),
            y: Math.round(flow.y - CARD_DEFAULT_HEIGHT / 2),
            width: CARD_DEFAULT_WIDTH,
            height: CARD_DEFAULT_HEIGHT,
            group_id: groupId,
          },
        },
        { op: 'add_edge', edge: { from: source.id, to: nodeId, edge_type: 'normal' } },
      ]
      void store.patch(ops, { successToast: '已新建节点并连线（可 Ctrl+Z 撤销）' })
    },
    [rf, store],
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
    clearSelection()
    if (connectRef.current) {
      setConnectFrom(null)
      return
    }
    panel.closeDrawer()
  }, [panel, clearSelection])

  const handleDragStart = useCallback(() => {
    interactingRef.current = true
    setGuides(EMPTY_GUIDES)
    setDropTargetId(null)
    dragExpansionsRef.current.clear()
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
      const absRectOf = (n: Node, useSnap: { dx: number; dy: number } = { dx: 0, dy: 0 }): Rect => {
        const w = Number(n.width ?? (typeof n.style?.width === 'number' ? n.style.width : CARD_DEFAULT_WIDTH))
        const h = Number(n.height ?? (typeof n.style?.height === 'number' ? n.style.height : CARD_DEFAULT_HEIGHT))
        const parent = n.parentId ? current.find((x) => x.id === n.parentId) : undefined
        const pos = posMap.get(n.id) ?? n.position
        const parentPos = parent ? posMap.get(parent.id) ?? parent.position : { x: 0, y: 0 }
        return {
          x: parentPos.x + pos.x + useSnap.dx,
          y: parentPos.y + pos.y + useSnap.dy,
          width: w,
          height: h,
        }
      }
      const draggedRects = current.filter((n) => draggedIds.has(n.id)).map((n) => absRectOf(n))
      const box = boundingBox(draggedRects)
      if (!box) return
      const others = current
        .filter((n) => !draggedIds.has(n.id) && !n.hidden && !n.id.startsWith('ghost:'))
        .map((n) => absRectOf(n))
      const zoom = rf.getZoom() || 1
      const snap = computeSnap(box, others, 6 / zoom)

      /* ---- group target highlight + live auto-expansion (right/bottom) ---- */
      const groups = snapRef.current.layout.groups
      let targetId: string | null = null
      const requested = new Map<string, { x: number; y: number; width: number; height: number }>()
      const nextGroupRects = new Map<string, { x: number; y: number; width: number; height: number }>()
      for (const dn of list) {
        const unwrapped = unwrapId(dn.id)
        if (!unwrapped || unwrapped.type !== 'node') continue
        const rfNode = current.find((n) => n.id === dn.id)
        if (!rfNode) continue
        const abs = absRectOf(rfNode, snap)
        const center = { x: abs.x + abs.width / 2, y: abs.y + abs.height / 2 }
        const gid = findGroupAtPoint(center, groups)
        if (!gid) continue
        targetId = gid
        const group = groups.find((g) => g.id === gid)
        if (!group || group.collapsed) continue
        const live = dragExpansionsRef.current.get(gid)
        const base = {
          x: group.x,
          y: group.y,
          width: Math.max(group.width || GROUP_DEFAULT_WIDTH, live?.width ?? 0),
          height: Math.max(group.height || GROUP_DEFAULT_HEIGHT, live?.height ?? 0),
        }
        const memberRects: Rect[] = []
        for (const n of current) {
          if (n.id.startsWith('ghost:')) continue
          const u = unwrapId(n.id)
          if (!u || u.type !== 'node') continue
          const gidOfNode = snapRef.current.layout.nodes[u.id]?.group_id ?? snapRef.current.nodes.find((s2) => s2.id === u.id)?.group_id ?? null
          if (gidOfNode !== gid) continue
          if (n.id === dn.id) continue
          const pg = n.parentId ? current.find((x) => x.id === n.parentId) : undefined
          const np = pg ? { x: pg.position.x + n.position.x, y: pg.position.y + n.position.y } : n.position
          const nw = Number(n.width ?? (typeof n.style?.width === 'number' ? n.style.width : CARD_DEFAULT_WIDTH))
          const nh = Number(n.height ?? (typeof n.style?.height === 'number' ? n.style.height : CARD_DEFAULT_HEIGHT))
          memberRects.push({ x: np.x, y: np.y, width: nw, height: nh })
        }
        memberRects.push({ x: abs.x, y: abs.y, width: abs.width, height: abs.height })
        const fit = fitGroupRect(base, memberRects, { growOnly: true })
        const nextW = Math.max(base.width, fit.x + fit.width - group.x)
        const nextH = Math.max(base.height, fit.y + fit.height - group.y)
        const prev = requested.get(gid)
        const rect = {
          x: group.x,
          y: group.y,
          width: Math.max(nextW, prev?.width ?? 0),
          height: Math.max(nextH, prev?.height ?? 0),
        }
        requested.set(gid, rect)
        nextGroupRects.set(gid, rect)
      }
      for (const [gid, rect] of nextGroupRects) dragExpansionsRef.current.set(gid, rect)
      setDropTargetId((prev) => (prev === targetId ? prev : targetId))

      const dxSnap = snap.dx
      const dySnap = snap.dy
      if (dxSnap !== 0 || dySnap !== 0 || requested.size > 0) {
        setNodes((prev) =>
          prev.map((n) => {
            let next = n
            if (draggedIds.has(n.id) && (dxSnap !== 0 || dySnap !== 0)) {
              next = { ...next, position: { x: next.position.x + dxSnap, y: next.position.y + dySnap } }
            }
            const u = unwrapId(n.id)
            if (u && u.type === 'group') {
              const rect = nextGroupRects.get(u.id)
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
      setDropTargetId(null)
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
            h: Number(n.height ?? (typeof n.style?.height === 'number' ? n.style.height : CARD_DEFAULT_HEIGHT)),
          })
        }
        const ops: CanvasOp[] = []
        const movedGroups: Array<{ group: GroupLayout; dx: number; dy: number }> = []
        const movedGroupIds = new Set<string>()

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
          movedGroupIds.add(g.id)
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

        const affectedGroups = new Set<string>()
        const draggedCardAbs = new Map<string, { x: number; y: number; width: number; height: number; groupId: string | null }>()

        for (const dn of list) {
          const unwrapped = unwrapId(dn.id)
          if (!unwrapped || unwrapped.type === 'group' || unwrapped.type === 'edge' || unwrapped.type === 'ghost') continue
          if (unwrapped.type === 'node') {
            const rfNode = current.find((x) => x.id === dn.id)
            if (!rfNode) continue
            const pos = finalPos.get(dn.id) ?? rfNode.position
            const size = finalSize.get(dn.id) ?? { w: CARD_DEFAULT_WIDTH, h: CARD_DEFAULT_HEIGHT }
            const parentGroup = rfNode.parentId ? snap.layout.groups.find((g) => groupRfId(g.id) === rfNode.parentId) : undefined
            let absX = pos.x
            let absY = pos.y
            if (parentGroup) {
              const groupRfNode = current.find((x) => x.id === groupRfId(parentGroup.id))
              absX = (groupRfNode?.position.x ?? parentGroup.x) + pos.x
              absY = (groupRfNode?.position.y ?? parentGroup.y) + pos.y
            }
            const prevGroupId = snap.layout.nodes[unwrapped.id]?.group_id ?? snap.nodes.find((s) => s.id === unwrapped.id)?.group_id ?? null
            const center = { x: absX + size.w / 2, y: absY + size.h / 2 }
            const drop = resolveCardGroupDrop({ cardCenter: center, currentGroupId: prevGroupId, groups: snap.layout.groups })
            const nextGroupId = drop.changed ? drop.groupId : undefined
            const prev = snap.layout.nodes[unwrapped.id]
            const x = Math.round(absX)
            const y = Math.round(absY)
            const moved = !prev || Math.abs(prev.x - x) > 0.5 || Math.abs(prev.y - y) > 0.5
            if (moved || nextGroupId !== undefined) {
              const patch: { x: number; y: number; group_id?: string | null } = { x, y }
              if (nextGroupId !== undefined) patch.group_id = nextGroupId
              ops.push({ op: 'set_node_layout', node_id: unwrapped.id, patch })
            }
            const finalGroupId = nextGroupId !== undefined ? nextGroupId : prevGroupId
            draggedCardAbs.set(unwrapped.id, { x, y, width: size.w, height: size.h, groupId: finalGroupId })
            if (finalGroupId) affectedGroups.add(finalGroupId)
            if (prevGroupId && prevGroupId !== finalGroupId) affectedGroups.add(prevGroupId)
          } else if (unwrapped.type === 'sticky') {
            const rfNode = current.find((x) => x.id === dn.id)
            const pos = finalPos.get(dn.id) ?? rfNode?.position ?? { x: 0, y: 0 }
            const prev = snap.layout.notes.find((s) => s.id === unwrapped.id)
            if (!prev || Math.abs(prev.x - Math.round(pos.x)) > 0.5 || Math.abs(prev.y - Math.round(pos.y)) > 0.5) {
              ops.push({ op: 'update_sticky', note_id: unwrapped.id, patch: { x: Math.round(pos.x), y: Math.round(pos.y) } })
            }
          }
        }

        // Fit affected groups around their members (grow-only; never shrinks).
        if (affectedGroups.size > 0) {
          const graphNodes = snap.graph?.nodes ?? snap.nodes.map((n) => ({ id: n.id }))
          for (const gid of affectedGroups) {
            if (movedGroupIds.has(gid)) continue
            const group = snap.layout.groups.find((g) => g.id === gid)
            if (!group || group.collapsed) continue
            const base = {
              x: group.x,
              y: group.y,
              width: group.width || GROUP_DEFAULT_WIDTH,
              height: group.height || GROUP_DEFAULT_HEIGHT,
            }
            const memberRects: Rect[] = []
            for (const gn of graphNodes) {
              const ln = snap.layout.nodes[gn.id]
              const s = snap.nodes.find((n) => n.id === gn.id)
              const gidOfNode = draggedCardAbs.has(gn.id) ? draggedCardAbs.get(gn.id)!.groupId : (ln?.group_id ?? s?.group_id ?? null)
              if (gidOfNode !== gid) continue
              const draggedRect = draggedCardAbs.get(gn.id)
              if (draggedRect) {
                memberRects.push({ x: draggedRect.x, y: draggedRect.y, width: draggedRect.width, height: draggedRect.height })
                continue
              }
              const rfNode = current.find((n) => n.id === cardRfId(gn.id))
              if (!rfNode) {
                if (ln) memberRects.push({ x: ln.x, y: ln.y, width: ln.width ?? CARD_DEFAULT_WIDTH, height: ln.height ?? CARD_DEFAULT_HEIGHT })
                continue
              }
              const pg = rfNode.parentId ? current.find((x) => x.id === rfNode.parentId) : undefined
              const ax = pg ? pg.position.x + rfNode.position.x : rfNode.position.x
              const ay = pg ? pg.position.y + rfNode.position.y : rfNode.position.y
              const ww = Number(rfNode.width ?? (typeof rfNode.style?.width === 'number' ? rfNode.style.width : CARD_DEFAULT_WIDTH))
              const hh = Number(rfNode.height ?? (typeof rfNode.style?.height === 'number' ? rfNode.style.height : CARD_DEFAULT_HEIGHT))
              memberRects.push({ x: ax, y: ay, width: ww, height: hh })
            }
            if (memberRects.length === 0) continue
            const fit = fitGroupRect(base, memberRects, { growOnly: true })
            if (fit.changed) {
              ops.push({
                op: 'update_group',
                group_id: gid,
                patch: { x: Math.round(fit.x), y: Math.round(fit.y), width: Math.round(fit.width), height: Math.round(fit.height) },
              })
            }
          }
        }

        if (ops.length > 0) void store.patch(ops)
      }
      dragExpansionsRef.current.clear()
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

  const createNodeAtCenter = useCallback(() => {
    panel.createStepAt(viewportCenterFlow(), 'step')
  }, [panel, viewportCenterFlow])

  const createStickyAtCenter = useCallback(() => {
    panel.createStickyAt(viewportCenterFlow())
  }, [panel, viewportCenterFlow])

  const createGroupAtCenter = useCallback(() => {
    const pos = viewportCenterFlow()
    const groupId = randomId('grp', 6)
    void store.patch(
      [
        {
          op: 'add_group',
          group: {
            id: groupId,
            label: '新分组',
            x: Math.round(pos.x - 115),
            y: Math.round(pos.y - 95),
            width: 520,
            height: 340,
          },
        },
      ],
      { successToast: '已新建分组（拖动节点进入，双击标题重命名）' },
    )
  }, [store, viewportCenterFlow])

  const handleDoubleClick = useCallback(
    (event: React.MouseEvent) => {
      const target = event.target as Element | null
      if (target && typeof target.closest === 'function' && target.closest(GHOST_SELECTOR)) return
      const rect = wrapRef.current?.getBoundingClientRect()
      if (!rect) return
      const flow = rf.screenToFlowPosition({ x: event.clientX, y: event.clientY })
      event.preventDefault()
      panel.createStepAt(
        {
          x: Math.round(flow.x - CARD_DEFAULT_WIDTH / 2),
          y: Math.round(flow.y - CARD_DEFAULT_HEIGHT / 2),
        },
        'step',
      )
    },
    [rf, panel],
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

  const deleteSelection = useCallback(() => {
    const sel = selectionRef.current
    const snapNow = snapRef.current
    if (sel.nodes.size === 0 && sel.edges.size === 0) return
    const ops: CanvasOp[] = []
    const groups = snapNow.layout.groups
    let skippedFrozen = 0
    let removedCards = 0
    let removedGroups = 0
    let removedStickies = 0
    const removedNodeIds = new Set<string>()
    for (const rfId of sel.nodes) {
      const u = unwrapId(rfId)
      if (!u) continue
      if (u.type === 'node') {
        const ln = snapNow.layout.nodes[u.id]
        const s = snapNow.nodes.find((n) => n.id === u.id)
        const gid = ln?.group_id ?? s?.group_id ?? null
        const group = gid ? groups.find((g) => g.id === gid) : undefined
        if (ln?.frozen || group?.frozen) {
          skippedFrozen += 1
          continue
        }
        if (!s && !ln) continue
        ops.push({ op: 'remove_node', node_id: u.id })
        removedNodeIds.add(u.id)
        removedCards += 1
      } else if (u.type === 'group') {
        const g = groups.find((item) => item.id === u.id)
        if (!g) continue
        if (g.frozen) {
          skippedFrozen += 1
          continue
        }
        ops.push({ op: 'remove_group', group_id: u.id })
        removedGroups += 1
      } else if (u.type === 'sticky') {
        if (!snapNow.layout.notes.some((n) => n.id === u.id)) continue
        ops.push({ op: 'remove_sticky', note_id: u.id })
        removedStickies += 1
      }
    }
    const selectedEdges: Array<{ id: string; from: string; to: string }> = []
    for (const rfId of sel.edges) {
      const u = unwrapId(rfId)
      if (u && u.type === 'edge') {
        const edge = (snapNow.edges ?? []).find((e) => e.id === u.id)
        if (edge) selectedEdges.push(edge)
      }
    }
    // Edges touching a removed card disappear with the node itself.
    for (const edge of selectedEdges) {
      if (removedNodeIds.has(edge.from) || removedNodeIds.has(edge.to)) continue
      ops.push({ op: 'remove_edge', edge_id: edge.id })
    }
    if (ops.length === 0) {
      if (skippedFrozen > 0) panel.toast('所选节点已冻结，无法删除；请先解锁', 'info')
      return
    }
    selectionRef.current = { nodes: new Set(), edges: new Set() }
    setSelection({ nodes: [], edges: [] })
    const summaryParts: string[] = []
    if (removedCards > 0) summaryParts.push(`${removedCards} 个节点`)
    if (removedGroups > 0) summaryParts.push(`${removedGroups} 个分组`)
    if (removedStickies > 0) summaryParts.push(`${removedStickies} 张便签`)
    const suffix = skippedFrozen > 0 ? `；已跳过 ${skippedFrozen} 个冻结项` : ''
    void store.patch(ops, { successToast: `已删除 ${summaryParts.join('、')}${suffix}（可 Ctrl+Z 撤销）` }).then((result) => {
      if (result?.ok) panel.closeDrawerFor([...removedNodeIds])
    })
  }, [store, panel])

  const duplicateSelection = useCallback(() => {
    const ids = [...selectionRef.current.nodes]
      .map((rfId) => unwrapId(rfId))
      .filter((u): u is NonNullable<typeof u> => Boolean(u) && u!.type === 'node')
      .map((u) => u.id)
    if (ids.length === 0) {
      panel.toast('请先选择要复制的节点', 'info')
      return
    }
    const snapNow = snapRef.current
    void (async () => {
      const ops: CanvasOp[] = []
      let index = 0
      for (const id of ids) {
        const summary = snapNow.nodes.find((n) => n.id === id)
        const ln = snapNow.layout.nodes[id]
        if (!summary && !ln) continue
        let detail: Awaited<ReturnType<CanvasStore['fetchNode']>> | null = null
        try {
          detail = await store.fetchNode(id)
        } catch {
          detail = null
        }
        const base = detail?.node ?? summary
        if (!base) continue
        const newId = randomId('copy', 5)
        ops.push({
          op: 'add_node',
          node: {
            id: newId,
            kind: base.kind,
            title: `${base.title || id} 副本`,
            status: base.status,
            summary: base.summary,
            tags: base.tags,
            owner_session: base.owner_session,
            owner_role: base.owner_role,
            gate_mode: base.gate_mode,
            target_board: base.target_board,
            body: detail?.body ?? undefined,
          },
          layout: {
            x: Math.round((ln?.x ?? 80) + 32 + index * 18),
            y: Math.round((ln?.y ?? 80) + 32 + index * 18),
            width: ln?.width ?? CARD_DEFAULT_WIDTH,
            height: ln?.height ?? defaultCardHeight(base.kind, base, state.showThumbs),
            group_id: ln?.group_id ?? base.group_id ?? null,
          },
        })
        index += 1
      }
      if (ops.length === 0) {
        panel.toast('没有可复制的节点', 'info')
        return
      }
      await store.patch(ops, { successToast: `已复制 ${ops.length} 个节点（可 Ctrl+Z 撤销）` })
    })()
  }, [store, panel, state.showThumbs])

  const nudgeSelection = useCallback(
    (dx: number, dy: number) => {
      const sel = selectionRef.current
      const snapNow = snapRef.current
      if (sel.nodes.size === 0) return
      const ops: CanvasOp[] = []
      const groupDeltas = new Map<string, { dx: number; dy: number }>()
      for (const rfId of sel.nodes) {
        const u = unwrapId(rfId)
        if (!u) continue
        if (u.type === 'node') {
          const ln = snapNow.layout.nodes[u.id]
          const s = snapNow.nodes.find((n) => n.id === u.id)
          const gid = ln?.group_id ?? s?.group_id ?? null
          if (gid && sel.nodes.has(groupRfId(gid))) continue // moved with its selected group
          const group = gid ? snapNow.layout.groups.find((g) => g.id === gid) : undefined
          if (!ln || ln.frozen || group?.frozen) continue
          ops.push({ op: 'set_node_layout', node_id: u.id, patch: { x: Math.round(ln.x + dx), y: Math.round(ln.y + dy) } })
        } else if (u.type === 'sticky') {
          const note = snapNow.layout.notes.find((n) => n.id === u.id)
          if (!note) continue
          ops.push({ op: 'update_sticky', note_id: u.id, patch: { x: Math.round(note.x + dx), y: Math.round(note.y + dy) } })
        } else if (u.type === 'group') {
          const g = snapNow.layout.groups.find((item) => item.id === u.id)
          if (!g || g.frozen) continue
          ops.push({ op: 'update_group', group_id: u.id, patch: { x: Math.round(g.x + dx), y: Math.round(g.y + dy) } })
          groupDeltas.set(u.id, { dx, dy })
        }
      }
      if (groupDeltas.size > 0) {
        const movedChildren: Array<{ id: string; x: number; y: number }> = []
        const graphNodes = snapNow.graph?.nodes ?? snapNow.nodes.map((n) => ({ id: n.id }))
        for (const gn of graphNodes) {
          const ln = snapNow.layout.nodes[gn.id]
          const s = snapNow.nodes.find((n) => n.id === gn.id)
          const gid = ln?.group_id ?? s?.group_id ?? null
          const delta = gid ? groupDeltas.get(gid) : undefined
          if (delta && ln) movedChildren.push({ id: gn.id, x: Math.round(ln.x + delta.dx), y: Math.round(ln.y + delta.dy) })
        }
        if (movedChildren.length > 0) ops.push({ op: 'set_layout', nodes: movedChildren })
      }
      if (ops.length > 0) void store.patch(ops)
    },
    [store],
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
        if (helpOpen) {
          event.stopPropagation()
          setHelpOpen(false)
          return
        }
        if (selectionRef.current.nodes.size > 0 || selectionRef.current.edges.size > 0) {
          event.preventDefault()
          clearSelection()
        }
      }
      if (isEditableTarget(event.target)) return
      if (hasOpenModal()) return
      const mod = event.metaKey || event.ctrlKey
      if (mod) {
        if (event.altKey) return
        if (event.key.toLowerCase() === 'd') {
          event.preventDefault()
          duplicateSelection()
        }
        return
      }
      if (event.altKey) return
      if (event.code === 'Space' || event.key === ' ') {
        const targetEl = event.target as Element | null
        if (
          targetEl &&
          typeof targetEl.closest === 'function' &&
          targetEl.closest('button, a, input, textarea, select, [contenteditable="true"]')
        ) {
          return
        }
        event.preventDefault()
        if (!event.repeat) setSpaceHeld(true)
        return
      }
      if (event.key === 'Delete' || event.key === 'Backspace') {
        if (selectionRef.current.nodes.size > 0 || selectionRef.current.edges.size > 0) {
          event.preventDefault()
          deleteSelection()
        }
        return
      }
      if (event.key.startsWith('Arrow')) {
        if (selectionRef.current.nodes.size === 0) return
        event.preventDefault()
        const step = event.shiftKey ? 10 : 1
        if (event.key === 'ArrowLeft') nudgeSelection(-step, 0)
        else if (event.key === 'ArrowRight') nudgeSelection(step, 0)
        else if (event.key === 'ArrowUp') nudgeSelection(0, -step)
        else if (event.key === 'ArrowDown') nudgeSelection(0, step)
        return
      }
      if (event.key === '?') {
        setHelpOpen(true)
        return
      }
      if (event.shiftKey) return
      const key = event.key.toLowerCase()
      if (key === 'f') {
        event.preventDefault()
        fitAll()
      } else if (key === 'v') {
        setToolMode('select')
      } else if (key === 'h') {
        setToolMode('pan')
      } else if (key === 'n') {
        event.preventDefault()
        createNodeAtCenter()
      } else if (key === 'g') {
        event.preventDefault()
        createGroupAtCenter()
      } else if (key === 's') {
        event.preventDefault()
        createStickyAtCenter()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [
    menu,
    helpOpen,
    rf,
    fitAll,
    duplicateSelection,
    deleteSelection,
    nudgeSelection,
    createNodeAtCenter,
    createGroupAtCenter,
    createStickyAtCenter,
    clearSelection,
  ])

  useEffect(() => {
    const onUp = (event: KeyboardEvent) => {
      if (event.code === 'Space' || event.key === ' ') setSpaceHeld(false)
    }
    const onBlur = () => setSpaceHeld(false)
    window.addEventListener('keyup', onUp)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('keyup', onUp)
      window.removeEventListener('blur', onBlur)
    }
  }, [])

  useEffect(() => {
    if (!helpOpen) return
    const onDown = (event: MouseEvent) => {
      const target = event.target as Element | null
      if (target && typeof target.closest === 'function' && target.closest(HELP_CLOSE_SELECTOR)) return
      setHelpOpen(false)
    }
    document.addEventListener('mousedown', onDown, true)
    return () => document.removeEventListener('mousedown', onDown, true)
  }, [helpOpen])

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
      const ids = new Set(graphNodes.map((g) => g.id))
      const inputs = graphNodes.map((g) => ({
        id: g.id,
        width: layoutNodes[g.id]?.width ?? CARD_DEFAULT_WIDTH,
        height:
          layoutNodes[g.id]?.height ??
          defaultCardHeight(
            ((g as { kind?: string }).kind as CardNodeData['node']['kind']) ?? 'step',
            summaryMap.get(g.id),
            state.showThumbs,
          ),
        x: layoutNodes[g.id]?.x,
        y: layoutNodes[g.id]?.y,
      }))
      const edges = (snap.edges ?? []).filter((e) => ids.has(e.from) && ids.has(e.to)).map((e) => ({ from: e.from, to: e.to }))
      const groups = snap.layout.groups.map((g) => ({
        id: g.id,
        x: g.x,
        y: g.y,
        width: g.width || GROUP_DEFAULT_WIDTH,
        height: g.height || GROUP_DEFAULT_HEIGHT,
        collapsed: Boolean(g.collapsed),
        memberIds: graphNodes
          .filter((gn) => (layoutNodes[gn.id]?.group_id ?? summaryMap.get(gn.id)?.group_id ?? null) === g.id)
          .map((gn) => gn.id),
      }))
      const result = await arrangeBoardWithGroups({ nodes: inputs, edges, groups, direction: 'RIGHT' })
      const ops: CanvasOp[] = [
        {
          op: 'set_layout',
          nodes: inputs.map((n) => {
            const r = result.nodes[n.id]
            return {
              id: n.id,
              x: Math.round(r?.x ?? 40),
              y: Math.round(r?.y ?? 40),
              width: Math.round(r?.width ?? n.width),
              height: Math.round(r?.height ?? n.height),
            }
          }),
          groups: groups.map((g) => {
            const r = result.groups[g.id]
            return {
              id: g.id,
              x: Math.round(r?.x ?? g.x),
              y: Math.round(r?.y ?? g.y),
              width: Math.round(r?.width ?? g.width),
              height: Math.round(r?.height ?? g.height),
            }
          }),
        },
      ]
      await store.patch(ops, { successToast: '已整理全部节点（保持分组，可 Ctrl+Z 撤销）' })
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
        (ghostPreview || proposalPreview) && 'cc-flow-ghost-wrap',
        lodFar && 'cc-flow-lod-far',
        dependency && 'cc-flow-focus-mode',
        connectFrom && 'cc-connect-mode',
        connecting && 'cc-connecting',
        (toolMode === 'pan' || spaceHeld) && 'cc-tool-pan',
        selectionBar && 'cc-has-selection',
      )}
      onDoubleClick={handleDoubleClick}
    >
      <ReactFlow
        nodes={displayNodes}
        edges={edges}
        nodeTypes={NODE_TYPES}
        edgeTypes={EDGE_TYPES_MAP}
        onNodesChange={handleNodesChange}
        onEdgesChange={handleEdgesChange}
        onConnect={handleConnect}
        onConnectStart={handleConnectStart}
        onConnectEnd={handleConnectEnd}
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
        panOnDrag={toolMode === 'pan' || spaceHeld ? true : [1]}
        panOnScroll={false}
        panActivationKeyCode="Space"
        selectionOnDrag={toolMode === 'select' && !spaceHeld}
        selectionKeyCode="Shift"
        selectionMode={SelectionMode.Partial}
        multiSelectionKeyCode="Shift"
        deleteKeyCode={null}
        connectionMode={ConnectionMode.Loose}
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

      {/* ------------------------------- help pop ------------------------------- */}
      {helpOpen ? (
        <div
          className="cc-help-pop cc-help-pop-dock"
          role="dialog"
          aria-label="画布快捷键与帮助"
          onMouseDown={(event) => event.stopPropagation()}
        >
          <div className="cc-help-head">
            <span className="cc-help-title">画布快捷键</span>
            <button
              type="button"
              className="cc-help-close"
              aria-label="关闭帮助"
              title="关闭"
              onClick={() => setHelpOpen(false)}
            >
              <IconX size={13} />
            </button>
          </div>
          <div className="cc-help-grid">
            <div className="cc-help-row"><kbd>V</kbd><span>选择工具 · 左键拖动框选</span></div>
            <div className="cc-help-row"><kbd>H</kbd><span>抓手工具 · 左键拖动平移</span></div>
            <div className="cc-help-row"><kbd>Space</kbd><span>按住临时平移画布</span></div>
            <div className="cc-help-row"><kbd>N</kbd><span>在视图中心新建节点</span></div>
            <div className="cc-help-row"><kbd>G</kbd><span>新建分组</span></div>
            <div className="cc-help-row"><kbd>S</kbd><span>新建便签</span></div>
            <div className="cc-help-row"><kbd>Delete</kbd><span>删除所选（带确认）</span></div>
            <div className="cc-help-row"><kbd>Ctrl/⌘ D</kbd><span>复制所选节点</span></div>
            <div className="cc-help-row"><kbd>方向键</kbd><span>微调位置 · Shift 步进 10px</span></div>
            <div className="cc-help-row"><kbd>Ctrl/⌘ Z</kbd><span>撤销 · Shift 重做</span></div>
            <div className="cc-help-row"><kbd>F</kbd><span>适应全部节点</span></div>
            <div className="cc-help-row"><kbd>双击空白</kbd><span>在该位置新建步骤节点</span></div>
            <div className="cc-help-row"><kbd>右键空白</kbd><span>新建节点、分组、便签</span></div>
            <div className="cc-help-row"><kbd>双击卡片</kbd><span>查看详情 · 双击标题改名</span></div>
            <div className="cc-help-row"><kbd>拖拽连接桩</kbd><span>拖到空白处松手，新建节点并连线</span></div>
          </div>
          <div className="cc-help-foot">滚轮缩放 · 拖动节点进出分组 · 选中节点使用上方快捷栏</div>
        </div>
      ) : null}

      <FloatingDock
        arranging={arranging}
        onArrange={() => {
          void arrangeAll()
        }}
        onFit={fitAll}
        toolMode={toolMode}
        onToolMode={setToolMode}
        onCreateNode={createNodeAtCenter}
        onCreateGroup={createGroupAtCenter}
        onCreateSticky={createStickyAtCenter}
        showMinimap={showMinimap}
        onToggleMinimap={() => setShowMinimap((value) => !value)}
        helpOpen={helpOpen}
        onToggleHelp={() => setHelpOpen((value) => !value)}
      />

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

      <DependencyFocusHint chain={connectFrom ? null : dependency} onExit={clearSelection} />

      {built.nodes.length === 0 && built.edges.length === 0 && !ghostPreview && !proposalPreview ? (
        <div className="cc-canvas-empty">
          <div className="cc-canvas-empty-card">
            <div className="cc-canvas-empty-icon">
              <CanvasIcon size={28} />
            </div>
            <div className="cc-canvas-empty-title">这张画板还是空的</div>
            <div className="cc-canvas-empty-desc">双击画布空白处、右键单击，或用底部工具坞新建：</div>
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
