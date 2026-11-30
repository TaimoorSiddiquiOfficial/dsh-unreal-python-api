# dsh-unreal-python-api

An Unreal Engine Python API context plugin for DeepSeek Harness. It gives agents
the documented Unreal Python surface — listing, search, exact syntax, and
ToolsetRegistry scaffolding — from the symbol inventory Epic publishes beside the
Python API documentation. See [docs/DETAIL.md](docs/DETAIL.md) for what each tool
returns and how the data is kept.

## Layout

```
index.js            plugin entry: Config, the four tools, the prompt section
lib/inventory.js    inventory download, cache, parse, search, member listing
lib/docs.js         documentation page reader: signature, description, parameters
lib/builder.js      toolset / editor-script scaffolder
test/smoke.mjs      live data-path test (network + cache + all four capabilities)
cordis.patch.yml    bundle patch row
locale/, icon.svg   Host display metadata
```

## Install

```powershell
dsh plugin --profile web add <this directory>
```

or, from a DSH session, `plugin_manager` with `action: install_bundle` and this
directory as the target. The install links this checkout, so edits here take
effect without reinstalling. Removing it: `dsh plugin --profile web remove dsh-unreal-python-api`.

## Test

```bash
node test/smoke.mjs
```

It downloads (or reuses) the inventory, then asserts: the published version and
symbol total, exact-match ranking and kind filtering in search, direct-members
listing, a real signature read from a documentation page, an absent symbol being
reported unresolved, and a scaffold that records verified symbols with deep links
while keeping an unverified one out of the generated code.

## Adding a capability

Tool registration lives in `apply()` in `index.js`; each tool is one
`ctx.tools.register(defineTool({...}))` call. Data-layer helpers belong in `lib/`
and must stay runnable under plain Node so `test/smoke.mjs` can exercise them
without the DSH runtime.
