import type {
  AcpProviderConfig,
  SetupConfig as FileSetupConfig,
  ModelAdapterProvider,
} from '@alint-js/config'
import type { SetupConfig } from '@alint-js/core'

import type { CliIo } from '../types'

import process from 'node:process'

import { normalizeSetupConfig } from '@alint-js/config'
import { createCommandModel, startGateway } from '@alint-js/model-adapter-acp'
import { resolve } from 'pathe'

export interface ModelAdapterRuntime {
  setupConfig: SetupConfig
  shutdown: () => Promise<void>
}

interface AcpAdapter {
  provider: (provider: AcpProviderConfig) => Promise<ModelAdapterProvider>
  shutdown: () => Promise<void>
}

/**
 * Normalizes file configuration and starts its model adapters.
 *
 * Triggering workflow:
 *
 * `runLintCommand | runListModelsCommand`
 *   -> {@link startModelAdapters}
 *     -> {@link createAcpAdapter}
 *       -> {@link normalizeSetupConfig}
 *         -> `AcpAdapter.provider`
 *           -> {@link startGateway}
 *
 * Upstream:
 * - `runLintCommand`
 * - `runListModelsCommand`
 *
 * Downstream:
 * - {@link normalizeSetupConfig}
 * - {@link startGateway}
 */
export async function startModelAdapters(
  config: FileSetupConfig,
  io: CliIo,
): Promise<ModelAdapterRuntime> {
  const acp = createAcpAdapter(io)

  try {
    return {
      setupConfig: await normalizeSetupConfig(config, { acp: acp.provider }),
      shutdown: acp.shutdown,
    }
  }
  catch (error) {
    await acp.shutdown()
    throw error
  }
}

/** Owns the ACP processes and loopback gateways used by one CLI operation. */
function createAcpAdapter(io: CliIo): AcpAdapter {
  const shutdowns: Array<() => Promise<void>> = []

  return {
    provider: async (provider) => {
      const gateway = await startGateway({
        cwd: io.cwd,
        models: provider.models.map(model => createCommandModel({
          args: model.args,
          command: model.command,
          configOptions: model.configOptions,
          cwd: resolve(io.cwd, model.cwd ?? '.'),
          env: {
            ...(io.env ?? process.env),
            ...model.env,
          },
          id: model.id,
          model: model.model,
          name: model.name ?? model.id,
          onStderr: createStderrWriter(io, model.id),
        })),
      })
      shutdowns.push(gateway.shutdown)

      return {
        cacheKey: createAcpProviderCacheKey(provider, io.cwd),
        endpoint: gateway.endpoint,
        type: 'openai-compatible',
      }
    },
    shutdown: async () => {
      await Promise.all(shutdowns.map(shutdown => shutdown()))
    },
  }
}

/**
 * Builds a process-independent cache identity for an ACP provider.
 *
 * Excludes the ephemeral loopback gateway port and ambient process environment so separate CLI
 * runs and LSP passes share cache entries when the semantic ACP command configuration matches.
 */
function createAcpProviderCacheKey(provider: AcpProviderConfig, cwd: string) {
  return {
    driver: 'acp' as const,
    id: provider.id,
    models: provider.models.map(model => ({
      args: model.args ?? [],
      command: model.command,
      ...(model.configOptions && Object.keys(model.configOptions).length > 0
        ? {
            configOptions: { ...model.configOptions },
          }
        : {}),
      cwd: resolve(cwd, model.cwd ?? '.'),
      env: model.env && Object.keys(model.env).length > 0
        ? { ...model.env }
        : undefined,
      id: model.id,
      ...(model.model === undefined
        ? {}
        : { model: model.model }),
    })),
  }
}

/**
 * Creates the CLI stderr sink for non-protocol output emitted by an ACP command.
 *
 * Triggering workflow:
 *
 * {@link createCommandModel}
 *   -> `ChildProcess.stderr:data`
 *     -> {@link createStderrWriter}
 *
 * Upstream:
 * - {@link createAcpAdapter}
 *
 * Downstream:
 * - {@link CliIo.stderr}
 */
function createStderrWriter(io: CliIo, modelId: string): (text: string) => void {
  return text => io.stderr.write(`[acp:${modelId}] ${text}`)
}
