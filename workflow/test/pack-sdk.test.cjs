/* eslint-disable @typescript-eslint/no-require-imports */
/* global require, process */
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { packSdk, dependencies, REQUIRED, validateEngineOutputs, BUILTIN_MANIFEST, BUILTIN_MANIFEST_CAPABILITY } = require('../pack-sdk.js');
const { buildBuiltinManifest, planBuiltinManifest } = require('../build-component-manifest.js');
const { platformArtifacts } = require('../build-simulator');

function write(root, relative, content) {
    const filename = path.join(root, relative);
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    fs.writeFileSync(filename, typeof content === 'string' ? content : JSON.stringify(content));
}
function fixture(t, kind = 'cli', version = '4.0.0') {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cocos-sdk-pack-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    // Local snapshots must not use a release runner's CDN or protection checkout.
    if (kind === 'cli') {
        const keys = ['COCOS_SDK_PLATFORM_PARTNER', 'COCOS_NPM_COMPONENTS_ENVIRONMENT', 'COCOS_NPM_URL', 'COCOS_RELEASE_EXTENSION_DIR', 'COCOS_RELEASE_EXTENSION_REQUIRED',
            'COCOS_RELEASE_EXTENSION_REPO', 'COCOS_RELEASE_EXTENSION_REVISION'];
        const saved = keys.map(key => process.env[key]);
        t.after(() => keys.forEach((key, index) => {
            if (saved[index] === undefined) delete process.env[key];
            else process.env[key] = saved[index];
        }));
        for (const key of keys) delete process.env[key];
        process.env.COCOS_RELEASE_EXTENSION_DIR = root;
    }
    const source = path.join(root, 'source');
    write(source, 'package.json', { name: `test-${kind}`, version, scripts: { postinstall: 'exit 99' }, devDependencies: { unused: '*' } });
    for (const relative of REQUIRED[kind]) write(source, relative, 'prepared');
    return { kind, source, output: path.join(root, 'output') };
}

test('CLI snapshot omits engine, secrets, test outputs and source lifecycle scripts', async t => {
    const options = fixture(t);
    write(options.source, 'packages/engine/package.json', { version: '9.9.9' });
    write(options.source, 'packages/cc-module/src/private.ts', 'source');
    write(options.source, 'dist/core/test/example.js', 'test');
    write(options.source, 'config.local.json', 'private');
    write(options.source, '.npmrc', 'private');
    write(options.source, 'packages/cc-module/.env.local', 'private');
    write(options.source, 'dist/.npmrc', 'private');
    write(options.source, 'docs/en/guide.md', 'MCP documentation');
    write(options.source, 'docs/dev/internal.md', 'internal');
    write(options.source, 'docs/dev/environment-setup.md', 'environment guide');
    write(options.source, 'config.local.example.json', { enginePath: 'packages/engine' });
    const result = await packSdk(options);
    assert.equal(result.version, '4.0.0');
    for (const file of ['packages/engine', 'packages/cc-module/src', 'dist/core/test', 'config.local.json', '.npmrc', 'dist/.npmrc', 'packages/cc-module/.env.local', '.sdk-incomplete', 'docs/dev/internal.md']) assert.equal(fs.existsSync(path.join(options.output, file)), false, file);
    assert.equal(fs.readFileSync(path.join(options.output, 'docs/en/guide.md'), 'utf8'), 'MCP documentation');
    assert.equal(fs.readFileSync(path.join(options.output, 'workflow/engine-path.js'), 'utf8'), 'prepared');
    assert.equal(fs.readFileSync(path.join(options.output, 'docs/dev/environment-setup.md'), 'utf8'), 'environment guide');
    assert.equal(JSON.parse(fs.readFileSync(path.join(options.output, 'config.local.example.json'))).enginePath, 'packages/engine');
    assert.equal(JSON.parse(fs.readFileSync(path.join(options.output, 'package.json'))).scripts, undefined);
    assert.equal(fs.readFileSync(path.join(options.source, 'dist/cli.js'), 'utf8'), 'prepared');
});

test('CLI dry-run leaves legacy HTTP tools untouched and packing upgrades only installed tools', async t => {
    const options = fixture(t);
    const { ToolDownloader, getToolsForPlatform } = require('../download-tools');
    const { installedDigest } = require('../tool-integrity');
    const tool = getToolsForPlatform().find(item => item.dist === 'keystore');
    const manifest = 'static/tools/manifest.json';
    const key = 'static/tools/keystore/' + tool.requiredFile;
    const legacy = { keystore: { url: tool.url.replace('https:', 'http:') } };
    write(options.source, manifest, legacy);
    write(options.source, key, 'old');
    const calls = [];
    t.mock.method(ToolDownloader.prototype, 'downloadFile', async (url, file, retries, digest) => {
        calls.push([url, digest]);
        fs.writeFileSync(file, 'verified');
    });
    t.mock.method(ToolDownloader.prototype, 'extractFile', async (file, folder, entry) => {
        fs.copyFileSync(file, path.join(folder, entry));
        return installedDigest(folder);
    });
    await packSdk({ ...options, dryRun: true });
    assert.deepEqual(calls, []);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(options.source, manifest))), legacy);
    await packSdk(options);
    assert.deepEqual(calls, [[tool.url, tool.sha256]]);
    assert.equal(fs.readFileSync(path.join(options.output, key), 'utf8'), 'verified');
    const updated = JSON.parse(fs.readFileSync(path.join(options.output, manifest))).keystore;
    assert.equal(updated.url, tool.url);
    assert.match(updated.installedSha256, /^[a-f0-9]{64}$/);
    await packSdk({ ...options, output: options.output + '-warm' });
    assert.equal(calls.length, 1);
});

test('CLI snapshot upgrades full CMake and drops stale Python directories and records', async t => {
    const options = fixture(t);
    const { ToolDownloader, getToolsForPlatform } = require('../download-tools');
    const tool = getToolsForPlatform().find(item => item.dist === 'cmake');
    if (!tool) return t.skip('No bundled CMake on this host');
    const manifest = 'static/tools/manifest.json';
    const old = { cmake: tool.source, 'Python27-win32': { url: 'old' } };
    write(options.source, manifest, old);
    write(options.source, 'static/tools/Python27-win32/Python27/python.exe', 'legacy');
    write(options.source, 'static/tools/cmake/bin/ctest', 'full');
    t.mock.method(ToolDownloader.prototype, 'downloadFile', async (url, file) => {
        assert.equal(url, tool.url);
        const zip = new (require('jszip'))();
        zip.file(tool.requiredFile, 'runtime');
        fs.writeFileSync(file, await zip.generateAsync({ type: 'nodebuffer' }));
    });
    await packSdk({ ...options, dryRun: true });
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(options.source, manifest))), old);
    await packSdk(options);
    const output = path.join(options.output, 'static/tools');
    assert.equal(fs.existsSync(path.join(output, 'Python27-win32')), false);
    assert.equal(fs.existsSync(path.join(output, 'cmake/bin/ctest')), false);
    assert.equal(fs.readFileSync(path.join(output, 'cmake', tool.requiredFile), 'utf8'), 'runtime');
    const records = JSON.parse(fs.readFileSync(path.join(options.output, manifest)));
    assert.deepEqual(Object.keys(records), ['cmake']);
    assert.equal(records.cmake.sha256, tool.sha256);
});

test('SDK preserves a custom plugin tool with the same name as a quick-game cache', async t => {
    const options = fixture(t);
    const plugin = 'packages/platforms/custom/';
    write(options.source, plugin + 'loader/loader.cjs', 'loader');
    write(options.source, plugin + 'loader/' + process.platform + '-' + process.arch + '/platform-loader.node', 'native');
    write(options.source, plugin + 'loader/modules.json', ['dist/config.js']);
    write(options.source, plugin + 'dist/config.ccc', 'encrypted');
    write(options.source, plugin + 'package.json', { name: 'custom',
        cocosPlatformKey: { releaseId: 'r1', environment: 'prod', channelCode: 'pink', platformCode: 'custom-quick-game' }, contributes: {
        builder: { register: true, platform: 'custom-quick-game', hooks: './dist/hooks.js' },
    } });
    write(options.source, plugin + 'tools/huawei-rpk-tools/index.js', 'module.exports = "custom";');
    write(options.source, plugin + 'dist/hooks.js', 'module.exports = require("../tools/huawei-rpk-tools/index.js");');
    await packSdk(options);
    assert.equal(require(path.join(options.output, plugin, 'dist/hooks.js')), 'custom');
});

