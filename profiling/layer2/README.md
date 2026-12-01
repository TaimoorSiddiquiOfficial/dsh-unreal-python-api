# Phase B layer 2 — asset residency snapshots

Layer 1 (memreport / OS counters) lives one directory up. This folder answers a
narrower question: **at each moment of the failed-travel sequence, what did the
Asset Registry report, and what did the operating system report about the same
process?**

It does not answer "how many bytes does asset X own in RAM". Nothing here can.

## What one snapshot contains

Per asset (scope `/Game`, recursive):

| Field | Source |
|---|---|
| `packageName` | `AssetData.package_name` — the join key to the Phase A audit |
| `assetName` | `AssetData.asset_name` |
| `assetClass`, `assetClassPath` | `AssetData.asset_class_path` |
| `inMemoryAssetData` | membership in `AssetRegistry.get_in_memory_assets(ARFilter(package_paths=[scope], recursive_paths=True))` |
| `isAssetLoaded` | `AssetRegistryHelpers.is_asset_loaded(AssetData)` — `true`/`false`, `null` if it raises |
| `source` | `"asset-registry"` |

`ARFilter` **must** be built with constructor keywords
(`unreal.ARFilter(package_paths=["/Game"], recursive_paths=True)`); assigning
`package_paths` on an instance raises
`Property 'PackagePaths' … cannot be edited on instances`, and an empty filter
makes `get_in_memory_assets()` return `None`.

Per snapshot:

| Field | Source |
|---|---|
| `processId` | `os.getpid()` inside the editor |
| `timestampUtc`, `capturedAtLocal` | capture time |
| `engineVersion` | `unreal.SystemLibrary.get_engine_version()` |
| `world`, `gameWorld` | `UnrealEditorSubsystem.get_editor_world()` / `get_game_world()` |
| `assetRegistry.assetDataCount`, `uniquePackages` | rows and distinct package names |
| `assetRegistry.inMemoryAssetDataCount` | the in-memory list length (`null` + `inMemoryError` when the API returns `None`) |
| `assetRegistry.allAssetDataCount`, `scopeGroups` | `get_all_assets()` split into `/Game`, `/Engine`, `/Script`, other |
| `loadedState` | `loaded` / `unloaded` / `unknown` counts from `is_asset_loaded` |
| `osMemory` | see the counter table below |

## OS counters (exact names)

| Field | Windows source |
|---|---|
| `workingSetBytes` / `peakWorkingSetBytes` | `PROCESS_MEMORY_COUNTERS.WorkingSetSize` / `PeakWorkingSetSize` via `kernel32.K32GetProcessMemoryInfo` |
| `privateCommitBytes` / `peakPrivateCommitBytes` | `PROCESS_MEMORY_COUNTERS.PagefileUsage` / `PeakPagefileUsage` |
| `systemTotalBytes` / `systemAvailableBytes` | `MEMORYSTATUSEX.ullTotalPhys` / `ullAvailPhys` |

`privateCommitBytes` is **private bytes / commit charge**, the same thing
PowerShell calls `PrivateMemorySize64`. It is not private working set and it
routinely exceeds the working set.

## Files

| File | Job |
|---|---|
| `snapshot-lib.mjs` | builds the fixed probe, calls it, unwraps the MCP payload |
| `take-snapshot.mjs` | one snapshot from the command line |
| `run-sequence.mjs` | B0 → B1 → (B1b) → B3 → B3a → B3b → B3c → B4 in one process |
| `join-residency.mjs` | joins the snapshots to the Phase A audit and writes the four deliverables |

## The sequence

| Id | Moment |
|---|---|
| `L2-B0` | floor: small editor map, before PIE |
| `L2-B1` | just after PIE start |
| `L2-B1b` | PIE with `L_AlMalik` loaded and settled — only if the travel lands |
| `L2-B3` | immediately before the teardown travel |
| `L2-B3a` | the moment `GAMEWORLD=none` |
| `L2-B3b` | 60 s after the teardown |
| `L2-B3c` | 4 min after the teardown (the retention observation) |
| `L2-B4` | after `stop_pie` |

## Interpretation rules (binding)

- A package in a snapshot is **residency-related evidence**, never an allocation measurement.
- `isAssetLoaded=true` means the Asset Registry reports it loaded; it does not prove its bytes are resident.
- `diskBytes` (from the Phase A audit) is on-disk size used as context; it is never a RAM figure.
- A package missing from a later snapshot only means the registry no longer reported it; that is **not** proof of GPU resource release.
- The Phase A `isLoaded` column is a historical snapshot; the live `isAssetLoaded` values here are authoritative for these captures.
- B3c is a **post-world-teardown retention observation**, not a successful stream-out test. If the travel fails, the failure is the instrumented event, not a harness bug.

## Running it

```powershell
# one snapshot
node take-snapshot.mjs L2-B0 --label "floor HopDistrictTest"

# the whole sequence (needs a fresh editor on the small map)
node run-sequence.mjs

# join to the Phase A audit and write the deliverables
node join-residency.mjs
```

`run-sequence.mjs` needs the editor launched **on the small map**
(`UnrealEditor.exe TDA.uproject /Game/HOPTRENDY/Map/HopDistrictTest`) so the
floor and the teardown are measured in the same process; it starts and stops PIE
itself. Each snapshot is read-only: nothing is loaded, unloaded or modified.
