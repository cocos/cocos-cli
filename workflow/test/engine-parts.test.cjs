/* eslint-disable @typescript-eslint/no-require-imports */
/* global require, process, __dirname, structuredClone */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tar = require('tar');
const { REQUIRED } = require('../pack-sdk');
const { packEngineParts: packEnginePartsImpl } = require('../pack-engine-parts');
const { resolveEngineSelection, resolveEnginePath, resolveRuntimeEnginePath } = require('../engine-path');
const {
    readEngineParts, partOf, resolvePartOrder, platformParts, hostKey, artifactKey, missingParts, readManagedEngine, partIsInstalled,
    findManagedEngine, engineRegistry, engineStoreRoot, normalizeRegistry,
} = require('../engine-parts');

/** Tests pack any+host on every CI OS; production defaults to macOS-only for `any`. */
const packEngineParts = (options) => packEnginePartsImpl({ publishAny: true, ...options });

const cli = path.join(__dirname, '..', '..');

function write(root, file, value = file) {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, typeof value === 'string' ? value : JSON.stringify(value));
}

function temporary(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-parts-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    return root;
}

test('direct part streaming preserves the standalone archive and cleans up read failures', async t => {
    const { writeArchive } = require('../pack-engine-parts');
    const root = temporary(t);
    const output = path.join(root, 'output');
    fs.mkdirSync(output);
    const files = ['package.json', '@types/demo.ts', 'nested/file with spaces'].map(name => {
        write(root, name, name.repeat(4096));
        return { path: name, source: path.join(root, name) };
    });
    const reference = path.join(root, 'before.tar');
    await tar.create({ cwd: root, file: reference, portable: true, follow: true,
        mtime: new Date('1985-10-26T08:15:00.000Z') }, files.map(file => './' + file.path));
    const expected = require('node:zlib').gzipSync(fs.readFileSync(reference));
    const result = await writeArchive(files, root, output, 'fixture', { standalone: true });
    assert.deepEqual(fs.readFileSync(path.join(output, result.file)), expected);
    assert.equal(result.bytes, expected.length);
    assert.equal(result.sha256, require('node:crypto').createHash('sha256').update(expected).digest('hex'));
    fs.unlinkSync(files[1].source);
    await assert.rejects(writeArchive(files, root, output, 'missing'), /ENOENT/);
    assert.deepEqual(fs.readdirSync(output), [result.file]);
});

test('staged entries use a stable timestamp while direct entries keep their source time', async t => {
    const { writeArchive } = require('../pack-engine-parts');
    const root = temporary(t);
    write(root, 'original.txt');
    const direct = { path: 'original.txt', source: path.join(root, 'original.txt') };
    const generated = { path: 'package.json', content: '{}' };
    const sourceTime = new Date('2020-01-01T00:00:00.000Z');
    fs.utimesSync(direct.source, sourceTime, sourceTime);
    for (const files of [[generated], [direct, generated]]) {
        const archive = await writeArchive(files, root, root, 'fixture');
        const times = new Map();
        await tar.list({ file: path.join(root, archive.file), onReadEntry: entry => times.set(entry.path, entry.mtime) });
        assert.equal(times.get('./package.json').toISOString(), '1985-10-26T08:15:00.000Z');
        if (files.includes(direct)) assert.deepEqual(times.get('./original.txt'), sourceTime);
    }
});

const catalog = {
    schemaVersion: 1, base: ['core'],
    parts: {
        core: { deps: [], paths: ['package.json', 'cc.config.json', 'bin', 'editor', 'cocos/core/platform/macro.ts'] },
        source: { deps: ['core'], paths: ['cocos', 'templates'] },
        tools: { deps: ['core'], host: true, paths: ['node_modules'] },
        android: { deps: ['source'], paths: ['native/external/android', 'templates/android'] },
        simulator: { deps: ['core'], host: true, paths: ['bin/simulator', 'bin/native-preview', 'native/simulator'] },
    },
    platforms: { android: ['android'] }, defaultPlatform: ['source'],
};

/** A CLI root with a parts catalog, and a prepared engine with one file in every part except the simulator. */
function fixture(t, version = '4.0.0') {
    const root = temporary(t);
    write(root, 'engine-parts.json', catalog);
    write(root, 'engine-compatibility.json', fs.readFileSync(path.join(cli, 'engine-compatibility.json'), 'utf8'));
    const engine = path.join(root, 'prepared');
    write(engine, 'package.json', { name: 'engine', version, scripts: { install: 'exit 1' }, dependencies: { dep: '*' } });
    for (const file of REQUIRED.engine) write(engine, file, file.endsWith('.json') ? '{}' : file);
    write(engine, 'cocos/2d/sprite.ts');
    write(engine, 'templates/web-mobile/index.ejs');
    write(engine, 'templates/android/build.gradle');
    write(engine, 'native/external/android/arm64/libcocos.a');
    write(engine, 'node_modules/dep/package.json', { name: 'dep', version: '1.0.0' });
    write(engine, 'node_modules/dep/index.js');
    return { root, engine, output: path.join(root, 'registry') };
}

test('a success message cannot mask an abnormal npm child exit', async t => {
    const { packNpmRegistry } = require('../npm-pack-process.cjs');
    const childProcess = require('node:child_process');
    const fork = childProcess.fork;
    const root = temporary(t);
    write(root, 'early-reply.cjs', "process.once('message', () => process.send({ ok: true }, () => process.exit(7)));");
    t.mock.method(childProcess, 'fork', (_, args, options) => fork(path.join(root, 'early-reply.cjs'), args, options));
    await assert.rejects(packNpmRegistry('engine', {}), /engine npm registry: exit code 7/);
});

test('an unserializable plan does not leave a child waiting for a message', { timeout: 10000 }, async t => {
    const { packNpmRegistry } = require('../npm-pack-process.cjs');
    const fork = t.mock.method(require('node:child_process'), 'fork');
    await assert.rejects(packNpmRegistry('engine', { sdkParts: () => {} }), /could not be cloned/);
    assert.equal(fork.mock.calls[0].result.killed, true);
});

test('an engine child failure leaves no staged registry or ZIP', async t => {
    const { packReleaseEngineParts } = require('../release-cli-components');
    const { root, engine } = fixture(t);
    const out = temporary(t);
    const outputs = [];
    fs.unlinkSync(path.join(engine, 'cc.config.json'));
    await assert.rejects(packReleaseEngineParts({ root, source: engine, releaseDir: path.join(out, 'release'), outputs }),
        /Failed to pack engine npm registry: Missing engine SDK build input: cc.config.json/);
    assert.deepEqual(outputs, []);
    assert.deepEqual(fs.readdirSync(out), []);
});

test('compresses parts concurrently within the limit and preserves serial archive digests', async t => {
    const { root, engine, output } = fixture(t);
    await require('./npm-compression-fixture.cjs')(t, async (limit, onProgress) => {
        const result = await packEngineParts({ root, source: engine, output: output + limit, parts: ['tools', 'source', 'core', 'tools'],
            onProgress });
        return result.parts;
    });
});

