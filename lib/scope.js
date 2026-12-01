/**
 * Workspace scoping for the Unreal Python API tools.
 *
 * The published documentation is only useful while the agent works inside an
 * Unreal project. This module decides, once per prepared step, whether the
 * session's current working directory belongs to such a project (or to one of
 * the configured roots), so the four tools can stay out of unrelated
 * workspaces instead of being offered everywhere.
 *
 * The decision is pure apart from one directory listing per level of the
 * working directory, and every check is cached briefly so a long session does
 * not stat the disk on every step.
 */
import { readdirSync } from 'node:fs'
import path from 'node:path'

/** Value used when no scope is configured: admit the tools in every workspace. */
export const DEFAULT_SCOPE = 'anywhere'

/** Supported scope modes. */
export const SCOPES = ['anywhere', 'unreal-project', 'workspaces']

/**
 * Default project markers. An entry that starts with `.` is matched as a file
 * extension (any file ending with it), anything else must match the file name
 * exactly.
 */
export const DEFAULT_PROJECT_MARKERS = ['.uproject']

const DEFAULT_MAX_DEPTH = 12

/**
 * Normalize a directory for comparison: drop the Windows device prefix, unify
 * separators, remove trailing separators, and lower-case the result so
 * `D:\Projects\MyGame` and `d:/hop trendy unreal/tda/` compare equal.
 * @param {unknown} value
 * @returns {string} the normalized path, or `''` when the input was not a path
 */
/**
 * A stable, readable folder name for one workspace.
 *
 * Two workspaces can share a folder name (two checkouts both called `TDA`), and
 * appending their notes to one file would silently mix two projects. The
 * readable part keeps the folder recognisable; a short digest of the full path
 * keeps the two apart, deterministically and without any stored registry.
 *
 * @param {string} directory
 * @returns {string} e.g. `tda-9f2c1a04`, or `''` for an empty path
 */
