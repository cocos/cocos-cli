import { existsSync } from 'fs';
import { join } from 'path';
import catalog from '../packs.json';
import { importPackModule, loadPack, packNames, requirePackModule, resolvePackOrder } from '../index';

const SRC = join(__dirname, '../../..');

describe('pack catalog', () => {
    it('orders packs so that dependencies come first', () => {
        expect(resolvePackOrder(['asset-pipeline'])).toEqual(['kernel', 'backend', 'engine', 'scripting', 'asset-pipeline']);
        // 构建排在场景前面，是调用方给的先后，两者之间没有依赖
        expect(resolvePackOrder(['builder-common', 'scene'])).toEqual([
            'kernel', 'backend', 'engine', 'scripting', 'asset-pipeline', 'builder-common', 'preview', 'scene',
        ]);
        expect(resolvePackOrder(['scene', 'builder-common']).slice(-3)).toEqual(['preview', 'scene', 'builder-common']);
    });

    it('lists every pack after the packs it depends on', () => {
        const names = packNames();
        expect([...names].sort()).toEqual(Object.keys(catalog.packs).sort());
        for (const [name, pack] of Object.entries(catalog.packs)) {
            for (const dependency of pack.deps) {
                expect(names.indexOf(dependency)).toBeLessThan(names.indexOf(name));
            }
        }
    });

    it('rejects packs that are not in the catalog', async () => {
        expect(() => resolvePackOrder(['missing'])).toThrow('Unknown pack "missing"');
        await expect(loadPack('missing')).rejects.toThrow('Unknown pack "missing"');
        await expect(importPackModule('missing', 'core/packs/index')).rejects.toThrow('Unknown pack "missing"');
    });

    it('points every entry at a module that exists', () => {
        const entries = Object.values(catalog.packs).flatMap(pack => 'entry' in pack ? [pack.entry] : []);
        expect(entries.length).toBeGreaterThan(0);
        for (const entry of entries) {
            expect(existsSync(join(SRC, `${entry}.ts`))).toBe(true);
        }
    });

    it('loads modules by pack name from the same root as static imports', async () => {
        expect(await importPackModule('kernel', 'core/packs/index')).toBe(requirePackModule('kernel', 'core/packs/index'));
        expect(requirePackModule<typeof import('../index')>('kernel', 'core/packs/index').resolvePackOrder).toBe(resolvePackOrder);
        expect(await loadPack('kernel')).toBeUndefined();
    });

    it('loads the entry of a pack without starting it', async () => {
        const pack = await loadPack('asset-pipeline');
        expect(typeof pack?.start).toBe('function');
        expect(typeof pack?.stop).toBe('function');
    });
});
