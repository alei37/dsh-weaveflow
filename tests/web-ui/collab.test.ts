import { describe, expect, it, vi } from 'vitest'
import type {
  Alert,
  BoardLinkInfo,
  BoardSnapshot,
  GraphEdge,
  NodeSummary,
  NoteEntry,
  Preview,
  StickyNote,
} from '@dsh-weaveflow/core/protocol'
import {
  activityActorLabel,
  activityNodeTarget,
  applyInstructionPreset,
  ASSIGN_PRESETS,
  boardLinkProgressLabel,
  boardProgress,
  changedNodeIds,
  DEFAULT_ASSIGN_INSTRUCTION,
  formatActivityTime,
  isNodeActiveRunning,
  ownerMicroBadge,
  searchBoard,
  STATUS_FILTERS,
  statusFilterMatch,
} from '../../packages/web-ui/src/collab'
import { getActivity } from '../../packages/web-ui/src/api'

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

function snapshot(over: Partial<BoardSnapshot> = {}): BoardSnapshot {
  const base: BoardSnapshot = {
    workspaceKey: '/ws',
    board: { id: 'board-1', title: 'Board One', path: 'workflows/board-1/BOARD.md', pinned: false, archived: false },
    rev: 1,
    paused: false,
    graph: { schema_version: 1, board_id: 'board-1', paused: false, nodes: [], edges: [] },
    graph_error: null,
    nodes: [],
    edges: [],
    layout: { schema_version: 1, rev: 1, groups: [], nodes: {}, notes: [] },
    proposals: [],
    previews: [],
    alerts: [],
    acl_mode: 'role_based',
    board_links: {},
    my_roles: [],
    my_capabilities: ['read'],
    server_time: 1000,
  }
  return { ...base, ...over }
}

function sticky(id: string, text: string): StickyNote {
  return { id, text, x: 0, y: 0, width: 220, height: 124 }
}

function preview(id: string, status: Preview['status'], nodeIds: string[]): Preview {
  return {
    id,
    ticket_id: `t-${id}`,
    board_id: 'board-1',
    session_id: 'session-1',
    created_at: '2026-12-17T00:00:00Z',
    files: [],
    before_rev: 1,
    status,
    visual: { changed: { node_ids: nodeIds } },
  }
}

/* ------------------------------------------------------------------ */
/* Filters / progress                                                  */
/* ------------------------------------------------------------------ */

function filterSnapshot(): BoardSnapshot {
  const nodes: NodeSummary[] = [
    summary('a', {
      status: 'ready',
      title: 'Plan Research',
      tags: ['alpha'],
      owner_role: 'role:researcher',
      summary: 'draft research plan',
    }),
    summary('b', { status: 'running', title: 'Gate Review', owner_session: 'session-abc123' }),
    summary('c', { status: 'waiting_review', title: 'Review Output' }),
    summary('d', { status: 'blocked', title: 'Blocked Work' }),
    summary('e', { status: 'failed', title: 'Failed Task' }),
    summary('f', { status: 'done', title: 'Done Task' }),
    summary('g', { status: 'pending', title: 'Missing Source', source_exists: false }),
    summary('h', { status: 'pending', title: 'Degraded Note', degraded: true }),
    summary('i', { status: 'done', title: 'Alerted Node' }),
    summary('j', { status: 'done', title: 'Proposal Node', pending_proposals: 2 }),
    summary('k', { status: 'done', title: 'Preview Node' }),
    summary('l', { status: 'done', title: 'Accepted Preview Node' }),
    summary('m', { status: 'pending', title: 'Issue Node', issues: [{ code: 'WARN', message: 'bad ref' }] }),
  ]
  const edges: GraphEdge[] = [
    { id: 'e1', from: 'a', to: 'b' },
    { id: 'e2', from: 'b', to: 'c' },
    { id: 'e3', from: 'd', to: 'e' },
    { id: 'e4', from: 'f', to: 'g' },
    { id: 'e5', from: 'g', to: 'h' },
    { id: 'e6', from: 'h', to: 'i' },
    { id: 'e7', from: 'k', to: 'j' },
  ]
  const alerts: Alert[] = [
    {
      id: 'al1',
      board_id: 'board-1',
      kind: 'PARSE_ERROR',
      node_id: 'i',
      message: 'node parse failed',
      detected_at: '2026-12-17T00:00:00Z',
    },
    { id: 'al2', board_id: 'board-1', kind: 'OTHER', message: 'board-wide warning', detected_at: '2026-12-17T00:00:00Z' },
  ]
  const previews: Preview[] = [
    preview('p1', 'pending', ['k']),
    preview('p2', 'accepted', ['l']),
  ]
  return snapshot({ nodes, edges, alerts, previews })
}

