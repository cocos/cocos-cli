/* eslint-disable @typescript-eslint/no-require-imports */
/* global require, process, __dirname */
require('./release-engine-sdk.test.cjs');
require('./release-version.test.cjs');
require('./build-simulator-runtime.test.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { resolveEnginePath } = require('../engine-path');
const { setupDev } = require('../setup-dev');
const { installEngine } = require('../install-engine');
const { materializeAssetDbWorkspace } = require('../materialize-asset-db-workspace');
const { init } = require('../init');
const UpdateRepo = require('../update-repo');
const { getToolsForPlatform } = require('../download-tools');
const { collectReleaseFiles, copyReleaseFile, removePrivateReleaseFiles, pruneTypeScriptEditorFiles, toolManifestPath } = require('../release-files');

function fixture(t) {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cocos install workflow ')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    return root;
}
function write(root, name, content = '') {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
    return file;
}
test('release scan cannot import outside files through junctions or fixed tool globs', async t => {
    const root = fixture(t);
    const outside = fixture(t);
    write(outside, 'config.local.json', 'private');
    write(outside, 'mock.key', 'private');
    fs.symlinkSync(outside, path.join(root, 'assets-link'), 'junction');
    fs.mkdirSync(path.join(root, 'packages/platforms/demo'), { recursive: true });
    fs.symlinkSync(outside, path.join(root, 'packages/platforms/demo/dist'), 'junction');
    assert.deepEqual((await collectReleaseFiles(root, [], 'win32')).files, []);
    fs.mkdirSync(path.join(root, 'static/tools'), { recursive: true });
    fs.symlinkSync(outside, path.join(root, 'static/tools/keystore'), 'junction');
    await assert.rejects(collectReleaseFiles(root, [], 'win32'), /Refusing linked release input: static\/tools\/keystore/);
});

test('macOS release preserves internal executable and framework links', { skip: process.platform === 'win32' }, async t => {
    const root = fixture(t);
    const destination = fixture(t);
    const tool = 'static/tools/cmft';
    const binary = `${tool}/node_modules/quickgame-cli/bin/index.js`;
    const entry = `${tool}/node_modules/.bin/quickgame`;
    const current = `${tool}/framework/Versions/Current`;
    const frameworkEntry = `${tool}/framework/tool`;
    fs.chmodSync(write(root, binary, '#!/bin/sh\necho 0.1.23\n'), 0o755);
    fs.mkdirSync(path.dirname(path.join(root, entry)), { recursive: true });
    fs.symlinkSync('../quickgame-cli/bin/index.js', path.join(root, entry));
    write(root, `${tool}/framework/Versions/A/tool`, 'framework');
    fs.symlinkSync('A', path.join(root, current));
    fs.symlinkSync('Versions/Current/tool', path.join(root, frameworkEntry));
    const url = getToolsForPlatform('darwin').find(item => item.dist === 'cmft').url;
    write(root, toolManifestPath, { 'cmft': { url } });

    const { files } = await collectReleaseFiles(root, [], 'darwin');
    for (const file of files) {
        await copyReleaseFile(path.join(root, file), path.join(destination, file), file);
    }
    assert.equal(fs.readlinkSync(path.join(destination, entry)), '../quickgame-cli/bin/index.js');
    assert.equal(execFileSync(path.join(destination, entry), ['--version'], { encoding: 'utf8' }).trim(), '0.1.23');
    assert.equal(fs.readFileSync(path.join(destination, frameworkEntry), 'utf8'), 'framework');

    fs.symlinkSync('../../../outside', path.join(root, tool, 'external'));
    await assert.rejects(collectReleaseFiles(root, [], 'darwin'), /Refusing external release tool link/);
});

function prepared(root, engine = 'my engine') {
    write(root, 'config.local.json', { project: 'preserve-me', enginePath: engine });
    for (const file of ['package.json', 'bin/.declarations/cc.d.ts', 'bin/.declarations/cc.editor.d.ts', 'bin/.cache/dev-cli/editor/loader.js']) write(root, `${engine}/${file}`, '{}');
    return path.join(root, engine);
}
function repoConfig(root, dist = 'packages/engine') {
    write(root, 'repo.json', { engine: { repo: 'https://example.invalid/engine.git', dist, tag: '4.0.0' }, external: { repo: 'https://example.invalid/external.git', dist: `${dist}/native/external`, tag: '1.0.0' } });
}

test('local default supports relative paths with spaces, absolute paths and explicit overrides', t => {
    const root = fixture(t);
    assert.equal(resolveEnginePath(root), path.join(root, 'packages/engine'));
    write(root, 'config.local.json', { project: 'unchanged' });
    assert.equal(resolveEnginePath(root), path.join(root, 'packages/engine'));
    write(root, 'config.local.json', { project: 'unchanged', enginePath: '../my engine' });
    assert.equal(resolveEnginePath(root), path.resolve(root, '../my engine'));
    const absolute = path.join(root, 'another engine');
    write(root, 'config.local.json', { project: 'unchanged', enginePath: absolute });
    assert.equal(resolveEnginePath(root), absolute);
    assert.equal(resolveEnginePath(root, './override engine'), path.resolve('./override engine'));
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'config.local.json'))).project, 'unchanged');
});

test('invalid local configuration fails instead of silently using another engine', t => {
    const root = fixture(t);
    for (const config of ['{', 'null', '[]', '{"enginePath":" "}', '{"enginePath":42}']) {
        write(root, 'config.local.json', config);
        assert.throws(() => resolveEnginePath(root), /config.local.json/);
    }
    assert.equal(resolveEnginePath(root, './explicit'), path.resolve('./explicit'));
    assert.throws(() => resolveEnginePath(root, ''), /non-empty/);
});

test('compiled CLI global paths honor local config when launched outside the CLI directory', t => {
    const root = fixture(t);
    const cliRoot = path.resolve(__dirname, '../..');
    const ts = require('typescript');
    const source = fs.readFileSync(path.join(cliRoot, 'src/global.ts'), 'utf8');
    write(root, 'dist/global.js', ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText);
    for (const file of ['engine-path.js', 'engine-parts.js']) write(root, `workflow/${file}`, fs.readFileSync(path.join(cliRoot, 'workflow', file), 'utf8'));
    write(root, 'config.local.json', { enginePath: '../external engine' });
    const output = execFileSync(process.execPath, ['-e', 'process.stdout.write(require(process.argv[1]).GlobalPaths.enginePath)', path.join(root, 'dist/global.js')], { cwd: os.tmpdir(), encoding: 'utf8' });
    assert.equal(output, path.resolve(root, '../external engine'));
});

test('SDK opt-out runs the actual npm install lifecycle without engine or build prerequisites', t => {
    const root = fixture(t);
    const cliRoot = path.resolve(__dirname, '../..');
    const pkg = JSON.parse(fs.readFileSync(path.join(cliRoot, 'package.json')));
    const scripts = Object.fromEntries(Object.entries(pkg.scripts).filter(([name]) => ['preinstall', 'install', 'postinstall', 'prepublish', 'preprepare', 'prepare', 'postprepare'].includes(name)));
    write(root, 'package.json', { name: 'cocos-install-regression', version: '1.0.0', private: true, scripts });
    write(root, 'workflow/postinstall.js', fs.readFileSync(path.join(cliRoot, 'workflow/postinstall.js'), 'utf8'));
    const sentinel = write(root, 'packages/engine/local-source.txt', 'do not change');
    const before = fs.statSync(sentinel).mtimeMs;
    const npm = process.env.npm_execpath || path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
    const output = execFileSync(process.execPath, [npm, 'install', '--offline', '--no-audit', '--no-fund', '--ignore-scripts=false'], {
        cwd: root, encoding: 'utf8', timeout: 60000,
        env: { ...process.env, COCOS_SKIP_POSTINSTALL_PREPARE: 'true', FORCE_UPDATE: 'true', npm_config_cache: path.join(root, 'npm-cache') },
    });
    assert.match(output, /Dependencies installed/);
    assert.equal(fs.statSync(sentinel).mtimeMs, before);
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'do not change');
    for (const name of ['dist', 'packages/engine/bin', 'packages/cc-module']) assert.equal(fs.existsSync(path.join(root, name)), false);
});

