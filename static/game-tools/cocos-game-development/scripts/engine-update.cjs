#!/usr/bin/env node
'use strict';

const { closeSync, mkdirSync, openSync, readSync, realpathSync } = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { parseArgs } = require('node:util');
const { deflateSync, inflateSync } = require('node:zlib');
const { seedBaseline } = require('./engine-baseline.cjs');
const { unifiedDiff } = require('./engine-diff.cjs');
const { revision, sha256, sortedJson, utc } = require('./engine-format.cjs');
const { MAX_BYTES, normalizeProbe } = require('./engine-probe.cjs');
const { inspectionEngineOverride, missing, readJson, readToolProfile, realPath, statIfPresent } = require('./engine-selection.cjs');
const { STATE_FILE, ensureStateIgnore, get, put, learningBindings } = require('./engine-state.cjs');
const {
    AREAS, PLATFORM_ARTIFACTS, PLATFORM_FINGERPRINT, area, capture, gameBoundary, git, selectLearningBindings,
} = require('./engine-sources.cjs');
const { taskFor, showTask } = require('./engine-tasks.cjs');
const { inspectUpstream } = require('./engine-upstream.cjs');

const LEGACY_PLATFORM_PATHS = PLATFORM_ARTIFACTS.map(name => `engine/${name}/`);
const object = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const denied = error => ['EACCES', 'EPERM'].includes(error.code);

class SourceAccessDenied extends Error {}

function same(left, right) {
    return sortedJson(left) === sortedJson(right);
}

function scopeId(files, name) {
    return revision(Object.fromEntries(Object.entries(files).filter(([filename]) => area(filename) === name)));
}

function publicKey(filename) {
    return LEGACY_PLATFORM_PATHS.some(prefix => filename.startsWith(prefix)) ? PLATFORM_FINGERPRINT : filename;
}

function referencedPaths(text, available) {
    const paths = new Set();
    for (const match of text.match(/[\p{L}\p{N}_@.-]+(?:\/[\p{L}\p{N}_@.-]+)+/gu) || []) {
        const token = match.replace(/\.+$/, '');
        for (const name of [token, 'engine/' + token, 'cli/' + token, 'declarations/' + token]) {
            if (available.has(name)) paths.add(name);
        }
    }
    return paths;
}

function learnReport(filename, required, available) {
    const data = readJson(filename);
    if (!object(data) || Object.keys(data).length !== required.size || !Object.keys(data).every(key => required.has(key))) {
        throw new Error(`学习报告须逐项涵盖本次主题 ${[...required].sort().join(', ')}`);
    }
    for (const [name, note] of Object.entries(data)) {
        const fields = ['usage', 'evidence', 'verification'];
        if (!object(note) || Object.keys(note).filter(key => key !== 'paths').sort().join() !== fields.toSorted().join()) {
            throw new Error(`${name} 需要 usage、evidence、verification 三项`);
        }
        if (!fields.every(key => typeof note[key] === 'string' && note[key].trim() && note[key].length <= 4000)) {
            throw new Error(`${name} 每项须为 1–4000 字符的具体结论`);
        }
        const paths = Object.hasOwn(note, 'paths') ? note.paths : [];
        if (!Array.isArray(paths) || !paths.every(key => typeof key === 'string' && available.has(key))) {
            throw new Error(`${name} 的 paths 应来自观测文件清单`);
        }
        note.paths = [...new Set([...paths, ...referencedPaths(note.evidence, available)])].sort();
    }
    return data;
}

function content(db, digest, source) {
    if (digest === undefined) return '';
    const row = db.prepare('SELECT value FROM blobs WHERE id=?').get(digest);
    let raw;
    if (row) {
        raw = inflateSync(row.value);
    } else if (source?.commit && statIfPresent(source.root)?.isDirectory()) {
        // Only blob identities observed in this source are eligible for historical reads.
        if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(digest)) return null;
        const size = git(source.root, ['cat-file', '-s', digest], { optional: true });
        if (size?.length && Number(size.toString()) <= 8_000_000) {
            raw = git(source.root, ['cat-file', 'blob', digest], { optional: true });
        }
    }
    return !raw || raw.subarray(0, 1024).includes(0) ? null : raw.toString('utf8');
}

