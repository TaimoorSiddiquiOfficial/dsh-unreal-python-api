# Phase C/D plan — asset memory and optimisation automation

Status: **plan only, nothing implemented.** Written 2026-12-01 against
`ASSET_MEMORY_DESIGN.md` (Phase A shipped, Phase B measured), TDA's
`Docs/PhaseB/*` verdict, and the UE 5.8 engine source on this machine
(`D:\Program Files\Epic Games\UE_5.8`, `Build.version` = 5.8 CL-58902052 — the
build TDA's Phase B docs label "UE 5.8.4").

Phase B left two things unfinished and the verdict document treats both as
"needs Insights". Re-reading the code and the artifacts on disk shows that only
**one** of them actually needs Insights. The rest is closable with files already
on disk plus one dedicated editor launch. That changes the build order below.

---

## 0. Why this plan exists

Design dossier says:

- Phase C (controlled streaming) is "blocked on the native adapter" —
  `docs/ASSET_MEMORY_DESIGN.md:114-138`.
- Phase D (recommendations) needs per-asset allocation evidence before it may
  propose anything — `docs/ASSET_MEMORY_DESIGN.md:140-165`.

Phase C is **not** an evidence problem. It is a C++/build-capacity problem, and
no amount of profiling changes it (see §4). Phase D is an evidence problem, but
the evidence gap is much smaller than the verdict states (§2).

Measured state that Phases C/D have to respect (TDA, UE 5.8.4 CL-58902052):

| Fact | Value | Receipt |
|---|---|---|
| Assets indexed | 90,197 (`/Game`), 256.7 GB on disk | `Docs/PhaseB/ASSET_MEMORY_SUMMARY.md` |
| Loaded at B0 → B3c | 4,046 → 4,477 | `Docs/PhaseB/PHASE_B_LAYER2_ASSET_RESIDENCY.md` |
| Still loaded after PIE teardown | **431** packages (0 released) | `Docs/PhaseB/MEMORY_TRACED_RETENTION.json`, verdict `:60` |
| WS / commit delta, untraced run | +503.7 MB WS / +891.1 MB commit | `Docs/PhaseB/PHASE_B_LAYER2_ASSET_RESIDENCY.md:26` |
| Retained by class | Texture2D 209, MIC 62, MaterialFunction 50, PoseAsset 47, AnimSequence 47, StaticMesh 14, SkeletalMesh 8 | same file `:30-39` |
| Verdict matrix | every "load + allocation" row = *not measured* ("registry reports loaded, allocation unknown — 431 packages") | `PHASE_B_MEMORY_ALLOCATION_VERDICT.md:81` |

---

## 1. Evidence classes

Every question about "what is holding memory" maps onto exactly one of four
classes. Nothing in this plan may claim a class it cannot prove.

| Class | Meaning | Cost | Who can run it |
|---|---|---|---|
| **A** | Already on disk, pure Node script | 0 (seconds) | this plugin, no editor |
| **B** | One dedicated editor launch, no C++ | ~1 hour + slow editor | host/user launches, plugin parses |
| **C** | Needs native C++ (build + restart) | days | C++ owner in TDA |
| **D** | Needs the Insights GUI, human in the loop | manual, per query | user, not automatable here |

---

## 2. What is genuinely obtainable (and the two corrections)

### 2.1 Class A — already on disk, contradicted by the verdict doc

**Correction 1: memreport already contains per-object resource sizes.**
`memreport -full` emits these command sections (86 sections total in both
`Saved/Verification/phase-b/b0-run1.memreport` and `b3c-run1.memreport`):

| Section | Rows in b3c | What it gives |
|---|---|---|
| `obj list -resourcesizesort` | class table (17 grown classes) | class totals — already parsed by `profiling/layer2/parse-classes.mjs` |
| `obj list class=StaticMesh -resourcesizesort` | **5,510 `/Game` rows** | per-mesh `NumKB/MaxKB/ResExcKB/ResExcDedSysKB/ResExcDedVidKB/ResExcUnkKB` |
| `obj list class=SkeletalMesh -resourcesizesort` | present | same columns |
| `ListTextures` / `listtextures nonvt` | 12,099 `PF_*` format tokens across the texture + rhi sections (exact per-section split to be confirmed by the parser) | per-texture `WxH (Size KB) Format LODGroup Name Streaming VT NumMips` |
| `rhi.DumpMemory`, `rhi.DumpResourceMemory` + 15 `summary name=` subsections | present | GPU-side totals: Lumen, Nanite, Shadow, DistanceFields, GPUScene, SkinCache, VB/IB, TextureCube, VT, VolumetricFog, Hair |
| `Mem FromReport`, `ConfigMem`, `LogCountedInstances`, `DumpParticleMem`, `ListSpawnedActors` | present | process/platform counters, config size, UObject counts |

Row format (receipt: `b0-run1.memreport:2823-2862`):

```
Obj List: class=StaticMesh -resourcesizesort
Object NumKB MaxKB ResExcKB ResExcDedSysKB ResExcDedVidKB ResExcUnkKB
StaticMesh /Game/Cargo/kb3d_refineries/.../SM_KB3D_RFS_BldgLgSteelMill_A_ScaffoldingB.SM_...  5.27 5.41 67496.07 62.57 0.00 67433.50
```

Texture row format (receipt: `b0-run1.memreport:6466-6490`):

```
/Game/Fab/Megascans/.../T_vdcnfcd_8K_N   8192x8192 (87424 KB)   PF_BC5   ... YES,NO,NO,1,14,NO
```

There is **no truncation** in these listings (grep for `truncat|too large|omitted`
over b3c returns only the material-expression class `MaterialExpressionTruncate`).
The 5,510 vs 7,785 StaticMesh gap against the class table is `/Engine` and
plugin-content meshes, not a cap — the parser must verify this by reconciling
`Σ rows ≈ class-table total` and failing loudly when it does not.

Parsing discipline (non-negotiable): a `memreport -full` file repeats the same
class-table header and the same aggregate row several times — in `b0-run1.memreport`
the identical `StaticMesh 1550 … 990578.88` row appears at `:567`, `:4380` and
`:10797` — so any whole-file regex double- or triple-counts. Segmentation must use
the report's own markers, `MemReport: Begin command "<cmd>"` / `End command "<cmd>"`
(e.g. `:562` and `:2642` in b0). The existing `parse-classes.mjs` anchors on a
single header line and therefore inherits this hazard; the new per-object parser
must not copy that approach.

One caveat on `ListTextures`: it reports the textures the streaming manager knows
about, so a package that is loaded while its texture bulk is unstreamed can appear
with a 0 KB / small figure. A 0 KB row means "loaded, not resident", never "free" —
the parser must keep the two states distinct instead of reporting a saving.

Consequence: for the two heaviest classes (StaticMesh +873 MB, SkeletalMesh
+27.7 MB in the B0→B3c correlation) and for Texture2D (+321.8 MB, and 209 of the
431 retained packages), **per-asset allocation is measurable today from files
that already exist**. The verdict's claim that per-asset allocation needs the
Insights asset-registry export or a native `GetResourceSizeEx` pass is wrong for
these classes. It remains true only for classes with no memreport dump
(MaterialFunction, PoseAsset, AnimSequence, MIC, AnimBlueprint, GroomBinding).

Also free (Class A), no editor:

- `AssetRegistryDependencyOptions` exists in this build, so the dossier's open
  question #1 is answered: **pass the struct, not a bitmask** —
  `unreal.AssetRegistryDependencyOptions(include_soft_package_references=...,
  include_hard_package_references=..., ...)`; `AssetRegistry.get_dependencies(
  package_name, dependency_options) -> Array[Name]` ("On disk references ONLY").
  Receipts: live `unreal_runtime_capabilities` (available), published 5.8 docs.
- Referencer edges, fan-in/fan-out, disk bytes, loaded flag per package — already
  produced by `unreal_project_scout` action `audit`
  (`lib/audit.js`, checkpointed, resume-capable).

### 2.2 Class B — one launch, no C++, gives per-package allocation for *every* class

**Correction 2: LLM's Assets tag set is a per-package allocation oracle**, and
the verdict's "stays out of this dataset" leaves a real gap that a single
dedicated run closes.

Mechanism (engine source, UE 5.8 CL-58902052):

- `ELLMTagSet` has `Assets` = "Create tag for each Asset, and assign allocations
  for any UObject in a package to the package's asset" —
  `Engine/Source/Runtime/Core/Public/HAL/LowLevelMemTracker.h:124-143`.
- `DumpLLM` console command, CSV columns `,TagName,SizeMB,PeakMB,Tracker,PathName`
  — `Runtime/Core/Private/HAL/LLM/LLM.cpp:983-1024`, `:1093`, `:1128-1143`.
- Tag-set activation is **command line only**: `LLMTAGSETS=` parsed once in
  `FLLMGlobals::ProcessCommandLineInner`, exact string match `Assets`
  — `LLM.cpp:2389-2412`. Gated on `LLM_ALLOW_NAMES_TAGS`; the legacy
  `LLM_ALLOW_ASSETS_TAGS` macro is deprecated-and-always-1
  (`LowLevelMemTracker.h:23`).
- LLM is compiled in for this editor: `LLM_ENABLED_IN_CONFIG =
  !UE_BUILD_SHIPPING && ...` — `Core/Public/HAL/LowLevelMemTrackerDefines.h:25-30`.
- **LLM is off unless asked for**: `LLM_COMMANDLINE_ENABLES_FUNCTIONALITY` defaults
  to 1 and `LLM_AUTO_ENABLE` to 0 (`Core/Private/HAL/LLM/LLMPrivateDefines.h:26-32`),
  and the enable branch is `bShouldDisable = FParse::Param(CmdLine, "LLM") == false`
  (`LLM.cpp:2316-2318`). A memory trace (`-trace=memory`) or `-LLMCSV` also
  force-enables it (`LLM.cpp:2324-2334`).

Verified live today (17:16 UTC in `Saved/Logs/TDA.log`): `DumpLLM Assets CSV`
(:3683) and `DumpLLM CSV` (:3689) each logged the command echo and produced
**zero rows**; the current log contains no `LogInit: LLM enabled` line. That is
the expected behaviour when the editor was launched without `-LLM`, and it
matches Phase B's receipt (`Docs/PhaseB/PHASE_B_MEMORY_ALLOCATION_VERDICT.md:18`
records "LLM enabled … TraceWriter: on" only for the *traced* session, where
`-trace=memory` auto-enabled it).

