/**
 * Delete one note from the vault, only when the operator confirms it.
 *
 * Deletion is never automatic: a local delete is a tombstone, not a remote
 * delete. This module performs the explicit `delete-remote` action and refuses
 * anything that is not a single note name inside the configured vault folder.
 *
 * @module
 */

import { createVaultClient, isMissingNote, obsidianSettings, toolText } from './obsidian.js'

const DELETE_NAMES = ['vault_delete', 'delete_file', 'delete_note', 'obsidian_delete_note']
const DELETE_NAME = /delete|remove|trash/i
const PATH_KEYS = ['path', 'file', 'filepath', 'file_path', 'filename', 'note', 'note_path', 'vault_path']

/** The vault path for one note, or a refusal for anything that is not a plain name. */
export function remoteNotePath(vaultPath, noteName) {
  if (typeof noteName !== 'string' || noteName.trim() === '') return { ok: false, reason: 'invalid-name' }
  const name = noteName.trim()
  if (/[\\/]/.test(name) || name === '.' || name === '..' || name.startsWith('.')) {
    return { ok: false, reason: 'invalid-name', note: 'a note name cannot contain a path separator or start with a dot' }
  }
  const base = String(vaultPath ?? '').replace(/^\/+|\/+$/g, '')
  return { ok: true, path: `${base === '' ? '' : `${base}/`}${name.endsWith('.md') ? name : `${name}.md`}` }
}

function pathParameter(tool) {
  if (!tool || typeof tool !== 'object') return null
  const properties = tool.inputSchema?.properties
  if (properties && typeof properties === 'object') {
    for (const key of PATH_KEYS) if (Object.hasOwn(properties, key)) return key
  }
  const required = tool.inputSchema?.required
  if (Array.isArray(required)) {
    for (const key of required) if (PATH_KEYS.includes(key)) return key
  }
  return null
}

/** The one tool a vault offers for deletion, preferring the documented name. */
export function findDeleteTool(tools) {
  const rows = Array.isArray(tools) ? tools : []
  for (const name of DELETE_NAMES) {
    const exact = rows.find((tool) => tool?.name === name)
    if (exact) {
      const parameter = pathParameter(exact)
      if (parameter !== null) return { tool: exact, parameter }
    }
  }
  for (const tool of rows) {
    if (!DELETE_NAME.test(String(tool?.name ?? ''))) continue
    const parameter = pathParameter(tool)
    if (parameter !== null) return { tool, parameter }
  }
  return null
}

/**
 * @param {{ config?: object, noteName: string, vaultPath?: string, confirm?: boolean, fetchImpl?: Function, signal?: AbortSignal }} options
 */
export async function deleteRemoteNote(options) {
  const settings = obsidianSettings(options.config ?? {})
  const target = remoteNotePath(options.vaultPath ?? settings.vaultPath, options.noteName)
  if (!target.ok) return { deleted: false, path: '', reason: target.reason, note: target.note ?? null }
  if (options.confirm !== true) {
    return { deleted: false, path: target.path, reason: 'confirmation-required', note: `the vault note ${target.path} would be deleted; pass confirm: true` }
  }
  if (!settings.configured) return { deleted: false, path: target.path, reason: 'not-configured', note: 'set obsidianUrl and an API key first' }

  let client
  try {
    client = createVaultClient(settings, { fetchImpl: options.fetchImpl })
  } catch (error) {
    return { deleted: false, path: target.path, reason: error?.code ?? 'config', note: String(error?.message ?? error) }
  }
  try {
    await client.initialize()
    const listed = await client.listTools()
    const tools = Array.isArray(listed) ? listed : (listed?.tools ?? [])
    const found = findDeleteTool(tools)
    if (found === null) {
      return { deleted: false, path: target.path, reason: 'no-delete-tool', note: 'the vault offers no delete tool with a path parameter' }
    }
    const reply = await client.callToolResult(found.tool.name, { [found.parameter]: target.path })
    if (reply?.isError) {
      if (isMissingNote(reply)) return { deleted: false, path: target.path, reason: 'missing', missing: true, note: 'the vault note did not exist' }
      return { deleted: false, path: target.path, reason: 'delete-refused', note: toolText(reply).slice(0, 500) }
    }
    return { deleted: true, path: target.path, reason: 'deleted' }
  } catch (error) {
    return { deleted: false, path: target.path, reason: error?.code ?? 'failed', note: String(error?.message ?? error) }
  }
}
