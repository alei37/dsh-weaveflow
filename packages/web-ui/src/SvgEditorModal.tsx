/**
 * Phase 3 interactive SVG workbench modal.
 *
 * Renders as a fixed overlay inside the existing `.cc-root` panel (no body
 * portal), mounts the sanitized SVG DOM inline and edits it directly:
 * pan/zoom, click-select, drag-to-move, double-click text editing, arrow-key
 * nudging, layers tree, inspector, undo/redo, source mode, save / save-as with
 * optimistic concurrency conflict handling, and AI handoff.
 */
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ApiError, getSvgAsset, saveSvgAsset } from './api'
import {
  EmptyState,
  Spinner,
  useModalEscape,
} from './ui'
import {
  IconAlert,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconClose,
  IconCode,
  IconCopy,
  IconEye,
  IconEyeOff,
  IconFit,
  IconLayers,
  IconMinus,
  IconPencil,
  IconPlus,
  IconRedo,
  IconRefresh,
  IconSave,
  IconSend,
  IconSvg,
  IconTrash,
  IconUndo,
} from './icons'
import {
  AI_SNIPPET_MAX,
  canRedoSvgHistory,
  canUndoSvgHistory,
  computeFitView,
  countSvgLayers,
  cssPathForElement,
  describeSvgSelectionForAi,
  ensureSvgXmlns,
  getSvgNaturalSize,
  amendSvgHistory,
  collectSvgLayers,
  createSvgHistory,
  isElementHidden,
  nudgeTranslate,
  parseSvgContent,
  parseTranslate,
  pushSvgHistory,
  queryByCssPath,
  redoSvgHistory,
  sanitizeSvgElement,
  serializeSvgElement,
  suggestNewSvgPath,
  truncateSvgSnippet,
  undoSvgHistory,
  validateSvgTargetPath,
  wheelZoomFactor,
  withTranslation,
  zoomAtPoint,
  ZOOM_MAX,
  ZOOM_MIN,
  type SvgEditorTarget,
  type SvgEditorAssignPayload,
  type SvgEditorSavedInfo,
  type SvgHistoryState,
  type SvgLayerNode,
  type SvgView,
} from './svg-edit'
import { basename, clamp, cn, errorMessage, isEditableTarget } from './util'

export type {
  SvgEditorTarget,
  SvgEditorAssignPayload,
  SvgEditorSavedInfo,
} from './svg-edit'

export interface SvgEditorProps {
  target: SvgEditorTarget
  onClose: () => void
  onSaved?: (info: SvgEditorSavedInfo) => void
  onSendToAi: (payload: SvgEditorAssignPayload) => void
  onToast?: (text: string, kind?: 'success' | 'info' | 'warning' | 'error') => void
}

type Phase = 'loading' | 'ready' | 'error'
type BgMode = 'white' | 'checker' | 'dark'
type Interaction = 'idle' | 'panning' | 'dragging'

interface SelBox {
  x: number
  y: number
  width: number
  height: number
}

interface TextEditState {
  el: Element
  left: number
  top: number
  width: number
  value: string
}

interface ConflictState {
  message: string
}

interface PendingDocument {
  svg: SVGSVGElement
  reselectPath: string | null
  fit: boolean
}

interface ElementDrag {
  kind: 'element'
  pointerId: number
  el: Element
  startX: number
  startY: number
  startUser: { x: number; y: number }
  startTransform: string | null
  startTranslate: { x: number; y: number }
  moved: boolean
}

interface PanDrag {
  kind: 'pan'
  pointerId: number
  startX: number
  startY: number
  startPanX: number
  startPanY: number
  moved: boolean
  clearOnClick: boolean
}

type DragState = ElementDrag | PanDrag

type PreparedSave =
  | { ok: true; content: string; canonical: string }
  | { ok: false; error: string }

const SELECTABLE_TAGS = new Set([
  'text',
  'tspan',
  'rect',
  'circle',
  'ellipse',
  'line',
  'polyline',
  'polygon',
  'path',
  'g',
])

const BG_MODES: Array<{ mode: BgMode; label: string; title: string }> = [
  { mode: 'white', label: '白色', title: '白色背景' },
  { mode: 'checker', label: '透明', title: '透明棋盘格背景' },
  { mode: 'dark', label: '深色', title: '深色背景' },
]

const INSPECTOR_ATTRS: Array<{ field: string; label: string; placeholder: string; hint?: string }> = [
  { field: 'font-size', label: '字号', placeholder: '如 16 / 继承', hint: 'font-size' },
  { field: 'font-family', label: '字体', placeholder: '如 PingFang SC, sans-serif', hint: 'font-family' },
  { field: 'font-weight', label: '字重', placeholder: '如 400 / bold', hint: 'font-weight' },
  { field: 'stroke-width', label: '描边宽度', placeholder: '如 2 / 继承', hint: 'stroke-width' },
  { field: 'opacity', label: '不透明度', placeholder: '0 – 1，如 0.8', hint: 'opacity' },
]

function hasBlockingModal(): boolean {
  try {
    return typeof document !== 'undefined' && Boolean(document.querySelector('.cc-modal-backdrop'))
  } catch {
    return false
  }
}

function isSvgConflictError(error: unknown): boolean {
  if (error instanceof ApiError) return error.code === 'SVG_CONFLICT' || error.status === 409
  const anyErr = error as { code?: unknown; status?: unknown } | null
  return Boolean(anyErr && (anyErr.code === 'SVG_CONFLICT' || anyErr.status === 409))
}

function svgErrorMessage(error: unknown): string {
  const msg = errorMessage(error)
  return msg && msg !== '未知错误' ? msg : '操作失败，请稍后重试'
}

function adoptSvgElement(svg: SVGSVGElement): SVGSVGElement {
  try {
    if (typeof document !== 'undefined' && svg.ownerDocument !== document) {
      return document.importNode(svg, true) as unknown as SVGSVGElement
    }
  } catch {
    /* keep original node */
  }
  return svg
}

function clientToSvgPoint(svg: SVGSVGElement, clientX: number, clientY: number): { x: number; y: number } | null {
  try {
    const ctm = svg.getScreenCTM()
    if (!ctm) return null
    const inv = ctm.inverse()
    if (typeof DOMPoint !== 'undefined') {
      const pt = new DOMPoint(clientX, clientY).matrixTransform(inv)
      return Number.isFinite(pt.x) && Number.isFinite(pt.y) ? { x: pt.x, y: pt.y } : null
    }
    const pt = svg.createSVGPoint()
    pt.x = clientX
    pt.y = clientY
    const out = pt.matrixTransform(inv)
    return Number.isFinite(out.x) && Number.isFinite(out.y) ? { x: out.x, y: out.y } : null
  } catch {
    return null
  }
}

function findSelectableElement(target: Element, svg: SVGSVGElement): Element | null {
  let cur: Element | null = target
  while (cur && cur !== svg) {
    const tag = (cur.localName || cur.tagName || '').toLowerCase()
    if (SELECTABLE_TAGS.has(tag)) return cur
    cur = cur.parentElement
  }
  return null
}

function resolveTextTarget(target: EventTarget | null, svg: SVGSVGElement): Element | null {
  let cur = target as Element | null
  while (cur && cur !== svg) {
    const tag = (cur.localName || cur.tagName || '').toLowerCase()
    if (tag === 'text' || tag === 'tspan') return cur
    cur = cur.parentElement
  }
  return null
}

