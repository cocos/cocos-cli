'use strict';

const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const {
    accessSync, closeSync, constants, lstatSync, openSync, readFileSync, readdirSync, readlinkSync, readSync,
} = require('node:fs');
const path = require('node:path');
const { deflateSync } = require('node:zlib');
const {
    engineOverrideFor, missing, projectConfigSection, readJson, readToolProfile, realPath,
    sameSdk, selectCliSdk, selectedEngine, selectToolPaths, splitEngineSelection, statIfPresent,
} = require('./engine-selection.cjs');
const { sha256, sortedJson, utc } = require('./engine-format.cjs');

const SKIP_DIRS = new Set(['node_modules', '__pycache__', 'build', 'builds', 'coverage', 'library']);
const ENGINE_ARTIFACTS = ['bin/.declarations', 'bin/.editor', 'bin/.cache/dev-cli', 'bin/adapter', 'bin/temp',
    'bin/dev/cc-min', 'bin/simulator', 'bin/native-preview'];
const PLATFORM_ARTIFACTS = ['pal', '@types/pal'];
const PLATFORM_FINGERPRINT = 'engine/@platform-runtime';
const CLI_ARTIFACTS = ['dist', 'packages/cocos-cli-types', 'packages/platforms', 'packages/asset-db/dist',
    'packages/cc-module/dist', 'packages/engine-compiler/dist'];
const AREAS = ['api', 'gameplay', 'scene', 'effect', 'render', 'gfx', 'profiler', 'platform', 'cli', 'mcp', 'engine'];
const TEXT_SUFFIXES = new Set(['.ts', '.js', '.json', '.effect', '.chunk', '.glsl', '.cpp', '.h',
    '.mm', '.m', '.c', '.hpp', '.yaml', '.yml', '.metal', '.wgsl']);
const REFERENCE = /^(?:[^\S\r\n])*\/\/\/\s*<reference\s+path=["']([^"']+\.d\.ts)["']/gm;
const toPosix = value => value.split(path.sep).join('/');
const isFile = value => Boolean(statIfPresent(value)?.isFile());
const isDirectory = value => Boolean(statIfPresent(value)?.isDirectory());

function children(directory) {
    return isDirectory(directory) ? readdirSync(directory).sort().map(name => path.join(directory, name)) : [];
}

