import { openBrowser } from './browser.mjs'
import { submitSchoolLogin, waitForApplication } from './browser-login.mjs'
import { ensureAtrustConnected } from './atrust.mjs'
import { loadCredential, saveCredential } from './vault.mjs'
import { ProviderError } from './errors.mjs'
import { safeError } from './sanitize.mjs'
import { normalizeOptions } from './options.mjs'

export function createLogin({ options, ensureAtrust = ensureAtrustConnected } = {}) {
  const config = normalizeOptions(options)
  let pending = null
  let generation = 0
  async function run(gen) {
    const credential = await loadCredential()
    if (!credential?.autoLogin || !credential.username || !credential.password) {
      throw new ProviderError('会话已过期。请选择“学校账号密码登录（自动续期）”重新登录一次，之后可在会话失效时自动恢复。', { status: 401, signIn: 'expired', code: 'login_expired' })
    }
    let browser
    try {
      await ensureAtrust({ username: credential.username, password: credential.password, portalUrl: config.portalUrl })
      browser = await openBrowser({ options: config, headless: true })
      await submitSchoolLogin(browser, credential)
      const next = await waitForApplication(browser, { appPath: '/chat', timeoutMs: 60000, failOnCaptcha: true })
      if (gen !== generation) throw new ProviderError('本机凭据已清除，自动登录已取消。', { status: 401, signIn: 'expired', code: 'login_cancelled' })
      await saveCredential({ ...credential, ...next, password: credential.password })
      return next
    } catch (cause) {
      if (cause?.code === 'login_cancelled' || cause?.code === 'atrust_login_failed') {
        throw cause instanceof ProviderError ? cause : new ProviderError(cause.message, { status: 401, signIn: 'expired', code: 'login_expired', cause })
      }
      const detail = safeError(cause?.message || cause)
      const message = detail
        ? (detail.includes('浏览器手动登录') ? detail : `自动重新登录未完成。学校可能要求验证码或二次验证，请改用“浏览器手动登录（验证码）”。（${detail}）`)
        : '自动重新登录未完成。学校可能要求验证码或二次验证，请改用“浏览器手动登录（验证码）”。'
      throw new ProviderError(message, { status: 401, signIn: 'expired', code: 'login_expired', cause })
    } finally { await browser?.cleanup() }
  }
  const login = () => {
    const gen = generation
    if (!pending) {
      const p = run(gen).finally(() => { if (pending === p) pending = null })
      pending = p
    }
    return pending
  }
  login.clear = () => { generation++; pending = null }
  return login
}
