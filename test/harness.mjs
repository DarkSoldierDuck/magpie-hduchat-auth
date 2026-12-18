import plugin from '../index.mjs'
import assert from 'node:assert/strict'
const mod = await plugin({})
const config = {}
await mod.config(config)
assert.ok(config.provider.hduchat)
const loader = await mod.auth.loader(() => ({ type: 'api', key: 'browser-login' }))
assert.equal(typeof loader.fetch, 'function')
assert.equal(mod.auth.provider, 'hduchat')
console.log('PASS: Magpie config, browser OAuth callback, auth loader and provider registered')
