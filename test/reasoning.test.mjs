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
  assert.deepEqual(parser.push('分析一'), { reasoning: '', content: '' })
  assert.deepEqual(parser.push('分析二</de'), { reasoning: '分析一分析二', content: '' })
  assert.deepEqual(parser.push('tails>第一'), { reasoning: '', content: '第一' })
  assert.deepEqual(parser.push('句第二句'), { reasoning: '', content: '句第二句' })
})

test('usage covers reasoning and reply with finite counts', () => {
  const usage = estimateUsage('用户的问题', '最终回复', '分析过程')
  assert.ok(usage.prompt_tokens > 0)
  assert.ok(usage.completion_tokens > 0)
  assert.equal(usage.total_tokens, usage.prompt_tokens + usage.completion_tokens)
})