function ids(match: { nodeIds: Set<string>; edgeIds: Set<string> }): { nodes: string[]; edges: string[] } {
  return { nodes: [...match.nodeIds].sort(), edges: [...match.edgeIds].sort() }
}

describe('status filters', () => {
  const snap = filterSnapshot()

  it('exposes the six filter labels (frontier right after all)', () => {
    expect(STATUS_FILTERS.map((f) => f.id)).toEqual([
      'all',
      'frontier',
      'active',
      'review',
      'issues',
      'proposals',
    ])
    expect(STATUS_FILTERS.map((f) => f.label)).toEqual([
      '全部',
      '当前前沿',
      '进行中',
      '待审批',
      '阻塞与异常',
      '待处理提议',
    ])
    for (const f of STATUS_FILTERS) expect(f.title.length).toBeGreaterThan(0)
  })

  it('handles null / undefined snapshots', () => {
    expect(statusFilterMatch(null, 'issues')).toEqual({
      filter: 'issues',
      active: true,
      nodeIds: new Set(),
      edgeIds: new Set(),
    })
    expect(statusFilterMatch(undefined, 'all')).toEqual({
      filter: 'all',
      active: false,
      nodeIds: new Set(),
      edgeIds: new Set(),
    })
  })

  it('all: inactive and includes every node and edge', () => {
    const match = statusFilterMatch(snap, 'all')
    expect(match.filter).toBe('all')
    expect(match.active).toBe(false)
    expect([...match.nodeIds]).toEqual(snap.nodes.map((n) => n.id))
    expect([...match.edgeIds]).toEqual(snap.edges.map((e) => e.id))
  })

  it('active: ready and running nodes plus incident edges', () => {
    const match = statusFilterMatch(snap, 'active')
    expect(match.active).toBe(true)
    expect(ids(match)).toEqual({ nodes: ['a', 'b'], edges: ['e1', 'e2'] })
  })

  it('review: waiting_review nodes plus incident edges', () => {
    const match = statusFilterMatch(snap, 'review')
    expect(match.active).toBe(true)
    expect(ids(match)).toEqual({ nodes: ['c'], edges: ['e2'] })
  })

  it('issues: blocked / failed / missing / degraded / parse issues / node alerts', () => {
    const match = statusFilterMatch(snap, 'issues')
    expect(match.active).toBe(true)
    // Global alert without node_id must not pull unrelated nodes in.
    expect(ids(match)).toEqual({
      nodes: ['d', 'e', 'g', 'h', 'i', 'm'],
      edges: ['e3', 'e4', 'e5', 'e6'],
    })
  })

  it('proposals: pending_proposals and pending previews (not accepted ones)', () => {
    const match = statusFilterMatch(snap, 'proposals')
    expect(match.active).toBe(true)
    expect(ids(match)).toEqual({ nodes: ['j', 'k'], edges: ['e7'] })
  })
})

describe('boardProgress', () => {
  it('counts every status and rounds the done percentage', () => {
    const progress = boardProgress(filterSnapshot())
    expect(progress.total).toBe(13)
    expect(progress.done).toBe(5)
    expect(progress.percent).toBe(38)
    expect(progress.counts).toEqual({
      pending: 3,
      ready: 1,
      running: 1,
      waiting_review: 1,
      blocked: 1,
      done: 5,
      failed: 1,
    })
  })

  it('handles empty snapshots without dividing by zero', () => {
    for (const empty of [null, undefined, snapshot()]) {
      const progress = boardProgress(empty)
      expect(progress.total).toBe(0)
      expect(progress.done).toBe(0)
      expect(progress.percent).toBe(0)
      expect(Object.keys(progress.counts).sort()).toEqual(
        ['blocked', 'done', 'failed', 'pending', 'ready', 'running', 'waiting_review'].sort(),
      )
      for (const value of Object.values(progress.counts)) expect(value).toBe(0)
    }
  })

  it('rounds percentages', () => {
    const snap = snapshot({
      nodes: [summary('a', { status: 'done' }), summary('b'), summary('c')],
    })
    expect(boardProgress(snap).percent).toBe(33)
  })
})

