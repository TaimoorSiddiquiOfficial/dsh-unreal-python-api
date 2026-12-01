/**
 * One MCP client for every server this plugin talks to.
 *
 * The plugin owns no bridge of its own: Monolith already runs inside the Unreal
 * Editor, and a self-hosted Obsidian server runs wherever the user put it. Both
 * speak Model Context Protocol over HTTP, so the transport, the handshake, the
 * timeout and the error vocabulary live here once instead of twice.
 *
 * Two rules keep this module honest:
 * - every failure is a typed {@link McpError} that names the endpoint and never
 *   prints a credential;
 * - a rejected handshake is not cached, so an agent that starts before its
 *   server does not keep reporting "not reachable" after the server is up.
 *
 * @module
 */

/**
 * A failure that names its cause instead of surfacing a raw fetch error.
 */
export class McpError extends Error {
  /**
   * @param {'disconnected' | 'timeout' | 'aborted' | 'http' | 'rpc' | 'protocol' | 'config'} code
   * @param {string} message Human-readable explanation, including the endpoint.
   * @param {ErrorOptions} [options]
   */
  constructor(code, message, options) {
    super(message, options)
    this.name = 'McpError'
    this.code = code
  }
}

/**
 * Replace every occurrence of a secret with a marker.
 *
 * Errors travel into logs, tool results and chat, so a server that echoes the
 * credential back must not be able to print it.
 *
 * @param {string} text
 * @param {string[]} secrets
 */
export function redact(text, secrets) {
  let value = String(text)
  for (const secret of secrets) {
    if (typeof secret !== 'string' || secret.length < 6) continue
    value = value.split(secret).join('***')
  }
  return value
}

/**
 * Read one JSON-RPC message out of a reply body.
 *
 * The MCP transport may answer with a single JSON document or with a
 * server-sent-events stream (`event: message` / `data: {...}`), and the
 * Obsidian bridge chosen here uses the streamed form even for a plain call.
 * Both shapes must decode to the same message, otherwise a working server looks
 * broken.
 *
 * @param {string} text
 * @returns {any}
 */
export function decodeMessage(text) {
  const body = String(text ?? '').trim()
  if (body === '') throw new Error('an empty body is not JSON-RPC')
  if (body.startsWith('{') || body.startsWith('[')) return JSON.parse(body)

  const messages = []
  for (const line of body.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue
    const data = line.slice(5).trim()
    if (data === '') continue
    try {
      messages.push(JSON.parse(data))
    } catch {
      /* a non-JSON data line is not a reply; keep looking */
    }
  }
  if (messages.length === 0) throw new Error('no data: line carrying a JSON-RPC message')
  // A stream can carry notifications before the reply; the answer carries the id.
  return messages.find((message) => message && message.id !== undefined) ?? messages[0]
}

/**
 * Build a client for one MCP endpoint.
 *
 * @param {{
 *   url: string,
 *   label?: string,
 *   timeoutMs?: number,
 *   headers?: Record<string, string>,
 *   clientName?: string,
 *   clientVersion?: string,
 *   secrets?: string[],
 *   fetchImpl?: typeof fetch,
 * }} options
 */
