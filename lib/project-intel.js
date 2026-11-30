/**
 * Project intelligence over the Monolith index.
 *
 * Every parameter shape here was answered by a live index before it was written
 * down, and every response shape is normalised from what the index actually
 * returned:
 *   find_by_type    -> { success, assets: [{ package_path, asset_name, asset_class, module_name }], count }
 *   search          -> { success, results: [{ asset_path, asset_name, asset_class, module_name }], count }
 *   find_references -> { success, asset_path, references: { depends_on: [], referenced_by: [] } }
 *   get_stats       -> { success, indexing, stats: { ... numeric counts, level_index_state } }
 *
 * All four are already on the client's read-only allowlist, so nothing here
 * needs a write path.
 *
 * @module
 */

/** The actions this module can prove. */
export const SCOUT_ACTIONS = ['type', 'stats', 'search', 'references']

/** Default and maximum page size for listings. */
export const DEFAULT_LIMIT = 50
export const MAX_LIMIT = 500

/** Search allows a wider page than the class listing. */
export const MAX_SEARCH_LIMIT = 1000

/** How far a reference trace may walk, and how big the resulting graph may grow. */
export const MAX_REFERENCE_DEPTH = 3
export const MAX_GRAPH_NODES = 200
export const MAX_GRAPH_EDGES = 500

/** Clamp a caller's limit into the range the index handles politely. */
export function clampLimit(limit, maximum = MAX_LIMIT) {
  const value = Number(limit)
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_LIMIT
  return Math.min(Math.floor(value), maximum)
}

/** Build the `find_by_type` parameters. */
export function findByTypeParams({ assetType, module, limit }) {
  const type = String(assetType ?? '').trim()
  if (type === '') throw new TypeError('assetType is required for action "type"')
  const params = { asset_type: type, limit: clampLimit(limit) }
  const owner = String(module ?? '').trim()
  if (owner !== '') params.module = owner
  return params
}

/** Build the `search` parameters (FTS5 query, optional class filter). */
export function searchParams({ query, assetClass, limit }) {
  const text = String(query ?? '').trim()
  if (text === '') throw new TypeError('query is required for action "search"')
  const params = { query: text, limit: clampLimit(limit, MAX_SEARCH_LIMIT) }
  const classes = Array.isArray(assetClass) ? assetClass : assetClass === undefined || assetClass === '' ? [] : [assetClass]
  const cleaned = classes.map((entry) => String(entry).trim()).filter(Boolean).slice(0, 32)
  if (cleaned.length > 0) params.asset_class = cleaned.length === 1 ? cleaned[0] : cleaned
  return params
}

/** Build the `find_references` parameters. */
export function referencesParams({ assetPath }) {
  const path = String(assetPath ?? '').trim()
  if (path === '') throw new TypeError('assetPath is required for action "references"')
  if (!path.startsWith('/')) throw new TypeError('assetPath must be a package path, for example /Game/Characters/BP_Hero')
  return { asset_path: path }
}

/** Pull one asset out of whichever field names the index used. */
function assetOf(entry) {
  if (typeof entry === 'string') {
    return { path: entry, name: entry.split('/').pop() ?? entry, class: null }
  }
  return {
    path: entry?.package_path ?? entry?.asset_path ?? entry?.path ?? entry?.object_path ?? null,
    name: entry?.asset_name ?? entry?.name ?? null,
    class: entry?.asset_class ?? entry?.class ?? entry?.type ?? null,
  }
}

/** Pull a uniform list out of whatever shape the index answered with. */
export function normalizeAssetList(payload) {
  const body = payload?.data ?? payload
  const candidates = [body?.assets, body?.results, body?.items, Array.isArray(body) ? body : undefined]
  const array = candidates.find((value) => Array.isArray(value))
  if (array === undefined) {
    return { items: [], total: 0, shape: Object.keys(body ?? {}).slice(0, 8) }
  }
  const items = array.slice(0, MAX_SEARCH_LIMIT).map(assetOf)
  const reported = Number(body?.count)
  return { items, total: Number.isFinite(reported) ? reported : items.length, shape: null }
}

/**
 * Normalise a reference answer.
 *
 * `depends_on` is what the asset uses; `referenced_by` is what would break if it
 * changed. Both are reported, because the second is the one that hurts.
 */
export function normalizeReferences(payload) {
  const body = payload?.data ?? payload
  const references = body?.references ?? {}
  const toItems = (value) => (Array.isArray(value) ? value.map(assetOf) : [])
  const dependsOn = toItems(references.depends_on)
  const referencedBy = toItems(references.referenced_by)
  return {
    assetPath: typeof body?.asset_path === 'string' ? body.asset_path : null,
    items: referencedBy,
    counts: { depends_on: dependsOn.length, referenced_by: referencedBy.length },
    dependsOn,
  }
}

