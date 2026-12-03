/**
 * The on-disk shape of one knowledge-note block: a UUID fence, then the Markdown
 * the user reads. It lives apart from the queue/lock plumbing so the writer
 * (`knowledge.js`) and the reconciler (`sync.js`) share one definition without a
 * module cycle.
 *
 * @module
 */

import { createHash, randomUUID } from 'node:crypto'

/** The line that opens a v2 block. Everything after it up to the next one is the block. */
const BLOCK_OPEN = /^<!-- dsh-block:v2 id=([0-9a-f-]{36}) hash=([0-9a-f]{16}) -->$/gm

/** The id a rendered block must carry for `parseBlocks` to read it back. */
const BLOCK_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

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
  if (!BLOCK_ID.test(String(id ?? ''))) throw new Error('a block id must be a UUID')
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

/** The one comment `renderBlockV2` adds after a block (tags/source/recorded). */
const NOTE_META = /<!--\s*(?:tags:|source:|recorded:)[\s\S]*?-->/g

/**
 * The Markdown a reader sees, without the block heading and without the one
 * metadata comment this plug-in wrote.
 *
 * Every other HTML comment belongs to the user: removing all comments (as the
 * old parser did) dropped their text out of the hash, so an edit inside a
 * comment looked like no edit at all.
 */
function visibleBody(body) {
  const withoutHeading = body.replace(/^## .*$/m, '')
  const metas = [...withoutHeading.matchAll(NOTE_META)]
  if (metas.length === 0) return withoutHeading.trim()
  const last = metas[metas.length - 1]
  const start = last.index ?? 0
  return `${withoutHeading.slice(0, start)}${withoutHeading.slice(start + last[0].length)}`.trim()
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
    const content = visibleBody(body)
    // The marker's hash is only a claim. Recomputed from the text the note
    // actually holds, it is what tells a hand-edited block from an untouched
    // one; trusting the claim hides every edit the user makes in Obsidian.
    const digest = contentHash(`${heading}\n${content}`)
    blocks.push({
      id: marker[1],
      hash: digest,
      markerHash: marker[2],
      stale: digest !== marker[2],
      heading,
      body: content,
      text: `${marker[0]}${body}`,
    })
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
