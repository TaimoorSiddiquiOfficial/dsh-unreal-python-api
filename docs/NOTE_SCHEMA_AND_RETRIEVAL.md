# Note schema and retrieval rules for Unreal project knowledge

Status: **design only** — nothing here is implemented. Sampled against
`dsh-unreal-python-api` **1.23.3** on 2026-12-01.

Read with `docs/OBSIDIAN_INTEGRATION_PLAN.md` (transport, whether the vault is
reachable at all) and `docs/VAULT_MEMORY_SYNC_PLAN.md` (block authority,
idempotency, why `readwrite` is gated). This document answers a different
question than both of those: **what a note should contain, what it should be
called, and what the agent is allowed to read in one turn.**

---

## 0. What the code actually allows today

Six facts decide the whole design. All are receipts, not intentions.

1. **The model never sees more than 2 000 characters of a note.** `readNote`
   returns up to `MAX_NOTE_BYTES = 1_000_000` (`lib/knowledge.js:102,188-206`),
   but `output.render` — which DSH defines as the model-facing content
   (`docs/user/develop/basic/tool.md:36` in the DSH install) — does
   `value.content.slice(0, 2000)` (`index.js:1698`). So a 40 KB note and a 2 KB
   note look identical to the agent past character 2 000, and the cut is
   **silent**: `truncated` is only true above 1 MB (`lib/knowledge.js:200`).
2. **The slice is the head, not the tail.** Append-only means the *oldest*
   blocks are the visible ones. Every note therefore degrades toward its least
   current facts.
3. **There is no list and no search.** `action` is `append | read | test`
   (`index.js:1674`), `read` needs an exact name (`index.js:1768-1771`). A name
   the agent cannot compute does not exist.
4. **Blocks carry tags only inside an HTML comment** — `noteBlock` renders
   `<!-- tags: … | source: … | recorded: <ISO> -->` (`lib/knowledge.js:132-150`).
   That text is searchable as text, but it is not Obsidian frontmatter, so it
   creates no Obsidian tag, no tag-pane entry, and no backlink. Append-only also
   rules out frontmatter after the first block, because nobody may rewrite the
   head of the file.
5. **The folder is path-derived and move-fragile.** `workspaceSlug` is
   `<readable>-<fnv1a-32>` over the normalised workspace path
   (`lib/scope.js:50-67`), and on Windows the path is lowercased first
   (`lib/scope.js:91`). Rename the checkout, move it to another drive, or open
   the same project from another root, and the notes folder changes name.
   Nothing migrates; nothing warns.
6. **The vault mirror is not trustworthy yet.** `index.js:1757` calls
   `mirrorNote(...)`, and no `./lib/mirror.js` import exists anywhere in
   `index.js` (grep for the import finds zero lines; the identifier appears
   once). With `obsidianMirror: 'append'` the local append succeeds and the tool
   call dies on `ReferenceError`. `VAULT_MEMORY_SYNC_PLAN.md:48-56` documents
   this as D1; the independent grep here confirms it.

**Consequence.** The schema below must work with *names the agent can compute*
and *notes small enough that 2 000 characters is enough*. Anything that assumes
discovery, or that assumes a full read, is fantasy until §6's P1/P2 land.

---

## 1. What a useful note is — ranked by value per token

A note earns its place only if it changes what the next agent does. Ranked:

| Rank | Kind | Why it is worth the tokens | Typical failure if missing |
|---|---|---|---|
| 1 | **Gotcha / trap** | A documented-looking API that behaves differently, a save that silently drops a field, a tool that answers "not running" when it means "not installed". Not in any doc, expensive to rediscover, cheap to state. | The same hour-long dead end is re-run every session. |
| 2 | **Invariant / prohibition** | "There is one authority for X; never add a second." Prevents a whole class of wrong work, not one bug. | A competing subsystem gets built and later thrown away. |
| 3 | **Decision + the rejected alternative** | The "because" is load-bearing. Without it the next agent re-opens a settled question, or reverses it by accident. | Churn: the same choice is debated three times. |
| 4 | **Verified capability, version-pinned** | "`unreal.AssetManager` does not exist in Python on 5.8" — a negative fact with a probe behind it. | A plan is designed on an API that is not there. |
| 5 | **Project fact** | Which module owns what, which map is the demo, which plugin is inert. Stable, cheap, orienting. | Re-reading the same `.uproject` and `Build.cs` every session. |
| 6 | **Procedure that worked** | Exact command sequence + version + result, when it is not obvious and not in the README. | Guesswork at the CLI. |
| 7 | **Open question / unanswered thread** | Explicit debt. Prevents "no note" from being read as "settled". | Silent scope loss. |