export function createMcpClient(options) {
  const url = options.url
  const label = options.label ?? 'MCP server'
  const timeoutMs = options.timeoutMs ?? 8000
  const clientName = options.clientName ?? 'dsh-unreal-python-api'
  const clientVersion = options.clientVersion ?? '1.0.0'
  const secrets = (options.secrets ?? []).filter((secret) => typeof secret === 'string' && secret !== '')
  // Only inject fetch when a caller overrides it; the global stays the default.
  const doFetch = options.fetchImpl ?? ((...args) => fetch(...args))
  const baseHeaders = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    ...options.headers,
  }
  let nextId = 0
  let handshake = null
  /** Stateful servers issue a session id at initialize; later calls must echo it. */
  let sessionId = null

  /**
   * Send one JSON-RPC request.
   *
   * @param {string} method
   * @param {Record<string, unknown> | undefined} params
   * @param {{ signal?: AbortSignal | undefined, timeoutMs?: number | undefined }} [callOptions]
   */
  async function rpc(method, params, callOptions = {}) {
    const callTimeout = callOptions.timeoutMs ?? timeoutMs
    // A caller's signal must never remove the deadline: combine both, so a live
    // signal still has a deadline and a timeout still cancels the request.
    const deadline = AbortSignal.timeout(callTimeout)
    const combined = callOptions.signal === undefined ? deadline : AbortSignal.any([callOptions.signal, deadline])
    let response
    try {
      response = await doFetch(url, {
        method: 'POST',
        headers: sessionId === null ? baseHeaders : { ...baseHeaders, 'mcp-session-id': sessionId },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++nextId, method, params }),
        signal: combined,
      })
    } catch (error) {
      if (error?.name === 'TimeoutError') {
        throw new McpError('timeout', `${label} at ${url} did not answer within ${callTimeout} ms.`)
      }
      if (error?.name === 'AbortError') {
        throw new McpError('aborted', `the call to ${label} at ${url} was aborted by the caller.`, { cause: error })
      }
      const cause = error?.cause?.code ?? error?.code ?? error?.message ?? 'unknown error'
      throw new McpError('disconnected', `${label} is not reachable at ${url} (${redact(cause, secrets)}).`, { cause: error })
    }

    // A stateful server hands the session id out in a header; every later call
    // must present it or the server answers "Bad Request: Server not initialized".
    const issued = response.headers?.get?.('mcp-session-id')
    if (typeof issued === 'string' && issued !== '') sessionId = issued

    const text = await response.text()
    if (!response.ok) {
      throw new McpError(
        'http',
        `${label} at ${url} answered HTTP ${response.status}: ${redact(text.slice(0, 200), secrets)}`,
      )
    }
    if (text.trim() === '') {
      throw new McpError('protocol', `${label} at ${url} answered an empty body where JSON-RPC was expected.`)
    }

    let payload
    try {
      payload = decodeMessage(text)
    } catch {
      throw new McpError('protocol', `${label} at ${url} answered something that is not JSON-RPC: ${redact(text.slice(0, 160), secrets)}`)
    }
    if (payload.error) {
      const message = payload.error.message ?? 'no message'
      throw new McpError('rpc', `${label} reported ${payload.error.code}: ${redact(message, secrets)}`)
    }
    return payload.result
  }

  /**
   * Perform the MCP handshake once per client.
   *
   * A rejected handshake is NOT cached, so the next call retries.
   */
  function initialize() {
    handshake ??= (async () => {
      const result = await rpc('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: clientName, version: clientVersion },
      })
      // The transport is stateless; the notification is advisory.
      try {
        await doFetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...omitAccept(baseHeaders) },
          body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
          signal: AbortSignal.timeout(timeoutMs),
        })
      } catch {
        // A server that does not accept the notification still accepts calls.
      }
      return result
    })().catch((error) => {
      handshake = null
      throw error
    })
    return handshake
  }

  /**
   * Ask the server for its tool list.
   *
   * @param {{ signal?: AbortSignal | undefined }} [callOptions]
   */
  async function listTools(callOptions = {}) {
    await initialize()
    const result = await rpc('tools/list', {}, callOptions)
    return Array.isArray(result?.tools) ? result.tools : []
  }

  /**
   * Call one tool and return the raw MCP result.
   *
   * @param {string} name
   * @param {Record<string, unknown>} [args]
   * @param {{ signal?: AbortSignal | undefined }} [callOptions]
   */
  async function callToolResult(name, args = {}, callOptions = {}) {
    await initialize()
    return rpc('tools/call', { name, arguments: args }, callOptions)
  }

  /**
   * Flatten a tool result into its text.
   *
   * @param {unknown} result
   */
  function textOf(result) {
    const parts = Array.isArray(result?.content) ? result.content : []
    const texts = parts.filter((part) => part?.type === 'text' && typeof part.text === 'string').map((part) => part.text)
    return texts.join('\n')
  }

  return { url, label, rpc, initialize, listTools, callToolResult, textOf }
}

/**
 * Drop the streaming accept header from the advisory notification request.
 *
 * @param {Record<string, string>} headers
 */
function omitAccept(headers) {
  const copy = { ...headers }
  delete copy.accept
  return copy
}
