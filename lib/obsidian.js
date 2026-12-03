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
/** A tool whose own name promises an append rather than a replace. */
const STRICT_APPEND_NAME = /(^|_)(append|insert|add)($|_)/i
/** A tool that only creates a note; using it can replace one. */
const CREATE_NAME = /(^|_)create($|_)/i
/** The server's own description of a tool that appends. */
const APPEND_DESCRIPTION = /\bappend(s|ed|ing)?\b/i
/** The server's own description of a tool that replaces the note text. */
const OVERWRITE_DESCRIPTION = /\boverwrit(e|es|ing)\b/i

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
    // The vault has no conditional write, so a replace can overwrite an edit
    // made between the read and the write. It stays off unless the operator
    // accepts that risk explicitly.
    allowReplace: config.obsidianAllowReplace === true,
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
 * One client factory for everything that talks to the vault.
 *
 * The HTTPS-only rule used to live in `testConnection` alone, so the two writers
 * built their own clients and could send the key over cleartext. Refusing here
 * makes the rule a property of the connection, not of one caller's diligence.
 *
 * @param {ReturnType<typeof obsidianSettings>} settings
 * @param {Record<string, unknown>} [extra]
 */
export function createVaultClient(settings, extra = {}) {
  assertRemoteUrl(settings.url)
  return createMcpClient({
    url: settings.url,
    label: 'Obsidian',
    timeoutMs: Math.max(settings.timeoutMs, 5000),
    headers: authHeaders(settings),
    secrets: settings.key ? [settings.key] : [],
    ...extra,
  })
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
    const description = typeof tool?.description === 'string' ? tool.description : ''
    const schema = tool?.inputSchema
    const properties = schema !== null && typeof schema === 'object' && typeof schema.properties === 'object' && schema.properties !== null
      ? Object.keys(schema.properties)
      : []
    if (properties.length === 0) {
      rows.push({ name, description, append: false, read: false, reason: 'no input schema' })
      continue
    }
    const pathParam = properties.find((key) => PATH_PARAM.test(key)) ?? null
    const contentParam = properties.find((key) => CONTENT_PARAM.test(key)) ?? null
    const canAppend = pathParam !== null && contentParam !== null && APPEND_NAME.test(name)
    const canRead = pathParam !== null && READ_NAME.test(name)
    rows.push({ name, description, append: canAppend, read: canRead, pathParam, contentParam })
    // A tool whose name promises an append is the better reported choice: a
    // generic write tool that merely mentions "append" in its schema may still
    // replace the note, and the connection report should not recommend it.
    if (canAppend && (append === null || (STRICT_APPEND_NAME.test(name) && append.strict !== true))) {
      append = { tool: name, pathParam, contentParam, strict: STRICT_APPEND_NAME.test(name) }
    }
    if (read === null && canRead) read = { tool: name, pathParam }
  }
  return { append, read, rows }
}

/**
 * The note text inside a vault read result.
 *
 * A vault answers a read in its own shape. The tested server returns a JSON
 * document whose `content` field is the markdown, so treating the whole answer as
 * the note would make every block invisible: nothing could be imported, every
 * local block would look unmirrored and be appended again, and a replace-mode
 * write would put the JSON envelope into the note. The envelope is therefore
 * unwrapped before any block parsing, and a plain markdown answer is returned
 * unchanged.
 *
 * @param {unknown} text
 */
export function noteTextOf(text) {
  const raw = typeof text === 'string' ? text : String(text ?? '')
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return raw
  try {
    const parsed = JSON.parse(trimmed)
    if (parsed !== null && typeof parsed === 'object' && typeof parsed.content === 'string') return parsed.content
  } catch {
    // Not a JSON envelope: the answer is the note itself.
  }
  return raw
}

/**
 * The text parts of one MCP tool result, joined the way the client joins them.
 *
 * @param {unknown} result
 */
export function toolText(result) {
  if (typeof result === 'string') return result
  if (!Array.isArray(result?.content)) return ''
  return result.content
    .filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')
}

/**
 * The tested vault answers a missing note with exactly "File not found: <path>".
 * A first sync (or first mirror) treats that one answer as an empty note; every
 * other error is a failure, so a broken path or a bad key is never read as a
 * new note.
 *
 * @param {unknown} result
 */
export function isMissingNote(result) {
  if (!result || typeof result !== 'object' || result.isError !== true) return false
  return /^file not found\b/i.test(toolText(result).trim())
}

/**
 * How a note-writing tool treats the note it is given.
 *
 * `append` means the call adds text after whatever is already there; `replace`
 * means the call becomes the whole note. The server's own description wins over
 * the name, because a name is a hint and the description is what it promises to
 * do (`vault_write` = "Create or overwrite", `vault_append` = "Append content").
 *
 * @param {{ name?: string, description?: string }} [row]
 * @returns {'append' | 'replace'}
 */
