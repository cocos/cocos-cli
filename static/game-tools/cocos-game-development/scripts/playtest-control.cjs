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
function hideBitmap(element) {
    if (!(element instanceof HTMLCanvasElement) ||
        !element.checkVisibility?.({ opacityProperty: true, visibilityProperty: true })) return;

    // A solid sprite on a transparent bitmap can have just one ink color.
    // Measure its silhouette inside the bitmap, excluding CSS padding and
    // object-fit letterboxing. Unknown positions cannot certify a silhouette.
    const css = getComputedStyle(element);
    const width = element.clientWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight);
    const height = element.clientHeight - parseFloat(css.paddingTop) - parseFloat(css.paddingBottom);
    const fit = css.objectFit;
    const sx = width / element.width, sy = height / element.height;
    const scale = fit === 'none' ? 1 : fit === 'cover' ? Math.max(sx, sy)
        : Math.min(sx, sy, fit === 'scale-down' ? 1 : Infinity);
    function axis(size, bitmap, position, inset, total) {
        const space = fit === 'fill' ? 0 : size - bitmap * scale;
        const offset = position?.endsWith('%') ? space * parseFloat(position) / 100 : parseFloat(position);
        const start = inset + Math.max(0, offset);
        const end = inset + size + Math.min(0, offset - space);
        return [(start + 1) / total, (end - 1) / total];
    }
    const pos = css.objectPosition.split(' ');
    const bounds = pos.length === 2 && pos.every(p => /^-?[\d.]+(%|px)$/.test(p)) ? [
        ...axis(width, element.width, pos[0], element.clientLeft + parseFloat(css.paddingLeft), element.offsetWidth),
        ...axis(height, element.height, pos[1], element.clientTop + parseFloat(css.paddingTop), element.offsetHeight),
    ] : null;

    // Inline important declarations outrank author !important rules and
    // animations. Keep the original value and priority, including absence.
    const { style } = element;
    const empty = !element.hasAttribute('style');
    const remember = key => {
        const value = style.getPropertyValue(key), priority = style.getPropertyPriority(key);
        return () => style.setProperty(key, value, priority);
    };
    const restorePosition = remember('object-position');
    const restoreTransition = remember('transition-property');
    const outside = '-100000px -100000px';
    const restore = () => {
        restorePosition();
        void css.objectPosition; // Apply the original value before re-enabling transitions.
        restoreTransition();
        if (empty && !style.length) element.removeAttribute('style');
    };
    try {
        style.setProperty('transition-property', 'none', 'important');
        style.setProperty('object-position', outside, 'important');
        if (css.objectPosition === outside) return { bounds, restore };
    } catch (error) { restore(); throw error; }
    restore();
}

async function measureCanvas(locator, inspector, options) {
    const canvas = await locator.elementHandle({ timeout: options.timeout });
    const images = [];
    let bounds;
    try {
        images.push((await canvas.screenshot(options)).toString('base64'));
        const probe = await canvas.evaluateHandle(hideBitmap);
        try {
            bounds = await probe.evaluate(p => p?.bounds);
            if (bounds !== undefined) {
                for (let i = 0; i < 2; i++) {
                    images.push((await canvas.screenshot({ timeout: options.timeout })).toString('base64'));
                }
            }
        } finally {
            await probe.evaluate(p => p?.restore());
            await probe.dispose();
        }
    } finally { await canvas.dispose(); }
    return inspector.evaluate(imageStats, { images, bounds });
}

// Decode in a separate blank page without requiring an extra image codec.
async function imageStats({ images, bounds }) {
    const columns = 64, rows = 36;
    const [frame, off, again] = await Promise.all(images.map(async base64 => {
        const image = new Image();
        image.src = 'data:image/png;base64,' + base64;
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = columns; canvas.height = rows;
        const ctx = canvas.getContext('2d');
        ctx.imageSmoothingEnabled = false;
        // A focused canvas can have a Chromium focus ring just inside its border.
        const inset = Math.min(3, Math.floor(Math.min(image.width, image.height) / 4));
        ctx.drawImage(image, inset, inset, image.width - 2*inset, image.height - 2*inset,
            0, 0, canvas.width, canvas.height);
        return { width: image.width, height: image.height, inset, data: ctx.getImageData(0, 0, canvas.width, canvas.height).data };
    }));
    const { width, height, data, inset } = frame;
    const comparable = [off, again].every(f => f?.width === width && f.height === height);
    const bins = new Map(), low = [255, 255, 255], high = [0, 0, 0];
    const screenshot = new Set(), backing = new Map();
    let visibleSamples = 0, contrast = 0;
    for (let i = 0; i < data.length; i += 4) {
        const bin = ((data[i] >> 4) << 8) | ((data[i + 1] >> 4) << 4) | (data[i + 2] >> 4);
        screenshot.add(bin);
        if (!comparable) continue;
        let change = 0, noise = 0;
        for (let c = 0; c < 3; c++) {
            const j = i + c;
            change = Math.max(change, Math.abs(data[j] - off.data[j]));
            noise = Math.max(noise, Math.abs(off.data[j] - again.data[j]));
        }
        if (noise > 4) continue;
        if (change < 12) {
            const x = (inset + (i / 4 % columns + 0.5) * (width - 2*inset) / columns) / width;
            const y = (inset + (Math.floor(i / 4 / columns) + 0.5) * (height - 2*inset) / rows) / height;
            if (bounds && x >= bounds[0] && x < bounds[1] && y >= bounds[2] && y < bounds[3]) {
                backing.set(bin, (backing.get(bin) || 0) + 1);
            }
            continue;
        }
        visibleSamples++;
        contrast = Math.max(contrast, change);
        bins.set(bin, (bins.get(bin) || 0) + 1);
        for (let c = 0; c < 3; c++) {
            low[c] = Math.min(low[c], data[i + c]);
            high[c] = Math.max(high[c], data[i + c]);
        }
    }
    // The full screenshot palette is diagnostic only. A transparent region
    // contributes at most one silhouette boundary, never the colors behind it.
    let gaps = 0;
    for (const [color, count] of backing) if (!bins.has(color)) gaps += count;
    if (gaps && bins.size) bins.set(-1, gaps);
    return { width, height, colors: screenshot.size, visibleSamples, gameColors: bins.size,
        range: Math.max(gaps ? contrast : 0, ...high.map((n, i) => n - low[i])),
        contentFraction: visibleSamples ? (visibleSamples + gaps - Math.max(...bins.values())) / (data.length / 4) : 0 };
}

function hasGameImage(frame, { minColors = 2, minRange = 1, minContentFraction = 0 } = {}) {
    return frame.visibleSamples > 0 && frame.gameColors >= minColors &&
        frame.range >= minRange && frame.contentFraction > 0 && frame.contentFraction >= minContentFraction;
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

module.exports = { controlLimit, gameCanvas, hasGameImage, holdTime, measureCanvas, observeWithControl, performInputs, withoutStats };
