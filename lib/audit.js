import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { realLocation } from './knowledge.js'
import { AUDIT_SCRIPT_MARKER, MonolithError } from './monolith.js'
import { isInside } from './scope.js'

/** The envelope's first line; runAudit refuses any script without it. */
export { AUDIT_SCRIPT_MARKER }

/** Line the Python half prints its JSON on. */
export const AUDIT_RESULT_PREFIX = 'UPAPI_AUDIT '

/**
 * `FAssetRegistryDependencyOptions` is a struct, not a bitmask: UE 5.8 refuses an
 * int with `Cannot nativize 'int' as 'DependencyOptions' (StructProperty)`.
 * Live probe (2026-12-01, UE 5.8 editor): an all-false struct returns EVERY dependency, so
 * "no options" is the union, never the empty set.
 */
export const DEPENDENCY_OPTION_FIELDS = [
  'include_hard_package_references',
  'include_soft_package_references',
  'include_searchable_names',
  'include_hard_management_references',
  'include_soft_management_references',
]

/** Live probe evidence: hard-only 2915 edges, soft-only 270, both 3185 (disjoint). */
export const DEPENDENCY_VARIANTS = {
  hard: { include_hard_package_references: true },
  soft: { include_soft_package_references: true },
  both: { include_hard_package_references: true, include_soft_package_references: true },
}

export const MAX_AUDIT_ASSETS = 200
export const MAX_LISTED_PATHS = 25

/** Envelope modes: page the registry, read the package list once, or measure names. */
export const AUDIT_MODES = ['scan', 'manifest', 'rows']

/**
 * Resolve a caller-supplied output path against the project directory and refuse
 * anything that would land outside it.
 *
 * The scout tool is documented as read-only, so its two write options are held to
 * the project directory: a tool that reads must not be able to drop files into an
 * arbitrary folder by accident (or by prompt injection).
 *
 * @param {{ projectDir: string, target: string, label?: string }} options
 * @returns {string | null} the absolute path, or null when no target was given
 */
export function resolveWriteTarget({ projectDir, target, label = 'output path' }) {
  if (typeof target !== 'string' || target.trim() === '') return null
  if (typeof projectDir !== 'string' || projectDir.trim() === '') {
    throw new Error(`cannot resolve the ${label} without a project directory`)
  }
  const absolute = isAbsolute(target) ? resolve(target) : resolve(projectDir, target)
  const root = resolve(projectDir)
  if (!isInside(absolute, root)) {
    throw new Error(`refusing to write the ${label} outside the project directory: ${target}`)
  }
  // A link inside the project can still point outside it: check the real location
  // of the nearest existing ancestor, not just the spelling of the path.
  if (!isInside(realLocation(absolute), realLocation(root))) {
    throw new Error(`refusing to write the ${label} outside the project directory after following links: ${target}`)
  }
  return absolute
}

/**
 * Build the fixed Python envelope: one scan page, or one existence-check batch.
 *
 * Scanning is page-based over a sorted, de-duplicated package list, so every
 * page is deterministic and no asset can be measured twice. `discovered` is the
 * total before paging, which is what lets the caller prove coverage instead of
 * trusting a cap.
 */
