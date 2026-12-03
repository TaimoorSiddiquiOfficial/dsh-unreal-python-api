/**
 * Two Unreal MCP servers behind one plugin interface.
 *
 * The editor is controlled through two independent MCP endpoints, and until
 * 1.25.0 each was a separate DSH `mcp-client` row. This module moves both
 * connections inside the plugin so the agent gets the editor's tools from one
 * place, with one error vocabulary:
 *
 * - Monolith on `http://127.0.0.1:9316/mcp`, which serves one `_query` tool per namespace (the live count is whatever action "list" reports)
 *   (`blueprint_query`, `editor_query`, `monolith_discover`, ...).
 * - Epic's official ModelContextProtocol server, discovered from the open
 *   project's `EditorPerProjectUserSettings.ini` (`http://127.0.0.1:8000/mcp` is
 *   only the fallback),
 *   which advertises only three meta-tools: `list_toolsets`, `describe_toolset`
 *   and `call_tool`. The toolsets themselves never appear in `tools/list`.
 *
 * The transport, the handshake and the session recovery are the shared
 * `lib/mcp-client.js` implementation, so this file only maps server-specific
 * shapes and keeps the safety rules explicit:
 *
 * - A `tools/call` is never repeated after a lost session. The server may have
 *   run it before the session expired; the caller is told to retry instead.
 * - Every call passes the policy first: Monolith stays on the same read-only
 *   allowlist as `lib/monolith.js`, `editor_query.run_python` is never
 *   forwarded (Python goes through `unreal_python_execute` and its R0-R4
 *   ladder), and Epic calls must match the generated read allowlist unless
 *   `mcpAllowMutations` is explicitly enabled on the settings row.
 * - A tool result carrying `isError` is a failure, never empty data.
 */

import { createMcpClient, McpError } from './mcp-client.js'
import { assertEpicCall, assertEpicStartCommand, assertMonolithCall, assertToolResult } from './mcp-policy.js'

export const DEFAULT_MONOLITH_URL = 'http://127.0.0.1:9316/mcp'
export const DEFAULT_EPIC_URL = 'http://127.0.0.1:8000/mcp'

/** The endpoint names the tools accept, mapped to their display label. */
export const MCP_SERVERS = Object.freeze({
  monolith: 'Monolith (editor automation; one _query tool per namespace)',
  epic: 'Epic official ModelContextProtocol (3 meta-tools; action "list" reads the toolsets live)',
})

/**
 * Build the hub for both endpoints.
 *
 * @param {{
 *   monolithUrl?: string,
 *   epicUrl?: string,
 *   timeoutMs?: number,
 *   allowMutations?: boolean,
 *   fetchImpl?: typeof fetch,
 *   clientVersion?: string,
 * }} [options]
 */
