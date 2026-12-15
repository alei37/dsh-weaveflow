/**
 * DSH live-server helpers for the E2E harness: locate the running `dsh web`
 * process, exchange its launch token for a browser-session cookie, call the
 * plugin HTTP API and the DSH Web RPC (`POST /api/<ns>/<method>`).
 *
 * Zero npm dependencies (Node >= 22 built-ins only).
 */
import { readFileSync, readdirSync, readlinkSync, existsSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

export const PLUGIN_ID = 'dsh-weaveflow'
export const API_PREFIX = '/api/plugins/dsh-weaveflow'

export function sleep(ms) { return new Promise(r => setTimeout(r, ms)) }

export function realpathSafe(path) {
  try { return realpathSync(path) } catch { return null }
}

/** Parse --port from a dsh web command line string. */
function portOfCmdline(cmdline) {
  const m = /\s--port[= ](\d+)/.exec(cmdline)
  return m ? Number(m[1]) : undefined
}

/**
 * Locate the running `dsh web` process serving `baseUrl` and extract its launch token.
 * Token sources (in order): DSH_E2E_TOKEN env, the process's stdout log (fd 1),
 * `~/.dsh/dsh-web.log`.
 */
export function locateServer({ baseUrl = process.env.DSH_E2E_URL ?? 'http://127.0.0.1:3080', profileDir = process.env.DSH_PROFILE_DIR ?? join(homedir(), '.dsh', 'profiles', 'web') } = {}) {
  const url = new URL(baseUrl)
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80))
  let pid = process.env.DSH_E2E_PID ? Number(process.env.DSH_E2E_PID) : undefined
  const candidates = []
  if (!pid) {
    let pids = []
    try { pids = readdirSync('/proc').filter(name => /^\d+$/.test(name)) } catch { /* non-linux */ }
    for (const p of pids) {
      let cmd = ''
      try { cmd = readFileSync(`/proc/${p}/cmdline`, 'utf8').replaceAll('\0', ' ').trim() } catch { continue }
      if (!/\bdsh\b/.test(cmd) || !/\bweb\b/.test(cmd)) continue
      if (portOfCmdline(cmd) === port || cmd.includes(`--port ${port}`)) { pid = Number(p); break }
      candidates.push({ p, cmd })
    }
  }
  let logPath
  if (pid && existsSync(`/proc/${pid}/fd/1`)) {
    try {
      const target = readlinkSync(`/proc/${pid}/fd/1`)
      if (target.startsWith('/')) logPath = target
    } catch { /* ignore */ }
  }
  const tokenSources = []
  if (process.env.DSH_E2E_TOKEN) tokenSources.push({ source: 'env', read: () => process.env.DSH_E2E_TOKEN })
  if (logPath) tokenSources.push({ source: `log:${logPath}`, read: () => readTokenFromLog(logPath) })
  const fallbackLog = join(homedir(), '.dsh', 'dsh-web.log')
  tokenSources.push({ source: `log:${fallbackLog}`, read: () => readTokenFromLog(fallbackLog) })
  let token, tokenSource
  for (const src of tokenSources) {
    try {
      const t = src.read()
      if (t) { token = t; tokenSource = src.source; break }
    } catch { /* try next */ }
  }
  if (!token) throw new Error(`could not find DSH launch token (pid=${pid ?? '?'}, log=${logPath ?? '?'}). Start dsh web or set DSH_E2E_TOKEN.`)
  return { baseUrl: url.origin, port, pid, logPath, token, tokenSource, candidates: candidates.slice(0, 5) }
}

function readTokenFromLog(logPath) {
  let text
  try { text = readFileSync(logPath, 'utf8') } catch { return undefined }
  const matches = [...text.matchAll(/dsh web:\s+https?:\/\/[^\s?]+\?token=([A-Za-z0-9_-]+)/g)]
  return matches.length ? matches[matches.length - 1][1] : undefined
}

/**
 * Exchange the launch token for the session cookie. Returns { name, value, header, status, headers }.
 */
export async function login(baseUrl, token) {
  const res = await fetch(`${baseUrl}/?token=${encodeURIComponent(token)}`, { redirect: 'manual' })
  const setCookies = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : [res.headers.get('set-cookie')].filter(Boolean)
  let cookie
  for (const raw of setCookies) {
    const first = raw.split(';', 1)[0]
    const eq = first.indexOf('=')
    if (eq > 0 && first.startsWith('dsh-auth-')) {
      cookie = { name: first.slice(0, eq), value: first.slice(eq + 1) }
      break
    }
  }
  if (!cookie) throw new Error(`login failed: HTTP ${res.status}, no dsh-auth cookie in response`)
  return { ...cookie, header: `${cookie.name}=${cookie.value}`, status: res.status }
}

