import type { ActiveSession, AgentApp, ClientConnection, NewSessionRequest, RequestPermissionRequest, RequestPermissionResponse, Stream } from '@agentclientprotocol/sdk/unstable'

import { client, methods, PROTOCOL_VERSION } from '@agentclientprotocol/sdk/unstable'

// NOTICE: Codex can retain app-server runtimes after thread unsubscribe. Retire each
// process periodically to bound that accumulation even when session/close succeeds.
// `https://github.com/agentclientprotocol/codex-acp/blob/39db6945183e308712631e1f2ecec94f2ce4139c/src/CodexAcpClient.ts#L1213-L1235`
const maxSessionsPerConnection = 32

export interface GatewayModel {
  id: string
  /** Opts into exclusive connection reuse, with at most this many live connections. */
  maxConnections?: number
  name: string
  openConnection: () => GatewayModelConnection | Promise<GatewayModelConnection>
}

export type GatewayModelConnection
  = | { agent: AgentApp, kind: 'agent-app' }
    | { closed?: Promise<void>, dispose?: () => Promise<void> | void, kind: 'stream', stream: Stream }

/** Owns one transport, initialized once, with only one request-scoped session active at a time. */
class PooledConnection {
  busy = true
  get reusable(): boolean {
    // Remote close is required for reuse. Also retire after 32 sessions: Codex
    // thread unsubscribe can retain app-server runtimes until a later unload.
    return !this.#disposed && !this.#connection?.signal.aborted && this.#canCloseSession && this.#uses < maxSessionsPerConnection
  }

  #canCloseSession = false
  #connection: ClientConnection | undefined
  #disposed = false
  #disposePromise: Promise<void> | undefined
  #raw: Promise<GatewayModelConnection>
  #ready: Promise<void>
  #sessionId: string | undefined

  #uses = 0

  constructor(model: GatewayModel, onClosed: () => void) {
    this.#raw = Promise.resolve().then(() => model.openConnection())
    this.#ready = this.#raw.then(async (raw) => {
      if (this.#disposed) {
        throw new Error('The ACP connection was disposed while opening.')
      }

      const app = client({ name: 'alint-model-adapter-acp' })
        .onRequest(methods.client.session.requestPermission, ({ params }) => this.#authorizePermission(params))
      this.#connection = raw.kind === 'agent-app'
        ? app.connect(raw.agent)
        : app.connect(raw.stream)
      this.#connection.signal.addEventListener('abort', onClosed, { once: true })
      if (raw.kind === 'stream' && raw.closed) {
        // An exited wrapper's descendants can keep stdout open, so EOF alone is insufficient.
        void raw.closed.then(() => this.#connection?.close())
      }
      const response = await this.#connection.agent.request(methods.agent.initialize, {
        clientCapabilities: {},
        clientInfo: { name: 'alint-model-adapter-acp', version: '0.3.2' },
        protocolVersion: PROTOCOL_VERSION,
      })
      this.#canCloseSession = response.agentCapabilities?.sessionCapabilities?.close != null
    })
    // Cancellation can dispose a reserved member before its caller observes readiness.
    void this.#ready.catch(() => {})
  }

  dispose(): Promise<void> {
    this.#disposed = true
    this.#disposePromise ??= (async () => {
      const raw = await this.#raw.catch(() => undefined)
      this.#connection?.close()
      try {
        if (raw?.kind === 'stream') {
          await raw.dispose?.()
        }
      }
      finally {
        await this.#connection?.closed
      }
    })()
    return this.#disposePromise
  }

  async run<T>(request: NewSessionRequest, operation: (session: ActiveSession, cancel: () => Promise<void>) => Promise<T>): Promise<T> {
    await this.#ready
    const connection = this.#connection!
    return connection.agent.buildSession(request).withSession(async (session) => {
      this.#sessionId = session.sessionId
      this.#uses += 1
      try {
        const result = await operation(session, () => connection.agent.notify(methods.agent.session.cancel, { sessionId: session.sessionId }))
        if (this.#canCloseSession) {
          // A broken close handshake must evict the process instead of blocking shutdown.
          await connection.agent.request(methods.agent.session.close, { sessionId: session.sessionId }, {
            cancellationSignal: AbortSignal.timeout(1_000),
            stopWaitingOnCancel: true,
          })
        }
        return result
      }
      finally {
        this.#sessionId = undefined
      }
    })
  }

  /**
   * Approves only tools belonging to the currently checked-out session.
   *
   * Triggering workflow:
   * {@link PooledConnection} -> ACP `session/request_permission` -> {@link PooledConnection.#authorizePermission}
   * -> ACP permission response. Stale and idle sessions receive `cancelled`.
   */
  #authorizePermission(params: RequestPermissionRequest): RequestPermissionResponse {
    const allowOnce = params.options.find(option => option.kind === 'allow_once')
    if (params.sessionId === this.#sessionId && params._meta?.is_mcp_tool_approval === true && allowOnce) {
      return {
        outcome: { optionId: allowOnce.optionId, outcome: 'selected' },
      }
    }
    return {
      outcome: { outcome: 'cancelled' },
    }
  }
}

