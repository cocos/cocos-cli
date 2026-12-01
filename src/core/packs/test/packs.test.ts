import { existsSync } from 'fs';
import { join } from 'path';
import catalog from '../packs.json';
import { importPackModule, loadPack, packEngineParts, packNames, requirePackModule, resolvePackOrder } from '../index';

const SRC = join(__dirname, '../../..');

describe('pack catalog', () => {
    it('orders packs so that dependencies come first', () => {
        expect(resolvePackOrder(['asset-pipeline'])).toEqual(['kernel', 'backend', 'engine', 'scripting', 'asset-pipeline']);
        // 预览用 web-desktop 的平台定义和构建器的共用层生成 settings，不需要产出文件的那一层
        expect(resolvePackOrder(['scene'])).toEqual([
            'kernel', 'backend', 'engine', 'scripting', 'asset-pipeline',
            'build-core', 'platform-web-desktop', 'preview', 'scene',
        ]);
        // 构建 web-desktop 才需要构建执行层和这个平台的钩子
        expect(resolvePackOrder(['builder-web-desktop'])).toEqual([
            'kernel', 'backend', 'engine', 'scripting', 'asset-pipeline',
            'build-core', 'builder-common', 'builder-web-common', 'platform-web-desktop', 'builder-web-desktop',
        ]);
        // 没有依赖关系的包保持调用方给的先后
        expect(resolvePackOrder(['mcp', 'simulator'])).toEqual(['kernel', 'backend', 'mcp', 'engine', 'simulator']);
        expect(resolvePackOrder(['simulator', 'mcp'])).toEqual(['kernel', 'backend', 'engine', 'simulator', 'mcp']);
    });

    it('keeps the build executor and platform builders out of what preview and scene depend on', () => {
        for (const name of ['preview', 'scene', 'asset-pipeline', 'simulator', 'mcp']) {
            const builders = resolvePackOrder([name]).filter(pack => pack.startsWith('builder-'));
            expect({ name, builders }).toEqual({ name, builders: [] });
        }
    });

    it('lists the engine parts a set of packs reads, including those of the packs they depend on', () => {
        expect(packEngineParts(['kernel', 'backend', 'mcp'])).toEqual([]);
        expect(packEngineParts(['asset-pipeline'])).toEqual(['core']);
        expect(packEngineParts(['builder-android'])).toEqual(['core']);
        // 只有预览和依赖预览的场景要浏览器用的那份编辑器引擎
        expect(packEngineParts(['preview'])).toEqual(['core', 'browser-engine']);
        expect(packEngineParts(['scene', 'simulator'])).toEqual(['core', 'browser-engine']);
        expect(() => packEngineParts(['missing'])).toThrow('Unknown pack "missing"');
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