test('published SDK installs and compiles only an explicitly configured engine source', t => {
    const root = fixture(t);
    const cli = path.join(root, 'cli');
    const engine = path.join(root, 'custom engine');
    const cliRoot = path.resolve(__dirname, '../..');
    const { scripts } = JSON.parse(fs.readFileSync(path.join(cliRoot, 'package.json'), 'utf8'));
    write(cli, 'package.json', { name: 'cocos-sdk-install-test', version: '1.0.0', private: true, scripts: { postinstall: scripts.postinstall } });
    for (const file of ['postinstall', 'utils', 'engine-path', 'engine-parts', 'engine-compatibility', 'install-engine', 'compiler-engine']) {
        const script = `workflow/${file}.js`;
        write(cli, script, fs.readFileSync(path.join(cliRoot, script), 'utf8'));
    }
    write(cli, 'packages/engine-compiler/dist/index.js', `
        const fs = require('node:fs');
        const path = require('node:path');
        exports.compileEngine = async (engine, web) => {
            const installed = fs.readFileSync(path.join(engine, 'installed.txt'), 'utf8');
            const cache = path.join(engine, 'bin/.cache/dev-cli', web ? 'web' : 'editor');
            fs.mkdirSync(cache, { recursive: true });
            fs.writeFileSync(path.join(cache, 'loader.js'), installed);
        };
    `);
    write(root, 'engine-test-dependency/package.json', { name: 'engine-test-dependency', version: '1.0.0' });
    write(root, 'engine-test-dependency/index.js', "module.exports = 'compiled after install';");
    write(engine, 'package.json', {
        name: 'engine-install-test', version: '1.0.0', scripts: { postinstall: 'node prepare.cjs' },
        devDependencies: { 'engine-test-dependency': 'file:../engine-test-dependency' },
    });
    write(engine, 'prepare.cjs', "require('node:fs').writeFileSync('installed.txt', require('engine-test-dependency'));");
    write(engine, 'cc.config.json', '{}');
    const npm = process.env.npm_execpath || path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
    const install = () => execFileSync(process.execPath, [npm, 'install', '--offline', '--no-audit', '--no-fund', '--omit=dev', '--ignore-scripts=false'], {
        cwd: cli, encoding: 'utf8', timeout: 60000,
        env: { ...process.env, NODE_PATH: path.join(cliRoot, 'node_modules'), COCOS_SKIP_POSTINSTALL_PREPARE: 'false', npm_config_cache: path.join(root, 'npm-cache') },
    });

    // An unrelated local setting does not cause the bundled engine to be installed.
    write(cli, 'config.local.json', { project: 'a game' });
    write(cli, 'packages/engine/package.json', { name: 'bundled-engine', version: '1.0.0', scripts: { postinstall: 'node -e "process.exit(1)"' } });
    write(cli, 'packages/engine/cc.config.json', '{}');
    install();

    write(cli, 'config.local.json', { enginePath: '../custom engine' });
    const manifest = write(engine, 'engine-sdk.json', '{}');
    install();
    assert.equal(fs.existsSync(path.join(engine, 'installed.txt')), false);

    fs.unlinkSync(manifest);
    write(engine, 'native/external/emscripten/external-wasm.d.ts');
    write(engine, 'bin/.cache/dev-cli/VERSION', '4');
    write(engine, 'bin/.cache/dev-cli/editor/loader.js', 'stale');
    install();
    for (const target of ['editor', 'web']) {
        const loader = path.join(engine, 'bin/.cache/dev-cli', target, 'loader.js');
        assert.equal(fs.readFileSync(loader, 'utf8'), 'compiled after install');
    }
});

test('npm install in a release keeps the packaged AssetDB runtime available', async t => {
    const root = fixture(t);
    write(root, 'package.json', {
        name: 'cocos-release-asset-db-test', version: '1.0.0', private: true,
        workspaces: ['packages/asset-db'], dependencies: { '@cocos/asset-db': '1.0.0' },
    });
    write(root, 'packages/asset-db/package.json', { name: '@cocos/asset-db', version: '1.0.0', main: 'dist/index.js' });
    write(root, 'packages/asset-db/dist/index.js', 'exports.create = () => 42;');
    const npm = process.env.npm_execpath || path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
    const install = () => execFileSync(process.execPath, [npm, 'install', '--offline', '--no-audit', '--no-fund'], {
        cwd: root, encoding: 'utf8', timeout: 60000, env: { ...process.env, npm_config_cache: path.join(root, 'npm-cache') },
    });

    install();
    await materializeAssetDbWorkspace(root);
    assert.equal(fs.lstatSync(path.join(root, 'node_modules/@cocos/asset-db')).isSymbolicLink(), false);
    install();
    assert.equal(execFileSync(process.execPath, ['-p', "require('@cocos/asset-db').create()"], {
        cwd: root, encoding: 'utf8',
    }).trim(), '42');
});

test('CLI setup uses a prepared custom engine without compiling or installing it', async t => {
    const root = fixture(t);
    const engine = prepared(root);
    const calls = [];
    await setupDev({ root, compileEngine: false, minimalTools: true, run: async (...args) => calls.push(args) });
    assert.equal(calls.length, 3);
    assert.equal(path.basename(calls[0][1][0]), 'build-cc-module.js');
    assert.deepEqual(calls[0][1].slice(1), ['--engine-path', engine]);
    assert.equal(calls[0][2].shell, false);
    assert.deepEqual(calls[1].slice(0, 2), ['npm', ['run', 'build']]);
    assert.equal(calls[1][2].env.COCOS_BUILD_ENGINE_PATH, engine);
    assert.ok(calls[2][1].includes('--minimal'));
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'config.local.json'))).project, 'preserve-me');
});

test('source setup explicitly compiles selected engine and stops on failure', async t => {
    const root = fixture(t);
    const engine = prepared(root);
    const calls = [];
    await setupDev({ root, force: true, run: async (...args) => calls.push(args) });
    assert.equal(calls.length, 4);
    assert.ok(calls[0][1].some(arg => arg.endsWith('compiler-engine.js')));
    assert.ok(calls[0][1].includes(engine));
    assert.ok(calls[0][1].includes('--force'));
    let count = 0;
    await assert.rejects(setupDev({ root, run: async () => { count++; throw new Error('compile failed'); } }), /compile failed/);
    assert.equal(count, 1);
});

test('CLI setup reports missing engine outputs before running commands', async t => {
    const root = fixture(t);
    let count = 0;
    const run = async () => { count++; };
    await assert.rejects(setupDev({ root, compileEngine: false, run }), /Engine is missing/);
    write(root, 'packages/engine/package.json', '{}');
    await assert.rejects(setupDev({ root, compileEngine: false, run }), /missing bin/);
    assert.equal(count, 0);
});

function gitAt(cwd, ...args) {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
}

function initRepositories(t) {
    const root = fixture(t);
    const upstream = path.join(root, 'upstream').replaceAll('\\', '/');
    const engine = path.join(root, 'packages/engine');
    const external = path.join(engine, 'native/external');
    write(upstream, 'package.json', '{}');
    write(upstream, '.gitignore', '/native/external/\n/ignored.txt\n');
    write(upstream, 'tracked.txt', 'original');
    gitAt(upstream, 'init', '-b', 'main');
    const identify = cwd => {
        gitAt(cwd, 'config', 'user.email', 'test@example.invalid');
        gitAt(cwd, 'config', 'user.name', 'Test');
    };
    identify(upstream);
    gitAt(upstream, 'add', '.');
    gitAt(upstream, 'commit', '--no-gpg-sign', '-m', 'original');
    for (const cwd of [engine, external]) {
        gitAt(root, 'clone', upstream, cwd);
        identify(cwd);
        gitAt(cwd, 'checkout', '-b', 'development');
    }
    write(upstream, 'tracked.txt', 'updated');
    gitAt(upstream, 'commit', '--no-gpg-sign', '-am', 'updated');
    gitAt(upstream, 'tag', 'v2');
    const config = {
        engine: { repo: upstream, dist: 'packages/engine', tag: 'v2' },
        external: { repo: upstream, dist: 'packages/engine/native/external', branch: 'main' },
    };
    write(root, 'repo.json', config);
    return { root, upstream, engine, external, config };
}