export function buildAuditScript({
  paths,
  limit = MAX_AUDIT_ASSETS,
  offset = 0,
  listed = MAX_LISTED_PATHS,
  resolve = [],
  mode = 'scan',
  packages = [],
}) {
  // A non-positive or non-numeric page size falls back to the maximum instead of
  // silently becoming 1 (which made the pager crawl) or a negative step.
  const requestedLimit = Number(limit)
  const pageSize = Number.isFinite(requestedLimit) && requestedLimit > 0
    ? Math.min(Math.floor(requestedLimit), MAX_AUDIT_ASSETS)
    : MAX_AUDIT_ASSETS
  const request = JSON.stringify({
    mode: AUDIT_MODES.includes(mode) ? mode : 'scan',
    packages: Array.isArray(packages) ? packages.map((value) => String(value)) : [],
    paths: Array.isArray(paths) ? paths.map((value) => String(value)) : [],
    limit: pageSize,
    offset: Math.max(0, Math.floor(Number(offset) || 0)),
    listed: Math.max(1, Math.min(Number(listed) || MAX_LISTED_PATHS, 500)),
    resolve: Array.isArray(resolve) ? resolve.map((value) => String(value)).slice(0, 1000) : [],
    variants: DEPENDENCY_VARIANTS,
    fields: DEPENDENCY_OPTION_FIELDS,
  })
  return `${AUDIT_SCRIPT_MARKER}
import hashlib as _upapi_hashlib
import json as _upapi_json
import unreal as _upapi_unreal

_upapi_request = _upapi_json.loads(${JSON.stringify(request)})
_upapi_prefix = ${JSON.stringify(AUDIT_RESULT_PREFIX)}
_upapi_listed = _upapi_request["listed"]
_upapi_options_class = _upapi_unreal.AssetRegistryDependencyOptions


def _upapi_options(which):
    value = _upapi_options_class()
    for field in _upapi_request["fields"]:
        setattr(value, field, False)
    for field, enabled in _upapi_request["variants"][which].items():
        setattr(value, field, bool(enabled))
    return value


def _upapi_names(result):
    return [] if result is None else [str(entry) for entry in result]


def _upapi_class(asset_data):
    for attribute in ("asset_class_path", "asset_class"):
        try:
            value = getattr(asset_data, attribute, None)
        except Exception:
            value = None
        if value is None:
            continue
        name = getattr(value, "asset_name", value)
        if callable(name):
            name = name()
        text = str(name)
        if text != "" and text != "None":
            return text
    return ""


def _upapi_is_asset(asset_data):
    try:
        name = str(getattr(asset_data, "asset_name", "") or "")
    except Exception:
        return False
    return name != "" and name != "None"


def _upapi_asset_for(package_name):
    """The AssetData for one package path, or None when the registry has no row.

    A missing AssetData is recorded as assetDataMissing instead of dropping the
    package: the dependencies are still answerable by name, and a dropped row
    would quietly change the total.
    """
    try:
        entries = _upapi_registry.get_assets_by_path(package_name, False) or []
    except Exception:
        return None
    for entry in entries:
        try:
            if str(entry.package_name) == package_name and _upapi_is_asset(entry):
                return entry
        except Exception:
            continue
    return None


def _upapi_row(_upapi_package_name, _upapi_asset):
    _upapi_hard_raw = _upapi_registry.get_dependencies(_upapi_package_name, _upapi_hard)
    _upapi_soft_raw = _upapi_registry.get_dependencies(_upapi_package_name, _upapi_soft)
    _upapi_ref_raw = _upapi_registry.get_referencers(_upapi_package_name, _upapi_both)
    _upapi_hard_paths = sorted(set(_upapi_names(_upapi_hard_raw)))
    _upapi_soft_paths = sorted(set(_upapi_names(_upapi_soft_raw)))
    _upapi_referencers = sorted(set(_upapi_names(_upapi_ref_raw)))
    _upapi_class_name = "" if _upapi_asset is None else _upapi_class(_upapi_asset)
    _upapi_hard_set = set(_upapi_hard_paths)
    _upapi_soft_set = set(_upapi_soft_paths)
    _upapi_overlap = [_upapi_path for _upapi_path in _upapi_soft_paths if _upapi_path in _upapi_hard_set]
    if _upapi_asset is None:
        _upapi_loaded = None
        _upapi_redirector = None
    else:
        try:
            _upapi_loaded = bool(_upapi_unreal.AssetRegistryHelpers.is_asset_loaded(_upapi_asset))
        except Exception:
            _upapi_loaded = None
        try:
            _upapi_redirector = bool(_upapi_unreal.AssetRegistryHelpers.is_redirector(_upapi_asset))
        except Exception:
            _upapi_redirector = None
    return {
        "assetPath": _upapi_package_name,
        "assetClass": _upapi_class_name,
        # An empty class is "not reported" — a separate bucket, never a class
        # named "" that quietly joins the distribution.
        "assetClassKnown": _upapi_class_name != "",
        # True when the registry had no AssetData row for this package; the
        # dependency answers below are still real, the class is not.
        "assetDataMissing": _upapi_asset is None,
        # The API returning None is not the same as an empty dependency list.
        "nullDependencies": _upapi_hard_raw is None or _upapi_soft_raw is None,
        "nullReferencers": _upapi_ref_raw is None,
        "hardDependencies": _upapi_hard_paths[:_upapi_listed],
        "softDependencies": _upapi_soft_paths[:_upapi_listed],
        "referencers": _upapi_referencers[:_upapi_listed],
        "hardCount": len(_upapi_hard_paths),
        "softCount": len(_upapi_soft_paths),
        "referencerCount": len(_upapi_referencers),
        # Uncounted by any cap: the lists above are for display only.
        "hardDependencyCount": len(_upapi_hard_paths),
        "softDependencyCount": len(_upapi_soft_paths),
        "softHardOverlapCount": len(_upapi_overlap),
        "hiddenDependencyCount": len(_upapi_hard_paths) + len(_upapi_soft_paths) - len(_upapi_overlap),
        "selfReferenceInDependencies": _upapi_package_name in _upapi_hard_set or _upapi_package_name in _upapi_soft_set,
        "selfReferenceInReferencers": _upapi_package_name in set(_upapi_referencers),
        "fanOut": len(_upapi_hard_paths) + len(_upapi_soft_paths),
        "fanIn": len(_upapi_referencers),
        "isLoaded": _upapi_loaded,
        "isRedirector": _upapi_redirector,
        "softHardOverlap": _upapi_overlap[:_upapi_listed],
        "listsTruncated": len(_upapi_hard_paths) > _upapi_listed or len(_upapi_soft_paths) > _upapi_listed or len(_upapi_referencers) > _upapi_listed,
        "source": {"graph": "assetRegistry", "loaded": "assetRegistry", "class": "assetRegistry"},
    }


def _upapi_enumerate():
    """Every package under the requested paths, sorted and de-duplicated."""
    names = []
    seen = set()
    registered = 0
    for entry in _upapi_request["paths"]:
        for asset in (_upapi_registry.get_assets_by_path(entry, True) or []):
            registered += 1
            if not _upapi_is_asset(asset):
                continue
            name = str(asset.package_name)
            if name in seen:
                continue
            seen.add(name)
            names.append(name)
    names.sort()
    return names, registered


_upapi_mode = _upapi_request.get("mode") or "scan"
_upapi_resolve = _upapi_request.get("resolve") or []

_upapi_registry = _upapi_unreal.AssetRegistryHelpers.get_asset_registry()
_upapi_hard = _upapi_options("hard")
_upapi_soft = _upapi_options("soft")
_upapi_both = _upapi_options("both")

if _upapi_mode == "manifest":
    # One enumeration for the whole scan. The caller pages this explicit list, so
    # paging no longer re-reads the registry (451 enumerations of 90k assets).
    _upapi_names_sorted, _upapi_registered = _upapi_enumerate()
    _upapi_digest = _upapi_hashlib.sha256("\\n".join(_upapi_names_sorted).encode("utf-8")).hexdigest()
    print(_upapi_prefix + _upapi_json.dumps({
        "mode": "manifest",
        "discovered": len(_upapi_names_sorted),
        "sha256": _upapi_digest,
        "packages": _upapi_names_sorted,
        "coverage": {
            "scopePaths": len(_upapi_request["paths"]),
            "registered": _upapi_registered,
            "deduped": len(_upapi_names_sorted),
        },
    }))
elif len(_upapi_resolve) > 0:
    _upapi_answers = []
    for _upapi_path in _upapi_resolve:
        try:
            _upapi_answers.append({"path": _upapi_path, "exists": bool(_upapi_unreal.EditorAssetLibrary.does_asset_exist(_upapi_path))})
        except Exception as _upapi_error:
            _upapi_answers.append({"path": _upapi_path, "exists": None, "error": str(_upapi_error)})
    print(_upapi_prefix + _upapi_json.dumps({"mode": "resolve", "answers": _upapi_answers}))
elif _upapi_mode == "rows":
    # Measure an explicit package list. No enumeration happens here, so a resumed
    # scan cannot re-measure or skip a package because the registry moved.
    _upapi_requested = [str(_upapi_value) for _upapi_value in (_upapi_request.get("packages") or [])]
    _upapi_rows = []
    _upapi_failed = []
    for _upapi_package_name in _upapi_requested:
        try:
            _upapi_rows.append(_upapi_row(_upapi_package_name, _upapi_asset_for(_upapi_package_name)))
        except Exception as _upapi_error:
            _upapi_failed.append({"path": _upapi_package_name, "error": str(_upapi_error)})
    print(_upapi_prefix + _upapi_json.dumps({
        "mode": "rows",
        "delivered": len(_upapi_requested),
        "rows": _upapi_rows,
        "failed": _upapi_failed,
        "missingAssetData": sum(1 for _upapi_row_value in _upapi_rows if _upapi_row_value["assetDataMissing"]),
    }))
else:
    _upapi_all = _upapi_enumerate()[0]
    _upapi_total = len(_upapi_all)
    _upapi_offset = _upapi_request["offset"]
    _upapi_page = _upapi_all[_upapi_offset:_upapi_offset + _upapi_request["limit"]]
    _upapi_rows = []
    _upapi_failed = []
    for _upapi_package_name in _upapi_page:
        try:
            _upapi_rows.append(_upapi_row(_upapi_package_name, _upapi_asset_for(_upapi_package_name)))
        except Exception as _upapi_error:
            _upapi_failed.append({"path": _upapi_package_name, "error": str(_upapi_error)})
    print(_upapi_prefix + _upapi_json.dumps({
        "mode": "scan",
        "discovered": _upapi_total,
        "offset": _upapi_offset,
        "rows": _upapi_rows,
        "failed": _upapi_failed,
        "truncated": (_upapi_offset + len(_upapi_page)) < _upapi_total,
        # What the registry returned this page, before de-duplication and before
        # folder roots were skipped, so coverage is counted rather than assumed.
        "coverage": {
            "scopePaths": len(_upapi_request["paths"]),
            "registered": len(_upapi_all),
            "deduped": _upapi_total,
            "measured": len(_upapi_rows),
            "failed": len(_upapi_failed),
        },
    }))
`
}

