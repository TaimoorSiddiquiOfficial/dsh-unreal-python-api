/**
 * Browser half of dsh-unreal-python-api.
 *
 * Registers a configuration page for this bundle into the Plugins page's
 * `plugins.bundle.config` slot, keyed by the bundle's package name, so the
 * scope setting stops being patch-file-only. The page reads and writes the
 * Host settings namespace of the bundle's own row (`unreal-python-api`)
 * through the shared client `configForms` service, which means a save here is
 * the same atomic `settings` write the Host already validates.
 *
 * Loaded as a lazy module by the Web module loader: `id` must equal the
 * package name, and the returned object is the cordis plugin.
 */
window.__ModuleLoader__.load({
  id: 'dsh-unreal-python-api',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    /** Host plugin entry id of this bundle's row; also its settings namespace. */
    const NAMESPACE = 'dsh-unreal-python-api';
    /** The bundle package name used as the `plugins.bundle.config` key. */
    const PACKAGE_NAME = 'dsh-unreal-python-api';
    const SCOPES = ['anywhere', 'unreal-project', 'workspaces'];
    /** Auth header shapes the self-hosted Obsidian server accepts. */
    const AUTH_HEADERS = ['Authorization', 'x-api-key'];
    /** What a knowledge write may do with the vault. */
    const MIRROR_MODES = ['off', 'append', 'readwrite'];
    /** Namespace candidates, in order: the bundle row id, then the legacy row id. */
    const FORM_IDS = [NAMESPACE, 'unreal-python-api'];
    /** Shown while the Host serves no form for this plugin yet. */
    const UNSERVED_SNAPSHOT = {
      value: {
        scope: 'anywhere',
        workspaces: [],
        exclude: [],
        knowledgeEnabled: true,
        knowledgeDir: '',
        obsidianUrl: '',
        obsidianApiKey: '',
        obsidianAuthHeader: 'Authorization',
        obsidianAuthScheme: 'Bearer',
        obsidianVaultPath: 'DSH/Unreal',
        obsidianMirror: 'off',
        obsidianAppendTool: '',
        obsidianAllowReplace: false,
        obsidianTimeoutMs: 10000,
        obsidianRetryMinutes: 0,
        mcpAllowMutations: false,
        mcpTimeoutMs: 60000,
      },
      revision: -1,
      writable: false,
    };
    const UNSERVED_FORM = {
      subscribe: () => () => {},
      getSnapshot: () => UNSERVED_SNAPSHOT,
      mutate: async () => {
        throw new Error('no settings form is served for this plugin yet');
      },
    };

    /** Split a textarea into trimmed, non-empty entries. */
    function parseLines(text) {
      return String(text ?? '')
        .split(/[\r\n,]+/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
    }

    /** Join a configured list back into textarea text. */
    function formatLines(value) {
      return Array.isArray(value) ? value.join('\n') : '';
    }

    /**
     * The atomic write this page submits: the three scope fields together, so
     * the Host accepts or refuses them as one revision-fenced change.
     */
    function buildOps(draft) {
      const ops = [
        { op: 'set', path: ['scope'], value: draft.scope },
        { op: 'set', path: ['workspaces'], value: parseLines(draft.workspaces) },
        { op: 'set', path: ['exclude'], value: parseLines(draft.exclude) },
      ];
      // Only write the knowledge fields a draft actually carries, so a partial
      // draft can never switch the layer off by omission.
      if (typeof draft.knowledgeEnabled === 'boolean') {
        ops.push({ op: 'set', path: ['knowledgeEnabled'], value: draft.knowledgeEnabled });
      }
      if (typeof draft.knowledgeDir === 'string') {
        ops.push({ op: 'set', path: ['knowledgeDir'], value: draft.knowledgeDir.trim() });
      }
      if (typeof draft.workspaceScopedStorage === 'boolean') {
        ops.push({ op: 'set', path: ['workspaceScopedStorage'], value: draft.workspaceScopedStorage });
      }
      // Obsidian is optional: write only what the draft carries, and never send an
      // empty key — that would clear a key the user already stored.
      if (typeof draft.obsidianUrl === 'string') {
        ops.push({ op: 'set', path: ['obsidianUrl'], value: draft.obsidianUrl.trim() });
      }
      if (typeof draft.obsidianApiKey === 'string' && draft.obsidianApiKey.trim().length > 0) {
        ops.push({ op: 'set', path: ['obsidianApiKey'], value: draft.obsidianApiKey.trim() });
      }
      if (typeof draft.obsidianAuthHeader === 'string') {
        ops.push({ op: 'set', path: ['obsidianAuthHeader'], value: draft.obsidianAuthHeader });
      }
      if (typeof draft.obsidianAuthScheme === 'string') {
        ops.push({ op: 'set', path: ['obsidianAuthScheme'], value: draft.obsidianAuthScheme.trim() });
      }
      if (typeof draft.obsidianVaultPath === 'string') {
        ops.push({ op: 'set', path: ['obsidianVaultPath'], value: draft.obsidianVaultPath.trim() });
      }
      if (MIRROR_MODES.includes(draft.obsidianMirror)) {
        ops.push({ op: 'set', path: ['obsidianMirror'], value: draft.obsidianMirror });
      }
      if (typeof draft.obsidianAppendTool === 'string') {
        ops.push({ op: 'set', path: ['obsidianAppendTool'], value: draft.obsidianAppendTool.trim() });
      }
      if (typeof draft.obsidianAllowReplace === 'boolean') {
        ops.push({ op: 'set', path: ['obsidianAllowReplace'], value: draft.obsidianAllowReplace });
      }
      if (Number.isFinite(Number(draft.obsidianTimeoutMs))) {
        ops.push({ op: 'set', path: ['obsidianTimeoutMs'], value: Number(draft.obsidianTimeoutMs) });
      }
      if (Number.isFinite(Number(draft.obsidianRetryMinutes))) {
        const minutes = Number(draft.obsidianRetryMinutes);
        ops.push(minutes === 0 ? { op: 'unset', path: ['obsidianRetryMinutes'] } : { op: 'set', path: ['obsidianRetryMinutes'], value: minutes });
      }
      if (typeof draft.mcpAllowMutations === 'boolean') {
        ops.push({ op: 'set', path: ['mcpAllowMutations'], value: draft.mcpAllowMutations });
      }
      if (Number.isFinite(Number(draft.mcpTimeoutMs))) {
        ops.push({ op: 'set', path: ['mcpTimeoutMs'], value: Number(draft.mcpTimeoutMs) });
      }
      return ops;
    }

    /** Clears the three fields so each falls back to its schema default. */
    function resetOps() {
      return [
        { op: 'unset', path: ['scope'] },
        { op: 'unset', path: ['workspaces'] },
        { op: 'unset', path: ['exclude'] },
        { op: 'unset', path: ['knowledgeEnabled'] },
        { op: 'unset', path: ['knowledgeDir'] },
        { op: 'unset', path: ['workspaceScopedStorage'] },
        { op: 'unset', path: ['obsidianUrl'] },
        { op: 'unset', path: ['obsidianApiKey'] },
        { op: 'unset', path: ['obsidianAuthHeader'] },
        { op: 'unset', path: ['obsidianAuthScheme'] },
        { op: 'unset', path: ['obsidianVaultPath'] },
        { op: 'unset', path: ['obsidianMirror'] },
        { op: 'unset', path: ['obsidianAppendTool'] },
        { op: 'unset', path: ['obsidianAllowReplace'] },
        { op: 'unset', path: ['obsidianTimeoutMs'] },
        { op: 'unset', path: ['obsidianRetryMinutes'] },
        { op: 'unset', path: ['mcpAllowMutations'] },
        { op: 'unset', path: ['mcpTimeoutMs'] },
      ];
    }

    const label = { display: 'block', fontSize: 12, fontWeight: 600, marginBottom: 4 };
    const hint = { margin: '2px 0 10px', fontSize: 12, opacity: 0.72 };
    const field = {
      display: 'block',
      width: '100%',
      boxSizing: 'border-box',
      font: 'inherit',
      fontSize: 13,
      padding: '6px 8px',
      color: 'inherit',
      background: 'transparent',
      border: '1px solid currentColor',
      borderRadius: 6,
      opacity: 1,
    };
    const row = { display: 'flex', alignItems: 'center', gap: 8, marginTop: 12 };
    const button = {
      font: 'inherit',
      fontSize: 13,
      padding: '5px 12px',
      color: 'inherit',
      background: 'transparent',
      border: '1px solid currentColor',
      borderRadius: 6,
      cursor: 'pointer',
    };
    const note = { fontSize: 12, opacity: 0.8 };

    /** Builds the page component bound to this plugin's context. */
    function createPage(ctx) {
      return function UnrealPythonApiConfigPage(props) {
        const form = React.useMemo(() => {
          for (const id of FORM_IDS) {
            try {
              const served = ctx.configForms.get(id);
              if (served !== undefined) return served;
            } catch {
              /* a namespace the Host does not serve yet */
            }
          }
          return UNSERVED_FORM;
        }, []);
        const snapshot = React.useSyncExternalStore(
          (listen) => form.subscribe(listen),
          () => form.getSnapshot(),
          () => form.getSnapshot(),
        );

        const values = snapshot.value ?? {};
        const draftOf = (values) => ({
          scope: values.scope ?? 'anywhere',
          workspaces: formatLines(values.workspaces),
          exclude: formatLines(values.exclude),
          knowledgeEnabled: values.knowledgeEnabled !== false,
          knowledgeDir: values.knowledgeDir ?? '',
          obsidianUrl: values.obsidianUrl ?? '',
          obsidianApiKey: '',
          obsidianAuthHeader: values.obsidianAuthHeader ?? 'Authorization',
          obsidianAuthScheme: values.obsidianAuthScheme ?? 'Bearer',
          obsidianVaultPath: values.obsidianVaultPath ?? 'DSH/Unreal',
          workspaceScopedStorage: values.workspaceScopedStorage !== false,
          obsidianMirror: MIRROR_MODES.includes(values.obsidianMirror) ? values.obsidianMirror : 'off',
          obsidianAppendTool: values.obsidianAppendTool ?? '',
          obsidianAllowReplace: values.obsidianAllowReplace === true,
          obsidianTimeoutMs: Number(values.obsidianTimeoutMs ?? 10000),
          obsidianRetryMinutes: Number(values.obsidianRetryMinutes ?? 0),
          mcpAllowMutations: values.mcpAllowMutations === true,
          mcpTimeoutMs: Number(values.mcpTimeoutMs ?? 60000),
        });
        const [draft, setDraft] = React.useState(draftOf(values));
        const [dirty, setDirty] = React.useState(false);
        const [busy, setBusy] = React.useState(false);
        const [message, setMessage] = React.useState('');

        // Adopt Host values again after a save, a reset, or an outside edit.
        React.useEffect(() => {
          if (dirty) return;
          setDraft(draftOf(snapshot.value ?? {}));
        }, [snapshot.revision, dirty]);

        if (props.view === 'summary') {
          return h('p', { style: { margin: 0 } }, `Scope: ${values.scope ?? 'anywhere'}`);
        }

        const edit = (patch) => {
          setDraft((current) => ({ ...current, ...patch }));
          setDirty(true);
          setMessage('');
        };

        const submit = async (ops, done) => {
          setBusy(true);
          try {
            // `mutate` resolves with nothing on success and throws SettingsConflictError
            // (or an invalid-value error) on refusal, so only an explicit false means
            // "refused". Treating undefined as refusal left the page dirty forever.
            const result = await form.mutate(ops, snapshot.revision);
            const accepted = result !== false;
            setMessage(accepted ? done : 'The Host refused the change (stale revision or invalid value).');
            if (accepted) setDirty(false);
          } catch (error) {
            setMessage(`Write failed: ${error instanceof Error ? error.message : String(error)}`);
          } finally {
            setBusy(false);
          }
        };

        if (snapshot.status === 'unavailable') {
          return h('p', { style: hint }, 'This plugin row is not exposed to the settings page in this profile.');
        }

        return h(
          'section',
          { style: { display: 'block', maxWidth: 720 } },
          h('label', { style: label, htmlFor: 'upapi-scope' }, 'Where the development tools are enabled'),
          h(
            'select',
            {
              id: 'upapi-scope',
              style: { ...field, marginBottom: 10 },
              value: draft.scope,
              disabled: busy || !snapshot.writable,
              onChange: (event) => edit({ scope: event.target.value }),
            },
            SCOPES.map((scope) => h('option', { key: scope, value: scope }, scope)),
          ),
          h(
            'p',
            { style: hint },
            'anywhere = every workspace (the default). unreal-project = only where a .uproject file is found. '
            + 'workspaces = only inside the roots listed below. The general tools (list, search, syntax, '
            + 'engine detect, project inspect, runtime capabilities) stay available everywhere.',
          ),
          h('label', { style: label, htmlFor: 'upapi-workspaces' }, 'Included workspaces (one path per line)'),
          h('textarea', {
            id: 'upapi-workspaces',
            style: { ...field, minHeight: 62, resize: 'vertical' },
            value: draft.workspaces,
            disabled: busy || !snapshot.writable,
            spellCheck: false,
            onChange: (event) => edit({ workspaces: event.target.value }),
          }),
          h(
            'p',
            { style: hint },
            'Used by the workspaces scope. Example: D:/Projects/MyGame',
          ),
          h('label', { style: label, htmlFor: 'upapi-exclude' }, 'Excluded workspaces (always off, one path per line)'),
          h('textarea', {
            id: 'upapi-exclude',
            style: { ...field, minHeight: 62, resize: 'vertical' },
            value: draft.exclude,
            disabled: busy || !snapshot.writable,
            spellCheck: false,
            onChange: (event) => edit({ exclude: event.target.value }),
          }),
          h(
            'p',
            { style: hint },
            'Exclusions win over everything, including anywhere. Example: D:/HOPRELAY',
          ),
          h('h3', { style: { margin: '18px 0 6px', fontSize: 13 } }, 'Knowledge storage'),
          h(
            'label',
            { style: { ...label, display: 'flex', alignItems: 'center', gap: 8 } },
            h('input', {
              id: 'upapi-knowledge-enabled',
              type: 'checkbox',
              checked: draft.knowledgeEnabled,
              disabled: busy || !snapshot.writable,
              onChange: (event) => edit({ knowledgeEnabled: event.target.checked }),
            }),
            'Enable knowledge notes',
          ),
          h('label', { style: label, htmlFor: 'upapi-knowledge-dir' }, 'Knowledge folder'),
          h('input', {
            id: 'upapi-knowledge-dir',
            type: 'text',
            style: { ...field, marginBottom: 6 },
            value: draft.knowledgeDir,
            disabled: busy || !snapshot.writable,
            spellCheck: false,
            onChange: (event) => edit({ knowledgeDir: event.target.value }),
          }),
          h(
            'p',
            { style: hint },
            'Defaults to this machine\'s user-data folder and is created on the first append. Point it at a folder inside your Obsidian vault to keep both tools on the same Markdown files.',
          ),
          h(
            'div',
            { style: row },
            h(
              'button',
              {
                type: 'button',
                style: { ...button, opacity: busy || !snapshot.writable ? 0.5 : 1 },
                disabled: busy || !snapshot.writable,
                onClick: () => submit([{ op: 'unset', path: ['knowledgeDir'] }], 'Knowledge folder reset to the platform default.'),
              },
              'Use default location',
            ),
          ),
          h('h3', { style: { margin: '18px 0 6px', fontSize: 13 } }, 'Obsidian connection (optional)'),
          h('label', { style: label, htmlFor: 'upapi-obsidian-url' }, 'MCP endpoint URL'),
          h('input', {
            id: 'upapi-obsidian-url',
            type: 'text',
            style: { ...field, marginBottom: 6 },
            value: draft.obsidianUrl,
            placeholder: 'https://notes-api.example.com/mcp',
            disabled: busy || !snapshot.writable,
            spellCheck: false,
            onChange: (event) => edit({ obsidianUrl: event.target.value }),
          }),
          h(
            'p',
            { style: hint },
            'Your self-hosted Obsidian MCP server. Leave it empty to keep the integration off. '
            + 'The local knowledge folder above stays the authority; this endpoint is an optional mirror.',
          ),
          h('label', { style: label, htmlFor: 'upapi-obsidian-key' }, 'API key'),
          h('input', {
            id: 'upapi-obsidian-key',
            type: 'password',
            style: { ...field, marginBottom: 6 },
            value: draft.obsidianApiKey,
            placeholder: values.obsidianApiKey === undefined ? 'not stored' : 'stored — type a new key to replace it',
            autoComplete: 'off',
            disabled: busy || !snapshot.writable,
            onChange: (event) => edit({ obsidianApiKey: event.target.value }),
          }),
          h(
            'p',
            { style: hint },
            'Stored as a secret: it is never sent back to this page, so an empty field keeps the saved key. '
            + 'Use action "test" on the knowledge tool to check it against the server.',
          ),
          h('label', { style: label, htmlFor: 'upapi-obsidian-header' }, 'Auth header'),
          h(
            'select',
            {
              id: 'upapi-obsidian-header',
              style: { ...field, marginBottom: 6 },
              value: draft.obsidianAuthHeader,
              disabled: busy || !snapshot.writable,
              onChange: (event) => edit({ obsidianAuthHeader: event.target.value }),
            },
            AUTH_HEADERS.map((header) => h('option', { key: header, value: header }, header)),
          ),
          h('label', { style: label, htmlFor: 'upapi-obsidian-scheme' }, 'Auth scheme (Authorization only)'),
          h('input', {
            id: 'upapi-obsidian-scheme',
            type: 'text',
            style: { ...field, marginBottom: 6 },
            value: draft.obsidianAuthScheme,
            placeholder: 'Bearer',
            disabled: busy || !snapshot.writable,
            spellCheck: false,
            onChange: (event) => edit({ obsidianAuthScheme: event.target.value }),
          }),
          h(
            'p',
            { style: hint },
            'x-api-key sends the key as the raw header value; Authorization sends "<scheme> <key>". '
            + 'The tested Obsidian bridge wants Authorization with the Bearer scheme and rejects x-api-key.',
          ),
          h('label', { style: label, htmlFor: 'upapi-obsidian-vault' }, 'Vault folder for mirrored notes'),
          h('input', {
            id: 'upapi-obsidian-vault',
            type: 'text',
            style: { ...field, marginBottom: 6 },
            value: draft.obsidianVaultPath,
            placeholder: 'DSH/Unreal',
            disabled: busy || !snapshot.writable,
            spellCheck: false,
            onChange: (event) => edit({ obsidianVaultPath: event.target.value }),
          }),
          h(
            'p',
            { style: hint },
            'Relative to the vault root; a name with ".." is refused. Nothing is written yet while the mirror mode is off.',
          ),
          h(
            'label',
            { style: { ...label, display: 'flex', alignItems: 'center', gap: 8 } },
            h('input', {
              id: 'upapi-workspace-folders',
              type: 'checkbox',
              checked: draft.workspaceScopedStorage,
              disabled: busy || !snapshot.writable,
              onChange: (event) => edit({ workspaceScopedStorage: event.target.checked }),
            }),
            'Keep each workspace in its own folder',
          ),
          h(
            'p',
            { style: hint },
            'On: this workspace appends to <root>/<workspace-name>-<hash>, so two projects sharing one notes folder or one vault never mix notes. Off: one shared folder.',
          ),
          h('label', { style: label, htmlFor: 'upapi-obsidian-mirror' }, 'Mirror mode'),
          h(
            'select',
            {
              id: 'upapi-obsidian-mirror',
              style: { ...field, marginBottom: 6 },
              value: draft.obsidianMirror,
              disabled: busy || !snapshot.writable,
              onChange: (event) => edit({ obsidianMirror: event.target.value }),
            },
            MIRROR_MODES.map((mode) => h('option', { key: mode, value: mode }, mode)),
          ),
          h(
            'p',
            { style: hint },
            'off = local only. append = each note append is mirrored once, with a content marker. '
            + 'readwrite = action "sync" reconciles the note with its vault twin; it needs the exact '
            + 'write-tool name below.',
          ),
          h('label', { style: label, htmlFor: 'upapi-obsidian-append-tool' }, 'Append tool (exact vault tool name)'),
          h('input', {
            id: 'upapi-obsidian-append-tool',
            type: 'text',
            style: { ...field, marginBottom: 6 },
            value: draft.obsidianAppendTool,
            placeholder: 'vault_append',
            disabled: busy || !snapshot.writable,
            spellCheck: false,
            onChange: (event) => edit({ obsidianAppendTool: event.target.value }),
          }),
          h(
            'p',
            { style: hint },
            'The exact name from the vault tool list, for example vault_append. A name the vault offers is '
            + 'trusted; the tool\u2019s own description decides whether one block is appended or the whole note is '
            + 'written in one call. Empty auto-detects only a tool whose name promises an append.',
          ),
          h(
            'label',
            { style: { ...label, display: 'flex', alignItems: 'center', gap: 8 } },
            h('input', {
              id: 'upapi-obsidian-allow-replace',
              type: 'checkbox',
              checked: draft.obsidianAllowReplace,
              disabled: busy || !snapshot.writable,
              onChange: (event) => edit({ obsidianAllowReplace: event.target.checked }),
            }),
            'Allow whole-note replace (risky)',
          ),
          h(
            'p',
            { style: hint },
            'Off: a tool whose description replaces the note is refused, because the vault has no revision check '
            + 'and an edit made in Obsidian between the read and the write would be lost. On: sync sends the whole '
            + 'note in one call and re-reads it just before writing; that narrows but cannot close the race.',
          ),
          h('label', { style: label, htmlFor: 'upapi-obsidian-timeout' }, 'Request timeout (ms)'),
          h('input', {
            id: 'upapi-obsidian-timeout',
            type: 'number',
            min: 1000,
            max: 60000,
            step: 500,
            style: { ...field, marginBottom: 6 },
            value: draft.obsidianTimeoutMs,
            disabled: busy || !snapshot.writable,
            onChange: (event) => edit({ obsidianTimeoutMs: Number(event.target.value) }),
          }),
          h('label', { style: label, htmlFor: 'upapi-obsidian-retry' }, 'Automatic retry (minutes, 0 = off)'),
          h('input', {
            id: 'upapi-obsidian-retry',
            type: 'number',
            min: 0,
            max: 1440,
            step: 5,
            style: { ...field, marginBottom: 6 },
            value: draft.obsidianRetryMinutes,
            disabled: busy || !snapshot.writable,
            onChange: (event) => edit({ obsidianRetryMinutes: Number(event.target.value) }),
          }),
          h(
            'p',
            { style: hint },
            'How often the plugin retries notes that still have pending mirror records. 0 disables the '
            + 'timer; a sync that leaves a queued record arms it. The interval is re-read on every tick.',
          ),
          h('h4', { style: { margin: '14px 0 4px', fontSize: 13 } }, 'Editor MCP gateway'),
          h(
            'label',
            { style: { ...label, display: 'flex', alignItems: 'center', gap: 8 } },
            h('input', {
              id: 'upapi-mcp-allow-mutations',
              type: 'checkbox',
              checked: draft.mcpAllowMutations,
              disabled: busy || !snapshot.writable,
              onChange: (event) => edit({ mcpAllowMutations: event.target.checked }),
            }),
            'Allow MCP mutations (risky)',
          ),
          h(
            'p',
            { style: hint },
            'Off: unreal_mcp_call is read-only. Monolith calls must be on the plugin read-only allowlist and Epic '
            + 'calls must match the generated read allowlist (exact toolset + tool pairs). On: mutating editor tools '
            + 'run, but editor_query.run_python stays blocked (use unreal_python_execute and its R0-R4 ladder).',
          ),
          h('label', { style: label, htmlFor: 'upapi-mcp-timeout' }, 'MCP gateway timeout (ms)'),
          h('input', {
            id: 'upapi-mcp-timeout',
            type: 'number',
            min: 5000,
            max: 110000,
            step: 1000,
            style: { ...field, marginBottom: 6 },
            value: draft.mcpTimeoutMs,
            disabled: busy || !snapshot.writable,
            onChange: (event) => edit({ mcpTimeoutMs: Number(event.target.value) }),
          }),
          h(
            'p',
            { style: hint },
            'Transport deadline for one gateway call. The tool itself waits 120 seconds, so this deadline is '
            + 'reported before the tool gives up.',
          ),
          h(
            'div',
            { style: row },
            h(
              'button',
              {
                type: 'button',
                style: { ...button, opacity: busy || !snapshot.writable || !dirty ? 0.5 : 1 },
                disabled: busy || !snapshot.writable || !dirty,
                onClick: () => submit(buildOps(draft), 'Saved. New sessions pick it up; a running one keeps its tools.'),
              },
              busy ? 'Saving…' : 'Save',
            ),
            h(
              'button',
              {
                type: 'button',
                style: { ...button, opacity: busy || !snapshot.writable ? 0.5 : 1 },
                disabled: busy || !snapshot.writable,
                onClick: () => submit(resetOps(), 'Reset to defaults.'),
              },
              'Reset to defaults',
            ),
            message.length > 0 ? h('span', { style: note }, message) : null,
          ),
        );
      };
    }

    return {
      inject: ['slots', 'configForms'],
      apply(ctx) {
        if (ctx.configForms === undefined) return;
        const page = createPage(ctx);
        // Register unconditionally, the way the shipped bundles do: gating this
        // registration behind whileServed left the Plugins page with no key, so
        // its "configured" test failed and the section never rendered.
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: PACKAGE_NAME,
          order: 20,
        }, page));
      },
      /** Test seam: the pure helpers and slot identity, asserted by test/client.mjs. */
      internals: { NAMESPACE, PACKAGE_NAME, FORM_IDS, SCOPES, AUTH_HEADERS, MIRROR_MODES, parseLines, formatLines, buildOps, resetOps },
    };
  },
});
