/**
 * Unreal Engine Python API context for agents.
 *
 * Publishes the documented Unreal Python 5.8 surface as four tools — list,
 * search, syntax, and tool builder — backed by the symbol inventory Epic
 * publishes beside the Python API documentation. Nothing here guesses at an
 * API: a symbol that is not in the inventory is reported as unresolved.
 *
 * @module dsh-unreal-python-api
 */

import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  DEFAULT_DOC_BASE_URL,
  friendlyKind,
  listChildren,
  loadInventory,
  pageUrl,
  resolveCacheDir,
  searchSymbols,
  summarize,
} from './lib/inventory.js'
import { readSymbolDoc } from './lib/docs.js'
import { DEFAULT_REGISTRY_IMPORT, buildToolset } from './lib/builder.js'
import {
  DEFAULT_PROJECT_MARKERS,
  DEFAULT_SCOPE,
  createScopeGate,
  describeScope,
  resolveScope,
} from './lib/scope.js'

export const name = 'unreal-python-api'

export const inject = ['tools', 'systemPrompt', 'workingDirectory']

export const Config = z.object({
  docBaseUrl: z.string().default(DEFAULT_DOC_BASE_URL),
  cacheDir: z.string().default(''),
  refreshHours: z.number().default(24),
  maxResults: z.number().default(30),
  fetchTimeoutMs: z.number().default(30_000),
  promptSection: z.boolean().default(true),
  scope: z.string().default(DEFAULT_SCOPE),
  workspaces: z.array(z.string()).default([]),
  projectMarkers: z.array(z.string()).default(DEFAULT_PROJECT_MARKERS),
  exclude: z.array(z.string()).default([]),
})

/** Largest row count any tool returns, whatever a caller asks for. */
const ROW_CEILING = 200

/**
 * Resolve a requested row cap.
 * @param {number | undefined} requested Caller value.
 * @param {number} fallback Configured default.
 * @returns {number} Effective row cap.
 */
function clampLimit(requested, fallback) {
  if (requested === undefined || requested === null) return fallback
  const value = Math.floor(Number(requested))
  if (!Number.isFinite(value) || value < 1) throw new Error('limit must be a positive number')
  return Math.min(value, ROW_CEILING)
}

/**
 * Translate the single-tool shortcut (`tool_name` and friends) into the `tools`
 * array `buildToolset` takes.
 * @param {object} args Validated tool arguments.
 * @returns {object[]} One tool description, or an empty list when neither form was used.
 */
function singleTool(args) {
  if (args.tool_name === undefined) return []
  if (typeof args.tool_description !== 'string' || args.tool_description.trim() === '') {
    throw new Error('tool_description is required when tool_name is set')
  }
  return [
    {
      name: args.tool_name,
      description: args.tool_description,
      parameters: args.tool_parameters,
      returns: args.tool_returns,
      symbols: args.tool_symbols,
    },
  ]
}

/** Build a fresh symbol-row schema. @returns {object} Row schema. */
function rowSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      name: { type: 'string', required: true },
      kind: { type: 'string', required: true },
      url: { type: 'string', required: true },
    },
  }
}

/** Build a fresh kind-count schema. @returns {object} Count schema. */
function countSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      kind: { type: 'string', required: true },
      count: { type: 'number', required: true },
    },
  }
}

/**
 * Render symbol rows as compact lines.
 * @param {string} header First line.
 * @param {Array<{name: string, kind: string, url: string}>} rows Symbol rows.
 * @param {string} [footer] Closing line.
 * @returns {string} Rendered text.
 */
function renderRows(header, rows, footer) {
  const lines = [header]
  for (const row of rows) lines.push(`  ${row.name}  [${row.kind}]  ${row.url}`)
  if (footer) lines.push(footer)
  return lines.join('\n')
}

/**
 * Register the Unreal Python API tools.
 * @param {object} ctx Plugin context.
 * @param {object} config Resolved plugin configuration.
 * @returns {void}
 */
