/**
 * Keeps an open text scene/prefab canvas aligned with its `.tscene` / `.tprefab` files on disk.
 *
 * Host-only helper: nothing in the CLI, MCP server or scene worker imports this module. A host that embeds
 * the scene editor creates one instance per canvas and calls it at its own trigger points (before handing
 * the files to an external writer, before consuming the canvas, on explicit save, on conflict resolution).
 *
 * The disk is the source of truth. The comparison baseline is the digest recorded when the canvas loaded each
 * file (`querySyncState()`), never the disk content at `attach()` time. The baseline only advances after a
 * conditional save succeeds or `reloadFromDisk` returns `ok: true`.
 */
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { IReloadFromDiskResult } from '../../core/scene/common/editor/type';
import { isSaveConflictError } from '../../core/tscene/errors';

export type { IReloadFromDiskResult };

/** Structurally matches `IEditorSyncState` returned by the host scene proxy. */
export interface LoadedState {
    uuid: string | null;
    path: string | null;
    generation: number;
    dirty: boolean;
    /** The current worker's setting. A replacement worker starts with protection disabled. */
    implicitSaveCheckConflict?: boolean;
    inPreview: boolean;
    sourceDigest?: string;
    dependencies: Array<{ uuid: string; path: string; sourceDigest?: string }>;
}

export interface EditorPort {
    setImplicitSaveCheckConflict(on: boolean): Promise<void>;
    querySyncState(): Promise<LoadedState>;
    /** The resolved value is ignored, so the host scene proxy's `save` can be passed as is. */
    save(options: { urlOrUUID: string; checkConflict: boolean; expectedDigest?: string }): Promise<unknown>;
    reloadFromDisk(options: { expectedUuid: string; discardDirty?: boolean }): Promise<IReloadFromDiskResult>;
}

export interface DiskPort {
    /** Must be comparable with `sourceDigest`: SHA-256 of the file's UTF-8 text. `null` when the file does not exist. */
    revision(filePath: string): Promise<string | null>;
}

/** Unsaved code-editor drafts. Only consulted by `handoff()`. */
export interface DocumentPort {
    get(filePath: string): { dirty: boolean; version: number } | null;
    save(filePath: string, expectedVersion: number): Promise<{ saved: boolean; version: number }>;
}

export type SyncStatus =
    | 'unchanged' | 'reloaded' | 'stale_invalid' | 'conflict'
    | 'deferred_preview' | 'no_editor' | 'failed';

export type SyncOrigin = 'handoff' | 'save' | 'reconcile' | 'close';

export interface ConflictFile {
    path: string;
    loadedDigest?: string;
    diskDigest: string | null;
}

export interface ConflictSnapshot {
    id: string;
    origin: SyncOrigin;
    runtime: { uuid: string; generation: number };
    /** Files whose disk content differs from what the canvas loaded, or that have no loaded digest. */
    changed: ConflictFile[];
    /** Every file of the active closure (root first) as seen when the snapshot was taken. */
    closure: ConflictFile[];
}

export interface SyncResult {
    status: SyncStatus;
    conflict?: ConflictSnapshot;
    diagnostics?: unknown[];
    message?: string;
}

export type HandoffResult =
    | { ok: true; warning?: 'stale_invalid' | 'deferred_preview' }
    | {
        ok: false;
        reason: 'conflict' | 'dual-dirty' | 'doc-save-failed' | 'reconcile-failed';
        paths?: string[];
        conflict?: ConflictSnapshot;
        message?: string;
    };

export interface SceneSyncPorts {
    editor: EditorPort;
    /** Defaults to `createDefaultDiskPort()`. */
    disk?: DiskPort;
    /** When omitted, every code tab is treated as clean or unopened. */
    documents?: DocumentPort;
}

export interface SceneSyncOptions {
    /**
     * The protection switch belongs to the scene worker, not to one canvas. A host that runs several canvases on
     * one worker sets this so that disposing one of them leaves the others protected, and turns the switch off itself.
     */
    keepProtectionOnDispose?: boolean;
}

