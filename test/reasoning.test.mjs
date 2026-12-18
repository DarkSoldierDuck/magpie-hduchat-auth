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

test('think markers split between deltas are not sent as reply', () => {
  const result = parse(['<th', 'ink>分析', '</think>', '最终回复'])
  assert.equal(result.content, '最终回复')
  assert.equal(result.reasoning, '分析')
})

test('usage covers reasoning and reply with finite counts', () => {
  const usage = estimateUsage('用户的问题', '最终回复', '分析过程')
  assert.ok(usage.prompt_tokens > 0)
  assert.ok(usage.completion_tokens > 0)
  assert.equal(usage.total_tokens, usage.prompt_tokens + usage.completion_tokens)
})
