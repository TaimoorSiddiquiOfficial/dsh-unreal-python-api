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
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import {
  DEFAULT_DOC_BASE_URL,
  DOCUMENTED_VERSION,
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
import { detectEngine, epicMcpEndpoint, epicStartHint, findProjectFile, readBuildVersion } from './lib/engine.js'
import { DEFAULT_MONOLITH_URL, createMonolithClient } from './lib/monolith.js'
import { MCP_INSTRUCTIONS, createMcpHub } from './lib/mcp-hub.js'
import { classifyError } from './lib/errors.js'
import { inspectProject } from './lib/project.js'
import { MAX_PROBE_SYMBOLS, probeRuntime } from './lib/runtime.js'
import { RISK_CLASSES, executePython } from './lib/execute.js'
import { createTelemetry, renderMetrics } from './lib/telemetry.js'
import { createProvenanceTracker } from './lib/provenance.js'
import { SCOUT_ACTIONS, scout } from './lib/project-intel.js'
import { buildAuditScript, checkPaths, compareAuditRuns, parseAuditResult, renderAuditSummary, resolveWriteTarget, scanScope, summarizeAudit, withDiskSizes } from './lib/audit.js'
import { appendNote, defaultKnowledgeDirectory, knowledgeStatus, readNote, resolveKnowledgeDirectory } from './lib/knowledge.js'
import { dueNotes, healthReport } from './lib/knowledge-health.js'
import { addTombstones, readSeen, readTombstones, writeSeen } from './lib/tombstones.js'
import { deleteRemoteNote } from './lib/remote-delete.js'
import { forgetNoteEverywhere } from './lib/deletion-marker.js'
import { createQueueScheduler, queuedSyncOptions } from './lib/queue-scheduler.js'
import { mirrorNote } from './lib/mirror.js'
import { syncNote } from './lib/sync.js'
import { DEFAULT_OBSIDIAN_TIMEOUT_MS, DEFAULT_OBSIDIAN_VAULT_PATH, MIRROR_MODES, SETTINGS_NAMESPACES, assertRemoteUrl, gatewaySettingsFromRow, knowledgeSettingsFromRow, mirrorSettingsFromRow, obsidianSettings, testConnection, vaultPathFor } from './lib/obsidian.js'
import { describeKnowledge } from './lib/knowledge-diagnostics.js'
import { appendStatus, describeQueue, nextActions, readStatus, syncStatus } from './lib/knowledge-status.js'
import { queuePath, readQueue } from './lib/blocks.js'
import { retryQueuedNotes } from './lib/queue-retry.js'
import {
  DEFAULT_PROJECT_MARKERS,
  DEFAULT_SCOPE,
  createScopeGate,
  describeScope,
  isInside,
  resolveScope,
} from './lib/scope.js'

export const name = 'unreal-python-api'

export const inject = ['tools', 'systemPrompt', 'workingDirectory', 'settings']

/** Resolve volatile config references to their current plain values. */
export function unwrapConfig(config) {
  const plain = {}
  for (const [key, value] of Object.entries(config ?? {})) {
    plain[key] = value && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value
  }
  return plain
}
// Every field carries a description because the Host projects this schema into a
// configuration form, where the description is the field's help text, and is
// marked volatile because the settings service exposes only volatile fields: its
// volatileForm() walker drops every field whose meta.volatile is unset and skips
// the whole entry when nothing remains.
export const Config = z.object({
  docBaseUrl: z
    .string()
    .default(DEFAULT_DOC_BASE_URL)
    .description('Base URL of the published Unreal Python API documentation. The symbol inventory and the signature pages are read from here.')
    .volatile(),
  cacheDir: z
    .string()
    .default('')
    .description('Directory for the cached symbol inventory. Empty uses DSH_UNREAL_PYTHON_API_CACHE, then the platform cache directory.')
    .volatile(),
  refreshHours: z
    .number()
    .default(24)
    .description('Re-download the inventory when the cached copy is older than this many hours. 0 always re-downloads.')
    .volatile(),
  maxResults: z
    .number()
    .default(30)
    .description('Largest number of rows a listing or search returns before it reports truncation.')
    .volatile(),
  fetchTimeoutMs: z
    .number()
    .default(30_000)
    .description('Timeout for one documentation or editor request, in milliseconds.')
    .volatile(),
  promptSection: z
    .boolean()
    .default(true)
    .description('Add a short system-prompt section so the model knows these tools exist.')
    .volatile(),
  scope: z
    .union([z.const('anywhere'), z.const('unreal-project'), z.const('workspaces')])
    .default(DEFAULT_SCOPE)
    .description('Where every tool is offered: anywhere never gates them; unreal-project needs a *.uproject or *.uplugin file directly in the workspace folder (not a parent); workspaces needs the directory inside one of the listed roots.')
    .volatile(),
  workspaces: z
    .array(z.string())
    .default([])
    .description('Absolute roots that count as members when scope is workspaces.')
    .volatile(),
  projectMarkers: z
    .array(z.string())
    .default(DEFAULT_PROJECT_MARKERS)
    .description('Files that must sit directly in the workspace folder for scope unreal-project. A leading dot matches a file extension (.uproject, .uplugin).')
    .volatile(),
  exclude: z
    .array(z.string())
    .default([])
    .description('Absolute roots that never get the plugin tools, in every scope mode.')
    .volatile(),
  knowledgeEnabled: z
    .boolean()
    .default(true)
    .description('Turn the knowledge layer on or off. When it is off, unreal_knowledge_note refuses to read or write.')
    .volatile(),
  knowledgeDir: z
    .string()
    .default(defaultKnowledgeDirectory())
    .description(`Directory for append-only Markdown notes, for example a folder inside an Obsidian vault. Defaults to ${defaultKnowledgeDirectory()} and is created on the first append.`)
    .volatile(),
  workspaceScopedStorage: z
    .boolean()
    .default(true)
    .description(
      'Keep every workspace in its own subfolder under knowledgeDir and under the Obsidian vault path, so two projects can share one notes root or one vault without ever appending to the same note. The folder name is readable plus a short digest of the workspace path, so two checkouts with the same folder name still stay apart. Turn it off only to share one flat folder on purpose.',
    )
    .volatile(),
  obsidianUrl: z
    .string()
    .default('')
    .pattern(/^(|https:\/\/.+|http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/.*)?)$/i)
    .description('MCP endpoint of a self-hosted Obsidian server, for example https://notes-api.hoptrendy.io/mcp. Empty keeps notes local only.')
    .volatile(),
  obsidianApiKey: z
    .string()
    .default('')
    .role('secret')
    .description('API key for that server. The settings service stores it out of sight and it is never printed; the server answers 401 without it.')
    .volatile(),
  obsidianAuthHeader: z
    .string()
    .default('Authorization')
    .description('Header the server expects the key in: Authorization (sent as "Bearer <key>") or x-api-key (sent raw).')
    .volatile(),
  obsidianAuthScheme: z
    .string()
    .default('Bearer')
    .description('Scheme prefixed to the key when obsidianAuthHeader is Authorization. An empty value sends the key raw.')
    .volatile(),
  obsidianVaultPath: z
    .string()
    .default(DEFAULT_OBSIDIAN_VAULT_PATH)
    .description('Folder inside the vault where mirrored notes go. Empty means the vault root.')
    .volatile(),
  obsidianMirror: z
    .union(MIRROR_MODES.map((mode) => z.const(mode)))
    .default('off')
    .description('off keeps notes local; append mirrors each append into the vault with the legacy marker; readwrite lets action:"sync" reconcile the note with its vault twin.')
    .volatile(),
  obsidianAppendTool: z
    .string()
    .default('')
    .description('The exact name of the one vault tool sync may write with. A name the vault actually offers is trusted; the tool\u2019s own description decides whether a call appends or replaces (a replace tool receives the whole note in one call). Empty auto-detects only a tool whose name promises an append.')
    .volatile(),
  obsidianAllowReplace: z
    .boolean()
    .default(false)
    .description('Allow sync to use a tool whose description replaces the whole vault note. The vault has no revision check, so an edit made in Obsidian between the read and the write can be overwritten; leave this off unless you accept that risk.')
    .volatile(),
  obsidianRetryMinutes: z
    .number()
    .min(0)
    .max(1440)
    .default(0)
    .description('Minutes between automatic retries of pending blocks for a note that was synced in this session; 0 disables the timer. The timer only exists for a workspace root that has pending records and stops itself when the queue drains.')
    .volatile(),
  obsidianTimeoutMs: z
    .number()
    .default(DEFAULT_OBSIDIAN_TIMEOUT_MS)
    .description('Milliseconds to wait for the vault, from 1000 to 60000.')
    .volatile(),
  mcpAllowMutations: z
    .boolean()
    .default(false)
    .description('Allow unreal_mcp_call to run mutating editor tools. Off by default: Monolith stays on the read-only allowlist and Epic calls must be on the generated read allowlist (exact toolset + tool pairs). Python execution stays blocked either way.')
    .volatile(),
  mcpTimeoutMs: z
    .number()
    .default(60000)
    .description('Transport deadline for one MCP gateway call in milliseconds, from 5000 to 110000. The tool itself gives up after 120 seconds, so this deadline is reported first.')
    .volatile(),
  monolithUrl: z
    .string()
    .default(DEFAULT_MONOLITH_URL)
    .description('The Unreal editor bridge the engine and project tools read through (Monolith MCP). Read-only tools only, no fallback provider.')
    .volatile(),
  engines: z
    .array(z.string())
    .default([])
    .description('Engine installation roots to resolve EngineAssociation against when the launcher manifest is missing or stale.')
    .volatile(),
})

/** Largest row count any tool returns, whatever a caller asks for. */
const ROW_CEILING = 200

/** How many symbols one `unreal_python_syntax` call reads (each one is a page fetch). */
const MAX_SYNTAX_SYMBOLS = 25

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

