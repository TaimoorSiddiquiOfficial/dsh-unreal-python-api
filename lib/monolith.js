/**
 * Monolith adapter: the smallest MCP client that can read from the editor.
 *
 * The plugin deliberately does not own an editor bridge. Monolith already runs
 * inside the Unreal Editor and speaks MCP over HTTP on port 9316, so this module
 * only performs the MCP handshake and forwards a tool call. Nothing here can
 * mutate a project on its own: read-only calls must pass `READ_ONLY_ACTIONS`,
 * and every transport problem becomes a typed error with the endpoint in it.
 *
 * @module
 */

import { createMcpClient, McpError } from './mcp-client.js'

/** The streamable-HTTP endpoint the Monolith plugin serves. */
export const DEFAULT_MONOLITH_URL = 'http://127.0.0.1:9316/mcp'

/**
 * First line of the only script this plugin ever lets the editor execute.
 *
 * `lib/runtime.js` builds that script; `runProbe` refuses anything else, so the
 * editor-side Python surface stays one fixed, reviewable probe.
 */
export const PROBE_SCRIPT_MARKER = '# dsh-unreal-python-api runtime probe'

export const EXEC_SCRIPT_MARKER = '# dsh-unreal-python-api execute script'

/** First line of the read-only asset-audit envelope (see `lib/audit.js`). */
export const AUDIT_SCRIPT_MARKER = '# dsh-unreal-python-api audit script'

/** Monolith tools this plugin may call at all. */
export const READ_ONLY_TOOLS = new Set([
  'monolith_status',
  'monolith_discover',
  'monolith_guide',
  'describe_query',
  'project_query',
  'source_query',
  'editor_query',
])

/**
 * Actions that only read state. A tool that is not listed here is either absent
 * from `READ_ONLY_TOOLS` or passed without an action on purpose.
 */
export const READ_ONLY_ACTIONS = new Set([
  'get_stats',
  'search',
  'find_by_type',
  'find_references',
  'get_asset_details',
  'get_saved_asset_state',
  'list_gameplay_tags',
  'search_gameplay_tags',
  'get_module_info',
  'get_class_hierarchy',
  'get_signature',
  'read_source',
  'read_file',
  'search_source',
  'get_include_path',
  'verify_symbols',
  'check_deprecations',
  'find_example_usage',
  'find_callers',
  'find_callees',
  'audit_module_dep_reality',
  'suggest_build_cs_deps',
  'get_viewport_info',
  'get_log_stats',
  'get_log_categories',
  'get_recent_logs',
  'search_logs',
  'tail_log',
  'get_build_status',
  'get_build_summary',
  'list_dirty_packages',
  'list_errored_blueprints',
  'get_module_status',
  'list_automation_tests',
  'get_stat_group_values',
  'inspect_material_pbr',
  'inspect_texture_channels',
  'get_mesh_info',
  'get_actor_info',
  'get_actor_properties',
  'get_level_actors',
])

/** A failure that names its cause instead of surfacing a raw fetch error. */
export class MonolithError extends Error {
  /**
   * @param {string} code One of `disconnected`, `timeout`, `http`, `rpc`, `not-read-only`, `protocol`.
   * @param {string} message Human-readable explanation, including the endpoint.
   * @param {ErrorOptions} [options]
   */
  constructor(code, message, options) {
    super(message, options)
    this.name = 'MonolithError'
    this.code = code
  }
}

/**
 * Build a client for one Monolith endpoint.
 *
 * @param {{ url?: string, timeoutMs?: number, clientName?: string, telemetry?: { bump?: Function, fail?: Function } }} [options]
 */
