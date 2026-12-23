'use strict';

const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join, relative, sep } = require('node:path');
const { test } = require('node:test');
const { fileURLToPath, pathToFileURL } = require('node:url');
const { promisify } = require('node:util');
const { serveFiles } = require('../static/game-tools/cocos-game-development/scripts/serve-web.cjs');

const run = promisify(execFile);
const gate = require.resolve('../static/game-tools/cocos-game-development/scripts/playtest-gate.cjs');
const browser = { skip: !process.env.PLAYWRIGHT_MODULE && 'Set PLAYWRIGHT_MODULE to run the browser checks' };

async function fixture(t, intercept) {
    const workspace = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'cocos-gate-browser-')));
    t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
    const root = join(workspace, 'game');
    fs.mkdirSync(join(root, 'assets'), { recursive: true });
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
    const page = (origin = url) => `<canvas id="GameCanvas" tabindex="0"></canvas><script>
                window.sample = { x: 0, y: 0, ground: true, shot: 0 };
                const ctx = document.querySelector('canvas').getContext('2d');
                const gradient = ctx.createLinearGradient(0, 0, 300, 0);
                gradient.addColorStop(0, 'red'); gradient.addColorStop(1, 'blue');
                ctx.fillStyle = gradient; ctx.fillRect(0,0,300,150);
            </script><script src="${origin}game.js"></script>`;
    async function check() {
        fs.writeFileSync(join(root, 'plan.json'), JSON.stringify(config));
        const result = await invoke('run');
        const dir = join(root, '.cocos-agent/playtests');
        const { run } = JSON.parse(fs.readFileSync(join(dir, 'latest.json')));
        assert(fs.existsSync(join(dir, run, 'report.json')), result.stdout + result.stderr);
        return { result, report: JSON.parse(fs.readFileSync(join(dir, run, 'report.json'))) };
    }
    return {
        serve, config, invoke, root, web: join(root, 'web'), page, check,
        async replay(script, origin = url) {
            const finish = require(gate).beginBuild(root);
            fs.writeFileSync(join(root, 'web/index.html'), page(origin));
            fs.writeFileSync(join(root, origin === url ? 'web' : 'cdn', 'game.js'), script);
            finish(join(root, 'web'));
            return check();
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
    assert(report.checks[0].before.visibleSamples > 0 && report.checks[0].after.visibleSamples > 0);
    assert.deepEqual(report.checks.slice(1).map(check => check.control.matched), [false, false, false]);
    assert.equal(report.checks[2].control.before.x, 5);
    assert.equal(report.checks[3].control.before.jumped, true);
    assert.match((await invoke('status')).stdout, /^PASS /);
});

for (const [mode, hide] of [
    ['transparent', "canvas.style.opacity = '0'"],
    ['inside a transparent parent', "canvas.parentElement.style.opacity = '0'"],
    ['fully covered', `const overlay = document.createElement('div');
        overlay.style.cssText = 'position:fixed;inset:0;pointer-events:none;background:linear-gradient(90deg,blue 8px,red 308px)';
        document.body.append(overlay)`],
    ['empty after firing', "addEventListener('keydown', e => { if (e.code === 'KeyJ') ctx.clearRect(0,0,300,150); })"],
]) {
    test(`standalone gate rejects a canvas over a gradient when ${mode}`, browser, async t => {
        const { replay, invoke } = await fixture(t);
        const { report } = await replay(`
            const canvas = document.querySelector('canvas');
            const wrapper = document.createElement('div');
            canvas.before(wrapper);
            wrapper.append(canvas);
            document.body.style.background = 'linear-gradient(90deg, blue 8px, red 308px)';
            ${hide};
            ${keyboard}`);
        assert.deepEqual(report.checks.slice(1).map(check => check.status), ['PASS', 'PASS', 'PASS']);
        assert.equal(report.status, 'UNVERIFIED');
        const visual = report.checks[0];
        assert.equal(visual.status, 'UNVERIFIED');
        if (mode === 'empty after firing') assert(visual.before.visibleSamples > 0);
        assert(visual.after.colors >= report.config.visual.minColors);
        assert.equal(visual.after.visibleSamples, 0);
        assert.match((await invoke('status')).stdout, /^NEEDS_PLAYTEST/);
    });
}

