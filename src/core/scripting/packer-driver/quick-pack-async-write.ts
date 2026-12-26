import fs from 'node:fs';
import path from 'node:path';
import { isPerfSwitchEnabled } from '../../base/perf-switches';

const MAX_IN_FLIGHT_WRITES = 32;

interface PendingChunkWrite {
    filePath: string;
    content: string;
}

interface ChunkWriteScopeState {
    scopeActive: boolean;
    queue: PendingChunkWrite[];
    running: number;
    hasError: boolean;
    firstError: unknown;
    dirPromises: Map<string, Promise<void>>;
    drainWaiters: Array<() => void>;
}

const writerStates = new WeakMap<object, ChunkWriteScopeState>();
let installed = false;
let origAddChunk: ((this: unknown, moduleURL: unknown, code: string, map: unknown) => string) | null = null;
let origBuild: ((this: unknown, specifiers: unknown, options: unknown) => Promise<unknown>) | null = null;

function getState(writer: object): ChunkWriteScopeState {
    let state = writerStates.get(writer);
    if (!state) {
        state = {
            scopeActive: false,
            queue: [],
            running: 0,
            hasError: false,
            firstError: undefined,
            dirPromises: new Map(),
            drainWaiters: [],
        };
        writerStates.set(writer, state);
    }
    return state;
}

function pump(state: ChunkWriteScopeState): void {
    while (state.running < MAX_IN_FLIGHT_WRITES && state.queue.length > 0) {
        const task = state.queue.shift()!;
        state.running++;
        const dir = path.dirname(task.filePath);
        let dirPromise = state.dirPromises.get(dir);
        if (!dirPromise) {
            dirPromise = fs.promises.mkdir(dir, { recursive: true }).then(() => undefined);
            state.dirPromises.set(dir, dirPromise);
        }
        dirPromise
            .then(() => fs.promises.writeFile(task.filePath, task.content, { encoding: 'utf8' }))
            .then(
                () => {
                    state.running--;
                    pump(state);
                },
                (err: unknown) => {
                    state.running--;
                    if (!state.hasError) {
                        state.hasError = true;
                        state.firstError = err;
                    }
                    console.error(`[quick-pack-async-write] failed to write chunk file ${task.filePath}:`, err);
                    pump(state);
                },
            );
    }
    if (state.running === 0 && state.queue.length === 0 && state.drainWaiters.length > 0) {
        const waiters = state.drainWaiters.splice(0);
        for (const notify of waiters) {
            notify();
        }
    }
}

function flushAsyncChunkWrites(state: ChunkWriteScopeState): Promise<void> {
    pump(state);
    if (state.queue.length === 0 && state.running === 0) {
        return state.hasError ? Promise.reject(state.firstError) : Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
        state.drainWaiters.push(() => {
            if (state.hasError) {
                reject(state.firstError);
            } else {
                resolve();
            }
        });
    });
}

function deferredAddChunk(this: any, moduleURL: unknown, code: string, map: unknown): string {
    const fallback = origAddChunk;
    if (!fallback || !isPerfSwitchEnabled('quickPackAsyncChunkWrite')) {
        return (fallback as NonNullable<typeof origAddChunk>).call(this, moduleURL, code, map);
    }
    const state = getState(this);
    if (!state.scopeActive) {
        return fallback.call(this, moduleURL, code, map);
    }

    // 与 ChunkWriter.addChunk 保持完全相同的 chunkId、内存记录与内容拼装，仅把磁盘写入交给异步并发队列。
    const chunkId: string = this._generateChunkId(moduleURL, code);
    const chunkCodeFilePath: string = this._calculateChunkCodeFileName(chunkId);
    const timestamp = Date.now();
    this._build.chunks[chunkId] = {
        imports: {},
        timestamp,
    };
    let sourceMappingURL: string | undefined;
    let serializedMap: string | undefined;
    if (map) {
        serializedMap = typeof map === 'string' ? map : JSON.stringify(map);
        sourceMappingURL = `${path.basename(chunkCodeFilePath)}.map`;
    }
    const codeWithMap = sourceMappingURL
        ? `${code}\n//# sourceMappingURL=${sourceMappingURL}`
        : code;

    state.queue.push({ filePath: chunkCodeFilePath, content: codeWithMap });
    if (serializedMap) {
        state.queue.push({ filePath: `${chunkCodeFilePath}.map`, content: serializedMap });
    }
    pump(state);
    return chunkId;
}

export function runWithAsyncChunkWriteScope<T>(chunkWriter: object, body: () => Promise<T>): Promise<T> {
    const state = getState(chunkWriter);
    return (async () => {
        state.scopeActive = true;
        state.queue.length = 0;
        state.hasError = false;
        state.firstError = undefined;
        state.dirPromises.clear();
        let hasBuildError = false;
        try {
            return await body();
        } catch (err) {
            hasBuildError = true;
            throw err;
        } finally {
            state.scopeActive = false;
            try {
                await flushAsyncChunkWrites(state);
            } catch (flushErr) {
                console.error('[quick-pack-async-write] flush pending chunk writes failed:', flushErr);
                if (!hasBuildError) {
                    throw flushErr;
                }
            }
        }
    })();
}

function wrappedBuild(this: any, specifiers: unknown, options: unknown): Promise<unknown> {
    const fallback = origBuild;
    if (!fallback || !isPerfSwitchEnabled('quickPackAsyncChunkWrite')) {
        return (fallback as NonNullable<typeof origBuild>).call(this, specifiers, options);
    }
    return runWithAsyncChunkWriteScope(this._chunkWriter, () => fallback.call(this, specifiers, options));
}

export function installQuickPackAsyncChunkWrite(): void {
    if (installed) {
        return;
    }
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { ChunkWriter } = require('@cocos/creator-programming-quick-pack/lib/utils/chunk-io/writer');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { QuickPack } = require('@cocos/creator-programming-quick-pack/lib/quick-pack');
    if (typeof ChunkWriter?.prototype?.addChunk !== 'function' || typeof QuickPack?.prototype?.build !== 'function') {
        throw new Error('[quick-pack-async-write] unexpected QuickPack / ChunkWriter shape: addChunk or build missing');
    }
    origAddChunk = ChunkWriter.prototype.addChunk;
    origBuild = QuickPack.prototype.build;
    ChunkWriter.prototype.addChunk = deferredAddChunk;
    QuickPack.prototype.build = wrappedBuild;
    installed = true;
}

export function uninstallQuickPackAsyncChunkWrite(): void {
    if (!installed) {
        return;
    }
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { ChunkWriter } = require('@cocos/creator-programming-quick-pack/lib/utils/chunk-io/writer');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { QuickPack } = require('@cocos/creator-programming-quick-pack/lib/quick-pack');
    if (origAddChunk) {
        ChunkWriter.prototype.addChunk = origAddChunk;
    }
    if (origBuild) {
        QuickPack.prototype.build = origBuild;
    }
    installed = false;
}