test('init:update stashes each checkout, updates a tag and a branch, and leaves changes recoverable', async t => {
    const { root, upstream, engine, external } = initRepositories(t);
    write(engine, 'tracked.txt', 'earlier');
    gitAt(engine, 'stash', 'push', '-m', 'existing stash');
    const previous = gitAt(engine, 'rev-parse', 'refs/stash');
    write(engine, 'tracked.txt', 'staged');
    gitAt(engine, 'add', 'tracked.txt');
    write(engine, 'tracked.txt', 'unstaged');
    write(engine, 'new file.txt', 'new');
    write(engine, 'ignored.txt', 'ignored');
    write(external, 'tracked.txt', 'external change');
    const script = require('../../package.json').scripts['init:update'];
    write(root, 'package.json', { private: true, scripts: { 'init:update': script } });
    for (const name of ['init.js', 'update-repo.js', 'engine-path.js', 'engine-parts.js']) {
        write(root, 'workflow/' + name, fs.readFileSync(path.join(__dirname, '..', name), 'utf8'));
    }
    write(root, 'workflow/install-engine.js', 'exports.installEngine = async () => console.log("install called");');
    write(root, 'workflow/setup-dev.js', 'exports.setupDev = async opts => { if (!opts.force || !opts.compileEngine) throw Error("expected rebuild"); };');
    const command = process.env.npm_execpath ? [process.env.npm_execpath, 'run', 'init:update'] : script.split(' ').slice(1);
    const output = execFileSync(process.execPath, command, { cwd: root, encoding: 'utf8', stdio: 'pipe' });
    assert.match(output, /install called/);
    assert.match(output, /stash@\{0\}/);
    assert.match(output, /development/);
    for (const cwd of [engine, external]) {
        assert.equal(gitAt(cwd, 'rev-parse', 'HEAD'), gitAt(upstream, 'rev-parse', 'v2'));
        assert.equal(gitAt(cwd, 'status', '--porcelain'), '');
        assert.ok(output.includes(gitAt(cwd, 'rev-parse', 'refs/stash')));
    }
    assert.equal(gitAt(engine, 'branch', '--show-current'), '');
    assert.equal(gitAt(external, 'branch', '--show-current'), 'main');
    assert.equal(gitAt(engine, 'rev-parse', 'stash@{1}'), previous);
    assert.equal(fs.readFileSync(path.join(engine, 'ignored.txt'), 'utf8'), 'ignored');
    // A repeat on clean checkouts must not create new stashes.
    const saved = gitAt(engine, 'rev-parse', 'refs/stash');
    await init({ root, checkout: 'stash', run: async () => {} });
    assert.equal(gitAt(engine, 'rev-parse', 'refs/stash'), saved);
    gitAt(engine, 'checkout', 'development');
    gitAt(engine, 'stash', 'apply', '--index', saved);
    assert.equal(gitAt(engine, 'show', ':tracked.txt'), 'staged');
    assert.equal(fs.readFileSync(path.join(engine, 'tracked.txt'), 'utf8'), 'unstaged');
    assert.equal(fs.readFileSync(path.join(engine, 'new file.txt'), 'utf8'), 'new');
    assert.equal(gitAt(external, 'show', 'refs/stash:tracked.txt'), 'external change');
});

test('init:update preflights all origins and keeps stashes when checkout fails', async t => {
    const { root, engine, external, config } = initRepositories(t);
    const update = () => init({ root, checkout: 'stash', run: async () => assert.fail('unexpected build') });
    write(engine, 'tracked.txt', 'mine');
    write(external, 'new.txt', 'nested');
    write(root, 'repo.json', { ...config, external: { ...config.external, repo: 'https://example.invalid/fork' } });
    await assert.rejects(update(), /Origin differs/);
    assert.equal(gitAt(engine, 'stash', 'list'), '');
    assert.equal(gitAt(external, 'stash', 'list'), '');
    assert.equal(fs.readFileSync(path.join(engine, 'tracked.txt'), 'utf8'), 'mine');
    write(root, 'repo.json', { ...config, engine: { ...config.engine, tag: 'missing-tag' } });
    await assert.rejects(update(), /missing-tag/);
    assert.equal(gitAt(engine, 'show', 'refs/stash:tracked.txt'), 'mine');
    assert.equal(gitAt(external, 'show', 'refs/stash^3:new.txt'), 'nested');
});

test('init:update stops before checkout on in-progress Git operations or stash failure', async t => {
    const { root, engine, external } = initRepositories(t);
    write(engine, 'tracked.txt', 'mine');
    write(external, 'untracked.txt', 'nested');
    const marker = write(engine, '.git/MERGE_HEAD', gitAt(engine, 'rev-parse', 'HEAD'));
    const run = async () => assert.fail('unexpected build');
    await assert.rejects(init({ root, checkout: 'stash', run }), /in-progress Git operation/);
    assert.equal(gitAt(external, 'stash', 'list'), '');
    fs.unlinkSync(marker);
    const exec = (cmd, args, options) => {
        if (args[0] === 'stash' && args[1] === 'push') throw Error('stash failed');
        if (['fetch', 'checkout', 'merge'].includes(args[0])) assert.fail('unexpected update');
        return execFileSync(cmd, args, options);
    };
    await assert.rejects(init({ root, checkout: 'stash', run, exec }), /stash failed/);
    assert.equal(fs.readFileSync(path.join(engine, 'tracked.txt'), 'utf8'), 'mine');
    assert.equal(fs.readFileSync(path.join(external, 'untracked.txt'), 'utf8'), 'nested');
});

test('init reuses a prepared Engine SDK without running Git', async t => {
    const root = fixture(t);
    repoConfig(root);
    const engine = prepared(root, 'packages/engine');
    write(engine, 'engine-sdk.json', '{}');
    const calls = [];
    await init({ root, exec: () => assert.fail('must not invoke Git'), run: async (...args) => calls.push(args) });
    assert.equal(calls.length, 3);
    assert.equal(path.basename(calls[0][1][0]), 'build-cc-module.js');
});

test('init keeps development branches by default and hard mode can switch mixed-protocol checkouts', async t => {
    const root = fixture(t);
    const engine = prepared(root, 'packages/engine');
    const external = path.join(engine, 'native/external');
    write(engine, '.git/HEAD', 'ref: refs/heads/development');
    write(external, '.git/HEAD', 'ref: refs/heads/development');
    write(root, 'repo.json', {
        engine: { repo: 'https://github.com/cocos/cocos4.git', dist: 'packages/engine', tag: '4.0.0' },
        external: { repo: 'git@github.com:cocos/cocos-engine-external.git', dist: 'packages/engine/native/external', tag: '1.0.0' },
    });
    const gitCalls = [];
    const runCalls = [];
    const exec = (_cmd, args, { cwd }) => {
        if (args[0] === 'status') return '';
        if (args[0] === 'config') return cwd === engine ? 'ssh://git@github.com/cocos/cocos4.git' : 'https://github.com/cocos/cocos-engine-external';
        if (args[0] === 'branch') return 'development';
        gitCalls.push([cwd, args]);
        return '';
    };
    const run = async (...args) => runCalls.push(args);
    await init({ root, exec, run });
    assert.deepEqual(gitCalls, []);
    assert.equal(path.basename(runCalls[0][1][0]), 'build-cc-module.js');

    runCalls.length = 0;
    await init({ root, checkout: 'hard', protocol: 'https', exec, run });
    assert.deepEqual(gitCalls, [
        [engine, ['for-each-ref', '--format=%(refname)', 'refs/tags/4.0.0']],
        [engine, ['fetch', '--no-tags', 'origin', '+refs/tags/4.0.0:refs/cocos/repo-tags/4.0.0', 'refs/tags/4.0.0:refs/tags/4.0.0']],
        [engine, ['checkout', '--detach', 'refs/cocos/repo-tags/4.0.0']],
        [external, ['for-each-ref', '--format=%(refname)', 'refs/tags/1.0.0']],
        [external, ['fetch', '--no-tags', 'origin', '+refs/tags/1.0.0:refs/cocos/repo-tags/1.0.0', 'refs/tags/1.0.0:refs/tags/1.0.0']],
        [external, ['checkout', '--detach', 'refs/cocos/repo-tags/1.0.0']],
    ]);
    assert.deepEqual(runCalls[0], ['npm', ['install', '--include=dev'], { cwd: engine }]);
    assert.ok(runCalls[1][1].some(arg => arg.endsWith('compiler-engine.js')));
    assert.ok(runCalls[1][1].includes('--force'));
});

