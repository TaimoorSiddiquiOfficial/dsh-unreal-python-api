/**
 * What the knowledge layer can actually do right now.
 *
 * The agent calls `diagnostics` before trusting a write path: the resolved
 * directory, whether it exists and is writable, and the remote configuration
 * with the key's presence but never its value. Probing the remote tools stays
 * in the separate `test` action, so diagnostics is always fast and offline.
 */

import { access, stat } from 'node:fs/promises'
import { constants } from 'node:fs'
import { PLUGIN_VERSION } from './version.js'

/**
 * Strip the path and any credentials from the configured URL.
 *
 * @param {string} value
 * @returns {string | null}
 */
function hostOf(value) {
  const raw = String(value ?? '').trim()
  if (raw === '') return null
  try {
    const url = new URL(raw)
    return `${url.protocol}//${url.host}`
  } catch {
    return 'invalid'
  }
}

/**
 * @param {{
 *   enabled: boolean,
 *   directory: string,
 *   config: Record<string, any>,
 *   workspaceFolders: boolean,
 * }} input
 */
export async function describeKnowledge(input) {
  const root = input.directory
  const report = {
    pluginVersion: PLUGIN_VERSION,
    enabled: input.enabled === true,
    directory: root,
    exists: false,
    writable: false,
    mirror: input.config.obsidianMirror ?? 'off',
    appendTool: input.config.obsidianAppendTool ?? '',
    allowReplace: input.config.obsidianAllowReplace === true,
    vaultPath: input.config.obsidianVaultPath ?? '',
    vaultUrl: hostOf(input.config.obsidianUrl),
    keyStored: typeof input.config.obsidianApiKey === 'string' && input.config.obsidianApiKey.length > 0,
    workspaceFolders: input.workspaceFolders === true,
    note: null,
  }
  try {
    const info = await stat(root)
    report.exists = info.isDirectory()
    if (!report.exists) report.note = 'the resolved path is not a directory'
  } catch (error) {
    report.note = error?.code === 'ENOENT' ? 'the notes directory does not exist yet; the first append creates it' : String(error?.code ?? error)
  }
  try {
    await access(root, constants.W_OK)
    report.writable = true
  } catch (error) {
    if (report.exists) report.note = error?.code === 'EACCES' ? 'the notes directory is not writable by this process' : String(error?.code ?? error)
  }
  return report
}
