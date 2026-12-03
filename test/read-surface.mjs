import assert from 'node:assert/strict'
import { assertMonolithCall } from '../lib/mcp-policy.js'
import { READ_ONLY_TOOLS, READ_ONLY_TOOL_ACTIONS } from '../lib/monolith.js'

import { READ_ACTIONS_BY_NAMESPACE as namespaceCatalog } from '../lib/monolith-read-actions.js'

let passed = 0
function ok(label, fn) { fn(); passed += 1; process.stdout.write(`ok ${passed} - ${label}\n`) }
function refused(label, fn, pattern) {
  assert.throws(fn, (error) => error?.code === 'refused' && pattern.test(String(error.message)))
  passed += 1
  process.stdout.write(`ok ${passed} - ${label}\n`)
}

ok('every per-tool allowlist belongs to a gateway tool', () => {
  for (const name of Object.keys(READ_ONLY_TOOL_ACTIONS)) {
    assert.equal(READ_ONLY_TOOLS.has(name), true, `${name} must be in READ_ONLY_TOOLS`)
  }
  // 1.58.0: the curated catalog is only useful if its tools are admitted at all.
  for (const namespace of Object.keys(namespaceCatalog)) {
    assert.equal(READ_ONLY_TOOLS.has(`${namespace}_query`), true, `${namespace}_query must be admitted`)
  }
})
ok('mesh_query read actions pass', () => {
  assertMonolithCall('mesh_query', { action: 'query_raycast' })
  assertMonolithCall('mesh_query', { action: 'get_actor_info' })
  assertMonolithCall('mesh_query', { action: 'analyze_room_acoustics' })
})
refused('mesh_query spawn is refused', () => assertMonolithCall('mesh_query', { action: 'spawn_actor' }), /spawn_actor/)
refused('mesh_query delete is refused', () => assertMonolithCall('mesh_query', { action: 'delete_actors' }), /delete_actors/)
ok('ai_query read actions pass', () => {
  assertMonolithCall('ai_query', { action: 'runtime_get_bb_value' })
  assertMonolithCall('ai_query', { action: 'get_navmesh_stats' })
  assertMonolithCall('ai_query', { action: 'find_path' })
})
refused('ai_query runtime_set is refused', () => assertMonolithCall('ai_query', { action: 'runtime_set_bb_value' }), /runtime_set_bb_value/)
refused('ai_query create is refused', () => assertMonolithCall('ai_query', { action: 'create_blackboard' }), /create_blackboard/)
ok('editor_query read still passes', () => assertMonolithCall('editor_query', { action: 'get_viewport_info' }))
refused('run_python stays refused even with mutations enabled', () => assertMonolithCall('editor_query', { action: 'run_python' }, { allowMutations: true }), /run_python/)
ok('mutations flag admits a mesh mutation', () => assertMonolithCall('mesh_query', { action: 'spawn_actor' }, { allowMutations: true }))

ok('blueprint reads now pass through the gateway', () => {
  assertMonolithCall('blueprint_query', { action: 'list_graphs' })
  assertMonolithCall('blueprint_query', { action: 'resolve_node' })
})
refused('blueprint writes stay refused', () => assertMonolithCall('blueprint_query', { action: 'add_variable' }), /add_variable/)
ok('level sequence and pipeline reads pass', () => {
  assertMonolithCall('level_sequence_query', { action: 'list_directors' })
  assertMonolithCall('pipeline_query', { action: 'pr_review' })
})
refused('gameplay tag source registration is refused', () => assertMonolithCall('gameplay_tags_query', { action: 'add_source' }), /add_source/)
ok('cross-tool read names are refused', () => {
  // The old flat set accepted a read name from one namespace on another tool.
  assert.throws(() => assertMonolithCall('project_query', { action: 'get_mesh_info' }), /not on the plugin's read-only allowlist/)
  assert.throws(() => assertMonolithCall('source_query', { action: 'query_raycast' }), /not on the plugin's read-only allowlist/)
  assert.doesNotThrow(() => assertMonolithCall('describe_query', { action: 'schema' }))
  assert.throws(() => assertMonolithCall('monolith_status', { action: 'get_stats' }), /not on the plugin's read-only allowlist/)
})
process.stdout.write(`READ SURFACE OK (${passed} checks)\n`)
