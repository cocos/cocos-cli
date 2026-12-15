'use strict';

const { spawn } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { Worker } = require('node:worker_threads');
const { selectedEngine, splitEngineSelection } = require('../scripts/engine-selection.cjs');
const { serveFiles } = require('../scripts/serve-web.cjs');
const { locateTools } = require('./portable-tools.cjs');
const { assertUnlinked, fileInfo, openState, sha, sourceFingerprint } = require('./web-source.cjs');

const CODE = { PASS: 0, FAIL: 1, UNVERIFIED: 2 };
const GUIDE = '.cocos-agent/web-playtest.md';
const runMarker = 'cocos-web-playtest-v1';
const retainedNames = /^(?:\.web-playtest-run|build\.log|browser\.json|start\.png|step-\d+\.png|hud-(?:player|reference-on|reference-off|reference-restored|node-\d+-hidden)\.png)$/;

function receipt(status, stage, diagnostic = '', details = {}) {
    return {
        status, exit_code: CODE[status], stage, diagnostic, scope: 'plan', execution: 'NOT_STARTED',
        reused: false, build_exit_code: null, browser_exit_code: null, sdk_initialization: null, ...details,
    };
}

function capture(command, args, { timeout, signal, log, ...options } = {}) {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, { ...options, signal, windowsHide: true,
            stdio: log === undefined ? ['ignore', 'pipe', 'pipe'] : ['ignore', log, log] });
        let output = '';
        let errors = '';
        let timeoutError;
        const timer = setTimeout(() => {
            timeoutError = new Error(`命令超过 ${timeout / 1000} 秒`);
            child.kill('SIGKILL');
        }, timeout);
        child.stdout?.setEncoding('utf8').on('data', chunk => { output = (output + chunk).slice(-131072); });
        child.stderr?.setEncoding('utf8').on('data', chunk => { errors = (errors + chunk).slice(-131072); });
        let launchError;
        child.once('error', error => { launchError = error; });
        child.once('close', (code, terminatedBy) => {
            clearTimeout(timer);
            const error = timeoutError || launchError;
            if (error) reject(error);
            else resolve({ code: code ?? -1, terminatedBy, stdout: output, stderr: errors });
        });
    });
}

function sdkInitialization(project) {
    const file = path.join(project, 'temp/engine-sdk.json');
    try {
        const info = fileInfo(file);
        if (!info?.isFile() || info.size > 16384) return null;
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (data.schemaVersion !== 1 || data.status !== 'initialized') return null;
        const result = { initializedAt: data.initializedAt };
        for (const kind of ['cli', 'engine']) {
            const entry = data[kind];
            if (!['path', 'version'].every(key => typeof entry?.[key] === 'string' && entry[key])) return null;
            result[kind] = Object.fromEntries(['path', 'version', 'revision', 'source']
                .filter(key => key in entry).map(key => [key, entry[key]]));
        }
        return result;
    } catch { return null; }
}

