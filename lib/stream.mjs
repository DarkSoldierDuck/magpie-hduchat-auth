import { ProviderError } from './errors.mjs'

export function parseDifySse(text) {
  const events = []
  for (const block of text.replace(/\r\n/g, '\n').split('\n\n')) {
    const data = block.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).join('\n')
    if (!data || data === '[DONE]') continue
    try {
      const ev = JSON.parse(data)
      if (ev.event === 'message' && typeof ev.answer === 'string') events.push({ type: 'delta', text: ev.answer })
      else if (ev.event === 'error') events.push({ type: 'error', message: ev.data?.message || ev.message || 'Dify 返回错误' })
      else if (ev.event === 'message_end') events.push({ type: 'end' })
    } catch {}
  }
  return events
}

export async function streamDify(res, { onDelta = () => {}, onDone = () => {}, onError = () => {} } = {}) {
  if (!res.ok || !String(res.headers.get('content-type') || '').includes('text/event-stream')) {
    throw new ProviderError(`Dify 返回 ${res.status}，请重新登录后重试。`, { status: res.status >= 400 ? res.status : 502, signIn: res.status === 401 || res.status === 403 ? 'expired' : undefined })
  }
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      buffer += done ? '' : decoder.decode(value, { stream: true })
      buffer = buffer.replace(/\r\n/g, '\n')
      let index
      while ((index = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, index); buffer = buffer.slice(index + 2)
        for (const ev of parseDifySse(block)) {
          if (ev.type === 'delta') onDelta(ev.text)
          else if (ev.type === 'end') onDone()
          else if (ev.type === 'error') onError(new ProviderError(ev.message))
        }
      }
      if (done) break
    }
    onDone()
  } finally { reader.releaseLock() }
}
