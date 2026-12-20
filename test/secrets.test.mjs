import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { saveCredential, loadCredential, clearCredential } from '../lib/vault.mjs'
import { clearAllSecrets, listSecretArtifacts } from '../lib/secrets.mjs'
import { parseAtrustStatus, atrustMessage } from '../lib/atrust.mjs'
import plugin from '../index.mjs'

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'hduchat-secret-test-'))
  const credentials = join(root, 'credentials')
  const temp = join(root, 'temp')
  mkdirSync(temp, { recursive: true })
  const old = { HDUCHAT_CREDENTIALS_DIR: process.env.HDUCHAT_CREDENTIALS_DIR, HDUCHAT_TMP_DIR: process.env.HDUCHAT_TMP_DIR }
  process.env.HDUCHAT_CREDENTIALS_DIR = credentials
  process.env.HDUCHAT_TMP_DIR = temp
  t.after(() => {
    if (old.HDUCHAT_CREDENTIALS_DIR === undefined) delete process.env.HDUCHAT_CREDENTIALS_DIR
    else process.env.HDUCHAT_CREDENTIALS_DIR = old.HDUCHAT_CREDENTIALS_DIR
    if (old.HDUCHAT_TMP_DIR === undefined) delete process.env.HDUCHAT_TMP_DIR
    else process.env.HDUCHAT_TMP_DIR = old.HDUCHAT_TMP_DIR
    rmSync(root, { recursive: true, force: true })
  })
  return { root, credentials, temp }
}

test('credential uses one versioned account record and clears DPAPI files', async t => {
  const { credentials } = setup(t)
  await saveCredential({ session: 'mock-session', appCode: 'mock-app-code', username: 'mock-user', password: 'mock-password', autoLogin: true })
  const record = await loadCredential()
  assert.equal(record.version, 1)
  assert.equal(record.accountId, 'hduchat')
  assert.equal(record.autoLogin, true)
  assert.ok(record.savedAt)
  writeFileSync(join(credentials, 'credential.bin.999.tmp'), 'stale-tmp')
  const report = await clearCredential()
  assert.equal(report.ok, undefined)
  assert.equal(report.leftovers.length, 0)
  assert.equal(existsSync(join(credentials, 'credential.bin')), false)
  assert.equal(existsSync(join(credentials, 'credential.bin.999.tmp')), false)
  assert.equal(existsSync(credentials), false)
  assert.equal(await loadCredential(), null)
})

test('clearAllSecrets removes vault, debug log, temp profiles and resets memory caches', async t => {
  const { credentials, temp } = setup(t)
  await saveCredential({ session: 'mock-session', appCode: 'mock-app-code' })
  mkdirSync(join(credentials, 'ignore'), { recursive: true })
  writeFileSync(join(credentials, 'credential.bin.123.tmp'), 'stale')
  mkdirSync(join(temp, 'hduchat-login-old1'), { recursive: true })
  writeFileSync(join(temp, 'hduchat-login-old1', 'Cookies'), 'synthetic-cookie-data')
  writeFileSync(join(temp, 'hduchat-login-debug.log'), 'synthetic log')
  writeFileSync(join(temp, 'keep.txt'), 'keep')
  mkdirSync(join(temp, 'other-dir'), { recursive: true })

  const listed = await listSecretArtifacts()
  assert.equal(listed.vault.some(x => x.path.endsWith('credential.bin')), true)
  assert.equal(listed.vault.some(x => x.path.endsWith('.tmp')), true)
  assert.equal(listed.temp.some(x => x.path.endsWith('hduchat-login-old1')), true)
  assert.equal(listed.temp.some(x => x.path.endsWith('hduchat-login-debug.log')), true)

  let memoryCleared = 0
  const report = await clearAllSecrets({
    session: { clearCache() { memoryCleared++ } },
    login: { clear() { memoryCleared++ } },
  })
  assert.equal(report.ok, true)
  assert.equal(report.leftovers.length, 0)
  assert.equal(memoryCleared, 2)
  assert.equal(existsSync(join(credentials, 'credential.bin')), false)
  assert.equal(existsSync(join(credentials, 'credential.bin.123.tmp')), false)
  assert.equal(existsSync(join(temp, 'hduchat-login-old1')), false)
  assert.equal(existsSync(join(temp, 'hduchat-login-debug.log')), false)
  assert.equal(existsSync(join(temp, 'keep.txt')), true)
  assert.equal(existsSync(join(temp, 'other-dir')), true)
})

test('aTrust status parser reports connected, offline and missing states', () => {
  const connected = parseAtrustStatus(JSON.stringify({ installed: true, service: 'Running', adapterName: 'aTrustVNIC', adapterStatus: 'Up' }))
  assert.equal(connected.connected, true)
  assert.equal(connected.serviceRunning, true)
  assert.match(atrustMessage(connected), /已连接/)
  const offline = parseAtrustStatus(JSON.stringify({ installed: true, service: 'Running', adapterName: 'aTrustVNIC', adapterStatus: 'Disconnected' }))
  assert.equal(offline.connected, false)
  assert.match(atrustMessage(offline), /未连接/)
  assert.match(atrustMessage(parseAtrustStatus('')), /未检测到 aTrust/)
})

test('plugin exposes multi-account usage actions, skips saved credential prompts, and clears local secrets', async t => {
  const { temp } = setup(t)
  await saveCredential({ session: 'mock-session', appCode: 'mock-app-code', username: 'mock-user', password: 'mock-password', autoLogin: true })
  mkdirSync(join(temp, 'hduchat-login-action'), { recursive: true })
  writeFileSync(join(temp, 'hduchat-login-action', 'Cookies'), 'synthetic')
  writeFileSync(join(temp, 'hduchat-login-debug.log'), 'synthetic')

  const mod = await plugin({})
  assert.equal(mod.auth.single, undefined)
  assert.equal(mod.auth.methods.length, 1)
  const method = mod.auth.methods[0]
  assert.equal(method.prompts.every(p => p.condition({ loginMode: 'auto' }) === false), true)
  const cfg = {}
  await mod.config(cfg)
  assert.equal(cfg.provider.hduchat.name, '杭电信工上网')
  const usage = await mod.auth.usage()
  assert.deepEqual(usage.actions.map(a => a.id), ['clear-local-credentials', 'check-atrust'])
  assert.match(await mod.auth.action(null, null, { id: 'check-atrust' }).then(r => r.message), /aTrust/)
  const result = await mod.auth.action(null, null, { id: 'clear-local-credentials' })
  assert.match(result.message, /已清除/)
  assert.equal(method.prompts[0].condition({}) === true, true)
  assert.equal(method.prompts[1].condition({ loginMode: 'auto' }) === true, true)
  assert.equal(method.prompts[1].condition({ loginMode: 'manual' }) === false, true)
  assert.equal(await loadCredential(), null)
  assert.equal(existsSync(join(temp, 'hduchat-login-action')), false)
  await assert.rejects(() => mod.auth.action(null, null, { id: 'unknown' }), /未知/)
})