function plainLog(log) {
    return log.replace(/\x1b\[[0-9;]*m/g, '');
}

function buildDiagnostic(log) {
    const lines = plainLog(log).trimEnd().split(/\r?\n/);
    if (log.includes('Non-assets TypeScript errors detected')) {
        for (const [i, line] of lines.entries()) {
            if (!/\bexecute-task .+ failed with code\b/i.test(line)) continue;
            const reason = lines.slice(i + 1, i + 5).map(value => value.trim()).find(value => value.startsWith('Reason:'));
            if (reason) return `${line.trim()}\n${reason}`.slice(0, 1300);
        }
    }
    const error = /\b(?:TypeError|ReferenceError|SyntaxError|ERROR|Error:|EFX\d+|TS\d{4})\b/i;
    const index = lines.findIndex(line => error.test(line));
    if (index >= 0) {
        const source = lines.slice(index + 1, index + 9).findIndex(line => /^\s*>\s*\d+\s*\|/.test(line));
        if (source >= 0) return [lines[index].slice(0, 900), ...lines.slice(index + source + 1, index + source + 3)]
            .join('\n').slice(0, 1300);
        return lines.slice(index, index + 3).join('\n').slice(0, 1300);
    }
    return lines.slice(-5).join('\n').slice(0, 1300) || 'Cocos SDK build did not produce an index.html';
}

function effectImportError(log, requested, runtime) {
    const requestedName = requested ? path.basename(requested).toLowerCase() : '';
    for (const line of plainLog(log).split(/\r?\n/)) {
        const match = /([^/\\]+?\.effect)\s+-.*?\bEFX\d+\b/i.exec(line);
        if (!match) continue;
        const name = match[1].trim().replace(/^ERROR\s+/i, '');
        const stem = name.slice(0, -'.effect'.length).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const missing = new RegExp(`(?:doesn.t contain|failed to load|cannot find)\\b[^\\n]*?${stem}(?![\\w.-])`, 'i');
        if (name.toLowerCase() === requestedName || missing.test(runtime)) return line.trim().slice(0, 1200);
    }
    return '';
}

function copyProject(root, shadow) {
    fs.mkdirSync(shadow);
    for (const name of ['assets', 'settings', 'profiles', 'extensions', 'build-templates', 'preview-template',
        'package.json', 'tsconfig.json', 'project.json', 'cocos.config.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock']) {
        const source = path.join(root, name);
        if (fs.statSync(source, { throwIfNoEntry: false })) fs.cpSync(source, path.join(shadow, name), { recursive: true, dereference: true });
    }
    const modules = path.join(root, 'node_modules');
    if (!fs.statSync(modules, { throwIfNoEntry: false })?.isDirectory()) return;
    const link = path.join(shadow, 'node_modules');
    if (process.platform !== 'win32') {
        fs.symlinkSync(modules, link, 'dir');
        return;
    }
    let diagnostic;
    try {
        fs.symlinkSync(modules, link, 'junction');
        if (fs.statSync(link, { throwIfNoEntry: false })?.isDirectory()) return;
        diagnostic = '目录联接目标不可用';
    } catch (error) { diagnostic = error.message; }
    if (fileInfo(link)?.isSymbolicLink()) fs.rmdirSync(link);
    try { fs.symlinkSync(modules, link, 'dir'); } catch (error) {
        throw new Error(`无法在试玩副本中连接 node_modules。目录联接：${diagnostic}。符号链接：${error.message}`);
    }
}

function listen(server) {
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            server.off('error', reject);
            resolve(`http://127.0.0.1:${server.address().port}/`);
        });
    });
}

function cacheEntry(file) {
    const info = fileInfo(file);
    if (!info) return { writable: true };
    if (!info.isFile() || info.nlink !== 1) return {};
    try {
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (Object.keys(data).sort().join(',') === 'artifacts,key,result') {
            return { writable: true, previous: Date.now() - info.mtimeMs < 120000 ? data : undefined };
        }
    } catch { /* Leave cache files owned by another tool in place. */ }
    return {};
}