export function workspaceSlug(directory) {
  const normal = normalizePath(directory)
  if (normal === '') return ''
  const parts = normal.split('/').filter((part) => part !== '')
  const base = parts.length === 0 ? 'workspace' : parts[parts.length - 1]
  const readable =
    base
      .replace(/[^a-z0-9._-]+/gi, '-')
      .replace(/^[-.]+|[-.]+$/g, '')
      .toLowerCase() || 'workspace'
  // FNV-1a: deterministic across platforms and processes, no dependency.
  let hash = 0x811c9dc5
  for (let index = 0; index < normal.length; index += 1) {
    hash ^= normal.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return `${readable}-${hash.toString(16).padStart(8, '0')}`
}

export function normalizePath(value) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (trimmed === '') return ''
  const withoutDevice = trimmed.replace(/^\\\\\?\\/, '').replace(/^\/\/\?\//, '')
  const slashed = withoutDevice.replace(/\\/g, '/').replace(/\/+$/, '')
  // Collapse `.` and `..` segments without touching the filesystem, so
  // `D:/a/../b` and `D:/b` are the same root; never escape a drive or a leading
  // slash.
  const parts = []
  for (const segment of slashed.split('/')) {
    if (segment === '' && parts.length > 0) continue
    if (segment === '.') continue
    if (segment === '..') {
      if (parts.length > 1) parts.pop()
      continue
    }
    parts.push(segment)
  }
  const collapsed = parts.join('/')
  // Windows paths are case-insensitive; POSIX paths are not, so only win32 folds
  // the case there.
  return process.platform === 'win32' ? collapsed.toLowerCase() : collapsed
}

/**
 * Whether a directory is the root itself or sits below it. Segment-aware, so
 * `D:/Project` never matches `D:/Project2`.
 * @param {unknown} directory
 * @param {unknown} root
 * @returns {boolean}
 */
export function isInside(directory, root) {
  const dir = normalizePath(directory)
  const base = normalizePath(root)
  if (dir === '' || base === '') return false
  return dir === base || dir.startsWith(`${base}/`)
}

/**
 * Whether a directory sits inside any configured workspace root.
 * @param {unknown} directory
 * @param {readonly string[]} workspaces
 * @returns {boolean}
 */
export function inWorkspaces(directory, workspaces) {
  if (!Array.isArray(workspaces) || workspaces.length === 0) return false
  return workspaces.some((root) => isInside(directory, root))
}

/**
 * Walk up from a directory and return the first ancestor that carries one of
 * the project markers, or `undefined` when none is found.
 * @param {unknown} directory
 * @param {{ fs?: { readdirSync: (dir: string) => readonly string[] }, projectMarkers?: readonly string[], maxDepth?: number }} [options]
 * @returns {string | undefined}
 */
export function findProjectRoot(directory, options = {}) {
  const fs = options.fs ?? { readdirSync }
  const markers = (options.projectMarkers ?? DEFAULT_PROJECT_MARKERS).map((marker) => String(marker).toLowerCase())
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH
  if (typeof directory !== 'string' || directory.trim() === '') return undefined

  let current = path.resolve(directory)
  for (let depth = 0; depth <= maxDepth; depth += 1) {
    let entries
    try {
      entries = fs.readdirSync(current)
    } catch {
      return undefined
    }
    const names = Array.from(entries, (entry) => String(entry).toLowerCase())
    const found = markers.some((marker) =>
      marker.startsWith('.') ? names.some((entry) => entry.endsWith(marker)) : names.includes(marker),
    )
    if (found) return current
    const parent = path.dirname(current)
    if (parent === current) return undefined
    current = parent
  }
  return undefined
}

/**
 * Validate and normalize the scope configuration.
 * @param {{ scope?: unknown, workspaces?: unknown, projectMarkers?: unknown, exclude?: unknown }} [input]
 * @returns {{ scope: string, workspaces: string[], projectMarkers: string[], exclude: string[] }}
 */
export function resolveScope(input = {}) {
  const scope = String(input.scope ?? DEFAULT_SCOPE).trim()
  if (!SCOPES.includes(scope)) {
    throw new Error(`unsupported scope ${JSON.stringify(scope)}; use one of ${SCOPES.join(', ')}`)
  }
  const workspaces = (Array.isArray(input.workspaces) ? input.workspaces : [])
    .map((value) => String(value ?? '').trim())
    .filter((value) => value !== '')
  if (scope === 'workspaces' && workspaces.length === 0) {
    throw new Error("scope 'workspaces' needs at least one entry in workspaces")
  }
  const configured = Array.isArray(input.projectMarkers) ? input.projectMarkers : []
  const projectMarkers = (configured.length > 0 ? configured : DEFAULT_PROJECT_MARKERS)
    .map((marker) => String(marker).trim())
    .filter((marker) => marker !== '')
  const exclude = (Array.isArray(input.exclude) ? input.exclude : [])
    .map((value) => String(value ?? '').trim())
    .filter((value) => value !== '')
  return { scope, workspaces, projectMarkers, exclude }
}

/**
 * Human-readable description of an effective scope, used in the prompt
 * section so the model knows why the tools may be missing.
 * @param {{ scope: string, workspaces: string[], projectMarkers: string[], exclude?: string[] }} resolved
 * @returns {string}
 */
export function describeScope(resolved) {
  if (!resolved) return 'every workspace'
  const excluded = Array.isArray(resolved.exclude) ? resolved.exclude : []
  const suffix = excluded.length > 0 ? `, excluding ${excluded.join(', ')}` : ''
  if (resolved.scope === 'anywhere') {
    return excluded.length > 0 ? `every workspace except ${excluded.join(', ')}` : 'every workspace'
  }
  if (resolved.scope === 'workspaces') return `a configured workspace (${resolved.workspaces.join(', ')})${suffix}`
  return `an Unreal project (a ${resolved.projectMarkers.join(' or ')} file in the working directory or one of its parents)${suffix}`
}

/**
 * Whether a directory is admitted by the effective scope. An exclusion always
 * wins, in every mode, so a non-Unreal workspace can be kept out by name.
 * @param {unknown} directory
 * @param {{ scope: string, workspaces: string[], projectMarkers: string[], exclude?: string[] }} resolved
 * @param {{ fs?: { readdirSync: (dir: string) => readonly string[] }, maxDepth?: number }} [options]
 * @returns {boolean}
 */
export function inScope(directory, resolved, options = {}) {
  if (!resolved) return true
  const excluded = Array.isArray(resolved.exclude) ? resolved.exclude : []
  if (resolved.scope === 'anywhere' && excluded.length === 0) return true
  if (typeof directory !== 'string' || directory.trim() === '') return false
  if (inWorkspaces(directory, excluded)) return false
  if (resolved.scope === 'anywhere') return true
  if (resolved.scope === 'workspaces') return inWorkspaces(directory, resolved.workspaces)
  return Boolean(
    findProjectRoot(directory, {
      fs: options.fs,
      projectMarkers: resolved.projectMarkers,
      maxDepth: options.maxDepth,
    }),
  )
}

/**
 * Build a per-step gate that caches its answer briefly.
 * @param {{
 *   resolved: { scope: string, workspaces: string[], projectMarkers: string[], exclude?: string[] },
 *   directoryOf: (agent: unknown) => string | undefined,
 *   fs?: { readdirSync: (dir: string) => readonly string[] },
 *   ttlMs?: number,
 *   now?: () => number,
 * }} options
 * @returns {{ scope: string, describe: () => string, admits: (agent: unknown) => boolean }}
 */
export function createScopeGate(options) {
  const { resolved, directoryOf, fs } = options
  const ttlMs = options.ttlMs ?? 10_000
  const now = options.now ?? (() => Date.now())
  const cache = new Map()

  return {
    scope: resolved.scope,
    describe: () => describeScope(resolved),
    admits(agent) {
      if (!resolved) return true
      const excluded = Array.isArray(resolved.exclude) ? resolved.exclude.length : 0
      if (resolved.scope === 'anywhere' && excluded === 0) return true
      let directory
      try {
        directory = directoryOf(agent)
      } catch {
        // A tool activation condition must never fail step preparation.
        return false
      }
      if (typeof directory !== 'string' || directory === '') return false
      const key = normalizePath(directory)
      const stamp = now()
      const hit = cache.get(key)
      if (hit !== undefined && stamp - hit.at < ttlMs) return hit.value
      const value = inScope(directory, resolved, { fs })
      cache.set(key, { value, at: stamp })
      return value
    },
  }
}
