#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { performance } = require('node:perf_hooks');
const { trackBuild } = require('./playtest-build.cjs');
const { gameCanvas, observeWithControl } = require('./playtest-control.cjs');

const usage = 'node playtest-web.cjs --config <game-playtest.json> --out <new-or-empty-directory>';
const names = ['visual', 'move', 'jump', 'fire'];
const status = (ok) => ok ? 'PASS' : 'FAIL';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function requireThat(value, message) {
    if (!value) throw new Error(message);
}

function argumentsOf(args) {
    const options = {};
    for (let i = 0; i < args.length; i += 2) {
        const name = args[i];
        requireThat(['--config', '--out'].includes(name) && args[i + 1] && !options[name], usage);
        options[name] = path.resolve(args[i + 1]);
    }
    requireThat(options['--config'] && options['--out'], usage);
    return { file: options['--config'], out: options['--out'] };
}

function number(value, min, max, name) {
    requireThat(Number.isFinite(value) && value >= min && value <= max, 'Invalid ' + name);
    return value;
}

function settings(raw) {
    const url = new URL(raw.url);
    requireThat(['http:', 'https:'].includes(url.protocol), 'url must be an HTTP(S) game');
    const probe = raw.probe || {};
    const validPath = (p) => typeof p === 'string' && /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*|\.\d+)*$/.test(p)
        && !p.split('.').some((key) => ['__proto__', 'prototype', 'constructor'].includes(key));
    if (probe.hook) {
        requireThat(!probe.component && validPath(probe.hook), 'Set one read-only window hook or a component probe');
    } else {
        requireThat(typeof probe.component === 'string' && !!probe.component, 'probe.component is required');
        for (const key of ['x', 'y', 'ground', 'shot']) requireThat(validPath(probe.fields?.[key]), 'Invalid probe.fields.' + key);
        for (const value of Object.values(probe.fields)) requireThat(validPath(value), 'Invalid probe field');
    }
    const startKeys = raw.startKeys ?? [];
    requireThat(Array.isArray(startKeys) && startKeys.every((k) => typeof k === 'string' && k.length), 'Invalid startKeys');
    const move = { key: 'KeyD', holdMs: 450, settleMs: 70, minDelta: 0.1, direction: 'increase', ...raw.move };
    const jump = { key: 'Space', holdMs: 80, settleMs: 1300, minRise: 0.1, ...raw.jump };
    const fire = { key: 'KeyJ', holdMs: 600, settleMs: 200, minDelta: 1, direction: 'increase', ...raw.fire };
    for (const action of [move, jump, fire]) {
        requireThat(typeof action.key === 'string' && action.key.length, 'Invalid action key');
        number(action.holdMs, 1, 20000, 'holdMs');
        number(action.settleMs, 0, 30000, 'settleMs');
    }
    for (const action of [move, fire]) {
        requireThat(['increase', 'decrease'].includes(action.direction), 'Invalid action direction');
        number(action.minDelta, Number.EPSILON, 1e15, 'minDelta');
    }
    number(jump.minRise, Number.EPSILON, 1e15, 'minRise');
    const viewport = { width: 1280, height: 720, ...raw.viewport };
    for (const value of Object.values(viewport)) {
        requireThat(Number.isInteger(value), 'Viewport dimensions must be integers');
        number(value, 16, 8192, 'viewport');
    }
    const visual = { minRange: 24, minColors: 8, minContentFraction: 0.02, ...raw.visual };
    number(visual.minRange, 1, 255, 'visual.minRange');
    number(visual.minColors, 2, 4096, 'visual.minColors');
    number(visual.minContentFraction, 0.001, 1, 'visual.minContentFraction');
    const channel = raw.browser?.channel;
    requireThat(channel === undefined || (typeof channel === 'string' && channel.length > 0), 'Invalid browser.channel');
    return { url: url.href, probe, startKeys, move, jump, fire, viewport, visual, browser: { channel },
        readyBeforeStart: raw.readyBeforeStart ?? true, canvas: raw.canvas, startDelayMs: number(raw.startDelayMs ?? 250, 0, 30000, 'startDelayMs'),
        idleMs: number(raw.idleMs ?? 180, 50, 5000, 'idleMs'),
        readyTimeoutMs: number(raw.readyTimeoutMs ?? 20000, 300, 120000, 'readyTimeoutMs') };
}