export interface SceneSync {
    /** Turns conditional implicit saves on and reads the loaded state. */
    attach(): Promise<void>;
    /** Turns conditional implicit saves off (unless `keepProtectionOnDispose`). Safe to call more than once. */
    dispose(): Promise<void>;
    handoff(): Promise<HandoffResult>;
    reconcile(): Promise<SyncResult>;
    save(origin: 'save' | 'handoff' | 'close'): Promise<SyncResult>;
    resolve(conflictId: string, choice: 'keep-local' | 'take-disk'): Promise<SyncResult>;
    /** Fires when a conflict is raised and when the active conflict is replaced or cleared. */
    onDidChange(listener: (result: SyncResult) => void): { dispose(): void };
}

const TEXT_SOURCE = /\.(tscene|tprefab)$/i;

/** Reads the file as UTF-8 and hashes it the same way the importer computes `sourceDigest`. */
export function createDefaultDiskPort(): DiskPort {
    return {
        async revision(filePath) {
            let text: string;
            try {
                text = await readFile(filePath, 'utf8');
            } catch (error) {
                if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
                throw error;
            }
            return createHash('sha256').update(text, 'utf8').digest('hex');
        },
    };
}

type OpenState = LoadedState & { uuid: string; path: string };
type ClosureFile = ConflictFile & { root: boolean };

const errorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error);
const isOpen = (state: LoadedState): state is OpenState => !!state.uuid && !!state.path;
const isChanged = (file: ClosureFile): boolean => file.loadedDigest === undefined || file.diskDigest !== file.loadedDigest;
const toConflictFile = ({ path, loadedDigest, diskDigest }: ClosureFile): ConflictFile =>
    loadedDigest === undefined ? { path, diskDigest } : { path, loadedDigest, diskDigest };
const sameDisk = (a: ConflictFile[], b: ConflictFile[]): boolean =>
    a.length === b.length && a.every((file, i) => file.path === b[i].path && file.diskDigest === b[i].diskDigest);

