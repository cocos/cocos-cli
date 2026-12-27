jest.mock('../src/api/decorator/decorator.js', () => jest.requireActual('../src/api/decorator/decorator'), { virtual: true });
jest.mock('cc', () => ({ __esModule: true, EffectAsset: class {} }), { virtual: true });
jest.mock('../packages/cc-module/index.js', () => ({ __esModule: true, EffectAsset: class {} }));
jest.mock('cc/editor/custom-pipeline', () => ({}), { virtual: true });
jest.mock('cc/editor/serialization', () => ({}), { virtual: true });
jest.mock('../src/core/assets/effect-compiler', () => ({
    options: {}, buildEffect: jest.fn(), addChunk: jest.fn(),
}));

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as assetdb from '@cocos/asset-db';
import { AssetsApi } from '../src/api/assets/assets';
import { SchemaRefreshDirResult } from '../src/api/assets/schema';
import { assetDBManager, assetManager } from '../src/core/assets';
import type { AssetHandler, IAsset } from '../src/core/assets/@types/protected';
import assetConfig from '../src/core/assets/asset-config';
import { SceneHandler } from '../src/core/assets/asset-handler/assets/scene';
import { invalidateLiveMetadata } from '../src/core/assets/asset-handler/assets/scene/tscene';
import { UNRESOLVED_REFERENCES_KEY } from '../src/core/assets/asset-handler/utils/resolve-asset-references';
import { addChunk, buildEffect } from '../src/core/assets/effect-compiler';
import assetHandlerManager, { CustomImporter } from '../src/core/assets/manager/asset-handler';
import {
    formatImportErrorMessage, recordCurrentImportError, refreshAssetWithReport, runWithImportAttempt,
} from '../src/core/assets/manager/import-error-collector';
import { Engine } from '../src/core/engine';
import scripting from '../src/core/scripting';

const shaderError = '\x1b[31mEFX2406: compilation failed: ↓↓↓↓↓ EXPAND THIS MESSAGE FOR MORE INFO ↓↓↓↓↓\x1b[0m\n'
    + 'ERROR: 0:23: undeclared identifier\n\n1 #version 100\n2 void main() {}';
const diagnostic = 'EFX2406: compilation failed:\nERROR: 0:23: undeclared identifier';

describe('import attempt diagnostics', () => {
    it('preserves shader logs, removes both source dump styles and bounds messages', () => {
        expect(formatImportErrorMessage(shaderError)).toBe(diagnostic);
        expect(formatImportErrorMessage(new Error(' EFX1234\n1\tvoid main() {}'))).toBe('EFX1234');
        expect(formatImportErrorMessage({ issue: 'bad input' })).toContain('bad input');
        const long = formatImportErrorMessage('x'.repeat(1600));
        expect(long).toHaveLength(1500);
        expect(long).toMatch(/ \.\.\.\(truncated\)$/);
    });

    it('isolates interleaved attempts and retains the original thrown value', async () => {
        recordCurrentImportError('outside');
        const thrown = { issue: 'failure' };
        const attempts = await Promise.all(['a', 'b'].map(name => runWithImportAttempt(async () => {
            await Promise.resolve();
            recordCurrentImportError(new Error(name));
            if (name === 'a') throw thrown;
            return false;
        })));
        expect(attempts[0].thrown).toBe(thrown);
        expect(attempts[0].recordedErrors).toEqual(['a']);
        expect(attempts[1]).toEqual({ result: false, recordedErrors: ['b'] });
    });
});

