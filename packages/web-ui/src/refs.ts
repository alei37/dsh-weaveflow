/**
 * `@引用` token vocabulary shared by the selection bar, node drawer and assign
 * popover. Pure helpers; the host composes the authoritative message on
 * `/assign`, these are for display chips and the local "insert into composer"
 * fallback.
 */
import type { BoardSnapshot, Capability, EdgeType, ReferenceSpec } from '@dsh-weaveflow/core/protocol'
import { edgeTypeLabel, kindLabel } from '@dsh-weaveflow/core/protocol'
import { truncate } from './util'

export const CAPABILITY_LABELS: Record<Capability, string> = {
  read: '读取',
  propose: '提议',
  'topology.write': '拓扑修改',
  'layout.write': '布局调整',
  'content.write': '内容修改',
  'runtime.write': '状态推进',
  'runtime.report': '进度汇报',
  'review.write': '评审写入',
  admin: '管理',
}

/** Capability chips shown in the assign popover (host computes ticket defaults). */
export function expectedCapabilities(refs: ReferenceSpec[]): Capability[] {
  const caps = new Set<Capability>()
  for (const ref of refs) {
    switch (ref.kind) {
      case 'node':
      case 'node_lines':
      case 'node_image':
        caps.add('content.write')
        break
      case 'region':
      case 'group':
        caps.add('content.write')
        caps.add('layout.write')
        break
      case 'edge':
        caps.add('topology.write')
        break
      default:
        break
    }
  }
  if (caps.size === 0) caps.add('content.write')
  return Array.from(caps)
}

/** Stable key for React lists of reference chips. */
export function referenceKey(ref: ReferenceSpec): string {
  switch (ref.kind) {
    case 'node':
      return `node:${ref.board_id ?? ''}:${ref.node_id}`
    case 'region':
      return `region:${ref.board_id ?? ''}:${ref.node_ids.join(',')}`
    case 'group':
      return `group:${ref.board_id ?? ''}:${ref.group_id}`
    case 'edge':
      return `edge:${ref.board_id ?? ''}:${ref.edge_id}`
    case 'node_lines':
      return `lines:${ref.board_id ?? ''}:${ref.node_id}:${ref.lines[0]}-${ref.lines[1]}`
    case 'node_image':
      return `img:${ref.board_id ?? ''}:${ref.node_id}:${ref.output_id}`
    default:
      return JSON.stringify(ref)
  }
}

export function nodeToken(nodeId: string): string {
  return `@node:${nodeId}`
}

export function linesToken(nodeId: string, lines: [number, number]): string {
  const [start, end] = lines
  return start === end ? `@node:${nodeId}#L${start}` : `@node:${nodeId}#L${start}-L${end}`
}

export function imageToken(nodeId: string, outputId: string): string {
  return `@node:${nodeId}#img:${outputId}`
}

/** Canonical reference token, including the `@board:<id>/` prefix across boards. */
export function referenceToken(ref: ReferenceSpec, currentBoardId?: string | null): string {
  let token: string
  switch (ref.kind) {
    case 'node':
      token = `@node:${ref.node_id}`
      break
    case 'region':
      token = `@region[${ref.node_ids.join(',')}]`
      break
    case 'group':
      token = `@group:${ref.group_id}`
      break
    case 'edge':
      token = `@edge:${ref.edge_id}`
      break
    case 'node_lines':
      token = linesToken(ref.node_id, ref.lines)
      break
    case 'node_image':
      token = imageToken(ref.node_id, ref.output_id)
      break
    default:
      token = '@ref'
  }
  if (ref.board_id && currentBoardId && ref.board_id !== currentBoardId) return `@board:${ref.board_id}/${token}`
  return token
}

export function nodeTitle(snapshot: BoardSnapshot | null | undefined, nodeId: string): string {
  if (!snapshot) return nodeId
  const found = snapshot.nodes.find((n) => n.id === nodeId)
  return found?.title || nodeId
}