test('a failed part drains in-flight compression without publishing a partial batch', async t => {
    const { root, engine, output } = fixture(t);
    await packEngineParts({ root, source: engine, output, parts: ['core'] });
    const directory = path.join(output, '4.0.0');
    const before = fs.readFileSync(path.join(directory, 'index.json'), 'utf8');
    await assert.rejects(packEngineParts({ root, source: engine, output, parts: ['tools', 'source'],
        onProgress(part) { if (part.name === 'source') throw Error('packing stopped'); },
    }), /packing stopped/);
    assert.equal(fs.readFileSync(path.join(directory, 'index.json'), 'utf8'), before);
    assert.ok(fs.readdirSync(directory).some(file => /^tools-.*\.tgz$/.test(file)));
    assert.ok(!fs.readdirSync(directory).some(file => file.endsWith('.tmp')));
});

test('standalone parts cannot advertise a native simulator without its runtime', {
    skip: !['win32', 'darwin'].includes(process.platform),
}, async t => {
    const { engine, output } = fixture(t);
    require('./engine-output-fixture.cjs')(engine, '4.0.0');
    fs.rmSync(path.join(engine, 'bin/simulator'), { recursive: true });
    fs.rmSync(path.join(engine, 'bin/native-preview'), { recursive: true });
    await assert.rejects(packEnginePartsImpl({ root: cli, source: engine, output, publishAny: true, standalone: true }),
        /Missing Engine SDK build artifact: bin\/native-preview\/base\.js/);
    assert.ok(!fs.existsSync(output));
});

test('the repository catalog is valid and names a part for every built-in build platform', () => {
    const parts = readEngineParts(cli);
    const packs = JSON.parse(fs.readFileSync(path.join(cli, 'src/core/packs/packs.json'), 'utf8')).packs;
    const platforms = Object.keys(packs).filter(name => /^builder-/.test(name) && !/-common$/.test(name)).map(name => name.slice('builder-'.length));
    assert.ok(platforms.includes('android') && platforms.includes('web-mobile'));
    for (const platform of platforms) assert.ok(Object.hasOwn(parts.platforms, platform), `engine-parts.json has no platform ${platform}`);
    for (const pack of Object.values(packs)) for (const name of pack.engine ?? []) assert.ok(Object.hasOwn(parts.parts, name), name);
    // Every part reaches the base parts, so installing any part yields a usable engine.
    for (const name of Object.keys(parts.parts)) assert.ok(parts.base.every(base => resolvePartOrder(parts, [name]).includes(base)), name);
    // planSdk ships these with a prepared Engine SDK; packing must have an owner
    assert.equal(partOf(parts, 'bin/dev/cc-min/cc.js'), 'source');
    // Both Apple platforms call the shared Xcode helper, so the part that owns it is one both of them depend on.
    assert.equal(partOf(parts, 'scripts/native-pack-tool/xcode/index.js'), 'native-apple');
    for (const part of ['native-ios', 'native-mac']) assert.ok(resolvePartOrder(parts, [part]).includes('native-apple'), part);
    for (const platform of ['ios', 'mac']) assert.ok(resolvePartOrder(parts, platformParts(parts, platform)).includes('native-apple'), platform);
});

test('a file belongs to the longest matching prefix, on whole path segments', t => {
    const { root } = fixture(t);
    const parts = readEngineParts(root);
    assert.equal(partOf(parts, 'cocos/core/platform/macro.ts'), 'core');
    assert.equal(partOf(parts, 'cocos/core/platform/macro.ts.bak'), 'source');
    assert.equal(partOf(parts, 'templates/android/build.gradle'), 'android');
    assert.equal(partOf(parts, 'templates/android-extra/build.gradle'), 'source');
    assert.equal(partOf(parts, 'native/external/ios/lib.a'), undefined);
    assert.equal(partOf(parts, 'package.json.orig'), undefined);
});

test('a part with extensions takes only those files, ahead of the part that owns the same prefix', t => {
    const root = temporary(t);
    const value = structuredClone(catalog);
    value.parts.browser = { deps: ['core'], paths: ['bin/web'] };
    value.parts.maps = { deps: ['browser'], paths: ['bin/web'], extensions: ['.map'] };
    write(root, 'engine-parts.json', value);
    const parts = readEngineParts(root);
    assert.equal(partOf(parts, 'bin/web/bundled/index.js'), 'browser');
    assert.equal(partOf(parts, 'bin/web/bundled/index.js.map'), 'maps');
    // Outside its paths the ending means nothing.
    assert.equal(partOf(parts, 'bin/editor/index.js.map'), 'core');
    assert.equal(partOf(parts, 'cocos/2d/sprite.js.map'), 'source');

    // Without a part for the rest of that prefix, the other files fall to the part of a shorter prefix.
    delete value.parts.browser;
    value.parts.maps.deps = ['core'];
    write(root, 'engine-parts.json', value);
    assert.equal(partOf(readEngineParts(root), 'bin/web/bundled/index.js'), 'core');
    assert.equal(partOf(readEngineParts(root), 'bin/web/bundled/index.js.map'), 'maps');

    // The repository catalog keeps source maps of the browser engine out of the part that preview downloads.
    const shipped = readEngineParts(cli);
    assert.equal(partOf(shipped, 'bin/.cache/dev-cli/web/bundled/index.js'), 'browser-engine');
    assert.equal(partOf(shipped, 'bin/.cache/dev-cli/web/bundled/index.js.map'), 'browser-engine-maps');
    assert.equal(partOf(shipped, 'bin/.cache/dev-cli/editor/bundled/index.js.map'), 'core');
});

test('parts are ordered with their dependencies first, and platforms without an entry build from source', t => {
    const { root } = fixture(t);
    const parts = readEngineParts(root);
    assert.deepEqual(resolvePartOrder(parts, ['android', 'tools']), ['core', 'source', 'android', 'tools']);
    assert.throws(() => resolvePartOrder(parts, ['ios']), /Unknown engine part: ios/);
    assert.deepEqual(platformParts(parts, 'android'), ['android']);
    assert.deepEqual(platformParts(parts, 'wechatgame'), ['source']);
});

test('invalid catalogs are rejected', t => {
    const root = temporary(t);
    const invalid = change => {
        const value = structuredClone(catalog);
        change(value);
        write(root, 'engine-parts.json', value);
        return () => readEngineParts(root);
    };
    assert.throws(invalid(value => { value.parts.source.paths.push('bin'); }), /bin belongs to both core and source/);
    assert.throws(invalid(value => { value.parts.source.paths = ['../outside']; }), /relative paths/);
    assert.throws(invalid(value => { value.parts.source.extensions = ['map']; }), /extensions must list file endings/);
    assert.throws(invalid(value => { value.parts.source.extensions = []; }), /extensions must list file endings/);
    assert.throws(invalid(value => {
        value.parts.source.extensions = ['.map'];
        value.parts.android.paths.push('cocos');
        value.parts.android.extensions = ['.d.ts', '.map'];
    }), /cocos belongs to both source and android/);
    assert.throws(invalid(value => { value.parts.source.deps = ['missing']; }), /unknown part/);
    assert.throws(invalid(value => { value.parts.core.deps = ['android']; }), /cycle/);
    assert.throws(invalid(value => { value.base = []; }), /base/);
    assert.throws(invalid(value => { value.platforms.ios = ['ios']; }), /platforms/);
});

