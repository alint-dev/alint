import type { AgentTool } from '@alint-js/core/agent'
import type { CreateToolsOptions } from '@alint-js/tools-fs'

import { definePlugin } from '@alint-js/plugin'
import { createTools as createFsTools, DEFAULT_IGNORE_PATTERNS } from '@alint-js/tools-fs'

export function createRustPlugin() {
  return definePlugin({
    configs: {
      example: [
        {
          files: ['**/*.rs'],
          language: 'plaintext',
          rules: {},
        },
      ],
    },
    rules: {},
  })
}

export function createTools(cwd: string, options: CreateToolsOptions = {}): AgentTool[] {
  return createFsTools(cwd, {
    ...options,
    ignore: options.ignore ?? [...DEFAULT_IGNORE_PATTERNS, '**/target/**'],
  })
}

export const rustPlugin = createRustPlugin()

export default rustPlugin
