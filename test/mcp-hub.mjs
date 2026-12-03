/**
 * The hub is the plugin's single door to both editor MCP servers.
 *
 * Fake servers stand in for Monolith and Epic's ModelContextProtocol endpoint.
 * The assertions are about behaviour the agent depends on: both endpoints are
 * reachable from one place, a dead endpoint is reported instead of thrown, Epic
 * toolset dispatch sends the right three fields, and a call is never replayed
 * after the server says the session is gone.
 */

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { MCP_INSTRUCTIONS, createMcpHub } from '../lib/mcp-hub.js'
import { createMcpClient } from '../lib/mcp-client.js'

/**
 * One scripted MCP endpoint.
 *
 * @param {{
 *   label?: string,
 *   tools?: Array<Record<string, unknown>>,
 *   toolsets?: string,
 *   describeText?: string,
 *   callText?: string,
 *   errorName?: string,
 *   delayMs?: number,
 *   invalidateCalls?: boolean,
 *   missingSessionHeader?: boolean,
 *   calls?: Array<{ method: string, params: unknown }>,
 * }} options
 */
function isBadPort(port) {
  if (port === 2049 || port === 6000 || port === 6566 || port === 10080) return true
  return port >= 6665 && port <= 6669
}

async function startServer(options = {}) {
  const tools = options.tools ?? []
  const calls = options.calls ?? []
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (chunk) => (raw += chunk))
    request.on('end', () => {
      const message = JSON.parse(raw || '{}')
      const handle = () => {
      calls.push({ method: message.method, params: message.params })
      const answer = (result) => {
        const headers = { 'content-type': 'application/json' }
        if (options.missingSessionHeader !== true) headers['mcp-session-id'] = 'session-1'
        response.writeHead(200, headers)
        response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }))
      }
      if (message.method === 'initialize') {
        return answer({ protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: options.label ?? 'fake', version: '1.0.0' } })
      }
      if (message.method === 'notifications/initialized') {
        response.writeHead(202)
        return response.end()
      }
      if (message.method === 'tools/list') return answer({ tools })
      if (message.method === 'tools/call') {
        if (options.invalidateCalls === true) {
          response.writeHead(404, { 'content-type': 'application/json' })
          return response.end('Unknown session id; client should reinitialize')
        }
        const name = message.params?.name
        if (options.errorName === name) {
          return answer({ isError: true, content: [{ type: 'text', text: `${name} failed in the fake server` }] })
        }
        if (name === 'list_toolsets') return answer({ content: [{ type: 'text', text: options.toolsets ?? '' }] })
        if (name === 'project_query') return answer({ content: [{ type: 'text', text: options.projectText ?? '' }] })
        if (name === 'monolith_status') return answer({ content: [{ type: 'text', text: options.statusText ?? options.projectText ?? '' }] })
        if (name === 'describe_toolset') return answer({ content: [{ type: 'text', text: options.describeText ?? '' }] })
        if (name === 'call_tool') return answer({ content: [{ type: 'text', text: options.callText ?? '' }] })
        return answer({ content: [{ type: 'text', text: `ran ${name}` }] })
      }
      response.writeHead(404)
      response.end()
      }
      if (options.delayMs !== undefined && message.method === 'tools/call') {
        setTimeout(handle, options.delayMs)
      } else {
        handle()
      }
    })
  })
  // Undici refuses the WHATWG "bad ports" (2049, 6665-6669, 10080, ...); an
  // ephemeral port chosen by the OS can land on one, so listen until it does not.
  let port
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    port = server.address().port
    if (!isBadPort(port)) break
    await new Promise((resolve) => server.close(resolve))
  }
  if (port === undefined || isBadPort(port)) throw new Error('could not bind a fetch-safe port')
  return { url: `http://127.0.0.1:${port}/mcp`, close: () => new Promise((resolve) => server.close(resolve)), calls }
}

const monolithTools = [
  { name: 'blueprint_query', description: 'Read Blueprint graphs.\nSecond line is not shown by list.', inputSchema: { type: 'object', properties: { action: { type: 'string' } } } },
  { name: 'editor_query', description: 'Editor actions such as build and PIE controls.' },
]
const epicTools = [
  { name: 'list_toolsets', inputSchema: { type: 'object', properties: {} } },
  { name: 'describe_toolset', inputSchema: { type: 'object', properties: { toolset_name: { type: 'string' } } } },
  { name: 'call_tool', inputSchema: { type: 'object', properties: { toolset_name: { type: 'string' }, tool_name: { type: 'string' }, arguments: { type: 'object' } } } },
]
const toolsetsText =
  '- ToolsetRegistry.AgentSkillToolset: Lists, reads and writes project skills.\n'
  + '- FabToolset.FabToolset: Searches Fab, installs owned assets, and a long\n'
  + "  description can wrap onto an indented line, or even use '- ' bullets.\n"
  + '- "Set up spellcasting in my project" / "Add pickpocketing": a continuation bullet, not an entry.\n'

