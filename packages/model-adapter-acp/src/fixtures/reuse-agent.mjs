import process from 'node:process'

import { appendFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'

import { agent, methods, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk/unstable'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { x } from 'tinyexec'

const logPath = process.argv[2]
const mode = process.argv[3]
const log = (event, fields = {}) => appendFileSync(logPath, `${JSON.stringify({ event, pid: process.pid, ...fields })}\n`)
const sessions = new Map()
let previousSessionId
log('spawn', { startupCostMs: 40 })
process.stderr.write(`started:${process.pid}\n`)
process.on('exit', () => log('exit'))
if (mode === 'descendant') {
  x(process.execPath, ['-e', `
    const { appendFileSync } = require('node:fs')
    appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ event: 'descendant', pid: process.pid }) + '\\n')
    process.on('SIGTERM', () => {})
    setInterval(() => {}, 1_000)
  `], {
    nodeOptions: {
      stdio: ['ignore', 'inherit', 'inherit'],
    },
    nodePath: false,
  })
}
if (mode === 'ignore-term')
  setInterval(() => {}, 1_000)
process.on('SIGTERM', () => {
  if (mode !== 'ignore-term')
    process.exit(0)
})

agent({ name: 'reuse-eval' })
  .onRequest(methods.agent.initialize, async () => {
    log('initialize')
    if (mode === 'block-initialize')
      await new Promise(() => {})
    if (mode === 'error-initialize')
      throw new Error('eval initialization failure')
    await delay(40)
    return {
      agentCapabilities: mode === 'no-close'
        ? {}
        : {
            sessionCapabilities: { close: {} },
          },
      protocolVersion: PROTOCOL_VERSION,
    }
  })
  .onRequest(methods.agent.session.new, ({ params }) => {
    const sessionId = crypto.randomUUID()
    log('session', { mcpUrl: params.mcpServers[0]?.url, sessionId })
    sessions.set(sessionId, params)
    return { sessionId }
  })
  .onRequest(methods.agent.session.close, async ({ params }) => {
    log('close', { sessionId: params.sessionId })
    if (mode === 'block-close')
      await new Promise(() => {})
    sessions.delete(params.sessionId)
    return {}
  })
  .onRequest(methods.agent.session.prompt, async ({ client, params }) => {
    const text = params.prompt[0].text
    const session = sessions.get(params.sessionId)
    log('prompt', { sessionId: params.sessionId, text })
    if (text.includes('CRASH'))
      process.exit(42)
    if (text.includes('ERROR'))
      throw new Error('eval prompt failure')
    if (text.includes('BLOCK')) {
      await client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          content: { text: 'blocking', type: 'text' },
          sessionUpdate: 'agent_message_chunk',
        },
      })
      await new Promise(() => {})
    }
    const gate = text.match(/GATE-(\d+)/)?.[0]
    if (gate) {
      while (!existsSync(join(dirname(logPath), gate))) await delay(5)
    }
    if (previousSessionId) {
      // Deliberately emit an old session's update and permission during a new request.
      await client.notify(methods.client.session.update, {
        sessionId: previousSessionId,
        update: {
          content: { text: 'STALE-RESPONSE', type: 'text' },
          sessionUpdate: 'agent_message_chunk',
        },
      })
      const permission = await client.request(methods.client.session.requestPermission, {
        _meta: { is_mcp_tool_approval: true },
        options: [
          { kind: 'allow_once', name: 'Allow', optionId: 'allow' },
        ],
        sessionId: previousSessionId,
        toolCall: { kind: 'execute', status: 'pending', toolCallId: 'stale' },
      })
      log('stale-permission', { outcome: permission.outcome.outcome })
    }
    let resultText = JSON.stringify({ pid: process.pid, sessionId: params.sessionId, text })
    const server = session.mcpServers[0]
    if (server) {
      const mcp = new Client({ name: 'reuse-eval', version: '1' })
      await mcp.connect(new StreamableHTTPClientTransport(new URL(server.url), {
        requestInit: {
          headers: Object.fromEntries(server.headers.map(header => [header.name, header.value])),
        },
      }))
      try {
        const listed = await mcp.listTools()
        log('tools', {
          names: listed.tools.map(tool => tool.name),
          sessionId: params.sessionId,
        })
        const result = await mcp.callTool({ arguments: {}, name: listed.tools[0].name })
        resultText = JSON.stringify(result.content)
      }
      finally {
        await mcp.close()
      }
    }
    await client.notify(methods.client.session.update, {
      sessionId: params.sessionId,
      update: {
        content: { text: resultText, type: 'text' },
        sessionUpdate: 'agent_message_chunk',
      },
    })
    previousSessionId = params.sessionId
    return { stopReason: 'end_turn' }
  })
  .connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)))