test('SDK dependencies cannot link back into an extracted quick-game cache', async t => {
    const options = fixture(t);
    const plugin = path.join(options.source, 'packages/platforms/oppo');
    write(plugin, 'package.json', { name: 'oppo', dependencies: { 'v-unzip': '^1.1.0' },
        contributes: { builder: { register: true, platform: 'oppo-mini-game' } } });
    const cache = path.join(plugin, 'tools/quickgame-toolkit');
    write(cache, 'package.json', { name: 'v-unzip', version: '1.1.0' });
    write(cache, 'dist/index.js', 'module.exports = {};');
    write(cache, 'bin/unzip.exe', 'windows');
    write(cache, 'old-game.rpk', 'previous build');
    const zip = new (require('jszip'))().file('lib/bin/index.js', 'run()');
    fs.writeFileSync(cache + '.zip', await zip.generateAsync({ type: 'nodebuffer' }));
    fs.mkdirSync(path.join(plugin, 'node_modules'));
    fs.symlinkSync(cache, path.join(plugin, 'node_modules/v-unzip'), process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(packSdk(options), /link targets a quick-game cache.*v-unzip/);
    assert.ok(!fs.existsSync(options.output));
});

test('CLI snapshot carries the unzipper from older OPPO manifests without modifying the checkout', async t => {
    const options = fixture(t);
    const prefix = 'packages/platforms/oppo/';
    const manifest = { name: 'oppo', devDependencies: { 'v-unzip': '^1.1.0', unused: '*' },
        contributes: { builder: { register: true, platform: 'oppo-mini-game' } } };
    write(options.source, prefix + 'package.json', manifest);
    const remote = prefix + 'dist/builder/oppo-mini-game/remote';
    write(options.source, remote + '/bundle.js', 'old game');
    write(options.source, remote + '-config.json', '{}');
    const archive = prefix + 'tools/quickgame-toolkit.zip';
    write(options.source, archive, '');
    const zip = new (require('jszip'))().file('lib/bin/index.js', 'tool');
    fs.writeFileSync(path.join(options.source, archive), await zip.generateAsync({ type: 'nodebuffer' }));
    await assert.rejects(packSdk(options), /Missing runtime dependency v-unzip/);

    const unzip = prefix + 'node_modules/v-unzip/';
    write(options.source, unzip + 'package.json', { name: 'v-unzip', version: '1.1.0', main: './dist/index.js' });
    write(options.source, unzip + 'dist/index.js', 'module.exports = {};');
    if (process.platform === 'win32') await assert.rejects(packSdk(options), /Missing .*v-unzip\/bin\/unzip.exe/);
    write(options.source, unzip + 'bin/unzip.exe', 'windows');
    await packSdk(options);
    const deployed = JSON.parse(fs.readFileSync(path.join(options.output, prefix, 'package.json')));
    assert.ok(!fs.existsSync(path.join(options.output, remote)));
    assert.ok(fs.existsSync(path.join(options.output, remote + '-config.json')));
    assert.deepEqual(deployed.dependencies, { 'v-unzip': '^1.1.0' });
    assert.deepEqual(deployed.devDependencies, { unused: '*' });
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(options.source, prefix, 'package.json'))), manifest);
    assert.ok(fs.existsSync(path.join(options.output, unzip, 'dist/index.js')));
    assert.equal(fs.existsSync(path.join(options.output, unzip, 'bin/unzip.exe')), process.platform === 'win32');
});

test('SDK packages the filtered platform ZIP and records the digest of the emitted tools', {
    skip: !['win32', 'darwin'].includes(process.platform),
}, async t => {
    const options = fixture(t);
    const JSZip = require('jszip');
    const { installedDigest, matchesInstallation } = require('../tool-integrity');
    const tool = require('../download-tools').getToolsForPlatform().find(item => item.dist === 'keystore');
    const prefix = 'static/tools/' + tool.dist;
    const base = 'node_modules/adb-driver/bin/';
    const file = 'packages/platforms/honor/tools/honor-pack-tools.zip';
    const cached = file.slice(0, -4) + '/dist/old-game.rpk';
    write(options.source, cached, 'private');
    const honor = 'packages/platforms/honor/';
    write(options.source, honor + 'package.json', { name: 'honor', dependencies: { 'v-unzip': '^1.1.0' },
        contributes: { builder: { register: true, platform: 'honor-mini-game' } } });
    write(options.source, honor + 'node_modules/v-unzip/package.json', { name: 'v-unzip', version: '1.1.0' });
    write(options.source, honor + 'node_modules/v-unzip/dist/index.js', 'module.exports = {};');
    write(options.source, honor + 'node_modules/v-unzip/bin/unzip.exe', 'windows');
    const zip = new JSZip();
    zip.file('package.json', JSON.stringify({ scripts: { build: 'pack', release: 'pack release' } }));
    for (const name of ['mac/adb', 'window/adb.exe']) {
        zip.file(base + name, name);
    }
    const bytes = await zip.generateAsync({ type: 'nodebuffer' });
    write(options.source, file, '');
    fs.writeFileSync(path.join(options.source, file), bytes);
    write(options.source, prefix + '/' + tool.requiredFile, 'key');
    write(options.source, prefix + '/__MACOSX/._debug.keystore', 'metadata');
    const record = { url: tool.url, sha256: tool.sha256, installedSha256: await installedDigest(path.join(options.source, prefix)) };
    write(options.source, 'static/tools/manifest.json', { [tool.dist]: record });
    await packSdk(options);
    assert.ok(!fs.existsSync(path.join(options.output, cached)));
    const shipped = fs.readFileSync(path.join(options.output, file));
    const deployed = await JSZip.loadAsync(shipped);
    assert.equal(Boolean(deployed.file(base + 'mac/adb')), process.platform === 'darwin');
    assert.equal(Boolean(deployed.file(base + 'window/adb.exe')), process.platform === 'win32');
    assert.deepEqual(fs.readFileSync(path.join(options.source, file)), bytes);
    const sdk = JSON.parse(fs.readFileSync(path.join(options.output, 'cli-sdk.json')));
    assert.equal(sdk.files.find(item => item.path === file).sha256, crypto.createHash('sha256').update(shipped).digest('hex'));
    const manifest = JSON.parse(fs.readFileSync(path.join(options.output, 'static/tools/manifest.json')));
    assert.ok(await matchesInstallation(path.join(options.output, prefix), tool, manifest[tool.dist]));
    assert.ok(await matchesInstallation(path.join(options.source, prefix), tool, record));
});

test('CLI snapshots omit standalone npm tools together with their records without touching the full installation', async t => {
    const options = fixture(t);
    const { ToolDownloader } = require('../download-tools');
    const { installedDigest } = require('../tool-integrity');
    const manifest = {};
    const omitted = ['xiaomi-pack-tools', 'quickgame-toolkit', 'huawei-rpk-tools'];
    for (const dist of omitted) {
        const dir = 'static/tools/' + dist;
        const requiredFile = dist === 'huawei-rpk-tools' ? 'index.js' : 'package.json';
        const url = 'https://example.invalid/' + dist + '.zip';
        const sha256 = 'a'.repeat(64);
        write(options.source, dir + '/' + requiredFile, 'entry');
        write(options.source, dir + '/node_modules/.bin/quickgame', 'cli');
        manifest[dist] = { url, sha256, installedSha256: await installedDigest(path.join(options.source, dir)) };
    }
    const file = 'static/tools/manifest.json';
    write(options.source, file, manifest);
    const prepare = t.mock.method(ToolDownloader.prototype, 'processTool');
    await packSdk(options);
    assert.equal(prepare.mock.callCount(), 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(options.output, file))), {});
    for (const dist of Object.keys(manifest)) {
        assert.ok(!fs.existsSync(path.join(options.output, 'static/tools', dist)));
        assert.equal(await installedDigest(path.join(options.source, 'static/tools', dist)), manifest[dist].installedSha256);
    }
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(options.source, file))), manifest);
});

