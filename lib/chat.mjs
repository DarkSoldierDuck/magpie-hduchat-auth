import { randomUUID } from 'node:crypto'
import { createSession } from './session.mjs'
import { ProviderError, errorResponse } from './errors.mjs'
import { parseDifySse } from './stream.mjs'
import { ReasoningParser, estimateUsage } from './reasoning.mjs'
import { buildQuery, collectTools, parseToolCalls, toOpenAIToolCalls } from './tools.mjs'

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

export async function chat(input, { options, fetch: fetchImpl, renew, session } = {}) {
  const request = new Request(input.url || input, input)
  const url = new URL(request.url)
  const responses = /\/responses\/?$/.test(url.pathname)
  if (!responses && !/\/chat\/completions\/?$/.test(url.pathname)) {
    return errorResponse(new ProviderError('仅支持 /v1/chat/completions 和 /v1/responses。', { status: 404, code: 'unsupported_endpoint' }))
  }
  let body
  try { body = await request.json() } catch { return errorResponse(new ProviderError('请求不是有效 JSON。', { status: 400, code: 'invalid_request' })) }
  const query = responses ? String(body.input || '') : (buildQuery(body) || messagesToQuery(body.messages))
  if (!query.trim()) return errorResponse(new ProviderError('消息内容为空。', { status: 400, code: 'invalid_request' }))
  const tools = collectTools(body)
  const toolMode = tools.length > 0 && body.tool_choice !== 'none'
  const allowedNames = tools.map(t => t.name)
  const client = session || createSession({ options, fetch: fetchImpl, renew })
  const upstream = await client.chat(query, request.signal)
  if (!upstream.ok) {
    const status = upstream.status || 502
    throw new ProviderError('Dify 请求失败。', {
      status, code: status === 401 || status === 403 ? 'login_expired' : 'upstream_error',
      signIn: status === 401 || status === 403 ? 'expired' : undefined,
    })
  }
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
    const parsed = toolMode ? parseToolCalls(answer.content, allowedNames) : { content: answer.content, calls: [] }
    const toolCalls = toOpenAIToolCalls(parsed.calls)
    const message = { role: 'assistant', content: toolCalls.length ? (parsed.content.trim() || null) : parsed.content.trim() }
    if (answer.reasoning.trim()) message.reasoning_content = answer.reasoning.trim()
    if (toolCalls.length) message.tool_calls = toolCalls
    return new Response(JSON.stringify({ id, object: 'chat.completion', created: Math.floor(Date.now()/1000), model, choices: [{ index: 0, message, finish_reason: toolCalls.length ? 'tool_calls' : 'stop' }], usage }), { headers: { 'Content-Type': 'application/json' } })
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
        // With tools in play the content is held until the end so a tool call
        // written as text (including a bare JSON fallback) never leaks as words.
        if (delta.content && !toolMode) push(chunk(id, model, { content: delta.content }))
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
                send(parser.push(last))
              }
              if (event.type === 'error') { push({ error: { message: event.message, type: 'api_error', code: 'upstream_error' } }); errored = true }
            }
          }
        }
        if (!errored) {
          send(parser.finish())
          const parsed = toolMode ? parseToolCalls(answer.content, allowedNames) : { content: answer.content, calls: [] }
          const toolCalls = toOpenAIToolCalls(parsed.calls)
          if (toolMode) {
            const visible = parsed.content.trim()
            if (visible) push(chunk(id, model, { content: visible }))
            if (toolCalls.length) push(chunk(id, model, { tool_calls: toolCalls.map((c, idx) => ({ index: idx, id: c.id, type: 'function', function: c.function })) }))
            push(chunk(id, model, {}, toolCalls.length ? 'tool_calls' : 'stop', { usage: estimateUsage(query, answer.content, answer.reasoning) }))
          } else {
            push(chunk(id, model, {}, 'stop', { usage: estimateUsage(query, answer.content, answer.reasoning) }))
          }
          controller.enqueue(encoder.encode('data: [DONE]\n\n'))
        }
        controller.close()
      } catch (error) { push({ error: { message: error.message || String(error), type: 'api_error', code: error?.code || 'upstream_error' } }); controller.close() }
    },
    cancel() { upstream.body.cancel().catch(() => {}) },
  }), { headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' } })
}