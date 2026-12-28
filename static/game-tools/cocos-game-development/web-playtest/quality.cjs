'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { frameP95, samplingWindow } = require('../scripts/playtest-quality.cjs');

// Runs in the blank decoder page. Test the exact saved screenshot, never pixels supplied by game code.
async function countPixels({ png, targets }) {
    const image = new Image();
    image.src = 'data:image/png;base64,' + png;
    await image.decode();
    const canvas = document.createElement('canvas');
    const width = canvas.width = image.width;
    const height = canvas.height = image.height;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(image, 0, 0);
    const { data } = ctx.getImageData(0, 0, width, height);
    return targets.map(({ region: [x, y, w, h], color: [r, g, b], tolerance = 12 }) => {
        const left = Math.floor(x * width), right = Math.ceil((x + w) * width);
        const top = Math.floor(y * height), bottom = Math.ceil((y + h) * height);
        let matched = 0;
        for (let row = top; row < bottom; row++) {
            for (let i = (row * width + left) * 4; i < (row * width + right) * 4; i += 4) {
                if (Math.abs(data[i] - r) <= tolerance && Math.abs(data[i + 1] - g) <= tolerance
                    && Math.abs(data[i + 2] - b) <= tolerance) matched++;
            }
        }
        return { matched, pixels: (right - left) * (bottom - top) };
    });
}

// One rAF callback need not correspond to a Cocos tick. Count only advancing engine frames.
async function sampleFrames({ samples, timeoutMs }) {
    const director = (globalThis.cc || globalThis.cclegacy)?.director;
    if (typeof director?.getTotalFrames !== 'function') throw new Error('Missing Cocos director.getTotalFrames()');
    let frame, previous, handle, timer;
    const intervalsMs = [];
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Cocos frame sampling timed out')), timeoutMs);
    });
    try {
        while (intervalsMs.length < samples) {
            const now = await Promise.race([new Promise(resolve => { handle = requestAnimationFrame(resolve); }), timeout]);
            const current = director.getTotalFrames();
            if (document.hidden || !Number.isInteger(current) || current < frame || now <= previous) {
                throw new Error('Invalid or hidden Cocos frame stream');
            }
            if (current === frame) continue;
            if (previous !== undefined) intervalsMs.push(Math.round((now - previous) * 1000) / 1000);
            frame = current;
            previous = now;
        }
        return intervalsMs;
    } finally {
        clearTimeout(timer);
        cancelAnimationFrame(handle);
    }
}

async function inspect(spec, page, decoder, output) {
    const report = { status: 'PASS' };
    const reasons = [];
    function record(status, reason) {
        if (report.status !== 'FAIL') report.status = status;
        reasons.push(reason);
    }
    if (spec.visual) {
        report.screenshot = 'game-only.png';
        try {
            const png = fs.readFileSync(path.join(output, report.screenshot), 'base64');
            const counts = await decoder.evaluate(countPixels, { png, targets: spec.visual });
            if (counts.length !== spec.visual.length || counts.some(row => !row.pixels)) throw new Error('Missing pixel samples');
            report.visual = counts.map(({ matched, pixels }, i) => {
                const target = spec.visual[i];
                const ratio = matched / pixels;
                const status = ratio >= target.minRatio ? 'PASS' : 'FAIL';
                if (status === 'FAIL') record(status, `quality.visual[${i}] 匹配 ${matched}/${pixels}，低于 ${target.minRatio}`);
                return { ...target, tolerance: target.tolerance ?? 12, matched, pixels, ratio, status };
            });
        } catch (error) {
            report.visual = spec.visual.map(target => ({ ...target, status: 'UNVERIFIED' }));
            record('UNVERIFIED', 'quality.visual: ' + error.message.slice(0, 300));
        }
    }
    if (spec.performance) {
        const { maxP95Ms } = spec.performance;
        const { samples, timeoutMs } = samplingWindow(spec.performance);
        try {
            const intervalsMs = await page.evaluate(sampleFrames, { samples, timeoutMs });
            const p95Ms = frameP95(intervalsMs, samples);
            const status = p95Ms <= maxP95Ms ? 'PASS' : 'FAIL';
            if (status === 'FAIL') record(status, `quality.performance 帧间隔 P95 ${p95Ms} ms 超过 ${maxP95Ms} ms`);
            report.performance = { status, samples, p95Ms, maxP95Ms, intervalsMs };
        } catch (error) {
            report.performance = { status: 'UNVERIFIED', samples, maxP95Ms };
            record('UNVERIFIED', 'quality.performance: ' + error.message.slice(0, 300));
        }
    }
    if (reasons.length) report.diagnostic = reasons.join('；');
    return report;
}

module.exports = { inspect };
