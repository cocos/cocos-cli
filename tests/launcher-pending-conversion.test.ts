import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { mockOfflineProjectServices } from './helpers/offline-project-services';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import utils from '../src/core/base/utils';
import { configurationManager, configurationRegistry } from '../src/core/configuration';
import { MessageType } from '../src/core/configuration/script/interface';
import { ensureEngineParts } from '../src/core/engine/parts';
import { selectProjectEngine } from '../src/core/engine/selection';
import Launcher from '../src/core/launcher';
import project from '../src/core/project';
import * as ownership from '../src/core/project-backend/ownership';
import * as conversion from '../src/core/tscene/convert';
import * as pending from '../src/core/tscene/pending-conversion';
import * as Configuration from '../src/lib/configuration/configuration';
import * as Project from '../src/lib/project/project';
import * as TScene from '../src/lib/tscene/tscene';

jest.mock('../src/core/engine/selection', () => ({
    selectProjectEngine: jest.fn(async (_project: string, path: string) => ({ path })),
}));
jest.mock('../src/core/engine/parts', () => ({ ensureEngineParts: jest.fn(), describeEngineParts: () => ({ managed: false }) }));
// The TScene facade also calls the selector and consumes its compatibility result.
jest.mock('../workflow/engine-compatibility', () => ({
    checkEngineCompatibility: jest.fn(() => ({ experimental: false })),
}));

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
        mockOfflineProjectServices(startAssets);
        const rawRoot = realpathSync.native(mkdtempSync(join(tmpdir(), 'cocos-launcher-convert-')));
        root = process.platform === 'win32' ? rawRoot.toLowerCase() : rawRoot;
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
        // reset() clears configuration values but leaves initialize()'s listeners registered.
        configurationRegistry.off(MessageType.Registry, configurationManager['onRegistryConfigurationBind']);
        configurationRegistry.off(MessageType.UnRegistry, configurationManager['onUnRegistryConfigurationBind']);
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
        expect(acquire).toHaveBeenCalledWith(root, 'initialize', expect.any(Symbol));
        expect(progress).toHaveBeenCalledWith(expect.objectContaining({ phase: 'complete' }));
        expect(hostReady).toHaveBeenCalledWith(launcher.pendingConversionResult, true, null);
        expect(launcher.pendingConversionResult).toMatchObject({ outcome: 'committed', request, requestCleared: true });
        expect(startAssets).toHaveBeenCalledTimes(1);
        await Configuration.save(true, 'project');
        expect(JSON.parse(readFileSync(join(root, 'settings/cocos.config.json'), 'utf8')).sceneFormat).toBe('text');
        expect((await Project.getInfo()).sceneFormat).toBe('text');
    });

    it('rechecks recovery when another consumer has already claimed the request', async () => {
        TScene.requestProjectFormatConversion(root, { to: 'text' });
        const journal = join(root, 'temp/tscene-convert-journal-peer.json');
        jest.spyOn(pending, 'claimPendingConversion').mockImplementationOnce(() => {
            TScene.cancelPendingProjectFormatConversion(root);
            writeFileSync(journal, '{');
            return null;
        });
        await expect(launcher.import()).rejects.toMatchObject({ code: 'CONVERSION_RECOVERY_REQUIRED' });
        expect(launcher.pendingConversionResult?.startup.recovery?.journalPath).toBe(journal);
        expect(startAssets).not.toHaveBeenCalled();
    });

    it('reports a concurrent conversion before opening the project when the claim is lost', async () => {
        TScene.requestProjectFormatConversion(root, { to: 'text' });
        const open = jest.spyOn(project, 'open');
        jest.spyOn(pending, 'claimPendingConversion').mockImplementationOnce(() => {
            TScene.cancelPendingProjectFormatConversion(root);
            writeFileSync(join(root, 'temp/.cocos-cli-project-access', `conversion-${process.pid}-peer`), '');
            writeFileSync(join(root, 'temp/tscene-convert-journal-peer.json'), '{}');
            return null;
        });
        await expect(launcher.import()).rejects.toMatchObject({ code: 'PROJECT_CONVERTING' });
        expect(launcher.pendingConversionResult?.startup).toEqual({
            action: 'block', reason: 'project-converting', message: expect.stringContaining('PROJECT_CONVERTING'),
        });
        expect(open).not.toHaveBeenCalled();
        expect(startAssets).not.toHaveBeenCalled();
    });

    it('leaves the request pending if the launcher cannot acquire ownership', async () => {
        const request = TScene.requestProjectFormatConversion(root, { to: 'text' });
        jest.spyOn(ownership, 'ensureProjectOwnership').mockRejectedValueOnce(new Error('ownership denied'));
        await expect(launcher.import()).rejects.toThrow('ownership denied');
        expect(TScene.getPendingProjectFormatConversion(root)).toEqual(request);
        expect(progress).not.toHaveBeenCalled();
        expect(startAssets).not.toHaveBeenCalled();
    });

    it.each([false, true])('blocks recovery before Project.open and AssetDB (new request queued %s)', async queued => {
        const request = queued ? TScene.requestProjectFormatConversion(root, { to: 'text' }) : null;
        mkdirSync(join(root, 'temp'), { recursive: true });
        const journal = join(root, 'temp/tscene-convert-journal-interrupted.json');
        writeFileSync(journal, '{}');
        const open = jest.spyOn(project, 'open');
        const report = jest.fn();
        await expect(launcher.startup(undefined, { onPendingConversionResult: report })).rejects.toMatchObject({
            code: 'CONVERSION_RECOVERY_REQUIRED',
        });
        expect(report).toHaveBeenCalledWith(expect.objectContaining({
            request: null, outcome: 'failed', requestCleared: false,
            result: expect.objectContaining({ journalPath: journal }),
            startup: expect.objectContaining({ action: 'block', reason: 'recovery-required' }),
        }));
        expect(TScene.getPendingProjectFormatConversion(root)).toEqual(request);
        expect(progress).not.toHaveBeenCalled();
        expect(open).not.toHaveBeenCalled();
        expect(startAssets).not.toHaveBeenCalled();
        expect(readFileSync(journal, 'utf8')).toBe('{}');
        expect(await ownership.currentProjectOwnership()).toBeUndefined();
        expect(readdirSync(join(root, 'temp/.cocos-cli-project-access'))).toEqual([]);
    });

    it.each([
        { backupDir: 'temp/backup' },
        { writtenFiles: ['assets/Main.tscene'] },
        { migration: { scope: 'project' as const, dryRun: false, rekeyed: false, updatedFiles: [], writtenFiles: ['assets/Main.tscene'] } },
    ])('blocks import after a failed commit with surviving recovery data %j', async recovery => {
        TScene.requestProjectFormatConversion(root, { to: 'text' });
        jest.spyOn(conversion, 'convertAssets').mockImplementationOnce((_target, args) => {
            args.onProgress?.({ phase: 'committing' });
            return { committed: false, status: 'error', files: [], diagnostics: [], ...recovery };
        });
        await expect(launcher.import()).rejects.toMatchObject({ code: 'CONVERSION_RECOVERY_REQUIRED' });
        expect(startAssets).not.toHaveBeenCalled();
        expect(await ownership.currentProjectOwnership()).toBeUndefined();
    });

    it.each(['getPendingProjectFormatConversion', 'claimPendingConversion'] as const)(
        'reports a failure in %s without clearing the request or aborting startup', async operation => {
            const request = TScene.requestProjectFormatConversion(root, { to: 'text' });
            jest.spyOn(pending, operation).mockImplementationOnce(() => { throw new Error('request unavailable'); });
            const report = jest.fn();
            await launcher.startup(undefined, { onPendingConversionResult: report });
            expect(report).toHaveBeenCalledWith(expect.objectContaining({
                outcome: 'failed', requestCleared: false,
                startup: expect.objectContaining({ action: 'continue', reason: 'error' }),
                result: expect.objectContaining({ committed: false, message: expect.stringContaining('request unavailable') }),
            }));
            expect(launcher.pendingConversionResult).toBe(report.mock.calls[0][0]);
            expect(TScene.getPendingProjectFormatConversion(root)).toEqual(request);
            expect(startAssets).toHaveBeenCalledTimes(1);
            expect(progress).not.toHaveBeenCalled();
        },
    );

    it('keeps the launcher lease reserved while awaiting the host before Project.open', async () => {
        TScene.requestProjectFormatConversion(root, { to: 'text' });
        const attempts: TScene.ConvertResult[] = [];
        const report = jest.fn(async () => {
            const replacement = TScene.requestProjectFormatConversion(root, { to: 'json' });
            attempts.push(TScene.convertProject(root, { enginePath, to: 'json' }));
            await expect(TScene.consumePendingProjectFormatConversion(root, { enginePath })).resolves.toMatchObject({
                outcome: 'blocked-preflight', requestCleared: false, result: { committed: false },
            });
            expect(TScene.getPendingProjectFormatConversion(root)).toEqual(replacement);
        });
        await launcher.import({
            onConversionProgress(event) {
                if (event.phase === 'complete') attempts.push(TScene.convertProject(root, { enginePath, to: 'json' }));
            },
            onPendingConversionResult: report,
        });
        expect(report).toHaveBeenCalledTimes(1);
        expect(attempts).toHaveLength(2);
        for (const attempt of attempts) {
            expect(attempt).toMatchObject({ committed: false, status: 'error', message: expect.stringContaining('PROJECT_BUSY') });
        }
        expect((await Project.getInfo()).sceneFormat).toBe('text');
    });

    it('does not rewrite a project while another backend can write to it', async () => {
        const peer = await ownership.ProjectBackendLease.acquire(root);
        try {
            const request = TScene.requestProjectFormatConversion(root, { to: 'text' });
            await launcher.import();
            expect(launcher.pendingConversionResult).toMatchObject({
                outcome: 'blocked-preflight', requestCleared: false,
                result: { committed: false, message: expect.stringContaining('exclusive access') },
            });
            expect(TScene.getPendingProjectFormatConversion(root)).toEqual(request);
            expect(readFileSync(join(root, 'assets/Main.scene'), 'utf8')).toBe(source);
            expect((await Project.getInfo()).sceneFormat).toBe('json');
        } finally {
            await peer.release();
        }
    });

    it('excludes new backend writers for the duration of offline conversion', async () => {
        await ownership.withProjectConversionAccess(root, async () => {
            await expect(ownership.ProjectBackendLease.acquire(root)).rejects.toMatchObject({ code: 'PROJECT_CONVERTING' });
        });
        await launcher.import();
        expect(startAssets).toHaveBeenCalledTimes(1);
    });

    it('allows conversion after Configuration.init but blocks it once import has started writers', async () => {
        await Configuration.init(root);
        expect(TScene.convertProject(root, { enginePath, to: 'json' })).toMatchObject({ alreadySatisfied: true, status: 'ok' });
        TScene.requestProjectFormatConversion(root, { to: 'text' });
        await expect(TScene.consumePendingProjectFormatConversion(root, { enginePath })).resolves.toMatchObject({ outcome: 'committed' });
        await launcher.import();
        expect(TScene.convertProject(root, { enginePath, to: 'json' })).toMatchObject({
            committed: false, status: 'error', message: expect.stringContaining('PROJECT_BUSY'),
        });
        const request = TScene.requestProjectFormatConversion(root, { to: 'json' });
        await expect(TScene.consumePendingProjectFormatConversion(root, { enginePath })).resolves.toMatchObject({
            outcome: 'blocked-preflight', requestCleared: false, result: { committed: false },
        });
        expect(TScene.getPendingProjectFormatConversion(root)).toEqual(request);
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