test('standalone gate restores author position and priority before every input', browser, async t => {
    const { replay, invoke } = await fixture(t);
    const { report } = await replay(`
        const canvas = document.querySelector('canvas');
        canvas.style.setProperty('object-position','30% 20%','important');
        void getComputedStyle(canvas).objectPosition;
        canvas.style.transition = 'object-position 1s';
        addEventListener('keydown', () => {
            if (getComputedStyle(canvas).objectPosition !== '30% 20%' ||
                canvas.style.getPropertyPriority('object-position') !== 'important' ||
                canvas.style.transitionProperty !== 'object-position') throw Error('canvas style changed');
        });
        ${keyboard}`);
    assert.equal(report.status, 'PASS', JSON.stringify(report.errors));
    assert.match((await invoke('status')).stdout, /^PASS /);
});

test('standalone gate rejects a black canvas with colorful CSS letterboxing', browser, async t => {
    const { replay, invoke } = await fixture(t);
    const { report } = await replay(`
        ctx.canvas.style.cssText = 'width:300px;height:240px;object-fit:contain;background:linear-gradient(to right,blue,red)';
        ctx.fillStyle = 'black'; ctx.fillRect(0,0,300,150);
        ${keyboard}`);
    const visual = report.checks[0];
    assert.equal(report.status, 'FAIL');
    assert(visual.after.colors >= report.config.visual.minColors && visual.after.visibleSamples > 0);
    assert.equal(visual.after.gameColors, 1);
    assert.equal(visual.after.contentFraction, 0);
    assert.match((await invoke('status')).stdout, /^NEEDS_PLAYTEST/);
});

for (const [action, key] of [['move', 'KeyD'], ['jump', 'Space']]) {
    test(`standalone gate rejects an invisible ${action} even if firing restores the image`, browser, async t => {
        const { replay, invoke } = await fixture(t);
        const { report } = await replay(`
            addEventListener('keydown', e => { ctx.canvas.style.opacity = e.code === '${key}' ? '0' : '1'; });
            ${keyboard}`);
        const visual = report.checks[0];
        assert.deepEqual(report.checks.slice(1).map(check => check.status), ['PASS', 'PASS', 'PASS']);
        assert(visual.before.visibleSamples > 0 && visual.after.visibleSamples > 0);
        assert.equal(visual[action].visibleSamples, 0);
        assert.equal(report.status, 'UNVERIFIED');
        assert.match((await invoke('status')).stdout, /^NEEDS_PLAYTEST/);
    });
}

test('a change to script MIME or document policy invalidates a pass with identical bytes', browser, async t => {
    let mode = 'original';
    const game = await fixture(t, (req, res) => {
        const script = req.url === '/game.js';
        if (!script && req.url !== '/') return false;
        const headers = {
            'Content-Type': script ? (mode === 'mime' ? 'text/plain' : 'text/javascript') : 'text/html',
            'X-Content-Type-Options': 'nosniff',
        };
        if (!script && mode === 'policy') headers['Content-Security-Policy'] = "script-src 'unsafe-inline'";
        res.writeHead(200, headers).end(fs.readFileSync(join(game.web, script ? 'game.js' : 'index.html')));
        return true;
    });
    const first = await game.replay(keyboard);
    assert.equal(first.report.status, 'PASS');
    assert.match((await game.invoke('status')).stdout, /^PASS /);
    for (mode of ['mime', 'policy']) {
        const status = await game.invoke('status');
        assert.equal(status.code, 1, mode);
        assert.match(status.stdout, /^NEEDS_PLAYTEST.*响应头/);
    }
    // Nothing on disk changed. Both responses actually stop Chrome from running game.js.
    for (mode of ['mime', 'policy']) {
        const { report } = await game.check();
        assert.equal(report.status, 'FAIL', mode);
        assert.deepEqual(report.checks.slice(1).map(check => check.status), ['FAIL', 'FAIL', 'FAIL']);
    }
});

