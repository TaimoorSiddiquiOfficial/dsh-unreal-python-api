# Honest log

What actually happened while this plugin was built, including the defects that
only a live system exposed and the claims that had to be corrected. Newest
entries are appended at the bottom.

## 2026-12-02

- **1.24.8 (Obsidian sync).** The first live sync imported zero blocks and would
  have written the `vault_read` JSON envelope into the note: the vault returns
  `{tags, frontmatter, stat, path, content, ...}` and the sync parsed the wrapper
  as text. Fixed by `noteTextOf()`; the envelope is now unwrapped before block
  parsing.
- **Queue records are a ledger, not a scheduler.** The queue stores failures and
  an advisory `nextAttemptAt`; no timer retried them until 1.42.0 made a
  scheduler opt-in. Earlier reports that called it a retry engine were wrong.
- **Replace protection was described as fencing before it was.** Only 1.45.0
  added the recorded-revision comparison; even now it is not compare-and-swap —
  the vault has no revision check, so a simultaneous edit is still a window.
- **A write reply is not proof.** Until 1.29.0 a vault that answered success and
  stored nothing produced `ok:true` and deleted the queue record. The sync and
  mirror now read the note back and confirm the exact `(blockId, hash)` pair.
- **Verification was forgeable.** Until 1.30.0 the parser accepted the first
  `UPAPI_EXEC` line, so Python could print its own success. The envelope now
  carries a per-call random token, `executed` is reported separately from
  `verified`, and `verified` requires an `expect` that returned True.
- **The "live settings" claim was false for one release.** `SETTINGS_NAMESPACES`
  was declared inside `apply()`, so every live read threw a `ReferenceError`
  that the fallback swallowed; 1.24.8–1.24.9 behaviour was the boot copy in
  disguise. 1.24.10 moved the constant and added the tests that caught it.
- **The settings card had drifted from the schema.** The GUI card had no
  `obsidianAppendTool` control and offered only `Mirror mode: off`; restarts did
  not help because the field was never rendered. Fixed in 1.24.6.
- **The write tool was guessed from its name.** `vault_write` sorts before
  `vault_append`, so auto-detection chose the overwrite tool. Live evidence:
  two `vault_write` calls left only `BBB`, `vault_append` produced `BBB` then
  `CCC`. The configured name is now trusted exactly and the description decides
  append vs replace.
- **CI hosted a different machine than the passing test.** The suite passed
  because the local Host packages exist; CI initially skipped the suites that
  import them. 1.27.x added the Host dev dependencies and a workspace-only
  `apply()` suite, and the log now shows the live-settings test running.
- **GitHub event delivery is intermittent.** Tag and push events sometimes
  produced no workflow run at all (1.44.0's push, 1.45.0's push); the runs
  arrived later or only via `workflow_dispatch`. Both `ci.yml` and `publish.yml`
  now accept manual dispatch, and `publish.yml` treats a duplicate publish as
  success only when the registry actually serves that version.
- **npm propagation lag looked like a failed publish.** A successful workflow
  can take minutes before `npm view` serves the version; the publish race guard
  polls the registry instead of trusting the exit code alone.
- **The running host does not report its plugin version.** After a release the
  only honest statement is "the host was restarted after the publish"; there is
  no runtime endpoint that names the loaded version yet.
- **1.45.1 live proof found a chicken-and-egg defect.** A replace-mode writer
  refused the very first sync of a note the vault did not have, because the
  revision fence had nothing to compare against the missing file. The live run
  printed `replace-unfenced` for a note that did not exist; 1.45.1 exempts a
  missing note (nothing to overwrite) and the case is now a test.
- **The live test used the wrong vault path at first.** `vaultPath` is a folder,
  not a file; passing `.../note.md` made every read look missing and produced
  misleading results until the folder form was used.
- **The loaded version is now visible.** 1.47.0 adds `plugin: <version>` to
  `diagnostics`, so "restart the host" is a checked claim rather than a guess.
- **Only calls follow the live deadline.** 1.48.0 makes `mcpTimeoutMs` apply to
  list/describe/call immediately; the MCP handshake still uses the boot value,
  so the very first request after a change can outlive the new limit.
- **Tooling advisories can hide a behavioural break.** The `glob`/`minimatch`
  override clears the dev-only audit, but it was accepted only after
  `npm run coverage` passed unchanged — a clean audit is not a passing suite.

## 2026-12-03

- **`bAutoStartServer=True` was not enough in this project.** On 2026-12-02 the
  TDA `EditorPerProjectUserSettings.ini` said `True`, yet Epic's server was down
  after an editor restart and had to be started by hand. The 1.50.0 status hint
  names the setting and the command; it does not claim the setting alone will
  bring the server back. That claim was not proven, so it was left out.
