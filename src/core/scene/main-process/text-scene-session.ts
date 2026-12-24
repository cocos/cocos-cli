import { existsSync, readFileSync } from 'node:fs';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { assetManager } from '../../assets';
import assetConfig from '../../assets/asset-config';
import {
    beginTextToolWrite, computeSourceDigest, decodeSceneText, endTextToolWrite, type TextToolWrite,
} from '../../assets/asset-handler/assets/scene/tscene';
import type { TextToolScope } from '../../tscene/text-tool-scope';
import { isSaveConflictError, SAVE_CONFLICT, TsceneSaveConflictError } from '../../tscene/errors';
import { getSceneWorkerLifecycle } from './lifecycle-registry';
import { Rpc } from './rpc';

const CLOSE_TIMEOUT_MS = 30_000;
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
    close(): Promise<void>;
}

export class TextSceneToolError extends Error {
    constructor(readonly code: 'INVALID_SCENE_PATH' | 'SCENE_TOOL_BUSY' | 'SCENE_IN_USE', message: string) {
        super(message);
        this.name = 'TextSceneToolError';
    }
}

/** The save error talks about an open document. Here the remedy is to run the tool again on the new file. */
function describeFailure(error: unknown, tool: string, scenePath: string, inPlace: boolean): unknown {
    if (!isSaveConflictError(error)) return error;
    // An editor's document is never discarded for the user, so it may still show what the tool changed.
    const remedy = inPlace ? `Reload the scene in the editor, which may still show the unsaved result, then call "${tool}" again.` : `Call "${tool}" again.`;
    return Object.assign(
        new Error(`${scenePath} was edited while "${tool}" was running, so the result was not written and the file keeps your edit. ${remedy}`),
        { code: SAVE_CONFLICT, cause: error },
    );
}

interface Turn { tool: string; long: boolean; loading: boolean; cancelled: boolean }
const turns: Turn[] = [];
let tail: Promise<void> = Promise.resolve();
/** A document a previous session could not close. It belongs to no user, so the next session may replace it. */
let abandonedUuid: string | null = null;