test('a delayed KeyD timer cannot pass a missing KeyJ handler', browser, async t => {
    const { config, replay, invoke } = await fixture(t);
    config.fire.settleMs = 1800;
    const { report } = await replay(keyboard.replace('sample.x += 5;', '{ sample.x += 5; setTimeout(() => sample.shot++, 2100); }')
        .replace("if (e.code === 'KeyJ' && sample.jumped) sample.shot++;", ''));
    assert.equal(report.status, 'UNVERIFIED');
    assert.equal(report.checks[3].control.matched, true);
    assert.equal((await invoke('status')).code, 1);
});

test('replaying the previous Web output after a source edit cannot issue a new PASS', browser, async t => {
    const { root, replay, invoke } = await fixture(t);
    const file = join(root, 'assets/Game.js');
    fs.writeFileSync(file, keyboard);
    assert.equal((await replay(keyboard)).report.status, 'PASS');
    fs.writeFileSync(file, 'onkeydown = null;');
    const result = await invoke('run');
    assert.equal(result.code, 1);
    assert.match(result.stdout, /UNVERIFIED.*--playtest-proof/);
    assert.equal((await invoke('status')).code, 1);
});

async function cliWebFixture(t) {
    const { root, page, check, invoke } = await fixture(t);
    const repo = join(__dirname, '..');
    const sdk = join(root, '../fixture SDK');
    const engine = join(sdk, 'packages/engine');
    const scripts = 'static/game-tools/cocos-game-development/scripts';
    fs.mkdirSync(engine, { recursive: true });
    fs.writeFileSync(join(engine, 'package.json'), '{"version":"4.0.0"}');
    fs.writeFileSync(join(sdk, 'package.json'), '{"name":"cocos-cli","version":"1.0.0"}');
    fs.copyFileSync(join(repo, 'engine-parts.json'), join(sdk, 'engine-parts.json'));
    fs.cpSync(join(repo, scripts), join(sdk, scripts), { recursive: true });
    // Keep CLI parsing, build config loading and proof generation real. Only
    // the launcher uses a fixture builder that combines the engine and scene.
    const entry = join(sdk, 'cli.cjs');
    fs.writeFileSync(entry, `
        const fs = require('node:fs'), { join } = require('node:path');
        const { GlobalPaths } = require(${JSON.stringify(join(repo, 'src/global.ts'))});
        const Launcher = require(${JSON.stringify(join(repo, 'src/core/launcher.ts'))}).default;
        Launcher.prototype.import = async () => {
            GlobalPaths.workspace = __dirname;
            require('node:assert/strict').equal(fs.realpathSync.native(GlobalPaths.enginePath),
                fs.realpathSync.native(join(__dirname, 'packages/engine')));
        };
        Launcher.prototype.close = async () => {};
        Launcher.prototype.build = async function (platform, options) {
            await this.import();
            const { takeBuildObserver } = require(${JSON.stringify(join(repo, 'src/core/base/build-observer.ts'))});
            const beforeRun = takeBuildObserver(options);
            require('node:assert/strict').equal(typeof beforeRun, 'function');
            await beforeRun(options);
            const { startScene, engineInfo } = options;
            const dest = join(this.projectPath, 'web');
            fs.writeFileSync(join(dest, 'index.html'), ${JSON.stringify(page())});
            const input = engineInfo ? fs.readFileSync(join(engineInfo.typescript.path, 'cocos/input.ts'), 'utf8') : '';
            const scene = fs.readFileSync(join(this.projectPath, 'assets', startScene + '.js'), 'utf8');
            fs.writeFileSync(join(dest, 'game.js'), input + scene);
            return { code: 0, dest };
        };
        require(${JSON.stringify(join(repo, 'src/cli.ts'))});
    `);
    const config = '../external build.json';
    const configure = options => fs.writeFileSync(join(root, config), JSON.stringify(options));
    async function build() {
        const built = await run(process.execPath, ['--import', pathToFileURL(require.resolve('tsx')).href, entry, '--engine-path', engine,
            'build', '--project', '.', '--platform', 'web-mobile', '--build-config', config, '--playtest-proof'], {
            cwd: root, env: { ...process.env, TSX_TSCONFIG_PATH: join(repo, 'tsconfig.json') },
        });
        assert.match(built.stdout, /Build completed successfully/, built.stdout + built.stderr);
        return check();
    }
    return { root, configure, build, invoke };
}