function toHexColor(value: string | null | undefined): string {
  const raw = String(value ?? '').trim()
  const short = raw.match(/^#([0-9a-f]{3})$/i)
  if (short && short[1]) {
    const h = short[1]
    return `#${h[0]}${h[0]}${h[1]}${h[1]}${h[2]}${h[2]}`.toLowerCase()
  }
  if (/^#[0-9a-f]{6}$/i.test(raw)) return raw.toLowerCase()
  return '#000000'
}

export function SvgEditorModal(props: SvgEditorProps): React.ReactElement | null {
  const { target } = props

  /* ------------------------------ prop refs ------------------------------ */
  const onCloseRef = useRef(props.onClose)
  onCloseRef.current = props.onClose
  const onSavedRef = useRef(props.onSaved)
  onSavedRef.current = props.onSaved
  const onSendToAiRef = useRef(props.onSendToAi)
  onSendToAiRef.current = props.onSendToAi
  const onToastRef = useRef(props.onToast)
  onToastRef.current = props.onToast

  function toast(text: string, kind: 'success' | 'info' | 'warning' | 'error' = 'info'): void {
    try {
      onToastRef.current?.(text, kind)
    } catch {
      /* ignore */
    }
  }

  /* -------------------------------- state -------------------------------- */
  const [phase, setPhase] = useState<Phase>('loading')
  const [loadError, setLoadError] = useState<string | null>(null)
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [conflict, setConflict] = useState<ConflictState | null>(null)
  const [saveAsOpen, setSaveAsOpen] = useState(false)
  const [saveAsPath, setSaveAsPath] = useState('')
  const [saveAsError, setSaveAsError] = useState<string | null>(null)
  const [saveAsBusy, setSaveAsBusy] = useState(false)
  const [closeConfirmOpen, setCloseConfirmOpen] = useState(false)
  const [sourceMode, setSourceMode] = useState(false)
  const [sourceText, setSourceText] = useState('')
  const [sourceError, setSourceError] = useState<string | null>(null)
  const [textEdit, setTextEdit] = useState<TextEditState | null>(null)
  const [bg, setBg] = useState<BgMode>('checker')
  const [view, setView] = useState<SvgView>({ zoom: 1, panX: 0, panY: 0 })
  const [naturalSize, setNaturalSize] = useState({ width: 800, height: 600 })
  const [selectedEl, setSelectedEl] = useState<Element | null>(null)
  const [selBox, setSelBox] = useState<SelBox | null>(null)
  const [revision, setRevision] = useState(0)
  const [docVersion, setDocVersion] = useState(0)
  const [collapsedPaths, setCollapsedPaths] = useState<Set<string>>(() => new Set())
  const [historyUi, setHistoryUi] = useState({ canUndo: false, canRedo: false })
  const [layersOpen, setLayersOpen] = useState(true)
  const [inspectorOpen, setInspectorOpen] = useState(true)
  const [spaceHeld, setSpaceHeld] = useState(false)
  const [interaction, setInteraction] = useState<Interaction>('idle')

  /* --------------------------------- refs -------------------------------- */
  const rootRef = useRef<HTMLDivElement | null>(null)
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLDivElement | null>(null)
  const svgRef = useRef<SVGSVGElement | null>(null)
  const selectedRef = useRef<Element | null>(null)
  const textInputRef = useRef<HTMLInputElement | null>(null)
  const viewRef = useRef<SvgView>(view)
  const phaseRef = useRef<Phase>(phase)
  const sourceModeRef = useRef(sourceMode)
  const sourceTextRef = useRef(sourceText)
  const dirtyRef = useRef(dirty)
  const savingRef = useRef(saving)
  const saveAsOpenRef = useRef(saveAsOpen)
  const saveAsBusyRef = useRef(saveAsBusy)
  const closeConfirmRef = useRef(closeConfirmOpen)
  const textEditRef = useRef<TextEditState | null>(textEdit)
  const historyRef = useRef<SvgHistoryState>(createSvgHistory(''))
  const savedSnapshotRef = useRef('')
  const savedRawSourceRef = useRef<string | null>(null)
  const hashRef = useRef('')
  const mtimeRef = useRef(0)
  const sizeRef = useRef(0)
  const pendingSvgRef = useRef<PendingDocument | null>(null)
  const loadSeqRef = useRef(0)
  const dragRef = useRef<DragState | null>(null)
  const coalesceRef = useRef<{ key: string; ts: number } | null>(null)
  const spaceRef = useRef(false)
  const latestRef = useRef({
    handleKeyDown: (_event: KeyboardEvent) => {},
    handleKeyUp: (_event: KeyboardEvent) => {},
    handleWheel: (_event: WheelEvent) => {},
    handleBlur: () => {},
  })

  // Mirror render state into refs for imperative handlers / async callbacks.
  viewRef.current = view
  phaseRef.current = phase
  sourceModeRef.current = sourceMode
  sourceTextRef.current = sourceText
  dirtyRef.current = dirty
  savingRef.current = saving
  saveAsOpenRef.current = saveAsOpen
  saveAsBusyRef.current = saveAsBusy
  closeConfirmRef.current = closeConfirmOpen
  textEditRef.current = textEdit

  /* ------------------------------ derived UI ------------------------------ */
  const svgNow = phase === 'ready' ? svgRef.current : null
  const selValid = selectedEl && svgNow && svgNow.contains(selectedEl) && selectedEl !== svgNow ? selectedEl : null
  const selectedPath = selValid && svgNow ? cssPathForElement(selValid, svgNow) : null
  const selectedTag = selValid ? (selValid.localName || selValid.tagName || '').toLowerCase() : null
  const selectedId = selValid ? (selValid.getAttribute('id') || '').trim() || null : null
  const hasSelection = Boolean(selValid)
  const isTextSelection = selectedTag === 'text' || selectedTag === 'tspan'
  const attrValue = (name: string): string => (selValid ? selValid.getAttribute(name) ?? '' : '')
  const displayHidden = selValid ? isElementHidden(selValid) : false

  const layers = useMemo<SvgLayerNode[]>(() => {
    if (phase !== 'ready' || sourceMode) return []
    try {
      const layersSvg = svgRef.current
      return layersSvg ? collectSvgLayers(layersSvg) : []
    } catch {
      return []
    }
  }, [phase, sourceMode, revision, docVersion])

  /* ------------------------------ utilities ------------------------------- */

  function selectElement(el: Element | null): void {
    const svg = svgRef.current
    const next = el && svg && el !== svg ? el : null
    selectedRef.current = next
    setSelectedEl(next)
  }

  function currentSelectionPath(): string | null {
    const svg = svgRef.current
    const sel = selectedRef.current
    if (!svg || !sel || sel === svg) return null
    try {
      return cssPathForElement(sel, svg) || null
    } catch {
      return null
    }
  }

  function applyView(next: SvgView): void {
    viewRef.current = next
    setView(next)
    // Let the browser recompute selection overlay once the transform is applied.
    try {
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => {
          if (phaseRef.current === 'ready' && !sourceModeRef.current) syncSelBoxNow()
        })
      }
    } catch {
      /* ignore */
    }
  }

  function setTextEditBoth(next: TextEditState | null): void {
    textEditRef.current = next
    setTextEdit(next)
  }

  function updateHistoryUi(next: SvgHistoryState): void {
    setHistoryUi({ canUndo: canUndoSvgHistory(next), canRedo: canRedoSvgHistory(next) })
  }

  function blurActiveEditable(): void {
    try {
      const active = document.activeElement as HTMLElement | null
      if (active && rootRef.current && rootRef.current.contains(active) && isEditableTarget(active)) {
        active.blur()
      }
    } catch {
      /* ignore */
    }
  }

  function recordMutation(coalesceKey?: string): void {
    const svg = svgRef.current
    if (!svg) return
    let snapshot = ''
    try {
      snapshot = serializeSvgElement(svg)
    } catch {
      return
    }
    const now = Date.now()
    const hist = historyRef.current
    const top = hist.entries[hist.index]
    if (snapshot !== top) {
      const last = coalesceRef.current
      let next: SvgHistoryState
      if (
        coalesceKey &&
        last &&
        last.key === coalesceKey &&
        now - last.ts < 1200 &&
        hist.index === hist.entries.length - 1
      ) {
        next = amendSvgHistory(hist, snapshot)
      } else {
        next = pushSvgHistory(hist, snapshot)
      }
      historyRef.current = next
      coalesceRef.current = coalesceKey ? { key: coalesceKey, ts: now } : null
      updateHistoryUi(next)
    } else if (!coalesceKey) {
      coalesceRef.current = null
    }
    setDirty(snapshot !== savedSnapshotRef.current)
    setRevision((v) => v + 1)
    setSaveError(null)
  }

  /* --------------------------- document loading --------------------------- */

  async function loadDocument(): Promise<void> {
    const seq = ++loadSeqRef.current
    setPhase('loading')
    setLoadError(null)
    setSourceMode(false)
    sourceModeRef.current = false
    setSourceText('')
    sourceTextRef.current = ''
    setSourceError(null)
    setTextEditBoth(null)
    setSaveError(null)
    setConflict(null)
    setSaveAsOpen(false)
    setSaveAsError(null)
    setCloseConfirmOpen(false)
    setDirty(false)
    selectElement(null)
    setSelBox(null)
    setInteraction('idle')
    dragRef.current = null
    coalesceRef.current = null
    svgRef.current = null
    pendingSvgRef.current = null
    savedRawSourceRef.current = null
    historyRef.current = createSvgHistory('')
    savedSnapshotRef.current = ''
    updateHistoryUi(historyRef.current)
    try {
      const res = await getSvgAsset(target.workspaceKey, target.path, target.sessionId)
      if (seq !== loadSeqRef.current) return
      if (!res || typeof res.content !== 'string') {
        setLoadError('服务返回的 SVG 内容为空')
        setPhase('error')
        return
      }
      const parsed = parseSvgContent(res.content)
      if (!parsed.ok) {
        setLoadError(parsed.error)
        setPhase('error')
        return
      }
      sanitizeSvgElement(parsed.svg)
      const svg = adoptSvgElement(parsed.svg)
      ensureSvgXmlns(svg)
      let snapshot = ''
      try {
        snapshot = serializeSvgElement(svg)
      } catch (error) {
        setLoadError(`SVG 序列化失败：${svgErrorMessage(error)}`)
        setPhase('error')
        return
      }
      hashRef.current = res.hash || ''
      mtimeRef.current = Number(res.mtime) || 0
      sizeRef.current = Number(res.size) || 0
      savedSnapshotRef.current = snapshot
      savedRawSourceRef.current = null
      historyRef.current = createSvgHistory(snapshot)
      updateHistoryUi(historyRef.current)
      setDirty(false)
      setNaturalSize(getSvgNaturalSize(svg))
      pendingSvgRef.current = { svg, reselectPath: null, fit: true }
      setDocVersion((v) => v + 1)
      setPhase('ready')
    } catch (error) {
      if (seq !== loadSeqRef.current) return
      setLoadError(svgErrorMessage(error))
      setPhase('error')
    }
  }

  function installDocument(svg: SVGSVGElement, opts: { reselectPath: string | null; fit: boolean; dirty: boolean }): void {
    ensureSvgXmlns(svg)
    pendingSvgRef.current = { svg, reselectPath: opts.reselectPath, fit: opts.fit }
    svgRef.current = null
    selectedRef.current = null
    setSelectedEl(null)
    setSelBox(null)
    setTextEditBoth(null)
    dragRef.current = null
    setInteraction('idle')
    setNaturalSize(getSvgNaturalSize(svg))
    setDocVersion((v) => v + 1)
    setDirty(opts.dirty)
    setSaveError(null)
    setRevision((v) => v + 1)
  }

  /* ------------------------------ text editing ---------------------------- */

  function openTextEdit(el: Element): void {
    const vp = viewportRef.current
    if (!vp) return
    const vr = vp.getBoundingClientRect()
    let rect: DOMRect
    try {
      rect = el.getBoundingClientRect()
    } catch {
      return
    }
    const width = clamp(rect.width + 48, 140, 320)
    const left = clamp(rect.left - vr.left, 6, Math.max(6, vr.width - width - 6))
    const top = clamp(rect.top - vr.top - 4, 6, Math.max(6, vr.height - 36))
    setTextEditBoth({ el, left, top, width, value: el.textContent ?? '' })
  }

  function commitTextEdit(): void {
    const edit = textEditRef.current
    if (!edit) return
    textEditRef.current = null
    setTextEdit(null)
    const svg = svgRef.current
    if (!svg || !svg.contains(edit.el) || edit.el === svg) return
    if ((edit.el.textContent ?? '') === edit.value) return
    try {
      edit.el.textContent = edit.value
    } catch {
      return
    }
    const path = cssPathForElement(edit.el, svg)
    recordMutation(`text:${path}`)
  }

  function cancelTextEdit(): void {
    textEditRef.current = null
    setTextEdit(null)
  }

  /* ------------------------------ inspector ------------------------------- */

  function applyInspectorField(field: string, value: string): void {
    const el = selectedRef.current
    const svg = svgRef.current
    if (!el || !svg || !svg.contains(el) || el === svg) return
    if (field === 'text') {
      if ((el.textContent ?? '') === value) return
      try {
        el.textContent = value
      } catch {
        return
      }
      recordMutation(`text:${selectedPath ?? ''}`)
      return
    }
    if (field === 'display') {
      applyInspectorFieldFor(el, 'display', value)
      return
    }
    const current = el.getAttribute(field) ?? ''
    if (current === value) return
    if (value === '') el.removeAttribute(field)
    else el.setAttribute(field, value)
    recordMutation(`${field}:${selectedPath ?? ''}`)
  }

  function deleteSelected(): void {
    const el = selectedRef.current
    const svg = svgRef.current
    if (!el || !svg || !svg.contains(el) || el === svg) return
    const parent = el.parentNode
    if (!parent) return
    try {
      parent.removeChild(el)
    } catch {
      return
    }
    selectElement(null)
    setSelBox(null)
    recordMutation()
  }

  function nudgeSelected(dx: number, dy: number): void {
    const el = selectedRef.current
    const svg = svgRef.current
    if (!el || !svg || !svg.contains(el) || el === svg) return
    const cur = el.getAttribute('transform')
    const next = nudgeTranslate(cur, dx, dy)
    try {
      if (next) el.setAttribute('transform', next)
      else el.removeAttribute('transform')
    } catch {
      return
    }
    recordMutation(`nudge:${selectedPath ?? ''}`)
  }

  function toggleElementVisibility(el: Element): void {
    const svg = svgRef.current
    if (!el || !svg || !svg.contains(el) || el === svg) return
    applyInspectorFieldFor(el, 'display', isElementHidden(el) ? 'visible' : 'none')
  }

  function applyInspectorFieldFor(el: Element, field: string, value: string): void {
    if (field === 'display') {
      const hide = value === 'none'
      if (hide === isElementHidden(el)) return
      if (hide) {
        el.setAttribute('display', 'none')
      } else {
        el.removeAttribute('display')
        const style = el.getAttribute('style')
        if (style && /(?:^|;)\s*display\s*:\s*none\s*(?:!important\s*)?(?:;|$)/i.test(style)) {
          const cleaned = style
            .replace(/(^|;)\s*display\s*:\s*none\s*(?:!important)?\s*(?=;|$)/gi, '$1')
            .replace(/;;+/g, ';')
            .replace(/^\s*;+|;+\s*$/g, '')
            .trim()
          if (cleaned) el.setAttribute('style', cleaned)
          else el.removeAttribute('style')
        }
      }
      recordMutation()
    }
  }

  /* ------------------------------ layers ---------------------------------- */

  function handleLayerSelect(node: SvgLayerNode): void {
    const svg = svgRef.current
    if (!svg) return
    const el = queryByCssPath(svg, node.path)
    if (!el || el === svg) return
    if (textEditRef.current) commitTextEdit()
    selectElement(el)
  }

  function handleLayerEye(node: SvgLayerNode, event: React.MouseEvent): void {
    event.stopPropagation()
    const svg = svgRef.current
    if (!svg) return
    const el = queryByCssPath(svg, node.path)
    if (!el || el === svg) return
    toggleElementVisibility(el)
  }

  function toggleLayerCollapsed(path: string): void {
    setCollapsedPaths((prev) => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  /* ------------------------------ undo / redo ----------------------------- */

  function stepHistory(direction: 'undo' | 'redo'): void {
    if (phaseRef.current !== 'ready' || sourceModeRef.current || savingRef.current) return
    if (saveAsOpenRef.current || closeConfirmRef.current) return
    if (textEditRef.current) return
    const hist = historyRef.current
    const next = direction === 'undo' ? undoSvgHistory(hist) : redoSvgHistory(hist)
    if (next === hist) return
    const snapshot = next.entries[next.index]
    if (snapshot === undefined) return
    const parsed = parseSvgContent(snapshot)
    if (!parsed.ok) {
      toast('历史快照无法解析，已忽略本次操作', 'error')
      return
    }
    sanitizeSvgElement(parsed.svg)
    const svg = adoptSvgElement(parsed.svg)
    ensureSvgXmlns(svg)
    const prevPath = currentSelectionPath()
    historyRef.current = next
    updateHistoryUi(next)
    coalesceRef.current = null
    savedRawSourceRef.current = null
    setSourceMode(false)
    sourceModeRef.current = false
    setSourceText('')
    sourceTextRef.current = ''
    setSourceError(null)
    installDocument(svg, {
      reselectPath: prevPath,
      fit: false,
      dirty: snapshot !== savedSnapshotRef.current,
    })
  }

  /* ------------------------------ source mode ----------------------------- */

  function enterSourceMode(): void {
    if (phaseRef.current !== 'ready' || sourceModeRef.current || savingRef.current) return
    if (textEditRef.current) commitTextEdit()
    const svg = svgRef.current
    if (!svg) return
    let text = ''
    try {
      text = serializeSvgElement(svg)
    } catch (error) {
      toast(`无法序列化 SVG 源码：${svgErrorMessage(error)}`, 'error')
      return
    }
    savedRawSourceRef.current = null
    setSourceError(null)
    setSourceText(text)
    sourceTextRef.current = text
    setSourceMode(true)
    sourceModeRef.current = true
    setDirty(text !== savedSnapshotRef.current)
  }

  function applySource(): void {
    if (phaseRef.current !== 'ready' || savingRef.current) return
    const text = sourceTextRef.current
    const parsed = parseSvgContent(text)
    if (!parsed.ok) {
      setSourceError(parsed.error)
      return
    }
    const sanitized = sanitizeSvgElement(parsed.svg)
    const svg = adoptSvgElement(parsed.svg)
    ensureSvgXmlns(svg)
    const prevPath = currentSelectionPath()
    let snapshot = ''
    try {
      snapshot = serializeSvgElement(svg)
    } catch (error) {
      setSourceError(`SVG 序列化失败：${svgErrorMessage(error)}`)
      return
    }
    const hist = pushSvgHistory(historyRef.current, snapshot)
    historyRef.current = hist
    updateHistoryUi(hist)
    coalesceRef.current = null
    savedRawSourceRef.current = null
    setSourceMode(false)
    sourceModeRef.current = false
    setSourceError(null)
    setSourceText('')
    sourceTextRef.current = ''
    installDocument(svg, {
      reselectPath: prevPath,
      fit: false,
      dirty: snapshot !== savedSnapshotRef.current,
    })
    if (sanitized.removedElements > 0 || sanitized.removedAttributes > 0) {
      toast('已清理的不安全 SVG 内容（脚本 / 事件属性 / 危险链接）', 'warning')
    }
  }

  function cancelSource(): void {
    if (savingRef.current) return
    setSourceMode(false)
    sourceModeRef.current = false
    setSourceError(null)
    setSourceText('')
    sourceTextRef.current = ''
    savedRawSourceRef.current = null
    const svg = svgRef.current
    if (svg) {
      try {
        setDirty(serializeSvgElement(svg) !== savedSnapshotRef.current)
      } catch {
        /* keep dirty */
      }
    }
  }

  function handleSourceChange(value: string): void {
    setSourceText(value)
    sourceTextRef.current = value
    setSourceError(null)
    const baseline = savedRawSourceRef.current ?? savedSnapshotRef.current
    setDirty(value !== baseline)
  }

  /* ------------------------------- saving --------------------------------- */

  function prepareContentForSave(): PreparedSave {
    if (sourceModeRef.current) {
      const text = sourceTextRef.current
      const parsed = parseSvgContent(text)
      if (!parsed.ok) return { ok: false, error: parsed.error }
      const sanitized = sanitizeSvgElement(parsed.svg)
      if (sanitized.removedElements > 0 || sanitized.removedAttributes > 0) {
        return {
          ok: false,
          error: '源码包含不安全的 SVG 内容（脚本、事件属性或 javascript: 链接），请移除后再保存',
        }
      }
      const svg = adoptSvgElement(parsed.svg)
      ensureSvgXmlns(svg)
      let canonical = ''
      try {
        canonical = serializeSvgElement(svg)
      } catch (error) {
        return { ok: false, error: `SVG 序列化失败：${svgErrorMessage(error)}` }
      }
      const content = /<svg\b[^>]*\bxmlns\s*=/i.test(text) ? text : canonical
      return { ok: true, content, canonical }
    }
    const svg = svgRef.current
    if (!svg) return { ok: false, error: '当前没有可保存的 SVG 文档' }
    try {
      const canonical = serializeSvgElement(svg)
      return { ok: true, content: canonical, canonical }
    } catch (error) {
      return { ok: false, error: `SVG 序列化失败：${svgErrorMessage(error)}` }
    }
  }

  function reportPreparedSaveFailure(error: string): void {
    if (sourceModeRef.current) setSourceError(error)
    setSaveError(error)
    toast(error, 'warning')
  }

  async function saveCurrent(): Promise<void> {
    if (phaseRef.current !== 'ready' || savingRef.current || saveAsBusyRef.current) return
    if (!dirtyRef.current) {
      toast('没有需要保存的修改', 'info')
      return
    }
    const prepared = prepareContentForSave()
    if (!prepared.ok) {
      reportPreparedSaveFailure(prepared.error)
      return
    }
    savingRef.current = true
    setSaving(true)
    setSaveError(null)
    setConflict(null)
    try {
      const res = await saveSvgAsset({
        workspace: target.workspaceKey,
        path: target.path,
        content: prepared.content,
        expected_hash: hashRef.current || undefined,
        board_id: target.boardId,
        node_id: target.nodeId,
        sessionId: target.sessionId,
      })
      hashRef.current = res.hash || hashRef.current
      mtimeRef.current = Number(res.mtime) || mtimeRef.current
      sizeRef.current = Number(res.size) || sizeRef.current
      savedSnapshotRef.current = prepared.canonical
      savedRawSourceRef.current = sourceModeRef.current ? prepared.content : null
      setDirty(false)
      setConflict(null)
      setSaveError(null)
      toast('已保存到工作区', 'success')
      try {
        onSavedRef.current?.({
          path: target.path,
          hash: res.hash,
          mtime: Number(res.mtime) || 0,
          size: Number(res.size) || 0,
        })
      } catch (error) {
        console.error('[dsh-weaveflow] onSaved 回调异常', error)
      }
    } catch (error) {
      const message = svgErrorMessage(error)
      if (isSvgConflictError(error)) {
        setConflict({ message })
        toast('保存冲突：文件已被其他会话或磁盘上的新版本修改', 'error')
      } else {
        setSaveError(message)
        toast(`保存失败：${message}`, 'error')
      }
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  async function reloadLatest(): Promise<void> {
    if (savingRef.current) return
    setConflict(null)
    setSaveError(null)
    await loadDocument()
  }

  async function overwriteSave(): Promise<void> {
    if (phaseRef.current !== 'ready' || savingRef.current || saveAsBusyRef.current) return
    const prepared = prepareContentForSave()
    if (!prepared.ok) {
      reportPreparedSaveFailure(prepared.error)
      return
    }
    savingRef.current = true
    setSaving(true)
    setSaveError(null)
    try {
      const res = await saveSvgAsset({
        workspace: target.workspaceKey,
        path: target.path,
        content: prepared.content,
        board_id: target.boardId,
        node_id: target.nodeId,
        sessionId: target.sessionId,
      })
      hashRef.current = res.hash || hashRef.current
      mtimeRef.current = Number(res.mtime) || mtimeRef.current
      sizeRef.current = Number(res.size) || sizeRef.current
      savedSnapshotRef.current = prepared.canonical
      savedRawSourceRef.current = sourceModeRef.current ? prepared.content : null
      setDirty(false)
      setConflict(null)
      setSaveError(null)
      toast('已用当前版本覆盖保存（服务端已备份旧版本）', 'success')
      try {
        onSavedRef.current?.({
          path: target.path,
          hash: res.hash,
          mtime: Number(res.mtime) || 0,
          size: Number(res.size) || 0,
        })
      } catch (error) {
        console.error('[dsh-weaveflow] onSaved 回调异常', error)
      }
    } catch (error) {
      const message = svgErrorMessage(error)
      setSaveError(message)
      toast(`覆盖保存失败：${message}`, 'error')
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  function openSaveAsDialog(): void {
    if (phaseRef.current !== 'ready' || savingRef.current || saveAsBusyRef.current) return
    setSaveAsPath(suggestNewSvgPath(target.path))
    setSaveAsError(null)
    setSaveAsOpen(true)
  }

  function closeSaveAsDialog(): void {
    if (saveAsBusyRef.current) return
    setSaveAsOpen(false)
    setSaveAsError(null)
  }

  async function confirmSaveAs(): Promise<void> {
    if (saveAsBusyRef.current || savingRef.current) return
    const validation = validateSvgTargetPath(saveAsPath)
    if (!validation.ok) {
      setSaveAsError(validation.error)
      return
    }
    const newPath = validation.path
    const normalizedCurrent = target.path.replace(/\\/g, '/').replace(/^\.\//, '')
    if (newPath === normalizedCurrent) {
      setSaveAsError('新路径不能与原文件相同，请换一个文件名')
      return
    }
    const prepared = prepareContentForSave()
    if (!prepared.ok) {
      if (sourceModeRef.current) setSourceError(prepared.error)
      setSaveAsOpen(false)
      setSaveError(prepared.error)
      toast(prepared.error, 'warning')
      return
    }
    saveAsBusyRef.current = true
    setSaveAsBusy(true)
    setSaveAsError(null)
    try {
      // The write endpoint overwrites an existing file (keeping a backup) when
      // no expected_hash is supplied; probe first so "save as new" never
      // silently clobbers another file.
      let existing = false
      try {
        await getSvgAsset(target.workspaceKey, newPath, target.sessionId)
        existing = true
      } catch {
        existing = false
      }
      if (existing) {
        saveAsBusyRef.current = false
        setSaveAsBusy(false)
        setSaveAsError(`目标文件已存在：${newPath}，请换一个文件名（例如 ${suggestNewSvgPath(newPath)}）`)
        return
      }
      const res = await saveSvgAsset({
        workspace: target.workspaceKey,
        path: newPath,
        content: prepared.content,
        board_id: target.boardId,
        node_id: target.nodeId,
        sessionId: target.sessionId,
      })
      saveAsBusyRef.current = false
      setSaveAsBusy(false)
      setSaveAsOpen(false)
      toast(`已另存为 ${newPath}`, 'success')
      try {
        onSavedRef.current?.({
          path: newPath,
          hash: res.hash,
          mtime: Number(res.mtime) || 0,
          size: Number(res.size) || 0,
          savedAsNew: true,
        })
      } catch (error) {
        console.error('[dsh-weaveflow] onSaved 回调异常', error)
      }
    } catch (error) {
      const message = svgErrorMessage(error)
      if (isSvgConflictError(error)) {
        setSaveAsError(`目标文件 ${newPath} 已存在或发生冲突，请调整文件名后重试（${message}）`)
      } else {
        setSaveAsError(message)
      }
      toast(`另存失败：${message}`, 'error')
    } finally {
      saveAsBusyRef.current = false
      setSaveAsBusy(false)
    }
  }

  /* ------------------------------ close flow ------------------------------ */

  function requestClose(): void {
    if (hasBlockingModal()) return
    if (closeConfirmRef.current) {
      setCloseConfirmOpen(false)
      closeConfirmRef.current = false
      return
    }
    if (saveAsOpenRef.current) {
      closeSaveAsDialog()
      return
    }
    if (textEditRef.current) {
      cancelTextEdit()
      return
    }
    try {
      const active = document.activeElement as HTMLElement | null
      if (active && rootRef.current && rootRef.current.contains(active) && isEditableTarget(active)) {
        const tag = (active.tagName || '').toUpperCase()
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || active.isContentEditable) return
      }
    } catch {
      /* ignore */
    }
    if (dirtyRef.current && phaseRef.current === 'ready') {
      setCloseConfirmOpen(true)
      closeConfirmRef.current = true
      return
    }
    onCloseRef.current()
  }

  function discardAndClose(): void {
    setCloseConfirmOpen(false)
    closeConfirmRef.current = false
    onCloseRef.current()
  }

  useModalEscape(() => requestClose(), true)

  /* ----------------------------- selection box ---------------------------- */

  function measureSelectionBox(): SelBox | null {
    const el = selectedRef.current
    const vp = viewportRef.current
    if (!el || !vp) return null
    let rect: DOMRect
    try {
      rect = el.getBoundingClientRect()
    } catch {
      return null
    }
    if (!rect || (rect.width <= 0 && rect.height <= 0)) return null
    const vr = vp.getBoundingClientRect()
    let x = rect.left - vr.left
    let y = rect.top - vr.top
    let w = rect.width
    let h = rect.height
    if (w < 6) {
      x -= (6 - w) / 2
      w = 6
    }
    if (h < 6) {
      y -= (6 - h) / 2
      h = 6
    }
    return { x, y, width: w, height: h }
  }

  function syncSelBoxNow(): void {
    const next = measureSelectionBox()
    setSelBox((prev) => {
      if (prev === next) return prev
      if (
        prev &&
        next &&
        Math.abs(prev.x - next.x) < 0.5 &&
        Math.abs(prev.y - next.y) < 0.5 &&
        Math.abs(prev.width - next.width) < 0.5 &&
        Math.abs(prev.height - next.height) < 0.5
      ) {
        return prev
      }
      return next
    })
  }

  /* -------------------------- pan / zoom controls -------------------------- */

  function zoomBy(factor: number): void {
    const vp = viewportRef.current
    if (!vp) return
    const rect = vp.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return
    const cur = viewRef.current
    applyView(zoomAtPoint(cur, cur.zoom * factor, rect.width / 2, rect.height / 2))
  }

  function resetZoom(): void {
    const vp = viewportRef.current
    if (!vp) return
    const rect = vp.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return
    applyView(zoomAtPoint(viewRef.current, 1, rect.width / 2, rect.height / 2))
  }

  function fitToStage(): void {
    const vp = viewportRef.current
    const svg = svgRef.current
    if (!vp || !svg) return
    const rect = vp.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return
    const natural = getSvgNaturalSize(svg)
    setNaturalSize(natural)
    applyView(computeFitView(natural.width, natural.height, rect.width, rect.height, 26))
  }

  /* --------------------------- pointer interaction ------------------------- */

  function startPan(event: React.PointerEvent<HTMLDivElement>, clearOnClick: boolean): void {
    const vp = viewportRef.current
    if (!vp) return
    const cur = viewRef.current
    dragRef.current = {
      kind: 'pan',
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startPanX: cur.panX,
      startPanY: cur.panY,
      moved: false,
      clearOnClick,
    }
    try {
      vp.setPointerCapture(event.pointerId)
    } catch {
      /* ignore */
    }
  }

  function handlePointerDown(event: React.PointerEvent<HTMLDivElement>): void {
    if (phase !== 'ready' || sourceMode) return
    if (event.button !== 0 && event.button !== 1) return
    const targetEl = event.target as Element | null
    if (!targetEl) return
    if (textEdit) {
      const input = textInputRef.current
      if (input && (targetEl === input || (typeof targetEl.closest === 'function' && targetEl.closest('.cc-svg-text-input')))) {
        return
      }
      commitTextEdit()
    }
    blurActiveEditable()
    const vp = viewportRef.current
    if (!vp) return
    const svg = svgRef.current
    let hit: Element | null = null
    if (svg && svg.contains(targetEl)) hit = findSelectableElement(targetEl, svg)
    const panButton = event.button === 1 || (event.button === 0 && spaceRef.current)
    if (panButton || (event.button === 0 && !hit)) {
      event.preventDefault()
      const clearOnClick = event.button === 0 && !hit && !spaceRef.current
      startPan(event, clearOnClick)
      return
    }
    if (event.button !== 0 || !hit || !svg) return
    selectElement(hit)
    const startUser = clientToSvgPoint(svg, event.clientX, event.clientY)
    if (!startUser) return
    const startTransform = hit.getAttribute('transform')
    dragRef.current = {
      kind: 'element',
      pointerId: event.pointerId,
      el: hit,
      startX: event.clientX,
      startY: event.clientY,
      startUser,
      startTransform,
      startTranslate: parseTranslate(startTransform),
      moved: false,
    }
    // NOTE: do NOT capture the pointer here. Capturing on pointerdown retargets
    // the click/dblclick to the viewport, which would break native double-click
    // text editing (the dblclick target must stay the <text>/<tspan> element).
    // Capture is deferred until the pointer actually moves past the drag threshold.
  }

  function handlePointerMove(event: React.PointerEvent<HTMLDivElement>): void {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    const dx = event.clientX - drag.startX
    const dy = event.clientY - drag.startY
    if (drag.kind === 'pan') {
      if (!drag.moved) {
        if (Math.hypot(dx, dy) < 3) return
        drag.moved = true
        setInteraction('panning')
      }
      applyView({
        ...viewRef.current,
        panX: drag.startPanX + dx,
        panY: drag.startPanY + dy,
      })
      return
    }
    const svg = svgRef.current
    if (!svg) return
    if (!drag.moved) {
      if (Math.hypot(dx, dy) < 3) return
      drag.moved = true
      try {
        viewportRef.current?.setPointerCapture(drag.pointerId)
      } catch {
        /* ignore */
      }
      setInteraction('dragging')
    }
    const curPoint = clientToSvgPoint(svg, event.clientX, event.clientY)
    if (!curPoint) return
    const tx = drag.startTranslate.x + (curPoint.x - drag.startUser.x)
    const ty = drag.startTranslate.y + (curPoint.y - drag.startUser.y)
    const nextTransform = withTranslation(drag.startTransform, tx, ty)
    try {
      if (nextTransform) drag.el.setAttribute('transform', nextTransform)
      else drag.el.removeAttribute('transform')
    } catch {
      return
    }
    syncSelBoxNow()
  }

  function endPointer(event: React.PointerEvent<HTMLDivElement>, cancelled: boolean): void {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    dragRef.current = null
    const vp = viewportRef.current
    try {
      if (vp && typeof vp.hasPointerCapture === 'function' && vp.hasPointerCapture(event.pointerId)) {
        vp.releasePointerCapture(event.pointerId)
      }
    } catch {
      /* ignore */
    }
    setInteraction('idle')
    if (drag.kind === 'pan') {
      if (!cancelled && drag.clearOnClick && !drag.moved) {
        selectElement(null)
        setSelBox(null)
      }
      return
    }
    if (drag.moved) {
      recordMutation()
    }
  }

  function handleDoubleClick(event: React.MouseEvent<HTMLDivElement>): void {
    if (phase !== 'ready' || sourceMode) return
    const svg = svgRef.current
    if (!svg) return
    const textEl = resolveTextTarget(event.target, svg)
    if (!textEl) return
    event.preventDefault()
    event.stopPropagation()
    selectElement(textEl)
    openTextEdit(textEl)
  }

  /* ------------------------------- AI handoff ------------------------------ */

  function sendSelectionToAi(): void {
    const svg = svgRef.current
    const el = selectedRef.current
    if (!svg || !el || !svg.contains(el) || el === svg) return
    const cssPath = cssPathForElement(el, svg)
    const tag = (el.localName || el.tagName || '').toLowerCase()
    let snippet = ''
    try {
      snippet = new XMLSerializer().serializeToString(el)
    } catch {
      snippet = ''
    }
    const payload = describeSvgSelectionForAi(
      { path: target.path, nodeId: target.nodeId, outputId: target.outputId },
      {
        cssPath,
        elementId: el.getAttribute('id'),
        snippet: truncateSvgSnippet(snippet, AI_SNIPPET_MAX),
        text: tag === 'text' || tag === 'tspan' ? el.textContent ?? '' : null,
        tag,
      },
    )
    try {
      onSendToAiRef.current(payload)
    } catch (error) {
      console.error('[dsh-weaveflow] onSendToAi 回调异常', error)
      toast('打开 AI 修改面板失败', 'error')
    }
  }

  /* ------------------------------- keyboard -------------------------------- */

  function handleKeyDown(event: KeyboardEvent): void {
    const mod = event.metaKey || event.ctrlKey
    const key = event.key
    const lower = key.toLowerCase()
    const saveShortcut = mod && !event.altKey && lower === 's'

    // While an overlay dialog (e.g. the Assign popover opened by the AI handoff)
    // sits above the editor, ignore every shortcut except suppressing the
    // browser's own Ctrl/Cmd+S save dialog.
    if (hasBlockingModal()) {
      if (saveShortcut) event.preventDefault()
      return
    }
    if (phaseRef.current !== 'ready') {
      if (saveShortcut) event.preventDefault()
      return
    }

    // Ctrl/Cmd+S works in canvas mode, source mode and inspector inputs.
    if (saveShortcut) {
      event.preventDefault()
      if (saveAsOpenRef.current || closeConfirmRef.current) return
      void saveCurrent()
      return
    }
    if (sourceModeRef.current) return
    if (saveAsOpenRef.current || closeConfirmRef.current) return
    if (textEditRef.current) return
    if (isEditableTarget(event.target)) return

    // Space-to-pan must be handled even when the host app (or another global
    // shortcut layer) already called preventDefault on the keydown to stop page
    // scrolling; that is why the defaultPrevented guard is checked after this.
    if (!mod && !event.altKey && (event.code === 'Space' || key === ' ')) {
      const targetEl = event.target as Element | null
      const interactive =
        targetEl && typeof targetEl.closest === 'function'
          ? targetEl.closest('button, a, input, textarea, select, [contenteditable="true"], [role="button"]')
          : null
      if (interactive) return
      event.preventDefault()
      if (!spaceRef.current) {
        spaceRef.current = true
        setSpaceHeld(true)
      }
      return
    }

    if (event.defaultPrevented) return

    if (mod && !event.altKey) {
      if (lower === 'z') {
        event.preventDefault()
        stepHistory(event.shiftKey ? 'redo' : 'undo')
        return
      }
      if (lower === 'y') {
        event.preventDefault()
        stepHistory('redo')
        return
      }
      return
    }
    if (event.altKey) return
    if (dragRef.current) return
    if (key === 'Delete' || key === 'Backspace') {
      if (selectedRef.current) {
        event.preventDefault()
        deleteSelected()
      }
      return
    }
    if (key.startsWith('Arrow')) {
      if (!selectedRef.current) return
      const step = event.shiftKey ? 10 : 1
      let dx = 0
      let dy = 0
      if (key === 'ArrowLeft') dx = -step
      else if (key === 'ArrowRight') dx = step
      else if (key === 'ArrowUp') dy = -step
      else if (key === 'ArrowDown') dy = step
      else return
      event.preventDefault()
      nudgeSelected(dx, dy)
    }
  }

  function handleKeyUp(event: KeyboardEvent): void {
    if (event.code === 'Space' || event.key === ' ') {
      if (spaceRef.current) {
        spaceRef.current = false
        setSpaceHeld(false)
      }
    }
  }

  function handleWindowBlur(): void {
    if (spaceRef.current) {
      spaceRef.current = false
      setSpaceHeld(false)
    }
    const drag = dragRef.current
    if (!drag) return
    dragRef.current = null
    setInteraction('idle')
    if (drag.kind === 'element' && drag.moved) {
      // Commit a drag interrupted by window blur so the moved element stays dirty/undoable.
      recordMutation()
    }
  }

  function handleWheel(event: WheelEvent): void {
    if (event.defaultPrevented) return
    if (hasBlockingModal()) {
      event.preventDefault()
      return
    }
    if (phaseRef.current !== 'ready' || sourceModeRef.current) return
    const drag = dragRef.current
    if ((drag && drag.kind === 'element') || textEditRef.current) {
      event.preventDefault()
      return
    }
    const el = viewportRef.current
    if (!el) return
    event.preventDefault()
    const rect = el.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return
    const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 400 : 1
    const factor = wheelZoomFactor(event.deltaY * scale)
    const cur = viewRef.current
    const next = zoomAtPoint(cur, clamp(cur.zoom * factor, ZOOM_MIN, ZOOM_MAX), event.clientX - rect.left, event.clientY - rect.top)
    applyView(next)
  }

  latestRef.current.handleKeyDown = handleKeyDown
  latestRef.current.handleKeyUp = handleKeyUp
  latestRef.current.handleWheel = handleWheel
  latestRef.current.handleBlur = handleWindowBlur

  /* -------------------------------- effects -------------------------------- */

  // Load on mount / when the target file changes.
  useEffect(() => {
    void loadDocument()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target.workspaceKey, target.path, target.sessionId])

  useEffect(() => {
    return () => {
      loadSeqRef.current++
    }
  }, [])

  // Global keyboard shortcuts while the editor is mounted.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => latestRef.current.handleKeyDown(event)
    const onKeyUp = (event: KeyboardEvent) => latestRef.current.handleKeyUp(event)
    const onBlur = () => latestRef.current.handleBlur()
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('blur', onBlur)
    }
  }, [])

  // Wheel zoom around cursor (non-passive so the page does not scroll).
  useEffect(() => {
    if (phase !== 'ready') return
    const el = viewportRef.current
    if (!el) return
    const onWheel = (event: WheelEvent) => latestRef.current.handleWheel(event)
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [phase])

  // Mount the pending sanitized SVG DOM into the canvas wrapper.
  useLayoutEffect(() => {
    if (phase !== 'ready') return
    const host = canvasRef.current
    const pending = pendingSvgRef.current
    if (!host || !pending) return
    pendingSvgRef.current = null
    const svg = pending.svg
    svgRef.current = svg
    try {
      host.replaceChildren(svg)
    } catch {
      while (host.firstChild) host.removeChild(host.firstChild)
      host.appendChild(svg)
    }
    let found: Element | null = null
    if (pending.reselectPath) {
      const resolved = queryByCssPath(svg, pending.reselectPath)
      if (resolved && resolved !== svg) found = resolved
    }
    selectedRef.current = found
    setSelectedEl(found)
    setRevision((v) => v + 1)
    if (pending.fit) {
      const applyFit = (): boolean => {
        const vp = viewportRef.current
        const rect = vp ? vp.getBoundingClientRect() : null
        if (!rect || rect.width <= 0 || rect.height <= 0) return false
        const current = svgRef.current ?? svg
        const natural = getSvgNaturalSize(current)
        applyView(computeFitView(natural.width, natural.height, rect.width, rect.height, 26))
        return true
      }
      if (!applyFit()) {
        try {
          requestAnimationFrame(() => {
            if (phaseRef.current === 'ready') applyFit()
          })
        } catch {
          /* ignore */
        }
      }
    }
    syncSelBoxNow()
    try {
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => {
          if (phaseRef.current === 'ready' && !sourceModeRef.current) syncSelBoxNow()
        })
      }
    } catch {
      /* ignore */
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, docVersion])

  // Keep the screen-space selection box in sync with view / selection / DOM edits.
  useLayoutEffect(() => {
    if (phase !== 'ready' || sourceMode) return
    syncSelBoxNow()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, sourceMode, docVersion, view, selectedEl, revision])

  // Focus the inline text input when it opens.
  useEffect(() => {
    if (!textEdit) return
    const input = textInputRef.current
    if (input) {
      try {
        input.focus()
        input.select()
      } catch {
        /* ignore */
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [textEdit?.el])

  /* -------------------------------- helpers -------------------------------- */

  const canUndo = historyUi.canUndo && !sourceMode && !saving
  const canRedo = historyUi.canRedo && !sourceMode && !saving
  const saveDisabled = !dirty || saving || phase !== 'ready'
  const sourceToggleDisabled = saving || phase !== 'ready'
  const saveAsDisabled = saving || saveAsBusy || phase !== 'ready'
  const aiDisabled = !hasSelection || sourceMode || phase !== 'ready'
  const layerCount = countSvgLayers(layers)

  const renderLayerNodes = (nodes: SvgLayerNode[]): React.ReactNode[] => {
    const out: React.ReactNode[] = []
    for (const node of nodes) {
      const collapsed = collapsedPaths.has(node.path)
      const isSelected = selectedPath === node.path
      out.push(
        <React.Fragment key={node.path}>
          <div
            className={cn('cc-svg-layer-row', isSelected && 'is-selected', node.hidden && 'is-hidden')}
            data-layer-path={node.path}
            data-layer-tag={node.tag}
            data-selected={isSelected ? 'true' : 'false'}
            data-hidden={node.hidden ? 'true' : 'false'}
            role="treeitem"
            aria-selected={isSelected}
            aria-expanded={node.container ? !collapsed : undefined}
            aria-label={`${node.tag}${node.id ? ` #${node.id}` : ''}${node.text ? ` ${node.text}` : ''}`}
            style={{ paddingLeft: 5 + node.depth * 11 }}
            title={node.path}
            onClick={() => handleLayerSelect(node)}
          >
            {node.container ? (
              <button
                type="button"
                className="cc-svg-layer-chevron"
                aria-label={collapsed ? '展开图层' : '折叠图层'}
                title={collapsed ? '展开' : '折叠'}
                onClick={(event) => {
                  event.stopPropagation()
                  toggleLayerCollapsed(node.path)
                }}
              >
                {collapsed ? <IconChevronRight size={11} /> : <IconChevronDown size={11} />}
              </button>
            ) : (
              <span className="cc-svg-layer-chevron cc-svg-layer-chevron-spacer" aria-hidden="true" />
            )}
            <span className="cc-svg-layer-tag">{node.tag}</span>
            {node.id ? <span className="cc-svg-layer-id">#{node.id}</span> : null}
            {node.text ? <span className="cc-svg-layer-text">{node.text}</span> : null}
            <button
              type="button"
              className="cc-svg-layer-eye"
              title={node.hidden ? '显示该图层' : '隐藏该图层'}
              aria-label={node.hidden ? `显示图层 ${node.label}` : `隐藏图层 ${node.label}`}
              aria-pressed={node.hidden}
              onClick={(event) => handleLayerEye(node, event)}
            >
              {node.hidden ? <IconEyeOff size={12} /> : <IconEye size={12} />}
            </button>
          </div>
          {node.container && !collapsed ? renderLayerNodes(node.children) : null}
        </React.Fragment>,
      )
    }
    return out
  }

  /* --------------------------------- render -------------------------------- */

  return (
    <div
      ref={rootRef}
      className={cn('cc-svg-editor', sourceMode && 'cc-svg-editor-source')}
      role="dialog"
      aria-modal="true"
      aria-label={`SVG 编辑器：${basename(target.path)}`}
      data-testid="cc-svg-editor"
      data-path={target.path}
      data-phase={phase}
      data-dirty={dirty ? 'true' : 'false'}
      data-saving={saving ? 'true' : 'false'}
      data-source-mode={sourceMode ? 'true' : 'false'}
      data-selection-path={selectedPath ?? ''}
      data-selected-tag={selectedTag ?? ''}
    >
      <header className="cc-svg-topbar">
        <div className="cc-svg-title-wrap">
          <span className="cc-svg-title-icon" aria-hidden="true">
            <IconSvg size={15} />
          </span>
          <div className="cc-svg-title-block">
            <div className="cc-svg-title-row">
              <span className="cc-svg-filename" title={target.path}>
                {basename(target.path)}
              </span>
              <span
                className={cn('cc-svg-dirty-dot', dirty && 'is-dirty')}
                data-testid="cc-svg-dirty-dot"
                aria-hidden="true"
              />
              <span className={cn('cc-svg-status', dirty && 'is-dirty')} data-testid="cc-svg-status">
                {phase === 'loading' ? '加载中…' : saving ? '保存中…' : dirty ? '未保存' : '已保存'}
              </span>
            </div>
            <div className="cc-svg-path" title={target.path}>
              {target.path}
              {target.nodeTitle ? ` · ${target.nodeTitle}` : ''}
            </div>
          </div>
        </div>

        <div className="cc-svg-tools" role="toolbar" aria-label="SVG 编辑工具">
          <div className="cc-svg-tool-group">
            <button
              type="button"
              className={cn('cc-btn cc-btn-sm cc-btn-ghost cc-btn-icon cc-svg-panel-toggle cc-svg-toggle-layers', layersOpen && 'cc-btn-active')}
              title={layersOpen ? '隐藏图层面板' : '显示图层面板'}
              aria-label={layersOpen ? '隐藏图层面板' : '显示图层面板'}
              aria-pressed={layersOpen}
              onClick={() => setLayersOpen((v) => !v)}
            >
              <IconLayers size={14} />
            </button>
            <button
              type="button"
              className={cn('cc-btn cc-btn-sm cc-btn-ghost cc-btn-icon cc-svg-panel-toggle cc-svg-toggle-inspector', inspectorOpen && 'cc-btn-active')}
              title={inspectorOpen ? '隐藏属性面板' : '显示属性面板'}
              aria-label={inspectorOpen ? '隐藏属性面板' : '显示属性面板'}
              aria-pressed={inspectorOpen}
              onClick={() => setInspectorOpen((v) => !v)}
            >
              <IconPencil size={14} />
            </button>
          </div>
          <span className="cc-svg-tool-sep" aria-hidden="true" />
          <div className="cc-svg-tool-group">
            <button
              type="button"
              className="cc-btn cc-btn-sm cc-btn-ghost cc-btn-icon cc-svg-undo"
              title={sourceMode ? '源码模式下请使用文本框内撤销' : '撤销 (Ctrl+Z)'}
              aria-label="撤销"
              disabled={!canUndo}
              onClick={() => stepHistory('undo')}
            >
              <IconUndo size={14} />
            </button>
            <button
              type="button"
              className="cc-btn cc-btn-sm cc-btn-ghost cc-btn-icon cc-svg-redo"
              title={sourceMode ? '源码模式下请使用文本框内重做' : '重做 (Ctrl+Shift+Z / Ctrl+Y)'}
              aria-label="重做"
              disabled={!canRedo}
              onClick={() => stepHistory('redo')}
            >
              <IconRedo size={14} />
            </button>
            <button
              type="button"
              className={cn('cc-btn cc-btn-sm cc-btn-ghost cc-svg-source-toggle', sourceMode && 'cc-btn-active')}
              title={sourceMode ? '校验源码并返回画布' : '源码模式：直接编辑 SVG XML'}
              aria-label={sourceMode ? '返回画布' : '编辑 SVG 源码'}
              aria-pressed={sourceMode}
              disabled={sourceToggleDisabled}
              onClick={() => {
                if (sourceMode) applySource()
                else enterSourceMode()
              }}
            >
              <IconCode size={14} />
              <span className="cc-svg-tool-label">{sourceMode ? '返回画布' : '源码'}</span>
            </button>
          </div>
          <span className="cc-svg-tool-sep" aria-hidden="true" />
          <div className="cc-svg-tool-group">
            <button
              type="button"
              className="cc-btn cc-btn-sm cc-svg-save-as"
              title="另存为新版本..."
              aria-label="另存为新版本"
              disabled={saveAsDisabled}
              onClick={openSaveAsDialog}
            >
              <IconCopy size={14} />
              <span className="cc-svg-tool-label">另存为</span>
            </button>
            <button
              type="button"
              className="cc-btn cc-btn-sm cc-btn-primary cc-svg-save"
              title={dirty ? '保存到工作区 (Ctrl+S)' : '没有未保存的修改'}
              aria-label="保存到工作区"
              disabled={saveDisabled}
              onClick={() => void saveCurrent()}
            >
              {saving ? <Spinner size={12} /> : <IconSave size={14} />}
              <span className="cc-svg-tool-label">{saving ? '保存中…' : '保存'}</span>
            </button>
            <button
              type="button"
              className="cc-btn cc-btn-sm cc-svg-ai"
              title={hasSelection ? '选中元素交给 AI 改' : '先在画布或图层中选中一个图元，再交给 AI 修改'}
              aria-label="选中元素交给 AI 改"
              disabled={aiDisabled}
              onClick={sendSelectionToAi}
            >
              <IconSend size={14} />
              <span className="cc-svg-tool-label">交给 AI 改</span>
            </button>
          </div>
          <span className="cc-svg-tool-sep" aria-hidden="true" />
          <button
            type="button"
            className="cc-btn cc-btn-sm cc-btn-ghost cc-btn-icon cc-svg-close"
            title="关闭 (Esc)"
            aria-label="关闭 SVG 编辑器"
            onClick={() => requestClose()}
          >
            <IconClose size={15} />
          </button>
        </div>
      </header>

      {conflict ? (
        <div className="cc-svg-banner cc-svg-conflict" role="alert" data-testid="cc-svg-conflict">
          <span className="cc-svg-banner-icon" aria-hidden="true">
            <IconAlert size={15} />
          </span>
          <div className="cc-svg-banner-text">
            <strong>保存冲突：文件已被其他会话或磁盘上的新版本修改。</strong>
            <span className="cc-svg-banner-msg">{conflict.message}</span>
            <span className="cc-svg-banner-hint">
              你的当前修改仍在编辑器中。重新加载最新版本会丢弃未保存的修改；覆盖保存会用当前内容覆盖磁盘文件（服务端会保留旧版本备份）。
            </span>
          </div>
          <div className="cc-svg-banner-actions">
            <button
              type="button"
              className="cc-btn cc-btn-sm cc-svg-conflict-reload"
              title="放弃当前未保存修改并加载磁盘最新版本"
              disabled={saving}
              onClick={() => void reloadLatest()}
            >
              <IconRefresh size={13} />
              重新加载最新版本
            </button>
            <button
              type="button"
              className="cc-btn cc-btn-sm cc-btn-primary cc-svg-conflict-overwrite"
              title="用当前编辑内容覆盖磁盘文件"
              disabled={saving}
              onClick={() => void overwriteSave()}
            >
              用我的版本覆盖保存
            </button>
            <button
              type="button"
              className="cc-btn cc-btn-sm cc-btn-ghost cc-btn-icon"
              title="关闭冲突提示"
              aria-label="关闭冲突提示"
              disabled={saving}
              onClick={() => setConflict(null)}
            >
              <IconClose size={13} />
            </button>
          </div>
        </div>
      ) : null}

      {saveError ? (
        <div className="cc-svg-banner cc-svg-error-banner" role="alert" data-testid="cc-svg-save-error">
          <span className="cc-svg-banner-icon" aria-hidden="true">
            <IconAlert size={15} />
          </span>
          <span className="cc-svg-banner-text">{saveError}</span>
          <button
            type="button"
            className="cc-btn cc-btn-sm cc-btn-ghost cc-btn-icon"
            title="关闭错误提示"
            aria-label="关闭错误提示"
            onClick={() => setSaveError(null)}
          >
            <IconClose size={13} />
          </button>
        </div>
      ) : null}

      {phase === 'loading' ? (
        <div className="cc-svg-center cc-svg-loading" role="status" data-testid="cc-svg-loading">
          <div className="cc-svg-loading-card">
            <Spinner size={20} />
            <div className="cc-svg-loading-title">正在打开 SVG…</div>
            <div className="cc-svg-loading-sub">{target.path}</div>
          </div>
        </div>
      ) : null}

      {phase === 'error' ? (
        <div className="cc-svg-center cc-svg-error" role="alert" data-testid="cc-svg-load-error">
          <div className="cc-svg-error-card">
            <div className="cc-svg-error-icon" aria-hidden="true">
              <IconAlert size={22} />
            </div>
            <div className="cc-svg-error-title">无法打开 SVG</div>
            <div className="cc-svg-error-message">{loadError ?? '加载失败'}</div>
            <div className="cc-svg-error-path">{target.path}</div>
            <div className="cc-svg-error-actions">
              <button
                type="button"
                className="cc-btn cc-btn-sm cc-btn-primary cc-svg-retry"
                onClick={() => void loadDocument()}
              >
                <IconRefresh size={13} />
                重试
              </button>
              <button
                type="button"
                className="cc-btn cc-btn-sm cc-btn-ghost cc-svg-error-close"
                onClick={() => onCloseRef.current()}
              >
                关闭
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {phase === 'ready' ? (
        <>
          <div
            className="cc-svg-body"
            data-testid="cc-svg-body"
            data-layers={layersOpen ? 'open' : 'closed'}
            data-inspector={inspectorOpen ? 'open' : 'closed'}
            style={{ display: sourceMode ? 'none' : undefined }}
          >
            <aside
              className={cn('cc-svg-layers', !layersOpen && 'is-collapsed')}
              data-testid="cc-svg-layers"
              aria-label="SVG 图层"
            >
              <div className="cc-svg-panel-head">
                <div className="cc-svg-panel-title">
                  <IconLayers size={13} />
                  <span>图层</span>
                  <span className="cc-svg-panel-count">{layerCount}</span>
                </div>
                <button
                  type="button"
                  className="cc-svg-panel-collapse"
                  title="隐藏图层面板"
                  aria-label="隐藏图层面板"
                  onClick={() => setLayersOpen(false)}
                >
                  <IconClose size={12} />
                </button>
              </div>
              <div className="cc-svg-layers-body" role="tree" aria-label="SVG 图层树">
                {layers.length === 0 ? (
                  <div className="cc-svg-panel-empty">这个 SVG 还没有可编辑的图元</div>
                ) : (
                  renderLayerNodes(layers)
                )}
              </div>
            </aside>

            <section className="cc-svg-stage" data-testid="cc-svg-stage" aria-label="SVG 画布">
              <div
                ref={viewportRef}
                className={cn(
                  'cc-svg-viewport',
                  spaceHeld && 'is-space',
                  interaction === 'panning' && 'is-panning',
                  interaction === 'dragging' && 'is-dragging',
                )}
                data-testid="cc-svg-viewport"
                data-bg={bg}
                onPointerDown={handlePointerDown}
                onPointerMove={handlePointerMove}
                onPointerUp={(event) => endPointer(event, false)}
                onPointerCancel={(event) => endPointer(event, true)}
                onDoubleClick={handleDoubleClick}
              >
                <div
                  ref={canvasRef}
                  className="cc-svg-canvas"
                  data-testid="cc-svg-canvas"
                  style={{
                    width: naturalSize.width,
                    height: naturalSize.height,
                    transform: `translate(${view.panX}px, ${view.panY}px) scale(${view.zoom})`,
                  }}
                />
                {selBox && hasSelection ? (
                  <div
                    className="cc-svg-selbox"
                    data-testid="cc-svg-selbox"
                    aria-hidden="true"
                    style={{
                      left: `${selBox.x}px`,
                      top: `${selBox.y}px`,
                      width: `${selBox.width}px`,
                      height: `${selBox.height}px`,
                    }}
                  />
                ) : null}
                {textEdit ? (
                  <input
                    ref={textInputRef}
                    type="text"
                    className="cc-svg-text-input"
                    data-testid="cc-svg-text-input"
                    aria-label="编辑文字内容"
                    title="编辑文字：Enter 确认，Esc 取消"
                    value={textEdit.value}
                    style={{ left: textEdit.left, top: textEdit.top, width: textEdit.width }}
                    onChange={(event) => {
                      const cur = textEditRef.current
                      if (!cur) return
                      setTextEditBoth({ ...cur, value: event.target.value })
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                        event.preventDefault()
                        event.stopPropagation()
                        commitTextEdit()
                      } else if (event.key === 'Escape') {
                        event.preventDefault()
                        event.stopPropagation()
                        cancelTextEdit()
                      }
                    }}
                    onBlur={() => commitTextEdit()}
                    onPointerDown={(event) => event.stopPropagation()}
                    onDoubleClick={(event) => event.stopPropagation()}
                    spellCheck={false}
                  />
                ) : null}
              </div>

              <div className="cc-svg-hint" aria-hidden="true">
                滚轮缩放 · 空格/中键拖动画布 · 拖动图元移动 · 双击文字编辑 · 方向键微调
              </div>

              <div className="cc-svg-stage-controls" role="toolbar" aria-label="画布缩放与背景">
                <div className="cc-svg-bg-switch" role="group" aria-label="画布背景">
                  {BG_MODES.map((item) => (
                    <button
                      key={item.mode}
                      type="button"
                      className={cn('cc-svg-bg-btn', bg === item.mode && 'is-active')}
                      data-bg={item.mode}
                      data-active={bg === item.mode ? 'true' : 'false'}
                      aria-label={item.title}
                      aria-pressed={bg === item.mode}
                      title={item.title}
                      onClick={() => setBg(item.mode)}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
                <span className="cc-svg-ctrl-sep" aria-hidden="true" />
                <button
                  type="button"
                  className="cc-svg-zoom-out cc-svg-ctrl-btn"
                  title="缩小"
                  aria-label="缩小"
                  onClick={() => zoomBy(1 / 1.2)}
                >
                  <IconMinus size={13} />
                </button>
                <button
                  type="button"
                  className="cc-svg-zoom-label cc-svg-ctrl-btn"
                  title="重置为 100%"
                  aria-label="重置缩放为 100%"
                  onClick={resetZoom}
                >
                  {Math.round(view.zoom * 100)}%
                </button>
                <button
                  type="button"
                  className="cc-svg-zoom-in cc-svg-ctrl-btn"
                  title="放大"
                  aria-label="放大"
                  onClick={() => zoomBy(1.2)}
                >
                  <IconPlus size={13} />
                </button>
                <button
                  type="button"
                  className="cc-svg-fit cc-svg-ctrl-btn"
                  title="适应画布"
                  aria-label="适应画布"
                  onClick={fitToStage}
                >
                  <IconFit size={13} />
                  <span>适应</span>
                </button>
              </div>
            </section>

            <aside
              className={cn('cc-svg-inspector', !inspectorOpen && 'is-collapsed')}
              data-testid="cc-svg-inspector"
              aria-label="SVG 属性"
            >
              <div className="cc-svg-panel-head">
                <div className="cc-svg-panel-title">
                  <IconPencil size={13} />
                  <span>属性</span>
                </div>
                <button
                  type="button"
                  className="cc-svg-panel-collapse"
                  title="隐藏属性面板"
                  aria-label="隐藏属性面板"
                  onClick={() => setInspectorOpen(false)}
                >
                  <IconClose size={12} />
                </button>
              </div>
              {selValid ? (
                <div className="cc-svg-inspector-body">
                  <div className="cc-svg-sel-meta">
                    <div className="cc-svg-sel-head">
                      <span className="cc-svg-sel-tag" data-testid="cc-svg-sel-tag">
                        {selectedTag}
                      </span>
                      {selectedId ? <span className="cc-svg-sel-id">#{selectedId}</span> : null}
                    </div>
                    <code className="cc-svg-sel-path" title={selectedPath ?? ''}>
                      {selectedPath}
                    </code>
                  </div>

                  {isTextSelection ? (
                    <label className="cc-svg-field">
                      <span className="cc-field-label">文字内容</span>
                      <textarea
                        className="cc-input cc-svg-input cc-svg-textarea"
                        data-field="text"
                        data-testid="cc-svg-field-text"
                        rows={2}
                        value={selValid.textContent ?? ''}
                        spellCheck={false}
                        aria-label="文字内容"
                        onChange={(event) => applyInspectorField('text', event.target.value)}
                        onPointerDown={(event) => event.stopPropagation()}
                      />
                      <span className="cc-svg-field-note">实时应用到画布；输入框内可正常撤销/重做文字</span>
                    </label>
                  ) : null}

                  <div className="cc-svg-field-grid">
                    {INSPECTOR_ATTRS.slice(0, 3).map((field) => (
                      <label className="cc-svg-field" key={field.field}>
                        <span className="cc-field-label" title={field.hint}>
                          {field.label}
                        </span>
                        <input
                          type="text"
                          className="cc-input cc-svg-input"
                          data-field={field.field}
                          data-testid={`cc-svg-field-${field.field}`}
                          value={attrValue(field.field)}
                          placeholder={field.placeholder}
                          spellCheck={false}
                          autoComplete="off"
                          aria-label={field.label}
                          onChange={(event) => applyInspectorField(field.field, event.target.value)}
                        />
                      </label>
                    ))}
                  </div>

                  <div className="cc-svg-field">
                    <span className="cc-field-label">填充 fill</span>
                    <div className="cc-svg-color-row">
                      <input
                        type="color"
                        className="cc-svg-color"
                        data-field="fill-color"
                        data-testid="cc-svg-field-fill-color"
                        value={toHexColor(attrValue('fill'))}
                        aria-label="选择填充颜色"
                        title="选择填充颜色"
                        onChange={(event) => applyInspectorField('fill', event.target.value)}
                      />
                      <input
                        type="text"
                        className="cc-input cc-svg-input"
                        data-field="fill"
                        data-testid="cc-svg-field-fill"
                        value={attrValue('fill')}
                        placeholder="如 #4a66f0 / none / url(#grad)"
                        spellCheck={false}
                        autoComplete="off"
                        aria-label="填充 fill"
                        onChange={(event) => applyInspectorField('fill', event.target.value)}
                      />
                    </div>
                  </div>

                  <div className="cc-svg-field">
                    <span className="cc-field-label">描边 stroke</span>
                    <div className="cc-svg-color-row">
                      <input
                        type="color"
                        className="cc-svg-color"
                        data-field="stroke-color"
                        data-testid="cc-svg-field-stroke-color"
                        value={toHexColor(attrValue('stroke'))}
                        aria-label="选择描边颜色"
                        title="选择描边颜色"
                        onChange={(event) => applyInspectorField('stroke', event.target.value)}
                      />
                      <input
                        type="text"
                        className="cc-input cc-svg-input"
                        data-field="stroke"
                        data-testid="cc-svg-field-stroke"
                        value={attrValue('stroke')}
                        placeholder="如 #151a24 / none"
                        spellCheck={false}
                        autoComplete="off"
                        aria-label="描边 stroke"
                        onChange={(event) => applyInspectorField('stroke', event.target.value)}
                      />
                    </div>
                  </div>

                  <div className="cc-svg-field-grid">
                    {INSPECTOR_ATTRS.slice(3).map((field) => (
                      <label className="cc-svg-field" key={field.field}>
                        <span className="cc-field-label" title={field.hint}>
                          {field.label}
                        </span>
                        <input
                          type="text"
                          className="cc-input cc-svg-input"
                          data-field={field.field}
                          data-testid={`cc-svg-field-${field.field}`}
                          value={attrValue(field.field)}
                          placeholder={field.placeholder}
                          spellCheck={false}
                          autoComplete="off"
                          aria-label={field.label}
                          onChange={(event) => applyInspectorField(field.field, event.target.value)}
                        />
                      </label>
                    ))}
                  </div>

                  <label className="cc-svg-field">
                    <span className="cc-field-label">显示状态</span>
                    <select
                      className="cc-input cc-svg-input cc-svg-select"
                      data-field="display"
                      data-testid="cc-svg-field-display"
                      value={displayHidden ? 'none' : 'visible'}
                      aria-label="显示状态"
                      onChange={(event) => applyInspectorField('display', event.target.value)}
                    >
                      <option value="visible">显示</option>
                      <option value="none">隐藏（display: none）</option>
                    </select>
                  </label>

                  <div className="cc-svg-inspector-actions">
                    <button
                      type="button"
                      className="cc-btn cc-btn-sm cc-btn-danger-ghost cc-svg-delete"
                      title="删除选中元素 (Delete / Backspace)"
                      aria-label="删除选中元素"
                      onClick={deleteSelected}
                    >
                      <IconTrash size={13} />
                      删除元素
                    </button>
                  </div>
                  <div className="cc-svg-inspector-tip">留空输入框会移除对应属性（display 除外，切换为显示即可）。</div>
                </div>
              ) : (
                <div className="cc-svg-inspector-empty" data-testid="cc-svg-inspector-empty">
                  <EmptyState
                    compact
                    icon={<IconSvg size={20} />}
                    title="选择一个图元"
                    description="点击画布中的图元或左侧图层，即可编辑文字、字体、填充、描边与可见性；拖动图元可移动，双击文字可直接改写。"
                  />
                  <div className="cc-svg-inspector-tips">
                    <div>
                      <kbd>拖动</kbd> 移动图元（自动保留缩放/旋转）
                    </div>
                    <div>
                      <kbd>方向键</kbd> 微调 1px，<kbd>Shift</kbd>+方向键 10px
                    </div>
                    <div>
                      <kbd>Delete</kbd> 删除选中图元
                    </div>
                    <div>
                      <kbd>Ctrl/⌘+Z</kbd> 撤销，<kbd>Ctrl/⌘+Shift+Z</kbd> 重做
                    </div>
                  </div>
                </div>
              )}
            </aside>
          </div>

          {sourceMode ? (
            <div className="cc-svg-source" data-testid="cc-svg-source">
              <div className="cc-svg-source-head">
                <div className="cc-svg-source-title">
                  <IconCode size={14} />
                  <span>SVG 源码</span>
                  <span className="cc-svg-source-hint">
                    直接编辑 XML，返回画布前会校验并清理脚本 / 事件属性 / 危险链接；无效源码不会覆盖当前画布。
                  </span>
                </div>
                <div className="cc-svg-source-actions">
                  <button
                    type="button"
                    className="cc-btn cc-btn-sm cc-svg-source-cancel"
                    onClick={cancelSource}
                    disabled={saving}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className="cc-btn cc-btn-sm cc-btn-primary cc-svg-source-apply"
                    onClick={() => applySource()}
                    disabled={saving}
                  >
                    <IconCheck size={13} />
                    应用到画布
                  </button>
                </div>
              </div>
              {sourceError ? (
                <div className="cc-svg-source-error" role="alert" data-testid="cc-svg-source-error">
                  <IconAlert size={14} />
                  <span>{sourceError}</span>
                </div>
              ) : null}
              <textarea
                className="cc-input cc-svg-source-text"
                data-testid="cc-svg-source-text"
                aria-label="SVG 源码"
                value={sourceText}
                spellCheck={false}
                wrap="off"
                onChange={(event) => handleSourceChange(event.target.value)}
                onPointerDown={(event) => event.stopPropagation()}
              />
            </div>
          ) : null}
        </>
      ) : null}

      {saveAsOpen ? (
        <div
          className="cc-svg-dialog-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) closeSaveAsDialog()
          }}
        >
          <div
            className="cc-svg-dialog"
            role="dialog"
            aria-modal="true"
            aria-label="另存为新版本"
            data-testid="cc-svg-saveas-dialog"
          >
            <div className="cc-svg-dialog-head">
              <div className="cc-svg-dialog-title">另存为新版本</div>
              <button
                type="button"
                className="cc-btn cc-btn-sm cc-btn-ghost cc-btn-icon cc-svg-dialog-close"
                title="关闭"
                aria-label="关闭另存为对话框"
                disabled={saveAsBusy}
                onClick={closeSaveAsDialog}
              >
                <IconClose size={14} />
              </button>
            </div>
            <div className="cc-svg-dialog-body">
              <p className="cc-svg-dialog-text">
                当前文件：<code>{target.path}</code>
              </p>
              <p className="cc-svg-dialog-hint">
                将当前内容保存为工作区中的一个新文件（相对路径，以 .svg 结尾）。保存后仍继续编辑原文件，不会覆盖原文件。
              </p>
              <label className="cc-svg-field">
                <span className="cc-field-label">新文件路径</span>
                <input
                  type="text"
                  className="cc-input cc-svg-input cc-svg-saveas-input"
                  data-field="save-as-path"
                  data-testid="cc-svg-saveas-input"
                  value={saveAsPath}
                  placeholder="例如 figures/chart-v2.svg"
                  spellCheck={false}
                  autoComplete="off"
                  autoFocus
                  aria-label="新文件路径"
                  onChange={(event) => {
                    setSaveAsPath(event.target.value)
                    setSaveAsError(null)
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                      event.preventDefault()
                      event.stopPropagation()
                      void confirmSaveAs()
                    }
                  }}
                />
              </label>
              {saveAsError ? (
                <div className="cc-svg-dialog-error" role="alert" data-testid="cc-svg-saveas-error">
                  <IconAlert size={13} />
                  <span>{saveAsError}</span>
                </div>
              ) : null}
            </div>
            <div className="cc-svg-dialog-actions">
              <button
                type="button"
                className="cc-btn cc-btn-sm cc-svg-saveas-cancel"
                onClick={closeSaveAsDialog}
                disabled={saveAsBusy}
              >
                取消
              </button>
              <button
                type="button"
                className="cc-btn cc-btn-sm cc-btn-primary cc-svg-saveas-confirm"
                data-testid="cc-svg-saveas-confirm"
                disabled={saveAsBusy}
                onClick={() => void confirmSaveAs()}
              >
                {saveAsBusy ? <Spinner size={12} /> : null}
                {saveAsBusy ? '保存中…' : '保存新版本'}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {closeConfirmOpen ? (
        <div
          className="cc-svg-dialog-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setCloseConfirmOpen(false)
          }}
        >
          <div
            className="cc-svg-dialog cc-svg-confirm"
            role="alertdialog"
            aria-modal="true"
            aria-label="有未保存的修改"
            data-testid="cc-svg-close-confirm"
          >
            <div className="cc-svg-dialog-head">
              <div className="cc-svg-dialog-title">有未保存的修改，仍要关闭？</div>
            </div>
            <div className="cc-svg-dialog-body">
              <p className="cc-svg-dialog-text">
                关闭后，当前对 <code>{basename(target.path)}</code> 未保存的修改将丢失。
              </p>
            </div>
            <div className="cc-svg-dialog-actions">
              <button
                type="button"
                className="cc-btn cc-btn-sm cc-svg-confirm-cancel"
                data-testid="cc-svg-confirm-cancel"
                onClick={() => {
                  setCloseConfirmOpen(false)
                  closeConfirmRef.current = false
                }}
              >
                继续编辑
              </button>
              <button
                type="button"
                className="cc-btn cc-btn-sm cc-btn-danger cc-svg-confirm-discard"
                data-testid="cc-svg-confirm-discard"
                onClick={discardAndClose}
              >
                放弃并关闭
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}
