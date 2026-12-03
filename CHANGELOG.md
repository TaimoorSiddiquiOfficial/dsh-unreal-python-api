## 1.72.9 - 2026-12-04

- Comment-only honesty pass closing the last audit notes. `lib/engine.js`
  `findProjectFile` no longer claims it "walks up like the scope check does"
  (the scope check inspects only the workspace directory since 1.64.0; the walk
  here is discovery, not gating). `lib/mcp-policy.js` `EPIC_START_COMMAND`
  documents that the port range is validated by `startEpic` (`< 10` / `> 65535`
  refused) before the regex runs, so `\d{2,5}` is a shape guard, not the port
  validator.

## 1.72.8 - 2026-12-04

- Ops hygiene. The published tarball no longer ships the CI-only scripts
  (`Scripts/publish-gate.mjs`, `Scripts/verify-packed.mjs`) or the dev-only
  `profiling/` folder; it keeps the two operator-facing catalog scripts
  (`Scripts/allowlist-drift.mjs`, `Scripts/epic-read-surface.mjs`). The committed
  `package-lock.json` root metadata (version, `engines.node`) was stale at 1.48.0
  / `>=20.3` and is now in sync with the manifest. `SECURITY.md` no longer tells
  reporters to email a maintainer that `package.json` does not list; it points at
  the private advisory form.

## 1.72.7 - 2026-12-04

- Settings card/server drift. The card now edits the automatic retry interval
  (`obsidianRetryMinutes`), which was settings-tool only. The settings tool's
  `set` action now range-checks `obsidianTimeoutMs` (1000-60000), matching the
  card's min/max and the `mcpTimeoutMs` check that already existed; a value
  outside the range is refused before it reaches the settings service. The
  `unreal_python_tool_builder` result now declares and renders `stale` (it
  returned the field but the schema dropped it, so a stale-cache scaffold
  looked identical to a fresh one). The card's gateway hint now says Epic calls
  "must match the generated read allowlist" instead of the retired "read verb"
  rule. New `test/settings-validation.mjs`; `test/client.mjs` covers the new
  input and the retry 0→unset mapping.

## 1.72.6 - 2026-12-03

- Privacy/retention pass. The idempotency ledger (`.upapi-idempotency.json`)
  stored the full block text in plaintext to answer a replay; it now stores
  metadata only (path, created, bytes), and a replayed append skips mirroring
  (nothing was appended, and the ledger no longer hands the text back). The
  `seen` snapshot (`.upapi-seen.json`) grew without bound and survived a note
  deletion; it now prunes the oldest notes past 500 and `delete-remote` forgets
  the note's `seen` entry together with its backups, idempotency entries and the
  deletion marker. The queue/quarantine files were verified to carry only block
  ids, hashes, notes and reasons — never note text — so no change was needed
  there. New `test/privacy-retention.mjs` proves all three facts.

## 1.72.5 - 2026-12-03

- Doc/instruction truth pass after the deep audit. The gateway instructions
  told the agent to pass `toolName` when the public tool parameter is `tool`,
  and five files hard-coded "32 namespace tools" / "68 toolsets" / the old Epic
  "read verb" heuristic, all of which drifted from the code (Epic reads are an
  exact `(toolset, tool)` allowlist generated from the running editor since
  1.62.0, and Monolith is one `_query` tool per namespace). `lib/mcp-policy.js`
  header, `lib/mcp-hub.js` header/instructions, the `unreal_mcp` description,
  the `mcpAllowMutations` descriptions, and README/DETAIL now state the actual
  mechanism. The `unreal_mcp_call` and `unreal_python_settings` descriptions now
  name the `metrics` action and the `forgetTombstones` sync parameter, the
  search ranking description lists all four tiers, and the README gateway
  section was rebuilt from a garbled merge. No behaviour changed.

## 1.72.4 - 2026-12-03

- A lost Monolith session wedged every editor tool until a process restart. The
  Monolith client called the shared transport's raw `rpc()` for `tools/call`,
  which throws `session-invalid` on a lost stateful session but never drops the
  cached handshake, so the next call re-used the stale session id forever. The
  client now forgets the session and reports a recoverable `session-expired`
  (never replaying a tool call that may already have run), and `session-invalid`
  is classified as a retryable `transport` error instead of a dead `internal`.
  `test/monolith-session.mjs` proves the loss is reported and the next call
  re-handshakes.
- `callReadOnly` enforced its own flat `READ_ONLY_ACTIONS` superset, so a read
  from one namespace routed through another (e.g. `get_mesh_info` on
  `project_query`) was admitted while the gateway refused it. It now consults
  the per-tool set, exactly mirroring `assertMonolithCall`, and the new test
  refuses a foreign action while admitting its own.

## 1.72.3 - 2026-12-03

- The scheduler retry could never drain: `queuedSyncOptions()` spread the vault
  settings at the top level of the options object, but `syncNote()` reads them
  from `options.config`, so a retry ran with the defaults (mirror `off`) and
  bailed with `mirror-not-readwrite` before any request. The settings now ride
  under `config`, and `test/sync-gate.mjs` runs a queued retry end to end
  against a fake vault and asserts the block is appended and the queue record
  cleared.
- A successful drain reported a stale `queued` count (the value snapshotted
  before the write). The result now reports the records actually left in the
  queue after the write and read-back, so a clean retry shows `queued: 0`.

## 1.72.2 - 2026-12-03

- A queued retry now carries the **scoped vault path** of the call that armed
  it. The scheduler has no workspace context, so without it a retry appended to
  `DSH/Unreal/<note>.md` while the sync read and wrote
  `DSH/Unreal/<workspace>/<note>.md` - the retry succeeded against the wrong
  note and the waiting queue never cleared. Found by a live drill on a real
  pending record, not by the unit test, which had always passed its own
  settings and path.
- `queuedSyncOptions()` is exported from `lib/queue-scheduler.js` so the
  omission is testable; `test/queue-scheduler.mjs` asserts the scoped path is
  present and that an empty path is omitted rather than sent as `undefined` inside
  an object.
- The seeded drill record stays in place until the next restart proves the drain
  on the running host.

## 1.72.1 - 2026-12-03

- The live settings view did not carry `obsidianRetryMinutes`, so a scheduler
  armed while the process booted with the interval at 0 never saw an interval
  set later in the same process. The mirror view now reads the interval from
  the row, and `test/obsidian.mjs` asserts the live value and the boot fallback.

## 1.72.0 - 2026-12-03

- A queue scheduler replaces the lazily started per-root timer. Any knowledge
  call while `obsidianRetryMinutes > 0` watches the root and retries what is
  already due, so a restart no longer waits for the next sync; the interval is
  re-read from the live row on every tick, and one failed scan or retry is
  logged without stopping the schedule (`lib/queue-scheduler.js`,
  `test/queue-scheduler.mjs`). It is still in-process: a stopped process retries
  on the next call that watches the root.
- The docs now state the permanent limit explicitly: the vault protocol has no
  revision-conditional write, so a replace cannot be a true compare-and-swap.
  The last-sync revision fence narrows the window; it cannot close it.

## 1.71.1 - 2026-12-03

- `test/vault-signals.mjs` no longer requires the server to have received the
  request before the abort. On a slow CI runner the signal wins the race, and
  the property that matters is that the call ends promptly, not that the socket
  was registered. The previous assertion failed the Windows job and cut the
  coverage run short (70.73% lines), which is why 1.71.0's publish gate refused
  the tag.

## 1.71.0 - 2026-12-03

- Every tool failure now carries a category (`invalid-request`, `not-found`,
  `missing-source`, `refused`, `unauthorized`, `conflict`, `timeout`, `aborted`,
  `transport`, `unavailable`, `internal`) and a `retryable` flag, attached where
  the tool boundary throws. Before, a refusal, a timeout and a bug all arrived
  as an untagged message.
- A missing Unreal Python API inventory throws `InventoryUnavailableError`
  (`inventory-unavailable`) instead of a bare `Error`, so "docs are absent" is
  distinct from "the editor is unreachable".
- The three documentation tools now report `source` and `stale`; the listing,
  search and syntax renderers say when the rows come from a stale local cache
  because the documentation site could not be refreshed.
- `test/error-taxonomy.mjs` covers the classifier, the typed inventory failure,
  and a real ladder refusal; `test/registration.mjs` proves the error leaving a
  registered tool carries `errorCode`/`retryable`.

## 1.70.0 - 2026-12-03

- **The documentation states the real surface.** `README.md` still said "11
  tools — nine general and two development" nineteen releases after the count
  became thirteen, and both documents still described a two-tier gate that
  1.63.0 had removed. The count, the tier explanation and the scope tables now
  match the code; `test/consistency.mjs` requires exactly thirteen, unique,
  registered names and the README's `**13 tools**` line, so the count can no
  longer drift silently.
- **A missing module fails the suite unless it is a Host package.**
  `test/knowledge-live-settings.mjs`, `test/knowledge-optional-name.mjs`,
  `test/security-guards.mjs` and `test/tool-output-schema.mjs` treated *any*
  `ERR_MODULE_NOT_FOUND` as "the Host is not installed" and exited 0, which
  would hide a broken relative import in a green run. `test/support/host-import.mjs`
  now admits only `Cannot find package '@deepseek-ai/…'`; `test/skip-guard.mjs`
  proves a missing runtime dependency and a broken relative path both fail.
- **The Node floor is the Host's.** `engines.node` said `>=20.3` while DeepSeek
  Harness requires `>=24.9.0`, so CI tested 20 and 22 — versions the plugin can
  never run on. The floor is now `>=24.9.0`, the CI matrix runs Node 24 on both
  platforms, coverage runs there too, and `publish.yml` uses 24.

## 1.69.0 - 2026-12-03

- **One settings read per call.** `unreal_knowledge_note` called
  `ctx.settings.describe()` twice on some paths. The answers could come from
  different revisions, so a switch changed in between applied to half the call.
  A single `liveSettings()` reads the row once and derives both views from it.
- **The docs contract is checked behaviourally.** New `test/registration.mjs`
  drives `apply()` with a fake Host, compares the thirteen registered names
  with the documented tier lines, then proves every tool is conditional in a
  scoped install and named in the prompt. The old regex in
  `test/consistency.mjs` mapped `registerGeneral(...)`/`registerDevelopment(...)`
  call sites; after 1.63.0 aliased the two, it kept certifying a tier split the
  code no longer had. It now checks that the documents name the same set as the
  static scan; the behavioural file owns the runtime truth.

## 1.68.0 - 2026-12-03

- **A deleted vault note stays deleted.** `delete-remote` now records the note
  in `.upapi-deleted-notes.json`; a later `sync` of that note refuses with
  `note-deleted-remotely` instead of quietly recreating it from local blocks.
  Passing `allowRecreate: true` is the only way back, and it clears the marker
  after a successful sync.
- **Deleting a note purges what the plugin held about it.** The note's
  pre-import snapshots in `.upapi-backups` and its entries in
  `.upapi-idempotency.json` are removed together, so the deleted text does not
  survive in plugin state. The tool reports `purged: {backups, idempotency}`.
- New `lib/deletion-marker.js` (`recordDeletion`, `readDeletion`,
  `clearDeletion`, `forgetNoteEverywhere`), `purgeBackups()` in
  `lib/backups.js`, `forgetNote()` in `lib/idempotency.js`; the sync gate sits
  before any vault client is created, so a refused sync makes no request.
- New `test/deletion-durability.mjs`: purge counts, marker, refusal with zero
  requests, and a deliberate recreate that clears the marker. The action
  description, `allowRecreate`, and the `purged` result are documented.

## 1.67.0 - 2026-12-03

- **A tag is no longer enough to publish.** The publish workflow gained a `gate`
  job: the tagged commit must be an ancestor of `origin/main`, and its `CI` run
  must finish `success`, before `test` and `publish` may run. The check lives in
  `Scripts/publish-gate.mjs`, so it can be run by hand (`node
  Scripts/publish-gate.mjs --sha <sha>`) and tested without an editor.
- **`id-token: write` moved from the workflow to the publish job.** The test and
  gate jobs no longer hold provenance-signing rights they never use; the gate
  job gets `actions: read` to query the CI run.
- **New test `test/publish-gate.mjs`** covers the verdict (green, red, running,
  missing), the polling loop, the red-run failure and the timeout. A red run
  wins over a green one, and a missing run times out instead of publishing.
- The gate refuses a commit that is not on `main`: a tag pointed at a side
  branch or a local commit can no longer reach npm.
