import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { TestGlobalEnv } from '../../../tests/global-env';
import * as Assets from '../../../lib/assets/assets';
import { EditorProxy } from '../../scene/main-process/proxy/editor-proxy';
import { tsceneToSceneJson } from '../../tscene/decode';
import { getFileSystemProvider, setFileSystemProvider, createDirectoryPath, copyPath, writePath } from '../manager/filesystem';

function text(kind: 'scene' | 'prefab', marker: string) {
    return `format: t${kind}\n\n.:\n  name: Root\n\n${marker}:\n  position: [1, 2, 3]\n`;
}

const normPath = (file: string) => (process.platform === 'win32' ? file.toLowerCase() : file);

describe('asset creation in a temporary project', () => {
    const original = { ...TestGlobalEnv };
    const project = realpathSync.native(mkdtempSync(join(tmpdir(), 'cocos-create-target-')));
    const assets = join(project, 'assets');
    const settings = join(project, 'settings/cocos.config.json');
    const config = JSON.parse(readFileSync(join(original.projectRoot, 'settings/cocos.config.json'), 'utf8'));
    const setMode = (sceneFormat: string) => writeFileSync(settings, JSON.stringify({ ...config, sceneFormat }));
    const url = 'db://assets';

    beforeAll(async () => {
        mkdirSync(assets);
        mkdirSync(dirname(settings));
        copyFileSync(join(original.projectRoot, 'package.json'), join(project, 'package.json'));
        setMode('text');
        Object.assign(TestGlobalEnv, { projectRoot: project, libraryPath: join(project, 'library'), testRoot: join(assets, '__test__') });
        const { globalSetup } = await import('../../test/global-setup');
        const server = await import('../../../server');
        const { getAvailablePort } = await import('../../../server/utils');
        const port = await getAvailablePort(19887);
        const startServer = server.startServer;
        const start = jest.spyOn(server, 'startServer').mockImplementationOnce(() => startServer(port, '127.0.0.1'));
        try {
            await globalSetup();
            await (await import('../../scene')).loadSceneI18n();
        } finally {
            start.mockRestore();
        }
    }, 180000);

    afterAll(async () => {
        try {
            await (await import('../../project-manager')).projectManager.close();
        } finally {
            Object.assign(TestGlobalEnv, original);
            rmSync(project, { recursive: true, force: true, maxRetries: 3 });
        }
    });

    it('admits exactly one concurrent creator and preserves its exact bytes, including case aliases', async () => {
        const contents = [text('scene', 'First'), text('scene', 'Second')];
        const probe = join(project, 'case-probe');
        writeFileSync(probe, '');
        const pairs = [['New.tscene', 'New.tscene']];
        if (existsSync(join(project, 'CASE-PROBE'))) pairs.push(['Alias.tscene', 'alias.tscene']);
        for (const names of pairs) {
            const results = await Promise.allSettled(names.map((name, i) => Assets.createAsset({
                target: `${url}/${name}`, overwrite: false, rename: false, content: contents[i],
            })));
            expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
            const winner = results.findIndex(result => result.status === 'fulfilled');
            expect(results[1 - winner]).toMatchObject({ status: 'rejected', reason: { message: expect.stringMatching(/already exists/) } });
            expect(readFileSync(join(assets, names[winner]), 'utf8')).toBe(contents[winner]);
        }
    });

    it('rechecks numbered targets and skips opposite-format siblings even before indexing', async () => {
        writeFileSync(join(assets, 'Numbered-001.scene'), 'reserved');
        const contents = ['A', 'B', 'C'].map(marker => text('scene', marker));
        const results = await Promise.all(contents.map(content => Assets.createAsset({
            target: url + '/Numbered.tscene', overwrite: false, rename: true, content,
        })));
        expect(results.map(a => a.url).sort()).toEqual(['Numbered-002', 'Numbered-003', 'Numbered'].map(n => url + '/' + n + '.tscene'));
        results.forEach((info, i) => expect(readFileSync(info.file, 'utf8')).toBe(contents[i]));

        writeFileSync(join(assets, 'Occupied.prefab'), 'legacy');
        writeFileSync(join(assets, 'Occupied-001.prefab'), 'legacy');
        const before = readdirSync(assets);
        const expected = { targetUrl: url + '/Occupied.tprefab', exists: true, availableUrl: url + '/Occupied-002.tprefab' };
        expect(await Assets.resolveCreateTarget(url + '/Occupied.prefab')).toEqual(expected);
        expect(await Assets.resolveCreateTarget(url + '/Occupied.prefab', { rename: true })).toEqual({
            ...expected, targetUrl: expected.availableUrl,
        });
        expect(readdirSync(assets)).toEqual(before);
        await expect(Assets.createAsset({ target: expected.targetUrl, rename: true, content: text('prefab', 'Prop') }))
            .resolves.toMatchObject({ url: expected.availableUrl });
    });

    it('handles an external writer winning after the check for both conflict policies', async () => {
        const local = getFileSystemProvider();
        const takenFiles = ['Blocked.txt', 'Retry.txt'].map(name => join(assets, name));
        const taken = new Set(takenFiles.map(normPath));
        setFileSystemProvider({
            async writeFile(path, content, options) {
                expect(options?.overwrite).toBe(false);
                if (taken.has(normPath(path))) writeFileSync(path, 'external');
                await local.writeFile!(path, content, options);
            },
        });
        try {
            await expect(Assets.createAsset({ target: url + '/Blocked.txt', content: 'new' })).rejects.toThrow(/already exists/);
            await expect(Assets.createAsset({ target: url + '/Retry.txt', content: 'new', rename: true }))
                .resolves.toMatchObject({ url: url + '/Retry-001.txt' });
            for (const file of takenFiles) expect(readFileSync(file, 'utf8')).toBe('external');
        } finally {
            setFileSystemProvider(local);
        }
    });

    it('reserves file copies and directory creates for just one caller', async () => {
        const template = join(project, 'source.txt');
        writeFileSync(template, 'template bytes');
        for (const options of [
            { target: url + '/Copied.txt', template },
            { target: url + '/NewDirectory', handler: 'directory' },
        ]) {
            const create = () => Assets.createAsset({ ...options, overwrite: false, rename: false });
            const results = await Promise.allSettled([create(), create()]);
            expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
            expect(results.find(r => r.status === 'rejected')).toMatchObject({
                reason: { message: expect.stringMatching(/already exists/) },
            });
        }
        expect(readFileSync(join(assets, 'Copied.txt'), 'utf8')).toBe('template bytes');
        expect(readdirSync(join(assets, 'NewDirectory'))).toEqual([]);
    });

    it('uses exclusive writes, copies and mkdir even without operation prechecks', async () => {
        const file = join(project, 'file');
        const other = join(project, 'other');
        const dir = join(project, 'folder');
        writeFileSync(other, 'second');
        const exclusive = { overwrite: false };
        await writePath(file, 'winner', exclusive);
        await expect(writePath(file, 'second', exclusive)).rejects.toMatchObject({ code: 'EEXIST' });
        await expect(copyPath(other, file, exclusive)).rejects.toMatchObject({ code: 'EEXIST' });
        expect(readFileSync(file, 'utf8')).toBe('winner');
        await createDirectoryPath(dir, exclusive);
        await expect(createDirectoryPath(dir, exclusive)).rejects.toMatchObject({ code: 'EEXIST' });
        writeFileSync(join(dir, 'source'), 'inside');
        const copy = join(project, 'copy');
        await copyPath(dir, copy, exclusive);
        await expect(copyPath(dir, copy, exclusive)).rejects.toMatchObject({ code: 'EEXIST' });
        expect(readFileSync(join(copy, 'source'), 'utf8')).toBe('inside');
    });

    it.each(['scene', 'prefab'] as const)('selects and reopens custom %s templates in both formats', async kind => {
        const root = join(project, '.creator/templates', kind);
        const builtin = kind === 'scene' ? '3d' : 'default';
        const json = tsceneToSceneJson(text(kind, 'FromJson'), { kind, assetName: 'Root' });
        if (!json.ok) throw new Error(JSON.stringify(json.diagnostics));
        const put = (name: string, isText: boolean) => {
            const path = join(root, name);
            mkdirSync(dirname(path), { recursive: true });
            writeFileSync(path, isText ? text(kind, 'FromText') : JSON.stringify(json.objects));
            return path;
        };
        const menu = async () => (await Assets.queryCreateMap())
            .filter(row => row.handler === kind)
            .map(row => ({ ...row, template: row.template ? normPath(row.template) : row.template }));
        for (const mode of ['text', 'json']) {
            setMode(mode);
            rmSync(root, { recursive: true, force: true });
            const ext = '.' + (mode === 'text' ? 't' : '') + kind;
            const verify = async (name: string, marker: string, template?: string) => {
                const baseName = mode + kind + name;
                const info = template
                    ? await Assets.createAsset({ target: url + '/' + baseName + ext, template })
                    : await Assets.createAssetByType(kind, url, baseName, { templateName: name });
                expect(info.url).toBe(url + '/' + baseName + ext);
                const bytes = readFileSync(info.file, 'utf8');
                expect(bytes).toContain(marker);
                expect(bytes.trimStart().startsWith('[')).toBe(mode === 'json');
                await expect(Assets.reimportAsset(info.uuid)).resolves.toMatchObject({ imported: true, invalid: false });
                await EditorProxy.open({ urlOrUUID: info.url });
                try {
                    expect((await EditorProxy.querySyncState()).uuid).toBe(info.uuid);
                } finally {
                    await EditorProxy.close({ save: false });
                }
            };
            const reject = async (templateName: string, message: RegExp) => {
                const before = readdirSync(assets);
                await expect(Assets.createAssetByType(kind, url, 'Rejected', { templateName })).rejects.toThrow(message);
                expect(readdirSync(assets)).toEqual(before);
            };
            await reject('', /find template/);
            await reject('Missing', /find template/);
            const solo = put('Solo.' + kind.toUpperCase(), false);
            expect(await menu()).toContainEqual(expect.objectContaining({ name: 'Solo', template: normPath(solo), fullFileName: 'Solo' + ext }));
            await verify('Solo', 'FromJson');
            const textOnly = put('Only.t' + kind, true);
            const jsonBoss = put('Boss.' + kind, false);
            const textBoss = put('Boss.T' + kind.toUpperCase(), true);
            const jsonBuiltin = put(builtin + '.' + kind, false);
            const textBuiltin = put(builtin + '.t' + kind, true);
            put('one/Clash.' + kind, false);
            put('two/Clash.' + kind, false);
            const rows = await menu();
            expect(rows.filter(row => row.name === 'Boss')).toEqual([expect.objectContaining({
                template: normPath(mode === 'text' ? textBoss : jsonBoss), fullFileName: 'Boss' + ext,
            })]);
            expect(rows.filter(row => row.name === builtin)).toEqual([expect.objectContaining({
                template: normPath(mode === 'text' ? textBuiltin : jsonBuiltin),
                fullFileName: (kind === 'scene' ? 'scene' : 'Node') + ext,
            })]);
            expect(rows.some(row => row.name === 'Only')).toBe(mode === 'text');
            await reject('Clash', /ambiguous/i);
            await verify('Boss', mode === 'text' ? 'FromText' : 'FromJson');
            await verify(builtin, mode === 'text' ? 'FromText' : 'FromJson');
            await verify('Direct', mode === 'text' ? 'FromJson' : 'FromText', mode === 'text' ? jsonBoss : textOnly);
            const before = readdirSync(assets);
            await expect(Assets.createAsset({ target: url + '/Missing' + ext, template: join(root, 'missing.' + kind) })).rejects.toThrow();
            await expect(Assets.createAsset({ target: url + '/NoSuffix', template: solo })).rejects.toThrow(/extension/);
            expect(readdirSync(assets)).toEqual(before);
        }
    }, 120000);
});
