'use strict';

const fs = require('node:fs');
const path = require('node:path');
const hud = require('./hud.cjs');
const { gameCanvas, imageStats, observeWithControl, withoutStats } = require('../scripts/playtest-control.cjs');
const { trackLocalBuild } = require('../scripts/playtest-build.cjs');
const [file, url, output, playwright, chrome, expectedEffect] = process.argv.slice(2);
const save = (name, data) => fs.writeFileSync(path.join(output, name), JSON.stringify(data, null, 2));
const check = (v, message) => { if (!v) throw new Error(message); };
const text = v => typeof v === 'string' && v.trim().length > 0 && v.length <= 2048;
const fraction = v => Number.isFinite(v) && v >= 0 && v < 1;
const scalar = v => typeof v === 'boolean' || Number.isFinite(v) || typeof v === 'string';
const color = v => Array.isArray(v) && v.length === 3 && v.every(n => Number.isInteger(n) && n >= 0 && n <= 255);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const responseWindow = step => step.timeoutMs ?? 2500;
const holdTime = input => input.key ? input.holdMs ?? 60 : 0;
const meshStep = plan => plan.meshEffect && (plan.meshEffect.afterStep ?? plan.steps.length);
const replayOnControl = (plan, index) => index + 1 < plan.steps.length ||
    plan.profilerHud?.afterStep === index + 1 || meshStep(plan) === index + 1;

function minimumReplayTime(plan) {
    return plan.steps.reduce((total, step, index) => {
        const held = step.inputs.reduce((ms, input) => ms + holdTime(input), 0);
        return total + responseWindow(step) + held * (replayOnControl(plan, index) ? 2 : 1);
    }, 0);
}

function planOf(raw) {
    const assetScene = name => text(name) && /^assets\/.+\.scene$/.test(name) && !name.includes('\\') && name.split('/').every(part => part && part !== '..' && part !== '.');
    check(assetScene(raw.scene), 'scene must be an assets/*.scene path');
    check(raw.extraScenes === undefined || (Array.isArray(raw.extraScenes) && raw.extraScenes.length <= 128 && raw.extraScenes.every(assetScene)), 'Invalid extraScenes');
    check(text(raw.intent) && Array.isArray(raw.steps) && raw.steps.length > 0 && raw.steps.length <= 32, 'Set original intent and 1–32 player steps');
    for (const step of raw.steps) {
        check(text(step.requirement) && raw.intent.includes(step.requirement), 'Each requirement must quote the original intent');
        check(step.alsoCovers === undefined || (Array.isArray(step.alsoCovers) && step.alsoCovers.length <= 16 && step.alsoCovers.every(text)), 'Invalid alsoCovers');
        check(Array.isArray(step.inputs) && step.inputs.length > 0 && step.inputs.length <= 12, 'Each step needs 1–12 real inputs');
        for (const a of step.inputs) {
            check(a && typeof a === 'object' && Object.hasOwn(a, 'key') !== Object.hasOwn(a, 'click'),
                'Each input must specify exactly one key or click. Use separate inputs for both.');
            if (a.key) check(text(a.key) && a.key.length <= 40 && (!('holdMs' in a) || (Number.isInteger(a.holdMs) && a.holdMs >= 0 && a.holdMs <= 3000)), 'Invalid key/holdMs');
            else check(!('holdMs' in a) && Array.isArray(a.click) && a.click.length === 2 && a.click.every(fraction), 'Use a key or click [x,y] in canvas fractions');
        }
        check(!('timeoutMs' in step) || (Number.isInteger(step.timeoutMs) && step.timeoutMs >= 200 && step.timeoutMs <= 15000), 'Invalid timeoutMs');
        const p = step.observe;
        if (p?.pixel) {
            check(!('delta' in step) && Array.isArray(p.pixel) && p.pixel.length === 2 && p.pixel.every(fraction) && color(step.before) && color(step.after), 'Set pixel and two RGB colors');
            const t = p.tolerance ?? 12;
            check(Number.isInteger(t) && t >= 0 && t <= 64 && step.before.some((v,i) => Math.abs(v-step.after[i]) > 2*t), 'Pixel colors must be distinct outside both tolerances');
        } else {
            check(text(p?.node) && p.node.split('/').every(x => x && x !== '..') && (p.component === undefined || text(p.component)), 'Set an exact scene node path and optional component');
            check(text(p.field) && p.field.split('.').every(k => /^[a-zA-Z_]\w*$/.test(k) && !['__proto__','prototype','constructor'].includes(k)), 'Invalid field path');
            check(scalar(step.before), 'Set a scalar before value');
            if ('delta' in step) check(!('after' in step) && Number.isFinite(step.before) && Number.isFinite(step.delta) && step.delta !== 0, 'delta needs a numeric baseline and a nonzero signed threshold');
            else check(scalar(step.after) && typeof step.before === typeof step.after && step.before !== step.after, 'Require a real state transition');
        }
    }
    if (raw.meshEffect !== undefined) {
        const spec = raw.meshEffect;
        check(spec && typeof spec === 'object', 'Invalid meshEffect');
        check(text(spec.asset) && /^assets\/.+\.effect$/.test(spec.asset) && !spec.asset.includes('\\')
            && spec.asset.split('/').every(part => part && part !== '.' && part !== '..'), 'Set the project .effect asset');
        check(Array.isArray(spec.nodes) && spec.nodes.length > 0 && spec.nodes.length <= 16
            && new Set(spec.nodes).size === spec.nodes.length
            && spec.nodes.every(n => text(n) && n.split('/').every(part => part && part !== '.' && part !== '..')),
            'Set unique MeshRenderer node paths');
        check(spec.slot === undefined || (Number.isInteger(spec.slot) && spec.slot >= 0 && spec.slot < 32), 'Invalid material slot');
        check(spec.afterStep === undefined || (Number.isInteger(spec.afterStep) && spec.afterStep >= 0
            && spec.afterStep <= raw.steps.length), 'Invalid meshEffect checkpoint');
        check(spec.independent === undefined || (typeof spec.independent === 'boolean' &&
            (!spec.independent || spec.nodes.length >= 2)), 'Independent materials require multiple renderers');
    }
    hud.validate(raw.profilerHud, raw.steps.length);
    const size = raw.viewport ?? [960, 640];
    check(Array.isArray(size) && size.length === 2 && size.every(x => Number.isInteger(x) && x >= 100 && x <= 2560), 'Invalid viewport');
    return {...raw, viewport: {width:size[0], height:size[1]}};
}

