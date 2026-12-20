import { openBrowser } from './browser.mjs'
import { submitSchoolLogin, waitForApplication } from './browser-login.mjs'
import { loadCredential, saveCredential } from './vault.mjs'
import { ProviderError } from './errors.mjs'
import { safeError } from './sanitize.mjs'
import { normalizeOptions } from './options.mjs'

export function createLogin({ options } = {}) {
  const config = normalizeOptions(options)
  let pending = null
  async function run() {
    const credential = await loadCredential()
    if (!credential?.autoLogin || !credential.username || !credential.password) {
      throw new ProviderError('会话已过期。请选择“学校账号密码登录（自动续期）”重新登录一次，之后可在会话失效时自动恢复。', { status: 401, signIn: 'expired', code: 'login_expired' })
    }
    const browser = await openBrowser({ options: config })
    try {
      await submitSchoolLogin(browser, credential)
      const next = await waitForApplication(browser, { appPath: '/chat', timeoutMs: 60000, failOnCaptcha: true })
      await saveCredential({ ...credential, ...next, password: credential.password })
      return next
    } catch (cause) {
      const detail = safeError(cause?.message || cause)
      const message = detail
        ? (detail.includes('浏览器手动登录') ? detail : `自动重新登录未完成。学校可能要求验证码或二次验证，请改用“浏览器手动登录（验证码）”。（${detail}）`)
        : '自动重新登录未完成。学校可能要求验证码或二次验证，请改用“浏览器手动登录（验证码）”。'
      throw new ProviderError(message, { status: 401, signIn: 'expired', code: 'login_expired', cause })
    } finally { await browser.cleanup() }
  }
  return () => {
    pending ??= run().finally(() => { pending = null })
    return pending
  }
}
