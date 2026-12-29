import fs from 'fs';
import os from 'os';
import path from 'path';
import { createFbxConverter, getFbxWasmStats } from '../asset-handler/assets/utils/fbx-converter';
import { refreshPerfSwitchCache } from '../../base/perf-switches';

const CONVERTER_KEY = 'COCOS_PERF_FBX_WASM_CONVERTER';
const WORKERS_KEY = 'COCOS_PERF_FBX_WASM_WORKERS';

const MINIMAL_ASCII_FBX = `; FBX 7.4.0 project file
FBXHeaderExtension:  {
	FBXHeaderVersion: 1003
	FBXVersion: 7400
}
GlobalSettings:  {
	Properties70:  {
		P: "UpAxis", "int", "Integer", "",1
		P: "UpAxisSign", "int", "Integer", "",1
		P: "FrontAxis", "int", "Integer", "",2
		P: "FrontAxisSign", "int", "Integer", "",1
		P: "CoordAxis", "int", "Integer", "",0
		P: "CoordAxisSign", "int", "Integer", "",1
		P: "UnitScaleFactor", "double", "Number", "",1.0
		P: "TimeMode", "enum", "", "",6
	}
}
Objects:  {
	Model: 1000001, "Model::TestNode", "Null" {
		Properties70:  {
			P: "Lcl Translation", "Lcl Translation", "", "A",0.0,0.0,0.0
		}
	}
}
Connections:  {
	C: "OO",1000001,0
}
`;

describe('fbxWasmConverter switch governance and routing', () => {
    let tmpRoot = '';

    beforeAll(() => {
        tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fbx-wasm-switch-test-'));
    });

    afterAll(() => {
        if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    afterEach(() => {
        delete process.env[CONVERTER_KEY];
        delete process.env[WORKERS_KEY];
        refreshPerfSwitchCache();
    });

    it('defaults to enabled when env unset and honors explicit 1/true and 0/false/off/no values', () => {
        const saved = process.env[CONVERTER_KEY];
        try {
            delete process.env[CONVERTER_KEY];
            refreshPerfSwitchCache();
            expect(require('../../base/perf-switches').isPerfSwitchEnabled('fbxWasmConverter')).toBe(true);

            for (const onVal of ['1', 'true', 'TRUE']) {
                process.env[CONVERTER_KEY] = onVal;
                refreshPerfSwitchCache();
                expect(require('../../base/perf-switches').isPerfSwitchEnabled('fbxWasmConverter')).toBe(true);
            }
            for (const offVal of ['0', 'false', 'off', 'no']) {
                process.env[CONVERTER_KEY] = offVal;
                refreshPerfSwitchCache();
                expect(require('../../base/perf-switches').isPerfSwitchEnabled('fbxWasmConverter')).toBe(false);
            }
        } finally {
            if (saved !== undefined) process.env[CONVERTER_KEY] = saved;
            else delete process.env[CONVERTER_KEY];
            refreshPerfSwitchCache();
        }
    });

    it('runs the WASM converter by default and honors explicit 0 to use the native converter', async () => {
        const fbxFile = path.join(tmpRoot, 'minimal.fbx');
        fs.writeFileSync(fbxFile, MINIMAL_ASCII_FBX, 'utf8');

        const savedConv = process.env[CONVERTER_KEY];
        const savedWorkers = process.env[WORKERS_KEY];
        try {
            // 1) Default (env unset): WASM converter path with animationBakeRate forwarded, no worker threads.
            delete process.env[CONVERTER_KEY];
            process.env[WORKERS_KEY] = '0';
            refreshPerfSwitchCache();
            const wasmDir = path.join(tmpRoot, 'wasm-out');
            const beforeWasm = getFbxWasmStats();
            const wasmConverter = createFbxConverter({ unitConversion: 'geometry-level', animationBakeRate: 30 });
            const okWasm = await wasmConverter.convert({ source: fbxFile } as unknown as Parameters<typeof wasmConverter.convert>[0], wasmDir);
            expect(okWasm).toBe(true);
            const outGltf = JSON.parse(fs.readFileSync(path.join(wasmDir, 'out.gltf'), 'utf8'));
            expect(Array.isArray(outGltf.nodes)).toBe(true);
            expect(outGltf.nodes.map((n: { name?: string }) => n.name)).toContain('TestNode');
            const afterWasm = getFbxWasmStats();
            expect(afterWasm.wasmRuns - beforeWasm.wasmRuns).toBe(1);
            expect(afterWasm.wasmOk - beforeWasm.wasmOk).toBe(1);
            expect(afterWasm.wasmFallback - beforeWasm.wasmFallback).toBe(0);

            // 2) Explicit =0: native binary path, no WASM invocation.
            process.env[CONVERTER_KEY] = '0';
            refreshPerfSwitchCache();
            const nativeDir = path.join(tmpRoot, 'native-out');
            const beforeNative = getFbxWasmStats();
            const nativeConverter = createFbxConverter({ unitConversion: 'geometry-level' });
            const okNative = await nativeConverter.convert({ source: fbxFile } as unknown as Parameters<typeof nativeConverter.convert>[0], nativeDir);
            // Minimal ASCII FBX is rejected by the native Windows binary (exit code 1 => false), so only verify routing here.
            if (okNative) expect(fs.existsSync(path.join(nativeDir, 'out.gltf'))).toBe(true);
            const afterNative = getFbxWasmStats();
            expect(afterNative.wasmRuns - beforeNative.wasmRuns).toBe(0);
        } finally {
            if (savedConv !== undefined) process.env[CONVERTER_KEY] = savedConv;
            else delete process.env[CONVERTER_KEY];
            if (savedWorkers !== undefined) process.env[WORKERS_KEY] = savedWorkers;
            else delete process.env[WORKERS_KEY];
            refreshPerfSwitchCache();
        }
    });
});