test('CLI snapshot keeps platform runtime assets while omitting adapter sources, maps and foreign tools', async t => {
    const options = fixture(t);
    const platform = 'packages/platforms/example/';
    for (const file of ['adapter/src.js', 'scripts/build.ts', 'dist/index.js.map', 'tsconfig.json', 'static/__MACOSX/._example']) {
        write(options.source, platform + file, 'private');
    }
    write(options.source, platform + 'dist/index.js', 'run();\n//# sourceMappingURL=data:application/json;base64,e30=');
    write(options.source, platform + 'package.json', { name: 'example' });
    for (const file of ['i18n/en.js', 'tools/runtime.zip']) write(options.source, platform + file, 'keep');
    write(options.source, 'static/tools/foreign/tool', 'omit');
    write(options.source, 'static/tools/keystore/debug.keystore', 'keep');
    const { url, sha256 } = require('../download-tools').getToolsForPlatform().find(t => t.dist === 'keystore');
    const installedSha256 = await require('../tool-integrity').installedDigest(path.join(options.source, 'static/tools/keystore'));
    const keystore = { url, sha256, installedSha256 };
    write(options.source, 'static/tools/manifest.json', { foreign: { url: 'old' }, keystore });
    await packSdk(options);
    const manifest = JSON.parse(fs.readFileSync(path.join(options.output, 'cli-sdk.json')));
    const files = manifest.files.map(entry => entry.path);
    assert.deepEqual(files.filter(file => file.startsWith(platform)).map(file => file.slice(platform.length)),
        ['dist/index.js', 'i18n/en.js', 'package.json', 'tools/runtime.zip']);
    assert.equal(fs.readFileSync(path.join(options.output, platform, 'dist/index.js'), 'utf8'), 'run();\n');
    assert(!files.includes('static/tools/foreign/tool'));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(options.output, 'static/tools/manifest.json'))), { keystore });
});

test('local SDK plugins keep their runtime dependency tree without duplicating hoisted packages', async t => {
    const options = fixture(t);
    const prefix = 'packages/platforms/example/';
    const shared = { shared: '1.0.0' };
    write(options.source, 'package.json', { name: 'cli', version: '4.0.0', dependencies: shared });
    write(options.source, prefix + 'package.json', {
        name: 'example', dependencies: { runtime: '1.0.0', ...shared }, devDependencies: { unused: '*' },
    });
    write(options.source, prefix + 'dist/hooks.js', "module.exports = require('runtime') + require('shared');");
    for (const [name, code] of Object.entries({ runtime: "require('nested')", nested: '3', shared: '7', unused: '1' })) {
        const dir = (name === 'shared' ? '' : prefix) + 'node_modules/' + name + '/';
        write(options.source, dir + 'package.json', { name, version: '1.0.0', dependencies: name === 'runtime' ? { nested: '*' } : {} });
        write(options.source, dir + 'index.js', 'module.exports = ' + code);
    }
    await packSdk(options);
    assert.equal(require(path.join(options.output, prefix, 'dist/hooks.js')), 10);
    assert.ok(!fs.existsSync(path.join(options.output, prefix, 'node_modules/unused')));
    const manifest = JSON.parse(fs.readFileSync(path.join(options.output, 'cli-sdk.json')));
    assert.equal(manifest.files.filter(file => file.path === 'node_modules/shared/index.js').length, 1);
});

test('PinK-only plugins require a server-managed key even when their dotted entry resolves', async t => {
    const options = fixture(t);
    const prefix = 'packages/platforms/example/';
    const config = './dist/pink.config';
    write(options.source, prefix + 'dist/pink.config.js', 'module.exports = { ready: true };');
    for (const contributes of [
        { pinkBuildPlatforms: [{ config }] },
        { pinkBuildPlugins: [{ editorHooks: config }] },
        { pinkBuilder: { customExtensionHost: config + '.js' } },
    ]) {
        write(options.source, prefix + 'package.json', { name: 'example', contributes });
        await assert.rejects(packSdk(options), /SDK platform requires a server-managed key: example/);
        assert.ok(!fs.existsSync(options.output));
    }
});

test('explicit PinK script suffixes must match the packaged file', async t => {
    const options = fixture(t);
    const prefix = 'packages/platforms/example/';
    for (const suffix of ['js', 'cjs']) {
        const hooks = './dist/pink.hooks.' + suffix;
        write(options.source, prefix + 'package.json', {
            name: 'example', contributes: { pinkBuildPlugins: [{ hooks }] },
        });
        write(options.source, prefix + hooks + '.js', 'module.exports = {};');
        await assert.rejects(packSdk(options), { message: 'Missing PinK platform entry: example/' + hooks.slice(2) });
    }
});

test('local SDK packaging walks the loader directory and keeps only the target OS and architecture', async t => {
    const options = fixture(t);
    const prefix = 'packages/platforms/example/loader/';
    const host = process.platform + '-' + process.arch;
    const otherArch = process.arch === 'x64' ? 'arm64' : 'x64';
    const targets = [host, process.platform + '-' + otherArch, (process.platform === 'darwin' ? 'win32' : 'darwin') + '-' + process.arch];
    write(options.source, 'packages/platforms/example/package.json', { name: 'example', cocosPlatformTargets: targets,
        contributes: { builder: { platform: 'example', config: './loader/config.cjs' } },
        cocosPlatformKey: { releaseId: 'r1', environment: 'prod', channelCode: 'pink', platformCode: 'example' } });
    for (const target of targets) write(options.source, prefix + target + '/platform-loader.node', target);
    for (const name of ['config.cjs', 'loader.cjs', 'private.js']) write(options.source, prefix + name, 'data');
    write(options.source, prefix + 'modules.json', ['dist/config.js']);
    write(options.source, 'packages/platforms/example/dist/config.ccc', 'encrypted');
    const expected = ['config.cjs', 'loader.cjs', 'modules.json', host + '/platform-loader.node'].sort();
    const loaders = files => files.filter(name => name.startsWith(prefix)).map(name => name.slice(prefix.length)).sort();
    const release = await require('../release-files').collectReleaseFiles(options.source, []);
    assert.deepEqual(loaders(release.files), expected);
    await packSdk(options);
    const manifest = JSON.parse(fs.readFileSync(path.join(options.output, 'cli-sdk.json')));
    assert.deepEqual(loaders(manifest.files.map(file => file.path)), expected);
});

