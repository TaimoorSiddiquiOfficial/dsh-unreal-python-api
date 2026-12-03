#!/usr/bin/env node
/**
 * Compares `lib/monolith-read-actions.js` with the running editor's catalog.
 *
 * Usage (editor must be open):
 *   node Scripts/allowlist-drift.mjs --check   # dead entries fail; candidates are printed
 *   node Scripts/allowlist-drift.mjs --write   # drop dead entries, add clear read actions
 *
 * `--write` keeps every curated entry the live catalog still offers and adds names
 * that start with a read verb and contain no mutation token. The addition rule is a
 * heuristic: review the diff before committing it. It never removes a curated entry
 * that only looks unreadable to the rule, so a narrower generator cannot silently
 * lose a capability.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { READ_ACTIONS_BY_NAMESPACE } from '../lib/monolith-read-actions.js'

const ENDPOINT = process.env.DSH_UNREAL_MONOLITH_URL ?? 'http://127.0.0.1:9316/mcp'
const FILE = new URL('../lib/monolith-read-actions.js', import.meta.url)

const READ = /^(list|get|find|search|describe|inspect|validate|check|stats?|count|has|is|can|query|read|analyze|analyse|audit|compare|diff|predict|evaluate|resolve|trace|ping|overview|summary)($|_)/
const MUTATION = /(^|_)(create|add|set|remove|delete|destroy|move|rename|duplicate|spawn|apply|run|execute|save|import|export|compile|build|trigger|start|stop|toggle|assign|convert|swap|clear|reset|scaffold|write|update|patch|edit|generate|place|fill|sort|merge|split|repair|fix|sweep|prune|purge|cook|package|install|uninstall|enable|disable|register|unregister|select|focus|open|close|load|unload|attach|detach|bind|unbind|link|unlink|sync|refresh|reindex|rebuild|reload|restart|shutdown|quit|launch|push|pull|checkout|commit|tag|publish|deploy|upload|download|send|notify|dispatch|click|input|inject|hold|press|teleport|rotate|scale|transform|paint|sculpt|draw|record|render|capture|screenshot)($|_)/

async function rpc(method, params) {
  const response = await fetch(ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${ENDPOINT}`)
  const text = await response.text()
  const body = text.startsWith('event:')
    ? JSON.parse(text.split('\n').filter((line) => line.startsWith('data: ')).map((line) => line.slice(6)).join(''))
    : JSON.parse(text)
  if (body.error) throw new Error(body.error.message ?? JSON.stringify(body.error))
  return body.result
}

const mode = process.argv.includes('--write') ? 'write' : 'check'
let catalog
try {
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'allowlist-drift', version: '1' } })
  const call = await rpc('tools/call', { name: 'monolith_discover', arguments: {} })
  catalog = JSON.parse((call.content ?? []).map((part) => part.text).join('\n'))
} catch (error) {
  console.error(`allowlist drift: cannot read the live catalog from ${ENDPOINT} — ${error.message}`)
  process.exit(2)
}

const live = new Map((catalog.namespaces ?? []).map((namespace) => [namespace.namespace, namespace.actions ?? []]))
let dead = 0
let added = 0
const next = {}

for (const [namespace, current] of Object.entries(READ_ACTIONS_BY_NAMESPACE)) {
  const actions = live.get(namespace)
  if (actions === undefined) {
    console.warn(`! ${namespace}: the editor no longer lists this namespace; keep the entries but review them`)
    next[namespace] = [...current]
    continue
  }
  const available = new Set(actions)
  const removed = current.filter((action) => !available.has(action))
  const candidates = actions.filter((action) => !current.includes(action) && READ.test(action) && !MUTATION.test(action))
  dead += removed.length
  if (removed.length > 0) console.log(`- ${namespace}: ${removed.join(', ')}`)
  if (candidates.length > 0) {
    console.log(`+ ${namespace}: ${candidates.join(', ')}`)
    added += candidates.length
  }
  next[namespace] = [...new Set([...current.filter((action) => available.has(action)), ...candidates])].sort()
}

console.log(`allowlist drift: ${dead} dead, ${added} candidate read action(s)`)
if (mode === 'check') {
  if (dead > 0) {
    console.error('dead allowlist entries found; run --write to drop them and re-run the suite')
    process.exit(1)
  }
  process.exit(0)
}
if (dead === 0 && added === 0) {
  console.log('nothing to write')
  process.exit(0)
}

const header = `/**
 * Read-only actions per Monolith namespace.
 *
 * Seeded from the running editor and maintained with
 * \`Scripts/allowlist-drift.mjs --write\`. Membership is the only check at call
 * time, so an action missing here is refused even when a server version adds it.
 */`
const body = Object.entries(next)
  .map(([namespace, actions]) => `  ${namespace}: [\n${actions.map((action) => `    '${action}',`).join('\n')}\n  ],`)
  .join('\n')
writeFileSync(FILE, `${header}\nexport const READ_ACTIONS_BY_NAMESPACE = {\n${body}\n}\n`)
console.log(`wrote ${FILE.pathname}`)
