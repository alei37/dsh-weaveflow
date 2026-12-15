#!/usr/bin/env node
/**
 * Ad-hoc live performance measurement for the 150 nodes / 220 edges / 40 output images scenario.
 * Runs against the live DSH web server + a temp board in the test workspace, then cleans up.
 * Usage: node tests/e2e/perf-bench.mjs   (prints JSON numbers used in docs/e2e-report.md §5)
 */
import { locateServer, login, makeHttp, makePluginApi, sleep } from './lib/dsh.mjs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const WORKSPACE = process.env.DSH_E2E_WORKSPACE ?? join(REPO_ROOT, 'test-workspace')
const SESSION = process.env.DSH_E2E_SESSION ?? 'session-e2e-weaveflow-0001'
const server = locateServer()
const cookie = await login(server.baseUrl, server.token)
const http = makeHttp(server.baseUrl, cookie.header)
const api = makePluginApi(http)
const tag = Math.random().toString(36).slice(2, 8)
const boardId = `perf-${tag}`
const ASSETS = join(WORKSPACE, 'perf-assets')
mkdirSync(ASSETS, { recursive: true })
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
const N = 150, E = 220, IMG = 40
for (let i = 0; i < IMG; i++) writeFileSync(join(ASSETS, `img_${i}.png`), PNG)

const stats = (arr) => { const s = [...arr].sort((a, b) => a - b); return { min: +s[0].toFixed(1), median: +s[Math.floor(s.length / 2)].toFixed(1), p95: +s[Math.min(s.length - 1, Math.floor(s.length * 0.95))].toFixed(1), max: +s[s.length - 1].toFixed(1) } }
const time = async (fn) => { const t0 = performance.now(); const r = await fn(); return { ms: performance.now() - t0, r } }
const result = { boardId, nodes: N, edges: E, images: IMG, setup: {}, snapshot: {}, nodeDetail: {}, layoutPatch: {}, setLayout150: {}, ssePatch: {}, diskWatch: {} }

