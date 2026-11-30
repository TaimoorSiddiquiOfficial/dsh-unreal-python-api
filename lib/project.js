/**
 * Read-only project inventory.
 *
 * Two kinds of truth are kept apart and labelled:
 *   - what the project *declares* (`.uproject`, `Source/`, `Plugins/`), read from
 *     the filesystem without loading the editor;
 *   - what the editor *indexed* (asset counts, symbol counts, tags), read from
 *     Monolith inside the running editor.
 *
 * When the editor is unreachable the declared half is still returned, and the
 * indexed half is `null` with the exact error. Nothing is invented to fill the
 * gap.
 *
 * @module
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { findProjectFile, readUproject } from './engine.js'

/** Files per module before the scan stops counting (a safety bound, not a total). */
const MODULE_FILE_CAP = 5000

/** `.uplugin` files visited below the project's plugins directory. */
const PLUGIN_SCAN_CAP = 500

/** Depth below `Plugins/` that is searched for `.uplugin` files. */
const PLUGIN_SCAN_DEPTH = 6

/**
 * Count source files below a directory, bounded.
 *
 * @param {string} directory
 * @returns {{ files: number, truncated: boolean }}
 */
function countSourceFiles(directory) {
  let files = 0
  const stack = [{ path: directory, depth: 0 }]
  while (stack.length > 0) {
    const current = stack.pop()
    if (!current) continue
    let entries
    try {
      entries = readdirSync(current.path, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (current.depth < PLUGIN_SCAN_DEPTH) stack.push({ path: join(current.path, entry.name), depth: current.depth + 1 })
        continue
      }
      if (!entry.isFile()) continue
      if (entry.name.endsWith('.h') || entry.name.endsWith('.cpp') || entry.name.endsWith('.cs')) {
        files += 1
        if (files >= MODULE_FILE_CAP) return { files, truncated: true }
      }
    }
  }
  return { files, truncated: false }
}

/**
 * Count plugin descriptors below `Plugins/`, bounded.
 *
 * @param {string} directory
 */
function scanPlugins(directory) {
  /** @type {string[]} */
  const names = []
  let truncated = false
  const stack = [{ path: directory, depth: 0 }]
  while (stack.length > 0) {
    const current = stack.pop()
    if (!current) continue
    let entries
    try {
      entries = readdirSync(current.path, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (current.depth < PLUGIN_SCAN_DEPTH) {
          stack.push({ path: join(current.path, entry.name), depth: current.depth + 1 })
        }
        continue
      }
      if (!entry.isFile() || !entry.name.endsWith('.uplugin')) continue
      names.push(entry.name.replace(/\.uplugin$/, ''))
      if (names.length >= PLUGIN_SCAN_CAP) {
        truncated = true
        return { count: names.length, names, truncated }
      }
    }
  }
  return { count: names.length, names, truncated }
}

/**
 * Split Monolith's `level_index_state` into a state and its detail.
 *
 * @param {unknown} value
 */
function readIndexHealth(value) {
  if (typeof value !== 'string' || value === '') return null
  const separator = value.indexOf(':')
  if (separator === -1) return { state: value, detail: '' }
  return { state: value.slice(0, separator).trim(), detail: value.slice(separator + 1).trim() }
}

/**
 * Collect the inventory of one project directory.
 *
 * @param {{
 *   directory: string,
 *   client: ReturnType<import('./monolith.js').createMonolithClient>,
 * }} input
 */
export async function inspectProject(input) {
  const directory = input.directory
  const file = findProjectFile(directory)
  if (!file) {
    throw new Error(`no .uproject file found in ${directory}`)
  }
  const project = readUproject(file)

  const sourceRoot = join(directory, 'Source')
  const modules = project.modules.map((module) => {
    // Unreal accepts two source layouts: one directory per module
    // (Source/<Module>/) or the module's files flat in Source/ (Source/<Module>.cpp …).
    const moduleDirectory = join(sourceRoot, module.name)
    if (existsSync(moduleDirectory)) {
      const counted = countSourceFiles(moduleDirectory)
      return {
        name: module.name,
        type: module.type,
        loadingPhase: module.loadingPhase,
        sourceDirectory: moduleDirectory,
        sourceLayout: 'directory',
        sourceFiles: counted.files,
        sourceFilesTruncated: counted.truncated,
      }
    }
    let files = 0
    for (const extension of ['.h', '.cpp', '.cs', '.Build.cs']) {
      if (existsSync(join(sourceRoot, `${module.name}${extension}`))) files += 1
    }
    const flat = files > 0
    return {
      name: module.name,
      type: module.type,
      loadingPhase: module.loadingPhase,
      sourceDirectory: flat ? sourceRoot : null,
      sourceLayout: flat ? 'flat' : null,
      sourceFiles: files,
      sourceFilesTruncated: false,
    }
  })

  const pluginsDirectory = join(directory, 'Plugins')
  const onDisk = existsSync(pluginsDirectory) ? scanPlugins(pluginsDirectory) : { count: 0, names: [], truncated: false }
  const declared = project.plugins
  const declaredNames = new Set(declared.map((plugin) => plugin.name))
  const unlistedOnDisk = onDisk.names.filter((name) => !declaredNames.has(name))

  /** @type {{ connected: boolean, projectName: string | null, engineVersion: string | null, serverVersion: string | null, actions: number | null, error: { code: string, message: string } | null }} */
  let editor = {
    connected: false,
    projectName: null,
    engineVersion: null,
    serverVersion: null,
    actions: null,
    error: null,
  }
  /** @type {Record<string, number> | null} */
  let index = null
  /** @type {{ state: string, detail: string } | null} */
  let indexHealth = null

  try {
    const status = await input.client.status()
    editor = {
      connected: true,
      projectName: typeof status?.project_name === 'string' ? status.project_name : null,
      engineVersion: typeof status?.engine_version === 'string' ? status.engine_version : null,
      serverVersion: typeof status?.version === 'string' ? status.version : null,
      actions: typeof status?.total_actions === 'number' ? status.total_actions : null,
      error: null,
    }
    const stats = await input.client.callReadOnly('project_query', { action: 'get_stats', params: {} })
    const values = stats?.stats
    if (values && typeof values === 'object') {
      index = {}
      for (const [key, value] of Object.entries(values)) {
        if (typeof value === 'number') index[key] = value
        if (key === 'level_index_state') indexHealth = readIndexHealth(value)
      }
    }
  } catch (error) {
    editor.error = {
      code: error?.code ?? 'error',
      message: error instanceof Error ? error.message : String(error),
    }
    index = null
    indexHealth = null
  }

  return {
    directory,
    project: {
      file: project.file,
      name: (project.file.split(/[\\/]/).pop() ?? '').replace(/\.uproject$/i, ''),
      engineAssociation: project.engineAssociation,
      description: project.description,
      modules,
    },
    plugins: {
      declared,
      onDisk: { count: onDisk.count, truncated: onDisk.truncated, unlisted: unlistedOnDisk },
    },
    editor,
    index,
    indexHealth,
    provenance: {
      modules: 'uproject + Source/',
      plugins: 'uproject + Plugins/*.uplugin',
      contentCounts: editor.connected ? 'monolith index' : null,
      editor: editor.connected ? 'monolith server' : null,
    },
    readOnly: true,
  }
}

/** Re-exported for callers that only need to know whether a path is a directory. */
export function directoryExists(path) {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/** Read the `.uproject` text directly (used by tests and callers that verify parsing). */
export function readProjectText(file) {
  return readFileSync(file, 'utf8')
}
