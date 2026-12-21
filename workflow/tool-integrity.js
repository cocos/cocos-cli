'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// Preserve sorted traversal order while hashing a bounded number of files at once.
async function inventory(root, include) {
    const files = [];
    async function walk(directory) {
        const entries = await fs.promises.readdir(directory, { withFileTypes: true });
        entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
        for (const entry of entries) {
            const file = path.join(directory, entry.name);
            const relative = path.relative(root, file).split(path.sep).join('/');
            if (include && !entry.isDirectory() && !include(relative)) continue;
            if (entry.isSymbolicLink()) {
                const target = await fs.promises.readlink(file);
                const resolved = path.resolve(directory, target);
                if (path.isAbsolute(target) || !resolved.startsWith(path.resolve(root) + path.sep)) throw Error('Tool link escapes its directory: ' + relative);
                files.push({ path: relative, link: target });
            } else if (entry.isDirectory()) await walk(file);
            else if (entry.isFile()) files.push({ path: relative });
            else throw Error('Unsupported tool file: ' + relative);
        }
    }
    if (!(await fs.promises.lstat(root)).isDirectory()) throw Error('Tool must be a real directory');
    await walk(root);
    let cursor = 0;
    const workers = Array.from({ length: Math.min(12, files.length) }, async () => {
        while (cursor < files.length) {
            const entry = files[cursor++];
            if (entry.link) continue;
            const file = path.join(root, entry.path);
            const stat = await fs.promises.lstat(file);
            if (!stat.isFile()) throw Error('Invalid tool file: ' + entry.path);
            const hash = crypto.createHash('sha256');
            if (stat.size <= 1024 * 1024) hash.update(await fs.promises.readFile(file));
            else for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
            Object.assign(entry, { size: stat.size, mode: stat.mode & 0o777, sha256: hash.digest('hex') });
        }
    });
    const results = await Promise.allSettled(workers);
    const failed = results.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
    if (!files.some(file => file.sha256 && file.size > 0)) throw Error('Tool directory contains no nonempty files');
    return files;
}

// The checkout is the trust boundary. Checking only the final component misses
// an intermediate junction such as static -> another workspace.
function assertToolDirectory(projectRoot, directory) {
    const root = path.resolve(projectRoot);
    const relative = path.relative(root, path.resolve(directory));
    if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
        throw Error('Invalid tool destination: ' + directory);
    }
    let current = root;
    for (const part of relative.split(path.sep)) {
        current = path.join(current, part);
        const stat = fs.lstatSync(current, { throwIfNoEntry: false });
        if (!stat) break;
        if (stat.isSymbolicLink() || !stat.isDirectory()) throw Error('Unsafe tool directory: ' + current);
    }
}

function inventoryDigest(files) {
    return crypto.createHash('sha256').update(JSON.stringify(files)).digest('hex');
}

async function installedDigest(directory, include) {
    return inventoryDigest(await inventory(directory, include));
}

// Verify every source file, even those omitted from the package. Reuse its
// hashes and traversal order to describe the shipped subset without more I/O.
async function verifiedInstalledDigest(directory, tool, record, include) {
    if (record?.url !== tool.url || record.sha256 !== tool.sha256 || !record.installedSha256) return;
    let files;
    try { files = await inventory(directory); }
    catch { return; }
    if (inventoryDigest(files) !== record.installedSha256) return;
    if (!include) return record.installedSha256;
    const shipped = files.filter(file => include(file.path));
    if (shipped.length === files.length) return record.installedSha256;
    if (shipped.some(file => file.size > 0)) return inventoryDigest(shipped);
}

async function matchesInstallation(directory, tool, record) {
    return Boolean(await verifiedInstalledDigest(directory, tool, record));
}

function writeManifest(file, contents) {
    const temp = file + '.' + crypto.randomUUID() + '.tmp';
    try {
        fs.writeFileSync(temp, contents, { flag: 'wx' });
        fs.renameSync(temp, file);
    } finally {
        fs.rmSync(temp, { force: true });
    }
}

module.exports = { assertToolDirectory, inventory, installedDigest, verifiedInstalledDigest, matchesInstallation, writeManifest };