/* ------------------------------------------------------------------ */
/* Search                                                              */
/* ------------------------------------------------------------------ */

function searchSnapshot(): BoardSnapshot {
  const nodes: NodeSummary[] = [
    summary('research-plan', {
      title: 'Plan Research',
      tags: ['alpha', '文献'],
      owner_role: 'role:reviewer',
      owner_session: 'session-abc123',
      summary: 'draft research plan for gate review',
    }),
    summary('gate-review', { title: 'Gate Review', status: 'waiting_review' }),
    summary('owner-node', { title: 'Owner Node', owner_session: 'session-zq7x9', summary: 'plain summary' }),
    summary('summary-node', { title: 'Plain', summary: 'contains unique word telescope inside body' }),
    summary('mixed-node', {
      title: 'Alpha Task',
      tags: ['beta'],
      summary: 'gamma delta',
      owner_session: 'session-zz9988',
    }),
  ]
  return snapshot({
    nodes,
    layout: {
      schema_version: 1,
      rev: 1,
      groups: [],
      nodes: {},
      notes: [
        sticky('sticky-1', 'remember to check telescope alignment before launch'),
        sticky('sticky-2', '第二便签：把调研结果同步给评审人'),
        sticky('sticky-empty', '   '),
      ],
    },
  })
}

