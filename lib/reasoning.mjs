// Split the web model's analysis from its response without leaking analysis
// into content when Dify splits a closing tag across deltas.
const openingTags = ['<think>', '<details>', "Here's a thinking process:"]
const closingTags = ['</details>', '</think>']
const opening = /<think>|<details>|Here's a thinking process:/i
const closing = /<\/details>|<\/think>/i

function partialTag(text, tags, lineStartOnly = false) {
  for (let i = 0; i < text.length; i++) {
    if (lineStartOnly && i > 0 && text[i - 1] !== '\n') continue
    const tail = text.slice(i).toLowerCase()
    if (tags.some(tag => tag.toLowerCase().startsWith(tail))) return i
  }
  return -1
}

function clean(content, first) {
  return first ? content.replace(/^\s+/, '') : content
}

// The app often omits <details> but its analysis still starts with one of
// these stable openings. Classify after a short prefix so normal answers are
// not forced to wait for a closing tag that will never come.
const analysisStart = /^(?:1\.\s*(?:\*\*)?(?:Analyze|分析)|The\s+(?:user|request|system)|I\s+(?:should|will|need)|用户|根据(?:系统)?设定)/i

function classifyStart(text) {
  const trimmed = text.replace(/^\s+/, '')
  if (analysisStart.test(trimmed)) return 'reasoning'
  if (trimmed.length >= 12 || trimmed.includes('\n')) return 'content'
  return null
}

export class ReasoningParser {
  constructor() {
    this.pending = ''
    this.state = 'start'
    this.firstContent = true
  }

  push(text) {
    this.pending += text
    const out = { reasoning: '', content: '' }
    while (this.pending) {
      if (this.state === 'content') {
        const text = clean(this.pending, this.firstContent)
        if (text) this.firstContent = false
        out.content += text
        this.pending = ''
        break
      }
      if (this.state === 'reasoning') {
        const end = closing.exec(this.pending)
        if (end) {
          out.reasoning += this.pending.slice(0, end.index)
          this.pending = this.pending.slice(end.index + end[0].length)
          this.state = 'content'
          continue
        }
        if (this.english) {
          const boundary = /\n\n\s*(?:Response|Final Response|Final Answer)\s*:\s*/i.exec(this.pending)
          if (boundary) {
            out.reasoning += this.pending.slice(0, boundary.index)
            this.pending = this.pending.slice(boundary.index + boundary[0].length)
            this.state = 'content'
            continue
          }
        }
        // Flush completed text; only a suffix that might become a closing tag
        // needs to wait for the next delta.
        const endPart = partialTag(this.pending, closingTags)
        const safe = endPart < 0 ? this.pending.length : endPart
        if (!safe) break
        out.reasoning += this.pending.slice(0, safe)
        this.pending = this.pending.slice(safe)
        break
      }
      const start = opening.exec(this.pending)
      const end = closing.exec(this.pending)
      const endPart = partialTag(this.pending, closingTags)
      if (endPart > 0 && (!start || endPart <= start.index)) {
        const prefix = this.pending.slice(0, endPart)
        const kind = classifyStart(prefix) || 'content'
        if (kind === 'reasoning') out.reasoning += prefix
        else {
          out.content += clean(prefix, this.firstContent)
          this.firstContent = false
        }
        this.state = kind
        this.pending = this.pending.slice(endPart)
        break
      }
      if (start && (!end || start.index < end.index)) {
        this.pending = this.pending.slice(start.index + start[0].length)
        this.state = 'reasoning'
        this.english = start[0].toLowerCase().startsWith("here's")
        continue
      }
      if (end) {
        // No opening marker: emit preceding text as reasoning now, not as
        // provisional content that a client can never retract.
        out.reasoning += this.pending.slice(0, end.index)
        this.pending = this.pending.slice(end.index + end[0].length)
        this.state = 'content'
        this.pending = clean(this.pending, true)
        continue
      }
      const startPart = partialTag(this.pending, openingTags, true)
      if (endPart === 0 && (startPart < 0 || endPart <= startPart)) break
      if (startPart >= 0) {
        this.pending = this.pending.slice(startPart)
        break
      }
      const kind = classifyStart(this.pending)
      if (kind) {
        this.state = kind
        if (kind === 'content') this.pending = clean(this.pending, this.firstContent)
        continue
      }
      break
    }
    return out
  }

  finish() {
    const tail = this.pending
    this.pending = ''
    if (!tail) return { reasoning: '', content: '' }
    if (this.state === 'content') return { reasoning: '', content: clean(tail, this.firstContent) }
    const reasoning = this.state === 'reasoning' || classifyStart(tail) === 'reasoning'
    return reasoning ? { reasoning: tail, content: '' } : { reasoning: '', content: clean(tail, this.firstContent) }
  }
}

export function estimateUsage(query, content, reasoning = '') {
  const estimate = text => Math.max(1, Math.ceil([...String(text)].reduce((n, char) => n + (char.charCodeAt(0) > 255 ? 1 : 0.35), 0)))
  const prompt_tokens = estimate(query)
  const completion_tokens = estimate(content + reasoning)
  return { prompt_tokens, completion_tokens, total_tokens: prompt_tokens + completion_tokens }
}