function printDiff(before, after, offset, limit) {
    let index = 0;
    for (const line of unifiedDiff(before, after)) {
        if (index >= offset + limit) break;
        if (index++ >= offset) console.log(line.slice(0, 800));
    }
}

function restrictedSources(project) {
    const files = [];
    for (const name of ['package.json', 'settings/cocos.config.json', 'temp/declarations/cc.d.ts']) {
        try {
            const filename = realpathSync.native(path.join(project, name));
            const relative = path.relative(project, filename);
            if (!relative || path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) continue;
            if (!statIfPresent(filename)?.isFile()) continue;
            const fd = openSync(filename, 'r');
            try {
                readSync(fd, Buffer.alloc(1));
                files.push(name);
            } finally {
                closeSync(fd);
            }
        } catch (error) {
            if (!missing(error) && !denied(error) && error.code !== 'EISDIR') throw error;
        }
    }
    return {
        status: 'SOURCES_LIMITED', reason: '实际来源受访问限制，本次未取得完整引擎指纹。', project_files: files,
        hint: '可继续开发和查询工程声明。确认本项目实际使用且已获准读取的目录后，可用 --engine <引擎根> --cli <CLI 根> check。',
    };
}

function observe(args, db) {
    const cache = get(db, 'cache', {});
    let captured, bindings;
    try {
        const profile = readToolProfile(args.project);
        bindings = selectLearningBindings(args.auto ? {} : learningBindings(db), args);
        // The installed profile is shared with playtest. Learning-only bindings are
        // defaults for projects without a tool profile and cannot shadow an installation.
        const engine = args.engine !== undefined || !profile.sdk ? bindings.engine : undefined;
        const cli = args.cli !== undefined || !profile.sdk ? bindings.cli : undefined;
        // Keep the verified temporary pair together, even if learning has a different saved CLI.
        captured = capture(args.project, args.override?.engine ?? engine, args.override?.cli ?? cli, cache, db, profile, args['default-sdk']);
    } catch (error) {
        if (denied(error)) throw new SourceAccessDenied();
        throw error;
    }
    const { files, sources, cache: fresh } = captured;
    if (args.engine !== undefined && !bindings.cli) bindings.engineCli = sources.cli?.root ?? null;
    const localId = revision(files);
    if (args.command === 'probe') {
        if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(args.target)) {
            throw new Error('目标标识使用 1–80 个字母、数字、点、横线或下划线');
        }
        if (statIfPresent(args.input)?.size > MAX_BYTES) throw new Error('运行观察超过 8 MiB，请仅提交能力或接口字段');
        const observed = normalizeProbe(args.area, readJson(args.input));
        const entries = Object.create(null);
        const putBlob = db.prepare('INSERT OR IGNORE INTO blobs VALUES (?,?)');
        for (const [key, value] of Object.entries(observed)) {
            const bytes = Buffer.from(sortedJson(value, { ascii: false, indent: 2 }));
            const digest = sha256(bytes);
            putBlob.run(digest, deflateSync(bytes, { level: 1 }));
            entries[key] = digest;
        }
        db.prepare('INSERT OR REPLACE INTO probes VALUES (?,?,?,?,?)')
            .run(args.area, args.target, utc(Date.now()), localId, JSON.stringify(entries));
    }
    const probes = db.prepare('SELECT area,target,at,source,entries FROM probes').all();
    if (probes.length) sources.probe = {};
    for (const probe of probes) {
        const prefix = `probe/${probe.area}/${probe.target}`;
        sources.probe[prefix] = { observed_at: probe.at, local_source: probe.source, matches_local_source: probe.source === localId };
        files[`${prefix}/@target`] = probe.target;
        for (const [key, digest] of Object.entries(JSON.parse(probe.entries))) files[`${prefix}/${key}`] = digest;
    }
    const current = probes.length ? revision(files) : localId;
    let last = get(db, 'observed', {});
    if (!same(fresh, cache)) put(db, 'cache', fresh);
    if (!args.override && !same(bindings, get(db, 'bindings', {}))) put(db, 'bindings', bindings);
    if (last.id !== current || !same(last.sources, sources)) {
        last = { id: current, sources, seen_at: utc(Date.now()) };
        put(db, 'observed', last);
    }
    return { files, sources, current, last };
}