describe('searchBoard', () => {
  const snap = searchSnapshot()

  it('returns nothing for empty queries or empty snapshots', () => {
    expect(searchBoard(snap, '')).toEqual([])
    expect(searchBoard(snap, '   \t ')).toEqual([])
    expect(searchBoard(null, 'research')).toEqual([])
    expect(searchBoard(undefined, 'research')).toEqual([])
    expect(searchBoard(snapshot(), 'anything')).toEqual([])
    expect(searchBoard(snap, 'zzzqqqxxx')).toEqual([])
  })

  it('matches node title case-insensitively', () => {
    const hits = searchBoard(snap, 'RESEARCH')
    expect(hits[0]).toMatchObject({
      kind: 'node',
      id: 'research-plan',
      title: 'Plan Research',
      field: 'title',
      score: 110,
    })
    expect(hits[0].snippet.length).toBeGreaterThan(0)
    // Only one node matches; a low-scoring fuzzy sticky hit may follow.
    expect(hits.filter((h) => h.kind === 'node')).toHaveLength(1)
    for (const other of hits.slice(1)) expect(other.score).toBeLessThan(110)
  })

  it('matches node id', () => {
    const hits = searchBoard(snap, 'GATE-REVIEW')
    expect(hits).toHaveLength(1)
    expect(hits[0]).toMatchObject({ kind: 'node', id: 'gate-review', title: 'Gate Review', field: 'id' })
    expect(hits[0].score).toBeGreaterThan(100)
  })

  it('matches tags (including Chinese) and owners', () => {
    const tagHits = searchBoard(snap, '文献')
    expect(tagHits).toHaveLength(1)
    expect(tagHits[0]).toMatchObject({ id: 'research-plan', field: 'tag' })
    expect(tagHits[0].snippet).toContain('#文献')

    const ownerHits = searchBoard(snap, 'zq7x9')
    expect(ownerHits).toHaveLength(1)
    expect(ownerHits[0]).toMatchObject({ id: 'owner-node', field: 'owner' })

    const roleHits = searchBoard(snap, 'reviewer')
    expect(roleHits).toHaveLength(1)
    expect(roleHits[0]).toMatchObject({ id: 'research-plan', field: 'owner' })
  })

  it('matches summary and sticky notes, ranking stickies by their note weight', () => {
    const hits = searchBoard(snap, 'telescope')
    expect(hits.map((h) => [h.kind, h.id])).toEqual([
      ['sticky', 'sticky-1'],
      ['node', 'summary-node'],
    ])
    expect(hits[0]).toMatchObject({ field: 'note', score: 55 })
    expect(hits[0].title.startsWith('remember')).toBe(true)
    expect(hits[0].title.endsWith('…')).toBe(true)
    expect(hits[0].snippet).toContain('telescope')
    expect(hits[1]).toMatchObject({ field: 'summary', score: 35 })
    expect(hits[1].snippet).toContain('telescope')
  })

  it('matches sticky notes in Chinese', () => {
    const hits = searchBoard(snap, '调研')
    expect(hits).toHaveLength(1)
    expect(hits[0]).toMatchObject({
      kind: 'sticky',
      id: 'sticky-2',
      title: '第二便签：把调研结果同步给评审人',
      snippet: '第二便签：把调研结果同步给评审人',
      field: 'note',
    })
  })

  it('supports fuzzy in-order subsequence matching', () => {
    const fuzzy = snapshot({ nodes: [summary('x', { title: 'Research' })] })
    const sub = searchBoard(fuzzy, 'RSH')
    expect(sub).toHaveLength(1)
    expect(sub[0]).toMatchObject({ kind: 'node', id: 'x', field: 'title', score: 55 })
    // Contiguous substring still scores higher than a subsequence.
    const sub2 = searchBoard(fuzzy, 'RCH')
    expect(sub2).toHaveLength(1)
    expect(sub2[0].score).toBe(110)
  })

  it('requires every whitespace-separated token to match the item (across fields)', () => {
    const hits = searchBoard(snap, '  ALPHA   ZZ9988 ')
    expect(hits).toHaveLength(1)
    expect(hits[0]).toMatchObject({ id: 'mixed-node', title: 'Alpha Task', field: 'title', score: 181 })

    const multi = searchBoard(snap, 'research plan')
    expect(multi[0]).toMatchObject({ id: 'research-plan', field: 'title' })
    expect(multi[0].score).toBe(231)
    expect(multi.filter((h) => h.kind === 'node')).toHaveLength(1)
    for (const other of multi.slice(1)) expect(other.score).toBeLessThan(231)

    // Tokens split across two different nodes yield nothing.
    expect(searchBoard(snap, 'research zz9988')).toEqual([])
  })

  it('falls back to node id when the title is empty', () => {
    const s = snapshot({ nodes: [summary('untitled-node', { title: '' })] })
    const hits = searchBoard(s, 'untitled-node')
    expect(hits).toHaveLength(1)
    expect(hits[0]).toMatchObject({ kind: 'node', id: 'untitled-node', title: 'untitled-node', field: 'id' })
  })

  it('sorts equal scores deterministically by title then id', () => {
    const s = snapshot({
      nodes: [summary('z-id', { title: 'Same' }), summary('a-id', { title: 'Same' })],
    })
    const hits = searchBoard(s, 'same')
    expect(hits.map((h) => h.id)).toEqual(['a-id', 'z-id'])
  })

  it('applies default and clamped limits', () => {
    const nodes: NodeSummary[] = []
    for (let i = 0; i < 60; i++) {
      nodes.push(summary(`m${String(i).padStart(2, '0')}`, { title: `Match ${String(i).padStart(2, '0')}` }))
    }
    const big = snapshot({ nodes })
    expect(searchBoard(big, 'match')).toHaveLength(12)
    expect(searchBoard(big, 'match', { limit: 3 })).toHaveLength(3)
    expect(searchBoard(big, 'match', { limit: 0 })).toHaveLength(1)
    expect(searchBoard(big, 'match', { limit: -5 })).toHaveLength(1)
    expect(searchBoard(big, 'match', { limit: 30 })).toHaveLength(30)
    expect(searchBoard(big, 'match', { limit: 100 })).toHaveLength(50)
    expect(searchBoard(big, 'match', { limit: Number.NaN })).toHaveLength(12)
  })
})

/* ------------------------------------------------------------------ */
/* Activity helpers                                                    */
/* ------------------------------------------------------------------ */

