/**
 * Project intelligence over the Monolith index.
 *
 * Only what a live call has actually proven goes here. The Monolith project
 * index answers `get_stats` and `find_by_type`; both are already on the client's
 * read-only allowlist, so this module never needs a write path. Name search and
 * reference tracing are not guessed here: their parameter shapes get pinned
 * against a running editor before they are added.
 *
 * @module
 */

/** The actions this module can prove today. */
export const SCOUT_ACTIONS = ['type', 'stats']

/** Default and maximum page size for asset listing. */
export const DEFAULT_LIMIT = 50
export const MAX_LIMIT = 500

/** Clamp a caller's limit into the range the index handles politely. */
export function clampLimit(limit) {
  const value = Number(limit)
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_LIMIT
  return Math.min(Math.floor(value), MAX_LIMIT)
}

/**
 * Build the `find_by_type` parameters.
 *
 * `asset_type` is the short class name the index stores ("Blueprint",
 * "StaticMesh"); `module` narrows to assets owned by one module.
 */
export function findByTypeParams({ assetType, module, limit }) {
  const type = String(assetType ?? '').trim()
  if (type === '') {
    throw new TypeError('assetType is required for action "type"')
  }
  const params = { asset_type: type, limit: clampLimit(limit) }
  const owner = String(module ?? '').trim()
  if (owner !== '') params.module = owner
  return params
}

/**
 * Pull a uniform list out of whatever shape the index answered with.
 *
 * The index has used `assets`, `results` and a bare array across versions, and
 * the caller deserves the same answer either way. Unknown shapes are not
 * invented: the count comes back as 0 and `shape` says what was seen.
 */
export function normalizeAssetList(payload) {
  const body = payload?.data ?? payload
  const candidates = [body?.assets, body?.results, body?.items, Array.isArray(body) ? body : undefined]
  const array = candidates.find((value) => Array.isArray(value))
  if (array === undefined) {
    return { items: [], total: 0, shape: Object.keys(body ?? {}).slice(0, 8) }
  }
  const items = array.slice(0, MAX_LIMIT).map((entry) => {
    if (typeof entry === 'string') return { path: entry, name: entry.split('/').pop() ?? entry, class: null }
    return {
      path: entry?.path ?? entry?.asset_path ?? entry?.object_path ?? null,
      name: entry?.name ?? entry?.asset_name ?? null,
      class: entry?.class ?? entry?.asset_class ?? entry?.type ?? null,
    }
  })
  return { items, total: array.length, shape: null }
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

/** Ask the index for project-wide counts and health. */
export async function projectStats({ client, signal }) {
  const payload = await client.callReadOnly('project_query', { action: 'get_stats', params: {} }, { signal })
  const body = payload?.data ?? payload
  const stats = body?.stats ?? {}
  return {
    indexing: body?.indexing === true,
    levelIndexState: typeof stats.level_index_state === 'string' ? stats.level_index_state : null,
    counts: Object.fromEntries(
      Object.entries(stats).filter(([, value]) => typeof value === 'number'),
    ),
    raw: payload,
  }
}

/** Dispatch one scout action. */
export async function scout({ client, action, assetType, module, limit, signal }) {
  if (action === 'stats') return projectStats({ client, signal })
  if (action === 'type') return projectTypes({ client, assetType, module, limit, signal })
  throw new TypeError(`action must be one of ${SCOUT_ACTIONS.join(', ')}; got ${JSON.stringify(action)}`)
}
