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

function runCase(expected, { init = '', read = '', repeat = false, profilerHud } = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cocos-browser-controls-'));
    try {
        const scene = path.join(root, 'scene.html');
        fs.writeFileSync(scene, `<canvas id="GameCanvas" tabindex="0"></canvas><script>
            let state = false, timer;
            const door = { get open() { ${read} return state; } };
            window.cc = { director: { getScene: () => ({ name: 'Main', getChildByName: () => door }) } };
            ${init}
        </script>`);

        const step = { requirement: '打开门', inputs: [{ key: 'Space' }], observe: { node: 'Door', field: 'open' },
            before: false, after: true, timeoutMs: 2400 };
        const steps = [step];
        if (repeat) steps.push({ ...step, requirement: '再关闭', before: true, after: false });
        const plan = path.join(root, 'plan.json');
        fs.writeFileSync(plan, JSON.stringify({ scene: 'assets/Main.scene', intent: '打开门再关闭', steps, profilerHud }));

        const job = spawnSync(process.execPath, [runner, plan, pathToFileURL(scene).href, root, playwright, chrome],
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

describe('real Chromium browser controls', { skip: !playwright && 'Set PLAYWRIGHT_MODULE to run the browser checks' }, () => {
    test('rejects a state change that also occurs without player input', () => {
        const result = runCase('UNVERIFIED', { read: 'if (!timer) timer = setTimeout(() => state = true, 1000);' });
        assert.match(result.diagnostic, /No-input control/);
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