Required launch recipe (estimate: one dedicated session, editor noticeably slow —
LLM disables the hitch detector on purpose, `LLM.cpp:2491-2499`):

```
UnrealEditor.exe "D:\HOP TRENDY UNREAL\Unreal Projects\TDA\TDA.uproject" `
  -LLM -LLMTAGSETS=Assets -LLMTrackPeaks=1
```

Then, at the **same five bookmarks** Phase B used (B0 floor, B1 PIE start,
B3c +300 s, B4 after stop):

```
DumpLLM Assets CSV          # per-package rows in the log
stat LLMAssets              # same data in the stat panel, spot-check
```

Guards that must exist before any plan step trusts this run:

1. smoke test — the first dump must yield **row count > 0**, else stop and
   re-check the launch line (this is exactly the failure that produced empty
   output today);
2. one asset with a known memreport size (a retained StaticMesh) must agree
   within reason between `DumpLLM Assets` and its `obj list` row — if they
   disagree, LLM "in scope" attribution is not what the plan thinks it is;
3. the run is **evidence-only**: LLM distorts frame time, so nothing from it may
   feed a performance number.

Limits to state in the report, not hide: LLM asset tags attribute *allocations
made while the asset was in scope*, so shared/global allocators land on whichever
asset happened to be in scope; bulk-data/RHI paths may be under-tagged; and the
tag set carries a large stat-id cost per the header comment
(`LowLevelMemTracker.h:37-40`).

### 2.3 Class C — needs C++

| Need | Why Python cannot do it | Receipt |
|---|---|---|
| Async load with a releasable handle | `unreal.StreamableManager` / `unreal.StreamableHandle` absent | live `unreal_runtime_capabilities` |
| Unload a specific asset | `unreal.EditorAssetLibrary.unload_asset` absent; GC is the only release path and it is not addressable | same |
| `UAssetManager` queries | `unreal.AssetManager` absent | same |
| Class remainder not covered by memreport dumps (MaterialFunction, PoseAsset, AnimSequence, MIC, AnimBlueprint) | no per-object dump exists; needs `GetResourceSizeEx` over an enumerated object array | `parse-classes.mjs` header comment + §2.1 |

`unreal.SystemLibrary.get_memory` is also absent, so Phase B's process-level
numbers correctly came from `take-snapshot.mjs` (OS counters), not from Python.

### 2.4 Class D — genuinely needs the Insights GUI

- **Who allocated the surviving bytes.** The Growth / Memory-Leaks / Decline
  tables by callstack (`New` vs `Free` stack), the "leak" definition at B3c after
  the +300 s settle. LLM and memreport give *how much, where placed*; only the
  trace's allocation events give the callstack.
- **Sub-second timeline correlation** between a level/travel and an allocation
  burst. memreport is a snapshot; LLM dumps are snapshots.
- **Tag-level time series** from the existing `.utrace` files (`MemTagChannel` is
  recorded in the Phase B traces because `-trace=memory` was used) — readable in
  Memory Insights only, no CLI analysis path in this build.
- **Unattributed-delta hunt** where the sum of named tags does not reach the
  process delta.

---

## 3. The evidence ledger Phase D actually needs

Per retained package, evidence state is one of:

| State | Meaning | How obtained |
|---|---|---|
| `registry` | "loaded" per AssetRegistry, size unknown | Class A (have it) |
| `memreport` | per-object `ResExcKB` (StaticMesh/SkeletalMesh) or per-texture KB | **Class A, new parser** |
| `llm` | per-package MB from the Assets tag set | Class B run |
| `callstack` | who allocated it | Class D, manual |

Phase D may not propose anything for a package sitting at `registry` unless it
is a class that is *provably* dominated by disk size (a proposal to soften a
reference is a reference-graph claim, not an allocation claim — that part is
Class A and is allowed).

---

## 4. Phase C — controlled streaming (design freeze, then C++)

Nothing here can be delivered by the JS plugin. Keep the design doc's contract
and make the async boundary explicit:

```cpp
UCLASS()
class UDSHStreamBridge : public UBlueprintFunctionLibrary
{
    GENERATED_BODY()
public:
    // returns a monotonic handle id; 0 = request rejected
    UFUNCTION(BlueprintCallable, Category="DSH|Stream")
    static int64 RequestAsyncLoad(const TArray<FSoftObjectPath>& Paths, FName CompletionTag);

