/**
 * Unreal Engine Python API symbol inventory.
 *
 * Reads the Sphinx `objects.inv` published beside the Unreal Engine Python API
 * documentation and keeps it in a local cache. Listing and searching then cost
 * no network round trip beyond the first load, and every returned row carries
 * the documentation page that describes it.
 *
 * @module dsh-unreal-python-api/inventory
 */

import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import zlib from 'node:zlib'

import { InventoryUnavailableError } from './errors.js'

/** Published documentation root for the Unreal Engine Python API. */
export const DEFAULT_DOC_BASE_URL = 'https://dev.epicgames.com/documentation/en-us/unreal-engine/python-api/'

/** Inventory file name Sphinx publishes next to the documentation pages. */
const INVENTORY_FILE = 'objects.inv'

/** Local cache file name for the downloaded inventory. */
/**
 * The only engine version Epic publishes a Python API inventory for today.
 *
 * The documentation site has a per-version URL shape, but every sub-path other
 * than this one answers with an HTML shell instead of a Sphinx inventory, so a
 * version that is not listed here has no documentation to read — which is an
 * answer, not a failure to hide.
 */
export const DOCUMENTED_VERSION = '5.8'

/** Cache file for one documented engine version, so a future 5.9 cannot overwrite 5.8. */
export function cacheFileName(version = DOCUMENTED_VERSION) {
  return `unreal-python-objects-${version}.inv`
}

/** Header lines Sphinx writes before the zlib-compressed body. */
const HEADER_LINES = 4

/** Caller-facing kind aliases mapped onto the Sphinx role names. */
const KIND_ALIASES = new Map([
  ['class', 'py:class'],
  ['method', 'py:method'],
  ['property', 'py:property'],
  ['attribute', 'py:attribute'],
  ['function', 'py:function'],
  ['doc', 'std:doc'],
  ['label', 'std:label'],
])

/** Sphinx role names mapped onto caller-facing kind names. */
const FRIENDLY_KINDS = new Map([
  ['py:class', 'class'],
  ['py:method', 'method'],
  ['py:property', 'property'],
  ['py:attribute', 'attribute'],
  ['py:function', 'function'],
  ['std:doc', 'doc'],
  ['std:label', 'label'],
])

/**
 * Resolve a caller-supplied kind to its Sphinx role name.
 * @param {string | undefined} kind Caller-supplied kind or alias.
 * @returns {string | undefined} Sphinx role name, or undefined for no filter.
 */
export function resolveKind(kind) {
  if (kind === undefined || kind === null || kind === '') return undefined
  const raw = String(kind).trim().toLowerCase()
  if (KIND_ALIASES.has(raw)) return KIND_ALIASES.get(raw)
  for (const role of FRIENDLY_KINDS.keys()) if (role === raw) return role
  throw new Error(`unknown kind '${kind}'; use class, method, property, attribute, function, doc, or label`)
}

/**
 * Name a Sphinx role for callers.
 * @param {string} role Sphinx role name.
 * @returns {string} Caller-facing kind name.
 */
export function friendlyKind(role) {
  return FRIENDLY_KINDS.get(role) ?? role
}

/**
 * Resolve the directory holding the cached inventory.
 * @param {string} [configured] Configured directory, when set.
 * @returns {string} Absolute cache directory.
 */
export function resolveCacheDir(configured) {
  if (configured) return configured
  const fromEnvironment = process.env.DSH_UNREAL_PYTHON_API_CACHE
  if (fromEnvironment) return fromEnvironment
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    return join(process.env.LOCALAPPDATA, 'dsh-unreal-python-api')
  }
  if (process.env.XDG_CACHE_HOME) return join(process.env.XDG_CACHE_HOME, 'dsh-unreal-python-api')
  return join(homedir(), '.cache', 'dsh-unreal-python-api')
}

/**
 * Build the documentation URL for an inventory URI.
 *
 * Sphinx writes `#$` when the entry's anchor is its own symbol name, so passing
 * the symbol lands the reader on the member rather than the top of the page.
 *
 * @param {string} docBaseUrl Documentation root.
 * @param {string} uri Inventory-relative URI, possibly with a fragment.
 * @param {string} [symbol] Symbol name, used when the URI carries the `#$` placeholder.
 * @returns {string} Absolute URL.
 */
