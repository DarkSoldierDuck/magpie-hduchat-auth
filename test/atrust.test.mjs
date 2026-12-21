import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, privateDecrypt, constants } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureAtrustConnected, atrustMessage } from '../lib/atrust.mjs'
import { encryptAtrustPassword, filterTrustCookies, parseLocalServicePorts } from '../lib/atrust-bg.mjs'
import { saveCredential } from '../lib/vault.mjs'
import { createLogin } from '../lib/login.mjs'

const offline = { installed: true, serviceRunning: true, connected: false, service: 'Running', adapterName: 'aTrustVNIC', adapterStatus: 'Disconnected' }
const online = { ...offline, connected: true, adapterStatus: 'Up' }

test('background RSA encryption matches the aTrust gateway hex format', () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const jwk = publicKey.export({ format: 'jwk' })
  const modulusHex = Buffer.from(jwk.n, 'base64url').toString('hex')
  const secret = 'not-a-real-secret'
  const encrypted = encryptAtrustPassword(modulusHex, jwk.e, secret, 'rand123')
  assert.match(encrypted, /^[0-9a-f]{512}$/)
  const plain = privateDecrypt({ key: privateKey, padding: constants.RSA_PKCS1_PADDING }, Buffer.from(encrypted, 'hex')).toString('utf8')
  assert.equal(plain, `${secret}_rand123`)
})

test('aTrust trust cookie filter keeps only persistent device cookies', () => {
  assert.deepEqual(filterTrustCookies({ tid: 't', 'tid.sig': 's', lang: 'zh-CN', sid: 'do-not-keep', empty: '' }), { lang: 'zh-CN', tid: 't', 'tid.sig': 's' })
})

test('aTrust local port parser reads PowerShell output', () => {
  assert.deepEqual(parseLocalServicePorts('54631\r\n54630\r\n54631\r\nbad\r\n'), [54631, 54630])
})

test('ensureAtrustConnected skips login when already connected and logs in when offline', async () => {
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

test('offline aTrust message describes background login instead of opening a window', () => {
  const message = atrustMessage(offline)
  assert.match(message, /未连接/)
  assert.match(message, /后台自动登录 aTrust/)
  assert.doesNotMatch(message, /唤起/)
})

test('ensureAtrustConnected reports captcha-required without exposing the password', async () => {
  const secret = 'not-a-real-secret'
  await assert.rejects(
    ensureAtrustConnected({
      username: 'mock-user', password: secret,
      getStatus: async () => offline,
      runScript: async () => ({ status: 'captcha_required' }),
    }),
    error => error.code === 'atrust_login_failed' && /图形验证码或二次验证/.test(error.message) && !error.message.includes(secret),
  )
})

test('ensureAtrustConnected fails when the login claims connected but the adapter is still down', async () => {
  await assert.rejects(
    ensureAtrustConnected({
      username: 'mock-user', password: 'mock-password',
      getStatus: async () => offline,
      runScript: async () => ({ status: 'connected' }),
    }),
    error => error.code === 'atrust_login_failed' && /虚拟网卡仍未连接/.test(error.message),
  )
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