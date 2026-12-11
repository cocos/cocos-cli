'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { tmpdir } = require('node:os');
const { test } = require('node:test');

const {
    isMachOBinary,
    findNativeBinaries,
    signBinaryFile,
    isRetryableCodesignError,
    selectNotarizationTargets,
} = require('../release-macos-sign.cjs');

const MACHO_64_LE = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x00, 0x00, 0x00, 0x00]);
const FAT_MACHO_BE = Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00, 0x00, 0x02]);
const JAVA_CLASS_BYTES = Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00, 0x00, 0x3d]);

async function createTempDir(t) {
    const dir = await fs.mkdtemp(path.join(tmpdir(), 'cocos-cli-macos-sign-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    return dir;
}

async function writeFile(root, relPath, content) {
    const full = path.join(root, relPath);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, content);
    return full;
}

test('isMachOBinary identifies Mach-O and Fat binaries while rejecting Java class and text files', async t => {
    const dir = await createTempDir(t);
    const macho = await writeFile(dir, 'tool', MACHO_64_LE);
    const fat = await writeFile(dir, 'universal', FAT_MACHO_BE);
    const javaClass = await writeFile(dir, 'Main.class', JAVA_CLASS_BYTES);
    const javaClassNoExt = await writeFile(dir, 'MainClassNoExt', JAVA_CLASS_BYTES);
    const text = await writeFile(dir, 'script.js', 'console.log("ok");\n');

    assert.equal(await isMachOBinary(macho), true);
    assert.equal(await isMachOBinary(fat), true);
    assert.equal(await isMachOBinary(javaClass), false);
    assert.equal(await isMachOBinary(javaClassNoExt), false);
    assert.equal(await isMachOBinary(text), false);
});

test('findNativeBinaries scans all Mach-O files and nested bundles deepest-first while skipping symlinks and packages/engine', async t => {
    const dir = await createTempDir(t);

    const adb = await writeFile(dir, 'static/tools/xiaomi-pack-tools/node_modules/adb-driver/bin/mac/adb', MACHO_64_LE);
    const pvr = await writeFile(dir, 'static/tools/PVRTexTool_darwin/PVRTexToolCLI', FAT_MACHO_BE);
    const qtBin = await writeFile(dir, 'static/tools/cmake/Frameworks/QtCore.framework/Versions/A/QtCore', FAT_MACHO_BE);
    const esbuild = await writeFile(dir, 'node_modules/esbuild/bin/esbuild', MACHO_64_LE);
    await writeFile(dir, 'static/tools/readme.txt', 'plain text');
    await writeFile(dir, 'packages/engine/native/ignored-bin', MACHO_64_LE);

    const qtFramework = path.join(dir, 'static/tools/cmake/Frameworks/QtCore.framework');
    await fs.symlink('A', path.join(qtFramework, 'Versions/Current'));
    await fs.symlink('Versions/Current/QtCore', path.join(qtFramework, 'QtCore'));

    const targets = await findNativeBinaries(dir);
    assert.deepEqual(new Set(targets), new Set([adb, pvr, qtBin, qtFramework, esbuild]));

    // Deeper nested binaries inside a .framework must be signed before the .framework bundle itself.
    assert.ok(targets.indexOf(qtBin) < targets.indexOf(qtFramework));
    // Symlinked entries must not appear separately.
    assert.equal(targets.includes(path.join(qtFramework, 'QtCore')), false);
});

test('signBinaryFile passes --timestamp and --options runtime and retries transient TSA errors', async () => {
    const calls = [];
    const delays = [];
    let attempts = 0;

    await signBinaryFile('/tmp/release/static/tools/PVRTexToolCLI', 'IDENTITY_HASH', {
        rootDir: '/tmp/release',
        retryDelayMs: 50,
        sleep: async ms => { delays.push(ms); },
        execFileSync: (cmd, args) => {
            calls.push({ cmd, args });
            attempts++;
            if (attempts < 3) {
                const err = new Error('Command failed: codesign');
                err.stderr = Buffer.from('A timestamp was expected but was not found.');
                throw err;
            }
        },
    });

    assert.equal(attempts, 3);
    assert.deepEqual(delays, [50, 100]);
    assert.equal(calls[0].cmd, 'codesign');
    assert.deepEqual(calls[0].args, [
        '--force',
        '--timestamp',
        '--options',
        'runtime',
        '--sign',
        'IDENTITY_HASH',
        '/tmp/release/static/tools/PVRTexToolCLI',
    ]);
});

test('signBinaryFile fails immediately on non-retryable codesign errors', async () => {
    let attempts = 0;

    await assert.rejects(
        signBinaryFile('/tmp/release/tool', 'BAD_ID', {
            maxAttempts: 3,
            sleep: async () => assert.fail('Should not retry non-transient codesign error'),
            execFileSync: () => {
                attempts++;
                const err = new Error('Command failed: codesign');
                err.stderr = Buffer.from('BAD_ID: no identity found');
                throw err;
            },
        }),
        /Command failed: codesign/
    );

    assert.equal(attempts, 1);
    assert.equal(isRetryableCodesignError({ stderr: 'A timestamp was expected but was not found.' }), true);
    assert.equal(isRetryableCodesignError({ stderr: 'no identity found' }), false);
});

test('selectNotarizationTargets omits descendants already covered by a bundle directory', () => {
    const root = '/tmp/release/static/tools';
    const qtFramework = path.join(root, 'cmake/Frameworks/QtCore.framework');
    const qtBinary = path.join(qtFramework, 'Versions/A/QtCore');
    const adb = path.join(root, 'xiaomi-pack-tools/adb');
    const siblingFramework = path.join(root, 'cmake/Frameworks/QtCoreExtra.framework');

    const selected = selectNotarizationTargets([qtBinary, qtFramework, adb, siblingFramework, qtFramework]);
    assert.deepEqual(selected, [adb, qtFramework, siblingFramework]);
});