test('non-mac publishers skip any parts and keep mac-published any in the index', async t => {
    const { root, engine, output } = fixture(t);
    const host = hostKey();
    await packEnginePartsImpl({ root, source: engine, output, publishAny: true, parts: ['core', 'tools'] });
    const indexFile = path.join(output, '4.0.0/index.json');
    const before = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
    assert.ok(before.parts.core.artifacts.any);
    assert.ok(before.parts.tools.artifacts[host]);

    const hostOnly = await packEnginePartsImpl({ root, source: engine, output, publishAny: false, parts: ['core', 'tools'] });
    assert.equal(hostOnly.parts.find(part => part.name === 'core').skipped, 'portable archives are published from darwin only');
    assert.ok(!hostOnly.parts.find(part => part.name === 'tools').skipped);
    const after = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
    assert.deepEqual(after.parts.core.artifacts.any, before.parts.core.artifacts.any);
    assert.ok(after.parts.tools.artifacts[host]);
});

test('standalone engine archives ignore file timestamps but still distinguish changed content', async t => {
    const { root, engine } = fixture(t);
    const core = async name => {
        const result = await packEngineParts({ root, source: engine, output: path.join(root, name), standalone: true, parts: ['core'] });
        const part = result.parts.find(part => part.name === 'core');
        const times = new Set();
        await tar.list({ file: path.join(result.output, result.engineVersion, part.file),
            onReadEntry: entry => times.add(entry.mtime.getTime()) });
        assert.equal(times.size, 1, 'source files and the generated manifest share one timestamp');
        return part.sha256;
    };
    const file = path.join(engine, 'cc.config.json');
    write(engine, 'cc.config.json', '{}');
    const original = await core('first');
    fs.utimesSync(file, 1000000000, 1000000000);
    assert.equal(await core('repacked'), original);
    write(engine, 'cc.config.json', '{"changed":true}');
    assert.notEqual(await core('changed'), original);
});

test('packing writes one archive per part with files, an index with sizes and hashes, and a registry index', async t => {
    const { root, engine, output } = fixture(t);
    const summary = await packEngineParts({ root, source: engine, output });
    const host = hostKey();
    assert.equal(summary.default, '4.0.0');
    assert.deepEqual(summary.parts.map(part => [part.name, part.artifact, part.skipped]), [
        ['core', 'any', undefined], ['source', 'any', undefined], ['tools', host, undefined], ['android', 'any', undefined], ['simulator', host, 'no files'],
    ]);
    const registry = JSON.parse(fs.readFileSync(path.join(output, 'index.json'), 'utf8'));
    assert.deepEqual(registry, { schemaVersion: 1, default: '4.0.0', engines: { '4.0.0': { revision: summary.revision, index: '4.0.0/index.json' } } });
    const index = JSON.parse(fs.readFileSync(path.join(output, '4.0.0/index.json'), 'utf8'));
    assert.deepEqual(Object.keys(index.parts), ['core', 'source', 'tools', 'android']);
    assert.deepEqual(index.parts.android.deps, ['source']);
    // Archives are named by content, so a repack never writes over one the index still lists.
    assert.match(index.parts.tools.artifacts[host].file, new RegExp(`^4\\.0\\.0/tools-${host}-[0-9a-f]{16}\\.tgz$`));
    assert.match(index.parts.core.artifacts.any.file, /^4\.0\.0\/core-[0-9a-f]{16}\.tgz$/);
    assert.deepEqual(fs.readdirSync(path.join(output, '4.0.0')).filter(name => name.endsWith('.tgz')).length, 4);

    const listed = {};
    for (const [name, part] of Object.entries(index.parts)) {
        const [artifact] = Object.values(part.artifacts);
        const archive = path.join(output, artifact.file);
        assert.equal(fs.statSync(archive).size, artifact.bytes);
        assert.equal(require('node:crypto').createHash('sha256').update(fs.readFileSync(archive)).digest('hex'), artifact.sha256);
        listed[name] = [];
        await tar.list({ file: archive, onReadEntry: entry => listed[name].push(entry.path.replace(/^\.\//, '')) });
        assert.equal(listed[name].length, artifact.files);
    }
    assert.deepEqual(listed.android.sort(), ['native/external/android/arm64/libcocos.a', 'templates/android/build.gradle']);
    assert.deepEqual(listed.source.sort(), ['cocos/2d/sprite.ts', 'templates/web-mobile/index.ejs']);
    assert.deepEqual(listed.tools.sort(), ['node_modules/dep/index.js', 'node_modules/dep/package.json']);
    assert.ok(listed.core.includes('cocos/core/platform/macro.ts') && listed.core.includes('bin/.cache/dev-cli/web/loader.js'));

    // The packed package.json cannot run source-only install scripts.
    const unpacked = temporary(t);
    await tar.extract({ file: path.join(output, index.parts.core.artifacts.any.file), cwd: unpacked });
    assert.equal(JSON.parse(fs.readFileSync(path.join(unpacked, 'package.json'), 'utf8')).scripts, undefined);
});

test('a file that no part claims stops packing', async t => {
    const { root, engine, output } = fixture(t);
    write(engine, 'native/external/ios/libcocos.a');
    await assert.rejects(packEngineParts({ root, source: engine, output }), /assigns no part to 1 engine files \(native\/external\)/);
    assert.equal(fs.existsSync(output), false);
});

test('the revision follows engine content, not the machine-specific parts, and a version directory holds one build', async t => {
    const { root, engine, output } = fixture(t);
    const first = await packEngineParts({ root, source: engine, output, parts: ['core'] });
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(output, '4.0.0/index.json'), 'utf8')).parts), ['core']);

    // Adding parts later, and changing only machine-specific files, keeps the revision and the archives already there.
    write(engine, 'node_modules/dep/index.js', 'rebuilt for this machine');
    write(engine, 'bin/simulator/main.js');
    write(engine, 'bin/simulator/simulator-artifact.json', { engineVersion: '4.0.0', platform: process.platform, arch: process.arch });
    const second = await packEngineParts({ root, source: engine, output, parts: ['tools', 'simulator'] });
    assert.equal(second.revision, first.revision);
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(output, '4.0.0/index.json'), 'utf8')).parts), ['core', 'tools', 'simulator']);

    write(engine, 'cocos/2d/sprite.ts', 'changed');
    await assert.rejects(packEngineParts({ root, source: engine, output, parts: ['source'] }), /already holds parts of another build of engine 4\.0\.0/);
    const other = await packEngineParts({ root, source: engine, output: path.join(root, 'other') });
    assert.notEqual(other.revision, first.revision);
    await assert.rejects(packEngineParts({ root, source: engine, output, parts: ['ios'] }), /Unknown engine part: ios/);
});

test('a second engine version joins the registry without becoming the default unless asked', async t => {
    const { root, engine, output } = fixture(t);
    await packEngineParts({ root, source: engine, output, parts: ['core'] });
    write(engine, 'package.json', { name: 'engine', version: '4.0.1', dependencies: { dep: '*' } });
    assert.equal((await packEngineParts({ root, source: engine, output, parts: ['core'] })).default, '4.0.0');
    assert.equal((await packEngineParts({ root, source: engine, output, parts: ['core'], makeDefault: true })).default, '4.0.1');
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(output, 'index.json'), 'utf8')).engines), ['4.0.0', '4.0.1']);
});

