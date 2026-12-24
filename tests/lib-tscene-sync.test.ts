import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import * as ts from 'typescript';
import { computeSourceDigest } from '../src/core/assets/asset-handler/assets/scene/tscene';
import type { IEditorSyncState, IExpectedCanvas } from '../src/core/scene/common';
import { TsceneSaveConflictError } from '../src/core/tscene/errors';
import {
    createDefaultDiskPort,
    createSceneSync,
    isStaleSnapshotError,
    withExpectedCanvas,
    type ConflictSnapshot,
    type DocumentPort,
    type EditorPort,
    type ExpectedCanvas,
    type IReloadFromDiskResult,
    type LoadedState,
    type SceneSync,
    type SceneSyncOptions,
    type SyncResult,
    type SyncToken,
} from '../src/lib/tscene/sync';

function deferred<T = void>() {
    let resolve!: (v: T) => void;
    const promise = new Promise<T>(r => { resolve = r; });
    return { promise, resolve };
}

const ROOT = resolve(__dirname, '..');
const ROOT_UUID = '8f9f621e-600f-4ec4-b854-dfdbaa77e54b';
const CHILD_UUID = '1b2c3d4e-5f60-4a7b-8c9d-0e1f2a3b4c5d';
const SIBLING_UUID = '2c3d4e5f-6071-4b8c-9d0e-1f2a3b4c5d6e';

type Call =
    | ['setImplicitSaveCheckConflict', boolean]
    | ['querySyncState']
    | ['save', Parameters<EditorPort['save']>[0]]
    | ['reloadFromDisk', Parameters<EditorPort['reloadFromDisk']>[0]];

/** Mirrors the scene worker's contract: digests are captured at load time and saves compare against the disk. */
class FakeEditor implements EditorPort {
    readonly calls: Call[] = [];
    readonly enhanced: boolean;
    protection = false;
    canvasText = '';
    reloadOverride: IReloadFromDiskResult | undefined;
    saveError: unknown;
    beforeSave: (() => void) | undefined;
    afterSave: (() => void) | undefined;
    duringReload: ((options: Parameters<EditorPort['reloadFromDisk']>[0]) => void) | undefined;
    afterReload: ((options: Parameters<EditorPort['reloadFromDisk']>[0]) => void) | undefined;
    beforeQuery: ((n: number) => void) | undefined;
    queryCount = 0;
    state: LoadedState;

    constructor(
        readonly files: { root: string; deps: Array<{ uuid: string; path: string }> },
        opts: { enhanced?: boolean } = {},
    ) {
        this.enhanced = Boolean(opts.enhanced);
        this.state = {
            uuid: ROOT_UUID,
            path: files.root,
            generation: 1,
            dirty: false,
            inPreview: false,
            dependencies: [],
            ...(this.enhanced ? { runtimeId: 'rt-1', editRevision: 1, busy: false } : {}),
        };
        this.load();
    }

    private digest(path: string): string {
        return computeSourceDigest(readFileSync(path, 'utf8'));
    }

    private matchesExpected(expected?: ExpectedCanvas): boolean {
        if (!expected) return true;
        return expected.runtimeId === this.state.runtimeId
            && expected.uuid === this.state.uuid
            && expected.generation === this.state.generation
            && expected.editRevision === this.state.editRevision;
    }

    /** Record what is on disk now as the loaded version. */
    load(): void {
        this.state = {
            ...this.state,
            dirty: false,
            sourceDigest: this.digest(this.files.root),
            dependencies: this.files.deps.map(dep => ({ ...dep, sourceDigest: this.digest(dep.path) })),
        };
    }

    edit(text: string): void {
        this.canvasText = text;
        this.state = {
            ...this.state,
            dirty: true,
            ...(this.enhanced ? { editRevision: (this.state.editRevision ?? 0) + 1 } : {}),
        };
    }

    count(method: Call[0]): number {
        return this.calls.filter(call => call[0] === method).length;
    }

    last<M extends Call[0]>(method: M): Extract<Call, [M, ...unknown[]]>[1] {
        const call = [...this.calls].reverse().find(entry => entry[0] === method);
        if (!call) throw new Error(`${method} was not called`);
        return call[1] as Extract<Call, [M, ...unknown[]]>[1];
    }

    async setImplicitSaveCheckConflict(on: boolean): Promise<void> {
        this.calls.push(['setImplicitSaveCheckConflict', on]);
        this.protection = on;
    }

    async querySyncState(): Promise<LoadedState> {
        this.queryCount++;
        this.beforeQuery?.(this.queryCount);
        this.calls.push(['querySyncState']);
        return { ...this.state, implicitSaveCheckConflict: this.protection, dependencies: this.state.dependencies.map(dep => ({ ...dep })) };
    }

    async save(options: Parameters<EditorPort['save']>[0]): Promise<{ uuid: string }> {
        this.calls.push(['save', options]);
        this.beforeSave?.();
        if (this.saveError) throw this.saveError;
        if (this.enhanced && options.expectedCanvas && !this.matchesExpected(options.expectedCanvas)) {
            throw Object.assign(new Error('Stale canvas snapshot: canvas changed before save'), { code: 'STALE_SNAPSHOT' });
        }
        const expected = options.expectedDigest ?? this.state.sourceDigest;
        if (options.checkConflict && this.digest(this.files.root) !== expected) {
            throw new TsceneSaveConflictError('db://assets/Main.tscene', 'opened');
        }
        writeFileSync(this.files.root, this.canvasText, 'utf8');
        this.state = { ...this.state, dirty: false, sourceDigest: computeSourceDigest(this.canvasText) };
        this.afterSave?.();
        return { uuid: ROOT_UUID };
    }

    async reloadFromDisk(options: Parameters<EditorPort['reloadFromDisk']>[0]): Promise<IReloadFromDiskResult> {
        this.calls.push(['reloadFromDisk', options]);
        if (this.reloadOverride) return this.reloadOverride;
        if (options.expectedUuid !== this.state.uuid) return { ok: false, code: 'UUID_MISMATCH', message: 'uuid mismatch' };
        if (this.enhanced && options.expectedCanvas && !this.matchesExpected(options.expectedCanvas)) {
            return {
                ok: false,
                code: 'DIRTY',
                reason: 'STALE_SNAPSHOT',
                message: 'Stale canvas snapshot: mismatch before reload',
            } as IReloadFromDiskResult;
        }
        if (this.state.dirty && !options.discardDirty) return { ok: false, code: 'DIRTY', message: 'canvas has unsaved edits' };
        if (this.enhanced) {
            const entryRevision = this.state.editRevision;
            this.duringReload?.(options);
            if (this.state.editRevision !== entryRevision) {
                return {
                    ok: false,
                    code: 'DIRTY',
                    ...(options.expectedCanvas ? { reason: 'STALE_SNAPSHOT', message: 'Stale canvas snapshot: edited during reload' } : { message: 'canvas edited during reload' }),
                } as IReloadFromDiskResult;
            }
            this.load();
            this.state = {
                ...this.state,
                generation: this.state.generation + 1,
                editRevision: (this.state.editRevision ?? 0) + 1,
            };
            this.afterReload?.(options);
            return { ok: true, code: 'OK', uuid: ROOT_UUID, sourceDigest: this.state.sourceDigest };
        }
        this.load();
        return { ok: true, code: 'OK', uuid: ROOT_UUID, sourceDigest: this.state.sourceDigest };
    }
}

class FakeDocuments implements DocumentPort {
    readonly drafts = new Map<string, { text: string; version: number }>();
    readonly saved: Array<[string, number]> = [];
    refuse = false;

    get(filePath: string) {
        const draft = this.drafts.get(filePath);
        return draft ? { dirty: true, version: draft.version } : null;
    }

    async save(filePath: string, expectedVersion: number) {
        this.saved.push([filePath, expectedVersion]);
        const draft = this.drafts.get(filePath);
        if (this.refuse || !draft || draft.version !== expectedVersion) return { saved: false, version: expectedVersion };
        writeFileSync(filePath, draft.text, 'utf8');
        this.drafts.delete(filePath);
        return { saved: true, version: expectedVersion + 1 };
    }
}

