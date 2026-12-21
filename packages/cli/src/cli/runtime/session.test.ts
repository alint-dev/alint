import type { AlintConfig } from '@alint-js/core'

import type { CliIo } from '../types'

import process from 'node:process'

import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { getGlobalSetupConfigPath, writeSetupConfig } from '@alint-js/config'
import { describe, expect, it, vi } from 'vitest'

import * as alintCore from '@alint-js/core'

import { runResultWith } from '../test-support'
import { createRunSession } from './session'

async function createTestIo(): Promise<CliIo> {
  const cwd = await mkdtemp(join(tmpdir(), 'alint-session-'))
  const configHome = await mkdtemp(join(tmpdir(), 'alint-session-home-'))

  return {
    cwd,
    env: { ...process.env, XDG_CONFIG_HOME: configHome },
    stderr: {
      write: () => true,
    },
    stdout: {
      write: () => true,
    },
  }
}

async function writeFixture(cwd: string): Promise<void> {
  await writeFile(join(cwd, 'demo.ts'), 'export function load() {\n  return 1\n}\n')
  await writeFile(join(cwd, 'alint.config.ts'), `
export default [
  {
    files: ['**/*.ts'],
    plugins: {
      company: {
        rules: {
          'prefer-load': {
            languages: 'any',
            create: (ctx) => ({
              onTargetFunction: async (target) => {
                ctx.report({
                  filePath: target.file.path,
                  message: 'Problem found',
                  loc: target.loc,
                })
              },
            }),
          },
        },
      },
    },
    rules: {
      'company/prefer-load': 'warn',
    },
  },
]
`)
}

