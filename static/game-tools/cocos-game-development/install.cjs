'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { isUtf8 } = require('node:buffer');
const { parseArgs } = require('node:util');
const { conflictPath, inspectPlaytestGuideFormat, installed, isPlaytestGuide, markdownFiles, older, receiptHosts, receiptSceneFormat, record, registerDistribution, release, releaseFiles, resolvePlaytestGuideOriginFormat, toolFile } = require('./scripts/agent-release.cjs');
const { projectSceneFormat, realPath, toolProfile } = require('./scripts/engine-selection.cjs');
const { ensureStateIgnore } = require('./scripts/engine-state.cjs');

const PACKAGE = 'cocos-game-development';
const SKILL_PATH = `.agents/skills/${PACKAGE}`;
const DOCS_PATH = `docs/game-agent/${PACKAGE}`;
const TOOLS_PATH = `tools/${PACKAGE}`;
const HERE = __dirname;
const MARKDOWN = path.resolve(HERE, '../../game-agent', PACKAGE);
const OLD_RECEIPT = '.cocos-game-development-install.json';
const SKILL_RECEIPT = '.cocos-agent/skill-install.json';
const TOOLS_RECEIPT = '.cocos-agent/tools-install.json';
const HOOK_NODE = '.cocos-agent/hook-node-path';
const PREVIEW_PIN = '.cocos-agent/preview-client.sha256';
const PREVIEW_HOOK = '.github/hooks/cocos-game-development-preview.json';

// Shared modules loaded by the shipped hooks. Standalone commands, optional hook
// entry points, samples and Markdown can keep project edits independently.
const hookDependencies = new Set([
    'scripts/game-goal.cjs', 'scripts/game-profile.cjs', 'scripts/game-qa.cjs',
    'hooks/hook-io.cjs', 'hooks/pink-command-preview.cjs', 'hooks/pink-project-preview.cjs',
    'hooks/pink-preview-feedback.cjs', 'hooks/pinned-preview.cjs', 'hooks/project-role.cjs',
    'scripts/agent-release.cjs', 'scripts/agent-update.cjs', 'scripts/scene-hint.cjs', 'scripts/capabilities.cjs',
]);

function referencedHook(project, name) {
    if (!name.startsWith('hooks/') || !name.endsWith('.cjs')) return false;
    const folder = checkedPath(project, '.github/hooks');
    if (!lstat(folder)?.isDirectory()) return false;
    return fs.readdirSync(folder).some(filename => {
        const file = path.join(folder, filename);
        return filename.endsWith('.json') && lstat(file)?.isFile()
            && fs.readFileSync(file, 'utf8').replace(/\\+/g, '/').includes(`${TOOLS_PATH}/${name}`);
    });
}

function runtimeConflict(project, name, current, previous, latest, hosts) {
    // Older installers recorded the new hash even when they left an incompatible
    // projectFiles array in place. The Web hook now requires the function API.
    if (name === 'scripts/project-files.cjs') return true;
    if (['hooks/host-bridge.cjs', 'hooks/pink-startup-check.cjs', 'hooks/pink-delivery-stop.cjs',
        'hooks/claude-asset-review.cjs'].includes(name)) {
        if (hosts && (name !== 'hooks/claude-asset-review.cjs' || hosts.includes('claude'))) return true;
    }
    if (current && current !== 'occupied' && previous === latest) return false;
    // A project may remove an optional entry point, but an active hook must
    // keep its executable. Reject the upgrade before updating either tree.
    if ((!current || current === 'occupied') && referencedHook(project, name)) return true;
    return hookDependencies.has(name) || /^scripts\/(?:engine|playtest)-.+\.cjs$/.test(name);
}

const oldCheck = `python3 ${SKILL_PATH}/scripts/engine_update.py check`;
const ruleTemplate = `# Cocos 游戏开发

复用 PinK 本轮的 Cocos 开工回执；缺少回执时从工程根运行 \`${oldCheck}\`。
\`CURRENT\`、\`DEFERRED\` 直接开发。遇到具体能力问题时查[对应技能](${SKILL_PATH}/SKILL.md)。\`FIRST\`、\`UPDATE\`、\`LEARNING\` 按[增量学习](${SKILL_PATH}/references/updates.md)处理。
改动玩法后优先运行工程已有的试玩工具，实际操作玩家输入，按当前版本回执交付。缺少工具时按[实际预览和试玩](${SKILL_PATH}/references/delivery-playtest.md)执行。
`;
const priorRule = ruleTemplate.replace(`${oldCheck}\`。`,
    `cocos tools engine-update check\`。CLI 不在 PATH 时运行 \`python3 -B ${TOOLS_PATH}/scripts/engine_update.py check\`。`);
const projectRule = ruleTemplate.replace(`${oldCheck}\`。`,
    `cocos tools engine-update check\`。CLI 不在 PATH 时，用 \`${HOOK_NODE}\` 登记的本机 Node.js 从工程根运行 \`${TOOLS_PATH}/scripts/engine-update.cjs check\`。`);

function digest(data) {
    return createHash('sha256').update(data).digest('hex');
}

function jsonBytes(data) {
    return Buffer.from(`${JSON.stringify(data, null, 2)}\n`);
}

function readJSON(filename) {
    return JSON.parse(fs.readFileSync(filename, 'utf8').replace(/^\uFEFF/, ''));
}

function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function lstat(filename) {
    return fs.lstatSync(filename, { throwIfNoEntry: false });
}

function validateRelative(name) {
    if (!name || name.includes('\\') || name.includes(':') || path.posix.isAbsolute(name)
        || name.split('/').some(part => !part || part === '.' || part === '..')) {
        throw new Error(`无效的安装相对路径：${name}`);
    }
}

function validateHashes(files) {
    if (!isRecord(files) || Object.keys(files).length === 0) {
        throw new Error('技能文件清单无效');
    }
    for (const [name, value] of Object.entries(files)) {
        validateRelative(name);
        if (name.split('/')[0] === OLD_RECEIPT || typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) {
            throw new Error(`技能文件清单无效：${name}`);
        }
    }
    return files;
}

function checkedPath(root, relative) {
    validateRelative(relative);
    let target = root;
    for (const part of relative.split('/')) {
        target = path.join(target, part);
        if (lstat(target)?.isSymbolicLink()) {
            throw new Error(`目标含路径链接，停止安装：${target}`);
        }
    }
    return target;
}

function fileState(filename) {
    const stats = lstat(filename);
    if (!stats) return { hash: null };
    if (!stats.isFile()) throw new Error(`目标路径已被其他类型占用：${filename}`);
    const data = fs.readFileSync(filename);
    return { data, mode: stats.mode & 0o777, hash: digest(data) };
}

function fileHash(filename) {
    return fileState(filename).hash;
}