export function createSceneSync(ports: SceneSyncPorts, options: SceneSyncOptions = {}): SceneSync {
    const { editor, documents } = ports;
    const disk = ports.disk ?? createDefaultDiskPort();
    const listeners = new Set<(result: SyncResult) => void>();
    let attached = false;
    let active: ConflictSnapshot | undefined;
    /** A clean canvas whose reload did not produce a loaded digest is not reloaded again for the same disk content. */
    let baselineAttempt: string | undefined;
    let tail: Promise<unknown> = Promise.resolve();

    /** Public methods run one at a time in call order. Internal steps never call this. */
    function enqueue<T>(task: () => Promise<T>): Promise<T> {
        const run = tail.then(task);
        tail = run.catch(() => undefined);
        return run;
    }

    function emit(result: SyncResult): void {
        for (const listener of [...listeners]) {
            try {
                listener(result);
            } catch (error) {
                console.warn('[SceneSync] onDidChange listener failed:', error);
            }
        }
    }

    /** A replacement worker (crash, idle reclaim) starts unprotected; turn protection back on when that shows. */
    async function queryState(): Promise<LoadedState> {
        const state = await editor.querySyncState();
        if (!attached || state.implicitSaveCheckConflict !== false) return state;
        await editor.setImplicitSaveCheckConflict(true);
        return { ...state, implicitSaveCheckConflict: true };
    }

    /** Root plus loaded nested prefabs. A JSON root carries no digest and is left to the editor's own save rules. */
    function closurePaths(state: OpenState): Array<{ path: string; loadedDigest?: string; root: boolean }> {
        const files = [{ path: state.path, loadedDigest: state.sourceDigest, root: true }];
        for (const dep of state.dependencies) {
            if (dep.path && !files.some(file => file.path === dep.path)) {
                files.push({ path: dep.path, loadedDigest: dep.sourceDigest, root: false });
            }
        }
        return files;
    }

    async function readClosure(state: OpenState): Promise<ClosureFile[]> {
        const files = closurePaths(state).filter(file => TEXT_SOURCE.test(file.path));
        return Promise.all(files.map(async file => ({ ...file, diskDigest: await disk.revision(file.path) })));
    }

    /** Ends the active conflict, if any, and tells listeners what replaced it. */
    function settle(result: SyncResult): SyncResult {
        if (active) {
            active = undefined;
            emit(result);
        }
        return result;
    }

    function raiseConflict(origin: SyncOrigin, state: OpenState, closure: ClosureFile[], fresh = false): SyncResult {
        const files = closure.map(toConflictFile);
        const changed = closure.filter(isChanged).map(toConflictFile);
        const current = active;
        if (!fresh && current
            && current.runtime.uuid === state.uuid && current.runtime.generation === state.generation
            && sameDisk(current.closure, files) && sameDisk(current.changed, changed)) {
            return { status: 'conflict', conflict: current };
        }
        active = { id: randomUUID(), origin, runtime: { uuid: state.uuid, generation: state.generation }, changed, closure: files };
        const result: SyncResult = { status: 'conflict', conflict: active };
        emit(result);
        return result;
    }

    /** The write or reload was refused because the canvas or the disk moved; look again and report what is there now. */
    async function conflictFromFreshState(origin: SyncOrigin, fresh = false): Promise<SyncResult> {
        const state = await queryState();
        if (!isOpen(state)) return settle({ status: 'no_editor' });
        return raiseConflict(origin, state, await readClosure(state), fresh);
    }

    /** Maps a failed `reloadFromDisk`. Only `NO_EDITOR` ends an active conflict; the other failures leave the canvas as it was. */
    async function reloadFailure(res: IReloadFromDiskResult, origin: SyncOrigin, fresh = false): Promise<SyncResult> {
        switch (res.code) {
            case 'DIRTY': return conflictFromFreshState(origin, fresh);
            case 'IMPORT_FAILED':
            case 'LOAD_FAILED': return { status: 'stale_invalid', diagnostics: res.diagnostics, message: res.message };
            case 'RUNTIME_SCENE': return { status: 'deferred_preview' };
            case 'NO_EDITOR': return settle({ status: 'no_editor' });
            default: return { status: 'failed', message: res.message ?? `reloadFromDisk failed: ${res.code}` };
        }
    }

    async function reconcileInternal(origin: SyncOrigin, fresh = false): Promise<SyncResult> {
        const state = await queryState();
        if (!isOpen(state)) return settle({ status: 'no_editor' });
        if (state.inPreview) return { status: 'deferred_preview' };
        const closure = await readClosure(state);
        const changed = closure.filter(isChanged);
        if (!changed.length) return settle({ status: 'unchanged' });
        if (state.dirty) return raiseConflict(origin, state, closure, fresh);

        const onlyMissingBaseline = changed.every(file => file.loadedDigest === undefined);
        const attempt = JSON.stringify([state.uuid, closure.map(file => [file.path, file.diskDigest])]);
        if (onlyMissingBaseline && attempt === baselineAttempt) {
            return settle({ status: 'failed', message: 'reloadFromDisk did not record a source digest for the open asset' });
        }
        const res = await editor.reloadFromDisk({ expectedUuid: state.uuid });
        if (!res.ok) {
            const failure = await reloadFailure(res, origin, fresh);
            return failure.status === 'conflict' || failure.status === 'deferred_preview' ? failure : settle(failure);
        }
        const reloaded = await queryState();
        const stillMissing = isOpen(reloaded) && closurePaths(reloaded)
            .some(file => TEXT_SOURCE.test(file.path) && file.loadedDigest === undefined);
        baselineAttempt = stillMissing ? attempt : undefined;
        return settle({ status: 'reloaded' });
    }

    /** Conditional write of the root file. Returns a conflict result when the write was refused, otherwise undefined. */
    async function conditionalSave(state: OpenState, expectedDigest: string | undefined, origin: SyncOrigin, fresh = false): Promise<SyncResult | undefined> {
        try {
            await editor.save({ urlOrUUID: state.uuid, checkConflict: true, expectedDigest });
        } catch (error) {
            if (!isSaveConflictError(error)) throw error;
            return conflictFromFreshState(origin, fresh);
        }
        return undefined;
    }

    async function saveInternal(origin: 'save' | 'handoff' | 'close'): Promise<SyncResult> {
        const state = await queryState();
        if (!isOpen(state)) return settle({ status: 'no_editor' });
        if (state.inPreview) return { status: 'deferred_preview' };
        const closure = await readClosure(state);
        if (closure.some(file => state.dirty ? isChanged(file) : file.loadedDigest !== undefined && isChanged(file))) {
            return raiseConflict(origin, state, closure);
        }
        if (!state.dirty) return settle({ status: 'unchanged' });
        const refused = await conditionalSave(state, state.sourceDigest, origin);
        if (refused) return refused;
        await queryState();
        return settle({ status: 'unchanged' });
    }

    async function handoffInternal(): Promise<HandoffResult> {
        const state = await queryState();
        if (isOpen(state)) {
            const drafts = documents
                ? closurePaths(state).map(file => file.path).filter(path => documents.get(path)?.dirty === true)
                : [];
            if (state.dirty && drafts.length) return { ok: false, reason: 'dual-dirty', paths: drafts };
            for (const path of drafts) {
                const doc = documents!.get(path);
                if (!doc?.dirty) continue;
                const { saved } = await documents!.save(path, doc.version);
                if (!saved) return { ok: false, reason: 'doc-save-failed', paths: [path] };
            }
            if (state.dirty && !state.inPreview) {
                const closure = await readClosure(state);
                const refused = closure.some(isChanged)
                    ? raiseConflict('handoff', state, closure)
                    : await conditionalSave(state, state.sourceDigest, 'handoff');
                if (refused) {
                    return refused.status === 'conflict'
                        ? { ok: false, reason: 'conflict', conflict: refused.conflict }
                        : { ok: true };
                }
            }
        }
        const result = await reconcileInternal('handoff');
        switch (result.status) {
            case 'stale_invalid': return { ok: true, warning: 'stale_invalid' };
            case 'deferred_preview': return { ok: true, warning: 'deferred_preview' };
            case 'conflict': return { ok: false, reason: 'conflict', conflict: result.conflict };
            case 'failed': return { ok: false, reason: 'reconcile-failed', message: result.message };
            default: return { ok: true };
        }
    }

    async function resolveInternal(conflictId: string, choice: 'keep-local' | 'take-disk'): Promise<SyncResult> {
        const snapshot = active;
        if (!snapshot || snapshot.id !== conflictId) return reconcileInternal('reconcile');
        const state = await queryState();
        const closure = isOpen(state) ? await readClosure(state) : [];
        // The user decided on what the snapshot showed. Anything else on disk or in the runtime voids that decision.
        if (!isOpen(state) || state.uuid !== snapshot.runtime.uuid || state.generation !== snapshot.runtime.generation
            || !sameDisk(snapshot.closure, closure.map(toConflictFile))) {
            return reconcileInternal(snapshot.origin, true);
        }
        if (state.inPreview) return { status: 'deferred_preview', conflict: snapshot };

        if (choice === 'take-disk') {
            const res = await editor.reloadFromDisk({ expectedUuid: state.uuid, discardDirty: true });
            if (!res.ok) return withActive(await reloadFailure(res, snapshot.origin, true));
            await queryState();
            return settle({ status: 'reloaded' });
        }

        const root = closure.find(file => file.root);
        const refused = await conditionalSave(state, root?.diskDigest ?? undefined, snapshot.origin, true);
        if (refused) return refused;
        // Only the root file is written. Nested prefabs follow the disk, so the canvas has to pick them up.
        const childChanged = snapshot.changed.some(file => file.path !== state.path);
        if (childChanged) {
            const res = await editor.reloadFromDisk({ expectedUuid: state.uuid });
            if (!res.ok) return withActive(await reloadFailure(res, snapshot.origin, true));
        }
        await queryState();
        return settle({ status: childChanged ? 'reloaded' : 'unchanged' });
    }

    /** A step that failed without settling leaves the conflict in place; hand it back so the host keeps showing it. */
    function withActive(result: SyncResult): SyncResult {
        return active && !result.conflict ? { ...result, conflict: active } : result;
    }

    const failed = (error: unknown): SyncResult => withActive({ status: 'failed', message: errorMessage(error) });

    return {
        attach: () => enqueue(async () => {
            attached = true;
            await editor.setImplicitSaveCheckConflict(true);
            await queryState();
        }),
        dispose: () => enqueue(async () => {
            if (!attached) return;
            attached = false;
            active = undefined;
            baselineAttempt = undefined;
            if (!options.keepProtectionOnDispose) await editor.setImplicitSaveCheckConflict(false);
        }),
        handoff: () => enqueue(() => handoffInternal().catch((error): HandoffResult =>
            ({ ok: false, reason: 'reconcile-failed', message: errorMessage(error) }))),
        reconcile: () => enqueue(() => reconcileInternal('reconcile').catch(failed)),
        save: origin => enqueue(() => saveInternal(origin).catch(failed)),
        resolve: (conflictId, choice) => enqueue(() => resolveInternal(conflictId, choice).catch(failed)),
        onDidChange(listener) {
            listeners.add(listener);
            return { dispose: () => { listeners.delete(listener); } };
        },
    };
}
