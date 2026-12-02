/**
 * The execution ladder: run Python in the open editor, but only as far as the
 * declared risk class allows, and never report success that was not verified.
 *
 * A tool call declares R0..R4. The class is not decoration: it decides whether
 * the call may persist (R3/R4 need `confirm: 'apply'`) and whether a read-back
 * expression is mandatory (R2 and above). Declaring less than the code does is
 * refused, so a read claim cannot smuggle a save through.
 */

import { randomBytes } from 'node:crypto'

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
  /save_\w+\s*\(/i,
  /\.save\s*\(/i,
  /write_text\s*\(/i,
  /write_bytes\s*\(/i,
  /\.write\s*\(/i,
  /open\s*\([^)]*['"](?:w|a|x|\+)/i,
  // A persisting mutator referenced without a call (a partial, __call__ or an
  // alias) still carries its name; the class stays R3, which needs confirmation.
  /\.(?:save|import|move|copy|duplicate|rename|create)_\w+(?!\s*\()/i,
]

/** Calls that destroy state. */
const DESTRUCTIVE_PATTERNS = [
  /delete_\w+\s*\(/i,
  /destroy_\w+\s*\(/i,
  /os\.remove\s*\(/i,
  /os\.unlink\s*\(/i,
  /os\.rmdir\s*\(/i,
  /os\.system\s*\(/i,
  /os\.popen\s*\(/i,
  /shutil\.rmtree\s*\(/i,
  /shutil\.move\s*\(/i,
  /subprocess\./i,
  // `Path('x').unlink()` and friends never spell os.*, but they still delete.
  /\.unlink\s*\(/i,
  /\.rmdir\s*\(/i,
  /\.rename\s*\(/i,
  // The console is one call whose string argument the scanner cannot read:
  // `SaveAll` persists, `QUIT_EDITOR` throws the session away, and cvars can
  // reach almost anything, so every console command is treated as destructive.
  /execute_console_command\s*\(/i,
  // Dynamic lookup on the Unreal namespace can reach any mutator, including one
  // whose name is assembled at runtime ("save" + "_asset"), so it is refused at
  // every class below R4 rather than trusted.
  /getattr\s*\(\s*(?:unreal\b|_upapi_unreal\b|type\s*\(\s*(?:unreal\b|_upapi_unreal\b))/i,
  /setattr\s*\(\s*(?:unreal\b|_upapi_unreal\b)/i,
  /\bvars\s*\(\s*(?:unreal\b|_upapi_unreal\b)/i,
  /\.__dict__\s*\[/i,
  // A destructive mutator referenced without a call parenthesis (a partial,
  // __call__, a comprehension or a plain alias) still carries its name.
  /\.(?:delete|destroy)_\w+(?!\s*\()/i,
  // Import machinery that can reach a destructive function without naming it here.
  /__import__\s*\(/i,
  /importlib\./i,
  /(?:^|[^.\w])eval\s*\(/i,
  /(?:^|[^.\w])exec\s*\(/i,
  // getattr(obj, 'delete_asset')(...) hides the mutating name behind a string.
  /getattr\s*\([^)]*['"](?:delete|destroy|remove|save|set_|spawn|create|rename|duplicate|import)_/i,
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

/**
 * The pure builtins a verification expression may call. Everything else has to
 * be an approved read-only query, so a harmless-looking name cannot smuggle a
 * destructive callable in through an alias or a computed target.
 */
export const VERIFY_SAFE_CALLS = Object.freeze(['all', 'any', 'bool', 'float', 'int', 'isinstance', 'len', 'max', 'min', 'sorted', 'str', 'sum'])

/**
 * The Unreal queries a verification expression may call, by their full dotted
 * path. These are read-only by contract; extending the list is a deliberate
 * code change with a test, never a wildcard over a class or module.
 */
export const VERIFY_APPROVED_QUERIES = Object.freeze([
  'unreal.EditorAssetLibrary.does_asset_exist',
  'unreal.EditorAssetLibrary.list_assets',
])

/** Marker every generated execution envelope starts with. */
export function buildScript({ code, verify, token = '' }) {
  const request = JSON.stringify({ code: String(code ?? ''), verify: String(verify ?? '') })
  return `${EXEC_SCRIPT_MARKER}
import ast as _upapi_ast
import json as _upapi_json
import traceback as _upapi_traceback
import unreal as _upapi_unreal

_upapi_request = _upapi_json.loads(${JSON.stringify(request)})
_upapi_result = {"ok": False, "error": None, "verify": None}
_upapi_safe_calls = {${VERIFY_SAFE_CALLS.map((name) => `"${name}": ${name}`).join(', ')}}
_upapi_queries = {}
for _upapi_dotted_path in ${JSON.stringify([...VERIFY_APPROVED_QUERIES])}:
    _upapi_target = _upapi_unreal
    for _upapi_part in _upapi_dotted_path.split(".")[1:]:
        _upapi_target = getattr(_upapi_target, _upapi_part, None)
        if _upapi_target is None:
            break
    if _upapi_target is not None:
        _upapi_queries[_upapi_dotted_path] = _upapi_target
_upapi_value_types = (bool, int, float, str, bytes, type(None), list, tuple, dict, set, frozenset)


class _UpapiVerifyError(PermissionError):
    """The verification policy refused this expression."""


def _upapi_verify_context(namespace):
    """Values the verification may read: no callables, no modules, no aliases."""
    context = {}
    for key, value in namespace.items():
        if key.startswith("__"):
            continue
        if isinstance(value, _upapi_value_types) and not callable(value):
            context[key] = value
    return context


def _upapi_dotted(node):
    parts = []
    while isinstance(node, _upapi_ast.Attribute):
        parts.append(node.attr)
        node = node.value
    if not isinstance(node, _upapi_ast.Name):
        return None
    parts.append(node.id)
    return ".".join(reversed(parts))


def _upapi_compare(left, op, right):
    order = (_upapi_ast.Eq, _upapi_ast.NotEq, _upapi_ast.Lt, _upapi_ast.LtE,
             _upapi_ast.Gt, _upapi_ast.GtE, _upapi_ast.In, _upapi_ast.NotIn,
             _upapi_ast.Is, _upapi_ast.IsNot)
    if not isinstance(op, order):
        raise _UpapiVerifyError("the expect expression may not use " + type(op).__name__ + " in a comparison")
    if isinstance(op, _upapi_ast.Eq):
        return left == right
    if isinstance(op, _upapi_ast.NotEq):
        return left != right
    if isinstance(op, _upapi_ast.Lt):
        return left < right
    if isinstance(op, _upapi_ast.LtE):
        return left <= right
    if isinstance(op, _upapi_ast.Gt):
        return left > right
    if isinstance(op, _upapi_ast.GtE):
        return left >= right
    if isinstance(op, _upapi_ast.In):
        return left in right
    if isinstance(op, _upapi_ast.NotIn):
        return left not in right
    if isinstance(op, _upapi_ast.Is):
        return left is right
    return left is not right


def _upapi_eval(node, context):
    """Evaluate a verification expression over an explicit, fixed grammar."""
    if isinstance(node, _upapi_ast.Constant):
        return node.value
    if isinstance(node, _upapi_ast.Name):
        if node.id not in context:
            raise _UpapiVerifyError("the expect expression may not use " + node.id + "; only values the code computed are available to it")
        value = context[node.id]
        if callable(value):
            raise _UpapiVerifyError("the expect expression may not call " + node.id + "() through an alias; only values are visible")
        return value
    if isinstance(node, _upapi_ast.UnaryOp):
        operand = _upapi_eval(node.operand, context)
        if isinstance(node.op, _upapi_ast.Not):
            return not operand
        if isinstance(node.op, _upapi_ast.USub):
            return -operand
        if isinstance(node.op, _upapi_ast.UAdd):
            return +operand
        raise _UpapiVerifyError("the expect expression may not use " + type(node.op).__name__)
    if isinstance(node, _upapi_ast.BoolOp):
        values = [_upapi_eval(value, context) for value in node.values]
        if isinstance(node.op, _upapi_ast.And):
            return all(values)
        if isinstance(node.op, _upapi_ast.Or):
            return any(values)
        raise _UpapiVerifyError("the expect expression may not use " + type(node.op).__name__)
    if isinstance(node, _upapi_ast.BinOp):
        left = _upapi_eval(node.left, context)
        right = _upapi_eval(node.right, context)
        if isinstance(node.op, _upapi_ast.Add):
            return left + right
        if isinstance(node.op, _upapi_ast.Sub):
            return left - right
        if isinstance(node.op, _upapi_ast.Mult):
            return left * right
        if isinstance(node.op, _upapi_ast.Div):
            return left / right
        if isinstance(node.op, _upapi_ast.Mod):
            return left % right
        raise _UpapiVerifyError("the expect expression may not use " + type(node.op).__name__)
    if isinstance(node, _upapi_ast.Compare):
        left = _upapi_eval(node.left, context)
        for op, comparator in zip(node.ops, node.comparators):
            right = _upapi_eval(comparator, context)
            if not _upapi_compare(left, op, right):
                return False
            left = right
        return True
    if isinstance(node, (_upapi_ast.List, _upapi_ast.Tuple, _upapi_ast.Set)):
        values = [_upapi_eval(element, context) for element in node.elts]
        if isinstance(node, _upapi_ast.List):
            return values
        if isinstance(node, _upapi_ast.Tuple):
            return tuple(values)
        return set(values)
    if isinstance(node, _upapi_ast.Dict):
        result = {}
        for key_node, value_node in zip(node.keys, node.values):
            if key_node is None:
                raise _UpapiVerifyError("the expect expression may not spread a mapping into a literal")
            result[_upapi_eval(key_node, context)] = _upapi_eval(value_node, context)
        return result
    if isinstance(node, _upapi_ast.Subscript):
        container = _upapi_eval(node.value, context)
        index = _upapi_eval(node.slice, context)
        return container[index]
    if isinstance(node, _upapi_ast.Call):
        arguments = [_upapi_eval(argument, context) for argument in node.args]
        keywords = {}
        for keyword in node.keywords:
            if keyword.arg is None:
                raise _UpapiVerifyError("the expect expression may not spread arguments into a call")
            keywords[keyword.arg] = _upapi_eval(keyword.value, context)
        target = node.func
        if isinstance(target, _upapi_ast.Name):
            if target.id not in _upapi_safe_calls:
                raise _UpapiVerifyError("the expect expression may not call " + target.id + "(); allowed calls are the pure builtins and the approved read-only queries")
            return _upapi_safe_calls[target.id](*arguments, **keywords)
        if isinstance(target, _upapi_ast.Attribute):
            path = _upapi_dotted(target)
            if path is None or path not in _upapi_queries:
                raise _UpapiVerifyError("the expect expression may only call an approved read-only query; " + str(path) + " is not one")
            return _upapi_queries[path](*arguments, **keywords)
        raise _UpapiVerifyError("the expect expression may not call a computed target; only a named builtin or an approved query can be called")
    raise _UpapiVerifyError("the expect expression uses syntax the verification policy does not allow: " + type(node).__name__)


# One namespace for both halves: the code's names must be visible to the expect.
# A per-call token: output that merely starts with UPAPI_EXEC is no longer a
# result. The token is visible to code that reads this process's globals, so it
# stops naive forgery, not a determined script; the ladder and the host identity
# remain the controls.
_upapi_token = "${token}"
_upapi_ns = {"unreal": _upapi_unreal, "__name__": "__dsh__"}
try:
    try:
        exec(compile(_upapi_request["code"], "<dsh-unreal-python-api>", "exec"), _upapi_ns)
        _upapi_result["ok"] = True
    except Exception:
        _upapi_result["error"] = _upapi_traceback.format_exc(limit=4)
    # A failed run has nothing to verify, and its expect must not run either.
    if _upapi_request["verify"] and _upapi_result["ok"]:
        try:
            _upapi_tree = _upapi_ast.parse(_upapi_request["verify"], mode="eval")
            _upapi_result["verify"] = _upapi_eval(_upapi_tree.body, _upapi_verify_context(_upapi_ns))
        except Exception:
            _upapi_result["verify"] = {"error": _upapi_traceback.format_exc(limit=4)}
finally:
    # Release everything the code left behind before returning. A Python-held
    # UObject that outlives the object is the classic PythonScriptPlugin access
    # violation: the editor keeps running and then dies a few seconds later in a
    # python311 frame. Clearing here drops the references on the game thread.
    _upapi_ns.clear()
print("UPAPI_EXEC " + _upapi_token + " " + _upapi_json.dumps(_upapi_result))
`
}

/** Read the one result line out of the editor's output entries. */
export function parseExecutionResult(payload, token) {
  if (typeof token !== 'string' || token === '') {
    throw new MonolithError('protocol', 'the execution result needs the per-call token; an unmarked line is not evidence')
  }
  const prefix = `UPAPI_EXEC ${token} `
  const entries = Array.isArray(payload?.output) ? payload.output : []
  const text = entries.map((entry) => (typeof entry?.output === 'string' ? entry.output : '')).join('\n')
  // The envelope is printed once, last. Taking the last matching line also
  // means a script that prints a copy earlier cannot displace the real one.
  const lines = text.split(/\r?\n/).filter((candidate) => candidate.startsWith(prefix))
  const line = lines.at(-1)
  if (line === undefined) {
    throw new MonolithError('protocol', 'the execution envelope returned no result line for this call; nothing was verified')
  }
  try {
    return JSON.parse(line.slice(prefix.length))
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
export async function executePython({ client, code, risk, verify, confirm, signal, timeoutMs }) {
  const checked = checkCall({ code, risk, verify, confirm })
  // The transport keeps its deadline: a caller may hand a longer one for a long
  // envelope, but never remove it (the shared client always sets a deadline).
  const token = randomBytes(16).toString('hex')
  const payload = await client.runScript(buildScript({ code, verify, token }), { signal, timeoutMs })
  const result = parseExecutionResult(payload, token)
  const expectRequired = String(verify ?? '').trim() !== ''
  const verifyOk = result.verify === true
  return {
    risk: checked.risk,
    inferred: checked.inferred,
    ok: result.ok === true,
    error: typeof result.error === 'string' ? result.error : null,
    expect: verifyOk,
    verify: result.verify ?? null,
    // `executed` says the code ran; `verified` says someone supplied an
    // assertion and it passed. Without an expect there is nothing to verify, so
    // a successful R0/R1 inspection is executed, never verified.
    executed: result.ok === true,
    verified: result.ok === true && expectRequired && verifyOk,
  }
}