function inside(root, file) {
    const relative = path.relative(root, file);
    return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`);
}

function buildInputFingerprint(sdk, engine, project, artifacts) {
    // SDK files and project dependencies can change while their manifests and lockfiles stay the same.
    // Scan metadata without rereading those files. ctime also changes when an editor restores mtime.
    const hash = createHash('sha256');
    const deadline = performance.now() + 8000;
    let remaining = 400000;
    const ignored = name => name === '.git' || name === '.DS_Store';
    try {
        const modules = path.join(project, 'node_modules');
        const modulesInfo = fileInfo(modules);
        if (modulesInfo && !modulesInfo.isDirectory()) return undefined;
        const dependencyRoot = modulesInfo && fs.realpathSync.native(modules);
        const engineRoot = fs.realpathSync.native(engine);
        const sdkRoots = [...new Set([fs.realpathSync.native(sdk), engineRoot])]
            .filter(root => !dependencyRoot || !inside(dependencyRoot, root));
        // Asset DB rewrites these indexes even when their contents are identical.
        const assetIndexes = new Set(['.internal', '.internal-data.json', '.internal-dependency.json', '.internal-info.json']
            .map(name => path.join(engineRoot, 'editor', 'library', name)));
        // A game inside the SDK has its own source fingerprint. Scan its dependencies as a separate scope.
        const excluded = sdkRoots.some(root => inside(root, project)) ? project : fs.realpathSync.native(artifacts);
        if (sdkRoots.some(root => inside(excluded, root))) return undefined;
        const scopes = sdkRoots.filter(root => !sdkRoots.some(other => other !== root && inside(other, root)))
            .map(root => ({ root, skip: inside(root, excluded) ? path.relative(root, excluded) : undefined, dependencies: false }));
        if (dependencyRoot) scopes.push({ root: dependencyRoot, dependencies: true });

        function covered(scope, target) {
            if (!inside(scope.root, target)) return false;
            if (scope.skip && inside(path.join(scope.root, scope.skip), target)) return false;
            return scope.dependencies || !path.relative(scope.root, target).split(path.sep).some(ignored);
        }

        function visit(file, name, scope) {
            if (--remaining < 0 || performance.now() > deadline) return false;
            const info = fs.lstatSync(file, { bigint: true });
            if (info.isDirectory()) {
                hash.update(`directory\0${name}\0${info.mode}\0`);
                for (const entry of fs.readdirSync(file).sort()) {
                    const relative = name ? name + path.sep + entry : entry;
                    if ((scope.dependencies || !ignored(entry)) && relative !== scope.skip &&
                        !visit(path.join(file, entry), relative, scope)) return false;
                }
            } else if (info.isFile()) {
                if (assetIndexes.has(file)) {
                    if (info.size > 8388608n) return false;
                    const bytes = fs.readFileSync(file);
                    hash.update(`index\0${name}\0${info.mode}\0${bytes.length}\0`).update(bytes);
                } else {
                    hash.update(`file\0${name}\0${info.dev}\0${info.ino}\0${info.mode}\0${info.size}\0${info.mtimeNs}\0${info.ctimeNs}\0`);
                }
            } else if (info.isSymbolicLink()) {
                // In-tree links, such as pnpm links, map to targets visited separately. Uncovered links disable reuse.
                const target = fs.realpathSync.native(file);
                if (!scopes.some(candidate => covered(candidate, target))) return false;
                hash.update(`link\0${name}\0${target}\0${info.ctimeNs}\0`);
            } else {
                return false;
            }
            return true;
        }

        for (const scope of scopes) {
            hash.update(`root\0${scope.root}\0`);
            if (!visit(scope.root, '', scope) || performance.now() > deadline) return undefined;
        }
        return hash.digest('hex');
    } catch { return undefined; }
}

function reusedReceipt(previous, identity, root, artifacts, source, planDigest) {
    try {
        if (previous?.key !== identity) return undefined;
        const { result } = previous;
        const folder = path.dirname(path.resolve(root, result.evidence));
        const matchingFiles = Object.entries(previous.artifacts);
        if (path.dirname(folder) === artifacts && path.basename(folder).startsWith('run-') &&
            fileInfo(folder)?.isDirectory() && result.source === source && result.plan_sha256 === planDigest &&
            ['PASS', 'FAIL'].includes(result.status) && matchingFiles.length > 0 && matchingFiles.every(([name, digest]) => {
                const file = path.join(folder, name);
                return name === path.basename(name) && retainedNames.test(name) && fileInfo(file)?.isFile() &&
                    sha(fs.readFileSync(file)) === digest;
            })) return { ...result, reused: true };
    } catch { /* A missing or changed artifact invalidates the reuse. */ }
    return undefined;
}

function pruneRuns(artifacts) {
    const owned = fs.readdirSync(artifacts).flatMap(name => {
        const folder = path.join(artifacts, name);
        const info = fileInfo(folder);
        if (!name.startsWith('run-') || !info?.isDirectory()) return [];
        const marker = path.join(folder, '.web-playtest-run');
        return fileInfo(marker)?.isFile() && fs.readFileSync(marker, 'utf8') === runMarker ? [{ folder, modified: info.mtimeMs }] : [];
    }).sort((a, b) => b.modified - a.modified);
    for (const { folder, modified } of owned.slice(4)) {
        if (Date.now() - modified <= 480000) continue;
        const names = fs.readdirSync(folder);
        if (names.every(name => retainedNames.test(name) && fileInfo(path.join(folder, name))?.isFile())) {
            for (const name of names) fs.unlinkSync(path.join(folder, name));
            try { fs.rmdirSync(folder); } catch { /* Preserve new files from a concurrent writer. */ }
        }
    }
}

function saveCache(artifacts, last, value) {
    const pending = path.join(artifacts, `.receipt-${randomUUID()}.tmp`);
    try {
        fs.writeFileSync(pending, JSON.stringify(value), { flag: 'wx' });
        fs.renameSync(pending, last);
    } finally { fs.rmSync(pending, { force: true }); }
}

function buildEnvironment(node, sdk) {
    const env = { ...process.env };
    // The per-run scratch paths are assigned after the cache lookup.
    for (const key of Object.keys(env)) {
        if (['TMPDIR', 'TMP', 'TEMP'].includes(process.platform === 'win32' ? key.toUpperCase() : key)) delete env[key];
    }
    const pathVariable = Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH';
    env[pathVariable] = [path.dirname(node), path.join(sdk, 'node_modules/.bin'), env[pathVariable] ?? ''].join(path.delimiter);
    return env;
}

async function run(context, signal) {
    const { root, planPath, artifacts, clientFile } = context;
    const info = fs.statSync(planPath, { throwIfNoEntry: false });
    if (!info?.isFile()) {
        return receipt('UNVERIFIED', 'plan', `请根据用户原需求编写 ${path.relative(root, planPath)}，逐项核对玩家输入和可观察变化。格式见 ${GUIDE}。`);
    }
    if (info.size > 128000) throw new Error('验收方案超过 128 KB');
    const planBytes = fs.readFileSync(planPath);
    const plan = JSON.parse(planBytes.toString('utf8'));
    const planDigest = sha(planBytes);
    const source = sourceFingerprint(root);
    const bindings = context.tools ?? locateTools(root);
    const { sdk, node, playwright, chrome } = bindings;
    const cli = path.join(sdk, 'dist/cli.js');
    if (!fileInfo(cli)?.isFile()) return receipt('UNVERIFIED', 'setup', '已绑定 SDK 缺少 dist/cli.js，请检查开发机 SDK。');
    const split = splitEngineSelection(sdk);
    const explicit = bindings.engine_override || (split ? process.env.COCOS_ENGINE_ROOT : undefined);
    const selection = selectedEngine(root, sdk, node, explicit);
    const { path: engine } = selection;
    assertUnlinked(root, path.relative(root, artifacts));
    fs.mkdirSync(artifacts, { recursive: true });
    const tmp = fs.mkdtempSync(path.join(artifacts, 'work-'));
    try {
        const runner = path.join(tmp, 'replay.cjs');
        fs.writeFileSync(runner, context.browser);
        fs.writeFileSync(path.join(tmp, 'hud.cjs'), context.hud);
        const localPlan = path.join(tmp, 'plan.json');
        fs.writeFileSync(localPlan, planBytes);
        const validation = await capture(node, [runner, localPlan], { timeout: 15000, signal });
        if (validation.code !== 0) {
            return receipt('UNVERIFIED', 'plan', `请核对 ${path.relative(root, planPath)} 和 ${GUIDE}。${validation.stderr.trim().slice(0, 500)}`);
        }
        const scenes = [];
        for (const name of new Set([plan.scene, ...(plan.extraScenes ?? [])])) {
            const scene = path.join(root, name);
            const meta = `${scene}.meta`;
            if (!fs.statSync(scene, { throwIfNoEntry: false })?.isFile() || !fs.statSync(meta, { throwIfNoEntry: false })?.isFile()) {
                return receipt('UNVERIFIED', 'plan', `请核对工程场景及其 .meta：${name}`);
            }
            scenes.push({ url: `db://${name}`, uuid: JSON.parse(fs.readFileSync(meta, 'utf8')).uuid });
        }
        const last = path.join(artifacts, 'latest.json');
        const { writable, previous } = cacheEntry(last);
        const buildInputs = buildInputFingerprint(sdk, engine, root, artifacts);
        const env = buildEnvironment(node, sdk);
        const identity = writable && buildInputs && sha(JSON.stringify([
            source, planDigest, sha(fs.readFileSync(clientFile)), bindings, selection, buildInputs,
            Object.keys(env).sort().map(key => [key, env[key]]),
        ]));
        const reused = identity && reusedReceipt(previous, identity, root, artifacts, source, planDigest);
        if (reused) return reused;
        pruneRuns(artifacts);
        const shadow = path.join(tmp, 'game');
        const dest = path.join(tmp, 'out/web');
        const server = serveFiles(dest);
        let url;
        try { url = await listen(server); } catch (error) {
            return receipt('UNVERIFIED', 'setup', `当前环境无法启动回环预览：${error.message}。请维护者在此受信任项目的本地终端启动 cocos tools playtest --serve，再从 PinK 试玩。`);
        }
        try {
            copyProject(root, shadow);
            if (sourceFingerprint(shadow) !== source || !fs.readFileSync(path.join(shadow, 'settings/game-agent-playtest.json')).equals(planBytes)) {
                return receipt('UNVERIFIED', 'build', '试玩副本与本次源码或方案不同，请验证当前版本。');
            }
            return await buildAndReplay({ root, tmp, artifacts, node, cli, sdk, engine, split, source, plan, planDigest, scenes,
                dest, shadow, localPlan, runner, playwright, chrome, url, last, buildInputs, identity, env, signal });
        } finally {
            server.closeAllConnections();
            await new Promise(resolve => server.close(resolve));
        }
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

