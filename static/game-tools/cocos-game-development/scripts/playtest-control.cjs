'use strict';

const { setTimeout: delay } = require('node:timers/promises');

async function gameCanvas(page, selector) {
    if (selector) return page.locator(selector).first();
    const game = page.locator('canvas#GameCanvas');
    return await game.count() ? game : page.locator('canvas:visible').first();
}

// Each future control participates in every earlier action in real time. Once
// it sits out its own action it must never be used as a control again.
const controlLimit = 3;
const holdTime = input => input.key ? input.holdMs ?? 60 : 0;
async function performInputs(games, inputs, performed, keyEvent) {
    for (const input of inputs) {
        if (input.key) {
            const holdMs = holdTime(input);
            await Promise.all(games.map(game => game.page.keyboard.down(input.key)));
            keyEvent?.('down', input.key);
            await delay(holdMs);
            await Promise.all(games.map(game => game.page.keyboard.up(input.key)));
            keyEvent?.('up', input.key);
            performed?.push({key:input.key, holdMs});
        } else {
            const boxes = await Promise.all(games.map(game => game.canvas.boundingBox()));
            if (boxes.some(box => !box?.width || !box.height)) throw new Error('Game canvas has no visible area');
            await Promise.all(games.map(({page}, i) => {
                const {x, y, width, height} = boxes[i];
                return page.mouse.click(x + input.click[0]*width, y + input.click[1]*height);
            }));
            performed?.push({click:input.click});
        }
    }
}

// Start sampling before input. Only the final key release or click sets the deadline.
// An early player success must never shorten the observation on the idle page.
async function observeWithControl({ sample, matches, samplePlayer, interval = 45 }, play) {
    let end = Infinity;
    let failure;
    const control = { samples: 0, matched: false };
    async function watch(read) {
        try {
            while (end > 0) {
                const last = performance.now() >= end;
                if (await read() || last) return;
                await delay(interval);
            }
        } catch (error) { failure ??= error; }
    }
    const watching = watch(async () => {
        control.after = await sample();
        control.samples++;
        control.matched = matches(control.after);
        return control.matched;
    });
    // Sample during the press as well as after release for jumps and invariants.
    const player = samplePlayer && watch(samplePlayer);
    try {
        await play(ms => {
            end = performance.now() + ms;
            return end;
        });
        if (!Number.isFinite(end)) throw new Error('Missing input response window');
    } catch (error) {
        end = 0;
        throw error;
    } finally {
        await Promise.all([watching, player]);
    }
    if (failure) throw failure;
    return control;
}

// An element screenshot includes the page behind a transparent canvas and any
// overlays. Move only this canvas's bitmap out of its box for two reference
// frames. Keep the CSS background, layout and stacking order, and never touch
// the drawing context (WebGL's drawing buffer may already have been cleared).
async function measureCanvas(locator, inspector, options) {
    const canvas = await locator.elementHandle({ timeout: options.timeout });
    const images = [];
    try {
        images.push((await canvas.screenshot(options)).toString('base64'));
        const probe = await canvas.evaluateHandle(element => {
            // checkVisibility also checks opacity on ancestors. Playwright's
            // isVisible alone treats opacity:0 as visible.
            if (!(element instanceof HTMLCanvasElement) ||
                !element.checkVisibility?.({ opacityProperty: true, visibilityProperty: true })) return;
            const outside = '-100000px -100000px';
            const animation = element.animate({ objectPosition: [outside, outside] }, { duration: 1, fill: 'both' });
            if (getComputedStyle(element).objectPosition === outside) return animation;
            animation.cancel();
        });
        try {
            if (await probe.evaluate(animation => !!animation)) {
                for (let i = 0; i < 2; i++) {
                    images.push((await canvas.screenshot({ timeout: options.timeout })).toString('base64'));
                }
            }
        } finally {
            await probe.evaluate(animation => animation?.cancel());
            await probe.dispose();
        }
    } finally { await canvas.dispose(); }
    return inspector.evaluate(imageStats, images);
}

// Decode in a separate blank page without requiring an extra image codec.
async function imageStats(images) {
    const [frame, off, again] = await Promise.all(images.map(async base64 => {
        const image = new Image();
        image.src = 'data:image/png;base64,' + base64;
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = 64; canvas.height = 36;
        const ctx = canvas.getContext('2d');
        ctx.imageSmoothingEnabled = false;
        // A focused canvas can have a Chromium focus ring just inside its border.
        const inset = Math.min(3, Math.floor(Math.min(image.width, image.height) / 4));
        ctx.drawImage(image, inset, inset, image.width - 2*inset, image.height - 2*inset,
            0, 0, canvas.width, canvas.height);
        return { width: image.width, height: image.height, data: ctx.getImageData(0, 0, canvas.width, canvas.height).data };
    }));
    const { width, height, data } = frame;
    const comparable = [off, again].every(f => f?.width === width && f.height === height);
    const bins = new Map(), low = [255, 255, 255], high = [0, 0, 0];
    let visibleSamples = 0;
    for (let i = 0; i < data.length; i += 4) {
        let change = 0, noise = 0;
        for (let c = 0; c < 3; c++) {
            const j = i + c;
            low[c] = Math.min(low[c], data[j]);
            high[c] = Math.max(high[c], data[j]);
            if (comparable) {
                change = Math.max(change, Math.abs(data[j] - off.data[j]));
                noise = Math.max(noise, Math.abs(off.data[j] - again.data[j]));
            }
        }
        // As in HUD comparisons, exclude unstable background pixels.
        if (change >= 12 && noise <= 4) visibleSamples++;
        const bin = ((data[i] >> 4) << 8) | ((data[i + 1] >> 4) << 4) | (data[i + 2] >> 4);
        bins.set(bin, (bins.get(bin) || 0) + 1);
    }
    return { width, height, colors: bins.size, visibleSamples,
        range: Math.max(...high.map((n, i) => n - low[i])),
        contentFraction: 1 - Math.max(...bins.values()) / (data.length / 4) };
}

// Only after gameplay. Preserve the player's settings even if capture fails.
async function withoutStats(page, capture) {
    const toggle = enabled => page.evaluate(async show => {
        const profiler = (globalThis.cc || globalThis.cclegacy)?.profiler;
        if (show) profiler.showStats();
        else if (profiler?.isShowingStats?.()) profiler.hideStats();
        else return false;
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        return true;
    }, enabled);
    const hidden = await toggle(false);
    try { return await capture(hidden); }
    finally { if (hidden) await toggle(true); }
}

module.exports = { controlLimit, gameCanvas, holdTime, measureCanvas, observeWithControl, performInputs, withoutStats };
