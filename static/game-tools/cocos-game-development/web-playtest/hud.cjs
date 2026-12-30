'use strict';

const fs = require('node:fs');
const path = require('node:path');

function validate(spec, stepCount) {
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

// Runs inside the isolated decoder page. Node coverage is the reversible difference made by
// disabling just its renderer with stats hidden. A UITransform's transparent padding is excluded.
async function compare({images, rect, mesh}) {
    const frames = await Promise.all(images.map(async source => {
        const image = new Image();
        image.src = 'data:image/png;base64,' + source;
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = image.width; canvas.height = image.height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(image, 0, 0);
        return ctx.getImageData(0,0,image.width,image.height);
    }));
    const {width,height} = frames[0];
    if (frames.some(frame => frame.width !== width || frame.height !== height)) throw new Error('HUD canvas size changed');
    const [player, visible, hidden, hiddenAgain, playerAgain, visibleAgain, noNode, restored] = frames.map(f => f.data);
    const distance = (a,b,i) => Math.max(Math.abs(a[i]-b[i]),Math.abs(a[i+1]-b[i+1]),Math.abs(a[i+2]-b[i+2]));
    if (mesh) {
        // Only count pixels changed by hiding the renderer and restored on re-enabling it.
        const [before, off, offAgain, after] = frames.map(frame => frame.data);
        let pixels = 0;
        for (let i = 0; i < before.length; i += 4) {
            if (distance(before, off, i) >= 12 && distance(before, after, i) <= 4 && distance(off, offAgain, i) <= 4) pixels++;
        }
        return pixels;
    }
    const [x,y,w,h] = rect || [0,0,1,1];
    const x0=Math.floor(x*width), y0=Math.floor(y*height), x1=Math.ceil((x+w)*width), y1=Math.ceil((y+h)*height);
    let pixels=0, affected=0, uncertain=0;
    for (let py=y0; py<y1; py++) for (let px=x0; px<x1; px++) {
        const i=4*(py*width+px);
        if (noNode && distance(hiddenAgain,noNode,i) < 12) continue;
        pixels++;
        if (distance(player,visible,i)>8 || distance(player,playerAgain,i)>8 || distance(visible,visibleAgain,i)>8 || distance(hidden,hiddenAgain,i)>4 ||
            (restored && distance(hiddenAgain,restored,i)>4)) { uncertain++; continue; }
        const change=distance(visible,hidden,i);
        if (change >= 12) affected++;
        else if (change > 3) uncertain++;
    }
    const comparable = pixels >= 8 && uncertain <= Math.max(4,pixels * 0.1);
    let result='inconclusive';
    if (comparable && affected >= 8) result='overlap';
    else if (pixels >= 8 && affected === 0 && uncertain === 0) result='clear';
    return {result, pixels, affected, uncertain};
}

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

function withNodeResolver(fn) {
    return new Function('arg', `const resolveSceneNode = ${resolveSceneNode.toString()};\nreturn (${fn.toString()})(arg, resolveSceneNode);`);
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
            target.visiblePixels = await decoder.evaluate(compare, {images:[before, off, offAgain, after], mesh:true});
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
            const metrics=await decoder.evaluate(compare,{images,rect:target.rect});
            hud.targets.push({...target,...metrics});
        }
    }
    const current=await game.page.evaluate(runtime,'read');
    const isolated=await reference.page.evaluate(runtime,'read');
    if (!current.shown || !isolated.shown || current.scene !== original.scene || isolated.scene !== original.scene) {
        throw new Error('HUD 的场景或 Profiler 状态发生变化，核对玩家画面后重试');
    }
}

module.exports={validate,inspect,inspectMeshes,renderer,resolveSceneNode,withNodeResolver};
