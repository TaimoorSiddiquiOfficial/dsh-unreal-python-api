/**
 * The execution ladder: run Python in the open editor, but only as far as the
 * declared risk class allows, and never report success that was not verified.
 *
 * A tool call declares R0..R4. The class is not decoration: it decides whether
 * the call may persist (R3/R4 need `confirm: 'apply'`) and whether a read-back
 * expression is mandatory (R2 and above). Declaring less than the code does is
 * refused, so a read claim cannot smuggle a save through.
 */

import { EXEC_SCRIPT_MARKER, MonolithError } from './monolith.js'

/** The five classes, lowest risk first. */
export const RISK_CLASSES = ['R0', 'R1', 'R2', 'R3', 'R4']

/** What each class is allowed to touch. */
export const RISK_MEANING = {
  R0: 'read only: no editor state changes',
  R1: 'read and compute: no editor state changes, maybe slow',
  R2: 'in-memory mutation: objects may change, nothing saved',
  R3: 'persisted mutation: saves assets, levels or packages',
  R4: 'destructive: deletes assets, actors or files',
}

/** Classes that need an explicit `confirm: 'apply'`. */
export const NEEDS_CONFIRMATION = new Set(['R3', 'R4'])

/** Classes that need a verification expression. */
export const NEEDS_VERIFICATION = new Set(['R2', 'R3', 'R4'])