describe('createSceneSync', () => {
    let dir: string;
    let rootFile: string;
    let childFile: string;
    let siblingFile: string;
    let editor: FakeEditor;
    let documents: FakeDocuments;
    let events: SyncResult[];

    const digestOf = (path: string) => computeSourceDigest(readFileSync(path, 'utf8'));
    const agentWrites = (path: string, text: string) => writeFileSync(path, text, 'utf8');

    function create(options?: SceneSyncOptions, withDocuments = true) {
        const sync = createSceneSync({ editor, ...(withDocuments ? { documents } : {}) }, options);
        sync.onDidChange(result => events.push(result));
        return sync;
    }

    async function attached(options?: SceneSyncOptions) {
        const sync = create(options);
        await sync.attach();
        return sync;
    }

    /** A dirty canvas with a changed file on disk, reported through `reconcile()`. */
    async function conflicted(changedFile = rootFile) {
        const sync = await attached();
        editor.edit('format: tscene\n.: {name: Canvas}\n');
        agentWrites(changedFile, 'format: tscene\n.: {name: Agent}\n');
        const result = await sync.reconcile();
        expect(result.status).toBe('conflict');
        return { sync, conflict: result.conflict as ConflictSnapshot };
    }

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'cocos-scene-sync-'));
        mkdirSync(join(dir, 'assets'));
        rootFile = join(dir, 'assets/Main.tscene');
        childFile = join(dir, 'assets/Enemy.tprefab');
        siblingFile = join(dir, 'assets/Coin.tprefab');
        writeFileSync(rootFile, 'format: tscene\n.: {name: Main}\n', 'utf8');
        writeFileSync(childFile, 'format: tprefab\n.: {name: Enemy}\n', 'utf8');
        writeFileSync(siblingFile, 'format: tprefab\n.: {name: Coin}\n', 'utf8');
        editor = new FakeEditor({
            root: rootFile,
            deps: [{ uuid: CHILD_UUID, path: childFile }, { uuid: SIBLING_UUID, path: siblingFile }],
        });
        documents = new FakeDocuments();
        events = [];
    });

    afterEach(() => {
        rmSync(dir, { recursive: true, force: true });
    });

    it('defers legacy automatic reloads while busy', async () => {
        const sync = await attached();
        editor.state.busy = true;
        agentWrites(rootFile, 'changed');
        expect(await sync.reconcile()).toMatchObject({ status: 'failed' });
        expect(editor.count('reloadFromDisk')).toBe(0);
    });

    it.each(['take-disk', 'keep-local'] as const)('keeps the conflict actionable while busy on %s', async choice => {
        const { sync, conflict } = await conflicted();
        editor.state.busy = true;
        expect(await sync.resolve(conflict.id, choice)).toMatchObject({ status: 'failed', conflict: { id: conflict.id } });
        expect(editor.count('save')).toBe(0);
        expect(editor.count('reloadFromDisk')).toBe(0);
        editor.state.busy = false;
        expect((await sync.resolve(conflict.id, choice)).status).toBe(choice === 'take-disk' ? 'reloaded' : 'unchanged');
    });

    it('does not refresh children if a session starts during keep-local save', async () => {
        const { sync, conflict } = await conflicted(childFile);
        editor.afterSave = () => { editor.state.busy = true; };
        expect(await sync.resolve(conflict.id, 'keep-local')).toMatchObject({ status: 'failed' });
        expect(editor.count('save')).toBe(1);
        expect(editor.count('reloadFromDisk')).toBe(0);
    });

    describe('default disk port', () => {
        it('hashes the UTF-8 text exactly like the importer source digest', async () => {
            const disk = createDefaultDiskPort();
            for (const text of ['format: tscene\n', '\uFEFFformat: tscene\r\n.: {name: "中文 ✓"}\n', '']) {
                writeFileSync(rootFile, text, 'utf8');
                expect(await disk.revision(rootFile)).toBe(computeSourceDigest(readFileSync(rootFile, 'utf8')));
                expect(await disk.revision(rootFile)).toBe(computeSourceDigest(text));
            }
        });

        it('returns null for a missing file and rethrows other failures', async () => {
            const disk = createDefaultDiskPort();
            expect(await disk.revision(join(dir, 'assets/Missing.tscene'))).toBeNull();
            await expect(disk.revision(join(dir, 'assets'))).rejects.toMatchObject({ code: 'EISDIR' });
        });

        it('is used when no disk port is passed and can be replaced', async () => {
            const revision = jest.fn(async (path: string) => digestOf(path));
            const custom = createSceneSync({ editor, disk: { revision } });
            expect(await custom.reconcile()).toEqual({ status: 'unchanged' });
            expect(revision.mock.calls.map(call => call[0])).toEqual([rootFile, childFile, siblingFile]);

            agentWrites(childFile, 'format: tprefab\n.: {name: Boss}\n');
            expect(await createSceneSync({ editor }).reconcile()).toEqual({ status: 'reloaded' });
        });
    });

    describe('attach and dispose', () => {
        it('turns protection on, reads the loaded state, and turns protection off once', async () => {
            const sync = create();
            await sync.attach();
            expect(editor.calls).toEqual([['setImplicitSaveCheckConflict', true], ['querySyncState']]);
            await sync.dispose();
            await sync.dispose();
            expect(editor.calls.filter(call => call[0] === 'setImplicitSaveCheckConflict')).toEqual([
                ['setImplicitSaveCheckConflict', true],
                ['setImplicitSaveCheckConflict', false],
            ]);
        });

        it('leaves protection on for the other canvases of the worker when asked to', async () => {
            const sync = await attached({ keepProtectionOnDispose: true });
            await sync.dispose();
            expect(editor.protection).toBe(true);
            expect(editor.count('setImplicitSaveCheckConflict')).toBe(1);
        });

        it('does not touch the switch before attach or after dispose', async () => {
            const sync = create();
            expect(await sync.reconcile()).toEqual({ status: 'unchanged' });
            expect(editor.count('setImplicitSaveCheckConflict')).toBe(0);
            await sync.attach();
            await sync.dispose();
            expect(await sync.reconcile()).toEqual({ status: 'unchanged' });
            expect(editor.protection).toBe(false);
        });
    });

    describe('reconcile', () => {
        it('reports unchanged when the closure matches what the canvas loaded, clean or dirty', async () => {
            const sync = await attached();
            expect(await sync.reconcile()).toEqual({ status: 'unchanged' });
            editor.edit('format: tscene\n.: {name: Canvas}\n');
            expect(await sync.reconcile()).toEqual({ status: 'unchanged' });
            expect(editor.count('reloadFromDisk')).toBe(0);
            expect(editor.count('save')).toBe(0);
            expect(events).toEqual([]);
        });

        it('silently reloads a clean canvas when the root or a nested prefab changed on disk', async () => {
            const sync = await attached();
            for (const file of [rootFile, childFile]) {
                agentWrites(file, `${readFileSync(file, 'utf8')}# agent\n`);
                expect(await sync.reconcile()).toEqual({ status: 'reloaded' });
                expect(editor.last('reloadFromDisk')).toEqual({ expectedUuid: ROOT_UUID });
            }
            expect(editor.count('reloadFromDisk')).toBe(2);
            expect(await sync.reconcile()).toEqual({ status: 'unchanged' });
            expect(events).toEqual([]);
        });

        it('compares against the loaded digest rather than the disk content at attach time', async () => {
            agentWrites(rootFile, 'format: tscene\n.: {name: BeforeAttach}\n');
            const sync = await attached();
            expect(await sync.reconcile()).toEqual({ status: 'reloaded' });
        });

        it('raises a conflict for a dirty canvas and notifies listeners once', async () => {
            const sync = await attached();
            const loaded = digestOf(rootFile);
            editor.edit('format: tscene\n.: {name: Canvas}\n');
            agentWrites(rootFile, 'format: tscene\n.: {name: Agent}\n');

            const result = await sync.reconcile();
            expect(result).toEqual({
                status: 'conflict',
                conflict: {
                    id: expect.any(String),
                    origin: 'reconcile',
                    runtime: { uuid: ROOT_UUID, generation: 1 },
                    changed: [{ path: rootFile, loadedDigest: loaded, diskDigest: digestOf(rootFile) }],
                    closure: [
                        { path: rootFile, loadedDigest: loaded, diskDigest: digestOf(rootFile) },
                        { path: childFile, loadedDigest: digestOf(childFile), diskDigest: digestOf(childFile) },
                        { path: siblingFile, loadedDigest: digestOf(siblingFile), diskDigest: digestOf(siblingFile) },
                    ],
                },
            });
            expect(events).toEqual([result]);
            expect(editor.count('reloadFromDisk')).toBe(0);
            expect(editor.count('save')).toBe(0);

            expect(await sync.reconcile()).toEqual(result);
            expect(events).toHaveLength(1);
        });

        it('treats a deleted file as changed', async () => {
            const sync = await attached();
            editor.edit('format: tscene\n.: {name: Canvas}\n');
            rmSync(childFile);
            const result = await sync.reconcile();
            expect(result.conflict?.changed).toEqual([{ path: childFile, loadedDigest: expect.any(String), diskDigest: null }]);
        });

        it('keeps the old canvas and returns diagnostics when the disk content cannot be imported', async () => {
            const sync = await attached();
            agentWrites(rootFile, 'format: tscene\n  broken');
            const diagnostics = [{ severity: 'error' as const, code: '1001', message: 'bad indentation', line: 2 }];
            for (const code of ['IMPORT_FAILED', 'LOAD_FAILED'] as const) {
                editor.reloadOverride = { ok: false, code, message: 'cannot import', diagnostics };
                expect(await sync.reconcile()).toEqual({ status: 'stale_invalid', diagnostics, message: 'cannot import' });
            }
            expect(events).toEqual([]);
        });

        it('defers while a preview runtime scene is adopted', async () => {
            const sync = await attached();
            agentWrites(rootFile, 'format: tscene\n.: {name: Agent}\n');
            editor.state = { ...editor.state, inPreview: true };
            expect(await sync.reconcile()).toEqual({ status: 'deferred_preview' });
            expect(editor.count('reloadFromDisk')).toBe(0);

            editor.state = { ...editor.state, inPreview: false };
            editor.reloadOverride = { ok: false, code: 'RUNTIME_SCENE', message: 'preview' };
            expect(await sync.reconcile()).toEqual({ status: 'deferred_preview' });
        });

        it('reports no_editor when nothing is open or the editor went away during the reload', async () => {
            const sync = await attached();
            agentWrites(rootFile, 'format: tscene\n.: {name: Agent}\n');
            editor.reloadOverride = { ok: false, code: 'NO_EDITOR', message: 'closed' };
            expect(await sync.reconcile()).toEqual({ status: 'no_editor' });

            editor.state = { ...editor.state, uuid: null, path: null, sourceDigest: undefined, dependencies: [] };
            expect(await sync.reconcile()).toEqual({ status: 'no_editor' });
            expect(await sync.save('save')).toEqual({ status: 'no_editor' });
            expect(await sync.handoff()).toEqual({ ok: true });
        });

        it('turns a reload refused with DIRTY into a conflict built from the fresh state', async () => {
            const sync = await attached();
            agentWrites(rootFile, 'format: tscene\n.: {name: Agent}\n');
            const reload = editor.reloadFromDisk.bind(editor);
            editor.reloadFromDisk = async options => {
                editor.edit('format: tscene\n.: {name: EditedDuringImport}\n');
                return reload(options);
            };
            const result = await sync.reconcile();
            expect(result.status).toBe('conflict');
            expect(result.conflict).toMatchObject({ origin: 'reconcile', changed: [{ path: rootFile }] });
            expect(events).toEqual([result]);
        });

        it('passes other reload failures and thrown errors through as failed', async () => {
            const sync = await attached();
            agentWrites(rootFile, 'format: tscene\n.: {name: Agent}\n');
            editor.reloadOverride = { ok: false, code: 'ASSET_NOT_FOUND', message: 'asset is gone' };
            expect(await sync.reconcile()).toEqual({ status: 'failed', message: 'asset is gone' });

            editor.querySyncState = async () => { throw new Error('worker is not running'); };
            expect(await sync.reconcile()).toEqual({ status: 'failed', message: 'worker is not running' });
            expect(await sync.handoff()).toEqual({ ok: false, reason: 'reconcile-failed', message: 'worker is not running' });
        });

        it('reloads a clean canvas once to establish a missing loaded digest', async () => {
            const sync = await attached();
            editor.state = { ...editor.state, sourceDigest: undefined };
            expect(await sync.reconcile()).toEqual({ status: 'reloaded' });
            expect(editor.count('reloadFromDisk')).toBe(1);
            expect(await sync.reconcile()).toEqual({ status: 'unchanged' });
            expect(editor.count('reloadFromDisk')).toBe(1);
        });

        it('does not keep reloading when a reload leaves the digest missing', async () => {
            const sync = await attached();
            editor.state = { ...editor.state, sourceDigest: undefined };
            editor.reloadOverride = { ok: true, code: 'OK', uuid: ROOT_UUID };
            expect(await sync.reconcile()).toEqual({ status: 'reloaded' });
            expect(await sync.reconcile()).toMatchObject({ status: 'failed' });
            expect(editor.count('reloadFromDisk')).toBe(1);
        });

        it('treats a missing loaded digest on a dirty canvas as a conflict', async () => {
            const sync = await attached();
            editor.edit('format: tscene\n.: {name: Canvas}\n');
            editor.state = { ...editor.state, sourceDigest: undefined };
            const result = await sync.reconcile();
            expect(result.status).toBe('conflict');
            expect(result.conflict?.changed).toEqual([{ path: rootFile, diskDigest: digestOf(rootFile) }]);
            expect(editor.count('reloadFromDisk')).toBe(0);
        });

        it('ends an open conflict when the canvas and the disk agree again', async () => {
            const { sync } = await conflicted();
            editor.load();
            expect(await sync.reconcile()).toEqual({ status: 'unchanged' });
            expect(events.map(event => event.status)).toEqual(['conflict', 'unchanged']);
        });

        it('leaves a JSON root to the editor and still follows nested text prefabs', async () => {
            const jsonRoot = join(dir, 'assets/Main.scene');
            writeFileSync(jsonRoot, '[]', 'utf8');
            editor.state = { ...editor.state, path: jsonRoot, sourceDigest: undefined, dependencies: [] };
            const sync = await attached();
            writeFileSync(jsonRoot, '[{}]', 'utf8');
            expect(await sync.reconcile()).toEqual({ status: 'unchanged' });
            expect(editor.count('reloadFromDisk')).toBe(0);
        });
    });

    describe('handoff', () => {
        it('blocks without writing when the canvas and a code tab of the closure are both dirty', async () => {
            const sync = await attached();
            const before = readFileSync(rootFile, 'utf8');
            editor.edit('format: tscene\n.: {name: Canvas}\n');
            documents.drafts.set(childFile, { text: 'format: tprefab\n.: {name: Draft}\n', version: 4 });

            expect(await sync.handoff()).toEqual({ ok: false, reason: 'dual-dirty', paths: [childFile] });
            expect(documents.saved).toEqual([]);
            expect(editor.count('save')).toBe(0);
            expect(editor.count('reloadFromDisk')).toBe(0);
            expect(readFileSync(rootFile, 'utf8')).toBe(before);
            expect(events).toEqual([]);
        });

        it('ignores dirty code tabs outside the canvas closure', async () => {
            const sync = await attached();
            editor.edit('format: tscene\n.: {name: Canvas}\n');
            documents.drafts.set(join(dir, 'assets/Other.tscene'), { text: 'format: tscene\n', version: 1 });
            expect(await sync.handoff()).toEqual({ ok: true });
            expect(documents.saved).toEqual([]);
        });

        it('saves a dirty code tab with its version, then reloads the clean canvas', async () => {
            const sync = await attached();
            documents.drafts.set(childFile, { text: 'format: tprefab\n.: {name: Draft}\n', version: 7 });

            expect(await sync.handoff()).toEqual({ ok: true });
            expect(documents.saved).toEqual([[childFile, 7]]);
            expect(readFileSync(childFile, 'utf8')).toBe('format: tprefab\n.: {name: Draft}\n');
            expect(editor.count('save')).toBe(0);
            expect(editor.count('reloadFromDisk')).toBe(1);
        });

        it('stops when a code tab cannot be saved', async () => {
            const sync = await attached();
            documents.drafts.set(rootFile, { text: 'format: tscene\n.: {name: Draft}\n', version: 2 });
            documents.refuse = true;
            expect(await sync.handoff()).toEqual({ ok: false, reason: 'doc-save-failed', paths: [rootFile] });
            expect(editor.count('reloadFromDisk')).toBe(0);
        });

        it('treats every code tab as clean when no document port is given', async () => {
            const sync = create(undefined, false);
            editor.edit('format: tscene\n.: {name: Canvas}\n');
            expect(await sync.handoff()).toEqual({ ok: true });
            expect(editor.count('save')).toBe(1);
        });

        it('saves a dirty canvas with the loaded digest when the closure is unchanged', async () => {
            const sync = await attached();
            const loaded = digestOf(rootFile);
            editor.edit('format: tscene\n.: {name: Canvas}\n');

            expect(await sync.handoff()).toEqual({ ok: true });
            expect(editor.last('save')).toEqual({ urlOrUUID: ROOT_UUID, checkConflict: true, expectedDigest: loaded });
            expect(readFileSync(rootFile, 'utf8')).toBe('format: tscene\n.: {name: Canvas}\n');
            expect(editor.count('reloadFromDisk')).toBe(0);
            expect(events).toEqual([]);
        });

        it('raises a conflict without writing when a nested prefab changed under a dirty canvas', async () => {
            const sync = await attached();
            const before = readFileSync(rootFile, 'utf8');
            editor.edit('format: tscene\n.: {name: Canvas}\n');
            agentWrites(childFile, 'format: tprefab\n.: {name: Agent}\n');

            const result = await sync.handoff();
            expect(result).toMatchObject({ ok: false, reason: 'conflict', conflict: { origin: 'handoff', changed: [{ path: childFile }] } });
            expect(editor.count('save')).toBe(0);
            expect(editor.count('reloadFromDisk')).toBe(0);
            expect(readFileSync(rootFile, 'utf8')).toBe(before);
            expect(events).toEqual([{ status: 'conflict', conflict: (result as { conflict: ConflictSnapshot }).conflict }]);
        });

        it('raises a conflict when the conditional write is refused at the write point', async () => {
            const sync = await attached();
            editor.edit('format: tscene\n.: {name: Canvas}\n');
            editor.beforeSave = () => agentWrites(rootFile, 'format: tscene\n.: {name: AgentRace}\n');

            const result = await sync.handoff();
            expect(result).toMatchObject({
                ok: false,
                reason: 'conflict',
                conflict: { origin: 'handoff', changed: [{ path: rootFile, diskDigest: digestOf(rootFile) }] },
            });
            expect(readFileSync(rootFile, 'utf8')).toBe('format: tscene\n.: {name: AgentRace}\n');
            expect(events).toHaveLength(1);
        });

        it('recognizes a save conflict that lost its error class across a process boundary', async () => {
            const sync = await attached();
            editor.edit('format: tscene\n.: {name: Canvas}\n');
            editor.saveError = { errorCode: 'SAVE_CONFLICT', message: 'refused' };
            agentWrites(rootFile, 'format: tscene\n.: {name: Agent}\n');
            editor.beforeSave = undefined;
            expect(await sync.save('save')).toMatchObject({ status: 'conflict', conflict: { origin: 'save' } });
        });

        it('lets the message through with a warning when the disk content is invalid', async () => {
            const sync = await attached();
            agentWrites(rootFile, 'format: tscene\n  broken');
            editor.reloadOverride = { ok: false, code: 'IMPORT_FAILED', message: 'cannot import' };
            expect(await sync.handoff()).toEqual({ ok: true, warning: 'stale_invalid' });
        });

        it('lets the message through with a warning during preview and does not write', async () => {
            const sync = await attached();
            editor.edit('format: tscene\n.: {name: Canvas}\n');
            editor.state = { ...editor.state, inPreview: true };
            expect(await sync.handoff()).toEqual({ ok: true, warning: 'deferred_preview' });
            expect(editor.count('save')).toBe(0);
        });

        it('refuses to hand off a dirty canvas whose source path was deleted', async () => {
            const sync = await attached();
            editor.state = { ...editor.state, path: null, dirty: true };
            expect(await sync.handoff()).toMatchObject({ ok: false, reason: 'save-refused' });
            expect(editor.count('save')).toBe(0);
            expect(editor.count('reloadFromDisk')).toBe(0);
        });

        it('defers handoff of a runtime preview even when it has no source path', async () => {
            const sync = await attached();
            editor.state = { ...editor.state, uuid: 'runtime', path: null, inPreview: true, dirty: true };
            expect(await sync.handoff()).toEqual({ ok: true, warning: 'deferred_preview' });
            expect(documents.saved).toEqual([]);
            expect(editor.count('save')).toBe(0);
            expect(editor.count('reloadFromDisk')).toBe(0);
        });

        it('ignores a different dirty canvas without a source path when canvasUuid is bound', async () => {
            const sync = await attached({ canvasUuid: ROOT_UUID });
            editor.state = { ...editor.state, uuid: SIBLING_UUID, path: null, dirty: true };
            expect(await sync.handoff()).toEqual({ ok: true });
            expect(editor.count('save')).toBe(0);
            expect(editor.count('reloadFromDisk')).toBe(0);
        });

        it('allows a legacy reload that cannot supply a source digest', async () => {
            const sync = await attached();
            editor.state.sourceDigest = undefined;
            editor.reloadOverride = { ok: true, code: 'OK' };
            expect(await sync.handoff()).toEqual({ ok: true });
            expect(editor.count('reloadFromDisk')).toBe(1);
        });

        it('stops the message when the final reconcile fails for another reason', async () => {
            const sync = await attached();
            agentWrites(rootFile, 'format: tscene\n.: {name: Agent}\n');
            editor.reloadOverride = { ok: false, code: 'UUID_MISMATCH', message: 'another asset is open' };
            expect(await sync.handoff()).toEqual({ ok: false, reason: 'reconcile-failed', message: 'another asset is open' });
        });
    });

    describe('save', () => {
        it('writes a dirty canvas conditionally and reports the canvas aligned', async () => {
            const sync = await attached();
            const loaded = digestOf(rootFile);
            editor.edit('format: tscene\n.: {name: Canvas}\n');
            expect(await sync.save('save')).toEqual({ status: 'unchanged' });
            expect(editor.last('save')).toEqual({ urlOrUUID: ROOT_UUID, checkConflict: true, expectedDigest: loaded });
            expect(await sync.reconcile()).toEqual({ status: 'unchanged' });
        });

        it('does not write a clean canvas', async () => {
            const sync = await attached();
            expect(await sync.save('close')).toEqual({ status: 'unchanged' });
            expect(editor.count('save')).toBe(0);
        });

        it('raises a conflict carrying the origin instead of writing over a changed closure', async () => {
            const sync = await attached();
            editor.edit('format: tscene\n.: {name: Canvas}\n');
            agentWrites(siblingFile, 'format: tprefab\n.: {name: Agent}\n');
            const result = await sync.save('close');
            expect(result).toMatchObject({ status: 'conflict', conflict: { origin: 'close', changed: [{ path: siblingFile }] } });
            expect(editor.count('save')).toBe(0);
            expect(events).toEqual([result]);
        });

        it('defers during preview and passes other save failures through', async () => {
            const sync = await attached();
            editor.edit('format: tscene\n.: {name: Canvas}\n');
            editor.state = { ...editor.state, inPreview: true };
            expect(await sync.save('save')).toEqual({ status: 'deferred_preview' });

            editor.state = { ...editor.state, inPreview: false };
            editor.saveError = new Error('disk is full');
            expect(await sync.save('save')).toEqual({ status: 'failed', message: 'disk is full' });
        });

        it('ends an open conflict once the save goes through', async () => {
            const { sync } = await conflicted();
            editor.state = { ...editor.state, sourceDigest: digestOf(rootFile) };
            expect(await sync.save('save')).toEqual({ status: 'unchanged' });
            expect(events.map(event => event.status)).toEqual(['conflict', 'unchanged']);
        });
    });

    describe('resolve', () => {
        it('take-disk discards the canvas edits and reloads', async () => {
            const { sync, conflict } = await conflicted();
            expect(await sync.resolve(conflict.id, 'take-disk')).toEqual({ status: 'reloaded' });
            expect(editor.last('reloadFromDisk')).toEqual({ expectedUuid: ROOT_UUID, discardDirty: true });
            expect(editor.count('save')).toBe(0);
            expect(editor.state.dirty).toBe(false);
            expect(events.map(event => event.status)).toEqual(['conflict', 'reloaded']);
            expect(await sync.reconcile()).toEqual({ status: 'unchanged' });
        });

        it('take-disk keeps the conflict open when the disk content cannot be imported', async () => {
            const { sync, conflict } = await conflicted();
            editor.reloadOverride = { ok: false, code: 'IMPORT_FAILED', message: 'cannot import', diagnostics: [] };
            expect(await sync.resolve(conflict.id, 'take-disk')).toEqual({
                status: 'stale_invalid', diagnostics: [], message: 'cannot import', conflict,
            });
            editor.reloadOverride = { ok: false, code: 'ASSET_NOT_FOUND', message: 'asset is gone' };
            expect(await sync.resolve(conflict.id, 'take-disk')).toEqual({ status: 'failed', message: 'asset is gone', conflict });
            expect(events).toHaveLength(1);
        });

        it('keep-local writes the root against the disk digest the user saw', async () => {
            const { sync, conflict } = await conflicted();
            const seen = digestOf(rootFile);
            expect(seen).not.toBe(editor.state.sourceDigest);

            expect(await sync.resolve(conflict.id, 'keep-local')).toEqual({ status: 'unchanged' });
            expect(editor.last('save')).toEqual({ urlOrUUID: ROOT_UUID, checkConflict: true, expectedDigest: seen });
            expect(readFileSync(rootFile, 'utf8')).toBe('format: tscene\n.: {name: Canvas}\n');
            expect(editor.count('reloadFromDisk')).toBe(0);
            expect(events.map(event => event.status)).toEqual(['conflict', 'unchanged']);
        });

        it('keep-local reloads after the save when a nested prefab was part of the conflict', async () => {
            const { sync, conflict } = await conflicted(childFile);
            expect(await sync.resolve(conflict.id, 'keep-local')).toEqual({ status: 'reloaded' });
            expect(editor.calls.filter(call => call[0] === 'save' || call[0] === 'reloadFromDisk')).toEqual([
                ['save', { urlOrUUID: ROOT_UUID, checkConflict: true, expectedDigest: conflict.closure[0].diskDigest }],
                ['reloadFromDisk', { expectedUuid: ROOT_UUID }],
            ]);
            expect(editor.state.dependencies[0].sourceDigest).toBe(digestOf(childFile));
            expect(events.map(event => event.status)).toEqual(['conflict', 'reloaded']);
        });

        it('keep-local does not report alignment when the follow-up reload fails', async () => {
            const { sync, conflict } = await conflicted(childFile);
            editor.reloadOverride = { ok: false, code: 'IMPORT_FAILED', message: 'cannot import' };
            const result = await sync.resolve(conflict.id, 'keep-local');
            expect(result).toMatchObject({ status: 'stale_invalid', conflict: { id: conflict.id } });
            expect(events).toHaveLength(1);
        });

        it('keep-local raises a fresh conflict when the write is refused', async () => {
            const { sync, conflict } = await conflicted();
            editor.beforeSave = () => agentWrites(rootFile, 'format: tscene\n.: {name: AgentAgain}\n');
            const result = await sync.resolve(conflict.id, 'keep-local');
            expect(result.status).toBe('conflict');
            expect(result.conflict?.id).not.toBe(conflict.id);
            expect(result.conflict?.changed).toEqual([expect.objectContaining({ path: rootFile, diskDigest: digestOf(rootFile) })]);
            expect(readFileSync(rootFile, 'utf8')).toBe('format: tscene\n.: {name: AgentAgain}\n');
        });

        it.each([
            ['the open asset', () => { editor.state = { ...editor.state, uuid: SIBLING_UUID }; }],
            ['the editor generation', () => { editor.state = { ...editor.state, generation: 2 }; }],
            ['the changed file again', () => agentWrites(rootFile, 'format: tscene\n.: {name: AgentAgain}\n')],
            ['a previously unchanged nested prefab', () => agentWrites(siblingFile, 'format: tprefab\n.: {name: Agent}\n')],
            ['a deleted nested prefab', () => rmSync(childFile)],
        ])('voids the decision when %s changed before the click', async (_label, change) => {
            for (const choice of ['keep-local', 'take-disk'] as const) {
                const { sync, conflict } = await conflicted();
                events.length = 0;
                change();
                const before = readFileSync(rootFile, 'utf8');

                const result = await sync.resolve(conflict.id, choice);
                expect(result.status).toBe('conflict');
                expect(result.conflict?.id).not.toBe(conflict.id);
                expect(result.conflict?.origin).toBe('reconcile');
                expect(events).toEqual([result]);
                expect(editor.count('save')).toBe(0);
                expect(editor.count('reloadFromDisk')).toBe(0);
                expect(readFileSync(rootFile, 'utf8')).toBe(before);

                editor.calls.length = 0;
                editor.state = { ...editor.state, uuid: ROOT_UUID, generation: 1 };
                writeFileSync(rootFile, 'format: tscene\n.: {name: Main}\n', 'utf8');
                writeFileSync(childFile, 'format: tprefab\n.: {name: Enemy}\n', 'utf8');
                writeFileSync(siblingFile, 'format: tprefab\n.: {name: Coin}\n', 'utf8');
                editor.load();
            }
        });

        it('keeps the origin of the voided conflict', async () => {
            const sync = await attached();
            editor.edit('format: tscene\n.: {name: Canvas}\n');
            agentWrites(rootFile, 'format: tscene\n.: {name: Agent}\n');
            const first = await sync.save('close');
            agentWrites(rootFile, 'format: tscene\n.: {name: AgentAgain}\n');
            const second = await sync.resolve(first.conflict!.id, 'keep-local');
            expect(second.conflict).toMatchObject({ origin: 'close' });
            expect(editor.count('save')).toBe(0);
        });

        it('re-evaluates instead of acting on an unknown or already resolved conflict id', async () => {
            const { sync, conflict } = await conflicted();
            expect(await sync.resolve('not-a-conflict', 'take-disk')).toEqual({ status: 'conflict', conflict });
            expect(editor.count('reloadFromDisk')).toBe(0);

            expect(await sync.resolve(conflict.id, 'take-disk')).toEqual({ status: 'reloaded' });
            expect(await sync.resolve(conflict.id, 'keep-local')).toEqual({ status: 'unchanged' });
            expect(editor.count('save')).toBe(0);
        });
    });

    describe('worker restart', () => {
        it('turns protection back on when the worker reports it off while attached', async () => {
            const sync = await attached();
            expect(editor.count('setImplicitSaveCheckConflict')).toBe(1);

            editor.protection = false;
            editor.state = { ...editor.state, generation: 2 };
            expect(await sync.reconcile()).toEqual({ status: 'unchanged' });
            expect(editor.protection).toBe(true);
            expect(editor.calls.slice(-2)).toEqual([['querySyncState'], ['setImplicitSaveCheckConflict', true]]);

            await sync.reconcile();
            expect(editor.count('setImplicitSaveCheckConflict')).toBe(2);
        });

        it('re-enables protection before a handoff save is attempted', async () => {
            const sync = await attached();
            editor.protection = false;
            editor.edit('format: tscene\n.: {name: Canvas}\n');
            expect(await sync.handoff()).toEqual({ ok: true });
            const order = editor.calls.map(call => call[0]);
            expect(order.lastIndexOf('setImplicitSaveCheckConflict')).toBeLessThan(order.indexOf('save'));
            expect(editor.protection).toBe(true);
        });

        it('leaves a state without the flag alone', async () => {
            const sync = await attached();
            editor.querySyncState = async () => ({ ...editor.state });
            expect(await sync.reconcile()).toEqual({ status: 'unchanged' });
            expect(editor.count('setImplicitSaveCheckConflict')).toBe(1);
        });
    });

    describe('serialization', () => {
        it('runs concurrent calls one at a time in call order', async () => {
            const sync = await attached();
            const trace: string[] = [];
            let running = 0;
            let overlapped = false;
            const query = editor.querySyncState.bind(editor);
            editor.querySyncState = async () => {
                running++;
                overlapped ||= running > 1;
                await new Promise(done => setTimeout(done, 2));
                running--;
                return query();
            };
            editor.edit('format: tscene\n.: {name: Canvas}\n');

            const order = ['handoff', 'reconcile', 'save', 'reconcile', 'handoff', 'save'] as const;
            const results = await Promise.all(order.map((method, i) => {
                const run = method === 'save' ? sync.save('save') : sync[method]();
                return run.then(result => { trace.push(`${i}:${method}`); return result; });
            }));

            expect(trace).toEqual(order.map((method, i) => `${i}:${method}`));
            expect(overlapped).toBe(false);
            expect(results).toEqual([
                { ok: true }, { status: 'unchanged' }, { status: 'unchanged' },
                { status: 'unchanged' }, { ok: true }, { status: 'unchanged' },
            ]);
            expect(editor.count('save')).toBe(1);
        });

        it('keeps the queue moving after a port throws', async () => {
            const sync = await attached();
            const query = editor.querySyncState.bind(editor);
            let fail = true;
            editor.querySyncState = async () => {
                if (fail) { fail = false; throw new Error('worker restarted'); }
                return query();
            };
            const [first, second] = await Promise.all([sync.reconcile(), sync.reconcile()]);
            expect(first).toEqual({ status: 'failed', message: 'worker restarted' });
            expect(second).toEqual({ status: 'unchanged' });

            editor.setImplicitSaveCheckConflict = async () => { throw new Error('worker is gone'); };
            await expect(sync.dispose()).rejects.toThrow('worker is gone');
            await expect(sync.dispose()).resolves.toBeUndefined();
            expect(await sync.reconcile()).toEqual({ status: 'unchanged' });
        });

        it('lets a listener call back into the sync without deadlocking', async () => {
            const sync = await attached();
            let nested: Promise<SyncResult> | undefined;
            sync.onDidChange(result => {
                if (result.status === 'conflict') nested ??= sync.resolve(result.conflict!.id, 'take-disk');
            });
            editor.edit('format: tscene\n.: {name: Canvas}\n');
            agentWrites(rootFile, 'format: tscene\n.: {name: Agent}\n');
            expect((await sync.handoff()).ok).toBe(false);
            expect(await nested).toEqual({ status: 'reloaded' });
        });

        it('stops notifying a disposed listener and survives a throwing one', async () => {
            const sync = await attached();
            const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
            const seen: SyncResult[] = [];
            sync.onDidChange(() => { throw new Error('listener bug'); });
            const subscription = sync.onDidChange(result => seen.push(result));
            editor.edit('format: tscene\n.: {name: Canvas}\n');
            agentWrites(rootFile, 'format: tscene\n.: {name: Agent}\n');
            const result = await sync.reconcile();
            expect(seen).toEqual([result]);
            subscription.dispose();
            await sync.resolve(result.conflict!.id, 'take-disk');
            expect(seen).toHaveLength(1);
            expect(events).toHaveLength(2);
            warn.mockRestore();
        });
    });

    describe('enhanced sync protection, tokens and runSynced', () => {
        let enhEditor: FakeEditor;
        let enhEvents: SyncResult[];

        function createEnhanced(options?: SceneSyncOptions) {
            const sync = createSceneSync({ editor: enhEditor, documents }, options);
            sync.onDidChange(result => enhEvents.push(result));
            return sync;
        }

        async function attachedEnhanced(options?: SceneSyncOptions) {
            const sync = createEnhanced(options);
            await sync.attach();
            enhEditor.calls.length = 0;
            enhEditor.queryCount = 0;
            return sync;
        }

        async function enhancedConflicted(changedFile = rootFile) {
            const sync = await attachedEnhanced();
            enhEditor.edit('format: tscene\n.: {name: Canvas1}\n');
            agentWrites(changedFile, 'format: tscene\n.: {name: Agent}\n');
            const result = await sync.reconcile();
            expect(result.status).toBe('conflict');
            return { sync, conflict: result.conflict as ConflictSnapshot };
        }

        beforeEach(() => {
            enhEditor = new FakeEditor(
                {
                    root: rootFile,
                    deps: [{ uuid: CHILD_UUID, path: childFile }, { uuid: SIBLING_UUID, path: siblingFile }],
                },
                { enhanced: true },
            );
            enhEvents = [];
        });

        const canvas = () => ({
            uuid: ROOT_UUID, generation: 1, runtimeId: 'rt-1', editRevision: 2,
        });

        it.each([true, false])('refuses a busy explicit save without settling the conflict (dirty=%s)', async dirty => {
            const { sync, conflict } = await enhancedConflicted();
            enhEditor.state.busy = true;
            enhEditor.state.dirty = dirty;
            expect(await sync.save('save')).toEqual({
                status: 'failed', message: 'canvas has an edit in progress', conflict, ...(dirty ? { dirty: true } : {}),
            });
            expect(enhEditor.count('save')).toBe(0);
            expect(enhEvents).toHaveLength(1);
        });

        it('guards an explicit save and reports a new edit after the write without requesting a token', async () => {
            const sync = await attachedEnhanced();
            const expectedDigest = digestOf(rootFile);
            enhEditor.edit('saved');
            enhEditor.afterSave = () => enhEditor.edit('new draft');
            expect(await sync.save('save')).toEqual({ status: 'unchanged', dirty: true });
            expect(enhEditor.last('save')).toEqual({
                urlOrUUID: ROOT_UUID, checkConflict: true, expectedDigest, expectedCanvas: canvas(),
            });
            expect(readFileSync(rootFile, 'utf8')).toBe('saved');
            enhEditor.afterSave = undefined;
            expect(await sync.save('save')).toEqual({ status: 'unchanged' });
        });

        it.each([false, true])('resamples a stale save without claiming the draft was saved (disk changed=%s)', async changed => {
            const original = readFileSync(rootFile, 'utf8');
            const { sync, conflict } = await enhancedConflicted();
            agentWrites(rootFile, original);
            enhEditor.beforeSave = () => {
                enhEditor.edit('later edit');
                if (changed) agentWrites(rootFile, 'external edit');
            };
            const result = await sync.save('save');
            expect(enhEditor.last('save').expectedCanvas).toEqual(canvas());
            expect(result.code).toBe('STALE_SNAPSHOT');
            if (changed) {
                expect(result).toMatchObject({ status: 'conflict', conflict: { changed: [{ path: rootFile }] } });
                expect(result.conflict!.id).not.toBe(conflict.id);
            } else {
                expect(result).toMatchObject({ status: 'failed', dirty: true, conflict });
                expect(enhEvents).toHaveLength(1);
            }
            expect(readFileSync(rootFile, 'utf8')).toBe(changed ? 'external edit' : original);
        });

        it.each([true, false])('rejects a removed prefab UUID even if its bytes are replaced (path known=%s)', async known => {
            const revision = jest.fn(createDefaultDiskPort().revision);
            const sync = createSceneSync({ editor: enhEditor, documents, disk: { revision } });
            await sync.attach();
            enhEditor.edit('dirty');
            const { token } = await sync.reconcile({ token: true });
            expect(token).toBeDefined();
            revision.mockClear();
            const bytes = readFileSync(childFile);
            rmSync(childFile);
            writeFileSync(childFile, bytes);
            documents.drafts.set(childFile, { text: 'unrelated draft', version: 1 });
            Object.assign(enhEditor.state.dependencies[0], { missing: true, path: known ? childFile : '' });
            const result = await sync.reconcile({ token: true });
            expect(result).toMatchObject({ status: 'conflict', conflict: {
                changed: [{ path: known ? childFile : CHILD_UUID, diskDigest: null }],
            } });
            expect(result.token).toBeUndefined();
            expect(await sync.save('save', { token: true })).toEqual(result);
            expect(await sync.handoff()).toMatchObject({ ok: false, reason: 'conflict', conflict: result.conflict });
            expect(await sync.runSynced(jest.fn(), { mode: 'read', expectedToken: token })).toEqual({
                ok: false, ran: false, code: 'STALE_SNAPSHOT', changed: ['disk'],
            });
            expect(revision).not.toHaveBeenCalledWith(childFile);
            expect(revision).not.toHaveBeenCalledWith(CHILD_UUID);
            expect(enhEditor.count('save')).toBe(0);
        });

        it('does not lose a missing child when the current prefab moves to its former path', async () => {
            const sync = await attachedEnhanced();
            enhEditor.edit('dirty');
            enhEditor.state.path = childFile;
            enhEditor.state.sourceDigest = digestOf(childFile);
            enhEditor.state.dependencies[0].missing = true;
            const result = await sync.reconcile({ token: true });
            expect(result).toMatchObject({ status: 'conflict', conflict: {
                changed: [{ path: CHILD_UUID, diskDigest: null }],
            } });
            expect(result.token).toBeUndefined();
        });

        it('does not mistake a missing text child of a JSON canvas for a confirmed root deletion', async () => {
            const close = jest.fn(async () => true);
            Object.assign(enhEditor, { close });
            const sync = await attachedEnhanced();
            enhEditor.state.path = join(dir, 'assets/Main.scene');
            enhEditor.state.sourceDigest = undefined;
            enhEditor.state.dependencies[0].missing = true;
            enhEditor.edit('dirty');
            const { conflict } = await sync.reconcile();
            const second = enhEditor.queryCount + 2;
            enhEditor.beforeQuery = n => { if (n === second) enhEditor.state.path = null; };
            expect(await sync.discardAndClose(conflict!.id)).toMatchObject({ ok: false, code: 'STALE_SNAPSHOT' });
            expect(close).not.toHaveBeenCalled();
        });

        it('refuses to write a document if the dependency disappeared while looking up drafts', async () => {
            const sync = await attachedEnhanced();
            documents.drafts.set(childFile, { text: 'draft', version: 1 });
            enhEditor.beforeQuery = n => { if (n === 2) enhEditor.state.dependencies[0].missing = true; };
            expect(await sync.handoff()).toMatchObject({ ok: false, reason: 'canvas-changed' });
            expect(documents.saved).toEqual([]);
        });

        it('bounds retries when a missing clean source keeps returning a stale reload refusal', async () => {
            const sync = await attachedEnhanced();
            enhEditor.state.path = null;
            enhEditor.reloadOverride = { ok: false, code: 'DIRTY', message: 'Stale canvas snapshot: busy' };
            enhEditor.beforeQuery = n => { if (n > 3) throw new Error('unbounded reload retry'); };
            expect(await sync.reconcile()).toMatchObject({ status: 'failed' });
            expect(enhEditor.count('reloadFromDisk')).toBe(2);
        });

        it('retains a deleted root conflict across AssetDB refresh, ignores replacement bytes and closes by UUID', async () => {
            const close = jest.fn(async () => true);
            Object.assign(enhEditor, { close });
            const sync = await attachedEnhanced();
            enhEditor.edit('dirty');
            const bytes = readFileSync(rootFile);
            rmSync(rootFile);
            const { conflict } = await sync.reconcile();
            expect(conflict!.changed).toEqual([{ path: rootFile, loadedDigest: enhEditor.state.sourceDigest, diskDigest: null }]);
            enhEditor.state.path = null;
            writeFileSync(rootFile, bytes);
            expect(await sync.reconcile({ token: true })).toEqual({ status: 'conflict', conflict });
            expect(await sync.save('save', { token: true })).toEqual({ status: 'conflict', conflict });
            expect(await sync.handoff()).toMatchObject({ ok: false, reason: 'save-refused' });
            expect(enhEvents).toHaveLength(1);
            expect(await sync.discardAndClose(conflict!.id)).toEqual({ ok: true });
            expect(close.mock.calls).toEqual([[{ urlOrUUID: ROOT_UUID, save: false, expectedCanvas: canvas() }]]);
            expect(enhEditor.count('save') + enhEditor.count('reloadFromDisk')).toBe(0);
        });

        it.each([true, false])('only permits a path loss during guarded close for a confirmed deletion (deleted=%s)', async deleted => {
            const close = jest.fn(async () => true);
            Object.assign(enhEditor, { close });
            const sync = await attachedEnhanced();
            enhEditor.edit('dirty');
            if (deleted) rmSync(rootFile);
            else agentWrites(rootFile, 'changed');
            const { conflict } = await sync.reconcile();
            const next = enhEditor.queryCount + (deleted ? 2 : 1);
            enhEditor.beforeQuery = n => {
                if (n === next) {
                    if (!deleted) rmSync(rootFile);
                    enhEditor.state.path = null;
                }
            };
            expect(await sync.discardAndClose(conflict!.id)).toMatchObject(deleted
                ? { ok: true } : { ok: false, code: 'STALE_SNAPSHOT', conflict });
            expect(close).toHaveBeenCalledTimes(deleted ? 1 : 0);
        });

        it('uses the last known root for a missing source, keeping failed resolution choices actionable', async () => {
            const sync = await attachedEnhanced();
            enhEditor.edit('draft');
            enhEditor.state.path = null;
            enhEditor.reloadOverride = { ok: false, code: 'ASSET_NOT_FOUND', message: 'missing' };
            enhEditor.saveError = new TsceneSaveConflictError(rootFile, 'missing');
            const { conflict } = await sync.save('save');
            expect(conflict!.closure[0]).toMatchObject({ path: rootFile, diskDigest: null });
            expect(await sync.resolve(conflict!.id, 'take-disk')).toMatchObject({ status: 'failed', conflict });
            expect(enhEditor.last('reloadFromDisk')).toEqual({ expectedUuid: ROOT_UUID, expectedCanvas: canvas(), discardDirty: true });
            expect(await sync.resolve(conflict!.id, 'keep-local')).toMatchObject({ status: 'conflict', conflict });
            expect(enhEditor.last('save')).toMatchObject({ urlOrUUID: ROOT_UUID, checkConflict: true, expectedCanvas: canvas() });
        });

        it('fails handoff of a clean deleted canvas and defers preview with no path', async () => {
            const sync = await attachedEnhanced();
            enhEditor.state.path = null;
            enhEditor.state.inPreview = true;
            expect(await sync.reconcile()).toEqual({ status: 'deferred_preview' });
            expect(await sync.save('save')).toEqual({ status: 'deferred_preview' });
            enhEditor.state.inPreview = false;
            enhEditor.reloadOverride = { ok: false, code: 'ASSET_NOT_FOUND' };
            expect(await sync.handoff()).toMatchObject({ ok: false, reason: 'reconcile-failed' });
            expect(enhEditor.last('reloadFromDisk')).toEqual({
                expectedUuid: ROOT_UUID, expectedCanvas: { ...canvas(), editRevision: 1 },
            });
            expect(enhEditor.count('save')).toBe(0);
        });

        it('refuses busy handoff before document and editor work', async () => {
            const sync = await attachedEnhanced();
            const get = jest.spyOn(documents, 'get');
            enhEditor.state.busy = true;
            expect(await sync.handoff()).toMatchObject({ ok: false, reason: 'busy' });
            expect(get).not.toHaveBeenCalled();
            expect(documents.saved).toEqual([]);
            expect(enhEditor.count('save') + enhEditor.count('reloadFromDisk')).toBe(0);
        });

        it.each(['clean tab', 'dirty tab', 'switched canvas'])(
            'rechecks the canvas before writing or reloading after an asynchronous document read (%s)', async change => {
                const reading = deferred();
                const resume = deferred();
                const sync = createSceneSync({ editor: enhEditor, documents: {
                    async get(path) {
                        if (path === childFile) {
                            reading.resolve();
                            await resume.promise;
                        }
                        return documents.get(path);
                    },
                    save: documents.save.bind(documents),
                } });
                await sync.attach();
                if (change === 'dirty tab') documents.drafts.set(childFile, { text: 'draft', version: 1 });
                if (change === 'switched canvas') agentWrites(rootFile, 'changed');

                const handoff = sync.handoff();
                await reading.promise;
                if (change === 'switched canvas') enhEditor.state.generation++;
                else enhEditor.edit('concurrent');
                resume.resolve();

                expect(await handoff).toEqual(change === 'dirty tab'
                    ? { ok: false, reason: 'dual-dirty', paths: [childFile] }
                    : { ok: false, reason: 'canvas-changed' });
                expect(documents.saved).toEqual([]);
                expect(enhEditor.count('save')).toBe(0);
                expect(enhEditor.count('reloadFromDisk')).toBe(0);
            });

        it('detects a canvas edit during handoff reconciliation even if the disk is unchanged', async () => {
            const sync = await attachedEnhanced();
            enhEditor.beforeQuery = n => {
                if (n === 3) enhEditor.edit('after the pre-reconcile check');
            };
            expect(await sync.handoff()).toMatchObject({ ok: false, reason: 'canvas-changed' });
            expect(enhEditor.count('save')).toBe(0);
            expect(enhEditor.count('reloadFromDisk')).toBe(0);
        });

        it.each(['reconcile', 'save'])('detects edits during the final disk read after handoff %s', async branch => {
            const disk = createDefaultDiskPort();
            let rootReads = 0;
            const sync = createSceneSync({ editor: enhEditor, disk: {
                async revision(path) {
                    const digest = await disk.revision(path);
                    if (path === rootFile && ++rootReads === 2) enhEditor.edit('concurrent');
                    return digest;
                },
            } });
            await sync.attach();
            if (branch === 'save') enhEditor.edit('initial');
            expect(await sync.handoff()).toMatchObject({ ok: false, reason: 'canvas-changed' });
            expect(enhEditor.count('save')).toBe(branch === 'save' ? 1 : 0);
        });

        it.each(['success', 'rollback'])('blocks handoff after a reload swap edit on %s', async outcome => {
            const sync = await attachedEnhanced();
            agentWrites(rootFile, 'changed');
            const response: IReloadFromDiskResult & { editedDuringSwap: boolean } = outcome === 'success'
                ? { ok: true, code: 'OK', editedDuringSwap: true }
                : { ok: false, code: 'LOAD_FAILED', editedDuringSwap: true, rolledBack: true };
            enhEditor.reloadOverride = response;
            expect(await sync.handoff()).toMatchObject({ ok: false, reason: 'canvas-changed' });
            if (outcome === 'rollback') {
                expect(await sync.reconcile()).toMatchObject({ status: 'stale_invalid', dirty: true });
            }
        });

        it('blocks handoff when a failed reload cannot restore the canvas', async () => {
            const sync = await attachedEnhanced();
            agentWrites(rootFile, 'changed');
            enhEditor.reloadOverride = { ok: false, code: 'LOAD_FAILED', rolledBack: false };
            expect(await sync.handoff()).toMatchObject({
                ok: false, reason: 'reconcile-failed', message: expect.stringContaining('could not be restored'),
            });
            expect(await sync.reconcile()).toMatchObject({ status: 'failed' });
        });

        it('detects a saved draft edited again while the canvas reloads', async () => {
            const sync = await attachedEnhanced();
            documents.drafts.set(childFile, { text: 'draft', version: 1 });
            enhEditor.afterReload = () => documents.drafts.set(childFile, { text: 'again', version: 3 });
            expect(await sync.handoff()).toEqual({ ok: false, reason: 'document-changed', paths: [childFile] });
            expect(documents.saved).toEqual([[childFile, 1]]);
        });

        it('checks dirty documents of dependencies first loaded during handoff', async () => {
            const sync = await attachedEnhanced();
            enhEditor.state.dependencies = enhEditor.state.dependencies.filter(dep => dep.uuid !== SIBLING_UUID);
            documents.drafts.set(siblingFile, { text: 'new dependency draft', version: 1 });
            agentWrites(rootFile, 'include sibling');
            expect(await sync.handoff()).toEqual({ ok: false, reason: 'document-changed', paths: [siblingFile] });
            expect(documents.saved).toEqual([]);
            expect(enhEditor.count('reloadFromDisk')).toBe(1);
        });

        it('allows clean documents opened during handoff reload', async () => {
            const sync = await attachedEnhanced();
            agentWrites(rootFile, 'changed');
            enhEditor.afterReload = () => {
                documents.get = path => path === childFile ? { dirty: false, version: 1 } : null;
            };
            expect(await sync.handoff()).toEqual({ ok: true });
            expect(enhEditor.count('reloadFromDisk')).toBe(1);
        });

        it('refuses handoff when disk keeps changing through all reload attempts', async () => {
            const sync = await attachedEnhanced();
            agentWrites(rootFile, 'changed');
            enhEditor.afterReload = () => agentWrites(rootFile, 'changed again ' + enhEditor.state.generation);
            expect(await sync.handoff()).toEqual({
                ok: false, reason: 'reconcile-failed', message: 'disk changed again during handoff',
            });
            expect(enhEditor.count('reloadFromDisk')).toBe(2);
        });

        it.each(['runtime', 'generation', 'edit', 'dirty', 'busy', 'member', 'disk', 'root', 'stale', 'refused', 'success'])(
            'binds one handoff save to the original canvas and rechecks %s', async change => {
                const sync = await attachedEnhanced();
                enhEditor.edit('new');
                if (change === 'stale') enhEditor.saveError = { code: 'STALE_SNAPSHOT' };
                if (change === 'refused') enhEditor.saveError = new TsceneSaveConflictError(rootFile, 'saving');
                enhEditor.afterSave = () => {
                    const state = enhEditor.state;
                    if (change === 'runtime') state.runtimeId = 'replacement';
                    if (change === 'generation') state.generation++;
                    if (change === 'edit') state.editRevision = 5;
                    if (change === 'dirty') state.dirty = true;
                    if (change === 'busy') state.busy = true;
                    if (change === 'member') state.dependencies[0].uuid = 'other';
                    if (change === 'disk') agentWrites(childFile, 'changed');
                    if (change === 'root') agentWrites(rootFile, 'changed');
                };
                const result = await sync.handoff();
                expect(result).toMatchObject(change === 'success' ? { ok: true }
                    : { ok: false, reason: change === 'refused' ? 'save-refused' : 'canvas-changed' });
                expect(enhEditor.count('save')).toBe(1);
                expect(enhEditor.last('save').expectedCanvas).toEqual(canvas());
                expect(enhEditor.count('reloadFromDisk')).toBe(0);
            });

        it.each(['sync', 'async', 'mixed'])('checks dual dirty and accepts disappearing clean drafts with %s get', async mode => {
            const port: DocumentPort = {
                get: path => mode === 'sync' || (mode === 'mixed' && path === rootFile)
                    ? documents.get(path) : Promise.resolve().then(() => documents.get(path)),
                save: documents.save.bind(documents),
            };
            const sync = createSceneSync({ editor, documents: port });
            await sync.attach();
            documents.drafts.set(childFile, { text: 'draft', version: 2 });
            editor.edit('edit');
            expect(await sync.handoff()).toEqual({ ok: false, reason: 'dual-dirty', paths: [childFile] });
            editor.load();
            expect(await sync.handoff()).toEqual({ ok: true });
            expect(documents.saved).toEqual([[childFile, 2]]);
            editor.edit('edit');
            expect(await sync.handoff()).toEqual({ ok: true });
            expect(editor.last('save')).not.toHaveProperty('expectedCanvas');
        });

        it.each(['draft dirty', 'draft version', 'canvas dirty', 'canvas version', 'draft replace', 'draft busy'])(
            'checks mutable IPC document observations after %s', async change => {
                const doc = { dirty: change.startsWith('draft'), version: 1 };
                const mutate = () => {
                    doc.dirty = change.endsWith('dirty');
                    if (change.endsWith('version')) doc.version++;
                    if (change.endsWith('replace')) enhEditor.state.generation++;
                    if (change.endsWith('busy')) enhEditor.state.busy = true;
                };
                const sync = createSceneSync({ editor: enhEditor, documents: {
                    get: async path => path === childFile ? doc : null,
                    save: async () => { mutate(); return { saved: true, version: 1 }; },
                } });
                await sync.attach();
                if (!doc.dirty) {
                    enhEditor.edit('edit');
                    enhEditor.afterSave = mutate;
                }
                const result = await sync.handoff();
                expect(result).toMatchObject(change.endsWith('busy') ? { reason: 'busy' } : change.endsWith('replace')
                    ? { reason: 'canvas-changed' } : { reason: 'document-changed', paths: [childFile] });
                expect(enhEditor.count('reloadFromDisk')).toBe(0);
            });

        it.each(['deleted', 'invalid'])('discards a confirmed %s source without loading it', async condition => {
            const close = jest.fn(async () => true);
            Object.assign(enhEditor, { close });
            const sync = await attachedEnhanced();
            const issued = await sync.reconcile({ token: true });
            expect(issued.token).toBeDefined();
            enhEditor.edit('edit');
            if (condition === 'deleted') rmSync(rootFile);
            else agentWrites(rootFile, 'format: [');
            const { conflict } = await sync.reconcile();
            enhEvents.length = 0;
            expect(await sync.discardAndClose(conflict!.id)).toEqual({ ok: true });
            expect(close.mock.calls).toEqual([[{ urlOrUUID: ROOT_UUID, save: false, expectedCanvas: canvas() }]]);
            expect(enhEvents).toEqual([{ status: 'no_editor' }]);
            expect(enhEditor.count('save') + enhEditor.count('reloadFromDisk')).toBe(0);
            expect(await sync.runSynced(jest.fn(), { mode: 'write', expectedToken: issued.token }))
                .toMatchObject({ ran: false, changed: ['unknown-token'] });
        });

        it.each(['id', 'dirty', 'edit', 'generation', 'runtime', 'root', 'child', 'during-read', 'stale-close',
            'busy', 'preview', 'false', 'throw', 'no-close', 'read-error'])('retains the conflict on refused discard (%s)', async change => {
            const close = jest.fn(async () => {
                if (change === 'stale-close') throw { code: 'STALE_SNAPSHOT' };
                if (change === 'throw') throw new Error('worker');
                return change !== 'false';
            });
            if (change !== 'no-close') Object.assign(enhEditor, { close });
            const { sync, conflict } = await enhancedConflicted();
            const state = enhEditor.state;
            if (change === 'dirty') state.dirty = false;
            if (change === 'edit') enhEditor.edit('another');
            if (change === 'generation') state.generation++;
            if (change === 'runtime') state.runtimeId = 'other';
            if (change === 'root') agentWrites(rootFile, 'newer');
            if (change === 'child') agentWrites(childFile, 'newer');
            if (change === 'busy') state.busy = true;
            if (change === 'preview') state.inPreview = true;
            if (change === 'read-error') { rmSync(childFile); mkdirSync(childFile); }
            if (change === 'during-read') {
                const second = enhEditor.queryCount + 2;
                enhEditor.beforeQuery = n => { if (n === second) enhEditor.edit('concurrent'); };
            }
            const code = change === 'no-close' ? 'UNSUPPORTED' : change === 'busy' ? 'BUSY' : change === 'preview' ? 'PREVIEW'
                : ['false', 'throw', 'read-error'].includes(change) ? 'CLOSE_FAILED' : 'STALE_SNAPSHOT';
            const res = await sync.discardAndClose(change === 'id' ? 'wrong' : conflict.id);
            expect(res).toMatchObject({ ok: false, code, conflict });
            if (!res.ok) res.conflict!.id = 'mutated';
            expect(await sync.discardAndClose('wrong')).toMatchObject({ conflict });
            expect(close).toHaveBeenCalledTimes(['false', 'throw', 'stale-close'].includes(change) ? 1 : 0);
            expect(enhEditor.count('save') + enhEditor.count('reloadFromDisk')).toBe(0);
        });

        it('never downgrades guarded discard on legacy workers', async () => {
            const close = jest.fn();
            Object.assign(editor, { close });
            const { sync, conflict } = await conflicted();
            expect(await sync.discardAndClose(conflict.id)).toMatchObject({ code: 'UNSUPPORTED' });
            expect(close).not.toHaveBeenCalled();
        });

        it.each(['keep-local', 'take-disk', 'child'] as const)('issues a usable token directly after %s', async action => {
            const { sync, conflict } = await enhancedConflicted(action === 'child' ? childFile : rootFile);
            const result = await sync.resolve(conflict.id, action === 'child' ? 'keep-local' : action, { token: true });
            if (action === 'child') expect(enhEditor.last('reloadFromDisk').expectedCanvas).toEqual(canvas());
            expect(result).toMatchObject({ dirty: false, token: expect.any(String) });
            expect(await sync.runSynced(() => 42, { mode: 'write', expectedToken: result.token })).toMatchObject({ ran: true, value: 42 });
        });

        it.each(['dirty', 'replacement', 'swap'])('withholds a resolution token after %s', async change => {
            const { sync, conflict } = await enhancedConflicted();
            enhEditor.afterSave = () => {
                if (change === 'dirty') enhEditor.edit('again');
                else enhEditor.state.generation++;
            };
            if (change === 'swap') enhEditor.reloadOverride = { ok: true, code: 'OK', editedDuringSwap: true } as IReloadFromDiskResult;
            const result = await sync.resolve(conflict.id, change === 'swap' ? 'take-disk' : 'keep-local', { token: true });
            expect(result.dirty).toBe(change !== 'replacement');
            expect(result.token).toBeUndefined();
        });

        it('issues a new conflict id and notifies listeners when canvas keeps being edited', async () => {
            const { sync, conflict: conflictA } = await enhancedConflicted();
            const revA = conflictA.runtime.editRevision!;
            enhEditor.edit('format: tscene\n.: {name: Canvas2}\n');

            const second = await sync.reconcile();
            expect(second.status).toBe('conflict');
            expect(second.conflict!.id).not.toBe(conflictA.id);
            expect(second.conflict!.runtime.editRevision).toBeGreaterThan(revA);
            expect(enhEvents).toHaveLength(2);
        });

        it('refuses stale conflict take-disk after further edits without calling reloadFromDisk', async () => {
            const { sync, conflict: conflictA } = await enhancedConflicted();
            enhEvents.length = 0;
            enhEditor.edit('format: tscene\n.: {name: Canvas2}\n');

            const res = await sync.resolve(conflictA.id, 'take-disk');
            expect(res.status).toBe('conflict');
            expect(res.code).toBe('STALE_SNAPSHOT');
            expect(res.conflict!.id).not.toBe(conflictA.id);
            expect(enhEvents).toEqual([res]);
            expect(enhEditor.count('reloadFromDisk')).toBe(0);
            expect(enhEditor.canvasText).toBe('format: tscene\n.: {name: Canvas2}\n');
        });

        it('refuses stale conflict keep-local after further edits without calling save', async () => {
            const { sync, conflict: conflictA } = await enhancedConflicted();
            const diskBefore = readFileSync(rootFile, 'utf8');
            enhEvents.length = 0;
            enhEditor.edit('format: tscene\n.: {name: Canvas2}\n');

            const res = await sync.resolve(conflictA.id, 'keep-local');
            expect(res.status).toBe('conflict');
            expect(res.code).toBe('STALE_SNAPSHOT');
            expect(res.conflict!.id).not.toBe(conflictA.id);
            expect(enhEvents).toEqual([res]);
            expect(enhEditor.count('save')).toBe(0);
            expect(readFileSync(rootFile, 'utf8')).toBe(diskBefore);
        });

        it('rejects take-disk when edited during reload and passes expectedCanvas from snapshot', async () => {
            const { sync, conflict: conflictA } = await enhancedConflicted();
            enhEditor.duringReload = () => {
                enhEditor.edit('format: tscene\n.: {name: EditedDuringImport}\n');
            };

            const res = await sync.resolve(conflictA.id, 'take-disk');
            expect(res.status).toBe('conflict');
            expect(res.code).toBe('STALE_SNAPSHOT');
            expect(res.conflict!.id).not.toBe(conflictA.id);
            expect(enhEditor.canvasText).toBe('format: tscene\n.: {name: EditedDuringImport}\n');
            expect(enhEditor.last('reloadFromDisk')).toEqual({
                expectedUuid: ROOT_UUID,
                discardDirty: true,
                expectedCanvas: {
                    runtimeId: conflictA.runtime.runtimeId,
                    uuid: conflictA.runtime.uuid,
                    generation: conflictA.runtime.generation,
                    editRevision: conflictA.runtime.editRevision,
                },
            });
        });

        it('reports a stale snapshot when edited during the guarded keep-local child reload', async () => {
            const { sync, conflict } = await enhancedConflicted(childFile);
            enhEditor.duringReload = () => enhEditor.edit('format: tscene\n.: {name: NewEdit}\n');
            const result = await sync.resolve(conflict.id, 'keep-local', { token: true });
            expect(result).toMatchObject({ status: 'conflict', code: 'STALE_SNAPSHOT' });
            expect(result.conflict!.id).not.toBe(conflict.id);
            expect(result.token).toBeUndefined();
            expect(enhEditor.count('save')).toBe(1);
            expect(enhEditor.count('reloadFromDisk')).toBe(1);
            expect(enhEditor.last('reloadFromDisk').expectedCanvas).toEqual(canvas());
            expect(enhEditor.canvasText).toContain('NewEdit');
            expect(enhEvents.at(-1)).toEqual(result);
        });

        it('maps keep-local save STALE_SNAPSHOT into a fresh conflict with code', async () => {
            const { sync, conflict: conflictA } = await enhancedConflicted();
            const diskBefore = readFileSync(rootFile, 'utf8');
            enhEditor.beforeSave = () => {
                enhEditor.edit('format: tscene\n.: {name: EditedBeforeSave}\n');
            };

            const res = await sync.resolve(conflictA.id, 'keep-local');
            expect(res.status).toBe('conflict');
            expect(res.code).toBe('STALE_SNAPSHOT');
            expect(res.conflict!.id).not.toBe(conflictA.id);
            expect(readFileSync(rootFile, 'utf8')).toBe(diskBefore);
        });

        it('rejects both resolve choices when worker runtimeId changed even with same generation', async () => {
            for (const choice of ['take-disk', 'keep-local'] as const) {
                const { sync, conflict: conflictA } = await enhancedConflicted();
                enhEditor.state = { ...enhEditor.state, runtimeId: 'rt-replacement' };
                const res = await sync.resolve(conflictA.id, choice);
                expect(res.status).toBe('conflict');
                expect(res.code).toBe('STALE_SNAPSHOT');
                expect(enhEditor.count('reloadFromDisk')).toBe(0);
                expect(enhEditor.count('save')).toBe(0);

                // Reset for next choice
                enhEditor = new FakeEditor(
                    {
                        root: rootFile,
                        deps: [{ uuid: CHILD_UUID, path: childFile }, { uuid: SIBLING_UUID, path: siblingFile }],
                    },
                    { enhanced: true },
                );
                writeFileSync(rootFile, 'format: tscene\n.: {name: Main}\n', 'utf8');
                enhEditor.load();
            }
        });

        it('converges with a second reload when disk changes once after the first reload', async () => {
            const sync = await attachedEnhanced();
            agentWrites(rootFile, 'format: tscene\n.: {name: DiskB}\n');
            let rewritten = false;
            enhEditor.afterReload = () => {
                if (!rewritten) {
                    rewritten = true;
                    agentWrites(rootFile, 'format: tscene\n.: {name: DiskC}\n');
                }
            };

            const res = await sync.reconcile({ token: true });
            expect(res.status).toBe('reloaded');
            expect(enhEditor.count('reloadFromDisk')).toBe(2);
            expect(enhEditor.state.sourceDigest).toBe(digestOf(rootFile));
            expect(res.token).toBeDefined();
        });

        it('caps reload retries at two when disk keeps changing and omits token', async () => {
            const sync = await attachedEnhanced();
            agentWrites(rootFile, 'format: tscene\n.: {name: Disk0}\n');
            let counter = 1;
            enhEditor.afterReload = () => {
                agentWrites(rootFile, `format: tscene\n.: {name: Disk${counter++}}\n`);
            };

            const res = await sync.reconcile({ token: true });
            expect(res.status).toBe('reloaded');
            expect(enhEditor.count('reloadFromDisk')).toBe(2);
            expect(res.token).toBeUndefined();
            expect(res.message).toBeTruthy();
        });

        it('retries once when reload is rejected with DIRTY while canvas remains clean', async () => {
            const sync = await attachedEnhanced();
            agentWrites(rootFile, 'format: tscene\n.: {name: DiskB}\n');
            let bumped = false;
            enhEditor.duringReload = () => {
                if (!bumped) {
                    bumped = true;
                    enhEditor.state = { ...enhEditor.state, editRevision: (enhEditor.state.editRevision ?? 0) + 1 };
                }
            };

            const res = await sync.reconcile();
            expect(res.status).toBe('reloaded');
            expect(enhEditor.count('reloadFromDisk')).toBe(2);
            expect(enhEvents).toEqual([]);
        });

        it('does not auto-reload while canvas reports busy', async () => {
            const sync = await attachedEnhanced();
            agentWrites(rootFile, 'format: tscene\n.: {name: DiskB}\n');
            enhEditor.state = { ...enhEditor.state, busy: true };

            const res = await sync.reconcile();
            expect(res.status).toBe('failed');
            expect(enhEditor.count('reloadFromDisk')).toBe(0);
            expect(enhEvents).toEqual([]);
        });

        it.each([false, true])('issues a token for an aligned canvas (dirty: %s)', async dirty => {
            const sync = await attachedEnhanced();
            if (dirty) enhEditor.edit('format: tscene\n.: {name: LocalDraft}\n');
            const res = await sync.reconcile({ token: true });
            expect(res).toMatchObject({ status: 'unchanged', dirty });
            expect(res.token).toBeDefined();
        });

        it.each<[string, () => Promise<SceneSync>, SyncResult['status']]>([
            ['the closure conflicts with a draft', async () => {
                const sync = await attachedEnhanced();
                enhEditor.edit('format: tscene\n.: {name: Draft}\n');
                agentWrites(rootFile, 'format: tscene\n.: {name: External}\n');
                return sync;
            }, 'conflict'],
            ['a preview scene is adopted', async () => {
                const sync = await attachedEnhanced();
                enhEditor.state = { ...enhEditor.state, inPreview: true };
                return sync;
            }, 'deferred_preview'],
            ['the changed disk content cannot be imported', async () => {
                const sync = await attachedEnhanced();
                agentWrites(rootFile, 'format: tscene\n.: {name: Broken}\n');
                enhEditor.reloadOverride = { ok: false, code: 'IMPORT_FAILED', message: 'broken' };
                return sync;
            }, 'stale_invalid'],
            ['the reload leaves the loaded digest missing', async () => {
                const sync = await attachedEnhanced();
                enhEditor.state = { ...enhEditor.state, sourceDigest: undefined };
                enhEditor.reloadOverride = { ok: true, code: 'OK', uuid: ROOT_UUID };
                return sync;
            }, 'reloaded'],
            ['the root is a JSON scene', async () => {
                const jsonRoot = join(dir, 'assets/Main.scene');
                writeFileSync(jsonRoot, '[]', 'utf8');
                const sync = await attachedEnhanced();
                enhEditor.state = { ...enhEditor.state, path: jsonRoot, sourceDigest: undefined, dependencies: [] };
                return sync;
            }, 'unchanged'],
            ['an edit is in progress', async () => {
                const sync = await attachedEnhanced();
                enhEditor.state = { ...enhEditor.state, busy: true };
                return sync;
            }, 'unchanged'],
            ['the port predates revision tracking', () => attached(), 'unchanged'],
            ['the sync is not attached', async () => createEnhanced(), 'unchanged'],
            ['another canvas is bound', () => attachedEnhanced({ canvasUuid: SIBLING_UUID }), 'no_editor'],
        ])('issues no token when %s', async (_case, setup, status) => {
            const sync = await setup();
            const res = await sync.reconcile({ token: true });
            expect(res.status).toBe(status);
            expect(res.token).toBeUndefined();
        });

        it('issues no token and reports the newer dirty state when an edit lands between the two samples', async () => {
            const sync = await attachedEnhanced();
            enhEditor.beforeQuery = n => {
                if (n === 2) enhEditor.edit('format: tscene\n.: {name: Raced}\n');
            };
            const res = await sync.reconcile({ token: true });
            expect(res).toMatchObject({ status: 'unchanged', dirty: true });
            expect(res.token).toBeUndefined();
        });

        it('reconciles before executing runSynced without expectedToken', async () => {
            const sync = await attachedEnhanced();
            agentWrites(rootFile, 'format: tscene\n.: {name: DiskB}\n');
            const trace: string[] = [];
            const origQuery = enhEditor.querySyncState.bind(enhEditor);
            const origReload = enhEditor.reloadFromDisk.bind(enhEditor);
            enhEditor.querySyncState = async () => { trace.push('query'); return origQuery(); };
            enhEditor.reloadFromDisk = async opts => { trace.push('reload'); return origReload(opts); };
            const genBefore = enhEditor.state.generation;

            const result = await sync.runSynced(ctx => {
                trace.push('fn');
                return ctx.canvas.generation;
            }, { mode: 'read' });

            expect(result.ok).toBe(true);
            if (result.ok) {
                expect(result.value).toBe(genBefore + 1);
                expect(result.token).toBeDefined();
            }
            expect(trace.indexOf('query')).toBeLessThan(trace.indexOf('reload'));
            expect(trace.indexOf('reload')).toBeLessThan(trace.indexOf('fn'));
        });

        it.each([
            ['canvas edit', (ed: FakeEditor) => ed.edit('format: tscene\n.: {name: Edited}\n'), 'edit'],
            ['root disk change', () => agentWrites(rootFile, 'format: tscene\n.: {name: DiskChanged}\n'), 'disk'],
            ['dependency disk change', () => agentWrites(childFile, 'format: tprefab\n.: {name: DepChanged}\n'), 'disk'],
            ['dependency member change', (ed: FakeEditor) => { ed.state = { ...ed.state, dependencies: ed.state.dependencies.slice(0, 1) }; }, 'members'],
            ['enter preview', (ed: FakeEditor) => { ed.state = { ...ed.state, inPreview: true }; }, 'preview'],
            ['editor closed', (ed: FakeEditor) => { ed.state = { ...ed.state, uuid: null, path: null }; }, 'closed'],
            ['runtimeId change', (ed: FakeEditor) => { ed.state = { ...ed.state, runtimeId: 'rt-new' }; }, 'runtime'],
        ] as const)('rejects stale token on %s without running fn, reload, or save', async (_label, mutate, expectedReason) => {
            const sync = await attachedEnhanced();
            const issued = await sync.reconcile({ token: true });
            expect(issued.token).toBeDefined();
            enhEditor.calls.length = 0;

            mutate(enhEditor);
            const fn = jest.fn();
            const res = await sync.runSynced(fn, { mode: 'write', expectedToken: issued.token! });
            expect(res).toMatchObject({ ok: false, ran: false, code: 'STALE_SNAPSHOT' });
            if (!res.ok && res.code === 'STALE_SNAPSHOT') {
                expect(res.changed).toContain(expectedReason);
            }
            expect(fn).not.toHaveBeenCalled();
            expect(enhEditor.count('reloadFromDisk')).toBe(0);
            expect(enhEditor.count('save')).toBe(0);
        });

        it('rejects disposed, fabricated, and foreign-instance tokens without running fn', async () => {
            const syncA = await attachedEnhanced();
            const syncB = await attachedEnhanced();
            const tokenA = (await syncA.reconcile({ token: true })).token!;
            const tokenB = (await syncB.reconcile({ token: true })).token!;
            const fn = jest.fn();

            // Foreign token
            expect(await syncA.runSynced(fn, { mode: 'write', expectedToken: tokenB }))
                .toEqual({ ok: false, ran: false, code: 'STALE_SNAPSHOT', changed: ['unknown-token'] });

            // Fabricated token
            expect(await syncA.runSynced(fn, { mode: 'write', expectedToken: 'st_fabricated' as SyncToken }))
                .toEqual({ ok: false, ran: false, code: 'STALE_SNAPSHOT', changed: ['unknown-token'] });

            // After dispose()
            await syncA.dispose();
            await syncA.attach();
            expect(await syncA.runSynced(fn, { mode: 'write', expectedToken: tokenA }))
                .toEqual({ ok: false, ran: false, code: 'STALE_SNAPSHOT', changed: ['unknown-token'] });

            expect(fn).not.toHaveBeenCalled();
            expect(enhEditor.count('reloadFromDisk')).toBe(0);
            expect(enhEditor.count('save')).toBe(0);
        });

        it('does not apply an old token to a newer aligned version after save', async () => {
            const sync = await attachedEnhanced();
            const tokenA = (await sync.reconcile({ token: true })).token!;

            enhEditor.edit('format: tscene\n.: {name: VersionB}\n');
            expect(await sync.save('save')).toEqual({ status: 'unchanged' });
            expect(await sync.reconcile()).toEqual({ status: 'unchanged' });

            const fn = jest.fn();
            const res = await sync.runSynced(fn, { mode: 'write', expectedToken: tokenA });
            expect(res.ok).toBe(false);
            expect(res.ran).toBe(false);
            if (!res.ok) expect(res.code).toBe('STALE_SNAPSHOT');
            expect(fn).not.toHaveBeenCalled();
        });

        it('consumes a token on write mode to prevent double submission', async () => {
            const sync = await attachedEnhanced();
            const token = (await sync.reconcile({ token: true })).token!;

            const first = await sync.runSynced(() => 'once', { mode: 'write', expectedToken: token });
            expect(first).toEqual({ ok: true, ran: true, value: 'once' });

            const fn = jest.fn();
            const second = await sync.runSynced(fn, { mode: 'write', expectedToken: token });
            expect(second).toEqual({ ok: false, ran: false, code: 'STALE_SNAPSHOT', changed: ['consumed'] });
            expect(fn).not.toHaveBeenCalled();
        });

        it('discards stale read results when canvas changes during callback', async () => {
            const sync = await attachedEnhanced();
            const fn = jest.fn(() => {
                enhEditor.edit('format: tscene\n.: {name: MidRead}\n');
                return 'stale-screenshot';
            });
            const res = await sync.runSynced(fn, { mode: 'read' });
            expect(res).toMatchObject({ ok: false, ran: true, code: 'STALE_RESULT' });
            expect('value' in res).toBe(false);
            if (!res.ok && res.code === 'STALE_RESULT') {
                expect(res.changed).toContain('edit');
            }
            expect(fn).toHaveBeenCalledTimes(1);
        });

        it('returns value and token on stable read without saving', async () => {
            const sync = await attachedEnhanced();
            const res = await sync.runSynced(() => 'clean-screenshot', { mode: 'read' });
            expect(res).toMatchObject({ ok: true, ran: true, value: 'clean-screenshot', token: expect.any(String) });
            expect(enhEditor.count('save')).toBe(0);
        });

        it('does not post-verify or retry write callbacks and keeps queue alive after failure', async () => {
            const sync = await attachedEnhanced();
            const writeOk = await sync.runSynced(() => {
                enhEditor.edit('format: tscene\n.: {name: Written}\n');
                return 'done';
            }, { mode: 'write' });
            expect(writeOk).toEqual({ ok: true, ran: true, value: 'done' });

            let sideEffectCount = 0;
            const boom = new Error('write failed midway');
            const writeFail = await sync.runSynced(() => {
                sideEffectCount++;
                throw boom;
            }, { mode: 'write' });
            expect(writeFail).toEqual({ ok: false, ran: true, code: 'CALLBACK_FAILED', error: boom });
            expect(sideEffectCount).toBe(1);
            expect(await sync.reconcile()).toEqual({ status: 'unchanged' });
        });

        it('keeps a save-as reopen refusal as the original write callback error', async () => {
            const sync = await attachedEnhanced();
            const error = Object.assign(new Error('db://assets/B.tscene was written but reopen refused: Stale canvas snapshot: x'), {
                code: 'SAVE_AS_REOPEN_REFUSED',
            });
            const result = await sync.runSynced(() => { throw error; }, { mode: 'write' });
            expect(result).toEqual({ ok: false, ran: true, code: 'CALLBACK_FAILED', error });
            expect('error' in result && result.error).toBe(error);
        });

        it('reports worker commit-point STALE_SNAPSHOT honestly with ran: true', async () => {
            const sync = await attachedEnhanced();
            const diskBefore = readFileSync(rootFile, 'utf8');
            const res = await sync.runSynced(async ctx => {
                enhEditor.edit('format: tscene\n.: {name: RacedBeforeCommit}\n');
                await enhEditor.save(withExpectedCanvas({ urlOrUUID: ROOT_UUID, checkConflict: true }, ctx.canvas));
            }, { mode: 'write' });

            expect(res).toEqual({ ok: false, ran: true, code: 'STALE_SNAPSHOT', changed: ['commit-point'] });
            expect(readFileSync(rootFile, 'utf8')).toBe(diskBefore);
            expect(isStaleSnapshotError({ code: 'STALE_SNAPSHOT' })).toBe(true);
            expect(isStaleSnapshotError({ errorCode: 'STALE_SNAPSHOT' })).toBe(true);
            expect(isStaleSnapshotError(new Error('Stale canvas snapshot: detail'))).toBe(true);
            expect(isStaleSnapshotError(new Error('other'))).toBe(false);
        });

        it('rejects both sync and post-await reentrant calls immediately without breaking the queue', async () => {
            const sync = await attachedEnhanced();

            // Sync reentrant call
            const syncReentry = await sync.runSynced(() => sync.reconcile(), { mode: 'read' });
            expect(syncReentry.ok).toBe(false);
            expect(syncReentry.ran).toBe(true);
            if (!syncReentry.ok && syncReentry.code === 'CALLBACK_FAILED') {
                expect((syncReentry.error as { code?: string }).code).toBe('REENTRANT_SYNC');
            } else {
                throw new Error('Expected CALLBACK_FAILED');
            }

            // Post-await reentrant call
            const asyncReentry = await sync.runSynced(async () => {
                await Promise.resolve();
                return await sync.reconcile();
            }, { mode: 'read' });
            expect(asyncReentry.ok).toBe(false);
            expect(asyncReentry.ran).toBe(true);
            if (!asyncReentry.ok && asyncReentry.code === 'CALLBACK_FAILED') {
                expect((asyncReentry.error as { code?: string }).code).toBe('REENTRANT_SYNC');
            } else {
                throw new Error('Expected CALLBACK_FAILED');
            }

            // Subsequent public calls still work normally
            expect(await sync.reconcile()).toEqual({ status: 'unchanged' });
        });

        it('queues concurrent external calls behind an active runSynced callback', async () => {
            const sync = await attachedEnhanced();
            const entered = deferred<void>();
            const release = deferred<void>();
            const order: string[] = [];

            const running = sync.runSynced(async () => {
                order.push('fn:start');
                entered.resolve();
                await release.promise;
                order.push('fn:end');
                return 'ok';
            }, { mode: 'read' });

            let queuedSettled = false;
            let queuedPromise: Promise<SyncResult>;
            try {
                await entered.promise;
                queuedPromise = sync.reconcile().then(r => {
                    queuedSettled = true;
                    order.push('reconcile:done');
                    return r;
                });
                await Promise.resolve();
                await Promise.resolve();
                expect(queuedSettled).toBe(false);
            } finally {
                release.resolve();
            }

            await expect(running).resolves.toMatchObject({ ok: true, value: 'ok' });
            await expect(queuedPromise!).resolves.toEqual({ status: 'unchanged' });
            expect(order).toEqual(['fn:start', 'fn:end', 'reconcile:done']);
        });

        it('lets listeners call back into enhanced sync without deadlocking', async () => {
            const sync = await attachedEnhanced();
            let nested: Promise<SyncResult> | undefined;
            sync.onDidChange(result => {
                if (result.status === 'conflict') nested ??= sync.resolve(result.conflict!.id, 'take-disk');
            });
            enhEditor.edit('format: tscene\n.: {name: Canvas}\n');
            agentWrites(rootFile, 'format: tscene\n.: {name: Agent}\n');
            expect((await sync.handoff()).ok).toBe(false);
            expect(await nested).toEqual({ status: 'reloaded' });
        });

        it('supports split long-running jobs: rejects commit if edited, preserves canvas when unchanged', async () => {
            const sync = await attachedEnhanced();

            // Edited between read and commit
            const read1 = await sync.runSynced(ctx => ctx.canvas, { mode: 'read' });
            expect(read1.ok).toBe(true);
            if (!read1.ok) throw new Error('expected ok');
            enhEditor.edit('format: tscene\n.: {name: DuringLongJob}\n');
            const commit1Fn = jest.fn();
            const commit1 = await sync.runSynced(commit1Fn, { mode: 'write', expectedToken: read1.token! });
            expect(commit1).toMatchObject({ ok: false, ran: false, code: 'STALE_SNAPSHOT' });
            expect(commit1Fn).not.toHaveBeenCalled();

            // Unchanged between read and commit
            const read2 = await sync.runSynced(ctx => ctx.canvas, { mode: 'read' });
            expect(read2.ok).toBe(true);
            if (!read2.ok) throw new Error('expected ok');
            let commitCanvas: ExpectedCanvas | undefined;
            const commit2 = await sync.runSynced(ctx => {
                commitCanvas = ctx.canvas;
                return 'applied';
            }, { mode: 'write', expectedToken: read2.token! });
            expect(commit2).toEqual({ ok: true, ran: true, value: 'applied' });
            expect(commitCanvas).toEqual(read2.value);
        });

        it('reports dirty: true from save(close, { token: true }) when edited right after save', async () => {
            const sync = await attachedEnhanced();
            enhEditor.edit('format: tscene\n.: {name: Saved}\n');
            enhEditor.afterSave = () => {
                enhEditor.edit('format: tscene\n.: {name: EditedAfterSave}\n');
            };
            const res = await sync.save('close', { token: true });
            expect(res.status).toBe('unchanged');
            expect(res.dirty).toBe(true);
        });

        it('does not run a write callback when the canvas is edited while its token is checked', async () => {
            const sync = await attachedEnhanced();
            const token = (await sync.reconcile({ token: true })).token!;
            // The check samples the state, reads the files, then samples again; the edit lands in between.
            const secondSample = enhEditor.queryCount + 2;
            enhEditor.beforeQuery = n => {
                if (n === secondSample) enhEditor.edit('format: tscene\n.: {name: DuringCheck}\n');
            };
            const fn = jest.fn();
            const res = await sync.runSynced(fn, { mode: 'write', expectedToken: token });
            expect(res).toMatchObject({ ok: false, ran: false, code: 'STALE_SNAPSHOT' });
            if (!res.ok && res.code === 'STALE_SNAPSHOT') expect(res.changed).toContain('edit');
            expect(fn).not.toHaveBeenCalled();
        });

        it('refuses a token while the canvas reports an edit in progress', async () => {
            const sync = await attachedEnhanced();
            const token = (await sync.reconcile({ token: true })).token!;
            enhEditor.state = { ...enhEditor.state, busy: true };
            const fn = jest.fn();
            expect(await sync.runSynced(fn, { mode: 'write', expectedToken: token }))
                .toEqual({ ok: false, ran: false, code: 'STALE_SNAPSHOT', changed: ['edit'] });
            expect(fn).not.toHaveBeenCalled();
        });

        it('copies runSynced options when the call is queued', async () => {
            const sync = await attachedEnhanced();
            const token = (await sync.reconcile({ token: true })).token!;
            const options: { mode: 'read' | 'write'; expectedToken: SyncToken } = { mode: 'write', expectedToken: token };
            const first = sync.runSynced(() => 'first', options);
            options.mode = 'read';
            expect(await first).toEqual({ ok: true, ran: true, value: 'first' });
            expect(await sync.runSynced(jest.fn(), { mode: 'write', expectedToken: token }))
                .toEqual({ ok: false, ran: false, code: 'STALE_SNAPSHOT', changed: ['consumed'] });
        });

        it('rejects an invalid mode without running the callback or consuming the token', async () => {
            const sync = await attachedEnhanced();
            const token = (await sync.reconcile({ token: true })).token!;
            const fn = jest.fn();
            await expect(sync.runSynced(fn, { mode: 'apply', expectedToken: token } as never)).rejects.toThrow(TypeError);
            expect(fn).not.toHaveBeenCalled();
            expect(await sync.runSynced(() => 'ok', { mode: 'write', expectedToken: token })).toEqual({ ok: true, ran: true, value: 'ok' });
        });

        it('rejects a call back into an instance whose callback is still running, even through another instance', async () => {
            const syncA = await attachedEnhanced();
            const syncB = createEnhanced();
            await syncB.attach();
            let inner: unknown;
            const res = await syncA.runSynced(async () => {
                const nested = await syncB.runSynced(async () => {
                    inner = await syncA.reconcile().catch(error => error);
                    return 'b';
                }, { mode: 'read' });
                return nested.ok ? nested.value : nested;
            }, { mode: 'read' });
            expect(inner).toMatchObject({ code: 'REENTRANT_SYNC' });
            expect(res).toMatchObject({ ok: true, value: 'b' });
            expect(await syncA.reconcile()).toEqual({ status: 'unchanged' });
        });

        const gainTracking = (state: LoadedState): LoadedState => ({ ...state, runtimeId: 'rt-new', editRevision: 7, busy: false });
        const loseTracking = ({ runtimeId: _r, editRevision: _e, busy: _b, ...state }: LoadedState): LoadedState => state;
        it.each([
            ['gains', 'take-disk', gainTracking],
            ['gains', 'keep-local', gainTracking],
            ['loses', 'take-disk', loseTracking],
            ['loses', 'keep-local', loseTracking],
        ] as const)('voids a conflict when the worker %s revision tracking before %s', async (direction, choice, switchProtocol) => {
            const port = direction === 'gains' ? editor : enhEditor;
            const sync = createSceneSync({ editor: port, documents });
            await sync.attach();
            port.edit('format: tscene\n.: {name: Canvas}\n');
            agentWrites(rootFile, 'format: tscene\n.: {name: Agent}\n');
            const { conflict } = await sync.reconcile();
            port.state = switchProtocol(port.state);
            expect(await sync.resolve(conflict!.id, choice)).toMatchObject({ status: 'conflict', code: 'STALE_SNAPSHOT' });
            expect(port.count('save')).toBe(0);
            expect(port.count('reloadFromDisk')).toBe(0);
        });

        it('keeps its own copy of a conflict that a caller edits', async () => {
            const { sync, conflict } = await enhancedConflicted();
            expect(enhEvents.at(-1)!.conflict).toEqual(conflict);
            enhEditor.edit('format: tscene\n.: {name: Canvas2}\n');
            (conflict.runtime as { editRevision?: number }).editRevision = enhEditor.state.editRevision;
            const res = await sync.resolve(conflict.id, 'take-disk');
            expect(res).toMatchObject({ status: 'conflict', code: 'STALE_SNAPSHOT' });
            expect(enhEditor.count('reloadFromDisk')).toBe(0);
        });

        it('reloads a JSON root once and without expectedCanvas when a text child changed', async () => {
            const jsonRoot = join(dir, 'assets/Main.scene');
            writeFileSync(jsonRoot, '[]', 'utf8');
            const sync = await attachedEnhanced();
            enhEditor.state = { ...enhEditor.state, path: jsonRoot, sourceDigest: undefined };
            agentWrites(childFile, 'format: tprefab\n.: {name: Changed}\n');
            expect((await sync.reconcile()).status).toBe('reloaded');
            expect(enhEditor.count('reloadFromDisk')).toBe(1);
            expect(enhEditor.last('reloadFromDisk')).toEqual({ expectedUuid: ROOT_UUID });
        });

        it('follows the disk instead of raising a conflict when take-disk is refused after the canvas became clean', async () => {
            const { sync, conflict } = await enhancedConflicted();
            enhEditor.duringReload = () => {
                enhEditor.duringReload = undefined;
                enhEditor.state = { ...enhEditor.state, dirty: false, editRevision: enhEditor.state.editRevision! + 1 };
            };
            const res = await sync.resolve(conflict.id, 'take-disk');
            expect(res).toEqual({ status: 'reloaded', code: 'STALE_SNAPSHOT' });
            expect(enhEditor.count('reloadFromDisk')).toBe(2);
        });

        it('settles instead of raising an empty conflict when keep-local is refused after the disk reverted', async () => {
            const original = 'format: tscene\n.: {name: Main}\n';
            const { sync, conflict } = await enhancedConflicted();
            enhEditor.beforeSave = () => {
                writeFileSync(rootFile, original, 'utf8');
                enhEditor.edit('format: tscene\n.: {name: Canvas2}\n');
            };
            const res = await sync.resolve(conflict.id, 'keep-local');
            expect(res).toEqual({ status: 'unchanged', code: 'STALE_SNAPSHOT' });
            expect(readFileSync(rootFile, 'utf8')).toBe(original);
        });

        it('reports a legacy refusal on a clean canvas as failed rather than as a conflict', async () => {
            const sync = await attached();
            agentWrites(rootFile, 'format: tscene\n.: {name: Agent}\n');
            editor.reloadOverride = { ok: false, code: 'DIRTY', message: 'canvas lock is still held' };
            expect(await sync.reconcile()).toEqual({ status: 'failed', message: 'canvas lock is still held' });
            expect(events).toEqual([]);
        });

        it('issues no close token when the canvas was replaced during the save', async () => {
            const sync = await attachedEnhanced();
            enhEditor.edit('format: tscene\n.: {name: Saved}\n');
            enhEditor.afterSave = () => {
                enhEditor.state = { ...enhEditor.state, generation: enhEditor.state.generation + 1 };
            };
            const res = await sync.save('close', { token: true });
            expect(res).toEqual({ status: 'unchanged', dirty: false });
        });

        it('treats another open asset as no_editor when canvasUuid is bound', async () => {
            const sync = await attachedEnhanced({ canvasUuid: ROOT_UUID });
            enhEditor.state = { ...enhEditor.state, uuid: SIBLING_UUID, path: siblingFile, dirty: true };
            agentWrites(siblingFile, 'format: tprefab\n.: {name: Changed}\n');

            expect(await sync.reconcile()).toEqual({ status: 'no_editor' });
            expect(await sync.save('save')).toEqual({ status: 'no_editor' });
            expect(await sync.handoff()).toEqual({ ok: true });
            const run = await sync.runSynced(jest.fn(), { mode: 'read' });
            expect(run).toEqual({ ok: false, ran: false, code: 'NOT_SYNCED', sync: { status: 'no_editor' } });
            expect(enhEditor.count('save')).toBe(0);
            expect(enhEditor.count('reloadFromDisk')).toBe(0);
        });
    });
});