export function createMcpHub(options = {}) {
  const timeoutMs = options.timeoutMs ?? 60000
  const limits = { timeoutMs }
  const clientOptions = {
    timeoutMs,
    clientName: 'dsh-unreal-python-api',
    clientVersion: options.clientVersion ?? '1.25.0',
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  }

  /** One lazy client per server, so an unused endpoint never opens a session. */
  const clients = {
    monolith: null,
    epic: null,
  }

  /**
   * The Epic endpoint can move: editors pick a port, and a machine may run the
   * server somewhere other than 8000. Until the Epic client is used the hub
   * accepts the discovered URL; after a session exists it refuses to silently
   * redirect, because the running session belongs to the old endpoint.
   */
  let epicUrl = options.epicUrl ?? DEFAULT_EPIC_URL
  let epicSource = options.epicUrl === undefined ? 'default' : 'configured'
  // Locked only once the endpoint has actually answered: creating a client is
  // not a session, so a discovered URL may still replace an unused default.
  let epicLocked = false
  // Re-read on every call, so revoking mutations does not need a restart.
  let allowMutations = options.allowMutations === true

  /**
   * Return the client for one server, creating it on first use.
   *
   * @param {string} server
   */
  function clientFor(server) {
    if (!Object.hasOwn(MCP_SERVERS, server)) {
      throw new McpError('unknown-server', `unknown MCP server "${server}"; use one of: ${Object.keys(MCP_SERVERS).join(', ')}.`)
    }
    if (clients[server] !== null) return clients[server]
    clients[server] =
      server === 'monolith'
        ? createMcpClient({ ...clientOptions, url: options.monolithUrl ?? DEFAULT_MONOLITH_URL, label: 'Monolith' })
        : createMcpClient({ ...clientOptions, url: epicUrl, label: 'Epic Unreal MCP' })
    return clients[server]
  }

  /**
   * Point the Epic client at a discovered endpoint before its first use.
   *
   * @param {string} url
   * @param {string} [source] Where the URL came from, for `status`.
   * @returns {boolean} true when the endpoint changed.
   */
  function setEpicUrl(url, source = 'discovered') {
    const wanted = String(url ?? '').trim()
    if (wanted === '') throw new McpError('arguments', 'setEpicUrl needs a URL.')
    if (wanted === epicUrl) {
      epicSource = source
      return false
    }
    if (epicLocked) {
      throw new McpError('epic-locked', `the Epic endpoint already answered at ${epicUrl}; restart the host before switching to ${wanted}.`)
    }
    // An unused client still holds the old URL, so drop it and let the next
    // call handshake at the new endpoint.
    if (clients.epic !== null) {
      clients.epic.forgetSession?.()
      clients.epic = null
    }
    epicUrl = wanted
    epicSource = source
    return true
  }

  /** One line per server; a dead endpoint is reported, not thrown. */
  async function status() {
    const rows = []
    for (const [server, label] of Object.entries(MCP_SERVERS)) {
      const client = clientFor(server)
      const row = {
        server,
        label,
        url: client.url,
        source: server === 'epic' ? epicSource : 'configured',
        reachable: false,
        tools: 0,
        note: '',
      }
      try {
        const tools = await client.listTools({ timeoutMs: Math.min(timeoutMs, 3000) })
        row.reachable = true
        if (server === 'epic') epicLocked = true
        row.tools = tools.length
        if (server === 'epic') {
          row.note = 'three meta-tools; the toolsets are listed by action "list"'
        } else {
          row.note = 'namespace tools; use action "list" for the names'
        }
      } catch (error) {
        row.note = describeError(error)
      }
      rows.push(row)
    }
    // The project the editor actually has open. This is what a caller compares
    // against its workspace before trusting an asset path; a failed read leaves
    // name null with a note instead of pretending the projects match.
    let project = null
    const monolith = rows.find((row) => row.server === 'monolith')
    if (monolith?.reachable === true) {
      try {
        const client = clientFor('monolith')
        // `monolith_status` is the one answer that names the open project
        // (`project_name`); `project_query get_stats` returns counts only.
        const result = await client.callToolResult('monolith_status', {}, { timeoutMs: Math.min(limits.timeoutMs, 4000) })
        // An isError answer is a failed read, not a project name. Throwing here
        // leaves name null with the server's own text in the note.
        assertToolResult(result, 'monolith_status', client.textOf)
        project = { name: projectNameFrom(client.textOf(result)), note: '' }
      } catch (error) {
        project = { name: null, note: describeError(error) }
      }
    }
    return { servers: rows, reachable: rows.some((row) => row.reachable), project }
  }

  /**
   * List what one server offers, without loading the toolsets themselves.
   *
   * @param {string} server
   */
  async function list(server) {
    const client = clientFor(server)
    if (server === 'monolith') {
      const tools = await client.listTools()
      return {
        server,
        url: client.url,
        kind: 'tools',
        count: tools.length,
        tools: tools.map((tool) => ({
          name: String(tool?.name ?? ''),
          description: String(tool?.description ?? '').split('\n')[0]?.slice(0, 200) ?? '',
        })),
        text: tools.map((tool) => `${tool?.name}: ${String(tool?.description ?? '').split('\n')[0] ?? ''}`).join('\n'),
      }
    }
    const result = await client.callToolResult('list_toolsets', {}, { timeoutMs: limits.timeoutMs })
    if (server === 'epic') epicLocked = true
    assertToolResult(result, 'list_toolsets', client.textOf)
    const text = client.textOf(result)
    // The server wraps a long description over indented continuation lines, and
    // some descriptions themselves contain "- " bullets. A real entry starts with
    // a single token (no spaces or quotes) followed by a colon.
    const toolsets = text
      .split(/\r?\n/)
      .map((line) => /^-\s*([^\s:"]+):\s*(.*)$/.exec(line.trim()))
      .filter((match) => match !== null)
      .map((match) => ({ name: match[1].trim(), description: match[2].trim() }))
    return { server, url: client.url, kind: 'toolsets', count: toolsets.length, toolsets, text }
  }

  /**
   * Describe one tool (Monolith) or toolset (Epic).
   *
   * @param {string} server
   * @param {string} name
   */
  async function describe(server, name) {
    const client = clientFor(server)
    const wanted = String(name ?? '').trim()
    if (wanted === '') throw new McpError('arguments', 'name is required for describe.')
    if (server === 'monolith') {
      const tools = await client.listTools()
      const tool = tools.find((entry) => entry?.name === wanted)
      if (tool === undefined) {
        throw new McpError('unknown-tool', `Monolith does not offer a tool named "${wanted}".`)
      }
      return { server, name: wanted, description: String(tool.description ?? ''), inputSchema: tool.inputSchema ?? null, text: String(tool.description ?? '') }
    }
    const result = await client.callToolResult('describe_toolset', { toolset_name: wanted }, { timeoutMs: limits.timeoutMs })
    epicLocked = true
    assertToolResult(result, 'describe_toolset', client.textOf)
    const text = client.textOf(result)
    return { server, name: wanted, text }
  }

  /**
   * Call one tool on one server.
   *
   * Epic's server exposes a single dispatcher, so its call takes the toolset and
   * the tool name and forwards the tool's own arguments. Monolith's tools take
   * their arguments directly.
   *
   * @param {string} server
   * @param {string} tool
   * @param {Record<string, unknown>} [args]
   * @param {{ toolset?: string, toolName?: string, signal?: AbortSignal }} [options]
   */
  async function call(server, tool, args = {}, options = {}) {
    const client = clientFor(server)
    if (server === 'monolith') {
      if (typeof tool !== 'string' || tool.trim() === '') throw new McpError('arguments', 'tool is required for monolith calls.')
      assertMonolithCall(tool, args, { allowMutations })
      const result = await client.callToolResult(tool, args, { timeoutMs: limits.timeoutMs, ...(options.signal === undefined ? {} : { signal: options.signal }) })
      assertToolResult(result, tool, client.textOf)
      return { server, tool, text: client.textOf(result), result }
    }
    const toolset = String(options.toolset ?? '').trim()
    const toolName = String(options.toolName ?? tool ?? '').trim()
    if (toolset === '') {
      throw new McpError('arguments', 'epic calls need toolset (the toolset name from action "list") and toolName.')
    }
    if (toolName === '') throw new McpError('arguments', 'toolName is required for epic calls.')
    // Epic's registry lists a tool as "<toolset>.<tool>", but call_tool resolves the
    // short name inside the given toolset. Accept the listed name as-is.
    const shortName = toolName.includes('.') ? toolName.slice(toolName.lastIndexOf('.') + 1) : toolName
    assertEpicCall(toolset, shortName, { allowMutations })
    epicLocked = true
    const result = await client.callToolResult(
      'call_tool',
      { toolset_name: toolset, tool_name: shortName, arguments: args },
      { timeoutMs: limits.timeoutMs, ...(options.signal === undefined ? {} : { signal: options.signal }) },
    )
    assertToolResult(result, `${toolset}.${shortName}`, client.textOf)
    return { server, toolset, tool: shortName, text: client.textOf(result), result }
  }

  /**
   * Start Epic's MCP server in the running editor through Monolith, then wait
   * until the endpoint answers. Only one fixed console command can be sent, and
   * a workspace project that does not match the open editor is refused.
   *
   * @param {{ port?: number, expectedProject?: string|null }} [options]
   */
  async function startEpic(options = {}) {
    const epicRow = (await status()).servers.find((row) => row.server === 'epic')
    if (epicRow?.reachable) return { started: false, reason: 'already-up', url: epicUrl, port: numberPortOf(epicUrl), tools: epicRow.tools }
    const port = Number.isInteger(options.port) ? options.port : numberPortOf(epicUrl)
    if (!Number.isInteger(port) || port < 10 || port > 65535) throw new McpError('arguments', 'start-epic needs a port between 10 and 65535.')
    const expected = typeof options.expectedProject === 'string' && options.expectedProject !== '' ? options.expectedProject : null
    if (expected !== null) {
      const current = await status()
      const actual = typeof current.project?.name === 'string' ? current.project.name : null
      if (actual !== null && actual.toLowerCase() !== expected.toLowerCase()) {
        throw new McpError('project-mismatch', `the editor has ${actual} open, the workspace is ${expected}; refusing to start its server.`)
      }
    }
    // Reading the status is not a mutation; only the console command is. The
    // opt-in is checked after the read-only refusals, so a mismatch is reported
    // as a mismatch instead of as a permission problem.
    if (!allowMutations) {
      throw new McpError('policy', 'start-epic sends a console command; enable mcpAllowMutations on the settings row first')
    }
    const command = assertEpicStartCommand(`ModelContextProtocol.StartServer ${port}`)
    const monolith = clientFor('monolith')
    const reply = await monolith.callToolResult('editor_query', { action: 'run_console_command', command }, { timeoutMs: limits.timeoutMs })
    assertToolResult(reply, 'editor_query.run_console_command', monolith.textOf)
    const deadline = Date.now() + 8_000
    let lastError = null
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 500))
      try {
        const tools = await clientFor('epic').listTools()
        return { started: true, reason: 'started', url: epicUrl, port, tools: tools.length, text: monolith.textOf(reply) }
      } catch (error) {
        lastError = error
      }
    }
    return {
      started: false,
      reason: 'not-confirmed',
      url: epicUrl,
      port,
      tools: 0,
      text: monolith.textOf(reply),
      note: `the console command was accepted, but ${epicUrl} did not answer within 8 s${lastError === null ? '' : `: ${describeError(lastError)}`}`,
    }
  }

  /**
   * Change the mutation policy without rebuilding the hub. The settings action
   * calls this after a write, so revoking mutations takes effect on the next
   * call rather than on the next host restart.
   *
   * @param {boolean} value
   * @returns {boolean} the policy now in force.
   */
  function setAllowMutations(value) {
    allowMutations = value === true
    return allowMutations
  }

  /**
   * Change the per-call transport deadline without rebuilding the hub.
   *
   * The settings action calls this after a write; the handshake keeps the
   * construction deadline, but list/describe/call use the current value.
   *
   * @param {number} value milliseconds.
   * @returns {number} the deadline now in force.
   */
  function setTimeoutMs(value) {
    const milliseconds = Number(value)
    if (Number.isFinite(milliseconds) && milliseconds >= 1 && milliseconds <= 110000) limits.timeoutMs = milliseconds
    return limits.timeoutMs
  }

  /** The port of a URL, or the default Epic port. */
function numberPortOf(url) {
  try {
    const parsed = Number(new URL(url).port)
    return Number.isInteger(parsed) && parsed > 0 ? parsed : 8000
  } catch {
    return 8000
  }
}

/** Drop cached sessions, so the next call handshakes again. */
  function forgetSessions() {
    for (const client of Object.values(clients)) client?.forgetSession?.()
  }

  return {
    status,
    list,
    describe,
    call,
    forgetSessions,
    setEpicUrl,
    startEpic,
    setAllowMutations,
    setTimeoutMs,
    get allowMutations() {
      return allowMutations
    },
    get epicUrl() {
      return epicUrl
    },
    urls: { monolith: options.monolithUrl ?? DEFAULT_MONOLITH_URL, get epic() { return epicUrl } },
  }
}