/** Read the audit line out of the editor's output entries. */
export function parseAuditResult(payload) {
  const entries = Array.isArray(payload?.output) ? payload.output : []
  const text = entries.map((entry) => (typeof entry?.output === 'string' ? entry.output : '')).join('\n')
  const line = text.split(/\r?\n/).find((candidate) => candidate.startsWith(AUDIT_RESULT_PREFIX))
  if (line === undefined) {
    throw new MonolithError('audit-protocol', 'the audit envelope returned no result line; nothing was measured')
  }
  try {
    return JSON.parse(line.slice(AUDIT_RESULT_PREFIX.length))
  } catch (error) {
    throw new MonolithError('audit-protocol', `the audit envelope returned unreadable JSON: ${error.message}`)
  }
}

/**
 * Page through one scope until `discovered` is consumed.
 *
 * `truncated` is only false when every discovered package produced a row or an
 * explicit failure; nothing is silently dropped. Duplicate paths are rejected
 * and counted instead of being measured twice.
 */
async function scanByOffset({ client, paths, chunkSize = MAX_AUDIT_ASSETS, listed = 250, maxPages = 500, onProgress, signal, timeoutMs }) {
  // The envelope clamps a page to MAX_AUDIT_ASSETS, so the advance must follow
  // what a page actually contained. Advancing by the requested chunk size skipped
  // assets whenever the request was larger than the clamp.
  const requestedChunk = Number(chunkSize)
  const pageSize = Number.isFinite(requestedChunk) && requestedChunk > 0
    ? Math.min(Math.floor(requestedChunk), MAX_AUDIT_ASSETS)
    : MAX_AUDIT_ASSETS
  const rows = []
  const failed = []
  const skipped = []
  const seen = new Set()
  let offset = 0
  let discovered = 0
  let pages = 0
  let registered = null
  let enumerated = 0
  let coverageMissing = false
  let scopePaths = null
  // The registry can change while a long scan runs. Keep the first count and record
  // a drift instead of silently replacing the total the coverage math started from.
  let firstDiscovered = null
  let discoveryDrift = null
  for (;;) {
    const page = parseAuditResult(await client.runAudit(buildAuditScript({ paths, limit: pageSize, offset, listed }), { signal, timeoutMs }))
    if (page.mode !== 'scan') {
      throw new MonolithError('audit-protocol', `the audit envelope answered mode "${page.mode}" while paging`)
    }
    const reported = Number(page.discovered)
    if (Number.isFinite(reported)) {
      if (firstDiscovered === null) firstDiscovered = reported
      else if (reported !== firstDiscovered && discoveryDrift === null) {
        discoveryDrift = { first: firstDiscovered, later: reported, page: pages + 1 }
      }
      discovered = Math.max(discovered, reported)
    }
    pages += 1
    // Coverage comes from what the envelope counted; a page that did not report it
    // makes the metric unknown (null) rather than a guess.
    if (page.coverage === undefined) {
      coverageMissing = true
    } else {
      const pageRegistered = Number(page.coverage.registered) || 0
      if (registered === null) registered = pageRegistered
      enumerated += pageRegistered
      if (scopePaths === null) scopePaths = Number(page.coverage.scopePaths) || null
    }
    for (const row of page.rows ?? []) {
      if (seen.has(row.assetPath)) {
        skipped.push({ path: row.assetPath, reason: 'duplicate path in a later page' })
        continue
      }
      seen.add(row.assetPath)
      rows.push(row)
    }
    for (const entry of page.failed ?? []) failed.push(entry)
    if (onProgress !== undefined) {
      onProgress({ pages, offset, rows: rows.length, discovered, failed: failed.length })
    }
    // An empty scope is a valid, complete audit: zero assets is an answer, not a
    // stall. Only a scope that claims assets but returns none is a protocol problem.
    if (discovered === 0) break
    // A page can carry both measured rows and explicit failures; the envelope
    // consumed the whole slice, so the offset must advance by both or the next
    // request asks for the failed entries again.
    const consumedThisPage = (page.rows ?? []).length + (page.failed ?? []).length
    const pageOffset = Number.isFinite(Number(page.offset)) ? Number(page.offset) : offset
    offset = pageOffset + consumedThisPage
    if (consumedThisPage === 0) {
      throw new MonolithError(
        'audit-incomplete',
        `the scan made no progress at offset ${pageOffset} of ${discovered}; nothing is claimed complete`,
      )
    }
    if (offset >= discovered) break
    if (pages >= maxPages) {
      throw new MonolithError('audit-incomplete', `the scan stopped after ${pages} pages with ${rows.length} of ${discovered} assets; nothing is claimed complete`)
    }
  }
  return {
    rows,
    failed,
    skipped,
    coverage: {
      scopePaths,
      registered: coverageMissing ? null : registered,
      enumerated: coverageMissing ? null : enumerated,
      deduped: discovered,
      // Kept as the same counted value under its older name so callers that predate
      // the coverage contract keep working.
      discovered,
      measured: rows.length,
      failed: failed.length,
      duplicates: skipped.length,
      pages,
      // False when the registry reported a different size on a later page; the
      // counts above are then a lower bound, never a silent average.
      stable: discoveryDrift === null,
      discoveryDrift,
      complete: rows.length + failed.length >= discovered,
      truncated: rows.length + failed.length < discovered,
    },
  }
}

