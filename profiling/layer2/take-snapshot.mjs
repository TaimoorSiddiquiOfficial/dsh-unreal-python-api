#!/usr/bin/env node
// Phase B layer 2: take one asset-residency snapshot from the running editor.
//
// Read-only: queries the Asset Registry, the in-memory set and each asset's
// loaded state. Nothing is loaded, unloaded or modified.
//
// Usage:
//   node take-snapshot.mjs <snapshotId> [--label text] [--scope /Game] [--out file.json]

import { takeSnapshot, DEFAULT_MONOLITH_URL } from './snapshot-lib.mjs'

const args = process.argv.slice(2)
const id = args[0]
if (!id) {
  console.error('usage: node take-snapshot.mjs <snapshotId> [--label text] [--scope /Game] [--out file]')
  process.exit(2)
}

/** Read a long option, or return its fallback. */
function option(name, fallback) {
  const index = args.indexOf(`--${name}`)
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback
}

const out = option('out', `Saved/Verification/phase-b/layer2/${id}.json`)
const summary = await takeSnapshot({
  url: option('monolith-url', DEFAULT_MONOLITH_URL),
  id,
  label: option('label', ''),
  scope: option('scope', '/Game'),
  out,
})
console.log(JSON.stringify(summary, null, 2))
