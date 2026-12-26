import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import { __clearSharedDirTreeSnapshotForTest } from '../../base/shared-dir-tree-snapshot';
import { collectLargeFbxFiles, collectSmallFbxFiles, MIN_EARLIEST_FBX_BYTES } from '../manager/fbx-earliest-preconvert';
import { collectScriptCandidateUrls } from '../../scripting/early-precompile';

describe('sharedDirTreeSnapshot shared DFS walk snapshot (Wave 120)', () => {
    const envKey = 'COCOS_PERF_SHARED_DIR_TREE_SNAPSHOT';
    let savedEnv: string | undefined;
    let tmpDir: string;
    let subDir: string;

    beforeEach(() => {
        savedEnv = process.env[envKey];
        delete process.env[envKey];
        __clearSharedDirTreeSnapshotForTest();
        refreshPerfSwitchCache();
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w120-shared-tree-'));
        subDir = path.join(tmpDir, 'sub');

        fs.mkdirSync(subDir, { recursive: true });
        fs.mkdirSync(path.join(tmpDir, '.hidden'), { recursive: true });
        fs.mkdirSync(path.join(tmpDir, 'node_modules', 'pkg'), { recursive: true });
        fs.mkdirSync(path.join(subDir, 'node_modules'), { recursive: true });
        fs.mkdirSync(path.join(tmpDir, '中文目录'), { recursive: true });

        const writeBuf = (rel: string, size: number) => {
            fs.writeFileSync(path.join(tmpDir, rel), Buffer.alloc(size, 7));
        };
        writeBuf('a.fbx', 4096);
        writeBuf('b.fbx', 4096);
        writeBuf('c_equal1.fbx', 1024 * 1024);
        writeBuf(path.join('sub', 'c_equal2.fbx'), 1024 * 1024);
        writeBuf(path.join('sub', 'big.FBX'), MIN_EARLIEST_FBX_BYTES + 128);
        writeBuf(path.join('sub', 'exact.fbx'), MIN_EARLIEST_FBX_BYTES);
        writeBuf(path.join('.hidden', 'h.fbx'), 2048);
        writeBuf(path.join('node_modules', 'pkg', 'n.fbx'), 3072);
        writeBuf('.dotfile.fbx', 100);
        writeBuf(path.join('中文目录', '模型.fbx'), 512 * 1024);

        fs.writeFileSync(path.join(tmpDir, 'root.ts'), 'export const a = 1;\n', 'utf8');
        fs.writeFileSync(path.join(tmpDir, 'root.d.ts'), 'export declare const a: number;\n', 'utf8');
        fs.writeFileSync(path.join(tmpDir, '.hidden-file.ts'), 'export const h = 1;\n', 'utf8');
        fs.writeFileSync(path.join(tmpDir, 'util.js'), 'module.exports = 1;\n', 'utf8');
        fs.writeFileSync(path.join(tmpDir, 'not-a-script.txt'), 'x', 'utf8');
        fs.writeFileSync(path.join(subDir, 's1.ts'), 'export const s = 1;\n', 'utf8');
        fs.writeFileSync(path.join(subDir, 's2.d.ts'), 'declare const s: number;\n', 'utf8');
        fs.writeFileSync(path.join(subDir, '.hidden-sub.ts'), 'export const hs = 1;\n', 'utf8');
        fs.writeFileSync(path.join(subDir, 'node_modules', 'skip.ts'), 'export const sk = 1;\n', 'utf8');
        fs.writeFileSync(path.join(tmpDir, '.hidden', 'skip-h.ts'), 'export const skh = 1;\n', 'utf8');
        fs.writeFileSync(path.join(tmpDir, 'node_modules', 'pkg', 'skip-nm.ts'), 'export const skn = 1;\n', 'utf8');
    });

    afterEach(() => {
        if (savedEnv === undefined) {
            delete process.env[envKey];
        } else {
            process.env[envKey] = savedEnv;
        }
        __clearSharedDirTreeSnapshotForTest();
        refreshPerfSwitchCache();
        jest.restoreAllMocks();
        try {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        } catch (err) {
            console.warn('failed to cleanup tmpDir:', (err as Error)?.message || String(err));
        }
    });

    it('defaults to true after Wave 120 default-on commit and parses falsy env values', () => {
        expect(isPerfSwitchEnabled('sharedDirTreeSnapshot')).toBe(true);
        for (const v of ['0', 'false', 'off', 'no']) {
            process.env[envKey] = v;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('sharedDirTreeSnapshot')).toBe(false);
        }
        process.env[envKey] = '1';
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('sharedDirTreeSnapshot')).toBe(true);
    });

    it('produces strictly identical FBX lists (including tie-break order) and script URLs for OFF vs ON', () => {
        process.env[envKey] = '0';
        refreshPerfSwitchCache();
        __clearSharedDirTreeSnapshotForTest();
        const largeOff = collectLargeFbxFiles(tmpDir, MIN_EARLIEST_FBX_BYTES);
        const smallOff = collectSmallFbxFiles(tmpDir, MIN_EARLIEST_FBX_BYTES);
        const urlsOff = collectScriptCandidateUrls([tmpDir, subDir]);

        process.env[envKey] = '1';
        refreshPerfSwitchCache();
        __clearSharedDirTreeSnapshotForTest();
        const largeOn = collectLargeFbxFiles(tmpDir, MIN_EARLIEST_FBX_BYTES);
        const smallOn = collectSmallFbxFiles(tmpDir, MIN_EARLIEST_FBX_BYTES);
        const urlsOn = collectScriptCandidateUrls([tmpDir, subDir]);

        expect(largeOn).toEqual(largeOff);
        expect(smallOn).toEqual(smallOff);
        expect(urlsOn).toEqual(urlsOff);

        expect(smallOff.map(x => path.basename(x.file))).toContain('.dotfile.fbx');
        expect(smallOff.map(x => path.basename(x.file))).toContain('n.fbx');
        expect(smallOff.map(x => path.basename(x.file))).toContain('h.fbx');
        expect(urlsOff.some(u => u.includes('node_modules') || u.includes('.hidden') || u.endsWith('.d.ts'))).toBe(false);
    });

    it('reduces readdirSync calls within the same synchronous turn', () => {
        process.env[envKey] = '0';
        refreshPerfSwitchCache();
        __clearSharedDirTreeSnapshotForTest();
        const spyOff = jest.spyOn(fs, 'readdirSync');
        collectScriptCandidateUrls([tmpDir]);
        collectLargeFbxFiles(tmpDir, MIN_EARLIEST_FBX_BYTES);
        collectSmallFbxFiles(tmpDir, MIN_EARLIEST_FBX_BYTES);
        const offCount = spyOff.mock.calls.length;
        spyOff.mockRestore();

        process.env[envKey] = '1';
        refreshPerfSwitchCache();
        __clearSharedDirTreeSnapshotForTest();
        const spyOn = jest.spyOn(fs, 'readdirSync');
        collectScriptCandidateUrls([tmpDir]);
        collectLargeFbxFiles(tmpDir, MIN_EARLIEST_FBX_BYTES);
        collectSmallFbxFiles(tmpDir, MIN_EARLIEST_FBX_BYTES);
        const onCount = spyOn.mock.calls.length;
        spyOn.mockRestore();

        console.log(`[w120-test] readdirSync calls OFF=${offCount} ON=${onCount}`);
        expect(offCount).toBeGreaterThan(onCount);
        expect(onCount).toBeLessThanOrEqual(Math.ceil(offCount / 2) + 2);
    });

    it('expires cache on microtask boundary so later changes are observed', async () => {
        process.env[envKey] = '1';
        refreshPerfSwitchCache();
        __clearSharedDirTreeSnapshotForTest();
        const first = collectSmallFbxFiles(tmpDir, MIN_EARLIEST_FBX_BYTES);
        const newFile = path.join(tmpDir, 'added-later.fbx');
        fs.writeFileSync(newFile, Buffer.alloc(512, 1));
        const sameTurn = collectSmallFbxFiles(tmpDir, MIN_EARLIEST_FBX_BYTES);
        expect(sameTurn.length).toBe(first.length);

        await new Promise(resolve => setTimeout(resolve, 5));
        const nextTurn = collectSmallFbxFiles(tmpDir, MIN_EARLIEST_FBX_BYTES);
        expect(nextTurn.length).toBe(first.length + 1);
        expect(nextTurn.some(x => x.file === newFile)).toBe(true);
    });
});