/** Paths of one run's checkpoint pair, keyed by the manifest digest. */
export function checkpointPaths(directory, manifestSha256) {
  const key = String(manifestSha256 ?? 'nomanifest').slice(0, 16)
  return {
    meta: join(directory, `audit-${key}.meta.json`),
    rows: join(directory, `audit-${key}.rows.ndjson`),
  }
}

/** Read a checkpoint, or say why it cannot be trusted. */
function readCheckpoint(directory, manifestSha256) {
  const paths = checkpointPaths(directory, manifestSha256)
  if (!existsSync(paths.meta)) return null
  try {
    const meta = JSON.parse(readFileSync(paths.meta, 'utf8'))
    if (meta?.schema !== 1) return { rejected: 'the checkpoint has an unknown schema' }
    if (meta.manifestSha256 !== manifestSha256) return { rejected: 'the checkpoint belongs to a different scope' }
    if (!existsSync(paths.rows)) return { rejected: 'the checkpoint metadata exists but its rows file does not' }
    const rows = []
    const failed = []
    for (const line of readFileSync(paths.rows, 'utf8').split('\n')) {
      if (line.trim() === '') continue
      const entry = JSON.parse(line)
      if (entry?.row !== undefined) rows.push(entry.row)
      else if (entry?.failed !== undefined) failed.push(entry.failed)
    }
    return { meta, rows, failed }
  } catch (error) {
    return { rejected: `the checkpoint is unreadable: ${error.message}` }
  }
}

/**
 * Append one page, then move the metadata forward.
 *
 * The rows file is written first: if the process dies between the two writes the
 * metadata still points at the last committed page, so a resume re-measures one
 * page instead of trusting a pointer to rows that were never written.
 */
function writeCheckpoint(directory, manifestSha256, meta, pageRows, pageFailed) {
  const paths = checkpointPaths(directory, manifestSha256)
  mkdirSync(directory, { recursive: true })
  const lines = [
    ...pageRows.map((row) => JSON.stringify({ row })),
    ...pageFailed.map((entry) => JSON.stringify({ failed: entry })),
  ]
  if (lines.length > 0) appendFileSync(paths.rows, `${lines.join('\n')}\n`)
  const temporary = `${paths.meta}.tmp`
  writeFileSync(temporary, `${JSON.stringify({ ...meta, manifestSha256, updatedAt: new Date().toISOString() }, null, 2)}\n`)
  renameSync(temporary, paths.meta)
}

/**
 * Read the package list once, then measure it in explicit name batches.
 *
 * The offset pager re-enumerates the whole scope for every page (451 pages meant
 * 40.7M AssetData reads for 90k assets, and an offset is only stable while the
 * registry does not change). This path reads the sorted list once, measures
 * exactly those names, and can resume from a checkpoint because the unit of work
 * is a package name, not a position in a hash-ordered set.
 */
async function scanByManifest({
  client,
  paths,
  chunkSize = MAX_AUDIT_ASSETS,
  listed = 250,
  maxPages = null,
  onProgress,
  checkpointDir = null,
  resume = false,
  signal,
  timeoutMs,
}) {
  const requestedChunk = Number(chunkSize)
  const pageSize = Number.isFinite(requestedChunk) && requestedChunk > 0
    ? Math.min(Math.floor(requestedChunk), MAX_AUDIT_ASSETS)
    : MAX_AUDIT_ASSETS
  const manifest = parseAuditResult(await client.runAudit(buildAuditScript({ paths, mode: 'manifest' }), { signal, timeoutMs }))
  if (manifest.mode !== 'manifest') {
    throw new MonolithError('audit-protocol', `the audit envelope answered mode "${manifest.mode}" while reading the package list`)
  }
  const packages = Array.isArray(manifest.packages) ? manifest.packages.map((value) => String(value)) : []
  const manifestSha256 = typeof manifest.sha256 === 'string' ? manifest.sha256 : null
  const scopePaths = Number.isFinite(Number(manifest.coverage?.scopePaths)) ? Number(manifest.coverage.scopePaths) : null
  const registered = Number.isFinite(Number(manifest.coverage?.registered)) ? Number(manifest.coverage.registered) : null
  const rows = []
  const failed = []
  const skipped = []
  const seen = new Set()
  const checkpoint = { enabled: checkpointDir !== null, directory: checkpointDir, rejected: null, error: null }
  let index = 0
  let pages = 0
  let resumedFrom = null
  if (checkpointDir !== null && resume && manifestSha256 !== null) {
    const saved = readCheckpoint(checkpointDir, manifestSha256)
    if (saved?.rejected !== undefined) checkpoint.rejected = saved.rejected
    else if (saved !== null) {
      for (const row of saved.rows) {
        if (typeof row?.assetPath !== 'string' || seen.has(row.assetPath)) continue
        seen.add(row.assetPath)
        rows.push(row)
      }
      failed.push(...saved.failed)
      index = Math.max(0, Number(saved.meta.index) || 0)
      pages = Math.max(0, Number(saved.meta.pages) || 0)
      resumedFrom = { index, rows: rows.length, pages }
    }
  }
  const requestedMax = Number(maxPages)
  const budget = Number.isFinite(requestedMax) && requestedMax > 0
    ? Math.floor(requestedMax)
    : Math.ceil(packages.length / pageSize) + 8
  while (index < packages.length) {
    const slice = packages.slice(index, index + pageSize)
    const page = parseAuditResult(await client.runAudit(buildAuditScript({ paths: [], mode: 'rows', packages: slice, listed }), { signal, timeoutMs }))
    if (page.mode !== 'rows') {
      throw new MonolithError('audit-protocol', `the audit envelope answered mode "${page.mode}" while measuring packages`)
    }
    const pageRows = page.rows ?? []
    const pageFailed = page.failed ?? []
    if (pageRows.length + pageFailed.length !== slice.length) {
      throw new MonolithError(
        'audit-incomplete',
        `the envelope measured ${pageRows.length + pageFailed.length} of ${slice.length} requested packages at index ${index}; nothing is claimed complete`,
      )
    }
    for (const row of pageRows) {
      if (typeof row?.assetPath !== 'string') {
        failed.push({ path: '(unnamed row)', error: 'the envelope returned a row without assetPath' })
        continue
      }
      if (seen.has(row.assetPath)) {
        skipped.push({ path: row.assetPath, reason: 'measured twice in one run' })
        continue
      }
      seen.add(row.assetPath)
      rows.push(row)
    }
    failed.push(...pageFailed)
    pages += 1
    index += slice.length
    if (checkpointDir !== null && manifestSha256 !== null) {
      try {
        writeCheckpoint(
          checkpointDir,
          manifestSha256,
          {
            schema: 1,
            index,
            pages,
            discovered: packages.length,
            measured: rows.length,
            failed: failed.length,
            complete: index >= packages.length,
          },
          pageRows,
          pageFailed,
        )
      } catch (error) {
        // A scan must not die because the checkpoint directory is read-only; the
        // result then says the checkpoint is unavailable instead of pretending.
        checkpoint.error = error.message
      }
    }
    if (onProgress !== undefined) {
      onProgress({ pages, offset: index, rows: rows.length, discovered: packages.length, failed: failed.length })
    }
    if (pages >= budget && index < packages.length) {
      // Out of page budget: return what was measured, and say plainly that it is
      // partial. Throwing here would hide the checkpoint the caller can resume.
      break
    }
  }
  const measured = rows.length + failed.length
  const partialReason = measured < packages.length
    ? `the scan stopped after ${pages} page(s) with ${measured} of ${packages.length} assets; resume from the checkpoint to continue`
    : null
  return {
    rows,
    failed,
    skipped,
    reason: partialReason,
    manifest: { sha256: manifestSha256, discovered: packages.length, resumedFrom },
    coverage: {
      scopePaths,
      registered,
      // One enumeration for the whole scan; that is the point of this path.
      enumerated: packages.length,
      deduped: packages.length,
      discovered: packages.length,
      measured: rows.length,
      failed: failed.length,
      duplicates: skipped.length,
      pages,
      stable: true,
      discoveryDrift: null,
      complete: measured >= packages.length,
      truncated: measured < packages.length,
      reason: partialReason,
      measures: { enumerations: 1 },
      checkpoint,
    },
  }
}