describe('createRunSession', () => {
  it('hands every run the identical setupConfig object', async () => {
    // core hashes setupConfig into modelHash. Two runs given different objects get different cache
    // keys, and the cacheOnly pass then cannot read what the paid run wrote.
    const io = await createTestIo()
    await writeFixture(io.cwd)

    const runAlint = vi.spyOn(alintCore, 'runAlint').mockResolvedValue(runResultWith())
    const session = await createRunSession(io)

    try {
      await session.run({ cacheOnly: true })
      await session.run({})

      expect(runAlint.mock.calls[0]?.[0]?.setupConfig).toBe(session.setupConfig)
      expect(runAlint.mock.calls[1]?.[0]?.setupConfig).toBe(session.setupConfig)
    }
    finally {
      runAlint.mockRestore()
      await session.shutdown()
    }
  })

  it('normalizes setup config once, not per run', async () => {
    const io = await createTestIo()
    await writeFixture(io.cwd)

    const startModelAdapters = vi.fn().mockResolvedValue({
      setupConfig: { providers: [], version: 1 },
      shutdown: () => Promise.resolve(),
    })
    const runAlint = vi.spyOn(alintCore, 'runAlint').mockResolvedValue(runResultWith())
    const session = await createRunSession(io, { startModelAdapters })

    try {
      await session.run({ cacheOnly: true })
      await session.run({ cacheOnly: true })
      await session.run({})

      expect(startModelAdapters).toHaveBeenCalledTimes(1)
    }
    finally {
      runAlint.mockRestore()
      await session.shutdown()
    }
  })

  it('starts no loopback gateway when no provider declares ACP models', async () => {
    // normalizeSetupConfig calls the ACP adapter only for a provider that has ACP models,
    // avoiding unnecessary loopback listeners when all models are ordinary HTTP providers.
    const io = await createTestIo()
    await writeFixture(io.cwd)
    await writeSetupConfig(getGlobalSetupConfigPath(io.env ?? process.env), {
      providers: [
        {
          endpoint: 'https://models.example/v1',
          id: 'remote',
          models: [
            { id: 'small' },
          ],
          type: 'openai-compatible',
        },
      ],
      version: 1,
    })

    const session = await createRunSession(io)

    try {
      expect(session.setupConfig.providers).toHaveLength(1)
      expect(session.setupConfig.providers[0]?.endpoint).toBe('https://models.example/v1')
    }
    finally {
      await session.shutdown()
    }
  })

  it('shuts adapters down exactly once', async () => {
    const io = await createTestIo()
    await writeFixture(io.cwd)

    const shutdown = vi.fn().mockResolvedValue(undefined)
    const session = await createRunSession(io, {
      startModelAdapters: vi.fn().mockResolvedValue({
        setupConfig: { providers: [], version: 1 },
        shutdown,
      }),
    })

    await session.shutdown()
    await session.shutdown()

    expect(shutdown).toHaveBeenCalledTimes(1)
  })

  it('discovers targets from the session cwd and forwards run options to core', async () => {
    const io = await createTestIo()
    await writeFixture(io.cwd)

    const runAlint = vi.spyOn(alintCore, 'runAlint').mockResolvedValue(runResultWith())
    const session = await createRunSession(io)
    const { signal } = new AbortController()

    try {
      await session.run({
        cacheOnly: true,
        inputs: ['demo.ts'],
        projectTargets: false,
        runner: { stats: false },
        signal,
      })

      expect(runAlint).toHaveBeenCalledWith(expect.objectContaining({
        cacheOnly: true,
        cwd: io.cwd,
        defaultModel: 'default',
        files: ['demo.ts'],
        projectTargets: false,
        runner: { stats: false },
        signal,
      }))
    }
    finally {
      runAlint.mockRestore()
      await session.shutdown()
    }
  })

  it('uses a preloaded config and resolved targets without reading project inputs again', async () => {
    const io = await createTestIo()
    const config: AlintConfig = []
    const targets = {
      directories: ['virtual-directory'],
      files: ['missing.ts'],
    }
    const startModelAdapters = vi.fn().mockResolvedValue({
      setupConfig: { providers: [], version: 1 },
      shutdown: () => Promise.resolve(),
    })
    const runAlint = vi.spyOn(alintCore, 'runAlint').mockResolvedValue(runResultWith())
    const session = await createRunSession(io, { config, startModelAdapters })

    try {
      await session.run({ targets })

      expect(session.config).toBe(config)
      expect(runAlint.mock.calls[0]?.[0]?.config).toBe(config)
      expect(runAlint.mock.calls[0]?.[0]?.directories).toBe(targets.directories)
      expect(runAlint.mock.calls[0]?.[0]?.files).toBe(targets.files)
    }
    finally {
      runAlint.mockRestore()
      await session.shutdown()
    }
  })

  it('rejects an input pattern that matches no file', async () => {
    // The lint command converts this to exit code 2. The session must not run on an empty target
    // list instead.
    const io = await createTestIo()
    await writeFixture(io.cwd)

    const session = await createRunSession(io)

    try {
      await expect(session.run({
        inputs: ['missing/**/*.ts'],
      })).rejects.toThrow('No files matching')
    }
    finally {
      await session.shutdown()
    }
  })

  it('reuses cached results across separate sessions when an ACP provider binds a new loopback port', async () => {
    const io = await createTestIo()
    const cachePath = join(io.cwd, '.alintcache')
    let handlerCalls = 0

    await writeFile(join(io.cwd, 'demo.ts'), 'export function load() {\n  return 1\n}\n')
    await writeSetupConfig(getGlobalSetupConfigPath(io.env ?? process.env), {
      providers: [
        {
          endpoint: 'https://models.example/v1',
          id: 'mixed',
          models: [
            { id: 'remote' },
            {
              args: ['--stdio'],
              command: 'unused-acp-agent',
              driver: 'acp',
              env: { ACP_PROFILE: 'default' },
              id: 'codex',
            },
          ],
          type: 'openai-compatible',
        },
      ],
      version: 1,
    })

    const config: AlintConfig = alintCore.defineConfig([
      {
        files: ['**/*.ts'],
        plugins: {
          company: alintCore.definePlugin({
            rules: {
              'prefer-load': alintCore.defineRule({
                create: ctx => ({
                  onTargetFunction: async (target) => {
                    handlerCalls += 1
                    const model = await ctx.model('mixed/codex')
                    ctx.report({
                      filePath: target.file.path,
                      loc: target.loc,
                      message: `checked with ${model.id}`,
                    })
                  },
                }),
                languages: 'any',
              }),
            },
          }),
        },
        rules: {
          'company/prefer-load': 'warn',
        },
      },
    ])

    const firstSession = await createRunSession(io, { config })
    let firstEndpoint: string | undefined

    try {
      firstEndpoint = firstSession.setupConfig.providers[1]?.endpoint
      const firstResult = await firstSession.run({
        inputs: ['demo.ts'],
        runner: {
          cache: { location: cachePath },
        },
      })

      expect(firstResult.execution.completed).toBe(1)
      expect(firstResult.execution.cached).toBe(0)
      expect(handlerCalls).toBe(1)
    }
    finally {
      await firstSession.shutdown()
    }

    const secondSession = await createRunSession({
      ...io,
      env: { ...io.env, UNRELATED_SHELL_SESSION: 'different-process' },
    }, { config })

    try {
      const secondEndpoint = secondSession.setupConfig.providers[1]?.endpoint

      expect(firstEndpoint).toMatch(/^http:\/\/127\.0\.0\.1:/)
      expect(secondEndpoint).toMatch(/^http:\/\/127\.0\.0\.1:/)
      expect(secondEndpoint).not.toBe(firstEndpoint)

      // Simulates an editor/LSP cacheOnly pass reading what a prior CLI process wrote.
      const cacheOnlyResult = await secondSession.run({
        cacheOnly: true,
        inputs: ['demo.ts'],
        runner: {
          cache: { location: cachePath },
        },
      })

      expect(cacheOnlyResult.execution.cached).toBe(1)
      expect(cacheOnlyResult.execution.skipped).toBe(0)
      expect(cacheOnlyResult.diagnostics).toHaveLength(1)
      expect(cacheOnlyResult.diagnostics[0]).toMatchObject({
        cached: true,
        message: 'checked with codex',
      })

      // Simulates a subsequent CLI process reusing the warm cache instead of re-running rules.
      const secondResult = await secondSession.run({
        inputs: ['demo.ts'],
        runner: {
          cache: { location: cachePath },
        },
      })

      expect(secondResult.execution.cached).toBe(1)
      expect(secondResult.execution.completed).toBe(0)
      expect(handlerCalls).toBe(1)
    }
    finally {
      await secondSession.shutdown()
    }
  })

  it('reuses cached results for non-ACP rules when an ACP provider is present in setup config', async () => {
    const io = await createTestIo()
    const cachePath = join(io.cwd, '.alintcache')
    let handlerCalls = 0

    await writeFile(join(io.cwd, 'demo.ts'), 'export function load() {\n  return 1\n}\n')
    await writeSetupConfig(getGlobalSetupConfigPath(io.env ?? process.env), {
      providers: [
        {
          endpoint: 'https://models.example/v1',
          id: 'remote',
          models: [
            { id: 'small' },
          ],
          type: 'openai-compatible',
        },
        {
          id: 'local-acp',
          models: [
            { command: 'unused-acp-agent', driver: 'acp', id: 'codex' },
          ],
        },
      ],
      version: 1,
    })

    const config: AlintConfig = alintCore.defineConfig([
      {
        files: ['**/*.ts'],
        plugins: {
          company: alintCore.definePlugin({
            rules: {
              'prefer-load': alintCore.defineRule({
                create: ctx => ({
                  onTargetFunction: async (target) => {
                    handlerCalls += 1
                    const model = await ctx.model('remote/small')
                    ctx.report({
                      filePath: target.file.path,
                      loc: target.loc,
                      message: `checked with ${model.id}`,
                    })
                  },
                }),
                languages: 'any',
              }),
            },
          }),
        },
        rules: {
          'company/prefer-load': 'warn',
        },
      },
    ])

    const firstSession = await createRunSession(io, { config })
    try {
      await firstSession.run({
        inputs: ['demo.ts'],
        runner: {
          cache: { location: cachePath },
        },
      })
      expect(handlerCalls).toBe(1)
    }
    finally {
      await firstSession.shutdown()
    }

    const secondSession = await createRunSession(io, { config })
    try {
      const result = await secondSession.run({
        inputs: ['demo.ts'],
        runner: {
          cache: { location: cachePath },
        },
      })
      expect(result.execution.cached).toBe(1)
      expect(result.execution.completed).toBe(0)
      expect(handlerCalls).toBe(1)
    }
    finally {
      await secondSession.shutdown()
    }
  })

  it.each([
    {
      label: 'command',
      nextModel: {
        args: ['--stdio'],
        command: 'updated-acp-agent',
        cwd: '.',
        driver: 'acp' as const,
        env: { ACP_PROFILE: 'default' },
        id: 'codex',
      },
    },
    {
      label: 'args',
      nextModel: {
        args: ['--stdio', '--fast'],
        command: 'unused-acp-agent',
        cwd: '.',
        driver: 'acp' as const,
        env: { ACP_PROFILE: 'default' },
        id: 'codex',
      },
    },
    {
      label: 'cwd',
      nextModel: {
        args: ['--stdio'],
        command: 'unused-acp-agent',
        cwd: './nested',
        driver: 'acp' as const,
        env: { ACP_PROFILE: 'default' },
        id: 'codex',
      },
    },
    {
      label: 'env',
      nextModel: {
        args: ['--stdio'],
        command: 'unused-acp-agent',
        cwd: '.',
        driver: 'acp' as const,
        env: { ACP_PROFILE: 'strict' },
        id: 'codex',
      },
    },
  ])('invalidates cross-session cache when ACP model $label changes', async ({ nextModel }) => {
    const io = await createTestIo()
    const cachePath = join(io.cwd, '.alintcache')
    const setupPath = getGlobalSetupConfigPath(io.env ?? process.env)
    let handlerCalls = 0

    await writeFile(join(io.cwd, 'demo.ts'), 'export function load() {\n  return 1\n}\n')
    await writeSetupConfig(setupPath, {
      providers: [
        {
          id: 'acp-only',
          models: [
            {
              args: ['--stdio'],
              command: 'unused-acp-agent',
              cwd: '.',
              driver: 'acp',
              env: { ACP_PROFILE: 'default' },
              id: 'codex',
            },
          ],
        },
      ],
      version: 1,
    })

    const config: AlintConfig = alintCore.defineConfig([
      {
        files: ['**/*.ts'],
        plugins: {
          company: alintCore.definePlugin({
            rules: {
              'prefer-load': alintCore.defineRule({
                create: ctx => ({
                  onTargetFunction: (target) => {
                    handlerCalls += 1
                    ctx.report({
                      filePath: target.file.path,
                      loc: target.loc,
                      message: `run ${handlerCalls}`,
                    })
                  },
                }),
                languages: 'any',
              }),
            },
          }),
        },
        rules: {
          'company/prefer-load': 'warn',
        },
      },
    ])

    const firstSession = await createRunSession(io, { config })
    try {
      const firstResult = await firstSession.run({
        inputs: ['demo.ts'],
        runner: {
          cache: { location: cachePath },
        },
      })
      expect(firstResult.execution.completed).toBe(1)
      expect(handlerCalls).toBe(1)
    }
    finally {
      await firstSession.shutdown()
    }

    await writeSetupConfig(setupPath, {
      providers: [
        {
          id: 'acp-only',
          models: [nextModel],
        },
      ],
      version: 1,
    })

    const secondSession = await createRunSession(io, { config })
    try {
      const secondResult = await secondSession.run({
        inputs: ['demo.ts'],
        runner: {
          cache: { location: cachePath },
        },
      })
      expect(secondResult.execution.cached).toBe(0)
      expect(secondResult.execution.completed).toBe(1)
      expect(handlerCalls).toBe(2)
    }
    finally {
      await secondSession.shutdown()
    }
  })
})
