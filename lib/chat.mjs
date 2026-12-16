import { randomUUID } from 'node:crypto'
import { createSession } from './session.mjs'
import { ProviderError, errorBody } from './errors.mjs'
import { parseDifySse } from './stream.mjs'

export function messagesToQuery(messages) {
  const textOf = content => typeof content === 'string' ? content : Array.isArray(content) ? content.filter(p => p?.type === 'text').map(p => p.text).join('\n') : ''
  const list = Array.isArray(messages) ? messages : []
  if (list.length === 1 && list[0]?.role === 'user') return textOf(list[0].content)
  return list.map(m => {
    const text = textOf(m?.content)
    if (!text) return ''
    return m.role === 'system' ? `【系统设定】\n${text}` : `${m.role === 'user' ? '用户' : '助手'}：${text}`
  }).filter(Boolean).join('\n\n')
}

function chunk(id, model, delta, finish_reason = null) {
  return { id, object: 'chat.completion.chunk', created: Math.floor(Date.now()/1000), model, choices: [{ index: 0, delta, finish_reason }] }
}

export async function chat(input, { options, fetch: fetchImpl } = {}) {
  const request = new Request(input.url || input, input)
  const url = new URL(request.url)
  const responses = /\/responses\/?$/.test(url.pathname)
  if (!responses && !/\/chat\/completions\/?$/.test(url.pathname)) {
    return new Response(errorBody(new ProviderError('仅支持 /v1/chat/completions 和 /v1/responses。', { status: 404, code: 'unsupported_endpoint' })), { status: 404 })
  }
  let body
  try { body = await request.json() } catch { return new Response(errorBody(new ProviderError('请求不是有效 JSON。', { status: 400 })), { status: 400 }) }
  const query = responses ? String(body.input || '') : messagesToQuery(body.messages)
  if (!query.trim()) return new Response(errorBody(new ProviderError('消息内容为空。', { status: 400 })), { status: 400 })
  const client = createSession({ options, fetch: fetchImpl })
  const upstream = await client.chat(query, request.signal)
  if (!upstream.ok) return new Response(errorBody(new ProviderError('Dify 请求失败。', { status: upstream.status })), { status: upstream.status })
  const id = 'chatcmpl-' + randomUUID()
  const model = 'hduchat'
  if (body.stream === false || responses) {
    let text = ''
    const decoder = new TextDecoder()
    for await (const part of upstream.body) text += decoder.decode(part, { stream: true })
    text += decoder.decode()
    const answer = parseDifySse(text).filter(e => e.type === 'delta').map(e => e.text).join('')
    if (responses) return new Response(JSON.stringify({ id, object: 'response', status: 'completed', model, output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: answer }] }] }), { headers: { 'Content-Type': 'application/json' } })
    return new Response(JSON.stringify({ id, object: 'chat.completion', created: Math.floor(Date.now()/1000), model, choices: [{ index: 0, message: { role: 'assistant', content: answer }, finish_reason: 'stop' }] }), { headers: { 'Content-Type': 'application/json' } })
  }
  const encoder = new TextEncoder()
  return new Response(new ReadableStream({
    async start(controller) {
      const push = value => controller.enqueue(encoder.encode(`data: ${JSON.stringify(value)}\n\n`))
      let buffer = '', last = '', errored = false
      try {
        push(chunk(id, model, { role: 'assistant' }))
        const decoder = new TextDecoder()
        for await (const part of upstream.body) {
          buffer += decoder.decode(part, { stream: true }).replace(/\r\n/g, '\n')
          let index
          while ((index = buffer.indexOf('\n\n')) >= 0) {
            const block = buffer.slice(0, index); buffer = buffer.slice(index + 2)
            for (const event of parseDifySse(block)) {
              if (event.type === 'delta') { last = event.text; push(chunk(id, model, { content: last })) }
              if (event.type === 'error') { push({ error: { message: event.message, type: 'api_error' } }); errored = true }
            }
          }
        }
        if (!errored) { push(chunk(id, model, {}, 'stop')); controller.enqueue(encoder.encode('data: [DONE]\n\n')) }
        controller.close()
      } catch (error) { push({ error: { message: error.message || String(error), type: 'api_error' } }); controller.close() }
    },
    cancel() { upstream.body.cancel().catch(() => {}) },
  }), { headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' } })
}
