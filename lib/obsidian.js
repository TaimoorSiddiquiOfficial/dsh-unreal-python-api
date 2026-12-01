/**
 * Obsidian over MCP: configuration, capability discovery and a connection test.
 *
 * The notes folder on disk stays authoritative. This module only adds an optional
 * remote mirror, and in this release (1.19.0) it only **reads**: it parses the
 * settings, builds the auth headers, asks the server which tools it exposes and
 * reports what the server actually said. Nothing is written to the vault here.
 *
 * Two design rules come from the live endpoint
 * (`https://notes-api.hoptrendy.io/mcp`, Obsidian Local REST API 5.6.0):
 * - the route needs a key before it answers anything, so the key is a setting,
 *   never a constant, and a 401 is reported as "auth rejected", not "unreachable";
 * - the server does not promise specific tool names, so the mapping is discovered
 *   from `tools/list` schemas and an unmatched server is reported, not guessed.
 *
 * @module
 */

import { createMcpClient, McpError } from './mcp-client.js'

/** Where a note goes inside the vault when the setting is empty. */
export const DEFAULT_OBSIDIAN_VAULT_PATH = 'DSH/Unreal'

/** How much the remote copy is allowed to do. */
export const MIRROR_MODES = ['off', 'append', 'readwrite']

/** The two header shapes Obsidian's REST/MCP server accepts. */
export const AUTH_HEADERS = ['Authorization', 'x-api-key']

/** Default request timeout for the vault connection. */
export const DEFAULT_OBSIDIAN_TIMEOUT_MS = 10000

const PATH_PARAM = /^(path|file|filepath|file_path|filename|note|note_path|vault_path)$/i
const CONTENT_PARAM = /^(content|text|body|data|markdown|value)$/i
const APPEND_NAME = /append|add|create|write|save|insert|update/i
const READ_NAME = /read|get|fetch|view|open|show|load/i

/**
 * Rounds a timeout into a sane range.
 *
 * @param {unknown} value
 */
function timeoutOf(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return DEFAULT_OBSIDIAN_TIMEOUT_MS
  return Math.min(Math.max(Math.round(number), 1000), 60000)
}

/**
 * Normalises the auth header name.
 *
 * @param {unknown} value
 */
export function normalizeAuthHeader(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '') return 'Authorization'
  const match = AUTH_HEADERS.find((header) => header.toLowerCase() === text.toLowerCase())
  return match ?? 'Authorization'
}

/**
 * Normalises the vault folder, refusing paths that could leave the vault.
 *
 * @param {unknown} value
 */
export function normalizeVaultPath(value) {
  const text = typeof value === 'string' ? value.trim().replace(/\\/g, '/') : ''
  const parts = text.split('/').filter((part) => part !== '' && part !== '.')
  if (parts.some((part) => part === '..')) {
    throw new McpError('config', 'obsidianVaultPath must stay inside the vault: ".." is not allowed.')
  }
  return parts.join('/')
}

/**
 * Refuses a remote URL that would send a key in cleartext.
 *
 * @param {string} url
 */
export function assertRemoteUrl(url) {
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    throw new McpError('config', `obsidianUrl is not a URL: ${url}`)
  }
  const local = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '::1'
  if (parsed.protocol === 'https:') return parsed
  if (parsed.protocol === 'http:' && local) return parsed
  throw new McpError(
    'config',
    `obsidianUrl must use https (http is allowed only for localhost), got ${parsed.protocol}//${parsed.hostname}`,
  )
}

/**
 * Reads the Obsidian settings out of the plugin configuration.
 *
 * The key is returned so the caller can build headers, but nothing in this
 * module ever prints it.
 *
 * @param {Record<string, unknown>} [config]
 */
export function obsidianSettings(config = {}) {
  const url = typeof config.obsidianUrl === 'string' ? config.obsidianUrl.trim() : ''
  const key = typeof config.obsidianApiKey === 'string' ? config.obsidianApiKey : ''
  return {
    url,
    key,
    header: normalizeAuthHeader(config.obsidianAuthHeader),
    scheme: typeof config.obsidianAuthScheme === 'string' ? config.obsidianAuthScheme.trim() : 'Bearer',
    vaultPath: normalizeVaultPath(config.obsidianVaultPath ?? DEFAULT_OBSIDIAN_VAULT_PATH),
    mirror: MIRROR_MODES.includes(config.obsidianMirror) ? config.obsidianMirror : 'off',
    timeoutMs: timeoutOf(config.obsidianTimeoutMs),
    configured: url !== '' && key !== '',
    hasKey: key !== '',
  }
}

/**
 * Builds the header the server expects.
 *
 * @param {{ header: string, scheme: string, key: string }} settings
 */
import { workspaceSlug } from './scope.js'