test('release sync checks the selected Engine declaration before updating external', async t => {
    const root = fixture(t);
    const engine = path.join(root, 'packages/engine');
    const external = path.join(engine, 'native/external');
    write(engine, '.git/HEAD', 'engine');
    write(external, '.git/HEAD', 'external');
    const config = {
        engine: { repo: 'https://github.com/cocos/cocos4.git', dist: 'packages/engine', tag: '4.0.0' },
        external: { repo: 'git@github.com:cocos/cocos-engine-external.git', dist: 'packages/engine/native/external', tag: '2.0.0' },
    };
    write(root, 'repo.json', config);
    const calls = [];
    const updater = new UpdateRepo({ rootDir: root, update: true, exec: (_cmd, args, { cwd }) => {
        if (args[0] === 'config') return cwd === engine ? config.engine.repo : config.external.repo;
        if (args[0] === 'checkout' && cwd === engine) {
            write(engine, 'native/external-config.json', { from: {
                type: 'github', owner: 'cocos', name: 'cocos-engine-external', checkout: '1.0.0',
            } });
        }
        if (['fetch', 'checkout'].includes(args[0])) calls.push({ cwd, args });
        return '';
    } });
    await assert.rejects(updater.run({ verifyEngineExternal: true }), /external must match the selected Engine/);
    assert(calls.some(call => call.cwd === engine && call.args[0] === 'checkout'));
    assert(!calls.some(call => call.cwd === external));

    config.external.tag = '1.0.0';
    write(root, 'repo.json', config);
    await updater.run({ verifyEngineExternal: true });
    assert(calls.some(call => call.cwd === external && call.args[0] === 'checkout'
        && call.args.at(-1) === 'refs/cocos/repo-tags/1.0.0'));
});

test('sync follows a moved configured tag on repeated updates and keeps existing local tags', async t => {
    const root = fixture(t);
    const remote = path.join(root, 'upstream');
    fs.mkdirSync(remote);
    const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args],
        { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    git(remote, 'init');
    git(remote, 'commit', '--no-gpg-sign', '--allow-empty', '-m', 'first');
    git(remote, 'tag', 'release');
    git(remote, 'tag', 'other');
    const first = git(remote, 'rev-parse', 'HEAD');
    write(root, 'repo.json', { dependency: { repo: remote, dist: 'dependency', tag: 'release' } });
    const target = path.join(root, 'dependency');
    git(root, 'clone', '--branch', 'release', remote, target);
    const updater = new UpdateRepo({ rootDir: root, update: true, checkout: 'soft' });
    for (const label of ['second', 'third']) {
        git(remote, 'commit', '--no-gpg-sign', '--allow-empty', '-m', label);
        git(remote, 'tag', '-fa', 'release', '-m', label);
        git(remote, 'tag', '-f', 'other');
        await updater.run();
        assert.equal(git(target, 'rev-parse', 'HEAD'), git(remote, 'rev-parse', 'HEAD'));
        assert.equal(git(target, 'rev-parse', 'refs/tags/release'), first);
        assert.equal(git(target, 'rev-parse', 'refs/tags/other'), first);
    }
});

test('explicit engine install uses local path and refuses prepared SDKs', async t => {
    const root = fixture(t);
    const engine = prepared(root);
    const calls = [];
    const run = async (...args) => calls.push(args);
    await installEngine({ root, run });
    assert.deepEqual(calls, [['npm', ['install', '--include=dev'], { cwd: engine }]]);
    write(engine, 'engine-sdk.json', '{}');
    await assert.rejects(installEngine({ root, run }), /prepared Engine SDK/);
    assert.equal(calls.length, 1);
});

test('release excludes packaging rules and PinK validation but keeps platform entries and translations', async t => {
    const root = fixture(t);
    const rules = fs.readFileSync(path.resolve(__dirname, '../../.vscodeignore'), 'utf8');
    const ignore = rules.split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('#'));
    const runtimeFiles = ['packages/platforms/demo/loader/pink-2.cjs', 'packages/platforms/demo/package.nls.zh.json'];
    write(root, '.vscodeignore', rules);
    write(root, 'workflow/pink-build-entries.cjs');
    write(root, 'workflow/tool-zip-entry.cjs');
    for (const file of runtimeFiles) write(root, file);

    const { files } = await collectReleaseFiles(root, ignore);
    assert.deepEqual(files.sort(), runtimeFiles);
});

test('quick-game tools come from plugins, even with a legacy CLI cache', async t => {
    const root = fixture(t);
    const obsolete = ['quickgame-toolkit', 'huawei-rpk-tools', 'xiaomi-pack-tools'];
    const manifests = [];
    for (const [directory, platform] of [['oppo', 'oppo-mini-game'], ['oppo@partner', 'oppo-mini-game'],
        ['huawei', 'huawei-quick-game'], ['honor', 'honor-mini-game'], ['custom', 'custom-quick-game']]) {
        const file = 'packages/platforms/' + directory + '/package.json';
        write(root, file, { contributes: { builder: { register: true, platform } } });
        manifests.push(file);
    }
    const archives = ['oppo/tools/quickgame-toolkit.zip', 'huawei/tools/huawei-rpk-tools.zip', 'honor/tools/honor-pack-tools.zip']
        .map(file => 'packages/platforms/' + file);
    for (const file of archives) {
        write(root, file);
        const cache = file.slice(0, -4);
        write(root, cache + '/dist/old-game.rpk');
        write(root, cache + '/node_modules/pkg/index.js');
        write(root, cache + '-extra/keep.txt');
    }
    const siblings = archives.map(file => file.slice(0, -4) + '-extra/keep.txt');
    const remote = 'packages/platforms/oppo@partner/dist/builder/oppo-mini-game/remote';
    write(root, remote + '/bundle.js');
    write(root, remote + '/scene.bin');
    write(root, remote + '-config.json');
    siblings.push(remote + '-config.json');
    for (const directory of ['custom', 'oppo']) {
        const tool = 'packages/platforms/' + directory + '/tools/huawei-rpk-tools/index.js';
        write(root, tool, 'module.exports = "custom";');
        siblings.push(tool);
    }
    for (const name of obsolete) write(root, 'static/tools/' + name + '/node_modules/old/index.js');
    const manifest = Object.fromEntries(obsolete.map(name => [name, { url: 'old' }]));
    write(root, toolManifestPath, manifest);
    for (const platform of ['win32', 'darwin', 'linux']) {
        assert.ok(!getToolsForPlatform(platform).some(tool => obsolete.includes(tool.dist)));
        const release = await collectReleaseFiles(root, [], platform);
        assert.deepEqual(release.files.sort(), [toolManifestPath, ...manifests, ...archives, ...siblings].sort());
        assert.deepEqual(release.toolManifest, {});
    }
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, toolManifestPath))), manifest);

    const downloader = new (require('../download-tools').ToolDownloader)({ projectRoot: root });
    downloader.checkExtractTools = () => true;
    downloader.processTool = async tool => {
        assert.ok(!obsolete.includes(tool.dist));
        return { success: true, skipped: true };
    };
    await downloader.run();
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, toolManifestPath))), manifest);
    for (const name of obsolete) assert.ok(fs.existsSync(path.join(root, 'static/tools', name, 'node_modules/old/index.js')));
});

