import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { appendFile, readdir, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { ProviderError } from './errors.mjs'
import { normalizeOptions } from './options.mjs'

export const tempRoot = (env = process.env) => env.HDUCHAT_TMP_DIR || tmpdir()
const activeDirs = new Set()
export const loginLog = value => appendFile(join(tempRoot(), 'hduchat-login-debug.log'), new Date().toISOString() + ' ' + JSON.stringify(value) + '\n').catch(() => {})

export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function removeProfileDir(dir) {
  for (let i = 0; i < 8; i++) {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 }) } catch {}
    if (!existsSync(dir)) return true
    await sleep(400)
  }
  return !existsSync(dir)
}

export async function cleanupTempArtifacts({ includeActive = false } = {}) {
  const root = tempRoot()
  const removed = []
  const leftovers = []
  let entries = []
  try { entries = await readdir(root, { withFileTypes: true }) } catch {}
  for (const entry of entries) {
    if (!entry.name.startsWith('hduchat-login-')) continue
    const target = join(root, entry.name)
    if (entry.isDirectory()) {
      if (activeDirs.has(target) && !includeActive) { leftovers.push(target); continue }
      if (await removeProfileDir(target)) removed.push(target)
      else leftovers.push(target)
    }
  }
  const log = join(root, 'hduchat-login-debug.log')
  try { await unlink(log); removed.push(log) } catch (error) { if (error?.code !== 'ENOENT') leftovers.push(log) }
  return { removed, leftovers }
}

export async function listTempArtifacts() {
  const root = tempRoot()
  const found = []
  let entries = []
  try { entries = await readdir(root, { withFileTypes: true }) } catch {}
  for (const entry of entries) {
    const target = join(root, entry.name)
    if (entry.isDirectory() && entry.name.startsWith('hduchat-login-')) {
      found.push({ path: target, bytes: null })
    } else if (entry.name === 'hduchat-login-debug.log') {
      try { found.push({ path: target, bytes: statSync(target).size }) } catch {}
    }
  }
  return found
}

async function sweepStaleProfiles(maxAgeMs = 10 * 60_000) {
  const root = tempRoot()
  let entries = []
  try { entries = readdirSync(root, { withFileTypes: true }) } catch { return }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('hduchat-login-')) continue
    const target = join(root, entry.name)
    if (activeDirs.has(target)) continue
    try {
      if (Date.now() - statSync(target).mtimeMs < maxAgeMs) continue
      await removeProfileDir(target)
    } catch {}
  }
}
const CANDIDATES = {
  win32: ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'],
  darwin: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'],
  linux: ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge'],
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject).listen(0, '127.0.0.1', () => {
      const port = server.address().port
      server.close(() => resolve(port))
    })
  })
}

export class Cdp {
  constructor(ws, socketUrl = '', browser = null) {
    this.ws = ws
    this.socketUrl = socketUrl
    this.browser = browser
    this.id = 0
    this.pending = new Map()
    this.events = new Map()
  }
  static async connect(url, browser = null) {
    const ws = new WebSocket(url)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true })
      ws.addEventListener('error', () => reject(new Error('浏览器调试连接失败')), { once: true })
    })
    const c = new Cdp(ws, url, browser)
    ws.addEventListener('message', ev => {
      let m
      try { m = JSON.parse(ev.data) } catch { return }
      if (m.method) for (const fn of c.events.get(m.method) || []) fn(m.params)
      const pending = c.pending.get(m.id)
      if (!pending) return
      c.pending.delete(m.id)
      clearTimeout(pending.timer)
      m.error ? pending.reject(new Error(m.error.message || '浏览器调用失败')) : pending.resolve(m.result)
    })
    ws.addEventListener('close', () => {
      for (const p of c.pending.values()) { clearTimeout(p.timer); p.reject(new Error('登录浏览器已关闭。')) }
      c.pending.clear()
    })
    return c
  }
  on(method, fn) {
    if (!this.events.has(method)) this.events.set(method, [])
    this.events.get(method).push(fn)
  }
  send(method, params = {}, timeout = 15000) {
    return new Promise((resolve, reject) => {
      const id = ++this.id
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('浏览器操作超时，请重试。'))
      }, timeout)
      this.pending.set(id, { resolve, reject, timer })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }
  close() { this.ws.close() }
}

