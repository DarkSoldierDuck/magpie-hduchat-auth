import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createPublicKey, publicEncrypt, constants, randomBytes } from 'node:crypto'
import { copyFile, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import https from 'node:https'
import { credentialsDir } from './options.mjs'

const exec = promisify(execFile)
const DEFAULT_PORTAL = 'https://vpn.hziee.edu.cn'
const QS = 'clientType=SDPClient&platform=Windows&lang=zh-CN'
const TRUST_COOKIE_NAMES = ['lang', 'language', 'tid', 'tid.sig']
const TRUST_FILE = 'atrust-trust.json'
const ATRUST_APP = 'C:\\Program Files (x86)\\Sangfor\\aTrust'
const ATRUST_COOKIE_DB = join(process.env.APPDATA || '', 'Sangfor', 'aTrust', 'AppCache', 'Cookies')
const LOCAL_SERVICE_PROBE_PATH = '/v1/service/getEnv'
const START_ALREADY_LOGINED = 11119054

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function traceId() {
  return randomBytes(4).toString('hex')
}

function sanitizeMessage(value) {
  return String(value || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 240)
}

function cookieHeader(jar) {
  return Object.entries(jar).map(([name, value]) => `${name}=${value}`).join('; ')
}

function saveCookies(jar, response) {
  for (const line of response.headers.getSetCookie?.() || []) {
    const pair = line.split(';')[0]
    const index = pair.indexOf('=')
    if (index > 0) jar[pair.slice(0, index).trim()] = pair.slice(index + 1).trim()
  }
}

export function filterTrustCookies(source = {}) {
  const out = {}
  for (const name of TRUST_COOKIE_NAMES) {
    if (typeof source[name] === 'string' && source[name]) out[name] = source[name]
  }
  return out
}

export function parseLocalServicePorts(output) {
  const ports = []
  for (const token of String(output || '').split(/\s+/)) {
    const port = Number(token)
    if (Number.isInteger(port) && port > 0 && port < 65536 && !ports.includes(port)) ports.push(port)
  }
  return ports
}

export async function readAtrustVersion() {
  try {
    const text = await readFile(join(ATRUST_APP, 'aTrustTray', 'resources', 'app', 'package.json'), 'utf8')
    const version = JSON.parse(text)?.version
    if (typeof version === 'string' && /^\d+(\.\d+)+$/.test(version)) return version
  } catch {}
  return '2.5.16.20'
}

export function buildAtrustUserAgent(version = '2.5.16.20') {
  return `Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) aTrustTray/${version} Chrome/87.0.4280.141 Electron/11.5.0 Safari/537.36 aTrustTray-Windows-Plat SPCClientType`
}

async function loadSavedTrustCookies() {
  try {
    const file = join(credentialsDir(), TRUST_FILE)
    const data = JSON.parse(await readFile(file, 'utf8'))
    return filterTrustCookies(data)
  } catch { return {} }
}

async function loadAtrustCookieDbCookies(host) {
  if (process.platform !== 'win32' || !existsSync(ATRUST_COOKIE_DB)) return {}
  const copy = join(tmpdir(), `hduchat-atrust-cookies-${process.pid}-${Date.now()}.sqlite`)
  const originalEmitWarning = process.emitWarning
  try {
    await copyFile(ATRUST_COOKIE_DB, copy)
    process.emitWarning = () => {}
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(copy, { readOnly: true })
    try {
      const rows = db.prepare('select name, value from cookies where (host_key = ? or host_key = ?) and length(value) > 0').all(host, `.${host}`)
      const out = {}
      for (const row of rows) {
        if (TRUST_COOKIE_NAMES.includes(row.name) && typeof row.value === 'string' && row.value) out[row.name] = row.value
      }
      return out
    } finally { db.close() }
  } catch {
    return {}
  } finally {
    process.emitWarning = originalEmitWarning
    try { await unlink(copy) } catch {}
  }
}

export async function loadTrustCookies(host) {
  const saved = await loadSavedTrustCookies()
  const fromAtrust = await loadAtrustCookieDbCookies(host)
  return { ...saved, ...fromAtrust }
}

async function saveTrustCookies(jar) {
  const trust = filterTrustCookies(jar)
  if (!Object.keys(trust).length) return
  try {
    const dir = credentialsDir()
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const file = join(dir, TRUST_FILE)
    const temp = `${file}.${process.pid}.tmp`
    await writeFile(temp, JSON.stringify(trust), { mode: 0o600 })
    await rename(temp, file)
  } catch {}
}

const LIST_PORTS_PS = `
$ErrorActionPreference = 'SilentlyContinue'
$pids = @(Get-Process -Name 'aTrustAgent' -ErrorAction SilentlyContinue | ForEach-Object { $_.Id })
if ($pids.Count -eq 0) { exit 0 }
Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue |
  Where-Object { $pids -contains $_.OwningProcess -and ($_.LocalAddress -eq '127.0.0.1' -or $_.LocalAddress -eq '::1') } |
  Select-Object -ExpandProperty LocalPort -Unique
`

async function listLocalServicePorts() {
  try {
    const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', LIST_PORTS_PS], { timeout: 6000, windowsHide: true })
    return parseLocalServicePorts(stdout)
  } catch { return [] }
}

function probLocalPort(port, timeoutMs = 1200) {
  return new Promise(resolve => {
    const payload = Buffer.from('{}')
    const req = https.request({
      host: '127.0.0.1', port, path: LOCAL_SERVICE_PROBE_PATH, method: 'POST', rejectUnauthorized: false, timeout: timeoutMs,
      headers: { 'Content-Type': 'text/plain;charset=UTF-8;application/json', 'Content-Length': payload.length },
    }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => {
        try {
          const json = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          resolve(typeof json?.code === 'number')
        } catch { resolve(false) }
      })
    })
    req.on('timeout', () => { req.destroy(); resolve(false) })
    req.on('error', () => resolve(false))
    req.end(payload)
  })
}

