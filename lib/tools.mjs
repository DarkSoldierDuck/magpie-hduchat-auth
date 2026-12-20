import { randomUUID } from 'node:crypto'

const OPEN = '<tool_call>'
const CLOSE = '</tool_call>'

function textOf(content) {
  if (content == null) return ''
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return typeof content === 'object' ? JSON.stringify(content) : String(content)
  return content.map(p => {
    if (typeof p === 'string') return p
    if (p?.type === 'text' || p?.type === 'input_text') return p.text ?? ''
    if (p?.type === 'image_url' || p?.type === 'input_image' || p?.type === 'image') return '[图片已省略：该模型只接收文本]'
    if (p?.type === 'file' || p?.type === 'input_file') return '[文件已省略：该模型只接收文本]'
    return p?.text ?? ''
  }).join('')
}

export function collectTools(body) {
  const list = Array.isArray(body?.tools) ? body.tools : []
  return list.map(t => {
    const f = t?.function ?? t
    if (!f?.name) return null
    return { name: String(f.name), description: String(f.description ?? '').trim(), parameters: f.parameters ?? f.input_schema ?? {} }
  }).filter(Boolean)
}

function toolLine(t) {
  return `## ${t.name}\n${t.description ? t.description + '\n' : ''}Arguments (JSON Schema): ${JSON.stringify(t.parameters)}`
}

function choice(body, names) {
  const c = body?.tool_choice
  if (c === 'none') return { off: true }
  if (c === 'required') return { must: true }
  const name = c?.function?.name ?? c?.name
  if (name && names.includes(name)) return { must: true, only: name }
  return {}
}

function callText(c) {
  const f = c?.function ?? c
  let args = f?.arguments ?? {}
  if (typeof args === 'string') {
    try { args = JSON.parse(args || '{}') } catch {}
  }
  return OPEN + JSON.stringify({ name: f?.name, arguments: args }) + CLOSE
}

export function needsToolPrompt(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  const tools = collectTools(body)
  const ch = choice(body, tools.map(t => t.name))
  const hasHistory = messages.some(m => m?.role === 'tool' || m?.role === 'function' || (Array.isArray(m?.tool_calls) && m.tool_calls.length))
  return (tools.length > 0 && !ch.off) || hasHistory
}

export function buildQuery(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  const tools = collectTools(body)
  const ch = choice(body, tools.map(t => t.name))
  const useTools = tools.length > 0 && !ch.off
  const hasHistory = messages.some(m => m?.role === 'tool' || m?.role === 'function' || (Array.isArray(m?.tool_calls) && m.tool_calls.length))
  if (!useTools && !hasHistory) return null
  const out = []
  out.push('You are the language model behind a client application. You cannot run anything yourself and must not use your own tools, web search, files or computer: you only write text.')
  if (useTools) {
    out.push(`When an action is needed, reply with one or more blocks of exactly\n${OPEN}{"name": "<tool>", "arguments": {...}}${CLOSE}\nand nothing after them. The caller runs them and sends you the results in the next message. When no action is needed, answer in plain text with no ${OPEN} block. Never wrap a tool call in a Markdown code fence.`)
    if (ch.only) out.push(`You must call the tool ${ch.only} now.`)
    else if (ch.must) out.push('You must call at least one tool now.')
  }
  const system = messages.filter(m => m?.role === 'system' || m?.role === 'developer').map(m => textOf(m.content).trim()).filter(Boolean)
  if (system.length) out.push('# Instructions from the client\n\n' + system.join('\n\n'))
  if (useTools) out.push('# Tools\n\n' + tools.map(toolLine).join('\n\n'))
  if (body?.response_format?.type === 'json_object' || body?.response_format?.type === 'json_schema') {
    const schema = body.response_format.json_schema?.schema
    out.push('Answer with one JSON value and nothing else.' + (schema ? ' It must match this JSON Schema: ' + JSON.stringify(schema) : ''))
  }
  const names = new Map()
  const turns = []
  for (const m of messages) {
    if (!m || m.role === 'system' || m.role === 'developer') continue
    if (m.role === 'user') turns.push('[用户]\n' + textOf(m.content))
    else if (m.role === 'assistant') {
      const parts = []
      const text = textOf(m.content)
      if (text.trim()) parts.push(text)
      for (const c of m.tool_calls ?? []) {
        names.set(c.id, c.function?.name)
        parts.push(callText(c))
      }
      if (parts.length) turns.push('[助手]\n' + parts.join('\n'))
    } else if (m.role === 'tool' || m.role === 'function') {
      const n = m.name ?? names.get(m.tool_call_id)
      turns.push(`[工具结果${n ? '：' + n : ''}]\n` + textOf(m.content))
    }
  }
  out.push('# 对话记录\n\n' + turns.join('\n\n'))
  out.push('现在直接输出下一段 [助手] 回复，不要带 [助手] 标签。')
  return out.join('\n\n')
}

