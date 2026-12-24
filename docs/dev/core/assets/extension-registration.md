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

The optional boolean `restoreAssetDBFromCache` lets the host supply its startup preference, for example `assets.init({ discovery: 'external', restoreAssetDBFromCache: false })`. An explicit `false` overrides a project value of `true`. Omitting the option preserves the CLI project configuration (`import.restoreAssetDBFromCache`, default `false`). The override affects runtime configuration only and does not write project settings. It is fixed for this process; changing initialization options requires reloading the project. This option chooses a startup path and does not delete existing imported files or hot-switch running databases.

`register` accepts serializable `AssetRegistration` data only. It resolves paths inside the canonical extension root, validates declarations, and checks known database and handler conflicts. It does not load an extension module. One extension can declare one mount; its database name defaults to the manifest `name`. Internally authorized PinK extensions may override it with `mount.name`; the PinK host rejects that field for external extensions. Both names use the same global conflict checks, without automatic collision suffixes.

The host-only `legacyManifest: true` adapter reads an existing Creator mount from the selected package, preserves its database name, visibility and persisted enable flag, and never executes its db script. It does not add a field to `pinkAssetDB` or enable script methods.

Concurrent registrations are serialized. Exact repeats are idempotent. Any rejected registration invalidates the session: starting with only the successfully registered subset is prohibited. A changed declaration requires a new project process.

`start` freezes registration, waits for queued registrations, checks dependency ordering, and adds the complete mount set before the managers consume configuration. Handler descriptors are installed before creating any database or registering scripting domains. Handler factories execute only when matched and are cached. A factory failure marks the affected asset as failed, preserves the original error and completes asset initialization so waiting callers can continue. It does not silently select a different handler. Reimport lookup failures restore the previous importer identity and release the database lock. Creation-menu queries report and skip a broken importer while retaining other importers' entries.

The default `init()` retains the standalone CLI's existing legacy discovery and manager initialization. Concurrent initialization calls share one pending operation. A failed standalone initialization can be retried by calling `init()` again; `start()` continues to report the failure until initialization succeeds. A failed external initialization remains failed and requires a new project process. Explicit `register` requires external discovery; discovery modes cannot be mixed within a project process.

When the host invalidates registrations, new resource writes reject before changing source files or metadata. Operations waiting in the database, import-target or animation-graph write queues check the session again when they begin executing. Existing resource queries remain available. This admission check does not roll back filesystem writes that completed before invalidation.

## Control hooks

`hooks` maps each fixed phase to `{ entry, export }`. Modules must be CJS `.cjs` files. Module paths are relative to the extension root, and must not escape through absolute paths, `..`, or links. There is no generic db script, `methods`, `load`, or `unload` protocol.

Supported phases are `beforeInit` / `afterInit`, `beforePreStart` / `afterPreStart`, `beforeStartDB` / `afterStartDB`, `beforeReady` / `afterReady`, `beforeStopDB` / `afterStopDB`, and `beforeRefresh` / `afterRefresh`.

Hooks receive `AssetHookContext`: project path, extension identity, canonical extension root, phase, and database name / target when applicable. The context does not expose an internal manager. Hook execution is serial and follows `dependsOn` extension IDs; unrelated extensions use stable ID order. Missing dependencies and cycles fail before extension code runs.

Cold startup preserves the existing CLI database import order. It calls `beforePreStart`, creates all databases and registers their scripting domains, then fully starts each database in priority order: `internal`, `assets`, and the remaining mounts. Each database's `beforeStartDB`, pre-import, full import and `afterStartDB` finish before the next database begins importing. This preserves the existing UUID ownership when resources in different databases have conflicting UUIDs. `afterPreStart` runs after all databases have started; it is not a barrier between pre-import and full import across databases. Cache startup calls `beforePreStart` and restores databases, then calls `afterPreStart`; like Creator, this path does not call `beforeStartDB` / `afterStartDB`, including when a missing or corrupt cache falls back to imports.

After all databases and CLI core finalization complete, `beforeReady` runs while `ready` is false. CLI then sets `ready = true`, emits `assets:ready`, and awaits `afterReady`. Work needed before database preparation belongs in `beforePreStart`; work before a cold-start database's pre-import belongs in `beforeStartDB`. The start promise waits for `afterReady`, but the Ready event has already been published.

CLI owns this complete lifecycle. Embedding hosts await `start()` before starting dependent modules such as scene and builder; the resource Ready event indicates database availability, while the start promise also covers completion of CLI-owned hooks. An `afterReady` callback must not wait for dependent modules that the host starts only after this promise resolves.

This follows the same ownership boundary as CLI build hooks: PinK selects enabled plugins, checks admission and supplies declarations; CLI schedules and awaits hooks inside its own execution phases. The host continues orchestration after the complete CLI operation returns. This analogy covers execution ownership and completion, while each subsystem retains its own error-handling contract.

Creator executes lifecycle callbacks safely. A plugin callback or hook module failure is reported with extension identity and the remaining callbacks and lifecycle continue. This applies to every phase, including `beforeReady` and `afterReady`; plugin callback errors do not veto startup. Invalid registration, stale plugin sessions and core DB or finalization failures remain host errors and prevent successful startup. Core startup failure rolls back newly created DBs, and an external registration session requires a new project process before retrying.

An explicit removal of a running database calls `beforeStopDB`, stops the database, calls `afterStopDB`, then publishes removal notifications and removes the instance. Full resource-service shutdown does not dispatch those removal hooks. Stop attempts cleanup for all DBs and reports failures. A hook cannot recursively start, stop, or refresh assets and wait for its own operation.

## Validation

The focused tests in `src/core/assets/test/registration.test.ts`, `registration-lifecycle.test.ts`, and `asset-db-startup.test.ts` cover declaration validation, lazy loading, phase boundaries, empty selections, concurrency, dependency ordering, conflict failure, cache fallback, and Ready publication. `asset-db-startup-priority.test.js` and `registration-review-regressions.test.js` exercise the real AssetDB runtime for UUID ownership, startup failure, factory errors, lock release, menu isolation, distinct queued refresh targets and invalidated writes. Existing mount discovery, filesystem bridge, and atomic DB registration tests cover compatibility with standalone callers.
