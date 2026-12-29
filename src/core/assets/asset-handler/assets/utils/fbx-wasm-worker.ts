import { parentPort, workerData } from 'node:worker_threads';

export interface FbxWasmWorkerOptions {
    source: string;
    outputDir: string;
    preferLocalTimeSpan?: boolean;
    unitConversion?: 'geometry-level' | 'hierarchy-level' | 'disabled';
    noFlipV?: boolean;
}

interface FbxWasmWorkerJob {
    profile?: boolean;
    id: number;
    options: FbxWasmWorkerOptions;
}

interface FbxWasmConverterModule {
    convertFbxWithWasm(options: FbxWasmWorkerOptions): boolean;
}

function loadConverter(modulePath: string): FbxWasmConverterModule {
    const resolved = require.resolve(modulePath);
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const mod = require(resolved) as FbxWasmConverterModule;
    if (!mod || typeof mod.convertFbxWithWasm !== 'function') {
        throw new Error(`[fbx-wasm-worker] invalid converter module at ${modulePath}`);
    }
    return mod;
}

function main(): void {
    if (!parentPort) {
        throw new Error('[fbx-wasm-worker] must be started as a worker thread');
    }
    const modulePath = (workerData as { modulePath?: string })?.modulePath || process.env.COCOS_FBX_WASM_MODULE_PATH || '';
    let converter: FbxWasmConverterModule | null = null;
    const port = parentPort;

    port.on('message', (job: FbxWasmWorkerJob) => {
        try {
            if (!converter) {
                converter = loadConverter(modulePath);
            }
            const cpu = (process as NodeJS.Process & { threadCpuUsage?: (start?: NodeJS.CpuUsage) => NodeJS.CpuUsage }).threadCpuUsage;
            const before = job.profile ? cpu?.() : undefined;
            const start = job.profile ? performance.now() : 0;
            const ok = converter.convertFbxWithWasm(job.options);
            if (job.profile) {
                const workerMs = performance.now() - start;
                const usage = before && cpu?.(before);
                port.postMessage({ id: job.id, ok: Boolean(ok), workerMs,
                    cpuUs: usage ? usage.user + usage.system : undefined, error: ok ? undefined : 'WASM converter returned falsy result' });
                return;
            }
            port.postMessage({ id: job.id, ok: Boolean(ok), error: ok ? undefined : 'WASM converter returned falsy result' });
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            port.postMessage({ id: job.id, ok: false, error: message });
        }
    });
}

main();