function normalizeCall(v, allowed) {
  if (Array.isArray(v)) v = v[0]
  if (!v || typeof v !== 'object') return null
  const fn = v.function && typeof v.function === 'object' ? v.function : null
  const name = String(v.name ?? v.tool ?? fn?.name ?? '').trim()
  if (!name) return null
  if (allowed && allowed.size && !allowed.has(name)) return null
  let args = v.arguments ?? v.parameters ?? v.input ?? v.args ?? fn?.arguments
  if (args === undefined) {
    const extra = {}
    for (const [k, val] of Object.entries(v)) {
      if (!['name', 'tool', 'function', 'type', 'id'].includes(k)) extra[k] = val
    }
    args = extra
  }
  if (typeof args === 'string') {
    try { args = JSON.parse(args || '{}') } catch { return { name, arguments: args } }
  }
  if (args == null || typeof args !== 'object' || Array.isArray(args)) args = {}
  return { name, arguments: JSON.stringify(args) }
}

function parseJsonValue(s) {
  let t = String(s).trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()
  try { return JSON.parse(t) } catch { return undefined }
}

function callsFromValue(v, allowed) {
  if (Array.isArray(v)) {
    const out = []
    for (const item of v) {
      const c = normalizeCall(item, allowed)
      if (c) out.push(c)
    }
    return out
  }
  if (!v || typeof v !== 'object') return null
  if (Array.isArray(v.tool_calls)) {
    const out = []
    for (const item of v.tool_calls) {
      const c = normalizeCall(item, allowed)
      if (c) out.push(c)
    }
    return out.length ? out : null
  }
  if ('name' in v || 'tool' in v || 'function' in v) {
    const c = normalizeCall(v, allowed)
    return c ? [c] : null
  }
  return null
}

// Parse a finished Dify reply into visible text and tool calls.
// Preferred shape: <tool_call>{"name":"...","arguments":{...}}</tool_call>.
// A reply that is only one JSON tool call (or one per line) is accepted too.
export function parseToolCalls(content, allowedNames = []) {
  const allowed = new Set(allowedNames)
  const calls = []
  let rest = ''
  let i = 0
  const text = String(content ?? '')
  while (i < text.length) {
    const at = text.indexOf(OPEN, i)
    if (at < 0) { rest += text.slice(i); break }
    rest += text.slice(i, at)
    const end = text.indexOf(CLOSE, at + OPEN.length)
    const raw = text.slice(at + OPEN.length, end < 0 ? text.length : end)
    const v = parseJsonValue(raw)
    const got = callsFromValue(v, allowed)
    if (got?.length) {
      for (const c of got) calls.push(c)
    } else {
      rest += text.slice(at, end < 0 ? text.length : end + CLOSE.length)
    }
    i = end < 0 ? text.length : end + CLOSE.length
  }
  if (!calls.length) {
    const whole = parseJsonValue(rest)
    const got = callsFromValue(whole, allowed)
    if (got?.length) {
      calls.push(...got)
      rest = ''
    } else {
      const lines = rest.split(/\r?\n/)
      const nonEmpty = lines.filter(l => l.trim())
      if (nonEmpty.length > 1) {
        const lineCalls = []
        let allCalls = true
        for (const l of nonEmpty) {
          let s = l.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
          if (!s.startsWith('{')) { allCalls = false; break }
          const v = parseJsonValue(s)
          const c = callsFromValue(v, allowed)
          if (!c?.length) { allCalls = false; break }
          lineCalls.push(...c)
        }
        if (allCalls && lineCalls.length) {
          calls.push(...lineCalls)
          rest = ''
        }
      }
    }
  }
  return { content: calls.length ? rest.trim() : rest, calls }
}

export function toOpenAIToolCalls(calls) {
  return calls.map(c => ({
    id: 'call_' + randomUUID().replace(/-/g, '').slice(0, 24),
    type: 'function',
    function: { name: c.name, arguments: c.arguments },
  }))
}