- `docs/HONEST-LOG.md` records why the old version-only race guard was not a
  release gate.

## 1.66.0 - 2026-12-03

- The package now declares the two Host packages it imports as
  `peerDependencies` (`@deepseek-ai/dsh-tools`, `@deepseek-ai/schemastery`).
  Before, they existed only as repo `devDependencies`, so CI passed while a
  consumer install could reach `index.js` with no resolvable import.
- `Scripts/` is included in the published `files`, so `npm run allowlist:drift`
  works from an installed copy instead of pointing at a missing script.
- New `Scripts/verify-packed.mjs` packs the real tarball, installs it in an
  empty consumer on a path where no ancestor `node_modules` can satisfy the
  Host packages, asserts the required files and peers, and imports the entry
  point there. The old tarball fails it with
  `ERR_MODULE_NOT_FOUND: @deepseek-ai/schemastery`; the current one passes.
- CI gained a `packed` job that runs the same check, so a packaging regression
  is red before a tag.

## 1.65.0 - 2026-12-03

- `unreal_python_settings set` no longer returns the stored API key. The write
  path used to hand back the raw row value while `show` masked it; both now go
  through `maskSettingsValue`, and the response carries `obsidianApiKeySet`
  instead of the secret.
- Changing `obsidianUrl` or replacing a stored key now needs `confirm: "apply"`
  while a key exists. A wrong endpoint would receive the stored credential, so
  the change is an explicit decision instead of one write among many.
- The endpoint is validated **at write time**: `https` (or loopback `http`) and
  no `user:pass@` credentials. Before, the connection test validated the URL but
  the settings write did not, so a cleartext URL could be stored.
- `lib/mcp-policy.js` normalises the action (trim, lower case) and refuses
  `run_python` and `run_console_command` **before** the `mcpAllowMutations`
  opt-in. Before, `RUN_CONSOLE_COMMAND` or a padded `run_python` passed the
  case-sensitive check and the opt-in returned early, so arbitrary console
  execution was reachable.
- `test/security-guards.mjs` proves the refusals (including the padded and
  upper-cased forms) and drives the settings tool with a fake row: rotation and
  endpoint change refused without confirmation, masking on both `set` and
  `show`, cleartext and credential URLs refused, confirmed change written.

## 1.64.0 - 2026-12-03

- The project marker must sit **directly in the workspace folder**. Before this
  release the resolver walked up to twelve parents, so any worktree or notes
  folder inside a project carried every Unreal tool. Now a folder is admitted
  only when its own listing carries a marker; a parent project no longer counts.
- `.uplugin` is accepted beside `.uproject` (`DEFAULT_PROJECT_MARKERS`), so a
  plugin workspace is admitted on its own.
- `describeScope` and the `scope` description state the new rule; the profile
  row is `scope: unreal-project`, so opening a chat at a project root keeps the
  tools while its subfolders do not.
- `test/scope-gate.mjs` and `test/smoke.mjs` prove: project root yes, plugin
  root yes, nested folder no, plain folder no, exclusion wins.

## 1.63.0 - 2026-12-03

- The whole plugin is now offered only inside an Unreal workspace. Before, the
  nine lookup tools were registered in every folder while the four development
  tools were already gated; a chat about an unrelated folder therefore carried
  Unreal tools it could not use. `scope: anywhere` with no exclusions remains
  the explicit opt-out.
- The default project marker is still `.uproject`; a folder inside a project
  (for example a worktree under `.agents/`) counts as that project. Exclusions
  win over a marker, so an excluded folder is refused even when it holds a
  project.
- New `test/scope-gate.mjs` proves project root, deep worktree, plain folder,
  excluded folder, `anywhere` and `workspaces`.

## 1.62.0 - 2026-12-03

- The Epic gateway now checks a **generated** read allowlist instead of guessing
  from verbs. `Scripts/epic-read-surface.mjs` asks the running editor for every
  toolset and writes `lib/epic-read-tools.generated.js` (56 toolsets, 376 read
  tools on this machine), so a read the verb heuristic blocked can be reviewed
  and allowed, and an unknown toolset is refused rather than guessed. Mutations
  are still refused first, and `mcpAllowMutations` still opts out of the filter.
- `node Scripts/epic-read-surface.mjs` reports drift; `--write` regenerates the
  file. The policy trusts only the file, so a new editor toolset is refused
  until the file is regenerated and reviewed.
- Tests: a listed read is dispatched, an unlisted read name is refused, an
  unknown toolset is refused, and the mutation/opt-in paths are unchanged.

## 1.61.0 - 2026-12-03

- **`start-epic` reports a live server without the mutation opt-in.** The
  already-up path only reads the status, so it no longer asks for
  `mcpAllowMutations`; the opt-in is required only when the console command
  would actually be sent.
- **A project mismatch is reported before a permission error.** The read-only
  project check now runs first, so a workspace pointing at the wrong project
  sees "the editor has X open" rather than a confusing policy refusal.
- **Honest status wording when no project port is recorded.** The hint used to
  claim the project settings named no port even when no project file was found;
  it now says 8000 is only assumed.

 - 2026-12-03

- **An explicit queue drain.** `unreal_knowledge_note action:"retry"` retries
  every note whose queue is due, in the calling process: it reports one row per
  note (before/after pending, status), and a note that no longer exists is
  `missing-source` — it is never recreated from the vault. The opt-in timer
  still exists; this is the manual path.
- **A queue for a deleted note is now visible.** Queue records carry the note
  name, and the health/queue scans include `.mirror-queue` files whose note is
  gone, so a debt cannot hide under a hash with no reader.
- **`renderBlockV2` refuses a non-UUID id.** The parser only reads UUID fences,
  so a rendered marker with any other id was silently invisible (the queue test
  found this round trip). The id is now validated at render time.

 - 2026-12-03

- Provenance now records the Host session that made each call. `source` and
  `mode` are still declared by the calling agent — the plugin cannot read the
  agent's role — but every event carries `exec.agent.session.id`, so the summary
  reports how many distinct Host sessions the counts came from and the per-call
  lines name the anchoring session (`session=...`).
- The summary gained `sessions` and `declared: true`; the report header now says
  `provenance (agent-declared, N host session(s))`. This is honesty, not a fix
  for spoofing: a caller can still claim `mode: "verification"`, and a reviewer
  still cannot be promoted, but an answer can no longer imply a verified
  identity that the plugin never saw.

## 1.58.0 - 2026-12-03

- The generated read catalog is actually wired now. `READ_ACTIONS_BY_NAMESPACE`
  covered 25 namespaces, but `READ_ONLY_TOOLS` admitted only nine tools and
  `READ_ONLY_TOOL_ACTIONS` held only six sets, so the catalog's other entries were
  unreachable while docs claimed an allowlist that was never consulted. Every
  curated namespace tool is now admitted with its own action set.
- Read surface widened to the live-verified reads of `blueprint`, `material`,
  `animation`, `niagara`, `chooser`, `localization`, `config`, `ui`, `input`,
  `gas`, `logicdriver`, `audio`, `level_sequence`, `gameplay_tags`, `decision`,
  `risk`, `cppreflect`, `network`, `pipeline`, `bulk_fill` and `project`; each
  mutation name stays refused (`add_variable`, `add_source`, `spawn_actor`, …).
- New `Scripts/allowlist-drift.mjs` (`npm run allowlist:drift`): reads the live
  `monolith_discover` catalog, fails on dead entries, prints read candidates, and
  `--write` drops dead names and adds clear read-prefixed, mutation-free names
  while preserving curated entries that the rule would not add. Rule text is in
  the script; a narrower generator cannot silently remove a capability.

## 1.57.0 - 2026-12-03

- `unreal_mcp` gained `start-epic`: it sends exactly one console command,
  `ModelContextProtocol.StartServer <port>`, through Monolith and waits up to 8 s
  for the endpoint. It refuses when `mcpAllowMutations` is off, when the editor
  has a different project open than the workspace, and when the endpoint already
  answers (it never commands a server that is up).
- `lib/mcp-policy.js` exports `assertEpicStartCommand`, a single-command guard:
  anything except `ModelContextProtocol.StartServer <2-5 digit port>` is refused,
  so the gateway cannot be used as a general console-command channel.
- New `test/epic-start.mjs`: command guard, already-up doing nothing, a console
  command starting the endpoint inside the test, a project mismatch refusing, and
  an editor error surfacing as `tool-error`.

## 1.56.0 - 2026-12-03

- Notes are now replaced atomically: `writeNoteAtomic` writes a sibling temp file
  and renames it over the note, and both `appendNote` and sync imports use it.
  A crash cannot leave a half-written note behind; a failed write removes its
  temp file.
- Import hash verification was already in place (a remote block whose text no
  longer matches its marker is refused as `staleImports`); this release adds no
  change there, only the write-path guarantee.
- New `test/atomic-writes.mjs`: exact content, eight concurrent appends, a
  preserved prefix, and no `.tmp` file after either a successful or a failed
  write.

## 1.55.0 - 2026-12-03

- **`delete-remote`: an explicit, confirmed way to delete one vault note.** The
  local delete stays a tombstone; nothing is ever deleted remotely by a sync.
  `action: "delete-remote"` with `confirm: true` removes `<vaultPath>/<note>.md`
  through the vault's delete tool (exact `vault_delete`/`delete_file`/
  `delete_note` first, a `delete|remove|trash` name with a path parameter only
  as a fallback), and records the note's blocks as tombstones so a vault copy
  reappearing later cannot resurrect them. Without `confirm` it reports the path
  it would delete and changes nothing; a path separator, a dot-leading name or a
  missing note is refused/reported without guessing.
- New `test/delete-remote.mjs`: five cases (no confirm → zero requests, path
  refused, no delete tool, exact tool and path, missing note).

## 1.54.2 - 2026-12-03

- **`diagnostics`, `test`, `health` and `tombstones` no longer demand a note
  name.** The schema marked `name` required for every action, so the Host
  refused `action: "diagnostics"` with `missing required property "name"` even
  though that action never reads a note. The schema now documents `name` as
  required only for append/read/sync/queue, and the handler refuses a missing
  name for those four with `action "<x>" needs a note name` before any vault
  call.
- **The sync result no longer prints a fake capability line.** The renderer
  treated every `remote.ok` object as a `test` answer and printed
  `server — 0 tool(s), append: none, read: none`, which read as "the vault has no
  tools" on a successful sync. Capability lines now appear only when the object
  carries `mapped`/`tools` (the `test` shape); a failed remote still prints its
  reason.
- New `test/knowledge-optional-name.mjs` pins both behaviours (schema required
  list, and the refusal before a vault call).

## 1.54.1 - 2026-12-03

- **Every sync was rejected by the Host after it had already done its work.**
  The sync result returned `tombstoned` (added with the tombstone feature) but
  the tool's output schema never declared it, and the Host rejects an undeclared
  property (`additionalProperties: false`). The note, the seen snapshot and the
  queue were written, then the call failed with "invalid output" — which also
  hid `tombstoned` from the operator. The schema now declares it.
- New `test/tool-output-schema.mjs` drives the registered tool end to end and
  asserts every returned key against the schema it publishes, then deletes a
  block locally and proves the second sync writes `.upapi-tombstones.json` and
  reports the id. A field added without its schema entry now fails a test
  instead of a live call.

## 1.54.0 - 2026-12-03

- **The vault-side contract is written down.** `docs/VAULT-SIDE-EXPECTATIONS.md`
  states what a vault MCP server must do for at-most-once block writes (missing
  note = `isError` "File not found", failed write = `isError`, success is not
  proof until read-back, read envelope unwrapped, HTTPS/localhost rule, header
  credentials) and what the plugin can and cannot guarantee (crash window,
  replace window without a revision API, machine-local locks, server-side
  idempotency).
- The fake MCP servers in `test/mirror.mjs` now close their keep-alive sockets and
  send `connection: close`. This follows a single unexplained `disconnected`
  result in the create-only case; the mirror test then passed 30/30 in a stress
  loop. The cause was not proven, so the changelog does not claim a fix — the
  hardening removes the most likely mechanism (a pooled socket to a closed
  server).

## 1.53.0 - 2026-12-03

- **Abandoned lock files are swept.** A killed process leaves its `.lock` file
  behind, and the 60 s takeover only helps when someone asks for that same note.
  Every acquisition now sweeps its lock directory and removes `.lock` files older
  than one hour (bounded to 200 entries, best effort, never throws). A file newer
  than that is left alone, so a slow live operation keeps its lock.
