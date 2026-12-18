/**
 * Pure helpers for the list view's high-frequency actions (Stage 3.3):
 * placing a new node (optionally inside a group), building the `add_node` op for
 * the inline create row, the per-row owner quick-switch options and the
 * read-only capability check. No React, no DOM: safe to unit-test in node.
 */
import type { BoardSnapshot, CanvasOp, SessionInfo } from '@dsh-weaveflow/core/protocol'
import { GROUP_PADDING } from './grouping'
import { shortId } from './ids'
import { ownerLabel } from './util'

/** Default geometry for a node created from the list view (matches `CanvasBoard`). */
export const NEW_NODE_WIDTH = 268
export const NEW_NODE_HEIGHT = 132

/** Vertical gap between an existing node bottom and the new node. */
const STACK_GAP = 24

export interface NewNodeLayout {
  x: number
  y: number
  width: number
  height: number
  /** Target group id, or null for an ungrouped node. */
  group_id: string | null
}

function groupMembers(snapshot: BoardSnapshot, groupId: string): string[] {
  const layout = snapshot.layout
  const members: string[] = []
  for (const node of snapshot.nodes ?? []) {
    if (!node) continue
    const layoutGroup = layout?.nodes?.[node.id]?.group_id
    if ((layoutGroup ?? node.group_id ?? null) === groupId) members.push(node.id)
  }
  return members
}

/**
 * Where to place a node created from the list view.
 *
 * - With a group: inside the group's padding box, below the lowest existing
 *   member (or just under the group header when the group is empty).
 * - Without a group: below the whole board (aligned to the leftmost node), so
 *   the new card never overlaps existing work.
 */
export function newNodeLayout(
  listSnapshot: BoardSnapshot | null | undefined,
  groupId: string | null | undefined,
): NewNodeLayout {
  const snapshot = listSnapshot
  const layout = snapshot?.layout
  const nodes = layout?.nodes ?? {}
  const gid = typeof groupId === 'string' && groupId ? groupId : null
  const group = gid ? (layout?.groups ?? []).find((item) => item && item.id === gid) : undefined

  if (group) {
    let bottom = group.y + GROUP_PADDING.top
    for (const memberId of groupMembers(snapshot!, group.id)) {
      const rect = nodes[memberId]
      if (!rect) continue
      bottom = Math.max(bottom, rect.y + (rect.height ?? NEW_NODE_HEIGHT))
    }
    return {
      x: Math.round(group.x + GROUP_PADDING.left),
      y: Math.round(bottom + STACK_GAP),
      width: NEW_NODE_WIDTH,
      height: NEW_NODE_HEIGHT,
      group_id: group.id,
    }
  }

  let minX = Number.POSITIVE_INFINITY
  let maxBottom = Number.NEGATIVE_INFINITY
  for (const rect of Object.values(nodes)) {
    if (!rect || !Number.isFinite(rect.x) || !Number.isFinite(rect.y)) continue
    minX = Math.min(minX, rect.x)
    maxBottom = Math.max(maxBottom, rect.y + (rect.height ?? NEW_NODE_HEIGHT))
  }
  if (!Number.isFinite(minX) || !Number.isFinite(maxBottom)) {
    return { x: 80, y: 80, width: NEW_NODE_WIDTH, height: NEW_NODE_HEIGHT, group_id: null }
  }
  return {
    x: Math.round(minX),
    y: Math.round(maxBottom + STACK_GAP),
    width: NEW_NODE_WIDTH,
    height: NEW_NODE_HEIGHT,
    group_id: null,
  }
}

/**
 * Build the `add_node` op for the inline create row. Returns `null` when the
 * trimmed title is empty, so callers can keep the submit disabled.
 */
export function buildNewNodeOp(
  listSnapshot: BoardSnapshot | null | undefined,
  title: string,
  groupId?: string | null,
): CanvasOp | null {
  const clean = typeof title === 'string' ? title.replace(/\s+/g, ' ').trim() : ''
  if (!clean) return null
  return {
    op: 'add_node',
    node: { title: clean, kind: 'step', status: 'pending' },
    layout: newNodeLayout(listSnapshot, groupId ?? null),
  }
}

/**
 * Enter-to-submit guard for the inline create input. Returns false while an IME
 * composition is active (so confirming Chinese/Japanese candidates with Enter
 * does not create a node) and for Shift+Enter.
 */
export function shouldSubmitOnEnter(event: {
  key: string
  shiftKey?: boolean
  keyCode?: number
  nativeEvent?: { isComposing?: boolean }
}): boolean {
  if (event.key !== 'Enter' || event.shiftKey) return false
  if (event.nativeEvent?.isComposing) return false
  // Legacy Safari reports keyCode 229 while composing.
  if (event.keyCode === 229) return false
  return true
}

/** Whether the current actor may create nodes (topology writes). */
export function canWriteTopology(snapshot: BoardSnapshot | null | undefined): boolean {
  const caps = snapshot?.my_capabilities
  if (!Array.isArray(caps)) return true
  return caps.includes('topology.write')
}

export interface NodeOwnerOption {
  /** Session id, or '' for 未分配. */
  value: string
  label: string
  /** Full title (session title + id) for the option tooltip. */
  title: string
  active: boolean
}

/**
 * Options of the list-row owner select: 「未分配」 first, then the sessions of
 * THIS workspace (a global session list would be thousands of entries in a
 * long-running profile). Running sessions and the current owner stay visible
 * even when `in_workspace` is unknown; a current owner missing from `sessions`
 * is kept as an extra option so the select never loses its value.
 */
export function nodeOwnerOptions(
  sessions: readonly SessionInfo[] | null | undefined,
  current?: string | null,
): NodeOwnerOption[] {
  const owner = typeof current === 'string' ? current.trim() : ''
  const options: NodeOwnerOption[] = [
    { value: '', label: '未分配', title: '不指定负责人', active: owner === '' },
  ]
  const list = sessions ?? []
  const scoped = list.some((session) => session && session.in_workspace === true)
    ? list.filter((session) => session && (session.in_workspace === true || session.sessionId === owner))
    : list
  const seen = new Set<string>()
  for (const session of scoped) {
    const id = session?.sessionId
    if (!id || seen.has(id)) continue
    seen.add(id)
    const label = (session.displayTitle ?? '').trim() || (session.title ?? '').trim() || ownerLabel(id, null)
    options.push({
      value: id,
      label,
      title: `${label}（${id}）`,
      active: id === owner,
    })
  }
  if (owner && !seen.has(owner)) {
    const label = ownerLabel(owner, null)
    options.push({ value: owner, label, title: `${label}（不在当前工作区会话列表中）`, active: true })
  }
  return options
}