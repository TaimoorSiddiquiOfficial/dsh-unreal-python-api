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
    // Every non-empty configured secret is redacted, however short: a short key
    // echoed into an error is still a leak, and tool output is not a place to
    // gamble that it will not be. A key that garbles messages must be replaced,
    // not exempted.
    if (typeof secret !== 'string' || secret === '') continue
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
  // A username or password inside the URL is a credential the transport logs,
  // copies into error text and cannot rotate. Refuse it before the first fetch;
  // operators pass secrets in headers instead.
  let parsedUrl
  try {
    parsedUrl = new URL(url)
  } catch {
    throw new McpError('invalid-url', `the ${label} endpoint is not a valid URL: "${String(url)}".`)
  }
  if (parsedUrl.username !== '' || parsedUrl.password !== '') {
    throw new McpError('invalid-url', `the ${label} endpoint carries credentials in its URL; pass them in headers instead.`)
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new McpError('invalid-url', `the ${label} endpoint must use http or https, not "${parsedUrl.protocol}".`)
  }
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
    const requestId = ++nextId
    let response
    try {
      response = await doFetch(url, {
        method: 'POST',
        headers: sessionId === null ? baseHeaders : { ...baseHeaders, 'mcp-session-id': sessionId },
        body: JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }),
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
        isSessionInvalidText(text) ? 'session-invalid' : 'http',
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
      const text = `${label} reported ${payload.error.code}: ${redact(message, secrets)}`
      throw new McpError(isSessionInvalidText(message) ? 'session-invalid' : 'rpc', text)
    }
    // A desynchronised transport must not be mistaken for a successful call.
    if (payload.id !== undefined && payload.id !== requestId) {
      throw new McpError('protocol', `${label} at ${url} answered id ${JSON.stringify(payload.id)} for request ${requestId}.`)
    }
    return payload.result
  }

  /** Whether a server message says the session it was given is no longer usable. */
  function isSessionInvalidText(text) {
    return /not initialized|invalid session|session (?:expired|not found)|unknown session|session id/i.test(String(text))
  }

  /** Drop the cached handshake and session so the next call starts over. */
  function forgetSession() {
    sessionId = null
    handshake = null
  }

  /** Methods that are safe to repeat after a session is re-established. */
  const IDEMPOTENT = new Set(['initialize', 'tools/list', 'ping'])

  /**
   * Call a method, recovering once from a forgotten session.
   *
   * Only idempotent methods are replayed: a `tools/call` may already have run on
   * the server, so its failure is reported instead of repeated.
   */
  async function call(method, params, callOptions = {}) {
    await initialize()
    try {
      return await rpc(method, params, callOptions)
    } catch (error) {
      if (error?.code !== 'session-invalid') throw error
      forgetSession()
      if (!IDEMPOTENT.has(method)) throw error
      await initialize()
      return await rpc(method, params, callOptions)
    }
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
      // The notification is advisory, but a stateful server still checks it, so
      // it carries the same session id as every later call.
      try {
        await doFetch(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...omitAccept(baseHeaders),
            ...(sessionId === null ? {} : { 'mcp-session-id': sessionId }),
          },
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
    const result = await call('tools/list', {}, callOptions)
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
    try {
      return await rpc('tools/call', { name, arguments: args }, callOptions)
    } catch (error) {
      if (error?.code !== 'session-invalid') throw error
      // A tool call may already have run on the server, so it is never replayed.
      // The session is dropped, and the failure tells the caller what to do.
      forgetSession()
      throw new McpError(
        'session-expired',
        `${label} answered that the session is gone; the call was NOT repeated because it may already have run. Call again to start a new session.`,
      )
    }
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

  return { url, label, rpc, call, initialize, listTools, callToolResult, textOf, forgetSession }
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
