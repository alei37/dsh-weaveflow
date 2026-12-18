/**
 * Stage B2 + B3 — proposal reject reason (dialog + recorded decision_reason) and
 * JSON Canvas export (filename/fallback helpers, stubbed-fetch api client).
 *
 * Server-render only (no jsdom), like the other stage web-ui tests.
 */
import { readFileSync } from 'node:fs'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BoardSnapshot, GraphEdge, NodeSummary, ProposalSummary } from '@dsh-weaveflow/core/protocol'
import * as api from '../../packages/web-ui/src/api'
import { ApiError } from '../../packages/web-ui/src/api'
import {
  canDownloadFiles,
  DEFAULT_EXPORT_FILENAME,
  downloadJsonCanvas,
  exportFilenameFromDisposition,
  fallbackExportFilename,
  sanitizeDownloadFilename,
} from '../../packages/web-ui/src/export-actions'
import {
  normalizeRejectReason,
  PROPOSAL_REJECT_REASON_MAX,
  ProposalRejectModal,
} from '../../packages/web-ui/src/ProposalRejectModal'
import { ProposalsPanel } from '../../packages/web-ui/src/ProposalsPanel'
import type { CanvasStore } from '../../packages/web-ui/src/store'

/* ------------------------------ fixtures ------------------------------ */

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

function snapshot(proposals: ProposalSummary[]): BoardSnapshot {
  const nodes = [summary('a', { title: 'Step A' })]
  const edges: GraphEdge[] = []
  return {
    workspaceKey: '/ws',
    board: { id: 'board-1', title: 'Board', path: 'workflows/board-1/BOARD.md', pinned: false, archived: false },
    rev: 5,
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
    layout: { schema_version: 1, rev: 1, groups: [], nodes: { a: { x: 0, y: 0, width: 280, height: 138 } }, notes: [] },
    proposals,
    previews: [],
    alerts: [],
    acl_mode: 'open',
    board_links: {},
    my_roles: [],
    my_capabilities: ['read', 'topology.write'],
    server_time: 1,
  }
}

function proposal(id: string, over: Partial<ProposalSummary> = {}): ProposalSummary {
  return {
    id,
    board_id: 'board-1',
    session_id: 'session-1',
    session_title: '设计会话',
    created_at: '2026-01-01T00:00:00Z',
    reason: '调整流程',
    requested_scope: 'node:a',
    status: 'pending',
    op_count: 1,
    summary: '把 Step A 改为 done',
    ops: [{ op: 'update_node', node_id: 'a', patch: { status: 'done' } }],
    ...over,
  }
}

const storeStub = {
  decideProposal: async () => ({ ok: true }),
  decidePreview: async () => ({ ok: true }),
  resolveAlert: async () => true,
} as unknown as CanvasStore

function renderProposals(list: ProposalSummary[]): string {
  return renderToStaticMarkup(
    React.createElement(ProposalsPanel, {
      store: storeStub,
      snapshot: snapshot(list),
      sessions: [],
      onClose() {},
      onOpenPreview() {},
      onOpenNode() {},
      onConfirm() {},
    }),
  )
}

/* --------------------------- reject dialog ---------------------------- */

describe('proposal reject reason dialog', () => {
  it('normalises the optional reason', () => {
    expect(normalizeRejectReason('  写错了  ')).toBe('写错了')
    expect(normalizeRejectReason('   ')).toBeUndefined()
    expect(normalizeRejectReason('')).toBeUndefined()
    expect(normalizeRejectReason(null)).toBeUndefined()
    expect(normalizeRejectReason('x'.repeat(PROPOSAL_REJECT_REASON_MAX + 20))).toHaveLength(
      PROPOSAL_REJECT_REASON_MAX,
    )
  })

  it('renders the modal shell with textarea, counter and 取消/拒绝 buttons', () => {
    const html = renderToStaticMarkup(
      React.createElement(ProposalRejectModal, {
        proposal: proposal('p1'),
        onSubmit: async () => ({ ok: true }),
        onClose() {},
      }),
    )
    expect(html).toContain('role="dialog"')
    expect(html).toContain('拒绝该提议？')
    expect(html).toContain('aria-label="拒绝原因（可选）"')
    // React 19 SSR keeps the `maxLength` spelling; HTML parsers lowercase it in the DOM.
    expect(html).toMatch(/maxlength="200"|maxLength="200"/)
    expect(html).toContain('cc-proposal-reject-reason')
    expect(html).toContain('0/200')
    expect(html).toContain('留空表示不带原因')
    expect(html).toContain('取消')
    expect(html).toContain('拒绝')
    expect(html).toContain('cc-btn-danger')
    // The reason travels with the reject: hint mirrors whether one is typed.
    expect(html).toContain('发起会话会收到拒绝结果。')
  })

  it('is wired into the proposals list reject button', () => {
    const html = renderProposals([proposal('p1')])
    expect(html).toContain('data-reject-proposal="p1"')
    expect(html).toContain('拒绝')
    // Clicking opens the dialog at runtime; the dialog markup itself is covered above.
    const source = readFileSync(
      new URL('../../packages/web-ui/src/ProposalsPanel.tsx', import.meta.url),
      'utf8',
    )
    expect(source).toContain('ProposalRejectModal')
    expect(source).toContain("decideProposal(rejectTarget.id, 'reject', reason)")
  })

  it('shows the recorded decision_reason for already-rejected proposals', () => {
    const html = renderProposals([
      proposal('p1', {
        status: 'rejected',
        decision: 'reject',
        decided_at: '2026-01-02T00:00:00Z',
        decided_by: 'human',
        decision_reason: '目标节点结构不对，先拆分子步骤',
      }),
    ])
    expect(html).toContain('cc-proposal-decision')
    expect(html).toContain('拒绝原因')
    expect(html).toContain('目标节点结构不对，先拆分子步骤')
    expect(html).not.toContain('data-reject-proposal')
  })

  it('truncates a long decision_reason to ~120 chars in the list', () => {
    const long = `原因${'很长的说明'.repeat(40)}`
    const html = renderProposals([
      proposal('p1', { status: 'rejected', decision: 'reject', decision_reason: long }),
    ])
    const text = html.match(/<span class="cc-proposal-decision-text">([^<]*)<\/span>/)?.[1] ?? ''
    expect(text.length).toBe(120)
    expect(text.endsWith('…')).toBe(true)
    // The full reason stays available on hover.
    expect(html).toContain(`title="${long.replace(/"/g, '&quot;')}`)
  })
})

