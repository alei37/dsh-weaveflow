/**
 * Stage 1.1 — gate reject modal helpers + server render.
 */
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { BoardSnapshot, GraphEdge, NodeSummary } from '@dsh-weaveflow/core/protocol'
import {
  buildGateRejectOp,
  gateRejectHint,
  gateRejectToast,
  loopBackTargets,
  type LoopBackTarget,
} from '../../packages/web-ui/src/gate-reject'
import { GateRejectModal } from '../../packages/web-ui/src/GateRejectModal'

function summary(id: string, over: Partial<NodeSummary> = {}): NodeSummary {
  return {
    id,
    kind: 'step',
    title: id,
    status: 'pending',
    summary: '',
    tags: [],
    owner_session: null,
    owner_role: null,
    blocker_reason: null,
    next_action: null,
    source: `nodes/${id}.md`,
    source_exists: true,
    internal: false,
    degraded: false,
    issues: [],
    outputs: [],
    cover: null,
    group_id: null,
    frozen: false,
    frozen_by: null,
    notes_count: 0,
    pending_proposals: 0,
    has_directives: false,
    ...over,
  }
}

function edge(id: string, from: string, to: string, edgeType: GraphEdge['edge_type'] = 'normal'): GraphEdge {
  return { id, from, to, edge_type: edgeType }
}

function snapshot(nodes: NodeSummary[], edges: GraphEdge[]): BoardSnapshot {
  return {
    workspaceKey: '/ws',
    board: { id: 'board-1', title: 'Board', path: 'workflows/board-1/BOARD.md', pinned: false, archived: false },
    rev: 4,
    paused: false,
    graph: {
      schema_version: 1,
      board_id: 'board-1',
      paused: false,
      nodes: nodes.map((node) => ({ id: node.id, kind: node.kind, title: node.title })),
      edges,
    },
    graph_error: null,
    nodes,
    edges,
    layout: { schema_version: 1, rev: 1, groups: [], nodes: {}, notes: [] },
    proposals: [],
    previews: [],
    alerts: [],
    acl_mode: 'open',
    board_links: {},
    my_roles: [],
    my_capabilities: ['read', 'topology.write'],
    server_time: 1,
  }
}

const nodes = [
  summary('g', { kind: 'gate', title: '验收门', status: 'waiting_review', gate_mode: 'human' }),
  summary('impl', { title: '实现功能', status: 'done' }),
  summary('verify', { title: '验收（回归）', status: 'waiting_review', frozen: true }),
  summary('deg', { title: '解析降级节点', status: 'blocked', degraded: true }),
  summary('other', { title: '其他门', kind: 'gate', status: 'waiting_review' }),
]

const edges = [
  edge('lb-impl', 'g', 'impl', 'loop_back'),
  // duplicate loop_back edge must not duplicate the target
  edge('lb-impl-2', 'g', 'impl', 'loop_back'),
  edge('lb-verify', 'g', 'verify', 'loop_back'),
  edge('lb-deg', 'g', 'deg', 'loop_back'),
  edge('lb-missing', 'g', 'ghost-node', 'loop_back'),
  // not from this gate / not a loop_back edge
  edge('lb-other', 'other', 'x', 'loop_back'),
  edge('normal-g', 'g', 'verify', 'normal'),
]

const snap = snapshot(nodes, edges)

/* ------------------------------------------------------------------ */
/* 1. loop_back target discovery                                       */
/* ------------------------------------------------------------------ */

describe('loopBackTargets', () => {
  it('keeps only loop_back edges leaving the gate, deduped and in node order', () => {
    const targets = loopBackTargets(snap, 'g')
    expect(targets.map((target) => target.id)).toEqual(['impl', 'verify', 'deg', 'ghost-node'])
    expect(targets.map((target) => target.title)).toEqual(['实现功能', '验收（回归）', '解析降级节点', 'ghost-node'])
    expect(targets.find((target) => target.id === 'impl')?.frozen).toBe(false)
    expect(targets.find((target) => target.id === 'verify')?.frozen).toBe(true)
    expect(targets.find((target) => target.id === 'deg')?.degraded).toBe(true)
    expect(targets.find((target) => target.id === 'ghost-node')?.external).toBe(true)
    expect(targets.find((target) => target.id === 'impl')?.external).toBe(false)
  })

  it('returns [] without a snapshot / gate id or when nothing loops back', () => {
    expect(loopBackTargets(null, 'g')).toEqual([])
    expect(loopBackTargets(snap, null)).toEqual([])
    expect(loopBackTargets(snap, 'impl')).toEqual([])
    expect(loopBackTargets(snapshot([summary('g', { kind: 'gate' })], []), 'g')).toEqual([])
  })
})

/* ------------------------------------------------------------------ */
/* 2. hint copy                                                        */
/* ------------------------------------------------------------------ */

