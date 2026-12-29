import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { verifyFbxWasm } from '../asset-handler/assets/utils/fbx-wasm-integrity';

describe('FBX converter compatibility', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fbx-integrity-'));
    const entry = join(dir, 'index.cjs');
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    it('rejects a stale wrapper before it can execute', () => {
        writeFileSync(entry, 'throw new Error("must not execute");');
        expect(() => verifyFbxWasm(entry)).toThrow('Incompatible FBX WASM wrapper');
    });

    const sibling = resolve(__dirname, '../../../../../fbx-gltf-conv-wasm/index.cjs');
    (existsSync(sibling) ? it : it.skip)('accepts the paired crate and rejects a mismatched binary', () => {
        verifyFbxWasm(sibling);
        writeFileSync(entry, readFileSync(sibling, 'utf8').replace(/\r?\n/g, '\r\n'));
        mkdirSync(join(dir, 'dist'));
        writeFileSync(join(dir, 'dist/fbx-gltf-conv-wasm.wasm'), Buffer.from('old'));
        expect(() => verifyFbxWasm(entry)).toThrow('Incompatible FBX WASM binary');
    });
});