test('release copies only matching host tools and keeps shared tools and target plugins', async t => {
    const root = fixture(t);
    const adb = 'static/tools/cmft/node_modules/adb-driver/bin/';
    const windowsFiles = ['static/tools/PVRTexTool_win32/PVRTexToolCLI.exe', 'static/tools/unzip.exe/unzip.exe',
        'static/tools/cmake/bin/cmake.exe', 'static/tools/cmake/bin/cmcldeps.exe', adb + 'window/adb.exe'];
    const macFiles = ['static/tools/PVRTexTool_darwin/PVRTexToolCLI', 'static/tools/process-info/mac_arm.node',
        'static/tools/cmake/bin/cmake', adb + 'mac/adb'];
    const sharedFiles = ['static/tools/cmake/share/cmake-4.4/Modules/Platform/Darwin.cmake', 'static/tools/keystore/debug.keystore',
        'static/build-templates/android/marker', 'packages/platforms/wechatgame/dist/index.js'];
    const excludedFiles = ['static/tools/.sdk-tool-integrity.json', 'static/tools/unknown/old-tool', '.publish/old-release/file',
        '.temp/broken-tool.zip', 'temp/engine-sdk/old/bin/loader.js', 'packages/engine/bin/loader.js', 'config.local.json',
        '.npmrc', '.env', '.env.local', 'workflow/test/example.test.cjs', 'workflow/postinstall.test.cjs',
        'packages/platforms/wechatgame/node_modules/demo/.npmrc', 'packages/platforms/wechatgame/dist/.env.test',
        'static/tools/cmake/.npmrc', 'static/tools/Python27-win32/Python27/python.exe', adb + 'linux/adb'];
    for (const file of [...windowsFiles, ...macFiles, ...sharedFiles, ...excludedFiles]) write(root, file);

    for (const [platform, keep, remove] of [['win32', windowsFiles, macFiles], ['darwin', macFiles, windowsFiles]]) {
        const other = platform === 'win32' ? 'darwin' : 'win32';
        const manifest = Object.fromEntries([...getToolsForPlatform(other), ...getToolsForPlatform(platform)]
            .map(({ dist, url }) => [dist, { url }]));
        manifest['Python27-win32'] = { url: 'old' };
        write(root, toolManifestPath, manifest);
        const result = await collectReleaseFiles(root, ['.publish/**'], platform);
        assert.deepEqual(result.files.sort(), [toolManifestPath, ...keep, ...sharedFiles].sort());
        const names = [...keep, ...sharedFiles.filter(file => file.startsWith('static/tools/'))].map(file => file.split('/')[2]);
        assert.deepEqual(result.toolManifest, Object.fromEntries(names.map(name => [name, manifest[name]])));
        assert(remove.every(file => fs.existsSync(path.join(root, file))));
        assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, toolManifestPath))), manifest);
    }
});

test('release drops foreign adb binaries and hashes the shipped tool tree, including signed bytes', async t => {
    const { installedDigest, matchesInstallation } = require('../tool-integrity');
    const { refreshSignedToolDigests } = require('../release-files');
    for (const platform of ['win32', 'darwin']) {
        const root = fixture(t), output = fixture(t);
        const tool = getToolsForPlatform(platform).find(item => item.dist === 'cmft');
        const prefix = 'static/tools/' + tool.dist;
        const adb = prefix + '/node_modules/adb-driver/bin/';
        write(root, prefix + '/' + tool.requiredFile, 'tool');
        for (const file of ['window/adb.exe', 'mac/adb', 'linux/adb']) write(root, adb + file, file);
        const original = { url: tool.url, sha256: tool.sha256, installedSha256: await installedDigest(path.join(root, prefix)) };
        write(root, toolManifestPath, { [tool.dist]: original });
        const result = await collectReleaseFiles(root, [], platform);
        for (const file of result.files) {
            if (file === toolManifestPath) write(output, file, result.toolManifest);
            else await copyReleaseFile(path.join(root, file), path.join(output, file), file);
        }
        assert.notEqual(result.toolManifest[tool.dist].installedSha256, original.installedSha256);
        assert.ok(await matchesInstallation(path.join(root, prefix), tool, original));
        assert.ok(await matchesInstallation(path.join(output, prefix), tool, result.toolManifest[tool.dist]));
        const binary = path.join(output, adb, platform === 'win32' ? 'window/adb.exe' : 'mac/adb');
        fs.appendFileSync(binary, 'signed');
        await refreshSignedToolDigests(output, [binary]);
        const signed = JSON.parse(fs.readFileSync(path.join(output, toolManifestPath)));
        assert.ok(await matchesInstallation(path.join(output, prefix), tool, signed[tool.dist]));
        assert.equal(signed[tool.dist].sha256, original.sha256);
    }
});

test('quick-game plugins can use a hoisted unzipper unless a broken local copy shadows it', () => {
    const { assertQuickGameUnzip } = require('../host-tools');
    const plugin = 'packages/platforms/oppo@partner';
    const files = new Set(['node_modules/v-unzip/package.json', 'node_modules/v-unzip/dist/index.js',
        'node_modules/v-unzip/bin/unzip.exe']);
    const check = () => assertQuickGameUnzip(plugin, file => files.has(file));
    check();
    files.add(plugin + '/node_modules/v-unzip/package.json');
    assert.throws(check, /Missing .*oppo@partner.*v-unzip\/dist\/index.js/);
});

test('nested platform ZIPs retain only the host adb and preserve the toolchain', async () => {
    const JSZip = require('jszip');
    const { hostToolArchive } = require('../host-tools');
    const file = 'packages/platforms/honor@partner/tools/honor-pack-tools.zip';
    const base = 'node_modules/adb-driver/bin/';
    const zip = new JSZip();
    zip.file('index.js', 'pack', { unixPermissions: 0o100755 });
    for (const name of ['mac/adb', 'window/adb.exe', 'window/AdbWinApi.dll', 'window/AdbWinUsbApi.dll', 'linux/adb']) {
        zip.file(base + name, name);
        zip.file('__MACOSX/' + base + name, 'metadata');
    }
    const source = await zip.generateAsync({ type: 'nodebuffer', platform: 'UNIX' });
    for (const platform of ['win32', 'darwin']) {
        const bytes = await hostToolArchive(file, null, source, platform);
        const result = await JSZip.loadAsync(bytes, { checkCRC32: true });
        const keep = platform === 'win32' ? ['window/adb.exe', 'window/AdbWinApi.dll', 'window/AdbWinUsbApi.dll'] : ['mac/adb'];
        const files = Object.values(result.files).filter(entry => !entry.dir).map(entry => entry.name);
        assert.deepEqual(files.sort(), ['index.js', ...keep.map(name => base + name)].sort());
        assert.equal(await result.file('index.js').async('string'), 'pack');
        assert.ok(result.file('index.js').unixPermissions & 0o111);
        if (platform === 'darwin') assert.ok(result.file(base + 'mac/adb').unixPermissions & 0o111);
        for (const name of keep) assert.equal(await result.file(base + name).async('string'), name);
    }
    zip.remove(base + 'mac/adb');
    await assert.rejects(hostToolArchive(file, null, await zip.generateAsync({ type: 'nodebuffer' }), 'darwin'), /Missing .*mac\/adb/);
});

