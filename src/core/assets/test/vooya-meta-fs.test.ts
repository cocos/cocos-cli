import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as assetdb from '@cocos/asset-db';
import { PERF_SWITCH_DEFINITIONS, refreshPerfSwitchCache } from '../../base/perf-switches';
import { buildLazyUuidSourceIndex } from '../distributed/lazy-uuid-index';

const {
    VOOYA_META_FS_DEFAULT,
    isVooyaMetaFsEnabled,
    getVooyaNative,
    readVooyaMetaUtf8WithFallback,
    listMetaFilesFastGlob,
    listMetaFilesVooya,
} = assetdb as unknown as Record<string, any>;

describe('vooyaMetaFs batch .meta optimization (Wave 119)', () => {
    const ENV_KEY = PERF_SWITCH_DEFINITIONS.vooyaMetaFs.key;
    const origVal = process.env[ENV_KEY];
    let tmpRoot = '';

    beforeEach(() => {
        tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'w119-vooya-test-'));
        delete process.env[ENV_KEY];
        refreshPerfSwitchCache();
    });

    afterEach(() => {
        if (origVal === undefined) {
            delete process.env[ENV_KEY];
        } else {
            process.env[ENV_KEY] = origVal;
        }
        refreshPerfSwitchCache();
        try {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        } catch (err) {
            console.warn(`[vooya-meta-fs-test] cleanup failed for ${tmpRoot}:`, (err as Error)?.message || String(err));
        }
    });

    function writeFixtureMeta(relPath: string, uuid: string, withCrlf = false, extra = '测试文本'): string {
        const full = path.join(tmpRoot, relPath);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        const body = JSON.stringify({ uuid, ver: '1.0.0', importer: 'json', note: extra }, null, 2) + '\n';
        const text = withCrlf ? body.replace(/\n/g, '\r\n') : body;
        fs.writeFileSync(full, text, 'utf8');
        return full;
    }

    it('switch defaults to true after Wave 119 default-on commit and falsy env values disable it', () => {
        expect(PERF_SWITCH_DEFINITIONS.vooyaMetaFs.key).toBe('COCOS_PERF_VOOYA_META_FS');
        expect(PERF_SWITCH_DEFINITIONS.vooyaMetaFs.defaultEnabled).toBe(true);
        expect(VOOYA_META_FS_DEFAULT).toBe(true);

        for (const v of ['0', 'false', 'off', 'no', 'NO']) {
            process.env[ENV_KEY] = v;
            expect(isVooyaMetaFsEnabled()).toBe(false);
        }
        for (const v of ['1', 'true', 'yes']) {
            process.env[ENV_KEY] = v;
            expect(isVooyaMetaFsEnabled()).toBe(true);
        }
    });

    it('loads vendored native binding and readFile utf8 matches Node byte-for-byte, with ENOENT code normalized on miss', async () => {
        const native = getVooyaNative();
        if (process.platform === 'win32' && process.arch === 'x64') {
            expect(native).not.toBeNull();
        }

        const paths: string[] = [];
        for (let i = 0; i < 40; i++) {
            paths.push(writeFixtureMeta(`dir${i % 5}/item_${i}.meta`, `uuid-${i}-${i.toString(16).padStart(4, '0')}-1234-5678-123456789012`, i % 2 === 1, `中文-${i}`));
        }
        for (const p of paths) {
            const nodeStr = await fs.promises.readFile(p, 'utf8');
            const vStr = await readVooyaMetaUtf8WithFallback(p);
            expect(vStr).toBe(nodeStr);
        }

        const missing = path.join(tmpRoot, 'not-exists-xyz.meta');
        await expect(readVooyaMetaUtf8WithFallback(missing)).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(fs.promises.readFile(missing, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('listMetaFilesVooya and listMetaFilesFastGlob match exactly on dot/node_modules/non-meta tree', async () => {
        writeFixtureMeta('a.meta', 'u-1');
        writeFixtureMeta('sub/deep/b.meta', 'u-2');
        writeFixtureMeta('.hidden/c.meta', 'u-hidden-dir');
        writeFixtureMeta('sub/.dot.meta', 'u-dot-file');
        writeFixtureMeta('node_modules/pkg/d.meta', 'u-nm-root');
        writeFixtureMeta('sub/node_modules/pkg/e.meta', 'u-nm-sub');
        const plain = path.join(tmpRoot, 'sub', 'plain.txt');
        fs.writeFileSync(plain, 'not meta');

        const fgList = await listMetaFilesFastGlob(tmpRoot);
        const vList = await listMetaFilesVooya(tmpRoot);
        expect([...new Set(fgList)].sort()).toEqual([...new Set(vList)].sort());
        // Verify hidden & node_modules excluded in both
        expect(fgList.some((p: string) => p.includes('.hidden') || p.includes('node_modules'))).toBe(false);
        expect(vList.some((p: string) => p.includes('.hidden') || p.includes('node_modules'))).toBe(false);
        expect(fgList.length).toBe(2);
        expect(vList.length).toBe(2);
    });

    it('MetaManager.prefetch and buildLazyUuidSourceIndex produce identical results with switch OFF and ON', async () => {
        const target = path.join(tmpRoot, 'db-target');
        fs.mkdirSync(target, { recursive: true });
        const metaPaths: string[] = [];
        for (let i = 0; i < 80; i++) {
            const uuid = `12345678-1234-5678-9abc-${i.toString(16).padStart(12, '0')}`;
            const full = writeFixtureMeta(path.join('db-target', `grp${i % 8}/asset_${i}.json.meta`), uuid, i % 3 === 0);
            fs.writeFileSync(full.slice(0, -5), `{"i":${i}}`, 'utf8');
            metaPaths.push(full);
        }
        // One missing meta path to exercise ENOENT handling in prefetch
        metaPaths.push(path.join(target, 'grp0', 'missing_file.json.meta'));

        const makeDb = (name: string) => (assetdb as any).create({
            name, target, library: path.join(tmpRoot, `lib-${name}`), temp: path.join(tmpRoot, `tmp-${name}`), level: 1,
        });

        process.env[ENV_KEY] = '0';
        refreshPerfSwitchCache();
        const dbOff = makeDb('offDb');
        const rOff = await dbOff.metaManager.prefetch(metaPaths, 16);
        const idxOff = await buildLazyUuidSourceIndex([{ name: 'assets', target }]);

        process.env[ENV_KEY] = '1';
        refreshPerfSwitchCache();
        const dbOn = makeDb('onDb');
        const rOn = await dbOn.metaManager.prefetch(metaPaths, 16);
        const idxOn = await buildLazyUuidSourceIndex([{ name: 'assets', target }]);

        expect(rOn.readCount).toBe(rOff.readCount);
        expect(rOn.failedCount).toBe(rOff.failedCount);
        expect(rOn.failedCount).toBe(1);

        for (const p of metaPaths) {
            const mo = dbOff.metaManager.path2meta[p];
            const mn = dbOn.metaManager.path2meta[p];
            if (!mo) {
                expect(mn).toBeUndefined();
                continue;
            }
            expect(mn).toBeDefined();
            expect(mn.json).toEqual(mo.json);
            expect(mn.EOL).toBe(mo.EOL);
        }

        expect(Object.keys(idxOn.dbs.assets).length).toBe(Object.keys(idxOff.dbs.assets).length);
        expect(idxOn.dbs.assets).toEqual(idxOff.dbs.assets);
    });
});