// Only an explicit upgrade may repair Git's LF/CRLF conversion of distributed text.
// Writes still compare the original bytes and the launcher always checks its exact pin.
function matchesRelease(filename, current, expected, upgrade) {
    if (current === expected) return true;
    if (!upgrade || !expected || !current || current === 'occupied' || !/\.(?:cjs|json|md|sha256|ts|effect)$/.test(filename)) return false;
    const bytes = fs.readFileSync(filename);
    if (!isUtf8(bytes) || digest(bytes) !== current) return false;
    const lf = bytes.toString('utf8').replaceAll('\r\n', '\n');
    return digest(lf) === expected || digest(lf.replaceAll('\n', '\r\n')) === expected;
}

const LOCK_CODES = new Set(['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY']);

// A brief Windows sharing violation may clear while a scanner releases the file.
// Re-read the destination on every attempt, including during rollback.
function retryLocked(operation) {
    for (let attempt = 0; ; attempt++) {
        try { return operation(); }
        catch (error) {
            if (attempt >= 3 || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * 2 ** attempt);
        }
    }
}

function removeFile(filename, expected, changes) {
    retryLocked(() => {
        const before = fileState(filename);
        if (before.hash === null) return;
        if (before.hash !== expected) throw new Error(`文件在安装期间发生变化，已保留：${filename}`);
        fs.unlinkSync(filename);
        changes?.push({ filename, before, published: null });
    });
}