export function pageUrl(docBaseUrl, uri, symbol) {
  const base = docBaseUrl.endsWith('/') ? docBaseUrl : `${docBaseUrl}/`
  const [path, fragment] = String(uri).split('#')
  if (fragment === undefined || fragment === '') return base + path
  if (fragment !== '$') return `${base}${path}#${fragment}`
  return symbol ? `${base}${path}#${symbol}` : base + path
}

/**
 * Inflate and parse an `objects.inv` byte payload into parallel arrays.
 *
 * Each inventory line is `name role priority uri displayname`; the display name
 * is last and may contain spaces, so only the first four fields are read.
 *
 * @param {Buffer} payload Raw inventory bytes including the header.
 * @returns {{version: string, names: string[], lower: string[], kinds: string[], uris: string[], index: Map<string, number>}} Parsed inventory.
 */
export function parseInventory(payload) {
  const header = []
  let offset = 0
  for (let line = 0; line < HEADER_LINES; line += 1) {
    const newline = payload.indexOf(10, offset)
    if (newline < 0) throw new Error('objects.inv ended inside its header')
    header.push(payload.subarray(offset, newline).toString('utf8'))
    offset = newline + 1
  }
  const versionLine = header.find((line) => line.startsWith('# Version:'))
  const version = versionLine ? versionLine.slice('# Version:'.length).trim() : 'unknown'
  const body = zlib.inflateSync(payload.subarray(offset)).toString('utf8')

  const names = []
  const kinds = []
  const uris = []
  for (const line of body.split('\n')) {
    if (line === '') continue
    const parts = line.split(' ')
    if (parts.length < 5) continue
    names.push(parts[0])
    kinds.push(parts[1])
    uris.push(parts[3])
  }
  const lower = names.map((name) => name.toLowerCase())
  const index = new Map()
  for (let position = 0; position < names.length; position += 1) {
    if (!index.has(names[position])) index.set(names[position], position)
  }
  return { version, names, lower, kinds, uris, index }
}

/**
 * Count symbols per kind.
 * @param {object} inventory Parsed inventory.
 * @returns {Array<{kind: string, count: number}>} Counts, largest first.
 */
export function summarize(inventory) {
  const counts = new Map()
  for (const role of inventory.kinds) {
    const kind = friendlyKind(role)
    counts.set(kind, (counts.get(kind) ?? 0) + 1)
  }
  return [...counts.entries()]
    .map(([kind, count]) => ({ kind, count }))
    .sort((left, right) => right.count - left.count || left.kind.localeCompare(right.kind))
}

/**
 * List the direct members of a namespace or class.
 * @param {object} inventory Parsed inventory.
 * @param {{parent: string, kind?: string, limit: number}} options Listing options.
 * @returns {{total: number, rows: Array<{name: string, kind: string, url: string}>, counts: Array<{kind: string, count: number}>, truncated: boolean}} Listing result.
 */
export function listChildren(inventory, { parent, kind, limit }) {
  const wanted = resolveKind(kind)
  const trimmed = String(parent).trim()
  if (trimmed === '') throw new Error('parent must not be empty')
  const prefix = trimmed.endsWith('.') ? trimmed : `${trimmed}.`
  const counts = new Map()
  const rows = []
  let total = 0
  let filtered = 0
  for (let position = 0; position < inventory.names.length; position += 1) {
    const name = inventory.names[position]
    if (!name.startsWith(prefix)) continue
    const rest = name.slice(prefix.length)
    if (rest === '' || rest.includes('.')) continue
    total += 1
    const friendly = friendlyKind(inventory.kinds[position])
    counts.set(friendly, (counts.get(friendly) ?? 0) + 1)
    if (wanted !== undefined && inventory.kinds[position] !== wanted) continue
    filtered += 1
    if (rows.length < limit) {
      rows.push({ name, kind: friendly, url: pageUrl(inventory.docBaseUrl, inventory.uris[position], name) })
    }
  }
  return {
    total: filtered,
    rows,
    counts: [...counts.entries()].map(([name, count]) => ({ kind: name, count })).sort((left, right) => right.count - left.count),
    truncated: filtered > rows.length,
  }
}

