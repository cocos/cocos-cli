'use strict';

const { setTimeout: delay } = require('node:timers/promises');

async function gameCanvas(page, selector) {
    if (selector) return page.locator(selector).first();
    const game = page.locator('canvas#GameCanvas');
    return await game.count() ? game : page.locator('canvas:visible').first();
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
    // The standalone gate samples the player while a key is held to capture short jumps.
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

module.exports = { gameCanvas, observeWithControl };
