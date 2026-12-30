'use strict';

const fs = require('node:fs');
const path = require('node:path');
const hud = require('./hud.cjs');
const { controlLimit, gameCanvas, hasGameImage, holdTime, measureCanvas, observeWithControl, performInputs, withoutStats } = require('../scripts/playtest-control.cjs');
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
const meshStep = plan => plan.meshEffect && (plan.meshEffect.afterStep ?? plan.steps.length);

// Start with a short batch, so the longest history is replayed the fewest times.
function* batches(count) {
    let start = 0;
    for (let end = count % controlLimit || controlLimit; end <= count; end += controlLimit) {
        yield {start, end};
        start = end;
    }
}
function minimumReplayTime(plan) {
    let total = 0;
    for (const {end} of batches(plan.steps.length)) {
        for (const step of plan.steps.slice(0, end)) {
            total += responseWindow(step) + step.inputs.reduce((ms, input) => ms + holdTime(input), 0);
        }
    }
    return total;
}

function actionIdentity(step) {
    const p = step.observe;
    const target = p.pixel ? [p.pixel, p.tolerance ?? 12] : [p.node, p.component, p.field];
    return JSON.stringify([target, step.inputs.map(a => a.key ? [a.key, holdTime(a)] : a.click)]);
}

function planOf(raw) {
    const assetScene = name => text(name) && name.startsWith('assets/') && /\.t?scene$/i.test(name) && !name.includes('\\') && name.split('/').every(part => part && part !== '..' && part !== '.');
    check(assetScene(raw.scene), 'scene must be an assets/*.scene or assets/*.tscene path');
    check(raw.extraScenes === undefined || (Array.isArray(raw.extraScenes) && raw.extraScenes.length <= 128 && raw.extraScenes.every(assetScene)), 'Invalid extraScenes');
    check(text(raw.intent) && Array.isArray(raw.steps) && raw.steps.length > 0 && raw.steps.length <= 32, 'Set original intent and 1–32 player steps');
    const proven = new Set();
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
        const stable = step.unchanged === true;
        check(step.unchanged === undefined || stable, 'Use unchanged: true for a state that must stay constant');
        if (stable) check(!('after' in step) && !('delta' in step), 'unchanged uses before only');
        if (p?.pixel) {
            check(!('delta' in step) && Array.isArray(p.pixel) && p.pixel.length === 2 && p.pixel.every(fraction) && color(step.before) && (stable || color(step.after)), 'Set pixel and RGB values');
            const t = p.tolerance ?? 12;
            check(Number.isInteger(t) && t >= 0 && t <= 64 && (stable || step.before.some((v,i) => Math.abs(v-step.after[i]) > 2*t)), 'Pixel colors must be distinct outside both tolerances');
        } else {
            check(text(p?.node) && p.node.split('/').every(x => x && x !== '..') && (p.component === undefined || text(p.component)), 'Set an exact scene node path and optional component');
            check(text(p.field) && p.field.split('.').every(k => /^[a-zA-Z_]\w*$/.test(k) && !['__proto__','prototype','constructor'].includes(k)), 'Invalid field path');
            check(scalar(step.before), 'Set a scalar before value');
            if ('delta' in step) check(!('after' in step) && Number.isFinite(step.before) && Number.isFinite(step.delta) && step.delta !== 0, 'delta needs a numeric baseline and a nonzero signed threshold');
            else if (!stable) check(scalar(step.after) && typeof step.before === typeof step.after && step.before !== step.after, 'Require a real state transition');
        }
        if (stable) check(proven.has(actionIdentity(step)), 'unchanged requires an earlier transition with the same input and observation');
        else proven.add(actionIdentity(step));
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

function sceneField(p, resolveNode) {
    const cc = globalThis.cc || globalThis.cclegacy;
    const scene = cc?.director?.getScene();
    if (!scene) return null;
    const resolved = resolveNode(scene, p.node);
    if (!resolved.ok) {
        return resolved.reason === 'ambiguous' || resolved.reason === 'unmapped'
            ? { __unverified: resolved.diagnostic } : null;
    }
    let obj = p.component ? resolved.node?.getComponent(p.component) : resolved.node;
    for (const name of p.field.split('.')) obj = obj?.[name];
    return typeof obj === 'string' || typeof obj === 'boolean' || Number.isFinite(obj) ? obj : null;
}

function meshBindings({spec, expected}, resolveNode) {
    const cc = globalThis.cc || globalThis.cclegacy;
    const scene = cc?.director?.getScene();
    const seen = new Map();
    const targets = spec.nodes.map(name => {
        const resolved = resolveNode(scene, name);
        if (!resolved.ok && (resolved.reason === 'ambiguous' || resolved.reason === 'unmapped')) {
            return {node: name, active: false, material: null, effect: null, name: null, passes: 0, unverified: resolved.diagnostic};
        }
        const renderer = resolved.node?.getComponent('cc.MeshRenderer');
        // Reading the actual render material must not create an instance or change the scene.
        const material = renderer?.getRenderMaterial(spec.slot ?? 0);
        if (material && !seen.has(material)) seen.set(material, seen.size);
        return {node: name, active: !!renderer?.enabledInHierarchy, material: seen.get(material) ?? null,
                effect: material?.effectAsset?.uuid ?? null, name: material?.effectName ?? null,
                passes: material?.passes?.length ?? 0};
    });
    const bound = targets.every(row => !row.unverified && row.active && row.effect === expected && row.passes > 0);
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
    const monitors = [];
    let status = 'UNVERIFIED', diagnostic = '';
    try {
        const decoder = await browser.newPage();
        const errors = report.errors;
        const healthy = () => check(errors.length === 0, errors[0]);
        async function openGame(target) {
            target.on('pageerror', e => errors.push(String(e.stack || e.message).slice(0,1500)));
            target.on('console', m => { if (m.type() === 'error') errors.push(m.text().slice(0,1500)); });
            await target.goto(url, {waitUntil:'domcontentloaded', timeout:20000});
            const deadline = Date.now()+25000;
            const expected = path.basename(plan.scene, path.extname(plan.scene));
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
        const hudStep = plan.profilerHud?.afterStep;
        async function inspectMesh(checkpoint, game, referenceGame) {
            const {page} = game;
            const {page:control} = referenceGame;
            const spec = plan.meshEffect;
            if (checkpoint !== meshStep(plan)) return;
            check(expectedEffect, 'Missing the imported project Effect UUID');
            status = 'FAIL';
            const end = Date.now() + 3000;
            do {
                healthy();
                report.meshEffect = await page.evaluate(hud.withNodeResolver(meshBindings), {spec, expected: expectedEffect});
                const unverified = report.meshEffect.targets.find(row => row.unverified);
                if (unverified) {
                    status = 'UNVERIFIED';
                    throw new Error(unverified.unverified);
                }
                if (report.meshEffect.bound && report.meshEffect.independent) {
                    status = 'UNVERIFIED';
                    const reference = await control.evaluate(hud.withNodeResolver(meshBindings), {spec, expected:expectedEffect});
                    const refUnverified = reference.targets.find(row => row.unverified);
                    if (refUnverified) throw new Error(refUnverified.unverified);
                    check(reference.bound && reference.independent, '无法在对照页复现目标 MeshRenderer 和材质绑定');
                    await withoutStats(control, () => hud.inspectMeshes(referenceGame, decoder, report.meshEffect.targets));
                    return;
                }
                await delay(80);
            } while (Date.now() < end);
            const observed = JSON.stringify(report.meshEffect.targets);
            check(report.meshEffect.bound, 'Custom Effect failed to bind active MeshRenderer passes: ' + observed);
            throw new Error('Expected independent material instances across renderers: ' + observed);
        }
        const inspectHud = async (checkpoint, game, reference) => {
            if (hudStep !== checkpoint) return;
            status='UNVERIFIED';
            await hud.inspect({game,reference,decoder,spec:plan.profilerHud,output,report});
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
        const snap = async (game, name) => {
            const options = {path:path.join(output,name)};
            if (await game.page.evaluate(() => (globalThis.cc || globalThis.cclegacy)?.profiler?.isShowingStats?.())) {
                await game.canvas.screenshot(options);
            } else {
                frames.push({name, ...await measureCanvas(game.canvas, decoder, options)});
            }
            report.screenshots.push(name);
        };
        async function verifyStep(index, game, idleGame, recipients) {
            const step = plan.steps[index];
            const observed = {requirement:step.requirement, observe:step.observe, inputs:[]};
            if (idleGame) report.steps.push(observed);
            const sample = async g => {
                if (step.observe.pixel) {
                    return decoder.evaluate(samplePixel, {png:(await g.canvas.screenshot()).toString('base64'), pos:step.observe.pixel});
                }
                const value = await g.page.evaluate(hud.withNodeResolver(sceneField), step.observe);
                if (value && typeof value === 'object' && value.__unverified) {
                    status = 'UNVERIFIED';
                    throw new Error(value.__unverified);
                }
                return value;
            };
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
            status = idleGame ? 'FAIL' : 'UNVERIFIED';
            await expect(game,true,'before');
            status = 'UNVERIFIED';
            const peers = idleGame ? [...recipients.slice(1), idleGame] : recipients.slice(1);
            await Promise.all(peers.map(g => expect(g,true,'controlBefore')));
            const baseline = await Promise.all([game, ...peers].map(sample));
            check(baseline.every(value => matches(value,step.before)),
                'Cannot align player and no-input starting states: '+step.requirement);
            observed.idle = baseline.at(-1);
            const stable = step.unchanged;
            const departed = value => !matches(value,step.before);
            const windowMs = responseWindow(step);
            if (stable) Object.assign(observed, {unchanged:true, windowMs, samples:0});
            // Replaying the prefix in a later batch uses all pages. No old idle page is
            // allowed to "catch up" by running its timers one observation window late.
            const controlResult = await observeWithControl({
                sample: () => sample(idleGame || peers[0]),
                matches: stable ? departed : v => !!idleGame && after(v),
                interval: stable ? 16 : 45,
                samplePlayer: stable && (async () => {
                    const value = await sample(game);
                    observed.samples++;
                    observed.after = value;
                    check(!departed(value), 'State changed during '+step.requirement+': '+JSON.stringify(value));
                }),
            }, async endAfter => {
                if (idleGame) status = 'FAIL';
                await performInputs(recipients, step.inputs, observed.inputs);
                const deadline = endAfter(windowMs);
                if (!stable) {
                    await expect(game,false,'after',deadline);
                    if (idleGame) await snap(game,'step-'+(index+1)+'.png');
                }
            });
            status = 'UNVERIFIED';
            observed.controlAfter = controlResult.after;
            observed.controlSamples = controlResult.samples;
            check(!controlResult.matched, (stable ? 'No-input control changed: ' : 'No-input control reached the same result: ')+step.requirement);
            if (stable && idleGame) await snap(game,'step-'+(index+1)+'.png');
        }

        // Limit live game instances. Every batch replays the full prefix, sharing
        // key down/up, pointer events and observation delays across its pages.
        for (const {start, end} of batches(plan.steps.length)) {
            const checkpoints = [...new Set([hudStep, meshStep(plan)])].filter(i =>
                i === 0 && start === 0 || i > start && i <= end);
            const pages = [];
            for (let i = 0; i < 1 + end - start + checkpoints.length; i++) {
                pages.push(await browser.newPage({viewport:plan.viewport}));
            }
            monitors.push(trackLocalBuild(pages, url));
            status = 'FAIL';
            const [game, ...controls] = await Promise.all(pages.map(openGame));
            const references = new Map(checkpoints.map(i => [i, controls.pop()]));
            const inspect = async i => {
                const reference = references.get(i);
                if (!reference) return;
                await inspectMesh(i,game,reference);
                await inspectHud(i,game,reference);
                references.delete(i);
                await reference.page.close();
            };
            if (!start) {
                await snap(game,'start.png');
                await inspect(0);
            }
            for (let i = 0; i < end; i++) {
                const idle = i >= start ? controls.pop() : null;
                await verifyStep(i, game, idle, [game, ...controls, ...references.values()]);
                if (idle) await idle.page.close();
                await inspect(i+1);
            }
            healthy();
            if (end === plan.steps.length) {
                await delay(100);
                healthy();
                status = 'UNVERIFIED';
                // A title screen must never certify a blank final scene. Resample
                // after the full response window, even if the state changed early.
                await withoutStats(game.page, () => snap(game,'game-only.png'));
                const visible = frames.at(-1)?.name === 'game-only.png' &&
                    frames.filter(frame => frame.name !== 'start.png').every(frame => hasGameImage(frame));
                report.visual = { visible, frames };
                check(visible, '未确认可见游戏画面。请检查画布及父级透明度、遮挡、相机可见层和游戏截图，Profiler 面板不计入画面。');
            }
            await game.page.close();
        }
        healthy();
        status='PASS';
    } catch (e) {
        diagnostic=report.errors[0] || e.message;
    } finally {
        await browser.close();
        Object.assign(report,{status,diagnostic, localResourcesOnly:monitors.length > 0 && monitors.every(local => local())});
        save('browser.json',report);
    }
    process.exitCode = status === 'PASS' ? 0 : status === 'FAIL' ? 1 : 2;
}

module.exports = { main, planOf, sceneField, meshBindings };
if (require.main === module) {
    main().catch(e => { console.error(e.message); process.exitCode=2; });
}