- `test/cross-process.mjs` adds the case: two two-hour-old files are removed while
  a fresh one survives. With the 1.52.0 code the sweep did not exist and the
  assertion failed (`hour-old lock files are swept`).
- The sweep is a second line of defence, not a replacement for the 60 s stale
  takeover on the exact lock being requested.

## 1.52.0 - 2026-12-03

- **Note locks live beside the note.** The 1.51.0 lock file sat in the system
  temp directory, invisible and never cleaned beyond its own release. A local
  note lock is now `<note directory>/.upapi-locks/<hash>.lock`: it dies with the
  project, is easy to inspect, and is still created with `wx` so only one process
  wins. The file is removed in `finally`; a stale file (60 s) is taken over.
- When the note directory is not writable (`EACCES`, `EPERM`, `EROFS`,
  `ENOTDIR`) the lock falls back to the temp directory instead of failing the
  operation.
- Remote locks stay in the temp directory: their key is `<url>|<vault path>` and
  there is no local file to sit beside.
- `test/cross-process.mjs` now also asserts the lock file appears beside the
  note during the hold and is gone afterwards.

## 1.51.0 - 2026-12-03

- **Two host processes share one note safely.** The note and remote locks were
  in-process only, so a second DSH process (another profile, or the CLI beside
  `dsh web`) could read the same tail and append twice. Each lock is now two
  layers: the promise queue inside the process and a lock file created with
  `wx` under the system temp directory. A stale file (older than 60 s) is
  removed and retried; another live holder is waited out for up to 15 s, then
  the call fails with `timed out ... waiting for`.
- `test/cross-process.mjs` starts real child processes: a stale lock is taken
  over, the parent waits while a child holds the note, and two children doing a
  read-modify-write keep both lines. With the previous in-process lock the
  parent acquired instantly and the wait assertion failed.
- Limits: the lock files live in the machine's temp directory, so they coordinate
  processes of the same user on the same machine, not a network filesystem or
  another machine's editor host. A killed holder leaves a file that the next
  waiter ignores for up to 60 s.

## 1.50.0 - 2026-12-03

- **`unreal_mcp status` says how to start the Epic server.** The editor side is
  off by default (`bAutoStartServer` is usually false), and when it is down the
  only visible symptom was `fetch failed` in the host log. The status answer now
  carries `epic: { port, autoStart, source, reachable }` and its text names the
  port plus the setting: `bAutoStartServer=False — run
  ModelContextProtocol.StartServer <port>, or set it to True and restart the
  editor`. When the server is up, it warns that a project with auto-start off
  will not bring it back after an editor restart.
- The hint is a pure helper (`epicStartHint` in `lib/engine.js`) covered by
  `test/smoke.mjs`: off/on, up-with-auto-start-off, and no project setting.

## 1.49.0 - 2026-12-03

- **The dev-only audit advisories are gone.** `npm audit` reported four moderate
  advisories through `c8 -> test-exclude -> glob -> minimatch`; the runtime
  dependencies were already clean (`npm audit --omit=dev` = 0). `package.json`
  now overrides `glob@^15.0.0` and `minimatch@^11.0.10`, the lockfile resolves
  those versions, `npm audit` reports **0**, and `npm run coverage` still passes
  its thresholds (74.38 / 72.43 / 76.17 / 74.38).
- CI runs `npm audit --omit=dev --audit-level=high` after install, so a runtime
  advisory fails the build while a tooling advisory can be handled separately.
- the local honest log (outside this repository) records that the override was verified by re-running the
  coverage gate, not assumed from a clean audit.

## 1.48.0 - 2026-12-03

- **`mcpTimeoutMs` applies without a restart.** The gateway clients were built
  with the boot-time deadline, so changing the setting only mattered after a
  host restart. `createMcpHub` now keeps the deadline in a live value used by
  every `list`, `describe` and `call`, and the settings action applies the row's
  `mcpTimeoutMs` immediately after the write. The handshake still uses the
  construction deadline — stated, not hidden.
- Tests: `test/mcp-hub.mjs` tightens a live hub to 80 ms and asserts the call is
  interrupted with `timeout`, widens it again and asserts the same call
  completes; an out-of-range value is ignored.
- the local honest log (outside this repository) records the handshake limit.

## 1.47.0 - 2026-12-03

- **`diagnostics` names the loaded plugin version.** After a release the only
  honest statement was "the host was restarted after the publish", because no
  runtime answer named the code that was actually loaded. `lib/version.js`
  reads this copy's `package.json` once at load; the knowledge diagnostics
  report and its rendered line now include `plugin: <version>`, so a restart
  can be checked instead of assumed.
- Tests: `test/knowledge-status.mjs` asserts the reported version equals the
  manifest, and removing the field fails with `actual: undefined` (RED proof).
- the local honest log (outside this repository) keeps the running record; this closes its "no runtime
  version endpoint" entry.

## 1.46.0 - 2026-12-03

- **The knowledge layer reads its switches live.** `unreal_knowledge_note` built
  its enabled flag and notes directory from the boot-time config, so turning the
  layer on in the card (or pointing `knowledgeDir` elsewhere) only took effect
  after a host restart. The handler now reads `knowledgeEnabled` / `knowledgeDir`
  from the live settings row first and falls back to the boot copy only when the
  row is missing or malformed.
- Tests: `test/knowledge-live-settings.mjs` proves a live disable refuses with
  zero files written, and that boot off + row on with its own directory writes
  the note into the row's directory. Restoring the boot-copy gate makes the
  first case fail (RED proof).
- the local honest log (outside this repository) records the running list of live-found defects and
  corrected claims.

## 1.45.1 - 2026-12-03

- A note the vault does not have yet can now be created by the first replace: the
  revision fence compares against a recorded sync, and a missing note has no
  revision to compare. The live proof showed the chicken-and-egg directly —
  `replace-unfenced` on a note that did not exist yet.

## 1.45.0 - 2026-12-02

- **A replace needs the revision it read.** The vault has no compare-and-swap, so `sync` now records a `remoteHash` in `.upapi-seen.json` after every successful sync. With `obsidianAllowReplace` enabled, a replace only proceeds when the vault still serves exactly that text: a missing record refuses with `replace-unfenced`, an external Obsidian edit refuses with `remote-changed-since-sync`, and the existing in-request re-read still refuses `remote-changed`. The residual window (an edit after the fence check but before the write) is documented, not hidden.
- `ci.yml` gained `workflow_dispatch`. GitHub dropped the push event for 1.44.0 (two pushes, one empty retrigger, no run), so the matrix was reachable only by inventing a file change; a manual dispatch now runs the same four jobs.
- Tests: `test/replace-fence.mjs` proves the unfenced refusal, the stale-fence refusal with zero writes, and an allowed replace that records the new revision. The old code failed the first case (RED proof).

## 1.44.0 - 2026-12-02

- **Cancelling a knowledge call cancels the vault request.** `sync`, `mirror`, `read` and `test` now pass the host's `AbortSignal` into every vault request (initialize, read, write, read-back), so a tool call that the host abandons stops waiting on the network instead of finishing the write after the caller moved on. The deadline still applies: the caller's signal and the client timeout are combined with `AbortSignal.any`, so neither removes the other.
- A signal that is already aborted sends nothing at all; an in-flight abort surfaces as `reason: "aborted"`, never as a successful sync.
- Tests: `test/vault-signals.mjs` aborts a delayed vault read and asserts the call ends in under 2.5 s with `aborted` (the old code finished successfully after the fake 5 s delay), and that a pre-aborted signal sends zero requests.

## 1.43.0 - 2026-12-02

- **A block deleted locally cannot come back on its own.** After every successful sync the plugin records the note's block ids and hashes; a later sync notices ids that vanished from the local note, writes them to `<knowledge dir>/.upapi-tombstones.json`, and refuses to import those ids from the vault (`tombstoned` in the result). A repeated sync keeps refusing; `forgetTombstones: true` re-allows the import for that note, and action `tombstones` lists what is blocked without writing.
- Tombstones are per note (normalised without `.md`) and store the last seen hash, so a block re-created with the same id in the local note is a new block, not a resurrection.
- Honest limit: the snapshot is written only after a successful sync, so a deletion made before the first sync in this process has no snapshot to compare against; the first sync simply treats the vault copy as new.
- Tests: `test/tombstones.mjs` proves the tombstone is written on local deletion, the next sync imports nothing, and an explicit `forgetTombstones` restores the vault copy.

## 1.42.0 - 2026-12-02

- **Health is a counter, retries have a timer, and appends can be idempotent.** `unreal_knowledge_note action:"health"` reports pending/dead/quarantined records, due notes and the idempotency ledger size without writing anything. `obsidianRetryMinutes` (0-1440, default 0) starts a per-root timer after a sync leaves pending records; the timer retries only due notes and stops itself when the queue drains. Action `append` accepts `idempotencyKey`: the same key replays the first result with `duplicate:true` instead of writing the block twice (ledger keeps 200 keys).
- Honest limits: the retry timer lives in the plugin process and dies with it; it is read at startup, so a settings change needs a restart; it retries only notes whose queue file already exists, not a note the user never synced in this process.
- Tests: `test/knowledge-health.mjs` proves one write per key, health counters and due rows, and a timer that retries once then stops.

## 1.41.1 - 2026-12-02

- **A registry idle timeout no longer reddens the build.** `ubuntu-latest / Node 22` failed 1.41.0 at `npm ci` with `EIDLETIMEOUT` (registry.npmjs.org:443, five minutes idle) while the other three jobs passed. Both workflows now retry the install once; the suites were unchanged and green on the rerun.

## 1.41.0 - 2026-12-02

- **An import is reversible for five steps.** Before sync appends an imported block to the local note, it writes the pre-import text to `<knowledge dir>/.upapi-backups/<note>-<timestamp>.md` and prunes to the five newest snapshots. The vault can still be the source of truth, but the local copy no longer changes without a local record of what it was.
- Backups are only written when the local note is about to change (`imported.length > 0`), so an idle sync does not create files. `test/backups.mjs` proves the snapshot equals the previous note, excludes the imported block, and that seven snapshots prune to five.

## 1.40.0 - 2026-12-02

- **Coverage is a gate on one CI job, not a slogan.** `c8` (pinned in the lockfile) wraps the suite with `--all`, and the ubuntu/Node 22 job fails when lines drop under 72 %, branches under 70 % or functions under 73 % — just under the measured baseline (73.97 / 71.77 / 75.22), so a real regression trips the gate while cross-platform noise does not.
- `npm run coverage` reproduces the same gate locally; `npm test` stays the fast path for every other job.

## 1.39.0 - 2026-12-02

- **Mirror then sync is proven not to duplicate a block.** A new `test/vault-e2e.mjs` runs one fake vault through the real sequence: the mirror writes the first block, sync imports nothing and appends only the second block, a second sync is a no-op, and the queue file never appears. This closes the gap the 1.24.9 review named ("no sync-vs-mirror duplicate test").
- The test uses the JSON read envelope the live vault returns and the same `vault_append` contract, so it also guards the 1.24.7 wrapper fix on this path.

## 1.38.0 - 2026-12-02

- **The read-only allowlist is per tool, not a cross-tool superset.** The flat set accepted a read name from one namespace on a different tool (for example `project_query.get_mesh_info`), so those pairs failed at the editor with a misleading error. `editor_query`, `project_query`, `source_query` and `describe_query` now have explicit sets generated from the live Monolith catalog (`lib/monolith-read-actions.js`, 524 actions across 25 namespaces); `mesh_query` and `ai_query` keep their hand-written sets and gain whatever the catalog adds.
- The policy accepts an undefined action only for tools that take none (`monolith_status`, `monolith_discover`, `monolith_guide`); every other allowlisted tool must name a member of its own set.
- Regression test: cross-tool names are refused, `describe_query.schema` still passes, and a status tool cannot take an action.

## 1.37.1 - 2026-12-02

- **A publish race is no longer a red run.** A tag push and a release event can start two `publish.yml` runs that both pass the "already published" check before either finishes; the loser gets npm `E409`. The publish step is now `continue-on-error`, and a verification step treats a failed publish as success only when the registry actually serves that exact version (retried for up to a minute). A genuine failure is still red.

## 1.37.0 - 2026-12-02

