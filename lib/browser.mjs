import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { appendFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { ProviderError } from './errors.mjs'
import { normalizeOptions } from './options.mjs'

export const loginLog = value => appendFile(join(tmpdir(), 'hduchat-login-debug.log'), new Date().toISOString() + ' ' + JSON.stringify(value) + '\n').catch(() => {})

export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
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

export async function openBrowser({ options = {} } = {}) {
  const config = normalizeOptions(options)
  const debugPort = await freePort()
  const dir = mkdtempSync(join(tmpdir(), 'hduchat-login-'))
  const executable = CANDIDATES[process.platform]?.find(existsSync)
  if (!executable) throw new ProviderError('未找到 Chrome 或 Edge，请先安装浏览器。', { status: 400 })
  const args = [
    `--remote-debugging-port=${debugPort}`,
    `--remote-debugging-address=127.0.0.1`,
    `--user-data-dir=${dir}`,
    '--no-first-run', '--no-default-browser-check', '--new-window', config.loginUrl,
  ]
  const proc = spawn(executable, args, { detached: true, stdio: 'ignore', windowsHide: false })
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
    if (process.platform === 'win32' && !proc.killed) spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' })
    else if (!proc.killed) proc.kill('SIGTERM')
    await sleep(300)
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 }) } catch {}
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
    Object.assign(browser, { proc, dir, cleanup, follow })
    return browser
  } catch (error) { await cleanup(); throw error }
}
