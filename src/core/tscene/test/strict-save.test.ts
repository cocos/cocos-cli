import { mkdtempSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assetConfig from '../../assets/asset-config';
import operation from '../../assets/manager/operation';
import query from '../../assets/manager/query';
import handler from '../../assets/manager/asset-handler';
import {
    beginTextToolWrite, endTextToolWrite, recordTextToolEdit, clearAllLiveMetadataCaches,
    clearSavedDigestChains, compileTsceneSource, computeSourceDigest, getLiveMetadata,
} from '../../assets/asset-handler/assets/scene/tscene';
import { MetadataProvider } from '../../metadata';

describe('strict text asset writes', () => {
    const root = mkdtempSync(join(tmpdir(), 'strict-save-'));
    const source = join(root, 'assets/Main.tscene');
    const original = 'format: tscene\n\n.:\n  name: Main\n\nHero:\n  position: [1, 2, 0]\n';
    const expectedDigest = computeSourceDigest(original);
    const asset = {
        uuid: '99999999-1111-4111-8111-111111111111', url: 'db://assets/Main.tscene', source, basename: 'Main',
        imported: true, invalid: false, meta: { importer: 'scene' },
        _assetDB: { options: {}, reimport: jest.fn() },
        getData: jest.fn(() => 'later-import'),
    };
    const config = assetConfig as any;
    const oldConfig = config._assetConfig;
    const oldInit = config._init;

    beforeAll(async () => {
        const enginePath = resolve(__dirname, '../../../../packages/engine');
        await MetadataProvider.prepare({ enginePath });
        mkdirSync(join(root, 'assets'));
        mkdirSync(join(root, 'settings'));
        writeFileSync(join(root, 'settings/cocos.config.json'), '{"sceneFormat":"text"}');
        config._init = true;
        config._assetConfig = { root, assetDBList: [{ name: 'internal', target: join(enginePath, 'editor/assets') }] };
        jest.spyOn(query, 'queryAsset').mockReturnValue(asset as any);
        jest.spyOn(query, 'encodeAsset').mockReturnValue({ uuid: asset.uuid } as any);
        jest.spyOn(handler, 'saveAsset').mockImplementation(async (_, text) => {
            writeFileSync(source, text);
            return true;
        });
    });
    beforeEach(() => {
        clearSavedDigestChains();
        jest.clearAllMocks();
        writeFileSync(source, original);
    });
    afterAll(() => {
        jest.restoreAllMocks();
        clearAllLiveMetadataCaches();
        config._init = oldInit;
        config._assetConfig = oldConfig;
        rmSync(root, { recursive: true, force: true });
    });

    test.each(['serialized JSON', 'YAML'])('only the first of two writers wins for %s', async format => {
        const graph = compileTsceneSource(asset as any, 'scene').objects;
        const body = (x: number) => {
            if (format === 'YAML') return original.replace('[1,', '[' + x + ',');
            graph.find(o => o._name === 'Hero')._lpos.x = x;
            return JSON.stringify(graph);
        };
        const [first, second] = await Promise.allSettled([2, 3].map(x => operation.saveAsset(asset.uuid, body(x), { expectedDigest })));
        const disk = readFileSync(source, 'utf8');
        expect(first).toMatchObject({ status: 'fulfilled', value: { sourceDigest: computeSourceDigest(disk) } });
        expect(disk).toContain('[2, 2, 0]');
        expect(second).toMatchObject({ status: 'rejected', reason: { code: 'SAVE_CONFLICT', phase: 'opened' } });
        expect(handler.saveAsset).toHaveBeenCalledTimes(1);
        expect(asset.getData).not.toHaveBeenCalled();
    });

    test('a live save accepts materialized engine defaults for an empty pipeline component', async () => {
        const text = original + '  Camera: {}\n  BuiltinPipelineSettings: {}\n';
        writeFileSync(source, text);
        const graph = compileTsceneSource(asset as any, 'scene').objects;
        const settings = getLiveMetadata().getClass({ name: 'BuiltinPipelineSettings' });
        if (settings.status !== 'ok') throw Error('Missing pipeline component');
        const defaults = settings.value.fields._settings.default;
        if (defaults.kind !== 'static') throw Error('Missing pipeline defaults');
        const component = graph.find(o => o.__type__ === settings.value.cid);
        expect(component).not.toHaveProperty('_settings');
        component._settings = defaults.value;
        await operation.saveAsset(asset.uuid, JSON.stringify(graph), { expectedDigest: computeSourceDigest(text) });
        const saved = readFileSync(source, 'utf8');
        expect(saved).toContain('BuiltinPipelineSettings: {}');
        expect(saved).not.toContain('_settings:');
    });

    const canvas = { uuid: asset.uuid, runtimeId: 'worker', generation: 2 };
    test('only the active token and matching canvas may patch, and no caller can bypass a strict digest', async () => {
        const json = JSON.stringify(compileTsceneSource(asset as any, 'scene').objects);
        const write = beginTextToolWrite(canvas, original, { fields: ['LODGroup'] });
        write.liveJson = json;
        const auth = write.authorization;
        try {
            await expect(operation.saveAsset(asset.uuid, json, { expectedDigest: 'stale' })).rejects.toMatchObject({ code: 'SAVE_CONFLICT' });
            await expect(operation.saveAsset(asset.uuid, json)).rejects.toMatchObject({ code: 'SCENE_TOOL_BUSY' });
            const raw = original.replace('Hero', 'Player');
            await expect(operation.saveAsset(asset.uuid, raw)).rejects.toMatchObject({ code: 'SCENE_TOOL_BUSY' });
            await expect(operation.saveAsset(asset.uuid, raw, { expectedDigest })).rejects.toMatchObject({ code: 'SCENE_TOOL_BUSY' });
            expect(readFileSync(source, 'utf8')).toBe(original);
            for (const invalid of [{ token: 'stale' }, { generation: 1 }, { runtimeId: 'other' }, { uuid: 'other' }]) {
                const options = { textToolWrite: { ...auth, ...invalid }, expectedDigest };
                await expect(operation.saveAsset(asset.uuid, json, options)).rejects.toMatchObject({ code: 'SCENE_TOOL_BUSY' });
            }
            expect(write.failure).toBeUndefined();
            const stale = { textToolWrite: auth, expectedDigest: 'stale' };
            await expect(operation.saveAsset(asset.uuid, json, stale)).rejects.toMatchObject({ code: 'SAVE_CONFLICT' });
            expect(write.failure).toMatchObject({ code: 'SAVE_CONFLICT' });
        } finally {
            endTextToolWrite(write);
        }
        const expired = { textToolWrite: auth, expectedDigest };
        await expect(operation.saveAsset(asset.uuid, json, expired)).rejects.toMatchObject({ code: 'SCENE_TOOL_BUSY' });
        expect(handler.saveAsset).not.toHaveBeenCalled();
        await expect(operation.saveAsset(asset.uuid, json, { expectedDigest })).resolves.toBeDefined();
    });

    test('a batch can advance cleanup only across consecutive tool recordings', () => {
        const write = beginTextToolWrite({ ...canvas, editRevision: 4 }, original, { fields: ['ReflectionProbe'] });
        try {
            recordTextToolEdit(write.authorization, 7, 4);
            recordTextToolEdit(write.authorization, 9, 7);
            expect(write.editedRevision).toBe(9);
            recordTextToolEdit(write.authorization, 13, 10);
            expect(write.editedRevision).toBe(9);
        } finally {
            endTextToolWrite(write);
        }
    });

    test('the live baseline, source and report only advance after a successful scoped file write', async () => {
        const text = original + '  LODGroup: {objectSize: 2}\n\nOther:\n  LODGroup: {objectSize: 4}\n';
        writeFileSync(source, text);
        const graph = compileTsceneSource(asset as any, 'scene').objects;
        const before = JSON.stringify(graph);
        const groups = graph.filter(o => o.__type__ === 'cc.LODGroup');
        expect(groups).toHaveLength(2);
        for (const group of groups) group._objectSize = 8;
        const after = JSON.stringify(graph);
        const write = beginTextToolWrite(canvas, text, { fields: ['LODGroup'], componentPath: 'Hero/cc.LODGroup' });
        write.liveJson = before;
        const options = { textToolWrite: write.authorization, expectedDigest: computeSourceDigest(text) };
        try {
            jest.mocked(handler.saveAsset).mockRejectedValueOnce(new Error('disk full')).mockResolvedValueOnce(false);
            for (const reason of ['disk full', 'Save asset']) {
                await expect(operation.saveAsset(asset.uuid, after, options)).rejects.toThrow(reason);
                expect(write.sourceText).toBe(text);
                expect(write.liveJson).toBe(before);
                expect(write.changed.size).toBe(0);
                expect(readFileSync(source, 'utf8')).toBe(text);
            }
            await operation.saveAsset(asset.uuid, after, options);
            const saved = text.replace('objectSize: 2', 'objectSize: 8');
            expect(readFileSync(source, 'utf8')).toBe(saved);
            expect(write.sourceText).toBe(saved);
            expect(write.liveJson).toBe(after);
            expect([...write.changed]).toEqual(['Hero/LODGroup/objectSize']);
        } finally {
            endTextToolWrite(write);
        }
    });

    test('a required edit missing from its target is rejected before the canvas can be marked saved', async () => {
        const graph = compileTsceneSource(asset as any, 'scene').objects;
        const write = beginTextToolWrite(canvas, original, { fields: ['LODGroup'], componentPath: 'Hero/cc.LODGroup' }, true);
        write.liveJson = JSON.stringify(graph);
        const options = { textToolWrite: write.authorization, expectedDigest };
        try {
            graph.find(o => o._name === 'Hero')._lpos.x = 8;
            await expect(operation.saveAsset(asset.uuid, JSON.stringify(graph), options))
                .rejects.toMatchObject({ code: 'TEXT_PATCH_UNSUPPORTED' });
            expect(handler.saveAsset).not.toHaveBeenCalled();
        } finally {
            endTextToolWrite(write);
        }
    });

    test('missing file and conflicting flags reject before any write', async () => {
        await expect(operation.saveAsset(asset.uuid, original, { expectedDigest, checkConflict: false })).rejects.toThrow(/checkConflict/);
        unlinkSync(source);
        for (const target of [asset.uuid, asset.url]) {
            jest.mocked(query.queryAsset).mockReturnValueOnce(null);
            await expect(operation.saveAsset(target, original, { expectedDigest })).rejects.toMatchObject({ code: 'SAVE_CONFLICT', phase: 'missing' });
        }
        await expect(operation.saveAsset(asset.uuid, original, { expectedDigest })).rejects.toMatchObject({ phase: 'missing' });
        expect(handler.saveAsset).not.toHaveBeenCalled();
    });

    test('open editor session can reuse a digest but strict saves cannot', async () => {
        const graph = compileTsceneSource(asset as any, 'scene').objects;
        graph.find(o => o._name === 'Hero')._lpos.x = 8;
        const body = JSON.stringify(graph);
        await operation.saveAsset(asset.uuid, body);
        await expect(operation.saveAsset(asset.uuid, body, { checkConflict: true })).resolves.toBeDefined();
        await expect(operation.saveAsset(asset.uuid, body, { expectedDigest })).rejects.toMatchObject({ phase: 'opened' });
    });

    test('receipt identifies written bytes even if reimport sees another write', async () => {
        const text = original.replace('Hero', 'Player');
        asset._assetDB.reimport.mockImplementationOnce(() => writeFileSync(source, original));
        await expect(operation.saveAsset(asset.uuid, text, { expectedDigest })).resolves.toMatchObject({ sourceDigest: computeSourceDigest(text) });
    });
});