test('both SDK entry points reject local plugins without a usable host loader', async t => {
    const { collectReleaseFiles } = require('../release-files');
    const { prepareReleaseFiles } = require('../release-extension.cjs');
    const options = fixture(t);
    const prefix = 'packages/platforms/example/';
    const host = process.platform + '-' + process.arch;
    const foreign = (process.platform === 'darwin' ? 'win32' : 'darwin') + '-' + process.arch;
    const plugin = { name: 'example', contributes: { builder: { config: './loader/config.cjs' } } };
    for (const file of ['config.cjs', 'loader.cjs', 'modules.json', foreign + '/platform-loader.node']) {
        write(options.source, prefix + 'loader/' + file, 'data');
    }
    async function check(targets, error) {
        write(options.source, prefix + 'package.json', { ...plugin, cocosPlatformTargets: targets });
        const { files } = await collectReleaseFiles(options.source, []);
        await assert.rejects(prepareReleaseFiles({
            root: options.source, target: 'release', files: files.map(path => ({ path })),
        }), error);
        await assert.rejects(packSdk(options), error);
        assert.ok(!fs.existsSync(options.output));
    }
    await check(undefined, /Missing platform loader: packages\/platforms\/example/);
    await check([host, foreign], /Missing platform loader: packages\/platforms\/example/);
    write(options.source, prefix + 'loader/' + host + '/platform-loader.node', host);
    await check([foreign], /Platform plugin example does not support/);
    plugin.contributes.builder.hooks = './loader/hooks.cjs';
    await check([host], /Missing platform loader: .*\/hooks\.cjs/);
    write(options.source, prefix + 'loader/hooks.cjs', 'data');
    plugin.contributes.pinkBuilder = { customExtensionHost: './loader/extension-host.cjs' };
    await check([host], /Missing platform loader: .*\/extension-host\.cjs/);
    plugin.contributes.pinkBuilder.customExtensionHost = 'loader/extension-host.cjs';
    await check([host], /Missing platform loader: .*\/extension-host\.cjs/);
    write(options.source, prefix + 'loader/extension-host.cjs', 'data');
    plugin.contributes.pinkBuilder.customView = './dist/view/build-config.js';
    await check([host], /Missing platform entry: .*\/dist\/view\/build-config\.js/);
    write(options.source, prefix + 'dist/view/build-config.js', 'data');
    plugin.contributes.builder.config = 'loader/config.cjs';
    for (const name of ['config.cjs', 'loader.cjs', 'modules.json']) {
        fs.unlinkSync(path.join(options.source, prefix, 'loader', name));
        await check(undefined, { message: 'Missing platform loader: ' + prefix + 'loader/' + name });
        write(options.source, prefix + 'loader/' + name, 'data');
    }
    write(options.source, prefix + 'loader/modules.json', ['dist/config.js', 'dist/hooks.cjs']);
    await check(undefined, /missing encrypted modules.*dist\/config.ccc/);
    write(options.source, prefix + 'dist/config.ccc', 'encrypted');
    await check(undefined, /missing encrypted modules.*dist\/hooks.cjs.ccc/);
    write(options.source, prefix + 'dist/hooks.cjs.ccc', 'encrypted');
    plugin.contributes.pinkBuildPlatforms = [{ config: './dist/pink-config.js', hooks: './loader/hooks.cjs' }];
    await check(undefined, /Missing PinK platform entry: example\/dist\/pink-config\.js/);
    plugin.contributes.pinkBuildPlatforms[0].config = './loader/pink-2.cjs';
    write(options.source, prefix + 'loader/pink-2.cjs', 'config');
    plugin.contributes.pinkBuildPlugins = [{}, { editorHooks: './loader/pink-3.cjs' }];
    await check(undefined, /Missing PinK platform entry: example\/loader\/pink-3\.cjs/);
    write(options.source, prefix + 'loader/pink-3.cjs', 'editor');
    plugin.contributes.pinkConfiguration = [{ title: '%example.title%' }];
    await check(undefined, /Missing PinK platform entry: example\/package\.nls\.json/);
    for (const name of ['package.nls.json', 'package.nls.zh.json', 'package.nls.zh-CN.json', 'package.nls-private.json']) {
        write(options.source, prefix + name, { 'example.title': name });
    }
    await check([host], /requires a server-managed key/);
    plugin.contributes.builder.platform = 'example';
    plugin.cocosPlatformKey = { releaseId: 'r1', environment: 'prod', channelCode: 'pink', platformCode: 'example' };
    write(options.source, prefix + 'package.json', plugin);
    const release = await collectReleaseFiles(options.source, []);
    await packSdk(options);
    assert.equal(JSON.parse(fs.readFileSync(path.join(options.output, prefix, 'package.json'))).cocosPlatformAuth, 'pink');
    async function packagedFor(releaseType) {
        const prepared = await prepareReleaseFiles({
            root: options.source, target: 'release', releaseType, files: release.files.map(path => ({ path })),
        });
        return JSON.parse(prepared.files.find(file => file.path === prefix + 'package.json').content);
    }
    assert.equal((await packagedFor('electron')).cocosPlatformAuth, 'pink');
    await assert.rejects(packagedFor('nodejs'), /Invalid server-managed platform key/);
    plugin.cocosPlatformKey.channelCode = 'cocos-cli';
    plugin.cocosPlatformAuth = 'pink';
    write(options.source, prefix + 'package.json', plugin);
    assert.equal((await packagedFor('nodejs')).cocosPlatformAuth, undefined);
    for (const name of ['package.nls.json', 'package.nls.zh.json', 'package.nls.zh-CN.json', 'loader/pink-2.cjs', 'loader/pink-3.cjs']) {
        assert.ok(release.files.includes(prefix + name), name);
        assert.ok(fs.existsSync(path.join(options.output, prefix, name)), name);
    }
    assert(!release.files.includes(prefix + 'package.nls-private.json'));
    assert(!fs.existsSync(path.join(options.output, prefix, 'package.nls-private.json')));
    assert.ok(fs.existsSync(path.join(options.output, prefix, 'dist/view/build-config.js')));
});

test('CLI snapshot resolves both cc declaration proxies without the original engine checkout', async t => {
    const options = fixture(t);
    const { source, output } = options;
    write(source, 'package.json', { name: 'test-cli', version: '4.0.0', dependencies: { cc: 'file:./packages/cc-module' } });
    write(source, 'packages/cc-module/package.json', { name: 'cc', version: '4.0.0' });
    const original = '/// <reference path="../../../custom-engine/bin/.declarations/cc.d.ts" />';
    write(source, 'packages/cc-module/cc.d.ts', original);
    fs.mkdirSync(path.join(source, 'node_modules'));
    fs.symlinkSync(path.join(source, 'packages/cc-module'), path.join(source, 'node_modules/cc'), process.platform === 'win32' ? 'junction' : 'dir');
    await packSdk(options);
    const manifest = JSON.parse(fs.readFileSync(path.join(output, 'cli-sdk.json')));
    for (const relative of ['packages/cc-module/cc.d.ts', 'node_modules/cc/cc.d.ts']) {
        const file = path.join(output, relative);
        const text = fs.readFileSync(file, 'utf8');
        const targets = [...text.matchAll(/<reference path="([^"]+)"/g)].map(match => path.resolve(path.dirname(file), match[1]));
        assert.deepEqual(targets, ['cc.d.ts', 'cc.editor.d.ts'].map(name => path.join(output, 'packages/cocos-cli-types', name)));
        for (const target of targets) assert.equal(fs.readFileSync(target, 'utf8'), 'prepared');
        assert.equal(manifest.files.find(entry => entry.path === relative).sha256, crypto.createHash('sha256').update(text).digest('hex'));
    }
    assert.equal(fs.readFileSync(path.join(source, 'packages/cc-module/cc.d.ts'), 'utf8'), original);
    fs.unlinkSync(path.join(source, 'packages/cocos-cli-types/cc.editor.d.ts'));
    await assert.rejects(packSdk({ ...options, dryRun: true }), /Missing cli SDK build input: packages\/cocos-cli-types\/cc.editor.d.ts/);
});