function sync(args, sources, current) {
    if (args.revision !== current) throw new Error(`待同步的本地版本已变化，请重新 check。当前 ${current}`);
    const source = sources[args.source];
    if (!source?.commit) throw new Error('所选来源不是带提交记录的 Git 工作树');
    const root = source.root;
    const optional = { optional: true };
    const branch = git(root, ['symbolic-ref', '--short', 'HEAD'], optional);
    const upstream = git(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], optional);
    if (!branch?.length || !upstream?.length) throw new Error('当前是固定提交或没有跟踪分支，请先确认目标版本');
    if (upstream.toString('utf8').trim() !== args.upstream) throw new Error('指定上游与当前分支的跟踪分支不一致');
    const pathspecs = ['.'];
    if (root === args.project) pathspecs.push(`:(exclude)${STATE_FILE}*`, ':(exclude).cocos-agent/.gitignore');
    if (git(root, ['status', '--porcelain', '--untracked-files=normal', '--', ...pathspecs]).length) {
        throw new Error('目标工作树有本地改动，本次未拉取；可选择按本地实际版本学习');
    }
    console.log(git(root, ['pull', '--ff-only', '--no-rebase', '--no-recurse-submodules']).toString('utf8').trim());
    console.log('SYNCED 请重新 check 取得同步后的指纹，再按实际加载版本学习');
}

function showUpstream(db, sources) {
    const settings = get(db, 'watch', {});
    if (!Object.keys(settings).length) return;
    const previous = get(db, 'remote-cache', {});
    const { cache, notices } = inspectUpstream(sources, settings, previous);
    if (!same(cache, previous)) put(db, 'remote-cache', cache);
    if (!same(notices, get(db, 'remote-notices', []))) put(db, 'remote-notices', notices);
    for (const notice of notices) {
        if (notice.status === 'REMOTE') {
            if (notice.id !== get(db, 'defer-remote/' + notice.source)) console.log('REMOTE', notice.source, notice.id);
        } else {
            console.log('UPSTREAM_UNAVAILABLE', notice.source, notice.reason);
        }
    }
}

function learningStatus(db, files, current, sources) {
    const learned = get(db, 'learned', {});
    const baseline = learned.files || {};
    // Older snapshots included nested projects. Don't expose their contents
    // as removed SDK files on upgrade or rewrite the approved baseline.
    if (learned.id && learned.id !== current) {
        for (const label of ['cli', 'engine']) {
            const root = sources[label]?.root;
            if (!root || root !== learned.sources?.[label]?.root) continue;
            const excluded = gameBoundary(root, sources.project?.root);
            for (const key of Object.keys(baseline)) {
                if (!Object.hasOwn(files, key) && key.startsWith(label + '/')
                    && excluded(path.dirname(path.join(root, key.slice(label.length + 1))))) delete baseline[key];
            }
        }
    }
    const available = new Set([...Object.keys(files), ...Object.keys(baseline)]);
    const changed = current !== learned.id ? [...available].filter(key => files[key] !== baseline[key]) : [];
    const pending = !learned.id || changed.length > 0;
    const delta = [...new Set(changed.map(publicKey))].sort();
    const deltaSet = new Set(delta);
    const notes = Object.fromEntries(AREAS.map(name => [name, get(db, 'note/' + name, {})]));
    const dependencies = Object.fromEntries(AREAS.map(name => [name, new Set((notes[name].paths || []).map(publicKey))]));
    if (delta.length) {
        const scopes = new Map();
        for (const { area: name, scope, deps: raw } of db.prepare('SELECT DISTINCT area, scope, deps FROM experience').iterate()) {
            if (!dependencies[name]) continue;
            if (!scopes.has(name)) scopes.set(name, scopeId(baseline, name));
            const deps = Object.entries(JSON.parse(raw));
            if ((scope.startsWith('p:') || scopes.get(name) === scope) && deps.every(([key, value]) => baseline[key] === value)) {
                for (const [key] of deps) dependencies[name].add(publicKey(key));
            }
        }
    }
    const required = new Set(delta.map(area));
    for (const name of AREAS) {
        if ([...dependencies[name]].some(key => deltaSet.has(key))) required.add(name);
    }
    const approved = get(db, 'approved') === current;
    const deferred = get(db, 'deferred') === current;
    const status = !pending ? 'CURRENT' : approved ? 'LEARNING' : deferred ? 'DEFERRED' : learned.id ? 'UPDATE' : 'FIRST';
    return { learned, baseline, available, delta, deltaSet, notes, dependencies, required, pending, approved, status };
}

