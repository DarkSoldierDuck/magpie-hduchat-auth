import { openBrowser } from './browser.mjs'
import { submitSchoolLogin, waitForApplication } from './browser-login.mjs'
import { loadCredential, saveCredential } from './vault.mjs'
import { ProviderError } from './errors.mjs'

export function createLogin({ options }) {
  let pending = null
  async function run() {
    const credential = await loadCredential()
    if (!credential?.autoLogin || !credential.username || !credential.password) {
      throw new ProviderError('会话已过期。请选择“自动重新登录（加密保存密码）”重新登录一次，之后可在会话失效时自动恢复。', { status: 401, signIn: 'expired', code: 'login_expired' })
    }
    const browser = await openBrowser({ options })
    try {
      await submitSchoolLogin(browser, credential)
      const next = await waitForApplication(browser, { appPath: '/chat', timeoutMs: 60000 })
      await saveCredential({ ...credential, ...next, password: credential.password })
      return next
    } catch (cause) {
      throw new ProviderError('自动重新登录未完成。学校可能要求验证码，请改用“浏览器手动登录（验证码）”。', { status: 401, signIn: 'expired', code: 'login_expired', cause })
    } finally { await browser.cleanup() }
  }
  return () => {
    pending ??= run().finally(() => { pending = null })
    return pending
  }
}