/** An engine directory as the installer leaves it. */
function managed(directory, version, parts, revision = 'sha256:one') {
    write(directory, 'package.json', { version });
    write(directory, '.engine-parts/engine.json', { schemaVersion: 1, engineVersion: version, revision, registry: 'https://example.invalid/engines' });
    for (const name of parts) write(directory, `.engine-parts/parts/${name}.json`, { name });
}

test('only directories assembled from parts report missing parts', t => {
    const { root, engine } = fixture(t);
    const parts = readEngineParts(root);
    assert.equal(readManagedEngine(engine), undefined);
    assert.deepEqual(missingParts(parts, engine, ['android']), []);
    const directory = path.join(root, 'assembled');
    managed(directory, '4.0.0', ['core']);
    assert.deepEqual(missingParts(parts, directory, ['android', 'core']), ['source', 'android']);
    assert.deepEqual(missingParts(parts, directory, ['core']), []);
    write(directory, '.engine-parts/engine.json', { schemaVersion: 2 });
    assert.throws(() => missingParts(parts, directory, ['core']), /Invalid engine state/);
});

test('a part of this machine counts as installed only when its marker names the artifact of this machine', t => {
    const { root } = fixture(t);
    const parts = readEngineParts(root);
    const directory = path.join(root, 'assembled');
    managed(directory, '4.0.0', ['core', 'source']);
    write(directory, '.engine-parts/parts/tools.json', { name: 'tools', artifact: hostKey() });
    assert.equal(partIsInstalled(parts, directory, 'tools'), true);
    assert.deepEqual(missingParts(parts, directory, ['tools']), []);
    // Node switched between Rosetta and native, or the directory came from another machine.
    write(directory, '.engine-parts/parts/tools.json', { name: 'tools', artifact: 'darwin-x64-other' });
    assert.equal(partIsInstalled(parts, directory, 'tools'), false);
    assert.deepEqual(missingParts(parts, directory, ['tools']), ['tools']);
    // Parts without machine-specific files have one artifact for everybody.
    write(directory, '.engine-parts/parts/source.json', { name: 'source', artifact: 'any' });
    assert.equal(partIsInstalled(parts, directory, 'source'), true);
    assert.equal(artifactKey(parts, 'source'), 'any');
});

test('a CLI without a bundled engine uses the downloaded engine: the pinned version, else the newest supported one', t => {
    const { root } = fixture(t);
    const store = path.join(root, 'store');
    const env = { COCOS_ENGINE_STORE: store };
    assert.equal(engineStoreRoot(env), store);
    assert.equal(findManagedEngine(root, { env }), undefined);
    managed(path.join(store, '4.0.0'), '4.0.0', ['core']);
    managed(path.join(store, '4.0.1'), '4.0.1', ['core']);
    managed(path.join(store, '4.0.2'), '4.0.2', []);            // base part never finished installing
    managed(path.join(store, '9.0.0'), '9.0.0', ['core']);      // not supported by this CLI
    write(store, 'notes/readme.txt');
    assert.equal(findManagedEngine(root, { env }), path.join(store, '4.0.1'));
    assert.equal(findManagedEngine(root, { env, version: '4.0.0' }), path.join(store, '4.0.0'));
    assert.equal(findManagedEngine(root, { env, version: '4.0.2' }), undefined);
    assert.equal(findManagedEngine(root, { env, version: '9.0.0' }), path.join(store, '9.0.0'));

    const previous = process.env.COCOS_ENGINE_STORE;
    process.env.COCOS_ENGINE_STORE = store;
    t.after(() => { if (previous === undefined) delete process.env.COCOS_ENGINE_STORE; else process.env.COCOS_ENGINE_STORE = previous; });
    assert.equal(resolveRuntimeEnginePath(root), path.join(store, '4.0.1'));
    // Source management commands (fetch:engine, install:engine, ...) keep targeting the repo.json destination.
    assert.equal(resolveEnginePath(root), path.join(root, 'packages', 'engine'));
    const selection = resolveEngineSelection(root, { projectConfig: { type: 'official', version: '4.0.0' } });
    assert.deepEqual(selection, { path: fs.realpathSync(path.join(store, '4.0.0')), version: '4.0.0', revision: 'sha256:one', source: 'project' });
    // Project settings only pin type/version; revision remains an SDK identity field.
    assert.deepEqual(
        resolveEngineSelection(root, { projectConfig: { type: 'official', version: '4.0.0', revision: 'sha256:two' } }),
        { path: fs.realpathSync(path.join(store, '4.0.0')), version: '4.0.0', revision: 'sha256:one', source: 'project' },
    );

    // A bundled engine always wins over downloaded ones.
    write(root, 'packages/engine/package.json', { version: '4.0.0' });
    assert.equal(resolveEnginePath(root), path.join(root, 'packages', 'engine'));
    assert.equal(resolveRuntimeEnginePath(root), path.join(root, 'packages', 'engine'));
});

test('downloaded parts of another engine version than package.json are refused', t => {
    const { root } = fixture(t);
    const directory = path.join(root, 'assembled');
    managed(directory, '4.0.0', ['core']);
    write(directory, 'package.json', { version: '4.0.1' });
    assert.throws(() => resolveEngineSelection(root, { explicitPath: directory }), /belong to a different engine version/);
});

test('the registry comes from the environment, then config.local.json relative to the CLI', t => {
    const root = temporary(t);
    assert.equal(engineRegistry(root, {}), undefined);
    // A directory registry is absolute wherever it is written down, so engine.json can keep it.
    assert.equal(engineRegistry(root, { COCOS_ENGINE_REGISTRY: './registry' }), path.resolve('registry'));
    assert.equal(normalizeRegistry('file:///srv/engines'), 'file:///srv/engines');
    assert.equal(normalizeRegistry('https://cdn.example.com/engines'), 'https://cdn.example.com/engines');
    assert.equal(normalizeRegistry('engines', root), path.join(root, 'engines'));
    write(root, 'config.local.json', { engineRegistry: 'engines' });
    assert.equal(engineRegistry(root, {}), path.join(root, 'engines'));
    write(root, 'config.local.json', { engineRegistry: 'https://cdn.example.com/engines' });
    assert.equal(engineRegistry(root, {}), 'https://cdn.example.com/engines');
    assert.equal(engineRegistry(root, { COCOS_ENGINE_REGISTRY: '/mirror' }), path.resolve('/mirror'));
    write(root, 'config.local.json', { engineRegistry: '' });
    assert.throws(() => engineRegistry(root, {}), /engineRegistry .* must be a URL or a directory/);
});

test('the revision changes when a file moves to another part', async t => {
    const { root, engine, output } = fixture(t);
    const before = await packEngineParts({ root, source: engine, output, parts: ['core'] });
    // Same files, same content; only the part that owns templates/web-mobile differs.
    const moved = structuredClone(catalog);
    moved.parts.core.paths.push('templates/web-mobile');
    moved.parts.source.paths = ['cocos', 'templates'];
    write(root, 'engine-parts.json', moved);
    const after = await packEngineParts({ root, source: engine, output: path.join(root, 'moved'), parts: ['core'] });
    assert.notEqual(after.revision, before.revision);
    // The registry of the first catalog refuses parts cut with the second.
    await assert.rejects(packEngineParts({ root, source: engine, output, parts: ['source'] }), /engine-parts\.json here cuts the engine differently/);
});

