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

test('session without saved automatic login reports the required login method', async t => {
  await credentials(t)
  await saveCredential({ session: 'expired-session', appCode: 'mock-app-code' })
  const { createLogin } = await import('../lib/login.mjs')
  const renew = createLogin({ options: {} })
  await assert.rejects(renew(), /自动重新登录（加密保存密码）/)
})