test('host tools are filtered after npm install without altering the Engine SDK or target scripts', async t => {
    const { removeForeignDependencyTools } = require('../release-files');
    const { foreignHostTool } = require('../host-tools');
    for (const platform of ['win32', 'darwin']) {
        const root = fixture(t);
        const mac = platform === 'darwin';
        const files = {
            'node_modules/@cocos/fbx2gltf/bin/Darwin/FBX2glTF': mac,
            'node_modules/@cocos/fbx-gltf-conv/bin/win32/FBX-glTF-conv.exe': !mac,
            'node_modules/gl/deps/windows/dll/libEGL.dll': !mac,
            'node_modules/gl/deps/linux/so/libEGL.so': false,
            'node_modules/gl/deps/linux/so/libGLESv2.so': false,
            'node_modules/gl/deps/linux-arm64/so/libEGL.so': false,
            'node_modules/gl/deps/linux-arm64/so/libGLESv2.so': false,
            'packages/platforms/example/node_modules/gl/deps/linux/so/libEGL.so': false,
            'packages/engine/node_modules/gl/deps/linux/so/libEGL.so': true,
            'node_modules/example/deps/linux/so/libEGL.so': true,
            'node_modules/gl/deps/darwin/dylib/libEGL.dylib': mac,
            'node_modules/bare-os/prebuilds/darwin-arm64/os.bare': mac,
            'node_modules/bare-os/prebuilds/win32-x64/os.bare': !mac,
            'packages/engine/node_modules/gl/deps/windows/dll/libEGL.dll': true,
            'node_modules/clipboardy/lib/macos.js': true,
            'packages/platforms/example/node_modules/v-unzip/bin/unzip.exe': !mac,
        };
        for (const file of Object.keys(files)) write(root, file);
        await removeForeignDependencyTools(root, platform);
        for (const [file, keep] of Object.entries(files)) assert.equal(fs.existsSync(path.join(root, file)), keep, file);
        assert.equal(foreignHostTool('node_modules/gl/deps/linux/so/libEGL.so', 'linux'), false);
        const tool = 'packages/platforms/test/tools/sign';
        assert.equal(foreignHostTool(tool, platform, null, Buffer.from('cafebabe00000002', 'hex')), !mac);
        assert.equal(foreignHostTool(tool + '.exe', platform), mac);
        assert.equal(foreignHostTool(tool, platform, null, Buffer.from('#!/bin/sh')), false);
    }
});

test('instantiation asset importer uses the bundled Windows executable and supports legacy flat installs', async t => {
    const root = fixture(t);
    const ts = require('typescript');
    const source = fs.readFileSync(path.resolve(__dirname, '../../src/core/assets/asset-handler/assets/instantiation-asset/asset.ts'), 'utf8');
    const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
    for (const [platform, relative] of [['win32', 'tools/unzip.exe/unzip.exe'], ['win32', 'tools/unzip.exe'], ['darwin', null]]) {
        const base = fs.mkdtempSync(path.join(root, 'install-'));
        const expected = relative ? write(base, relative, 'binary') : 'unzip';
        const importer = {};
        let launched;
        const load = name => {
            if (name.endsWith('/global')) return { GlobalPaths: { staticDir: base } };
            if (name.endsWith('/utils')) return { default: { Process: { quickSpawn: async (command, args) => {
                launched = { command, args };
                fs.mkdirSync(args[2]);
            } } } };
            return require(name);
        };
        require('node:vm').runInNewContext(outputText, { require: load, exports: importer, process: { platform } });
        await importer.default.importer.import({ _assetDB: { options: { temp: base } }, uuid: 'asset', source: 'sample.zip' });
        assert.equal(launched.command, expected);
        assert.deepEqual(Array.from(launched.args), ['sample.zip', '-d', path.join(base, 'asset')]);
    }
});

test('release excludes only the selected Engine ZIP and original receipt inside the workspace', async t => {
    const root = fixture(t);
    const receiptPath = write(root, 'downloads [local]/engine-sdk-selection.json', '{}');
    const artifactName = 'original-engine.zip';
    write(root, 'downloads [local]/' + artifactName, 'engine');
    write(root, 'downloads [local]/runtime.zip', 'keep');
    write(root, 'static/original-engine.zip', 'keep');
    const { files } = await collectReleaseFiles(root, [], 'win32', { receiptPath, artifactName });
    assert.deepEqual(files.sort(), ['downloads [local]/runtime.zip', 'static/original-engine.zip']);
});

test('release verifies the whole source once and emits reusable tool records after glob exclusions', async t => {
    const { ToolDownloader } = require('../download-tools');
    const { installedDigest } = require('../tool-integrity');
    const root = fixture(t), output = fixture(t);
    const manifest = {};
    const tools = getToolsForPlatform('win32');
    const omissions = {
        PVRTexTool_win32: '__MACOSX/._PVRTexToolCLI.exe',
        cmft: '__MACOSX/._cmftRelease64.exe',
        LightFX: '.DS_Store',
        'lightmap-tools': 'nested/.DS_Store',
        'astc-encoder': 'nested/.gitattributes',
        keystore: 'nested/.gitignore',
    };
    for (const { dist, url, requiredFile, sha256 } of tools) {
        const prefix = 'static/tools/' + dist + '/';
        write(root, prefix + requiredFile, 'tool');
        if (omissions[dist]) write(root, prefix + omissions[dist], 'omitted');
        manifest[dist] = { url, sha256, installedSha256: await installedDigest(path.join(root, prefix)) };
    }
    write(root, toolManifestPath, manifest);
    const collect = () => collectReleaseFiles(root, ['**/.gitattributes', '**/.gitignore'], 'win32', { requireTools: true });
    const read = t.mock.method(fs.promises, 'readFile');
    const { files, toolManifest } = await collect();
    const reads = read.mock.calls.map(call => call.arguments[0]);
    read.mock.restore();
    const cmft = tools.find(tool => tool.dist === 'cmft');
    assert.equal(reads.filter(file => file === path.join(root, 'static/tools/cmft', cmft.requiredFile)).length, 1);
    for (const file of files) {
        if (file === toolManifestPath) write(output, file, toolManifest);
        else await copyReleaseFile(path.join(root, file), path.join(output, file), file);
    }
    const downloader = new ToolDownloader({ projectRoot: output });
    downloader.downloadFile = async () => assert.fail('A packaged tool should be reusable');
    for (const [index, tool] of tools.entries()) {
        const { dist } = tool;
        if (omissions[dist]) {
            assert.ok(!files.includes('static/tools/' + dist + '/' + omissions[dist]));
            assert.notEqual(toolManifest[dist].installedSha256, manifest[dist].installedSha256);
        } else assert.deepEqual(toolManifest[dist], manifest[dist]);
        assert.equal(toolManifest[dist].sha256, manifest[dist].sha256);
        assert.ok((await downloader.processTool(tool, index, tools.length)).skipped, dist);
    }
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, toolManifestPath))), manifest);
    write(root, 'static/tools/cmft/' + omissions.cmft, 'changed after installation');
    await assert.rejects(collect(), /integrity mismatch: cmft/);
});

test('release checks the final file list for platform tool entries', async t => {
    for (const platform of ['win32', 'darwin']) {
        const root = fixture(t);
        const manifest = {};
        for (const { dist, url, requiredFile, sha256 } of getToolsForPlatform(platform)) {
            manifest[dist] = { url, sha256 };
            const file = write(root, 'static/tools/' + dist + '/' + requiredFile, 'tool');
            fs.chmodSync(file, 0o755);
            manifest[dist].installedSha256 = await require('../tool-integrity').installedDigest(path.join(root, 'static/tools', dist));
        }
        write(root, toolManifestPath, manifest);
        const check = ignore => collectReleaseFiles(root, ignore, platform, { requireTools: true });
        const webp = platform === 'win32' ? 'static/tools/libwebp_win32/bin/cwebp.exe' : 'static/tools/libwebp_darwin/bin/cwebp';
        await check([]);
        await assert.rejects(check([webp]), /Missing or empty release tool/);
        write(root, webp, 'fake');
        await assert.rejects(check([]), /integrity mismatch/);
        write(root, webp, '');
        await assert.rejects(check([]), /Missing or empty release tool/);
    }
});

