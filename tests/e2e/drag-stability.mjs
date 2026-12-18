/**
 * Drag-stability check (headless Chrome + CDP).
 *
 * Regression for "拖动画布中的框整个画布会抖动一下": React Flow's drag-time
 * auto-pan activates when the pointer is within 40px of the inside edge of the
 * canvas. Group frames and top-row cards live inside that band in a 400–650px
 * sidebar, so grabbing one used to pan the whole viewport on drag start. The
 * canvas now disables `autoPanOnNodeDrag/Selection/Connect` (see
 * `packages/web-ui/src/flow-props.ts`).
 *
 * Usage (plugin installed + `dsh web` running + Chrome available):
 *   node tests/e2e/drag-stability.mjs [--url=http://127.0.0.1:3080]
 *
 * Exit code 0 = viewport stayed put while dragging a frame at the top edge,
 * 1 = the viewport moved (jitter) or the fixture could not be driven.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { locateServer, login, makeHttp, makePluginApi } from './lib/dsh.mjs'
import { launchChrome } from './lib/cdp.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '../..')
const WS = process.env.DSH_E2E_WORKSPACE || path.join(REPO, 'test-workspace')
const SID = process.env.DSH_E2E_SESSION || 'session-e2e-weaveflow-0001'
const argUrl = process.argv.find((item) => item.startsWith('--url='))
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function main() {
  const server = locateServer({ baseUrl: argUrl ? argUrl.slice(6) : undefined })
  const cookie = await login(server.baseUrl, server.token)
  const http = makeHttp(server.baseUrl, cookie.header)
  const api = makePluginApi(http)
  const boardId = 'e2e-drag-stability'

  try {
    await http.rpc('session/create', { request: { cwd: WS, sessionId: SID } })
  } catch {
    /* session may already exist */
  }

  const patch = async (ops) => {
    const res = await api.post('/patch', { workspace: WS, board_id: boardId, ops, session_id: SID })
    if (res.status !== 200 || !res.json()?.ok) throw new Error(`patch failed: ${res.status} ${res.text.slice(0, 300)}`)
  }
  await api.post('/board', { workspace: WS, action: 'delete', board_id: boardId, session_id: SID })
  const created = await api.post('/board', {
    workspace: WS,
    action: 'create',
    title: '拖拽稳定性',
    id: boardId,
    session_id: SID,
  })
  if (created.status !== 200 || !created.json()?.ok) throw new Error(`create failed: ${created.text.slice(0, 300)}`)
  await patch([
    { op: 'set_paused', paused: true },
    // The frame starts 40px below the canvas origin: inside React Flow's auto-pan band.
    { op: 'add_group', group: { id: 'g1', label: '顶部框', x: 40, y: 40, width: 420, height: 240 } },
    { op: 'add_group', group: { id: 'g2', label: '第二框', x: 520, y: 40, width: 420, height: 240 } },
    { op: 'add_node', node: { id: 'a', title: '规划', kind: 'step', status: 'done' }, layout: { x: 70, y: 100, width: 220, height: 130, group_id: 'g1' } },
    { op: 'add_node', node: { id: 'b', title: '实现', kind: 'step', status: 'running' }, layout: { x: 320, y: 100, width: 220, height: 130, group_id: 'g1' } },
    { op: 'add_node', node: { id: 'c', title: '质检', kind: 'step', status: 'pending' }, layout: { x: 560, y: 100, width: 220, height: 130, group_id: 'g2' } },
    { op: 'add_edge', edge: { id: 'e1', from: 'a', to: 'b', edge_type: 'normal' } },
  ])

  const browser = await launchChrome({ width: 1600, height: 1000, url: 'about:blank' })
  const { page } = browser
  const failures = []
  const ok = (cond, label, extra) => {
    console.log(`${cond ? 'PASS' : 'FAIL'} ${label}${extra !== undefined ? ` :: ${JSON.stringify(extra)}` : ''}`)
    if (!cond) failures.push(label)
  }
  try {
    await page.setCookie({ name: cookie.name, value: cookie.value, url: server.baseUrl })
    await page.navigate(`${server.baseUrl}/`)
    await page.waitFor('document.readyState === "complete"', 30000, 150, 'ready')
    await page.evaluate(`localStorage.setItem('dsh.sessions.current', JSON.stringify({ sessionId: ${JSON.stringify(SID)} }))`)
    await page.navigate(`${server.baseUrl}/`)
    await page.waitFor(`!!window.__DSH_BOOT__ && !!document.querySelector('style[data-dsh-weaveflow]')`, 20000, 200, 'plugin boot')
    await page.waitFor(`!!document.querySelector('[data-sidebar-right-expand], [data-rightbar-col] [data-sidebar-right-open="true"]')`, 12000, 150, 'sidebar')
    await page.evaluate(`(() => { if (!document.querySelector('[data-rightbar-col] [data-sidebar-right-open="true"]')) document.querySelector('[data-sidebar-right-expand]')?.click() })()`)
    await sleep(500)
    await page.waitFor(`(() => { if (document.querySelector('.cc-panel .cc-topbar')) return true; const els=[...document.querySelectorAll('[data-rightbar-col] button, [data-rightbar-col] [role="button"]')]; const el=els.find(e=>(e.textContent||'').includes('协作画布')); if (!el) return false; el.click(); return true })()`, 12000, 200, 'canvas tab')
    await page.waitFor(`!!document.querySelector('.react-flow__node[data-id="g:g1"]')`, 15000, 200, 'group node')
    await sleep(800)
    // Constrain the panel to the narrow sidebar width used in production.
    await page.evaluate(`(() => {
      const panel = document.querySelector('.cc-panel')
      panel.style.position = 'fixed'; panel.style.left = '0'; panel.style.top = '0'; panel.style.zIndex = '99999'
      panel.style.width = '480px'; panel.style.height = '860px'; panel.style.maxWidth = 'none'; panel.style.minWidth = '0'
      window.dispatchEvent(new Event('resize'))
    })()`)
    await sleep(700)

    const viewportTransform = () => page.evaluate(`document.querySelector('.react-flow__viewport')?.style.transform ?? ''`)
    const dragRect = () =>
      page.evaluate(`(() => {
        const el = document.querySelector('.react-flow__node[data-id="g:g1"]')
        const r = el.getBoundingClientRect()
        return { x: r.x, y: r.y, w: r.width, h: r.height }
      })()`)

    // Align the frame header inside React Flow's 40px auto-pan band: pan the
    // canvas (middle-drag) until the frame sits ~14px below the flow top.
    const containerRect = () =>
      page.evaluate(`(() => {
        const el = document.querySelector('.react-flow')
        const r = el.getBoundingClientRect()
        return { x: r.x, y: r.y, w: r.width, h: r.height }
      })()`)
    const middlePan = async (dx, dy) => {
      const c = await containerRect()
      const cx = c.x + c.w / 2
      const cy = c.y + c.h / 2
      await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: cx, y: cy, button: 'none', buttons: 0 })
      await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: cx, y: cy, button: 'middle', buttons: 4, clickCount: 1 })
      for (let i = 1; i <= 8; i += 1) {
        await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: cx + (dx * i) / 8, y: cy + (dy * i) / 8, button: 'middle', buttons: 4 })
        await sleep(16)
      }
      await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cx + dx, y: cy + dy, button: 'middle', buttons: 0, clickCount: 1 })
      await sleep(400)
    }
    let rect = await dragRect()
    const container = await containerRect()
    const headerOffset = rect.y - container.y
    if (headerOffset > 20) await middlePan(0, -(headerOffset - 14))
    rect = await dragRect()
    const alignedOffset = rect.y - (await containerRect()).y
    ok(alignedOffset > 0 && alignedOffset < 40, 'fixture aligned inside the auto-pan band (<40px from flow top)', { alignedOffset })

    // --- 1. grab the frame header near the top edge and hold still ---
    const before = await viewportTransform()
    const holdX = rect.x + 40
    const holdY = rect.y + 12
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: holdX, y: holdY, button: 'none', buttons: 0 })
    await sleep(100)
    await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: holdX, y: holdY, button: 'left', buttons: 1, clickCount: 1 })
    await sleep(500) // long enough for several auto-pan rAF ticks if it were still on
    const holding = await viewportTransform()
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: holdX + 40, y: holdY + 24, button: 'left', buttons: 1 })
    await sleep(160)
    const moved = await viewportTransform()
    await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: holdX + 40, y: holdY + 24, button: 'left', buttons: 0, clickCount: 1 })
    await sleep(500)
    const after = await viewportTransform()
    ok(before === holding, 'viewport does not pan while holding a frame near the top edge', { before, holding })
    ok(before === moved, 'viewport does not pan while dragging the frame', { before, moved, after })

    // --- 2. the frame itself must still move with the pointer ---
    rect = await dragRect()
    const startX = rect.x + 40
    const startY = rect.y + 12
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: startX, y: startY, button: 'none', buttons: 0 })
    await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: startX, y: startY, button: 'left', buttons: 1, clickCount: 1 })
    for (let i = 1; i <= 8; i += 1) {
      await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: startX + i * 6, y: startY + i * 4, button: 'left', buttons: 1 })
      await sleep(16)
    }
    await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: startX + 48, y: startY + 32, button: 'left', buttons: 0, clickCount: 1 })
    await sleep(600)
    const dropped = await dragRect()
    ok(dropped.x > rect.x + 20, 'frame still follows the pointer (drag itself works)', { from: rect.x, to: dropped.x })
    const viewportAfterDrag = await viewportTransform()
    ok(viewportAfterDrag === before, 'viewport is unchanged after the frame drag', { before, viewportAfterDrag })

    const shots = path.join(REPO, 'tests', 'e2e', 'screenshots')
    mkdirSync(shots, { recursive: true })
    const shot = await page.send('Page.captureScreenshot', { format: 'png' })
    writeFileSync(path.join(shots, 'drag-stability.png'), Buffer.from(shot.data, 'base64'))
  } finally {
    try {
      await browser.close()
    } catch {
      /* ignore */
    }
    try {
      await api.post('/board', { workspace: WS, action: 'delete', board_id: boardId, session_id: SID })
    } catch {
      /* ignore */
    }
  }

  const result = failures.length === 0 ? 'OK — viewport stays still while dragging frames' : `FAILED: ${failures.join(' | ')}`
  console.log(result)
  process.exit(failures.length === 0 ? 0 : 1)
}

main().catch((error) => {
  console.error('drag-stability error:', error?.stack || error)
  process.exit(1)
})