function applyLearning(args, db, files, sources, current, state) {
    if (args.revision !== current || !state.pending) {
        throw new Error(`学习目标已改变或已处理，请重新 check。当前 ${state.status} ${current}`);
    }
    if (args.command === 'begin') {
        put(db, 'approved', current);
        put(db, 'deferred', null);
        console.log('LEARNING', current);
        return;
    }
    if (args.command === 'defer') {
        put(db, 'deferred', current);
        put(db, 'approved', null);
        console.log('DEFERRED', current);
        return;
    }
    if (!state.approved) throw new Error('尚未为此版本启动获准的学习，请先征得开发者同意并运行 begin');
    if (args.command === 'register') {
        if (state.learned.id) throw new Error('已有基线，请使用 plan 与 apply 做增量更新');
        const start = seedBaseline(files, sources);
        const startId = revision(start.files);
        put(db, 'learned', { id: startId, files: start.files, sources: start.sources,
            registered_at: utc(Date.now()), compared_sources: start.comparable });
        if (startId === current) put(db, 'approved', null);
        console.log(startId === current ? 'CURRENT' : 'LEARNING', current, '已登记来源，可对照内置源码基线:', start.comparable.join(',') || '无');
        return;
    }
    const report = learnReport(args.report, state.required, state.available);
    for (const [name, item] of Object.entries(report)) put(db, 'note/' + name, { revision: current, ...item });
    put(db, 'learned', { id: current, sources, files, learned_at: utc(Date.now()) });
    put(db, 'approved', null);
    put(db, 'deferred', null);
    db.exec('CREATE TEMP TABLE live (id TEXT PRIMARY KEY)');
    const insert = db.prepare('INSERT OR IGNORE INTO live VALUES (?)');
    for (const digest of new Set(Object.values(files))) insert.run(digest);
    db.exec('DELETE FROM blobs WHERE id NOT IN (SELECT id FROM live)');
    console.log(`CURRENT ${current} (${Object.keys(report).length} topics learned)`);
}

function printNotes(args, db, files, state) {
    const stale = state.required.has(args.area) && state.pending;
    if (stale) console.log('STALE 本主题待学习，使用当前接口核验。');
    const summary = state.notes[args.area];
    if (Object.keys(summary).length && (!stale || args.previous)) console.log(JSON.stringify(summary));
    const selected = state.pending && args.previous ? state.baseline : files;
    const scope = scopeId(selected, args.area);
    const names = new Set();
    const statement = db.prepare("SELECT name,value,deps FROM experience WHERE area=? AND (scope=? OR scope LIKE 'p:%') ORDER BY rowid DESC");
    for (const { name, value, deps } of statement.iterate(args.area, scope)) {
        if (names.has(name) || !Object.entries(JSON.parse(deps)).every(([key, hash]) => selected[key] === hash)) continue;
        names.add(name);
        console.log(value);
        if (names.size === args.limit) break;
    }
}

