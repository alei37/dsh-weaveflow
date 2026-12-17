/**
 * Right-side node drawer: rendered/raw/editable content, raw line selection
 * for precise references, output gallery + lightbox, notes & review, node
 * proposals, and issues/alerts.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  assetUrl,
  kindLabel,
  NODE_STATUSES,
  statusLabel,
  type BoardListing,
  type BoardSnapshot,
  type CanvasOp,
  type Directive,
  type NodeDetail,
  type NodeSummary,
  type NoteEntry,
  type OutputArtifact,
  type ReferenceSpec,
  type SessionInfo,
} from '@dsh-weaveflow/core/protocol'
import { CAPABILITY_LABELS, nodeToken } from './refs'
import { Markdown } from './markdown'
import {
  EmptyState,
  Modal,
  SafeImage,
  Spinner,
  useModalEscape,
} from './ui'
import {
  IconAlert,
  IconArtifact,
  IconAt,
  IconCheck,
  IconClose,
  IconCompare,
  IconCopy,
  IconExternal,
  IconFile,
  IconInfo,
  IconJump,
  IconLink,
  IconLock,
  IconMessage,
  IconPencil,
  IconPin,
  IconPlus,
  IconProposals,
  IconQuote,
  IconRefresh,
  IconTrash,
  IconUnlock,
  IconX,
  KindGlyph,
} from './icons'
import { shortId } from './ids'
import { basename, cn, copyText, errorMessage, formatRelativeTime, ownerColor, ownerLabel } from './util'
import type { CanvasStore } from './store'
import type { ToastKind } from './toast'

type DrawerTab = 'content' | 'gallery' | 'notes' | 'proposals' | 'issues'

const IMAGE_PATH_RE = /\.(png|jpe?g|webp|gif|avif|svg|bmp)$/i

export function isImagePath(path: string): boolean {
  return IMAGE_PATH_RE.test(path.split('?')[0] ?? path)
}

export function isSvgPath(path: string): boolean {
  return /\.svg$/i.test(path.split('?')[0] ?? path)
}

const NOTE_KIND_LABELS: Record<string, string> = {
  comment: '批注',
  qc: '质检',
  instruction: '指令',
  review: '评审',
}

const VERDICT_LABELS: Record<string, string> = {
  pass: '通过',
  fail: '驳回',
  info: '评审',
}

function noteAuthor(author: NoteEntry['author']): string {
  if (author.kind === 'human') return author.name || '人工'
  if (author.kind === 'session') {
    if (author.role) return `角色 ${author.role}`
    return author.name || (author.session_id ? `会话 ${shortId(author.session_id)}` : '会话')
  }
  return author.name || '系统'
}

function gateModeLabel(mode?: string): string {
  if (!mode || mode === 'human') return '人工审批'
  if (mode.startsWith('role:')) return `@${mode.slice(5)} 审批`
  return mode
}

export interface LightboxImage {
  src: string
  label: string
  output?: OutputArtifact
}

interface LightboxProps {
  images: LightboxImage[]
  index: number
  onIndex: (index: number) => void
  onClose: () => void
  onPin?: (output: OutputArtifact) => void
  onReference?: (output: OutputArtifact) => void
  onEditSvg?: (output: OutputArtifact) => void
}

export function Lightbox({ images, index, onIndex, onClose, onPin, onReference, onEditSvg }: LightboxProps) {
  useModalEscape(onClose, true)
  const safeIndex = Math.max(0, Math.min(index, images.length - 1))
  const current = images[safeIndex]

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'ArrowLeft') {
        event.preventDefault()
        onIndex((safeIndex - 1 + images.length) % images.length)
      } else if (event.key === 'ArrowRight') {
        event.preventDefault()
        onIndex((safeIndex + 1) % images.length)
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [images.length, onIndex, safeIndex])

  if (!current) return null
  return (
    <div
      className="cc-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label="图片查看器"
      onMouseDown={(event) => {
        event.stopPropagation()
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div className="cc-lightbox-top">
        <div className="cc-lightbox-caption">
          <span className="cc-lightbox-title">{current.label}</span>
          {images.length > 1 ? <span className="cc-lightbox-counter">{safeIndex + 1} / {images.length}</span> : null}
        </div>
        <div className="cc-lightbox-actions">
          {current.output && onPin && !current.output.pinned ? (
            <button
              type="button"
              className="cc-btn cc-btn-sm cc-lightbox-btn"
              onClick={() => onPin(current.output!)}
              title="把这个产出图设为卡片封面"
            >
              <IconPin size={13} />
              设为封面
            </button>
          ) : null}
          {current.output && onReference ? (
            <button
              type="button"
              className="cc-btn cc-btn-sm cc-lightbox-btn"
              onClick={() => onReference(current.output!)}
              title="引用这张图（@node:<id>#img:<output_id>）"
            >
              <IconQuote size={13} />
              引用此图
            </button>
          ) : null}
          {current.output && onEditSvg && isSvgPath(current.output.path) ? (
            <button
              type="button"
              className="cc-btn cc-btn-sm cc-lightbox-btn cc-svg-open-btn"
              onClick={() => onEditSvg(current.output!)}
              title="在 SVG 图件工作台中编辑此文件"
            >
              <IconPencil size={13} />
              编辑 SVG
            </button>
          ) : null}
          <button type="button" className="cc-icon-btn cc-lightbox-close" onClick={onClose} aria-label="关闭">
            <IconClose size={18} />
          </button>
        </div>
      </div>
      <div className="cc-lightbox-stage" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}>
        <button
          type="button"
          className="cc-lightbox-nav cc-lightbox-prev"
          onClick={() => onIndex((safeIndex - 1 + images.length) % images.length)}
          disabled={images.length < 2}
          aria-label="上一张"
        >
          ‹
        </button>
        <SafeImage src={current.src} alt={current.label} className="cc-lightbox-img" loading="eager" fallbackLabel={current.label} />
        <button
          type="button"
          className="cc-lightbox-nav cc-lightbox-next"
          onClick={() => onIndex((safeIndex + 1) % images.length)}
          disabled={images.length < 2}
          aria-label="下一张"
        >
          ›
        </button>
      </div>
    </div>
  )
}

/* ----------------------------- Meta editor ----------------------------- */

interface MetaEditorProps {
  summary: NodeSummary
  detail: NodeDetail | null
  sessions: SessionInfo[]
  boards: BoardListing[]
  store: CanvasStore
  onDone: () => void
}