export async function findLocalServicePort() {
  const ports = await listLocalServicePorts()
  for (const port of ports) {
    if (await probLocalPort(port)) return port
  }
  throw Object.assign(new Error('未找到 aTrust 本地登录服务。请确认 aTrust 服务正在运行。'), { code: 'atrust_local_service_unavailable' })
}

function localPost(port, base, ua, cfg, path, data, timeoutMs = 20000) {
  const wrapped = {
    addr: base, type: 'web', guid: cfg?.guid || '', lang: 'zh-CN',
    sdpTraceId: traceId(), token: '', data,
  }
  const payload = Buffer.from(JSON.stringify(wrapped))
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: '127.0.0.1', port, path, method: 'POST', rejectUnauthorized: false, timeout: timeoutMs,
      headers: {
        'User-Agent': ua, 'Content-Type': 'text/plain;charset=UTF-8;application/json',
        'Content-Length': payload.length,
      },
    }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json
        try { json = JSON.parse(text) } catch { json = { code: -1, message: sanitizeMessage(text) } }
        resolve({ status: res.statusCode, json })
      })
    })
    req.on('timeout', () => req.destroy(Object.assign(new Error('aTrust 本地服务响应超时。'), { code: 'atrust_timeout' })))
    req.on('error', reject)
    req.end(payload)
  })
}

async function remoteRequest(base, jar, ua, path, { method = 'GET', body, headers = {}, timeoutMs = 15000 } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { 'User-Agent': ua, Cookie: cookieHeader(jar), ...headers },
    body,
    signal: AbortSignal.timeout(timeoutMs),
  })
  saveCookies(jar, res)
  const text = await res.text()
  let json
  try { json = JSON.parse(text) }
  catch { json = { code: -1, message: sanitizeMessage(text), raw: text.slice(0, 300) } }
  return { status: res.status, json }
}

function exponentBytes(exp = '65537') {
  const text = String(exp).trim()
  if (/^\d+$/.test(text)) {
    let e = BigInt(text)
    if (e <= 0n) e = 65537n
    const bytes = []
    while (e > 0n) { bytes.unshift(Number(e & 0xffn)); e >>= 8n }
    return Buffer.from(bytes)
  }
  const bytes = Buffer.from(text, 'base64url')
  return bytes.length ? bytes : Buffer.from([1, 0, 1])
}

