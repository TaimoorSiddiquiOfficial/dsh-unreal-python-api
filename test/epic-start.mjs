/**
 * `start-epic` sends exactly one console command to the editor and waits for
 * the endpoint. These cases pin: the command guard, "already up" doing nothing,
 * the console path starting the endpoint, a project mismatch refusing, and a
 * console error surfacing as a failure.
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'

import { assertEpicStartCommand } from '../lib/mcp-policy.js'
import { createMcpHub } from '../lib/mcp-hub.js'

const tools = [{ name: 'editor_query', description: 'run editor actions', inputSchema: { type: 'object' } }, { name: 'monolith_status', description: 'status', inputSchema: { type: 'object' } }]

function listen(server, port = 0) {
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server.address().port)))
}

function close(server) {
  return new Promise((resolve) => server.close(() => resolve()))
}

/** A tiny MCP endpoint: initialize, tools/list, tools/call. */
function mcpServer(handlers) {
  return createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => (body += chunk))
    req.on('end', () => {
      const message = JSON.parse(body || '{}')
      const reply = (result) => {
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'test' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }))
      }
      if (message.method === 'initialize') return reply({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } })
      if (message.method === 'tools/list') return reply({ tools: handlers.tools ?? tools })
      if (message.method === 'tools/call') {
        const name = message.params?.name
        const args = message.params?.arguments ?? {}
        const outcome = handlers.call(name, args)
        if (outcome && outcome.error) {
          return res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: outcome.error }], isError: true } }))
        }
        return reply({ content: [{ type: 'text', text: outcome?.text ?? 'ok' }] })
      }
      res.writeHead(404).end()
    })
  })
}

const epicPort = await new Promise((resolve) => {
  const probe = createServer()
  probe.listen(0, '127.0.0.1', () => {
    const port = probe.address().port
    probe.close(() => resolve(port))
  })
})

let epicServer = null
let consoleCalls = 0
const monolith = mcpServer({
  call(name, args) {
    if (name === 'monolith_status') return { text: JSON.stringify({ project_name: 'TDA' }) }
    if (name === 'editor_query' && args.action === 'run_console_command') {
      consoleCalls += 1
      if (!/^ModelContextProtocol\.StartServer \d{2,5}$/.test(String(args.command ?? ''))) return { error: 'unexpected command' }
      if (epicServer === null) {
        epicServer = mcpServer({ tools: [{ name: 'list_toolsets' }, { name: 'describe_toolset' }, { name: 'call_tool' }] })
        epicServer.listen(epicPort, '127.0.0.1')
      }
      return { text: 'StartServer queued' }
    }
    return { error: `unexpected ${name}.${args.action}` }
  },
})
const monolithPort = await listen(monolith)

try {
  assert.equal(assertEpicStartCommand('ModelContextProtocol.StartServer 8000'), 'ModelContextProtocol.StartServer 8000')
  assert.throws(() => assertEpicStartCommand('QUIT_EDITOR'), /only ModelContextProtocol\.StartServer/)
  assert.throws(() => assertEpicStartCommand('ModelContextProtocol.StartServer 8000; QUIT_EDITOR'), /only ModelContextProtocol\.StartServer/)

  const hub = createMcpHub({ monolithUrl: `http://127.0.0.1:${monolithPort}/mcp`, epicUrl: `http://127.0.0.1:${epicPort}/mcp`, timeoutMs: 2000 })
  const started = await hub.startEpic({ expectedProject: 'TDA' })
  assert.equal(started.started, true, 'the console path starts the endpoint')
  assert.equal(started.tools, 3, 'the started endpoint answers tools/list')
  assert.equal(consoleCalls, 1, 'one console command, no retry loop')

  const again = await hub.startEpic({ expectedProject: 'TDA' })
  assert.equal(again.reason, 'already-up', 'an endpoint that answers is not commanded again')
  assert.equal(consoleCalls, 1, 'no second console command')

  // Mismatch: a fresh hub, Epic down, and the editor reporting another project.
  const other = mcpServer({
    call(name) {
      if (name === 'monolith_status') return { text: JSON.stringify({ project_name: 'OtherGame' }) }
      return { error: 'not expected' }
    },
  })
  const otherPort = await listen(other)
  const downPort = await new Promise((resolve) => {
    const probe = createServer()
    probe.listen(0, '127.0.0.1', () => {
      const port = probe.address().port
      probe.close(() => resolve(port))
    })
  })
  const mismatchHub = createMcpHub({ monolithUrl: `http://127.0.0.1:${otherPort}/mcp`, epicUrl: `http://127.0.0.1:${downPort}/mcp`, timeoutMs: 1000 })
  await assert.rejects(() => mismatchHub.startEpic({ expectedProject: 'TDA' }), /project-mismatch|the editor has OtherGame open/)
  await close(other)

  // Console error: the editor refuses the command.
  const failing = mcpServer({
    call(name, args) {
      if (name === 'monolith_status') return { text: JSON.stringify({ project_name: 'TDA' }) }
      if (name === 'editor_query') return { error: 'command not allowed' }
      return { error: 'not expected' }
    },
  })
  const failingPort = await listen(failing)
  const failingHub = createMcpHub({ monolithUrl: `http://127.0.0.1:${failingPort}/mcp`, epicUrl: `http://127.0.0.1:${downPort}/mcp`, timeoutMs: 1000 })
  await assert.rejects(() => failingHub.startEpic({ expectedProject: 'TDA' }), /editor_query\.run_console_command failed: command not allowed/)
  await close(failing)

  console.log('EPIC START OK')
} finally {
  if (epicServer !== null) await close(epicServer)
  await close(monolith)
}
