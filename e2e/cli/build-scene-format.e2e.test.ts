import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { E2E_TIMEOUTS } from '../config';
import { cliRunner } from '../helpers/cli-runner';

function createProject(sceneFormat: 'text' | 'json') {
    const project = realpathSync(mkdtempSync(join(tmpdir(), 'cocos-web-scene-')));
    const assets = join(project, 'assets');
    mkdirSync(join(project, 'settings'));
    mkdirSync(join(assets, 'resources'), { recursive: true });
    mkdirSync(join(assets, 'pack'));
    writeFileSync(join(assets, 'main.ts'), 'export const app = "web-scene-format";\n');
    writeFileSync(join(project, 'package.json'), JSON.stringify({
        name: 'web-scene-format', uuid: randomUUID(), version: '1.0.0', creator: { version: '3.8.7' },
    }));
    writeFileSync(join(project, 'settings/cocos.config.json'), JSON.stringify({ sceneFormat }));
    writeFileSync(join(assets, 'pack.meta'), JSON.stringify({
        importer: 'directory', uuid: randomUUID(), userData: { isBundle: true, bundleName: 'pack', priority: 8 },
    }));

    function add(name: string, kind: 'scene' | 'prefab', directory = '', text = sceneFormat === 'text') {
        const uuid = randomUUID();
        const filename = directory + name + '.' + (text ? 't' : '') + kind;
        const file = join(assets, filename);
        const scene = kind === 'scene';
        const source = text ? `format: t${kind}\n\n.:\n  name: ${name}\n\n${name}Marker:\n  position: [1, 2, 3]\n` : JSON.stringify([
            { __type__: scene ? 'cc.SceneAsset' : 'cc.Prefab', _name: name, [scene ? 'scene' : 'data']: { __id__: 1 } },
            { __type__: scene ? 'cc.Scene' : 'cc.Node', _name: name, _id: uuid, _children: [{ __id__: 2 }] },
            { __type__: 'cc.Node', _name: name + 'Marker', _parent: { __id__: 1 } },
        ]);
        writeFileSync(file, source);
        writeFileSync(file + '.meta', JSON.stringify({ importer: kind, uuid, userData: {} }));
        return { uuid, url: 'db://assets/' + filename };
    }

    const scenes = [add('First', 'scene'), add('Selected', 'scene')];
    const leftovers = ['', 'resources/', 'pack/'].flatMap(dir => [
        add('Unused', 'scene', dir, sceneFormat !== 'text'),
        add('Legacy', 'prefab', dir, sceneFormat !== 'text'),
    ]);
    const included = [add('Dynamic', 'prefab', 'resources/'), add('Custom', 'prefab', 'pack/')];
    const config = join(project, 'build.json');
    writeFileSync(config, JSON.stringify({
        scenes, startScene: scenes[1].uuid, outputName: 'web-desktop', buildPath: 'project://build',
        debug: true, md5Cache: false, startSceneAssetBundle: false, useSplashScreen: false,
    }));
    const build = () => cliRunner.build({ project, config, platform: 'web-desktop' });
    return { project, assets, build, scenes, leftovers, included, output: join(project, 'build/web-desktop') };
}

describe('web-desktop scene source formats', () => {
    const projects: string[] = [];
    afterEach(() => {
        for (const dir of projects.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    });

    it.each(['text', 'json'] as const)('builds the selected %s scene and excludes unused opposite-format roots', async mode => {
        const { project, scenes, leftovers, included, build, output } = createProject(mode);
        projects.push(project);
        const result = await build();
        if (result.exitCode !== 0) throw new Error((result.stdout + result.stderr).slice(-4000));
        const read = (file: string) => JSON.parse(readFileSync(join(output, file), 'utf8'));
        const settings = read('src/settings.json');
        const launch = 'db://assets/Selected.scene';
        expect(settings.launch.launchScene).toBe(launch);
        const main = read('assets/main/config.json');
        expect(main.scenes[launch]).toBe(scenes[1].uuid);
        expect(main.scenes['db://assets/First.scene']).toBe(scenes[0].uuid);
        const resources = read('assets/resources/config.json');
        const pack = read('assets/pack/config.json');
        expect(resources.uuids).toContain(included[0].uuid);
        expect(pack.uuids).toContain(included[1].uuid);
        const ids = new Set([...main.uuids, ...resources.uuids, ...pack.uuids]);
        for (const leftover of leftovers) expect(ids.has(leftover.uuid)).toBe(false);
    }, E2E_TIMEOUTS.BUILD_OPERATION);

    it('rejects an indirect legacy prefab dependency before writing output', async () => {
        const { project, assets, build, output } = createProject('text');
        projects.push(project);
        writeFileSync(join(assets, 'Selected.tscene'), 'format: tscene\n\n.:\n  name: Selected\n\nBranch:\n  instance: db://assets/Branch.tprefab\n');
        writeFileSync(join(assets, 'Branch.tprefab'), 'format: tprefab\n\n.:\n  name: Branch\n\nNested:\n  instance: db://assets/resources/Legacy.prefab\n');
        mkdirSync(output, { recursive: true });
        const previous = join(output, 'previous.txt');
        writeFileSync(previous, 'previous build');
        const result = await build();
        expect(result.exitCode).not.toBe(0);
        const log = (result.stdout + result.stderr).split('\n').find(line => line.includes('ASSET_FORMAT_MISMATCH'));
        expect(log).toMatch(/ASSET_FORMAT_MISMATCH.*resources\/Legacy\.prefab.*Selected\.tscene/);
        expect(readFileSync(previous, 'utf8')).toBe('previous build');
        expect(existsSync(join(output, 'src/settings.json'))).toBe(false);
    }, E2E_TIMEOUTS.BUILD_OPERATION);
});
