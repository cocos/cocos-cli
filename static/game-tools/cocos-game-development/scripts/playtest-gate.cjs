#!/usr/bin/env node
'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const { basename, join, relative, resolve, sep } = require('node:path');
const { parseArgs } = require('node:util');

const { sourceFingerprint, fileHash } = require('./project-files.cjs');
const { verifyBuild } = require('./playtest-build.cjs');
const { templateContext } = require('./playtest-templates.cjs');
const { inputFingerprint, inputSnapshot, sameBuildSources } = require('./playtest-inputs.cjs');
const actions = new Set(['visual', 'move', 'jump', 'fire']);
const screenshots = ['fire', 'jump', 'move', 'ready'];
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function hash(bytes) {
    return createHash('sha256').update(bytes).digest();
}

function gameFingerprint(project, toolchain) {
    const source = sourceFingerprint(project, { followDirectories: true, templates: toolchain?.templates });
    return inputFingerprint(project, source, toolchain);
}

function readJSON(path) {
    if (fs.statSync(path).size > 4_000_000) throw new Error(`playtest JSON exceeds 4 MB: ${basename(path)}`);
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(path)));
}

function evidence(path) {
    if (fs.lstatSync(path).isSymbolicLink()) throw new Error('验收报告不能指向其他路径');
    const data = readJSON(path);
    if (data?.schemaVersion !== 1 || data.status !== 'PASS') throw new Error('浏览器验收未通过，请查看 report.json');
    const { checks, errors, inputs, url, artifacts } = data;
    if (!Array.isArray(checks) || checks.length !== actions.size || new Set(checks.map(check => check?.id)).size !== actions.size
        || checks.some(check => !actions.has(check?.id) || check.status !== 'PASS')) throw new Error('画面、移动、跳跃和射击必须全部通过');
    for (const { id, control } of checks) {
        if (id !== 'visual' && (control?.matched !== false || !Number.isInteger(control.samples) || control.samples < 1 ||
            !control.before || !control.after)) throw new Error(`缺少有效的无输入对照证据：${id}，请重新试玩`);
    }
    if (!Array.isArray(errors) || errors.length || !inputs?.length || !url) throw new Error('报告需要实际预览、输入记录和无异常的运行结果');
    if (!artifacts || screenshots.some(key => !Object.hasOwn(artifacts, key))) throw new Error('报告缺少四个关键画面');
    const hashes = { 'report.json': fileHash(path).toString('hex') };
    const captures = checks.find(check => check.id === 'visual').clean ? [...screenshots, 'gameOnly'] : screenshots;
    for (const key of captures) {
        const name = artifacts[key];
        if (typeof name !== 'string' || /[/\\]/.test(name) || !name.endsWith('.png')) throw new Error(`截图路径异常: ${key}`);
        const image = join(resolve(path, '..'), name);
        if (!fs.lstatSync(image, { throwIfNoEntry: false })?.isFile()) throw new Error(`截图缺失: ${key}`);
        const raw = fs.readFileSync(image);
        if (raw.length < 33 || !raw.subarray(0, png.length).equals(png)) throw new Error(`截图无效: ${key}`);
        hashes[name] = hash(raw).toString('hex');
    }
    if (Object.keys(hashes).length !== captures.length + 1) throw new Error('各验收动作需要各自的截图');
    return { hashes, report: data };
}

function writeRecord(filename, data) {
    const temporary = `${filename}.${randomUUID()}.tmp`;
    try {
        fs.writeFileSync(temporary, JSON.stringify(data, null, 2), { flag: 'wx' });
        fs.renameSync(temporary, filename);
    } finally { fs.rmSync(temporary, { force: true }); }
}

function configDigest(config) {
    if (!config || !fs.statSync(config, { throwIfNoEntry: false })?.isFile()) throw new Error('请指定有效的 --config 试玩配置');
    const file = fs.realpathSync.native(config);
    return createHash('sha256').update(file).update('\0').update(fileHash(file)).digest('hex');
}

