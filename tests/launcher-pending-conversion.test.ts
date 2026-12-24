import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { newConsole } from '../src/core/base/console';
import utils from '../src/core/base/utils';
import { configurationManager } from '../src/core/configuration';
import { ensureEngineParts } from '../src/core/engine/parts';
import { selectProjectEngine } from '../src/core/engine/selection';
import Launcher from '../src/core/launcher';
import * as packs from '../src/core/packs';
import project from '../src/core/project';
import * as ownership from '../src/core/project-backend/ownership';
import * as Configuration from '../src/lib/configuration/configuration';
import * as Project from '../src/lib/project/project';
import * as TScene from '../src/lib/tscene/tscene';

jest.mock('../src/server', () => ({ startServer: jest.fn(), stopServer: jest.fn() }));
jest.mock('../src/core/engine/selection', () => ({
    selectProjectEngine: jest.fn(async (_project: string, path: string) => ({ path })),
}));
jest.mock('../src/core/engine/parts', () => ({ ensureEngineParts: jest.fn(), describeEngineParts: () => ({ managed: false }) }));
jest.mock('../workflow/engine-compatibility', () => ({ checkEngineCompatibility: jest.fn() }));

const enginePath = resolve(__dirname, '../packages/engine');
const source = JSON.stringify([
    { __type__: 'cc.SceneAsset', _name: 'Main', scene: { __id__: 1 } },
    { __type__: 'cc.Scene', _name: 'Main', _children: [], autoReleaseAssets: false },
]);

