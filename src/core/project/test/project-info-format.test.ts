import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import project from '..';
import * as Project from '../../../lib/project/project';
import { clearProjectFormatModeCache } from '../../tscene/format-registry';

describe('public project format', () => {
    const root = mkdtempSync(join(tmpdir(), 'project-info-format-'));

    afterAll(() => {
        clearProjectFormatModeCache(join(root, 'old'));
        clearProjectFormatModeCache(join(root, 'new'));
        rmSync(root, { recursive: true, force: true });
    });

    it('reads legacy and text projects in sequence without rewriting package metadata', async () => {
        for (const name of ['old', 'new']) {
            const dir = join(root, name);
            const pkg = join(dir, 'package.json');
            const isText = name === 'new';
            const bytes = Buffer.from(isText ? '{"name":"new","type":"2d"}\n' : '{ "name": "old", "version": "1", "custom": 1 }\r\n');
            mkdirSync(dir);
            writeFileSync(pkg, bytes);
            if (isText) {
                mkdirSync(join(dir, 'settings'));
                writeFileSync(join(dir, 'settings/cocos.config.json'), '{"sceneFormat":"text"}');
            }

            await project.open(dir);
            expect(project.pkgPath).toBe(pkg);
            expect(project.tmpDir).toBe(join(dir, 'temp'));
            expect(project.libraryDir).toBe(join(dir, 'library'));
            expect(await Project.getInfo()).toEqual({ ...JSON.parse(bytes.toString()), sceneFormat: isText ? 'text' : 'json' });
            expect(project.getInfo()).toEqual(JSON.parse(bytes.toString()));
            expect(await project.close()).toBe(true);
            expect(readFileSync(pkg)).toEqual(bytes);
            expect(readdirSync(dir).sort()).toEqual(isText ? ['package.json', 'settings'] : ['package.json']);
        }
    });

    it('reads live settings and still saves direct metadata edits on close', async () => {
        const dir = mkdtempSync(join(root, 'live-'));
        const pkg = join(dir, 'package.json');
        mkdirSync(join(dir, 'settings'));
        writeFileSync(pkg, '{"version":"1","creator":{"version":"old"}}');
        await project.open(dir);
        for (const sceneFormat of ['json', 'text', 'json']) {
            writeFileSync(join(dir, 'settings/cocos.config.json'), JSON.stringify({ sceneFormat }));
            expect((await Project.getInfo()).sceneFormat).toBe(sceneFormat);
        }
        project.getInfo().creator.version = 'edited';
        expect(await project.close()).toBe(true);
        expect(JSON.parse(readFileSync(pkg, 'utf8'))).toEqual({ version: '1', creator: { version: 'edited' } });
        clearProjectFormatModeCache(dir);
    });
});
