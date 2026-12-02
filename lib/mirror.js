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
import { withRemoteLock } from './note-lock.js'
import {
  createVaultClient,
  isMissingNote,
  noteTextOf,
  obsidianSettings,
  pickCapabilities,
  toolText,
  verifyAppendCapability,
} from './obsidian.js'

/** The marker embedded in every mirrored block. */
export function blockMarker(blockText) {
  const digest = createHash('sha256').update(String(blockText)).digest('hex').slice(0, 16)
  return `<!-- dsh-block:${digest} -->`
}

/** Why a capability check refused, in the operator's own terms. */
function capabilityNote(capability) {
  if (capability.reason === 'not-offered') {
    return `the configured obsidianAppendTool "${capability.configured}" was not offered by the vault`
  }
  if (capability.reason === 'missing-params') {
    return `the configured obsidianAppendTool "${capability.configured}" has no path and content parameter, so it cannot write a note`
  }
  return 'set obsidianAppendTool to the name of a tool that appends; the mirror never guesses'
}

/**
 * @param {{ config?: object, noteName: string, blockText: string, signal?: AbortSignal, fetchImpl?: Function }} options
 */
export async function mirrorNote(options) {
  const settings = obsidianSettings(options.config ?? {})
  if (settings.mirror !== 'append') return { attempted: false, ok: false, skipped: false, reason: 'mirror-off' }
  if (!settings.configured) return { attempted: false, ok: false, skipped: false, reason: 'not-configured' }

  let client
  try {
    client = createVaultClient(settings, { fetchImpl: options.fetchImpl })
  } catch (error) {
    // The URL rule is enforced by the factory; report the refusal instead of
    // throwing from a mirror, which never fails a tool call.
    return { attempted: false, ok: false, skipped: false, reason: error?.code ?? 'config', note: String(error?.message ?? error) }
  }
  const remoteName = options.noteName.endsWith('.md') ? options.noteName : `${options.noteName}.md`
  const remotePath = `${options.vaultPath ?? settings.vaultPath}/${remoteName}`
  const marker = blockMarker(options.blockText)

  // One mirror and one sync of the same vault note must not read the same text
  // and both decide to write; the lock covers the read → check → append pair.
  return withRemoteLock(`${settings.url}|${remotePath}`, async () => {
    try {
      await client.initialize()
      const listed = await client.listTools()
      const tools = Array.isArray(listed) ? listed : (listed?.tools ?? [])
      const picked = pickCapabilities(tools)
      // The operator's exact tool name wins, or the append-name heuristic when
      // the setting is empty. A mirror only ever appends: a tool whose own
      // description replaces the note is refused, because appending to it would
      // erase whatever the vault already held.
      const writer = verifyAppendCapability(picked.rows, options.config?.obsidianAppendTool)
      if (!writer.ok) {
        return { attempted: true, ok: false, skipped: false, reason: 'capability-unverified', note: capabilityNote(writer), tools: tools.length }
      }
      if (writer.mode !== 'append') {
        return { attempted: true, ok: false, skipped: false, reason: 'replace-not-allowed', note: `the tool "${writer.row.name}" replaces the note; a mirror only appends`, tool: writer.row.name, tools: tools.length }
      }
      const appendTool = { ...writer.row, tool: writer.row.name }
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
      const readResult = await client.callToolResult(picked.read.tool, { [picked.read.pathParam]: remotePath }, { signal: options.signal })
      const missingRemote = isMissingNote(readResult)
      if (readResult?.isError && !missingRemote) {
        // Appending after a failed read could duplicate the block on every call.
        return { attempted: true, ok: false, skipped: false, reason: 'remote-read-failed', note: 'the vault read reported an error; refusing to append blind', path: remotePath, tool: appendTool.tool, marker }
      }
      const existing = missingRemote ? '' : noteTextOf(toolText(readResult))
      if (typeof existing === 'string' && existing.includes(marker)) {
        return { attempted: true, ok: true, skipped: true, reason: 'already-mirrored', path: remotePath, tool: appendTool.tool, marker }
      }
      const written = await client.callToolResult(appendTool.tool, {
        [appendTool.pathParam]: remotePath,
        [appendTool.contentParam]: `${marker}\n${options.blockText}\n`,
      }, { signal: options.signal })
      if (written?.isError) {
        // isError is the tool refusing; it is not a JSON-RPC failure, so without
        // this check a refused write would be reported as a finished mirror.
        const text = toolText(written).trim()
        return { attempted: true, ok: false, skipped: false, reason: 'append-refused', note: text === '' ? 'the vault refused the write' : text, path: remotePath, tool: appendTool.tool, marker }
      }
      // The reply only says the tool accepted the request. Confirm the marker
      // is actually in the note before reporting the block as mirrored; a vault
      // that answers success and stores nothing must not look like a success.
      const verifyResult = await client.callToolResult(picked.read.tool, { [picked.read.pathParam]: remotePath }, { signal: options.signal })
      if (verifyResult?.isError && !isMissingNote(verifyResult)) {
        return { attempted: true, ok: false, skipped: false, reason: 'unverified', note: 'the write was accepted but the note could not be read back', path: remotePath, tool: appendTool.tool, marker }
      }
      const stored = isMissingNote(verifyResult) ? '' : noteTextOf(toolText(verifyResult))
      if (!stored.includes(marker)) {
        return { attempted: true, ok: false, skipped: false, reason: 'unverified', note: 'the write was accepted but the block is not in the note', path: remotePath, tool: appendTool.tool, marker }
      }
      return {
        attempted: true,
        ok: true,
        skipped: false,
        reason: null,
        path: remotePath,
        bytes: Buffer.byteLength(options.blockText),
        tool: appendTool.tool,
        marker,
      }
    } catch (error) {
      return { attempted: true, ok: false, skipped: false, reason: error?.code ?? 'error', note: String(error?.message ?? error) }
    }
  })
}
