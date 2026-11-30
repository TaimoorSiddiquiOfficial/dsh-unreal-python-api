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
    /** Namespace candidates, in order: the bundle row id, then the legacy row id. */
    const FORM_IDS = [NAMESPACE, 'unreal-python-api'];
    /** Shown while the Host serves no form for this plugin yet. */
    const UNSERVED_SNAPSHOT = {
      value: { scope: 'anywhere', workspaces: [], exclude: [], knowledgeEnabled: true, knowledgeDir: '' },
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
        const [draft, setDraft] = React.useState({
          scope: values.scope ?? 'anywhere',
          workspaces: formatLines(values.workspaces),
          exclude: formatLines(values.exclude),
          knowledgeEnabled: values.knowledgeEnabled !== false,
          knowledgeDir: values.knowledgeDir ?? '',
        });
        const [dirty, setDirty] = React.useState(false);
        const [busy, setBusy] = React.useState(false);
        const [message, setMessage] = React.useState('');

        // Adopt Host values again after a save, a reset, or an outside edit.
        React.useEffect(() => {
          if (dirty) return;
          const next = snapshot.value ?? {};
          setDraft({
            scope: next.scope ?? 'anywhere',
            workspaces: formatLines(next.workspaces),
            exclude: formatLines(next.exclude),
            knowledgeEnabled: next.knowledgeEnabled !== false,
            knowledgeDir: next.knowledgeDir ?? '',
          });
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
            const accepted = await form.mutate(ops, snapshot.revision);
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
            'Used by the workspaces scope. Example: D:/HOP TRENDY UNREAL/Unreal Projects/TDA',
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
      internals: { NAMESPACE, PACKAGE_NAME, FORM_IDS, SCOPES, parseLines, formatLines, buildOps, resetOps },
    };
  },
});
