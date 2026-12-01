# Obsidian (self-hosted MCP) integration plan

Status: **plan only** — no code written yet.
Endpoint under test: `https://notes-api.hoptrendy.io/mcp`

## 0. What the endpoint actually is (verified 2026-12-01)

`GET https://notes-api.hoptrendy.io/` answers **200** with a public manifest:

```json
{ "status": "OK",
  "manifest": { "id": "obsidian-local-rest-api", "name": "Local REST API with MCP",
                "version": "5.6.0", "description": "A secure REST API and Model Context Protocol
                (MCP) server for your vault.", "author": "Adam Coddington" },
  "service": "Obsidian Local REST API", "authenticated": false }
```

Behind Cloudflare (`Server: cloudflare`, Express origin, `x-response-time`). Everything else —
`/mcp`, `/mcp/`, `/health`, `/docs` — answers **401 with an empty body**. The CORS preflight on
`/mcp` returns `204` with `Access-Control-Allow-Headers: authorization, x-api-key, content-type`,
so the server accepts the key either as `Authorization: Bearer <key>` (the plugin's documented
scheme) or as a raw `x-api-key: <key>` header.

Consequences for the plan: the *route* and the *transport* are known, the *key* is the only missing
piece, and the header shape is a real choice rather than a guess — so both stay configurable and the
plugin must be able to report what the server says (`authenticated: false` vs `401`) instead of
assuming success.

## 1. What stays exactly as it is

- **The local folder remains the authority.** `knowledgeDir` keeps its current meaning: the notes
  folder on this machine; when it is empty the platform default is used
  (`%LOCALAPPDATA%\dsh-unreal-python-api\knowledge` on Windows) and is created on the first write.
  Nothing about that changes — the "if the folder exists, keep saving there" behaviour is preserved.
- `unreal_knowledge_note` keeps `append` and `read`, same arguments, same append-only semantics,
  same `knowledgeEnabled` switch, same containment checks (`..`, absolute paths, symlink escape).
- No new tool. The remote is a **mode of the same tool**, not a second surface.

## 2. Configuration (new fields, all `.volatile()` so the card form still renders)

| Field | Type | Default | Meaning |
|---|---|---|---|
| `obsidianUrl` | string | `''` | MCP endpoint, e.g. `https://notes-api.hoptrendy.io/mcp`. Empty = local only. |
| `obsidianApiKey` | string, **`role('secret')`** | `''` | API key. Redacted by the settings service, never logged, never echoed. |
| `obsidianAuthHeader` | string | `Authorization` | Header name. Change it if the server wants `x-api-key`, `X-Api-Key`, `token`, … |
| `obsidianAuthScheme` | string | `Bearer` | Prefix before the key (`Bearer `, `ApiKey `, or empty for a raw key). |
| `obsidianVaultPath` | string | `DSH/Unreal` | Folder inside the vault that mirrors `knowledgeDir`. |
| `obsidianMirror` | `off` / `append` / `readwrite` | `off` | `off` = local only; `append` = local write then remote mirror; `readwrite` adds read-through. |
| `obsidianTimeoutMs` | integer | `10000` | Per-call timeout. |

`role('secret')` is the documented schemastery mechanism the settings service already redacts
(`dsh-settings` README: "Forms … preserve secret values"; `role('secret')` fields are removed from
every value a client receives and replaced with a presence marker).

## 3. Transport

- One generic MCP client extracted from the existing Monolith one: `lib/mcp-client.js`
  (`initialize` → `tools/list` → `tools/call`, JSON-RPC over HTTP POST, session header handling,
  timeout, `AbortSignal` support). `lib/monolith.js` keeps only the *policy* (its read-only
  allowlist, probe/script/audit markers) and delegates transport to the shared client.
- https only, except `http://127.0.0.1` / `http://localhost` for local testing. The API key is sent
  only to the configured origin — no redirects to another host, no proxy rewrite.
- Errors never carry the key: a redaction step strips the header value from every message.

## 4. Nothing is hard-coded to a tool name

On connect the plugin calls `tools/list` and maps by *capability*:

- **append**: a tool whose input schema has a path-like and a content-like string property and whose
  name matches `/append|create|write|update/` (preference order documented in code).
- **read**: a tool whose schema takes a path and returns content.

If no tool matches, the answer is an explicit
`the remote exposes no append tool: <names>` — never a silent fallback to "assume notes-api".

