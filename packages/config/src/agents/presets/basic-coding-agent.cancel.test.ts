import { AlintAbortError } from '@alint-js/core'
import { expect, it } from 'vitest'

import { runCodingRule } from './coding-agent-fixture'

it('closes the outstanding model request when the run is cancelled', async () => {
  const controller = new AbortController()
  const closed = Promise.withResolvers<void>()
  const run = runCodingRule((request, response) => {
    response.on('close', () => closed.resolve())
    request.resume()
    controller.abort()
  }, controller.signal)

  await expect(run).rejects.toBeInstanceOf(AlintAbortError)
  await closed.promise
})