/** Ask the index for every asset of one class. */
export async function projectTypes({ client, assetType, module, limit, signal }) {
  const payload = await client.callReadOnly(
    'project_query',
    { action: 'find_by_type', params: findByTypeParams({ assetType, module, limit }) },
    { signal },
  )
  return { ...normalizeAssetList(payload), raw: payload }
}

/** Full-text search across the indexed project. */
export async function projectSearch({ client, query, assetClass, limit, signal }) {
  const payload = await client.callReadOnly(
    'project_query',
    { action: 'search', params: searchParams({ query, assetClass, limit }) },
    { signal },
  )
  return { ...normalizeAssetList(payload), raw: payload }
}

/**
 * Trace what references, and is referenced by, one asset, up to `depth` hops.
 *
 * Monolith answers one asset at a time, so the walk happens here: every level is
 * one indexed lookup per node, both node and edge sets are capped, and visited
 * paths are never expanded twice, so a cycle or a hub asset cannot turn a trace
 * into an unbounded crawl.
 */
export async function projectReferences({ client, assetPath, depth = 1, direction = 'both', signal }) {
  const hops = Math.trunc(Number(depth))
  if (!Number.isFinite(hops) || hops < 1 || hops > MAX_REFERENCE_DEPTH) {
    throw new TypeError(`depth must be a whole number from 1 to ${MAX_REFERENCE_DEPTH}; got ${JSON.stringify(depth)}`)
  }
  if (direction !== 'both' && direction !== 'depends_on' && direction !== 'referenced_by') {
    throw new TypeError(`direction must be both, depends_on or referenced_by; got ${JSON.stringify(direction)}`)
  }
  const nodes = [{ path: assetPath, depth: 0 }]
  const seen = new Set([assetPath])
  const edges = []
  const edgeKeys = new Set()
  let frontier = [{ path: assetPath }]
  let truncated = false
  let calls = 0
  let root = null

  /**
   * Add one relationship atomically: an edge may only join the graph when both
   * of its endpoints are already, or can be, in the returned node set.
   */
  const addRelationship = (from, to, hop, next) => {
    if (!from || !to) return true
    const key = `${from} -> ${to}`
    if (edgeKeys.has(key)) return true
    const missing = []
    for (const path of [from, to]) {
      if (!path || seen.has(path) || missing.includes(path)) continue
      missing.push(path)
    }
    if (nodes.length + missing.length > MAX_GRAPH_NODES || edges.length >= MAX_GRAPH_EDGES) {
      truncated = true
      return false
    }
    for (const path of missing) {
      seen.add(path)
      nodes.push({ path, depth: hop })
      next.push({ path })
    }
    edgeKeys.add(key)
    edges.push({ from, to })
    return true
  }

  for (let hop = 1; hop <= hops && frontier.length > 0 && !truncated; hop += 1) {
    const next = []
    for (const node of frontier) {
      if (truncated) break
      if (calls >= MAX_GRAPH_NODES) {
        truncated = true
        break
      }
      const payload = await client.callReadOnly(
        'project_query',
        { action: 'find_references', params: referencesParams({ assetPath: node.path }) },
        { signal },
      )
      calls += 1
      const answer = normalizeReferences(payload)
      if (root === null) {
        root = { ...answer, raw: payload }
      }
      const uses = direction === 'referenced_by' ? [] : answer.dependsOn
      const usedBy = direction === 'depends_on' ? [] : answer.items
      for (const item of uses) {
        if (!addRelationship(node.path, item.path, hop, next)) break
      }
      if (truncated) break
      for (const item of usedBy) {
        if (!addRelationship(item.path, node.path, hop, next)) break
      }
      if (truncated) break
    }
    frontier = next
  }

  return {
    ...(root ?? { assetPath, items: [], counts: { depends_on: 0, referenced_by: 0 }, dependsOn: [], raw: null }),
    graph: { root: assetPath, depth: hops, direction, nodes, edges, truncated, calls },
  }
}

/** Ask the index for project-wide counts and health. */
export async function projectStats({ client, signal }) {
  const payload = await client.callReadOnly('project_query', { action: 'get_stats', params: {} }, { signal })
  const body = payload?.data ?? payload
  const stats = body?.stats ?? {}
  return {
    indexing: body?.indexing === true,
    levelIndexState: typeof stats.level_index_state === 'string' ? stats.level_index_state : null,
    counts: Object.fromEntries(Object.entries(stats).filter(([, value]) => typeof value === 'number')),
    raw: payload,
  }
}

/** Dispatch one scout action. */
export async function scout({ client, action, assetType, assetClass, module, limit, query, assetPath, depth, direction, signal }) {
  if (action === 'stats') return projectStats({ client, signal })
  if (action === 'type') return projectTypes({ client, assetType, module, limit, signal })
  if (action === 'search') return projectSearch({ client, query, assetClass, limit, signal })
  if (action === 'references') return projectReferences({ client, assetPath, depth, direction, signal })
  throw new TypeError(`action must be one of ${SCOUT_ACTIONS.join(', ')}; got ${JSON.stringify(action)}`)
}