test('release trims installed TypeScript editor files and launchers without following workspace links', async t => {
    const root = fixture(t);
    const dir = path.join(root, 'release');
    const external = path.join(root, 'external');
    const manifest = 'node_modules/typescript/package.json';
    const bin = { tsc: 'bin/tsc', tsserver: 'bin/tsserver' };
    for (const prefix of ['packages/engine/', 'static/tools/xiaomi-pack-tools/', 'packages/platforms/foo/tools/', 'node_modules/other/']) {
        write(dir, prefix + 'node_modules/typescript/package.json', { name: 'typescript' });
    }
    const original = write(external, manifest, { name: 'typescript', bin });
    fs.mkdirSync(path.join(dir, 'node_modules/typescript'), { recursive: true });
    fs.linkSync(original, path.join(dir, manifest));
    write(dir, 'node_modules/@cocos/typescript/package.json', { name: '@cocos/typescript' });
    const plugin = 'packages/platforms/foo/node_modules/';
    write(dir, plugin + '@alias/legacy/package.json', { name: 'typescript' });
    // npm preserves a UTF-8 BOM when installing packages. Node accepts it.
    const other = '\uFEFF' + JSON.stringify({ name: 'other', bin });
    write(dir, plugin + 'typescript/package.json', other);
    const keep = [
        write(external, 'node_modules/typescript/lib/tsserver.js'),
        write(dir, 'packages/engine/node_modules/typescript/lib/tsserver.js'),
        write(dir, 'static/tools/xiaomi-pack-tools/node_modules/typescript/lib/tsserver.js'),
        write(dir, 'packages/platforms/foo/tools/node_modules/typescript/lib/tsserver.js'),
        write(dir, 'node_modules/other/lib/tsserver.js'),
        write(dir, 'node_modules/typescript/lib/_tsc.js'),
        write(dir, 'node_modules/.bin/tsc.cmd'),
        write(dir, plugin + 'typescript/lib/tsserver.js'),
        write(dir, plugin + 'typescript/bin/tsserver'),
        write(dir, plugin + '.bin/tsserver.cmd', '"%dp0%/../typescript/bin/tsserver"'),
    ];
    fs.symlinkSync(external, path.join(dir, 'node_modules/workspace'), process.platform === 'win32' ? 'junction' : 'dir');
    const remove = [
        write(dir, 'node_modules/typescript/lib/tsserver.js'),
        write(dir, 'node_modules/@cocos/typescript/lib/tsserverlibrary.js'),
        write(dir, 'node_modules/other/node_modules/typescript/lib/typescriptServices.js'),
        write(dir, plugin + '@alias/legacy/lib/typingsInstaller.js'),
        write(dir, plugin + '@alias/legacy/bin/tsserver'),
        write(dir, plugin + '.bin/tsserver.ps1', '"$basedir/../@alias/legacy/bin/tsserver"'),
        write(dir, 'node_modules/typescript/bin/tsserver'),
        write(dir, 'node_modules/.bin/tsserver.cmd', '"%dp0%\\..\\typescript\\bin\\tsserver"'),
        write(dir, 'node_modules/.bin/tsserver.ps1', '"$basedir/../typescript/bin/tsserver"'),
    ];
    const launcher = path.join(dir, 'node_modules/.bin/tsserver');
    if (process.platform === 'win32') fs.writeFileSync(launcher, '"$basedir/../typescript/bin/tsserver"');
    else fs.symlinkSync('../typescript/bin/tsserver', launcher);
    await pruneTypeScriptEditorFiles(dir);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, manifest))).bin, { tsc: 'bin/tsc' });
    assert.deepEqual(JSON.parse(fs.readFileSync(original)).bin, bin);
    assert.equal(fs.readFileSync(path.join(dir, plugin, 'typescript/package.json'), 'utf8'), other);
    for (const file of keep) assert.ok(fs.existsSync(file), file);
    for (const file of [...remove, launcher]) assert.equal(fs.lstatSync(file, { throwIfNoEntry: false }), undefined, file);
});

test('release repairs stale tsserver commands in an already stripped compiler', async t => {
    const root = fixture(t);
    const manifest = write(root, 'node_modules/legacy/package.json', {
        name: 'typescript', bin: { tsc: './bin/tsc', tsserver: './bin/tsserver' },
    });
    const compiler = write(root, 'node_modules/legacy/lib/typescript.js', 'compiler');
    const launcher = write(root, 'node_modules/.bin/tsserver.cmd', '"%dp0%\\..\\legacy\\bin\\tsserver" %*');
    await pruneTypeScriptEditorFiles(root);
    assert.deepEqual(JSON.parse(fs.readFileSync(manifest)).bin, { tsc: './bin/tsc' });
    assert.ok(!fs.existsSync(launcher));
    const repaired = fs.readFileSync(manifest);
    await pruneTypeScriptEditorFiles(root);
    assert.deepEqual(fs.readFileSync(manifest), repaired);
    assert.equal(fs.readFileSync(compiler, 'utf8'), 'compiler');
});

test('release follows the full npm shim path when tsserver is hoisted', async t => {
    const root = fixture(t);
    for (const hoistedTypeScript of [false, true]) {
        const dir = path.join(root, hoistedTypeScript ? 'hoisted' : 'nested');
        const nested = 'node_modules/builder/node_modules/';
        for (const [prefix, isTypeScript] of [['node_modules/', hoistedTypeScript], [nested, !hoistedTypeScript]]) {
            write(dir, prefix + 'typescript/package.json', { name: isTypeScript ? 'typescript' : 'other' });
            write(dir, prefix + 'typescript/bin/tsserver');
        }
        const launchers = [
            write(dir, nested + '.bin/tsserver', 'exec node "$basedir/../../../typescript/bin/tsserver" "$@"'),
            write(dir, nested + '.bin/tsserver.cmd', '"%dp0%\\..\\..\\..\\typescript\\bin\\tsserver" %*'),
            write(dir, nested + '.bin/tsserver.ps1', '& node "$basedir/../../../typescript/bin/tsserver" $args'),
        ];
        await pruneTypeScriptEditorFiles(dir);
        for (const file of launchers) assert.equal(fs.existsSync(file), !hoistedTypeScript, file);
    }
});

test('release removes empty TypeScript localization directories without touching other resources', async t => {
    const dir = fixture(t);
    // A dependency may install its own packages under lib/node_modules.
    const legacy = 'node_modules/tool/lib/node_modules/legacy/';
    const fork = 'packages/platforms/demo/node_modules/@cocos/typescript/';
    write(dir, legacy + 'package.json', { name: 'typescript' });
    write(dir, fork + 'package.json', { name: '@cocos/typescript' });
    write(dir, 'node_modules/tool/package.json', { name: 'tool' });
    write(dir, legacy + 'lib/tsserver.js');
    const compiler = write(dir, legacy + 'lib/typescript.js', 'keep');
    write(dir, legacy + 'loc/lcl/CHS/TypeScriptLanguageService/editor.dll.lcl');
    fs.mkdirSync(path.join(dir, legacy, 'loc/lcl/CHT/Targets'), { recursive: true });
    write(dir, fork + 'loc/lcl/CHS/Targets/editor.lcl');
    const sibling = write(dir, fork + 'loc/diagnostics.json', 'keep');
    const unrelated = write(dir, 'node_modules/tool/loc/lcl/CHS/Targets/tool.lcl', 'keep');

    await pruneTypeScriptEditorFiles(dir);
    assert.ok(!fs.existsSync(path.join(dir, legacy, 'lib/tsserver.js')));
    assert.equal(fs.readFileSync(compiler, 'utf8'), 'keep');
    assert.ok(!fs.existsSync(path.join(dir, legacy, 'loc')));
    assert.ok(!fs.existsSync(path.join(dir, fork, 'loc/lcl')));
    assert.equal(fs.readFileSync(sibling, 'utf8'), 'keep');
    assert.equal(fs.readFileSync(unrelated, 'utf8'), 'keep');
});

