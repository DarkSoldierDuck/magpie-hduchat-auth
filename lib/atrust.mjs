import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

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
  if (!status.installed) return '未检测到 aTrust 桌面端。该客户端没有账号密码自动登录接口，插件只做只读状态检测。'
  if (!status.serviceRunning) return 'aTrust 已安装，但服务 aTrustService 未运行。桌面端不支持由插件自动提交账号密码，请先手动打开并连接 aTrust。'
  if (status.connected) return `aTrust 已连接${status.adapterName ? `（${status.adapterName}）` : ''}。`
  const adapter = status.adapterName || 'aTrustVNIC'
  const state = status.adapterStatus || '未知'
  return `aTrust 已安装，但 ${adapter} 当前未连接（${state}）。桌面端不支持由插件自动提交账号密码；如杭电 AI 需要校内网络，请先手动连接 aTrust。`
}

export async function getAtrustStatus() {
  if (process.platform !== 'win32') return emptyStatus()
  try {
    const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PS], { timeout: 6000, windowsHide: true })
    return parseAtrustStatus(stdout)
  } catch { return emptyStatus() }
}