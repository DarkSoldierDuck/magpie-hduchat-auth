import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isAtrustWindowGuardSupported, stopAtrustWindowGuard } from '../lib/atrust-window-guard.mjs'

test('aTrust window guard script is packaged', () => {
  const file = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'atrust-window-guard.ps1')
  assert.equal(existsSync(file), true)
  assert.equal(isAtrustWindowGuardSupported(), process.platform === 'win32')
})

test('stopping a window guard that is not running is safe', () => {
  assert.equal(stopAtrustWindowGuard(), false)
})