test('bundles with the build machine in sourceMappingURL pack to the same revision from any directory', async t => {
    const revisions = [];
    let archived;
    for (const directory of ['/builds/one', 'C:\\builds\\two']) {
        const { root, engine, output } = fixture(t);
        const bundle = 'bin/.cache/dev-cli/web/bundled/index.js';
        const url = directory.startsWith('/') ? `file://${directory}/bundled/index.js.map` : 'file:///C:/builds/two/bundled/index.js.map';
        const mapFile = directory.startsWith('/') ? `${directory}/bundled/index.js` : 'C:\\builds\\two\\bundled\\index.js';
        write(engine, bundle, `export const a = 1;\n//# sourceMappingURL=${url}\n`);
        // QuickCompiler writes the absolute bundle path into the map's `file` field too.
        write(engine, `${bundle}.map`, JSON.stringify({ version: 3, file: mapFile, sources: [], mappings: '' }));
        // A URL naming some other file, and a relative one, are left alone.
        write(engine, 'bin/.cache/dev-cli/web/bundled/other.js', '//# sourceMappingURL=file:///builds/elsewhere/not-other.js.map\n');
        write(engine, 'bin/.cache/dev-cli/web/bundled/relative.js', '//# sourceMappingURL=relative.js.map\n');
        const summary = await packEngineParts({ root, source: engine, output, parts: ['core'] });
        revisions.push(summary.revision);
        archived ??= { output, summary };
    }
    assert.equal(revisions[0], revisions[1]);

    const index = JSON.parse(fs.readFileSync(path.join(archived.output, '4.0.0/index.json'), 'utf8'));
    const unpacked = temporary(t);
    await tar.extract({ file: path.join(archived.output, index.parts.core.artifacts.any.file), cwd: unpacked });
    const read = file => fs.readFileSync(path.join(unpacked, 'bin/.cache/dev-cli/web/bundled', file), 'utf8');
    assert.equal(read('index.js'), 'export const a = 1;\n//# sourceMappingURL=index.js.map\n');
    assert.equal(JSON.parse(read('index.js.map')).file, 'index.js');
    assert.equal(read('other.js'), '//# sourceMappingURL=file:///builds/elsewhere/not-other.js.map\n');
    assert.equal(read('relative.js'), '//# sourceMappingURL=relative.js.map\n');
});

