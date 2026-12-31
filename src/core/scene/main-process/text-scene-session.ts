import { existsSync, readFileSync } from 'node:fs';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { reconcileStaleTsceneAssets } from '../../assets/manager/asset-db';
import type { IEditorSyncState, IExpectedCanvas } from '../common';
import type { TextToolOptions } from '../../tscene/tool-write';
import { assetManager } from '../../assets';
import assetConfig from '../../assets/asset-config';
import {
    beginTextToolWrite, computeSourceDigest, decodeSceneText, endTextToolWrite, type TextToolWrite,
} from '../../assets/asset-handler/assets/scene/tscene';
import type { TextToolScope } from '../../tscene/text-tool-scope';
import { isSaveConflictError, SAVE_CONFLICT, TsceneSaveConflictError } from '../../tscene/errors';
import { getSceneWorkerLifecycle } from './lifecycle-registry';
import { Rpc } from './rpc';

const RPC_OPTIONS = { timeout: 30_000 };
const MAX_REPORTED_FIELDS = 50;

export interface ITextSceneToolOptions {
    /** `db://assets/...`, or a path inside the project, of a `.tscene` / `.tprefab` file. */
    scenePath: string;
    /** Shown to a caller that is refused while this tool runs. */
    tool: string;
    /** Prefabs are accepted only by tools that work on a single component. */
    allowPrefab?: boolean;
    /** What the tool may write, for a tool that saves the document. Its saves are written as in-place patches. */
    write?: TextToolScope;
    componentUuids?: readonly string[];
    /** A successful run always changes the document. */
    mustChange?: boolean;
    /** The tool may run for minutes: callers are refused instead of queued behind it. */
    long?: boolean;
}

export interface ITextSceneChange {
    scenePath: string;
    /** Written fields, outermost node first; at most 50. */
    changedFields: string[];
    changedFieldCount: number;
}

export interface ITextSceneSession {
    readonly url: string;
    readonly uuid: string;
    /** Set once a save of this session was refused; the worker only reports it wrapped in its own error. */
    readonly failure: unknown;
    change(): ITextSceneChange;
    readonly writeOptions: TextToolOptions;
    readonly expectedCanvas: IExpectedCanvas;
    close(failed?: boolean): Promise<void>;
}

export class TextSceneToolError extends Error {
    constructor(readonly code: 'INVALID_ARGUMENT' | 'INVALID_SCENE_PATH' | 'SCENE_TOOL_BUSY' | 'SCENE_IN_USE', message: string) {
        super(message);
        this.name = 'TextSceneToolError';
    }
}

/** The save error talks about an open document. Here the remedy is to run the tool again on the new file. */
function describeFailure(error: unknown, tool: string, scenePath: string, inPlace: boolean): unknown {
    if (!isSaveConflictError(error)) return error;
    const remedy = inPlace ? `If it still shows the tool edit, preserve your changes and reload the scene in the editor. Call "${tool}" again.` : `Call "${tool}" again.`;
    return Object.assign(
        new Error(`${scenePath} was edited while "${tool}" was running, so the result was not written and the file keeps your edit. ${remedy}`),
        { code: SAVE_CONFLICT, cause: error },
    );
}

interface Turn { projectPath: string; tool: string; long: boolean; loading: boolean; cancelled: boolean }
const turns: Turn[] = [];
let tail: Promise<void> = Promise.resolve();
/** An open may succeed before the worker can return its first revision. */
type OpeningCanvas = Pick<IExpectedCanvas, 'uuid' | 'generation'>;
let abandoned: IExpectedCanvas | OpeningCanvas | undefined;