What is **not** a note, in this order of harm:

- A session narrative ("today I looked at X, then Y"). It is history, it rots,
  and it is the single biggest source of vault bloat.
- A restatement of documentation or of the code. The source is authoritative and
  cheaper to read than the note.
- A measurement without a date ("project has 1 386 assets"). It becomes a lie the
  moment the editor closes.
- A guess recorded in the same voice as a verified fact. The user's evidence rule
  requires `GUESS`/`UNVERIFIED` markers; a guess that loses its marker is worse
  than no note.
- Prose edited in place. `AGENT_SESSION_MEMORY.md`-style living documents do not
  belong in an append-only store; `VAULT_MEMORY_SYNC_PLAN.md:396-412` reaches the
  same conclusion from the sync side.

---

## 2. The note schema

### 2.1 Kind vocabulary (closed list)

`gotcha` · `decision` · `invariant` · `capability` · `project` · `procedure` ·
`question`

Seven values, no synonyms, no per-project kinds. A vocabulary that can grow
freely stops being a vocabulary within a month; the §6 P3 lint rejects anything
outside this list.

### 2.2 Name grammar

```
<kind>-<subject>              gotcha-asset-registry
<kind>-<YYYY-MM>              gotcha-2026-12          (fallback / archive)
```

Rules:

- **Flat.** No `/` in a name. `resolveNotePath` would allow `a/b`
  (`lib/knowledge.js:119-123`), but the tool description says "without a path"
  (`index.js:1675`), the mirror concatenates the name unmodified
  (`VAULT_MEMORY_SYNC_PLAN.md:89-96`, D4), and the remote append tool may not
  create folders. Flat names keep the two writers in agreement.
- **Lowercase kebab, `[a-z0-9-]`, ≤ 48 chars.** Windows comparision folds case
  (`lib/scope.js:91`); a mixed-case name is one file on Windows and two on
  Linux, and Obsidian will disagree with the plugin about which one it is.
- **Kind first.** Sorting a folder sorts by kind, and the tag/kind is visible in
  the Obsidian sidebar without opening anything.
- **Subject = the thing you would search for**, 1–4 words, taken from the
  system's own vocabulary (symbol, class, subsystem, asset path root), not from
  the phrasing of the conversation.
- **No workspace name in the name.** The folder is already per-workspace
  (`lib/knowledge.js:69-79`); a `tda-` prefix breaks the moment
  `workspaceScopedStorage` is off or the vault is shared.
- **No date in a subject note.** Dates in names make the third write ambiguous
  and defeat re-reading the same note.

**Which of the two forms to use** (the only judgement the writer needs):

> Write to `gotcha-<subject>` if you have read it this session and it is under
> ~1 600 characters. Otherwise write to `gotcha-<YYYY-MM>`.

That single rule keeps the subject note fully readable in one call, keeps the
archive name computable from the clock, and needs no suffix arithmetic
(`…-2`, `…-3`) that the agent could not enumerate today.

**Promotion** (optional, later): when a shard block keeps being re-read, the
writer may append a `- See [[gotcha-<subject>]]`-style pointer block to the
shard. It is an append, so it is legal; it is also not required.

### 2.3 Block anatomy

Exactly what `noteBlock` will render around the body, with the field budget:

```
## <kind>: <claim, ≤ 90 chars>

- **Claim**: <one falsifiable sentence, ≤ 140 chars>
- **Evidence**: <file:line | symbol@version | command → result> (as of YYYY-MM-DD)
- **Use**: <the next action this changes, ≤ 100 chars>

<!-- tags: unreal, <kind>, <subsystem>, <verified|guess> | source: <origin> | recorded: <ISO> -->
```

