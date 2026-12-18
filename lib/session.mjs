import { normalizeOptions } from './options.mjs'
import { loadCredential } from './vault.mjs'
import { ProviderError } from './errors.mjs'

export function createSession({ options = {}, fetch: fetchImpl = fetch, renew } = {}) {
  const config = normalizeOptions(options)
  let token = null
  let tokenAt = 0
  async function request(path, init = {}, allowRenew = true) {
    const credential = await loadCredential()
    if (!credential?.session) throw new ProviderError('尚未登录，请在 Magpie → Plugins 中点击“浏览器登录”。', { status: 401, code: 'login_required', signIn: 'expired' })
    const headers = new Headers(init.headers)
    headers.set('Cookie', `sdp_app_session-443=${credential.session}`)
    const res = await fetchImpl(config.baseUrl + path, { ...init, headers })
    if ((res.status === 401 || res.status === 403) && allowRenew && renew) {
      await renew()
      token = null
      return request(path, init, false)
    }
    if (res.status === 401 || res.status === 403) {
      throw new ProviderError('学校网关会话已失效，请重新登录插件。', { status: res.status, signIn: 'expired', code: 'login_expired', retryable: true })
    }
    return res
  }
  async function getToken(allowRenew = true) {
    if (token && Date.now() - tokenAt < 10 * 60_000) return token
    const credential = await loadCredential()
    const appCode = credential?.appCode || config.appCode
    if (!appCode) throw new ProviderError('未检测到 Dify 应用标识，请重新登录。', { status: 401, signIn: 'expired' })
    const res = await request('/api/passport', { headers: { 'X-App-Code': appCode } })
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
    if (!res.ok || !data.access_token) throw new ProviderError('应用授权失败：分享链接可能已失效或当前账号无访问权限。', { status: res.status || 502 })
    token = data.access_token; tokenAt = Date.now()
    return token
  }
  return {
    getToken,
    chat(query, signal) {
      return getToken().then(t => request('/api/chat-messages', {
        method: 'POST', signal,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t}`, Accept: 'text/event-stream' },
        body: JSON.stringify({ inputs: {}, query, response_mode: 'streaming', conversation_id: '', user: 'magpie', files: [], parent_message_id: null }),
      }))
    },
    async status() {
      await getToken()
      return { authenticated: true, checkedAt: new Date().toISOString() }
    },
  }
}
