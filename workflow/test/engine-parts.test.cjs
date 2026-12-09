/* eslint-disable @typescript-eslint/no-require-imports */
/* global require, process, __dirname, structuredClone */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tar = require('tar');
const { REQUIRED, ENGINE_ROOTS } = require('../pack-sdk');
const { packEngineParts } = require('../pack-engine-parts');
const { resolveEngineSelection, resolveEnginePath } = require('../engine-path');
const {
    readEngineParts, partOf, resolvePartOrder, platformParts, hostKey, missingParts, readManagedEngine,
    findManagedEngine, engineRegistry, engineStoreRoot,
} = require('../engine-parts');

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

const catalog = {
    schemaVersion: 1, base: ['core'],
    parts: {
        core: { deps: [], paths: ['package.json', 'cc.config.json', 'bin', 'editor', 'cocos/core/platform/macro.ts'] },
        source: { deps: ['core'], paths: ['cocos', 'templates'] },
        tools: { deps: ['core'], host: true, paths: ['node_modules'] },
        android: { deps: ['source'], paths: ['native/external/android', 'templates/android'] },
        simulator: { deps: ['core'], host: true, paths: ['bin/simulator'] },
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

test('the repository catalog is valid and names a part for every built-in build platform', () => {
    const parts = readEngineParts(cli);
    const packs = JSON.parse(fs.readFileSync(path.join(cli, 'src/core/packs/packs.json'), 'utf8')).packs;
    const platforms = Object.keys(packs).filter(name => /^builder-/.test(name) && !/-common$/.test(name)).map(name => name.slice('builder-'.length));
    assert.ok(platforms.includes('android') && platforms.includes('web-mobile'));
    for (const platform of platforms) assert.ok(Object.hasOwn(parts.platforms, platform), `engine-parts.json has no platform ${platform}`);
    for (const pack of Object.values(packs)) for (const name of pack.engine ?? []) assert.ok(Object.hasOwn(parts.parts, name), name);
    // Every part reaches the base parts, so installing any part yields a usable engine.
    for (const name of Object.keys(parts.parts)) assert.ok(parts.base.every(base => resolvePartOrder(parts, [name]).includes(base)), name);
    // Packing walks ENGINE_ROOTS, so a root that no part path touches fails every pack.
    const paths = Object.values(parts.parts).flatMap(part => part.paths);
    const within = (parent, child) => child === parent || child.startsWith(`${parent}/`);
    for (const root of ENGINE_ROOTS) assert.ok(paths.some(claimed => within(claimed, root) || within(root, claimed)), `engine-parts.json has no part for ${root}`);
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
    assert.equal(index.parts.tools.artifacts[host].file, `4.0.0/tools-${host}.tgz`);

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
    assert.equal(resolveEnginePath(root), path.join(store, '4.0.1'));
    const selection = resolveEngineSelection(root, { projectConfig: { version: '4.0.0' } });
    assert.deepEqual(selection, { path: fs.realpathSync(path.join(store, '4.0.0')), version: '4.0.0', revision: 'sha256:one', source: 'default' });
    // Project settings only pin path/version after Engine SDK packaging; revision remains an SDK identity field.
    assert.deepEqual(
        resolveEngineSelection(root, { projectConfig: { version: '4.0.0', revision: 'sha256:two' } }),
        { path: fs.realpathSync(path.join(store, '4.0.0')), version: '4.0.0', revision: 'sha256:one', source: 'default' },
    );

    // A bundled engine always wins over downloaded ones.
    write(root, 'packages/engine/package.json', { version: '4.0.0' });
    assert.equal(resolveEnginePath(root), path.join(root, 'packages', 'engine'));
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
    write(root, 'config.local.json', { engineRegistry: 'engines' });
    assert.equal(engineRegistry(root, {}), path.join(root, 'engines'));
    write(root, 'config.local.json', { engineRegistry: 'https://cdn.example.com/engines' });
    assert.equal(engineRegistry(root, {}), 'https://cdn.example.com/engines');
    assert.equal(engineRegistry(root, { COCOS_ENGINE_REGISTRY: '/mirror' }), '/mirror');
    write(root, 'config.local.json', { engineRegistry: '' });
    assert.throws(() => engineRegistry(root, {}), /engineRegistry .* must be a URL or a directory/);
});