async function buildAndReplay({ root, tmp, artifacts, node, cli, sdk, engine, split, source, plan, planDigest, scenes,
    dest, shadow, localPlan, runner, playwright, chrome, url, last, buildInputs, identity, env, signal }) {
    const out = fs.mkdtempSync(path.join(artifacts, 'run-'));
    fs.writeFileSync(path.join(out, '.web-playtest-run'), runMarker);
    const config = path.join(tmp, 'build.json');
    fs.writeFileSync(config, JSON.stringify({ buildPath: path.dirname(dest), outputName: 'web', debug: true,
        scenes, startScene: scenes[0].uuid }));
    const log = path.join(out, 'build.log');
    Object.assign(env, { TMPDIR: tmp, TMP: tmp, TEMP: tmp });
    const args = [cli, ...(split ? ['--engine-path', engine] : []), 'build', '--project', shadow,
        '--platform', 'web-mobile', '--build-config', config];
    const buildLog = path.relative(root, log);
    const details = { source, plan_sha256: planDigest, sdk, engine, evidence: buildLog, build_evidence: buildLog, execution: 'FAILED' };
    let build;
    try {
        const fd = fs.openSync(log, 'w');
        try { build = await capture(node, args, { cwd: sdk, timeout: 300000, env, log: fd, signal }); }
        finally { fs.closeSync(fd); }
    } catch (error) {
        return receipt('UNVERIFIED', 'build', error.message.slice(0, 1000), { ...details, sdk_initialization: sdkInitialization(shadow) });
    }
    Object.assign(details, { build_exit_code: build.code, sdk_initialization: sdkInitialization(shadow) });
    if (build.code !== 0 || !fileInfo(path.join(dest, 'index.html'))?.isFile()) {
        const diagnostic = buildDiagnostic(fs.readFileSync(log, 'utf8'));
        const infrastructure = /EPERM|EACCES|operation not permitted|permission denied|Cannot find platform register info|module not found.*node_modules/i;
        return receipt(infrastructure.test(diagnostic) ? 'UNVERIFIED' : 'FAIL', 'build', diagnostic, details);
    }
    const required = plan.meshEffect?.asset;
    let effectUuid = '';
    if (required) {
        const effect = path.join(shadow, required);
        const meta = `${effect}.meta`;
        if (!fileInfo(effect)?.isFile() || !fileInfo(meta)?.isFile()) {
            return receipt('UNVERIFIED', 'plan', `请核对 meshEffect 指定的工程资源：${required}`, details);
        }
        effectUuid = JSON.parse(fs.readFileSync(meta, 'utf8')).uuid;
        if (!effectUuid) return receipt('FAIL', 'build', `目标 Effect 没有导入 UUID：${required}`, details);
    }
    let replay;
    try {
        replay = await capture(node, [runner, localPlan, url, out, playwright, chrome, effectUuid], { timeout: 110000, env, signal });
    } catch (error) { return receipt('UNVERIFIED', 'browser', error.message.slice(0, 1000), details); }
    details.browser_exit_code = replay.code;
    const evidence = path.join(out, 'browser.json');
    if (!fileInfo(evidence)?.isFile()) return receipt('UNVERIFIED', 'browser', replay.stderr.trim().slice(0, 1000) || '浏览器没有生成回执', details);
    const report = JSON.parse(fs.readFileSync(evidence, 'utf8'));
    details.evidence = path.relative(root, evidence);
    if (CODE[report.status] !== replay.code) return receipt('UNVERIFIED', 'browser', '浏览器进程退出码和报告不一致', details);
    details.execution = 'COMPLETED';
    let result = receipt(report.status, 'browser', report.diagnostic.slice(0, 1500), details);
    if (required || report.status !== 'PASS') {
        const diagnostic = effectImportError(fs.readFileSync(log, 'utf8'), required, report.diagnostic);
        if (diagnostic) result = receipt('FAIL', 'build', diagnostic, { ...details, browser_diagnostic: report.diagnostic.slice(0, 800) });
    }
    if (buildInputs && buildInputs !== buildInputFingerprint(sdk, engine, root, artifacts)) {
        return receipt('UNVERIFIED', 'browser', '试玩期间 SDK 或项目依赖发生变化或无法复核，请验证最新版本。', details);
    }
    if (source !== sourceFingerprint(root)) {
        return receipt('UNVERIFIED', 'browser', '试玩期间游戏源码或验收方案变化，请验证最新版本。', details);
    }
    if (identity) {
        const names = ['browser.json', 'build.log', ...report.screenshots];
        const evidenceHashes = Object.fromEntries(names.map(name => {
            const file = path.join(out, name);
            if (name !== path.basename(name) || !retainedNames.test(name) || !fileInfo(file)?.isFile()) throw new Error('浏览器回执证据路径无效');
            return [name, sha(fs.readFileSync(file))];
        }));
        saveCache(artifacts, last, { key: identity, result, artifacts: evidenceHashes });
    }
    return result;
}