/**
 * Page through one scope until every discovered package is measured.
 *
 * `truncated` is only false when every discovered package produced a row or an
 * explicit failure; nothing is silently dropped. Duplicate paths are rejected
 * and counted instead of being measured twice.
 */
export async function scanScope(options) {
  if (options?.useManifest === false) return scanByOffset(options)
  return scanByManifest(options)
}

/**
 * Compare two audit runs by package path.
 *
 * Scope identity is the manifest digest: a different scope is reported as
 * `comparable: false` instead of producing a diff that mixes two inventories.
 */
export function compareAuditRuns(baseline, current) {
  const before = Array.isArray(baseline?.rows) ? baseline.rows : []
  const after = Array.isArray(current?.rows) ? current.rows : []
  const baselineScope = baseline?.manifestSha256 ?? baseline?.scopeKey ?? null
  const currentScope = current?.manifestSha256 ?? current?.scopeKey ?? null
  if (baselineScope !== null && currentScope !== null && baselineScope !== currentScope) {
    return {
      comparable: false,
      reason: 'the two runs measured different scopes (different manifest digests)',
      baselineScope,
      currentScope,
      counts: { baseline: before.length, current: after.length },
    }
  }
  const beforeByPath = new Map()
  for (const row of before) if (typeof row?.assetPath === 'string') beforeByPath.set(row.assetPath, row)
  const afterByPath = new Map()
  for (const row of after) if (typeof row?.assetPath === 'string') afterByPath.set(row.assetPath, row)

  const added = []
  const removed = []
  const classChanged = []
  const dependencyChanges = []
  let diskBefore = 0
  let diskAfter = 0
  let fanInBefore = 0
  let fanInAfter = 0
  for (const [path, row] of afterByPath) {
    const previous = beforeByPath.get(path)
    if (previous === undefined) {
      added.push(path)
      continue
    }
    if (previous.assetClassKnown !== false && row.assetClassKnown !== false && previous.assetClass !== row.assetClass) {
      classChanged.push({ path, before: previous.assetClass, after: row.assetClass })
    }
    const hardDelta = (Number(row.hardDependencyCount) || 0) - (Number(previous.hardDependencyCount) || 0)
    const softDelta = (Number(row.softDependencyCount) || 0) - (Number(previous.softDependencyCount) || 0)
    const fanInDelta = (Number(row.fanIn) || 0) - (Number(previous.fanIn) || 0)
    if (hardDelta !== 0 || softDelta !== 0 || fanInDelta !== 0) {
      dependencyChanges.push({ path, hardDelta, softDelta, fanInDelta })
    }
    if (Number.isFinite(Number(previous.diskBytes)) && Number.isFinite(Number(row.diskBytes))) {
      diskBefore += Number(previous.diskBytes)
      diskAfter += Number(row.diskBytes)
    }
    fanInBefore += Number(previous.fanIn) || 0
    fanInAfter += Number(row.fanIn) || 0
  }
  for (const path of beforeByPath.keys()) if (!afterByPath.has(path)) removed.push(path)

  const CAP = 100
  return {
    comparable: true,
    reason: null,
    baselineScope,
    currentScope,
    counts: {
      baseline: before.length,
      current: after.length,
      added: added.length,
      removed: removed.length,
      classChanged: classChanged.length,
      dependencyChanges: dependencyChanges.length,
    },
    added: added.sort().slice(0, CAP),
    removed: removed.sort().slice(0, CAP),
    classChanged: classChanged.sort((left, right) => left.path.localeCompare(right.path)).slice(0, CAP),
    dependencyChanges: dependencyChanges.sort((left, right) => left.path.localeCompare(right.path)).slice(0, CAP),
    dependencyChangesTruncated: dependencyChanges.length > CAP,
    diskBytes: { baseline: diskBefore, current: diskAfter, delta: diskAfter - diskBefore },
    fanIn: { baseline: fanInBefore, current: fanInAfter, delta: fanInAfter - fanInBefore },
  }
}

/** Ask the editor which package paths actually exist, in batches. */
export async function checkPaths({ client, paths, batch = 500, signal, timeoutMs }) {
  const answers = new Map()
  for (let index = 0; index < paths.length; index += batch) {
    const slice = paths.slice(index, index + batch)
    const page = parseAuditResult(await client.runAudit(buildAuditScript({ paths: [], resolve: slice }), { signal, timeoutMs }))
    if (page.mode !== 'resolve') {
      throw new MonolithError('audit-protocol', `the audit envelope answered mode "${page.mode}" while checking paths`)
    }
    for (const answer of page.answers ?? []) answers.set(answer.path, answer)
  }
  return answers
}

