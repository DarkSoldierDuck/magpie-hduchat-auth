import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const exec = promisify(execFile)
const LOGIN_SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'atrust-login.ps1')

const PS = `
$ErrorActionPreference = 'SilentlyContinue'
$installPath = 'C:\\Program Files (x86)\\Sangfor\\aTrust'
$svc = Get-Service -Name 'aTrustService' -ErrorAction SilentlyContinue
$proc = Get-Process -Name 'aTrustAgent' -ErrorAction SilentlyContinue | Select-Object -First 1
$adapter = Get-NetAdapter -ErrorAction SilentlyContinue | Where-Object { $_.Name -eq 'aTrustVNIC' -or $_.InterfaceDescription -match 'aTrust' } | Select-Object -First 1
$out = @{ installed = [bool]((Test-Path $installPath) -or $proc); service = ''; adapterName = ''; adapterStatus = '' }
if ($svc) { $out.service = [string]$svc.Status }
if ($adapter) { $out.adapterName = [string]$adapter.Name; $out.adapterStatus = [string]$adapter.Status }
$out | ConvertTo-Json -Compress
`

const emptyStatus = () => ({ installed: false, serviceRunning: false, connected: false, service: '', adapterName: '', adapterStatus: '' })

export function parseAtrustStatus(output) {
  const status = emptyStatus()
  if (!output) return status
  try {
    const parsed = JSON.parse(String(output).trim())
    const data = Array.isArray(parsed) ? parsed[0] : parsed
    if (!data || typeof data !== 'object') return status
    status.installed = !!data.installed
    status.service = typeof data.service === 'string' ? data.service : ''
    status.serviceRunning = /^running$/i.test(status.service)
    status.adapterName = typeof data.adapterName === 'string' ? data.adapterName : ''
    status.adapterStatus = typeof data.adapterStatus === 'string' ? data.adapterStatus : ''
    status.connected = /^(up|connected)$/i.test(status.adapterStatus)
    return status
  } catch { return status }
}

export function atrustMessage(status = emptyStatus()) {
  if (!status.installed) return '未检测到 aTrust 桌面端。如需连接校内网络，请先安装 aTrust。'
  if (!status.serviceRunning) return 'aTrust 已安装，但服务 aTrustService 未运行。请启动 aTrust 后重试。'
  if (status.connected) return `aTrust 已连接${status.adapterName ? `（${status.adapterName}）` : ''}。`
  const adapter = status.adapterName || 'aTrustVNIC'
  const state = status.adapterStatus || '未知'
  return `aTrust 已安装，但 ${adapter} 当前未连接（${state}）。登录时插件会自动唤起 aTrust 并用已保存凭据登录；如出现图形验证码或二次验证，请在 aTrust 桌面端完成验证。`
}

export async function getAtrustStatus() {
  if (process.platform !== 'win32') return emptyStatus()
  try {
    const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PS], { timeout: 6000, windowsHide: true })
    return parseAtrustStatus(stdout)
  } catch { return emptyStatus() }
}

export function parseAtrustLoginResult(output) {
  const lines = String(output || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(lines[i])
      if (parsed && typeof parsed.status === 'string') return parsed
    } catch {}
  }
  return { status: 'error', message: 'aTrust 登录脚本没有返回结果。' }
}

export function runAtrustLoginScript({ username, password, timeoutMs = 70000, scriptPath = LOGIN_SCRIPT } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', scriptPath, '-CredentialStdin',
    ], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    let output = ''
    let settled = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn(value)
    }
    const timer = setTimeout(() => {
      try { child.kill() } catch {}
      finish(reject, Object.assign(new Error('aTrust 自动登录超时。'), { code: 'atrust_timeout' }))
    }, timeoutMs)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => { output += chunk })
    child.stderr.resume()
    child.on('error', error => finish(reject, Object.assign(new Error(`无法运行 aTrust 登录脚本：${error.message}`), { code: 'atrust_login_failed' })))
    child.on('close', () => finish(resolve, parseAtrustLoginResult(output)))
    child.stdin.on('error', () => {})
    child.stdin.end(JSON.stringify({ username, password }))
  })
}

export async function ensureAtrustConnected({
  username, password, timeoutMs,
  getStatus = getAtrustStatus,
  runScript = runAtrustLoginScript,
} = {}) {
  const before = await getStatus().catch(() => emptyStatus())
  if (!before.installed || before.connected || process.platform !== 'win32') return before
  if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
    throw Object.assign(new Error('未找到可用的学校账号密码，无法自动登录 aTrust。'), { code: 'atrust_login_failed' })
  }
  const result = await runScript({ username, password, timeoutMs })
  if (result.status === 'connected' || result.status === 'already_connected') {
    const after = await getStatus().catch(() => emptyStatus())
    if (after.connected) return after
    throw Object.assign(new Error('aTrust 登录脚本已结束，但虚拟网卡仍未连接。'), { code: 'atrust_login_failed' })
  }
  const messages = {
    timeout: 'aTrust 自动登录超时，可能需要完成图形验证码或二次验证。请在 aTrust 桌面端完成验证后重试。',
    window_not_found: '未能打开 aTrust 登录窗口。请确认 aTrust 桌面端可正常启动后重试。',
    no_credentials: '未找到可用的学校账号密码，无法自动登录 aTrust。',
    not_installed: '未检测到 aTrust 桌面端。',
  }
  const detail = messages[result.status]
    || `aTrust 自动登录失败${result.message ? `：${result.message}` : '。'}`
  throw Object.assign(new Error(detail), { code: 'atrust_login_failed' })
}
