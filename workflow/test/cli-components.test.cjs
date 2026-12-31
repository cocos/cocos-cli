/* eslint-disable @typescript-eslint/no-require-imports */
/* global require, process, __dirname, console, setTimeout, Buffer, structuredClone */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const tar = require('tar');
const { REQUIRED, ENGINE_SELECTION_FILES } = require('../pack-sdk');
const { getToolsForPlatform, ToolDownloader } = require('../download-tools');
const { installedDigest } = require('../tool-integrity');
const {
    packCliComponents: packCliComponentsImpl, planCliComponents, cliRevision, resolveComponents, PUBLIC_COMPONENTS,
} = require('../pack-cli-components');
const { packCliEntry } = require('../pack-cli-entry');
const { generateCommandManifest, serialize, OUTPUT } = require('../generate-command-manifest');

/** Tests pack any+host on every CI OS; production defaults to macOS-only for `any`. */
const packCliComponents = (options) => packCliComponentsImpl({ publishAny: true, ...options });
// The components of the fixture that stand for the public ones; its names are not those of this repository.
const PUBLIC_FIXTURE = ['base', 'a', 'build'];

const cli = path.join(__dirname, '..', '..');
const built = fs.existsSync(path.join(cli, 'dist', 'commands', 'program.js')) && fs.existsSync(OUTPUT);
const needsBuild = built ? {} : { skip: 'the CLI is not built' };
const manager = () => require(path.join(cli, 'dist', 'entry', 'components.js'));
const host = `${process.platform}-${process.arch}`;
const cmftFile = () => getToolsForPlatform().find(tool => tool.dist === 'cmft').requiredFile;

function write(root, file, value = file) {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, typeof value === 'string' ? value : JSON.stringify(value));
}

function temporary(t) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cli-components-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    return root;
}

const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));

test('the repository catalog puts every pack in one component and names a component for every built-in build platform', () => {
    const catalog = read(path.join(cli, 'src/entry/catalog.json'));
    const packs = read(path.join(cli, 'src/core/packs/packs.json')).packs;
    const graph = resolveComponents(catalog, packs);
    const platforms = Object.keys(packs).filter(name => /^builder-/.test(name) && !/-common$/.test(name)).map(name => name.slice('builder-'.length));
    assert.ok(platforms.includes('android') && platforms.includes('web-mobile'));
    for (const platform of platforms) assert.equal(catalog.platforms[platform], graph.owner[`builder-${platform}`], platform);
    // 有代码的组件都依赖放运行时的那个组件，装任何一个都得到能运行的 CLI
    const runtime = graph.owner.kernel;
    assert.equal(graph.owner.entry, runtime);
    for (const [name, component] of Object.entries(catalog.components)) {
        if (component.packs.length && name !== runtime) assert.ok(graph.closure[name].has(runtime), name);
    }
    // 预览不依赖构建流程
    assert.ok(!graph.closure[graph.owner.scene].has(graph.owner['builder-common']));
});

test('the public release profile lists only game preview and MCP components and closes under their deps', () => {
    const catalog = read(path.join(cli, 'src/entry/catalog.json'));
    const packs = read(path.join(cli, 'src/core/packs/packs.json')).packs;
    const graph = resolveComponents(catalog, packs);
    assert.deepEqual(PUBLIC_COMPONENTS, ['project', 'assets', 'build-base', 'preview', 'mcp', 'scene', 'build-web']);
    for (const name of PUBLIC_COMPONENTS) assert.ok(catalog.components[name], name);
    const publicSet = new Set(PUBLIC_COMPONENTS);
    for (const name of PUBLIC_COMPONENTS) {
        for (const dep of graph.closure[name]) assert.ok(publicSet.has(dep), `${name} depends on non-public ${dep}`);
    }
    assert.ok(!publicSet.has('simulator'));
    assert.ok(!publicSet.has('sdk'));
    assert.ok(!publicSet.has('extras'));
    assert.ok(![...publicSet].some(name => name.startsWith('native-')));
});

test('public profile dry-run selects only the public components of the built CLI', needsBuild, async t => {
    const summary = await packCliComponents({ source: cli, output: temporary(t), profile: 'public', dryRun: true });
    assert.equal(summary.profile, 'public');
    assert.deepEqual(summary.components.filter(item => !item.dependenciesOf).map(item => item.name), PUBLIC_COMPONENTS);
    const plan = await planCliComponents({ source: cli, dryRun: true });
    const projectFiles = new Set(plan.components.project.files.map(file => file.path));
    for (const file of [
        'static/game-agent/cocos-game-development/SKILL.md',
        'static/game-tools/cocos-game-development/setup.cjs',
        'static/game-tools/cocos-game-development/scripts/playtest-modules.cjs',
        'static/game-tools/cocos-game-development/scripts/playtest-templates.cjs',
        'dist/core/base/build-template-paths.js',
        'static/game-tools/cocos-game-development/web-playtest/client.cjs',
    ]) assert.ok(projectFiles.has(file), file);
    // The prompt hook resolves scripts before a Web build has installed the assets component.
    for (const name of ['@cocos/creator-programming-rollup-plugin-mod-lo', '@cocos/creator-programming-mod-lo', 'ejs']) {
        assert.ok(plan.components['project-deps'].packages.some(dir => dir.endsWith(`node_modules/${name}`)), name);
    }
    // 第三方包跟着它们的组件一起发布
    const companions = summary.components.filter(item => item.dependenciesOf);
    assert.ok(companions.length);
    for (const item of companions) {
        assert.equal(item.name, `${item.dependenciesOf}-deps`);
        assert.ok(PUBLIC_COMPONENTS.includes(item.dependenciesOf), item.name);
        assert.ok(summary.components.find(owner => owner.name === item.dependenciesOf).deps.includes(item.name), item.name);
    }
    // Naming components keeps the profile and stays inside it. The component's third-party packages come with it.
    const one = await packCliComponents({ source: cli, output: temporary(t), profile: 'public', components: ['project'], dryRun: true });
    assert.deepEqual([one.profile, one.components.map(item => item.name)], ['public', one.components.some(item => item.name === 'project-deps') ? ['project', 'project-deps'] : ['project']]);
    await assert.rejects(packCliComponents({ source: cli, output: temporary(t), profile: 'public', components: ['project-deps'], dryRun: true }),
        /Not in the public profile: project-deps\./);
    for (const name of ['extras', 'sdk', 'simulator']) {
        await assert.rejects(packCliComponents({ source: cli, output: temporary(t), profile: 'public', components: ['project', name], dryRun: true }),
            new RegExp(`Not in the public profile: ${name}\\.`));
    }
});

test('public profile writes a clean index without leftover components', needsBuild, async t => {
    const { root, output } = await fixture(t);
    const full = path.join(output, 'full');
    const pub = path.join(output, 'public');
    await packCliComponents({ source: root, output: full });
    const summary = await packCliComponents({
        source: root, output: pub, profile: 'public', publicComponents: PUBLIC_FIXTURE,
    });
    const tag = summary.revision.slice('sha256:'.length, 'sha256:'.length + 12);
    const index = read(path.join(pub, '1.2.3', tag, 'index.json'));
    assert.deepEqual(Object.keys(index.components).sort(), ['a', 'a-deps', 'base', 'base-deps', 'build', 'build-deps']);
    assert.deepEqual(index.platforms, { web: 'build' });
    assert.deepEqual(Object.keys(read(path.join(pub, '1.2.3', tag, 'packages.json'))).sort(), ['a', 'a-deps', 'base', 'base-deps', 'build', 'build-deps']);
    assert.ok(read(path.join(full, '1.2.3', tag, 'index.json')).components.extras);
});

test('invalid catalogs are rejected', () => {
    const packs = { a: { deps: [], paths: [] }, b: { deps: ['a'], paths: [] } };
    const catalog = components => ({ components, platforms: {} });
    assert.throws(() => resolveComponents(catalog({ one: { packs: ['a'] } }), packs), /not in any component.*b/);
    assert.throws(() => resolveComponents(catalog({ one: { packs: ['a', 'b'] }, two: { packs: ['b'] } }), packs), /in both components/);
    assert.throws(() => resolveComponents(catalog({ one: { packs: ['a', 'b', 'c'] } }), packs), /unknown pack "c"/);
    assert.throws(() => resolveComponents(catalog({ one: { packs: ['a'], deps: ['two'] }, two: { packs: ['b'] } }), packs), /cycle/);
    assert.throws(() => resolveComponents(catalog({ One: { packs: ['a', 'b'] } }), packs), /Invalid component name/);
    assert.throws(() => resolveComponents({ components: { one: { packs: ['a', 'b'] } }, platforms: { web: 'two' } }, packs), /unknown component "two"/);
});

test('the command manifest next to the built entry matches the commands of the built CLI', needsBuild, () => {
    const expected = serialize(generateCommandManifest());
    assert.equal(fs.readFileSync(OUTPUT, 'utf8'), expected, `${path.relative(cli, OUTPUT)} is out of date. Run: npm run generate:commands`);
    const manifest = JSON.parse(expected);
    const packs = read(path.join(cli, 'src/core/packs/packs.json')).packs;
    for (const command of manifest.commands) assert.ok(packs[command.pack], command.name);
    assert.ok(manifest.commands.find(command => command.name === 'build').options.some(option => option.mandatory && option.flags.includes('--platform')));
});

/** A built CLI with five packs in four components, installed packages, and a tool. */
async function fixture(t, { includeCmft = true } = {}) {
    const root = temporary(t);
    write(root, 'package.json', { name: 'cocos-cli', version: '1.2.3', license: 'MIT', dependencies: { commander: '*', tar: '*', shared: '*', 'only-build': '*', native: '*', unused: '*' } });
    for (const file of REQUIRED.cli) write(root, file, file.endsWith('.json') ? '{}' : `// ${file}`);
    write(root, 'dist/core/packs/packs.json', { packs: {
        entry: { deps: [], paths: ['src/entry/'] },
        kernel: { deps: ['entry'], paths: ['src/cli.ts', 'src/index.ts', 'src/core/packs/', 'src/commands/'] },
        a: { deps: ['kernel'], paths: ['src/a/'] },
        'builder-common': { deps: ['a'], paths: ['src/build/'] },
        c: { deps: ['a'], paths: ['src/c/'] },
    } });
    write(root, 'dist/entry/catalog.json', {
        schemaVersion: 1,
        components: {
            base: { title: 'Base', packs: ['entry', 'kernel'], files: ['package.json', 'engine-compatibility.json', 'engine-parts.json', 'workflow/', 'packages/'] },
            a: { title: 'A', packs: ['a'] },
            build: { title: 'Build', packs: ['builder-common'] },
            // Use real host tool dirs so pack-sdk keeps them (unknown static/tools/* are filtered out).
            c: { title: 'C', packs: ['c'], files: ['static/tools/cmft/'] },
            extras: { title: 'Extras', packs: [], files: ['static/tools/'] },
        },
        platforms: { web: 'build' },
    });
    write(root, 'dist/commands/program.js', `const { Command } = require(${JSON.stringify(require.resolve('commander'))});
exports.createProgram = () => {
    const program = new Command('cocos').description('fixture');
    const build = program.command('build').description('Build').requiredOption('-p, --platform <platform>', 'Target');
    return { program, owners: new Map([[build, 'builder-common']]) };
};`);
    write(root, 'dist/entry/commands.json', serialize(generateCommandManifest(root)));
    write(root, 'dist/entry/cli.js', "require('commander');");
    write(root, 'dist/entry/cli.d.ts', 'export {};');
    write(root, 'dist/entry/store.js', "import('tar');");
    write(root, 'dist/a/index.js', "require('commander');");
    write(root, 'dist/build/index.js', "require('shared'); require('only-build/sub'); const name = 'native';");
    write(root, 'dist/c/index.js', "import shared from 'shared';");
    // pack-sdk only keeps host tool dirs; a real (not dry-run) pack checks each one against its manifest record.
    const hostTools = {};
    for (const tool of getToolsForPlatform().filter(candidate => (includeCmft && candidate.dist === 'cmft') || candidate.dist === 'keystore')) {
        write(root, `static/tools/${tool.dist}/${tool.requiredFile}`, 'tool');
        hostTools[tool.dist] = { url: tool.url, sha256: tool.sha256, installedSha256: await installedDigest(path.join(root, 'static/tools', tool.dist)) };
    }
    write(root, 'static/tools/manifest.json', hostTools);
    const dependency = (name, extra = {}) => {
        write(root, `node_modules/${name}/package.json`, { name, version: '3.2.1', ...extra });
        write(root, `node_modules/${name}/index.js`, name);
    };
    dependency('commander');
    dependency('tar');
    dependency('shared', { dependencies: { deep: '*' } });
    dependency('deep');
    dependency('only-build');
    dependency('native');
    write(root, 'node_modules/native/build/binding.node', 'binary');
    dependency('unused');
    return { root, output: path.join(root, 'registry') };
}

test('PinK can use the published entry without a CLI runtime or an installed engine', async t => {
    const { root, output } = await fixture(t);
    const manifest = read(path.join(root, 'package.json'));
    manifest.exports = { './engine-selection': require('../../package.json').exports['./engine-selection'] };
    manifest.dependencies.semver = '*';
    write(root, 'package.json', manifest);
    const semver = path.dirname(require.resolve('semver/package.json'));
    fs.cpSync(semver, path.join(root, 'node_modules/semver'), { recursive: true });
    for (const file of ENGINE_SELECTION_FILES) fs.copyFileSync(path.resolve(__dirname, '../..', file), path.join(root, file));
    const { entry } = await packCliEntry({ source: root, output, registry: 'https://example.test/cli', allowUnpublished: true });
    const consumer = temporary(t);
    const target = path.join(consumer, 'node_modules/cocos-cli');
    fs.mkdirSync(target, { recursive: true });
    await tar.extract({ file: entry.file, cwd: target, strip: 1 });
    assert.equal(read(path.join(target, 'package.json')).dependencies.semver, require('semver/package.json').version);
    assert.ok(fs.existsSync(path.join(target, 'workflow/engine-selection.d.ts')));
    const engine = path.join(consumer, 'future');
    write(engine, 'package.json', { version: '5.0.0' });
    for (const file of Object.values(read(path.join(target, 'engine-compatibility.json')).requiredFiles).flat()) write(engine, file, {});
    fs.unlinkSync(path.join(target, 'engine-compatibility.json'));
    fs.cpSync(semver, path.join(consumer, 'node_modules/semver'), { recursive: true });
    require('node:child_process').execFileSync(process.execPath, ['-e', `
        const assert = require('node:assert/strict');
        const api = require('cocos-cli/engine-selection');
        const selector = api.createEngineSelector();
        assert.equal(api.resolveConfiguredEngine(), undefined);
        assert.equal(selector.resolveConfiguredEngine(), undefined);
        assert.equal(api.getDefaultEngineInstallPath(), process.env.COCOS_ENGINE_STORE);
        assert.equal(selector.getEngineInstallPath(), process.env.COCOS_ENGINE_STORE);
        const dir = require('node:path').join(process.cwd(), 'future');
        assert.deepEqual(api.validateEngineInstallation(dir), { path: dir, status: 'ready', version: '5.0.0' });
        assert.equal(selector.validateEngineInstallation(dir).status, 'ready');
        assert.equal(selector.validateEngineDirectory(dir).code, 'CLI_POLICY_INVALID');
        assert.equal(selector.validateEngineDirectory(process.env.COCOS_ENGINE_STORE).code, 'ENGINE_PATH_MISSING');
        assert.deepEqual(selector.listCustomEngines(), []);
        assert.equal(api.locateEngine().configured, false);
        assert.throws(() => api.selectEngine(), /Cannot use Engine SDK/);
        assert.equal(require('node:fs').existsSync(process.env.COCOS_ENGINE_STORE), false);
        api.writeGlobalEngineConfig({ selection: { type: 'official', version: '4.0.0-beta.3' } });
        assert.deepEqual(selector.resolveConfiguredEngine(), {
            source: 'global', type: 'official', version: '4.0.0-beta.3',
            path: require('node:path').join(process.env.COCOS_ENGINE_STORE, '4.0.0-beta.3'),
        });
        assert.equal(Object.keys(require.cache).some(file => file.split(require('node:path').sep).includes('dist')), false);
    `], {
        cwd: consumer,
        env: { ...process.env, NODE_PATH: '', USERPROFILE: consumer, HOME: consumer, COCOS_ENGINE_STORE: path.join(consumer, 'store') },
    });
});

test('CLI and Engine npm registries build in distinct child processes and close before returning', async t => {
    const { packNpmRegistry } = require('../npm-pack-process.cjs');
    const { root, output } = await fixture(t);
    const engine = temporary(t);
    const file = { path: 'package.json', content: Buffer.from('{"version":"4.0.0"}'), bytes: 19, mode: 0o644 };
    const sdkParts = {
        catalog: { base: ['core'], parts: { core: { deps: [] } } },
        plan: { root: engine, version: '4.0.0', files: [file], graph: { warnings: [] } },
        groups: new Map([['core', [file]]]),
    };
    const fork = t.mock.method(require('node:child_process'), 'fork');
    const cliJob = packNpmRegistry('cli', { source: root, output, preparedRelease: true });
    const engineOutput = path.join(engine, 'registry');
    const engineJob = packNpmRegistry('engine', { sdkParts, output: engineOutput });
    const children = fork.mock.calls.map(call => call.result);
    const closed = new Set();
    for (const child of children) child.once('close', () => closed.add(child.pid));
    const [, result] = await Promise.all([cliJob, engineJob]);
    assert.equal(children.length, 2);
    assert.equal(closed.size, 2);
    assert.ok(!closed.has(process.pid));
    assert.equal(result.engineVersion, '4.0.0');
    assert.ok(fs.existsSync(path.join(output, 'npm/cocos-cli-1.2.3.tgz')));
    const index = read(path.join(engineOutput, '4.0.0/index.json'));
    const archive = path.join(engineOutput, index.parts.core.artifacts.any.file);
    const dest = temporary(t);
    await tar.extract({ file: archive, cwd: dest });
    assert.deepEqual(fs.readFileSync(path.join(dest, file.path)), file.content);
});

test('compresses components concurrently within the limit and preserves serial archive digests', async t => {
    const { root, output } = await fixture(t);
    await require('./npm-compression-fixture.cjs')(t, async (limit, onProgress) => {
        const result = await packCliComponents({ source: root, output: output + limit, components: ['base', 'a', 'build', 'a'],
            onProgress });
        return result.components.filter(item => !item.dependenciesOf);
    });
});

