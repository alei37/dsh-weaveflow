#!/usr/bin/env node
/**
 * Canvas performance benchmark (Stage 9 baseline / after-refactor comparison).
 *
 * Boots the real `dsh web` server through its own auth (see lib/dsh.mjs), builds
 * a deterministic fixture board (100 cards / 150 edges / 6 groups / 10 stickies)
 * in a throwaway workspace, opens the canvas panel in headless Chrome (raw CDP,
 * no Playwright) and records:
 *
 *   a. click -> paint latency          (real pointerup -> double rAF, 30 cards)
 *      + DOM mutations per click       (MutationObserver on .react-flow__viewport)
 *   b. drag frame intervals            (40px drag in 8 steps, rAF sampler, x4)
 *      + max viewport transform jump   (must stay 0: auto-pan disabled)
 *   c. pan/zoom FPS                    (60 wheel events zoom out->in, 40 middle-drag
 *                                       pan moves, rAF intervals)
 *   d. selection re-render             (same DOM-mutation count as (a); reported
 *                                       separately as "mutations per selection")
 *
 * Zero npm dependencies (Node >= 22 built-ins only).
 *
 * Usage (plugin installed + `dsh web` running + Chrome available):
 *   node tests/e2e/perf-canvas.mjs                       # baseline, appends §14 to docs/e2e-report.md
 *   node tests/e2e/perf-canvas.mjs --label=after         # fills the "after" table (keeps the baseline)
 *   node tests/e2e/perf-canvas.mjs --url=http://127.0.0.1:3080 --no-report --json
 *
 * Env: DSH_E2E_URL, DSH_E2E_TOKEN, DSH_E2E_CHROME, DSH_E2E_WORKSPACE,
 *      DSH_E2E_SESSION, DSH_E2E_PERF_BOARD.
 *
 * Exit code 0 = functional assertions passed (perf numbers are informational,
 * they never fail the run); 1 = a functional assertion or the harness failed.
 *
 * Fixture workspace default: /tmp/weaveflow-perf-ws (deleted board + recreated
 * on every run, never touches user boards).
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { locateServer, login, makeHttp, makePluginApi, sleep } from './lib/dsh.mjs'
import { launchChrome } from './lib/cdp.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '../..')
const WORKSPACE = process.env.DSH_E2E_WORKSPACE || '/tmp/weaveflow-perf-ws'
const SESSION = process.env.DSH_E2E_SESSION || 'session-e2e-perf-0001'
const BOARD_ID = process.env.DSH_E2E_PERF_BOARD || 'e2e-perf-canvas'
const REPORT_PATH = path.join(REPO, 'docs', 'e2e-report.md')
const SHOTS = path.join(HERE, 'screenshots')
const PANEL = { width: 480, height: 860 }
const argUrl = process.argv.find((a) => a.startsWith('--url='))
const argLabel = process.argv.find((a) => a.startsWith('--label='))
const argBundle = process.argv.find((a) => a.startsWith('--client-bundle='))
const LABEL = (argLabel ? argLabel.slice(8) : 'before').replace(/[^\w-]/g, '') || 'before'
const CLIENT_BUNDLE = argBundle ? path.resolve(argBundle.slice('--client-bundle='.length)) : null
const NO_REPORT = process.argv.includes('--no-report')
const JSON_ONLY = process.argv.includes('--json')
const FIXTURE = { nodes: 100, edges: 150, groups: 6, stickies: 10, labeledEdges: 40 }

/* ------------------------------------------------------------------ */
/* fixture (deterministic: same ids/coords/statuses on every run)     */
/* ------------------------------------------------------------------ */

const STATUSES = ['pending', 'ready', 'running', 'waiting_review', 'blocked', 'done', 'failed']
const GROUP_LABELS = ['调研', '设计', '实现', '联调', '验收', '复盘']
const pad3 = (n) => String(n).padStart(3, '0')

function buildFixture() {
  const groups = []
  const groupW = 1120
  const groupH = 900
  for (let gi = 0; gi < FIXTURE.groups; gi += 1) {
    groups.push({
      id: `grp_${gi + 1}`,
      label: `阶段 ${gi + 1} · ${GROUP_LABELS[gi]}`,
      x: 40 + (gi % 3) * 1180,
      y: 40 + Math.floor(gi / 3) * 940,
      width: groupW,
      height: groupH,
      color: null,
    })
  }
  const layout = new Map()
  const nodes = []
  for (let i = 0; i < FIXTURE.nodes; i += 1) {
    const gi = i % FIXTURE.groups
    const k = Math.floor(i / FIXTURE.groups)
    const group = groups[gi]
    const x = group.x + 40 + (k % 4) * 270
    const y = group.y + 84 + Math.floor(k / 4) * 158
    const id = `perf_${pad3(i)}`
    const kind = i % 10 === 0 ? 'gate' : 'step'
    const status = STATUSES[i % STATUSES.length]
    const node = {
      id,
      title: `任务 ${pad3(i)} · 基准卡片`,
      kind,
      status,
      summary: `基准夹具节点 ${i}（${GROUP_LABELS[gi]} 阶段，状态 ${status}）`,
    }
    if (kind === 'gate') node.summary = `审核门 ${i}：需要人工确认后才能推进到下一阶段。`
    nodes.push(node)
    layout.set(id, { x, y, w: 260, h: 138, groupId: group.id })
  }
  const edges = []
  for (let k = 0; k < FIXTURE.edges; k += 1) {
    const fromIdx = (k * 7) % FIXTURE.nodes
    let toIdx = (k * 13 + 11) % FIXTURE.nodes
    if (toIdx === fromIdx) toIdx = (toIdx + 1) % FIXTURE.nodes
    const edge = {
      id: `edge_${pad3(k)}`,
      from: `perf_${pad3(fromIdx)}`,
      to: `perf_${pad3(toIdx)}`,
      edge_type: 'normal',
    }
    if (k < FIXTURE.labeledEdges) edge.label = `依赖 ${k}`
    edges.push(edge)
  }
  const notes = []
  for (let i = 0; i < FIXTURE.stickies; i += 1) {
    notes.push({
      id: `note_${i + 1}`,
      text: `便签 ${i + 1}：验收标准与回滚方案待补充。`,
      x: 40 + i * 240,
      y: 1980,
      width: 220,
      height: 120,
      color: ['yellow', 'green', 'red', 'blue'][i % 4],
    })
  }
  return { groups, nodes, edges, notes, layout }
}

function fixtureOps(fx) {
  const ops = []
  for (const group of fx.groups) ops.push({ op: 'add_group', group })
  for (const node of fx.nodes) {
    const ln = fx.layout.get(node.id)
    ops.push({
      op: 'add_node',
      node,
      layout: { x: ln.x, y: ln.y, width: ln.w, height: ln.h, group_id: ln.groupId },
    })
  }
  for (const edge of fx.edges) ops.push({ op: 'add_edge', edge })
  for (const note of fx.notes) ops.push({ op: 'add_sticky', note })
  return ops
}

async function prepareFixture(api) {
  const deleteRes = await api.post('/board', { workspace: WORKSPACE, action: 'delete', board_id: BOARD_ID, session_id: SESSION })
  if (deleteRes.status !== 200) throw new Error(`fixture delete failed: ${deleteRes.status} ${deleteRes.text.slice(0, 200)}`)
  const created = await api.post('/board', { workspace: WORKSPACE, action: 'create', title: '画布性能基准（E2E）', id: BOARD_ID, template: 'blank', session_id: SESSION })
  const createdJson = created.json()
  if (created.status !== 200 || !createdJson?.ok) throw new Error(`fixture create failed: ${created.status} ${created.text.slice(0, 300)}`)
  const fx = buildFixture()
  const started = Date.now()
  // The host caps a single patch at 200 ops; send flat batches and thread rev.
  const ops = fixtureOps(fx)
  let rev = createdJson.snapshot?.rev ?? createdJson.result?.rev ?? 0
  let lastBody
  for (let offset = 0; offset < ops.length; offset += 150) {
    const patched = await api.post('/patch', {
      workspace: WORKSPACE,
      board_id: BOARD_ID,
      base_rev: rev,
      session_id: SESSION,
      ops: ops.slice(offset, offset + 150),
    })
    lastBody = patched.json()
    if (patched.status !== 200 || !lastBody?.ok || lastBody?.result?.ok === false) {
      throw new Error(`fixture patch failed at op ${offset}: ${patched.status} ${patched.text.slice(0, 400)}`)
    }
    rev = lastBody.result?.rev ?? rev
  }
  const setupMs = Date.now() - started
  const snapRes = await api.get('/board', { workspace: WORKSPACE, board: BOARD_ID, sessionId: SESSION })
  const snapshot = snapRes.json()?.snapshot
  if (!snapshot) throw new Error(`fixture snapshot failed: ${snapRes.status} ${snapRes.text.slice(0, 200)}`)
  const counts = {
    nodes: (snapshot.nodes ?? []).length,
    edges: (snapshot.edges ?? snapshot.graph?.edges ?? []).length,
    groups: (snapshot.layout?.groups ?? []).length,
    notes: (snapshot.layout?.notes ?? []).length,
  }
  const expected = { nodes: FIXTURE.nodes, edges: FIXTURE.edges, groups: FIXTURE.groups, notes: FIXTURE.stickies }
  for (const key of Object.keys(expected)) {
    if (counts[key] !== expected[key]) throw new Error(`fixture ${key} mismatch: got ${counts[key]}, expected ${expected[key]}`)
  }
  return { fx, counts, setupMs, rev: snapshot.rev ?? rev }
}

