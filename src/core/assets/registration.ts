import { readFile, realpath, stat } from 'fs/promises';
import { isAbsolute, join, relative, resolve, sep, win32 } from 'path';
import { isDeepStrictEqual } from 'util';
import type { AssetHandler } from './@types/protected';
import type { AssetDBRegisterInfo } from './@types/private';
import type { AssetHandlerInfo } from './asset-handler/config';

/** The embedding host supplies the complete enabled extension set. */
export interface AssetInitializationOptions {
    discovery: 'external';
    /** Host preference for this startup; omitted values use the CLI project configuration. */
    restoreAssetDBFromCache?: boolean;
}

export const assetHookNames = [
    'beforeInit', 'afterInit', 'beforePreStart', 'afterPreStart',
    'beforeReady', 'afterReady', 'beforeStartDB', 'afterStartDB',
    'beforeStopDB', 'afterStopDB', 'beforeRefresh', 'afterRefresh',
] as const;
export type AssetHookName = typeof assetHookNames[number];

export interface AssetModuleReference {
    entry: string;
    export: string;
}

/** Serializable input. Module paths are relative to the actual extension root. */
export interface AssetRegistration {
    extensionId: string;
    name: string;
    version: string;
    root: string;
    dependsOn?: string[];
    handlers?: { name: string; extensions: string[]; entry: string; factory: string }[];
    mount?: { path: string; name?: string; readonly?: boolean; visible?: boolean };
    hooks?: Partial<Record<AssetHookName, AssetModuleReference>>;
    /** Host-only adapter for an existing Creator mount; never a pinkAssetDB field. */
    legacyManifest?: true;
}

export interface AssetHookContext {
    readonly projectPath: string;
    readonly extensionId: string;
    readonly root: string;
    readonly phase: AssetHookName;
    readonly database?: Readonly<{ name: string; target: string }>;
}

interface PreparedRegistration {
    input: AssetRegistration;
    mount?: AssetDBRegisterInfo;
    handlers: AssetHandlerInfo[];
}

type AssetModule = Record<string, unknown>;
type ModuleLoader = (entry: string) => Promise<AssetModule>;

/**
 * Collects declarations without executing extension code. A rejected registration
 * invalidates the whole session, so callers cannot accidentally start a partial set.
 */
export class AssetRegistrationRegistry {
    private readonly registrations = new Map<string, PreparedRegistration>();
    private pending: Promise<void> = Promise.resolve();
    private failure?: Error;
    private frozen = false;
    private ordered: PreparedRegistration[] = [];
    private readonly modules = new Map<string, Promise<AssetModule>>();

    constructor(
        private readonly projectPath: string,
        private readonly libraryRoot: string,
        private readonly coreMounts: readonly AssetDBRegisterInfo[],
        private readonly coreHandlers: readonly string[],
        private readonly loadModule: ModuleLoader = async entry => require(entry) as AssetModule,
    ) { }

    invalidate(reason: string): void {
        this.failure ??= new Error(`Asset extension registrations changed: ${reason}. Reload the project.`);
    }

    assertCurrent(): void {
        if (this.failure) { throw this.failure; }
    }

    register(input: AssetRegistration): Promise<void> {
        if (this.frozen) {
            return Promise.reject(new Error('Asset registrations are frozen; reload the project to change extensions.'));
        }
        // Capture at the call boundary; later caller mutations must not change queued data.
        let captured: AssetRegistration;
        try {
            captured = structuredClone(input);
        } catch (error) {
            this.failure = new Error('Asset registration must contain only serializable data.', { cause: error });
            return Promise.reject(this.failure);
        }
        const task = this.pending.then(async () => {
            if (this.failure) { throw this.failure; }
            const prepared = await this.prepare(captured);
            const key = captured.extensionId.toLowerCase();
            const existing = this.registrations.get(key);
            if (existing) {
                if (isDeepStrictEqual(existing.input, prepared.input)) { return; }
                throw new Error(`Asset registration changed for ${captured.extensionId}; reload the project.`);
            }
            this.checkConflicts(prepared);
            this.registrations.set(key, prepared);
        });
        this.pending = task.catch(error => {
            this.failure = error instanceof Error ? error : new Error(String(error));
        });
        return task;
    }

