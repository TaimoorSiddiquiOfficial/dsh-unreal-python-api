# Security

## Reporting

Open a private security advisory on this repository:
https://github.com/TaimoorSiddiquiOfficial/dsh-unreal-python-api/security/advisories/new
Please do not open a public issue for a vulnerability.

## What this plugin can do

- It reads the published Epic Unreal Python API inventory and documentation pages
  over HTTPS, and caches the inventory under the user's cache directory.
- It calls a local Unreal Editor through the Monolith MCP bridge (default
  `http://127.0.0.1:9316/mcp`). Only allowlisted read tools and one fixed probe
  script are sent through `callReadOnly` / `runProbe`; the editor is never
  modified by them.
- `unreal_python_execute` is a **development-tier** tool: it runs the caller's
  Python in the editor. The code half is arbitrary editor Python and is **not**
  sandboxed. The verification (`expect`) half is evaluated by a restricted
  interpreter with an allowlist of approved read-only queries.
- `unreal_knowledge_note` appends text to a notes directory the user configures;
  it refuses paths outside that directory, including through symlinks.
- `unreal_python_settings` edits this plugin's own configuration row; it is gated
  by the same workspace scope, because the gate must not be editable from outside.

## Trust boundary

The risk ladder (R0-R4, with confirmation required for R3/R4) is a guard against
accidents, not a security boundary against a malicious prompt. Treat the
`unreal_python_execute` code as trusted input only.
