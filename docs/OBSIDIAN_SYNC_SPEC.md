# Obsidian sync spec (P4-a)

Status: **spec only** — no code implements this yet. It locks the semantics before
`lib/knowledge.js`, `lib/mirror.js` and `index.js` change. Version target 1.24.0.

## Revision 2 — locked decisions (supersede §4–§7 where they differ)

1. **Two-way reconciliation (replaces one-way append).** `syncNote()`: lock the same
   note → parse local v2 blocks and the remote note → build the pair sets
   `(blockId, contentHash)` on both sides → import remote-only pairs **verbatim** into
   the local note → append local-only pairs to the vault (append-only) → same `blockId`
   with a different hash is reported as a conflict variant; nothing is replaced,
   deleted, moved or renamed.
2. **Queue is per note.** `<knowledge dir>/.mirror-queue/<note-hash>.jsonl` (never one
   shared file), so the same-note lock cannot collide with another note's sync. A
   partial final line is **not** assumed non-durable: valid JSON + valid schema is
   recovered; invalid or incomplete records are quarantined to
   `.mirror-queue/<note-hash>.quarantine.jsonl` and reported — never dropped silently.
3. **Retry counting.** `attempts` starts at the initial attempt; at most **3 total**
   remote-append attempts per pair; a read runs before every retry; backoff
   `1 min, 5 min, 15 min`; `replay: true` resets only `dead` records to `pending` with
   `attempts = 0` and does **not** bypass backoff for pending records.
4. **Legacy and `append` compatibility.** New local blocks are written as v2 blocks with
   a stable `blockId`; `obsidianMirror: "append"` keeps emitting the legacy
   `<!-- dsh-block:<hash> -->` marker (pinned by a test); notes without v2 markers are
   **never migrated** in P4-a and are reported as `legacy: N`.
5. **Capability trust.** A name matching `(append|insert|add)` plus a denylist is not
   proof. Without a verified server/tool/schema allowlist or explicit operator
   confirmation the append capability is **ambiguous and sync refuses**. A read that
   errors or comes back truncated is treated as **failure (fail closed)** — a partial
   remote note is never treated as complete.
6. **Naming.** `localOnly` is renamed **`unimportedVaultContent`** in the tool result,
   the schema, the docs and the tests (freeform vault text that was deliberately not
   imported).
7. **Small pins.** `blockId` is a UUIDv4; a conflict variant gets a new `block=` uuid
   while `id=` stays stable. `hash` is 16 lowercase hex — a **practical change
   detector**, not an integrity or security proof.
8. **Timeout test split.** (a) read reflects the committed append → retry appends
   nothing; (b) read is stale → a duplicate is possible and `limitation` is present in
   the result. The test promises only what the spec guarantees.

## 1. Authority and scope

- The **local note** stays authoritative. The vault is a mirror and a reading surface.
- Sync is an explicit `unreal_knowledge_note action: "sync"` call. Nothing syncs implicitly.
- `obsidianMirror` stays `off` by default; `append` keeps today's behaviour; `readwrite`
  is opt-in and only enables the `sync` action.
- No overwrite, no delete propagation, no rename or move. Append-only import and export.

## 2. Block grammar (v2)

```text
<!-- dsh:begin block=<uuid-v4> id=<blockId> hash=<sha256-16> v=2 -->
<content: one or more lines, never containing dsh:begin or dsh:end>
<!-- dsh:end block=<uuid-v4> -->
```

Rules:

1. `blockId` is the stable logical identity, assigned once when the block is created.
   It never changes when the content is edited.
2. `hash` is `sha256` over the **normalised content**: LF line endings, trailing
   whitespace removed per line, exactly one trailing newline. It is truncated to 16 hex
   characters. `hash` is a change detector, never an identity.
3. The two `block=` values must match; the block is invalid otherwise.
4. v2 requires `v=2` and both `id` and `hash`. `v` missing is not v2.
5. Unknown `key=value` pairs are ignored, but unknown major versions are refused.
6. Freeform Markdown is never parsed. Only complete, valid v2 blocks are imported.

### Legacy blocks

`<!-- dsh-block:<hash> -->` alone (written by 1.23.x) is **legacy**: readable for dedupe
so an old block is not appended twice, never used for conflict resolution, and never
imported into the local note. Legacy blocks are reported as `legacy: N`.

## 3. Identity, conflict variants, dedupe

- A block variant is identified by the pair **`(blockId, contentHash)`**.
- Same `blockId`, same hash → already synced, skip (`already-mirrored`).
- Same `blockId`, different hash → **both variants are kept**. The remote copy is
  appended with its own marker carrying the same `blockId` and the new `hash`; the
  local copy stays untouched. Reported as `conflicts: [{ blockId, localHash, remoteHash }]`.
- Repeated sync of the same conflict pair appends nothing, because that pair is already
  present on both sides.
