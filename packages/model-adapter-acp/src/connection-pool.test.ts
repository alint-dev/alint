import type { GatewayModelConnection } from './connection-pool'

import { ndJsonStream } from '@agentclientprotocol/sdk/unstable'
import { expect, it, vi } from 'vitest'

import { ConnectionPool } from './connection-pool'

// https://github.com/alint-dev/alint/issues/98
it('waits for a late transport and its disposal on shutdown (Issue #98)', async () => {
  const opening = Promise.withResolvers<GatewayModelConnection>()
  const disposing = Promise.withResolvers<void>()
  const openConnection = vi.fn(() => opening.promise)
  const dispose = vi.fn(() => disposing.promise)
  const operation = vi.fn()
  const pool = new ConnectionPool({
    id: 'late',
    maxConnections: 1,
    name: 'Late',
    openConnection,
  })
  const pending = pool.run(new AbortController().signal, {
    cwd: process.cwd(),
    mcpServers: [],
  }, operation).catch(error => error)
  await vi.waitFor(() => expect(openConnection).toHaveBeenCalledOnce())
  const closing = pool.close()
  opening.resolve({
    dispose,
    kind: 'stream',
    stream: ndJsonStream(new WritableStream(), new ReadableStream()),
  })
  await vi.waitFor(() => expect(dispose).toHaveBeenCalledOnce())
  disposing.resolve()
  await closing
  expect(await pending).toBeInstanceOf(Error)
  expect(operation).not.toHaveBeenCalled()
  await expect(pool.run(new AbortController().signal, {
    cwd: process.cwd(),
    mcpServers: [],
  }, operation)).rejects.toThrow('closed')
})
