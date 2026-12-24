import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import type { AssetRegistration } from '../registration';

const mockConfigInit = jest.fn();
const mockManagerInit = jest.fn();
const mockDBInit = jest.fn();
const mockDBStart = jest.fn();
const mockDBStop = jest.fn();
const mockRegisterHandler = jest.fn();
const mockConfig = { root: '', libraryRoot: '', assetDBList: [] as { name: string; target: string; readonly: boolean; visible: boolean }[] };
const mockDB = { init: mockDBInit, start: mockDBStart, stop: mockDBStop, ready: false };

jest.mock('../asset-config', () => ({ __esModule: true, default: { init: mockConfigInit, data: mockConfig } }));
jest.mock('../manager/asset-db', () => ({ __esModule: true, default: mockDB }));
jest.mock('../manager/asset', () => ({ __esModule: true, default: { init: mockManagerInit, resetMovePreflights: jest.fn() } }));
jest.mock('../manager/asset-handler', () => ({ __esModule: true, default: { register: mockRegisterHandler } }));
jest.mock('../asset-handler/config', () => ({ assetHandlerInfos: [{ name: 'text' }] }));
jest.mock('../../engine/asset-source', () => ({ registerEngineAssetSource: jest.fn() }));
jest.mock('../utils', () => ({ getRawInstanceFromImportFile: jest.fn() }));
jest.mock('../../scripting/shared/query-shared-settings', () => ({ scriptConfig: { init: jest.fn() } }));
jest.mock('../../base/console', () => ({ newConsole: { trackMemoryStart: jest.fn(), trackMemoryEnd: jest.fn() } }));

