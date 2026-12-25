import { describe, expect, it, vi } from 'vitest'

import { normalizeSetupConfig } from './normalize'

describe('normalize setup config', () => {
  it('normalizes ordinary models without invoking a model adapter', async () => {
    const acp = vi.fn()
    const config = await normalizeSetupConfig({
      providers: [
        {
          endpoint: 'https://models.example/v1',
          headers: { Authorization: 'Bearer token' },
          id: 'remote',
          models: [
            { id: 'first' },
            { id: 'second' },
          ],
          type: 'openai-compatible',
        },
      ],
      version: 1,
    }, { acp })

    expect(acp).not.toHaveBeenCalled()
    expect(config.providers).toHaveLength(1)
    expect(config.providers[0]).toEqual({
      endpoint: 'https://models.example/v1',
      headers: { Authorization: 'Bearer token' },
      id: 'remote',
      models: [
        { id: 'first' },
        { id: 'second' },
      ],
      type: 'openai-compatible',
    })
  })

  it('delegates only ACP models and preserves model transport order', async () => {
    const acp = vi.fn().mockResolvedValue({
      endpoint: 'http://127.0.0.1:1234/v1/',
      type: 'openai-compatible' as const,
    })
    const config = await normalizeSetupConfig({
      providers: [
        {
          endpoint: 'https://models.example/v1',
          id: 'mixed',
          models: [
            { command: 'codex-acp', driver: 'acp', id: 'codex' },
            { id: 'remote-one' },
            { id: 'remote-two' },
          ],
          type: 'openai-compatible',
        },
      ],
      version: 1,
    }, { acp })

    expect(acp).toHaveBeenCalledOnce()
    expect(acp).toHaveBeenCalledWith({
      id: 'mixed',
      models: [
        { command: 'codex-acp', driver: 'acp', id: 'codex' },
      ],
    })
    expect(config.providers).toEqual([
      {
        endpoint: 'http://127.0.0.1:1234/v1/',
        id: 'mixed',
        models: [
          { id: 'codex' },
        ],
        type: 'openai-compatible',
      },
      {
        endpoint: 'https://models.example/v1',
        id: 'mixed',
        models: [
          { id: 'remote-one' },
          { id: 'remote-two' },
        ],
        type: 'openai-compatible',
      },
    ])
  })

  it('forwards adapter cacheKey onto normalized ACP provider definitions', async () => {
    const cacheKey = {
      driver: 'acp',
      id: 'mixed',
      models: [
        {
          args: ['--stdio'],
          command: 'codex-acp',
          cwd: '/workspace',
          id: 'codex',
        },
      ],
    }
    const acp = vi.fn().mockResolvedValue({
      cacheKey,
      endpoint: 'http://127.0.0.1:4321/v1/',
      type: 'openai-compatible' as const,
    })

    const config = await normalizeSetupConfig({
      providers: [
        {
          id: 'mixed',
          models: [
            {
              args: ['--stdio'],
              command: 'codex-acp',
              driver: 'acp',
              id: 'codex',
            },
          ],
        },
      ],
      version: 1,
    }, { acp })

    expect(config.providers).toEqual([
      {
        cacheKey,
        endpoint: 'http://127.0.0.1:4321/v1/',
        id: 'mixed',
        models: [
          { id: 'codex' },
        ],
        type: 'openai-compatible',
      },
    ])
  })

  it('forwards cloned ACP model and configOptions to the adapter while stripping them from core models', async () => {
    const acp = vi.fn().mockResolvedValue({
      endpoint: 'http://127.0.0.1:5432/v1/',
      type: 'openai-compatible' as const,
    })
    const inputConfigOptions = { thought_level: 'high' }
    const config = await normalizeSetupConfig({
      providers: [
        {
          id: 'agy',
          models: [
            {
              args: ['acp'],
              command: 'agy',
              configOptions: inputConfigOptions,
              driver: 'acp',
              id: 'pro-high',
              model: 'gemini-2.5-pro',
              name: 'Pro High',
            },
          ],
        },
      ],
      version: 1,
    }, { acp })

    expect(acp).toHaveBeenCalledWith({
      id: 'agy',
      models: [
        {
          args: ['acp'],
          command: 'agy',
          configOptions: { thought_level: 'high' },
          driver: 'acp',
          id: 'pro-high',
          model: 'gemini-2.5-pro',
          name: 'Pro High',
        },
      ],
    })
    expect(acp.mock.calls[0]?.[0]?.models[0]?.configOptions).not.toBe(inputConfigOptions)
    expect(config.providers[0]?.models).toEqual([
      { id: 'pro-high', name: 'Pro High' },
    ])
  })
})