const entries = async file => { const names = []; await tar.list({ file, onReadEntry: entry => names.push(entry.path.replace(/^\.\//, '')) }); return names.sort(); };

const platformKey = { environment: 'fat', platformCode: 'openpaas', channelCode: 'cocos-cli', releaseId: 'test' };
// A package with a server-managed key is listed for the partner it is encrypted for, in a directory and a component of that partner.
const keyPartner = platformKey.channelCode;
const partnerComponent = 'platform-sudv2-' + keyPartner;
const partnerPrefix = 'packages/platforms/sudv2@' + keyPartner + '/';
const inPartnerDirectory = file => file.replace('packages/platforms/sudv2/', partnerPrefix);

function writeUnzipper(platforms, plugin) {
    const prefix = plugin + '/node_modules/v-unzip/';
    write(platforms, prefix + 'package.json', { name: 'v-unzip', version: '1.1.0', main: './dist/index.js' });
    write(platforms, prefix + 'dist/index.js');
    write(platforms, prefix + 'bin/unzip.exe');
}

test('npm component planning ignores the SDK plugin tree unless it was explicitly selected', async t => {
    const { root } = await fixture(t);
    const previous = process.env.COCOS_NPM_URL;
    delete process.env.COCOS_NPM_URL;
    t.after(() => {
        if (previous === undefined) delete process.env.COCOS_NPM_URL;
        else process.env.COCOS_NPM_URL = previous;
    });
    // A workspace dependency inside another plugin must not trigger a scan of unrelated manifests.
    const shared = path.join(root, 'packages/platforms/shared/tools/lib');
    fs.mkdirSync(path.dirname(shared), { recursive: true });
    fs.renameSync(path.join(root, 'node_modules/unused'), shared);
    fs.symlinkSync(shared, path.join(root, 'node_modules/unused'), process.platform === 'win32' ? 'junction' : 'dir');
    const before = await cliRevision(await planCliComponents({ source: root }));
    write(root, 'packages/platforms/sdk-only/package.json', '{incomplete');
    assert.equal(await cliRevision(await planCliComponents({ source: root })), before);
    await assert.rejects(planCliComponents({ source: root, platforms: path.join(root, 'packages/platforms') }), SyntaxError);
});

test('npm plugin hooks can load a custom tool with the same name as a quick-game cache', async t => {
    const { root, output } = await fixture(t);
    const platforms = temporary(t);
    write(platforms, 'custom/package.json', { name: 'custom', contributes: {
        builder: { register: true, platform: 'custom-quick-game', hooks: './dist/hooks.js' },
    } });
    write(platforms, 'custom/tools/huawei-rpk-tools/index.js', 'module.exports = "custom";');
    write(platforms, 'custom/dist/hooks.js', 'module.exports = require("../tools/huawei-rpk-tools/index.js");');
    await packCliComponents({ source: root, output, platforms, profile: 'pink' });
    const index = read(path.join(output, read(path.join(output, 'index.json')).versions['1.2.3'].index));
    const archive = index.components['platform-custom'].artifacts.any.file;
    const dest = temporary(t);
    await tar.extract({ file: path.join(output, archive), cwd: dest });
    assert.equal(require(path.join(dest, 'packages/platforms/custom/dist/hooks.js')), 'custom');
});

test('OPPO game files left after a failed build never enter the plugin or its revision', async t => {
    const { root } = await fixture(t);
    const platforms = temporary(t);
    const options = { source: root, platforms };
    const remote = 'oppo/dist/builder/oppo-mini-game/remote';
    write(platforms, 'oppo/package.json', { contributes: { builder: { register: true, platform: 'oppo-mini-game' } } });
    writeUnzipper(platforms, 'oppo');
    const archive = 'oppo/tools/quickgame-toolkit.zip';
    const zip = new (require('jszip'))().file('lib/bin/index.js', 'run()');
    write(platforms, archive);
    fs.writeFileSync(path.join(platforms, archive), await zip.generateAsync({ type: 'nodebuffer' }));
    write(platforms, remote + '-config.json', '{}');
    const revision = await cliRevision(await planCliComponents(options));
    write(platforms, remote + '/scene.bin');
    write(platforms, remote + '/bundle.js');
    const plan = await planCliComponents(options);
    const paths = plan.components['platform-oppo'].files.map(file => file.path);
    assert.ok(paths.includes('packages/platforms/' + remote + '-config.json'));
    assert.ok(!paths.some(file => file.startsWith('packages/platforms/' + remote + '/')));
    assert.equal(await cliRevision(plan), revision);
});

test('npm plugins use the packaged tool declaration ahead of legacy builder defaults', async t => {
    const { root } = await fixture(t);
    const platforms = temporary(t);
    const plugin = 'huawei@demo';
    const tool = { archive: 'tools/new-pack.zip', entry: 'lib/start.js', extraCaches: ['dist/builder/new/staging'] };
    write(platforms, plugin + '/package.json', {
        contributes: { builder: { register: true, platform: 'huawei-quick-game' } },
        dependencies: { 'v-unzip': '^1.1.0' }, cocosPlatformTool: tool,
    });
    writeUnzipper(platforms, plugin);
    write(platforms, plugin + '/tools/new-pack/old-game.bin');
    write(platforms, plugin + '/dist/builder/new/staging/game.js');
    const archive = plugin + '/' + tool.archive;
    const zip = new (require('jszip'))().file(tool.entry, 'run()');
    fs.writeFileSync(path.join(platforms, archive), await zip.generateAsync({ type: 'nodebuffer' }));
    const plan = await planCliComponents({ source: root, platforms });
    const files = plan.components['platform-huawei-demo'].files.map(file => file.path);
    assert.ok(files.includes('packages/platforms/' + archive));
    assert.ok(!files.some(file => file.endsWith('old-game.bin') || file.endsWith('staging/game.js')));
});

test('npm plugins reject links into extracted quick-game tools but allow links to other runtime files', async t => {
    const { root } = await fixture(t);
    const platforms = temporary(t);
    const options = { source: root, platforms };
    write(platforms, 'huawei/package.json', { contributes: { builder: { register: true, platform: 'huawei-quick-game' } } });
    writeUnzipper(platforms, 'huawei');
    const tools = path.join(platforms, 'huawei/tools');
    write(tools, 'huawei-rpk-tools/build/old-game.rpk', 'previous build');
    write(tools, 'huawei-rpk-tools-extra/index.js', 'keep');
    const zip = new (require('jszip'))().file('index.js', 'run()');
    fs.writeFileSync(path.join(tools, 'huawei-rpk-tools.zip'), await zip.generateAsync({ type: 'nodebuffer' }));
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    fs.symlinkSync(path.join(tools, 'huawei-rpk-tools-extra'), path.join(tools, 'active'), linkType);
    const plan = await planCliComponents(options);
    assert.ok(plan.components['platform-huawei'].files.some(file => file.path.endsWith('/tools/active/index.js')));
    fs.symlinkSync(path.join(tools, 'huawei-rpk-tools/build'), path.join(tools, 'backup'), linkType);
    await assert.rejects(planCliComponents(options), /link targets a quick-game cache.*backup/);
});

test('npm plugins require the Huawei tool entry in the archive, even if it has been extracted', async t => {
    const { root } = await fixture(t);
    const platforms = temporary(t);
    const options = { source: root, platforms };
    const file = 'huawei/tools/huawei-rpk-tools.zip';
    write(platforms, 'huawei/package.json', { contributes: { builder: { register: true, platform: 'huawei-quick-game' } } });
    write(platforms, 'huawei/tools/huawei-rpk-tools/index.js', 'stale');
    await assert.rejects(planCliComponents(options), /Missing platform tool ZIP: .*huawei-rpk-tools\.zip/);
    const zip = new (require('jszip'))().file('other/index.js', 'ok');
    fs.writeFileSync(path.join(platforms, file), await zip.generateAsync({ type: 'nodebuffer' }));
    await assert.rejects(planCliComponents(options), /Missing regular file index.js/);
    const archive = new (require('jszip'))().file('./index.js', 'ok', { createFolders: false });
    const damaged = await archive.generateAsync({ type: 'nodebuffer' });
    damaged[14] ^= 1;
    fs.writeFileSync(path.join(platforms, file), damaged);
    await assert.rejects(planCliComponents(options), /CRC mismatch/);
    const wrongSize = await archive.generateAsync({ type: 'nodebuffer' });
    wrongSize.writeUInt32LE(1, 18);
    fs.writeFileSync(path.join(platforms, file), wrongSize);
    await assert.rejects(planCliComponents(options), /Inconsistent ZIP headers/);
    // Remove only the central name's "./" and adjust its length and the directory size.
    const mismatch = await archive.generateAsync({ type: 'nodebuffer' });
    const central = mismatch.readUInt32LE(mismatch.length - 6);
    mismatch.writeUInt16LE('index.js'.length, central + 28);
    mismatch.writeUInt32LE(mismatch.readUInt32LE(mismatch.length - 10) - 2, mismatch.length - 10);
    fs.writeFileSync(path.join(platforms, file), Buffer.concat([mismatch.subarray(0, central + 46), mismatch.subarray(central + 48)]));
    await assert.rejects(planCliComponents(options), /Inconsistent ZIP headers/);
    fs.writeFileSync(path.join(platforms, file), await archive.generateAsync({ type: 'nodebuffer', streamFiles: true }));
    await assert.rejects(planCliComponents(options), /Missing v-unzip runtime for packages\/platforms\/huawei/);
    writeUnzipper(platforms, 'huawei');
    const plan = await planCliComponents(options);
    assert.equal(plan.hostFiles.has('packages/platforms/' + file), false);
    assert.deepEqual(plan.components['platform-huawei'].files.filter(f => f.path.includes('/tools/')).map(f => f.path),
        ['packages/platforms/' + file]);
});

test('a plugin with a bundled adb ZIP produces a host component and keeps a portable revision', {
    skip: !['win32', 'darwin'].includes(process.platform),
}, async t => {
    const { root, output } = await fixture(t);
    const platforms = temporary(t);
    const JSZip = require('jszip');
    const file = 'honor/tools/honor-pack-tools.zip';
    const cached = file.slice(0, -4) + '/dist/old-game.rpk';
    writeUnzipper(platforms, 'honor');
    write(platforms, cached, 'private');
    const prefix = 'node_modules/adb-driver/bin/';
    write(platforms, 'honor/package.json', { name: 'honor', contributes: { builder: { register: true, platform: 'honor-mini-game' } } });
    write(platforms, file);
    const zip = new JSZip();
    zip.file(prefix + 'mac/adb', 'mac');
    zip.file(prefix + 'window/adb.exe', 'win');
    const options = { source: root, output, platforms, profile: 'pink' };
    zip.file('package.json', JSON.stringify({ scripts: { build: 'pack' } }));
    fs.writeFileSync(path.join(platforms, file), await zip.generateAsync({ type: 'nodebuffer' }));
    await assert.rejects(planCliComponents(options), /Missing npm script release/);
    zip.file('package.json', '\uFEFF' + JSON.stringify({ scripts: { build: 'pack', release: 'pack release' } }));
    const bytes = await zip.generateAsync({ type: 'nodebuffer' });
    fs.writeFileSync(path.join(platforms, file), bytes);
    const plan = await planCliComponents(options);
    assert.ok(plan.hostFiles.has('packages/platforms/' + file));
    assert.equal(plan.components['platform-honor'].artifact, host);
    const revision = await cliRevision(plan);
    const result = await packCliComponents(options);
    assert.equal(result.revision, revision);
    const index = read(path.join(output, read(path.join(output, 'index.json')).versions['1.2.3'].index));
    const archive = index.components['platform-honor'].artifacts[host].file;
    const dest = temporary(t);
    await tar.extract({ file: path.join(output, archive), cwd: dest });
    assert.ok(!fs.existsSync(path.join(dest, 'packages/platforms', cached)));
    const shipped = await JSZip.loadAsync(fs.readFileSync(path.join(dest, 'packages/platforms', file)));
    assert.equal(Boolean(shipped.file(prefix + 'mac/adb')), process.platform === 'darwin');
    assert.equal(Boolean(shipped.file(prefix + 'window/adb.exe')), process.platform === 'win32');
    assert.deepEqual(fs.readFileSync(path.join(platforms, file)), bytes);
    const tool = plan.components['platform-honor'].files.find(item => item.hostArchive);
    tool.content = Buffer.from('other host output');
    assert.equal(await cliRevision(plan), revision);
    zip.file('index.js', 'updated packaging script');
    fs.writeFileSync(path.join(platforms, file), await zip.generateAsync({ type: 'nodebuffer' }));
    assert.notEqual(await cliRevision(await planCliComponents(options)), revision);
});

// Publish the same standalone plugins to one registry in multiple passes.
// The fixture's cmft belongs to the real host, outside these selected components.
async function pluginPublishers(t) {
    const { root, output } = await fixture(t, { includeCmft: false });
    const platforms = temporary(t);
    const original = Object.getOwnPropertyDescriptor(process, 'platform');
    const publish = async (platform, ...plugins) => {
        Object.defineProperty(process, 'platform', { value: platform });
        try {
            return await packCliComponentsImpl({ source: root, output, platforms, components: ['base', 'a', 'build', ...plugins],
                publishAny: platform === 'darwin' });
        } finally {
            Object.defineProperty(process, 'platform', original);
        }
    };
    const artifacts = name => {
        const index = read(path.join(output, read(path.join(output, 'index.json')).versions['1.2.3'].index));
        return index.components[name].artifacts;
    };
    return { root, platforms, publish, artifacts, output };
}

test('a plugin whose only executable is filtered cannot supply an any archive to Windows', async t => {
    const { platforms, publish, artifacts, output } = await pluginPublishers(t);
    const component = 'platform-huawei';
    const unzip = 'huawei/node_modules/v-unzip/bin/unzip.exe';
    write(platforms, 'huawei/package.json', { contributes: { builder: { platform: 'huawei-quick-game' } } });
    write(platforms, unzip);
    write(platforms, 'huawei/node_modules/v-unzip/build/config.gypi');
    const mac = await publish('darwin', component);
    await publish('win32');
    const before = artifacts(component);
    assert.deepEqual(Object.keys(before), ['darwin-' + process.arch]);
    assert.ok(!(await entries(path.join(output, before['darwin-' + process.arch].file))).includes('packages/platforms/' + unzip));
    const win = await publish('win32', component);
    assert.equal(win.revision, mac.revision);
    const after = artifacts(component);
    assert.ok(!after.any);
    assert.ok((await entries(path.join(output, after['win32-' + process.arch].file))).includes('packages/platforms/' + unzip));
});

test('a filtered executable in a shared CLI dependency keeps its owning component host-specific', async t => {
    const { root, publish, artifacts, output } = await pluginPublishers(t);
    const unzip = 'node_modules/shared/node_modules/v-unzip/bin/unzip.exe';
    write(root, 'node_modules/shared/package.json', { name: 'shared', version: '3.2.1', dependencies: { 'v-unzip': '*' } });
    write(root, 'node_modules/shared/node_modules/v-unzip/package.json', { name: 'v-unzip', version: '1.1.0' });
    write(root, unzip);
    const mac = await publish('darwin');
    // Third-party packages, including this shared executable, ship in the companion component.
    assert.deepEqual(Object.keys(artifacts('a-deps')), ['darwin-' + process.arch]);
    assert.ok(artifacts('a').any);
    const win = await publish('win32');
    assert.equal(win.revision, mac.revision);
    assert.ok((await entries(path.join(output, artifacts('a-deps')['win32-' + process.arch].file))).includes(unzip));
});

test('republishing a plugin isolates old any archives and their installed receipts', async t => {
    const { root, output, platforms, publish, artifacts } = await pluginPublishers(t);
    const name = 'platform-huawei';
    write(platforms, 'huawei/package.json', { contributes: { builder: { platform: 'huawei-quick-game' } } });
    write(platforms, 'huawei/node_modules/v-unzip/bin/unzip.exe');
    // Reconstruct the revision of the old publisher. Portable bytes are unchanged
    // because it omitted unzip.exe on Mac and excluded the binary hash on Windows.
    const plan = await planCliComponents({ source: root, platforms });
    const files = [...plan.files, ...plan.components[name].files].filter(file => !plan.hostFiles.has(file.path));
    const portable = files.map(file => [file.path, crypto.createHash('sha256').update(file.content ?? fs.readFileSync(file.source)).digest('hex')])
        .sort(([a], [b]) => a < b ? -1 : 1);
    const old = crypto.createHash('sha256').update(JSON.stringify(portable)).update('\nplatform-lock:none').digest('hex');
    const index = '1.2.3/' + old.slice(0, 12) + '/index.json';
    const bytes = 'legacy portable archive';
    const any = { file: 'obsolete.tgz', bytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
    write(output, any.file, bytes);
    const legacy = { schemaVersion: 1, cliVersion: '1.2.3', revision: 'sha256:' + old,
        components: { [name]: { deps: [], artifacts: { any } } },
        platforms: { 'huawei-quick-game': name } };
    write(output, index, legacy);
    write(output, 'index.json', { profile: 'full', versions: { '1.2.3': { revision: legacy.revision, index } } });
    const updated = await publish('darwin', name);
    assert.notEqual(updated.revision, legacy.revision);
    assert.ok(!artifacts(name).any);
    assert.deepEqual(read(path.join(output, index)), legacy);
    assert.equal((await publish('win32', name)).revision, updated.revision);
});

test('standalone ADB ZIPs keep the same revision when Linux adds its original archive', async t => {
    const { platforms, publish, artifacts, output } = await pluginPublishers(t);
    const component = 'platform-honor';
    const file = 'honor/tools/honor-pack-tools.zip';
    write(platforms, 'honor/package.json', { contributes: { builder: { platform: 'honor' } } });
    const zip = new (require('jszip'))();
    for (const name of ['mac/adb', 'linux/adb', 'window/adb.exe']) zip.file('node_modules/adb-driver/bin/' + name, name);
    const original = await zip.generateAsync({ type: 'nodebuffer' });
    write(platforms, file);
    fs.writeFileSync(path.join(platforms, file), original);
    const mac = await publish('darwin', component);
    for (const platform of ['win32', 'linux']) assert.equal((await publish(platform, component)).revision, mac.revision);
    const variants = artifacts(component);
    assert.deepEqual(Object.keys(variants).sort(), ['darwin', 'linux', 'win32'].map(os => os + '-' + process.arch));
    const dest = temporary(t);
    await tar.extract({ file: path.join(output, variants['linux-' + process.arch].file), cwd: dest });
    assert.deepEqual(fs.readFileSync(path.join(dest, 'packages/platforms', file)), original);
});

test('PinK extras do not ship partial npm tool directories or claim they are reusable', async t => {
    const { root, output } = await fixture(t);
    const file = 'static/tools/manifest.json';
    const manifest = read(path.join(root, file));
    const expected = Object.keys(manifest).sort();
    const omitted = ['xiaomi-pack-tools', 'huawei-rpk-tools', 'quickgame-toolkit'];
    for (const dist of omitted) {
        const dir = 'static/tools/' + dist;
        const requiredFile = dist === 'huawei-rpk-tools' ? 'index.js' : 'package.json';
        const url = 'https://example.invalid/' + dist + '.zip';
        const sha256 = 'a'.repeat(64);
        write(root, dir + '/' + requiredFile, 'entry');
        write(root, dir + '/node_modules/dep/index.js', 'runtime');
        manifest[dist] = { url, sha256, installedSha256: await installedDigest(path.join(root, dir)) };
    }
    write(root, file, manifest);
    const summary = await packCliComponents({ source: root, output, profile: 'pink', preparedRelease: true });
    const dest = temporary(t);
    await tar.extract({ file: archiveOf(output, summary, 'extras', host), cwd: dest });
    assert.deepEqual(Object.keys(read(path.join(dest, file))).sort(), expected);
    for (const dist of omitted) assert.ok(!fs.existsSync(path.join(dest, 'static/tools', dist)));
    assert.deepEqual(read(path.join(root, file)), manifest);
});

test('standalone components and entry never import SDK loaders, including via --platforms', async t => {
    const { root, output } = await fixture(t);
    const plugins = path.join(root, 'packages/platforms');
    const manifest = { name: 'openpaas', cocosPlatformTargets: [host],
        contributes: { builder: { register: true, platform: 'openpaas', config: './loader/config.cjs' } } };
    write(plugins, 'sudv2/package.json', manifest);
    write(plugins, 'sudv2/loader/loader.cjs');
    write(plugins, 'sudv2/loader/' + host + '/platform-loader.node');
    write(plugins, 'sudv2/dist/config.ccc');
    const options = { source: root, output, profile: 'pink' };
    const result = await packCliComponents(options);
    assert.ok(!result.components.some(item => item.name === 'platform-sudv2'));
    assert.equal((await packCliEntry(options)).revision, result.revision);
    await assert.rejects(packCliComponents({ ...options, platforms: plugins }), /Cannot pack protected platform/);
    await assert.rejects(packCliEntry({ ...options, platforms: plugins }), /Cannot pack protected platform/);
    write(plugins, 'sudv2/package.json', { ...manifest, cocosPlatformKey: platformKey });
    await assert.rejects(packCliComponents({ ...options, platforms: plugins }), /Cannot pack protected platform/);
});

test('a locked platform loader cannot silently disappear from a release component', async t => {
    const { root } = await fixture(t);
    const platforms = temporary(t);
    const loader = 'sudv2@' + keyPartner + '/loader/' + host + '/platform-loader.node';
    write(platforms, 'sudv2@' + keyPartner + '/package.json', { name: 'sudv2', cocosPlatformKey: platformKey,
        contributes: { builder: { register: true, platform: 'openpaas' } } });
    write(platforms, loader, 'loader');
    const resolve = fs.promises.realpath;
    t.mock.method(fs.promises, 'realpath', async (file, ...args) => {
        if (file === path.join(platforms, loader)) throw Object.assign(new Error('loader is busy'), { code: 'EBUSY' });
        return resolve(file, ...args);
    });
    await assert.rejects(planCliComponents({ source: root, platforms, platformLockSha256: 'a'.repeat(64) }), { code: 'EBUSY' });
});

test('republishing into an older registry isolates SDK plugins from the entry and installed store', async t => {
    const { root, output } = await fixture(t);
    const options = { source: root, output, profile: 'pink', force: true };
    const plan = await planCliComponents({ source: root });
    // Before the isolation change the revision covered portable files alone.
    const portable = plan.files.filter(file => !plan.hostFiles.has(file.path))
        .map(file => [file.path, crypto.createHash('sha256').update(file.content || fs.readFileSync(file.source)).digest('hex')])
        .sort(([a], [b]) => a < b ? -1 : 1);
    const old = crypto.createHash('sha256').update(JSON.stringify(portable)).digest('hex');
    const oldIndex = '1.2.3/' + old.slice(0, 12) + '/index.json';
    const legacy = { revision: 'sha256:' + old, components: { 'platform-sudv2': { deps: [], artifacts: {} } },
        platforms: { openpaas: 'platform-sudv2' } };
    write(output, oldIndex, legacy);
    write(output, 'index.json', { profile: 'full', versions: { '1.2.3': { revision: legacy.revision, index: oldIndex } } });
    const result = await packCliComponents(options);
    const entry = await packCliEntry(options);
    const active = read(path.join(output, 'index.json')).versions['1.2.3'];
    assert.notEqual(active.index, oldIndex);
    assert.equal(active.revision, result.revision);
    assert.equal(entry.revision, result.revision);
    const index = read(path.join(output, active.index));
    assert.equal(index.components['platform-sudv2'], undefined);
    assert.equal(index.platforms.openpaas, undefined);
    assert.deepEqual(read(path.join(output, oldIndex)), legacy);

    Object.assign(index.components, legacy.components);
    Object.assign(index.platforms, legacy.platforms);
    write(output, active.index, index);
    await assert.rejects(packCliComponents(options), /Unexpected platform component platform-sudv2/);
    await assert.rejects(packCliEntry(options), /Unexpected platform component platform-sudv2/);
    delete index.components['platform-sudv2'];
    index.platforms.openpaas = 'build';
    write(output, active.index, index);
    await assert.rejects(packCliComponents(options), /Unexpected platform mapping for openpaas/);
});

test('a release produces one ZIP with the npm entry and the full component registry', async t => {
    const { root } = await fixture(t);
    const output = temporary(t);
    const source = path.join(output, 'cocos-cli-test');
    fs.renameSync(root, source);
    const releaseVersion = '1.2.3-beta.6';
    await require('../release-version').stampReleaseVersion(source, releaseVersion);
    write(source, 'static/web/editor-extends.bundle.js', 'left over from a previous build');
    write(source, 'static/web/scene-bundle.js', 'left over from a previous build');
    const toolPath = `static/tools/cmft/${cmftFile()}`;
    const signedBytes = 'signed cmft';
    write(source, toolPath, signedBytes);
    t.mock.method(ToolDownloader.prototype, 'processTool', () => assert.fail('A prepared release must not replace tools'));
    const { packReleaseCliComponents } = require('../release-cli-components');
    write(source, 'packages/platforms/sdk-only/package.json', {
        name: 'sdk-only', contributes: { builder: { register: true, platform: 'sdk-only' } },
    });
    t.mock.method(require('../republish-platform-npm.cjs'), 'republishPlatformNpm', () => assert.fail('CDN-only packaging cannot publish'));
    t.mock.method(require('../release-platform-npm.cjs'), 'preparePlatformNpmFiles', async options => {
        assert.equal(options.npmComponents, true);
        assert.equal(options.releaseLockSha256, '');
        return { metadata: { installPlatformDependencies: [], platformReleaseLockSha256: 'a'.repeat(64) }, files: [
            { path: 'packages/platforms/sudv2/package.json', mode: 0o644, content: JSON.stringify({
                name: 'sudv2', cocosPlatformKey: platformKey, contributes: { builder: { register: true, platform: 'openpaas' } },
            }) },
        ] };
    });
    assert.equal(await packReleaseCliComponents({ releaseDir: source }), undefined);
    assert.equal(await packReleaseCliComponents({ releaseDir: source, zipFile: source + '.zip' }), undefined);
    const outputs = [];
    const layout = path.join(source, 'layout');
    fs.mkdirSync(layout);
    const registryUrls = { registry: 'https://cdn.example.test/cli-registry/', engineRegistry: 'https://cdn.example.test/engine-registry/' };
    const { zipFile } = await packReleaseCliComponents({
        releaseDir: source, zipFile: source + '.zip',
    }, { platformSource: { downloadBase: 'https://cdn.example.test/' }, outputs, layout, registryUrls });
    assert.equal(zipFile, source + '-npm-components.zip');
    assert.deepEqual(outputs, [zipFile]);
    assert.deepEqual(fs.readdirSync(output).sort(), [path.basename(source), path.basename(zipFile)].sort());

    const zip = await require('jszip').loadAsync(fs.readFileSync(zipFile));
    const registry = JSON.parse(await zip.file('index.json').async('string'));
    const index = JSON.parse(await zip.file(registry.versions[releaseVersion].index).async('string'));
    assert.equal(index.cliVersion, releaseVersion);
    assert.deepEqual(read(path.join(layout, 'cli-registry/index.json')), registry);
    assert.deepEqual(read(path.join(layout, 'cli-registry', registry.versions[releaseVersion].index)), index);
    assert.equal(registry.profile, 'full');
    assert.deepEqual(Object.keys(index.components).sort(), ['a', 'a-deps', 'base', 'base-deps', 'build', 'build-deps', 'c', 'extras', 'extras-deps']);
    assert.deepEqual(index.partners, { [keyPartner]: { components: index.partners[keyPartner].components, platforms: { openpaas: partnerComponent } } });
    assert.deepEqual(Object.keys(index.partners[keyPartner].components), [partnerComponent]);
    assert.equal(index.platforms['sdk-only'], undefined);
    assert.ok(index.components.base.artifacts.any);
    assert.ok(index.components.c.artifacts[host]);
    for (const { artifacts } of [...Object.values(index.components), ...Object.values(index.partners[keyPartner].components)]) {
        for (const artifact of Object.values(artifacts)) {
            assert.equal(crypto.createHash('sha256').update(await zip.file(artifact.file).async('nodebuffer')).digest('hex'), artifact.sha256);
        }
    }
    const entry = path.join(output, 'entry.tgz');
    const entryPack = `npm/cocos-cli-${releaseVersion}.tgz`;
    fs.writeFileSync(entry, await zip.file(entryPack).async('nodebuffer'));
    assert.deepEqual(fs.readFileSync(path.join(layout, entryPack)), fs.readFileSync(entry));
    const installed = path.join(output, 'installed');
    fs.mkdirSync(installed);
    await tar.extract({ file: entry, cwd: installed });
    const marker = read(path.join(installed, 'package/cli-entry.json'));
    assert.equal(marker.revision, index.revision);
    assert.equal(marker.registry, registryUrls.registry);
    assert.equal(marker.engineRegistry, registryUrls.engineRegistry);
    assert.equal(read(path.join(installed, 'package/package.json')).version, releaseVersion);
    const tools = path.join(output, 'tools.tgz');
    fs.writeFileSync(tools, await zip.file(index.components.c.artifacts[host].file).async('nodebuffer'));
    await tar.extract({ file: tools, cwd: installed });
    assert.equal(fs.readFileSync(path.join(installed, toolPath), 'utf8'), signedBytes);
    assert.equal(fs.readFileSync(path.join(source, toolPath), 'utf8'), signedBytes);
});

test('macOS components preserve signed tools, restore executable bits and notarize all native files before packing', async t => {
    const { root } = await fixture(t);
    const { packReleaseCliComponents } = require('../release-cli-components');
    const loader = 'loader/' + host + '/platform-loader.node';
    const prefix = 'packages/platforms/sudv2/';
    const macho = Buffer.alloc(32);
    macho.writeUInt32BE(0xcffaedfe);
    macho.writeUInt32LE(8, 12);
    const tool = 'tools/sud-package-sign-tool';
    const unsignedTool = 'tools/convert';
    const dylib = 'tools/libhelper.dylib';
    const vendor = Buffer.from(macho);
    vendor.writeUInt32LE(2, 12);
    const executable = Buffer.concat([vendor, Buffer.from('convert')]);
    const library = Buffer.from(macho);
    library.writeUInt32LE(6, 12);
    const toolZip = new (require('jszip'))();
    toolZip.file('bin/helper', executable);
    const archivedTool = 'tools/platform-tools.zip';
    const toolBytes = await toolZip.generateAsync({ type: 'nodebuffer' });
    const chmod = t.mock.method(fs.promises, 'chmod');
    const wechat = 'packages/platforms/wechat/';
    let wechatLoader = Buffer.from('not Mach-O');
    t.mock.method(require('../release-platform-npm.cjs'), 'preparePlatformNpmFiles', async () => ({
        metadata: { installPlatformDependencies: [], platformReleaseLockSha256: 'e'.repeat(64),
            protectedPlatforms: [{ name: 'sudv2' }, { name: 'wechat' }] },
        files: [
            { path: wechat + 'package.json', mode: 0o644, content: JSON.stringify({
                name: 'wechat', cocosPlatformKey: { ...platformKey, platformCode: 'wechatgame' },
                contributes: { builder: { register: true, platform: 'wechatgame' } },
            }) },
            { path: wechat + loader, mode: 0o644, content: wechatLoader },
            { path: prefix + 'package.json', mode: 0o644, content: JSON.stringify({
                name: 'sudv2', cocosPlatformKey: platformKey, contributes: { builder: { register: true, platform: 'openpaas' } },
            }) },
            { path: prefix + loader, mode: 0o755, content: macho },
            { path: prefix + tool, mode: 0o644, content: vendor },
            { path: prefix + unsignedTool, mode: 0o644, content: executable },
            { path: prefix + dylib, mode: 0o644, content: library },
            { path: prefix + archivedTool, mode: 0o644, content: toolBytes },
        ],
    }));
    for (const key of ['APPLE_ID', 'APPLE_PASSWORD', 'APPLE_TEAM_ID']) {
        const previous = process.env[key];
        t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
        process.env[key] = 'fixture';
    }
    const archive = root + '-npm-components.zip';
    t.after(() => fs.rmSync(archive, { force: true }));
    const signed = Buffer.concat([macho, Buffer.from('signed')]);
    const signedLibrary = Buffer.concat([library, Buffer.from('signed')]);
    const signedTool = Buffer.concat([executable, Buffer.from('signed')]);
    const child = require('node:child_process');
    const exec = child.execFileSync;
    t.mock.method(child, 'execFileSync', (cmd, args, options) => {
        if (cmd !== 'codesign') return exec(cmd, args, options);
        fs.appendFileSync(args.at(-1), 'signed');
    });
    let status = 'Invalid';
    const submissions = [];
    const spawn = child.spawnSync;
    t.mock.method(child, 'spawnSync', (cmd, args, options) => {
        if (cmd === 'codesign') {
            const bytes = fs.readFileSync(args.at(-1));
            const valid = [vendor, signed, signedLibrary, signedTool].some(expected => expected.equals(bytes));
            return { status: valid ? 0 : 1, stderr: 'Authority=Developer ID Application: Test' };
        }
        if (cmd !== 'xcrun') return spawn(cmd, args, options);
        assert.deepEqual(args.slice(0, 2), ['notarytool', 'submit']);
        assert.ok(args.includes('--wait'));
        submissions.push(fs.readFileSync(args[2]));
        assert.ok(!fs.existsSync(archive));
        return { status: 0, stdout: JSON.stringify({ status }) };
    });
    const pack = () => packReleaseCliComponents({ releaseDir: root, zipFile: root + '.zip' },
        { platformSource: { identity: 'fixture', notarize: true, upload: true } });
    await assert.rejects(pack(), /No Mach-O loader found in the macOS npm package wechat@cocos-cli/);
    assert.equal(submissions.length, 0);
    wechatLoader = macho;
    await assert.rejects(pack(), /notarytool status: Invalid/);
    assert.ok(!fs.existsSync(archive));
    status = 'Accepted';
    await pack();
    assert.equal(submissions.length, 2);
    const submission = await require('jszip').loadAsync(submissions[1]);
    assert.ok(chmod.mock.calls.some(({ arguments: [file, mode] }) =>
        file.endsWith('sud-package-sign-tool') && (mode & 0o111) === 0o111));
    const zip = await require('jszip').loadAsync(fs.readFileSync(archive));
    const registry = JSON.parse(await zip.file('index.json').async('string'));
    const index = JSON.parse(await zip.file(registry.versions['1.2.3'].index).async('string'));
    const file = index.partners[keyPartner].components[partnerComponent].artifacts[host].file;
    const dest = temporary(t);
    const plugin = path.join(dest, 'plugin.tgz');
    fs.writeFileSync(plugin, await zip.file(file).async('nodebuffer'));
    await tar.extract({ file: plugin, cwd: dest });
    for (const [name, expected] of [[loader, signed], [tool, vendor], [unsignedTool, signedTool], [dylib, signedLibrary]]) {
        assert.deepEqual(await submission.file('sudv2@' + keyPartner + '/' + name).async('nodebuffer'), expected);
        // A mocked signing identity exercises notarization on Windows too.
        // The actual Windows component still must not contain Mac tools.
        const packaged = path.join(dest, partnerPrefix + name);
        if (process.platform === 'win32' && name !== loader) assert.ok(!fs.existsSync(packaged));
        else assert.deepEqual(fs.readFileSync(packaged), expected);
    }
    const packedTools = await require('jszip').loadAsync(fs.readFileSync(path.join(dest, partnerPrefix + archivedTool)));
    const submitted = submission.file(/\/helper$/);
    assert.equal(submitted.length, 1);
    assert.deepEqual(await submitted[0].async('nodebuffer'), signedTool);
    assert.deepEqual(await packedTools.file('bin/helper').async('nodebuffer'), signedTool);
    const wechatFile = index.partners[keyPartner].components['platform-wechat-' + keyPartner].artifacts[host].file;
    fs.writeFileSync(plugin, await zip.file(wechatFile).async('nodebuffer'));
    await tar.extract({ file: plugin, cwd: dest });
    assert.deepEqual(await submission.file('wechat@' + keyPartner + '/' + loader).async('nodebuffer'), signed);
    assert.deepEqual(fs.readFileSync(path.join(dest, 'packages/platforms/wechat@' + keyPartner, loader)), signed);
    if (process.platform !== 'win32') assert.ok(fs.statSync(path.join(dest, partnerPrefix + tool)).mode & 0o111);
});

test('the npm release packs every freshly published platform instead of reusing SDK plugins', {
    skip: process.platform === 'darwin' ? 'this fixture does not have a Developer ID certificate' : false,
}, async t => {
    const { root } = await fixture(t);
    write(root, 'packages/platforms/WeChat/package.json', { name: 'wx', contributes: { builder: { register: true, platform: 'wechatgame' } } });
    const { packReleaseCliComponents, resolveNpmComponentsSource } = require('../release-cli-components');
    const protection = require('../republish-platform-npm.cjs');
    const platformNpm = require('../release-platform-npm.cjs');
    const env = { GITHUB_RUN_ID: '9001', GITHUB_RUN_ATTEMPT: '3', COCOS_PLATFORM_PROTECTION_REPO: 'fixture',
        DOWNLOAD_BASE_URL: 'https://cdn.example.test/' };
    for (const [name, value] of Object.entries(env)) {
        const previous = process.env[name];
        t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
        process.env[name] = value;
    }
    let releaseLockSha256 = 'c'.repeat(64);
    let expectedReleaseId = 'cli-9001-3';
    const publish = t.mock.method(protection, 'republishPlatformNpm', async (cwd, repo, { npmReleaseId }) => {
        assert.equal(cwd, root);
        assert.equal(repo, 'fixture');
        assert.equal(npmReleaseId, expectedReleaseId);
        return releaseLockSha256;
    });
    const loaderPath = 'packages/platforms/sudv2/loader/' + host + '/platform-loader.node';
    const configPath = 'packages/platforms/sudv2/dist/config.ccc';
    const wechatPath = 'packages/platforms/wechat/dist/config.ccc';
    const load = t.mock.method(platformNpm, 'preparePlatformNpmFiles', async options => {
        assert.equal(options.npmReleaseId, expectedReleaseId);
        assert.equal(options.releaseLockSha256, releaseLockSha256);
        assert.equal(options.downloadBase, 'https://cdn.example.test/npm/v1/npm/fat/');
        assert.equal(options.npmComponents, true);
        return { metadata: { installPlatformDependencies: [], platformReleaseLockSha256: releaseLockSha256 }, files: [
            { path: 'packages/platforms/sudv2/package.json', mode: 0o644, content: JSON.stringify({
                name: 'sudv2', cocosPlatformKey: { ...platformKey, releaseId: expectedReleaseId },
                os: [process.platform], cpu: [process.arch], contributes: { builder: { register: true, platform: 'openpaas' } },
            }) },
            { path: 'packages/platforms/sudv2/loader/loader.cjs', mode: 0o644, content: 'module.exports = () => {};' },
            { path: loaderPath, mode: 0o755, content: Buffer.from('published loader') },
            { path: configPath, mode: 0o644, content: Buffer.from(expectedReleaseId) },
            { path: 'packages/platforms/wechat/package.json', mode: 0o644, content: JSON.stringify({
                name: 'wechat', cocosPlatformKey: { ...platformKey, platformCode: 'wechatgame', releaseId: expectedReleaseId },
                contributes: { builder: { register: true, platform: 'wechatgame' },
                    pinkBuildPlatforms: [{ platform: 'wechatgame', editorHooks: './loader/pink-2.cjs' }] },
            }) },
            { path: 'packages/platforms/wechat/loader/pink-2.cjs', mode: 0o644, content: 'editor' },
            { path: 'packages/platforms/wechat/package.nls.zh.json', mode: 0o644, content: '{}' },
            { path: 'packages/platforms/wechat/loader/' + host + '/platform-loader.node', mode: 0o755, content: Buffer.from('wechat loader') },
            { path: wechatPath, mode: 0o644, content: Buffer.from('wechat-' + expectedReleaseId) },
        ] };
    });
    const platformSource = resolveNpmComponentsSource({ npmPlatforms: true });
    const pack = () => packReleaseCliComponents({ releaseDir: root, zipFile: root + '.zip' }, { platformSource, root });
    const { zipFile } = await pack();
    t.after(() => fs.rmSync(zipFile, { force: true }));
    assert.equal(publish.mock.callCount(), 1);
    assert.equal(load.mock.callCount(), 1);
    const zip = await require('jszip').loadAsync(fs.readFileSync(zipFile));
    const registry = JSON.parse(await zip.file('index.json').async('string'));
    const index = JSON.parse(await zip.file(registry.versions['1.2.3'].index).async('string'));
    assert.equal(index.platforms.openpaas, undefined);
    assert.equal(index.partners[keyPartner].platforms.openpaas, partnerComponent);
    assert.equal(index.platforms.wechatgame, undefined);
    assert.equal(index.partners[keyPartner].platforms.wechatgame, 'platform-wechat-' + keyPartner);
    const wechat = index.partners[keyPartner].components['platform-wechat-' + keyPartner].artifacts[host];
    const wxArchive = path.join(temporary(t), 'wechat.tgz');
    fs.writeFileSync(wxArchive, await zip.file(wechat.file).async('nodebuffer'));
    const wxFiles = await entries(wxArchive);
    for (const file of ['loader/pink-2.cjs', 'package.nls.zh.json']) {
        assert.ok(wxFiles.includes('packages/platforms/wechat@' + keyPartner + '/' + file));
    }
    const artifact = index.partners[keyPartner].components[partnerComponent].artifacts[host];
    const plugin = path.join(temporary(t), 'plugin.tgz');
    const bytes = await zip.file(artifact.file).async('nodebuffer');
    assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), artifact.sha256);
    fs.writeFileSync(plugin, bytes);
    const files = await entries(plugin);
    assert.ok(files.includes(inPartnerDirectory(loaderPath)));
    assert.ok(files.includes(partnerPrefix + 'loader/loader.cjs'));
    assert.ok(fs.existsSync(path.join(root, 'packages/platforms/WeChat/package.json')));

    const store = temporary(t);
    const installFromZip = async archive => {
        const registryDir = temporary(t);
        for (const file of archive.filter((name, entry) => !entry.dir)) {
            const destination = path.join(registryDir, file.name);
            fs.mkdirSync(path.dirname(destination), { recursive: true });
            fs.writeFileSync(destination, await file.async('nodebuffer'));
        }
        const entryRoot = temporary(t);
        await tar.extract({ file: path.join(registryDir, 'npm/cocos-cli-1.2.3.tgz'), cwd: entryRoot, strip: 1 });
        const { resolveCliInstall, ensurePlatformComponents } = manager();
        const install = resolveCliInstall(entryRoot, { COCOS_CLI_REGISTRY: registryDir, COCOS_CLI_STORE: store });
        await ensurePlatformComponents('openpaas', install);
        assert.equal(fs.readFileSync(path.join(install.root, inPartnerDirectory(configPath)), 'utf8'), expectedReleaseId);
        await ensurePlatformComponents('wechatgame', install);
        assert.equal(fs.readFileSync(path.join(install.root, wechatPath.replace('wechat/', 'wechat@' + keyPartner + '/')), 'utf8'), 'wechat-' + expectedReleaseId);
        return install;
    };
    const first = built ? await installFromZip(zip) : undefined;

    fs.unlinkSync(zipFile);
    process.env.GITHUB_RUN_ATTEMPT = '4';
    expectedReleaseId = 'cli-9001-4';
    releaseLockSha256 = 'd'.repeat(64);
    assert.equal((await pack()).zipFile, zipFile);
    assert.equal(publish.mock.callCount(), 2);
    assert.equal(load.mock.callCount(), 2);
    const updatedZip = await require('jszip').loadAsync(fs.readFileSync(zipFile));
    const updatedRegistry = JSON.parse(await updatedZip.file('index.json').async('string'));
    const updatedIndex = JSON.parse(await updatedZip.file(updatedRegistry.versions['1.2.3'].index).async('string'));
    assert.notEqual(updatedIndex.revision, index.revision);
    if (first) assert.notEqual((await installFromZip(updatedZip)).root, first.root);
});

test('packing gives every file to one component, and every installed package to the component that refers to it', needsBuild, async t => {
    const { root, output } = await fixture(t);
    const summary = await packCliComponents({ source: root, output, registry: 'https://example.test/cli' });
    const tag = summary.revision.slice('sha256:'.length, 'sha256:'.length + 12);
    const directory = path.join(output, '1.2.3', tag);
    const index = read(path.join(directory, 'index.json'));
    assert.equal(index.revision, summary.revision);
    assert.deepEqual(index.platforms, { web: 'build' });
    // 组件的第三方包另成一个 <组件>-deps，组件依赖它；c 没有自己的第三方包
    assert.deepEqual(Object.fromEntries(Object.entries(index.components).map(([name, component]) => [name, component.deps])), {
        base: ['base-deps'], 'base-deps': [], a: ['a-deps', 'base'], 'a-deps': [], build: ['a', 'build-deps'], 'build-deps': [],
        c: ['a'], extras: ['extras-deps'], 'extras-deps': [],
    });
    assert.deepEqual(Object.keys(index.components), ['base', 'base-deps', 'a', 'a-deps', 'build', 'build-deps', 'c', 'extras', 'extras-deps']);
    assert.deepEqual(read(path.join(directory, 'packages.json')), {
        base: [], 'base-deps': ['node_modules/commander', 'node_modules/tar'], // 入口和 a 都用 commander：归到两者共同依赖的 base
        a: [], 'a-deps': ['node_modules/deep', 'node_modules/shared'], // build 和 c 都用 shared，deep 跟着 shared
        build: [], 'build-deps': ['node_modules/native', 'node_modules/only-build'],
        c: [],
        extras: [], 'extras-deps': ['node_modules/unused'],
    });
    // 有原生模块或工具的组件按机器发布
    assert.deepEqual(Object.fromEntries(Object.entries(index.components).map(([name, component]) => [name, Object.keys(component.artifacts)])), {
        base: ['any'], 'base-deps': ['any'], a: ['any'], 'a-deps': ['any'], build: ['any'], 'build-deps': [host],
        c: [host], extras: [host], 'extras-deps': ['any'],
    });
    assert.deepEqual(await entries(archiveOf(output, summary, 'c', host)), ['dist/c/index.js', `static/tools/cmft/${cmftFile()}`]);
    const baseArchive = archiveOf(output, summary, 'base');
    const base = await entries(baseArchive);
    for (const file of ['package.json', 'dist/cli.js', 'dist/entry/cli.js', 'dist/entry/cli.d.ts', 'dist/core/packs/packs.json', 'workflow/engine-parts.js']) assert.ok(base.includes(file), file);
    assert.ok(!base.some(file => file.startsWith('node_modules/')));
    assert.ok((await entries(archiveOf(output, summary, 'base-deps'))).includes('node_modules/tar/index.js'));
    const digests = from => Object.fromEntries(Object.entries(from.components).map(([name, component]) => [name, Object.values(component.artifacts)[0].digest]));
    for (const digest of Object.values(digests(index))) assert.match(digest, /^sha256:[0-9a-f]{64}$/);
    const artifact = index.components.base.artifacts.any;
    assert.match(artifact.file, new RegExp(`^1\\.2\\.3/${tag}/base-[0-9a-f]{16}\\.tgz$`));
    assert.equal(artifact.file, `1.2.3/${tag}/base-${artifact.sha256.slice(0, 16)}.tgz`);
    assert.equal(artifact.files, base.length);
    assert.equal(artifact.sha256, crypto.createHash('sha256').update(fs.readFileSync(baseArchive)).digest('hex'));
    assert.deepEqual(read(path.join(output, 'index.json')), { schemaVersion: 1, profile: 'full', latest: '1.2.3', versions: { '1.2.3': { revision: summary.revision, index: `1.2.3/${tag}/index.json` } } });

    // npm 入口由 pack:cli-entry 单独打，不挂在组件打包上
    const entrySummary = await packCliEntry({ source: root, output, registry: 'https://example.test/cli' });
    assert.equal(entrySummary.revision, summary.revision);
    assert.equal(entrySummary.entry.file, path.join(output, 'npm', 'cocos-cli-1.2.3.tgz'));
    assert.deepEqual(await entries(entrySummary.entry.file), ['package/', 'package/cli-entry.json', 'package/dist/', 'package/dist/entry/', 'package/dist/entry/cli.js', 'package/dist/entry/commands.json', 'package/dist/entry/catalog.json', 'package/dist/entry/store.js', 'package/package.json'].sort());
    const unpacked = path.join(root, 'unpacked');
    fs.mkdirSync(unpacked);
    await tar.extract({ file: entrySummary.entry.file, cwd: unpacked });
    assert.deepEqual(read(path.join(unpacked, 'package/cli-entry.json')), { schemaVersion: 1, cliVersion: '1.2.3', revision: summary.revision, registry: 'https://example.test/cli' });
    const manifest = read(path.join(unpacked, 'package/package.json'));
    assert.deepEqual(manifest.bin, { cocos: './dist/entry/cli.js' });
    assert.deepEqual(manifest.dependencies, { commander: '3.2.1', tar: '3.2.1' });
    // 换一个包名发布：包名和命令名跟着换，包有自己的版本号，标记里带上引擎下载源
    const renamed = await packCliEntry({ source: root, output, registry: 'https://example.test/cli', engineRegistry: 'https://example.test/engines', name: 'other', packageVersion: '0.0.1' });
    assert.equal(renamed.entry.file, path.join(output, 'npm', 'other-0.0.1.tgz'));
    fs.rmSync(unpacked, { recursive: true });
    fs.mkdirSync(unpacked);
    await tar.extract({ file: renamed.entry.file, cwd: unpacked });
    assert.deepEqual(read(path.join(unpacked, 'package/cli-entry.json')),
        { schemaVersion: 1, cliVersion: '1.2.3', revision: summary.revision, registry: 'https://example.test/cli', engineRegistry: 'https://example.test/engines', command: 'other' });
    const other = read(path.join(unpacked, 'package/package.json'));
    assert.deepEqual(other, { name: 'other', version: '0.0.1', license: 'MIT', bin: { other: './dist/entry/cli.js' }, dependencies: { commander: '3.2.1', tar: '3.2.1' } });

    // 修订号没变：已有的压缩包不重写
    const before = fs.statSync(baseArchive).mtimeMs;
    const again = await packCliComponents({ source: root, output });
    assert.equal(again.revision, summary.revision);
    assert.ok(again.components.every(component => component.kept));
    assert.equal(fs.statSync(baseArchive).mtimeMs, before);
    // 与机器无关的内容变了，修订号就变，放进另一个目录
    write(root, 'dist/a/index.js', "require('commander'); // changed");
    const changed = await packCliComponents({ source: root, output });
    assert.notEqual(changed.revision, summary.revision);
    assert.ok(fs.existsSync(path.join(directory, 'index.json')));
    // 内容摘要只跟着内容变：改了 a 的代码，只有 a 的摘要变了
    const changedIndex = read(path.join(output, '1.2.3', changed.revision.slice('sha256:'.length, 'sha256:'.length + 12), 'index.json'));
    const [beforeDigests, afterDigests] = [digests(index), digests(changedIndex)];
    assert.deepEqual(Object.keys(afterDigests).filter(name => afterDigests[name] !== beforeDigests[name]), ['a']);
});

test('non-mac publishers skip any and only add host artifacts into the same index', needsBuild, async t => {
    const { root, output } = await fixture(t);
    await packCliComponentsImpl({ source: root, output, publishAny: true });
    const tag = (await packCliComponentsImpl({ source: root, output, publishAny: true })).revision.slice('sha256:'.length, 'sha256:'.length + 12);
    const indexFile = path.join(output, '1.2.3', tag, 'index.json');
    const before = read(indexFile);
    assert.deepEqual(Object.keys(before.components.base.artifacts), ['any']);
    assert.deepEqual(Object.keys(before.components['build-deps'].artifacts), [host]);

    const hostOnly = await packCliComponentsImpl({ source: root, output, publishAny: false });
    assert.ok(hostOnly.components.filter(c => c.artifact === 'any').every(c => c.skipped && /darwin/.test(c.skipped)));
    assert.ok(hostOnly.components.filter(c => c.artifact === host).every(c => c.kept || c.sha256));
    const after = read(indexFile);
    assert.deepEqual(after.components.base.artifacts.any, before.components.base.artifacts.any);
    assert.deepEqual(Object.keys(after.components['build-deps'].artifacts), [host]);
});

test('a host-only publisher refuses a revision whose portable archives were never published and writes nothing', needsBuild, async t => {
    const { root, output } = await fixture(t);
    await assert.rejects(packCliComponentsImpl({ source: root, output, publishAny: false }), /no portable archive for .*base.*publish there first/i);
    assert.deepEqual(fs.readdirSync(output), []);

    // 另一台机器发布过这个版本，但这台机器打出来的不是同一份内容：说出已发布的修订号，不新开目录
    const published = await packCliComponentsImpl({ source: root, output, publishAny: true });
    write(root, 'dist/a/index.js', "require('commander'); // built from something else");
    const before = fs.readdirSync(path.join(output, '1.2.3'));
    await assert.rejects(
        packCliComponentsImpl({ source: root, output, publishAny: false }),
        new RegExp(`already has 1\\.2\\.3 under revision ${revisionTag(published)}`),
    );
    assert.deepEqual(fs.readdirSync(path.join(output, '1.2.3')), before);
    assert.equal(read(path.join(output, 'index.json')).versions['1.2.3'].revision, published.revision);
});

test('a revision is not started without the runtime, whichever components the run names', needsBuild, async t => {
    const { root, output } = await fixture(t);
    const published = await packCliComponentsImpl({ source: root, output, publishAny: true, components: ['base', 'extras'] });
    const registryFile = path.join(output, 'index.json');
    // A machine that adds its own archive of a component without dependencies to the published revision: fine.
    const added = await packCliComponentsImpl({ source: root, output, publishAny: false, components: ['extras'] });
    assert.equal(added.revision, published.revision);
    const text = fs.readFileSync(registryFile, 'utf8');

    // The same from a checkout that is not the published one. No portable component is named, so nothing else notices:
    // it would start a revision that holds extras alone and point the registry at it.
    write(root, 'dist/a/index.js', "require('commander'); // built from something else");
    await assert.rejects(packCliComponentsImpl({ source: root, output, publishAny: false, components: ['extras'] }),
        new RegExp(`Revision [0-9a-f]{12} of CLI 1\\.2\\.3 has no portable archive for extras-deps in [\\s\\S]*`
            + `This registry already has 1\\.2\\.3 under revision ${revisionTag(published)}, so this machine is not packing the same files`));
    // The machine that publishes the portable archives is held to the same.
    await assert.rejects(packCliComponentsImpl({ source: root, output, publishAny: true, components: ['extras'] }),
        /has no runtime in [\s\S]*Publish the component that holds the runtime first, or together with these/);
    assert.equal(fs.readFileSync(registryFile, 'utf8'), text);
    assert.deepEqual(fs.readdirSync(path.join(output, '1.2.3')), [revisionTag(published)]);
    assert.equal(fs.existsSync(path.join(output, '.publish.lock')), false);

    // With the runtime the new revision starts, and the registry points at it.
    const next = await packCliComponentsImpl({ source: root, output, publishAny: true, components: ['base', 'extras'] });
    assert.notEqual(next.revision, published.revision);
    assert.equal(read(registryFile).versions['1.2.3'].revision, next.revision);

    // A machine that is still on the earlier checkout adds its archive there. The registry goes on pointing at the later one.
    write(root, 'dist/a/index.js', "require('commander');");
    const late = await packCliComponentsImpl({ source: root, output, publishAny: false, components: ['extras'], force: true });
    assert.equal(late.revision, published.revision);
    assert.equal(read(registryFile).versions['1.2.3'].revision, next.revision);
    // Publishing the runtime of the earlier one again moves it back: that is a release of that revision.
    await packCliComponentsImpl({ source: root, output, publishAny: true, components: ['base'] });
    assert.equal(read(registryFile).versions['1.2.3'].revision, published.revision);
});

test('a registry is public or full as a whole: the other profile does not start a new revision in it', needsBuild, async t => {
    const { root, output } = await fixture(t);
    const pub = path.join(output, 'public');
    const full = path.join(output, 'full');
    const first = await packCliComponents({ source: root, output: pub, profile: 'public', publicComponents: PUBLIC_FIXTURE });
    await packCliComponents({ source: root, output: full });
    assert.equal(read(path.join(pub, 'index.json')).profile, 'public');
    assert.equal(read(path.join(full, 'index.json')).profile, 'full');

    // The CLI changes: a new revision, which has no index in either registry yet.
    write(root, 'dist/a/index.js', "require('commander'); // changed");
    const state = directory => [fs.readFileSync(path.join(directory, 'index.json'), 'utf8'), fs.readdirSync(path.join(directory, '1.2.3'))];
    const before = { pub: state(pub), full: state(full) };
    const publicOne = /public[\\/]index\.json was published with --profile public, and this run is without it[\s\S]*Nothing was written/;
    await assert.rejects(packCliComponents({ source: root, output: pub }), publicOne);
    await assert.rejects(packCliComponents({ source: root, output: pub, profile: 'pink', components: ['base', 'extras'] }), publicOne);
    await assert.rejects(packCliComponents({ source: root, output: full, profile: 'public', publicComponents: PUBLIC_FIXTURE }),
        /full[\\/]index\.json was published without --profile public, and this run is with it[\s\S]*Nothing was written/);
    assert.deepEqual(state(pub), before.pub);
    assert.deepEqual(state(full), before.full);

    // A registry whose root index does not say (written before the profile was recorded there): its revisions say.
    for (const directory of [pub, full]) {
        const registry = read(path.join(directory, 'index.json'));
        delete registry.profile;
        write(directory, 'index.json', registry);
    }
    await assert.rejects(packCliComponents({ source: root, output: pub }),
        new RegExp(`${revisionTag(first)}[\\\\/]index\\.json was published with --profile public, and this run is without it`));
    await assert.rejects(packCliComponents({ source: root, output: full, profile: 'public', publicComponents: PUBLIC_FIXTURE }),
        /index\.json was published without --profile public, and this run is with it[\s\S]*An index written before the profile was recorded counts as the full one/);
    assert.deepEqual(fs.readdirSync(path.join(pub, '1.2.3')), before.pub[1]);
    assert.deepEqual(fs.readdirSync(path.join(full, '1.2.3')), before.full[1]);

    // The same profile starts the new revision, and the root index records the profile again.
    const next = await packCliComponents({ source: root, output: pub, profile: 'public', publicComponents: PUBLIC_FIXTURE });
    assert.notEqual(next.revision, first.revision);
    assert.equal(read(path.join(pub, 'index.json')).profile, 'public');
    assert.equal(fs.readdirSync(path.join(pub, '1.2.3')).length, 2);
    await packCliComponents({ source: root, output: full });
    assert.equal(read(path.join(full, 'index.json')).profile, 'full');
});

test('a checkout whose line endings git converted is refused instead of publishing under its own revision', needsBuild, async t => {
    const { root, output } = await fixture(t);
    const git = (...args) => {
        const result = spawnSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8' });
        assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
        return result.stdout;
    };
    const tracked = ['workflow/engine-path.js', 'workflow/utils.js'];
    for (const file of tracked) write(root, file, `// ${file}\nmodule.exports = {};\n`);
    const checkout = () => {
        for (const file of tracked) fs.rmSync(path.join(root, file));
        git('checkout', '--', ...tracked);
    };
    git('init', '-q');
    git('config', 'core.autocrlf', 'false');
    git('add', ...tracked);
    git('commit', '-q', '-m', 'release files');
    const committed = await packCliComponents({ source: root, output });

    // 同一个提交，按 Git for Windows 的默认设置重新 checkout
    git('config', 'core.autocrlf', 'true');
    checkout();
    assert.match(fs.readFileSync(path.join(root, tracked[0]), 'utf8'), /\r\n/);
    const versions = fs.readdirSync(path.join(output, '1.2.3'));
    await assert.rejects(packCliComponents({ source: root, output }), /2 release files were checked out with converted line endings \(workflow\/engine-path\.js, workflow\/utils\.js\)/);
    await assert.rejects(packCliEntry({ source: root, output, registry: 'https://example.test/cli' }), /converted line endings/);
    assert.deepEqual(fs.readdirSync(path.join(output, '1.2.3')), versions);
    assert.ok(!fs.existsSync(path.join(output, 'npm')));

    // 换回按提交内容 checkout，就是原来的修订号
    git('config', 'core.autocrlf', 'false');
    checkout();
    assert.equal((await packCliComponents({ source: root, output })).revision, committed.revision);
});

test('publishers writing the same registry at the same time keep each other\'s components and platforms', needsBuild, async t => {
    const { root, output } = await fixture(t);
    const [first, second] = await Promise.all([
        packCliComponents({ source: root, output, components: ['base', 'a', 'build'] }),
        packCliComponents({ source: root, output, components: ['base', 'a', 'c'] }),
    ]);
    assert.equal(first.revision, second.revision);
    const directory = path.join(output, '1.2.3', revisionTag(first));
    const index = read(path.join(directory, 'index.json'));
    assert.deepEqual(Object.keys(index.components).sort(), ['a', 'a-deps', 'base', 'base-deps', 'build', 'build-deps', 'c']);
    assert.deepEqual(index.platforms, { web: 'build' });
    for (const component of Object.values(index.components)) {
        for (const artifact of Object.values(component.artifacts)) assert.ok(fs.existsSync(path.join(output, artifact.file)), artifact.file);
    }
    assert.equal(read(path.join(output, 'index.json')).versions['1.2.3'].revision, first.revision);
    assert.equal(fs.existsSync(path.join(output, '.publish.lock')), false);
    assert.deepEqual(fs.readdirSync(directory).filter(name => name.endsWith('.tmp')), []);
});

test('a file that no component claims, and a stale command manifest, stop packing', needsBuild, async t => {
    const { root, output } = await fixture(t);
    write(root, 'static/readme.txt');
    await assert.rejects(packCliComponents({ source: root, output }), /not assigned to any component[\s\S]*static\/readme\.txt/);
    fs.rmSync(path.join(root, 'static/readme.txt'));
    write(root, 'dist/entry/commands.json', '{}');
    await assert.rejects(packCliComponents({ source: root, output }), /commands\.json is missing or does not match/);
    assert.ok(!fs.existsSync(output));
});

test('each platform plugin becomes a component of its own, with its own node_modules', async t => {
    const { root, output } = await fixture(t);
    const plugins = path.join(root, 'plugins');
    write(plugins, 'WeChat/package.json', { name: 'wx', contributes: { builder: { register: true, platform: 'wechatgame' } } });
    write(plugins, 'WeChat/dist/hooks.js');
    write(plugins, 'WeChat/node_modules/dep/index.js');
    write(plugins, 'WeChat/node_modules/legacy/package.json', '\uFEFF' + JSON.stringify({
        name: 'typescript', version: '3.9.10', bin: { tsc: './bin/tsc', tsserver: './bin/tsserver' },
    }));
    write(plugins, 'WeChat/node_modules/legacy/bin/tsc');
    write(plugins, 'WeChat/node_modules/legacy/bin/tsserver');
    write(plugins, 'WeChat/node_modules/legacy/lib/tsserver.js');
    write(plugins, 'WeChat/node_modules/legacy/lib/typescript.js');
    write(plugins, 'WeChat/node_modules/typescript/package.json', { name: 'other', version: '1.0.0' });
    write(plugins, 'WeChat/node_modules/typescript/lib/tsserver.js');
    write(plugins, 'WeChat/tools/node_modules/typescript/package.json', { name: 'typescript' });
    write(plugins, 'WeChat/tools/node_modules/typescript/lib/tsserver.js');
    write(plugins, 'WeChat/node_modules/native-opt/package.json', { name: 'native-opt', version: '1.0.0', os: ['darwin'], cpu: ['arm64'] });
    write(plugins, 'WeChat/node_modules/native-opt/README.md', 'darwin');
    write(plugins, 'not-a-plugin/readme.md');
    const summary = await packCliComponents({ source: root, output, platforms: plugins });
    const tag = summary.revision.slice('sha256:'.length, 'sha256:'.length + 12);
    const index = read(path.join(output, '1.2.3', tag, 'index.json'));
    assert.deepEqual(index.platforms, { web: 'build', wechatgame: 'platform-wechat' });
    assert.deepEqual(index.components['platform-wechat'].deps, ['build']);
    // Restricted npm packages make the plugin host-specific; portable files still ship in that archive.
    const pluginArchive = archiveOf(output, summary, 'platform-wechat', host);
    assert.ok(fs.existsSync(pluginArchive));
    assert.deepEqual(await entries(pluginArchive), [
        'packages/platforms/WeChat/dist/hooks.js',
        'packages/platforms/WeChat/node_modules/dep/index.js',
        'packages/platforms/WeChat/node_modules/legacy/bin/tsc',
        'packages/platforms/WeChat/node_modules/legacy/lib/typescript.js',
        'packages/platforms/WeChat/node_modules/legacy/package.json',
        'packages/platforms/WeChat/node_modules/native-opt/README.md',
        'packages/platforms/WeChat/node_modules/native-opt/package.json',
        'packages/platforms/WeChat/node_modules/typescript/lib/tsserver.js',
        'packages/platforms/WeChat/node_modules/typescript/package.json',
        'packages/platforms/WeChat/package.json',
        'packages/platforms/WeChat/tools/node_modules/typescript/lib/tsserver.js',
        'packages/platforms/WeChat/tools/node_modules/typescript/package.json',
    ]);
    const unpacked = temporary(t);
    await tar.extract({ file: pluginArchive, cwd: unpacked });
    assert.deepEqual(read(path.join(unpacked, 'packages/platforms/WeChat/node_modules/legacy/package.json')).bin, { tsc: './bin/tsc' });
    // A plugin with the editor files already stripped must produce the same portable revision.
    fs.unlinkSync(path.join(plugins, 'WeChat/node_modules/legacy/bin/tsserver'));
    fs.unlinkSync(path.join(plugins, 'WeChat/node_modules/legacy/lib/tsserver.js'));
    const stripped = await packCliComponents({ source: root, output, platforms: plugins });
    assert.equal(stripped.revision, summary.revision);
    // os/cpu-restricted plugin packages stay out of the portable revision (same as top-level deps).
    write(plugins, 'WeChat/node_modules/native-opt/README.md', 'win32');
    write(plugins, 'WeChat/node_modules/native-opt/package.json', { name: 'native-opt', version: '1.0.0', os: ['win32'], cpu: ['x64'] });
    const hostOnly = await packCliComponents({ source: root, output, platforms: plugins });
    assert.equal(hostOnly.revision, summary.revision);
    // Portable plugin files are part of the revision: changing a hook must not reuse the old archive directory.
    write(plugins, 'WeChat/dist/hooks.js', 'changed');
    const again = await packCliComponents({ source: root, output, platforms: plugins });
    assert.notEqual(again.revision, summary.revision);
});/** The entry as npm installs it: the packed fixture's marker, in a directory of its own. */
async function installedEntry(t, registry) {
    const { root, output } = await fixture(t);
    const summary = await packCliComponents({ source: root, output });
    const entry = path.join(root, 'entry');
    write(entry, 'cli-entry.json', { schemaVersion: 1, cliVersion: '1.2.3', revision: summary.revision });
    const env = { COCOS_CLI_STORE: path.join(root, 'store'), COCOS_CLI_REGISTRY: registry === undefined ? output : registry };
    return { root, output, entry, env, summary };
}

test('an entry with a release per host uses this machine\'s revision and download sources', needsBuild, async t => {
    const { resolveCliInstall } = manager();
    const root = temporary(t);
    const entry = path.join(root, 'entry');
    const revision = digit => `sha256:${digit.repeat(64)}`;
    write(entry, 'cli-entry.json', {
        schemaVersion: 1, cliVersion: '1.2.3',
        platforms: {
            darwin: { revision: revision('a'), registry: 'https://example.test/mac/cli', engineRegistry: 'https://example.test/mac/engine' },
            win32: { revision: revision('b'), registry: 'https://example.test/win/cli', engineRegistry: 'https://example.test/win/engine' },
            [host]: { revision: revision('c'), registry: 'https://example.test/host/cli', engineRegistry: 'https://example.test/host/engine' },
        },
    });
    const env = { COCOS_CLI_STORE: path.join(root, 'store') };
    const install = resolveCliInstall(entry, env);
    assert.equal(install.revision, revision('c'));
    assert.equal(install.registry, 'https://example.test/host/cli');
    assert.equal(install.engineRegistry, 'https://example.test/host/engine');
    assert.equal(path.basename(install.root), `1.2.3-${'c'.repeat(12)}-${host}`);

    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    const arch = Object.getOwnPropertyDescriptor(process, 'arch');
    try {
        // A more specific host key wins over the platform fallback, so switch to the other OS.
        const other = process.platform === 'win32'
            ? { platform: 'darwin', arch: 'arm64', revision: revision('a'), registry: 'https://example.test/mac/cli', engineRegistry: 'https://example.test/mac/engine' }
            : { platform: 'win32', arch: 'x64', revision: revision('b'), registry: 'https://example.test/win/cli', engineRegistry: 'https://example.test/win/engine' };
        Object.defineProperty(process, 'platform', { ...platform, value: other.platform });
        Object.defineProperty(process, 'arch', { ...arch, value: other.arch });
        const switched = resolveCliInstall(entry, env);
        assert.equal(switched.revision, other.revision);
        assert.equal(switched.registry, other.registry);
        assert.equal(switched.engineRegistry, other.engineRegistry);
        Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
        Object.defineProperty(process, 'arch', { ...arch, value: 'x64' });
        assert.throws(() => resolveCliInstall(entry, env), /no component package for linux-x64/);
    } finally {
        Object.defineProperty(process, 'platform', platform);
        Object.defineProperty(process, 'arch', arch);
    }

    // 环境变量仍然盖过入口里按机器写下的组件下载源
    assert.equal(resolveCliInstall(entry, { ...env, COCOS_CLI_REGISTRY: 'https://example.test/override' }).registry, 'https://example.test/override');
    // 旧入口只有一个修订号时，行为和以前一样
    write(entry, 'cli-entry.json', { schemaVersion: 1, cliVersion: '1.2.3', revision: revision('d'), registry: 'https://example.test/one' });
    assert.equal(resolveCliInstall(entry, env).registry, 'https://example.test/one');
});

test('components are installed on demand with the components they depend on, once', needsBuild, async t => {
    const { resolveCliInstall, ensureComponents, componentsFor, isPackInstalled, ensurePack, ensurePlatformComponents, describeComponents, STATE_DIR } = manager();
    const { root, output, entry, env, summary } = await installedEntry(t);
    const install = resolveCliInstall(entry, env);
    const tag = summary.revision.slice('sha256:'.length, 'sha256:'.length + 12);
    assert.deepEqual(install, {
        managed: true, root: path.join(root, 'store', `1.2.3-${tag}-${host}`), store: path.join(root, 'store'), cliVersion: '1.2.3', revision: summary.revision,
        registry: output, engineRegistry: undefined, command: 'cocos', partner: 'cocos-cli',
    });
    // The client names the partner; anything else about the install is the same.
    assert.deepEqual(resolveCliInstall(entry, { ...env, COCOS_OAUTH_CLIENT_ID: ' partner-b ' }), { ...install, partner: 'partner-b' });
    assert.equal(isPackInstalled('kernel', install), false);
    assert.ok(!fs.existsSync(path.join(root, 'store')), 'looking does not create the store');

    assert.deepEqual(await componentsFor(['c'], ['web', 'unknown-platform'], install), ['c', 'build']);
    assert.deepEqual(await ensureComponents(['c'], install), ['a-deps', 'base-deps', 'base', 'a', 'c']);
    for (const file of ['dist/cli.js', 'dist/c/index.js', 'node_modules/shared/index.js', 'node_modules/deep/index.js', `static/tools/cmft/${cmftFile()}`]) assert.ok(fs.existsSync(path.join(install.root, file)), file);
    for (const file of ['dist/build/index.js', 'node_modules/only-build', 'node_modules/unused', 'static/tools/keystore']) assert.ok(!fs.existsSync(path.join(install.root, file)), file);
    const state = read(path.join(install.root, STATE_DIR, 'components', 'c.json'));
    assert.equal(state.artifact, host);
    assert.match(state.digest, /^sha256:[0-9a-f]{64}$/);
    assert.ok(fs.existsSync(path.join(root, 'store', 'cache', `c-${state.digest.slice('sha256:'.length)}.tgz`)));
    assert.deepEqual([isPackInstalled('kernel', install), isPackInstalled('c', install), isPackInstalled('builder-common', install)], [true, true, false]);
    assert.deepEqual((await describeComponents(install)).components.map(component => [component.name, component.installed]), [
        ['base', true], ['base-deps', true], ['a', true], ['a-deps', true], ['build', false], ['build-deps', false],
        ['c', true], ['extras', false], ['extras-deps', false],
    ]);

    // 装好的目录自己知道它是按组件装的，从哪里下
    const inside = resolveCliInstall(install.root, {});
    assert.deepEqual(inside, { ...install, registry: output });
    await ensurePack('builder-common', inside);
    assert.ok(fs.existsSync(path.join(install.root, 'node_modules/native/build/binding.node')));
    assert.deepEqual(await ensurePlatformComponents('web', inside), []);
    assert.deepEqual(await ensurePlatformComponents('unknown-platform', inside), []);

    // 已经齐了就不访问下载源
    fs.rmSync(output, { recursive: true });
    assert.deepEqual(await ensureComponents(['c', 'build'], install), []);
    await assert.rejects(ensureComponents(['extras'], install), /Cannot download/);
    await assert.rejects(ensureComponents(['nope'], install), /Unknown CLI component "nope"/);
});

test('another version downloads only the components whose content changed, and versions no longer used are removed', needsBuild, async t => {
    const { resolveCliInstall, ensureComponents, pruneStore, STATE_DIR } = manager();
    const { root, output } = await fixture(t);
    const store = path.join(root, 'store');
    const manifest = read(path.join(root, 'package.json'));
    const release = async (version, change) => {
        write(root, 'package.json', { ...manifest, version });
        if (change) fs.appendFileSync(path.join(root, change), `\n// ${version}`);
        const summary = await packCliComponents({ source: root, output });
        const tag = summary.revision.slice('sha256:'.length, 'sha256:'.length + 12);
        const entry = path.join(root, `entry-${version}`);
        write(entry, 'cli-entry.json', { schemaVersion: 1, cliVersion: version, revision: summary.revision });
        const install = resolveCliInstall(entry, { COCOS_CLI_STORE: store, COCOS_CLI_REGISTRY: output });
        return {
            install, summary, index: read(path.join(output, version, tag, 'index.json')),
            name: `${version}-${tag}-${host}`, directory: path.join(output, version, tag),
        };
    };
    const digest = (from, name) => Object.values(from.index.components[name].artifacts)[0].digest;
    const cached = (from, name) => path.join(store, 'cache', `${name}-${digest(from, name).slice('sha256:'.length)}.tgz`);
    const usedAt = (from, seconds) => {
        fs.utimesSync(path.join(from.install.root, STATE_DIR, 'cli.json'), seconds, seconds);
    };

    const first = await release('1.2.3');
    await ensureComponents(['c', 'build'], first.install);

    const second = await release('1.2.4', 'dist/a/index.js');
    const unchanged = ['base-deps', 'a-deps', 'build', 'build-deps', 'c'];
    for (const name of unchanged) assert.equal(digest(second, name), digest(first, name), name);
    for (const name of ['base', 'a']) assert.notEqual(digest(second, name), digest(first, name), name);
    for (const name of unchanged) {
        for (const artifact of Object.values(second.index.components[name].artifacts)) fs.rmSync(path.join(output, artifact.file));
    }
    assert.deepEqual((await ensureComponents(['c', 'build'], second.install)).sort(), ['a', 'a-deps', 'base', 'base-deps', 'build', 'build-deps', 'c']);
    assert.equal(fs.readFileSync(path.join(second.install.root, 'dist/a/index.js'), 'utf8'), "require('commander');\n// 1.2.4");
    assert.equal(read(path.join(second.install.root, 'package.json')).version, '1.2.4');
    for (const file of ['node_modules/shared/index.js', 'node_modules/native/build/binding.node', `static/tools/cmft/${cmftFile()}`, 'dist/build/index.js']) {
        assert.ok(fs.existsSync(path.join(second.install.root, file)), file);
    }
    assert.equal(fs.readFileSync(path.join(first.install.root, 'dist/a/index.js'), 'utf8'), "require('commander');");
    assert.ok(fs.existsSync(cached(first, 'a')) && fs.existsSync(cached(second, 'a')));

    const third = await release('1.2.5', 'dist/c/index.js');
    fs.writeFileSync(cached(third, 'a-deps'), 'not an archive');
    write(store, 'notes/readme.txt');
    write(store, 'cache/readme.txt');
    usedAt(first, 1000);
    usedAt(second, 2000);
    await ensureComponents(['c'], third.install);
    assert.deepEqual(await entries(cached(third, 'a-deps')), await entries(path.join(output, Object.values(third.index.components['a-deps'].artifacts)[0].file)));
    assert.ok(fs.existsSync(path.join(third.install.root, 'node_modules/shared/index.js')));
    assert.deepEqual(fs.readdirSync(store).sort(), [second.name, third.name, 'cache', 'notes'].sort());
    assert.equal(fs.existsSync(first.install.root), false);
    assert.deepEqual(await pruneStore(third.install), []);
    assert.deepEqual(fs.readdirSync(store).sort(), [second.name, third.name, 'cache', 'notes'].sort());
    assert.ok(!fs.existsSync(cached(first, 'a')), 'only the removed version used this archive');
    for (const name of ['a', 'base', 'a-deps', 'build-deps']) assert.ok(fs.existsSync(cached(second, name)), name);
    assert.ok(fs.existsSync(path.join(store, 'cache', 'readme.txt')) && fs.existsSync(path.join(store, 'notes', 'readme.txt')));
    assert.deepEqual(await pruneStore(third.install), []);

    const moved = path.join(root, 'elsewhere', 'cli');
    fs.cpSync(third.install.root, moved, { recursive: true });
    const inside = resolveCliInstall(moved, { COCOS_CLI_REGISTRY: output });
    assert.equal(inside.store, undefined);
    assert.deepEqual(await ensureComponents(['build'], inside), ['build-deps', 'build']);
    assert.deepEqual(fs.readdirSync(path.join(root, 'elsewhere')), ['cli']);
});

test('an entry split by host keeps the shared registry URLs', needsBuild, async t => {
    const { root, output } = await fixture(t);
    const summary = await packCliComponents({ source: root, output });
    const platforms = path.join(root, 'entry-platforms.json');
    write(root, 'entry-platforms.json', { [`${process.platform}-${process.arch}`]: { revision: summary.revision } });
    const entry = await packCliEntry({
        source: root, output, registry: 'https://example.test/cli', engineRegistry: 'https://example.test/engines',
        entryPlatforms: platforms,
    });
    const unpacked = path.join(root, 'unpacked-platforms');
    fs.mkdirSync(unpacked);
    await tar.extract({ file: entry.entry.file, cwd: unpacked });
    assert.deepEqual(read(path.join(unpacked, 'package/cli-entry.json')), {
        schemaVersion: 1, cliVersion: '1.2.3',
        platforms: { [`${process.platform}-${process.arch}`]: { revision: summary.revision } },
        registry: 'https://example.test/cli', engineRegistry: 'https://example.test/engines',
    });
});

test('prune leaves store entries that are not CLI releases', needsBuild, async t => {
    const { pruneStore, STATE_DIR, revisionTag } = manager();
    const store = temporary(t);
    const root = path.join(store, 'current');
    fs.mkdirSync(root);
    const foreign = 'manual.removing-12345678-1234-1234-1234-123456789abc';
    write(store, `${foreign}/notes.txt`, 'keep');
    write(store, 'cache/project-backup.tgz', 'keep');
    const stale = `base-${'a'.repeat(64)}.tgz`;
    write(store, `cache/${stale}`, 'stale');
    const revision = `sha256:${'b'.repeat(64)}`;
    const owned = `1.2.3-${revisionTag(revision)}-${host}.removing-12345678-1234-1234-1234-123456789abc`;
    write(store, `${owned}/${STATE_DIR}/cli.json`, { schemaVersion: 1, cliVersion: '1.2.3', revision });
    const copied = 'backup-from-manual-copy.removing-12345678-1234-1234-1234-123456789abc';
    write(store, `${copied}/${STATE_DIR}/cli.json`, { schemaVersion: 1, cliVersion: '1.2.3', revision });
    write(store, `${copied}/notes.txt`, 'keep-copy');
    const install = { managed: true, root, store, cliVersion: '1.2.3', command: 'cocos', partner: 'cocos-cli' };
    assert.deepEqual(await pruneStore(install), []);
    assert.equal(fs.readFileSync(path.join(store, foreign, 'notes.txt'), 'utf8'), 'keep');
    assert.equal(fs.readFileSync(path.join(store, copied, 'notes.txt'), 'utf8'), 'keep-copy');
    assert.equal(fs.readFileSync(path.join(store, 'cache', 'project-backup.tgz'), 'utf8'), 'keep');
    assert.equal(fs.existsSync(path.join(store, 'cache', stale)), false);
    assert.equal(fs.existsSync(path.join(store, owned)), false);
});

test('a complete CLI never downloads components', needsBuild, async t => {
    const { resolveCliInstall, ensureComponents, isPackInstalled, describeComponents } = manager();
    const root = temporary(t);
    write(root, 'package.json', { version: '9.9.9' });
    const install = resolveCliInstall(root, { COCOS_CLI_REGISTRY: path.join(root, 'missing') });
    assert.deepEqual(install, { managed: false, root, cliVersion: '9.9.9', command: 'cocos', partner: 'cocos-cli' });
    assert.deepEqual(await ensureComponents(['anything'], install), []);
    assert.equal(isPackInstalled('anything', install), true);
    const report = await describeComponents(install);
    assert.ok(report.components.length && report.components.every(component => component.installed === null));
    assert.equal(resolveCliInstall(cli, {}).managed, false, 'the source checkout is a complete CLI');
});

test('a relative COCOS_CLI_STORE becomes an absolute install root', needsBuild, async t => {
    const { resolveCliInstall, cliStoreRoot } = manager();
    const { root, output, summary } = await (async () => {
        const { root, output } = await fixture(t);
        const summary = await packCliComponents({ source: root, output });
        return { root, output, summary };
    })();
    const entry = path.join(root, 'entry');
    write(entry, 'cli-entry.json', { schemaVersion: 1, cliVersion: '1.2.3', revision: summary.revision });
    const tag = summary.revision.slice('sha256:'.length, 'sha256:'.length + 12);
    const cwd = process.cwd();
    try {
        process.chdir(root);
        assert.equal(cliStoreRoot({ COCOS_CLI_STORE: './cache' }), path.join(root, 'cache'));
        const install = resolveCliInstall(entry, { COCOS_CLI_STORE: './cache', COCOS_CLI_REGISTRY: output });
        assert.ok(path.isAbsolute(install.root));
        assert.equal(install.root, path.join(root, 'cache', `1.2.3-${tag}-${host}`));
    } finally {
        process.chdir(cwd);
    }
});

test('a relative COCOS_CLI_REGISTRY becomes absolute and survives cwd change', needsBuild, async t => {
    const { resolveCliInstall } = manager();
    const { root, output, summary } = await (async () => {
        const { root, output } = await fixture(t);
        const summary = await packCliComponents({ source: root, output });
        return { root, output, summary };
    })();
    const entry = path.join(root, 'entry');
    write(entry, 'cli-entry.json', { schemaVersion: 1, cliVersion: '1.2.3', revision: summary.revision });
    const cwd = process.cwd();
    const parent = path.dirname(output);
    const elsewhere = path.join(root, 'elsewhere');
    fs.mkdirSync(elsewhere, { recursive: true });
    try {
        process.chdir(parent);
        const relative = `./${path.basename(output)}`;
        assert.equal(path.isAbsolute(relative), false);
        const install = resolveCliInstall(entry, { COCOS_CLI_STORE: path.join(root, 'store'), COCOS_CLI_REGISTRY: relative });
        assert.ok(path.isAbsolute(install.registry), String(install.registry));
        assert.equal(install.registry, output);
        process.chdir(elsewhere);
        assert.equal(install.registry, output, 'absolutized registry must not depend on a later cwd');
        assert.ok(fs.existsSync(path.join(install.registry, 'index.json')));
    } finally {
        process.chdir(cwd);
    }
});


test('switching COCOS_CLI_REGISTRY does not reuse another registry index', needsBuild, async t => {
    const { resolveCliInstall, ensureComponents, componentsFor } = manager();
    const { root, output } = await fixture(t);
    const full = path.join(output, 'full');
    const pub = path.join(output, 'public');
    const summary = await packCliComponents({ source: root, output: full });
    await packCliComponents({ source: root, output: pub, profile: 'public', publicComponents: PUBLIC_FIXTURE });
    const tag = summary.revision.slice('sha256:'.length, 'sha256:'.length + 12);
    assert.equal(read(path.join(pub, '1.2.3', tag, 'index.json')).revision, summary.revision);
    assert.ok(!read(path.join(pub, '1.2.3', tag, 'index.json')).components.extras);
    // Public index only knows web; full also lists wechatgame via a plugin-style platform entry for this assert.
    const fullIndexPath = path.join(full, '1.2.3', tag, 'index.json');
    const fullIndex = read(fullIndexPath);
    fullIndex.platforms.android = 'c';
    write(path.dirname(fullIndexPath), 'index.json', fullIndex);

    const entry = path.join(root, 'entry');
    write(entry, 'cli-entry.json', { schemaVersion: 1, cliVersion: '1.2.3', revision: summary.revision });
    const store = path.join(root, 'store');
    await ensureComponents(['base'], resolveCliInstall(entry, { COCOS_CLI_STORE: store, COCOS_CLI_REGISTRY: pub }));
    const switched = resolveCliInstall(entry, { COCOS_CLI_STORE: store, COCOS_CLI_REGISTRY: full });
    // Without refreshing the active registry, android would stay unknown after installing from public.
    assert.deepEqual(await componentsFor(['a'], ['android'], switched), ['a', 'c']);
    await ensureComponents(['extras'], switched);
    assert.ok(fs.existsSync(path.join(switched.root, 'static/tools/keystore', getToolsForPlatform().find(tool => tool.dist === 'keystore').requiredFile)));
});
test('a damaged archive, an index of another revision and a missing registry are refused', needsBuild, async t => {
    const { resolveCliInstall, ensureComponents, STATE_DIR } = manager();
    const { output, entry, env, summary } = await installedEntry(t);
    const tag = summary.revision.slice('sha256:'.length, 'sha256:'.length + 12);
    const install = resolveCliInstall(entry, env);
    fs.appendFileSync(archiveOf(output, summary, 'base'), 'x');
    await assert.rejects(ensureComponents(['base'], install), /Cannot download .*base-[0-9a-f]+\.tgz: expected/);
    assert.ok(!fs.existsSync(path.join(install.root, STATE_DIR, 'components', 'base.json')));
    assert.deepEqual(fs.readdirSync(path.join(install.root, STATE_DIR, 'tmp')), []);

    const other = { ...install, root: `${install.root}-other`, revision: `sha256:${'0'.repeat(64)}` };
    await assert.rejects(ensureComponents(['base'], other), /Cannot read .*000000000000.*index\.json from the CLI registry/);
    const indexFile = path.join(output, '1.2.3', tag, 'index.json');
    fs.writeFileSync(indexFile, JSON.stringify({ ...read(indexFile), revision: other.revision }));
    await assert.rejects(ensureComponents(['base'], { ...install, root: `${install.root}-fresh` }), /invalid index for CLI 1\.2\.3/);
    await assert.rejects(ensureComponents(['base'], { ...install, root: `${install.root}-none`, registry: undefined }), /No CLI registry is configured.*COCOS_CLI_REGISTRY/);
});

/** A registry written by hand, whose runtime only reports the command line it was given. */
async function handRegistry(root, components = {
    project: { deps: [], packs: ['entry', 'kernel', 'backend'], files: { 'dist/cli.js': "console.log('RUNTIME ' + process.argv.slice(2).join(' '));" } },
    'build-web': { deps: ['project'], packs: ['builder-common'], files: { 'dist/build.js': '' } },
    'native-android': { deps: ['build-web'], packs: ['builder-android'], files: { 'dist/android.js': '' } },
    mcp: { deps: ['project'], packs: ['mcp'], files: { 'dist/mcp.js': '' } },
}, platforms = { android: 'native-android', 'web-mobile': 'build-web' }) {
    const revision = `sha256:${'ab'.repeat(32)}`;
    const directory = path.join(root, 'registry', '0.2.0', 'abababababab');
    const index = { schemaVersion: 1, cliVersion: '0.2.0', revision, components: {}, platforms };
    for (const [name, component] of Object.entries(components)) {
        const staging = path.join(root, 'staging', name);
        for (const [file, content] of Object.entries(component.files)) write(staging, file, content);
        const file = path.join(directory, `${name}.tgz`);
        fs.mkdirSync(directory, { recursive: true });
        await tar.create({ file, gzip: true, cwd: staging, portable: true }, Object.keys(component.files));
        const content = fs.readFileSync(file);
        index.components[name] = { title: name, deps: component.deps, packs: component.packs, artifacts: { any: {
            file: `0.2.0/abababababab/${name}.tgz`, sha256: crypto.createHash('sha256').update(content).digest('hex'), bytes: content.length,
            files: Object.keys(component.files).length, unpackedBytes: 0,
        } } };
    }
    write(directory, 'index.json', index);
    return { revision, registry: path.join(root, 'registry') };
}

test('the entry shows help without downloading, and installs what a command needs before handing it to the runtime', needsBuild, async t => {
    const root = temporary(t);
    const { revision, registry } = await handRegistry(root);
    // 和 npm 装出来的一样：只有入口代码和标记文件
    const entry = path.join(root, 'entry');
    for (const file of fs.readdirSync(path.join(cli, 'dist', 'entry'))) {
        if (/\.(js|json)$/.test(file)) fs.cpSync(path.join(cli, 'dist', 'entry', file), path.join(entry, 'dist', 'entry', file));
    }
    write(entry, 'cli-entry.json', { schemaVersion: 1, cliVersion: '0.2.0', revision, engineRegistry: 'https://example.test/engines', command: 'other' });
    const store = path.join(root, 'store');
    const run = (args, registryPath = registry, client = '') => spawnSync(process.execPath, [path.join(entry, 'dist', 'entry', 'cli.js'), ...args], {
        encoding: 'utf8',
        env: { ...process.env, NODE_PATH: path.join(cli, 'node_modules'), COCOS_CLI_STORE: store, COCOS_CLI_REGISTRY: registryPath, COCOS_OAUTH_CLIENT_ID: client },
    });
    const installed = () => fs.existsSync(store) ? fs.readdirSync(path.join(store, `0.2.0-abababababab-${host}`, '.cli-components', 'components')).sort() : [];

    const help = run(['--help']);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /^Usage: other /, 'the command goes by the name it was published under');
    for (const command of ['build', 'create', 'doctor', 'engine', 'component', 'start-mcp-server']) assert.match(help.stdout, new RegExp(`^  ${command}\\b`, 'm'));
    assert.match(run(['build', '--help']).stdout, /-p, --platform <platform>/);
    assert.match(run(['agent', 'install', '--help']).stdout, /--upgrade/);
    assert.match(run(['tools', '--help']).stdout, /playtest/);
    assert.match(run(['agent', 'install', '--serve']).stderr, /unknown option '--serve'/);
    assert.equal(run(['--version']).stdout.trim(), '0.2.0');
    assert.equal(run([]).status, 0);
    const invalid = run(['build', '-p', 'android']);
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /required option '-j, --project <path>' not specified/);
    assert.match(run(['nope']).stderr, /unknown command 'nope'/);
    assert.ok(!fs.existsSync(store), 'help, version and invalid command lines download nothing');

    const doctor = run(['--debug', 'doctor', '--json']);
    assert.equal(doctor.status, 0, doctor.stderr);
    assert.equal(doctor.stdout, 'RUNTIME --debug doctor --json\n', 'progress goes to stderr, the command line reaches the runtime unchanged');
    assert.match(doctor.stderr, /Installed component project/);
    // The entry must preserve the tool's own argument parser, including its help.
    for (const args of [
        ['agent', 'install', '--project', root],
        ['tools', 'playtest', '--serve'],
        ['tools', 'engine-update', '--project', root, 'check'],
        ['tools', 'playtest', '--help'],
    ]) {
        const forwarded = run(args);
        assert.equal(forwarded.status, 0, forwarded.stderr);
        assert.equal(forwarded.stdout, `RUNTIME ${args.join(' ')}\n`);
    }
    assert.deepEqual(installed(), ['project.json']);
    // 运行时从组件目录里的记录知道下载源和命令名
    const state = () => read(path.join(store, `0.2.0-abababababab-${host}`, '.cli-components', 'cli.json'));
    assert.deepEqual(state(), { schemaVersion: 1, cliVersion: '0.2.0', revision, registry, engineRegistry: 'https://example.test/engines', command: 'other' });

    const build = run(['build', '-j', root, '-p', 'android']);
    assert.equal(build.stdout, `RUNTIME build -j ${root} -p android\n`);
    assert.deepEqual(installed(), ['build-web.json', 'native-android.json', 'project.json']);
    // 平台不在目录里（本机另外放的插件）：只装命令自己的组件，由构建去报错
    assert.equal(run(['build', '-j', root, '-p', 'somewhere-else']).status, 0);
    // engine install 的 --platform 说的是引擎分包，不是 CLI 的平台组件
    assert.equal(run(['engine', 'install', '-p', 'android']).stdout, 'RUNTIME engine install -p android\n');
    assert.deepEqual(installed(), ['build-web.json', 'native-android.json', 'project.json']);

    // 装过的不再访问下载源；缺的装不了时报错并且不执行命令
    const offline = run(['build', '-j', root, '-p', 'web-mobile'], path.join(root, 'gone'));
    assert.equal(offline.stdout, `RUNTIME build -j ${root} -p web-mobile\n`);
    assert.equal(offline.stderr, '');
    const missing = run(['start-mcp-server', '-j', root], path.join(root, 'gone'));
    assert.equal(missing.status, 1);
    assert.equal(missing.stdout, '');
    assert.match(missing.stderr, /Error: Cannot download .*mcp\.tgz/);

    const list = JSON.parse(run(['component', 'list', '--json']).stdout);
    assert.deepEqual(list.components.map(component => [component.name, component.installed]), [['project', true], ['build-web', true], ['native-android', true], ['mcp', false]]);
    assert.match(run(['component', 'install', 'mcp']).stdout, /Installed CLI components: mcp/);
    assert.match(run(['component', 'install', '--all']).stdout, /Nothing to install/);
    const unnamed = run(['component', 'install']);
    assert.equal(unnamed.status, 1);
    assert.match(unnamed.stderr, /See: other component list/);
    // 预先安装时写了下载源没有的平台：说出来并失败，和别的平台写在一起也不当作没看见
    const mistyped = run(['component', 'install', '-p', 'web-mobile', 'andriod']);
    assert.equal(mistyped.status, 1);
    assert.match(mistyped.stderr, /no CLI component for the target platform andriod\. Nothing was installed\. Platforms it provides: android, web-mobile\./);
    assert.doesNotMatch(mistyped.stdout, /Installed|Nothing to install/);
    assert.equal(run(['component', 'install', '-p', 'web-mobile', 'android']).status, 0);

    // 下载源里给一个合作方的平台包：只有它的 client 看得到、装得上，别的 client 被告知是给别人的
    const published = read(path.join(registry, '0.2.0', 'abababababab', 'index.json'));
    published.partners = { 'partner-b': { components: { 'platform-demo': { ...published.components.mcp, title: 'demo target', packs: [] } }, platforms: { demo: 'platform-demo' } } };
    write(registry, '0.2.0/abababababab/index.json', published);
    const refused = run(['component', 'install', '-p', 'demo']);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /no CLI component for the target platform demo\. Nothing was installed\. Platforms it provides: android, web-mobile\. demo is published in this registry for other clients only\. This CLI runs as the client "cocos-cli"; the client is named by COCOS_OAUTH_CLIENT_ID\./);
    const ours = JSON.parse(run(['component', 'list', '--json']).stdout);
    assert.deepEqual([ours.partner, ours.components.some(component => component.name === 'platform-demo')], ['cocos-cli', false]);
    assert.match(run(['component', 'install', '-p', 'demo'], registry, 'partner-b').stdout, /Installed CLI components: platform-demo/);
    const theirs = JSON.parse(run(['component', 'list', '--json'], registry, 'partner-b').stdout);
    assert.deepEqual([theirs.partner, theirs.components.at(-1).name, theirs.components.at(-1).installed, theirs.components.at(-1).partner], ['partner-b', 'platform-demo', true, 'partner-b']);
    assert.match(run(['component', 'list'], registry, 'partner-b').stdout, /^Client: partner-b$/m);
    assert.match(run(['component', 'install', '--all']).stdout, /Nothing to install/, 'what is installed for another client is not this client\'s to install');

    // 同一个修订号换了入口包：记录跟着入口走
    write(entry, 'cli-entry.json', { schemaVersion: 1, cliVersion: '0.2.0', revision, engineRegistry: 'https://example.test/moved', command: 'other' });
    assert.equal(run(['doctor']).status, 0);
    assert.equal(state().engineRegistry, 'https://example.test/moved');
});

const revisionTag = summary => summary.revision.slice('sha256:'.length, 'sha256:'.length + 12);
/** Archives are named by content (<name>-<hash>.tgz): the index is where the file of a component is found. */
const archiveOf = (output, summary, name, artifact = 'any', partner) => {
    const index = read(path.join(output, '1.2.3', revisionTag(summary), 'index.json'));
    return path.join(output, (partner ? index.partners[partner] : index).components[name].artifacts[artifact].file);
};

test('files a dependency generates on the machine do not change the portable revision', needsBuild, async t => {
    const { root, output } = await fixture(t);
    // node-gyp output and sharp-style vendor metadata of a package with a native module; plus a script-only package with a build directory.
    write(root, 'node_modules/native/build/config.gypi', 'darwin-arm64');
    write(root, 'node_modules/native/build/Makefile', 'cc=clang');
    write(root, 'node_modules/native/vendor/8.15.0/darwin-arm64/platform.json', 'darwin-arm64');
    write(root, 'node_modules/native/binding.gyp', '{}');
    write(root, 'node_modules/only-build/build/portable.js', 'one');
    const first = await packCliComponents({ source: root, output });
    write(root, 'node_modules/native/build/config.gypi', 'win32-x64');
    write(root, 'node_modules/native/build/Makefile', 'cl=msvc');
    write(root, 'node_modules/native/vendor/8.15.0/darwin-arm64/platform.json', 'win32-x64');
    const second = await packCliComponents({ source: root, output });
    assert.equal(second.revision, first.revision, 'machine-generated files of a native package stay out of the revision');
    assert.ok(second.components.find(component => component.name === 'build-deps').artifact === host);
    // A script-only package keeps its build directory in the revision.
    write(root, 'node_modules/only-build/build/portable.js', 'two');
    assert.notEqual((await packCliComponents({ source: root, output })).revision, first.revision);
});

test('platform plugin archives follow the SDK release policy: no secrets, no links out of the plugin', needsBuild, async t => {
    const { root, output } = await fixture(t);
    const plugins = path.join(root, 'plugins');
    write(plugins, 'WeChat/package.json', { name: 'wx', contributes: { builder: { register: true, platform: 'wechatgame' } } });
    write(plugins, 'WeChat/dist/hooks.js', 'exports.hook = 1;\n//# sourceMappingURL=hooks.js.map');
    write(plugins, 'WeChat/dist/hooks.js.map', '{}');
    write(plugins, 'WeChat/dist/.env', 'SECRET=1');
    write(plugins, 'WeChat/.npmrc', '//registry/:_authToken=secret');
    write(plugins, 'WeChat/.env.local', 'SECRET=2');
    write(plugins, 'WeChat/.git/config', 'repo');
    write(plugins, 'WeChat/src/hooks.ts', 'export {};');
    write(plugins, 'WeChat/node_modules/dep/index.js', 'dep');
    write(plugins, 'WeChat/node_modules/dep/.npmrc', 'token');
    write(plugins, 'WeChat/node_modules/dep/.env.production', 'SECRET=3');
    write(plugins, 'WeChat/node_modules/@scope/pkg/index.js', 'scoped');
    const summary = await packCliComponents({ source: root, output, platforms: plugins });
    const archive = archiveOf(output, summary, 'platform-wechat');
    assert.deepEqual(await entries(archive), [
        'packages/platforms/WeChat/dist/hooks.js',
        'packages/platforms/WeChat/node_modules/@scope/pkg/index.js',
        'packages/platforms/WeChat/node_modules/dep/index.js',
        'packages/platforms/WeChat/package.json',
    ]);
    const unpacked = path.join(root, 'unpacked');
    fs.mkdirSync(unpacked);
    await tar.extract({ file: archive, cwd: unpacked });
    assert.equal(fs.readFileSync(path.join(unpacked, 'packages/platforms/WeChat/dist/hooks.js'), 'utf8'), 'exports.hook = 1;\n', 'source map directives are removed like in the SDK');
});


test('hardlinked plugin node_modules pack as plain files', {
    ...needsBuild,
    skip: process.platform === 'win32' ? 'hard links need privileges on some Windows setups' : needsBuild.skip,
}, async t => {
    const { root, output } = await fixture(t);
    const plugins = path.join(root, 'plugins');
    write(plugins, 'WeChat/package.json', { name: 'wx', contributes: { builder: { register: true, platform: 'wechatgame' } } });
    write(plugins, 'WeChat/dist/hooks.js', 'exports.hook = 1;\n');
    // Mimic an npm store hardlink: two names, one inode, under packages/platforms so writeArchive's direct path applies.
    const dep = path.join(plugins, 'WeChat/node_modules/dep');
    fs.mkdirSync(dep, { recursive: true });
    const a = path.join(dep, 'a.js');
    const b = path.join(dep, 'b.js');
    fs.writeFileSync(a, 'shared');
    fs.linkSync(a, b);
    assert.equal(fs.statSync(a).nlink, 2);
    // Move plugins into packages/platforms layout expected when packing the in-tree default.
    const inTree = path.join(root, 'packages/platforms');
    fs.mkdirSync(path.dirname(inTree), { recursive: true });
    fs.renameSync(plugins, inTree);
    const summary = await packCliComponents({ source: root, output, platforms: inTree });
    const archive = archiveOf(output, summary, 'platform-wechat');
    const names = await entries(archive);
    assert.ok(names.includes('packages/platforms/WeChat/node_modules/dep/a.js'));
    assert.ok(names.includes('packages/platforms/WeChat/node_modules/dep/b.js'));
    // Installer refuses non-File entries; packing must not emit Link.
    const types = [];
    await tar.list({ file: archive, onReadEntry: entry => types.push(entry.type) });
    assert.deepEqual([...new Set(types)], ['File']);
});

test('a platform plugin link that leaves the plugin directory stops packing', { ...needsBuild, skip: process.platform === 'win32' ? 'symbolic links need privileges' : needsBuild.skip }, async t => {
    const { root, output } = await fixture(t);
    const plugins = path.join(root, 'plugins');
    write(plugins, 'WeChat/package.json', { name: 'wx', contributes: { builder: { register: true, platform: 'wechatgame' } } });
    write(plugins, 'WeChat/dist/hooks.js');
    write(root, 'outside/secret.txt', 'secret');
    // A link inside the plugin to a file inside it is fine; one to the outside is refused, even when the target looks harmless.
    fs.symlinkSync(path.join(plugins, 'WeChat/dist/hooks.js'), path.join(plugins, 'WeChat/dist/alias.js'));
    fs.symlinkSync(path.join(root, 'outside/secret.txt'), path.join(plugins, 'WeChat/dist/leak.js'));
    await assert.rejects(packCliComponents({ source: root, output, platforms: plugins }), /link escapes its directory.*leak\.js/);
    fs.rmSync(path.join(plugins, 'WeChat/dist/leak.js'));
    const summary = await packCliComponents({ source: root, output, platforms: plugins });
    assert.ok((await entries(archiveOf(output, summary, 'platform-wechat'))).includes('packages/platforms/WeChat/dist/alias.js'));
});

test('a real pack verifies the installed tool bytes; a dry run only looks', needsBuild, async t => {
    const { root, output } = await fixture(t);
    const tool = getToolsForPlatform().find(candidate => candidate.dist === 'cmft');
    fs.writeFileSync(path.join(root, 'static/tools/cmft', tool.requiredFile), 'tampered');
    const downloads = t.mock.method(ToolDownloader.prototype, 'downloadFile', async () => { throw new Error('offline'); });
    const logs = t.mock.method(console, 'log', () => undefined);
    t.mock.method(console, 'warn', () => undefined);
    await assert.rejects(packCliComponents({ source: root, output }), /Unable to prepare cmft: offline/);
    assert.equal(downloads.mock.callCount(), 1, 'the bytes were checked against the manifest and the tool was fetched again');
    assert.ok(!fs.existsSync(output));
    logs.mock.restore();
    assert.equal((await packCliComponents({ source: root, output, dryRun: true })).components.length > 0, true);
});

test('--components must include the dependencies of what it selects, and platforms of absent components are not advertised', needsBuild, async t => {
    const { root, output } = await fixture(t);
    await assert.rejects(packCliComponents({ source: root, output, components: ['build'] }), /Component "build" depends on "a", which is not selected/);
    await assert.rejects(packCliComponents({ source: root, output, components: ['a', 'build'], dryRun: true }), /Component "a" depends on "base"/);
    assert.ok(!fs.existsSync(output));
    const summary = await packCliComponents({ source: root, output, components: ['base', 'a'] });
    const index = read(path.join(output, '1.2.3', revisionTag(summary), 'index.json'));
    assert.deepEqual(Object.keys(index.components), ['base', 'base-deps', 'a', 'a-deps']);
    assert.deepEqual(index.platforms, {}, 'web is provided by build, which is not in this index');
    // Adding the missing component later makes its platform appear, and the earlier archives stay.
    const more = await packCliComponents({ source: root, output, components: ['base', 'a', 'build'] });
    assert.equal(more.revision, summary.revision);
    const updated = read(path.join(output, '1.2.3', revisionTag(summary), 'index.json'));
    assert.deepEqual(updated.platforms, { web: 'build' });
    assert.ok(more.components.filter(component => component.name !== 'build' && component.name !== 'build-deps').every(component => component.kept));
});

test('a publish that stops midway leaves the index that was there, never one that lists a component without what it depends on', needsBuild, async t => {
    const { resolveComponentOrder } = manager();
    const { root, output } = await fixture(t);
    const first = await packCliComponents({ source: root, output, components: ['base'] });
    const indexFile = path.join(output, '1.2.3', revisionTag(first), 'index.json');
    const before = fs.readFileSync(indexFile, 'utf8');

    // build is written first and depends on a; the publisher stops before a is written.
    const written = [];
    await assert.rejects(packCliComponents({
        source: root, output, components: ['build', 'a', 'base'],
        onProgress: item => { if (item.name === 'a') throw new Error('publisher stopped'); written.push(item.name); },
    }), /publisher stopped/);
    assert.ok(!written.includes('a'), 'the publisher stopped before a was written');
    assert.ok(written.includes('build') || written.includes('build-deps') || written.includes('a-deps'));
    assert.equal(fs.readFileSync(indexFile, 'utf8'), before, 'the index is the one published before');
    const live = read(indexFile);
    assert.deepEqual(Object.keys(live.components), ['base', 'base-deps']);
    assert.deepEqual(live.platforms, {}, 'web is not advertised while build is not installable');
    assert.doesNotThrow(() => resolveComponentOrder(live.components, Object.keys(live.components)));
    assert.equal(fs.existsSync(path.join(output, '.publish.lock')), false);

    // Running it again publishes all three.
    const again = await packCliComponents({ source: root, output, components: ['build', 'a', 'base'] });
    assert.equal(again.revision, first.revision);
    const complete = read(indexFile);
    assert.deepEqual(Object.keys(complete.components).sort(), ['a', 'a-deps', 'base', 'base-deps', 'build', 'build-deps']);
    assert.deepEqual(complete.platforms, { web: 'build' });
    assert.doesNotThrow(() => resolveComponentOrder(complete.components, Object.keys(complete.components)));
});

test('--force never puts different bytes behind a published archive URL', needsBuild, async t => {
    const { root, output } = await fixture(t);
    const first = await packCliComponents({ source: root, output });
    const directory = path.join(output, '1.2.3', revisionTag(first));
    const indexFile = path.join(directory, 'index.json');
    const before = read(indexFile).components['build-deps'].artifacts[host];
    const published = path.join(output, before.file);
    const bytes = fs.readFileSync(published);

    // Same content: the URL and the entry stay as they are.
    const same = await packCliComponents({ source: root, output, force: true });
    assert.equal(same.revision, first.revision);
    assert.deepEqual(read(indexFile).components['build-deps'].artifacts[host], before);
    assert.deepEqual(fs.readFileSync(published), bytes);

    // A machine-specific file changed (the revision does not cover it): the new archive gets a content-addressed name.
    write(root, 'node_modules/native/build/binding.node', 'rebuilt binary');
    const rebuilt = await packCliComponents({ source: root, output, force: true });
    assert.equal(rebuilt.revision, first.revision);
    const after = read(indexFile).components['build-deps'].artifacts[host];
    assert.notEqual(after.sha256, before.sha256);
    assert.notEqual(after.file, before.file);
    assert.match(after.file, new RegExp(`-${after.sha256.slice(0, 16)}\\.tgz$`));
    assert.deepEqual(fs.readFileSync(published), bytes, 'the old URL still serves the old bytes');
    assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.join(output, after.file))).digest('hex'), after.sha256);
    assert.deepEqual(fs.readdirSync(directory).filter(name => name.startsWith('.')), [], 'no staging files are left behind');
    // Without --force the entry keeps pointing at what it points at.
    const kept = await packCliComponents({ source: root, output });
    assert.deepEqual(read(indexFile).components['build-deps'].artifacts[host], after);
    assert.ok(kept.components.find(component => component.name === 'build-deps').kept);
});

