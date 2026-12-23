import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NodeType } from '../common';
import { TestGlobalEnv } from '../../../tests/global-env';
import { EditorProxy } from '../main-process/proxy/editor-proxy';
import { Rpc } from '../main-process/rpc';
import { TsceneSaveConflictError } from '../../tscene/errors';
import { computeSourceDigest } from '../../assets/asset-handler/assets/scene/tscene';

const pathKey = (p: string | null) => process.platform === 'win32' && p !== null ? p.toLowerCase() : p;

describe('text scene sync through the host and scene worker', () => {
    const original = { ...TestGlobalEnv };
    const project = realpathSync.native(mkdtempSync(join(tmpdir(), 'cocos-scene-sync-')));
    const assets = join(project, 'assets');
    const scene = join(assets, 'Main.tscene');
    const prefab = join(assets, 'Hero.tprefab');
    const text = 'format: tscene\n\n.:\n  name: Main\n\nHero:\n  instance: db://assets/Hero.tprefab\n';
    const hero = 'format: tprefab\n\n.:\n  name: Hero\n\nChild:\n  id: hero_child_id\n  position: [1, 2, 3]\n';

    beforeAll(async () => {
        mkdirSync(assets);
        mkdirSync(join(project, 'settings'));
        copyFileSync(join(original.projectRoot, 'package.json'), join(project, 'package.json'));
        const config = JSON.parse(readFileSync(join(original.projectRoot, 'settings/cocos.config.json'), 'utf8'));
        writeFileSync(join(project, 'settings/cocos.config.json'), JSON.stringify({ ...config, sceneFormat: 'text' }));
        Object.assign(TestGlobalEnv, { projectRoot: project, libraryPath: join(project, 'library'), testRoot: join(assets, '__test__') });
        const { globalSetup } = await import('../../test/global-setup');
        const server = await import('../../../server');
        const { getAvailablePort } = await import('../../../server/utils');
        const port = await getAvailablePort(19837);
        const startServer = server.startServer;
        const start = jest.spyOn(server, 'startServer').mockImplementationOnce(() => startServer(port, '127.0.0.1'));
        try {
            await globalSetup();
        } finally {
            start.mockRestore();
        }
        const { assetManager } = await import('../../assets');
        const { loadSceneI18n } = await import('../index');
        await loadSceneI18n();
        await assetManager.createAsset({ target: 'db://assets/Hero.tprefab', content: hero });
        await assetManager.createAsset({ target: 'db://assets/Main.tscene', content: text });
        await EditorProxy.setImplicitSaveCheckConflict(true);
    }, 180000);

    afterAll(async () => {
        try {
            const { projectManager } = await import('../../project-manager');
            await projectManager.close();
        } finally {
            Object.assign(TestGlobalEnv, original);
            rmSync(project, { recursive: true, force: true });
        }
    });

    async function reload(expectedUuid?: string) {
        const result = await EditorProxy.reloadFromDisk({ expectedUuid });
        if (!result.ok) throw new Error(result.code + ' ' + result.message);
    }

    it('binds a renamed prefab to its confirmed URL and leaves the existing aligned target untouched', async () => {
        const { assetManager } = await import('../../assets');
        const rpc = Rpc.getInstance();
        const dbURL = 'db://assets/Hero.prefab';
        const targetUrl = 'db://assets/Hero.tprefab';
        const availableUrl = 'db://assets/Hero-001.tprefab';
        const availableFile = join(assets, 'Hero-001.tprefab');
        await EditorProxy.open({ urlOrUUID: 'db://assets/Main.tscene' });
        const create = jest.spyOn(assetManager, 'createAsset');
        try {
            // Dismissing the overwrite prompt stops after read-only resolution.
            expect(assetManager.resolveCreateTarget(dbURL)).toEqual({ targetUrl, exists: true, availableUrl });
            expect(existsSync(availableFile)).toBe(false);
            expect(create).not.toHaveBeenCalled();
            await rpc.request('Node', 'createByType', [{ path: '/', name: 'Source', nodeType: NodeType.EMPTY }]);
            await rpc.request('Undo', 'clearHistory', []);
            for (const expectedTargetUrl of [undefined, dbURL, availableUrl]) {
                await expect(rpc.request('Prefab', 'createPrefabFromNode', [{
                    nodePath: 'Source', dbURL, overwrite: true, expectedTargetUrl,
                }])).rejects.toMatchObject({ code: 'TARGET_MISMATCH' });
            }
            expect(create).not.toHaveBeenCalled();
            expect(await rpc.request('Undo', 'canUndo', [])).toBe(false);
            const renamed = assetManager.resolveCreateTarget(dbURL, { rename: true });
            expect(renamed.targetUrl).toBe(availableUrl);
            const created = await rpc.request('Prefab', 'createPrefabFromNode', [{
                nodePath: 'Source', dbURL: renamed.targetUrl, expectedTargetUrl: availableUrl, overwrite: false,
            }]);
            expect(create).toHaveBeenCalledTimes(1);
            expect(assetManager.queryAssetInfo(created.__prefab__!.uuid)?.url).toBe(availableUrl);
            expect(readFileSync(availableFile, 'utf8')).toContain('format: tprefab');
            expect(readFileSync(prefab, 'utf8')).toBe(hero);
        } finally {
            create.mockRestore();
            await EditorProxy.close({ save: false });
        }
    });

    it('reloads just a child edit without writing the scene, then rejects a concurrent parent edit', async () => {
        await EditorProxy.open({ urlOrUUID: 'db://assets/Main.tscene' });
        const opened = await EditorProxy.querySyncState();
        expect(pathKey(opened.path)).toBe(pathKey(scene));
        expect(opened).toMatchObject({
            dirty: false, sourceDigest: computeSourceDigest(text),
            dependencies: [{ sourceDigest: computeSourceDigest(hero) }],
        });
        expect(pathKey(opened.dependencies[0].path)).toBe(pathKey(prefab));
        const changed = hero.replace('Child:', 'Updated:');
        writeFileSync(prefab, changed);
        expect((await EditorProxy.querySyncState()).dependencies).toEqual(opened.dependencies);
        await reload(opened.uuid!);
        const reloaded = await EditorProxy.querySyncState();
        expect(reloaded.dependencies[0].sourceDigest).toBe(computeSourceDigest(changed));
        const node = await Rpc.getInstance().request('Node', 'queryNodeTree', [{ path: 'Hero/Updated' }]);
        expect(node).toBeTruthy();
        expect(readFileSync(scene, 'utf8')).toBe(text);
        await EditorProxy.save({});
        const saved = await EditorProxy.save({});
        expect((await EditorProxy.querySyncState()).sourceDigest).toBe(saved.sourceDigest);
        const external = text + '\n';
        writeFileSync(scene, external);
        await expect(EditorProxy.save({})).rejects.toMatchObject({ code: 'SAVE_CONFLICT' });
        await EditorProxy.close({});
        expect(readFileSync(scene, 'utf8')).toBe(external);
    });

    it('opens an updated dependency after a refresh with no canvas attached', async () => {
        const { assetManager } = await import('../../assets');
        await EditorProxy.open({ urlOrUUID: 'db://assets/Main.tscene' });
        await EditorProxy.close({ save: false });
        const before = readFileSync(scene, 'utf8');
        const changed = hero.replace('Child:', 'WhileClosed:');
        writeFileSync(prefab, changed);
        await assetManager.refreshAssetOnly(prefab);
        await EditorProxy.open({ urlOrUUID: 'db://assets/Main.tscene' });
        const state = await EditorProxy.querySyncState();
        expect(state.dependencies).toMatchObject([{ sourceDigest: computeSourceDigest(changed) }]);
        expect(pathKey(state.dependencies[0].path)).toBe(pathKey(prefab));
        expect(await Rpc.getInstance().request('Node', 'queryNodeTree', [{ path: 'Hero/WhileClosed' }])).toBeTruthy();
        expect(readFileSync(scene, 'utf8')).toBe(before);
        await EditorProxy.close({ save: false });
    });

    it('undoes a component Apply on disk before undoing the preceding prefab Apply', async () => {
        const { assetManager } = await import('../../assets');
        const rpc = Rpc.getInstance();
        const source = join(assets, 'Widget.tprefab');
        const widget = 'format: tprefab\n\n.:\n  name: Widget\n  UITransform:\n    id: widget_transform\n    contentSize: [40, 20]\n';
        await assetManager.createAsset({ target: source, content: widget });
        await assetManager.createAsset({ target: join(assets, 'Widgets.tscene'), content: text.replaceAll('Hero', 'Widget') });
        await EditorProxy.open({ urlOrUUID: 'db://assets/Widgets.tscene' });
        await rpc.request('Node', 'createByType', [{ path: 'Widget', name: 'Mounted', nodeType: NodeType.EMPTY }]);
        await rpc.request('Undo', 'clearHistory', []);
        const apply = () => rpc.request('Prefab', 'applyPrefabChanges', [{ nodePath: 'Widget' }]);
        const save = jest.spyOn(assetManager, 'saveAsset').mockRejectedValueOnce(new TsceneSaveConflictError(source, 'saving'));
        try {
            await expect(apply()).rejects.toMatchObject({ code: 'SAVE_CONFLICT' });
            expect(save).toHaveBeenCalledTimes(1);
            expect(readFileSync(source, 'utf8')).toBe(widget);
            expect(await rpc.request('Undo', 'canUndo', [])).toBe(false);
            const child = await rpc.request('Node', 'queryNodeTree', [{ path: 'Widget/Mounted' }]);
            expect(child?.prefab.isAddedChild).toBe(true);
        } finally {
            save.mockRestore();
        }
        expect(await apply()).toBe(true);
        const applied = readFileSync(source, 'utf8');
        expect(applied).toContain('Mounted');
        expect(await rpc.request('Component', 'remove', [{ path: 'Widget/cc.UITransform' }])).toBe(true);
        const node = await rpc.request('Node', 'queryNodeTree', [{ path: 'Widget' }]);
        // This inspector operation belongs to the local prefab service, outside the session whitelist.
        const local = rpc as { request(module: 'Prefab', method: 'applyRemovedComponent', args: string[]): Promise<void> };
        const applyRemoval = () => local.request('Prefab', 'applyRemovedComponent', [node!.uuid, 'widget_transform']);
        const create = jest.spyOn(assetManager, 'createAsset').mockRejectedValueOnce(new TsceneSaveConflictError(source, 'saving'));
        try {
            await expect(applyRemoval()).rejects.toMatchObject({ code: 'SAVE_CONFLICT' });
            expect(create).toHaveBeenCalledTimes(1);
            expect(readFileSync(source, 'utf8')).toBe(applied);
        } finally {
            create.mockRestore();
        }
        await applyRemoval();
        const removed = readFileSync(source, 'utf8');
        expect(removed).not.toContain('UITransform');
        writeFileSync(source, removed + '\n');
        expect(await rpc.request('Undo', 'undo', [])).toMatchObject({ success: false, code: 'SAVE_CONFLICT' });
        expect(readFileSync(source, 'utf8')).toBe(removed + '\n');
        writeFileSync(source, removed);
        expect(await rpc.request('Undo', 'undo', [])).toMatchObject({ success: true });
        expect(readFileSync(source, 'utf8')).toBe(applied);
        expect(await rpc.request('Undo', 'undo', [])).toMatchObject({ success: true }); // instance removal
        expect(await rpc.request('Undo', 'undo', [])).toMatchObject({ success: true }); // prefab Apply
        expect(readFileSync(source, 'utf8')).toBe(widget);
        for (let i = 0; i < 3; i++) expect(await rpc.request('Redo', 'redo', [])).toMatchObject({ success: true });
        expect(readFileSync(source, 'utf8')).toBe(removed);
        await EditorProxy.close({ save: false });
    });

    it('reloads a replacement subtree and refuses a broken nested prefab without losing the old canvas', async () => {
        const { assetManager } = await import('../../assets');
        const nested = join(assets, 'Nested.tprefab');
        await assetManager.createAsset({ target: 'db://assets/Nested.tprefab', content: hero.replace('Hero', 'Nested') });
        const group = 'format: tprefab\n\n.:\n  name: Group\n\nInner:\n  instance: db://assets/Nested.tprefab\n  id: inner_instance\n';
        await assetManager.createAsset({ target: 'db://assets/Group.tprefab', content: group });
        await EditorProxy.open({ urlOrUUID: 'db://assets/Main.tscene' });
        const replacement = text.replace('Hero.tprefab', 'Group.tprefab');
        writeFileSync(scene, replacement);
        writeFileSync(prefab, 'format: invalid\n');
        await reload();
        const loaded = await EditorProxy.querySyncState();
        expect(loaded.dependencies.map(dep => pathKey(dep.path)).sort()).toEqual([join(assets, 'Group.tprefab'), nested].map(pathKey).sort());
        const updated = hero.replace('Hero', 'Nested').replace('Child:', 'Fresh:');
        writeFileSync(nested, updated);
        await reload();
        const before = await EditorProxy.querySyncState();
        expect(before.dependencies.find(dep => pathKey(dep.path) === pathKey(nested))?.sourceDigest).toBe(computeSourceDigest(updated));
        expect(await Rpc.getInstance().request('Node', 'queryNodeTree', [{ path: 'Hero/Inner/Fresh' }])).toBeTruthy();
        await EditorProxy.close({ save: false });
        const changedAgain = updated.replace('Fresh:', 'Newest:');
        writeFileSync(nested, changedAgain);
        await assetManager.refreshAssetOnly(nested);
        await EditorProxy.open({ urlOrUUID: 'db://assets/Main.tscene' });
        expect(await Rpc.getInstance().request('Node', 'queryNodeTree', [{ path: 'Hero/Inner/Newest' }])).toBeTruthy();
        const reopened = await EditorProxy.querySyncState();
        expect(reopened.dependencies.find(dep => pathKey(dep.path) === pathKey(nested))?.sourceDigest).toBe(computeSourceDigest(changedAgain));
        writeFileSync(nested, 'format: invalid\n');
        await expect(EditorProxy.reloadFromDisk()).resolves.toMatchObject({ ok: false, code: 'IMPORT_FAILED' });
        expect(await EditorProxy.querySyncState()).toEqual(reopened);
        await EditorProxy.close({ save: false });
    });

    it('advances editRevision for real scene edits and keeps it stable across read queries', async () => {
        const { assetManager } = await import('../../assets');
        const rpc = Rpc.getInstance();
        const rawRpc = rpc as unknown as { request(module: string, method: string, args: unknown[]): Promise<unknown> };
        const revPrefab = join(assets, 'RevBox.tprefab');
        const revScene = join(assets, 'RevMain.tscene');
        await assetManager.createAsset({
            target: revPrefab,
            content: 'format: tprefab\n\n.:\n  name: RevBox\n',
        });
        await assetManager.createAsset({
            target: revScene,
            content: 'format: tscene\n\n.:\n  name: RevMain\n\nRevBox:\n  instance: db://assets/RevBox.tprefab\n',
        });
        await EditorProxy.open({ urlOrUUID: 'db://assets/RevMain.tscene' });

        const readRev = async () => {
            const state = await EditorProxy.querySyncState() as { editRevision?: number; runtimeId?: string };
            expect(typeof state.runtimeId).toBe('string');
            expect(typeof state.editRevision).toBe('number');
            return state.editRevision!;
        };

        const assertAdvances = async (label: string, action: () => Promise<unknown>) => {
            const before = await readRev();
            await action();
            const after = await readRev();
            expect({ label, advanced: after > before }).toEqual({ label, advanced: true });
        };

        // Read-only query must not change editRevision
        const revBeforeQuery = await readRev();
        expect(await rpc.request('Node', 'queryNodeTree', [{ path: 'RevBox' }])).toBeTruthy();
        expect(await readRev()).toBe(revBeforeQuery);

        await assertAdvances('create node', () =>
            rpc.request('Node', 'createByType', [{ path: '/', name: 'Holder', nodeType: NodeType.EMPTY }]));
        await assertAdvances('create child node', () =>
            rpc.request('Node', 'createByType', [{ path: '/', name: 'Mover', nodeType: NodeType.EMPTY }]));
        await assertAdvances('set node property', () =>
            rawRpc.request('Node', 'setProperty', [{ nodePath: 'Mover', path: 'position', dump: { path: 'position', value: { x: 5, y: 6, z: 7 }, type: 'cc.Vec3' } }]));
        await assertAdvances('add component', () =>
            rpc.request('Component', 'add', [{ nodePath: 'Mover', component: 'cc.UITransform' }]));
        await assertAdvances('set component property', () =>
            rawRpc.request('Component', 'setProperty', [{ nodePath: 'Mover', path: '__comps__.0.priority', dump: { path: '__comps__.0.priority', value: 3, type: 'Number' } }]));
        await assertAdvances('move node', () =>
            rawRpc.request('Node', 'setParent', [{ paths: ['Mover'], parentPath: 'Holder' }]));
        await assertAdvances('delete node', () =>
            rpc.request('Node', 'delete', [{ path: 'Holder/Mover' }]));
        await assertAdvances('undo', () => rpc.request('Undo', 'undo', []));
        await assertAdvances('redo', () => rpc.request('Redo', 'redo', []));
        await assertAdvances('create prefab override child', () =>
            rpc.request('Node', 'createByType', [{ path: 'RevBox', name: 'Added', nodeType: NodeType.EMPTY }]));
        await assertAdvances('apply to prefab', () =>
            rpc.request('Prefab', 'applyPrefabChanges', [{ nodePath: 'RevBox' }]));

        await EditorProxy.close({ save: false });
    });

    it('cleanly reloads external child prefab edit without rejecting itself or flagging editedDuringSwap', async () => {
        const { assetManager } = await import('../../assets');
        const child = join(assets, 'CleanChild.tprefab');
        const main = join(assets, 'CleanMain.tscene');
        const childInit = 'format: tprefab\n\n.:\n  name: CleanChild\n\nLeaf:\n  position: [0, 0, 0]\n';
        await assetManager.createAsset({ target: child, content: childInit });
        await assetManager.createAsset({
            target: main,
            content: 'format: tscene\n\n.:\n  name: CleanMain\n\nCleanChild:\n  instance: db://assets/CleanChild.tprefab\n',
        });
        await EditorProxy.open({ urlOrUUID: 'db://assets/CleanMain.tscene' });

        writeFileSync(child, childInit.replace('Leaf:', 'RenamedLeaf:'));
        const res = await EditorProxy.reloadFromDisk({}) as any;
        expect(res).toMatchObject({ ok: true, code: 'OK' });
        expect(res.editedDuringSwap).toBeUndefined();
        const after = await EditorProxy.querySyncState();
        expect(after.dirty).toBe(false);
        expect(await Rpc.getInstance().request('Node', 'queryNodeTree', [{ path: 'CleanChild/RenamedLeaf' }])).toBeTruthy();

        await EditorProxy.close({ save: false });
    });

    it('rejects discardDirty reload with stale expectedCanvas, preserves edit, and succeeds with fresh state', async () => {
        const { assetManager } = await import('../../assets');
        const rpc = Rpc.getInstance();
        const rawRpc = rpc as unknown as { request(module: string, method: string, args: unknown[]): Promise<unknown> };
        const guarded = join(assets, 'Guarded.tscene');
        const initial = 'format: tscene\n\n.:\n  name: Guarded\n\nActor:\n  position: [1, 2, 3]\n';
        await assetManager.createAsset({ target: guarded, content: initial });
        await EditorProxy.open({ urlOrUUID: 'db://assets/Guarded.tscene' });

        const before = await EditorProxy.querySyncState() as any;
        expect(await rawRpc.request('Node', 'setProperty', [{
            nodePath: 'Actor',
            path: 'position',
            dump: { path: 'position', value: { x: 99, y: 2, z: 3 }, type: 'cc.Vec3' },
        }])).toBe(true);

        writeFileSync(guarded, initial.replace('[1, 2, 3]', '[4, 5, 6]'));
        const staleRes = await EditorProxy.reloadFromDisk({
            expectedUuid: before.uuid,
            discardDirty: true,
            expectedCanvas: {
                runtimeId: before.runtimeId,
                uuid: before.uuid,
                generation: before.generation,
                editRevision: before.editRevision,
            },
        } as any) as any;
        expect(staleRes).toMatchObject({ ok: false, code: 'DIRTY', reason: 'STALE_SNAPSHOT' });

        // Local property edit must still be preserved on canvas
        const actor = await rpc.request('Node', 'query', [{ path: 'Actor' }]) as any;
        expect(actor?.position?.value?.x).toBe(99);

        // Retry with fresh state succeeds and loads disk value
        const fresh = await EditorProxy.querySyncState() as any;
        const okRes = await EditorProxy.reloadFromDisk({
            expectedUuid: fresh.uuid,
            discardDirty: true,
            expectedCanvas: {
                runtimeId: fresh.runtimeId,
                uuid: fresh.uuid,
                generation: fresh.generation,
                editRevision: fresh.editRevision,
            },
        } as any);
        expect(okRes).toMatchObject({ ok: true, code: 'OK' });
        const reloadedActor = await rpc.request('Node', 'query', [{ path: 'Actor' }]) as any;
        expect(reloadedActor?.position?.value?.x).toBe(4);

        await EditorProxy.close({ save: false });
    });
});