/** A string that may be absent in the source data. @returns {object} Value spec. */
function nullableString() {
  return { oneOf: [{ type: 'string' }, { type: 'null' }] }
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
/**
 * Read an earlier audit report for comparison.
 *
 * Only files inside the project are accepted, and a report without rows is
 * refused rather than compared as an empty baseline (which would report every
 * asset as "added").
 */
function readBaselineReport(projectDir, target) {
  if (typeof target !== 'string' || target.trim() === '') return null
  const root = resolve(projectDir)
  const absolute = isAbsolute(target) ? resolve(target) : resolve(root, target)
  if (!isInside(absolute, root)) {
    throw new Error(`refusing to read the baseline outside the project directory: ${target}`)
  }
  if (!existsSync(absolute)) throw new Error(`the baseline report does not exist: ${target}`)
  const parsed = JSON.parse(readFileSync(absolute, 'utf8'))
  if (!Array.isArray(parsed?.rows)) throw new Error(`the baseline report carries no rows: ${target}`)
  return {
    rows: parsed.rows,
    manifestSha256: parsed?.manifest?.sha256 ?? null,
    generatedAt: parsed?.generatedAt ?? null,
  }
}

/** The workspace this call runs in, or '' when the directory is unknown. */
function workspaceDirectoryOf(exec) {
  try {
    return ctx.workingDirectory.get(exec.agent.session)
  } catch {
    return ''
  }
}

/**
 * Read the mirror settings from the live settings row.
 *
 * The `config` object is the copy the Host loaded when the plugin started, so a value
 * saved through the card or the settings tool would otherwise stay invisible to a
 * running session. A missing row or a failing service falls back to that copy.
 */
async function liveSettings(ctx, config) {
  // One read of the settings row, two views of it. The mirror fields and the
  // knowledge fields live in the same row; asking twice could answer two
  // different revisions in the same tool call.
  try {
    const forms = await ctx.settings.describe()
    return {
      mirror: mirrorSettingsFromRow(forms, config),
      knowledge: knowledgeSettingsFromRow(forms, config),
    }
  } catch {
    return {
      mirror: {
        obsidianMirror: config.obsidianMirror,
        obsidianAppendTool: config.obsidianAppendTool,
        obsidianAllowReplace: config.obsidianAllowReplace,
        obsidianRetryMinutes: config.obsidianRetryMinutes,
      },
      knowledge: { knowledgeEnabled: config.knowledgeEnabled, knowledgeDir: config.knowledgeDir },
    }
  }
}

let queueRetriesForTest = null
export { queueRetriesForTest }

export function apply(ctx, config) {
  config = unwrapConfig(config)
  const docBaseUrl = String(config.docBaseUrl ?? DEFAULT_DOC_BASE_URL)
  if (!/^https?:\/\//.test(docBaseUrl)) throw new Error('docBaseUrl must be an http(s) URL')
  const cacheDir = resolveCacheDir(config.cacheDir)
  const maxResults = config.maxResults
  const fetchTimeoutMs = config.fetchTimeoutMs
  const refreshHours = config.refreshHours
  if (!Number.isFinite(maxResults) || maxResults < 1) throw new Error('maxResults must be a positive number')
  if (!Number.isFinite(fetchTimeoutMs) || fetchTimeoutMs < 1_000) throw new Error('fetchTimeoutMs must be at least 1000')
  if (!Number.isFinite(refreshHours) || refreshHours < 0) throw new Error('refreshHours must not be negative')
  const monolithUrl = String(config.monolithUrl ?? DEFAULT_MONOLITH_URL)
  if (!/^https?:\/\//.test(monolithUrl)) throw new Error('monolithUrl must be an http(s) URL')
  // `engines` is configured as a list of installation roots. resolveInstallation
  // keys installations by the EngineAssociation they answer for, so each root is
  // read for the version it actually is. A root without a readable
  // Engine/Build/Build.version is reported in the tool output, not dropped quietly.
  /** @type {Record<string, string>} */
  const engines = {}
  /** @type {string[]} */
  const engineNotes = []
  for (const entry of Array.isArray(config.engines) ? config.engines : []) {
    if (typeof entry !== 'string' || entry.trim() === '') continue
    const enginePath = entry.trim()
    const build = readBuildVersion(enginePath)
    if (build !== null && build.version !== null) {
      engines[build.version] = enginePath
      continue
    }
    engineNotes.push(`configured engine ${enginePath} has no readable Engine/Build/Build.version and was ignored`)
  }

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
  // The whole plugin is offered only inside an Unreal workspace. The lookup
  // tools are not a general web utility: a chat about an unrelated folder must
  // not carry eleven Unreal tools. `scope: anywhere` with no exclusions is the
  // explicit opt-out and registers without a condition.
  const gated = scope.scope !== 'anywhere' || scope.exclude.length > 0
  const activation = gated ? { when: (context) => gate.admits(context.agent) } : {}
  // Every failure leaves the tool as a typed category and a retryable flag, so a
  // caller can tell "refused" from "timed out" without parsing the message.
  const guardExecution = (definition) => {
    if (typeof definition?.execute !== 'function') return definition
    const execute = definition.execute
    return {
      ...definition,
      async execute(...parameters) {
        try {
          return await execute(...parameters)
        } catch (error) {
          const { category, retryable } = classifyError(error)
          try {
            error.errorCode = category
            error.retryable = retryable
          } catch {
            // A frozen error still throws; the message is unchanged.
          }
          throw error
        }
      },
    }
  }
  // One scheduler per plugin process: watching a root retries what is already
  // due after a restart, and every tick re-reads the interval from the live row.
  let queueScheduler = null
  // The scheduler runs outside the tool call that asked for it, so it cannot
  // recompute the scoped vault: it has to be handed the one that call used, or
  // a retry writes to DSH/Unreal/<note>.md instead of the workspace folder.
  let queueVaultPath = ''
  let queueSettings = config
  const armQueueRetries = async (settings, directory, vaultPath = '') => {
    if (vaultPath !== '') queueVaultPath = vaultPath
    queueSettings = settings
    if (!(Number(settings.obsidianRetryMinutes ?? 0) > 0) || directory === '') return null
    if (queueScheduler === null) {
      queueScheduler = createQueueScheduler({
        intervalMs: () => Math.max(1, Number(queueSettings.obsidianRetryMinutes ?? 0)) * 60_000,
        scan: dueNotes,
        run: ({ root, note }) =>
          syncNote(queuedSyncOptions(queueSettings, { root, note, vaultPath: queueVaultPath, fetchImpl: config.fetchImpl })),
        logger: (line) => ctx.logger?.warn?.(line),
      })
    }
    await queueScheduler.watch(directory)
    return queueScheduler
  }
  queueRetriesForTest = armQueueRetries
  const registerGeneral = (definition) => ctx.tools.register(guardExecution(definition), activation)
  const registerDevelopment = registerGeneral

  // The editor is reached only through Monolith's read-only tools. No second
  // bridge, and no provider fallback: when Monolith is unreachable the caller
  // gets the connection error instead of an empty result.
  // Process-lifetime counters: bounded names, no timer, never throws.
  const telemetry = createTelemetry()
  // One listener for the agent/reviewer boundary; a session logger can attach to it.
  const provenance = createProvenanceTracker()

  const monolith = createMonolithClient({
    url: monolithUrl,
    timeoutMs: Math.min(fetchTimeoutMs, 15_000),
    clientName: 'dsh-unreal-python-api',
    telemetry,
  })

  // Both editor MCP endpoints behind one plugin interface (1.25.0). The
  // Monolith URL follows the existing setting; the Epic endpoint can be moved
  // with DSH_UNREAL_EPIC_MCP_URL for a machine whose editor uses another port.
  const mcpHub = createMcpHub({
    monolithUrl,
    epicUrl: process.env.DSH_UNREAL_EPIC_MCP_URL,
    timeoutMs: config.mcpTimeoutMs,
    allowMutations: config.mcpAllowMutations === true,
    fetchImpl: config.fetchImpl,
  })

  /**
   * Resolve the project directory: an explicit argument, otherwise the agent's
   * current workspace. Nothing is guessed.
   * @param {{ directory?: unknown }} args Validated tool arguments.
   * @param {{ agent?: { session?: unknown } } | undefined} exec Tool execution context.
   * @returns {string} Absolute project directory.
   */
  function projectDirectory(args, exec) {
    const requested = typeof args.directory === 'string' ? args.directory.trim() : ''
    if (requested !== '') return requested
    try {
      const session = exec?.agent?.session
      if (session !== undefined) {
        const current = ctx.workingDirectory.get(session)
        if (typeof current === 'string' && current !== '') return current
      }
    } catch {
      // fall through to the explicit error below
    }
    throw new Error('directory is required: pass the project directory, or run this tool inside a workspace')
  }

  /** The workspace directory when there is one, otherwise null (no guessing). */
  function discoveryDirectory(exec) {
    try {
      return projectDirectory({}, exec)
    } catch {
      return null
    }
  }

  /**
   * Point the Epic client at the port the editor is configured to use.
   *
   * Port 8000 is the default, not a promise: an editor launched with
   * `--unreal-mcp-port` writes `ServerPortNumber` into the project's
   * `Saved/Config/<platform>/UserSettings.ini`, and a fixed 8000 then produces
   * the recurring `[epic-shim] fetch failed`. The setting is read from disk
   * because the console command's output only echoes the command.
   */
  const epicDiscovery = { at: 0, done: false }
  async function discoverEpicEndpoint(directory) {
    const configured = process.env.DSH_UNREAL_EPIC_MCP_URL
    if (typeof configured === 'string' && configured.trim() !== '') return
    if (epicDiscovery.done) return
    if (Date.now() - epicDiscovery.at < 10_000) return
    epicDiscovery.at = Date.now()
    const endpoint = typeof directory === 'string' && directory !== '' ? epicMcpEndpoint(directory) : null
    if (endpoint === null) return
    mcpHub.setEpicUrl(`http://127.0.0.1:${endpoint.port}/mcp`, 'project-settings')
    epicDiscovery.done = true
  }

  let loaded = null
  /**
   * Load the inventory once per process, re-reading it when a caller asks to refresh.
   * @param {boolean} refresh Force a download.
   * @returns {Promise<object>} Loaded inventory.
   */
  function inventory(refresh) {
    if (refresh === true) loaded = null
    if (loaded !== null) {
      telemetry.bump('inventory.cache_hit')
      return loaded
    }
    telemetry.bump('inventory.cache_miss')
    if (loaded === null) {
      loaded = loadInventory({
        version: DOCUMENTED_VERSION,
        docBaseUrl,
        cacheDir,
        refreshHours: refresh === true ? 0 : refreshHours,
        timeoutMs: fetchTimeoutMs,
      }).catch((error) => {
        loaded = null
        telemetry.bump('inventory.download_error')
        telemetry.fail('inventory.download_error', { code: error?.code ?? 'unknown' })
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
          stale: { type: 'boolean', description: 'True when the documentation site could not be refreshed and the rows come from the local cache.' },
          counts: { type: 'array', required: true, items: countSchema() },
          rows: { type: 'array', required: true, items: rowSchema() },
          parent: { type: 'string' },
          hint: { type: 'string' },
        },
      },
      render: (_args, value) => {
        const counts = value.counts.map((entry) => `${entry.kind} ${entry.count}`).join(', ')
        const header = `Unreal Python ${value.apiVersion} API: ${value.total} symbols, inventory from ${value.source}\nkinds: ${counts}${value.stale ? '\n(inventory: stale local cache; the documentation site could not be refreshed)' : ''}`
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
          stale: current.source === 'stale-cache',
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
    description: 'Search Unreal Python API symbol names. Ranks a case-sensitive exact name first, then a case-insensitive exact match, then a member name that starts with the query, then any containing name, and returns each match with its documentation URL.',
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
          source: { type: 'string' },
          stale: { type: 'boolean' },
          query: { type: 'string', required: true },
          total: { type: 'number', required: true },
          shown: { type: 'number', required: true },
          truncated: { type: 'boolean', required: true },
          rows: { type: 'array', required: true, items: rowSchema() },
        },
      },
      render: (_args, value) => {
        if (value.rows.length === 0) {
          return [{ type: 'text', text: `No Unreal Python ${value.apiVersion} symbol matches "${value.query}". Try a shorter query, or unreal_python_tools_list for the documented namespaces.${value.stale ? '\n(inventory: stale local cache; the documentation site could not be refreshed)' : ''}` }]
        }
        const header = `${value.total} symbols match "${value.query}" in the Unreal Python ${value.apiVersion} API; showing ${value.shown}${value.truncated ? ' (truncated)' : ''}`
        return [{ type: 'text', text: renderRows(header, value.rows) + (value.stale ? '\n\n(inventory: stale local cache; the documentation site could not be refreshed)' : '') }]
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
        source: current.source,
        stale: current.source === 'stale-cache',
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
          source: { type: 'string' },
          stale: { type: 'boolean' },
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
        return [{ type: 'text', text: `Unreal Python ${value.apiVersion} API\n\n${blocks.join('\n\n')}${value.stale ? '\n\n(inventory: stale local cache; the documentation site could not be refreshed)' : ''}` }]
      },
    },
    timeoutMs: fetchTimeoutMs + 10_000,
    async execute(args) {
      const current = await inventory(false)
      const { inventory: api } = current
      const requested = [...new Set((args.symbols ?? []).map((symbol) => String(symbol).trim()).filter((symbol) => symbol !== ''))]
      if (requested.length === 0) throw new Error('symbols must contain at least one symbol name')
      const capped = requested.slice(0, MAX_SYNTAX_SYMBOLS)
      const entries = []
      const unresolved = []
      for (const symbol of requested.slice(MAX_SYNTAX_SYMBOLS)) {
        unresolved.push({ symbol, reason: `only the first ${MAX_SYNTAX_SYMBOLS} symbols are read in one call; pass this one in a second call` })
      }
      const reads = capped.map(async (symbol) => {
        const position = api.index.get(symbol)
        if (position === undefined) {
          unresolved.push({ symbol, reason: `not in the Unreal Python ${current.version} inventory` })
          return null
        }
        try {
          return await readSymbolDoc({
            docBaseUrl,
            symbol,
            uri: api.uris[position],
            kind: friendlyKind(api.kinds[position]),
            timeoutMs: fetchTimeoutMs,
          })
        } catch (error) {
          // One slow or broken page must not lose the symbols that did answer.
          unresolved.push({ symbol, reason: error?.message ?? String(error) })
          return null
        }
      })
      for (const read of await Promise.all(reads)) if (read !== null) entries.push(read)
      return { apiVersion: current.version, source: current.source, stale: current.source === 'stale-cache', entries, unresolved }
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
          stale: { type: 'boolean', required: true },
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
        if (value.stale) lines.push('Note: this inventory came from the local cache (stale); refresh it before relying on the recorded symbols.')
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
      return { apiVersion: current.version, inventorySource: current.source, stale: current.source === 'stale-cache', ...result }
    },
  }))

  registerGeneral(defineTool({
    name: 'unreal_engine_detect',
    description: 'Report which Unreal Engine version a project uses, from three independent sources: the .uproject EngineAssociation, the resolved installation Build.version, and the running editor reached through Monolith. Also reports whether Epic publishes Python API documentation for that version. Disagreements are reported as conflicts, never resolved by letting one source overwrite another.',
    parameters: {
      directory: { type: 'string', description: 'Project directory; defaults to the current workspace.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          directory: { type: 'string', required: true },
          engineAssociation: nullableString(),
          installation: {
            oneOf: [
              { type: 'null' },
              {
                type: 'object',
                additionalProperties: false,
                properties: {
                  version: nullableString(),
                  path: nullableString(),
                  source: nullableString(),
                  buildVersion: nullableString(),
                  changelist: { oneOf: [{ type: 'number' }, { type: 'null' }] },
                  branch: nullableString(),
                },
              },
            ],
          },
          editor: {
            type: 'object',
            additionalProperties: false,
            properties: {
              connected: { type: 'boolean', required: true },
              version: nullableString(),
              projectName: nullableString(),
              serverVersion: nullableString(),
              port: { oneOf: [{ type: 'number' }, { type: 'null' }] },
              actions: { oneOf: [{ type: 'number' }, { type: 'null' }] },
              error: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  code: { type: 'string', required: true },
                  message: { type: 'string', required: true },
                },
              },
            },
          },
          documentation: {
            type: 'object',
            additionalProperties: false,
            properties: {
              status: { type: 'string', required: true },
              version: nullableString(),
              documentedVersions: { type: 'array', items: { type: 'string' } },
              url: { type: 'string' },
              note: { type: 'string' },
            },
          },
          conflicts: { type: 'array', required: true, items: { type: 'string' } },
          notes: { type: 'array', required: true, items: { type: 'string' } },
          verified: {
            type: 'object',
            additionalProperties: false,
            properties: {
              fromProjectFile: { type: 'boolean', required: true },
              fromInstallation: { type: 'boolean', required: true },
              fromEditor: { type: 'boolean', required: true },
            },
          },
        },
      },
      render: (_args, value) => {
        const lines = [`Unreal Engine detection for ${value.directory}`]
        lines.push(`  project association : ${value.engineAssociation ?? 'not declared'}`)
        const installation = value.installation
        if (installation === null) {
          lines.push('  installation        : no installation resolved for this association')
        } else {
          lines.push(`  installation        : ${installation.version ?? 'unknown'} at ${installation.path ?? 'unknown path'} (${installation.source ?? 'unknown source'})`)
          if (installation.buildVersion !== null) {
            const changelist = installation.changelist === null ? '' : ` CL-${installation.changelist}`
            lines.push(`  Build.version       : ${installation.buildVersion}${installation.branch === null ? '' : ` ${installation.branch}`}${changelist}`)
          }
        }
        if (value.editor.connected) {
          lines.push(`  running editor      : ${value.editor.version ?? 'unknown version'} for ${value.editor.projectName ?? 'unknown project'} (monolith ${value.editor.serverVersion ?? '?'}, ${value.editor.actions ?? '?'} actions)`)
        } else {
          lines.push(`  running editor      : unreachable (${value.editor.error?.code ?? 'error'}: ${value.editor.error?.message ?? ''})`)
        }
        lines.push(`  documentation       : ${value.documentation.status}${value.documentation.note === undefined ? '' : ` — ${value.documentation.note}`}`)
        if (value.conflicts.length > 0) {
          lines.push('  conflicts:')
          for (const conflict of value.conflicts) lines.push(`    ${conflict}`)
        }
        if (value.notes.length > 0) {
          lines.push('  notes:')
          for (const note of value.notes) lines.push(`    ${note}`)
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    timeoutMs: 20_000,
    async execute(args, exec) {
      const directory = projectDirectory(args, exec)
      const result = await detectEngine({ directory, engines, docBaseUrl, client: monolith })
      const installation = result.installation
      const build = installation?.build ?? null
      return {
        directory,
        engineAssociation: result.project?.engineAssociation ?? null,
        installation:
          installation === null || installation === undefined
            ? null
            : {
                version: installation.version ?? null,
                path: installation.path ?? null,
                source: installation.source ?? null,
                buildVersion: build?.version ?? null,
                changelist: typeof build?.changelist === 'number' ? build.changelist : null,
                branch: build?.branch ?? null,
              },
        editor: {
          connected: result.editor.connected,
          version: result.editor.version ?? null,
          projectName: result.editor.projectName ?? null,
          serverVersion: result.editor.serverVersion ?? null,
          port: result.editor.port ?? null,
          actions: result.editor.actions ?? null,
          ...(result.editor.error === null || result.editor.error === undefined ? {} : { error: result.editor.error }),
        },
        documentation: {
          status: result.documentation.status,
          version: result.documentation.version ?? null,
          documentedVersions: result.documentation.documentedVersions ?? [],
          url: result.documentation.url ?? docBaseUrl,
          note: result.documentation.note ?? '',
        },
        conflicts: result.conflicts,
        notes: engineNotes,
        verified: result.verified,
      }
    },
  }))

  registerGeneral(defineTool({
    name: 'unreal_project_inspect',
    description: 'Read-only inventory of an Unreal project: the modules and plugins the .uproject declares, the source and plugin files present on disk, and the asset/symbol counts the running editor has indexed through Monolith. Declared facts and indexed facts are labelled separately; when the editor is unreachable the indexed half is null with the connection error, and nothing is substituted for it. This tool never mutates the project.',
    parameters: {
      directory: { type: 'string', description: 'Project directory; defaults to the current workspace.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          directory: { type: 'string', required: true },
          project: {
            type: 'object',
            additionalProperties: false,
            properties: {
              file: { type: 'string', required: true },
              name: { type: 'string', required: true },
              engineAssociation: nullableString(),
              description: { type: 'string' },
              modules: {
                type: 'array',
                required: true,
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    name: { type: 'string', required: true },
                    type: nullableString(),
                    loadingPhase: nullableString(),
                    sourceDirectory: nullableString(),
                    sourceLayout: nullableString(),
                    sourceFiles: { type: 'number', required: true },
                    sourceFilesTruncated: { type: 'boolean', required: true },
                  },
                },
              },
            },
          },
          plugins: {
            type: 'object',
            additionalProperties: false,
            properties: {
              declared: {
                type: 'array',
                required: true,
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    name: { type: 'string', required: true },
                    enabled: { type: 'boolean', required: true },
                  },
                },
              },
              onDisk: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  count: { type: 'number', required: true },
                  truncated: { type: 'boolean', required: true },
                  unlisted: { type: 'array', required: true, items: { type: 'string' } },
                },
              },
            },
          },
          editor: {
            type: 'object',
            additionalProperties: false,
            properties: {
              connected: { type: 'boolean', required: true },
              projectName: nullableString(),
              engineVersion: nullableString(),
              serverVersion: nullableString(),
              actions: { oneOf: [{ type: 'number' }, { type: 'null' }] },
              error: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  code: { type: 'string', required: true },
                  message: { type: 'string', required: true },
                },
              },
            },
          },
          counts: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string', required: true },
                value: { type: 'number', required: true },
              },
            },
          },
          indexHealth: {
            oneOf: [
              { type: 'null' },
              {
                type: 'object',
                additionalProperties: false,
                properties: {
                  state: { type: 'string', required: true },
                  detail: { type: 'string', required: true },
                },
              },
            ],
          },
          provenance: {
            type: 'object',
            additionalProperties: false,
            properties: {
              modules: { type: 'string', required: true },
              plugins: { type: 'string', required: true },
              contentCounts: { type: 'string' },
              editor: { type: 'string' },
            },
          },
          readOnly: { type: 'boolean', required: true },
        },
      },
      render: (_args, value) => {
        const lines = [`${value.project.name} (${value.project.file})`]
        lines.push(`  engine association : ${value.project.engineAssociation ?? 'not declared'}`)
        const modules = value.project.modules
          .map((module) => `${module.name}${module.type === null ? '' : ` [${module.type}]`}${module.sourceFiles === 0 ? ' (no source files)' : ` (${module.sourceFiles}${module.sourceFilesTruncated ? '+' : ''} source files)`}`)
          .join(', ')
        lines.push(`  modules            : ${modules === '' ? 'none declared' : modules}`)
        lines.push(`  plugins declared   : ${value.plugins.declared.length}`)
        lines.push(`  plugins on disk    : ${value.plugins.onDisk.count}${value.plugins.onDisk.truncated ? '+' : ''}${value.plugins.onDisk.unlisted.length === 0 ? '' : `, ${value.plugins.onDisk.unlisted.length} not declared in the .uproject`}`)
        if (value.editor.connected) {
          lines.push(`  editor             : ${value.editor.projectName ?? 'unknown project'} on ${value.editor.engineVersion ?? 'unknown engine'} (monolith ${value.editor.serverVersion ?? '?'}, ${value.editor.actions ?? '?'} actions)`)
          lines.push(`  indexed counts     : ${value.counts.map((entry) => `${entry.name} ${entry.value}`).join(', ')}`)
          if (value.indexHealth !== null) {
            lines.push(`  index health       : ${value.indexHealth.state}${value.indexHealth.detail === '' ? '' : ` — ${value.indexHealth.detail}`}`)
          }
        } else {
          lines.push(`  editor             : unreachable (${value.editor.error?.code ?? 'error'}: ${value.editor.error?.message ?? ''})`)
          lines.push('  indexed counts     : unavailable, the editor is not reachable; no substitute values are reported')
        }
        lines.push(`  provenance         : modules ${value.provenance.modules}; plugins ${value.provenance.plugins}${value.provenance.contentCounts === undefined ? '' : `; counts ${value.provenance.contentCounts}`}`)
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    timeoutMs: 20_000,
    async execute(args, exec) {
      const directory = projectDirectory(args, exec)
      const result = await inspectProject({ directory, client: monolith })
      const counts =
        result.index === null
          ? []
          : Object.entries(result.index)
              .filter(([, value]) => typeof value === 'number')
              .map(([name, value]) => ({ name, value }))
      return {
        directory: result.directory,
        project: {
          file: result.project.file,
          name: result.project.name,
          engineAssociation: result.project.engineAssociation,
          description: result.project.description,
          modules: result.project.modules,
        },
        plugins: result.plugins,
        editor: result.editor,
        counts,
        indexHealth: result.indexHealth,
        provenance: result.provenance,
        readOnly: true,
      }
    },
  }))

  registerGeneral(defineTool({
    name: 'unreal_runtime_capabilities',
    description: 'Ask the running Unreal Editor which Python symbols actually exist. unreal_python_search and unreal_python_syntax answer from the published 5.8 documentation; this tool asks the live editor\'s unreal module instead, so it can confirm a symbol in this engine and flag one the documentation promises but the engine lacks. Absence here is NOT proof that an API does not exist: Unreal exposes many submodules lazily, so a class can be missing until something imports it. Reports the editor\'s Python version, how many public attributes the unreal module loads, the resolved kind of each requested symbol, and the registered toolset count. Requires the editor to be running with Monolith.',
    parameters: {
      symbols: {
        type: 'array',
        items: { type: 'string' },
        description: `Dotted Python symbols to verify in the running editor, for example unreal.EditorAssetLibrary.save_asset. At most ${MAX_PROBE_SYMBOLS}; extras are reported as skipped.`,
      },
      includeToolsets: {
        type: 'boolean',
        description: 'Also report how many toolsets the editor has registered, and their names. Defaults to true.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          python: nullableString(),
          attributes: { oneOf: [{ type: 'number' }, { type: 'null' }] },
          requested: { type: 'number', required: true },
          skipped: { type: 'number', required: true },
          symbols: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string', required: true },
                available: { type: 'boolean', required: true },
                kind: nullableString(),
                problem: nullableString(),
              },
            },
          },
          toolsets: {
            type: 'object',
            additionalProperties: false,
            properties: {
              count: { oneOf: [{ type: 'number' }, { type: 'null' }] },
              names: { type: 'array', required: true, items: { type: 'string' } },
              truncated: { type: 'boolean', required: true },
              error: nullableString(),
            },
          },
          editor: {
            type: 'object',
            additionalProperties: false,
            properties: {
              projectName: nullableString(),
              engineVersion: nullableString(),
              monolithVersion: nullableString(),
            },
          },
          readOnly: { type: 'boolean', required: true },
        },
      },
      render: (_args, value) => {
        const lines = [
          `${value.editor.projectName ?? 'unknown project'} on ${value.editor.engineVersion ?? 'unknown engine'} (monolith ${value.editor.monolithVersion ?? '?'})`,
          `  python            : ${value.python ?? 'unknown'}`,
          `  public attributes : ${value.attributes === null ? 'unknown' : value.attributes}`,
        ]
        if (value.symbols.length === 0) {
          lines.push('  symbols           : none requested')
        }
        for (const symbol of value.symbols) {
          const detail = symbol.available
            ? symbol.kind === null
              ? ''
              : ` (${symbol.kind})`
            : symbol.problem === null
              ? ''
              : ` — ${symbol.problem}`
          lines.push(`  ${symbol.available ? 'available' : 'missing  '}         : ${symbol.name}${detail}`)
        }
        if (value.skipped > 0) {
          lines.push(`  skipped           : ${value.skipped} beyond the ${MAX_PROBE_SYMBOLS}-symbol limit`)
        }
        lines.push(
          value.toolsets.count === null
            ? `  toolsets          : unavailable${value.toolsets.error === null ? '' : ` (${value.toolsets.error})`}`
            : `  toolsets          : ${value.toolsets.count}${value.toolsets.truncated ? '+' : ''}`,
        )
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    timeoutMs: 30_000,
    async execute(args, exec) {
      const message = (error) => (error instanceof Error ? error.message : String(error))
      let status
      try {
        status = await monolith.status()
      } catch (error) {
        throw new Error(`the Unreal Editor is not answering at ${monolith.url}: ${message(error)}`)
      }
      const probe = await probeRuntime({
        client: monolith,
        symbols: args.symbols ?? [],
        includeToolsets: args.includeToolsets ?? true,
        signal: exec?.signal,
      })
      return {
        python: probe.python,
        attributes: probe.attributes,
        requested: probe.requested,
        skipped: probe.skipped,
        symbols: probe.symbols,
        toolsets: probe.toolsets,
        editor: {
          projectName: typeof status?.project_name === 'string' ? status.project_name : null,
          engineVersion: typeof status?.engine_version === 'string' ? status.engine_version : null,
          monolithVersion: typeof status?.version === 'string' ? status.version : null,
        },
        readOnly: true,
      }
    },
  }))

  // --- settings: the profile row's configuration, through the settings service ----