test('Engine snapshot uses actual engine version and includes prepared adapters', async t => {
    const options = fixture(t, 'engine', '4.0.0-alpha.32');
    write(options.source, 'bin/.cache/dev-cli/editor/transform-cache/unused.js', 'cache');
    write(options.source, 'editor/library/required.bin', 'asset');
    write(options.source, 'bin/dev/cc-min/base.js', 'minified');
    write(options.source, 'native/external/ios-xcframework/CMakeLists.txt', 'provided by the engine external');
    const excludedMetadata = ['native/.gitmodules', 'native/external/.gitignore', 'templates/android/template/.gitignore',
        'scripts/native-pack-tool/xcode/node_modules/plist/.gitignore', 'scripts/native-pack-tool/xcode/node_modules/plist/.gitmodules',
        'scripts/native-pack-tool/xcode/node_modules/plist/.env', 'scripts/native-pack-tool/xcode/node_modules/plist/.npmrc'];
    for (const file of excludedMetadata) write(options.source, file, '');
    write(options.source, 'templates/android/template/settings.gradle', 'build template');
    const xcode = 'scripts/native-pack-tool/xcode';
    write(options.source, `${xcode}/package.json`, { name: 'xcode', version: '1.0.0', dependencies: { plist: '*' } });
    write(options.source, `${xcode}/index.js`, 'module.exports = require("plist");');
    write(options.source, `${xcode}/node_modules/plist/package.json`, { name: 'plist', version: '1.0.0' });
    write(options.source, `${xcode}/node_modules/plist/index.js`, 'module.exports = "bundled";');
    write(options.source, `${xcode}/node_modules/dev/package.json`, { name: 'dev', version: '1.0.0' });
    const result = await packSdk(options);
    const manifest = JSON.parse(fs.readFileSync(path.join(options.output, 'engine-sdk.json')));
    assert.equal(result.version, '4.0.0-alpha.32');
    assert.equal(manifest.engineVersion, result.version);
    assert.equal(fs.existsSync(path.join(options.output, 'editor/library/required.bin')), true);
    assert.equal(fs.existsSync(path.join(options.output, 'bin/.cache/dev-cli/editor/transform-cache')), false);
    assert.equal(fs.readFileSync(path.join(options.output, 'bin/dev/cc-min/base.js'), 'utf8'), 'minified');
    assert.equal(fs.existsSync(path.join(options.output, 'native/external/ios-xcframework/CMakeLists.txt')), true);
    assert.equal(fs.readFileSync(path.join(options.output, 'templates/android/template/settings.gradle'), 'utf8'), 'build template');
    for (const file of excludedMetadata) {
        assert.equal(fs.existsSync(path.join(options.source, file)), true, file);
        assert.equal(fs.existsSync(path.join(options.output, file)), false, file);
        assert.equal(manifest.files.some(entry => entry.path === file), false, file);
    }
    assert.equal(require(path.join(options.output, xcode)), 'bundled');
    assert.equal(fs.existsSync(path.join(options.output, `${xcode}/node_modules/dev`)), false);
    for (const entry of manifest.files) {
        const digest = crypto.createHash('sha256').update(fs.readFileSync(path.join(options.output, entry.path))).digest('hex');
        assert.equal(digest, entry.sha256);
    }
});

test('Engine SDK build prepares a custom source before snapshotting and validates simulator outputs', async t => {
    const options = fixture(t, 'engine');
    const version = '4.0.0';
    const webLoader = 'bin/.cache/dev-cli/web/loader.js';
    const simulator = platformArtifacts[process.platform];
    write(options.source, 'package.json', { name: 'custom-engine', version, scripts: { 'build:min': 'stub' } });
    write(options.source, 'bin/adapter/nodejs/web-adapter.js', 'adapter');
    write(options.source, 'bin/adapter/nodejs/engine-adapter.js', 'adapter');
    write(options.source, 'native/external/CMakeLists.txt', 'prepared');
    write(options.source, 'scripts/native-pack-tool/xcode/package.json', { name: 'xcode', version: '1.0.0' });
    write(options.source, 'scripts/native-pack-tool/xcode/index.js', 'module.exports = {};');
    write(options.source, webLoader, 'stale loader');
    const steps = [];
    const artifactInfo = { formatVersion: 1, engineVersion: version, platform: process.platform, arch: process.arch };
    const skipSimulator = process.platform === 'win32' && process.arch !== 'x64';
    const run = async (command, args, optionsForStep) => {
        if (command === 'npm') {
            if (args[1] === 'build:declaration') {
                assert.equal(optionsForStep.cwd, fs.realpathSync.native(options.source));
                steps.push(args[1]);
                write(options.source, 'bin/.declarations/cc.d.ts', 'fresh declarations');
                return;
            }
            assert.deepEqual(args, ['run', 'build:min']);
            assert.equal(optionsForStep.cwd, fs.realpathSync.native(options.source));
            steps.push('build:min');
            write(options.source, 'bin/dev/cc-min/base.js', 'minified');
            return;
        }
        assert.equal(command, process.execPath);
        assert.equal(optionsForStep.shell, false);
        assert.equal(args.at(-1), fs.realpathSync.native(options.source));
        const script = path.basename(args.find(arg => arg.endsWith('.js')));
        steps.push(script);
        if (script === 'compiler-engine.js') {
            assert(args.includes('--force'));
            write(options.source, webLoader, 'compiled');
        } else if (script === 'build-component-manifest.js') {
            assert.deepEqual(args.slice(-2), ['--engine-path', fs.realpathSync.native(options.source)]);
            assert.equal(fs.readFileSync(path.join(options.source, webLoader), 'utf8'), 'compiled');
            write(options.source, BUILTIN_MANIFEST, { schemaVersion: 2 });
        } else if (script === 'build-simulator-runtime.js') {
            for (const file of ['bin/native-preview/base.js', 'bin/simulator/import-map.json', 'bin/simulator/system.bundle.js', 'bin/simulator/polyfills.bundle.js']) write(options.source, file, 'runtime');
            write(options.source, 'bin/simulator/simulator-artifact.json', { ...artifactInfo, kind: 'runtime' });
        } else if (script === 'build-simulator.js') {
            write(options.source, `native/simulator/Release/${simulator.entry}`, 'executable');
            if (process.platform === 'darwin') fs.chmodSync(path.join(options.source, 'native/simulator/Release', simulator.entry), 0o755);
            write(options.source, 'native/simulator/Release/simulator-artifact.json', { ...artifactInfo, kind: 'native' });
        }
    };
    const expected = ['build:declaration', 'compiler-engine.js', 'build-component-manifest.js', 'build:min'];
    if (simulator && !skipSimulator) expected.push('build-simulator-runtime.js', 'build-simulator.js');
    await packSdk({ ...options, build: true, skipSimulator, run });
    assert.deepEqual(steps, expected);
    assert.equal(fs.readFileSync(path.join(options.output, 'bin/.declarations/cc.d.ts'), 'utf8'), 'fresh declarations');
    assert.equal(fs.readFileSync(path.join(options.output, webLoader), 'utf8'), 'compiled');
    const manifest = JSON.parse(fs.readFileSync(path.join(options.output, 'engine-sdk.json')));
    assert.deepEqual(manifest.capabilities, [BUILTIN_MANIFEST_CAPABILITY]);
    assert(manifest.files.some(entry => entry.path === BUILTIN_MANIFEST));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(options.output, BUILTIN_MANIFEST))), { schemaVersion: 2 });
    if (simulator && !skipSimulator) {
        assert.equal(fs.existsSync(path.join(options.output, `native/simulator/Release/${simulator.entry}`)), true);
        assert.equal(fs.existsSync(path.join(options.output, 'bin/native-preview/base.js')), true);
    }
});

test('Engine SDK build failure never creates a partial snapshot, and dry run never runs a build', async t => {
    const options = fixture(t, 'engine');
    write(options.source, 'package.json', { name: 'custom-engine', version: '4.0.0', scripts: { 'build:min': 'stub' } });
    let calls = 0;
    const buildOptions = { ...options, build: true, skipSimulator: true, run: async () => { calls++; throw new Error('compilation failed'); } };
    await packSdk({ ...buildOptions, dryRun: true });
    assert.equal(calls, 0);
    await assert.rejects(packSdk(buildOptions), /compilation failed/);
    assert.equal(calls, 1);
    assert.equal(fs.existsSync(options.output), false);
});

test('SDK metadata excludes legacy distribution without changing payload revision', async t => {
    const options = fixture(t, 'engine');
    const revisions = [];
    for (const distribution of [undefined, 'internal', 'cocos']) {
        const output = `${options.output}-${distribution ?? 'unspecified'}`;
        revisions.push((await packSdk({ ...options, output, distribution })).revision);
        const metadata = JSON.parse(fs.readFileSync(path.join(output, 'engine-sdk.json')));
        assert.equal(Object.hasOwn(metadata, 'distribution'), false);
    }
    assert.equal(new Set(revisions).size, 1);
});

test('production closure includes transitive dependencies, omits unused installs and tolerates absent optional packages', async t => {
    const options = fixture(t);
    write(options.source, 'package.json', { name: 'root', version: '1.0.0', dependencies: { a: '^1.0.0' }, optionalDependencies: { absent: '*' }, devDependencies: { dev: '*' } });
    write(options.source, 'node_modules/a/package.json', { name: 'a', version: '1.0.0', dependencies: { b: '*' } });
    write(options.source, 'node_modules/a/node_modules/b/package.json', { name: 'b', version: '2.0.0', dependencies: { a: '*' } });
    write(options.source, 'node_modules/dev/package.json', { name: 'dev', version: '1.0.0' });
    await packSdk(options);
    assert.equal(fs.existsSync(path.join(options.output, 'node_modules/a/node_modules/b/package.json')), true);
    assert.equal(fs.existsSync(path.join(options.output, 'node_modules/dev')), false);
});

