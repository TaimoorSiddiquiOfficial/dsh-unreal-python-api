# Unreal Python API context — detail

This plugin gives an agent the documented Unreal Engine Python API while it works,
without the agent guessing at Unreal symbols or fetching whole documentation pages.

## Where the data comes from

Epic publishes the Unreal Python API as Sphinx documentation at
<https://dev.epicgames.com/documentation/en-us/unreal-engine/python-api/>.
Next to those pages Sphinx publishes `objects.inv`, an inventory of every
documented symbol:

| Fact | Value at the time of writing |
| --- | --- |
| Inventory URL | `<docBaseUrl>/objects.inv` |
| Size | ~612 KB, zlib-compressed |
| Documented version | Unreal Python 5.8 |
| Symbols | 66,849 |
| Kinds | 17,896 methods, 17,099 properties, 11,678 doc pages, 11,675 classes, 8,441 attributes, 50 functions, 10 labels |

The inventory is downloaded once, cached on disk, and parsed in memory. Every
row the tools return comes from that file, and a symbol that is not in it is
reported as unresolved rather than being invented. Signature, description,
parameters, and return value come from the documentation page that carries the
symbol.

## Tools

**`unreal_python_tools_list`** — lists the API surface. Without `parent` it
reports the symbol total and the per-kind counts. With `parent` such as
`unreal.EditorAssetLibrary` or `unreal.Actor` it lists that namespace's or
class's direct members, with per-kind counts and the documentation URL of each.
`refresh: true` downloads the inventory again.

**`unreal_python_search`** — finds symbols by name. Ranking is exact name, then
case-insensitive exact, then member name (the text after the last dot) starting
with the query, then any containing name. So `save_asset` reaches
`unreal.EditorAssetLibrary.save_asset` first, and `set_actor` reaches
`unreal.Actor.set_actor_scale3d`. `kind` and `parent` narrow the search.

**`unreal_python_syntax`** — returns the exact syntax of one or more symbols:
signature, summary, parameter rows, return value, and the documentation URL,
deep-linked to the symbol's anchor. A symbol whose page has no anchor for it is
returned with `resolved: false` and a note instead of a guess.

**`unreal_python_tool_builder`** — scaffolds an Unreal Python tool from a
description and a list of API symbols per tool. It emits one of four styles: a
ToolsetRegistry toolset class (`@unreal.uclass()` on `unreal.ToolsetDefinition`,
`@tool_call` static methods with annotated parameters,
docstring, registration and unregistration functions), a plain editor script,
MCP tool descriptors in JSON plus their Python handler module, or a DSH plugin
tool module with a Node test — each plus a test module skeleton. Each requested symbol is verified against the
inventory: verified ones are recorded beside the tool body with their
documentation URL, and unverified ones are reported in `unresolved` and kept out
of the code.

Tool bodies deliberately raise `NotImplementedError`. The builder produces a
grounded starting point, not finished code.

## Configuration

| Key | Default | Meaning |
| --- | --- | --- |
| `docBaseUrl` | Epic's Python API root | Documentation root; `objects.inv` is read relative to it. |
| `cacheDir` | `%LOCALAPPDATA%\dsh-unreal-python-api` | Where the inventory is cached. `$DSH_UNREAL_PYTHON_API_CACHE` overrides it. |
| `refreshHours` | `24` | Re-download the inventory when the cache is older than this. `0` re-downloads every load. |
| `maxResults` | `30` | Default row cap per call; a caller may ask for fewer or more, up to 200. |
| `fetchTimeoutMs` | `30000` | Per-request timeout for the inventory and documentation pages. |
| `promptSection` | `true` | Adds one line to the system prompt naming the tools and the documentation root. |
| `scope` | `anywhere` | `anywhere`, `unreal-project`, or `workspaces`; where the development tier is admitted. |
| `workspaces` | `[]` | Absolute roots admitted by `scope: workspaces`; required by that mode. |
| `exclude` | `[]` | Absolute roots that never get the development tier, in every `scope` mode. Checked before anything else and with no filesystem access. |
| `projectMarkers` | `['.uproject', '.uplugin']` | File names (or `.extension` suffixes) that must sit directly in the workspace folder. Replaces, never extends, the default. |
| `monolithUrl` | `http://127.0.0.1:9316/mcp` | The Monolith MCP endpoint. Only read-only actions are ever sent here. |
| `engines` | `[]` | Engine roots to resolve a project's `EngineAssociation` against, when the launcher manifest does not list that version. A root that cannot be read is reported, never guessed. |
| `knowledgeEnabled` | `true` | Whether `unreal_knowledge_note` may write and read. |
| `workspaceScopedStorage` | `true` | One subfolder per workspace under the notes root and the vault path; off shares one flat folder. |
| `knowledgeDir` | platform data folder | Where notes are written. Pre-filled, so a fresh install needs no configuration. |

### Deleting is durable (1.68.0)

`delete-remote` removes the vault note, then removes what the plugin kept about
it: pre-import snapshots in `.upapi-backups` and ledger entries in
`.upapi-idempotency.json` that name that note. It also writes
`.upapi-deleted-notes.json`. The next `sync` of the same note returns
`note-deleted-remotely` **before** a vault client is created, because a plain
Markdown note has no v2 ids a tombstone could match; without the marker the
next sync would recreate exactly the note the operator removed. `allowRecreate:
true` is the explicit way back: it clears the marker only after a successful
sync, so a failed recreate leaves the refusal in place.

### One settings read and a behavioural docs check (1.69.0)

`unreal_knowledge_note` now reads the settings row once per call with
`liveSettings()`, so the mirror fields and the knowledge switch come from the
same revision. `test/registration.mjs` registers the plugin against a fake Host
and compares the thirteen tools with these tier lines; `test/consistency.mjs`
no longer infers tiers from source text.

### The queue scheduler (1.72.0)

`ensureRetryTimer` only existed for a root a sync had just touched, read its
interval once and stopped once the queue drained. `lib/queue-scheduler.js`
replaces the start path: `watch(root)` retries what is already due, then arms one
interval whose length is read from a getter on every arm, and a fired timer
re-arms exactly once. Scans and retries are isolated — a failing note is logged
and the other roots continue. `unreal_knowledge_note` watches the root on every
call when the retry interval is above zero and the layer is enabled, so a
restarted process retries due blocks on its first knowledge call.

It is not a daemon. There is no cron, no service, and no cross-machine schedule:
a process that never makes a knowledge call never retries, and the timer dies
with the process. That is the honest contract the README states.


### A retry must know the workspace (1.72.2)

The scheduler runs outside the tool call that armed it, so it cannot recompute
the scoped vault path. `armQueueRetries()` now records the path that call used
and `queuedSyncOptions()` hands it to `syncNote`. Without it, a retry targeted
the vault root instead of the workspace folder: the read reported "missing",
the append wrote a new note there, and the waiting record was never confirmed.
`test/queue-scheduler.mjs` checks the option object, and a real pending record was
seeded to prove the drained queue on the running host.

### A replace cannot be compare-and-swap (permanent)

The vault protocol exposes read and write, not a conditional write against an
expected revision. The plugin therefore fences a replace with the revision it
recorded at the last successful sync and re-reads the note immediately before
writing; both checks narrow the window, and neither closes it. A swap needs
server support that no configured Obsidian MCP server offers, so this is
documented as a permanent limitation rather than scheduled work.

