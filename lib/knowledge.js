/**
 * The knowledge layer: append-only Markdown notes in a directory the user owns.
 *
 * Obsidian is a plain folder of Markdown files, so nothing here talks to the app
 * and nothing scans the vault. The plugin writes only inside the configured
 * `knowledgeDir`, only `.md` files, and refuses any name that escapes that
 * directory. When no directory is configured the whole layer is off, which is
 * the default: an unset setting must never guess at someone's vault.
 *
 * @module
 */

import { appendFile, mkdir, readFile } from 'node:fs/promises'
import path from 'node:path'

import { isInside } from './scope.js'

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
export async function appendNote({ root, name, title, body, source, tags }) {
  const target = resolveNotePath(root, name)
  const block = noteBlock({ title, body, source, tags })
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
  return { path: target, created, bytes: Buffer.byteLength(block, 'utf8') }
}

/** Read one note, refusing anything that would drag a huge file into the answer. */
export async function readNote({ root, name }) {
  const target = resolveNotePath(root, name)
  const content = await readFile(target, 'utf8')
  const bytes = Buffer.byteLength(content, 'utf8')
  if (bytes > MAX_NOTE_BYTES) {
    return { path: target, content: content.slice(0, MAX_NOTE_BYTES), truncated: true, bytes }
  }
  return { path: target, content, truncated: false, bytes }
}