// This function runs inside the player. It reads a public scene component or a
// project-provided synchronous observation hook. It never writes to the game.
function readPlayer(probe) {
    const cc = window.cc || window.cclegacy;
    const scene = cc?.director?.getScene();
    const get = (obj, key) => key.split('.').reduce((value, k) => value?.[k], obj);
    let sample;
    if (probe.hook) {
        const hook = get(window, probe.hook);
        sample = typeof hook === 'function' ? hook() : hook;
    } else {
        const owner = scene?.getComponentInChildren(probe.component) ?? scene?.getComponent(probe.component);
        if (owner) sample = Object.fromEntries(Object.entries(probe.fields).map(([k, p]) => [k, get(owner, p)]));
    }
    if (!sample || !['x','y','shot'].every((key) => Number.isFinite(sample[key])) || typeof sample.ground !== 'boolean') return null;
    // Keep reports serializable even if a hook also exposes engine object references.
    const fields = Object.fromEntries(Object.entries(sample)
        .filter(([,v]) => typeof v === 'string' || typeof v === 'boolean' || Number.isFinite(v)));
    const engine = cc?.VERSION ?? cc?.ENGINE_VERSION ?? window.CocosEngine;
    return { ...fields, scene: scene?.name ?? fields.scene ?? null, engine: typeof engine === 'string' ? engine : null };
}

