import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { AssetRegistrationRegistry, type AssetRegistration } from '../registration';
import { assertAssetOperationAllowed, runAssetHook, setAssetExtensionRegistry } from '../extension-runtime';

describe('explicit asset registration', () => {
    let fixture: string;
    let root: string;
    let loader: jest.Mock;
    let registry: AssetRegistrationRegistry;
    let report: jest.SpyInstance;

    beforeEach(async () => {
        report = jest.spyOn(console, 'error').mockImplementation(() => {});
        fixture = await realpath(await mkdtemp(join(tmpdir(), 'asset-registration-')));
        root = join(fixture, 'plugin');
        await mkdir(join(root, 'resources'), { recursive: true });
        await writeFile(join(root, 'handler.cjs'), 'module.exports = {};');
        loader = jest.fn().mockResolvedValue({});
        registry = createRegistry();
    });
    afterEach(async () => { jest.restoreAllMocks(); await rm(fixture, { recursive: true, force: true }); });

    function createRegistry() {
        return new AssetRegistrationRegistry(fixture, join(fixture, 'library'), [
            { name: 'assets', target: join(fixture, 'assets'), readonly: false, visible: true },
            { name: 'internal', target: join(fixture, 'internal'), readonly: true, visible: true },
        ], ['text'], loader);
    }
    function registration(overrides: Partial<AssetRegistration> = {}): AssetRegistration {
        return { extensionId: 'example.resources', name: 'resources', version: '1.0.0', root,
            mount: { path: './resources', readonly: true }, ...overrides };
    }

    it('collects declarations atomically without loading modules, then loads each factory once', async () => {
        const factory = jest.fn().mockResolvedValue({ name: 'custom-data', importer: { import: async () => true } });
        loader.mockResolvedValue({ createHandler: factory });
        await registry.register(registration({ handlers: [
            { name: 'custom-data', extensions: ['.data'], entry: './handler.cjs', factory: 'createHandler' },
        ] }));
        expect(loader).not.toHaveBeenCalled();
        await registry.freeze();
        expect(registry.mounts).toEqual([{ name: 'resources', target: join(root, 'resources'),
            readonly: true, visible: true, library: join(fixture, 'library', 'resources') }]);
        const [first, second] = await Promise.all([
            registry.handlers[0].handlers[0].load(), registry.handlers[0].handlers[0].load(),
        ]);
        expect(first).toBe(second);
        expect(factory).toHaveBeenCalledTimes(1);
        expect(loader).toHaveBeenCalledTimes(1);
    });

    it('freezes an explicitly empty set', async () => {
        await registry.freeze();
        expect([registry.mounts, registry.handlers]).toEqual([[], []]);
        await expect(registry.register(registration())).rejects.toThrow('frozen');
    });

    it('serializes concurrent registrations and accepts exact repeats', async () => {
        await Promise.all([registry.register(registration()), registry.register(registration())]);
        await registry.freeze();
        expect(registry.mounts).toHaveLength(1);
    });

    it('rejects a changed declaration for the same owner', async () => {
        await registry.register(registration());
        await expect(registry.register(registration({ version: '2.0.0' }))).rejects.toThrow('changed');
        await expect(registry.freeze()).rejects.toThrow('changed');
    });

    it('diagnoses both owners and paths on case-insensitive DB conflicts before startup', async () => {
        await registry.register(registration());
        await expect(registry.register(registration({ extensionId: 'other.Resources', name: 'Resources' })))
            .rejects.toThrow(/example.resources@1.0.0.*other.Resources@1.0.0|other.Resources@1.0.0.*example.resources@1.0.0/);
        await expect(registry.freeze()).rejects.toThrow(join(root, 'resources'));
        expect(loader).not.toHaveBeenCalled();
    });

    it.each(['assets', 'Internal'])('rejects core mount %s', async name => {
        await expect(registry.register(registration({ name, extensionId: `example.${name}` }))).rejects.toThrow('core/legacy DB');
        await expect(registry.freeze()).rejects.toThrow('conflicts');
    });

    it.each([
        { path: '../plugin/resources' }, { path: join(tmpdir(), 'outside') },
        { path: './missing' }, { path: './handler.cjs' },
    ])('rejects invalid mount %j without admitting a partial set', async mount => {
        await expect(registry.register(registration({ mount }))).rejects.toThrow();
        await expect(registry.freeze()).rejects.toThrow();
        expect(registry.mounts).toEqual([]);
    });

    it('checks the real target of a directory junction', async () => {
        const outside = join(fixture, 'outside');
        await mkdir(outside);
        await symlink(outside, join(root, 'escape'), 'junction');
        await expect(registry.register(registration({ mount: { path: './escape' } }))).rejects.toThrow('escapes');
    });

    it('allows a canonicalized development root link', async () => {
        const link = join(fixture, 'dev-link');
        await symlink(root, link, 'junction');
        await registry.register(registration({ root: link }));
        await registry.freeze();
        expect(registry.mounts[0].target).toBe(join(root, 'resources'));
    });

    it('does not start a successful subset after any registration failed', async () => {
        await registry.register(registration());
        await expect(registry.register(registration({ name: 'bad/name' }))).rejects.toThrow();
        await expect(registry.register(registration({ extensionId: 'other.valid', name: 'valid' }))).rejects.toThrow();
        await expect(registry.freeze()).rejects.toThrow();
        expect(loader).not.toHaveBeenCalled();
    });

    it('captures queued data before the caller can mutate it', async () => {
        const input = registration();
        const pending = registry.register(input);
        input.mount!.path = '../outside';
        await pending;
        await registry.freeze();
        expect(registry.mounts[0].target).toBe(join(root, 'resources'));
    });

    it('runs hooks in dependency order with immutable scoped context', async () => {
        const calls: string[] = [];
        loader.mockResolvedValue({ hook: async (context: { extensionId: string; phase: string; database?: object }) => {
            expect(Object.isFrozen(context)).toBe(true);
            expect(context.phase).toBe('beforeStartDB');
            expect(Object.isFrozen(context.database)).toBe(true);
            calls.push(context.extensionId);
        } });
        await registry.register(registration({ extensionId: 'a.first', name: 'first', mount: undefined,
            dependsOn: ['z.last'], hooks: { beforeStartDB: { entry: './handler.cjs', export: 'hook' } } }));
        await registry.register(registration({ extensionId: 'z.last', name: 'last', mount: undefined,
            hooks: { beforeStartDB: { entry: './handler.cjs', export: 'hook' } } }));
        await registry.freeze();
        await registry.runHook('beforeStartDB', { name: 'assets', target: '/project/assets' });
        expect(calls).toEqual(['z.last', 'a.first']);
    });

    it.each(['missing', 'cycle'])('rejects %s dependencies without executing code', async kind => {
        await registry.register(registration({ dependsOn: ['other.second'] }));
        if (kind === 'cycle') {
            await registry.register(registration({ name: 'second', extensionId: 'other.second', mount: undefined, dependsOn: ['example.resources'] }));
        }
        await expect(registry.freeze()).rejects.toThrow(/dependency/);
        expect(loader).not.toHaveBeenCalled();
    });

    it.each([1, 2])('runs remaining afterReady callbacks and logs %i failure(s) like Creator', async failureCount => {
        const calls: string[] = [];
        loader.mockResolvedValue({ hook: async (context: { extensionId: string }) => {
            calls.push(context.extensionId);
            if (context.extensionId === 'a.first' || failureCount === 2) { throw new Error('callback failed'); }
        } });
        for (const [publisher, name] of [['a', 'first'], ['z', 'last']]) {
            await registry.register(registration({ extensionId: `${publisher}.${name}`, name, mount: undefined,
                hooks: { afterReady: { entry: './handler.cjs', export: 'hook' } } }));
        }
        await registry.freeze();
        await expect(registry.runHook('afterReady')).resolves.toBeUndefined();
        expect(report).toHaveBeenCalledTimes(failureCount);
        expect(report.mock.calls[0][0].message).toMatch(/afterReady.*a.first@1.0.0.*handler.cjs#hook/);
        expect(calls).toEqual(['a.first', 'z.last']);
    });

    it('continues beforeReady callbacks after a plugin failure like Creator', async () => {
        const calls: string[] = [];
        loader.mockResolvedValue({ hook: async (context: { extensionId: string }) => {
            calls.push(context.extensionId);
            throw new Error('pre-ready failed');
        } });
        for (const [publisher, name] of [['a', 'first'], ['z', 'last']]) {
            await registry.register(registration({ extensionId: `${publisher}.${name}`, name, mount: undefined,
                hooks: { beforeReady: { entry: './handler.cjs', export: 'hook' } } }));
        }
        await registry.freeze();
        await expect(registry.runHook('beforeReady')).resolves.toBeUndefined();
        expect(report).toHaveBeenCalledTimes(2);
        expect(calls).toEqual(['a.first', 'z.last']);
    });

    it('rejects reserved handler names before publishing a mount', async () => {
        await expect(registry.register(registration({ handlers: [
            { name: 'text', extensions: ['.custom'], entry: './handler.cjs', factory: 'create' },
        ] }))).rejects.toThrow('reserved handler');
        await expect(registry.freeze()).rejects.toThrow();
        expect(registry.mounts).toEqual([]);
    });

    it('rejects unknown hook names and generic db scripts', async () => {
        await expect(registry.register({ ...registration(), script: './handler.cjs' } as AssetRegistration)).rejects.toThrow('unknown field');
        registry = createRegistry();
        await expect(registry.register(registration({ hooks: { arbitrary: { entry: './handler.cjs', export: 'run' } } as AssetRegistration['hooks'] })))
            .rejects.toThrow('invalid hook');
    });

    it('includes plugin and entry identity in lazy factory and hook failures', async () => {
        await registry.register(registration({ handlers: [
            { name: 'custom', extensions: ['.custom'], entry: './handler.cjs', factory: 'missing' },
        ], hooks: { beforeInit: { entry: './handler.cjs', export: 'missing' } } }));
        await registry.freeze();
        await expect(registry.handlers[0].handlers[0].load()).rejects.toThrow(/example.resources@1.0.0.*handler.cjs#missing/);
        await registry.runHook('beforeInit');
        expect(report.mock.calls[0][0].message).toMatch(/beforeInit.*example.resources@1.0.0/);
    });

    it('loads an actual CJS module without calling load/unload or undeclared methods', async () => {
        await writeFile(join(root, 'handler.cjs'), 'exports.hook = () => {}; exports.load = () => { throw Error("unexpected load"); };');
        registry = new AssetRegistrationRegistry(fixture, join(fixture, 'library'), [], []);
        await registry.register(registration({ hooks: { afterInit: { entry: './handler.cjs', export: 'hook' } } }));
        await registry.freeze();
        await registry.runHook('afterInit');
    });

    it('rejects a lazy module replaced with an external link after registration', async () => {
        // Directory junctions work without Windows symlink privileges.
        const moduleDir = join(root, 'module-dir');
        await mkdir(moduleDir);
        await writeFile(join(moduleDir, 'entry.cjs'), 'exports.hook = () => {};');
        await registry.register(registration({ hooks: { afterInit: { entry: './module-dir/entry.cjs', export: 'hook' } } }));
        await registry.freeze();
        await rm(moduleDir, { recursive: true });
        await symlink(fixture, moduleDir, 'junction');
        await writeFile(join(fixture, 'entry.cjs'), 'exports.hook = () => {};');
        await registry.runHook('afterInit');
        expect(report.mock.calls[0][0].message).toContain('afterInit');
        expect(loader).not.toHaveBeenCalled();
    });

    it.each(['constructor', 'toString'])('rejects reserved runtime database name %s', async name => {
        await expect(registry.register(registration({ name, extensionId: `example.${name}` }))).rejects.toThrow('reserved');
        await expect(registry.freeze()).rejects.toThrow('reserved');
    });

    it('rejects recursive control operations after an async hook yields', async () => {
        loader.mockResolvedValue({ hook: async () => {
            await Promise.resolve();
            assertAssetOperationAllowed('refresh');
        } });
        await registry.register(registration({ hooks: { beforeRefresh: { entry: './handler.cjs', export: 'hook' } } }));
        await registry.freeze();
        setAssetExtensionRegistry(registry);
        await runAssetHook('beforeRefresh');
        expect(report.mock.calls[0][0].cause.message).toContain('Cannot refresh assets from control hook beforeRefresh');
        expect(() => assertAssetOperationAllowed('refresh')).not.toThrow();
    });

    it('supports an internal custom DB name while retaining the actual extension owner', async () => {
        await registry.register(registration({ mount: { name: 'localization-editor', path: './resources' } }));
        await registry.freeze();
        expect(registry.mounts[0].name).toBe('localization-editor');
        expect(registry.handlers[0].extensionId).toBe('example.resources');
    });

    it('checks custom names against other defaults and core databases', async () => {
        await registry.register(registration());
        await expect(registry.register(registration({ extensionId: 'other.tools', name: 'tools', mount: { name: 'resources', path: './resources' } }))).rejects.toThrow('conflicts');
        registry = createRegistry();
        await expect(registry.register(registration({ mount: { name: 'assets', path: './resources' } }))).rejects.toThrow('core/legacy DB');
    });

    it.each([true, false])('preserves legacy names and persisted enable flags (%s) without loading db scripts', async enabled => {
        await mkdir(join(fixture, 'settings/v2/packages'), { recursive: true });
        await writeFile(join(fixture, 'settings/v2/packages/localization-editor.json'), JSON.stringify({ enabled }));
        await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'resources', version: '1.0.0', contributions: {
            'asset-db': { script: './handler.cjs', mount: { name: 'localization-editor', path: './resources', enable: 'enabled', readonly: true, visible: false } },
        } }));
        await registry.register(registration({ mount: undefined, legacyManifest: true }));
        await registry.freeze();
        expect(registry.mounts.map(item => [item.name, item.visible])).toEqual(enabled ? [['localization-editor', false]] : []);
        expect(loader).not.toHaveBeenCalled();
    });

    it('keeps the frozen importer available after a rejected late registration', async () => {
        await registry.register(registration({ handlers: [
            { name: 'custom', extensions: ['.custom'], entry: './handler.cjs', factory: 'create' },
        ] }));
        await registry.freeze();
        await expect(registry.register(registration({ version: '2.0.0' }))).rejects.toThrow('frozen');
        loader.mockResolvedValue({ create: () => ({ name: 'custom', importer: { import: async () => true } }) });
        await expect(registry.handlers[0].handlers[0].load()).resolves.toMatchObject({ name: 'custom' });
        expect(loader).toHaveBeenCalledTimes(1);
    });

    it('preserves existing importer names instead of applying database-name restrictions', async () => {
        await registry.register(registration({ handlers: [
            { name: 'example.custom_data', extensions: ['.custom'], entry: './handler.cjs', factory: 'create' },
        ] }));
        await registry.freeze();
        expect(registry.handlers[0].handlers[0].name).toBe('example.custom_data');
    });

    it('does not invoke inherited object methods as named hook exports', async () => {
        await registry.register(registration({ hooks: { afterInit: { entry: './handler.cjs', export: 'toString' } } }));
        await registry.freeze();
        await registry.runHook('afterInit');
        expect(report.mock.calls[0][0].message).toContain('afterInit');
    });
});