test('the install store is separated by host architecture and receipts name the host', needsBuild, async t => {
    const { resolveCliInstall, ensureComponents, isPackInstalled } = manager();
    const { entry, env } = await installedEntry(t);
    const native = resolveCliInstall(entry, env);
    assert.equal(path.basename(native.root).endsWith(`-${host}`), true);
    await ensureComponents(['base'], native);
    assert.equal(read(path.join(native.root, '.cli-components/components/base.json')).host, host);
    const arch = Object.getOwnPropertyDescriptor(process, 'arch');
    const other = process.arch === 'x64' ? 'arm64' : 'x64';
    Object.defineProperty(process, 'arch', { ...arch, value: other });
    try {
        const translated = resolveCliInstall(entry, env);
        assert.notEqual(translated.root, native.root);
        assert.equal(path.basename(translated.root).endsWith(`-${process.platform}-${other}`), true);
        assert.equal(isPackInstalled('kernel', translated), false, 'the other architecture has its own receipts');
        // A receipt written by another host in this directory does not count either.
        write(translated.root, '.cli-components/components/base.json', { schemaVersion: 1, name: 'base', host });
        assert.equal(isPackInstalled('kernel', translated), false);
    } finally {
        Object.defineProperty(process, 'arch', arch);
    }
    assert.equal(isPackInstalled('kernel', native), true);
});

