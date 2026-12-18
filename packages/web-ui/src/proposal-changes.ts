/**
 * Pure translation from proposal `CanvasOp[]` into human-readable Chinese
 * change items. Used by the proposal card diff view and unit-tested in node.
 */
import {
  edgeTypeLabel,
  kindLabel,
  statusLabel,
  type AutomationConfig,
  type BoardSnapshot,
  type CanvasOp,
  type EdgeType,
  type GraphEdge,
  type GraphNode,
  type GroupLayout,
  type NodeKind,
  type NodeLayout,
  type NodeStatus,
  type NodeSummary,
  type StickyNote,
} from '@dsh-weaveflow/core/protocol'
import { shortId } from './ids'

export type ProposalChangeTarget =
  | 'node'
  | 'edge'
  | 'group'
  | 'sticky'
  | 'artifact'
  | 'board'
  | 'automation'
  | 'other'

export type ProposalChangeAction = 'add' | 'remove' | 'update' | 'move' | 'content' | 'other'

export interface ProposalChangeItem {
  index: number
  op: string
  target: ProposalChangeTarget
  action: ProposalChangeAction
  /** Human headline, e.g. `节点「构建阶段」` or `连线「A → B」`. */
  label: string
  /** Concise field-level detail, e.g. `状态 待开始 → 进行中`. */
  detail: string
  nodeIds?: string[]
  edgeIds?: string[]
  groupIds?: string[]
  /** Keys that actually differ (update ops), when meaningful. */
  changedFields?: string[]
}

export interface ProposalChangeCounts {
  total: number
  add: number
  remove: number
  update: number
  move: number
  content: number
  other: number
  targets: Record<ProposalChangeTarget, number>
}

export interface ProposalChangeSummary {
  items: ProposalChangeItem[]
  counts: ProposalChangeCounts
  /** True when the proposal carried structured `ops` with at least one op. */
  hasOps: boolean
}

export const PROPOSAL_ACTION_LABELS: Record<ProposalChangeAction, string> = {
  add: '新增',
  remove: '删除',
  update: '修改',
  move: '移动',
  content: '内容',
  other: '其他',
}

export const PROPOSAL_TARGET_LABELS: Record<ProposalChangeTarget, string> = {
  node: '节点',
  edge: '连线',
  group: '分组',
  sticky: '便签',
  artifact: '产出图',
  board: '画板',
  automation: '自动化',
  other: '其他',
}

/** Minimal snapshot shape needed to resolve titles / old values. */
export interface ProposalChangeSnapshot {
  nodes?: NodeSummary[] | null
  edges?: GraphEdge[] | null
  graph?: {
    nodes?: GraphNode[] | null
    edges?: GraphEdge[] | null
    automation?: AutomationConfig | null
    paused?: boolean | null
  } | null
  layout?: {
    nodes?: Record<string, NodeLayout> | null
    groups?: GroupLayout[] | null
    notes?: StickyNote[] | null
  } | null
  board?: { title?: string } | null
  paused?: boolean | null
}

/** Accepts either a `ProposalSummary` or a full `Proposal` (ops optional). */
export interface SummarizableProposal {
  ops?: CanvasOp[] | null
  op_count?: number
  summary?: string
  id?: string
  reason?: string
}

/* ------------------------------ text helpers ---------------------------- */

function text(value: unknown): string {
  if (value === null || value === undefined) return ''
  return String(value).trim()
}

function truncate(value: string, max: number): string {
  if (value.length <= max) return value
  return `${value.slice(0, Math.max(1, max - 1))}…`
}

function plain(value: unknown, max = 28): string {
  const valueText = text(value).replace(/\s+/g, ' ')
  if (!valueText) return '（空）'
  return truncate(valueText, max)
}

function quoted(value: unknown, max = 28): string {
  const valueText = text(value).replace(/\s+/g, ' ')
  return valueText ? `「${truncate(valueText, max)}」` : '（空）'
}

function firstLine(value: unknown, max = 28): string {
  const valueText = text(value)
  if (!valueText) return ''
  const line = valueText.split('\n').map((part) => part.trim()).find(Boolean) ?? ''
  return truncate(line, max)
}

/** Count visible characters, ignoring whitespace. */
function charCount(value: unknown): number {
  return Array.from(text(value).replace(/\s+/g, '')).length
}

function yesNo(value: unknown): string {
  return value ? '是' : '否'
}

function onOff(value: boolean | undefined): string {
  return value === false ? '停用' : '启用'
}

function ownerText(value: unknown): string {
  const id = text(value)
  return id ? `会话 ${shortId(id)}` : '未分配'
}

function tagsText(value: unknown): string {
  const list = Array.isArray(value) ? value.map((tag) => text(tag)).filter(Boolean) : []
  return list.length > 0 ? list.map((tag) => `#${tag}`).join(' ') : '无标签'
}

function gateModeText(value: unknown): string {
  const mode = text(value)
  if (!mode || mode === 'human') return '人工审批'
  if (mode.startsWith('role:')) return `@${mode.slice(5)} 审批`
  return mode
}

function kindText(value: unknown): string {
  const kind = text(value)
  return kind ? kindLabel(kind as NodeKind) : '未设置'
}

function statusText(value: unknown): string {
  const status = text(value)
  return status ? statusLabel(status as NodeStatus) : '未设置'
}

function edgeTypeText(value: unknown): string {
  return edgeTypeLabel((text(value) || 'normal') as EdgeType)
}

function basenameOf(path: string): string {
  const parts = path.replace(/\\/g, '/').split('/')
  return parts[parts.length - 1] || path
}

