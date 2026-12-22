import test from 'node:test'
import assert from 'node:assert/strict'
import { createKeepalive } from '../lib/keepalive.mjs'

const autoCred = { session: 'mock-session', appCode: 'mock-app', autoLogin: true, username: 'mock', password: 'mock' }

test('keepalive refreshes a valid session without renewing', async () => {
  let kept = 0
  let renewed = 0
  const keepalive = createKeepalive({
    session: { keepalive: async () => { kept++ } },
    renew: async () => { renewed++ },
    getStatus: async () => ({ installed: true, connected: true }),
    load: async () => autoCred,
  })
  assert.deepEqual(await keepalive.tick(), { action: 'kept' })
  assert.equal(kept, 1)
  assert.equal(renewed, 0)
})

test('keepalive reconnects aTrust and renews the session after a timeout', async () => {
  let renewed = 0
  const keepalive = createKeepalive({
    session: { keepalive: async () => { throw Object.assign(new Error('expired'), { code: 'login_expired', status: 401 }) } },
    renew: async () => { renewed++ },
    getStatus: async () => ({ installed: true, connected: true }),
    load: async () => autoCred,
  })
  assert.deepEqual(await keepalive.tick(), { action: 'renewed', reason: 'session_expired' })
  assert.equal(renewed, 1)
})

test('keepalive renews directly when the aTrust adapter is down', async () => {
  let kept = 0
  let renewed = 0
  const keepalive = createKeepalive({
    session: { keepalive: async () => { kept++ } },
    renew: async () => { renewed++ },
    getStatus: async () => ({ installed: true, connected: false }),
    load: async () => autoCred,
  })
  assert.deepEqual(await keepalive.tick(), { action: 'renewed', reason: 'atrust_disconnected' })
  assert.equal(kept, 0)
  assert.equal(renewed, 1)
})

test('keepalive does not relaunch login for a transient upstream error', async () => {
  let renewed = 0
  const keepalive = createKeepalive({
    session: { keepalive: async () => { throw Object.assign(new Error('504'), { code: 'upstream_timeout', status: 504 }) } },
    renew: async () => { renewed++ },
    getStatus: async () => ({ installed: true, connected: true }),
    load: async () => autoCred,
  })
  assert.equal((await keepalive.tick()).action, 'transient')
  assert.equal(renewed, 0)
})

test('keepalive backs off after a failed renewal', async () => {
  let clock = 1000
  let renewed = 0
  const keepalive = createKeepalive({
    session: { keepalive: async () => { throw Object.assign(new Error('expired'), { code: 'login_expired' }) } },
    renew: async () => { renewed++; throw new Error('captcha required') },
    getStatus: async () => ({ installed: true, connected: false }),
    load: async () => autoCred,
    now: () => clock,
    retryMs: 5000,
  })
  assert.equal((await keepalive.tick()).action, 'error')
  assert.equal(renewed, 1)
  assert.deepEqual(await keepalive.tick(), { action: 'cooldown' })
  assert.equal(renewed, 1)
  clock += 5001
  await keepalive.tick()
  assert.equal(renewed, 2)
})

test('keepalive stays idle when no credential exists', async () => {
  let renewed = 0
  const keepalive = createKeepalive({
    session: { keepalive: async () => { throw new Error('should not run') } },
    renew: async () => { renewed++ },
    getStatus: async () => ({ installed: true, connected: false }),
    load: async () => null,
  })
  assert.deepEqual(await keepalive.tick(), { action: 'idle' })
  assert.equal(renewed, 0)
})