async function assertProofExpiresAfter({ build, invoke }, change) {
    assert.equal((await build()).report.status, 'PASS');
    assert.match((await invoke('status')).stdout, /^PASS /);
    await change();
    const status = await invoke('status');
    const stale = await invoke('run');
    const { report } = await build();
    assert.equal(report.status, 'FAIL');
    assert.deepEqual(report.checks.slice(1).map(check => check.status), ['PASS', 'PASS', 'FAIL']);
    assert.deepEqual([status.code ?? 0, stale.code ?? 0], [1, 1], status.stdout + stale.stdout);
    assert.match(status.stdout, /^NEEDS_PLAYTEST/);
    assert.match(stale.stdout, /^UNVERIFIED/);
}

test('an EJS partial outside build-templates expires the pass while unused templates do not', browser, async t => {
    const { root, web, page, check, invoke } = await fixture(t);
    const template = join(root, 'build-templates/web-mobile/index.ejs');
    const partial = join(root, 'shared/controls.ejs');
    fs.mkdirSync(join(root, 'build-templates/web-mobile'), { recursive: true });
    fs.mkdirSync(join(root, 'shared'));
    fs.writeFileSync(template, '<%- include("../../shared/controls.ejs") %>' + page());
    const enable = flag => fs.writeFileSync(partial, '<script>window.canFire=' + flag + ';</script>');
    enable(true);
    const unused = ['android', 'common'].map(platform => {
        const dir = join(root, 'build-templates', platform);
        fs.mkdirSync(dir);
        const file = join(dir, 'index.ejs');
        fs.writeFileSync(file, '<% const partial = "../../shared/controls.ejs"; %><%- include(partial) %>');
        return file;
    });
    async function build() {
        const finish = require(gate).beginBuild(root);
        fs.writeFileSync(join(web, 'index.html'), await require('ejs').renderFile(template, {}));
        fs.writeFileSync(join(web, 'game.js'), keyboard.replace('sample.shot++;', 'if (window.canFire) sample.shot++;'));
        finish(web);
        return check();
    }
    await assertProofExpiresAfter({ build, invoke }, async () => {
        for (const file of unused) {
            fs.appendFileSync(file, 'changed');
            assert.match((await invoke('status')).stdout, /^PASS /, file);
        }
        enable(false);
    });
});

test('standalone proof expires when only the external build config selects a different start scene', browser, async t => {
    const game = await cliWebFixture(t);
    fs.writeFileSync(join(game.root, 'assets/ready.js'), keyboard);
    fs.writeFileSync(join(game.root, 'assets/broken.js'), keyboard.replace('sample.shot++;', 'return;'));
    game.configure({ startScene: 'ready' });
    await assertProofExpiresAfter(game, () => game.configure({ startScene: 'broken' }));
});

test('standalone proof expires when only the configured compilation engine changes', browser, async t => {
    const game = await cliWebFixture(t);
    // Engine B is outside both the project and the SDK used for import.
    const engine = join(game.root, '../compile engine');
    fs.mkdirSync(join(engine, 'cocos'), { recursive: true });
    fs.writeFileSync(join(engine, 'package.json'), '{"version":"4.0.0"}');
    const input = join(engine, 'cocos/input.ts');
    fs.writeFileSync(input, 'function fire() { sample.shot++; }');
    fs.writeFileSync(join(game.root, 'assets/play.js'), keyboard.replace('sample.shot++;', 'fire();'));
    game.configure({ startScene: 'play', engineInfo: { typescript: { path: engine } } });
    await assertProofExpiresAfter(game, () => fs.writeFileSync(input, 'function fire() {}'));
});