async function waitForSample(read, timeout, accept = () => true) {
    const until = performance.now() + timeout;
    do {
        const sample = await read();
        if (sample && accept(sample)) return sample;
        await sleep(30);
    } while (performance.now() < until);
    throw new Error('Timed out waiting for readable player state (numeric x, y, shot and boolean ground) or grounded start');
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
        ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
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

function delta(samples, field, direction) {
    const sign = direction === 'increase' ? 1 : -1;
    return Math.max(...samples.map((sample) => (sample[field] - samples[0][field]) * sign));
}

async function openGame(page, config) {
    const read = () => page.evaluate(readPlayer, config.probe);
    const response = await page.goto(config.url, { waitUntil: 'domcontentloaded', timeout: config.readyTimeoutMs });
    requireThat(response?.ok(), 'Game document failed to load');
    await page.waitForFunction((probe) => {
        const cc = window.cc || window.cclegacy;
        return !!cc?.director?.getScene() || (probe.hook && !!probe.hook.split('.').reduce((v,k) => v?.[k], window));
    }, config.probe, { timeout: config.readyTimeoutMs });
    const canvas = await gameCanvas(page, config.canvas);
    await canvas.waitFor({ state: 'visible', timeout: config.readyTimeoutMs });
    if (config.readyBeforeStart || !config.startKeys.length) await waitForSample(read, config.readyTimeoutMs);
    return { canvas, read };
}

function reached(id, action, before, state) {
    if (id === 'jump') return !state.ground && state.y - before.y >= action.minRise;
    return delta([before, state], id === 'move' ? 'x' : 'shot', action.direction) >= action.minDelta;
}

async function runPlayer(page, control, config, ctx) {
    const { report, out } = ctx;
    const clock = () => Math.round(performance.now() - ctx.start);
    const input = (action, type, key) => report.inputs.push({ action, type, ...(key ? { key } : {}), atMs: clock() });
    const [{ canvas, read }, replica] = await Promise.all([openGame(page, config), openGame(control, config)]);
    async function screenshot(name) {
        const filename = name + '.png';
        await canvas.screenshot({ path: path.join(out, filename), timeout: config.readyTimeoutMs });
        report.artifacts[name] = filename;
    }
    const snap = async (probe = read) => {
        const value = await probe();
        requireThat(value, 'Player state became unavailable');
        return { ...value, atMs: clock() };
    };
    async function sampleFor(ms) {
        const samples = [await snap()];
        const end = performance.now() + ms;
        while (performance.now() < end) {
            await sleep(Math.min(16, end - performance.now()));
            samples.push(await snap());
        }
        return samples;
    }
    await sleep(config.startDelayMs);
    await screenshot('entry');
    await Promise.all([canvas, replica.canvas].map(c => c.click({ timeout: config.readyTimeoutMs })));
    input('prepare', 'canvasClick');
    for (const key of config.startKeys) {
        await Promise.all([page.keyboard.press(key), control.keyboard.press(key)]);
        input('prepare', 'press', key);
    }
    const [ready] = await Promise.all([read, replica.read].map(probe => waitForSample(probe, config.readyTimeoutMs)));
    report.runtime = { scene: ready.scene, engine: ready.engine, ready };
    await screenshot('ready');
    for (const id of ['move', 'jump', 'fire']) {
        const action = config[id];
        if (id === 'jump') {
            await Promise.all([read, replica.read].map(probe => waitForSample(probe, config.readyTimeoutMs, s => s.ground)));
        }
        const idle = await sampleFor(config.idleMs);
        const [before, controlBefore] = await Promise.all([snap(), snap(replica.read)]);
        idle.push(before);
        const field = id === 'move' ? 'x' : id === 'jump' ? 'y' : 'shot';
        const tolerance = id === 'jump' ? action.minRise : action.minDelta;
        const check = report.checks.find(c => c.id === id);
        if (before.scene !== controlBefore.scene || before.engine !== controlBefore.engine ||
            (id === 'jump' && (!before.ground || !controlBefore.ground)) ||
            Math.abs(before[field] - controlBefore[field]) >= tolerance) {
            Object.assign(check, { status: 'UNVERIFIED', before, control: { before: controlBefore },
                reason: 'Cannot align player and no-input starting states' });
            return;
        }
        const samples = [before];
        const observed = await observeWithControl({
            sample: () => snap(replica.read), matches: s => reached(id, action, controlBefore, s), interval: 16,
            async samplePlayer() {
                const sample = await snap();
                samples.push(sample);
                if (id === 'jump' && !report.artifacts.jump && reached(id, action, before, sample)) await screenshot(id);
            },
        }, async endAfter => {
            await page.keyboard.down(action.key);
            input(id, 'down', action.key);
            await sleep(action.holdMs);
            await page.keyboard.up(action.key);
            input(id, 'up', action.key);
            endAfter(action.settleMs);
        });
        const after = samples.at(-1);
        let ok, evidence;
        if (id === 'jump') {
            const airborne = samples.findIndex(s => reached(id, action, before, s));
            const peak = samples.reduce((max, s) => max.y > s.y ? max : s);
            const landed = airborne >= 0 && after.ground && samples.slice(airborne + 1).some((s) => s.ground);
            const idleGrounded = idle.every((s) => s.ground && Math.abs(s.y - before.y) < action.minRise);
            ok = idleGrounded && landed;
            evidence = { idleGrounded, minRise: action.minRise, peak, airborne: airborne >= 0, landed };
        } else {
            const idleDelta = delta(idle, field, action.direction);
            const actualDelta = delta(samples, field, action.direction);
            const idleDuration = Math.max(1, before.atMs - idle[0].atMs);
            const projectedIdleDelta = idleDelta * (after.atMs - before.atMs) / idleDuration;
            ok = idleDelta < action.minDelta && actualDelta - projectedIdleDelta >= action.minDelta;
            evidence = { field, direction: action.direction, idleDelta, projectedIdleDelta, actualDelta, minDelta: action.minDelta,
                min: Math.min(...samples.map((s) => s[field])), max: Math.max(...samples.map((s) => s[field])) };
        }
        if (!report.artifacts[id]) await screenshot(id);
        Object.assign(check, { status: status(ok), before, after, control: { before: controlBefore, ...observed },
            evidence: { ...evidence, samples: samples.length } });
        if (!ok) check.reason = 'Observed state did not meet the action criteria';
        else if (observed.matched) {
            check.status = 'UNVERIFIED';
            check.reason = 'No-input control reached the same result';
            return;
        }
        // Only after the observation window may the replica catch up with the player's history.
        if (id !== 'fire') {
            await control.keyboard.press(action.key, { delay: action.holdMs });
            await sleep(action.settleMs);
        }
    }
}

async function run(file, out) {
    fs.mkdirSync(out, { recursive: true });
    requireThat(!fs.readdirSync(out).length, 'Choose a new or empty output directory');
    const start = performance.now();
    const report = { schemaVersion: 1, status: 'FAIL', startedAt: new Date().toISOString(),
        checks: names.map((id) => ({ id, status: 'SKIPPED' })), artifacts: {}, inputs: [], errors: [], warnings: [] };
    const reportFile = path.join(out, 'report.json');
    fs.writeFileSync(reportFile, JSON.stringify({ ...report, errors: [{ kind: 'incomplete', message: 'Test still running or interrupted' }] }),
        { flag: 'wx' });
    let browser, config;
    try {
        config = settings(JSON.parse(fs.readFileSync(file, 'utf8')));
        Object.assign(report, { url: config.url, viewport: config.viewport, config });
        const fromProject = createRequire(file);
        let chromium;
        try {
            ({ chromium } = fromProject(process.env.PLAYWRIGHT_MODULE || 'playwright'));
        } catch (e) {
            throw new Error('Cannot load Playwright from the config project. Use its node_modules/playwright or set PLAYWRIGHT_MODULE to an installed package. ' + e.message);
        }
        try {
            browser = await chromium.launch(process.env.CHROME_BIN
                ? { executablePath: process.env.CHROME_BIN } : { channel: config.browser.channel });
        } catch (e) {
            throw new Error('Browser launch failed. For installed Google Chrome use browser.channel="chrome" or set CHROME_BIN to its executable. ' + e.message);
        }
        report.browser = { name: 'chromium', version: browser.version() };
        const context = await browser.newContext({ viewport: config.viewport, deviceScaleFactor: 1 });
        const page = await context.newPage();
        const control = await browser.newPage({ viewport: config.viewport, deviceScaleFactor: 1 });
        const finishBuild = trackBuild([page, control], config.url);
        function resourceError(kind, message, address) {
            // Chromium probes /favicon.ico even when the game never requests a tab icon.
            const item = { kind, message, url: address };
            const missingTabIcon = address && new URL(address, config.url).pathname === '/favicon.ico' && /\b404\b/.test(message);
            (missingTabIcon ? report.warnings : report.errors).push(item);
        }
        for (const target of [page, control]) {
            target.on('pageerror', err => report.errors.push({ kind: 'pageerror', message: err.message }));
            target.on('crash', () => report.errors.push({ kind: 'crash', message: 'Game page crashed' }));
            target.on('console', m => {
                if (m.type() === 'error') resourceError('console', m.text(), m.location().url);
                if (m.type() === 'warning') report.warnings.push({ kind: 'console', message: m.text() });
            });
            target.on('response', r => {
                if (r.status() >= 400) resourceError('http', r.status() + ' ' + r.url(), r.url());
            });
        }
        try {
            await runPlayer(page, control, config, { report, out, start });
        } catch (error) {
            report.errors.push({ kind: 'player', message: error.message });
            try {
                await page.screenshot({ path: path.join(out, 'diagnostic.png'), timeout: 3000 });
                report.artifacts.diagnostic = 'diagnostic.png';
            } catch (captureError) {
                report.warnings.push({ kind: 'screenshot', message: captureError.message });
            }
        }
        try { report.build = await finishBuild(); }
        catch (error) {
            report.build = { complete: false };
            report.errors.push({ kind: 'build', message: error.message });
        }
        // Analyse the ready (or, on startup failure, entry) frame and the last
        // resulting frame; geometry or text in only one frame is insufficient.
        const first = report.artifacts.ready || report.artifacts.entry;
        const last = report.artifacts.fire || report.artifacts.jump || report.artifacts.move;
        if (first && last) {
            const inspector = await context.newPage();
            const measure = (name) => inspector.evaluate(imageStats, fs.readFileSync(path.join(out, name)).toString('base64'));
            const before = await measure(first), after = await measure(last);
            const ok = [before, after].every((s) => s.range >= config.visual.minRange && s.colors >= config.visual.minColors
                && s.contentFraction >= config.visual.minContentFraction);
            Object.assign(report.checks[0], { status: status(ok), before, after, evidence: { ...config.visual, first, last },
                ...(ok ? {} : { reason: 'Captured canvas lacks the configured color range or non-dominant content' }) });
        }
    } catch (error) {
        report.errors.push({ kind: 'setup', message: error.message });
    } finally {
        if (browser) await browser.close().catch((e) => report.errors.push({ kind: 'browser', message: e.message }));
        const failed = report.errors.some(e => e.kind !== 'build') || report.checks.some(c => c.status === 'FAIL');
        const verified = report.build?.complete === true && report.checks.every(c => c.status === 'PASS');
        report.status = failed ? 'FAIL' : verified ? 'PASS' : 'UNVERIFIED';
        report.finishedAt = new Date().toISOString();
        const complete = path.join(out, '.report-complete.json');
        fs.writeFileSync(complete, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
        fs.renameSync(complete, reportFile);
    }
    console.log(report.status, path.join(out, 'report.json'));
    if (report.status !== 'PASS') {
        for (const error of report.errors) console.error(error.kind + ':', error.message);
        for (const check of report.checks.filter(c => c.reason)) console.error(check.id + ':', check.reason);
        process.exitCode = 1;
    }
}

if (process.argv.length === 3 && process.argv[2] === '--help') {
    console.log(usage);
} else {
    (async () => {
        const { file, out } = argumentsOf(process.argv.slice(2));
        await run(file, out);
    })().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
