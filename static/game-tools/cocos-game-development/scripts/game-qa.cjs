'use strict';

// Independent reader. No browser commands, model responses or project scripts.
const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual: same } = require('node:util');
const { hasGameImage, holdTime } = require('./playtest-control.cjs');
const { validateEvidence } = require('./playtest-quality.cjs');
const { matchesLaunchScenes } = require('./playtest-identity.cjs');
const { assertUnlinked, fileInfo, projectScenes, sha } = require('../web-playtest/web-source.cjs');

function check(ok, message) {
    if (!ok) throw new Error('QA 缺少一致证据：' + message);
}

function checkStep(step, row, index) {
    const field = 'step ' + (index + 1);
    check(row?.requirement === step.requirement && same(row.observe, step.observe), field + ' 目标');
    const inputs = step.inputs.map(action => action.key ? { key: action.key, holdMs: holdTime(action) } : { click: action.click });
    check(inputs.length && same(inputs, row.inputs), field + ' 输入');
    const matches = (value, wanted) => step.observe.pixel
        ? Array.isArray(value) && value.length === 3 && value.every((n, i) =>
            Number.isFinite(n) && Math.abs(n - wanted[i]) <= (step.observe.tolerance ?? 12))
        : value === wanted;
    const before = value => matches(value, step.before);
    const reached = value => 'delta' in step
        ? Number.isFinite(value) && (value - step.before) * Math.sign(step.delta) >= Math.abs(step.delta)
        : matches(value, step.after);
    check(before(row.before) && before(row.controlBefore) && before(row.idle) &&
        Number.isSafeInteger(row.controlSamples) && row.controlSamples > 0 && Object.hasOwn(row, 'controlAfter'), field + ' 对照');
    if (step.unchanged) {
        check(row.unchanged && row.samples > 0 && before(row.after) && before(row.controlAfter), field + ' 状态保持');
    } else {
        check(reached(row.after) && row.controlAfter !== null && !reached(row.controlAfter), field + ' 玩家操作与无输入对照');
    }
}

function review(plan, report, startScene) {
    check(matchesLaunchScenes(plan, report, startScene), '启动场景 UUID 或回放页数');
    check(report.status === 'PASS' && report.intent === plan.intent &&
        same(report.errors, []) && report.localResourcesOnly === true, '场景、资源或运行错误');
    check(report.steps?.length === plan.steps.length && plan.steps.length, '步骤数');
    plan.steps.forEach((step, i) => checkStep(step, report.steps[i], i));
    const frames = report.visual?.frames;
    check(report.visual?.visible === true && Array.isArray(frames) && frames.at(-1)?.name === 'game-only.png' &&
        frames.every(frame => frame.name === 'start.png' || hasGameImage(frame)) && Array.isArray(report.screenshots) &&
        ['start.png', 'game-only.png', ...plan.steps.map((_, i) => 'step-' + (i + 1) + '.png')]
            .every(name => report.screenshots.includes(name)), '玩家画面');
    if (plan.meshEffect) {
        const mesh = report.meshEffect;
        check(mesh?.bound && mesh.independent && mesh.expected && mesh.targets?.length === plan.meshEffect.nodes.length &&
            mesh.targets.every((item, i) => item.node === plan.meshEffect.nodes[i] && item.active &&
                item.effect === mesh.expected && item.passes > 0 && item.visiblePixels > 0), 'MeshRenderer / Effect');
        if (plan.meshEffect.independent) {
            check(new Set(mesh.targets.map(t => t.material)).size === mesh.targets.length, '材质实例');
        }
    }
    if (plan.profilerHud) {
        const actual = report.profilerHud?.targets;
        check(actual?.length === plan.profilerHud.targets.length && plan.profilerHud.targets.every((spec, i) => {
            const row = actual[i];
            return spec.name === row.name && spec.node === row.node && same(spec.rect, row.rect) && (['clear', 'stats-hidden'].includes(row.result)
                || spec.allowOverlap && row.result === 'overlap');
        }), 'Profiler HUD');
    }
    validateEvidence(plan.quality, report.quality);
}

function audit(project, plan, receipt) {
    check(receipt.status === 'PASS' && receipt.exit_code === 0 && receipt.stage === 'browser' &&
        receipt.execution === 'COMPLETED' && receipt.build_exit_code === 0 && receipt.browser_exit_code === 0 &&
        receipt.local_resources_only === true, '本地构建及浏览器');
    const parts = receipt.evidence.split(path.sep);
    check(parts.length === 4 && parts[0] === 'temp' && parts[1] === 'game-agent-web' &&
        /^run-[a-zA-Z0-9]+$/.test(parts[2]) && parts[3] === 'browser.json', '证据目录');
    const folder = path.dirname(receipt.evidence);
    const files = [];
    function read(name, max) {
        const file = assertUnlinked(project, path.join(folder, name));
        const info = fileInfo(file);
        check(info?.isFile() && info.size > 0 && info.size <= max, name);
        const data = fs.readFileSync(file);
        files.push([name, sha(data)]);
        return data;
    }
    const report = JSON.parse(read('browser.json', 4_000_000));
    review(plan, report, projectScenes(project, plan)[0].uuid);
    check(receipt.build_evidence === path.join(folder, 'build.log'), '构建日志');
    read('build.log', 32_000_000);
    for (const name of new Set(report.screenshots)) {
        check(typeof name === 'string' && /^[a-z0-9-]+\.png$/.test(name), '截图路径');
        const png = read(name, 32_000_000);
        check(png.length >= 45 && png.subarray(0, 16).toString('hex') === '89504e470d0a1a0a0000000d49484452' &&
            png.readUInt32BE(16) > 0 && png.readUInt32BE(20) > 0 && png.subarray(-8, -4).toString('ascii') === 'IEND', name);
    }
    return {
        digest: sha(JSON.stringify(files)),
        summary: { steps: report.steps.length, visible: true, effect: report.meshEffect?.expected,
            p95Ms: report.quality?.performance?.p95Ms, ratios: report.quality?.visual?.map(v => v.ratio) },
    };
}

module.exports = { audit, review };
