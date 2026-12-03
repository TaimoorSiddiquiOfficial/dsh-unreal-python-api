/**
 * The one Host-dependency skip rule. A checkout without the Host packages can
 * still run the tests that do not touch them, but only the *Host* packages may
 * be missing: a broken relative import must fail the suite, not skip it.
 */
const HOST_PACKAGE = /Cannot find package '@deepseek-ai\//

export function isMissingHostPackage(error) {
  if (error?.code !== 'ERR_MODULE_NOT_FOUND') return false
  return HOST_PACKAGE.test(String(error?.message ?? ''))
}