function inside(root, file) {
    const relative = path.relative(root, file);
    return Boolean(relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function area(key) {
    const [source] = key.split('/', 1);
    const filename = key.slice(source.length).toLowerCase();
    if (source === 'probe') return filename.split('/')[1];
    if (source === 'project') return filename.includes('profiler') ? 'profiler' : 'api';
    if (source === 'declarations' || (filename.endsWith('.d.ts') && !filename.includes('/mcp/'))) return 'api';
    if (filename.includes('/mcp/')) return 'mcp';
    if (filename.includes('profiler') || filename.includes('/profiling/')) return 'profiler';
    if (/\.(effect|chunk|glsl|vert|frag)$|\/(effect|shader)/.test(filename)) return 'effect';
    if (filename.includes('/gfx') || filename.includes('/renderer/gfx')) return 'gfx';
    if (key === PLATFORM_FINGERPRINT || /\/platform|\/adapter\//.test(filename)) return 'platform';
    if (/\/(scene|prefab|asset-db|serialization)/.test(filename)) return 'scene';
    if (/\/(render|pipeline|material|post-process)/.test(filename)) return 'render';
    if (source === 'cli') return 'cli';
    if (filename.includes('/exports/') || filename.includes('cc.config.')) return 'api';
    if (filename.includes('/cocos/')) return 'gameplay';
    return 'engine';
}

function git(root, args, { optional = false, timeout } = {}) {
    const result = spawnSync('git', ['--no-optional-locks', '-C', root, ...args], {
        env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' },
        maxBuffer: 128 * 1024 * 1024,
        timeout,
    });
    if (result.error || result.status !== 0) {
        if (optional) return undefined;
        throw result.error || new Error(result.stderr.toString('utf8').trim() || 'Git 读取失败');
    }
    return result.stdout;
}

function gameMetadata(project) {
    const manifest = path.join(project, 'package.json');
    const settings = isDirectory(path.join(project, 'settings')) || isFile(path.join(project, 'cocos.config.json'));
    const assets = isDirectory(path.join(project, 'assets'));
    if (!isFile(manifest) || (!settings && !assets)) return {};
    const info = readJson(manifest);
    if (!info || typeof info !== 'object' || Array.isArray(info)) return {};
    return settings || (info.pink?.from === 'pink' && assets) ? info : {};
}

// Learning bindings are defaults for uninstalled projects. A different CLI must
// resolve its own engine unless the caller explicitly supplies both roots.
function selectLearningBindings(previous, { engine, cli }) {
    const bindings = { ...previous };
    if (cli !== undefined) {
        const selected = realPath(cli);
        if ((bindings.cli ?? bindings.engineCli) !== selected) delete bindings.engine;
        delete bindings.engineCli;
        bindings.cli = selected;
    }
    if (engine !== undefined) bindings.engine = realPath(engine);
    return bindings;
}

function discover(project, engine, cli, info, profile = readToolProfile(project), fallback) {
    const manualCli = Boolean(cli);
    const wrapper = path.join(project, 'temp/declarations/cc.d.ts');
    const match = isFile(wrapper) && /<reference\s+path=["']([^"']*cc\.d\.ts)["']/.exec(readFileSync(wrapper, 'utf8'));
    const declared = match ? realPath(path.resolve(path.dirname(wrapper), match[1])) : undefined;
    [cli] = selectCliSdk(project, { sdk: cli, profile, fallback: profile.sdk ? undefined : fallback });
    if (cli) {
        cli = realPath(cli);
        if (!isFile(path.join(cli, 'package.json'))) throw new Error(`找不到 CLI package.json: ${cli}`);
        const bundled = path.join(cli, 'packages/engine');
        // An implicitly discovered legacy SDK must honor the same pins as a saved SDK.
        // A manual --cli remains available for comparing another CLI's bundled sources.
        const implicitSdk = !manualCli && (sameSdk(profile, cli) || isFile(path.join(bundled, 'package.json')));
        if (!engine && (splitEngineSelection(cli) || implicitSdk)) {
            const override = engineOverrideFor(cli, undefined, sameSdk(profile, cli) && profile.engine);
            const { node } = selectToolPaths(profile);
            try {
                engine = selectedEngine(project, cli, node, override.value).path;
            } catch (error) {
                error.code ??= 'ENGINE_SELECTION';
                throw error;
            }
        }
        if (!engine && profile.sdk && isFile(path.join(bundled, 'package.json'))) engine = bundled;
    }
    engine ||= process.env.COCOS_ENGINE_ROOT;
    if (!engine) {
        const candidates = [project];
        if (cli) candidates.push(path.join(cli, 'packages/engine'));
        if (declared) {
            let directory = declared;
            for (let depth = 0; depth < 4; depth++) {
                const parent = path.dirname(directory);
                if (parent === directory) break;
                candidates.push(parent);
                directory = parent;
            }
        }
        engine = candidates.find(candidate => isFile(path.join(candidate, 'cc.config.json')));
    }
    if (engine) {
        engine = realPath(engine);
        if (!isFile(path.join(engine, 'package.json')) && !isFile(path.join(engine, 'cc.config.json'))) {
            throw new Error(`无效引擎目录: ${engine}`);
        }
    }
    if (!engine && !cli && !isFile(wrapper) && !info.creator && !info.pink) {
        throw new Error('没有定位到实际引擎或声明。根据项目启动配置传 --engine 或 --cli，再执行 check。');
    }
    return { engine, cli, declared };
}

function metadataDirectory(name) {
    return name.startsWith('.') && name !== '.github';
}

// A checkout may contain several games. SDK scans (including the historical
// baseline) exclude these trees. Project configuration and declaration inputs
// are read explicitly below, even for games nested inside the selected SDK.
function gameBoundary(root, project) {
    const cache = new Map([[root, false]]);
    if (project && inside(root, project)) cache.set(project, true);
    function gameRoot(directory) {
        const manifest = path.join(directory, 'package.json');
        if (!statIfPresent(manifest, { throwIfNoEntry: false })?.isFile() || !isDirectory(path.join(directory, 'assets'))) return false;
        if (isDirectory(path.join(directory, 'settings')) || isFile(path.join(directory, 'cocos.config.json'))) return true;
        // A newly created PinK game may not have settings yet.
        try {
            const info = readJson(manifest);
            return info?.pink?.from === 'pink' || Boolean(info?.creator);
        } catch (error) {
            if (error instanceof SyntaxError) return false;
            throw error;
        }
    }
    return function excluded(directory) {
        if (cache.has(directory)) return cache.get(directory);
        if (!inside(root, directory)) return false;
        const skip = excluded(path.dirname(directory)) || gameRoot(directory);
        cache.set(directory, skip);
        return skip;
    };
}

function* walkFiles(directory, skip = [], excluded) {
    if (excluded?.(directory)) return;
    const info = statIfPresent(directory);
    if (info?.isFile()) {
        yield directory;
    } else if (info?.isDirectory()) {
        for (const entry of readdirSync(directory, { withFileTypes: true })) {
            const filename = path.join(directory, entry.name);
            if (entry.isDirectory()) {
                if (!SKIP_DIRS.has(entry.name) && !skip.includes(entry.name) && !metadataDirectory(entry.name)) {
                    yield* walkFiles(filename, skip, excluded);
                }
            } else if (!(entry.isSymbolicLink() && isDirectory(filename))
                    && entry.name !== '.DS_Store' && !/\.(map|pyc)$/.test(entry.name)) {
                yield filename;
            }
        }
    }
}

function sourcePath(label, relative) {
    const [first] = relative.split('/', 1);
    if (relative === 'AGENTS.md' || relative.startsWith('docs/game-agent/')
            || (relative.includes('/') && metadataDirectory(first))) return false;
    const cliOmissions = ['packages/engine/', 'static/game-agent/', 'static/game-tools/cocos-game-development/', 'static/tools/cocos-game-development/',
        'my-project/', 'tools/release', '.publish/', 'workflow/release-'];
    if (label === 'cli' && cliOmissions.some(prefix => relative.startsWith(prefix))) return false;
    if (label === 'engine' && PLATFORM_ARTIFACTS.some(prefix => relative === prefix || relative.startsWith(`${prefix}/`))) return false;
    return !/\.(log|zip|pyc)$/.test(relative);
}

function checkReadable(filename) {
    try {
        accessSync(filename, constants.R_OK);
    } catch (error) {
        if (error.code !== 'EACCES' && error.code !== 'EPERM') throw error;
        const file = openSync(filename, 'r');
        try {
            readSync(file, Buffer.alloc(1));
        } finally {
            closeSync(file);
        }
    }
}

function capture(project, engine, cli, previousCache, db, profile, fallback) {
    const projectInfo = gameMetadata(project);
    const discovered = discover(project, engine, cli, projectInfo, profile, fallback);
    ({ engine, cli } = discovered);
    const { declared } = discovered;
    const files = Object.create(null);
    const sources = Object.create(null);
    const cache = Object.create(null);
    const putBlob = db.prepare('INSERT OR IGNORE INTO blobs VALUES (?,?)');

    function record(label, filename, key, algorithm = 'sha1', fingerprints) {
        const output = fingerprints || files;
        const cacheKey = fingerprints ? sha256(filename) : filename;
        let linkInfo;
        try {
            linkInfo = lstatSync(filename, { bigint: true });
        } catch (error) {
            if (!missing(error)) throw error;
            delete output[key];
            return;
        }
        const link = linkInfo.isSymbolicLink();
        const info = link ? statIfPresent(filename, { bigint: true }) || linkInfo : linkInfo;
        if (!info.isFile() && !link) return;
        // Store nanosecond stamps losslessly. Numeric legacy stamps simply miss the cache once.
        const marker = [String(info.mtimeNs), String(info.ctimeNs), Number(info.size), algorithm,
            link ? String(linkInfo.mtimeNs) : 0];
        const old = previousCache[cacheKey];
        const cached = old && JSON.stringify(marker) === JSON.stringify(old[0]);
        let digest;
        if (cached) {
            if (info.isFile()) checkReadable(filename);
            digest = old[1];
        } else {
            const hash = createHash(algorithm);
            let data;
            if (!info.isFile()) {
                data = readlinkSync(filename, { encoding: 'buffer' });
            } else if (!fingerprints && info.size <= 8_000_000n && TEXT_SUFFIXES.has(path.extname(filename))) {
                data = readFileSync(filename);
            }
            hash.update(`blob ${data ? data.length : info.size}\0`);
            if (data) {
                hash.update(data);
            } else {
                const file = openSync(filename, 'r');
                try {
                    const buffer = Buffer.allocUnsafe(1024 * 1024);
                    let size;
                    while ((size = readSync(file, buffer)) > 0) hash.update(buffer.subarray(0, size));
                } finally {
                    closeSync(file);
                }
            }
            digest = hash.digest('hex');
            if (!fingerprints && data && !data.subarray(0, 1024).includes(0)) {
                const existing = db.prepare('SELECT 1 FROM blobs WHERE id=?').get(digest);
                if (!existing) putBlob.run(digest, deflateSync(data, { level: 1 }));
            }
        }
        cache[cacheKey] = cached ? old : [marker, digest];
        output[key] = digest;
        sources[label].mtime = Math.max(sources[label].mtime || 0, Number(info.mtimeMs));
    }

    function rootFiles(label, root, artifacts) {
        const excluded = gameBoundary(root, project);
        const include = file => sourcePath(label, file) && !excluded(path.dirname(path.join(root, file)));
        const manifest = path.join(root, 'package.json');
        const version = isFile(manifest) ? readJson(manifest).version ?? '' : '';
        const source = sources[label] = { root, version };
        const head = statIfPresent(path.join(root, '.git')) && git(root, ['show', '-s', '--format=%H%n%cI', 'HEAD'], { optional: true });
        let algorithm = 'sha1';
        if (head?.length) {
            [source.commit, source.commit_date] = head.toString('utf8').trimEnd().split(/\r?\n/);
            algorithm = source.commit.length === 64 ? 'sha256' : 'sha1';
            for (const item of git(root, ['ls-files', '--stage', '-z']).toString('utf8').split('\0').filter(Boolean)) {
                const tab = item.indexOf('\t');
                const [, oid, stage] = item.slice(0, tab).split(' ');
                const filename = item.slice(tab + 1);
                if (stage === '0' && include(filename)) files[`${label}/${filename}`] = oid;
            }
            const loose = git(root, ['ls-files', '-z', '-m', '-d', '-o', '--exclude-standard']).toString('utf8').split('\0');
            for (const filename of new Set(loose.filter(Boolean))) {
                if (include(filename)) record(label, path.join(root, filename), `${label}/${filename}`, algorithm);
            }
        } else {
            for (const filename of walkFiles(root, ['bin', 'dist', 'temp', 'my-project', '.cache', 'external'], excluded)) {
                const relative = toPosix(path.relative(root, filename));
                if (sourcePath(label, relative)) record(label, filename, `${label}/${relative}`, algorithm);
            }
        }
        for (const directory of artifacts) {
            const target = path.join(root, directory);
            if (directory === 'packages/platforms' && isDirectory(target)) {
                for (const plugin of children(target).filter(isDirectory)) {
                    for (const filename of walkFiles(plugin, ['docs', 'tests', 'test'], excluded)) {
                        record(label, filename, `${label}/${toPosix(path.relative(root, filename))}`, algorithm);
                    }
                }
            } else {
                for (const filename of walkFiles(target, [], excluded)) {
                    record(label, filename, `${label}/${toPosix(path.relative(root, filename))}`, algorithm);
                }
            }
        }
        files[`${label}/@origin`] = root;
        return excluded;
    }

    if (engine) {
        const config = path.join(engine, 'cc.config.json');
        if (isFile(config)) checkReadable(config);
        const excluded = rootFiles('engine', engine, ENGINE_ARTIFACTS);
        const adaptation = Object.create(null);
        for (const directory of PLATFORM_ARTIFACTS) {
            for (const filename of walkFiles(path.join(engine, directory), [], excluded)) {
                record('engine', filename, toPosix(path.relative(engine, filename)), 'sha1', adaptation);
            }
        }
        if (Object.keys(adaptation).length) files[PLATFORM_FINGERPRINT] = sha256(sortedJson(adaptation, { spaced: true }));
    }
    if (cli) rootFiles('cli', cli, CLI_ARTIFACTS);
    const modules = projectConfigSection(project, 'engine');
    if (Object.keys(projectInfo).length || modules.mtimeMs !== undefined || isDirectory(path.join(project, 'settings'))) {
        const source = sources.project = { root: project };
        if (Object.keys(projectInfo).length) {
            const versions = {};
            for (const name of ['creator', 'pink', 'cocos', 'cli']) {
                const entry = projectInfo[name];
                if (entry && typeof entry === 'object' && !Array.isArray(entry)) versions[name] = entry.version ?? '';
            }
            source.declared_versions = versions;
            files['project/@versions'] = sortedJson(versions, { spaced: true });
        }
        function recordModules(relative, options, mtimeMs) {
            const { designResolution: _designResolution, ...selected } = options || {};
            const data = Buffer.from(sortedJson(selected, { ascii: false, indent: 2 }));
            const digest = sha256(data);
            files[`project/${relative}#modules`] = digest;
            if (!db.prepare('SELECT 1 FROM blobs WHERE id=?').get(digest)) putBlob.run(digest, deflateSync(data));
            source.mtime = Math.max(source.mtime || 0, mtimeMs);
        }
        for (const entry of children(path.join(project, 'settings'))) {
            const filename = path.join(entry, 'packages/engine.json');
            const info = statIfPresent(filename);
            if (info?.isFile()) recordModules(toPosix(path.relative(project, filename)), readJson(filename).modules, info.mtimeMs);
        }
        // A migration with identical effective modules must keep the existing learning key.
        if (modules.mtimeMs !== undefined) recordModules('settings/cocos.config.json', modules.value, modules.mtimeMs);
        for (const extension of children(path.join(project, 'extensions'))) {
            const manifest = path.join(extension, 'package.json');
            if (path.basename(extension).includes('profiler') && isFile(manifest)) {
                record('project', manifest, `project/${toPosix(path.relative(project, manifest))}`);
            }
        }
    }
    const wrapper = path.join(project, 'temp/declarations');
    if (isDirectory(wrapper)) {
        const source = sources.declarations = { root: wrapper };
        if (declared) {
            source.cc_target = declared;
            source.target_exists = isFile(declared);
            if (engine) source.inside_engine = inside(engine, declared);
            files['declarations/@origin'] = declared;
        }
        const queue = [...walkFiles(wrapper)];
        const visited = new Set();
        while (queue.length) {
            const filename = realPath(queue.pop());
            if (visited.has(filename)) continue;
            visited.add(filename);
            const key = filename === declared ? 'declarations/@cc.d.ts' : inside(wrapper, filename)
                ? `declarations/${toPosix(path.relative(wrapper, filename))}` : `declarations/@refs/${toPosix(filename)}`;
            record('declarations', filename, key);
            if (!isFile(filename) || !filename.endsWith('.d.ts')) continue;
            const stamp = cache[filename];
            if (stamp.length === 2) stamp.push(Array.from(readFileSync(filename, 'utf8').matchAll(REFERENCE), match => match[1]));
            queue.push(...stamp[2].map(reference => path.resolve(path.dirname(filename), reference)));
        }
    }
    for (const source of Object.values(sources)) {
        if (source.mtime !== undefined) {
            source.artifact_date = utc(source.mtime);
            delete source.mtime;
        }
    }
    return { files, sources, cache };
}

module.exports = {
    AREAS, PLATFORM_ARTIFACTS, PLATFORM_FINGERPRINT, area, capture, discover, gameBoundary, gameMetadata, git, selectLearningBindings, sourcePath,
};