function writeFile(filename, data, mode, previous, journal) {
    const parent = path.dirname(filename);
    const created = fs.mkdirSync(parent, { recursive: true });
    // Layout detection distinguishes an absent target from an existing directory.
    if (created) journal?.push({ filename, created });
    const stage = fs.mkdtempSync(path.join(parent, '.cocos-install-'));
    const temporary = path.join(stage, 'file');
    let published = false;
    try {
        fs.writeFileSync(temporary, data, { mode });
        const before = retryLocked(() => {
            const state = fileState(filename);
            if (state.hash !== previous) throw new Error(`文件在安装期间发生变化，保留现场；请重试：${filename}`);
            if (previous !== null) fs.renameSync(temporary, filename);
            return state;
        });
        if (previous === null) {
            try {
                fs.linkSync(temporary, filename);
            } catch (error) {
                // Some volumes do not allow hard links. An exclusive copy still protects an occupied name.
                if (!['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'EXDEV'].includes(error.code)) throw error;
                fs.copyFileSync(temporary, filename, fs.constants.COPYFILE_EXCL);
            }
        }
        published = true;
        journal?.push({ filename, before, published: digest(data) });
    } finally {
        try {
            fs.rmSync(stage, { recursive: true, force: true, maxRetries: 4, retryDelay: 25 });
        } catch (error) {
            if (!published || !LOCK_CODES.has(error?.code)) throw error;
            console.warn(`临时安装目录暂被占用，已保留：${stage}`);
        }
    }
}

// A launcher, its pin and the ownership receipts must move together. Record
// only completed writes, so a locked destination never needs to be replaced
// during rollback. Check ownership again before undoing each change.
function withInstallRollback(project, apply) {
    const journal = [];
    // The local binding is the only destination outside this project. A failed
    // update must not redirect the next startup check to a different CLI.
    const profile = toolProfile(project);
    const profilePath = realPath(profile);
    function check(filename) {
        if (filename === profile && realPath(filename) === profilePath) return filename;
        return checkedPath(project, path.relative(project, filename).split(path.sep).join('/'));
    }
    function write(filename, data, mode, previous) {
        writeFile(check(filename), data, mode, previous, journal);
    }
    try {
        return apply({ write, formatConflicts: [], preservedGuides: [], remove: (filename, expected) => removeFile(check(filename), expected, journal) });
    } catch (error) {
        const failures = [];
        for (const { filename, before, published, created } of journal.reverse()) {
            try {
                check(filename);
                if (created) {
                    if (filename !== profile) pruneEmptyParents(filename, path.dirname(created));
                } else if (before.hash === null) removeFile(filename, published);
                else writeFile(filename, before.data, before.mode, published);
            } catch (failure) {
                failures.push(failure.message);
            }
        }
        if (failures.length) throw new Error(`${error.message}\n部分文件未能恢复：${failures.join('\n')}`, { cause: error });
        throw error;
    }
}

function docsText(text) {
    return text.replaceAll(`${SKILL_PATH}/SKILL.md`, `${DOCS_PATH}/GUIDE.md`).replaceAll(SKILL_PATH, DOCS_PATH);
}

function docsFiles(pinkDocs, sceneFormat) {
    const files = markdownFiles(MARKDOWN, sceneFormat);
    if (!pinkDocs) return files;
    return new Map([...files].map(([name, { data, mode }]) => [name === 'SKILL.md' ? 'GUIDE.md' : name, {
        data: Buffer.from(docsText(data.toString('utf8'))), mode,
    }]));
}

function toolFiles() {
    const files = new Map();
    for (const folder of ['scripts', 'hooks', 'examples']) {
        const payload = releaseFiles(path.join(HERE, folder), toolFile);
        for (const [name, file] of payload) files.set(`${folder}/${name}`, file);
    }
    files.delete('hooks/host-install.cjs');
    return files;
}

function validateProject(project) {
    const metadata = readJSON(path.join(project, 'package.json'));
    if (!isRecord(metadata)) throw new Error('目标 package.json 无效');
    const freshPink = isRecord(metadata.pink) && metadata.pink.from === 'pink'
        && lstat(path.join(project, 'assets'))?.isDirectory();
    if (!freshPink && !(lstat(path.join(project, 'settings'))?.isDirectory() && (metadata.creator || metadata.pink))) {
        throw new Error('请指定含 settings/ 的 Cocos 游戏工程或已生成 assets/ 的 PinK 新工程');
    }
}

function receiptBytes(files, layout, sceneFormat, hosts) {
    const sorted = Object.fromEntries(Object.keys(files).sort().map(key => [key, files[key]]));
    return jsonBytes({ format: 1, skill: PACKAGE, layout, sceneFormat, hosts, files: sorted });
}

function readReceipt(filename, layout, legacy = false) {
    const record = readJSON(filename);
    if (!isRecord(record) || record.format !== 1 || record.skill !== PACKAGE
        || (record.layout ?? (legacy ? layout : null)) !== layout) {
        throw new Error(`已有安装清单无法识别，保留原文件：${filename}`);
    }
    return { files: validateHashes(record.files), sceneFormat: receiptSceneFormat(record), hosts: receiptHosts(record) };
}

function hasDocsInstall(project) {
    const receipt = checkedPath(project, SKILL_RECEIPT);
    if (lstat(receipt)?.isFile()) return readJSON(receipt)?.layout === DOCS_PATH;
    return Boolean(lstat(checkedPath(project, `${DOCS_PATH}/${OLD_RECEIPT}`))?.isFile());
}

function localHash(root, name) {
    try {
        const filename = checkedPath(root, name);
        return lstat(filename)?.isDirectory() ? 'occupied' : fileHash(filename);
    } catch (error) {
        if (error.code === 'ENOTDIR') return 'occupied';
        throw error;
    }
}

function planTree(project, layout, files, receiptName, options) {
    const target = checkedPath(project, layout);
    if (lstat(target) && !lstat(target).isDirectory()) throw new Error(`分发目标已被占用：${target}`);
    const receipt = checkedPath(project, receiptName);
    const receiptHash = fileHash(receipt);
    const prior = receiptHash ? readReceipt(receipt, layout) : null;
    const priorRelease = receiptName === SKILL_RECEIPT ? installed(project, true) : null;
    return planFiles(project, { target, layout, files, receipt, receiptHash,
        previous: prior?.files ?? options.legacy ?? {}, previousFormat: prior?.sceneFormat ?? 'json',
        previousConflicts: priorRelease?.formatConflicts, previousPreserved: priorRelease?.preservedGuides, ...options });
}

// The normal installer and approved updates must agree on byte ownership.
// Generated Web files use project-relative paths and their original flat manifest.
function planFiles(project, { target, layout, files, receipt, receiptHash, previous, upgrade, legacy, automatic, hosts,
    sceneFormat, previousFormat, previousConflicts = [], previousPreserved = [], switching = false }) {
    const web = !layout;
    const latest = validateHashes(Object.fromEntries([...files].map(([name, { data }]) => [name, digest(data)])));
    const hashes = [...files.keys()].map(name => [name, localHash(target, name)]);
    const newTree = !receiptHash && !legacy && hashes.every(([name, old]) => old === null || old === latest[name]);
    if (!receiptHash && !legacy && !newTree) {
        throw new Error(`无法识别已有的同名分发文件，保留现有目录：${target}`);
    }
    if (!upgrade && !newTree && hashes.some(([name, old]) => old !== latest[name])) {
        throw new Error(`目标已有不同内容。需要安全更新时显式传 --upgrade：${target}`);
    }
    const writes = [];
    const removals = [];
    let kept = 0;
    const installed = { ...previous };
    const changingDocs = Boolean(!web && upgrade && sceneFormat && sceneFormat !== previousFormat && (receiptHash || legacy));
    const priorDocs = changingDocs ? docsFiles(layout === DOCS_PATH, previousFormat) : undefined;
    const isFileHash = value => typeof value === 'string' && value !== 'occupied';
    const formatConflicts = [];
    const preservedGuides = [];
    const relative = name => layout ? layout + '/' + name : name;
    const priorGuideMap = new Map();
    for (const entry of [...previousPreserved, ...previousConflicts]) {
        const file = typeof entry === 'string' ? entry : entry?.file;
        if (file && !priorGuideMap.has(file)) {
            priorGuideMap.set(file, typeof entry === 'string' ? { file, hash: null, format: null } : entry);
        }
    }
    const stillMatchesPrior = (entry, currentHash) => Boolean(entry
        && isFileHash(currentHash)
        && (entry.hash === null || currentHash === entry.hash));
    // Track preserved retired/unowned guides across format round-trips (text -> json -> text -> json)
    // separately from write ownership, refreshing the recorded hash and origin format on re-edit.
    for (const [file, entry] of priorGuideMap) {
        if (!layout || !file.startsWith(layout + '/')) continue;
        const name = file.slice(layout.length + 1);
        if (files.has(name)) continue;
        const currentHash = localHash(target, name);
        if (isFileHash(currentHash)) {
            const originFormat = stillMatchesPrior(entry, currentHash) ? (entry.format ?? previousFormat) : previousFormat;
            const preserved = { file, hash: currentHash, format: originFormat };
            preservedGuides.push(preserved);
            if (originFormat !== sceneFormat) formatConflicts.push(preserved);
        }
    }
    if (priorDocs) {
        for (const name of priorDocs.keys()) {
            if (files.has(name) || !Object.hasOwn(previous, name)) continue;
            const dest = checkedPath(target, name);
            const old = localHash(target, name);
            if (old !== null && matchesRelease(dest, old, previous[name], upgrade)) removals.push({ dest, old });
            else if (old !== null) {
                kept++;
                if (isFileHash(old)) {
                    const rel = relative(name);
                    const priorGuide = priorGuideMap.get(rel);
                    const originFormat = stillMatchesPrior(priorGuide, old) ? (priorGuide.format ?? previousFormat) : previousFormat;
                    const preserved = { file: rel, hash: old, format: originFormat };
                    preservedGuides.push(preserved);
                    if (originFormat !== sceneFormat) formatConflicts.push(preserved);
                }
                console.log(`场景格式已切换，保留本地修改的旧指南：${dest}`);
            }
            delete installed[name];
        }
    }
    for (const [name, old] of hashes) {
        const dest = checkedPath(target, name);
        const expected = Object.hasOwn(previous, name) ? previous[name] : null;
        // A confirmed incremental update must not reformat unchanged files.
        // Explicit --upgrade retains the installer's line-ending repair mode.
        if (automatic && old !== latest[name] && old && expected && name !== PREVIEW_PIN && !name.endsWith('/bench-preview.cjs')
            && (expected === latest[name] || expected === old) && matchesRelease(dest, old, latest[name], true)) continue;
        if (old !== latest[name] && !matchesRelease(dest, old, expected, upgrade)) {
            const state = old === null ? '本地删除' : '本地修改或已有自定义文件';
            // The installed hooks import the runtime directly. Never update their callers
            // while leaving a missing dependency or an edited older implementation behind.
            const clientConflict = web && name !== '.cocos-agent/web-playtest.md'
                && (expected !== latest[name] || name === PREVIEW_PIN || name.endsWith('.cjs'));
            if (clientConflict || (layout === TOOLS_PATH && runtimeConflict(project, name, old, expected, latest[name], hosts))) {
                throw new Error(`工具运行时升级冲突（${state}），请保留自定义改动，核对并恢复原分发文件后重试：${dest}`);
            }
            if (changingDocs && (name === 'SKILL.md' || name === 'GUIDE.md')) {
                throw new Error(`场景格式切换前，请先备份自定义内容、恢复原入口文件（${state}）：${dest}，运行 cocos agent install --upgrade 后再重新合入定制。`);
            }
            kept++;
            if (!automatic || switching || changingDocs) console.log(`保留${state}：${dest}`);
            const rel = relative(name);
            const priorGuide = priorGuideMap.get(rel);
            if (isFileHash(old)) {
                const differsByFormat = priorDocs && !priorDocs.get(name)?.data.equals(files.get(name).data);
                const playtest = isPlaytestGuide(rel);
                const playtestMismatch = playtest && inspectPlaytestGuideFormat(dest, sceneFormat) === 'incompatible';
                if (differsByFormat || (web && switching && name.endsWith('.md')) || priorGuide || playtestMismatch) {
                    const matchesPrior = stillMatchesPrior(priorGuide, old);
                    const originFormat = playtest
                        ? resolvePlaytestGuideOriginFormat({
                            filePath: dest,
                            sceneFormat,
                            previousFormat,
                            priorGuide,
                            matchesPrior,
                        })
                        : matchesPrior ? (priorGuide.format ?? previousFormat) : previousFormat;
                    const preserved = { file: rel, hash: old, format: originFormat };
                    preservedGuides.push(preserved);
                    if (originFormat !== sceneFormat) formatConflicts.push(preserved);
                }
            }
            continue;
        }
        installed[name] = latest[name];
        if (old === latest[name]) continue;
        const { data, mode } = files.get(name);
        writes.push({ dest, data, mode: old === null ? mode : fs.statSync(dest).mode & 0o777, old });
    }
    return {
        receipt, receiptHash, writes, removals, kept, formatConflicts, preservedGuides,
        baseline: !receiptHash && legacy ? receiptBytes(previous, layout, previousFormat) : null,
        latest: web ? jsonBytes(installed) : receiptBytes(installed, layout, sceneFormat, hosts),
    };
}

function applyTree({ receipt, receiptHash, baseline, writes, removals, latest, formatConflicts, preservedGuides }, transaction) {
    const { write, remove } = transaction;
    transaction.formatConflicts?.push(...formatConflicts);
    transaction.preservedGuides?.push(...preservedGuides);
    let old = receiptHash;
    if (baseline) {
        write(receipt, baseline, 0o644, old);
        old = digest(baseline);
    }
    for (const entry of writes) write(entry.dest, entry.data, entry.mode, entry.old);
    for (const entry of removals) remove(entry.dest, entry.old);
    if (digest(latest) !== old) write(receipt, latest, 0o644, old);
}

function checkFormatUpgrade(previous, target, sceneFormat) {
    if (previous && previous.sceneFormat !== sceneFormat && older(previous.version, target.version)) {
        throw new Error(`AGENT_OLDER_CLI 场景格式已变更为 ${sceneFormat}，请使用新版 CLI 执行 cocos agent update。`);
    }
}

// Updating an existing installation must never repeat workspace setup, opt
// into new hooks, reprovision browsers, or re-authorize a custom preview.
function planReleaseUpdate(project, previous, target, sceneFormat = projectSceneFormat(project, { strict: true })) {
    const previousFormat = receiptSceneFormat(previous || {});
    const normalizedPrevious = { ...previous, sceneFormat: previousFormat };
    const canonical = release(HERE, sceneFormat);
    checkFormatUpgrade(normalizedPrevious, canonical, sceneFormat);
    const { pinkDocs, web, hosts } = normalizedPrevious;
    const upgradeCodex = require('./hooks/host-install.cjs').planCodexUpgrade(project, hosts);
    const switching = previousFormat !== sceneFormat;
    validateNodeRuntime();
    validateProject(project);
    const layout = pinkDocs ? DOCS_PATH : SKILL_PATH;
    for (const name of [SKILL_RECEIPT, TOOLS_RECEIPT]) {
        if (!lstat(checkedPath(project, name))?.isFile()) throw new Error(`缺少安装清单，保留原工程：${name}`);
    }
    const plans = [
        planTree(project, layout, docsFiles(pinkDocs, sceneFormat), SKILL_RECEIPT, { upgrade: true, automatic: true, sceneFormat }),
        planTree(project, TOOLS_PATH, toolFiles(), TOOLS_RECEIPT, { upgrade: true, automatic: true, switching, hosts }),
    ];
    const { checkLegacyWeb, nextFiles, webInstall, webPending } = require('./web-playtest/install.cjs');
    const receipt = checkedPath(project, webInstall);
    const receiptHash = fileHash(receipt);
    if (lstat(checkedPath(project, webPending)) || Boolean(receiptHash) !== web) {
        throw new Error('Web 试玩安装记录不一致，请核对后重试。');
    }
    if (web) {
        const webHashes = validateHashes(readJSON(receipt));
        checkLegacyWeb(project, webHashes);
        const generated = nextFiles(null, pinkDocs, { sceneFormat, pink: !hosts || hosts.includes('pink') });
        const files = new Map(Object.entries(generated).map(([name, data]) => [name, { data, mode: 0o644 }]));
        plans.push(planFiles(project, { target: project, files, receipt, receiptHash, previous: webHashes, upgrade: true, automatic: true,
            sceneFormat, previousFormat, switching,
            previousConflicts: normalizedPrevious.formatConflicts, previousPreserved: normalizedPrevious.preservedGuides }));
    }
    return () => withInstallRollback(project, transaction => {
        for (const plan of plans) applyTree(plan, transaction);
        const { formatConflicts, preservedGuides, write } = transaction;
        if (upgradeCodex) upgradeCodex(write);
        const hash = record(module.exports, project, normalizedPrevious, canonical, { pinkDocs, web, sceneFormat, formatConflicts, preservedGuides }, write);
        return {
            hash, formatConflicts, preservedGuides,
            count: plans.reduce((count, plan) => count + plan.writes.length, upgradeCodex ? 1 : 0),
            kept: plans.reduce((count, plan) => count + plan.kept, 0),
        };
    });
}

// Older embedded updaters call plan() followed by record() with the same
// object. Publish here too, then let their redundant hash check be a no-op.
function planUpdate(project, previous) {
    const sceneFormat = projectSceneFormat(project, { strict: true });
    const apply = planReleaseUpdate(project, previous, release(HERE, sceneFormat), sceneFormat);
    return () => {
        const result = apply();
        previous.hash = result.hash;
        previous.sceneFormat = sceneFormat;
        previous.formatConflicts = result.formatConflicts;
        previous.preservedGuides = result.preservedGuides;
        return result;
    };
}

function install(project, upgrade = false, pinkDocs = false, transaction, sceneFormat = projectSceneFormat(project, { strict: true }), hosts) {
    validateNodeRuntime();
    validateProject(project);
    if (pinkDocs && lstat(path.join(project, SKILL_PATH))) {
        throw new Error(`工程已有 ${SKILL_PATH}。请沿用现有安装或迁移该技能及引用它的入口和 Hook。`);
    }
    if (!pinkDocs && hasDocsInstall(project)) {
        throw new Error('工程已有按需文档安装。继续原布局请传 --pink-docs，更新时加 --upgrade。');
    }
    const layout = pinkDocs ? DOCS_PATH : SKILL_PATH;
    const target = checkedPath(project, layout);
    const created = !lstat(target);
    const oldReceipt = checkedPath(target, OLD_RECEIPT);
    let legacy = null;
    if (lstat(oldReceipt)?.isFile()) {
        legacy = readReceipt(oldReceipt, layout, true).files;
    } else if (!pinkDocs && !created && upgrade) {
        const known = validateHashes(readJSON(path.join(HERE, 'previous-install.json')));
        if (Object.entries(known).some(([name, hash]) => localHash(target, name) === hash)) legacy = known;
    }
    if (pinkDocs && lstat(path.join(target, 'SKILL.md'))) {
        throw new Error(`现有文档目录含其他入口，已保留：${target}`);
    }
    const docs = planTree(project, layout, docsFiles(pinkDocs, sceneFormat), SKILL_RECEIPT, { upgrade, legacy, sceneFormat });
    const tools = planTree(project, TOOLS_PATH, toolFiles(), TOOLS_RECEIPT, { upgrade, hosts });
    function apply(changes) {
        applyTree(tools, changes);
        applyTree(docs, changes);
        installHookRuntime(project, changes.write);
    }
    if (transaction) apply(transaction);
    else withInstallRollback(project, apply);
    console.log(`已核对 Markdown 技能：${target}，CLI 工具：${path.join(project, TOOLS_PATH)}`);
    return created;
}

function projectEntry(project, pinkDocs = false, upgrade = false, write = writeFile, pink = true) {
    const filename = path.join(project, 'AGENTS.md');
    const present = lstat(filename);
    const old = present?.isFile() ? fs.readFileSync(filename) : null;
    const newline = old?.includes('\r\n') ? '\r\n' : '\n';
    const render = rule => Buffer.from((pinkDocs ? docsText(rule) : rule).replaceAll('\n', newline));
    const data = render(pink ? projectRule : projectRule.replace('复用 PinK 本轮', '复用宿主本轮'));
    if (old?.equals(data)) return;
    if (!present) {
        write(filename, data, 0o644, null);
    } else if (upgrade && old && [ruleTemplate, priorRule].some(rule => old.equals(render(rule)))) {
        write(filename, data, present.mode & 0o777, digest(old));
    } else {
        console.log(`已有项目入口，保留原文件或链接：${filename}\n需维护者另行同意，方可加入以下路由：\n${data.toString('utf8')}`);
    }
}

function validateNodeRuntime() {
    const [major, minor] = process.versions.node.split('.').map(Number);
    if (major < 22 || (major === 22 && minor < 17)) throw new Error('Cocos 工具需要 Node.js 22.17 或更高版本。');
    if (/[\r\n]/.test(process.execPath)) throw new Error('Node.js 路径包含换行，请改用其他 Node.js 安装路径。');
}

function installHookRuntime(project, write = writeFile) {
    validateNodeRuntime();
    const folder = checkedPath(project, '.cocos-agent');
    fs.mkdirSync(folder, { recursive: true });
    ensureStateIgnore(project, ['/hook-node-path']);
    const filename = checkedPath(project, HOOK_NODE);
    const oldNode = fileHash(filename);
    const node = `${process.execPath}\n`;
    if (oldNode !== digest(node)) write(filename, node, 0o600, oldNode);
}

const shellQuote = value => `'${value.replaceAll("'", "'\\''")}'`;
const powerShellQuote = value => `'${value.replaceAll("'", "''")}'`;

function hookAction(entry, timeout, args = []) {
    const localCommand = `IFS= read -r cocos_hook_node < ${shellQuote(HOOK_NODE)} && exec "$cocos_hook_node" --disable-warning=ExperimentalWarning "$@"`;
    const command = `/bin/sh -c ${shellQuote(localCommand)} cocos-hook ${[entry, ...args].map(shellQuote).join(' ')}`;
    const windows = `& (Get-Content -LiteralPath ${powerShellQuote(HOOK_NODE)} -Encoding UTF8 -TotalCount 1 -ErrorAction Stop) ${['--disable-warning=ExperimentalWarning', entry, ...args].map(powerShellQuote).join(' ')}`;
    return { type: 'command', command, windows, cwd: '.', timeout };
}

function legacyAction(entry, timeout, flags = '-B ') {
    return { type: 'command', command: `python3 ${flags}${entry}`, windows: `py -3 ${flags}${entry}`, cwd: '.', timeout };
}

function hookConfig(events, makeAction) {
    return jsonBytes({ hooks: Object.fromEntries(events.map(([event, timeout]) => [event, [makeAction(timeout)]])) });
}

function planHookConfig(target, data, legacy, upgrade) {
    const stats = lstat(target);
    if (stats && !stats.isFile()) return;
    const current = fileHash(target);
    if (current === digest(data)) return () => {};
    const candidates = [data, ...(Array.isArray(legacy) ? legacy : [legacy])];
    if (current !== null && (!upgrade || !candidates.some(value =>
        value && matchesRelease(target, current, digest(value), upgrade)))) return;
    return (write = writeFile, beforeWrite) => {
        beforeWrite?.();
        write(target, data, 0o644, current);
    };
}

function writeHookConfig(target, data, legacy, upgrade, beforeWrite, write) {
    const apply = planHookConfig(target, data, legacy, upgrade);
    if (!apply) return false;
    apply(write, beforeWrite);
    return true;
}

function checkOtherHooks(folder, managed, pattern) {
    for (const name of lstat(folder)?.isDirectory() ? fs.readdirSync(folder) : []) {
        const existing = path.join(folder, name);
        if (existing === managed || !name.endsWith('.json')) continue;
        if (!lstat(existing)?.isFile() || pattern.test(fs.readFileSync(existing, 'utf8'))) return existing;
    }
    return null;
}

function previewHookTarget(project) {
    const target = checkedPath(project, PREVIEW_HOOK);
    const conflict = checkOtherHooks(path.dirname(target), target, /(?:pink[_-]delivery[_-]stop|web-request)\.(?:py|[cm]?js)\b/);
    if (conflict) throw new Error(`请维护者核对 ${conflict} 并选择一套交付检查，已有文件保留。`);
    return target;
}

function requireHook(project, entry) {
    const file = checkedPath(project, `${TOOLS_PATH}/${entry}`);
    if (!lstat(file)?.isFile()) throw new Error(`保留本地修改，无法登记缺失的 Hook 入口：${file}`);
}

function installHook(project, filename, events, entry, legacyEntry, { pinkDocs, upgrade, pattern, flags, omitLegacyNewline, write }) {
    const folder = checkedPath(project, '.github/hooks');
    const target = path.join(folder, filename);
    const data = hookConfig(events, timeout => hookAction(`${TOOLS_PATH}/${entry}`, timeout));
    const legacy = [TOOLS_PATH, pinkDocs ? DOCS_PATH : SKILL_PATH].map(layout =>
        hookConfig(events, timeout => legacyAction(`${layout}/${legacyEntry}`, timeout, flags)));
    // Earlier distributions copied the startup template verbatim without a trailing newline.
    if (omitLegacyNewline) legacy.push(...legacy.map(value => value.subarray(0, -1)));
    if (!lstat(target)) {
        const conflict = checkOtherHooks(folder, target, pattern);
        if (conflict) {
            console.log(`请核对现有 Hook ${conflict}，保留一条对应命令。`);
            return;
        }
    }
    if (!writeHookConfig(target, data, legacy, upgrade, () => requireHook(project, entry), write)) {
        console.log(`保留已有自定义 Hook：${target}。`);
    }
}

function progressHook(project, pinkDocs, upgrade, write) {
    installHook(project, 'cocos-game-progress.json', [['UserPromptSubmit', 5], ['PreToolUse', 5], ['PostToolUse', 5]],
        'hooks/pink-progress-guard.cjs', 'hooks/pink_progress_guard.py', {
            pinkDocs, upgrade, write, pattern: /pink[_-]progress[_-]guard\.(?:py|cjs)/,
        });
}

function pinkStartupHook(project, pinkDocs = true, upgrade = false, write) {
    installHook(project, 'cocos-game-development-startup.json', [['UserPromptSubmit', 50]],
        'hooks/pink-startup-check.cjs', 'hooks/pink_startup_check.py', {
            pinkDocs, upgrade, write, pattern: /pink[_-]startup[_-]check\.(?:py|cjs)/, flags: '', omitLegacyNewline: true,
        });
}

function pinkFeedback(project, pinkDocs = true, upgrade = false, write) {
    installHook(project, 'cocos-game-preview-feedback.json', [['PreToolUse', 5], ['PostToolUse', 5]],
        'hooks/pink-preview-feedback.cjs', 'hooks/pink_preview_feedback.py', {
            pinkDocs, upgrade, write, pattern: /pink[_-]preview[_-]feedback\.(?:py|cjs)/,
        });
}

// Validate the existing hooks and pin before provisioning tools or writing the
// project. The entry script itself is installed between planning and applying.
function planPinkPlaytest(project, pinkDocs = true, upgrade = false, approveEdited = false, pink = true) {
    const { authoredClient } = require('./hooks/pink-project-preview.cjs');
    const candidate = authoredClient(project);
    if (!candidate) throw new Error('请先在游戏根放入维护者提供的真实试玩命令 bench-preview.cjs、.js 或 .mjs。');
    const client = checkedPath(project, path.basename(candidate));
    const target = pink ? previewHookTarget(project) : null;
    const pin = checkedPath(project, PREVIEW_PIN);
    const events = [['UserPromptSubmit', 75], ['Stop', 570]];
    const data = hookConfig(events, timeout => hookAction(`${TOOLS_PATH}/hooks/pink-delivery-stop.cjs`, timeout, ['--project-preview']));
    const legacy = [TOOLS_PATH, pinkDocs ? DOCS_PATH : SKILL_PATH].map(layout => hookConfig(events, timeout =>
        legacyAction(`${layout}/hooks/pink_delivery_stop.py --project-preview`, timeout, '')));
    const clientHash = fileHash(client);
    const pinData = Buffer.from(`${clientHash}\n`);
    const priorPin = fileHash(pin);
    if (priorPin !== null && !matchesRelease(pin, priorPin, digest(pinData), upgrade)) {
        const ownsCurrentHook = !pink || matchesRelease(target, fileHash(target), digest(data), upgrade);
        const validPin = /^[a-f0-9]{64}$/.test(fs.readFileSync(pin, 'utf8').trim());
        const legacyHash = !ownsCurrentHook && fileHash(checkedPath(project, 'bench-preview.py'));
        const matchesLegacyPin = legacyHash && priorPin === digest(`${legacyHash}\n`);
        if (!upgrade || !approveEdited || !validPin || !(ownsCurrentHook || matchesLegacyPin)) {
            throw new Error(`试玩客户端与原登记不一致，请核对原有 Hook 和摘要 ${pin}，确认后使用 --upgrade --use-project-preview。`);
        }
    }
    const apply = pink ? planHookConfig(target, data, legacy, upgrade) : () => {};
    if (!apply) {
        throw new Error(`保留已有的试玩 Hook ${target}。请由维护者核对并合并配置。`);
    }
    return (write = writeFile) => {
        requireHook(project, 'hooks/pink-delivery-stop.cjs');
        if (fileHash(client) !== clientHash) throw new Error(`试玩客户端在安装期间发生变化，请重新核对：${client}`);
        apply(write);
        if (priorPin !== digest(pinData)) write(pin, pinData, 0o644, priorPin);
        if (!pink) return;
        pinkFeedback(project, pinkDocs, upgrade, write);
        console.log(`已登记 ${path.basename(client)} 并接入项目试玩 Hook，PinK 工作区启用 chat.useHooks 后生效。`);
    };
}

function gitHooksPath(project) {
    const result = spawnSync('git', ['-C', project, 'rev-parse', '--git-path', 'hooks'], { encoding: 'utf8', timeout: 5000 });
    if (result.status !== 0 || !result.stdout.trim()) return null;
    return path.resolve(project, result.stdout.replace(/[\r\n]+$/, ''));
}

function addConfigFiles(configs, folder, include = () => true) {
    const info = lstat(folder);
    if (info?.isSymbolicLink()) configs.push(folder); // Unknown references. Never follow a link to decide what to delete.
    if (!info?.isDirectory()) return;
    for (const name of fs.readdirSync(folder)) {
        if (include(name)) configs.push(path.join(folder, name));
    }
}

// Discover project-local Codex layers only for explicit legacy cleanup.
// Do not follow directory links or read arbitrary project files. A nested
// package can still explicitly run a tool from its parent via "../".
function codexConfigFiles(project) {
    const configs = [];
    const folders = [project];
    while (folders.length) {
        const folder = folders.pop();
        for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
            if (entry.name.toLowerCase() === '.codex') {
                addConfigFiles(configs, path.join(folder, entry.name), name => /^(?:hooks\.json|config\.toml)$/i.test(name));
            } else if (entry.isDirectory() && !/^(?:\.git|\.cocos-agent|node_modules)$/i.test(entry.name)
                && !(folder === project && /^(?:build|temp|library)$/i.test(entry.name))) {
                folders.push(path.join(folder, entry.name));
            }
        }
    }
    return configs;
}

// A Codex layer can run from any session directory in its subtree. Only
// directories on the path to a retired file can be the base of its final
// downward path. Derive those from the receipt, without walking the tree again.
function sessionDirectories(start, targets) {
    const dirs = new Set([start]);
    for (const target of targets) {
        let dir = path.posix.dirname(target);
        while (dir !== '.' && (start === '.' || dir.startsWith(start + '/'))) {
            dirs.add(dir);
            dir = path.posix.dirname(dir);
        }
    }
    return dirs;
}

// Any number of leading ".." can be consumed below the layer before the
// session reaches a candidate directory. Further ascents are bounded by
// that directory's depth. Exact working directories use ordinary resolution.
function relativeDestinations(base, file, sessions) {
    const parts = path.posix.normalize(file).replace(/\/$/, '').split('/');
    if (!sessions?.has(base) || parts[0] !== '..') return [path.posix.join(base, file).replace(/\/$/, '')];
    let up = 0;
    while (parts[up] === '..') ++up;
    const tail = parts.slice(up).join('/');
    const destinations = [path.posix.join(base, tail)];
    while (up > 0 && base !== '.') {
        base = path.posix.dirname(base);
        destinations.push(path.posix.join(base, tail));
        --up;
    }
    return destinations;
}

// Reference checks are an additional veto on explicit cleanup. An empty
// result never authorizes an ordinary upgrade to remove project files.
function retiredReferences(project, layout, retired) {
    const targets = retired.map(name => path.posix.join(layout, name).toLowerCase());
    const absolute = targets.map(name => path.resolve(project, name).replaceAll('\\', '/').toLowerCase());
    const names = new Set(retired.map(name => path.posix.basename(name).toLowerCase()));
    return (content, codexRoot) => {
        const origin = codexRoot ?? project;
        const text = content.replace(/\\(["'])/g, '$1').replace(/[\\/]+/g, '/').toLowerCase();
        if ((origin === project ? targets : absolute).some(target => text.includes(target))) return true;
        const paths = (text.match(/[\p{L}\p{N}_./-]+/gu) || []).filter(file => names.has(path.posix.basename(file)));
        if (!paths.length) return false;
        if (codexRoot) {
            // A variable may point at the project or a subtree. Never expand
            // it using the installer's environment or execute hook commands.
            const variables = /(?:\$(?:[\w:]+|\{[^}\r\n]+\}|\([^)\r\n]+\))|%[\w:]+%)["']?\/([\p{L}\p{N}_./-]+)/gu;
            for (const [, suffix] of text.matchAll(variables)) {
                const tail = path.posix.normalize(suffix).replace(/^(?:\.\.\/)+/, '');
                if (targets.some(target => target === tail || target.endsWith('/' + tail))) return true;
            }
        }
        const start = path.relative(project, origin).replaceAll('\\', '/').toLowerCase() || '.';
        const sessions = codexRoot && sessionDirectories(start, targets);
        const bases = new Set(sessions ?? [start]);
        const matches = dir => paths.some(file => relativeDestinations(dir, file, sessions).some(dest => targets.includes(dest)));
        for (const base of bases) if (matches(base)) return true;

        const defaults = text.matchAll(/\b(?:working-directory|cwd)["']?\s*[:=]\s*(?:"([^"]+)"|'([^']+)'|([^\s"',}]+))/g);
        const changes = text.matchAll(/\b(?:cd|chdir|pushd|set-location|push-location)\s+(?:(?:\/d|--|-p|-(?:literal)?path)\s+)?(?:"([^"]+)"|'([^']+)'|([^\s"'`;&|,)]+))/g);
        for (const [, quoted, literal, bare] of [...defaults, ...changes]) {
            const dir = quoted ?? literal ?? bare;
            if (/[$%]/.test(dir)) return true; // An unresolved base might select this layout.
            const destinations = path.isAbsolute(dir)
                ? [path.relative(project.toLowerCase(), dir).replaceAll('\\', '/') || '.']
                : new Set([...bases].flatMap(base => relativeDestinations(base, dir, sessions)));
            for (const cwd of destinations) {
                if (matches(cwd)) return true;
                // Keep only intermediate directories that can lead to a target.
                if (cwd === '.' || start.startsWith(cwd + '/') || targets.some(target => target.startsWith(cwd + '/'))) bases.add(cwd);
            }
        }
        return false;
    };
}

