import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { saveCredential } from '../lib/vault.mjs'
import { createSession } from '../lib/session.mjs'

async function credentials(t) {
  const dir = await mkdtemp(join(tmpdir(), 'hduchat-session-test-'))
  process.env.HDUCHAT_CREDENTIALS_DIR = dir
  t.after(async () => { await rm(dir, { recursive: true, force: true }); delete process.env.HDUCHAT_CREDENTIALS_DIR })
}

test('expired web session renews once and retries passport', async t => {
  await credentials(t)
  await saveCredential({ session: 'expired-session', appCode: 'mock-app-code' })
  let renewals = 0
  let requests = 0
  const client = createSession({
    fetch: async () => {
      requests++
      if (requests === 1) return new Response('<!doctype html>', { status: 200 })
      assert.equal(requests, 2)
      return Response.json({ access_token: 'new-token' })
    },
    renew: async () => {
      renewals++
      await saveCredential({ session: 'fresh-session', appCode: 'mock-app-code' })
    },
  })
  await client.getToken()
  assert.equal(renewals, 1)
  assert.equal(requests, 2)
})

test('gateway redirect challenge renews once and retries passport', async t => {
  await credentials(t)
  await saveCredential({ session: 'expired-session', appCode: 'mock-app-code' })
  let renewals = 0
  let requests = 0
  const client = createSession({
    fetch: async (url, init) => {
      requests++
      assert.equal(init.redirect, 'manual')
      if (requests === 1) return new Response(null, { status: 302, headers: { location: 'https://vpn.hziee.edu.cn/controller/v1/public/verify' } })
      assert.equal(requests, 2)
      assert.equal(init.headers.get('Cookie'), 'sdp_app_session-443=fresh-session')
      return Response.json({ access_token: 'new-token' })
    },
    renew: async () => {
      renewals++
      await saveCredential({ session: 'fresh-session', appCode: 'mock-app-code' })
    },
  })
  assert.equal(await client.getToken(), 'new-token')
  assert.equal(renewals, 1)
  assert.equal(requests, 2)
})

test('HTML 504 gateway timeout is not mistaken for an expired login', async t => {
  await credentials(t)
  await saveCredential({ session: 'valid-session', appCode: 'mock-app-code', autoLogin: true, username: 'mock', password: 'mock' })
  let renewals = 0
  const client = createSession({
    fetch: async () => new Response('<!doctype html><title>aTrust</title>504', {
      status: 504, headers: { 'content-type': 'text/html; charset=utf-8' },
    }),
    renew: async () => { renewals++ },
  })
  await assert.rejects(client.getToken(), error => error.code === 'upstream_timeout' && /504/.test(error.message) && !error.signIn)
  assert.equal(renewals, 0)
})

test('socket reset is reported as an upstream network failure, not an expired login', async t => {
  await credentials(t)
  await saveCredential({ session: 'valid-session', appCode: 'mock-app-code', autoLogin: true, username: 'mock', password: 'mock' })
  let renewals = 0
  const client = createSession({
    fetch: async () => { throw new TypeError('ECONNRESET: The socket connection was closed unexpectedly.') },
    renew: async () => { renewals++ },
  })
  await assert.rejects(client.getToken(), error => error.code === 'upstream_reset' && /连接被重置/.test(error.message) && !error.signIn)
  assert.equal(renewals, 0)
})

test('chat retries with a fresh bearer token after session renewal', async t => {
  await credentials(t)
  await saveCredential({ session: 'expired-session', appCode: 'mock-app-code', autoLogin: true, username: 'mock', password: 'mock' })
  let renewals = 0
  let chats = 0
  const seen = []
  const client = createSession({
    fetch: async (url, init) => {
      const cookie = init.headers.get('Cookie')
      seen.push(cookie)
      if (url.endsWith('/api/passport')) {
        return Response.json({ access_token: cookie.includes('fresh-session') ? 'fresh-token' : 'old-token' })
      }
      chats++
      assert.equal(url.endsWith('/api/chat-messages'), true)
      if (chats === 1) return new Response('', { status: 401 })
      assert.equal(cookie, 'sdp_app_session-443=fresh-session')
      assert.equal(init.headers.get('Authorization'), 'Bearer fresh-token')
      return new Response('data: {"event":"message","answer":"ok"}\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
    renew: async () => {
      renewals++
      await saveCredential({ session: 'fresh-session', appCode: 'mock-app-code', autoLogin: true, username: 'mock', password: 'mock' })
    },
  })
  const res = await client.chat('hello')
  assert.equal(res.status, 200)
  assert.equal(renewals, 1)
  assert.equal(chats, 2)
  assert.ok(seen.includes('sdp_app_session-443=fresh-session'))
})

test('session without saved automatic login reports the required login method', async t => {
  await credentials(t)
  await saveCredential({ session: 'expired-session', appCode: 'mock-app-code' })
  const { createLogin } = await import('../lib/login.mjs')
  const renew = createLogin({ options: {} })
  await assert.rejects(renew(), /学校账号密码登录（自动续期）/)
})

test('keepalive forces a passport request even when a cached token is valid', async t => {
  await credentials(t)
  await saveCredential({ session: 'valid-session', appCode: 'mock-app-code' })
  let requests = 0
  const client = createSession({
    fetch: async (url, init) => {
      requests++
      assert.equal(url.endsWith('/api/passport'), true)
      assert.equal(init.headers.get('X-App-Code'), 'mock-app-code')
      assert.equal(init.headers.get('Cookie'), 'sdp_app_session-443=valid-session')
      return Response.json({ access_token: `token-${requests}` })
    },
  })
  assert.equal(await client.getToken(), 'token-1')
  await client.keepalive()
  assert.equal(await client.getToken(), 'token-2')
  assert.equal(requests, 2)
})

test('keepalive reports an expired session without automatically renewing', async t => {
  await credentials(t)
  await saveCredential({ session: 'expired-session', appCode: 'mock-app-code' })
  let renewals = 0
  const client = createSession({
    fetch: async () => new Response(null, { status: 302, headers: { location: 'https://vpn.hziee.edu.cn/controller/v1/public/verify' } }),
    renew: async () => { renewals++ },
  })
  await assert.rejects(client.keepalive(), error => error.code === 'login_expired')
  assert.equal(renewals, 0)
})