describe('activity helpers', () => {
  it('derives the target node from node_id or first node_ids entry', () => {
    expect(activityNodeTarget({ node_id: 'a', node_ids: ['b'] })).toBe('a')
    expect(activityNodeTarget({ node_id: undefined, node_ids: ['b', 'c'] })).toBe('b')
    expect(activityNodeTarget({ node_id: '', node_ids: ['x'] })).toBe('x')
    expect(activityNodeTarget({ node_id: undefined, node_ids: [] })).toBeNull()
    expect(activityNodeTarget(null)).toBeNull()
    expect(activityNodeTarget(undefined)).toBeNull()
  })

  it('labels human, system and null actors', () => {
    expect(activityActorLabel(null)).toBe('系统')
    expect(activityActorLabel(undefined)).toBe('系统')
    expect(activityActorLabel({ kind: 'human', name: ' 张三 ' })).toBe('张三')
    expect(activityActorLabel({ kind: 'human' })).toBe('人类')
    expect(activityActorLabel({ kind: 'human', name: '   ' })).toBe('人类')
    expect(activityActorLabel({ kind: 'system' })).toBe('自动化')
    expect(activityActorLabel({ kind: 'system', name: 'cron' })).toBe('cron')
  })

  it('labels session actors from session titles, names, then short ids', () => {
    const sessions = [
      { sessionId: 'session-123456789', title: '备用标题', displayTitle: '主标题' },
      { sessionId: 'session-title-only', title: '只有标题' },
      { sessionId: 'session-empty', title: '   ', displayTitle: '' },
    ]
    expect(activityActorLabel({ kind: 'session', session_id: 'session-123456789' }, sessions)).toBe('主标题')
    expect(activityActorLabel({ kind: 'session', session_id: 'session-title-only' }, sessions)).toBe('只有标题')
    expect(activityActorLabel({ kind: 'session', session_id: 'session-empty', name: 'Bot' }, sessions)).toBe('Bot')
    expect(activityActorLabel({ kind: 'session', session_id: 'session-empty' }, sessions)).toBe('会话 …-empty')
    expect(activityActorLabel({ kind: 'session', session_id: 'session-123456789' })).toBe('会话 …456789')
    expect(activityActorLabel({ kind: 'session', session_id: 'abc' })).toBe('会话 abc')
    expect(activityActorLabel({ kind: 'session', session_id: 'not-listed', name: 'Scout' }, sessions)).toBe('Scout')
    expect(activityActorLabel({ kind: 'session', session_id: 'sess-missing' }, sessions)).toBe('会话 …issing')
    expect(activityActorLabel({ kind: 'session' })).toBe('会话 …')
  })

  it('formats ISO timestamps as local HH:MM:SS', () => {
    expect(formatActivityTime(new Date(2026, 11, 17, 9, 5, 7).toISOString())).toBe('09:05:07')
    expect(formatActivityTime(new Date(2026, 0, 2, 0, 0, 0).toISOString())).toBe('00:00:00')
    expect(formatActivityTime(new Date(2026, 5, 1, 23, 59, 59).toISOString())).toBe('23:59:59')
  })

  it('falls back to slicing the original time and rejects invalid input', () => {
    expect(formatActivityTime('invalid 08:09:10')).toBe('08:09:10')
    expect(formatActivityTime('T8:09:10')).toBe('08:09:10')
    expect(formatActivityTime('not-a-time')).toBe('')
    expect(formatActivityTime('')).toBe('')
    expect(formatActivityTime('   ')).toBe('')
  })
})

/* ------------------------------------------------------------------ */
/* Running / badges                                                    */
/* ------------------------------------------------------------------ */

describe('isNodeActiveRunning', () => {
  it('is true for running nodes or nodes owned by a running session', () => {
    expect(isNodeActiveRunning({ status: 'running', owner_session: null }, new Set())).toBe(true)
    expect(isNodeActiveRunning({ status: 'running', owner_session: null }, null)).toBe(true)
    expect(isNodeActiveRunning({ status: 'done', owner_session: 'session-1' }, new Set(['session-1']))).toBe(true)
    expect(isNodeActiveRunning({ status: 'pending', owner_session: 'session-1' }, new Set(['session-1']))).toBe(true)
  })

  it('is false otherwise', () => {
    expect(isNodeActiveRunning({ status: 'done', owner_session: 'session-1' }, new Set(['session-2']))).toBe(false)
    expect(isNodeActiveRunning({ status: 'done', owner_session: 'session-1' }, null)).toBe(false)
    expect(isNodeActiveRunning({ status: 'done', owner_session: 'session-1' }, undefined)).toBe(false)
    expect(isNodeActiveRunning({ status: 'done', owner_session: null }, new Set(['session-1']))).toBe(false)
    expect(isNodeActiveRunning(null, new Set(['session-1']))).toBe(false)
    expect(isNodeActiveRunning(undefined, new Set(['session-1']))).toBe(false)
  })
})