test('a mapped module re-export loads the same code in both trees and a sibling edit expires the proof', browser, async t => {
    const game = await fixture(t);
    const { root } = game;
    fs.mkdirSync(join(root, 'settings'));
    fs.mkdirSync(join(root, 'local-rules'));
    const importMap = join(root, 'map.json');
    fs.writeFileSync(join(root, 'settings/cocos.config.json'), JSON.stringify({ script: { importMap } }));
    fs.writeFileSync(importMap, JSON.stringify({
        imports: { 'game-rules': './fallback.mjs' },
        scopes: { [pathToFileURL(join(root, 'assets') + sep).href]: {
            'game-rules': pathToFileURL(join(root, 'local-rules/rules.mjs')).href,
        } },
    }));
    fs.writeFileSync(join(root, 'fallback.mjs'), 'export function fire() {}');
    fs.writeFileSync(join(root, 'local-rules/rules.mjs'), "export { fire } from './fire.mjs';");
    await assertReexportExpires(game, 'local-rules/fire.mjs');
});

test('a hoisted workspace re-export loads the same sibling in both trees and expires the proof after an edit', browser, async t => {
    await linkedReexport(await fixture(t), false);
});

test('a normal installed wrapper must not hide a hoisted workspace re-export from the gate', browser, async t => {
    await linkedReexport(await fixture(t), true);
});

async function linkedReexport(game, wrapped) {
    const rules = join(game.root, '../packages/game-rules');
    const modules = join(game.root, '../node_modules');
    fs.mkdirSync(rules, { recursive: true });
    fs.mkdirSync(join(rules, '../shared'));
    fs.mkdirSync(modules);
    fs.writeFileSync(join(rules, 'package.json'), JSON.stringify({ name: 'game-rules', exports: './index.mjs' }));
    fs.writeFileSync(join(rules, 'index.mjs'), "export { fire } from '../shared/movement.mjs';");
    fs.symlinkSync(rules, join(modules, 'game-rules'), process.platform === 'win32' ? 'junction' : 'dir');
    if (wrapped) {
        const wrapper = join(modules, 'play-wrapper');
        fs.mkdirSync(wrapper);
        fs.writeFileSync(join(wrapper, 'package.json'), JSON.stringify({ exports: './index.mjs' }));
        fs.writeFileSync(join(wrapper, 'index.mjs'), "export { fire } from 'game-rules';");
    }
    await assertReexportExpires(game, '../packages/shared/movement.mjs', wrapped ? 'play-wrapper' : 'game-rules');
}

async function assertReexportExpires({ root, replay, invoke }, sibling, source = 'game-rules') {
    const { ModLo } = require('@cocos/creator-programming-mod-lo/lib/mod-lo');
    const { rollup } = require('rollup');
    const { copyProject } = require('../static/game-tools/cocos-game-development/web-playtest/client.cjs');
    const { sourceFingerprint } = require('../static/game-tools/cocos-game-development/scripts/project-files.cjs');
    fs.writeFileSync(join(root, 'assets/play.mjs'), `import { fire } from ${JSON.stringify(source)};\n` + keyboard.replace('sample.shot++;', 'fire();'));
    fs.writeFileSync(join(root, sibling), 'export function fire() { sample.shot++; }');

    // Use the effective map in each tree independently of the snapshot code.
    async function compile(project) {
        const modLo = new ModLo({ _compressUUID: uuid => uuid, preserveSymlinks: false });
        const config = join(project, 'settings/cocos.config.json');
        if (fs.existsSync(config)) {
            const { script } = JSON.parse(fs.readFileSync(config, 'utf8'));
            const map = script.importMap.startsWith('project://')
                ? join(project, script.importMap.slice('project://'.length)) : script.importMap;
            modLo.setImportMap(JSON.parse(fs.readFileSync(map, 'utf8')), pathToFileURL(map));
        }
        modLo.setAssetPrefixes([pathToFileURL(join(project, 'assets') + sep).href]);
        const bundle = await rollup({
            input: join(project, 'assets/play.mjs'),
            plugins: [{
                name: 'cocos-project-modules',
                resolveId(id, importer) {
                    if (!importer) return id;
                    const resolved = modLo.resolve(id, pathToFileURL(importer), 'esm');
                    assert.equal(resolved.isExternal, false, id);
                    return fileURLToPath(resolved.url);
                },
            }],
        });
        try {
            assert.ok(bundle.watchFiles.includes(join(project, sibling)));
            const { output } = await bundle.generate({ format: 'iife' });
            return { modules: bundle.watchFiles.map(file => relative(project, file)).sort(), code: output[0].code };
        } finally { await bundle.close(); }
    }

    let attempt = 0;
    async function build() {
        const shadow = join(root, '..', 'shadow-' + ++attempt);
        copyProject(root, shadow);
        assert.equal(sourceFingerprint(shadow, { project: root }), sourceFingerprint(root));
        const original = await compile(root);
        const staged = await compile(shadow);
        assert.deepEqual(staged, original);
        return replay(staged.code);
    }

    await assertProofExpiresAfter({ build, invoke }, () => fs.writeFileSync(join(root, sibling), 'export function fire() {}'));
}

