const fs = require('fs');
const { join, basename, dirname } = require('path');
const { tmpdir } = require('os');
const { assetDBManager: manager } = require('..');
const handlers = require('../manager/asset-handler').default;
const query = require('../manager/query').default;
const scripting = require('../../scripting').default;
const { AssetRegistrationRegistry } = require('../registration');
const { setAssetExtensionRegistry } = require('../extension-runtime');

const temp = fs.realpathSync(tmpdir());
let root;

function addDB(name) {
    const target = join(root, name);
    fs.mkdirSync(target);
    manager.assetDBInfo[name] = {
        name, target, library: join(root, 'library'), temp: join(root, 'temp'),
        state: 'none', readonly: name === 'internal',
    };
}

beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(join(temp, 'asset-startup-priority-')));
    manager.assetDBMap = {};
    manager.assetDBInfo = {};
    manager.ready = false;
    manager.constructor.useCache = false;
    jest.spyOn(scripting, 'updateDatabases').mockResolvedValue(undefined);
    jest.spyOn(query, 'queryAssetInfos').mockReturnValue([]);
    jest.spyOn(handlers, 'startAutoGenEffectBin').mockImplementation(() => {});
    jest.spyOn(handlers, 'compileEffect').mockImplementation(() => {});
    jest.spyOn(console, 'debug').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(async () => {
    setAssetExtensionRegistry(undefined);
    await manager.stop();
    jest.restoreAllMocks();
    for (const map of [handlers.name2handler, handlers.name2importer]) {
        for (const key of Object.keys(map)) {
            if (key.startsWith('startup-priority-')) delete map[key];
        }
    }
    expect(dirname(root)).toBe(temp);
    expect(basename(root)).toMatch(/^asset-startup-priority-/);
    fs.rmSync(root, { recursive: true, force: true });
});

test.each([
    ['standalone', 'internal', 'assets'], ['standalone', 'assets', 'legacy'],
    ['external', 'internal', 'assets'], ['external', 'assets', 'legacy'],
])(
    '%s: %s retains its UUID when a script in %s has a conflicting UUID', async (mode, high, low) => {
        if (mode === 'external') {
            const registry = new AssetRegistrationRegistry(root, join(root, 'library'), [], []);
            await registry.freeze();
            setAssetExtensionRegistry(registry);
        }
        addDB(high);
        addDB(low);
        const first = join(root, high, 'first.json');
        const second = join(root, low, 'second.ts');
        const uuid = '09dc932d-1ea6-41e2-8676-8d485033768c';
        for (const file of [first, second]) {
            fs.writeFileSync(file, '{}');
            fs.writeFileSync(file + '.meta', JSON.stringify({
                ver: '1.0.0', uuid, importer: 'startup-priority-probe', imported: false,
                userData: {}, files: [], subMetas: {},
            }));
        }
        // Exercise real DB scan, collision handling and meta writes without engine importers.
        handlers.add({ name: 'startup-priority-probe', importer: {
            version: '1.0.0', import: async () => true,
        } }, ['.json', '.ts']);
        jest.spyOn(handlers, 'findImporter').mockImplementation(async () => handlers.name2importer['startup-priority-probe']);
        await manager.start();
        const read = path => JSON.parse(fs.readFileSync(path + '.meta', 'utf8')).uuid;
        expect(read(first)).toBe(uuid);
        expect(read(second)).not.toBe(uuid);
    }
);

test('a database startup failure does not scan or import later databases', async () => {
    addDB('internal');
    addDB('assets');
    const path = join(root, 'assets', 'later.probe');
    fs.writeFileSync(path, 'skip');
    const imports = [];
    handlers.add({ name: 'startup-priority-cancel', importer: {
        import: async asset => { imports.push(asset.url); return true; },
    } }, ['.probe']);
    jest.spyOn(handlers, 'findImporter').mockImplementation(async () => handlers.name2importer['startup-priority-cancel']);
    manager.once('db-created', db => {
        const start = db.start.bind(db);
        db.start = async options => { await start(options); throw new Error('first DB failure'); };
    });
    await expect(manager.start()).rejects.toThrow('first DB failure');
    expect(imports).toEqual([]);
    expect(fs.existsSync(path + '.meta')).toBe(false);
});
