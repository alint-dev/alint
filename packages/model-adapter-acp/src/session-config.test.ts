import type {
  AgentApp,
  NewSessionResponse,
  SessionConfigOption,
  SetSessionConfigOptionRequest,
} from '@agentclientprotocol/sdk/unstable'

import { mkdtemp, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { agent, methods, PROTOCOL_VERSION, RequestError } from '@agentclientprotocol/sdk/unstable'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { serve } from 'h3/node'
import { afterEach, describe, expect, it } from 'vitest'

import { createGateway, probeCommand, probeConnection } from './index'

function booleanOption(id: string, currentValue: boolean): SessionConfigOption {
  return {
    currentValue,
    id,
    name: id,
    type: 'boolean',
  }
}

function createConfigurableAgent(options: {
  initialConfigOptions?: SessionConfigOption[]
  legacyModels?: {
    availableModels?: Array<{ description?: null | string, modelId: string, name?: null | string }>
    currentModelId?: null | string
  }
  onInitialize?: (params: unknown) => void
  onSetConfigOption?: (params: SetSessionConfigOptionRequest, current: SessionConfigOption[]) => SessionConfigOption[]
  rejectSetModelWithMethodNotFound?: boolean
  supportClose?: boolean
}): {
  app: AgentApp
  closedSessions: string[]
  setConfigCalls: SetSessionConfigOptionRequest[]
  setModelCalls: Array<{ modelId: string, sessionId: string }>
} {
  const closedSessions: string[] = []
  const setConfigCalls: SetSessionConfigOptionRequest[] = []
  const setModelCalls: Array<{ modelId: string, sessionId: string }> = []
  let currentConfigOptions = options.initialConfigOptions ?? []

  const app = agent({ name: 'configurable-test-agent' })
    .onRequest(methods.agent.initialize, ({ params }) => {
      options.onInitialize?.(params)
      return {
        agentCapabilities: {
          loadSession: false,
          ...(options.supportClose
            ? {
                sessionCapabilities: { close: {} },
              }
            : {}),
        },
        protocolVersion: PROTOCOL_VERSION,
      }
    })
    .onRequest(methods.agent.session.new, () => ({
      ...(options.initialConfigOptions !== undefined
        ? { configOptions: currentConfigOptions }
        : {}),
      ...(options.legacyModels !== undefined
        ? { models: options.legacyModels }
        : {}),
      sessionId: 'sess-config-1',
    }) as NewSessionResponse)
    .onRequest(methods.agent.session.setConfigOption, ({ params }) => {
      setConfigCalls.push(params)
      currentConfigOptions = options.onSetConfigOption
        ? options.onSetConfigOption(params, currentConfigOptions)
        : currentConfigOptions.map((option) => {
            if (option.id !== params.configId) {
              return option
            }
            if (option.type === 'boolean' && 'type' in params && params.type === 'boolean') {
              return { ...option, currentValue: params.value }
            }
            if (option.type === 'select' && typeof params.value === 'string') {
              return { ...option, currentValue: params.value }
            }
            return option
          })
      return { configOptions: currentConfigOptions }
    })
    .onRequest('*', ({ method, params }) => {
      if (method !== 'session/set_model' || options.rejectSetModelWithMethodNotFound) {
        throw RequestError.methodNotFound(method)
      }
      const typedParams = params as { modelId: string, sessionId: string }
      setModelCalls.push(typedParams)
      return {}
    })
    .onRequest(methods.agent.session.close, ({ params }) => {
      closedSessions.push(params.sessionId)
      return {}
    })
    .onRequest(methods.agent.session.prompt, async ({ client, params }) => {
      await client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          content: { text: 'Configured OK.', type: 'text' },
          sessionUpdate: 'agent_message_chunk',
        },
      })
      return { stopReason: 'end_turn' }
    })

  return {
    app,
    closedSessions,
    setConfigCalls,
    setModelCalls,
  }
}

function selectOption(
  id: string,
  currentValue: string,
  values: string[],
  category?: SessionConfigOption['category'],
): SessionConfigOption {
  return {
    ...(category
      ? { category }
      : {}),
    currentValue,
    id,
    name: id,
    options: values.map(value => ({ name: value, value })),
    type: 'select',
  }
}

