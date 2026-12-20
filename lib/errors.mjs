import { safeError } from './sanitize.mjs'

export class ProviderError extends Error {
  constructor(message, { status = 502, code = 'upstream_error', signIn, retryable = false } = {}) {
    super(message)
    this.name = 'ProviderError'
    this.status = status
    this.code = code
    this.retryable = retryable
    if (signIn) this.signIn = signIn
  }
}

export function errorType(status) {
  if (status === 400) return 'invalid_request_error'
  if (status === 401) return 'authentication_error'
  if (status === 403) return 'permission_error'
  if (status === 404) return 'not_found_error'
  if (status === 429) return 'rate_limit_exceeded'
  return 'api_error'
}

export function errorBody(error) {
  const status = Number.isInteger(error?.status) ? error.status : 502
  return JSON.stringify({ error: {
    message: safeError(error), type: errorType(status), param: null,
    code: error?.code || 'upstream_error',
  } })
}

export function errorResponse(error) {
  const status = Number.isInteger(error?.status) ? error.status : 502
  const headers = { 'Content-Type': 'application/json; charset=utf-8' }
  if (error?.signIn) headers['X-Magpie-Sign-In'] = error.signIn
  return new Response(errorBody(error), { status, headers })
}

export function readJson(res) {
  return res.text().then(text => {
    try { return JSON.parse(text) } catch {
      throw new ProviderError('上游返回的不是 JSON。', { status: res.status || 502 })
    }
  })
}
