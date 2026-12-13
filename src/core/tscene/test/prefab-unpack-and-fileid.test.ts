import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DiagnosticCode } from '../codes';
import { convertAssets } from '../convert';
import { derivedChainedNodeFileId } from '../encode';
import { clearProjectFormatModeCache, resolveProjectFormatMode, resolveProjectMaxUnpackedFoldChainLength } from '../format-registry';
import {
    derivedUnpackedFileId,
    enumerateUnpackedChains,
    foldUnpackedChainLeft,
    MAX_UNPACKED_FOLD_CHAIN_LENGTH,
    normalizeMaxUnpackedFoldChainLength,
} from '../unpacked-id';
import { validate } from '../validation';
import { compilePrefab, decodeScene, UUID_A } from './prefab-test-helpers';

const ENGINE_PATH = resolve(__dirname, '../../../../packages/engine');
const SCENE_RUNTIME_DIR = resolve(__dirname, '../../../../dist/scene-runtime');

describe('Unpacked prefab IDs', () => {
    it('derivedUnpackedFileId matches Node SHA-256 golden vectors, separates domain, enumerates all fold orders, and stays Node-free in scene-runtime', () => {
        const refHash = (a: string, b: string) =>
            createHash('sha256')
                .update(`unpack\0${a}\0${b}`, 'utf8')
                .digest('base64')
                .slice(0, 22);

        const vectors: Array<[string, string]> = [
            ['instB', 'leaf01'],
            ['', ''],
            ['a'.repeat(64), 'b'.repeat(64)],
            ['prefix-' + 'x'.repeat(130), 'suffix-' + 'y'.repeat(130)],
            ['角色实例_🚀', '武器组件_🔥'],
            ['inst\0embedded', 'leaf'],
        ];
        for (const [instId, oldId] of vectors) {
            const actual = derivedUnpackedFileId(instId, oldId);
            expect(actual).toBe(refHash(instId, oldId));
            expect(actual).toHaveLength(22);
            expect(actual).toMatch(/^[A-Za-z0-9+/]{22}$/);
        }

        // Domain separation from derivedChainedNodeFileId
        expect(derivedUnpackedFileId('instB', 'leaf01')).not.toBe(derivedChainedNodeFileId('instB', 'leaf01'));

        // Adjacent-pair recursive reduction candidate counts & order coverage
        expect(enumerateUnpackedChains(['c0'])).toEqual([]);
        expect(enumerateUnpackedChains(['c0', 'c1'])).toEqual([
            [derivedUnpackedFileId('c0', 'c1')],
        ]);

        const len3 = enumerateUnpackedChains(['c0', 'c1', 'c2']);
        expect(len3).toHaveLength(5);
        const h01 = derivedUnpackedFileId('c0', 'c1');
        const h12 = derivedUnpackedFileId('c1', 'c2');
        const h01_2 = derivedUnpackedFileId(h01, 'c2');
        expect(len3).toContainEqual([h01, 'c2']); // partial top unpack
        expect(len3).toContainEqual(['c0', h12]); // intermediate-only unpack
        expect(len3).toContainEqual([h01_2]); // top-down full unpack
        expect(len3).toContainEqual([derivedUnpackedFileId('c0', h12)]); // bottom-up full unpack
        expect(len3).toContainEqual([h01, h01_2]); // removeNested=false cross-layer kept mount

        expect(MAX_UNPACKED_FOLD_CHAIN_LENGTH).toBe(8);
        // 7-level nested chain (length 8) folds via interval DP within budget and length 9 returns []
        const t0 = Date.now();
        const len8 = enumerateUnpackedChains(['c0', 'c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7']);
        expect(Date.now() - t0).toBeLessThan(250);
        expect(len8).toContainEqual([foldUnpackedChainLeft(['c0', 'c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7'])]);
        expect(enumerateUnpackedChains(['c0', 'c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8'])).toEqual([]);

        expect(foldUnpackedChainLeft(['c0', 'c1', 'c2'])).toBe(h01_2);

        // Browser runtime bundle must not import node:crypto or crypto
        const bundleFile = join(SCENE_RUNTIME_DIR, 'scene-services.bundle.js');
        if (existsSync(bundleFile)) {
            const bundleText = readFileSync(bundleFile, 'utf8');
            expect(bundleText).not.toMatch(/require\(["'](?:node:)?crypto["']\)|from ["'](?:node:)?crypto["']/);
        }
    });

    const chain = Array.from({ length: 9 }, (_, i) => `part${i}`);
    const folded = foldUnpackedChainLeft(chain);
    const prefabText = `format: tprefab

.:
  name: A

Leaf:
  id: ${folded}
`;
    const scene = `format: tscene

.:
  name: Main

Hero:
  instance: uuid://${UUID_A}

Hero/Leaf:
  id: [${chain.join(', ')}]
  position: [3, 4, 5]
`;

    it('resolves a nine-part override only when the decoder allows the longer chain', () => {
        const store = { [UUID_A]: compilePrefab(prefabText, UUID_A, 'A') };
        const original = decodeScene(scene, store);
        expect(original.ok).toBe(false);
        expect(original.diagnostics.map(d => d.code)).toContain(DiagnosticCode.OVERRIDE_TARGET_MISSING);

        const expanded = decodeScene(scene, store, { maxUnpackedFoldChainLength: 10 });
        expect(expanded.ok).toBe(true);
        expect(expanded.diagnostics).toContainEqual(expect.objectContaining({
            code: DiagnosticCode.OVERRIDE_TARGET_UNPACKED,
            message: expect.stringContaining(folded),
        }));
    });

    it('prunes long chains while retaining kept mounts and alternative fold orders', () => {
        const prefix = foldUnpackedChainLeft(chain.slice(0, -1));
        const right = chain.reduceRight((id, part) => derivedUnpackedFileId(part, id));
        const matches = enumerateUnpackedChains(chain, 10, (id, leaf) =>
            leaf ? id === folded || id === right : id === prefix);
        expect(matches).toHaveLength(3);
        expect(matches).toEqual(expect.arrayContaining([[folded], [right], [prefix, folded]]));
        expect(enumerateUnpackedChains(Array(17).fill('id'), 1000)).toEqual([]);
    });

    it('uses the project limit during validation and conversion to JSON', () => {
        const projectPath = mkdtempSync(join(tmpdir(), 'cocos-unpack-project-'));
        const target = 'assets/Main.tscene';
        const project = { projectPath, enginePath: ENGINE_PATH };
        try {
            mkdirSync(join(projectPath, 'settings'));
            mkdirSync(join(projectPath, 'assets'));
            writeFileSync(join(projectPath, 'settings/cocos.config.json'), JSON.stringify({
                sceneFormat: 'text', tscene: { maxUnpackedFoldChainLength: 10 },
            }));
            writeFileSync(join(projectPath, 'assets/A.tprefab'), prefabText);
            writeFileSync(join(projectPath, 'assets/A.tprefab.meta'), JSON.stringify({ uuid: UUID_A, importer: 'prefab' }));
            writeFileSync(join(projectPath, target), scene);
            const result = validate({ ...project, files: [target] });
            if (result.status === 'error') throw new Error(result.message);
            expect(result.files[0].diagnostics.map(d => d.code)).toContain(DiagnosticCode.OVERRIDE_TARGET_UNPACKED);
            const exported = convertAssets(project, { target, to: 'json' });
            expect(exported.diagnostics.map(d => d.code)).toContain(DiagnosticCode.OVERRIDE_TARGET_UNPACKED);
            expect(JSON.parse(exported.text!)).toEqual(expect.any(Array));
        } finally {
            clearProjectFormatModeCache(projectPath);
            rmSync(projectPath, { recursive: true, force: true });
        }
    });

    it('accepts integers from 2 through 16 and defaults invalid limits to 8', () => {
        for (const value of [undefined, null, '10', NaN, Infinity, 1, -1, 3.5]) {
            expect(normalizeMaxUnpackedFoldChainLength(value)).toBe(8);
        }
        expect(normalizeMaxUnpackedFoldChainLength(2)).toBe(2);
        expect(normalizeMaxUnpackedFoldChainLength(16)).toBe(16);
        expect(normalizeMaxUnpackedFoldChainLength(1000)).toBe(16);
    });

    it('reads only the project tscene limit and preserves the JSON format default', () => {
        const projectPath = mkdtempSync(join(tmpdir(), 'cocos-unpack-limit-'));
        const config = join(projectPath, 'settings', 'cocos.config.json');
        try {
            expect(resolveProjectMaxUnpackedFoldChainLength(projectPath)).toBe(8);
            mkdirSync(join(projectPath, 'settings'));
            writeFileSync(config, '{ invalid');
            expect(resolveProjectMaxUnpackedFoldChainLength(projectPath)).toBe(8);
            for (const [value, expected] of [[undefined, 8], ['10', 8], [10, 10], [1000, 16]] as const) {
                writeFileSync(config, JSON.stringify({ tscene: { maxUnpackedFoldChainLength: value } }));
                expect(resolveProjectFormatMode(projectPath)).toBe('json');
                expect(resolveProjectMaxUnpackedFoldChainLength(projectPath)).toBe(expected);
            }
        } finally {
            clearProjectFormatModeCache(projectPath);
            rmSync(projectPath, { recursive: true, force: true });
        }
    });
});
