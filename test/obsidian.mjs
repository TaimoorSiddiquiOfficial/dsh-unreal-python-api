/**
 * Behaviour tests for the Obsidian connection (1.19.0): settings parsing, auth
 * header shapes, tool discovery and the connection test, against a local fake
 * MCP server. Nothing here reaches the real vault; the live check is a tool call.
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import {
	AUTH_HEADERS,
	DEFAULT_OBSIDIAN_VAULT_PATH,
	MIRROR_MODES,
	assertRemoteUrl,
	authHeaders,
	normalizeAuthHeader,
	normalizeVaultPath,
	obsidianSettings,
	mirrorSettingsFromRow,
	pickCapabilities,
	testConnection,
} from '../lib/obsidian.js'
import { McpError, createMcpClient, redact } from '../lib/mcp-client.js'

const KEY = 'test-key-0123456789'
const TOOLS = [
	{ name: 'obsidian_append_note', description: 'Append to a note', inputSchema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } },
	{ name: 'obsidian_get_note', description: 'Read a note', inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
	{ name: 'obsidian_list_notes', description: 'List', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } },
	{ name: 'weird' },
]

/** A fake MCP server: JSON-RPC over POST, auth required, scripted failures. */
function fakeServer({ expectKey = KEY, failFirst = false } = {}) {
	let calls = 0
	let handshakes = 0
	const server = createServer((request, response) => {
		let body = ''
		request.on('data', (chunk) => {
			body += chunk
		})
		request.on('end', () => {
			calls += 1
			const header = request.headers['authorization'] ?? request.headers['x-api-key']
			const presented = typeof header === 'string' ? header.replace(/^Bearer /, '') : ''
			if (presented !== expectKey) {
				response.writeHead(401)
				response.end('')
				return
			}
			if (failFirst && calls === 1) {
				response.writeHead(500)
				response.end(`bad key ${presented}`)
				return
			}
			const message = JSON.parse(body)
			if (message.method === 'notifications/initialized') {
				response.writeHead(202)
				response.end('')
				return
			}
			if (message.method === 'initialize') {
				handshakes += 1
				response.writeHead(200, { 'content-type': 'application/json' })
				response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-06-18', serverInfo: { name: 'Obsidian Local REST API', version: '5.6.0' } } }))
				return
			}
			if (message.method === 'tools/list') {
				response.writeHead(200, { 'content-type': 'application/json' })
				response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { tools: TOOLS } }))
				return
			}
			response.writeHead(200, { 'content-type': 'application/json' })
			response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: 'ok' }] } }))
		})
	})
	return {
		server,
		calls: () => calls,
		handshakes: () => handshakes,
		async start() {
			await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
			const { port } = server.address()
			return `http://127.0.0.1:${port}/mcp`
		},
		async stop() {
			await new Promise((resolve) => server.close(resolve))
		},
	}
}

// --- settings -----------------------------------------------------------------
const defaults = obsidianSettings({})
assert.equal(defaults.url, '')
assert.equal(defaults.configured, false)
assert.equal(defaults.header, 'Authorization')
assert.equal(defaults.scheme, 'Bearer')
assert.equal(defaults.vaultPath, DEFAULT_OBSIDIAN_VAULT_PATH)
assert.equal(defaults.mirror, 'off')
assert.equal(defaults.timeoutMs, 10000)
assert.deepEqual(MIRROR_MODES, ['off', 'append', 'readwrite'])
assert.deepEqual(AUTH_HEADERS, ['Authorization', 'x-api-key'])
const configured = obsidianSettings({ obsidianUrl: 'https://notes-api.hoptrendy.io/mcp', obsidianApiKey: KEY, obsidianVaultPath: '/DSH//Unreal/', obsidianMirror: 'append', obsidianTimeoutMs: 999999 })
assert.equal(configured.configured, true)
assert.equal(configured.vaultPath, 'DSH/Unreal')
assert.equal(configured.mirror, 'append')
assert.equal(configured.timeoutMs, 60000, 'the timeout is clamped to one minute')
console.log('obsidian: settings defaults and normalisation: OK')