test('a stored index without this machine\'s archive is refreshed from the registry', needsBuild, async t => {
    const { resolveCliInstall, ensureComponents } = manager();
    const { entry, env, summary, output } = await installedEntry(t);
    const install = resolveCliInstall(entry, env);
    // The store was warmed by another machine: its index has no archive for this one yet.
    const index = read(path.join(output, '1.2.3', revisionTag(summary), 'index.json'));
    assert.ok(index.components.c.artifacts[host]);
    index.components.c.artifacts = {};
    delete index.components.extras;
    delete index.components['extras-deps'];
    const registryTag = crypto.createHash('sha256').update(env.COCOS_CLI_REGISTRY).digest('hex').slice(0, 12);
    write(install.root, `.cli-components/indexes/${registryTag}/index.json`, index);
    write(install.root, '.cli-components/cli.json', { schemaVersion: 1, cliVersion: '1.2.3', revision: summary.revision, registry: env.COCOS_CLI_REGISTRY, command: 'cocos' });
    assert.deepEqual(await ensureComponents(['c'], install), ['a-deps', 'base-deps', 'base', 'a', 'c']);
    assert.ok(fs.existsSync(path.join(install.root, 'dist/c/index.js')));
    // Components the stored index does not know are looked up in the registry too.
    assert.deepEqual(await ensureComponents(['extras'], install), ['extras-deps', 'extras']);
});

