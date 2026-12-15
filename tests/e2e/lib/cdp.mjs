/**
 * Zero-dependency Chrome DevTools Protocol driver for the E2E harness.
 * Uses only Node >= 22 built-ins (fetch, global WebSocket, child_process).
 *
 * Launches system Chrome in headless mode, opens one page target, and exposes
 * evaluate()/navigate()/waitFor() plus collected console errors and exceptions.
 */
import { spawn } from 'node:child_process'
import { existsSync as existsSyncSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import net from 'node:net'

const CHROME_CANDIDATES = [
  process.env.DSH_E2E_CHROME,
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean)

function sleep(ms) { return new Promise(r => setTimeout(r, ms)) }

async function freePort() {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port
      srv.close(() => resolve(port))
    })
  })
}

async function waitForHttp(url, timeoutMs, intervalMs = 150) {
  const started = Date.now()
  let lastError
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await fetch(url)
      if (res.ok) return await res.json()
    } catch (error) { lastError = error }
    await sleep(intervalMs)
  }
  throw new Error(`timed out waiting for ${url}: ${lastError?.message ?? 'no response'}`)
}

/** Minimal CDP session over one page target WebSocket. */
class CdpSession {
  constructor(wsUrl, timeoutMs = 20000) {
    this.wsUrl = wsUrl
    this.timeoutMs = timeoutMs
    this.nextId = 1
    this.pending = new Map()
    this.listeners = new Map()
    this.console = []
    this.exceptions = []
    this.ws = undefined
    this.closed = false
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl)
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP websocket connect timeout')), this.timeoutMs)
      this.ws.addEventListener('open', () => { clearTimeout(timer); resolve() }, { once: true })
      this.ws.addEventListener('error', (event) => { clearTimeout(timer); reject(new Error(`CDP websocket error: ${event.message ?? 'unknown'}`)) }, { once: true })
    })
    this.ws.addEventListener('message', (event) => {
      let msg
      try { msg = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8')) } catch { return }
      if (msg.id !== undefined) {
        const entry = this.pending.get(msg.id)
        if (!entry) return
        this.pending.delete(msg.id)
        clearTimeout(entry.timer)
        if (msg.error) entry.reject(new Error(`CDP ${entry.method} failed: ${msg.error.message}`))
        else entry.resolve(msg.result)
        return
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params?.exceptionDetails
        const text = d?.exception?.description ?? d?.text ?? 'unknown exception'
        this.exceptions.push(text)
        this.emit('exception', text)
      } else if (msg.method === 'Runtime.consoleAPICalled') {
        const type = msg.params?.type
        const text = (msg.params?.args ?? []).map(a => a.value ?? a.description ?? a.type ?? '').join(' ')
        this.console.push({ type, text })
        if (type === 'error') this.emit('console-error', text)
      } else if (msg.method === 'Log.entryAdded') {
        const entry = msg.params?.entry
        if (entry?.level === 'error') {
          this.console.push({ type: 'log-error', text: `${entry.text} ${entry.url ?? ''}`.trim() })
          this.emit('console-error', entry.text)
        }
      }
      this.emit(msg.method, msg.params)
    })
    await this.send('Runtime.enable')
    await this.send('Page.enable')
    await this.send('Log.enable')
    await this.send('Network.enable')
    return this
  }

  emit(event, payload) {
    for (const fn of this.listeners.get(event) ?? []) { try { fn(payload) } catch { /* listener errors are not fatal */ } }
  }

  on(event, fn) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set())
    this.listeners.get(event).add(fn)
    return () => this.listeners.get(event)?.delete(fn)
  }

  send(method, params = {}) {
    if (this.closed) return Promise.reject(new Error('CDP session closed'))
    const id = this.nextId++
    const payload = JSON.stringify({ id, method, params })
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP timeout: ${method}`))
      }, this.timeoutMs)
      this.pending.set(id, { resolve, reject, timer, method })
      this.ws.send(payload)
    })
  }

  async evaluate(expression, { awaitPromise = true, returnByValue = true } = {}) {
    const res = await this.send('Runtime.evaluate', { expression, awaitPromise, returnByValue, userGesture: true })
    if (res.exceptionDetails) {
      const d = res.exceptionDetails
      throw new Error(`page evaluate failed: ${d.exception?.description ?? d.text ?? 'unknown'}`)
    }
    return res.result?.value
  }

  async navigate(url, { waitFor = 'document.readyState === "complete"' } = {}) {
    const loaded = new Promise((resolve) => {
      const off = this.on('Page.loadEventFired', () => { off(); resolve() })
    })
    await this.send('Page.navigate', { url })
    await Promise.race([loaded, sleep(30000)])
    await this.waitFor(waitFor, 30000)
  }

  async waitFor(expression, timeoutMs = 30000, intervalMs = 150, label) {
    const started = Date.now()
    let lastError
    while (Date.now() - started < timeoutMs) {
      try {
        const value = await this.evaluate(`(() => { try { return (${expression}) } catch (e) { return { __error: String(e) } } })()`)
        if (value && !value.__error) return value
        lastError = value?.__error
      } catch (error) { lastError = error.message }
      await sleep(intervalMs)
    }
    throw new Error(`waitFor(${label ?? expression}) timed out after ${timeoutMs}ms${lastError ? `: ${lastError}` : ''}`)
  }

  async setCookie({ name, value, url }) {
    return await this.send('Network.setCookie', { name, value, url, path: '/', httpOnly: true, sameSite: 'Strict' })
  }

  async close() {
    if (this.closed) return
    this.closed = true
    try { await this.send('Browser.close') } catch { /* browser may already be gone */ }
    try { this.ws?.close() } catch { /* ignore */ }
    for (const entry of this.pending.values()) { clearTimeout(entry.timer); entry.reject(new Error('CDP session closed')) }
    this.pending.clear()
  }
}

/**
 * Launch headless Chrome and return a live page driver.
 * @returns {Promise<{ page: CdpSession, close: () => Promise<void>, info: object }>}
 */
export async function launchChrome({ width = 1600, height = 1000, url = 'about:blank' } = {}) {
  const chromePath = CHROME_CANDIDATES.find(p => existsSyncSync(p))
  if (!chromePath) throw new Error(`no Chrome binary found (tried ${CHROME_CANDIDATES.join(', ')})`)
  const port = await freePort()
  const profileDir = mkdtempSync(join(tmpdir(), 'cc-e2e-chrome-'))
  const args = [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-extensions',
    '--hide-scrollbars',
    '--mute-audio',
    `--window-size=${width},${height}`,
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    url,
  ]
  const child = spawn(chromePath, args, { stdio: ['ignore', 'ignore', 'pipe'] })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += String(chunk); if (stderr.length > 8000) stderr = stderr.slice(-4000) })
  let exited = false
  child.on('exit', () => { exited = true })
  let version
  try {
    version = await waitForHttp(`http://127.0.0.1:${port}/json/version`, 20000)
  } catch (error) {
    try { child.kill('SIGKILL') } catch { /* ignore */ }
    throw new Error(`Chrome did not start: ${error.message}\n${stderr.slice(-1500)}`)
  }
  // Create a fresh page target bound to our url.
  let target
  for (let i = 0; i < 40 && !target; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' })
      if (res.ok) target = await res.json()
    } catch { /* retry */ }
    if (!target) await sleep(150)
  }
  if (!target) {
    try { child.kill('SIGKILL') } catch { /* ignore */ }
    throw new Error('Chrome did not yield a page target')
  }
  const page = await new CdpSession(target.webSocketDebuggerUrl).connect()
  const close = async () => {
    try { await Promise.race([page.close(), sleep(1500)]) } catch { /* ignore */ }
    if (!exited) { try { child.kill('SIGKILL') } catch { /* ignore */ } }
    await sleep(100)
    try { rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* best effort */ }
  }
  return { page, close, info: { chromePath, port, version: version.Browser, stderr: () => stderr.slice(-1500) } }
}
