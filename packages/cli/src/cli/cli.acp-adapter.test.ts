import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { getGlobalSetupConfigPath, getProjectSetupConfigPath, installStaticPlugins, writeSetupConfig } from '@alint-js/config'
import { describe, expect, it, vi } from 'vitest'

import { executeCli } from './cli'

const acpCases: Array<{
  rule: 'coding-agent' | 'structured'
  runtime: 'fake' | 'real'
  scope: 'global' | 'project'
}> = [
  { rule: 'structured', runtime: 'fake', scope: 'global' },
  { rule: 'structured', runtime: 'fake', scope: 'project' },
  { rule: 'coding-agent', runtime: 'fake', scope: 'global' },
  ...(process.env.ALINT_ACP_E2E_COMMAND
    ? [
        { rule: 'structured' as const, runtime: 'real' as const, scope: 'project' as const },
      ]
    : []),
]

async function resolveTestModuleUrls() {
  const gatewayRoot = resolve(import.meta.dirname, '../../../model-adapter-acp')
  const coreRoot = resolve(import.meta.dirname, '../../../core')
  // Resolved through the package's `exports` from the gateway, which owns the dependency, so the
  // fake agent follows the SDK's internal layout instead of hardcoding a `dist/` path.
  return {
    acpUrl: pathToFileURL(createRequire(join(gatewayRoot, 'package.json')).resolve('@agentclientprotocol/sdk/unstable')).href,
    mcpClientUrl: pathToFileURL(join(
      await realpath(join(gatewayRoot, 'node_modules/@modelcontextprotocol/sdk')),
      'dist/esm/client/index.js',
    )).href,
    mcpTransportUrl: pathToFileURL(join(
      await realpath(join(gatewayRoot, 'node_modules/@modelcontextprotocol/sdk')),
      'dist/esm/client/streamableHttp.js',
    )).href,
    structuredOutputUrl: pathToFileURL(join(coreRoot, 'src/structuredOutput/index.ts')).href,
    valibotUrl: pathToFileURL(join(
      await realpath(join(coreRoot, 'node_modules/valibot')),
      'dist/index.mjs',
    )).href,
  }
}

async function runCliCapture(argv: string[], cwd: string, env: NodeJS.ProcessEnv) {
  const stderr: string[] = []
  const stdout: string[] = []
  const exitCode = await executeCli(argv, {
    cwd,
    env,
    stderr: {
      write: chunk => stderr.push(chunk),
    },
    stdout: {
      write: chunk => stdout.push(chunk),
    },
  })
  return {
    exitCode,
    stderr: stderr.join(''),
    stdout: stdout.join(''),
  }
}

async function writeFakeAcpAgent(options: {
  agentPath: string
  appliedLogPath?: string
  configOptions?: unknown[]
  reportArguments: Record<string, unknown>
  reportToolName: string
  stoppedPath?: string
  urls: Awaited<ReturnType<typeof resolveTestModuleUrls>>
}) {
  await writeFile(options.agentPath, `
import { writeFileSync } from 'node:fs'
import { Readable, Writable } from 'node:stream'
import * as acp from ${JSON.stringify(options.urls.acpUrl)}
import { Client } from ${JSON.stringify(options.urls.mcpClientUrl)}
import { StreamableHTTPClientTransport } from ${JSON.stringify(options.urls.mcpTransportUrl)}

${options.stoppedPath
  ? `process.on('SIGTERM', () => { writeFileSync(${JSON.stringify(options.stoppedPath)}, 'stopped'); process.exit(0) })`
  : ''}

let mcpServer
const applied = []
let configOptions = ${JSON.stringify(options.configOptions ?? null)}

acp.agent({ name: 'alint-e2e-agent' })
  .onRequest(acp.methods.agent.initialize, () => ({
    agentCapabilities: { loadSession: false, mcpCapabilities: { http: true }, sessionCapabilities: { close: {} } },
    protocolVersion: acp.PROTOCOL_VERSION,
  }))
  .onRequest(acp.methods.agent.session.new, ({ params }) => {
    mcpServer = params.mcpServers[0]
    return { ...(configOptions ? { configOptions } : {}), sessionId: crypto.randomUUID() }
  })
  .onRequest(acp.methods.agent.session.setConfigOption, ({ params }) => {
    applied.push({ configId: params.configId, value: params.value })
    configOptions = (configOptions ?? []).map(option => option.id === params.configId ? { ...option, currentValue: params.value } : option)
    return { configOptions }
  })
  .onRequest(acp.methods.agent.session.close, () => ({}))
  .onRequest(acp.methods.agent.session.prompt, async () => {
    ${options.appliedLogPath
      ? `writeFileSync(${JSON.stringify(options.appliedLogPath)}, JSON.stringify(applied), 'utf8')`
      : ''}
    const client = new Client({ name: 'alint-e2e-agent', version: '1.0.0' })
    const headers = Object.fromEntries(mcpServer.headers.map(header => [header.name, header.value]))
    await client.connect(new StreamableHTTPClientTransport(new URL(mcpServer.url), { requestInit: { headers } }))
    try {
      const tools = await client.listTools()
      const report = tools.tools.find(tool => tool.name === ${JSON.stringify(options.reportToolName)})
      if (!report) throw new Error('Expected report tool.')
      await client.callTool({ arguments: ${JSON.stringify(options.reportArguments)}, name: report.name })
      return { stopReason: 'end_turn' }
    }
    finally {
      await client.close()
    }
  })
  .connect(acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)))
`, 'utf8')
}