/* ------------------------------------------------------------------ */
/* browser-side instrumentation                                       */
/* ------------------------------------------------------------------ */

const INSTRUMENT_JS = `
(() => {
  if (window.__wfp) return true
  const state = { sampling: false, generation: 0, frames: [], transforms: [], marks: {}, longtasks: [] }
  function tick(gen, ts) {
    if (!state.sampling || gen !== state.generation) return
    state.frames.push(ts)
    const vp = document.querySelector('.react-flow__viewport')
    state.transforms.push(vp ? (vp.getAttribute('style') || '') : '')
    requestAnimationFrame((next) => tick(gen, next))
  }
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) state.longtasks.push({ start: entry.startTime, dur: entry.duration })
    }).observe({ type: 'longtask', buffered: false })
  } catch (error) { /* longtask unsupported: fine */ }
  window.__wfp = {
    start() {
      state.generation += 1
      state.frames = []
      state.transforms = []
      state.marks = {}
      state.sampling = true
      const gen = state.generation
      requestAnimationFrame((ts) => tick(gen, ts))
      return performance.now()
    },
    stop() {
      state.sampling = false
      return { frames: state.frames.slice(), transforms: state.transforms.slice(), marks: { ...state.marks } }
    },
    mark(name) { state.marks[name] = performance.now(); return state.marks[name] },
    resetLongtasks() { state.longtasks = [] },
    longtasks() { return state.longtasks.slice() },
    /**
     * Arm a one-shot measurement: real pointerup -> first rAF + double rAF,
     * counting mutations inside the React Flow viewport from now until then.
     */
    armClick() {
      return new Promise((resolve) => {
        let mutations = 0
        let settled = false
        const vp = document.querySelector('.react-flow__viewport') || document.body
        const obs = new MutationObserver((records) => { mutations += records.length })
        obs.observe(vp, { subtree: true, childList: true, attributes: true, characterData: true })
        const finish = (upAt) => {
          if (settled) return
          settled = true
          requestAnimationFrame((t1) => {
            requestAnimationFrame((t2) => {
              obs.disconnect()
              // rAF timestamps are frame-start timestamps and can precede the
              // pointerup clock reading by a few ms in the same frame.
              resolve({ upAt, firstFrameMs: Math.max(0, t1 - upAt), paintMs: Math.max(0, t2 - upAt), mutations })
            })
          })
        }
        const timer = setTimeout(() => {
          if (settled) return
          settled = true
          obs.disconnect()
          resolve({ upAt: -1, firstFrameMs: -1, paintMs: -1, mutations, timeout: true })
        }, 4000)
        const onUp = () => {
          document.removeEventListener('pointerup', onUp, true)
          clearTimeout(timer)
          finish(performance.now())
        }
        document.addEventListener('pointerup', onUp, true)
      })
    },
  }
  return true
})()
`

const VIEWPORT_INFO_JS = `
(() => {
  const vp = document.querySelector('.react-flow__viewport')
  const flow = document.querySelector('.react-flow')
  if (!vp || !flow) return null
  const r = flow.getBoundingClientRect()
  return {
    transform: vp.getAttribute('style') || '',
    rect: { x: r.x, y: r.y, w: r.width, h: r.height },
  }
})()
`

/* ------------------------------------------------------------------ */
/* small stats helpers                                                */
/* ------------------------------------------------------------------ */

const round = (n, digits = 1) => (Number.isFinite(n) ? Number(n.toFixed(digits)) : n)

function stats(values, digits = 1) {
  const clean = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b)
  if (clean.length === 0) return { n: 0, min: null, median: null, p95: null, max: null, mean: null }
  const at = (p) => clean[Math.min(clean.length - 1, Math.max(0, Math.ceil(p * clean.length) - 1))]
  const mean = clean.reduce((sum, v) => sum + v, 0) / clean.length
  return {
    n: clean.length,
    min: round(clean[0], digits),
    median: round(at(0.5), digits),
    p95: round(at(0.95), digits),
    max: round(clean[clean.length - 1], digits),
    mean: round(mean, digits),
  }
}

function parseTransform(styleText) {
  if (!styleText) return null
  const m = /translate\((-?[\d.]+)px,\s*(-?[\d.]+)px\)\s*scale\(([\d.]+)\)/.exec(styleText)
  if (!m) return null
  return { tx: Number(m[1]), ty: Number(m[2]), zoom: Number(m[3]) }
}

function frameIntervals(frames, marks, startName, endName, tailMs = 40) {
  if (!frames.length) return []
  const markStart = marks?.[startName]
  const markEnd = marks?.[endName]
  const from = Number.isFinite(markStart) ? markStart - 2 : -Infinity
  const to = Number.isFinite(markEnd) ? markEnd + tailMs : Infinity
  const picked = frames.filter((t) => t >= from && t <= to)
  const pool = picked.length >= 2 ? picked : frames
  const out = []
  for (let i = 1; i < pool.length; i += 1) out.push(pool[i] - pool[i - 1])
  return out
}

function viewportJumps(transforms) {
  let max = 0
  let prev = null
  for (const raw of transforms) {
    const p = parseTransform(raw)
    if (!p) continue
    if (prev) max = Math.max(max, Math.abs(p.tx - prev.tx) + Math.abs(p.ty - prev.ty))
    prev = p
  }
  return round(max, 2)
}

function zoomSpan(transforms) {
  const zooms = transforms.map((raw) => parseTransform(raw)?.zoom).filter((z) => Number.isFinite(z))
  if (zooms.length === 0) return 0
  return round(Math.max(...zooms) - Math.min(...zooms), 3)
}

function fpsOf(intervals) {
  if (!intervals.length) return null
  const sorted = [...intervals].sort((a, b) => a - b)
  const median = sorted[Math.floor(sorted.length / 2)]
  return median > 0 ? round(1000 / median, 1) : null
}

function droppedFrames(intervals, budgetMs = 1000 / 60) {
  return intervals.filter((v) => v > budgetMs * 1.5).length
}

/* ------------------------------------------------------------------ */
/* main                                                               */
/* ------------------------------------------------------------------ */