assert.equal(normalizeAuthHeader('x-api-key'), 'x-api-key')
assert.equal(normalizeAuthHeader('X-API-KEY'), 'x-api-key')
assert.equal(normalizeAuthHeader('nonsense'), 'Authorization')
assert.equal(normalizeVaultPath(''), '')
assert.equal(normalizeVaultPath('Notes\\Unreal'), 'Notes/Unreal')
assert.throws(() => normalizeVaultPath('../escape'), /must stay inside the vault/)
console.log('obsidian: auth header and vault path: OK')

assert.equal(assertRemoteUrl('https://notes-api.hoptrendy.io/mcp').hostname, 'notes-api.hoptrendy.io')
assert.equal(assertRemoteUrl('http://127.0.0.1:27124/mcp').port, '27124')
assert.throws(() => assertRemoteUrl('http://notes-api.hoptrendy.io/mcp'), /must use https/)
assert.throws(() => assertRemoteUrl('not a url'), /is not a URL/)
console.log('obsidian: url policy refuses cleartext keys: OK')

assert.deepEqual(authHeaders({ header: 'Authorization', scheme: 'Bearer', key: KEY }), { Authorization: `Bearer ${KEY}` })
assert.deepEqual(authHeaders({ header: 'x-api-key', scheme: 'Bearer', key: KEY }), { 'x-api-key': KEY })
assert.deepEqual(authHeaders({ header: 'Authorization', scheme: '', key: KEY }), { Authorization: KEY })
assert.deepEqual(authHeaders({ header: 'Authorization', scheme: 'Bearer', key: '' }), {})
console.log('obsidian: both accepted auth shapes: OK')

// --- capability discovery -----------------------------------------------------
const liveMirror = mirrorSettingsFromRow([{ ns: 'dsh-unreal-python-api', value: { obsidianRetryMinutes: 7 } }], {
	obsidianRetryMinutes: 1,
})
assert.equal(liveMirror.obsidianRetryMinutes, 7)
assert.equal(
	mirrorSettingsFromRow([{ ns: 'dsh-unreal-python-api', value: {} }], { obsidianRetryMinutes: 1 }).obsidianRetryMinutes,
	1,
)

const picked = pickCapabilities(TOOLS)
assert.equal(picked.append?.tool, 'obsidian_append_note')
assert.equal(picked.append?.pathParam, 'path')
assert.equal(picked.append?.contentParam, 'content')
assert.equal(picked.read?.tool, 'obsidian_get_note')
assert.equal(picked.read?.pathParam, 'path')
assert.equal(picked.rows.find((row) => row.name === 'weird')?.reason, 'no input schema')
assert.equal(pickCapabilities([{ name: 'unrelated', inputSchema: { properties: { foo: {} } } }]).append, null)
console.log('obsidian: capabilities come from the schema, not a guessed name: OK')

// --- redaction ----------------------------------------------------------------
assert.equal(redact(`boom ${KEY} boom`, [KEY]), 'boom *** boom')
assert.equal(redact('short key x', ['x']), 'short key ***', 'a short value is a secret too')
assert.equal(redact('empty stays', ['']), 'empty stays', 'an empty secret is not a secret')
assert.equal(redact('nothing to hide', []), 'nothing to hide')
console.log('obsidian: credentials are redacted from messages: OK')

// --- the connection test against a fake server -------------------------------
const fake = fakeServer()
const url = await fake.start()
const good = await testConnection({ config: { obsidianUrl: url, obsidianApiKey: KEY, obsidianTimeoutMs: 5000 } })
assert.equal(good.ok, true)
assert.equal(good.auth, 'accepted')
assert.equal(good.server?.name, 'Obsidian Local REST API')
assert.equal(good.server?.version, '5.6.0')
assert.equal(good.tools.length, 4)
assert.equal(good.mapped.append.tool, 'obsidian_append_note')
assert.equal(good.mapped.read.tool, 'obsidian_get_note')
console.log('obsidian: a reachable server reports its tools and mapping: OK')

