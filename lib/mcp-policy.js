/**
 * The gateway's safety policy.
 *
 * The generic MCP caller must not become a second, less restricted route to the
 * capabilities the rest of this plugin protects. Two rules hold regardless of
 * configuration:
 *
 * - `editor_query.run_python` is never forwarded. Python goes through
 *   `unreal_python_execute`, which enforces the R0-R4 ladder, confirmation and
 *   verification.
 * - Monolith calls stay on the same read-only allowlist that
 *   `lib/monolith.js` already enforces (`READ_ONLY_TOOL_ACTIONS`, per tool).
 *   Mutations are refused unless `mcpAllowMutations` is explicitly enabled on
 *   this plugin's settings row.
 *
 * Epic's registry has no read-only metadata, so a call must first pass a
 * mutation-verb pre-filter and then match an exact `(toolset, tool)` pair from
 * the allowlist generated from the running editor
 * (`lib/epic-read-tools.generated.js`, refresh with
 * `node Scripts/epic-read-surface.mjs --write`). Unknown toolsets and unlisted
 * read names are refused; `mcpAllowMutations` is the only way past the filter,
 * and it fails closed on unknown verbs.
 */

import { McpError } from './mcp-client.js'
import { READ_ONLY_TOOL_ACTIONS, READ_ONLY_TOOLS } from './monolith.js'

/** Exact (toolset, tool) read pairs generated from the running editor. */
import { EPIC_READ_TOOLS } from './epic-read-tools.generated.js'

/**
 * Mutation verbs anywhere in an Epic tool name. Checked before the read
 * allowlist, so `GetOrCreate...` and `ListAndDelete...` are refused.
 */
const EPIC_MUTATION_VERB =
  /(create|add|set|delete|remove|update|upsert|install|uninstall|execute|run|apply|import|export|save|open|close|move|copy|duplicate|rename|write|patch|modify|enable|disable|start|stop|build|compile|generate|assign|attach|detach|spawn|destroy|edit|insert|clear|reset|restore|merge|split|toggle|register|unregister|signin|signout|submit|purchase|buy|sell|overwrite|replace|discard|bake|reload|validate)/i

/** The last segment of a qualified Epic tool name (`Toolset.Tool` -> `Tool`). */
export function epicLeafName(tool) {
  const value = String(tool ?? '')
  return value.includes('.') ? value.slice(value.lastIndexOf('.') + 1) : value
}

/** One refusal shape for every policy failure. */
function refuse(message) {
  return new McpError('refused', message)
}

/**
 * The one console command the gateway may send to the editor: starting Epic's
 * own MCP server. It takes one integer port and nothing else, so a caller cannot
 * smuggle in a different command. This is a shape guard only: the port range is
 * validated at the caller (`lib/mcp-hub.js` `startEpic` refuses `< 10` or
 * `> 65535` before this runs), so `\d{2,5}` here cannot admit an out-of-range
 * port in practice.
 */
export const EPIC_START_COMMAND = /^ModelContextProtocol\.StartServer \d{2,5}$/

/** Refuse anything that is not exactly that one command. */
export function assertEpicStartCommand(command) {
  const text = String(command ?? '').trim()
  if (!EPIC_START_COMMAND.test(text)) {
    throw refuse(`only ModelContextProtocol.StartServer <port> may be sent to the editor through the gateway, not "${text}".`)
  }
  return text
}

/**
 * Fail closed unless a Monolith call is on the read-only allowlist, unless
 * mutations were explicitly enabled. `editor_query.run_python` is refused even
 * then.
 *
 * @param {string} tool
 * @param {Record<string, unknown>} [args]
 * @param {{ allowMutations?: boolean }} [options]
 */
const ALWAYS_REFUSED = new Set(['run_python', 'run_console_command'])

export function assertMonolithCall(tool, args = {}, options = {}) {
  const name = String(tool ?? '').trim()
  const rawAction = args?.action
  // Normalise before any comparison: " RUN_PYTHON " must not slip past a
  // case-sensitive deny.
  const action = typeof rawAction === 'string' ? rawAction.trim().toLowerCase() : rawAction
  if (name === 'editor_query' && typeof action === 'string' && ALWAYS_REFUSED.has(action)) {
    throw refuse(
      action === 'run_python'
        ? 'editor_query.run_python is not available through the gateway; use unreal_python_execute, which enforces the R0-R4 risk ladder.'
        : 'editor_query.run_console_command is not available through the gateway: a console command is arbitrary code. Use a typed editor action, or run it from the editor.',
    )
  }
  if (options.allowMutations === true) return
  if (!READ_ONLY_TOOLS.has(name)) {
    throw refuse(`${name} is not on the plugin's read-only allowlist; enable mcpAllowMutations to permit editor mutations.`)
  }
  if (action !== undefined && typeof action !== 'string') {
    throw refuse(`${name}.action must be a string from the read-only allowlist.`)
  }
  if (name === 'editor_query' && action === undefined) {
    throw refuse('editor_query needs an action from the read-only allowlist, so a call can be proven read-only.')
  }
  const perTool = READ_ONLY_TOOL_ACTIONS[name]
  // Every allowlisted tool that takes an action owns an explicit set. The
  // remaining tools (status, discover, guide) take no action at all, so an
  // undefined action is the only thing admitted for them; the old flat set was
  // a cross-tool superset that accepted, for example, a mesh read on
  // project_query.
  const allowed = perTool ? perTool.has(action) : action === undefined
  if (!allowed) {
    throw refuse(`${name}.${action} is not on the plugin's read-only allowlist; enable mcpAllowMutations to permit it.`)
  }
}

/**
 * Fail closed unless an Epic call looks read-only, unless mutations were
 * explicitly enabled.
 *
 * @param {string} toolset
 * @param {string} tool
 * @param {{ allowMutations?: boolean }} [options]
 */
export function assertEpicCall(toolset, tool, options = {}) {
  const set = String(toolset ?? '').trim()
  const leaf = epicLeafName(tool)
  if (set === '' || leaf === '') {
    throw new McpError('arguments', 'epic calls need toolset and tool.')
  }
  if (options.allowMutations === true) return
  if (EPIC_MUTATION_VERB.test(leaf)) {
    throw refuse(
      `${set}.${leaf} looks mutating and is refused by default; enable mcpAllowMutations to permit Epic mutations.`,
    )
  }
  const listed = EPIC_READ_TOOLS[set]
  if (!listed) {
    throw refuse(
      `${set} is not a toolset on the generated Epic read surface; list the toolsets and regenerate ` +
        'the surface, or enable mcpAllowMutations to leave the gateway unfiltered.',
    )
  }
  if (!listed.includes(leaf)) {
    throw refuse(
      `${set}.${leaf} is not on the generated Epic read allowlist; re-run Scripts/epic-read-surface.mjs ` +
        'if the editor gained it, or enable mcpAllowMutations to permit it.',
    )
  }
}

/** A tool call that reported `isError:true` is a failure, not empty data. */
export function assertToolResult(result, label, textOf) {
  if (result?.isError === true) {
    const detail = typeof textOf === 'function' ? textOf(result) : ''
    throw new McpError('tool-error', `${label} failed: ${detail === '' ? 'the server reported isError' : detail}`)
  }
  return result
}