/* -------------------------- export filename --------------------------- */

describe('export filename helpers', () => {
  it('parses quoted, unquoted and RFC 5987 dispositions', () => {
    expect(exportFilenameFromDisposition('attachment; filename="Flow-Board.canvas"', 'x.canvas')).toBe(
      'Flow-Board.canvas',
    )
    expect(exportFilenameFromDisposition('attachment; filename=bare.canvas', 'x.canvas')).toBe('bare.canvas')
    expect(exportFilenameFromDisposition("attachment; filename='single.canvas'", 'x.canvas')).toBe('single.canvas')
    expect(
      exportFilenameFromDisposition("attachment; filename=\"fallback.canvas\"; filename*=UTF-8''%E6%B5%81-%E7%94%BB.canvas", 'x.canvas'),
    ).toBe('流-画.canvas')
  })

  it('falls back when the header is missing or unusable', () => {
    expect(exportFilenameFromDisposition(null, 'board-1.canvas')).toBe('board-1.canvas')
    expect(exportFilenameFromDisposition('', 'board-1.canvas')).toBe('board-1.canvas')
    expect(exportFilenameFromDisposition('attachment', 'board-1.canvas')).toBe('board-1.canvas')
    expect(exportFilenameFromDisposition('attachment; filename=""', 'board-1.canvas')).toBe('board-1.canvas')
    expect(exportFilenameFromDisposition(undefined)).toBe(DEFAULT_EXPORT_FILENAME)
  })

  it('sanitises path traversal, control and reserved characters', () => {
    expect(sanitizeDownloadFilename('../../etc/passwd')).toBe('passwd')
    expect(sanitizeDownloadFilename('C:\\Users\\me\\board.canvas')).toBe('board.canvas')
    expect(sanitizeDownloadFilename('a<b>c:d|e?f*g"h.canvas')).toBe('a-b-c-d-e-f-g-h.canvas')
    expect(sanitizeDownloadFilename('  spaced name.canvas  ')).toBe('spaced name.canvas')
    expect(sanitizeDownloadFilename('...')).toBe(DEFAULT_EXPORT_FILENAME)
    expect(sanitizeDownloadFilename('', '')).toBe(DEFAULT_EXPORT_FILENAME)
    expect(sanitizeDownloadFilename('x'.repeat(400)).length).toBeLessThanOrEqual(120)
    // Control characters never survive into the download attribute.
    expect(sanitizeDownloadFilename('a\u0000b\u001fc.canvas')).toBe('a-b-c.canvas')
  })

  it('derives the fallback filename from the board id', () => {
    expect(fallbackExportFilename('board-1')).toBe('board-1.canvas')
    expect(fallbackExportFilename('a/b')).toBe('b.canvas')
    expect(fallbackExportFilename('')).toBe(DEFAULT_EXPORT_FILENAME)
    expect(fallbackExportFilename(null)).toBe(DEFAULT_EXPORT_FILENAME)
  })

  it('is SSR-safe: no DOM means no download', () => {
    expect(canDownloadFiles()).toBe(false)
    expect(downloadJsonCanvas({ filename: 'board.canvas', text: '{}' })).toBe(false)
  })
})

/* ----------------------------- export api ----------------------------- */