// 1. Status reports both endpoints and their tool counts without failing.
{
  const monolith = await startServer({ tools: monolithTools })
  const epic = await startServer({ tools: epicTools, toolsets: toolsetsText })
  const hub = createMcpHub({ monolithUrl: monolith.url, epicUrl: epic.url })
  const status = await hub.status()
  assert.equal(status.reachable, true)
  assert.equal(status.servers.length, 2)
  assert.deepEqual(status.servers.map((row) => [row.server, row.reachable, row.tools]), [['monolith', true, 2], ['epic', true, 3]])
  assert.match(status.servers[1].note, /meta-tools/)
  await monolith.close()
  await epic.close()
}

// 2. Monolith list is one row per namespace tool with a single-line description.
{
  const monolith = await startServer({ tools: monolithTools })
  const hub = createMcpHub({ monolithUrl: monolith.url, epicUrl: 'http://127.0.0.1:1/mcp' })
  const listed = await hub.list('monolith')
  assert.equal(listed.kind, 'tools')
  assert.equal(listed.count, 2, 'only real entries, not wrapped continuation bullets')
  assert.deepEqual(listed.tools.map((tool) => tool.name), ['blueprint_query', 'editor_query'])
  assert.equal(listed.tools[0].description, 'Read Blueprint graphs.')
  assert.match(listed.text, /^blueprint_query: Read Blueprint graphs\./)
  await monolith.close()
}

// 3. Epic list parses the toolset lines the server sends as text.
{
  const epic = await startServer({ tools: epicTools, toolsets: toolsetsText })
  const hub = createMcpHub({ monolithUrl: 'http://127.0.0.1:1/mcp', epicUrl: epic.url })
  const listed = await hub.list('epic')
  assert.equal(listed.kind, 'toolsets')
  assert.equal(listed.count, 2, 'only real entries, not wrapped continuation bullets')
  assert.deepEqual(listed.toolsets.map((toolset) => toolset.name), ['ToolsetRegistry.AgentSkillToolset', 'FabToolset.FabToolset'])
  assert.match(listed.toolsets[1].description, /Searches Fab/)
  await epic.close()
}

// 4. Describe reads a Monolith tool's schema and refuses an unknown name.
{
  const monolith = await startServer({ tools: monolithTools })
  const hub = createMcpHub({ monolithUrl: monolith.url, epicUrl: 'http://127.0.0.1:1/mcp' })
  const described = await hub.describe('monolith', 'blueprint_query')
  assert.equal(described.server, 'monolith')
  assert.match(described.text, /Read Blueprint graphs/)
  assert.equal(described.inputSchema.properties.action.type, 'string')
  await assert.rejects(() => hub.describe('monolith', 'nope'), (error) => error.code === 'unknown-tool')
  await monolith.close()
}

// 5. Describe forwards the Epic toolset name unchanged.
{
  const epic = await startServer({ tools: epicTools, describeText: 'AddItem(Toolset, ...) adds a row.' })
  const hub = createMcpHub({ monolithUrl: 'http://127.0.0.1:1/mcp', epicUrl: epic.url })
  const described = await hub.describe('epic', 'NP_MCPToolset.InventoryToolset')
  assert.equal(described.name, 'NP_MCPToolset.InventoryToolset')
  assert.match(described.text, /AddItem/)
  const sent = epic.calls.find((call) => call.method === 'tools/call' && call.params?.name === 'describe_toolset')
  assert.equal(sent.params.arguments.toolset_name, 'NP_MCPToolset.InventoryToolset')
  await epic.close()
}

// 6. A Monolith call passes the tool and its arguments straight through.
{
  const monolith = await startServer({ tools: monolithTools })
  const hub = createMcpHub({ monolithUrl: monolith.url, epicUrl: 'http://127.0.0.1:1/mcp' })
  const result = await hub.call('monolith', 'editor_query', { action: 'get_viewport_info' })
  assert.match(result.text, /ran editor_query/)
  const sent = monolith.calls.find((call) => call.method === 'tools/call')
  assert.deepEqual(sent.params.arguments, { action: 'get_viewport_info' })
  await monolith.close()
}

