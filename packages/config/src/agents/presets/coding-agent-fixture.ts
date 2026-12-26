import type { RequestListener } from 'node:http'
import type { AddressInfo } from 'node:net'

import { createServer } from 'node:http'

import { runAlint } from '@alint-js/core'
import { onTestFinished } from 'vitest'

import { createBasicCodingAgentRule } from './basic-coding-agent'

export async function runCodingRule(handler: RequestListener, signal?: AbortSignal) {
  const server = createServer(handler)
  onTestFinished(() => {
    server.close()
    server.closeAllConnections()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  const review = createBasicCodingAgentRule({
    builtInAgent: 'basic-coding-agent',
    excludeFiles: [],
    filePath: 'rule.alint.toml',
    instruction: 'Review the file.',
    name: 'review',
  })

  const demo = {
    rules: { review },
  }
  const provider = {
    endpoint: `http://127.0.0.1:${port}/v1`,
    id: 'local',
    models: [
      { id: 'default' },
    ],
    type: 'openai-compatible' as const,
  }

  return runAlint({
    config: [
      {
        language: 'plaintext',
        plugins: { demo },
        rules: { 'demo/review': 'warn' },
      },
    ],
    files: [import.meta.filename],
    setupConfig: {
      providers: [provider],
      version: 1,
    },
    signal,
  })
}
