/**
 * An append that is retried must not write the same block twice.
 *
 * The ledger maps a caller-supplied key to the first result, so a repeated
 * request answers with that result and `duplicate: true` instead of appending.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'

const LEDGER = '.upapi-idempotency.json'
const KEEP = 200

async function readLedger(file) {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch (error) {
    if (error.code === 'ENOENT') return {}
    return {}
  }
}

/** Remember `key` → `result`; returns the previous result when the key exists. */
export async function replayAppend(root, key) {
  if (!key) return null
  const ledger = await readLedger(path.join(root, LEDGER))
  const hit = ledger[key]
  return hit ? { ...hit, duplicate: true } : null
}

/** Record a completed append for `key`, pruning the oldest entries. */
export async function rememberAppend(root, key, result) {
  if (!key) return
  const dir = path.resolve(root)
  await mkdir(dir, { recursive: true })
  const file = path.join(dir, LEDGER)
  const ledger = await readLedger(file)
  // Store metadata only, never the block text. A replay only has to answer
  // "duplicate", so the note body stays out of the plaintext ledger; pick the
  // safe fields explicitly so a future result cannot leak text by spreading.
  ledger[key] = {
    at: new Date().toISOString(),
    path: result?.path,
    created: result?.created,
    bytes: result?.bytes,
  }
  const keys = Object.keys(ledger)
  for (const old of keys.slice(0, Math.max(0, keys.length - KEEP))) delete ledger[old]
  const temporary = `${file}.tmp`
  await writeFile(temporary, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8')
  await rename(temporary, file)
}

/**
 * Forget every ledger entry that belongs to one note. A deleted note must not
 * leave its text behind in the idempotency ledger, and a replayed key for that
 * note would point at a block the operator no longer wants.
 */
export async function forgetNote(root, noteName) {
  const name = String(noteName).replace(/\.md$/i, '').toLowerCase()
  const file = path.join(root, LEDGER)
  const ledger = await readLedger(file)
  const keys = Object.keys(ledger).filter((key) => {
    const notePath = String(ledger[key]?.path ?? '')
    return path.basename(notePath).replace(/\.md$/i, '').toLowerCase() === name
  })
  if (keys.length === 0) return 0
  for (const key of keys) delete ledger[key]
  const temporary = `${file}.tmp`
  await writeFile(temporary, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8')
  await rename(temporary, file)
  return keys.length
}