    async freeze(): Promise<void> {
        this.frozen = true;
        await this.pending;
        if (this.failure) { throw this.failure; }
        const visiting = new Set<string>();
        const visited = new Set<string>();
        const ordered: PreparedRegistration[] = [];
        const visit = (key: string): void => {
            if (visiting.has(key)) { throw new Error(`Asset extension dependency cycle: ${[...visiting, key].join(' -> ')}`); }
            if (visited.has(key)) { return; }
            const registration = this.registrations.get(key);
            if (!registration) { throw new Error(`Missing asset extension dependency: ${key}`); }
            visiting.add(key);
            for (const dependency of [...(registration.input.dependsOn ?? [])].sort()) { visit(dependency.toLowerCase()); }
            visiting.delete(key);
            visited.add(key);
            ordered.push(registration);
        };
        for (const key of [...this.registrations.keys()].sort()) { visit(key); }
        this.ordered = ordered;
    }

    get mounts(): AssetDBRegisterInfo[] {
        return this.ordered.flatMap(item => item.mount ? [{ ...item.mount }] : []);
    }

    get handlers(): { extensionId: string; handlers: AssetHandlerInfo[] }[] {
        return this.ordered.map(item => ({ extensionId: item.input.extensionId, handlers: item.handlers }));
    }

    async runHook(phase: AssetHookName, database?: AssetHookContext['database']): Promise<void> {
        this.assertCurrent();
        for (const { input } of this.ordered) {
            this.assertCurrent();
            const reference = input.hooks?.[phase];
            if (!reference) { continue; }
            try {
                const module = await this.module(reference.entry, input.root);
                const hook = module[reference.export];
                if (!Object.hasOwn(module, reference.export) || typeof hook !== 'function') { throw new Error(`Missing function export '${reference.export}'`); }
                await hook(Object.freeze({
                    projectPath: this.projectPath, extensionId: input.extensionId,
                    root: input.root, phase, database: database && Object.freeze({ ...database }),
                } satisfies AssetHookContext));
            } catch (error) {
                const failure = new Error(`Asset hook ${phase} failed: ${input.extensionId}@${input.version}, ${reference.entry}#${reference.export}`, { cause: error });
                // Creator executes lifecycle callbacks safely: report and continue.
                console.error(failure);
            }
        }
    }

    private module(entry: string, root: string): Promise<AssetModule> {
        let pending = this.modules.get(entry);
        if (!pending) {
            pending = Promise.resolve().then(async () => {
                this.assertCurrent();
                if (await realpath(root) !== root || await realpath(entry) !== entry) {
                    throw new Error(`Asset extension path changed after registration: ${entry}. Reload the project.`);
                }
                return this.loadModule(entry);
            });
            this.modules.set(entry, pending);
        }
        return pending;
    }

