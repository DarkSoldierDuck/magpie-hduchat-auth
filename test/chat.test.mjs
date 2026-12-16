import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { saveCredential } from '../lib/vault.mjs'
import { chat } from '../lib/chat.mjs'

async function fixture(t, payload) {
  const dir = await mkdtemp(join(tmpdir(), 'hduchat-chat-test-'))
  process.env.HDUCHAT_CREDENTIALS_DIR = dir
  t.after(async () => { await rm(dir, { recursive: true, force: true }); delete process.env.HDUCHAT_CREDENTIALS_DIR })
  await saveCredential({ session: 'mock-session', appCode: 'mock-app-code' })
  return async (url, init) => {
    if (url.endsWith('/api/passport')) return Response.json({ access_token: 'mock-token' })
    assert.equal(url.endsWith('/api/chat-messages'), true)
    assert.equal(init.headers.get('Authorization'), 'Bearer mock-token')
    return new Response(typeof payload === 'function' ? payload() : payload, { status: 200 })
  }
}

const events = [
  'data: {"event":"message","answer":"你"}\n\n',
  'data: {"event":"message","answer":"好"}\n\n',
  'data: {"event":"message_end"}\n\n',
]
const encoder = new TextEncoder()

test('non-streaming chat decodes UTF-8 response chunks', async t => {
  const fetch = await fixture(t, () => new ReadableStream({
    start(controller) {
      const bytes = encoder.encode(events.join(''))
      for (const byte of bytes) controller.enqueue(new Uint8Array([byte]))
      controller.close()
    },
  }))
  const res = await chat({ url: 'https://hduchat.hziee.edu.cn/v1/chat/completions', method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'user', content: '你好' }], stream: false }) }, { fetch })
  assert.equal(res.status, 200)
  assert.equal((await res.json()).choices[0].message.content, '你好')
})

test('streaming chat preserves deltas split across UTF-8 byte boundaries', async t => {
  const fetch = await fixture(t, () => new ReadableStream({
    start(controller) {
      for (const byte of encoder.encode(events.join(''))) controller.enqueue(new Uint8Array([byte]))
      controller.close()
    },
  }))
  const res = await chat({ url: 'https://hduchat.hziee.edu.cn/v1/chat/completions', method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'user', content: '你好' }], stream: true }) }, { fetch })
  assert.equal(res.headers.get('content-type'), 'text/event-stream; charset=utf-8')
  const text = await res.text()
  const answer = [...text.matchAll(/"content":"([^"]*)"/g)].map(m => JSON.parse(`"${m[1]}"`)).join('')
  assert.equal(answer, '你好')
  assert.equal(text.includes('[DONE]'), true)
})