test('files sharing an inode are packed as separate plain files', async t => {
    const { root, engine, output } = fixture(t);
    fs.linkSync(path.join(engine, 'cocos/2d/sprite.ts'), path.join(engine, 'cocos/2d/sprite-copy.ts'));
    fs.linkSync(path.join(engine, 'node_modules/dep/index.js'), path.join(engine, 'cocos/2d/from-node-modules.ts'));
    await packEngineParts({ root, source: engine, output, parts: ['core', 'source'] });
    const index = JSON.parse(fs.readFileSync(path.join(output, '4.0.0/index.json'), 'utf8'));
    const types = [];
    await tar.list({ file: path.join(output, index.parts.source.artifacts.any.file), onReadEntry: entry => types.push([entry.path.replace(/^\.\//, ''), entry.type, entry.size]) });
    assert.deepEqual(types.sort(), [
        ['cocos/2d/from-node-modules.ts', 'File', 'node_modules/dep/index.js'.length],
        ['cocos/2d/sprite-copy.ts', 'File', 'cocos/2d/sprite.ts'.length],
        ['cocos/2d/sprite.ts', 'File', 'cocos/2d/sprite.ts'.length],
        ['templates/web-mobile/index.ejs', 'File', 'templates/web-mobile/index.ejs'.length],
    ]);
});

test('the dependencies the simulator is compiled with travel in the machine-specific tools part', async t => {
    const { root, engine, output } = fixture(t);
    write(engine, 'package.json', { name: 'engine', version: '4.0.0', dependencies: { dep: '*' }, devDependencies: { gulp: '^4.0.2', unrelated: '*' } });
    write(engine, 'node_modules/gulp/package.json', { name: 'gulp', version: '4.0.2' });
    write(engine, 'node_modules/gulp/index.js');
    write(engine, 'node_modules/unrelated/package.json', { name: 'unrelated', version: '1.0.0' });
    const summary = await packEngineParts({ root, source: engine, output, parts: ['core', 'tools'] });
    assert.deepEqual(summary.dependencyWarnings, []);
    const index = JSON.parse(fs.readFileSync(path.join(output, '4.0.0/index.json'), 'utf8'));
    const listed = [];
    await tar.list({ file: path.join(output, index.parts.tools.artifacts[hostKey()].file), onReadEntry: entry => listed.push(entry.path.replace(/^\.\//, '')) });
    assert.ok(listed.includes('node_modules/gulp/index.js'));
    assert.ok(!listed.some(file => file.startsWith('node_modules/unrelated/')));

    // node_modules carries no marker of the build it belongs to. Dependencies that do not fit what the engine asks for are reported.
    write(engine, 'package.json', { name: 'engine', version: '4.0.0', dependencies: { dep: '^2.0.0' } });
    assert.deepEqual((await packEngineParts({ root, source: engine, output, dryRun: true })).dependencyWarnings, ['engine requires dep@^2.0.0; installed 1.0.0']);
});

test('publishers working on the same registry at the same time keep each other\'s parts in the indexes', async t => {
    const { root, engine, output } = fixture(t);
    // A version starts with its base part; everything after that may arrive in any order and at the same time.
    await packEngineParts({ root, source: engine, output, parts: ['core'] });
    await Promise.all([
        packEngineParts({ root, source: engine, output, parts: ['core'] }),
        packEngineParts({ root, source: engine, output, parts: ['source'] }),
        packEngineParts({ root, source: engine, output, parts: ['tools'] }),
        packEngineParts({ root, source: engine, output, parts: ['android'], makeDefault: true }),
    ]);
    const index = JSON.parse(fs.readFileSync(path.join(output, '4.0.0/index.json'), 'utf8'));
    assert.deepEqual(Object.keys(index.parts).sort(), ['android', 'core', 'source', 'tools']);
    for (const part of Object.values(index.parts)) for (const artifact of Object.values(part.artifacts)) assert.ok(fs.existsSync(path.join(output, artifact.file)));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(output, 'index.json'), 'utf8')).engines['4.0.0'].index, '4.0.0/index.json');
    assert.deepEqual(fs.readdirSync(output).sort(), ['4.0.0', 'index.json'], 'no lock, and nothing a lock was made from, is left behind');
    assert.deepEqual(fs.readdirSync(path.join(output, '4.0.0')).filter(name => name.endsWith('.tmp')), []);
});

test('repacking a part writes a new archive and replaces the index in one step; a failed pack leaves the index as it was', async t => {
    const { root, engine, output } = fixture(t);
    await packEngineParts({ root, source: engine, output, parts: ['core', 'tools'] });
    const indexFile = path.join(output, '4.0.0/index.json');
    const published = JSON.parse(fs.readFileSync(indexFile, 'utf8')).parts.tools.artifacts[hostKey()];
    const sha256 = file => require('node:crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex');

    // Only machine-specific files change, so the revision stays and the same part is published again.
    write(engine, 'node_modules/dep/index.js', 'rebuilt for this machine');
    let during;
    await packEngineParts({
        root, source: engine, output, parts: ['tools'],
        onProgress: () => { during = { index: fs.readFileSync(indexFile, 'utf8'), archive: sha256(path.join(output, published.file)) }; },
    });
    assert.equal(during.archive, published.sha256, 'the listed archive is whole until the new one replaces it');
    assert.equal(JSON.parse(during.index).parts.tools.artifacts[hostKey()].file, published.file);
    const replaced = JSON.parse(fs.readFileSync(indexFile, 'utf8')).parts.tools.artifacts[hostKey()];
    assert.notEqual(replaced.file, published.file);
    assert.equal(sha256(path.join(output, replaced.file)), replaced.sha256);
    // Superseded archives stay on disk so in-flight downloads and concurrent publishes remain valid.
    assert.equal(fs.existsSync(path.join(output, published.file)), true);
    assert.equal(sha256(path.join(output, published.file)), published.sha256);

    // An archive that cannot be written leaves the index, and the archive it lists, untouched.
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
        const file = path.join(engine, 'node_modules/dep/index.js');
        fs.chmodSync(file, 0);
        const before = fs.readFileSync(indexFile, 'utf8');
        await assert.rejects(packEngineParts({ root, source: engine, output, parts: ['tools'] }));
        fs.chmodSync(file, 0o644);
        assert.equal(fs.readFileSync(indexFile, 'utf8'), before);
        assert.equal(sha256(path.join(output, replaced.file)), replaced.sha256);
        assert.deepEqual(fs.readdirSync(path.join(output, '4.0.0')).filter(name => name.endsWith('.tmp') || name.endsWith('.tar')), []);
    }
});

test('a version starts with its base parts: a run that would leave it without them writes nothing', async t => {
    const { root, engine, output } = fixture(t);
    // The machine that adds only its own parts came first.
    await assert.rejects(packEnginePartsImpl({ root, source: engine, output, publishAny: false, parts: ['core', 'tools'], makeDefault: true }),
        /Engine 4\.0\.0 in .* has no core yet, and an engine cannot be installed without it\. Portable parts are published from darwin: publish there first/);
    // So did a portable part that is not the base.
    await assert.rejects(packEngineParts({ root, source: engine, output, parts: ['source'] }), /has no core yet.*Publish it first, or in the same run\./);
    assert.equal(fs.existsSync(output), false);

    // Asked for last, the base part is still published first.
    const order = [];
    await packEngineParts({ root, source: engine, output, parts: ['tools', 'source', 'core'], onProgress: part => order.push(part.name) });
    assert.deepEqual(order, ['core', 'tools', 'source']);

    // A version directory without its base part is never listed, whoever wrote it.
    write(engine, 'package.json', { name: 'engine', version: '4.0.1', dependencies: { dep: '*' } });
    write(output, '4.0.1/index.json', { schemaVersion: 1, engineVersion: '4.0.1', revision: 'sha256:interrupted', parts: {} });
    await assert.rejects(packEnginePartsImpl({ root, source: engine, output, publishAny: false, parts: ['tools'], makeDefault: true }), /Engine 4\.0\.1 in .* has no core yet/);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(output, 'index.json'), 'utf8')), { schemaVersion: 1, default: '4.0.0', engines: { '4.0.0': JSON.parse(fs.readFileSync(path.join(output, 'index.json'), 'utf8')).engines['4.0.0'] } });
    assert.deepEqual(fs.readdirSync(path.join(output, '4.0.1')), ['index.json']);
});

const git = (cwd, ...args) => require('node:child_process').execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim();

/** The fixture engine as a clean git checkout with line endings as committed; node_modules is not tracked, as in the engine repository. */
function checkout(t) {
    const made = fixture(t);
    write(made.engine, 'cocos/core/platform/macro.ts', 'export const first = 1;\nexport const second = 2;\n');
    git(made.engine, 'init', '-q');
    git(made.engine, 'config', 'core.autocrlf', 'false');
    write(made.engine, '.git/info/exclude', 'node_modules/\n');
    git(made.engine, 'add', '-A');
    git(made.engine, 'commit', '-q', '-m', 'engine');
    return { ...made, commit: git(made.engine, 'rev-parse', 'HEAD') };
}

test('a machine adding its own parts publishes under the revision in the index when its engine is at the same commit, whatever its line endings', async t => {
    const { root, engine, output, commit } = checkout(t);
    const portable = await packEnginePartsImpl({ root, source: engine, output, publishAny: true, parts: ['core', 'source'] });
    const indexFile = path.join(output, '4.0.0/index.json');
    assert.equal(JSON.parse(fs.readFileSync(indexFile, 'utf8')).builtFrom.engineCommit, commit);

    // The same commit checked out the way Git for Windows does by default: text files get CRLF, and git still calls the checkout clean.
    git(engine, 'config', 'core.autocrlf', 'true');
    git(engine, 'rm', '-r', '-q', '--cached', '.');
    git(engine, 'reset', '-q', '--hard');
    assert.match(fs.readFileSync(path.join(engine, 'cocos/core/platform/macro.ts'), 'utf8'), /first = 1;\r\n/);
    assert.equal(git(engine, 'status', '--porcelain'), '');

    const host = await packEnginePartsImpl({ root, source: engine, output, publishAny: false, parts: ['core', 'tools'] });
    assert.equal(host.revision, portable.revision);
    const index = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
    assert.equal(index.revision, portable.revision);
    assert.ok(index.parts.tools.artifacts[hostKey()]);
    // What counts is what the run publishes, not the machine it runs on: a second Mac, which may publish portable parts,
    // is matched by commit as well when it adds only its own.
    const mac = await packEnginePartsImpl({ root, source: engine, output, publishAny: true, parts: ['tools'] });
    assert.equal(mac.revision, portable.revision);
    // The files themselves are not the ones that were published: a run that publishes portable parts is still held to them.
    await assert.rejects(packEnginePartsImpl({ root, source: engine, output, publishAny: true, parts: ['source'] }), /already holds parts of another build of engine 4\.0\.0/);
    await assert.rejects(packEnginePartsImpl({ root, source: engine, output, publishAny: true, parts: ['tools', 'source'] }), /already holds parts of another build of engine 4\.0\.0/);
});

test('a machine adding its own parts is refused when its engine is not the one the portable parts were built from', async t => {
    const { root, engine, output, commit } = checkout(t);
    await packEnginePartsImpl({ root, source: engine, output, publishAny: true, parts: ['core'] });
    const indexFile = path.join(output, '4.0.0/index.json');
    const before = fs.readFileSync(indexFile, 'utf8');
    const add = () => packEnginePartsImpl({ root, source: engine, output, publishAny: false, parts: ['tools'] });
    const untouched = () => {
        assert.equal(fs.readFileSync(indexFile, 'utf8'), before);
        assert.deepEqual(fs.readdirSync(path.join(output, '4.0.0')).filter(name => name.startsWith('tools')), []);
    };

    // Local changes: the commit no longer says what was built, so the files decide, and they differ.
    write(engine, 'cocos/core/platform/macro.ts', 'export const first = 3;\n');
    await assert.rejects(add(), new RegExp(`already holds parts of another build of engine 4\\.0\\.0 .*published from engine commit ${commit}; the engine in .* has local changes or is not a git checkout`));
    untouched();
    git(engine, 'checkout', '-q', '--', '.');

    // Another commit, even one that changes no portable file.
    git(engine, 'commit', '-q', '--allow-empty', '-m', 'later');
    await assert.rejects(add(), new RegExp(`built from commit ${commit}; the engine in .* is at ${git(engine, 'rev-parse', 'HEAD')}`));
    untouched();
    git(engine, 'reset', '-q', '--hard', commit);

    // Another engine-parts.json: this machine would cut its parts differently.
    const other = structuredClone(catalog);
    other.parts.tools.paths.push('bin/simulator-tools');
    write(root, 'engine-parts.json', other);
    await assert.rejects(add(), /engine-parts\.json here cuts the engine differently/);
    untouched();
    write(root, 'engine-parts.json', catalog);

    await add();
    assert.ok(JSON.parse(fs.readFileSync(indexFile, 'utf8')).parts.tools.artifacts[hostKey()]);
});

test('a publisher of portable parts adding to a version is held to the cut and the commit the version records, like everybody else', async t => {
    const { root, engine, output, commit } = checkout(t);
    const portable = parts => packEnginePartsImpl({ root, source: engine, output, publishAny: true, parts });
    const host = () => packEnginePartsImpl({ root, source: engine, output, publishAny: false, parts: ['tools'] });
    await portable(['core', 'source']);
    const indexFile = path.join(output, '4.0.0/index.json');
    const before = fs.readFileSync(indexFile, 'utf8');
    const archives = fs.readdirSync(path.join(output, '4.0.0')).sort();
    const untouched = () => {
        assert.equal(fs.readFileSync(indexFile, 'utf8'), before);
        assert.deepEqual(fs.readdirSync(path.join(output, '4.0.0')).sort(), archives);
    };

    // What a part needs changed; no file did, so the revision made of the files is the same.
    const changed = structuredClone(catalog);
    changed.parts.tools.deps = ['core', 'source'];
    write(root, 'engine-parts.json', changed);
    await assert.rejects(portable(['core', 'source']), /engine-parts\.json here cuts the engine differently .* remove .* to publish the version again/);
    await assert.rejects(host(), /engine-parts\.json here cuts the engine differently/);
    untouched();

    // Another commit that changes no portable file.
    write(root, 'engine-parts.json', catalog);
    git(engine, 'commit', '-q', '--allow-empty', '-m', 'later');
    const later = git(engine, 'rev-parse', 'HEAD');
    await assert.rejects(portable(['source']), new RegExp(`built from commit ${commit}; the engine in .* is at ${later}`));
    untouched();

    // The version published again from the start records the new cut and commit, and machines using them can add to it.
    write(root, 'engine-parts.json', changed);
    fs.rmSync(path.join(output, '4.0.0'), { recursive: true });
    await portable(['core', 'source']);
    await host();
    const index = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
    assert.equal(index.builtFrom.engineCommit, later);
    assert.notEqual(index.builtFrom.catalog, JSON.parse(before).builtFrom.catalog);
    assert.deepEqual(index.parts.tools.deps, ['core', 'source']);
    assert.ok(index.parts.tools.artifacts[hostKey()]);

    // The version replaced by another publisher while this run was packing: what the index records is checked again under the lock.
    await assert.rejects(packEnginePartsImpl({ root, source: engine, output, publishAny: true, parts: ['source'], onProgress: () => {
        write(output, '4.0.0/index.json', { ...index, builtFrom: { ...index.builtFrom, catalog: 'sha256:another' } });
    } }), /already holds parts of another build of engine 4\.0\.0/);
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(indexFile, 'utf8')).parts), ['core', 'source', 'tools']);
});