export function apply(ctx, config) {
  const docBaseUrl = String(config.docBaseUrl ?? DEFAULT_DOC_BASE_URL)
  if (!/^https?:\/\//.test(docBaseUrl)) throw new Error('docBaseUrl must be an http(s) URL')
  const cacheDir = resolveCacheDir(config.cacheDir)
  const maxResults = config.maxResults
  const fetchTimeoutMs = config.fetchTimeoutMs
  const refreshHours = config.refreshHours
  if (!Number.isFinite(maxResults) || maxResults < 1) throw new Error('maxResults must be a positive number')
  if (!Number.isFinite(fetchTimeoutMs) || fetchTimeoutMs < 1_000) throw new Error('fetchTimeoutMs must be at least 1000')
  if (!Number.isFinite(refreshHours) || refreshHours < 0) throw new Error('refreshHours must not be negative')

  const scope = resolveScope({
    scope: config.scope,
    workspaces: config.workspaces,
    projectMarkers: config.projectMarkers,
    exclude: config.exclude,
  })
  const gate = createScopeGate({
    resolved: scope,
    directoryOf: (agent) => {
      try {
        return ctx.workingDirectory.get(agent.session)
      } catch {
        return undefined
      }
    },
  })
  // Two tiers: the general lookup tools are offered in every workspace, the
  // development tools (scaffold generation) only inside the configured scope.
  // A condition must never fail step preparation, so the default scope attaches
  // none and the general tier never carries one.
  const registerGeneral = (definition) => ctx.tools.register(definition)
  const registerDevelopment =
    scope.scope === 'anywhere'
      ? registerGeneral
      : (definition) => ctx.tools.register(definition, { when: (context) => gate.admits(context.agent) })

  let loaded = null
  /**
   * Load the inventory once per process, re-reading it when a caller asks to refresh.
   * @param {boolean} refresh Force a download.
   * @returns {Promise<object>} Loaded inventory.
   */
  function inventory(refresh) {
    if (refresh === true) loaded = null
    if (loaded === null) {
      loaded = loadInventory({
        docBaseUrl,
        cacheDir,
        refreshHours: refresh === true ? 0 : refreshHours,
        timeoutMs: fetchTimeoutMs,
      }).catch((error) => {
        loaded = null
        throw error
      })
    }
    return loaded
  }

  registerGeneral(defineTool({
    name: 'unreal_python_tools_list',
    description: 'List Unreal Engine Python API symbols. Without a parent it reports how many symbols the published documentation holds and their kinds; with a parent such as unreal.Actor it lists that namespace or class direct members.',
    parameters: {
      parent: { type: 'string', description: 'Dotted symbol whose direct members to list, for example unreal.EditorAssetLibrary.' },
      kind: { type: 'string', description: 'Restrict rows to class, method, property, attribute, function, doc, or label.' },
      limit: { type: 'number', description: 'Row cap; defaults to the configured result limit.' },
      refresh: { type: 'boolean', description: 'Download the symbol inventory again instead of using the cached copy.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          apiVersion: { type: 'string', required: true },
          source: { type: 'string', required: true },
          total: { type: 'number', required: true },
          shown: { type: 'number', required: true },
          truncated: { type: 'boolean', required: true },
          counts: { type: 'array', required: true, items: countSchema() },
          rows: { type: 'array', required: true, items: rowSchema() },
          parent: { type: 'string' },
          hint: { type: 'string' },
        },
      },
      render: (_args, value) => {
        const counts = value.counts.map((entry) => `${entry.kind} ${entry.count}`).join(', ')
        const header = `Unreal Python ${value.apiVersion} API: ${value.total} symbols, inventory from ${value.source}\nkinds: ${counts}`
        if (value.rows.length === 0) return [{ type: 'text', text: `${header}\n${value.hint ?? ''}`.trim() }]
        const footer = `${value.shown} of ${value.total} direct members of ${value.parent}${value.truncated ? ' (truncated)' : ''}`
        return [{ type: 'text', text: renderRows(header, value.rows, footer) }]
      },
    },
    timeoutMs: fetchTimeoutMs + 5_000,
    async execute(args) {
      const limit = clampLimit(args.limit, maxResults)
      const current = await inventory(args.refresh === true)
      const counts = summarize(current.inventory)
      const parent = args.parent === undefined ? '' : String(args.parent).trim()
      if (parent === '') {
        return {
          apiVersion: current.version,
          source: current.source,
          total: current.inventory.names.length,
          shown: 0,
          truncated: false,
          counts,
          rows: [],
          hint: "Pass parent (for example unreal.EditorAssetLibrary or unreal.Actor) to list direct members; use unreal_python_search to find symbols by name.",
        }
      }
      const listing = listChildren(current.inventory, { parent, kind: args.kind, limit })
      return {
        apiVersion: current.version,
        source: current.source,
        total: listing.total,
        shown: listing.rows.length,
        truncated: listing.truncated,
        counts: listing.counts,
        rows: listing.rows,
        parent,
      }
    },
  }))

  registerGeneral(defineTool({
    name: 'unreal_python_search',
    description: 'Search Unreal Python API symbol names. Ranks an exact name first, then a member name that starts with the query, then any containing name, and returns each match with its documentation URL.',
    parameters: {
      query: { type: 'string', required: true, description: 'Symbol text to find, for example save_asset or unreal.Actor.' },
      kind: { type: 'string', description: 'Restrict matches to class, method, property, attribute, function, doc, or label.' },
      parent: { type: 'string', description: 'Restrict matches to members of this dotted symbol.' },
      limit: { type: 'number', description: 'Match cap; defaults to the configured result limit.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          apiVersion: { type: 'string', required: true },
          query: { type: 'string', required: true },
          total: { type: 'number', required: true },
          shown: { type: 'number', required: true },
          truncated: { type: 'boolean', required: true },
          rows: { type: 'array', required: true, items: rowSchema() },
        },
      },
      render: (_args, value) => {
        if (value.rows.length === 0) {
          return [{ type: 'text', text: `No Unreal Python ${value.apiVersion} symbol matches "${value.query}". Try a shorter query, or unreal_python_tools_list for the documented namespaces.` }]
        }
        const header = `${value.total} symbols match "${value.query}" in the Unreal Python ${value.apiVersion} API; showing ${value.shown}${value.truncated ? ' (truncated)' : ''}`
        return [{ type: 'text', text: renderRows(header, value.rows) }]
      },
    },
    timeoutMs: fetchTimeoutMs + 5_000,
    async execute(args) {
      const limit = clampLimit(args.limit, maxResults)
      const current = await inventory(false)
      const result = searchSymbols(current.inventory, {
        query: args.query,
        kind: args.kind,
        parent: args.parent,
        limit,
      })
      return {
        apiVersion: current.version,
        query: String(args.query).trim(),
        total: result.total,
        shown: result.matches.length,
        truncated: result.truncated,
        rows: result.matches,
      }
    },
  }))

  registerGeneral(defineTool({
    name: 'unreal_python_syntax',
    description: 'Return the exact documented syntax of Unreal Python symbols: signature, description, parameters, and return value, read from the published documentation page that carries the symbol.',
    parameters: {
      symbols: {
        type: 'array',
        required: true,
        items: { type: 'string' },
        description: 'Dotted symbol names, for example unreal.Actor.set_actor_scale3d.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          apiVersion: { type: 'string', required: true },
          entries: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                symbol: { type: 'string', required: true },
                kind: { type: 'string', required: true },
                url: { type: 'string', required: true },
                resolved: { type: 'boolean', required: true },
                signature: { type: 'string', required: true },
                description: { type: 'string', required: true },
                parameters: {
                  type: 'array',
                  required: true,
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      name: { type: 'string', required: true },
                      text: { type: 'string', required: true },
                    },
                  },
                },
                returns: { type: 'string', required: true },
                note: { type: 'string', required: true },
              },
            },
          },
          unresolved: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                symbol: { type: 'string', required: true },
                reason: { type: 'string', required: true },
              },
            },
          },
        },
      },
      render: (_args, value) => {
        const blocks = []
        for (const entry of value.entries) {
          const lines = [`${entry.symbol} [${entry.kind}]`]
          lines.push(`  signature: ${entry.signature === '' ? '(not on the page)' : entry.signature}`)
          if (entry.description !== '') lines.push(`  summary: ${entry.description}`)
          for (const parameter of entry.parameters) {
            lines.push(`  param: ${parameter.name === '' ? parameter.text : `${parameter.name} - ${parameter.text}`}`)
          }
          if (entry.returns !== '') lines.push(`  returns: ${entry.returns}`)
          lines.push(`  docs: ${entry.url}`)
          if (entry.resolved === false) lines.push(`  note: ${entry.note}`)
          blocks.push(lines.join('\n'))
        }
        for (const missing of value.unresolved) {
          blocks.push(`${missing.symbol}: unresolved - ${missing.reason}`)
        }
        return [{ type: 'text', text: `Unreal Python ${value.apiVersion} API\n\n${blocks.join('\n\n')}` }]
      },
    },
    timeoutMs: fetchTimeoutMs + 10_000,
    async execute(args) {
      const current = await inventory(false)
      const { inventory: api } = current
      const requested = [...new Set((args.symbols ?? []).map((symbol) => String(symbol).trim()).filter((symbol) => symbol !== ''))]
      if (requested.length === 0) throw new Error('symbols must contain at least one symbol name')
      const entries = []
      const unresolved = []
      const reads = requested.map(async (symbol) => {
        const position = api.index.get(symbol)
        if (position === undefined) {
          unresolved.push({ symbol, reason: `not in the Unreal Python ${current.version} inventory` })
          return null
        }
        return readSymbolDoc({
          docBaseUrl,
          symbol,
          uri: api.uris[position],
          kind: friendlyKind(api.kinds[position]),
          timeoutMs: fetchTimeoutMs,
        })
      })
      for (const read of await Promise.all(reads)) if (read !== null) entries.push(read)
      return { apiVersion: current.version, entries, unresolved }
    },
  }))

  registerDevelopment(defineTool({
    name: 'unreal_python_tool_builder',
    description: 'Scaffold an Unreal Python tool from a description plus verified API symbols. Styles: toolset (a ToolsetRegistry toolset class with its test module), editor_script (a plain editor script), mcp_tool (MCP tool descriptors in JSON plus the Python handler module that serves them), and dsh_tool (a DSH plugin tool module whose definitions register through defineTool, with a Node test module). Every Unreal API symbol the tool asks for is verified against the published inventory and recorded with its documentation URL; unverified symbols are reported instead of written into the code.',
    parameters: {
      toolset_name: { type: 'string', required: true, description: 'Class name for the toolset, for example TerritoryTools.' },
      description: { type: 'string', required: true, description: 'What the toolset does; becomes its docstring.' },
      tools: {
        type: 'array',
        description: 'Tools to scaffold. Omit it to describe a single tool with the tool_name fields below.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            name: { type: 'string', required: true, description: 'Tool function name, for example save_dirty_assets.' },
            description: { type: 'string', required: true, description: 'What the tool does; becomes its docstring.' },
            parameters: {
              type: 'array',
              description: 'Tool parameters.',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  name: { type: 'string', required: true },
                  type: { type: 'string', required: true, description: 'str, int, float, bool, list[...], dict[...], or a dotted unreal type.' },
                  description: { type: 'string' },
                },
              },
            },
            returns: { type: 'string', description: 'Return annotation; defaults to None.' },
            symbols: {
              type: 'array',
              items: { type: 'string' },
              description: 'Unreal Python symbols the body will call, for example unreal.EditorAssetLibrary.save_asset.',
            },
          },
        },
      },
      style: { type: 'string', description: 'toolset (default), editor_script, mcp_tool, or dsh_tool.' },
      registry_import: { type: 'string', description: `Import line for the ToolsetRegistry decorator module; defaults to ${DEFAULT_REGISTRY_IMPORT}.` },
      base_class: { type: 'string', description: 'Toolset base class; defaults to unreal.ToolsetDefinition.' },
      test_module: { type: 'string', description: 'Module exporting the generated class, used by the generated test import; defaults to the snake_case toolset name.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          apiVersion: { type: 'string', required: true },
          inventorySource: { type: 'string', required: true },
          style: { type: 'string', required: true },
          codeLabel: { type: 'string', required: true },
          testLabel: { type: 'string', required: true },
          code: { type: 'string', required: true },
          testCode: { type: 'string', required: true },
          verified: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                symbol: { type: 'string', required: true },
                kind: { type: 'string', required: true },
                url: { type: 'string', required: true },
              },
            },
          },
          unresolved: { type: 'array', required: true, items: { type: 'string' } },
          notes: { type: 'array', required: true, items: { type: 'string' } },
        },
      },
      render: (_args, value) => {
        const fence = (label) => (label.includes('JSON') ? 'json' : label.includes('JavaScript') ? 'js' : 'python')
        const lines = [`Scaffold built against the Unreal Python ${value.apiVersion} inventory (${value.inventorySource}).`]
        for (const note of value.notes) lines.push(`- ${note}`)
        if (value.verified.length > 0) {
          lines.push(`Verified API calls (${value.verified.length}):`)
          for (const entry of value.verified) lines.push(`  ${entry.symbol} [${entry.kind}] ${entry.url}`)
        }
        if (value.unresolved.length > 0) {
          lines.push(`Unresolved (${value.unresolved.length}):`)
          for (const symbol of value.unresolved) lines.push(`  ${symbol}`)
        }
        lines.push('', `${value.codeLabel}:`, '```' + fence(value.codeLabel), value.code, '```')
        if (value.testCode !== '') lines.push(`${value.testLabel}:`, '```' + fence(value.testLabel), value.testCode, '```')
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    timeoutMs: fetchTimeoutMs + 5_000,
    async execute(args) {
      const current = await inventory(false)
      const { inventory: api } = current
      const result = buildToolset(
        {
          toolsetName: args.toolset_name,
          description: args.description,
          style: args.style,
          registryImport: args.registry_import,
          baseClass: args.base_class,
          testModule: args.test_module,
          tools: Array.isArray(args.tools) && args.tools.length > 0 ? args.tools : singleTool(args),
        },
        (symbol) => {
          const position = api.index.get(symbol)
          if (position === undefined) return { found: false }
          return {
            found: true,
            kind: friendlyKind(api.kinds[position]),
            url: pageUrl(docBaseUrl, api.uris[position], symbol),
          }
        },
      )
      return { apiVersion: current.version, inventorySource: current.source, ...result }
    },
  }))

  if (config.promptSection) {
    ctx.systemPrompt.section({
      name: 'plugin:unreal-python-api',
      order: 350,
      text:
        scope.scope === 'anywhere'
          ? `Unreal Python API (published 5.8 documentation): unreal_python_tools_list and unreal_python_search find documented symbols, unreal_python_syntax returns their exact signatures and parameters, and unreal_python_tool_builder scaffolds a tool from verified symbols in one of four styles — a ToolsetRegistry toolset, an editor script, MCP tool descriptors with their Python handlers, or a DSH tool module built on defineTool. Documentation root: ${docBaseUrl}`
          : `Unreal Python API (published 5.8 documentation): unreal_python_tools_list, unreal_python_search and unreal_python_syntax are available here; unreal_python_tool_builder is admitted only inside ${describeScope(scope)}, so it is absent when you work elsewhere. Documentation root: ${docBaseUrl}`,
    })
  }
}