/**
 * The vault folder one workspace mirrors into.
 *
 * The configured path is a root. With workspace scoping on, every workspace gets
 * its own subfolder (`DSH/Unreal/tda-9f2c1a04`) so a shared vault cannot mix two
 * projects; scoping off keeps the root, which is the pre-1.21 behaviour.
 *
 * @param {{ vaultPath?: string, directory?: string, workspaceFolders?: boolean }} [options]
 */
export function vaultPathFor({ vaultPath = DEFAULT_OBSIDIAN_VAULT_PATH, directory = '', workspaceFolders = true } = {}) {
  const root = normalizeVaultPath(vaultPath === '' ? DEFAULT_OBSIDIAN_VAULT_PATH : vaultPath)
  if (!workspaceFolders || typeof directory !== 'string' || directory === '') return root
  const slug = workspaceSlug(directory)
  return slug === '' ? root : `${root}/${slug}`
}

export function authHeaders(settings) {
  if (settings.key === '') return {}
  if (settings.header.toLowerCase() === 'authorization') {
    const scheme = settings.scheme === '' ? '' : `${settings.scheme} `
    return { Authorization: `${scheme}${settings.key}` }
  }
  return { 'x-api-key': settings.key }
}

/**
 * Works out which exposed tools can append and read a note.
 *
 * The choice is schema-based on purpose: the server may rename its tools, and a
 * hard-coded name would silently stop working.
 *
 * @param {Array<{ name?: unknown, description?: unknown, inputSchema?: unknown }>} tools
 */
export function pickCapabilities(tools) {
  const rows = []
  let append = null
  let read = null
  for (const tool of Array.isArray(tools) ? tools : []) {
    const name = typeof tool?.name === 'string' ? tool.name : ''
    if (name === '') continue
    const schema = tool?.inputSchema
    const properties = schema !== null && typeof schema === 'object' && typeof schema.properties === 'object' && schema.properties !== null
      ? Object.keys(schema.properties)
      : []
    if (properties.length === 0) {
      rows.push({ name, append: false, read: false, reason: 'no input schema' })
      continue
    }
    const pathParam = properties.find((key) => PATH_PARAM.test(key)) ?? null
    const contentParam = properties.find((key) => CONTENT_PARAM.test(key)) ?? null
    const canAppend = pathParam !== null && contentParam !== null && APPEND_NAME.test(name)
    const canRead = pathParam !== null && READ_NAME.test(name)
    rows.push({ name, append: canAppend, read: canRead, pathParam, contentParam })
    if (append === null && canAppend) append = { tool: name, pathParam, contentParam }
    if (read === null && canRead) read = { tool: name, pathParam }
  }
  return { append, read, rows }
}

/**
 * Tests the connection and reports exactly what the server said.
 *
 * @param {{
 *   config: Record<string, unknown>,
 *   signal?: AbortSignal | undefined,
 *   fetchImpl?: typeof fetch | undefined,
 * }} options
 */
export async function testConnection(options) {
  const settings = obsidianSettings(options.config)
  if (settings.url === '') {
    return {
      configured: false,
      ok: false,
      reason: 'not-configured',
      note: 'Set obsidianUrl to the server\u2019s MCP endpoint, for example https://notes-api.hoptrendy.io/mcp.',
    }
  }
  assertRemoteUrl(settings.url)
  if (settings.key === '') {
    return {
      configured: false,
      ok: false,
      reason: 'no-api-key',
      note: 'Set obsidianApiKey. The server answers 401 to every request without one.',
    }
  }
  const client = createMcpClient({
    url: settings.url,
    label: 'Obsidian',
    timeoutMs: settings.timeoutMs,
    headers: authHeaders(settings),
    clientName: 'dsh-unreal-python-api-obsidian',
    clientVersion: '1.19.0',
    secrets: [settings.key],
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  })
  try {
    const handshake = await client.initialize()
    const tools = await client.listTools({ signal: options.signal })
    const picked = pickCapabilities(tools)
    return {
      configured: true,
      ok: true,
      reachable: true,
      auth: 'accepted',
      server: {
        name: typeof handshake?.serverInfo?.name === 'string' ? handshake.serverInfo.name : null,
        version: typeof handshake?.serverInfo?.version === 'string' ? handshake.serverInfo.version : null,
        protocolVersion: typeof handshake?.protocolVersion === 'string' ? handshake.protocolVersion : null,
      },
      tools: tools.map((tool) => (typeof tool?.name === 'string' ? tool.name : '?')).slice(0, 60),
      mapped: { append: picked.append, read: picked.read },
      rows: picked.rows.slice(0, 40),
      vaultPath: settings.vaultPath,
    }
  } catch (error) {
    if (!(error instanceof McpError)) throw error
    const authRejected = /\bHTTP (401|403)\b/.test(error.message)
    return {
      configured: true,
      ok: false,
      reachable: error.code !== 'disconnected' && error.code !== 'timeout',
      auth: authRejected ? 'rejected' : 'unknown',
      reason: error.code,
      note: error.message,
    }
  }
}