test('simulator output is published only with the marker of a finished build for this engine version and machine, from the commit of the version when it records one', async t => {
    const { root, engine, output, commit } = checkout(t);
    // As in the engine repository, git ignores simulator output: it stays in place when another commit is checked out, and the checkout is still clean.
    fs.appendFileSync(path.join(engine, '.git/info/exclude'), 'bin/simulator/\n');
    const marker = { formatVersion: 1, kind: 'runtime', engineVersion: '4.0.0', commitId: commit, platform: process.platform, arch: process.arch };
    const stamp = value => value === undefined ? fs.rmSync(path.join(engine, 'bin/simulator/simulator-artifact.json'), { force: true }) : write(engine, 'bin/simulator/simulator-artifact.json', value);
    write(engine, 'bin/simulator/main.js');
    const earlier = 'a'.repeat(40);
    const stale = [
        [{ ...marker, commitId: earlier }, new RegExp(`was built from engine commit ${earlier}, according to bin/simulator/simulator-artifact\\.json; engine 4\\.0\\.0 is published from commit ${commit}`)],
        [{ ...marker, commitId: undefined }, new RegExp(`was built from an engine with local changes, .* is published from commit ${commit}`)],
        [undefined, /has no bin\/simulator\/simulator-artifact\.json, which a finished simulator build leaves there/],
        [{ ...marker, engineVersion: '3.9.9' }, /is not a build of engine 4\.0\.0 for .*records engine 3\.9\.9/],
        [{ ...marker, arch: 'other' }, new RegExp(`is not a build of engine 4\\.0\\.0 for ${hostKey()}: .* for ${process.platform}-other`)],
    ];

    // The first publisher of a version: nothing is written.
    stamp(stale[0][0]);
    assert.equal(git(engine, 'status', '--porcelain'), '');
    await assert.rejects(packEnginePartsImpl({ root, source: engine, output, publishAny: true }), stale[0][1]);
    assert.equal(fs.existsSync(output), false);

    // A machine adding its simulator to a version published from this commit.
    await packEnginePartsImpl({ root, source: engine, output, publishAny: true, parts: ['core', 'source'] });
    const indexFile = path.join(output, '4.0.0/index.json');
    const before = fs.readFileSync(indexFile, 'utf8');
    const add = () => packEnginePartsImpl({ root, source: engine, output, publishAny: false, parts: ['tools', 'simulator'] });
    for (const [value, refusal] of stale) {
        stamp(value);
        await assert.rejects(add(), refusal);
        assert.equal(fs.readFileSync(indexFile, 'utf8'), before);
        assert.deepEqual(fs.readdirSync(path.join(output, '4.0.0')).filter(name => /^(tools|simulator)/.test(name)), []);
    }
    // Parts without simulator output are not held up by it.
    await packEnginePartsImpl({ root, source: engine, output, publishAny: false, parts: ['tools'] });

    stamp(marker);
    await add();
    assert.ok(JSON.parse(fs.readFileSync(indexFile, 'utf8')).parts.simulator.artifacts[hostKey()]);

    // Without a commit on either side there is none to compare; what the marker says about the engine version still has to fit.
    const plain = fixture(t);
    write(plain.engine, 'bin/simulator/main.js');
    write(plain.engine, 'bin/simulator/simulator-artifact.json', { ...marker, commitId: undefined, engineVersion: '3.9.9' });
    await assert.rejects(packEnginePartsImpl({ ...plain, source: plain.engine, publishAny: true }), /is not a build of engine 4\.0\.0/);
    assert.equal(fs.existsSync(plain.output), false);
    // Nor is there a build to speak of without a marker: a rebuild that was interrupted has removed it.
    fs.rmSync(path.join(plain.engine, 'bin/simulator/simulator-artifact.json'));
    await assert.rejects(packEnginePartsImpl({ ...plain, source: plain.engine, publishAny: true }), /has no bin\/simulator\/simulator-artifact\.json/);
    // What only the runtime's other directory holds is simulator output too.
    fs.rmSync(path.join(plain.engine, 'bin/simulator'), { recursive: true });
    write(plain.engine, 'bin/native-preview/base.js');
    await assert.rejects(packEnginePartsImpl({ ...plain, source: plain.engine, publishAny: true }), /has no bin\/simulator\/simulator-artifact\.json/);
    write(plain.engine, 'bin/simulator/main.js');
    write(plain.engine, 'bin/simulator/simulator-artifact.json', { ...marker, commitId: undefined });

    // The compiled simulator is built under native/simulator and assembled in Release, where its marker is.
    // What the build left next to Release is published with it, so it is covered by the same marker.
    write(plain.engine, 'native/simulator/win64/build/CMakeCache.txt');
    await assert.rejects(packEnginePartsImpl({ ...plain, source: plain.engine, publishAny: true }), /has no native\/simulator\/Release\/simulator-artifact\.json/);
    assert.equal(fs.existsSync(plain.output), false);
    write(plain.engine, 'native/simulator/Release/simulator-artifact.json', { ...marker, kind: 'native', commitId: undefined });
    const published = await packEnginePartsImpl({ ...plain, source: plain.engine, publishAny: true });
    assert.equal(published.parts.find(part => part.name === 'simulator').files, 5);
});