- **Claim** is the sentence a reader can disagree with. "Asset registry
  dependencies are on-disk only" is a claim; "notes on asset registry" is a
  topic.
- **Evidence** is the receipt: `lib/scope.js:50-67`, or
  `unreal.AssetRegistry.get_dependencies @5.8 CL-58902052`, or the command and
  its result line. No receipt, no note — that is the same rule the repository
  already applies to completion claims.
- **Use** is what makes it knowledge rather than trivia: the action it changes.
- Three fields and no prose is deliberate. Four lines is roughly 480 characters
  with the comment, so a 1 600-character subject note holds **3–4 blocks** and
  stays inside the §0.1 render window. A note that outgrows that is a note that
  has stopped being readable.

**Worked example** (a real shape, TDA-flavoured):

```
## gotcha: asset registry dependencies are on-disk only

- **Claim**: get_dependencies reports edges recorded on disk; a reference created at runtime never appears.
- **Evidence**: unreal.AssetRegistry.get_dependencies docstring, probed in editor 5.8 CL-58902052 (as of 2026-12-01)
- **Use**: never cite it as "who holds this asset in memory"; pair every dependency row with is_asset_loaded.

<!-- tags: unreal, gotcha, assetregistry, verified | source: ASSET_MEMORY_DESIGN.md:27 | recorded: 2026-12-01T18:22:41.512Z -->
```

**Anti-example** — the pile, and it is what today's own test does
(`test/smoke.mjs:1095-1097` appends to a note literally named `learnings`):

```
## 2026-12-01
Ran the probe, found 17 576 attributes, looked at sockets, also fixed the
launcher thing, and the editor crashed twice. TODO: check later.
```

Four facts, zero receipts, no claim, unfalsifiable, and past ~4 blocks the
newest line is invisible to every future read. Everything in §1's "not a note"
list appears here at once.

### 2.4 Tag vocabulary

Fixed, coarse, lowercase, kebab. Four slots per block:

| Slot | Values | Purpose |
|---|---|---|
| domain | `unreal` (and later `obsidian`, `dsh`) | Which product the note is about. |
| kind | one of §2.1 | Mirrors the name, so a block moved between notes keeps its type. |
| subsystem | `assetregistry`, `garbage-collection`, `slate`, `gas`, `save`, `pcg`, `mcp`, … | Open list, but reuse before inventing. |
| status | `verified` \| `guess` | The evidence rule as metadata. `guess` blocks are not mirrored (§5). |

Never tag with a project, a machine, or a date. Those live in the folder, the
`source`, and `recorded:`. Tags survive workspaces only if they mean the same
thing in every workspace.

Note the limitation honestly: these tags are a comment, not frontmatter
(§0.4). They are greppable and searchable as text; they do not appear in
Obsidian's tag pane. If the user wants the tag pane, that is a *different*
channel (frontmatter at note creation) and it costs the append-only guarantee
for later blocks — do not half-do it.

### 2.5 Source grammar

`source` is one line, shape `<origin>/<subject>`:

- `TDA/Source/TerritoryFramework/Private/TerritoryVolume.cpp:412`
- `TDA/Docs/AGENT_SESSION_MEMORY.md#2026-10-18`
- `editor:unreal_runtime_capabilities`
- `plugin:lib/scope.js:50-67`

Absolute paths, `%LOCALAPPDATA%`, usernames and drive letters never appear here
(§5). A source that cannot be re-checked from *any* checkout is not a source.

### 2.6 Caps, duplicates, superseding

- **Block cap**: ~480 characters (§2.3). A longer body is two facts.
- **Note cap**: 1 600 characters for a subject note; the shard is the overflow.
- **Duplicates**: there is no local idempotency key yet
  (`VAULT_MEMORY_SYNC_PLAN.md:178-201`, R2). The cheap defence is procedural:
  retrieval-before-write (§4) means the writer has just read the note it is
  about to append to, so it can skip a block whose Claim already exists.
- **Superseding**: append a new block and say so in the Use line —
  `Use: replaces the 2026-11-03 claim about …`. Never delete or rewrite. The
  retrieval rule (§4 R7) is "the newest block about a subject wins, and the
  older one is reported as superseded, not silently ignored".