// 7. An Epic call needs toolset + toolName and wraps them in call_tool.
{
  const epic = await startServer({ tools: epicTools, callText: '{"ok":true}' })
  const hub = createMcpHub({ monolithUrl: 'http://127.0.0.1:1/mcp', epicUrl: epic.url, allowMutations: true })
  await assert.rejects(() => hub.call('epic', 'AddItem', {}), (error) => error.code === 'arguments')
  const result = await hub.call('epic', 'NP_MCPToolset.InventoryToolset.AddItem', { RowName: 'Sword' }, { toolset: 'NP_MCPToolset.InventoryToolset', toolName: 'NP_MCPToolset.InventoryToolset.AddItem' })
  assert.equal(result.text, '{"ok":true}')
  const sent = epic.calls.find((call) => call.method === 'tools/call' && call.params?.name === 'call_tool')
  assert.deepEqual(sent.params.arguments, {
    toolset_name: 'NP_MCPToolset.InventoryToolset',
    tool_name: 'AddItem',
    arguments: { RowName: 'Sword' },
  })
  await epic.close()
}

// 8. A lost session is reported as session-expired and the call is not repeated.
{
  const epic = await startServer({ tools: epicTools, invalidateCalls: true })
  const hub = createMcpHub({ monolithUrl: 'http://127.0.0.1:1/mcp', epicUrl: epic.url, allowMutations: true })
  await assert.rejects(
    () => hub.call('epic', 'AddItem', {}, { toolset: 'NP_MCPToolset.InventoryToolset', toolName: 'AddItem' }),
    (error) => error.code === 'session-expired',
  )
  const toolCalls = epic.calls.filter((call) => call.method === 'tools/call')
  assert.equal(toolCalls.length, 1, 'a tool call that may have run is never repeated')
  await epic.close()
}

// 9. A closed endpoint is reported in status, never thrown.
{
  const hub = createMcpHub({ monolithUrl: 'http://127.0.0.1:1/mcp', epicUrl: 'http://127.0.0.1:2/mcp', timeoutMs: 1500 })
  const status = await hub.status()
  assert.equal(status.reachable, false)
  assert.equal(status.servers.every((row) => row.reachable === false), true)
  assert.ok(status.servers.every((row) => row.note.length > 0))
}

// 10. An unknown server name fails with its own code.
{
  const hub = createMcpHub({ monolithUrl: 'http://127.0.0.1:1/mcp', epicUrl: 'http://127.0.0.1:2/mcp' })
  await assert.rejects(() => hub.list('nope'), (error) => error.code === 'unknown-server')
}

// 11. The instructions name both servers and the safety rule.
{
  assert.match(MCP_INSTRUCTIONS, /Monolith 9316/)
  assert.match(MCP_INSTRUCTIONS, /Epic official on its discovered port/)
  assert.match(MCP_INSTRUCTIONS, /never replayed/)
  assert.match(MCP_INSTRUCTIONS, /ue-mcp.*outside this gateway/)
}


// 11. The gateway refuses Python execution and sends nothing.
{
  const monolith = await startServer({ tools: monolithTools })
  const hub = createMcpHub({ monolithUrl: monolith.url, epicUrl: 'http://127.0.0.1:1/mcp' })
  await assert.rejects(
    () => hub.call('monolith', 'editor_query', { action: 'run_python', code: 'print(1)' }),
    (error) => error.code === 'refused' && /unreal_python_execute/.test(error.message),
  )
  assert.equal(monolith.calls.filter((call) => call.method === 'tools/call').length, 0)
  await monolith.close()
}

// 12. Mutating Monolith tools are refused by default and allowed only on opt-in.
{
  const monolith = await startServer({ tools: monolithTools })
  const hub = createMcpHub({ monolithUrl: monolith.url, epicUrl: 'http://127.0.0.1:1/mcp' })
  const read = await hub.call('monolith', 'blueprint_query', { action: 'get_graph_data' })
  assert.match(read.text, /ran blueprint_query/)
  await assert.rejects(
    () => hub.call('monolith', 'blueprint_query', { action: 'add_variable' }),
    (error) => error.code === 'refused' && /read-only allowlist/.test(error.message),
  )
  await assert.rejects(
    () => hub.call('monolith', 'editor_query', { action: 'save_packages' }),
    (error) => error.code === 'refused',
  )
  // The read above is the only dispatched call; both mutations were refused before dispatch.
  assert.equal(monolith.calls.filter((call) => call.method === 'tools/call').length, 1)
  const open = createMcpHub({ monolithUrl: monolith.url, epicUrl: 'http://127.0.0.1:1/mcp', allowMutations: true })
  const result = await open.call('monolith', 'blueprint_query', { action: 'get_graph_data' })
  assert.match(result.text, /ran blueprint_query/)
  await assert.rejects(
    () => open.call('monolith', 'editor_query', { action: 'run_python' }),
    (error) => error.code === 'refused',
    'Python stays blocked even when mutations are enabled',
  )
  await monolith.close()
}

