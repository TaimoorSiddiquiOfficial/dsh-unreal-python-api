/**
 * Engine discovery: what the project file asks for, what is actually installed,
 * and what the running editor reports.
 *
 * The three answers are deliberately kept apart. A project pinned to `5.8` can
 * open in an editor built from `5.7`, and Epic publishes the Python API for one
 * engine version only, so merging them into a single "version" would hide the
 * exact mismatch this module exists to report.
 *
 * @module
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { engineVersionFromBuildString } from './monolith.js'

/** Versions whose Python API inventory Epic publishes. Verified 2026-11-30. */
export const DOCUMENTED_ENGINE_VERSIONS = ['5.8']

/** Where the Launcher records installed engines on Windows. */
export const LAUNCHER_MANIFEST_PATH = 'C:\\ProgramData\\Epic\\UnrealEngineLauncher\\LauncherInstalled.dat'

/**
 * Strip `//` and block comments that Unreal tolerates in its JSON assets.
 *
 * @param {string} text
 */
export function stripJsonComments(text) {
  let out = ''
  let inString = false
  let inLine = false
  let inBlock = false
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    const next = text[index + 1]
    if (inLine) {
      if (char === '\n') {
        inLine = false
        out += char
      }
      continue
    }
    if (inBlock) {
      if (char === '*' && next === '/') {
        inBlock = false
        index += 1
      }
      continue
    }
    if (inString) {
      out += char
      if (char === '\\') {
        out += next ?? ''
        index += 1
      } else if (char === '"') {
        inString = false
      }
      continue
    }
    if (char === '"') {
      inString = true
      out += char
      continue
    }
    if (char === '/' && next === '/') {
      inLine = true
      index += 1
      continue
    }
    if (char === '/' && next === '*') {
      inBlock = true
      index += 1
      continue
    }
    out += char
  }
  return out
}

/**
 * Parse a `.uproject` document.
 *
 * @param {string} text
 * @param {string} [file] Used in error messages.
 */
