/**
 * Cut a prepared engine into the parts of engine-parts.json and write them as a download registry:
 *
 *   <output>/index.json                 engine versions and the default one
 *   <output>/<version>/index.json       parts of that engine with size and SHA-256
 *   <output>/<version>/<part>[-<os>-<arch>]-<hash>.tgz
 *                                       one archive per part (machine-specific parts per OS and CPU), named by content,
 *                                       so a repack never touches an archive the published index still points to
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
const { readEngineParts, catalogDigest, partOf, artifactKey, resolvePartOrder, withDirectoryLock, lockRecoveryHint } = require('./engine-parts');
const { PORTABLE_PUBLISHER, publishesPortable } = require('./publish-portable');
const { resolveEnginePath } = require('./engine-path');
const { readGitCommit, hasGitChanges } = require('./utils');

const { SIMULATOR_BUILD_DEPENDENCIES, missingSimulatorDependencies, supplementSimulatorDependencies, planSdk, validateEngineOutputs } = require('./pack-sdk');

const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
/** Replace the file in one step: a reader sees the old content or the new, never half of it. */
async function writeJson(file, value) {
    const temporary = `${file}.${crypto.randomUUID()}.tmp`;
    try {
        await fsp.writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`);
        await fsp.rename(temporary, file);
    } finally {
        await fsp.rm(temporary, { force: true });
    }
}

/** One publisher at a time reads, merges and writes the registry's indexes. Archives are written outside the lock. */
function withPublishLock(output, action, timeoutMs = 10 * 60 * 1000) {
    return withDirectoryLock(path.join(output, '.publish.lock'), action, {
        timeoutMs, pollMs: 50,
        onWait: owner => console.error(`[engine parts] waiting for another publisher${owner ? ` (pid ${owner.pid} on ${owner.host})` : ''} to finish updating the registry index`),
        timeoutMessage: owner => `Timed out waiting for another publisher${owner ? ` (pid ${owner.pid} on ${owner.host})` : ''} to update the registry index in ${output}.${lockRecoveryHint(owner)}`,
    });
}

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

const SOURCE_MAP_URL = /(\/\/[#@] sourceMappingURL=)(?:file:\/\/\/?|[A-Za-z]:[\\/]|\/)[^\s]*?([^\\/\s]+\.map)(\s*)$/;

/**
 * The compiler that builds the browser and editor bundles writes the absolute location of the build machine into them
 * (`sourceMappingURL=file:///<build dir>/bundled/index.js.map`). The map sits next to the bundle, so the file name is the portable
 * form: the same engine built in two directories gets one revision, and an installed bundle finds its map wherever the engine lives.
 */
async function portableSourceMaps(files) {
    const candidates = files.filter(file => !file.content && file.source && /^bin\/\.cache\/dev-cli\/.+\.js$/.test(file.path));
    await mapLimit(candidates, async file => {
        const handle = await fsp.open(file.source, 'r');
        let tail;
        try {
            const length = Math.min(file.bytes, 2048);
            const buffer = Buffer.alloc(length);
            await handle.read(buffer, 0, length, file.bytes - length);
            tail = buffer.toString('latin1');
        } finally {
            await handle.close();
        }
        if (!tail.includes('sourceMappingURL=')) return;
        const text = await fsp.readFile(file.source, 'utf8');
        const expected = `${path.posix.basename(file.path)}.map`;
        const normalized = text.replace(SOURCE_MAP_URL, (match, prefix, name, trailing) => name === expected ? `${prefix}${name}${trailing}` : match);
        if (normalized === text) return;
        file.content = Buffer.from(normalized);
        file.bytes = file.content.length;
    });
    // QuickCompiler also writes the absolute bundle path into the map's `file` field.
    const maps = files.filter(file => !file.content && file.source && /^bin\/\.cache\/dev-cli\/.+\.js\.map$/.test(file.path));
    await mapLimit(maps, async file => {
        let parsed;
        try {
            parsed = JSON.parse(await fsp.readFile(file.source, 'utf8'));
        } catch {
            return;
        }
        if (!parsed || typeof parsed !== 'object' || typeof parsed.file !== 'string' || !parsed.file) return;
        const portable = path.posix.basename(parsed.file.replace(/\\/g, '/'));
        if (parsed.file === portable) return;
        parsed.file = portable;
        file.content = Buffer.from(`${JSON.stringify(parsed)}\n`);
        file.bytes = file.content.length;
    });
}

/** Every file of the engine, grouped by the part that owns it. A file no part claims is an error, not a default. */
async function planEngineParts({ root, source, dependencySource }) {
    const catalog = readEngineParts(root);
    const plan = await planSdk({ kind: 'engine', source, extraDependencies: SIMULATOR_BUILD_DEPENDENCIES });
    if (dependencySource && missingSimulatorDependencies(plan).length) {
        await supplementSimulatorDependencies(plan, await dependencySource());
    }
    await portableSourceMaps(plan.files);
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
 * Each file is listed with the part that owns it: a file moved to another part changes what an installed part holds.
 * Machine-specific parts are left out: the same engine packed on another machine keeps its revision.
 */
async function engineRevision({ catalog, groups }) {
    const files = [...groups].filter(([name]) => !catalog.parts[name].host).flatMap(([name, entries]) => entries.map(file => ({ file, part: name })));
    const hashes = await mapLimit(files, async ({ file, part }) => ({
        path: file.path, part, bytes: file.bytes,
        sha256: file.content ? crypto.createHash('sha256').update(file.content).digest('hex') : await hashFile(file.source),
    }));
    hashes.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    return `sha256:${crypto.createHash('sha256').update(JSON.stringify(hashes)).digest('hex')}`;
}

/**
 * The commit the engine was built from, when that is certain: read from a snapshot's engine-sdk.json, or from the checkout itself.
 * Undefined for an engine with local changes or without git, which only its files can identify.
 */
function engineCommit(source) {
    const manifest = path.join(source, 'engine-sdk.json');
    try {
        if (fs.existsSync(manifest)) {
            const { commitId, sourceDirty } = readJson(manifest);
            return !sourceDirty && /^[a-f0-9]{40}$/.test(commitId) ? commitId : undefined;
        }
        const commit = readGitCommit(source);
        return commit && !hasGitChanges(source) ? commit : undefined;
    } catch {
        return undefined;
    }
}

/** What a version records about the build it holds. Every publisher that adds to the version is held to it. */
const buildIdentity = (catalog, commit) => ({ ...(commit ? { engineCommit: commit } : {}), catalog: catalogDigest(catalog) });

/**
 * The revision to publish under when the version is already in the registry, after checking that this run publishes the same build.
 *
 * The cut of the engine and the engine commit are checked for every publisher, the one that republishes portable parts included:
 * a version whose index says one thing while some of its archives were made from another cannot be added to by anybody afterwards.
 *
 * A run that adds only machine-specific parts publishes none of the portable files, and its copy of them is not the same bytes on
 * every machine (a checkout that converts line endings, a rebuild), so they are not hashed again when the engine commit says
 * both machines built the same source. That goes by what the run publishes, not by the machine it runs on: a second Mac adding
 * its own parts is such a run too. A run that publishes portable parts is identified by the files it publishes, and so is any run
 * when there is no commit on both sides.
 */
async function publishedRevision(planned, index, directory, { commit, portable }) {
    const { plan } = planned;
    const from = index.builtFrom ?? {};
    if (from.catalog && from.catalog !== catalogDigest(planned.catalog)) {
        throw new Error(`engine-parts.json here cuts the engine differently from the one engine ${plan.version} in ${directory} was published with. `
            + `Parts cut in different ways cannot share a version: add to it with the cocos-cli commit that published it, or remove ${directory} (or use another output) to publish the version again.`);
    }
    if (from.engineCommit && commit && commit !== from.engineCommit) {
        throw new Error(`${directory} holds engine ${plan.version} built from commit ${from.engineCommit}; the engine in ${plan.root} is at ${commit}. Add to this version from the same engine commit.`);
    }
    if (!portable && from.engineCommit && commit) return index.revision;
    const revision = await engineRevision(planned);
    if (revision !== index.revision) {
        const why = portable
            ? `The portable parts of a version come from one build${from.engineCommit && commit ? ` (both are at engine commit ${commit}, so this is a rebuild whose files differ)` : ''}: remove ${directory} or use another output to publish the version again.`
            : from.engineCommit
                ? `It was published from engine commit ${from.engineCommit}; the engine in ${plan.root} has local changes or is not a git checkout, so its files were compared instead and they differ.`
                : 'It records no engine commit (its portable parts came from an engine with local changes or without git), so the files were compared instead and they differ: a checkout that converts line endings, or a rebuild, is enough for that. Publish the portable parts from a clean git checkout to have machines matched by commit.';
        throw new Error(`${directory} already holds parts of another build of engine ${plan.version} (${index.revision}); this one is ${revision}. ${why}`);
    }
    return index.revision;
}

/** The files each simulator marker speaks for. The compiled simulator is built and assembled under native/simulator; its marker sits in Release. */
const SIMULATOR_OUTPUT = { 'bin/simulator': ['bin/simulator/', 'bin/native-preview/'], 'native/simulator/Release': ['native/simulator/'] };

/**
 * Simulator output is ignored by git and stays where it is when another commit is checked out, so neither a clean checkout nor
 * the portable files say which build it belongs to. Its own marker does, and a build writes it last, after removing the old one first:
 * output without a marker comes from a build that did not finish. The marker has to name the engine version and the machine,
 * which is what the index will say about the archive, and the commit when the version records one.
 */
function checkSimulatorOutput(root, files, { commit, version }) {
    for (const [directory] of require('./pack-sdk').simulatorDirectories) {
        if (!files.some(file => (SIMULATOR_OUTPUT[directory] ?? [`${directory}/`]).some(prefix => file.path.startsWith(prefix)))) continue;
        const relative = `${directory}/simulator-artifact.json`;
        const file = path.join(root, relative);
        if (!fs.existsSync(file)) throw new Error(`Simulator output in ${root} has no ${relative}, which a finished simulator build leaves there. Rebuild the simulator.`);
        const marker = readJson(file);
        if (marker.engineVersion !== version || marker.platform !== process.platform || marker.arch !== process.arch) {
            throw new Error(`Simulator output in ${root} is not a build of engine ${version} for ${process.platform}-${process.arch}: ${relative} records engine ${marker.engineVersion} for ${marker.platform}-${marker.arch}. Rebuild the simulator.`);
        }
        if (commit && marker.commitId !== commit) {
            throw new Error(`Simulator output in ${root} was built from ${marker.commitId ? `engine commit ${marker.commitId}` : 'an engine with local changes'}, according to ${relative}; engine ${version} is published from commit ${commit}. Rebuild the simulator.`);
        }
    }
}

/**
 * One gzipped tar of plain files, paths relative to the engine directory, written under a name made of its content hash.
 * Nothing that exists is overwritten, so the archive an index already lists stays whole while a new one is written.
 */
async function writeArchive(files, root, directory, baseName, { standalone = false } = {}) {
    const tar = require('tar');
    const archive = path.join(directory, `.${baseName}-${crypto.randomUUID()}.tgz.tmp`);
    const unpacked = `${archive}.tar`;
    // Leading ./ keeps names such as @types/... from being read as "@archive" arguments.
    const names = entries => entries.map(file => `./${file.path}`);
    // Files sharing an inode with another file would be stored as hard-link entries; those are staged as copies, which are plain files.
    const direct = [];
    const overlaid = [];
    for (const file of files) {
        const inPlace = file.source && !file.content && !(file.nlink > 1)
            && path.relative(path.join(root, ...file.path.split('/')), file.source) === '';
        (inPlace ? direct : overlaid).push(file);
    }
    // Links are stored as the files they point to, like the Engine SDK snapshot does.
    const options = { portable: true, follow: true };
    // The standalone installer compares archive hashes when adding parts to an existing engine.
    if (standalone) options.mtime = new Date('1985-10-26T08:15:00.000Z');
    const hash = crypto.createHash('sha256');
    let bytes = 0;
    try {
        let input;
        if (!overlaid.length) {
            // Avoid writing and reading a second, uncompressed copy of the whole part.
            input = tar.create({ ...options, cwd: root }, names(direct));
        } else {
            if (direct.length) await tar.create({ ...options, file: unpacked, cwd: root }, names(direct));
            // Generated files and files that live outside their place in the engine are staged first.
            const overlay = await fsp.mkdtemp(path.join(os.tmpdir(), 'engine-part-'));
            try {
                for (const file of overlaid) {
                    const destination = path.join(overlay, ...file.path.split('/'));
                    await fsp.mkdir(path.dirname(destination), { recursive: true });
                    if (file.content) await fsp.writeFile(destination, file.content, { mode: file.mode });
                    else await fsp.copyFile(file.source, destination);
                }
                await (direct.length ? tar.replace : tar.create)({ ...options, file: unpacked, cwd: overlay }, names(overlaid));
            } finally {
                await fsp.rm(overlay, { recursive: true, force: true });
            }
            input = fs.createReadStream(unpacked);
        }
        await pipeline(input, zlib.createGzip(), async function* (chunks) {
            for await (const chunk of chunks) { hash.update(chunk); bytes += chunk.length; yield chunk; }
        }, fs.createWriteStream(archive));
        // The installer refuses anything but plain files; find out here rather than on a user's machine.
        let plain = 0;
        const others = [];
        await tar.list({ file: archive, onReadEntry: entry => { if (entry.type === 'File') plain++; else others.push(`${entry.path} (${entry.type})`); } });
        if (others.length || plain !== files.length) {
            throw new Error(`${baseName} holds ${plain} plain files of ${files.length} expected${others.length ? `, and other entries: ${others.slice(0, 5).join(', ')}` : ''}`);
        }
    } catch (error) {
        await fsp.rm(archive, { force: true });
        throw error;
    } finally {
        if (overlaid.length) await fsp.rm(unpacked, { force: true });
    }
    const sha256 = hash.digest('hex');
    const file = `${baseName}-${sha256.slice(0, 16)}.tgz`;
    await fsp.rename(archive, path.join(directory, file));
    return { file, sha256, bytes };
}

function assertEnginePartsSource(source) {
    if (fs.existsSync(path.join(source, 'engine-sdk.json')) || fs.existsSync(path.join(source, '.engine-parts', 'engine.json'))) {
        throw new Error('Engine npm parts require an engine source checkout. Configure enginePath in config.local.json: ' + source);
    }
}

// Only release snapshots that have passed SDK verification may take this path.
async function planVerifiedSdkParts({ root, snapshot, receipt, dependencySource }) {
    const commit = engineCommit(snapshot);
    if (!commit || commit !== receipt.commitId) throw new Error('Engine SDK has no matching source commit');
    const planned = await planEngineParts({ root, source: snapshot, dependencySource });
    checkSimulatorOutput(snapshot, planned.plan.files, { commit, version: receipt.version });
    return planned;
}

async function packEngineParts(options) {
    const root = options.root || path.join(__dirname, '..');
    const standalone = options.standalone === true;
    if (standalone && !options.sdkParts) assertEnginePartsSource(options.source);
    const planned = options.sdkParts ?? await planEngineParts({ root, source: options.source });
    const { catalog, plan, groups } = planned;
    if (standalone) {
        const missing = missingSimulatorDependencies(plan);
        if (missing.length) throw new Error(`Missing simulator build dependencies: ${missing.join(', ')}. Run npm run install:engine.`);
    }
    const requested = options.parts?.length ? options.parts : Object.keys(catalog.parts);
    for (const name of requested) if (!groups.has(name)) throw new Error(`Unknown engine part: ${name}`);
    const summary = {
        engineVersion: plan.version, output: path.resolve(options.output),
        parts: requested.map(name => {
            const files = groups.get(name);
            return { name, artifact: artifactKey(catalog, name), files: files.length, unpackedBytes: files.reduce((sum, file) => sum + file.bytes, 0) };
        }),
        // node_modules has no marker of the build it belongs to. What can be told is whether it fits what the engine asks for:
        // dependencies left from another commit show up here.
        dependencyWarnings: plan.graph.warnings,
    };
    if (options.dryRun) return summary;

    const publishAny = publishesPortable(options);
    const directory = path.join(summary.output, plan.version);
    const indexFile = path.join(directory, 'index.json');
    const willPublish = part => part.files > 0 && (part.artifact !== 'any' || publishAny);
    const portable = summary.parts.some(part => part.artifact === 'any' && willPublish(part));
    const published = (index, name) => Object.keys(index?.parts?.[name]?.artifacts ?? {}).length > 0;

    // Everything that can refuse this run is checked before it writes its first file.
    // An engine is installed from its base parts, so a version starts with them: nothing else is published before they are.
    const base = resolvePartOrder(catalog, catalog.base);
    const existing = fs.existsSync(indexFile) ? readJson(indexFile) : undefined;
    if (existing && (standalone || existing.standalone)) throw new Error(`Standalone engine parts require a fresh output directory: ${directory}`);
    const lacking = base.filter(name => !published(existing, name) && !summary.parts.some(part => part.name === name && willPublish(part)));
    if (lacking.length) {
        const portable = lacking.filter(name => artifactKey(catalog, name) === 'any');
        throw new Error(`Engine ${plan.version} in ${summary.output} has no ${lacking.join(', ')} yet, and an engine cannot be installed without ${lacking.length > 1 ? 'them' : 'it'}. `
            + (portable.length && !publishAny
                ? `Portable parts are published from ${PORTABLE_PUBLISHER}: publish there first, then add the parts of this machine.`
                : `Publish ${lacking.length > 1 ? 'them' : 'it'} first, or in the same run.`));
    }
    const commit = engineCommit(plan.root);
    // Skipping the simulator build may leave only the executable or only the runtime.
    // An absent part is optional, but a published standalone part must be usable as installed.
    if (standalone && summary.parts.some(part => part.name === 'simulator' && willPublish(part))) {
        validateEngineOutputs(plan.root, plan.version, false, { files: plan.files, commitId: commit });
    }
    // A release ZIP is self-contained and never merges into the multi-publisher registry.
    if (!standalone) summary.revision = existing ? await publishedRevision(planned, existing, directory, { commit, portable }) : await engineRevision(planned);
    const identity = standalone ? { standalone: true } : { revision: summary.revision };
    // What the version is held to: what its index records, or what this run records when it is the first to publish the version.
    const builtFrom = existing ? existing.builtFrom ?? {} : buildIdentity(catalog, commit);
    for (const part of summary.parts) {
        if (willPublish(part)) checkSimulatorOutput(plan.root, groups.get(part.name), { commit: builtFrom.engineCommit ?? commit, version: plan.version });
    }
    await fsp.mkdir(directory, { recursive: true });

    /** Read, merge and write the version index while no other publisher does the same. */
    const locked = action => withPublishLock(summary.output, action, options.lockTimeoutMs);
    const updateIndex = change => locked(async () => {
        const index = fs.existsSync(indexFile) ? readJson(indexFile) : { schemaVersion: 1, engineVersion: plan.version, ...identity, builtFrom, parts: {} };
        // The checks above read the index before the lock was taken. Another publisher may have created or replaced the version since.
        if (index.standalone !== identity.standalone || index.revision !== summary.revision || JSON.stringify(index.builtFrom ?? {}) !== JSON.stringify(builtFrom)) {
            throw new Error(`${directory} already holds parts of another build of engine ${plan.version} (${index.revision}); this one is ${summary.revision}. Parts of different builds cannot share a version directory: remove it or use another output.`);
        }
        const superseded = change(index);
        await writeJson(indexFile, index);
        return superseded;
    });
    await updateIndex(() => undefined); // fail before any archive is written when the directory holds another build

    // Base parts first: a run that stops half way has published what the rest needs, never the other way round.
    const ordered = [...summary.parts].sort((a, b) => Number(base.includes(b.name)) - Number(base.includes(a.name)));
    for (const part of ordered) {
        // A part without files (a simulator that was never built, a platform this engine lacks) is simply not published.
        if (!part.files) { part.skipped = 'no files'; continue; }
        // any is published from macOS only; other machines only add host-specific parts.
        if (part.artifact === 'any' && !publishAny) {
            part.skipped = `portable archives are published from ${PORTABLE_PUBLISHER} only`;
            continue;
        }
        const baseName = `${part.name}${part.artifact === 'any' ? '' : `-${part.artifact}`}`;
        options.onProgress?.(part);
        const archive = await writeArchive(groups.get(part.name), plan.root, directory, baseName, { standalone });
        Object.assign(part, archive);
        // The index changes only now that the archive is whole, so an interrupted run leaves the index as it was.
        await updateIndex(index => {
            // The archive was written outside the lock. A version directory that was removed and published again in the meantime
            // passes the check above when it holds the same build, but the archive went with the old directory.
            if (!fs.existsSync(path.join(directory, archive.file))) {
                throw new Error(`${directory} was removed while this run was publishing ${part.name}, and the archive went with it. Run again.`);
            }
            const entry = index.parts[part.name] ??= { deps: catalog.parts[part.name].deps, artifacts: {} };
            entry.deps = catalog.parts[part.name].deps;
            entry.artifacts[part.artifact] = { file: `${plan.version}/${archive.file}`, sha256: archive.sha256, bytes: archive.bytes, files: part.files, unpackedBytes: part.unpackedBytes };
        });
        // Keep superseded content-addressed archives on disk. Clients that already read the old
        // index may still be downloading them, and concurrent publishers must not delete an
        // archive another publish just put back into the live index. Cleanup is a separate step.
    }

    // Clients find a version through the registry index, so it is listed there, and can become the default, only once its base parts are.
    const registryFile = path.join(summary.output, 'index.json');
    const registry = await locked(async () => {
        const index = readJson(indexFile);
        const missing = base.filter(name => !published(index, name));
        if (missing.length) throw new Error(`Engine ${plan.version} in ${summary.output} lost its base part ${missing.join(', ')} while this run was publishing; it is not added to the registry index.`);
        const current = fs.existsSync(registryFile) ? readJson(registryFile) : { schemaVersion: 1, default: plan.version, engines: {} };
        current.engines[plan.version] = { ...identity, index: `${plan.version}/index.json` };
        if (options.makeDefault) current.default = plan.version;
        await writeJson(registryFile, current);
        return current;
    });
    summary.default = registry.default;
    return summary;
}

async function main() {
    const { values } = parseArgs({ options: {
        source: { type: 'string' }, output: { type: 'string' }, parts: { type: 'string' },
        default: { type: 'boolean' }, 'publish-any': { type: 'boolean' }, 'dry-run': { type: 'boolean' }, help: { type: 'boolean' },
    } });
    if (values.help) {
        console.log('node workflow/pack-engine-parts.js [--source ENGINE] [--output DIRECTORY] [--parts a,b] [--default] [--publish-any] [--dry-run]\n'
            + 'Cuts a prepared engine into the parts of engine-parts.json and writes a download registry.\n'
            + 'Existing archives of the same engine build are kept, so machine-specific parts can be added from another machine with --parts.\n'
            + `Portable (any) parts are published from ${PORTABLE_PUBLISHER} only; other machines add host-specific parts. --publish-any overrides that.\n`
            + 'A version starts with its base parts, and records the engine commit and the cut of engine-parts.json it was published with: every later publisher must match both.\n'
            + 'A run that adds only machine-specific parts then publishes under the revision already in the index; without a commit on both sides the files are compared instead.\n'
            + 'Simulator output must carry the marker of a finished build for this engine version and this machine, from that commit when the version records one.\n'
            + 'Archives are named by content and the indexes are replaced in one step, so a run that stops half way leaves the registry usable; publishers can run at the same time.\n'
            + 'Superseded archives are kept on disk so in-flight downloads and concurrent publishes stay valid; clean them up separately.');
        return;
    }
    const root = path.join(__dirname, '..');
    const megabytes = bytes => `${(bytes / 1048576).toFixed(1)} MB`;
    const summary = await packEngineParts({
        root, source: values.source || resolveEnginePath(root), output: values.output || path.join(root, '.publish', 'engine-registry'),
        parts: values.parts?.split(',').map(name => name.trim()).filter(Boolean), makeDefault: values.default, dryRun: values['dry-run'],
        publishAny: values['publish-any'] || undefined,
        onProgress: part => console.error(`[engine parts] ${part.name}: ${part.files} files, ${megabytes(part.unpackedBytes)}`),
    });
    for (const warning of summary.dependencyWarnings) console.error(`[engine parts] installed dependency does not match what the engine asks for: ${warning}`);
    console.log(JSON.stringify(summary, null, 2));
}

if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { assertEnginePartsSource, planVerifiedSdkParts, packEngineParts, planEngineParts, writeArchive };
