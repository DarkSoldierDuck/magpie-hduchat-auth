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

export function errorBody(error) {
  return JSON.stringify({ error: {
    message: String(error?.message || error), type: 'api_error', param: null,
    code: error?.code || 'upstream_error',
  } })
}

export function readJson(res) {
  return res.text().then(text => {
    try { return JSON.parse(text) } catch {
      throw new ProviderError('上游返回的不是 JSON。', { status: res.status || 502 })
    }
  })
}