/**
 * Search symbols by name.
 *
 * Ranking: exact name, case-insensitive exact, member-name prefix (so
 * `set_actor` reaches `unreal.Actor.set_actor_scale3d`), then any substring.
 *
 * @param {object} inventory Parsed inventory.
 * @param {{query: string, kind?: string, parent?: string, limit: number}} options Search options.
 * @returns {{matches: Array<{name: string, kind: string, url: string}>, total: number, truncated: boolean}} Search result.
 */
export function searchSymbols(inventory, { query, kind, parent, limit }) {
  const wanted = resolveKind(kind)
  const needle = String(query).trim()
  if (needle === '') throw new Error('query must not be empty')
  const lowered = needle.toLowerCase()
  const prefix = parent === undefined || parent === '' ? '' : (() => {
    const trimmed = String(parent).trim()
    return trimmed.endsWith('.') ? trimmed : `${trimmed}.`
  })()

  const exact = []
  const caseInsensitive = []
  const memberPrefix = []
  const substring = []
  const cap = limit * 8
  let total = 0

  for (let position = 0; position < inventory.names.length; position += 1) {
    if (wanted !== undefined && inventory.kinds[position] !== wanted) continue
    const name = inventory.names[position]
    if (prefix !== '' && !name.startsWith(prefix)) continue
    const lower = inventory.lower[position]
    const member = lower.slice(lower.lastIndexOf('.') + 1)
    let bucket = null
    if (name === needle) bucket = exact
    else if (lower === lowered) bucket = caseInsensitive
    else if (member.startsWith(lowered)) bucket = memberPrefix
    else if (lower.includes(lowered)) bucket = substring
    if (bucket === null) continue
    total += 1
    if (exact.length + caseInsensitive.length + memberPrefix.length + substring.length < cap) bucket.push(position)
  }

  const ordered = [...exact, ...caseInsensitive, ...memberPrefix, ...substring]
  const shown = ordered.slice(0, limit)
  return {
    matches: shown.map((position) => ({
      name: inventory.names[position],
      kind: friendlyKind(inventory.kinds[position]),
      url: pageUrl(inventory.docBaseUrl, inventory.uris[position], inventory.names[position]),
    })),
    total,
    truncated: total > shown.length,
  }
}

/**
 * Download the inventory when the cache is missing or stale, then parse it.
 *
 * A stale cache is preferable to no inventory, so a failed refresh falls back
 * to whatever the cache already holds.
 *
 * @param {{docBaseUrl: string, cacheDir: string, refreshHours: number, timeoutMs: number}} options Load options.
 * @returns {Promise<{inventory: object, version: string, source: string, url: string, cacheFile: string}>} Loaded inventory and provenance.
 */
export async function loadInventory({ docBaseUrl, cacheDir, refreshHours, timeoutMs, version = DOCUMENTED_VERSION }) {
  const file = join(cacheDir, cacheFileName(version))
  const url = new URL(INVENTORY_FILE, docBaseUrl.endsWith('/') ? docBaseUrl : `${docBaseUrl}/`).href
  let payload = null
  let source = 'cache'

  try {
    const info = await stat(file)
    const maxAgeMs = refreshHours * 3_600_000
    if (refreshHours > 0 && Date.now() - info.mtimeMs < maxAgeMs) payload = await readFile(file)
  } catch {
    payload = null
  }

  if (payload === null) {
    try {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(timeoutMs),
        headers: { 'user-agent': 'dsh-unreal-python-api' },
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      payload = Buffer.from(await response.arrayBuffer())
      await mkdir(cacheDir, { recursive: true })
      await writeFile(`${file}.tmp`, payload)
      await rename(`${file}.tmp`, file)
      source = 'network'
    } catch (error) {
      try {
        payload = await readFile(file)
        source = 'stale-cache'
      } catch {
        throw new InventoryUnavailableError(`cannot read the Unreal Python API inventory from ${url}: ${error.message}`, { cause: error })
      }
    }
  }

  const inventory = parseInventory(payload)
  inventory.docBaseUrl = docBaseUrl
  return { inventory, version: inventory.version, documentedVersion: version, source, url, cacheFile: file }
}
