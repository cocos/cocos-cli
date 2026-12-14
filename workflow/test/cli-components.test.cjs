/* eslint-disable @typescript-eslint/no-require-imports */
/* global require, process, __dirname */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const tar = require('tar');
const { REQUIRED } = require('../pack-sdk');
const { getToolsForPlatform } = require('../download-tools');
const { packCliComponents, resolveComponents, PUBLIC_COMPONENTS } = require('../pack-cli-components');
const { generateCommandManifest, serialize, OUTPUT } = require('../generate-command-manifest');

const cli = path.join(__dirname, '..', '..');
const built = fs.existsSync(path.join(cli, 'dist', 'commands', 'program.js')) && fs.existsSync(OUTPUT);
const needsBuild = built ? {} : { skip: 'the CLI is not built' };
const manager = () => require(path.join(cli, 'dist', 'entry', 'components.js'));
const host = `${process.platform}-${process.arch}`;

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
    assert.deepEqual(summary.components.map(item => item.name), PUBLIC_COMPONENTS);
});

test('public profile writes a clean index without leftover components', needsBuild, async t => {
    const { root, output } = fixture(t);
    const full = path.join(output, 'full');
    const pub = path.join(output, 'public');
    await packCliComponents({ source: root, output: full });
    const summary = await packCliComponents({
        source: root, output: pub, profile: 'public', components: ['base', 'a', 'build'],
    });
    const tag = summary.revision.slice('sha256:'.length, 'sha256:'.length + 12);
    const index = read(path.join(pub, '1.2.3', tag, 'index.json'));
    assert.deepEqual(Object.keys(index.components).sort(), ['a', 'base', 'build']);
    assert.deepEqual(index.platforms, { web: 'build' });
    assert.deepEqual(Object.keys(read(path.join(pub, '1.2.3', tag, 'packages.json'))).sort(), ['a', 'base', 'build']);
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
function fixture(t) {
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
    write(root, 'static/tools/cmft/tool', 'tool');
    write(root, 'static/tools/keystore/tool', 'tool');
    // pack-sdk only keeps host tool dirs and checks their manifest origin before packing
    const hostTools = Object.fromEntries(getToolsForPlatform()
        .filter(tool => tool.dist === 'cmft' || tool.dist === 'keystore')
        .map(tool => [tool.dist, { url: tool.url, sha256: tool.sha256, installedSha256: 'fixture' }]));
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

const entries = async file => { const names = []; await tar.list({ file, onReadEntry: entry => names.push(entry.path.replace(/^\.\//, '')) }); return names.sort(); };

test('packing gives every file to one component, and every installed package to the component that refers to it', needsBuild, async t => {
    const { root, output } = fixture(t);
    const summary = await packCliComponents({ source: root, output, registry: 'https://example.test/cli' });
    const tag = summary.revision.slice('sha256:'.length, 'sha256:'.length + 12);
    const directory = path.join(output, '1.2.3', tag);
    const index = read(path.join(directory, 'index.json'));
    assert.equal(index.revision, summary.revision);
    assert.deepEqual(index.platforms, { web: 'build' });
    assert.deepEqual(Object.fromEntries(Object.entries(index.components).map(([name, component]) => [name, component.deps])),
        { base: [], a: ['base'], build: ['a'], c: ['a'], extras: [] });
    assert.deepEqual(read(path.join(directory, 'packages.json')), {
        base: ['node_modules/commander', 'node_modules/tar'], // 入口和 a 都用 commander：归到两者共同依赖的 base
        a: ['node_modules/deep', 'node_modules/shared'], // build 和 c 都用 shared，deep 跟着 shared
        build: ['node_modules/native', 'node_modules/only-build'],
        c: [],
        extras: ['node_modules/unused'],
    });
    // 有原生模块或工具的组件按机器发布
    assert.deepEqual(Object.fromEntries(Object.entries(index.components).map(([name, component]) => [name, Object.keys(component.artifacts)])),
        { base: ['any'], a: ['any'], build: [host], c: [host], extras: [host] });
    assert.deepEqual(await entries(path.join(directory, `c-${host}.tgz`)), ['dist/c/index.js', 'static/tools/cmft/tool']);
    const base = await entries(path.join(directory, 'base.tgz'));
    for (const file of ['package.json', 'dist/cli.js', 'dist/entry/cli.js', 'dist/entry/cli.d.ts', 'dist/core/packs/packs.json', 'node_modules/tar/index.js', 'workflow/engine-parts.js']) assert.ok(base.includes(file), file);
    const artifact = index.components.base.artifacts.any;
    assert.equal(artifact.file, `1.2.3/${tag}/base.tgz`);
    assert.equal(artifact.files, base.length);
    assert.equal(artifact.sha256, crypto.createHash('sha256').update(fs.readFileSync(path.join(directory, 'base.tgz'))).digest('hex'));
    assert.deepEqual(read(path.join(output, 'index.json')), { schemaVersion: 1, latest: '1.2.3', versions: { '1.2.3': { revision: summary.revision, index: `1.2.3/${tag}/index.json` } } });

    // npm 装的包只有入口
    assert.equal(summary.entry.file, path.join(output, 'npm', 'cocos-cli-1.2.3.tgz'));
    assert.deepEqual(await entries(summary.entry.file), ['package/', 'package/cli-entry.json', 'package/dist/', 'package/dist/entry/', 'package/dist/entry/cli.js', 'package/dist/entry/commands.json', 'package/dist/entry/catalog.json', 'package/dist/entry/store.js', 'package/package.json'].sort());
    const unpacked = path.join(root, 'unpacked');
    fs.mkdirSync(unpacked);
    await tar.extract({ file: summary.entry.file, cwd: unpacked });
    assert.deepEqual(read(path.join(unpacked, 'package/cli-entry.json')), { schemaVersion: 1, cliVersion: '1.2.3', revision: summary.revision, registry: 'https://example.test/cli' });
    const manifest = read(path.join(unpacked, 'package/package.json'));
    assert.deepEqual(manifest.bin, { cocos: './dist/entry/cli.js' });
    assert.deepEqual(manifest.dependencies, { commander: '3.2.1', tar: '3.2.1' });
    // 换一个包名发布：包名和命令名跟着换，包有自己的版本号，标记里带上引擎下载源
    const renamed = await packCliComponents({ source: root, output, registry: 'https://example.test/cli', engineRegistry: 'https://example.test/engines', name: 'other', packageVersion: '0.0.1' });
    assert.equal(renamed.entry.file, path.join(output, 'npm', 'other-0.0.1.tgz'));
    fs.rmSync(unpacked, { recursive: true });
    fs.mkdirSync(unpacked);
    await tar.extract({ file: renamed.entry.file, cwd: unpacked });
    assert.deepEqual(read(path.join(unpacked, 'package/cli-entry.json')),
        { schemaVersion: 1, cliVersion: '1.2.3', revision: summary.revision, registry: 'https://example.test/cli', engineRegistry: 'https://example.test/engines', command: 'other' });
    const other = read(path.join(unpacked, 'package/package.json'));
    assert.deepEqual(other, { name: 'other', version: '0.0.1', license: 'MIT', bin: { other: './dist/entry/cli.js' }, dependencies: { commander: '3.2.1', tar: '3.2.1' } });

    // 修订号没变：已有的压缩包不重写
    const before = fs.statSync(path.join(directory, 'base.tgz')).mtimeMs;
    const again = await packCliComponents({ source: root, output });
    assert.equal(again.revision, summary.revision);
    assert.ok(again.components.every(component => component.kept));
    assert.equal(fs.statSync(path.join(directory, 'base.tgz')).mtimeMs, before);
    // 与机器无关的内容变了，修订号就变，放进另一个目录
    write(root, 'dist/a/index.js', "require('commander'); // changed");
    const changed = await packCliComponents({ source: root, output });
    assert.notEqual(changed.revision, summary.revision);
    assert.ok(fs.existsSync(path.join(directory, 'index.json')));
});

test('a file that no component claims, and a stale command manifest, stop packing', needsBuild, async t => {
    const { root, output } = fixture(t);
    write(root, 'static/readme.txt');
    await assert.rejects(packCliComponents({ source: root, output }), /not assigned to any component[\s\S]*static\/readme\.txt/);
    fs.rmSync(path.join(root, 'static/readme.txt'));
    write(root, 'dist/entry/commands.json', '{}');
    await assert.rejects(packCliComponents({ source: root, output }), /commands\.json is missing or does not match/);
    assert.ok(!fs.existsSync(output));
});

test('each platform plugin becomes a component of its own, with its own node_modules', needsBuild, async t => {
    const { root, output } = fixture(t);
    const plugins = path.join(root, 'plugins');
    write(plugins, 'WeChat/package.json', { name: 'wx', contributes: { builder: { register: true, platform: 'wechatgame' } } });
    write(plugins, 'WeChat/dist/hooks.js');
    write(plugins, 'WeChat/node_modules/dep/index.js');
    write(plugins, 'WeChat/node_modules/native-opt/package.json', { name: 'native-opt', version: '1.0.0', os: ['darwin'], cpu: ['arm64'] });
    write(plugins, 'WeChat/node_modules/native-opt/README.md', 'darwin');
    write(plugins, 'not-a-plugin/readme.md');
    const summary = await packCliComponents({ source: root, output, platforms: plugins });
    const tag = summary.revision.slice('sha256:'.length, 'sha256:'.length + 12);
    const index = read(path.join(output, '1.2.3', tag, 'index.json'));
    assert.deepEqual(index.platforms, { web: 'build', wechatgame: 'platform-wechat' });
    assert.deepEqual(index.components['platform-wechat'].deps, ['build']);
    // Restricted npm packages make the plugin host-specific; portable files still ship in that archive.
    const pluginArchive = path.join(output, '1.2.3', tag, `platform-wechat-${host}.tgz`);
    assert.ok(fs.existsSync(pluginArchive));
    assert.deepEqual(await entries(pluginArchive), [
        'packages/platforms/WeChat/dist/hooks.js',
        'packages/platforms/WeChat/node_modules/dep/index.js',
        'packages/platforms/WeChat/node_modules/native-opt/README.md',
        'packages/platforms/WeChat/node_modules/native-opt/package.json',
        'packages/platforms/WeChat/package.json',
    ]);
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
    const { root, output } = fixture(t);
    const summary = await packCliComponents({ source: root, output });
    const entry = path.join(root, 'entry');
    write(entry, 'cli-entry.json', { schemaVersion: 1, cliVersion: '1.2.3', revision: summary.revision });
    const env = { COCOS_CLI_STORE: path.join(root, 'store'), COCOS_CLI_REGISTRY: registry === undefined ? output : registry };
    return { root, output, entry, env, summary };
}

test('components are installed on demand with the components they depend on, once', needsBuild, async t => {
    const { resolveCliInstall, ensureComponents, componentsFor, isPackInstalled, ensurePack, ensurePlatformComponents, describeComponents, STATE_DIR } = manager();
    const { root, output, entry, env, summary } = await installedEntry(t);
    const install = resolveCliInstall(entry, env);
    const tag = summary.revision.slice('sha256:'.length, 'sha256:'.length + 12);
    assert.deepEqual(install, {
        managed: true, root: path.join(root, 'store', `1.2.3-${tag}`), cliVersion: '1.2.3', revision: summary.revision,
        registry: output, engineRegistry: undefined, command: 'cocos',
    });
    assert.equal(isPackInstalled('kernel', install), false);
    assert.ok(!fs.existsSync(path.join(root, 'store')), 'looking does not create the store');

    assert.deepEqual(await componentsFor(['c'], ['web', 'unknown-platform'], install), ['c', 'build']);
    assert.deepEqual(await ensureComponents(['c'], install), ['base', 'a', 'c']);
    for (const file of ['dist/cli.js', 'dist/c/index.js', 'node_modules/shared/index.js', 'node_modules/deep/index.js', 'static/tools/cmft/tool']) assert.ok(fs.existsSync(path.join(install.root, file)), file);
    for (const file of ['dist/build/index.js', 'node_modules/only-build', 'node_modules/unused', 'static/tools/keystore']) assert.ok(!fs.existsSync(path.join(install.root, file)), file);
    assert.equal(read(path.join(install.root, STATE_DIR, 'components', 'c.json')).artifact, host);
    assert.deepEqual([isPackInstalled('kernel', install), isPackInstalled('c', install), isPackInstalled('builder-common', install)], [true, true, false]);
    assert.deepEqual((await describeComponents(install)).components.map(component => [component.name, component.installed]),
        [['base', true], ['a', true], ['build', false], ['c', true], ['extras', false]]);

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

test('a complete CLI never downloads components', needsBuild, async t => {
    const { resolveCliInstall, ensureComponents, isPackInstalled, describeComponents } = manager();
    const root = temporary(t);
    write(root, 'package.json', { version: '9.9.9' });
    const install = resolveCliInstall(root, { COCOS_CLI_REGISTRY: path.join(root, 'missing') });
    assert.deepEqual(install, { managed: false, root, cliVersion: '9.9.9', command: 'cocos' });
    assert.deepEqual(await ensureComponents(['anything'], install), []);
    assert.equal(isPackInstalled('anything', install), true);
    const report = await describeComponents(install);
    assert.ok(report.components.length && report.components.every(component => component.installed === null));
    assert.equal(resolveCliInstall(cli, {}).managed, false, 'the source checkout is a complete CLI');
});

test('a relative COCOS_CLI_STORE becomes an absolute install root', needsBuild, async t => {
    const { resolveCliInstall, cliStoreRoot } = manager();
    const { root, output, summary } = await (async () => {
        const { root, output } = fixture(t);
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
        assert.equal(install.root, path.join(root, 'cache', `1.2.3-${tag}`));
    } finally {
        process.chdir(cwd);
    }
});

test('switching COCOS_CLI_REGISTRY does not reuse another registry index', needsBuild, async t => {
    const { resolveCliInstall, ensureComponents, componentsFor } = manager();
    const { root, output } = fixture(t);
    const full = path.join(output, 'full');
    const pub = path.join(output, 'public');
    const summary = await packCliComponents({ source: root, output: full });
    await packCliComponents({ source: root, output: pub, profile: 'public', components: ['base', 'a', 'build'] });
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
    assert.ok(fs.existsSync(path.join(switched.root, 'static/tools/keystore/tool')));
});
test('a damaged archive, an index of another revision and a missing registry are refused', needsBuild, async t => {
    const { resolveCliInstall, ensureComponents, STATE_DIR } = manager();
    const { output, entry, env, summary } = await installedEntry(t);
    const tag = summary.revision.slice('sha256:'.length, 'sha256:'.length + 12);
    const install = resolveCliInstall(entry, env);
    fs.appendFileSync(path.join(output, '1.2.3', tag, 'base.tgz'), 'x');
    await assert.rejects(ensureComponents(['base'], install), /Cannot download .*base\.tgz: expected/);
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
async function handRegistry(root) {
    const revision = `sha256:${'ab'.repeat(32)}`;
    const directory = path.join(root, 'registry', '0.2.0', 'abababababab');
    const components = {
        project: { deps: [], packs: ['entry', 'kernel', 'backend'], files: { 'dist/cli.js': "console.log('RUNTIME ' + process.argv.slice(2).join(' '));" } },
        'build-web': { deps: ['project'], packs: ['builder-common'], files: { 'dist/build.js': '' } },
        'native-android': { deps: ['build-web'], packs: ['builder-android'], files: { 'dist/android.js': '' } },
        mcp: { deps: ['project'], packs: ['mcp'], files: { 'dist/mcp.js': '' } },
    };
    const index = { schemaVersion: 1, cliVersion: '0.2.0', revision, components: {}, platforms: { android: 'native-android', 'web-mobile': 'build-web' } };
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
    const run = (args, registryPath = registry) => spawnSync(process.execPath, [path.join(entry, 'dist', 'entry', 'cli.js'), ...args], {
        encoding: 'utf8',
        env: { ...process.env, NODE_PATH: path.join(cli, 'node_modules'), COCOS_CLI_STORE: store, COCOS_CLI_REGISTRY: registryPath },
    });
    const installed = () => fs.existsSync(store) ? fs.readdirSync(path.join(store, '0.2.0-abababababab', '.cli-components', 'components')).sort() : [];

    const help = run(['--help']);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /^Usage: other /, 'the command goes by the name it was published under');
    for (const command of ['build', 'create', 'doctor', 'engine', 'component', 'start-mcp-server']) assert.match(help.stdout, new RegExp(`^  ${command}\\b`, 'm'));
    assert.match(run(['build', '--help']).stdout, /-p, --platform <platform>/);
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
    assert.deepEqual(installed(), ['project.json']);
    // 运行时从组件目录里的记录知道下载源和命令名
    const state = () => read(path.join(store, '0.2.0-abababababab', '.cli-components', 'cli.json'));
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

    // 同一个修订号换了入口包：记录跟着入口走
    write(entry, 'cli-entry.json', { schemaVersion: 1, cliVersion: '0.2.0', revision, engineRegistry: 'https://example.test/moved', command: 'other' });
    assert.equal(run(['doctor']).status, 0);
    assert.equal(state().engineRegistry, 'https://example.test/moved');
});
