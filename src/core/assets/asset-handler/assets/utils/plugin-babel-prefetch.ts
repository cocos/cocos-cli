'use strict';

import { promises as fsPromises } from 'fs';
import { existsSync } from 'fs';
import * as path from 'path';
import { isStandaloneBundleModeEnabled, resolveStandaloneScriptPath } from '../../../../base/standalone-script-path';
import { createHash } from 'crypto';
import { Worker } from 'worker_threads';
import { isPerfSwitchEnabled } from '../../../../base/perf-switches';
import { transformPluginScript } from './script-compiler';
import { resolveSimulatedGlobals } from './plugin-script-globals';

interface PrefetchPayload {
    hash: string;
    code: string;
}

type PrefetchPromise = Promise<PrefetchPayload | null>;

interface PendingJob {
    id: number;
    code: string;
    options: transformPluginScript.Options;
    resolve: (code: string) => void;
    reject: (err: Error) => void;
}

interface WorkerSlot {
    worker: Worker;
    busy: boolean;
    current?: PendingJob;
    cleanupCurrent?: () => void;
}

const prefetchCache = new Map<string, PrefetchPromise>();
const MAX_CACHE_ENTRIES = 128;
let nextJobId = 1;
let activeWorkerCount = 0;

function makeCacheKey(sourcePath: string, options: transformPluginScript.Options): string {
    return path.resolve(sourcePath) + '\0' + JSON.stringify(options);
}

function sha256Utf8(text: string): string {
    return createHash('sha256').update(text, 'utf8').digest('hex');
}

function resolveWorkerScriptPath(): string {
    if (isStandaloneBundleModeEnabled()) return resolveStandaloneScriptPath(path.join(__dirname, 'plugin-babel-worker.js'));
    const local = path.join(__dirname, 'plugin-babel-worker.js');
    if (existsSync(local)) return local;
    const dist = path.resolve(process.cwd(), 'dist/core/assets/asset-handler/assets/utils/plugin-babel-worker.js');
    if (existsSync(dist)) return dist;
    throw new Error(`[plugin-babel-prefetch] worker script not found at ${local} or ${dist}`);
}

class TempBabelWorkerPool {
    private slots: WorkerSlot[] = [];
    private queue: PendingJob[] = [];
    private closed = false;

    constructor(size: number) {
        const scriptPath = resolveWorkerScriptPath();
        for (let i = 0; i < size; i++) {
            const worker = new Worker(resolveStandaloneScriptPath(scriptPath), {
                execArgv: [],
                env: {
                    ...process.env,
                    COCOS_PERF_PLUGIN_SYNC_BABEL: isPerfSwitchEnabled('pluginSyncBabel') ? '1' : '0',
                },
            });
            const slot: WorkerSlot = { worker, busy: false };
            worker.on('error', (err) => {
                console.warn('[plugin-babel-prefetch] worker error:', err?.message || String(err));
                this.handleSlotDeath(slot, err instanceof Error ? err : new Error(String(err)));
            });
            worker.on('exit', (code) => {
                if (!this.closed) {
                    this.handleSlotDeath(slot, new Error(`plugin-babel worker exited unexpectedly with code ${code}`));
                }
            });
            this.slots.push(slot);
            activeWorkerCount++;
        }
    }

    private handleSlotDeath(slot: WorkerSlot, error: Error): void {
        const idx = this.slots.indexOf(slot);
        if (idx < 0) return;
        this.slots.splice(idx, 1);
        activeWorkerCount = Math.max(0, activeWorkerCount - 1);
        slot.cleanupCurrent?.();
        const pending = slot.current;
        delete slot.current;
        slot.busy = false;
        if (pending) {
            pending.reject(error);
        }
        this.drain();
    }

    private runOnSlot(slot: WorkerSlot, job: PendingJob): void {
        slot.busy = true;
        slot.current = job;
        const cleanup = () => {
            slot.worker.off('message', onMsg);
            slot.cleanupCurrent = undefined;
        };
        const onMsg = (msg: { id: number; code?: string; error?: string }) => {
            if (!msg || msg.id !== job.id) return;
            cleanup();
            delete slot.current;
            slot.busy = false;
            if (typeof msg.code === 'string') {
                job.resolve(msg.code);
            } else {
                job.reject(new Error(msg.error || 'plugin babel worker returned error reply'));
            }
            this.drain();
        };
        slot.cleanupCurrent = cleanup;
        slot.worker.on('message', onMsg);
        try {
            slot.worker.postMessage({ id: job.id, code: job.code, options: job.options });
        } catch (err) {
            cleanup();
            delete slot.current;
            slot.busy = false;
            job.reject(err instanceof Error ? err : new Error(String(err)));
            this.drain();
        }
    }

    private drain(): void {
        if (this.closed) return;
        for (const slot of this.slots) {
            if (!slot.busy && this.queue.length > 0) {
                const next = this.queue.shift()!;
                this.runOnSlot(slot, next);
            }
        }
    }

