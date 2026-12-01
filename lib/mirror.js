/**
 * Append one block to the Obsidian vault, at most once.
 *
 * The block carries a content-addressed marker, so repeating the same note is
 * detectable. The mirror reads the remote note first and does nothing when the
 * marker is already there; without a read capability it refuses instead of
 * appending blind, because that would duplicate on every call.
 *
 * Local storage stays authoritative: a mirror failure is reported, never thrown.
 *
 * @module
 */

import { createHash } from 'node:crypto'
import { createMcpClient } from './mcp-client.js'
import { authHeaders, isMissingNote, noteTextOf, obsidianSettings, pickCapabilities, toolText } from './obsidian.js'

/** The marker embedded in every mirrored block. */
export function blockMarker(blockText) {
  const digest = createHash('sha256').update(String(blockText)).digest('hex').slice(0, 16)
  return `<!-- dsh-block:${digest} -->`
}

/**
 * @param {{ config?: object, noteName: string, blockText: string, signal?: AbortSignal, fetchImpl?: Function }} options
 */
export async function mirrorNote(options) {
  const settings = obsidianSettings(options.config ?? {})
  if (settings.mirror !== 'append') return { attempted: false, ok: false, skipped: false, reason: 'mirror-off' }
  if (!settings.configured) return { attempted: false, ok: false, skipped: false, reason: 'not-configured' }

  const client = createMcpClient({
    url: settings.url,
    label: 'Obsidian',
    timeoutMs: Math.max(settings.timeoutMs, 5000),
    headers: authHeaders(settings),
    secrets: settings.key ? [settings.key] : [],
    fetchImpl: options.fetchImpl,
  })
  const remoteName = options.noteName.endsWith('.md') ? options.noteName : `${options.noteName}.md`
  const remotePath = `${options.vaultPath ?? settings.vaultPath}/${remoteName}`
  const marker = blockMarker(options.blockText)

  try {
    await client.initialize()
    const listed = await client.listTools()
    const tools = Array.isArray(listed) ? listed : (listed?.tools ?? [])
    const picked = pickCapabilities(tools)
    const appendOnly = picked.rows.find((row) => row.append && row.pathParam && row.contentParam && /(^|_)(append|insert|add)($|_)/i.test(row.name))
    if (appendOnly === undefined) {
      return { attempted: true, ok: false, skipped: false, reason: 'no-append-capability', note: 'only overwrite-capable tools were offered; refusing to replace a note', tools: tools.length }
    }
    // Rows carry `name`; the capability objects carry `tool`.
    picked.append = { ...appendOnly, tool: appendOnly.name }
    if (!picked.read) {
      return {
        attempted: true,
        ok: false,
        skipped: false,
        reason: 'no-read-capability',
        note: 'refusing to append without a way to check for an existing block',
        tools: tools.length,
      }
    }
    // A create-only tool can replace a note, so it is never used for a mirror.
    if (/(^|_)create($|_)/i.test(picked.append.tool)) {
      return { attempted: true, ok: false, skipped: false, reason: 'no-append-capability', note: 'the only write tool creates a note, which can overwrite it; refusing', tools: tools.length }
    }
    const readResult = await client.callToolResult(picked.read.tool, { [picked.read.pathParam]: remotePath })
    const missingRemote = isMissingNote(readResult)
    if (readResult?.isError && !missingRemote) {
      // Appending after a failed read could duplicate the block on every call.
      return { attempted: true, ok: false, skipped: false, reason: 'remote-read-failed', note: 'the vault read reported an error; refusing to append blind', path: remotePath, tool: picked.append.tool, marker }
    }
    const existing = missingRemote ? '' : noteTextOf(toolText(readResult))
    if (typeof existing === 'string' && existing.includes(marker)) {
      return { attempted: true, ok: true, skipped: true, reason: 'already-mirrored', path: remotePath, tool: picked.append.tool, marker }
    }
    const written = await client.callToolResult(picked.append.tool, {
      [picked.append.pathParam]: remotePath,
      [picked.append.contentParam]: `${marker}\n${options.blockText}\n`,
    })
    if (written?.isError) {
      // isError is the tool refusing; it is not a JSON-RPC failure, so without
      // this check a refused write would be reported as a finished mirror.
      const text = toolText(written).trim()
      return { attempted: true, ok: false, skipped: false, reason: 'append-refused', note: text === '' ? 'the vault refused the write' : text, path: remotePath, tool: picked.append.tool, marker }
    }
    return {
      attempted: true,
      ok: true,
      skipped: false,
      reason: null,
      path: remotePath,
      bytes: Buffer.byteLength(options.blockText),
      tool: picked.append.tool,
      marker,
    }
  } catch (error) {
    return { attempted: true, ok: false, skipped: false, reason: error?.code ?? 'error', note: String(error?.message ?? error) }
  }
}