    private async prepare(input: AssetRegistration): Promise<PreparedRegistration> {
        if (!input || typeof input !== 'object') { throw new Error('Invalid asset registration.'); }
        const fail = (message: string): never => { throw new Error(`Invalid asset registration ${input.extensionId ?? '<unknown>'}: ${message}`); };
        if (!/^[a-z0-9][a-z0-9-]*$/i.test(input.name ?? '')) { fail('name must be a database URL authority.'); }
        const reservedObjectKeys = Object.getOwnPropertyNames(Object.prototype).map(key => key.toLowerCase());
        if (reservedObjectKeys.includes(input.name.toLowerCase())) { fail('name is reserved by the resource runtime.'); }
        if (typeof input.extensionId !== 'string' || !input.extensionId.toLowerCase().endsWith(`.${input.name.toLowerCase()}`)
            || input.extensionId.length <= input.name.length + 1 || !/^[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9-]*$/i.test(input.extensionId)) {
            fail('extensionId must match publisher.name.');
        }
        if (typeof input.version !== 'string' || !input.version.trim()) { fail('version is required.'); }
        if (typeof input.root !== 'string' || !isAbsolute(input.root)) { fail('root must be absolute.'); }
        for (const key of Object.keys(input)) {
            if (!['extensionId', 'name', 'version', 'root', 'dependsOn', 'handlers', 'mount', 'hooks', 'legacyManifest'].includes(key)) { fail(`unknown field '${key}'.`); }
        }
        input.root = await realpath(input.root);
        if (!(await stat(input.root)).isDirectory()) { fail('root must be a directory.'); }
        if (input.dependsOn !== undefined && (!Array.isArray(input.dependsOn) || input.dependsOn.some(value => typeof value !== 'string' || !value.includes('.')))) { fail('dependsOn must contain extension IDs.'); }
        const confined = async (path: string, directory: boolean): Promise<string> => {
            if (typeof path !== 'string' || !path || isAbsolute(path) || win32.isAbsolute(path)
                || path.split(/[\\/]/).includes('..')) { fail(`path must stay inside the extension: ${path}`); }
            const target = await realpath(resolve(input.root, path));
            const inside = relative(input.root, target);
            if (inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) { fail(`path escapes extension root: ${path} -> ${target}`); }
            const info = await stat(target);
            if (directory ? !info.isDirectory() : !info.isFile()) { fail(`unexpected path type: ${path}`); }
            if (!directory && !target.endsWith('.cjs')) { fail(`module entry must be .cjs: ${path}`); }
            return target;
        };
        let mount: AssetDBRegisterInfo | undefined;
        let databaseName = input.name;
        if (input.legacyManifest !== undefined) {
            if (input.legacyManifest !== true || input.mount || input.handlers || input.hooks) { fail('legacy adapter accepts manifest identity only.'); }
            const manifest = JSON.parse(await readFile(join(input.root, 'package.json'), 'utf8'));
            const legacyMount = manifest.contributions?.['asset-db']?.mount;
            if (manifest.name !== input.name || manifest.version !== input.version || Object.hasOwn(manifest.contributes ?? {}, 'pinkAssetDB') || !legacyMount) { fail('legacy manifest identity or mount changed.'); }
            databaseName = legacyMount.name ?? input.name;
            if (typeof databaseName !== 'string' || !/^[a-z0-9][a-z0-9-]*$/i.test(databaseName) || reservedObjectKeys.includes(databaseName.toLowerCase())) { fail('invalid legacy database name.'); }
            let enabled = true;
            if (legacyMount.enable !== undefined) {
                if (typeof legacyMount.enable !== 'string') { fail('invalid legacy enable key.'); }
                try {
                    const settings = JSON.parse(await readFile(join(this.projectPath, 'settings/v2/packages', `${databaseName}.json`), 'utf8'));
                    enabled = settings?.[legacyMount.enable] === true;
                } catch { enabled = false; }
            }
            if (enabled) {
                input.mount = { path: legacyMount.path, name: legacyMount.name, readonly: legacyMount.readonly ?? true, visible: legacyMount.visible ?? false };
            }
        }
        if (input.mount !== undefined) {
            if (!input.mount || typeof input.mount !== 'object' || Array.isArray(input.mount)) { fail('mount must be a single object.'); }
            for (const key of Object.keys(input.mount)) {
                if (!['path', 'name', 'readonly', 'visible'].includes(key)) { fail(`unknown mount field '${key}'.`); }
            }
            for (const key of ['readonly', 'visible'] as const) {
                if (input.mount[key] !== undefined && typeof input.mount[key] !== 'boolean') { fail(`mount.${key} must be boolean.`); }
            }
            const target = await confined(input.mount.path, true);
            databaseName = input.mount.name ?? databaseName;
            if (typeof databaseName !== 'string' || !/^[a-z0-9][a-z0-9-]*$/i.test(databaseName) || reservedObjectKeys.includes(databaseName.toLowerCase())) { fail('invalid mount name.'); }
            mount = { name: databaseName, target, readonly: input.mount.readonly ?? true, visible: input.mount.visible ?? true, library: join(this.libraryRoot, databaseName) };
        }
        if (input.handlers !== undefined && !Array.isArray(input.handlers)) { fail('handlers must be an array.'); }
        const handlers: AssetHandlerInfo[] = [];
        const names = new Set<string>();
        for (const handler of input.handlers ?? []) {
            if (!handler || typeof handler.name !== 'string' || !handler.name.trim() || /[\x00-\x1f]/.test(handler.name)
                || typeof handler.factory !== 'string' || !handler.factory) { fail('invalid handler name or factory.'); }
            if (reservedObjectKeys.includes(handler.name.toLowerCase())) { fail(`reserved handler '${handler.name}'.`); }
            if (names.has(handler.name) || this.coreHandlers.includes(handler.name)) { fail(`duplicate or reserved handler '${handler.name}'.`); }
            names.add(handler.name);
            if (!Array.isArray(handler.extensions) || handler.extensions.some(value => typeof value !== 'string' || !/^\.[^\\/\x00-\x1f]+$/u.test(value))) { fail(`invalid extensions for '${handler.name}'.`); }
            handler.entry = await confined(handler.entry, false);
            let loaded: Promise<AssetHandler> | undefined;
            handlers.push({ name: handler.name, extensions: [...handler.extensions], strict: true, load: () => loaded ??= (async () => {
                try {
                    const module = await this.module(handler.entry, input.root);
                    const factory = module[handler.factory];
                    this.assertCurrent();
                    if (!Object.hasOwn(module, handler.factory) || typeof factory !== 'function') { throw new Error(`Missing factory '${handler.factory}'`); }
                    const result = await factory();
                    if (!result || result.name !== handler.name || typeof result.importer?.import !== 'function') { throw new Error(`Factory must return handler '${handler.name}' with importer.import`); }
                    return result as AssetHandler;
                } catch (error) {
                    throw new Error(`Asset handler ${handler.name} failed: ${input.extensionId}@${input.version}, ${handler.entry}#${handler.factory}`, { cause: error });
                }
            })() });
        }
        if (input.hooks !== undefined && (!input.hooks || typeof input.hooks !== 'object' || Array.isArray(input.hooks))) { fail('hooks must be an object.'); }
        for (const [phase, reference] of Object.entries(input.hooks ?? {})) {
            if (!(assetHookNames as readonly string[]).includes(phase) || !reference || typeof reference.export !== 'string' || !reference.export) { fail(`invalid hook '${phase}'.`); }
            reference.entry = await confined(reference.entry, false);
        }
        return { input, mount, handlers };
    }

    private checkConflicts(candidate: PreparedRegistration): void {
        const describe = (item: PreparedRegistration): string => `${item.input.extensionId}@${item.input.version} (${item.input.root}${item.mount ? ` -> ${item.mount.target}` : ''})`;
        if (candidate.mount) {
            const core = this.coreMounts.find(item => item.name.toLowerCase() === candidate.mount!.name.toLowerCase());
            if (core) { throw new Error(`Asset DB '${candidate.mount.name}' conflicts in ${this.projectPath}: ${describe(candidate)} and core/legacy DB (${core.target})`); }
        }
        for (const existing of this.registrations.values()) {
            if (candidate.mount && existing.mount && candidate.mount.name.toLowerCase() === existing.mount.name.toLowerCase()) {
                throw new Error(`Asset DB '${candidate.mount.name}' conflicts in ${this.projectPath}: ${describe(candidate)} and ${describe(existing)}`);
            }
            for (const handler of candidate.handlers) {
                if (existing.handlers.some(item => item.name === handler.name)) {
                    throw new Error(`Asset handler '${handler.name}' conflicts: ${describe(candidate)} and ${describe(existing)}`);
                }
            }
        }
    }
}
