import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const GUARD_KEY = Symbol.for('magpie-hduchat-auth.window-guard')
const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'atrust-window-guard.ps1')

export function isAtrustWindowGuardSupported() {
  return process.platform === 'win32' && existsSync(SCRIPT)
}

export function isAtrustWindowGuardRunning() {
  return !!globalThis[GUARD_KEY]
}

export function stopAtrustWindowGuard() {
  const child = globalThis[GUARD_KEY]
  globalThis[GUARD_KEY] = null
  if (!child) return false
  try { child.kill() } catch {}
  return true
}

export function startAtrustWindowGuard({ parentPid = process.pid } = {}) {
  if (!isAtrustWindowGuardSupported()) return false
  stopAtrustWindowGuard()
  const child = spawn('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass',
    '-File', SCRIPT, '-ParentPid', String(parentPid),
  ], { windowsHide: true, stdio: 'ignore' })
  child.on('error', () => { if (globalThis[GUARD_KEY] === child) globalThis[GUARD_KEY] = null })
  child.on('exit', () => { if (globalThis[GUARD_KEY] === child) globalThis[GUARD_KEY] = null })
  child.unref?.()
  globalThis[GUARD_KEY] = child
  return true
}