async function writeStructuredReviewConfig(cwd: string, urls: Awaited<ReturnType<typeof resolveTestModuleUrls>>) {
  await writeFile(join(cwd, 'alint.config.ts'), `
import { generateStructured } from ${JSON.stringify(urls.structuredOutputUrl)}
import { array, object, string } from ${JSON.stringify(urls.valibotUrl)}

const schema = object({ findings: array(object({ message: string() })) })

export default [{
  files: ['**/*.ts'],
  language: 'typescript',
  plugins: {
    e2e: {
      rules: {
        review: {
          languages: 'any',
          create: ctx => ({
            onTargetFile: async target => {
              const result = await generateStructured({
                createMessages: () => [{
                  content: 'Call reportFindings with exactly one finding whose message is "Use a named constant." for ' + target.file.path,
                  role: 'user',
                }],
                model: await ctx.model(),
                operation: 'cli-acp-adapter',
                retryDelay: () => 0,
                schema,
              })
              for (const finding of result.findings) ctx.report({ message: finding.message })
            },
          }),
        },
      },
    },
  },
  rules: { 'e2e/review': 'warn' },
}]
`, 'utf8')
}

describe('cli ACP adapter end to end', () => {
  it.each(acpCases)('starts a $runtime ACP model from $scope setup and runs an alint $rule rule', async ({ rule, runtime, scope }) => {
    const cwd = await mkdtemp(join(tmpdir(), 'alint-cli-acp-'))
    const configHome = await mkdtemp(join(tmpdir(), 'alint-cli-acp-home-'))
    const agentPath = join(cwd, 'agent.mjs')
    const stoppedPath = join(cwd, 'stopped.txt')
    const urls = await resolveTestModuleUrls()

    await writeFile(join(cwd, 'demo.ts'), 'export function reviewMe() { return 1 }\n', 'utf8')
    if (rule === 'coding-agent') {
      const rulesPath = join(cwd, 'rules')
      await mkdir(rulesPath)
      await writeFile(join(cwd, 'alint.config.toml'), `
[[config.group]]
files = ["**/*.ts"]

[config.group.plugins]
review = "./rules"

[config.group.rules]
"review/code-review" = "warn"
`, 'utf8')
      await writeFile(join(rulesPath, 'rule.alint.toml'), `
name = "code-review"
builtInAgent = "basic-coding-agent"
instruction = "Report one finding."
`, 'utf8')
      await installStaticPlugins({ cwd })
    }
    else {
      await writeStructuredReviewConfig(cwd, urls)
    }

    if (runtime === 'fake') {
      await writeFakeAcpAgent({
        agentPath,
        reportArguments: rule === 'coding-agent'
          ? {
              findings: [
                {
                  confidence: 'high',
                  filePath: 'demo.ts',
                  line: 1,
                  message: 'Use a named constant.',
                  suggestion: 'Extract the value into a named constant.',
                },
              ],
            }
          : {
              findings: [
                { message: 'Use a named constant.' },
              ],
            },
        reportToolName: rule === 'coding-agent'
          ? 'report_findings'
          : 'reportFindings',
        stoppedPath,
        urls,
      })
    }

    const setupPath = scope === 'global'
      ? getGlobalSetupConfigPath({ XDG_CONFIG_HOME: configHome })
      : getProjectSetupConfigPath(cwd)

    await writeSetupConfig(setupPath, {
      providers: [
        {
          id: 'acp',
          models: [
            {
              aliases: ['default'],
              args: runtime === 'fake'
                ? [agentPath]
                : parseIntegrationArgs(process.env.ALINT_ACP_E2E_ARGS_JSON),
              command: runtime === 'fake'
                ? process.execPath
                : process.env.ALINT_ACP_E2E_COMMAND!,
              ...(runtime === 'real' && process.env.ALINT_ACP_E2E_CONFIG_OPTIONS_JSON
                ? {
                    configOptions: parseIntegrationConfigOptions(process.env.ALINT_ACP_E2E_CONFIG_OPTIONS_JSON),
                  }
                : {}),
              driver: 'acp',
              id: 'reviewer',
              ...(runtime === 'real' && process.env.ALINT_ACP_E2E_MODEL
                ? { model: process.env.ALINT_ACP_E2E_MODEL }
                : {}),
            },
          ],
        },
      ],
      version: 1,
    })

    const result = await runCliCapture([
      'node',
      'alint',
      '--format',
      'json',
      '--model',
      'acp/reviewer',
      '--timeout-ms',
      '180000',
      'demo.ts',
    ], cwd, { ...process.env, XDG_CONFIG_HOME: configHome })

    expect(result.exitCode, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout).diagnostics).toMatchObject([
      {
        message: 'Use a named constant.',
        model: { providerId: 'acp', resolvedId: 'reviewer' },
        ruleId: rule === 'coding-agent'
          ? 'review/code-review'
          : 'e2e/review',
      },
    ])
    expect(result.stderr).toBe('')
    if (runtime === 'fake') {
      await vi.waitFor(async () => {
        await expect(readFile(stoppedPath, 'utf8')).resolves.toBe('stopped')
      })
    }
  }, 190_000)

  it('applies ACP model and config_options from setup TOML and probes ACP models and providers', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'alint-cli-acp-model-'))
    const configHome = await mkdtemp(join(tmpdir(), 'alint-cli-acp-model-home-'))
    const agentPath = join(cwd, 'configurable-agent.mjs')
    const appliedLogPath = join(cwd, 'applied.json')
    const urls = await resolveTestModuleUrls()

    await writeFile(join(cwd, 'demo.ts'), 'export const value = 1\n', 'utf8')
    await writeStructuredReviewConfig(cwd, urls)
    await writeFakeAcpAgent({
      agentPath,
      appliedLogPath,
      configOptions: [
        {
          category: 'model',
          currentValue: 'gemini-2.5-flash',
          id: 'model',
          name: 'Model',
          options: [
            { name: 'Gemini 2.5 Flash', value: 'gemini-2.5-flash' },
            { name: 'Gemini 2.5 Pro', value: 'gemini-2.5-pro' },
          ],
          type: 'select',
        },
        {
          category: 'thought_level',
          currentValue: 'low',
          id: 'thought_level',
          name: 'Thought Level',
          options: [
            { name: 'Low', value: 'low' },
            { name: 'High', value: 'high' },
          ],
          type: 'select',
        },
      ],
      reportArguments: {
        findings: [
          { message: 'Configured ACP finding.' },
        ],
      },
      reportToolName: 'reportFindings',
      urls,
    })

    await writeSetupConfig(getProjectSetupConfigPath(cwd), {
      providers: [
        {
          id: 'agy',
          models: [
            {
              args: [agentPath],
              command: process.execPath,
              configOptions: { thought_level: 'high' },
              driver: 'acp',
              id: 'pro-high',
              model: 'gemini-2.5-pro',
              name: 'Pro High',
            },
          ],
        },
      ],
      version: 1,
    })

    const env = { ...process.env, XDG_CONFIG_HOME: configHome }
    const probeModels = await runCliCapture([
      'node',
      'alint',
      'config',
      'models',
      'probe',
      '--command',
      process.execPath,
      '--arg',
      agentPath,
    ], cwd, env)
    expect(probeModels.exitCode, probeModels.stderr).toBe(0)
    expect(probeModels.stdout).toBe('gemini-2.5-flash\ngemini-2.5-pro\n')

    const probeProvider = await runCliCapture([
      'node',
      'alint',
      'config',
      'providers',
      'probe',
      '--provider',
      'agy',
    ], cwd, env)
    expect(probeProvider.exitCode, probeProvider.stderr).toBe(0)
    expect(probeProvider.stdout).toContain('models: 2\n')
    expect(probeProvider.stdout).toContain('currentModel: gemini-2.5-flash\n')
    expect(probeProvider.stdout).toContain('configOptions: model (gemini-2.5-flash, gemini-2.5-pro); thought_level (low, high)\n')

    const lint = await runCliCapture([
      'node',
      'alint',
      '--format',
      'json',
      '--model',
      'agy/pro-high',
      'demo.ts',
    ], cwd, env)
    expect(lint.exitCode, lint.stderr).toBe(0)
    expect(JSON.parse(lint.stdout).diagnostics).toMatchObject([
      {
        message: 'Configured ACP finding.',
        model: { providerId: 'agy', resolvedId: 'pro-high' },
        ruleId: 'e2e/review',
      },
    ])
    expect(JSON.parse(await readFile(appliedLogPath, 'utf8'))).toEqual([
      { configId: 'model', value: 'gemini-2.5-pro' },
      { configId: 'thought_level', value: 'high' },
    ])
  }, 60_000)
})

function parseIntegrationArgs(value: string | undefined): string[] {
  if (value === undefined) {
    return []
  }

  const parsed: unknown = JSON.parse(value)
  if (!Array.isArray(parsed) || !parsed.every(argument => typeof argument === 'string')) {
    throw new TypeError('ALINT_ACP_E2E_ARGS_JSON must be a JSON array of strings.')
  }

  return parsed
}

function parseIntegrationConfigOptions(value: string): Record<string, boolean | string> {
  const parsed: unknown = JSON.parse(value)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new TypeError('ALINT_ACP_E2E_CONFIG_OPTIONS_JSON must be a JSON object.')
  }

  const entries: Record<string, boolean | string> = {}
  for (const [key, item] of Object.entries(parsed)) {
    if (typeof item !== 'string' && typeof item !== 'boolean') {
      throw new TypeError('ALINT_ACP_E2E_CONFIG_OPTIONS_JSON values must be strings or booleans.')
    }

    entries[key] = item
  }

  return entries
}