async function checkedRun(context, signal) {
    try { return await run(context, signal); }
    catch (error) { return receipt('UNVERIFIED', 'setup', error.message.slice(0, 1000)); }
}

const now = () => Date.now() / 1000;
const lease = db => db.prepare('SELECT owner,heartbeat FROM host WHERE id=1').get();

function hostDb(context) {
    const { root, artifacts } = context;
    assertUnlinked(root, path.relative(root, artifacts));
    return openState(path.join(artifacts, 'host.sqlite3'), 0x43574831);
}

// Run only this pinned function off the main thread. Synchronous hashing and staging can outlast the lease.
function renewLease() {
    const { parentPort, workerData } = require('node:worker_threads');
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(workerData.file, { timeout: 5000 });
    db.exec('PRAGMA trusted_schema=OFF');
    const heartbeat = db.prepare('UPDATE host SET heartbeat=? WHERE id=1 AND owner=?');
    function beat() {
        if (!heartbeat.run(Date.now() / 1000, workerData.owner).changes) throw new Error('试玩宿主租约已失效');
    }
    beat();
    const timer = setInterval(beat, 2000);
    parentPort.once('message', () => {
        clearInterval(timer);
        db.close();
    });
    parentPort.postMessage('ready');
}

async function serve(context) {
    const { root, artifacts, clientFile } = context;
    const pin = assertUnlinked(root, path.join('.cocos-agent', 'preview-client.sha256'));
    const loaded = sha(fs.readFileSync(clientFile));
    const sameClient = () => {
        try { return fs.readFileSync(pin, 'utf8').trim() === loaded && sha(fs.readFileSync(clientFile)) === loaded; }
        catch { return false; }
    };
    if (!sameClient()) throw new Error('请核对维护者登记的客户端后启动宿主');
    assertUnlinked(root, path.relative(root, artifacts));
    fs.mkdirSync(artifacts, { recursive: true });
    const owner = randomUUID().replace(/-/g, '');
    const db = hostDb(context);
    const controller = new AbortController();
    const terminate = () => controller.abort();
    let pulse;
    let held = false;
    try {
        db.exec('CREATE TABLE IF NOT EXISTS host (id INTEGER PRIMARY KEY, owner TEXT, heartbeat REAL);' +
            'CREATE TABLE IF NOT EXISTS requests (id TEXT PRIMARY KEY, owner TEXT, created REAL, result TEXT); BEGIN IMMEDIATE');
        const current = lease(db);
        if (current && current.heartbeat > now() - 12) throw new Error('本工程已有活动试玩宿主');
        db.exec('DELETE FROM requests');
        db.prepare('INSERT OR REPLACE INTO host VALUES (1,?,?)').run(owner, now());
        db.exec('COMMIT');
        held = true;
        pulse = new Worker(`(${renewLease.toString()})()`, {
            eval: true, execArgv: [], workerData: { file: path.join(artifacts, 'host.sqlite3'), owner },
        });
        pulse.on('error', terminate);
        pulse.on('exit', terminate);
        await once(pulse, 'message');
        process.on('SIGINT', terminate);
        process.on('SIGTERM', terminate);
        console.log(`Web 试玩宿主已就绪，仅服务 ${root}。Ctrl+C 结束。`);
        const find = db.prepare('SELECT id FROM requests WHERE owner=? AND result IS NULL AND created>? ORDER BY created LIMIT 1');
        const respond = db.prepare('UPDATE requests SET result=? WHERE id=? AND owner=?');
        const prune = db.prepare('DELETE FROM requests WHERE created<?');
        while (!controller.signal.aborted && lease(db)?.owner === owner) {
            const job = find.get(owner, now() - 450);
            if (!job) {
                await sleep(200);
                continue;
            }
            let result = sameClient() ? await checkedRun(context, controller.signal) : undefined;
            if (!result || !sameClient()) result = receipt('UNVERIFIED', 'host', '已登记客户端发生变化，请维护者重启本工程试玩宿主。');
            respond.run(JSON.stringify({ ...result, transport: 'project-host' }), job.id, owner);
            prune.run(now() - 480);
        }
    } finally {
        if (pulse && pulse.threadId !== -1) {
            const stopped = once(pulse, 'exit');
            pulse.postMessage('stop');
            await stopped.catch(terminate);
        }
        process.off('SIGINT', terminate);
        process.off('SIGTERM', terminate);
        try { if (held) db.prepare('DELETE FROM host WHERE owner=?').run(owner); } finally { db.close(); }
    }
}

