const fs = require('fs');
const { join, basename, dirname } = require('path');
const { tmpdir } = require('os');
const core = require('..');
const { assetDBManager: dbs, assetManager } = core;
const Assets = require('../../../lib/assets/assets');
const handlers = require('../manager/asset-handler').default;
const operations = require('../manager/operation').default;
const query = require('../manager/query').default;
const scripting = require('../../scripting').default;
const temp = fs.realpathSync(tmpdir());
let root;

function addDB(name) {
    const target = join(root, name);
    fs.mkdirSync(target);
    dbs.assetDBInfo[name] = {
        name, target, library: join(root, 'library'), temp: join(root, 'temp'),
        state: 'none', readonly: name === 'internal',
    };
}

async function register(name, body, factory = 'create') {
    const { AssetRegistrationRegistry } = require('../registration');
    const registry = new AssetRegistrationRegistry(root, join(root, 'library'), [], []);
    fs.writeFileSync(join(root, name + '.cjs'), body);
    await registry.register({
        extensionId: 'review.' + name, name, version: '1.0.0', root,
        handlers: [{ name, extensions: ['.' + name], entry: './' + name + '.cjs', factory }],
    });
    await registry.freeze();
    require('../extension-runtime').setAssetExtensionRegistry(registry);
    for (const item of registry.handlers) handlers.register(item.extensionId, item.handlers, false);
}

beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(join(temp, 'review-1113-')));
    dbs.assetDBMap = {};
    dbs.assetDBInfo = {};
    dbs.ready = false;
    dbs.constructor.useCache = false;
    jest.spyOn(scripting, 'updateDatabases').mockResolvedValue(undefined);
    jest.spyOn(query, 'queryAssetInfos').mockReturnValue([]);
    jest.spyOn(handlers, 'startAutoGenEffectBin').mockImplementation(() => {});
    jest.spyOn(handlers, 'compileEffect').mockImplementation(() => {});
    jest.spyOn(console, 'debug').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(async () => {
    require('../extension-runtime').setAssetExtensionRegistry(undefined);
    await dbs.stop();
    jest.restoreAllMocks();
    for (const map of [handlers.name2handler, handlers.name2importer, handlers.name2registerInfo,
        handlers.extname2registerInfo]) {
        for (const key of Object.keys(map)) {
            if (/^\.?review-/.test(key)) delete map[key];
        }
    }
    expect(dirname(root)).toBe(temp);
    expect(basename(root)).toMatch(/^review-1113-/);
    fs.rmSync(root, { recursive: true, force: true });
});

test('two different paths queued during a full refresh stay distinct', async () => {
    dbs.ready = true;
    let release;
    const wait = new Promise(resolve => { release = resolve; });
    dbs.assetDBMap.assets = { options: { target: root }, refresh: () => wait, stop: async () => {} };
    jest.spyOn(query, 'queryAsset').mockReturnValue(null);
    const refresh = jest.spyOn(operations, '_refreshAsset').mockImplementation(
        async target => target.endsWith('A') ? 1 : 2);
    const full = dbs.refresh();
    const a = Assets.refresh('db://assets/A');
    const b = Assets.refresh('db://assets/B');
    release();
    await full;
    const results = await Promise.all([a, b]);
    expect({ calls: refresh.mock.calls, results }).toEqual({
        calls: [['db://assets/A'], ['db://assets/B']], results: [1, 2],
    });
});

test('standalone init can retry after transient script configuration failure', async () => {
    const { scriptConfig } = require('../../scripting/shared/query-shared-settings');
    const config = require('../asset-config').default;
    const init = jest.spyOn(scriptConfig, 'init').mockRejectedValueOnce(Error('transient')).mockResolvedValue(undefined);
    jest.spyOn(config, 'init').mockResolvedValue(undefined);
    jest.spyOn(assetManager, 'init').mockResolvedValue(undefined);
    jest.spyOn(dbs, 'init').mockResolvedValue(undefined);
    await expect(core.initAssetDB()).rejects.toThrow('transient');
    await expect(core.initAssetDB()).resolves.toBeUndefined();
    expect(init).toHaveBeenCalledTimes(2);
});