test('standalone proof expires when only a hoisted gameplay package changes', browser, async t => {
    const { cjsResolve } = require('@cocos/creator-programming-mod-lo/lib/resolver/cjs-resolve');
    const { root, replay, invoke } = await fixture(t);
    const entry = join(root, 'assets/Game.js');
    const rules = join(root, '../node_modules/game-rules');
    const file = join(rules, 'index.js');
    fs.mkdirSync(rules, { recursive: true });
    fs.writeFileSync(join(rules, 'package.json'), '{"name":"game-rules","version":"1.0.0","main":"index.js"}');
    fs.writeFileSync(entry, keyboard.replace('sample.jumped)', "sample.jumped && require('game-rules'))"));
    // Resolve the package from the game's script on each build. No project-local install or link.
    function rebuild() {
        const resolved = fileURLToPath(cjsResolve('game-rules', pathToFileURL(entry)));
        assert.equal(resolved, file);
        const enabled = require(resolved);
        delete require.cache[resolved];
        return replay(fs.readFileSync(entry, 'utf8').replace("require('game-rules')", String(enabled)));
    }

    fs.writeFileSync(file, 'module.exports = true;');
    assert.equal((await rebuild()).report.status, 'PASS');
    assert.match((await invoke('status')).stdout, /^PASS /);
    fs.writeFileSync(file, 'module.exports = false;');
    assert.equal((await invoke('status')).code, 1);
    const stale = await invoke('run');
    assert.equal(stale.code, 1);
    assert.match(stale.stdout, /^UNVERIFIED/);
    const { report } = await rebuild();
    assert.equal(report.status, 'FAIL');
    assert.deepEqual(report.checks.slice(1).map(check => check.status), ['PASS', 'PASS', 'FAIL']);
    fs.writeFileSync(file, 'module.exports = true;');
    assert.match((await rebuild()).result.stdout, /^PASS /);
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

test('an extensionless JSON file served by a second origin never authorizes reuse', browser, async t => {
    let enabled = true;
    const cdn = require('node:http').createServer((_request, response) => {
        response.writeHead(200, {'Content-Type':'application/json', 'Access-Control-Allow-Origin':'*'});
        response.end(JSON.stringify({enabled}));
    });
    t.after(() => { cdn.closeAllConnections(); cdn.close(); });
    cdn.listen(0, '127.0.0.1');
    await once(cdn, 'listening');
    const { replay, invoke } = await fixture(t);
    const script = `fetch("http://127.0.0.1:${cdn.address().port}/rules").then(r => r.json()).then(data => {
        if (data.enabled) { ${keyboard} }
    });`;
    const { report, result } = await replay(script);
    assert.equal(report.status, 'UNVERIFIED');
    assert.match(result.stderr, /跨域/);
    enabled = false;
    assert.equal((await invoke('status')).code, 1);
    assert.equal((await replay(script)).report.status, 'FAIL');
});

for (const channel of ['POST', 'WebSocket']) {
    test(`standalone gate cannot certify rules delivered via ${channel}`, browser, async t => {
        let enabled = true, requests = 0;
        const rules = () => {
            requests++;
            return JSON.stringify({ enabled });
        };
        const { replay, invoke, check, config } = await fixture(t, (req, res) => {
            if (req.url === '/rules.json' && req.method === 'POST') {
                res.writeHead(200, { 'Content-Type': 'application/json', 'X-Cocos-Static': '1' });
                res.end(rules());
                return true;
            }
        });
        let load = `fetch('/rules.json', {method:'POST'}).then(r => r.json()).then(applyRules);`;
        if (channel === 'WebSocket') {
            const server = new (require('ws').WebSocketServer)({ host: '127.0.0.1', port: 0 });
            t.after(() => {
                for (const client of server.clients) client.terminate();
                server.close();
            });
            await once(server, 'listening');
            server.on('connection', client => { client.send(rules()); client.close(); });
            load = `const socket = new WebSocket('ws://127.0.0.1:${server.address().port}/rules');
                socket.onmessage = event => applyRules(JSON.parse(event.data));`;
        }
        config.startDelayMs = 250;
        const { result, report } = await replay(`function applyRules(data) { if (data.enabled) { ${keyboard} } } ${load}`);
        assert(report.checks.every(c => c.status === 'PASS'), result.stderr);
        assert.equal(report.status, 'UNVERIFIED');
        assert.equal(report.build.complete, false);
        assert.match(result.stderr, /GET|WebSocket/);
        const before = requests;
        assert(before > 0);
        enabled = false;
        const stale = await invoke('status');
        assert.equal(stale.code, 1);
        assert.match(stale.stdout, /^NEEDS_PLAYTEST/);
        assert.equal(requests, before, 'status must not replay runtime requests');
        const fresh = await check();
        assert.equal(fresh.report.status, 'FAIL');
        assert.equal(fresh.report.checks.find(c => c.id === 'move').status, 'FAIL');
        assert(requests > before);
    });
}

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

for (const kind of ['CommonJS import()', 'data: re-export']) {
    test('a ' + kind + ' cannot hide a change to the firing rule from the gate', browser, async t => {
        const { ModLo } = require('@cocos/creator-programming-mod-lo/lib/mod-lo');
        const plugin = require('@cocos/creator-programming-rollup-plugin-mod-lo').default;
        const { root, replay, invoke } = await fixture(t);
        const put = (name, value) => {
            const file = join(root, name);
            fs.mkdirSync(require('node:path').dirname(file), { recursive: true });
            fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
        };
        const controls = keyboard.replace('onkeydown =', 'window.onkeydown =')
            .replace('sample.shot++;', 'if (window.canFire) sample.shot++;');
        let map;
        const external = kind === 'CommonJS import()';
        const rule = external ? '../packages/shared/rule.mjs' : 'shared/rule.mjs';
        if (external) {
            put('assets/play.mjs', "import load from 'helper'; load().then(() => {" + controls + "});");
            put('node_modules/helper/package.json', { exports: './index.cjs' });
            put('node_modules/helper/index.cjs', "module.exports = () => import('rules');");
            put('../packages/rules/package.json', { name: 'rules', main: './main.mjs',
                exports: { import: './other.mjs', require: './main.mjs' } });
            put('../packages/rules/other.mjs', 'export default true;');
            put('../packages/rules/main.mjs', "export { default } from '../shared/rule.mjs';");
            fs.symlinkSync(join(root, '../packages/rules'), join(root, 'node_modules/rules'),
                process.platform === 'win32' ? 'junction' : 'dir');
        } else {
            const url = pathToFileURL(join(root, rule)).href;
            map = { imports: { rules: 'data:text/javascript,' + encodeURIComponent('export { default } from "' + url + '";') } };
            put('settings/cocos.config.json', { script: { importMap: 'project://map.json' } });
            put('map.json', map);
            put('assets/play.mjs', "import 'rules';" + controls);
        }
        async function build() {
            const modLo = new ModLo({ _compressUUID: id => id, _helperModule: plugin.helperModule });
            modLo.setAssetPrefixes([pathToFileURL(join(root, 'assets') + sep).href]);
            if (map) modLo.setImportMap(map, pathToFileURL(join(root, 'map.json')));
            const bundle = await require('rollup').rollup({
                input: pathToFileURL(join(root, 'assets/play.mjs')).href, plugins: [plugin({ modLo })],
            });
            try {
                const { output } = await bundle.generate({ format: 'iife', inlineDynamicImports: true });
                return replay(output[0].code);
            } finally { await bundle.close(); }
        }
        const enable = value => put(rule, 'window.canFire = ' + value + '; export default ' + value + ';');
        enable(true);
        await assertProofExpiresAfter({ build, invoke }, () => enable(false));
    });
}