// 13. Epic mutations are refused by default and allowed only on opt-in.
{
  const epic = await startServer({ tools: epicTools, callText: '{"ok":true}' })
  const hub = createMcpHub({ monolithUrl: 'http://127.0.0.1:1/mcp', epicUrl: epic.url })
  await assert.rejects(
    () => hub.call('epic', 'InventoryToolset.AddItem', { RowName: 'Sword' }, { toolset: 'InventoryToolset', toolName: 'InventoryToolset.AddItem' }),
    (error) => error.code === 'refused' && /mcpAllowMutations/.test(error.message),
  )
  assert.equal(epic.calls.filter((call) => call.method === 'tools/call').length, 0)
  const readOnly = await hub.call('epic', 'SearchFabListings', { query: 'chair' }, { toolset: 'FabToolset.FabToolset', toolName: 'FabToolset.FabToolset.SearchFabListings' })
  assert.equal(readOnly.text, '{"ok":true}')
  await assert.rejects(
    () => hub.call('epic', 'GetSomethingElse', {}, { toolset: 'FabToolset.FabToolset', toolName: 'FabToolset.FabToolset.GetSomethingElse' }),
    (error) => error.code === 'refused' && /not on the generated Epic read allowlist/.test(error.message),
    'a read name that is not listed is refused',
  )
  await assert.rejects(
    () => hub.call('epic', 'GetThing', {}, { toolset: 'UnknownToolset', toolName: 'GetThing' }),
    (error) => error.code === 'refused' && /not a toolset on the generated Epic read surface/.test(error.message),
    'an unknown toolset is refused',
  )
  const open = createMcpHub({ monolithUrl: 'http://127.0.0.1:1/mcp', epicUrl: epic.url, allowMutations: true })
  const mutated = await open.call('epic', 'InventoryToolset.AddItem', {}, { toolset: 'InventoryToolset', toolName: 'AddItem' })
  assert.equal(mutated.text, '{"ok":true}')
  await epic.close()
}

// 14. An isError metadata result is a failure, not an empty list.
{
  const epic = await startServer({ tools: epicTools, errorName: 'list_toolsets' })
  const hub = createMcpHub({ monolithUrl: 'http://127.0.0.1:1/mcp', epicUrl: epic.url })
  await assert.rejects(
    () => hub.list('epic'),
    (error) => error.code === 'tool-error' && /failed in the fake server/.test(error.message),
  )
  await epic.close()
}

// 15. The configured transport deadline actually interrupts a slow call.
{
  const epic = await startServer({ tools: epicTools, callText: '{"ok":true}', delayMs: 500 })
  const hub = createMcpHub({ monolithUrl: 'http://127.0.0.1:1/mcp', epicUrl: epic.url, timeoutMs: 80 })
  const started = Date.now()
  await assert.rejects(
    () => hub.call('epic', 'SearchFabListings', {}, { toolset: 'FabToolset.FabToolset', toolName: 'FabToolset.FabToolset.SearchFabListings' }),
    (error) => error.code === 'timeout',
  )
  assert.ok(Date.now() - started < 1000, 'the call returned at the transport deadline')
  await epic.close()
}

// 16. Credentials in a URL are refused before any request, so a logged error can
//     never carry them; the operator passes secrets in headers instead.
{
  assert.throws(
    () => createMcpClient({ url: 'http://operator:secret@127.0.0.1:1/mcp', label: 'Epic' }),
    (error) => error.code === 'invalid-url' && /credentials/.test(error.message),
  )
  assert.throws(() => createMcpClient({ url: 'ftp://127.0.0.1:1/mcp' }), (error) => error.code === 'invalid-url')
  console.log('mcp hub: a URL with credentials or a non-http scheme is refused: OK')
}

// 17. The Epic endpoint may be discovered after startup, but only before its
//     first session; changing it afterwards would strand a live session.
{
  const first = await startServer({ tools: epicTools })
  const second = await startServer({ tools: epicTools, toolsets: '- FabToolset: Fab content\n' })
  const hub = createMcpHub({ monolithUrl: 'http://127.0.0.1:1/mcp', epicUrl: first.url })
  assert.equal(hub.setEpicUrl(second.url, 'editor'), true)
  assert.equal(hub.epicUrl, second.url)
  const listed = await hub.list('epic')
  assert.equal(listed.count, 1, 'the discovered endpoint answers')
  assert.throws(() => hub.setEpicUrl(first.url, 'editor'), (error) => error.code === 'epic-locked')
  await first.close()
  await second.close()
  console.log('mcp hub: the Epic URL can be discovered once, then locks: OK')
}

