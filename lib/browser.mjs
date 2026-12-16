import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { ProviderError } from './errors.mjs'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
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
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map() }
  static async connect(url) {
    const ws = new WebSocket(url)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true })
      ws.addEventListener('error', () => reject(new Error('浏览器调试连接失败')), { once: true })
    })
    const c = new Cdp(ws)
    ws.addEventListener('message', ev => {
      let m; try { m = JSON.parse(ev.data) } catch { return }
      const pending = c.pending.get(m.id)
      if (!pending) return
      c.pending.delete(m.id)
      m.error ? pending.reject(new Error(m.error.message || '浏览器调用失败')) : pending.resolve(m.result)
    })
    return c
  }
  send(method, params = {}, timeout = 15000) {
    return new Promise((resolve, reject) => {
      const id = ++this.id
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('浏览器响应超时')) }, timeout)
      this.pending.set(id, {
        resolve: value => { clearTimeout(timer); resolve(value) },
        reject: error => { clearTimeout(timer); reject(error) },
      })
      try { this.ws.send(JSON.stringify({ id, method, params })) } catch (error) {
        clearTimeout(timer); this.pending.delete(id); reject(error)
      }
    })
  }
  close() { try { this.ws.close() } catch {} }
}

export async function waitForUrl(cdp, appPath, { timeoutMs = 240000, signal } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new ProviderError('登录已取消。', { status: 400, code: 'login_cancelled' })
    let r
    try { r = await cdp.send('Runtime.evaluate', { expression: 'location.href', returnByValue: true }) } catch { r = null }
    const url = String(r?.result?.value || '')
    try { if (new URL(url).pathname.startsWith(appPath)) return url } catch {}
    await sleep(500)
  }
  throw new ProviderError('等待浏览器登录超时（4 分钟）。请重新点击登录，先完成学校 aTrust 登录。', { status: 401, code: 'login_timeout' })
}

export async function openBrowser({ options, sessionDir }) {
  const executable = CANDIDATES[process.platform]?.find(existsSync)
  if (!executable) throw new ProviderError('未找到 Chrome、Edge 或 Chromium；请先安装浏览器。', { status: 400, code: 'browser_missing' })
  const debugPort = await freePort()
  const dir = sessionDir || mkdtempSync(join(tmpdir(), 'hduchat-login-'))
  const args = [`--remote-debugging-port=${debugPort}`, `--user-data-dir=${dir}`,
    '--no-first-run', '--no-default-browser-check', '--new-window', options.loginUrl]
  if (process.platform === 'linux') args.push('--no-sandbox')
  const proc = spawn(executable, args, { stdio: 'ignore', windowsHide: false })
  let cdp
  const cleanup = async () => {
    try { cdp?.close() } catch {}
    try { proc.kill() } catch {}
    await sleep(300)
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 }) } catch {}
  }
  try {
    for (let i = 0; i < 80; i++) {
      try {
        const targets = await fetch(`http://127.0.0.1:${debugPort}/json/list`, { signal: AbortSignal.timeout(1000) }).then(r => r.json())
        const target = targets.find(t => t.type === 'page')
        if (target) { cdp = await Cdp.connect(target.webSocketDebuggerUrl); break }
      } catch {}
      await sleep(250)
    }
    if (!cdp) throw new ProviderError('浏览器已打开，但插件无法连接。请重试。', { status: 502 })
    await cdp.send('Runtime.enable')
    await cdp.send('Page.enable')
    return { proc, dir, cdp, cleanup }
  } catch (error) { await cleanup(); throw error }
}

export { sleep }
