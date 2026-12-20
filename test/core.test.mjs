import test from 'node:test'
import assert from 'node:assert/strict'
import { parseDifySse } from '../lib/stream.mjs'
import { messagesToQuery } from '../lib/chat.mjs'
import { normalizeOptions } from '../lib/options.mjs'
import { ProviderError, errorResponse } from '../lib/errors.mjs'

test('SSE is split without duplicating or losing deltas', () => {
  const text = 'data: {"event":"message","answer":"你好"}\n\ndata: {"event":"message","answer":"，世界"}\n\ndata: {"event":"message_end"}\n\n'
  assert.deepEqual(parseDifySse(text).map(e => e.text || e.type), ['你好', '，世界', 'end'])
})
test('ignores invalid SSE and propagates upstream errors', () => {
  const events = parseDifySse('data: nope\n\ndata: {"event":"error","data":{"message":"failed"}}\n\n')
  assert.equal(events[0].message, 'failed')
})
test('single user content is not wrapped as a transcript', () => {
  assert.equal(messagesToQuery([{ role: 'user', content: '你好' }]), '你好')
})
test('options never accept a credential from an untrusted URL', () => {
  assert.equal(normalizeOptions().baseUrl, 'https://hduchat.hziee.edu.cn')
  assert.equal(normalizeOptions().loginUrl, 'https://hduchat.hziee.edu.cn/chat')
})
test('expired sign-in errors keep Magpie sign-in header and auth error type', async () => {
  const res = errorResponse(new ProviderError('expired', { status: 401, code: 'login_expired', signIn: 'expired' }))
  assert.equal(res.status, 401)
  assert.equal(res.headers.get('x-magpie-sign-in'), 'expired')
  const body = await res.json()
  assert.equal(body.error.type, 'authentication_error')
  assert.equal(body.error.code, 'login_expired')
})