/** Human readable second line under a reference chip. */
export function referenceLabel(ref: ReferenceSpec, snapshot: BoardSnapshot | null | undefined): string {
  const boardId = snapshot?.board.id
  switch (ref.kind) {
    case 'node': {
      const node = snapshot?.nodes.find((n) => n.id === ref.node_id)
      return node ? `${node.title} · ${kindLabel(node.kind)}` : ref.node_id
    }
    case 'region': {
      const titles = ref.node_ids.map((id) => (snapshot?.nodes.find((n) => n.id === id)?.title ?? id))
      return titles.length > 0 ? titles.map((t) => truncate(t, 18)).join('、') : '空白区域'
    }
    case 'group': {
      const group = snapshot?.layout.groups.find((g) => g.id === ref.group_id)
      return group ? `分组「${group.label}」` : ref.group_id
    }
    case 'edge': {
      const edge = snapshot?.edges.find((e) => e.id === ref.edge_id)
      if (!edge) return ref.edge_id
      const from = nodeTitle(snapshot, edge.from)
      const to = nodeTitle(snapshot, edge.to)
      const label = edge.label || edge.condition || edgeTypeLabel(edge.edge_type)
      return `${truncate(from, 16)} → ${truncate(to, 16)} · ${truncate(label, 20)}`
    }
    case 'node_lines': {
      const title = nodeTitle(snapshot, ref.node_id)
      return `${truncate(title, 20)} 第 ${ref.lines[0]}–${ref.lines[1]} 行`
    }
    case 'node_image': {
      const node = snapshot?.nodes.find((n) => n.id === ref.node_id)
      const output = node?.outputs.find((o) => o.id === ref.output_id)
      return `${truncate(node?.title ?? ref.node_id, 18)} · 结果图 ${output?.caption || output?.path || ref.output_id}`
    }
    default:
      return ''
  }
}

/**
 * Plain-text reference block used for "insert into current conversation"
 * (local fallback when assignment tickets are not needed). The host builds the
 * full prompt for `/assign`.
 */
export function composeLocalReferenceText(
  refs: ReferenceSpec[],
  snapshot: BoardSnapshot | null | undefined,
  instruction?: string,
): string {
  const lines: string[] = []
  for (const ref of refs) {
    const token = referenceToken(ref, snapshot?.board.id)
    const label = referenceLabel(ref, snapshot)
    lines.push(label ? `${token} 「${label}」` : token)
  }
  const body = lines.join('\n')
  const ask = instruction?.trim()
  if (body && ask) return `${body}\n\n${ask}`
  if (body) return `${body}\n\n请基于以上画布对象进行处理，并说明你的修改计划。`
  return ask ?? ''
}

/** Build a ReferenceSpec from a selection of canvas elements. */
export function selectionReferences(input: {
  nodeIds?: string[]
  groupId?: string
  edgeId?: string
  boardId?: string | null
}): ReferenceSpec[] {
  const refs: ReferenceSpec[] = []
  const board = input.boardId ?? undefined
  if (input.edgeId) {
    refs.push({ kind: 'edge', edge_id: input.edgeId, ...(board ? { board_id: board } : {}) })
  }
  if (input.groupId) {
    refs.push({ kind: 'group', group_id: input.groupId, ...(board ? { board_id: board } : {}) })
  }
  const nodes = input.nodeIds ?? []
  if (nodes.length === 1 && !input.groupId && !input.edgeId) {
    refs.push({ kind: 'node', node_id: nodes[0]!, ...(board ? { board_id: board } : {}) })
  } else if (nodes.length > 0) {
    refs.push({ kind: 'region', node_ids: [...nodes], ...(board ? { board_id: board } : {}) })
  }
  return refs
}

export const EDGE_TYPE_ORDER: EdgeType[] = ['normal', 'conditional', 'loop_back']

export const EDGE_TYPE_LABELS: Record<EdgeType, string> = {
  normal: '依赖边',
  conditional: '条件边',
  loop_back: '回环边',
}

export const REVIEW_MODE_LABELS: Record<'direct' | 'preview_then_accept', string> = {
  direct: '直接修改',
  preview_then_accept: '先预览再写入',
}

export const REVIEW_MODE_HINTS: Record<'direct' | 'preview_then_accept', string> = {
  direct: 'AI 持票直接写入授权范围，仍在撤销历史中。',
  preview_then_accept: 'AI 的修改先生成差异/幽灵预览，由你接受后才落盘。',
}
