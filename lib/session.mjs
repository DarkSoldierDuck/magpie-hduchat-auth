import { normalizeOptions } from './options.mjs'
import { loadCredential } from './vault.mjs'
import { ProviderError } from './errors.mjs'

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const hostOf = url => { try { return new URL(url).hostname } catch { return '' } }

export function createSession({ options = {}, fetch: fetchImpl = fetch, renew } = {}) {
  const config = normalizeOptions(options)
  let token = null
  let tokenAt = 0

  function isGatewayChallenge(res) {
    if (REDIRECT_STATUSES.has(res.status)) return true
    if (res.redirected && res.url && hostOf(res.url) !== hostOf(config.baseUrl)) return true
    const type = String(res.headers?.get?.('content-type') || '').toLowerCase()
    return type.startsWith('text/html')
  }

  async function request(path, initOrBuild = {}, allowRenew = true) {
    const attempt = async () => {
      const credential = await loadCredential()
      if (!credential?.session) throw new ProviderError('尚未登录，请在 Magpie → Plugins 中点击“浏览器登录”。', { status: 401, code: 'login_required', signIn: 'expired' })
      const init = typeof initOrBuild === 'function' ? await initOrBuild(allowRenew) : initOrBuild
      const headers = new Headers(init?.headers)
      headers.set('Cookie', `sdp_app_session-443=${credential.session}`)
      const res = await fetchImpl(config.baseUrl + path, { ...init, headers, redirect: 'manual' })
      return { res, challenge: isGatewayChallenge(res), authFailed: res.status === 401 || res.status === 403, status: res.status }
    }
    const first = await attempt()
    if ((first.challenge || first.authFailed) && allowRenew && renew) {
      await renew()
      token = null
      return request(path, initOrBuild, false)
    }
    if (first.challenge || first.authFailed) {
      throw new ProviderError('学校网关会话已失效，请重新登录插件。', {
        status: first.authFailed ? first.status : 401,
        signIn: 'expired', code: 'login_expired', retryable: true,
      })
    }
    return first.res
  }

  async function getToken(allowRenew = true) {
    if (token && Date.now() - tokenAt < 10 * 60_000) return token
    const credential = await loadCredential()
    const appCode = credential?.appCode || config.appCode
    if (!appCode) throw new ProviderError('未检测到 Dify 应用标识，请重新登录。', { status: 401, signIn: 'expired' })
    const res = await request('/api/passport', { headers: { 'X-App-Code': appCode } }, allowRenew)
    let data
    try { data = await res.json() }
    catch {
      if (allowRenew && renew) {
        await renew()
        token = null
        return getToken(false)
      }
      throw new ProviderError('学校网关会话已失效，请重新登录插件。', { status: 401, signIn: 'expired', code: 'login_expired', retryable: true })
    }
    if (!res.ok || !data.access_token) {
      throw new ProviderError('应用授权失败：分享链接可能已失效或当前账号无访问权限。', { status: res.status >= 400 ? res.status : 502 })
    }
    token = data.access_token; tokenAt = Date.now()
    return token
  }

  return {
    getToken,
    chat(query, signal) {
      return request('/api/chat-messages', async allowRenew => {
        const t = await getToken(allowRenew)
        return {
          method: 'POST', signal,
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t}`, Accept: 'text/event-stream' },
          body: JSON.stringify({ inputs: {}, query, response_mode: 'streaming', conversation_id: '', user: 'magpie', files: [], parent_message_id: null }),
        }
      })
    },
    async status() {
      await getToken()
      return { authenticated: true, checkedAt: new Date().toISOString() }
    },
    clearCache() { token = null; tokenAt = 0 },
  }
}