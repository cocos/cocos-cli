import EventEmitter from 'events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { basename, dirname, join, sep } from 'path';
import { pathToFileURL } from 'url';
import { ModLo } from '@cocos/creator-programming-mod-lo/lib/mod-lo';
import { ModuleNotFoundError } from '@cocos/creator-programming-mod-lo/lib/resolver/resolve-error';
import { DBChangeType } from '../../scripting/packer-driver/asset-db-interop';
import type AssetDBManager from '../manager/asset-db';
import * as extensionRuntime from '../extension-runtime';
import assetHandlerManager from '../manager/asset-handler';

const mockCreate = jest.fn();
const mockUpdateDatabases = jest.fn();
const mockExistsSync = jest.fn();

jest.mock('fs-extra', () => ({
    ...jest.requireActual('fs-extra'),
    ensureDirSync: jest.fn(),
    existsSync: (...args: unknown[]) => mockExistsSync(...args),
}));
jest.mock('@cocos/asset-db', () => ({
    AssetActionEnum: { add: 0 },
    create: (...args: unknown[]) => mockCreate(...args),
}));
jest.mock('../manager/plugin', () => ({ __esModule: true, default: {} }));
jest.mock('../manager/asset', () => ({
    __esModule: true, default: { resetMovePreflights: jest.fn() },
}));
jest.mock('../manager/asset-handler', () => ({
    __esModule: true,
    default: { compileEffect: jest.fn(), startAutoGenEffectBin: jest.fn() },
}));
jest.mock('../manager/filesystem', () => ({ setFileSystemProvider: jest.fn() }));
jest.mock('../../base/console', () => ({
    newConsole: {
        trackTimeStart: jest.fn(), trackTimeEnd: jest.fn(),
        trackMemoryStart: jest.fn(), trackMemoryEnd: jest.fn(),
    },
}));
jest.mock('../../base/i18n', () => ({ __esModule: true, default: { t: (key: string) => key } }));
jest.mock('../../base/utils', () => ({
    __esModule: true, default: { Path: { normalize: (value: string) => value } },
}));
jest.mock('../asset-config', () => ({ __esModule: true, default: { data: { globList: [] } } }));
jest.mock('../../scripting', () => ({
    __esModule: true,
    default: { updateDatabases: (...args: unknown[]) => mockUpdateDatabases(...args) },
}));
jest.mock('../utils', () => ({}));

const order = ['internal', 'assets', 'i18n', 'shared'];
const assetPrefix = (root: string) => pathToFileURL(root + sep).href;

