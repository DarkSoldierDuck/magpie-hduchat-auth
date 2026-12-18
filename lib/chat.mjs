import { randomUUID } from 'node:crypto'
import { createSession } from './session.mjs'
import { ProviderError, errorBody } from './errors.mjs'
import { parseDifySse } from './stream.mjs'
import { ReasoningParser, estimateUsage } from './reasoning.mjs'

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

function chunk(id, model, delta, finish_reason = null, extra = {}) {
  return { id, object: 'chat.completion.chunk', created: Math.floor(Date.now()/1000), model, choices: [{ index: 0, delta, finish_reason }], ...extra }
}

export async function chat(input, { options, fetch: fetchImpl, renew } = {}) {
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
  const client = createSession({ options, fetch: fetchImpl, renew })
  const upstream = await client.chat(query, request.signal)
  if (!upstream.ok) return new Response(errorBody(new ProviderError('Dify 请求失败。', { status: upstream.status })), { status: upstream.status })
  const id = 'chatcmpl-' + randomUUID()
  const model = 'hduchat'
  if (body.stream === false || responses) {
    let text = ''
    const decoder = new TextDecoder()
    for await (const part of upstream.body) text += decoder.decode(part, { stream: true })
    text += decoder.decode()
    const parser = new ReasoningParser()
    const answer = { reasoning: '', content: '' }
    for (const part of parseDifySse(text).filter(e => e.type === 'delta').map(e => e.text)) {
      const delta = parser.push(part)
      answer.reasoning += delta.reasoning
      answer.content += delta.content
    }
    const end = parser.finish()
    answer.reasoning += end.reasoning
    answer.content += end.content
    const usage = estimateUsage(query, answer.content, answer.reasoning)
    if (responses) return new Response(JSON.stringify({ id, object: 'response', status: 'completed', model, output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: answer.content.trim() }] }], usage: { input_tokens: usage.prompt_tokens, output_tokens: usage.completion_tokens, total_tokens: usage.total_tokens } }), { headers: { 'Content-Type': 'application/json' } })
    const message = { role: 'assistant', content: answer.content.trim() }
    if (answer.reasoning.trim()) message.reasoning_content = answer.reasoning.trim()
    return new Response(JSON.stringify({ id, object: 'chat.completion', created: Math.floor(Date.now()/1000), model, choices: [{ index: 0, message, finish_reason: 'stop' }], usage }), { headers: { 'Content-Type': 'application/json' } })
  }
  const encoder = new TextEncoder()
  return new Response(new ReadableStream({
    async start(controller) {
      const push = value => controller.enqueue(encoder.encode(`data: ${JSON.stringify(value)}\n\n`))
      let buffer = '', last = '', errored = false
      const parser = new ReasoningParser()
      const answer = { reasoning: '', content: '' }
      const send = delta => {
        answer.reasoning += delta.reasoning
        answer.content += delta.content
        if (delta.reasoning) push(chunk(id, model, { reasoning_content: delta.reasoning }))
        if (delta.content) push(chunk(id, model, { content: delta.content }))
      }
      try {
        push(chunk(id, model, { role: 'assistant', content: '' }))
        const decoder = new TextDecoder()
        for await (const part of upstream.body) {
          buffer += decoder.decode(part, { stream: true }).replace(/\r\n/g, '\n')
          let index
          while ((index = buffer.indexOf('\n\n')) >= 0) {
            const block = buffer.slice(0, index); buffer = buffer.slice(index + 2)
            for (const event of parseDifySse(block)) {
              if (event.type === 'delta') {
                last = event.text
                parser.push(last)
                // Dify may split an unmarked analysis into hundreds of deltas.
                // Classify the complete reply before emitting an OpenAI delta;
                // text already sent as content cannot be retracted by clients.
              }
              if (event.type === 'error') { push({ error: { message: event.message, type: 'api_error' } }); errored = true }
            }
          }
        }
        if (!errored) {
          send(parser.finish())
          push(chunk(id, model, {}, 'stop', { usage: estimateUsage(query, answer.content, answer.reasoning) }))
          controller.enqueue(encoder.encode('data: [DONE]\n\n'))
        }
        controller.close()
      } catch (error) { push({ error: { message: error.message || String(error), type: 'api_error' } }); controller.close() }
    },
    cancel() { upstream.body.cancel().catch(() => {}) },
  }), { headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' } })
}
