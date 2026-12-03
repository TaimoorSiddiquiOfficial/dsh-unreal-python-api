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
import { backupNote } from './backups.js'
import { clearDeletion, readDeletion } from './deletion-marker.js'
import { addTombstones, forgetTombstones, readSeen, readTombstones, writeSeen } from './tombstones.js'
import { readNote } from './knowledge.js'
import { withRemoteLock } from './note-lock.js'
import { createVaultClient, isMissingNote, noteTextOf, obsidianSettings, pickCapabilities, toolText, verifyAppendCapability } from './obsidian.js'

/** Delays before the second and third attempt; three attempts in total. */
export const RETRY_DELAYS_MS = [60_000, 300_000]

/**
 * A queue record is identified by the block id *and* its content hash. The id
 * alone is not enough: a note can carry the same block id with newer text, and
 * deleting the older record on that match would destroy the only evidence that
 * a specific version never landed.
 */
const pairKey = (id, hash) => `${id}\u0000${hash}`

/** A failed append worth retrying later; anything else is a permanent refusal. */
const RETRYABLE = new Set(['timeout', 'disconnected', 'aborted', 'http', 'rpc'])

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
 *   localTruncated?: boolean,
 * }} options
 */
export async function syncNote(options) {
  const settings = obsidianSettings(options.config ?? {})
  if (settings.mirror !== 'readwrite') {
    return { attempted: false, ok: false, reason: 'mirror-not-readwrite', note: 'set obsidianMirror to readwrite to sync' }
  }
  if (!settings.configured) return { attempted: false, ok: false, reason: 'not-configured' }
  // A truncated local note would import and re-append whatever fell past the
  // size limit on every sync, so the note grows without bound. Refuse instead:
  // the operator has to raise the limit or split the note, never guess.
  if (options.localTruncated === true) {
    return {
      attempted: true,
      ok: false,
      reason: 'local-note-truncated',
      note: 'the local note was truncated before the sync, so a write would duplicate its tail; raise the size limit or split the note',
      truncated: true,
      imported: [],
      appended: [],
      conflicts: [],
      queued: 0,
      quarantined: 0,
      dryRun: options.dryRun === true,
    }
  }

  const now = options.now ?? Date.now()
  const noteName = options.noteName.endsWith('.md') ? options.noteName : `${options.noteName}.md`
  const noteKey = noteName.replace(/\.md$/i, '')
  // A note deleted from the vault stays deleted. Without this marker its local
  // plain Markdown blocks have no id a tombstone could match, so the next sync
  // would quietly recreate the note the operator removed.
  const deletion = await readDeletion(options.root, noteKey)
  if (deletion && options.allowRecreate !== true) {
    return {
      attempted: false,
      ok: false,
      reason: 'note-deleted-remotely',
      note: `this note was deleted from the vault on ${deletion.at}; pass allowRecreate: true to bring it back`,
      deletedAt: deletion.at,
      imported: [],
      appended: [],
      conflicts: [],
      queued: 0,
      quarantined: 0,
      truncated: false,
    }
  }
  const remotePath = `${options.vaultPath ?? settings.vaultPath}/${noteName}`
  const queueFile = queuePath(options.root, `${options.root}/${noteName}`)
  const noteTarget = `${options.root}/${noteName}`

  let client
  try {
    client = createVaultClient(settings, { fetchImpl: options.fetchImpl })
  } catch (error) {
    // A cleartext URL is a configuration refusal, not a network failure: report
    // it before any request is attempted.
    return { attempted: false, ok: false, reason: error?.code ?? 'config', note: String(error?.message ?? error) }
  }

  return withNoteLock(noteTarget, () => withRemoteLock(`${settings.url}|${remotePath}`, async () => {
    // The local text is read inside the note lock, so an append that lands
    // between the caller's snapshot and this sync cannot be missed. A caller
    // that already has the exact text (tests, dry runs) may pass localText.
    let local = options.localText
    if (typeof local !== 'string') {
      try {
        const localNote = await readNote({ root: options.root, name: noteName })
        local = localNote.content
        if (localNote.truncated === true) {
          return {
            attempted: true,
            ok: false,
            reason: 'local-note-truncated',
            note: 'the local note was truncated before the sync, so a write would duplicate its tail; raise the size limit or split the note',
            truncated: true,
            imported: [],
            appended: [],
            conflicts: [],
            queued: 0,
            quarantined: 0,
            dryRun: options.dryRun === true,
          }
        }
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
        local = ''
      }
    }
    const { records, quarantined } = await readQueue(queueFile)
    const pending = () => records.filter((record) => record.state === 'pending')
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

      const readResult = await client.callToolResult(picked.read.tool, { [picked.read.pathParam]: remotePath }, { signal: options.signal })
      const missing = isMissingNote(readResult)
      if (readResult?.isError && !missing) {
        return { attempted: true, ok: false, reason: 'remote-read-failed', note: 'the vault read reported an error', truncated: false }
      }
      const remoteText = missing ? '' : noteTextOf(toolText(readResult))
      const remoteParsed = parseBlocks(remoteText)
      const localParsed = parseBlocks(local)

      const { imported: remoteCandidates, appended: localOnly, conflicts } = reconcile(local, remoteText)
      // A remote block whose marker hash does not match its own text is either
      // edited or half-written. Importing it would launder that corruption into
      // the local note, so it is refused and reported instead.
      const staleCandidates = remoteCandidates.filter((block) => block.stale === true)
      const remoteOnly = remoteCandidates.filter((block) => block.stale !== true)

      // A block the note carried after its last sync and no longer carries was
      // deleted locally; remember it so the vault cannot resurrect it.
      const noteKey = noteName.replace(/\.md$/i, '')
      if (options.forgetTombstones === true && options.dryRun !== true) {
        await forgetTombstones(options.root, noteKey)
      }
      const tombstoneMap = await readTombstones(options.root)
      const seen = await readSeen(options.root, noteKey)
      const localIds = new Set(localParsed.blocks.map((block) => block.id))
      const vanished = Object.keys(seen.blocks ?? {}).filter((id) => !localIds.has(id))
      if (options.dryRun !== true && vanished.length > 0) {
        await addTombstones(options.root, vanished.map((id) => ({ id, hash: seen.blocks[id], note: noteKey })))
        for (const id of vanished) tombstoneMap[id] = { note: noteKey }
      }
      const tombstoned = remoteOnly.filter((block) => tombstoneMap[block.id] !== undefined)
      const importable = remoteOnly.filter((block) => tombstoneMap[block.id] === undefined)

      const result = {
        attempted: true,
        ok: true,
        note: remotePath,
        local: { blocks: localParsed.blocks.length, unimportedVaultContent: freeform(remoteParsed) },
        remote: { blocks: remoteParsed.blocks.length, legacy: legacyMarkers(remoteText).length },
        writer: writer.row.name,
        writeMode: writer.mode,
        imported: importable.map((block) => block.id),
        tombstoned: tombstoned.map((block) => block.id),
        refused: staleCandidates.map((block) => block.id),
        staleImports: staleCandidates.length,
        would: options.dryRun === true
          ? { import: importable.map((block) => block.id), append: localOnly.map((block) => block.id), refuse: staleCandidates.map((block) => block.id) }
          : null,
        appended: [],
        conflicts,
        queued: pending().length,
        quarantined,
        truncated: false,
        staleMarkers: [...localParsed.blocks, ...remoteParsed.blocks].filter((block) => block.stale === true).length,
        dryRun: options.dryRun === true,
      }
      if (options.dryRun === true) return result

      if (importable.length > 0) {
        // The local note is about to change; keep what it looked like before.
        await backupNote(options.root, noteName, local)
        const text = importable.map((block) => block.text.trimEnd()).join('\n\n')
        await appendTextUnlocked(`${options.root}/${noteName}`, text)
      }

      const recordFailure = (block, error) => {
        const reason = error?.code ?? 'error'
        const index = records.findIndex((record) => record.blockId === block.id && record.hash === block.hash)
        if (index >= 0) {
          // The same block failing again advances its attempt count instead of
          // piling up a duplicate record no reader could tell apart.
          records[index] = advanceRecord(records[index], now, reason)
        } else {
          records.push({
            blockId: block.id,
            hash: block.hash,
            note: options.noteName,
            state: RETRYABLE.has(reason) ? 'pending' : 'dead',
            attempts: 1,
            nextAttemptAt: now + RETRY_DELAYS_MS[0],
            reason,
          })
        }
        result.queued = pending().length
        // A refused write is a failed sync, not a successful one with a note on
        // the side: the caller checks `ok` before it trusts the block counts.
        result.ok = false
        result.failed = true
        if (result.reason === undefined) {
          result.reason = RETRYABLE.has(reason) ? 'append-retry-scheduled' : 'append-refused'
        }
      }
      // Exact (id, hash) pairs this run wrote; the remote text read at the start
      // cannot show them, so confirmation checks both sources below.
      /** @type {Set<string>} */
      const writtenPairs = new Set()
      const payloadFor = (block) => {
        const marker = `<!-- dsh-block:v2 id=${block.id} hash=${block.hash} -->`
        return `${marker}\n${block.text.replace(/^<!--[^>]*-->\n?/, '')}`
      }
      const write = async (content) => {
        const reply = await client.callToolResult(writer.row.name, {
          [writer.row.pathParam]: remotePath,
          [writer.row.contentParam]: content,
        }, { signal: options.signal })
        // The MCP transport carries a tool refusal as isError, not as a
        // JSON-RPC error. Treating the answer as success would hide the loss
        // and let the queue record be deleted as if the block had landed.
        if (reply?.isError) {
          const text = toolText(reply).trim()
          throw Object.assign(new Error(text === '' ? 'the vault refused the write' : text), { code: 'tool-error' })
        }
      }

      if (localOnly.length > 0 && writer.mode === 'replace') {
        // The vault offers no revision-conditional write, so a replace can
        // silently discard an edit made in Obsidian between our read and our
        // write. It stays off unless the operator opted in; when they did, one
        // more read narrows the window but is not a compare-and-swap.
        const remoteNow = contentHash(remoteText)
        // A note the vault does not have yet has nothing to overwrite, so the
        // first replace is also the first sync and may proceed.
        if (missing !== true && (seen.remoteHash === undefined || seen.remoteHash === null)) {
          return {
            ...result,
            ok: false,
            reason: 'replace-unfenced',
            note: 'the remote revision of this note was never recorded; run a sync once (without local-only blocks) before allowing a replace',
            appended: [],
          }
        }
        if (missing !== true && seen.remoteHash !== remoteNow) {
          return {
            ...result,
            ok: false,
            reason: 'remote-changed-since-sync',
            note: 'the vault note differs from the revision recorded by the last sync; the replace was refused so the newer text is not overwritten',
            appended: [],
          }
        }
        if (settings.allowReplace !== true) {
          return {
            ...result,
            ok: false,
            reason: 'replace-not-fenced',
            note: `the tool "${writer.row.name}" replaces the whole note and the vault has no revision check; configure an appending tool, or set obsidianAllowReplace to accept the overwrite risk`,
            appended: [],
          }
        }
        const recheck = await client.callToolResult(picked.read.tool, { [picked.read.pathParam]: remotePath }, { signal: options.signal })
        const recheckMissing = isMissingNote(recheck)
        if (recheck?.isError && !recheckMissing) {
          return { ...result, ok: false, reason: 'remote-read-failed', note: 'the vault read before the replace reported an error', appended: [] }
        }
        const currentText = recheckMissing ? '' : noteTextOf(toolText(recheck))
        if (currentText !== remoteText) {
          return {
            ...result,
            ok: false,
            reason: 'remote-changed',
            note: 'the vault note changed after it was read; the replace was refused so the newer text is not overwritten',
            appended: [],
          }
        }
        // A replace tool becomes the whole note, so one call carries the remote
        // text plus every local-only block; one call per block would erase the
        // blocks written before it.
        const prefix = remoteText === '' || remoteText.endsWith('\n') ? remoteText : `${remoteText}\n`
        const whole = `${prefix}${localOnly.map(payloadFor).join('\n\n')}\n`
        try {
          await write(whole)
          result.appended.push(...localOnly.map((block) => block.id))
          for (const block of localOnly) writtenPairs.add(pairKey(block.id, block.hash))
        } catch (error) {
          for (const block of localOnly) recordFailure(block, error)
        }
      }

      if (writer.mode === 'append') {
        for (const block of localOnly) {
          try {
            await write(`${payloadFor(block)}\n`)
            result.appended.push(block.id)
            writtenPairs.add(pairKey(block.id, block.hash))
          } catch (error) {
            recordFailure(block, error)
          }
        }
      }

      // A reply is not proof that the vault stored the block. Read the note
      // back and confirm each written (id, hash) pair is actually present;
      // anything else keeps its queue record and the sync is not a success.
      let afterText = ''
      if (writtenPairs.size > 0) {
        const verifyRead = await client.callToolResult(picked.read.tool, { [picked.read.pathParam]: remotePath }, { signal: options.signal })
        if (verifyRead?.isError && !isMissingNote(verifyRead)) {
          result.ok = false
          result.reason = 'remote-acceptance-unverified'
        } else {
          afterText = isMissingNote(verifyRead) ? '' : noteTextOf(toolText(verifyRead))
        }
      }
      const confirmedByRead = new Set(parseBlocks(afterText).blocks.map((block) => pairKey(block.id, block.hash)))
      const unverified = localOnly.filter((block) => writtenPairs.has(pairKey(block.id, block.hash)) && !confirmedByRead.has(pairKey(block.id, block.hash)))
      if (unverified.length > 0) {
        for (const block of unverified) {
          recordFailure(block, Object.assign(new Error('the write was accepted but the block is not in the note'), { code: 'unverified' }))
        }
        result.reason = 'remote-acceptance-unverified'
        result.unverified = unverified.length
      }

      // A pair confirmed by the read-back no longer needs its queue record.
      // Everything else is written back, including dead records: they are the
      // only evidence left when a write was refused or never landed.
      const confirmedRemote = new Set([
        ...parseBlocks(remoteText).blocks.map((block) => pairKey(block.id, block.hash)),
        ...confirmedByRead,
      ])
      const remaining = records.filter((record) => !confirmedRemote.has(pairKey(record.blockId, record.hash)))
      await writeQueue(queueFile, remaining)
      // `queued` was snapshotted before the write; after a successful drain it
      // must report what the queue actually holds, or a clean retry looks like
      // it still owes the vault a block.
      result.queued = remaining.filter((record) => record.state === 'pending').length
      if (result.ok === true) {
        // The next sync compares against this snapshot to notice local deletions.
        const carried = new Map(localParsed.blocks.map((block) => [block.id, block.hash]))
        for (const block of importable) carried.set(block.id, block.hash)
        await writeSeen(options.root, noteKey, Object.fromEntries(carried), contentHash(afterText ?? remoteText))
        await clearDeletion(options.root, noteKey)
      }
      return result
    } catch (error) {
      return {
        attempted: true,
        ok: false,
        reason: error?.code ?? 'error',
        note: String(error?.message ?? error),
        queued: pending().length,
        truncated: false,
      }
    }
  }))
}

/** True when a queued record is due, according to the retry schedule. */
export function dueRecords(records, now) {
  return records.filter((record) => record.state === 'pending' && (record.nextAttemptAt ?? 0) <= now)
}

/** Advance a record after a retry, or mark it dead once the three attempts are spent. */
export function advanceRecord(record, now, reason) {
  const attempts = (record.attempts ?? 1) + 1
  const delay = RETRY_DELAYS_MS[Math.min(attempts - 2, RETRY_DELAYS_MS.length - 1)]
  // A dead record stays dead, and a permanent refusal (tool-error, config) is
  // terminal on the first failure: retrying it only repeats the same refusal
  // while telling the operator a retry is scheduled.
  if (record.state === 'dead') return record
  if (!RETRYABLE.has(reason)) return { ...record, attempts: record.attempts ?? 1, state: 'dead', reason, nextAttemptAt: 0 }
  if (attempts > 3) return { ...record, attempts: 3, state: 'dead', reason, nextAttemptAt: 0 }
  return { ...record, attempts, state: 'pending', nextAttemptAt: now + delay, reason }
}

export { LEGACY_MARKER, contentHash, renderBlockV2 }