export function writeMode(row) {
  const name = typeof row?.name === 'string' ? row.name : ''
  const description = typeof row?.description === 'string' ? row.description : ''
  if (OVERWRITE_DESCRIPTION.test(description)) return 'replace'
  if (STRICT_APPEND_NAME.test(name)) return 'append'
  if (APPEND_DESCRIPTION.test(description)) return 'append'
  return 'replace'
}

/**
 * Decide which exposed tool writes the vault note, and how.
 *
 * The operator's `obsidianAppendTool` is an exact tool name and is trusted when
 * the vault actually offers that name: a tool the operator picked is not
 * guesswork, so no name heuristic may veto it. Name heuristics run only when the
 * setting is empty (auto-detect), and then only for a tool whose name promises an
 * append. The write *mode* still comes from the tool's own description, so a
 * replace-only tool (for example `vault_write`) is never handed one block as if
 * it appended.
 *
 * @param {Array<{ name?: string, description?: string, append?: boolean, pathParam?: string|null, contentParam?: string|null }>} rows
 * @param {unknown} configuredName
 */
export function verifyAppendCapability(rows, configuredName) {
  const available = Array.isArray(rows) ? rows : []
  const configured = String(configuredName ?? '').trim()
  if (configured !== '') {
    const row = available.find((candidate) => candidate?.name === configured) ?? null
    if (row === null) return { ok: false, reason: 'not-offered', configured, row: null, mode: null }
    if (!row.pathParam || !row.contentParam) return { ok: false, reason: 'missing-params', configured, row, mode: null }
    return { ok: true, reason: null, configured, row, mode: writeMode(row) }
  }
  const auto = available.find(
    (row) => row.pathParam && row.contentParam && STRICT_APPEND_NAME.test(row.name) && !CREATE_NAME.test(row.name),
  )
  if (auto === undefined) return { ok: false, reason: 'no-append-tool', configured: '', row: null, mode: null }
  return { ok: true, reason: null, configured: '', row: auto, mode: writeMode(auto) }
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

/** The settings namespaces this plugin may have been registered under. */
export const SETTINGS_NAMESPACES = ['dsh-unreal-python-api', 'unreal-python-api']

/**
 * Read the mirror settings out of a settings `describe()` answer.
 *
 * Kept here rather than in the plugin entry point so a test can exercise the
 * row parsing without the Host packages. A missing row, a foreign shape or a
 * value of the wrong type falls back to the boot-time copy.
 *
 * @param {Array<{ ns?: string, value?: Record<string, unknown> }>} forms
 * @param {object} config
 */
/**
 * Read the gateway fields from the live settings row.
 *
 * The settings action writes the row and then applies the mutation policy to the
 * running hub, so turning mutations off does not wait for a host restart.
 *
 * @param {unknown} forms The `describe()` answer.
 * @param {Record<string, any>} config The boot copy, used when the row is absent.
 */
export function gatewaySettingsFromRow(forms, config) {
  const row = Array.isArray(forms) ? forms.find((form) => SETTINGS_NAMESPACES.includes(form?.ns)) : undefined
  const value = row?.value ?? {}
  return {
    mcpAllowMutations: typeof value.mcpAllowMutations === 'boolean' ? value.mcpAllowMutations : config.mcpAllowMutations === true,
    mcpTimeoutMs: Number.isFinite(value.mcpTimeoutMs) ? value.mcpTimeoutMs : config.mcpTimeoutMs,
  }
}

/**
 * Read the knowledge-layer fields from the live settings row.
 *
 * The card and the settings tool change the row after the host started; the
 * boot copy must only be the fallback.
 *
 * @param {unknown} forms The `describe()` answer.
 * @param {Record<string, any>} config The boot copy.
 */
export function knowledgeSettingsFromRow(forms, config) {
  const row = Array.isArray(forms) ? forms.find((form) => SETTINGS_NAMESPACES.includes(form?.ns)) : undefined
  const value = row?.value ?? {}
  return {
    knowledgeEnabled: typeof value.knowledgeEnabled === 'boolean' ? value.knowledgeEnabled : config.knowledgeEnabled,
    knowledgeDir: typeof value.knowledgeDir === 'string' ? value.knowledgeDir : config.knowledgeDir,
  }
}

export function mirrorSettingsFromRow(forms, config) {
  const row = Array.isArray(forms) ? forms.find((form) => SETTINGS_NAMESPACES.includes(form?.ns)) : undefined
  const value = row?.value ?? {}
  return {
    obsidianMirror: typeof value.obsidianMirror === 'string' ? value.obsidianMirror : config.obsidianMirror,
    obsidianAppendTool: typeof value.obsidianAppendTool === 'string' ? value.obsidianAppendTool : config.obsidianAppendTool,
    obsidianAllowReplace: typeof value.obsidianAllowReplace === 'boolean' ? value.obsidianAllowReplace : config.obsidianAllowReplace,
    ...(Number.isFinite(value.obsidianRetryMinutes) || Number.isFinite(config.obsidianRetryMinutes)
      ? {
          obsidianRetryMinutes: Number.isFinite(value.obsidianRetryMinutes)
            ? value.obsidianRetryMinutes
            : config.obsidianRetryMinutes,
        }
      : {}),
  }
}
