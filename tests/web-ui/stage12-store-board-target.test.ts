import { describe, expect, it, vi, beforeEach } from 'vitest'
import type { CanvasOp } from '@dsh-weaveflow/core/protocol'

const postPatch = vi.fn()

vi.mock('../../packages/web-ui/src/api', () => ({
  postPatch: (...args: unknown[]) => postPatch(...args),
  ApiError: class ApiError extends Error {},
  toCanvasError: (error: unknown) => error,
}))

import { CanvasStore } from '../../packages/web-ui/src/store'

function makeStore(): CanvasStore {
  const store = new CanvasStore('session-audit')
  // Test-only state injection: the public lifecycle needs a live Host.
  ;(store as unknown as { state: Record<string, unknown> }).state = {
    ...(store as unknown as { state: Record<string, unknown> }).state,
    sessionId: 'session-audit',
    workspaceKey: '/ws',
    activeBoardId: 'board-2',
    snapshot: null,
  }
  return store
}

describe('CanvasStore.patch — explicit board target (audit R2)', () => {
  beforeEach(() => {
    postPatch.mockReset()
    postPatch.mockResolvedValue({ result: { ok: true, applied: true, board_id: 'board-1', rev: 9 } })
  })

  it('sends a queued patch to the board captured at gesture time', async () => {
    const store = makeStore()
    const ops: CanvasOp[] = [{ op: 'set_node_layout', node_id: 'a', patch: { x: 10, y: 20 } }]
    await store.patch(ops, { boardId: 'board-1' })
    expect(postPatch).toHaveBeenCalledTimes(1)
    const body = postPatch.mock.calls[0]![0] as { board_id: string; workspace: string; ops: CanvasOp[] }
    expect(body.board_id).toBe('board-1')
    expect(body.workspace).toBe('/ws')
    expect(body.ops).toEqual(ops)
  })

  it('falls back to the active board when no target is given', async () => {
    const store = makeStore()
    await store.patch([{ op: 'set_paused', paused: true }])
    const body = postPatch.mock.calls[0]![0] as { board_id: string }
    expect(body.board_id).toBe('board-2')
  })
})
