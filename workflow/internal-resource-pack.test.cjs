// node --test workflow/internal-resource-pack.test.cjs
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createHash } = require('node:crypto');
const { publish, install } = require('./internal-resource-pack.cjs');

function fixture(t) {
    const root = fs.mkdtempSync(join(tmpdir(), 'sdk-internal-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const src = join(root, 'source');
    const dest = join(root, 'dest');
    const archive = join(root, 'archive');
    const build = 'a'.repeat(64);
    const library = join(src, 'library');
    fs.mkdirSync(join(src, 'assets'), { recursive: true });
    fs.mkdirSync(library);
    const input = join(src, 'assets', 'hello');
    fs.writeFileSync(input, 'test');
    fs.utimesSync(input, 1, 1);
    const version = '1.0.1';
    fs.writeFileSync(join(library, '.internal'), JSON.stringify({ version }));
    fs.writeFileSync(join(library, '.internal-info.json'), JSON.stringify({
        version, map: { hello: { time: fs.statSync(input).mtimeMs } },
    }));
    return { src, dest, archive, build, input };
}

test('private installs rebase timestamps and do not alter source or sibling', t => {
    const { src, dest, archive, build, input } = fixture(t);
    const { sha256 } = publish(src, archive, build);
    install(archive, dest, build, sha256);
    install(archive, dest + '2', build, sha256);
    const file = join(dest, 'assets/hello');
    const info = JSON.parse(fs.readFileSync(join(dest, 'library/.internal-info.json')));
    assert.equal(info.map.hello.time, fs.statSync(file).mtimeMs);
    fs.writeFileSync(file, 'changed');
    assert.equal(fs.readFileSync(input, 'utf8'), 'test');
    assert.equal(fs.readFileSync(join(dest + '2', 'assets/hello'), 'utf8'), 'test');
    assert.throws(() => install(archive, dest, build, sha256));
    assert.equal(fs.readFileSync(file, 'utf8'), 'changed');
});

test('refuses stale build, stale timestamps and truncated archive', t => {
    const { src, dest, archive, build, input } = fixture(t);
    const { sha256 } = publish(src, archive, build);
    assert.throws(() => install(archive, dest, 'b'.repeat(64), sha256), /Stale SDK/);
    fs.truncateSync(archive, 10);
    assert.throws(() => install(archive, dest, build, sha256), /Corrupt/);
    fs.utimesSync(input, 100, 100);
    assert.throws(() => publish(src, archive + '.new', build), /Stale internal/);
    assert(!fs.existsSync(dest));
});

test('rejects escaping paths even when a digest is supplied; cleans stage', t => {
    const { src, dest, archive, build } = fixture(t);
    publish(src, archive, build);
    const bytes = fs.readFileSync(archive, 'utf8').replace('assets/hello', 'assets/../../outside');
    fs.writeFileSync(archive, bytes);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    assert.throws(() => install(archive, dest, build, sha256), /Invalid path/);
    assert(!fs.existsSync(dest));
    assert.deepEqual(fs.readdirSync(join(dest, '..')).sort(), ['archive', 'source']);
});
