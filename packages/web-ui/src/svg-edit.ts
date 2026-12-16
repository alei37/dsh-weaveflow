/**
 * Helpers for the Phase 3 interactive SVG workbench.
 *
 * Everything here is DOM-free unless the function comment says otherwise
 * (`parseSvgContent`, `sanitizeSvgElement`, `collectSvgLayers`,
 * `cssPathForElement`, `queryByCssPath`, `getSvgNaturalSize`, …). DOM helpers
 * are only invoked from the browser component and never at module evaluation
 * time, so the pure parts are unit-testable in Node.
 */

export const SVG_NS = 'http://www.w3.org/2000/svg'
export const XLINK_NS = 'http://www.w3.org/1999/xlink'
export const ZOOM_MIN = 0.15
export const ZOOM_MAX = 8
export const HISTORY_CAP = 100
export const AI_SNIPPET_MAX = 1200

/* ------------------------------ shared types ----------------------------- */

export interface SvgEditorTarget {
  workspaceKey: string
  path: string
  hash?: string
  mtime?: number | null
  nodeId?: string
  nodeTitle?: string
  outputId?: string
  boardId?: string
  caption?: string
  sessionId?: string
}

export interface SvgEditorAssignPayload {
  path: string
  elementCssPath: string
  elementId: string | null
  snippet: string
  text: string | null
  nodeId?: string
  outputId?: string
}

export interface SvgEditorSavedInfo {
  path: string
  hash: string
  mtime: number
  size: number
  savedAsNew?: boolean
}

export interface SvgAiSelectionMeta {
  path: string
  nodeId?: string
  outputId?: string
}

export interface SvgAiSelectionInfo {
  cssPath: string
  elementId?: string | null
  snippet: string
  text?: string | null
  tag?: string
}

/* ------------------------- transform / translate ------------------------- */

const NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/

/** Compact number for transform output: at most 3 decimals, no -0, no exponent noise. */
export function formatTransformNumber(value: number): string {
  if (!Number.isFinite(value)) return '0'
  const rounded = Math.round(value * 1000) / 1000
  if (Math.abs(rounded) < 1e-9) return '0'
  return String(rounded)
}

interface TransformFunction {
  name: string
  args: string
  raw: string
}

function parseTransformFunctions(transform: string | null | undefined): TransformFunction[] {
  if (!transform) return []
  const out: TransformFunction[] = []
  const re = /([a-zA-Z]+)\s*\(([^)]*)\)/g
  let match: RegExpExecArray | null
  while ((match = re.exec(transform)) !== null) {
    out.push({ name: match[1] ?? '', args: match[2] ?? '', raw: match[0] })
  }
  return out
}

function parseNumberList(args: string): number[] {
  return args
    .split(/[\s,]+/)
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => (NUMBER_RE.test(part) ? Number(part) : NaN))
}

export interface TranslateOffset {
  x: number
  y: number
}

/**
 * Sum of every `translate(...)` component of an SVG transform attribute.
 * Accepts `translate(x)`, `translate(x y)`, `translate(x,y)`, scientific and
 * negative values; non-translate components are ignored.
 */
export function parseTranslate(transform: string | null | undefined): TranslateOffset {
  let x = 0
  let y = 0
  for (const fn of parseTransformFunctions(transform)) {
    if (fn.name.toLowerCase() !== 'translate') continue
    const nums = parseNumberList(fn.args)
    if (nums.length >= 1 && Number.isFinite(nums[0])) x += nums[0]!
    if (nums.length >= 2 && Number.isFinite(nums[1])) y += nums[1]!
  }
  return { x, y }
}

/** Remove every `translate(...)` component, preserving other transforms in order. */
export function stripTranslate(transform: string | null | undefined): string {
  return parseTransformFunctions(transform)
    .filter((fn) => fn.name.toLowerCase() !== 'translate')
    .map((fn) => fn.raw.trim())
    .filter(Boolean)
    .join(' ')
}

/**
 * Build a transform whose total translation is exactly (x, y) while keeping
 * every non-translate component (scale/rotate/matrix/skew…) in its original
 * order. The translate is emitted first so it applies in the element's parent
 * user space: dragging by SVG user units then matches the pointer regardless of
 * any existing scale/rotate. Returns '' when nothing remains.
 */