test('a process that keeps running sees archives published for this machine after it first asked', needsBuild, async t => {
    const { resolveCliInstall, ensureComponents, INDEX_REFRESH_INTERVAL_MS } = manager();
    const { entry, env, summary, output } = await installedEntry(t);
    const install = resolveCliInstall(entry, env);
    t.mock.method(console, 'error', () => undefined);
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    // The registry has no archive of c for this machine yet: another machine published the revision.
    const indexFile = path.join(output, '1.2.3', revisionTag(summary), 'index.json');
    const published = read(indexFile);
    const partial = JSON.parse(JSON.stringify(published));
    partial.components.c.artifacts = {};
    write(path.dirname(indexFile), 'index.json', partial);
    const missing = new RegExp(`has no component c of CLI 1\\.2\\.3 for ${host}`);
    await assert.rejects(ensureComponents(['c'], install), missing);

    // This machine's publisher adds the archive. Asking again at once does not reach the registry again...
    write(path.dirname(indexFile), 'index.json', published);
    await assert.rejects(ensureComponents(['c'], install), missing);
    t.mock.timers.tick(INDEX_REFRESH_INTERVAL_MS - 1);
    await assert.rejects(ensureComponents(['c'], install), missing);
    // ...and after the interval the same process does, without a restart.
    t.mock.timers.tick(1);
    assert.deepEqual(await ensureComponents(['c'], install), ['c']);
    assert.ok(fs.existsSync(path.join(install.root, 'dist/c/index.js')));
});

