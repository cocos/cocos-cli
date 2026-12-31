'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { execFileSync } = require('node:child_process');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { test } = require('node:test');
const { prepareReleaseFiles } = require('../release-extension.cjs');

async function fixture(t) {
    const root = await fs.mkdtemp(join(tmpdir(), 'release-extension-fixture-'));
    const keys = ['DIR', 'REPO', 'REVISION', 'REQUIRED'].map(key => 'COCOS_RELEASE_EXTENSION_' + key);
    keys.push('COCOS_NPM_URL', 'DOWNLOAD_BASE_URL');
    const saved = keys.map(key => process.env[key]);
    t.after(async () => {
        keys.forEach((key, index) => {
            if (saved[index] === undefined) delete process.env[key];
            else process.env[key] = saved[index];
        });
        await fs.rm(root, { recursive: true, force: true });
    });
    for (const key of keys) delete process.env[key];
    process.env.COCOS_RELEASE_EXTENSION_DIR = root; // Ignore the developer's config.local.json.
    return { root, files: [{ path: 'dist/index.js' }], target: 'release' };
}

test('SDK requires a usable tool ZIP for registered quick-game builders even without an extension', async t => {
    const input = await fixture(t);
    const JSZip = require('jszip');
    const prefix = 'packages/platforms/oppo@partner/';
    const manifest = { path: prefix + 'package.json', content: JSON.stringify({
        contributes: { builder: { register: true, platform: 'oppo-mini-game' } },
    }) };
    const cache = { path: prefix + 'tools/quickgame-toolkit/lib/bin/index.js' };
    input.files = [manifest, cache];
    await assert.rejects(prepareReleaseFiles(input), /Missing platform tool ZIP: .*oppo@partner.*quickgame-toolkit\.zip/);

    const archive = { path: prefix + 'tools/quickgame-toolkit.zip', content: Buffer.from('truncated') };
    input.files.unshift(archive);
    await assert.rejects(prepareReleaseFiles(input), /Invalid platform tool ZIP .*quickgame-toolkit\.zip/);
    const zip = new JSZip().file('lib/bin/index.js', ' ');
    archive.content = await zip.generateAsync({ type: 'nodebuffer' });
    await assert.rejects(prepareReleaseFiles(input), /Empty lib\/bin\/index.js/);
    // The ZIP still parses and its script is nonempty, but v-unzip rejects the altered bytes.
    archive.content = await zip.file('lib/bin/index.js', 'run()').generateAsync({ type: 'nodebuffer', compression: 'STORE' });
    archive.content[archive.content.indexOf('run()')] ^= 1;
    await assert.rejects(prepareReleaseFiles(input), /CRC mismatch.*lib\/bin\/index.js/);
    archive.content = await zip.file('lib/bin/index.js', 'ok').generateAsync({ type: 'nodebuffer' });
    const original = archive.content;
    const { files } = await prepareReleaseFiles(input);
    assert.deepEqual(files, [archive, manifest]);
    assert.equal(files[0].content, original);
});

