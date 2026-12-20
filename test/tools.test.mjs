import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildQuery, parseToolCalls, collectTools } from '../lib/tools.mjs'
import { saveCredential } from '../lib/vault.mjs'
import { chat } from '../lib/chat.mjs'

const tools = [{ type: 'function', function: { name: 'glob', description: 'find files', parameters: { type: 'object', properties: { pattern: { type: 'string' } } } } }]

function sse(answerParts) {
  return answerParts.map(a => `data: ${JSON.stringify({ event: 'message', answer: a })}\n\n`).join('') + 'data: {"event":"message_end"}\n\n'
}

async function fixture(t, answerParts) {
  const dir = await mkdtemp(join(tmpdir(), 'hduchat-tools-test-'))
  process.env.HDUCHAT_CREDENTIALS_DIR = dir
  t.after(async () => { await rm(dir, { recursive: true, force: true }); delete process.env.HDUCHAT_CREDENTIALS_DIR })
  await saveCredential({ session: 'mock-session', appCode: 'mock-app-code' })
  let body = null
  const fetch = async (url, init) => {
    if (url.endsWith('/api/passport')) return Response.json({ access_token: 'mock-token' })
    body = JSON.parse(init.body)
    return new Response(sse(answerParts), { status: 200 })
  }
  return { fetch, body: () => body }
}

test('tool prompt carries tool schemas and prior tool calls/results', () => {
  const q = buildQuery({ tools, messages: [
    { role: 'system', content: 'sys' },
    { role: 'user', content: '看桌面文件' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'glob', arguments: '{"pattern":"a"}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'a.txt' },
  ] })
  assert.match(q, /"name":"glob"/)
  assert.match(q, /Arguments \(JSON Schema\)/)
  assert.match(q, /<tool_call>\{"name":"glob","arguments":\{"pattern":"a"\}\}<\/tool_call>/)
  assert.match(q, /\[工具结果：glob\]\na\.txt/)
})

test('parseToolCalls reads tool_call blocks and bare JSON tool calls', () => {
  const a = parseToolCalls('先看看\n<tool_call>{"name":"glob","arguments":{"pattern":"*"}}</tool_call>', ['glob'])
  assert.equal(a.content, '先看看')
  assert.equal(a.calls.length, 1)
  assert.equal(a.calls[0].name, 'glob')
  assert.equal(a.calls[0].arguments, '{"pattern":"*"}')
  const b = parseToolCalls('{"tool":"glob","pattern":"C:\\\\Users\\\\Administrator\\\\Desktop\\\\*"}', ['glob'])
  assert.equal(b.content, '')
  assert.equal(b.calls[0].name, 'glob')
  assert.deepEqual(JSON.parse(b.calls[0].arguments), { pattern: 'C:\\Users\\Administrator\\Desktop\\*' })
  const c = parseToolCalls('{"name":"other","arguments":{}}', ['glob'])
  assert.equal(c.calls.length, 0)
  assert.equal(c.content, '{"name":"other","arguments":{}}')
})

test('streaming chat emits OpenAI tool_calls and hides tool markup from content', async t => {
  const { fetch } = await fixture(t, ['<tool_call>', '{"name":"glob","arguments":{"pattern":"*"}}', '</tool_call>'])
  const res = await chat({ url: 'https://hduchat.hziee.edu.cn/v1/chat/completions', method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'user', content: '看桌面文件' }], tools, stream: true }) }, { fetch })
  const text = await res.text()
  const chunks = [...text.matchAll(/^data: (\{.*\})$/gm)].map(m => JSON.parse(m[1]))
  const delta = Object.assign({}, ...chunks.map(c => c.choices?.[0]?.delta || {}))
  assert.equal(delta.tool_calls[0].function.name, 'glob')
  assert.equal(delta.tool_calls[0].function.arguments, '{"pattern":"*"}')
  assert.ok(!delta.content)
  assert.equal(chunks.some(c => c.choices?.[0]?.finish_reason === 'tool_calls'), true)
})

test('non-streaming chat returns message.tool_calls and finish_reason tool_calls', async t => {
  const { fetch } = await fixture(t, ['<tool_call>{"name":"glob","arguments":{"pattern":"*"}}</tool_call>'])
  const res = await chat({ url: 'https://hduchat.hziee.edu.cn/v1/chat/completions', method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'user', content: '看桌面文件' }], tools, stream: false }) }, { fetch })
  const j = await res.json()
  assert.equal(j.choices[0].finish_reason, 'tool_calls')
  assert.equal(j.choices[0].message.tool_calls[0].function.name, 'glob')
  assert.equal(j.choices[0].message.content, null)
})

test('collectTools reads OpenAI function tools', () => {
  assert.deepEqual(collectTools({ tools }).map(t => t.name), ['glob'])
})