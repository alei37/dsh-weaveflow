/**
 * Phase lanes are groups sorted along the horizontal axis. Shared by the
 * topbar quick-jump chips and the canvas keyboard helpers; never written back.
 */
import type { BoardSnapshot, GroupLayout } from '@dsh-weaveflow/core/protocol'

export interface PhaseInfo {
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

export function computePhases(snapshot: BoardSnapshot | null | undefined): PhaseInfo[] {
  if (!snapshot) return []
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
}