describe('Launcher pending scene format conversion', () => {
    let root: string;
    let launcher: Launcher;
    const startAssets = jest.fn(async () => undefined);
    const progress = jest.fn();

    beforeEach(() => {
        jest.clearAllMocks();
        jest.spyOn(newConsole, 'init').mockImplementation(() => undefined);
        jest.spyOn(newConsole, 'record').mockImplementation(() => undefined);
        // Keep the real project leases and file access checks, without binding an HTTP port.
        jest.spyOn(Server.prototype, 'listen').mockImplementation(function (this: Server, ...args: unknown[]) {
            const ready = args.at(-1);
            if (typeof ready === 'function') ready();
            return this;
        });
        jest.spyOn(Server.prototype, 'address').mockReturnValue({ address: '127.0.0.1', family: 'IPv4', port: 12345 });
        // Exercise real ownership, configuration, conversion and project opening. Stop at the asset pack boundary.
        jest.spyOn(packs, 'loadPack').mockImplementation(async name => name === 'asset-pipeline' ? { start: startAssets } : undefined);
        root = realpathSync(mkdtempSync(join(tmpdir(), 'cocos-launcher-convert-')));
        mkdirSync(join(root, 'assets'));
        mkdirSync(join(root, 'settings'));
        writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'demo', type: '3d', version: '4.0.0' }));
        writeFileSync(join(root, 'settings/cocos.config.json'), JSON.stringify({ version: '1.0.0', sceneFormat: 'json' }));
        writeFileSync(join(root, 'assets/Main.scene'), source);
        writeFileSync(join(root, 'assets/Main.scene.meta'), JSON.stringify({
            ver: '1.1.50', importer: 'scene', uuid: '8f9f621e-600f-4ec4-b854-dfdbaa77e54b', userData: {},
        }));
        launcher = new Launcher(root, { enginePath, onConversionProgress: progress });
    });

    afterEach(async () => {
        await launcher.close();
        jest.restoreAllMocks();
        utils.Path.unregister('project');
        configurationManager.reset();
        TScene.clearProjectFormatModeCache(root);
        rmSync(root, { recursive: true, force: true });
    });

    it('awaits the host after committing under ownership and before opening the project or starting import packs', async () => {
        const request = TScene.requestProjectFormatConversion(root, { to: 'text' });
        const acquire = jest.spyOn(ownership, 'ensureProjectOwnership');
        const initialize = jest.spyOn(configurationManager, 'initialize');
        const open = jest.spyOn(project, 'open');
        const hostReady = jest.fn();
        await launcher.startup(undefined, {
            async onPendingConversionResult(result) {
                await new Promise<void>(resolve => setImmediate(resolve));
                hostReady(result, existsSync(join(root, 'assets/Main.tscene')), TScene.getPendingProjectFormatConversion(root));
            },
        });

        const stages = [
            acquire, initialize, jest.mocked(selectProjectEngine), progress, hostReady,
            open, jest.mocked(ensureEngineParts), startAssets,
        ];
        const order = stages.map(spy => spy.mock.invocationCallOrder[0]);
        expect(order).toEqual([...order].sort((a, b) => a - b));
        expect(acquire).toHaveBeenCalledWith(root, 'initialize');
        expect(progress).toHaveBeenCalledWith(expect.objectContaining({ phase: 'complete' }));
        expect(hostReady).toHaveBeenCalledWith(launcher.pendingConversionResult, true, null);
        expect(launcher.pendingConversionResult).toMatchObject({ outcome: 'committed', request, requestCleared: true });
        expect(startAssets).toHaveBeenCalledTimes(1);
        await Configuration.save(true, 'project');
        expect(JSON.parse(readFileSync(join(root, 'settings/cocos.config.json'), 'utf8')).sceneFormat).toBe('text');
        expect((await Project.getInfo()).sceneFormat).toBe('text');
    });

    it('leaves the request pending if the launcher cannot acquire ownership', async () => {
        const request = TScene.requestProjectFormatConversion(root, { to: 'text' });
        jest.spyOn(ownership, 'ensureProjectOwnership').mockRejectedValueOnce(new Error('ownership denied'));
        await expect(launcher.import()).rejects.toThrow('ownership denied');
        expect(TScene.getPendingProjectFormatConversion(root)).toEqual(request);
        expect(progress).not.toHaveBeenCalled();
        expect(startAssets).not.toHaveBeenCalled();
    });

    it('does not rewrite a project while another backend can write to it', async () => {
        const peer = await ownership.ProjectBackendLease.acquire(root);
        try {
            TScene.requestProjectFormatConversion(root, { to: 'text' });
            await launcher.import();
            expect(launcher.pendingConversionResult).toMatchObject({
                outcome: 'blocked-preflight', requestCleared: true,
                result: { committed: false, message: expect.stringContaining('exclusive access') },
            });
            expect(readFileSync(join(root, 'assets/Main.scene'), 'utf8')).toBe(source);
            expect((await Project.getInfo()).sceneFormat).toBe('json');
        } finally {
            await peer.release();
        }
    });

    it('excludes new backend writers for the duration of offline conversion', async () => {
        await ownership.withProjectConversionAccess(root, async () => {
            await expect(ownership.ProjectBackendLease.acquire(root)).rejects.toMatchObject({ code: 'PROJECT_BUSY' });
        });
        await launcher.import();
        expect(startAssets).toHaveBeenCalledTimes(1);
    });

    it('allows conversion after Configuration.init but blocks it once import has started writers', async () => {
        await Configuration.init(root);
        TScene.requestProjectFormatConversion(root, { to: 'text' });
        await expect(TScene.consumePendingProjectFormatConversion(root, { enginePath })).resolves.toMatchObject({ outcome: 'committed' });
        await launcher.import();
        TScene.requestProjectFormatConversion(root, { to: 'json' });
        await expect(TScene.consumePendingProjectFormatConversion(root, { enginePath })).resolves.toMatchObject({
            outcome: 'blocked-preflight', requestCleared: true, result: { committed: false },
        });
        expect((await Project.getInfo()).sceneFormat).toBe('text');
        expect(existsSync(join(root, 'assets/Main.tscene'))).toBe(true);
    });

    it('reports a blocked preflight to import callers and continues with the original format', async () => {
        writeFileSync(join(root, 'assets/Bad.tscene'), 'invalid');
        TScene.requestProjectFormatConversion(root, { to: 'text' });
        const report = jest.fn();
        await launcher.import({ onPendingConversionResult: report });
        expect(report).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'blocked-preflight', requestCleared: true }));
        expect(report.mock.invocationCallOrder[0]).toBeLessThan(startAssets.mock.invocationCallOrder[0]);
        expect(launcher.pendingConversionResult).toBe(report.mock.calls[0][0]);
        expect((await Project.getInfo()).sceneFormat).toBe('json');
        expect(readFileSync(join(root, 'assets/Main.scene'), 'utf8')).toBe(source);
    });

    it('never treats a config edit alone as a request to rewrite assets', async () => {
        writeFileSync(join(root, 'settings/cocos.config.json'), JSON.stringify({ version: '1.0.0', sceneFormat: 'text' }));
        const report = jest.fn();
        await launcher.import({ onPendingConversionResult: report });
        expect(startAssets).toHaveBeenCalledTimes(1);
        expect(launcher.pendingConversionResult).toBeNull();
        expect(progress).not.toHaveBeenCalled();
        expect(report).not.toHaveBeenCalled();
        expect(readFileSync(join(root, 'assets/Main.scene'), 'utf8')).toBe(source);
        expect(existsSync(join(root, 'assets/Main.tscene'))).toBe(false);
    });
});
