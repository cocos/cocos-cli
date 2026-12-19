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

// Decode Chromium's canvas screenshot in a separate blank page, independent of the
// game's WebGL drawing-buffer lifetime and without requiring an extra image codec.
function imageStats(base64) {
    return (async () => {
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
        const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
        const bins = new Map(), low = [255, 255, 255], high = [0, 0, 0];
        for (let i = 0; i < data.length; i += 4) {
            for (let c = 0; c < 3; c++) {
                low[c] = Math.min(low[c], data[i + c]);
                high[c] = Math.max(high[c], data[i + c]);
            }
            const bin = ((data[i] >> 4) << 8) | ((data[i + 1] >> 4) << 4) | (data[i + 2] >> 4);
            bins.set(bin, (bins.get(bin) || 0) + 1);
        }
        return { width: image.width, height: image.height, colors: bins.size,
            range: Math.max(...high.map((n, i) => n - low[i])),
            contentFraction: 1 - Math.max(...bins.values()) / (data.length / 4) };
    })();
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

module.exports = { controlLimit, gameCanvas, holdTime, imageStats, observeWithControl, performInputs, withoutStats };