### Error taxonomy (1.71.0)

A failure has one of eleven categories, each with a fixed `retryable` answer:
`invalid-request`, `not-found`, `missing-source`, `refused`, `unauthorized`,
`conflict` (not retryable); `timeout`, `aborted`, `transport`, `unavailable`
(retryable); `internal` (not retryable). The tool boundary attaches the category
as `errorCode` and the flag as `retryable` to the thrown error; result objects
keep their message. `classifyError()` maps known codes first (MCP, errno, the
ladder's own refusals) and falls back to a conservative text match; an
unrecognised failure is `internal`, never `retryable`. `loadInventory()` throws
`InventoryUnavailableError` when neither the network nor the cache answered, and
the three documentation tools return `source` plus `stale` so a degraded answer
is visible instead of silent.

### Docs and environment truth (1.70.0)

The release check now pins what the documents promise: thirteen unique
registered tool names, the README's `**13 tools**` line, and the same set in
both tier lines (labels kept for readability only). A suite may skip only when
a `@deepseek-ai/*` package is absent; `test/skip-guard.mjs` proves a broken
relative import or a missing runtime dependency fails. `engines.node` and the CI
matrix follow the Host's `>=24.9.0` floor instead of testing versions the plugin
never runs on.

### The release gate (1.67.0)

A version tag only says what the manifest says; it does not say the commit is
wanted or green. The publish workflow now starts with a `gate` job: the tagged
commit must be an ancestor of `origin/main`, and the `CI` run for that exact
commit must be `completed/success`. Both checks live in
`Scripts/publish-gate.mjs`, which is a plain CLI (`node
Scripts/publish-gate.mjs --sha <sha> --repo <owner/name>`), so the rule is
testable without GitHub and can be run before tagging. A red run wins over a
green one, a running run is polled (900 s default), and a missing run is a
timeout — never a silent publish.

`id-token: write` used to sit at workflow level and was therefore available to
every job. It now belongs to the publish job only; the gate needs `actions:
read` to query the CI run, and the test job keeps `contents: read`. The
version-only "already published" check remains as a race guard, not as the
release gate.

### The published artifact (1.66.0)

The suites run from the repository, where `devDependencies` provide
`@deepseek-ai/schemastery` and `@deepseek-ai/dsh-tools`. A published tarball has
neither the repo's `node_modules` nor (before this release) any declaration that
it needs them, so `npm install` produced a package whose `index.js` failed at
import. The manifest now declares both as peer dependencies, and `files` carries
`Scripts/`, without which the documented `allowlist:drift` command pointed at a
missing file.

`Scripts/verify-packed.mjs` is the check that a repo-only suite cannot be: it
packs the tarball, installs it into an empty consumer, and imports it. The
consumer is built on a path where the Host packages do not already resolve —
this machine has global links under the home directory, and a consumer there
imported successfully with no peer declared, which is exactly how the defect
stayed invisible. `test/` is excluded from the tarball deliberately; the check
asserts that too.

### The secret boundary (1.65.0)

`unreal_python_settings action: "set"` used to return the row exactly as stored,
which meant the Obsidian API key came back in the transcript even though
`action: "show"` masked it. Both responses now pass through
`maskSettingsValue`: the key becomes `***` plus `obsidianApiKeySet: true`.

Changing the endpoint or replacing a stored key is a privileged change. While a
key exists, `set` refuses `obsidianUrl` and `obsidianApiKey` unless the call adds
`confirm: "apply"`; a wrong endpoint would otherwise receive the stored key on
the next request. The URL is also validated at write time — `assertRemoteUrl`
allows `https`, or `http` only for loopback, and a URL carrying `user:pass@` is
refused, because the key belongs in a header, not the URL.

The gateway policy was bypassable in two ways: the `run_python` refusal compared
the action exactly, so `RUN_PYTHON` or a padded string skipped it, and the
`mcpAllowMutations` opt-in returned before the deny ran at all. Both refusals
(`run_python`, `run_console_command`) now normalise the action (trim, lower case)
and run before the opt-in, so enabling mutations opens the allowlist, not
arbitrary console execution. `test/security-guards.mjs` pins both halves, and
the old code fails it (missing exceptions for the padded console command and for
the unconfirmed endpoint change).

### One next step per state (1.34.0)

`status`, `code` and `retryable` say *what* happened; they do not say what to do
next. Every knowledge answer now includes `nextActions`, a short list derived
from the code in `lib/knowledge-status.js`. The list never promises that a retry
is safe — `partial` states already contain durable work — and an unknown code
returns the instruction to read the reason field first.

### The read surface (1.33.0)

The shared `READ_ONLY_ACTIONS` set is deliberately small: it covers the
gameplay tools that existed when the gateway was written. `mesh_query` (241
actions) and `ai_query` (160) therefore failed even for reads. Both tools now
carry their own explicit read-only lists in `lib/monolith.js`
(`READ_ONLY_TOOL_ACTIONS`), checked when a per-tool list exists. A new action is
unreachable until it is added by hand, and `mcpAllowMutations` still admits the
mutations the list excludes — except `editor_query.run_python`, which stays
refused. `test/read-surface.mjs` proves the boundary in both directions.

### Start hints for the Epic server (1.50.0)

Epic's server is not started by every project. `unreal_mcp status` reads the
project's `bAutoStartServer` and `ServerPortNumber` through `epicMcpEndpoint`
and prints an instruction either way: when it is down, the exact
`ModelContextProtocol.StartServer <port>` command and the setting name; when it
is up with auto-start off, the warning that an editor restart will take it away
again. The line is produced by `epicStartHint`, a pure helper tested in
`test/smoke.mjs`, so the message cannot drift from the endpoint logic.

### Why the tools disappear in a plain folder (1.63.0)

Registration is gated, not merely documented. `apply()` builds one activation
condition from `createScopeGate` and gives it to every `ctx.tools.register`
call, so outside an Unreal workspace the plugin contributes no tools at all.
The gate walks up to the first project marker, refuses anything under
`exclude`, and returns false when the workspace directory is unknown; the
answer is cached for ten seconds. `scope: anywhere` with an empty `exclude` is
the only unconditional form.

This was wrong before: the four development tools were gated but the nine
lookup tools were not, so unrelated chats carried them. Presets do not carry a
tool allow/deny list in this Host; only delegated subagents get a restriction,
which is why a preset could not have hidden the plugin.

### The generated Epic read allowlist (1.62.0)

`lib/mcp-policy.js` used to decide an Epic read by a verb regex, which allowed
376 of the registry's tools and silently blocked the rest (and could not be
reviewed). It now imports `EPIC_READ_TOOLS` from
`lib/epic-read-tools.generated.js` and checks `(toolset, leaf)` exactly: the
mutation verb test still runs first, a toolset missing from the map is refused,
and a leaf that is not listed is refused with the regeneration command in the
message.

`Scripts/epic-read-surface.mjs` produces that file from the live registry
(`list_toolsets`, then `describe_toolset`). Its filter is still conservative:
read prefix, no mutation word. Three list lines that were tool names, not
toolsets, are skipped and reported. The script is repository tooling and is not
published in the tarball; run it after an engine or plugin change and review the
diff. Without a running editor it cannot check, so drift stays a process step
(the same limitation as the Monolith catalog check).

