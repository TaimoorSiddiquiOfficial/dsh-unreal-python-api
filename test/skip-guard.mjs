/**
 * The skip rule itself: only a missing '@deepseek-ai/*' package may skip a
 * suite. A relative import that breaks is a failure, not an environment.
 *
 * Run: node test/skip-guard.mjs
 */

import assert from 'node:assert/strict'
import { isMissingHostPackage } from './support/host-import.mjs'

const hostMissing = Object.assign(new Error("Cannot find package '@deepseek-ai/schemastery' imported from D:/repo/index.js"), { code: 'ERR_MODULE_NOT_FOUND' })
assert.equal(isMissingHostPackage(hostMissing), true, 'a missing Host package skips')

const relativeBroken = Object.assign(new Error("Cannot find module 'D:/repo/lib/gone.js' imported from D:/repo/index.js"), { code: 'ERR_MODULE_NOT_FOUND' })
assert.equal(isMissingHostPackage(relativeBroken), false, 'a broken relative import never skips')

const otherCode = Object.assign(new Error("Cannot find package '@deepseek-ai/x'"), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' })
assert.equal(isMissingHostPackage(otherCode), false, 'only ERR_MODULE_NOT_FOUND is the environment signal')

const npmMissing = Object.assign(new Error("Cannot find package 'left-pad' imported from D:/repo/index.js"), { code: 'ERR_MODULE_NOT_FOUND' })
assert.equal(isMissingHostPackage(npmMissing), false, 'a missing runtime dependency never skips')

console.log('SKIP GUARD OK (only a missing @deepseek-ai package may skip)')
