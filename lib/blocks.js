/**
 * Stable identity for knowledge-note blocks, plus the per-note mirror queue.
 *
 * The legacy note format has no identity: its marker hashes the whole text, so
 * editing one word changes what "the same block" means. This module adds a v2
 * block that carries a UUID that never changes and a content hash that changes
 * when the text does, which is what a two-way reconciliation needs.
 *
 * The queue is per note, under `<knowledge dir>/.mirror-queue/`, so two notes
 * syncing at once never write the same file, and the same-note lock covers the
 * whole read → compare → import → append operation.
 *
 * @module
 */

import { createHash, randomUUID } from 'node:crypto'
import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { resolveNotePath } from './knowledge.js'

/** The line that opens a v2 block. Everything after it up to the next one is the block. */
const BLOCK_OPEN = /^<!-- dsh-block:v2 id=([0-9a-f-]{36}) hash=([0-9a-f]{16}) -->$/gm

/** A UUIDv4 for one block. The id is stable for the life of the block. */
export function blockId() {
  return randomUUID()
}

/**
 * A short practical change detector over normalized text.
 *
 * This is not an integrity proof and not a security boundary: it exists to tell
 * "same content" from "edited content" without shipping the text itself.
 */
export function contentHash(text) {
  const normalized = String(text ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+$/gm, '')
    .trim()
  return createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 16)
}

/**
 * Render one v2 block: an identity line, then the Markdown the user reads.
 *
 * @param {{ id: string, title?: string, body: string, source?: string, tags?: string[] }} block
 */
export function renderBlockV2({ id, title, body, source, tags }) {
  const text = String(body ?? '').trim()
  if (text === '') throw new Error('a note body is required')
  const heading = String(title ?? '').trim() || new Date().toISOString().slice(0, 10)
  const meta = []
  const labels = (Array.isArray(tags) ? tags : []).map((tag) => String(tag).trim()).filter(Boolean)
  if (labels.length > 0) meta.push(`tags: ${labels.join(', ')}`)
  const origin = String(source ?? '').trim()
  if (origin !== '') meta.push(`source: ${origin}`)
  meta.push(`recorded: ${new Date().toISOString()}`)
  const fence = `<!-- dsh-block:v2 id=${id} hash=${contentHash(`${heading}\n${text}`)} -->`
  return [fence, `## ${heading}`, '', text, '', `<!-- ${meta.join(' | ')} -->`, ''].join('\n')
}

/**
 * Split a note into its v2 blocks. Text before the first fence is not a block;
 * it is the user's own writing and is returned separately so a caller can prove
 * it never rewrote it.
 *
 * @param {string} markdown
 */
export function parseBlocks(markdown) {
  const text = String(markdown ?? '')
  const blocks = []
  const markers = [...text.matchAll(BLOCK_OPEN)]
  for (let index = 0; index < markers.length; index += 1) {
    const marker = markers[index]
    const start = (marker.index ?? 0) + marker[0].length
    const end = index + 1 < markers.length ? (markers[index + 1].index ?? text.length) : text.length
    const body = text.slice(start, end)
    const heading = /^## (.*)$/m.exec(body)?.[1]?.trim() ?? ''
    const content = body.replace(/^## .*$/m, '').replace(/<!--[^>]*-->/g, '').trim()
    blocks.push({ id: marker[1], hash: marker[2], heading, body: content, text: `${marker[0]}${body}` })
  }
  const first = markers.length > 0 ? (markers[0].index ?? 0) : text.length
  return { preamble: text.slice(0, first), blocks }
}

/** The envelope of one legacy (pre-v2) remote marker, used as a dedupe signal only. */
export const LEGACY_MARKER = /<!-- dsh-block:([0-9a-f]{16}) -->/g

/** Count legacy markers in a remote note. They are never treated as v2 pairs. */
export function legacyMarkers(markdown) {
  return [...String(markdown ?? '').matchAll(LEGACY_MARKER)].map((match) => match[1])
}

/**
 * Append text to a note, creating it when needed. No lock: callers that need
 * one hold the per-note lock themselves, which is what keeps the whole sync
 * operation one critical section instead of two nested ones.
 */
export async function appendTextUnlocked(target, text) {
  await mkdir(path.dirname(target), { recursive: true })
  let existing = ''
  try {
    existing = await readFile(target, 'utf8')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  const created = existing === ''
  const separator = existing === '' ? '' : existing.endsWith('\n') ? '\n' : '\n\n'
  await appendFile(target, `${separator}${text}`, 'utf8')
  return { created, bytes: Buffer.byteLength(text, 'utf8') }
}

/** One queue per note path, so a sync of two notes never serialises against each other. */
const noteQueues = new Map()

/** Run `work` under this note's lock; the tail never rejects, so one failure cannot block the next call. */
export function withNoteLock(target, work) {
  const previous = noteQueues.get(target) ?? Promise.resolve()
  const run = previous.then(() => work())
  noteQueues.set(target, run.then(() => {}, () => {}))
  return run
}

/** Path of this note's durable queue: `<root>/.mirror-queue/<hash>.jsonl`. */
export function queuePath(root, target) {
  const digest = createHash('sha256').update(path.resolve(target)).digest('hex').slice(0, 16)
  return path.join(path.resolve(root), '.mirror-queue', `${digest}.jsonl`)
}

/**
 * Read a queue, keeping only complete, valid JSON records.
 *
 * A trailing partial line is not assumed to be garbage: it is either a complete
 * record (JSON parses and the schema fits) or it is quarantined, never silently
 * dropped.
 */
export async function readQueue(file) {
  let text = ''
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return { records: [], quarantined: 0 }
    throw error
  }
  const records = []
  let quarantined = 0
  const quarantineFile = file.replace(/\.jsonl$/, '.quarantine.jsonl')
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    let record = null
    try {
      record = JSON.parse(line)
    } catch {
      record = null
    }
    const valid =
      record !== null &&
      typeof record.blockId === 'string' &&
      typeof record.hash === 'string' &&
      typeof record.state === 'string'
    if (valid) records.push(record)
    else {
      quarantined += 1
      await appendFile(quarantineFile, `${line}\n`, 'utf8')
    }
  }
  return { records, quarantined }
}

/** Replace a queue atomically (temp file + rename), so a crash cannot leave half a record. */
export async function writeQueue(file, records) {
  await mkdir(path.dirname(file), { recursive: true })
  const body = records.map((record) => JSON.stringify(record)).join('\n')
  const temporary = `${file}.tmp`
  await writeFile(temporary, body === '' ? '' : `${body}\n`, 'utf8')
  await rename(temporary, file)
}

/** The resolved note path inside the workspace-scoped directory. */
export function notePath(root, name) {
  return resolveNotePath(root, name)
}