export function withTranslation(transform: string | null | undefined, x: number, y: number): string {
  const tx = Number.isFinite(x) ? x : 0
  const ty = Number.isFinite(y) ? y : 0
  const rest = stripTranslate(transform)
  const hasTranslate = Math.abs(tx) > 1e-9 || Math.abs(ty) > 1e-9
  if (!hasTranslate) return rest
  const tr = `translate(${formatTransformNumber(tx)} ${formatTransformNumber(ty)})`
  return rest ? `${tr} ${rest}` : tr
}

/** Alias for {@link withTranslation}. */
export const setTranslate = withTranslation

/** Offset the existing translate by (dx, dy) while preserving other transforms. */
export function nudgeTranslate(transform: string | null | undefined, dx: number, dy: number): string {
  const cur = parseTranslate(transform)
  return withTranslation(transform, cur.x + (Number.isFinite(dx) ? dx : 0), cur.y + (Number.isFinite(dy) ? dy : 0))
}

/* ------------------------------ zoom / view ------------------------------ */

export interface SvgView {
  zoom: number
  panX: number
  panY: number
}

export interface SvgContentSize {
  width: number
  height: number
}

export function clampZoom(zoom: number, min = ZOOM_MIN, max = ZOOM_MAX): number {
  if (!Number.isFinite(zoom)) return min
  return Math.min(max, Math.max(min, zoom))
}

/**
 * Fit content inside a stage and center it. `padding` is screen px around the
 * content; the fit zoom never exceeds `maxZoom` (default 1) so tiny SVGs are
 * not blown up to 8× on first open.
 */
export function computeFitView(
  contentWidth: number,
  contentHeight: number,
  stageWidth: number,
  stageHeight: number,
  padding = 28,
  maxZoom = 1,
): SvgView {
  const cw = Number.isFinite(contentWidth) && contentWidth > 0 ? contentWidth : 1
  const ch = Number.isFinite(contentHeight) && contentHeight > 0 ? contentHeight : 1
  const sw = Number.isFinite(stageWidth) && stageWidth > 0 ? stageWidth : 1
  const sh = Number.isFinite(stageHeight) && stageHeight > 0 ? stageHeight : 1
  const pad = Math.max(0, Number.isFinite(padding) ? padding : 0)
  const availW = Math.max(1, sw - pad * 2)
  const availH = Math.max(1, sh - pad * 2)
  const raw = Math.min(availW / cw, availH / ch)
  const zoom = clampZoom(Math.min(raw, maxZoom > 0 ? maxZoom : raw), ZOOM_MIN, ZOOM_MAX)
  return {
    zoom,
    panX: (sw - cw * zoom) / 2,
    panY: (sh - ch * zoom) / 2,
  }
}

/**
 * Zoom to `nextZoom` while keeping the content point under (px, py) fixed.
 * (px, py) are viewport-local screen coordinates.
 */
export function zoomAtPoint(view: SvgView, nextZoom: number, px: number, py: number): SvgView {
  const zoom = clampZoom(nextZoom)
  const safeView: SvgView = {
    zoom: Number.isFinite(view.zoom) && view.zoom > 0 ? view.zoom : 1,
    panX: Number.isFinite(view.panX) ? view.panX : 0,
    panY: Number.isFinite(view.panY) ? view.panY : 0,
  }
  const cx = (px - safeView.panX) / safeView.zoom
  const cy = (py - safeView.panY) / safeView.zoom
  return { zoom, panX: px - cx * zoom, panY: py - cy * zoom }
}

/** Multiplicative zoom factor for a wheel delta (clamped per event). */
export function wheelZoomFactor(deltaY: number, sensitivity = 0.0015): number {
  const d = Number.isFinite(deltaY) ? deltaY : 0
  const clamped = Math.max(-120, Math.min(120, d))
  return Math.exp(-clamped * Math.max(0, sensitivity))
}

/* ------------------------------- path rules ------------------------------ */

export type SvgPathValidation = { ok: true; path: string } | { ok: false; error: string }

/**
 * Validate/normalize a workspace-relative save-as target:
 * - relative POSIX path, no leading `/`, no `..`, no NUL
 * - collapses duplicate slashes / `./`
 * - appends `.svg` when the suffix is missing
 */