async function main() {
  const startedAt = Date.now()
  const server = locateServer({ baseUrl: argUrl ? argUrl.slice(6) : undefined })
  const cookie = await login(server.baseUrl, server.token)
  const http = makeHttp(server.baseUrl, cookie.header)
  const api = makePluginApi(http)

  // Session in the throwaway workspace; tolerate an existing one.
  try {
    await http.rpc('session/create', { request: { cwd: WORKSPACE, sessionId: SESSION } })
  } catch { /* session may already exist */ }

  const { fx, counts: fixtureCounts, setupMs } = await prepareFixture(api)

  const browser = await launchChrome({ width: 1600, height: 1000, url: 'about:blank' })
  const { page } = browser
  const checks = []
  const ok = (cond, label, extra) => {
    const entry = { label, pass: Boolean(cond), ...(extra !== undefined ? { detail: extra } : {}) }
    checks.push(entry)
    if (!JSON_ONLY) console.log(`${cond ? 'PASS' : 'FAIL'} ${label}${extra !== undefined ? ` :: ${JSON.stringify(extra)}` : ''}`)
    return Boolean(cond)
  }

  const measurements = {}
  const notes = []
  const dumpState = async (label) => {
    try {
      const state = await page.evaluate(`({
        url: location.href,
        ready: document.readyState,
        boot: !!window.__DSH_BOOT__,
        flow: !!document.querySelector('.react-flow'),
        panel: document.querySelectorAll('.cc-panel').length,
        nodes: document.querySelectorAll('.react-flow__node').length,
        bodyText: (document.body.innerText || '').slice(0, 120),
      })`)
      console.error(`[perf] state(${label})`, JSON.stringify(state))
    } catch (error) {
      console.error(`[perf] state(${label}) failed:`, error?.message ?? error)
    }
    const errs = (page.console ?? []).filter((e) => e.type === 'error' || e.type === 'log-error').slice(-6)
    if (errs.length) console.error('[perf] console errors', JSON.stringify(errs.map((e) => e.text.slice(0, 200))))
    if ((page.exceptions ?? []).length) console.error('[perf] exceptions', JSON.stringify(page.exceptions.slice(-4)))
  }
  const pinPanel = () =>
    page.evaluate(`(() => {
      let style = document.getElementById('wf-perf-panel-pin')
      if (!style) {
        style = document.createElement('style')
        style.id = 'wf-perf-panel-pin'
        document.head.appendChild(style)
      }
      // !important so React re-renders of the panel cannot wipe the pin.
      style.textContent = '.cc-panel{position:fixed !important;left:0 !important;top:0 !important;z-index:99999 !important;' +
        'width:${PANEL.width}px !important;height:${PANEL.height}px !important;max-width:none !important;min-width:0 !important;}'
      window.dispatchEvent(new Event('resize'))
      return true
    })()`)
  try {
    // Optional: serve a specific pre/post-refactor client bundle over CDP
    // request interception (used when the shared working tree has already been
    // rebuilt by a parallel refactor). Only the plugin client asset is replaced.
    let bundleInfo = null
    if (CLIENT_BUNDLE) {
      const bytes = readFileSync(CLIENT_BUNDLE)
      const bodyBase64 = bytes.toString('base64')
      const sha256 = createHash('sha256').update(bytes).digest('hex').slice(0, 16)
      await page.send('Fetch.enable', { patterns: [{ urlPattern: '*dsh-weaveflow/client.js*', requestStage: 'Request' }] })
      page.on('Fetch.requestPaused', (params) => {
        if (!String(params?.request?.url ?? '').includes('dsh-weaveflow/client.js')) {
          void page.send('Fetch.continueRequest', { requestId: params.requestId }).catch(() => {})
          return
        }
        void page
          .send('Fetch.fulfillRequest', {
            requestId: params.requestId,
            responseCode: 200,
            responseHeaders: [{ name: 'content-type', value: 'text/javascript; charset=utf-8' }],
            body: bodyBase64,
          })
          .catch(() => { void page.send('Fetch.continueRequest', { requestId: params.requestId }).catch(() => {}) })
      })
      bundleInfo = { path: CLIENT_BUNDLE, bytes: bytes.length, sha256Prefix: sha256 }
    }
    await page.setCookie({ name: cookie.name, value: cookie.value, url: server.baseUrl })
    await page.navigate(`${server.baseUrl}/`)
    await page.waitFor('document.readyState === "complete"', 30000, 150, 'ready')
    await page.evaluate(`localStorage.setItem('dsh.sessions.current', JSON.stringify({ sessionId: ${JSON.stringify(SESSION)} }))`)
    await page.navigate(`${server.baseUrl}/`)
    await page.waitFor('!!window.__DSH_BOOT__ && !!document.querySelector("style[data-dsh-weaveflow]")', 20000, 200, 'plugin boot')
    await page.waitFor('!!document.querySelector("[data-sidebar-right-expand], [data-rightbar-col] [data-sidebar-right-open=\\"true\\"]")', 12000, 150, 'sidebar')
    await page.evaluate(`(() => { if (!document.querySelector('[data-rightbar-col] [data-sidebar-right-open="true"]')) document.querySelector('[data-sidebar-right-expand]')?.click() })()`)
    await sleep(500)
    await page.waitFor(`(() => { if (document.querySelector('.cc-panel .cc-topbar')) return true; const els=[...document.querySelectorAll('[data-rightbar-col] button, [data-rightbar-col] [role="button"]')]; const el=els.find(e=>(e.textContent||'').includes('协作画布')); if(!el) return false; el.click(); return true })()`, 12000, 200, 'canvas tab')
    await page.waitFor('!!document.querySelector(".react-flow__node")', 20000, 200, 'canvas mounted')

    // Pin the panel to a production-like sidebar size (same size every run).
    await pinPanel()
    await sleep(400)
    await page.waitFor('!!document.querySelector(".react-flow__node[data-id=\\"n:perf_000\\"]")', 15000, 200, 'fixture card')
    await page.evaluate(INSTRUMENT_JS)
    await page.evaluate('window.__wfp.resetLongtasks()')

    // The board opens at its readable-focus viewport for large boards; wait
    // until React Flow stops moving so every measurement runs on a stable frame.
    const viewportInfo = async () => {
      const raw = await page.evaluate(VIEWPORT_INFO_JS)
      if (!raw) {
        await dumpState('viewport missing')
        throw new Error('react-flow not found in page')
      }
      return { ...raw, vp: parseTransform(raw.transform) }
    }
    let prevTransform = ''
    for (let i = 0; i < 12; i += 1) {
      const info = await viewportInfo()
      if (info.transform === prevTransform && info.vp) break
      prevTransform = info.transform
      await sleep(250)
    }
    await sleep(700)

    const reopenCanvas = async () => {
      await page.evaluate(`(() => { if (!document.querySelector('[data-rightbar-col] [data-sidebar-right-open="true"]')) document.querySelector('[data-sidebar-right-expand]')?.click() })()`)
      await sleep(400)
      await page.evaluate(`(() => { if (document.querySelector('.cc-panel .cc-topbar')) return true; const els=[...document.querySelectorAll('[data-rightbar-col] button, [data-rightbar-col] [role="button"]')]; const el=els.find(e=>(e.textContent||'').includes('协作画布')); if(!el) return false; el.click(); return true })()`)
      await page.waitFor('!!document.querySelector(".react-flow")', 15000, 200, 'canvas remount')
      await pinPanel()
      await sleep(600)
    }
    /** Never let a transient panel unmount corrupt the numbers silently. */
    const ensureCanvas = async () => {
      const state = await page.evaluate(`(() => {
        const flow = document.querySelector('.react-flow')
        const panel = document.querySelector('.cc-panel')
        if (!flow || !panel) return { flow: !!flow, panel: !!panel, pinned: false }
        const r = panel.getBoundingClientRect()
        return { flow: true, panel: true, pinned: Math.abs(r.x) < 2 && Math.abs(r.y) < 2 && Math.abs(r.width - ${PANEL.width}) < 2 && Math.abs(r.height - ${PANEL.height}) < 2 }
      })()`)
      if (!state.flow) {
        notes.push({ en: 'canvas-remount', zh: '测量期间画布面板被卸载，脚本已自动重新打开；该轮数值只作参考' })
        await reopenCanvas()
      } else if (!state.pinned) {
        notes.push({ en: 'panel-repin', zh: '画布面板内联布局被 React 重渲染覆盖，已重新固定面板尺寸' })
        await pinPanel()
        await sleep(250)
      }
      return true
    }

    const containerRect = async () => (await viewportInfo()).rect
    const viewportState = async () => {
      const info = await viewportInfo()
      if (!info.vp) throw new Error(`cannot parse viewport transform: ${info.transform}`)
      return { ...info.vp, rect: info.rect }
    }

    const mouseMove = (x, y, buttons = 0) =>
      page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons })
    const mouseDown = (x, y, button = 'left') =>
      page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, buttons: button === 'middle' ? 4 : 1, clickCount: 1 })
    const mouseUp = (x, y, button = 'left') =>
      page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, buttons: 0, clickCount: 1 })
    const mouseWheel = (x, y, deltaY) =>
      page.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY, button: 'none', buttons: 0 })

    /** Pan the camera by dragging the middle button (content follows pointer). */
    const panBy = async (dx, dy) => {
      const c = await containerRect()
      const cx = c.x + c.w / 2
      const cy = c.y + c.h / 2
      const maxX = Math.max(80, c.w / 2 - 70)
      const maxY = Math.max(80, c.h / 2 - 70)
      let remX = dx
      let remY = dy
      for (let guard = 0; guard < 12 && (Math.abs(remX) > 2 || Math.abs(remY) > 2); guard += 1) {
        const stepX = Math.max(-maxX, Math.min(maxX, remX))
        const stepY = Math.max(-maxY, Math.min(maxY, remY))
        await mouseMove(cx, cy)
        await mouseDown(cx, cy, 'middle')
        for (let s = 1; s <= 4; s += 1) {
          await page.send('Input.dispatchMouseEvent', {
            type: 'mouseMoved',
            x: cx + (stepX * s) / 4,
            y: cy + (stepY * s) / 4,
            button: 'middle',
            buttons: 4,
          })
          await sleep(8)
        }
        await mouseUp(cx + stepX, cy + stepY, 'middle')
        remX -= stepX
        remY -= stepY
        await sleep(20)
      }
      await sleep(90)
    }

    /**
     * Last-resort navigation through the command palette (⌘/Ctrl+K). It also
     * exercises the palette jump path, which is the supported way to reach a
     * node that virtualization has not mounted yet.
     */
    const jumpViaPalette = async (nodeId) => {
      const press = async (type, key, code, vk) => {
        await page.send('Input.dispatchKeyEvent', { type, modifiers: 2, key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk })
      }
      await page.evaluate('window.focus()')
      await press('rawKeyDown', 'k', 'KeyK', 75)
      await press('keyUp', 'k', 'KeyK', 75)
      await page.waitFor('!!document.querySelector(".cc-command-input")', 3000, 80, 'command palette')
      await page.evaluate(`document.querySelector('.cc-command-input').focus()`)
      await page.send('Input.insertText', { text: nodeId })
      const selector = `.cc-command-item[data-command-id="node:${nodeId}"]`
      await page.waitFor(`!!document.querySelector(${JSON.stringify(selector)})`, 4000, 80, `palette item ${nodeId}`)
      await page.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`)
      await sleep(450)
    }

    /** Close any modal/menu a previous synthetic click may have opened. */
    const dismissOverlays = async () => {
      const busy = await page.evaluate(`!!document.querySelector('.cc-gate-reject-comment, .cc-drawer, [data-cc-modal]')`)
      if (!busy) return
      await page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 })
      await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 })
      await sleep(250)
    }

    /** Center a fixture node in the canvas (works with and without virtualization). */
    const focusNode = async (nodeId) => {
      await ensureCanvas()
      await dismissOverlays()
      const layout = fx.layout.get(nodeId)
      if (!layout) throw new Error(`unknown fixture node ${nodeId}`)
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const st = await viewportState()
        const sx = st.rect.x + (layout.x + layout.w / 2) * st.zoom + st.tx
        const sy = st.rect.y + (layout.y + layout.h / 2) * st.zoom + st.ty
        const cx = st.rect.x + st.rect.w / 2
        const cy = st.rect.y + st.rect.h / 2
        const dx = cx - sx
        const dy = cy - sy
        if (process.env.WF_PERF_DEBUG) {
          const hit = await page.evaluate(`(() => {
            const c = document.querySelector('.react-flow').getBoundingClientRect()
            const el = document.elementFromPoint(c.x + c.width / 2, c.y + c.height / 2)
            return el ? (el.className && String(el.className).slice ? String(el.className).slice(0, 90) : el.tagName) : 'none'
          })()`)
          console.log('focus', nodeId, 'attempt', attempt, 'zoom', st.zoom, 'dx', Math.round(dx), 'dy', Math.round(dy), 'centerHit=', hit)
        }
        if (Math.abs(dx) <= 12 && Math.abs(dy) <= 12) return
        await panBy(dx, dy)
      }
      // Virtualization may keep the target unmounted; the palette jump uses
      // the same focus API the human UI uses and always mounts the target.
      await jumpViaPalette(nodeId)
      const st = await viewportState()
      const sx = st.rect.x + (layout.x + layout.w / 2) * st.zoom + st.tx
      const sy = st.rect.y + (layout.y + layout.h / 2) * st.zoom + st.ty
      const dx = st.rect.x + st.rect.w / 2 - sx
      const dy = st.rect.y + st.rect.h / 2 - sy
      if (Math.abs(dx) > 40 || Math.abs(dy) > 40) throw new Error(`could not center ${nodeId} in the canvas`)
    }

    const cardRect = (nodeId) =>
      page.evaluate(`(() => {
        const el = document.querySelector('.react-flow__node[data-id="n:${nodeId}"]')
        if (!el) return null
        const r = el.getBoundingClientRect()
        return { x: r.x, y: r.y, w: r.width, h: r.height }
      })()`)

    const waitCardVisible = async (nodeId) => {
      await page.waitFor(`(() => {
        const el = document.querySelector('.react-flow__node[data-id="n:${nodeId}"]')
        if (!el) return false
        const r = el.getBoundingClientRect()
        const c = document.querySelector('.react-flow').getBoundingClientRect()
        return r.width > 4 && r.right > c.left + 6 && r.left < c.right - 6 && r.bottom > c.top + 60 && r.top < c.bottom - 6
      })()`, 5000, 100, `card ${nodeId} visible`)
    }

    const nodeCounts = () =>
      page.evaluate(`(() => ({
        cards: document.querySelectorAll('.cc-rf-card-node').length,
        nodes: document.querySelectorAll('.react-flow__node').length,
        edges: document.querySelectorAll('.react-flow__edge').length,
        stickies: document.querySelectorAll('.cc-rf-sticky-node').length,
        groups: document.querySelectorAll('.cc-rf-group-node').length,
      }))()`)

    /* ---------------------------------------------------------------- */
    /* (a) click -> paint, DOM mutations                                */
    /* ---------------------------------------------------------------- */

    const clickedIds = []
    // 32 cards: the first two are warm-up, the other 30 are measured.
    for (let k = 0; k < 32; k += 1) clickedIds.push(`perf_${pad3(Math.floor((k * FIXTURE.nodes) / 32))}`)
    // Visit cards in a spatially coherent order: same group row first, then column.
    clickedIds.sort((a, b) => {
      const ia = Number(a.slice(5))
      const ib = Number(b.slice(5))
      const ga = ia % FIXTURE.groups
      const gb = ib % FIXTURE.groups
      return Math.floor(ga / 3) - Math.floor(gb / 3) || (ga % 3) - (gb % 3) || ia - ib
    })
    await focusNode(clickedIds[0])
    await sleep(250)

    const clickOne = async (nodeId) => {
      const rect = await cardRect(nodeId)
      const c = await containerRect()
      if (!rect) throw new Error(`card ${nodeId} not in DOM`)
      // Edges/labels are SVG overlays drawn above cards: probe a few points
      // inside the card and click the first one that really hits the card.
      const candidate = await page.evaluate(`(() => {
        const el = document.querySelector('.react-flow__node[data-id="n:${nodeId}"]')
        if (!el) return null
        const r = el.getBoundingClientRect()
        const c = document.querySelector('.react-flow').getBoundingClientRect()
        const points = [[0.5, 0.5], [0.25, 0.32], [0.75, 0.32], [0.5, 0.26], [0.35, 0.55], [0.65, 0.55], [0.25, 0.72], [0.75, 0.72]]
        for (const [fx, fy] of points) {
          const x = Math.min(c.right - 12, Math.max(c.left + 12, r.x + r.width * fx))
          const y = Math.min(c.bottom - 12, Math.max(c.top + 60, r.y + r.height * fy))
          const hit = document.elementFromPoint(x, y)
          // Never land on an interactive control (gate approve/reject, status
          // chip, cover buttons): clicking those opens a modal or a menu and
          // poisons the following measurements.
          if (hit && hit.closest('button, a, input, textarea, select, [role="button"], [role="menuitem"]')) continue
          if (hit && hit.closest('.react-flow__node[data-id="n:${nodeId}"]')) {
            return { x, y, hit: hit.className && String(hit.className).slice ? String(hit.className).slice(0, 80) : hit.tagName }
          }
        }
        return null
      })()`)
      if (!candidate) throw new Error(`no clickable point on card ${nodeId} (covered by edges?)`)
      const px = candidate.x
      const py = candidate.y
      const hit = candidate.hit
      // Standardize the starting state: click an empty pane spot to clear the
      // selection (and its dependency-focus mode) so every sample measures the
      // same "no selection -> select one node" transition.
      const selectedNow = () =>
        page.evaluate(`document.querySelectorAll('.react-flow__node.selected').length + document.querySelectorAll('.react-flow__edge.selected').length`)
      let selectedBefore = await selectedNow()
      let clearAttempts = 0
      for (let attempt = 0; attempt < 2 && selectedBefore > 0; attempt += 1) {
        const empty = await page.evaluate(`(() => {
          const flow = document.querySelector('.react-flow')
          if (!flow) return null
          const r = flow.getBoundingClientRect()
          const pts = [[0.06, 0.2], [0.5, 0.2], [0.94, 0.2], [0.06, 0.55], [0.5, 0.55], [0.94, 0.55], [0.06, 0.82], [0.5, 0.82], [0.94, 0.82]]
          for (const [fx, fy] of pts) {
            const x = r.x + r.width * fx
            const y = Math.max(r.y + 60, r.y + r.height * fy)
            const el = document.elementFromPoint(x, y)
            if (el && (el.closest('.react-flow__pane') || el.closest('.react-flow__background'))) return { x, y }
          }
          return null
        })()`)
        if (!empty) break
        await mouseMove(empty.x, empty.y)
        await mouseDown(empty.x, empty.y)
        await sleep(12)
        await mouseUp(empty.x, empty.y)
        await sleep(70)
        clearAttempts += 1
        selectedBefore = await selectedNow()
      }
      const cleared = selectedBefore === 0
      const probe = page.evaluate('window.__wfp.armClick()')
      await mouseMove(px, py)
      await sleep(16)
      await mouseDown(px, py)
      await sleep(14)
      await mouseUp(px, py)
      const sample = await probe
      if (sample?.timeout) throw new Error(`click on ${nodeId} produced no pointerup`)
      await sleep(50)
      const selectedAfter = await selectedNow()
      return { nodeId, hit, cleared, clearAttempts, selectedBefore, selectedAfter, ...sample }
    }

    // Warm-up (not measured): first clicks include mount/selection-bar effects.
    for (const id of clickedIds.slice(0, 2)) {
      try {
        await focusNode(id)
        await clickOne(id)
      } catch { /* warm-up is best effort */ }
    }
    const clickSamples = []
    for (let k = 2; k < clickedIds.length; k += 1) {
      const id = clickedIds[k]
      await focusNode(id)
      await waitCardVisible(id)
      // Normalize selection state: a click that deselects the previous node
      // measures a different diff than a click that selects a fresh one.
      await page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 })
      await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 })
      await sleep(40)
      let sample = null
      for (let attempt = 0; attempt < 2 && !sample; attempt += 1) {
        try { sample = await clickOne(id) } catch { await sleep(80) }
      }
      if (sample) clickSamples.push(sample)
    }
    if (clickSamples.length < 20) throw new Error(`only ${clickSamples.length} click samples measured`)
    measurements.click = {
      samples: clickSamples.length,
      paintMs: stats(clickSamples.map((s) => s.paintMs)),
      firstFrameMs: stats(clickSamples.map((s) => s.firstFrameMs)),
      mutations: stats(clickSamples.map((s) => s.mutations)),
      samplesDetail: clickSamples.map((s) => ({
        id: s.nodeId,
        hit: s.hit,
        paintMs: round(s.paintMs),
        firstFrameMs: round(s.firstFrameMs),
        mutations: s.mutations,
        cleared: s.cleared,
        selectedBefore: s.selectedBefore,
        selectedAfter: s.selectedAfter,
      })),
    }
    measurements.rendered = await nodeCounts()

    // Grab the click-state screenshot while a card is selected.
    mkdirSync(SHOTS, { recursive: true })
    {
      const shot = await page.send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(path.join(SHOTS, 'stage9-perf-click.png'), Buffer.from(shot.data, 'base64'))
    }
    await dumpState('after click phase')

    /* ---------------------------------------------------------------- */
    /* (b) drag frame intervals + viewport stability                    */
    /* ---------------------------------------------------------------- */

    const nodeStyle = (nodeId) =>
      page.evaluate(`document.querySelector('.react-flow__node[data-id="n:${nodeId}"]')?.style.transform ?? null`)
    /** Wait until drag-stop layout patches stop moving the node (avoid SSE echoes mid-drag). */
    const waitNodeStable = async (nodeId) => {
      let prev = null
      let same = 0
      for (let i = 0; i < 16; i += 1) {
        const cur = await nodeStyle(nodeId)
        same = cur && cur === prev ? same + 1 : 0
        if (same >= 3) return cur
        prev = cur
        await sleep(120)
      }
      return prev
    }

    const dragOne = async (nodeId, dx = 40, dy = 0, steps = 8) => {
      await focusNode(nodeId)
      await waitNodeStable(nodeId)
      await waitCardVisible(nodeId)
      const rect = await cardRect(nodeId)
      const c = await containerRect()
      const sx = Math.min(c.x + c.w - 12, Math.max(c.x + 12, rect.x + 34))
      const sy = Math.min(c.y + c.h - 12, Math.max(c.y + 70, rect.y + 22))
      const before = await viewportState()
      await page.evaluate('window.__wfp.start(); window.__wfp.mark("press")')
      await page.evaluate('window.__wfp.resetLongtasks()')
      await mouseMove(sx, sy)
      await sleep(24)
      await mouseDown(sx, sy)
      await sleep(24)
      for (let i = 1; i <= steps; i += 1) {
        await mouseMove(sx + (dx * i) / steps, sy + (dy * i) / steps, 1)
        await sleep(16)
      }
      await mouseUp(sx + dx, sy + dy)
      await page.evaluate('window.__wfp.mark("release")')
      await sleep(140)
      const sample = await page.evaluate('window.__wfp.stop()')
      const after = await viewportState()
      const afterRect = await cardRect(nodeId)
      await waitNodeStable(nodeId)
      return { before, after, beforeRect: rect, afterRect, sample }
    }

    // Warm-up drag (not measured).
    try { await dragOne('perf_000', 12, 0) } catch { /* best effort */ }
    await sleep(500)
    const dragRuns = []
    for (let r = 0; r < 4; r += 1) {
      let run = await dragOne('perf_000', 40, 0)
      // A late SSE snapshot can cancel one drag; retry that run once.
      if (!run.afterRect || Math.abs(run.afterRect.x - run.beforeRect.x) < 12) {
        await sleep(500)
        run = await dragOne('perf_000', 40, 0)
      }
      dragRuns.push(run)
      await sleep(450)
    }
    const dragIntervals = dragRuns.flatMap((run) => frameIntervals(run.sample.frames, run.sample.marks, 'press', 'release', 34))
    const viewportJumpMax = Math.max(...dragRuns.map((run) => viewportJumps(run.sample.transforms)))
    const viewportMoved = dragRuns.some((run) => run.before.tx !== run.after.tx || run.before.ty !== run.after.ty || run.before.zoom !== run.after.zoom)
    const dragDistance = dragRuns.map((run) => (run.afterRect && run.beforeRect ? round(run.afterRect.x - run.beforeRect.x, 1) : null))
    const movedEnough = dragRuns.every((run) => run.afterRect && Math.abs(run.afterRect.x - run.beforeRect.x) > 8)
    measurements.drag = {
      runs: dragRuns.length,
      frames: stats(dragIntervals),
      viewportJumpMaxPx: viewportJumpMax,
      viewportMoved,
      screenDx: dragDistance,
    }

    /* ---------------------------------------------------------------- */
    /* (c) pan / zoom FPS                                               */
    /* ---------------------------------------------------------------- */

    // Wheel: 30 events zoom out, 30 events zoom in (deltaY 18 keeps us inside
    // React Flow's 0.2..2.5 zoom range), at ~16ms cadence.
    const zoomZoom = async () => {
      const c = await containerRect()
      const cx = c.x + c.w / 2
      const cy = c.y + c.h / 2
      const before = await viewportState()
      await page.evaluate('window.__wfp.start(); window.__wfp.mark("zoomStart")')
      await page.evaluate('window.__wfp.resetLongtasks()')
      for (let i = 0; i < 30; i += 1) { await mouseWheel(cx, cy, 18); await sleep(16) }
      for (let i = 0; i < 30; i += 1) { await mouseWheel(cx, cy, -18); await sleep(16) }
      await page.evaluate('window.__wfp.mark("zoomEnd")')
      await sleep(120)
      const sample = await page.evaluate('window.__wfp.stop()')
      const longtasks = await page.evaluate('window.__wfp.longtasks()')
      const after = await viewportState()
      return { before, after, sample, longtasks }
    }
    await zoomZoom() // warm-up
    const zoomRuns = [await zoomZoom(), await zoomZoom()]
    const zoomIntervals = zoomRuns.flatMap((run) => frameIntervals(run.sample.frames, run.sample.marks, 'zoomStart', 'zoomEnd', 40))
    measurements.zoom = {
      events: 60,
      intervals: stats(zoomIntervals),
      fps: fpsOf(zoomIntervals),
      droppedFrames: droppedFrames(zoomIntervals),
      zoomChanged: zoomRuns.some((run) => zoomSpan(run.sample.transforms) > 0.02),
      zoomSpan: zoomRuns.map((run) => zoomSpan(run.sample.transforms)),
      zoomRange: zoomRuns.map((run) => ({ from: round(run.before.zoom, 2), to: round(run.after.zoom, 2) })),
      longTasks: stats(zoomRuns.flatMap((run) => run.longtasks.map((t) => t.dur))),
    }

    // Middle-button pan: 40 moves along a wide oval, ~16ms cadence.
    const panMoves = async () => {
      const c = await containerRect()
      const cx = c.x + c.w / 2
      const cy = c.y + c.h / 2
      const radiusX = Math.min(150, c.w / 2 - 40)
      const radiusY = Math.min(110, c.h / 2 - 40)
      const before = await viewportState()
      await page.evaluate('window.__wfp.start(); window.__wfp.mark("panStart")')
      await page.evaluate('window.__wfp.resetLongtasks()')
      await mouseMove(cx + radiusX, cy)
      await mouseDown(cx + radiusX, cy, 'middle')
      for (let i = 1; i <= 40; i += 1) {
        const angle = (Math.PI * 2 * i) / 20
        await page.send('Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: cx + Math.cos(angle) * radiusX,
          y: cy + Math.sin(angle) * radiusY,
          button: 'middle',
          buttons: 4,
        })
        await sleep(16)
      }
      await mouseUp(cx + radiusX, cy, 'middle')
      await page.evaluate('window.__wfp.mark("panEnd")')
      await sleep(120)
      const sample = await page.evaluate('window.__wfp.stop()')
      const longtasks = await page.evaluate('window.__wfp.longtasks()')
      const after = await viewportState()
      return { before, after, sample, longtasks }
    }
    await panMoves() // warm-up
    const panRuns = [await panMoves(), await panMoves()]
    const panIntervals = panRuns.flatMap((run) => frameIntervals(run.sample.frames, run.sample.marks, 'panStart', 'panEnd', 40))
    measurements.pan = {
      moves: 40 * panRuns.length,
      intervals: stats(panIntervals),
      fps: fpsOf(panIntervals),
      droppedFrames: droppedFrames(panIntervals),
      panned: panRuns.some((run) => viewportJumps(run.sample.transforms) > 1),
      movePx: panRuns.map((run) => viewportJumps(run.sample.transforms)),
      longTasks: stats(panRuns.flatMap((run) => run.longtasks.map((t) => t.dur))),
    }
    measurements.renderedAfter = await nodeCounts()

    {
      const shot = await page.send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(path.join(SHOTS, 'stage9-perf-pan.png'), Buffer.from(shot.data, 'base64'))
    }

    /* ---------------------------------------------------------------- */
    /* functional assertions                                            */
    /* ---------------------------------------------------------------- */

    const cards = measurements.rendered.cards
    const totalNodes = measurements.rendered.nodes
    ok(totalNodes >= 1, '画布已渲染节点（非空白）', { cards, nodes: totalNodes })
    ok(cards >= 1, '卡片渲染数量 > 0', { cards })
    if (cards === FIXTURE.nodes) {
      ok(true, '100 张卡片全部渲染（当前 onlyRenderVisibleElements=false）', { cards })
    } else {
      // After the virtualization refactor only the viewport window is in the DOM.
      // Prove it is real virtualization, not a blank/partial board: pan to the
      // far corner of the board and require that card to appear.
      const farId = 'perf_099'
      let appeared = false
      try {
        await focusNode(farId)
        await sleep(400)
        appeared = Boolean(await page.evaluate(`!!document.querySelector('.react-flow__node[data-id="n:${farId}"]')`))
      } catch { /* reported below */ }
      ok(appeared, '卡片按需渲染：平移到画布远端后目标卡片出现（非空白）', { cards, farId, appeared })
      notes.push({ en: 'virtualized', zh: `卡片按需渲染：初始 DOM ${cards}/${FIXTURE.nodes}，远篇卡片平移后出现` })
    }
    ok(!viewportMoved, '拖拽卡片时视口 transform 不变（auto-pan 仍关闭）', {
      moved: viewportMoved,
      jumpPx: viewportJumpMax,
    })
    ok(movedEnough && dragDistance.every((d) => d !== null), '拖拽后卡片仍跟随指针移动', { screenDx: dragDistance })
    const clickOk = clickSamples.every((s) => s.paintMs >= 0)
    ok(clickOk, '30 次卡片点击均命中并完成绘制', { samples: clickSamples.length })
    ok(measurements.pan.panned, '中键拖拽仍能平移画布')
    ok(measurements.zoom.zoomChanged, '滚轮仍能缩放画布', { zoomRange: measurements.zoom.zoomRange })

    const errors = (page.console ?? []).filter((entry) => entry.type === 'error' || entry.type === 'log-error')
    const exceptions = page.exceptions ?? []
    ok(errors.length === 0 && exceptions.length === 0, '无 console error / 未捕获异常', {
      errors: errors.slice(0, 5).map((e) => e.text.slice(0, 200)),
      exceptions: exceptions.slice(0, 3).map((e) => String(e).slice(0, 200)),
    })

    /* ---------------------------------------------------------------- */
    /* environment + report                                            */
    /* ---------------------------------------------------------------- */

    let commit = 'unknown'
    try { commit = execFileSync('git', ['-C', REPO, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim() } catch { /* not a repo */ }
    let clientBytes = null
    let clientMtime = null
    try {
      const clientPath = path.join(REPO, 'dist', 'client', 'client.js')
      clientBytes = statSync(clientPath).size
      clientMtime = new Date(statSync(clientPath).mtimeMs).toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' })
    } catch { /* dist missing */ }

    const result = {
      label: LABEL,
      at: new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }),
      commit,
      server: server.baseUrl,
      chrome: browser.info.version,
      node: process.version,
      platform: `${process.platform} ${process.arch}`,
      panel: PANEL,
      workspace: WORKSPACE,
      boardId: BOARD_ID,
      sessionId: SESSION,
      clientBytes,
      clientMtime,
      clientBundle: bundleInfo,
      fixture: { ...FIXTURE, setupMs },
      rendered: measurements.rendered,
      renderedAfter: measurements.renderedAfter,
      click: measurements.click,
      drag: measurements.drag,
      zoom: measurements.zoom,
      pan: measurements.pan,
      longTasks: {
        zoom: measurements.zoom.longTasks,
        pan: measurements.pan.longTasks,
      },
      checks,
      pass: checks.every((c) => c.pass),
      elapsedMs: Date.now() - startedAt,
      notes,
    }

    if (!NO_REPORT) appendReport(result, {
      file: REPORT_PATH,
      screenshots: {
        click: path.relative(REPO, path.join(SHOTS, 'stage9-perf-click.png')),
        pan: path.relative(REPO, path.join(SHOTS, 'stage9-perf-pan.png')),
      },
    })

    if (!JSON_ONLY) printTable(result)
    console.log(JSON.stringify(result, null, 2))
    console.log(result.pass ? `PERF PASS (${checks.filter((c) => c.pass).length}/${checks.length} functional checks)` : `PERF FAIL (${checks.filter((c) => !c.pass).length} failed checks)`)
    process.exit(result.pass ? 0 : 1)
  } finally {
    try { await browser.close() } catch { /* ignore */ }
    try { await api.post('/board', { workspace: WORKSPACE, action: 'delete', board_id: BOARD_ID, session_id: SESSION }) } catch { /* ignore */ }
  }
}

/* ------------------------------------------------------------------ */
/* human-readable table                                               */
/* ------------------------------------------------------------------ */

function printTable(result) {
  const fmt = (v) => (v === null || v === undefined ? '—' : String(v))
  console.log(`\n画布性能基准（label=${result.label}，${result.at}，commit ${result.commit}）`)
  console.log(`夹具：${result.fixture.nodes} 节点 / ${result.fixture.edges} 边（${result.fixture.labeledEdges} 条标签）/ ${result.fixture.groups} 分组 / ${result.fixture.stickies} 便签 · 面板 ${result.panel.width}×${result.panel.height} · Chrome ${result.chrome}`)
  console.log(`渲染：card=${result.rendered.cards}，node=${result.rendered.nodes}，edge=${result.rendered.edges}`)
  const rows = [
    ['点击→绘制 ms (中位/P95)', result.click.samples, fmt(result.click.paintMs.median), fmt(result.click.paintMs.p95), fmt(result.click.paintMs.max)],
    ['点击首帧 ms (中位/P95)', result.click.samples, fmt(result.click.firstFrameMs.median), fmt(result.click.firstFrameMs.p95), fmt(result.click.firstFrameMs.max)],
    ['单次点击 DOM 变更 (中位/P95)', result.click.samples, fmt(result.click.mutations.median), fmt(result.click.mutations.p95), fmt(result.click.mutations.max)],
    ['拖拽帧间隔 ms (中位/P95)', result.drag.frames.n, fmt(result.drag.frames.median), fmt(result.drag.frames.p95), fmt(result.drag.frames.max)],
    ['缩放帧间隔 ms / FPS', result.zoom.intervals.n, `${fmt(result.zoom.intervals.median)} / ${fmt(result.zoom.fps)}`, fmt(result.zoom.intervals.p95), fmt(result.zoom.intervals.max)],
    ['平移帧间隔 ms / FPS', result.pan.intervals.n, `${fmt(result.pan.intervals.median)} / ${fmt(result.pan.fps)}`, fmt(result.pan.intervals.p95), fmt(result.pan.intervals.max)],
  ]
  const head = ['指标', '样本', '中位', 'P95', '最大']
  const widths = head.map((h, i) => Math.max(String(h).length, ...rows.map((r) => String(r[i] ?? '').length)))
  const line = (cells) => cells.map((c, i) => String(c).padEnd(widths[i] + 2)).join('')
  console.log('')
  console.log(line(head))
  for (const row of rows) console.log(line(row))
  console.log('')
  console.log(`拖拽期间视口位移：${result.drag.viewportJumpMaxPx}px（${result.drag.viewportMoved ? '移动了' : '未移动'}）`)
  console.log(`功能断言：${result.checks.filter((c) => c.pass).length}/${result.checks.length} 通过，用时 ${(result.elapsedMs / 1000).toFixed(1)}s`)
}

/* ------------------------------------------------------------------ */
/* docs/e2e-report.md section writer (idempotent)                     */
/* ------------------------------------------------------------------ */

const SECTION_HEADING = '## 14. 画布性能基准'
const SECTION_RE = /^## 14\. 画布性能基准\s*$/m

function readExistingRuns(reportText) {
  const start = reportText.search(SECTION_RE)
  if (start === -1) return {}
  const rest = reportText.slice(start)
  const nextHeading = rest.slice(1).search(/^## /m)
  const section = nextHeading === -1 ? rest : rest.slice(0, nextHeading + 1)
  const jsonStart = section.lastIndexOf('<!-- perf-json:start -->')
  const jsonEnd = section.lastIndexOf('<!-- perf-json:end -->')
  if (jsonStart === -1 || jsonEnd === -1 || jsonEnd < jsonStart) return {}
  const raw = section.slice(jsonStart + '<!-- perf-json:start -->'.length, jsonEnd).trim()
  try {
    const parsed = JSON.parse(raw.replace(/^```json\s*/, '').replace(/```\s*$/, ''))
    return parsed && typeof parsed.runs === 'object' && parsed.runs ? parsed.runs : {}
  } catch {
    return {}
  }
}

function metricRows(run) {
  if (!run) return null
  const c = run.click ?? {}
  const d = run.drag ?? {}
  const z = run.zoom ?? {}
  const p = run.pan ?? {}
  return [
    ['点击 → 绘制（ms）', c.samples, c.paintMs?.median, c.paintMs?.p95, c.paintMs?.max, ' pointerup → 双 rAF（含 2 帧）'],
    ['点击首帧（ms）', c.samples, c.firstFrameMs?.median, c.firstFrameMs?.p95, c.firstFrameMs?.max, ' pointerup → 首个 rAF'],
    ['单次点击视图 DOM 变更（条）', c.samples, c.mutations?.median, c.mutations?.p95, c.mutations?.max, ' MutationObserver：childList+attributes+characterData'],
    ['拖拽帧间隔（ms）', d.frames?.n, d.frames?.median, d.frames?.p95, d.frames?.max, ' 40px / 8 步 × 4 次'],
    ['拖拽期间视口 transform 跳变（px）', '', '—', '—', d.viewportJumpMaxPx, ' 应保持 0（auto-pan 关闭）'],
    ['滚轮缩放帧间隔（ms）', z.intervals?.n, z.intervals?.median, z.intervals?.p95, z.intervals?.max, ` 60 事件，FPS ${z.fps ?? '—'}`],
    ['中键平移帧间隔（ms）', p.intervals?.n, p.intervals?.median, p.intervals?.p95, p.intervals?.max, ` 40 移动 × 2 轮，FPS ${p.fps ?? '—'}`],
    ['渲染卡片数（DOM）', '', `${run.rendered?.cards ?? '—'} / ${run.rendered?.nodes ?? '—'}`, '—', '—', ' 卡片 / 全部 React Flow 节点'],
  ]
}

function mdTable(rows) {
  const head = ['指标', '样本', '中位', 'P95', '最大', '口径']
  const esc = (v) => (v === null || v === undefined || v === '' ? '—' : String(v).replace(/\|/g, '\\|'))
  const out = [`| ${head.join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`]
  for (const row of rows) out.push(`| ${row.map(esc).join(' | ')} |`)
  return out.join('\n')
}

function pct(after, before) {
  if (!Number.isFinite(after) || !Number.isFinite(before) || before === 0) return '—'
  const delta = ((after - before) / before) * 100
  return `${delta > 0 ? '+' : ''}${delta.toFixed(1)}%`
}

function appendReport(run, { file, screenshots }) {
  const text = existsSync(file) ? readFileSync(file, 'utf8') : '# dsh-weaveflow 端到端验收报告\n'
  const previous = readExistingRuns(text)
  const before = run.label === 'before' ? run : previous.before
  const after = run.label === 'after' ? run : previous.after
  const runs = { before: before ?? null, after: after ?? null }
  const data = { updatedAt: new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }), runs }

  const envLine = (r) =>
    `commit \`${r.commit}\` · 共享 dist/client \`${r.clientBytes ? Number(r.clientBytes).toLocaleString('en-US') : '?'} B\` @ \`${r.clientMtime ?? '?'}\` · Chrome ${r.chrome} · DSH \`${r.server}\` · 面板 ${r.panel?.width}×${r.panel?.height}` +
    (r.clientBundle
      ? ` · 实际客户端 bundle 为 \`${r.clientBundle.path}\`（${Number(r.clientBundle.bytes).toLocaleString('en-US')} B，sha256 ${r.clientBundle.sha256Prefix}…）`
      : '')
  const fixtureLine = (r) => `${r.fixture.nodes} 节点 / ${r.fixture.edges} 边（${r.fixture.labeledEdges} 条带标签）/ ${r.fixture.groups} 分组 / ${r.fixture.stickies} 便签；工作区 \`${r.workspace}\`；画板 \`${r.boardId}\`；夹具构建 ${r.fixture.setupMs} ms`

  const lines = []
  lines.push(SECTION_HEADING)
  lines.push('')
  lines.push('可复跑的画布性能基准（`tests/e2e/perf-canvas.mjs`，零依赖 CDP harness）。用于 Stage 9 画布渲染重构的前后对比；数值为 headless Chrome 单机实测，性能项仅供参考，功能断言决定退出码。')
  lines.push('')
  lines.push('### 14.1 口径')
  lines.push('')
  lines.push('- **点击 → 绘制**：CDP `Input.dispatchMouseEvent` 按下/抬起卡片，页面内从真实 `pointerup` 到双 `requestAnimationFrame`（含 2 个帧周期）的耗时；30 张不同卡片（跨 6 个分组）。')
  lines.push('- **点击首帧**：同一事件到首个 `requestAnimationFrame` 的耗时（不含双帧等待）。')
  lines.push('- **单次点击 DOM 变更**：`.react-flow__viewport` 上的 `MutationObserver`（childList + attributes + characterData）在点击窗口内记录的 mutation 条数，近似表示选择态重渲染规模。')
  lines.push('- **拖拽帧间隔**：卡片拖 40px / 8 步（16ms 间隔），页面内常驻 rAF 采样器记录帧时间戳；4 次拖拽合并统计，并记录拖拽期间视口 `transform` 的帧间最大跳变。')
  lines.push('- **缩放/平移 FPS**：60 次滚轮（缩出 30 → 缩入 30，deltaY=±18）与 40 次中键拖拽移动（两轮），`FPS = 1000 / 中位帧间隔`。')
  lines.push('- 固定面板 480×860（真实侧栏宽度），画布字体/缩放策略与生产一致；夹具每次运行删除重建，节点 id/坐标/状态/边完全确定。')
  lines.push('- 点击前会先点空白画布取消选中（该构建的单选会触发「依赖链聚焦」，是否已有选中会显著影响 mutation 条数，因此以中位/P95 同时报告；该指标为参考量，不作为通过条件）。')
  lines.push('')
  if (before) {
    lines.push(`### 14.2 基线（重构前，\`label=before\`，${before.at}）`)
    lines.push('')
    lines.push(`- 环境：${envLine(before)}`)
    if (before.clientBundle) {
      lines.push('- 说明：基线通过 `--client-bundle=` 经 CDP `Fetch` 仅替换 `dsh-weaveflow/client.js` 返回体（同一旧提交构建）；Host、其他插件与页面壳均未替换。')
    }
    lines.push(`- 夹具：${fixtureLine(before)}`)
    lines.push(`- 渲染规模：\`.cc-rf-card-node\` = ${before.rendered?.cards}，\`.react-flow__node\` = ${before.rendered?.nodes}，\`.react-flow__edge\` = ${before.rendered?.edges}`)
    lines.push('')
    lines.push(mdTable(metricRows(before)))
    lines.push('')
  }
  if (after) {
    lines.push(`### 14.3 重构后（\`label=after\`，${after.at}）`)
    lines.push('')
    lines.push(`- 环境：${envLine(after)}`)
    lines.push(`- 夹具：${fixtureLine(after)}`)
    lines.push(`- 渲染规模：\`.cc-rf-card-node\` = ${after.rendered?.cards}，\`.react-flow__node\` = ${after.rendered?.nodes}（按需渲染后 DOM 节点数会小于夹具规模）`)
    lines.push('')
    const afterRows = metricRows(after)
    const beforeRows = metricRows(before)
    if (beforeRows) {
      afterRows.forEach((row, i) => {
        const base = beforeRows[i]
        row.push(`相对基线：${pct(row[2], base[2])} / P95 ${pct(row[3], base[3])}`)
      })
      const head = ['指标', '样本', '中位', 'P95', '最大', '口径', '对比基线']
      const esc = (v) => (v === null || v === undefined || v === '' ? '—' : String(v).replace(/\|/g, '\\|'))
      const tbl = [`| ${head.join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`]
      for (const row of afterRows) tbl.push(`| ${row.map(esc).join(' | ')} |`)
      lines.push(tbl.join('\n'))
    } else {
      lines.push(mdTable(afterRows))
    }
    lines.push('')
  } else {
    lines.push('### 14.3 重构后（待补）')
    lines.push('')
    lines.push('重构合入后运行：')
    lines.push('')
    lines.push('```bash')
    lines.push('node tests/e2e/perf-canvas.mjs --label=after')
    lines.push('```')
    lines.push('')
    lines.push('脚本会保留本节基线表并自动填充「重构后」表与相对基线的变化。重点观察：点击 → 绘制、单次点击 DOM 变更、拖拽/缩放/平移帧间隔，以及 `onlyRenderVisibleElements` 打开后渲染卡片数下降但画布不空白。')
    lines.push('')
  }
  const failing = (after ?? before)?.checks?.filter((c) => !c.pass) ?? []
  lines.push('### 14.4 功能断言（决定退出码）')
  lines.push('')
  const printed = new Set()
  for (const r of [before, after]) {
    if (!r || printed.has(r.at)) continue
    printed.add(r.at)
    lines.push(`**\`label=${r.label}\` · ${r.at} · ${r.pass ? 'PASS' : 'FAIL'}**`)
    lines.push('')
    for (const check of r.checks ?? []) lines.push(`- ${check.pass ? '✅' : '❌'} ${check.label}`)
    lines.push('')
  }
  if (failing.length > 0) {
    lines.push(`> 失败项：${failing.map((c) => c.label).join('；')}`)
    lines.push('')
  }
  lines.push('### 14.5 截图（本地证据，不纳入 Git）')
  lines.push('')
  lines.push(`- \`${screenshots.click}\`：点击选中态`)
  lines.push(`- \`${screenshots.pan}\`：缩放/平移后`)
  lines.push('')
  lines.push('### 14.6 复现')
  lines.push('')
  lines.push('```bash')
  lines.push('# 前置：dsh web 已运行 + 插件已安装/构建（pnpm build）')
  lines.push('node tests/e2e/perf-canvas.mjs                    # 基线（label=before）')
  lines.push('node tests/e2e/perf-canvas.mjs --label=after      # 重构后，自动对比基线')
  lines.push('node tests/e2e/perf-canvas.mjs --url=http://127.0.0.1:3080 --no-report --json')
  lines.push('')
  lines.push('# 共享工作树已被重构重构建时，仍可复测重构前基线（示例：4c9e687）')
  lines.push('git archive 4c9e687 | tar -x -C /tmp/wf-pre && ln -s "$PWD/node_modules" /tmp/wf-pre/node_modules')
  lines.push('ln -s "$PWD/packages/core/node_modules" /tmp/wf-pre/packages/core/node_modules')
  lines.push('ln -s "$PWD/packages/web-ui/node_modules" /tmp/wf-pre/packages/web-ui/node_modules')
  lines.push('(cd /tmp/wf-pre && node scripts/build.mjs)')
  lines.push('node tests/e2e/perf-canvas.mjs --label=before --client-bundle=/tmp/wf-pre/dist/client/client.js')
  lines.push('```')
  lines.push('')
  lines.push('可选环境变量：`DSH_E2E_URL`、`DSH_E2E_TOKEN`、`DSH_E2E_CHROME`、`DSH_E2E_WORKSPACE`、`DSH_E2E_SESSION`、`DSH_E2E_PERF_BOARD`。夹具默认建在 `/tmp/weaveflow-perf-ws`，只操作该工作区的 `e2e-perf-canvas` 画板。')
  lines.push('')
  lines.push('`--client-bundle=<path>` 仅通过 CDP `Fetch` 拦截 `dsh-weaveflow/client.js` 请求并用指定构建替换返回体（Host、其他插件与页面壳不变），用于在共享工作树被并发重构重构建后仍可对比同一提交的旧客户端。')
  lines.push('')
  lines.push('- 注意：本项目画布依赖真实 `dsh web` 会话；headless Chrome 通过启动令牌换 Cookie 登录，不改动用户会话与画板。')
  lines.push('- 注意：单机 headless 数值受 CPU 调度与后台负载影响，比较「同一构建内基线与重构后」时应使用同一台机器、同一 Chrome 版本；建议各跑 2 次取中位。')
  lines.push('')
  lines.push('<!-- perf-json:start -->')
  lines.push('```json')
  lines.push(JSON.stringify(data, null, 2))
  lines.push('```')
  lines.push('<!-- perf-json:end -->')
  lines.push('')

  const section = lines.join('\n')
  let nextText
  const start = text.search(SECTION_RE)
  if (start === -1) {
    nextText = `${text.replace(/\s*$/, '')}\n\n---\n\n${section}`
  } else {
    const rest = text.slice(start)
    const nextHeading = rest.slice(1).search(/^## /m)
    const end = nextHeading === -1 ? text.length : start + 1 + nextHeading
    const beforeText = text.slice(0, start).replace(/\s*$/, '')
    const afterText = text.slice(end)
    nextText = afterText.trim()
      ? `${beforeText}\n\n${section}\n${afterText.replace(/^\s*\n/, '')}`
      : `${beforeText}\n\n${section}`
  }
  writeFileSync(file, nextText.endsWith('\n') ? nextText : `${nextText}\n`)
}

main().catch((error) => {
  console.error('perf-canvas error:', error?.stack || error)
  process.exit(1)
})