test('a platform plugin directory the registry provides is used only with its install record; other plugin directories are this machine\'s own', needsBuild, async t => {
    const { resolveCliInstall, ensureComponents, ensurePlatformComponents, isPlatformPluginInstalled, pluginComponentName } = manager();
    const { root, output } = await fixture(t);
    const plugins = path.join(root, 'plugins');
    write(plugins, 'WeChat/package.json', { name: 'wx', contributes: { builder: { register: true, platform: 'wechatgame' } } });
    write(plugins, 'WeChat/dist/hooks.js');
    const summary = await packCliComponents({ source: root, output, platforms: plugins });
    const entry = path.join(root, 'entry');
    write(entry, 'cli-entry.json', { schemaVersion: 1, cliVersion: '1.2.3', revision: summary.revision });
    const install = resolveCliInstall(entry, { COCOS_CLI_STORE: path.join(root, 'store'), COCOS_CLI_REGISTRY: output });
    t.mock.method(console, 'error', () => undefined);
    // The name the runtime derives from the directory is the one the publisher gave the component.
    const index = read(path.join(output, '1.2.3', revisionTag(summary), 'index.json'));
    assert.equal(index.platforms.wechatgame, pluginComponentName('WeChat'));
    assert.equal(isPlatformPluginInstalled('WeChat', 'wechatgame', install), true, 'nothing is managed before the store has an index');

    await ensureComponents(['base'], install);
    // The package.json of the plugin, left by an extraction that stopped before its hooks: files, no install record.
    write(install.root, 'packages/platforms/WeChat/package.json', { name: 'wx', contributes: { builder: { register: true, platform: 'wechatgame' } } });
    assert.equal(isPlatformPluginInstalled('WeChat', 'wechatgame', install), false);
    // Plugins of this machine: another directory for the same platform, a replacement of a built-in platform, a platform of its own.
    assert.equal(isPlatformPluginInstalled('my-wechat', 'wechatgame', install), true);
    assert.equal(isPlatformPluginInstalled('web', 'web', install), true);
    assert.equal(isPlatformPluginInstalled('WeChat', 'a-platform-of-this-machine', install), true);

    assert.deepEqual(await ensurePlatformComponents('wechatgame', install), ['a-deps', 'a', 'build-deps', 'build', 'platform-wechat']);
    assert.ok(fs.existsSync(path.join(install.root, 'packages/platforms/WeChat/dist/hooks.js')));
    assert.equal(isPlatformPluginInstalled('WeChat', 'wechatgame', install), true);
});

test('a plugin whose extraction stopped is not taken for a plugin of this machine after the store switches to a registry without it', needsBuild, async t => {
    const { resolveCliInstall, ensurePlatformComponents, describeComponents, isPlatformPluginInstalled, INDEX_REFRESH_INTERVAL_MS } = manager();
    const { root, output } = await fixture(t);
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const plugins = path.join(root, 'plugins');
    write(plugins, 'WeChat/package.json', { name: 'wx', contributes: { builder: { register: true, platform: 'wechatgame' } } });
    write(plugins, 'WeChat/dist/hooks.js');
    // The full and the public registry publish the same revision, and installs from either go into the same directory.
    const full = path.join(output, 'full');
    const pub = path.join(output, 'public');
    const summary = await packCliComponents({ source: root, output: full, platforms: plugins });
    assert.equal((await packCliComponents({ source: root, output: pub, platforms: plugins, profile: 'public', publicComponents: PUBLIC_FIXTURE })).revision, summary.revision);
    const indexOf = registry => path.join(registry, '1.2.3', revisionTag(summary), 'index.json');
    assert.equal(read(indexOf(full)).platforms.wechatgame, 'platform-wechat');
    assert.equal(read(indexOf(pub)).platforms.wechatgame, undefined);
    const entry = path.join(root, 'entry');
    write(entry, 'cli-entry.json', { schemaVersion: 1, cliVersion: '1.2.3', revision: summary.revision });
    const fromFull = resolveCliInstall(entry, { COCOS_CLI_STORE: path.join(root, 'store'), COCOS_CLI_REGISTRY: full });
    const fromPublic = resolveCliInstall(entry, { COCOS_CLI_STORE: path.join(root, 'store'), COCOS_CLI_REGISTRY: pub });
    assert.equal(fromFull.root, fromPublic.root);
    t.mock.method(console, 'error', () => undefined);

    // The extraction of the plugin does not finish: the index lists one file more than the archive holds.
    const index = read(indexOf(full));
    const artifact = Object.values(index.components['platform-wechat'].artifacts)[0];
    artifact.files++;
    write(path.dirname(indexOf(full)), 'index.json', index);
    await assert.rejects(ensurePlatformComponents('wechatgame', fromFull), /unpacked \d+ files; its index entry lists/);
    fs.rmSync(path.join(fromFull.root, 'packages/platforms/WeChat/dist/hooks.js'));
    assert.ok(fs.existsSync(path.join(fromFull.root, 'packages/platforms/WeChat/package.json')));
    assert.equal(isPlatformPluginInstalled('WeChat', 'wechatgame', fromFull), false);

    // The same directory under the public registry, whose index knows neither the platform nor the component.
    await describeComponents(fromPublic);
    assert.equal(isPlatformPluginInstalled('WeChat', 'wechatgame', fromPublic), false, 'still a directory left by an extraction that stopped');
    assert.equal(isPlatformPluginInstalled('my-wechat', 'wechatgame', fromPublic), true, 'plugins of this machine are used as before');
    assert.equal(isPlatformPluginInstalled('web', 'web', fromPublic), true);

    // Installed to the end from the registry that provides it, the directory is used under either registry.
    artifact.files--;
    write(path.dirname(indexOf(full)), 'index.json', index);
    t.mock.timers.tick(INDEX_REFRESH_INTERVAL_MS);
    await describeComponents(fromFull);
    assert.deepEqual(await ensurePlatformComponents('wechatgame', fromFull), ['platform-wechat']);
    assert.equal(isPlatformPluginInstalled('WeChat', 'wechatgame', fromFull), true);
    await describeComponents(fromPublic);
    assert.equal(isPlatformPluginInstalled('WeChat', 'wechatgame', fromPublic), true);
    assert.deepEqual(fs.readdirSync(path.join(fromFull.root, '.cli-components', 'installing')), [], 'no mark is left for a component that is installed');
});

test('an install whose stored index names an archive that was published again under another name asks the registry and installs that one', needsBuild, async t => {
    const { resolveCliInstall, ensureComponents, INDEX_REFRESH_INTERVAL_MS } = manager();
    const { root, output, entry, env, summary } = await installedEntry(t);
    const install = resolveCliInstall(entry, env);
    t.mock.method(console, 'error', () => undefined);
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const indexFile = path.join(output, '1.2.3', revisionTag(summary), 'index.json');
    const artifactOf = name => {
        const artifacts = read(indexFile).components[name].artifacts;
        return artifacts[host] ?? artifacts.any;
    };
    // Publishes a component again from the same source; the files have other timestamps, so the archive has other bytes and another name.
    const republish = async (name, file) => {
        const before = artifactOf(name);
        const later = new Date(Date.now() + 60_000);
        fs.utimesSync(path.join(root, file), later, later);
        assert.equal((await packCliComponents({ source: root, output })).revision, summary.revision);
        assert.notEqual(artifactOf(name).file, before.file);
        return before;
    };
    const damage = artifact => {
        const bytes = fs.readFileSync(path.join(output, artifact.file));
        bytes[bytes.length - 1] ^= 0xff;
        fs.writeFileSync(path.join(output, artifact.file), bytes);
    };
    // The store has the index as it was first published; the installs below are by later runs.
    assert.deepEqual(await ensureComponents(['base'], install), ['base-deps', 'base']);
    t.mock.timers.tick(INDEX_REFRESH_INTERVAL_MS);

    // The archive of c is damaged in the registry, keeping its size, and c is published again: the old address still serves the damaged bytes.
    damage(artifactOf('c'));
    const damaged = await republish('c', 'dist/c/index.js');
    assert.ok(fs.existsSync(path.join(output, damaged.file)));
    assert.deepEqual(await ensureComponents(['c'], install), ['a-deps', 'a', 'c']);
    assert.equal(read(path.join(install.root, '.cli-components/components/c.json')).sha256, artifactOf('c').sha256);

    // The archive of build is gone from the registry and build is published again. The store's index is from before that.
    t.mock.timers.tick(INDEX_REFRESH_INTERVAL_MS);
    const gone = artifactOf('build');
    fs.rmSync(path.join(output, gone.file));
    await republish('build', 'dist/build/index.js');
    assert.deepEqual(await ensureComponents(['build'], install), ['build-deps', 'build']);

    // An archive that is damaged and is still the one the registry lists cannot be installed, and says why.
    t.mock.timers.tick(INDEX_REFRESH_INTERVAL_MS);
    damage(artifactOf('extras'));
    await assert.rejects(ensureComponents(['extras'], install), /sha256|SHA-256|digest|checksum/i);
});