export function validateSvgTargetPath(input: string): SvgPathValidation {
  const raw = String(input ?? '').trim()
  if (!raw) return { ok: false, error: '请输入保存路径' }
  if (raw.includes('\u0000')) return { ok: false, error: '路径包含非法字符' }
  const slashed = raw.replace(/\\/g, '/')
  if (slashed.startsWith('/') || /^[a-zA-Z]:/.test(slashed)) {
    return { ok: false, error: '路径必须是工作区内的相对路径（不能以 / 开头）' }
  }
  const segments = slashed.split('/')
  const out: string[] = []
  for (const segment of segments) {
    const seg = segment.trim()
    if (!seg || seg === '.') continue
    if (seg === '..') return { ok: false, error: '路径不能包含 ".."' }
    out.push(seg)
  }
  if (out.length === 0) return { ok: false, error: '请输入有效的文件名' }
  let path = out.join('/')
  if (!/\.svg$/i.test(path)) path = `${path}.svg`
  if (path.toLowerCase() === '.svg') {
    return { ok: false, error: '请输入有效的 .svg 文件名（不能只叫 .svg）' }
  }
  return { ok: true, path }
}

export type SvgExistsCheck = ((candidate: string) => boolean) | Iterable<string> | Set<string> | undefined | null

function makeExistsCheck(exists?: SvgExistsCheck): (candidate: string) => boolean {
  if (!exists) return () => false
  if (typeof exists === 'function') return exists
  const set = exists instanceof Set ? exists : new Set<string>(Array.from(exists))
  return (candidate) => set.has(candidate)
}

/**
 * Suggest a non-clobbering "new version" path for `path`:
 * `figures/chart.svg` → `figures/chart-v2.svg` (incrementing past existing
 * candidates and past an existing `-vN` suffix). Always sanitized and `.svg`.
 */
export function suggestNewSvgPath(path: string, exists?: SvgExistsCheck, maxTries = 998): string {
  const valid = validateSvgTargetPath(path)
  const base = valid.ok ? valid.path : 'untitled.svg'
  const slash = base.lastIndexOf('/')
  const dir = slash >= 0 ? base.slice(0, slash) : ''
  const file = slash >= 0 ? base.slice(slash + 1) : base
  const stem = file.replace(/\.svg$/i, '')
  const versionMatch = stem.match(/^(.*?)-v(\d+)$/i)
  const rootName = versionMatch ? versionMatch[1] || 'untitled' : stem || 'untitled'
  let n = versionMatch ? Math.max(0, parseInt(versionMatch[2] || '1', 10)) + 1 : 2
  if (!Number.isFinite(n) || n < 2) n = 2
  const taken = makeExistsCheck(exists)
  const prefix = dir ? `${dir}/` : ''
  for (let i = 0; i < Math.max(0, maxTries); i++) {
    const candidate = `${prefix}${rootName}-v${n}.svg`
    if (!taken(candidate)) return candidate
    n++
  }
  return `${prefix}${rootName}-v${n}.svg`
}

/* ------------------------------- CSS paths ------------------------------- */

export interface CssPathPart {
  tag: string
  id?: string | null
  index?: number
  count?: number
}

/** Format one CSS path segment (`tag#id` or `tag:nth-of-type(n)` when ambiguous). */
export function formatCssPathPart(part: CssPathPart): string {
  const tag = String(part && part.tag ? part.tag : '*').trim() || '*'
  const id = part && part.id ? String(part.id).trim() : ''
  if (id) return `${tag}#${id}`
  const count = Number(part && part.count !== undefined ? part.count : 1)
  const index = Number(part && part.index !== undefined ? part.index : 1)
  if (Number.isFinite(count) && count > 1 && Number.isFinite(index) && index > 0) {
    return `${tag}:nth-of-type(${Math.round(index)})`
  }
  return tag
}

/** Join parts into a selector path, e.g. `svg > g#layer1 > text:nth-of-type(2)`. */
export function buildCssPath(parts: CssPathPart[]): string {
  return (parts || []).map(formatCssPathPart).join(' > ')
}

