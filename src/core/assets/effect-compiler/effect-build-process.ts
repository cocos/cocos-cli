import { resolveStandaloneScriptPath } from '../../base/standalone-script-path';
import { fork, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { serialize } from 'node:v8';
import type { IEffectInfo, options } from './index';
import { withBuildSnapshot } from './effect-build-child';
import { cloneState, deltaState, type ChunkState } from './effect-build-state';

export type { ChunkState };

export interface BuildRequest {
    projectPath: string;
    enginePath: string;
    name: string;
    content: string;
    root: string;
    dir: string;
    searchRoots: string[];
    state: ChunkState;
    flags: Pick<typeof options, 'throwOnWarning' | 'throwOnError' | 'skipParserTest' | 'noSource'>;
}

export interface WireRequest extends BuildRequest {
    sequence: number;
    baseVersion?: number;
}

interface CollectedBuild {
    effect: IEffectInfo;
    jobs: unknown[];
}

export interface ShaderCompiler {
    options: typeof options;
    chunkState: ChunkState;
    addChunk(name: string, source: string): void;
    collectEffectBuild(name: string, source: string): CollectedBuild;
    finishEffectBuild(name: string, build: CollectedBuild, beforeCommit?: Promise<void>): Promise<IEffectInfo>;
}

export type BuildResponse = { lookups: string[]; additions: { name: string; content: string }[] } &
    ({ ok: true; build: CollectedBuild } | { ok: false; error: unknown });

export type WireResponse = { sequence: number } & (BuildResponse | { resync: true });

interface Lane {
    child?: ChildProcess;
    idle?: NodeJS.Timeout;
    context?: string;
    acknowledged?: { version: number; state: ChunkState };
    tail: Promise<void>;
}

const lanes: Lane[] = [];
let cursor = 0;
function selectLane(): Lane {
    // Module loaded only by the opt-in child backend. Freeze width until disposal.
    if (!lanes.length) {
        const value = process.env.COCOS_PERF_EFFECT_LANES;
        const width = value === '2' || value === '3' || value === '4' ? Number(value) : 1;
        for (let i = 0; i < width; i++) lanes.push({ tail: Promise.resolve() });
    }
    return lanes[cursor++ % lanes.length];
}

// Requests already in flight have immutable wire snapshots. Remember only
// preceding lazy includes published after each request was submitted.
type PendingBuild = Pick<BuildRequest, 'enginePath' | 'projectPath'> & {
    predecessors: BuildResponse['additions'];
};
const pending = new Set<PendingBuild>();

function needsReplay(response: BuildResponse, predecessors: BuildResponse['additions']): boolean {
    if (!predecessors.length) return false;
    const lookups = new Set(response.lookups);
    // Deprecations are consulted even for a source with no include misses.
    // A hash can start a pragma after the compiler strips comments.
    return predecessors.some(({ name, content }) => lookups.has(name)
        || (content.includes('#') && content.includes('deprecate')));
}

let sequence = 0;
let generation = 0;
let front = Promise.resolve();
let committed = Promise.resolve();
const diagnostic = process.env.COCOS_EFFECT_BUILD_DIAGNOSTICS === '1';

function stopChild(lane: Lane): void {
    clearTimeout(lane.idle);
    lane.child?.kill();
    lane.child = undefined;
    lane.acknowledged = undefined;
}

export function disposeEffectBuildChild(): void {
    generation++;
    pending.clear();
    for (const lane of lanes) stopChild(lane);
    lanes.length = 0;
    cursor = 0;
}

function exchange(target: ChildProcess, request: WireRequest): Promise<WireResponse> {
    return new Promise((resolve, reject) => {
        const clear = () => {
            clearTimeout(timer);
            target.off('message', done);
            target.off('error', fail);
            target.off('exit', exited);
            target.off('disconnect', disconnected);
        };
        const fail = (error: Error) => {
            clear();
            reject(error);
        };
        const disconnected = () => fail(new Error('Compiler disconnected'));
        const exited = (code: number | null, signal: string | null) => fail(new Error('Compiler exited: ' + (signal || code)));
        const done = (response: WireResponse) => {
            if (response.sequence !== request.sequence) return fail(new Error('Compiler sequence mismatch'));
            clear();
            resolve(response);
        };
        const timer = setTimeout(() => fail(new Error('Compiler timeout')), 30000);
        target.once('message', done);
        target.once('exit', exited);
        target.once('disconnect', disconnected);
        target.once('error', fail);
        try {
            target.send(request, err => {
                if (err) fail(err);
            });
        } catch (err) {
            clear();
            reject(err);
        }
    });
}

async function send(lane: Lane, request: WireRequest): Promise<BuildResponse> {
    const key = JSON.stringify([request.enginePath, request.projectPath]);
    clearTimeout(lane.idle);
    if (lane.child && (lane.context !== key || !lane.child.connected)) stopChild(lane);
    const start = diagnostic ? performance.now() : 0;
    const first = !lane.child;
    if (!lane.child) {
        lane.context = key;
        lane.child = fork(resolveStandaloneScriptPath(join(__dirname, 'effect-build-child.js')), [], {
            execArgv: [],
            serialization: 'advanced',
            stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
        });
        console.log('[effect-build-child] started pid=' + lane.child.pid);
    }
    const forkMs = diagnostic && first ? performance.now() - start : 0;
    const { child, acknowledged } = lane;
    const delta = acknowledged && deltaState(acknowledged.state, request.state);
    const packet = delta ? { ...request, state: delta, baseVersion: acknowledged!.version } : request;
    let response = await exchange(child, packet);
    const resync = 'resync' in response;
    if (resync) {
        // No compilation took place. A missing baseline permits exactly one full resend.
        response = await exchange(child, request);
    }
    if ('resync' in response) throw new Error('Compiler rejected full snapshot');
    if (child !== lane.child) throw new Error('Effect build cancelled');
    lane.acknowledged = { version: request.sequence, state: request.state };
    lane.idle = setTimeout(() => stopChild(lane), 2000);
    lane.idle.unref();
    if (diagnostic) {
        console.log('[effect-build-timing] ' + JSON.stringify({
            backend: 'child-ipc', pid: child.pid, sequence: request.sequence, first, forkMs, roundTripMs: performance.now() - start,
            delta: !!delta, resync, requestBytes: serialize(packet).length + (resync ? serialize(request).length : 0),
            responseBytes: serialize(response).length,
        }));
    }
    return response;
}

// Serialize publication of snapshots, not independent child compilation. Reserve a commit slot at
// submission so a fast later result or rejection cannot overtake an earlier job.
export function buildInChild(
    input: Omit<BuildRequest, 'state' | 'flags'>,
    fallback: () => Promise<IEffectInfo>,
): Promise<IEffectInfo> {
    const compiler: ShaderCompiler = require('./shdc-lib');
    const { throwOnWarning, throwOnError, skipParserTest, noSource } = compiler.options;
    const request = {
        ...input, sequence: ++sequence, state: cloneState(compiler.chunkState),
        flags: { throwOnWarning, throwOnError, skipParserTest, noSource },
    };
    const queued = diagnostic ? performance.now() : 0;
    const previous = committed;
    const submitted = generation;
    const check = () => {
        if (submitted !== generation) throw new Error('Effect build cancelled');
    };
    const lane = selectLane();
    const entry: PendingBuild = { enginePath: input.enginePath, projectPath: input.projectPath, predecessors: [] };
    pending.add(entry);
    const publish = (additions: BuildResponse['additions']) => {
        for (const chunk of additions) {
            // Propagate to older snapshots even when the live table has since
            // been refreshed. Never replace the editor's intervening writes.
            for (const later of pending) {
                if (later.enginePath === entry.enginePath && later.projectPath === entry.projectPath) {
                    later.predecessors.push(chunk);
                }
            }
            if (compiler.chunkState.chunks[chunk.name] === undefined) compiler.addChunk(chunk.name, chunk.content);
        }
    };
    const compile = async () => {
        check();
        const queueMs = diagnostic ? performance.now() - queued : 0;
        try {
            return { response: await send(lane, request), queueMs };
        } catch (error) {
            stopChild(lane);
            return { error };
        }
    };
    // A child can exchange only one delta at a time. Its next base is the last
    // acknowledged submission on this same connection, never another lane's.
    const parallel = lanes.length > 1 ? lane.tail.then(compile) : undefined;
    if (parallel) lane.tail = parallel.then(() => undefined, () => undefined);
    const run = front.then(async () => {
        pending.delete(entry);
        check();
        const outcome = await (parallel ?? compile());
        check();
        if ('error' in outcome || needsReplay(outcome.response, entry.predecessors)) {
            const additions: BuildResponse['additions'] = [];
            try {
                if ('error' in outcome) {
                    console.warn('[effect-build-child] transport failed; retrying locally:', outcome.error);
                    return { link: withBuildSnapshot(compiler, request, additions, new Set(), fallback, entry.predecessors) };
                }
                // The speculative result (including a diagnostic) was based on
                // stale input. Discard it and collect once against ordered state.
                if (diagnostic) console.log('[effect-build-replay] ' + request.sequence);
                const build = withBuildSnapshot(compiler, request, additions, new Set(),
                    () => compiler.collectEffectBuild(input.name, input.content), entry.predecessors);
                return { link: compiler.finishEffectBuild(input.name, build, previous) };
            } finally {
                publish(additions);
            }
        }
        const { response, queueMs } = outcome;
        publish(response.additions);
        if (!response.ok) throw response.error;
        if (diagnostic) console.log('[effect-build-timing] ' + JSON.stringify({ backend: 'child-queue', sequence: request.sequence, queueMs }));
        return { link: compiler.finishEffectBuild(input.name, response.build, previous) };
    });
    front = run.then(() => undefined, () => undefined);
    const result = run.then(value => value.link).then(async effect => {
        await previous;
        check();
        return effect;
    }, async error => {
        await previous;
        throw error;
    });
    committed = result.then(() => undefined, () => undefined);
    return result;
}
