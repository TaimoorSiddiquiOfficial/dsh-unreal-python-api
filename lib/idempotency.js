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
  ledger[key] = { at: new Date().toISOString(), ...result }
  const keys = Object.keys(ledger)
  for (const old of keys.slice(0, Math.max(0, keys.length - KEEP))) delete ledger[old]
  const temporary = `${file}.tmp`
  await writeFile(temporary, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8')
  await rename(temporary, file)
}