describe('assets-refresh with a temporary AssetDB', () => {
    const api = new AssetsApi();
    const clean = { code: 200, data: null };
    const url = 'db://assets';
    let root: string;
    let target: string;
    let db: assetdb.AssetDB;

    function register(extension: string, handler: AssetHandler) {
        db.importerManager.add(class extends CustomImporter {
            constructor() { super([], handler); }
        }, [extension]);
    }

    function write(file: string, content = '') {
        writeFileSync(join(target, file), content);
    }

    beforeEach(async () => {
        root = realpathSync(mkdtempSync(join(tmpdir(), 'refresh-import-errors-')));
        for (const dir of ['assets', 'library', 'temp', 'settings']) mkdirSync(join(root, dir));
        target = join(root, 'assets');
        writeFileSync(join(root, 'settings/cocos.config.json'), '{"sceneFormat":"text"}');
        jest.spyOn(assetConfig, 'data', 'get').mockReturnValue({ root, tempRoot: join(root, 'temp') } as typeof assetConfig.data);
        jest.spyOn(Engine, 'getInfo').mockReturnValue({
            typescript: { path: join(__dirname, '../packages/engine') },
        } as ReturnType<typeof Engine.getInfo>);
        jest.spyOn(console, 'error').mockImplementation(() => undefined);
        db = assetdb.create({
            name: 'assets', target, library: join(root, 'library'), temp: join(root, 'temp'),
            readonly: false, level: 0, ignoreFiles: [],
        });
        jest.replaceProperty(assetDBManager, 'assetDBMap', { assets: db });
        jest.replaceProperty(assetDBManager, 'assetDBInfo', {
            assets: { ...db.options, state: 'startup', visible: true, preImportExtList: [] },
        });
        await db.start();
    });

    afterEach(async () => {
        await db.stop();
        invalidateLiveMetadata();
        jest.restoreAllMocks();
        rmSync(root, { recursive: true, force: true });
    });

    it('keeps clean responses unchanged and the queue usable after an unknown target', async () => {
        write('ok.txt', 'ok');
        const [missing, result] = await Promise.all([api.refresh('db://unmounted/missing'), api.refresh(url)]);
        expect([404, 500]).toContain(missing.code);
        expect(missing.data).toBeNull();
        expect(result).toStrictEqual(clean);
        expect(SchemaRefreshDirResult.parse(result.data)).toBeNull();
        expect(await api.refresh(url + '/missing')).toMatchObject({ code: 404, data: null });
        rmSync(join(target, 'ok.txt'));
        expect(await api.refresh(url + '/ok.txt')).toStrictEqual(clean);
        expect(db.path2asset.has(join(target, 'ok.txt'))).toBe(false);
    });

    it('reports a raw EFX2406, carries it across unchanged refreshes and clears it on repair', async () => {
        const effectMod = await import('../src/core/assets/asset-handler/assets/effect');
        register('.effect', effectMod.EffectHandler);
        expect((await import('../src/core/assets/effect-compiler')).options.throwOnWarning).toBe(true);
        // Use a deterministic driver error without requiring a GPU on the test host.
        const compile = jest.mocked(buildEffect).mockImplementation((_name, source) => {
            if (source === 'broken') throw shaderError;
            return { dependencies: [] } as unknown as ReturnType<typeof buildEffect>;
        });
        write('bad.effect', 'broken');
        const result = await api.refresh(url);
        const asset = db.path2asset.get(join(target, 'bad.effect'))!;
        const entry = { url: url + '/bad.effect', uuid: asset.uuid, importer: 'effect', message: diagnostic };
        expect(result).toStrictEqual({
            code: 200, data: { importErrors: [entry] },
            reason: 'Refresh completed with 1 import error(s): db://assets/bad.effect (effect): EFX2406: compilation failed:',
        });
        expect(SchemaRefreshDirResult.parse(result.data)).toEqual(result.data);
        const calls = compile.mock.calls.length;
        for (const path of [url, 'assets/bad.effect', asset.source, asset.uuid]) {
            const next = await api.refresh(path);
            expect(next.data).toEqual({ importErrors: [{ ...entry, preexisting: true }] });
        }
        expect(compile).toHaveBeenCalledTimes(calls);

        const previous = Object.getOwnPropertyDescriptor(globalThis, 'EditorExtends');
        const ccMod = await import('cc') as Record<string, unknown>;
        const prevEffectAsset = Object.getOwnPropertyDescriptor(ccMod, 'EffectAsset');
        Object.defineProperty(globalThis, 'EditorExtends', { configurable: true, value: { serialize: JSON.stringify } });
        if (typeof ccMod.EffectAsset !== 'function') {
            Object.defineProperty(ccMod, 'EffectAsset', { configurable: true, writable: true, value: class {} });
        }
        try {
            write('bad.effect', 'repaired');
            expect(await api.refresh(url)).toStrictEqual(clean);
            expect(asset.invalid).toBe(false);
        } finally {
            if (prevEffectAsset) Object.defineProperty(ccMod, 'EffectAsset', prevEffectAsset);
            else Reflect.deleteProperty(ccMod, 'EffectAsset');
            if (previous) Object.defineProperty(globalThis, 'EditorExtends', previous);
            else Reflect.deleteProperty(globalThis, 'EditorExtends');
        }
    });

    it('reports a missing text scene reference despite import success, then resolves it on asset addition', async () => {
        register('.tscene', SceneHandler);
        write('Main.tscene', 'format: tscene\n.: {name: Main}\nMusic:\n  AudioSource: {clip: db://assets/theme.mp3}\n');
        const result = await api.refresh(url);
        expect(result.data?.importErrors).toEqual([expect.objectContaining({
            url: url + '/Main.tscene', importer: 'scene', message: expect.stringContaining('[UUID_MISSING]'),
        })]);
        const scene = db.path2asset.get(join(target, 'Main.tscene'))!;
        expect(scene.imported).toBe(true);
        expect(scene.invalid).toBe(false);
        expect((await api.refresh(url)).data?.importErrors[0].preexisting).toBe(true);
        write('theme.mp3', 'asset');
        expect(await api.refresh(url)).toStrictEqual(clean);
        expect(scene.getData(UNRESOLVED_REFERENCES_KEY)).toEqual([]);
    });

    it('collects caught and thrown errors independently and leaves OBJ sidecars alone', async () => {
        register('.mtl', (await import('../src/core/assets/asset-handler/assets/material')).MaterialHandler);
        register('.chunk', (await import('../src/core/assets/asset-handler/assets/effect-header')).EffectHeaderHandler);
        register('.ts', (await import('../src/core/assets/asset-handler/assets/typescript')).TypeScriptHandler);
        register('.anim', (await import('../src/core/assets/asset-handler/assets/animation-clip')).default);
        jest.mocked(addChunk).mockImplementation(() => { throw new Error('invalid chunk'); });
        jest.spyOn(scripting, 'compileScripts').mockRejectedValue(new Error('invalid script'));
        write('bad.anim', '{');
        write('bad.chunk', 'bad chunk');
        write('bad.mtl', '{"__type__":"cc.Material","_effectAsset":{"__uuid__":42}}');
        write('bad.ts', 'let =');
        write('sidecar.mtl', 'newmtl Water');
        const result = await api.refresh(url);
        expect(result.code).toBe(200);
        expect(result.data?.importErrors.map(({ importer, message }) => [importer, message])).toEqual([
            ['animation-clip', expect.stringMatching(/JSON|property name/i)],
            ['effect-header', 'invalid chunk'],
            ['material', expect.stringMatching(/string|function/i)],
            ['typescript', 'invalid script'],
        ]);
        expect(result.reason).not.toContain('bad.ts');
        expect(db.path2asset.get(join(target, 'sidecar.mtl'))!.meta.importer).toBe('*');
    });

    it('drops a transient failure after a second pass and a removed asset before returning', async () => {
        const attempt = jest.fn()
            .mockRejectedValueOnce(new Error('first pass'))
            .mockResolvedValue(true);
        register('.retry', { name: 'retry', importer: { version: '1.0.0', import: attempt } });
        register('.gone', { name: 'removed', importer: { version: '1.0.0', import: async () => false } });
        write('temporary.retry');
        write('removed.gone');
        jest.spyOn(assetManager, 'refreshAsset').mockImplementationOnce(async () => {
            const count = await db.refresh(target);
            const file = join(target, 'temporary.retry');
            expect(db.path2asset.get(file)?.invalid).toBe(true);
            await db.reimport(file);
            expect(db.path2asset.get(file)?.invalid).toBe(false);
            rmSync(join(target, 'removed.gone'));
            await db.refresh(target);
            return count;
        });
        expect(await api.refresh(url)).toStrictEqual(clean);
        expect(attempt).toHaveBeenCalledTimes(2);
    });

    it('skips deferred virtual and gltf imports but retains explicit sub-asset diagnostics', async () => {
        register('.model', {
            name: 'model',
            importer: {
                version: '1.0.0',
                async import(asset: IAsset) {
                    if (!asset.parent) {
                        await asset.createSubAsset('later', 'model', { id: 'later' });
                        await asset.createSubAsset('bad', 'model', { id: 'bad' });
                        return true;
                    }
                    if (asset.url.endsWith('@bad')) recordCurrentImportError('bad sub-asset');
                    return false;
                },
            },
        });
        register('.gltf', {
            name: 'gltf',
            importer: {
                version: '1.0.0',
                async import(asset: IAsset) {
                    asset.userData.dumpMaterials = true;
                    return false;
                },
            },
        });
        write('mesh.model');
        write('deferred.gltf');
        const entry = { url: url + '/mesh.model@bad', importer: 'model', message: 'bad sub-asset' };
        expect((await api.refresh(url)).data?.importErrors).toEqual([expect.objectContaining(entry)]);
        expect(db.path2asset.get(join(target, 'mesh.model'))?.subAssets.later.invalid).toBe(true);
        expect((await api.refresh(url)).data?.importErrors).toEqual([expect.objectContaining({ ...entry, preexisting: true })]);
    });

    it('preserves the import diagnostic when the after hook also fails', async () => {
        register('.hook', {
            name: 'hook',
            importer: {
                version: '1.0.0',
                async import() {
                    recordCurrentImportError('first failure');
                    recordCurrentImportError('first failure');
                    return false;
                },
            },
        });
        jest.spyOn(assetHandlerManager, 'runImporterHook').mockImplementation(async (_asset, stage) => {
            if (stage === 'after') throw new Error('second failure');
        });
        write('both.hook');
        const report = await refreshAssetWithReport(url);
        expect(report.totalErrors).toBe(2);
        expect(report.importErrors.map(entry => entry.message)).toEqual(['first failure', 'second failure']);
    });

    it('deduplicates and sorts before truncating the response and gives the full count', async () => {
        register('.fail', {
            name: 'fail',
            importer: {
                version: '1.0.0',
                async import() {
                    recordCurrentImportError('duplicate');
                    recordCurrentImportError('duplicate');
                    return false;
                },
            },
        });
        const names = Array.from({ length: 24 }, (_, i) => `file-${23 - i}.fail`);
        for (const name of names) write(name);
        const result = await api.refresh(url);
        expect(result.code).toBe(200);
        expect(result.reason).toMatch(/^Refresh completed with 24 import error\(s\):/);
        expect(result.reason?.match(/db:\/\//g)).toHaveLength(3);
        expect(result.data?.truncated).toBe(true);
        expect(result.data?.importErrors.map(entry => entry.url)).toEqual(names.sort().slice(0, 20).map(name => url + '/' + name));
    });

    it('recovers uncached errors only inside the requested directory', async () => {
        for (const folder of ['one', 'one-more']) {
            mkdirSync(join(target, folder));
            write(folder + '/file.txt');
        }
        await db.refresh(target);
        for (const asset of db.uuid2asset.values()) {
            if (asset.extname === '.txt') asset.invalid = true;
        }
        const result = await api.refresh('assets/one');
        expect(result.data?.importErrors).toEqual([expect.objectContaining({
            url: url + '/one/file.txt', preexisting: true, message: 'Importer "*" failed for db://assets/one/file.txt',
        })]);
        const file = db.path2asset.get(join(target, 'one/file.txt'))!;
        file.invalid = false;
        file.setData(UNRESOLVED_REFERENCES_KEY, ['a', 'b', 'c', 'd', 'e', 'f', 'g']);
        expect((await api.refresh(file.source)).data?.importErrors).toEqual([expect.objectContaining({
            message: 'a; b; c; d; e (+2 more)', preexisting: true,
        })]);
    });

    it('includes in-scope imports dispatched outside the refresh context during the final drain', async () => {
        write('pending.txt');
        await db.refresh(target);
        const asset = db.path2asset.get(join(target, 'pending.txt'))!;
        const original = new Error('worker error');
        const importer = new CustomImporter([], {
            name: 'worker',
            importer: { version: '1.0.0', import: async () => { throw original; } },
        });
        jest.spyOn(assetManager, 'refreshAsset').mockResolvedValue(1);
        jest.spyOn(db.taskManager, 'busy').mockReturnValueOnce(false).mockReturnValueOnce(true);
        jest.spyOn(db.taskManager, 'waitQueue').mockImplementationOnce(async () => {
            await expect(importer.import(asset)).rejects.toBe(original);
            asset.invalid = true;
        });
        const report = await refreshAssetWithReport(url);
        expect(report.importErrors).toStrictEqual([{
            url: asset.url, uuid: asset.uuid, importer: 'worker', message: 'worker error',
        }]);
    });

    it('serializes concurrent calls, draining existing and follow-up work before the next call', async () => {
        const events: string[] = [];
        jest.spyOn(db.taskManager, 'busy').mockReturnValue(true);
        jest.spyOn(db.taskManager, 'waitQueue').mockImplementation(async () => { events.push('drain'); });
        jest.spyOn(assetManager, 'refreshAsset').mockImplementation(async path => {
            events.push(path);
            await Promise.resolve();
            return 7;
        });
        const reports = await Promise.all([refreshAssetWithReport(url), refreshAssetWithReport(target)]);
        expect(events).toEqual(['drain', url, 'drain', 'drain', target, 'drain']);
        expect(reports.map(report => report.count)).toEqual([7, 7]);
    });
});