test('an install replaces the archive of a component once: a registry that lists yet another unusable archive gets the error, and the lock is released', needsBuild, async t => {
    const { resolveCliInstall, ensureComponents, INDEX_REFRESH_INTERVAL_MS } = manager();
    const { root, output, entry, env, summary } = await installedEntry(t);
    const install = resolveCliInstall(entry, env);
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const indexFile = path.join(output, '1.2.3', revisionTag(summary), 'index.json');
    const artifactOf = name => {
        const artifacts = read(indexFile).components[name].artifacts;
        return artifacts[host] ?? artifacts.any;
    };
    const damage = artifact => {
        const bytes = fs.readFileSync(path.join(output, artifact.file));
        bytes[bytes.length - 1] ^= 0xff;
        fs.writeFileSync(path.join(output, artifact.file), bytes);
    };
    /** Makes the registry list the same unusable bytes of c under another name, as a publisher that keeps publishing broken archives would. */
    const listAnother = () => {
        const index = read(indexFile);
        const artifact = index.components.c.artifacts[host];
        const file = artifact.file.replace(/-[0-9a-f]+\.tgz$/, `-${String(Date.now()).padStart(16, '0').slice(-16)}.tgz`);
        assert.notEqual(file, artifact.file);
        fs.copyFileSync(path.join(output, artifact.file), path.join(output, file));
        artifact.file = file;
        write(path.dirname(indexFile), 'index.json', index);
    };
    const messages = [];
    let changes = 0;
    t.mock.method(console, 'error', message => {
        messages.push(String(message));
        // While a replacement is being installed, the registry changes what it lists again, and the time between two refreshes of the index passes.
        if (/lists another archive of component c/.test(String(message)) && changes++ < 3) {
            t.mock.timers.tick(INDEX_REFRESH_INTERVAL_MS);
            listAnother();
            t.mock.timers.tick(INDEX_REFRESH_INTERVAL_MS);
        }
    });
    // The store has the index as it was first published.
    assert.deepEqual(await ensureComponents(['base'], install), ['base-deps', 'base']);
    t.mock.timers.tick(INDEX_REFRESH_INTERVAL_MS);

    // The archive the store knows is damaged, and so is the one published in its place.
    damage(artifactOf('c'));
    const first = artifactOf('c');
    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(path.join(root, 'dist/c/index.js'), later, later);
    assert.equal((await packCliComponents({ source: root, output })).revision, summary.revision);
    const second = artifactOf('c');
    assert.notEqual(second.file, first.file);
    damage(second);

    await assert.rejects(ensureComponents(['c'], install), /sha256|SHA-256|digest|checksum/i);
    assert.notEqual(artifactOf('c').file, second.file, 'the registry lists a third archive by then');
    assert.equal(messages.filter(message => /lists another archive of component c/.test(message)).length, 1);
    assert.equal(messages.filter(message => /Downloading component c \(/.test(message)).length, 2, 'the archive the store knew, and one replacement');

    // The lock is free again: another component installs.
    t.mock.timers.tick(INDEX_REFRESH_INTERVAL_MS);
    assert.deepEqual(await ensureComponents(['extras'], install), ['extras-deps', 'extras']);
});

test('--all leaves out a component when something it depends on cannot be installed on this machine, and installs the rest', needsBuild, async t => {
    const { resolveCliInstall, availableComponents, ensureComponents } = manager();
    const { entry, env, summary, output } = await installedEntry(t);
    const install = resolveCliInstall(entry, env);
    assert.deepEqual((await availableComponents(install)).sort(), ['a', 'a-deps', 'base', 'base-deps', 'build', 'build-deps', 'c', 'extras', 'extras-deps']);

    // The registry has `a` for another machine only. build and c have archives of their own for this one, but both need a.
    const indexFile = path.join(output, '1.2.3', revisionTag(summary), 'index.json');
    const index = read(indexFile);
    index.components.a.artifacts = { 'plan9-mips': index.components.a.artifacts.any ?? index.components.a.artifacts[host] };
    assert.ok(index.components.build.artifacts.any ?? index.components.build.artifacts[host]);
    write(path.dirname(indexFile), 'index.json', index);
    const fresh = resolveCliInstall(entry, { ...env, COCOS_CLI_STORE: path.join(path.dirname(output), 'store-2') });
    const available = await availableComponents(fresh);
    assert.deepEqual(available.sort(), ['a-deps', 'base', 'base-deps', 'build-deps', 'extras', 'extras-deps']);
    assert.deepEqual((await ensureComponents(available, fresh)).sort(), ['a-deps', 'base', 'base-deps', 'build-deps', 'extras', 'extras-deps']);
    await assert.rejects(ensureComponents(['build'], fresh), /has no component a of CLI 1\.2\.3 for/);

    // A component whose dependency the index does not list at all is left out the same way.
    delete index.components.a;
    write(path.dirname(indexFile), 'index.json', index);
    const third = resolveCliInstall(entry, { ...env, COCOS_CLI_STORE: path.join(path.dirname(output), 'store-3') });
    assert.deepEqual((await availableComponents(third)).sort(), ['a-deps', 'base', 'base-deps', 'build-deps', 'extras', 'extras-deps']);
});

test('the engine registry a CLI entry carries is what diagnostics report and use', t => {
    const { diagnose } = require('../engine-diagnostics');
    const root = temporary(t);
    write(root, 'package.json', { version: '1.2.3' });
    for (const file of ['engine-compatibility.json', 'engine-parts.json']) fs.copyFileSync(path.join(cli, file), path.join(root, file));
    const saved = { registry: process.env.COCOS_ENGINE_REGISTRY, store: process.env.COCOS_ENGINE_STORE };
    t.after(() => { for (const [key, value] of [['COCOS_ENGINE_REGISTRY', saved.registry], ['COCOS_ENGINE_STORE', saved.store]]) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
    delete process.env.COCOS_ENGINE_REGISTRY;
    process.env.COCOS_ENGINE_STORE = path.join(root, 'no-engines');
    const defaultRegistry = 'https://example.test/entry-engines';
    const message = registry => [`No engine is installed yet. It is downloaded from ${registry} when a project is first opened.`];
    assert.deepEqual(diagnose(root, { defaultRegistry }).warnings, message(defaultRegistry));
    assert.deepEqual(diagnose(root).warnings, []);
    // What the environment or local configuration names wins over the entry's default, as it does for downloads.
    process.env.COCOS_ENGINE_REGISTRY = 'https://example.test/env';
    assert.deepEqual(diagnose(root, { defaultRegistry }).warnings, message('https://example.test/env'));
    delete process.env.COCOS_ENGINE_REGISTRY;

    // An engine assembled from downloads.
    const policy = read(path.join(cli, 'engine-compatibility.json'));
    const engine = path.join(root, 'engine');
    write(engine, 'package.json', { version: '4.0.0' });
    write(engine, 'engine-sdk.json', { schemaVersion: 1, engineVersion: '4.0.0', revision: 'sha256:parts' });
    for (const file of Object.values(policy.requiredFiles).flat()) write(engine, file, {});
    write(engine, '.engine-parts/engine.json', { schemaVersion: 1, engineVersion: '4.0.0', revision: 'sha256:parts', registry: 'https://example.test/recorded' });
    write(root, 'config.local.json', { enginePath: './engine' });
    assert.equal(diagnose(root).parts.registry, 'https://example.test/recorded');
    // More parts of an installed engine come from where it was installed from; the entry's default is the last resort.
    assert.equal(diagnose(root, { defaultRegistry }).parts.registry, 'https://example.test/recorded');
    process.env.COCOS_ENGINE_REGISTRY = 'https://example.test/env';
    assert.equal(diagnose(root, { defaultRegistry }).parts.registry, 'https://example.test/env');
    delete process.env.COCOS_ENGINE_REGISTRY;
    write(engine, '.engine-parts/engine.json', { schemaVersion: 1, engineVersion: '4.0.0', revision: 'sha256:parts' });
    assert.equal(diagnose(root, { defaultRegistry }).parts.registry, defaultRegistry);
});

/** What a dry run works out: the revision, and whether each component is published for every machine or per machine. */
async function planned(root) {
    const plan = await planCliComponents({ source: root, dryRun: true });
    return { revision: await cliRevision(plan), artifacts: Object.fromEntries(Object.entries(plan.components).map(([name, component]) => [name, component.artifact])), plan };
}

test('whether a file is machine-specific does not depend on its execute bit, which Windows never reports', needsBuild, async t => {
    const { root } = await fixture(t);
    // An ELF file that a package ships without the execute bit, as every file looks on Windows.
    const elf = extra => Buffer.from(`7f454c4602010100${extra}`, 'hex').toString('latin1');
    const relative = 'node_modules/only-build/prebuilds/' + host + '/addon.bare';
    const binary = path.join(root, relative);
    write(root, relative, elf(''));
    fs.chmodSync(binary, 0o644);
    const promises = require('node:fs/promises');
    const open = promises.open;
    let headerReads = 0;
    t.mock.method(promises, 'open', async (file, ...args) => {
        // Windows runners may spell the temp root as a short or canonical path.
        if (typeof file === 'string' && path.basename(file) === 'addon.bare') headerReads++;
        return open(file, ...args);
    });
    const plain = await planned(root);
    assert.equal(headerReads, 1);
    assert.match(plain.revision, /^sha256:[0-9a-f]{64}$/);
    assert.ok(plain.plan.hostFiles.has(relative));
    fs.chmodSync(binary, 0o755);
    const executable = await planned(root);
    assert.equal(executable.revision, plain.revision);
    assert.deepEqual(executable.artifacts, plain.artifacts);
    // It is left out of the portable revision either way: changing it does not move the revision.
    write(root, relative, elf('01'));
    fs.chmodSync(binary, 0o644);
    assert.equal((await planned(root)).revision, plain.revision);
});

test('a component that names tools is published per machine whether or not the tools are there, and a real pack refuses to publish it without them', needsBuild, async t => {
    const { root, output } = await fixture(t);
    const artifactOfC = summary => summary.components.find(component => component.name === 'c').artifact;
    const complete = await packCliComponents({ source: root, output, dryRun: true });
    const { revision } = await planned(root);
    assert.equal(artifactOfC(complete), host);
    assert.equal(complete.missingTools, undefined);

    // This machine never downloaded cmft.
    fs.rmSync(path.join(root, 'static/tools/cmft'), { recursive: true });
    const manifest = read(path.join(root, 'static/tools/manifest.json'));
    delete manifest.cmft;
    write(root, 'static/tools/manifest.json', manifest);
    const without = await packCliComponents({ source: root, output, dryRun: true });
    assert.equal((await planned(root)).revision, revision, 'tools are not part of the revision');
    assert.equal(artifactOfC(without), host, 'still published per machine, not as an archive for every machine');
    assert.deepEqual(without.missingTools, ['cmft (c)']);
    await assert.rejects(packCliComponents({ source: root, output }), /Tools of this machine are not installed: cmft \(c\)\..*npm run download-tools/);
    assert.ok(!fs.existsSync(output));
    // Components that do not name the tool can still be published from this machine.
    const others = await packCliComponents({ source: root, output, components: ['base', 'a', 'build'] });
    assert.deepEqual(others.components.map(component => component.name).sort(), ['a', 'a-deps', 'base', 'base-deps', 'build', 'build-deps']);
    // The component that takes whatever tools no other component names is per machine too, with or without tools on this one.
    fs.rmSync(path.join(root, 'static/tools/keystore'), { recursive: true });
    delete manifest.keystore;
    write(root, 'static/tools/manifest.json', manifest);
    assert.equal((await planned(root)).artifacts.extras, host);
});

test('the repository catalog names a component for the unzip tool whether it is a file or a directory', () => {
    const catalog = read(path.join(cli, 'src/entry/catalog.json'));
    const owners = rule => Object.keys(catalog.components).filter(name => (catalog.components[name].files || []).includes(rule));
    assert.deepEqual(owners('static/tools/unzip.exe'), ['assets']);
    assert.deepEqual(owners('static/tools/unzip.exe/'), ['assets'], 'on Windows the tool is unpacked into a directory of that name');
});

test('publishing some of the components keeps the others in the index, and the public and the full registry refuse each other', needsBuild, async t => {
    const { root, output } = await fixture(t);
    const pub = path.join(output, 'public');
    const full = path.join(output, 'full');
    const first = await packCliComponents({ source: root, output: pub, profile: 'public', publicComponents: PUBLIC_FIXTURE });
    const indexFile = path.join(pub, '1.2.3', revisionTag(first), 'index.json');
    assert.equal(read(indexFile).profile, 'public');
    const before = read(indexFile);

    // Publishing one component again (a fix on one machine) leaves the rest of the public index alone.
    const partial = await packCliComponents({ source: root, output: pub, profile: 'public', publicComponents: PUBLIC_FIXTURE, components: ['base'] });
    assert.equal(partial.revision, first.revision);
    assert.deepEqual(read(indexFile), before);
    assert.deepEqual(Object.keys(read(path.join(path.dirname(indexFile), 'packages.json'))).sort(), ['a', 'a-deps', 'base', 'base-deps', 'build', 'build-deps']);

    // The other profile does not write into it, in either direction.
    const text = fs.readFileSync(indexFile, 'utf8');
    await assert.rejects(packCliComponents({ source: root, output: pub }), /was published with --profile public, and this run is without it/);
    assert.equal(fs.readFileSync(indexFile, 'utf8'), text);
    const whole = await packCliComponents({ source: root, output: full });
    const fullIndex = path.join(full, '1.2.3', revisionTag(whole), 'index.json');
    assert.equal(read(fullIndex).profile, undefined);
    await assert.rejects(packCliComponents({ source: root, output: full, profile: 'public', publicComponents: PUBLIC_FIXTURE, components: ['base'] }), /was published without --profile public, and this run is with it/);
    assert.ok(read(fullIndex).components.extras);

    // Naming a component does not get it past the public list: a component of the full profile is not written into
    // the public registry, which would go on calling itself public.
    const published = () => fs.readdirSync(path.dirname(indexFile)).sort();
    const files = published();
    await assert.rejects(packCliComponents({ source: root, output: pub, profile: 'public', publicComponents: PUBLIC_FIXTURE, components: ['base', 'extras'] }),
        /Not in the public profile: extras\. The public registry holds only base, a, build\. Publish other components with --profile pink/);
    // The same from the command line, where the profile is public unless another is given, with or without --components.
    const script = path.join(__dirname, '..', 'pack-cli-components.js');
    const command = (...args) => spawnSync(process.execPath, [script, '--source', root, '--publish-any', ...args], { encoding: 'utf8' });
    for (const args of [['--components', 'extras'], ['--profile', 'public', '--components', 'extras'], ['--components', 'extras', '--dry-run']]) {
        const refused = command('--output', pub, ...args);
        assert.equal(refused.status, 1, args.join(' '));
        assert.match(refused.stderr, /Not in the public profile: extras\. The public registry holds only project, assets,[\s\S]*--profile pink/);
    }
    assert.equal(fs.readFileSync(indexFile, 'utf8'), text);
    assert.deepEqual(published(), files, 'no archive of the refused component');
    const fresh = path.join(output, 'fresh');
    assert.equal(command('--output', fresh, '--components', 'extras').status, 1);
    assert.equal(fs.existsSync(fresh), false, 'nothing is created for a refused run');
    // A name that is no component at all is reported as that.
    assert.match(command('--output', pub, '--components', 'nonsense').stderr, /Unknown CLI component: nonsense/);
    // The full registry takes it, with its own profile.
    const pink = command('--output', full, '--profile', 'pink', '--components', 'base,extras');
    assert.equal(pink.status, 0, pink.stderr);
    assert.ok(read(fullIndex).components.extras);
    assert.equal(read(fullIndex).profile, undefined);

    // A directory whose index.json is something else is not taken for a registry.
    const other = path.join(output, 'other');
    write(other, 'index.json', { name: 'something else' });
    await assert.rejects(packCliComponents({ source: root, output: other }), /is not the index of a CLI component registry/);
    assert.deepEqual(fs.readdirSync(other).filter(name => name !== '.publish.lock'), ['index.json']);
});

test('an index is not written when it would list an archive that is no longer in the registry', needsBuild, async t => {
    const { root, output } = await fixture(t);
    const first = await packCliComponents({ source: root, output });
    const indexFile = path.join(output, '1.2.3', revisionTag(first), 'index.json');
    const text = fs.readFileSync(indexFile, 'utf8');
    const lost = archiveOf(output, first, 'build-deps', host);
    // Somebody cleans the revision directory while a publisher is at work on it.
    await assert.rejects(packCliComponents({
        source: root, output, components: ['base', 'a'], force: true,
        onProgress: () => fs.rmSync(lost, { force: true }),
    }), /would list 1 archive that is not in \S+ \(1\.2\.3\/[0-9a-f]{12}\/build-deps-[\w-]+\.tgz\)\. The index is left as it was\.[\s\S]*copy all of \S+ here first/);
    assert.equal(fs.readFileSync(indexFile, 'utf8'), text);
    assert.equal(fs.existsSync(path.join(output, '.publish.lock')), false);
    // Publishing again puts the archive back, under the same name.
    await packCliComponents({ source: root, output });
    assert.ok(fs.existsSync(lost));
    assert.equal(fs.readFileSync(indexFile, 'utf8'), text);
});

test('the entry is packed only for a revision that is published, and a tarball that was handed out is never replaced by other bytes', needsBuild, async t => {
    const { root, output } = await fixture(t);
    const options = { source: root, output, registry: 'https://example.test/cli' };
    // Nothing published yet: the entry would look for a revision nobody can download.
    await assert.rejects(packCliEntry(options), /has no components of CLI 1\.2\.3 under revision [0-9a-f]{12}[\s\S]*--allow-unpublished/);
    assert.ok(!fs.existsSync(path.join(output, 'npm')));

    const published = await packCliComponents({ source: root, output });
    const first = await packCliEntry(options);
    assert.equal(first.entry.kept, undefined);
    const bytes = fs.readFileSync(first.entry.file);

    // Packing the same thing again gives the same bytes and leaves the file alone, later and from a shell with another umask.
    await new Promise(resolve => setTimeout(resolve, 1100));
    const umask = process.umask(0o077);
    try {
        const again = await packCliEntry(options);
        assert.equal(again.entry.kept, true);
    } finally {
        process.umask(umask);
    }
    assert.deepEqual(fs.readFileSync(first.entry.file), bytes);

    // Other contents under the same name and version are refused; --force replaces, another package version sits beside it.
    await assert.rejects(packCliEntry({ ...options, registry: 'https://example.test/moved' }), /already exists with other contents[\s\S]*--package-version[\s\S]*--force/);
    assert.deepEqual(fs.readFileSync(first.entry.file), bytes);
    assert.deepEqual(fs.readdirSync(path.join(output, 'npm')), ['cocos-cli-1.2.3.tgz'], 'nothing is left beside it');
    const forced = await packCliEntry({ ...options, registry: 'https://example.test/moved', force: true });
    assert.equal(forced.entry.file, first.entry.file);
    assert.notDeepEqual(fs.readFileSync(first.entry.file), bytes);

    // The indexes alone are not a published revision: the archive of the runtime has to be in the directory, whole.
    const runtimeArchive = archiveOf(output, published, 'base');
    const runtimeBytes = fs.readFileSync(runtimeArchive);
    const noRuntime = /lists the runtime of revision [0-9a-f]{12}, but its archive is not in \S+, or not the bytes the index records \(1\.2\.3\/[0-9a-f]{12}\/base-[0-9a-f]{16}\.tgz\)[\s\S]*--allow-unpublished/;
    fs.writeFileSync(runtimeArchive, runtimeBytes.subarray(0, 64));
    await assert.rejects(packCliEntry({ ...options, packageVersion: '1.2.5' }), noRuntime);
    fs.rmSync(runtimeArchive);
    await assert.rejects(packCliEntry({ ...options, packageVersion: '1.2.5' }), noRuntime);
    assert.ok(!fs.existsSync(path.join(output, 'npm', 'cocos-cli-1.2.5.tgz')));
    // A registry whose archives are stored elsewhere says so.
    await packCliEntry({ ...options, packageVersion: '1.2.5', allowUnpublished: true });
    assert.ok(fs.existsSync(path.join(output, 'npm', 'cocos-cli-1.2.5.tgz')));
    fs.writeFileSync(runtimeArchive, runtimeBytes);
    await packCliEntry({ ...options, packageVersion: '1.2.6' });
    // The same size with one byte changed: an install checks the digest too, and would refuse the runtime.
    const changed = Buffer.from(runtimeBytes);
    changed[changed.length - 1] ^= 0xff;
    fs.writeFileSync(runtimeArchive, changed);
    await assert.rejects(packCliEntry({ ...options, packageVersion: '1.2.7' }), noRuntime);
    assert.ok(!fs.existsSync(path.join(output, 'npm', 'cocos-cli-1.2.7.tgz')));
    // Publishing again does not keep such an archive as published: it is packed again, and the index records what is there.
    const repaired = await packCliComponents({ source: root, output });
    assert.equal(repaired.components.find(component => component.name === 'base').kept, undefined);
    assert.equal(repaired.components.find(component => component.name === 'a').kept, true);
    const runtimeArtifact = read(path.join(output, '1.2.3', revisionTag(published), 'index.json')).components.base.artifacts.any;
    assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.join(output, runtimeArtifact.file))).digest('hex'), runtimeArtifact.sha256);
    await packCliEntry({ ...options, packageVersion: '1.2.7' });

    // Two runs at the same time for one name and version with other contents: one writes the tarball, the other is refused.
    const racing = await Promise.allSettled(['https://example.test/one', 'https://example.test/two']
        .map(registry => packCliEntry({ ...options, registry, packageVersion: '1.2.8' })));
    assert.deepEqual(racing.map(result => result.status).sort(), ['fulfilled', 'rejected']);
    assert.match(racing.find(result => result.status === 'rejected').reason.message, /already exists with other contents/);
    const winner = ['https://example.test/one', 'https://example.test/two'][racing.findIndex(result => result.status === 'fulfilled')];
    const handedOut = path.join(root, 'handed-out');
    await tar.extract({ file: path.join(output, 'npm', 'cocos-cli-1.2.8.tgz'), cwd: fs.mkdirSync(handedOut, { recursive: true }) || handedOut });
    assert.equal(read(path.join(handedOut, 'package', 'cli-entry.json')).registry, winner);
    assert.equal(fs.existsSync(path.join(output, '.publish.lock')), false);
    assert.deepEqual(fs.readdirSync(path.join(output, 'npm')).filter(name => name.endsWith('.tmp')), []);

    // The CLI was rebuilt since the components were published: the entry says which revision the registry has.
    write(root, 'dist/a/index.js', "require('commander'); // rebuilt");
    await assert.rejects(packCliEntry({ ...options, packageVersion: '1.2.4' }), new RegExp(`It has 1\\.2\\.3 under revision ${revisionTag(published)}`));
    const elsewhere = await packCliEntry({ ...options, packageVersion: '1.2.4', allowUnpublished: true });
    assert.notEqual(elsewhere.revision, published.revision);
    assert.ok(fs.existsSync(path.join(output, 'npm', 'cocos-cli-1.2.4.tgz')));
});

test('a run without COCOS_CLI_REGISTRY keeps the registry the components were installed from', needsBuild, async t => {
    const { resolveCliInstall, ensureComponents, isPackInstalled, recordInstall, STATE_DIR } = manager();
    const { entry, env, output } = await installedEntry(t);
    const first = resolveCliInstall(entry, env);
    await ensureComponents(['a'], first);
    const stateFile = path.join(first.root, STATE_DIR, 'cli.json');
    assert.equal(read(stateFile).registry, output);

    // The same entry, later, in a shell that does not set the variable.
    const later = resolveCliInstall(entry, { COCOS_CLI_STORE: env.COCOS_CLI_STORE });
    assert.equal(later.registry, output, 'the registry recorded in the store is used');
    assert.equal(isPackInstalled('a', later), true);
    assert.deepEqual(await ensureComponents(['a'], later), []);
    assert.equal(read(stateFile).registry, output, 'and stays recorded');
    // What is missing can still be downloaded.
    assert.deepEqual(await ensureComponents(['c'], later), ['c']);
    // Components installed from another registry later (component install, which does not go through the entry's own record):
    // that registry is the one recorded, so a run without the variable finds what was installed from it.
    const second = `${output}-copy`;
    fs.cpSync(output, second, { recursive: true });
    t.after(() => fs.rmSync(second, { recursive: true, force: true }));
    const switched = resolveCliInstall(entry, { ...env, COCOS_CLI_REGISTRY: second });
    assert.deepEqual(await ensureComponents(['extras'], switched), ['extras-deps', 'extras']);
    assert.equal(read(stateFile).registry, second);
    assert.equal(resolveCliInstall(entry, { COCOS_CLI_STORE: env.COCOS_CLI_STORE }).registry, second);
    await ensureComponents(['a'], first);
    assert.equal(read(stateFile).registry, second, 'a run that downloads nothing does not change the record');
    await recordInstall(first);
    assert.equal(read(stateFile).registry, output);
    // What every run of the entry does before it hands over to the runtime: with no registry of its own it keeps the recorded one.
    await recordInstall({ ...later, registry: undefined });
    assert.equal(read(stateFile).registry, output);
    assert.equal(resolveCliInstall(first.root, {}).registry, output, 'the runtime inside the store still knows where to download from');
});

test('an install record that is empty, cut short or of another component does not count as installed', needsBuild, async t => {
    const { resolveCliInstall, ensureComponents, isPackInstalled, describeComponents, STATE_DIR } = manager();
    const { entry, env } = await installedEntry(t);
    const install = resolveCliInstall(entry, env);
    await ensureComponents(['base'], install);
    const receipt = path.join(install.root, STATE_DIR, 'components', 'a.json');
    const installedNames = async () => (await describeComponents(install)).components.filter(component => component.installed).map(component => component.name);
    for (const text of ['', '{"schemaVersion":1,"name":"a","arti', 'null', '{}', JSON.stringify({ schemaVersion: 1, name: 'base', host })]) {
        fs.writeFileSync(receipt, text);
        assert.equal(isPackInstalled('a', install), false, `record ${JSON.stringify(text)}`);
        assert.deepEqual(await installedNames(), ['base', 'base-deps'], `record ${JSON.stringify(text)}`);
    }
    // It is installed again when it is needed, and the record is whole afterwards.
    assert.ok(!fs.existsSync(path.join(install.root, 'dist/a/index.js')));
    assert.deepEqual(await ensureComponents(['a'], install), ['a-deps', 'a']);
    assert.ok(fs.existsSync(path.join(install.root, 'dist/a/index.js')));
    assert.equal(read(receipt).name, 'a');
    assert.deepEqual(await installedNames(), ['base', 'base-deps', 'a', 'a-deps']);
});

test('component list and install --all ask the registry again when the stored index has no archive for this machine', needsBuild, async t => {
    const { resolveCliInstall, availableComponents, describeComponents } = manager();
    const { entry, env, summary, output } = await installedEntry(t);
    const install = resolveCliInstall(entry, env);
    // The store was warmed before the registry had this machine's archives of c, and before it had extras at all.
    const index = read(path.join(output, '1.2.3', revisionTag(summary), 'index.json'));
    index.components.c.artifacts = {};
    delete index.components.extras;
    delete index.components['extras-deps'];
    const registryTag = crypto.createHash('sha256').update(env.COCOS_CLI_REGISTRY).digest('hex').slice(0, 12);
    write(install.root, `.cli-components/indexes/${registryTag}/index.json`, index);
    write(install.root, '.cli-components/cli.json', { schemaVersion: 1, cliVersion: '1.2.3', revision: summary.revision, registry: env.COCOS_CLI_REGISTRY, command: 'cocos' });

    const report = await describeComponents(install);
    assert.deepEqual(report.components.map(component => component.name), ['base', 'base-deps', 'a', 'a-deps', 'build', 'build-deps', 'c', 'extras', 'extras-deps']);
    assert.ok(report.components.find(component => component.name === 'c').bytes > 0, 'c is published for this machine by now');
    assert.deepEqual((await availableComponents(install)).sort(), ['a', 'a-deps', 'base', 'base-deps', 'build', 'build-deps', 'c', 'extras', 'extras-deps']);

    // A registry that cannot be reached leaves the stored index in use.
    const offline = resolveCliInstall(entry, { ...env, COCOS_CLI_STORE: path.join(path.dirname(output), 'store-offline') });
    write(offline.root, `.cli-components/indexes/${registryTag}/index.json`, index);
    write(offline.root, '.cli-components/cli.json', { schemaVersion: 1, cliVersion: '1.2.3', revision: summary.revision, registry: env.COCOS_CLI_REGISTRY, command: 'cocos' });
    fs.renameSync(output, `${output}-gone`);
    t.after(() => fs.rmSync(`${output}-gone`, { recursive: true, force: true }));
    assert.deepEqual((await describeComponents(offline)).components.map(component => component.name), ['base', 'base-deps', 'a', 'a-deps', 'build', 'build-deps', 'c']);
    assert.deepEqual((await availableComponents(offline)).sort(), ['a', 'a-deps', 'base', 'base-deps', 'build', 'build-deps']);
});

test('a platform directory counts as usable when the component of the platform, or the one that holds its configuration, is installed', needsBuild, async t => {
    const { resolveCliInstall, ensureComponents, describeComponents, isPlatformInstalled } = manager();
    const root = temporary(t);
    // Like the repository catalog: the configuration of web-desktop is a pack of its own in the component preview needs,
    // the code that builds it is in another component.
    const { revision, registry } = await handRegistry(root, {
        project: { deps: [], packs: ['entry', 'kernel'], files: { 'dist/cli.js': '' } },
        'build-base': { deps: ['project'], packs: ['build-core', 'platform-web-desktop'], files: { 'dist/platforms/web-desktop/package.json': '{}' } },
        'build-web': { deps: ['build-base'], packs: ['builder-web-desktop'], files: { 'dist/platforms/web-desktop/hooks.js': '' } },
        'native-android': { deps: ['build-web'], packs: ['builder-android'], files: { 'dist/platforms/android/package.json': '{}' } },
        'native-ohos': { deps: ['build-web'], packs: ['builder-ohos'], files: { 'dist/platforms/ohos/package.json': '{}', 'dist/platforms/ohos/hooks.js': '' } },
    }, { 'web-desktop': 'build-web', android: 'native-android', ohos: 'native-ohos' });
    // The extraction of native-ohos will not finish: its index entry lists one file more than the archive holds.
    const indexFile = path.join(registry, '0.2.0', 'abababababab', 'index.json');
    const index = read(indexFile);
    index.components['native-ohos'].artifacts.any.files++;
    write(path.dirname(indexFile), 'index.json', index);
    const entry = path.join(root, 'entry');
    write(entry, 'cli-entry.json', { schemaVersion: 1, cliVersion: '0.2.0', revision });
    const install = resolveCliInstall(entry, { COCOS_CLI_STORE: path.join(root, 'store'), COCOS_CLI_REGISTRY: registry });
    t.mock.method(console, 'error', () => undefined);

    // Files of the component that holds the configuration, left by an extraction that stopped: no install record.
    assert.deepEqual(await ensureComponents(['project'], install), ['project']);
    write(install.root, 'dist/platforms/web-desktop/package.json', '{}');
    assert.equal(isPlatformInstalled('web-desktop', install), false);
    // What preview installs: the configuration of web-desktop is there, the builder of web-desktop is not.
    assert.deepEqual(await ensureComponents(['build-base'], install), ['build-base']);
    assert.equal(isPlatformInstalled('web-desktop', install), true, 'the configuration alone is a complete state');
    assert.equal(isPlatformInstalled('android', install), false);
    assert.equal(isPlatformInstalled('a-plugin-of-this-machine', install), true, 'platforms the registry does not provide are not managed');

    // A directory left by an extraction that stopped: files, no install record.
    write(install.root, 'dist/platforms/android/package.json', '{}');
    assert.equal(isPlatformInstalled('android', install), false);
    await ensureComponents(['native-android'], install);
    assert.equal(isPlatformInstalled('android', install), true);

    // An extraction that stopped, seen after the store switched to a registry of the same revision that does not provide the platform
    // (the public registry next to the full one): the directory is still not usable, it is not a plugin of this machine.
    await assert.rejects(ensureComponents(['native-ohos'], install), /unpacked 2 files; its index entry lists 3/);
    assert.ok(fs.existsSync(path.join(install.root, 'dist/platforms/ohos/package.json')));
    assert.equal(isPlatformInstalled('ohos', install), false);
    const smaller = await handRegistry(path.join(root, 'public'), { project: { deps: [], packs: ['entry', 'kernel'], files: { 'dist/cli.js': '' } } }, {});
    const fromSmaller = resolveCliInstall(entry, { COCOS_CLI_STORE: path.join(root, 'store'), COCOS_CLI_REGISTRY: smaller.registry });
    assert.equal(fromSmaller.root, install.root);
    await describeComponents(fromSmaller);
    assert.equal(isPlatformInstalled('ohos', fromSmaller), false);
    assert.equal(isPlatformInstalled('a-plugin-of-this-machine', fromSmaller), true);
    assert.equal(isPlatformInstalled('android', fromSmaller), true, 'what was installed to the end is usable under either registry');
});

test('in the repository catalog every platform whose configuration is a pack of its own is a platform some component provides', () => {
    const catalog = read(path.join(cli, 'src/entry/catalog.json'));
    const packs = read(path.join(cli, 'src/core/packs/packs.json')).packs;
    const configs = Object.keys(packs).filter(name => name.startsWith('platform-'));
    assert.ok(configs.includes('platform-web-desktop'));
    for (const pack of configs) {
        const platform = pack.slice('platform-'.length);
        assert.ok(catalog.platforms[platform], `${pack}: the installer looks for the configuration of a platform under this name`);
        // The builder of the platform depends on its configuration, so a machine that can build it has both.
        assert.ok(packs[`builder-${platform}`].deps.includes(pack), pack);
    }
});

const lockOptions = (timeoutMs, more = {}) => ({ timeoutMs, waiting: 'waiting', timedOut: owner => `timed out${owner}`, ...more });
const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid;

test('a lock file that names no complete owner is unreadable, and is only taken over after the grace period', needsBuild, async t => {
    const { withDirectoryLock } = require(path.join(cli, 'dist', 'entry', 'store.js'));
    const root = temporary(t);
    const lock = path.join(root, 'lock');
    t.mock.method(console, 'error', () => undefined);
    for (const text of ['{', '{}', '{"pid":"12"}', '{"pid":12}', '{"pid":-1,"host":"x"}', 'null']) {
        write(root, 'lock/another.json', text);
        await assert.rejects(withDirectoryLock(lock, lockOptions(300), async () => 'stolen'), /timed out/, `incomplete owner ${text} is not an abandoned lock`);
        assert.deepEqual(fs.readdirSync(lock), ['another.json']);
    }
    assert.equal(await withDirectoryLock(lock, lockOptions(5000, { graceMs: 100, pollMs: 20 }), async () => 'taken over'), 'taken over');
    assert.deepEqual(fs.readdirSync(root), [], 'the lock and what was prepared to take it are gone');
});

test('waiters that find a dead owner cannot both take the lock', needsBuild, async t => {
    const { withDirectoryLock } = require(path.join(cli, 'dist', 'entry', 'store.js'));
    const root = temporary(t);
    const lock = path.join(root, 'lock');
    t.mock.method(console, 'error', () => undefined);
    for (let round = 0; round < 5; round++) {
        write(root, 'lock/abandoned.json', { pid: deadPid(), host: os.hostname(), since: Date.now() });
        let inside = 0;
        let maximum = 0;
        let entered = 0;
        await Promise.all(Array.from({ length: 8 }, () => withDirectoryLock(lock, lockOptions(20_000, { pollMs: 10 }), async () => {
            inside++; entered++;
            maximum = Math.max(maximum, inside);
            await new Promise(resolve => setTimeout(resolve, 20));
            inside--;
        })));
        assert.equal(maximum, 1, 'at most one holder at a time');
        assert.equal(entered, 8);
        assert.deepEqual(fs.readdirSync(root), []);
    }
});