describe('scene sync stays a host-only module', () => {
    const SYNC_SOURCE = 'src/lib/tscene/sync.ts';

    function sources(directory: string, found: string[] = []): string[] {
        for (const entry of readdirSync(join(ROOT, directory), { withFileTypes: true })) {
            const child = `${directory}/${entry.name}`;
            if (entry.isDirectory()) {
                if (entry.name !== 'node_modules' && entry.name !== 'dist') sources(child, found);
            } else if (/\.(ts|tsx|js|cjs|mjs|json)$/.test(entry.name)) {
                found.push(child);
            }
        }
        return found;
    }

    it('is not referenced by any CLI, MCP, API, core or SDK barrel source', () => {
        const referencing = sources('src')
            .filter(file => file !== SYNC_SOURCE)
            .filter(file => /createSceneSync|createDefaultDiskPort|tscene\/sync\b/.test(readFileSync(join(ROOT, file), 'utf8')));
        expect(referencing).toEqual([]);
    });

    it('is published only as the ./host/lib/tscene/sync subpath', () => {
        const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
        const exported = Object.entries(manifest.exports as Record<string, unknown>)
            .filter(([, target]) => JSON.stringify(target).includes('tscene/sync'));
        expect(exported).toEqual([['./host/lib/tscene/sync', {
            types: './dist/lib/tscene/sync.d.ts',
            default: './dist/lib/tscene/sync.js',
        }]]);
        expect(readFileSync(join(ROOT, 'workflow/generate-dts.ts'), 'utf8')).not.toMatch(/tscene\/sync/);
        expect(readFileSync(join(ROOT, 'workflow/generate-scene-session-methods.js'), 'utf8')).not.toMatch(/SceneSync|tscene\/sync/);
    });

    it('loads nothing but Node built-ins and the save-conflict predicate at runtime', () => {
        const file = join(ROOT, SYNC_SOURCE);
        const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
        const runtime: string[] = [];
        const typeOnly: string[] = [];
        source.forEachChild(node => {
            if (ts.isImportDeclaration(node)) {
                (node.importClause?.isTypeOnly ? typeOnly : runtime).push((node.moduleSpecifier as ts.StringLiteral).text);
            } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
                (node.isTypeOnly ? typeOnly : runtime).push((node.moduleSpecifier as ts.StringLiteral).text);
            }
        });
        expect(runtime).toEqual(['node:async_hooks', 'node:crypto', 'node:fs/promises', '../../core/tscene/errors']);
        expect(typeOnly).toEqual(['../../core/scene/common/editor/type']);
        expect(source.text).not.toMatch(/\brequire\s*\(|\bimport\s*\(|vscode|electron/i);

        const errors = readFileSync(join(ROOT, 'src/core/tscene/errors.ts'), 'utf8');
        expect(errors).not.toMatch(/^\s*import\s/m);
        expect(relative(ROOT, file).replace(/\\/g, '/')).toBe(SYNC_SOURCE);
    });

    it('accepts the host scene proxy as its editor port', () => {
        type HostScene = typeof import('../src/core/scene/main-process')['Scene'];
        type Assert<T extends true> = T;
        type ProxyIsEditorPort = Assert<HostScene extends EditorPort ? true : false>;
        type StateIsLoadedState = Assert<IEditorSyncState extends LoadedState ? true : false>;
        const checked: [ProxyIsEditorPort, StateIsLoadedState] = [true, true];
        expect(checked).toEqual([true, true]);
    });
});

it('type-checks guarded proxy calls and legacy adapters', () => {
    type HostScene = typeof import('../src/core/scene/main-process')['Scene'];
    const check = (scene: HostScene, canvas: ExpectedCanvas, worker: IExpectedCanvas, legacy: Omit<EditorPort, 'close'>) => {
        const port: EditorPort = legacy;
        const fromHost: IExpectedCanvas = canvas;
        const fromWorker: ExpectedCanvas = worker;
        void scene.save(withExpectedCanvas({}, fromHost));
        void scene.saveAs(withExpectedCanvas({ urlOrUUID: 'target' }, fromWorker));
        void scene.close(withExpectedCanvas({ save: false }, canvas));
        void scene.reloadFromDisk(withExpectedCanvas({}, canvas));
        return port;
    };
    expect(typeof check).toBe('function');
});
