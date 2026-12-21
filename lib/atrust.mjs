import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { loginAtrustInBackground } from './atrust-bg.mjs'

const exec = promisify(execFile)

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
  return `aTrust 已安装，但 ${adapter} 当前未连接（${state}）。登录时插件会在后台自动登录 aTrust，不会弹出登录窗口；仅在需要图形验证码或二次验证时，才需要先在 aTrust 桌面端完成一次验证。`
}

export async function getAtrustStatus() {
  if (process.platform !== 'win32') return emptyStatus()
  try {
    const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PS], { timeout: 6000, windowsHide: true })
    return parseAtrustStatus(stdout)
  } catch { return emptyStatus() }
}

export async function ensureAtrustConnected({
  username, password, timeoutMs = 70000, portalUrl,
  getStatus = getAtrustStatus,
  runScript = loginAtrustInBackground,
} = {}) {
  const before = await getStatus().catch(() => emptyStatus())
  if (!before.installed || before.connected || process.platform !== 'win32') return before
  if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
    throw Object.assign(new Error('未找到可用的学校账号密码，无法自动登录 aTrust。'), { code: 'atrust_login_failed' })
  }
  let result
  try {
    result = await runScript({ username, password, timeoutMs, portalUrl, getStatus })
  } catch (error) {
    if (error?.code === 'atrust_captcha_required') result = { status: 'captcha_required' }
    else if (error?.code === 'atrust_timeout') result = { status: 'timeout' }
    else if (error?.code === 'atrust_local_service_unavailable') result = { status: 'local_service_unavailable' }
    else result = { status: 'error', message: error?.message }
  }
  if (result.status === 'connected' || result.status === 'already_connected') {
    const after = await getStatus().catch(() => emptyStatus())
    if (after.connected) return after
    throw Object.assign(new Error('aTrust 自动登录已结束，但虚拟网卡仍未连接。'), { code: 'atrust_login_failed' })
  }
  const messages = {
    timeout: 'aTrust 自动登录超时，可能需要完成图形验证码或二次验证。请先在 aTrust 桌面端完成一次验证后重试。',
    captcha_required: 'aTrust 后台登录需要图形验证码或二次验证。请先在 aTrust 桌面端完成一次登录以建立信任设备，之后即可继续纯后台自动登录。',
    local_service_unavailable: '未找到 aTrust 本地登录服务。请确认 aTrust 服务正在运行后重试。',
    no_credentials: '未找到可用的学校账号密码，无法自动登录 aTrust。',
    not_installed: '未检测到 aTrust 桌面端。',
  }
  const detail = messages[result.status]
    || `aTrust 后台自动登录失败${result.message ? `：${result.message}` : '。'}`
  throw Object.assign(new Error(detail), { code: 'atrust_login_failed' })
}