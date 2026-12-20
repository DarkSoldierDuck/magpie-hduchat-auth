import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureAtrustConnected, parseAtrustLoginResult, atrustMessage, runAtrustLoginScript } from '../lib/atrust.mjs'
import { saveCredential } from '../lib/vault.mjs'
import { createLogin } from '../lib/login.mjs'

const offline = { installed: true, serviceRunning: true, connected: false, service: 'Running', adapterName: 'aTrustVNIC', adapterStatus: 'Disconnected' }
const online = { ...offline, connected: true, adapterStatus: 'Up' }

test('aTrust login result parser reads the final JSON line', () => {
  assert.deepEqual(parseAtrustLoginResult('noise\n{"status":"connected","adapter":"aTrustVNIC"}\n'), { status: 'connected', adapter: 'aTrustVNIC' })
  assert.equal(parseAtrustLoginResult('not json').status, 'error')
})

test('ensureAtrustConnected skips the script when already connected and logs in when offline', async () => {
  let calls = 0
  const already = await ensureAtrustConnected({
    username: 'mock-user', password: 'mock-password',
    getStatus: async () => online,
    runScript: async () => { calls++; return { status: 'connected' } },
  })
  assert.equal(already.connected, true)
  assert.equal(calls, 0)

  let seen = null
  let statusCalls = 0
  const connected = await ensureAtrustConnected({
    username: 'mock-user', password: 'mock-password',
    getStatus: async () => (++statusCalls === 1 ? offline : online),
    runScript: async input => { seen = input; return { status: 'connected' } },
  })
  assert.equal(connected.connected, true)
  assert.equal(seen.username, 'mock-user')
  assert.equal(seen.password, 'mock-password')
  assert.equal(statusCalls, 2)
})

test('ensureAtrustConnected reports verification timeout without exposing the password', async () => {
  const secret = 'not-a-real-secret'
  await assert.rejects(
    ensureAtrustConnected({
      username: 'mock-user', password: secret,
      getStatus: async () => offline,
      runScript: async () => ({ status: 'timeout' }),
    }),
    error => error.code === 'atrust_login_failed' && /图形验证码或二次验证/.test(error.message) && !error.message.includes(secret),
  )
})

test('offline aTrust message mentions automatic login instead of requiring manual setup', () => {
  const message = atrustMessage(offline)
  assert.match(message, /未连接/)
  assert.match(message, /自动唤起 aTrust/)
})

test('ensureAtrustConnected fails when the script claims connected but the adapter is still down', async () => {
  await assert.rejects(
    ensureAtrustConnected({
      username: 'mock-user', password: 'mock-password',
      getStatus: async () => offline,
      runScript: async () => ({ status: 'connected' }),
    }),
    error => error.code === 'atrust_login_failed' && /虚拟网卡仍未连接/.test(error.message),
  )
})

test('runAtrustLoginScript sends credentials over stdin, never as argv', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'hduchat-atrust-script-'))
  t.after(async () => { await rm(dir, { recursive: true, force: true }) })
  const script = join(dir, 'fake-login.ps1')
  await writeFile(script, [
    'param([switch]$CredentialStdin)',
    '$raw = [Console]::In.ReadToEnd()',
    '$c = $raw | ConvertFrom-Json',
    'if ($CredentialStdin -and $c.username -and $c.password) { Write-Output (@{ status = "connected"; adapter = "aTrustVNIC" } | ConvertTo-Json -Compress) } else { Write-Output (@{ status = "no_credentials" } | ConvertTo-Json -Compress) }',
  ].join('\n'))
  const secret = 'not-a-real-secret'
  const result = await runAtrustLoginScript({ username: 'mock-user', password: secret, scriptPath: script })
  assert.equal(result.status, 'connected')
  assert.equal(JSON.stringify(result).includes(secret), false)
})

test('automatic renewal runs aTrust login first and preserves its failure message', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'hduchat-atrust-test-'))
  process.env.HDUCHAT_CREDENTIALS_DIR = dir
  t.after(async () => { await rm(dir, { recursive: true, force: true }); delete process.env.HDUCHAT_CREDENTIALS_DIR })
  await saveCredential({ session: 'expired-session', appCode: 'mock-app-code', username: 'mock-user', password: 'not-a-real-secret', autoLogin: true })
  let called = 0
  const renew = createLogin({
    options: {},
    ensureAtrust: async input => {
      called++
      assert.equal(input.username, 'mock-user')
      throw Object.assign(new Error('aTrust 自动登录超时，可能需要完成图形验证码或二次验证。请在 aTrust 桌面端完成验证后重试。'), { code: 'atrust_login_failed' })
    },
  })
  await assert.rejects(
    renew(),
    error => error.code === 'login_expired' && /aTrust 自动登录超时/.test(error.message) && !/浏览器手动登录/.test(error.message),
  )
  assert.equal(called, 1)
})