const wrongKey = await testConnection({ config: { obsidianUrl: url, obsidianApiKey: 'wrong-key-000000' } })
assert.equal(wrongKey.ok, false)
assert.equal(wrongKey.auth, 'rejected')
assert.equal(wrongKey.reason, 'http')
assert.match(wrongKey.note, /HTTP 401/)
assert.equal(wrongKey.note.includes('wrong-key-000000'), false, 'the key never appears in the report')
console.log('obsidian: a rejected key is reported as auth rejected: OK')

const missing = await testConnection({ config: { obsidianUrl: url } })
assert.equal(missing.configured, false)
assert.equal(missing.reason, 'no-api-key')
assert.equal(fake.calls() > 0, true)
const notConfigured = await testConnection({ config: {} })
assert.equal(notConfigured.reason, 'not-configured')
assert.throws(() => assertRemoteUrl('http://example.com/mcp'), /must use https/)
await fake.stop()

const unreachable = await testConnection({ config: { obsidianUrl: 'http://127.0.0.1:9/mcp', obsidianApiKey: KEY, obsidianTimeoutMs: 1500 } })
assert.equal(unreachable.ok, false)
assert.equal(unreachable.reachable, false)
assert.equal(unreachable.reason, 'disconnected')
console.log('obsidian: an unreachable server is not reported as an auth problem: OK')

// --- the live row parser: the append/sync setting must not fall back silently --
const boot = { obsidianMirror: 'off', obsidianAppendTool: '', obsidianAllowReplace: false }
const fromRow = mirrorSettingsFromRow(
	[{ ns: 'dsh-unreal-python-api', value: { obsidianMirror: 'append', obsidianAppendTool: 'vault_append', obsidianAllowReplace: true } }],
	boot,
)
assert.deepEqual(fromRow, { obsidianMirror: 'append', obsidianAppendTool: 'vault_append', obsidianAllowReplace: true })
assert.deepEqual(
	mirrorSettingsFromRow([{ ns: 'unreal-python-api', value: { obsidianMirror: 'readwrite' } }], boot),
	{ obsidianMirror: 'readwrite', obsidianAppendTool: '', obsidianAllowReplace: false },
	'the legacy namespace is accepted too, with the boot copy as fallback',
)
assert.deepEqual(mirrorSettingsFromRow([], boot), boot, 'a missing row falls back to the boot copy')
assert.deepEqual(mirrorSettingsFromRow([{ ns: 'other', value: { obsidianMirror: 'append' } }], boot), boot, 'a foreign row is ignored')
assert.deepEqual(mirrorSettingsFromRow([{ ns: 'dsh-unreal-python-api', value: { obsidianMirror: 7, obsidianAppendTool: null } }], boot), boot, 'wrong-typed values fall back')
console.log('obsidian: the live mirror row is parsed without the Host packages: OK')

// --- the shared client's handshake contract ----------------------------------
const flaky = fakeServer({ failFirst: true })
const flakyUrl = await flaky.start()
const client = createMcpClient({ url: flakyUrl, label: 'Obsidian', timeoutMs: 5000, headers: { Authorization: `Bearer ${KEY}` }, secrets: [KEY] })
await assert.rejects(() => client.initialize(), (error) => {
	assert.equal(error instanceof McpError, true)
	assert.equal(error.code, 'http')
	assert.equal(error.message.includes(KEY), false, 'the echoed key is redacted')
	return true
})
const retried = await client.initialize()
assert.equal(retried.serverInfo.name, 'Obsidian Local REST API')
assert.equal(flaky.handshakes() >= 1, true)
console.log('obsidian: a failed handshake is retried, never cached: OK')

const toolsAfter = await client.listTools()
assert.equal(toolsAfter.length, 4)
await flaky.stop()

console.log('OBSIDIAN SMOKE OK')