- **The mirror queue is now readable from the tool, with an honest contract.** `unreal_knowledge_note action:"queue"` returns this note's records (`blockId`, `hash`, `state`, `attempts`, `due`, `nextAttemptAt`, `lastError`), pending/dead/quarantined counts, and a `nextActions` line. It writes nothing.
- The contract is explicit: the queue is a failure ledger, not a scheduler. A pending record is retried by the next `sync` (which re-reads the local note and re-appends any block the vault still lacks); `due` only says the advisory retry time has passed, and no timer exists. Dead records stay visible as evidence and are not revived by time.
- No block text is stored in the queue. A retry rebuilds the payload from the local note, so duplicating user content into a second on-disk file would add privacy risk without enabling anything.

## 1.36.0 - 2026-12-02

- The gateway text no longer promises port 8000. Tool descriptions, the routing instructions and the README now say the Epic port is discovered from the open project's `EditorPerProjectUserSettings.ini`, with 8000 only as the fallback — which is what the code has done since 1.28.1.

## 1.35.0 - 2026-12-02

- **CI installs exactly what the repository pins.** `package-lock.json` is now committed (generated in a clean directory, so it records registry paths, not this machine's `C:/Users/...` node_modules), and both workflows use `npm ci` instead of `npm install`.
- The lockfile pins the two Host packages the tests need (`@deepseek-ai/dsh-tools@0.2.2-rc.5`, `@deepseek-ai/schemastery@3.19.0`) so a drifting transitive dependency cannot change test behaviour silently.

## 1.34.0 - 2026-12-02

- Every `unreal_knowledge_note` answer now carries `nextActions`: one concrete step per state (`queued` says to run sync again when the vault is reachable, `auth` says to replace the key, `local-note-truncated` says to split the note), and an unknown code falls back to "read the reason before retrying" instead of guessing.
- Tests: the mapping is asserted in `test/knowledge-status.mjs`, including the fallback for codes the plugin does not know.

## 1.33.0 - 2026-12-02

- **The gateway can read mesh and AI state.** `mesh_query` and `ai_query` were refused by the shared read-only action set even for pure reads (`query_raycast`, `get_actor_info`, `runtime_get_bb_value`). Each now has its own explicit allowlist: 100 read actions for mesh, 58 for AI, so analysis and navigation queries work while `spawn_actor`, `delete_actors`, `runtime_set_bb_value` and `create_blackboard` stay refused.
- The per-tool lists are unit-tested against `READ_ONLY_TOOLS`, and a mutation flag still admits a deliberate mutation — `editor_query.run_python` remains refused even then.

## 1.32.0 - 2026-12-02

- `unreal_knowledge_note` reports `status` (`ok`, `partial`, `failed`,
  `skipped`), a stable `code` and `retryable` on every action. A local append
  whose mirror failed is `partial`, not `failed`; a skipped sync is `skipped`.
- `sync` accepts `dryRun`: it returns a `would` plan (import, append, refuse ids)
  and writes nothing to the note, the vault or the queue.
- A remote block whose marker hash disagrees with its own text is refused and
  listed in `refused`; it is never imported, and the sync is `partial`.
- New `diagnostics` action reports the resolved directory, existence and
  writability, plus mirror/writer/URL host/key presence — never the key.
- Tests: `test/knowledge-status.mjs` (diagnostics, dry run, refused stale
  import, partial/retryable mapping).

## 1.31.0 - 2026-12-02

- `status` no longer turns a failed project read into a project: an `isError`
  answer from `monolith_status` leaves `project.name` null and puts the server's
  own text in `project.note`.
- Creating an Epic client is not a session. A dead default port (or a failed
  status) no longer locks `setEpicUrl`, so discovery can still move the endpoint
  before the first successful answer; once the endpoint answers, it locks.
- The mutation policy is live: `setAllowMutations()` changes the hub in place,
  and the settings action applies the row it just wrote, so revoking mutations
  takes effect on the next call instead of the next host restart. The transport
  deadline still needs a restart, because a client cannot change one mid-life.
- New hub tests: failed project read, dead-default discovery, and live policy
  revocation.

## 1.30.0 - 2026-12-02

- The execution envelope carries a per-call token, and the parser accepts only
  the line printed with that token. A script that prints `UPAPI_EXEC {...}` no
  longer forges its own result; an unmarked or foreign-token line is a protocol
  error. The token is visible to code that reads the script's globals, so it
  stops naive forgery, not a determined script; the risk ladder and the caller's
  authority remain the controls.
- `unreal_python_execute` now reports `executed` apart from `verified`:
  successful code with no `expect` is executed, not verified. `verified` is true
  only when an assertion was supplied and passed, for every risk class.
- Provenance counts a `mode: "verification"` call only when it carries evidence:
  a Python execution needs `verified: true`, an MCP call needs the call to have
  run. A mode name alone now stays in the review lane.
- New `test/execute-envelope.mjs` proves the forged-line refusal, last-envelope
  precedence, token uniqueness and the executed/verified split.

## 1.29.0 - 2026-12-02

- A write reply is not proof: sync and mirror read the note back and confirm
  the exact `(blockId, hash)` pair (or the mirror marker) is actually present.
  A vault that answers success and stores nothing now returns `ok: false` with
  `remote-acceptance-unverified` (sync) or `unverified` (mirror), and the block
  keeps its queue record instead of being deleted as if it had landed.
- One `createVaultClient()` factory now enforces the endpoint rule for every
  vault connection: `https://`, or plain `http://` only for localhost. Sync and
  mirror return a `config` refusal before any request, so the key is never sent
  in cleartext by a call path that skipped the connection test.
- Queue rows are terminal where the failure is: a tool refusal dies on the
  first attempt, a dead row stays dead, and only retryable transport failures
  stay pending. `advanceRecord` no longer revives a dead record.
- The per-note lock maps release an entry once its queue drains, so a process
  that touched many notes no longer keeps one promise per note forever.
- Tests: lying-vault read-back, cleartext refusal with zero requests, permanent
  vs retryable queue rows, lock-map drain, terminal state.

## 1.28.1 - 2026-12-02

- Fixed: the Epic MCP port discovery read only `Saved/Config/<platform>/UserSettings.ini`.
  Unreal records `ServerPortNumber` (and `bAutoStartServer`) in
  `EditorPerProjectUserSettings.ini`, so a project that moved the server off
  8000 was never discovered. `lib/engine.js` now exposes
  `epicMcpEndpoint(directory)`, which reads both files across the known
  platform folders and returns `{ port, autoStart }` (or null when neither
  file carries the setting). Covered by `test/smoke.mjs`.
- The status line keeps reporting the project the editor has open, so a
  discovery failure is visible as `epic ... ECONNREFUSED` next to a healthy
  monolith rather than a silent fallback.

## 1.28.0 - 2026-12-02

- The Epic endpoint is no longer a fixed guess. When the project's
  `Saved/Config/<platform>/UserSettings.ini` records a `ServerPortNumber` (the
  editor was launched with `--unreal-mcp-port`), the hub points at that port
  before its first Epic session; a configured `DSH_UNREAL_EPIC_MCP_URL` still
  wins, and after the first Epic session a switch is refused (`epic-locked`)
  instead of stranding a live session. This is the recurring
  `[epic-shim] forwarding failed: fetch failed` source: a fixed 8000 when the
  editor used another port.
- `status` now reports the project the editor has open (read from Monolith's
  project status) next to the workspace `.uproject`, with `match: true|false|null`
  and a MISMATCH line. A caller can refuse to touch assets in the wrong project.
- MCP endpoints carrying credentials in the URL (`user:pass@host`) are refused
  before the first request; secrets belong in headers, never in a URL that error
  text copies. Non-http(s) schemes are refused too.
- Tests: hub suite now covers the credential/scheme guard, one-time Epic URL
  discovery plus the lock, and project reporting with its source.

## 1.27.4 - 2026-12-02

- Fixed: `unreal_python_settings action:"metrics"` printed "the profile does not
  expose this row" because its answer hard-coded `exposed: false`; the metrics
  action never consults the settings service. A metrics answer now omits the
  exposure line, and `show` still reports the real lookup. No profile change was
  involved; the row was always present.

## 1.27.3 - 2026-12-02

- Fixed: `unreal_python_settings action:"metrics"` returned the provenance
  summary but the text renderer dropped it, so a restart looked like the lanes
  were not wired. The renderer now prints the counts and any unverified-mutation
  warning.

## 1.27.2 - 2026-12-02

- Added: `lib/provenance.js`, one listener for the agent/reviewer boundary. It
  folds duplicate and out-of-order tool events onto one call, classifies each
  call as `verify`, `review` or `external`, and refuses to promote a reviewer
  (`agent:pr-reviewer`, "auditor") or a non-agent source into the verification
  lane even when the event claims `mode: "verification"`.
- Added: optional `source` and `mode` fields on `unreal_python_execute` and
  `unreal_mcp_call` (`agent|user|external|agent:<id>`, `inspection|verification|mutation`),
  recorded as one start/end pair per call.
- Added: `unreal_python_settings action:"metrics"` now returns a `provenance`
  summary (verification/review/external/pending, duplicates folded, unverified
  mutations) next to the counters.
- Tests: `test/provenance.mjs` covers one-call folding, duplicate replay,
  out-of-order events, the reviewer exclusion, external mutations, attach/detach
  on a plain emitter, and malformed input. Wired into `npm test`.
- Honest limits: the two lanes are advisory classification, not a permission
  gate; the plugin does not receive DSH's session event bus, so `attach()` is a
  plug point for a logger the host exposes. Reviewer detection is a name
  heuristic; an agent id that hides "review" is treated as an agent.

## 1.27.1 - 2026-12-02

- Fixed: every Monolith RPC was cut at `min(fetchTimeoutMs, 15000)` because the
  client accepted a per-call `timeoutMs` but `lib/monolith.js` dropped it. A
  long audit page or execution envelope died at 15 seconds while its tool
  advertised 90-120 seconds. `rpc()` now forwards both `signal` and
  `timeoutMs`; `executePython` and `runAudit` accept the deadline, and the
  execute tool and audit action pass their own budget minus a margin.
- Fixed: the audit scan never forwarded the agent's cancellation, so a
  cancelled `unreal_project_scout` kept paging. `scanScope`/`checkPaths` now
  thread `signal` (and the deadline) into every page call.
- Tests: new `test/timeouts.mjs` proves a caller deadline longer than the
  client default is honoured, that the default still cuts a slow call (so the
  test can fail), and that a caller signal aborts. Against the pre-fix
  `lib/monolith.js` the first case fails; the suite is wired into `npm test`.
- Honest limit: this bounds each page, not a whole scan. A 500-page audit is
  still 500 separately-deadlined calls; the tool's own deadline is the overall
  bound and it now reports before the transport gives up.

## 1.27.0 - 2026-12-02

- Security: three ways around the R0-R4 classifier are closed. Console commands
  (`execute_console_command`, e.g. `SaveAll` or `QUIT_EDITOR`) are now R4:
  their string argument cannot be read, so they are never treated as reads.
  Dynamic lookup on the Unreal namespace (`getattr`/`setattr`/`vars` of
  `unreal` or `type(unreal.*)`, and `__dict__[...]`) is R4, because a
  runtime-assembled name can reach any mutator. A mutator referenced without a
  direct call (`f = type(X).save_asset`, `X.save_asset.__call__`,
  `functools.partial(X.save_asset)`) is still named, so `save_*`/`import_*`/
  `move_*`/`copy_*`/`duplicate_*`/`rename_*`/`create_*` references are R3 and
  `delete_*`/`destroy_*` references are R4.
- Fixed: `save_directory(...)` had been raised to R4 by the new bare-name rule;
  the class split keeps persisting calls at R3.
- Tests: the execution block in `test/smoke.mjs` now covers the console,
  dynamic lookup, `__dict__`, partial, `__call__` and type-held function shapes,
  and still asserts that ordinary reads stay R0.
- Honest limit: the ladder remains a lexical scan, not a Python sandbox. It
  cannot see every computed callable (for example
  `operator.attrgetter("save" + "_asset")(type(unreal.EditorAssetLibrary))`
  still reads R0), so R0 is not proof that code is harmless; the tool's scope,
  tier and confirmation gates remain the real boundary.

## 1.26.0 - 2026-12-02

- Security: the gateway now enforces the plugin's safety boundary instead of
  forwarding every name it is given. Monolith calls must be on the same
  read-only allowlist as `lib/monolith.js` (`READ_ONLY_TOOLS` +
  `READ_ONLY_ACTIONS`), and `editor_query.run_python` is never forwarded —
  Python execution stays in `unreal_python_execute`, which enforces R0-R4,
  confirmation and verification. Epic calls must start with a read verb and
  contain no mutation verb; everything else is refused. The rules live in
  `lib/mcp-policy.js`.
- Added: `mcpAllowMutations` (default false) is the explicit opt-in for
  mutating gateway calls. It never unblocks Python. The card in the settings
  page carries the same switch and a visible risk warning, so the opt-in is not
  tool-only.
- Added: `mcpTimeoutMs` (default 60000, 5000-110000) is the gateway transport
  deadline. The tool waits 120 seconds, so the configured deadline is reported
  before the tool gives up; the old code silently capped transport at 15
  seconds while advertising 60.
- Fixed: an Epic metadata call that returned `isError:true` was parsed as an
  empty toolset list and reported as reachable. Metadata and every dispatched
  call now fail closed with `tool-error`.
- Tests: `test/mcp-hub.mjs` gained five blocks — Python refused with zero
  tool calls, mutating Monolith refused by default and allowed only on opt-in
  (Python still refused), Epic mutation refused by default with a read call
  allowed, `isError` metadata reported as `tool-error`, and a slow call cut off
  at the configured deadline.

## 1.25.2 - 2026-12-02

- Fixed: `describe` on Epic printed an empty name (`epic/`) because the tool
  output schema had no `name` field. The toolset or tool name is now returned
  and rendered next to the server.
- Fixed: the gateway instructions hard-coded "65 toolsets" from one editor
  session; they now say the live count is whatever `list` reports.

## 1.25.1 - 2026-12-02

- Fixed: the Epic toolset list parser treated indented continuation lines and
  `- ` bullets inside a description as toolsets (the live server wraps long
  descriptions). A real entry must be a single token followed by a colon, so the
  live list now reports 68 toolsets instead of 73 with five non-entries.
- Tests: the fake `list_toolsets` text now includes a wrapped description and a
  quoted continuation bullet, and the parser must return only the two entries.

## 1.25.0 - 2026-12-02

- Added: the editor MCP gateway is built into the plugin. `unreal_mcp` reports
  both endpoints (status), lists Monolith's 32 namespaced tools or Epic
  official's toolsets, returns one tool schema or toolset description, and
  serves the routing/safety instructions. `unreal_mcp_call` performs one call
  on either server; Epic calls are wrapped as `call_tool {toolset_name,
  tool_name, arguments}` because that is the only tool Epic exposes. Epic lists
  tools as `<toolset>.<tool>`, so a fully-qualified name is accepted and the
  gateway strips the toolset prefix before calling (live-verified).
- A profile no longer needs `mcp` rows for Monolith or Epic's
  ModelContextProtocol server: the plugin opens both HTTP connections itself
  (`lib/mcp-hub.js`), sharing `lib/mcp-client.js` with the Obsidian path.
  `DSH_UNREAL_EPIC_MCP_URL` overrides the Epic endpoint.
- A call is never replayed after `session-expired`; the editor may already have
  run it. A closed editor is reported by `status`, never thrown as an error.
- `unreal_mcp` is general-tier, `unreal_mcp_call` is development-tier, so the
  write path keeps the same workspace gate as `unreal_python_execute`.
- Tests: new `test/mcp-hub.mjs` (11 blocks) covers status up/down without
  throwing, both list shapes, both describe paths, both call shapes, the
  missing-toolset refusal, the no-replay rule and unknown servers. README and
  DETAIL describe the gateway; consistency checks include the new tools.

## 1.24.10 - 2026-12-02

- Fixed: the append action reads the mirror settings from the live row, not the
  copy the Host loaded at startup. Turning the mirror off (or on), switching to
  `readwrite`, or changing the writer name now takes effect on the very next
  append, exactly like sync. A live-settings regression test drives the
  registered tool through four transitions (append→off, off→append,
  append→readwrite, writer A→B).
- Fixed: `SETTINGS_NAMESPACES` was declared inside `apply()` while
  `liveMirrorSettings` lived at module scope. Every live read threw
  `ReferenceError` and the catch silently fell back to the boot-time copy, so
  even the 1.24.8 sync fix never actually saw a saved setting. The constant is
  now module scope; the test above would fail on the old layout.
- Fixed: a queue record is confirmed only by its exact `(blockId, hash)` pair.
  Matching the id alone could delete the record of an older version that never
  landed once the vault carried a newer edit of the same block. Successful
  writes in the same run count as confirmation too, and a regression test seeds
  a stale record whose id already exists remotely with a different hash.
- Tests: new `test/sync-concurrency.mjs` holds the sync's first remote read and
  runs a mirror of the same vault note concurrently; it proves the mirror waits
  for the remote lock and that the note ends with exactly one sync marker and
  one mirror marker. The append+sync race test now persists the fake vault and
  asserts both blocks reach it after a follow-up sync.

## 1.24.9 - 2026-12-02

- Fixed: one canonical lock per note. `appendNote` used its own queue while a
  sync locked a queue file, so an append and a sync of the same note could read
  the same tail at once. Both now use `withNoteLock` keyed by the resolved note
  path, sync reads the local note inside that lock (the caller no longer
  snapshots it beforehand), and the remote read → append pair runs under a
  per-vault-note lock shared with the mirror.
- Fixed: the mirror now honours `obsidianAppendTool` exactly like sync. An exact
  configured name is used, a name the vault does not offer is refused, and a
  tool whose description replaces the note is refused with `replace-not-allowed`
  — a mirror only appends. With the setting empty, only an append-named tool
  is auto-detected, never `vault_write`.
- Added: `obsidianAllowReplace` (default `false`). The live vault has no
  revision-conditional write, so a whole-note replace can overwrite an edit made
  in Obsidian between the read and the write. Sync now refuses replace tools
  with `replace-not-fenced` unless the operator opts in; with the opt-in it
  re-reads the note immediately before writing and refuses with `remote-changed`
  when the text moved. That narrows the window; it is not a compare-and-swap and
  the docs say so. A re-read followed the read-before-lock race in `index.js`.
- Fixed: block hashing no longer strips every HTML comment. Only the one
  tags/source/recorded comment this plug-in writes is ignored, so an edit inside
  a user's own HTML comment now changes the recomputed hash and is reported as a
  stale block instead of looking untouched.
- Fixed: the exposed `obsidianMirror` description still said append was "next
  release" and readwrite "reserved"; it now describes 1.24.8/1.24.9 behaviour.
- The settings card gained the "Allow whole-note replace (risky)" switch.
- Docs: the per-note queue is documented as a failure ledger, not a retry
  scheduler — retries happen on the next sync, and `nextAttemptAt` is advisory.

## 1.24.8 - 2026-12-02

- Fixed: a tool refusal is a failed write, not a success. The vault reports a
  refused write as `isError: true` in a normal MCP result, and the client never
  throws for that; sync counted the block as appended and then deleted its queue
  record, and mirror reported `ok: true`. Both now answer `ok: false` with reason
  `append-refused`, keep the queue record, and never report the block as
  appended. A failed read also stops the operation instead of writing blind.
- Fixed: repeated failures advance one queue record instead of appending a
  duplicate every sync (`attempts` 1 → 2 → 3 → dead), and records that are not
  confirmed remotely are written back, including dead ones, so a refused block
  leaves evidence instead of disappearing.
- Fixed: a local note larger than the 1 MB read limit is refused with
  `local-note-truncated` before any write, and the tool result reports
  `truncated: true`. Before this the tail of a truncated note looked local-only
  on every sync, so a write could duplicate it repeatedly.
- Fixed: the client was given `settings.apiKey`, which is always `undefined`
  (`obsidianSettings` exposes `key`), so the API key was never redacted from
  transport errors. Both sync and mirror now pass `settings.key`; the existing
  short-secret policy is unchanged (any non-empty secret is redacted).
- Fixed: `parseBlocks` recomputes the block hash from the text the note actually
  holds instead of trusting the marker. A block edited by hand now reports a
  conflict and `stale: true` instead of matching silently; the sync result also
  carries `staleMarkers`.
- `test/sync-gate.mjs` and `test/mirror.mjs` cover every refusal path above
  (isError write, failed read, truncation, queue dedupe, edited block, redaction).

## 1.24.7 - 2026-12-02

- Fixed: the first sync of a note the vault has never seen no longer fails with
  `remote-read-failed`. The live vault answers a plain `vault_read` for a missing
  path with `isError: true` and `File not found: <path>`; sync now treats exactly
  that answer as an empty remote note and writes the local blocks, while any other
  read error still refuses. Live-proven: first sync created the note with one
  block, a second append added exactly one more, both texts survived, and the test
  note was deleted afterwards.
- Fixed: `unreal_knowledge_note` now writes blocks with the v2 fence
  (`<!-- dsh-block:v2 id=... hash=... -->`). Before this, the append tool wrote
  plain Markdown, so a note the tool created had no block identities at all and
  sync silently appended nothing (`appended: 0`). The visible note text is
  unchanged; the fence line sits above each block.
- Changed: the block format lives in `lib/block-format.js`, shared by the writer
  (`lib/knowledge.js`) and the reconciler (`lib/blocks.js`) without a module
  cycle; `lib/blocks.js` re-exports it for existing callers.
- `test/sync-gate.mjs` covers the missing-note first sync and still proves the
  exact-name, replace/append and refusal paths.

## 1.24.6 - 2026-12-02

- `obsidianAppendTool` is trusted by exact name again: `verifyAppendCapability`
  accepts a name the vault actually offers instead of vetoing it with the
  append-name heuristic. The heuristic now runs only when the setting is empty
  (auto-detect), and only over tools whose name promises an append. Live failure
  this fixes: the vault offers `vault_write`, sync answered 'the configured
  obsidianAppendTool "vault_write" was not offered by the vault'.
- The write shape now follows the tool's own description, not the operator's
  choice of name: `vault_append` ("Append content") receives one block per call,
  while `vault_write` ("Create or overwrite") receives the whole note in one call,
  so existing vault text and previously written blocks are preserved. Live probe
  on 2026-12-02: `vault_write` kept only `BBB` after writing `BBB` over `AAA`;
  `vault_append` produced `BBB` followed by `CCC`.
- A read answer is unwrapped before any block parsing: the tested vault returns a
  JSON document whose `content` field is the markdown, and parsing the envelope made
  every block look unmirrored (nothing imported, local blocks re-appended each sync,
  and a replace-mode write would have put the JSON into the note). `noteTextOf`
  extracts the note text; a plain markdown answer passes through unchanged.
- The connection `test` report recommends the append-named tool when a vault
  offers both `vault_append` and `vault_write`, so the setting defaults to the tool
  that appends.
- A sync result carries `writer` and `writeMode` alongside `appended`.
- New `test/sync-gate.mjs` (fake vault): exact-name trust, one-call replace with
  the whole note, per-block append, not-offered/missing-params refusals, and
  empty-setting auto-detect refusing an overwrite-only vault.
- The settings card shows the write-tool field again and offers `append` and
  `readwrite` mirror modes. The card had drifted from the schema: it had no
  `obsidianAppendTool` control and `off` was its only mode, so the field stayed
  invisible on the page even though the tool and the schema accepted it.
  `test/client.mjs` now asserts the control, its `vault_append` placeholder, and
  all three modes, so the page cannot silently lag the schema again.

## 1.24.5 - 2026-12-02

- `action:"sync"` reads `obsidianMirror` and `obsidianAppendTool` from the live settings
  row instead of the copy loaded at start-up. A value saved on the card used to be
  invisible to the running session, so sync refused with `mirror-not-readwrite` even
  though the row said `readwrite`.

## 1.24.4 - 2026-12-02

- Retag of the 1.24.3 change with a manifest that matches it: `obsidianMirror`
  accepts `readwrite` again and `obsidianAppendTool` exists, so sync can actually be
  turned on instead of refusing for a setting that could not be set.

## 1.24.3 - 2026-12-02

- `obsidianMirror` accepts `readwrite` again: the "not-implemented" guard was a
  leftover from before sync existed, and it made the setting impossible to turn on.
- New `obsidianAppendTool` setting (config, the settings tool and a reset entry): the
  name of the one vault tool sync may append with. Empty stays a refusal, so an
  unnamed tool is never guesswork.
- 1.24.2 was tagged before this manifest bump landed; 1.24.3 carries it.

## 1.24.1 - 2026-12-02

- Release repair: the 1.24.0 changelog section was appended at the bottom of the
  file instead of the top, so `test/consistency.mjs` (package version equals the
  newest heading) failed on CI after the tag was cut. The section now sits first,
  the invariant passes, and the release is tagged again.

## 1.24.0 - two-way reconciliation for the Obsidian mirror

- `lib/blocks.js` gives every knowledge block a stable UUID and a short content
  hash, so "the same block" no longer means "the same whole-note text". Old notes
  are never migrated; their legacy `dsh-block:` markers are counted and used only
  as a dedupe signal, never as proof of a v2 pair.
- `lib/sync.js` reconciles a note in both directions under one per-note lock:
  remote-only blocks are imported verbatim, local-only blocks are appended to the
  vault, and an id that exists on both sides with different text is reported as a
  conflict entry instead of being silently resolved.
- Fail closed: a sync without a read capability, without an operator-confirmed
  append tool, or with a failed read is refused. Nothing is trusted because its
  name looks appendable.
- A per-note queue under `<knowledge dir>/.mirror-queue/` holds only local blocks
  still waiting for their remote append. Three attempts in total with 1 and 5
  minute delays, a valid partial record is recovered, an invalid one is
  quarantined, and the record is deleted once the pair is confirmed remotely.
- `unreal_knowledge_note` gained `action: "sync"`; the tool count is unchanged.

## 1.16.3 - 2026-12-01

- `readNote` no longer buffers the whole note: it opens the file, stats it, and
  reads at most the 1 MB it returns. A 5 MB note used to be read into memory to
  keep 1 MB of it; a live check now returns exactly 1,000,000 bytes with
  `truncated: true`.## 1.16.2 - 2026-12-01

- Every docstring is escaped, not just three of them: the toolset class, the
  editor-script module and `main()`, the MCP handler summaries and their `Args:`
  blocks, and the generated test class. `docstringText()` now escapes backslashes
  and every double quote, so a `"""`, a trailing `\` or a trailing `"` in a
  description cannot end the string early. `test/docstring-parse.mjs` proves it
  by running three styles over three awkward strings through CPython's `ast.parse`.
- The MCP handler module no longer embeds its descriptor JSON in a raw
  triple-quoted string; it uses a JSON string literal, which is also a valid
  Python literal and cannot be closed by the descriptor text.
- `resolveWriteTarget` follows links: a symlink inside the project that points
  outside it is refused, so an audit report cannot be written outside the project
  directory. `test/regressions.mjs` creates a junction and proves the refusal.
- The risk ladder reads the plain destructive forms too: `Path('x').unlink()`,
  `os.rmdir()`, `shutil.move()`, `__import__('os')…`, `eval`/`exec`/`importlib`,
  and `getattr(obj, 'delete_asset')(…)` are inferred as R4 instead of R0.
- `publish.yml` runs a `test` job first (`needs: test`) and both jobs are limited
  to tag refs, so a manual dispatch from a branch can no longer publish.## 1.16.0 - 2026-12-01

- Aborted calls are their own outcome. A caller signal now cancels the HTTP
  request (`AbortSignal.any`), and the failure is reported as `aborted`, not as
  "the editor is not answering".
- Path matching folds `..` segments and keeps its case on Linux, so a workspace
  root is not silently admitted or refused by spelling.
- `findProjectFile` walks up to the project root instead of looking only at the
  directory it was given.
- Text that goes inside a Python docstring cannot close it any more: triple
  quotes become single ones and backslashes are escaped.
- A note is cut by bytes, not characters, when it exceeds the read cap.
- One documentation page is fetched once even when several symbols are read from it.
- `unreal_python_syntax` reads at most 25 symbols per call and reports every
  skipped or failed symbol individually instead of failing the whole call.
- The npm package no longer ships `test/`, and `engines.node` is `>=20.3` because
  `AbortSignal.any` needs it.
- New: `npm test` runs all three suites; a CI workflow runs them on every push
  and pull request for Node 20 and 22 on Linux and Windows; `SECURITY.md` names
  the trust boundary.## 1.15.2 - 2026-12-01

- The 1.15.1 CI run failed on one assertion that assumed Windows path syntax: `D:/elsewhere` is not absolute on Linux, so the outside-target case now uses the platform temp directory with `path.join`. No shipped behaviour changed; 1.15.1 was never published.

## 1.15.1 - 2026-12-01

External review fixes. Every item below was reproduced in the source before it was
changed; the regression tests that would have caught it are in `test/smoke.mjs`.

- `exclude` now gates the development tier even under `scope: anywhere`. The
  documented "everywhere except these folders" setup registered the tools with no
  condition at all, so a non-Unreal workspace still saw the development tools.
- A failed Monolith handshake no longer poisons the client: the rejected promise is
  cleared, so an agent that starts before the editor retries instead of reporting
  "not reachable" for the rest of the session.
- The audit `outputPath` / `summaryPath` writes are confined to the project
  directory. A tool documented as read-only could previously create folders and
  overwrite files anywhere the process could write.
- The audit pager advances by the page it actually received. A requested chunk
  larger than the 200-asset clamp skipped assets, a non-positive chunk crawled or
  stepped backwards, and an empty page now fails loudly instead of looping.
- `unreal_python_settings` moved to the development tier, so the settings that
  decide where the tier applies are not reachable from a workspace the tier is
  absent from. The plugin card still edits the same row with no gate.
- `callReadOnly` fails closed: `editor_query` without a named action, or with a
  non-string action, is refused instead of reaching the server.
- The risk ladder recognises ordinary destructive and persisting APIs it used to
  accept as R0: any `delete_*` / `destroy_*`, `save_*`, `os.unlink` / `os.system` /
  `os.popen`, `shutil.move` / `shutil.rmtree`, `subprocess`, stream `.write(` and
  `open(..., "a")`.
- `__pycache__/` and `*.pyc` are ignored, and the stray stub `.pyc` is untracked.
- Docs: the two-tier table lists all eleven tools, the config table is no longer
  split by a paragraph and gains `knowledgeEnabled` / `knowledgeDir`, the prompt
  section names every tool in both scope variants, and the layout note no longer
  says "the four tools".

## 1.15.0 - 2026-12-01

- `unreal_project_scout` `action: "audit"` now pages through a whole scope
  instead of stopping at 200 assets. The envelope reports `discovered` and the
  Host keeps asking until every package is measured or listed as failed, so the
  answer carries `coverage` (`discovered`, `measured`, `failed`, `pages`,
  `complete`, `truncated`) that can be checked instead of trusted.
- Duplicate package paths are rejected and counted, failing assets are listed
  with their error, and `/Game` dependency paths that `does_asset_exist` cannot
  resolve are reported as `unresolved` rather than counted as edges.
- Both deliverables now carry scan coverage, class inventory with disk bytes, the
  fan-in/fan-out distribution (min/p50/p90/p99/max), a derived investigation
  threshold (99th percentile by default) instead of a hard-coded 25,
  self-references, redirectors, packages without a file, and per-metric
  provenance.

## 1.14.0 - 2026-12-01

- `unreal_project_scout` gained the read-only `audit` action. It asks the Asset
  Registry for hard and soft dependencies, referencers, fan-in/fan-out, on-disk
  package bytes and the loaded flag for up to 200 assets under the given content
  folders, and can write both Phase A deliverables itself (`outputPath`,
  `summaryPath`).
- `dependency_options` is a struct, not a bitmask: a live probe showed an
  all-false `AssetRegistryDependencyOptions` returns every reference (115 assets,
  3185 edges, identical to all-true), and an int is refused by nativization. The
  envelope therefore asks for hard and soft separately and reconciles them
  (live: 1558 hard + 250 soft = 1808 combined, overlap 0).
- Level packages are sized from their `.umap` when no `.uasset` exists
  (`/Game/ProjectContent/Test.umap`, 74 457 667 bytes), and folder roots that
  `get_assets_by_path` returns are skipped instead of being audited as assets.
- `diskBytes` is on-disk file size with `diskFile` provenance; it is never
  presented as runtime memory.
## 1.13.3 - 2026-11-30

- The execution envelope now drops its namespace (`_upapi_ns.clear()`) in a
  `finally` before printing its result, so no UObject the code left behind stays
  reachable from Python after the call returns. A Python-held object that outlives
  the object it points at is the classic `PythonScriptPlugin` access violation:
  the editor keeps running and dies a few seconds later inside `python311` frames.
- `run_python` is now called with `clean_globals: false`. The envelope owns its own
  namespace, so clearing the shared global namespace bought nothing and could
  destroy state other editor plugins rely on.
- The generated toolset notes warn against unregister/re-register cycles for the
  same UClass in one session (UE 5.8 5.8 crash report
  `UECC-Windows-6B36342448E788E4759C70A844586372`), and suggest
  `unreal.ToolsetRegistry.reload_module()` instead.
- This is a hardening change, not a proven fix for the three editor crashes of
  2026-11-30: their stacks run through Monolith's `run_python` handler, and one of
  them logged this envelope completing five seconds before the fault.

## 1.13.2 — 2026-11-30

Verification expressions are now evaluated by a restricted interpreter, and every graph edge has both endpoints.

- The `expect` half of an execution is no longer handed to Python's `eval`. The
  envelope parses it and walks it with a small interpreter whose grammar is
  literals, values the run computed, `and`/`or`/`not`, comparisons, arithmetic,
  container literals, indexing, a fixed set of pure builtins and an allowlist of
  read-only Unreal queries (`unreal.EditorAssetLibrary.does_asset_exist`,
  `unreal.EditorAssetLibrary.list_assets`). Aliases, dictionaries of callables,
  `getattr`, subscripts and computed targets are refused before anything is called,
  so `mut = unreal.EditorAssetLibrary.delete_asset` then `mut(...)` can no longer
  ride in behind the risk classifier.
- The expect only sees values, never callables: the verification context is a copy
  of the run's non-callable values, so a name created by the code cannot become a
  callable in verification. A failed run still never evaluates its expect.
- `unreal_project_scout` reference walks insert relationships atomically: a node or
  an edge joins the graph only when every endpoint stays inside the 200-node and
  500-edge caps, so no returned edge can point at a node the result omitted, and
  `direction: "both"` obeys the same rule.
- Tests now run the generated envelope through a real Python interpreter against a
  stub `unreal` module (`test/verify-policy.mjs`, 16 envelopes) and cover the graph
  capacity fixtures with the endpoint invariant (`test/smoke.mjs`).
- Documentation: the DETAIL configuration table lists `monolithUrl`, `engines`,
  `knowledgeEnabled` and `knowledgeDir`; the two overlapping knowledge sections are
  one accurate section about the on-by-default, pre-filled storage; the execution
  section states the trust boundary (the code is not sandboxed, the verification
  stage is). README distinguishes the allowlisted read tools from the controlled
  execution path instead of claiming there is no write path at all.
## 1.13.1 — 2026-11-30

- **Security: the expect expression is no longer a hole in the risk ladder.**
  Inference now scans the code *and* the expect, so a destructive predicate raises
  the class and needs `confirm: 'apply'`. Independently, the envelope parses the
  expect as an expression and refuses imports, lambdas, walrus, `eval`/`exec`/
  `open`/`__import__`, any call to a mutating attribute name, and any call of a
  call's result. Both layers are policy, not a sandbox — an audit reported the
  bypass and this is the fix.
- **Safety: a failed run no longer evaluates its expect.** Nothing to verify means
  nothing to execute.
- **Fix: the reference graph enforces its caps while appending.** One asset with a
  thousand references now returns at most 200 nodes / 500 edges with
  `truncated: true` instead of the whole response. A 1000-reference fixture
  asserts the cap.
- **Docs:** README no longer claims the plugin avoids the live editor, the install
  section no longer pins `1.0.0`, the settings row names the knowledge fields, and
  DETAIL no longer says `search`/`references` are absent.

## 1.13.0 — 2026-11-30

- `unreal_project_scout`: `references` walked up to `depth` 3 in one `direction`
  and returned the graph (nodes with hop, edges, calls, truncation).
- `unreal_python_execute`: the code and its `expect` share one namespace, so a
  predicate can read a variable the code defined (it could not before).

## 1.12.0 — 2026-11-30

- Configurable knowledge storage: `knowledgeEnabled` and `knowledgeDir` with a
  per-OS default folder, a GUI section (enable, folder, "Use default location"),
  directory creation on first append, and containment that follows symlinks.
- The settings tool can change both knowledge fields; the card form resets them
  with "Reset to defaults".

## 1.11.0 — 2026-11-30

- `unreal_project_scout` gained `search` and `references`, both pinned against the
  live index schema; `find_by_type` normalisation learned `package_path`.

## 1.10.0 — 2026-11-30

- `unreal_knowledge_note`: append-only Markdown notes with tags and a source,
  confinement to `knowledgeDir`, and a refusal for names with `..` or an absolute
  path.

## 1.9.0 — 2026-11-30

- `unreal_project_scout` (`type`, `stats`): project counts and index health from
  Monolith, with provenance labels and an outage reported instead of an empty
  project.

## 1.8.0 — 2026-11-30

- `unreal_python_execute` and the R0-R4 ladder: declarations are checked against
  what the code visibly does, R3/R4 need `confirm: 'apply'`, R2 and above need an
  `expect`, and a successful run with a failing expect is reported as
  `NOT verified`.
## 1.7.0

- Browser half (`client.js`): the bundle now ships a configuration page. The
  Plugins page renders it on the bundle's own detail page through the
  `plugins.bundle.config` slot, keyed by the bundle package name, so the scope
  setting no longer needs a hand-written profile patch.
- The page edits the Host settings namespace of the bundle's row
  (`unreal-python-api`) through the shared `configForms` service: one revision-fenced
  `mutate()` writes `scope`, `workspaces` and `exclude` together, and "Reset to
  defaults" clears them so each falls back to its schema default.
- The page registers through `configForms.whileServed`, so a deployment that does
  not serve that namespace shows no form at all.
- `test/client.mjs` drives the real browser artifact with a stand-in module loader
  and React: module id, declared services, the slot key, the generated write ops,
  the rendered controls (select, two text areas, two buttons), and the disabled
  state of a read-only profile.
- A running session keeps the tool list it started with; a saved scope applies to
  new sessions (restart `dsh web` to be certain).
# Changelog

## 1.6.0 — 2026-11-30

- New general-tier tool `unreal_runtime_capabilities`: it asks the running editor
  whether named Python symbols exist **there**, which is a different question from
  "is this symbol documented for this engine version". It reports the editor's
  Python version, how many public attributes the `unreal` module loads, the
  resolved kind of each requested symbol, and the registered toolset count.
- The honesty rule is part of the tool: a missing symbol is reported as missing
  with the editor's own error text, and absence is explicitly **not** proof that
  the API does not exist — Unreal exposes many submodules lazily, so a class can
  be absent until something imports it.
- Safety: `editor.run_python` stays off the client's read-only allowlist. The only
  caller is `runProbe`, which refuses any script that does not start with the
  plugin's fixed marker, so the editor-side Python surface is one reviewable probe
  and requested symbol names travel as JSON data, never as code. The probe script
  is bounded to 25 symbols, and the requested/parsed counts are reported.
- Two defects found by the new tests and fixed: two output entries without a
  trailing newline were concatenated before the result line was searched for
  (`join('')` → `join('\n')`), and the toolset overflow count is now normalised to
  the boolean the schema declares.

## 1.5.0 — 2026-11-30

- The configuration is now a real GUI form. The Host projects a plugin's
  `Config` schema into a form, and that form needed two things this package was
  missing: a description per field (it becomes the help text) and a constrained
  `scope`. Every one of the twelve fields now carries one, and `scope` is a
  three-way choice (`anywhere` / `unreal-project` / `workspaces`) instead of a
  free-text string, so it renders as a select and an invalid value is refused at
  load with `$.scope expected "anywhere" | "unreal-project" | "workspaces"`.
- No behaviour change: the defaults, the scope gate and the tools are untouched.

## 1.4.0 — 2026-11-30

- Two new general tools, so the plugin knows *which* engine it is talking about
  before it answers API questions:
  - `unreal_engine_detect` reports three separate answers — the `.uproject`
    `EngineAssociation`, the resolved installation's `Build.version`, and the
    running editor — plus whether Epic publishes Python API documentation for
    that version. Disagreement is reported as a conflict; no source overwrites
    another.
  - `unreal_project_inspect` returns a read-only inventory: the modules and
    plugins the project declares, the source and `.uplugin` files present on
    disk, and the asset/symbol counts the running editor indexed through
    Monolith. Declared facts and indexed facts are labelled with their
    provenance; without an editor the indexed half is `null` with the
    connection error and nothing is substituted.
- The editor is reached only through Monolith (`monolithUrl`, default
  `http://127.0.0.1:9316/mcp`) over a read-only allowlist. There is no second
  bridge and no automatic provider fallback: an unreachable editor is an error,
  never a silent empty result.
- `engines` (a list of installation roots) is read for the version each root
  actually is; a root without a readable `Engine/Build/Build.version` is named in
  the tool's `notes` instead of being dropped.
- Project inventory understands both Unreal source layouts — one directory per
  module and the flat `Source/<Module>.cpp` form some game modules use — and searches
  plugins to depth 6.
- Fixed a `ReferenceError` in `lib/engine.js` (the editor version parser was
  called under a name the module never imported), which had silently turned a
  reachable editor into an error branch.

## 1.3.0 — 2026-11-30

- New `exclude` setting: a list of directories that never get the development
  tier, in **every** `scope` mode. `scope: anywhere` plus `exclude` now means
  "everywhere except these roots", which is how a non-Unreal workspace such as a
  Shopify app stays clean without naming every included project. An exclusion
  also beats `unreal-project` detection and an inclusion list, and it is checked
  without touching the filesystem.
- Fixed the generated registry import. UE 5.8's `toolset_registry` package
  exports `tool_call`, `tool_raising_exceptions` and `reload_module` — it does
  **not** export a `toolset_registry` object, so `from toolset_registry import
  toolset_registry` failed with `ImportError`. The default is now
  `from toolset_registry import tool_call` with `@tool_call`, and an explicit
  `registry_import` of a module/object still yields the `@<name>.tool_call` form.
  Verified against `Engine/Plugins/Experimental/ToolsetRegistry/Content/Python`.
- The build notes now say a Python-defined toolset registers as
  `PythonTypes.<ClassName>_<hex>` and how to look the name up.
- Proven end to end inside a running UE 5.8 editor: the generated toolset
  registered as `PythonTypes.UnrealPythonApiSmokeTools_0x19CC95C7` and
  `unreal.ToolsetRegistry.execute_tool(<name>, 'list_assets',
  '{"folder": "/Game/ProjectContent"}')` returned `{"returnValue":[...]}` with 1 370
  asset paths, with `error == ''`.

## 1.2.0 — 2026-11-30

- Split the tools into two tiers. **general** — `unreal_python_tools_list`,
  `unreal_python_search`, `unreal_python_syntax` — register unconditionally and
  are offered in every workspace. **development** — `unreal_python_tool_builder`
  — is admitted only inside `scope`, so a normal workspace keeps the lookups and
  the code-generating tool appears only where you develop. `scope: anywhere`
  (the default) still offers everything everywhere.
- The prompt section now names the general tier and says where the development
  tier applies instead of implying all four tools behave alike.
- Tests assert the tier split: three unconditional tools, exactly one gated, and
  the gated one is the builder.

## 1.1.1 — 2026-11-30

- Fixed the test suite on a machine without the harness packages: the export,
  configuration and `apply()` checks now run only when `@deepseek-ai/dsh-tools`
  and `@deepseek-ai/schemastery` resolve, and the data-path checks always run.
  `v1.1.0` was tagged but its publish run failed before reaching npm, so 1.1.1 is
  the first published 1.1.x.

## 1.1.0 — 2026-11-30

Workspace-specific activation.

- Added `scope` (`anywhere` | `unreal-project` | `workspaces`), `workspaces`
  and `projectMarkers`. With a non-default scope the four tools are registered
  behind a step-time activation condition, so they only appear in the model's
  tool list inside the configured workspaces or an Unreal project.
- The system-prompt section now states where the tools are admitted instead of
  implying they are always available.
- `lib/scope.js`: segment-aware, case-insensitive path matching, `.uproject`
  ancestor detection with configurable markers, a ten-second per-directory
  cache, and a gate that rejects rather than throws.
- Tests: workspace matching (including a shared-prefix sibling such as `PROJECT2`),
  Unreal project detection in a temporary directory, a custom marker list, the
  failing-lookup path, and the plugin module's exports plus configuration
  defaults.
- Fixed: the tool builder advertised a single-tool shortcut (`tool_name`,
  `tool_description`, `tool_parameters`, `tool_returns`, `tool_symbols`) that
  the handler never read, and `tools` was required — so a one-tool call was
  rejected before it ran. `tools` is now optional, the shortcut is implemented,
  and a shortcut without `tool_description` fails with a plain message.

## 1.0.0 — 2026-11-30

First release.

- `unreal_python_tools_list` — enumerate the published Unreal Python 5.8 surface,
  a namespace's direct members, or one kind of symbol, with documentation links.
- `unreal_python_search` — rank 66,849 inventory symbols (exact, member-name
  prefix, substring) and filter by kind or parent.
- `unreal_python_syntax` — read the exact signature, description, parameter table
  and return type from Epic's published documentation page for a symbol.
- `unreal_python_tool_builder` — scaffold a tool from an intent plus verified API
  symbols in four styles: `toolset` (ToolsetRegistry toolset class with its test
  module), `editor_script`, `mcp_tool` (MCP tool descriptors in JSON plus the
  Python handler module that serves them), and `dsh_tool` (a DSH plugin tool
  module built on `defineTool`, with a Node test module). Unverified symbols are
  reported instead of being written into the code.
- Inventory downloaded from Epic's `objects.inv`, cached locally, refreshed every
  24 hours by default.
- Published from a `v1.0.0` tag through GitHub Actions with npm provenance;
  `latest` on npm since 2026-11-30.

## 1.23.4 - 2026-12-01

- Truth repair on the mirror, found by an external review of the shipped 1.23.3:
  the append path called mirrorNote without importing it (ReferenceError after the
  local write), the marker was computed and compared but never sent, the remote
  path dropped the .md suffix appendNote adds, and the append capability came
  from a row object whose field is name, not tool, so the write went nowhere.
- The test suite could not see any of this because its fake vault never stored
  content; test/mirror.mjs now includes a storing vault where the second append
  of the same block must be skipped.

## 1.23.3 - 2026-12-01

- The Obsidian mirror now writes to the SAME workspace-scoped vault path that
  the connection test reports (DSH/Unreal/<workspace slug>). Before this it used
  the raw configured path, so a scoped workspace could mirror into the shared
  folder while the test claimed otherwise.

## 1.23.2 - 2026-12-01

- Docstring: the mirror uses an append-only tool. The live server also offers
  vault_write, which creates OR OVERWRITES a note, so mirroring through it would
  replace the note; it is refused unless an append tool exists.

## 1.23.0 - 2026-12-01

- `obsidianMirror: "append"` now mirrors a knowledge block to the vault. The block
  carries a content-addressed marker (`<!-- dsh-block:<sha256:16> -->`), the remote
  note is read first, and a repeat is skipped as `already-mirrored`; without a read
  capability the mirror refuses instead of appending blind, and a create-only tool
  is never used because it can overwrite the note. Local storage stays
  authoritative and a mirror failure is reported, never thrown.
- Measured: `MIRROR SMOKE OK` covers write, skip, refuse and failure.

## 1.22.3 - 2026-12-01

- **A page-budget stop returns a partial answer instead of throwing.** 1.22.0
  documented `complete: false, truncated: true` for a scan that ran out of budget,
  but the code still threw `audit-incomplete` and hid the checkpoint it had just
  written. It now returns the rows it measured, sets `complete: false`,
  `truncated: true` and a `reason` naming how far it got and that a resume
  continues from the checkpoint. Proven live on TDA over
  `/Game/HOPTRENDY/Achievements`: run 1 measured 2 of 5 packages in 2 pages with
  one enumeration; run 2 resumed from index 2 and finished 5 of 5, again with one
  enumeration.

## 1.22.2 - 2026-12-01

- **The documentation cache is keyed by engine version.** The plugin documents
  exactly one version (`DOCUMENTED_VERSION = '5.8'`) and stores its inventory as
  `unreal-python-objects-5.8.inv`, so a future 5.9 download can never overwrite the
  5.8 file that a project still needs. `loadInventory` reports the version it read
  back as `documentedVersion`, and the cache filename is a pure function
  (`cacheFileName(version)`) that the tests pin.
- Epic publishes no inventory for the other version paths — they answer with an
  HTML shell — so a project on 5.4 gets `unavailable_for_version` from
  `unreal_engine_detect` rather than a guessed or borrowed index.

## 1.22.1 - 2026-12-01

- **Counters for the things a user can act on.** A new process-lifetime counter
  set records inventory cache hits and misses, Monolith timeouts and expired
  sessions, audit pages and resumes, and execute calls whose expectation was not
  verified. Names are a fixed vocabulary, the map is capped (surplus names are
  counted as overflow rather than lost), and every method swallows its own
  failure — telemetry can never break the call it measures.
- The counters are read with `unreal_python_settings action: "metrics"`, so the
  model-facing tool count stays at eleven. Nothing is sent anywhere: the values
  live in the plugin process and reset when it reloads.

## 1.22.0 - 2026-12-01

- **The audit enumerates once, not 451 times.** `unreal_project_scout` with
  `action: "audit"` now asks for a manifest of the scope (sorted, de-duplicated
  package paths plus a SHA-256 of that list), then measures explicit name
  batches in that order. On TDA the same scope went from 451 re-enumerations
  (40,681,553 registered-asset enumerations for 90,197 rows, 254 s) to a single
  enumeration; `coverage.measures.enumerations` reports the number instead of
  leaving it implicit.
- **An interrupted scan can be resumed.** The envelope appends each page to
  `<project>/Saved/UnrealPythonApi/audit/…ndjson` and advances its pointer only
  after the rows are on disk, so a crash costs one page. `checkpoint: false`
  keeps a scan in memory, `resume: true` continues after the last committed
  page when the manifest digest matches, and the answer says
  `resumedFrom.index` plus `wasCheckpointResumed`. A checkpoint whose schema or
  digest does not match is refused by name, never merged.
- **A partial scan says so.** Running out of page budget reports
  `complete: false, truncated: true` with the reason, instead of returning a
  shorter report that looks finished.
- **Two runs can be compared.** `baseline` takes an earlier report from inside
  the project and returns `compare` — added, removed, class changes,
  dependency-growth proxies and a disk-byte delta over packages present in both
  runs. Two different manifest digests answer `comparable: false` instead of a
  misleading diff.
- New `checkpoint`, `resume` and `baseline` parameters on the scout tool; the
  checkpoint directory is fixed by the plugin and never accepted from a caller,
  so a report cannot be pushed outside the project.

## 1.21.2 - 2026-12-01

- **Empty audit scope**: a scope with zero assets used to hit the "made no progress"
  guard and fail with `audit-incomplete`. It now returns a valid, complete audit with
  zero rows, zero failures and one page, and a regression fixture covers it.
- **Publish gate**: `publish.yml` now runs `npm test`, the same complete suite as CI,
  so the release consistency check is part of the tag's gate instead of a hand-copied
  list that omitted it.
- **Documented tiers**: `docs/DETAIL.md` now names all eight general tools and all
  three development tools, and `test/consistency.mjs` parses those two lines and
  compares them tool-for-tool with the `registerGeneral` / `registerDevelopment`
  calls, so a stale tier list fails the suite.
- A caveat kept explicit: `coverage.stable` detects a count change, not a change of
  membership at the same count. It is a drift signal, never proof of an immutable
  registry snapshot.

## 1.21.1 - 2026-12-01

- **Audit pagination**: a page's offset now advances by measured rows *plus* failed
  entries. A failed asset used to be requested again on the next page, which could
  duplicate work, burn the page budget and end in `audit-incomplete` on a scan that
  was making progress.
- **Coverage drift**: the first discovered count is kept; a later page that reports a
  different registry size sets `coverage.stable: false` and records
  `discoveryDrift { first, later, page }` while the scan counts against the larger
  total.
- **Listing by kind**: `total` is now the filtered count, so a methods-only listing
  no longer reports every direct member or a false `truncated`. `counts` still
  summarises all direct members.
- **Notes**: appends into one note are serialised per path, so concurrent blocks can
  no longer interleave their separators.
- **Release consistency**: new `test/consistency.mjs` (version == changelog, every
  registered tool documented in README and DETAIL, scout actions == the implemented
  list, development tier == the registerDevelopment calls, `files[]` ships
  `lib`/`docs`/`profiling`/`client.js`). CI now runs `npm test` instead of a hand
  copied list, so a suite cannot be added locally and forgotten there.

## 1.21.0 - 2026-12-01

- Notes and mirrored Obsidian blocks are **workspace-scoped by default**:
  `knowledgeDir` and `obsidianVaultPath` each resolve to
  `<configured>/<workspace>-<8 hex digest>`, so two projects that share one notes
  root or one vault can never append into each other's note. The digest comes from
  the normalised workspace path, so two folders both named `TDA` stay apart.
- New setting `workspaceScopedStorage` (default `true`), on the card as "Keep each
  workspace in its own folder", settable through `unreal_python_settings` and reset
  with the rest. `action: "test"` now reports the resolved `vaultPath` and the
  workspace it used.
- Existing notes stay where they are; nothing is migrated or deleted.

## 1.20.4 - 2026-12-01

Audit follow-up (P1/P2 findings, each reproduced in the source first):

- MCP session lifecycle: the initialized notification now carries `Mcp-Session-Id`;
  a forgotten session is detected from the server's own wording, the cached
  handshake is dropped, and only idempotent methods (`initialize`, `tools/list`,
  `ping`) are replayed. A `tools/call` is never repeated — it reports
  `session-expired` because the tool may already have run.
- JSON-RPC response ids are checked; a reply for another id is a protocol error.
- Redaction covers every non-empty secret, including short ones.
- `unreal_python_settings` validates `action` against `show|set|reset` before it
  touches the row; an unknown action can no longer fall through to a write.
- `obsidianMirror` accepts only `off` and answers `not-implemented` for `append`
  and `readwrite`, so a stored mode can no longer imply writing that does not exist.
  The settings UI only offers `off`.
- The tool description, README and the card agree on the tested auth shape:
  `Authorization: Bearer`; `x-api-key` is named as the alternative.
- New `test/session.mjs` (session echo, recovery, no tool replay, id mismatch) and
  a short-secret redaction assertion.
## 1.20.3 - 2026-12-01

- The MCP client keeps the session. A stateful server issues `Mcp-Session-Id` with the
  initialize reply and answers "Bad Request: Server not initialized" to every later
  call that does not echo it, which is exactly how the Obsidian bridge behaved.
## 1.20.2 - 2026-12-01

- The MCP client now reads server-sent-events replies. The Obsidian bridge answers a
  plain initialize with an `event: message` / `data: {...}` stream, and the old
  `JSON.parse` on the whole body reported a working server as
  "answered something that is not JSON-RPC". `decodeMessage` accepts both shapes and
  prefers the message that carries an id.
- `unreal_python_settings show` masks the Obsidian key. `describe()` returns the
  stored value verbatim in this build, so the tool now prints `obsidianApiKey: "***"`
  plus `obsidianApiKeySet: true` instead of the secret.
- A stored 401 is explained: this Obsidian build wants `Authorization: Bearer <key>`
  and rejects `x-api-key`; README, DETAIL and the card hint say so.
## 1.20.1 — 2026-12-01

- `unreal_python_settings` can now write the seven Obsidian fields too, so the
  connection can be set without the card. An empty `obsidianApiKey` never clears a
  stored key; an empty URL or vault path clears that field.
- The card no longer reports a successful save as refused. `ConfigPageForm.mutate`
  resolves with nothing on success and throws on refusal, so only an explicit `false`
  means refused; treating `undefined` as refusal kept the page dirty and hid the save.
- Diagnosed while testing: a settings write fails when the profile patch file
  (cordis.patch.yml) does not parse. A multi-line double-quoted `cwd` whose second
  line started at column 0 made every write throw a YAML error; folding it onto one
  line fixed the write path. The plugin now says so in its own words when a write fails.
## 1.20.0 — 2026-12-01

- The plugin card finally renders the Obsidian fields. The Configuration section is
  this plugin's own form, not a page generated from the schema, so the seven settings
  added in 1.19.1 were reachable only through `unreal_python_settings` until now.
  The page gained an "Obsidian connection (optional)" section: endpoint URL, API key
  (a password field that starts empty and never receives the stored value), auth header
  and scheme, vault folder, mirror mode and request timeout.
- An empty key field never overwrites a stored key; the mirror mode only accepts the
  three documented values; `Reset to defaults` now clears the Obsidian fields too.
## 1.19.1 — 2026-12-01

- `unreal_knowledge_note` gained `action: "test"`: it performs the MCP handshake with a
  self-hosted Obsidian server, reports whether the key was accepted, lists the exposed
  tools and says which one it would use to append and to read a note. The mapping comes
  from each tool's input schema, so a renamed tool is reported instead of guessed.
- Seven settings: `obsidianUrl`, `obsidianApiKey` (`role('secret')`),
  `obsidianAuthHeader`, `obsidianAuthScheme`, `obsidianVaultPath`, `obsidianMirror`,
  `obsidianTimeoutMs`. `obsidianMirror` stays `off`: 1.19.1 writes nothing to the vault.
- New `lib/mcp-client.js`: the MCP transport, handshake and error vocabulary, now shared
  with Monolith instead of duplicated; a rejected handshake is retried, never cached, and
  every message passes through a redactor for registered secrets.
- `lib/obsidian.js`: settings normalisation, both auth header shapes, an https-only URL
  policy (localhost excepted), capability discovery and the connection test.
- A `401` is reported as `auth: "rejected"`, a refused connection as
  `reachable: false`; the two never collapse into one "not available".
- The 1.19.0 tag never published: the extra suite line in both workflow files was
  inserted without its indentation, so GitHub could not parse the workflow. Fixed
  here, and the release is 1.19.1.
- New suite `test/obsidian.mjs` (fake MCP server) covers defaults, the vault-path
  containment, both header shapes, schema-based mapping, a rejected key (with the key
  absent from the report), an unreachable server and the handshake retry.

## 1.18.0 - 2026-12-01

- The package now ships the memory-measurement toolkit under `profiling/`, so an
  agent working in any Unreal project has the scripts ready instead of rewriting
  them: per-state asset-registry + OS-memory snapshots, the B0→B4 teardown
  sequence (`run-sequence.mjs`), the traced variant with `Trace.Bookmark` markers,
  the residency join against an audit (`join-residency.mjs`), the Insights
  growth-merge (`merge-insights.mjs`), and the `memreport` / LLM / comparison
  helpers. Paths are relative to the project root; nothing is written outside
  `<project>/Saved/` unless you pass an output path.
- The scripts were validated on one UE 5.8.4 project: 497 packages still reported
  loaded after world teardown, +503.7 MB working set and +891.1 MB commit versus
  the floor, 100 % audit match. Those numbers stay with that project; the package
  ships the code only.
## 1.17.1 - 2026-12-01

- The package no longer ships measurement reports from a real project. `docs/`
  keeps only what is generic (the design note and `DETAIL.md`); the Phase A.1
  audit summaries were removed from the repository and from the published
  tarball, and the README now explains that the report belongs to the project it
  measured. Project paths in examples are placeholders (`D:\Projects\MyGame`),
  and asset examples use `/Game/ProjectContent`.
- No behaviour changed: this is a packaging and documentation release.
## 1.17.0 - 2026-12-01

Counted, not guessed: the audit's numbers no longer come from lists that are
capped for display.

- A1: the envelope reports hardDependencyCount, softDependencyCount,
  softHardOverlapCount and hiddenDependencyCount per row before any list is
  truncated, and overlapSource records whether anything fell back to the lists.
  The live /Game run (90,197 assets) gives 322,087 hard + 56,744 soft edges with an
  exact overlap of 694 (378,137 combined). The 1.15.0 report said 692 and 378,139
  because it counted the overlap from the 250-item lists; the 2 missing pairs were
  hidden by the cap.
- A2: selfReferenceInDependencies and selfReferenceInReferencers are decided per
  row inside the envelope, so a self-reference hidden by the cap still counts, and
  each entry says whether counters or lists produced it. The live run reports 0.
- A3: coverage is a counted chain - scopePaths, registered (one page), enumerated
  (the cost of 451 pages re-reading the same scope: 40,681,553 entries), deduped,
  measured, failed, duplicates, pages. A metric a page does not report stays null
  and prints as unknown, never as zero.
- A4: unknown states stay unknown - isLoaded null is notLoadable (not unloaded),
  an unreported class is unknownClass and stays out of the distribution,
  nullDependencies and nullReferencers are counted, anomalies exports every such
  row, and attributionConfidence says counted, partial or list-derived. Incomplete
  scans raise audit-incomplete; malformed pages raise audit-protocol.
- A5: the full /Game scan was re-run against the live UE 5.8 editor (Monolith
  0.25.0, 289 s, 451 pages, truncated false). The checked-in artifacts are
  docs/ASSET_MEMORY_SUMMARY_1_17.md and docs/ASSET_MEMORY_AUDIT_SUMMARY_1_17.json;
  the per-asset rows stay under <project>/Saved/Verification/.
# Changelog
