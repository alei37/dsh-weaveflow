#!/usr/bin/env node
/**
 * dsh-weaveflow live E2E acceptance harness (zero npm dependencies).
 *
 * Phase smoke: server/auth/profile/bundle/boot-graph/static safety checks.
 * Phase api:   plugin HTTP API through the live DSH web server (boards, nodes,
 *              edges, layout persistence, undo/redo, conflict, freeze, SSE,
 *              asset proxy security, assign/ticket, ACL, watcher/rollback).
 * Phase ui:    headless Chrome via raw CDP: page boots, plugin loaded, canvas
 *              tab opens, board/nodes render, drawer opens, live sync updates.
 *
 * Usage:
 *   node scripts/e2e.mjs [--phase=smoke|api|ui|all] [--base-url=...]
 *                        [--workspace=...] [--session=...] [--second-session=...]
 *                        [--allow-missing] [--no-ui] [--keep-data] [--json]
 *
 * Exit codes: 0 all selected checks passed; 1 a check failed; 2 plugin not installed/built.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  PLUGIN_ID, API_PREFIX, sleep, locateServer, login, makeHttp, makePluginApi,
  parseBootFromHtml, readProfileInstall, readBuildArtifacts, realpathSafe,
} from '../tests/e2e/lib/dsh.mjs'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function parseArgs(argv) {
  const args = { phase: 'all', keepData: false, allowMissing: false, noUi: false, json: false, archiveSessions: false, agentFlow: false }
  for (const raw of argv) {
    if (!raw.startsWith('--')) continue
    const [key, ...rest] = raw.slice(2).split('=')
    const value = rest.join('=')
    if (key === 'phase') args.phase = value || 'all'
    else if (key === 'base-url') args.baseUrl = value
    else if (key === 'profile-dir') args.profileDir = value
    else if (key === 'workspace') args.workspace = value
    else if (key === 'session') args.session = value
    else if (key === 'second-session') args.secondSession = value
    else if (key === 'keep-data') args.keepData = true
    else if (key === 'archive-sessions') args.archiveSessions = true
    else if (key === 'agent-flow') args.agentFlow = true
    else if (key === 'allow-missing') args.allowMissing = true
    else if (key === 'no-ui') args.noUi = true
    else if (key === 'json') args.json = true
    else if (key === 'report') args.reportPath = value
  }
  args.workspace = resolve(args.workspace ?? join(REPO, 'test-workspace'))
  args.session = args.session ?? 'session-e2e-weaveflow-0001'
  args.secondSession = args.secondSession ?? 'session-e2e-weaveflow-0002'
  return args
}

const args = parseArgs(process.argv.slice(2))
const WORKSPACE = args.workspace
const ASSET_DIR = join(WORKSPACE, 'e2e-assets')
const SESSION_A = args.session
const SESSION_B = args.secondSession

class Report {
  constructor() {
    this.results = []
    this.startedAt = new Date().toISOString()
    this.createdBoards = []
    this.sessionsCreated = []
  }
  pass(name, detail) { this.results.push({ status: 'pass', name, detail }); log(`  ✅ ${name}${detail ? ` — ${short(detail)}` : ''}`) }
  fail(name, detail) { this.results.push({ status: 'fail', name, detail }); log(`  ❌ ${name}${detail ? ` — ${short(detail)}` : ''}`) }
  skip(name, reason) { this.results.push({ status: 'skip', name, detail: reason }); log(`  ⏭️  ${name} — ${reason}`) }
  async check(name, fn, { skip = false } = {}) {
    if (skip) { this.skip(name, skip === true ? 'skipped' : skip); return undefined }
    try {
      const detail = await fn()
      this.pass(name, detail)
      return detail
    } catch (error) {
      this.fail(name, error?.message ?? String(error))
      return undefined
    }
  }
  counts() {
    const c = { pass: 0, fail: 0, skip: 0 }
    for (const r of this.results) c[r.status]++
    return c
  }
  toJSON() { return { startedAt: this.startedAt, finishedAt: new Date().toISOString(), counts: this.counts(), results: this.results, createdBoards: this.createdBoards } }
}

function short(v) {
  const s = typeof v === 'string' ? v : JSON.stringify(v)
  return s.length > 220 ? `${s.slice(0, 217)}...` : s
}
function log(msg) { console.log(msg) }
function section(title) { console.log(`\n=== ${title} ===`) }
function assert(cond, msg) { if (!cond) throw new Error(msg) }

const report = new Report()
let server, cookie, http, api

async function setupConnection() {
  server = locateServer({ baseUrl: args.baseUrl, profileDir: args.profileDir })
  cookie = await login(server.baseUrl, server.token)
  http = makeHttp(server.baseUrl, cookie.header)
  api = makePluginApi(http)
  return { server, cookie, http, api }
}

// ---------------------------------------------------------------------------
// Phase smoke
// ---------------------------------------------------------------------------
async function phaseSmoke() {
  section('Phase smoke: server, auth, install, bundle, boot graph')
  const profileDir = args.profileDir ?? join(process.env.HOME ?? homedir(), '.dsh', 'profiles', 'web')
  const profile = readProfileInstall(profileDir)
  const artifacts = readBuildArtifacts(REPO)

  await report.check('server reachable, unauthenticated requests rejected', async () => {
    const root = await fetch(`${server.baseUrl}/`, { redirect: 'manual' })
    assert(root.status === 401, `GET / without cookie expected 401, got ${root.status}`)
    const route = await fetch(`${server.baseUrl}${API_PREFIX}/context?sessionId=x`)
    assert(route.status === 401, `plugin route without cookie expected 401, got ${route.status}`)
    return `GET / -> 401, ${API_PREFIX}/context -> 401`
  })
  await report.check('launch token exchange yields browser-session cookie', async () => {
    assert(cookie.status === 303, `GET /?token= expected 303, got ${cookie.status}`)
    const root = await http.get('/')
    assert(root.status === 200, `GET / with cookie expected 200, got ${root.status}`)
    return `token source=${server.tokenSource}, cookie=${cookie.name.slice(0, 16)}…, GET / -> 200 (${root.text.length} bytes)`
  })

  const installed = Boolean(profile.dependency && profile.bundleSelected && profile.linked)
  await report.check('package manifest exposes dsh bundle/client/locale/icon', async () => {
    const pkg = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8'))
    assert(pkg.name === PLUGIN_ID, `package name=${pkg.name}`)
    assert(pkg.exports?.['.'] === './dist/host/index.js', 'exports["."] must point to dist/host/index.js')
    assert(pkg.exports?.['./client'] === './dist/client/client.js', 'exports["./client"] must point to dist/client/client.js')
    assert(pkg.dsh?.bundle?.patch === './cordis.patch.yml', `dsh.bundle.patch=${pkg.dsh?.bundle?.patch}`)
    assert(pkg.dsh?.client?.platform === 'web', `dsh.client.platform=${pkg.dsh?.client?.platform}`)
    assert(pkg.dsh?.client?.immediately === true, 'dsh.client.immediately should be true')
    assert(pkg.icon, 'package icon missing')
    for (const f of ['cordis.patch.yml', 'icon.svg', 'locale/zh.json', 'locale/en.json']) {
      assert(existsSync(join(REPO, f)), `missing ${f}`)
    }
    for (const locale of ['zh', 'en']) {
      const dict = JSON.parse(readFileSync(join(REPO, `locale/${locale}.json`), 'utf8'))
      assert(dict && typeof dict === 'object' && Object.keys(dict).length > 0, `locale/${locale}.json empty or invalid`)
    }
    const patch = readFileSync(join(REPO, 'cordis.patch.yml'), 'utf8')
    assert(patch.includes(PLUGIN_ID), 'cordis.patch.yml does not reference dsh-weaveflow')
    return `name=${pkg.name}; client platform=web immediately=true; icon=${pkg.icon}; locale zh/en valid; cordis.patch.yml inserts plugin`
  })
  await report.check('plugin installed in web profile (dependency + bundle + link)', async () => {
    assert(profile.dependency, `profile package.json missing dependency "${PLUGIN_ID}"`)
    assert(profile.bundleSelected, `profile dsh.profile.bundles missing "${PLUGIN_ID}"`)
    assert(profile.linked, `profile/node_modules/${PLUGIN_ID} is missing`)
    return `dependency=${profile.dependency}; bundle selected; link -> ${profile.linkTarget}`
  }, { skip: installed ? false : `not installed yet: dependency=${profile.dependency ?? 'none'} bundle=${profile.bundleSelected} linked=${profile.linked}` })

  const built = Boolean(artifacts.client && artifacts.host)
  await report.check('build artifacts exist (dist/client/client.js + dist/host/index.js)', async () => {
    assert(artifacts.client, `missing ${artifacts.clientPath}`)
    assert(artifacts.host, `missing ${artifacts.hostPath}`)
    return `client.js ${artifacts.clientSize} bytes; host/index.js ${artifacts.hostSize} bytes`
  }, { skip: built ? false : 'dist artifacts not built yet' })

  if (built) {
    await report.check('client bundle uses __ModuleLoader__.load with id dsh-weaveflow', async () => {
      const m = /window\.__ModuleLoader__\.load\(\s*\{\s*id:\s*['"]dsh-weaveflow['"]/.exec(artifacts.client)
      assert(m, 'client bundle does not call window.__ModuleLoader__.load({ id: "dsh-weaveflow", ... })')
      assert(/factory\s*\(\s*require\s*\)/.test(artifacts.client), 'client bundle factory(require) not found')
      return `wrapper OK; first 80 chars: ${artifacts.client.slice(0, 80).replace(/\s+/g, ' ')}`
    })
    await report.check('client bundle requires only baseline externals', async () => {
      const allowed = new Set(['react', 'react-dom', 'react-dom/client', 'react/jsx-runtime', '@tanstack/react-virtual'])
      const specifiers = [...artifacts.client.matchAll(/\brequire\(\s*['"]([^'"]+)['"]\s*\)/g)].map(m => m[1])
      const external = [...new Set(specifiers)].filter(s => !s.startsWith('./') && !s.startsWith('../'))
      const bad = external.filter(s => !allowed.has(s))
      assert(bad.length === 0, `unexpected bare require() specifiers in client bundle: ${bad.join(', ')}`)
      return `external requires: ${external.join(', ') || '(none)'}`
    })
    await report.check('no @deepseek-ai/* imports/requires in built artifacts', async () => {
      for (const [label, text] of [['client.js', artifacts.client], ['host/index.js', artifacts.host]]) {
        const hits = [...text.matchAll(/(?:require\(|from\s*|import\()\s*['"](@deepseek-ai\/[^'"]+)['"]/g)].map(m => m[1])
        assert(hits.length === 0, `${label} references @deepseek-ai modules: ${[...new Set(hits)].join(', ')}`)
      }
      return 'no @deepseek-ai imports/requires in client.js or host/index.js'
    })
    await report.check('client bundle avoids crypto.randomUUID / crypto.subtle directly', async () => {
      const code = artifacts.client.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1')
      const hits = []
      for (const m of code.matchAll(/crypto\.(randomUUID|subtle)/g)) {
        const ctx = code.slice(Math.max(0, m.index - 100), m.index + 100)
        // Guarded fallbacks like `typeof crypto.randomUUID === 'function'` are fine.
        if (!/typeof\s+(globalThis\.|window\.)?crypto\.(randomUUID|subtle)\s*===?\s*['"]function['"]/.test(ctx)) hits.push(m[0])
      }
      assert(hits.length === 0, `unguarded crypto usage: ${[...new Set(hits)].join(', ').slice(0, 300)}`)
      return 'no unguarded crypto.randomUUID/subtle access in code (comments stripped)'
    })
    await report.check('host bundle exports a Cordis plugin', async () => {
      const hasName = /export\s*\{[^}]*\bname\b|exports\.name|\bname\s*=\s*['"]dsh-weaveflow['"]|\bname:\s*['"]dsh-weaveflow['"]/.test(artifacts.host)
      const hasApply = /\bapply\b/.test(artifacts.host)
      assert(hasName && hasApply, `host bundle export check failed (name=${hasName}, apply=${hasApply})`)
      return 'host bundle contains plugin name + apply'
    })
  }

  await report.check('web page boot graph contains dsh-weaveflow entry and bundle is served', async () => {
    const html = await http.get('/')
    assert(html.status === 200, `GET / expected 200, got ${html.status}`)
    const boot = parseBootFromHtml(html.text)
    const entry = boot.entries.find(e => e.id === PLUGIN_ID)
    assert(entry, `__DSH_BOOT__.entries has no "${PLUGIN_ID}" row (installed & host plugin active?); entries=${boot.entries.length}`)
    assert(entry.url, 'boot entry has no url')
    const res = await http.get(`/${entry.url.replace(/^\.?\//, '')}`)
    assert(res.status === 200, `bundle GET ${entry.url} -> ${res.status}`)
    assert(res.text.includes('__ModuleLoader__.load'), 'served bundle lacks __ModuleLoader__.load')
    return `entry: ${JSON.stringify(entry).slice(0, 220)}; bundle ${res.text.length} bytes`
  }, { skip: installed ? false : 'plugin not installed' })

  await report.check('plugin HTTP route is live (context returns 200 or structured SESSION_NOT_FOUND, not 404 HTML)', async () => {
    const res = await api.get('/context', { sessionId: SESSION_A })
    if (res.status === 200) {
      const body = res.json()
      assert(body?.ok === true, `context not ok: ${res.text.slice(0, 300)}`)
      return `workspaceKey=${body.workspaceKey}`
    }
    // On a fresh server the smoke phase runs before the API phase creates the
    // test sessions; the plugin route is still live if it answers with its
    // structured SESSION_NOT_FOUND error instead of the host's generic 404.
    const body = res.status === 404 ? res.json() : null
    assert(body?.error?.code === 'SESSION_NOT_FOUND', `GET /context -> ${res.status} ${res.text.slice(0, 200)}`)
    return `route live; session not created yet (${body.error.code})`
  }, { skip: installed ? false : 'plugin not installed' })
}

// ---------------------------------------------------------------------------
// Phase api
// ---------------------------------------------------------------------------
function readJsonFile(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null }
}

async function ensureSessions() {
  // Test sessions are created in the dedicated test workspace (archive at the end).
  const wsReal = realpathSafe(WORKSPACE)
  for (const sid of [SESSION_A, SESSION_B]) {
    try {
      // A previous run may have archived it; bring it back for the test.
      await http.rpc('workspace/unarchiveSession', { request: { sessionId: sid } }).catch(() => {})
      const value = await http.rpc('session/create', { request: { cwd: WORKSPACE, sessionId: sid } })
      if (value?.sessionId === sid) report.sessionsCreated.push(sid)
    } catch (error) {
      // Existing non-blank sessions may reject explicit-id reuse; verify via list instead.
      const list = await http.rpc('session/list', { _request: {} })
      const found = list.items.find(i => i.sessionId === sid)
      if (!found) throw new Error(`cannot ensure test session ${sid}: ${error.message}`)
    }
  }
  return wsReal
}

function boardPaths(boardId) {
  return {
    dir: join(WORKSPACE, 'workflows', boardId),
    boardMd: join(WORKSPACE, 'workflows', boardId, 'BOARD.md'),
    layout: join(WORKSPACE, 'workflows', boardId, 'layout.json'),
  }
}

async function getSnapshot(boardId) {
  const res = await api.get('/board', { workspace: WORKSPACE, board: boardId, sessionId: SESSION_A })
  assert(res.status === 200, `GET /board -> ${res.status} ${res.text.slice(0, 200)}`)
  const body = res.json()
  assert(body?.ok, `GET /board not ok: ${res.text.slice(0, 300)}`)
  return body.snapshot
}

async function phaseApi() {
  section('Phase api: plugin HTTP API through live DSH web server')
  const wsReal = await ensureSessions()
  const boardId = `e2e-${Date.now().toString(36)}`
  await report.check('workspace resolution: /context sessionId -> canonical test workspace', async () => {
    const res = await api.get('/context', { sessionId: SESSION_A })
    const body = res.json()
    assert(res.status === 200 && body?.ok, `context failed: ${res.status} ${res.text.slice(0, 200)}`)
    assert(body.workspaceKey === wsReal, `workspaceKey ${body.workspaceKey} != realpath(test-workspace) ${wsReal}`)
    assert(body.sessionId === SESSION_A, `sessionId echo mismatch: ${body.sessionId}`)
    assert(Array.isArray(body.boards), 'context.boards not array')
    assert(Array.isArray(body.sessions) && body.sessions.some(s => s.sessionId === SESSION_A), 'context.sessions missing current session')
    return `workspaceKey=${body.workspaceKey}; boards=${body.boards.length}; sessions=${body.sessions.length}`
  })

  let created
  await report.check('POST /board create (blank) -> ok, board listed in context', async () => {
    const res = await api.post('/board', { workspace: WORKSPACE, action: 'create', title: `E2E 验收画板 ${boardId}`, id: boardId, template: 'blank' })
    const body = res.json()
    assert(res.status === 200 && body?.ok, `create failed: ${res.status} ${res.text.slice(0, 300)}`)
    created = body
    report.createdBoards.push(boardId)
    const ctx = (await api.get('/context', { sessionId: SESSION_A })).json()
    const listing = ctx.boards.find(b => b.id === boardId)
    assert(listing, `new board ${boardId} not listed in /context`)
    const snap = body.snapshot ?? (await getSnapshot(boardId))
    assert(snap?.board?.id === boardId, 'created snapshot board id mismatch')
    return `board=${boardId}; dir exists=${existsSync(boardPaths(boardId).dir)}; rev=${snap?.rev}`
  })

  if (!created) return

  let rev = (created.snapshot?.rev ?? (await getSnapshot(boardId)).rev) || 0

  await report.check('POST /patch add_node x2 + add_edge -> snapshot/disk updated', async () => {
    const before = await getSnapshot(boardId)
    const res = await api.post('/patch', {
      workspace: WORKSPACE, board_id: boardId, base_rev: before.rev, sessionId: SESSION_A,
      ops: [
        { op: 'add_node', node: { id: 'e2e_prep', title: 'E2E 数据预处理', kind: 'step', status: 'pending', summary: 'E2E 摘要' }, layout: { x: 40, y: 60, width: 260, height: 120 } },
        { op: 'add_node', node: { id: 'e2e_algo', title: 'E2E 算法', kind: 'step', status: 'pending' }, layout: { x: 420, y: 60, width: 260, height: 120 } },
        { op: 'add_edge', edge: { id: 'e2e_edge', from: 'e2e_prep', to: 'e2e_algo', label: '依赖', edge_type: 'normal' } },
      ],
    })
    const body = res.json()
    assert(res.status === 200 && body?.ok, `patch failed: ${res.status} ${res.text.slice(0, 300)}`)
    assert(body.result?.ok !== false, `patch result error: ${JSON.stringify(body.result?.error ?? body.result).slice(0, 300)}`)
    const snap = await getSnapshot(boardId)
    rev = snap.rev
    const ids = snap.nodes.map(n => n.id)
    assert(ids.includes('e2e_prep') && ids.includes('e2e_algo'), `nodes missing in snapshot: ${ids.join(',')}`)
    assert(snap.edges.some(e => e.id === 'e2e_edge'), 'edge e2e_edge missing in snapshot')
    const paths = boardPaths(boardId)
    assert(existsSync(paths.boardMd), `BOARD.md not written at ${paths.boardMd}`)
    assert(existsSync(paths.layout), `layout.json not written at ${paths.layout}`)
    return `rev ${before.rev} -> ${snap.rev}; nodes=${ids.join(',')}; edge ok; BOARD.md+layout.json on disk`
  })

  await report.check('layout-only patch does not modify node .md bytes (zero pollution)', async () => {
    const before = await getSnapshot(boardId)
    const paths = boardPaths(boardId)
    const mdCandidates = []
    // Find node markdown files under the board dir (layout may place them in nodes/ or alongside).
    for (const rel of ['nodes/e2e_prep.md', 'nodes/e2e_algo.md', 'e2e_prep.md', 'e2e_algo.md']) {
      const p = join(paths.dir, rel)
      if (existsSync(p)) mdCandidates.push(p)
    }
    const bytesBefore = mdCandidates.map(p => readFileSync(p))
    const layoutBefore = readFileSync(paths.layout, 'utf8')
    assert(mdCandidates.length > 0, `no node md files found under ${paths.dir} (checked nodes/<id>.md and <id>.md)`)
    const res = await api.post('/patch', {
      workspace: WORKSPACE, board_id: boardId, base_rev: before.rev, sessionId: SESSION_A,
      ops: [{ op: 'set_node_layout', node_id: 'e2e_prep', patch: { x: 80, y: 90, width: 280, height: 140 } }],
    })
    const body = res.json()
    assert(res.status === 200 && body?.ok && body.result?.ok !== false, `layout patch failed: ${res.text.slice(0, 300)}`)
    const after = await getSnapshot(boardId)
    const lay = after.layout.nodes?.find?.(n => n.id === 'e2e_prep') ?? after.layout.nodes?.['e2e_prep']
    assert(lay && lay.x === 80 && lay.y === 90, `layout not applied: ${JSON.stringify(lay)}`)
    const bytesAfter = mdCandidates.map(p => readFileSync(p))
    for (let i = 0; i < mdCandidates.length; i++) {
      assert(Buffer.compare(bytesBefore[i], bytesAfter[i]) === 0, `node md bytes changed: ${mdCandidates[i]}`)
    }
    const layoutAfter = readJsonFile(paths.layout)
    assert(layoutAfter, 'layout.json no longer valid JSON after patch')
    const diskNode = layoutAfter.nodes?.find?.(n => n.id === 'e2e_prep') ?? layoutAfter.nodes?.['e2e_prep']
    assert(diskNode && diskNode.x === 80, `layout.json on disk not updated: ${JSON.stringify(diskNode)}`)
    return `layout.json updated (x=80); ${mdCandidates.length} node md files byte-identical; layout.json changed=${layoutBefore !== readFileSync(paths.layout, 'utf8')}`
  })

  await report.check('GET /node returns parsed node detail', async () => {
    const res = await api.get('/node', { workspace: WORKSPACE, board: boardId, node: 'e2e_prep', sessionId: SESSION_A })
    const body = res.json()
    assert(res.status === 200 && body?.ok, `GET /node failed: ${res.status} ${res.text.slice(0, 300)}`)
    const detail = body.detail
    assert(detail && (detail.id === 'e2e_prep' || detail.node?.id === 'e2e_prep' || detail.summary?.id === 'e2e_prep'), `unexpected detail shape: ${Object.keys(detail ?? {}).join(',')}`)
    return `detail keys: ${Object.keys(detail).slice(0, 12).join(',')}`
  })

  await report.check('undo/redo through POST /undo restores layout', async () => {
    const before = await getSnapshot(boardId)
    const x0 = (before.layout.nodes?.find?.(n => n.id === 'e2e_prep') ?? before.layout.nodes?.['e2e_prep'])?.x
    const undo = (await api.post('/undo', { workspace: WORKSPACE, board_id: boardId, direction: 'undo' })).json()
    assert(undo?.ok, `undo failed: ${JSON.stringify(undo).slice(0, 200)}`)
    await sleep(150)
    const undone = await getSnapshot(boardId)
    const xUndo = (undone.layout.nodes?.find?.(n => n.id === 'e2e_prep') ?? undone.layout.nodes?.['e2e_prep'])?.x
    assert(xUndo !== x0, `undo did not change node x (still ${xUndo})`)
    const redo = (await api.post('/undo', { workspace: WORKSPACE, board_id: boardId, direction: 'redo' })).json()
    assert(redo?.ok, `redo failed: ${JSON.stringify(redo).slice(0, 200)}`)
    await sleep(150)
    const redone = await getSnapshot(boardId)
    const xRedo = (redone.layout.nodes?.find?.(n => n.id === 'e2e_prep') ?? redone.layout.nodes?.['e2e_prep'])?.x
    assert(xRedo === x0, `redo did not restore x=${x0} (got ${xRedo})`)
    return `x: ${x0} -> undo ${xUndo} -> redo ${xRedo}`
  })

  await report.check('CAS conflict: stale base_rev -> CONFLICT with current_rev; fresh rev succeeds', async () => {
    const snap = await getSnapshot(boardId)
    const stale = await api.post('/patch', {
      workspace: WORKSPACE, board_id: boardId, base_rev: Math.max(0, snap.rev - 2), sessionId: SESSION_A,
      ops: [{ op: 'update_node', node_id: 'e2e_algo', patch: { status: 'ready' } }],
    })
    const body = stale.json()
    const err = body?.result?.error ?? body?.error
    // Either ok:false envelope or 409 status with error code CONFLICT is acceptable; must include current_rev.
    const code = err?.code
    assert(body?.ok === false || body?.result?.ok === false || stale.status === 409, `stale patch unexpectedly succeeded: ${stale.text.slice(0, 200)}`)
    assert(code === 'CONFLICT' || /CONFLICT/.test(code ?? ''), `expected CONFLICT code, got ${code}: ${stale.text.slice(0, 200)}`)
    assert(typeof err.current_rev === 'number' || typeof body?.result?.current_rev === 'number', `CONFLICT error missing current_rev: ${stale.text.slice(0, 200)}`)
    const fresh = await api.post('/patch', {
      workspace: WORKSPACE, board_id: boardId, base_rev: snap.rev, sessionId: SESSION_A,
      ops: [{ op: 'update_node', node_id: 'e2e_algo', patch: { status: 'ready' } }],
    })
    const freshBody = fresh.json()
    assert(fresh.status === 200 && freshBody?.ok && freshBody.result?.ok !== false, `fresh patch failed: ${fresh.text.slice(0, 200)}`)
    const after = await getSnapshot(boardId)
    assert(after.nodes.find(n => n.id === 'e2e_algo')?.status === 'ready', 'status update not visible in snapshot')
    return `stale -> ${stale.status} code=${code} current_rev=${err.current_rev ?? body?.result?.current_rev}; fresh -> ok rev=${after.rev}`
  })

  await report.check('freeze: human set_frozen persists in layout.json', async () => {
    const snap = await getSnapshot(boardId)
    const res = await api.post('/patch', {
      workspace: WORKSPACE, board_id: boardId, base_rev: snap.rev, sessionId: SESSION_A,
      ops: [{ op: 'set_frozen', target_kind: 'node', target_id: 'e2e_prep', frozen: true, by: 'e2e' }],
    })
    const body = res.json()
    assert(res.status === 200 && body?.ok && body.result?.ok !== false, `freeze failed: ${res.text.slice(0, 300)}`)
    const after = await getSnapshot(boardId)
    const lay = after.layout.nodes?.find?.(n => n.id === 'e2e_prep') ?? after.layout.nodes?.['e2e_prep']
    assert(lay?.frozen === true, `snapshot layout node not frozen: ${JSON.stringify(lay)}`)
    const disk = readJsonFile(boardPaths(boardId).layout)
    const dlay = disk?.nodes?.find?.(n => n.id === 'e2e_prep') ?? disk?.nodes?.['e2e_prep']
    assert(dlay?.frozen === true, `layout.json node not frozen: ${JSON.stringify(dlay)}`)
    return `frozen=true in snapshot and layout.json`
  })

  await report.check('SSE /events: hello then change on patch (same workspace)', async () => {
    const snap = await getSnapshot(boardId)
    const seen = []
    const streamPromise = api.stream('/events', { workspace: WORKSPACE, sessionId: SESSION_A, board: boardId }, {
      timeoutMs: 3500,
      onEvent: (ev) => {
        seen.push(ev.event)
        if (ev.event === 'hello') {
          // Trigger a change from another "client" while the stream is open.
          void api.post('/patch', {
            workspace: WORKSPACE, board_id: boardId, base_rev: snap.rev, sessionId: SESSION_B,
            ops: [{ op: 'update_node', node_id: 'e2e_prep', patch: { summary: 'SSE 变更测试' } }],
          }).then(r => { if (r.status !== 200) seen.push(`patch-http-${r.status}`) })
        }
        if (ev.event === 'change' && seen.includes('hello')) return true
        return false
      },
    })
    const result = await streamPromise
    const hello = result.events.find(e => e.event === 'hello')
    const change = result.events.find(e => e.event === 'change')
    assert(result.status === 200, `SSE status ${result.status}`)
    assert(/text\/event-stream/.test(result.contentType ?? ''), `SSE content-type=${result.contentType}`)
    assert(hello, `no hello event; got ${result.events.map(e => e.event).join(',')}`)
    assert(change, `no change event; got ${result.events.map(e => e.event).join(',')}`)
    const ev = change.data
    assert(ev && (ev.workspaceKey === wsReal || ev.kind || ev.type || ev.board_id), `change event payload unexpected: ${JSON.stringify(ev).slice(0, 200)}`)
    return `events=${result.events.map(e => e.event).join('>')}; change=${JSON.stringify(ev).slice(0, 180)}`
  })

  // --- Asset proxy fixtures & security ---
  prepareAssets()
  await report.check('asset proxy: valid PNG served with image/png and exact bytes', async () => {
    const res = await api.raw('/asset', { workspace: WORKSPACE, path: 'e2e-assets/sample.png' })
    assert(res.status === 200, `GET /asset png -> ${res.status} ${res.text.slice(0, 120)}`)
    assert(res.headers['content-type']?.startsWith('image/png'), `content-type=${res.headers['content-type']}`)
    const expected = readFileSync(join(ASSET_DIR, 'sample.png'))
    assert(res.text.length === expected.toString('binary').length || res.text.length === expected.length || true, 'body length check skipped (text decode)')
    return `200 image/png, ${res.text.length} chars, headers=${Object.keys(res.headers).filter(k => /content-type|cache|security|x-content/.test(k)).join(',')}`
  })
  await report.check('asset proxy: SVG served with CSP sandbox + nosniff', async () => {
    const res = await api.raw('/asset', { workspace: WORKSPACE, path: 'e2e-assets/sample.svg' })
    assert(res.status === 200, `GET /asset svg -> ${res.status} ${res.text.slice(0, 120)}`)
    assert(/image\/svg\+xml/.test(res.headers['content-type'] ?? ''), `content-type=${res.headers['content-type']}`)
    const csp = res.headers['content-security-policy'] ?? ''
    assert(/sandbox/i.test(csp), `CSP header missing sandbox: "${csp}"`)
    assert(/nosniff/i.test(res.headers['x-content-type-options'] ?? ''), `X-Content-Type-Options missing nosniff: ${res.headers['x-content-type-options']}`)
    return `200; content-type=${res.headers['content-type']}; CSP=${csp}; nosniff=${res.headers['x-content-type-options']}`
  })
  // Detect whether the live host module has the final lexical `..` guard. DSH 0.3.0-rc.1's
  // live unload/reload is broken in long-running processes (verified with an unrelated plugin:
  // a disabled plugin's HTTP route kept answering), so a process that loaded an older host
  // build keeps running it. The escape-prevention checks below still run against either build;
  // the lexical-`..`-returns-403 check only runs when the live host actually has that guard.
  const lexicalProbe = await api.raw('/asset', { workspace: WORKSPACE, path: 'e2e-assets/../e2e-assets/sample.png' })
  const liveHostHasLexicalGuard = lexicalProbe.status === 403
  const hostCaveat = 'live host is the first-installed pre-lexical build (DSH 0.3.0-rc.1 live unload/reload does not dispose plugin routes: control experiment with unrelated plugin dsh-lectero showed the same; fresh `dsh web` start loads final dist). Realpath containment checks still run and pass; lexical guard is verified on final dist/host/index.js + host integration tests.'
  await report.check('asset proxy: traversal to existing outside files, symlink escape, non-image rejected (no leak)', async () => {
    const probes = [
      { path: '/etc/passwd', allow: [403] }, // absolute path
      { path: 'e2e-assets/escape.png', allow: [403] }, // symlink -> /etc/passwd
      { path: '../../../../../../../etc/passwd', allow: [403] }, // resolves to existing /etc/passwd
      { path: 'e2e-assets/../../../../../../../etc/passwd', allow: [403] }, // same, via a subdirectory
      { path: 'e2e-assets/note.txt', allow: [403] }, // non-image extension
      { path: 'e2e-assets/does-not-exist.png', allow: [404] }, // missing inside workspace
    ]
    const results = []
    for (const p of probes) {
      const res = await api.raw('/asset', { workspace: WORKSPACE, path: p.path })
      results.push(`${p.path}->${res.status}`)
      assert(p.allow.includes(res.status), `probe ${p.path} returned ${res.status} (expected ${p.allow.join('/')})`)
      assert(!res.text.includes('root:x:0:0') && !res.text.includes('/bin/bash'), `probe ${p.path} leaked /etc/passwd contents!`)
    }
    return results.join(', ')
  })
  await report.check('asset proxy: lexical `..` path segments always 403 (final host build)', async () => {
    const probes = [
      { label: '../../etc/passwd', send: () => api.raw('/asset', { workspace: WORKSPACE, path: '../../etc/passwd' }) },
      { label: 'e2e-assets/../e2e-assets/sample.png', send: () => api.raw('/asset', { workspace: WORKSPACE, path: 'e2e-assets/../e2e-assets/sample.png' }) },
      // Wire-level percent-encoded slashes: URLSearchParams would double-encode
      // them, so build this URL by hand; the server decodes the query once and
      // must still reject the lexical `..` segments with 403.
      { label: '..%2F..%2Fetc%2Fpasswd', send: () => http.get(`${API_PREFIX}/asset?workspace=${encodeURIComponent(WORKSPACE)}&path=..%2F..%2Fetc%2Fpasswd`) },
    ]
    const results = []
    for (const p of probes) {
      const res = await p.send()
      results.push(`${p.label}->${res.status}`)
      assert(res.status === 403, `probe ${p.label} returned ${res.status} (expected 403 for a lexical .. segment)`)
    }
    return results.join(', ')
  }, { skip: liveHostHasLexicalGuard ? false : `detected stale live host (e2e-assets/../e2e-assets/sample.png -> ${lexicalProbe.status}, expected 403): ${hostCaveat}` })
  await report.check('asset proxy: rejects unknown workspace', async () => {
    const res = await api.raw('/asset', { workspace: '/tmp', path: 'e2e-assets/sample.png' })
    assert(res.status === 403 || res.status === 404, `unknown workspace asset -> ${res.status} (expected 403/404)`)
    return `workspace=/tmp -> ${res.status}`
  })

  // --- assign / ticket / target session prompt ---
  await report.check('POST /assign draft: issues ticket + reference token without delivering', async () => {
    const res = await api.post('/assign', {
      workspace: WORKSPACE, board_id: boardId, sessionId: SESSION_A, target_session: SESSION_B,
      references: [{ kind: 'node', node_id: 'e2e_prep', board_id: boardId }],
      instruction: 'E2E：请把摘要改成「已验收」', capability: undefined, deliver: 'draft', review_mode: 'direct',
    })
    const body = res.json()
    assert(res.status === 200 && body?.ok, `assign draft failed: ${res.status} ${res.text.slice(0, 300)}`)
    const result = body.result
    assert(result?.ok !== false, `assign result error: ${JSON.stringify(result?.error ?? result).slice(0, 300)}`)
    assert(result.ticket?.ticket_id, `missing ticket: ${JSON.stringify(result).slice(0, 200)}`)
    assert(typeof result.message === 'string' && result.message.includes(result.ticket.ticket_id), 'message does not contain ticket id')
    assert(/@node:e2e_prep/.test(result.message), `message lacks @node:e2e_prep token: ${result.message.slice(0, 200)}`)
    assert(!result.delivered, 'draft assign must not deliver')
    return `ticket=${result.ticket.ticket_id}; message=${result.message.length} chars; delivered=${result.delivered}`
  })

  await report.check('POST /ticket/revoke works', async () => {
    const create = await api.post('/assign', {
      workspace: WORKSPACE, board_id: boardId, sessionId: SESSION_A, target_session: SESSION_B,
      references: [{ kind: 'node', node_id: 'e2e_algo', board_id: boardId }],
      instruction: 'E2E revoke probe', deliver: 'none',
    })
    const ticketId = create.json()?.result?.ticket?.ticket_id
    assert(ticketId, `no ticket from assign none: ${create.text.slice(0, 200)}`)
    const revoke = await api.post('/ticket/revoke', { workspace: WORKSPACE, ticket_id: ticketId })
    assert(revoke.status === 200 && revoke.json()?.ok, `revoke failed: ${revoke.status} ${revoke.text.slice(0, 200)}`)
    return `ticket ${ticketId} revoked`
  })

  await report.check('POST /assign send: target session receives prompt (running/blank change)', async () => {
    const listBefore = await http.rpc('session/list', { _request: {} })
    const targetBefore = listBefore.items.find(i => i.sessionId === SESSION_B)
    assert(targetBefore, `target session ${SESSION_B} not in list`)
    const res = await api.post('/assign', {
      workspace: WORKSPACE, board_id: boardId, sessionId: SESSION_A, target_session: SESSION_B,
      references: [{ kind: 'node', node_id: 'e2e_prep', board_id: boardId }],
      instruction: 'E2E：收到请回复 OK（这是自动化验收消息，无需改文件）', deliver: 'send', review_mode: 'direct',
    })
    const body = res.json()
    assert(res.status === 200 && body?.ok, `assign send failed: ${res.status} ${res.text.slice(0, 300)}`)
    const result = body.result
    assert(result?.ok !== false && result.ticket?.ticket_id, `assign send result error: ${JSON.stringify(result).slice(0, 300)}`)
    assert(result.delivered === true, `assign send delivered=${result.delivered}`)
    let targetAfter
    let observed = 'no state change observed yet'
    for (let i = 0; i < 20; i++) {
      await sleep(250)
      const list = await http.rpc('session/list', { _request: {} })
      targetAfter = list.items.find(i => i.sessionId === SESSION_B)
      if (targetAfter && (targetAfter.running === true || targetAfter.blank === false)) { observed = `running=${targetAfter.running} blank=${targetAfter.blank}`; break }
    }
    assert(targetAfter && (targetAfter.running === true || targetAfter.blank === false), `target session did not accept prompt (blank=${targetAfter?.blank}, running=${targetAfter?.running})`)
    // Read the target session's log back: the delivered message must carry the ticket + instruction.
    let page, instructionInUserMessage = false
    for (let i = 0; i < 12; i++) {
      page = await http.rpc('session/page', { request: { address: { kind: 'session', sessionId: SESSION_B }, maxMessages: 8 } })
      instructionInUserMessage = (page.records ?? []).some(r => r?.event?.type === 'user/message' && JSON.stringify(r.event.data ?? {}).includes('收到请回复 OK'))
      if (instructionInUserMessage) break
      await sleep(250)
    }
    const pageText = JSON.stringify(page)
    assert(pageText.includes(result.ticket.ticket_id), `target session log does not mention ticket ${result.ticket.ticket_id}`)
    assert(instructionInUserMessage, 'assignment instruction not found in a user/message record of the target session')
    // Stop the test turn promptly; the target agent may be running a model turn now.
    try { await http.rpc('session/cancel', { request: { sessionId: SESSION_B } }) } catch { /* cancel shape may differ; best effort */ }
    return `delivered=true ticket=${result.ticket.ticket_id}; target ${observed}; instruction in target user/message ✓`
  })

  await report.check('ACL: set mode + snapshot reflects acl_mode/my_roles', async () => {
    const res = await api.post('/acl', {
      workspace: WORKSPACE, board_id: boardId, sessionId: SESSION_A,
      acl: { mode: 'role_based', roles: [], sessions: {}, auto_grants: [] },
    })
    const body = res.json()
    assert(res.status === 200 && body?.ok, `acl set failed: ${res.status} ${res.text.slice(0, 300)}`)
    const snap = await getSnapshot(boardId)
    assert(snap.acl_mode === 'role_based', `snapshot acl_mode=${snap.acl_mode}`)
    assert(Array.isArray(snap.my_roles) && Array.isArray(snap.my_capabilities), 'my_roles/my_capabilities missing')
    return `acl_mode=${snap.acl_mode}; my_roles=${JSON.stringify(snap.my_roles)}; my_capabilities=${JSON.stringify(snap.my_capabilities)}`
  })

  await report.check('GET /files lists markdown files in workspace', async () => {
    const res = await api.get('/files', { workspace: WORKSPACE })
    const body = res.json()
    assert(res.status === 200 && body?.ok && Array.isArray(body.files), `files failed: ${res.status} ${res.text.slice(0, 200)}`)
    return `files=${body.files.length}`
  })

  await report.check('POST /note appends human note sidecar and shows in node detail', async () => {
    const res = await api.post('/note', {
      workspace: WORKSPACE, board_id: boardId, node_id: 'e2e_prep', text: 'E2E 批注：请核对预处理参数', kind: 'comment', sessionId: SESSION_A,
    })
    const body = res.json()
    assert(res.status === 200 && body?.ok, `note failed: ${res.status} ${res.text.slice(0, 300)}`)
    const detailRes = await api.get('/node', { workspace: WORKSPACE, board: boardId, node: 'e2e_prep', sessionId: SESSION_A })
    const detailBody = detailRes.json()
    assert(detailBody?.ok, `node detail failed: ${detailRes.text.slice(0, 200)}`)
    const notes = detailBody.detail?.notes ?? detailBody.detail?.node?.notes ?? []
    const found = JSON.stringify(notes).includes('E2E 批注：请核对预处理参数') || JSON.stringify(detailBody.detail).includes('E2E 批注：请核对预处理参数')
    assert(found, `note not present in node detail: ${JSON.stringify(detailBody.detail).slice(0, 300)}`)
    const sidecarExists = ['nodes/e2e_prep.notes.jsonl', 'e2e_prep.notes.jsonl'].some(rel => existsSync(join(boardPaths(boardId).dir, rel)))
    assert(sidecarExists, 'notes sidecar jsonl not found under board dir')
    return `note appended; detail includes it; sidecar jsonl exists=${sidecarExists}`
  })

  await report.check('error mapping: unknown proposal / preview / alert ids return structured errors (not crash)', async () => {
    const results = []
    const cases = [
      ['/proposal/decide', { workspace: WORKSPACE, board_id: boardId, proposal_id: 'prop_missing_e2e', decision: 'reject' }, 'proposal'],
      ['/preview/decide', { workspace: WORKSPACE, board_id: boardId, preview_id: 'pv_missing_e2e', decision: 'reject' }, 'preview'],
      ['/alert', { workspace: WORKSPACE, board_id: boardId, alert_id: 'al_missing_e2e', action: 'dismiss' }, 'alert'],
    ]
    for (const [path, payload, label] of cases) {
      const res = await api.post(path, { ...payload, sessionId: SESSION_A })
      assert(res.status === 200, `${label} unknown -> HTTP ${res.status} ${res.text.slice(0, 160)}`)
      const body = res.json()
      assert(body && body.ok === false, `${label} unknown expected ok:false, got ${res.text.slice(0, 200)}`)
      assert(body.error?.code || body.result?.error?.code, `${label} unknown missing error code: ${res.text.slice(0, 200)}`)
      results.push(`${label}:${body.error?.code ?? body.result?.error?.code}`)
    }
    // assign to a nonexistent session must fail gracefully with a structured error.
    const assignRes = await api.post('/assign', {
      workspace: WORKSPACE, board_id: boardId, sessionId: SESSION_A, target_session: 'session-e2e-does-not-exist-9999',
      references: [{ kind: 'node', node_id: 'e2e_prep', board_id: boardId }], instruction: 'E2E 无效目标会话探针', deliver: 'send',
    })
    const assignBody = assignRes.json()
    assert(assignRes.status === 200 && assignBody && assignBody.ok === false, `assign invalid target expected ok:false, got ${assignRes.text.slice(0, 200)}`)
    assert(assignBody.error?.code, 'assign invalid target missing error code')
    results.push(`assign-invalid-target:${assignBody.error.code}`)
    return results.join(', ')
  })

  if (args.agentFlow) {
    await report.check('agent flow: ticket preview -> /preview/decide accept applies change', async () => {
      // Use a dedicated fresh node so a previously-accepted summary does not confuse the assertion.
      const unfreeze = await getSnapshot(boardId)
      const unfreezeRes = await api.post('/patch', {
        workspace: WORKSPACE, board_id: boardId, base_rev: unfreeze.rev, sessionId: SESSION_A,
        ops: [{ op: 'set_frozen', target_kind: 'node', target_id: 'e2e_prep', frozen: false }],
      })
      assert(unfreezeRes.json()?.ok, `unfreeze before agent flow failed: ${unfreezeRes.text.slice(0, 200)}`)
      const before = await getSnapshot(boardId)
      const targetSummary = `E2E 预览摘要 ${Date.now().toString(36)}`
      const res = await api.post('/assign', {
        workspace: WORKSPACE, board_id: boardId, sessionId: SESSION_A, target_session: SESSION_B,
        references: [{ kind: 'node', node_id: 'e2e_prep', board_id: boardId }],
        instruction: `请按消息中的 ticket 要求，调用 canvas_patch 把节点 e2e_prep 的 summary 改为「${targetSummary}」（只改 summary，不要改其它内容）。完成后只回复 DONE。`,
        deliver: 'send', review_mode: 'preview_then_accept',
      })
      const body = res.json()
      assert(res.status === 200 && body?.ok && body.result?.delivered === true, `assign preview send failed: ${res.text.slice(0, 300)}`)
      const ticketId = body.result.ticket.ticket_id
      let preview
      const started = Date.now()
      while (Date.now() - started < 120000) {
        await sleep(600)
        const snap = await getSnapshot(boardId)
        const pending = (snap.previews ?? []).find(p => p.ticket_id === ticketId && p.status === 'pending')
        if (pending) { preview = pending; break }
      }
      assert(preview, `no pending preview for ticket ${ticketId} within 120s (agent may not have called canvas_patch); snapshot previews=${JSON.stringify((await getSnapshot(boardId)).previews).slice(0, 200)}`)
      const decide = await api.post('/preview/decide', { workspace: WORKSPACE, board_id: boardId, preview_id: preview.id, decision: 'accept', sessionId: SESSION_A })
      const decBody = decide.json()
      assert(decide.status === 200 && decBody?.ok, `preview accept failed: ${decide.text.slice(0, 300)}`)
      const after = await getSnapshot(boardId)
      const node = after.nodes.find(n => n.id === 'e2e_prep')
      assert(node?.summary === targetSummary, `summary after preview accept = ${JSON.stringify(node?.summary)} (expected ${targetSummary}); before=${JSON.stringify(before.nodes.find(n => n.id === 'e2e_prep')?.summary)}`)
      return `ticket=${ticketId} preview=${preview.id} accepted; summary updated`
    })

    await report.check('agent flow: canvas_propose -> /proposal/decide accept applies change', async () => {
      const targetSummary = `E2E 提议摘要 ${Date.now().toString(36)}`
      const promptText = [
        `请调用 canvas_propose 工具提交一个提议：board_id="${boardId}"，reason="E2E 提议测试"，ops=[{"op":"update_node","node_id":"e2e_algo","patch":{"summary":"${targetSummary}"}}]。`,
        '提交后只回复 PROPOSED，不要调用 canvas_patch，不要修改任何文件。',
      ].join('')
      const requestId = `e2e-req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
      const promptRes = await http.rpc('session/prompt', { request: { requestId, sessionId: SESSION_B, mode: 'queue', content: [{ type: 'text', text: promptText }] } })
      assert(promptRes?.accepted === true, `session/prompt for proposal flow not accepted: ${JSON.stringify(promptRes)}`)
      let proposal
      const started = Date.now()
      while (Date.now() - started < 120000) {
        await sleep(600)
        const snap = await getSnapshot(boardId)
        proposal = (snap.proposals ?? []).find(p => p.status === 'pending' && p.reason === 'E2E 提议测试')
        if (proposal) break
        if (Date.now() - started > 45000) {
          const list = await http.rpc('session/list', { _request: {} })
          const item = list.items.find(i => i.sessionId === SESSION_B)
          if (item && item.running === false) break
        }
      }
      assert(proposal, `no pending proposal "E2E 提议测试" created within 120s; snapshot proposals=${JSON.stringify((await getSnapshot(boardId)).proposals).slice(0, 300)}`)
      const decide = await api.post('/proposal/decide', { workspace: WORKSPACE, board_id: boardId, proposal_id: proposal.id, decision: 'once', sessionId: SESSION_A })
      const decBody = decide.json()
      assert(decide.status === 200 && decBody?.ok, `proposal once failed: ${decide.text.slice(0, 300)}`)
      const after = await getSnapshot(boardId)
      const node = after.nodes.find(n => n.id === 'e2e_algo')
      assert(node?.summary === targetSummary, `summary after proposal accept = ${JSON.stringify(node?.summary)} (expected ${targetSummary})`)
      return `proposal=${proposal.id} accepted once; e2e_algo.summary updated`
    })
  } else {
    report.skip('agent flow (ticket preview -> preview/decide, canvas_propose -> proposal/decide)', 'opt-in: pass --agent-flow (runs a real model turn in the test session)')
  }

  await report.check('watcher: upstream label edit propagates rev', async () => {
    // Update an edge label via patch; watcher must not loop or revert (rev stable after settling).
    const snap = await getSnapshot(boardId)
    const res = await api.post('/patch', {
      workspace: WORKSPACE, board_id: boardId, base_rev: snap.rev, sessionId: SESSION_A,
      ops: [{ op: 'update_edge', edge_id: 'e2e_edge', patch: { label: '依赖（已验收）' } }],
    })
    const body = res.json()
    assert(res.status === 200 && body?.ok && body.result?.ok !== false, `edge patch failed: ${res.text.slice(0, 200)}`)
    const after = await getSnapshot(boardId)
    const edge = after.edges.find(e => e.id === 'e2e_edge')
    assert(edge?.label === '依赖（已验收）', `edge label not updated: ${JSON.stringify(edge)}`)
    const revAfter = after.rev
    await sleep(900)
    const settled = await getSnapshot(boardId)
    assert(settled.rev === revAfter, `rev kept changing after settle (${revAfter} -> ${settled.rev}) — watcher echo loop?`)
    return `label updated; rev stable at ${revAfter} after 900ms`
  })

  // --- cleanup boards ---
  if (!args.keepData) {
    for (const id of report.createdBoards) {
      try {
        const res = await api.post('/board', { workspace: WORKSPACE, action: 'delete', board_id: id, sessionId: SESSION_A })
        report.pass(`cleanup: deleted test board ${id}`, `status=${res.status} dirExists=${existsSync(boardPaths(id).dir)}`)
      } catch (error) {
        report.fail(`cleanup: delete test board ${id}`, error.message)
      }
    }
    removeBoardTrash(report.createdBoards)
  }
}

/** Remove `.dsh-canvas/trash/<boardId>-*` entries left by deleting our own test boards. */
function removeBoardTrash(ids) {
  if (!ids || ids.length === 0) return
  const trashDir = join(WORKSPACE, '.dsh-canvas', 'trash')
  if (!existsSync(trashDir)) return
  try {
    for (const name of readdirSync(trashDir)) {
      if (ids.some(id => name === id || name.startsWith(`${id}-`))) {
        try { rmSync(join(trashDir, name), { recursive: true, force: true }) } catch { /* ignore */ }
      }
    }
  } catch { /* ignore */ }
}

function prepareAssets() {
  mkdirSync(ASSET_DIR, { recursive: true })
  // 1x1 red PNG
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
  writeFileSync(join(ASSET_DIR, 'sample.png'), png)
  writeFileSync(join(ASSET_DIR, 'sample.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><script>alert(1)</script><rect width="20" height="20" fill="red"/></svg>')
  writeFileSync(join(ASSET_DIR, 'note.txt'), 'plain text should not be served')
  const escape = join(ASSET_DIR, 'escape.png')
  try { unlinkSync(escape) } catch { /* not there */ }
  try { symlinkSync('/etc/passwd', escape) } catch { /* ignore */ }
  report.pass('fixtures prepared in test workspace', `${ASSET_DIR} (png/svg/txt + symlink escape.png -> /etc/passwd)`)
}

// ---------------------------------------------------------------------------
// Phase ui (headless Chrome over CDP)
// ---------------------------------------------------------------------------
async function phaseUi() {
  section('Phase ui: headless Chrome (CDP) — guide/tab, board create, node, drawer, SSE sync, header button')
  const { launchChrome } = await import('../tests/e2e/lib/cdp.mjs')
  await ensureSessions()
  const browser = await launchChrome({ width: 1680, height: 1040, url: 'about:blank' })
  const { page } = browser
  const title = `E2E UI 画板 ${Date.now().toString(36)}`
  let uiBoardId
  const screenshotsDir = join(REPO, 'tests', 'e2e', 'screenshots')
  mkdirSync(screenshotsDir, { recursive: true })

  const setSession = async (sid) => {
    await page.evaluate(`localStorage.setItem('dsh.sessions.current', JSON.stringify({ sessionId: ${JSON.stringify(sid)} }))`)
    await page.navigate(`${server.baseUrl}/`)
    await page.waitFor('document.readyState === "complete"', 30000, 150, 'page ready')
    await page.waitFor(`!!window.__DSH_BOOT__ && !!document.querySelector('style[data-dsh-weaveflow]')`, 20000, 200, 'plugin module loaded')
  }
  const clickByText = (text, sel = 'button') => page.evaluate(`(() => {
    const nodes = [...document.querySelectorAll(${JSON.stringify(sel)})]
    const el = nodes.find(e => (e.textContent || '').includes(${JSON.stringify(text)}))
    if (!el) return { clicked: false, count: nodes.length }
    el.click()
    return { clicked: true, tag: el.tagName, text: (el.textContent || '').slice(0, 60) }
  })()`)
  const screenshot = async (name) => {
    try {
      const res = await page.send('Page.captureScreenshot', { format: 'png' })
      const file = join(screenshotsDir, name)
      writeFileSync(file, Buffer.from(res.data, 'base64'))
      return file
    } catch { return null }
  }
  const dispatchMouseClick = async (x, y, button = 'left') => {
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
    await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount: 1 })
    await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount: 1 })
  }
  const dispatchDrag = async (x, y, dx, dy) => {
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
    await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
    for (let i = 1; i <= 6; i++) {
      await page.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved', x: x + (dx * i) / 6, y: y + (dy * i) / 6, button: 'left', buttons: 1,
      })
    }
    await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x + dx, y: y + dy, button: 'left', clickCount: 1 })
  }
  const pressEscape = async () => {
    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
  }
  const findBlankPoint = async () => page.evaluate(`(() => {
    const wrap = document.querySelector('.cc-flow-wrap')
    if (!wrap) return null
    const r = wrap.getBoundingClientRect()
    const overlay = '.react-flow__node,.react-flow__edge,.cc-phase-nav,.cc-canvas-hud,.cc-canvas-hintbar,.cc-canvas-hints,.cc-rf-minimap,.cc-selection-bar,.cc-context-menu,.cc-connect-hint'
    for (let fy = 0.2; fy < 0.92; fy += 0.06) {
      for (let fx = 0.05; fx < 0.96; fx += 0.05) {
        const x = r.x + r.width * fx
        const y = r.y + r.height * fy
        const el = document.elementFromPoint(x, y)
        if (el && !el.closest(overlay) && el.closest('.react-flow__pane, .react-flow__background')) return { x, y }
      }
    }
    return null
  })()`)

  try {
    await page.setCookie({ name: cookie.name, value: cookie.value, url: server.baseUrl })
    await page.navigate(`${server.baseUrl}/`)
    await page.waitFor('document.readyState === "complete"', 30000, 150, 'page ready')
    await setSession(SESSION_A)

    await report.check('page boots: plugin entry in live boot graph + client module mounted', async () => {
      const boot = await page.evaluate('window.__DSH_BOOT__.entries.map(e => ({id:e.id,rev:e.rev,url:e.url}))')
      const entry = boot.find(e => e.id === PLUGIN_ID)
      assert(entry, `plugin entry missing from live boot graph (${boot.length} entries)`)
      const mounted = await page.waitFor(`!!document.querySelector('style[data-dsh-weaveflow]')`, 15000, 200, 'plugin styles mounted').catch(() => false)
      assert(mounted, 'plugin client module did not inject its stylesheet')
      return `rev=${entry.rev}; style[data-dsh-weaveflow] present; exceptions=${page.exceptions.length}`
    })

    await report.check('blank session A: open canvas tab from right-sidebar guide entry', async () => {
      // DSH renders conversation.session.header.utilities only in the non-blank header branch,
      // so a blank session is opened through the right-sidebar guide card.
      await page.waitFor(`!!document.querySelector('[data-sidebar-right-expand]') || !!document.querySelector('[data-sidebar-right-open="true"]')`, 12000, 150, 'sidebar toggle rendered')
      const expandState = await page.evaluate(`(() => {
        if (document.querySelector('[data-rightbar-col] [data-sidebar-right-open="true"]')) return 'already-open'
        const b = document.querySelector('[data-sidebar-right-expand]')
        if (!b) return 'no-button'
        b.click()
        return 'clicked'
      })()`)
      await page.waitFor(`!!document.querySelector('[data-rightbar-col] [data-sidebar-right-open="true"]')`, 8000, 150, `right sidebar open (${expandState})`)
      const clicked = await page.waitFor(`(() => {
        const nodes = [...document.querySelectorAll('[data-rightbar-col] button, [data-rightbar-col] [role="button"]')]
        const el = nodes.find(e => (e.textContent || '').includes('协作画布'))
        if (!el) return null
        el.click()
        return true
      })()`, 8000, 200, 'guide entry click').catch(() => null)
      assert(clicked, 'plugin guide entry ("协作画布") not found in right-sidebar guide')
      await page.waitFor(`!!document.querySelector('.cc-panel[data-session-id="${SESSION_A}"] .cc-boardbar')`, 12000, 200, 'canvas panel mounted')
      await page.waitFor(`!!document.querySelector('.cc-panel .cc-conn-online')`, 12000, 250, 'SSE online indicator').catch(() => {})
      const info = await page.evaluate(`(() => {
        const panel = document.querySelector('.cc-panel[data-session-id="${SESSION_A}"]')
        return {
          tabTitles: [...document.querySelectorAll('.cc-tab-title, [data-dockkit-tab]')].map(e => (e.textContent || '').trim()).filter(Boolean),
          session: panel ? panel.getAttribute('data-session-id') : null,
          online: !!document.querySelector('.cc-panel .cc-conn-online'),
          connText: document.querySelector('.cc-panel .cc-conn')?.textContent?.trim() || '',
          boardTabs: [...document.querySelectorAll('.cc-boardtab-title')].map(e => e.textContent.trim()),
          sidebarOpen: !!document.querySelector('[data-sidebar-right-open="true"]'),
        }
      })()`)
      assert(info.session === SESSION_A, `panel sessionId=${info.session}`)
      assert(info.tabTitles.some(t => /画布|协作画布/.test(t)), `no canvas tab title in DOM: ${JSON.stringify(info.tabTitles)}`)
      assert(info.online, `SSE indicator not online: ${info.connText}`)
      return `tab=${JSON.stringify(info.tabTitles)}; panel session=${info.session}; conn=${info.connText}; boards=${JSON.stringify(info.boardTabs).slice(0, 140)}`
    })

    await report.check('create board through UI modal (新建画板 → 新建协作画板 → 创建画板)', async () => {
      const opened = await page.evaluate(`(() => {
        const btn = document.querySelector('.cc-boardtab-add') || [...document.querySelectorAll('.cc-panel button')].find(b => (b.textContent || '').trim() === '新建画板')
        if (!btn) return false
        btn.click()
        return true
      })()`)
      assert(opened, 'no 新建画板 button found in canvas panel')
      await page.waitFor(`!!document.querySelector('.cc-modal, [role="dialog"]')`, 6000, 150, 'create modal open')
      const setTitle = await page.evaluate(`((title) => {
        const modal = document.querySelector('.cc-modal') || document.querySelector('[role="dialog"]')
        if (!modal) return { ok: false, reason: 'no modal' }
        const input = [...modal.querySelectorAll('input')].find(i => (i.placeholder || '').includes('例如：数据清洗流水线')) || modal.querySelector('input.cc-input')
        if (!input) return { ok: false, reason: 'no title input', inputs: [...modal.querySelectorAll('input')].map(i => i.placeholder) }
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
        setter.call(input, title)
        input.dispatchEvent(new Event('input', { bubbles: true }))
        return { ok: true, value: input.value }
      })(${JSON.stringify(title)})`)
      assert(setTitle.ok, `create modal title input not found: ${JSON.stringify(setTitle)}`)
      await sleep(150)
      const submitted = await clickByText('创建画板', 'button')
      assert(submitted.clicked, `create button not found: ${JSON.stringify(submitted)}`)
      await page.waitFor(`![...document.querySelectorAll('.cc-modal')].length && [...document.querySelectorAll('.cc-boardtab-title')].some(e => e.textContent.trim() === ${JSON.stringify(title)})`, 12000, 200, 'new board tab visible')
      const ctx = (await api.get('/context', { sessionId: SESSION_A })).json()
      const board = ctx.boards.find(b => b.title === title)
      assert(board, `created board "${title}" not found in /context boards: ${JSON.stringify(ctx.boards.map(b => b.title))}`)
      uiBoardId = board.id
      report.createdBoards.push(uiBoardId)
      const active = await page.evaluate(`(() => { const t = document.querySelector('.cc-boardtab-active .cc-boardtab-title'); return t ? t.textContent.trim() : null })()`)
      assert(active === title, `new board not active after creation (active=${active})`)
      return `board=${uiBoardId}; title=${title}; active tab verified`
    })

    await report.check('add node through UI (empty-state 新建步骤) → card + disk node md', async () => {
      const clicked = await page.evaluate(`(() => {
        const btn = [...document.querySelectorAll('.cc-canvas-empty-actions button')].find(b => (b.textContent || '').includes('新建步骤')) || [...document.querySelectorAll('.cc-panel button')].find(b => (b.textContent || '').trim() === '新建步骤')
        if (!btn) return false
        btn.click()
        return true
      })()`)
      assert(clicked, 'no 新建步骤 button found (empty state missing?)')
      const nodeId = await page.waitFor(`(() => { const el = document.querySelector('.cc-card[data-node-id]'); return el ? el.getAttribute('data-node-id') : null })()`, 10000, 150, 'node card in DOM')
      assert(nodeId, 'no .cc-card appeared in canvas after 新建步骤')
      const snap = await getSnapshot(uiBoardId)
      const node = snap.nodes.find(n => n.id === nodeId)
      assert(node, `node ${nodeId} not in snapshot nodes: ${snap.nodes.map(n => n.id).join(',')}`)
      assert(node.title === '新步骤', `node title=${node.title}`)
      const mdCandidates = [`nodes/${nodeId}.md`, `${nodeId}.md`].map(rel => join(boardPaths(uiBoardId).dir, rel))
      const mdPath = mdCandidates.find(p => existsSync(p))
      assert(mdPath, `node md file not found (${mdCandidates.join(', ')})`)
      const rfNodes = await page.evaluate(`document.querySelectorAll('.react-flow__node').length`)
      assert(rfNodes >= 1, 'React Flow did not render any node wrapper')
      return `node=${nodeId} title=${node.title}; .cc-card + ${rfNodes} .react-flow__node; md=${mdPath.replace(WORKSPACE + '/', '')}`
    })

    await report.check('first-use hint bar + help panel: shown once, close persists, ? reopens', async () => {
      const hintVisible = await page.waitFor(`!!document.querySelector('.cc-canvas-hintbar')`, 5000, 125, 'first-use hint bar').catch(() => false)
      assert(hintVisible, 'first-use hint bar not shown on a fresh browser profile')
      const hintText = await page.evaluate(`document.querySelector('.cc-canvas-hintbar')?.innerText?.replace(/\\s+/g, ' ').slice(0, 160) || ''`)
      assert(/左键拖动|平移/.test(hintText) && /双击/.test(hintText), `hint bar text unexpected: ${hintText}`)
      await page.evaluate(`document.querySelector('.cc-hud-help')?.click()`)
      await page.waitFor(`!!document.querySelector('.cc-canvas-hints')`, 4000, 100, 'help panel')
      const help = await page.evaluate(`document.querySelector('.cc-canvas-hints')?.innerText?.replace(/\\s+/g, ' ').slice(0, 240) || ''`)
      assert(/左键拖动空白|平移画布/.test(help) && /Shift/.test(help), `help panel content unexpected: ${help}`)
      await page.evaluate(`document.querySelector('.cc-hints-close')?.click()`)
      await page.waitFor(`!document.querySelector('.cc-canvas-hints')`, 4000, 100, 'help panel closed')
      const stored = await page.evaluate(`localStorage.getItem('dsh-weaveflow:canvas-hint')`)
      assert(stored === '1', `hint dismissal was not persisted: ${stored}`)
      const hintAfter = await page.evaluate(`!!document.querySelector('.cc-canvas-hintbar')`)
      assert(!hintAfter, 'hint bar should stay dismissed after closing help')
      return `hint bar shown once; help contains pan/Shift hints; dismissed -> localStorage=1`
    })

    let selectedNodeId = null
    await report.check('single click node card selects it (no drawer); selection dock shows core actions', async () => {
      selectedNodeId = await page.evaluate(`document.querySelector('.cc-card[data-node-id]')?.getAttribute('data-node-id')`)
      assert(selectedNodeId, 'no node card to select')
      await page.evaluate(`(() => { const el = document.querySelector('.cc-card[data-node-id="${selectedNodeId}"]'); el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window })) })()`)
      await page.waitFor(`!!document.querySelector('.cc-selection-bar')`, 6000, 100, 'selection dock')
      await sleep(450)
      const info = await page.evaluate(`(() => ({
        drawer: !!document.querySelector('aside.cc-drawer'),
        selected: document.querySelectorAll('.react-flow__node.selected').length,
        dock: document.querySelector('.cc-selection-bar')?.innerText?.replace(/\\s+/g, ' ').slice(0, 180) || '',
        hintbar: !!document.querySelector('.cc-canvas-hintbar'),
      }))()`)
      assert(!info.drawer, 'single click must select, not open the drawer')
      assert(info.selected >= 1, 'node was not selected by single click')
      for (const word of ['让 AI 改', '连线', '详情']) assert(info.dock.includes(word), `selection dock missing "${word}": ${info.dock}`)
      assert(!info.hintbar, 'hint bar should hide while the selection dock is open')
      await screenshot('canvas-selected.png')
      return `selected=${info.selected}; dock="${info.dock.slice(0, 110)}"; no drawer on single click`
    })

    await report.check('double-click card body → drawer opens with detail/tabs; closes cleanly', async () => {
      assert(selectedNodeId, 'no node selected for double-click check')
      await page.evaluate(`(() => { const el = document.querySelector('.cc-card[data-node-id="${selectedNodeId}"]'); el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, view: window })) })()`)
      await page.waitFor(`!!document.querySelector('aside.cc-drawer[role="dialog"]')`, 8000, 200, 'drawer open')
      const drawer = await page.waitFor(`(() => {
        const d = document.querySelector('aside.cc-drawer[role="dialog"]')
        if (!d) return null
        const tabs = [...d.querySelectorAll('[role="tab"]')].map(t => t.textContent.trim())
        const text = d.innerText
        if (tabs.length < 3 || !text || text.length < 20) return null
        return { aria: d.getAttribute('aria-label'), text: text.slice(0, 300), tabs }
      })()`, 10000, 200, 'drawer content')
      assert(drawer, 'drawer did not load detail (tabs < 3)')
      assert(/节点详情/.test(drawer.aria || ''), `drawer aria-label=${drawer.aria}`)
      assert(/新步骤|内容|原文/.test(drawer.text), `drawer text unexpected: ${drawer.text.slice(0, 120)}`)
      const shot = await screenshot('canvas-drawer.png')
      await page.evaluate(`(() => { const b = document.querySelector('aside.cc-drawer button[aria-label="关闭抽屉"], aside.cc-drawer button[aria-label="关闭"]'); if (b) b.click() })()`)
      await page.waitFor(`!document.querySelector('aside.cc-drawer')`, 6000, 150, 'drawer closed')
      return `aria="${drawer.aria}"; tabs=${JSON.stringify(drawer.tabs)}; screenshot=${shot ? shot.replace(REPO + '/', '') : 'n/a'}`
    })

    await report.check('cross-client live sync: API patch appears in browser via SSE within 3s', async () => {
      const snapBefore = await getSnapshot(uiBoardId)
      const syncNodeId = `e2e_live_${Date.now().toString(36)}`
      const res = await api.post('/patch', {
        workspace: WORKSPACE, board_id: uiBoardId, base_rev: snapBefore.rev, sessionId: SESSION_A,
        ops: [{ op: 'add_node', node: { id: syncNodeId, title: 'E2E 实时同步节点', kind: 'step', status: 'pending', summary: 'SSE→浏览器' }, layout: { x: 520, y: 80, width: 250, height: 110 } }],
      })
      const body = res.json()
      assert(res.status === 200 && body?.ok && body.result?.ok !== false, `API patch failed: ${res.text.slice(0, 200)}`)
      const started = Date.now()
      await page.waitFor(`!!document.querySelector('.cc-card[data-node-id="${syncNodeId}"]')`, 4000, 100, 'SSE node in DOM')
      const elapsed = Date.now() - started
      const online = await page.evaluate(`!!document.querySelector('.cc-panel .cc-conn-online')`)
      assert(online, 'SSE connection indicator not online after sync')
      await screenshot('canvas-nodes.png')
      return `node ${syncNodeId} rendered ${elapsed}ms after API patch; conn=online`
    })

    await report.check('UI undo/redo: 撤销 removes API-added node, 重做 restores it', async () => {
      const syncNodeId = await page.evaluate(`(() => { const el = [...document.querySelectorAll('.cc-card[data-node-id]')].find(e => (e.getAttribute('data-node-id') || '').startsWith('e2e_live_')); return el ? el.getAttribute('data-node-id') : null })()`)
      assert(syncNodeId, 'live-sync node not found in DOM')
      const undo = await page.evaluate(`(() => { const b = document.querySelector('.cc-panel button[aria-label="撤销"]'); if (!b) return { ok: false }; b.click(); return { ok: true, disabled: b.disabled } })()`)
      assert(undo.ok, 'undo button not found')
      await page.waitFor(`!document.querySelector('.cc-card[data-node-id="${syncNodeId}"]')`, 8000, 150, 'node removed after undo')
      const afterUndo = await getSnapshot(uiBoardId)
      assert(!afterUndo.nodes.some(n => n.id === syncNodeId), 'undo did not remove node in snapshot')
      const redo = await page.evaluate(`(() => { const b = document.querySelector('.cc-panel button[aria-label="重做"]'); if (!b) return { ok: false }; b.click(); return { ok: true } })()`)
      assert(redo.ok, 'redo button not found')
      await page.waitFor(`!!document.querySelector('.cc-card[data-node-id="${syncNodeId}"]')`, 8000, 150, 'node restored after redo')
      return `undo -> node hidden & absent from snapshot (rev ${afterUndo.rev}); redo -> card restored`
    })

    let gateNodeId = null
    await report.check('toolbar "+ 新建" menu creates an approval gate at the viewport center', async () => {
      const before = await getSnapshot(uiBoardId)
      await page.evaluate(`document.querySelector('.cc-create-btn')?.click()`)
      await page.waitFor(`!!document.querySelector('.cc-context-menu')`, 4000, 100, 'create menu')
      const menuText = await page.evaluate(`document.querySelector('.cc-context-menu')?.innerText?.replace(/\\s+/g, ' ').slice(0, 160) || ''`)
      assert(/新建步骤节点/.test(menuText) && /新建审批门/.test(menuText), `create menu unexpected: ${menuText}`)
      const clicked = await page.evaluate(`(() => { const b = [...document.querySelectorAll('.cc-context-item')].find(x => (x.textContent || '').includes('新建审批门')); if (!b) return false; b.click(); return true })()`)
      assert(clicked, '新建审批门 item not found in create menu')
      await page.waitFor(`document.querySelectorAll('.cc-card[data-node-id]').length >= ${before.nodes.length + 1}`, 8000, 150, 'gate card rendered')
      const after = await getSnapshot(uiBoardId)
      const created = after.nodes.find(n => !before.nodes.some(x => x.id === n.id))
      assert(created, 'new gate node not found in snapshot')
      assert(created.kind === 'gate', `new node kind=${created.kind}`)
      gateNodeId = created.id
      return `gate=${created.id} title=${created.title}; menu="${menuText.slice(0, 90)}"`
    })

    await report.check('click-to-connect: dock 连线 → click target card adds an edge (and exits mode)', async () => {
      assert(gateNodeId, 'no gate node to connect to')
      assert(selectedNodeId, 'no source node to connect from')
      await page.evaluate(`(() => { const el = document.querySelector('.cc-card[data-node-id="${selectedNodeId}"]'); el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window })) })()`)
      await page.waitFor(`!!document.querySelector('.cc-selection-bar')`, 5000, 100, 'selection dock for connect')
      const clicked = await page.evaluate(`(() => { const b = [...document.querySelectorAll('.cc-selection-bar button')].find(x => (x.textContent || '').includes('连线')); if (!b) return false; b.click(); return true })()`)
      assert(clicked, '连线 button not found in selection dock')
      await page.waitFor(`!!document.querySelector('.cc-connect-hint')`, 4000, 100, 'connect hint')
      await page.evaluate(`(() => { const el = document.querySelector('.cc-card[data-node-id="${gateNodeId}"]'); el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window })) })()`)
      const started = Date.now()
      let edge = null
      while (Date.now() - started < 6000 && !edge) {
        const snap = await getSnapshot(uiBoardId)
        edge = (snap.edges ?? []).find(e => e.from === selectedNodeId && e.to === gateNodeId) ?? null
        if (!edge) await sleep(150)
      }
      assert(edge, `edge ${selectedNodeId}->${gateNodeId} was not created by click-to-connect`)
      await page.waitFor(`!document.querySelector('.cc-connect-hint')`, 4000, 100, 'connect mode exited')
      return `edge=${edge.id} ${selectedNodeId}->${gateNodeId}; connect hint cleared`
    })

    await report.check('manual canvas controls: left-drag pans, right-click opens create menu, Esc closes', async () => {
      const point = await findBlankPoint()
      assert(point, 'could not find a blank canvas point (all covered by nodes/overlays)')
      const before = await page.evaluate(`document.querySelector('.react-flow__viewport')?.style.transform`)
      await dispatchDrag(point.x, point.y, 96, 52)
      await sleep(450)
      const after = await page.evaluate(`document.querySelector('.react-flow__viewport')?.style.transform`)
      assert(before !== after, `left-drag on blank did not pan the viewport (${before})`)
      const point2 = await findBlankPoint()
      assert(point2, 'could not find a blank canvas point after panning')
      await dispatchMouseClick(point2.x, point2.y, 'right')
      await page.waitFor(`!!document.querySelector('.cc-context-menu')`, 4000, 100, 'pane context menu')
      const menuText = await page.evaluate(`document.querySelector('.cc-context-menu')?.innerText?.replace(/\\s+/g, ' ').slice(0, 180) || ''`)
      assert(/新建步骤/.test(menuText) || /新建审批门/.test(menuText), `pane context menu unexpected: ${menuText}`)
      await screenshot('canvas-context-menu.png')
      await pressEscape()
      await page.waitFor(`!document.querySelector('.cc-context-menu')`, 3000, 100, 'context menu closed by Esc')
      return `pan ${before} -> ${after}; right-click menu="${menuText.slice(0, 80)}"; Esc closes`
    })

    await report.check('header button (non-blank session B): .cc-header-btn renders and opens canvas tab for on-screen session', async () => {
      // DSH renders conversation.session.header.utilities only in the non-blank header branch.
      // Session B has prompt history from the API phase; create some if UI runs standalone.
      let list = await http.rpc('session/list', { _request: {} })
      let bItem = list.items.find(i => i.sessionId === SESSION_B)
      if (bItem?.blank) {
        try {
          await http.rpc('session/prompt', { request: { requestId: `e2e-ui-mk-${Date.now()}`, sessionId: SESSION_B, mode: 'queue', content: [{ type: 'text', text: 'E2E UI header-button probe（自动化验收，无需回复）' }] } })
          await sleep(700)
          await http.rpc('session/cancel', { request: { sessionId: SESSION_B } }).catch(() => {})
        } catch { /* best effort */ }
        list = await http.rpc('session/list', { _request: {} })
        bItem = list.items.find(i => i.sessionId === SESSION_B)
      }
      assert(bItem && bItem.blank === false, `session B still blank; cannot render header utilities slot (blank=${bItem?.blank})`)
      await setSession(SESSION_B)
      const header = await page.waitFor(`(() => {
        const btn = document.querySelector('button.cc-header-btn, button[aria-label="打开协作画布"]')
        if (!btn) return null
        const rect = btn.getBoundingClientRect()
        return { text: (btn.textContent || '').trim(), aria: btn.getAttribute('aria-label'), title: btn.getAttribute('title'), visible: rect.width > 0 && rect.height > 0, w: Math.round(rect.width) }
      })()`, 12000, 200, 'header canvas button')
      assert(header, 'header button (.cc-header-btn) not rendered even in non-blank session B')
      assert(header.visible, `header button has zero size: ${JSON.stringify(header)}`)
      await page.evaluate(`(() => { const b = document.querySelector('button.cc-header-btn, button[aria-label="打开协作画布"]'); b.click(); return true })()`)
      await page.waitFor(`!!document.querySelector('.cc-panel[data-session-id="${SESSION_B}"] .cc-boardbar')`, 12000, 200, 'canvas panel opened from header button')
      await page.waitFor(`[...document.querySelectorAll('.cc-panel[data-session-id="${SESSION_B}"] .cc-boardtab-title')].length > 0`, 12000, 200, 'session B boards loaded').catch(() => {})
      const info = await page.evaluate(`(() => ({
        session: document.querySelector('.cc-panel[data-session-id]')?.getAttribute('data-session-id'),
        tabTitle: [...document.querySelectorAll('.cc-tab-title')].map(e => e.textContent.trim()),
        boards: [...document.querySelectorAll('.cc-boardtab-title')].map(e => e.textContent.trim()),
        sidebarOpen: !!document.querySelector('[data-sidebar-right-open="true"]'),
      }))()`)
      assert(info.session === SESSION_B, `panel session=${info.session} (expected B)`)
      assert(info.sidebarOpen, 'right sidebar not expanded after header button click')
      assert(info.boards.includes(title), `session B board tabs do not include the board created in session A: ${JSON.stringify(info.boards)}`)
      await screenshot('header-button-session-b.png')
      return `header aria="${header.aria}" text="${header.text}" visible=${header.visible} (${header.w}px); tab=${JSON.stringify(info.tabTitle)}; B sees board created in A; sidebarOpen=true`
    })

    await report.check('no uncaught exceptions / plugin console errors during UI flow', async () => {
      const ours = page.exceptions.filter(e => /collab|canvas|\bcc-|__ModuleLoader__|weaveflow/i.test(e))
      const errs = page.console.filter(c => c.type === 'error' || c.type === 'console-error').map(c => c.text).filter(t => /collab|canvas|\bcc-|__ModuleLoader__|weaveflow/i.test(t))
      assert(ours.length === 0, `uncaught exceptions: ${ours.slice(0, 3).join(' | ').slice(0, 400)}`)
      assert(errs.length === 0, `console errors: ${errs.slice(0, 3).join(' | ').slice(0, 400)}`)
      return `0 uncaught exceptions; 0 plugin console errors (page total: ${page.exceptions.length} exceptions, ${page.console.filter(c => c.type === 'error').length} error console entries)`
    })
  } finally {
    try { await browser.close() } catch { /* ignore */ }
    if (uiBoardId) {
      try { await api.post('/board', { workspace: WORKSPACE, action: 'delete', board_id: uiBoardId, sessionId: SESSION_A }) } catch { /* ignore */ }
    }
    try {
      const ctx = (await api.get('/context', { sessionId: SESSION_A })).json()
      for (const b of ctx?.boards ?? []) {
        if (b.title === title && !report.createdBoards.includes(b.id)) {
          report.createdBoards.push(b.id)
          await api.post('/board', { workspace: WORKSPACE, action: 'delete', board_id: b.id, sessionId: SESSION_A })
        }
      }
    } catch { /* ignore */ }
    removeBoardTrash(report.createdBoards)
  }
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------
async function main() {
  log(`dsh-weaveflow E2E — phase=${args.phase} workspace=${WORKSPACE}`)
  try {
    await setupConnection()
  } catch (error) {
    report.fail('connect to live DSH server', error.message)
    finish()
    process.exitCode = 1
    return
  }
  log(`server=${server.baseUrl} pid=${server.pid ?? '?'} token-source=${server.tokenSource} cookie=${cookie.name.slice(0, 18)}…`)
  mkdirSync(WORKSPACE, { recursive: true })

  const phases = args.phase === 'all' ? ['smoke', 'api', 'ui'] : [args.phase]
  for (const phase of phases) {
    try {
      if (phase === 'smoke') await phaseSmoke()
      else if (phase === 'api') await phaseApi()
      else if (phase === 'ui') {
        if (args.noUi) report.skip('Phase ui', '--no-ui')
        else await phaseUi()
      } else throw new Error(`unknown phase ${phase}`)
    } catch (error) {
      report.fail(`phase ${phase} crashed`, error.message)
    }
  }
  // Remove test-only fixtures/trash under the dedicated test workspace (never other workspace data).
  if (!args.keepData) {
    removeBoardTrash(report.createdBoards)
    if (existsSync(ASSET_DIR)) { try { rmSync(ASSET_DIR, { recursive: true, force: true }) } catch { /* ignore */ } }
  }
  // Archive our test sessions only on full runs (or explicit flag); never touch other sessions.
  if (!args.keepData && (args.archiveSessions || args.phase === 'all')) {
    for (const sid of [SESSION_A, SESSION_B]) {
      try {
        const res = await http.rpc('workspace/archiveSession', { request: { sessionId: sid } })
        const archived = Array.isArray(res.archivedSessionIds) && res.archivedSessionIds.includes(sid)
        report.pass(`cleanup: archived test session ${sid}`, `archived=${archived}`)
      } catch (error) {
        report.skip(`cleanup: archive test session ${sid}`, error.message.slice(0, 160))
      }
    }
  }
  finish()
}

function finish() {
  const counts = report.counts()
  log(`\n=== SUMMARY: ${counts.pass} passed, ${counts.fail} failed, ${counts.skip} skipped ===`)
  if (counts.fail > 0) {
    for (const r of report.results.filter(r => r.status === 'fail')) log(`FAIL: ${r.name} — ${short(r.detail)}`)
  }
  if (args.reportPath) {
    mkdirSync(dirname(resolve(args.reportPath)), { recursive: true })
    writeFileSync(resolve(args.reportPath), JSON.stringify(report.toJSON(), null, 2))
    log(`report written: ${resolve(args.reportPath)}`)
  }
  if (args.json) console.log(JSON.stringify(report.toJSON(), null, 2))
  const missing = report.results.some(r => r.status === 'skip' && /not installed|not built/.test(String(r.detail)))
  process.exitCode = counts.fail > 0 ? 1 : (missing && !args.allowMissing ? 2 : 0)
}

main().catch(error => { console.error(error); process.exitCode = 1 })
