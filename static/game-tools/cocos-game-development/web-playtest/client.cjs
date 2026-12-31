'use strict';

const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { Worker } = require('node:worker_threads');
const { matchesPlaytestEngine, realPath, resolvePlaytestEngine, sdkComponentManagerPath } = require('../scripts/engine-selection.cjs');
const { buildPlatform, projectPlan, projectSnapshot } = require('../scripts/project-files.cjs');
const { buildEnvironment, executionKey, matchesLaunchScenes, receiptKeyFor, toolKey } = require('../scripts/playtest-identity.cjs');
const { inputFingerprint, sameBuildSources } = require('../scripts/playtest-inputs.cjs');
const { validateEvidence } = require('../scripts/playtest-quality.cjs');
const { requestTimeoutMs, replayTimeout } = require('../scripts/playtest-budget.cjs');
const { serveFiles } = require('../scripts/serve-web.cjs');
const { buildInputFingerprint } = require('./build-inputs.cjs');
const { locateBrowser } = require('./portable-tools.cjs');
const { assertUnlinked, fileInfo, openState, playtestGuide, projectScenes, readPlanFile, sha, sourceFingerprint, unmigratedRootSceneFormat } = require('./web-source.cjs');

const CODE = { PASS: 0, FAIL: 1, UNVERIFIED: 2 };
const insufficientTime = '剩余试玩时间不足以完成所有对照观察。请保留已锁定的验收条件。若需拆分方案，先与开发者确认。';
const runMarker = 'cocos-web-playtest-v1';
const retainedNames = /^(?:\.web-playtest-run|build\.log|browser\.json|start\.png|game-only\.png|step-\d+\.png|hud-(?:player|reference-on|reference-off|reference-restored|node-\d+-hidden)\.png)$/;

function receipt(status, stage, diagnostic = '', details = {}) {
    return {
        status, exit_code: CODE[status], stage, diagnostic, scope: 'plan', execution: 'NOT_STARTED',
        reused: false, build_exit_code: null, browser_exit_code: null, sdk_initialization: null, ...details,
    };
}

