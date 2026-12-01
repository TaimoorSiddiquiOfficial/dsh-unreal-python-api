// Shared helpers for the Phase B layer 2 asset-residency snapshots.
//
// Read-only: the snapshot asks the Asset Registry what exists, what is in
// memory, and whether each asset is loaded. It never loads, unloads or edits.

import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

export const DEFAULT_MONOLITH_URL = 'http://127.0.0.1:9316/mcp'

/** Call one Monolith MCP tool and return its text payload. */
export async function callTool(url, name, args, { timeoutMs = 600_000 } = {}) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const payload = await response.json()
  if (payload?.error) throw new Error(`${name}: ${payload.error.message ?? JSON.stringify(payload.error)}`)
  const text = payload?.result?.content?.[0]?.text
  if (typeof text !== 'string') throw new Error(`${name}: no text payload (${JSON.stringify(payload).slice(0, 300)})`)
  return text
}

/** Run the fixed snapshot probe inside the editor process. */
export function buildSnapshotScript(config) {
  return `import json, os, time, ctypes, unreal
cfg = json.loads(${JSON.stringify(JSON.stringify(config))})
scope = cfg["scope"]
out_path = cfg["out"]
started = time.time()

class _Pmc(ctypes.Structure):
    _fields_ = [
        ("cb", ctypes.c_ulong), ("PageFaultCount", ctypes.c_ulong),
        ("PeakWorkingSetSize", ctypes.c_size_t), ("WorkingSetSize", ctypes.c_size_t),
        ("QuotaPeakPagedPoolUsage", ctypes.c_size_t), ("QuotaPagedPoolUsage", ctypes.c_size_t),
        ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t), ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
        ("PagefileUsage", ctypes.c_size_t), ("PeakPagefileUsage", ctypes.c_size_t),
    ]

def os_memory():
    info = _Pmc()
    info.cb = ctypes.sizeof(_Pmc)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    query = kernel32.K32GetProcessMemoryInfo
    query.argtypes = [ctypes.c_void_p, ctypes.POINTER(_Pmc), ctypes.c_ulong]
    query.restype = ctypes.c_int
    ok = query(ctypes.c_void_p(-1), ctypes.byref(info), ctypes.sizeof(_Pmc))
    memory = {
        "source": "kernel32.K32GetProcessMemoryInfo + kernel32.GlobalMemoryStatusEx",
        "ok": bool(ok),
        "lastError": ctypes.get_last_error() if not ok else 0,
        "workingSetBytes": int(info.WorkingSetSize),
        "peakWorkingSetBytes": int(info.PeakWorkingSetSize),
        "privateCommitBytes": int(info.PagefileUsage),
        "peakPrivateCommitBytes": int(info.PeakPagefileUsage),
    }
    class _Mem(ctypes.Structure):
        _fields_ = [
            ("dwLength", ctypes.c_ulong), ("dwMemoryLoad", ctypes.c_ulong),
            ("ullTotalPhys", ctypes.c_ulonglong), ("ullAvailPhys", ctypes.c_ulonglong),
            ("ullTotalPageFile", ctypes.c_ulonglong), ("ullAvailPageFile", ctypes.c_ulonglong),
            ("ullTotalVirtual", ctypes.c_ulonglong), ("ullAvailVirtual", ctypes.c_ulonglong),
            ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
        ]
    status = _Mem()
    status.dwLength = ctypes.sizeof(_Mem)
    kernel32.GlobalMemoryStatusEx.argtypes = [ctypes.POINTER(_Mem)]
    kernel32.GlobalMemoryStatusEx.restype = ctypes.c_int
    kernel32.GlobalMemoryStatusEx(ctypes.byref(status))
    memory["systemTotalBytes"] = int(status.ullTotalPhys)
    memory["systemAvailableBytes"] = int(status.ullAvailPhys)
    return memory

registry = unreal.AssetRegistryHelpers.get_asset_registry()
assets = registry.get_assets_by_path(scope, recursive=True)

def package_of(asset):
    try:
        return str(asset.package_name)
    except Exception:
        return ""

def asset_name_of(asset):
    try:
        return str(asset.asset_name)
    except Exception:
        return ""

def class_of(asset):
    try:
        return str(asset.asset_class_path.asset_name)
    except Exception:
        return ""

def class_path_of(asset):
    try:
        return str(asset.asset_class_path.package_name) + "." + str(asset.asset_class_path.asset_name)
    except Exception:
        return ""

def loaded_of(asset):
    try:
        return bool(unreal.AssetRegistryHelpers.is_asset_loaded(asset))
    except Exception:
        return None

in_memory_names = set()
in_memory_count = None
in_memory_error = ""
try:
    ar_filter = unreal.ARFilter(package_paths=[scope], recursive_paths=True)
    in_memory_assets = registry.get_in_memory_assets(ar_filter)
    if in_memory_assets is None:
        in_memory_error = "get_in_memory_assets returned None for this filter"
    else:
        in_memory_count = len(in_memory_assets)
        for asset in in_memory_assets:
            in_memory_names.add(package_of(asset) + ":" + asset_name_of(asset))
except Exception as error:
    in_memory_error = str(error)

scope_groups = {"game": 0, "engine": 0, "script": 0, "other": 0}
all_asset_data_count = None
try:
    all_assets = registry.get_all_assets()
    all_asset_data_count = len(all_assets)
    for asset in all_assets:
        package = package_of(asset)
        if package.startswith("/Game/"):
            scope_groups["game"] += 1
        elif package.startswith("/Engine/"):
            scope_groups["engine"] += 1
        elif package.startswith("/Script/"):
            scope_groups["script"] += 1
        else:
            scope_groups["other"] += 1
except Exception as error:
    scope_groups["error"] = str(error)

rows = []
loaded = unloaded = unknown = 0
packages = set()
class_counts = {}
limit = int(cfg["limit"])
for asset in assets:
    package = package_of(asset)
    name = asset_name_of(asset)
    state = loaded_of(asset)
    if state is True:
        loaded += 1
    elif state is False:
        unloaded += 1
    else:
        unknown += 1
    if package:
        packages.add(package)
    klass = class_of(asset)
    class_counts[klass] = class_counts.get(klass, 0) + 1
    rows.append({
        "packageName": package,
        "assetName": name,
        "assetClass": klass,
        "assetClassPath": class_path_of(asset),
        "inMemoryAssetData": (package + ":" + name) in in_memory_names,
        "isAssetLoaded": state,
        "source": "asset-registry",
    })
    if limit > 0 and len(rows) >= limit:
        break

def world_name():
    try:
        world = unreal.get_editor_subsystem(unreal.UnrealEditorSubsystem).get_editor_world()
        if world is not None:
            return str(world.get_name())
    except Exception:
        pass
    return ""

def game_world_name():
    try:
        world = unreal.get_editor_subsystem(unreal.UnrealEditorSubsystem).get_game_world()
        if world is not None:
            return str(world.get_name())
    except Exception:
        pass
    return "none"

result = {
    "snapshotId": cfg["snapshotId"],
    "label": cfg.get("label", ""),
    "processId": os.getpid(),
    "timestampUtc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    "capturedAtLocal": time.strftime("%Y-%m-%d %H:%M:%S"),
    "engineVersion": str(unreal.SystemLibrary.get_engine_version()),
    "project": str(unreal.Paths.get_project_file_path()),
    "scope": scope,
    "world": world_name(),
    "gameWorld": game_world_name(),
    "osMemory": os_memory(),
    "assetRegistry": {
        "assetDataCount": len(rows),
        "uniquePackages": len(packages),
        "inMemoryAssetDataCount": in_memory_count,
        "inMemoryScopedPackages": len(in_memory_names),
        "inMemoryError": in_memory_error,
        "allAssetDataCount": all_asset_data_count,
        "scopeGroups": scope_groups,
    },
    "loadedState": {"loaded": loaded, "unloaded": unloaded, "unknown": unknown},
    "classCounts": class_counts,
    "elapsedSeconds": round(time.time() - started, 1),
    "rows": rows,
}

os.makedirs(os.path.dirname(out_path), exist_ok=True)
with open(out_path, "w", encoding="utf-8") as handle:
    json.dump(result, handle)
print("UPAPI_SNAPSHOT " + json.dumps({
    "snapshotId": result["snapshotId"],
    "label": result["label"],
    "pid": result["processId"],
    "assets": result["assetRegistry"]["assetDataCount"],
    "packages": result["assetRegistry"]["uniquePackages"],
    "inMemory": result["assetRegistry"]["inMemoryAssetDataCount"],
    "loaded": loaded,
    "unloaded": unloaded,
    "unknown": unknown,
    "workingSetMB": round(result["osMemory"]["workingSetBytes"] / 1048576, 1),
    "privateCommitMB": round(result["osMemory"]["privateCommitBytes"] / 1048576, 1),
    "world": result["world"],
    "elapsedSeconds": result["elapsedSeconds"],
    "out": out_path,
}))
`
}

/** The editor payload wraps python's stdout in an `output` array; unwrap it. */
export function outputText(text) {
  try {
    const doc = JSON.parse(text)
    if (Array.isArray(doc.output)) return doc.output.map((entry) => entry.output ?? '').join('\n')
  } catch {
    // Not JSON: the caller gets the raw text.
  }
  return text
}

/** Take one snapshot and return the parsed summary line. */
export async function takeSnapshot({ url = DEFAULT_MONOLITH_URL, id, label = '', scope = '/Game', out, limit = 0 }) {
  mkdirSync(dirname(out), { recursive: true })
  const script = buildSnapshotScript({ snapshotId: id, label, scope, out, limit })
  const raw = await callTool(url, 'editor_query', {
    action: 'run_python',
    params: { command: script, mode: 'execute_file', unattended: true },
  })
  const text = outputText(raw)
  const line = text.split('\n').find((one) => one.includes('UPAPI_SNAPSHOT '))
  if (line === undefined) throw new Error(`${id}: the probe returned no UPAPI_SNAPSHOT line: ${raw.slice(0, 600)}`)
  return JSON.parse(line.slice(line.indexOf('UPAPI_SNAPSHOT ') + 'UPAPI_SNAPSHOT '.length))
}
