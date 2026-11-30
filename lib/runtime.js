/**
 * Runtime capability introspection.
 *
 * Documentation coverage answers "is this symbol documented for this engine
 * version"; this module answers a different question — "does the symbol exist in
 * the editor that is running right now". The two answers are never merged.
 *
 * The only editor work here is one fixed, self-contained probe script sent
 * through Monolith's `editor.run_python`. No caller text is ever executed: the
 * requested symbol names travel as JSON data inside the script's literal.
 */

import { MonolithError, PROBE_SCRIPT_MARKER } from './monolith.js'

/** First line of every probe script; the client refuses anything else. */
export const PROBE_MARKER = PROBE_SCRIPT_MARKER

/** Prefix of the single result line the probe prints. */
export const PROBE_RESULT_PREFIX = 'UPAPI_PROBE '

/** How many symbols one probe may resolve. */
export const MAX_PROBE_SYMBOLS = 25

/**
 * Build the fixed probe script.
 *
 * @param {{ symbols?: string[], includeToolsets?: boolean }} [request]
 * @returns {string}
 */
export function probeScript(request = {}) {
  // The script itself is bounded: probeRuntime already trims, and nothing else
  // may hand the editor an unbounded loop.
  const symbols = (Array.isArray(request.symbols) ? request.symbols : []).slice(0, MAX_PROBE_SYMBOLS)
  const payload = JSON.stringify({
    symbols,
    includeToolsets: request.includeToolsets === true,
  })
  return `${PROBE_MARKER}
import json
import sys
import unreal

request = json.loads(${JSON.stringify(payload)})
result = {
    'python': '.'.join(str(part) for part in sys.version_info[:3]),
    'attributes': len([name for name in dir(unreal) if not name.startswith('_')]),
    'symbols': [],
    'toolsets': {'count': None, 'names': [], 'truncated': 0, 'error': None},
}

for name in request['symbols']:
    entry = {'name': name, 'available': False, 'kind': None, 'problem': None}
    parts = [part for part in name.split('.') if part]
    node = unreal
    for index, part in enumerate(parts):
        if index == 0 and part == 'unreal':
            continue
        try:
            node = getattr(node, part)
        except Exception as error:
            entry['problem'] = type(error).__name__ + ': ' + str(error)
            break
    else:
        entry['available'] = True
    entry['kind'] = None if entry['problem'] else type(node).__name__
    result['symbols'].append(entry)

if request['includeToolsets']:
    try:
        schemas = json.loads(unreal.ToolsetRegistry.get_all_toolset_json_schemas())
        names = sorted(str(item.get('name', '')) for item in schemas if isinstance(item, dict))
        result['toolsets'] = {'count': len(names), 'names': names[:120], 'truncated': max(0, len(names) - 120), 'error': None}
    except Exception as error:
        result['toolsets'] = {'count': None, 'names': [], 'truncated': 0, 'error': type(error).__name__ + ': ' + str(error)}

print(${JSON.stringify(PROBE_RESULT_PREFIX)} + json.dumps(result))
`
}

/**
 * Read the probe's single result line out of a Monolith `run_python` payload.
 *
 * @param {unknown} payload
 * @returns {{ python: string | null, attributes: number | null, symbols: Array<{ name: string, available: boolean, kind: string | null, problem: string | null }>, toolsets: { count: number | null, names: string[], truncated: number, error: string | null } }}
 */
export function parseProbeResult(payload) {
  const output = Array.isArray(payload?.output) ? payload.output : []
  const lines = output
    .map((entry) => (typeof entry?.output === 'string' ? entry.output : ''))
    // Joined with a newline, not concatenated: two entries without a trailing
    // newline would otherwise fuse and hide the result line.
    .join('\n')
    .split(/\r?\n/)
  const line = lines.find((candidate) => candidate.startsWith(PROBE_RESULT_PREFIX))
  if (!line) {
    const detail = lines.filter(Boolean).slice(-2).join(' ').slice(0, 200)
    throw new MonolithError(
      'protocol',
      `the runtime probe returned no result line${detail ? ` (last output: ${detail})` : ''}.`,
    )
  }
  const parsed = JSON.parse(line.slice(PROBE_RESULT_PREFIX.length))
  // The editor side reports the toolset overflow as a count; the tool schema and
  // the renderer want a boolean, so the normalisation happens exactly here.
  const toolsets = parsed.toolsets && typeof parsed.toolsets === 'object' ? parsed.toolsets : {}
  return {
    python: typeof parsed.python === 'string' ? parsed.python : null,
    attributes: Number.isFinite(parsed.attributes) ? parsed.attributes : null,
    symbols: Array.isArray(parsed.symbols) ? parsed.symbols : [],
    toolsets: {
      count: Number.isFinite(toolsets.count) ? toolsets.count : null,
      names: Array.isArray(toolsets.names) ? toolsets.names.map((name) => String(name)) : [],
      truncated: Number(toolsets.truncated) > 0,
      error: typeof toolsets.error === 'string' ? toolsets.error : null,
    },
  }
}

/**
 * Run the probe against the running editor.
 *
 * @param {{ client: { runProbe: (script: string, options?: { signal?: AbortSignal }) => Promise<unknown> }, symbols?: string[], includeToolsets?: boolean, signal?: AbortSignal }} options
 */
export async function probeRuntime(options) {
  const symbols = (Array.isArray(options.symbols) ? options.symbols : [])
    .map((name) => String(name).trim())
    .filter(Boolean)
    .slice(0, MAX_PROBE_SYMBOLS)
  const script = probeScript({ symbols, includeToolsets: options.includeToolsets === true })
  const payload = await options.client.runProbe(script, options.signal ? { signal: options.signal } : {})
  const parsed = parseProbeResult(payload)
  return {
    ...parsed,
    requested: symbols.length,
    skipped: Math.max(0, (Array.isArray(options.symbols) ? options.symbols.length : 0) - symbols.length),
  }
}