/** The settings descriptor for this plugin's row, if the profile exposes one. */
function settingsRow(forms) {
  for (const ns of SETTINGS_NAMESPACES) {
    const row = forms.find((form) => form.ns === ns)
    if (row !== undefined) return row
  }
  return undefined
}

/** Path edits for one write: reset unsets every field, set writes only what it got. */
function settingsOps(args) {
  if (args.action === 'reset') {
    return [
      ['scope'], ['workspaces'], ['exclude'], ['knowledgeEnabled'], ['knowledgeDir'], ['workspaceScopedStorage'],
      ['obsidianUrl'], ['obsidianApiKey'], ['obsidianAuthHeader'], ['obsidianAuthScheme'],
      ['obsidianVaultPath'], ['obsidianMirror'], ['obsidianAppendTool'], ['obsidianAllowReplace'], ['obsidianRetryMinutes'], ['obsidianTimeoutMs'],
      ['mcpAllowMutations'], ['mcpTimeoutMs'],
    ].map((path) => ({ op: 'unset', path }))
  }
  const ops = []
  if (typeof args.scope === 'string') ops.push({ op: 'set', path: ['scope'], value: args.scope })
  if (Array.isArray(args.workspaces)) ops.push({ op: 'set', path: ['workspaces'], value: args.workspaces })
  if (Array.isArray(args.exclude)) ops.push({ op: 'set', path: ['exclude'], value: args.exclude })
  if (typeof args.knowledgeEnabled === 'boolean') ops.push({ op: 'set', path: ['knowledgeEnabled'], value: args.knowledgeEnabled })
  if (typeof args.workspaceScopedStorage === 'boolean') {
    ops.push({ op: 'set', path: ['workspaceScopedStorage'], value: args.workspaceScopedStorage })
  }
  if (typeof args.knowledgeDir === 'string') {
    const dir = args.knowledgeDir.trim()
    ops.push(dir === ''
      ? { op: 'unset', path: ['knowledgeDir'] }
      : { op: 'set', path: ['knowledgeDir'], value: dir })
  }
  // The Obsidian connection. An empty string anywhere means "clear this field",
  // except the key: an empty key is never written, so it cannot be wiped by a
  // partial edit.
  for (const field of ['obsidianUrl', 'obsidianAuthScheme', 'obsidianVaultPath']) {
    if (typeof args[field] !== 'string') continue
    const value = args[field].trim()
    ops.push(value === '' ? { op: 'unset', path: [field] } : { op: 'set', path: [field], value })
  }
  if (typeof args.obsidianApiKey === 'string' && args.obsidianApiKey.trim() !== '') {
    ops.push({ op: 'set', path: ['obsidianApiKey'], value: args.obsidianApiKey.trim() })
  }
  if (typeof args.obsidianAuthHeader === 'string') {
    ops.push({ op: 'set', path: ['obsidianAuthHeader'], value: args.obsidianAuthHeader })
  }
  if (typeof args.obsidianMirror === 'string') {
    const mode = args.obsidianMirror
    if (!['off', 'append', 'readwrite'].includes(mode)) {
      throw new Error(`obsidianMirror must be off, append or readwrite; got ${JSON.stringify(mode)}`)
    }
    // "append" keeps the legacy marker inside the note; "readwrite" arms action:"sync".
    ops.push({ op: 'set', path: ['obsidianMirror'], value: mode })
  }
  if (Number.isInteger(args.obsidianRetryMinutes)) {
    const minutes = args.obsidianRetryMinutes
    if (minutes < 0 || minutes > 1440) throw new Error('obsidianRetryMinutes must be 0 to 1440')
    ops.push(minutes === 0 ? { op: 'unset', path: ['obsidianRetryMinutes'] } : { op: 'set', path: ['obsidianRetryMinutes'], value: minutes })
  }
  if (typeof args.obsidianAppendTool === 'string') {
    const tool = args.obsidianAppendTool.trim()
    ops.push(tool === '' ? { op: 'unset', path: ['obsidianAppendTool'] } : { op: 'set', path: ['obsidianAppendTool'], value: tool })
  }
  if (typeof args.obsidianAllowReplace === 'boolean') {
    ops.push({ op: 'set', path: ['obsidianAllowReplace'], value: args.obsidianAllowReplace })
  }
  if (Number.isFinite(Number(args.obsidianTimeoutMs))) {
    const milliseconds = Number(args.obsidianTimeoutMs)
    if (milliseconds < 1000 || milliseconds > 60000) {
      throw new Error('obsidianTimeoutMs must be between 1000 and 60000')
    }
    ops.push({ op: 'set', path: ['obsidianTimeoutMs'], value: milliseconds })
  }
  if (typeof args.mcpAllowMutations === 'boolean') {
    ops.push({ op: 'set', path: ['mcpAllowMutations'], value: args.mcpAllowMutations })
  }
  if (Number.isFinite(Number(args.mcpTimeoutMs))) {
    const milliseconds = Number(args.mcpTimeoutMs)
    if (milliseconds < 5000 || milliseconds > 110000) {
      throw new Error('mcpTimeoutMs must be between 5000 and 110000')
    }
    ops.push({ op: 'set', path: ['mcpTimeoutMs'], value: milliseconds })
  }
  return ops
}