/** Calls that persist state, whatever the surrounding code claims. */
const PERSIST_PATTERNS = [
  /save_asset\s*\(/i,
  /save_loaded_asset\s*\(/i,
  /save_packages?\s*\(/i,
  /save_current_level\s*\(/i,
  /save_loaded_level\s*\(/i,
  /save_dirty\w*\s*\(/i,
  /\.save\s*\(/i,
  /write_text\s*\(/i,
  /open\s*\([^)]*['"]w/i,
]

/** Calls that destroy state. */
const DESTRUCTIVE_PATTERNS = [
  /delete_asset\s*\(/i,
  /delete_assets\s*\(/i,
  /destroy_actor\s*\(/i,
  /os\.remove\s*\(/i,
  /os\.rmdir\s*\(/i,
  /shutil\.rmtree\s*\(/i,
]

/** Calls that mutate objects in memory. */
const MUTATION_PATTERNS = [
  /set_editor_property\s*\(/i,
  /\.set_\w+\s*\(/i,
  /spawn_actor\w*\s*\(/i,
  /create_asset\s*\(/i,
  /duplicate_asset\s*\(/i,
  /rename_asset\s*\(/i,
]

/**
 * The lowest class that covers what the code visibly does.
 *
 * This is deliberately conservative: the scan only ever *raises* the class, it
 * never lowers a declaration, and code it cannot read stays at the declared
 * class.
 */
export function inferRisk(code) {
  const text = String(code ?? '')
  if (DESTRUCTIVE_PATTERNS.some((pattern) => pattern.test(text))) return 'R4'
  if (PERSIST_PATTERNS.some((pattern) => pattern.test(text))) return 'R3'
  if (MUTATION_PATTERNS.some((pattern) => pattern.test(text))) return 'R2'
  return 'R0'
}

/** Index of a class in the ladder, or -1. */
function rank(risk) {
  return RISK_CLASSES.indexOf(risk)
}

/**
 * Validate a call against the ladder before anything runs.
 *
 * Throws a MonolithError with a code the caller can act on: `invalid-risk`,
 * `risk-mismatch`, `confirmation-required`, `verification-required`.
 */
export function checkCall({ code, risk, verify, confirm }) {
  if (rank(risk) < 0) {
    throw new MonolithError('invalid-risk', `risk must be one of ${RISK_CLASSES.join(', ')}; got ${JSON.stringify(risk)}`)
  }
  // The expect runs as Python too, so it is scanned with the same patterns: a
  // destructive expression hidden in the verification must raise the class.
  const inferred = inferRisk(`${String(code ?? '')}\n${String(verify ?? '')}`)
  if (rank(inferred) > rank(risk)) {
    throw new MonolithError(
      'risk-mismatch',
      `the code and its expect ${RISK_MEANING[inferred].split(':')[0]} (${inferred}); declare at least ${inferred} so the ladder can gate it`,
    )
  }
  if (NEEDS_CONFIRMATION.has(risk) && confirm !== 'apply') {
    throw new MonolithError('confirmation-required', `${risk} changes saved state; pass confirm: 'apply' to run it`)
  }
  if (NEEDS_VERIFICATION.has(risk) && !String(verify ?? '').trim()) {
    throw new MonolithError('verification-required', `${risk} must be verified; pass an expect expression that evaluates to true`)
  }
  return { risk, inferred }
}

/** Marker every generated execution envelope starts with. */
export function buildScript({ code, verify }) {
  const request = JSON.stringify({ code: String(code ?? ''), verify: String(verify ?? '') })
  return `${EXEC_SCRIPT_MARKER}
import ast as _upapi_ast
import json as _upapi_json
import re as _upapi_re
import traceback as _upapi_traceback
import unreal as _upapi_unreal

_upapi_request = _upapi_json.loads(${JSON.stringify(request)})
_upapi_result = {"ok": False, "error": None, "verify": None}
_upapi_deny_names = frozenset(["eval", "exec", "compile", "__import__", "open", "input", "breakpoint"])
_upapi_mutating = _upapi_re.compile(r"^(save_|delete_|destroy_|set_|create_|rename_|duplicate_|spawn_|import_|remove_|write_)", _upapi_re.IGNORECASE)


def _upapi_check_verify(source):
    """Refuse an expect expression that could change state.

    This is a policy, not a sandbox: it makes the honest failure mode visible
    (a predicate that calls something mutating is rejected) and it closes the
    dynamic-dispatch form that a text scan cannot see.
    """
    tree = _upapi_ast.parse(source, mode="eval")
    for node in _upapi_ast.walk(tree):
        if isinstance(node, (_upapi_ast.Import, _upapi_ast.ImportFrom, _upapi_ast.Lambda, _upapi_ast.NamedExpr)):
            raise PermissionError("the expect expression must stay a read-only predicate; " + type(node).__name__ + " is not allowed")
        if isinstance(node, _upapi_ast.Name) and node.id in _upapi_deny_names:
            raise PermissionError("the expect expression may not touch " + node.id + "()")
        if isinstance(node, _upapi_ast.Attribute) and isinstance(node.ctx, (_upapi_ast.Store, _upapi_ast.Del)):
            raise PermissionError("the expect expression may not assign to attributes")
        if isinstance(node, _upapi_ast.Call):
            target = node.func
            if isinstance(target, _upapi_ast.Attribute):
                if _upapi_mutating.match(target.attr):
                    raise PermissionError("the expect expression may not call " + target.attr + "(); verification must not change state")
            elif isinstance(target, _upapi_ast.Call):
                raise PermissionError("the expect expression may not call the result of another call")


# One namespace for both halves: the code's names must be visible to the expect.
_upapi_ns = {"unreal": _upapi_unreal, "__name__": "__dsh__"}
try:
    exec(compile(_upapi_request["code"], "<dsh-unreal-python-api>", "exec"), _upapi_ns)
    _upapi_result["ok"] = True
except Exception:
    _upapi_result["error"] = _upapi_traceback.format_exc(limit=4)
# A failed run has nothing to verify, and its expect must not run either.
if _upapi_request["verify"] and _upapi_result["ok"]:
    try:
        _upapi_check_verify(_upapi_request["verify"])
        _upapi_result["verify"] = eval(compile(_upapi_request["verify"], "<dsh-unreal-python-api-verify>", "eval"), _upapi_ns)
    except Exception:
        _upapi_result["verify"] = {"error": _upapi_traceback.format_exc(limit=4)}
print("UPAPI_EXEC " + _upapi_json.dumps(_upapi_result))
`
}

/** Read the one result line out of the editor's output entries. */
export function parseExecutionResult(payload) {
  const entries = Array.isArray(payload?.output) ? payload.output : []
  const text = entries.map((entry) => (typeof entry?.output === 'string' ? entry.output : '')).join('\n')
  const line = text
    .split(/\r?\n/)
    .find((candidate) => candidate.startsWith('UPAPI_EXEC '))
  if (line === undefined) {
    throw new MonolithError('protocol', 'the execution envelope returned no result line; nothing was verified')
  }
  try {
    return JSON.parse(line.slice('UPAPI_EXEC '.length))
  } catch (error) {
    throw new MonolithError('protocol', `the execution envelope returned unreadable JSON: ${error.message}`)
  }
}

/**
 * Run one ladder check and report exactly what was and was not proven.
 *
 * `verified` is true only when the code succeeded AND the expect expression, if
 * one was required, evaluated to true. A successful call with a failing expect
 * is reported as unverified, never as success.
 */
export async function executePython({ client, code, risk, verify, confirm, signal }) {
  const checked = checkCall({ code, risk, verify, confirm })
  const payload = await client.runScript(buildScript({ code, verify }), { signal })
  const result = parseExecutionResult(payload)
  const verifyOk = result.verify === true
  return {
    risk: checked.risk,
    inferred: checked.inferred,
    ok: result.ok === true,
    error: typeof result.error === 'string' ? result.error : null,
    expect: verifyOk,
    verify: result.verify ?? null,
    verified: result.ok === true && (!String(verify ?? '').trim() || verifyOk),
  }
}
