import { statSync } from 'node:fs'
import { join } from 'node:path'
import { AUDIT_SCRIPT_MARKER, MonolithError } from './monolith.js'

/** The envelope's first line; runAudit refuses any script without it. */
export { AUDIT_SCRIPT_MARKER }

/** Line the Python half prints its JSON on. */
export const AUDIT_RESULT_PREFIX = 'UPAPI_AUDIT '

/**
 * `FAssetRegistryDependencyOptions` is a struct, not a bitmask: UE 5.8 refuses an
 * int with `Cannot nativize 'int' as 'DependencyOptions' (StructProperty)`.
 * Live probe (2026-12-01, TDA): an all-false struct returns EVERY dependency, so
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

/** Build the fixed Python envelope that collects one audit pass. */
export function buildAuditScript({ paths, limit = MAX_AUDIT_ASSETS }) {
  const request = JSON.stringify({
    paths: Array.isArray(paths) ? paths.map((value) => String(value)) : [],
    limit: Math.max(1, Math.min(Number(limit) || MAX_AUDIT_ASSETS, MAX_AUDIT_ASSETS)),
    variants: DEPENDENCY_VARIANTS,
    fields: DEPENDENCY_OPTION_FIELDS,
    listed: MAX_LISTED_PATHS,
  })
  return `${AUDIT_SCRIPT_MARKER}
import json as _upapi_json
import unreal as _upapi_unreal

_upapi_request = _upapi_json.loads(${JSON.stringify(request)})
_upapi_registry = _upapi_unreal.AssetRegistryHelpers.get_asset_registry()
_upapi_options_class = _upapi_unreal.AssetRegistryDependencyOptions


def _upapi_options(which):
    value = _upapi_options_class()
    for field in _upapi_request["fields"]:
        setattr(value, field, False)
    for field, enabled in _upapi_request["variants"][which].items():
        setattr(value, field, bool(enabled))
    return value


_upapi_hard = _upapi_options("hard")
_upapi_soft = _upapi_options("soft")
_upapi_both = _upapi_options("both")
_upapi_rows = []
_upapi_seen = set()
_upapi_truncated = False


def _upapi_names(result):
    return [] if result is None else [str(entry) for entry in result]


def _upapi_package(asset_data):
    return str(asset_data.package_name)


def _upapi_class(asset_data):
    """The class name of an asset, in the shape this engine build exposes."""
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
    """Folder roots come back from get_assets_by_path too; they are not assets."""
    try:
        name = str(getattr(asset_data, "asset_name", "") or "")
    except Exception:
        return False
    return name != "" and name != "None"


for _upapi_entry in _upapi_request["paths"]:
    _upapi_found = _upapi_registry.get_assets_by_path(_upapi_entry, True)
    for _upapi_asset in (_upapi_found or []):
        if not _upapi_is_asset(_upapi_asset):
            continue
        _upapi_package_name = _upapi_package(_upapi_asset)
        if _upapi_package_name in _upapi_seen:
            continue
        if len(_upapi_rows) >= _upapi_request["limit"]:
            _upapi_truncated = True
            break
        _upapi_seen.add(_upapi_package_name)
        _upapi_hard_paths = sorted(set(_upapi_names(_upapi_registry.get_dependencies(_upapi_package_name, _upapi_hard))))
        _upapi_soft_paths = sorted(set(_upapi_names(_upapi_registry.get_dependencies(_upapi_package_name, _upapi_soft))))
        _upapi_overlap = [_upapi_path for _upapi_path in _upapi_soft_paths if _upapi_path in set(_upapi_hard_paths)]
        _upapi_referencers = sorted(set(_upapi_names(_upapi_registry.get_referencers(_upapi_package_name, _upapi_both))))
        try:
            _upapi_loaded = bool(_upapi_unreal.AssetRegistryHelpers.is_asset_loaded(_upapi_asset))
        except Exception:
            _upapi_loaded = None
        try:
            _upapi_redirector = bool(_upapi_unreal.AssetRegistryHelpers.is_redirector(_upapi_asset))
        except Exception:
            _upapi_redirector = None
        _upapi_rows.append({
            "assetPath": _upapi_package_name,
            "assetClass": _upapi_class(_upapi_asset),
            "hardDependencies": _upapi_hard_paths[:_upapi_request["listed"]],
            "softDependencies": _upapi_soft_paths[:_upapi_request["listed"]],
            "referencers": _upapi_referencers[:_upapi_request["listed"]],
            "fanOut": len(_upapi_hard_paths) + len(_upapi_soft_paths),
            "fanIn": len(_upapi_referencers),
            "isLoaded": _upapi_loaded,
            "isRedirector": _upapi_redirector,
            "softHardOverlap": _upapi_overlap[:_upapi_request["listed"]],
            "source": {"graph": "assetRegistry", "loaded": "assetRegistry", "class": "assetRegistry"},
        })

print(${JSON.stringify(AUDIT_RESULT_PREFIX)} + _upapi_json.dumps({"rows": _upapi_rows, "scanned": len(_upapi_rows), "truncated": _upapi_truncated}))
`
}

