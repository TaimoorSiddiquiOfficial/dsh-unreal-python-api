/**
 * Monolith adapter: the smallest MCP client that can read from the editor.
 *
 * The plugin deliberately does not own an editor bridge. Monolith already runs
 * inside the Unreal Editor and speaks MCP over HTTP on port 9316, so this module
 * only performs the MCP handshake and forwards a tool call. Nothing here can
 * mutate a project on its own: read-only calls must pass `READ_ONLY_ACTIONS`,
 * and every transport problem becomes a typed error with the endpoint in it.
 *
 * @module
 */

import { createMcpClient, McpError } from './mcp-client.js'
import { READ_ACTIONS_BY_NAMESPACE } from './monolith-read-actions.js'

/** The streamable-HTTP endpoint the Monolith plugin serves. */
export const DEFAULT_MONOLITH_URL = 'http://127.0.0.1:9316/mcp'

/**
 * First line of the only script this plugin ever lets the editor execute.
 *
 * `lib/runtime.js` builds that script; `runProbe` refuses anything else, so the
 * editor-side Python surface stays one fixed, reviewable probe.
 */
export const PROBE_SCRIPT_MARKER = '# dsh-unreal-python-api runtime probe'

export const EXEC_SCRIPT_MARKER = '# dsh-unreal-python-api execute script'

/** First line of the read-only asset-audit envelope (see `lib/audit.js`). */
export const AUDIT_SCRIPT_MARKER = '# dsh-unreal-python-api audit script'

/** Monolith tools this plugin may call at all. */
export const READ_ONLY_TOOLS = new Set([
  'monolith_status',
  'monolith_discover',
  'monolith_guide',
  'describe_query',
  'project_query',
  'source_query',
  'editor_query',
  'mesh_query',
  'ai_query',
])

/**
 * Actions that only read state. A tool that is not listed here is either absent
 * from `READ_ONLY_TOOLS` or passed without an action on purpose.
 */
export const READ_ONLY_ACTIONS = new Set([
  'get_stats',
  'search',
  'find_by_type',
  'find_references',
  'get_asset_details',
  'get_saved_asset_state',
  'list_gameplay_tags',
  'search_gameplay_tags',
  'get_module_info',
  'get_class_hierarchy',
  'get_signature',
  'read_source',
  'read_file',
  'search_source',
  'get_include_path',
  'verify_symbols',
  'check_deprecations',
  'find_example_usage',
  'find_callers',
  'find_callees',
  'audit_module_dep_reality',
  'suggest_build_cs_deps',
  'get_viewport_info',
  'get_log_stats',
  'get_log_categories',
  'get_recent_logs',
  'search_logs',
  'tail_log',
  'get_build_status',
  'get_build_summary',
  'list_dirty_packages',
  'list_errored_blueprints',
  'get_module_status',
  'list_automation_tests',
  'get_stat_group_values',
  'inspect_material_pbr',
  'inspect_texture_channels',
  'get_mesh_info',
  'get_actor_info',
  'get_actor_properties',
  'get_level_actors',
])

/**
 * Read-only actions for tools whose action space is much larger than the shared
 * set (`mesh_query` has 241 actions, `ai_query` 160). These stay explicit, so a
 * new mutating action cannot become reachable just because it shares a verb.
 */