// 18. Status reports the editor's project and where the Epic URL came from, so a
//     caller can refuse to work on the wrong project.
{
  const monolith = await startServer({ tools: monolithTools, statusText: JSON.stringify({ project_name: 'TDA' }) })
  const epic = await startServer({ tools: epicTools })
  const hub = createMcpHub({ monolithUrl: monolith.url, epicUrl: epic.url })
  const status = await hub.status()
  assert.equal(status.project.name, 'TDA')
  assert.equal(status.servers.find((row) => row.server === 'epic').source, 'configured')
  await monolith.close()
  await epic.close()
  console.log('mcp hub: status carries the open project and the endpoint source: OK')
}


// 19. A failed project read is a note, never a name: status cannot borrow the
//     last project it saw when monolith_status answers with isError.
{
  const monolith = await startServer({ tools: monolithTools, errorName: 'monolith_status' })
  const hub = createMcpHub({ monolithUrl: monolith.url, epicUrl: 'http://127.0.0.1:1/mcp' })
  const status = await hub.status()
  assert.equal(status.project.name, null, 'a failed read yields no project name')
  assert.match(status.project.note, /failed in the fake server/, 'the failure text is reported')
  await monolith.close()
  console.log('mcp hub: a failed project read is reported, not invented: OK')
}

// 20. Creating an Epic client is not a session: a failed status at the default
//     endpoint must not lock discovery out of the editor's real port.
{
  const epic = await startServer({ tools: epicTools, toolsets: '- FabToolset: Fab content\n' })
  const hub = createMcpHub({ monolithUrl: 'http://127.0.0.1:1/mcp', epicUrl: 'http://127.0.0.1:1/mcp' })
  const before = await hub.status()
  assert.equal(before.servers.find((row) => row.server === 'epic').reachable, false)
  assert.equal(hub.setEpicUrl(epic.url, 'editor'), true, 'an unused client can still move')
  const listed = await hub.list('epic')
  assert.equal(listed.count, 1, 'the discovered port answers')
  assert.throws(() => hub.setEpicUrl('http://127.0.0.1:2/mcp', 'editor'), (error) => error.code === 'epic-locked')
  await epic.close()
  console.log('mcp hub: a dead default port does not lock discovery: OK')
}

// 21. Revoking mutations takes effect on the next call, without a new hub.
{
  const epic = await startServer({ tools: epicTools, callText: '{"ok":true}' })
  const hub = createMcpHub({ monolithUrl: 'http://127.0.0.1:1/mcp', epicUrl: epic.url })
  const mutate = () => hub.call('epic', 'AddItem', {}, { toolset: 'InventoryToolset', toolName: 'AddItem' })
  await assert.rejects(mutate, (error) => error.code === 'refused', 'mutations are refused by default')
  assert.equal(hub.setAllowMutations(true), true)
  const allowed = await mutate()
  assert.equal(allowed.tool, 'AddItem', 'the opt-in allows the call')
  assert.equal(hub.setAllowMutations(false), false)
  await assert.rejects(mutate, (error) => error.code === 'refused', 'revocation applies immediately')
  await epic.close()
  console.log('mcp hub: the mutation policy is live, not boot-time: OK')
}


// 22. The transport deadline is live: settings change it without a new hub.
{
  const epic = await startServer({ tools: epicTools, callText: '{"ok":true}', delayMs: 400 })
  const hub = createMcpHub({ monolithUrl: 'http://127.0.0.1:1/mcp', epicUrl: epic.url, timeoutMs: 60000 })
  assert.equal(hub.setTimeoutMs(0), 60000, 'an out-of-range value is ignored')
  assert.equal(hub.setTimeoutMs(80), 80, 'a tighter value applies')
  await assert.rejects(
    () => hub.call('epic', 'SearchFabListings', {}, { toolset: 'FabToolset.FabToolset', toolName: 'FabToolset.FabToolset.SearchFabListings' }),
    (error) => error.code === 'timeout',
    'the tightened deadline interrupts the call',
  )
  assert.equal(hub.setTimeoutMs(60000), 60000)
  const again = await hub.call('epic', 'SearchFabListings', {}, { toolset: 'FabToolset.FabToolset', toolName: 'FabToolset.FabToolset.SearchFabListings' })
  assert.equal(again.tool, 'SearchFabListings', 'the widened deadline lets the same call finish')
  await epic.close()
  console.log('mcp hub: the transport deadline is live, not construction-time: OK')
}

console.log('MCP HUB OK')
