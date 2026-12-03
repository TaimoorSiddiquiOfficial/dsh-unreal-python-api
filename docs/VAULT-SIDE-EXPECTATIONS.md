# What the plugin expects from a vault MCP server

This is the contract behind `obsidianMirror` and `unreal_knowledge_note`. A
server that implements it gets at-most-once block writes and honest failures; a
server that does not will show up as `capability-unverified`,
`remote-read-failed`, `append-refused` or `remote-acceptance-unverified` — never
as a silent success.

The live reference is `obsidian-local-rest-api` 1.0.0 at
`https://notes-api.hoptrendy.io/mcp`, but nothing here depends on that name.

## 1. Tools the plugin will use

| Tool | Why |
|---|---|
| a **read** tool | One string parameter naming the note; returns the note text, or an MCP document whose `content` is the text.
| a **write** tool | One path parameter and one content parameter; appends, or overwrites when the operator opts in.
| `tools/list` | The plugin never guesses a writer: the configured name must appear here.

The read tool is detected by name (`read|get|fetch|view|open|show|load`). The
write tool is chosen in one of two ways:

1. `obsidianAppendTool` names it exactly — the plugin trusts that exact name from
   `tools/list` and decides append vs replace from the tool's own description
   (`overwrite` means replace).
2. The setting is empty — the plugin auto-detects only a tool whose name promises
   an append (`append|insert|add`) and is not named `create`; anything else is
   refused.

## 2. Wire behaviour the plugin relies on

- **A missing note is an error, not an empty body.** The read must answer
  `isError: true` with text starting `File not found` (case-insensitive) for a
  note the vault does not have. The plugin treats exactly that as "the note is
  empty" (`isMissingNote`); any other read error stops the sync instead of
  writing blind.
- **A failed write sets `isError: true`.** A JSON-RPC `error` object is also
  accepted. A response with `isError: true` is never counted as a write.
- **A successful reply is not proof.** The plugin re-reads the note after every
  write and confirms the exact `(blockId, hash)` pair. A server that answers
  success without storing the block leaves the queue record in place and reports
  `remote-acceptance-unverified`.
- **A read envelope is unwrapped.** `vault_read` here returns
  `{tags, frontmatter, stat, path, content, links, backlinks, version}`; the
  plugin uses `content` (`noteTextOf`). A server returning plain text also works.
- **The path parameter may be a folder plus name.** The plugin sends
  `<obsidianVaultPath>/<noteName>.md`.

## 3. Transport and security

- `https://` only, except plain `http://` for `localhost`/`127.0.0.1` (a local
  bridge). This rule is enforced by the client factory for every connection, not
  only for the Test button.
- Credentials travel in a header (`Authorization: Bearer <key>` by default). A
  URL carrying `user:pass@` is refused.
- The key is never written to a result, a log line, or a queue record; it is
  replaced by `***` in messages.

## 4. What the plugin guarantees

- A block is appended **once per `(blockId, hash)` pair**, confirmed by read-back;
  a second sync of the same text is a skip (`imported 0, appended 0`).
- A failed write is retried only on the next sync, and only while the record is
  retryable; a refusal is terminal and keeps its evidence.
- A block deleted remotely becomes a tombstone and is not imported back.
- A note's text is snapshotted under `.upapi-backups/` before an import.
- A replace (whole-note rewrite) is opt-in and fenced by the revision recorded
  after the last successful sync; it is refused when the remote text changed.

## 5. What the plugin cannot guarantee

- **Exactly-once across a crash.** If the process dies between the write and the
  read-back, the block may be stored while the queue still shows it; the next
  sync re-reads the note and confirms it, but an operator reading the queue in
  between sees `pending`.
- **A replace that cannot lose a concurrent edit.** The vault API has no
  revision-conditional write, so the fence is a second read plus a recorded
  hash. Two editors writing at the same instant can still interleave.
- **Coordination across machines.** Locks are in-process plus a lock file beside
  the note; they coordinate DSH processes of one user on one machine, not a
  second machine or the vault's own clients.
- **Server-side idempotency.** The plugin deduplicates by marker text; a vault
  that rewrites or strips HTML comments defeats the check.

## 6. Accepting a new vault server

1. `unreal_mcp`-style inspection or `tools/list` shows a read tool and a write
   tool; note their exact names.
2. `unreal_knowledge_note action:"test"` prints the append/read mapping and the
   server name.
3. Read a note that does not exist: the answer must be `isError` with
   `File not found`, not an empty success.
4. Set `obsidianMirror: "append"`, append one note, sync it, and run the sync
   again: the second run must say `imported 0, appended 0`.
5. Delete the vault note, append locally, sync: the local note is created (first
   sync) and the marker is present after a read-back.

Anything that fails step 3 or 4 is a server contract problem, not a plugin bug.
