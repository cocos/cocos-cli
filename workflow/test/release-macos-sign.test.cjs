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
    signArchivesAndNotarize,
    isRetryableCodesignError,
    selectNotarizationTargets,
} = require('../release-macos-sign.cjs');

const MH_OBJECT = 1;
const MH_EXECUTE = 2;
const MH_DYLIB = 6;
const MH_BUNDLE = 8;

function makeMachO64LE(filetype) {
    const buf = Buffer.alloc(32);
    buf.writeUInt32BE(0xcffaedfe, 0); // MH_CIGAM_64
    buf.writeUInt32LE(0x0100000c, 4); // CPU_TYPE_ARM64
    buf.writeUInt32LE(0, 8);
    buf.writeUInt32LE(filetype, 12);
    return buf;
}

function makeFatMachO(slices) {
    const headerSize = 8 + slices.length * 20;
    let offset = headerSize;
    const totalSize = slices.reduce((sum, slice) => sum + slice.length, headerSize);
    const buf = Buffer.alloc(totalSize);
    buf.writeUInt32BE(0xcafebabe, 0); // FAT_MAGIC
    buf.writeUInt32BE(slices.length, 4);

    for (let i = 0; i < slices.length; i++) {
        const slice = slices[i];
        const entryOffset = 8 + i * 20;
        buf.writeUInt32BE(0x0100000c, entryOffset);
        buf.writeUInt32BE(0, entryOffset + 4);
        buf.writeUInt32BE(offset, entryOffset + 8);
        buf.writeUInt32BE(slice.length, entryOffset + 12);
        buf.writeUInt32BE(12, entryOffset + 16);
        slice.copy(buf, offset);
        offset += slice.length;
    }
    return buf;
}

const MACHO_EXECUTE = makeMachO64LE(MH_EXECUTE);
const MACHO_DYLIB = makeMachO64LE(MH_DYLIB);
const MACHO_BUNDLE = makeMachO64LE(MH_BUNDLE);
const MACHO_OBJECT = makeMachO64LE(MH_OBJECT);
const FAT_EXECUTABLE = makeFatMachO([MACHO_EXECUTE, MACHO_EXECUTE]);
const FAT_DYLIB = makeFatMachO([MACHO_DYLIB, MACHO_DYLIB]);
const FAT_OBJECT = makeFatMachO([MACHO_OBJECT, MACHO_OBJECT]);
const FAT_STATIC_ARCHIVE = makeFatMachO([Buffer.from('!<arch>\n0123456789abcdef')]);
const JAVA_CLASS_BYTES = Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00, 0x00, 0x3d, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);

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

test('isMachOBinary selects signable Mach-O images and rejects MH_OBJECT, static archives, Java class, and text files', async t => {
    const dir = await createTempDir(t);
    const execFile = await writeFile(dir, 'tool', MACHO_EXECUTE);
    const dylibFile = await writeFile(dir, 'libfoo.dylib', MACHO_DYLIB);
    const addonFile = await writeFile(dir, 'binding.node', MACHO_BUNDLE);
    const fatExec = await writeFile(dir, 'universal', FAT_EXECUTABLE);
    const fatDylib = await writeFile(dir, 'universal.dylib', FAT_DYLIB);
    const objectFile = await writeFile(dir, 'node_modules/gl/build/Release/obj.target/angle/foo.o', MACHO_OBJECT);
    const fatObjectFile = await writeFile(dir, 'fat.o', FAT_OBJECT);
    const fatArchiveFile = await writeFile(dir, 'libstatic.a', FAT_STATIC_ARCHIVE);
    const javaClass = await writeFile(dir, 'Main.class', JAVA_CLASS_BYTES);
    const javaClassNoExt = await writeFile(dir, 'MainClassNoExt', JAVA_CLASS_BYTES);
    const text = await writeFile(dir, 'script.js', 'console.log("ok");\n');

    assert.equal(await isMachOBinary(execFile), true);
    assert.equal(await isMachOBinary(dylibFile), true);
    assert.equal(await isMachOBinary(addonFile), true);
    assert.equal(await isMachOBinary(fatExec), true);
    assert.equal(await isMachOBinary(fatDylib), true);
    assert.equal(await isMachOBinary(objectFile), false);
    assert.equal(await isMachOBinary(fatObjectFile), false);
    assert.equal(await isMachOBinary(fatArchiveFile), false);
    assert.equal(await isMachOBinary(javaClass), false);
    assert.equal(await isMachOBinary(javaClassNoExt), false);
    assert.equal(await isMachOBinary(text), false);
});

