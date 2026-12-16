'use strict';

const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { promisify } = require('node:util');
const { serveFiles } = require('../static/game-tools/cocos-game-development/scripts/serve-web.cjs');

const run = promisify(execFile);
const gate = require.resolve('../static/game-tools/cocos-game-development/scripts/playtest-gate.cjs');
const browser = { skip: !process.env.PLAYWRIGHT_MODULE && 'Set PLAYWRIGHT_MODULE to run the browser checks' };

async function fixture(t, intercept) {
    const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'cocos-gate-browser-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(join(root, 'assets'));
    fs.writeFileSync(join(root, 'package.json'), '{}');
    async function serve(name) {
        const folder = join(root, name);
        fs.mkdirSync(folder);
        const server = serveFiles(folder);
        if (intercept && name === 'web') {
            const [file] = server.listeners('request');
            server.removeListener('request', file);
            server.on('request', (req, res) => {
                if (!intercept(req, res)) file(req, res);
            });
        }
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        t.after(() => { server.closeAllConnections(); server.close(); });
        return 'http://127.0.0.1:' + server.address().port + '/';
    }
    const url = await serve('web');
    const config = { url, probe: { hook: 'sample' }, idleMs: 60, startDelayMs: 0,
        move: { holdMs: 70, settleMs: 150 }, jump: { holdMs: 70, settleMs: 400 }, fire: { holdMs: 80 } };
    async function invoke(action) {
        const env = { ...process.env, CHROME_BIN: process.env.CHROME_PATH || process.env.CHROME_BIN || '' };
        try {
            return await run(process.execPath, [gate, action, '--config', 'plan.json'], { cwd: root, env, timeout: 35000 });
        } catch (error) {
            if (error.code !== 1) throw error;
            return error;
        }
    }
    return {
        serve, config, invoke, web: join(root, 'web'),
        async replay(script, origin = url) {
            fs.writeFileSync(join(root, 'plan.json'), JSON.stringify(config));
            fs.writeFileSync(join(root, 'web/index.html'), `<canvas id="GameCanvas" tabindex="0"></canvas><script>
                window.sample = { x: 0, y: 0, ground: true, shot: 0 };
                const ctx = document.querySelector('canvas').getContext('2d');
                const gradient = ctx.createLinearGradient(0, 0, 300, 0);
                gradient.addColorStop(0, 'red'); gradient.addColorStop(1, 'blue');
                ctx.fillStyle = gradient; ctx.fillRect(0,0,300,150);
            </script><script src="${origin}game.js"></script>`);
            fs.writeFileSync(join(root, origin === url ? 'web' : 'cdn', 'game.js'), script);
            const result = await invoke('run');
            const dir = join(root, '.cocos-agent/playtests');
            const { run } = JSON.parse(fs.readFileSync(join(dir, 'latest.json')));
            return { result, report: JSON.parse(fs.readFileSync(join(dir, run, 'report.json'))) };
        },
    };
}

// Each action depends on the previous input, including in the replica before its next observation.
const keyboard = `
    onkeydown = e => {
        if (e.code === 'KeyD') sample.x += 5;
        if (e.code === 'Space' && sample.x === 5) {
            sample.ground = false; sample.y = 25;
            setTimeout(() => { sample.ground = true; sample.y = 0; sample.jumped = true; }, 200);
        }
        if (e.code === 'KeyJ' && sample.jumped) sample.shot++;
    };`;

test('standalone gate replays previous keys on the control and checks every input', browser, async t => {
    const { replay, invoke } = await fixture(t);
    const { result, report } = await replay(keyboard);
    assert.equal(result.code ?? 0, 0, result.stderr);
    assert.deepEqual(report.checks.slice(1).map(check => check.control.matched), [false, false, false]);
    assert.equal(report.checks[2].control.before.x, 5);
    assert.equal(report.checks[3].control.before.jumped, true);
    assert.match((await invoke('status')).stdout, /^PASS /);
});

test('standalone gate rechecks an extensionless static gameplay file', browser, async t => {
    const { web, replay, invoke } = await fixture(t);
    const file = join(web, 'game-rules');
    fs.writeFileSync(file, 'enabled');
    const script = `fetch('/game-rules').then(r => r.text()).then(value => {
        if (value === 'enabled') { ${keyboard} }
    });`;
    const { result, report } = await replay(script);
    assert.equal(result.code ?? 0, 0, result.stderr);
    assert.match(report.build.files['/game-rules'], /^[a-f0-9]{64}$/);
    assert.match((await invoke('status')).stdout, /^PASS /);
    fs.writeFileSync(file, 'disabled');
    assert.match((await invoke('status')).stdout, /NEEDS_PLAYTEST.*构建内容已改变/);
    const changed = await replay(script);
    assert.deepEqual(changed.report.checks.slice(1).map(check => check.status), ['FAIL', 'FAIL', 'FAIL']);
});

test('a redirect cannot silently move script execution away from the captured URL', browser, async t => {
    const { web, replay, invoke } = await fixture(t, (req, res) => {
        if (req.url === '/game.js') return res.writeHead(302, { Location: '/v1.js' }).end();
    });
    fs.writeFileSync(join(web, 'v1.js'), keyboard);
    const { result, report } = await replay('');
    assert.equal(report.status, 'UNVERIFIED');
    assert.match(result.stderr, /重定向/);
    assert.equal((await invoke('status')).code, 1);
});

test('a body that never finishes has a capture deadline even if gameplay passed', browser, async t => {
    const { replay, invoke } = await fixture(t, (req, res) => {
        if (req.url === '/texture.png') {
            res.writeHead(200, { 'Content-Type': 'image/png' });
            res.write('partial');
            return true;
        }
    });
    const { result, report } = await replay(keyboard + "fetch('/texture.png').then(r => r.arrayBuffer());");
    assert.equal(result.code, 1);
    assert.equal(report.status, 'UNVERIFIED');
    assert(report.checks.every(check => check.status === 'PASS'));
    assert.match(result.stderr, /采集超时/);
    assert.equal((await invoke('status')).code, 1);
});

test('standalone gate rejects a timer-only change late in the settling window', browser, async t => {
    const { config, replay, invoke } = await fixture(t);
    config.move.settleMs = 1100;
    const { result, report } = await replay(`
        document.querySelector('canvas').onclick = () => setTimeout(() => sample.x += 5, 800);
    `);
    assert.equal(result.code, 1);
    assert.equal(report.status, 'UNVERIFIED');
    assert.equal(report.checks[1].control.matched, true);
    assert.equal(report.checks[1].status, 'UNVERIFIED');
    assert.equal((await invoke('status')).code, 1);
});

test('standalone gate withholds a receipt when a separate origin supplies the gameplay script', browser, async t => {
    const { serve, replay, invoke } = await fixture(t);
    const { result, report } = await replay(keyboard, await serve('cdn'));
    assert.equal(result.code, 1);
    assert.equal(report.status, 'UNVERIFIED');
    assert.deepEqual(report.checks.map(check => check.status), ['PASS', 'PASS', 'PASS', 'PASS']);
    assert.match(result.stderr, /跨域/);
    assert.equal((await invoke('status')).code, 1);
});