describe('aCP session model and configOptions selection', () => {
  const servers: Array<{ close: () => Promise<void> }> = []

  afterEach(async () => {
    await Promise.all(servers.splice(0).map(server => server.close()))
  })

  async function startTestGateway(models: Parameters<typeof createGateway>[0]['models']) {
    const server = await serve(createGateway({ models }), { hostname: '127.0.0.1', port: 0, silent: true }).ready()
    servers.push({
      close: () => server.close(true),
    })
    return server.url
  }

  function postCompletion(url: string | undefined, body: Record<string, unknown>) {
    return fetch(new URL('/v1/chat/completions', url), {
      body: JSON.stringify({
        messages: [
          { content: 'Review this.', role: 'user' },
        ],
        ...body,
      }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    })
  }

  it('selects model via session/set_config_option before applying dependent config options', async () => {
    const initializeParams: unknown[] = []
    const { app, setConfigCalls } = createConfigurableAgent({
      initialConfigOptions: [
        {
          category: 'model',
          currentValue: 'gemini-2.5-flash',
          id: 'model_selector',
          name: 'Model',
          options: [
            {
              group: 'google',
              name: 'Google',
              options: [
                { name: 'Gemini 2.5 Flash', value: 'gemini-2.5-flash' },
                { name: 'Gemini 2.5 Pro', value: 'gemini-2.5-pro' },
              ],
            },
          ],
          type: 'select',
        },
        selectOption('thought_level', 'low', ['low'], 'thought_level'),
        booleanOption('fast_mode', false),
      ],
      onInitialize: params => initializeParams.push(params),
      onSetConfigOption: (params, current) => current.map((option) => {
        if (option.id === 'thought_level' && params.configId === 'model_selector' && params.value === 'gemini-2.5-pro') {
          return selectOption('thought_level', 'low', ['low', 'high'], 'thought_level')
        }
        if (option.id !== params.configId) {
          return option
        }
        return option.type === 'boolean' && 'type' in params
          ? { ...option, currentValue: params.value }
          : option.type === 'select' && typeof params.value === 'string'
            ? { ...option, currentValue: params.value }
            : option
      }),
    })

    const url = await startTestGateway([
      {
        configOptions: { fast_mode: true, thought_level: 'high' },
        id: 'pro-high',
        model: 'gemini-2.5-pro',
        name: 'Pro High',
        openConnection: () => ({ agent: app, kind: 'agent-app' }),
      },
    ])

    const response = await postCompletion(url, { model: 'pro-high' })
    expect(response.status).toBe(200)
    expect(initializeParams[0]).toMatchObject({
      clientCapabilities: {
        session: {
          configOptions: { boolean: {} },
          tokenUsage: {},
        },
      },
    })
    expect(setConfigCalls).toEqual([
      { configId: 'model_selector', sessionId: 'sess-config-1', value: 'gemini-2.5-pro' },
      {
        configId: 'fast_mode',
        sessionId: 'sess-config-1',
        type: 'boolean',
        value: true,
      },
      { configId: 'thought_level', sessionId: 'sess-config-1', value: 'high' },
    ])
  })

  it('skips set_config_option RPC when currentValue already matches target model and config options', async () => {
    const { app, setConfigCalls } = createConfigurableAgent({
      initialConfigOptions: [
        selectOption('model', 'claude-sonnet-4-5', ['claude-sonnet-4-5']),
        selectOption('reasoning_effort', 'medium', ['medium']),
      ],
    })
    const url = await startTestGateway([
      {
        configOptions: { reasoning_effort: 'medium' },
        id: 'sonnet',
        model: 'claude-sonnet-4-5',
        name: 'Sonnet',
        openConnection: () => ({ agent: app, kind: 'agent-app' }),
      },
    ])

    expect((await postCompletion(url, { model: 'sonnet' })).status).toBe(200)
    expect(setConfigCalls).toEqual([])
  })

  it('falls back to legacy session/set_model when agent advertises models or omits configOptions', async () => {
    const withLegacy = createConfigurableAgent({
      legacyModels: {
        availableModels: [
          { modelId: 'gpt-5-mini' },
          { modelId: 'gpt-5-codex' },
        ],
        currentModelId: 'gpt-5-mini',
      },
    })
    const withoutMetadata = createConfigurableAgent({})
    const url = await startTestGateway([
      {
        id: 'legacy',
        model: 'gpt-5-codex',
        name: 'Legacy',
        openConnection: () => ({ agent: withLegacy.app, kind: 'agent-app' }),
      },
      {
        id: 'blind',
        model: 'gpt-5-codex',
        name: 'Blind',
        openConnection: () => ({ agent: withoutMetadata.app, kind: 'agent-app' }),
      },
    ])

    expect((await postCompletion(url, { model: 'legacy' })).status).toBe(200)
    expect((await postCompletion(url, { model: 'blind' })).status).toBe(200)
    expect(withLegacy.setModelCalls).toEqual([
      { modelId: 'gpt-5-codex', sessionId: 'sess-config-1' },
    ])
    expect(withoutMetadata.setModelCalls).toEqual([
      { modelId: 'gpt-5-codex', sessionId: 'sess-config-1' },
    ])
  })

  it.each([
    { stream: false },
    { stream: true },
  ])('returns HTTP 400 with concrete errors on invalid model or unsupported agent (stream=$stream)', async ({ stream }) => {
    const validOptions = createConfigurableAgent({
      initialConfigOptions: [
        selectOption('model', 'gemini-2.5-flash', ['gemini-2.5-flash', 'gemini-2.5-pro'], 'model'),
      ],
    })
    const unsupported = createConfigurableAgent({ rejectSetModelWithMethodNotFound: true })
    const url = await startTestGateway([
      {
        id: 'bad-model',
        model: 'gemini-typo',
        name: 'Bad',
        openConnection: () => ({ agent: validOptions.app, kind: 'agent-app' }),
      },
      {
        id: 'unsupported',
        model: 'any-model',
        name: 'Unsupported',
        openConnection: () => ({ agent: unsupported.app, kind: 'agent-app' }),
      },
    ])

    const badRes = await postCompletion(url, { model: 'bad-model', stream })
    expect(badRes.status).toBe(400)
    expect(await badRes.json()).toEqual({
      error: {
        message: 'Unknown ACP model "gemini-typo" for config option "model". Available models: gemini-2.5-flash, gemini-2.5-pro.',
        type: 'invalid_request_error',
      },
    })
    expect(validOptions.setConfigCalls).toEqual([])

    const unsupportedRes = await postCompletion(url, { model: 'unsupported', stream })
    expect(unsupportedRes.status).toBe(400)
    expect(await unsupportedRes.json()).toEqual({
      error: {
        message: 'The ACP agent does not support model selection (neither session configOptions nor session/set_model is supported).',
        type: 'invalid_request_error',
      },
    })
  })

  it('rejects conflicting model/config_options, unknown config ids, invalid values, and type mismatches', async () => {
    const baseOptions = [
      selectOption('model', 'model-a', ['model-a', 'model-b'], 'model'),
      booleanOption('strict', false),
      selectOption('effort', 'low', ['low', 'high']),
    ]
    const cases: Array<{ configOptions?: Record<string, boolean | string>, expected: string, id: string, model?: string }> = [
      {
        configOptions: { model: 'model-a' },
        expected: 'Conflicting ACP model configuration: "model" is "model-b" while "config_options.model" is "model-a".',
        id: 'conflict',
        model: 'model-b',
      },
      {
        configOptions: { missing_option: 'x' },
        expected: 'Unknown ACP config option "missing_option". Available config options: model, strict, effort.',
        id: 'unknown-key',
      },
      {
        configOptions: { strict: 'yes' },
        expected: 'ACP config option "strict" expects a boolean value.',
        id: 'wrong-bool',
      },
      {
        configOptions: { effort: true },
        expected: 'ACP config option "effort" expects a string value.',
        id: 'wrong-select',
      },
      {
        configOptions: { effort: 'extreme' },
        expected: 'Invalid value "extreme" for ACP config option "effort". Available values: low, high.',
        id: 'invalid-val',
      },
    ]
    const url = await startTestGateway(cases.map(testCase => ({
      configOptions: testCase.configOptions,
      id: testCase.id,
      model: testCase.model,
      name: testCase.id,
      openConnection: () => ({ agent: createConfigurableAgent({ initialConfigOptions: baseOptions }).app, kind: 'agent-app' }),
    })))

    for (const testCase of cases) {
      const response = await postCompletion(url, { model: testCase.id })
      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({
        error: { message: testCase.expected, type: 'invalid_request_error' },
      })
    }
  })

  it('configures the session once and does not re-send set_config_option during tool continuation', async () => {
    const setConfigCalls: SetSessionConfigOptionRequest[] = []
    let mcpServer: undefined | { headers: Array<{ name: string, value: string }>, url: string }
    const modelOption = selectOption('model', 'default-model', ['default-model', 'pro-model'], 'model')

    const toolAgent = agent({ name: 'tool-config-agent' })
      .onRequest(methods.agent.initialize, () => ({
        agentCapabilities: {
          loadSession: false,
          mcpCapabilities: { http: true },
        },
        protocolVersion: PROTOCOL_VERSION,
      }))
      .onRequest(methods.agent.session.new, ({ params }) => {
        const first = params.mcpServers[0]
        if (first && 'url' in first) {
          mcpServer = { headers: first.headers, url: first.url }
        }
        return {
          configOptions: [modelOption],
          sessionId: 'sess-tool-1',
        }
      })
      .onRequest(methods.agent.session.setConfigOption, ({ params }) => {
        setConfigCalls.push(params)
        return {
          configOptions: [
            selectOption('model', String(params.value), ['default-model', 'pro-model'], 'model'),
          ],
        }
      })
      .onRequest(methods.agent.session.prompt, async ({ client, params }) => {
        const mcp = new Client({ name: 'tool-config-agent', version: '1.0.0' })
        const headers = Object.fromEntries((mcpServer?.headers ?? []).map(header => [header.name, header.value]))
        await mcp.connect(new StreamableHTTPClientTransport(new URL(mcpServer!.url), {
          requestInit: { headers },
        }))
        try {
          await mcp.callTool({
            arguments: { path: 'a.ts' },
            name: 'read_file',
          })
          await client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: {
              content: { text: 'Done.', type: 'text' },
              sessionUpdate: 'agent_message_chunk',
            },
          })
          return { stopReason: 'end_turn' }
        }
        finally {
          await mcp.close()
        }
      })

    const url = await startTestGateway([
      {
        id: 'pro',
        model: 'pro-model',
        name: 'Pro',
        openConnection: () => ({ agent: toolAgent, kind: 'agent-app' }),
      },
    ])
    const tools = [
      {
        function: {
          name: 'read_file',
          parameters: {
            properties: {
              path: { type: 'string' },
            },
            required: ['path'],
            type: 'object',
          },
        },
        type: 'function',
      },
    ]

    const first = await postCompletion(url, { model: 'pro', tools })
    const firstJson = await first.json() as { choices: Array<{ message: { tool_calls: Array<{ id: string }> } }> }
    const callId = firstJson.choices[0]!.message.tool_calls[0]!.id

    const second = await postCompletion(url, {
      messages: [
        { content: 'Review this.', role: 'user' },
        firstJson.choices[0]!.message,
        { content: 'file body', role: 'tool', tool_call_id: callId },
      ],
      model: 'pro',
      tools,
    })
    expect(second.status).toBe(200)
    expect(setConfigCalls).toEqual([
      { configId: 'model', sessionId: 'sess-tool-1', value: 'pro-model' },
    ])
  })

  it('probes models and configOptions via probeConnection and probeCommand', async () => {
    const modern = createConfigurableAgent({
      initialConfigOptions: [
        selectOption('model', 'gemini-2.5-pro', ['gemini-2.5-flash', 'gemini-2.5-pro'], 'model'),
        selectOption('thought_level', 'high', ['low', 'high'], 'thought_level'),
      ],
      supportClose: true,
    })
    const modernCaps = await probeConnection({ agent: modern.app, kind: 'agent-app' })
    expect(modernCaps.currentModelId).toBe('gemini-2.5-pro')
    expect(modernCaps.models).toEqual([
      { id: 'gemini-2.5-flash', name: 'gemini-2.5-flash' },
      { id: 'gemini-2.5-pro', name: 'gemini-2.5-pro' },
    ])
    expect(modernCaps.configOptions).toHaveLength(2)
    expect(modern.closedSessions).toEqual(['sess-config-1'])

    const legacy = createConfigurableAgent({
      legacyModels: {
        availableModels: [
          { modelId: 'legacy-a', name: 'Legacy A' },
          { modelId: 'legacy-b', name: 'Legacy B' },
        ],
        currentModelId: 'legacy-a',
      },
    })
    expect(await probeConnection({ agent: legacy.app, kind: 'agent-app' })).toEqual({
      configOptions: [],
      currentModelId: 'legacy-a',
      models: [
        { id: 'legacy-a', name: 'Legacy A' },
        { id: 'legacy-b', name: 'Legacy B' },
      ],
    })

    const legacyWithNullFields = createConfigurableAgent({
      legacyModels: {
        availableModels: [
          { description: null, modelId: 'legacy-null-desc', name: 'Legacy Null Desc' },
          { description: null, modelId: 'legacy-null-name', name: null },
        ],
        currentModelId: 'legacy-null-desc',
      },
    })
    expect(await probeConnection({ agent: legacyWithNullFields.app, kind: 'agent-app' })).toEqual({
      configOptions: [],
      currentModelId: 'legacy-null-desc',
      models: [
        { id: 'legacy-null-desc', name: 'Legacy Null Desc' },
        { id: 'legacy-null-name' },
      ],
    })

    const dir = await mkdtemp(join(tmpdir(), 'alint-acp-probe-'))
    const scriptPath = join(dir, 'probe-agent.mjs')
    const acpUrl = pathToFileURL(
      createRequire(join(import.meta.dirname, '../package.json')).resolve('@agentclientprotocol/sdk/unstable'),
    ).href
    await writeFile(scriptPath, `
import { Readable, Writable } from 'node:stream'
import * as acp from ${JSON.stringify(acpUrl)}

acp.agent({ name: 'probe-subprocess' })
  .onRequest(acp.methods.agent.initialize, () => ({ agentCapabilities: { sessionCapabilities: { close: {} } }, protocolVersion: acp.PROTOCOL_VERSION }))
  .onRequest(acp.methods.agent.session.new, () => ({
    configOptions: [{ category: 'model', currentValue: 'sub-1', id: 'model', name: 'Model', options: [{ name: 'Sub 1', value: 'sub-1' }, { name: 'Sub 2', value: 'sub-2' }], type: 'select' }],
    sessionId: 'probe-sess-1',
  }))
  .onRequest(acp.methods.agent.session.close, () => ({}))
  .connect(acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)))
`, 'utf8')

    const subCaps = await probeCommand({
      args: [scriptPath],
      command: process.execPath,
      cwd: dir,
    })
    expect(subCaps.currentModelId).toBe('sub-1')
    expect(subCaps.models).toEqual([
      { id: 'sub-1', name: 'Sub 1' },
      { id: 'sub-2', name: 'Sub 2' },
    ])
  })

  it('approves call_mcp_tool permissions only for request-scoped tools on openai-request-tools', async () => {
    const outcomes: string[] = []
    const permissionAgent = agent({ name: 'agy-permission-agent' })
      .onRequest(methods.agent.initialize, () => ({
        agentCapabilities: { loadSession: false },
        protocolVersion: PROTOCOL_VERSION,
      }))
      .onRequest(methods.agent.session.new, () => ({ sessionId: 'sess-perm-1' }))
      .onRequest(methods.agent.session.prompt, async ({ client, params }) => {
        const requests = [
          { ServerName: 'openai-request-tools', ToolName: 'reportFindings' },
          { ServerName: 'openai-request-tools', ToolName: 'unlistedTool' },
          { ServerName: 'other-mcp-server', ToolName: 'reportFindings' },
        ]
        for (const rawInput of requests) {
          const res = await client.request(methods.client.session.requestPermission, {
            options: [
              { kind: 'allow_once', name: 'Allow', optionId: 'allow' },
              { kind: 'reject_once', name: 'Deny', optionId: 'deny' },
            ],
            sessionId: params.sessionId,
            toolCall: {
              kind: 'execute',
              name: 'call_mcp_tool',
              rawInput,
              status: 'pending',
              title: `MCP Tool ${rawInput.ToolName}`,
              toolCallId: `tc-${rawInput.ServerName}-${rawInput.ToolName}`,
            } as never,
          })
          outcomes.push(res.outcome.outcome)
        }
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            content: { text: 'Checked.', type: 'text' },
            sessionUpdate: 'agent_message_chunk',
          },
        })
        return { stopReason: 'end_turn' }
      })

    const url = await startTestGateway([
      {
        id: 'perm',
        name: 'Perm',
        openConnection: () => ({ agent: permissionAgent, kind: 'agent-app' }),
      },
    ])
    const res = await postCompletion(url, {
      model: 'perm',
      tools: [
        {
          function: {
            name: 'reportFindings',
            parameters: { properties: {}, type: 'object' },
          },
          type: 'function',
        },
      ],
    })
    expect(res.status).toBe(200)
    expect(outcomes).toEqual(['selected', 'cancelled', 'cancelled'])
  })
})