/** Read the audit line out of the editor's output entries. */
export function parseAuditResult(payload) {
  const entries = Array.isArray(payload?.output) ? payload.output : []
  const text = entries.map((entry) => (typeof entry?.output === 'string' ? entry.output : '')).join('\n')
  const line = text.split(/\r?\n/).find((candidate) => candidate.startsWith(AUDIT_RESULT_PREFIX))
  if (line === undefined) {
    throw new MonolithError('protocol', 'the audit envelope returned no result line; nothing was measured')
  }
  try {
    return JSON.parse(line.slice(AUDIT_RESULT_PREFIX.length))
  } catch (error) {
    throw new MonolithError('protocol', `the audit envelope returned unreadable JSON: ${error.message}`)
  }
}

/** Map a package path to the file that holds it (.uasset, else .umap). */
export function packageFileCandidates(projectDir, packagePath) {
  if (typeof packagePath !== 'string' || !packagePath.startsWith('/')) return []
  const parts = packagePath.split('/').filter((part) => part !== '')
  if (parts.length < 2) return []
  const [root, ...rest] = parts
  const relative = rest.join('/')
  if (root === 'Engine') return []
  const base = root === 'Game'
    ? join(projectDir, 'Content')
    : join(projectDir, 'Plugins', root, 'Content')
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
 * Summarise an audit: load/size distribution and evidence-backed candidates.
 * A soft reference alone is NOT treated as a memory saving; a candidate needs a
 * high fan-in plus `isLoaded: true`, i.e. residency with no measured need.
 */
export function summarizeAudit(rows, { fanInThreshold = 25 } = {}) {
  const loaded = rows.filter((row) => row.isLoaded === true)
  const unloaded = rows.filter((row) => row.isLoaded === false)
  const sized = rows.filter((row) => typeof row.diskBytes === 'number')
  const hardEdges = rows.reduce((total, row) => total + (row.hardDependencies ?? []).length, 0)
  const softEdges = rows.reduce((total, row) => total + (row.softDependencies ?? []).length, 0)
  let overlap = 0
  const hardUnion = new Set()
  const softUnion = new Set()
  for (const row of rows) {
    const hard = new Set(row.hardDependencies ?? [])
    for (const dependency of row.softDependencies ?? []) {
      if (hard.has(dependency)) overlap += 1
      softUnion.add(dependency)
    }
    for (const dependency of hard) hardUnion.add(dependency)
  }
  let bothEdges = 0
  for (const dependency of hardUnion) if (softUnion.has(dependency)) bothEdges += 1
  bothEdges = hardEdges + softEdges - overlap
  const byClass = new Map()
  for (const row of rows) {
    const key = row.assetClass || 'unknown'
    byClass.set(key, (byClass.get(key) ?? 0) + 1)
  }
  const top = (list, key, direction = -1) =>
    [...list].sort((a, b) => direction * ((a[key] ?? 0) - (b[key] ?? 0))).slice(0, 10)
  const candidates = [],
    notes = []
  for (const row of loaded) {
    if (row.fanIn >= fanInThreshold) {
      candidates.push({ assetPath: row.assetPath, evidence: `loaded with fanIn ${row.fanIn}`, diskBytes: row.diskBytes ?? null })
    }
  }
  if (rows.some((row) => row.isLoaded === null)) notes.push('some rows could not be asked for their loaded state; reported as null, not as false')
  if (rows.some((row) => row.diskBytes === null)) notes.push('some packages have no on-disk file (script packages, redirectors, or a path outside Content); diskBytes is null there')
  return {
    scanned: rows.length,
    loaded: loaded.length,
    unloaded: unloaded.length,
    unknownLoadState: rows.filter((row) => row.isLoaded === null).length,
    sized: sized.length,
    unsized: rows.length - sized.length,
    diskBytesTotal: sized.reduce((total, row) => total + row.diskBytes, 0),
    hardEdges,
    softEdges,
    bothEdges,
    overlap,
    byClass: Object.fromEntries([...byClass.entries()].sort((a, b) => b[1] - a[1])),
    topFanIn: top(rows, 'fanIn').map((row) => ({ assetPath: row.assetPath, fanIn: row.fanIn })),
    topFanOut: top(rows, 'fanOut').map((row) => ({ assetPath: row.assetPath, fanOut: row.fanOut })),
    largestOnDisk: top(sized, 'diskBytes').map((row) => ({ assetPath: row.assetPath, diskBytes: row.diskBytes })),
    candidates: candidates.slice(0, 25),
    notes,
  }
}

/** Render the summary as the Markdown deliverable. */
export function renderAuditSummary(summary, { projectDir, generatedAt }) {
  const lines = [
    '# Asset memory audit summary',
    '',
    `Generated: ${generatedAt}`,
    `Project: ${projectDir}`,
    '',
    'All sizes are on-disk package bytes (`diskBytes`), not runtime memory. Loaded state',
    'comes from the Asset Registry is_asset_loaded; dependency edges are on-disk references only.',
    '',
    '## Totals',
    '',
    `- assets scanned: ${summary.scanned}`,
    `- loaded: ${summary.loaded}`,
    `- unloaded: ${summary.unloaded}`,
    `- load state unknown: ${summary.unknownLoadState}`,
    `- packages with a measured on-disk size: ${summary.sized} (${summary.unsized} without)`,
    `- on-disk total of measured packages: ${summary.diskBytesTotal} bytes`,
    `- reference edges: hard ${summary.hardEdges}, soft ${summary.softEdges}, combined ${summary.bothEdges} (a dependency can appear in both)`,
    '',
    '## Classes',
    '',
    ...Object.entries(summary.byClass).map(([name, count]) => `- ${name}: ${count}`),
    '',
    '## Highest fan-in',
    '',
    ...summary.topFanIn.map((row) => `- ${row.assetPath} — ${row.fanIn}`),
    '',
    '## Largest on-disk packages',
    '',
    ...summary.largestOnDisk.map((row) => `- ${row.assetPath} — ${row.diskBytes} bytes`),
    '',
    '## Candidates (loaded with high fan-in; evidence only, no claim of waste)',
    '',
    ...(summary.candidates.length === 0 ? ['- none above the fan-in threshold'] : summary.candidates.map((row) => `- ${row.assetPath} — ${row.evidence}`)),
    '',
    '## Notes',
    '',
    ...(summary.notes.length === 0 ? ['- none'] : summary.notes.map((note) => `- ${note}`)),
    '',
  ]
  return lines.join('\n')
}