describe('AssetDB startup scripting domains', () => {
    let manager: typeof AssetDBManager;
    let fixture: string;
    let roots: Record<string, string>;
    let resolver: ModLo;
    let domains: Map<string, string>;
    let events: string[];
    let imports: string[];
    let stopped: string[];
    let cached: Set<string>;
    let createFailure: string | undefined;
    let registrationFailure: string | undefined;
    let startFailure: string | undefined;
    let lateStartFailure: string | undefined;
    let corruptCache: string | undefined;
    let previousQuery: typeof globalThis.assetQuery;

    beforeAll(() => {
        // Canonicalize temp roots to match ModLo on systems with symlinked temp dirs.
        fixture = realpathSync(mkdtempSync(join(tmpdir(), 'asset-db-startup-')));
        roots = Object.fromEntries(order.map(name => [name, join(fixture, name)]));
        for (const root of Object.values(roots)) {
            mkdirSync(root);
            writeFileSync(join(root, 'Entry.ts'), 'export {};');
        }
        writeFileSync(join(roots.i18n, 'LanguageData.ts'), 'export const value = 1;');
        writeFileSync(join(roots.shared, 'Shared.ts'), 'export const value = 2;');
    });

    beforeEach(() => {
        jest.mocked(assetHandlerManager.compileEffect).mockReset();
        jest.mocked(assetHandlerManager.startAutoGenEffectBin).mockReset();
        jest.spyOn(console, 'debug').mockImplementation(() => {});
        jest.spyOn(console, 'error').mockImplementation(() => {});
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        manager = require('../manager/asset-db').default;
        manager.assetDBMap = {};
        manager.assetDBInfo = {};
        manager.ready = false;
        (manager.constructor as typeof manager.constructor & { useCache: boolean }).useCache = false;
        previousQuery = globalThis.assetQuery;
        globalThis.assetQuery = { queryAssetInfos: () => [] } as unknown as typeof globalThis.assetQuery;
        resolver = new ModLo({ _compressUUID: uuid => uuid });
        domains = new Map();
        events = [];
        imports = [];
        stopped = [];
        cached = new Set();
        createFailure = registrationFailure = startFailure = lateStartFailure = corruptCache = undefined;

        // Deliberately shuffled: internal and assets must retain their priorities.
        for (const name of ['i18n', 'assets', 'internal', 'shared']) {
            manager.assetDBInfo[name] = {
                name, target: roots[name], library: join(fixture, 'library'),
                temp: join(fixture, 'temp'), state: 'none',
            } as typeof manager.assetDBInfo[string];
        }
        for (const event of ['db-created', 'db-started', 'db-removed', 'assets:db-ready']) {
            manager.on(event, value => events.push(`${event}:${value.name || value.options.name}`));
        }
        manager.on('assets:ready', () => events.push('assets:ready'));

        mockExistsSync.mockImplementation((name: string) => cached.has(name));
        mockUpdateDatabases.mockImplementation(async (info: { dbID: string; target: string }, kind: DBChangeType) => {
            await Promise.resolve();
            if (kind === DBChangeType.add) {
                domains.set(info.dbID, info.target);
            } else {
                domains.delete(info.dbID);
            }
            resolver.setAssetPrefixes([...domains.values()].map(assetPrefix));
            events.push(`domain:${kind === DBChangeType.add ? 'add' : 'remove'}:${info.dbID}`);
            // Fail after partially updating registrations to exercise rollback.
            if (kind === DBChangeType.add && registrationFailure === info.dbID) {
                throw new Error('registration failure');
            }
        });
        mockCreate.mockImplementation(info => {
            if (createFailure === info.name) {
                throw new Error('create failure');
            }
            // Keep the real manager's create/start/cache/fallback hooks; stub DB I/O.
            return Object.assign(new EventEmitter(), {
                options: info,
                cachePath: info.name,
                importerManager: {},
                taskManager: { start() {}, stop() {}, async waitQueue() {} },
                async start({ hooks }: { hooks: Record<string, () => Promise<void>> }) {
                    events.push(`preImport:${info.name}`);
                    if (startFailure === info.name) { throw new Error('start failure'); }
                    await hooks.afterPreImport?.();
                    importScripts(info.name);
                    if (lateStartFailure === info.name) {
                        throw new Error('late start failure');
                    }
                    await hooks.afterStart?.();
                },
                async startWithCache() {
                    if (corruptCache === info.name) {
                        throw new Error('corrupt cache');
                    }
                    importScripts(info.name);
                },
                async stop() { stopped.push(info.name); },
                async refresh() { events.push(`refresh:${info.name}`); },
            });
        });
    });

    afterEach(() => {
        manager.removeAllListeners();
        manager.assetDBMap = {};
        manager.assetDBInfo = {};
        manager.ready = false;
        (manager.constructor as typeof manager.constructor & { useCache: boolean }).useCache = false;
        globalThis.assetQuery = previousQuery;
        jest.restoreAllMocks();
        jest.clearAllMocks();
    });

    afterAll(() => {
        expect(dirname(fixture)).toBe(realpathSync(tmpdir()));
        expect(basename(fixture)).toMatch(/^asset-db-startup-/);
        rmSync(fixture, { recursive: true, force: true });
    });

    function importScripts(name: string) {
        imports.push(name);
        events.push(`import:${name}`);
        // Real ModLo must resolve extensionless TS references both from the project
        // to an extension and from one extension to a later extension.
        if (name === 'assets' || name === 'i18n') {
            resolver.resolve(name === 'assets' ? '../i18n/LanguageData' : '../shared/Shared',
                pathToFileURL(join(roots[name], 'Entry.ts')));
        }
        if (startFailure === name) {
            throw new Error('start failure');
        }
    }

    function expectSuccessfulStartup() {
        expect(imports).toEqual(order);
        expect([...domains.keys()]).toEqual(order);
        const firstImport = events.findIndex(event => event.startsWith('import:'));
        for (const name of order) {
            expect(events.indexOf(`domain:add:${name}`)).toBeLessThan(firstImport);
            expect(events.filter(event => event === `db-started:${name}`)).toHaveLength(1);
            expect(events.filter(event => event === `assets:db-ready:${name}`)).toHaveLength(1);
            expect(events.indexOf(`db-started:${name}`)).toBeLessThan(events.indexOf(`assets:db-ready:${name}`));
        }
        expect(events.at(-1)).toBe('assets:ready');
        expect(manager.ready).toBe(true);
    }

    it.each(['cold', 'cached', 'fallback'])('%s preserves CLI import order and publishes Ready before afterReady', async mode => {
        (manager.constructor as typeof manager.constructor & { useCache: boolean }).useCache = mode !== 'cold';
        cached = new Set(order);
        corruptCache = mode === 'fallback' ? 'assets' : undefined;
        const phases: string[] = [];
        const compileEffect = jest.spyOn(assetHandlerManager, 'compileEffect').mockImplementation(async () => {
            phases.push('compileEffect');
        });
        jest.spyOn(assetHandlerManager, 'startAutoGenEffectBin').mockImplementation(async () => {
            phases.push('effectWatch');
        });
        jest.spyOn(extensionRuntime, 'runAssetHook').mockImplementation(async (phase, database) => {
            expect(manager.ready).toBe(phase === 'afterReady');
            if (phase === 'afterPreStart' && mode === 'cold') {
                expect(events.filter(event => event.startsWith('preImport:'))).toEqual(order.map(name => `preImport:${name}`));
                expect(imports).toEqual(order);
            }
            if (phase === 'beforeStartDB') {
                const index = order.indexOf(database!.name);
                expect(imports).toEqual(order.slice(0, index));
                expect(events.filter(event => event.startsWith('preImport:')))
                    .toEqual(order.slice(0, index).map(name => `preImport:${name}`));
            }
            if (phase === 'afterStartDB') {
                expect(imports).toEqual(order.slice(0, order.indexOf(database!.name) + 1));
            }
            if (phase === 'beforeReady') {
                expect(imports).toEqual(order);
                expect(compileEffect).toHaveBeenCalledTimes(1);
            }
            phases.push(`${phase}${database ? `:${database.name}` : ''}`);
        });
        manager.on('assets:ready', () => {
            expect(manager.ready).toBe(true);
            phases.push('Ready');
        });
        await manager.start();
        expect(phases).toEqual([
            'beforePreStart',
            ...(mode === 'cold' ? order.flatMap(name => [`beforeStartDB:${name}`, `afterStartDB:${name}`]) : []),
            'afterPreStart',
            'compileEffect', 'effectWatch', 'beforeReady', 'Ready', 'afterReady',
        ]);
    });

    it('does not dispatch DB startup hooks on the Creator cache path', async () => {
        (manager.constructor as typeof manager.constructor & { useCache: boolean }).useCache = true;
        cached = new Set(order);
        const hooks = jest.spyOn(extensionRuntime, 'runAssetHook').mockImplementation(async (phase, database) => {
            if (phase === 'afterStartDB' && database?.name === 'assets') { throw new Error('control hook failed'); }
        });
        await manager.start();
        expect(hooks.mock.calls.some(([phase]) => phase === 'beforeStartDB' || phase === 'afterStartDB')).toBe(false);
        expectSuccessfulStartup();
    });

    it('rolls back DBs when the pre-ready runtime guard fails, without publishing Ready', async () => {
        jest.spyOn(extensionRuntime, 'runAssetHook').mockImplementation(async phase => {
            if (phase === 'beforeReady') { throw new Error('ready hook failed'); }
        });
        await expect(manager.start()).rejects.toThrow('ready hook failed');
        expect(events).not.toContain('assets:ready');
        expect(manager.ready).toBe(false);
        expect(Object.keys(manager.assetDBMap)).toEqual([]);
        expect(assetHandlerManager.compileEffect).toHaveBeenCalledTimes(1);
    });

    it('rolls back failed finalization without publishing Ready or calling afterReady', async () => {
        const hooks = jest.spyOn(extensionRuntime, 'runAssetHook').mockResolvedValue(undefined);
        jest.spyOn(assetHandlerManager, 'compileEffect').mockImplementation(async () => { throw new Error('effect compilation failed'); });
        await expect(manager.start()).rejects.toThrow('effect compilation failed');
        expect(hooks).not.toHaveBeenCalledWith('beforeReady');
        expect(hooks).not.toHaveBeenCalledWith('afterReady');
        expect(events).not.toContain('assets:ready');
        expect(manager.ready).toBe(false);
        expect(Object.keys(manager.assetDBMap)).toEqual([]);
    });

    it('reports afterReady failure without retracting Ready or rolling back running DBs', async () => {
        const failure = new Error('post-ready callback failed');
        const report = jest.spyOn(console, 'error').mockImplementation(() => {});
        jest.spyOn(extensionRuntime, 'runAssetHook').mockImplementation(async phase => {
            if (phase === 'afterReady') {
                expect(manager.ready).toBe(true);
                expect(events.filter(event => event === 'assets:ready')).toHaveLength(1);
                throw failure;
            }
        });
        await expect(manager.start()).resolves.toBeUndefined();
        expect(report).toHaveBeenCalledWith(failure);
        expectSuccessfulStartup();
        expect(stopped).toEqual([]);
    });

    it('restores the refresh queue after a control hook rejects', async () => {
        await manager.start();
        const hooks = jest.spyOn(extensionRuntime, 'runAssetHook').mockRejectedValueOnce(new Error('refresh hook failed'));
        await expect(manager.refresh()).rejects.toThrow('refresh hook failed');
        hooks.mockResolvedValue(undefined);
        await manager.refresh();
        expect(events.filter(event => event.startsWith('refresh:'))).toEqual(order.map(name => `refresh:${name}`));
    });

    it('does not dispatch removal hooks when shutting down the entire resource service', async () => {
        await manager.start();
        const hooks = jest.spyOn(extensionRuntime, 'runAssetHook').mockResolvedValue(undefined);
        await manager.stop();
        expect(hooks).not.toHaveBeenCalled();
        expect(Object.keys(manager.assetDBMap)).toEqual([]);
        expect(stopped).toEqual(order);
    });

    it('brackets an explicit database removal with hooks before removal notifications', async () => {
        await manager.start();
        const phases: string[] = [];
        jest.spyOn(extensionRuntime, 'runAssetHook').mockImplementation(async (phase, database) => {
            expect(manager.ready).toBe(true);
            expect(database?.name).toBe('shared');
            expect(manager.assetDBMap.shared).toBeDefined();
            if (phase === 'beforeStopDB') { expect(stopped).toEqual([]); }
            if (phase === 'afterStopDB') { expect(stopped).toEqual(['shared']); }
            phases.push(phase);
        });
        manager.on('db-removed', () => phases.push('removed'));
        manager.on('assets:db-close', () => phases.push('closed'));
        await manager.removeDB('shared');
        expect(phases).toEqual(['beforeStopDB', 'afterStopDB', 'removed', 'closed']);
        expect(manager.assetDBMap.shared).toBeUndefined();
    });

    it.each([
        ['cold startup', false, []],
        ['all cache hits', true, order],
        ['missing caches', true, []],
        ['mixed caches', true, ['internal', 'i18n']],
        ['corrupt cache fallback', true, order],
    ] as const)('%s registers every scripting domain before importing', async (mode, useCache, cacheNames) => {
        (manager.constructor as typeof manager.constructor & { useCache: boolean }).useCache = useCache;
        cached = new Set(cacheNames);
        corruptCache = mode === 'corrupt cache fallback' ? 'assets' : undefined;
        await manager.start();
        expectSuccessfulStartup();
    });

    it.each(['cache hit', 'cache missing', 'cache corrupt', 'cold restart'])('%s recreates stopped databases before announcing readiness', async mode => {
        const { stopAssetDB } = await import('../index');
        const useCache = mode !== 'cold restart';
        (manager.constructor as typeof manager.constructor & { useCache: boolean }).useCache = useCache;
        cached = new Set(order);
        await manager.start();
        const previousDBs = { ...manager.assetDBMap };
        const previousConfig = manager.assetDBInfo;

        await stopAssetDB();
        expect(manager.ready).toBe(false);
        expect(manager.assetDBMap).toEqual({});
        expect(manager.assetDBInfo).toBe(previousConfig);
        expect(stopped).toEqual(order);
        expect(events.filter(event => event.startsWith('db-removed:')))
            .toEqual(order.map(name => `db-removed:${name}`));

        // Launcher closes scripting too; the next startup must register all domains again.
        domains.clear();
        resolver.setAssetPrefixes([]);
        imports = [];
        events = [];
        cached = new Set(mode === 'cache missing' ? [] : order);
        corruptCache = mode === 'cache corrupt' ? 'assets' : undefined;
        await manager.start();
        expectSuccessfulStartup();
        for (const name of order) {
            expect(manager.assetDBMap[name]).not.toBe(previousDBs[name]);
        }
    });

    it('keeps a failed stop tracked while clearing databases that stopped successfully', async () => {
        await manager.start();
        const stopError = new Error('stop failure');
        const failedDB = manager.assetDBMap.assets;
        jest.spyOn(failedDB, 'stop').mockRejectedValueOnce(stopError);
        await expect(manager.stop()).rejects.toBe(stopError);
        expect(manager.ready).toBe(false);
        expect(manager.assetDBMap.internal).toBeUndefined();
        expect(manager.assetDBInfo.internal.state).toBe('none');
        expect(manager.assetDBMap.assets).toBe(failedDB);
        expect(events).not.toContain('db-removed:assets');

        await manager.stop();
        expect(manager.assetDBMap).toEqual({});
        expect(Object.values(manager.assetDBInfo).map(info => info.state)).toEqual(order.map(() => 'none'));
    });

    it('waits for asynchronous scripting registration before starting any importer', async () => {
        let completeRegistration!: () => void;
        let registrationStarted!: () => void;
        const started = new Promise<void>(resolve => { registrationStarted = resolve; });
        const pending = new Promise<void>(resolve => { completeRegistration = resolve; });
        const update = mockUpdateDatabases.getMockImplementation()!;
        mockUpdateDatabases.mockImplementation(async (info, kind) => {
            if (info.dbID === 'shared' && kind === DBChangeType.add) {
                registrationStarted();
                await pending;
            }
            return update(info, kind);
        });
        const startup = manager.start();
        await started;
        const importsWhilePending = [...imports];
        completeRegistration();
        await startup;
        expect(importsWhilePending).toEqual([]);
        expectSuccessfulStartup();
    });

    it.each(['create', 'registration'])('%s failure rolls back new DBs, preserves existing DBs and permits retry', async kind => {
        const existing = { options: manager.assetDBInfo.internal } as unknown as typeof manager.assetDBMap[string];
        manager.assetDBMap.internal = existing;
        domains.set('internal', roots.internal);
        resolver.setAssetPrefixes([assetPrefix(roots.internal)]);
        if (kind === 'create') createFailure = 'i18n';
        else registrationFailure = 'i18n';

        await expect(manager.start()).rejects.toThrow(`${kind} failure`);
        expect(imports).toEqual([]);
        expect(manager.assetDBMap).toEqual({ internal: existing });
        expect([...domains.keys()]).toEqual(['internal']);
        expect(Object.keys(manager.assetDBInfo)).toHaveLength(4);
        expect(stopped).toEqual(kind === 'create' ? ['assets'] : ['i18n', 'assets']);
        expect(events.filter(event => event.startsWith('db-removed:')))
            .toHaveLength(events.filter(event => event.startsWith('db-created:')).length);
        expect(manager.ready).toBe(false);
        expect(events).not.toContain('assets:ready');

        createFailure = registrationFailure = undefined;
        await manager.start();
        expect(imports).toEqual(['assets', 'i18n', 'shared']);
        expect(manager.assetDBMap.internal).toBe(existing);
        expect(manager.ready).toBe(true);
    });

    it('does not announce readiness for a database whose import failed', async () => {
        startFailure = 'assets';
        await expect(manager.start()).rejects.toThrow('start failure');
        expect(manager.ready).toBe(false);
        expect(events).not.toContain('assets:db-ready:assets');
        expect(events).not.toContain('assets:ready');
    });

    it.each(['cache hit', 'cache missing', 'cache corrupt', 'cold startup'])('%s retries failed startup through Assets.start without stopping first', async mode => {
        const Assets = await import('../../../lib/assets/assets');
        (manager.constructor as typeof manager.constructor & { useCache: boolean }).useCache = mode !== 'cold startup';
        cached = new Set(mode === 'cache missing' ? [] : order);
        corruptCache = mode === 'cache corrupt' ? 'assets' : undefined;
        startFailure = 'assets';

        await expect(Assets.start()).rejects.toThrow('start failure');
        expect(manager.ready).toBe(false);
        expect(events).not.toContain('assets:ready');
        expect(manager.assetDBMap).toEqual({});
        expect(domains.size).toBe(0);
        expect(stopped).toEqual([...order].reverse());
        expect(Object.values(manager.assetDBInfo).map(info => info.state)).toEqual(order.map(() => 'none'));

        // Retry the public API directly, without stop, init or Launcher cleanup.
        startFailure = undefined;
        imports = [];
        events = [];
        await Assets.start();
        expectSuccessfulStartup();
        for (const info of Object.values(manager.assetDBInfo)) {
            expect(info.state).toBe('startup');
        }
    });

    it('propagates cache fallback failure after pre-import and permits direct retry', async () => {
        (manager.constructor as typeof manager.constructor & { useCache: boolean }).useCache = true;
        cached = new Set(order);
        corruptCache = lateStartFailure = 'assets';
        await expect(manager.start()).rejects.toThrow('late start failure');
        expect(manager.assetDBMap).toEqual({});
        expect(manager.ready).toBe(false);
        expect(events).not.toContain('assets:ready');

        lateStartFailure = undefined;
        imports = [];
        events = [];
        await manager.start();
        expectSuccessfulStartup();
    });

    it('does not pre-import later databases after a cold import failure and permits retry', async () => {
        lateStartFailure = 'assets';
        await expect(manager.start()).rejects.toThrow('late start failure');
        expect(manager.assetDBMap).toEqual({});
        expect(domains.size).toBe(0);
        expect(stopped).toEqual([...order].reverse());
        expect(manager.ready).toBe(false);
        expect(events).not.toContain('assets:ready');
        expect(events.filter(event => event.startsWith('preImport:')))
            .toEqual(['preImport:internal', 'preImport:assets']);

        lateStartFailure = undefined;
        imports = [];
        events = [];
        await manager.start();
        expectSuccessfulStartup();
    });

    it('rolls back startup finalization failure before retrying', async () => {
        const handler = require('../manager/asset-handler').default;
        handler.compileEffect.mockRejectedValueOnce(new Error('finalization failure'));
        await expect(manager.start()).rejects.toThrow('finalization failure');
        expect(manager.assetDBMap).toEqual({});
        expect(manager.ready).toBe(false);
        expect(events).not.toContain('assets:ready');

        imports = [];
        events = [];
        await manager.start();
        expectSuccessfulStartup();
    });

    it('preserves databases running before a failed startup attempt', async () => {
        const existing = mockCreate(manager.assetDBInfo.internal);
        manager.assetDBMap.internal = existing;
        manager.assetDBInfo.internal.state = 'startup';
        domains.set('internal', roots.internal);
        resolver.setAssetPrefixes([assetPrefix(roots.internal)]);
        startFailure = 'assets';
        await expect(manager.start()).rejects.toThrow('start failure');
        expect(manager.assetDBMap).toEqual({ internal: existing });
        expect(manager.assetDBInfo.internal.state).toBe('startup');
        expect([...domains.keys()]).toEqual(['internal']);
        expect(stopped).toEqual(['shared', 'i18n', 'assets']);

        startFailure = undefined;
        imports = [];
        await manager.start();
        expect(imports).toEqual(['assets', 'i18n', 'shared']);
        expect(manager.assetDBMap.internal).toBe(existing);
        expect(manager.ready).toBe(true);
    });

    it('continues rollback, retaining failed cleanup for retry without masking the startup error', async () => {
        let failedDB!: typeof manager.assetDBMap[string];
        let failRegistration = true;
        manager.once('db-created', db => {
            failedDB = db;
            jest.spyOn(db, 'stop').mockRejectedValueOnce(new Error('cleanup stop failure'));
        });
        const update = mockUpdateDatabases.getMockImplementation()!;
        mockUpdateDatabases.mockImplementation(async (info, kind) => {
            await update(info, kind);
            if (failRegistration && kind === DBChangeType.remove && info.dbID === 'shared') {
                throw new Error('cleanup registration failure');
            }
        });
        startFailure = 'assets';
        await expect(manager.start()).rejects.toThrow('start failure');
        expect(manager.assetDBMap).toEqual({ internal: failedDB });
        expect([...domains.keys()]).toEqual(['internal']);
        expect(events).not.toContain('db-removed:internal');
        expect(events.filter(event => event.startsWith('db-removed:'))).toHaveLength(3);
        expect(manager.ready).toBe(false);

        startFailure = undefined;
        failRegistration = false;
        imports = [];
        events = [];
        await manager.start();
        expectSuccessfulStartup();
        expect(failedDB.stop).toHaveBeenCalledTimes(2);
        expect(events.indexOf('db-removed:internal')).toBeLessThan(events.indexOf('db-created:internal'));
        expect(events).not.toContain('db-removed:shared');
    });

    it('blocks startup until scripting cleanup succeeds without stopping an already removed instance twice', async () => {
        const update = mockUpdateDatabases.getMockImplementation()!;
        let failRegistration = true;
        mockUpdateDatabases.mockImplementation(async (info, kind) => {
            if (failRegistration && kind === DBChangeType.remove && info.dbID === 'shared') {
                throw new Error('cleanup registration failure');
            }
            return update(info, kind);
        });
        startFailure = 'assets';
        await expect(manager.start()).rejects.toThrow('start failure');
        expect(manager.assetDBMap).toEqual({});
        expect([...domains.keys()]).toEqual(['shared']);
        expect(stopped).toEqual([...order].reverse());

        startFailure = undefined;
        events = [];
        await expect(manager.start()).rejects.toThrow('cleanup registration failure');
        expect(manager.ready).toBe(false);
        expect(mockCreate).toHaveBeenCalledTimes(4);
        expect(stopped).toHaveLength(4);
        expect(events).toEqual([]);

        failRegistration = false;
        imports = [];
        await manager.start();
        expectSuccessfulStartup();
        expect(stopped).toHaveLength(4);
    });

    it('still reports a genuinely missing dependency', async () => {
        await manager.start();
        expect(() => resolver.resolve('../i18n/DoesNotExist', pathToFileURL(join(roots.assets, 'Entry.ts'))))
            .toThrow(ModuleNotFoundError);
    });
});
