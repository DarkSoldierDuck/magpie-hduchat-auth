/** Never serialize credential-bearing objects or raw upstream bodies into an error. */
export function sanitize() { return '[redacted]' }

export function safeError(error) {
  return String(error?.message || error).replace(/(sdp_app_session[^=]*=)[^\s;]+/gi, '$1[redacted]').slice(0, 500)
}