The discovered names and their schemas are shown by the connection check, so the mapping can be
corrected with the real server in front of us instead of guessed.

## 5. Write path (local first, mirrored idempotently)

1. Append to the local note exactly as today (this must succeed on its own; no network involved).
2. Build the mirror block with a content hash marker:
   `<!-- dsh-block:<sha256-first-16> -->`.
3. If `obsidianMirror` is `append` or `readwrite`, call the remote append tool with
   `obsidianVaultPath/<note>.md` and that block.
4. If the remote call fails: the local write **still succeeded**. The block is queued in
   `knowledgeDir/.mirror-queue.jsonl` (one line per pending block) and reported in the tool output as
   `mirrored: false, queued: 1, reason: <redacted error>`. A retry never duplicates because the
   marker hash is checked before appending.
5. `unreal_knowledge_note` gains `action: 'sync'`: drains the queue (bounded, e.g. 20 blocks per
   call), reports `sent / already-there / still-pending`.

Local-only today: the default is `obsidianMirror: off`, so installing this changes nothing until the
URL and key are set.

## 6. Read path

- `read` returns the local file (authority). With `readwrite`, if the note is missing locally, the
  plugin may fetch it from the vault and **writes it locally through the same containment checks**
  before returning it, labelled `source: 'remote'`.
- Any remote content is untrusted input: it is never executed, never parsed as configuration, and is
  returned as text only.

## 7. Verification the user can trust

New `action: 'test'` on the same tool returns, without writing anything:

```
{ reachable: bool, status: 200|401|404|…, error: '<redacted>',
  auth: 'accepted' | 'rejected' | 'unknown',
  tools: [{ name, hasPath, hasContent }], mapped: { append: name|null, read: name|null } }
```

This exists because the live endpoint currently answers **401 with an empty body** — there is no way
to tell "wrong header" from "wrong key" from "route missing" without such a report.

## 8. Security boundaries

- The key lives only in the profile settings file (redacted on the wire) and in memory; it is never
  written into notes, queue entries, logs, or error messages.
- The queue file lives inside `knowledgeDir` and holds note blocks only — the same content the local
  note already has.
- The remote is **not** an authority: if it disappears, the local notes and the queue are unaffected.
- No background polling, no watcher, no daemon: every network call happens inside a tool call.

## 9. Tests

- `test/knowledge-mcp.mjs` with a local fake MCP server (`node:http`): append mapping, read mapping,
  auth header shape (exact header name/scheme asserted), 401 handling, timeout handling, queue on
  failure, idempotent retry (same hash twice → one append), redaction of the key in every error text.
- Live check script, skipped unless `OBSIDIAN_MCP_URL` + `OBSIDIAN_MCP_KEY` are set; CI never touches
  the network.
- Existing suites stay green; `test/private-strings.mjs` must keep passing (no vault paths leak).

## 10. Rollout

| Version | Content |
|---|---|
| 1.19.0 | shared MCP client, config fields, `action: 'test'`, docs — no behaviour change with `mirror: off` |
| 1.19.1 | `append` mirror + queue + `action: 'sync'` |
| 1.19.2 | `readwrite` read-through, if the user wants it |

## 11. Open questions (answers change details, not the shape)

1. **The key itself**: mint it in Obsidian → Settings → *Local REST API* → API key, then paste it into
   the plugin's `obsidianApiKey`. The header shape is already covered: `Authorization: Bearer <key>`
   (default) or `x-api-key: <key>` — both appear in the server's CORS allow-list.
2. **Vault folder** for mirrored notes (default `DSH/Unreal`), and whether the server's write tool
   creates missing folders.
3. **Scope**: mirror every note, or only notes written by this plugin? (Plan assumes: only notes the
   plugin appends, because that is the only content it can hash and de-duplicate.)
4. Is the "default folder if it exists" rule meant as *always keep local*, or should the remote
   become the primary store once configured? (Plan assumes local stays primary.)

## Status

- **1.19.1 shipped** (2026-12-01; the 1.19.0 tag never published because a workflow line
  lost its indentation): `lib/mcp-client.js`, `lib/obsidian.js`, the seven
  settings, `action: "test"`, and `test/obsidian.mjs`. Nothing writes to the vault yet.
- Next: 1.19.1 mirrors an append (`append`), 1.19.2 adds read-through (`readwrite`).
