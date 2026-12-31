import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { mockOfflineProjectServices } from './helpers/offline-project-services';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Configuration, Project, TScene } from '../src/lib';

const enginePath = resolve(__dirname, '../packages/engine');
const previewOptions = { enginePath, to: 'text', requireComplete: true, dryRun: true } as const;
const empty = { scenes: 0, prefabs: 0, references: 0, referenceFiles: 0, metaFiles: 0, configFiles: 0, configOnly: false };

describe('public scene conversion startup contract', () => {
    let root: string;
    let config: string;
    let source: string;
    let target: string;

    beforeEach(() => {
        root = realpathSync.native(mkdtempSync(join(tmpdir(), 'cocos-public-conversion-')));
        mkdirSync(join(root, 'settings'));
        mkdirSync(join(root, 'assets'));
        config = join(root, 'settings/cocos.config.json');
        source = join(root, 'assets/Main.scene');
        target = join(root, 'assets/Main.tscene');
        writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'demo', type: '3d', version: '4.0.0' }));
        writeFileSync(config, JSON.stringify({ version: '1.0.0', sceneFormat: 'json' }));
    });

    afterEach(() => {
        jest.restoreAllMocks();
        TScene.clearProjectFormatModeCache(root);
        rmSync(root, { recursive: true, force: true });
    });

    function scene(name = 'Main') {
        const file = join(root, 'assets', name + '.scene');
        writeFileSync(file, JSON.stringify([
            { __type__: 'cc.SceneAsset', _name: name, scene: { __id__: 1 } },
            { __type__: 'cc.Scene', _name: name, _children: [], autoReleaseAssets: false },
        ]));
        const uuid = name === 'Main' ? '8f9f621e-600f-4ec4-b854-dfdbaa77e54b' : '8f9f621e-600f-4ec4-b854-dfdbaa77e54c';
        writeFileSync(file + '.meta', JSON.stringify({ importer: 'scene', uuid }));
    }

    function preview() {
        const result = TScene.convertProject(root, previewOptions);
        expect(result).toMatchObject({ committed: false, status: 'ok', migration: {
            scope: 'project', dryRun: true, planId: expect.stringMatching(/^[0-9a-f]{64}$/),
        } });
        return result.migration!;
    }

    it('previews, confirms and opens the converted project using the public SDK', async () => {
        scene();
        const prefab = join(root, 'assets/Enemy.prefab');
        writeFileSync(prefab, JSON.stringify([
            { __type__: 'cc.Prefab', _name: 'Enemy', data: { __id__: 1 } },
            { __type__: 'cc.Node', _name: 'Enemy', _children: [], _components: [], _prefab: { __id__: 2 } },
            { __type__: 'cc.PrefabInfo', root: { __id__: 1 }, asset: { __id__: 0 }, fileId: 'enemyRootFileId123456' },
        ]));
        writeFileSync(prefab + '.meta', JSON.stringify({ importer: 'prefab', uuid: 'bbbb1111-2222-4333-8444-555566667777' }));
        const refs = join(root, 'assets/refs.anim');
        writeFileSync(refs, JSON.stringify(['db://assets/Main.scene', 'db://assets/Enemy.prefab', 'db://assets/Main.scene']));
        const plan = preview();
        expect(plan.summary).toEqual({ scenes: 1, prefabs: 1, references: 3, referenceFiles: 1, metaFiles: 0, configFiles: 1, configOnly: false });
        expect(preview().planId).toBe(plan.planId);
        const request = TScene.requestProjectFormatConversion(root, { to: 'text', expectedPlanId: plan.planId });
        expect(TScene.getPendingProjectFormatConversion(root)?.expectedPlanId).toBe(plan.planId);
        expect(existsSync(target)).toBe(false);

        mockOfflineProjectServices();
        await Configuration.init(root);
        try {
            const phases: TScene.ConvertProgressPhase[] = [];
            const result = await TScene.consumePendingProjectFormatConversion(root, { enginePath, onProgress: e => phases.push(e.phase) });
            expect(result).toMatchObject({
                request, requestCleared: true, outcome: 'committed', startup: { action: 'continue', reason: 'committed' },
                result: { committed: true, migration: { planId: plan.planId, summary: plan.summary, dryRun: false } },
            });
            expect(phases).toEqual(expect.arrayContaining(['preflight', 'committing', 'complete']));
            expect(JSON.parse(readFileSync(refs, 'utf8'))).toEqual(['db://assets/Main.tscene', 'db://assets/Enemy.tprefab', 'db://assets/Main.tscene']);
            expect(TScene.getConversionStartupDisposition(result)).toEqual(result!.startup);
            expect(TScene.getConversionStartupDisposition(await TScene.consumePendingProjectFormatConversion(root)))
                .toEqual({ action: 'continue', reason: 'clean' });
            await Project.init(root);
            expect((await Project.getInfo()).sceneFormat).toBe('text');
        } finally {
            await Project.close().catch(() => undefined);
        }
    });

    it('requires confirmation again when another scene appears before restart', async () => {
        scene();
        const { planId } = preview();
        TScene.requestProjectFormatConversion(root, { to: 'text', expectedPlanId: planId });
        scene('Extra');
        const before = [source, source + '.meta', config].map(file => readFileSync(file));
        const onProgress = jest.fn();
        const result = await TScene.consumePendingProjectFormatConversion(root, { enginePath, onProgress });
        expect(result).toMatchObject({
            outcome: 'blocked-preflight', requestCleared: true,
            startup: { action: 'continue', reason: 'blocked-preflight', message: expect.stringMatching(/^STALE_CONVERSION_PLAN:/) },
            result: { committed: false, status: 'error', migration: {
                stalePlan: true, expectedPlanId: planId, planId: preview().planId, scope: 'project', dryRun: false,
                rekeyed: false, summary: { scenes: 2 }, updatedFiles: ['settings/cocos.config.json'],
            } },
        });
        expect(onProgress).not.toHaveBeenCalledWith(expect.objectContaining({ phase: 'committing' }));
        expect([source, source + '.meta', config].map(file => readFileSync(file))).toEqual(before);
        expect(existsSync(target)).toBe(false);
        expect(existsSync(join(root, 'assets/Extra.tscene'))).toBe(false);
        expect(TScene.checkProjectFormatConversionRecovery(root)).toBeNull();
    });

    it('binds source bytes, quantization, reference rewrites and configuration edits to the preview', () => {
        scene();
        const original = preview();
        expect(TScene.convertProject(root, { ...previewOptions, quantize: true }).migration?.planId).not.toBe(original.planId);
        writeFileSync(source, readFileSync(source, 'utf8') + '\n');
        const changed = preview();
        expect(changed.planId).not.toBe(original.planId);
        writeFileSync(config, JSON.stringify({ sceneFormat: 'json', scenes: ['db://assets/Main.scene', 'db://assets/Main.scene'] }));
        const refs = preview();
        expect(refs.summary).toMatchObject({ references: 2, referenceFiles: 1, configFiles: 1 });
        expect(refs.planId).not.toBe(changed.planId);
        writeFileSync(config, JSON.stringify({ sceneFormat: 'text', scenes: ['db://assets/Main.scene', 'db://assets/Main.scene'] }));
        expect(preview().planId).not.toBe(refs.planId);
    });

    it('requires a new plan when a referenced asset loses its alias or its staged metadata changes', () => {
        scene();
        const image = join(root, 'assets/hero.png');
        const uuid = '11111111-1111-4111-8111-111111111111';
        const frame = uuid + '@spriteFrame';
        const meta = {
            importer: 'image', uuid,
            subMetas: { spriteFrame: { id: 'spriteFrame', name: 'spriteFrame', importer: 'sprite-frame', uuid: frame } },
        };
        writeFileSync(image, 'image');
        writeFileSync(image + '.meta', JSON.stringify({ ...meta, userData: { alias: 'hero' } }));
        const data = JSON.parse(readFileSync(source, 'utf8'));
        data[1]._components = [{ __id__: 2 }];
        data.push({ __type__: 'cc.Sprite', node: { __id__: 1 }, _spriteFrame: { __uuid__: frame } });
        writeFileSync(source, JSON.stringify(data));
        const original = preview();
        expect(original.summary?.metaFiles).toBe(0);
        writeFileSync(image + '.meta', JSON.stringify(meta));
        const changed = preview();
        expect(changed.summary?.metaFiles).toBe(1);
        expect(changed.planId).not.toBe(original.planId);
        expect(preview().planId).toBe(changed.planId);
        expect(TScene.convertProject(root, { enginePath, expectedPlanId: original.planId })).toMatchObject({
            committed: false, message: expect.stringMatching(/^STALE_CONVERSION_PLAN:/),
            migration: { planId: changed.planId, stalePlan: true, summary: { metaFiles: 1 } },
        });
        writeFileSync(image + '.meta', JSON.stringify(meta, null, 2));
        expect(TScene.convertProject(root, { enginePath, expectedPlanId: changed.planId })).toMatchObject({
            committed: false, migration: { stalePlan: true, summary: { metaFiles: 1 } },
        });
        expect(existsSync(target)).toBe(false);
        expect(readFileSync(image + '.meta', 'utf8')).toBe(JSON.stringify(meta, null, 2));
    });

    it.each([true, false])('rejects expectedPlanId outside a whole-project migration (inPlace %s)', inPlace => {
        scene();
        const out = join(root, 'out.tscene');
        const result = TScene.convert(root, {
            enginePath, inPlace, target: 'assets/Main.scene', expectedPlanId: 'unexpected', out: inPlace ? undefined : out,
        });
        expect(result).toMatchObject({
            committed: false, status: 'error',
            message: 'expectedPlanId is only supported for whole-project in-place conversions',
        });
        expect(existsSync(source)).toBe(true);
        expect(existsSync(target)).toBe(false);
        expect(existsSync(out)).toBe(false);
        expect(existsSync(join(root, 'temp'))).toBe(false);
    });

    it('counts legacy scenes and reference-only config edits in both directions', () => {
        scene();
        const legacy = join(root, 'assets/Main.fire');
        fs.renameSync(source, legacy);
        fs.renameSync(source + '.meta', legacy + '.meta');
        const build = join(root, 'build-config.json');
        writeFileSync(build, JSON.stringify(['db://assets/Main.fire', 'db://assets/Main.fire@sub']));
        const plan = preview();
        expect(plan.summary).toEqual({ ...empty, scenes: 1, references: 2, referenceFiles: 1, configFiles: 2 });
        expect(TScene.convertProject(root, { enginePath, expectedPlanId: plan.planId }).committed).toBe(true);
        const reverse = TScene.convertProject(root, { ...previewOptions, to: 'json' });
        expect(reverse.migration?.summary).toEqual(plan.summary);
        expect(TScene.convertProject(root, { enginePath, to: 'json', expectedPlanId: reverse.migration!.planId }))
            .toMatchObject({ committed: true, migration: { summary: plan.summary, planId: reverse.migration!.planId } });
        expect(JSON.parse(readFileSync(build, 'utf8'))).toEqual(['db://assets/Main.scene', 'db://assets/Main.scene@sub']);
    });

    it('blocks a second restart after claim and leaves the journal, partial files and any newer request alone', async () => {
        scene();
        TScene.requestProjectFormatConversion(root, { to: 'text' });
        TScene.cancelPendingProjectFormatConversion(root);
        const journalPath = join(root, 'temp/tscene-convert-journal-1-2.json');
        const backupDir = join(root, 'temp/tscene-convert-backup-1-2');
        const journal = JSON.stringify({ version: 1, status: 'pending', backupDir, plan: [{ from: source, to: target }] });
        writeFileSync(journalPath, journal);
        mkdirSync(backupDir);
        writeFileSync(target, 'partial');
        const recovery: TScene.ProjectFormatConversionRecovery = { journalPath, backupDir, writtenFiles: [target] };
        expect(TScene.checkProjectFormatConversionRecovery(root)).toEqual(recovery);
        const onProgress = jest.fn();
        for (const queued of [false, true]) {
            const request = queued ? TScene.requestProjectFormatConversion(root, { to: 'text' }) : null;
            const result = await TScene.consumePendingProjectFormatConversion(root, { onProgress });
            expect(result).toMatchObject({
                outcome: 'failed', request: null, requestCleared: false,
                result: { ...recovery, committed: false, status: 'error', diagnostics: [], files: [], message: expect.stringMatching(/^CONVERSION_RECOVERY_REQUIRED:/) },
                startup: { action: 'block', reason: 'recovery-required', recovery },
            });
            expect(TScene.getPendingProjectFormatConversion(root)).toEqual(request);
        }
        expect(onProgress).not.toHaveBeenCalled();
        expect(readFileSync(journalPath, 'utf8')).toBe(journal);
        expect(readFileSync(target, 'utf8')).toBe('partial');
        rmSync(journalPath);
        expect(TScene.checkProjectFormatConversionRecovery(root)).toEqual({ backupDir });
        expect(TScene.convertProject(root, { enginePath })).toMatchObject({ committed: false, backupDir });
        await expect(TScene.consumePendingProjectFormatConversion(root)).resolves.toMatchObject({
            startup: { action: 'block', reason: 'recovery-required', recovery: { backupDir } },
        });
    });

    it('finds surviving destinations through a project symlink and excludes paths outside assets', () => {
        const linked = join(root, 'linked');
        fs.symlinkSync(root, linked, 'junction');
        mkdirSync(join(root, 'temp'));
        writeFileSync(target, 'partial');
        writeFileSync(target + '.meta', '{}');
        const journalPath = join(linked, 'temp/tscene-convert-journal-interrupted.json');
        const to = join(linked, 'assets/Main.tscene');
        writeFileSync(journalPath, JSON.stringify({ status: 'pending', plan: [{ to }, { to: config }] }));
        expect(TScene.checkProjectFormatConversionRecovery(linked)).toEqual({ journalPath, writtenFiles: [to, to + '.meta'] });
    });

    it('ignores only the committed run after a crash before cleanup', async () => {
        const temp = join(root, 'temp');
        const backupDir = join(temp, 'tscene-convert-backup-a');
        mkdirSync(backupDir, { recursive: true });
        writeFileSync(target, 'live');
        writeFileSync(target + '.meta', '{}');
        writeFileSync(join(temp, 'tscene-convert-journal-a.json'), JSON.stringify({
            status: 'committed', backupDir, plan: [{ to: target }], writtenFiles: [target, target + '.meta'],
        }));
        expect(TScene.checkProjectFormatConversionRecovery(root)).toBeNull();
        expect(TScene.getConversionStartupDisposition(await TScene.consumePendingProjectFormatConversion(root)))
            .toEqual({ action: 'continue', reason: 'clean' });
        const journalPath = join(temp, 'tscene-convert-journal-b.json');
        writeFileSync(journalPath, '{');
        expect(TScene.checkProjectFormatConversionRecovery(root)).toEqual({ journalPath });
        expect(readFileSync(target, 'utf8')).toBe('live');
    });

    it('publishes committed status before backup cleanup even if removal stays busy', async () => {
        scene();
        TScene.requestProjectFormatConversion(root, { to: 'text' });
        const remove = fs.rmSync;
        const cleanup = jest.spyOn(fs, 'rmSync').mockImplementation((path, options) => {
            if (String(path).includes('tscene-convert-backup-')) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
            remove(path, options);
        });
        const result = await TScene.consumePendingProjectFormatConversion(root, { enginePath });
        expect(result?.startup).toEqual({ action: 'continue', reason: 'committed' });
        const { journalPath, backupDir } = result!.result;
        expect(cleanup).toHaveBeenCalledWith(backupDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 25 });
        expect(JSON.parse(readFileSync(journalPath!, 'utf8')).status).toBe('committed');
        expect(existsSync(backupDir!)).toBe(true);
        expect(TScene.checkProjectFormatConversionRecovery(root)).toBeNull();
        expect(TScene.getConversionStartupDisposition(await TScene.consumePendingProjectFormatConversion(root)))
            .toEqual({ action: 'continue', reason: 'clean' });
        expect(existsSync(target)).toBe(true);
        expect(existsSync(target + '.meta')).toBe(true);
    });

    it('reports the same unrestored edit and surviving destination on both startups', async () => {
        scene();
        TScene.requestProjectFormatConversion(root, { to: 'text' });
        const { renameSync, writeFileSync } = fs;
        jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            if (from === source || from === target + '.meta') throw new Error('move failed');
            renameSync(from, to);
        });
        jest.spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
            if (file === config) throw new Error('cannot restore config');
            writeFileSync(file, data, options);
        });
        const first = await TScene.consumePendingProjectFormatConversion(root, { enginePath });
        const recovery = first?.startup.recovery;
        expect(recovery).toEqual({
            journalPath: expect.any(String), backupDir: expect.any(String),
            writtenFiles: expect.arrayContaining([config, target + '.meta']),
        });
        expect(JSON.parse(readFileSync(recovery!.journalPath!, 'utf8')).writtenFiles).toEqual(recovery!.writtenFiles);
        const restart = await TScene.consumePendingProjectFormatConversion(root);
        expect(restart?.startup.recovery).toEqual(recovery);
    });

    it.each([false, true])('reports the safety of a failed write (rollback interrupted %s)', async interrupted => {
        scene();
        TScene.requestProjectFormatConversion(root, { to: 'text' });
        const rename = fs.renameSync;
        jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            if (from === source || (interrupted && from === target + '.meta')) throw new Error('move failed');
            rename(from, to);
        });
        const result = await TScene.consumePendingProjectFormatConversion(root, { enginePath });
        expect(result?.outcome).toBe('failed');
        expect(TScene.getConversionStartupDisposition(result)).toMatchObject(interrupted
            ? { action: 'block', reason: 'recovery-required', recovery: { journalPath: expect.any(String), backupDir: expect.any(String) } }
            : { action: 'continue', reason: 'rolled-back' });
        expect(Boolean(TScene.checkProjectFormatConversionRecovery(root))).toBe(interrupted);
    });

    it('confirms configuration-only and already-satisfied plans, including stale no-op plans', async () => {
        const plan = preview();
        expect(plan.summary).toEqual({ ...empty, configFiles: 1, configOnly: true });
        expect(TScene.convertProject(root, { enginePath, expectedPlanId: 'old' })).toMatchObject({
            committed: false, migration: { stalePlan: true, planId: plan.planId },
        });
        expect(TScene.convertProject(root, { enginePath, expectedPlanId: plan.planId })).toMatchObject({
            committed: true, migration: { planId: plan.planId, summary: plan.summary },
        });
        const satisfied = preview();
        expect(satisfied.summary).toEqual(empty);
        expect(TScene.convertProject(root, { enginePath, expectedPlanId: plan.planId })).toMatchObject({
            committed: false, migration: { stalePlan: true, planId: satisfied.planId },
        });
        TScene.requestProjectFormatConversion(root, { to: 'text', expectedPlanId: satisfied.planId });
        await expect(TScene.consumePendingProjectFormatConversion(root, { enginePath })).resolves.toMatchObject({
            startup: { action: 'continue', reason: 'already-satisfied' },
            result: { alreadySatisfied: true, migration: { summary: empty, planId: satisfied.planId } },
        });
    });
});
