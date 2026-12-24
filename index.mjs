import { normalizeOptions } from './lib/options.mjs'
import { saveCredential, loadCredential } from './lib/vault.mjs'
import { openBrowser } from './lib/browser.mjs'
import { waitForApplication, submitSchoolLogin } from './lib/browser-login.mjs'
import { createSession } from './lib/session.mjs'
import { chat } from './lib/chat.mjs'
import { safeError } from './lib/sanitize.mjs'
import { ProviderError, errorResponse } from './lib/errors.mjs'
import { createLogin } from './lib/login.mjs'
import { clearAllSecrets } from './lib/secrets.mjs'
import { getAtrustStatus, atrustMessage, ensureAtrustConnected } from './lib/atrust.mjs'
import { createKeepalive } from './lib/keepalive.mjs'
import { startAtrustWindowGuard, stopAtrustWindowGuard, isAtrustWindowGuardRunning } from './lib/atrust-window-guard.mjs'

const KEEPALIVE_KEY = Symbol.for('magpie-hduchat-auth.keepalive')

const icon = 'data:image/svg+xml;base64,' + Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="16" fill="#1456d9"/><path d="M17 17h10v12h10V17h10V17h10v30H37V37H27v10H17z" fill="white"/><circle cx="49" cy="15" r="5" fill="#7ee8cf"/></svg>').toString('base64')

