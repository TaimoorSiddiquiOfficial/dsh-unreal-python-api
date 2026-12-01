# Asset Memory & Streaming Intelligence — technical design dossier

Status: **design only, nothing implemented**. Every API claim below was checked
against the running editor (UE 5.8, CL-58902052, Python 3.11.8) or the published
5.8 inventory on 2026-12-01; anything unchecked is marked `TO VERIFY`.

## 1. Intent, and the one distinction that must not be lost

Soft references do not free memory. They change *who owns* a reference and *when*
a load happens. The memory benefit only exists when the asset is actually loaded on
demand **and** the strong references drop afterwards so GC can reclaim it. Every
report this feature produces must say which of those two facts it measured.

Consequently the feature has two halves that must not be mixed:

- **editor-time intelligence** (what depends on what, what is loaded, what is big);
- **runtime streaming** (who loads it, who holds the handle, who releases it).

## 2. What the engine actually exposes (verified 2026-12-01)

### 2.1 Available in Python, live-checked in the editor

| Symbol | Signature / meaning | Status |
|---|---|---|
| `unreal.AssetRegistryHelpers.get_asset_registry` | returns the `IAssetRegistry` | available |
| `unreal.AssetRegistry` | class | available |
| `unreal.AssetRegistry.get_dependencies` | `(package_name, dependency_options) → Array[Name]`, **"On disk references ONLY"** | available |
| `unreal.AssetRegistry.get_referencers` | `(package_name, reference_options) → Array[Name]`, on-disk only | available |
| `unreal.AssetRegistry.get_in_memory_assets` | `(filter, skip_ar_filtered_assets=True) → Array[AssetData]` | available |
| `unreal.AssetRegistry.get_assets_by_class` / `get_assets_by_path` | inventory queries | available |
| `unreal.AssetRegistryHelpers.is_asset_loaded` | `classmethod (asset_data) → bool` | available |
| `unreal.AssetRegistryHelpers.to_soft_object_path` | `classmethod (asset_data) → SoftObjectPath` | available |
| `unreal.AssetRegistryHelpers.get_asset` | asset_data → object (loads it) | available |
| `unreal.ARFilter` | class with `class_names`, `package_names`, `include_only_on_disk_assets`, … | documented |
| `unreal.EditorAssetLibrary.find_asset_data` / `does_asset_exist` / `load_asset` | editor-side lookups and load | available |
| `unreal.EditorAssetLibrary.list_assets` | asset enumeration | available |

### 2.2 Missing in Python — this decides the architecture

Runtime probe (`unreal_runtime_capabilities`) returned `AttributeError` for:

- `unreal.AssetData.get_dependencies` / `get_referencers` — dependency queries must
  go through the **registry object**, not `AssetData`;
- `unreal.AssetManager`, `unreal.StreamableManager` — **no Python `UAssetManager`
  or `FStreamableManager`**;
- `unreal.SystemLibrary.get_memory` — no memory query from Python;
- `unreal.EditorLoadingAndSavingUtils.load_assets`.

Therefore Phase C (real streaming) **cannot** be built in the Python layer. It
needs a small native or Blueprint-facing adapter registered through the existing
integration (a `UBlueprintFunctionLibrary`/toolset exposing three calls:
`RequestAsyncLoad(soft_paths, on_complete)`, `ReleaseHandle(handle)`,
`IsLoaded(path)`), never a second bridge or MCP server.

`dependency_options` / `reference_options` take the `EAssetRegistryDependencyType`
flags (Hard/Soft/Searchable). That enum is **not** exposed as a named Python symbol
in the 5.8 inventory (`AssetRegistryDependencyType` → no match), so the call is
expected to take the integer bitmask; `TO VERIFY` with one R0 probe before coding.

### 2.3 Already provided by Monolith (reuse, do not duplicate)

| Capability | Action |
|---|---|
| Project-wide counts (assets, nodes, actors, cpp symbols, index health) | `project.get_stats` |
| Full-text search | `project.search` |
| Type filter with module scope | `project.find_by_type` |
| Deep asset details (nodes, variables, parameters, dependencies) | `project.get_asset_details` |
| Direct dependency / referencer edges | `project.find_references` (+ our 1-3 hop BFS in `lib/project-intel.js`) |
| Console commands (`memreport`, `stat memory`, `LLM`) | `editor.run_console_command` |
| Arbitrary Python (through our envelope) | `editor.run_python` (only via `lib/execute.js`) |

## 3. Tool surface

**No 22 tools, no new gateway.** Two additions to the existing surface:

1. `unreal_project_scout` gains two actions:
   - `audit` — hard/soft reference audit with fan-out ranking;
   - `memory` — loaded-vs-on-disk and a memory snapshot request.
2. Phase C later gets **one** tool, `unreal_asset_stream`, and only after the native
   adapter exists and reports its own capability.

