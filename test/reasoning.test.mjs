import test from 'node:test'
import assert from 'node:assert/strict'
import { ReasoningParser, estimateUsage } from '../lib/reasoning.mjs'

function parse(parts) {
  const parser = new ReasoningParser()
  const result = { reasoning: '', content: '' }
  for (const part of [...parts, null]) {
    const delta = part === null ? parser.finish() : parser.push(part)
    result.reasoning += delta.reasoning
    result.content += delta.content
  }
  return result
}

test('English analysis prefix is reasoning, not a session title', () => {
  const result = parse(["Here's a thinking process:", '\n1. Analyze the request\n\nResponse: ', '询问模型身份'])
  assert.equal(result.content, '询问模型身份')
  assert.match(result.reasoning, /Analyze the request/)
})

test('unclosed details from the web model does not hide the final answer', () => {
  const result = parse(['用户询问模型。</details>\n\n', '我是杭电 AI。'])
  assert.equal(result.content, '我是杭电 AI。')
  assert.equal(result.reasoning, '用户询问模型。')
})

test('unmarked analysis fragmented before details stays reasoning', () => {
  const parts = []
  const text = 'The user said hello (Hello).\nI should respond politely in Chinese.\n</details>\n\n你好！'
  for (let i = 0; i < text.length; i += 3) parts.push(text.slice(i, i + 3))
  const result = parse(parts)
  assert.equal(result.content, '你好！')
  assert.equal(result.reasoning, 'The user said hello (Hello).\nI should respond politely in Chinese.\n')
})

test('a complete closing details tag separates preceding analysis', () => {
  const result = parse(['The user said hello.', '</details>', '\n\n你好！'])
  assert.equal(result.content, '你好！')
  assert.equal(result.reasoning, 'The user said hello.')
})

test('think markers split between deltas are not sent as reply', () => {
  const result = parse(['<th', 'ink>分析', '</think>', '最终回复'])
  assert.equal(result.content, '最终回复')
  assert.equal(result.reasoning, '分析')
})

test('tagged analysis streams immediately and content streams after closing', () => {
  const parser = new ReasoningParser()
  assert.deepEqual(parser.push('<think>先分析'), { reasoning: '先分析', content: '' })
  assert.deepEqual(parser.push('再分析'), { reasoning: '再分析', content: '' })
  assert.deepEqual(parser.push('。</think>第一'), { reasoning: '。', content: '第一' })
  assert.deepEqual(parser.push('句。第二'), { reasoning: '', content: '句。第二' })
  assert.deepEqual(parser.push('句。'), { reasoning: '', content: '句。' })
})

test('partial opening and closing tags do not emit literal marker text', () => {
  const parser = new ReasoningParser()
  assert.deepEqual(parser.push('<th'), { reasoning: '', content: '' })
  assert.deepEqual(parser.push('ink>分析</de'), { reasoning: '分析', content: '' })
  assert.deepEqual(parser.push('tails>回复'), { reasoning: '', content: '回复' })
})

test('unmarked analysis becomes live content immediately after closing tag', () => {
  const parser = new ReasoningParser()
  assert.deepEqual(parser.push('用户问这是什么'), { reasoning: '用户问这是什么', content: '' })
  assert.deepEqual(parser.push('意思，需要分析。</de'), { reasoning: '意思，需要分析。', content: '' })
  assert.deepEqual(parser.push('tails>第一'), { reasoning: '', content: '第一' })
  assert.deepEqual(parser.push('句第二句'), { reasoning: '', content: '句第二句' })
})

test('a stable analysis opening streams as thinking without a closing tag', () => {
  const parser = new ReasoningParser()
  const first = parser.push('用户问“你好”是什么意思，我应该先分析一下用户意图。')
  assert.match(first.reasoning, /^用户问/)
  assert.equal(first.content, '')
})

test('an English thinking opening split into single characters stays reasoning', () => {
  const parser = new ReasoningParser()
  let reasoning = ''
  let content = ''
  for (const char of "Here's a thinking process:\n\n1. Analyze the request\n\n") {
    const delta = parser.push(char)
    reasoning += delta.reasoning
    content += delta.content
  }
  const end = parser.finish()
  reasoning += end.reasoning
  content += end.content
  assert.equal(content, '')
  assert.match(reasoning, /Analyze the request/)
})

test('a continuation analysis beginning with 用户连续 streams as thinking', () => {
  const parser = new ReasoningParser()
  const first = parser.push('用户连续三次发送“继续”，但当前会话没有上下文表明之前在进行什么任务。')
  assert.match(first.reasoning, /^用户连续/)
  assert.equal(first.content, '')
})

test('a normal opening streams as content without waiting for a closing tag', () => {
  const parser = new ReasoningParser()
  const first = parser.push('你好！这是一个普通回答，不需要任何分析过程。')
  assert.equal(first.reasoning, '')
  assert.match(first.content, /^你好！/)
})

test('usage covers reasoning and reply with finite counts', () => {
  const usage = estimateUsage('用户的问题', '最终回复', '分析过程')
  assert.ok(usage.prompt_tokens > 0)
  assert.ok(usage.completion_tokens > 0)
  assert.equal(usage.total_tokens, usage.prompt_tokens + usage.completion_tokens)
})