describe('asset initialization / registration / start boundary', () => {
    let fixture: string;
    let core: typeof import('../index');
    let input: AssetRegistration;

    beforeEach(async () => {
        jest.resetModules();
        jest.clearAllMocks();
        fixture = await realpath(await mkdtemp(join(tmpdir(), 'asset-registration-lifecycle-')));
        await mkdir(join(fixture, 'resources'));
        mockConfig.root = fixture;
        mockConfig.libraryRoot = join(fixture, 'library');
        mockConfig.assetDBList = [{ name: 'assets', target: join(fixture, 'assets'), readonly: false, visible: true }];
        mockDB.ready = false;
        mockDBStart.mockImplementation(async () => { mockDB.ready = true; });
        mockDBStop.mockImplementation(async () => { mockDB.ready = false; });
        mockDBInit.mockResolvedValue(undefined);
        mockManagerInit.mockResolvedValue(undefined);
        mockConfigInit.mockResolvedValue(undefined);
        input = { extensionId: 'example.resources', name: 'resources', version: '1.0.0', root: fixture, mount: { path: './resources' } };
        core = require('../index');
    });
    afterEach(async () => { await rm(fixture, { recursive: true, force: true }); });

    it('initializes core config without preparing DBs or discovering another extension set', async () => {
        await core.initAssetDB({ discovery: 'external' });
        expect(mockConfigInit).toHaveBeenCalledWith({ discovery: 'external' });
        expect(mockManagerInit).not.toHaveBeenCalled();
        expect(mockDBInit).not.toHaveBeenCalled();
        expect(mockDBStart).not.toHaveBeenCalled();
    });

    it('consumes all registered mounts and handlers before manager preparation and first import', async () => {
        await writeFile(join(fixture, 'handler.cjs'), 'throw Error("must remain lazy");');
        input.handlers = [{ name: 'custom', extensions: ['.custom'], entry: './handler.cjs', factory: 'create' }];
        await core.initAssetDB({ discovery: 'external' });
        await core.registerAssetExtension(input);
        expect(mockConfig.assetDBList).toHaveLength(1);
        mockDBInit.mockImplementation(async () => {
            expect(mockConfig.assetDBList.map(item => item.name)).toEqual(['assets', 'resources']);
        });
        mockDBStart.mockImplementation(async () => {
            expect(mockRegisterHandler.mock.calls[0][0]).toBe('example.resources');
            expect(mockRegisterHandler.mock.calls[0][1][0].name).toBe('custom');
            mockDB.ready = true;
        });
        await core.startAssetDB();
        await core.startAssetDB();
        expect(mockDBInit).toHaveBeenCalledTimes(1);
        expect(mockDBStart).toHaveBeenCalledTimes(1);
        await expect(core.registerAssetExtension(input)).rejects.toThrow('frozen');
    });

    it('rejects malformed cache preferences and requires reload when startup options change', async () => {
        await expect(core.initAssetDB({ discovery: 'external', restoreAssetDBFromCache: 'true' as unknown as boolean })).rejects.toThrow('boolean');
        const options = { discovery: 'external' as const, restoreAssetDBFromCache: false };
        await core.initAssetDB(options);
        expect(mockConfigInit).toHaveBeenCalledWith(options);
        await core.initAssetDB({ ...options });
        await expect(core.initAssetDB({ ...options, restoreAssetDBFromCache: true })).rejects.toThrow('cannot change');
        await expect(core.initAssetDB({ discovery: 'external' })).rejects.toThrow('cannot change');
    });

    it('waits for queued registrations and shares a concurrent start', async () => {
        await core.initAssetDB({ discovery: 'external' });
        const registration = core.registerAssetExtension(input);
        const first = core.startAssetDB();
        const second = core.startAssetDB();
        expect(first).toBe(second);
        await Promise.all([registration, first, second]);
        expect(mockConfig.assetDBList).toHaveLength(2);
        expect(mockDBStart).toHaveBeenCalledTimes(1);
    });

    it('starts an explicitly empty collection', async () => {
        await core.initAssetDB({ discovery: 'external' });
        await core.startAssetDB();
        expect(mockConfig.assetDBList.map(item => item.name)).toEqual(['assets']);
        expect(mockDBStart).toHaveBeenCalledTimes(1);
    });

    it('blocks startup after rejected registration, without invoking a factory or init hook', async () => {
        await core.initAssetDB({ discovery: 'external' });
        await core.registerAssetExtension(input);
        await expect(core.registerAssetExtension({ ...input, extensionId: 'other.resources' })).rejects.toThrow('conflicts');
        await expect(core.startAssetDB()).rejects.toThrow('conflicts');
        expect(mockDBInit).not.toHaveBeenCalled();
        expect(mockDBStart).not.toHaveBeenCalled();
        expect(mockConfig.assetDBList).toHaveLength(1);
    });

    it('runs init hooks around deferred preparation, never while registering', async () => {
        const log = join(fixture, 'hooks.log');
        await writeFile(join(fixture, 'hooks.cjs'), `const fs = require('fs'); exports.before = context => fs.appendFileSync(${JSON.stringify(log)}, context.phase + '\\n'); exports.after = exports.before;`);
        input.hooks = { beforeInit: { entry: './hooks.cjs', export: 'before' }, afterInit: { entry: './hooks.cjs', export: 'after' } };
        await core.initAssetDB({ discovery: 'external' });
        await core.registerAssetExtension(input);
        mockDBInit.mockImplementation(async () => { expect(await readFile(log, 'utf8')).toBe('beforeInit\n'); });
        await core.startAssetDB();
        expect(await readFile(log, 'utf8')).toBe('beforeInit\nafterInit\n');
    });

    it('logs a plugin callback failure and continues initialization like Creator', async () => {
        const report = jest.spyOn(console, 'error').mockImplementation(() => {});
        await writeFile(join(fixture, 'hooks.cjs'), 'exports.fail = () => { throw Error("hook failure"); };');
        input.hooks = { afterInit: { entry: './hooks.cjs', export: 'fail' } };
        await core.initAssetDB({ discovery: 'external' });
        await core.registerAssetExtension(input);
        await expect(core.startAssetDB()).resolves.toBeUndefined();
        await core.startAssetDB();
        expect(report.mock.calls[0][0].message).toContain('afterInit');
        expect(mockDBStart).toHaveBeenCalledTimes(1);
        expect(mockDBInit).toHaveBeenCalledTimes(1);
        expect(mockDBStop).not.toHaveBeenCalled();
        report.mockRestore();
    });

    it('preserves default init/start and prevents mixing discovery modes', async () => {
        await core.initAssetDB();
        expect(mockConfigInit).toHaveBeenCalledWith(undefined);
        expect(mockDBInit).toHaveBeenCalledTimes(1);
        await expect(core.registerAssetExtension(input)).rejects.toThrow('external discovery');
        await expect(core.initAssetDB({ discovery: 'external' })).rejects.toThrow('cannot change');
        await core.startAssetDB();
        expect(mockDBStart).toHaveBeenCalledTimes(1);
    });

    it.each(['script', 'config', 'manager'])('retries standalone initialization after a transient %s failure', async stage => {
        const { scriptConfig } = require('../../scripting/shared/query-shared-settings');
        const target = stage === 'script' ? scriptConfig.init : stage === 'config' ? mockConfigInit : mockDBInit;
        const failure = new Error(`transient ${stage} failure`);
        target.mockRejectedValueOnce(failure).mockResolvedValue(undefined);
        const first = core.initAssetDB();
        expect(core.initAssetDB()).toBe(first);
        await expect(first).rejects.toBe(failure);
        await expect(core.startAssetDB()).rejects.toBe(failure);
        expect(mockDBStart).not.toHaveBeenCalled();
        await core.initAssetDB();
        await core.startAssetDB();
        expect(target).toHaveBeenCalledTimes(2);
        expect(mockDBStart).toHaveBeenCalledTimes(1);
    });

    it('retains a failed external initialization instead of retrying a partial session', async () => {
        const failure = new Error('external initialization failed');
        mockConfigInit.mockRejectedValueOnce(failure);
        const first = core.initAssetDB({ discovery: 'external' });
        await expect(first).rejects.toBe(failure);
        expect(core.initAssetDB({ discovery: 'external' })).toBe(first);
        await expect(core.startAssetDB()).rejects.toBe(failure);
        expect(mockConfigInit).toHaveBeenCalledTimes(1);
        expect(mockDBStart).not.toHaveBeenCalled();
    });
});