---

## 3. Where notes live, and what survives a workspace change

```
<knowledgeDir>/<workspaceSlug>/<kind>-<subject>.md
```

| Event | What happens today | What the schema must do about it |
|---|---|---|
| Checkout renamed / moved to another drive | `workspaceSlug` changes (`lib/scope.js:50-67`), the folder is orphaned, reads return "no note" | Never put the slug or the project name in a note *name*; on an empty folder whose siblings share the readable prefix, report `notes-moved-hint` instead of pretending nothing was known (§6 P3) |
| `workspaceScopedStorage: false` | One flat folder for every project | Names must stay project-agnostic; `source` carries the project, tags never do |
| Two checkouts both named `TDA` | Distinct digests, distinct folders | Nothing — this is the one case the slug already solves |
| Vault configured | Notes mirrored per `obsidianVaultPath` + slug | Retrieval stays local-first; the vault is a copy, never the read path |
| Vault absent | Local folder only | Same behaviour; no note is ever "remote-only" for the agent |

The governing sentence: **the folder is a cache of the workspace path; the note
name and the block metadata are the durable identity.**

---

## 4. Retrieval rules, ranked

Ranked by risk removed per token spent. R1–R7 are rules the agent can follow
today with the shipped tool; R8–R9 need §6.

| # | Rule | Budget | Failure it prevents |
|---|---|---|---|
| **R1** | **Notes are read just-in-time, not at session start.** Read only when the turn hits a decision a note could already have settled: does this symbol exist, who owns this state, why is this a soft reference, has this trap been hit. | 0 tokens when irrelevant | Every session paying 1–3 KB of context to re-learn nothing |
| **R2** | **At most one read per turn; two only if the first returned nothing relevant.** Never a third. | ≤ 500 tokens (2 000-char render cap) | The context flood the question asks about |
| **R3** | **Read the computable name first**: `<kind>-<subject>` for a subject named in the request (asset path, class, subsystem), else nothing. No guessing, no "let me check what notes exist". | 1 read | Wasted calls and invented names |
| **R4** | **Then the current-month shard** (`<kind>-<YYYY-MM>`), and the previous month only if the current one was empty or contradicted. | ≤ 2 reads | The archive being unreachable while its name is trivial |
| **R5** | **A note is a hypothesis with a receipt, never evidence.** Before it changes an answer, re-check the receipt against source or the live editor. Source and a live probe outrank every note. | 1 cheap re-check | A stale note silently overriding what the code says |
| **R6** | **Staleness is labelled, not hidden**: `as of` older than 30 days, or a different engine build than `unreal_engine_detect` reports → say `STALE (as of …, engine …)` in the answer before using it. | 0 | A 5.4-era fact presented as a 5.8 fact |
| **R7** | **Newest block wins**; when two blocks disagree, use the later one and report the earlier as superseded. | 0 | Two contradictory claims quoted as one |
| **R8** | **(needs P1)** Read by `tail`/`blocks`, not wholesale: the last ≤ 5 blocks, and make the tool print `showing last 5 of 23 blocks` so a truncation is never silent. | ≤ 500 tokens, always current | §0.1: the newest facts being invisible on any note > 2 KB |
| **R9** | **(needs P2)** If R3/R4 miss, `search` scoped to the workspace folder with `limit ≤ 5` and ≤ 120-char snippets, then one targeted read of the best hit. Never "read every note to find the right one". | ≤ 300 tokens + 1 read | The list-everything failure mode |

Deliberately **not** rules: embeddings, a background indexer, a watcher, a
ranking model. There is no daemon in this plugin by design
(`OBSIDIAN_INTEGRATION_PLAN.md:124`), and a 40-note project does not need a
vector store — it needs a name it can compute and a 500-token cap.

**The per-turn budget, in one line:** ≤ 1 200 characters (~300 tokens) of note
text on a normal turn, ≤ 2 400 on a turn where knowledge is the subject, zero on
turns with no Unreal decision in them. If a turn needs more than that, the notes
are badly shaped — that is a signal to fix the schema, not to read more.