function remember(args, db, files, state) {
    if (!state.learned.id) throw new Error('请在此主题的学习基线确认后记录版本相关的项目经验');
    const projectCase = { key: args.key, usage: args.finding, evidence: args.evidence };
    if (!Object.values(projectCase).every(value => value.trim() && value.length <= 1600)) {
        throw new Error('经验键、结论和证据应各为 1–1600 个字符');
    }
    if (args.path.some(key => !Object.hasOwn(files, key))) throw new Error('--path 需要当前来源清单中的路径');
    const paths = new Set([...args.path, ...referencedPaths(args.evidence, new Set(Object.keys(files)))]);
    if (state.pending && ((!paths.size && state.required.has(args.area)) || [...paths].some(key => state.deltaSet.has(key)))) {
        throw new Error('该经验引用了待学习的变更，请先复核对应主题');
    }
    const deps = Object.fromEntries([...paths].map(key => [key, files[key]]));
    const scope = paths.size ? 'p:' + revision(deps) : scopeId(files, args.area);
    db.prepare('INSERT OR REPLACE INTO experience VALUES (?,?,?,?,?)')
        .run(args.area, scope, args.key, JSON.stringify(projectCase), JSON.stringify(deps));
    console.log('RECORDED', args.area, args.key);
}

function run(args, db) {
    const { files, sources, current, last } = observe(args, db);
    const state = learningStatus(db, files, current, sources);
    if (args.command === 'watch' || args.command === 'unwatch') {
        const settings = get(db, 'watch', {});
        if (args.command === 'watch') {
            if (!sources[args.source]?.commit || args.minutes < 1) throw new Error('远端跟踪需要可定位的 Git 来源和正整数分钟');
            settings[args.source] = { interval: 60 * args.minutes };
        } else delete settings[args.source];
        put(db, 'watch', settings);
        console.log(args.command.toUpperCase(), args.source);
    } else if (args.command === 'defer-remote') {
        const ready = get(db, 'remote-notices', []).some(notice => notice.id === args.remoteId && notice.source === args.source);
        if (!ready) throw new Error('远端提示已经变化，请重新检查');
        put(db, 'defer-remote/' + args.source, args.remoteId);
        console.log('DEFERRED', args.source, args.remoteId);
    } else if (args.command === 'check' || args.command === 'probe') {
        let line = `${state.status} ${current}`;
        if (state.pending && !(state.status === 'DEFERRED' && args.task)) {
            line += ' ' + [...state.required].sort().join(',');
            if (state.learned.id) line += ` (${state.delta.length} paths)`;
        }
        console.log(line);
        const declarations = sources.declarations;
        if (!sources.engine && (!declarations || declarations.target_exists === false)) {
            console.log('SOURCES_LIMITED 尚无实际引擎或游戏声明，已登记可见来源');
        }
        if (['FIRST', 'UPDATE'].includes(state.status) && declarations?.inside_engine === false) {
            console.log('DECLARATION_SOURCE_DIFFERS 游戏声明指向另一个目录，用 sources 核对运行引擎与声明');
        }
        if (args.command === 'check') {
            showUpstream(db, sources);
            if ((args.dates || args.task) && ['FIRST', 'UPDATE'].includes(state.status)) {
                for (const label of ['engine', 'cli', 'declarations']) {
                    const source = sources[label] || {};
                    const { commit_date: commit, artifact_date: artifact } = source;
                    if (commit || artifact) console.log('SOURCE_DATE', label, source.version || '?', commit || artifact,
                        ...(commit && artifact && commit !== artifact ? ['文件 ' + artifact] : []));
                }
            }
            if (args.task && state.status !== 'LEARNING') return sources;
        }
    } else if (args.command === 'sources') {
        const { files: _files, ...learned } = state.learned;
        console.log(JSON.stringify({ observed: last, learned }, null, 2));
    } else if (args.command === 'sync') {
        sync(args, sources, current);
    } else if (['begin', 'defer', 'register', 'apply'].includes(args.command)) {
        applyLearning(args, db, files, sources, current, state);
    } else if (args.command === 'plan') {
        if (!state.pending) {
            console.log('CURRENT');
        } else if (!args.area) {
            const counts = Object.fromEntries([...state.required].sort().map(name => [name, state.delta
                .filter(key => area(key) === name || state.dependencies[name].has(key)).length]));
            console.log(JSON.stringify(counts));
        } else {
            const group = state.delta.filter(key => area(key) === args.area || state.dependencies[args.area].has(key));
            console.log(`${args.area} ${group.length} paths; offset=${args.offset}`);
            for (const key of group.slice(args.offset, args.offset + args.limit)) {
                const flag = Object.hasOwn(files, key) ? (Object.hasOwn(state.baseline, key) ? 'M' : 'A') : 'D';
                console.log(flag, key);
            }
        }
    } else if (args.command === 'diff') {
        const key = args.file;
        const [label] = key.split('/', 1);
        if (!state.deltaSet.has(key)) throw new Error('该路径没有待学习的变更');
        if (key === PLATFORM_FINGERPRINT) {
            console.log('平台适配产物已变化。用公开接口和目标环境复验能力。');
        } else if (/\/@(origin|target|versions)$/.test(key)) {
            console.log(state.baseline[key] ?? 'None', '->', files[key] ?? 'None');
        } else {
            const before = content(db, state.baseline[key], state.learned.sources?.[label]);
            const after = content(db, files[key], sources[label]);
            if (before === null || after === null) console.log('内容历史不可用或为二进制；检查目标版本源码/契约并复测。', state.baseline[key] ?? 'None', files[key] ?? 'None');
            else printDiff(before, after, args.offset, args.limit);
        }
    } else if (args.command === 'notes') {
        printNotes(args, db, files, state);
    } else {
        remember(args, db, files, state);
    }
}