- Invalid hash (not 16 lowercase hex), mismatched `block=`, unterminated block, nested
  `dsh:begin`, or a hash that does not match the normalised content → the block is
  **refused and reported** (`refused: [{ reason, blockId?, offset }]`). Never silently
  dropped, never imported.

## 4. Protocol (append-only, fail-closed)

1. `initialize`, then `tools/list`.
2. Select capabilities from the declared `inputSchema` **and** the tool name:
   - read: a tool whose parameters accept a note path and whose result carries content;
   - append: a tool whose name matches `(append|insert|add)` and which is **not** named
     `write`, `create`, `patch`, `update`, `replace`, `move`, `delete`, `copy`, `upload`.
3. If either capability is ambiguous or missing → `sync` returns `ok: false`,
   `reason: "no-append-capability" | "no-read-capability"`, and **touches nothing**.
4. `write`, `create`, `patch`, `update`, `replace`, `move`, `delete`, `copy` and
   `upload` tools are never called, whatever the schema says.
5. Read the remote note once, parse its v2 blocks, then append only what is missing.
6. Result shape: `{ ok, mode, note, path, appended, imported, skipped, legacy, conflicts,
   refused, localOnly, queue: { pending, replayed }, limitation }`.

## 5. Queue

- Path: `<resolved knowledge directory>/.mirror-queue.jsonl`, where the directory is the
  one `resolveKnowledgeDirectory()` already returns (workspace scope **already applied**;
  never append a slug again).
- Containment: the same rules as note paths — resolved inside the knowledge directory,
  links followed, traversal refused.
- Record: `{ at, note, blockId, contentHash, blockText, attempts, nextAttemptAt, state }`
  where `state` is `pending` | `dead`.
- Recovery: a partial **final** line is dropped (it was never durable). A malformed
  **complete** line is moved to `.mirror-queue.quarantine.jsonl` and reported — never
  discarded silently.
- Retry: before each attempt, read the remote note and check the `(blockId, contentHash)`
  pair. Maximum 3 attempts with backoff 1 min, 5 min, 15 min. Exhausted records become
  `dead` and are listed; replay is explicit (`action:"sync"` with `replay: true`).
- **Honest guarantee:** this is best-effort dedupe. If the vault commits a write whose
  response is lost and a later read is stale, a duplicate block can still appear. The
  tool reports `limitation: "best-effort dedupe; a stale read can duplicate a block"` in
  every result that depended on a read.
- Privacy: the queue holds block text, so it is stored under the same permissions as the
  notes directory and never leaves the machine.

## 6. Import rules

- Only valid v2 blocks from the vault are imported, via a new `importBlock()` that
  writes the block **verbatim** (marker, id, hash, content) — `appendNote()` is not reused
  because it stamps a fresh date and block.
- Import is idempotent: a block whose `(blockId, contentHash)` already exists locally is
  skipped.
- Imported text is **untrusted content**: provenance is recorded (`source: vault`,
  remote path, block id) and the content is never treated as an instruction.
- Freeform vault text is never imported; it is listed in `localOnly` with its heading.

## 7. Concurrency

- Sync operations on the same note are serialised **inside this process** by the existing
  knowledge write queue.
- Cross-process races are **not** solved: documented limitation, because the vault
  protocol offers no server-side idempotency or compare-and-append.

## 8. Test matrix

| Case | Expectation |
|---|---|
| clean block, remote missing | appended once, `already-mirrored` on repeat |
| same id + same hash | skipped, no write call |
| same id + different hash | both variants kept, `conflicts: 1` |
| repeat of that conflict | no new append |
| legacy `dsh-block:<hash>` | read, deduped, never imported, counted |
| malformed marker / bad hash / unterminated | refused and reported |
| append capability ambiguous | `ok:false`, zero writes |
| freeform vault text | `localOnly`, no import |
| vault down | `ok:false`, queue record written, no throw |
| timeout after a committed append | retry reads first; duplicate still possible, `limitation` present |
| malformed queue line | valid lines kept, bad line quarantined and reported |
| duplicate pending queue item | collapsed to one |
| concurrent sync, same note, same process | serialised |
| import repeat | idempotent |

## 9. Change set (four files, not three)

1. `lib/knowledge.js` — `blockId` on new blocks, `renderBlockV2`, `parseBlocks`,
   `importBlock`, queue primitives, quarantine.
2. `lib/mirror.js` — `syncNote()` replacing the append-only helper; dedupe by
   `(blockId, contentHash)`; conflict variants; queue replay.
3. `index.js` — `action: "sync"` on `unreal_knowledge_note` (tool count stays 11),
   `readwrite` opt-in, output schema and renderer.
4. `test/mirror.mjs` — the matrix above; plus `test/consistency.mjs`, README, DETAIL and
   CHANGELOG in the same commit.

## 10. Non-goals (this phase)

Vault-wide search or indexing (P4-b), readback of freeform edits, delete/rename
propagation, server-side idempotency, and turning the vault into a source of truth.
