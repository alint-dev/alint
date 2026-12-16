import type { AgentAdapter, AgentRequest, AgentResult } from './types'

export interface AgentRetryOptions {
  onRetry?: (payload: { attempt: number, maxAttempts: number }) => void
}

const DEFAULT_RETRY_DELAY_MS = 500
const RETRY_DELAY_FACTOR = 2
const RETRY_DELAY_MAX_MS = 30_000

/**
 * Declares that the complete adapter invocation can be safely replayed.
 * Adapters must not throw this after a tool or another externally visible side effect starts.
 */
export class RetryableAgentError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'RetryableAgentError'
  }
}

export function isRetryableAgentError(error: unknown): error is RetryableAgentError {
  return error instanceof RetryableAgentError
}

export function withAgentRetry(adapter: AgentAdapter, retries = 2, options: AgentRetryOptions = {}): AgentAdapter {
  const maxRetries = Math.max(0, retries)
  const maxAttempts = maxRetries + 1

  return async (request: AgentRequest): Promise<AgentResult> => {
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      throwIfSignalAborted(request.signal)

      if (attempt > 0)
        options.onRetry?.({ attempt, maxAttempts })

      try {
        const result = await adapter(request)
        throwIfSignalAborted(request.signal)
        return result
      }
      catch (error) {
        throwIfSignalAborted(request.signal)

        if (!isRetryableAgentError(error) || attempt >= maxRetries)
          throw error

        const delayMs = Math.min(DEFAULT_RETRY_DELAY_MS * (RETRY_DELAY_FACTOR ** attempt), RETRY_DELAY_MAX_MS)
        await waitForRetryBackoff(delayMs, request.signal)
      }
    }

    // Unreachable because the loop always returns or throws on the final attempt.
    throw new Error('Agent retry loop exited unexpectedly')
  }
}

function throwIfSignalAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted)
    throw signal.reason
}

function waitForRetryBackoff(delayMs: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted)
    return Promise.reject(signal.reason)

  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined

    const onAbort = () => {
      if (timer !== undefined)
        clearTimeout(timer)
      reject(signal?.reason)
    }

    timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, delayMs)

    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