test('tool ZIPs allow leading ./ and data descriptors but reject unsafe names and inconsistent CRCs', async t => {
    const input = await fixture(t);
    const JSZip = require('jszip');
    const prefix = 'packages/platforms/huawei/';
    const archive = { path: prefix + 'tools/huawei-rpk-tools.zip' };
    input.files = [archive, { path: prefix + 'package.json', content: JSON.stringify({
        contributes: { builder: { register: true, platform: 'huawei-quick-game' } },
    }) }];
    const build = (name, streamFiles = false, unixPermissions = 0o100644) =>
        new JSZip().file(name, 'run()', { createFolders: false, unixPermissions })
            .generateAsync({ type: 'nodebuffer', platform: 'UNIX', compression: 'DEFLATE', streamFiles });
    const check = () => prepareReleaseFiles({ ...input, target: 'cli-sdk' });
    archive.content = await build('index.js');
    archive.content[14] ^= 1; // Local CRC only. The payload and central directory are intact.
    await assert.rejects(check(), /CRC mismatch/);
    for (const offset of [6, 8, 18, 22]) { // Encryption flag, method and the two sizes.
        archive.content = await build('index.js');
        archive.content[offset] ^= 1;
        await assert.rejects(check(), /Inconsistent ZIP headers/);
    }
    // Combine single-entry ZIPs with identical data but different raw filenames.
    const plain = await build('index.js');
    const dotted = await build('./index.js');
    for (const [local, central] of [[dotted, plain], [plain, dotted]]) {
        const offset = local.readUInt32LE(local.length - 6);
        archive.content = Buffer.concat([local.subarray(0, offset), central.subarray(central.readUInt32LE(central.length - 6))]);
        archive.content.writeUInt32LE(offset, archive.content.length - 6);
        await assert.rejects(check(), /Inconsistent ZIP headers/);
    }
    for (const stream of [false, true]) {
        archive.content = await build('./index.js', stream);
        const { files } = await check();
        const dest = join(input.root, 'extracted-' + stream);
        const source = dest + '.zip';
        await fs.writeFile(source, files.find(file => file.path === archive.path).content);
        if (process.platform === 'win32') {
            execFileSync(require('7zip-bin').path7za, ['x', source, '-o' + dest], { windowsHide: true });
        } else {
            execFileSync('unzip', ['-q', source, '-d', dest]);
        }
        assert.equal(await fs.readFile(join(dest, 'index.js'), 'utf8'), 'run()');
    }
    for (const name of ['../index.js', 'other/../index.js', '/index.js', './/index.js', '././../index.js']) {
        archive.content = await build(name);
        await assert.rejects(check(), /Missing regular file/);
    }
    archive.content = await new JSZip().file('index.js', 'one').file('./index.js', 'two')
        .generateAsync({ type: 'nodebuffer' });
    await assert.rejects(check(), /Duplicate ZIP entry/);
    archive.content = await build('./index.js', false, 0o120777);
    await assert.rejects(check(), /Missing regular file/);
});

test('tool ZIP local ZIP64 sizes are read from the extra field', async () => {
    const { hostToolArchive } = require('../host-tools');
    const entry = 'index.js';
    const raw = await new (require('jszip'))().file(entry, 'run()').generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    // Model a writer that reserves ZIP64 sizes before the final file size is known.
    const extra = Buffer.alloc(20);
    extra.writeUInt16LE(1, 0);
    extra.writeUInt16LE(16, 2);
    extra.writeBigUInt64LE(BigInt(raw.readUInt32LE(22)), 4);
    extra.writeBigUInt64LE(BigInt(raw.readUInt32LE(18)), 12);
    raw.writeUInt16LE(45, 4);
    raw.fill(0xff, 18, 26);
    raw.writeUInt16LE(extra.length, 28);
    const afterName = 30 + raw.readUInt16LE(26);
    const archive = Buffer.concat([raw.subarray(0, afterName), extra, raw.subarray(afterName)]);
    const offset = archive.length - 6; // Central directory offset in the comment-free end record.
    archive.writeUInt32LE(archive.readUInt32LE(offset) + extra.length, offset);
    const check = () => hostToolArchive('packages/platforms/test/tools/sample.zip', null, archive, process.platform, { entry });
    await check();
    archive[afterName + 12] ^= 1;
    await assert.rejects(check(), /Inconsistent ZIP headers/);
});

test('quick-game ZIP validation reads the file each release target actually copies', async t => {
    const input = await fixture(t);
    const prefix = 'packages/platforms/huawei/';
    const manifest = { path: prefix + 'package.json', content: JSON.stringify({
        contributes: { builder: { register: true, platform: 'huawei-quick-game' } },
    }) };
    const path = prefix + 'tools/huawei-rpk-tools.zip';
    const source = join(input.root, 'replacement.zip');
    const valid = await new (require('jszip'))().file('index.js', 'run()').generateAsync({ type: 'nodebuffer' });
    await fs.mkdir(join(input.root, prefix, 'tools'), { recursive: true });
    input.files = [manifest, { path, source }];

    await fs.writeFile(source, valid);
    await fs.writeFile(join(input.root, path), 'broken');
    await assert.rejects(prepareReleaseFiles(input), /Invalid platform tool ZIP .*huawei-rpk-tools/);
    await prepareReleaseFiles({ ...input, target: 'cli-sdk' });

    await fs.writeFile(source, 'broken');
    await fs.writeFile(join(input.root, path), valid);
    await prepareReleaseFiles(input);
    await assert.rejects(prepareReleaseFiles({ ...input, target: 'cli-sdk' }), /Invalid platform tool ZIP .*huawei-rpk-tools/);
    await fs.writeFile(join(input.root, path), 'broken');
    input.files[1].content = valid;
    await prepareReleaseFiles(input);
    await prepareReleaseFiles({ ...input, target: 'cli-sdk' });
});