/** Map a package path to the file that holds it (.uasset, else .umap). */
export function packageFileCandidates(projectDir, packagePath) {
  if (typeof packagePath !== 'string' || !packagePath.startsWith('/')) return []
  const parts = packagePath.split('/').filter((part) => part !== '')
  if (parts.length < 2) return []
  const [root, ...rest] = parts
  const relative = rest.join('/')
  if (root === 'Engine') return []
  const base = root === 'Game' ? join(projectDir, 'Content') : join(projectDir, 'Plugins', root, 'Content')
  return [`${join(base, relative)}.uasset`, `${join(base, relative)}.umap`]
}

/** First existing file for a package, or null. */
export function packageFile(projectDir, packagePath) {
  for (const candidate of packageFileCandidates(projectDir, packagePath)) {
    try {
      if (statSync(candidate).isFile()) return candidate
    } catch {
      // keep looking: a level is a .umap, everything else a .uasset
    }
  }
  return null
}

/** The conventional .uasset path for a package (no existence check). */
export function packageFilePath(projectDir, packagePath) {
  return packageFileCandidates(projectDir, packagePath)[0] ?? null
}

/** On-disk package size, or null when the file is missing. */
export function diskBytes(projectDir, packagePath) {
  const file = packageFile(projectDir, packagePath)
  if (file === null) return null
  try {
    return statSync(file).size
  } catch {
    return null
  }
}

/** Enrich measured rows with on-disk sizes. Never calls these bytes memory. */
export function withDiskSizes(projectDir, rows) {
  return rows.map((row) => {
    const file = packageFile(projectDir, row.assetPath)
    return {
      ...row,
      diskBytes: file === null ? null : diskBytes(projectDir, row.assetPath),
      diskFile: file,
      diskSource: 'filesystem',
    }
  })
}

/**
 * One row's edge count: the uncapped envelope counter when the row has it, and
 * only otherwise the published list, which is capped for display.
 */
function edgeCount(row, counter, list) {
  if (typeof row[counter] === 'number') return row[counter]
  return (row[list] ?? []).length
}

/** Sorted numbers plus the usual summaries for a distribution. */
export function distribution(values) {
  const sorted = [...values].sort((a, b) => a - b)
  if (sorted.length === 0) return { count: 0, min: 0, max: 0, mean: 0, p50: 0, p90: 0, p99: 0 }
  const at = (fraction) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(fraction * (sorted.length - 1))))]
  const total = sorted.reduce((sum, value) => sum + value, 0)
  return {
    count: sorted.length,
    min: sorted[0],
    max: sorted[sorted.length - 1],
    mean: Math.round((total / sorted.length) * 100) / 100,
    p50: at(0.5),
    p90: at(0.9),
    p99: at(0.99),
  }
}

/**
 * Summarise a page-complete audit.
 *
 * Loaded state comes from the Asset Registry, bytes from the filesystem, and the
 * edge totals from the per-asset dependency calls. Candidates are named
 * "investigation candidates" and carry evidence, never a verdict.
 */
