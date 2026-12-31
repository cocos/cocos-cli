'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { inspectPixels } = require('./pixels.cjs');

function runtime(action) {
    const cc = globalThis.cc || globalThis.cclegacy;
    const profiler = cc?.profiler;
    if (typeof profiler?.isShowingStats !== 'function') throw new Error('无法读取当前引擎的 profiler.isShowingStats()');
    if (action === 'pause') {
        cc.director.pause();
        if (!cc.director.isPaused()) throw new Error('无法暂停独立对照页的场景更新');
    }
    if (action === 'hide') profiler.hideStats();
    if (action === 'show') profiler.showStats();
    return {shown:profiler.isShowingStats(), scene:cc.director.getScene()?.name};
}

function resolveSceneNode(scene, nodePath) {
    if (!scene) return { ok: false, reason: 'missing', node: null };
    let node = scene;
    for (const segment of nodePath.split('/')) {
        const children = Array.isArray(node?.children) ? node.children : [];
        const matches = children.filter(child => child?.name === segment);
        if (matches.length === 1) {
            node = matches[0];
            continue;
        }
        if (matches.length > 1) {
            return {
                ok: false,
                reason: 'ambiguous',
                segment,
                node: null,
                diagnostic: `节点路径 ${nodePath} 中的 ${segment} 存在 ${matches.length} 个同名子节点，无法唯一确定；请改用唯一节点名或通过组件 $ref 属性观察。`,
            };
        }
        if (/^(.+)~(?:[1-9]\d*|[A-Za-z_][A-Za-z0-9_-]{0,63})$/.test(segment)) {
            return {
                ok: false,
                reason: 'unmapped',
                segment,
                node: null,
                diagnostic: `节点路径 ${nodePath} 使用了 .tscene 粘性后缀键 ${segment}，运行时 Node.children 不保留 .tscene 键位；请改用唯一节点名或通过组件 $ref 属性观察。`,
            };
        }
        return { ok: false, reason: 'missing', segment, node: null };
    }
    return { ok: true, node };
}

// Playwright serializes the function without its closure. Compile each probe once
// so polling a field or material doesn't rebuild the same source on every frame.
const probes = new WeakMap();
function withNodeResolver(fn) {
    if (!probes.has(fn)) {
        probes.set(fn, new Function('arg', `const resolveSceneNode = ${resolveSceneNode.toString()};\nreturn (${fn.toString()})(arg, resolveSceneNode);`));
    }
    return probes.get(fn);
}

function renderer({nodePath, enabled, mesh}, resolveNode = resolveSceneNode) {
    const cc = globalThis.cc || globalThis.cclegacy;
    const resolved = resolveNode(cc.director.getScene(), nodePath);
    if (!resolved.ok && (resolved.reason === 'ambiguous' || resolved.reason === 'unmapped')) {
        throw new Error(resolved.diagnostic);
    }
    const node = resolved.node;
    const target = mesh ? node?.getComponent('cc.MeshRenderer') :
        node?.getComponent('cc.Label') || node?.getComponent('cc.Sprite');
    if (!node?.activeInHierarchy || !target || (!enabled && !target.enabledInHierarchy)) {
        throw new Error('无法识别活动渲染组件的可见像素：'+nodePath);
    }
    target.enabled=enabled;
}

const redraw = target => target.page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));

// Use only the replayed control, never toggle a renderer on the player's page.
async function inspectMeshes(reference, decoder, targets) {
    const {page, canvas} = reference;
    const resume = await page.evaluate(() => {
        const {director} = globalThis.cc || globalThis.cclegacy;
        if (director.isPaused()) return false;
        director.pause();
        if (!director.isPaused()) throw new Error('无法暂停 MeshRenderer 对照页');
        return true;
    });
    const frame = async () => {
        await redraw(reference);
        return (await canvas.screenshot()).toString('base64');
    };
    try {
        let before = await frame();
        for (const target of targets) {
            const toggle = enabled => page.evaluate(withNodeResolver(renderer), {nodePath:target.node, enabled, mesh:true});
            await toggle(false);
            let off, offAgain;
            try { off = await frame(); offAgain = await frame(); }
            finally { await toggle(true); }
            const after = await frame();
            target.visiblePixels = await decoder.evaluate(inspectPixels, {images:[before, off, offAgain, after], mesh:true});
            if (!target.visiblePixels) throw new Error('无法确认 MeshRenderer 实际出画，请检查相机可见层、遮挡和材质：'+target.node);
            before = after;
        }
    } finally {
        if (resume) await page.evaluate(() => (globalThis.cc || globalThis.cclegacy).director.resume());
    }
}