/**
 * The row value with every secret field replaced by a presence marker.
 *
 * `describe()` hands the stored value back verbatim in this build, so printing
 * it would put the Obsidian key into the transcript. A boolean is enough for a
 * reader to know the key is set.
 */
function maskSettingsValue(value) {
  if (value === null || typeof value !== 'object') return value
  const masked = { ...value }
  if (typeof masked.obsidianApiKey === 'string') {
    masked.obsidianApiKeySet = masked.obsidianApiKey !== ''
    masked.obsidianApiKey = masked.obsidianApiKey === '' ? '' : '***'
  }
  return masked
}

/** Renderer for the settings tool. */
function renderSettings(value) {
  // `metrics` never consults the settings service, so it must not claim the row
  // is missing; only a real lookup may print an exposure line.
  const lines = []
  if (typeof value.exposed === 'boolean' && value.action !== 'metrics') {
    lines.push(value.exposed ? 'settings: the profile exposes this row' : 'settings: the profile does not expose this row')
  }
  if (value.namespaces.length > 0) lines.push(`namespaces: ${value.namespaces.join(', ')}`)
  if (value.revision >= 0) lines.push(`revision: ${value.revision}`)
  if (value.changed) lines.push('written: yes')
  if (value.value !== null) lines.push(`value: ${JSON.stringify(maskSettingsValue(value.value))}`)
  if (value.metrics) lines.push(renderMetrics(value.metrics))
  if (value.provenance) {
    const p = value.provenance
    lines.push(`provenance: ${p.verification ?? 0} verification, ${p.review ?? 0} review, ${p.external ?? 0} external, ${p.pending ?? 0} pending — agent-declared across ${p.sessions ?? 0} host session(s)`)
    lines.push(`provenance events: ${p.calls ?? 0} call(s), ${p.duplicates ?? 0} duplicate(s) folded, ${p.dropped ?? 0} evicted`)
    if ((p.unverifiedMutations ?? 0) > 0) lines.push(`warning: ${p.unverifiedMutations} mutation call(s) have no verification`)
  }
  if (value.note) lines.push(value.note)
  return lines.join('\n')
}

  registerDevelopment(defineTool({
    name: 'unreal_python_settings',
    description:
      "Read or change this plugin's own profile configuration (scope, workspaces, exclude, knowledge storage) through the Host settings service, with revision-fenced writes. show reports what the running profile exposes; set and reset edit the same row the plugin's GUI form edits; metrics returns process-lifetime telemetry and provenance counters without touching the row. The tool is itself gated: settings that decide where the development tier applies cannot be changed from a workspace the tier is absent from. The GUI card edits the same row without any gate.",
  parameters: {
    action: {
      type: 'string',
      required: true,
      description: 'show reads the row without changing it; set writes the fields you pass; reset restores the schema defaults; metrics returns process-lifetime telemetry and provenance counters.',
    },
    scope: { type: 'string', description: 'New scope for set: anywhere, unreal-project or workspaces.' },
    workspaces: { type: 'array', items: { type: 'string' }, description: 'Absolute roots for set when scope is workspaces.' },
    exclude: { type: 'array', items: { type: 'string' }, description: 'Absolute roots that never get the development tier.' },
    knowledgeEnabled: { type: 'boolean', description: 'Turn the knowledge layer on or off.' },
    knowledgeDir: { type: 'string', description: 'Absolute notes directory for set; an empty string restores the platform default.' },
    workspaceScopedStorage: { type: 'boolean', description: 'Keep each workspace in its own subfolder under the notes root and the Obsidian vault path (default true) so two projects never append to the same note.' },
    obsidianUrl: { type: 'string', description: 'MCP endpoint of the self-hosted Obsidian server, for example https://notes-api.example.com/mcp; an empty string clears it.' },
    obsidianApiKey: { type: 'string', description: 'API key for that server. It is stored as a secret, never returned, and an empty value leaves the stored key alone.' },
    obsidianAuthHeader: { type: 'string', description: 'Authorization or x-api-key. The tested Obsidian bridge wants Authorization with the Bearer scheme and rejects x-api-key; other builds may expect x-api-key.' },
    obsidianAuthScheme: { type: 'string', description: 'Scheme used with the Authorization header, normally Bearer.' },
    obsidianVaultPath: { type: 'string', description: 'Folder inside the vault for mirrored notes, relative to the vault root.' },
    obsidianMirror: { type: 'string', description: 'off, append or readwrite. append mirrors each append into the vault with the legacy marker; readwrite lets sync reconcile the note with its vault twin.' },
    obsidianRetryMinutes: { type: 'number', description: 'Minutes between automatic retries of pending blocks, 0 to 1440; 0 disables the scheduler. The interval is re-read on every tick, so a change applies without a restart.' },
    obsidianAppendTool: { type: 'string', description: 'Exact name of the vault tool sync writes with. A name the vault offers is trusted; a tool whose own description says it replaces the note is sent the whole note in one call. Empty auto-detects an append-named tool only.' },
    obsidianAllowReplace: { type: 'boolean', description: 'Allow sync to use a whole-note replace tool. The vault has no revision check, so an edit made in Obsidian between the read and the write can be overwritten; default false refuses replace tools.' },
    obsidianTimeoutMs: { type: 'integer', description: 'Request timeout in milliseconds, clamped to 1000-60000.' },
    mcpAllowMutations: { type: 'boolean', description: 'Allow unreal_mcp_call to run mutating editor tools. Off by default: Monolith stays on the plugin read-only allowlist and Epic calls must be on the generated read allowlist (exact toolset + tool pairs). editor_query.run_python stays blocked either way.' },
    mcpTimeoutMs: { type: 'integer', description: 'Transport deadline for one gateway call in milliseconds, from 5000 to 110000; the tool itself waits 120 seconds.' },
    confirm: { type: 'string', description: 'Pass "apply" to change the vault endpoint or replace a stored key. A wrong endpoint would receive the stored key, so an existing key makes the change an explicit decision.' },
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        exposed: { type: 'boolean' },
        namespaces: { type: 'array', items: { type: 'string' } },
        revision: { type: 'number' },
        value: { type: 'json' },
        changed: { type: 'boolean' },
        action: { type: 'string' },
        metrics: { type: 'json' },
        provenance: { type: 'json' },
        note: { type: 'string' },
      },
    },
    render: (_args, value) => [{ type: 'text', text: renderSettings(value) }],
  },
  timeoutMs: 20_000,
  async execute(args) {
    const service = ctx.settings
    if (service === undefined) throw new Error('the settings service is not available in this profile')
    // The action is an enum, not a hint: an unknown value must never reach the
    // write path, where every non-"reset" action used to mean "set".
    if (!['show', 'set', 'reset', 'metrics'].includes(args.action)) {
      throw new Error(`action must be show, metrics, set or reset; got ${JSON.stringify(args.action)}`)
    }
    // Counters answer even when this profile exposes no row for the plugin.
    if (args.action === 'metrics') {
      const metrics = telemetry.snapshot()
      const provenanceCounts = provenance.summary()
      return {
        exposed: false,
        namespaces: [],
        revision: -1,
        value: null,
        changed: false,
        action: 'metrics',
        metrics,
        provenance: provenanceCounts,
        note: 'process-lifetime counters and the two-lane provenance summary; nothing is sent anywhere',
      }
    }
    const forms = await service.describe()
    const row = settingsRow(forms)
    if (row === undefined) {
      return {
        exposed: false,
        namespaces: forms.map((form) => form.ns),
        revision: -1,
        value: null,
        changed: false,
        note: 'no form for this plugin: the profile does not expose its row, so the configuration comes from the profile patch file.',
      }
    }
    if (args.action === 'show') {
      return {
        exposed: true,
        namespaces: [row.ns],
        revision: row.revision,
        value: maskSettingsValue(row.value),
        changed: false,
        note: `auto-generated page: ${row.autoGenerate}`,
      }
    }
    const ops = settingsOps(args)
    if (ops.length === 0) throw new Error('set needs scope, workspaces, exclude, knowledgeEnabled, knowledgeDir or any obsidian* field; reset takes no fields')
    const fields = new Set(ops.map((op) => op.path[0]))
    if (fields.has('obsidianUrl')) {
      const replacement = ops.find((op) => op.path[0] === 'obsidianUrl' && op.op === 'set')
      if (replacement !== undefined) {
        const parsed = assertRemoteUrl(replacement.value)
        if (parsed.username !== '' || parsed.password !== '') {
          throw new Error('obsidianUrl must not carry credentials; store the key in obsidianApiKey, which is sent as a header')
        }
      }
    }
    // A stored key is a live credential: pointing the plugin at another
    // endpoint would hand it over. Show and set both mask it, and this change
    // needs an explicit confirmation while a key exists.
    const privileged = fields.has('obsidianUrl') || fields.has('obsidianApiKey')
    const storedKey = typeof row.value?.obsidianApiKey === 'string' && row.value.obsidianApiKey !== ''
    if (privileged && storedKey && args.confirm !== 'apply') {
      throw new Error('changing the vault endpoint or key while a key is stored needs confirm "apply": a wrong endpoint would receive the stored key')
    }
    await service.mutate(row.ns, ops, row.revision)
    const after = settingsRow(await service.describe())
    // Apply the gateway policy from the row we just wrote. The connection keeps
    // its deadline (a client cannot change one mid-life), but revocation of
    // mutations takes effect on the next call.
    const gateway = gatewaySettingsFromRow(await service.describe(), config)
    mcpHub.setAllowMutations(gateway.mcpAllowMutations === true)
    mcpHub.setTimeoutMs(gateway.mcpTimeoutMs)
    return {
      exposed: true,
      namespaces: [row.ns],
      revision: after === undefined ? -1 : after.revision,
      value: after === undefined ? null : maskSettingsValue(after.value),
      changed: true,
      note: `${ops.length} field operation(s) written`,
    }
  },
}))
  registerDevelopment(defineTool({
    name: 'unreal_python_execute',
    description:
      'Run Python in the running Unreal Editor under a risk class. R0 and R1 must not change editor state; R2 changes objects in memory and needs an expect expression; R3 and R4 save or destroy state and need confirm "apply" plus expect. The call reports success only when the expect expression also passed, and refuses code that persists or destroys state while claiming a lower class.',
    parameters: {
      code: { type: 'string', required: true, description: 'Python source to run in the editor. It runs inside a fixed envelope that captures the exception instead of aborting.' },
      risk: { type: 'string', required: true, description: `Risk class: ${RISK_CLASSES.join(', ')}. Declaring less than the code visibly does is refused.` },
      expect: { type: 'string', description: 'Python expression that must evaluate to True for the call to count as verified. Required for R2 and above.' },
      confirm: { type: 'string', description: 'Pass "apply" to run an R3 or R4 call, which saves or destroys editor state.' },
      source: { type: 'string', description: 'Who asked for this run: "agent" (default), "user", "external", or an agent id such as "agent:pr-reviewer". Only an agent source can satisfy the verification lane.' },
      mode: { type: 'string', description: 'What the run is for: "inspection" (default), "verification" (a check that proves behaviour, e.g. PIE or a read-back), or "mutation". A reviewer agent stays in the review lane even with verification here.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          risk: { type: 'string' },
          inferred: { type: 'string' },
          ok: { type: 'boolean' },
          executed: { type: 'boolean' },
          verified: { type: 'boolean' },
          expect: { type: 'boolean' },
          error: nullableString(),
          verify: nullableString(),
          note: nullableString(),
        },
      },
      render: (_args, value) => {
        const lines = [
          `${value.risk} (code looks like ${value.inferred}): ${value.ok ? (value.executed ? 'executed' : 'ran') : 'raised'} — ${value.verified ? 'verified' : 'NOT verified'}`,
        ]
        if (value.error) lines.push(value.error.split('\n').filter(Boolean).slice(-3).join(' | '))
        if (value.verify) lines.push(`expect -> ${value.verify}`)
        if (value.note) lines.push(value.note)
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    timeoutMs: Math.max(30_000, fetchTimeoutMs * 4),
    async execute(args, exec) {
      const callId = `execute-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      provenance.record({ callId, type: 'start', tool: 'unreal_python_execute', source: args.source ?? 'agent', mode: args.mode ?? 'inspection', session: exec?.agent?.session?.id ?? null })
      let result
      try {
        result = await executePython({
        client: monolith,
        code: args.code,
        risk: args.risk,
        verify: args.expect,
        confirm: args.confirm,
        signal: exec?.signal,
        // The tool deadline is derived from the fetch timeout; hand the transport
        // the same budget minus a margin, so a slow envelope is not cut at the
        // quick-call default and the tool still reports before it gives up.
        timeoutMs: Math.max(30_000, fetchTimeoutMs * 4) - 10_000,
        })
      } catch (error) {
        // A raised call still ends its lane; a pending call would look like work
        // that never finished and would hide the failure from the summary.
        provenance.record({ callId, type: 'end', tool: 'unreal_python_execute', source: args.source ?? 'agent', mode: args.mode ?? 'inspection', session: exec?.agent?.session?.id ?? null, result: { ok: false, risk: null, error: String(error?.code ?? 'raised') }, done: true })
        throw error
      }
      provenance.record({
        callId,
        type: 'end',
        tool: 'unreal_python_execute',
        source: args.source ?? 'agent',
        mode: args.mode ?? 'inspection',
        session: exec?.agent?.session?.id ?? null,
        result: { ok: result.ok, executed: result.executed, verified: result.verified, risk: result.risk },
        done: true,
      })
      if (result.verified === false) {
        telemetry.bump('execute.unverified')
        telemetry.fail('execute.unverified', { code: result.ok ? 'expect-false' : 'raised' })
      }
      return {
        risk: result.risk,
        inferred: result.inferred,
        ok: result.ok,
        executed: result.executed,
        verified: result.verified,
        expect: result.expect === true,
        error: result.error,
        verify: result.verify === null ? null : JSON.stringify(result.verify),
        note: result.verified
          ? null
          : `not verified: ${!result.ok ? 'the code raised' : String(args.expect ?? '').trim() === '' ? 'no expect expression was supplied, so nothing was asserted' : 'the expect expression did not return True'}`,
      }
    },
  }))

  registerGeneral(defineTool({
    name: 'unreal_project_scout',
    description:
      'Read the running editor project index. Actions: "type" lists assets of one class (assetType, optional module, limit); "search" runs full-text search over indexed assets and graph node names (query, optional assetClass, limit); "references" traces what one asset depends on and what references it (assetPath, optional depth 1-3 and direction), returning the edges it walked; "stats" returns project counts and index health; "audit" measures hard/soft dependencies, referencers, fan-in/fan-out, on-disk bytes and the loaded flag for every asset under the given content folders (paths, limit, optional outputPath and summaryPath to write the two deliverables). It comes from the Monolith index, so a stopped editor is reported as an outage, not as an empty project. "audit" never loads or modifies an asset.',
    parameters: {
      action: { type: 'string', required: true, description: `One of ${SCOUT_ACTIONS.join(', ')}, audit.` },
      assetType: { type: 'string', description: 'Asset class to list, for example Blueprint, StaticMesh or WidgetBlueprint. Required for action "type".' },
      assetClass: { type: 'string', description: 'Restrict action "search" to these asset classes, comma separated, for example Blueprint,WidgetBlueprint.' },
      module: { type: 'string', description: 'Only assets owned by this module, for example MyGame.' },
      limit: { type: 'integer', description: 'Page size; defaults to 50, capped at 500 (1000 for search). For "audit": how many assets to measure, capped at 200.' },
      query: { type: 'string', description: 'Full-text query for action "search". Supports AND, OR, NOT, quoted phrases and prefix*.' },
      assetPath: { type: 'string', description: 'Package path for action "references", for example /Game/ProjectContent/Achievements/DA_Achievement_FirstBlood.' },
      depth: { type: 'integer', description: 'For "references": how many hops to walk, 1 to 3 (default 1). Each extra hop costs one index lookup per node on that level.' },
      direction: { type: 'string', description: 'For "references": both (default), depends_on (only what this asset uses) or referenced_by (only what uses it, the assets that would break if it changed).' },
      paths: { type: 'array', items: { type: 'string' }, description: 'For "audit": package paths or content folders to measure, for example ["/Game/ProjectContent"]. Defaults to ["/Game"].' },
      directory: { type: 'string', description: 'For "audit": project directory used to read each package file size; defaults to the current workspace directory.' },
      outputPath: { type: 'string', description: 'For "audit": write the complete machine-readable report to this path (JSON) and return only a preview.' },
      summaryPath: { type: 'string', description: 'For "audit": write the Markdown summary to this path.' },
      checkpoint: { type: 'boolean', description: 'For "audit": write a per-page checkpoint under the project\'s Saved/UnrealPythonApi/audit folder so a crashed scan can resume (default true).' },
      resume: { type: 'boolean', description: 'For "audit": continue from this scope\'s checkpoint when one exists (default true). A checkpoint from a different scope is refused, never merged.' },
      baseline: { type: 'string', description: 'For "audit": path to an earlier report JSON inside the project; the result then carries a package-level comparison (added, removed, class and dependency changes).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string' },
          total: { type: 'integer' },
          items: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: { path: nullableString(), name: nullableString(), class: nullableString() },
            },
          },
          counts: { type: 'json' },
          graph: { type: 'json' },
          audit: { type: 'json' },
          manifest: { type: 'json' },
          compare: { type: 'json' },
        coverage: { type: 'json' },
          summary: { type: 'json' },
          note: nullableString(),
        },
      },
      render: (_args, value) => {
        const lines = []
        if (value.action === 'stats') {
          const pairs = Object.entries(value.counts ?? {}).slice(0, 12).map(([key, count]) => `${key}=${count}`)
          lines.push(pairs.join('  ') || 'no counts reported')
          if (value.note) lines.push(value.note)
        } else if (value.action === 'audit') {
          const summary = value.summary ?? {}
          lines.push(`${summary.scanned ?? value.total} asset(s); loaded ${summary.loaded ?? 0}, unloaded ${summary.unloaded ?? 0}, load state unknown ${summary.unknownLoadState ?? 0}`)
          lines.push(`on-disk total ${summary.diskBytesTotal ?? 0} bytes across ${summary.sized ?? 0} measured package(s)`)
          for (const row of value.audit ?? []) {
            const state = row.isLoaded === null ? 'load state unknown' : row.isLoaded ? 'loaded' : 'unloaded'
            lines.push(`  ${row.assetPath}  fanIn=${row.fanIn} fanOut=${row.fanOut} ${row.diskBytes ?? '?'}B ${state}`)
          }
          if (summary.candidates?.length) lines.push(`candidates: ${summary.candidates.length} (loaded, high fan-in, evidence only)`)
          if (value.note) lines.push(value.note)
        } else if (value.action === 'references') {
          lines.push(`${value.total} asset(s) reference ${value.note ?? 'this asset'}`)
          for (const item of value.items.slice(0, 25)) lines.push(`  ${item.path ?? item.name}`)
          const counts = value.counts ?? {}
          lines.push(`depends on ${counts.depends_on ?? 0}, referenced by ${counts.referenced_by ?? 0}`)
          if (value.graph) {
            const graph = value.graph
            lines.push(`${graph.nodes.length} node(s) and ${graph.edges.length} edge(s) within ${graph.depth} hop(s)${graph.truncated ? ', truncated at the cap' : ''}`)
            for (const node of graph.nodes.filter((entry) => entry.depth > 1).slice(0, 10)) {
              lines.push(`  depth ${node.depth}: ${node.path}`)
            }
          }
        } else {
          lines.push(`${value.total} result(s)`)
          for (const item of value.items.slice(0, 25)) lines.push(`${item.path ?? item.name}${item.class ? `  [${item.class}]` : ''}`)
          if (value.total > Math.min(value.items.length, 25)) lines.push(`... ${value.total - Math.min(value.items.length, 25)} more`)
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    timeoutMs: Math.max(15_000, fetchTimeoutMs * 3),
    async execute(args, exec) {
      if (args.action === 'audit') {
        let directory = typeof args.directory === 'string' && args.directory !== ''
          ? args.directory
          : undefined
        if (directory === undefined) {
          try {
            directory = ctx.workingDirectory.get(exec.agent.session)
          } catch {
            directory = undefined
          }
        }
        if (typeof directory !== 'string' || directory === '') {
          throw new Error('audit needs a project directory: pass "directory", or run it inside a workspace')
        }
        const paths = Array.isArray(args.paths) && args.paths.length > 0 ? args.paths : ['/Game']
        // Checkpoints live under the project, never in the plugin's package, so a
        // 90k-row working file can never be committed by accident.
        const checkpointDir = args.checkpoint === false ? null : join(directory, 'Saved', 'UnrealPythonApi', 'audit')
        const scan = await scanScope({
          client: monolith,
          paths,
          chunkSize: args.limit ?? 200,
          listed: 250,
          checkpointDir,
          resume: args.resume !== false,
          signal: exec?.signal,
          // The scout tool deadline is max(15s, fetch*3); the transport gets that
          // budget minus a margin so one slow audit page cannot outlive the tool.
          timeoutMs: Math.max(15_000, fetchTimeoutMs * 3) - 10_000,
        })
        telemetry.bump('audit.scans')
        telemetry.bump('audit.pages', scan.coverage?.pages ?? 0)
        if (scan.manifest?.resumedFrom || scan.coverage?.checkpoint?.resumed === true) telemetry.bump('audit.resumes')
        const baseline = readBaselineReport(directory, args.baseline)
        const compare = baseline === null
          ? null
          : compareAuditRuns(baseline, { rows: scan.rows, manifestSha256: scan.manifest?.sha256 ?? null })
        const rows = withDiskSizes(directory, scan.rows)
        const dependencyPaths = new Set()
        for (const row of rows) {
          for (const path of row.hardDependencies ?? []) dependencyPaths.add(path)
          for (const path of row.softDependencies ?? []) dependencyPaths.add(path)
        }
        const toCheck = [...dependencyPaths].filter((path) => path.startsWith('/Game/')).sort().slice(0, 3000)
        const answers = toCheck.length > 0
          ? await checkPaths({
            client: monolith,
            paths: toCheck,
            signal: exec?.signal,
            timeoutMs: Math.max(15_000, fetchTimeoutMs * 3) - 10_000,
          })
          : new Map()
        const summary = summarizeAudit(rows, { resolveAnswers: answers, coverage: scan.coverage })
        const generatedAt = new Date().toISOString()
        const written = []
        const outputTarget = resolveWriteTarget({ projectDir: directory, target: args.outputPath, label: 'audit report' })
        if (outputTarget !== null) {
          mkdirSync(dirname(outputTarget), { recursive: true })
          writeFileSync(
            outputTarget,
            `${JSON.stringify({ generatedAt, directory, paths, manifest: scan.manifest, coverage: scan.coverage, failed: scan.failed, skipped: scan.skipped, compare, summary, rows }, null, 2)}\n`,
            'utf8',
          )
          written.push(outputTarget)
        }
        const summaryTarget = resolveWriteTarget({ projectDir: directory, target: args.summaryPath, label: 'summary report' })
        if (summaryTarget !== null) {
          mkdirSync(dirname(summaryTarget), { recursive: true })
          writeFileSync(
            summaryTarget,
            renderAuditSummary(summary, {
              projectDir: directory,
              generatedAt,
              coverage: scan.coverage,
              failed: scan.failed,
              skipped: scan.skipped,
              resolvedChecked: answers.size,
              scope: paths.join(', '),
            }),
            'utf8',
          )
          written.push(summaryTarget)
        }
        return {
          action: 'audit',
          total: rows.length,
          items: [],
          audit: rows.slice(0, 25),
          manifest: scan.manifest ?? null,
          compare,
          coverage: scan.coverage,
          summary,
          note: `${scan.coverage.deduped} discovered, ${rows.length} measured, ${scan.failed.length} failed, ${scan.skipped.length} duplicate(s); ${scan.coverage.measures?.enumerations ?? scan.coverage.pages} enumeration(s), ${scan.coverage.pages} page(s)${scan.manifest?.resumedFrom ? `, resumed at index ${scan.manifest.resumedFrom.index}` : ''}; complete: ${scan.coverage.complete === true ? 'yes' : 'no'}${compare === null ? '' : compare.comparable === true ? `; compared with the baseline: ${compare.counts.added} added, ${compare.counts.removed} removed` : `; baseline not comparable: ${compare.reason}`}${written.length > 0 ? `; written to ${written.join(' and ')}` : ''}`,
        }
      }
      const assetClass = typeof args.assetClass === 'string'
        ? args.assetClass.split(',').map((entry) => entry.trim()).filter(Boolean)
        : args.assetClass
      const result = await scout({
        client: monolith,
        action: args.action,
        assetType: args.assetType,
        assetClass,
        module: args.module,
        limit: args.limit,
        query: args.query,
        assetPath: args.assetPath,
        depth: args.depth,
        direction: args.direction,
      })
      if (args.action === 'stats') {
        return { action: 'stats', total: 0, items: [], counts: result.counts, note: result.levelIndexState }
      }
      if (args.action === 'references') {
        return { action: 'references', total: result.counts.referenced_by, items: result.items, counts: result.counts, graph: result.graph, note: result.assetPath }
      }
      return { action: args.action, total: result.total, items: result.items, counts: null, note: result.shape === null ? null : `unreadable answer: ${result.shape.join(',')}` }
    },
  }))

  registerGeneral(defineTool({
    name: 'unreal_knowledge_note',
    description:
      'Append a dated Markdown block to a note in the configured notes directory (an Obsidian vault folder, or the plugin\'s own knowledge folder by default), or read one note back. Append-only: it never rewrites or deletes existing text, never leaves that directory, and refuses when the layer is switched off. Knowledge belongs to the user, so this tool writes only what it is given.',
    parameters: {
      action: { type: 'string', required: true, description: 'append, read, sync, retry, queue, health, tombstones, delete-remote, test or diagnostics. "retry" retries every note whose queue is due, in this process, and reports each one (missing local notes are reported as missing-source, never recreated). "queue" lists the failed mirror records for this note without changing anything (the queue is a failure ledger; the next sync retries). "diagnostics" reports the resolved directory, whether it is writable, and the remote configuration (the key is reported as stored, never printed). "sync" reconciles the note with its Obsidian twin in both directions under obsidianMirror "readwrite" (remote-only blocks are imported verbatim, local-only blocks are appended, conflicting ids are reported); "test" asks the configured Obsidian server whether it accepts the key and which of its tools can append and read a note. "delete-remote" removes the vault note and purges its snapshots and ledger entries; until a sync passes allowRecreate:true the note stays deleted.' },
      name: { type: 'string', description: 'Note name inside the notes directory, without a path. ".md" is appended when missing. Required for append, read, sync, queue and delete-remote; tombstones optionally filters to this one note; retry, diagnostics, test and health do not use it.' },
      title: { type: 'string', description: 'Heading for the appended block; defaults to today.' },
      body: { type: 'string', description: 'Markdown body to append. Required for action "append".' },
      tags: { type: 'array', items: { type: 'string' }, description: 'Tags recorded in the block comment.' },
      source: { type: 'string', description: 'Where the knowledge came from, for example a project path or a symbol name.' },
      dryRun: { type: 'boolean', description: 'Plan a sync without writing anything: the result carries a "would" block with the block ids it would import, append and refuse, and the local note, the vault and the queue stay untouched.' },
      confirm: { type: 'boolean', description: 'Required for action "delete-remote": without it the tool reports the note it would delete and changes nothing.' },
      allowRecreate: { type: 'boolean', description: 'For action "sync": a note deleted with delete-remote stays deleted; pass true to recreate it in the vault on purpose.' },
      forgetTombstones: { type: 'boolean', description: 'For action "sync": drop this note\'s tombstones so the next sync can import its blocks again. List them first with action "tombstones".' },
      idempotencyKey: { type: 'string', description: 'Optional key for action "append": repeating the same key returns the first result with duplicate:true instead of appending the block twice. The ledger lives at <notes dir>/.upapi-idempotency.json, keeps the last 200 keys, and stores metadata only (path, created, bytes) — never the block text.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string' },
          path: { type: 'string' },
          created: { type: 'boolean' },
          deleted: { type: 'boolean' },
          purged: { type: 'json' },
          bytes: { type: 'integer' },
          truncated: { type: 'boolean' },
          content: nullableString(),
          note: nullableString(),
          remote: { type: 'json' },
          status: nullableString(),
          code: nullableString(),
          retryable: { type: 'boolean' },
          would: { type: 'json' },
          refused: { type: 'json' },
          diagnostics: { type: 'json' },
          queue: { type: 'json' },
        retry: { type: 'json' },
          health: { type: 'json' },
          tombstones: { type: 'json' },
          tombstoned: { type: 'array', items: { type: 'string' } },
          nextActions: { type: 'array', items: { type: 'string' } },
        },
      },
      render: (_args, value) => {
        const label = value.path === '' ? value.action : `${value.action} ${value.path}`
        const head = value.status ? `${label} [${value.status}/${value.code}]` : label
        const lines = [`${head} (${value.bytes} bytes${value.created ? ', created' : ''}${value.truncated ? ', truncated' : ''})`]
        if (value.diagnostics) {
          const report = value.diagnostics
          lines.push(`knowledge: ${report.enabled ? 'enabled' : 'disabled'}, ${report.directory} (${report.exists ? 'exists' : 'missing'}, ${report.writable ? 'writable' : 'not writable'})`)
          if (report.pluginVersion) lines.push(`plugin: ${report.pluginVersion} (this loaded copy; a restart loads a newer one)`)
          lines.push(`remote: ${report.vaultUrl ?? 'not configured'}, mirror ${report.mirror}, writer ${report.appendTool || 'auto'}, key ${report.keyStored ? 'stored' : 'missing'}`)
        }
        if (value.action === 'retry') lines.push(`retried: ${value.retry?.retried ?? 0}, failed: ${value.retry?.failed ?? 0}, missing: ${value.retry?.missing ?? 0}`)
        if (value.action === 'delete-remote') lines.push(`deleted: ${value.deleted ? 'yes' : 'no'}${value.code ? ` (${value.code})` : ''}${value.purged ? `; purged: ${value.purged.backups ?? 0} backup(s), ${value.purged.idempotency ?? 0} ledger entr(ies)` : ''}`)
        if (value.tombstones) {
          const report = value.tombstones
          lines.push(`tombstones: ${report.count} block(s) deleted locally and not importable${report.note ? `; ${report.note}` : ''}`)
          for (const entry of report.entries.slice(0, 8)) lines.push(`  ${entry.id} (${entry.note})`)
        }
        if (value.health) {
          const report = value.health
          lines.push(`health: ${report.pending} pending, ${report.dead} dead, ${report.quarantined} quarantined, ${report.idempotencyEntries} idempotency key(s)`)
          for (const row of report.notes.slice(0, 5)) lines.push(`  ${row.note}: ${row.pending} pending, ${row.dead} dead${row.due ? `, ${row.due} due` : ''}`)
        }
        if (value.would) lines.push(`would: import ${value.would.import.length}, append ${value.would.append.length}, refuse ${value.would.refuse.length}`)
        if (value.content) lines.push(value.content.slice(0, 2000))
        if (value.note) lines.push(value.note)
        if (value.remote !== null && typeof value.remote === 'object') {
          const remote = value.remote
          // Only the "test" action answers with the remote's capability map. A
          // sync/read result is also an object with ok:true, and printing
          // "server — 0 tool(s)" for it told the operator the vault was empty.
          if (remote.ok === true && (remote.mapped !== undefined || Array.isArray(remote.tools))) {
            const server = remote.server ?? {}
            const append = remote.mapped?.append?.tool ?? 'none'
            const read = remote.mapped?.read?.tool ?? 'none'
            lines.push(`remote: ${server.name ?? 'server'} ${server.version ?? ''} — ${remote.tools?.length ?? 0} tool(s), append: ${append}, read: ${read}`)
            if (append === 'none' || read === 'none') lines.push('remote: one capability is missing, so a mirror would refuse to guess a tool name')
          } else if (remote.ok !== true) {
            lines.push(`remote: ${remote.reason ?? 'failed'}${remote.auth === 'rejected' ? ' (the key was rejected)' : ''} — ${remote.note ?? ''}`)
          }
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    timeoutMs: 15_000,
    async execute(args, exec) {
      // The read/append/sync/queue actions address one note; diagnostics and the
      // remote checks do not. Refusing here keeps a missing name a clear error
      // instead of a TypeError in the middle of a vault call.
      if (['append', 'read', 'sync', 'queue', 'delete-remote'].includes(args.action) && (typeof args.name !== 'string' || args.name === '')) {
        throw new Error(`action "${args.action}" needs a note name`)
      }
      // Which workspace is asking: that decides the notes folder, so a second
      // project cannot append into the first project's note.
      let workspaceDirectory = ''
      try {
        workspaceDirectory = ctx.workingDirectory.get(exec.agent.session)
      } catch {
        workspaceDirectory = ''
      }
      const workspaceFolders = config.workspaceScopedStorage !== false
      if (args.action === 'test') {
        const scopedVault = vaultPathFor({
          vaultPath: config.obsidianVaultPath,
          directory: workspaceDirectory,
          workspaceFolders,
        })
        const remote = await testConnection({
          config: { ...config, obsidianVaultPath: scopedVault },
        })
        return {
          action: 'test',
          path: '',
          created: false,
          bytes: 0,
          truncated: false,
          content: null,
          status: remote.ok ? 'ok' : 'failed',
          code: remote.ok ? 'ok' : String(remote.reason ?? 'remote-failed'),
          retryable: remote.ok ? false : true,
          note: remote.ok ? 'the remote accepted the key' : 'the remote is not usable yet',
          remote: { ...remote, workspace: workspaceDirectory, vaultPath: scopedVault },
        }
      }
      // The mirror and knowledge fields share one row; read it once.
      const live = await liveSettings(ctx, config)
      const knowledgeConfig = { ...config, ...live.knowledge, ...live.mirror }
      const status = resolveKnowledgeDirectory({
        enabled: knowledgeConfig.knowledgeEnabled,
        dir: knowledgeConfig.knowledgeDir,
        directory: workspaceDirectory,
        workspaceFolders,
      })
      const root = status.dir === '' ? defaultKnowledgeDirectory() : status.dir
      // A restart should not wait for the next sync: any knowledge call re-arms
      // the scheduler and retries what is already due, if the layer is on.
      if (status.enabled) {
        await armQueueRetries(knowledgeConfig, root, vaultPathFor({ vaultPath: knowledgeConfig.obsidianVaultPath, directory: workspaceDirectory, workspaceFolders }))
      }
      if (args.action === 'diagnostics') {
        const report = await describeKnowledge({ enabled: status.enabled, directory: root, config: knowledgeConfig, workspaceFolders })
        return {
          action: 'diagnostics',
          path: root,
          created: false,
          bytes: 0,
          truncated: false,
          content: null,
          status: 'ok',
          code: report.enabled ? (report.writable ? 'ok' : 'not-writable') : 'disabled',
          retryable: false,
          nextActions: nextActions({ status: 'ok', code: report.enabled ? (report.writable ? 'ok' : 'not-writable') : 'disabled' }),
          note: report.note,
          diagnostics: report,
          remote: null,
        }
      }
      if (!status.enabled) throw new Error('the knowledge layer is disabled: turn on knowledge notes in the plugin settings')
      if (args.action === 'delete-remote') {
        // Deleting is destructive and never follows a local delete automatically.
        // The action is explicit, one note at a time, inside the scoped vault
        // folder; the blocks that note carried become tombstones so a vault copy
        // reappearing later cannot resurrect them.
        const scopedVault = vaultPathFor({
          vaultPath: knowledgeConfig.obsidianVaultPath,
          directory: workspaceDirectory,
          workspaceFolders,
        })
        let purged = { backups: 0, idempotency: 0 }
        const outcome = await deleteRemoteNote({
          config: knowledgeConfig,
          noteName: args.name,
          vaultPath: scopedVault,
          confirm: args.confirm === true,
          fetchImpl: knowledgeConfig.fetchImpl,
          signal: exec.signal,
        })
        if (outcome.deleted || outcome.missing) {
          const noteKey = args.name.replace(/\.md$/i, '')
          const seen = await readSeen(root, noteKey)
          const entries = Object.entries(seen.blocks ?? {}).map(([id, hash]) => ({ id, hash, note: noteKey }))
          if (entries.length > 0) await addTombstones(root, entries)
          await writeSeen(root, noteKey, {}, null)
          // Nothing of a deleted note should survive in plugin state: its
          // pre-import snapshots and ledger entries hold the text the operator
          // asked to remove. The marker stops the next sync from recreating it.
          purged = await forgetNoteEverywhere(root, noteKey, { path: outcome.path })
        }
        const ok = outcome.deleted === true || outcome.missing === true
        return {
          action: 'delete-remote',
          path: outcome.path,
          created: false,
          bytes: 0,
          truncated: false,
          content: null,
          status: ok ? 'ok' : 'failed',
          code: outcome.reason,
          retryable: false,
          note: outcome.note ?? (outcome.deleted ? 'the vault note was deleted' : null),
          deleted: outcome.deleted === true,
          purged,
          nextActions: outcome.reason === 'confirmation-required'
            ? ['call again with confirm: true if this note should really be deleted from the vault']
            : [],
          remote: null,
        }
      }
      if (args.action === 'tombstones') {
        const all = await readTombstones(root)
        const noteName = (args.name ?? '').replace(/\.md$/i, '')
        const entries = Object.entries(all)
          .filter(([, entry]) => entry.note === noteName || noteName === '')
          .map(([id, entry]) => ({ id, note: entry.note, hash: entry.hash, at: entry.at }))
        return {
          action: 'tombstones',
          path: `${root}/${noteName}`,
          created: false,
          bytes: 0,
          truncated: false,
          content: null,
          status: 'ok',
          code: entries.length === 0 ? 'no-tombstones' : 'tombstones',
          retryable: false,
          nextActions: entries.length === 0 ? ['nothing was deleted locally'] : ['a sync with forgetTombstones:true re-allows importing these blocks for this note'],
          note: entries.length === 0 ? 'no block is blocked from import' : `${entries.length} block(s) stay out of this note until forgotten`,
          tombstones: { note: noteName, count: entries.length, entries },
          remote: null,
        }
      }
      if (args.action === 'health') {
        const report = await healthReport(root, config)
        return {
          action: 'health',
          path: root,
          created: false,
          bytes: 0,
          truncated: false,
          content: null,
          status: report.ok ? 'ok' : 'partial',
          code: report.ok ? 'healthy' : 'pending-blocks',
          retryable: report.pending > 0,
          nextActions: report.pending > 0
            ? ['call action "sync" for each note listed here; the retry timer (obsidianRetryMinutes) is the automatic path']
            : ['nothing is waiting for the vault'],
          note: report.note,
          health: report,
          remote: null,
        }
      }
      if (args.action === 'queue') {
        const notePath = `${root}/${args.name.endsWith('.md') ? args.name : `${args.name}.md`}`
        const queue = await readQueue(queuePath(root, notePath))
        const report = describeQueue(queue, Date.now())
        return {
          action: 'queue',
          path: notePath,
          created: false,
          bytes: 0,
          truncated: false,
          content: null,
          status: 'ok',
          code: report.records.length === 0 ? 'queue-empty' : 'queue-records',
          retryable: report.pending > 0,
          nextActions: report.pending > 0
            ? ['call action "sync" with this note name; a pending block is re-read from the local note and retried then']
            : ['nothing to do; no failed block is waiting for this note'],
          note: report.note,
          queue: report,
          remote: null,
        }
      }
      if (args.action === 'retry') {
        const live = await liveSettings(ctx, config)
        const effectiveConfig = { ...config, ...live.mirror }
        const scopedVault = vaultPathFor({ vaultPath: effectiveConfig.obsidianVaultPath, directory: workspaceDirectory, workspaceFolders: effectiveConfig.workspaceScopedStorage !== false })
        const report = await retryQueuedNotes({
          root,
          config: effectiveConfig,
          vaultPath: scopedVault,
          now: Date.now(),
          sync: (options) => syncNote({ ...options, signal: exec?.signal, fetchImpl: effectiveConfig.fetchImpl }),
        })
        const pending = report.failed > 0 || report.missing > 0
        return {
          action: 'retry',
          path: '',
          created: false,
          bytes: 0,
          truncated: false,
          content: null,
          status: pending ? 'partial' : 'ok',
          code: report.retried > 0 ? 'retried' : report.failed > 0 ? 'retry-failed' : report.missing > 0 ? 'missing-source' : 'nothing-due',
          retryable: report.failed > 0,
          nextActions: report.retried > 0
            ? ['nothing more to do for the notes that retried; check action "queue" for any note that stayed failed']
            : report.failed > 0
              ? ['the vault refused again; action "queue" names the reason for each note']
              : report.missing > 0
                ? ['a queued note no longer exists locally; restore it or call action "tombstones"']
                : ['no queue record is due; nothing to retry'],
          note: report.remaining === 0
            ? 'no note has a due queue record'
            : `${report.retried} note(s) retried, ${report.failed} failed, ${report.missing} missing locally`,
          retry: report,
          remote: null,
        }
      }
      if (args.action === 'append') {
        // `config` is the copy the Host loaded at startup; the card and the
        // settings tool can change the mirror mode or the writer name after
        // that. Read the live row before deciding whether and where to mirror.
        const live = await liveSettings(ctx, config)
        const effectiveConfig = { ...config, ...live.mirror }
        const result = await appendNote({ root, name: args.name, title: args.title, body: args.body, tags: args.tags, source: args.source, idempotencyKey: args.idempotencyKey })
        // A replay appended nothing, so there is nothing to mirror (and the
        // ledger no longer stores the block text to hand back). Only a fresh
        // append mirrors its block.
        const mirrored = result.duplicate === true
          ? { attempted: false, ok: false, skipped: true, reason: 'replayed' }
          : effectiveConfig.obsidianMirror === 'append'
            ? await mirrorNote({
                config: effectiveConfig,
                noteName: args.name,
                blockText: result.block,
                vaultPath: vaultPathFor({ vaultPath: effectiveConfig.obsidianVaultPath, directory: workspaceDirectoryOf(exec), workspaceFolders: effectiveConfig.workspaceScopedStorage !== false }),
                signal: exec.signal,
                fetchImpl: effectiveConfig.fetchImpl,
              })
            : { attempted: false, ok: false, skipped: false, reason: 'mirror-off' }
        const outcome = appendStatus(result, mirrored)
        return {
          action: 'append',
          path: result.path,
          created: result.created,
          bytes: result.bytes,
          truncated: false,
          content: null,
          status: outcome.status,
          code: outcome.code,
          retryable: outcome.retryable,
          nextActions: nextActions(outcome),
          note: `${result.duplicate ? 'replayed from the idempotency ledger, nothing appended' : result.created ? 'note created' : 'block appended'}${mirrored.ok === true ? ', mirrored' : mirrored.attempted === true ? `, mirror ${mirrored.reason ?? 'failed'}` : ', mirror off'}`,
          remote: mirrored,
        }
      }
      if (args.action === 'sync') {
        // The sync reads the note itself, inside its per-note lock; reading it
        // here as well would reopen the append-versus-sync window.
        const live = await liveSettings(ctx, config)
        const result = await syncNote({
          config: { ...config, ...live.mirror },
          root,
          noteName: args.name,
          vaultPath: vaultPathFor({ vaultPath: config.obsidianVaultPath, directory: workspaceDirectory, workspaceFolders }),
          signal: exec.signal,
          fetchImpl: config.fetchImpl,
          dryRun: args.dryRun === true,
          forgetTombstones: args.forgetTombstones === true,
          allowRecreate: args.allowRecreate === true,
        })
        if (result.queued > 0) {
          await armQueueRetries(
            { ...knowledgeConfig, ...live.mirror },
            root,
            vaultPathFor({ vaultPath: config.obsidianVaultPath, directory: workspaceDirectory, workspaceFolders }),
          )
        }
        const noteName = args.name.endsWith('.md') ? args.name : `${args.name}.md`
        const outcome = syncStatus(result)
        const plan = result.would
        return {
          action: 'sync',
          path: `${root}/${noteName}`,
          created: false,
          bytes: 0,
          truncated: result.truncated === true,
          content: null,
          status: outcome.status,
          code: outcome.code,
          retryable: outcome.retryable,
          nextActions: nextActions(outcome),
          would: plan ?? null,
          refused: result.refused ?? [],
          tombstoned: result.tombstoned ?? [],
          note: result.dryRun === true && plan !== null
            ? `dry run: would import ${plan.import.length}, append ${plan.append.length}, refuse ${plan.refuse.length}; nothing was written`
            : result.ok
              ? `imported ${result.imported.length}, appended ${result.appended.length}, ${result.conflicts.length} conflict(s), ${result.queued} queued${result.tombstoned?.length ? `, ${result.tombstoned.length} tombstoned` : ''}`
              : `${result.reason}: ${result.note ?? ''}`,
          remote: result,
        }
      }
      if (args.action === 'read') {
        const result = await readNote({ root, name: args.name })
        const outcome = readStatus(result)
        return { action: 'read', path: result.path, created: false, bytes: result.bytes, truncated: result.truncated, content: result.content, status: 'ok', code: outcome.code, retryable: false, nextActions: nextActions({ status: 'ok', code: outcome.code }), note: null, remote: null }
      }
      throw new Error('action must be append, read, sync, retry, queue, health, tombstones, delete-remote, test or diagnostics')
    },
  }))

  registerGeneral(defineTool({
    name: 'unreal_mcp',
    description:
      'Reach both Unreal editor MCP servers from this plugin: Monolith on 9316 (one _query tool per namespace, such as blueprint_query and editor_query) and Epic\'s official ModelContextProtocol server (port discovered from the open project; 8000 is only the default; three meta-tools: list_toolsets, describe_toolset, call_tool). Actions: status reports both endpoints without failing when one is closed; start-epic sends the one fixed editor command ModelContextProtocol.StartServer <port> (requires mcpAllowMutations) and waits up to 8 s for the endpoint; list returns Monolith tool names or Epic toolsets; describe reads one tool schema or one toolset description; instructions returns the routing and safety rules an agent should follow before calling either server. Calling a tool is the separate gated tool unreal_mcp_call.',
    parameters: {
      action: { type: 'string', required: true, description: 'status, start-epic, list, describe or instructions.' },
      server: { type: 'string', description: 'monolith or epic. Required for list and describe.' },
      name: { type: 'string', description: 'Tool name for monolith, toolset name for epic; required for describe.' },
      directory: { type: 'string', description: 'Project directory for action "status"; the default is the agent workspace.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string' },
          servers: { type: 'json' },
          reachable: { type: 'boolean' },
          project: { type: 'json' },
          epic: { type: 'json' },
          server: nullableString(),
          name: nullableString(),
          kind: nullableString(),
          count: { type: 'integer' },
          tools: { type: 'json' },
          toolsets: { type: 'json' },
          text: nullableString(),
          note: nullableString(),
          started: { type: 'boolean' },
          port: { type: 'integer' },
          reason: nullableString(),
          url: nullableString(),
        },
      },
      render: (_args, value) => {
        const lines = []
        if (value.action === 'status') {
          for (const row of Array.isArray(value.servers) ? value.servers : []) {
            lines.push(`${row.reachable ? 'up' : 'down'} ${row.server} ${row.url} — ${row.reachable ? `${row.tools} tool(s)` : row.note}`)
          }
          if (lines.length === 0) lines.push('no MCP endpoint answered')
          if (value.epic) lines.push(epicStartHint({ reachable: value.epic.reachable }, value.epic.port === null ? null : { port: value.epic.port, autoStart: value.epic.autoStart === true }))
          if (value.project) {
            const project = value.project
            if (project.expected === null && project.actual === null) {
              lines.push('project: could not read the workspace project or the editor project')
            } else if (project.match === true) {
              lines.push(`project: ${project.actual} (matches the workspace)`)
            } else if (project.match === false) {
              lines.push(`project: MISMATCH — the editor has ${project.actual ?? 'an unreadable project'} open, the workspace is ${project.expected ?? 'unknown'}`)
            } else {
              lines.push(`project: workspace ${project.expected ?? 'unknown'}, editor ${project.actual ?? 'unknown'}`)
            }
          }
          return [{ type: 'text', text: lines.join('\n') }]
        }
        if (value.action === 'start-epic') {
          if (value.reason === 'already-up' || value.started === true) {
            lines.push(`epic: ${value.reason === 'already-up' ? 'already up' : 'started'} at ${value.url ?? ''} — ${value.count ?? 0} tool(s)`)
          } else {
            lines.push(`epic: NOT started — ${value.note ?? 'no reason was reported'}`)
          }
          return [{ type: 'text', text: lines.join('\n') }]
        }
        if (value.action === 'instructions') return [{ type: 'text', text: value.text ?? '' }]
        if (value.action === 'list') {
          lines.push(`${value.server}: ${value.count} ${value.kind ?? 'item(s)'} from ${value.count === 0 ? 'an empty answer' : 'the server'}`)
          for (const row of Array.isArray(value.tools) ? value.tools : []) lines.push(`- ${row.name}: ${row.description}`)
          for (const row of Array.isArray(value.toolsets) ? value.toolsets : []) lines.push(`- ${row.name}: ${row.description}`)
          return [{ type: 'text', text: lines.join('\n') }]
        }
        lines.push(`${value.server}/${value.name ?? ''}`)
        if (value.text) lines.push(value.text)
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    timeoutMs: 20_000,
    async execute(args, exec) {
      if (args.action === 'instructions') {
        return { action: 'instructions', servers: null, reachable: false, project: null, server: null, name: null, kind: null, count: 0, tools: null, toolsets: null, text: MCP_INSTRUCTIONS, note: null }
      }
      if (args.action === 'status') {
        let directory = null
        try {
          directory = projectDirectory(args, exec)
        } catch {
          directory = null
        }
        await discoverEpicEndpoint(directory)
        const status = await mcpHub.status()
        let expected = null
        try {
          const file = directory === null ? null : findProjectFile(directory)
          if (file !== null) expected = (file.replace(/\\/g, '/').split('/').pop() ?? '').replace(/\.uproject$/i, '')
        } catch {
          expected = null
        }
        const endpoint = typeof directory === 'string' && directory !== '' ? epicMcpEndpoint(directory) : null
        const epicRow = status.servers.find((row) => row.server === 'epic') ?? null
        const epic = { port: endpoint?.port ?? null, autoStart: endpoint?.autoStart ?? null, source: epicRow?.source ?? null, reachable: epicRow?.reachable === true }
        const actual = typeof status.project?.name === 'string' ? status.project.name : null
        const project = {
          expected,
          actual,
          match: expected !== null && actual !== null ? expected.toLowerCase() === actual.toLowerCase() : null,
          note: status.project?.note ?? '',
        }
        return { action: 'status', servers: status.servers, reachable: status.reachable, project, epic, server: null, name: null, kind: null, count: 0, tools: null, toolsets: null, text: null, note: null }
      }
      if (args.action === 'start-epic') {
        let directory = null
        try {
          directory = projectDirectory(args, exec)
        } catch {
          directory = null
        }
        await discoverEpicEndpoint(directory)
        let expected = null
        try {
          const file = directory === null ? null : findProjectFile(directory)
          if (file !== null) expected = (file.replace(/\\/g, '/').split('/').pop() ?? '').replace(/\.uproject$/i, '')
        } catch {
          expected = null
        }
        const started = await mcpHub.startEpic({ expectedProject: expected })
        return {
          action: 'start-epic',
          servers: null,
          reachable: started.started === true || started.reason === 'already-up',
          project: null,
          server: 'epic',
          name: null,
          kind: null,
          count: started.tools ?? 0,
          tools: null,
          toolsets: null,
          text: started.note ?? null,
          note: started.note ?? null,
          started: started.started === true,
          port: started.port ?? 0,
          reason: started.reason ?? null,
          url: started.url ?? null,
        }
      }
      if (args.action === 'list') {
        await discoverEpicEndpoint(discoveryDirectory(exec))
        const listed = await mcpHub.list(String(args.server ?? ''))
        return {
          action: 'list',
          servers: null,
          reachable: true,
          project: null,
          server: listed.server,
          name: null,
          kind: listed.kind,
          count: listed.count,
          tools: listed.tools ?? null,
          toolsets: listed.toolsets ?? null,
          text: listed.text,
          note: null,
        }
      }
      if (args.action === 'describe') {
        await discoverEpicEndpoint(discoveryDirectory(exec))
        const described = await mcpHub.describe(String(args.server ?? ''), String(args.name ?? ''))
        return {
          action: 'describe',
          servers: null,
          reachable: true,
          project: null,
          server: described.server,
          name: described.name,
          kind: null,
          count: 0,
          tools: null,
          toolsets: null,
          text:
            described.inputSchema === undefined || described.inputSchema === null
              ? described.text
              : `${described.text}\n\n${JSON.stringify(described.inputSchema, null, 2)}`,
          note: null,
        }
      }
      throw new Error('action must be status, start-epic, list, describe or instructions')
    },
  }))

  registerDevelopment(defineTool({
    name: 'unreal_mcp_call',
    description:
      'Call one tool on an Unreal editor MCP server through this plugin. Monolith calls name the tool (for example editor_query) and pass its own arguments. Epic official calls need the toolset and the tool name from the action "list" output, and pass the tool\'s arguments as a JSON object, because Epic exposes only the call_tool dispatcher. A call is never replayed after the server says the session expired: retry deliberately, since the editor may already have run it. Safety: read-only by default. Monolith calls must be on the plugin read-only allowlist, Epic calls must be on the generated read allowlist (exact toolset + tool pairs), and editor_query.run_python is never forwarded (use unreal_python_execute). Set mcpAllowMutations on the settings row for mutations. The transport deadline is mcpTimeoutMs (default 60 s, max 110 s); the tool gives up after 120 s so that deadline is reported first.',
    parameters: {
      server: { type: 'string', required: true, description: 'monolith or epic.' },
      tool: { type: 'string', required: true, description: 'Monolith tool name, or the Epic tool name (with toolset).' },
      toolset: { type: 'string', description: 'Epic only: the toolset name exactly as the list action reported it.' },
      arguments: { type: 'string', description: 'Optional tool arguments as a JSON object, for example {"action":"get_viewport_info"}.' },
      source: { type: 'string', description: 'Who asked for this call: "agent" (default), "user", "external", or an agent id such as "agent:pr-reviewer". Only an agent source can satisfy the verification lane.' },
      mode: { type: 'string', description: 'What the call is for: "inspection" (default), "verification" (a read-back that proves behaviour), or "mutation". A reviewer agent stays in the review lane even with verification here.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          server: { type: 'string' },
          tool: { type: 'string' },
          toolset: nullableString(),
          text: { type: 'string' },
          result: { type: 'json' },
          note: nullableString(),
        },
      },
      render: (_args, value) => {
        const head = value.toolset ? `${value.server}/${value.toolset}.${value.tool}` : `${value.server}/${value.tool}`
        return [{ type: 'text', text: value.text === '' ? `${head}: the tool returned no text` : `${head}\n${value.text}` }]
      },
    },
    timeoutMs: 120_000,
    async execute(args, exec) {
      const callId = `mcp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      const source = args.source ?? 'agent'
      const mode = args.mode ?? 'inspection'
      provenance.record({ callId, type: 'start', tool: 'unreal_mcp_call', source, mode, session: exec?.agent?.session?.id ?? null })
      let parsed = {}
      if (typeof args.arguments === 'string' && args.arguments.trim() !== '') {
        try {
          parsed = JSON.parse(args.arguments)
        } catch {
          throw new Error('arguments must be a JSON object, for example {"action":"get_viewport_info"}')
        }
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('arguments must be a JSON object')
        }
      }
      let result
      try {
        if (String(args.server ?? '') === 'epic') await discoverEpicEndpoint(discoveryDirectory(exec))
        result = await mcpHub.call(String(args.server ?? ''), String(args.tool ?? ''), parsed, {
        toolset: typeof args.toolset === 'string' ? args.toolset : undefined,
        toolName: typeof args.tool === 'string' ? args.tool : undefined,
        signal: exec.signal,
        })
      } catch (error) {
        provenance.record({ callId, type: 'end', tool: 'unreal_mcp_call', source, mode, session: exec?.agent?.session?.id ?? null, result: { ok: false, risk: null, error: String(error?.code ?? 'raised') }, done: true })
        throw error
      }
      provenance.record({
        callId,
        type: 'end',
        tool: 'unreal_mcp_call',
        source,
        mode,
        session: exec?.agent?.session?.id ?? null,
        result: { ok: true, verified: mode === 'verification', risk: null },
        done: true,
      })
      return result
    },
  }))

