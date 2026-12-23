import fs from 'fs';
import os from 'os';
import path from 'path';
import { FbxWasmWorkerPool } from '../asset-handler/assets/utils/fbx-wasm-pool';
import { refreshPerfSwitchCache } from '../../base/perf-switches';

const MOCK_CONVERTER = `
const fs = require('fs');
const path = require('path');
exports.convertFbxWithWasm = function(options) {
    if (String(options.source).endsWith('/fail.fbx')) {
        throw new Error('mock conversion failure for ' + options.source);
    }
    // Block this worker thread deterministically to prove cross-worker parallelism.
    const sab = new SharedArrayBuffer(4);
    Atomics.wait(new Int32Array(sab), 0, 0, 250);
    fs.mkdirSync(options.outputDir, { recursive: true });
    const payload = JSON.stringify({ source: path.basename(options.source), unit: options.unitConversion || 'geometry-level' });
    fs.writeFileSync(path.join(options.outputDir, 'out.gltf'), payload);
    fs.writeFileSync(path.join(options.outputDir, 'out.bin'), Buffer.from(options.source, 'utf8'));
    return true;
};
`;

describe('FbxWasmWorkerPool', () => {
    it('worker offload switch defaults to true (opt-out via 0) when env unset', () => {
        const key = 'COCOS_PERF_FBX_WASM_WORKERS';
        const saved = process.env[key];
        try {
            delete process.env[key];
            let val = false;
            jest.isolateModules(() => {
                const ps = require('../../base/perf-switches');
                ps.refreshPerfSwitchCache();
                val = ps.isPerfSwitchEnabled('fbxWasmWorkers');
            });
            expect(val).toBe(true);
        } finally {
            if (saved !== undefined) process.env[key] = saved;
            else delete process.env[key];
            refreshPerfSwitchCache();
        }
    });

    let tmpDir: string;
    let mockModulePath: string;
    let pools: FbxWasmWorkerPool[];

    beforeAll(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fbx-wasm-pool-test-'));
        mockModulePath = path.join(tmpDir, 'mock-fbx-wasm.js');
        fs.writeFileSync(mockModulePath, MOCK_CONVERTER);
    });

    beforeEach(() => {
        pools = [];
    });

    afterEach(async () => {
        for (const p of pools) {
            await p.close();
        }
    });

    afterAll(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('executes jobs on worker threads in parallel and writes byte-identical outputs to direct calls', async () => {
        const pool = new FbxWasmWorkerPool(mockModulePath, 4);
        pools.push(pool);
        const N = 4;
        const t0 = Date.now();
        const runs = Array.from({ length: N }, (_, i) => {
            const outputDir = path.join(tmpDir, `worker-out-${i}`);
            return pool.run({
                source: `/fake/asset-${i}.fbx`,
                outputDir,
                unitConversion: 'geometry-level',
                preferLocalTimeSpan: true,
            }).then(ok => ({ ok, outputDir, i }));
        });
        const results = await Promise.all(runs);
        const elapsed = Date.now() - t0;

        // 4 x 250ms serial would take >=1000ms; parallel on 4 workers should finish well under 800ms.
        expect(elapsed).toBeLessThan(800);
        const directMod = require(mockModulePath) as { convertFbxWithWasm(o: { source: string; outputDir: string; unitConversion: string }): boolean };
        for (const r of results) {
            expect(r.ok).toBe(true);
            const directDir = path.join(tmpDir, `direct-out-${r.i}`);
            directMod.convertFbxWithWasm({ source: `/fake/asset-${r.i}.fbx`, outputDir: directDir, unitConversion: 'geometry-level' });
            expect(fs.readFileSync(path.join(r.outputDir, 'out.gltf'))).toEqual(fs.readFileSync(path.join(directDir, 'out.gltf')));
            expect(fs.readFileSync(path.join(r.outputDir, 'out.bin'))).toEqual(fs.readFileSync(path.join(directDir, 'out.bin')));
        }
    }, 30000);

    it('rejects failed job with error and keeps pool usable for subsequent jobs', async () => {
        const pool = new FbxWasmWorkerPool(mockModulePath, 2);
        pools.push(pool);
        await expect(pool.run({ source: '/fake/fail.fbx', outputDir: path.join(tmpDir, 'fail-out') })).rejects.toThrow(/mock conversion failure/);
        const ok = await pool.run({ source: '/fake/after-fail.fbx', outputDir: path.join(tmpDir, 'after-fail-out') });
        expect(ok).toBe(true);
        expect(fs.existsSync(path.join(tmpDir, 'after-fail-out', 'out.gltf'))).toBe(true);
    }, 30000);

    it('rejects new runs after close without spawning workers again', async () => {
        const pool = new FbxWasmWorkerPool(mockModulePath, 2);
        await pool.close();
        await expect(pool.run({ source: '/fake/closed.fbx', outputDir: path.join(tmpDir, 'closed-out') })).rejects.toThrow(/pool is closed/);
    });
});
