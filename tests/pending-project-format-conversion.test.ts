import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { configurationManager } from '../src/core/configuration';
import { withProjectConversionAccess } from '../src/core/project-backend/ownership';
import { Configuration, TScene } from '../src/lib/index';

const enginePath = resolve(__dirname, '../packages/engine');
const uuid = '8f9f621e-600f-4ec4-b854-dfdbaa77e54b';

describe('pending project format conversion', () => {
    let root: string;
    let config: string;
    let pending: string;
    let source: string;
    let target: string;

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'cocos-pending-conversion-'));
        mkdirSync(join(root, 'assets'));
        mkdirSync(join(root, 'settings'));
        config = join(root, 'settings/cocos.config.json');
        pending = join(root, 'temp/.cocos-cli-backend/pending-scene-format-conversion.json');
        source = join(root, 'assets/Main.scene');
        target = join(root, 'assets/Main.tscene');
        writeFileSync(config, JSON.stringify({ version: '1.0.0', sceneFormat: 'json' }));
    });

    afterEach(() => {
        jest.restoreAllMocks();
        configurationManager.reset();
        TScene.clearProjectFormatModeCache(root);
        rmSync(root, { recursive: true, force: true });
    });

    function writeScene(unknownComponent = false) {
        writeFileSync(source, JSON.stringify([
            { __type__: 'cc.SceneAsset', _name: 'Main', scene: { __id__: 1 } },
            {
                __type__: 'cc.Scene', _name: 'Main', _children: [], autoReleaseAssets: false,
                ...(unknownComponent ? { _components: [{ __id__: 2 }] } : {}),
            },
            ...(unknownComponent ? [{ __type__: 'abCDefghIJKlmnopQrStuvw', node: { __id__: 1 } }] : []),
        ]));
        writeFileSync(source + '.meta', JSON.stringify({ importer: 'scene', uuid }));
    }

    async function expectCleared() {
        expect(existsSync(pending)).toBe(false);
        expect(TScene.getPendingProjectFormatConversion(root)).toBeNull();
        await expect(TScene.consumePendingProjectFormatConversion(root)).resolves.toBeNull();
    }

    it('stores only a private request until cancelled, leaving both format readers unchanged', async () => {
        await configurationManager.initialize(root);
        await Configuration.save(true, 'project');
        const before = readFileSync(config);
        expect(TScene.resolveProjectFormatMode(root)).toBe('json');
        const request = TScene.requestProjectFormatConversion(root, { to: 'text', quantize: false });
        expect(request).toEqual({
            version: 1, requestId: expect.stringMatching(/\S/), requestedAt: expect.any(String), to: 'text', quantize: false,
        });
        expect(Number.isFinite(Date.parse(request.requestedAt))).toBe(true);
        expect(JSON.parse(readFileSync(pending, 'utf8'))).toEqual(request);
        if (process.platform !== 'win32') expect(statSync(pending).mode & 0o777).toBe(0o600);
        expect(TScene.getPendingProjectFormatConversion(root)).toEqual(request);
        expect(readFileSync(config)).toEqual(before);
        expect(TScene.resolveProjectFormatMode(root)).toBe('json');
        await Configuration.save(true, 'project');
        expect(readFileSync(config)).toEqual(before);
        expect(TScene.cancelPendingProjectFormatConversion(root)).toBe(true);
        expect(TScene.cancelPendingProjectFormatConversion(root)).toBe(false);
        await expectCleared();
    });

    it('rejects invalid project paths and targets without creating a request', () => {
        const missing = join(root, 'missing');
        for (const path of [missing, config]) {
            expect(() => TScene.requestProjectFormatConversion(path, { to: 'text' })).toThrow();
        }
        expect(() => TScene.requestProjectFormatConversion(root, { to: 'yaml' as TScene.ConvertFormat })).toThrow();
        expect(() => TScene.requestProjectFormatConversion(root, { to: 'text', quantize: 'false' as any })).toThrow();
        expect(() => TScene.requestProjectFormatConversion(root, { to: 'text', expectedPlanId: '  ' })).toThrow(/expectedPlanId/);
        expect(existsSync(missing)).toBe(false);
        expect(existsSync(pending)).toBe(false);
    });

    it('keeps the previous request if atomic replacement fails', () => {
        const original = TScene.requestProjectFormatConversion(root, { to: 'text' });
        const rename = fs.renameSync;
        jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            if (String(to).endsWith('pending-scene-format-conversion.json')) throw new Error('failed replacement');
            rename(from, to);
        });
        expect(() => TScene.requestProjectFormatConversion(root, { to: 'json' })).toThrow(/failed replacement/);
        expect(TScene.getPendingProjectFormatConversion(root)).toEqual(original);
    });

    it('retries transient file locks when publishing, claiming and reading a request', async () => {
        const { renameSync, readFileSync } = fs;
        let publishes = 0, claims = 0, reads = 0;
        jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            if (to === pending && ++publishes === 1) throw Object.assign(new Error('locked'), { code: 'EPERM' });
            if (from === pending && ++claims === 1) throw Object.assign(new Error('locked'), { code: 'EBUSY' });
            renameSync(from, to);
        });
        jest.spyOn(fs, 'readFileSync').mockImplementation((...args) => {
            if (String(args[0]).endsWith('.claimed') && ++reads === 1) {
                throw Object.assign(new Error('locked'), { code: 'EACCES' });
            }
            return readFileSync(...args);
        });
        const request = TScene.requestProjectFormatConversion(root, { to: 'json' });
        await expect(TScene.consumePendingProjectFormatConversion(root, { enginePath })).resolves.toMatchObject({
            request, outcome: 'already-satisfied', requestCleared: true,
        });
        expect({ publishes, claims, reads }).toEqual({ publishes: 2, claims: 2, reads: 2 });
    });

    it('returns a failed result and leaves the request queued when a claim stays locked', async () => {
        const request = TScene.requestProjectFormatConversion(root, { to: 'text' });
        const rename = fs.renameSync;
        let attempts = 0;
        jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            if (from === pending) {
                attempts++;
                throw Object.assign(new Error('claim locked'), { code: 'EBUSY' });
            }
            rename(from, to);
        });
        await expect(TScene.consumePendingProjectFormatConversion(root)).resolves.toMatchObject({
            outcome: 'failed', requestCleared: false,
            result: { committed: false, status: 'error', message: expect.stringContaining('claim locked') },
        });
        expect(attempts).toBe(4);
        expect(TScene.getPendingProjectFormatConversion(root)).toEqual(request);
    });

    it.each([false, true])('preserves the queue after a claimed read fails (replacement %s)', async replace => {
        let queued = TScene.requestProjectFormatConversion(root, { to: 'text' });
        const read = fs.readFileSync;
        let attempts = 0;
        jest.spyOn(fs, 'readFileSync').mockImplementation((...args) => {
            if (String(args[0]).endsWith('.claimed')) {
                attempts++;
                if (replace) queued = TScene.requestProjectFormatConversion(root, { to: 'json' });
                throw Object.assign(new Error('cannot read claim'), { code: 'EIO' });
            }
            return read(...args);
        });
        await expect(TScene.consumePendingProjectFormatConversion(root)).resolves.toMatchObject({
            outcome: 'failed', requestCleared: false, result: { message: expect.stringContaining('cannot read claim') },
        });
        expect(attempts).toBe(1);
        expect(TScene.getPendingProjectFormatConversion(root)).toEqual(queued);
    });

    it('does not execute malformed or unsupported requests', async () => {
        const request = TScene.requestProjectFormatConversion(root, { to: 'text' });
        const before = readFileSync(config);
        const invalid = [
            { expectedPlanId: '' }, { expectedPlanId: 3 }, { version: 2 }, { requestId: '' }, { to: 'yaml' }, { requestedAt: null }, { quantize: 'false' },
        ].map(change => JSON.stringify({ ...request, ...change }));
        for (const record of ['{', 'null', ...invalid]) {
            writeFileSync(pending, record);
            expect(TScene.getPendingProjectFormatConversion(root)).toBeNull();
            await expect(TScene.consumePendingProjectFormatConversion(root)).resolves.toBeNull();
        }
        expect(readFileSync(config)).toEqual(before);
    });

    it('commits a real scene once and keeps the new format across a Configuration save', async () => {
        writeScene();
        await configurationManager.initialize(root);
        const request = TScene.requestProjectFormatConversion(root, { to: 'text', quantize: true });
        const progress = jest.fn();
        const outcome = await TScene.consumePendingProjectFormatConversion(root, { enginePath, onProgress: progress });
        expect(outcome).toMatchObject({
            request, outcome: 'committed', requestCleared: true,
            result: { status: 'ok', committed: true, quantize: { changedFields: 0 } },
        });
        expect(progress).toHaveBeenCalledWith(expect.objectContaining({ phase: 'converting', relativePath: 'assets/Main.scene' }));
        expect(existsSync(source)).toBe(false);
        expect(readFileSync(target, 'utf8')).toContain('format: tscene');
        expect(JSON.parse(readFileSync(target + '.meta', 'utf8')).uuid).toBe(uuid);
        await Configuration.save(true, 'project');
        expect(TScene.resolveProjectFormatMode(root)).toBe('text');
        await expectCleared();
    });

    it('reports an already satisfied request without rewriting config', async () => {
        const before = '{"sceneFormat":"text"}';
        writeFileSync(config, before);
        const request = TScene.requestProjectFormatConversion(root, { to: 'text' });
        await expect(TScene.consumePendingProjectFormatConversion(root)).resolves.toMatchObject({
            request, outcome: 'already-satisfied', requestCleared: true,
            result: { status: 'ok', committed: false, files: [], alreadySatisfied: true },
        });
        expect(readFileSync(config, 'utf8')).toBe(before);
        await expectCleared();
    });

    it('claims once before awaiting metadata and leaves a replacement request for the next launch', async () => {
        writeScene();
        const first = TScene.requestProjectFormatConversion(root, { to: 'text' });
        const applying = TScene.consumePendingProjectFormatConversion(root, { enginePath });
        expect(existsSync(pending)).toBe(false);
        const whileEmpty = TScene.consumePendingProjectFormatConversion(root);
        const replacement = TScene.requestProjectFormatConversion(root, { to: 'json' });
        const competing = TScene.consumePendingProjectFormatConversion(root, { enginePath });
        expectConverting(await whileEmpty, null);
        expectConverting(await competing, replacement);
        await expect(applying).resolves.toMatchObject({ request: first, outcome: 'committed', requestCleared: true });
        expect(TScene.getPendingProjectFormatConversion(root)).toEqual(replacement);
        await expect(TScene.consumePendingProjectFormatConversion(root, { enginePath })).resolves.toMatchObject({
            request: replacement, outcome: 'committed', requestCleared: true,
        });
        expect(existsSync(source)).toBe(true);
        expect(TScene.resolveProjectFormatMode(root)).toBe('json');
        await expectCleared();
    });

    function expectConverting(
        result: TScene.PendingProjectFormatConversionResult | null, request: TScene.PendingProjectFormatConversionRequest | null,
    ) {
        expect(result).toMatchObject({
            request, outcome: 'blocked-preflight', requestCleared: false,
            result: { committed: false, message: expect.stringContaining('PROJECT_CONVERTING') },
        });
        const expected = { action: 'block', reason: 'project-converting', message: result!.result.message };
        expect(result!.startup).toEqual(expected);
        expect(TScene.getConversionStartupDisposition(result)).toEqual(expected);
        expect(TScene.getConversionStartupDisposition({
            ...result!, startup: { action: 'continue', reason: 'blocked-preflight' },
        })).toEqual(expected);
        expect(result!.result.journalPath).toBeUndefined();
        expect(result!.result.writtenFiles).toBeUndefined();
    }

    it('blocks competing consumers while the live journal exists and leaves the replacement queued', async () => {
        writeScene();
        TScene.requestProjectFormatConversion(root, { to: 'text' });
        let journal: string | undefined;
        let whileEmpty: ReturnType<typeof TScene.consumePendingProjectFormatConversion> | undefined;
        let competing: typeof whileEmpty;
        let direct: TScene.ConvertResult | undefined;
        let replacement: TScene.PendingProjectFormatConversionRequest | undefined;
        const applying = await TScene.consumePendingProjectFormatConversion(root, {
            enginePath,
            onProgress(event) {
                if (event.phase !== 'committing' || event.completed !== 1) return;
                journal = fs.readdirSync(join(root, 'temp')).find(file => file.startsWith('tscene-convert-journal-'));
                whileEmpty = TScene.consumePendingProjectFormatConversion(root);
                replacement = TScene.requestProjectFormatConversion(root, { to: 'json' });
                competing = TScene.consumePendingProjectFormatConversion(root);
                direct = TScene.convertProject(root, { enginePath });
            },
        });
        expect(applying?.outcome).toBe('committed');
        expect(journal).toBeDefined();
        expectConverting(await whileEmpty!, null);
        expectConverting(await competing!, replacement!);
        expect(direct?.message).toContain('PROJECT_CONVERTING');
        expect(direct?.journalPath).toBeUndefined();
        expect(TScene.getPendingProjectFormatConversion(root)).toEqual(replacement);
    });

    it('checks live access before inspecting recovery when the request cannot be read', async () => {
        const request = TScene.requestProjectFormatConversion(root, { to: 'text' });
        const journal = join(root, 'temp/tscene-convert-journal-live.json');
        await withProjectConversionAccess(root, async () => {
            writeFileSync(journal, '{}');
            const read = fs.readFileSync;
            const spy = jest.spyOn(fs, 'readFileSync').mockImplementation((...args) => {
                if (args[0] === pending) throw new Error('request unreadable');
                return read(...args);
            });
            expectConverting(await TScene.consumePendingProjectFormatConversion(root), null);
            expect(spy).not.toHaveBeenCalledWith(journal, 'utf8');
            spy.mockRestore();
        });
        expect(TScene.getPendingProjectFormatConversion(root)).toEqual(request);
    });

    it('renews the marker, reclaims an expired marker with a live PID and releases the timer', async () => {
        const dir = join(root, 'temp/.cocos-cli-project-access');
        mkdirSync(dir, { recursive: true });
        const peer = join(dir, `conversion-${process.ppid}-deadbeef`);
        jest.useFakeTimers();
        try {
            const createdAt = Date.now();
            writeFileSync(peer, JSON.stringify({ pid: process.ppid, createdAt, updatedAt: createdAt, ttlMs: 30_000 }));
            await expect(withProjectConversionAccess(root, async () => undefined)).rejects.toMatchObject({ code: 'PROJECT_CONVERTING' });
            expect(fs.readdirSync(dir)).toHaveLength(1);
            jest.advanceTimersByTime(30_001);
            await withProjectConversionAccess(root, async () => {
                expect(existsSync(peer)).toBe(false);
                const [name] = fs.readdirSync(dir);
                expect(name).toMatch(new RegExp(`^conversion-${process.pid}-`));
                const marker = () => JSON.parse(readFileSync(join(dir, name), 'utf8'));
                const initial = { pid: process.pid, createdAt: Date.now(), updatedAt: Date.now(), ttlMs: 30_000 };
                expect(marker()).toEqual(initial);
                jest.advanceTimersByTime(40_000);
                expect(marker()).toEqual({ ...initial, updatedAt: Date.now() });
            });
            expect(fs.readdirSync(dir)).toEqual([]);
            expect(jest.getTimerCount()).toBe(0);
        } finally {
            jest.useRealTimers();
        }
    });

    it('reports unresolved recovery journals as a failure without discarding recovery information', async () => {
        TScene.requestProjectFormatConversion(root, { to: 'text' });
        const journals = ['a', 'b'].map(name => join(root, 'temp', `tscene-convert-journal-${name}.json`));
        for (const journal of journals) writeFileSync(journal, '{}');
        const outcome = await TScene.consumePendingProjectFormatConversion(root, { enginePath });
        expect(outcome).toMatchObject({
            outcome: 'failed', request: null, requestCleared: false, result: { committed: false, journalPath: journals[0] },
            startup: { action: 'block', reason: 'recovery-required', recovery: { journalPath: journals[0] } },
        });
        for (const journal of journals) {
            expect(outcome?.result.message).toContain(journal);
            expect(readFileSync(journal, 'utf8')).toBe('{}');
        }
        expect(TScene.getPendingProjectFormatConversion(root)?.to).toBe('text');
    });

    it.each(['error', 'incomplete'])('blocks %s preflight without changing sources, metadata or settings', async status => {
        writeScene(status === 'incomplete');
        const paths = [source, source + '.meta', config];
        if (status === 'error') {
            const retained = join(root, 'assets/Invalid.tscene');
            writeFileSync(retained, 'format: tprefab');
            paths.push(retained);
        }
        const bytes = () => paths.map(path => readFileSync(path));
        const before = bytes();
        const request = TScene.requestProjectFormatConversion(root, { to: 'text' });
        const outcome = await TScene.consumePendingProjectFormatConversion(root, { enginePath });
        expect(outcome).toMatchObject({
            request, outcome: 'blocked-preflight', requestCleared: true,
            result: { status, committed: false, files: [{ status }] },
        });
        if (status === 'error') {
            expect(outcome?.result.diagnostics).toContainEqual(expect.objectContaining({
                file: 'assets/Invalid.tscene', code: TScene.DiagnosticCode.FORMAT_HEADER_INVALID,
            }));
        }
        expect(bytes()).toEqual(before);
        expect(existsSync(target)).toBe(false);
        await expectCleared();
    });

    it.each([false, true])('reports a commit failure even after rollback (rollback failed %s)', async failRollback => {
        writeScene();
        const request = TScene.requestProjectFormatConversion(root, { to: 'text' });
        const rename = fs.renameSync;
        jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            // The source is set aside only after new assets, metadata and settings have been written.
            if (String(from).endsWith('Main.scene')) throw new Error('cannot move source');
            if (failRollback && String(from).endsWith('Main.tscene.meta')) throw new Error('cannot restore meta');
            rename(from, to);
        });
        const outcome = await TScene.consumePendingProjectFormatConversion(root, { enginePath });
        expect(outcome).toMatchObject({
            request, outcome: 'failed', requestCleared: true,
            result: {
                status: 'error', committed: false, message: expect.stringContaining('cannot move source'),
                files: [{ from: 'assets/Main.scene', to: 'assets/Main.tscene' }], diagnostics: expect.any(Array),
            },
        });
        if (failRollback) {
            expect(outcome?.result.message).toContain('cannot restore meta');
            expect(statSync(outcome!.result.backupDir!).isDirectory()).toBe(true);
            expect(statSync(outcome!.result.journalPath!).isFile()).toBe(true);
        } else {
            expect(outcome?.result.backupDir).toBeUndefined();
            expect(outcome?.result.journalPath).toBeUndefined();
            expect(existsSync(source + '.meta')).toBe(true);
        }
        expect(TScene.resolveProjectFormatMode(root)).toBe('json');
        expect(TScene.getPendingProjectFormatConversion(root)).toBeNull();
        const restart = await TScene.consumePendingProjectFormatConversion(root);
        if (failRollback) {
            expect(restart).toMatchObject({
                request: null, requestCleared: false,
                startup: { action: 'block', reason: 'recovery-required', recovery: { journalPath: outcome!.result.journalPath } },
            });
        } else {
            expect(restart).toBeNull();
        }
    });

    it('clears the request even if metadata preparation fails', async () => {
        const request = TScene.requestProjectFormatConversion(root, { to: 'text' });
        const options = { enginePath: join(root, 'missing-engine') };
        await expect(TScene.consumePendingProjectFormatConversion(root, options)).resolves.toMatchObject({
            request, outcome: 'failed', requestCleared: true,
            result: { status: 'error', committed: false, message: expect.any(String) },
        });
        await expectCleared();
    });
});
