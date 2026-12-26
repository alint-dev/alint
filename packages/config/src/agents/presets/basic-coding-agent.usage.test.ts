import { json } from 'node:stream/consumers'

import { expect, it } from 'vitest'

import { runCodingRule } from './coding-agent-fixture'

it('requests and records the final usage chunk of a streamed report', async () => {
  const result = await runCodingRule(async (request, response) => {
    const body = await json(request) as { stream_options?: { include_usage?: boolean } }
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const report = {
      function: { arguments: '{"findings":[]}', name: 'report_findings' },
      id: 'report',
      index: 0,
      type: 'function',
    }
    const delta = {
      tool_calls: [report],
    }
    const choices = [
      { delta, finish_reason: 'tool_calls', index: 0 },
    ]
    response.write(`data: ${JSON.stringify({ choices })}\n\n`)
    if (body.stream_options?.include_usage === true) {
      const usage = { completion_tokens: 5, prompt_tokens: 11, total_tokens: 16 }
      response.write(`data: ${JSON.stringify({ choices: [], usage })}\n\n`)
    }
    response.end('data: [DONE]\n\n')
  })

  expect(result.usage.records).toHaveLength(1)
  expect(result.usage.records[0]).toMatchObject({
    inputTokens: 11,
    outputTokens: 5,
    ruleId: 'demo/review',
    totalTokens: 16,
  })
})