    run(code: string, options: transformPluginScript.Options): Promise<string> {
        if (this.closed) return Promise.reject(new Error('plugin babel pool is closed'));
        return new Promise<string>((resolve, reject) => {
            this.queue.push({ id: nextJobId++, code, options, resolve, reject });
            this.drain();
        });
    }

    async close(): Promise<void> {
        if (this.closed) return;
        this.closed = true;
        const slots = this.slots.splice(0);
        activeWorkerCount = Math.max(0, activeWorkerCount - slots.length);
        for (const slot of slots) {
            slot.cleanupCurrent?.();
            const cur = slot.current;
            delete slot.current;
            slot.busy = false;
            if (cur) {
                cur.reject(new Error('plugin babel pool closed with in-flight job'));
            }
        }
        await Promise.all(slots.map(s => s.worker.terminate().catch(err => {
            console.warn('[plugin-babel-prefetch] worker terminate failed:', err);
        })));
    }
}

async function prefetchOne(file: string, options: transformPluginScript.Options, pool: TempBabelWorkerPool): Promise<PrefetchPayload | null> {
    try {
        const source = await fsPromises.readFile(file, 'utf8');
        const hash = sha256Utf8(source);
        const code = await pool.run(source, options);
        return { hash, code };
    } catch (error) {
        console.warn(`[plugin-babel-prefetch] worker pre-transform failed for ${file}, fallback to main thread:`, error instanceof Error ? (error.message || error) : String(error));
        return null;
    }
}

export function schedulePluginScriptPrefetches(files: readonly string[]): void {
    if (!isPerfSwitchEnabled('pluginBabelWorkerPrefetch') || files.length === 0) {
        return;
    }
    const candidates = files.filter(f => f.toLowerCase().endsWith('.js'));
    if (candidates.length === 0) {
        return;
    }

    void (async () => {
        interface FoundJob {
            file: string;
            key: string;
            options: transformPluginScript.Options;
        }
        const found: FoundJob[] = [];
        await Promise.all(candidates.map(async (file) => {
            try {
                const rawMeta = await fsPromises.readFile(file + '.meta', 'utf8');
                const parsed = JSON.parse(rawMeta) as { userData?: Record<string, unknown> };
                const ud = parsed && parsed.userData;
                if (!ud || ud.isPlugin !== true) return;
                const execScope = typeof ud.executionScope === 'string' ? ud.executionScope : 'enclosed';
                if (execScope === 'global') return;
                const options: transformPluginScript.Options = {
                    simulateGlobals: resolveSimulatedGlobals(ud.simulateGlobals),
                    hideCommonJs: typeof ud.experimentalHideCommonJs === 'boolean' ? ud.experimentalHideCommonJs : true,
                    hideAmd: typeof ud.experimentalHideAmd === 'boolean' ? ud.experimentalHideAmd : true,
                };
                const key = makeCacheKey(file, options);
                if (!prefetchCache.has(key)) {
                    found.push({ file, key, options });
                }
            } catch (error) {
                const code = (error as NodeJS.ErrnoException)?.code;
                if (code !== 'ENOENT') {
                    console.warn(`[plugin-babel-prefetch] skip prefetch for ${file} due to meta read/parse error, fallback to normal import:`, error instanceof Error ? error.message : String(error));
                }
            }
        }));

        if (found.length === 0) return;
        const pool = new TempBabelWorkerPool(Math.min(2, found.length));
        try {
            const promises: PrefetchPromise[] = [];
            for (const job of found) {
                if (prefetchCache.has(job.key)) continue;
                const p = prefetchOne(job.file, job.options, pool);
                promises.push(p);
                prefetchCache.set(job.key, p);
                while (prefetchCache.size > MAX_CACHE_ENTRIES) {
                    const oldest = prefetchCache.keys().next().value;
                    if (oldest === undefined) break;
                    prefetchCache.delete(oldest);
                }
            }
            await Promise.all(promises);
        } finally {
            await pool.close();
        }
    })().catch(err => {
        console.warn('[plugin-babel-prefetch] batch scheduling failed, normal main-thread import remains active:', err);
    });
}

export async function consumePluginScriptPrefetch(
    sourcePath: string,
    options: transformPluginScript.Options,
    code: string,
): Promise<{ code: string }> {
    if (!isPerfSwitchEnabled('pluginBabelWorkerPrefetch')) {
        return transformPluginScript(code, options);
    }
    const key = makeCacheKey(sourcePath, options);
    const entry = prefetchCache.get(key);
    if (entry) {
        prefetchCache.delete(key);
        try {
            const res = await entry;
            if (res && res.hash === sha256Utf8(code)) {
                return { code: res.code };
            }
        } catch (error) {
            console.warn(`[plugin-babel-prefetch] consume prefetched entry failed for ${sourcePath}, fallback to main thread:`, error);
        }
    }
    return transformPluginScript(code, options);
}

export function getPluginPrefetchActiveWorkerCountForTest(): number {
    return activeWorkerCount;
}