async function requestOrRun(context) {
    if (!fileInfo(path.join(context.artifacts, 'host.sqlite3'))?.isFile()) return checkedRun(context);
    const db = hostDb(context);
    let request;
    try {
        const owner = lease(db);
        if (!owner || owner.heartbeat < now() - 12) return checkedRun(context);
        request = randomUUID().replace(/-/g, '');
        db.prepare('INSERT INTO requests VALUES (?,?,?,NULL)').run(request, owner.owner, now());
        const response = db.prepare('SELECT result FROM requests WHERE id=?');
        const deadline = process.hrtime.bigint() + 450000000000n;
        while (process.hrtime.bigint() < deadline) {
            const result = response.get(request)?.result;
            if (result) return JSON.parse(result);
            const current = lease(db);
            if (!current || current.owner !== owner.owner || current.heartbeat < now() - 12) {
                return receipt('UNVERIFIED', 'host', '本工程的授权试玩宿主已断开');
            }
            await sleep(200);
        }
        return receipt('UNVERIFIED', 'host', '等待项目试玩宿主超时');
    } finally {
        try { if (request) db.prepare('DELETE FROM requests WHERE id=?').run(request); } finally { db.close(); }
    }
}

async function main(args, options) {
    const root = fs.realpathSync.native(options.root);
    const context = { ...options, root, planPath: path.join(root, 'settings/game-agent-playtest.json'),
        artifacts: path.join(root, 'temp/game-agent-web') };
    let result;
    try {
        if (args.length === 1 && args[0] === '--serve') {
            await serve(context);
            return;
        }
        result = await requestOrRun(context);
    } catch (error) { result = receipt('UNVERIFIED', 'host', error.message.slice(0, 1000)); }
    console.log(JSON.stringify(result));
    process.exitCode = result.exit_code;
}

module.exports = { main, buildDiagnostic, copyProject, effectImportError, receipt };