describe('ownerMicroBadge', () => {
  it('returns null when neither owner field is set', () => {
    expect(ownerMicroBadge(null)).toBeNull()
    expect(ownerMicroBadge(undefined)).toBeNull()
    expect(ownerMicroBadge({ owner_role: null, owner_session: null })).toBeNull()
    expect(ownerMicroBadge({ owner_role: '   ', owner_session: '' })).toBeNull()
  })

  it('prefers owner_role and strips @ / role: prefixes', () => {
    expect(ownerMicroBadge({ owner_role: 'role:reviewer', owner_session: null })).toEqual({
      text: 'RE',
      title: '负责人：role:reviewer',
    })
    expect(ownerMicroBadge({ owner_role: '@qa', owner_session: 'session-abc' })).toEqual({
      text: 'QA',
      title: '负责人：@qa',
    })
    expect(ownerMicroBadge({ owner_role: 'role:ops', owner_session: null })?.text).toBe('OP')
    expect(ownerMicroBadge({ owner_role: 'role:审批负责人', owner_session: null })?.text).toBe('审批')
  })

  it('falls back to owner_session with common prefixes stripped', () => {
    expect(ownerMicroBadge({ owner_role: null, owner_session: 'session-abc123' })).toEqual({
      text: 'AB',
      title: '负责人：session-abc123',
    })
    expect(ownerMicroBadge({ owner_role: null, owner_session: 'ses_9x7k' })?.text).toBe('9X')
    expect(ownerMicroBadge({ owner_role: null, owner_session: 'sess_xy12' })?.text).toBe('XY')
    expect(ownerMicroBadge({ owner_role: null, owner_session: 'plainid' })?.text).toBe('PL')
  })

  it('never returns empty text (falls back to AI)', () => {
    expect(ownerMicroBadge({ owner_role: '@', owner_session: null })?.text).toBe('AI')
    expect(ownerMicroBadge({ owner_role: 'role:', owner_session: null })?.text).toBe('AI')
    expect(ownerMicroBadge({ owner_role: null, owner_session: 'session-' })?.text).toBe('AI')
    expect(ownerMicroBadge({ owner_role: null, owner_session: '___' })?.text).toBe('AI')
  })
})

/* ------------------------------------------------------------------ */
/* Snapshot diffing                                                    */
/* ------------------------------------------------------------------ */

function reviewEntry(over: Partial<NoteEntry> = {}): NoteEntry {
  return {
    id: 'rv1',
    node_id: 'a',
    ts: '2026-12-17T00:00:00Z',
    author: { kind: 'human', name: '评审人' },
    kind: 'review',
    text: 'looks good',
    verdict: 'pass',
    ...over,
  }
}

function diffSnapshot(): BoardSnapshot {
  return snapshot({
    nodes: [
      summary('a', {
        title: 'Node A',
        summary: 'sum A',
        tags: ['t1', 't2'],
        owner_session: 'session-1',
        owner_role: 'role:dev',
        frozen: true,
        frozen_by: 'human',
        notes_count: 2,
        pending_proposals: 1,
        degraded: false,
        source_exists: true,
        issues: [{ code: 'C', message: 'msg one' }],
        outputs: [{ id: 'o1', path: 'out/a.md', caption: 'cap', mtime: 100 }],
        review: reviewEntry(),
      }),
      summary('b', { title: 'Node B', summary: 'sum B' }),
      summary('c', { title: 'Node C', summary: 'sum C' }),
    ],
  })
}

function withNode(base: BoardSnapshot, id: string, patch: Partial<NodeSummary>): BoardSnapshot {
  return { ...base, nodes: base.nodes.map((node) => (node.id === id ? { ...node, ...patch } : node)) }
}