/**
 * Read a project name out of a status answer.
 *
 * The editor's payload shape is not guaranteed, so this accepts the known keys
 * and falls back to the first `.uproject` filename in the text. It never invents
 * a name: an unrecognised payload yields null.
 *
 * @param {string} text
 * @returns {string | null}
 */
function projectNameFrom(text) {
  const raw = String(text ?? '').trim()
  if (raw === '') return null
  try {
    const parsed = JSON.parse(raw)
    const candidate = parsed?.project ?? parsed?.project_name ?? parsed?.projectName ?? parsed?.name
    if (typeof candidate === 'string' && candidate.trim() !== '') {
      return candidate.replace(/\.uproject$/i, '').trim()
    }
  } catch {
    // Not JSON; fall through to the text patterns.
  }
  const uproject = /["']?([A-Za-z0-9_. -]+?)\.uproject["']?/i.exec(raw)
  if (uproject !== null) return uproject[1].trim()
  const keyed = /"(?:project|project_name|projectName|name)"\s*:\s*"([^"]+)"/i.exec(raw)
  return keyed === null ? null : keyed[1].replace(/\.uproject$/i, '').trim()
}

/**
 * One line for a failed endpoint; never leaks a stack or a URL query.
 *
 * @param {unknown} error
 */
function describeError(error) {
  if (error instanceof McpError) return error.message
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * The instruction block the agent receives through the plugin.
 *
 * Kept short on purpose: a long guide at the top of every call costs context,
 * and the per-server details are one `describe`/`list` away.
 */
export const MCP_INSTRUCTIONS = `Unreal MCP through this plugin (Monolith 9316 and Epic official on its discovered port, 8000 only as fallback).

Read first:
1. Run action "status". It reports both endpoints without failing when one is closed.
2. Run action "list" per server before calling anything.

Server rules:
- monolith: one _query tool per namespace (blueprint_query, editor_query, ...), plus the meta tools. Call the tool directly; arguments are the tool's own. Never call tools/list as a tool; the plugin does that for you.
- epic: three meta-tools only (list_toolsets, describe_toolset, call_tool). "list" returns the toolsets; a call needs toolset + tool + arguments. Toolsets are the editor's official registry (the live count is whatever action "list" reports), not separate MCP tools.
- ue-mcp and the stdio shims stay outside this gateway by operator decision (1.25.0). Do not claim they are embedded.

Safety (enforced in lib/mcp-policy.js):
- A tool call is never replayed after "session-expired"; retry it deliberately, because the editor may already have run it.
- The gateway is read-only by default. Monolith calls must be on the same read-only allowlist as the plugin's own client; Epic calls must match the generated read allowlist (exact toolset + tool pairs).
- editor_query.run_python is never forwarded. Python execution stays in unreal_python_execute, which enforces the R0-R4 ladder, confirmation and verification.
- Mutations need mcpAllowMutations enabled on the settings row; that is an explicit, visible opt-in. Even then, Python stays blocked and a saved asset must be read back in the editor; editor read-back is not proof of PIE presence.`