test('workspace dependency and its nested dependencies become portable physical directories', async t => {
    const options = fixture(t);
    write(options.source, 'package.json', { name: 'root', version: '1.0.0', dependencies: { workspace: '*' } });
    const workspace = path.join(options.source, 'packages/workspace');
    write(workspace, 'package.json', { name: 'workspace', version: '1.0.0', dependencies: { child: '*' } });
    write(workspace, 'node_modules/child/package.json', { name: 'child', version: '1.0.0' });
    fs.mkdirSync(path.join(options.source, 'node_modules'));
    fs.symlinkSync(workspace, path.join(options.source, 'node_modules/workspace'), process.platform === 'win32' ? 'junction' : 'dir');
    await packSdk(options);
    assert.equal(fs.lstatSync(path.join(options.output, 'node_modules/workspace')).isSymbolicLink(), false);
    assert.equal(fs.existsSync(path.join(options.output, 'node_modules/workspace/node_modules/child/package.json')), true);
});

test('missing required runtime dependency fails before creating output', async t => {
    const options = fixture(t);
    write(options.source, 'package.json', { name: 'root', version: '1.0.0', dependencies: { missing: '*' } });
    await assert.rejects(packSdk(options), /Missing runtime dependency/);
    assert.equal(fs.existsSync(options.output), false);
});

test('dependency version discrepancies are recorded, not hidden', t => {
    const options = fixture(t);
    write(options.source, 'node_modules/a/package.json', { name: 'a', version: '2.0.0' });
    const result = dependencies(options.source, { name: 'root', dependencies: { a: '^1.0.0' } });
    assert.equal(result.warnings.length, 1);
});

test('scoped dependency names may contain dots', t => {
    const options = fixture(t);
    write(options.source, 'node_modules/@socket.io/component-emitter/package.json', { name: '@socket.io/component-emitter', version: '3.1.0' });
    const graph = dependencies(options.source, { name: 'root', dependencies: { '@socket.io/component-emitter': '^3.1.0' } });
    assert.equal(graph.nodes.length, 1);
});

test('dry run writes no output', async t => {
    const options = fixture(t);
    const result = await packSdk({ ...options, dryRun: true });
    assert.ok(result.files > 0);
    assert.equal(fs.existsSync(options.output), false);
});

test('CLI and Engine snapshots reject empty files and directories for every required input', async t => {
    for (const kind of ['cli', 'engine']) {
        const options = fixture(t, kind);
        for (const name of REQUIRED[kind]) {
            const file = path.join(options.source, name);
            fs.writeFileSync(file, '');
            await assert.rejects(packSdk(options), /Expected a nonempty file/);
            fs.unlinkSync(file);
            fs.mkdirSync(file);
            await assert.rejects(packSdk(options), /Expected a nonempty file/);
            fs.rmdirSync(file);
            fs.writeFileSync(file, 'prepared');
        }
        assert(!fs.existsSync(options.output));
    }
});

test('platform snapshots ship compiled runtime files without development source or source maps', async t => {
    const options = fixture(t);
    const platform = 'packages/platforms/example/';
    write(options.source, platform + 'package.json', { name: 'example' });
    for (const file of [
        'README.md', 'static/build-template.ejs', 'i18n/zh.js',
        'tools/helper', 'webgame/config.json', 'dist/adapter/web-adapter.js',
    ]) write(options.source, platform + file, 'runtime');
    const omitted = [
        'src/config.ts', 'adapter/wrapper/source.js', 'scripts/build-adapter.js', 'tsconfig.json',
        'dist/config.js.map', 'dist/private.ts', 'dist/tests/config.js',
    ];
    for (const file of omitted) write(options.source, platform + file, 'development');
    write(options.source, platform + 'dist/config.js', 'exports.value = 5;\n//# sourceMappingURL=data:application/json;base64,U09VUkNF\n');
    const result = await packSdk(options);
    const manifest = JSON.parse(fs.readFileSync(path.join(options.output, 'cli-sdk.json')));
    assert.equal(result.bytes, manifest.files.reduce((total, file) => total + file.bytes, 0));
    for (const file of omitted) assert.equal(fs.existsSync(path.join(options.output, platform, file)), false, file);
    for (const file of ['package.json', 'README.md', 'static/build-template.ejs', 'i18n/zh.js', 'tools/helper', 'webgame/config.json', 'dist/adapter/web-adapter.js']) {
        assert.equal(fs.existsSync(path.join(options.output, platform, file)), true, file);
    }
    const compiled = fs.readFileSync(path.join(options.output, platform, 'dist/config.js'), 'utf8');
    assert.match(compiled, /exports\.value = 5/);
    assert.doesNotMatch(compiled, /sourceMappingURL|U09VUkNF/);
    assert.match(fs.readFileSync(path.join(options.source, platform, 'dist/config.js'), 'utf8'), /sourceMappingURL/);
});

