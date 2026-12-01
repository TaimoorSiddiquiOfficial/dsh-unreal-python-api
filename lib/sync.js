/**
 * Two-way reconciliation between a local knowledge note and its Obsidian twin.
 *
 * Local storage stays authoritative and append-only: this module never edits or
 * deletes a block on either side. Remote-only blocks are imported verbatim,
 * local-only blocks are appended to the vault, and an id that exists on both
 * sides with different text is reported as a conflict variant instead of being
 * silently resolved.
 *
 * Everything happens under one per-note lock, so the read → compare → import →
 * append sequence is a single critical section.
 *
 * @module
 */

import {
  LEGACY_MARKER,
  appendTextUnlocked,
  contentHash,
  legacyMarkers,
  parseBlocks,
  queuePath,
  readQueue,
  renderBlockV2,
  withNoteLock,
  writeQueue,
} from './blocks.js'
import { createMcpClient } from './mcp-client.js'
import { authHeaders, noteTextOf, obsidianSettings, pickCapabilities, verifyAppendCapability } from './obsidian.js'

/** Delays before the second and third attempt; three attempts in total. */
export const RETRY_DELAYS_MS = [60_000, 300_000]

/** A failed append worth retrying later; anything else is a permanent refusal. */
const RETRYABLE = new Set(['timeout', 'disconnected', 'aborted', 'http', 'rpc'])

function textOf(result) {
  if (typeof result === 'string') return result
  if (Array.isArray(result?.content)) {
    return result.content
      .filter((part) => part?.type === 'text')
      .map((part) => part.text ?? '')
      .join('\n')
  }
  return ''
}

/** The tested vault answers a missing note with exactly "File not found: <path>".
 *  A first sync treats that one answer as an empty note; every other error is
 *  still a failure, so a broken path or a bad key is never read as a new note. */
function isMissingNote(result) {
  if (!result?.isError) return false
  return /^file not found\b/i.test(textOf(result).trim())
}

/** Character count of remote text that is not inside a v2 block. */
function freeform(parsed) {
  return parsed.preamble.trim().length
}

/** Why a capability check refused, in the operator's own terms. */
function capabilityNote(capability) {
  if (capability.reason === 'not-offered') {
    return `the configured obsidianAppendTool "${capability.configured}" was not offered by the vault`
  }
  if (capability.reason === 'missing-params') {
    return `the configured obsidianAppendTool "${capability.configured}" has no path and content parameter, so it cannot write a note`
  }
  return 'set obsidianAppendTool to the name of this vault\u2019s note-writing tool; no tool that appends was detected automatically'
}

/**
 * The whole reconciliation decision, as a pure function.
 *
 * Kept separate from the network path so the policy (what gets imported, what
 * gets appended, what counts as a conflict) is testable without a vault.
 *
 * @param {string} localText
 * @param {string} remoteText
 */
export function reconcile(localText, remoteText) {
  const localParsed = parseBlocks(localText)
  const remoteParsed = parseBlocks(remoteText)
  const localPairs = new Map(localParsed.blocks.map((block) => [block.id, block.hash]))
  const remotePairs = new Map(remoteParsed.blocks.map((block) => [block.id, block.hash]))
  const imported = remoteParsed.blocks.filter((block) => !localPairs.has(block.id))
  const appended = localParsed.blocks.filter((block) => !remotePairs.has(block.id))
  const conflicts = []
  for (const [id, hash] of localPairs) {
    const remoteHash = remotePairs.get(id)
    if (remoteHash !== undefined && remoteHash !== hash) conflicts.push({ blockId: id, hashes: [hash, remoteHash] })
  }
  return {
    imported,
    appended,
    conflicts,
    unimportedVaultContent: freeform(remoteParsed),
    legacy: legacyMarkers(remoteText).length,
    localBlocks: localParsed.blocks.length,
    remoteBlocks: remoteParsed.blocks.length,
  }
}

/**
 * Reconcile one note.
 *
 * @param {{
 *   config?: object,
 *   root: string,
 *   noteName: string,
 *   vaultPath?: string,
 *   fetchImpl?: Function,
 *   signal?: AbortSignal,
 *   now?: number,
 *   dryRun?: boolean,
 * }} options
 */