### Gateway policy (1.26.0)

`lib/mcp-policy.js` is the one place that decides whether a gateway call may
run. It exists because a generic caller must not become a second, less
restricted route to what the rest of the plugin protects.

- **Monolith**: the call must pass the same `READ_ONLY_TOOL_ACTIONS` per-tool
  sets that `lib/monolith.js` enforces for its own client, and `editor_query`
  must name an action. `editor_query.run_python` is refused before the request
  is sent, even with `mcpAllowMutations` on; Python belongs to
  `unreal_python_execute`, which owns the R0-R4 ladder, confirmation and
  verification.
- **Epic**: the registry publishes no read-only metadata, so the reads are an
  exact `(toolset, tool)` allowlist generated from the running editor
  (`lib/epic-read-tools.generated.js`), checked after a mutation-verb
  pre-filter. An unknown toolset or an unlisted read name is refused; it
  fails closed. This is a name-based allowlist, not a proof of safety.
- **Opt-in**: `mcpAllowMutations` (default false) admits mutations for both
  servers; it is surfaced on the settings card with a risk warning so the
  decision is visible, not hidden in a tool argument.
- **Results**: `assertToolResult` turns `isError: true` into `tool-error` for
  every dispatch and for Epic's `list_toolsets` / `describe_toolset`, so an
  error text can never be parsed as an empty list.
- **Time**: `mcpTimeoutMs` (5000-110000, default 60000) is the transport
  deadline; the tool waits 120 seconds so the deadline is the error the caller
  sees first.

The policy is unit-tested through the fake endpoints in `test/mcp-hub.mjs`
(Python refused with zero requests, Monolith mutation opt-in, Epic mutation
refusal and read allowance, `isError` metadata, slow-call timeout).

#### The read catalog is live maintenance, not a comment (1.58.0)

Until 1.58.0 `lib/monolith-read-actions.js` described 25 namespaces while the
policy admitted nine tools and consulted six action sets — the rest of the file
was unreachable. The wire-up in `lib/monolith.js` now admits every curated
namespace tool, and `Scripts/allowlist-drift.mjs` compares the catalog with the
running editor: dead names fail the check, `--write` removes them and adds clear
read-prefixed, mutation-free names, and curated entries survive a narrower rule.

### Starting Epic's server from the plugin (1.57.0)

The recurring `fetch failed` came from Epic's server not listening after an
editor restart. `unreal_mcp action:"start-epic"` now sends the one fixed command
`ModelContextProtocol.StartServer <port>` through Monolith and polls the endpoint
for up to 8 s. It requires `mcpAllowMutations` (it commands the editor), refuses
when the open project does not match the workspace, and does nothing when the
endpoint already answers. The policy guard admits only that command shape, so
this is not a general console channel.

### A note is replaced, not appended in place (1.56.0)

