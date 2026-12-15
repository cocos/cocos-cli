# Asset extension registration

Embedding hosts select enabled extensions before resource startup. The assets module exposes three phases:

```typescript
import * as assets from 'cocos-cli/dist/lib/assets/assets.js';

await assets.init({ discovery: 'external' });
await assets.register({
    extensionId: 'example.custom-assets',
    name: 'custom-assets',
    version: '1.0.0',
    root: '/absolute/path/to/extension',
    mount: { path: './resources', readonly: true },
    handlers: [{
        name: 'custom-data',
        extensions: ['.customdata'],
        entry: './dist/importer.cjs',
        factory: 'createCustomDataHandler',
    }],
});
await assets.start();
```

`registrationVersion` is the assets module's runtime protocol version. It is independent of Builder registration and is not a manifest field.

## Phase boundaries

External `init` initializes script settings and core asset configuration, without scanning project or bundled extension directories, preparing database managers, or importing assets. The embedding host remains responsible for extension enablement and execution permissions. An empty selection is represented by calling `start` without any registrations.

`register` accepts serializable `AssetRegistration` data only. It resolves paths inside the canonical extension root, validates declarations, and checks known database and handler conflicts. It does not load an extension module. One extension can declare one mount; its database name defaults to the manifest `name`. Internally authorized PinK extensions may override it with `mount.name`; the PinK host rejects that field for external extensions. Both names use the same global conflict checks, without automatic collision suffixes.

The host-only `legacyManifest: true` adapter reads an existing Creator mount from the selected package, preserves its database name, visibility and persisted enable flag, and never executes its db script. It does not add a field to `pinkAssetDB` or enable script methods.

Concurrent registrations are serialized. Exact repeats are idempotent. Any rejected registration invalidates the session: starting with only the successfully registered subset is prohibited. A changed declaration requires a new project process.

`start` freezes registration, waits for queued registrations, checks dependency ordering, and adds the complete mount set before the managers consume configuration. Handler descriptors are installed before creating any database or registering scripting domains. Handler factories execute only when matched and are cached. A factory failure remains an import failure instead of silently selecting a different handler.

The default `init()` retains the standalone CLI's existing legacy discovery and manager initialization. Explicit `register` requires external discovery; discovery modes cannot be mixed within a project process.

## Control hooks

`hooks` maps each fixed phase to `{ entry, export }`. Modules must be CJS `.cjs` files. Module paths are relative to the extension root, and must not escape through absolute paths, `..`, or links. There is no generic db script, `methods`, `load`, or `unload` protocol.

Supported phases are `beforeInit` / `afterInit`, `beforePreStart` / `afterPreStart`, `beforeStartDB` / `afterStartDB`, `beforeReady` / `afterReady`, `beforeStopDB` / `afterStopDB`, and `beforeRefresh` / `afterRefresh`.

Hooks receive `AssetHookContext`: project path, extension identity, canonical extension root, phase, and database name / target when applicable. The context does not expose an internal manager. Hook execution is serial and follows `dependsOn` extension IDs; unrelated extensions use stable ID order. Missing dependencies and cycles fail before extension code runs.

Both cold startup and cache restoration execute a single pair of DB startup hooks. A corrupt cache falls back inside that pair; a hook failure does not cause a second startup attempt. Ready hooks complete before the Ready event. Startup failure rolls back newly created DBs and an external registration session requires a new project process before retrying. Stop attempts cleanup for all DBs and reports failures. A hook cannot recursively start, stop, or refresh assets and wait for its own operation.

## Validation

The focused tests in `src/core/assets/test/registration.test.ts`, `registration-lifecycle.test.ts`, and `asset-db-startup.test.ts` cover declaration validation, lazy loading, phase boundaries, empty selections, concurrency, dependency ordering, conflict failure, cache fallback, and Ready publication. Existing mount discovery, filesystem bridge, and atomic DB registration tests cover compatibility with standalone callers.