async function takeTurn(tool: string, long: boolean): Promise<{ turn: Turn; release: () => void }> {
    const blocking = turns.find(turn => turn.long) ?? (long ? turns[0] : undefined);
    if (blocking) {
        throw new TextSceneToolError('SCENE_TOOL_BUSY', `"${blocking.tool}" is still running. Wait for it to finish or cancel it, then call "${tool}" again.`);
    }
    const turn: Turn = { projectPath: assetConfig.data.root, tool, long, loading: true, cancelled: false };
    turns.push(turn);
    const previous = tail;
    let done!: () => void;
    tail = new Promise<void>(resolveTurn => { done = resolveTurn; });
    await previous;
    const release = () => {
        const index = turns.indexOf(turn);
        if (index < 0) return;
        turns.splice(index, 1);
        done();
    };
    return { turn, release };
}

function resolveSceneFile(scenePath: string, allowPrefab: boolean): string {
    const root: string = assetConfig.data.root;
    const assets = join(root, 'assets');
    const path = scenePath.trim();
    const file = path.startsWith('db://')
        ? path.startsWith('db://assets/') ? join(assets, path.slice('db://assets/'.length)) : ''
        : isAbsolute(path) ? resolve(path) : resolve(root, path);
    const inside = file ? relative(assets, file) : '..';
    if (!inside || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
        throw new TextSceneToolError('INVALID_SCENE_PATH', `scenePath must name a file under db://assets, got "${scenePath}".`);
    }
    const accepted = allowPrefab ? ['.tscene', '.tprefab'] : ['.tscene'];
    if (!accepted.includes(extname(file).toLowerCase())) {
        throw new TextSceneToolError('INVALID_SCENE_PATH', `scenePath must be a ${accepted.join(' or ')} file, got "${scenePath}".`);
    }
    if (!existsSync(file)) throw new TextSceneToolError('INVALID_SCENE_PATH', `Scene file does not exist: ${scenePath}`);
    return file;
}

function deadline<T>(action: Promise<T>, timeout = RPC_OPTIONS.timeout): Promise<T> {
    let timer: NodeJS.Timeout;
    const expired = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Text scene operation timed out. Retry after the scene worker responds.')), timeout);
    });
    return Promise.race([action, expired]).finally(() => clearTimeout(timer));
}

const queryEditor = () => deadline(Rpc.requestHostEditor('querySyncState', [], RPC_OPTIONS));

function sameCanvas(a: IEditorSyncState, b: IExpectedCanvas): boolean {
    return a.uuid === b.uuid && a.runtimeId === b.runtimeId && a.generation === b.generation;
}

function snapshot(state: IEditorSyncState): IExpectedCanvas {
    const { runtimeId, uuid, generation, editRevision } = state;
    if (!runtimeId || !uuid || editRevision === undefined || !Number.isInteger(generation)) {
        throw new TextSceneToolError('SCENE_IN_USE', 'The editor cannot identify this canvas. Close it and retry with an updated scene worker.');
    }
    return { runtimeId, uuid, generation, editRevision };
}

function assertAvailable(state: IEditorSyncState, uuid: string, url: string, long: boolean): void {
    if (!state.uuid) return;
    if (state.uuid !== uuid) {
        throw new TextSceneToolError('SCENE_IN_USE', `Another scene or prefab is open in the editor (${state.path ?? state.uuid}). Close it before running this tool on ${url}.`);
    }
    if (state.dirty || state.busy || state.inPreview) {
        const reason = state.dirty ? 'has unsaved changes' : state.inPreview ? 'is being previewed' : 'is being edited';
        throw new TextSceneToolError('SCENE_IN_USE', `${url} is open in the editor and ${reason}. Save or finish there first, then retry.`);
    }
    if (long) {
        throw new TextSceneToolError('SCENE_IN_USE', `The editor cannot lock ${url} throughout this bake or clear. Close it in the editor and retry.`);
    }
}

function isCurrent(state: IEditorSyncState, digest: string): boolean {
    return state.sourceDigest === digest && state.dependencies.every(dep => {
        if (dep.missing || !dep.sourceDigest || !dep.path) return false;
        try {
            return computeSourceDigest(readFileSync(dep.path, 'utf8')) === dep.sourceDigest;
        } catch {
            return false;
        }
    });
}