export const READ_ONLY_TOOL_ACTIONS = {
  mesh_query: new Set([
    'get_mesh_info',
    'get_mesh_bounds',
    'get_mesh_materials',
    'get_mesh_lods',
    'get_mesh_collision',
    'get_mesh_uvs',
    'analyze_skeletal_mesh',
    'analyze_mesh_quality',
    'compare_meshes',
    'get_vertex_data',
    'search_meshes_by_size',
    'get_mesh_catalog_stats',
    'get_actor_info',
    'query_raycast',
    'query_multi_raycast',
    'query_radial_sweep',
    'query_overlap',
    'query_nearest',
    'query_line_of_sight',
    'get_actors_in_volume',
    'get_scene_bounds',
    'get_scene_statistics',
    'get_spatial_relationships',
    'query_navmesh',
    'get_blockout_volumes',
    'get_blockout_volume_info',
    'match_asset_to_blockout',
    'scan_volume',
    'analyze_sightlines',
    'find_hiding_spots',
    'find_ambush_points',
    'analyze_choke_points',
    'analyze_escape_routes',
    'classify_zone_tension',
    'analyze_pacing_curve',
    'find_dead_ends',
    'validate_path_width',
    'validate_navigation_complexity',
    'analyze_visual_contrast',
    'find_rest_points',
    'validate_interactive_reach',
    'get_region_performance',
    'estimate_placement_cost',
    'find_overdraw_hotspots',
    'analyze_shadow_cost',
    'get_triangle_budget',
    'sample_light_levels',
    'find_dark_corners',
    'analyze_light_transitions',
    'get_light_coverage',
    'suggest_light_placement',
    'analyze_prop_density',
    'get_audio_volumes',
    'get_surface_materials',
    'estimate_footstep_sound',
    'analyze_room_acoustics',
    'analyze_sound_propagation',
    'find_loud_surfaces',
    'find_sound_paths',
    'can_ai_hear_from',
    'get_stealth_map',
    'find_quiet_path',
    'suggest_audio_volumes',
    'list_room_templates',
    'get_room_template',
    'validate_game_ready',
    'suggest_lod_strategy',
    'batch_validate',
    'compare_lod_chain',
    'get_actor_component_properties',
    'get_actor_properties',
    'find_instancing_candidates',
    'analyze_texel_density',
    'analyze_material_cost_in_region',
    'analyze_lightmap_density',
    'predict_player_paths',
    'evaluate_spawn_point',
    'suggest_scare_positions',
    'evaluate_encounter_pacing',
    'get_level_actors',
    'measure_distance',
    'list_storytelling_patterns',
    'list_acoustic_profiles',
    'list_genre_presets',
    'design_encounter',
    'suggest_patrol_route',
    'analyze_ai_territory',
    'evaluate_safe_room',
    'analyze_level_pacing_structure',
    'validate_horror_intensity',
    'validate_naming_conventions',
    'analyze_texture_budget',
    'analyze_framing',
    'evaluate_monster_reveal',
    'analyze_co_op_balance',
    'list_building_archetypes',
    'get_building_archetype',
    'query_room_at',
    'query_adjacent_rooms',
    'query_rooms_by_filter',
    'query_building_exits',
    'path_between_rooms',
    'list_furniture_presets',
    'list_cached_meshes',
    'validate_cache',
    'get_cache_stats',
    'list_facade_styles',
    'sample_terrain_grid',
    'analyze_building_site',
    'validate_building',
  ]),
  ai_query: new Set([
    'list_blackboards',
    'get_blackboard',
    'get_bb_key_details',
    'get_behavior_tree',
    'list_behavior_trees',
    'list_bt_node_classes',
    'get_bt_node_properties',
    'validate_behavior_tree',
    'list_ai_controllers',
    'get_ai_controller',
    'get_ai_team',
    'get_ai_actors',
    'get_perception_config',
    'get_ai_system_config',
    'get_nav_system_config',
    'get_navmesh_config',
    'get_navmesh_stats',
    'list_nav_bounds_volumes',
    'get_nav_build_status',
    'list_nav_areas',
    'list_nav_links',
    'find_path',
    'test_path',
    'project_point_to_navigation',
    'get_random_navigable_point',
    'navigation_raycast',
    'get_crowd_manager_config',
    'analyze_navigation_coverage',
    'get_ai_overview',
    'list_ai_node_types',
    'search_ai_assets',
    'validate_ai_data_flow',
    'find_eqs_references',
    'find_so_references',
    'lint_behavior_tree',
    'lint_state_tree',
    'detect_ai_circular_references',
    'get_ai_behavior_summary',
    'list_mass_entity_configs',
    'get_mass_entity_config',
    'list_mass_traits',
    'list_mass_processors',
    'validate_mass_entity_config',
    'get_mass_entity_stats',
    'list_zone_graphs',
    'query_zone_lanes',
    'get_zone_lane_info',
    'runtime_get_bb_value',
    'runtime_get_bt_state',
    'runtime_get_bt_execution_path',
    'runtime_get_perceived_actors',
    'runtime_check_perception',
    'runtime_get_st_active_states',
    'runtime_find_smart_objects',
    'runtime_run_eqs_query',
    'hello_world_ai',
    'batch_validate_ai_assets',
    'validate_ai_controller',
  ]),
}

