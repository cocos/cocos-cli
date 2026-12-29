import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fbxConversionCache } from '../asset-handler/assets/utils/fbx-conversion-cache';

describe('FBX geometry conversion cache', () => {
    const saved = {
        COCOS_PERF_CAS_DIR: process.env.COCOS_PERF_CAS_DIR,
        COCOS_PERF_CAS_FBX: process.env.COCOS_PERF_CAS_FBX,
    };
    let root: string;
    let entry: string;
    let wasm: string;
    function workspace(name: string, filename = 'example.fbx') {
        const source = join(root, name, filename);
        const outputDir = join(root, name, 'output');
        mkdirSync(outputDir, { recursive: true });
        writeFileSync(source, 'same-source');
        return {
            source, outputDir, unitConversion: 'geometry-level' as const,
            preferLocalTimeSpan: true, animationBakeRate: 0, matchMeshNames: true,
        };
    }
    function produce(outputDir: string, extra: object = {}) {
        const gltf = {
            asset: { version: '2.0', generator: 'FBX-glTF-conv' },
            meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
            buffers: [{ byteLength: 4, uri: 'out.bin' }],
            ...extra,
        };
        writeFileSync(join(outputDir, 'out.gltf'), JSON.stringify(gltf));
        writeFileSync(join(outputDir, 'out.bin'), Buffer.from([0, 1, 2, 3]));
        writeFileSync(join(outputDir, 'log.json'), '[]');
    }
    function seed() {
        const options = workspace('original');
        const item = fbxConversionCache(entry, options)!;
        expect(item.restore()).toBe(false);
        produce(options.outputDir);
        item.publish();
        return options;
    }
    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'fbx-cas-'));
        process.env.COCOS_PERF_CAS_DIR = join(root, 'cache');
        process.env.COCOS_PERF_CAS_FBX = '1';
        entry = join(root, 'index.cjs');
        wasm = join(root, 'dist', 'fbx-gltf-conv-wasm.wasm');
        mkdirSync(join(root, 'dist'));
        writeFileSync(entry, 'wrapper');
        writeFileSync(wasm, 'tool');
    });
    afterEach(() => {
        for (const [key, value] of Object.entries(saved)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        rmSync(root, { recursive: true, force: true });
    });

    it('restores identical output into a different project without modifying the original', () => {
        const original = seed();
        const other = workspace('second');
        expect(fbxConversionCache(entry, other)?.restore()).toBe(true);
        for (const name of ['out.gltf', 'out.bin', 'log.json']) {
            expect(readFileSync(join(other.outputDir, name))).toEqual(readFileSync(join(original.outputDir, name)));
        }
        expect(fbxConversionCache(entry, other)).toBeUndefined();
    });

    it('invalidates on filename, flags, input content, binary or wrapper changes', () => {
        seed();
        const next = workspace('next');
        expect(fbxConversionCache(entry, workspace('renamed', 'different.fbx'))?.restore()).toBe(false);
        expect(fbxConversionCache(entry, { ...next, matchMeshNames: false })?.restore()).toBe(false);
        expect(fbxConversionCache(entry, { ...next, animationBakeRate: 30 })?.restore()).toBe(false);
        for (const file of [next.source, wasm, entry]) {
            const prev = readFileSync(file);
            writeFileSync(file, 'changed');
            expect(fbxConversionCache(entry, next)?.restore()).toBe(false);
            writeFileSync(file, prev);
        }
        expect(fbxConversionCache(entry, next)?.restore()).toBe(true);
    });

    it.each(['images', 'absolute', 'sidecar', 'missing', 'changed', 'length', 'log'])('bypasses %s', mode => {
        const current = workspace('source');
        const item = fbxConversionCache(entry, current)!;
        const { outputDir } = current;
        produce(outputDir, mode === 'images' ? { images: [{ uri: 'a.png' }] }
            : mode === 'absolute' ? { extras: { resource: '/tmp/file' } } : {});
        if (mode === 'sidecar') writeFileSync(join(outputDir, 'extra.bin'), 'data');
        if (mode === 'missing') rmSync(join(outputDir, 'out.bin'));
        if (mode === 'changed') writeFileSync(current.source, 'different');
        if (mode === 'length') writeFileSync(join(outputDir, 'out.bin'), 'truncated');
        if (mode === 'log') writeFileSync(join(outputDir, 'log.json'), '[{}]');
        item.publish();
        expect(fbxConversionCache(entry, workspace('next'))?.restore()).toBe(false);
    });

    it('cleans a partial restore on collision and permits ordinary conversion', () => {
        seed();
        const next = workspace('next');
        const hit = fbxConversionCache(entry, next)!;
        const existing = join(next.outputDir, 'out.bin');
        writeFileSync(existing, 'other');
        expect(hit.restore()).toBe(false);
        expect(readdirSync(next.outputDir)).toEqual(['out.bin']);
        expect(readFileSync(existing, 'utf8')).toBe('other');
        produce(next.outputDir);
        expect(readdirSync(next.outputDir)).toHaveLength(3);
    });

    it.each(['valid', 'unknown', 'path', 'node', 'external', 'extra', 'image'])('animation-only schema: %s', mode => {
        const options = workspace('source');
        const item = fbxConversionCache(entry, options)!;
        const rootName = 'rig:root';
        const doc = {
            asset: { version: '2.0', generator: 'FBX-glTF-conv', copyright: 'Copyright (c) 2018-2020 Chukong Technologies Inc.' },
            extras: { 'FBX-glTF-conv': { animationFrameRate: 30 } },
            buffers: [{ byteLength: 16, uri: mode === 'external' ? 'other.bin' : 'out.bin' }],
            bufferViews: [{ buffer: 0, byteLength: 4, byteOffset: 0 }, { buffer: 0, byteLength: 12, byteOffset: 4 }],
            scenes: [{ nodes: [0] }],
            nodes: [{ name: rootName, translation: [0, 1, 2], ...(mode === 'unknown' ? { userData: 1 } : {}) }],
            accessors: [
                { bufferView: 0, componentType: 5126, count: 1, type: 'SCALAR', name: 'rig:root/translation/Input' },
                { bufferView: 1, componentType: 5126, count: 1, type: 'VEC3',
                    name: mode === 'path' ? '/tmp/translation/Output' : mode === 'node' ? 'other/translation/Output' : 'rig:root/translation/Output' },
            ],
            animations: [{ name: 'Take 001', channels: [{ sampler: 0, target: { node: 0, path: 'translation' } }],
                samplers: [{ input: 0, output: 1, ...(mode === 'extra' ? { other: '/' } : {}) }] }],
            ...(mode === 'image' ? { images: [{ uri: 'face.png' }] } : {}),
        };
        const raw = JSON.stringify(doc).replace('[0,1,2]', '[-0,1,2]');
        writeFileSync(join(options.outputDir, 'out.gltf'), raw);
        writeFileSync(join(options.outputDir, 'out.bin'), Buffer.alloc(16));
        writeFileSync(join(options.outputDir, 'log.json'), '[]');
        item.publish();
        const other = workspace('other');
        expect(fbxConversionCache(entry, other)?.restore()).toBe(mode === 'valid');
        if (mode === 'valid') {
            expect(raw).toContain('[-0,1,2]');
            expect(readFileSync(join(other.outputDir, 'out.gltf'), 'utf8')).toBe(raw);
        } else {
            expect(readdirSync(other.outputDir)).toHaveLength(0);
        }
    });

    it('requires both switches, a verified entry supplied by the caller and readable inputs', () => {
        const opts = workspace('options');
        expect(fbxConversionCache(null, opts)).toBeUndefined();
        expect(fbxConversionCache(entry, { ...opts, source: 'missing-file-root.fbx' })).toBeUndefined();
        delete process.env.COCOS_PERF_CAS_FBX;
        expect(fbxConversionCache(entry, opts)).toBeUndefined();
        process.env.COCOS_PERF_CAS_FBX = '1';
        delete process.env.COCOS_PERF_CAS_DIR;
        expect(fbxConversionCache(entry, opts)).toBeUndefined();
    });
});
