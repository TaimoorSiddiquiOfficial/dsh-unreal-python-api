/**
 * The knowledge layer: append-only Markdown notes in a directory the user owns.
 *
 * Obsidian is a plain folder of Markdown files, so nothing here talks to the app
 * and nothing scans the vault. The plugin writes only inside the configured
 * `knowledgeDir`, only `.md` files, and refuses any name that escapes that
 * directory — lexically and after following symlinks. The directory defaults to
 * the platform user-data location, so a fresh install has somewhere real to
 * write without asking the user for a vault path first.
 *
 * @module
 */

import { realpathSync } from 'node:fs'
import { appendFile, mkdir, open, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'

import { isInside, workspaceSlug } from './scope.js'

/** Folder name used inside the platform user-data directory. */
export const APP_DIR = 'dsh-unreal-python-api'

/**
 * The default notes directory for this OS.
 *
 * Windows: `%LOCALAPPDATA%\dsh-unreal-python-api\knowledge`
 * macOS: `~/Library/Application Support/dsh-unreal-python-api/knowledge`
 * Other: `$XDG_DATA_HOME` (or `~/.local/share`) `dsh-unreal-python-api/knowledge`
 *
 * @returns {string} Absolute path, whether or not it exists yet.
 */
export function defaultKnowledgeDirectory() {
  const home = homedir()
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')
    return path.join(base, APP_DIR, 'knowledge')
  }
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', APP_DIR, 'knowledge')
  }
  const base = process.env.XDG_DATA_HOME || path.join(home, '.local', 'share')
  return path.join(base, APP_DIR, 'knowledge')
}

/** Report what the layer would do, without touching the disk. */
export function knowledgeStatus({ enabled, dir }) {
  const root = String(dir ?? '').trim()
  const active = enabled !== false && root !== ''
  return { enabled: enabled !== false, dir: root, active }
}

/**
 * Resolve the real location of a path that may not exist yet: follow links on
 * the closest existing ancestor, then re-append the missing segments.
 *
 * @param {string} target Absolute path.
 * @returns {string} A path with every existing symlink followed.
 */
/**
 * The notes directory a call actually writes to.
 *
 * With workspace scoping on, every workspace gets `<dir>/<slug>` so two projects
 * never append to the same note. Scoping off keeps the single shared folder —
 * the pre-1.21 behaviour — and is reported as such instead of hidden.
 *
 * @param {{ enabled?: boolean, dir?: string, directory?: string, workspaceFolders?: boolean }} options
 */
export function resolveKnowledgeDirectory({ enabled = true, dir = '', directory = '', workspaceFolders = true } = {}) {
  const status = knowledgeStatus({ enabled, dir })
  const base = status.dir
  const workspace = workspaceFolders && typeof directory === 'string' && directory !== '' ? workspaceSlug(directory) : ''
  return {
    ...status,
    base,
    workspace,
    dir: workspace === '' ? base : path.join(base, workspace),
  }
}

export function realLocation(target) {
  const missing = []
  let probe = target
  for (;;) {
    try {
      const real = realpathSync.native(probe)
      return missing.length === 0 ? real : path.join(real, ...missing)
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
      const parent = path.dirname(probe)
      if (parent === probe) return target
      missing.unshift(path.basename(probe))
      probe = parent
    }
  }
}

/** Notes are Markdown, and nothing else. */
export const NOTE_EXTENSION = '.md'

/** Refuse to read a note bigger than this instead of blowing up the answer. */
export const MAX_NOTE_BYTES = 1_000_000

/**
 * Resolve a note name inside the configured directory.
 *
 * Throws when the layer is off, when the name is empty, or when the resolved
 * path is not inside `root` — a `..` or an absolute path cannot escape.
 */
export function resolveNotePath(root, name) {
  const base = String(root ?? '').trim()
  if (base === '') {
    throw new Error('the knowledge layer is off: set knowledgeDir in the plugin settings to the note folder')
  }
  const clean = String(name ?? '').trim()
  if (clean === '') throw new Error('a note name is required')
  if (clean.includes('\0')) throw new Error('a note name cannot contain a NUL byte')
  const withExtension = clean.endsWith(NOTE_EXTENSION) ? clean : `${clean}${NOTE_EXTENSION}`
  const resolvedRoot = path.resolve(base)
  const resolved = path.resolve(resolvedRoot, withExtension)
  if (!isInside(resolved, resolvedRoot)) {
    throw new Error(`the note path must stay inside knowledgeDir: ${withExtension}`)
  }
  // A symlink inside the directory must not become a way out of it.
  if (!isInside(realLocation(resolved), realLocation(resolvedRoot))) {
    throw new Error(`the note path must stay inside knowledgeDir after following links: ${withExtension}`)
  }
  return resolved
}

/** Render one appendable block with a date stamp and optional source line. */
export function noteBlock({ title, body, source, tags }) {
  const text = String(body ?? '').trim()
  if (text === '') throw new Error('a note body is required')
  const lines = []
  const heading = String(title ?? '').trim()
  lines.push(`## ${heading === '' ? new Date().toISOString().slice(0, 10) : heading}`)
  lines.push('')
  lines.push(text)
  const labels = (Array.isArray(tags) ? tags : []).map((tag) => String(tag).trim()).filter(Boolean)
  const meta = []
  if (labels.length > 0) meta.push(`tags: ${labels.join(', ')}`)
  const origin = String(source ?? '').trim()
  if (origin !== '') meta.push(`source: ${origin}`)
  meta.push(`recorded: ${new Date().toISOString()}`)
  lines.push('')
  lines.push(`<!-- ${meta.join(' | ')} -->`)
  lines.push('')
  return lines.join('\n')
}

/**
 * Append a block to a note, creating the note and its folder when needed.
 *
 * Append-only on purpose: the plugin cannot rewrite or delete what the user
 * already wrote there.
 */
/**
 * One queue per note path, so two appends into the same note are serialised in this
 * process. Without it, both calls read the same tail and each computes a separator
 * from stale state, which can interleave two blocks or drop the blank line.
 */
const writeQueues = new Map()

export async function appendNote({ root, name, title, body, source, tags }) {
  const target = resolveNotePath(root, name)
  const block = noteBlock({ title, body, source, tags })
  const previous = writeQueues.get(target) ?? Promise.resolve()
  const write = previous.then(async () => {
    await mkdir(path.dirname(target), { recursive: true })
    let existing = ''
    try {
      existing = await readFile(target, 'utf8')
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    const created = existing === ''
    const separator = existing === '' ? '' : existing.endsWith('\n') ? '\n' : '\n\n'
    await appendFile(target, `${separator}${block}`, 'utf8')
    return { path: target, created, block, bytes: Buffer.byteLength(block, 'utf8') }
  })
  // The queue tail never rejects: a failed write must not block the next one.
  writeQueues.set(target, write.then(() => {}, () => {}))
  return write
}

/** Read one note, refusing anything that would drag a huge file into the answer. */
export async function readNote({ root, name }) {
  const target = resolveNotePath(root, name)
  // Read only what is returned: a 400 MB note must not be buffered to keep 1 MB of it.
  const handle = await open(target, 'r')
  try {
    const bytes = (await handle.stat()).size
    const length = Math.min(bytes, MAX_NOTE_BYTES)
    const buffer = Buffer.alloc(length)
    const { bytesRead } = await handle.read(buffer, 0, length, 0)
    return {
      path: target,
      content: buffer.subarray(0, bytesRead).toString('utf8'),
      truncated: bytes > MAX_NOTE_BYTES,
      bytes,
    }
  } finally {
    await handle.close()
  }
}