function MetaEditor({ summary, detail, sessions, boards, store, onDone }: MetaEditorProps) {
  const [title, setTitle] = useState(summary.title)
  const [status, setStatus] = useState(summary.status)
  const [summaryText, setSummaryText] = useState(summary.summary ?? '')
  const [tags, setTags] = useState((summary.tags ?? []).join(', '))
  const [ownerSession, setOwnerSession] = useState(summary.owner_session ?? '')
  const [ownerRole, setOwnerRole] = useState(summary.owner_role ?? '')
  const [gateMode, setGateMode] = useState(summary.gate_mode ?? '')
  const [targetBoard, setTargetBoard] = useState(summary.target_board ?? '')
  const [source, setSource] = useState(summary.source ?? '')
  const [saving, setSaving] = useState(false)

  const save = async () => {
    const patch: Record<string, unknown> = {}
    if (title.trim() && title.trim() !== summary.title) patch.title = title.trim()
    if (status !== summary.status) patch.status = status
    if (summaryText.trim() !== (summary.summary ?? '')) patch.summary = summaryText.trim()
    const nextTags = tags.split(/[,，\s]+/).map((t) => t.replace(/^#/, '').trim()).filter(Boolean)
    if (nextTags.join(',') !== (summary.tags ?? []).join(',')) patch.tags = nextTags
    const nextOwnerSession = ownerSession.trim() || null
    if (nextOwnerSession !== (summary.owner_session ?? null)) patch.owner_session = nextOwnerSession
    const nextOwnerRole = ownerRole.trim() || null
    if (nextOwnerRole !== (summary.owner_role ?? null)) patch.owner_role = nextOwnerRole
    if (summary.kind === 'gate') {
      const nextGate = gateMode.trim()
      if (nextGate && nextGate !== (summary.gate_mode ?? '')) patch.gate_mode = nextGate
    }
    if (summary.kind === 'board_link') {
      const nextTarget = targetBoard.trim()
      if (nextTarget && nextTarget !== (summary.target_board ?? '')) patch.target_board = nextTarget
    }
    const ops: CanvasOp[] = []
    if (Object.keys(patch).length > 0) {
      ops.push({ op: 'update_node', node_id: summary.id, patch: patch as Extract<CanvasOp, { op: 'update_node' }>['patch'] })
    }
    if (source.trim() && source.trim() !== summary.source) {
      ops.push({ op: 'relink_source', node_id: summary.id, source: source.trim() })
    }
    if (ops.length === 0) {
      onDone()
      return
    }
    setSaving(true)
    try {
      const result = await store.patch(ops, { successToast: '节点属性已保存' })
      if (result.ok) onDone()
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="cc-meta-editor" onMouseDown={(event) => event.stopPropagation()}>
      <div className="cc-meta-grid">
        <label className="cc-field cc-field-wide">
          <span className="cc-field-label">标题</span>
          <input className="cc-input" value={title} onChange={(event) => setTitle(event.target.value)} />
        </label>
        <label className="cc-field">
          <span className="cc-field-label">状态</span>
          <select className="cc-input cc-select" value={status} onChange={(event) => setStatus(event.target.value as NodeSummary['status'])}>
            {NODE_STATUSES.map((value) => (
              <option key={value} value={value}>
                {statusLabel(value)}
              </option>
            ))}
          </select>
        </label>
        <label className="cc-field">
          <span className="cc-field-label">标签（逗号分隔）</span>
          <input className="cc-input" value={tags} onChange={(event) => setTags(event.target.value)} placeholder="例如：聚合, 清洗" />
        </label>
        <label className="cc-field cc-field-wide">
          <span className="cc-field-label">摘要</span>
          <textarea className="cc-input cc-textarea" rows={2} value={summaryText} onChange={(event) => setSummaryText(event.target.value)} placeholder="显示在卡片上的一两行说明" />
        </label>
        <label className="cc-field">
          <span className="cc-field-label">负责会话</span>
          <input className="cc-input" list={`cc-owner-sessions-${summary.id}`} value={ownerSession} onChange={(event) => setOwnerSession(event.target.value)} placeholder="留空表示未分配" />
          <datalist id={`cc-owner-sessions-${summary.id}`}>
            {sessions.map((session) => (
              <option key={session.sessionId} value={session.sessionId}>
                {session.displayTitle || session.title || session.sessionId}
              </option>
            ))}
          </datalist>
        </label>
        <label className="cc-field">
          <span className="cc-field-label">负责角色</span>
          <input className="cc-input" value={ownerRole} onChange={(event) => setOwnerRole(event.target.value)} placeholder="例如：数据工程师" />
        </label>
        {summary.kind === 'gate' ? (
          <label className="cc-field">
            <span className="cc-field-label">审批模式</span>
            <input className="cc-input" value={gateMode} onChange={(event) => setGateMode(event.target.value)} placeholder="human 或 role:角色名" />
          </label>
        ) : null}
        {summary.kind === 'board_link' ? (
          <label className="cc-field">
            <span className="cc-field-label">子画板</span>
            <select className="cc-input cc-select" value={targetBoard} onChange={(event) => setTargetBoard(event.target.value)}>
              <option value="">（未设置）</option>
              {(boards ?? []).map((board) => (
                <option key={board.id} value={board.id}>
                  {board.title || board.id}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        <label className="cc-field cc-field-wide">
          <span className="cc-field-label">
            源文件（{summary.source_exists ? '存在' : '缺失'}）
          </span>
          <input className={cn('cc-input', !summary.source_exists && 'cc-input-warn')} value={source} onChange={(event) => setSource(event.target.value)} placeholder="相对工作区的 .md 路径" />
        </label>
      </div>
      {detail?.parsed?.issues?.length ? (
        <div className="cc-inline-error">
          <IconAlert size={12} />
          解析问题：{detail.parsed.issues[0]!.message}
        </div>
      ) : null}
      <div className="cc-meta-editor-actions">
        <button type="button" className="cc-btn cc-btn-sm" onClick={onDone} disabled={saving}>
          取消
        </button>
        <button type="button" className="cc-btn cc-btn-primary cc-btn-sm" onClick={() => void save()} disabled={saving}>
          {saving ? <Spinner size={12} /> : <IconCheck size={13} />}
          保存属性
        </button>
      </div>
    </div>
  )
}

/* ------------------------------- Drawer -------------------------------- */

export interface NodeDrawerProps {
  store: CanvasStore
  snapshot: BoardSnapshot
  sessions: SessionInfo[]
  boards: BoardListing[]
  nodeId: string
  onClose: () => void
  onEditAssign: (refs: ReferenceSpec[], options?: { title?: string; instruction?: string; targetNodeId?: string }) => void
  onEditSvg?: (output: OutputArtifact) => void
  onInsertReference: (refs: ReferenceSpec[]) => void
  onOpenSession: (sessionId: string) => void
  onOpenPreview: (previewId: string) => void
  onOpenProposals: () => void
  onSwitchBoard: (boardId: string) => void
  onConfirm: (request: { title: string; message?: string; confirmLabel?: string; cancelLabel?: string; danger?: boolean; run: () => void | Promise<void> }) => void
  onNotify: (text: string, kind?: ToastKind) => void
}

export function NodeDrawer(props: NodeDrawerProps) {
  const { store, snapshot, nodeId, onClose, onConfirm, onNotify } = props
  const workspaceKey = snapshot.workspaceKey
  const summary = useMemo(() => snapshot.nodes.find((n) => n.id === nodeId), [snapshot.nodes, nodeId])

  const [detail, setDetail] = useState<NodeDetail | null>(null)
  const [detailLoading, setDetailLoading] = useState(true)
  const [detailError, setDetailError] = useState<string | null>(null)
  const [reloadTick, setReloadTick] = useState(0)
  const [tab, setTab] = useState<DrawerTab>(() => (!summary || !summary.source_exists || summary.degraded ? 'issues' : 'content'))
  const [metaEditing, setMetaEditing] = useState(false)
  const [metaKey, setMetaKey] = useState(0)
  const [titleEditing, setTitleEditing] = useState(false)
  const [titleDraft, setTitleDraft] = useState('')
  const [viewMode, setViewMode] = useState<'render' | 'raw' | 'edit'>('render')
  const [draftBody, setDraftBody] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [lineSel, setLineSel] = useState<{ anchor: number; end: number } | null>(null)
  const dragLineRef = useRef<{ anchor: number } | null>(null)
  const rawRef = useRef<HTMLDivElement | null>(null)
  const [lightbox, setLightbox] = useState<{ images: LightboxImage[]; index: number } | null>(null)
  const [compare, setCompare] = useState<{ left: string; right: string } | null>(null)
  const [noteKind, setNoteKind] = useState<NoteEntry['kind']>('comment')
  const [noteVerdict, setNoteVerdict] = useState<'pass' | 'fail' | 'info'>('pass')
  const [noteText, setNoteText] = useState('')
  const [noteSaving, setNoteSaving] = useState(false)
  const [directiveText, setDirectiveText] = useState('')
  const [directiveSaving, setDirectiveSaving] = useState(false)
  const [relinkDraft, setRelinkDraft] = useState(summary?.source ?? '')
  const [artifactId, setArtifactId] = useState('')
  const [artifactPath, setArtifactPath] = useState('')
  const [artifactCaption, setArtifactCaption] = useState('')
  const [showArtifactForm, setShowArtifactForm] = useState(false)
  const [noteError, setNoteError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    setDetailLoading(true)
    store
      .fetchNode(nodeId)
      .then((next) => {
        if (cancelled) return
        setDetail(next)
        setDetailError(null)
      })
      .catch((error) => {
        if (cancelled) return
        setDetailError(errorMessage(error))
      })
      .finally(() => {
        if (cancelled) return
        setDetailLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [store, nodeId, snapshot.rev, snapshot.board.id, reloadTick])

  useEffect(() => {
    const up = () => {
      dragLineRef.current = null
    }
    window.addEventListener('mouseup', up)
    return () => window.removeEventListener('mouseup', up)
  }, [])

  useEffect(() => {
    setRelinkDraft(summary?.source ?? '')
  }, [summary?.source])

  const outputs: OutputArtifact[] = detail?.parsed?.outputs ?? summary?.outputs ?? []
  const notes: NoteEntry[] = detail?.notes ?? []
  const directives: Directive[] = detail?.directives ?? []
  const issues = summary?.issues ?? detail?.parsed?.issues ?? []
  const alerts = (snapshot.alerts ?? []).filter((alert) => alert.node_id === nodeId)
  const boardProposals = (snapshot.proposals ?? []).filter((p) => p.board_id === snapshot.board.id && p.status === 'pending')
  const pendingProposals = summary?.pending_proposals ?? 0
  const review = summary?.review ?? null
  const missing = Boolean(summary && !summary.source_exists)
  const imageItems: LightboxImage[] = outputs
    .filter((output) => isImagePath(output.path))
    .map((output) => ({
      src: assetUrl(workspaceKey, output.path, output.mtime),
      label: output.caption || basename(output.path),
      output,
    }))

  const openLightboxFor = useCallback(
    (output: OutputArtifact) => {
      const index = imageItems.findIndex((item) => item.output?.id === output.id)
      setLightbox({ images: imageItems, index: index >= 0 ? index : 0 })
    },
    [imageItems],
  )

  if (!summary) {
    return (
      <aside className="cc-drawer" role="dialog" aria-label="节点详情">
        <div className="cc-drawer-head">
          <div className="cc-drawer-title-row">
            <span className="cc-drawer-title">节点已不存在</span>
            <span className="cc-drawer-spacer" />
            <button type="button" className="cc-icon-btn" onClick={onClose} aria-label="关闭">
              <IconClose size={16} />
            </button>
          </div>
        </div>
        <div className="cc-drawer-body">
          <EmptyState title="该节点已从画板移除" description="它可能被其他会话删除，或画板已刷新。" />
        </div>
      </aside>
    )
  }

  const raw = detail?.raw ?? null
  const body = detail?.body ?? ''
  // Optional AI handoff fields on the node summary.
  const blockerReason = typeof summary.blocker_reason === 'string' ? summary.blocker_reason.trim() : ''
  const nextAction = typeof summary.next_action === 'string' ? summary.next_action.trim() : ''
  const lines = raw !== null ? raw.split('\n') : []
  const bodyDirty = viewMode === 'edit' && draftBody !== body
  const lineRange: [number, number] | null = lineSel
    ? [Math.min(lineSel.anchor, lineSel.end), Math.max(lineSel.anchor, lineSel.end)]
    : null

  const reload = () => setReloadTick((tick) => tick + 1)

  const startTitleEdit = () => {
    setTitleDraft(summary.title)
    setTitleEditing(true)
  }
  const commitTitle = () => {
    setTitleEditing(false)
    const next = titleDraft.trim()
    if (next && next !== summary.title) {
      void store.patch([{ op: 'update_node', node_id: nodeId, patch: { title: next } }], { successToast: '已重命名' })
    }
  }

  const toggleFrozen = () => {
    const frozen = !summary.frozen
    void store.patch([{ op: 'set_frozen', target_kind: 'node', target_id: nodeId, frozen, by: 'human' }], {
      successToast: frozen ? '节点已冻结，AI 无法修改' : '节点已解锁',
    })
  }

  const decideGate = (decision: 'approve' | 'reject') => {
    if (decision === 'approve') {
      void store.patch([{ op: 'gate_decision', node_id: nodeId, decision }], { successToast: '审批门已通过' })
      return
    }
    onConfirm({
      title: `驳回审批门「${summary.title}」？`,
      message: '驳回将记录审批结论并通知相关会话。',
      confirmLabel: '驳回',
      danger: true,
      run: async () => {
        await store.patch([{ op: 'gate_decision', node_id: nodeId, decision }])
      },
    })
  }

  const confirmDelete = () => {
    const idSet = new Set([nodeId])
    const edgeOps: CanvasOp[] = (snapshot.edges ?? [])
      .filter((edge) => idSet.has(edge.from) || idSet.has(edge.to))
      .map((edge) => ({ op: 'remove_edge', edge_id: edge.id }))
    onConfirm({
      title: `删除节点「${summary.title}」？`,
      message: '节点及其连线会从画板移除；磁盘上的节点 .md 文件会保留。',
      confirmLabel: '删除节点',
      danger: true,
      run: async () => {
        const result = await store.patch([...edgeOps, { op: 'remove_node', node_id: nodeId }])
        if (result.ok) onClose()
      },
    })
  }

  const saveRelink = async () => {
    const target = relinkDraft.trim()
    if (!target) return
    setBusy('relink')
    try {
      await store.patch([{ op: 'relink_source', node_id: nodeId, source: target }], { successToast: '已重新链接源文件' })
    } finally {
      setBusy(null)
    }
  }

  const saveBody = async () => {
    setBusy('body')
    try {
      const result = await store.patch([{ op: 'update_node_body', node_id: nodeId, content: draftBody }], { successToast: '正文已保存' })
      if (result.ok) {
        setViewMode('render')
        reload()
      }
    } finally {
      setBusy(null)
    }
  }

  const startLineSel = (line: number, event: React.MouseEvent) => {
    if (event.shiftKey && lineSel) {
      setLineSel({ anchor: lineSel.anchor, end: line })
      return
    }
    dragLineRef.current = { anchor: line }
    setLineSel({ anchor: line, end: line })
  }
  const extendLineSel = (line: number) => {
    const drag = dragLineRef.current
    if (drag) setLineSel({ anchor: drag.anchor, end: line })
  }

  const insertLineRef = () => {
    if (!lineRange) return
    props.onInsertReference([{ kind: 'node_lines', node_id: nodeId, lines: lineRange }])
  }
  const assignLineRef = () => {
    if (!lineRange) return
    props.onEditAssign([{ kind: 'node_lines', node_id: nodeId, lines: lineRange }], {
      title: `${summary.title} 第 ${lineRange[0]}–${lineRange[1]} 行`,
      targetNodeId: nodeId,
    })
  }
  const jumpToLine = (line: number) => {
    setViewMode('raw')
    setLineSel({ anchor: line, end: line })
    requestAnimationFrame(() => {
      const el = rawRef.current?.querySelector(`[data-line="${line}"]`)
      if (el && typeof (el as HTMLElement).scrollIntoView === 'function') {
        ;(el as HTMLElement).scrollIntoView({ block: 'center', behavior: 'smooth' })
      }
    })
  }

  const submitDirective = async () => {
    const text = directiveText.trim()
    if (!text) return
    setDirectiveSaving(true)
    try {
      const result = await store.patch([{ op: 'append_directive', node_id: nodeId, text }], { successToast: '指令已追加' })
      if (result.ok) {
        setDirectiveText('')
        reload()
      }
    } finally {
      setDirectiveSaving(false)
    }
  }

  const submitNote = async () => {
    const text = noteText.trim()
    if (!text) {
      setNoteError('请填写批注内容')
      return
    }
    setNoteError(null)
    setNoteSaving(true)
    try {
      const result = await store.appendNote(nodeId, {
        kind: noteKind,
        text,
        ...(noteKind === 'review' ? { verdict: noteVerdict } : {}),
      })
      if (result.ok) {
        setNoteText('')
        reload()
      } else {
        setNoteError(result.error?.message ?? '批注添加失败')
      }
    } finally {
      setNoteSaving(false)
    }
  }

  const submitArtifact = async () => {
    const path = artifactPath.trim()
    if (!path) return
    const output: { id?: string; path: string; caption?: string } = { path }
    if (artifactId.trim()) output.id = artifactId.trim()
    if (artifactCaption.trim()) output.caption = artifactCaption.trim()
    setBusy('artifact')
    try {
      const result = await store.patch([{ op: 'attach_artifact', node_id: nodeId, output }], { successToast: '已添加产出图' })
      if (result.ok) {
        setArtifactId('')
        setArtifactPath('')
        setArtifactCaption('')
        setShowArtifactForm(false)
        reload()
      }
    } finally {
      setBusy(null)
    }
  }

  const pinOutput = (output: OutputArtifact) => {
    void store.patch([{ op: 'pin_artifact', node_id: nodeId, output_id: output.id }], { successToast: '已设为封面' })
  }

  const referenceOutput = (output: OutputArtifact) => {
    props.onInsertReference([{ kind: 'node_image', node_id: nodeId, output_id: output.id }])
  }

  const assignOutput = (output: OutputArtifact) => {
    props.onEditAssign([{ kind: 'node_image', node_id: nodeId, output_id: output.id }], {
      title: `${summary.title} · ${output.caption || basename(output.path)}`,
      targetNodeId: nodeId,
    })
  }

  const tabs: Array<{ id: DrawerTab; label: string; icon: React.ReactNode; count?: number }> = [
    { id: 'content', label: '内容', icon: <IconFile size={14} /> },
    { id: 'gallery', label: '产出图', icon: <IconArtifact size={14} />, count: outputs.length },
    { id: 'notes', label: '批注', icon: <IconMessage size={14} />, count: notes.length || summary.notes_count },
    { id: 'proposals', label: '提议', icon: <IconProposals size={14} />, count: pendingProposals },
    { id: 'issues', label: '问题', icon: <IconAlert size={14} />, count: issues.length + (missing ? 1 : 0) + alerts.length },
  ]

  /* ------------------------------ content ------------------------------ */

  const renderContent = () => (
    <div className="cc-tab-content">
      {missing ? (
        <div className="cc-warning-box">
          <div className="cc-warning-title">
            <IconAlert size={14} />
            源文件缺失
          </div>
          <div className="cc-warning-text">
            该节点引用的源文件 <code>{summary.source || '(未设置)'}</code> 不存在。可以重新链接到正确路径，或交给 AI 修复。
          </div>
          <div className="cc-relink-row">
            <input
              className="cc-input"
              value={relinkDraft}
              onChange={(event) => setRelinkDraft(event.target.value)}
              placeholder="相对工作区的 .md 路径"
              aria-label="新的源文件路径"
            />
            <button type="button" className="cc-btn cc-btn-sm" disabled={!relinkDraft.trim() || busy === 'relink'} onClick={() => void saveRelink()}>
              {busy === 'relink' ? <Spinner size={12} /> : <IconLink size={13} />}
              重新链接
            </button>
            <button
              type="button"
              className="cc-btn cc-btn-sm"
              onClick={() =>
                props.onEditAssign([{ kind: 'node', node_id: nodeId }], {
                  title: summary.title,
                  targetNodeId: nodeId,
                  instruction: '该节点的源文件缺失，请帮我定位或重新创建文件并恢复节点内容。',
                })
              }
            >
              <IconAt size={13} />
              让 AI 修复
            </button>
          </div>
        </div>
      ) : null}

      <div className="cc-content-toolbar">
        <div className="cc-seg" role="tablist" aria-label="正文视图">
          <button type="button" role="tab" aria-selected={viewMode === 'render'} className={cn('cc-seg-btn', viewMode === 'render' && 'cc-seg-btn-active')} onClick={() => setViewMode('render')}>
            渲染
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === 'raw'}
            className={cn('cc-seg-btn', viewMode === 'raw' && 'cc-seg-btn-active')}
            onClick={() => {
              setViewMode('raw')
              setLineSel(null)
            }}
          >
            原文
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === 'edit'}
            className={cn('cc-seg-btn', viewMode === 'edit' && 'cc-seg-btn-active')}
            disabled={raw === null}
            onClick={() => {
              setDraftBody(body)
              setViewMode('edit')
            }}
          >
            编辑
          </button>
        </div>
        <span className="cc-content-info">
          {raw !== null ? `${detail?.total_lines ?? lines.length} 行 · 正文自第 ${detail?.body_start_line ?? 1} 行` : missing ? '源文件缺失' : ''}
        </span>
        {viewMode !== 'render' && raw !== null ? (
          <button type="button" className="cc-btn cc-btn-sm" onClick={() => void copyText(raw)} title="复制原文 Markdown">
            <IconCopy size={12} />
            复制原文
          </button>
        ) : null}
      </div>

      {detailError && detail ? (
        <div className="cc-inline-error">
          <IconAlert size={12} />
          刷新失败：{detailError}
          <button type="button" className="cc-link-btn" onClick={reload}>
            重试
          </button>
        </div>
      ) : null}

      {viewMode === 'render' ? (
        body.trim() ? (
          <div className="cc-md-render">
            <Markdown
              source={body}
              workspaceKey={workspaceKey}
              baseFile={summary.source}
              resolveAssetUrl={(rel) => assetUrl(workspaceKey, rel)}
              onImageClick={(resolved, alt) => {
                setLightbox({
                  images: [{ src: assetUrl(workspaceKey, resolved), label: alt || basename(resolved) }],
                  index: 0,
                })
              }}
            />
          </div>
        ) : (
          <EmptyState
            compact
            title={missing ? '无法读取正文' : '这个节点还没有正文'}
            description={missing ? '源文件缺失，正文暂不可用。' : '切换到「编辑」即可直接写入 Markdown 正文。'}
          />
        )
      ) : viewMode === 'raw' ? (
        raw === null ? (
          <EmptyState compact title="没有可显示的原文" description="源文件缺失时无法查看原文，请先重新链接或让 AI 修复。" />
        ) : (
          <div className="cc-raw-wrap">
            <div className="cc-raw-lines" ref={rawRef} role="listbox" aria-label="节点原文，点击或拖动选择行">
              {lines.map((line, index) => {
                const n = index + 1
                const selected = lineRange !== null && n >= lineRange[0] && n <= lineRange[1]
                return (
                  <div
                    key={n}
                    data-line={n}
                    role="option"
                    aria-selected={selected}
                    className={cn('cc-md-line', selected && 'cc-md-line-selected')}
                    onMouseDown={(event) => {
                      event.preventDefault()
                      startLineSel(n, event)
                    }}
                    onMouseEnter={() => extendLineSel(n)}
                  >
                    <span className="cc-md-lineno">{n}</span>
                    <span className="cc-md-linetext">{line || ' '}</span>
                  </div>
                )
              })}
            </div>
            {lineRange ? (
              <div className="cc-line-sel-bar">
                <span className="cc-line-sel-text">
                  已选第 {lineRange[0]}–{lineRange[1]} 行
                  {lineRange[0] !== lineRange[1] ? `（${lineRange[1] - lineRange[0] + 1} 行）` : ''}
                </span>
                <button type="button" className="cc-btn cc-btn-sm" onClick={insertLineRef}>
                  <IconQuote size={12} />
                  引用行
                </button>
                <button type="button" className="cc-btn cc-btn-primary cc-btn-sm" onClick={assignLineRef}>
                  <IconAt size={12} />
                  让 AI 改
                </button>
                <button type="button" className="cc-btn cc-btn-sm" onClick={() => setLineSel(null)}>
                  清除
                </button>
              </div>
            ) : (
              <div className="cc-line-hint">
                点击某一行，或拖动选择连续多行 → 生成 <code>@node:{nodeId}#L起-L止</code> 引用
              </div>
            )}
          </div>
        )
      ) : (
        <div className="cc-edit-wrap">
          <textarea
            className="cc-edit-textarea"
            value={draftBody}
            onChange={(event) => setDraftBody(event.target.value)}
            spellCheck={false}
            rows={16}
            aria-label="编辑节点正文"
          />
          <div className="cc-edit-actions">
            <span className="cc-edit-hint">{bodyDirty ? '有未保存的修改' : '保存后写回源文件正文（front matter 不变）'}</span>
            <button
              type="button"
              className="cc-btn cc-btn-sm"
              onClick={() => {
                setDraftBody(body)
                setViewMode('render')
              }}
              disabled={busy === 'body'}
            >
              取消
            </button>
            <button type="button" className="cc-btn cc-btn-primary cc-btn-sm" disabled={!bodyDirty || busy === 'body'} onClick={() => void saveBody()}>
              {busy === 'body' ? <Spinner size={12} /> : <IconCheck size={13} />}
              保存正文
            </button>
          </div>
        </div>
      )}

      <div className="cc-section">
        <div className="cc-section-head">
          <span className="cc-section-title">人工指令（{directives.length}）</span>
        </div>
        {directives.length === 0 ? (
          <div className="cc-muted-text">还没有人工指令。追加的指令会写进节点源文件的指令区，供 AI 读取。</div>
        ) : (
          <div className="cc-directive-list">
            {directives.map((directive, index) => (
              <div className="cc-directive" key={`${directive.line}-${index}`}>
                <div className="cc-directive-head">
                  <span className="cc-directive-author">{directive.author || '人工'}</span>
                  {directive.time ? <span className="cc-directive-time">{directive.time}</span> : null}
                  <span className="cc-drawer-spacer" />
                  <button type="button" className="cc-link-btn" onClick={() => jumpToLine(directive.line)} title={`跳转到第 ${directive.line} 行`}>
                    第 {directive.line} 行
                  </button>
                </div>
                <div className="cc-directive-text">{directive.text}</div>
              </div>
            ))}
          </div>
        )}
        <div className="cc-directive-form">
          <textarea
            className="cc-input cc-textarea"
            rows={2}
            value={directiveText}
            onChange={(event) => setDirectiveText(event.target.value)}
            placeholder="给节点追加一条人工指令…"
            aria-label="新增人工指令"
          />
          <button type="button" className="cc-btn cc-btn-sm cc-btn-primary" disabled={!directiveText.trim() || directiveSaving} onClick={() => void submitDirective()}>
            {directiveSaving ? <Spinner size={12} /> : <IconPlus size={13} />}
            追加指令
          </button>
        </div>
      </div>
    </div>
  )

  /* ------------------------------ gallery ------------------------------ */

  const renderGallery = () => (
    <div className="cc-tab-content">
      {outputs.length === 0 ? (
        <EmptyState
          compact
          title="还没有产出图"
          description="AI 会在节点 front matter 的 outputs 中登记图片；也可以在下方按路径手动添加。"
        />
      ) : (
        <div className="cc-gallery">
          {imageItems.length >= 2 ? (
            <div className="cc-gallery-toolbar">
              <button
                type="button"
                className="cc-btn cc-btn-sm"
                onClick={() => setCompare({ left: imageItems[0]!.output!.id, right: imageItems[1]!.output!.id })}
                title="并排对比两张图片"
              >
                <IconCompare size={12} />
                并排对比
              </button>
            </div>
          ) : null}
          {outputs.map((output) => {
            const image = isImagePath(output.path)
            const src = assetUrl(workspaceKey, output.path, output.mtime)
            return (
              <div className={cn('cc-gallery-item', output.pinned && 'cc-gallery-item-pinned')} key={output.id || output.path}>
                {image ? (
                  <button type="button" className="cc-gallery-thumb" onClick={() => openLightboxFor(output)} title="点击放大查看">
                    <SafeImage src={src} alt={output.caption || basename(output.path)} className="cc-gallery-img" fallbackLabel={output.path} />
                    {output.pinned ? (
                      <span className="cc-gallery-pin" title="当前封面">
                        <IconPin size={11} />
                        封面
                      </span>
                    ) : null}
                    <span className="cc-gallery-zoom">
                      <IconExternal size={13} />
                    </span>
                  </button>
                ) : (
                  <div className="cc-gallery-file">
                    <IconFile size={22} />
                    <span className="cc-gallery-file-name" title={output.path}>
                      {basename(output.path)}
                    </span>
                    <span className="cc-muted-text">非图片产出</span>
                  </div>
                )}
                <div className="cc-gallery-meta">
                  <div className="cc-gallery-caption" title={output.caption || output.path}>
                    {output.caption || basename(output.path)}
                  </div>
                  <div className="cc-gallery-path" title={output.path}>
                    {output.path}
                  </div>
                  <div className="cc-gallery-actions">
                    {image ? (
                      <button type="button" className="cc-btn cc-btn-sm" onClick={() => referenceOutput(output)} title="引用这张图">
                        <IconQuote size={12} />
                        引用
                      </button>
                    ) : null}
                    {isSvgPath(output.path) && props.onEditSvg ? (
                      <button
                        type="button"
                        className="cc-btn cc-btn-sm cc-gallery-svg-edit"
                        onClick={() => props.onEditSvg?.(output)}
                        title="在交互式 SVG 图件工作台中编辑"
                      >
                        <IconPencil size={12} />
                        编辑 SVG
                      </button>
                    ) : null}
                    <button type="button" className="cc-btn cc-btn-sm" onClick={() => assignOutput(output)} title="让 AI 基于此产出继续修改">
                      <IconAt size={12} />
                      AI 改
                    </button>
                    {image && !output.pinned ? (
                      <button type="button" className="cc-btn cc-btn-sm" onClick={() => pinOutput(output)} title="设为卡片封面">
                        <IconPin size={12} />
                        封面
                      </button>
                    ) : null}
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      )}

      <div className="cc-section">
        {showArtifactForm ? (
          <div className="cc-artifact-form">
            <div className="cc-section-title">添加产出图（按路径登记）</div>
            <div className="cc-meta-grid">
              <label className="cc-field">
                <span className="cc-field-label">产出 ID（可选）</span>
                <input className="cc-input" value={artifactId} onChange={(event) => setArtifactId(event.target.value)} placeholder="留空自动生成" />
              </label>
              <label className="cc-field">
                <span className="cc-field-label">说明（可选）</span>
                <input className="cc-input" value={artifactCaption} onChange={(event) => setArtifactCaption(event.target.value)} placeholder="这张图展示了什么" />
              </label>
              <label className="cc-field cc-field-wide">
                <span className="cc-field-label">文件路径（相对工作区）</span>
                <input className="cc-input" value={artifactPath} onChange={(event) => setArtifactPath(event.target.value)} placeholder="例如：analysis/figures/chart.png" />
              </label>
            </div>
            <div className="cc-meta-editor-actions">
              <button type="button" className="cc-btn cc-btn-sm" onClick={() => setShowArtifactForm(false)} disabled={busy === 'artifact'}>
                取消
              </button>
              <button type="button" className="cc-btn cc-btn-primary cc-btn-sm" disabled={!artifactPath.trim() || busy === 'artifact'} onClick={() => void submitArtifact()}>
                {busy === 'artifact' ? <Spinner size={12} /> : <IconPlus size={13} />}
                添加产出
              </button>
            </div>
          </div>
        ) : (
          <button type="button" className="cc-btn cc-btn-sm" onClick={() => setShowArtifactForm(true)}>
            <IconPlus size={13} />
            按路径添加产出
          </button>
        )}
      </div>
    </div>
  )

  /* ------------------------------- notes ------------------------------- */

  const renderNotes = () => (
    <div className="cc-tab-content">
      <div className="cc-note-form">
        <div className="cc-note-form-head">
          <span className="cc-section-title">新增批注</span>
          <div className="cc-note-kind-row">
            {(['comment', 'qc', 'review', 'instruction'] as const).map((kind) => (
              <button
                key={kind}
                type="button"
                className={cn('cc-chip-btn', noteKind === kind && 'cc-chip-btn-active')}
                onClick={() => setNoteKind(kind)}
              >
                {NOTE_KIND_LABELS[kind]}
              </button>
            ))}
          </div>
        </div>
        {noteKind === 'review' ? (
          <div className="cc-note-kind-row">
            <span className="cc-muted-text">评审结论：</span>
            {(['pass', 'fail', 'info'] as const).map((verdict) => (
              <button
                key={verdict}
                type="button"
                className={cn('cc-chip-btn', `cc-chip-${verdict}`, noteVerdict === verdict && 'cc-chip-btn-active')}
                onClick={() => setNoteVerdict(verdict)}
              >
                {VERDICT_LABELS[verdict]}
              </button>
            ))}
          </div>
        ) : null}
        <textarea
          className="cc-input cc-textarea"
          rows={3}
          value={noteText}
          onChange={(event) => setNoteText(event.target.value)}
          placeholder={noteKind === 'review' ? '写下评审意见（通过/驳回理由）…' : '写下批注、质检结论或给 AI 的指令…'}
          aria-label="批注内容"
        />
        {noteError ? (
          <div className="cc-inline-error">
            <IconAlert size={12} />
            {noteError}
          </div>
        ) : null}
        <div className="cc-note-form-actions">
          <button type="button" className="cc-btn cc-btn-primary cc-btn-sm" disabled={noteSaving || !noteText.trim()} onClick={() => void submitNote()}>
            {noteSaving ? <Spinner size={12} /> : <IconMessage size={13} />}
            添加批注
          </button>
        </div>
      </div>

      {notes.length === 0 ? (
        <EmptyState compact title="还没有批注" description="批注与评审记录保存在节点旁的 .notes.jsonl 中，不会被写进正文。" />
      ) : (
        <div className="cc-note-list">
          {[...notes].reverse().map((note) => (
            <div className={cn('cc-note', `cc-note-${note.kind}`)} key={note.id}>
              <div className="cc-note-head">
                <span className="cc-note-kind">{NOTE_KIND_LABELS[note.kind] ?? note.kind}</span>
                {note.verdict ? (
                  <span className={cn('cc-badge', `cc-badge-verdict-${note.verdict}`)}>{VERDICT_LABELS[note.verdict] ?? note.verdict}</span>
                ) : null}
                <span className="cc-note-author">{noteAuthor(note.author)}</span>
                <span className="cc-note-time" title={note.ts}>
                  {formatRelativeTime(note.ts)}
                </span>
              </div>
              <div className="cc-note-text">{note.text}</div>
            </div>
          ))}
        </div>
      )}
    </div>
  )

  /* ----------------------------- proposals ----------------------------- */

  const relatedProposals = useMemo(() => {
    const needleId = nodeId.toLowerCase()
    const needleTitle = summary?.title?.trim().toLowerCase() ?? ''
    return boardProposals.filter((proposal) => {
      const haystack = `${proposal.summary ?? ''} ${proposal.reason ?? ''}`.toLowerCase()
      return haystack.includes(needleId) || (needleTitle.length > 1 && haystack.includes(needleTitle))
    })
  }, [boardProposals, nodeId, summary?.title])

  const renderProposals = () => (
    <div className="cc-tab-content">
      {pendingProposals > 0 ? (
        <div className="cc-info-box">
          <div className="cc-info-title">
            <IconProposals size={14} />
            该节点有 {pendingProposals} 条待审提议
          </div>
          <div className="cc-info-text">
            提议来自 AI 会话。批准一次只应用本次改动；授权范围后该会话可在范围内继续修改；拒绝则丢弃。
          </div>
          <div className="cc-info-actions">
            <button type="button" className="cc-btn cc-btn-primary cc-btn-sm" onClick={props.onOpenProposals}>
              <IconProposals size={13} />
              去审批提议
            </button>
          </div>
        </div>
      ) : (
        <div className="cc-muted-text">该节点当前没有待审提议。</div>
      )}
      {relatedProposals.length > 0 ? (
        <div className="cc-proposal-snippets">
          <div className="cc-section-title">摘要中提到该节点的提议（{relatedProposals.length}）</div>
          {relatedProposals.map((proposal) => (
            <div className="cc-proposal-snippet" key={proposal.id}>
              <div className="cc-proposal-snippet-head">
                <span className="cc-badge cc-badge-verdict-info">待审</span>
                <span className="cc-proposal-snippet-meta">
                  {proposal.session_title || `会话 ${shortId(proposal.session_id)}`} · {proposal.op_count} 个操作 · {formatRelativeTime(proposal.created_at)}
                </span>
              </div>
              <div className="cc-proposal-snippet-reason">{proposal.reason}</div>
              <div className="cc-proposal-snippet-summary">{proposal.summary}</div>
            </div>
          ))}
        </div>
      ) : null}
      {pendingProposals === 0 && relatedProposals.length === 0 ? (
        <div className="cc-muted-text">当 AI 请求修改该节点时，提议会出现在这里等待审批。</div>
      ) : null}
    </div>
  )

  /* ------------------------------ issues ------------------------------- */

  const renderIssues = () => (
    <div className="cc-tab-content">
      {!summary.source_exists ? (
        <div className="cc-warning-box">
          <div className="cc-warning-title">
            <IconAlert size={14} />
            源文件缺失
          </div>
          <div className="cc-warning-text">
            声明路径：<code>{summary.source || '(未设置)'}</code>。可在「内容」页重新链接，或让 AI 修复。
          </div>
        </div>
      ) : null}
      {issues.length > 0 ? (
        <div className="cc-issue-list">
          {issues.map((issue, index) => (
            <div className="cc-issue" key={`${issue.code}-${issue.line ?? index}`}>
              <div className="cc-issue-head">
                <IconAlert size={13} />
                <span className="cc-issue-code">{issue.code}</span>
                {typeof issue.line === 'number' ? (
                  <button type="button" className="cc-link-btn" onClick={() => issue.line && jumpToLine(issue.line)}>
                    第 {issue.line} 行
                  </button>
                ) : null}
              </div>
              <div className="cc-issue-message">{issue.message}</div>
            </div>
          ))}
        </div>
      ) : null}

      {review ? (
        <div className="cc-section">
          <div className="cc-section-head">
            <span className="cc-section-title">最新评审结论</span>
            <span className={cn('cc-badge', `cc-badge-verdict-${review.verdict ?? 'info'}`)}>{VERDICT_LABELS[review.verdict ?? 'info']}</span>
          </div>
          <div className="cc-review-card">
            <div className="cc-review-text">{review.text}</div>
            <div className="cc-review-meta">
              {noteAuthor(review.author)} · {formatRelativeTime(review.ts)}
            </div>
          </div>
        </div>
      ) : null}

      {alerts.length > 0 ? (
        <div className="cc-section">
          <div className="cc-section-head">
            <span className="cc-section-title">与该节点相关的告警（{alerts.length}）</span>
          </div>
          {alerts.map((alert) => (
            <div className="cc-alert-card" key={alert.id}>
              <div className="cc-alert-head">
                <IconAlert size={13} />
                <span className="cc-alert-kind">{alert.kind}</span>
              </div>
              <div className="cc-alert-message">{alert.message}</div>
              <div className="cc-alert-actions">
                {alert.can_rollback ? (
                  <button
                    type="button"
                    className="cc-btn cc-btn-sm cc-btn-danger-ghost"
                    onClick={() =>
                      onConfirm({
                        title: '回滚该节点的外部修改？',
                        message: '将使用最近一次快照恢复节点内容与布局。',
                        confirmLabel: '回滚',
                        danger: true,
                        run: async () => {
                          await store.resolveAlert(alert.id, 'rollback')
                        },
                      })
                    }
                  >
                    <IconRefresh size={12} />
                    回滚
                  </button>
                ) : null}
                <button
                  type="button"
                  className="cc-btn cc-btn-sm"
                  onClick={() => {
                    void store.resolveAlert(alert.id, 'dismiss')
                  }}
                >
                  忽略
                </button>
              </div>
            </div>
          ))}
        </div>
      ) : null}

      {summary.source_exists && issues.length === 0 && !review && alerts.length === 0 ? (
        <EmptyState compact title="没有发现问题" description="源文件存在、front matter 解析正常，也没有告警。" />
      ) : null}
    </div>
  )

  /* -------------------------------- render ------------------------------ */

  return (
    <aside className="cc-drawer" role="dialog" aria-label={`节点详情：${summary.title}`} onMouseDown={(event) => event.stopPropagation()}>
      <span className="cc-drawer-accent" style={{ background: `var(--cc-st-${summary.status}, #94a3b8)` }} aria-hidden="true" />
      <div className="cc-drawer-head">
        <div className="cc-drawer-title-row">
          <span className={cn('cc-kind-icon', `cc-kind-${summary.kind}`)} title={kindLabel(summary.kind)}>
            <KindGlyph kind={summary.kind} size={15} />
          </span>
          {titleEditing ? (
            <input
              className="cc-drawer-title-input"
              autoFocus
              value={titleDraft}
              onChange={(event) => setTitleDraft(event.target.value)}
              onBlur={commitTitle}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  commitTitle()
                } else if (event.key === 'Escape') {
                  event.preventDefault()
                  event.stopPropagation()
                  setTitleEditing(false)
                }
              }}
              aria-label="节点标题"
            />
          ) : (
            <h3 className="cc-drawer-title" onDoubleClick={startTitleEdit} title={`${summary.title}（双击重命名）`}>
              {summary.title}
            </h3>
          )}
          <span className={cn('cc-status-pill', `cc-status-${summary.status}`)}>
            <span className="cc-status-dot" />
            {statusLabel(summary.status)}
          </span>
          <span className="cc-drawer-spacer" />
          <button type="button" className="cc-icon-btn" onClick={onClose} title="关闭（Esc）" aria-label="关闭抽屉">
            <IconClose size={16} />
          </button>
        </div>

        <div className="cc-drawer-meta">
          <span
            className="cc-owner-badge"
            style={{ '--cc-owner': ownerColor(summary.owner_session, summary.owner_role) } as React.CSSProperties}
            title={summary.owner_session ? `负责会话：${summary.owner_session}` : undefined}
          >
            <IconLegacyUser />
            {ownerLabel(summary.owner_session, summary.owner_role) || '未分配负责人'}
          </span>
          {summary.kind === 'gate' ? <span className="cc-meta-chip">{gateModeLabel(summary.gate_mode)}</span> : null}
          {summary.frozen ? (
            <span className="cc-badge cc-badge-frozen" title={summary.frozen_by ? `冻结来源：${summary.frozen_by}` : '已冻结'}>
              <IconLock size={11} />
              已冻结
            </span>
          ) : null}
          {summary.pending_proposals > 0 ? (
            <span className="cc-badge cc-badge-proposal">
              <IconProposals size={11} />
              {summary.pending_proposals} 条提议待审
            </span>
          ) : null}
          {summary.review?.verdict ? (
            <span className={cn('cc-badge', `cc-badge-verdict-${summary.review.verdict}`)}>
              评审：{VERDICT_LABELS[summary.review.verdict] ?? summary.review.verdict}
            </span>
          ) : null}
          {(summary.tags ?? []).map((tag) => (
            <span className="cc-tag" key={tag}>
              #{tag}
            </span>
          ))}
          <button type="button" className="cc-link-btn cc-source-link" onClick={() => void copyText(summary.source)} title="复制源文件路径">
            {summary.source || '（未设置源文件）'}
          </button>
          {!summary.source_exists ? <span className="cc-badge cc-badge-danger">断链</span> : null}
        </div>

        <div className="cc-drawer-actions">
          <button
            type="button"
            className="cc-btn cc-btn-primary cc-btn-sm"
            onClick={() =>
              props.onEditAssign([{ kind: 'node', node_id: nodeId }], {
                title: summary.title,
                targetNodeId: nodeId,
              })
            }
            title="引用该节点并指派给 AI 会话"
          >
            <IconAt size={13} />
            让 AI 改
          </button>
          <button type="button" className="cc-btn cc-btn-sm" onClick={() => props.onInsertReference([{ kind: 'node', node_id: nodeId }])} title={`插入引用令牌 ${nodeToken(nodeId)}`}>
            <IconQuote size={13} />
            插入对话
          </button>
          {summary.owner_session ? (
            <button type="button" className="cc-btn cc-btn-sm" onClick={() => props.onOpenSession(summary.owner_session!)} title={`跳转到负责会话 ${summary.owner_session}`}>
              <IconJump size={13} />
              负责会话
            </button>
          ) : null}
          {summary.kind === 'gate' ? (
            <>
              <button type="button" className="cc-btn cc-btn-sm cc-btn-ok" onClick={() => decideGate('approve')}>
                <IconCheck size={13} />
                通过
              </button>
              <button type="button" className="cc-btn cc-btn-sm cc-btn-danger-ghost" onClick={() => decideGate('reject')}>
                <IconX size={13} />
                驳回
              </button>
            </>
          ) : null}
          <button type="button" className="cc-btn cc-btn-sm" onClick={toggleFrozen} title={summary.frozen ? '解锁该节点' : '冻结后 AI 无法修改该节点'}>
            {summary.frozen ? <IconUnlock size={13} /> : <IconLock size={13} />}
            {summary.frozen ? '解锁' : '冻结'}
          </button>
          <button
            type="button"
            className={cn('cc-btn cc-btn-sm', metaEditing && 'cc-btn-active')}
            onClick={() => {
              setMetaKey((key) => key + 1)
              setMetaEditing((value) => !value)
            }}
          >
            <IconPencil size={13} />
            属性
          </button>
          <button type="button" className="cc-btn cc-btn-sm cc-btn-danger-ghost" onClick={confirmDelete}>
            <IconTrash size={13} />
            删除
          </button>
        </div>

        {metaEditing ? (
          <MetaEditor
            key={`${nodeId}-${metaKey}`}
            summary={summary}
            detail={detail}
            sessions={Array.isArray(props.sessions) ? props.sessions : []}
            boards={Array.isArray(props.boards) ? props.boards : []}
            store={store}
            onDone={() => setMetaEditing(false)}
          />
        ) : null}
      </div>

      <div className="cc-drawer-tabs" role="tablist" aria-label="节点详情分类">
        {tabs.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={tab === item.id}
            className={cn('cc-drawer-tab', tab === item.id && 'cc-drawer-tab-active')}
            onClick={() => setTab(item.id)}
          >
            <span className="cc-drawer-tab-icon">{item.icon}</span>
            {item.label}
            {typeof item.count === 'number' && item.count > 0 ? <span className="cc-tab-count">{item.count}</span> : null}
          </button>
        ))}
      </div>

      <div className="cc-drawer-body">
        {blockerReason || nextAction ? (
          <div className="cc-drawer-handoff" aria-label="协作交接">
            <div className="cc-drawer-handoff-title">
              <IconInfo size={12} />
              协作交接
            </div>
            {blockerReason ? (
              <div className="cc-drawer-handoff-row cc-drawer-handoff-blocker">
                <span className="cc-drawer-handoff-label">卡点原因</span>
                <span className="cc-drawer-handoff-text">{blockerReason}</span>
              </div>
            ) : null}
            {nextAction ? (
              <div className="cc-drawer-handoff-row cc-drawer-handoff-next">
                <span className="cc-drawer-handoff-label">下一步 / 期望动作</span>
                <span className="cc-drawer-handoff-text">{nextAction}</span>
              </div>
            ) : null}
          </div>
        ) : null}
        {detailLoading && !detail ? (
          <div className="cc-drawer-loading">
            <Spinner size={16} /> 正在读取节点…
          </div>
        ) : null}
        {detailError && !detail ? (
          <div className="cc-drawer-error">
            <IconAlert size={14} />
            <span>{detailError}</span>
            <button type="button" className="cc-btn cc-btn-sm" onClick={reload}>
              <IconRetrySmall />
              重试
            </button>
          </div>
        ) : null}
        {summary.kind === 'board_link' && summary.board_link ? (
          <div className="cc-boardlink-box">
            <span>
              子画板「{summary.board_link.title}」进度：{summary.board_link.done}/{summary.board_link.total} 完成
              {summary.board_link.paused ? '（已暂停）' : ''}
              {summary.board_link.missing ? '（子画板缺失）' : ''}
            </span>
            {!summary.board_link.missing ? (
              <button type="button" className="cc-btn cc-btn-sm" onClick={() => props.onSwitchBoard(summary.board_link?.board_id || summary.target_board || '')}>
                打开子画板
              </button>
            ) : null}
          </div>
        ) : null}
        {detail || !detailError ? (
          <>
            {tab === 'content' ? renderContent() : null}
            {tab === 'gallery' ? renderGallery() : null}
            {tab === 'notes' ? renderNotes() : null}
            {tab === 'proposals' ? renderProposals() : null}
            {tab === 'issues' ? renderIssues() : null}
          </>
        ) : null}
      </div>

      {compare ? (
        <Modal
          title="图片并排对比"
          subtitle="从节点产出图中选择两张图片并排查看"
          icon={<IconCompare size={16} />}
          onClose={() => setCompare(null)}
          width={880}
        >
          {(() => {
            const options = outputs.filter((item) => isImagePath(item.path))
            const left = options.find((item) => item.id === compare.left) ?? options[0]
            const right = options.find((item) => item.id === compare.right) ?? options[1] ?? options[0]
            return (
              <div className="cc-compare">
                <div className="cc-compare-pickers">
                  <label className="cc-field">
                    <span className="cc-field-label">左侧</span>
                    <select
                      className="cc-input cc-select"
                      value={left?.id ?? ''}
                      onChange={(event) => setCompare((prev) => (prev ? { ...prev, left: event.target.value } : prev))}
                    >
                      {options.map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.caption || basename(item.path)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="cc-field">
                    <span className="cc-field-label">右侧</span>
                    <select
                      className="cc-input cc-select"
                      value={right?.id ?? ''}
                      onChange={(event) => setCompare((prev) => (prev ? { ...prev, right: event.target.value } : prev))}
                    >
                      {options.map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.caption || basename(item.path)}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                <div className="cc-compare-grid">
                  {[left, right].map((item, index) =>
                    item ? (
                      <figure className="cc-compare-pane" key={`${item.id}-${index}`}>
                        <SafeImage
                          src={assetUrl(workspaceKey, item.path, item.mtime)}
                          alt={item.caption || basename(item.path)}
                          className="cc-compare-img"
                          fallbackLabel={item.path}
                          loading="eager"
                        />
                        <figcaption className="cc-compare-caption" title={item.path}>
                          {(item.caption || basename(item.path)) + ' · ' + item.path}
                        </figcaption>
                      </figure>
                    ) : null,
                  )}
                </div>
              </div>
            )
          })()}
        </Modal>
      ) : null}

      {lightbox ? (
        <Lightbox
          images={lightbox.images}
          index={lightbox.index}
          onIndex={(index) => setLightbox((prev) => (prev ? { ...prev, index } : prev))}
          onClose={() => setLightbox(null)}
          onPin={pinOutput}
          onReference={referenceOutput}
          onEditSvg={props.onEditSvg}
        />
      ) : null}
    </aside>
  )
}

/* Two tiny local icon wrappers to avoid pulling extra names into the shared icon set. */
function IconLegacyUser() {
  return (
    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
      <circle cx="8" cy="5.2" r="2.6" />
      <path d="M2.8 13.6c.5-2.5 2.7-3.9 5.2-3.9s4.7 1.4 5.2 3.9" />
    </svg>
  )
}

function IconRetrySmall() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M13 8a5 5 0 1 1-1.6-3.7" />
      <path d="M13 2.6V5h-2.4" />
    </svg>
  )
}
