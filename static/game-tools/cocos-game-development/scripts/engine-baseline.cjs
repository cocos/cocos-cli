'use strict';

const path = require('node:path');
const { realPath, resolveExecutable } = require('./engine-selection.cjs');
const { gameBoundary, git, sourcePath } = require('./engine-sources.cjs');

const SEEDS = {
    engine: 'ec635d169bfb55342838a595116fa5b5f455c269',
    bundled_engine: 'ff0f46ff81c3b5c5fd7f2c9603a88a1f5ef3f0d5',
    cli: 'f82abe5fde1bbf123d2abdddf8b23ece02b91b7b',
};

function comparablePath(label, relative) {
    if (!sourcePath(label, relative)) return false;
    const parts = relative.split('/');
    if (['bin', 'dist', 'build', 'builds', 'temp', 'library', 'coverage'].includes(parts[0])) return false;
    if (label === 'cli' && relative.startsWith('packages/') && relative.includes('/dist/')) return false;
    return !parts.includes('distributions') && !/\.(tgz|tar|gz|7z|dmg|apk|ipa|rpk|map)$/i.test(relative);
}

function seedKey(label, root, sources) {
    const bundled = sources.cli?.root && root === realPath(path.join(sources.cli.root, 'packages/engine'));
    return label === 'engine' && (bundled || (path.basename(root) === 'engine'
        && path.basename(path.dirname(root)) === 'packages')) ? 'bundled_engine' : label;
}

function seedBaseline(files, sources, seeds = SEEDS) {
    const before = { ...files };
    const origins = structuredClone(sources);
    const comparable = [];
    if (!resolveExecutable('git')) return { files: before, sources: origins, comparable };
    for (const label of ['engine', 'cli']) {
        const source = sources[label];
        if (!source?.root || !source.commit) continue;
        const root = realPath(source.root);
        const ref = seeds[seedKey(label, root, sources)];
        if (!ref) continue;
        const optional = { optional: true };
        const top = git(root, ['rev-parse', '--show-toplevel'], optional);
        if (!top?.length || realPath(top.toString('utf8').trimEnd()) !== root) continue;
        const partial = git(root, ['config', '--get-regexp', '^extensions\\.partialclone$|^remote\\..*\\.promisor$'], optional);
        const flags = partial?.length ? ['--no-lazy-fetch'] : [];
        const commit = git(root, [...flags, 'rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`], optional);
        if (!commit?.length) continue;
        const oid = commit.toString('utf8').trim();
        const meta = git(root, [...flags, 'show', '-s', '--format=%cI', oid], optional);
        const raw = git(root, [...flags, 'diff', '--raw', '-z', '--no-abbrev', '--no-renames', '--no-ext-diff',
            '--ignore-submodules=all', oid, '--'], optional);
        const loose = git(root, [...flags, 'ls-files', '-o', '--exclude-standard', '-z'], optional);
        if (!meta || !raw || !loose) continue;
        const excluded = gameBoundary(root, sources.project?.root);
        const include = name => comparablePath(label, name) && !excluded(path.dirname(path.join(root, name)));
        // Re-add an old tracked file from its old blob after excluding the newly untracked paths.
        for (const name of loose.toString('utf8').split('\0').filter(Boolean)) {
            if (include(name)) delete before[`${label}/${name}`];
        }
        const parts = raw.toString('utf8').split('\0');
        for (let i = 0; i + 1 < parts.length; i += 2) {
            const [oldMode, newMode, oldBlob] = parts[i].slice(1).split(' ');
            const name = parts[i + 1];
            if (!include(name) || [oldMode, newMode].includes('160000')) continue;
            const key = `${label}/${name}`;
            if (oldMode === '000000') delete before[key];
            else before[key] = oldBlob;
        }
        const previous = origins[label] = { root: source.root, commit: oid, commit_date: meta.toString('utf8').trim() };
        const manifest = git(root, [...flags, 'show', `${oid}:package.json`], optional);
        if (manifest?.length) {
            try {
                previous.version = JSON.parse(manifest.toString('utf8'))?.version ?? '';
            } catch (error) {
                if (!(error instanceof SyntaxError)) throw error;
            }
        }
        comparable.push(label);
    }
    return { files: before, sources: origins, comparable };
}

module.exports = { seedBaseline };
