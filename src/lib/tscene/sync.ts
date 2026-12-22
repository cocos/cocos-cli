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
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { IReloadFromDiskResult } from '../../core/scene/common/editor/type';
import { isSaveConflictError } from '../../core/tscene/errors';

export type { IReloadFromDiskResult };

declare const syncTokenBrand: unique symbol;
export type SyncToken = string & { readonly [syncTokenBrand]: true };

export interface ExpectedCanvas {
    readonly runtimeId: string;
    readonly uuid: string;
    readonly generation: number;
    readonly editRevision: number;
}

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
    dependencies: Array<{ uuid: string; path: string; sourceDigest?: string; missing?: boolean }>;
    runtimeId?: string;
    editRevision?: number;
    busy?: boolean;
}

export interface EditorPort {
    setImplicitSaveCheckConflict(on: boolean): Promise<void>;
    querySyncState(): Promise<LoadedState>;
    /** The resolved value is ignored, so the host scene proxy's `save` can be passed as is. */
    save(options: { urlOrUUID: string; checkConflict: boolean; expectedDigest?: string; expectedCanvas?: ExpectedCanvas }): Promise<unknown>;
    close?(options: { urlOrUUID?: string; save: false; expectedCanvas?: ExpectedCanvas }): Promise<boolean>;
    reloadFromDisk(options: { expectedUuid: string; discardDirty?: boolean; expectedCanvas?: ExpectedCanvas }): Promise<IReloadFromDiskResult>;
}

export interface DiskPort {
    /** Must be comparable with `sourceDigest`: SHA-256 of the file's UTF-8 text. `null` when the file does not exist. */
    revision(filePath: string): Promise<string | null>;
}

/** Unsaved code-editor drafts. Only consulted by `handoff()`. */
export interface DocumentState {
    dirty: boolean;
    version: number;
}

export interface DocumentPort {
    get(filePath: string): DocumentState | null | Promise<DocumentState | null>;
    save(filePath: string, expectedVersion: number): Promise<{ saved: boolean; version: number }>;
}

export type HandoffFailureReason =
    | 'conflict'
    | 'dual-dirty'
    | 'doc-save-failed'
    | 'reconcile-failed'
    | 'busy'
    | 'canvas-changed'
    | 'document-changed'
    | 'save-refused';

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
    runtime: { uuid: string; generation: number; runtimeId?: string; editRevision?: number };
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
    token?: SyncToken;
    dirty?: boolean;
    code?: 'STALE_SNAPSHOT';
}

export type HandoffResult =
    | { ok: true; warning?: 'stale_invalid' | 'deferred_preview' }
    | {
        ok: false;
        reason: HandoffFailureReason;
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
    /** When provided, only operations while this canvas UUID is open are considered attached to an open editor. */
    canvasUuid?: string;
}

export interface SyncedContext {
    readonly token: SyncToken;
    readonly dirty: boolean;
    /** Pass through to worker commit points via `withExpectedCanvas`; valid only for this callback. */
    readonly canvas: ExpectedCanvas;
}

export interface RunSyncedOptions {
    mode: 'read' | 'write';
    expectedToken?: SyncToken;
}

export type StaleReason =
    | 'unknown-token' | 'consumed' | 'closed' | 'runtime' | 'canvas' | 'edit'
    | 'dirty' | 'preview' | 'members' | 'loaded' | 'disk' | 'commit-point';

export type SyncedResult<T> =
    | { ok: true; ran: true; value: T; token?: SyncToken }
    | { ok: false; ran: false; code: 'STALE_SNAPSHOT'; changed: StaleReason[] }
    | { ok: false; ran: false; code: 'NOT_SYNCED'; sync: SyncResult }
    | { ok: false; ran: true; code: 'STALE_RESULT'; changed: StaleReason[] }
    | { ok: false; ran: true; code: 'STALE_SNAPSHOT'; changed: ['commit-point'] }
    | { ok: false; ran: true; code: 'CALLBACK_FAILED'; error: unknown };

export interface ResolveOptions {
    token?: boolean;
}

export type DiscardAndCloseFailureCode =
    | 'STALE_SNAPSHOT'
    | 'UNSUPPORTED'
    | 'BUSY'
    | 'PREVIEW'
    | 'CLOSE_FAILED';

export type DiscardAndCloseResult =
    | { ok: true }
    | {
        ok: false;
        code: DiscardAndCloseFailureCode;
        conflict?: ConflictSnapshot;
        message?: string;
    };

export interface SceneSync {
    /** Turns conditional implicit saves on and reads the loaded state. */
    attach(): Promise<void>;
    /** Turns conditional implicit saves off (unless `keepProtectionOnDispose`). Safe to call more than once. */
    dispose(): Promise<void>;
    handoff(): Promise<HandoffResult>;
    reconcile(options?: { token?: boolean }): Promise<SyncResult>;
    save(origin: 'save' | 'handoff' | 'close', options?: { token?: boolean }): Promise<SyncResult>;
    resolve(conflictId: string, choice: 'keep-local' | 'take-disk', options?: ResolveOptions): Promise<SyncResult>;
    discardAndClose(conflictId: string): Promise<DiscardAndCloseResult>;
    runSynced<T>(fn: (ctx: SyncedContext) => T | Promise<T>, options: RunSyncedOptions): Promise<SyncedResult<T>>;
    /** Fires when a conflict is raised and when the active conflict is replaced or cleared. */
    onDidChange(listener: (result: SyncResult) => void): { dispose(): void };
}

const TEXT_SOURCE = /\.(tscene|tprefab)$/i;
const STALE_SNAPSHOT_CODE = 'STALE_SNAPSHOT' as const;
const STALE_SNAPSHOT_PREFIX = 'Stale canvas snapshot: ';
const MAX_TOKENS = 64;
/** A reload that keeps being refused or overtaken by new disk content is reported instead of retried. */
const MAX_RELOAD_ATTEMPTS = 2;

/** `parent` links the callbacks of nested `runSynced` calls, possibly on other instances. */
interface SyncedFrame { owner: object; active: boolean; parent?: SyncedFrame }
const als = new AsyncLocalStorage<SyncedFrame>();

