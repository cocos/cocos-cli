/* eslint-disable @typescript-eslint/no-require-imports */
/* global require, process, Buffer */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const tar = require('tar');
const { machineDirectories, findMachinePaths, clearPdbPaths, scrubMachinePaths } = require('../build-paths');
const { writeArchive } = require('../pack-engine-parts');

function temporary(t) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'build-paths-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    return root;
}

function plain(root, relative, content) {
    const source = path.join(root, ...relative.split('/'));
    fs.mkdirSync(path.dirname(source), { recursive: true });
    fs.writeFileSync(source, content);
    return { source, path: relative, bytes: fs.statSync(source).size, mode: 0o644 };
}

test('a directory of this machine is found however it is written: as is, with forward slashes, escaped in JSON, or as a file URL', async t => {
    const root = temporary(t);
    const machine = path.join(root, 'build machine');
    const written = [
        machine,
        machine.replace(/\\/g, '/'),
        JSON.stringify(machine).slice(1, -1),
        require('node:url').pathToFileURL(machine).href,
    ];
    const files = written.map((text, index) => plain(root, `out/${index}.txt`, `before ${text}/index.js after`));
    files.push(plain(root, 'out/clean.txt', 'nothing here'));
    const hits = await findMachinePaths(files, [machine]);
    assert.deepEqual(hits.map(hit => hit.path), written.map((_, index) => `out/${index}.txt`));
});

test('the home directory counts only as a directory, so a short home such as /root does not match ordinary words', () => {
    const directories = machineDirectories([], { home: path.join(path.parse(process.cwd()).root, 'root') });
    assert.deepEqual(directories, [path.join(path.parse(process.cwd()).root, 'root') + path.sep]);
    assert.deepEqual(machineDirectories([path.parse(process.cwd()).root], { home: '' }), []);
});

test('the PDB path recorded in a Windows module keeps only the file name, at the same size', () => {
    const recorded = 'D:\\agent\\cli\\node_modules\\gl\\build\\Release\\webgl.pdb';
    const module = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(62), Buffer.from('RSDS'), Buffer.alloc(20, 7), Buffer.from(recorded, 'latin1'), Buffer.alloc(1), Buffer.from('tail')]);
    const cleared = clearPdbPaths(module);
    assert.equal(cleared.length, module.length);
    assert.ok(!cleared.includes('agent'));
    const start = cleared.indexOf('RSDS') + 24;
    assert.equal(cleared.toString('latin1', start, cleared.indexOf(0, start)), 'webgl.pdb');
    assert.ok(cleared.subarray(-4).equals(Buffer.from('tail')));
    assert.equal(clearPdbPaths(cleared), undefined, 'nothing left to clear');
});

test('a module compiled on this Mac is packed without its debug information, and still loads', { skip: process.platform !== 'darwin' }, async t => {
    const root = temporary(t);
    fs.writeFileSync(path.join(root, 'native.c'), '#include <node_api.h>\nNAPI_MODULE_INIT() { return exports; }\n');
    const include = path.join(path.dirname(process.execPath), '..', 'include', 'node');
    const compiled = spawnSync('cc', ['-g', '-shared', '-undefined', 'dynamic_lookup', '-I', include, '-o', 'native.node', 'native.c'], { cwd: root });
    if (compiled.status !== 0) return t.skip(`cannot compile a native module here: ${compiled.stderr}`);
    const file = { source: path.join(root, 'native.node'), path: 'node_modules/native/build/Release/native.node', bytes: 0, mode: 0o755 };
    assert.equal((await findMachinePaths([file], [root])).length, 1, 'the compiler recorded where it ran');

    const { stripped } = await scrubMachinePaths([file], [root]);
    assert.deepEqual(stripped, [file.path]);
    assert.ok(!file.content.includes(root));
    assert.equal(file.bytes, file.content.length);
    assert.ok(fs.readFileSync(file.source).includes(root), 'the file on disk is left alone');
    const copy = path.join(root, 'stripped.node');
    fs.writeFileSync(copy, file.content);
    const loaded = { exports: {} };
    process.dlopen(loaded, copy);
});

test('a file that still names a directory of this machine stops packing, and says which one', async t => {
    const root = temporary(t);
    const files = [plain(root, 'bin/index.js', `//# sourceMappingURL=file://${root}/bin/index.js.map`), plain(root, 'bin/ok.js', 'ok')];
    await assert.rejects(scrubMachinePaths(files, [root], { what: 'engine parts' }), /1 files of the engine parts contain directories of this machine[\s\S]*bin\/index\.js/);
});

test('two names of one file are both archived as plain files, laid out like the libraries of gl', async t => {
    const root = temporary(t);
    // The second name of libEGL is looked at after the first is done, while libGLESv2 is still being written
    const files = ['a', 'b', 'c', 'd'].map(name => plain(root, name, name));
    const egl = plain(root, 'build/Release/libEGL.dylib', crypto.randomBytes(480 << 10));
    const gles = plain(root, 'build/Release/libGLESv2.dylib', crypto.randomBytes(15 << 20));
    files.push(egl, gles, plain(root, 'build/Release/webgl.node', crypto.randomBytes(640 << 10)));
    fs.mkdirSync(path.join(root, 'deps', 'darwin'), { recursive: true });
    for (const library of [egl, gles]) {
        const name = `deps/darwin/${path.basename(library.path)}`;
        fs.linkSync(library.source, path.join(root, ...name.split('/')));
        files.push({ ...library, source: path.join(root, ...name.split('/')), path: name });
    }
    files.push(plain(root, 'deps/z1', 'z'), plain(root, 'deps/z2', 'z'));
    const archive = path.join(root, 'out.tgz');
    await writeArchive(files, root, archive);
    const types = {};
    await tar.list({ file: archive, onReadEntry: entry => { types[entry.path.replace(/^\.\//, '')] = entry.type; } });
    for (const name of ['build/Release/libEGL.dylib', 'deps/darwin/libEGL.dylib', 'deps/darwin/libGLESv2.dylib']) assert.equal(types[name], 'File', name);
    assert.equal(Object.keys(types).length, files.length);
});

test('an archive takes the replaced content of a file, not the file on disk', async t => {
    const root = temporary(t);
    const file = plain(root, 'lib/native.node', 'on disk');
    file.content = Buffer.from('replaced');
    const archive = path.join(root, 'out.tgz');
    await writeArchive([file, plain(root, 'lib/other.js', 'other')], root, archive);
    const contents = {};
    await tar.list({ file: archive, onReadEntry: entry => {
        const chunks = [];
        entry.on('data', chunk => chunks.push(chunk));
        entry.on('end', () => { contents[entry.path.replace(/^\.\//, '')] = Buffer.concat(chunks).toString(); });
    } });
    assert.deepEqual(contents, { 'lib/native.node': 'replaced', 'lib/other.js': 'other' });
});