/** A gateway-owned, bounded pool; a checked-out connection is never multiplexed. */
export class ConnectionPool {
  #closed = false
  #connections = new Set<PooledConnection>()
  #model: GatewayModel
  #waiters = new Set<() => void>()

  constructor(model: GatewayModel) {
    if (model.maxConnections !== undefined && (!Number.isSafeInteger(model.maxConnections) || model.maxConnections < 1)) {
      throw new RangeError('ACP maxConnections must be a positive safe integer.')
    }
    this.#model = model
  }

  async close(): Promise<void> {
    this.#closed = true
    this.#wake()
    await Promise.all([...this.#connections].map(connection => this.#discard(connection)))
  }

  async run<T>(signal: AbortSignal, request: NewSessionRequest, operation: (session: ActiveSession, cancel: () => Promise<void>) => Promise<T>): Promise<T> {
    const connection = await this.#checkout(signal)
    const abort = () => {
      void this.#discard(connection).catch(() => {})
    }
    signal.addEventListener('abort', abort, { once: true })
    let completed = false
    try {
      signal.throwIfAborted()
      const result = await connection.run(request, operation)
      signal.throwIfAborted()
      completed = true
      return result
    }
    finally {
      signal.removeEventListener('abort', abort)
      if (completed && !this.#closed && this.#model.maxConnections !== undefined && connection.reusable) {
        connection.busy = false
        this.#wake()
      }
      else {
        await this.#discard(connection)
      }
    }
  }

  async #checkout(signal: AbortSignal): Promise<PooledConnection> {
    for (;;) {
      signal.throwIfAborted()
      if (this.#closed) {
        throw new Error('The ACP connection pool is closed.')
      }
      const idle = [...this.#connections].find(connection => !connection.busy && connection.reusable)
      if (idle) {
        idle.busy = true
        return idle
      }
      if (this.#connections.size < (this.#model.maxConnections ?? Number.POSITIVE_INFINITY)) {
        const connection = new PooledConnection(this.#model, () => {
          void this.#discard(connection).catch(() => {})
        })
        this.#connections.add(connection)
        return connection
      }
      await new Promise<void>((resolve) => {
        const wake = () => {
          signal.removeEventListener('abort', wake)
          this.#waiters.delete(wake)
          resolve()
        }
        this.#waiters.add(wake)
        signal.addEventListener('abort', wake, { once: true })
      })
    }
  }

  async #discard(connection: PooledConnection): Promise<void> {
    try {
      await connection.dispose()
    }
    finally {
      this.#connections.delete(connection)
      this.#wake()
    }
  }

  #wake(): void {
    for (const wake of this.#waiters) {
      wake()
    }
  }
}