if (config.promptSection) {
  ctx.systemPrompt.section({
    name: 'plugin:unreal-python-api',
    order: 350,
    text:
      scope.scope === 'anywhere' && scope.exclude.length === 0
        ? `Unreal Python API (published 5.8 documentation): unreal_python_tools_list and unreal_python_search find documented symbols, unreal_python_syntax returns their exact signatures and parameters, unreal_python_tool_builder scaffolds a tool from verified symbols in one of four styles — a ToolsetRegistry toolset, an editor script, MCP tool descriptors with their Python handlers, or a DSH tool module built on defineTool, unreal_python_execute runs Python in the editor under a risk class R0-R4 (R3/R4 need an explicit confirm and every class above R1 needs an expect expression), unreal_engine_detect reports the project, installation and running-editor versions separately with any conflict, unreal_project_inspect returns a read-only module, plugin and indexed-asset inventory through Monolith, unreal_project_scout reads the live project index (type, stats, search, references to depth 3, audit), unreal_runtime_capabilities asks the running editor which Python symbols actually exist there, unreal_python_settings reads or changes this plugin's own settings row, and unreal_knowledge_note appends a dated block to the configured notes folder. unreal_mcp reads the editor MCP gateway built into this plugin (Monolith on 9316 and Epic's official server (discovered port, 8000 default) — status, tool and toolset lists, one schema, or the routing instructions), and unreal_mcp_call performs one call on either server, so editor actions no longer need a separate MCP row. Documentation coverage and runtime capability are separate answers. Documentation root: ${docBaseUrl}`
        : `Unreal Python API (published 5.8 documentation): this plugin's tools — unreal_python_tools_list, unreal_python_search, unreal_python_syntax, unreal_python_tool_builder, unreal_python_execute, unreal_python_settings, unreal_engine_detect, unreal_project_inspect, unreal_project_scout, unreal_runtime_capabilities, unreal_knowledge_note, unreal_mcp and unreal_mcp_call — are available only inside ${describeScope(scope)}, so an unrelated workspace shows none of them (the plugin card edits the settings row with no gate). unreal_runtime_capabilities asks the running editor which symbols actually exist, which is a separate answer from documentation coverage. Documentation root: ${docBaseUrl}`,
  })
  }
}
