'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { describe, test } = require('node:test');
const { pathToFileURL } = require('node:url');

const playwright = process.env.PLAYWRIGHT_MODULE;
const chrome = process.env.CHROME_PATH ?? '';
const runner = path.join(__dirname, 'replay.cjs');
const exitCodes = { PASS: 0, FAIL: 1, UNVERIFIED: 2 };

function runCase(expected, { init = '', read = '', repeat = false, profilerHud, meshEffect, inputs = [{ key: 'Space' }], timeoutMs = 2400,
    planSteps, scenePath = 'assets/Main.scene' } = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cocos-browser-controls-'));
    try {
        const scene = path.join(root, 'scene.html');
        fs.writeFileSync(scene, `<canvas id="GameCanvas" tabindex="0"></canvas><script>
            let state = false, timer;
            const door = { get open() { ${read} return state; } };
            window.cc = { director: { getScene: () => ({ name: 'Main', getChildByName: () => door }) } };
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
            steps: selected, profilerHud, meshEffect }));

        const job = spawnSync(process.execPath, [runner, plan, pathToFileURL(scene).href, root, playwright, chrome, 'expected'],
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
        const minimum = profilerHud => {
            fs.writeFileSync(plan, JSON.stringify({ scene: 'assets/Main.scene', intent: '打开门', steps, profilerHud }));
            const result = spawnSync(process.execPath, [runner, plan], { encoding: 'utf8' });
            assert.equal(result.status, 0, result.stderr);
            return Number(result.stdout);
        };
        assert.equal(minimum(), 2500 + 15000 + (300 + 60) * 2);
        assert.equal(minimum({ afterStep: 2, targets: [{ name: 'Title', rect: [0, 0, 0.2, 0.3] }] }), 2500 + 15000 + (300 + 60) * 2);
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

describe('real Chromium browser controls', { skip: !playwright && 'Set PLAYWRIGHT_MODULE to run the browser checks' }, () => {
    test('matches a text scene path against the runtime scene name', () => {
        const scenePath = 'assets/maps/Main.tscene';
        const result = runCase('PASS', { scenePath, timeoutMs: 500, init: 'onkeydown = () => { state = true; };' });
        assert.equal(result.scene, scenePath);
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
