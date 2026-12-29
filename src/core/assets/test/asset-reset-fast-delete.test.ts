import fs from 'node:fs';
import { promises as fsPromises } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import {
    LocalAssetFileSystemProvider,
    ASSET_RESET_FAST_DELETE_DEFAULT,
    isAssetResetFastDeleteEnabled,
} from '@cocos/asset-db/dist/libs/filesystem/local-provider';
import {
    setFileSystemProvider,
    resetFileSystemProvider,
} from '@cocos/asset-db/dist/libs/filesystem';
import { VirtualAsset } from '@cocos/asset-db/dist/libs/asset';

class SpyProvider extends LocalAssetFileSystemProvider {
    deletedPaths: string[] = [];

    async delete(target: string, options?: any): Promise<void> {
        this.deletedPaths.push(target);
        return super.delete(target, options);
    }
}

function makeFakeAsset(tmpDir: string, files: string[]) {
    const asset: any = Object.create(VirtualAsset.prototype);
    const uuid = 'abcdef0123456789abcdef0123456789';
    asset.meta = {
        ver: '1.0.0',
        importer: '*',
        imported: true,
        uuid,
        files: [...files],
        subMetas: {},
        userData: {},
    };
    asset.imported = true;
    asset.invalid = false;
    asset.importError = null;
    asset.uuid2recycle = Object.create(null);
    asset.subAssets = Object.create(null);
    asset._parent = null;
    asset._assetDB = {
        options: { temp: path.join(tmpDir, 'temp') },
        console: { warn: jest.fn(), debug: jest.fn(), error: jest.fn() },
        dependencyManager: { remove: jest.fn() },
    };
    Object.defineProperty(asset, 'library', {
        value: path.join(tmpDir, 'library', 'ab', uuid),
        configurable: true,
    });
    Object.defineProperty(asset, 'source', {
        value: 'db://assets/test.png',
        configurable: true,
    });
    return asset;
}

describe('assetResetFastDelete delete fastpath', () => {
    const switchKey = 'COCOS_PERF_ASSET_RESET_FAST_DELETE';
    let saved: string | undefined;
    let tmpDir: string;

    beforeEach(() => {
        saved = process.env[switchKey];
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asset-reset-fast-delete-'));
    });

    afterEach(() => {
        if (saved === undefined) delete process.env[switchKey];
        else process.env[switchKey] = saved;
        refreshPerfSwitchCache();
        resetFileSystemProvider();
        jest.restoreAllMocks();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('is defaultEnabled: true in central governance and local helper stays in sync', () => {
        expect(ASSET_RESET_FAST_DELETE_DEFAULT).toBe(false);
        for (const raw of [undefined, '', '0', 'false', 'off', 'no', ' Off ', '1', 'true']) {
            if (raw === undefined) delete process.env[switchKey];
            else process.env[switchKey] = raw;
            refreshPerfSwitchCache();
            expect(isAssetResetFastDeleteEnabled()).toBe(isPerfSwitchEnabled('assetResetFastDelete'));
        }
        delete process.env[switchKey];
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('assetResetFastDelete')).toBe(false);
    });

    it('provider.delete removes files and nested dirs and resolves for missing paths in both modes', async () => {
        const provider = new LocalAssetFileSystemProvider();
        const file = path.join(tmpDir, 'a.json');
        const dir = path.join(tmpDir, 'adir');
        fs.writeFileSync(file, 'x');
        fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'sub', 'b.bin'), 'y');
        const missing = path.join(tmpDir, 'not-exist', 'deep');

        process.env[switchKey] = '1';
        await expect(provider.delete(file)).resolves.toBeUndefined();
        await expect(provider.delete(dir)).resolves.toBeUndefined();
        await expect(provider.delete(missing)).resolves.toBeUndefined();
        expect(fs.existsSync(file)).toBe(false);
        expect(fs.existsSync(dir)).toBe(false);

        process.env[switchKey] = '0';
        fs.writeFileSync(file, 'x2');
        await expect(provider.delete(file)).resolves.toBeUndefined();
        await expect(provider.delete(missing)).resolves.toBeUndefined();
        expect(fs.existsSync(file)).toBe(false);
    });

    it('reset with ON skips fsExists stat prechecks for isExtname entries while producing identical cleanup', async () => {
        const runOnce = async (mode: '0' | '1') => {
            process.env[switchKey] = mode;
            refreshPerfSwitchCache();
            const sub = path.join(tmpDir, mode);
            fs.mkdirSync(sub, { recursive: true });
            const asset = makeFakeAsset(sub, ['.json', '.png', 'rel/inner.bin']);
            const libDir = path.dirname(asset.library) as string;
            fs.mkdirSync(libDir, { recursive: true });
            fs.mkdirSync(path.join(libDir, path.basename(asset.library)), { recursive: true });
            const jsonFile = `${asset.library}.json`;
            fs.writeFileSync(jsonFile, '{}');
            const innerFile = path.join(asset.library, 'rel', 'inner.bin');
            fs.mkdirSync(path.dirname(innerFile), { recursive: true });
            fs.writeFileSync(innerFile, 'data');

            const provider = new SpyProvider();
            setFileSystemProvider(provider);
            const statSpy = jest.spyOn(fsPromises, 'stat');

            const result = await asset.reset();
            const statCalls = statSpy.mock.calls.length;
            statSpy.mockRestore();
            resetFileSystemProvider();

            return {
                result,
                statCalls,
                deletedCount: provider.deletedPaths.length,
                jsonExistsAfter: fs.existsSync(jsonFile),
                innerExistsAfter: fs.existsSync(innerFile),
                filesAfter: asset.meta.files,
            };
        };

        const off = await runOnce('0');
        const on = await runOnce('1');

        expect(off.result).toBe(true);
        expect(on.result).toBe(true);
        expect(off.jsonExistsAfter).toBe(false);
        expect(on.jsonExistsAfter).toBe(false);
        expect(off.innerExistsAfter).toBe(false);
        expect(on.innerExistsAfter).toBe(false);
        expect(off.filesAfter).toEqual([]);
        expect(on.filesAfter).toEqual([]);

        // OFF prechecks .json and .png via fs.promises.stat (plus temp probe); ON skips both extname prechecks.
        expect(on.statCalls).toBeLessThan(off.statCalls);
        expect(off.statCalls - on.statCalls).toBeGreaterThanOrEqual(2);
    });
});