/** Attaches `expectedCanvas` to an existing options object and exposes it to typed worker APIs. */
export function withExpectedCanvas<T extends object>(options: T, canvas: ExpectedCanvas): T & { expectedCanvas: ExpectedCanvas } {
    return { ...options, expectedCanvas: { ...canvas } };
}

/** Recognizes a stale canvas snapshot error even after it crosses a process boundary. */
export function isStaleSnapshotError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const record = error as { code?: unknown; errorCode?: unknown; message?: unknown };
    if (record.code === STALE_SNAPSHOT_CODE || record.errorCode === STALE_SNAPSHOT_CODE) return true;
    return typeof record.message === 'string' && record.message.startsWith(STALE_SNAPSHOT_PREFIX);
}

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

type CanvasState = LoadedState & { uuid: string };
type OpenState = CanvasState & { path: string };
type EnhancedState = LoadedState & { runtimeId: string; editRevision: number };
type EnhancedOpenState = OpenState & { runtimeId: string; editRevision: number };
type ClosureFile = ConflictFile & { root: boolean };

interface TokenRecord {
    id: SyncToken;
    runtimeId: string;
    uuid: string;
    path: string;
    generation: number;
    editRevision: number;
    dirty: boolean;
    closure: Array<{ path: string; loadedDigest: string; diskDigest: string }>;
    consumed: boolean;
}

const errorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error);
/** Mirrors the worker's `expectedCanvas` validation, so a malformed state falls back to the legacy protocol. */
const isEnhanced = (state: LoadedState): state is EnhancedState =>
    typeof state.runtimeId === 'string' && state.runtimeId.length > 0 && Number.isInteger(state.editRevision);
const isChanged = (file: ClosureFile): boolean => file.loadedDigest === undefined || file.diskDigest !== file.loadedDigest;
const toConflictFile = ({ path, loadedDigest, diskDigest }: ClosureFile): ConflictFile =>
    loadedDigest === undefined ? { path, diskDigest } : { path, loadedDigest, diskDigest };
const sameDisk = (a: ConflictFile[], b: ConflictFile[]): boolean =>
    a.length === b.length && a.every((file, i) => file.path === b[i].path && file.diskDigest === b[i].diskDigest);

function toExpectedCanvas(state: CanvasState & EnhancedState): ExpectedCanvas {
    return {
        runtimeId: state.runtimeId,
        uuid: state.uuid,
        generation: state.generation,
        editRevision: state.editRevision,
    };
}

function fromSnapshot(snapshot: ConflictSnapshot): ExpectedCanvas | undefined {
    const { runtimeId, uuid, generation, editRevision } = snapshot.runtime;
    if (typeof runtimeId !== 'string' || runtimeId.length === 0 || typeof editRevision !== 'number' || !Number.isInteger(editRevision)) {
        return undefined;
    }
    return { runtimeId, uuid, generation, editRevision };
}

function isStaleReloadResult(res: IReloadFromDiskResult): boolean {
    const extra = res as IReloadFromDiskResult & { reason?: unknown };
    return extra.reason === STALE_SNAPSHOT_CODE
        || (typeof res.message === 'string' && res.message.startsWith(STALE_SNAPSHOT_PREFIX));
}

function wasEditedDuringSwap(res: IReloadFromDiskResult): boolean {
    return (res as IReloadFromDiskResult & { editedDuringSwap?: unknown }).editedDuringSwap === true;
}

function canonicalClosure(files: ClosureFile[]): ClosureFile[] {
    if (files.length <= 1) return [...files];
    const [root, ...rest] = files;
    rest.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    return [root, ...rest];
}

function sameDependencies(a: LoadedState, b: LoadedState): boolean {
    const keys = (state: LoadedState) => state.dependencies
        .map(dep => JSON.stringify([dep.uuid, dep.path, dep.sourceDigest, Boolean(dep.missing)])).sort();
    const left = keys(a);
    const right = keys(b);
    return left.length === right.length && left.every((key, i) => right[i] === key);
}

function sameCanvas(a: LoadedState, b: LoadedState): boolean {
    return a.uuid === b.uuid && a.path === b.path && a.runtimeId === b.runtimeId && a.generation === b.generation;
}

function sameTokenState(a: EnhancedOpenState, b: LoadedState): boolean {
    if (a.runtimeId !== b.runtimeId
        || a.uuid !== b.uuid
        || a.path !== b.path
        || a.generation !== b.generation
        || a.editRevision !== b.editRevision
        || a.dirty !== b.dirty
        || a.inPreview !== b.inPreview
        || Boolean(a.busy) !== Boolean(b.busy)
        || a.sourceDigest !== b.sourceDigest
        || b.implicitSaveCheckConflict !== true) {
        return false;
    }
    return sameDependencies(a, b);
}

function withStale(result: SyncResult, stale: boolean): SyncResult {
    return stale ? { ...result, code: STALE_SNAPSHOT_CODE } : result;
}

