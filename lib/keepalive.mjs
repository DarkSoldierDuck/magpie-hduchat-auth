import { getAtrustStatus } from './atrust.mjs'
import { loadCredential } from './vault.mjs'
import { safeError } from './sanitize.mjs'

export const DEFAULT_KEEPALIVE_INTERVAL_MS = 5 * 60_000
export const DEFAULT_INITIAL_DELAY_MS = 15_000
export const RENEW_RETRY_MS = 15 * 60_000

const isExpired = error => error?.code === 'login_expired' || error?.status === 401 || error?.status === 403

export function createKeepalive({
  session, renew,
  intervalMs = DEFAULT_KEEPALIVE_INTERVAL_MS,
  initialDelayMs = DEFAULT_INITIAL_DELAY_MS,
  retryMs = RENEW_RETRY_MS,
  getStatus = getAtrustStatus,
  load = loadCredential,
  now = () => Date.now(),
  log = () => {},
} = {}) {
  let timer = null
  let initialTimer = null
  let stopped = false
  let running = null
  let retryUntil = 0

  async function renewWithCooldown() {
    try {
      await renew()
      retryUntil = 0
      log({ stage: 'renewed' })
    } catch (error) {
      retryUntil = now() + retryMs
      log({ stage: 'renew-failed', message: safeError(error?.message || error) })
      throw error
    }
  }

  function tick() {
    if (running) return running
    if (stopped) return Promise.resolve({ action: 'stopped' })
    const task = (async () => {
      try {
        if (now() < retryUntil) return { action: 'cooldown' }
        const credential = await load()
        const auto = !!credential?.autoLogin
        if (!credential?.session && !auto) return { action: 'idle' }
        const status = await getStatus().catch(() => null)
        if (auto && status?.installed && !status.connected) {
          log({ stage: 'renew', reason: 'atrust_disconnected' })
          await renewWithCooldown()
          return { action: 'renewed', reason: 'atrust_disconnected' }
        }
        if (!credential.session) {
          if (auto) {
            await renewWithCooldown()
            return { action: 'renewed', reason: 'no_session' }
          }
          return { action: 'idle' }
        }
        try {
          await session.keepalive()
          return { action: 'kept' }
        } catch (error) {
          if (!auto) return { action: 'expired', message: safeError(error?.message || error) }
          if (isExpired(error) || (status?.installed && !status.connected)) {
            log({ stage: 'renew', reason: 'session_expired' })
            await renewWithCooldown()
            return { action: 'renewed', reason: 'session_expired' }
          }
          return { action: 'transient', message: safeError(error?.message || error) }
        }
      } catch (error) {
        retryUntil = retryUntil || now() + retryMs
        return { action: 'error', message: safeError(error?.message || error) }
      }
    })()
    running = task
    task.finally(() => { if (running === task) running = null })
    return task
  }

  function start() {
    if (timer || stopped) return
    if (initialDelayMs > 0) {
      initialTimer = setTimeout(() => { if (!stopped) tick() }, initialDelayMs)
      initialTimer.unref?.()
    }
    timer = setInterval(() => { if (!stopped) tick() }, intervalMs)
    timer.unref?.()
  }

  function stop() {
    stopped = true
    if (initialTimer) { clearTimeout(initialTimer); initialTimer = null }
    if (timer) { clearInterval(timer); timer = null }
  }

  return { tick, start, stop }
}