const SUBCOMMANDS = {
    check: { options: ['task', 'dates'] }, sources: {}, task: { operand: 'task' },
    probe: { required: ['area', 'target', 'input'] }, watch: { required: ['source'], options: ['minutes'] },
    unwatch: { required: ['source'] }, 'defer-remote': { required: ['source'], operand: 'remoteId' },
    sync: { required: ['source', 'upstream'], operand: 'revision' },
    begin: { operand: 'revision' }, defer: { operand: 'revision' }, register: { operand: 'revision' },
    apply: { required: ['report'], operand: 'revision' },
    plan: { options: ['area', 'limit', 'offset'] }, diff: { required: ['file'], options: ['limit', 'offset'] },
    notes: { required: ['area'], options: ['limit', 'previous'] },
    remember: { required: ['area', 'key', 'finding', 'evidence'], options: ['path'] },
};

function parse(argv) {
    const globals = ['project', 'engine', 'engine-path', 'cli', 'default-sdk', 'auto', 'help'];
    const strings = ['project', 'engine', 'engine-path', 'cli', 'default-sdk', 'task', 'area', 'target', 'input', 'source', 'minutes',
        'upstream', 'report', 'limit', 'offset', 'file', 'key', 'finding', 'evidence'];
    const options = Object.fromEntries(strings.map(key => [key, { type: 'string' }]));
    for (const key of ['auto', 'dates', 'previous', 'help']) options[key] = { type: 'boolean' };
    options.help.short = 'h';
    options.path = { type: 'string', multiple: true };
    const { values, positionals } = parseArgs({ args: argv, options, allowPositionals: true });
    const [command, operand] = positionals;
    if (values.help) {
        console.log(`用法：cocos tools engine-update [--project <路径>] [--engine <路径>] [--cli <路径>] [--auto] <命令>\n命令：${Object.keys(SUBCOMMANDS).join(', ')}`);
        const commandOptions = SUBCOMMANDS[command];
        if (commandOptions) console.log('参数：', [commandOptions.operand && `<${commandOptions.operand}>`,
            ...(commandOptions.required || []).map(name => `--${name} <值>`),
            ...(commandOptions.options || []).map(name => `[--${name}]`)].filter(Boolean).join(' '));
        return;
    }
    if (!Object.hasOwn(SUBCOMMANDS, command)) throw new Error('请指定有效命令，可运行 cocos tools engine-update --help。');
    const spec = SUBCOMMANDS[command];
    if (positionals.length !== (spec.operand ? 2 : 1)) throw new Error(`${command} 需要${spec.operand ? ` ${spec.operand}` : '零个'}位置参数`);
    const allowed = new Set([...globals, ...(spec.required || []), ...(spec.options || [])]);
    for (const key of Object.keys(values)) {
        if (!allowed.has(key)) throw new Error(`${command} 不支持 --${key}`);
    }
    for (const key of spec.required || []) if (values[key] === undefined) throw new Error(`缺少 --${key}`);
    const args = { ...values, command, project: realpathSync.native(values.project || '.'), path: values.path || [] };
    if (spec.operand) args[spec.operand] = operand;
    for (const [key, fallback] of [['offset', 0], ['limit', command === 'notes' ? 5 : 24], ['minutes', 60]]) {
        if (values[key] !== undefined && (!/^[+-]?\d+$/.test(values[key]) || !Number.isSafeInteger(Number(values[key])))) {
            throw new Error(`--${key} 须为整数`);
        }
        args[key] = values[key] === undefined ? fallback : Number(values[key]);
    }
    if (args.limit < 1 || args.limit > 200 || args.offset < 0) throw new Error('limit 须为 1–200；offset 须为非负数');
    if (args.area !== undefined && !AREAS.includes(args.area)) throw new Error('无效的 --area');
    if (args.source !== undefined && !['engine', 'cli'].includes(args.source)) throw new Error('无效的 --source');
    if (args.task !== undefined) taskFor(args.project, args.task);
    return args;
}

