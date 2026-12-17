import type { Buffer } from 'node:buffer'
import type { ChildProcess } from 'node:child_process'

import type { GatewayModel } from './connection-pool'

import process from 'node:process'

import { Readable, Writable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'

import { ndJsonStream } from '@agentclientprotocol/sdk'
import { x } from 'tinyexec'

export interface CommandModelOptions {
  args?: string[]
  command: string
  cwd: string
  env?: NodeJS.ProcessEnv
  id: string
  maxConnections?: number
  name: string
  onStderr?: (text: string) => void
}

/** Creates a gateway model with an exclusive process pool owned by its gateway. */
export function createCommandModel(options: CommandModelOptions): GatewayModel {
  return {
    id: options.id,
    maxConnections: options.maxConnections ?? 4,
    name: options.name,
    openConnection: () => openCommandConnection(options),
  }
}

/**
 * Releases the stdio observers and process owned by one command connection.
 *
 * Triggering workflow:
 *
 * {@link createGateway}
 *   -> `GatewayModelConnection.dispose`
 *     -> {@link disposeCommandConnection}
 *
 * Upstream:
 * - {@link openCommandConnection}
 *
 * Downstream:
 * - `ChildProcess.kill`
 * - `ChildProcess.close`
 */
async function disposeCommandConnection(
  child: ChildProcess,
  handleStderr: (chunk: Buffer | string) => void,
  closed: Promise<void>,
): Promise<void> {
  child.stderr?.off('data', handleStderr)
  child.stdin?.end()
  const timeout = new AbortController()
  try {
    // Codex ACP forwards stdin EOF to app-server and waits for its own children.
    // Give that graceful path a chance before signalling the entire owned tree.
    if (await Promise.race([
      closed.then(() => true),
      delay(2_000, false, { signal: timeout.signal }),
    ])) {
      return
    }
    await signalCommand(child, 'SIGTERM')
    if (await Promise.race([
      closed.then(() => true),
      delay(1_000, false, { signal: timeout.signal }),
    ])) {
      return
    }
    await signalCommand(child, 'SIGKILL')
    await closed
  }
  finally {
    timeout.abort()
    // A wrapper can exit before descendants that do not inherit its stdio. They still
    // belong to its POSIX group and must not survive a successful shutdown.
    if (process.platform !== 'win32') {
      await signalCommand(child, 'SIGKILL')
    }
  }
}

async function openCommandConnection(options: CommandModelOptions) {
  const execution = x(options.command, options.args ?? [], {
    nodeOptions: {
      cwd: options.cwd,
      // Keep descendants in a group that can be terminated without signalling alint.
      detached: process.platform !== 'win32',
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    },
    nodePath: false,
  })

  const child = execution.process

  if (!child?.stdin || !child.stdout || !child.stderr) {
    execution.kill()
    throw new Error(`ACP command "${options.command}" did not expose stdin, stdout, and stderr pipes.`)
  }

  // Observe close before initialization starts, including commands that fail to spawn.
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()))
  const exited = new Promise<void>(resolve => child.once('exit', () => resolve()))
  const handleStderr: (chunk: Buffer | string) => void = (chunk) => {
    options.onStderr?.(chunk.toString())
  }

  child.stderr.on('data', handleStderr)

  // NOTICE: ACP's official client example also connects a spawned process by adapting its
  // stdio to Web streams before calling ndJsonStream.
  // `https://github.com/agentclientprotocol/typescript-sdk/blob/fa32570936b42bf4f3aef175c6e926860914b638/src/examples/client.ts#L105-L119`
  const stream = ndJsonStream(
    Writable.toWeb(child.stdin),
    Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
  )

  return {
    closed: Promise.race([exited, closed]),
    dispose: () => disposeCommandConnection(child, handleStderr, closed),
    kind: 'stream' as const,
    stream,
  }
}

/**
 * Terminates the command's owned process group, including app-server descendants.
 *
 * Triggering workflow:
 * {@link disposeCommandConnection} -> grace period expiry -> {@link signalCommand}
 * -> POSIX process-group signal or Windows `taskkill /T /F`.
 */
async function signalCommand(child: ChildProcess, signal: NodeJS.Signals): Promise<void> {
  if (!child.pid) {
    return
  }
  if (process.platform === 'win32') {
    // Windows has no POSIX process-group signals. taskkill includes descendants.
    await x('taskkill', [
      '/pid',
      String(child.pid),
      '/t',
      '/f',
    ], { nodePath: false, throwOnError: false })
    return
  }
  try {
    process.kill(-child.pid, signal)
  }
  catch (error) {
    // The group can disappear between the close observation and this signal.
    if (typeof error !== 'object' || error === null || !('code' in error) || error.code !== 'ESRCH') {
      throw error
    }
  }
}