test('an archive is listed only while it is there: a version directory removed and published again during a run does not get the archive that went with it', async t => {
    const { root, engine, output } = fixture(t);
    await packEngineParts({ root, source: engine, output, parts: ['core'] });
    const directory = path.join(output, '4.0.0');
    const indexFile = path.join(directory, 'index.json');
    const republished = fs.readdirSync(directory).map(name => [name, fs.readFileSync(path.join(directory, name))]);
    // Archives are written outside the lock. Right after this run has put its archive in place, the version is removed
    // and the same build is published again from the start, which the check of revision and build under the lock accepts.
    const fsp = require('node:fs/promises');
    const rename = fsp.rename;
    t.mock.method(fsp, 'rename', async (from, to) => {
        await rename(from, to);
        if (!/tools-.*\.tgz$/.test(to)) return;
        fs.rmSync(directory, { recursive: true });
        fs.mkdirSync(directory);
        for (const [name, content] of republished) fs.writeFileSync(path.join(directory, name), content);
    });
    await assert.rejects(packEnginePartsImpl({ root, source: engine, output, publishAny: false, parts: ['tools'] }), /4\.0\.0 was removed while this run was publishing tools, and the archive went with it\. Run again\./);
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(indexFile, 'utf8')).parts), ['core']);
    t.mock.restoreAll();
    await packEnginePartsImpl({ root, source: engine, output, publishAny: false, parts: ['tools'] });
    const index = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
    assert.ok(fs.existsSync(path.join(output, index.parts.tools.artifacts[hostKey()].file)));
});

test('without a commit on both sides the files are compared, and a snapshot is identified by its engine-sdk.json', async t => {
    const { root, engine, output } = fixture(t);
    await packEnginePartsImpl({ root, source: engine, output, publishAny: true, parts: ['core'] });
    const indexFile = path.join(output, '4.0.0/index.json');
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(indexFile, 'utf8')).builtFrom), ['catalog']);
    await packEnginePartsImpl({ root, source: engine, output, publishAny: false, parts: ['tools'] });
    write(engine, 'cocos/core/platform/macro.ts', 'changed');
    await assert.rejects(packEnginePartsImpl({ root, source: engine, output, publishAny: false, parts: ['tools'] }), /already holds parts of another build of engine 4\.0\.0 .*It records no engine commit/);

    // An Engine SDK snapshot carries the commit it was built from; one built from a modified engine does not count.
    const snapshot = fixture(t);
    const commitId = 'a'.repeat(40);
    write(snapshot.engine, 'engine-sdk.json', { commitId });
    await packEnginePartsImpl({ ...snapshot, source: snapshot.engine, publishAny: true, parts: ['core'] });
    assert.equal(JSON.parse(fs.readFileSync(path.join(snapshot.output, '4.0.0/index.json'), 'utf8')).builtFrom.engineCommit, commitId);
    write(snapshot.engine, 'engine-sdk.json', { commitId: 'b'.repeat(40) });
    await assert.rejects(packEnginePartsImpl({ ...snapshot, source: snapshot.engine, publishAny: false, parts: ['tools'] }), new RegExp(`built from commit ${commitId}`));
    // Built from a modified engine, the commit is not trusted and the files decide: the same files are accepted, others are not.
    write(snapshot.engine, 'engine-sdk.json', { commitId: 'b'.repeat(40), sourceDirty: true });
    await packEnginePartsImpl({ ...snapshot, source: snapshot.engine, publishAny: false, parts: ['tools'] });
    write(snapshot.engine, 'cocos/core/platform/macro.ts', 'changed');
    await assert.rejects(packEnginePartsImpl({ ...snapshot, source: snapshot.engine, publishAny: false, parts: ['tools'] }), /has local changes or is not a git checkout/);
});

test('a registry lock held from another machine is not taken over; the error names the file to delete once that publisher is known to be gone', async t => {
    const { root, engine, output } = fixture(t);
    await packEngineParts({ root, source: engine, output, parts: ['core'] });
    const indexFile = path.join(output, '4.0.0/index.json');
    const before = fs.readFileSync(indexFile, 'utf8');
    // A pid that is not running here says nothing about a process on another machine.
    const owner = path.join(output, '.publish.lock', 'retired.json');
    write(output, '.publish.lock/retired.json', { pid: 2 ** 22 + 1, host: 'retired-build-host', since: Date.now(), token: 'retired' });

    await assert.rejects(packEngineParts({ root, source: engine, output, parts: ['source'], lockTimeoutMs: 300 }), error => {
        assert.match(error.message, /^Timed out waiting for another publisher \(pid \d+ on retired-build-host\) to update the registry index in /);
        assert.ok(error.message.endsWith(`It was started on retired-build-host, which cannot be checked from this machine. If it is no longer running, delete ${owner} and try again.`), error.message);
        return true;
    });
    assert.equal(fs.readFileSync(indexFile, 'utf8'), before);
    assert.ok(fs.existsSync(owner));

    fs.rmSync(owner);
    await packEngineParts({ root, source: engine, output, parts: ['source'] });
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(indexFile, 'utf8')).parts), ['core', 'source']);
    assert.deepEqual(fs.readdirSync(output).sort(), ['4.0.0', 'index.json']);
});