/** Low-level HTTP helper bound to a cookie. */
export function makeHttp(baseUrl, cookieHeader, extraHeaders = {}) {
  const headers = { ...extraHeaders }
  if (cookieHeader) headers.cookie = cookieHeader
  async function raw(method, path, { body, headers: h = {}, redirect = 'manual' } = {}) {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      redirect,
      headers: { ...headers, ...h, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
    })
    const text = await res.text()
    const resHeaders = {}
    for (const [k, v] of res.headers.entries()) resHeaders[k.toLowerCase()] = v
    return { status: res.status, headers: resHeaders, text, json: () => { try { return JSON.parse(text) } catch { return undefined } } }
  }
  return {
    baseUrl,
    cookieHeader,
    raw,
    get: (path) => raw('GET', path),
    post: (path, body, opts) => raw('POST', path, { body, ...opts }),
    /**
     * DSH Web RPC: POST /api/<method> with client-request envelope.
     * `args` is the object placed at payload.args (formal parameter names of the host method).
     */
    async rpc(method, args, { cookie = true } = {}) {
      const rpcId = `e2e-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      const res = await fetch(`${baseUrl}/api/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: baseUrl, ...(cookie ? { cookie: cookieHeader } : {}) },
        body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args } }),
      })
      const text = await res.text()
      let env
      try { env = JSON.parse(text) } catch { throw new Error(`RPC ${method}: HTTP ${res.status} non-JSON: ${text.slice(0, 300)}`) }
      if (!env.result?.ok) {
        const err = env.result?.error
        throw new Error(`RPC ${method} failed: ${err?.code ?? res.status} ${err?.message ?? text.slice(0, 300)}`)
      }
      return env.result.value
    },
  }
}

/** Plugin HTTP API client (human actor routes; adds Origin for the cross-site write guard). */
export function makePluginApi(http) {
  const prefix = API_PREFIX
  return {
    get: (path, params = {}) => {
      const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString()
      return http.get(`${prefix}${path}${qs ? `?${qs}` : ''}`)
    },
    post: (path, body) => http.post(`${prefix}${path}`, body, { headers: { origin: http.baseUrl } }),
    /** Raw fetch for security probes (custom paths / headers). */
    raw: (path, params = {}) => {
      const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== null)).toString()
      return http.get(`${prefix}${path}${qs ? `?${qs}` : ''}`)
    },
    stream: async (path, params = {}, { timeoutMs = 5000, onEvent } = {}) => {
      const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString()
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      const events = []
      let status, contentType
      try {
        const res = await fetch(`${http.baseUrl}${prefix}${path}${qs ? `?${qs}` : ''}`, {
          headers: { cookie: http.cookieHeader ?? '', accept: 'text/event-stream', origin: http.baseUrl },
          signal: controller.signal,
        })
        status = res.status
        contentType = res.headers.get('content-type')
        const reader = res.body.getReader()
        const decoder = new TextDecoder()
        let buf = ''
        let closed = false
        while (!closed) {
          const { value, done } = await reader.read()
          if (done) break
          buf += decoder.decode(value, { stream: true })
          let idx
          while ((idx = buf.indexOf('\n\n')) !== -1) {
            const block = buf.slice(0, idx)
            buf = buf.slice(idx + 2)
            const ev = parseSseBlock(block)
            if (ev) {
              events.push(ev)
              if (onEvent) {
                const stop = onEvent(ev, events)
                if (stop === true) { closed = true; controller.abort(); break }
              }
            }
          }
        }
      } catch (error) {
        if (error?.name !== 'AbortError') events.push({ event: '__error', data: String(error?.message ?? error) })
      } finally {
        clearTimeout(timer)
      }
      return { status, contentType, events }
    },
  }
}

function parseSseBlock(block) {
  let event = 'message'
  const dataLines = []
  for (const line of block.split('\n')) {
    if (line.startsWith(':')) continue
    if (line.startsWith('event:')) event = line.slice(6).trim()
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim())
  }
  if (dataLines.length === 0) return null
  const raw = dataLines.join('\n')
  let data
  try { data = JSON.parse(raw) } catch { data = raw }
  return { event, data }
}

/** Parse window.__DSH_BOOT__ out of the index HTML. */
export function parseBootFromHtml(html) {
  const marker = 'globalThis["__DSH_BOOT__"] = '
  const start = html.indexOf(marker)
  if (start === -1) throw new Error('__DSH_BOOT__ not found in index HTML')
  const rest = html.slice(start + marker.length)
  const end = rest.indexOf('</script>')
  if (end === -1) throw new Error('__DSH_BOOT__ terminator not found')
  return JSON.parse(rest.slice(0, end).replace(/;\s*$/, ''))
}

/** Read profile install state for the plugin. */
export function readProfileInstall(profileDir) {
  const manifestPath = join(profileDir, 'package.json')
  const state = { manifestPath, profileDir, dependency: undefined, bundles: [], bundleSelected: false, linked: false, linkTarget: undefined, nodeModulesPath: join(profileDir, 'node_modules', PLUGIN_ID) }
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    state.dependency = manifest.dependencies?.[PLUGIN_ID]
    state.bundles = manifest.dsh?.profile?.bundles ?? []
    state.bundleSelected = state.bundles.includes(PLUGIN_ID)
  } catch { /* manifest unreadable */ }
  state.linked = existsSync(state.nodeModulesPath)
  if (state.linked) { try { state.linkTarget = readFileSync(join(state.nodeModulesPath, 'package.json'), 'utf8') ? realpathSync(state.nodeModulesPath) : undefined } catch { /* ignore */ } }
  return state
}

/** Check the built artifacts of the plugin (client bundle + host bundle). */
export function readBuildArtifacts(repoRoot) {
  const dist = join(repoRoot, 'dist')
  const clientPath = join(dist, 'client', 'client.js')
  const hostPath = join(dist, 'host', 'index.js')
  const read = p => { try { return readFileSync(p, 'utf8') } catch { return null } }
  return {
    clientPath, hostPath,
    client: read(clientPath),
    host: read(hostPath),
    clientSize: read(clientPath)?.length ?? 0,
    hostSize: read(hostPath)?.length ?? 0,
  }
}