export function encryptAtrustPassword(pubKey, pubKeyExp, password, antiReplayRand) {
  const raw = String(pubKey || '').trim()
  let key
  if (/^[0-9a-f]+$/i.test(raw) && raw.length % 2 === 0) {
    const n = Buffer.from(raw, 'hex').toString('base64url')
    const e = exponentBytes(pubKeyExp).toString('base64url')
    key = createPublicKey({ key: { kty: 'RSA', n, e }, format: 'jwk' })
  } else {
    const body = raw.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '')
    const pem = raw.includes('BEGIN') ? raw : `-----BEGIN PUBLIC KEY-----\n${body.match(/.{1,64}/g)?.join('\n') || body}\n-----END PUBLIC KEY-----`
    key = createPublicKey(pem)
  }
  const plain = Buffer.from(`${password}_${antiReplayRand}`, 'utf8')
  return publicEncrypt({ key, padding: constants.RSA_PKCS1_PADDING }, plain).toString('hex')
}

function loginTarget(cfg) {
  const list = Array.isArray(cfg?.authServerInfoList) ? cfg.authServerInfoList : []
  const entry = list.find(item => item?.authType === 'auth/psw' && item?.loginDomain)
  return entry?.loginDomain || 'ShenLan'
}

async function requireLocalOk(promise, label) {
  const res = await promise
  if (res?.json?.code !== 0) {
    throw Object.assign(new Error(`${label}失败：${sanitizeMessage(res?.json?.message || '未知错误')}`), { code: 'atrust_login_failed' })
  }
  return res.json
}

function isAlreadyLoginResponse(json) {
  return json?.code === START_ALREADY_LOGINED || /已(经)?登录/.test(String(json?.message || ''))
}

