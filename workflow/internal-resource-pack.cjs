// Publish after a successful built-in import. Install into a fresh private
// engine/editor before launching the host. Build ID and pack checksum must
// come from the trusted SDK manifest, never from the archive being installed.
// node workflow/internal-resource-pack.cjs publish EDITOR ARCHIVE BUILD_SHA256
// node workflow/internal-resource-pack.cjs install ARCHIVE EDITOR BUILD_SHA256 ARCHIVE_SHA256
'use strict';
const fs = require('node:fs');
const { join, dirname, resolve } = require('node:path');
const { createHash } = require('node:crypto');
const assert = require('node:assert/strict');

const schema = '1.0.1';
const maxBytes = 256 * 1024 * 1024;
const identity = build => {
    assert.match(build, /^[0-9a-f]{64}$/);
    return [1, schema, process.platform, process.arch, process.version, build];
};
function safe(name) {
    assert(typeof name === 'string' && name.split('/').every(part =>
        part && !/[\\:\x00-\x1f<>?"*|]|[. ]$/.test(part) &&
        !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)), 'Invalid path');
    return name;
}
function validate(editor, rebase) {
    const library = join(editor, 'library');
    const file = join(library, '.internal-info.json');
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(data.version, schema);
    assert.equal(JSON.parse(fs.readFileSync(join(library, '.internal'), 'utf8')).version, schema);
    const names = Object.keys(data.map);
    assert(names.length > 0);
    for (const name of names) {
        const stamp = fs.statSync(join(editor, 'assets', safe(name))).mtimeMs;
        if (rebase) data.map[name].time = stamp;
        else assert.equal(data.map[name].time, stamp, 'Stale internal resource ' + name);
    }
    if (rebase) fs.writeFileSync(file, JSON.stringify(data, null, 2));
    return names.length;
}
function publish(editor, archive, build) {
    const version = identity(build);
    const files = [];
    const payload = [];
    let size = 0;
    function visit(name) {
        const path = join(editor, safe(name));
        const stat = fs.lstatSync(path);
        if (stat.isDirectory()) {
            files.push([name, null]);
            for (const leaf of fs.readdirSync(path).sort()) visit(name + '/' + leaf);
        } else {
            assert(stat.isFile(), 'Refuse links and special files');
            size += stat.size;
            assert(size <= maxBytes);
            const bytes = fs.readFileSync(path);
            assert.equal(bytes.length, stat.size);
            files.push([name, bytes.length]);
            payload.push(bytes);
        }
    }
    visit('assets');
    visit('library');
    const timestamps = validate(editor, false);
    const header = Buffer.from(JSON.stringify({ version, timestamps, files }) + '\n');
    assert(header.length + size <= maxBytes);
    const data = Buffer.concat([header, ...payload]);
    fs.writeFileSync(archive, data, { flag: 'wx' });
    return { build, sha256: createHash('sha256').update(data).digest('hex'), bytes: data.length, files: payload.length, timestamps };
}
function install(archive, editor, build, sha256) {
    const version = identity(build);
    assert(!fs.existsSync(editor), 'Private editor directory must be new');
    const stat = fs.lstatSync(archive);
    assert(stat.isFile() && stat.size <= maxBytes);
    const data = fs.readFileSync(archive);
    assert.equal(createHash('sha256').update(data).digest('hex'), sha256, 'Corrupt package');
    const end = data.indexOf(10);
    assert(end > 0);
    const manifest = JSON.parse(data.toString('utf8', 0, end));
    assert.deepEqual(manifest.version, version, 'Stale SDK build');
    let offset = end + 1;
    const parent = dirname(resolve(editor));
    fs.mkdirSync(parent, { recursive: true });
    const stage = fs.mkdtempSync(join(parent, '.internal-'));
    try {
        for (const [name, size] of manifest.files) {
            const path = join(stage, safe(name));
            assert(['assets', 'library'].includes(name.split('/')[0]));
            if (size === null) fs.mkdirSync(path);
            else {
                assert(Number.isSafeInteger(size) && size >= 0 && offset + size <= data.length);
                fs.writeFileSync(path, data.subarray(offset, offset + size), { flag: 'wx' });
                offset += size;
            }
        }
        assert.equal(offset, data.length);
        const timestamps = validate(stage, true);
        assert.equal(timestamps, manifest.timestamps);
        assert(!fs.existsSync(editor));
        fs.renameSync(stage, editor);
        return { editor, timestamps, bytes: data.length };
    } finally {
        fs.rmSync(stage, { recursive: true, force: true });
    }
}
module.exports = { publish, install };
if (require.main === module) {
    const [op, ...args] = process.argv.slice(2);
    assert((op === 'publish' && args.length === 3) || (op === 'install' && args.length === 4));
    console.log(JSON.stringify(module.exports[op](...args)));
}
