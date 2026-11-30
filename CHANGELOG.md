# Changelog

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
- Published from a `v*` tag through GitHub Actions with npm provenance. The first
  publish was submitted on 2026-11-30 and sits in npm's review, which holds the
  name with a `0.0.0-stage` staging placeholder until it clears.