export async function openBrowser({ options = {}, headless = false } = {}) {
  const config = normalizeOptions(options)
  await sweepStaleProfiles()
  const executable = CANDIDATES[process.platform]?.find(existsSync)
  if (!executable) throw new ProviderError('未找到 Chrome 或 Edge，请先安装浏览器。', { status: 400 })
  const debugPort = await freePort()
  const dir = mkdtempSync(join(tempRoot(), 'hduchat-login-'))
  activeDirs.add(dir)
  const args = [
    `--remote-debugging-port=${debugPort}`,
    `--remote-debugging-address=127.0.0.1`,
    `--user-data-dir=${dir}`,
    // Allow the school portal to query the local aTrust SDK; otherwise Chrome blocks
    // the request as a local network access check and portal SSO never starts.
    '--disable-features=LocalNetworkAccessChecks,LocalNetworkAccessChecksWarn',
    '--no-first-run', '--no-default-browser-check',
    ...(headless
      ? ['--headless=new', '--disable-gpu', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--window-size=1280,900']
      : ['--new-window']),
    config.loginUrl,
  ]
  const proc = spawn(executable, args, { detached: true, stdio: 'ignore', windowsHide: headless })
  let cleaned = false
  let browser
  const appHost = new URL(config.baseUrl).hostname
  const portalHost = new URL(config.portalUrl).hostname
  const hostOf = url => { try { return new URL(url).hostname } catch { return '' } }
  const listTargets = () => fetch(`http://127.0.0.1:${debugPort}/json/list`, { signal: AbortSignal.timeout(2000) }).then(r => r.json())
  const pickTarget = targets => {
    const current = browser?.cdp?.socketUrl
    const pages = (targets || []).filter(t => t?.type === 'page' && /^https?:/i.test(t.url || '') && t.webSocketDebuggerUrl)
    return pages.find(t => t.webSocketDebuggerUrl === current && hostOf(t.url) === appHost)
      || pages.find(t => hostOf(t.url) === appHost)
      || pages.find(t => t.webSocketDebuggerUrl === current)
      || pages.find(t => hostOf(t.url) === portalHost)
      || pages.at(-1)
  }
  const sync = async target => {
    const current = browser?.cdp
    if (!target || (target.webSocketDebuggerUrl === current?.socketUrl && current?.ws?.readyState === WebSocket.OPEN)) return
    const previous = current
    const next = await Cdp.connect(target.webSocketDebuggerUrl, browser)
    await next.send('Runtime.enable')
    await next.send('Page.enable')
    await next.send('Network.enable')
    browser.cdp = next
    previous?.close()
  }
  const follow = async url => {
    if (url && browser.cdp?.ws?.readyState === WebSocket.OPEN) {
      try { await browser.cdp.send('Page.navigate', { url }); return } catch {}
    }
    const target = pickTarget(await listTargets())
    if (!target) throw new ProviderError('没有找到学校登录页面。', { status: 502 })
    await sync(target)
  }
  const cleanup = async () => {
    if (cleaned) return
    cleaned = true
    browser?.cdp.close()
    if (process.platform === 'win32' && proc.pid && !proc.killed) spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', timeout: 5000, windowsHide: true })
    else if (proc.pid && !proc.killed) proc.kill('SIGTERM')
    await sleep(300)
    const removed = await removeProfileDir(dir)
    activeDirs.delete(dir)
    if (!removed) loginLog({ stage: 'cleanup-leftover', dir })
  }
  try {
    for (let i = 0; i < 80; i++) {
      try {
        const target = pickTarget(await listTargets())
        if (target) {
          const cdp = await Cdp.connect(target.webSocketDebuggerUrl)
          await cdp.send('Runtime.enable')
          await cdp.send('Page.enable')
          await cdp.send('Network.enable')
          browser = { cdp }
          break
        }
      } catch {}
      await sleep(250)
    }
    if (!browser?.cdp) throw new ProviderError('浏览器已打开，但插件无法连接。请重试。', { status: 502 })
    Object.assign(browser, { proc, dir, cleanup, follow, loginUrl: config.loginUrl, appHost, portalHost })
    return browser
  } catch (error) { await cleanup(); throw error }
}