function checkedReport(project, root, expectedConfig, engine) {
    const latest = join(root, 'latest.json');
    const { run, config } = readJSON(latest);
    if (typeof run !== 'string' || !run.startsWith('run-') || /[/\\]/.test(run)) throw new Error('验收记录无效');
    const folder = join(root, run);
    const completion = join(folder, 'receipt.json');
    if (!fs.lstatSync(folder)?.isDirectory() || !fs.lstatSync(completion, { throwIfNoEntry: false })?.isFile()) {
        throw new Error(`最新一次试玩缺少通过记录，请核对 ${folder} 并重新试玩`);
    }
    const stored = readJSON(completion);
    if (configDigest(config) !== stored?.configHash || (expectedConfig && configDigest(expectedConfig) !== stored.configHash)) {
        throw new Error('试玩配置已改变，请重新试玩');
    }
    const report = join(folder, 'report.json');
    const { hashes: actual, report: data } = evidence(report);
    if (fs.realpathSync(report) !== report || !stored.evidence || Object.keys(actual).length !== Object.keys(stored.evidence).length
        || Object.entries(actual).some(([name, hash]) => stored.evidence[name] !== hash)) throw new Error('验收证据发生变化，请重新试玩');
    verifyBuild(readJSON(config).url, data);
    if (stored.configHash !== configDigest(config)) {
        throw new Error('验收以后游戏源码或配置发生变化，请重新试玩');
    }
    verifyProof(project, root, { buildId: stored.buildId, report: data, engine });
    if (readJSON(latest).run !== run) throw new Error('已开始新的试玩，请核对最新结果');
    return report;
}

