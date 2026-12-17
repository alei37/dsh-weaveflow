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
  IconAt,
  IconCanvas,
  IconChevronDown,
  IconEye,
  IconEyeOff,
  IconFilter,
  IconInfo,
  IconList,
  IconMessage,
  IconMore,
  IconPause,
  IconPencil,
  IconPin,
  IconPlay,
  IconPlus,
  IconProposals,
  IconRefresh,
  IconRedo,
  IconSearch,
  IconSettings,
  IconTrash,
  IconUndo,
  IconUser,
  IconX,
} from './icons'
import { attachStore, useCanvasStore, type Lens } from './store'
import { computePhases } from './phases'
import { useThemeMode } from './theme'
import { composeLocalReferenceText } from './refs'
import { insertIntoComposer, openSessionInHost } from './dsh'
import { getActivity } from './api'
import {
  STATUS_FILTERS,
  activityActorLabel,
  activityNodeTarget,
  boardProgress,
  filterCounts,
  formatActivityTime,
  searchBoard,
  statusFilterMatch,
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
import { basename, cn, copyText, isEditableTarget } from './util'
import { shortId } from './ids'
import { buildProposalPreview, proposalPreviewBanner } from './proposal-preview'
import { canQuickSetStatus, quickStatusPatch, quickStatusToast } from './status-actions'
import type { CanvasPanelApi, ProposalsTab } from './types'
import type { CanvasStore } from './store'

// The canvas (React Flow + ELK) is loaded on demand so the tab and header button
// stay light and module-scope initialization of the graph library is deferred.
const LazyCanvasBoard = React.lazy(() =>
  import('./CanvasBoard').then((module) => ({ default: module.CanvasBoard })),
)

export interface CanvasPanelProps {
  sessionId: string
  boardId?: string | null
}

const LENS_OPTIONS: Array<{ id: Lens; label: string; icon: React.ReactNode; title: string }> = [
  { id: 'status', label: '状态', icon: <IconInfo size={13} />, title: '按节点状态着色' },
  { id: 'owner', label: '负责人', icon: <IconUser size={13} />, title: '按负责人着色' },
  { id: 'review', label: '评审', icon: <IconMessage size={13} />, title: '突出评审结论、批注与告警' },
]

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
  const [createOpen, setCreateOpen] = useState(false)
  const [renameBoardId, setRenameBoardId] = useState<string | null>(null)
  const [linkPicker, setLinkPicker] = useState<LinkPickerState | null>(null)
  const [boardMenuId, setBoardMenuId] = useState<string | null>(null)
  const [boardMenuOpen, setBoardMenuOpen] = useState(false)
  const [topMenuOpen, setTopMenuOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [recoveredDismissed, setRecoveredDismissed] = useState(false)
  const themeMode = useThemeMode()
  const phaseFocusRef = useRef<((groupId: string) => void) | null>(null)
  const focusNodeRef = useRef<CanvasFocusHandler | null>(null)
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [viewMode, setViewMode] = useState<'canvas' | 'list'>('canvas')
  const [filterMenuOpen, setFilterMenuOpen] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchIndex, setSearchIndex] = useState(0)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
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
  const filterMatch = useMemo(() => statusFilterMatch(snap, statusFilter), [snap, statusFilter])
  const filterCountMap = useMemo(() => filterCounts(snap), [snap])
  const activeFilterMeta = STATUS_FILTERS.find((filter) => filter.id === statusFilter) ?? STATUS_FILTERS[0]!
  const searchHits = useMemo(
    () => (searchOpen ? searchBoard(snap, searchQuery, { limit: 12 }) : []),
    [searchOpen, snap, searchQuery],
  )
  const [activePhaseId, setActivePhaseId] = useState<string | null>(null)

  useEffect(() => {
    setActivePhaseId((prev) => (prev && phases.some((phase) => phase.id === prev) ? prev : (phases[0]?.id ?? null)))
  }, [phases])

  /* ------------------------------- overlays ---------------------------- */

  useEffect(() => {
    setDrawerNodeId(null)
    setProposalsOpen(null)
    setPreviewSheet(null)
    setGhostPreviewId(null)
    setProposalPreviewId(null)
    setAssignState(null)
    setBoardMenuId(null)
    setBoardMenuOpen(false)
    setTopMenuOpen(false)
    setSettingsOpen(false)
    setRecoveredDismissed(false)
    setSearchOpen(false)
    setSearchQuery('')
    setSearchIndex(0)
    setActivityOpen(false)
    setActivityEntries([])
    setActivityError(null)
    setActivityLoading(false)
    setFilterMenuOpen(false)
    setStatusFilter('all')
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
    setBoardMenuOpen(false)
    setTopMenuOpen(false)
    setActivityOpen(false)
    setFilterMenuOpen(false)
    setSearchOpen(true)
    setSearchIndex(0)
  }, [])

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
    setFilterMenuOpen(false)
    setBoardMenuOpen(false)
    setTopMenuOpen(false)
  }, [])

  const locateFromList = useCallback((nodeId: string) => {
    setViewMode('canvas')
    window.setTimeout(() => focusNodeRef.current?.({ kind: 'node', id: nodeId }), 90)
  }, [])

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
      setConfirmRequest({
        title: `驳回审批门「${node.title || nodeId}」？`,
        message: '驳回将记录审批结论并通知相关会话。',
        confirmLabel: '驳回',
        danger: true,
        run: async () => {
          await store.patch([{ op: 'gate_decision', node_id: nodeId, decision: 'reject' }])
        },
      })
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
        if (searchOpen) {
          setSearchOpen(false)
          return
        }
        if (activityOpen) {
          setActivityOpen(false)
          return
        }
        if (filterMenuOpen) {
          setFilterMenuOpen(false)
          return
        }
        if (hasOpenModal()) return
        if (topMenuOpen) {
          setTopMenuOpen(false)
          return
        }
        if (boardMenuOpen || boardMenuId) {
          setBoardMenuOpen(false)
          setBoardMenuId(null)
          return
        }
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
        event.preventDefault()
        openSearch()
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
  }, [store, boardMenuId, boardMenuOpen, topMenuOpen, drawerNodeId, searchOpen, activityOpen, filterMenuOpen, openSearch])

  /* ------------------------ board menu click-away ----------------------- */

  useEffect(() => {
    if (!boardMenuId && !boardMenuOpen && !topMenuOpen && !activityOpen && !searchOpen && !filterMenuOpen) return
    const onDown = (event: MouseEvent) => {
      const target = event.target as Element | null
      const closest = (selector: string): boolean =>
        Boolean(target && typeof target.closest === 'function' && target.closest(selector))
      if (boardMenuOpen && !closest('.cc-board-menu') && !closest('.cc-board-select')) setBoardMenuOpen(false)
      if (topMenuOpen && !closest('.cc-topbar-menu') && !closest('.cc-top-more')) setTopMenuOpen(false)
      if (boardMenuId && !closest('.cc-board-option-menu')) setBoardMenuId(null)
      if (activityOpen && !closest('.cc-activity-pop') && !closest('.cc-activity-btn')) setActivityOpen(false)
      if (searchOpen && !closest('.cc-search-pop') && !closest('.cc-search-btn')) setSearchOpen(false)
      if (filterMenuOpen && !closest('.cc-filter-pop') && !closest('.cc-filter-btn')) setFilterMenuOpen(false)
    }
    document.addEventListener('mousedown', onDown, true)
    return () => document.removeEventListener('mousedown', onDown, true)
  }, [boardMenuId, boardMenuOpen, topMenuOpen, activityOpen, searchOpen, filterMenuOpen])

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
    setBoardMenuId(null)
    void store.updateBoardMeta(board.id, { pinned: !board.pinned })
  }

  const toggleArchive = (board: BoardListing) => {
    setBoardMenuId(null)
    void store.updateBoardMeta(board.id, { archived: !board.archived })
  }

  const askDeleteBoard = (board: BoardListing) => {
    setBoardMenuId(null)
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

  const pendingProposalCount = snap
    ? (snap.proposals ?? []).filter((proposal) => proposal.board_id === snap.board.id && proposal.status === 'pending').length
    : 0
  const pendingPreviewCount = snap
    ? (snap.previews ?? []).filter((preview) => preview.board_id === snap.board.id && preview.status === 'pending').length
    : 0
  const alertCount = snap ? (snap.alerts ?? []).length : 0
  const pendingTotal = pendingProposalCount + pendingPreviewCount + alertCount
  const defaultProposalsTab: ProposalsTab =
    pendingProposalCount > 0 ? 'proposals' : pendingPreviewCount > 0 ? 'previews' : alertCount > 0 ? 'alerts' : 'proposals'
  const connectionLabel =
    state.connection === 'online'
      ? '实时同步'
      : state.connection === 'connecting'
        ? '连接中…'
        : state.connection === 'reconnecting'
          ? '重连中…'
          : '离线'
  const connectionTitle =
    state.connection === 'online'
      ? '已通过 SSE 与画板服务保持实时同步'
      : state.connection === 'reconnecting'
        ? '实时连接断开，正在自动重连…'
        : state.connection === 'connecting'
          ? '正在建立实时连接…'
          : '尚未连接实时通道'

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

  return (
    <div className="cc-root cc-panel" data-session-id={sessionId} data-cc-theme={themeMode}>
      <header className="cc-topbar" aria-label="画布顶栏">
        <div className="cc-topbar-left">
          <div className="cc-board-switch">
            <button
              type="button"
              className="cc-board-select"
              aria-haspopup="menu"
              aria-expanded={boardMenuOpen}
              title="切换画板"
              onClick={() => {
                setBoardMenuId(null)
                setTopMenuOpen(false)
                setBoardMenuOpen((open) => !open)
              }}
            >
              {activeBoard?.pinned ? (
                <IconPin size={12} className="cc-board-select-pin" />
              ) : (
                <CanvasIcon size={14} className="cc-board-select-icon" />
              )}
              <span className="cc-board-select-title">{activeBoard?.title || activeBoardId || '未选择画板'}</span>
              {activeBoard ? (
                <span className="cc-board-select-count">
                  {activeBoard.done_count}/{activeBoard.node_count}
                </span>
              ) : null}
              <IconChevronDown size={13} className="cc-board-select-caret" />
            </button>
            {boardMenuOpen ? (
              <div
                className="cc-board-menu"
                role="menu"
                aria-label="画板列表"
                onMouseDown={(event) => event.stopPropagation()}
              >
                {boards.length === 0 ? <div className="cc-board-menu-empty">还没有画板</div> : null}
                {boards.map((board) => {
                  const active = board.id === activeBoardId
                  return (
                    <div className={cn('cc-board-option', active && 'cc-board-option-active')} key={board.id}>
                      <button
                        type="button"
                        role="menuitemradio"
                        aria-checked={active}
                        className="cc-board-option-main"
                        onClick={() => {
                          setBoardMenuOpen(false)
                          setBoardMenuId(null)
                          if (!active) void store.selectBoard(board.id)
                        }}
                        title={`${board.title || board.id} · ${board.node_count} 个节点${board.archived ? ' · 已归档' : ''}${board.paused ? ' · 已暂停' : ''}`}
                      >
                        {board.pinned ? <IconPin size={12} className="cc-board-option-pin" /> : null}
                        <span className="cc-board-option-title">{board.title || board.id}</span>
                        {board.error ? <IconAlert size={12} className="cc-board-option-warn" /> : null}
                        {board.archived ? <span className="cc-board-option-meta">归档</span> : null}
                        {board.paused ? <span className="cc-board-option-meta">暂停</span> : null}
                        <span className="cc-board-option-meta">
                          {board.done_count}/{board.node_count}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="cc-board-option-more"
                        aria-label={`${board.title || board.id} 的画板操作`}
                        title="画板操作"
                        aria-haspopup="menu"
                        aria-expanded={boardMenuId === board.id}
                        onClick={(event) => {
                          event.stopPropagation()
                          setBoardMenuId((prev) => (prev === board.id ? null : board.id))
                        }}
                      >
                        <IconMore size={13} />
                      </button>
                      {boardMenuId === board.id ? (
                        <div
                          className="cc-board-option-menu cc-boardtab-menu"
                          role="menu"
                          onMouseDown={(event) => event.stopPropagation()}
                        >
                          <button
                            type="button"
                            role="menuitem"
                            className="cc-context-item"
                            onClick={() => {
                              setBoardMenuId(null)
                              setBoardMenuOpen(false)
                              setRenameBoardId(board.id)
                            }}
                          >
                            <IconPencil size={13} />
                            重命名
                          </button>
                          <button
                            type="button"
                            role="menuitem"
                            className="cc-context-item"
                            onClick={() => {
                              setBoardMenuOpen(false)
                              togglePin(board)
                            }}
                          >
                            <IconPin size={13} />
                            {board.pinned ? '取消置顶' : '置顶画板'}
                          </button>
                          <button
                            type="button"
                            role="menuitem"
                            className="cc-context-item"
                            onClick={() => {
                              setBoardMenuOpen(false)
                              toggleArchive(board)
                            }}
                          >
                            <IconEyeOff size={13} />
                            {board.archived ? '取消归档' : '归档画板'}
                          </button>
                          <div className="cc-context-sep" />
                          <button
                            type="button"
                            role="menuitem"
                            className="cc-context-item cc-context-danger"
                            onClick={() => {
                              setBoardMenuOpen(false)
                              askDeleteBoard(board)
                            }}
                          >
                            <IconTrash size={13} />
                            删除画板
                          </button>
                        </div>
                      ) : null}
                    </div>
                  )
                })}
                <div className="cc-board-menu-foot">
                  <button
                    type="button"
                    className="cc-board-menu-new"
                    onClick={() => {
                      setBoardMenuOpen(false)
                      openCreate()
                    }}
                  >
                    <IconPlus size={13} />
                    新建画板
                  </button>
                </div>
              </div>
            ) : null}
          </div>

          {snap ? (
            <span
              className="cc-top-progress"
              title={`完成 ${progress.done}/${progress.total} · 待开始 ${progress.counts.pending} · 可执行 ${progress.counts.ready} · 进行中 ${progress.counts.running} · 待审批 ${progress.counts.waiting_review} · 阻塞 ${progress.counts.blocked} · 失败 ${progress.counts.failed}`}
              aria-label={`画板进度：完成 ${progress.done} / ${progress.total}`}
            >
              <span className="cc-top-progress-track" aria-hidden="true">
                <span className="cc-top-progress-bar" style={{ width: `${progress.percent}%` }} />
              </span>
              <span className="cc-top-progress-text">
                {progress.done}/{progress.total}
              </span>
            </span>
          ) : null}

          {phases.length > 0 ? (
            <nav className="cc-phase-strip" aria-label="阶段快速跳转">
              {phases.map((phase) => (
                <button
                  key={phase.id}
                  type="button"
                  className={cn(
                    'cc-phase-chip',
                    `cc-lane-${phase.lane}`,
                    activePhaseId === phase.id && 'cc-phase-chip-active',
                  )}
                  onClick={() => {
                    setActivePhaseId(phase.id)
                    phaseFocusRef.current?.(phase.id)
                  }}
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
          ) : null}

          <div className="cc-top-filters" role="group" aria-label="状态与告警筛选">
            {STATUS_FILTERS.map((filter) => {
              const active = statusFilter === filter.id
              return (
                <button
                  key={filter.id}
                  type="button"
                  className={cn('cc-top-filter', `cc-filter-tone-${filter.id}`, active && 'cc-top-filter-active')}
                  aria-pressed={active}
                  disabled={!snap}
                  title={filter.title}
                  onClick={() => setStatusFilter(filter.id)}
                >
                  {filter.label}
                </button>
              )
            })}
          </div>
          <button
            type="button"
            className={cn(
              'cc-filter-btn',
              statusFilter !== 'all' && 'cc-filter-btn-active',
              filterMenuOpen && 'cc-filter-btn-open',
            )}
            disabled={!snap}
            aria-haspopup="dialog"
            aria-expanded={filterMenuOpen}
            aria-label={`筛选：${activeFilterMeta.label}`}
            title="按状态与告警筛选"
            onClick={() => {
              setFilterMenuOpen((open) => !open)
              setSearchOpen(false)
              setActivityOpen(false)
            }}
          >
            <IconFilter size={14} />
            <span className="cc-filter-btn-label">{statusFilter === 'all' ? '筛选' : activeFilterMeta.label}</span>
            {filterMatch.active ? (
              <span className="cc-filter-badge" aria-label={`${filterMatch.nodeIds.size} 个匹配节点`}>
                {filterMatch.nodeIds.size}
              </span>
            ) : null}
          </button>
        </div>

        {filterMenuOpen ? (
          <div
            className="cc-filter-pop"
            role="dialog"
            aria-label="状态与告警筛选"
            onMouseDown={(event) => event.stopPropagation()}
          >
            <div className="cc-filter-pop-head">
              <span>状态与告警筛选</span>
              <span className="cc-filter-pop-total">{snap?.nodes.length ?? 0} 节点</span>
            </div>
            {STATUS_FILTERS.map((filter) => {
              const active = statusFilter === filter.id
              return (
                <button
                  key={filter.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={active}
                  className={cn('cc-filter-option', active && 'cc-filter-option-active')}
                  title={filter.title}
                  onClick={() => {
                    setStatusFilter(filter.id)
                    setFilterMenuOpen(false)
                  }}
                >
                  <span className="cc-filter-option-label">{filter.label}</span>
                  <span className="cc-filter-option-count">{filterCountMap[filter.id]}</span>
                </button>
              )
            })}
          </div>
        ) : null}

        <div className="cc-topbar-right">
          <span
            className={cn('cc-connection', `cc-conn-${state.connection}`)}
            title={connectionTitle}
            role="status"
            aria-label={`实时连接：${connectionLabel}`}
          >
            <span className="cc-connection-dot" aria-hidden="true" />
            {state.syncing ? <Spinner size={11} /> : null}
            {state.syncError ? <IconAlert size={12} className="cc-sync-error" /> : null}
            <span className="cc-conn-label">{connectionLabel}</span>
          </span>

          <div className="cc-lens" role="tablist" aria-label="画板视角">
            {LENS_OPTIONS.map((option) => (
              <button
                key={option.id}
                type="button"
                role="tab"
                aria-selected={state.lens === option.id}
                className={cn('cc-lens-btn', state.lens === option.id && 'cc-lens-btn-active')}
                title={option.title}
                onClick={() => store.setLens(option.id)}
              >
                {option.icon}
                <span>{option.label}</span>
              </button>
            ))}
          </div>

          <div className="cc-view-toggle" role="tablist" aria-label="画布与清单视图切换">
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'canvas'}
              className={cn('cc-view-toggle-btn', viewMode === 'canvas' && 'cc-view-toggle-btn-active')}
              title="画布视图"
              onClick={() => switchView('canvas')}
            >
              <IconCanvas size={14} />
              <span>画布</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'list'}
              className={cn('cc-view-toggle-btn', viewMode === 'list' && 'cc-view-toggle-btn-active')}
              title="清单 / 概览视图（共享当前筛选与搜索）"
              onClick={() => switchView('list')}
            >
              <IconList size={14} />
              <span>清单</span>
            </button>
          </div>
          <button
            type="button"
            className={cn('cc-top-btn cc-top-icon', 'cc-search-btn', searchOpen && 'cc-top-btn-on')}
            disabled={!snap}
            aria-label="快速定位节点或便签"
            aria-haspopup="dialog"
            aria-expanded={searchOpen}
            title="快速定位（Ctrl/⌘ K 或 /）"
            onClick={() => {
              if (searchOpen) setSearchOpen(false)
              else openSearch()
            }}
          >
            <IconSearch size={15} />
          </button>
          <button
            type="button"
            className={cn('cc-top-btn', 'cc-activity-btn', activityOpen && 'cc-top-btn-on')}
            disabled={!snap}
            aria-label="查看协作动态"
            aria-haspopup="dialog"
            aria-expanded={activityOpen}
            title="最近的变更与批注（点击定位节点）"
            onClick={() => {
              setBoardMenuOpen(false)
              setTopMenuOpen(false)
              setSearchOpen(false)
              setFilterMenuOpen(false)
              setActivityOpen((open) => !open)
            }}
          >
            <IconActivity size={15} />
            <span className="cc-top-label">动态</span>
          </button>

          <span className="cc-top-sep" />
          <button
            type="button"
            className="cc-top-btn cc-top-icon"
            disabled={!snap}
            onClick={() => void store.undoRedo('undo')}
            title="撤销（Ctrl+Z）"
            aria-label="撤销"
          >
            <IconUndo size={15} />
          </button>
          <button
            type="button"
            className="cc-top-btn cc-top-icon"
            disabled={!snap}
            onClick={() => void store.undoRedo('redo')}
            title="重做（Ctrl+Shift+Z / Ctrl+Y）"
            aria-label="重做"
          >
            <IconRedo size={15} />
          </button>
          <button
            type="button"
            className={cn('cc-top-btn cc-top-pending', pendingTotal > 0 && 'cc-top-btn-on')}
            onClick={() => panelApi.openProposals(defaultProposalsTab)}
            title="待审提议 / 预览 / 告警"
          >
            <IconProposals size={15} />
            <span className="cc-top-label">待办</span>
            {pendingTotal > 0 ? <span className="cc-top-badge">{pendingTotal}</span> : null}
          </button>
          <span className="cc-top-more">
            <button
              type="button"
              className="cc-top-btn cc-top-icon"
              aria-label="更多画布操作"
              aria-haspopup="menu"
              aria-expanded={topMenuOpen}
              title="更多画布操作"
              onClick={() => {
                setBoardMenuOpen(false)
                setTopMenuOpen((open) => !open)
              }}
            >
              <IconMore size={16} />
            </button>
            {topMenuOpen ? (
              <div
                className="cc-topbar-menu"
                role="menu"
                onMouseDown={(event) => event.stopPropagation()}
              >
                <button
                  type="button"
                  role="menuitem"
                  className="cc-context-item"
                  onClick={() => {
                    setTopMenuOpen(false)
                    store.setShowThumbs(!state.showThumbs)
                  }}
                >
                  {state.showThumbs ? <IconEye size={15} /> : <IconEyeOff size={15} />}
                  {state.showThumbs ? '隐藏卡片缩略图' : '显示卡片缩略图'}
                </button>
                {snap ? (
                  <button
                    type="button"
                    role="menuitem"
                    className="cc-context-item"
                    onClick={() => {
                      setTopMenuOpen(false)
                      togglePaused()
                    }}
                  >
                    {snap.paused ? <IconPlay size={15} /> : <IconPause size={15} />}
                    {snap.paused ? '恢复自动流转' : '暂停自动流转'}
                  </button>
                ) : null}
                <button
                  type="button"
                  role="menuitem"
                  className="cc-context-item"
                  onClick={() => {
                    setTopMenuOpen(false)
                    retryAll()
                  }}
                >
                  <IconRefresh size={15} />
                  刷新画板与工作区
                </button>
                {snap ? (
                  <button
                    type="button"
                    role="menuitem"
                    className="cc-context-item"
                    onClick={() => {
                      setTopMenuOpen(false)
                      setBoardMenuOpen(false)
                      setSearchOpen(false)
                      setActivityOpen(false)
                      setFilterMenuOpen(false)
                      setSettingsOpen(true)
                    }}
                  >
                    <IconSettings size={15} />
                    协作设置 · 权限与自动化
                  </button>
                ) : null}
                <div className="cc-context-sep" />
                <div className="cc-topbar-status">
                  <span className={cn('cc-connection-dot', `cc-conn-${state.connection}`)} aria-hidden="true" />
                  实时连接：{connectionLabel}
                </div>
              </div>
            ) : null}
          </span>
        </div>
      </header>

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
          <ErrorBoundary title={viewMode === 'list' ? '清单视图渲染出错' : '画布渲染出错'}>
            {viewMode === 'list' ? (
              <CanvasListView
                snapshot={snap}
                filterMatch={filterMatch}
                query={searchQuery}
                onOpenNode={(nodeId) => setDrawerNodeId(nodeId)}
                onLocateNode={locateFromList}
                onGateDecision={gateDecisionFromList}
                onQuickStatus={quickStatusFromList}
                onAssignNode={assignNodeFromList}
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
                  overlayOpen={Boolean(drawerNodeId || proposalsOpen || previewSheet)}
                  phaseFocusRef={phaseFocusRef}
                  focusNodeRef={focusNodeRef}
                  filterMatch={filterMatch}
                />
              </React.Suspense>
            )}
          </ErrorBoundary>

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