export async function loginAtrustInBackground({
  username, password, portalUrl = DEFAULT_PORTAL, timeoutMs = 70000,
  getStatus,
} = {}) {
  const deadline = Date.now() + Math.max(5000, timeoutMs)
  const base = String(portalUrl || DEFAULT_PORTAL).replace(/\/+$/, '')
  const host = new URL(base).hostname
  try {
    const version = await readAtrustVersion()
    const ua = buildAtrustUserAgent(version)
    const jar = await loadTrustCookies(host)
    const port = await findLocalServicePort()

    const cfg1 = await remoteRequest(base, jar, ua, `/passport/v1/public/authConfig?${QS}&rnd=${Date.now()}`)
    if (cfg1.json.code !== 0 || !cfg1.json.data) {
      throw Object.assign(new Error(`获取 aTrust 认证配置失败：${sanitizeMessage(cfg1.json.message)}`), { code: 'atrust_login_failed' })
    }
    const cfg2 = await remoteRequest(base, jar, ua, `/passport/v1/public/authConfig?${QS}&needTicket=1&mod=1&rnd=${Date.now()}`)
    const cfg = cfg2.json.data || cfg1.json.data

    await localPost(port, base, ua, cfg, '/v1/service/init', {
      verifyCode: cfg.clientVerifyCode || '', pubKey: cfg.pubKey || '',
      disAllowSecurityRiskPopup: 1, disAllowAntiUninstallPopup: 1,
    })
    await requireLocalOk(localPost(port, base, ua, cfg, '/v1/service/checkMITMAttack', {
      antiMITMAttackData: cfg.antiMITMAttackData || {}, csrfToken: cfg.security?.csrfToken || '',
    }), 'aTrust 安全检查')
    const envJson = await requireLocalOk(localPost(port, base, ua, cfg, '/v1/service/getEnv', {
      antiMITMAttackData: cfg.antiMITMAttackData || {},
    }), 'aTrust 获取环境')
    const envHeader = envJson.data?.encryptEnv || ''
    if (!envHeader) throw Object.assign(new Error('aTrust 本地服务未返回环境凭据。'), { code: 'atrust_login_failed' })

    const encrypted = encryptAtrustPassword(cfg.pubKey, cfg.pubKeyExp, password, cfg.antiReplayRand)
    const account = String(username).trim()
    const domain = loginTarget(cfg)
    const psw = await remoteRequest(base, jar, ua, `/passport/v1/auth/psw?${QS}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json;charset=utf-8',
        'x-csrf-token': cfg.security?.csrfToken || '',
        'x-sdp-traceid': traceId(),
        'x-sdp-env': envHeader,
      },
      body: JSON.stringify({
        username: account.includes('@') ? account : `${account}@${domain}`,
        password: encrypted,
        rememberPwd: '0',
      }),
      timeoutMs: 15000,
    })
    if (psw.json.code !== 0) {
      const message = sanitizeMessage(psw.json.message)
      if (/图形验证码|验证码/.test(message) || psw.json.data?.graphCheckCodeEnable) {
        throw Object.assign(new Error('aTrust 要求图形验证码。'), { code: 'atrust_captcha_required' })
      }
      throw Object.assign(new Error(`aTrust 密码认证失败：${message || '未知错误'}`), { code: 'atrust_login_failed' })
    }
    const loginData = psw.json.data || {}
    await saveTrustCookies(jar)

    if (loginData.env?.need) {
      await requireLocalOk(localPost(port, base, ua, cfg, '/v1/service/reportEnvBeforeLogin', {
        ticket: loginData.ticket || '',
        timing: loginData.env?.timing || 'pre-login',
        antiMITMAttackData: cfg.antiMITMAttackData || {},
      }), 'aTrust 登录前环境上报')
    }

    let nextService = loginData.nextService || ''
    let authCheckData = {}
    if (nextService === 'auth/authCheck') {
      const check = await remoteRequest(base, jar, ua, `/passport/v1/auth/authCheck?${QS}&rnd=${Date.now()}`)
      if (check.json.code !== 0) {
        throw Object.assign(new Error(`aTrust 登录校验失败：${sanitizeMessage(check.json.message)}`), { code: 'atrust_login_failed' })
      }
      authCheckData = check.json.data || {}
      nextService = authCheckData.nextService || ''
    }
    if (nextService) {
      throw Object.assign(new Error(`aTrust 仍需后续认证步骤（${sanitizeMessage(nextService)}）。`), { code: 'atrust_login_failed' })
    }

    await remoteRequest(base, jar, ua, `/passport/v1/user/onlineInfo?${QS}&rnd=${Date.now()}`).catch(() => {})

    let sidTicket = authCheckData.sidTicket || loginData.sidTicket || ''
    if (!sidTicket) {
      const exchange = await remoteRequest(base, jar, ua, `/passport/v1/public/ticketExchange?${QS}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json;charset=utf-8',
          'x-csrf-token': cfg.security?.csrfToken || '',
          'x-sdp-traceid': traceId(),
        },
        body: '{}',
      })
      if (exchange.json.code !== 0 || !exchange.json.data?.sidTicket) {
        throw Object.assign(new Error(`aTrust 获取登录票据失败：${sanitizeMessage(exchange.json.message)}`), { code: 'atrust_login_failed' })
      }
      sidTicket = exchange.json.data.sidTicket
    }

    const start = await localPost(port, base, ua, cfg, '/v1/service/start', { sidTicket })
    if (start.json.code !== 0 && !isAlreadyLoginResponse(start.json)) {
      throw Object.assign(new Error(`aTrust 启动隧道失败：${sanitizeMessage(start.json.message || '未知错误')}`), { code: 'atrust_login_failed' })
    }
    await saveTrustCookies(jar)

    if (typeof getStatus === 'function') {
      const waitUntil = Math.min(deadline, Date.now() + 25000)
      while (Date.now() < waitUntil) {
        const status = await getStatus().catch(() => null)
        if (status?.connected) return { status: 'connected' }
        await sleep(500)
      }
      return { status: 'timeout' }
    }
    return { status: 'connected' }
  } catch (error) {
    const code = error?.code
    if (code === 'atrust_captcha_required') return { status: 'captcha_required' }
    if (code === 'atrust_local_service_unavailable') return { status: 'local_service_unavailable' }
    if (code === 'atrust_timeout' || error?.name === 'TimeoutError' || error?.name === 'AbortError') return { status: 'timeout' }
    return { status: 'error', message: sanitizeMessage(error?.message) }
  }
}