export function parseUproject(text, file = '.uproject') {
  let document
  try {
    document = JSON.parse(stripJsonComments(text).trim())
  } catch (error) {
    throw new Error(`cannot parse ${file}: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (document === null || typeof document !== 'object' || Array.isArray(document)) {
    throw new Error(`cannot parse ${file}: the root is not an object`)
  }
  return {
    file,
    fileVersion: typeof document.FileVersion === 'number' ? document.FileVersion : null,
    engineAssociation:
      typeof document.EngineAssociation === 'string' && document.EngineAssociation !== ''
        ? document.EngineAssociation
        : null,
    description: typeof document.Description === 'string' ? document.Description : '',
    modules: Array.isArray(document.Modules)
      ? document.Modules.filter((entry) => entry && typeof entry.Name === 'string').map((entry) => ({
          name: entry.Name,
          type: typeof entry.Type === 'string' ? entry.Type : null,
          loadingPhase: typeof entry.LoadingPhase === 'string' ? entry.LoadingPhase : null,
        }))
      : [],
    plugins: Array.isArray(document.Plugins)
      ? document.Plugins.filter((entry) => entry && typeof entry.Name === 'string').map((entry) => ({
          name: entry.Name,
          enabled: entry.Enabled !== false,
        }))
      : [],
  }
}

/**
 * Find the `.uproject` in a directory, preferring one named after the directory.
 *
 * @param {string} directory
 * @returns {string | null}
 */
export function findProjectFile(directory) {
  // Walk up so a workspace below the project root (Source/, Scripts/) still
  // resolves the project it belongs to. This is discovery, not gating: the
  // scope check in lib/scope.js deliberately inspects only the workspace
  // directory itself (1.64.0).
  let current = directory
  for (let level = 0; level < 12; level += 1) {
    if (typeof current !== 'string' || current === '') return null
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      return null
    }
    const candidates = entries
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.uproject'))
      .map((entry) => entry.name)
    if (candidates.length > 0) {
      const base = current.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? ''
      const preferred = candidates.find((name) => name.toLowerCase() === `${base.toLowerCase()}.uproject`)
      return join(current, preferred ?? candidates[0])
    }
    const parent = dirname(current)
    if (parent === current) return null
    current = parent
  }
  return null
}

/**
 * Read a `.uproject` from disk.
 *
 * @param {string} file
 */
export function readUproject(file) {
  return parseUproject(readFileSync(file, 'utf8'), file)
}

/**
 * Map `5.8.4` from an `AppVersion` such as `5.8.4-58902052+++UE5+Release-5.8-Windows`.
 *
 * @param {unknown} appVersion
 * @returns {string | null}
 */
export function versionFromAppVersion(appVersion) {
  if (typeof appVersion !== 'string') return null
  const match = /^(\d+\.\d+)/.exec(appVersion)
  return match ? match[1] : null
}

/**
 * Parse `LauncherInstalled.dat` into engine-version to install-location pairs.
 *
 * Only the engine artifacts themselves (an `ArtifactId` such as `UE_5.8`) count;
 * the same file lists content packs and plugins that share an install location.
 *
 * @param {string} text
 */
export function parseLauncherManifest(text) {
  let document
  try {
    document = JSON.parse(text)
  } catch (error) {
    throw new Error(`cannot parse the Launcher manifest: ${error instanceof Error ? error.message : String(error)}`)
  }
  const list = Array.isArray(document?.InstallationList) ? document.InstallationList : []
  /** @type {Record<string, { location: string, appVersion: string | null }>} */
  const engines = {}
  for (const entry of list) {
    if (!entry || typeof entry.InstallLocation !== 'string') continue
    const artifact = typeof entry.ArtifactId === 'string' ? entry.ArtifactId : ''
    const appName = typeof entry.AppName === 'string' ? entry.AppName : ''
    const match = /^UE_(\d+\.\d+)$/.exec(artifact) ?? /^UE_(\d+\.\d+)$/.exec(appName)
    if (!match) continue
    const version = match[1]
    const existing = engines[version]
    engines[version] = {
      location: entry.InstallLocation,
      appVersion: typeof entry.AppVersion === 'string' ? entry.AppVersion : (existing?.appVersion ?? null),
    }
  }
  return engines
}

/**
 * Read `Engine/Build/Build.version` from an install.
 *
 * @param {string} engineDirectory
 */
export function readBuildVersion(engineDirectory) {
  const file = join(engineDirectory, 'Engine', 'Build', 'Build.version')
  if (!existsSync(file)) return null
  try {
    const document = JSON.parse(readFileSync(file, 'utf8'))
    return {
      file,
      major: document.MajorVersion ?? null,
      minor: document.MinorVersion ?? null,
      patch: document.PatchVersion ?? null,
      changelist: document.Changelist ?? null,
      branch: typeof document.BranchName === 'string' ? document.BranchName : null,
      version:
        typeof document.MajorVersion === 'number' && typeof document.MinorVersion === 'number'
          ? `${document.MajorVersion}.${document.MinorVersion}`
          : null,
    }
  } catch {
    return null
  }
}

/**
 * Resolve the installation a project's `EngineAssociation` points at.
 *
 * @param {string | null} association
 * @param {{ engines?: Record<string, string>, launcher?: Record<string, { location: string }> }} [sources]
 */
export function resolveInstallation(association, sources = {}) {
  if (!association) return null
  const configured = sources.engines?.[association]
  if (typeof configured === 'string' && configured !== '') {
    return { version: association, path: configured, source: 'config' }
  }
  const launcher = sources.launcher?.[association]
  if (launcher?.location) {
    return { version: association, path: launcher.location, source: 'launcher' }
  }
  return null
}

/**
 * Which engine versions Epic publishes a Python API inventory for.
 *
 * @param {string | null} version
 * @param {string} docBaseUrl
 */
export function documentationCoverage(version, docBaseUrl) {
  const supported = version !== null && DOCUMENTED_ENGINE_VERSIONS.includes(version)
  return {
    status: supported ? 'available' : 'unavailable_for_version',
    version,
    documentedVersions: [...DOCUMENTED_ENGINE_VERSIONS],
    url: docBaseUrl,
    note: supported
      ? 'Epic publishes the Python API inventory for this version.'
      : version === null
        ? 'No engine version was detected, so no documented version can be matched.'
        : `Epic publishes the Python API inventory for ${DOCUMENTED_ENGINE_VERSIONS.join(', ')} only; ${version} has no inventory. Do not treat ${DOCUMENTED_ENGINE_VERSIONS.join(', ')} answers as ${version} answers.`,
  }
}

/**
 * Report every place the three version sources disagree.
 *
 * @param {{ association: string | null, installation: { version: string } | null, editor: { version: string | null } | null }} sources
 * @returns {string[]}
 */
export function detectConflicts(sources) {
  const conflicts = []
  const { association, installation, editor } = sources
  if (association && installation && association !== installation.version) {
    conflicts.push(
      `the project asks for ${association} but the resolved installation is ${installation.version}`,
    )
  }
  const editorVersion = editor?.version ?? null
  if (installation && editorVersion && installation.version !== editorVersion) {
    conflicts.push(
      `the installation is ${installation.version} but the running editor reports ${editorVersion}`,
    )
  }
  if (association && editorVersion && association !== editorVersion) {
    conflicts.push(`the project asks for ${association} but the running editor reports ${editorVersion}`)
  }
  return conflicts
}

/**
 * Collect the project, installation and editor facts in one record.
 *
 * @param {{
 *   directory: string,
 *   engines?: Record<string, string>,
 *   launcherManifestPath?: string,
 *   docBaseUrl: string,
 *   client: ReturnType<import('./monolith.js').createMonolithClient>,
 * }} input
 */
export async function detectEngine(input) {
  const directory = input.directory
  const file = findProjectFile(directory)
  const project = file ? readUproject(file) : null

  let launcher = {}
  const manifestPath = input.launcherManifestPath ?? LAUNCHER_MANIFEST_PATH
  if (existsSync(manifestPath)) {
    try {
      launcher = parseLauncherManifest(readFileSync(manifestPath, 'utf8'))
    } catch {
      launcher = {}
    }
  }

  const installation = resolveInstallation(project?.engineAssociation ?? null, {
    engines: input.engines,
    launcher,
  })
  const buildVersion = installation ? readBuildVersion(installation.path) : null

  /** @type {{ connected: boolean, version: string | null, projectName: string | null, serverVersion: string | null, port: number | null, actions: number | null, error: { code: string, message: string } | null }} */
  let editor = {
    connected: false,
    version: null,
    projectName: null,
    serverVersion: null,
    port: null,
    actions: null,
    error: null,
  }
  try {
    const status = await input.client.status()
    const version = engineVersionFromBuildString(status?.engine_version ?? status?.engineVersion)
    editor = {
      connected: true,
      version,
      projectName: typeof status?.project_name === 'string' ? status.project_name : null,
      serverVersion: typeof status?.version === 'string' ? status.version : null,
      port: typeof status?.server_port === 'number' ? status.server_port : null,
      actions: typeof status?.total_actions === 'number' ? status.total_actions : null,
      error: null,
    }
  } catch (error) {
    editor.error = {
      code: error?.code ?? 'error',
      message: error instanceof Error ? error.message : String(error),
    }
  }

  const documentation = documentationCoverage(
    editor.version ?? buildVersion?.version ?? installation?.version ?? project?.engineAssociation ?? null,
    input.docBaseUrl,
  )
  const conflicts = detectConflicts({
    association: project?.engineAssociation ?? null,
    installation,
    editor: editor.connected ? { version: editor.version } : null,
  })

  return {
    directory,
    project,
    installation: installation ? { ...installation, build: buildVersion } : null,
    editor,
    documentation,
    conflicts,
    verified: {
      fromProjectFile: project !== null,
      fromInstallation: buildVersion !== null,
      fromEditor: editor.connected,
    },
  }
}

/** True when a path exists and is a directory. */
export function isDirectory(path) {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/**
 * Read the Epic MCP port a project's editor settings record.
 *
 * Unreal writes both `ServerPortNumber` and `bAutoStartServer` into
 * `Saved/Config/<platform>/EditorPerProjectUserSettings.ini` when the editor is
 * launched with `--unreal-mcp-port` (and always when the operator toggles the
 * Model Context Protocol project setting). `UserSettings.ini` is checked too
 * because some engine versions write the pair there. Absent means the editor's
 * default (8000).
 *
 * @param {string} directory Project directory or any directory inside it.
 * @returns {{ port: number, autoStart: boolean } | null}
 */
/**
 * One line that says what to do about the Epic editor MCP server.
 *
 * The server does not start with every project (`bAutoStartServer` defaults to
 * false), and the failure a caller sees is only "fetch failed". Name the port
 * and the two ways to start it instead of leaving the operator to guess.
 *
 * @param {{ reachable?: boolean } | null | undefined} row The status row for epic.
 * @param {{ port: number, autoStart: boolean } | null} endpoint The project setting.
 * @returns {string}
 */
export function epicStartHint(row, endpoint) {
  const port = endpoint?.port ?? 8000
  if (endpoint === null || endpoint === undefined) {
    // No project file or no recorded port: 8000 is a guess, not a setting.
    return row?.reachable
      ? 'epic: up; no project file with a recorded port was found, so 8000 is only assumed'
      : 'epic: down; no project file with a recorded port was found — start it with ModelContextProtocol.StartServer 8000'
  }
  if (row?.reachable) {
    return endpoint.autoStart
      ? `epic: up on ${port}; the project auto-starts it with the editor`
      : `epic: up on ${port}; auto-start is off in the project settings, so it will not return after an editor restart`
  }
  return endpoint.autoStart
    ? `epic: down; the project auto-starts it — open the editor, or run ModelContextProtocol.StartServer ${port}`
    : `epic: down; auto-start is off in the project settings (bAutoStartServer=False) — run ModelContextProtocol.StartServer ${port}, or set it to True and restart the editor`
}

export function epicMcpEndpoint(directory) {
  const projectFile = findProjectFile(directory)
  if (projectFile === null) return null
  const root = dirname(projectFile)
  for (const name of ['UserSettings.ini', 'EditorPerProjectUserSettings.ini']) {
    for (const platform of ['WindowsEditor', 'Windows', 'Linux', 'Mac']) {
      const candidate = join(root, 'Saved', 'Config', platform, name)
      if (!existsSync(candidate)) continue
      const text = readFileSync(candidate, 'utf8')
      const port = /^\s*ServerPortNumber\s*=\s*(\d{2,5})\s*$/m.exec(text)
      if (port === null) continue
      const value = Number(port[1])
      if (!Number.isInteger(value) || value < 1 || value > 65535) continue
      const autoStart = /^\s*bAutoStartServer\s*=\s*(true|false)\s*$/im.exec(text)
      return { port: value, autoStart: autoStart === null ? false : autoStart[1].toLowerCase() === 'true' }
    }
  }
  return null
}
