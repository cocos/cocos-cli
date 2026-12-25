import { mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { basename, join } from 'path';
import { md5CacheHandler } from '../worker/builder/tasks/postprocess-task/md5-cache-handler';

describe('MD5 cache path replacement', () => {
    let root: string;

    beforeEach(async () => {
        root = await mkdtemp(join(tmpdir(), 'cocos-cli-md5-'));
    });

    afterEach(async () => {
        await rm(root, { recursive: true, force: true });
    });

    async function build(fileName: string, code: string) {
        const ral = join(root, 'ral.js');
        const consumer = join(root, fileName);
        await writeFile(ral, 'window.ral = {};');
        await writeFile(consumer, code);
        const handler = new md5CacheHandler(root, {
            includes: ['*.js'],
            excludes: [],
            replaceOnly: ['index.html'],
            handleTemplateMd5Link: false,
        });
        await handler.run();
        const hashedName = basename(handler.hashedPathMap[ral]);
        expect(hashedName).toMatch(/^ral\.[a-f0-9]+\.js$/);
        const output = await readFile(handler.hashedPathMap[consumer] ?? consumer, 'utf8');
        return { output, hashedName };
    }

    it('preserves the runtime adapter property when a matching script exists', async () => {
        const code = `window['ral'] = window['ral'] || {}; window['ral']['getSystemInfoSync']();`;
        const { output } = await build('web-adapter.js', code);
        expect(output).toBe(code);
    });

    it('updates require and array paths without changing the same string in a property access', async () => {
        const { output, hashedName } = await build('game.js', `require('ral'); const paths = ['ral']; window['ral'].getSystemInfoSync();`);
        expect(output).toBe(`require('${hashedName}'); const paths = ['${hashedName}']; window['ral'].getSystemInfoSync();`);
    });

    it('preserves properties in inline scripts while updating HTML and script paths', async () => {
        const { output, hashedName } = await build('index.html',
            '<script src="ral.js"></script><script>require("ral"); window[ "ral" ].getSystemInfoSync();</script>');
        expect(output).toBe(`<script src="${hashedName}"></script><script>require("${hashedName}"); window[ "ral" ].getSystemInfoSync();</script>`);
    });
});