test('findNativeBinaries scans signable Mach-O files and bundles deepest-first while excluding .o objects, symlinks, and packages/engine', async t => {
    const dir = await createTempDir(t);

    const adb = await writeFile(dir, 'static/tools/xiaomi-pack-tools/node_modules/adb-driver/bin/mac/adb', MACHO_EXECUTE);
    const pvr = await writeFile(dir, 'static/tools/PVRTexTool_darwin/PVRTexToolCLI', FAT_EXECUTABLE);
    const qtBin = await writeFile(dir, 'static/tools/cmake/Frameworks/QtCore.framework/Versions/A/QtCore', FAT_DYLIB);
    const esbuild = await writeFile(dir, 'node_modules/esbuild/bin/esbuild', MACHO_EXECUTE);
    const nativeAddon = await writeFile(dir, 'node_modules/gl/build/Release/webgl.node', MACHO_BUNDLE);
    await writeFile(dir, 'node_modules/gl/build/Release/obj.target/webgl/src/webgl.o', MACHO_OBJECT);
    await writeFile(dir, 'static/tools/readme.txt', 'plain text');
    await writeFile(dir, 'packages/engine/native/ignored-bin', MACHO_EXECUTE);

    const qtFramework = path.join(dir, 'static/tools/cmake/Frameworks/QtCore.framework');
    const current = path.join(qtFramework, 'Versions/Current');
    if (process.platform === 'win32') {
        // Directory junctions exercise the same link exclusion without developer mode.
        await fs.symlink(path.dirname(qtBin), current, 'junction');
    } else {
        await fs.symlink('A', current);
        await fs.symlink('Versions/Current/QtCore', path.join(qtFramework, 'QtCore'));
    }

    const targets = await findNativeBinaries(dir);
    assert.deepEqual(new Set(targets), new Set([adb, pvr, qtBin, qtFramework, esbuild, nativeAddon]));

    // Deeper nested binaries inside a .framework must be signed before the .framework bundle itself.
    assert.ok(targets.indexOf(qtBin) < targets.indexOf(qtFramework));
    // Symlinked entries must not appear separately.
    assert.equal(targets.includes(path.join(current, 'QtCore')), false);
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
    const root = path.resolve(tmpdir(), 'release', 'static', 'tools');
    const qtFramework = path.join(root, 'cmake', 'Frameworks', 'QtCore.framework');
    const qtBinary = path.join(qtFramework, 'Versions', 'A', 'QtCore');
    const adb = path.join(root, 'xiaomi-pack-tools', 'adb');
    const siblingFramework = path.join(root, 'cmake', 'Frameworks', 'QtCoreExtra.framework');

    const selected = selectNotarizationTargets([qtBinary, qtFramework, adb, siblingFramework, qtFramework]);
    assert.deepEqual(selected, [adb, qtFramework, siblingFramework]);
});

test('SDK signs archived adb and universal binaries, preserves unrelated ZIPs and leaves no staging files', async t => {
    const root = await createTempDir(t);
    const JSZip = require('jszip');
    const adb = 'node_modules/adb-driver/bin/mac/adb';
    const zip = new JSZip();
    zip.file(adb, MACHO_EXECUTE);
    zip.file('node_modules/adb-driver/bin/window/adb.exe', 'Windows');
    zip.file('lib/helper', FAT_DYLIB);
    zip.file('lib/object', FAT_OBJECT);
    zip.file('pack.js', 'pack');
    const raw = await zip.generateAsync({ type: 'nodebuffer' });
    const file = await writeFile(root, 'packages/platforms/honor/tools/tools.zip', raw);
    const untouched = await writeFile(root, 'packages/platforms/honor/static/unused.zip', raw);
    const plain = new JSZip().file('file.js', 'ok');
    const original = await plain.generateAsync({ type: 'nodebuffer' });
    const other = await writeFile(root, 'packages/platforms/other/tools/sub/tools.zip', original);
    const archives = [];
    const binaries = await findNativeBinaries(root, { archives });
    assert.deepEqual(binaries, []);
    assert.deepEqual(new Set(archives), new Set([file, other]));

    const child = require('node:child_process');
    const sync = require('node:fs');
    const commands = t.mock.method(child, 'execFileSync', (cmd, args) => {
        assert.equal(cmd, 'codesign');
        assert.equal(args.at(-2), 'fixture');
        sync.appendFileSync(args.at(-1), 'signed');
    });
    let valid = false;
    t.mock.method(child, 'spawnSync', (cmd, args) => {
        assert.equal(cmd, 'codesign');
        const signed = sync.readFileSync(args.at(-1)).subarray(-6).toString() === 'signed';
        return { status: signed ? 0 : 1, stderr: valid ? 'Authority=Developer ID Application: Test' : 'Signature=adhoc' };
    });
    const run = () => signArchivesAndNotarize(root, binaries, archives, 'fixture', { notarize: false });
    await assert.rejects(run(), /Expected a valid Developer ID/);
    assert.deepEqual(await fs.readFile(file), raw);
    assert.deepEqual(await fs.readdir(root), ['packages']);
    valid = true;
    commands.mock.resetCalls();
    await run();
    assert.equal(commands.mock.callCount(), 2);
    const result = await JSZip.loadAsync(await fs.readFile(file), { checkCRC32: true });
    assert.equal(result.file('node_modules/adb-driver/bin/window/adb.exe'), null);
    assert.equal(result.file(adb).unixPermissions, 0o100755);
    for (const [name, bytes] of [[adb, MACHO_EXECUTE], ['lib/helper', FAT_DYLIB]]) {
        assert.deepEqual(await result.file(name).async('nodebuffer'), Buffer.concat([bytes, Buffer.from('signed')]));
    }
    assert.deepEqual(await result.file('lib/object').async('nodebuffer'), FAT_OBJECT);
    assert.equal(await result.file('pack.js').async('string'), 'pack');
    assert.deepEqual(await fs.readFile(untouched), raw);
    assert.deepEqual(await fs.readFile(other), original);
    assert.deepEqual(await fs.readdir(root), ['packages']);
    // Already verified vendor signatures survive another pass.
    await run();
    assert.equal(commands.mock.callCount(), 2);
    zip.file(adb, 'invalid executable');
    await fs.writeFile(file, await zip.generateAsync({ type: 'nodebuffer' }));
    await assert.rejects(run(), /Invalid macOS adb/);
});