async function resolveScope(scope: TextToolScope, componentUuids?: readonly string[]): Promise<TextToolScope> {
    if (scope.componentPath) {
        const component = await deadline(Rpc.getInstance().request('Component', 'query', [{ path: scope.componentPath }], RPC_OPTIONS));
        if (!component?.component_path) throw new Error(`Cannot resolve component: ${scope.componentPath}`);
        return { ...scope, componentPath: component.component_path };
    }
    if (componentUuids) {
        const paths = await deadline(Promise.all(componentUuids.map(uuid =>
            Rpc.getInstance().request('Component', 'getPathByUuid', [uuid.trim()], RPC_OPTIONS))));
        const missing = componentUuids.filter((_, index) => !paths[index]);
        if (missing.length || !paths.length) {
            throw new TextSceneToolError('INVALID_ARGUMENT', `Cannot resolve reflection probe component UUIDs: ${missing.join(', ') || '(none supplied)'}.`);
        }
        return { ...scope, componentPaths: paths };
    }
    return scope;
}

async function closeCanvas(expectedCanvas: IExpectedCanvas): Promise<void> {
    const closed = await deadline(Rpc.getInstance().request('Editor', 'close', [
        { urlOrUUID: expectedCanvas.uuid, expectedCanvas, save: false },
    ], RPC_OPTIONS));
    if (!closed) throw new Error('The scene worker refused to close the tool canvas.');
}

function cleanupTarget(state: IEditorSyncState, target: IExpectedCanvas | OpeningCanvas): IExpectedCanvas | undefined {
    if ('runtimeId' in target) return sameCanvas(state, target) ? target : undefined;
    if (!state.uuid && state.busy) {
        throw new TextSceneToolError('SCENE_TOOL_BUSY', 'The previous tool canvas is still opening. Wait for it to finish and retry.');
    }
    // A requireEmpty open advances the generation once. Never adopt a dirty or replaced canvas on recovery.
    if (state.uuid !== target.uuid || state.generation !== target.generation || state.dirty || state.inPreview) return;
    return snapshot(state);
}