**Where the retrieval rules live.** Two places, and both are cheap:

1. A `START-HERE` note per workspace (~500 characters) that states R1–R7 in the
   imperative. Cost: one read per session, once, and it is the only note whose
   name the agent can assume without thinking.
2. Two clauses in the plugin's prompt section (`index.js:1776-1784`): "notes are
   append-only evidence — read at most one per turn, and never quote one without
   its receipt". ~40 tokens per turn, fixed, and it is what stops the model from
   treating a convenient note as authority.

---

## 5. The vault: what is mirrored, what never is

The vault is a *human* surface (phone, second machine, Obsidian search) and a
*copy*. It is never the agent's authority while the local folder is reachable.
Ranking matters here because the mirror is currently broken (§0.6): nothing
should be made to depend on it.

### Never mirrored — hard vetoes

1. **Secrets.** `obsidianApiKey`, any token, cookie, auth header, connection
   string, `.env` content. Errors are scrubbed; note bodies are not. There is no
   `test/private-strings.mjs` in 1.23.3 (the vault plan cites one at §9), so
   nothing enforces this today except discipline.
2. **Machine-local paths and identities.** Drive letters, `%LOCALAPPDATA%`,
   `C:\Users\<name>`, `Saved/Logs/...` paths, hostnames. They are meaningless on
   the other machine and they leak the machine's layout into a synced vault.
3. **Derived measurements.** Asset counts, memory figures, scene stats, index
   health. They are true `as of` one editor session; mirroring them turns the
   vault into a source of confident falsehood. Mirror the *decision* the
   measurement produced, keep the number local.
4. **`guess` / `UNVERIFIED` blocks.** Promote to `verified` (with a receipt)
   first, then mirror. A guess that survives in a synced vault without its
   marker is the worst artefact this system can produce.
5. **Licensed vendor source.** Narrative Pro excerpts, decompiled or copied
   fragments. `AGENTS.md` §11 forbids bundling licensed vendor source; a synced
   vault is a bundle.
6. **Raw payloads.** Log tails, Blueprint dumps, CSV dumps, crash dumps,
   screenshots-as-base64, more than ~12 lines of command output. Keep the one
   receipt line.
7. **Sync machinery.** `.mirror-queue.jsonl`, ledger, tombstones, note IDs.
   Never converted into `.md`, never described in a note beyond "the queue is
   drained by `action: sync`".
8. **Non-Unreal workspace content** when `workspaceScopedStorage` is off — in
   flat mode every project shares one folder, so anything personal is one
   misfiled append away from a synced vault.

### Always mirrored (once the mirror works)

`decision`, `invariant`, `gotcha`, `capability` blocks that are `verified` and
carry a receipt — they are exactly what the human wants to read in Obsidian, and
exactly what a second machine cannot rediscover cheaply.

### The gate

Nothing is mirrored until §6 R1's fixes (import, marker in payload, `.md` on the
remote name) and Gate A tests are green. Until then `obsidianMirror` stays
`off`, and this schema is local-only — which costs the agent nothing, because
the agent never reads from the vault anyway.

---

## 6. The minimum code that makes the schema real

Ranked. Every item is small, and every item has a test that fails today.

### P0 — no code (this week)

- Publish §2 + §4 in `docs/DETAIL.md`'s knowledge section
  (`docs/DETAIL.md:215-233`), one screen, linking here.
- Two clauses in the prompt section (`index.js:1776-1784`): append-only
  evidence; at most one read per turn; never quote without the receipt.
- Write the `START-HERE` protocol note into the current workspace folder.
- Stop the pile pattern in the test: `test/smoke.mjs:1095-1097` should append to
  `gotcha-editor-probe`, not `learnings`, so the shipped example stops teaching
  the wrong shape.

### P1 — make truncation honest (highest value per line, ~1 day)

1. `index.js:1697-1712`: when `value.bytes > 2000`, render
   `showing first 2000 of N bytes — use blocks/tail`. Silent truncation is the
   defect; a visible one is merely a limitation.