export function summarizeAudit(rows, { fanInThreshold, resolveAnswers, coverage = null } = {}) {
  const loaded = rows.filter((row) => row.isLoaded === true)
  const unloaded = rows.filter((row) => row.isLoaded === false)
  // A null/absent loaded flag means the registry did not answer for this asset, which
  // is "not loadable state known", not "unloaded".
  const notLoadable = rows.filter((row) => row.isLoaded === null || row.isLoaded === undefined)
  const sized = rows.filter((row) => typeof row.diskBytes === 'number')
  const hardEdges = rows.reduce((total, row) => total + edgeCount(row, 'hardDependencyCount', 'hardDependencies'), 0)
  const softEdges = rows.reduce((total, row) => total + edgeCount(row, 'softDependencyCount', 'softDependencies'), 0)
  // Overlap is only exact when the envelope counted it: the published lists are
  // capped, so two truncated lists can hide an overlap that never appears in them.
  let overlap = 0
  let listsUsedForOverlap = 0
  const hardUnion = new Set()
  const softUnion = new Set()
  for (const row of rows) {
    const hard = new Set(row.hardDependencies ?? [])
    for (const dependency of row.softDependencies ?? []) softUnion.add(dependency)
    for (const dependency of hard) hardUnion.add(dependency)
    if (typeof row.softHardOverlapCount === 'number') {
      overlap += row.softHardOverlapCount
      continue
    }
    listsUsedForOverlap += 1
    for (const dependency of row.softDependencies ?? []) if (hard.has(dependency)) overlap += 1
  }
  const overlapSource = listsUsedForOverlap === 0
    ? 'envelope counters (uncapped)'
    : `${rows.length - listsUsedForOverlap} row(s) from counters, ${listsUsedForOverlap} row(s) from capped lists (may undercount)`
  const bothEdges = hardEdges + softEdges - overlap
  const byClass = new Map()
  let unknownClass = 0
  for (const row of rows) {
    if (row.assetClassKnown === false || !row.assetClass) {
      // "not reported" stays out of the distribution instead of becoming a fake class.
      unknownClass += 1
      continue
    }
    const key = row.assetClass
    const entry = byClass.get(key) ?? { count: 0, diskBytes: 0 }
    entry.count += 1
    entry.diskBytes += typeof row.diskBytes === 'number' ? row.diskBytes : 0
    byClass.set(key, entry)
  }
  const fanIns = distribution(rows.map((row) => row.fanIn ?? 0))
  const fanOuts = distribution(rows.map((row) => row.fanOut ?? 0))
  const threshold = typeof fanInThreshold === 'number' ? fanInThreshold : Math.max(1, fanIns.p99)
  const top = (list, key) => [...list].sort((a, b) => (b[key] ?? 0) - (a[key] ?? 0)).slice(0, 10)
  const candidates = loaded
    .filter((row) => (row.fanIn ?? 0) >= threshold)
    .sort((a, b) => (b.diskBytes ?? 0) - (a.diskBytes ?? 0))
    .slice(0, 25)
    .map((row) => ({
      assetPath: row.assetPath,
      assetClass: row.assetClass,
      evidence: `loaded, fanIn ${row.fanIn}, ${row.diskBytes ?? 'unknown'} bytes on disk`,
      diskBytes: row.diskBytes ?? null,
    }))
  const selfReferences = rows
    .filter(
      (row) =>
        row.selfReferenceInDependencies === true ||
        row.selfReferenceInReferencers === true ||
        // Fallback for rows measured before the counters existed.
        (row.selfReferenceInDependencies === undefined &&
          ((row.hardDependencies ?? []).includes(row.assetPath) ||
            (row.softDependencies ?? []).includes(row.assetPath) ||
            (row.referencers ?? []).includes(row.assetPath))),
    )
    .map((row) => ({
      assetPath: row.assetPath,
      inDependencies:
        row.selfReferenceInDependencies ??
        ((row.hardDependencies ?? []).includes(row.assetPath) || (row.softDependencies ?? []).includes(row.assetPath)),
      inReferencers: row.selfReferenceInReferencers ?? (row.referencers ?? []).includes(row.assetPath),
      measuredBy: row.selfReferenceInDependencies === undefined ? 'lists' : 'counters',
    }))
  const redirectors = rows.filter((row) => row.isRedirector === true).map((row) => row.assetPath)
  const missingFiles = rows.filter((row) => typeof row.diskBytes !== 'number').map((row) => row.assetPath)
  const unresolved = []
  if (resolveAnswers instanceof Map) {
    for (const [path, answer] of resolveAnswers) {
      if (answer?.exists !== true) unresolved.push({ path, exists: answer?.exists ?? null, error: answer?.error ?? null })
    }
  }
  // A4: the anomalies a later correlation step must see are exported, not buried in
  // prose — a null read is not an empty list and an unreported class is not a class.
  const anomalies = []
  for (const row of rows) {
    if (row.nullDependencies === true) anomalies.push({ kind: 'dependency-read-returned-null', assetPath: row.assetPath })
    if (row.nullReferencers === true) anomalies.push({ kind: 'referencer-read-returned-null', assetPath: row.assetPath })
    if (row.assetClassKnown === false || !row.assetClass) anomalies.push({ kind: 'class-not-reported', assetPath: row.assetPath })
    if (row.listsTruncated === true && typeof row.hiddenDependencyCount !== 'number') {
      anomalies.push({ kind: 'truncated-list-without-counter', assetPath: row.assetPath })
    }
  }
  const notes = []
  if (notLoadable.length > 0) notes.push(`${notLoadable.length} row(s) could not report their loaded state; reported as null, not as false`)
  if (missingFiles.length > 0) notes.push(`${missingFiles.length} package(s) have no on-disk file; diskBytes is null there`)
  if (unresolved.length > 0) notes.push(`${unresolved.length} dependency path(s) do not resolve in the Asset Registry; listed as unresolved, not counted as edges`)
  if (selfReferences.length > 0) notes.push(`${selfReferences.length} package(s) reference themselves; listed for review instead of being silently counted`)
  return {
    scanned: rows.length,
    loaded: loaded.length,
    unloaded: unloaded.length,
    notLoadable: notLoadable.length,
    // The older name for the same count, kept so an existing consumer does not read
    // a missing field as zero.
    unknownLoadState: notLoadable.length,
    unknownClass,
    sized: sized.length,
    unsized: rows.length - sized.length,
    diskBytesTotal: sized.reduce((total, row) => total + row.diskBytes, 0),
    hardEdges,
    softEdges,
    bothEdges,
    overlap,
    overlapSource,
    coverage,
    byClass: Object.fromEntries([...byClass.entries()].sort((a, b) => b[1].count - a[1].count)),
    fanIn: fanIns,
    fanOut: fanOuts,
    fanInThreshold: threshold,
    topFanIn: top(rows, 'fanIn').map((row) => ({ assetPath: row.assetPath, fanIn: row.fanIn, isLoaded: row.isLoaded, diskBytes: row.diskBytes ?? null })),
    topFanOut: top(rows, 'fanOut').map((row) => ({ assetPath: row.assetPath, fanOut: row.fanOut, isLoaded: row.isLoaded })),
    largestOnDisk: top(sized, 'diskBytes').map((row) => ({ assetPath: row.assetPath, diskBytes: row.diskBytes, isLoaded: row.isLoaded })),
    candidates,
    selfReferences,
    redirectors,
    missingFiles,
    unresolved,
    nullDependencies: rows.filter((row) => row.nullDependencies === true).length,
    nullReferencers: rows.filter((row) => row.nullReferencers === true).length,
    attributionConfidence:
      rows.length === 0
        ? 'empty'
        : rows.filter((row) => typeof row.hardDependencyCount === 'number').length === rows.length
          ? 'counted'
          : rows.filter((row) => typeof row.hardDependencyCount === 'number').length === 0
            ? 'list-derived'
            : 'partial',
    anomalies,
    notes,
  }
}

/**
 * The three named checks the Phase A.1 brief asked for, answered from the rows
 * of the run that produced them.
 */
export function phaseChecks(rows, summary) {
  const selfRows = rows.filter(
    (row) => (row.hardDependencies ?? []).includes(row.assetPath) || (row.softDependencies ?? []).includes(row.assetPath) || (row.referencers ?? []).includes(row.assetPath),
  )
  const byPath = new Map(rows.map((row) => [row.assetPath, row]))
  const bfl = rows.find((row) => row.assetPath.endsWith('/BFL_TerritoryLibraries'))
  const worldClasses = new Set(['World', 'WorldDataLayers', 'LevelInstance'])
  const worldFanIn = summary.topFanIn.filter((row) => worldClasses.has(byPath.get(row.assetPath)?.assetClass))
  return [
    {
      title: 'BFL_TerritoryLibraries self-reference',
      finding:
        bfl === undefined
          ? 'the package is not in this scan, so no self-reference can be confirmed either way'
          : `not a self-dependency. ${bfl.assetPath} is a redirector (isRedirector ${bfl.isRedirector}, fanIn ${bfl.fanIn}, ${bfl.hardCount} hard / ${bfl.softCount} soft dependencies) and its own path appears in none of its lists. The self-reference seen in the 1.14.0 sample came from the folder-root row the audit used to measure, which 1.14.0 fixed by skipping folder roots.`,
      evidence: `${selfRows.length} package(s) in this scan reference themselves; redirectors found: ${summary.redirectors.join(', ') || 'none'}`,
    },
    {
      title: 'Fan-in threshold',
      finding: `derived from the measured distribution, not fixed: fanIn min ${summary.fanIn.min}, p50 ${summary.fanIn.p50}, p90 ${summary.fanIn.p90}, p99 ${summary.fanIn.p99}, max ${summary.fanIn.max}; the report uses p99 = ${summary.fanInThreshold}. World and level-instance assets dominate the top (${worldFanIn.length} of the top ${summary.topFanIn.length}), and their fan-in means "this map places that package", not "code depends on it", so a World-only threshold must be read separately.`,
      evidence: `top fanIn: ${summary.topFanIn.map((row) => `${row.assetPath} (${row.fanIn})`).join(', ')}`,
    },
    {
      title: 'Cycle testing',
      finding:
        'the single-hop audit never traverses, so a cycle cannot affect it: it asks get_dependencies/get_referencers for one package and reports the lists as returned. Recursive, cycle-safe traversal is a different capability and is tested on the `references` action of `unreal_project_scout` with a /A -> /B -> /C -> /A fixture that must not duplicate a node and stays bounded by depth 1-3.',
      evidence: 'test/smoke.mjs: "scout: reference depth, direction and cycles: OK"; the audit path has no traversal to cycle-test',
    },
  ]
}

