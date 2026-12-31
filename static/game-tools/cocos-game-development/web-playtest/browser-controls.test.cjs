'use strict';

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { describe, test } = require('node:test');
const { pathToFileURL } = require('node:url');

const playwright = process.env.PLAYWRIGHT_MODULE;
const chrome = process.env.CHROME_PATH ?? '';
const runner = path.join(__dirname, 'replay.cjs');
const exitCodes = { PASS: 0, FAIL: 1, UNVERIFIED: 2 };
const launchUuid = '065f4533-c740-409c-8386-c236ee1338f4';
const otherUuid = '739f7b3b-b018-4a60-a820-f22781d185fe';

function runCase(expected, { init = '', read = '', repeat = false, profilerHud, meshEffect, quality, inputs = [{ key: 'Space' }], timeoutMs = 2400,
    planSteps, scenePath = 'assets/chapter-one/Main.scene' } = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cocos-browser-controls-'));
    try {
        const scene = path.join(root, 'scene.html');
        fs.writeFileSync(scene, `<canvas id="GameCanvas" tabindex="0"></canvas><script>
            let state = false, timer;
            const door = { name: 'Door', get open() { ${read} return state; } };
            const currentScene = { name: 'Main', uuid: '${launchUuid}', children: [door] };
            window.cc = { director: { getScene: () => currentScene } };
            document.querySelector('canvas').getContext('2d').fillRect(50, 50, 30, 30);
            ${init}
        </script>`);

        const step = { requirement: '打开门', inputs, observe: { node: 'Door', field: 'open' },
            before: false, after: true, timeoutMs };
        const steps = [step];
        if (repeat) steps.push({ ...step, requirement: '再关闭', before: true, after: false });
        const plan = path.join(root, 'plan.json');
        const selected = planSteps || steps;
        fs.writeFileSync(plan, JSON.stringify({ scene: scenePath, intent: selected.map(s => s.requirement).join('，'),
            steps: selected, profilerHud, meshEffect, quality }));

        const job = spawnSync(process.execPath, [runner, plan, pathToFileURL(scene).href, root, playwright, chrome, 'expected', launchUuid],
            { encoding: 'utf8', timeout: 45000, windowsHide: true });
        assert.ifError(job.error);
        const report = path.join(root, 'browser.json');
        assert(fs.existsSync(report), job.stderr || job.stdout || `Browser replay exited with ${job.status} without a report`);
        const result = JSON.parse(fs.readFileSync(report, 'utf8'));
        assert.equal(result.status, expected, result.diagnostic);
        assert.equal(job.status, exitCodes[expected], job.stderr || result.diagnostic);
        return result;
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

test('reports the minimum observation and input time when validating a plan', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cocos-replay-budget-'));
    try {
        const plan = path.join(root, 'plan.json');
        const step = { requirement: '打开门', inputs: [{ click: [0.2, 0.3] }, { key: 'Space' }, { key: 'KeyG', holdMs: 300 }],
            observe: { node: 'Door', field: 'open' }, before: false, after: true };
        const steps = [step, { ...step, timeoutMs: 15000 }];
        const minimum = (profilerHud, quality) => {
            fs.writeFileSync(plan, JSON.stringify({ scene: 'assets/Main.scene', intent: '打开门', steps, profilerHud, quality }));
            const result = spawnSync(process.execPath, [runner, plan], { encoding: 'utf8' });
            assert.equal(result.status, 0, result.stderr);
            return Number(result.stdout);
        };
        const base = minimum();
        assert.equal(base, 2500 + 15000 + (300 + 60) * 2);
        assert.equal(minimum({ afterStep: 2, targets: [{ name: 'Title', rect: [0, 0, 0.2, 0.3] }] }), base);
        assert.equal(minimum(undefined, { performance: { maxP95Ms: 40 } }), base + 15000);
        const slow = { samples: 180, maxP95Ms: 135 };
        const { samplingWindow } = require('../scripts/playtest-quality.cjs');
        assert.equal(minimum(undefined, { performance: slow }), base + samplingWindow(slow).timeoutMs);
        steps.push(step, step);
        assert.equal(minimum(), 4 * 2500 + 15000 + (300 + 60) * 5);
        const validate = (sequence = [step], options = {}) => {
            fs.writeFileSync(plan, JSON.stringify({ scene: 'assets/Main.scene', intent: '打开门', steps: sequence, ...options }));
            return spawnSync(process.execPath, [runner, plan], { encoding: 'utf8' });
        };
        assert.equal(validate([step], { scene: 'assets/Main.tscene', extraScenes: ['assets/maps/B.tscene'] }).status, 0);
        assert.match(validate([step], { scene: 'assets/Main.tprefab' }).stderr, /scene must be/);
        assert.match(validate([step], { extraScenes: ['assets/../B.tscene'] }).stderr, /Invalid extraScenes/);
        step.unchanged = true;
        assert.match(validate().stderr, /before only/);
        delete step.after;
        assert.match(validate().stderr, /earlier transition/);
        const pixel = { ...step, observe: { pixel: [0.5, 0.5] }, before: [255, 0, 0] };
        const first = { ...pixel, unchanged: undefined, before: [0, 0, 0], after: pixel.before };
        assert.equal(validate([first, pixel]).status, 0);
        assert.match(validate([first, { ...pixel, observe: { ...pixel.observe, tolerance: 64 } }]).stderr, /earlier transition/);
        assert.match(validate([first, { ...pixel, inputs: [{ key: 'KeyJ' }] }]).stderr, /earlier transition/);
        delete step.unchanged;
        step.after = true;
        step.inputs = [{ key: 'Space', click: [0.2, 0.3] }];
        fs.writeFileSync(plan, JSON.stringify({ scene: 'assets/Main.scene', intent: '打开门', steps }));
        const mixed = spawnSync(process.execPath, [runner, plan], { encoding: 'utf8' });
        assert.equal(mixed.status, 2);
        assert.match(mixed.stderr, /exactly one key or click/);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('quality rejects empty, misspelled or vacuous checks', () => {
    const { validate } = require('../scripts/playtest-quality.cjs');
    const target = { region: [0.1, 0, 0.9, 1], color: [0, 100, 255], minRatio: 0.2 };
    validate(undefined);
    validate({ visual: [target], performance: { maxP95Ms: 40 } });
    for (const spec of [null, {}, { visual: [] }, { visuals: [target] }, { performance: null },
        { performance: { samples: 19, maxP95Ms: 40 } }, { performance: { maxP95Ms: 0 } },
        { performance: { maxP95Ms: 40, minFPS: 60 } }]) assert.throws(() => validate(spec), /quality/);
    for (const patch of [{ region: [0.3, 0, 0.8, 1] }, { region: [0, 0, 1, 0] }, { color: [0, 0, 300] },
        { minRatio: 0 }, { tolerance: 255 }]) assert.throws(() => validate({ visual: [{ ...target, ...patch }] }), /quality/);
});

test('quality evidence must match the plan and recomputed observations', () => {
    const { validateEvidence } = require('../scripts/playtest-quality.cjs');
    const visual = [{ region: [0, 0, 1, 1], color: [15, 20, 200], minRatio: 0.4 }];
    const spec = { performance: { maxP95Ms: 20 }, visual };
    const evidence = { status: 'PASS', screenshot: 'game-only.png',
        visual: [{ ...visual[0], status: 'PASS', tolerance: 12, matched: 5, pixels: 10, ratio: 0.5 }],
        performance: { status: 'PASS', maxP95Ms: 20, samples: 60, p95Ms: 16, intervalsMs: Array(60).fill(16) } };
    assert.equal(validateEvidence(), true);
    assert.equal(validateEvidence(spec, evidence), true);
    assert.throws(() => validateEvidence(spec), /quality/);
    assert.throws(() => validateEvidence({ visual }, evidence), /quality/);
    for (const patch of [{ matched: 0 }, { ratio: 1 }, { pixels: 0 }, { tolerance: 30 }, { color: [0, 0, 0] },
        { region: [0, 0, 0.5, 1] }, { minRatio: 0.3 }, { status: 'UNVERIFIED' }, { matched: 2, ratio: 0.2 }]) {
        assert.throws(() => validateEvidence(spec, { ...evidence, visual: [{ ...evidence.visual[0], ...patch }] }), /quality/);
    }
    for (const patch of [{ maxP95Ms: 25 }, { samples: 20 }, { intervalsMs: [] }, { p95Ms: 10 },
        { intervalsMs: Array(60).fill(25), p95Ms: 25 }]) {
        assert.throws(() => validateEvidence(spec, { ...evidence, performance: { ...evidence.performance, ...patch } }), /quality/);
    }
});

test('frame sampling reserves enough time for low frame rates and keeps timers in range', async () => {
    const { inspect } = require('./quality.cjs');
    const { samplingWindow } = require('../scripts/playtest-quality.cjs');
    const slow = { samples: 180, maxP95Ms: 135 };
    const { timeoutMs } = samplingWindow(slow);
    assert(timeoutMs > (slow.samples + 1) * slow.maxP95Ms);
    assert(timeoutMs > samplingWindow({ ...slow, samples: 20 }).timeoutMs);
    assert(timeoutMs > samplingWindow({ ...slow, maxP95Ms: 40 }).timeoutMs);
    assert.deepEqual(samplingWindow({ maxP95Ms: 400 }), samplingWindow({ samples: 60, maxP95Ms: 400 }));
    const extreme = samplingWindow({ ...slow, maxP95Ms: Number.MAX_VALUE });
    assert(Number.isSafeInteger(extreme.timeoutMs) && extreme.timeoutMs >= timeoutMs && extreme.timeoutMs <= 0x7fffffff);

    let received;
    const result = await inspect({ performance: slow }, {
        evaluate: async (_, options) => {
            received = options;
            return Array(options.samples).fill(100);
        },
    });
    assert.deepEqual(received, { samples: 180, timeoutMs });
    assert.equal(result.status, 'PASS');
    assert.equal(result.performance.p95Ms, 100);
});

test('quality uses nearest-rank P95 and distinguishes missing measurements from failed budgets', async () => {
    const { inspect } = require('./quality.cjs');
    const measure = (intervals, maxP95Ms = 30) => inspect({ performance: { samples: 20, maxP95Ms } }, {
        evaluate: async () => intervals,
    });
    const data = [80, 30, ...Array(18).fill(16)];
    const result = await measure(data);
    assert.equal(result.status, 'PASS');
    assert.equal(result.performance.p95Ms, 30);
    assert.equal(result.performance.intervalsMs[0], 80);
    assert.equal((await measure(data, 29)).status, 'FAIL');
    assert.equal((await measure(data.slice(1))).status, 'UNVERIFIED');
    assert.equal((await measure(Array(20).fill(0))).status, 'UNVERIFIED');
});

describe('real Chromium browser controls', { skip: !playwright && 'Set PLAYWRIGHT_MODULE to run the browser checks' }, () => {
    test('Goal verify and status agree across terminals using the installed project host', async t => {
        const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cocos-goal-host-')));
        t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
        const root = path.join(dir, 'game');
        const sdk = path.join(dir, 'sdk');
        const put = (name, data) => {
            const file = path.join(dir, name);
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
        };
        put('sdk/packages/engine/package.json', { version: '4.0.0' });
        const page = `<canvas id="GameCanvas" tabindex="0"></canvas><script>
            const door = { name: 'Door', open: false };
            window.cc = { director: { getScene: () => ({ name: 'Main', uuid: '${launchUuid}', children: [door] }) } };
            document.querySelector('canvas').getContext('2d').fillRect(50, 50, 30, 30);
            onkeydown = () => { door.open = true; };
        </script>`;
        put('sdk/dist/cli.js', `const fs = require('node:fs'), path = require('node:path');
            const config = JSON.parse(fs.readFileSync(process.argv[process.argv.indexOf('--build-config') + 1]));
            const out = path.join(config.buildPath, config.outputName);
            fs.mkdirSync(out, { recursive: true });
            fs.writeFileSync(path.join(out, 'index.html'), ${JSON.stringify(page)});
            console.log(process.env.TERM_PROGRAM);`);
        put('game/package.json', { creator: { version: '4.0.0' } });
        put('game/assets/Main.scene', []);
        put('game/assets/Main.scene.meta', { uuid: launchUuid });
        put('game/settings/game-agent-playtest.json', { scene: 'assets/Main.scene', intent: 'open', steps: [{
            requirement: 'open', inputs: [{ key: 'Space' }], observe: { node: 'Door', field: 'open' },
            before: false, after: true, timeoutMs: 500,
        }] });
        const env = { ...process.env, HOME: dir, USERPROFILE: dir, LOCALAPPDATA: dir, XDG_CONFIG_HOME: dir,
            COCOS_AGENT_SDK: sdk, COCOS_ENGINE_ROOT: '', COCOS_AGENT_NODE: process.execPath,
            CHROME_BIN: chrome || process.env.CHROME_BIN || '', TERM_PROGRAM: 'vscode' };
        const hostEnv = { ...env, TERM_PROGRAM: 'Apple_Terminal' };
        function goal(action, selected = env, expected = 0) {
            const result = spawnSync(process.execPath, [require.resolve('../scripts/game-goal.cjs'), action, '--full'],
                { cwd: root, env: selected, encoding: 'utf8', timeout: 45000 });
            assert.equal(result.status, expected, result.stderr + result.stdout);
            return JSON.parse(result.stdout);
        }
        require('./install.cjs').installClient(root);
        assert.equal(goal('set').status, 'ACTIVE');
        const client = path.join(root, require('../hooks/pink-project-preview.cjs').MANAGED_CLIENT);
        const host = spawn(process.execPath, [client, '--serve'], { cwd: root, env: hostEnv, stdio: ['ignore', 'pipe', 'inherit'] });
        const closed = once(host, 'close');
        try {
            assert.match(String((await Promise.race([once(host.stdout, 'data'), closed]))[0]), /试玩宿主已就绪/);
            const first = goal('verify');
            assert.equal(first.status, 'PASS');
            assert.equal(first.transport, undefined);
            assert.equal(fs.readFileSync(path.join(root, first.build_evidence), 'utf8').trim(), env.TERM_PROGRAM);
            assert.equal(goal('status').status, 'PASS');
            assert.equal(goal('status', { ...env, GAME_VARIANT: 'other' }, 2).status, 'UNVERIFIED');
            const hosted = goal('verify', hostEnv);
            assert.equal(hosted.transport, 'project-host');
            assert.equal(fs.readFileSync(path.join(root, hosted.build_evidence), 'utf8').trim(), hostEnv.TERM_PROGRAM);
            assert.equal(hosted.status, 'PASS');
            assert.equal(goal('status', hostEnv).status, 'PASS');
        } finally { host.kill('SIGTERM'); await closed; }
    });

    test('a different launch scene with the same name and working input cannot pass', () => {
        const result = runCase('FAIL', { timeoutMs: 350, init: `
            currentScene.uuid = '${otherUuid}';
            onkeydown = () => { state = true; };` });
        assert.match(result.diagnostic, new RegExp(launchUuid));
        assert.match(result.diagnostic, new RegExp(otherUuid));
        assert.equal(result.launchScenes[0].uuid, otherUuid);
        assert.equal(result.steps.length, 0);
    });

    test('missing launch UUID is unverified and a subsequent scene transition is allowed', () => {
        const missing = runCase('UNVERIFIED', { init: 'delete currentScene.uuid; onkeydown = () => { state = true; };', timeoutMs: 350 });
        assert.match(missing.diagnostic, /UUID/);
        const result = runCase('PASS', { timeoutMs: 350, init: `
            onkeydown = () => { currentScene.uuid = '${otherUuid}'; state = true; };` });
        assert.deepEqual(result.launchScenes, Array(2).fill({ name: 'Main', uuid: launchUuid }));
    });

    test('a point on a pixel boundary samples the same pixel as a one-pixel region', () => {
        const point = [0.29, 0.57], red = [255, 0, 0];
        const planSteps = [{ requirement: 'light', inputs: [{ key: 'Space' }], timeoutMs: 900,
            observe: { pixel: point, tolerance: 0 }, before: [0, 0, 0], after: red }];
        const quality = { visual: [{ region: [...point, 0.01, 0.01], color: red, tolerance: 0, minRatio: 1 }] };
        const result = runCase('PASS', { planSteps, quality, init: `
            const canvas = document.querySelector('canvas');
            canvas.width = canvas.height = 100;
            const ctx = canvas.getContext('2d');
            ctx.fillStyle = 'white'; ctx.fillRect(0, 0, 100, 100);
            ctx.fillStyle = 'black'; ctx.fillRect(20, 40, 30, 30);
            onkeydown = () => { ctx.fillStyle = 'red'; ctx.fillRect(29, 57, 1, 1); };` });
        assert.deepEqual(result.steps[0].after, red);
        assert.equal(result.quality.visual[0].pixels, 1);
    });

    test('visual and HUD regions exclude adjacent pixels but include genuine fractional edges', () => {
        // (0.1 + 0.2) * 100 lands just above 30, and 0.57 * 100 just below 57.
        const regions = [[0.1, 0.1, 0.2, 0.2], [0.57, 0.57, 0.2, 0.2], [0.099, 0.099, 0.202, 0.202]];
        const visual = regions.flatMap(region => [
            { region, color: [255, 0, 0], tolerance: 0, minRatio: 0.01 },
            { region, color: [255, 255, 255], tolerance: 0, minRatio: 1 },
        ]);
        const targets = regions.map((rect, i) => ({ name: 'area' + i, rect, allowOverlap: true }));
        const result = runCase('FAIL', { quality: { visual }, profilerHud: { afterStep: 0, targets }, timeoutMs: 350, init: `
            const canvas = document.querySelector('canvas');
            canvas.width = canvas.height = 100;
            const ctx = canvas.getContext('2d');
            let shown = true, paused = false;
            function draw() {
                ctx.fillStyle = shown ? 'blue' : 'red'; ctx.fillRect(0, 0, 100, 100);
                ctx.fillStyle = 'white'; ctx.fillRect(10, 10, 20, 20); ctx.fillRect(57, 57, 20, 20);
            }
            cc.profiler = { isShowingStats: () => shown,
                hideStats: () => { shown = false; draw(); }, showStats: () => { shown = true; draw(); } };
            cc.director.pause = () => { paused = true; }; cc.director.isPaused = () => paused;
            onkeydown = () => { state = true; };
            draw();` });
        // [9.9, 30.1) covers 22 pixels on each axis, including the 84-pixel outer ring.
        assert.deepEqual(result.quality.visual.map(t => [t.status, t.matched, t.pixels]), [
            ['FAIL', 0, 400], ['PASS', 400, 400], ['FAIL', 0, 400], ['PASS', 400, 400],
            ['PASS', 84, 484], ['FAIL', 400, 484],
        ]);
        assert.deepEqual(result.profilerHud.targets.map(t => [t.result, t.affected, t.pixels]), [
            ['clear', 0, 400], ['clear', 0, 400], ['overlap', 84, 484],
        ]);
    });

    test('quality checks the saved final screenshot and advancing frames', () => {
        const quality = {
            performance: { samples: 20, maxP95Ms: 1000 },
            visual: [{ region: [0.2, 0.4, 0.04, 0.08], color: [10, 175, 20], tolerance: 5, minRatio: 1 }],
        };
        const init = `
            let frames = 0;
            cc.director.getTotalFrames = () => frames;
            requestAnimationFrame(function tick() { frames++; requestAnimationFrame(tick); });
            onkeydown = () => {
                const ctx = document.querySelector('canvas').getContext('2d');
                ctx.fillStyle = 'rgb(10,180,20)';
                ctx.fillRect(50,50,30,30);
                state = true;
            };`;
        const result = runCase('PASS', { quality, init, timeoutMs: 300 });
        assert.equal(result.quality.screenshot, 'game-only.png');
        assert.equal(result.quality.visual[0].ratio, 1);
        assert.equal(result.quality.performance.intervalsMs.length, 20);
        assert(result.quality.performance.p95Ms > 0);
        quality.visual[0].tolerance = 4;
        const mismatch = runCase('FAIL', { quality: { visual: quality.visual }, init, timeoutMs: 300 });
        assert.equal(mismatch.quality.visual[0].ratio, 0);
        assert.match(mismatch.diagnostic, /quality.visual/);
        const missing = runCase('UNVERIFIED', { quality: { performance: quality.performance },
            init: 'onkeydown = () => { state = true; };', timeoutMs: 300 });
        assert.equal(missing.quality.performance.status, 'UNVERIFIED');
        assert.match(missing.diagnostic, /getTotalFrames/);
    });

    test('matches a text scene path against the runtime scene name', () => {
        const scenePath = 'assets/maps/Main.tscene';
        const result = runCase('PASS', { scenePath, timeoutMs: 500, init: 'onkeydown = () => { state = true; };' });
        assert.equal(result.scene, scenePath);
        assert.deepEqual(result.launchScenes, Array(2).fill({ name: 'Main', uuid: launchUuid }));
        const wrong = runCase('FAIL', { scenePath: 'assets/maps/Main.Tscene', timeoutMs: 350,
            init: `currentScene.uuid = '${otherUuid}'; onkeydown = () => { state = true; };` });
        assert.match(wrong.diagnostic, /Expected launch scene assets\/maps\/Main\.Tscene/);
        assert.equal(wrong.steps.length, 0);
    });

    test('a text scene cannot pass by observing the first of two identically named nodes', () => {
        const result = runCase('UNVERIFIED', { scenePath: 'assets/maps/Main.tscene', timeoutMs: 350,
            init: "currentScene.children.push({ name: 'Door', open: false }); onkeydown = () => { state = true; };" });
        assert.match(result.diagnostic, /Door.*同名/);
        assert.deepEqual(result.steps[0].inputs, []);
    });

    for (const [mode, hide] of [
        ['transparent', "canvas.style.opacity = '0'"],
        ['transparent ancestor', "canvas.parentElement.style.opacity = '0'"],
        ['empty', "canvas.getContext('2d').clearRect(0,0,300,150)"],
        ['covered', `const overlay = document.createElement('div');
            overlay.style.cssText = 'position:fixed;inset:0;pointer-events:none;background:linear-gradient(to right,blue,red)';
            document.body.append(overlay)`],
    ]) {
        test(`ignores a colorful backdrop when the game canvas is ${mode}`, () => {
            const result = runCase('UNVERIFIED', {timeoutMs: 300, init: `
                const canvas = document.querySelector('canvas');
                const wrapper = document.createElement('div');
                canvas.before(wrapper);
                wrapper.append(canvas);
                document.body.style.background = 'linear-gradient(to right,blue,red)';
                ${hide};
                onkeydown = () => { state = true; };`});
            assert.equal(result.steps[0].after, true);
            assert.equal(result.visual.visible, false);
            const final = result.visual.frames.at(-1);
            assert(final.colors > 1);
            assert.equal(final.visibleSamples, 0);
        });
    }

    test('a solid bitmap cannot borrow colors from CSS letterboxing', () => {
        const result = runCase('UNVERIFIED', { timeoutMs: 350, init: `
            const canvas = document.querySelector('canvas');
            canvas.style.cssText = 'width:300px;height:240px;object-fit:contain;background:linear-gradient(to right,red,blue)';
            canvas.getContext('2d').fillRect(0,0,300,150);
            onkeydown = () => { state = true; };` });
        const final = result.visual.frames.at(-1);
        assert(final.colors > 1 && final.visibleSamples > 0);
        assert.equal(final.gameColors, 1);
        assert.equal(final.contentFraction, 0);
    });

    test('a stylesheet !important position is restored before input on a sparse canvas', () => {
        const result = runCase('PASS', { timeoutMs: 350, init: `
            const canvas = document.querySelector('canvas');
            const sheet = document.createElement('style');
            sheet.textContent = '#GameCanvas { object-position:30% 20% !important; transition:object-position 1s; }';
            document.head.append(sheet);
            onkeydown = () => {
                state = !canvas.hasAttribute('style') && getComputedStyle(canvas).objectPosition === '30% 20%';
            };` });
        assert.equal(result.visual.frames.at(-1).gameColors, 2);
    });

    test('checks the displayed WebGL image and restores the canvas before input', () => {
        const result = runCase('PASS', {timeoutMs: 450, init: `
            const previous = document.querySelector('canvas');
            const canvas = previous.cloneNode();
            previous.replaceWith(canvas);
            canvas.style.setProperty('object-position','30% 20%','important');
            const gl = canvas.getContext('webgl', {preserveDrawingBuffer: false});
            gl.clearColor(0,0,0,1);
            gl.clear(gl.COLOR_BUFFER_BIT);
            gl.enable(gl.SCISSOR_TEST);
            gl.scissor(30, 30, 120, 80);
            gl.clearColor(1,0,0,1);
            gl.clear(gl.COLOR_BUFFER_BIT);
            onkeydown = () => { state = getComputedStyle(canvas).objectPosition === '30% 20%'
                && canvas.style.getPropertyPriority('object-position') === 'important'; };`});
        assert(result.visual.frames.every(frame => frame.visibleSamples > 0));
    });

    test('a valid opening frame cannot certify gameplay that clears the canvas', () => {
        const result = runCase('UNVERIFIED', { timeoutMs: 350, init: `
            onkeydown = () => { state = true; setTimeout(() => document.querySelector('canvas')
                .getContext('2d').clearRect(0,0,300,150), 160); };` });
        assert.equal(result.visual.visible, false);
        assert.equal(result.visual.frames.at(-1).colors, 1);
    });

    test('a prior timer reaches the player and idle pages together', () => {
        const result = runCase('UNVERIFIED', { init: `
            door.shot = false;
            onkeydown = e => {
                if (e.code === 'KeyD') { state = true; setTimeout(() => door.shot = true, 1180); }
            };`, planSteps: [
            {requirement:'move', inputs:[{key:'KeyD'}], observe:{node:'Door',field:'open'}, before:false, after:true, timeoutMs:800},
            {requirement:'fire', inputs:[{key:'KeyJ'}], observe:{node:'Door',field:'shot'}, before:false, after:true, timeoutMs:700},
        ]});
        assert.equal(result.steps[1].controlAfter, true);
        assert.match(result.diagnostic, /No-input control/);
    });

    test('three clicks, an ignored fourth click and restart, including a transient failure', () => {
        const click = {inputs:[{click:[0.5,0.5]}],observe:{node:'Door', field:'count'},timeoutMs:350};
        const planSteps = [0,1,2].map(n => ({...click,requirement:'score '+(n+1),before:n,after:n+1}));
        planSteps.push({...click,requirement:'stay won',before:3,unchanged:true},
            {...click,requirement:'restart',inputs:[{key:'KeyR'}],before:3,after:0},
            {...click,requirement:'score again',before:0,after:1});
        const init = `
            door.count = 0;
            onkeydown = e => { if (e.code === 'KeyR') door.count = 0; };
            document.querySelector('canvas').onclick = () => { if (door.count < 3) door.count++; };`;
        const good = runCase('PASS', {init,planSteps});
        assert.deepEqual(good.launchScenes, Array(8).fill({ name: 'Main', uuid: launchUuid }));
        assert.equal(good.steps[3].after, 3);
        assert(good.steps[3].samples > 2);
        assert.equal(good.steps[4].after, 0);
        assert.equal(good.steps[5].after, 1);
        const bad = runCase('FAIL', {planSteps,init:init.replace('door.count++;', 'door.count++; else { door.count++; setTimeout(() => door.count--, 150); }')});
        assert.match(bad.diagnostic, /State changed/);
        assert.equal(bad.steps[3].after, 4);
    });

    test('records separate key and pointer actions only after performing them', () => {
        const inputs = [{key: 'Space', holdMs: 40}, {click: [0.3, 0.5]}];
        const result = runCase('PASS', {inputs, timeoutMs: 350, init: `
            let pressed = false;
            onkeydown = () => { pressed = true; };
            document.querySelector('canvas').onclick = () => { state = pressed; };`});
        assert.deepEqual(result.steps[0].inputs, inputs);
        assert.equal(result.localResourcesOnly, true);
    });

    test('withholds visual acceptance for blank and profiler-only games even when inputs work', () => {
        const init = `
            const ctx = document.querySelector('canvas').getContext('2d');
            ctx.fillRect(0,0,300,150);
            onkeydown = () => { state = true; };`;
        const blank = runCase('UNVERIFIED', { init, timeoutMs: 300 });
        assert.equal(blank.steps[0].after, true);
        assert.equal(blank.visual.visible, false);
        const stats = runCase('UNVERIFIED', {timeoutMs: 300, init: init + `
            let shown = true;
            cc.profiler = {isShowingStats: () => shown,
                hideStats() { shown = false; ctx.fillRect(0,0,300,150); },
                showStats() { shown = true; ctx.clearRect(10,10,40,40); }};
            cc.profiler.showStats();`});
        assert.equal(stats.visual.visible, false);
        assert(stats.screenshots.includes('game-only.png'));
    });

    test('a bound effect must contribute visible pixels on the replayed control', () => {
        const meshEffect = {asset:'assets/light.effect', nodes:['Door'], afterStep:0};
        const init = `
            const ctx = document.querySelector('canvas').getContext('2d');
            let paused = false, enabled = true;
            cc.director.isPaused = () => paused;
            cc.director.pause = () => { paused = true; };
            cc.director.resume = () => { paused = false; };
            const renderer = {get enabledInHierarchy() { return enabled; },
                set enabled(value) { enabled = value; draw(); },
                getRenderMaterial: () => ({effectAsset:{uuid:'expected'},passes:[{}]})};
            door.activeInHierarchy = true;
            door.getComponent = () => renderer;
            onkeydown = () => { state = enabled && !paused; };
            function draw() { ctx[enabled ? 'fillRect' : 'clearRect'](20,20,20,20); }
            draw();`;
        const good = runCase('PASS', {meshEffect, init, timeoutMs: 300});
        assert.equal(good.meshEffect.targets[0].visiblePixels, 400);
        const hidden = runCase('UNVERIFIED', {meshEffect, init:init.replace('enabled = value; draw();', 'enabled = value;')});
        assert.equal(hidden.meshEffect.bound, true);
        assert.equal(hidden.meshEffect.targets[0].visiblePixels, 0);
    });

    test('rejects a state change that also occurs without player input', () => {
        const result = runCase('UNVERIFIED', { read: 'if (!timer) timer = setTimeout(() => state = true, 1000);' });
        assert.match(result.diagnostic, /No-input control/);
    });

    test('keeps watching the control for the full response window after the final input', () => {
        const result = runCase('UNVERIFIED', {
            // The player opens the door on release, the idle page opens later within the allowed response time.
            init: 'onkeyup = () => { state = true; };',
            read: 'if (!timer) timer = setTimeout(() => state = true, 1800);',
            inputs: [{ key: 'Space', holdMs: 900 }], timeoutMs: 1400,
        });
        assert.match(result.diagnostic, /No-input control/);
        assert.equal(result.steps[0].controlAfter, true);
    });

    test('clicks the game canvas before considering other visible canvases', () => {
        const inputs = [{ click: [0.5, 0.5] }];
        const init = `
            const game = document.querySelector('#GameCanvas');
            game.onclick = () => { state = true; };
            const statusCanvas = document.createElement('canvas');
            game.before(statusCanvas);
        `;
        runCase('PASS', { inputs, timeoutMs: 500, init });
        runCase('PASS', { inputs, timeoutMs: 500, init: init + "game.removeAttribute('id'); statusCanvas.hidden = true;" });
    });

    test('verifies two real inputs and replays the prior step on the control', () => {
        const result = runCase('PASS', { repeat: true, init: "onkeydown = event => { if (event.code === 'Space') state = !state; };" });
        assert.deepEqual(result.steps.map(step => step.controlAfter), [false, true]);
    });

    test('measures profiler overlap on an isolated copy and detects hidden stats', () => {
        const init = `
            const ctx = document.querySelector('canvas').getContext('2d');
            let shown = true, paused = false;
            function draw() {
                ctx.fillStyle = '#101010'; ctx.fillRect(0, 0, 300, 150);
                ctx.fillStyle = 'green'; ctx.fillRect(150, 100, 25, 30);
                if (shown) { ctx.fillStyle = '#808080'; ctx.fillRect(10, 10, 75, 35); }
            }
            cc.profiler = { isShowingStats: () => shown,
                hideStats: () => { shown = false; draw(); }, showStats: () => { shown = true; draw(); } };
            cc.director.pause = () => { paused = true; }; cc.director.isPaused = () => paused;
            onkeydown = event => { if (event.code === 'Space' && shown && !paused) state = !state; };
            draw();`;
        const profilerHud = { afterStep: 0, targets: [
            { name: 'recipe', rect: [0.05, 0.1, 0.1, 0.1] }, { name: 'score', rect: [0.6, 0.6, 0.1, 0.1] },
        ] };
        const failure = runCase('FAIL', { init, profilerHud });
        assert.deepEqual(failure.profilerHud.targets.map(target => target.result), ['overlap', 'clear']);
        assert(failure.screenshots.includes('hud-player.png'));

        profilerHud.targets[0].allowOverlap = true;
        const allowed = runCase('PASS', { init, profilerHud });
        assert.equal(allowed.steps[0].after, true);

        const disabled = runCase('PASS', { profilerHud, init: init.replace('let shown = true', 'let shown = false').replace(' && shown && !paused', '') });
        assert.equal(disabled.profilerHud.statsShown, false);
        assert(!disabled.screenshots.includes('hud-reference-off.png'));
    });

    test('fails a game without the requested input handler', () => {
        runCase('FAIL');
    });
});
