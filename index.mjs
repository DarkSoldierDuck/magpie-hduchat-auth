import { normalizeOptions } from './lib/options.mjs'
import { saveCredential, loadCredential, clearCredential } from './lib/vault.mjs'
import { openBrowser } from './lib/browser.mjs'
import { waitForApplication, submitSchoolLogin } from './lib/browser-login.mjs'
import { createSession } from './lib/session.mjs'
import { chat } from './lib/chat.mjs'
import { safeError } from './lib/sanitize.mjs'
import { createLogin } from './lib/login.mjs'

const icon = 'data:image/svg+xml;base64,' + Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="16" fill="#1456d9"/><path d="M17 17h10v12h10V17h10V17h10v30H37V37H27v10H17z" fill="white"/><circle cx="49" cy="15" r="5" fill="#7ee8cf"/></svg>').toString('base64')

export default async function HduchatPlugin(input, options = {}) {
  const config = normalizeOptions(options)
  const renew = createLogin({ options })
  const auth = {
    provider: 'hduchat', icon, maxConcurrency: 1,
    methods: ['学校账号密码登录', '自动重新登录（加密保存密码）', '浏览器手动登录（验证码）'].map(label => ({
      type: 'oauth', label,
      prompts: label === '浏览器手动登录（验证码）' ? [] : [
        { type: 'text', key: 'username', message: '学校上网账号（I-XG）', placeholder: '请输入账号', validate: v => v?.trim() ? undefined : '请输入学校上网账号。' },
        { type: 'password', key: 'password', message: '学校上网密码', placeholder: label.startsWith('自动') ? '使用 Windows 当前用户加密保存，用于自动恢复' : '仅用于本次学校登录，不会保存', validate: v => v ? undefined : '请输入密码。' },
      ],
      async authorize(inputs) {
        const automatic = label !== '浏览器手动登录（验证码）'
        const browser = await openBrowser({ options: config })
        // authorize() and callback() are separate HTTP requests. Neither request's
        // abort signal may cancel the browser login while Magpie polls the callback.
        const login = (async () => {
          try {
            if (automatic) await submitSchoolLogin(browser, inputs)
            return await waitForApplication(browser, { appPath: '/chat' })
          } catch (error) {
            await browser.cleanup()
            throw error
          }
        })()
        login.catch(() => {})
        return {
          instructions: automatic
            ? '请在临时浏览器中完成验证码；进入 AI 页面后会自动完成登录。'
            : '请在临时浏览器中完成学校登录；进入 AI 页面后会自动完成。',
          method: 'auto',
          async callback(_code, { signal: callbackSignal } = {}) {
            try {
              const credential = await login
              const saved = label.startsWith('自动')
                ? { ...credential, username: inputs.username, password: inputs.password, autoLogin: true }
                : label === '学校账号密码登录'
                  ? { ...credential, autoLogin: false, username: '', password: '' }
                  : { ...await loadCredential(), ...credential }
              await saveCredential(saved)
              await createSession({ options, fetch: input.magpie?.fetch, renew }).status()
              return { type: 'success', key: 'browser-login', access: 'browser-session', refresh: '', expires: 0, accountId: '杭电账号', metadata: { name: '杭电账号' } }
            } catch (e) { return { type: 'failed', error: safeError(e) } }
            finally { await browser.cleanup() }
          },
        }
      },
    })),
    async loader(getAuth) {
      return {
        baseURL: config.baseUrl,
        apiKey: 'browser-session',
        async fetch(url, init) {
          try { return await chat({ ...init, url }, { options, fetch: input.magpie?.fetch, renew }) }
          catch (error) { return new Response(JSON.stringify({ error: { message: safeError(error), type: 'api_error' } }), { status: error.status || 502 }) }
        },
      }
    },
    async status() { return { auth: (await createSession({ options, fetch: input.magpie?.fetch, renew }).status()).authenticated ? 'ok' : 'unknown' } },
  }
  return {
    config: async cfg => {
      cfg.provider ??= {}
      cfg.provider.hduchat = { name: '杭电 AI（网页登录）', npm: '@ai-sdk/openai-compatible', api: config.baseUrl }
    },
    auth,
    provider: {
      id: 'hduchat',
      models: async () => ({ hduchat: {
        id: 'hduchat', providerID: 'hduchat', name: '杭电 AI',
        api: { id: 'hduchat', providerID: 'hduchat', npm: '@ai-sdk/openai-compatible', url: config.baseUrl },
        cost: { input: 0, output: 0 }, limit: { context: 128000, output: 8192 },
        capabilities: { temperature: false, reasoning: true, attachment: false, toolcall: false, input: { text: true, audio: false, image: false, video: false, pdf: false }, output: { text: true, audio: false, image: false } },
        variants: { high: { reasoningEffort: 'high' } },
      } }),
    },
  }
}