/**
 * The remaining allowlisted tools take their read actions from the generated
 * catalog, so a name that exists only in another namespace is not accepted.
 * `mesh_query` and `ai_query` keep their hand-written sets and gain whatever the
 * catalog adds, so narrowing the generator cannot silently remove a capability.
 */
READ_ONLY_TOOL_ACTIONS.describe_query = new Set(['schema', 'list_targets', 'action_schema'])
READ_ONLY_TOOL_ACTIONS.editor_query = new Set(READ_ACTIONS_BY_NAMESPACE.editor ?? [])
READ_ONLY_TOOL_ACTIONS.project_query = new Set(READ_ACTIONS_BY_NAMESPACE.project ?? [])
READ_ONLY_TOOL_ACTIONS.source_query = new Set(READ_ACTIONS_BY_NAMESPACE.source ?? [])
for (const [tool, namespace] of [['mesh_query', 'mesh'], ['ai_query', 'ai']]) {
  for (const action of READ_ACTIONS_BY_NAMESPACE[namespace] ?? []) {
    READ_ONLY_TOOL_ACTIONS[tool].add(action)
  }
}

// Wire the generated catalog for every namespace whose action space is read-only
// (1.58.0). Until then the catalog described 25 namespaces but only mesh/ai and the
// four explicit tools were reachable: docs claimed an allowlist that the policy
// never consulted. The six explicit tools above keep their hand-written sets.
const EXPLICIT_TOOL_SETS = new Set(['describe_query', 'editor_query', 'project_query', 'source_query', 'mesh_query', 'ai_query'])
for (const [namespace, actions] of Object.entries(READ_ACTIONS_BY_NAMESPACE)) {
  const tool = `${namespace}_query`
  if (EXPLICIT_TOOL_SETS.has(tool)) continue
  READ_ONLY_TOOL_ACTIONS[tool] = new Set(actions)
  READ_ONLY_TOOLS.add(tool)
}



/** A failure that names its cause instead of surfacing a raw fetch error. */
export class MonolithError extends Error {
  /**
   * @param {string} code One of `disconnected`, `timeout`, `http`, `rpc`, `not-read-only`, `protocol`.
   * @param {string} message Human-readable explanation, including the endpoint.
   * @param {ErrorOptions} [options]
   */
  constructor(code, message, options) {
    super(message, options)
    this.name = 'MonolithError'
    this.code = code
  }
}

/**
 * Build a client for one Monolith endpoint.
 *
 * @param {{ url?: string, timeoutMs?: number, clientName?: string, telemetry?: { bump?: Function, fail?: Function } }} [options]
 */
