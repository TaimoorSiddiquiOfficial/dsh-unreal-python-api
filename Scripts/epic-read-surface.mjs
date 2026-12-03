#!/usr/bin/env node
/**
 * Generate the Epic gateway read allowlist from the running editor.
 *
 * The gateway is read-only by default. The old policy guessed from verbs, which
 * both blocked real reads (Compute*, Evaluate*, ...) and could not produce a
 * reviewable list. This script asks the live registry for every toolset, keeps
 * the tools whose name is a read verb and contains no mutation word, and writes
 * one exact list. The policy then trusts only that file.
 *
 *   node Scripts/epic-read-surface.mjs           # check the file against live
 *   node Scripts/epic-read-surface.mjs --write   # rewrite the file
 */
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createMcpClient } from '../lib/mcp-client.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const TARGET = path.join(HERE, '..', 'lib', 'epic-read-tools.generated.js')
const URL = process.env.DSH_UNREAL_EPIC_MCP_URL ?? 'http://127.0.0.1:8000/mcp'

const READ = /^(get|list|find|search|inspect|describe|read|query|is|has|show|enumerate|trace|fetch|browse|count|resolve|preview|compute|evaluate|sample|locate|check|diff|compare|analyze|summarise|summarize)/i
const MUTATE = /(create|add|set|delete|remove|update|upsert|install|uninstall|execute|run|apply|import|export|save|open|close|move|copy|duplicate|rename|write|patch|modify|enable|disable|start|stop|build|compile|generate|assign|attach|detach|spawn|destroy|edit|insert|clear|reset|restore|merge|split|toggle|register|unregister|signin|signout|submit|purchase|buy|sell|overwrite|replace|discard|bake|reload|validate)/i

const client = createMcpClient({ url: URL, name: 'Epic', timeoutMs: 30_000 })
await client.initialize()

const answer = await client.callToolResult('list_toolsets', {})
const text = client.textOf(answer)
const names = [...text.matchAll(/^-\s*([^\s:"]+):/gm)].map((match) => match[1])
if (names.length === 0) throw new Error('the editor listed no toolsets')

const surface = {}
for (const name of names) {
  let tools = []
  try {
    const reply = await client.callToolResult('describe_toolset', { toolset_name: name })
    const body = JSON.parse(client.textOf(reply))
    tools = Array.isArray(body.tools) ? body.tools : []
  } catch (error) {
    console.error(`skip ${name}: ${error.message}`)
    continue
  }
  const reads = tools
    .map((tool) => String(tool.name ?? '').split('.').pop())
    .filter((leaf) => leaf !== '' && READ.test(leaf) && !MUTATE.test(leaf))
    .sort()
  if (reads.length > 0) surface[name] = reads
}

const lines = [
  '/**',
  ' * Generated from the running editor by Scripts/epic-read-surface.mjs.',
  ' * Do not edit by hand: re-run with --write after an engine or plugin change.',
  ` * ${Object.keys(surface).length} toolset(s), ${Object.values(surface).reduce((n, list) => n + list.length, 0)} read tool(s).`,
  ' */',
  'export const EPIC_READ_TOOLS = Object.freeze({',
  ...Object.keys(surface).sort().map((key) => `  ${JSON.stringify(key)}: Object.freeze([${surface[key].map((leaf) => JSON.stringify(leaf)).join(', ')}]),`),
  '})',
  '',
]
const rendered = lines.join('\n')

if (process.argv.includes('--write')) {
  await writeFile(TARGET, rendered, 'utf8')
  console.log(`wrote ${path.relative(process.cwd(), TARGET)}: ${Object.keys(surface).length} toolset(s)`)
} else {
  const { readFile } = await import('node:fs/promises')
  const current = await readFile(TARGET, 'utf8').catch(() => '')
  const module = await import(`file:///${TARGET.replace(/\\/g, '/')}?v=${Date.now()}`).catch(() => ({ EPIC_READ_TOOLS: {} }))
  const have = module.EPIC_READ_TOOLS ?? {}
  const missing = Object.keys(surface).filter((key) => !have[key])
  const extra = Object.keys(have).filter((key) => !surface[key])
  const changed = Object.keys(surface).filter((key) => have[key] && have[key].join(',') !== surface[key].join(','))
  const stale = !current.includes(`export const EPIC_READ_TOOLS`)
  console.log(`epic read surface: ${Object.keys(surface).length} toolset(s), ${missing.length} missing, ${extra.length} stale, ${changed.length} changed`)
  if (stale || missing.length + extra.length + changed.length > 0) {
    console.error('run with --write and review the diff')
    process.exitCode = 1
  }
}