test('the lock owner is written whole under a name of its own, and a holder releases nothing but that', needsBuild, async t => {
    const { withDirectoryLock } = require(path.join(cli, 'dist', 'entry', 'store.js'));
    const root = temporary(t);
    const lock = path.join(root, 'lock');
    await withDirectoryLock(lock, lockOptions(1000), async () => {
        const names = fs.readdirSync(lock);
        assert.equal(names.length, 1, 'one owner file and nothing else');
        const owner = read(path.join(lock, names[0]));
        assert.equal(owner.pid, process.pid);
        assert.equal(owner.host, os.hostname());
        assert.equal(names[0], `${owner.token}.json`);
        // The lock was taken over while this holder was stalled: its file is gone and the new holder's is there.
        fs.rmSync(path.join(lock, names[0]));
        write(root, 'lock/someone-else.json', { pid: process.pid, host: os.hostname(), since: 1, token: 'someone-else' });
    });
    assert.deepEqual(fs.readdirSync(lock), ['someone-else.json']);
});

test('a waiter stalled since it saw an abandoned lock cannot remove the lock taken after it', needsBuild, async t => {
    const { withDirectoryLock, readLockOwners, dropLockOwners } = require(path.join(cli, 'dist', 'entry', 'store.js'));
    const root = temporary(t);
    const lock = path.join(root, 'lock');
    t.mock.method(console, 'error', () => undefined);
    write(root, 'lock/abandoned.json', { pid: deadPid(), host: os.hostname(), since: Date.now() });
    // The first waiter saw the abandoned lock and decided to take it over, then stalled. For how long makes no difference.
    const seen = (await readLockOwners(lock)).map(entry => entry.name);
    assert.deepEqual(seen, ['abandoned.json']);

    // A second waiter took it over and is at work.
    let entered;
    let finish;
    const inside = new Promise(resolve => { entered = resolve; });
    const holder = withDirectoryLock(lock, lockOptions(5000), () => { entered(); return new Promise(resolve => { finish = resolve; }); });
    await inside;
    const held = fs.readdirSync(lock);
    assert.equal(held.length, 1);
    assert.notEqual(held[0], 'abandoned.json');

    // The first waiter resumes and removes what it saw: the name of the abandoned lock. The lock held now is untouched,
    // and nobody else gets in while it is held.
    await dropLockOwners(lock, seen);
    assert.deepEqual(fs.readdirSync(lock), held);
    await assert.rejects(withDirectoryLock(lock, lockOptions(300, { pollMs: 20 }), async () => 'entered'), /timed out/);
    assert.deepEqual(fs.readdirSync(lock), held);

    finish();
    await holder;
    assert.deepEqual(fs.readdirSync(root), []);
});

test('a lock held from another machine, or by a process number in use on this one, is not taken over; the error names the file to delete', needsBuild, async t => {
    const { withDirectoryLock } = require(path.join(cli, 'dist', 'entry', 'store.js'));
    const root = temporary(t);
    const lock = path.join(root, 'lock');
    t.mock.method(console, 'error', () => undefined);
    const file = path.join(lock, 'elsewhere.json');
    write(root, 'lock/elsewhere.json', { pid: deadPid(), host: 'another-machine', since: 1, token: 'elsewhere' });
    await assert.rejects(withDirectoryLock(lock, lockOptions(300, { pollMs: 20 }), async () => 'stolen'), error => {
        assert.match(error.message, /^timed out \(pid \d+\)\. It was started on another-machine, which cannot be checked from this machine\./);
        assert.ok(error.message.includes(`delete ${file} and try again`), error.message);
        return true;
    });
    // A process number that is in use here (this test's parent, or init) may belong to another program by now.
    write(root, 'lock/elsewhere.json', { pid: process.ppid || 1, host: os.hostname(), since: 1, token: 'elsewhere' });
    await assert.rejects(withDirectoryLock(lock, lockOptions(300, { pollMs: 20 }), async () => 'stolen'), error => {
        assert.ok(error.message.includes(`is running on this machine`) && error.message.includes(`delete ${file} and try again`), error.message);
        return true;
    });
    assert.deepEqual(fs.readdirSync(lock), ['elsewhere.json']);
    // Deleting the named file is all it takes.
    fs.rmSync(file);
    assert.equal(await withDirectoryLock(lock, lockOptions(2000, { pollMs: 20 }), async () => 'entered'), 'entered');
    assert.deepEqual(fs.readdirSync(root), []);
});

test('a lock that records this very process but that it does not hold was left by an earlier process with the same number', needsBuild, async t => {
    const { withDirectoryLock } = require(path.join(cli, 'dist', 'entry', 'store.js'));
    const { threadId } = require('node:worker_threads');
    const root = temporary(t);
    const lock = path.join(root, 'lock');
    write(root, 'lock/earlier.json', { pid: process.pid, thread: threadId, host: os.hostname(), since: 1, token: 'earlier' });
    assert.equal(await withDirectoryLock(lock, lockOptions(2000, { pollMs: 20 }), async () => 'entered'), 'entered');
    assert.deepEqual(fs.readdirSync(root), []);
});

for (const [port, take] of [
    ['the CLI component installer', (lock, options, action) => require(path.join(cli, 'dist', 'entry', 'store.js')).withDirectoryLock(lock, lockOptions(options.timeoutMs, options), action)],
    ['the engine installer and the publishers', (lock, options, action) => require('../engine-parts').withDirectoryLock(lock, action, options)],
]) {
    test(`two brief failures to read the owner of a lock, far apart, are not one long one (${port})`, needsBuild, async t => {
        const fsp = require('node:fs/promises');
        const root = temporary(t);
        const lock = path.join(root, 'lock');
        t.mock.method(console, 'error', () => undefined);
        // Held by a process that is running on this machine.
        write(root, 'lock/held.json', { pid: process.ppid || 1, host: os.hostname(), since: 1, token: 'held' });
        const readFile = fsp.readFile;
        const started = Date.now();
        let failures = 0;
        t.mock.method(fsp, 'readFile', async (file, ...rest) => {
            // Once at the start and once again well after the grace period: another program had the file open for a moment.
            if (String(file) === path.join(lock, 'held.json') && (failures === 0 || (failures === 1 && Date.now() - started > 500))) {
                failures++;
                throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
            }
            return readFile(file, ...rest);
        });
        await assert.rejects(take(lock, { timeoutMs: 1500, graceMs: 200, pollMs: 20 }, async () => 'stolen'), /timed out|Timed out/);
        assert.equal(failures, 2);
        assert.deepEqual(fs.readdirSync(lock), ['held.json'], 'the lock of the live owner is still there');
    });
}

/** A protected platform package as the release stages it: verified, cut for this machine, in the directory of its partner. */
function stagePartnerPackage(platforms, partner, { directory = `sudv2@${partner}`, platform = 'openpaas', hooks = `for ${partner}` } = {}) {
    write(platforms, `${directory}/package.json`, {
        name: platform, version: '1.0.0', cocosPlatformTargets: [host],
        cocosPlatformKey: { environment: 'dev', releaseId: 'r1', channelCode: partner, platformCode: platform },
        contributes: { builder: { register: true, platform, config: './loader/config.cjs', hooks: './loader/hooks.cjs' } },
    });
    for (const file of ['loader/config.cjs', 'loader/hooks.cjs', 'loader/loader.cjs', `loader/${host}/platform-loader.node`, 'dist/config.ccc']) {
        write(platforms, `${directory}/${file}`);
    }
    write(platforms, `${directory}/loader/modules.json`, ['dist/config.js', 'dist/hooks.js']);
    write(platforms, `${directory}/dist/hooks.ccc`, hooks);
}
const platformLock = 'a'.repeat(64);

test('one revision holds the platform packages of every partner, and a CLI installs those of its client next to the others', needsBuild, async t => {
    const { root, output } = await fixture(t);
    const platforms = temporary(t);
    stagePartnerPackage(platforms, 'cocos-cli');
    stagePartnerPackage(platforms, 'partner-b');
    const options = { source: root, output, platforms, platformLockSha256: platformLock };
    const summary = await packCliComponents(options);
    assert.deepEqual(summary.components.filter(item => item.partner).map(item => [item.name, item.partner, item.artifact]),
        [['platform-sudv2-cocos-cli', 'cocos-cli', host], ['platform-sudv2-partner-b', 'partner-b', host]]);
    const indexFile = path.join(output, '1.2.3', revisionTag(summary), 'index.json');
    const index = read(indexFile);
    // What every client shares is listed as before; the packages are listed for the partner each is encrypted for.
    assert.deepEqual(Object.keys(index.components).sort(), ['a', 'a-deps', 'base', 'base-deps', 'build', 'build-deps', 'c', 'extras', 'extras-deps']);
    assert.deepEqual(index.platforms, { web: 'build' });
    assert.deepEqual(Object.keys(index.partners).sort(), ['cocos-cli', 'partner-b']);
    // A component and a directory of its own for each partner: nothing of one is where the other's is.
    for (const partner of ['cocos-cli', 'partner-b']) {
        assert.deepEqual(index.partners[partner].platforms, { openpaas: `platform-sudv2-${partner}` });
        assert.deepEqual(Object.keys(index.partners[partner].components), [`platform-sudv2-${partner}`]);
        assert.deepEqual(index.partners[partner].components[`platform-sudv2-${partner}`].deps, ['build']);
        const packed = await entries(archiveOf(output, summary, `platform-sudv2-${partner}`, host, partner));
        assert.ok(packed.includes(`packages/platforms/sudv2@${partner}/loader/${host}/platform-loader.node`));
        assert.ok(packed.every(file => file.startsWith(`packages/platforms/sudv2@${partner}/`)), packed.join(', '));
    }
    // One entry for all of them, and publishing the same release again keeps what is published.
    assert.equal((await packCliEntry(options)).revision, summary.revision);
    assert.ok((await packCliComponents(options)).components.every(item => item.kept));
    assert.deepEqual(read(indexFile), index);
    // The platform release is part of the revision: another release of any partner is another revision, with an entry of its own.
    const next = await packCliComponents({ ...options, platformLockSha256: 'b'.repeat(64) });
    assert.notEqual(next.revision, summary.revision);
    assert.deepEqual(read(indexFile), index);

    const {
        resolveCliInstall, ensurePlatformComponents, ensureComponents, componentsFor, unprovidedPlatforms, availableComponents,
        describeComponents, isPlatformPluginInstalled, STATE_DIR,
    } = manager();
    const entry = path.join(root, 'entry');
    write(entry, 'cli-entry.json', { schemaVersion: 1, cliVersion: '1.2.3', revision: summary.revision });
    const env = { COCOS_CLI_STORE: path.join(root, 'store'), COCOS_CLI_REGISTRY: output };
    const as = client => resolveCliInstall(entry, client ? { ...env, COCOS_OAUTH_CLIENT_ID: client } : env);
    const [cli, other, nobody] = [as(), as('partner-b'), as('nobody')];
    assert.equal(cli.root, other.root, 'the same install, whoever the client is');
    const hooks = partner => fs.readFileSync(path.join(cli.root, `packages/platforms/sudv2@${partner}/dist/hooks.ccc`), 'utf8');
    const receipt = partner => read(path.join(cli.root, STATE_DIR, 'components', `platform-sudv2-${partner}.json`));
    t.mock.method(console, 'error', () => undefined);

    // Without a client of its own the CLI is the client cocos-cli.
    assert.deepEqual(await ensurePlatformComponents('openpaas', cli), ['a-deps', 'base-deps', 'base', 'a', 'build-deps', 'build', 'platform-sudv2-cocos-cli']);
    assert.deepEqual([hooks('cocos-cli'), receipt('cocos-cli').partner], ['for cocos-cli', 'cocos-cli']);
    assert.equal(read(path.join(cli.root, STATE_DIR, 'components', 'build.json')).partner, undefined);
    assert.equal(isPlatformPluginInstalled('sudv2@cocos-cli', 'openpaas', cli), true);

    // Another client cannot open that package: to it that directory is not a usable platform. Its own package is installed
    // next to it, and the one a build of the first client may be reading is left exactly as it is.
    write(cli.root, 'packages/platforms/sudv2@cocos-cli/in-use.txt', 'a build of cocos-cli is reading this directory');
    const before = fs.statSync(path.join(cli.root, 'packages/platforms/sudv2@cocos-cli/dist/hooks.ccc')).mtimeMs;
    assert.equal(isPlatformPluginInstalled('sudv2@cocos-cli', 'openpaas', other), false);
    assert.deepEqual(await componentsFor([], ['openpaas'], other), ['platform-sudv2-partner-b']);
    assert.deepEqual(await ensurePlatformComponents('openpaas', other), ['platform-sudv2-partner-b']);
    assert.deepEqual([hooks('partner-b'), receipt('partner-b').partner], ['for partner-b', 'partner-b']);
    assert.equal(isPlatformPluginInstalled('sudv2@partner-b', 'openpaas', other), true);
    assert.ok(fs.existsSync(path.join(cli.root, 'packages/platforms/sudv2@cocos-cli/in-use.txt')), 'the directory of the other partner is not touched');
    assert.equal(fs.statSync(path.join(cli.root, 'packages/platforms/sudv2@cocos-cli/dist/hooks.ccc')).mtimeMs, before);
    assert.deepEqual([hooks('cocos-cli'), receipt('cocos-cli').partner], ['for cocos-cli', 'cocos-cli']);
    // Both stay installed, each for its client: nothing is installed again when the client changes back and forth.
    assert.equal(isPlatformPluginInstalled('sudv2@cocos-cli', 'openpaas', cli), true);
    assert.equal(isPlatformPluginInstalled('sudv2@partner-b', 'openpaas', cli), false);
    assert.deepEqual(await ensurePlatformComponents('openpaas', cli), []);
    assert.deepEqual(await ensurePlatformComponents('openpaas', other), []);
    // Also for a client that has not looked at the registry yet: what the install record says is enough.
    fs.rmSync(path.join(cli.root, STATE_DIR, 'indexes'), { recursive: true });
    const fresh = resolveCliInstall(entry, { COCOS_CLI_STORE: env.COCOS_CLI_STORE, COCOS_CLI_REGISTRY: path.join(root, 'gone'), COCOS_OAUTH_CLIENT_ID: 'partner-b' });
    assert.equal(isPlatformPluginInstalled('sudv2@cocos-cli', 'openpaas', fresh), false);

    // A client the registry has no package for: it is told so, not given another partner's package.
    assert.equal(isPlatformPluginInstalled('sudv2@cocos-cli', 'openpaas', nobody), false);
    assert.equal(isPlatformPluginInstalled('sudv2@partner-b', 'openpaas', nobody), false);
    assert.deepEqual(await componentsFor([], ['openpaas'], nobody), []);
    await assert.rejects(ensurePlatformComponents('openpaas', nobody),
        error => error.message === 'The build platform openpaas is published in this registry for other clients only. This CLI runs as the client "nobody"; the client is named by COCOS_OAUTH_CLIENT_ID.');
    assert.deepEqual(await unprovidedPlatforms(['openpaas', 'web', 'nowhere'], nobody), { unknown: ['openpaas', 'nowhere'], provided: ['web'], otherClients: ['openpaas'] });
    assert.deepEqual(await unprovidedPlatforms(['openpaas'], other), { unknown: [], provided: ['openpaas', 'web'], otherClients: [] });
    await assert.rejects(ensureComponents(['platform-sudv2-partner-b'], nobody), /Unknown CLI component "platform-sudv2-partner-b"/);
    await assert.rejects(ensureComponents(['platform-sudv2-partner-b'], cli), /Unknown CLI component "platform-sudv2-partner-b"/);
    const partnerComponents = names => names.filter(name => name.startsWith('platform-'));
    assert.deepEqual(partnerComponents((await describeComponents(nobody)).components.map(component => component.name)), []);
    assert.deepEqual(partnerComponents(await availableComponents(nobody)), []);
    assert.deepEqual(partnerComponents(await availableComponents(other)), ['platform-sudv2-partner-b']);
    // A platform no partner has is still left to the build to refuse: it may be a plugin placed on the machine.
    assert.deepEqual(await ensurePlatformComponents('nowhere', nobody), []);

    // An index that lists one component name twice, for every client and for a partner or for two partners, is not used.
    for (const [name, change] of [
        ['shared-and-partner', ambiguous => { ambiguous.partners['partner-b'].components.build = ambiguous.components.build; }],
        ['two-partners', ambiguous => { ambiguous.partners['partner-b'].components['platform-sudv2-cocos-cli'] = ambiguous.partners['cocos-cli'].components['platform-sudv2-cocos-cli']; }],
    ]) {
        const broken = path.join(root, name);
        fs.cpSync(output, broken, { recursive: true });
        const ambiguous = read(indexFile);
        change(ambiguous);
        write(broken, path.relative(output, indexFile), ambiguous);
        await assert.rejects(ensureComponents(['base'], resolveCliInstall(entry, { COCOS_CLI_STORE: path.join(root, `store-${name}`), COCOS_CLI_REGISTRY: broken })), /has an invalid index/, name);
    }
});

test('a platform package with a server-managed key is packed for its partner only, from the directory of that partner', async t => {
    const { root, output } = await fixture(t);
    const plan = platforms => planCliComponents({ source: root, platforms, platformLockSha256: platformLock });
    const staged = stage => { const platforms = temporary(t); stage(platforms); return platforms; };

    // The directory names the partner: the packages of two partners never share one on a machine.
    await assert.rejects(plan(staged(platforms => stagePartnerPackage(platforms, 'partner-b', { directory: 'sudv2' }))),
        /Protected platform sudv2 is encrypted for the partner partner-b\. Stage it in a directory of that partner: <directory>@partner-b/);
    await assert.rejects(plan(staged(platforms => stagePartnerPackage(platforms, 'partner-b', { directory: 'sudv2@partner-c' }))),
        /Protected platform sudv2@partner-c is encrypted for the partner partner-b/);
    // A key that names no partner, or a name that cannot be a directory, is refused.
    for (const partner of [undefined, '', 'not/a-name', '.hidden']) {
        await assert.rejects(plan(staged(platforms => stagePartnerPackage(platforms, partner, { directory: 'sudv2@x' }))),
            /Protected platform sudv2@x does not name the partner its key belongs to \(cocosPlatformKey\.channelCode\)/, String(partner));
    }
    // Two partners whose names give the same component name, and so the same install record, cannot share a release.
    await assert.rejects(plan(staged(platforms => { stagePartnerPackage(platforms, 'partner-b'); stagePartnerPackage(platforms, 'partner.b'); })),
        /Platform plugin component name is taken: platform-sudv2-partner-b/);
    // A partner has one package for a platform...
    await assert.rejects(plan(staged(platforms => { stagePartnerPackage(platforms, 'partner-b'); stagePartnerPackage(platforms, 'partner-b', { directory: 'other@partner-b' }); })),
        /Platform "openpaas" is provided by both platform-other-partner-b and platform-sudv2-partner-b/);
    // ...and a platform is either shared by every client or published per partner, whichever comes first.
    const plain = (platforms, directory) => write(platforms, `${directory}/package.json`, { name: 'demo', contributes: { builder: { register: true, platform: 'demo' } } });
    await assert.rejects(plan(staged(platforms => { plain(platforms, 'a-plain'); stagePartnerPackage(platforms, 'partner-b', { directory: 'b@partner-b', platform: 'demo' }); })),
        /Platform "demo" is provided by both platform-a-plain and platform-b-partner-b/);
    await assert.rejects(plan(staged(platforms => { stagePartnerPackage(platforms, 'partner-b', { directory: 'a@partner-b', platform: 'demo' }); plain(platforms, 'b-plain'); })),
        /Platform "demo" is provided by both platform-a-partner-b and platform-b-plain/);
    // A platform of the CLI itself is not replaced for one partner.
    await assert.rejects(plan(staged(platforms => stagePartnerPackage(platforms, 'partner-b', { directory: 'web@partner-b', platform: 'web' }))),
        /Platform "web" is provided by both build and platform-web-partner-b/);

    // An index that was written from another plan is refused, for the part of a partner as well.
    const platforms = staged(directory => stagePartnerPackage(directory, 'partner-b'));
    const options = { source: root, output, platforms, platformLockSha256: platformLock, force: true };
    const summary = await packCliComponents(options);
    const indexFile = path.join(output, '1.2.3', revisionTag(summary), 'index.json');
    const index = read(indexFile);
    const component = index.partners['partner-b'].components['platform-sudv2-partner-b'];
    for (const [change, message] of [
        [changed => { changed.partners['partner-x'] = { components: { 'platform-sudv2-partner-x': component }, platforms: {} }; },
            /Unexpected platform component platform-sudv2-partner-x of the partner partner-x in the existing index/],
        [changed => { changed.partners['partner-b'].components.build = changed.components.build; },
            /Unexpected platform component build of the partner partner-b in the existing index/],
        [changed => { changed.components['platform-sudv2-partner-b'] = component; },
            /Unexpected platform component platform-sudv2-partner-b in the existing index/],
        [changed => { changed.partners['partner-b'].platforms.demo = 'platform-sudv2-partner-b'; },
            /Unexpected platform mapping for demo of the partner partner-b in the existing index/],
        [changed => { changed.platforms.openpaas = 'platform-sudv2-partner-b'; },
            /Unexpected platform mapping for openpaas in the existing index/],
    ]) {
        const changed = structuredClone(index);
        change(changed);
        write(output, path.relative(output, indexFile), changed);
        await assert.rejects(packCliComponents(options), message);
        await assert.rejects(packCliEntry(options), message);
    }
    write(output, path.relative(output, indexFile), index);
    assert.equal((await packCliComponents(options)).revision, summary.revision);
});

test('a release that names several partners carries the package of each, and its revision covers the platform release of every one', async t => {
    const { root } = await fixture(t);
    const output = temporary(t);
    const source = path.join(output, 'cocos-cli-test');
    fs.renameSync(root, source);
    const { packReleaseCliComponents } = require('../release-cli-components');
    t.mock.method(require('../republish-platform-npm.cjs'), 'republishPlatformNpm', () => assert.fail('CDN-only packaging cannot publish'));
    const locks = { 'partner-a': 'a'.repeat(64), 'partner-b': 'b'.repeat(64) };
    const asked = [];
    t.mock.method(require('../release-platform-npm.cjs'), 'preparePlatformNpmFiles', async options => {
        asked.push([options.partner, options.environment, options.downloadBase, options.npmComponents]);
        const file = (name, content) => ({ path: 'packages/platforms/sudv2/' + name, mode: 0o644, content });
        // The package declares runtime dependencies: they are installed where the package of this partner is staged.
        return { metadata: { installPlatformDependencies: ['packages/platforms/sudv2/'], platformReleaseLockSha256: locks[options.partner] }, files: [
            file('package.json', JSON.stringify({
                name: 'sudv2', cocosPlatformKey: { ...platformKey, channelCode: options.partner, environment: options.environment },
                contributes: { builder: { register: true, platform: 'openpaas' } },
            })),
            file('dist/config.ccc', 'for ' + options.partner),
        ] };
    });
    const installed = [];
    t.mock.method(require('../release-files'), 'installPlatformDependencies', async (staging, directories) => {
        for (const directory of directories) {
            const manifest = read(path.join(staging, directory, 'package.json'));
            installed.push([directory, manifest.cocosPlatformKey.channelCode]);
            write(staging, directory + 'node_modules/dependency/index.js', 'installed for ' + manifest.cocosPlatformKey.channelCode);
        }
    });
    const platformSource = { environment: 'fat', partners: Object.keys(locks).map(partner => ({ partner, downloadBase: `https://cdn.example.test/${partner}/` })) };
    const pack = async () => {
        const { zipFile } = await packReleaseCliComponents({ releaseDir: source, zipFile: source + '.zip' }, { platformSource });
        const zip = await require('jszip').loadAsync(fs.readFileSync(zipFile));
        fs.rmSync(zipFile);
        const registry = JSON.parse(await zip.file('index.json').async('string'));
        return { zip, index: JSON.parse(await zip.file(registry.versions['1.2.3'].index).async('string')) };
    };
    const { zip, index } = await pack();
    assert.deepEqual(asked, [
        ['partner-a', 'fat', 'https://cdn.example.test/partner-a/', true], ['partner-b', 'fat', 'https://cdn.example.test/partner-b/', true],
    ]);
    assert.deepEqual(Object.keys(index.components).sort(), ['a', 'a-deps', 'base', 'base-deps', 'build', 'build-deps', 'c', 'extras', 'extras-deps']);
    assert.deepEqual(Object.keys(index.partners).sort(), ['partner-a', 'partner-b']);
    for (const partner of Object.keys(locks)) {
        assert.deepEqual(index.partners[partner].platforms, { openpaas: `platform-sudv2-${partner}` });
        const archive = path.join(temporary(t), 'plugin.tgz');
        fs.writeFileSync(archive, await zip.file(Object.values(index.partners[partner].components[`platform-sudv2-${partner}`].artifacts)[0].file).async('nodebuffer'));
        assert.deepEqual(await entries(archive), ['dist/config.ccc', 'node_modules/dependency/index.js', 'package.json']
            .map(file => `packages/platforms/sudv2@${partner}/${file}`));
    }
    // Each package had its dependencies installed once, in its own directory, and they are in its archive.
    assert.deepEqual(installed, Object.keys(locks).map(partner => [`packages/platforms/sudv2@${partner}/`, partner]));
    // The entry in the ZIP is the one of this revision.
    const entry = path.join(output, 'entry.tgz');
    fs.writeFileSync(entry, await zip.file('npm/cocos-cli-1.2.3.tgz').async('nodebuffer'));
    const unpacked = temporary(t);
    await tar.extract({ file: entry, cwd: unpacked });
    assert.equal(read(path.join(unpacked, 'package/cli-entry.json')).revision, index.revision);

    // The same releases give the same revision; a new release of one partner gives another.
    assert.equal((await pack()).index.revision, index.revision);
    locks['partner-b'] = 'c'.repeat(64);
    assert.notEqual((await pack()).index.revision, index.revision);
});