describe('changedNodeIds', () => {
  const snap = diffSnapshot()

  it('never flashes on first load or with no next snapshot', () => {
    expect(changedNodeIds(null, snap)).toEqual([])
    expect(changedNodeIds(undefined, snap)).toEqual([])
    expect(changedNodeIds(snap, snap)).toEqual([])
    expect(changedNodeIds(snap, null)).toEqual([])
    expect(changedNodeIds(snap, undefined)).toEqual([])
  })

  it('ignores a board switch', () => {
    const other = { ...snap, board: { ...snap.board, id: 'board-2' } }
    expect(changedNodeIds(snap, other)).toEqual([])
  })

  it('ignores identical nodes with fresh object identities', () => {
    const copy: BoardSnapshot = {
      ...snap,
      nodes: snap.nodes.map((node) => ({
        ...node,
        tags: [...node.tags],
        issues: node.issues.map((issue) => ({ ...issue })),
        outputs: node.outputs.map((output) => ({ ...output })),
        review: node.review ? { ...node.review } : null,
      })),
    }
    expect(changedNodeIds(snap, copy)).toEqual([])
  })

  it.each<[string, Partial<NodeSummary>]>([
    ['title', { title: 'Node A2' }],
    ['status', { status: 'running' }],
    ['summary', { summary: 'sum A2' }],
    ['tags', { tags: ['t1', 't2', 't3'] }],
    ['owner_session', { owner_session: 'session-2' }],
    ['owner_role', { owner_role: 'role:qa' }],
    ['frozen', { frozen: false }],
    ['frozen_by', { frozen_by: 'other' }],
    ['notes_count', { notes_count: 3 }],
    ['pending_proposals', { pending_proposals: 2 }],
    ['degraded', { degraded: true }],
    ['source_exists', { source_exists: false }],
    ['issues message', { issues: [{ code: 'C', message: 'msg two' }] }],
    ['outputs id', { outputs: [{ id: 'o2', path: 'out/a.md', caption: 'cap', mtime: 100 }] }],
    ['outputs path', { outputs: [{ id: 'o1', path: 'out/a2.md', caption: 'cap', mtime: 100 }] }],
    ['outputs caption', { outputs: [{ id: 'o1', path: 'out/a.md', caption: 'new cap', mtime: 100 }] }],
    ['outputs mtime', { outputs: [{ id: 'o1', path: 'out/a.md', caption: 'cap', mtime: 101 }] }],
    ['review id', { review: reviewEntry({ id: 'rv2' }) }],
    ['review verdict', { review: reviewEntry({ verdict: 'fail' }) }],
    ['review text', { review: reviewEntry({ text: 'needs work' }) }],
    ['review cleared', { review: null }],
  ])('detects a changed %s', (_label, patch) => {
    expect(changedNodeIds(snap, withNode(snap, 'a', patch))).toEqual(['a'])
  })

  it('reports ids in next snapshot order, includes new nodes and ignores removed ones', () => {
    const reordered = withNode(withNode(snap, 'c', { title: 'Node C2' }), 'a', { status: 'running' })
    const next: BoardSnapshot = {
      ...reordered,
      nodes: [reordered.nodes[2], reordered.nodes[0], { ...reordered.nodes[1], summary: 'sum B2' }],
    }
    expect(changedNodeIds(snap, next)).toEqual(['c', 'a', 'b'])

    const prevWithExtra: BoardSnapshot = { ...snap, nodes: [...snap.nodes, summary('x', { title: 'Extra' })] }
    expect(changedNodeIds(prevWithExtra, snap)).toEqual([])

    const withNew: BoardSnapshot = { ...snap, nodes: [...snap.nodes, summary('d', { title: 'Node D' })] }
    expect(changedNodeIds(snap, withNew)).toEqual(['d'])
  })
})

/* ------------------------------------------------------------------ */
/* Assign presets                                                      */
/* ------------------------------------------------------------------ */

