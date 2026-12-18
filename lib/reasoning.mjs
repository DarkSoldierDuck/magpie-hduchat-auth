// Classify a complete Dify reply before any OpenAI delta is emitted. Streaming
// classifiers cannot retract analysis already sent as content when a closing
// marker arrives in a later fragment.
export class ReasoningParser {
  constructor() {
    this.text = ''
    this.done = false
  }

  push(text) {
    this.text += text
    return { reasoning: '', content: '' }
  }

  finish() {
    if (this.done) return { reasoning: '', content: '' }
    const clean = (reasoning, content) => ({ reasoning, content: content.replace(/^\s*\n/, '') })
    this.done = true
    this.text = this.text.replace(/^<\/details>/, '')
    const result = { reasoning: '', content: this.text }
    const english = /^Here's a thinking process:/i.exec(this.text)
    if (english) {
      const body = this.text.slice(english[0].length)
      const end = /<\/details>|<\/think>/i.exec(body)
      const boundary = /\n\n\s*(?:Response|Final Response|Final Answer)\s*:\s*/i.exec(body)
      if (end) {
        result.reasoning = body.slice(0, end.index)
        result.content = body.slice(end.index + end[0].length)
      } else if (boundary) {
        result.reasoning = body.slice(0, boundary.index)
        result.content = body.slice(boundary.index + boundary[0].length)
      } else {
        result.reasoning = body
        result.content = ''
      }
      return clean(result.reasoning, result.content)
    }
    const start = /<think>|<details>/i.exec(this.text)
    if (start) {
      const body = this.text.slice(start.index + start[0].length)
      const end = /<\/details>|<\/think>/i.exec(body)
      if (end) {
        result.reasoning = body.slice(0, end.index)
        result.content = this.text.slice(0, start.index) + body.slice(end.index + end[0].length)
      }
      return clean(result.reasoning, result.content)
    }
    // The app omits the opening details tag on longer conversations.
    const end = /<\/details>|<\/think>/i.exec(this.text)
    if (end) {
      result.reasoning = this.text.slice(0, end.index)
      result.content = this.text.slice(end.index + end[0].length)
    }
    return clean(result.reasoning, result.content)
  }
}

export function estimateUsage(query, content, reasoning = '') {
  const estimate = text => Math.max(1, Math.ceil([...String(text)].reduce((n, char) => n + (char.charCodeAt(0) > 255 ? 1 : 0.35), 0)))
  const prompt_tokens = estimate(query)
  const completion_tokens = estimate(content + reasoning)
  return { prompt_tokens, completion_tokens, total_tokens: prompt_tokens + completion_tokens }
}
