import { mkdtempSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assetConfig from '../../assets/asset-config';
import operation from '../../assets/manager/operation';
import query from '../../assets/manager/query';
import handler from '../../assets/manager/asset-handler';
import { clearAllLiveMetadataCaches, clearSavedDigestChains, compileTsceneSource, computeSourceDigest } from '../../assets/asset-handler/assets/scene/tscene';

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

    beforeAll(() => {
        mkdirSync(join(root, 'assets'));
        mkdirSync(join(root, 'settings'));
        writeFileSync(join(root, 'settings/cocos.config.json'), '{"sceneFormat":"text"}');
        config._init = true;
        config._assetConfig = { root, assetDBList: [{ name: 'internal', target: resolve(__dirname, '../../../../packages/engine/editor/assets') }] };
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