export function createMonolithClient(options = {}) {
  const url = options.url ?? DEFAULT_MONOLITH_URL
  const timeoutMs = options.timeoutMs ?? 8000
  const clientName = options.clientName ?? 'dsh-unreal-python-api'
  // Optional counters; a missing telemetry object must never change behaviour.
  const count = (name) => { try { options.telemetry?.bump?.(name) } catch { /* counters never throw */ } }
  const failWith = (what, detail) => { try { options.telemetry?.fail?.(what, detail) } catch { /* same */ } }
  // The transport, the handshake and the error vocabulary live in lib/mcp-client.js
  // and are shared with the Obsidian connection, so this module only adds what is
  // specific to the editor: read-only policy and the three fixed Python envelopes.
  const channel = createMcpClient({
    url,
    label: 'Monolith',
    timeoutMs,
    clientName,
    clientVersion: '1.0.0',
  })

  /**
   * Translate the shared client's failures into this module's error type.
   *
   * `MonolithError` stays the public contract (its `code` values are relied on by
   * the tools), so a shared `McpError` is converted here and never leaked.
   *
   * @param {unknown} error
   */
  function asMonolithError(error) {
    if (error instanceof McpError) return new MonolithError(error.code, error.message, { cause: error })
    return error
  }

  /**
   * @param {string} method
   * @param {Record<string, unknown> | undefined} params
   * @param {{ signal?: AbortSignal | undefined, timeoutMs?: number | undefined }} [callOptions]
   */
  async function rpc(method, params, callOptions = {}) {
    try {
      // Both halves travel: the caller's cancellation and its deadline. A long
      // envelope (audit page, execution) may take longer than the quick-call
      // default, and the shared client already refuses to run without a deadline.
      const result = await channel.rpc(method, params, { signal: callOptions.signal, timeoutMs: callOptions.timeoutMs })
      count('mcp.rpc')
      return result
    } catch (error) {
      const converted = asMonolithError(error)
      if (converted?.code === 'timeout') {
        count('mcp.timeout')
        failWith('mcp.timeout', { method })
      } else if (converted?.code === 'session-expired') {
        count('mcp.session_expired')
        failWith('mcp.session_expired', { method })
      }
      throw converted
    }
  }

  /**
   * Perform the MCP handshake once per client.
   *
   * A rejected handshake is NOT cached: an agent that starts before the editor
   * would otherwise keep reporting "not reachable" forever, even after the
   * editor comes up. The shared client clears the slot on failure.
   */
  async function initialize() {
    try {
      return await channel.initialize()
    } catch (error) {
      throw asMonolithError(error)
    }
  }

  /**
   * Call one Monolith tool and parse its JSON payload.
   *
   * @param {string} name
   * @param {Record<string, unknown>} [args]
   * @param {{ signal?: AbortSignal }} [options]
   */
  async function callTool(name, args = {}, callOptions = {}) {
    await initialize()
    const result = await rpc('tools/call', { name, arguments: args }, callOptions)
    const text = result?.content?.find?.((part) => part.type === 'text')?.text ?? ''
    if (!text) {
      throw new MonolithError('protocol', `Monolith tool ${name} returned no text content.`)
    }
    try {
      return JSON.parse(text)
    } catch {
      return { text }
    }
  }

  /**
   * Call a tool only when it, and its action, are known read-only.
   *
   * @param {string} name
   * @param {Record<string, unknown>} [args]
   * @param {{ signal?: AbortSignal }} [options]
   */
  async function callReadOnly(name, args = {}, callOptions = {}) {
    if (!READ_ONLY_TOOLS.has(name)) {
      throw new MonolithError('not-read-only', `${name} is not on the read-only allowlist of this plugin.`)
    }
    if (args.action !== undefined && typeof args.action !== 'string') {
      throw new MonolithError('not-read-only', `${name}.action must be a string from the read-only allowlist.`)
    }
    const action = typeof args.action === 'string' ? args.action : undefined
    if (name === 'editor_query' && action === undefined) {
      // Fail closed: an editor call without a named action cannot be proven read-only.
      throw new MonolithError('not-read-only', 'editor_query needs an action from the read-only allowlist.')
    }
    if (action !== undefined && !READ_ONLY_ACTIONS.has(action)) {
      throw new MonolithError(
        'not-read-only',
        `${name}.${action} is not on the read-only allowlist of this plugin; this slice never mutates a project.`,
      )
    }
    return callTool(name, args, callOptions)
  }

  /** Read the server's own status payload. */
  async function status() {
    return callReadOnly('monolith_status')
  }

  /**
   * Run this plugin's own fixed probe script.
   *
   * `editor.run_python` stays off the read-only allowlist because it would let a
   * caller run arbitrary code. This method is its only caller, and it refuses any
   * script that does not start with `PROBE_SCRIPT_MARKER`: the probe carries the
   * requested symbol names as JSON data, never as code.
   *
   * @param {string} script
   * @param {{ signal?: AbortSignal }} [options]
   */
  async function runProbe(script, callOptions = {}) {
    if (typeof script !== 'string' || !script.startsWith(PROBE_SCRIPT_MARKER)) {
      throw new MonolithError(
        'not-read-only',
        "runProbe accepts only this plugin's fixed runtime probe script.",
      )
    }
    return callTool(
      'editor_query',
      {
        action: 'run_python',
        params: { command: script, mode: 'execute_file', unattended: true, clean_globals: true },
      },
      callOptions,
    )
  }

  /**
   * Run the execution envelope this plugin builds for the risk ladder.
   *
   * Same shape as `runProbe`: `editor.run_python` is not on the read-only
   * allowlist, so this method is its second and last caller, and it refuses any
   * script that does not start with `EXEC_SCRIPT_MARKER`. The caller's code
   * travels inside a JSON literal that the envelope parses, never as the
   * envelope itself.
   *
   * @param {string} script
   * @param {{ signal?: AbortSignal }} [options]
   */
  async function runScript(script, callOptions = {}) {
    if (typeof script !== 'string' || !script.startsWith(EXEC_SCRIPT_MARKER)) {
      throw new MonolithError(
        'not-read-only',
        "runScript accepts only this plugin's fixed execution envelope.",
      )
    }
    return callTool(
      'editor_query',
      {
        action: 'run_python',
        // clean_globals stays off: the envelope already runs in its own namespace
        // and drops it before returning, and clearing the shared global namespace
        // also destroys state other editor plugins put there.
        params: { command: script, mode: 'execute_file', unattended: true, clean_globals: false },
      },
      callOptions,
    )
  }

  /**
   * Run the read-only asset-audit envelope.
   *
   * Same shape as `runScript`: `editor.run_python` is not on the read-only
   * allowlist, so this method is its third and last caller, and it refuses any
   * script that does not start with `AUDIT_SCRIPT_MARKER`. The audit never
   * loads, saves, deletes or renames anything; it only asks the Asset Registry.
   *
   * @param {string} script
   * @param {{ signal?: AbortSignal }} [callOptions]
   */
  async function runAudit(script, callOptions = {}) {
    if (typeof script !== 'string' || !script.startsWith(AUDIT_SCRIPT_MARKER)) {
      throw new MonolithError(
        'not-read-only',
        "runAudit accepts only this plugin's fixed audit envelope.",
      )
    }
    return callTool(
      'editor_query',
      {
        action: 'run_python',
        params: { command: script, mode: 'execute_file', unattended: true, clean_globals: false },
      },
      callOptions,
    )
  }

  return { url, initialize, callTool, callReadOnly, status, runProbe, runScript, runAudit }
}

/**
 * Turn a Monolith engine string such as `++UE5+Release-5.8-CL-58902052` into `5.8`.
 *
 * @param {unknown} value
 * @returns {string | null}
 */
export function engineVersionFromBuildString(value) {
  if (typeof value !== 'string') return null
  const match = /(\d+)\.(\d+)/.exec(value)
  return match ? `${match[1]}.${match[2]}` : null
}
