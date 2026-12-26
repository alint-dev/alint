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

  return runAlint({
    config: [
      {
        language: 'plaintext',
        plugins: {
          demo: {
            rules: { review },
          },
        },
        rules: { 'demo/review': 'warn' },
      },
    ],
    files: [import.meta.filename],
    setupConfig: {
      providers: [
        {
          endpoint: `http://127.0.0.1:${port}/v1`,
          id: 'local',
          models: [
            {
              aliases: ['default'],
              id: 'test',
            },
          ],
          type: 'openai-compatible',
        },
      ],
      version: 1,
    },
    signal,
  })
}