test('release cleanup leaves linked workspaces and verified engine files intact', async t => {
    const root = fixture(t);
    const dir = path.join(root, 'release');
    const external = path.join(root, 'external');
    const original = write(external, '.npmrc', 'keep');
    const local = write(dir, 'node_modules/package/.npmrc', 'remove');
    const keep = write(dir, 'node_modules/package/.environment.js', 'runtime');
    fs.symlinkSync(external, path.join(dir, 'node_modules/workspace'), process.platform === 'win32' ? 'junction' : 'dir');
    await removePrivateReleaseFiles(dir);
    assert.equal(fs.existsSync(local), false);
    assert.equal(fs.readFileSync(original, 'utf8'), 'keep');
    assert.equal(fs.readFileSync(keep, 'utf8'), 'runtime');
    const embedded = write(dir, 'packages/engine/.npmrc', 'immutable');
    await assert.rejects(removePrivateReleaseFiles(dir), /Private configuration in Engine SDK/);
    assert.equal(fs.readFileSync(embedded, 'utf8'), 'immutable');
});

test('release rejects an installed tool whose shared directory belongs to the other host', async t => {
    const root = fixture(t);
    const { url } = getToolsForPlatform('win32').find(tool => tool.dist === 'cmake');
    write(root, 'static/tools/cmake/bin/cmake.exe');
    await assert.rejects(collectReleaseFiles(root, [], 'darwin'), /cmake.*darwin/);
    write(root, toolManifestPath, { cmake: { url } });
    await assert.rejects(collectReleaseFiles(root, [], 'darwin'), /cmake.*darwin/);
});

test('SDK engine install uses the external ref from engine source and preserves existing files', async t => {
    const root = fixture(t);
    const engine = path.join(root, 'custom engine');
    const target = path.join(engine, 'native', 'external');
    write(engine, 'package.json', {});
    write(engine, 'native/external-config.json', { from: { type: 'github', owner: 'cocos', name: 'cocos-engine-external', checkout: 'v4.0.0-10' } });
    const sentinel = write(target, 'custom-build.txt', 'preserve');
    const calls = [];
    const options = { root, enginePath: engine, prepareNativeExternal: true, run: async (cmd, args, opts) => {
        calls.push([cmd, args, opts.cwd, opts.shell]);
        if (cmd === 'git') write(target, 'emscripten/external-wasm.d.ts');
    } };
    await assert.rejects(installEngine(options), /Incomplete native external dependencies/);
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'preserve');
    assert.deepEqual(calls, []);

    fs.unlinkSync(sentinel);
    await installEngine(options);
    assert.deepEqual(calls, [
        ['git', ['clone', '--depth', '1', '--branch', 'v4.0.0-10', '--', 'https://github.com/cocos/cocos-engine-external.git', target], engine, false],
        ['npm', ['install', '--include=dev'], engine, undefined],
    ]);
});

test('fetch preserves existing SDK and never populates its nested source directories', async t => {
    const root = fixture(t);
    repoConfig(root);
    write(root, 'packages/engine/engine-sdk.json', '{}');
    await new UpdateRepo({ rootDir: root, exec: () => assert.fail('must not invoke git') }).run();
    assert.equal(fs.existsSync(path.join(root, 'packages/engine/native')), false);
    await assert.rejects(new UpdateRepo({ rootDir: root, update: true, exec: () => assert.fail('must not invoke git') }).run(), /non-Git/);
});

test('acquisition rejects escaping destinations and separately managed custom engines before git', async t => {
    const root = fixture(t);
    const exec = () => assert.fail('must not invoke git');
    for (const dist of ['../outside', '.', '.git/engine']) {
        repoConfig(root, dist);
        await assert.rejects(new UpdateRepo({ rootDir: root, exec }).run(), /inside the CLI root/);
    }
    repoConfig(root);
    prepared(root);
    await assert.rejects(new UpdateRepo({ rootDir: root, exec }).run(), /custom enginePath/);
});

test('update refuses dirty sources and custom origins before any remote operations', async t => {
    const root = fixture(t);
    repoConfig(root);
    write(root, 'packages/engine/.git/HEAD', 'ref: refs/heads/main');
    for (const dirty of [true, false]) {
        const calls = [];
        const exec = (_cmd, args) => {
            calls.push(args[0]);
            if (args[0] === 'status') return dirty ? ' M local.cpp\n' : '';
            if (args[0] === 'config') return 'https://example.invalid/custom.git';
            assert.fail('must not invoke remote operations');
        };
        await assert.rejects(new UpdateRepo({ rootDir: root, update: true, exec }).run(), dirty ? /Local changes/ : /Origin differs/);
        assert.equal(calls.includes('fetch'), false);
    }
});

test('fresh acquisition clones configured engine and external refs with argument arrays', async t => {
    const root = fixture(t);
    repoConfig(root);
    const calls = [];
    await new UpdateRepo({ rootDir: root, exec: (cmd, args, options) => {
        if (args[0] === 'clone') calls.push({ cmd, args, options });
        return '';
    } }).run();
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0].args.slice(0, 6), ['clone', '--branch', '4.0.0', '--depth', '1', '--']);
    assert.equal(calls[0].args.at(-1), path.join(root, 'packages/engine'));
    assert.equal(calls[1].args.at(-1), path.join(root, 'packages/engine/native/external'));
    assert.equal(calls[0].options.shell, false);
});

test('init clones with the requested protocol and selects a tag if the clone checks out a same-named branch', async t => {
    const root = fixture(t);
    write(root, 'repo.json', { engine: { repo: 'https://github.com/cocos/cocos4.git', dist: 'packages/engine', tag: '4.0.0' } });
    const engine = path.join(root, 'packages/engine');
    const calls = [];
    const run = async () => {};
    const exec = (_cmd, args) => {
        calls.push(args);
        if (args[0] === 'clone') write(engine, 'package.json', {});
        return args[0] === 'branch' ? '4.0.0' : '';
    };
    await init({ root, protocol: 'git', exec, run });
    assert.deepEqual(calls, [
        ['clone', '--branch', '4.0.0', '--depth', '1', '--', 'git@github.com:cocos/cocos4.git', engine],
        ['branch', '--show-current'],
        ['fetch', '--depth', '1', 'origin', 'refs/tags/4.0.0:refs/tags/4.0.0'],
        ['checkout', '--detach', 'refs/tags/4.0.0'],
    ]);

    const mirrorRoot = fixture(t);
    write(mirrorRoot, 'repo.json', { engine: { repo: 'git@github.com:cocos/cocos4.git', dist: 'packages/engine', tag: '4.0.0' } });
    const cloneUrls = [];
    await new UpdateRepo({ rootDir: mirrorRoot, protocol: 'https', exec: (_cmd, args) => {
        if (args[0] === 'clone') cloneUrls.push(args.at(-2));
        return '';
    } }).run();
    assert.deepEqual(cloneUrls, ['https://github.com/cocos/cocos4.git']);
});

test('DTS retries only known Windows native crashes and preserves failures', async () => {
    const { generate } = require('../generate-dts-runner.js');
    let calls = 0;
    assert.equal(await generate(async () => ++calls < 3 ? 0xc0000374 : 0, 'win32'), 0);
    assert.equal(calls, 3);
    calls = 0;
    assert.equal(await generate(async () => { calls++; return 1; }, 'win32'), 1);
    assert.equal(calls, 1);
    calls = 0;
    assert.equal(await generate(async () => { calls++; return 0xc0000409; }, 'win32'), 0xc0000409);
    assert.equal(calls, 3);
    calls = 0;
    assert.equal(await generate(async () => { calls++; return 0xc0000374; }, 'darwin'), 0xc0000374);
    assert.equal(calls, 1);
});