2. `lib/knowledge.js:188-206`: `readNote({ tailBlocks })` returns the last N
   blocks, `blocks` (total), and `bytes`. `index.js` `read` accepts
   `blocks` / `tail`.
3. Test: a 5-block note, `tail: 2` → blocks 4–5, `blocks: 5`, and the render
   says so. Plus: a 3 KB note read wholesale reports the truncation.

### P2 — discovery without flooding (~1–2 days)

4. `action: 'index'`: `##` headings + kind + `recorded` + `source` for one note,
   ≤ 40 lines, own 4 000-char render cap. This is the cheapest possible
   "what is in here" and it fits the §0.1 window by construction.
5. `action: 'search'`: substring + tag filter across the workspace folder,
   `limit ≤ 10`, ≤ 120-char snippets around the hit, file+line. No ranking
   model, no index file, no watcher.
6. Tests: search finds a tag inside the HTML comment; a 60-note folder answers
   in < 200 ms; snippets never exceed the cap; `limit` is honoured.

### P3 — enforcement, so the vocabulary cannot rot (~1–2 days)

7. `kind` parameter → heading `<YYYY-MM-DD> <kind>: <claim>`; reject a value
   outside §2.1. Without this the heading is a date and the kind lives only in
   a comment, so Obsidian's outline view shows nothing useful.
8. Name validation `^[a-z0-9][a-z0-9-]{0,63}$`, flat. This also closes the
   current contradiction between `index.js:1675` ("without a path") and
   `lib/knowledge.js:119-123` (nested paths are accepted).
9. Extend `action: 'test'` to a **lint**: per note, report `oversize`,
   `too-many-blocks`, `unknown-kind`, `unknown-tag`, `missing-receipt`
   (no `Evidence:` line), `mixed-case-name`. Read-only, no writes, useful
   before the first mirror is ever enabled.
10. Move detection: when the workspace folder is absent but a sibling folder
    shares the readable prefix, say `notes-moved-hint: <path>` in the append
    result (§3).

### Not on this roadmap

Embeddings, a vault-wide index, a daemon, background re-indexing, automatic
note rewriting/pruning, and frontmatter migration. Each one breaks the
append-only guarantee or the no-watcher rule, and none of them is needed for a
project that fits in a few dozen small notes.

---

## 7. What would falsify this design

- **If `read` were uncapped**, R2's 500-token budget and the 1 600-character note
  cap would be arbitrary rather than forced, and "one big note per topic" would
  be defensible. The whole §2.3 sizing argument collapses. Check: the render
  slice at `index.js:1698`.
- **If the user actually wants narrative session memory in the vault** (the
  `AGENT_SESSION_MEMORY.md` pattern), this schema is the wrong product: that
  file is prose edited in place, and an append-only store cannot hold it without
  either duplicating it or dropping edits (`VAULT_MEMORY_SYNC_PLAN.md:396-412`).
  The honest answer there is one writer plus a read-only mirror, not a schema.
- **If `knowledgeDir` is already inside the vault** (`VAULT_MEMORY_SYNC_PLAN.md:12-31`),
  the whole mirror debate is moot and only the retrieval rules matter — but the
  schema is unchanged, because the constraints come from the render cap, not
  from the transport.
- **If the agent is never actually asked to recall anything** — i.e. users open
  a fresh session per task and never refer to past work — then note *writing* is
  the only useful half, the archive can be dumb, and R1–R7 should be deleted
  rather than implemented.
- **If a future DSH version passes structured output to the model as well as the
  rendered text**, the 2 000-char cap stops being the binding constraint and the
  sizing must be re-derived. Verify before relying on it.

## 8. Open questions

1. Is the vault on the same disk (then `knowledgeDir` inside it, no mirror) or a
   second machine (then the mirror is transport)? This decides §5's gate's
   urgency, not the schema.
2. Does the Obsidian server's append tool create missing folders? Nested names
   stay banned until the answer is "yes" (one live probe).
3. Does the user want the Obsidian tag pane? If yes, frontmatter at note creation
   is required and it constrains the *first* block only — worth deciding before
   any note is written.
4. Is a 30-day staleness window right for this project's pace, or should it key
   off the engine build only? A busy week can outdate a fact that a quiet month
   would not.