    UFUNCTION(BlueprintCallable, Category="DSH|Stream")
    static bool ReleaseHandle(int64 HandleId);

    UFUNCTION(BlueprintCallable, Category="DSH|Stream")
    static bool IsLoaded(const FSoftObjectPath& Path);
};
```

Blocking decisions the design doc leaves open, and the answer each one must take:

1. **Completion signalling.** `unreal_python_execute` is synchronous, so an
   async completion cannot call back into JS. The bridge must emit one structured
   log line per completion (`DSHSTREAM {"handle":..,"tag":"..","loaded":n,"failed":n}`)
   and the plugin reads the log; `IsLoaded` polling is the fallback, logs are the
   authority.
2. **Handle ownership.** Handles are reference-counted streamables; the plugin
   must never leak one. Release must be idempotent and return false for an
   unknown id, and the tool must refuse to release a handle it did not create.
3. **Coalescing.** Two requests for the same package must not produce two
   handles that fight on release; the bridge owns one handle per request id and
   the tool owns the request id.
4. **Stale callbacks.** Releasing before completion must cancel, not crash;
   `IsLoaded` after release must report registry state, not the cached handle.
5. **Verification.** Every load/release must be proven by
   `AssetRegistryHelpers.is_asset_loaded` before and after, and a release must be
   proven by `collect_garbage` + re-check. A tool that reports "released" without
   that second check is not acceptable here (same rule as the project's
   read-back rule for asset edits).

Module placement: a small project plugin under `TDA/Plugins/DSHStreamBridge`
(`Type: Editor`, no runtime dependency), not inside the game module and not
inside this DSH plugin. It must not appear in a cooked build.

Prerequisite gate: `unreal_project_scout` audit currently caps at 200 assets per
call and 90,197 assets needed 452 calls — Phase C's verification loop must reuse
the checkpoint/resume path rather than re-walking the project.

---

## 5. Phase D — recommendations (design freeze, then JS)

Rules, in the order they must be applied:

1. **Class of reference decides the proposal**, not size. `include_soft_*` and
   `include_hard_*` are requested separately through
   `AssetRegistryDependencyOptions`; a package reachable only through soft
   references is *already* streamable — softening it again is a no-op proposal
   and must be suppressed.
2. **Placement beats class default.** A retained package referenced hard by a
   level package is a cook/world-partition question (move it to a data layer or
   a soft reference on the actor), not a "make it soft" question.
3. **Cook gate before approval.** Softening a reference can drop the asset out of
   the cook unless it is reachable from a Primary Asset or always-cooked rule.
   TDA's `Config/DefaultGame.ini:11-17` already declares `Map` (`CookRule=Unknown`),
   `PrimaryAssetLabel` (`/Game`), `GameFeatureData` (AlwaysCook), and
   `NPCDefinition` / `PlayerDefinition` (`/Game`, AlwaysCook, recursive). A
   proposal that moves an asset outside those roots must state what keeps it
   cooked, or it is blocked.
4. **No proposal without a size**, except reference-graph proposals (rule 2),
   which carry a reference count instead.
5. **Output is a proposal list with evidence rows**, never an automatic edit.
   Each row: package, class, MB evidence + class of that evidence, referencer
   classification, proposed change, estimated effect, cook consequence, and the
   command that would falsify the estimate.

---

## 6. Ranked build order

Ranked by evidence unlocked per unit of cost, with dependencies respected.

| # | Item | Class | Effort (est.) | Unlocks | Depends on |
|---|---|---|---|---|---|
| 1 | **Per-object memreport parser + join to audit** (`profiling/layer2/parse-objects.mjs`: StaticMesh/SkeletalMesh rows + ListTextures rows, joined to `audit.json` by package path, reconciled against the class table with a hard fail) | A | 0.5–1 day | real MB for the 431 retained where class is covered; converts "loaded" ↔ "allocated" for the two heaviest character classes and Texture2D | — |
| 2 | **Referencer classification of the retained 431** (bucket by who hard-references: level package → placement; BP/DataAsset → class default; parent chain → AnimBP/MaterialFunction) | A | 0.5 day | the actionable target list; unblocks Phase D rule 2 and 3 | audit + retention JSON |
| 3 | **LLM Assets evidence run** (`-LLM -LLMTAGSETS=Assets`, 5 bookmarks, `DumpLLM Assets CSV`, parser + the 3 gates in §2.2) | B | 1 day + 1 slow session | per-package MB for **every** class incl. MaterialFunction/PoseAsset/AnimSequence/MIC; closes the verdict matrix | host launches editor |
| 4 | **GPU/RHI reconciliation from existing memreports** (`rhi.DumpMemory` + 15 `summary name=` sections, B0 vs B3c) | A | 0.5 day | closes the verdict's "separate GPU/RHI" open item without Insights | #1 shares the parser |
| 5 | **Insights CSVs, only for callstacks** (run the 3 queries in the GUI, export to `Saved/Verification/phase-b/layer2/insights/{A,B}-growth.csv`, then `merge-insights.mjs`) | D | 0.5 day, manual | who allocated the survivors; leak vs retention | user at the machine |
| 6 | **Phase C adapter, stage 1** (`IsLoaded` only + module + smoke) | C | 1–2 days | proves the native path builds and is Python-visible | editor rebuild |
| 7 | **Phase C adapter, stage 2** (`RequestAsyncLoad` + `ReleaseHandle` + log signalling + the 5 semantics) | C | 2–4 days | controlled streaming; the whole point of Phase C | #6 |
| 8 | **`unreal_asset_stream` tool** | A (JS) | 1 day | designer-facing streaming knob | #7 |
| 9 | **Phase D proposal engine** | A (JS) | 1–2 days | the advisory output | #1–#4 (and #3 for non-covered classes) |
| 10 | **PCC_Functions infinite-loop fix + controlled heavy-map travel** | project fix | separate | a travel scenario that does not hang; required before any travel-based retention test | — |

Why this order and not "C first because it is the blocked one":

- Items 1–4 are pure parses of data already paid for. They shrink Phase D's
  unknown from "431 packages, size unknown" to a per-package MB for most of them
  without touching the editor, without a restart, and without a new trace.
- Item 3 is the only one that needs a human to relaunch the editor, and it
  subsumes the verdict's biggest missing column. Doing it before 1–2 would waste
  the session if the parse turns out to conflict with memreport.
- Items 6–8 are the expensive, restart-heavy work. They are also the *only* part
  of this plan that cannot be validated from artifacts, so they should start once
  the evidence work has produced a target list — otherwise Phase C builds a
  streaming tool with nothing proven worth streaming.
- Item 9 last: a proposal engine fed with `registry`-only evidence produces
  confident-looking advice, which is the exact failure mode the project's
  evidence rule forbids.

---

## 7. Falsification tests (run before believing anything above)

1. **Parse reconciliation.** Σ per-object `ResExcKB` for StaticMesh must equal
   the class-table StaticMesh total for the same snapshot (±2 %). If it does not,
   the rows double-count or wrap and item 1 is invalid.
2. **LLM smoke.** First `DumpLLM Assets CSV` in the dedicated run must return
   rows; second, a retained StaticMesh's LLM MB must be within 2× of its
   memreport `ResExcKB` (LLM attributes scope-wide allocations, so exact equality
   is not expected — a 10× divergence means the attribution model is different
   from the plan's assumption).
3. **Retention reality check.** Pick 3 of the 431 packages. After a fresh
   editor start with nothing loaded, they must be absent from `ListTextures` /
   `obj list`, and after the B0→B4 sequence they must reappear. If a package
   shows a size at B0, the "retained" set contains pre-existing content and the
   431 number is wrong.
4. **Python surface re-check.** Before declaring Phase C impossible, re-run
   `unreal_runtime_capabilities` on every engine upgrade; the missing list in
   §2.3 is version-specific (receipts above are CL-58902052 / Python 3.11.8).
5. **Cook gate spot-check.** Choose one softening candidate, cook, then prove
   presence/absence in the package listing before proposing the pattern
   project-wide. Config-reading alone does not answer dossier open question #3.

---

## 8. Immediate next actions

1. Write `profiling/layer2/parse-objects.mjs` (item 1) and run it on the existing
   `b0-run1.memreport` / `b3c-run1.memreport`, emitting
   `b0.objects.json`, `b3c.objects.json`, `object-comparison.json`, plus the
   reconciliation check of §7.1. No editor needed.
2. Bucket the 431 retained packages by referencer class (item 2) from the audit
   JSON + `MEMORY_TRACED_RETENTION.json`.
3. Prepare — but do not run — the LLM evidence session script (launch line, the 5
   bookmark commands, gate checks) so the one slow session is not wasted.
4. Only after 1–3: open the Phase C adapter ticket with §4 as its acceptance
   criteria.

---

## Receipts

- Engine: `Runtime/Core/Public/HAL/LowLevelMemTracker.h:16-40,124-143`;
  `LowLevelMemTrackerDefines.h:25-30`; `Runtime/Core/Private/HAL/LLM/LLM.cpp:983-1024,1093,1128-1143,2309-2334,2389-2412,2488-2499`;
  `LLMPrivateDefines.h:26-32`.
- Live capability probe (TDA, CL-58902052, Python 3.11.8, 65 toolsets):
  `unreal.AssetRegistryDependencyOptions` ✅, `AssetRegistry.get_dependencies` ✅,
  `EditorAssetLibrary.load_asset` ✅, `AssetRegistryHelpers.is_asset_loaded` ✅,
  `SystemLibrary.collect_garbage` ✅; `AssetManager` ❌, `StreamableManager` ❌,
  `StreamableHandle` ❌, `SystemLibrary.get_memory` ❌,
  `EditorAssetLibrary.unload_asset` ❌, `EditorLoadingAndSavingUtils.load_asset` ❌.
- Live LLM probe: `Saved/Logs/TDA.log:3683` (`Cmd: DumpLLM Assets CSV`),
  `:3689` (`Cmd: DumpLLM CSV`), no CSV header rows, no
  `LogInit: LLM enabled` in the session that produced them.
- Artifacts: `Saved/Verification/phase-b/{b0,b3c}-run1.memreport`
  (5,510 per-object StaticMesh rows in b3c, 12,099 `PF_*` texture lines),
  `b0.classes.json`, `b3c.classes.json`, `class-comparison.json`.
- Plugin: `index.js:1476-1667` (`unreal_project_scout`), `lib/audit.js`,
  `profiling/layer2/parse-classes.mjs`; no `memory` action and no
  `unreal_asset_stream` exist yet.

Anything marked "(est.)" in §6 is an estimate, not a measurement.
