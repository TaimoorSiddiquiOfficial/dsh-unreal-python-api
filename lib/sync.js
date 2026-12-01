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
import { authHeaders, obsidianSettings, pickCapabilities } from './obsidian.js'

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

/** Character count of remote text that is not inside a v2 block. */
function freeform(parsed) {
  return parsed.preamble.trim().length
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
      // The append capability must be confirmed by the operator: a tool whose
      // name merely looks appendable is not proof that it cannot replace a note.
      const confirmed = String(options.config?.obsidianAppendTool ?? '').trim()
      const candidates = picked.rows.filter(
        (row) =>
          row.append &&
          row.pathParam &&
          row.contentParam &&
          !/(^|_)create($|_)/i.test(row.name) &&
          /(^|_)(append|insert|add)($|_)/i.test(row.name),
      )
      const appendRow = confirmed === '' ? undefined : candidates.find((row) => row.name === confirmed)
      if (appendRow === undefined) {
        return {
          attempted: true,
          ok: false,
          reason: 'capability-unverified',
          note:
            confirmed === ''
              ? 'set obsidianAppendTool to the one append tool this vault offers; no append tool is trusted by default'
              : `the configured obsidianAppendTool "${confirmed}" was not offered by the vault`,
          tools: tools.length,
        }
      }

      const readResult = await client.callToolResult(picked.read.tool, { [picked.read.pathParam]: remotePath })
      if (readResult?.isError) {
        return { attempted: true, ok: false, reason: 'remote-read-failed', note: 'the vault read reported an error' }
      }
      const remoteText = textOf(readResult)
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

      for (const block of localOnly) {
        const marker = `<!-- dsh-block:v2 id=${block.id} hash=${block.hash} -->`
        const payload = `${marker}\n${block.text.replace(/^<!--[^>]*-->\n?/, '')}`
        try {
          await client.callToolResult(appendRow.name, {
            [appendRow.pathParam]: remotePath,
            [appendRow.contentParam]: `${payload}\n`,
          })
          result.appended.push(block.id)
        } catch (error) {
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