async function takeTurn(tool: string, long: boolean): Promise<{ turn: Turn; release: () => void }> {
    const blocking = turns.find(turn => turn.long) ?? (long ? turns[0] : undefined);
    if (blocking) {
        throw new TextSceneToolError('SCENE_TOOL_BUSY', `"${blocking.tool}" is still running. Wait for it to finish or cancel it, then call "${tool}" again.`);
    }
    const turn: Turn = { tool, long, loading: true, cancelled: false };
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

const queryEditor = () => Rpc.requestHostEditor('querySyncState', []);

/** An open document the user is working on is never saved, switched or closed on their behalf. */
async function assertDocumentAvailable(uuid: string | null, url: string): Promise<boolean> {
    const state = await queryEditor();
    if (!state.uuid || state.uuid === abandonedUuid) return false;
    if (state.uuid !== uuid) {
        throw new TextSceneToolError('SCENE_IN_USE', `Another scene or prefab is open in the editor (${state.path ?? state.uuid}). Close it before running this tool on ${url}.`);
    }
    if (state.dirty || state.busy || state.inPreview) {
        const reason = state.dirty ? 'has unsaved changes' : state.inPreview ? 'is being previewed' : 'is being edited';
        throw new TextSceneToolError('SCENE_IN_USE', `${url} is open in the editor and ${reason}. Save or finish there first, then retry.`);
    }
    return true;
}

/**
 * Loads one text scene for one tool. The caller never manages an open document: the session reads the latest file,
 * refuses to write when the file changes meanwhile, and closes what it opened.
 */
export async function openTextSceneSession(options: ITextSceneToolOptions): Promise<ITextSceneSession> {
    const file = resolveSceneFile(options.scenePath, options.allowPrefab === true);
    const { turn, release } = await takeTurn(options.tool, options.long === true);
    const letGo = getSceneWorkerLifecycle()?.hold();
    let write: TextToolWrite | undefined;
    let opened: string | undefined;
    let inPlace = false;

    const finish = async () => {
        try {
            if (opened) {
                const uuid = opened;
                opened = undefined;
                try {
                    await Rpc.getInstance().request('Editor', 'close', [{ urlOrUUID: uuid, save: false }], { timeout: CLOSE_TIMEOUT_MS });
                    if (abandonedUuid === uuid) abandonedUuid = null;
                } catch (error) {
                    // The worker may still be saving. Its write stays refused until a later session replaces the document.
                    abandonedUuid = uuid;
                    if (write) write.revoked = true;
                    console.warn(`[Scene] ${options.tool} could not close ${options.scenePath}:`, error);
                }
            }
            if (write && !write.revoked) endTextToolWrite(write);
        } finally {
            letGo?.();
            release();
        }
    };

    try {
        // Prefabs, materials and scripts the scene uses may have been edited together with it.
        await assetManager.refreshAsset('db://assets');
        const asset = assetManager.queryAsset(file);
        if (!asset) throw new TextSceneToolError('INVALID_SCENE_PATH', `${options.scenePath} is not an imported asset.`);
        const { uuid, url } = asset;
        inPlace = await assertDocumentAvailable(uuid, url);
        const text = readFileSync(file, 'utf8');
        // Reports the line that is wrong, instead of a failed load.
        decodeSceneText({ uuid, url, basename: basename(file, extname(file)), source: file }, /\.tprefab$/i.test(file) ? 'prefab' : 'scene', text);
        if (options.write) write = beginTextToolWrite(uuid, text, options.write);
        if (!inPlace) {
            opened = uuid;
            await Rpc.getInstance().request('Editor', 'open', [{ urlOrUUID: uuid, saveCurrent: false }]);
        }
        let loaded = await queryEditor();
        if (inPlace && loaded.sourceDigest !== computeSourceDigest(text)) {
            // The file was edited outside the editor, whose document has nothing unsaved to lose.
            const reloaded = await Rpc.getInstance().request('Editor', 'reloadFromDisk', [{ expectedUuid: uuid }]);
            if (!reloaded.ok) {
                throw new TextSceneToolError('SCENE_IN_USE', `The editor still shows an older version of ${url} and could not reload it (${reloaded.message}). Reload it there, then retry.`);
            }
            loaded = await queryEditor();
        }
        if (loaded.uuid !== uuid || loaded.sourceDigest !== computeSourceDigest(text)) throw new TsceneSaveConflictError(url, 'opened');
        if (write) write.liveJson = await Rpc.getInstance().request('Editor', 'querySaveData' as never, [] as never) as unknown as string;
        if (turn.cancelled) throw new Error(`"${options.tool}" was cancelled.`);
        turn.loading = false;
        return {
            url,
            uuid,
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
    try {
        const data = await operation(session);
        if (session.failure) throw session.failure;
        const change = session.change();
        if (options.mustChange && !change.changedFieldCount) {
            throw new Error(`"${options.tool}" ran, but its result did not reach ${session.url}. The file was not modified.`);
        }
        return { data, change };
    } catch (error) {
        throw session.failure ?? error;
    } finally {
        await session.close();
    }
}

/** True while a tool holds a text scene. */
export function isTextSceneToolRunning(): boolean {
    return turns.length > 0;
}

/** Cancels one of `tools` that has not finished loading its scene, where the worker has nothing to cancel yet. */
export function cancelLoadingTextSceneTool(tools: readonly string[]): string | undefined {
    const turn = turns.find(({ tool, loading }) => loading && tools.includes(tool));
    if (turn) turn.cancelled = true;
    return turn?.tool;
}

export interface ITextSceneTask<S> {
    /** Starts the work and answers as soon as the worker accepted it. */
    start(): Promise<S>;
    query(): Promise<S>;
    isFinished(state: S): boolean;
    /** The final state when the task could not be followed to its end, or its save was refused. */
    fail(state: S, error: unknown): S;
    pollMs?: number;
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
    let latest: S & { sourceChange?: ITextSceneChange };
    try {
        latest = await task.start();
    } catch (error) {
        await session.close();
        throw session.failure ?? error;
    }
    const accepted = latest;
    let ended = false;
    const follow = async () => {
        try {
            while (!task.isFinished(latest)) {
                await new Promise(next => setTimeout(next, task.pollMs ?? 500));
                latest = await task.query();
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
            const state = await task.query().catch(error => {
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