export default async function HduchatPlugin(input, options = {}) {
  const config = normalizeOptions(options)
  const renew = createLogin({ options: config })
  const session = createSession({ options, fetch: input.magpie?.fetch, renew })
  const keepalive = createKeepalive({ session, renew })
  try { globalThis[KEEPALIVE_KEY]?.stop?.() } catch {}
  globalThis[KEEPALIVE_KEY] = keepalive
  keepalive.start()
  let savedCred = null
  try { savedCred = await loadCredential() } catch {}
  let windowGuardOn = false
  const syncWindowGuard = credential => {
    const should = !!credential?.autoLogin
    if (should) {
      if (!windowGuardOn || !isAtrustWindowGuardRunning()) windowGuardOn = startAtrustWindowGuard()
    } else if (windowGuardOn) {
      stopAtrustWindowGuard()
      windowGuardOn = false
    }
  }
  syncWindowGuard(savedCred)
  const hasSavedPassword = () => !!(savedCred?.autoLogin && savedCred.username && savedCred.password)
  const auth = {
    provider: 'hduchat', icon, maxConcurrency: 1,
    methods: [{
      type: 'oauth', label: '登录杭电信工上网',
      prompts: [
        {
          type: 'select', key: 'loginMode', message: '选择登录方式',
          options: [
            { label: '学校账号密码登录（自动续期）', value: 'auto', hint: '自动写入学校账号密码并恢复会话' },
            { label: '浏览器手动登录（验证码）', value: 'manual', hint: '遇到验证码或二次验证时使用' },
          ],
          condition: () => !hasSavedPassword(),
        },
        { type: 'text', key: 'username', message: '学校上网账号（I-XG）', placeholder: '请输入账号', validate: v => v?.trim() ? undefined : '请输入学校上网账号。', condition: inputs => inputs?.loginMode !== 'manual' && !hasSavedPassword() },
        { type: 'password', key: 'password', message: '学校上网密码', placeholder: '使用 Windows 当前用户加密保存，会话失效时自动重新登录', validate: v => v ? undefined : '请输入密码。', condition: inputs => inputs?.loginMode !== 'manual' && !hasSavedPassword() },
      ],
      async authorize(inputs = {}, signInContext = {}) {
        const automatic = inputs?.loginMode !== 'manual'
        let username = inputs?.username
        let password = inputs?.password
        if (automatic && (!username || !password)) {
          const credential = await loadCredential().catch(() => null) || savedCred
          if (credential?.autoLogin && credential.username && credential.password) {
            username = credential.username
            password = credential.password
          } else {
            throw new ProviderError('本机没有保存学校账号密码，请输入账号密码登录。', { status: 401 })
          }
        }
        const school = { username, password }
        // authorize() and callback() are separate HTTP requests. Neither request's
        // abort signal may cancel the browser login while Magpie polls the callback.
        let browser
        const login = (async () => {
          try {
            if (automatic) await ensureAtrustConnected(school)
            browser = await openBrowser({ options: config, headless: automatic })
            if (automatic) await submitSchoolLogin(browser, school)
            return await waitForApplication(browser, { appPath: '/chat' })
          } catch (error) {
            await browser?.cleanup()
            throw error
          }
        })()
        login.catch(() => {})
        return {
          instructions: automatic
            ? (signInContext?.account && !inputs?.username ? '将使用本机保存的学校账号密码自动重新登录 aTrust 和杭电 AI。' : '插件会自动连接 aTrust，并在临时浏览器中完成登录；如出现验证码或二次验证，请在登录弹窗中取消并清除本机凭据后选择手动登录。')
            : '请在临时浏览器中完成学校登录；进入 AI 页面后会自动完成。',
          method: 'auto',
          async callback(_code, { signal: callbackSignal } = {}) {
            try {
              const credential = await login
              const saved = automatic
                ? { ...credential, username: school.username, password: school.password, autoLogin: true }
                : { ...await loadCredential(), ...credential }
              await saveCredential(saved)
              savedCred = saved
              syncWindowGuard(saved)
              await session.status()
              return { type: 'success', key: 'browser-login', access: 'browser-session', refresh: '', expires: 0, accountId: '杭电账号', metadata: { name: '杭电账号' } }
            } catch (e) { return { type: 'failed', error: safeError(e) } }
            finally { await browser?.cleanup() }
          },
        }
      },
    }],
    async loader(getAuth) {
      return {
        baseURL: config.baseUrl,
        apiKey: 'browser-session',
        async fetch(url, init) {
          try { return await chat({ ...init, url }, { options, fetch: input.magpie?.fetch, renew, session }) }
          catch (error) { return errorResponse(error) }
        },
      }
    },
    async usage() {
      const credential = await loadCredential()
      syncWindowGuard(credential)
      const hasSession = !!credential?.session
      return {
        plan: credential?.autoLogin
          ? (hasSession ? '本机已保存账号密码与会话（DPAPI）' : '本机已保存账号密码（DPAPI），会话已失效')
          : credential?.session ? '本机已保存浏览器会话（DPAPI）' : '本机未保存凭据',
        user: '杭电账号',
        error: hasSession ? '' : credential?.autoLogin ? '会话已失效，点击「重新登录」可用已保存账号密码自动登录。' : '本机未保存凭据',
        signIn: hasSession ? 'kept' : 'expired',
        actions: [
          {
            id: 'clear-local-credentials',
            label: '清除本机凭据',
            confirm: '将删除本机 credential.bin、临时浏览器配置、调试日志和内存令牌；之后需要重新登录。',
            labels: { en: 'Clear local credentials' },
            confirms: { en: 'This removes credential.bin, temporary browser profiles, debug logs, and in-memory tokens. You will need to sign in again.' },
          },
          {
            id: 'check-atrust',
            label: '检查 aTrust 状态',
            labels: { en: 'Check aTrust status' },
          },
        ],
      }
    },
    async action(getAuth, provider, { id } = {}) {
      if (id === 'clear-local-credentials') {
        const report = await clearAllSecrets({ session, login: renew })
        savedCred = null
        syncWindowGuard(null)
        return {
          message: report.ok
            ? `已清除本机凭据与密钥缓存（删除 ${report.removed.length} 项）。如需同时移除 Magpie 登录态，请退出/删除该账号。`
            : `已清除大部分本机凭据，但仍有 ${report.leftovers.length} 项被占用，请关闭相关程序后重试。`,
        }
      }
      if (id === 'check-atrust') return { message: atrustMessage(await getAtrustStatus()) }
      throw new ProviderError('未知的插件操作。', { status: 400 })
    },
  }
  return {
    config: async cfg => {
      cfg.provider ??= {}
      cfg.provider.hduchat = { name: '杭电信工上网', npm: '@ai-sdk/openai-compatible', api: config.baseUrl }
    },
    auth,
    provider: {
      id: 'hduchat',
      models: async () => ({ hduchat: {
        id: 'hduchat', providerID: 'hduchat', name: '杭电 AI',
        api: { id: 'hduchat', providerID: 'hduchat', npm: '@ai-sdk/openai-compatible', url: config.baseUrl },
        cost: { input: 0, output: 0 }, limit: { context: 128000, output: 8192 },
        capabilities: { temperature: false, reasoning: true, attachment: false, toolcall: true, input: { text: true, audio: false, image: false, video: false, pdf: false }, output: { text: true, audio: false, image: false } },
        variants: { high: { reasoningEffort: 'high' } },
      } }),
    },
  }
}