test('the platform package declares its ZIP, entry, required scripts and private build caches', async t => {
    const input = await fixture(t);
    const prefix = 'packages/platforms/partner@demo/';
    const tool = { archive: 'tools/partner-tool.zip', entry: 'package.json',
        scripts: ['pack'], extraCaches: ['dist/builder/partner/staging'] };
    const plugin = { contributes: { builder: { register: true, platform: 'partner' } }, cocosPlatformTool: tool,
        dependencies: { 'v-unzip': '^1.1.0' } };
    const manifest = { path: prefix + 'package.json', content: JSON.stringify(plugin) };
    const keep = { path: prefix + 'dist/builder/partner/staging-config.json' };
    input.files = [keep, { path: prefix + 'tools/partner-tool/tmp.js' },
        { path: prefix + 'dist/builder/partner/staging/game.bin' }, manifest];
    await assert.rejects(prepareReleaseFiles(input), /Missing platform tool ZIP: .*partner-tool/);
    const archive = { path: prefix + tool.archive };
    const zip = new (require('jszip'))();
    input.files.unshift(archive);
    archive.content = await zip.file('package.json', '{}').generateAsync({ type: 'nodebuffer' });
    await assert.rejects(prepareReleaseFiles(input), /Missing npm script pack/);
    archive.content = await zip.file('package.json', '{"scripts":{"pack":"run"}}').generateAsync({ type: 'nodebuffer' });
    assert.deepEqual((await prepareReleaseFiles(input)).files, [archive, keep, manifest]);
    for (const invalid of [{ archive: 'tools/../other.zip' }, { entry: '../script' },
        { extraCaches: ['dist'] }, { extraCaches: ['dist/builder/**/*'] }, { scripts: 'pack' }]) {
        manifest.content = JSON.stringify({ ...plugin, cocosPlatformTool: { ...tool, ...invalid } });
        await assert.rejects(prepareReleaseFiles(input), /Invalid cocosPlatformTool/);
    }
});

test('release inputs omit extracted partner tools and retain other runtime files', async t => {
    const input = await fixture(t);
    const tools = 'packages/platforms/honor@partner/tools/';
    const manifest = { path: 'packages/platforms/honor@partner/package.json', content: JSON.stringify({
        contributes: { builder: { register: true, platform: 'honor-mini-game' } },
    }) };
    const archive = new (require('jszip'))().file('package.json', JSON.stringify({ scripts: { build: 'pack', release: 'release' } }));
    const zip = { path: tools + 'honor-pack-tools.zip', content: await archive.generateAsync({ type: 'nodebuffer' }) };
    const other = { path: tools + 'huawei-rpk-tools/index.js' };
    const keep = { path: tools + 'helper.js' };
    const cache = { path: tools + 'honor-pack-tools/dist/old-game.rpk' };
    input.files = [zip, cache, keep, other, manifest];
    for (const dryRun of [true, false]) {
        const { files } = await prepareReleaseFiles({ ...input, dryRun });
        assert.deepEqual(files, [zip, keep, other, manifest]);
    }
});

test('SDK downloads alone do not enable platform npm downloads', async t => {
    const input = await fixture(t);
    process.env.COCOS_RELEASE_EXTENSION_DIR = input.root;
    process.env.DOWNLOAD_BASE_URL = 'https://sdk.example.test/';
    t.mock.method(globalThis, 'fetch', async () => assert.fail('Unexpected platform npm download'));
    assert.equal((await prepareReleaseFiles(input)).files, input.files);

    process.env.COCOS_NPM_URL = '   ';
    assert.equal((await prepareReleaseFiles(input)).files, input.files);
});