describe('gateRejectHint', () => {
  const target = (over: Partial<LoopBackTarget> = {}): LoopBackTarget => ({
    id: 'impl',
    title: '实现功能',
    frozen: false,
    degraded: false,
    external: false,
    ...over,
  })

  it('handles a single target with frozen / external / degraded notes', () => {
    expect(gateRejectHint([target()])).toBe('驳回后将重新激活回退节点「实现功能」（impl）')
    expect(gateRejectHint([target({ frozen: true })])).toBe(
      '驳回后将重新激活回退节点「实现功能」（impl）（已冻结，不会自动重激活）',
    )
    expect(gateRejectHint([target({ external: true, frozen: false, degraded: false })])).toBe(
      '驳回后将重新激活回退节点「实现功能」（impl）（节点缺失，无法重激活）',
    )
    expect(gateRejectHint([target({ degraded: true })])).toBe(
      '驳回后将重新激活回退节点「实现功能」（impl）（解析降级，可能无法重激活）',
    )
  })

  it('summarises multiple targets and their blockers', () => {
    const hint = gateRejectHint([
      target(),
      target({ id: 'verify', title: '验收', frozen: true }),
      target({ id: 'deg', title: '解析', degraded: true }),
      target({ id: 'gone', title: 'gone', external: true }),
    ])
    expect(hint).toContain('驳回后将重新激活 4 个回退节点：实现功能（impl）、验收（verify）、解析（deg）、gone')
    expect(hint).toContain('其中 1 个已冻结，不会自动重激活')
    expect(hint).toContain('1 个节点缺失，无法重激活')
    expect(hint).toContain('1 个解析降级，可能无法重激活')
  })

  it('switches wording when the user opts out and returns null without targets', () => {
    expect(gateRejectHint([target()], { reopen: false })).toBe('驳回后不会重新激活回退节点「实现功能」（impl）')
    expect(gateRejectHint([target(), target({ id: 'v' })], { reopen: false })).toBe(
      '驳回后不会重新激活 2 个回退节点：实现功能（impl）、实现功能（v）',
    )
    expect(gateRejectHint([])).toBeNull()
    expect(gateRejectHint(null)).toBeNull()
  })
})

/* ------------------------------------------------------------------ */
/* 3. reject op + toast                                                */
/* ------------------------------------------------------------------ */

describe('buildGateRejectOp', () => {
  it('omits an empty comment so core writes its default reason', () => {
    expect(buildGateRejectOp('g', '   ')).toEqual({ op: 'gate_decision', node_id: 'g', decision: 'reject' })
    expect(buildGateRejectOp('g', null)).toEqual({ op: 'gate_decision', node_id: 'g', decision: 'reject' })
    expect(buildGateRejectOp('g')).toEqual({ op: 'gate_decision', node_id: 'g', decision: 'reject' })
  })

  it('trims the comment and collapses whitespace', () => {
    expect(buildGateRejectOp('g', '  缺少  回归测试 ')).toEqual({
      op: 'gate_decision',
      node_id: 'g',
      decision: 'reject',
      comment: '缺少 回归测试',
    })
  })

  it('sends reopen_loop_back: false only on explicit opt-out', () => {
    expect(buildGateRejectOp('g', 'x', { reopen: true })).toEqual({
      op: 'gate_decision',
      node_id: 'g',
      decision: 'reject',
      comment: 'x',
    })
    expect(buildGateRejectOp('g', 'x', { reopen: false })).toEqual({
      op: 'gate_decision',
      node_id: 'g',
      decision: 'reject',
      comment: 'x',
      reopen_loop_back: false,
    })
  })
})

describe('gateRejectToast', () => {
  it('mentions the re-opened count when effects report it', () => {
    expect(gateRejectToast(0, 0)).toBe('审批门已驳回')
    expect(gateRejectToast(1, 0)).toBe('审批门已驳回，回退节点已重新就绪')
    expect(gateRejectToast(3, 2)).toBe('审批门已驳回，2 个回退节点已重新就绪')
    expect(gateRejectToast(2, 0, { reopen: false })).toBe('审批门已驳回')
  })
})

/* ------------------------------------------------------------------ */
/* 4. GateRejectModal SSR                                             */
/* ------------------------------------------------------------------ */

const gateNode = nodes[0]!

describe('GateRejectModal render', () => {
  it('renders title, comment textarea, re-activation checkbox and footer', () => {
    const html = renderToStaticMarkup(
      React.createElement(GateRejectModal, {
        node: gateNode,
        snapshot: snap,
        onSubmit: async () => ({ ok: true, applied: true, board_id: 'board-1' }),
        onClose() {},
        onToast() {},
      }),
    )
    expect(html).toContain('驳回审批门「验收门」')
    expect(html).toContain('aria-label="驳回原因"')
    expect(html).toContain('placeholder="简短说明驳回原因（可留空使用默认说明）"')
    expect(html).toContain('maxLength="200"')
    expect(html).toContain('type="checkbox"')
    expect(html).toContain('checked=""')
    expect(html).toContain('驳回后重新激活回退节点')
    expect(html).toContain('驳回后将重新激活')
    expect(html).toContain('取消')
    expect(html).toContain('cc-gate-reject-submit')
    expect(html).toContain('cc-modal-actions')
  })

  it('hides the checkbox and hint when the gate has no loop_back targets', () => {
    const plain = snapshot([summary('g2', { kind: 'gate', title: '空门', status: 'waiting_review' })], [])
    const html = renderToStaticMarkup(
      React.createElement(GateRejectModal, {
        node: plain.nodes[0]!,
        snapshot: plain,
        onSubmit: async () => ({ ok: true, applied: true, board_id: 'board-1' }),
        onClose() {},
      }),
    )
    expect(html).toContain('驳回审批门「空门」')
    expect(html).not.toContain('type="checkbox"')
    expect(html).not.toContain('驳回后将重新激活')
  })
})