/** Own a temporary canvas or borrow a clean editor for one guarded component edit. */
export async function openTextSceneSession(options: ITextSceneToolOptions): Promise<ITextSceneSession> {
    const file = resolveSceneFile(options.scenePath, options.allowPrefab === true);
    const { turn, release } = await takeTurn(options.tool, options.long === true);
    const letGo = getSceneWorkerLifecycle()?.hold();
    let write: TextToolWrite | undefined;
    let canvas: IExpectedCanvas | undefined;
    let opening: OpeningCanvas;
    let opened = false;
    let inPlace = false;
    let finished = false;
    const revisionGuard = (initial: IExpectedCanvas): IExpectedCanvas => ({
        ...initial, editRevision: write?.editedRevision ?? initial.editRevision,
    });
    const finish = async (failed = false) => {
        if (finished) return;
        finished = true;
        if (write) endTextToolWrite(write);
        try {
            if (inPlace) {
                if (!canvas || !failed || !write) return;
                // Only the component transaction can advance this revision. A user edit invalidates the guard.
                const expectedCanvas = revisionGuard(canvas);
                const state = await queryEditor();
                if (!sameCanvas(state, canvas) || state.editRevision !== expectedCanvas.editRevision || state.busy
                    || (!state.dirty && write.editedRevision === undefined)) return;
                const result = await deadline(Rpc.getInstance().request('Editor', 'reloadFromDisk', [
                    { expectedUuid: canvas.uuid, expectedCanvas, discardDirty: true },
                ], RPC_OPTIONS));
                if (!result.ok) throw new Error(result.message);
                return;
            }
            if (!opened) return;
            let expected = canvas ? revisionGuard(canvas) : opening;
            try {
                const current = await queryEditor();
                const guard = cleanupTarget(current, expected);
                if (!guard) return;
                expected = guard;
                if (current.editRevision !== guard.editRevision || current.busy) {
                    throw new Error('The tool canvas changed or is busy. Leaving it open to preserve edits.');
                }
                await closeCanvas(guard);
            } catch (error) {
                abandoned = expected;
                throw error;
            }
        } catch (error) {
            console.warn(`[Scene] ${options.tool} could not restore or close ${options.scenePath}:`, error);
        } finally {
            letGo?.();
            release();
        }
    };

    try {
        if (assetManager.queryAsset(file)) await assetManager.refreshAssetOnly(file);
        else await assetManager.refreshAsset('db://assets');
        await reconcileStaleTsceneAssets();
        const asset = assetManager.queryAsset(file);
        if (!asset) throw new TextSceneToolError('INVALID_SCENE_PATH', `${options.scenePath} is not an imported asset.`);
        const { uuid, url } = asset;
        let loaded = await queryEditor();
        if (abandoned) {
            const guard = cleanupTarget(loaded, abandoned);
            if (guard && loaded.editRevision === guard.editRevision) {
                abandoned = guard;
                if (loaded.busy) {
                    throw new TextSceneToolError('SCENE_TOOL_BUSY', 'The previous tool canvas is still busy. Wait for it to finish and retry.');
                }
                await closeCanvas(guard);
                loaded = await queryEditor();
            }
            abandoned = undefined;
        }
        assertAvailable(loaded, uuid, url, turn.long);
        inPlace = !!loaded.uuid;
        const text = readFileSync(file, 'utf8');
        const digest = computeSourceDigest(text);
        decodeSceneText({ uuid, url, basename: basename(file, extname(file)), source: file }, /\.tprefab$/i.test(file) ? 'prefab' : 'scene', text);
        if (!inPlace) {
            const open = { urlOrUUID: uuid, saveCurrent: false, requireEmpty: true };
            opening = { uuid, generation: loaded.generation + 1 };
            opened = true;
            try {
                await deadline(Rpc.getInstance().request('Editor', 'open', [open], RPC_OPTIONS));
            } catch (error) {
                // A requireEmpty refusal means a different caller opened the document, possibly the same UUID.
                if ((error as { code?: string })?.code === 'STALE_SNAPSHOT') opened = false;
                throw error;
            }
            loaded = await queryEditor();
            canvas = cleanupTarget(loaded, opening);
        } else if (!isCurrent(loaded, digest)) {
            const reloaded = await deadline(Rpc.getInstance().request('Editor', 'reloadFromDisk', [
                { expectedUuid: uuid, expectedCanvas: snapshot(loaded) },
            ], RPC_OPTIONS));
            if (!reloaded.ok) {
                throw new TextSceneToolError('SCENE_IN_USE', `The editor still shows an older version of ${url} and could not reload it (${reloaded.message}). Reload it there, then retry.`);
            }
            loaded = await queryEditor();
        }
        assertAvailable(loaded, uuid, url, false);
        if (opened && !canvas) {
            throw new TextSceneToolError('SCENE_IN_USE', `The canvas changed while opening ${url}. Retry the tool.`);
        }
        const initial = snapshot(loaded);
        canvas = initial;
        if (!isCurrent(loaded, digest)) throw new TsceneSaveConflictError(url, 'opened');
        if (options.write) {
            const scope = await resolveScope(options.write, options.componentUuids);
            write = beginTextToolWrite(initial, text, scope, options.mustChange);
            write.liveJson = await deadline(Rpc.getInstance().request('Editor', 'querySaveData' as never, [] as never, RPC_OPTIONS)) as unknown as string;
        }
        if (turn.cancelled) throw new Error(`"${options.tool}" was cancelled.`);
        turn.loading = false;
        return {
            url,
            uuid,
            get writeOptions() { return write ? { textToolWrite: write.authorization } : {}; },
            get expectedCanvas() { return revisionGuard(initial); },
            get failure() { return write?.failure && describeFailure(write.failure, options.tool, url, inPlace); },
            change: () => {
                const fields = [...write?.changed ?? []];
                return { scenePath: url, changedFields: fields.slice(0, MAX_REPORTED_FIELDS), changedFieldCount: fields.length };
            },
            close: finish,
        };
    } catch (error) {
        await finish();
        throw describeFailure(error, options.tool, options.scenePath, inPlace);
    }
}