try {
  // --- setup
  let res = await api.post('/board', { workspace: WORKSPACE, action: 'create', title: `PERF 基准画板 ${boardId}`, id: boardId, template: 'blank' })
  if (!res.json()?.ok) throw new Error('create failed ' + res.text.slice(0, 200))
  let snap = (await api.get('/board', { workspace: WORKSPACE, board: boardId, sessionId: SESSION })).json().snapshot
  const t0 = performance.now()
  // patch 1: 150 nodes
  const nodes = []
  for (let i = 0; i < N; i++) {
    const node = { id: `perf_${String(i).padStart(3, '0')}`, title: `基准节点 ${i}`, kind: 'step', status: 'ready', summary: `摘要 ${i}` }
    if (i < IMG) node.outputs = [{ id: `img_${i}`, path: `perf-assets/img_${i}.png`, caption: `图 ${i}` }]
    nodes.push({ op: 'add_node', node, layout: { x: (i % 15) * 320, y: Math.floor(i / 15) * 180, width: 260, height: 120 } })
  }
  res = await api.post('/patch', { workspace: WORKSPACE, board_id: boardId, base_rev: snap.rev, sessionId: SESSION, ops: nodes })
  if (!(res.json()?.ok && res.json()?.result?.ok !== false)) throw new Error('patch nodes failed ' + res.text.slice(0, 300))
  // patch 2: 200 edges, patch 3: 20 edges
  const mkEdges = (from, to) => { const out = []; for (let k = from; k < to; k++) out.push({ op: 'add_edge', edge: { id: `e_${k}`, from: `perf_${String(k % N).padStart(3, '0')}`, to: `perf_${String((k * 7 + 3) % N).padStart(3, '0')}`, label: '', edge_type: 'normal' } }); return out }
  snap = (await api.get('/board', { workspace: WORKSPACE, board: boardId, sessionId: SESSION })).json().snapshot
  res = await api.post('/patch', { workspace: WORKSPACE, board_id: boardId, base_rev: snap.rev, sessionId: SESSION, ops: mkEdges(0, 200) })
  if (!(res.json()?.ok && res.json()?.result?.ok !== false)) throw new Error('patch edges1 failed ' + res.text.slice(0, 300))
  snap = (await api.get('/board', { workspace: WORKSPACE, board: boardId, sessionId: SESSION })).json().snapshot
  res = await api.post('/patch', { workspace: WORKSPACE, board_id: boardId, base_rev: snap.rev, sessionId: SESSION, ops: mkEdges(200, E) })
  if (!(res.json()?.ok && res.json()?.result?.ok !== false)) throw new Error('patch edges2 failed ' + res.text.slice(0, 300))
  result.setup.buildMs = +(performance.now() - t0).toFixed(1)
  result.setup.boardsizeBytes = (await http.get(`/api/plugins/dsh-weaveflow/board?workspace=${encodeURIComponent(WORKSPACE)}&board=${boardId}&sessionId=${SESSION}`)).text.length

  // --- snapshot timing
  const snapTimes = []
  let snapBytes = 0
  await sleep(800) // let post-setup watcher/index settle
  for (let i = 0; i < 25; i++) {
    const { ms, r } = await time(() => api.get('/board', { workspace: WORKSPACE, board: boardId, sessionId: SESSION }))
    snapTimes.push(+ms.toFixed(1)); snapBytes = r.text.length
    await sleep(60)
  }
  result.snapshot = { ...stats(snapTimes), responseBytes: snapBytes, allMs: snapTimes, samples: '25 sequential GET /board (60ms gap, after 800ms settle)' }

  // --- node detail timing
  const nodeTimes = []
  for (let i = 0; i < 15; i++) {
    const id = `perf_${String((i * 9) % N).padStart(3, '0')}`
    const { ms, r } = await time(() => api.get('/node', { workspace: WORKSPACE, board: boardId, node: id, sessionId: SESSION }))
    if (r.status !== 200) throw new Error('node detail ' + r.status)
    nodeTimes.push(ms)
  }
  result.nodeDetail = { ...stats(nodeTimes), samples: '15 sequential GET /node (spread across nodes)' }

  // --- layout-only patch (set_node_layout) timing
  const patchTimes = []
  snap = (await api.get('/board', { workspace: WORKSPACE, board: boardId, sessionId: SESSION })).json().snapshot
  let rev = snap.rev
  for (let i = 0; i < 10; i++) {
    const { ms, r } = await time(() => api.post('/patch', { workspace: WORKSPACE, board_id: boardId, base_rev: rev, sessionId: SESSION, ops: [{ op: 'set_node_layout', node_id: 'perf_000', patch: { x: 100 + i * 10, y: 200 + i * 5 } }] }))
    const body = r.json()
    if (!(r.status === 200 && body?.ok && body.result?.ok !== false)) throw new Error('layout patch failed ' + r.text.slice(0, 200))
    patchTimes.push(ms); rev = body.result?.rev ?? rev + 1
    await sleep(50)
  }
  result.layoutPatch = { ...stats(patchTimes), samples: '10 sequential set_node_layout patches (x/y move of one node)' }

  // --- full set_layout (150 nodes) timing
  snap = (await api.get('/board', { workspace: WORKSPACE, board: boardId, sessionId: SESSION })).json().snapshot
  rev = snap.rev
  const allNodes = Array.from({ length: N }, (_, i) => ({ id: `perf_${String(i).padStart(3, '0')}`, x: (i % 10) * 400, y: Math.floor(i / 10) * 200 }))
  const fullLayout = await time(() => api.post('/patch', { workspace: WORKSPACE, board_id: boardId, base_rev: rev, sessionId: SESSION, ops: [{ op: 'set_layout', nodes: allNodes }] }))
  const fullBody = fullLayout.r.json()
  if (!(fullLayout.r.status === 200 && fullBody?.ok && fullBody.result?.ok !== false)) throw new Error('set_layout failed ' + fullLayout.r.text.slice(0, 200))
  rev = fullBody.result?.rev ?? rev + 1
  result.setLayout150 = { ms: +fullLayout.ms.toFixed(1), nodes: N }

  // --- SSE patch propagation
  const sseSamples = []
  for (let i = 0; i < 5; i++) {
    const started = performance.now()
    let tChange = 0
    const streamPromise = api.stream('/events', { workspace: WORKSPACE, sessionId: SESSION, board: boardId }, {
      timeoutMs: 4000,
      onEvent: (ev) => {
        if (ev.event === 'hello') {
          api.post('/patch', { workspace: WORKSPACE, board_id: boardId, base_rev: rev, sessionId: SESSION, ops: [{ op: 'set_node_layout', node_id: 'perf_001', patch: { x: 11 + i } }] }).then(r => {
            const b = r.json(); if (b?.result?.rev) rev = b.result.rev
          })
        }
        if (ev.event === 'change' && tChange === 0) { tChange = performance.now() - started; return true }
        return false
      },
    })
    await streamPromise
    if (!tChange) throw new Error('no SSE change event')
    sseSamples.push(tChange)
    await sleep(150)
  }
  result.ssePatch = { ...stats(sseSamples), samples: '5x (open SSE -> patch layout -> change event)' }

  // --- upstream disk edit -> SSE propagation (watcher)
  const diskSamples = []
  const mdPath = join(WORKSPACE, 'workflows', boardId, 'nodes', 'perf_002.md')
  for (let i = 0; i < 3; i++) {
    const started = performance.now()
    let tChange = 0
    const streamPromise = api.stream('/events', { workspace: WORKSPACE, sessionId: SESSION, board: boardId }, {
      timeoutMs: 4000,
      onEvent: (ev) => {
        if (ev.event === 'hello') {
          const text = readFileSync(mdPath, 'utf8').replace(/^summary: .*$/m, `summary: 磁盘变更 ${i}`)
          writeFileSync(mdPath, text)
        }
        if (ev.event === 'change' && tChange === 0) { tChange = performance.now() - started; return true }
        return false
      },
    })
    await streamPromise
    if (!tChange) throw new Error('no SSE change event for disk edit')
    diskSamples.push(tChange)
    await sleep(300)
  }
  const finalSnap = (await api.get('/board', { workspace: WORKSPACE, board: boardId, sessionId: SESSION })).json().snapshot
  result.diskWatch = { ...stats(diskSamples), samples: '3x (write md file on disk -> SSE change event)', finalSummary: finalSnap.nodes.find(n => n.id === 'perf_002')?.summary }
  result.ok = true
} catch (error) {
  result.ok = false; result.error = String(error?.stack ?? error)
} finally {
  try { await api.post('/board', { workspace: WORKSPACE, action: 'delete', board_id: boardId, sessionId: SESSION }) } catch {}
  try { rmSync(join(WORKSPACE, '.dsh-canvas', 'trash', boardId), { recursive: true, force: true }) } catch {}
  try { rmSync(ASSETS, { recursive: true, force: true }) } catch {}
}
console.log(JSON.stringify(result, null, 2))