function sceneField(p) {
    const cc = globalThis.cc || globalThis.cclegacy;
    const scene = cc?.director?.getScene();
    if (!scene) return null;
    let node = scene;
    for (const name of p.node.split('/')) node = node?.getChildByName(name);
    let obj = p.component ? node?.getComponent(p.component) : node;
    for (const name of p.field.split('.')) obj = obj?.[name];
    return typeof obj === 'string' || typeof obj === 'boolean' || Number.isFinite(obj) ? obj : null;
}

function meshBindings({spec, expected}) {
    const cc = globalThis.cc || globalThis.cclegacy;
    const scene = cc?.director?.getScene();
    const seen = new Map();
    const targets = spec.nodes.map(name => {
        let node = scene;
        for (const part of name.split('/')) node = node?.getChildByName(part);
        const renderer = node?.getComponent('cc.MeshRenderer');
        // Reading the actual render material must not create an instance or change the scene.
        const material = renderer?.getRenderMaterial(spec.slot ?? 0);
        if (material && !seen.has(material)) seen.set(material, seen.size);
        return {node: name, active: !!renderer?.enabledInHierarchy, material: seen.get(material) ?? null,
                effect: material?.effectAsset?.uuid ?? null, name: material?.effectName ?? null,
                passes: material?.passes?.length ?? 0};
    });
    const bound = targets.every(row => row.active && row.effect === expected && row.passes > 0);
    const independent = !spec.independent || seen.size === targets.length;
    return {expected, targets, bound, independent};
}

async function samplePixel({png, pos}) {
    const image = new Image();
    image.src = 'data:image/png;base64,' + png;
    await image.decode();
    const c = document.createElement('canvas');
    c.width = image.width; c.height = image.height;
    const ctx = c.getContext('2d');
    ctx.drawImage(image, 0, 0);
    return Array.from(ctx.getImageData(Math.floor(pos[0]*c.width), Math.floor(pos[1]*c.height), 1, 1).data).slice(0,3);
}