function normalizeForCompare(value: unknown): string {
  if (value === null || value === undefined) return '\u0000null'
  if (Array.isArray(value)) return `[${value.map((entry) => JSON.stringify(entry)).join(',')}]`
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

/* ------------------------------- context -------------------------------- */

interface DescribeContext {
  snapshot: ProposalChangeSnapshot
  nodesById: Map<string, NodeSummary>
  graphNodesById: Map<string, GraphNode>
  edgesById: Map<string, GraphEdge>
  layouts: Record<string, NodeLayout>
  groupsById: Map<string, GroupLayout>
  notesById: Map<string, StickyNote>
  /** Titles of nodes introduced by earlier `add_node` ops in the same proposal. */
  opTitles: Map<string, string>
}

function buildContext(snapshot: ProposalChangeSnapshot | null | undefined): DescribeContext {
  const safe: ProposalChangeSnapshot = snapshot ?? {}
  const nodesById = new Map<string, NodeSummary>()
  for (const node of Array.isArray(safe.nodes) ? safe.nodes : []) {
    if (node && typeof node.id === 'string') nodesById.set(node.id, node)
  }
  const graphNodesById = new Map<string, GraphNode>()
  for (const node of Array.isArray(safe.graph?.nodes) ? safe.graph!.nodes! : []) {
    if (node && typeof node.id === 'string') graphNodesById.set(node.id, node)
  }
  const edgesById = new Map<string, GraphEdge>()
  for (const edge of Array.isArray(safe.edges) ? safe.edges : []) {
    if (edge && typeof edge.id === 'string') edgesById.set(edge.id, edge)
  }
  for (const edge of Array.isArray(safe.graph?.edges) ? safe.graph!.edges! : []) {
    if (edge && typeof edge.id === 'string' && !edgesById.has(edge.id)) edgesById.set(edge.id, edge)
  }
  const layouts = safe.layout?.nodes && typeof safe.layout.nodes === 'object' ? safe.layout.nodes : {}
  const groupsById = new Map<string, GroupLayout>()
  for (const group of Array.isArray(safe.layout?.groups) ? safe.layout!.groups! : []) {
    if (group && typeof group.id === 'string') groupsById.set(group.id, group)
  }
  const notesById = new Map<string, StickyNote>()
  for (const note of Array.isArray(safe.layout?.notes) ? safe.layout!.notes! : []) {
    if (note && typeof note.id === 'string') notesById.set(note.id, note)
  }
  return { snapshot: safe, nodesById, graphNodesById, edgesById, layouts, groupsById, notesById, opTitles: new Map() }
}

function nodeTitle(ctx: DescribeContext, id: unknown): string {
  const nodeId = text(id)
  if (!nodeId) return '未知节点'
  const summary = ctx.nodesById.get(nodeId)
  if (summary && text(summary.title)) return text(summary.title)
  const graphNode = ctx.graphNodesById.get(nodeId)
  if (graphNode && text(graphNode.title)) return text(graphNode.title)
  const opTitle = ctx.opTitles.get(nodeId)
  if (opTitle) return opTitle
  return nodeId
}

function nodeLabel(ctx: DescribeContext, id: unknown): string {
  return `节点「${nodeTitle(ctx, id)}」`
}

function edgeEndpoints(ctx: DescribeContext, from: unknown, to: unknown): string {
  return `${nodeTitle(ctx, from)} → ${nodeTitle(ctx, to)}`
}

function edgeLabel(ctx: DescribeContext, edgeId: unknown, fallback?: { from?: unknown; to?: unknown }): string {
  const id = text(edgeId)
  const edge = ctx.edgesById.get(id)
  const from = edge?.from ?? fallback?.from
  const to = edge?.to ?? fallback?.to
  if (from !== undefined && to !== undefined) return `连线「${edgeEndpoints(ctx, from, to)}」`
  return `连线 ${shortId(id) || '未知连线'}`
}

function groupLabel(ctx: DescribeContext, id: unknown): string {
  const groupId = text(id)
  const group = ctx.groupsById.get(groupId)
  const label = text(group?.label) || groupId || '未知分组'
  return `分组「${label}」`
}

function groupTitle(ctx: DescribeContext, id: unknown): string {
  const groupId = text(id)
  if (!groupId) return '未分组'
  const group = ctx.groupsById.get(groupId)
  return text(group?.label) || groupId
}

function stickyLabel(ctx: DescribeContext, id: unknown, fallbackText?: unknown): string {
  const noteId = text(id)
  const note = ctx.notesById.get(noteId)
  const content = firstLine(note?.text ?? fallbackText, 20)
  if (content) return `便签「${content}」`
  return `便签 ${shortId(noteId) || '未知便签'}`
}

/* --------------------------- field formatting --------------------------- */

const NODE_FIELD_ORDER = [
  'status',
  'owner_session',
  'owner_role',
  'title',
  'summary',
  'next_action',
  'blocker_reason',
  'gate_mode',
  'kind',
  'source',
  'tags',
  'target_board',
]

function fieldLabel(key: string, targetHint: 'node' | 'edge' | 'group' | 'sticky' = 'node'): string {
  switch (key) {
    case 'status':
      return '状态'
    case 'owner_session':
      return '负责人'
    case 'owner_role':
      return '负责角色'
    case 'title':
      return '标题'
    case 'summary':
      return '摘要'
    case 'next_action':
      return '下一步'
    case 'blocker_reason':
      return '卡点原因'
    case 'gate_mode':
      return '审批方式'
    case 'kind':
      return '类型'
    case 'source':
      return '源文件'
    case 'tags':
      return '标签'
    case 'target_board':
      return '子画板'
    case 'label':
      return targetHint === 'group' ? '名称' : '标签'
    case 'condition':
      return '条件'
    case 'edge_type':
      return '类型'
    case 'from':
      return '起点'
    case 'to':
      return '终点'
    case 'text':
      return '文本'
    case 'x':
      return 'X'
    case 'y':
      return 'Y'
    case 'width':
      return '宽度'
    case 'height':
      return '高度'
    case 'group_id':
      return '分组'
    case 'color':
      return '颜色'
    case 'collapsed':
      return '折叠'
    case 'frozen':
      return '冻结'
    case 'frozen_by':
      return '冻结来源'
    case 'members':
      return '成员'
    default:
      return key
  }
}

function formatFieldValue(key: string, value: unknown, ctx: DescribeContext, targetHint: 'node' | 'edge' | 'group' | 'sticky'): string {
  switch (key) {
    case 'status':
      return statusText(value)
    case 'kind':
      return kindText(value)
    case 'owner_session':
      return ownerText(value)
    case 'owner_role': {
      const role = text(value)
      return role ? `角色 ${role}` : '无'
    }
    case 'gate_mode':
      return gateModeText(value)
    case 'tags':
      return tagsText(value)
    case 'title':
    case 'summary':
    case 'next_action':
    case 'blocker_reason':
    case 'label':
    case 'condition':
    case 'text':
      return quoted(value, 26)
    case 'source':
    case 'target_board':
      return plain(value, 40)
    case 'edge_type':
      return edgeTypeText(value)
    case 'from':
    case 'to':
      return targetHint === 'edge' ? quoted(nodeTitle(ctx, value), 20) : plain(value, 20)
    case 'group_id':
      return text(value) ? `「${groupTitle(ctx, value)}」` : '未分组'
    case 'color':
      return text(value) || '默认'
    case 'x':
    case 'y':
    case 'width':
    case 'height':
      return text(value) || '0'
    case 'collapsed':
    case 'frozen':
      return yesNo(value)
    case 'frozen_by':
      return text(value) || '无'
    case 'members': {
      const members = Array.isArray(value) ? value.map((id) => nodeTitle(ctx, id)) : []
      return members.length > 0 ? members.map((title) => `「${title}」`).join('、') : '无'
    }
    default:
      return plain(value, 26)
  }
}

function orderKeys(keys: string[], order: string[]): string[] {
  const known = order.filter((key) => keys.includes(key))
  const rest = keys.filter((key) => !order.includes(key)).sort()
  return [...known, ...rest]
}

interface DiffResult {
  changedFields: string[]
  parts: string[]
}

/** Compare an update patch against existing values and render `字段 old → new`. */
function diffFields(
  patch: Record<string, unknown> | null | undefined,
  old: Record<string, unknown>,
  ctx: DescribeContext,
  targetHint: 'node' | 'edge' | 'group' | 'sticky',
  order: string[],
): DiffResult {
  if (!patch || typeof patch !== 'object') return { changedFields: [], parts: [] }
  const keys = orderKeys(Object.keys(patch), order)
  const changedFields: string[] = []
  const parts: string[] = []
  for (const key of keys) {
    const next = patch[key]
    const prev = old[key]
    if (normalizeForCompare(prev) === normalizeForCompare(next)) continue
    changedFields.push(key)
    parts.push(`${fieldLabel(key, targetHint)} ${formatFieldValue(key, prev, ctx, targetHint)} → ${formatFieldValue(key, next, ctx, targetHint)}`)
  }
  return { changedFields, parts }
}

/* ----------------------------- op describers ---------------------------- */

function describeUpdateNode(op: Extract<CanvasOp, { op: 'update_node' }>, ctx: DescribeContext): Omit<ProposalChangeItem, 'index' | 'op'> {
  const node = ctx.nodesById.get(op.node_id)
  const oldValues: Record<string, unknown> = node ? (node as unknown as Record<string, unknown>) : {}
  const diff = diffFields(op.patch as Record<string, unknown>, oldValues, ctx, 'node', NODE_FIELD_ORDER)
  const label = node ? `节点「${node.title || op.node_id}」` : `节点「${nodeTitle(ctx, op.node_id)}」`
  return {
    target: 'node',
    action: 'update',
    label,
    detail: diff.parts.length > 0 ? diff.parts.join('；') : '没有字段发生变化',
    nodeIds: [op.node_id],
    changedFields: diff.changedFields,
  }
}

function describeAddNode(op: Extract<CanvasOp, { op: 'add_node' }>, ctx: DescribeContext): Omit<ProposalChangeItem, 'index' | 'op'> {
  const node = op.node ?? {}
  const id = text(node.id)
  const title = text(node.title) || id || '新节点'
  const parts: string[] = []
  if (node.kind) parts.push(`类型 ${kindLabel(node.kind)}`)
  if (node.status) parts.push(`状态 ${statusLabel(node.status)}`)
  if (node.summary) parts.push(`摘要 ${quoted(node.summary, 22)}`)
  if (node.owner_session) parts.push(`负责人 ${ownerText(node.owner_session)}`)
  if (node.owner_role) parts.push(`负责角色 角色 ${node.owner_role}`)
  if (node.gate_mode) parts.push(`审批方式 ${gateModeText(node.gate_mode)}`)
  if (node.tags && node.tags.length > 0) parts.push(`标签 ${tagsText(node.tags)}`)
  if (node.source) parts.push(`源文件 ${plain(node.source, 36)}`)
  if (node.blocker_reason) parts.push(`卡点原因 ${quoted(node.blocker_reason, 20)}`)
  if (node.next_action) parts.push(`下一步 ${quoted(node.next_action, 20)}`)
  if (node.target_board) parts.push(`子画板 ${node.target_board}`)
  if (op.layout) {
    const layoutParts: string[] = []
    if (op.layout.x !== undefined || op.layout.y !== undefined) layoutParts.push(`位置 ${op.layout.x ?? 0}, ${op.layout.y ?? 0}`)
    if (op.layout.width !== undefined || op.layout.height !== undefined) layoutParts.push(`尺寸 ${op.layout.width ?? '默认'}×${op.layout.height ?? '默认'}`)
    if (op.layout.group_id) layoutParts.push(`分组「${groupTitle(ctx, op.layout.group_id)}」`)
    if (layoutParts.length > 0) parts.push(layoutParts.join(' '))
  }
  return {
    target: 'node',
    action: 'add',
    label: `节点「${title}」`,
    detail: parts.length > 0 ? parts.join(' · ') : '新建节点',
    nodeIds: id ? [id] : undefined,
  }
}

function describeRemoveNode(op: Extract<CanvasOp, { op: 'remove_node' }>, ctx: DescribeContext): Omit<ProposalChangeItem, 'index' | 'op'> {
  return {
    target: 'node',
    action: 'remove',
    label: `节点「${nodeTitle(ctx, op.node_id)}」`,
    detail: op.delete_file ? '移除节点及其源文件' : '移除节点（相关连线一并移除）',
    nodeIds: [op.node_id],
  }
}

function describeUpdateNodeBody(op: Extract<CanvasOp, { op: 'update_node_body' }>, ctx: DescribeContext): Omit<ProposalChangeItem, 'index' | 'op'> {
  const content = typeof op.content === 'string' ? op.content : ''
  const first = firstLine(content, 26)
  return {
    target: 'node',
    action: 'content',
    label: `${nodeLabel(ctx, op.node_id)}正文`,
    detail: `字数 → ${charCount(content)} 字 · 首行${first ? `「${first}」` : '为空'}`,
    nodeIds: [op.node_id],
    changedFields: ['content'],
  }
}

function describeReplaceNodeLines(op: Extract<CanvasOp, { op: 'replace_node_lines' }>, ctx: DescribeContext): Omit<ProposalChangeItem, 'index' | 'op'> {
  const content = typeof op.content === 'string' ? op.content : ''
  const first = firstLine(content, 26)
  const newLines = content.length > 0 ? content.split('\n').length : 0
  return {
    target: 'node',
    action: 'content',
    label: `${nodeLabel(ctx, op.node_id)}第 ${op.start_line}–${op.end_line} 行`,
    detail: `替换为 ${newLines} 行 · 首行${first ? `「${first}」` : '为空'}`,
    nodeIds: [op.node_id],
    changedFields: ['start_line', 'end_line', 'content'],
  }
}

function describeUpdateEdge(op: Extract<CanvasOp, { op: 'update_edge' }>, ctx: DescribeContext): Omit<ProposalChangeItem, 'index' | 'op'> {
  const oldEdge = ctx.edgesById.get(op.edge_id)
  const oldValues: Record<string, unknown> = oldEdge ? (oldEdge as unknown as Record<string, unknown>) : {}
  const diff = diffFields(op.patch as Record<string, unknown>, oldValues, ctx, 'edge', ['label', 'condition', 'edge_type', 'from', 'to'])
  const from = op.patch?.from ?? oldEdge?.from
  const to = op.patch?.to ?? oldEdge?.to
  return {
    target: 'edge',
    action: 'update',
    label: edgeLabel(ctx, op.edge_id, { from, to }),
    detail: diff.parts.length > 0 ? diff.parts.join('；') : '没有字段发生变化',
    edgeIds: [op.edge_id],
    nodeIds: [oldEdge?.from, oldEdge?.to].filter((id): id is string => Boolean(id)),
    changedFields: diff.changedFields,
  }
}

function describeAddEdge(op: Extract<CanvasOp, { op: 'add_edge' }>, ctx: DescribeContext): Omit<ProposalChangeItem, 'index' | 'op'> {
  const edge = op.edge ?? { from: '', to: '' }
  const parts: string[] = [edgeTypeText(edge.edge_type)]
  if (edge.label) parts.push(`标签${quoted(edge.label, 20)}`)
  if (edge.condition) parts.push(`条件${quoted(edge.condition, 20)}`)
  return {
    target: 'edge',
    action: 'add',
    label: `连线「${edgeEndpoints(ctx, edge.from, edge.to)}」`,
    detail: parts.join(' · '),
    edgeIds: edge.id ? [edge.id] : undefined,
    nodeIds: [edge.from, edge.to].filter(Boolean),
  }
}

function describeRemoveEdge(op: Extract<CanvasOp, { op: 'remove_edge' }>, ctx: DescribeContext): Omit<ProposalChangeItem, 'index' | 'op'> {
  const edge = ctx.edgesById.get(op.edge_id)
  return {
    target: 'edge',
    action: 'remove',
    label: edgeLabel(ctx, op.edge_id),
    detail: '移除连线',
    edgeIds: [op.edge_id],
    nodeIds: [edge?.from, edge?.to].filter((id): id is string => Boolean(id)),
  }
}

function describeSetNodeLayout(op: Extract<CanvasOp, { op: 'set_node_layout' }>, ctx: DescribeContext): Omit<ProposalChangeItem, 'index' | 'op'> {
  const oldLayout = ctx.layouts[op.node_id] ?? {}
  const patch = op.patch ?? {}
  const changedFields: string[] = []
  const parts: string[] = []
  const changed = (key: string) => {
    const prev = (oldLayout as unknown as Record<string, unknown>)[key]
    const next = (patch as Record<string, unknown>)[key]
    if (next === undefined) return false
    const same = key === 'group_id' || key === 'color' ? normalizeForCompare(prev ?? null) === normalizeForCompare(next ?? null) : normalizeForCompare(prev) === normalizeForCompare(next)
    return !same
  }
  if (changed('x') || changed('y')) {
    if (changed('x')) changedFields.push('x')
    if (changed('y')) changedFields.push('y')
    const nextX = patch.x ?? oldLayout.x ?? 0
    const nextY = patch.y ?? oldLayout.y ?? 0
    parts.push(`坐标 (${oldLayout.x ?? 0}, ${oldLayout.y ?? 0}) → (${nextX}, ${nextY})`)
  }
  if (changed('width') || changed('height')) {
    if (changed('width')) changedFields.push('width')
    if (changed('height')) changedFields.push('height')
    parts.push(`尺寸 ${oldLayout.width ?? '默认'}×${oldLayout.height ?? '默认'} → ${patch.width ?? oldLayout.width ?? '默认'}×${patch.height ?? oldLayout.height ?? '默认'}`)
  }
  if (changed('group_id')) {
    changedFields.push('group_id')
    parts.push(`分组「${groupTitle(ctx, oldLayout.group_id)}」→「${groupTitle(ctx, patch.group_id)}」`)
  }
  if (changed('color')) {
    changedFields.push('color')
    parts.push(`颜色 ${text(oldLayout.color) || '默认'} → ${text(patch.color) || '默认'}`)
  }
  if (changed('frozen')) {
    changedFields.push('frozen')
    parts.push(`冻结 ${yesNo(oldLayout.frozen)} → ${yesNo(patch.frozen)}`)
  }
  if (changed('frozen_by')) {
    changedFields.push('frozen_by')
    parts.push(`冻结来源 ${text(oldLayout.frozen_by) || '无'} → ${text(patch.frozen_by) || '无'}`)
  }
  const move = changedFields.some((key) => key === 'x' || key === 'y' || key === 'width' || key === 'height' || key === 'group_id')
  return {
    target: 'node',
    action: move ? 'move' : 'update',
    label: `${nodeLabel(ctx, op.node_id)}布局`,
    detail: parts.length > 0 ? parts.join(' · ') : '布局无变化',
    nodeIds: [op.node_id],
    changedFields,
  }
}

function viewportText(viewport: { x?: number; y?: number; zoom?: number } | undefined): string {
  if (!viewport) return ''
  const x = Number.isFinite(viewport.x) ? Math.round(viewport.x as number) : 0
  const y = Number.isFinite(viewport.y) ? Math.round(viewport.y as number) : 0
  const zoom = Number.isFinite(viewport.zoom) ? Number(viewport.zoom) : 1
  return `视口 (${x}, ${y}) · ${zoom.toFixed(2)}×`
}

function describeSetLayout(op: Extract<CanvasOp, { op: 'set_layout' }>): Omit<ProposalChangeItem, 'index' | 'op'> {
  const parts: string[] = []
  const nodeIds = (op.nodes ?? []).map((node) => node.id)
  const groupIds = (op.groups ?? []).map((group) => group.id)
  if (nodeIds.length > 0) parts.push(`更新 ${nodeIds.length} 个节点位置`)
  if (groupIds.length > 0) parts.push(`更新 ${groupIds.length} 个分组位置`)
  const noteIds = (op.notes ?? []).map((note) => note.id)
  if (noteIds.length > 0) parts.push(`更新 ${noteIds.length} 张便签`)
  if (op.viewport) parts.push(viewportText(op.viewport))
  return {
    target: 'board',
    action: 'move',
    label: '画板布局',
    detail: parts.length > 0 ? parts.join(' · ') : '无布局变更',
    nodeIds: nodeIds.length > 0 ? nodeIds : undefined,
    groupIds: groupIds.length > 0 ? groupIds : undefined,
    changedFields: op.viewport ? ['viewport'] : ['layout'],
  }
}

function describeAddGroup(op: Extract<CanvasOp, { op: 'add_group' }>, ctx: DescribeContext): Omit<ProposalChangeItem, 'index' | 'op'> {
  const group = (op.group ?? {}) as Record<string, unknown>
  const id = text(group.id)
  const label = text(group.label) || id || '新分组'
  const parts: string[] = []
  if (group.x !== undefined || group.y !== undefined) parts.push(`位置 ${group.x ?? 0}, ${group.y ?? 0}`)
  if (group.width !== undefined || group.height !== undefined) parts.push(`尺寸 ${group.width ?? '默认'}×${group.height ?? '默认'}`)
  const members = Array.isArray(group.members) ? group.members.map((member) => text(member)).filter(Boolean) : []
  if (members.length > 0) {
    const titles = members.slice(0, 3).map((member) => nodeTitle(ctx, member))
    parts.push(`成员 ${members.length} 个（${titles.join('、')}${members.length > 3 ? ' 等' : ''}）`)
  }
  if (group.frozen) parts.push('已冻结')
  if (group.collapsed) parts.push('已折叠')
  if (text(group.color)) parts.push(`颜色 ${text(group.color)}`)
  return {
    target: 'group',
    action: 'add',
    label: `分组「${label}」`,
    detail: parts.length > 0 ? parts.join(' · ') : '新建分组',
    groupIds: id ? [id] : undefined,
  }
}

function describeUpdateGroup(op: Extract<CanvasOp, { op: 'update_group' }>, ctx: DescribeContext): Omit<ProposalChangeItem, 'index' | 'op'> {
  const oldGroup = ctx.groupsById.get(op.group_id)
  const oldValues: Record<string, unknown> = oldGroup ? (oldGroup as unknown as Record<string, unknown>) : {}
  const patch = op.patch as Record<string, unknown>
  const diff = diffFields(patch, oldValues, ctx, 'group', ['label', 'x', 'y', 'width', 'height', 'collapsed', 'color', 'frozen', 'frozen_by', 'members'])
  return {
    target: 'group',
    action: 'update',
    label: groupLabel(ctx, op.group_id),
    detail: diff.parts.length > 0 ? diff.parts.join('；') : '分组属性无变化',
    groupIds: [op.group_id],
    changedFields: diff.changedFields,
  }
}

function describeRemoveGroup(op: Extract<CanvasOp, { op: 'remove_group' }>, ctx: DescribeContext): Omit<ProposalChangeItem, 'index' | 'op'> {
  return {
    target: 'group',
    action: 'remove',
    label: groupLabel(ctx, op.group_id),
    detail: '移除分组（分组内节点保留）',
    groupIds: [op.group_id],
  }
}

function describeAddSticky(op: Extract<CanvasOp, { op: 'add_sticky' }>, ctx: DescribeContext): Omit<ProposalChangeItem, 'index' | 'op'> {
  const note = (op.note ?? {}) as Record<string, unknown>
  const id = text(note.id)
  const content = text(note.text)
  const parts: string[] = []
  if (note.x !== undefined || note.y !== undefined) parts.push(`位置 ${note.x ?? 0}, ${note.y ?? 0}`)
  if (note.width !== undefined || note.height !== undefined) parts.push(`尺寸 ${note.width ?? '默认'}×${note.height ?? '默认'}`)
  if (content) parts.push(`文本 ${charCount(content)} 字${firstLine(content, 18) ? ` · 首行「${firstLine(content, 18)}」` : ''}`)
  return {
    target: 'sticky',
    action: 'add',
    label: stickyLabel(ctx, id, content),
    detail: parts.length > 0 ? parts.join(' · ') : '新建便签',
  }
}

function describeUpdateSticky(op: Extract<CanvasOp, { op: 'update_sticky' }>, ctx: DescribeContext): Omit<ProposalChangeItem, 'index' | 'op'> {
  const oldNote = ctx.notesById.get(op.note_id)
  const oldValues: Record<string, unknown> = oldNote ? (oldNote as unknown as Record<string, unknown>) : {}
  const patch = op.patch as Record<string, unknown>
  const diff = diffFields(patch, oldValues, ctx, 'sticky', ['text', 'x', 'y', 'width', 'height', 'color'])
  const moved = diff.changedFields.some((key) => key === 'x' || key === 'y' || key === 'width' || key === 'height')
  const content = diff.changedFields.includes('text')
  return {
    target: 'sticky',
    action: moved ? 'move' : content ? 'content' : 'update',
    label: stickyLabel(ctx, op.note_id, oldNote?.text),
    detail: diff.parts.length > 0 ? diff.parts.join('；') : '便签无变化',
    changedFields: diff.changedFields,
  }
}

function describeRemoveSticky(op: Extract<CanvasOp, { op: 'remove_sticky' }>, ctx: DescribeContext): Omit<ProposalChangeItem, 'index' | 'op'> {
  return {
    target: 'sticky',
    action: 'remove',
    label: stickyLabel(ctx, op.note_id),
    detail: '移除便签',
  }
}

function describeSetFrozen(op: Extract<CanvasOp, { op: 'set_frozen' }>, ctx: DescribeContext): Omit<ProposalChangeItem, 'index' | 'op'> {
  const isGroup = op.target_kind === 'group'
  return {
    target: isGroup ? 'group' : 'node',
    action: 'update',
    label: isGroup ? groupLabel(ctx, op.target_id) : nodeLabel(ctx, op.target_id),
    detail: `${op.frozen ? '冻结' : '解锁'}${op.by ? `（${op.by}）` : ''}`,
    nodeIds: isGroup ? undefined : [op.target_id],
    groupIds: isGroup ? [op.target_id] : undefined,
    changedFields: ['frozen'],
  }
}

function outputPathOf(ctx: DescribeContext, nodeId: string, outputId: string): string {
  const outputs = ctx.nodesById.get(nodeId)?.outputs ?? []
  const found = outputs.find((output) => output.id === outputId)
  return found?.path ?? ''
}

function describeAttachArtifact(op: Extract<CanvasOp, { op: 'attach_artifact' }>, ctx: DescribeContext): Omit<ProposalChangeItem, 'index' | 'op'> {
  const output = op.output ?? { path: '' }
  const path = text(output.path) || '未命名文件'
  const parts: string[] = [`路径 ${path}`]
  if (output.caption) parts.push(`说明 ${quoted(output.caption, 20)}`)
  if (output.pinned) parts.push('设为封面')
  if (output.version) parts.push(`版本 ${output.version}`)
  if (output.id) parts.push(`ID ${shortId(output.id)}`)
  return {
    target: 'artifact',
    action: 'add',
    label: `${nodeLabel(ctx, op.node_id)}产出图「${basenameOf(path)}」`,
    detail: parts.join(' · '),
    nodeIds: [op.node_id],
  }
}

function describeDetachArtifact(op: Extract<CanvasOp, { op: 'detach_artifact' }>, ctx: DescribeContext): Omit<ProposalChangeItem, 'index' | 'op'> {
  const path = outputPathOf(ctx, op.node_id, op.output_id)
  const name = path ? basenameOf(path) : shortId(op.output_id)
  return {
    target: 'artifact',
    action: 'remove',
    label: `${nodeLabel(ctx, op.node_id)}产出图「${name}」`,
    detail: path ? `移除产出图 ${path}` : `移除产出图 ${shortId(op.output_id)}`,
    nodeIds: [op.node_id],
  }
}

function describePinArtifact(op: Extract<CanvasOp, { op: 'pin_artifact' }>, ctx: DescribeContext): Omit<ProposalChangeItem, 'index' | 'op'> {
  const path = outputPathOf(ctx, op.node_id, op.output_id)
  const name = path ? basenameOf(path) : shortId(op.output_id)
  return {
    target: 'artifact',
    action: 'update',
    label: `${nodeLabel(ctx, op.node_id)}产出图「${name}」`,
    detail: '设为封面',
    nodeIds: [op.node_id],
    changedFields: ['pinned'],
  }
}

function describeAppendDirective(op: Extract<CanvasOp, { op: 'append_directive' }>, ctx: DescribeContext): Omit<ProposalChangeItem, 'index' | 'op'> {
  return {
    target: 'node',
    action: 'content',
    label: `${nodeLabel(ctx, op.node_id)}指令`,
    detail: `追加指令${quoted(op.text, 30)}`,
    nodeIds: [op.node_id],
  }
}

function describeGateDecision(op: Extract<CanvasOp, { op: 'gate_decision' }>, ctx: DescribeContext): Omit<ProposalChangeItem, 'index' | 'op'> {
  const approved = op.decision === 'approve'
  const decision = approved ? '审批通过' : '审批驳回'
  const reopen = !approved && op.reopen_loop_back !== false
  const loopBackIds: string[] = []
  if (reopen) {
    for (const edge of ctx.edgesById.values()) {
      if (edge && edge.from === op.node_id && edge.edge_type === 'loop_back' && !loopBackIds.includes(edge.to)) {
        loopBackIds.push(edge.to)
      }
    }
  }
  const loopBackText = loopBackIds.length > 0
    ? ` · 回退节点${loopBackIds.map((id) => `「${nodeTitle(ctx, id)}」`).join('、')}重新就绪`
    : ''
  return {
    target: 'node',
    action: 'update',
    label: `审批门「${nodeTitle(ctx, op.node_id)}」`,
    detail: `${decision}${op.comment ? ` · 意见${quoted(op.comment, 24)}` : ''}${loopBackText}`,
    nodeIds: [op.node_id, ...loopBackIds],
    changedFields: approved ? ['status'] : ['status', 'blocker_reason', ...(loopBackIds.length > 0 ? ['next_action'] : [])],
  }
}

function describeRelinkSource(op: Extract<CanvasOp, { op: 'relink_source' }>, ctx: DescribeContext): Omit<ProposalChangeItem, 'index' | 'op'> {
  const oldSource = ctx.nodesById.get(op.node_id)?.source ?? ctx.graphNodesById.get(op.node_id)?.source
  return {
    target: 'node',
    action: 'update',
    label: `${nodeLabel(ctx, op.node_id)}源文件`,
    detail: `${text(oldSource) || '未设置'} → ${text(op.source) || '（空）'}`,
    nodeIds: [op.node_id],
    changedFields: ['source'],
  }
}

function describeSetBoardTitle(op: Extract<CanvasOp, { op: 'set_board_title' }>, ctx: DescribeContext): Omit<ProposalChangeItem, 'index' | 'op'> {
  const oldTitle = text(ctx.snapshot.board?.title)
  return {
    target: 'board',
    action: 'update',
    label: '画板标题',
    detail: `${oldTitle ? `「${oldTitle}」` : '（空）'} → 「${text(op.title)}」`,
    changedFields: ['title'],
  }
}

function describeSetPaused(op: Extract<CanvasOp, { op: 'set_paused' }>, ctx: DescribeContext): Omit<ProposalChangeItem, 'index' | 'op'> {
  const oldPaused = ctx.snapshot.paused ?? ctx.snapshot.graph?.paused ?? null
  const suffix = oldPaused !== null && oldPaused !== undefined && oldPaused !== op.paused
    ? `（原${oldPaused ? '已暂停' : '运行中'}）`
    : ''
  return {
    target: 'board',
    action: 'update',
    label: '画板自动流转',
    detail: `${op.paused ? '暂停自动流转' : '恢复自动流转'}${suffix}`,
    changedFields: ['paused'],
  }
}

function automationRuleLabel(rule: { on?: string; notify?: string[] }): string {
  const on = text(rule.on) || '未知条件'
  return truncate(on, 22)
}

function describeSetAutomation(op: Extract<CanvasOp, { op: 'set_automation' }>, ctx: DescribeContext): Omit<ProposalChangeItem, 'index' | 'op'> {
  const oldAuto = ctx.snapshot.graph?.automation ?? null
  const next = op.automation ?? null
  if (!next) {
    return {
      target: 'automation',
      action: 'update',
      label: '自动化配置',
      detail: oldAuto ? '清除全部自动化规则' : '清除自动化配置',
      changedFields: ['automation'],
    }
  }
  const rules = Array.isArray(next.rules) ? next.rules : []
  const oldRules = Array.isArray(oldAuto?.rules) ? oldAuto!.rules! : []
  const enabledCount = rules.filter((rule) => rule.enabled !== false).length
  const parts: string[] = []
  if (oldAuto) {
    if (Boolean(oldAuto.auto_advance) !== Boolean(next.auto_advance)) {
      parts.push(`自动推进 ${onOff(oldAuto.auto_advance)} → ${onOff(next.auto_advance)}`)
    }
  } else {
    parts.push(`自动推进 ${onOff(next.auto_advance)}`)
  }
  if (oldAuto && oldRules.length !== rules.length) parts.push(`规则 ${oldRules.length} → ${rules.length} 条`)
  else parts.push(`规则 ${rules.length} 条`)
  parts.push(`启用 ${enabledCount} / 停用 ${rules.length - enabledCount}`)
  if (oldAuto) {
    for (const rule of rules) {
      const oldRule = oldRules.find(
        (candidate) =>
          text(candidate.on) === text(rule.on) &&
          JSON.stringify(candidate.notify ?? []) === JSON.stringify(rule.notify ?? []),
      )
      if (!oldRule) continue
      const was = oldRule.enabled !== false
      const now = rule.enabled !== false
      if (was !== now) parts.push(`规则「${automationRuleLabel(rule)}」${was ? '启用' : '停用'} → ${now ? '启用' : '停用'}`)
    }
  }
  return {
    target: 'automation',
    action: 'update',
    label: '自动化配置',
    detail: parts.join(' · '),
    changedFields: ['automation'],
  }
}

function describeOp(rawOp: CanvasOp, index: number, ctx: DescribeContext): ProposalChangeItem {
  const opName = rawOp && typeof rawOp === 'object' && typeof (rawOp as { op?: unknown }).op === 'string'
    ? (rawOp as { op: string }).op
    : 'unknown'
  const make = (fields: Omit<ProposalChangeItem, 'index' | 'op'>): ProposalChangeItem => ({ index, op: opName, ...fields })
  if (!rawOp || typeof rawOp !== 'object') {
    return make({ target: 'other', action: 'other', label: `未知操作 ${opName}`, detail: '暂不支持描述该操作' })
  }
  try {
    switch (rawOp.op) {
      case 'add_node':
        return make(describeAddNode(rawOp, ctx))
      case 'remove_node':
        return make(describeRemoveNode(rawOp, ctx))
      case 'update_node':
        return make(describeUpdateNode(rawOp, ctx))
      case 'update_node_body':
        return make(describeUpdateNodeBody(rawOp, ctx))
      case 'replace_node_lines':
        return make(describeReplaceNodeLines(rawOp, ctx))
      case 'add_edge':
        return make(describeAddEdge(rawOp, ctx))
      case 'update_edge':
        return make(describeUpdateEdge(rawOp, ctx))
      case 'remove_edge':
        return make(describeRemoveEdge(rawOp, ctx))
      case 'set_board_title':
        return make(describeSetBoardTitle(rawOp, ctx))
      case 'set_paused':
        return make(describeSetPaused(rawOp, ctx))
      case 'set_automation':
        return make(describeSetAutomation(rawOp, ctx))
      case 'set_node_layout':
        return make(describeSetNodeLayout(rawOp, ctx))
      case 'set_layout':
        return make(describeSetLayout(rawOp))
      case 'add_group':
        return make(describeAddGroup(rawOp, ctx))
      case 'update_group':
        return make(describeUpdateGroup(rawOp, ctx))
      case 'remove_group':
        return make(describeRemoveGroup(rawOp, ctx))
      case 'add_sticky':
        return make(describeAddSticky(rawOp, ctx))
      case 'update_sticky':
        return make(describeUpdateSticky(rawOp, ctx))
      case 'remove_sticky':
        return make(describeRemoveSticky(rawOp, ctx))
      case 'set_frozen':
        return make(describeSetFrozen(rawOp, ctx))
      case 'attach_artifact':
        return make(describeAttachArtifact(rawOp, ctx))
      case 'detach_artifact':
        return make(describeDetachArtifact(rawOp, ctx))
      case 'pin_artifact':
        return make(describePinArtifact(rawOp, ctx))
      case 'append_directive':
        return make(describeAppendDirective(rawOp, ctx))
      case 'gate_decision':
        return make(describeGateDecision(rawOp, ctx))
      case 'relink_source':
        return make(describeRelinkSource(rawOp, ctx))
      default: {
        const unknownName = (rawOp as { op?: string }).op || 'unknown'
        return make({ target: 'other', action: 'other', label: `未知操作 ${unknownName}`, detail: '暂不支持描述该操作' })
      }
    }
  } catch {
    return make({ target: 'other', action: 'other', label: `无法解析操作 ${opName}`, detail: '操作结构异常，已跳过详情' })
  }
}

/**
 * Summarize a proposal's structured operations into readable change items.
 * Old proposals without `ops` return `{ items: [], counts: zero, hasOps: false }`.
 * Never throws on malformed ops / missing snapshot data.
 */
export function summarizeProposalChanges(
  proposal: SummarizableProposal | null | undefined,
  snapshot: ProposalChangeSnapshot | null | undefined,
): ProposalChangeSummary {
  const counts: ProposalChangeCounts = {
    total: 0,
    add: 0,
    remove: 0,
    update: 0,
    move: 0,
    content: 0,
    other: 0,
    targets: { node: 0, edge: 0, group: 0, sticky: 0, artifact: 0, board: 0, automation: 0, other: 0 },
  }
  const ops = Array.isArray(proposal?.ops) ? proposal!.ops! : []
  if (ops.length === 0) return { items: [], counts, hasOps: false }
  const ctx = buildContext(snapshot)
  for (const rawOp of ops) {
    if (rawOp && typeof rawOp === 'object' && (rawOp as { op?: unknown }).op === 'add_node') {
      const node = (rawOp as Extract<CanvasOp, { op: 'add_node' }>).node
      const id = text(node?.id)
      const title = text(node?.title)
      if (id && title) ctx.opTitles.set(id, title)
    }
  }
  const items = ops.map((op, index) => describeOp(op, index, ctx))
  counts.total = items.length
  for (const item of items) {
    counts[item.action] += 1
    counts.targets[item.target] += 1
  }
  return { items, counts, hasOps: true }
}

/** Compact count line: `N 个操作 · 新增 x / 修改 y / 删除 z`. */
export function proposalChangeSummaryText(counts: ProposalChangeCounts): string {
  const modified = counts.update + counts.move + counts.content
  const tail = counts.other > 0 ? ` / 其他 ${counts.other}` : ''
  return `${counts.total} 个操作 · 新增 ${counts.add} / 修改 ${modified} / 删除 ${counts.remove}${tail}`
}
