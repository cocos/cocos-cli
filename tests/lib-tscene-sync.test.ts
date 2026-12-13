import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import * as ts from 'typescript';
import { computeSourceDigest } from '../src/core/assets/asset-handler/assets/scene/tscene';
import type { IEditorSyncState } from '../src/core/scene/common';
import { TsceneSaveConflictError } from '../src/core/tscene/errors';
import {
    createDefaultDiskPort,
    createSceneSync,
    type ConflictSnapshot,
    type DocumentPort,
    type EditorPort,
    type IReloadFromDiskResult,
    type LoadedState,
    type SceneSyncOptions,
    type SyncResult,
} from '../src/lib/tscene/sync';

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
    protection = false;
    canvasText = '';
    reloadOverride: IReloadFromDiskResult | undefined;
    saveError: unknown;
    beforeSave: (() => void) | undefined;
    state: LoadedState;

    constructor(readonly files: { root: string; deps: Array<{ uuid: string; path: string }> }) {
        this.state = { uuid: ROOT_UUID, path: files.root, generation: 1, dirty: false, inPreview: false, dependencies: [] };
        this.load();
    }

    private digest(path: string): string {
        return computeSourceDigest(readFileSync(path, 'utf8'));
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
        this.state = { ...this.state, dirty: true };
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
        this.calls.push(['querySyncState']);
        return { ...this.state, implicitSaveCheckConflict: this.protection, dependencies: this.state.dependencies.map(dep => ({ ...dep })) };
    }

    async save(options: Parameters<EditorPort['save']>[0]): Promise<{ uuid: string }> {
        this.calls.push(['save', options]);
        this.beforeSave?.();
        if (this.saveError) throw this.saveError;
        const expected = options.expectedDigest ?? this.state.sourceDigest;
        if (options.checkConflict && this.digest(this.files.root) !== expected) {
            throw new TsceneSaveConflictError('db://assets/Main.tscene', 'opened');
        }
        writeFileSync(this.files.root, this.canvasText, 'utf8');
        this.state = { ...this.state, dirty: false, sourceDigest: computeSourceDigest(this.canvasText) };
        return { uuid: ROOT_UUID };
    }

    async reloadFromDisk(options: Parameters<EditorPort['reloadFromDisk']>[0]): Promise<IReloadFromDiskResult> {
        this.calls.push(['reloadFromDisk', options]);
        if (this.reloadOverride) return this.reloadOverride;
        if (options.expectedUuid !== this.state.uuid) return { ok: false, code: 'UUID_MISMATCH', message: 'uuid mismatch' };
        if (this.state.dirty && !options.discardDirty) return { ok: false, code: 'DIRTY', message: 'canvas has unsaved edits' };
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
        expect(runtime).toEqual(['node:crypto', 'node:fs/promises', '../../core/tscene/errors']);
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