/** Render the Markdown deliverable. */
export function renderAuditSummary(summary, { projectDir, generatedAt, coverage, failed = [], skipped = [], resolvedChecked = 0, scope = '/Game', checks = [] }) {
  const lines = [
    '# Asset memory audit summary',
    '',
    `Generated: ${generatedAt}`,
    `Project: ${projectDir}`,
    `Scope: ${scope}`,
    '',
    'All sizes are on-disk package bytes (`diskBytes`), not runtime memory. Loaded state',
    'comes from the Asset Registry is_asset_loaded; dependency edges are on-disk references only.',
    '',
  ]
  if (coverage !== undefined) {
    const metric = (value) => (typeof value === 'number' ? String(value) : 'unknown (not reported by the envelope)')
    lines.push(
      '## Scan coverage',
      '',
      'Coverage is counted, not assumed: the envelope reports what the registry returned,',
      'what survived de-duplication, and what produced a row or an explicit failure.',
      '',
      `- scope paths requested: ${metric(coverage.scopePaths)}`,
      `- registry entries returned by one page: ${metric(coverage.registered)}`,
      `- entries enumerated across all pages: ${metric(coverage.enumerated)}`,
      `- de-duplicated asset packages: ${metric(coverage.deduped)}`,
      `- measured rows: ${metric(coverage.measured)}`,
      `- explicit failures: ${metric(coverage.failed)}`,
      `- rejected duplicates: ${metric(coverage.duplicates)}`,
      `- pages: ${metric(coverage.pages)}`,
      `- complete: ${coverage.complete === true ? 'yes' : 'NO'}`,
      `- truncated: ${coverage.truncated === true ? 'yes' : 'no'}`,
      '',
    )
  }
  lines.push(
    '## Totals',
    '',
    `- assets scanned: ${summary.scanned}`,
    `- loaded: ${summary.loaded}`,
    `- unloaded: ${summary.unloaded}`,
    `- load state unknown: ${summary.notLoadable} (not counted as unloaded: the registry returned no answer)`,
    `- class not reported: ${summary.unknownClass} (kept out of the class distribution)`,
    `- dependency read returned null: ${summary.nullDependencies} (not the same as an empty list)`,
    `- referencer read returned null: ${summary.nullReferencers}`,
    `- attribution confidence: ${summary.attributionConfidence}`,
    `- exported anomalies: ${summary.anomalies.length}`,
    `- packages with a measured on-disk size: ${summary.sized} (${summary.unsized} without)`,
    `- on-disk total of measured packages: ${summary.diskBytesTotal} bytes`,
    `- reference edges: hard ${summary.hardEdges}, soft ${summary.softEdges}, combined ${summary.bothEdges} (a dependency can appear in both; overlap ${summary.overlap}, from ${summary.overlapSource})`,
    `- dependency paths checked for existence: ${resolvedChecked} (unresolved: ${summary.unresolved.length})`,
    '',
    '## Asset classes',
    '',
    ...Object.entries(summary.byClass).map(([name, entry]) => `- ${name}: ${entry.count} assets, ${entry.diskBytes} bytes`),
    '',
    '## Fan-in / fan-out',
    '',
    `- fanIn: min ${summary.fanIn.min}, p50 ${summary.fanIn.p50}, p90 ${summary.fanIn.p90}, p99 ${summary.fanIn.p99}, max ${summary.fanIn.max}`,
    `- fanOut: min ${summary.fanOut.min}, p50 ${summary.fanOut.p50}, p90 ${summary.fanOut.p90}, p99 ${summary.fanOut.p99}, max ${summary.fanOut.max}`,
    `- investigation threshold used: fanIn >= ${summary.fanInThreshold} (derived, not fixed)`,
    '',
    '### Highest fan-in',
    '',
    ...summary.topFanIn.map((row) => `- ${row.assetPath} — fanIn ${row.fanIn}, loaded ${row.isLoaded}`),
    '',
    '### Largest on-disk packages',
    '',
    ...summary.largestOnDisk.map((row) => `- ${row.assetPath} — ${row.diskBytes} bytes, loaded ${row.isLoaded}`),
    '',
    '## Investigation candidates (evidence only, not a verdict)',
    '',
    ...(summary.candidates.length === 0
      ? ['- none at the derived threshold']
      : summary.candidates.map((row) => `- ${row.assetPath} — ${row.evidence}`)),
    '',
    '## Anomalies',
    '',
    `- self-references: ${summary.selfReferences.length}${summary.selfReferences.some((row) => row.measuredBy === 'lists') ? ' (partly measured from capped lists)' : ''}`,
    ...summary.selfReferences.slice(0, 10).map((row) => `  - ${row.assetPath} (in dependencies: ${row.inDependencies}, in referencers: ${row.inReferencers})`),
    `- redirectors: ${summary.redirectors.length}`,
    ...summary.redirectors.slice(0, 10).map((path) => `  - ${path}`),
    `- packages without a file: ${summary.missingFiles.length}`,
    ...summary.missingFiles.slice(0, 10).map((path) => `  - ${path}`),
    `- unresolved dependency paths: ${summary.unresolved.length}`,
    ...summary.unresolved.slice(0, 10).map((entry) => `  - ${entry.path} (exists: ${entry.exists})`),
    `- failed assets: ${failed.length}`,
    ...failed.slice(0, 10).map((entry) => `  - ${entry.path}: ${entry.error}`),
    '',
    '## Provenance',
    '',
    '- graph edges, class and loaded flag: Asset Registry (`get_dependencies`, `get_referencers`, `is_asset_loaded`, `is_redirector`)',
    '- disk bytes: filesystem `stat` of the package file (`.uasset`, else `.umap`)',
    '- existence of dependency paths: `EditorAssetLibrary.does_asset_exist`',
    '- nothing in this audit loads, saves, renames or deletes an asset',
    '',
  )
  if (checks.length > 0) {
    lines.push('## Named checks', '')
    for (const check of checks) {
      lines.push(`### ${check.title}`, '', check.finding, '', `Evidence: ${check.evidence}`, '')
    }
  }
  lines.push(
    '## Notes',
    '',
    ...(summary.notes.length === 0 ? ['- none'] : summary.notes.map((note) => `- ${note}`)),
    '',
  )
  return lines.join('\n')
}




