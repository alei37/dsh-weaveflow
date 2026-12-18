/**
 * Panel orchestrator: board tabs, toolbar (lens / thumbnails / pause / undo /
 * redo / refresh / proposals badge), banners, canvas + drawer + sheets, modals,
 * toasts, keyboard shortcuts, and the CanvasPanelApi implementation.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  type ActivityEntry,
  type BoardListing,
  type BoardSnapshot,
  type CanvasOp,
  type NodeStatus,
  type NodeSummary,
  type OutputArtifact,
  type ProposalSummary,
  type ReferenceSpec,
} from '@dsh-weaveflow/core/protocol'
import { NodeDrawer } from './NodeDrawer'
import { CanvasListView } from './CanvasListView'
import { CatchUpBar } from './CatchUpBar'
import { CommandPalette } from './CommandPalette'
import { buildCatchUp, buildCatchUpGateOp, type CatchUpItem } from './catchup'
import { paletteShortcutAction, type PaletteCommand } from './command-palette'
import { GateRejectModal } from './GateRejectModal'
import { buildNewNodeOp } from './list-actions'
import { CanvasTopbar } from './CanvasTopbar'
import { buildAttentionSummary } from './attention'
import {
  SvgEditorModal,
  type SvgEditorAssignPayload,
  type SvgEditorTarget,
} from './SvgEditorModal'
import { AssignPopover } from './AssignPopover'
import { ProposalsPanel, PreviewReview } from './ProposalsPanel'
import { CreateBoardModal, RenameBoardModal, FilePickerModal, type PickedFile } from './Modals'
import { CollabSettingsModal } from './CollabSettingsModal'
import {
  ConfirmDialog,
  EmptyState,
  ErrorBoundary,
  Spinner,
  Toasts,
  hasOpenModal,
  type ConfirmRequest,
} from './ui'
import {
  CanvasIcon,
  IconActivity,
  IconAlert,
  IconCanvas,
  IconEye,
  IconInfo,
  IconPause,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconX,
} from './icons'
import { attachStore, useCanvasStore } from './store'
import { computePhases } from './phases'
import { useThemeMode } from './theme'
import { composeLocalReferenceText } from './refs'
import { insertIntoComposer, openSessionInHost } from './dsh'
import { exportBoard as requestBoardExport, getActivity } from './api'
import {
  activityActorLabel,
  activityNodeTarget,
  boardProgress,
  changedNodeIds,
  filterCounts,
  formatActivityTime,
  runningNodesMatch,
  searchBoard,
  statusFilterMatch,
  type FilterMatch,
  type SearchHit,
  type StatusFilter,
} from './collab'
import type { CanvasFocusHandler } from './CanvasBoard'
import { arrangeNodesWithElk, boundingBox } from './layout'
import {
  CARD_DEFAULT_HEIGHT,
  CARD_DEFAULT_WIDTH,
  GATE_DEFAULT_HEIGHT,
  STICKY_DEFAULT_HEIGHT,
  STICKY_DEFAULT_WIDTH,
  defaultCardHeight,
} from './flow'
import { pushToast, type ToastKind } from './toast'
import { basename, cn, copyText, errorMessage, isEditableTarget } from './util'
import { shortId } from './ids'
import { buildProposalPreview, proposalPreviewBanner } from './proposal-preview'
import { canQuickSetStatus, quickStatusPatch, quickStatusToast } from './status-actions'
import type { CanvasPanelApi, ProposalsTab } from './types'
import type { CanvasStore } from './store'
import { downloadJsonCanvas } from './export-actions'
import {
  describeNodeChange,
  formatRecentChange,
  latestEntryFor,
  loadRecentChanges,
  markBoardRead,
  markNodesRead,
  recordExternalChanges,
  recentFocusMatch,
  saveRecentChanges,
  unreadNodeIds,
  type RecentChangesState,
} from './recent-changes'

// The canvas (React Flow + ELK) is loaded on demand so the tab and header button
// stay light and module-scope initialization of the graph library is deferred.
const LazyCanvasBoard = React.lazy(() =>
  import('./CanvasBoard').then((module) => ({ default: module.CanvasBoard })),
)

export interface CanvasPanelProps {
  sessionId: string
  boardId?: string | null
}

const SEARCH_FIELD_LABELS: Record<SearchHit['field'], string> = {
  title: '标题',
  id: 'ID',
  tag: '标签',
  owner: '负责人',
  summary: '摘要',
  note: '便签',
}

interface LinkPickerState {
  pos: { x: number; y: number }
  files: PickedFile[] | null
  loading: boolean
  error: string | null
}

function loadLinkPickerFiles(
  store: CanvasStore,
  setPicker: React.Dispatch<React.SetStateAction<LinkPickerState | null>>,
): void {
  setPicker((prev) => (prev ? { ...prev, loading: true, error: null } : prev))
  store
    .scanFiles()
    .then((files) => {
      setPicker((prev) => (prev ? { ...prev, files, loading: false, error: null } : prev))
    })
    .catch((error) => {
      setPicker((prev) =>
        prev ? { ...prev, loading: false, error: error instanceof Error ? error.message : '扫描工作区文件失败' } : prev,
      )
    })
}

export function CanvasPanel({ sessionId, boardId }: CanvasPanelProps) {
  const { store, state } = useCanvasStore(sessionId, boardId ?? undefined)
  const snap = state.snapshot

  useEffect(() => attachStore(store, sessionId, boardId ?? undefined), [store, sessionId, boardId])

  const snapRef = useRef<BoardSnapshot | null>(snap)
  snapRef.current = snap
  const stateRef = useRef(state)
  stateRef.current = state

  const [drawerNodeId, setDrawerNodeId] = useState<string | null>(null)
  const [svgEdit, setSvgEdit] = useState<SvgEditorTarget | null>(null)
  const [assignState, setAssignState] = useState<{
    refs: ReferenceSpec[]
    title?: string
    instruction?: string
    targetNodeId?: string
  } | null>(null)
  const [proposalsOpen, setProposalsOpen] = useState<{ tab: ProposalsTab } | null>(null)
  const [ghostPreviewId, setGhostPreviewId] = useState<string | null>(null)
  const [proposalPreviewId, setProposalPreviewId] = useState<string | null>(null)
  const [previewSheet, setPreviewSheet] = useState<{ previewId: string } | null>(null)
  const [confirmRequest, setConfirmRequest] = useState<ConfirmRequest | null>(null)
  /** Gate id whose reject modal is open (Stage 1.1). */
  const [gateRejectNodeId, setGateRejectNodeId] = useState<string | null>(null)
  const [createOpen, setCreateOpen] = useState(false)
  const [renameBoardId, setRenameBoardId] = useState<string | null>(null)
  const [linkPicker, setLinkPicker] = useState<LinkPickerState | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [recoveredDismissed, setRecoveredDismissed] = useState(false)
  const themeMode = useThemeMode()
  const phaseFocusRef = useRef<((groupId: string) => void) | null>(null)
  const focusNodeRef = useRef<CanvasFocusHandler | null>(null)
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  /** 「上次查看以来」 unread external/AI changes (Stage B1), persisted per profile. */
  const [recentChanges, setRecentChanges] = useState<RecentChangesState>(() => loadRecentChanges())
  /** Transient 「聚焦最近变动」 filter: dim everything except unread nodes. */
  const [recentFocused, setRecentFocused] = useState(false)
  const [exportBusy, setExportBusy] = useState(false)
  const prevSnapRef = useRef<BoardSnapshot | null>(null)
  const [viewMode, setViewMode] = useState<'canvas' | 'list'>('canvas')
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchIndex, setSearchIndex] = useState(0)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  /** Stage 3.2 command palette (⌘K), separate from the `/` quick locate. */
  const [commandOpen, setCommandOpen] = useState(false)
  /** Transient 「只看 AI 运行中」 filter (command palette). */
  const [runningFocused, setRunningFocused] = useState(false)
  /** Highlighted catch-up row (Stage 3.1); falls back to the first item. */
  const [catchUpCurrentId, setCatchUpCurrentId] = useState<string | null>(null)
  const [activityOpen, setActivityOpen] = useState(false)
  const [activityEntries, setActivityEntries] = useState<ActivityEntry[]>([])
  const [activityLoading, setActivityLoading] = useState(false)
  const [activityError, setActivityError] = useState<string | null>(null)
  const activitySeqRef = useRef(0)

  /* ------------------------------ board list --------------------------- */

  const boards = useMemo<BoardListing[]>(() => {
    const list = Array.isArray(state.boards) ? [...state.boards] : []
    return list.sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)))
  }, [state.boards])

  const activeBoardId = state.activeBoardId ?? snap?.board.id ?? null
  const activeBoard = boards.find((board) => board.id === activeBoardId) ?? null
  const renameTarget = renameBoardId ? state.boards.find((board) => board.id === renameBoardId) ?? null : null
  const phases = useMemo(() => computePhases(snap), [snap])
  const progress = useMemo(() => boardProgress(snap), [snap])
  const attention = useMemo(() => buildAttentionSummary(snap), [snap])
  const activeBoardKey = snap?.board.id ?? null
  const unreadIds = useMemo(
    () => (activeBoardKey ? unreadNodeIds(recentChanges, activeBoardKey) : []),
    [recentChanges, activeBoardKey],
  )
  /** Sessions running right now — drives the 「只看 AI 运行中」 filter. */
  const runningSessionIds = useMemo(() => {
    const ids = new Set<string>()
    for (const session of state.sessions) {
      if (session?.running && session.sessionId) ids.add(session.sessionId)
    }
    return ids
  }, [state.sessions])
  const runningFilterMatch = useMemo(
    () => runningNodesMatch(snap, runningSessionIds),
    [snap, runningSessionIds],
  )
  const filterMatch = useMemo<FilterMatch>(() => {
    if (recentFocused && snap) {
      const focus = recentFocusMatch(snap, unreadIds)
      // Nothing unread anymore (e.g. the nodes were removed): fall back to the
      // status filter instead of dimming the whole board.
      if (focus.active) return { filter: 'all', active: true, nodeIds: focus.nodeIds, edgeIds: focus.edgeIds }
    }
    if (runningFocused && runningFilterMatch.active) return runningFilterMatch
    return statusFilterMatch(snap, statusFilter)
  }, [snap, statusFilter, recentFocused, unreadIds, runningFocused, runningFilterMatch])
  const filterCountMap = useMemo(() => filterCounts(snap), [snap])
  const unreadIdSet = useMemo(() => new Set(unreadIds), [unreadIds])
  const unreadLabels = useMemo(() => {
    if (!activeBoardKey) return {}
    const now = Date.now()
    const labels: Record<string, string> = {}
    for (const nodeId of unreadIds) {
      const entry = latestEntryFor(recentChanges, activeBoardKey, nodeId)
      if (entry) labels[nodeId] = formatRecentChange(entry, now)
    }
    return labels
  }, [recentChanges, activeBoardKey, unreadIds])
  /** Stage 3.1 — ordered catch-up list (unread → proposals → previews → gates → issues). */
  const catchUpItems = useMemo<CatchUpItem[]>(() => {
    if (!snap) return []
    return buildCatchUp(snap, {
      previews: snap.previews ?? [],
      unreadNodeIds: unreadIds,
      labels: unreadLabels,
      recentChanges,
      boardId: activeBoardKey,
      now: Date.now(),
    })
  }, [snap, unreadIds, unreadLabels, recentChanges, activeBoardKey])
  /** Keep the highlight valid while items disappear (e.g. after 全部已读). */
  const catchUpActiveId = useMemo(() => {
    if (catchUpItems.length === 0) return null
    if (catchUpCurrentId && catchUpItems.some((item) => item.id === catchUpCurrentId)) return catchUpCurrentId
    return catchUpItems[0]?.id ?? null
  }, [catchUpItems, catchUpCurrentId])
  const searchHits = useMemo(
    () => (searchOpen ? searchBoard(snap, searchQuery, { limit: 12 }) : []),
    [searchOpen, snap, searchQuery],
  )

  /* ------------------------------- overlays ---------------------------- */

  useEffect(() => {
    setDrawerNodeId(null)
    setProposalsOpen(null)
    setPreviewSheet(null)
    setGhostPreviewId(null)
    setProposalPreviewId(null)
    setAssignState(null)
    setSettingsOpen(false)
    setRecoveredDismissed(false)
    setSearchOpen(false)
    setSearchQuery('')
    setSearchIndex(0)
    setCommandOpen(false)
    setActivityOpen(false)
    setActivityEntries([])
    setActivityError(null)
    setActivityLoading(false)
    setStatusFilter('all')
    setRecentFocused(false)
    setRunningFocused(false)
    setCatchUpCurrentId(null)
  }, [state.activeBoardId])

  useEffect(() => {
    if (!ghostPreviewId) return
    const preview = snap ? (snap.previews ?? []).find((item) => item.id === ghostPreviewId) : null
    if (!preview || preview.status !== 'pending') setGhostPreviewId(null)
  }, [snap, ghostPreviewId])

  const ghostPreview = useMemo(() => {
    if (!snap || !ghostPreviewId) return null
    return (snap.previews ?? []).find((item) => item.id === ghostPreviewId && item.status === 'pending') ?? null
  }, [snap, ghostPreviewId])

  const previewProposal = useMemo(() => {
    if (!snap || !proposalPreviewId) return null
    return (
      (snap.proposals ?? []).find(
        (proposal) =>
          proposal.id === proposalPreviewId &&
          proposal.status === 'pending' &&
          proposal.board_id === snap.board.id,
      ) ?? null
    )
  }, [snap, proposalPreviewId])

  const proposalPreview = useMemo(
    () => (snap && previewProposal ? buildProposalPreview(snap, previewProposal) : null),
    [snap, previewProposal],
  )

  useEffect(() => {
    if (!proposalPreviewId) return
    const proposal = snap ? (snap.proposals ?? []).find((item) => item.id === proposalPreviewId) : null
    if (!proposal || proposal.status !== 'pending') setProposalPreviewId(null)
  }, [snap, proposalPreviewId])

  // When the active board disappears (deleted), pick another board.
  useEffect(() => {
    if (state.phase === 'ready' && !state.activeBoardId && !state.snapshot && state.boards.length > 0) {
      const next = state.boards.find((board) => !board.archived) ?? state.boards[0]
      if (next) void store.selectBoard(next.id)
    }
  }, [state.phase, state.activeBoardId, state.snapshot, state.boards, store])

  /* ------------------ 「上次查看以来」 external change ledger --------------- */

  // Diff consecutive snapshots of the same board: when the new rev was not
  // produced by one of our own patches/undo clicks, the update came from an
  // external (AI / other session) actor and raises the unread markers. The
  // existing 1.5s card pulse (store.flashNodeIds) stays untouched on top.
  useEffect(() => {
    const prev = prevSnapRef.current
    prevSnapRef.current = snap
    if (!prev || !snap) return
    if (prev.board.id !== snap.board.id) return
    const rev = typeof snap.rev === 'number' ? snap.rev : 0
    if (store.isLocalRev(snap.board.id, rev)) return
    const changed = changedNodeIds(prev, snap)
    if (changed.length === 0) return
    const beforeById = new Map((prev.nodes ?? []).map((node) => [node.id, node]))
    const afterById = new Map((snap.nodes ?? []).map((node) => [node.id, node]))
    const sessions = stateRef.current.sessions
    const ts = Date.now()
    const changes = changed.map((nodeId) => {
      const after = afterById.get(nodeId)
      const before = beforeById.get(nodeId)
      const owner = after?.owner_session ?? null
      return {
        nodeId,
        title: after?.title || nodeId,
        actorLabel: owner
          ? activityActorLabel({ kind: 'session', session_id: owner, name: '' }, sessions)
          : '外部变更',
        summary: describeNodeChange(before, after),
      }
    })
    setRecentChanges((current) => recordExternalChanges(current, { boardId: snap.board.id, changes, ts }))
  }, [snap, store])

  // Persist the ledger so 「上次查看以来」 survives a panel remount / reload.
  useEffect(() => {
    saveRecentChanges(recentChanges)
  }, [recentChanges])

  /** Selecting a single card counts as looking at it: clear that node's marker. */
  const markNodeVisited = useCallback(
    (nodeId: string) => {
      if (!activeBoardKey) return
      setRecentChanges((current) => markNodesRead(current, activeBoardKey, [nodeId]))
    },
    [activeBoardKey],
  )

  // Opening a node's drawer counts as looking at it: clear that node's marker.
  useEffect(() => {
    if (!drawerNodeId || !activeBoardKey) return
    setRecentChanges((current) => markNodesRead(current, activeBoardKey, [drawerNodeId]))
  }, [drawerNodeId, activeBoardKey])

  // Never leave the transient focus filter on when everything became read.
  useEffect(() => {
    if (recentFocused && unreadIds.length === 0) setRecentFocused(false)
  }, [recentFocused, unreadIds.length])

  // Same guard for 「只看 AI 运行中」 once every session finished.
  useEffect(() => {
    if (runningFocused && !runningFilterMatch.active) setRunningFocused(false)
  }, [runningFocused, runningFilterMatch.active])

  /* ---------------------------- panel API ------------------------------ */

  const openLinkPicker = useCallback(
    (pos: { x: number; y: number }) => {
      setLinkPicker({ pos, files: null, loading: true, error: null })
      loadLinkPickerFiles(store, setLinkPicker)
    },
    [store],
  )

  const runArrange = useCallback(
    async (ids: string[], direction: 'RIGHT' | 'DOWN'): Promise<void> => {
      const snapshot = snapRef.current
      if (!snapshot) return
      const unique = Array.from(new Set(ids)).filter((id) => snapshot.nodes.some((node) => node.id === id))
      if (unique.length < 2) {
        pushToast('至少选择两个节点再排布', 'info')
        return
      }
      const layoutNodes = snapshot.layout.nodes ?? {}
      const summaryMap = new Map(snapshot.nodes.map((node) => [node.id, node]))
      const showThumbs = stateRef.current.showThumbs
      const nodesForElk = unique.map((id) => {
        const summary = summaryMap.get(id)!
        const layout = layoutNodes[id]
        return {
          id,
          width: layout?.width ?? CARD_DEFAULT_WIDTH,
          height: layout?.height ?? defaultCardHeight(summary.kind, summary, showThumbs),
        }
      })
      const idSet = new Set(unique)
      const edgesForElk = (snapshot.edges ?? [])
        .filter((edge) => idSet.has(edge.from) && idSet.has(edge.to))
        .map((edge) => ({ from: edge.from, to: edge.to }))
      const origin = boundingBox(
        nodesForElk.map((node) => {
          const layout = layoutNodes[node.id]
          return { x: layout?.x ?? 0, y: layout?.y ?? 0, width: node.width, height: node.height }
        }),
      )
      if (!origin) return
      try {
        const positions = await arrangeNodesWithElk(nodesForElk, edgesForElk, direction)
        let minX = Infinity
        let minY = Infinity
        for (const node of nodesForElk) {
          const point = positions[node.id]
          if (point) {
            minX = Math.min(minX, point.x)
            minY = Math.min(minY, point.y)
          }
        }
        if (!Number.isFinite(minX) || !Number.isFinite(minY)) return
        const ops: CanvasOp[] = [
          {
            op: 'set_layout',
            nodes: nodesForElk.map((node) => ({
              id: node.id,
              x: Math.round(origin.x + ((positions[node.id]?.x ?? minX) - minX)),
              y: Math.round(origin.y + ((positions[node.id]?.y ?? minY) - minY)),
              width: Math.round(node.width),
              height: Math.round(node.height),
            })),
          },
        ]
        await store.patch(ops, { successToast: '已排布所选节点（可 Ctrl+Z 撤销）' })
      } catch (error) {
        pushToast(`自动排布失败：${error instanceof Error ? error.message : String(error)}`, 'error')
      }
    },
    [store],
  )

  const openSvgEditor = useCallback(
    (nodeId: string, output: Pick<OutputArtifact, 'id' | 'path'> & { caption?: string; mtime?: number | null }) => {
      const snapshot = snapRef.current
      if (!snapshot) return
      const node = snapshot.nodes.find((item) => item.id === nodeId)
      const matched = node?.outputs.find((item) => item.id === output.id || item.path === output.path)
      setSvgEdit({
        workspaceKey: snapshot.workspaceKey,
        path: matched?.path ?? output.path,
        mtime: matched?.mtime ?? output.mtime ?? null,
        nodeId,
        nodeTitle: node?.title,
        outputId: matched?.id ?? output.id,
        boardId: snapshot.board.id,
        caption: matched?.caption ?? output.caption,
        sessionId,
      })
    },
    [sessionId],
  )

  const panelApi = useMemo<CanvasPanelApi>(() => {
    const toast = (text: string, kind?: ToastKind) => pushToast(text, kind ?? 'info')
    return {
      openDrawer: (nodeId) => setDrawerNodeId(nodeId),
      openGateReject: (nodeId) => setGateRejectNodeId(nodeId),
      openSvgEditor: (nodeId, outputId, path) => openSvgEditor(nodeId, { id: outputId, path }),
      closeDrawer: () => setDrawerNodeId(null),
      closeDrawerFor: (ids) => setDrawerNodeId((prev) => (prev && ids.includes(prev) ? null : prev)),
      openAssign: (refs, options) => {
        setAssignState({
          refs,
          title: options?.title,
          instruction: options?.instruction,
          targetNodeId: options?.targetNodeId,
        })
      },
      insertReference: (refs) => {
        const snapshot = snapRef.current
        const text = composeLocalReferenceText(refs, snapshot)
        if (!text) return
        const outcome = insertIntoComposer(sessionId, text)
        if (outcome === 'inserted') {
          toast('引用已插入当前对话输入框', 'success')
        } else {
          void copyText(text).then((copied) => {
            toast(copied ? '无法自动填入输入框，引用已复制到剪贴板' : `引用令牌：${text}`, copied ? 'warning' : 'info')
          })
        }
      },
      confirm: (request) => setConfirmRequest(request),
      openProposals: (tab) => setProposalsOpen({ tab: tab ?? 'proposals' }),
      openPreviewReview: (previewId) => {
        const snapshot = snapRef.current
        const preview = snapshot ? (snapshot.previews ?? []).find((item) => item.id === previewId) : null
        setProposalsOpen(null)
        setProposalPreviewId(null)
        if (preview && preview.status === 'pending') setGhostPreviewId(previewId)
        setPreviewSheet({ previewId })
      },
      openSession: (targetSessionId) => {
        const ok = openSessionInHost(targetSessionId)
        if (!ok) toast('无法打开会话：宿主界面接口不可用', 'warning')
      },
      switchBoard: (targetBoardId) => {
        if (!targetBoardId) return
        setDrawerNodeId(null)
        setProposalsOpen(null)
        setPreviewSheet(null)
        setGhostPreviewId(null)
        setProposalPreviewId(null)
        void store.selectBoard(targetBoardId)
      },
      createStepAt: (pos, kind) => {
        const title = kind === 'gate' ? '新审批门' : '新步骤'
        const body =
          kind === 'gate'
            ? '## 审批说明\n\n请确认上游产出满足要求后通过或驳回。\n'
            : '## 说明\n\n在这里记录这一步的目标、做法与产出。\n'
        const height = kind === 'gate' ? GATE_DEFAULT_HEIGHT : CARD_DEFAULT_HEIGHT
        void store.patch(
          [
            {
              op: 'add_node',
              node: { kind, title, status: 'pending', body },
              layout: { x: Math.round(pos.x), y: Math.round(pos.y), width: CARD_DEFAULT_WIDTH, height },
            },
          ],
          { successToast: kind === 'gate' ? '审批门已创建' : '步骤已创建' },
        )
      },
      createStickyAt: (pos) => {
        void store.patch(
          [
            {
              op: 'add_sticky',
              note: {
                text: '',
                x: Math.round(pos.x),
                y: Math.round(pos.y),
                width: STICKY_DEFAULT_WIDTH,
                height: STICKY_DEFAULT_HEIGHT,
              },
            },
          ],
          { successToast: '便签已创建（双击编辑文字）' },
        )
      },
      linkFileAt: (pos) => openLinkPicker(pos),
      arrangeSelection: (nodeIds, direction) => {
        void runArrange(nodeIds, direction)
      },
      toast,
      refresh: () => {
        void store.refreshContext()
        void store.refreshSnapshot()
      },
    }
  }, [store, sessionId, openLinkPicker, runArrange, openSvgEditor])

  const sendSvgToAi = useCallback(
    (payload: SvgEditorAssignPayload) => {
      const snapshot = snapRef.current
      const nodeId = svgEdit?.nodeId ?? payload.nodeId
      const outputId = svgEdit?.outputId ?? payload.outputId
      let refs: ReferenceSpec[] = []
      if (nodeId) {
        const node = snapshot?.nodes.find((item) => item.id === nodeId)
        const output = outputId
          ? node?.outputs.find((item) => item.id === outputId)
          : node?.outputs.find((item) => item.path === payload.path)
        if (output) refs = [{ kind: 'node_image', node_id: nodeId, output_id: output.id }]
        else refs = [{ kind: 'node', node_id: nodeId }]
      }
      const instruction = [
        '请修改工作区中的 SVG 图件，保持其余图元不变；可直接编辑文件，完成后说明改动。',
        `文件路径：${payload.path}`,
        nodeId ? `所在节点：${svgEdit?.nodeTitle ? `${svgEdit.nodeTitle} ` : ''}(${nodeId})` : '',
        `选中图元：${payload.elementCssPath}${payload.elementId ? `（id=${payload.elementId}）` : ''}`,
        payload.text ? `当前文字：${payload.text}` : '',
        '当前片段：',
        '```svg',
        payload.snippet,
        '```',
      ]
        .filter((line) => line !== '')
        .join('\n')
      panelApi.openAssign(refs, {
        title: `修改 SVG：${basename(payload.path)}`,
        instruction,
        targetNodeId: nodeId ?? undefined,
      })
    },
    [panelApi, svgEdit],
  )

  /* ------------------------- search & activity feed -------------------- */

  const openSearch = useCallback(() => {
    if (!snapRef.current) return
    setActivityOpen(false)
    setCommandOpen(false)
    setSearchOpen(true)
    setSearchIndex(0)
  }, [])

  /** ⌘K opens the command palette; `/` keeps the lightweight quick locate. */
  const openCommandPalette = useCallback(() => {
    if (!snapRef.current) return
    setSearchOpen(false)
    setActivityOpen(false)
    setCommandOpen(true)
  }, [])

  const toggleActivity = useCallback(() => {
    setSearchOpen(false)
    setActivityOpen((open) => !open)
  }, [])

  /* -------- recent changes (Stage B1) + JSON Canvas export (B3) -------- */

  /** Toggle the transient 「聚焦最近变动」 filter (dims everything unread-free). */
  const focusRecentChanges = useCallback(() => {
    if (recentFocused) {
      setRecentFocused(false)
      return
    }
    if (unreadIds.length === 0) return
    setRunningFocused(false)
    setStatusFilter('all')
    setRecentFocused(true)
  }, [recentFocused, unreadIds.length])

  /** 「标记已读」: clear every unread marker of the current board. */
  const markRecentRead = useCallback(() => {
    if (!activeBoardKey || unreadIds.length === 0) return
    setRecentChanges((current) => markBoardRead(current, activeBoardKey))
    setRecentFocused(false)
    pushToast('已把当前画板的最近变动标记为已读', 'success')
  }, [activeBoardKey, unreadIds.length])

  /** Status filters replace the transient recent focus instead of stacking. */
  const applyStatusFilter = useCallback((next: StatusFilter) => {
    setRecentFocused(false)
    setRunningFocused(false)
    setStatusFilter(next)
  }, [])

  /** Transient 「只看 AI 运行中」: dim everything whose session is not running. */
  const focusRunningNodes = useCallback(() => {
    if (!runningFilterMatch.active) {
      pushToast('当前没有运行中的节点', 'info')
      return
    }
    setRecentFocused(false)
    setStatusFilter('all')
    setRunningFocused(true)
  }, [runningFilterMatch.active])

  /** Download the board as JSON Canvas 1.0 (⋯ menu row). */
  const runExportBoard = useCallback(async () => {
    const snapshot = snapRef.current
    const workspaceKey = stateRef.current.workspaceKey
    if (!snapshot || !workspaceKey || exportBusy) return
    setExportBusy(true)
    try {
      const file = await requestBoardExport(workspaceKey, snapshot.board.id, sessionId)
      const downloaded = downloadJsonCanvas(file)
      pushToast(
        downloaded ? `已导出 ${file.filename}` : '已取回导出内容，但当前环境不支持直接下载文件',
        downloaded ? 'success' : 'warning',
      )
    } catch (error) {
      pushToast(`导出失败：${errorMessage(error)}`, 'error')
    } finally {
      setExportBusy(false)
    }
  }, [exportBusy, sessionId])

  const selectSearchHit = useCallback(
    (hit: SearchHit) => {
      if (viewMode === 'list') {
        setSearchOpen(false)
        setSearchIndex(0)
        if (hit.kind === 'node') {
          setDrawerNodeId(hit.id)
          return
        }
        setSearchQuery('')
        setViewMode('canvas')
        window.setTimeout(() => focusNodeRef.current?.({ kind: 'sticky', id: hit.id }), 90)
        return
      }
      focusNodeRef.current?.({ kind: hit.kind, id: hit.id })
      setSearchOpen(false)
      setSearchQuery('')
      setSearchIndex(0)
    },
    [viewMode],
  )

  const switchView = useCallback((next: 'canvas' | 'list') => {
    setViewMode(next)
    setSearchOpen(false)
    setActivityOpen(false)
  }, [])

  const locateFromList = useCallback((nodeId: string) => {
    setViewMode('canvas')
    window.setTimeout(() => focusNodeRef.current?.({ kind: 'node', id: nodeId }), 90)
  }, [])

  /** Topbar attention entries locate a node on the canvas (switching out of list view first). */
  const locateNodeFromTopbar = useCallback(
    (nodeId: string) => {
      if (viewMode === 'list') {
        setViewMode('canvas')
        window.setTimeout(() => focusNodeRef.current?.({ kind: 'node', id: nodeId }), 90)
        return
      }
      focusNodeRef.current?.({ kind: 'node', id: nodeId })
    },
    [viewMode],
  )

  /* ------------------------ catch-up bar (Stage 3.1) ------------------- */

  /** `‹ 上一处 / 下一处 ›`: only moves the highlight + locates, never marks read. */
  const navigateCatchUp = useCallback(
    (item: CatchUpItem) => {
      setCatchUpCurrentId(item.id)
      if (item.nodeId) locateNodeFromTopbar(item.nodeId)
    },
    [locateNodeFromTopbar],
  )

  /**
   * Row activation: unread jumps and clears that node's marker, proposals open
   * the proposals sheet, gates/issues jump. No board data is changed except by
   * the existing store APIs.
   */
  const selectCatchUpItem = useCallback(
    (item: CatchUpItem) => {
      setCatchUpCurrentId(item.id)
      if (item.kind === 'proposal') {
        // The sheet is the destination; don't yank the canvas/list view behind it.
        setProposalsOpen({ tab: 'proposals' })
        return
      }
      if (item.kind === 'preview' && item.previewId) {
        // Pending previews are accepted/rejected in the preview review sheet.
        panelApi.openPreviewReview(item.previewId)
        return
      }
      if (item.nodeId) {
        // Unread / gate / issue: open the drawer in list view, focus the card
        // on the canvas otherwise.
        if (viewMode === 'list') setDrawerNodeId(item.nodeId)
        else focusNodeRef.current?.({ kind: 'node', id: item.nodeId })
      }
      if (item.kind === 'unread' && item.nodeId && activeBoardKey) {
        setRecentChanges((current) => markNodesRead(current, activeBoardKey, [item.nodeId as string]))
      }
    },
    [activeBoardKey, panelApi, viewMode],
  )

  /** Inline 通过: the same `gate_decision` payload the drawer sends. */
  const approveCatchUpGate = useCallback(
    (nodeId: string) => {
      const node = snapRef.current?.nodes.find((item) => item.id === nodeId)
      if (!node || node.frozen) return
      void store.patch([buildCatchUpGateOp(nodeId, 'approve')], { successToast: '审批门已通过' })
    },
    [store],
  )

  /** Inline 驳回 always collects its reason through the existing modal. */
  const openGateReject = useCallback((nodeId: string) => setGateRejectNodeId(nodeId), [])

  /* --------------------- command palette (Stage 3.2) ------------------- */

  /** 新建步骤节点: next to the current content box (the palette has no viewport). */
  const createNodeFromPalette = useCallback(() => {
    const snapshot = snapRef.current
    if (!snapshot) return
    const rects = (snapshot.nodes ?? []).map((node) => {
      const layout = snapshot.layout?.nodes?.[node.id]
      return {
        x: layout?.x ?? 0,
        y: layout?.y ?? 0,
        width: layout?.width ?? CARD_DEFAULT_WIDTH,
        height: layout?.height ?? CARD_DEFAULT_HEIGHT,
      }
    })
    const box = boundingBox(rects)
    const position = box ? { x: Math.round(box.x + box.width + 40), y: Math.round(box.y) } : { x: 0, y: 0 }
    panelApi.createStepAt(position, 'step')
  }, [panelApi])

  /** 自动整理: reuse the panel's ELK arrange path over every node. */
  const arrangeAllFromPalette = useCallback(() => {
    const snapshot = snapRef.current
    if (!snapshot) return
    void runArrange(snapshot.nodes.map((node) => node.id), 'RIGHT')
  }, [runArrange])

  const runPaletteCommand = useCallback(
    (command: PaletteCommand) => {
      setCommandOpen(false)
      const action = command.action
      switch (action.type) {
        case 'focus': {
          if (viewMode === 'list' && action.kind === 'node') {
            setDrawerNodeId(action.id)
            return
          }
          if (viewMode === 'list') {
            setViewMode('canvas')
            window.setTimeout(() => focusNodeRef.current?.({ kind: action.kind, id: action.id }), 90)
            return
          }
          focusNodeRef.current?.({ kind: action.kind, id: action.id })
          return
        }
        case 'switch-board': {
          // Choosing the current board is a no-op instead of a reload.
          const currentBoardId = activeBoardId ?? snapRef.current?.board.id ?? null
          if (action.boardId !== currentBoardId) panelApi.switchBoard(action.boardId)
          return
        }
        case 'status-filter':
          applyStatusFilter(action.filter)
          return
        case 'focus-recent':
          if (unreadIds.length === 0) {
            pushToast('暂无未读变更', 'info')
            return
          }
          setRunningFocused(false)
          setStatusFilter('all')
          setRecentFocused(true)
          return
        case 'running-filter':
          focusRunningNodes()
          return
        case 'view':
          switchView(action.mode)
          return
        case 'create-node':
          createNodeFromPalette()
          return
        case 'arrange':
          arrangeAllFromPalette()
          return
        case 'export':
          void runExportBoard()
          return
        default:
          return
      }
    },
    [
      activeBoardId,
      applyStatusFilter,
      arrangeAllFromPalette,
      createNodeFromPalette,
      focusRunningNodes,
      panelApi,
      runExportBoard,
      switchView,
      unreadIds.length,
      viewMode,
    ],
  )

  const gateDecisionFromList = useCallback(
    (nodeId: string, decision: 'approve' | 'reject') => {
      const current = snapRef.current
      if (!current) return
      const node = current.nodes.find((item) => item.id === nodeId)
      if (!node || node.frozen) return
      if (decision === 'approve') {
        void store.patch([{ op: 'gate_decision', node_id: nodeId, decision: 'approve' }], {
          successToast: '审批门已通过',
        })
        return
      }
      // Reject goes through the dedicated modal (comment + loop_back preview).
      setGateRejectNodeId(nodeId)
    },
    [store],
  )

  const quickStatusFromList = useCallback(
    (nodeId: string, status: NodeStatus) => {
      const current = snapRef.current
      if (!current) return
      const node = current.nodes.find((item) => item.id === nodeId)
      if (!canQuickSetStatus(node)) return
      void store.patch(quickStatusPatch(nodeId, status), { successToast: quickStatusToast(status) })
    },
    [store],
  )

  const assignNodeFromList = useCallback(
    (nodeId: string) => {
      const current = snapRef.current
      const node = current?.nodes.find((item) => item.id === nodeId)
      panelApi.openAssign([{ kind: 'node', node_id: nodeId }], {
        title: node?.title ?? nodeId,
        targetNodeId: nodeId,
      })
    },
    [panelApi],
  )

  /** Inline create row in the list view: one `add_node` patch, clear on success. */
  const createNodeFromList = useCallback(
    async (title: string, groupId: string | null): Promise<boolean> => {
      const op = buildNewNodeOp(snapRef.current, title, groupId)
      if (!op) return false
      const result = await store.patch([op], { successToast: '节点已创建' })
      return Boolean(result?.ok && result.applied)
    },
    [store],
  )

  /** Per-row owner quick switch: a single `update_node` patch (`null` clears). */
  const setOwnerFromList = useCallback(
    (nodeId: string, ownerSession: string | null) => {
      void store.patch([{ op: 'update_node', node_id: nodeId, patch: { owner_session: ownerSession } }], {
        successToast: ownerSession ? '负责人已更新' : '已清除负责人',
      })
    },
    [store],
  )

  const activateProposalPreview = useCallback((proposal: ProposalSummary) => {
    if (proposal.status !== 'pending') return
    setGhostPreviewId(null)
    setPreviewSheet(null)
    setProposalsOpen(null)
    setProposalPreviewId(proposal.id)
  }, [])

  const handleSearchKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setSearchIndex((index) => Math.min(Math.max(searchHits.length - 1, 0), index + 1))
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      setSearchIndex((index) => Math.max(0, index - 1))
    } else if (event.key === 'Enter') {
      event.preventDefault()
      const hit = searchHits[Math.min(searchIndex, searchHits.length - 1)] ?? searchHits[0]
      if (hit) selectSearchHit(hit)
    } else if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      setSearchOpen(false)
    }
  }

  useEffect(() => {
    if (!searchOpen) return
    const input = searchInputRef.current
    if (input) {
      input.focus()
      input.select()
    }
  }, [searchOpen])

  const loadActivity = useCallback(async () => {
    const workspace = state.workspaceKey
    const board = state.activeBoardId ?? snapRef.current?.board.id
    if (!workspace || !board) {
      setActivityEntries([])
      setActivityError(null)
      return
    }
    const seq = ++activitySeqRef.current
    setActivityLoading(true)
    setActivityError(null)
    try {
      const response = await getActivity(workspace, board, sessionId, 30)
      if (seq !== activitySeqRef.current) return
      setActivityEntries(Array.isArray(response.entries) ? response.entries : [])
    } catch (error) {
      if (seq !== activitySeqRef.current) return
      setActivityEntries([])
      setActivityError(error instanceof Error ? error.message : '加载动态失败')
    } finally {
      if (seq === activitySeqRef.current) setActivityLoading(false)
    }
  }, [state.workspaceKey, state.activeBoardId, sessionId])

  useEffect(() => {
    if (activityOpen) void loadActivity()
  }, [activityOpen, loadActivity, snap?.rev])

  const locateActivity = (entry: ActivityEntry) => {
    const target = activityNodeTarget(entry)
    if (!target) return
    focusNodeRef.current?.({ kind: 'node', id: target })
    setActivityOpen(false)
  }

  /* ----------------------------- keyboard ------------------------------ */

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (commandOpen) {
          setCommandOpen(false)
          return
        }
        if (searchOpen) {
          setSearchOpen(false)
          return
        }
        if (activityOpen) {
          setActivityOpen(false)
          return
        }
        if (hasOpenModal()) return
        if (drawerNodeId) {
          event.preventDefault()
          setDrawerNodeId(null)
        }
        return
      }
      if (event.defaultPrevented) return
      const mod = event.metaKey || event.ctrlKey
      const key = event.key.toLowerCase()
      if (mod && key === 'k') {
        if (hasOpenModal()) return
        const outcome = paletteShortcutAction({
          key: event.key,
          metaKey: event.metaKey,
          ctrlKey: event.ctrlKey,
          open: commandOpen,
        })
        if (outcome === 'ignore') return
        event.preventDefault()
        if (outcome === 'open') openCommandPalette()
        else setCommandOpen(false)
        return
      }
      if (isEditableTarget(event.target)) return
      if (event.key === '/' && !mod && !event.altKey) {
        if (hasOpenModal()) return
        event.preventDefault()
        openSearch()
        return
      }
      if (!mod) return
      if (key === 'z') {
        if (hasOpenModal()) return
        event.preventDefault()
        void store.undoRedo(event.shiftKey ? 'redo' : 'undo')
      } else if (key === 'y') {
        if (hasOpenModal()) return
        event.preventDefault()
        void store.undoRedo('redo')
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [store, drawerNodeId, searchOpen, activityOpen, commandOpen, openSearch, openCommandPalette])

  /* ------------------------ board menu click-away ----------------------- */

  useEffect(() => {
    if (!activityOpen && !searchOpen) return
    const onDown = (event: MouseEvent) => {
      const target = event.target as Element | null
      const closest = (selector: string): boolean =>
        Boolean(target && typeof target.closest === 'function' && target.closest(selector))
      if (activityOpen && !closest('.cc-activity-pop')) setActivityOpen(false)
      if (searchOpen && !closest('.cc-search-pop')) setSearchOpen(false)
    }
    document.addEventListener('mousedown', onDown, true)
    return () => document.removeEventListener('mousedown', onDown, true)
  }, [activityOpen, searchOpen])

  /* ------------------------------- helpers ----------------------------- */

  const openCreate = () => setCreateOpen(true)
  const retryAll = () => {
    void store.refreshContext()
    void store.refreshSnapshot()
  }

  const togglePaused = () => {
    const current = snapRef.current
    if (!current) return
    const paused = !current.paused
    void store.patch([{ op: 'set_paused', paused }], {
      successToast: paused ? '已暂停自动流转' : '已恢复自动流转',
    })
  }

  const resumePaused = () => {
    void store.patch([{ op: 'set_paused', paused: false }], { successToast: '已恢复自动流转' })
  }

  const togglePin = (board: BoardListing) => {
    void store.updateBoardMeta(board.id, { pinned: !board.pinned })
  }

  const toggleArchive = (board: BoardListing) => {
    void store.updateBoardMeta(board.id, { archived: !board.archived })
  }

  const askDeleteBoard = (board: BoardListing) => {
    panelApi.confirm({
      title: `删除画板「${board.title || board.id}」？`,
      message: '将删除画板文件及其拓扑/布局记录；节点引用的 Markdown 文件不会被删除。',
      confirmLabel: '删除画板',
      danger: true,
      run: async () => {
        await store.deleteBoard(board.id)
      },
    })
  }

  const pickLinkedFile = (paths: string[]) => {
    const picker = linkPicker
    const path = paths[0]
    setLinkPicker(null)
    if (!picker || !path) return
    const title = basename(path).replace(/\.md$/i, '') || '新节点'
    const ops: CanvasOp[] = [
      {
        op: 'add_node',
        node: { kind: 'step', title, source: path, status: 'pending' },
        layout: {
          x: Math.round(picker.pos.x),
          y: Math.round(picker.pos.y),
          width: CARD_DEFAULT_WIDTH,
          height: CARD_DEFAULT_HEIGHT,
        },
      },
    ]
    void store.patch(ops, { successToast: '已把文件链接为节点' })
  }

  /* ------------------------------ derived ------------------------------ */

  const alertCount = snap ? (snap.alerts ?? []).length : 0
  const defaultProposalsTab: ProposalsTab =
    attention.counts.proposals > 0
      ? 'proposals'
      : attention.counts.previews > 0
        ? 'previews'
        : alertCount > 0
          ? 'alerts'
          : 'proposals'

  const banners: React.ReactNode[] = []
  if (snap) {
    if (snap.graph_error) {
      banners.push(
        <div className="cc-banner cc-banner-warn" key="graph-error" role="status">
          <IconAlert size={14} />
          <span>BOARD.md 拓扑解析失败：{snap.graph_error.message}。当前仅显示磁盘上的节点，修复后会自动恢复。</span>
          <button type="button" className="cc-btn cc-btn-sm" onClick={retryAll}>
            重新加载
          </button>
        </div>,
      )
    }
    if (snap.layout_recovered && !recoveredDismissed) {
      banners.push(
        <div className="cc-banner cc-banner-info" key="layout-recovered" role="status">
          <IconInfo size={14} />
          <span>layout.json 曾损坏，已自动恢复默认布局（原文件已备份）。</span>
          <button type="button" className="cc-btn cc-btn-sm cc-btn-ghost" onClick={() => setRecoveredDismissed(true)}>
            知道了
          </button>
        </div>,
      )
    }
    if (snap.paused) {
      banners.push(
        <div className="cc-banner cc-banner-info" key="paused" role="status">
          <IconPause size={14} />
          <span>画板已暂停自动流转：AI 仍可读取，但不会自动推进下一步。</span>
          <button type="button" className="cc-btn cc-btn-sm" onClick={resumePaused}>
            恢复流转
          </button>
        </div>,
      )
    }
    if (alertCount > 0) {
      const firstAlert = (snap.alerts ?? [])[0]!
      banners.push(
        <div className="cc-banner cc-banner-warn" key="alerts" role="status">
          <IconAlert size={14} />
          <span>
            {alertCount} 条告警待处理：{firstAlert.message}
          </span>
          <button type="button" className="cc-btn cc-btn-sm" onClick={() => panelApi.openProposals('alerts')}>
            查看告警
          </button>
        </div>,
      )
    }
    if (ghostPreview) {
      banners.push(
        <div className="cc-banner cc-banner-ghost" key="ghost" role="status">
          <IconEye size={14} />
          <span>正在预览变更{ghostPreview.description ? `「${ghostPreview.description}」` : ''}：紫色虚线为应用后的画板。</span>
          <button type="button" className="cc-btn cc-btn-sm cc-btn-primary" onClick={() => setPreviewSheet({ previewId: ghostPreview.id })}>
            查看差异并决定
          </button>
          <button type="button" className="cc-btn cc-btn-sm" onClick={() => setGhostPreviewId(null)}>
            退出预览
          </button>
        </div>,
      )
    }
    if (proposalPreview) {
      banners.push(
        <div className="cc-banner cc-banner-ghost cc-banner-proposal-preview" key="proposal-preview" role="status">
          <IconEye size={14} />
          <span>{proposalPreviewBanner(proposalPreview)}</span>
          <button type="button" className="cc-btn cc-btn-sm cc-btn-primary" onClick={() => panelApi.openProposals('proposals')}>
            查看提议
          </button>
          <button type="button" className="cc-btn cc-btn-sm" onClick={() => setProposalPreviewId(null)}>
            退出预览
          </button>
        </div>,
      )
    }
  }

  /* ------------------------------ states ------------------------------- */

  const renderBoardState = () => {
    if (state.phase === 'error') {
      return (
        <div className="cc-state">
          <EmptyState
            icon={<IconAlert size={28} />}
            title="无法加载协作画板"
            description={state.error?.message ?? '请检查工作区与插件服务是否就绪。'}
            action={
              <div className="cc-state-actions">
                <button type="button" className="cc-btn cc-btn-primary" onClick={retryAll}>
                  <IconRefresh size={14} />
                  重试
                </button>
              </div>
            }
          />
        </div>
      )
    }
    if (state.phase === 'ready' && state.boards.length === 0) {
      return (
        <div className="cc-state">
          <EmptyState
            icon={<CanvasIcon size={32} />}
            title="还没有协作画板"
            description="创建一张画板开始协作。画板保存在工作区的 .dsh-canvas/workflows/ 下，节点可来自任意 Markdown 文件。"
            action={
              <div className="cc-state-actions">
                <button type="button" className="cc-btn cc-btn-primary" onClick={openCreate}>
                  <IconPlus size={14} />
                  新建画板
                </button>
                <button type="button" className="cc-btn" onClick={retryAll}>
                  <IconRefresh size={14} />
                  重新加载
                </button>
              </div>
            }
          />
        </div>
      )
    }
    if (state.phase === 'ready' && state.boards.length > 0) {
      return (
        <div className="cc-state">
          <EmptyState
            icon={<CanvasIcon size={32} />}
            title="选择一个画板"
            description="从上方标签切换画板，或新建一个开始协作。"
            action={
              <div className="cc-state-actions">
                <button
                  type="button"
                  className="cc-btn cc-btn-primary"
                  onClick={() => {
                    const next = state.boards.find((board) => !board.archived) ?? state.boards[0]
                    if (next) void store.selectBoard(next.id)
                  }}
                >
                  打开画板
                </button>
                <button type="button" className="cc-btn" onClick={openCreate}>
                  <IconPlus size={14} />
                  新建画板
                </button>
              </div>
            }
          />
        </div>
      )
    }
    return (
      <div className="cc-state">
        <div className="cc-loading">
          <Spinner size={18} />
          <span>正在载入协作画板…</span>
        </div>
      </div>
    )
  }

  /* ------------------------------- render ------------------------------ */

  const gateRejectNode = gateRejectNodeId ? (snap?.nodes.find((item) => item.id === gateRejectNodeId) ?? null) : null

  return (
    <div className="cc-root cc-panel" data-session-id={sessionId} data-cc-theme={themeMode}>
      <CanvasTopbar
        boards={boards}
        activeBoardId={activeBoardId}
        activeBoard={activeBoard}
        snap={snap}
        progress={progress}
        attention={attention}
        phases={phases}
        sessions={state.sessions}
        viewMode={viewMode}
        lens={state.lens}
        showThumbs={state.showThumbs}
        connection={state.connection}
        syncing={state.syncing}
        syncError={state.syncError ? state.syncError.message || '同步失败' : null}
        statusFilter={statusFilter}
        filterCounts={filterCountMap}
        defaultProposalsTab={defaultProposalsTab}
        searchOpen={searchOpen}
        activityOpen={activityOpen}
        proposalsOpen={Boolean(proposalsOpen)}
        recentUnread={unreadIds.length}
        recentFocused={recentFocused}
        exportBusy={exportBusy}
        onSwitchView={switchView}
        onSetLens={(nextLens) => store.setLens(nextLens)}
        onToggleThumbs={() => store.setShowThumbs(!state.showThumbs)}
        onTogglePaused={togglePaused}
        onRefresh={retryAll}
        onOpenSettings={() => setSettingsOpen(true)}
        onUndo={() => void store.undoRedo('undo')}
        onRedo={() => void store.undoRedo('redo')}
        onOpenSearch={openSearch}
        onOpenCommand={openCommandPalette}
        onToggleActivity={toggleActivity}
        onSetStatusFilter={applyStatusFilter}
        onFocusPhase={(groupId) => phaseFocusRef.current?.(groupId)}
        onSelectBoard={(targetBoardId) => void store.selectBoard(targetBoardId)}
        onCreateBoard={openCreate}
        onRenameBoard={(board) => setRenameBoardId(board.id)}
        onTogglePin={togglePin}
        onToggleArchive={toggleArchive}
        onDeleteBoard={askDeleteBoard}
        onOpenProposals={(tab) => panelApi.openProposals(tab)}
        onOpenPreview={(previewId) => panelApi.openPreviewReview(previewId)}
        onLocateNode={locateNodeFromTopbar}
        onFocusRecent={focusRecentChanges}
        onMarkRecentRead={markRecentRead}
        onExportBoard={() => void runExportBoard()}
      />

      {searchOpen ? (
        <div className="cc-search-pop" role="dialog" aria-label="快速定位面板" onMouseDown={(event) => event.stopPropagation()}>
          <div className="cc-search-box">
            <IconSearch size={14} className="cc-search-icon" />
            <input
              ref={searchInputRef}
              className="cc-search-input"
              type="search"
              value={searchQuery}
              placeholder="搜索节点标题、标签、ID、负责人或便签正文…"
              aria-label="快速定位搜索"
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => {
                setSearchQuery(event.target.value)
                setSearchIndex(0)
              }}
              onKeyDown={handleSearchKeyDown}
            />
            {searchQuery ? (
              <button
                type="button"
                className="cc-search-clear"
                aria-label="清空搜索"
                title="清空"
                onClick={() => {
                  setSearchQuery('')
                  setSearchIndex(0)
                  searchInputRef.current?.focus()
                }}
              >
                <IconX size={12} />
              </button>
            ) : null}
            <kbd className="cc-search-kbd">Esc</kbd>
          </div>
          <div className="cc-search-results" role="listbox" aria-label="定位结果">
            {searchQuery.trim() === '' ? (
              <div className="cc-search-state">
                输入关键词并回车，平滑居中并短暂高亮目标；支持标题、标签、ID、负责人、摘要与便签正文（模糊匹配）。
              </div>
            ) : searchHits.length === 0 ? (
              <div className="cc-search-state">没有匹配的节点或便签</div>
            ) : (
              searchHits.map((hit, index) => (
                <button
                  key={`${hit.kind}-${hit.id}`}
                  type="button"
                  role="option"
                  aria-selected={index === searchIndex}
                  className={cn('cc-search-hit', index === searchIndex && 'cc-search-hit-active')}
                  onMouseEnter={() => setSearchIndex(index)}
                  onClick={() => selectSearchHit(hit)}
                >
                  <span className={cn('cc-search-hit-kind', hit.kind === 'sticky' && 'cc-search-hit-kind-sticky')}>
                    {hit.kind === 'sticky' ? '便签' : '节点'}
                  </span>
                  <span className="cc-search-hit-main">
                    <span className="cc-search-hit-title">{hit.title}</span>
                    {hit.snippet ? <span className="cc-search-hit-snippet">{hit.snippet}</span> : null}
                  </span>
                  <span className="cc-search-hit-field">{SEARCH_FIELD_LABELS[hit.field] ?? hit.field}</span>
                </button>
              ))
            )}
          </div>
        </div>
      ) : null}

      {activityOpen ? (
        <div className="cc-activity-pop" role="dialog" aria-label="协作动态" onMouseDown={(event) => event.stopPropagation()}>
          <div className="cc-activity-head">
            <span className="cc-activity-title">
              <IconActivity size={13} />
              最近动态
            </span>
            <button
              type="button"
              className="cc-activity-close"
              aria-label="关闭动态"
              title="关闭"
              onClick={() => setActivityOpen(false)}
            >
              <IconX size={12} />
            </button>
          </div>
          <div className="cc-activity-list">
            {activityLoading && activityEntries.length === 0 ? (
              <div className="cc-activity-state">
                <Spinner size={13} />
                <span>正在载入动态…</span>
              </div>
            ) : activityError ? (
              <div className="cc-activity-state cc-activity-error" role="alert">
                {activityError}
              </div>
            ) : activityEntries.length === 0 ? (
              <div className="cc-activity-state">还没有协作变更或批注</div>
            ) : (
              activityEntries.map((entry) => {
                const target = activityNodeTarget(entry)
                return (
                  <button
                    key={entry.id}
                    type="button"
                    className={cn(
                      'cc-activity-item',
                      entry.kind === 'note' && 'cc-activity-note',
                      entry.source === 'automation' && 'cc-activity-automation',
                      !target && 'cc-activity-static',
                    )}
                    title={target ? '点击定位到对应节点' : '画板级变更'}
                    onClick={() => locateActivity(entry)}
                  >
                    <span className="cc-activity-meta">
                      <span className="cc-activity-actor">
                        {entry.actor.session_title || activityActorLabel(entry.actor, state.sessions)}
                      </span>
                      <span className="cc-activity-time">{formatActivityTime(entry.ts)}</span>
                    </span>
                    <span className="cc-activity-summary">{entry.summary}</span>
                  </button>
                )
              })
            )}
          </div>
        </div>
      ) : null}

      {banners.length > 0 ? <div className="cc-banners">{banners}</div> : null}

      {snap ? (
        <div className="cc-canvas-area">
          {/* Stage 3.1 — 协同待办条: floats over the canvas, hidden while a
              drawer / sheet / command palette would collide with it. */}
          {catchUpItems.length > 0 && !drawerNodeId && !proposalsOpen && !previewSheet && !commandOpen ? (
            <CatchUpBar
              boardId={activeBoardKey ?? snap.board.id}
              items={catchUpItems}
              currentId={catchUpActiveId}
              onSelect={selectCatchUpItem}
              onNavigate={navigateCatchUp}
              onApprove={approveCatchUpGate}
              onReject={openGateReject}
              onMarkAllRead={markRecentRead}
            />
          ) : null}

          <ErrorBoundary title={viewMode === 'list' ? '清单视图渲染出错' : '画布渲染出错'}>
            {viewMode === 'list' ? (
              <CanvasListView
                snapshot={snap}
                filterMatch={filterMatch}
                query={searchQuery}
                sessions={state.sessions}
                onOpenNode={(nodeId) => setDrawerNodeId(nodeId)}
                onLocateNode={locateFromList}
                onGateDecision={gateDecisionFromList}
                onQuickStatus={quickStatusFromList}
                onAssignNode={assignNodeFromList}
                onCreateNode={createNodeFromList}
                onSetOwner={setOwnerFromList}
                onClearQuery={() => {
                  setSearchQuery('')
                  setSearchIndex(0)
                }}
              />
            ) : (
              <React.Suspense
                fallback={
                  <div className="cc-canvas-loading">
                    <Spinner size={18} />
                    <span>正在载入画布…</span>
                  </div>
                }
              >
                <LazyCanvasBoard
                  store={store}
                  state={state}
                  sessionId={sessionId}
                  panel={panelApi}
                  ghostPreview={ghostPreview}
                  proposalPreview={proposalPreview}
                  overlayOpen={Boolean(drawerNodeId || proposalsOpen || previewSheet || commandOpen)}
                  phaseFocusRef={phaseFocusRef}
                  focusNodeRef={focusNodeRef}
                  filterMatch={filterMatch}
                  unreadNodeIds={unreadIdSet}
                  unreadLabels={unreadLabels}
                  onNodeVisited={markNodeVisited}
                />
              </React.Suspense>
            )}
          </ErrorBoundary>

          {commandOpen ? (
            <CommandPalette
              open
              snapshot={snap}
              boards={state.boards}
              activeBoardId={activeBoardId}
              viewMode={viewMode}
              unreadCount={unreadIds.length}
              runningCount={runningFilterMatch.nodeIds.size}
              onClose={() => setCommandOpen(false)}
              onRun={runPaletteCommand}
            />
          ) : null}

          {drawerNodeId ? (
            <ErrorBoundary title="节点详情渲染出错">
              <NodeDrawer
                key={drawerNodeId}
                store={store}
                snapshot={snap}
                sessions={state.sessions}
                boards={state.boards}
                nodeId={drawerNodeId}
                onClose={() => setDrawerNodeId(null)}
                onEditAssign={(refs, options) => panelApi.openAssign(refs, options)}
                onEditSvg={(output) => (drawerNodeId ? openSvgEditor(drawerNodeId, output) : undefined)}
                onInsertReference={(refs) => panelApi.insertReference(refs)}
                onOpenSession={(targetSessionId) => panelApi.openSession(targetSessionId)}
                onOpenPreview={(previewId) => panelApi.openPreviewReview(previewId)}
                onOpenProposals={() => panelApi.openProposals('proposals')}
                onSwitchBoard={(targetBoardId) => panelApi.switchBoard(targetBoardId)}
                onGateReject={(gateId) => setGateRejectNodeId(gateId)}
                onConfirm={(request) => panelApi.confirm(request)}
                onNotify={(text, kind) => panelApi.toast(text, kind)}
              />
            </ErrorBoundary>
          ) : null}

          {proposalsOpen ? (
            <ErrorBoundary title="提议面板渲染出错">
              <ProposalsPanel
                store={store}
                snapshot={snap}
                sessions={state.sessions}
                initialTab={proposalsOpen.tab}
                onClose={() => setProposalsOpen(null)}
                onOpenPreview={(previewId) => panelApi.openPreviewReview(previewId)}
                onOpenNode={(nodeId) => setDrawerNodeId(nodeId)}
                onConfirm={(request) => panelApi.confirm(request)}
                onPreviewProposal={activateProposalPreview}
                previewingProposalId={proposalPreview ? proposalPreviewId : null}
              />
            </ErrorBoundary>
          ) : null}

          {previewSheet ? (
            <ErrorBoundary title="预览审阅渲染出错">
              <PreviewReview
                store={store}
                snapshot={snap}
                sessions={state.sessions}
                previewId={previewSheet.previewId}
                onClose={() => setPreviewSheet(null)}
                onConfirm={(request) => panelApi.confirm(request)}
              />
            </ErrorBoundary>
          ) : null}
        </div>
      ) : (
        renderBoardState()
      )}

      {assignState && snap ? (
        <AssignPopover
          store={store}
          snapshot={snap}
          sessions={state.sessions}
          sessionId={sessionId}
          refs={assignState.refs}
          title={assignState.title}
          initialInstruction={assignState.instruction}
          targetNodeId={assignState.targetNodeId}
          onClose={() => setAssignState(null)}
          onToast={(text, kind) => pushToast(text, kind ?? 'info')}
        />
      ) : null}

      {createOpen ? (
        <CreateBoardModal
          store={store}
          boards={state.boards}
          onClose={() => setCreateOpen(false)}
          onCreated={() => setCreateOpen(false)}
        />
      ) : null}

      {renameTarget ? (
        <RenameBoardModal store={store} board={renameTarget} onClose={() => setRenameBoardId(null)} />
      ) : null}

      {linkPicker ? (
        <FilePickerModal
          title="链接已有 .md 为节点"
          subtitle="选择一个 Markdown 文件；原文件不会被移动，节点会通过 source 引用它。"
          files={linkPicker.files ?? []}
          loading={linkPicker.loading}
          error={linkPicker.error}
          multiple={false}
          confirmLabel="链接为节点"
          onRetry={() => loadLinkPickerFiles(store, setLinkPicker)}
          onClose={() => setLinkPicker(null)}
          onPick={pickLinkedFile}
        />
      ) : null}

      {confirmRequest ? <ConfirmDialog request={confirmRequest} onClose={() => setConfirmRequest(null)} /> : null}

      {gateRejectNode && snap ? (
        <GateRejectModal
          key={gateRejectNode.id}
          node={gateRejectNode}
          snapshot={snap}
          onClose={() => setGateRejectNodeId(null)}
          // Keep the loop-back re-activation explicit in the board ledger so
          // BRIEFING.md / canvas_read / session notifications all agree.
          onSubmit={(op) => store.patch([{ ...op, reopen_loop_back: op.reopen_loop_back ?? true }])}
          onToast={(text, kind) => pushToast(text, kind ?? 'info')}
        />
      ) : null}

      {svgEdit && snap ? (
        <SvgEditorModal
          target={svgEdit}
          onClose={() => setSvgEdit(null)}
          onToast={(text, kind) => pushToast(text, kind ?? 'info')}
          onSaved={() => {
            void store.refreshSnapshot()
          }}
          onSendToAi={sendSvgToAi}
        />
      ) : null}

      {settingsOpen && snap ? (
        <CollabSettingsModal
          store={store}
          snapshot={snap}
          sessionId={sessionId}
          workspaceKey={state.workspaceKey ?? snap.workspaceKey}
          onClose={() => setSettingsOpen(false)}
        />
      ) : null}

      <Toasts />
    </div>
  )
}
