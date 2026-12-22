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
    // 5xx responses (e.g. aTrust's 30s 504 HTML timeout page) are upstream
    // failures, not login challenges; treating them as expired sessions would
    // trigger pointless re-logins and mark the account as signed out.
    if (res.status >= 500) return false
    if (REDIRECT_STATUSES.has(res.status)) return true
    if (res.redirected && res.url && hostOf(res.url) !== hostOf(config.baseUrl)) return true
    const type = String(res.headers?.get?.('content-type') || '').toLowerCase()
    return res.status === 200 && type.startsWith('text/html')
  }

  async function request(path, initOrBuild = {}, allowRenew = true) {
    const attempt = async () => {
      const credential = await loadCredential()
      if (!credential?.session) throw new ProviderError('尚未登录，请在 Magpie → Plugins 中点击“浏览器登录”。', { status: 401, code: 'login_required', signIn: 'expired' })
      const init = typeof initOrBuild === 'function' ? await initOrBuild(allowRenew) : initOrBuild
      const headers = new Headers(init?.headers)
      headers.set('Cookie', `sdp_app_session-443=${credential.session}`)
      let res
      try {
        res = await fetchImpl(config.baseUrl + path, { ...init, headers, redirect: 'manual' })
      } catch (error) {
        if (error?.name === 'AbortError') throw error
        const raw = String(error?.message || error)
        const reset = /ECONNRESET|socket|closed unexpectedly|terminated/i.test(raw)
        throw new ProviderError(
          reset ? '学校网关连接被重置，上游服务可能超时，请稍后重试。' : `连接学校 AI 失败：${raw}`,
          { status: 502, code: reset ? 'upstream_reset' : 'network_error', retryable: true },
        )
      }
      if (res.status >= 500) {
        throw new ProviderError(
          res.status === 504 ? '学校 AI 上游响应超时（HTTP 504），请稍后重试。' : `学校 AI 服务暂时不可用（HTTP ${res.status}），请稍后重试。`,
          { status: 502, code: res.status === 504 ? 'upstream_timeout' : 'upstream_error', retryable: true },
        )
      }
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

  async function getToken(allowRenew = true, { force = false } = {}) {
    if (!force && token && Date.now() - tokenAt < 10 * 60_000) return token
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
    async keepalive() {
      await getToken(false, { force: true })
      return { authenticated: true, checkedAt: new Date().toISOString() }
    },
    async status() {
      await getToken()
      return { authenticated: true, checkedAt: new Date().toISOString() }
    },
    clearCache() { token = null; tokenAt = 0 },
  }
}