export async function syncNote(options) {
  const settings = obsidianSettings(options.config ?? {})
  if (settings.mirror !== 'readwrite') {
    return { attempted: false, ok: false, reason: 'mirror-not-readwrite', note: 'set obsidianMirror to readwrite to sync' }
  }
  if (!settings.configured) return { attempted: false, ok: false, reason: 'not-configured' }

  const now = options.now ?? Date.now()
  const noteName = options.noteName.endsWith('.md') ? options.noteName : `${options.noteName}.md`
  const remotePath = `${options.vaultPath ?? settings.vaultPath}/${noteName}`
  const queueFile = queuePath(options.root, `${options.root}/${noteName}`)

  const client = createMcpClient({
    url: settings.url,
    label: 'Obsidian',
    timeoutMs: Math.max(settings.timeoutMs, 5000),
    headers: authHeaders(settings),
    secrets: settings.apiKey ? [settings.apiKey] : [],
    fetchImpl: options.fetchImpl,
  })

  return withNoteLock(queueFile, async () => {
    const { records, quarantined } = await readQueue(queueFile)
    const pending = records.filter((record) => record.state === 'pending')
    try {
      await client.initialize()
      const listed = await client.listTools()
      const tools = Array.isArray(listed) ? listed : (listed?.tools ?? [])
      const picked = pickCapabilities(tools)
      if (!picked.read) {
        return { attempted: true, ok: false, reason: 'no-read-capability', note: 'a sync without a read cannot be safe' }
      }
      // The write tool comes from the operator's exact tool name, or from the
      // append-name heuristic when that setting is empty. The name is only ever
      // how the tool was chosen: whether it appends or replaces comes from its
      // own description, so a replace-only tool is never handed one block.
      const writer = verifyAppendCapability(picked.rows, options.config?.obsidianAppendTool)
      if (!writer.ok) {
        return {
          attempted: true,
          ok: false,
          reason: 'capability-unverified',
          note: capabilityNote(writer),
          tools: tools.length,
        }
      }

      const readResult = await client.callToolResult(picked.read.tool, { [picked.read.pathParam]: remotePath })
      const missing = isMissingNote(readResult)
      if (readResult?.isError && !missing) {
        return { attempted: true, ok: false, reason: 'remote-read-failed', note: 'the vault read reported an error' }
      }
      const remoteText = missing ? '' : noteTextOf(textOf(readResult))
      const remoteParsed = parseBlocks(remoteText)
      const local = options.localText ?? ''
      const localParsed = parseBlocks(local)

      const { imported: remoteOnly, appended: localOnly, conflicts } = reconcile(local, remoteText)

      const result = {
        attempted: true,
        ok: true,
        note: remotePath,
        local: { blocks: localParsed.blocks.length, unimportedVaultContent: freeform(remoteParsed) },
        remote: { blocks: remoteParsed.blocks.length, legacy: legacyMarkers(remoteText).length },
        writer: writer.row.name,
        writeMode: writer.mode,
        imported: remoteOnly.map((block) => block.id),
        appended: [],
        conflicts,
        queued: pending.length,
        quarantined,
        dryRun: options.dryRun === true,
      }
      if (options.dryRun === true) return result

      if (remoteOnly.length > 0) {
        const text = remoteOnly.map((block) => block.text.trimEnd()).join('\n\n')
        await appendTextUnlocked(`${options.root}/${noteName}`, text)
      }

      const recordFailure = (block, error) => {
        const record = {
          blockId: block.id,
          hash: block.hash,
          state: RETRYABLE.has(error?.code) ? 'pending' : 'dead',
          attempts: 1,
          nextAttemptAt: now + RETRY_DELAYS_MS[0],
          reason: error?.code ?? 'error',
        }
        pending.push(record)
        result.queued = pending.length
        if (!RETRYABLE.has(error?.code)) result.reason = 'append-refused'
      }
      const payloadFor = (block) => {
        const marker = `<!-- dsh-block:v2 id=${block.id} hash=${block.hash} -->`
        return `${marker}\n${block.text.replace(/^<!--[^>]*-->\n?/, '')}`
      }

      if (localOnly.length > 0 && writer.mode === 'replace') {
        // A replace tool becomes the whole note, so one call carries the remote
        // text plus every local-only block; one call per block would erase the
        // blocks written before it.
        const prefix = remoteText === '' || remoteText.endsWith('\n') ? remoteText : `${remoteText}\n`
        const whole = `${prefix}${localOnly.map(payloadFor).join('\n\n')}\n`
        try {
          await client.callToolResult(writer.row.name, {
            [writer.row.pathParam]: remotePath,
            [writer.row.contentParam]: whole,
          })
          result.appended.push(...localOnly.map((block) => block.id))
        } catch (error) {
          for (const block of localOnly) recordFailure(block, error)
        }
      }

      if (writer.mode === 'append') {
        for (const block of localOnly) {
          try {
            await client.callToolResult(writer.row.name, {
              [writer.row.pathParam]: remotePath,
              [writer.row.contentParam]: `${payloadFor(block)}\n`,
            })
            result.appended.push(block.id)
          } catch (error) {
            recordFailure(block, error)
          }
        }
      }

      // A pair confirmed on the remote side no longer needs its queue record.
      const confirmedRemote = new Set([...parseBlocks(remoteText).blocks.map((block) => block.id), ...result.appended])
      await writeQueue(
        queueFile,
        pending.filter((record) => !confirmedRemote.has(record.blockId)),
      )
      return result
    } catch (error) {
      return {
        attempted: true,
        ok: false,
        reason: error?.code ?? 'error',
        note: String(error?.message ?? error),
        queued: pending.length,
      }
    }
  })
}

/** True when a queued record is due, according to the retry schedule. */
export function dueRecords(records, now) {
  return records.filter((record) => record.state === 'pending' && (record.nextAttemptAt ?? 0) <= now)
}

/** Advance a record after a retry, or mark it dead once the three attempts are spent. */
export function advanceRecord(record, now, reason) {
  const attempts = (record.attempts ?? 1) + 1
  const delay = RETRY_DELAYS_MS[Math.min(attempts - 2, RETRY_DELAYS_MS.length - 1)]
  if (attempts > 3) return { ...record, attempts: 3, state: 'dead', reason }
  return { ...record, attempts, state: 'pending', nextAttemptAt: now + delay, reason }
}

export { LEGACY_MARKER, contentHash, renderBlockV2 }
