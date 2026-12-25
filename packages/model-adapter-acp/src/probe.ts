import type { GatewayModelConnection } from './gateway'
import type { ProbedAcpCapabilities } from './session-config'

import process from 'node:process'

import { client, methods, PROTOCOL_VERSION } from '@agentclientprotocol/sdk/unstable'

import { createCommandModel } from './command'
import { extractProbedCapabilities } from './session-config'

export interface ProbeCommandOptions {
  args?: string[]
  command: string
  cwd?: string
  env?: NodeJS.ProcessEnv
  onStderr?: (text: string) => void
  signal?: AbortSignal
  timeoutMs?: number
}

export interface ProbeConnectionOptions {
  cwd?: string
  signal?: AbortSignal
  timeoutMs?: number
}

const defaultProbeTimeoutMs = 15_000
const closeSessionTimeoutMs = 1_000

/**
 * Probes an ACP CLI command by starting one ephemeral session, inspecting `session/new`
 * for advertised models and config options, and closing the session and process cleanly.
 */
export async function probeCommand(options: ProbeCommandOptions): Promise<ProbedAcpCapabilities> {
  const cwd = options.cwd ?? process.cwd()
  const connection = await createCommandModel({
    args: options.args,
    command: options.command,
    cwd,
    env: options.env,
    id: 'probe',
    name: 'probe',
    onStderr: options.onStderr,
  }).openConnection()

  return probeConnection(connection, {
    cwd,
    signal: options.signal,
    timeoutMs: options.timeoutMs,
  })
}

/**
 * Probes an ACP connection (`AgentApp` or `Stream`) for advertised models and config options.
 * Never approves permission requests during probing.
 */
export async function probeConnection(
  connection: GatewayModelConnection,
  options: ProbeConnectionOptions = {},
): Promise<ProbedAcpCapabilities> {
  const cwd = options.cwd ?? process.cwd()
  const timeoutSignal = AbortSignal.timeout(options.timeoutMs ?? defaultProbeTimeoutMs)
  const signal = options.signal
    ? AbortSignal.any([options.signal, timeoutSignal])
    : timeoutSignal

  const acpClient = client({ name: 'alint-model-adapter-acp-probe' })
    .onRequest(methods.client.session.requestPermission, () => ({
      outcome: { outcome: 'cancelled' },
    }))
  const handle = connection.kind === 'agent-app'
    ? acpClient.connect(connection.agent)
    : acpClient.connect(connection.stream)

  const onAbort = () => handle.close(signal.reason)
  if (signal.aborted) {
    onAbort()
  }
  else {
    signal.addEventListener('abort', onAbort, { once: true })
  }

  const requestOptions = { cancellationSignal: signal, stopWaitingOnCancel: true }

  try {
    const initResponse = await handle.agent.request(methods.agent.initialize, {
      clientCapabilities: {
        session: {
          configOptions: {
            boolean: {},
          },
        },
      },
      clientInfo: { name: 'alint-model-adapter-acp', version: '0.3.2' },
      protocolVersion: PROTOCOL_VERSION,
    }, requestOptions)

    const sessionResponse = await handle.agent.request(methods.agent.session.new, {
      cwd,
      mcpServers: [],
    }, requestOptions)

    if (initResponse.agentCapabilities?.sessionCapabilities?.close != null) {
      await handle.agent.request(methods.agent.session.close, {
        sessionId: sessionResponse.sessionId,
      }, {
        cancellationSignal: AbortSignal.timeout(closeSessionTimeoutMs),
        stopWaitingOnCancel: true,
      }).catch(() => {})
    }

    return extractProbedCapabilities(sessionResponse)
  }
  finally {
    signal.removeEventListener('abort', onAbort)
    handle.close()
    if (connection.kind === 'stream') {
      await connection.dispose?.()
    }
    await handle.closed
  }
}
