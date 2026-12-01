# Memory measurement toolkit

Ready-to-run scripts for answering "what is actually resident, and what does the
Asset Registry merely report as loaded" in a live Unreal project. They are plain
Node scripts with no dependencies — no build step, no native code — and they talk
to the editor only through the Monolith MCP bridge that this plugin already uses.

Every path below is **relative to the Unreal project root**: run the scripts from
there, or pass the absolute paths explicitly. Nothing is written outside
`<project>/Saved/` unless you pass `--out`/`--out-dir` yourself.

## What is here

| Script | What it measures |
| --- | --- |
| `layer2/take-snapshot.mjs` | one asset-registry + OS-memory snapshot of the running editor |
| `layer2/run-sequence.mjs` | the full B0 → B1 → B3a → B3b → B3c → B4 sequence, one process, one pid |
| `layer2/run-traced-sequence.mjs` | the same sequence with `Trace.Bookmark` markers so an Insights trace lines up with it |
| `layer2/join-residency.mjs` | joins the snapshots to a Phase A audit and lists the packages the registry still reports loaded after teardown |
| `layer2/merge-insights.mjs` | joins two Insights "Memory growth by asset" CSV exports to the retained set |
| `layer2/snapshot-lib.mjs` | the probe envelope and the Monolith client the sequence scripts share |
| `parse-memreport.mjs` | `memreport -full` text → JSON |
| `assemble-baseline.mjs` | memreport + OS samples + environment → `MEMORY_BASELINE.json` / `.md` / `LLM.csv` |
| `build-comparison.mjs` | N states → `MEMORY_STATES.json`, `MEMORY_STATS.csv`, `MEMORY_COMPARISON.md` |
| `sample-os.mjs` | 5-second OS working-set / commit samples for one pid |

## Quick start

```powershell
cd <your project root>

# one snapshot (needs the editor running with Monolith on 127.0.0.1:9316)
node "<plugin>/profiling/layer2/take-snapshot.mjs" --id B0 --out Saved/Verification/phase-b/layer2/B0.json

# the whole sequence, one process
node "<plugin>/profiling/layer2/run-sequence.mjs" --out-dir Saved/Verification/phase-b/layer2 --teardown stop

# join it to the audit rows you already have
node "<plugin>/profiling/layer2/join-residency.mjs" --snapshots-dir Saved/Verification/phase-b/layer2 --audit Saved/Verification/ASSET_MEMORY_AUDIT_FULL.json --out-dir Saved/Verification/phase-b/layer2

# a memreport into JSON
node "<plugin>/profiling/parse-memreport.mjs" Saved/Profiling/MemReports/<run>/<file>.memreport
```

`<plugin>` is the directory this file lives in one level above, e.g.
`node_modules/dsh-unreal-python-api/profiling/…`.

## What the numbers mean (and do not mean)

- `WorkingSetSize` is the resident set; `PagefileUsage` (`privateCommitMB`) is
  Windows private bytes / commit charge. They are different counters and commit can
  exceed the working set.
- The Asset Registry reporting a package as loaded is **residency evidence**, not
  proof that its bytes are still allocated. Disappearing from the registry is not
  a GPU free.
- `diskBytes` is file size, never memory. A soft reference is never a licence to
  unload.
- Insights memory traces are the only source here for allocation lifecycle, and
  this Unreal Insights build exposes no CLI analysis switch, so the Growth /
  Memory Leaks / Decline queries are run in the GUI and the CSVs are merged by
  `merge-insights.mjs`.

## Verified receipts from a real run

The scripts were validated against one UE 5.8.4 (CL 58902052) project on Windows:

- sequence `HopDistrictTest`: 90,197 packages per snapshot, loaded 4,046 → 4,543,
  working set 15,571.7 → 16,075.4 MB, private commit 20,609.4 → 21,500.5 MB;
- join: **497 packages still reported loaded after teardown**, 0 gone, +503.7 MB
  working set and +891.1 MB commit versus the floor, 100 % audit match;
- `merge-insights.mjs --sample`: 4 rows joined, retained growth summed, 0 unparsed.

Those numbers belong to that project; the scripts ship without them.