test('a stale session rejects writes before copying or saving', async () => {
    addDB('assets');
    const source = join(root, 'external.txt');
    const path = join(root, 'assets', 'original.review-live');
    fs.writeFileSync(source, 'NEW');
    fs.writeFileSync(path, 'OLD');
    await register('review-live',
        "exports.create = () => ({name:'review-live', importer:{version:'1.0.0', import:async()=>true}})");
    await dbs.start();
    expect(dbs.assetDBMap.assets.path2asset.get(path).imported).toBe(true);
    Assets.invalidateRegistrations('changed');
    const result = await Assets.importAsset(source, path, { overwrite: true }).then(
        list => 'resolved ' + list.length, () => 'rejected');
    const afterCopy = fs.readFileSync(path, 'utf8');
    const save = await Assets.saveAsset(path, 'saved').then(() => 'resolved', () => 'rejected');
    const afterSave = fs.readFileSync(path, 'utf8');
    expect({ result, afterCopy, save, afterSave }).toEqual({
        result: 'rejected', afterCopy: 'OLD', save: 'rejected', afterSave: 'OLD',
    });
});

test.each([
    ['missing export', 'exports.unrelated = 1;', 'missing'],
    ['factory exception', 'exports.create = () => { throw Error("factory failed"); };', 'create'],
    ['invalid handler', "exports.create = () => ({name:'review-broken'});", 'create'],
])('a %s completes the failed asset and releases the reimport lock', async (_kind, body, factory) => {
    addDB('assets');
    const path = join(root, 'assets', 'bad.review-broken');
    fs.writeFileSync(path, 'bad');
    fs.writeFileSync(path + '.meta', JSON.stringify({
        ver: '1.0.0', uuid: '09dc932d-1ea6-41e2-8676-8d485033768c',
        importer: 'review-broken', imported: false, userData: {}, files: [], subMetas: {},
    }));
    await register('review-broken', body, factory);
    await dbs.start();
    const db = dbs.assetDBMap.assets;
    const asset = db.path2asset.get(path);
    const before = { init: asset.init, invalid: asset.invalid, error: !!asset.importError };
    const originalImporter = asset.meta.importer;
    expect(originalImporter).toBe('review-broken');
    const originalError = asset.importError;
    await expect(Assets.reimportAsset(path)).rejects.toThrow(`review-broken.cjs#${factory}`);
    const locked = db._lock;
    const next = db.refresh(db.options.target, { ignoreSelf: true });
    await Promise.race([next, new Promise(resolve => setTimeout(resolve, 250))]);
    const waiters = db._waitLockHandler.length;
    // Release the deliberately triggered stuck lock only in this isolated test DB.
    if (locked && waiters) db.unlock();
    await next;
    expect({ before, locked, waiters }).toEqual({
        before: { init: true, invalid: true, error: true }, locked: false, waiters: 0,
    });
    expect(asset.meta.importer).toBe(originalImporter);
    expect(asset.importError).toBe(originalError);
    await expect(asset.waitInit()).resolves.toBeUndefined();
});

test('an unused importer with a missing export must not break the create menu', async () => {
    addDB('assets');
    await register('review-unused', 'exports.unrelated = 1;', 'missing');
    const previousTemplateRoot = handlers.constructor.createTemplateRoot;
    handlers.constructor.createTemplateRoot = join(root, 'templates');
    handlers.add({ name: 'review-healthy', importer: { import: async () => true }, createInfo: {
        generateMenuInfo: async () => [{ label: 'Healthy', fullFileName: 'new.healthy' }],
    } }, ['.healthy']);
    await dbs.start();
    try {
        await expect(Assets.queryCreateMap()).resolves.toEqual(expect.arrayContaining([
            expect.objectContaining({ label: 'Healthy', fullFileName: 'new.healthy' }),
        ]));
        expect(console.error).toHaveBeenCalledWith(
            expect.stringContaining('review-unused'), expect.any(Error));
    } finally {
        handlers.constructor.createTemplateRoot = previousTemplateRoot;
    }
});