export function createMonolithClient(options = {}) {
  const url = options.url ?? DEFAULT_MONOLITH_URL
  const timeoutMs = options.timeoutMs ?? 8000
  const clientName = options.clientName ?? 'dsh-unreal-python-api'
  // Optional counters; a missing telemetry object must never change behaviour.
  const count = (name) => { try { options.telemetry?.bump?.(name) } catch { /* counters never throw */ } }
  const failWith = (what, detail) => { try { options.telemetry?.fail?.(what, detail) } catch { /* same */ } }
  // The transport, the handshake and the error vocabulary live in lib/mcp-client.js
  // and are shared with the Obsidian connection, so this module only adds what is
  // specific to the editor: read-only policy and the three fixed Python envelopes.
  const channel = createMcpClient({
    url,
    label: 'Monolith',
    timeoutMs,
    clientName,
    clientVersion: '1.0.0',
  })

  /**
   * Translate the shared client's failures into this module's error type.
   *
   * `MonolithError` stays the public contract (its `code` values are relied on by
   * the tools), so a shared `McpError` is converted here and never leaked.
   *
   * @param {unknown} error
   */
  function asMonolithError(error) {
    if (error instanceof McpError) return new MonolithError(error.code, error.message, { cause: error })
    return error
  }

  /**
   * @param {string} method
   * @param {Record<string, unknown> | undefined} params
   * @param {{ signal?: AbortSignal | undefined, timeoutMs?: number | undefined }} [callOptions]
   */
  async function rpc(method, params, callOptions = {}) {
    try {
      // Both halves travel: the caller's cancellation and its deadline. A long
      // envelope (audit page, execution) may take longer than the quick-call
      // default, and the shared client already refuses to run without a deadline.
      const result = await channel.rpc(method, params, { signal: callOptions.signal, timeoutMs: callOptions.timeoutMs })
      count('mcp.rpc')
      return result
    } catch (error) {
      const converted = asMonolithError(error)
      if (converted?.code === 'timeout') {
        count('mcp.timeout')
        failWith('mcp.timeout', { method })
      } else if (converted?.code === 'session-invalid') {
        // The shared client throws `session-invalid` for a lost stateful session.
        // A `tools/call` may already have run on the server, so it is never
        // replayed: drop the cached handshake so the NEXT call re-initialises,
        // and report a recoverable code instead of wedging every editor tool
        // until the DSH process restarts.
        count('mcp.session_invalid')
        failWith('mcp.session_invalid', { method })
        channel.forgetSession()
        throw new MonolithError(
          'session-expired',
          'Monolith answered that the session is gone; the call was NOT repeated because it may already have run. Call again to start a new session.',
        )
      }
      throw converted
    }
  }

  /**
   * Perform the MCP handshake once per client.
   *
   * A rejected handshake is NOT cached: an agent that starts before the editor
   * would otherwise keep reporting "not reachable" forever, even after the
   * editor comes up. The shared client clears the slot on failure.
   */
  async function initialize() {
    try {
      return await channel.initialize()
    } catch (error) {
      throw asMonolithError(error)
    }
  }

  /**
   * Call one Monolith tool and parse its JSON payload.
   *
   * @param {string} name
   * @param {Record<string, unknown>} [args]
   * @param {{ signal?: AbortSignal }} [options]
   */
  async function callTool(name, args = {}, callOptions = {}) {
    await initialize()
    const result = await rpc('tools/call', { name, arguments: args }, callOptions)
    const text = result?.content?.find?.((part) => part.type === 'text')?.text ?? ''
    if (!text) {
      throw new MonolithError('protocol', `Monolith tool ${name} returned no text content.`)
    }
    try {
      return JSON.parse(text)
    } catch {
      return { text }
    }
  }

  /**
   * Call a tool only when it, and its action, are known read-only.
   *
   * @param {string} name
   * @param {Record<string, unknown>} [args]
   * @param {{ signal?: AbortSignal }} [options]
   */
  async function callReadOnly(name, args = {}, callOptions = {}) {
    if (!READ_ONLY_TOOLS.has(name)) {
      throw new MonolithError('not-read-only', `${name} is not on the read-only allowlist of this plugin.`)
    }
    if (args.action !== undefined && typeof args.action !== 'string') {
      throw new MonolithError('not-read-only', `${name}.action must be a string from the read-only allowlist.`)
    }
    const action = typeof args.action === 'string' ? args.action : undefined
    if (name === 'editor_query' && action === undefined) {
      // Fail closed: an editor call without a named action cannot be proven read-only.
      throw new MonolithError('not-read-only', 'editor_query needs an action from the read-only allowlist.')
    }
    const perTool = READ_ONLY_TOOL_ACTIONS[name]
    // Mirror the gateway's per-tool check: every allowlisted tool that takes an
    // action owns an explicit set, and the rest (status, discover, guide) take no
    // action at all. The old flat READ_ONLY_ACTIONS was a cross-tool superset
    // that admitted, for example, a mesh read routed through project_query.
    const allowed = perTool ? perTool.has(action) : action === undefined
    if (action !== undefined && !allowed) {
      throw new MonolithError(
        'not-read-only',
        `${name}.${action} is not on the read-only allowlist of this plugin; this slice never mutates a project.`,
      )
    }
    return callTool(name, args, callOptions)
  }

  /** Read the server's own status payload. */
  async function status() {
    return callReadOnly('monolith_status')
  }

  /**
   * Run this plugin's own fixed probe script.
   *
   * `editor.run_python` stays off the read-only allowlist because it would let a
   * caller run arbitrary code. This method is its only caller, and it refuses any
   * script that does not start with `PROBE_SCRIPT_MARKER`: the probe carries the
   * requested symbol names as JSON data, never as code.
   *
   * @param {string} script
   * @param {{ signal?: AbortSignal }} [options]
   */
  async function runProbe(script, callOptions = {}) {
    if (typeof script !== 'string' || !script.startsWith(PROBE_SCRIPT_MARKER)) {
      throw new MonolithError(
        'not-read-only',
        "runProbe accepts only this plugin's fixed runtime probe script.",
      )
    }
    return callTool(
      'editor_query',
      {
        action: 'run_python',
        params: { command: script, mode: 'execute_file', unattended: true, clean_globals: true },
      },
      callOptions,
    )
  }

  /**
   * Run the execution envelope this plugin builds for the risk ladder.
   *
   * Same shape as `runProbe`: `editor.run_python` is not on the read-only
   * allowlist, so this method is its second and last caller, and it refuses any
   * script that does not start with `EXEC_SCRIPT_MARKER`. The caller's code
   * travels inside a JSON literal that the envelope parses, never as the
   * envelope itself.
   *
   * @param {string} script
   * @param {{ signal?: AbortSignal }} [options]
   */
  async function runScript(script, callOptions = {}) {
    if (typeof script !== 'string' || !script.startsWith(EXEC_SCRIPT_MARKER)) {
      throw new MonolithError(
        'not-read-only',
        "runScript accepts only this plugin's fixed execution envelope.",
      )
    }
    return callTool(
      'editor_query',
      {
        action: 'run_python',
        // clean_globals stays off: the envelope already runs in its own namespace
        // and drops it before returning, and clearing the shared global namespace
        // also destroys state other editor plugins put there.
        params: { command: script, mode: 'execute_file', unattended: true, clean_globals: false },
      },
      callOptions,
    )
  }

  /**
   * Run the read-only asset-audit envelope.
   *
   * Same shape as `runScript`: `editor.run_python` is not on the read-only
   * allowlist, so this method is its third and last caller, and it refuses any
   * script that does not start with `AUDIT_SCRIPT_MARKER`. The audit never
   * loads, saves, deletes or renames anything; it only asks the Asset Registry.
   *
   * @param {string} script
   * @param {{ signal?: AbortSignal }} [callOptions]
   */
  async function runAudit(script, callOptions = {}) {
    if (typeof script !== 'string' || !script.startsWith(AUDIT_SCRIPT_MARKER)) {
      throw new MonolithError(
        'not-read-only',
        "runAudit accepts only this plugin's fixed audit envelope.",
      )
    }
    return callTool(
      'editor_query',
      {
        action: 'run_python',
        params: { command: script, mode: 'execute_file', unattended: true, clean_globals: false },
      },
      callOptions,
    )
  }

  return { url, initialize, callTool, callReadOnly, status, runProbe, runScript, runAudit }
}

/**
 * Turn a Monolith engine string such as `++UE5+Release-5.8-CL-58902052` into `5.8`.
 *
 * @param {unknown} value
 * @returns {string | null}
 */
export function engineVersionFromBuildString(value) {
  if (typeof value !== 'string') return null
  const match = /(\d+)\.(\d+)/.exec(value)
  return match ? `${match[1]}.${match[2]}` : null
}