### 3.1 `action: "audit"`

Input: `paths` (array, `/Game/...`), optional `class` filter, optional `depth` (1-3),
`includeSoft` (bool), `limit`.

Output per asset: `path`, `class`, `diskBytes` (from the `.uasset` on disk, never
called "RAM"), `dependsOn` (count + sample), `referencedBy` (count + top 5),
`fanIn`, `fanOut`, `softPaths` (count), `loaded` (bool), `risk`
(`startup-risk` when fanIn ≥ threshold and `loaded` is true at editor start).

Evidence rule: every row carries the action it came from (`assetRegistry`,
`monolith`, `filesystem`) so a reader can tell what was measured.

### 3.2 `action: "memory"`

Input: optional `console` (`memreport`, `stat memory`, `LLM`) and `compare` with a
previous snapshot id.

Output: `loadedCount`, `loadedByClass`, `topLoaded` (sample), `raw` (the console
output path/line range), and an explicit `source: "console"` marker. Never invent
megabytes: if the console output cannot be parsed, return the raw receipt and say so.

## 4. Phases, gates and acceptance tests

### Phase A — read-only asset intelligence (start here)

- Wire `audit` on top of `AssetRegistry.get_dependencies/get_referencers` +
  `is_asset_loaded` + on-disk `.uasset` sizes.
- Hard/soft split: hard = `dependency_options` without the Soft bit; soft = the Soft
  bit only; report both, never merge them into one "dependencies" number.
- High-fanout and startup-risk ranking.

Acceptance tests (behavioural): a known fixture asset's edge count equals the
registry's own answer; a soft-only reference appears in `softPaths` and **not** in
`dependsOn`; `diskBytes` equals the file size on disk; empty/missing path returns
an explicit `unknown`, never `0`.

### Phase B — memory diagnostics

- `memory` action using `editor.run_console_command` (`memreport -full`,
  `stat memory`, `LLM`) and Insights traces (`Trace.Start -trace=memory`).
- Before/after comparison by snapshot id.
- No asset modification, no automatic load.

Acceptance: a snapshot records the exact command and its output receipt; comparison
reports deltas only for counters that were present in both runs; a failed console
command is reported as a failure, never as zero usage.

### Phase C — controlled streaming (blocked on the native adapter)

- Adapter: three UFUNCTIONs over `UAssetManager`/`FStreamableManager` (async load,
  release, query), registered through the existing toolset mechanism.
- Handle ownership tracked by the plugin; explicit release; cancellation; duplicate
  request coalescing; stale-callback rejection.

Acceptance: load → `is_asset_loaded` true → release → GC → `is_asset_loaded` false;
a cancelled request never invokes its callback; a second identical request reuses the
handle; a released handle is reported as released, not "unloaded" unless verified.

### Phase D — recommendations

- Conversion proposals (`TSoftObjectPtr` vs `TSoftClassPtr` analysed separately),
  each with the evidence row it came from and an estimated effect.
- Proposals only; applying requires explicit approval and a cook check.

## 5. Risk → guard

| Risk | Guard |
|---|---|
| Disk size mistaken for RAM | every size field is named `diskBytes`; RAM only from `memory` snapshots |
| Soft conversion breaks gameplay | proposal only; cooking + PIE check before approval; `TSoftClassPtr` analysed separately from `TSoftObjectPtr` |
| Premature unload | release requires zero live referencers from the registry **and** no actor/component owner found |
| Async races | handle generation counter; callbacks carry the generation; stale generations ignored |
| On-disk vs loaded confusion | `is_asset_loaded` reported next to every dependency row; registry answers labelled "on disk only" |
| Platform differences | matrix below; editor/PIE/packaged tested separately |
| Version differences | runtime introspection before every API use; unsupported → explicit `unavailable` |

## 6. Version compatibility matrix

| Project engine | Documentation coverage | Phase A | Phase B | Phase C |
|---|---|---|---|---|
| 5.8 (live editor) | available (verified) | expected | console-dependent | needs adapter |
| 5.4–5.7 | `unavailable_for_version` (verified: only 5.8 has an inventory) | API verified at runtime, not from docs | same | same |
| other | none | runtime introspection only | same | same |

## 7. Non-goals

- No second MCP server, no second asset authority, no project scan outside
  Monolith + Asset Registry.
- No claim that a soft reference saved memory; only measured snapshots may say that.
- No automatic asset edits in Phases A–C.

## 8. Open questions

1. Does `dependency_options` accept the integer bitmask, or is there an enum object
   (`TO VERIFY`, one R0 probe).
2. Which console command gives the most parseable memory receipt on this project
   (`memreport -full` vs `LLM`)? Needs one live run.
3. Does the project's cook pipeline include soft-referenced assets (Asset Manager
   primary asset rules)? Needed before Phase D proposals are meaningful.