test.each(['copy', 'refresh'])('a queued %s rechecks invalidation before executing', async operation => {
    addDB('assets');
    const path = join(root, 'assets', 'original.review-live');
    const target = join(root, 'assets', 'copy.review-live');
    fs.writeFileSync(path, 'OLD');
    await register('review-live',
        "exports.create = () => ({name:'review-live', importer:{version:'1.0.0', import:async()=>true}})");
    await dbs.start();
    let release;
    const blocker = new Promise(resolve => { release = resolve; });
    jest.spyOn(dbs.assetDBMap.assets, 'refresh').mockReturnValueOnce(blocker);
    const full = dbs.refresh();
    const fullRejected = expect(full).rejects.toThrow('Reload the project');
    const pending = operation === 'copy' ? Assets.copyAsset(path, target) : Assets.refresh(path);
    const rejected = expect(pending).rejects.toThrow('Reload the project');
    expect(dbs.waitingTaskQueue).toHaveLength(1);
    const refresh = jest.spyOn(operations, '_refreshAsset');
    Assets.invalidateRegistrations('changed while queued');
    release(0);
    await fullRejected;
    await rejected;
    expect(refresh).not.toHaveBeenCalled();
    expect(fs.existsSync(target)).toBe(false);
    expect(fs.readFileSync(path, 'utf8')).toBe('OLD');
    await expect(Assets.queryAssetInfo(path)).resolves.toEqual(expect.objectContaining({ file: path }));
});

test('an import waiting for its target rechecks invalidation before copying', async () => {
    addDB('assets');
    const path = join(root, 'assets', 'original.review-live');
    const source = join(root, 'external.txt');
    fs.writeFileSync(path, 'OLD');
    fs.writeFileSync(source, 'NEW');
    await register('review-live',
        "exports.create = () => ({name:'review-live', importer:{version:'1.0.0', import:async()=>true}})");
    await dbs.start();
    let release;
    const blocker = new Promise(resolve => { release = resolve; });
    const previous = operations._queueImportByTargetPath(path, () => blocker);
    const pending = Assets.importAsset(source, path, { overwrite: true });
    const rejected = expect(pending).rejects.toThrow('Reload the project');
    Assets.invalidateRegistrations('changed while target was busy');
    release();
    await previous;
    await rejected;
    expect(fs.readFileSync(path, 'utf8')).toBe('OLD');
});

test.each(['saveAssetMeta', 'updateUserData', 'updateUserDataByPath', 'createAsset',
    'createAssetByType', 'copyAsset', 'reimportAsset', 'moveAsset', 'renameAsset', 'removeAsset'])(
    'a stale session rejects %s without changing source or meta', async operation => {
        addDB('assets');
        const path = join(root, 'assets', 'original.review-live');
        const target = join(root, 'assets', 'target.review-live');
        fs.writeFileSync(path, 'OLD');
        await register('review-live',
            "exports.create = () => ({name:'review-live', importer:{version:'1.0.0', import:async()=>true}})");
        await dbs.start();
        const asset = dbs.assetDBMap.assets.path2asset.get(path);
        const meta = fs.readFileSync(path + '.meta', 'utf8');
        const actions = {
            saveAssetMeta: () => operations.saveAssetMeta(asset.uuid, { userData: { changed: true } }),
            updateUserData: () => operations.updateUserData(path, { changed: true }),
            updateUserDataByPath: () => operations.updateUserDataByPath(path, 'changed', true),
            createAsset: () => operations.createAsset({ target, content: 'NEW' }),
            createAssetByType: () => operations.createAssetByType('text', dirname(path), 'new'),
            copyAsset: () => Assets.copyAsset(path, target),
            reimportAsset: () => Assets.reimportAsset(path),
            moveAsset: () => operations.moveAsset(path, target),
            renameAsset: () => operations.renameAsset(path, 'renamed.review-live'),
            removeAsset: () => operations.removeAsset(path, { useTrash: false }),
        };
        Assets.invalidateRegistrations('changed');
        await expect(actions[operation]()).rejects.toThrow('Reload the project');
        expect(fs.readFileSync(path, 'utf8')).toBe('OLD');
        expect(fs.readFileSync(path + '.meta', 'utf8')).toBe(meta);
        expect(fs.existsSync(target)).toBe(false);
    }
);