- **The new lock files are machine-local.** They coordinate DSH processes of the
  same user on the same machine through the temp directory. They are not a
  network filesystem lock and do not coordinate a second machine, a different
  OS user, or the vault server's own clients. A killed process leaves a lock
  file that the next waiter ignores for up to 60 s.
- **`lockFilePath` is exported for the test.** It is a diagnostic helper, not a
  public API; its output is an implementation detail of the temp directory.

- **The note-side lock directory can survive as an empty directory.** The lock
  file is removed, but `.upapi-locks/` is left in place (an empty directory is
  harmless and avoids a remove race with a second waiter). A read-only note
  directory silently falls back to the temp directory, so on such a share the
  lock is not beside the project.
- **Remote locks remain in the temp directory.** Their key is a URL plus a vault
  path, not a local file; nothing beside the note could represent it.

- **One local suite run flaked in `test/mirror.mjs`.** The create-only refusal
  case answered `disconnected` instead of `capability-unverified` once, on the
  fake HTTP server; the test then passed three times alone and the full suite
  passed on the next run (178 OK). The cause was not established, so it is not
  claimed fixed: the fake server's startup/close handshake is the prime suspect.
  If it recurs, the test server should be made to wait for its own listening
  event rather than rely on `listen()` resolving.

- **The `disconnected` flake was hardened, not root-caused.** The fake server's
  keep-alive socket was the most plausible way to see a reset on a fresh port;
  sockets are now destroyed on close and every response says `connection:
  close`, and the mirror test passed 30/30 in a loop. A rare race can still be
  hiding; the honest statement is "not reproduced since hardening", not "fixed".

- **Every `sync` call was failing after doing the work (1.54.0).** The sync result
  returned `tombstoned`, but the tool's output schema never declared it; the Host
  validates with `additionalProperties: false`, so the call ended as "invalid
  output" after the local note, the seen snapshot and the vault write had
  already happened. The operator saw an error, not the result, and `tombstoned`
  was never visible. Fixed in 1.54.1 with a contract test that compares every
  returned key with the published schema.

- **A required parameter was demanded from actions that never use it (1.54.0).**
  `unreal_knowledge_note` declared `name` required for all nine actions; the
  Host refused `diagnostics` before the handler ran. The schema now matches what
  each action actually reads, and the handler refuses a missing name explicitly
  for the four actions that need one.

- **A successful sync printed "0 tool(s), append: none" (1.54.0).** The renderer
  conflated the sync result with the `test` result because both are objects with
  `ok: true`. It now prints capability lines only for the `test` shape. Both
  defects were found by the operator, not by the suite; the new tests are
  schema-level, not renderer-level, so the wording half can still regress.

- **Tombstones never deleted anything remotely (until 1.55.0).** The operator
  deleted a block locally, synced, and the vault note still existed — which was
  the documented design, but nothing in the tool offered a confirmed way to
  remove the note. `delete-remote` now exists; it is explicit and never
  automatic, because deleting a user's note is destructive.

- **A green suite did not run three of the new tests (1.54.2/1.55.0).** My
  string replacement meant to insert `test/knowledge-optional-name.mjs`,
  `test/tool-output-schema.mjs` and `test/delete-remote.mjs` into
  `package.json`'s chain never matched (the anchor text had changed), so
  `npm test` passed while those files were only run by hand. Fixed by asserting
  the chain contains each file, then rerunning: 30 suites, **160 OK** lines. The
  rule from now on: a new test is not "added" until `npm test` itself shows its
  output, not until it passes when invoked directly.

- **The operator had no way to delete a vault note (1.55.0).** Tombstones only
  prevented re-import; nothing offered an explicit remote delete, and the
  operator read that as "manual option only" after deleting a local block and
  still seeing the Obsidian note. `delete-remote` now exists: no request without
  `confirm: true`, plain name inside the scoped vault folder, exact
  `vault_delete`/`delete_file`/`delete_note` preferred, blocks become tombstones
  after the delete. Live proof on the real vault: no-confirm answer named the
  path with zero requests, confirm deleted the note, and a direct `vault_read`
  afterwards answered `File not found` (`missing: true`).

- **Rewriting `package.json` with `json.dumps(indent=2)` reformatted the whole
  file.** It is harmless but adds diff noise; the next structural edit should
  patch the string in place, not re-serialise the document.

- **Standing rule:** every live proof, correction, and user-visible defect gets
  its own entry in this log in the same turn it is found — before the report,
  not after.

