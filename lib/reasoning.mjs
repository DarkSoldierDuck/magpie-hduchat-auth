// The web model sometimes writes its analysis as ordinary text. Harness and
// other OpenAI clients understand reasoning_content, not these app-specific labels.
export class ReasoningParser {
  constructor() {
    this.pending = ''
    this.thinking = false
    this.markerChecked = false
  }

  push(text) {
    this.pending += text
    const output = { reasoning: '', content: '' }
    while (this.pending) {
      if (this.thinking) {
        const end = Math.min(...['</details>', '</think>'].map(tag => {
          const index = this.pending.indexOf(tag)
          return index < 0 ? Infinity : index
        }))
        if (this.openDetails && !this.englishPrefix) {
          this.openDetails = false
          this.thinking = false
          this.pending = this.pending.replace(/^<\/details>/, '')
          continue
        }
        if (Number.isFinite(end)) {
          output.reasoning += this.pending.slice(0, end)
          this.pending = this.pending.slice(end).replace(/^<\/(?:details|think)>/, '')
          this.thinking = false
          continue
        }
        const hold = this.pending.lastIndexOf('</') >= 0 ? 10 : 0
        if (this.englishPrefix && hold) {
          output.reasoning += this.pending
          this.pending = ''
          break
        }
        if (this.pending.length <= hold) break
        if (this.englishPrefix) {
          const boundary = /\n\n\s*(?:Response|Final Response|Final Answer)\s*:\s*/i.exec(this.pending)
          if (!boundary) break
          output.reasoning += this.pending.slice(0, boundary.index)
          this.pending = this.pending.slice(boundary.index + boundary[0].length)
          this.thinking = false
          this.englishPrefix = false
          continue
        }
        output.reasoning += this.pending.slice(0, this.pending.length - hold)
        this.pending = this.pending.slice(this.pending.length - hold)
        break
      }
      const marker = this.pending.search(/<think>|<details>|Here's a thinking process:/i)
      if (marker < 0) {
        if (!this.markerChecked) {
          const close = this.pending.indexOf('</details>')
          if (close >= 0) {
            output.reasoning += this.pending.slice(0, close)
            output.content += this.pending.slice(close + 10).trimStart()
            this.pending = ''
            break
          }
          const partialClose = this.pending.indexOf('</')
          if (partialClose >= 0 && this.pending.length - partialClose < 10) {
            this.pending = this.pending.slice(partialClose)
            break
          }
        }
        if (!this.markerChecked && this.pending.length < 28) break
        this.markerChecked = true
        // Keep a possible partial opening tag until the next Dify delta.
        const hold = this.pending.lastIndexOf('<')
        if (hold >= 0 && this.pending.length - hold < 10) {
          output.content += this.pending.slice(0, hold)
          this.pending = this.pending.slice(hold)
        } else {
          output.content += this.pending
          this.pending = ''
        }
        break
      }
      output.content += this.pending.slice(0, marker)
      const rest = this.pending.slice(marker)
      if (/^<think>/i.test(rest)) this.pending = rest.slice(7)
      else if (/^<details>/i.test(rest)) this.pending = rest.slice(9)
      else this.pending = rest.replace(/^Here's a thinking process:/i, '')
      this.englishPrefix = /^Here's a thinking process:/i.test(rest)
      if (this.openDetails && !this.englishPrefix) {
        this.openDetails = false
        this.pending = this.pending.replace(/^<\/details>/, '')
        this.openDetails = false
      }
      this.thinking = true
    }
    return output
  }

  finish() {
    const output = { reasoning: '', content: '' }
    if (this.thinking) output.reasoning = this.pending
    else output.content = this.pending
    this.pending = ''
    return output
  }
}

// The web share endpoint does not expose billing tokens. These estimates keep
// gateway metrics useful without claiming to be the school's official accounting.
export function estimateUsage(prompt, content, reasoning) {
  const count = text => Math.ceil([...text].reduce((n, c) => n + (c.charCodeAt(0) > 255 ? 1 : 0.25), 0))
  const input = count(prompt)
  const output = count(content + reasoning)
  return { prompt_tokens: input, completion_tokens: output, total_tokens: input + output }
}