function jsonResponse(body: unknown, init: { status?: number; headers?: Record<string, string> } = {}): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
  })
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('api.exportBoard', () => {
  it('builds a JSON Canvas export URL with the board/session params', () => {
    const url = api.exportBoardUrl('/ws/root', 'board 1', 'sid-1')
    expect(url).toContain('/board/export?')
    expect(url).toContain('format=jsoncanvas')
    expect(url).toContain('workspace=%2Fws%2Froot')
    expect(url).toContain('board=board+1')
    expect(url).toContain('sessionId=sid-1')
    expect(api.exportBoardUrl('/ws', 'b1')).not.toContain('sessionId')
  })

  it('returns the raw JSON Canvas text and the server filename', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = []
    const body = '{"nodes":[],"edges":[]}'
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      calls.push({ url, init })
      return new Response(body, {
        status: 200,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'content-disposition': 'attachment; filename="Flow-Board.canvas"',
        },
      })
    })
    const file = await api.exportBoard('/ws', 'board-1', 'sid')
    expect(file).toEqual({ filename: 'Flow-Board.canvas', text: body })
    expect(calls[0]!.url).toContain('/board/export')
    expect(calls[0]!.url).toContain('sessionId=sid')
    expect(calls[0]!.init?.credentials).toBe('same-origin')
    expect(calls[0]!.init?.cache).toBe('no-store')
  })

  it('falls back to <board>.canvas when the header is missing', async () => {
    vi.stubGlobal('fetch', async () => new Response('{"nodes":[]}', { status: 200 }))
    const file = await api.exportBoard('/ws', 'board-1')
    expect(file.filename).toBe('board-1.canvas')
  })

  it('surfaces the JSON error envelope and HTTP status', async () => {
    vi.stubGlobal('fetch', async () =>
      jsonResponse({ ok: false, error: { code: 'NO_BOARD', message: '画板不存在' } }, { status: 404 }),
    )
    await expect(api.exportBoard('/ws', 'missing')).rejects.toMatchObject({
      name: 'ApiError',
      code: 'NO_BOARD',
      message: '画板不存在',
    })
    await expect(api.exportBoard('/ws', 'missing')).rejects.toBeInstanceOf(ApiError)
  })

  it('maps a network failure to a friendly ApiError', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('offline')
    })
    await expect(api.exportBoard('/ws', 'board-1')).rejects.toMatchObject({ code: 'NETWORK' })
  })
})

/* ------------------------- proposal decide reason --------------------- */

describe('api.postProposalDecide reason', () => {
  it('sends a trimmed reason and omits a blank one', async () => {
    const bodies: any[] = []
    vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)))
      return jsonResponse({ ok: true, result: { ok: true } })
    })
    await api.postProposalDecide('/ws', 'board-1', 'p1', 'reject', 'sid', '  目标结构不对  ')
    expect(bodies[0]).toEqual({
      workspace: '/ws',
      board_id: 'board-1',
      proposal_id: 'p1',
      decision: 'reject',
      session_id: 'sid',
      reason: '目标结构不对',
    })
    await api.postProposalDecide('/ws', 'board-1', 'p2', 'reject', 'sid', '   ')
    expect(bodies[1]).not.toHaveProperty('reason')
  })
})

/* ---------------------------- wiring guards --------------------------- */

describe('stage B wiring (source guards)', () => {
  it('keeps the export row wired through topbar → panel → api + download', () => {
    const topbar = readFileSync(
      new URL('../../packages/web-ui/src/CanvasTopbar.tsx', import.meta.url),
      'utf8',
    )
    expect(topbar).toContain('导出 JSON Canvas (.canvas)')
    expect(topbar).toContain('data-menu-action="export-jsoncanvas"')
    expect(topbar).toContain('onExportBoard?.')

    const panel = readFileSync(
      new URL('../../packages/web-ui/src/CanvasPanel.tsx', import.meta.url),
      'utf8',
    )
    expect(panel).toContain('requestBoardExport(')
    expect(panel).toContain('downloadJsonCanvas(')
    expect(panel).toContain('已导出 ${file.filename}')
    expect(panel).toContain('onExportBoard={() => void runExportBoard()}')
  })

  it('keeps the unread ledger wired through the panel and store', () => {
    const panel = readFileSync(
      new URL('../../packages/web-ui/src/CanvasPanel.tsx', import.meta.url),
      'utf8',
    )
    expect(panel).toContain('recordExternalChanges(')
    expect(panel).toContain('markNodesRead(')
    expect(panel).toContain('markBoardRead(')
    expect(panel).toContain('isLocalRev(')
    expect(panel).toContain('recentUnread={unreadIds.length}')
    expect(panel).toContain('unreadNodeIds={unreadIdSet}')

    const store = readFileSync(new URL('../../packages/web-ui/src/store.ts', import.meta.url), 'utf8')
    expect(store).toContain('private localRevs = new Map<string, number[]>()')
    expect(store).toContain('noteLocalRev(boardId, result.rev)')
    expect(store).toContain('isLocalRev(boardId: string | null | undefined, rev: number): boolean')
  })

  it('rejects the proposal with the optional reason through the store', () => {
    const store = readFileSync(new URL('../../packages/web-ui/src/store.ts', import.meta.url), 'utf8')
    expect(store).toMatch(/decideProposal\(\s*proposalId: string,\s*decision: 'once' \| 'grant' \| 'reject',\s*reason\?: string,?\s*\)/)
    expect(store).toContain('reason,')
  })
})