function stateRoot(project) {
    for (const file of ['.cocos-agent', '.cocos-agent/playtests', '.cocos-agent/playtests/latest.json']) {
        if (fs.lstatSync(join(project, file), { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('验收路径不能指向其他目录');
    }
    return join(project, '.cocos-agent/playtests');
}

function prepareRoot(project) {
    const root = stateRoot(project);
    fs.mkdirSync(root, { recursive: true });
    try { fs.writeFileSync(join(root, '.gitignore'), '*\n', { flag: 'wx' }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    return root;
}

// Only the builder can associate the source it consumed with the bytes it
// produced. Never mint this association when serving or testing an existing URL.
const proofName = 'standalone-build-v5.json';
const retry = '请用 cocos build --playtest-proof 构建当前游戏并预览对应产物';

function toolchainRoots(toolchain) {
    if (toolchain === null) return null;
    // A project record is data, never a source of executable code or scanner options.
    const { sdk, engine, compileEngine, extensions, splashFiles } = toolchain;
    const absolute = file => typeof file === 'string' && resolve(file) === file;
    for (const dir of new Set([sdk, engine, compileEngine])) {
        if (!absolute(dir) || !fs.statSync(join(dir, 'package.json'), { throwIfNoEntry: false })?.isFile()) {
            throw new Error('构建所用的 CLI 或引擎目录不可用，' + retry);
        }
    }
    if (extensions !== undefined && (!absolute(extensions) || !fs.statSync(extensions, { throwIfNoEntry: false })?.isDirectory())) {
        throw new Error('内置扩展目录不可用，' + retry);
    }
    if (!Array.isArray(splashFiles) || splashFiles.length > 2 || !splashFiles.every(absolute)) {
        throw new Error('缺少有效的启动图记录，' + retry);
    }
    return { sdk, engine, compileEngine, extensions, splashFiles, templates: templateContext(toolchain.templates) };
}

// --build-config is a separate input from the browser's --config. Keep the
// original absolute lookup path so a replaced file or link is checked again.
function proofInputs(project, roots, buildConfig, { observeOnly = false } = {}) {
    const source = sourceFingerprint(project, { followDirectories: true, templates: roots?.templates });
    const splash = roots?.splashFiles.map(file => {
        if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
            if (!observeOnly) throw new Error('自定义启动图不可用，' + retry);
            return [file, null];
        }
        return [file, fileHash(file).toString('hex')];
    });
    const snapshot = config => inputSnapshot(project, JSON.stringify([source, splash, config]), roots || undefined);
    if (buildConfig === null) return snapshot(null);
    const { path, sha256 } = buildConfig ?? {};
    if (typeof path !== 'string' || resolve(path) !== path || typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) {
        throw new Error('缺少有效的 --build-config 记录，' + retry);
    }
    let current = null;
    try {
        if (fs.statSync(path).isFile()) current = fileHash(path).toString('hex');
    } catch { /* Missing and unreadable configurations both invalidate a proof. */ }
    if (!observeOnly && current !== sha256) throw new Error('--build-config 已改变或不可读，' + retry);
    return snapshot([path, current]);
}

function beginBuild(project, toolchain = null, buildConfig = null) {
    project = fs.realpathSync.native(project);
    const target = join(prepareRoot(project), proofName);
    const prior = fs.lstatSync(target, { throwIfNoEntry: false });
    if (prior && (!prior.isFile() || readJSON(target)?.kind !== proofName)) throw new Error('试玩构建记录路径已被占用');
    const id = randomUUID();
    writeRecord(target, { kind: proofName, id });
    const roots = toolchainRoots(toolchain);
    const before = proofInputs(project, roots, buildConfig);
    return dest => {
        if (!dest) throw new Error('构建没有返回 Web 产物目录');
        // The CLI reports a project:// URL, including ../ for external output.
        if (dest.startsWith('project://')) dest = resolve(project, dest.slice('project://'.length));
        const files = Object.create(null);
        const chunk = Buffer.allocUnsafe(1024 * 1024);
        function visit(dir, prefix) {
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                const file = join(dir, entry.name);
                const name = prefix + entry.name;
                if (entry.isDirectory()) visit(file, name + '/');
                else if (entry.isFile()) files[name] = fileHash(file, chunk).toString('hex');
            }
        }
        visit(dest, '');
        if (!files['index.html']) throw new Error('构建缺少 Web 入口 index.html');
        const after = proofInputs(project, roots, buildConfig);
        if (!sameBuildSources(before, after)) throw new Error('构建期间游戏输入已改变，请确认导入完成后重新构建');
        if (readJSON(target).id !== id) throw new Error('已有更新的试玩构建');
        const proof = { kind: proofName, id, inputs: after.digest, toolchain: roots, buildConfig, files };
        if (Buffer.byteLength(JSON.stringify(proof, null, 2)) >= 4_000_000) throw new Error('试玩构建记录超过 4 MB');
        writeRecord(target, proof);
    };
}

function readProof(root) {
    const target = join(root, proofName);
    if (!fs.lstatSync(target, { throwIfNoEntry: false })?.isFile()) return null;
    const proof = readJSON(target);
    if (proof?.kind !== proofName || typeof proof.id !== 'string' || !proof.id) throw new Error('试玩构建记录无效，' + retry);
    if (proof.inputs && proof.toolchain !== null) {
        const templates = proof.toolchain?.templates;
        if (!templates?.platform || !templates.taskName || !templates.dirname) {
            throw new Error('缺少 Web 构建模板选择记录，' + retry);
        }
    }
    return proof;
}

function verifyProof(project, root, { buildId, report, engine }) {
    const proof = readProof(root);
    if (!proof?.inputs || !proof.files) throw new Error('缺少当前源码的构建记录，' + retry);
    if (report && proof.id !== buildId) throw new Error('试玩构建记录已更新，请对最新产物重新试玩');
    const roots = toolchainRoots(proof.toolchain);
    if (engine && (!roots || fs.realpathSync.native(engine) !== fs.realpathSync.native(roots.engine))) {
        throw new Error('构建使用的引擎与 --engine-path 不一致，' + retry);
    }
    const inputs = proofInputs(project, roots, proof.buildConfig).digest;
    if (proof.inputs !== inputs) throw new Error('源码、SDK 或依赖与构建记录不符，' + retry);
    if (readProof(root)?.id !== proof.id) throw new Error('核对期间构建记录已更新，请重试');
    if (!report) return proof.id;
    const base = new URL('.', report.url).pathname;
    for (const [url, digest] of Object.entries(report.build.files)) {
        const pathname = new URL(url, report.url).pathname;
        const name = decodeURIComponent(pathname.slice(base.length));
        const file = !name || name.endsWith('/') ? name + 'index.html' : name;
        if (!pathname.startsWith(base) || proof.files[file] !== digest) throw new Error('预览资源与本次构建不一致，' + retry);
    }
}

function deliveryFingerprint(project) {
    const root = stateRoot(project);
    const latest = join(root, 'latest.json');
    const proof = readProof(root);
    const inputs = proof?.inputs
        ? proofInputs(project, toolchainRoots(proof.toolchain), proof.buildConfig, { observeOnly: true }).digest
        : gameFingerprint(project);
    const source = hash(JSON.stringify([proof?.id, inputs])).toString('hex');
    if (!fs.lstatSync(latest, { throwIfNoEntry: false })?.isFile()) return source;
    // Detect a new attempt or a config-only edit, without requiring previews for pure discussion.
    const { run, config } = readJSON(latest);
    const current = config && fs.statSync(config, { throwIfNoEntry: false })?.isFile() ? configDigest(config) : '';
    return hash(JSON.stringify([source, run, current])).toString('hex');
}

function status(project, config, engine) {
    try { return { report: checkedReport(project, stateRoot(project), config, engine) }; }
    catch (error) { return { error: error.message }; }
}

function run(project, config, engine) {
    const root = prepareRoot(project);
    const folder = fs.mkdtempSync(join(root, 'run-'));
    // Publish once, before validating inputs. An older run can only complete its own receipt.
    const latest = join(root, 'latest.json');
    writeRecord(latest, { run: basename(folder), config });
    const configHash = configDigest(config);
    const report = join(folder, 'report.json');
    let buildId;
    try { buildId = verifyProof(project, root, { engine }); }
    catch (error) {
        console.log('UNVERIFIED ' + error.message);
        return 1;
    }
    const child = spawnSync(process.execPath, [join(__dirname, 'playtest-web.cjs'), '--config', fs.realpathSync.native(config), '--out', folder],
        { cwd: project, stdio: ['ignore', 'ignore', 'inherit'], timeout: 450000, killSignal: 'SIGKILL' });
    if (child.error?.code === 'ETIMEDOUT') {
        console.log(`UNVERIFIED 浏览器试玩超时，请检查预览服务后重试。本次证据路径 ${folder}`);
        return 1;
    }
    if (child.error) throw child.error;
    if (child.status !== 0) {
        const state = fs.existsSync(report) && readJSON(report).status === 'UNVERIFIED' ? 'UNVERIFIED' : 'NEEDS_PLAYTEST';
        console.log(`${state} 浏览器验收未通过。本次证据路径 ${folder}`);
        return 1;
    }
    const { hashes, report: data } = evidence(report);
    verifyBuild(readJSON(config).url, data);
    if (configDigest(config) !== configHash) {
        throw new Error('试玩中发生了代码或配置变化，请重新构建、预览并试玩');
    }
    try { verifyProof(project, root, { buildId, report: data, engine }); }
    catch (error) {
        console.log('UNVERIFIED ' + error.message);
        return 1;
    }
    writeRecord(join(folder, 'receipt.json'), { buildId, configHash, evidence: hashes });
    if (readJSON(latest).run !== basename(folder)) throw new Error('已开始新的试玩，请核对最新结果');
    console.log(`PASS ${report}`);
    return 0;
}

function main(args) {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
        project: { type: 'string' }, config: { type: 'string' }, 'engine-path': { type: 'string' },
        help: { type: 'boolean', short: 'h' },
    } });
    if (values.help) {
        console.log('Usage: cocos tools playtest-gate [--project <game>] fingerprint|status|run [--config <config>]');
        console.log('Before run, serve the output of cocos build --project <game> --platform web-mobile --playtest-proof');
        return 0;
    }
    const project = fs.realpathSync(resolve(values.project ?? '.'));
    if (!fs.statSync(join(project, 'package.json'), { throwIfNoEntry: false })?.isFile()) throw new Error('在游戏项目根运行验收');
    if (positionals.length !== 1) throw new Error('指定 fingerprint、status 或 run');
    if (positionals[0] === 'fingerprint') { console.log(gameFingerprint(project)); return 0; }
    if (positionals[0] === 'status') {
        const result = status(project, values.config, values['engine-path']);
        console.log(result.report ? `PASS ${result.report}` : `NEEDS_PLAYTEST ${result.error}`);
        return result.report ? 0 : 1;
    }
    if (positionals[0] === 'run') return run(project, values.config && resolve(values.config), values['engine-path']);
    throw new Error('使用 run 时必须指定 --config');
}

if (require.main === module) {
    try { process.exitCode = main(process.argv.slice(2)); }
    catch (error) { console.error(error.message); process.exitCode = 1; }
}
module.exports = { beginBuild, gameFingerprint, deliveryFingerprint, evidence, status, main };