function main(argv = process.argv.slice(2)) {
    const args = parse(argv);
    if (!args) return;
    args.override = inspectionEngineOverride(args.project, args);
    if (args.command === 'task') {
        if (args.auto) throw new Error('--auto 请与 check 一起使用');
        showTask(args.project, args.task, args.override ?? { engine: args.engine, cli: args.cli, fallback: args['default-sdk'] });
        return;
    }
    const target = path.join(args.project, STATE_FILE);
    if (realPath(target) !== target) throw new Error(`学习状态路径含符号链接: ${target}`);
    mkdirSync(path.dirname(target), { recursive: true });
    ensureStateIgnore(args.project);
    const db = new DatabaseSync(target, { timeout: 60_000 });
    let taskSources;
    try {
        // A first engine scan can roll back on denied SDK access. Keep the
        // state table available for the independent Agent bundle notice.
        db.exec(`CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value BLOB NOT NULL);
            BEGIN IMMEDIATE;
            CREATE TABLE IF NOT EXISTS blobs (id TEXT PRIMARY KEY, value BLOB NOT NULL);
            CREATE TABLE IF NOT EXISTS experience (area TEXT, scope TEXT, name TEXT, value TEXT, deps TEXT, PRIMARY KEY(area,scope,name));
            CREATE TABLE IF NOT EXISTS probes (area TEXT, target TEXT, at TEXT, source TEXT, entries TEXT, PRIMARY KEY(area,target));`);
        taskSources = run(args, db);
        checkAgent(args, db);
        db.exec('COMMIT');
    } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        if (!(error instanceof SourceAccessDenied)) {
            checkAgent(args, db);
            throw error;
        }
        const info = restrictedSources(args.project);
        if (args.command === 'sources') {
            console.log(JSON.stringify(info, null, 2));
            return;
        }
        const message = `${info.status} ${info.reason}`;
        if (args.command !== 'check') throw new Error(`${message} ${info.hint}`);
        console.log(message);
        if (info.project_files.length) console.log('PROJECT_SOURCES', info.project_files.join(', '));
        console.log('SDK_BIND', info.hint);
        checkAgent(args, db);
        if (args.task) showTask(args.project, args.task, { projectOnly: true });
        return;
    } finally {
        db.close();
    }
    if (args.command === 'check' && taskSources) showTask(args.project, args.task, { engine: taskSources.engine?.root });
}

// Reuse the startup process and its local state. A missing distribution must
// never interrupt an engine check or hide the current task's guidance.
function checkAgent(args, db) {
    if (args.command !== 'check' || process.env.COCOS_AGENT_INSTALLING === '1') return;
    try {
        const notice = require('./agent-update.cjs').check(args.project, db, { automatic: true });
        if (get(db, 'agent-check-unavailable')) put(db, 'agent-check-unavailable', false);
        if (notice) console.log(notice);
    } catch {
        if (get(db, 'agent-check-unavailable')) return;
        put(db, 'agent-check-unavailable', true);
        console.log('AGENT_CHECK_UNAVAILABLE 本机 Agent 分发包暂时无法核对，沿用当前版。可用 cocos agent update 查看原因。');
    }
}

if (require.main === module) {
    try {
        main();
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}

module.exports = { main };