test('SDK inputs reject malformed remote identities from local files and release extensions', async t => {
    const input = await fixture(t);
    process.env.COCOS_RELEASE_EXTENSION_DIR = input.root;
    const path = 'packages/platforms/sudv2/package.json';
    const protectedManifest = JSON.stringify({ name: 'sudv2', cocosPlatformKey: {} });
    const source = join(input.root, 'protected.json');
    await fs.writeFile(source, protectedManifest);
    await fs.mkdir(join(input.root, 'packages/platforms/sudv2'), { recursive: true });
    await fs.writeFile(join(input.root, path), protectedManifest);
    input.files = [{ path }];
    await assert.rejects(prepareReleaseFiles(input), /server-managed.*sudv2/);
    await fs.writeFile(join(input.root, path), '{"name":"sudv2"}');
    assert.equal((await prepareReleaseFiles(input)).files, input.files);
    await assert.rejects(prepareReleaseFiles({ ...input, target: 'cli-sdk', files: [{ path, source }] }), /server-managed.*sudv2/);
    await fs.writeFile(join(input.root, 'release-extension.cjs'), `
        module.exports = ({ files }) => ({ files: [{ ...files[0], content: Buffer.from('${protectedManifest}') }] });
    `);
    await assert.rejects(prepareReleaseFiles(input), /server-managed.*sudv2/);
});

test('a missing entry is optional unless the build requires an extension', async t => {
    const input = await fixture(t);
    process.env.COCOS_RELEASE_EXTENSION_DIR = input.root;
    assert.equal((await prepareReleaseFiles(input)).files, input.files);
    process.env.COCOS_RELEASE_EXTENSION_REQUIRED = '1';
    await assert.rejects(prepareReleaseFiles(input), /Required release extension entry not found/);
});

test('load errors and execution errors from an existing entry fail even in optional mode', async t => {
    const input = await fixture(t);
    process.env.COCOS_RELEASE_EXTENSION_DIR = input.root;
    await fs.writeFile(join(input.root, 'release-extension.cjs'), 'require("./missing.cjs");');
    await assert.rejects(prepareReleaseFiles(input), { code: 'MODULE_NOT_FOUND' });
    await fs.writeFile(join(input.root, 'release-extension.cjs'), 'module.exports = async () => { throw new Error("extension failed"); };');
    await assert.rejects(prepareReleaseFiles(input), /extension failed/);
});

test('a release extension cannot introduce duplicate or escaping file paths', async t => {
    const input = await fixture(t);
    process.env.COCOS_RELEASE_EXTENSION_DIR = input.root;
    await fs.writeFile(join(input.root, 'release-extension.cjs'), `
        module.exports = ({ files, dryRun }) => ({ files: [...files, { path: dryRun ? files[0].path : '../escape.js' }] });
    `);
    await assert.rejects(prepareReleaseFiles(input), /Invalid release extension file path/);
    await assert.rejects(prepareReleaseFiles({ ...input, dryRun: true }), /Duplicate release extension file path/);
});

test('Git checkout runs the pinned entry and removes its temporary checkout', async t => {
    const input = await fixture(t);
    const entry = join(input.root, 'release-extension.cjs');
    const git = (...args) => execFileSync('git', ['-C', input.root, '-c', 'user.name=Test', '-c', 'user.email=test@example.com',
        '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    await fs.writeFile(entry, 'module.exports = ({ files }) => ({ files, metadata: { checkout: __dirname } });');
    git('init', '-q');
    git('add', 'release-extension.cjs');
    git('commit', '-qm', 'Release extension fixture');
    const revision = git('rev-parse', 'HEAD');
    await fs.writeFile(entry, 'throw new Error("Wrong extension revision");');
    git('commit', '-qam', 'Advance the branch');

    delete process.env.COCOS_RELEASE_EXTENSION_DIR;
    process.env.COCOS_RELEASE_EXTENSION_REPO = input.root;
    process.env.COCOS_RELEASE_EXTENSION_REVISION = 'main';
    await assert.rejects(prepareReleaseFiles(input), /full Git commit SHA/);
    process.env.COCOS_RELEASE_EXTENSION_REVISION = revision;
    const { files, metadata } = await prepareReleaseFiles(input);
    assert.equal(files, input.files);
    assert.notEqual(metadata.checkout, input.root);
    await assert.rejects(fs.stat(metadata.checkout), { code: 'ENOENT' });
});