function automationReferences(project, layout, retired, ignored = [], codexFiles) {
    const gitHooks = gitHooksPath(project);
    if (layout !== TOOLS_PATH && gitHooks === path.join(project, layout, 'hooks')) return true;
    const configs = ['AGENTS.md', '.cocos-agent/web-request.py',
        '.vscode/settings.json', '.pre-commit-config.yaml'].map(name => path.join(project, name));
    if (retired.length) configs.push(...(codexFiles ?? codexConfigFiles(project)));
    addConfigFiles(configs, path.join(project, '.claude'), name => /^settings(?:\.local)?\.json$/i.test(name));
    addConfigFiles(configs, path.join(project, '.github/hooks'), name => name.endsWith('.json'));
    addConfigFiles(configs, path.join(project, '.github/workflows'), name => /\.ya?ml$/i.test(name));
    addConfigFiles(configs, path.join(project, '.husky'));
    if (gitHooks && !path.relative(project, gitHooks).startsWith('..')) {
        addConfigFiles(configs, gitHooks, name => !name.endsWith('.sample'));
    }
    const refersToRetired = retiredReferences(project, layout, retired);
    const scripts = readJSON(path.join(project, 'package.json')).scripts;
    if (isRecord(scripts) && Object.values(scripts).some(script => typeof script === 'string' && refersToRetired(script))) {
        return true;
    }
    // Local composite actions may delegate to other local actions. Inspect
    // only their metadata, never execute a workflow or follow a project link.
    const pending = new Set(configs);
    for (const filename of pending) {
        if (ignored.includes(filename)) continue;
        const info = lstat(filename);
        if (info?.isSymbolicLink()) return true;
        if (!info?.isFile()) continue;
        const content = fs.readFileSync(filename, 'utf8');
        const folder = path.dirname(filename);
        const origin = path.basename(folder).toLowerCase() === '.codex' ? path.dirname(folder) : undefined;
        if (refersToRetired(content, origin)) return true;
        if (/\.ya?ml$/i.test(filename)) {
            for (const [, location] of content.matchAll(/\buses\s*:\s*["']?\.\/([^"'\r\n#,}]*)/g)) {
                const directory = path.posix.normalize(location.trim()).replace(/\/$/, '');
                if (directory.includes('$') || pending.size > 1024) return true;
                // A local reusable workflow is a file, already in the scan.
                if (directory !== '.' && lstat(checkedPath(project, directory))?.isFile()) continue;
                for (const name of ['action.yml', 'action.yaml']) {
                    pending.add(checkedPath(project, path.posix.join(directory, name)));
                }
            }
        }
    }
    return false;
}

function customReferences(project, layout, hashes, retired, codexFiles) {
    if (automationReferences(project, layout, retired, [], codexFiles)) return true;
    const folder = path.join(project, layout);
    if (!lstat(folder)?.isDirectory()) return false;
    for (const info of fs.readdirSync(folder, { recursive: true, withFileTypes: true })) {
        if (info.isSymbolicLink()) return true;
        if (!info.isFile() || info.name === '.DS_Store' || info.name.endsWith('.pyc')) continue;
        const filename = path.join(info.parentPath, info.name);
        const relative = path.relative(folder, filename).split(path.sep).join('/');
        if (fileHash(filename) === (Object.hasOwn(hashes, relative) ? hashes[relative] : null)) continue;
        if (relative.endsWith('.py') || (layout !== TOOLS_PATH && /^(hooks|scripts)\//.test(relative) && !relative.endsWith('.md'))) {
            return true;
        }
        if (relative.endsWith('.md')) {
            const content = fs.readFileSync(filename, 'utf8');
            if (retired.some(name => content.includes(name))) return true;
        }
    }
    return false;
}

function pruneEmptyParents(filename, root) {
    for (let folder = path.dirname(filename); folder !== root; folder = path.dirname(folder)) {
        try {
            fs.rmdirSync(folder);
        } catch (error) {
            if (['ENOTEMPTY', 'EEXIST'].includes(error.code)) return;
            throw error;
        }
    }
}

function migrationOptions(values) {
    if (values['cleanup-legacy'] && !values.upgrade) throw new Error('--cleanup-legacy 需要同时传 --upgrade。');
    return { upgrade: Boolean(values.upgrade), cleanupLegacy: Boolean(values['cleanup-legacy']) };
}

function finishMigration(project, pinkDocs, { upgrade, cleanupLegacy }, transaction) {
    const { write = writeFile, remove = removeFile } = transaction ?? {};
    if (!upgrade || !cleanupLegacy) return;
    const docs = pinkDocs ? DOCS_PATH : SKILL_PATH;
    const layouts = [
        [docs, SKILL_RECEIPT, name => !name.endsWith('.md')],
        [TOOLS_PATH, TOOLS_RECEIPT, name => name.endsWith('.py')],
    ];
    let codexFiles;
    for (const [layout, receipt, isRetired] of layouts) {
        const target = checkedPath(project, layout);
        const manifest = checkedPath(project, receipt);
        const original = fileHash(manifest);
        const { files: previous, sceneFormat, hosts } = readReceipt(manifest, layout);
        const retired = Object.keys(previous).filter(isRetired);
        const oldReceipt = layout === docs ? checkedPath(target, OLD_RECEIPT) : null;
        if (retired.length === 0 && !(oldReceipt && lstat(oldReceipt)?.isFile())) continue;
        if (retired.length) codexFiles ??= codexConfigFiles(project);
        // A modified entry can import an unchanged helper. Keep the whole
        // group, including its original hashes, until it can be retired safely.
        if (retired.some(name => {
            const current = localHash(target, name);
            return current !== null && current !== previous[name];
        }) || customReferences(project, layout, previous, retired, codexFiles)) {
            console.log(`保留 ${layout} 中有本地修改或引用的旧工具和依赖。`);
            continue;
        }
        for (const name of retired) {
            const filename = checkedPath(target, name);
            if (localHash(target, name) === previous[name]) {
                remove(filename, previous[name]);
                pruneEmptyParents(filename, target);
            } else if (lstat(filename)) throw new Error(`旧工具在清理期间发生变化，已保留：${filename}`);
            // A file recreated by the project after cleanup is not ours.
            delete previous[name];
        }
        if (oldReceipt && lstat(oldReceipt)?.isFile()) {
            const expected = fileHash(oldReceipt);
            readReceipt(oldReceipt, layout, true);
            remove(oldReceipt, expected);
        }
        if (retired.length) write(manifest, receiptBytes(previous, layout, layout === docs ? sceneFormat : undefined, hosts), 0o644, original);
    }
}

function nextSteps(pinkDocs, sceneFormat) {
    const entry = pinkDocs ? DOCS_PATH + '/GUIDE.md' : SKILL_PATH + '/SKILL.md';
    console.log(`Claude Code / Codex：在工程根加载 ${entry}，连接本工程的 cocos-cli MCP 服务`
        + (sceneFormat === 'text' ? '，确认可调用 tscene-validate。' : '。'));
}

function main(argv) {
    const flags = ['upgrade', 'cleanup-legacy', 'project-entry', 'pink-docs', 'pink-playtest', 'help'];
    const options = Object.fromEntries(flags.map(name => [name, { type: 'boolean' }]));
    const { values, positionals } = parseArgs({ args: argv, options, allowPositionals: true });
    if (values.help) {
        console.log('用法：node install.cjs 工程目录 [--upgrade [--cleanup-legacy]] [--project-entry] [--pink-docs] [--pink-playtest]');
        return;
    }
    if (positionals.length !== 1) throw new Error('请指定一个游戏工程路径。');
    const project = fs.realpathSync.native(path.resolve(positionals[0]));
    const migration = migrationOptions(values);
    const { upgrade } = migration;
    const pinkDocs = Boolean(values['pink-docs']);
    if (values['pink-playtest'] && !pinkDocs) throw new Error('--pink-playtest 需要 --pink-docs。');
    const registerPreview = values['pink-playtest'] && planPinkPlaytest(project, pinkDocs, upgrade, true);
    const previous = installed(project, true);
    const pink = !previous?.hosts || previous.hosts.includes('pink');
    const sceneFormat = projectSceneFormat(project, { strict: true });
    const target = release(HERE, sceneFormat);
    checkFormatUpgrade(previous, target, sceneFormat);
    const managedWeb = previous?.web || lstat(checkedPath(project, '.cocos-agent/web-install.json'));
    if (managedWeb && previous && previous.sceneFormat !== sceneFormat) {
        throw new Error('切换场景格式需同时升级 Web 试玩，请执行 cocos agent install --upgrade。');
    }
    withInstallRollback(project, transaction => {
        const { write } = transaction;
        const created = install(project, upgrade, pinkDocs, transaction, sceneFormat, previous?.hosts);
        if (values['project-entry'] || (pinkDocs && (created || !upgrade)) || (upgrade && lstat(path.join(project, 'AGENTS.md')))) {
            projectEntry(project, pinkDocs, upgrade, write, pink);
        }
        const startup = path.join(project, '.github/hooks/cocos-game-development-startup.json');
        if (pink && ((pinkDocs && (created || !upgrade)) || (upgrade && lstat(startup)))) pinkStartupHook(project, pinkDocs, upgrade, write);
        if (registerPreview) registerPreview(write);
        finishMigration(project, pinkDocs, migration, transaction);
        // This entry only owns the skill and tools. A managed Web release must
        // still be updated as a unit by setup.cjs or the confirmed updater.
        if (managedWeb) {
            if (previous?.hash) {
                const layoutPrefix = (pinkDocs ? DOCS_PATH : SKILL_PATH) + '/';
                const keepWeb = entries => (entries || []).filter(entry => {
                    const file = conflictPath(entry);
                    return file && !file.startsWith(layoutPrefix);
                });
                record(module.exports, project, previous, { version: previous.version, digest: previous.digest }, {
                    pinkDocs: previous.pinkDocs, web: previous.web, sceneFormat: previous.sceneFormat,
                    formatConflicts: [...keepWeb(previous.formatConflicts), ...transaction.formatConflicts],
                    preservedGuides: [...keepWeb(previous.preservedGuides), ...transaction.preservedGuides],
                }, write);
            } else {
                registerDistribution(module.exports, project, write);
            }
        } else {
            record(module.exports, project, previous, target, {
                pinkDocs, web: false, sceneFormat,
                formatConflicts: transaction.formatConflicts,
                preservedGuides: transaction.preservedGuides,
            }, write);
        }
    });
    nextSteps(pinkDocs, sceneFormat);
}

module.exports = {
    supportsSceneFormat: true, checkFormatUpgrade, nextSteps,
    PACKAGE, HERE, MARKDOWN, DOCS_PATH, SKILL_PATH, TOOLS_PATH, PREVIEW_PIN, PREVIEW_HOOK, previewHookTarget,
    digest, jsonBytes, readJSON, isRecord, lstat, validateHashes, checkedPath, fileHash, matchesRelease, writeFile, withInstallRollback,
    validateProject, validateNodeRuntime, hasDocsInstall, install, planUpdate, planReleaseUpdate, finishMigration, projectEntry, installHookRuntime,
    migrationOptions, automationReferences,
    progressHook, pinkStartupHook, pinkFeedback, planPinkPlaytest, hookAction, hookConfig, legacyAction, writeHookConfig,
};

if (require.main === module) {
    try {
        main(process.argv.slice(2));
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}
