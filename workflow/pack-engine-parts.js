/**
 * Cut a prepared engine into the parts of engine-parts.json and write them as a download registry:
 *
 *   <output>/index.json                 engine versions and the default one
 *   <output>/<version>/index.json       parts of that engine with size and SHA-256
 *   <output>/<version>/<part>.tgz       one archive per part; machine-specific parts are <part>-<os>-<arch>.tgz
 *
 * Serve the output directory over HTTP, or point COCOS_ENGINE_REGISTRY at it. Nothing is uploaded from here.
 */
'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { pipeline } = require('node:stream/promises');
const { parseArgs } = require('node:util');
const { planSdk } = require('./pack-sdk');
const { readEngineParts, partOf, artifactKey } = require('./engine-parts');
const { resolveEnginePath } = require('./engine-path');
const { machineDirectories, scrubMachinePaths } = require('./build-paths');

const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const writeJson = (file, value) => fsp.writeFile(file, `${JSON.stringify(value, null, 2)}\n`);

async function mapLimit(items, action, concurrency = 8) {
    let cursor = 0;
    const results = new Array(items.length);
    await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
        while (cursor < items.length) {
            const index = cursor++;
            results[index] = await action(items[index]);
        }
    }));
    return results;
}

async function hashFile(file) {
    const hash = crypto.createHash('sha256');
    for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
    return hash.digest('hex');
}

/** Every file of the engine, grouped by the part that owns it. A file no part claims is an error, not a default. */
async function planEngineParts({ root, source }) {
    const catalog = readEngineParts(root);
    const plan = await planSdk({ kind: 'engine', source });
    const groups = new Map(Object.keys(catalog.parts).map(name => [name, []]));
    const unassigned = [];
    for (const file of plan.files) {
        const owner = partOf(catalog, file.path);
        if (owner) groups.get(owner).push(file);
        else unassigned.push(file.path);
    }
    if (unassigned.length) {
        const directories = [...new Set(unassigned.map(file => file.split('/').slice(0, 2).join('/')))].slice(0, 10);
        throw new Error(`engine-parts.json assigns no part to ${unassigned.length} engine files (${directories.join(', ')}). Add them to a part.`);
    }
    return { catalog, plan, groups };
}

/**
 * Identifies the engine the parts were cut from, so parts of different engines are never mixed in one directory.
 * Machine-specific parts are left out: the same engine packed on another machine keeps its revision.
 */
async function engineRevision({ catalog, groups }) {
    const files = [...groups].filter(([name]) => !catalog.parts[name].host).flatMap(([, entries]) => entries);
    const hashes = await mapLimit(files, async file => ({
        path: file.path, bytes: file.bytes,
        sha256: file.content ? crypto.createHash('sha256').update(file.content).digest('hex') : await hashFile(file.source),
    }));
    hashes.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    return `sha256:${crypto.createHash('sha256').update(JSON.stringify(hashes)).digest('hex')}`;
}

/** One gzipped tar of plain files, paths relative to the engine directory. */
async function writeArchive(files, root, archive) {
    const tar = require('tar');
    const unpacked = `${archive}.tar`;
    // Leading ./ keeps names such as @types/... from being read as "@archive" arguments.
    const names = entries => entries.map(file => `./${file.path}`);
    const direct = files.filter(file => !file.content && file.source && path.relative(path.join(root, ...file.path.split('/')), file.source) === '');
    const overlaid = files.filter(file => !direct.includes(file));
    // Links are stored as the files they point to, like the Engine SDK snapshot does.
    // Hard links too: the cache answers every file with a name outside any directory, so each name is written as a
    // plain file. An empty answer would make tar hold back a second name until the first one finishes, which it
    // already has: the archive never completes and the process exits with nothing pending.
    const linkCache = new Map();
    linkCache.get = () => '\0';
    linkCache.set = () => linkCache;
    const options = { file: unpacked, portable: true, follow: true, linkCache };
    if (direct.length) await tar.create({ ...options, cwd: root }, names(direct));
    if (overlaid.length) {
        // Generated files and files that live outside their place in the engine are staged first.
        const overlay = await fsp.mkdtemp(path.join(os.tmpdir(), 'engine-part-'));
        try {
            for (const file of overlaid) {
                const destination = path.join(overlay, ...file.path.split('/'));
                await fsp.mkdir(path.dirname(destination), { recursive: true });
                if (file.content) await fsp.writeFile(destination, file.content, { mode: file.mode });
                else await fsp.copyFile(file.source, destination);
            }
            await (direct.length ? tar.replace : tar.create)({ ...options, cwd: overlay }, names(overlaid));
        } finally {
            await fsp.rm(overlay, { recursive: true, force: true });
        }
    }
    const hash = crypto.createHash('sha256');
    let bytes = 0;
    try {
        await pipeline(fs.createReadStream(unpacked), zlib.createGzip(), async function* (chunks) {
            for await (const chunk of chunks) { hash.update(chunk); bytes += chunk.length; yield chunk; }
        }, fs.createWriteStream(archive));
    } finally {
        await fsp.rm(unpacked, { force: true });
    }
    // The installer refuses anything but plain files; find out here rather than on a user's machine.
    let plain = 0;
    const others = [];
    await tar.list({ file: archive, onReadEntry: entry => { if (entry.type === 'File') plain++; else others.push(`${entry.path} (${entry.type})`); } });
    if (others.length || plain !== files.length) {
        await fsp.rm(archive, { force: true });
        throw new Error(`${path.basename(archive)} holds ${plain} plain files of ${files.length} expected${others.length ? `, and other entries: ${others.slice(0, 5).join(', ')}` : ''}`);
    }
    return { sha256: hash.digest('hex'), bytes };
}