async function main() {
    const plan = planOf(JSON.parse(fs.readFileSync(file, 'utf8')));
    if (!url) {
        // The build client budgets for control observations before launching the browser.
        process.stdout.write(String(minimumReplayTime(plan)));
        return;
    }
    const library = require(playwright);
    const browser = await library.chromium.launch(chrome ? {executablePath:chrome} : {});
    const report = {scene:plan.scene, intent:plan.intent, steps:[], errors:[], screenshots:[]};
    let localResourcesOnly;
    let status = 'UNVERIFIED', diagnostic = '';
    try {
        const page = await browser.newPage({viewport:plan.viewport});
        const control = await browser.newPage({viewport:plan.viewport});
        const decoder = await browser.newPage();
        const errors = report.errors;
        const healthy = () => check(errors.length === 0, errors[0]);
        async function openGame(target) {
            target.on('pageerror', e => errors.push(String(e.stack || e.message).slice(0,1500)));
            target.on('console', m => { if (m.type() === 'error') errors.push(m.text().slice(0,1500)); });
            await target.goto(url, {waitUntil:'domcontentloaded', timeout:20000});
            const deadline = Date.now()+25000;
            const expected = path.basename(plan.scene, '.scene');
            let actual;
            do {
                healthy();
                actual = await target.evaluate(() => (globalThis.cc || globalThis.cclegacy)?.director?.getScene()?.name || '');
                if (actual === expected) {
                    // A hidden game canvas can still be initializing behind a visible status canvas.
                    const canvas = await gameCanvas(target);
                    if (await canvas.isVisible()) {
                        await canvas.focus();
                        return {page:target, canvas};
                    }
                }
                await delay(120);
            } while (Date.now() < deadline);
            throw new Error('Expected running scene '+expected+', observed '+actual);
        }
        async function act(game, inputs, performed) {
            for (const input of inputs) {
                if (input.key) {
                    await game.page.keyboard.down(input.key);
                    await delay(holdTime(input));
                    await game.page.keyboard.up(input.key);
                    performed?.push({key:input.key, holdMs:holdTime(input)});
                } else {
                    const box = await game.canvas.boundingBox();
                    check(box && box.width && box.height, 'Game canvas has no visible area');
                    await game.page.mouse.click(box.x+input.click[0]*box.width, box.y+input.click[1]*box.height);
                    performed?.push({click:input.click});
                }
            }
        }
        status = 'FAIL';
        const hudStep = plan.profilerHud?.afterStep;
        // The last input-control page is disposable. Earlier checkpoints get a separate replica.
        const replica = hudStep !== undefined && hudStep < plan.steps.length
            ? await browser.newPage({viewport:plan.viewport}) : null;
        localResourcesOnly = trackLocalBuild([page, control, replica].filter(Boolean), url);
        const [game, idleGame, hudGame] = await Promise.all([openGame(page), openGame(control), replica && openGame(replica)]);
        async function inspectMesh(checkpoint) {
            const spec = plan.meshEffect;
            if (checkpoint !== meshStep(plan)) return;
            check(expectedEffect, 'Missing the imported project Effect UUID');
            status = 'FAIL';
            const end = Date.now() + 3000;
            do {
                healthy();
                report.meshEffect = await page.evaluate(meshBindings, {spec, expected: expectedEffect});
                if (report.meshEffect.bound && report.meshEffect.independent) {
                    status = 'UNVERIFIED';
                    const reference = await control.evaluate(meshBindings, {spec, expected:expectedEffect});
                    check(reference.bound && reference.independent, '无法在对照页复现目标 MeshRenderer 和材质绑定');
                    await withoutStats(control, () => hud.inspectMeshes(idleGame, decoder, report.meshEffect.targets));
                    return;
                }
                await delay(80);
            } while (Date.now() < end);
            const observed = JSON.stringify(report.meshEffect.targets);
            check(report.meshEffect.bound, 'Custom Effect failed to bind active MeshRenderer passes: ' + observed);
            throw new Error('Expected independent material instances across renderers: ' + observed);
        }
        const inspectHud = async checkpoint => {
            if (hudStep !== checkpoint) return;
            status='UNVERIFIED';
            await hud.inspect({game,reference:hudGame || idleGame,decoder,spec:plan.profilerHud,output,report});
            if (replica) await replica.close();
            const hits = report.profilerHud.targets.filter(t => t.result === 'overlap' && !t.allowOverlap);
            check(!report.errors.length, report.errors[0]);
            if (hits.length) {
                status='FAIL';
                throw new Error('HUD 存在 Profiler 遮挡：'+hits.map(t=>t.name+'（'+t.affected+' 个像素）').join('、')+
                    '。请核对 hud-player.png 与 hud-reference-off.png，调整游戏中的调试显示或保护区域。');
            }
            const unclear = report.profilerHud.targets.filter(t => t.result === 'inconclusive');
            check(!unclear.length,'HUD 无法稳定核对：'+unclear.map(t=>t.name+(t.diagnostic?'（'+t.diagnostic+'）':'')).join('、')+'。请核对节点或使用稳定区域重试，并查看 hud-player.png。');
        };
        const frames = [];
        const snap = async name => {
            const bytes = await game.canvas.screenshot({path:path.join(output,name)});
            report.screenshots.push(name);
            if (!await page.evaluate(() => (globalThis.cc || globalThis.cclegacy)?.profiler?.isShowingStats?.())) {
                frames.push({name, ...await decoder.evaluate(imageStats, bytes.toString('base64'))});
            }
        };
        await snap('start.png');
        await inspectMesh(0);
        await inspectHud(0);
        for (const [index,step] of plan.steps.entries()) {
            const observed = {requirement:step.requirement, observe:step.observe, inputs:[]};
            report.steps.push(observed);
            const sample = async g => step.observe.pixel
                ? decoder.evaluate(samplePixel, {png:(await g.canvas.screenshot()).toString('base64'), pos:step.observe.pixel})
                : g.page.evaluate(sceneField, step.observe);
            const matches = (v,wanted) => step.observe.pixel
                ? Array.isArray(v) && v.every((n,i) => Math.abs(n-wanted[i]) <= (step.observe.tolerance ?? 12))
                : v === wanted;
            const after = v => 'delta' in step
                ? Number.isFinite(v) && (v-step.before)*Math.sign(step.delta) >= Math.abs(step.delta)
                : matches(v,step.after);
            async function expect(g, before, label, end = performance.now() + responseWindow(step)) {
                let value;
                do {
                    healthy(); value=await sample(g);
                    observed[label] = value;
                    if (before ? matches(value,step.before) : after(value)) return;
                    await delay(45);
                } while (performance.now() < end);
                throw new Error('Failed player step '+(index+1)+' '+step.requirement+' ('+label+'). Expected '+JSON.stringify(before ? step.before : (step.after ?? 'delta '+step.delta))+', observed '+JSON.stringify(value)+' at '+JSON.stringify(step.observe));
            }
            status='FAIL';
            await expect(game,true,'before');
            status='UNVERIFIED';
            await expect(idleGame,true,'controlBefore');
            const [baseline, controlBaseline] = await Promise.all([sample(game),sample(idleGame)]);
            check(matches(baseline,step.before) && matches(controlBaseline,step.before),
                'Cannot align player and no-input starting states: '+step.requirement);
            observed.idle = controlBaseline;
            const controlResult = await observeWithControl({
                sample: () => sample(idleGame), matches: after,
            }, async endAfter => {
                status='FAIL';
                await Promise.all([act(game, step.inputs, observed.inputs), hudGame && index < hudStep && act(hudGame, step.inputs)]);
                await expect(game, false, 'after', endAfter(responseWindow(step)));
                await snap('step-'+(index+1)+'.png');
                status='UNVERIFIED';
            });
            observed.controlAfter = controlResult.after;
            check(!controlResult.matched,'No-input control reached the same result: '+step.requirement);
            if (replayOnControl(plan, index)) {
                await act(idleGame,step.inputs);
                await expect(idleGame,false,'controlAfterReplay');
            }
            await inspectMesh(index+1);
            await inspectHud(index+1);
        }
        await delay(100); healthy();
        status = 'UNVERIFIED';
        // Keep the actual player screenshots. Exclude the debug overlay from the visibility check.
        if (!frames.length) await withoutStats(page, () => snap('game-only.png'));
        const visible = frames.some(frame => frame.colors > 1 && frame.contentFraction > 0);
        report.visual = { visible, frames };
        check(visible, '未确认可见游戏画面。请检查相机可见层、渲染节点和游戏截图，Profiler 面板不计入画面。');
        healthy();
        status='PASS';
    } catch (e) {
        diagnostic=report.errors[0] || e.message;
    } finally {
        await browser.close();
        Object.assign(report,{status,diagnostic, localResourcesOnly:localResourcesOnly?.() === true});
        save('browser.json',report);
    }
    process.exitCode = status === 'PASS' ? 0 : status === 'FAIL' ? 1 : 2;
}

main().catch(e => { console.error(e.message); process.exitCode=2; });
