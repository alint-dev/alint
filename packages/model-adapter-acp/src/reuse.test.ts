import type { GatewayServer } from './index'

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { createCommandModel, startGateway } from './index'

interface Completion {
  choices: Array<{ message: { content: string, tool_calls: Array<{ function: { name: string }, id: string }> } }>
}

interface EvalEvent {
  event: string
  mcpUrl?: string
  names?: string[]
  outcome?: string
  pid: number
  sessionId?: string
  startupCostMs?: number
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

describe('aCP process reuse eval', () => {
  // https://github.com/alint-dev/alint/issues/98
  it.each([1, 3])('regression for Issue #98: reuses processes across six requests with concurrency %i', async (concurrency) => {
    const fixture = await startEval({ maxConnections: concurrency })
    const started = performance.now()
    for (let start = 0; start < 6; start += concurrency) {
      const requests = Promise.all(Array.from({ length: concurrency }, async (_, offset) => {
        const response = await fixture.request(`request-${start + offset}${concurrency > 1
          ? ` GATE-${start}`
          : ''}`)
        expect(response.status).toBe(200)
        expect(JSON.stringify(await response.json())).toContain(`request-${start + offset}`)
      }))
      if (concurrency > 1) {
        await vi.waitFor(async () => expect((await fixture.events()).filter(event => event.event === 'prompt')).toHaveLength(start + concurrency))
        await writeFile(join(fixture.cwd, `GATE-${start}`), '')
      }
      await requests
    }
    await fixture.gateway.shutdown()
    const events = await fixture.events()
    const spawns = events.filter(event => event.event === 'spawn')
    const sessions = events.filter(event => event.event === 'session')
    console.info(JSON.stringify({
      concurrency,
      elapsedMs: Math.round(performance.now() - started),
      requests: 6,
      spawns: spawns.length,
      startupCostMs: spawns.reduce((sum, event) => sum + (event.startupCostMs ?? 0), 0),
    }))
    expect(events.filter(event => event.event === 'exit')).toHaveLength(spawns.length)
    expect(sessions).toHaveLength(6)
    expect(new Set(sessions.map(event => event.sessionId)).size).toBe(6)
    expect(events.filter(event => event.event === 'initialize')).toHaveLength(concurrency)
    expect(events.filter(event => event.event === 'close')).toHaveLength(6)
    expect(spawns).toHaveLength(concurrency)
    expect(fixture.stderr.join('')).toContain(`started:${spawns[0].pid}`)
    assertReaped(events)
  })

  // https://github.com/alint-dev/alint/issues/98
  it.each(['CRASH', 'ERROR'])('regression for Issue #98: evicts a process after a mid-request %s', async (failure) => {
    const fixture = await startEval()
    const failed = await fixture.request(failure)
    expect(failed.status).toBe(500)
    await failed.arrayBuffer()
    const next = await fixture.request('recovered')
    expect(next.status).toBe(200)
    expect(JSON.stringify(await next.json())).toContain('recovered')
    await fixture.gateway.shutdown()
    const events = await fixture.events()
    expect(events.filter(event => event.event === 'spawn')).toHaveLength(2)
    assertReaped(events)
  })

  // https://github.com/alint-dev/alint/issues/98
  it('regression for Issue #98: evicts a child that exits while idle', async () => {
    const fixture = await startEval()
    await (await fixture.request('first')).arrayBuffer()
    const pid = (await fixture.events()).find(event => event.event === 'spawn')!.pid
    process.kill(pid, 'SIGTERM')
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow())
    expect((await fixture.request('second')).status).toBe(200)
    await fixture.gateway.shutdown()
    const events = await fixture.events()
    expect(events.filter(event => event.event === 'spawn')).toHaveLength(2)
    assertReaped(events)
  })

  // https://github.com/alint-dev/alint/issues/98
  it.each([false, true])('regression for Issue #98: discards an aborted process when stream=%s', async (stream) => {
    const fixture = await startEval()
    const controller = new AbortController()
    const pending = fixture.request('BLOCK', { stream }, controller.signal)
    // Observe rejection immediately, including when HTTP abort races with server disposal.
    const outcome = pending.then(response => response, error => error)
    await vi.waitFor(async () => expect((await fixture.events()).filter(event => event.event === 'prompt')).toHaveLength(1))
    if (stream) {
      const response = await pending
      await response.body!.cancel()
    }
    else {
      controller.abort()
      expect(await outcome).toMatchObject({ name: 'AbortError' })
    }
    await vi.waitFor(async () => expect((await fixture.events()).filter(event => event.event === 'exit')).toHaveLength(1), { timeout: 4_000 })
    const next = await fixture.request('healthy')
    expect(next.status).toBe(200)
    await next.arrayBuffer()
    await fixture.gateway.shutdown()
    expect((await fixture.events()).filter(event => event.event === 'spawn')).toHaveLength(2)
    assertReaped(await fixture.events())
  })

  // https://github.com/alint-dev/alint/issues/98
  it('regression for Issue #98: isolates tools, late updates and permissions between reused sessions', async () => {
    const fixture = await startEval()
    for (const name of ['alpha', 'beta']) {
      const messages: unknown[] = [
        { content: `use ${name}`, role: 'user' },
      ]
      const tools = [
        {
          function: {
            name,
            parameters: { additionalProperties: false, properties: {}, type: 'object' },
          },
          type: 'function',
        },
      ]
      const first = await fixture.request('', { messages, tool_choice: 'required', tools })
      expect(first.status).toBe(200)
      const completion = await first.json() as Completion
      const call = completion.choices[0].message.tool_calls[0]
      expect(call.function.name).toBe(name)
      const second = await fixture.request('', {
        messages: [
          ...messages,
          { ...completion.choices[0].message, role: 'assistant' },
          { content: `${name}-result`, role: 'tool', tool_call_id: call.id },
        ],
        tool_choice: 'required',
        tools,
      })
      expect(second.status).toBe(200)
      const body = JSON.stringify(await second.json())
      expect(body).toContain(`${name}-result`)
      expect(body).not.toContain('STALE-RESPONSE')
    }
    const final = await fixture.request('no tools')
    expect(final.status).toBe(200)
    const body = JSON.stringify(await final.json())
    expect(body).not.toContain('alpha-result')
    expect(body).not.toContain('beta-result')
    expect(body).not.toContain('STALE-RESPONSE')
    const events = await fixture.events()
    expect(events.filter(event => event.event === 'spawn')).toHaveLength(1)
    expect(events.filter(event => event.event === 'tools').map(event => event.names)).toEqual([
      ['alpha'],
      ['beta'],
    ])
    const sessions = events.filter(event => event.event === 'session')
    expect(new Set(sessions.map(event => event.sessionId)).size).toBe(3)
    expect(sessions[0].mcpUrl).not.toBe(sessions[1].mcpUrl)
    expect(events.filter(event => event.event === 'stale-permission').map(event => event.outcome)).toEqual(['cancelled', 'cancelled'])
    for (const { mcpUrl } of sessions.slice(0, 2)) {
      expect((await fetch(mcpUrl!)).status).toBe(404)
    }
    await fixture.gateway.shutdown()
    assertReaped(events)
  })

  // https://github.com/alint-dev/alint/issues/98
  it('regression for Issue #98: holds the lease through a tool continuation and cancels only the queued request', async () => {
    const fixture = await startEval({ continuationTtlMs: 5_000 })
    const messages = [
      { content: 'Use a tool', role: 'user' },
    ]
    const tools = [
      {
        function: {
          name: 'alpha',
          parameters: { properties: {}, type: 'object' },
        },
        type: 'function',
      },
    ]
    const first = await fixture.request('', { messages, tools })
    const completion = await first.json() as Completion
    const call = completion.choices[0].message.tool_calls[0]
    const controller = new AbortController()
    const queued = fixture.request('queued', { temperature: 1 }, controller.signal).catch(error => error)
    await vi.waitFor(() => expect(fixture.diagnostics).toContain('temperature'))
    expect((await fixture.events()).filter(event => event.event === 'prompt')).toHaveLength(1)
    controller.abort()
    expect(await queued).toMatchObject({ name: 'AbortError' })
    const resumed = await fixture.request('', {
      messages: [
        ...messages,
        { ...completion.choices[0].message, role: 'assistant' },
        { content: 'isolated-result', role: 'tool', tool_call_id: call.id },
      ],
      tools,
    })
    expect(resumed.status).toBe(200)
    expect(JSON.stringify(await resumed.json())).toContain('isolated-result')
    const next = await fixture.request('next')
    expect(next.status).toBe(200)
    await next.arrayBuffer()
    await fixture.gateway.shutdown()
    expect((await fixture.events()).filter(event => event.event === 'spawn')).toHaveLength(1)
    assertReaped(await fixture.events())
  })

  // https://github.com/alint-dev/alint/issues/98
  it('regression for Issue #98: evicts an expired tool continuation before serving the next request', async () => {
    const fixture = await startEval({ continuationTtlMs: 100 })
    const response = await fixture.request('tool', {
      tools: [
        {
          function: {
            name: 'alpha',
            parameters: { properties: {}, type: 'object' },
          },
          type: 'function',
        },
      ],
    })
    expect(response.status).toBe(200)
    await response.arrayBuffer()
    await vi.waitFor(async () => expect((await fixture.events()).filter(event => event.event === 'exit')).toHaveLength(1), { timeout: 4_000 })
    const next = await fixture.request('healthy')
    expect(next.status).toBe(200)
    await next.arrayBuffer()
    await fixture.gateway.shutdown()
    expect((await fixture.events()).filter(event => event.event === 'spawn')).toHaveLength(2)
    assertReaped(await fixture.events())
  })

  // https://github.com/alint-dev/alint/issues/98
  it('regression for Issue #98: retires a process to bound retained agent runtimes', async () => {
    const fixture = await startEval()
    for (let i = 0; i < 33; i += 1) {
      const response = await fixture.request(`request-${i}`)
      expect(response.status).toBe(200)
      await response.arrayBuffer()
    }
    await fixture.gateway.shutdown()
    const events = await fixture.events()
    expect(events.filter(event => event.event === 'spawn')).toHaveLength(2)
    expect(events.filter(event => event.event === 'close')).toHaveLength(33)
    assertReaped(events)
  })

  // https://github.com/alint-dev/alint/issues/98
  it.each(['block-initialize', 'ignore-term', 'normal'])('regression for Issue #98: shuts down active and queued requests in mode %s', async (mode) => {
    const fixture = await startEval({ mode })
    const first = fixture.request('BLOCK').then(async (response) => {
      await response.arrayBuffer()
      return response.status
    })
    await vi.waitFor(async () => expect((await fixture.events()).filter(event => event.event === (mode === 'block-initialize'
      ? 'initialize'
      : 'prompt'))).toHaveLength(1))
    const queued = fixture.request('queued', { temperature: 1 }).then(async (response) => {
      await response.arrayBuffer()
      return response.status
    })
    const outcomes = Promise.allSettled([first, queued])
    await vi.waitFor(() => expect(fixture.diagnostics).toContain('temperature'))
    await Promise.all([
      fixture.gateway.shutdown(),
      fixture.gateway.shutdown(),
    ])
    // Closing HTTP may reject fetch or return its pending provider error.
    await outcomes
    const events = await fixture.events()
    expect(events.filter(event => event.event === 'spawn')).toHaveLength(1)
    assertReaped(events)
  }, 10_000)

  // https://github.com/alint-dev/alint/issues/98
  it.skipIf(process.platform === 'win32')('regression for Issue #98: reaps stubborn app-server descendants', async () => {
    const fixture = await startEval({ mode: 'descendant' })
    const response = await fixture.request('healthy')
    expect(response.status).toBe(200)
    await response.arrayBuffer()
    await vi.waitFor(async () => expect((await fixture.events()).filter(event => event.event === 'descendant')).toHaveLength(1))
    await fixture.gateway.shutdown()
    assertReaped(await fixture.events())
  }, 10_000)

  // https://github.com/alint-dev/alint/issues/98
  it('regression for Issue #98: reaps commands that cannot spawn', async () => {
    const fixture = await startEval({
      command: join(tmpdir(), 'alint-acp-command-does-not-exist'),
    })
    const response = await fixture.request('request')
    expect(response.status).toBe(500)
    await response.arrayBuffer()
    await fixture.gateway.shutdown()
  })

  // https://github.com/alint-dev/alint/issues/98
  it.each(['no-close', 'block-close', 'error-initialize'])('regression for Issue #98: disposes connections with %s', async (mode) => {
    const fixture = await startEval({ mode })
    const status = mode === 'no-close'
      ? 200
      : 500
    for (let i = 0; i < 2; i += 1) {
      const response = await fixture.request('request')
      expect(response.status).toBe(status)
      await response.arrayBuffer()
    }
    await fixture.gateway.shutdown()
    const events = await fixture.events()
    expect(events.filter(event => event.event === 'spawn')).toHaveLength(2)
    assertReaped(events)
  })
})