async function inspect({game, reference, decoder, spec, output, report}) {
    const hud = {afterStep:spec.afterStep, targets:[]};
    report.profilerHud=hud;
    const screenshot = async (target,name) => {
        const bytes=await target.canvas.screenshot();
        if (name) {
            fs.writeFileSync(path.join(output,name),bytes);
            report.screenshots.push(name);
        }
        return bytes.toString('base64');
    };
    const player=await screenshot(game,'hud-player.png');
    const original=await game.page.evaluate(runtime,'read');
    hud.statsShown=original.shown;
    if (original.shown === false) {
        await redraw(game);
        const confirmed=await game.page.evaluate(runtime,'read');
        if (confirmed.shown !== false || confirmed.scene !== original.scene) throw new Error('HUD 的统计显示状态或场景在采样时变化');
        hud.targets=spec.targets.map(t => ({...t,result:'stats-hidden'}));
        return;
    }
    const baseline=await reference.page.evaluate(runtime,'pause');
    if (original.shown !== true || baseline.shown !== true || baseline.scene !== original.scene) throw new Error('HUD 对照页未达到同一场景与统计显示状态');
    await redraw(reference);
    const visible=await screenshot(reference,'hud-reference-on.png');
    if ((await reference.page.evaluate(runtime,'hide')).shown !== false) throw new Error('独立对照页无法关闭 Profiler 以测量遮挡');
    await redraw(reference);
    const hidden=await screenshot(reference,'hud-reference-off.png');
    await redraw(reference);
    const hiddenAgain=await screenshot(reference);
    const samples=[];
    for (const [index,target] of spec.targets.entries()) {
        const sample={target, mask:[]};
        samples.push(sample);
        if (!target.node) continue;
        try {
            await reference.page.evaluate(withNodeResolver(renderer),{nodePath:target.node,enabled:false});
            try {
                await redraw(reference);
                sample.mask.push(await screenshot(reference,'hud-node-'+(index+1)+'-hidden.png'));
            } finally {
                await reference.page.evaluate(withNodeResolver(renderer),{nodePath:target.node,enabled:true});
            }
            await redraw(reference);
            sample.mask.push(await screenshot(reference));
        } catch (error) {
            sample.error=error.message;
        }
    }
    if ((await reference.page.evaluate(runtime,'show')).shown !== true) throw new Error('对照页未能恢复 Profiler，无法归因画面差异');
    await redraw(reference);
    const visibleAgain=await screenshot(reference,'hud-reference-restored.png');
    const actual=await screenshot(game);
    for (const {target,mask,error} of samples) {
        if (error) {
            hud.targets.push({...target,result:'inconclusive',diagnostic:error});
        } else {
            const images=[player,visible,hidden,hiddenAgain,actual,visibleAgain,...mask];
            const metrics=await decoder.evaluate(inspectPixels,{images,rect:target.rect});
            hud.targets.push({...target,...metrics});
        }
    }
    const current=await game.page.evaluate(runtime,'read');
    const isolated=await reference.page.evaluate(runtime,'read');
    if (!current.shown || !isolated.shown || current.scene !== original.scene || isolated.scene !== original.scene) {
        throw new Error('HUD 的场景或 Profiler 状态发生变化，核对玩家画面后重试');
    }
}

module.exports = { inspect, inspectMeshes, renderer, resolveSceneNode, withNodeResolver };