`appendNote` and a sync import still behave append-only at the *content* level,
but the file operation is a replace: `writeNoteAtomic` writes
`<note>.<pid>.<n>.tmp` next to the note and renames it over the target. A process
crash can therefore leave a temp file (cleaned on the next write attempt by the
caller's retry) but never a note that ends in the middle of a block. Rename
within one directory is atomic on NTFS and on POSIX filesystems.

This is crash consistency, not durability: nothing is `fsync`ed, so a power loss
can still lose the last write. A reader concurrently opening the note sees either
the old file or the new one, never a mix. The queue (`writeQueue`) already used
the same temp + rename shape.

### Deleting a vault note (1.55.0)

A local delete is a tombstone, not a remote delete: sync never removes vault
content. `unreal_knowledge_note action:"delete-remote"` is the one explicit path.
It needs `confirm: true`; without it the answer names the path it would delete and
makes no request. The note name must be a plain name (no separators, no leading
dot), the path is `<scoped vaultPath>/<name>.md`, and the delete tool is the
vault's exact `vault_delete` (or `delete_file`/`delete_note`) when offered; a
`delete|remove|trash` tool with a path parameter is the fallback. A missing note
is reported as `missing`, not as a failure. After a delete (or a missing note) the
blocks recorded in `.upapi-seen.json` for that note become tombstones, so a vault
copy that reappears cannot re-import them, and the seen entry is cleared.

## The editor MCP gateway (1.25.0)

Two editor MCP servers are reached by the plugin itself rather than by profile
rows: Monolith at `http://127.0.0.1:9316/mcp` and Epic's official
ModelContextProtocol server at `http://127.0.0.1:8000/mcp`. DSH registers tools
statically at plugin start, so the gateway is two tools instead of one registered
tool per remote action: `unreal_mcp` (status, list, describe, instructions) and
`unreal_mcp_call` (one call). `lib/mcp-hub.js` owns both clients and shares
`lib/mcp-client.js` with the Obsidian path.

- `status` asks each server for `tools/list` and reports `{server, label, url,
  reachable, tools, note}`; an unreachable editor is reported, never thrown.
- `list` on Monolith returns the namespaced tools with one-line descriptions.
  Epic's server exposes only `list_toolsets`/`describe_toolset`/`call_tool`, so
  its list is parsed from `list_toolsets` text into name+description rows; a row
  starts with a single token and a colon, so wrapped description lines and `- `
  bullets inside a description are not mistaken for toolsets.
- `describe` returns one Monolith `inputSchema`, or forwards `describe_toolset`.
- `call` forwards a Monolith tool unchanged; an Epic call is wrapped as
  `call_tool {toolset_name, tool_name, arguments}` and refuses without a toolset.
  Epic lists a tool as `<toolset>.<tool>`, but `call_tool` resolves the short
  name, so a fully-qualified name is reduced to its last segment.
- A `tools/call` is never replayed after `session-expired`: the editor may have
  run it, so the caller retries deliberately.

`DSH_UNREAL_EPIC_MCP_URL` points the Epic side at another endpoint. Epic's server
is started per editor session with `ModelContextProtocol.StartServer 8000`; the
gateway never starts processes. `ue-mcp` is stdio and intentionally stays outside.

### Scope gate

The tools are listed under two labels for readability. Until 1.63.0 they were
real tiers — the general group registered unconditionally and `scope` gated only
the development group. Since 1.63.0 every tool carries the same condition, and a
scoped or excluded install gates all thirteen; only the default `scope:
anywhere` attaches no condition at all.

General tier: `unreal_python_tools_list`, `unreal_python_search`, `unreal_python_syntax`, `unreal_engine_detect`, `unreal_project_inspect`, `unreal_project_scout`, `unreal_runtime_capabilities`, `unreal_knowledge_note`, `unreal_mcp`.
Development tier: `unreal_python_tool_builder`, `unreal_python_execute`, `unreal_python_settings`, `unreal_mcp_call`.

The development group writes or reverses project state, and `unreal_python_settings`
is gated with it: the switch must not be editable from outside the switch (the
card's form still edits the row). What the labels no longer imply is a difference
in gating — that distinction is gone.

Gating uses the tool runtime's step-time activation condition —
`ctx.tools.register(definition, { when })`, where `when` receives the preparing
agent. The plugin reads the session's committed working directory through the
`workingDirectory` service (`ctx.workingDirectory.get(agent.session)`), so the
decision follows a directory change without restarting anything. Each directory
is checked at most once every ten seconds, and a lookup failure rejects that
step's admission instead of throwing, because a throwing condition fails step
preparation. The default `scope: anywhere` attaches no condition at all, so an unscoped
install behaves as it always did; add `exclude` and every tool becomes conditional
even in that mode.

### Runtime capability

`unreal_runtime_capabilities` answers a question the documentation cannot: does
this symbol exist in the editor that is running *now*. It resolves each requested
symbol by walking attributes on the live `unreal` module, so the report carries the
editor's own error text when a name is absent, and the python version, public
attribute count and registered toolset count as context.

The probe is one fixed script generated by `lib/runtime.js`. Requested symbol names
travel as a JSON literal that Python parses, so no caller text is ever executed.
`editor.run_python` is deliberately absent from the client's read-only allowlist;
`runProbe` is its only caller and it refuses any script that does not start with
the plugin's marker. The script is bounded to 25 symbols, and any surplus is
reported as `skipped`.

Absence is not proof of non-existence. Unreal exposes many submodules lazily, so a
class may be missing until something imports it; the tool's description says this
so the model does not report a false negative.

## Failure behaviour

- Inventory: a failed download falls back to the cached copy and labels the
  source `stale-cache`; with neither network nor cache the tool fails with the
  URL it tried.
- Documentation pages: a fetch failure fails that symbol's syntax lookup. Pages
  are cached in memory (24 most recent) so several symbols from one class page
  cost one request.
- Prose on a page is treated as documentation text only.

### Configuration page

The browser half (`client.js`) registers a page into the Plugins page's
`plugins.bundle.config` slot, keyed by the bundle package name. When the profile
serves this row's settings namespace, the page edits one revision-fenced document
through the shared client `configForms` service: a single `mutate()` call writes
`scope`, `workspaces` and `exclude`, which is why a refused write shows the Host's
refusal instead of silently dropping an edit. When the Host's settings service does
not serve the row, the page renders read-only and says so instead of disappearing.

### Reading the counters (1.22.1)

`unreal_python_settings` with `action: "metrics"` answers from the plugin process:
inventory cache hits and misses, Monolith RPC calls, timeouts and expired
sessions, audit scans/pages/resumes, and execute calls whose expectation did not
verify. The names are a closed vocabulary and the map is capped; anything past the
cap is reported as `overflow` instead of being dropped silently. These are
process-lifetime numbers — a reload starts them again — and they are never
uploaded anywhere.

### Changing the configuration without the GUI

`unreal_python_settings` reads the same settings row the card's form edits and
writes `scope`, `workspaces` and `exclude` through one revision-fenced
`mutate()`. A write that arrives after someone else changed the row reports the
conflict with the revision the profile actually stands at, instead of
overwriting it. `show` reports whether the running profile exposes the row at
all, which is the first thing to check when a form does not appear.

### Executing Python without losing the receipt

`unreal_python_execute` is the development tier's write path. A call declares a
class: R0 read, R1 read and compute, R2 in-memory mutation, R3 saved mutation, R4
destructive. The plugin scans the code and refuses a declaration below what the
code visibly does, so a read claim cannot carry a save; R3 and R4 also need
`confirm: "apply"`, and everything from R2 up needs an `expect` expression.
Success means the code ran **and** the expect returned true — a failing expect is
reported as `NOT verified`, never as success.

The declaration gate reads **both** halves, and the expect half is never handed
to Python for evaluation: the envelope parses it and walks it with a small
interpreter whose whole grammar is literals, the values the code computed,
`and`/`or`/`not`, comparisons, arithmetic, container literals, indexing, the pure
builtins (`len`, `sorted`, `any`, `all`, `bool`, `int`, `float`, `str`,
`isinstance`, `min`, `max`, `sum`) and a short allowlist of read-only Unreal
queries (`unreal.EditorAssetLibrary.does_asset_exist`,
`unreal.EditorAssetLibrary.list_assets`). A callable cannot reach the expect at
all: the evaluator only copies values out of the run, so an alias, a dictionary
of callables, a `getattr`, a subscript and a computed target are refused before
anything is called, and a refusal is reported as `NOT verified`.

The trust boundary is honest: the **code** still runs with the editor Python
environment's full permissions, gated by the R0-R4 declaration, `confirm` and the
post-condition. The verification grammar keeps the *verification stage* from
doing unintended work; it is not a sandbox for the code and must not be
described as one.

### Reading the project index

`unreal_project_scout` exposes the four actions whose parameter shapes were pinned
against a live index (`describe_query`): `type` (`project_query.find_by_type` with
`asset_type`, `module`, `limit`), `search` (`project_query.search`, FTS5, optional
`asset_class`), `references` (`project_query.find_references`, plus a walk this
plugin performs because the index answers one asset at a time) and `stats`
(`project_query.get_stats`). An action is added only after its schema is read from
the running editor — a guessed parameter is worse than a missing action.
Normalisation accepts the shapes the index has used (`assets`, `results`, a bare
array) and reports an unknown shape instead of inventing a count.

`references` walks `depth` 1-3 in one `direction` and keeps a visited set, so a
cycle or a hub asset is never re-expanded. Capacity is enforced atomically:
`addRelationship` inserts a relationship only when both endpoints already exist or
can still be added inside `MAX_GRAPH_NODES` (200) and `MAX_GRAPH_EDGES` (500), so
every returned edge has both endpoints in the returned node set and the walk stops
at the first relationship that would break a cap. One asset with a thousand
references returns a truncated graph of at most those caps.

Provenance: actions `search` and `references` were added on 2026-11-30 after
pinning their schemas against a live index (`describe_query`), and both were
exercised live — `search "Achievement"` returned
`/Game/ProjectContent/Achievements/DA_Achievement_FirstClaim`, and `references`
returned `{depends_on: 0, referenced_by: 0}` for an unreferenced data asset.
`find_by_type` normalisation was corrected in the same pass: the index answers
`package_path`/`asset_name`/`asset_class`, not `path`.

### Remembering what was learned

`unreal_knowledge_note` writes append-only Markdown into `knowledgeDir` — point it
at a folder inside an Obsidian vault and the notes are ordinary files Obsidian
indexes, with no plugin in the middle. It is on by default: `knowledgeEnabled`
defaults to `true` and `knowledgeDir` is pre-filled with the platform data folder
(`%LOCALAPPDATA%\dsh-unreal-python-api\knowledge` on Windows,
`~/Library/Application Support/…` on macOS, `$XDG_DATA_HOME/…` elsewhere), so a
fresh install can write a note without any configuration. Turning the switch off
makes both actions refuse with a clear message instead of silently doing nothing.

The folder is created on the first append, never before. `resolveNotePath` checks
containment twice: the lexical path must stay inside `knowledgeDir`, and the path
after following symlinks/junctions must stay inside it as well, so a link inside
the folder cannot become a way out. A name with `..` or an absolute path is
refused rather than resolved. Existing text is never rewritten or deleted, and
each block carries a heading, a `recorded:` timestamp and an HTML comment with its
tags and source. Resetting the settings restores the defaults, including this
folder.

### A shareable expect (1.13.0)

`expect` is evaluated after the code, in the same run, so it can refer to
variables the code created — that is why the two halves share `_upapi_ns`. The
verification grammar above is applied to that second half only.

### Editor crashes and object lifetime

Three `UnrealEditor` crashes on 2026-11-30 (`Saved/Crashes/UECC-Windows-*`) all run
through Monolith's `run_python` handler; the newest one logged this envelope
completing `{"ok": true, ..., "verify": true}` five seconds before the fault. The
stacks sit in `python311` frames, which is the signature of a Python reference
outliving the object it points at. Two mitigations follow from that without
claiming the cause is proven:

- the envelope clears its namespace in a `finally` before printing, so the
  references it created die on the game thread instead of at a later GC tick;
- `run_python` is called with `clean_globals: false`, because the shared global
  namespace is not this plugin's to clear.

Until a crash is reproduced with and without `unreal_python_execute`, treat the
tool as a possible trigger, keep the code short, and prefer `risk: R0` with an
`expect` so a failing call cannot be mistaken for success.

### What the ladder can and cannot see (1.27.0)

The classifier in `lib/execute.js` is a lexical scan over the code and its
`expect`. Three shapes used to read R0 and now do not:

- **Console commands** (`unreal.SystemLibrary.execute_console_command(...)`) are
  R4. The command is a string argument, so `SaveAll` and `QUIT_EDITOR` look the
  same to the scanner; treating the call as a read was the bug.
- **Dynamic Unreal lookup** — `getattr`/`setattr`/`vars` on `unreal` or on
  `type(unreal.*)`, and `__dict__[...]` — is R4. A name assembled at runtime
  (`"save" + "_asset"`) is not visible to a name scan, so the lookup itself is
  the risk.
- **A mutator without a call parenthesis** — a partial, `__call__`, a
  comprehension or a function held from a type — still carries the name, so
  `save_*`/`import_*`/`move_*`/`copy_*`/`duplicate_*`/`rename_*`/`create_*`
  references are R3 and `delete_*`/`destroy_*` references are R4. The class is
  often higher than the reference needs; that is deliberate.

This is not a sandbox. Python can still build a callable the scan cannot see:
`operator.attrgetter("save" + "_asset")(type(unreal.EditorAssetLibrary))` reads
R0 today. R0 therefore means "the visible code names no mutation", not "this is
safe". The tier (`unreal_python_execute` is development-only), the workspace
scope, and R3/R4 confirmation remain the actual boundary; keep injected or
untrusted instructions away from this tool entirely.

### The read surface is per tool (1.38.0)

`READ_ONLY_ACTIONS` was a flat superset: `assertMonolithCall` checked membership
without asking which tool would receive the action, so `project_query.get_mesh_info`
was admitted and failed later inside the editor. The allowlist is now
`READ_ONLY_TOOL_ACTIONS`, one explicit set per tool:

- `editor_query`, `project_query`, `source_query`, `describe_query` — generated
  from `monolith_discover` against the running catalog and committed as
  `lib/monolith-read-actions.js` (524 actions).
- `mesh_query`, `ai_query` — the hand-written sets, unioned with the generated
  catalog so a narrower generator regex cannot drop a tested capability.
- `monolith_status`, `monolith_discover`, `monolith_guide` — take no action, and
  only an undefined action is admitted.

### The queue is a ledger, not a scheduler (1.37.0)

`unreal_knowledge_note action:"queue"` reports one note's failed mirror records:

- `records[]` — `blockId`, `hash`, `state` (`pending` or dead), `attempts`, `due`,
  `nextAttemptAt`, `lastError`.
- `pending`, `dead`, `quarantined` counts.
- `nextActions` — one step, normally "call sync again".

The contract is deliberately small. `due` is advisory: the plugin starts no
timer, so a pending record is retried when the next `sync` re-reads the local
note and finds the block still missing remotely. A dead record is terminal —
time does not revive it — and stays visible as evidence. Records contain no
block text: the retry payload is rebuilt from the local note, so user content is
not duplicated into a second file.

### Status, dry runs and refused imports (1.32.0)

Every knowledge action answers `status`/`code`/`retryable`. `partial` means a
durable effect happened and something else did not (local append mirrored a
failure; a sync queued a block; a stale remote block was refused). `dryRun`
plans a sync and returns `would.import`/`would.append`/`would.refuse` without
touching the note, the vault or the queue. A remote block is imported only when
its recomputed hash matches its marker; a mismatched block is listed in
`refused` and never reaches the local note. `diagnostics` reports the resolved
directory, writability and remote configuration, with the key reduced to a
boolean.

### Status honesty and live policy (1.31.0)

A project name is reported only when `monolith_status` answered without
`isError`; otherwise `project.name` is null and the note carries the failure.
The Epic endpoint locks only after it has answered, not when its client object
is created, so a dead default port cannot strand discovery. The mutation policy
is a property of the hub, not of the constructor: `setAllowMutations()` is
applied after a settings write, so revocation is immediate. The deadline remains
a construction-time value and needs a reload to change.

### What the envelope proves (1.30.0)

A result line is accepted only when it carries the token generated for that
call. The script prints `UPAPI_EXEC <token> <json>` at the end, so output that
merely looks like a result (including a line printed before the envelope) is
ignored, and a line carrying another call's token is refused. The token lives in
the script's globals, which Python code can read, so this is not a sandbox; it
removes the accidental and naive forgery the old first-line parser accepted.

`executed` and `verified` are separate answers. `executed` says the code ran
without raising. `verified` says an `expect` expression was supplied and
returned True; a successful read with no assertion is executed, never verified.
Provenance uses the same rule: `mode: "verification"` adds to the verification
count only when the result carries that evidence.

### A reply is not evidence (1.29.0)

The sync and the mirror both used to treat a non-error tool reply as a finished
write. A vault can answer success and store nothing, so that reply deleted the
queue record and reported `ok: true` for a block that never landed. Both paths now
read the note back after writing: sync confirms the exact `(blockId, hash)` pair,
the mirror confirms its content-addressed marker. Anything missing returns
`ok: false` with `remote-acceptance-unverified` / `unverified` and keeps the queue
record as the evidence.

The HTTPS-only rule moved from the connection test into `createVaultClient()`, the
one factory sync and mirror use, so a caller cannot skip it; `http://` is accepted
only for localhost. A cleartext endpoint is a `config` refusal before any request.

Queue rows are now terminal where the failure is. A tool refusal is `dead` on the
first attempt, a dead row stays dead, and only retryable transport failures stay
`pending` with an advanced attempt count. Lock map entries are deleted when their
queue drains, so the maps do not grow with every note the process has ever touched.

Limits that remain: the read-back is a second request, not a transaction — a vault
that lies on write can still lie on read; replace mode has no revision-conditional
write; locks are in-process; and the queue is still a ledger with no timer.

### Endpoint discovery and the project the editor has open (1.28.0)

The Epic MCP port is a default, not a promise. Unreal records
`ServerPortNumber` (and `bAutoStartServer`) in
`Saved/Config/<platform>/EditorPerProjectUserSettings.ini`, and some versions
also write the pair to `UserSettings.ini`; `lib/engine.js` reads both, across
`WindowsEditor|Windows|Linux|Mac`, before the first Epic session. A project
that carries neither file yields `null`, and the hub keeps the configured or
default endpoint instead of inventing a port. A configured
`DSH_UNREAL_EPIC_MCP_URL` always wins, and the hub refuses to move the endpoint
after an Epic session exists (`epic-locked`) rather than stranding a live one.

The read happens only while no Epic client exists (once per process, with a
short cooldown), so a failed first attempt is retried on the next call without
locking the endpoint.

`status` also names the project the editor has open (`project_name` from
Monolith) next to the workspace `.uproject`, as `match: true|false|null` plus a
MISMATCH line. A caller can therefore refuse to touch assets when the editor is
on a different project; `null` means one side could not be read, not "match".

Endpoints that carry credentials in their URL are refused before the first
request, and non-http(s) schemes with them; secrets belong in headers.

### Deadlines that match the work (1.27.1)

The Monolith client has a quick-call default (15 s in the plugin) so a detached
editor fails fast. Long envelopes are different: one audit page or one
execution can legitimately take longer. The client already accepted a per-call
`timeoutMs`, but `lib/monolith.js` forwarded only `signal`, so every page died
at the quick default while the tool advertised 90-120 seconds.

Now `rpc()` forwards both, and each caller passes its own budget minus a margin:
the execute tool uses its tool deadline minus 10 s, and the audit action uses
the scout tool deadline minus 10 s. `scanScope` and `checkPaths` also carry the
agent's `signal`, so cancelling `unreal_project_scout` stops the paging instead
of leaving it to finish in the background.

What this does not do: it does not add a whole-scan deadline. Each page has a
deadline, and the tool's own timeout is the overall bound; a resumed audit is
still many separately-deadlined calls.

### The two-agent boundary (1.27.2)

A session logs tool calls from several agents. `lib/provenance.js` turns that
stream into two lanes:

- `verify` — an agent source (`agent` or `agent:<id>`) that is not a reviewer,
  with `mode: "verification"` (or an explicit marker). This is the only lane a
  verification gate may read.
- `review` — reviewers and auditors (`agent:pr-reviewer`, "reviewer",
  "auditor", "critic"), plus any event whose mode is `review`/`audit`.
- `external` — user, external, or unknown sources with a non-inspection mode.

`unreal_python_execute` and `unreal_mcp_call` accept optional `source` and
`mode` fields; every call records a start and an end with the same `callId`.
The tracker folds duplicate end events, merges out-of-order start/end, and
counts a call only after its end arrives.

`createProvenanceTracker().attach(logger)` accepts any object with
`on(name, handler)`/`off` or `removeListener`; it subscribes to
`tool:start`, `tool:end`, `tool_call_start`, `tool_call_end` and `tool_call`.
A plain callback can call `record(event)` directly.

`unreal_python_settings action:"metrics"` returns the summary:

```
provenance (agent-declared, 2 host session(s)): 1 verification, 0 review, 1 external, 0 pending
duplicates folded: 0; evicted: 0
- 2026-12-03T… [verify] unreal_python_execute source=agent mode=verification session=session-a verified
```

Since 1.59.0 every event also carries the Host session id
(`exec.agent.session.id`), and the per-call lines print it. The plugin still
cannot read the agent's role: `source` and `mode` remain declared, so
`declared: true` in the summary is a warning, not a guarantee. What the session
id adds is an anchor — a report can be traced to a Host session, and a call with
no session is shown as `?` instead of being presented as verified identity.

Limits: the lanes are advisory. They do not authorize or block a tool call, and
the plugin does not receive DSH's session event bus — `attach()` is the plug
point for a logger the host exposes. Reviewer identity is a name heuristic.

### Auditing asset references (1.14.0)

`unreal_project_scout` with `action: "audit"` returns, per asset:
`assetPath`, `assetClass`, `hardDependencies`, `softDependencies`,
`referencers`, `fanIn`, `fanOut`, `diskBytes`, `diskFile`, `isLoaded`,
`isRedirector`, `softHardOverlap` and a `source` map naming where each field
came from (the Asset Registry for the graph and the loaded flag, the filesystem
for the bytes).

How it asks: `AssetRegistryDependencyOptions` is a struct with five boolean
fields. An all-false struct returns every reference, so the envelope builds one
struct per question — hard package references, soft package references — and
reconciles them. The management/searchable flags changed nothing in UE 5.8, so
they are not used.

What it does not do: it never calls `load_asset`, never saves or deletes, and
never reports disk bytes as memory. `isLoaded` is the Asset Registry's own
`is_asset_loaded`; a second, independent check would require loading the asset,
which Phase A forbids.

### One enumeration instead of 451 (1.22.0)

The old pager re-read the whole scope on every page: 451 pages over 90,203
registered assets meant 40,681,553 enumerations of path work for 90,197 rows.
The Registry exposes no revision token — a resumed offset would skip or repeat
assets silently — so the only honest order is one this plugin computes itself.

A scan now runs in two modes the same envelope serves:

- `manifest` — enumerate the scope once, sort, de-duplicate, and return the
  package list with a SHA-256 of it.
- `rows` — measure an explicit list of names, in the order given. No enumeration
  happens in this mode at all.

`coverage` reports what was counted rather than what was requested:
`scopePaths`, `registered`, `enumerated` (the whole list), `deduped`,
`discovered`, `measured`, `failed`, `duplicates`, `pages`, `stable`, `complete`,
`truncated`, and `measures.enumerations`. A partial scan sets `complete: false`
and names the reason; it never looks finished.

Checkpoints are keyed by the manifest digest, so a different scope can never
merge into an earlier run: rows are appended to NDJSON first, then the pointer
file is replaced atomically, and a checkpoint whose schema or digest does not
match is refused by name (`coverage.checkpoint.rejected`) instead of trusted.
`baseline` takes an earlier report from inside the project and returns a
`compare` block — added, removed, class changes, dependency shift and disk-byte
delta — with `comparable: false` whenever the two runs measured different scopes.

### A complete scan, not a sample (1.15.0)

A capped sample cannot answer "what does this project depend on". The `audit`
action therefore pages: the envelope sorts and de-duplicates every package under
the scope, reports `discovered`, and returns one page at a time; the Host keeps
asking until `discovered` is consumed. The answer carries `coverage` —
`discovered`, `measured`, `failed`, `pages`, `complete`, `truncated` — and
`complete` is only true when measured plus failed covers every discovered
package, so a partial run says so instead of looking finished.

Three things are explicit rather than assumed. Duplicate package paths are
rejected and counted (`skipped`). A package the registry throws on is listed in
`failed` with its message. Dependency paths under `/Game` that
`EditorAssetLibrary.does_asset_exist` cannot resolve are listed in `unresolved`
and never counted as edges.

The report also derives its fan-in threshold from the measured distribution
(99th percentile unless you pass one) instead of hard-coding a number, lists
self-references separately for review, and labels optimisation candidates as
investigation candidates carrying evidence — never a memory verdict.

### Counted, not guessed (1.17.0)

Four things a capped list cannot answer are now counted inside the envelope, before
any list is shortened for display:

- `hardDependencyCount`, `softDependencyCount` and `softHardOverlapCount` per row,
  so the edge totals and the hard/soft overlap no longer depend on `listed`.
  `overlapSource` records which rows, if any, had to fall back to the lists, and
  `hiddenDependencyCount` is the number of references the display list hid.
- `selfReferenceInDependencies` and `selfReferenceInReferencers` per row, so a
  self-reference hidden by the cap is still counted; each reported entry says
  whether counters or lists produced it.
- `coverage` is a counted chain: `scopePaths` → `registered` (what one page
  returned) → `enumerated` (every page re-reads the scope, which is the cost of
  paging, not a bigger project) → `deduped` → `measured` + `failed`. A page that
  does not report a metric leaves it `null`, and the Markdown prints
  "unknown (not reported by the envelope)" rather than a zero.
- Unknown states never become known ones: `isLoaded: null` counts as
  `notLoadable` (not unloaded), an unreported class counts as `unknownClass` and
  stays out of the class distribution, `nullDependencies`/`nullReferencers` are
  counted separately from empty lists, and every such row is exported in
  `anomalies` with `attributionConfidence` (`counted`, `partial`, `list-derived`,
  `empty`) for the Phase B correlation.

Incomplete scans raise `audit-incomplete` (no progress, or the page budget ran
out) and malformed pages raise `audit-protocol`; neither returns a partial result
that could be mistaken for a finished one.


A Phase A.1 run against one real project (2026-12-01) is the reference: 90,197 discovered, 90,197
measured, 451 pages, `truncated: false`, 0 failed, 0 duplicates, 4,046 loaded and
86,151 unloaded, 256,665,267,438 on-disk bytes, 322,087 hard + 56,744 soft edges
(378,139 combined, 692 in both lists), fanIn p50 1 / p90 4 / p99 33 / max 16,143,
4 redirectors, 6 unresolved dependency paths, 0 self-references. The three named
checks (the `BFL_TerritoryLibraries` self-reference, the derived fan-in
threshold, and where cycle-safety is actually tested) are rendered into the
report from the same rows by `phaseChecks()`, so they cannot drift from the data.

### The Obsidian connection (1.19.0)

The notes folder on disk stays authoritative; a self-hosted Obsidian MCP server is an
optional second copy. Nothing in this release writes to the vault: the connection is
part of `unreal_knowledge_note` as `action: "test"`.

- `obsidianUrl` must be `https` unless the host is localhost. The key is sent as
  `Authorization: Bearer <key>` or raw in `x-api-key`, chosen by
  `obsidianAuthHeader`/`obsidianAuthScheme`.
- The test performs the MCP handshake, calls `tools/list` and maps two capabilities
  from each tool's input schema: an append tool (a path-like and a content-like
  parameter, name matching append/add/create/write/save/insert/update) and a read tool
  (a path-like parameter, name matching read/get/fetch/view/open/show/load). A server
  that renames its tools still works; one that exposes nothing usable is reported as
  `append: none` rather than guessed.
- A `401`/`403` becomes `auth: "rejected"` with the server's own message; a refused
  connection or a timeout becomes `reason: "disconnected"`/`"timeout"` with
  `reachable: false`. The two are never conflated.
- The key is a `role('secret')` setting: the settings service redacts it from values
  and schema defaults, and every error string this plugin produces passes through
  `redact()`, so a server that echoes the key cannot print it.
- The transport is the same `lib/mcp-client.js` client Monolith uses, including the
  rule that a rejected handshake is retried instead of cached.

Live evidence for the shape it targets: `https://notes-api.hoptrendy.io/mcp` answers
HTTP 401 to an unauthenticated call, and the test reports every unauthenticated
server with `auth: "rejected"` rather than pretending it is offline.

### Per-workspace notes (1.21.0)

The notes folder and the Obsidian vault folder are derived per workspace at call
time from the session's working directory: `<basename>-<8 hex digest of the
normalised path>`. The digest is what keeps two checkouts that share a folder name
apart. Nothing is stored per workspace, so there is no registry to keep in sync,
and `unreal_knowledge_note action: "test"` reports the resolved `vaultPath` it
would write to. Existing notes in a flat folder are not moved.

### Counting rules after the 1.21.1 review

Three totals were ambiguous enough to mislead, so they now have one meaning each.

- **Audit pages**: a page can carry measured rows *and* explicit failures. The scan
  advances by both, so a failed asset is attempted once, never requested again, and
  a failure cannot be mistaken for a stall. If the Asset Registry reports a different
  size on a later page, the coverage block records it (`stable: false` plus
  `discoveryDrift { first, later, page }`) and keeps counting against the larger
  total instead of silently replacing it mid-scan.
- **Listing a class**: `total` counts the rows the request asked for, so filtering by
  kind no longer reports the unfiltered number, and `truncated` only says true when
  the filtered set is longer than the page. The per-kind histogram still describes
  every direct member, so nothing is hidden — it is just no longer summed into
  `total`.
- **Notes**: appends into the same note are serialised per path inside the process.
  Two concurrent blocks can no longer read the same tail and interleave their
  separators.

### Two-way sync (1.24.0)

`action: "sync"` reconciles one note with its Obsidian twin. Preconditions, all
enforced: `obsidianMirror: readwrite`; a read capability; and
`obsidianAppendTool` set to the exact name of the tool this vault offers (1.24.6
trusts an exact name and takes the append/replace shape from the tool's own
description; an empty setting auto-detects an append-named tool only). Anything
else returns a refusal reason (`mirror-not-readwrite`,
`no-read-capability`, `capability-unverified`, `remote-read-failed`) rather than
guessing.

The decision is a pure function over both texts: remote-only blocks are imported
verbatim, local-only blocks are appended, equal ids with different text become
`conflicts: [{ blockId, hashes: [local, remote] }]`, and vault text outside a v2
block is reported as `unimportedVaultContent` (counted, never imported). This
version does not migrate old notes: their legacy `dsh-block:` markers are counted
as `legacy` and used only as a dedupe signal.

Pending appends live in one queue per note, `<knowledge dir>/.mirror-queue/`.
A failed write records one row per block; the next sync retries the block and
advances that row's attempt count (1 → 2 → 3), and the next failure marks it
`dead`. There is no background retry timer and no replay action in this version:
retries happen on the next sync, and dead rows are written back as evidence
rather than dropped. Valid partial records are recovered, invalid ones are
quarantined into `<name>.quarantine.jsonl`, and a confirmed pair deletes its
record. The queue is a failure ledger rather than a retry engine: `dueRecords`
and `nextAttemptAt` are advisory, no timer calls them, and a retry happens only
when the operator runs the next sync. The whole read → compare → import →
append sequence runs under the per-note lock shared with `appendNote`, and the
remote read → append pair additionally runs under a per-vault-note lock shared
with the mirror; neither lock is reentrant, so the append helper itself does not
take one again.

### Starting the Epic server honestly (1.61.0)

`action:"start-epic"` first reads both servers' status. If Epic already answers,
it returns `already-up` and sends nothing — no mutation permission is needed for
a read. Only a down endpoint requires `mcpAllowMutations`, and the project
mismatch refusal runs before that check so the operator sees the real reason.
When no project file with a recorded port is found, the status hint says 8000 is
assumed instead of blaming the project settings.

### Draining the queue (1.60.0)

`action:"retry"` is the explicit path: it takes every note whose pending record
is due, syncs it under the usual per-note and per-remote locks, and reports one
row per note (`before`/`after` pending counts, `ok`/`failed`/`missing-source`).
A note that was deleted locally is reported, never recreated; its queue file is
now visible because records carry the note name. The opt-in timer remains, but
nothing depends on it.

`renderBlockV2` also refuses a non-UUID id now: the parser only reads UUID
fences, so any other id produced an unreadable marker.

### The sync write tool (1.24.6)

`obsidianAppendTool` is an exact tool name, and an exact name the vault actually
offers is trusted: `verifyAppendCapability(rows, configured)` accepts it without
asking whether the name looks appendable. The name heuristics run only when the
setting is empty, and then only over tools whose name promises an append
(`append|insert|add`, never `create`) — so an empty setting can auto-detect
`vault_append` but never an overwrite-only tool.

### Note blocks and the first sync (1.24.7)

`unreal_knowledge_note` writes every appended block as a v2 block: a
`<!-- dsh-block:v2 id=<uuid> hash=<content> -->` fence, then the Markdown the user
reads, then the metadata comment. The UUID is created once and does not change
when the text does; `hash` changes with the text. A note written before this
version is plain Markdown with no fence, so sync cannot give its text an identity
and reports zero local blocks — re-append the content (or edit it in) to get
identity; otherwise the note stays local.

The first sync of a note the vault has never seen is a real creation path, not an
error. The live server answers `vault_read` for a missing path with
`isError: true` and `File not found: <path>`; `syncNote` recognises exactly that
message (`isMissingNote`) as an empty remote note and writes the local-only
blocks. Every other read failure stays `remote-read-failed` and writes nothing.

The write *shape* is still decided by the tool's own description, because trusting
a name is not the same as knowing what the tool does with the note:

- `writeMode` returns `append` when the description does not mention an overwrite
  and either the name or the description promises an append; otherwise `replace`.
- An `append` tool is called once per local-only block with that block's marker and
  text.
- A `replace` tool becomes the whole note, so it is called once with the vault's
  existing text plus every local-only block; one call per block would erase the
  blocks written before it.

Live evidence for the classification (2026-12-02, `notes-api.hoptrendy.io`):
`vault_write` ("Create or overwrite a vault file") wrote `BBB` over `AAA` and kept
only `BBB`; `vault_append` ("Append content to the end of a vault file") turned
`BBB` into `BBB\nCCC`. Both names are offered by the same 20-tool server, so the
description is the only reliable signal. The sync result now reports `writer` and
`writeMode` next to `appended`, so a receipt shows which shape ran.

### Locks, mirror selection and replace fencing (1.24.9)

A later pass (1.51.0) put a lock file beside the in-process queue, so a second
host process waits instead of appending twice. 1.52.0 moved a local note's lock
into `<note directory>/.upapi-locks/` so it dies with the project; a remote key
has no local file, so its lock stays in the temp directory. The file is created
with `wx`, a stale file (60 s) is taken over, and a live holder is waited out for
up to 15 s. On every acquisition the lock directory is also swept of `.lock`
files older than an hour, which handles a process that died without releasing.
This is still machine-local: it does not coordinate another machine or the
vault's own clients.

`withNoteLock(target)` in `lib/note-lock.js` is now the one local lock, keyed by
the resolved note path: `appendNote`, `syncNote` and the mirror's remote pair use
it. Sync reads the local note itself inside the lock; the old caller-side read in
`index.js` was a window an append could slip through. `withRemoteLock` keys on
`<url>|<vault path>` and covers the vault read → write pair for both sync and
mirror. Both are in-process serialisers, not distributed locks.

The mirror uses `verifyAppendCapability` with the same rules as sync: an exact
configured name the vault offers is used, a missing name is refused by that name,
an empty setting auto-detects only an append-named tool, and a tool whose
description replaces the note is refused with `replace-not-allowed`. A mirror
never replaces.

Whole-note replace is a separate decision. With `obsidianAllowReplace: false`
(the default) a replace-mode writer is refused with `replace-not-fenced`, because
the vault has no revision-conditional write and an edit made in Obsidian between
the read and the write would be silently lost. With the opt-in, sync re-reads the
remote note immediately before writing and answers `remote-changed` when the text
differs; that is a narrower window, not a compare-and-swap, and the exposed
description says so.

Block canonicalisation now removes only the one `tags:`/`source:`/`recorded:`
comment `renderBlockV2` adds. User HTML comments stay in the hashed text, so
editing one changes the recomputed hash and shows up as a stale block.

### Refused writes, truncation and edited blocks (1.24.8)

A tool refusal arrives as `isError: true` inside a successful MCP result, not as a
JSON-RPC error, so the client never throws for it. Before 1.24.8 sync counted the
block as appended and then deleted its queue row, and mirror answered `ok: true`
for a write the vault had refused. Both now check the result: the sync answer is
`ok: false`, `reason: "append-refused"`, the block is absent from `appended`, and
its queue row is kept. A read that fails (anything other than the documented
`File not found:` answer) stops the operation with `remote-read-failed` before any
write. `test/sync-gate.mjs` and `test/mirror.mjs` lock this down.

A local note bigger than `MAX_NOTE_BYTES` (1 MB) is refused with
`local-note-truncated` before the network call. Otherwise the tail of the note
would look local-only on every sync and be appended again, which grows the vault
note without bound; the tool result reports `truncated: true`.

`parseBlocks` recomputes each block's hash from the Markdown the note actually
holds (`contentHash(heading + text)`) and compares it with the marker. A hand edit
therefore changes the hash: the same id with two hashes is a `conflict`, and the
block carries `stale: true`. The sync result counts them as `staleMarkers`.
Trusting the marker's value would make every edit invisible.

The client's `secrets` list is built from `settings.key`; `settings.apiKey` does
not exist (`obsidianSettings` exposes `key`), so before this version the key was
never redacted from a transport error. Every non-empty secret is still redacted,
however short: a short key must be replaced, not exempted.

### Live settings and exact queue confirmation (1.24.10)

`liveMirrorSettings` promises to read the mirror mode, writer name and replace
opt-in from the settings row the card or `unreal_python_settings` just wrote. It
could not: `SETTINGS_NAMESPACES` was declared inside `apply()`, after the module
level helper, so every call threw `ReferenceError` and the `catch` fell back to
the boot-time copy. The symptom was subtle — sync and append kept using the old
mode after a save, and the 1.24.8 "live" fix silently did nothing. The constant
now lives at module scope, and `test/knowledge-live-settings.mjs` drives the
registered append tool through four row changes (append→off, off→append,
append→readwrite, writer A→B) to keep the fallback from hiding again.

Queue confirmation is by the exact `(blockId, hash)` pair, not the id. Matching
only the id deleted a failed version's record as soon as the vault carried a
newer edit of the same block, which erased the evidence of the version that never
landed. Successful writes from the current run are added to the confirmed set as
they happen, so the pair check does not depend on the pre-write remote text.
`test/sync-gate.mjs` seeds a dead record for an id that already exists remotely
with a different hash and asserts the record survives.