async function packEngineParts(options) {
    const root = options.root || path.join(__dirname, '..');
    const planned = await planEngineParts({ root, source: options.source });
    const { catalog, plan, groups } = planned;
    const requested = options.parts?.length ? options.parts : Object.keys(catalog.parts);
    for (const name of requested) if (!groups.has(name)) throw new Error(`Unknown engine part: ${name}`);
    const { stripped } = await scrubMachinePaths(requested.flatMap(name => groups.get(name)),
        machineDirectories([plan.root, options.source, root]), { what: 'engine parts' });
    const summary = {
        engineVersion: plan.version, output: path.resolve(options.output),
        parts: requested.map(name => {
            const files = groups.get(name);
            return { name, artifact: artifactKey(catalog, name), files: files.length, unpackedBytes: files.reduce((sum, file) => sum + file.bytes, 0) };
        }),
        ...(stripped.length ? { strippedDebugInfo: stripped } : {}),
    };
    if (options.dryRun) return summary;

    summary.revision = await engineRevision(planned);
    const directory = path.join(summary.output, plan.version);
    const indexFile = path.join(directory, 'index.json');
    await fsp.mkdir(directory, { recursive: true });
    const index = fs.existsSync(indexFile) ? readJson(indexFile) : { schemaVersion: 1, engineVersion: plan.version, revision: summary.revision, parts: {} };
    if (index.revision !== summary.revision) {
        throw new Error(`${directory} already holds parts of another build of engine ${plan.version} (${index.revision}); this one is ${summary.revision}. Parts of different builds cannot share a version directory: remove it or use another output.`);
    }
    for (const part of summary.parts) {
        // A part without files (a simulator that was never built, a platform this engine lacks) is simply not published.
        if (!part.files) { part.skipped = 'no files'; continue; }
        const file = `${part.name}${part.artifact === 'any' ? '' : `-${part.artifact}`}.tgz`;
        options.onProgress?.(part);
        const archive = await writeArchive(groups.get(part.name), plan.root, path.join(directory, file));
        Object.assign(part, archive);
        index.parts[part.name] ??= { deps: catalog.parts[part.name].deps, artifacts: {} };
        index.parts[part.name].deps = catalog.parts[part.name].deps;
        index.parts[part.name].artifacts[part.artifact] = { file: `${plan.version}/${file}`, ...archive, files: part.files, unpackedBytes: part.unpackedBytes };
        await writeJson(indexFile, index); // after every archive, so an interrupted run leaves a usable index
    }
    await writeJson(indexFile, index);

    const registryFile = path.join(summary.output, 'index.json');
    const registry = fs.existsSync(registryFile) ? readJson(registryFile) : { schemaVersion: 1, default: plan.version, engines: {} };
    registry.engines[plan.version] = { revision: summary.revision, index: `${plan.version}/index.json` };
    if (options.makeDefault) registry.default = plan.version;
    await writeJson(registryFile, registry);
    summary.default = registry.default;
    return summary;
}

async function main() {
    const { values } = parseArgs({ options: {
        source: { type: 'string' }, output: { type: 'string' }, parts: { type: 'string' },
        default: { type: 'boolean' }, 'dry-run': { type: 'boolean' }, help: { type: 'boolean' },
    } });
    if (values.help) {
        console.log('node workflow/pack-engine-parts.js [--source ENGINE] [--output DIRECTORY] [--parts a,b] [--default] [--dry-run]\n'
            + 'Cuts a prepared engine into the parts of engine-parts.json and writes a download registry.\n'
            + 'Existing archives of the same engine build are kept, so machine-specific parts can be added from another machine with --parts.');
        return;
    }
    const root = path.join(__dirname, '..');
    const megabytes = bytes => `${(bytes / 1048576).toFixed(1)} MB`;
    const summary = await packEngineParts({
        root, source: values.source || resolveEnginePath(root), output: values.output || path.join(root, '.publish', 'engine-registry'),
        parts: values.parts?.split(',').map(name => name.trim()).filter(Boolean), makeDefault: values.default, dryRun: values['dry-run'],
        onProgress: part => console.error(`[engine parts] ${part.name}: ${part.files} files, ${megabytes(part.unpackedBytes)}`),
    });
    console.log(JSON.stringify(summary, null, 2));
}

if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { packEngineParts, planEngineParts, writeArchive };