describe('assign presets', () => {
  it('exports the default instruction and exactly four presets', () => {
    expect(DEFAULT_ASSIGN_INSTRUCTION).toBe('请根据引用内容完成修改，并同步更新节点的状态与摘要。')
    expect(ASSIGN_PRESETS).toHaveLength(4)
    expect(ASSIGN_PRESETS.map((p) => p.id)).toEqual(['execute', 'review', 'split', 'diagnose'])
    expect(ASSIGN_PRESETS.map((p) => p.label)).toEqual(['执行并回填', '质检评审', '拆分子步骤', '诊断阻塞'])
    expect(ASSIGN_PRESETS.map((p) => p.text)).toEqual([
      '请执行该节点描述的工作，完成后回填节点摘要与产出物，并将状态更新为 done。',
      '请对该节点的产出进行质检评审，并用 canvas_note_append 追加带 verdict 的评审结论；如有问题请列出阻塞原因。',
      '请将该节点拆分为可执行的子步骤节点并补充依赖连线，保持原有引用范围与权限约束。',
      '请诊断该节点阻塞或失败的原因，给出修复方案；如需要结构修改请通过 canvas_propose 提交提议。',
    ])
  })

  it('replaces empty, whitespace and default instructions with the preset', () => {
    for (const preset of ASSIGN_PRESETS) {
      expect(applyInstructionPreset('', preset.text)).toBe(preset.text)
      expect(applyInstructionPreset('   \n ', preset.text)).toBe(preset.text)
      expect(applyInstructionPreset(DEFAULT_ASSIGN_INSTRUCTION, preset.text)).toBe(preset.text)
      expect(applyInstructionPreset(`  ${DEFAULT_ASSIGN_INSTRUCTION}  `, preset.text)).toBe(preset.text)
    }
  })

  it('appends the preset after trimming trailing whitespace and is idempotent', () => {
    const preset = ASSIGN_PRESETS[0].text
    expect(applyInstructionPreset('自定义要求', preset)).toBe(`自定义要求\n\n${preset}`)
    expect(applyInstructionPreset('自定义要求  \n', preset)).toBe(`自定义要求\n\n${preset}`)

    const once = applyInstructionPreset('自定义要求', preset)
    expect(applyInstructionPreset(once, preset)).toBe(once)
    expect(applyInstructionPreset(`前文 ${preset} 后文`, preset)).toBe(`前文 ${preset} 后文`)
  })

  it('keeps the current text when the preset is empty', () => {
    expect(applyInstructionPreset('自定义要求', '')).toBe('自定义要求')
  })
})

/* ------------------------------------------------------------------ */
/* API client                                                          */
/* ------------------------------------------------------------------ */

describe('getActivity', () => {
  it('is exported as a function', () => {
    expect(typeof getActivity).toBe('function')
  })

  it('calls GET /activity with workspace, board, sessionId and limit', async () => {
    const originalFetch = globalThis.fetch
    const calls: string[] = []
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      calls.push(String(input))
      return new Response(
        JSON.stringify({ ok: true, board_id: 'board-1', rev: 3, entries: [] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }) as typeof fetch
    try {
      const first = await getActivity('/ws/demo', 'board-1', 'sess-9', 10)
      expect(first).toEqual({ ok: true, board_id: 'board-1', rev: 3, entries: [] })
      expect(calls[0]).toBe(
        '/api/plugins/dsh-weaveflow/activity?workspace=%2Fws%2Fdemo&board=board-1&sessionId=sess-9&limit=10',
      )

      await getActivity('/ws/demo', undefined)
      expect(calls[1]).toBe('/api/plugins/dsh-weaveflow/activity?workspace=%2Fws%2Fdemo&limit=30')
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})

/* ------------------------------------------------------------------ */
/* Sub-board progress labels                                           */
/* ------------------------------------------------------------------ */

describe('boardLinkProgressLabel', () => {
  const link = (over: Partial<BoardLinkInfo> = {}): BoardLinkInfo => ({
    board_id: 'child-1',
    title: '子画板',
    done: 3,
    total: 8,
    paused: false,
    missing: false,
    ...over,
  })

  it('shows progress plus the optional blocked / waiting-review counts', () => {
    expect(boardLinkProgressLabel(link())).toBe('3/8 完成')
    expect(boardLinkProgressLabel(link({ blocked: 1 }))).toBe('3/8 完成 · 阻塞 1')
    expect(boardLinkProgressLabel(link({ blocked: 1, waiting_review: 2 }))).toBe('3/8 完成 · 阻塞 1 · 待审 2')
    expect(boardLinkProgressLabel(link({ paused: true, waiting_review: 2 }))).toBe('3/8 完成 · 待审 2 · 已暂停')
    // Zero / absent counters stay quiet.
    expect(boardLinkProgressLabel(link({ blocked: 0, waiting_review: 0 }))).toBe('3/8 完成')
  })

  it('prefers the missing notice and copes with no link info', () => {
    expect(boardLinkProgressLabel(link({ missing: true, blocked: 4 }))).toBe('子画板缺失')
    expect(boardLinkProgressLabel(null)).toBe('')
    expect(boardLinkProgressLabel(undefined)).toBe('')
  })
})
