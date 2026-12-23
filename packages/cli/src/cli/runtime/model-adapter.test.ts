import { resolve } from 'pathe'
import { describe, expect, it } from 'vitest'

import { startModelAdapters } from './model-adapter'

describe('runtime model adapter', () => {
  it('materializes mixed remote and ACP models under one provider identity', async () => {
    const runtime = await startModelAdapters({
      providers: [
        {
          endpoint: 'https://models.example/v1',
          id: 'mixed',
          models: [
            { id: 'remote' },
            { command: 'unused-until-requested', driver: 'acp', id: 'codex' },
          ],
          type: 'openai-compatible',
        },
      ],
      version: 1,
    }, {
      cwd: process.cwd(),
      env: process.env,
      stderr: {
        write: () => {},
      },
      stdout: {
        write: () => {},
      },
    })

    try {
      expect(runtime.setupConfig.providers).toHaveLength(2)
      expect(runtime.setupConfig.providers[0]).toMatchObject({
        endpoint: 'https://models.example/v1',
        id: 'mixed',
        models: [
          { id: 'remote' },
        ],
      })
      expect(runtime.setupConfig.providers[0]?.cacheKey).toBeUndefined()
      expect(runtime.setupConfig.providers[1]?.id).toBe('mixed')
      expect(runtime.setupConfig.providers[1]?.models).toEqual([
        { id: 'codex' },
      ])
      expect(runtime.setupConfig.providers[1]?.endpoint).toMatch(/^http:\/\/127\.0\.0\.1:/)
      expect(runtime.setupConfig.providers[1]?.cacheKey).toEqual({
        driver: 'acp',
        id: 'mixed',
        models: [
          {
            args: [],
            command: 'unused-until-requested',
            cwd: resolve(process.cwd(), '.'),
            env: undefined,
            id: 'codex',
          },
        ],
      })
    }
    finally {
      await runtime.shutdown()
    }
  })

  it('produces an identical ACP cacheKey across gateways with different ports and ambient env', async () => {
    const fileConfig = {
      providers: [
        {
          id: 'acp-only',
          models: [
            {
              args: ['--stdio'],
              command: 'unused-until-requested',
              cwd: './sub',
              driver: 'acp' as const,
              env: { MODEL_PROFILE: 'strict' },
              id: 'codex',
            },
          ],
        },
      ],
      version: 1 as const,
    }
    const baseIo = {
      cwd: process.cwd(),
      stderr: {
        write: () => {},
      },
      stdout: {
        write: () => {},
      },
    }

    const first = await startModelAdapters(fileConfig, {
      ...baseIo,
      env: { ...process.env, SESSION_NONCE: 'one' },
    })
    const second = await startModelAdapters(fileConfig, {
      ...baseIo,
      env: { ...process.env, SESSION_NONCE: 'two' },
    })

    try {
      expect(first.setupConfig.providers[0]?.endpoint).not.toBe(second.setupConfig.providers[0]?.endpoint)
      expect(first.setupConfig.providers[0]?.cacheKey).toEqual(second.setupConfig.providers[0]?.cacheKey)
      expect(first.setupConfig.providers[0]?.cacheKey).toEqual({
        driver: 'acp',
        id: 'acp-only',
        models: [
          {
            args: ['--stdio'],
            command: 'unused-until-requested',
            cwd: resolve(process.cwd(), './sub'),
            env: { MODEL_PROFILE: 'strict' },
            id: 'codex',
          },
        ],
      })
    }
    finally {
      await Promise.all([
        first.shutdown(),
        second.shutdown(),
      ])
    }
  })

  it('changes ACP cacheKey when sub-model or configOptions change while staying invariant to configOptions key order', async () => {
    const baseIo = {
      cwd: process.cwd(),
      env: process.env,
      stderr: {
        write: () => {},
      },
      stdout: {
        write: () => {},
      },
    }
    const buildConfig = (model: string | undefined, configOptions?: Record<string, boolean | string>) => ({
      providers: [
        {
          id: 'agy',
          models: [
            {
              args: ['acp'],
              command: 'agy',
              ...(configOptions === undefined
                ? {}
                : { configOptions }),
              driver: 'acp' as const,
              id: 'reviewer',
              ...(model === undefined
                ? {}
                : { model }),
            },
          ],
        },
      ],
      version: 1 as const,
    })

    const [defaultRuntime, proLowRuntime, proHighRuntime, reorderedRuntime] = await Promise.all([
      startModelAdapters(buildConfig(undefined, {}), baseIo),
      startModelAdapters(buildConfig('gemini-2.5-pro', { fast_mode: false, thought_level: 'low' }), baseIo),
      startModelAdapters(buildConfig('gemini-2.5-pro', { fast_mode: false, thought_level: 'high' }), baseIo),
      startModelAdapters(buildConfig('gemini-2.5-pro', Object.fromEntries([
        ['thought_level', 'high'],
        ['fast_mode', false],
      ])), baseIo),
    ])

    try {
      expect(defaultRuntime.setupConfig.providers[0]?.cacheKey).toEqual({
        driver: 'acp',
        id: 'agy',
        models: [
          {
            args: ['acp'],
            command: 'agy',
            cwd: resolve(process.cwd(), '.'),
            env: undefined,
            id: 'reviewer',
          },
        ],
      })
      expect(proLowRuntime.setupConfig.providers[0]?.cacheKey).not.toEqual(
        defaultRuntime.setupConfig.providers[0]?.cacheKey,
      )
      expect(proLowRuntime.setupConfig.providers[0]?.cacheKey).not.toEqual(
        proHighRuntime.setupConfig.providers[0]?.cacheKey,
      )
      expect(proHighRuntime.setupConfig.providers[0]?.cacheKey).toEqual(
        reorderedRuntime.setupConfig.providers[0]?.cacheKey,
      )
      expect(proHighRuntime.setupConfig.providers[0]?.cacheKey).toEqual({
        driver: 'acp',
        id: 'agy',
        models: [
          {
            args: ['acp'],
            command: 'agy',
            configOptions: { fast_mode: false, thought_level: 'high' },
            cwd: resolve(process.cwd(), '.'),
            env: undefined,
            id: 'reviewer',
            model: 'gemini-2.5-pro',
          },
        ],
      })
    }
    finally {
      await Promise.all([
        defaultRuntime.shutdown(),
        proLowRuntime.shutdown(),
        proHighRuntime.shutdown(),
        reorderedRuntime.shutdown(),
      ])
    }
  })
})