test('a platform SDK cannot include source via a link placed in dist', async t => {
    const options = fixture(t);
    const platform = path.join(options.source, 'packages/platforms/example');
    write(platform, 'src/config.js', 'source');
    fs.mkdirSync(path.join(platform, 'dist'));
    fs.symlinkSync(path.join(platform, 'src'), path.join(platform, 'dist/source-alias'), process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(packSdk(options), /Platform SDK inputs must not include symbolic links/);
    assert.equal(fs.existsSync(options.output), false);
});

test('local SDK plugin dependencies follow the manifest supplied by the release extension', async t => {
    const options = fixture(t);
    const platform = 'packages/platforms/example/';
    write(options.source, platform + 'package.json', { name: 'example', dependencies: { removed: '*' } });
    write(options.source, platform + 'node_modules/added/package.json', { name: 'added', version: '1.0.0' });
    write(options.source, platform + 'node_modules/added/index.js', 'module.exports = 42;');
    write(process.env.COCOS_RELEASE_EXTENSION_DIR, 'release-extension.cjs', `
        module.exports = async ({ files }) => {
            const content = Buffer.from(JSON.stringify({ name: 'example', dependencies: { added: '*' } }));
            return { files: files.map(file => file.path === 'packages/platforms/example/package.json'
                ? { ...file, content, bytes: content.length } : file) };
        };
    `);
    await packSdk(options);
    assert.equal(require(path.join(options.output, platform, 'node_modules/added')), 42);
});

test('CLI snapshot packages files generated by a release extension', async t => {
    const options = fixture(t);
    const extension = path.join(path.dirname(options.source), 'extension');
    process.env.COCOS_RELEASE_EXTENSION_DIR = extension;
    process.env.COCOS_RELEASE_EXTENSION_REQUIRED = '1';
    write(extension, 'release-extension.cjs', `
        module.exports = async ({ files, target, dryRun }) => {
            const metadata = { target };
            if (dryRun) return { files, metadata };
            const content = Buffer.from('generated');
            return { files: [...files, { path: 'static/generated.txt', content, bytes: content.length, mode: 0o644 }], metadata };
        };
    `);

    const planned = await packSdk({ ...options, dryRun: true });
    assert.deepEqual(planned.releaseExtension, { target: 'cli-sdk' });
    assert.equal(fs.existsSync(options.output), false);

    const packed = await packSdk(options);
    const manifest = JSON.parse(fs.readFileSync(path.join(options.output, 'cli-sdk.json')));
    assert.deepEqual(manifest.releaseExtension, packed.releaseExtension);
    const file = manifest.files.find(entry => entry.path === 'static/generated.txt');
    assert.equal(file.sha256, crypto.createHash('sha256').update('generated').digest('hex'));
    assert.equal(fs.readFileSync(path.join(options.output, file.path), 'utf8'), 'generated');
});

test('missing build input and invalid version fail early', async t => {
    const options = fixture(t);
    fs.unlinkSync(path.join(options.source, 'dist/cli.js'));
    await assert.rejects(packSdk(options), /Missing cli SDK build input/);
    write(options.source, 'package.json', { version: '../unsafe' });
    await assert.rejects(packSdk(options), /Invalid cli version/);
});

test('existing output is never overwritten', async t => {
    const options = fixture(t);
    write(options.output, 'keep.txt', 'keep');
    await assert.rejects(packSdk(options), /EEXIST/);
    assert.equal(fs.readFileSync(path.join(options.output, 'keep.txt'), 'utf8'), 'keep');
});

test('output cannot overwrite source or be nested in input directories', async t => {
    const options = fixture(t);
    await assert.rejects(packSdk({ ...options, output: options.source }), /ancestor/);
    await assert.rejects(packSdk({ ...options, output: path.join(options.source, 'static/output') }), /input directory/);
});

test('payload links outside the SDK source are rejected', async t => {
    const options = fixture(t);
    const outside = path.join(path.dirname(options.source), 'outside');
    write(outside, 'private.txt', 'not SDK content');
    fs.mkdirSync(path.join(options.source, 'static'));
    fs.symlinkSync(outside, path.join(options.source, 'static/external'), process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(packSdk(options), /link escapes source/);
    assert.equal(fs.existsSync(options.output), false);
});

test('identical payload has deterministic revision, changed bytes have a different revision', async t => {
    const options = fixture(t);
    const first = await packSdk(options);
    const second = await packSdk({ ...options, output: `${options.output}-2` });
    assert.equal(first.revision, second.revision);
    write(options.source, 'dist/cli.js', 'changed');
    const third = await packSdk({ ...options, output: `${options.output}-3` });
    assert.notEqual(first.revision, third.revision);
});

test('dependency scanning and output checks normalize aliased source roots', async t => {
    const options = fixture(t);
    const pkg = { name: 'test-cli', version: '4.0.0', dependencies: { a: '^1.0.0' } };
    write(options.source, 'package.json', pkg);
    write(options.source, 'node_modules/a/package.json', { name: 'a', version: '1.0.0' });
    const alias = path.join(path.dirname(options.source), 'source-alias');
    fs.symlinkSync(options.source, alias, process.platform === 'win32' ? 'junction' : 'dir');
    assert.equal(dependencies(alias, pkg).nodes.length, 1);
    await assert.rejects(packSdk({ ...options, source: alias, output: path.join(alias, 'dist/packed') }), /inside an SDK input/);
    await packSdk({ ...options, source: alias });
    assert.equal(fs.existsSync(path.join(options.output, 'node_modules/a/package.json')), true);
});

test('repacking a prepared SDK verifies the original manifest before inheriting its commit', async t => {
    const options = fixture(t, 'engine');
    await packSdk(options);
    const source = options.output;
    const manifestPath = path.join(source, 'engine-sdk.json');
    const original = JSON.parse(fs.readFileSync(manifestPath));
    const commitId = 'a'.repeat(40);
    write(source, 'engine-sdk.json', { ...original, commitId });
    const output = source + '-copy';
    const copy = await packSdk({ kind: 'engine', source, output, build: false });
    assert.equal(copy.revision, original.revision);
    assert.equal(JSON.parse(fs.readFileSync(path.join(output, 'engine-sdk.json'))).commitId, commitId);
    write(source, 'cocos/core/platform/macro.ts', 'modified');
    const modified = { kind: 'engine', source, output: source + '-modified', build: false };
    await assert.rejects(packSdk(modified), /SHA256 mismatch.*macro.ts/);
    assert(!fs.existsSync(modified.output));
    write(source, 'engine-sdk.json', { ...original, commitId, files: original.files.slice(1) });
    await assert.rejects(packSdk(modified), /revision does not match/);
    assert(!fs.existsSync(modified.output));
});

test('CLI snapshots keep each TypeScript compiler but omit the editor services from the manifest and output', async t => {
    const { source, output, kind } = fixture(t);
    write(source, 'package.json', { name: 'cli', version: '4.0.0', dependencies: { tool: '*', '@cocos/typescript': '*' } });
    write(source, 'node_modules/tool/package.json', { name: 'tool', version: '1.0.0', dependencies: { typescript: '*' } });
    write(source, 'node_modules/tool/lib/tsserver.js', 'unrelated');
    const packages = ['node_modules/@cocos/typescript', 'node_modules/tool/node_modules/typescript'];
    const keep = ['lib/typescript.js', 'lib/typescript.d.ts', 'lib/lib.es5.d.ts', 'lib/tsc.js', 'lib/_tsc.js',
        'bin/tsc', 'lib/zh-cn/diagnosticMessages.generated.json', 'LICENSE.txt'];
    const omit = ['lib/tsserver.js', 'lib/_tsserver.js', 'lib/tsserverlibrary.js', 'lib/typescriptServices.js',
        'lib/typingsInstaller.js', 'lib/_typingsInstaller.js', 'bin/tsserver', 'lib/watchGuard.js', 'lib/cancellationToken.js'];
    const bin = { tsc: './bin/tsc', tsserver: './bin/tsserver' };
    for (const dir of packages) {
        write(source, dir + '/package.json', { name: dir.split('node_modules/').at(-1), version: '4.9.5', bin });
        for (const file of [...keep, ...omit]) write(source, dir + '/' + file, file);
    }
    const preview = await packSdk({ source, output, kind, dryRun: true });
    const packed = await packSdk({ source, output, kind });
    assert.equal(preview.bytes, packed.bytes);
    const files = new Map(JSON.parse(fs.readFileSync(path.join(output, 'cli-sdk.json'))).files.map(file => [file.path, file]));
    assert.ok(files.has('node_modules/tool/lib/tsserver.js'));
    for (const dir of packages) {
        const manifest = dir + '/package.json';
        const bytes = fs.readFileSync(path.join(output, manifest));
        assert.deepEqual(JSON.parse(bytes).bin, { tsc: './bin/tsc' });
        assert.deepEqual(JSON.parse(fs.readFileSync(path.join(source, manifest))).bin, bin);
        assert.equal(files.get(manifest).bytes, bytes.length);
        assert.equal(files.get(manifest).sha256, crypto.createHash('sha256').update(bytes).digest('hex'));
        for (const file of [...keep, ...omit]) {
            const relative = dir + '/' + file;
            assert.equal(files.has(relative), keep.includes(file), relative);
            assert.equal(fs.existsSync(path.join(output, relative)), keep.includes(file), relative);
            assert.ok(fs.existsSync(path.join(source, relative)), relative);
        }
    }
});

test('CLI SDK identifies aliased TypeScript by manifest before checking platform path lengths', async t => {
    const options = fixture(t);
    const plugin = 'packages/platforms/wechat-mini-program';
    const legacy = plugin + '/node_modules/typescript-legacy';
    const other = plugin + '/node_modules/typescript';
    const long = legacy + '/loc/lcl/CHS/TypeScriptLanguageService/Microsoft.CodeAnalysis.TypeScript.EditorFeatures.dll.lcl';
    assert.ok(long.length > 160);
    write(options.source, plugin + '/package.json', {
        name: 'wechat-mini-program', dependencies: { 'typescript-legacy': 'npm:typescript@3.9.10', typescript: 'npm:other@1.0.0' },
    });
    write(options.source, legacy + '/package.json', '\uFEFF' + JSON.stringify({ name: 'typescript', version: '3.9.10' }));
    write(options.source, legacy + '/lib/typescript.js', 'compiler');
    write(options.source, legacy + '/lib/tsserver.js', 'editor');
    write(options.source, long, 'editor');
    write(options.source, other + '/package.json', { name: 'other', version: '1.0.0' });
    write(options.source, other + '/lib/tsserver.js', 'runtime');

    await packSdk(options);
    const files = new Set(JSON.parse(fs.readFileSync(path.join(options.output, 'cli-sdk.json'))).files.map(file => file.path));
    assert.ok(files.has(legacy + '/lib/typescript.js'));
    assert.ok(files.has(other + '/lib/tsserver.js'));
    assert.ok(!files.has(legacy + '/lib/tsserver.js'));
    assert.ok(!files.has(long));
});

test('CLI snapshot prunes dependency source maps and TypeScript loc/lcl files, and rejects overly long paths', async t => {
    const options = fixture(t);
    write(options.source, 'package.json', { name: 'test-cli', version: '4.0.0', dependencies: { typescript: '5.0.0', dep: '1.0.0' } });
    write(options.source, 'node_modules/typescript/package.json', { name: 'typescript', version: '5.0.0' });
    write(options.source, 'node_modules/typescript/lib/typescript.js', 'runtime');
    write(options.source, 'node_modules/typescript/loc/lcl/CHS/TypeScriptLanguageService/Microsoft.CodeAnalysis.TypeScript.EditorFeatures.dll.lcl', 'vs-lcl');
    write(options.source, 'node_modules/dep/package.json', { name: 'dep', version: '1.0.0' });
    write(options.source, 'node_modules/dep/index.js', 'runtime');
    write(options.source, 'node_modules/dep/index.js.map', 'sourcemap');
    write(options.source, 'node_modules/dep/index.d.ts.map', 'dtsmap');
    write(options.source, 'node_modules/dep/data.map', 'keep-non-sourcemap');
    await packSdk(options);
    assert.equal(fs.existsSync(path.join(options.output, 'node_modules/typescript/lib/typescript.js')), true);
    assert.equal(fs.existsSync(path.join(options.output, 'node_modules/typescript/loc/lcl')), false);
    assert.equal(fs.existsSync(path.join(options.output, 'node_modules/dep/index.js')), true);
    assert.equal(fs.existsSync(path.join(options.output, 'node_modules/dep/data.map')), true);
    assert.equal(fs.existsSync(path.join(options.output, 'node_modules/dep/index.js.map')), false);
    assert.equal(fs.existsSync(path.join(options.output, 'node_modules/dep/index.d.ts.map')), false);

    const longRel = `node_modules/dep/${'a'.repeat(150)}/file.js`;
    write(options.source, longRel, 'too-long');
    await assert.rejects(packSdk({ ...options, output: `${options.output}-long`, dryRun: true }), /exceeding 160 chars/);
});

test('Engine SDK build generates the built-in manifest even when the caller compiled the engine, and fails without it', async t => {
    const options = fixture(t, 'engine');
    write(options.source, 'package.json', { name: 'custom-engine', version: '4.0.0', scripts: { 'build:min': 'stub' } });
    const steps = [];
    let writeManifest = false;
    const run = async (command, args) => {
        if (command === 'npm') {
            steps.push(args[1]);
            write(options.source, 'bin/dev/cc-min/base.js', 'minified');
            return;
        }
        const script = path.basename(args.find(arg => arg.endsWith('.js')));
        steps.push(script);
        if (script === 'build-component-manifest.js' && writeManifest) write(options.source, BUILTIN_MANIFEST, { schemaVersion: 2 });
    };
    let manifestArgs;
    const buildOptions = { ...options, build: true, compiledInThisRun: true, skipSimulator: true, manifestCliRoot: options.source,
        run: (command, args) => { if (args.some(arg => arg.endsWith('build-component-manifest.js'))) manifestArgs = args.slice(1); return run(command, args); } };
    await assert.rejects(packSdk(buildOptions), /Missing Engine SDK build artifact: bin\/components\.builtin\.manifest\.json/);
    assert.deepEqual(steps, ['build-component-manifest.js', 'build:min']);
    assert.equal(fs.existsSync(options.output), false);
    // A harness without dist/ points the extractor at the prepared CLI.
    assert.deepEqual(manifestArgs, ['--cli-root', path.resolve(options.source), '--engine-path', fs.realpathSync.native(options.source)]);
    writeManifest = true;
    await packSdk(buildOptions);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(options.output, 'engine-sdk.json'))).capabilities, [BUILTIN_MANIFEST_CAPABILITY]);
});

