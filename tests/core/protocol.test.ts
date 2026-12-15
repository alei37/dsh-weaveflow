import { describe, expect, it } from 'vitest'
import {
  assetUrl,
  edgeTypeLabel,
  isCapability,
  isEdgeType,
  isNodeKind,
  isNodeStatus,
  kindLabel,
  nodeCanvasId,
  statusLabel,
  NODE_KINDS,
  NODE_STATUSES,
  EDGE_TYPES,
  CAPABILITIES,
  type NodeKind,
  type NodeStatus,
} from '../../packages/core/src/protocol'

describe('protocol helper functions', () => {
  it('builds asset URLs with optional cache-busting mtime', () => {
    const base = assetUrl('/ws with space', 'assets/a.png')
    expect(base).toContain('/asset?')
    expect(base).toContain('workspace=%2Fws+with+space')
    expect(base).toContain('path=assets%2Fa.png')
    expect(base).not.toContain('&t=')
    expect(assetUrl('/ws', 'x.png', 1234.6)).toContain('&t=1235')
    expect(assetUrl('/ws', 'x.png', Number.NaN)).not.toContain('&t=')
  })

  it('builds collision-free node canvas ids', () => {
    expect(nodeCanvasId('board', 'node')).toBe('board\u0000node')
    expect(nodeCanvasId('a', 'b')).not.toBe(nodeCanvasId('ab', ''))
  })

  it('labels every status and falls back for unknown values', () => {
    const labels = Object.fromEntries(NODE_STATUSES.map((status) => [status, statusLabel(status)]))
    expect(labels).toEqual({
      pending: '待开始',
      ready: '就绪',
      running: '进行中',
      waiting_review: '待审核',
      blocked: '阻塞',
      done: '完成',
      failed: '失败',
    })
    expect(statusLabel('custom' as NodeStatus)).toBe('custom')
  })

  it('labels every node kind and falls back for unknown values', () => {
    const labels = Object.fromEntries(NODE_KINDS.map((kind) => [kind, kindLabel(kind)]))
    expect(labels).toEqual({
      step: '步骤',
      gate: '审批门',
      group_ref: '分组',
      board_link: '子画板',
      note: '说明',
      reference: '引用',
      artifact: '结果图',
    })
    expect(kindLabel('custom' as NodeKind)).toBe('custom')
  })

  it('labels edge types', () => {
    expect(edgeTypeLabel(undefined)).toBe('依赖边')
    expect(edgeTypeLabel('normal')).toBe('依赖边')
    expect(edgeTypeLabel('conditional')).toBe('条件边')
    expect(edgeTypeLabel('loop_back')).toBe('回环边')
    for (const type of EDGE_TYPES) expect(typeof edgeTypeLabel(type)).toBe('string')
  })

  it('validates status, kind, edge type and capability values', () => {
    for (const status of NODE_STATUSES) expect(isNodeStatus(status)).toBe(true)
    for (const kind of NODE_KINDS) expect(isNodeKind(kind)).toBe(true)
    for (const type of EDGE_TYPES) expect(isEdgeType(type)).toBe(true)
    for (const cap of CAPABILITIES) expect(isCapability(cap)).toBe(true)
    for (const value of [undefined, null, 1, {}, 'nope']) {
      expect(isNodeStatus(value)).toBe(false)
      expect(isNodeKind(value)).toBe(false)
      expect(isEdgeType(value)).toBe(false)
      expect(isCapability(value)).toBe(false)
    }
  })
})