function capture(command, args, { timeout, deadline = Infinity, signal, log, watchParent, ...options } = {}) {
    return new Promise((resolve, reject) => {
        signal?.throwIfAborted();
        timeout = Math.min(timeout, Math.floor(deadline - performance.now()));
        if (timeout <= 0) throw new Error('试玩请求超时');
        const stdio = log === undefined ? ['ignore', 'pipe', 'pipe'] : ['ignore', log, log];
        if (watchParent) stdio.push('ipc');
        const child = spawn(command, args, { ...options, signal, windowsHide: true, stdio });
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

// A full CLI may use a downloaded engine and vice versa. Run both installers
// in the selected Node process, so downloads and lock waits can be terminated
// together, and SDK progress output cannot corrupt the JSON receipt.
async function prepareWebBuild({ sdk, engine, node }, { deadline, signal, env }) {
    const components = sdkComponentManagerPath(sdk);
    const parts = fs.statSync(path.join(engine, '.engine-parts/engine.json'), { throwIfNoEntry: false })?.isFile()
        && path.join(sdk, 'dist/core/engine/parts');
    if (!components && !parts) return;
    const script = `
// A forcibly stopped host (including Windows termination) cannot abort its controller.
process.once('disconnect', () => process.exit(1));
process.channel.unref();
const [components, parts, platform, enginePath] = process.argv.slice(1);
(async () => {
    if (components) await require(components).ensurePlatformComponents(platform);
    if (parts) await require(parts).ensureEnginePlatform(platform, { enginePath });
})().catch(error => { console.error(error.message || String(error)); process.exitCode = 1; });
`;
    const result = await capture(node, ['-e', script, '--', components || '', parts || '', buildPlatform, engine],
        { cwd: sdk, env, deadline, signal, killSignal: 'SIGKILL', watchParent: true, timeout: requestTimeoutMs });
    if (result.code !== 0) throw new Error(result.stderr.trim().slice(-950) || '无法准备 Web 构建组件');
}

function sdkInitialization(project) {
    const file = path.join(project, 'temp/engine-sdk.json');
    try {
        const info = fileInfo(file);
        if (!info) return null;
        if (!info.isFile() || info.size > 16384) return;
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (data.schemaVersion !== 1 || data.status !== 'initialized') return;
        const result = { initializedAt: data.initializedAt };
        for (const kind of ['cli', 'engine']) {
            const entry = data[kind];
            if (!['path', 'version'].every(key => typeof entry?.[key] === 'string' && entry[key])) return;
            result[kind] = Object.fromEntries(['path', 'version', 'revision', 'source']
                .filter(key => key in entry).map(key => [key, entry[key]]));
        }
        return result;
    } catch { /* Invalid evidence cannot stand in for an older SDK without a record. */ }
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
    const wanted = requested?.replaceAll('\\', '/');
    for (const line of plainLog(log).split(/\r?\n/)) {
        const match = /^(.+?\.effect)\s+-.*?\bEFX\d+\b/i.exec(line);
        if (!match) continue;
        // The CLI's Effect importer names shaders relative to assets/effects. Build logs
        // can also give db://assets URLs or absolute (including Windows) paths.
        const file = match[1].trim().replaceAll('\\', '/').replace(/^.*\bERROR\b[:\]]*\s+/i, '');
        const asset = /(?:^|[\s/])(assets\/.+)$/.exec(file)?.[1];
        const source = asset ? path.posix.normalize(asset) : path.posix.join('assets/effects', file);
        if (source === wanted) return line.trim().slice(0, 1200);
        const name = path.posix.basename(source);
        if (!runtime || (wanted && path.posix.basename(wanted) === name)) continue;
        const stem = name.slice(0, -'.effect'.length).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const missing = new RegExp(`(?:doesn.t contain|failed to load|cannot find)\\b[^\\n]*?${stem}(?![\\w.-])`, 'i');
        if (missing.test(runtime)) return line.trim().slice(0, 1200);
    }
    return '';
}

function copyProject(root, shadow, files, rewrites) {
    // Callers with only a file list still need the same path relocations.
    if (!rewrites) {
        const plan = projectPlan(root);
        files ??= plan.files;
        rewrites = plan.rewrites;
    }
    fs.mkdirSync(shadow);
    for (const name of files) {
        if (name === 'node_modules/.package-lock.json') continue;
        const source = path.join(root, name);
        if (fs.statSync(source, { throwIfNoEntry: false })) fs.cpSync(source, path.join(shadow, name), { recursive: true, dereference: true });
    }
    for (const [name, content] of rewrites) fs.writeFileSync(path.join(shadow, name), content);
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

function reusedReceipt(previous, identity, root, artifacts, source, planDigest, tools, plan, startScene) {
    try {
        if (previous?.key !== identity) return undefined;
        const { result } = previous;
        if (!matchesPlaytestEngine(result, tools)) return;
        const folder = path.dirname(path.resolve(root, result.evidence));
        const matchingFiles = Object.entries(previous.artifacts);
        if (path.dirname(folder) === artifacts && path.basename(folder).startsWith('run-') &&
            fileInfo(folder)?.isDirectory() && result.source === source && result.plan_sha256 === planDigest &&
            ['PASS', 'FAIL'].includes(result.status) && matchingFiles.length > 0 && matchingFiles.every(([name, digest]) => {
                const file = path.join(folder, name);
                return name === path.basename(name) && retainedNames.test(name) && fileInfo(file)?.isFile() &&
                    sha(fs.readFileSync(file)) === digest;
            })) {
            if (result.status === 'PASS') {
                if (!previous.artifacts['browser.json'] || (plan.quality?.visual && !previous.artifacts['game-only.png'])) return;
                const report = JSON.parse(fs.readFileSync(path.join(folder, 'browser.json'), 'utf8'));
                if (report.status !== 'PASS' || !matchesLaunchScenes(plan, report, startScene)) return;
                if (plan.quality) validateEvidence(plan.quality, report.quality);
            }
            // Only the original call created these files. Reusing the evidence
            // must never explain another change to project dependencies.
            const reused = { ...result, reused: true };
            delete reused.compiler_cache;
            return reused;
        }
    } catch { /* A missing or changed artifact invalidates the reuse. */ }
    return undefined;
}

function pruneRuns(artifacts) {
    // Another foreground playtest can retire the same evidence between any two operations.
    function ifPresent(read) {
        try { return read(); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    const owned = fs.readdirSync(artifacts).flatMap(name => {
        const folder = path.join(artifacts, name);
        const info = fileInfo(folder);
        if (!name.startsWith('run-') || !info?.isDirectory()) return [];
        const marker = path.join(folder, '.web-playtest-run');
        return fileInfo(marker)?.isFile() && ifPresent(() => fs.readFileSync(marker, 'utf8')) === runMarker
            ? [{ folder, modified: info.mtimeMs }] : [];
    }).sort((a, b) => b.modified - a.modified);
    for (const { folder, modified } of owned.slice(4)) {
        if (Date.now() - modified <= 480000) continue;
        const names = ifPresent(() => fs.readdirSync(folder));
        if (names?.every(name => retainedNames.test(name) && fileInfo(path.join(folder, name))?.isFile())) {
            for (const name of names) ifPresent(() => fs.unlinkSync(path.join(folder, name)));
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

function attachGoalIdentity(root, result, inputs, identity) {
    if (!fileInfo(path.join(root, '.cocos-agent/game-goal.sqlite3'))?.isFile()) return;
    result.build_inputs = inputs.digest;
    if (identity && result.local_resources_only) result.build_identity = identity;
}

function activeTools(context, resolved = resolvePlaytestEngine(context.root, context)) {
    const { playwright, chrome } = context.tools?.chrome ? context.tools : locateBrowser(context.root, resolved);
    const tools = { ...resolved, playwright, chrome };
    return { ...tools, key: toolKey(tools) };
}

function sameBinding(context, tools) {
    try { return activeTools(context).key === tools.key; }
    catch { return false; }
}

// Validate before either side of the host queue selects or prepares an SDK.
function readPlan({ root, planPath }) {
    try {
        return readPlanFile(root, planPath);
    } catch (error) {
        return { error: receipt('UNVERIFIED', 'plan', error.message) };
    }
}

async function run(context, signal) {
    const deadline = context.deadline ?? performance.now() + requestTimeoutMs;
    const { root, planPath, artifacts, clientFile } = context;
    const { plan, planBytes, error } = readPlan(context);
    if (error) return error;
    if (!plan) {
        return receipt('UNVERIFIED', 'plan', `请根据用户原需求编写 ${path.relative(root, planPath)}，逐项核对玩家输入和可观察变化。${playtestGuide(root).note}`);
    }
    const planDigest = sha(planBytes);
    let resolved;
    try { resolved = resolvePlaytestEngine(root, context, { prepare: context.prepareEngine }); }
    catch (error) {
        if (context.requestEngineKey !== undefined) return { retryInForeground: true };
        throw error;
    }
    if (context.requestEngineKey !== undefined && context.requestEngineKey !== resolved.engineKey) {
        return { retryInForeground: true };
    }
    let tools;
    try { tools = activeTools(context, resolved); }
    catch (error) {
        if (context.requestExecutionKey) return { retryInForeground: true };
        throw error;
    }
    // A Goal must be reproducible by the calling terminal at status/Stop.
    // Fall back before provisioning, copying the game or running a browser.
    if (context.requestExecutionKey && executionKey(tools) !== context.requestExecutionKey) {
        return { retryInForeground: true };
    }
    const { sdk, node } = tools;
    assertUnlinked(root, path.relative(root, artifacts));
    fs.mkdirSync(artifacts, { recursive: true });
    const tmp = fs.mkdtempSync(path.join(artifacts, 'work-'));
    try {
        const runner = path.join(tmp, 'replay.cjs');
        fs.writeFileSync(runner, context.browser);
        const localPlan = path.join(tmp, 'plan.json');
        fs.writeFileSync(localPlan, planBytes);
        const validation = await capture(node, [runner, localPlan], { timeout: 15000, deadline, signal });
        if (validation.code !== 0) {
            const guideInfo = playtestGuide(root);
            const hint = guideInfo.guide
                ? (guideInfo.conflicting
                    ? `和 ${guideInfo.guide}（sceneFormat=${guideInfo.format}，需使用 ${guideInfo.extension}）`
                    : `和 ${guideInfo.guide}`)
                : `（${guideInfo.note}）`;
            return receipt('UNVERIFIED', 'plan', `请核对 ${path.relative(root, planPath)} ${hint}。${validation.stderr.trim().slice(0, 500)}`);
        }
        const minimumMs = Number(validation.stdout);
        if (!Number.isSafeInteger(minimumMs) || minimumMs <= 0) {
            return receipt('UNVERIFIED', 'plan', '未取得有效的试玩时间预算，请核对试玩客户端。');
        }
        if (!replayTimeout(minimumMs, deadline - performance.now())) return receipt('UNVERIFIED', 'plan', insufficientTime);
        const env = buildEnvironment(node, sdk);
        await prepareWebBuild(tools, { deadline, signal, env });
        const { source, files, rewrites } = projectSnapshot(root);
        let scenes;
        try { scenes = projectScenes(root, plan); }
        catch (error) { return receipt('UNVERIFIED', 'plan', error.message); }
        const last = path.join(artifacts, 'latest.json');
        const { writable, previous } = cacheEntry(last);
        const snapshot = () => buildInputFingerprint(tools, root, artifacts, deadline);
        const before = snapshot();
        if (before?.diagnostic) return receipt('UNVERIFIED', 'setup', before.diagnostic, { source, plan_sha256: planDigest });
        const receiptKey = writable && before?.reusable
            ? receiptKeyFor({ source, planDigest, pin: sha(fs.readFileSync(clientFile)), tools, env })
            : () => undefined;
        // Build identity cannot reproduce the machine load and frame cadence of this request.
        const lookup = !plan.quality?.performance && receiptKey(before);
        const reused = lookup && reusedReceipt(previous, lookup, root, artifacts, source, planDigest, tools, plan, scenes[0].uuid);
        if (reused) {
            // The original run may predate the Goal. Use the validated cache key.
            attachGoalIdentity(root, reused, before, lookup);
            return sameBinding(context, tools) && sourceFingerprint(root) === source ? reused
                : receipt('UNVERIFIED', 'setup', '核对回执期间源码、SDK 或工具配置已变化，请重新试玩。');
        }
        pruneRuns(artifacts);
        const shadow = path.join(tmp, 'game');
        const dest = path.join(tmp, 'out/web');
        const server = serveFiles(dest);
        let url;
        try { url = await listen(server); } catch (error) {
            return receipt('UNVERIFIED', 'setup', `当前环境无法启动回环预览：${error.message}。请维护者在此受信任项目的本地终端启动 cocos tools playtest --serve，再从 PinK 试玩。`);
        }
        try {
            copyProject(root, shadow, files, rewrites);
            if (sourceFingerprint(shadow, { project: root }) !== source || !fs.readFileSync(path.join(shadow, 'settings/game-agent-playtest.json')).equals(planBytes)) {
                return receipt('UNVERIFIED', 'build', '试玩副本与本次源码、模块解析结果或方案不同，请核对脚本映射和依赖后重新试玩。');
            }
            return await buildAndReplay({ context, tools, tmp, source, plan, planDigest, scenes, dest, shadow, localPlan,
                runner, url, last, snapshot, before, receiptKey, env, signal, deadline, minimumMs });
        } finally {
            server.closeAllConnections();
            await new Promise(resolve => server.close(resolve));
        }
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

async function buildAndReplay({ context, tools, tmp, source, plan, planDigest, scenes, dest, shadow, localPlan,
    runner, url, last, snapshot, before, receiptKey, env, signal, deadline, minimumMs }) {
    const { root, artifacts } = context;
    const { node, cli, sdk, engine, split, playwright, chrome } = tools;
    const out = fs.mkdtempSync(path.join(artifacts, 'run-'));
    fs.writeFileSync(path.join(out, '.web-playtest-run'), runMarker);
    const config = path.join(tmp, 'build.json');
    fs.writeFileSync(config, JSON.stringify({ buildPath: path.dirname(dest), outputName: 'web', debug: true,
        scenes, startScene: scenes[0].uuid }));
    const log = path.join(out, 'build.log');
    env = { ...env, TMPDIR: tmp, TMP: tmp, TEMP: tmp };
    const args = [cli, ...(split ? ['--engine-path', engine] : []), 'build', '--project', shadow,
        '--platform', buildPlatform, '--build-config', config];
    const buildLog = path.relative(root, log);
    const details = { source, plan_sha256: planDigest, sdk, engine, compile_engine: before?.compileEngine, engine_key: tools.engineKey,
        evidence: buildLog, build_evidence: buildLog, execution: 'FAILED' };
    // When the compiler is itself a game dependency, the outer hooks see
    // its cache too. Bind their exact project-only fingerprints to this run.
    const projectInputs = () => inputFingerprint(root, source, { deadline });
    const priorProject = before?.nestedCompiler && projectInputs();
    let build;
    try {
        const fd = fs.openSync(log, 'w');
        try { build = await capture(node, args, { cwd: sdk, timeout: 300000, deadline, env, log: fd, signal }); }
        finally { fs.closeSync(fd); }
    } catch (error) {
        return receipt('UNVERIFIED', 'build', error.message.slice(0, 1000), { ...details, sdk_initialization: sdkInitialization(shadow) ?? null });
    }
    const initialized = sdkInitialization(shadow);
    Object.assign(details, { build_exit_code: build.code, sdk_initialization: initialized ?? null });
    if (build.code !== 0 || !fileInfo(path.join(dest, 'index.html'))?.isFile()) {
        const diagnostic = buildDiagnostic(fs.readFileSync(log, 'utf8'));
        const infrastructure = /EPERM|EACCES|operation not permitted|permission denied|Cannot find platform register info|module not found.*node_modules/i;
        return receipt(infrastructure.test(diagnostic) ? 'UNVERIFIED' : 'FAIL', 'build', diagnostic, details);
    }
    if (initialized === undefined || !matchesPlaytestEngine(details, tools)) {
        return receipt('UNVERIFIED', 'build', '无法确认构建实际初始化的 CLI 或引擎与本次选择一致，请核对 SDK 和构建日志。', details);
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
    // Freeze the compiler outputs before replay. Keep the actual browser
    // diagnostics even when a changed input later disqualifies this attempt.
    const built = before && snapshot();
    const sourcesMatch = sameBuildSources(before, built);
    const updatedProject = priorProject && sourcesMatch && projectInputs();
    const timeout = replayTimeout(minimumMs, deadline - performance.now());
    if (!timeout) return receipt('UNVERIFIED', 'plan', insufficientTime, details);
    let replay;
    try {
        replay = await capture(node, [runner, localPlan, url, out, playwright, chrome, effectUuid, scenes[0].uuid], { timeout, env, signal });
    } catch (error) { return receipt('UNVERIFIED', 'browser', error.message.slice(0, 1000), details); }
    details.browser_exit_code = replay.code;
    const evidence = path.join(out, 'browser.json');
    if (!fileInfo(evidence)?.isFile()) return receipt('UNVERIFIED', 'browser', replay.stderr.trim().slice(0, 1000) || '浏览器没有生成回执', details);
    const report = JSON.parse(fs.readFileSync(evidence, 'utf8'));
    details.evidence = path.relative(root, evidence);
    if (CODE[report.status] !== replay.code) return receipt('UNVERIFIED', 'browser', '浏览器进程退出码和报告不一致', details);
    details.execution = 'COMPLETED';
    if (report.status === 'PASS' && !matchesLaunchScenes(plan, report, scenes[0].uuid)) {
        return receipt('UNVERIFIED', 'browser', '无法核对所有试玩页面的启动场景 UUID。', details);
    }
    if (plan.quality && report.status === 'PASS') {
        try {
            validateEvidence(plan.quality, report.quality);
            if (plan.quality.visual && (!report.screenshots.includes('game-only.png') || !fileInfo(path.join(out, 'game-only.png'))?.isFile())) {
                throw new Error('Missing game-only.png');
            }
        } catch (error) {
            return receipt('UNVERIFIED', 'browser', '浏览器质量证据不完整：' + error.message, details);
        }
    }
    details.local_resources_only = report.localResourcesOnly === true;
    let result = receipt(report.status, 'browser', report.diagnostic.slice(0, 1500), details);
    if (required || report.status !== 'PASS') {
        const diagnostic = effectImportError(fs.readFileSync(log, 'utf8'), required, report.status === 'PASS' ? '' : report.diagnostic);
        if (diagnostic) result = receipt('FAIL', 'build', diagnostic, { ...details, browser_diagnostic: report.diagnostic.slice(0, 800) });
    }
    if (!before && result.status === 'PASS') {
        return receipt('UNVERIFIED', 'browser', '无法核对 SDK 和项目依赖，请检查外部链接及扫描范围后重新试玩。', details);
    }
    let identity;
    if (before) {
        if (!sourcesMatch) {
            const diagnostic = built?.diagnostic ?? (built ? '构建期间 SDK 或项目依赖发生变化，请验证最新版本。'
                : '构建后无法复核 SDK 或项目依赖，请检查外部链接及扫描范围。');
            return receipt('UNVERIFIED', 'build', diagnostic, details);
        }
        const current = snapshot();
        if (built.digest !== current?.digest) {
            const diagnostic = current?.diagnostic ?? (current ? '试玩期间 SDK 或项目依赖发生变化，请验证最新版本。'
                : '试玩后无法复核 SDK 或项目依赖，请检查外部链接及扫描范围。');
            return receipt('UNVERIFIED', 'browser', diagnostic, details);
        }
        if (current.reusable) identity = receiptKey(built);
        attachGoalIdentity(root, result, current, identity);
    }
    if (!sameBinding(context, tools)) {
        return receipt('UNVERIFIED', 'browser', '试玩期间 SDK 或工具配置已变化或无法复核，请重新试玩。', details);
    }
    if (source !== sourceFingerprint(root)) {
        return receipt('UNVERIFIED', 'browser', '试玩期间游戏源码或验收方案变化，请验证最新版本。', details);
    }
    // Include the change in fresh evidence so feedback can still check it
    // when the terminal supplies no stdout.
    if (updatedProject && updatedProject !== priorProject) {
        result.compiler_cache = { before: priorProject, after: updatedProject };
    }
    if (identity) {
        const names = ['browser.json', 'build.log', ...report.screenshots];
        const evidenceHashes = Object.fromEntries(names.map(name => {
            const file = path.join(out, name);
            if (name !== path.basename(name) || !retainedNames.test(name) || !fileInfo(file)?.isFile()) throw new Error('浏览器回执证据路径无效');
            return [name, sha(fs.readFileSync(file))];
        }));
        // Keep the latest attempt and evidence even when its network inputs cannot be replayed.
        saveCache(artifacts, last, { key: details.local_resources_only ? identity : null, result, artifacts: evidenceHashes });
    }
    return result;
}

async function checkedRun(context, signal) {
    try { return await run(context, signal); }
    catch (error) { return receipt('UNVERIFIED', 'setup', error.message.slice(0, 1000)); }
}

const now = () => Date.now() / 1000;
const lease = db => db.prepare('SELECT owner,heartbeat FROM host WHERE id=1').get();
// A default request has its own scope, never an empty prefix. Version the
// lease so an older host cannot accept a request without checking the digest.
const engineScope = engine => sha(JSON.stringify(['cocos-engine-host-v2', engine ?? null]));

function hostDb(context) {
    const { root, artifacts } = context;
    assertUnlinked(root, path.relative(root, artifacts));
    return openState(path.join(artifacts, 'host.sqlite3'), 0x43574831,
        `CREATE TABLE IF NOT EXISTS host (id INTEGER PRIMARY KEY, owner TEXT, heartbeat REAL);
         CREATE TABLE IF NOT EXISTS requests (id TEXT PRIMARY KEY, owner TEXT, created REAL, result TEXT)`);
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
    const owner = engineScope(context.engineOverride) + ':' + randomUUID();
    const db = hostDb(context);
    const controller = new AbortController();
    const terminate = () => controller.abort();
    let pulse;
    let held = false;
    try {
        db.exec('BEGIN IMMEDIATE');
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
        const find = db.prepare('SELECT id,created FROM requests WHERE owner=? AND result IS NULL AND created>? ORDER BY created LIMIT 1');
        const respond = db.prepare('UPDATE requests SET result=? WHERE id=? AND owner=?');
        const prune = db.prepare('DELETE FROM requests WHERE created<?');
        while (!controller.signal.aborted && lease(db)?.owner === owner) {
            const job = find.get(owner, now() - requestTimeoutMs / 1000);
            if (!job) {
                await sleep(200);
                continue;
            }
            const deadline = performance.now() + requestTimeoutMs - (now() - job.created) * 1000;
            // Only compare a digest. Never accept a path or arguments from the project-writable queue.
            const [requestEngineKey, , requestExecutionKey] = job.id.split(':');
            let result = sameClient() ? await checkedRun({ ...context, deadline, requestEngineKey, requestExecutionKey }, controller.signal) : undefined;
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
        if (!owner || owner.heartbeat < now() - 12 ||
            owner.owner.split(':')[0] !== engineScope(context.engineOverride)) return checkedRun(context);
        // Check the effective SDK as well as the option. The two processes can
        // see different profiles, COCOS_ENGINE_ROOT values or CLI installations.
        const deadline = performance.now() + requestTimeoutMs;
        const { plan, error } = readPlan(context);
        if (error) return error;
        const selected = plan
            ? resolvePlaytestEngine(context.root, context, { prepare: context.prepareEngine }) : undefined;
        request = (selected?.engineKey ?? '') + ':' + randomUUID();
        // Ordinary preview callers can still delegate to a browser-only host.
        if (context.goal && selected) request += ':' + executionKey(activeTools(context, selected));
        db.prepare('INSERT INTO requests VALUES (?,?,?,NULL)').run(request, owner.owner, now());
        const response = db.prepare('SELECT result FROM requests WHERE id=?');
        while (performance.now() < deadline) {
            const current = lease(db);
            if (!current || current.owner !== owner.owner || current.heartbeat < now() - 12) {
                return receipt('UNVERIFIED', 'host', '本工程的授权试玩宿主已断开');
            }
            const raw = response.get(request)?.result;
            if (raw) {
                const result = JSON.parse(raw);
                if (selected && resolvePlaytestEngine(context.root, context).engineKey !== selected.engineKey) {
                    return receipt('UNVERIFIED', 'host', '等待试玩期间 SDK 或引擎绑定发生变化，请验证最新版本。');
                }
                if (result.retryInForeground) return checkedRun({ ...context, deadline, prepareEngine: false });
                if ((result.status === 'PASS' || (result.status === 'FAIL' && result.build_exit_code === 0))
                    && (!selected || !matchesPlaytestEngine(result, selected))) {
                    return receipt('UNVERIFIED', 'host', '宿主回执与本次选择的 CLI 或引擎不一致，请检查项目绑定。');
                }
                return result;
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
        if (args[0] === '--playtest-engine') {
            context.engineOverride = realPath(args[1]);
            args = args.slice(2);
        }
        if (args.length === 1 && args[0] === '--serve') {
            await serve(context);
            return;
        }
        // Resolve the new engine before deriving the queue identity. The
        // request never grants the host permission to download a base SDK.
        context.goal = args.at(-1) === '--goal';
        if (context.goal) args = args.slice(0, -1);
        context.prepareEngine = args.length === 1 && args[0] === '--prepare-engine';
        result = await requestOrRun(context);
    } catch (error) { result = receipt('UNVERIFIED', 'host', error.message.slice(0, 1000)); }
    console.log(JSON.stringify(result));
    process.exitCode = result.exit_code;
}

module.exports = { main, buildDiagnostic, copyProject, effectImportError, prepareWebBuild, pruneRuns, readPlan, receipt, replayTimeout, unmigratedRootSceneFormat };