export function createSceneSync(ports: SceneSyncPorts, options: SceneSyncOptions = {}): SceneSync {
    const { editor, documents } = ports;
    const disk = ports.disk ?? createDefaultDiskPort();
    const listeners = new Set<(result: SyncResult) => void>();
    const tokens = new Map<string, TokenRecord>();
    const ownerToken = {};
    let attached = false;
    let active: ConflictSnapshot | undefined;
    // A JSON root is omitted from the text closure, so its first child must never authorize discarding the root.
    let activeRoot: ConflictFile | undefined;
    let lastKnownRoot: { uuid: string; path: string } | undefined;
    /** A clean canvas whose reload did not produce a loaded digest is not reloaded again for the same disk content. */
    let baselineAttempt: string | undefined;
    let tail: Promise<unknown> = Promise.resolve();

    /** A canvas still belongs to this instance if it has lost its source path. */
    function targetsThisCanvas(state: LoadedState): state is CanvasState {
        return Boolean(state.uuid) && (options.canvasUuid === undefined || state.uuid === options.canvasUuid);
    }

    function isOpen(state: LoadedState): state is OpenState {
        return targetsThisCanvas(state) && Boolean(state.path);
    }

    function isMissingSource(state: LoadedState): state is CanvasState & { path: null } {
        return targetsThisCanvas(state) && !state.path && !state.inPreview;
    }

    function documentPaths(state: LoadedState): string[] {
        const paths = new Set<string>();
        if (state.path) paths.add(state.path);
        for (const dep of state.dependencies) {
            if (dep.path && !dep.missing) paths.add(dep.path);
        }
        return [...paths];
    }

    function sameSettledState(a: LoadedState, b: LoadedState): boolean {
        return sameCanvas(a, b) && a.editRevision === b.editRevision
            && a.dirty === b.dirty && Boolean(a.busy) === Boolean(b.busy)
            && a.inPreview === b.inPreview && sameDependencies(a, b);
    }

    /** Public methods run one at a time in call order. Internal steps never call this. */
    function enqueue<T>(task: () => Promise<T>): Promise<T> {
        for (let frame = als.getStore(); frame; frame = frame.parent) {
            if (frame.owner === ownerToken && frame.active) {
                return Promise.reject(Object.assign(
                    new Error('Reentrant SceneSync call from inside runSynced'),
                    { code: 'REENTRANT_SYNC' },
                ));
            }
        }
        const run = tail.then(task);
        tail = run.catch(() => undefined);
        return run;
    }

    function emit(result: SyncResult): void {
        for (const listener of [...listeners]) {
            try {
                als.exit(() => listener(result));
            } catch (error) {
                console.warn('[SceneSync] onDidChange listener failed:', error);
            }
        }
    }

    /** A replacement worker (crash, idle reclaim) starts unprotected; turn protection back on when that shows. */
    async function queryState(): Promise<LoadedState> {
        let state = await editor.querySyncState();
        if (attached && state.implicitSaveCheckConflict === false) {
            await editor.setImplicitSaveCheckConflict(true);
            state = isEnhanced(state) ? await editor.querySyncState() : { ...state, implicitSaveCheckConflict: true };
        }
        if (targetsThisCanvas(state) && state.path) lastKnownRoot = { uuid: state.uuid, path: state.path };
        return state;
    }

    /** A missing UUID's last path is for display only. A different asset may now occupy it. */
    function closurePaths(state: CanvasState) {
        const files = new Map<string, { path: string; loadedDigest?: string; root: boolean; missing: boolean }>();
        if (!state.path || TEXT_SOURCE.test(state.path)) {
            const path = state.path || (active?.runtime.uuid === state.uuid && activeRoot?.path)
                || (lastKnownRoot?.uuid === state.uuid ? lastKnownRoot.path : '');
            files.set(path, { path, loadedDigest: state.sourceDigest, root: true, missing: !state.path });
        }
        for (const dep of state.dependencies) {
            const missing = Boolean(dep.missing || !dep.path);
            if (!missing && !TEXT_SOURCE.test(dep.path)) continue;
            // A root can move into a deleted prefab's old path. Keep the missing UUID distinct.
            const path = (missing && dep.path === state.path) ? dep.uuid : dep.path || dep.uuid;
            const previous = files.get(path);
            if (!previous || (missing && !previous.root)) {
                files.set(path, { path, loadedDigest: dep.sourceDigest, root: false, missing });
            }
        }
        return [...files.values()];
    }

    async function readClosureForState(state: CanvasState): Promise<ClosureFile[]> {
        return Promise.all(closurePaths(state).map(async ({ missing, ...file }) => ({
            ...file, diskDigest: missing ? null : await disk.revision(file.path),
        })));
    }

    /** Ends the active conflict, if any, and tells listeners what replaced it. */
    function settle(result: SyncResult): SyncResult {
        if (active) {
            active = undefined;
            activeRoot = undefined;
            emit(result);
        }
        return result;
    }

    function raiseConflict(origin: SyncOrigin, state: CanvasState, closure: ClosureFile[], fresh = false, staleCode = false): SyncResult {
        const files = closure.map(toConflictFile);
        const changed = closure.filter(isChanged).map(toConflictFile);
        const enhanced = isEnhanced(state);
        const current = active;
        const sameEnhanced = !enhanced && current?.runtime.runtimeId === undefined && current?.runtime.editRevision === undefined
            ? true
            : current?.runtime.runtimeId === state.runtimeId && current?.runtime.editRevision === state.editRevision;
        if (!fresh && current
            && current.runtime.uuid === state.uuid && current.runtime.generation === state.generation
            && sameEnhanced && Boolean(activeRoot) === Boolean(closure[0]?.root)
            && sameDisk(current.closure, files) && sameDisk(current.changed, changed)) {
            return withStale({ status: 'conflict', conflict: structuredClone(current) }, staleCode);
        }
        activeRoot = closure[0]?.root ? files[0] : undefined;
        active = {
            id: randomUUID(),
            origin,
            runtime: enhanced
                ? { uuid: state.uuid, generation: state.generation, runtimeId: state.runtimeId, editRevision: state.editRevision }
                : { uuid: state.uuid, generation: state.generation },
            changed,
            closure: files,
        };
        // Callers and listeners get a copy, so editing it cannot change what `resolve` checks.
        const result: SyncResult = withStale({ status: 'conflict', conflict: structuredClone(active) }, staleCode);
        emit(result);
        return result;
    }

    /** The write or reload was refused because the canvas or the disk moved; look again and report what is there now. */
    async function conflictFromFreshState(origin: SyncOrigin, fresh = false, staleCode = false, refusal?: string): Promise<SyncResult> {
        const state = await queryState();
        if (!targetsThisCanvas(state)) return settle(withStale({ status: 'no_editor' }, staleCode));
        if (state.inPreview) return withStale({ status: 'deferred_preview' }, staleCode);
        const closure = await readClosureForState(state);
        if (!closure.some(isChanged)) return settle(withStale({ status: 'unchanged' }, staleCode));
        if (!state.dirty) {
            if (origin === 'handoff') return withActive(withStale({ status: 'failed', message: refusal }, staleCode));
            // Nothing local to keep. A legacy worker does not say why it refused, so retrying could loop.
            return isEnhanced(state)
                ? reconcileInternal(origin, fresh, false, staleCode)
                : withActive(withStale({ status: 'failed', message: refusal ?? 'refused while the canvas has no unsaved changes' }, staleCode));
        }
        return raiseConflict(origin, state, closure, fresh && !isMissingSource(state), staleCode);
    }

    /** Maps a failed `reloadFromDisk`, including edits during the swap and a failed rollback. */
    async function reloadFailure(res: IReloadFromDiskResult, origin: SyncOrigin, fresh = false, staleCode = false): Promise<SyncResult> {
        const effectiveStale = staleCode || (res.code === 'DIRTY' && isStaleReloadResult(res));
        switch (res.code) {
            case 'DIRTY': return conflictFromFreshState(origin, fresh, effectiveStale, res.message);
            case 'IMPORT_FAILED':
            case 'LOAD_FAILED':
                if (res.rolledBack === false) {
                    return withStale({
                        status: 'failed',
                        message: `reload failed and the canvas could not be restored: ${res.message ?? res.code}`,
                    }, staleCode);
                }
                return withStale({
                    status: 'stale_invalid', diagnostics: res.diagnostics, message: res.message,
                    ...(wasEditedDuringSwap(res) ? { dirty: true } : {}),
                }, staleCode);
            case 'RUNTIME_SCENE': return withStale({ status: 'deferred_preview' }, staleCode);
            case 'NO_EDITOR': return settle(withStale({ status: 'no_editor' }, staleCode));
            default: return withStale({ status: 'failed', message: res.message ?? `reloadFromDisk failed: ${res.code}` }, staleCode);
        }
    }

    /** Issues a token when two samples around the disk read agree. `dirty` is from the latest sample either way. */
    async function issueTokenFrom(state1: LoadedState, closure1?: ClosureFile[]): Promise<{ token?: SyncToken; dirty: boolean }> {
        const untokened = { dirty: state1.dirty };
        if (!attached) return untokened;
        if (!isOpen(state1) || state1.implicitSaveCheckConflict !== true || !isEnhanced(state1)
            || state1.inPreview || state1.busy || !TEXT_SOURCE.test(state1.path)) {
            return untokened;
        }
        const canonical = canonicalClosure(closure1 ?? await readClosureForState(state1));
        if (canonical.length === 0 || canonical.some(file => file.loadedDigest === undefined || file.diskDigest === null || file.loadedDigest !== file.diskDigest)) {
            return untokened;
        }
        const state2 = await queryState();
        if (!sameTokenState(state1, state2)) {
            return { dirty: state2.dirty };
        }
        const id = `st_${randomUUID()}` as SyncToken;
        const record: TokenRecord = {
            id,
            runtimeId: state1.runtimeId,
            uuid: state1.uuid,
            path: state1.path,
            generation: state1.generation,
            editRevision: state1.editRevision,
            dirty: state1.dirty,
            closure: canonical.map(file => ({
                path: file.path,
                loadedDigest: file.loadedDigest!,
                diskDigest: file.diskDigest!,
            })),
            consumed: false,
        };
        if (tokens.size >= MAX_TOKENS) {
            const oldest = tokens.keys().next().value;
            if (oldest !== undefined) tokens.delete(oldest);
        }
        tokens.set(id, record);
        return { token: id, dirty: record.dirty };
    }

    async function validateToken(
        token: SyncToken,
        validateOptions?: { ignoreConsumed?: boolean },
    ): Promise<{ ok: true; record: TokenRecord } | { ok: false; changed: StaleReason[] }> {
        const record = tokens.get(token);
        if (!record) return { ok: false, changed: ['unknown-token'] };
        if (!validateOptions?.ignoreConsumed && record.consumed) return { ok: false, changed: ['consumed'] };

        const state = await queryState();
        if (!isOpen(state)) return { ok: false, changed: ['closed'] };
        const closure = canonicalClosure(await readClosureForState(state));
        // Sample again so an edit made while the files were read is not missed.
        const after = await queryState();
        if (!isOpen(after)) return { ok: false, changed: ['closed'] };
        if ([state, after].some(sample => sample.dependencies.some(dep => dep.missing || !dep.path))) {
            return { ok: false, changed: ['disk'] };
        }

        const changed: StaleReason[] = [];
        const add = (reason: StaleReason) => {
            if (!changed.includes(reason)) changed.push(reason);
        };
        for (const sample of [state, after]) {
            if (sample.runtimeId !== record.runtimeId) add('runtime');
            if (sample.uuid !== record.uuid || sample.path !== record.path || sample.generation !== record.generation) add('canvas');
            if (sample.editRevision !== record.editRevision || sample.busy) add('edit');
            if (sample.dirty !== record.dirty) add('dirty');
            if (sample.inPreview) add('preview');
        }

        const sameMembers = closure.length === record.closure.length
            && closure.every((file, i) => file.path === record.closure[i].path);
        if (!sameMembers) changed.push('members');

        const currentByPath = new Map(closure.map(file => [file.path, file]));
        let loadedChanged = false;
        let diskChanged = false;
        for (const expected of record.closure) {
            const current = currentByPath.get(expected.path);
            if (!current) continue;
            if (current.loadedDigest !== expected.loadedDigest) loadedChanged = true;
            if (current.diskDigest !== expected.diskDigest) diskChanged = true;
        }
        if (loadedChanged) changed.push('loaded');
        if (diskChanged) changed.push('disk');

        return changed.length > 0 ? { ok: false, changed } : { ok: true, record };
    }

    async function reconcileInternal(
        origin: SyncOrigin,
        fresh = false,
        wantToken = false,
        staleMode: false | true | 'auto' = false,
    ): Promise<SyncResult> {
        const state = await queryState();
        const enhanced = isEnhanced(state);
        const staleCode = staleMode === true || (staleMode === 'auto' && enhanced);
        if (!targetsThisCanvas(state)) return settle(withStale({ status: 'no_editor' }, staleCode));
        if (state.inPreview) return withStale({ status: 'deferred_preview' }, staleCode);
        // Missing clean roots go directly through the bounded reload path, without hashing unrelated files.
        const missingRoot = isMissingSource(state);
        const closure = missingRoot && !state.dirty ? [] : await readClosureForState(state);
        const changed = closure.filter(isChanged);
        if (!missingRoot && !changed.length) {
            if (wantToken) {
                return settle(withStale({ status: 'unchanged', ...await issueTokenFrom(state, closure) }, staleCode));
            }
            return settle(withStale({ status: 'unchanged' }, staleCode));
        }
        if (state.dirty) return raiseConflict(origin, state, closure, fresh, staleCode);

        const onlyMissingBaseline = changed.every(file => file.loadedDigest === undefined);
        const attempt = JSON.stringify([state.uuid, closure.map(file => [file.path, file.diskDigest])]);
        if (!missingRoot && onlyMissingBaseline && attempt === baselineAttempt) {
            return settle(withStale({ status: 'failed', message: 'reloadFromDisk did not record a source digest for the open asset' }, staleCode));
        }

        // A JSON root keeps the legacy single reload: its own changes are not tracked by digest.
        if (!enhanced || (state.path && !TEXT_SOURCE.test(state.path))) {
            const res = await editor.reloadFromDisk({ expectedUuid: state.uuid });
            if (!res.ok) {
                const failure = await reloadFailure(res, origin, fresh, staleCode);
                return failure.status === 'conflict' || failure.status === 'deferred_preview' ? failure : settle(failure);
            }
            const reloaded = await queryState();
            const stillMissing = isOpen(reloaded) && closurePaths(reloaded)
                .some(file => TEXT_SOURCE.test(file.path) && file.loadedDigest === undefined);
            baselineAttempt = stillMissing ? attempt : undefined;
            return settle(withStale({ status: 'reloaded' }, staleCode));
        }

        let currentState: CanvasState & EnhancedState = state;
        let lastSucceeded = false;
        for (let attempts = 0; attempts < MAX_RELOAD_ATTEMPTS; attempts++) {
            if (currentState.busy) {
                return withStale({ status: 'failed', message: 'canvas has an edit in progress' }, staleCode);
            }
            const res = await editor.reloadFromDisk({
                expectedUuid: currentState.uuid,
                expectedCanvas: toExpectedCanvas(currentState),
            });
            if (!res.ok) {
                if (res.code === 'DIRTY') {
                    const next = await queryState();
                    if (!targetsThisCanvas(next)) return settle(withStale({ status: 'no_editor' }, staleCode));
                    if (next.inPreview) return withStale({ status: 'deferred_preview' }, staleCode);
                    if (next.dirty) return raiseConflict(origin, next, await readClosureForState(next), fresh, staleCode);
                    if (!isEnhanced(next)) {
                        return settle(withStale({ status: 'failed', message: res.message ?? 'reloadFromDisk failed: DIRTY' }, staleCode));
                    }
                    currentState = next;
                    lastSucceeded = false;
                    continue;
                }
                const failure = await reloadFailure(res, origin, fresh, staleCode);
                return failure.status === 'conflict' || failure.status === 'deferred_preview' ? failure : settle(failure);
            }
            lastSucceeded = true;
            const editedDuringSwap = wasEditedDuringSwap(res);
            const reloaded = await queryState();
            if (!targetsThisCanvas(reloaded)) return settle(withStale({ status: 'no_editor' }, staleCode));
            if (reloaded.inPreview) return withStale({ status: 'deferred_preview' }, staleCode);
            if (editedDuringSwap) {
                baselineAttempt = undefined;
                return settle(withStale({
                    status: 'reloaded',
                    dirty: true,
                    message: 'canvas was edited during reload swap and remains dirty',
                }, staleCode));
            }
            const reloadedClosure = await readClosureForState(reloaded);
            const reloadedChanged = reloadedClosure.filter(isChanged);
            if (!reloadedChanged.length) {
                baselineAttempt = undefined;
                if (wantToken) {
                    return settle(withStale({ status: 'reloaded', ...await issueTokenFrom(reloaded, reloadedClosure) }, staleCode));
                }
                return settle(withStale({ status: 'reloaded' }, staleCode));
            }
            const hasMissing = reloadedClosure.some(file => file.loadedDigest === undefined);
            if (!hasMissing && !reloaded.dirty && isEnhanced(reloaded)) {
                baselineAttempt = undefined;
                currentState = reloaded;
                continue;
            }
            baselineAttempt = hasMissing ? attempt : undefined;
            if (reloaded.dirty) {
                return raiseConflict(origin, reloaded, reloadedClosure, fresh, staleCode);
            }
            return settle(withStale({ status: 'reloaded' }, staleCode));
        }

        if (lastSucceeded) {
            return settle(withStale({ status: 'reloaded', message: 'disk changed again during reload' }, staleCode));
        }
        return settle(withStale({ status: 'failed', message: 'canvas kept changing during reload' }, staleCode));
    }

    /** Conditional write of the root file. Returns a conflict result when the write was refused, otherwise undefined. */
    async function conditionalSave(
        state: CanvasState,
        expectedDigest: string | undefined,
        origin: SyncOrigin,
        fresh = false,
        expectedCanvas?: ExpectedCanvas,
    ): Promise<SyncResult | undefined> {
        const saveOptions = expectedCanvas
            ? { urlOrUUID: state.uuid, checkConflict: true, expectedDigest, expectedCanvas }
            : { urlOrUUID: state.uuid, checkConflict: true, expectedDigest };
        try {
            await editor.save(saveOptions);
        } catch (error) {
            if (expectedCanvas && isStaleSnapshotError(error)) {
                const freshState = await queryState();
                if (!targetsThisCanvas(freshState)) return settle(withStale({ status: 'no_editor' }, true));
                if (freshState.inPreview) return withStale({ status: 'deferred_preview' }, true);
                const freshClosure = await readClosureForState(freshState);
                if (isMissingSource(freshState) || freshClosure.some(isChanged)) {
                    return freshState.dirty
                        ? raiseConflict(origin, freshState, freshClosure, fresh, true)
                        : conflictFromFreshState(origin, fresh, true, errorMessage(error));
                }
                // A keep-local choice can become obsolete when the conflicting disk contents revert.
                if (fresh && active && !sameDisk(active.closure, freshClosure)) {
                    return settle(withStale({ status: 'unchanged' }, true));
                }
                return withActive({
                    status: 'failed',
                    code: 'STALE_SNAPSHOT',
                    message: errorMessage(error),
                    ...(freshState.dirty ? { dirty: true } : {}),
                });
            }
            if (!isSaveConflictError(error)) throw error;
            return conflictFromFreshState(origin, fresh);
        }
        return undefined;
    }

    async function saveInternal(origin: 'save' | 'handoff' | 'close', wantToken = false): Promise<SyncResult> {
        const state = await queryState();
        if (!targetsThisCanvas(state)) return settle({ status: 'no_editor' });
        if (state.inPreview) return { status: 'deferred_preview' };
        if (state.busy) {
            return withActive({
                status: 'failed',
                message: 'canvas has an edit in progress',
                ...(state.dirty ? { dirty: true } : {}),
            });
        }
        if (isMissingSource(state)) {
            if (state.dirty || state.sourceDigest !== undefined) {
                return raiseConflict(origin, state, await readClosureForState(state));
            }
            return withActive({ status: 'failed', message: 'source asset path is missing' });
        }
        const closure = await readClosureForState(state);
        if (closure.some(file => file.diskDigest === null || ((state.dirty || file.loadedDigest !== undefined) && isChanged(file)))) {
            return raiseConflict(origin, state, closure);
        }
        if (!state.dirty) {
            if (wantToken) {
                return settle({ status: 'unchanged', ...await issueTokenFrom(state, closure) });
            }
            return settle({ status: 'unchanged' });
        }
        const refused = await conditionalSave(
            state, state.sourceDigest, origin, false, isEnhanced(state) ? toExpectedCanvas(state) : undefined,
        );
        if (refused) return refused;
        const after = await queryState();
        if (wantToken) {
            // A token describes the canvas that was saved, never one that replaced it during the save.
            const sameCanvas = isOpen(after) && after.uuid === state.uuid && after.generation === state.generation
                && after.runtimeId === state.runtimeId;
            return settle({ status: 'unchanged', ...(sameCanvas ? await issueTokenFrom(after) : { dirty: after.dirty }) });
        }
        return settle(after.dirty ? { status: 'unchanged', dirty: true } : { status: 'unchanged' });
    }

    async function readDocument(path: string): Promise<DocumentState | null> {
        const doc = await documents?.get(path);
        return doc ? { dirty: Boolean(doc.dirty), version: doc.version } : null;
    }

    /** A reload can replace the canvas generation. Compare samples taken after it, around the final I/O. */
    async function verifyHandoffExit(
        observed: ReadonlyMap<string, DocumentState | null>,
        checkDocuments: (paths: Iterable<string>) => Promise<HandoffResult | undefined>,
        skipClosure: boolean,
    ): Promise<HandoffResult | undefined> {
        const pre = await queryState();
        if (!targetsThisCanvas(pre)) return undefined;
        if (pre.busy) return { ok: false, reason: 'busy' };
        if (pre.inPreview) return { ok: true, warning: 'deferred_preview' };
        if (pre.dirty) return { ok: false, reason: 'canvas-changed', message: 'canvas has unsaved changes after handoff' };
        if (documents) {
            const changed = await checkDocuments(new Set([...observed.keys(), ...documentPaths(pre)]));
            if (changed) return changed;
        }
        if (isMissingSource(pre)) return { ok: false, reason: 'reconcile-failed', message: 'source asset path is missing' };
        if (isOpen(pre) && !skipClosure) {
            const closure = await readClosureForState(pre);
            // Legacy workers may not have recorded a digest even after a successful reload.
            if (closure.some(file => file.loadedDigest !== undefined && file.diskDigest !== file.loadedDigest)) {
                return { ok: false, reason: 'reconcile-failed', message: 'disk changed again during handoff' };
            }
        }
        const post = await queryState();
        if (post.busy) return { ok: false, reason: 'busy' };
        if (!sameSettledState(pre, post)) {
            return { ok: false, reason: 'canvas-changed', message: 'canvas changed during handoff verification' };
        }
    }

    async function handoffInternal(): Promise<HandoffResult> {
        const state = await queryState();
        const observed = new Map<string, DocumentState | null>();
        const checkDocuments = async (paths: Iterable<string> = observed.keys()): Promise<HandoffResult | undefined> => {
            for (const path of paths) {
                const doc = await readDocument(path);
                if (!doc) continue;
                const expected = observed.get(path);
                if (doc.dirty || (expected && doc.version !== expected.version)) {
                    return { ok: false, reason: 'document-changed', paths: [path] };
                }
            }
        };

        if (targetsThisCanvas(state)) {
            if (state.busy) return { ok: false, reason: 'busy', message: 'canvas has an edit in progress' };
            const drafts: string[] = [];
            if (documents) {
                for (const path of documentPaths(state)) {
                    const doc = await readDocument(path);
                    observed.set(path, doc);
                    if (doc?.dirty) drafts.push(path);
                }
            }
            if (state.dirty && drafts.length) return { ok: false, reason: 'dual-dirty', paths: drafts };
            if (drafts.length) {
                // The canvas may have changed while the host was reading the documents.
                const pre = await queryState();
                if (pre.busy) return { ok: false, reason: 'busy' };
                if (!targetsThisCanvas(pre) || !sameCanvas(state, pre) || !sameDependencies(state, pre)) {
                    return { ok: false, reason: 'canvas-changed' };
                }
                if (pre.dirty) return { ok: false, reason: 'dual-dirty', paths: drafts };
                for (const path of drafts) {
                    const { saved, version } = await documents!.save(path, observed.get(path)!.version);
                    if (!saved) return { ok: false, reason: 'doc-save-failed', paths: [path] };
                    observed.set(path, { dirty: false, version });
                }
                const changed = await checkDocuments();
                if (changed) return changed;
            }
            if (state.inPreview) return { ok: true, warning: 'deferred_preview' };
            if (state.dirty) {
                if (!isOpen(state)) {
                    return { ok: false, reason: 'save-refused', message: 'canvas has unsaved changes but its source asset path is missing' };
                }
                const closure = await readClosureForState(state);
                const refused = closure.some(isChanged)
                    ? raiseConflict('handoff', state, closure)
                    : await conditionalSave(state, state.sourceDigest, 'handoff', false, isEnhanced(state) ? toExpectedCanvas(state) : undefined);
                if (refused) {
                    if (refused.status === 'conflict') return { ok: false, reason: 'conflict', conflict: refused.conflict, message: refused.message };
                    if (refused.code === 'STALE_SNAPSHOT') {
                        return { ok: false, reason: 'canvas-changed', message: refused.message ?? 'canvas changed during handoff save' };
                    }
                    return { ok: false, reason: 'save-refused', message: refused.message ?? 'handoff save was refused' };
                }
                const changed = await checkDocuments();
                if (changed) return changed;
                const after = await queryState();
                if (!isOpen(after) || !sameCanvas(state, after) || after.editRevision !== state.editRevision
                    || after.dirty || after.busy || after.inPreview || (isEnhanced(state) && after.implicitSaveCheckConflict !== true)
                    || !sameDependencies(state, after) || (await readClosureForState(after)).some(isChanged)) {
                    return { ok: false, reason: 'canvas-changed' };
                }
                const final = await queryState();
                if (final.busy) return { ok: false, reason: 'busy' };
                if (!sameSettledState(after, final)) return { ok: false, reason: 'canvas-changed' };
                settle({ status: 'unchanged' });
                return { ok: true };
            }
            const gate = await queryState();
            if (gate.busy) return { ok: false, reason: 'busy' };
            if (!targetsThisCanvas(gate) || !sameCanvas(state, gate) || gate.dirty) return { ok: false, reason: 'canvas-changed' };
        }
        const result = await reconcileInternal('handoff');
        if (result.status === 'conflict') return { ok: false, reason: 'conflict', conflict: result.conflict };
        if (result.status === 'failed') return { ok: false, reason: 'reconcile-failed', message: result.message };
        if (result.status === 'deferred_preview') return { ok: true, warning: 'deferred_preview' };
        if (result.dirty) return { ok: false, reason: 'canvas-changed', message: result.message ?? 'canvas was edited during reload' };

        const exit = await verifyHandoffExit(observed, checkDocuments, result.status === 'stale_invalid');
        if (exit) return exit;
        return result.status === 'stale_invalid' ? { ok: true, warning: 'stale_invalid' } : { ok: true };
    }

    async function discardAndCloseInternal(conflictId: string): Promise<DiscardAndCloseResult> {
        const failure = (code: DiscardAndCloseFailureCode, message?: string): DiscardAndCloseResult => ({
            ok: false, code, ...(active ? { conflict: structuredClone(active) } : {}), ...(message ? { message } : {}),
        });
        if (!attached || !editor.close) return failure('UNSUPPORTED', 'guarded close requires attach and editor.close');
        const snapshot = active;
        if (!snapshot || snapshot.id !== conflictId) return failure('STALE_SNAPSHOT', 'conflict is no longer active');
        const expected = fromSnapshot(snapshot);
        if (!expected) return failure('UNSUPPORTED', 'guarded close requires enhanced canvas state');

        const check = (state: LoadedState): DiscardAndCloseFailureCode | undefined => {
            if (!targetsThisCanvas(state) || !isEnhanced(state) || !state.dirty || state.implicitSaveCheckConflict !== true
                || state.uuid !== expected.uuid || state.runtimeId !== expected.runtimeId
                || state.generation !== expected.generation || state.editRevision !== expected.editRevision) return 'STALE_SNAPSHOT';
            if (state.inPreview) return 'PREVIEW';
            if (state.busy) return 'BUSY';
            if (!state.path && activeRoot?.diskDigest !== null) return 'STALE_SNAPSHOT';
        };
        try {
            const first = await queryState();
            const invalid = check(first);
            if (invalid || !targetsThisCanvas(first)) return failure(invalid ?? 'STALE_SNAPSHOT');
            const closure = await readClosureForState(first);
            const previous = new Map(snapshot.closure.map(file => [file.path, file]));
            if (previous.size !== closure.length || closure.some(file => {
                const old = previous.get(file.path);
                return !old || old.loadedDigest !== file.loadedDigest || old.diskDigest !== file.diskDigest;
            })) return failure('STALE_SNAPSHOT');

            const second = await queryState();
            const changed = check(second);
            if (changed) return failure(changed);
            // Both checks pin the runtime, UUID and generation. AssetDB can drop an already deleted root between them.
            if ((first.path !== second.path && !isMissingSource(second))
                || first.sourceDigest !== second.sourceDigest || !sameDependencies(first, second)) {
                return failure('STALE_SNAPSHOT');
            }
            const closed = await editor.close(withExpectedCanvas({ urlOrUUID: first.uuid, save: false as const }, expected));
            if (closed !== true) return failure('CLOSE_FAILED', 'editor refused to close');
        } catch (error) {
            return failure(isStaleSnapshotError(error) ? 'STALE_SNAPSHOT' : 'CLOSE_FAILED', errorMessage(error));
        }
        tokens.clear();
        lastKnownRoot = undefined;
        baselineAttempt = undefined;
        settle({ status: 'no_editor' });
        return { ok: true };
    }

    async function resolveInternal(conflictId: string, choice: 'keep-local' | 'take-disk', options?: ResolveOptions): Promise<SyncResult> {
        const snapshot = active;
        if (!snapshot || snapshot.id !== conflictId) {
            const staleMode: true | 'auto' = snapshot && fromSnapshot(snapshot) ? true : 'auto';
            return reconcileInternal('reconcile', false, false, staleMode);
        }
        const state = await queryState();
        const expectedCanvas = fromSnapshot(snapshot);
        const enhanced = expectedCanvas !== undefined || isEnhanced(state);
        if (targetsThisCanvas(state) && state.inPreview) return { status: 'deferred_preview', conflict: structuredClone(snapshot) };
        const confirmedMissing = isMissingSource(state) && activeRoot?.diskDigest === null;
        const closure = isOpen(state) || confirmedMissing ? await readClosureForState(state) : [];
        // The user decided on what the snapshot showed. Anything else on disk or in the runtime voids that decision.
        const runtimeMismatch = (!isOpen(state) && !confirmedMissing)
            || state.uuid !== snapshot.runtime.uuid
            || state.generation !== snapshot.runtime.generation
            // A worker that gained or lost revision tracking cannot honor a choice made under the other protocol.
            || (expectedCanvas !== undefined) !== isEnhanced(state)
            || (expectedCanvas !== undefined && (
                state.runtimeId !== expectedCanvas.runtimeId
                || state.editRevision !== expectedCanvas.editRevision
            ));
        if (runtimeMismatch || !sameDisk(snapshot.closure, closure.map(toConflictFile))) {
            return reconcileInternal(snapshot.origin, true, false, enhanced);
        }

        const finish = async (reloaded: boolean, edited = false): Promise<SyncResult> => {
            const after = await queryState();
            if (edited) return settle({ status: 'reloaded', dirty: true, message: 'canvas was edited during reload swap and remains dirty' });
            const status = reloaded ? 'reloaded' : 'unchanged';
            if (!options?.token) return settle({ status });
            const sameSession = isOpen(after) && after.uuid === state.uuid && after.path === state.path && after.runtimeId === state.runtimeId
                && (reloaded || (after.generation === state.generation && after.editRevision === state.editRevision));
            const observation = sameSession && !after.dirty ? await issueTokenFrom(after) : { dirty: after.dirty };
            return settle({ status, ...observation });
        };
        if (choice === 'take-disk') {
            const reloadOptions = expectedCanvas
                ? { expectedUuid: state.uuid, discardDirty: true, expectedCanvas }
                : { expectedUuid: state.uuid, discardDirty: true };
            const res = await editor.reloadFromDisk(reloadOptions);
            if (!res.ok) return withActive(await reloadFailure(res, snapshot.origin, true));
            return finish(true, wasEditedDuringSwap(res));
        }

        const root = closure.find(file => file.root);
        const refused = await conditionalSave(state, root?.diskDigest ?? undefined, snapshot.origin, true, expectedCanvas);
        if (refused) return refused;
        // Only the root file is written. Nested prefabs follow the disk, so the canvas has to pick them up.
        const childChanged = snapshot.changed.some(file => file.path !== state.path);
        if (!childChanged) return finish(false);
        const postSave = await queryState();
        if (!isOpen(postSave) || !sameCanvas(state, postSave) || (expectedCanvas && !isEnhanced(postSave))) {
            return withActive({ status: 'failed', code: 'STALE_SNAPSHOT', message: 'canvas changed after save' });
        }
        const reload = { expectedUuid: state.uuid };
        const res = await editor.reloadFromDisk(isEnhanced(postSave) ? withExpectedCanvas(reload, toExpectedCanvas(postSave)) : reload);
        if (!res.ok) return withActive(await reloadFailure(res, snapshot.origin, true));
        return finish(true, wasEditedDuringSwap(res));
    }

    async function runSyncedInternal<T>(
        fn: (ctx: SyncedContext) => T | Promise<T>,
        runOptions: RunSyncedOptions,
    ): Promise<SyncedResult<T>> {
        let record: TokenRecord;
        if (runOptions.expectedToken !== undefined) {
            const checked = await validateToken(runOptions.expectedToken);
            if (!checked.ok) {
                return { ok: false, ran: false, code: STALE_SNAPSHOT_CODE, changed: checked.changed };
            }
            record = checked.record;
        } else {
            const sync = await reconcileInternal('reconcile', false, true).catch(failed);
            const issued = sync.token ? tokens.get(sync.token) : undefined;
            if ((sync.status !== 'unchanged' && sync.status !== 'reloaded') || !issued) {
                return { ok: false, ran: false, code: 'NOT_SYNCED', sync };
            }
            record = issued;
        }

        if (runOptions.mode === 'write') {
            record.consumed = true;
        }

        const ctx: SyncedContext = {
            token: record.id,
            dirty: record.dirty,
            canvas: {
                runtimeId: record.runtimeId,
                uuid: record.uuid,
                generation: record.generation,
                editRevision: record.editRevision,
            },
        };

        const frame: SyncedFrame = { owner: ownerToken, active: true, parent: als.getStore() };
        let value: T;
        try {
            value = await als.run(frame, () => fn(ctx));
        } catch (error) {
            if (isStaleSnapshotError(error)) {
                return { ok: false, ran: true, code: STALE_SNAPSHOT_CODE, changed: ['commit-point'] };
            }
            return { ok: false, ran: true, code: 'CALLBACK_FAILED', error };
        } finally {
            frame.active = false;
        }

        if (runOptions.mode === 'read') {
            const post = await validateToken(record.id, { ignoreConsumed: true });
            if (!post.ok) {
                return { ok: false, ran: true, code: 'STALE_RESULT', changed: post.changed };
            }
            return { ok: true, ran: true, value, token: record.id };
        }
        return { ok: true, ran: true, value };
    }

    /** A step that failed without settling leaves the conflict in place; hand it back so the host keeps showing it. */
    function withActive(result: SyncResult): SyncResult {
        return active && !result.conflict ? { ...result, conflict: structuredClone(active) } : result;
    }

    const failed = (error: unknown): SyncResult => withActive({ status: 'failed', message: errorMessage(error) });

    return {
        attach: () => enqueue(async () => {
            attached = true;
            await editor.setImplicitSaveCheckConflict(true);
            await queryState();
        }),
        dispose: () => enqueue(async () => {
            tokens.clear();
            lastKnownRoot = undefined;
            if (!attached) return;
            attached = false;
            active = undefined;
            activeRoot = undefined;
            baselineAttempt = undefined;
            if (!options.keepProtectionOnDispose) await editor.setImplicitSaveCheckConflict(false);
        }),
        handoff: () => enqueue(() => handoffInternal().catch((error): HandoffResult =>
            ({ ok: false, reason: 'reconcile-failed', message: errorMessage(error) }))),
        reconcile: reconcileOptions => enqueue(() => reconcileInternal('reconcile', false, Boolean(reconcileOptions?.token)).catch(failed)),
        save: (origin, saveOptions) => enqueue(() => saveInternal(origin, Boolean(saveOptions?.token)).catch(failed)),
        resolve: (conflictId, choice, options) => enqueue(() => resolveInternal(conflictId, choice, options).catch(failed)),
        discardAndClose: conflictId => enqueue(() => discardAndCloseInternal(conflictId)),
        runSynced: (fn, runOptions) => {
            // Copied now: the caller may reuse or change its options object while the call waits in the queue.
            const mode = runOptions?.mode;
            if (mode !== 'read' && mode !== 'write') {
                return Promise.reject(new TypeError('runSynced requires options.mode to be "read" or "write"'));
            }
            const copied: RunSyncedOptions = { mode, expectedToken: runOptions.expectedToken };
            return enqueue(() => runSyncedInternal(fn, copied));
        },
        onDidChange(listener) {
            listeners.add(listener);
            return { dispose: () => { listeners.delete(listener); } };
        },
    };
}
