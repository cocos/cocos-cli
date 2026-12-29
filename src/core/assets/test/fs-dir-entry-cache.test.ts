import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as assetdb from '@cocos/asset-db';
import { PERF_SWITCH_DEFINITIONS, isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';

const {
    fsExistsSyncStatPath,
    fsWriteFile,
    fsDelete,
    fsRename,
    fsCopy,
    FS_DIR_ENTRY_CACHE_DEFAULT,
    isFsDirEntryCacheEnabled,
    registerFsDirEntryCacheRoot,
    noteFsDirEntryCacheCreated,
    noteFsDirEntryCacheRemoved,
    getFsDirEntryCacheStats,
    resetFsDirEntryCacheForTest,
} = assetdb as unknown as Record<string, any>;

describe('fsDirEntryCache (F2 bucket Set cache)', () => {
    const ENV_KEY = PERF_SWITCH_DEFINITIONS.fsDirEntryCache.key;
    const origEnvValue = process.env[ENV_KEY];
    let tmpRoot = '';

    beforeEach(() => {
        tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'f2-bucket-test-'));
        resetFsDirEntryCacheForTest();
        process.env[ENV_KEY] = '1';
        refreshPerfSwitchCache();
    });

    afterEach(() => {
        if (origEnvValue === undefined) {
            delete process.env[ENV_KEY];
        } else {
            process.env[ENV_KEY] = origEnvValue;
        }
        resetFsDirEntryCacheForTest();
        refreshPerfSwitchCache();
        try {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        } catch (err) {
            console.warn(`[fs-dir-entry-cache-test] cleanup failed for ${tmpRoot}:`, (err as Error)?.message || String(err));
        }
    });

    it('defaults to false and respects falsy env values', () => {
        expect(PERF_SWITCH_DEFINITIONS.fsDirEntryCache.key).toBe('COCOS_PERF_FS_DIR_ENTRY_CACHE');
        expect(PERF_SWITCH_DEFINITIONS.fsDirEntryCache.defaultEnabled).toBe(false);
        expect(FS_DIR_ENTRY_CACHE_DEFAULT).toBe(false);

        delete process.env[ENV_KEY];
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('fsDirEntryCache')).toBe(false);
        expect(isFsDirEntryCacheEnabled()).toBe(false);

        for (const v of ['0', 'false', 'off', 'no', 'OFF']) {
            process.env[ENV_KEY] = v;
            refreshPerfSwitchCache();
            expect(isFsDirEntryCacheEnabled()).toBe(false);
            expect(isPerfSwitchEnabled('fsDirEntryCache')).toBe(false);
        }
        process.env[ENV_KEY] = '1';
        refreshPerfSwitchCache();
        expect(isFsDirEntryCacheEnabled()).toBe(true);
        expect(isPerfSwitchEnabled('fsDirEntryCache')).toBe(true);
    });

    it('serves positive and negative direct bucket entries from one readdir and maintains writes/renames/deletes/copies', async () => {
        const libRoot = path.join(tmpRoot, 'library');
        const bucketDir = path.join(libRoot, 'ab');
        fs.mkdirSync(bucketDir, { recursive: true });
        const hitFile = path.join(bucketDir, 'hit.json');
        const missFile = path.join(bucketDir, 'miss.json');
        fs.writeFileSync(hitFile, '{"ok":1}');

        registerFsDirEntryCacheRoot(libRoot);
        expect(fsExistsSyncStatPath(hitFile)).toBe(true);
        expect(fsExistsSyncStatPath(missFile)).toBe(false);
        expect(fsExistsSyncStatPath(hitFile)).toBe(true);
        expect(fsExistsSyncStatPath(missFile)).toBe(false);

        let st = getFsDirEntryCacheStats();
        expect(st.lookups).toBe(4);
        expect(st.cacheServed).toBe(4);
        expect(st.readdirCalls).toBe(1);

        await fsWriteFile(missFile, 'data');
        expect(fsExistsSyncStatPath(missFile)).toBe(true);
        await fsRename(missFile, path.join(bucketDir, 'renamed.json'));
        const renamed = path.join(bucketDir, 'renamed.json');
        expect(fsExistsSyncStatPath(missFile)).toBe(false);
        expect(fsExistsSyncStatPath(renamed)).toBe(true);

        const copied = path.join(bucketDir, 'copied.json');
        await fsCopy(hitFile, copied);
        expect(fsExistsSyncStatPath(copied)).toBe(true);

        await fsDelete(renamed);
        expect(fsExistsSyncStatPath(renamed)).toBe(false);
        await fsDelete(copied);
        expect(fsExistsSyncStatPath(copied)).toBe(false);

        st = getFsDirEntryCacheStats();
        expect(st.readdirCalls).toBe(1);
        expect(st.cacheServed).toBe(st.lookups);
    });

    it('updates ancestor bucket sets when creating entries inside a previously non-existent bucket or dir', async () => {
        const libRoot = path.join(tmpRoot, 'library');
        fs.mkdirSync(libRoot, { recursive: true });
        registerFsDirEntryCacheRoot(libRoot);

        const child = path.join(libRoot, 'cd', 'file.txt');
        expect(fsExistsSyncStatPath(child)).toBe(false);
        expect(fsExistsSyncStatPath(path.join(libRoot, 'cd'))).toBe(false);

        await fsWriteFile(child, 'x');
        expect(fsExistsSyncStatPath(path.join(libRoot, 'cd'))).toBe(true);
        expect(fsExistsSyncStatPath(child)).toBe(true);
        const st = getFsDirEntryCacheStats();
        expect(st.cacheServed).toBe(st.lookups);
    });

    it('never serves cache for dot-files, non-hex buckets, or deeper paths inside bucket entries', async () => {
        const libRoot = path.join(tmpRoot, 'library');
        const deepDir = path.join(libRoot, 'ab', 'uuid-dir');
        fs.mkdirSync(deepDir, { recursive: true });
        const deepFile = path.join(deepDir, 'inside.png');
        fs.writeFileSync(deepFile, 'abc');
        const dotFile = path.join(libRoot, '.assets');
        fs.writeFileSync(dotFile, '{}');
        registerFsDirEntryCacheRoot(libRoot);

        expect(fsExistsSyncStatPath(dotFile)).toBe(true);
        expect(fsExistsSyncStatPath(deepFile)).toBe(true);
        expect(fsExistsSyncStatPath(path.join(libRoot, 'nonhex', 'x.json'))).toBe(false);
        expect(fsExistsSyncStatPath(path.join(libRoot, 'ab'))).toBe(true);

        const st = getFsDirEntryCacheStats();
        expect(st.cacheServed).toBe(0);
        expect(st.syscallFallback).toBe(4);
    });

    it('keeps cache exact when native ensureDir writes asset.temp with explicit note hooks and across repeated resets', async () => {
        const libRoot = path.join(tmpRoot, 'library');
        const tempRoot = path.join(tmpRoot, 'temp');
        const targetDir = path.join(tmpRoot, 'assets');
        fs.mkdirSync(targetDir, { recursive: true });
        registerFsDirEntryCacheRoot(libRoot);
        registerFsDirEntryCacheRoot(tempRoot);

        const sourceFile = path.join(targetDir, 'model.fbx');
        fs.writeFileSync(sourceFile, 'fbx');
        const metaJson = {
            ver: '1.0.0', importer: 'fbx', imported: true, uuid: 'ab111111-2222-3333-4444-555555555555',
            files: [], subMetas: {}, userData: {},
        };
        const AssetCtor = (assetdb as any).Asset;
        const dbStub = {
            options: { name: 't', library: libRoot, temp: tempRoot, target: targetDir, level: 1 },
            dataManager: { get: () => 0, empty: () => {}, remove: () => {} },
            dependencyManager: { remove: () => {} },
            metaManager: { remove: async () => {}, write: async () => {} },
            uuid2asset: new Map(),
            path2asset: new Map(),
            console: { warn: () => {} },
            emit: () => {},
        };
        const asset = new AssetCtor(sourceFile, { ...metaJson }, dbStub);
        const tempDir = asset.temp as string;

        expect(fsExistsSyncStatPath(tempDir)).toBe(false);
        fs.mkdirSync(tempDir, { recursive: true });
        fs.writeFileSync(path.join(tempDir, 'mipmap_0.png'), 'img');
        noteFsDirEntryCacheCreated(tempDir);
        expect(fsExistsSyncStatPath(tempDir)).toBe(true);
        expect(fsExistsSyncStatPath(path.join(tempDir, 'mipmap_0.png'))).toBe(true);

        await asset.reset();
        expect(fs.existsSync(tempDir)).toBe(false);
        expect(fsExistsSyncStatPath(tempDir)).toBe(false);

        fs.mkdirSync(tempDir, { recursive: true });
        noteFsDirEntryCacheCreated(tempDir);
        expect(fsExistsSyncStatPath(tempDir)).toBe(true);
        await asset.reset();
        expect(fs.existsSync(tempDir)).toBe(false);
        expect(fsExistsSyncStatPath(tempDir)).toBe(false);

        fs.rmSync(tempDir, { recursive: true, force: true });
        noteFsDirEntryCacheRemoved(tempDir);
    });

    it('OFF (=0) bypasses cache entirely and matches real filesystem state', () => {
        process.env[ENV_KEY] = '0';
        refreshPerfSwitchCache();
        const libRoot = path.join(tmpRoot, 'library');
        const file = path.join(libRoot, 'ab', 'f.json');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        registerFsDirEntryCacheRoot(libRoot);

        expect(fsExistsSyncStatPath(file)).toBe(false);
        fs.writeFileSync(file, '1');
        expect(fsExistsSyncStatPath(file)).toBe(true);
        expect(getFsDirEntryCacheStats().cacheServed).toBe(0);
    });
});
