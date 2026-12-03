/**
 * The version this loaded copy of the plugin declares.
 *
 * The running host gives an agent no other way to name the code it is talking
 * to; diagnostics reports this value so "restart the host" can be checked
 * instead of assumed. Read once at module load; a missing or unreadable
 * manifest reports an empty string rather than failing the tool.
 */

import { readFileSync } from 'node:fs'

function readVersion() {
  try {
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    return typeof manifest.version === 'string' ? manifest.version : ''
  } catch {
    return ''
  }
}

export const PLUGIN_VERSION = readVersion()