function assertReaped(events: EvalEvent[]): void {
  for (const { pid } of events.filter(event => event.event === 'spawn' || event.event === 'descendant')) {
    expect(() => process.kill(pid, 0)).toThrow()
  }
}

async function startEval(options: { command?: string, continuationTtlMs?: number, maxConnections?: number, mode?: string } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'alint-acp-reuse-'))
  const logPath = join(cwd, 'events.ndjson')
  const stderr: string[] = []
  const diagnostics: string[] = []
  const gateway: GatewayServer = await startGateway({
    continuationTtlMs: options.continuationTtlMs ?? 5_000,
    models: [
      createCommandModel({
        args: [
          fileURLToPath(new URL('./fixtures/reuse-agent.mjs', import.meta.url)),
          logPath,
          options.mode ?? 'normal',
        ],
        command: options.command ?? process.execPath,
        cwd,
        id: 'eval',
        maxConnections: options.maxConnections ?? 1,
        name: 'Eval',
        onStderr: text => stderr.push(text),
      }),
    ],
    onCompatibilityDiagnostic: diagnostic => diagnostics.push(diagnostic.field),
  })
  cleanups.push(async () => {
    await gateway.shutdown()
    await rm(cwd, { force: true, recursive: true })
  })
  return {
    cwd,
    diagnostics,
    events: async (): Promise<EvalEvent[]> => {
      const log = await readFile(logPath, 'utf8').catch(() => '')
      return log.trim()
        ? log.trim().split('\n').map(line => JSON.parse(line))
        : []
    },
    gateway,
    request: (content: string, extra: Record<string, unknown> = {}, signal?: AbortSignal) => fetch(new URL('chat/completions', gateway.endpoint), {
      body: JSON.stringify({
        messages: [
          { content, role: 'user' },
        ],
        model: 'eval',
        ...extra,
      }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
      signal: signal ?? AbortSignal.timeout(5_000),
    }),
    stderr,
  }
}