test('Engine SDKs without the built-in manifest stay valid and repack with their original capabilities', async t => {
    const options = fixture(t, 'engine');
    write(options.source, 'bin/dev/cc-min/base.js', 'minified');
    await packSdk(options);
    const legacy = JSON.parse(fs.readFileSync(path.join(options.output, 'engine-sdk.json')));
    assert.deepEqual(legacy.capabilities, []);
    assert.equal(legacy.files.some(entry => entry.path === BUILTIN_MANIFEST), false);
    validateEngineOutputs(options.output, '4.0.0', true, legacy);
    assert.throws(() => validateEngineOutputs(options.output, '4.0.0', true, legacy, true), /Missing Engine SDK manifest entry: bin\/components\.builtin\.manifest\.json/);
    const copy = await packSdk({ kind: 'engine', source: options.output, output: options.output + '-copy', build: false });
    assert.equal(copy.revision, legacy.revision);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(options.output + '-copy', 'engine-sdk.json'))).capabilities, []);

    write(options.source, BUILTIN_MANIFEST, { schemaVersion: 2 });
    const current = options.output + '-current';
    await packSdk({ ...options, output: current });
    const manifest = JSON.parse(fs.readFileSync(path.join(current, 'engine-sdk.json')));
    assert.deepEqual(manifest.capabilities, [BUILTIN_MANIFEST_CAPABILITY]);
    validateEngineOutputs(current, '4.0.0', true, manifest);
    const repacked = await packSdk({ kind: 'engine', source: current, output: current + '-copy', build: false });
    assert.equal(repacked.revision, manifest.revision);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(current + '-copy', 'engine-sdk.json'))).capabilities, [BUILTIN_MANIFEST_CAPABILITY]);
    // A manifest that claims the capability must list and contain the file.
    const stripped = { ...manifest, files: manifest.files.filter(entry => entry.path !== BUILTIN_MANIFEST) };
    assert.throws(() => validateEngineOutputs(current, '4.0.0', true, stripped), /Missing Engine SDK manifest entry: bin\/components\.builtin\.manifest\.json/);
    fs.unlinkSync(path.join(current, BUILTIN_MANIFEST));
    assert.throws(() => validateEngineOutputs(current, '4.0.0', true, manifest), /Missing Engine SDK build artifact: bin\/components\.builtin\.manifest\.json/);
});

test('built-in manifest generation skips prepared SDKs and optional missing engines without writing', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cocos-manifest-plan-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const cliRoot = path.join(root, 'cli');
    fs.mkdirSync(cliRoot);
    const missing = path.join(root, 'missing-engine');
    assert.equal(planBuiltinManifest({ root: cliRoot, optional: true }).action, 'skip');
    assert.equal(planBuiltinManifest({ root: cliRoot, enginePath: missing, optional: true }).action, 'skip');
    assert.throws(() => planBuiltinManifest({ root: cliRoot, enginePath: missing }), /Run "npm run compiler:engine" first/);

    const uncompiled = path.join(root, 'uncompiled');
    write(uncompiled, 'package.json', { version: '4.0.0' });
    assert.match(planBuiltinManifest({ root: cliRoot, enginePath: uncompiled, optional: true }).reason, /no compiled engine/);
    assert.throws(() => planBuiltinManifest({ root: cliRoot, enginePath: uncompiled }), /no compiled engine/);

    const compiled = path.join(root, 'compiled');
    write(compiled, 'package.json', { version: '4.0.0' });
    write(compiled, 'bin/.cache/dev-cli/editor/loader.js', 'compiled');
    assert.deepEqual(planBuiltinManifest({ root: cliRoot, enginePath: compiled }), { action: 'build', engine: fs.realpathSync(compiled) });
    await assert.rejects(buildBuiltinManifest({ root: cliRoot, enginePath: compiled, log: () => {} }), /compiled CLI metadata extractor is missing/);

    write(compiled, 'engine-sdk.json', { schemaVersion: 1, revision: 'sha256:fixture' });
    const before = fs.readdirSync(path.join(compiled, 'bin'));
    for (const optional of [false, true]) {
        const messages = [];
        const result = await buildBuiltinManifest({ root: cliRoot, enginePath: compiled, optional, log: message => messages.push(message) });
        assert.equal(result.skipped, true);
        assert.match(messages[0], /^\[Skip\] built-in component manifest: .*prepared Engine SDK/);
    }
    assert.deepEqual(fs.readdirSync(path.join(compiled, 'bin')), before);
});
