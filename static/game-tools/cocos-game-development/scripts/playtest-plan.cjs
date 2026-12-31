'use strict';

const path = require('node:path');
const { holdTime } = require('./playtest-budget.cjs');
const { validate } = require('./playtest-quality.cjs');
const check = (v, message) => { if (!v) throw new Error(message); };
const text = v => typeof v === 'string' && v.trim().length > 0 && v.length <= 2048;
const fraction = v => Number.isFinite(v) && v >= 0 && v < 1;
const scalar = v => typeof v === 'boolean' || Number.isFinite(v) || typeof v === 'string';
const color = v => Array.isArray(v) && v.length === 3 && v.every(n => Number.isInteger(n) && n >= 0 && n <= 255);

function validateHud(spec, stepCount) {
    if (spec === undefined) return;
    if (!spec || !Number.isInteger(spec.afterStep) || spec.afterStep < 0 || spec.afterStep > stepCount ||
        !Array.isArray(spec.targets) || spec.targets.length < 1 || spec.targets.length > 4) {
        throw new Error('profilerHud needs afterStep (0 = opening) and 1–4 targets');
    }
    for (const target of spec.targets) {
        const box = target?.rect;
        const validBox = Array.isArray(box) && box.length === 4 && box.every(x => Number.isFinite(x) && x >= 0) &&
            box[2] > 0 && box[3] > 0 && box[0]+box[2] <= 1 && box[1]+box[3] <= 1;
        const validNode = typeof target?.node === 'string' && target.node.length <= 2048 &&
            target.node.split('/').every(part => part && part !== '.' && part !== '..');
        if (typeof target?.name !== 'string' || !target.name.trim() || target.name.length > 128 ||
            !((validBox && target.node === undefined) || (validNode && box === undefined)) ||
            (target.allowOverlap !== undefined && typeof target.allowOverlap !== 'boolean')) {
            throw new Error('Each profilerHud target needs a name and a canvas rect [x,y,width,height] or one Label/Sprite node');
        }
    }
}

function actionIdentity(step) {
    const p = step.observe;
    const target = p.pixel ? [p.pixel, p.tolerance ?? 12] : [p.node, p.component, p.field];
    return JSON.stringify([target, step.inputs.map(a => a.key ? [a.key, holdTime(a)] : a.click)]);
}

function sceneName(file) {
    return path.basename(file, path.extname(file));
}

// The isolated browser runner has no project settings. The client and Goal
// additionally restrict every scene to the project's selected format.
function validateScenePaths(raw, format) {
    const expected = format === 'text' ? '.tscene' : '.scene';
    const assetScene = name => {
        if (!text(name) || !name.startsWith('assets/') || name.includes('\\')
            || name.split('/').some(part => !part || part === '..' || part === '.')) return false;
        const extension = path.extname(name).toLowerCase();
        return format ? extension === expected : extension === '.scene' || extension === '.tscene';
    };
    const mismatch = format && `sceneFormat=${format}，scene 和 extraScenes 必须使用 ${expected} 场景路径。`;
    check(assetScene(raw?.scene), mismatch || 'scene must be an assets/*.scene or assets/*.tscene path');
    check(raw.extraScenes === undefined || (Array.isArray(raw.extraScenes) && raw.extraScenes.length <= 128 &&
        raw.extraScenes.every(assetScene)), mismatch || 'Invalid extraScenes');
}

function planOf(raw) {
    validateScenePaths(raw);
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
    validateHud(raw.profilerHud, raw.steps.length);
    validate(raw.quality);
    const size = raw.viewport ?? [960, 640];
    check(Array.isArray(size) && size.length === 2 && size.every(x => Number.isInteger(x) && x >= 100 && x <= 2560), 'Invalid viewport');
    return {...raw, viewport: {width:size[0], height:size[1]}};
}

module.exports = { planOf, sceneName, validateScenePaths };
