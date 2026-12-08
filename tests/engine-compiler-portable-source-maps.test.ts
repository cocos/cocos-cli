import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { makeSourceMapsPortable } from '../packages/engine-compiler/src/core/portable-source-maps';

describe('engine compiler source maps', () => {
    let engine: string;

    beforeEach(() => {
        engine = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'engine-maps-')));
    });

    afterEach(() => {
        fs.rmSync(engine, { recursive: true, force: true });
    });

    function writeMap(relative: string, map: unknown): string {
        const file = path.join(engine, relative);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify(map));
        return file;
    }

    it('names nothing of the machine the engine was compiled on', async () => {
        const outDir = path.join(engine, 'bin', '.cache', 'dev-cli', 'web');
        const bundled = path.join(outDir, 'bundled', 'index.js');
        const file = writeMap('bin/.cache/dev-cli/web/bundled/index.js.map', {
            version: 3,
            file: bundled,
            sources: ['../../../../../cocos/core/index.ts', 'virtual:///cc', `${pathToFileURL(engine).href}/exports/base.ts`],
            sourcesContent: [
                'export const a = 1;',
                `export * from '${path.join(engine, 'exports', 'base.ts').replace(/\\/g, '/')}';\nexport * from '${path.join(engine, 'exports', 'gfx-webgl.ts')}';`,
                null,
            ],
            mappings: 'AAAA',
        });
        const cached = writeMap('bin/.cache/dev-cli/web/transform-cache/x.js.map', { version: 3, file: bundled, sources: [], mappings: '' });

        expect(await makeSourceMapsPortable(outDir, engine)).toBe(1);

        const text = fs.readFileSync(file, 'utf8');
        expect(text).not.toContain(engine);
        expect(text).not.toContain(engine.replace(/\\/g, '/'));
        const map = JSON.parse(text);
        expect(map.file).toBe('index.js');
        expect(map.sources).toEqual(['../../../../../cocos/core/index.ts', 'virtual:///cc', '../../../../../exports/base.ts']);
        expect(map.sourcesContent[1]).toContain(`export * from '../../../../../exports/base.ts';`);
        expect(map.sourcesContent[2]).toBeNull();
        expect(map.mappings).toBe('AAAA');
        // 编译缓存不分发，不动
        expect(fs.readFileSync(cached, 'utf8')).toContain(JSON.stringify(bundled));

        expect(await makeSourceMapsPortable(outDir, engine)).toBe(0);
    });

    it('does nothing when the output directory does not exist yet', async () => {
        expect(await makeSourceMapsPortable(path.join(engine, 'missing'), engine)).toBe(0);
    });
});