/** Runs one tool against one text scene, from loading the latest file to closing it again. */
export async function runTextSceneTool<T>(
    options: ITextSceneToolOptions, operation: (session: ITextSceneSession) => Promise<T>,
): Promise<{ data: T; change: ITextSceneChange }> {
    const session = await openTextSceneSession(options);
    let failed = true;
    try {
        const data = await operation(session);
        if (session.failure) throw session.failure;
        const change = session.change();
        if (options.mustChange && !change.changedFieldCount) {
            throw new Error(`"${options.tool}" ran, but its result did not reach ${session.url}. The file was not modified.`);
        }
        failed = (data as { status?: string } | undefined)?.status === 'cancelled';
        return { data, change };
    } catch (error) {
        throw session.failure ?? error;
    } finally {
        await session.close(failed);
    }
}

/** True while a tool holds a text scene. */
export function isTextSceneToolRunning(projectPath?: string): boolean {
    return turns.some(turn => !projectPath || turn.projectPath === projectPath);
}

/** Cancels one of `tools` that has not finished loading its scene, where the worker has nothing to cancel yet. */
export function cancelLoadingTextSceneTool(tools: readonly string[]): string | undefined {
    const turn = turns.find(({ tool, loading }) => loading && tools.includes(tool));
    if (turn) turn.cancelled = true;
    return turn?.tool;
}

export interface ITextSceneTask<S> {
    /** Starts the work and answers as soon as the worker accepted it. */
    start(writeOptions: TextToolOptions): Promise<S>;
    query(): Promise<S>;
    isFinished(state: S): boolean;
    /** The final state when the task could not be followed to its end, or its save was refused. */
    fail(state: S, error: unknown): S;
    pollMs?: number;
    timeoutMs?: number;
}

export interface ITextSceneTaskHandle<S> {
    readonly accepted: S;
    readonly running: boolean;
    /** The current state while the task runs, its final state afterwards. Never reopens the scene. */
    query(): Promise<S & { sourceChange?: ITextSceneChange }>;
    readonly finished: Promise<void>;
}

/** Work that outlives its tool call. The task, not the caller, keeps the scene loaded until it ends. */
export async function startTextSceneTask<S extends object>(
    options: ITextSceneToolOptions, task: ITextSceneTask<S>,
): Promise<ITextSceneTaskHandle<S>> {
    const session = await openTextSceneSession({ ...options, long: true });
    const expires = Date.now() + (task.timeoutMs ?? 630_000);
    const remaining = () => {
        const ms = expires - Date.now();
        if (ms <= 0) throw new Error(`"${options.tool}" timed out while waiting for the scene worker.`);
        return Math.min(ms, RPC_OPTIONS.timeout);
    };
    const query = async () => {
        const timeout = remaining();
        return deadline(task.query(), timeout);
    };
    let latest: S & { sourceChange?: ITextSceneChange };
    try {
        latest = await deadline(task.start(session.writeOptions), remaining());
    } catch (error) {
        await session.close();
        throw session.failure ?? error;
    }
    const accepted = latest;
    let ended = false;
    const follow = async () => {
        try {
            while (!task.isFinished(latest)) {
                await new Promise(next => setTimeout(next, Math.min(task.pollMs ?? 500, remaining())));
                latest = await query();
            }
            latest = session.failure ? task.fail(latest, session.failure) : { ...latest, sourceChange: session.change() };
        } catch (error) {
            latest = task.fail(latest, session.failure ?? error);
        } finally {
            await session.close();
            ended = true;
        }
    };
    const finished = follow();
    return {
        accepted,
        get running() { return !ended; },
        finished,
        async query() {
            if (ended) return latest;
            const state = await query().catch(error => {
                console.warn(`[Scene] Could not query ${options.tool}:`, error);
                return latest;
            });
            // A finished state is reported only once the scene is released, so the next tool can run.
            if (!task.isFinished(state)) return state;
            await finished;
            return latest;
        },
    };
}