/** Parse a path produced by {@link buildCssPath} back into parts. */
export function parseCssPath(path: string): CssPathPart[] {
  return String(path ?? '')
    .split('>')
    .map((segment) => segment.trim())
    .filter(Boolean)
    .map((segment) => {
      const match = segment.match(/^([^\s#:.]+)(?:#([^\s#:.]+))?(?::nth-of-type\((\d+)\))?$/i)
      if (!match) return { tag: segment }
      if (match[2]) return { tag: match[1] || '*', id: match[2] }
      if (match[3]) return { tag: match[1] || '*', index: parseInt(match[3], 10), count: 2 }
      return { tag: match[1] || '*', index: 1, count: 1 }
    })
}

/* --------------------------- DOM: css paths ------------------------------ */

function tagOf(el: Element): string {
  return el.localName || el.tagName || ''
}

/** Build the CSS path of `element` relative to `root` (usually the SVG root). */
export function cssPathForElement(element: Element, root: Element): string {
  if (!element || !root) return ''
  const chain: Element[] = []
  let cur: Element | null = element
  while (cur) {
    chain.unshift(cur)
    if (cur === root) break
    cur = cur.parentElement
  }
  if (chain.length === 0 || chain[0] !== root) return ''
  const parts: CssPathPart[] = chain.map((el, position) => {
    const tag = tagOf(el)
    const id = (el.getAttribute && (el.getAttribute('id') || '').trim()) || null
    if (position === 0) return { tag, id, index: 1, count: 1 }
    const parent = el.parentElement
    let index = 1
    let count = 0
    if (parent) {
      for (const sibling of Array.from(parent.children)) {
        if (tagOf(sibling) === tag) {
          count++
          if (sibling === el) index = count
        }
      }
    }
    return { tag, id, index, count: Math.max(count, 1) }
  })
  return buildCssPath(parts)
}

function matchesPathPart(el: Element, part: CssPathPart, sameTypeIndex: number): boolean {
  const tag = tagOf(el)
  if (part.tag !== '*' && tag !== part.tag) return false
  if (part.id) return (el.getAttribute('id') || '').trim() === part.id
  const wantIndex = part.index && part.index > 0 ? part.index : 1
  return sameTypeIndex === wantIndex
}

/**
 * Resolve a path generated by {@link cssPathForElement} without relying on
 * `querySelector` (so odd ids never need CSS escaping).
 */
export function queryByCssPath(root: Element, cssPath: string): Element | null {
  if (!root) return null
  const parts = parseCssPath(cssPath)
  if (parts.length === 0) return null
  if (!matchesPathPart(root, parts[0]!, 1)) return null
  let current: Element = root
  for (let i = 1; i < parts.length; i++) {
    const part = parts[i]!
    let found: Element | null = null
    let sameTypeIndex = 0
    for (const child of Array.from(current.children)) {
      if (part.tag !== '*' && tagOf(child) !== part.tag) continue
      sameTypeIndex++
      if (matchesPathPart(child, part, sameTypeIndex)) {
        found = child
        break
      }
    }
    if (!found) return null
    current = found
  }
  return current
}

/* ------------------------------ DOM: parsing ------------------------------ */

export type SvgParseResult = { ok: true; svg: SVGSVGElement } | { ok: false; error: string }

function truncateLabel(input: string, max: number): string {
  const text = String(input ?? '')
    .replace(/\s+/g, ' ')
    .trim()
  if (text.length <= max) return text
  return `${text.slice(0, Math.max(0, max - 1))}…`
}

function injectSvgNamespace(content: string): string {
  let i = 0
  while (i < content.length) {
    const rest = content.slice(i)
    const lt = rest.indexOf('<')
    if (lt < 0) break
    const pos = i + lt
    if (content.startsWith('<!--', pos)) {
      const end = content.indexOf('-->', pos + 4)
      if (end < 0) break
      i = end + 3
      continue
    }
    if (content.startsWith('<?', pos)) {
      const end = content.indexOf('?>', pos + 2)
      if (end < 0) break
      i = end + 2
      continue
    }
    if (content.startsWith('<!', pos)) {
      let depth = 0
      let j = pos + 2
      for (; j < content.length; j++) {
        const ch = content[j]
        if (ch === '[') depth++
        else if (ch === ']') depth = Math.max(0, depth - 1)
        else if (ch === '>' && depth <= 0) break
      }
      i = j + 1
      continue
    }
    const tail = content.slice(pos)
    const match = tail.match(/^<([A-Za-z_][\w.:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/)
    if (!match) return content
    const tagName = match[1] || ''
    if (tagName.toLowerCase() !== 'svg') return content
    const attrs = match[2] || ''
    if (/\bxmlns\s*=/i.test(attrs)) return content
    return `${content.slice(0, pos)}<${tagName}${attrs} xmlns="${SVG_NS}">${content.slice(pos + match[0].length)}`
  }
  return content
}

function parseRawSvg(text: string): SvgParseResult {
  if (typeof DOMParser === 'undefined') return { ok: false, error: '当前环境不支持解析 SVG' }
  let doc: Document
  try {
    doc = new DOMParser().parseFromString(text, 'image/svg+xml')
  } catch (error) {
    return { ok: false, error: `SVG 解析失败：${error instanceof Error ? error.message : String(error)}` }
  }
  const root = doc.documentElement
  const rootTag = root ? (root.localName || root.tagName || '').toLowerCase() : ''
  const errorEl =
    doc.getElementsByTagName('parsererror')[0] ?? (rootTag === 'parsererror' ? root : null)
  if (errorEl) {
    const message = (errorEl.textContent || '').replace(/\s+/g, ' ').trim()
    return { ok: false, error: message ? `SVG 解析失败：${truncateLabel(message, 220)}` : 'SVG 解析失败：XML 语法错误' }
  }
  if (!root) return { ok: false, error: 'SVG 解析失败：没有根元素' }
  if (rootTag !== 'svg') {
    return { ok: false, error: `不是有效的 SVG 文件（根元素为 <${root.localName || root.tagName}>）` }
  }
  return { ok: true, svg: root as unknown as SVGSVGElement }
}

/**
 * Parse raw SVG source in XML mode. Detects parser errors and non-SVG roots;
 * repairs a missing root `xmlns` (the XML parser would otherwise put elements
 * in the null namespace, which browsers refuse to render inline).
 */
export function parseSvgContent(content: string): SvgParseResult {
  const text = String(content ?? '')
  if (!text.trim()) return { ok: false, error: 'SVG 内容为空' }
  const first = parseRawSvg(text)
  if (!first.ok) return first
  if (first.svg.namespaceURI === SVG_NS) return first
  const repaired = injectSvgNamespace(text)
  if (repaired !== text) {
    const second = parseRawSvg(repaired)
    if (second.ok && second.svg.namespaceURI === SVG_NS) return second
  }
  return { ok: false, error: `SVG 根元素命名空间无效（需要 xmlns="${SVG_NS}"）` }
}

/** Remove scripts, foreignObject, `on*` attributes and javascript: URLs. */
export interface SvgSanitizeResult {
  removedElements: number
  removedAttributes: number
  removedTags: string[]
}

export function isJavascriptUrl(value: string | null | undefined): boolean {
  if (value === null || value === undefined) return false
  const normalized = String(value)
    .replace(/[\u0000-\u0020\u007f]+/g, '')
    .toLowerCase()
  return (
    normalized.startsWith('javascript:') ||
    normalized.startsWith('vbscript:') ||
    normalized.startsWith('data:text/html')
  )
}

export function sanitizeSvgElement(root: Element): SvgSanitizeResult {
  const result: SvgSanitizeResult = { removedElements: 0, removedAttributes: 0, removedTags: [] }
  if (!root) return result
  const all = Array.from(root.querySelectorAll('*'))
  for (const el of all) {
    const tag = tagOf(el).toLowerCase()
    if (tag !== 'script' && tag !== 'foreignobject') continue
    const parent = el.parentNode
    if (parent) {
      parent.removeChild(el)
      result.removedElements++
      if (result.removedTags.length < 8 && !result.removedTags.includes(tag)) result.removedTags.push(tag)
    }
  }
  const remaining: Element[] = [root, ...Array.from(root.querySelectorAll('*'))]
  for (const el of remaining) {
    if (!el.attributes) continue
    for (const attr of Array.from(el.attributes)) {
      const fullName = (attr.name || '').toLowerCase()
      const local = (attr.localName || attr.name || '').toLowerCase()
      let bad = false
      if (local.startsWith('on') || fullName.startsWith('on')) bad = true
      if (!bad && (local === 'href' || fullName === 'href' || fullName === 'xlink:href')) {
        if (isJavascriptUrl(attr.value)) bad = true
      }
      if (!bad) continue
      try {
        el.removeAttributeNode(attr)
      } catch {
        el.removeAttribute(attr.name)
      }
      result.removedAttributes++
    }
  }
  return result
}

/** Ensure the SVG root carries the default SVG namespace declaration. */
export function ensureSvgXmlns(svg: SVGSVGElement): void {
  if (!svg) return
  try {
    if ((svg.getAttribute('xmlns') || '').trim() === SVG_NS) return
  } catch {
    /* ignore */
  }
  try {
    svg.setAttribute('xmlns', SVG_NS)
  } catch {
    try {
      svg.setAttributeNS('http://www.w3.org/2000/xmlns/', 'xmlns', SVG_NS)
    } catch {
      /* ignore */
    }
  }
}

/** Canonical XML serialization with xmlns guaranteed (root gets it if missing). */
export function serializeSvgElement(svg: SVGSVGElement): string {
  ensureSvgXmlns(svg)
  return new XMLSerializer().serializeToString(svg)
}

/* ------------------------------ DOM: sizing ------------------------------- */

function parseLengthAttr(value: string | null): number | null {
  if (!value) return null
  const match = /^\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*(?:px)?\s*$/i.exec(value)
  if (!match) return null
  const n = Number(match[1])
  return Number.isFinite(n) && n > 0 ? n : null
}

/** Natural pixel size from width/height attrs, else viewBox, else 800×600. */
export function getSvgNaturalSize(svg: Element): SvgContentSize {
  if (!svg) return { width: 800, height: 600 }
  let width = parseLengthAttr(svg.getAttribute('width'))
  let height = parseLengthAttr(svg.getAttribute('height'))
  let vbW: number | null = null
  let vbH: number | null = null
  const viewBox = svg.getAttribute('viewBox')
  if (viewBox) {
    const nums = viewBox
      .trim()
      .split(/[\s,]+/)
      .map(Number)
    if (nums.length === 4 && nums.every((n) => Number.isFinite(n)) && nums[2]! > 0 && nums[3]! > 0) {
      vbW = nums[2]!
      vbH = nums[3]!
    }
  }
  if (width === null) width = vbW
  if (height === null) height = vbH
  if (width === null && height !== null && vbW && vbH) width = Math.round((height * vbW) / vbH)
  if (height === null && width !== null && vbW && vbH) height = Math.round((width * vbH) / vbW)
  const clampSize = (n: number | null, fallback: number) => {
    const val = n !== null && Number.isFinite(n) && n > 0 ? n : fallback
    return Math.max(1, Math.min(val, 20000))
  }
  return { width: clampSize(width, 800), height: clampSize(height, 600) }
}

/* ------------------------------ DOM: layers ------------------------------- */

export const SVG_LAYER_TAGS = ['g', 'text', 'tspan', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'path'] as const
const SVG_LAYER_TAG_SET = new Set<string>(SVG_LAYER_TAGS)
const SVG_LAYER_CONTAINER_TAGS = new Set(['g', 'text', 'tspan'])
const SVG_SKIP_SUBTREE_TAGS = new Set([
  'defs',
  'style',
  'title',
  'desc',
  'metadata',
  'script',
  'foreignobject',
  'symbol',
  'clippath',
  'mask',
  'pattern',
  'marker',
  'lineargradient',
  'radialgradient',
  'filter',
  'switch',
  'view',
  'use',
  'image',
])

export interface SvgLayerNode {
  path: string
  tag: string
  id: string | null
  label: string
  text: string | null
  hidden: boolean
  container: boolean
  children: SvgLayerNode[]
  depth: number
}

/** True when the element (or its inline style) renders as display:none. */
export function isElementHidden(el: Element): boolean {
  const display = el.getAttribute('display')
  if (display && display.trim().toLowerCase() === 'none') return true
  const style = el.getAttribute('style')
  if (style && /(?:^|;)\s*display\s*:\s*none\s*(?:!important\s*)?(?:;|$)/i.test(style)) return true
  return false
}

/** Walk the SVG DOM and build the layer tree shown in the left panel. */
export function collectSvgLayers(root: Element, textMax = 22): SvgLayerNode[] {
  if (!root) return []
  const walk = (parent: Element, depth: number): SvgLayerNode[] => {
    const nodes: SvgLayerNode[] = []
    for (const child of Array.from(parent.children)) {
      const tag = tagOf(child)
      const lower = tag.toLowerCase()
      if (SVG_SKIP_SUBTREE_TAGS.has(lower)) continue
      if (!SVG_LAYER_TAG_SET.has(lower)) {
        nodes.push(...walk(child, depth))
        continue
      }
      const id = (child.getAttribute('id') || '').trim() || null
      const textRaw = lower === 'text' || lower === 'tspan' ? (child.textContent || '').trim() : ''
      const text = textRaw ? truncateLabel(textRaw, textMax) : null
      const ownHidden = isElementHidden(child)
      const childNodes = SVG_LAYER_CONTAINER_TAGS.has(lower) ? walk(child, depth + 1) : []
      nodes.push({
        path: cssPathForElement(child, root),
        tag,
        id,
        label: id ? `${tag}#${id}` : text ? `${tag} “${text}”` : tag,
        text,
        hidden: ownHidden,
        container: childNodes.length > 0,
        children: childNodes,
        depth,
      })
    }
    return nodes
  }
  return walk(root, 0)
}

/** Count every layer node in a tree (used for panel badges). */
export function countSvgLayers(nodes: SvgLayerNode[]): number {
  let count = 0
  for (const node of nodes) {
    count += 1 + countSvgLayers(node.children)
  }
  return count
}

/* ----------------------------- AI handoff -------------------------------- */

export function truncateSvgSnippet(snippet: string, max = AI_SNIPPET_MAX): string {
  const text = String(snippet ?? '')
  const limit = Math.max(1, Math.floor(max))
  if (text.length <= limit) return text
  return `${text.slice(0, Math.max(0, limit - 1))}…`
}

/**
 * Build the AI handoff payload from editor metadata + selected element info.
 * `snippet` is truncated (≤ 1200 chars with `…`); text content is only kept for
 * `text`/`tspan` elements.
 */
export function describeSvgSelectionForAi(meta: SvgAiSelectionMeta, info: SvgAiSelectionInfo): SvgEditorAssignPayload {
  const tag = info.tag ? String(info.tag).toLowerCase() : null
  const textAllowed = tag === null ? true : tag === 'text' || tag === 'tspan'
  const rawText = textAllowed && info.text !== null && info.text !== undefined ? String(info.text).trim() : ''
  const payload: SvgEditorAssignPayload = {
    path: meta.path,
    elementCssPath: info.cssPath,
    elementId: info.elementId === null || info.elementId === undefined ? null : String(info.elementId).trim() || null,
    snippet: truncateSvgSnippet(info.snippet, AI_SNIPPET_MAX),
    text: rawText || null,
  }
  if (meta.nodeId) payload.nodeId = meta.nodeId
  if (meta.outputId) payload.outputId = meta.outputId
  return payload
}

/** Short human-readable summary of an AI handoff payload (for prompts/tooltips). */
export function formatSvgSelectionSummary(payload: SvgEditorAssignPayload): string {
  const lines = [
    `文件：${payload.path}`,
    `图元：${payload.elementCssPath}${payload.elementId ? `（id=${payload.elementId}）` : ''}`,
  ]
  if (payload.text) lines.push(`文字：${payload.text}`)
  return lines.join('\n')
}

/* ------------------------------- history ---------------------------------- */

export interface SvgHistoryState {
  entries: string[]
  index: number
}

export function createSvgHistory(initial: string): SvgHistoryState {
  return { entries: [initial], index: 0 }
}

/** Push a new snapshot, dropping the redo tail and capping the stack length. */
export function pushSvgHistory(state: SvgHistoryState, snapshot: string, cap = HISTORY_CAP): SvgHistoryState {
  const current = state.entries[state.index]
  if (current === snapshot) return state
  const entries = state.entries.slice(0, state.index + 1)
  entries.push(snapshot)
  let index = entries.length - 1
  const limit = Math.max(2, Math.floor(cap))
  while (entries.length > limit) {
    entries.shift()
    index--
  }
  return { entries, index: Math.max(0, index) }
}

/** Replace the latest snapshot in place (coalesces rapid typing/nudges). */
export function amendSvgHistory(state: SvgHistoryState, snapshot: string): SvgHistoryState {
  if (state.entries.length === 0) return { entries: [snapshot], index: 0 }
  if (state.index !== state.entries.length - 1) return state
  if (state.entries[state.index] === snapshot) return state
  const entries = state.entries.slice()
  entries[entries.length - 1] = snapshot
  return { entries, index: entries.length - 1 }
}

export function canUndoSvgHistory(state: SvgHistoryState): boolean {
  return state.index > 0
}

export function canRedoSvgHistory(state: SvgHistoryState): boolean {
  return state.index < state.entries.length - 1
}

export function undoSvgHistory(state: SvgHistoryState): SvgHistoryState {
  if (state.index <= 0) return state
  return { entries: state.entries, index: state.index - 1 }
}

export function redoSvgHistory(state: SvgHistoryState): SvgHistoryState {
  if (state.index >= state.entries.length - 1) return state
  return { entries: state.entries, index: state.index + 1 }
}
