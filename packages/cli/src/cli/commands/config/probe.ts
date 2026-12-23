import type { ProbedAcpCapabilities } from '@alint-js/model-adapter-acp'

import type { CliIo } from '../../types'

import process from 'node:process'

import { isAcpModel } from '@alint-js/config'
import { flattenSelectOptions } from '@alint-js/model-adapter-acp'
import { resolve } from 'pathe'

import { parseHeaderList } from '../../provider-registry'
import { loadMergedSetupConfig, loadScopedSetupConfig } from './setup-config'

export interface ProbeOptions {
  arg?: string | string[]
  command?: string
  cwd?: string
  endpoint?: string
  local?: boolean
  provider?: string
  providerHeader?: string | string[]
}

export type ProbeTarget
  = | { args: string[], command: string, cwd: string, env: NodeJS.ProcessEnv, kind: 'acp' }
    | { endpoint: string, headers: Record<string, string>, kind: 'openai-compatible' }

export const probeCommandOptions = [
  { description: 'Provider endpoint', flags: '--endpoint <url>' },
  { description: 'Provider header', flags: '--provider-header <Key=Value>' },
  { description: 'ACP command to probe', flags: '--command <command>' },
  { description: 'ACP command argument (repeatable)', flags: '--arg <arg>' },
  { description: 'ACP command working directory', flags: '--cwd <path>' },
  { description: 'Configured provider id to probe', flags: '--provider <id>' },
  { description: 'Read project-local config when probing by --provider', flags: '--local' },
]

export function formatAcpConfigOptionSummary(capabilities: ProbedAcpCapabilities): string[] {
  return capabilities.configOptions.map((option) => {
    if (option.type === 'boolean') {
      return `${option.id} (boolean, current: ${option.currentValue})`
    }

    const values = flattenSelectOptions(option.options).map(choice => choice.value)
    return values.length > 0
      ? `${option.id} (${values.join(', ')})`
      : option.id
  })
}

export async function resolveProbeTarget(
  io: CliIo,
  options: ProbeOptions,
  commandName: string,
): Promise<ProbeTarget> {
  const targetCount = [options.endpoint, options.command, options.provider].filter(Boolean).length
  if (targetCount !== 1) {
    throw new Error(
      targetCount === 0
        ? `${commandName} requires --endpoint, --command, or --provider.`
        : `${commandName} accepts only one of --endpoint, --command, or --provider.`,
    )
  }

  const args = [options.arg ?? []].flat().filter((item): item is string => typeof item === 'string')
  const headers = parseHeaderList(
    [options.providerHeader ?? []].flat().filter((item): item is string => typeof item === 'string'),
  ) ?? {}

  if (options.command !== undefined) {
    if (Object.keys(headers).length > 0) {
      throw new Error(`${commandName} cannot combine --provider-header with --command.`)
    }

    return {
      args,
      command: options.command,
      cwd: resolve(io.cwd, options.cwd ?? '.'),
      env: io.env ?? process.env,
      kind: 'acp',
    }
  }

  if (args.length > 0 || options.cwd !== undefined) {
    throw new Error(`${commandName} accepts --arg and --cwd only with --command.`)
  }

  if (options.endpoint !== undefined) {
    return { endpoint: options.endpoint, headers, kind: 'openai-compatible' }
  }

  const config = options.local === true
    ? (await loadScopedSetupConfig(io, true)).config
    : await loadMergedSetupConfig(io)
  const provider = config.providers.find(item => item.id === options.provider)
  if (provider === undefined) {
    throw new Error(`unknown provider "${options.provider!}".`)
  }

  const acpModel = provider.models.find(isAcpModel)
  if (acpModel !== undefined) {
    if (Object.keys(headers).length > 0) {
      throw new Error(`${commandName} cannot combine --provider-header with an ACP provider.`)
    }

    return {
      args: acpModel.args ?? [],
      command: acpModel.command,
      cwd: resolve(io.cwd, acpModel.cwd ?? '.'),
      env: {
        ...(io.env ?? process.env),
        ...acpModel.env,
      },
      kind: 'acp',
    }
  }

  if (provider.endpoint !== undefined) {
    return {
      endpoint: provider.endpoint,
      headers: {
        ...provider.headers,
        ...headers,
      },
      kind: 'openai-compatible',
    }
  }

  throw new Error(`provider "${options.provider!}" has no endpoint or ACP command to probe.`)
}
