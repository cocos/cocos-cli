const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { wrap } = require('node:module');
const { spawnSync } = require('node:child_process');
const yaml = require('js-yaml');

const source = fs.readFileSync(path.join(__dirname, 'postinstall.js'), 'utf8');

async function runPostinstall(env = {}, development = true) {
    const calls = [];
    const errors = [];
    let complete;
    const completed = new Promise(resolve => { complete = resolve; });
    const utils = {
        hasDevelopmentEnvironment: () => development,
        runCommand: async (command, args) => { calls.push({ command, args: Array.from(args) }); },
    };
    const requireMock = name => {
        if (name === './utils') return utils;
        if (name === 'node:fs') return fs;
        if (name === 'node:path') return path;
        if (name === './engine-path') return { resolveConfiguredEnginePath: () => undefined };
        if (name === 'readline') return {
            createInterface: () => ({ question: (_prompt, answer) => answer('n'), close() {} }),
        };
        throw new Error(`Unexpected dependency: ${name}`);
    };
    const execute = vm.runInNewContext(wrap(source), {
        process: { env, stdin: {}, stdout: {} },
        console: {
            log: message => { if (message.includes('所有模块构建完成')) complete(); },
            error: error => errors.push(error),
        },
        setTimeout: () => 1,
        clearTimeout() {},
    });
    const module = { exports: {} };
    execute(module.exports, requireMock, module, path.join(__dirname, 'postinstall.js'), __dirname);
    if (development && env.COCOS_SKIP_POSTINSTALL_PREPARE !== 'true') await completed;
    // Let the SDK preparation error handler run before checking the outcome.
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(errors, []);
    return calls;
}

function scripts(calls) {
    return calls.map(call => call.args.find(arg => arg.startsWith('./workflow/')));
}

const preparation = [
    './workflow/compiler-engine.js',
    './workflow/build-cc-module.js',
    './workflow/generate-i18n-types.js',
];

test('local installation downloads native import tools before building the CLI', async () => {
    assert.deepEqual(scripts(await runPostinstall()), [
        ...preparation, './workflow/download-tools.js', './workflow/build-ts.js',
    ]);
});

test('only an explicit true defers the postinstall build', async () => {
    for (const value of ['false', '0', '']) {
        assert.ok(scripts(await runPostinstall({ COCOS_SKIP_POSTINSTALL_BUILD: value })).includes('./workflow/build-ts.js'));
    }
    assert.deepEqual(scripts(await runPostinstall({ COCOS_SKIP_POSTINSTALL_BUILD: 'true' })), [
        ...preparation, './workflow/download-tools.js',
    ]);
});

test('deferring the CLI build preserves forced preparation and minimal downloads', async () => {
    const calls = await runPostinstall({
        COCOS_SKIP_POSTINSTALL_BUILD: 'true', FORCE_UPDATE: 'true', MINIMAL_DOWNLOAD_TOOLS: 'true',
    });
    assert.equal(calls.length, 4);
    assert.ok(calls.every(call => call.command === 'node' && call.args.includes('--force')));
    assert.ok(calls[0].args.includes('--max-old-space-size=8192'));
    assert.deepEqual(calls.at(-1).args, ['./workflow/download-tools.js', '--force', '--minimal']);
});

test('published SDK installations without a configured engine remain a no-op', async () => {
    assert.deepEqual(await runPostinstall({}, false), []);
    assert.deepEqual(await runPostinstall({ COCOS_SKIP_POSTINSTALL_BUILD: 'true' }, false), []);
});

test('SDK preparation opt-out returns before loading build dependencies', async () => {
    assert.deepEqual(await runPostinstall({ COCOS_SKIP_POSTINSTALL_PREPARE: 'true', FORCE_UPDATE: 'true' }), []);
    const execute = vm.runInNewContext(wrap(source), { process: { env: { COCOS_SKIP_POSTINSTALL_PREPARE: 'true' } }, console: { log() {} } });
    const module = { exports: {} };
    execute(module.exports, name => { throw new Error('Skipped installation loaded ' + name); }, module, 'postinstall.js', __dirname);
});

test('shared CI setup prepares the SDK explicitly after installing dependencies', async () => {
    const action = yaml.load(fs.readFileSync(path.join(__dirname, '../.github/actions/setup-env/action.yml'), 'utf8'));
    const steps = action.runs.steps;
    const installs = steps.filter(step => step.run === 'npm ci');
    assert.equal(installs.length, 1);
    assert.equal(installs[0].env.COCOS_SKIP_POSTINSTALL_PREPARE, 'true');
    await runPostinstall(installs[0].env);
    const preparations = steps.filter(step => step.run === 'npm run setup:dev -- --force');
    assert.equal(preparations.length, 1);
    const prepare = steps.indexOf(preparations[0]);
    assert.ok(steps.indexOf(installs[0]) < prepare);
    for (const command of ['npm run update:repos', 'npm run install:engine']) {
        const index = steps.findIndex(step => step.run === command);
        assert.ok(index > steps.indexOf(installs[0]) && index < prepare);
    }
    assert.ok(!steps.some(step => step.run === 'npm run build'));
});

test('DTS publishing reuses the installation from shared setup', () => {
    const workflow = yaml.load(fs.readFileSync(path.join(__dirname, '../.github/workflows/publish-dts.yml'), 'utf8'));
    const steps = workflow.jobs.publish.steps;
    const setup = steps.findIndex(step => step.uses === './.github/actions/setup-env');
    assert.ok(setup >= 0);
    assert.ok(!steps.slice(setup + 1).some(step => step.run === 'npm ci' && !step['working-directory']));
    assert.ok(steps.slice(setup + 1).some(step => step.run === 'npm run generate:dts'));
});

test('CI restores downloads before installation and caches tools after successful preparation', () => {
    const action = yaml.load(fs.readFileSync(path.join(__dirname, '../.github/actions/setup-env/action.yml'), 'utf8'));
    const steps = action.runs.steps;
    const install = steps.findIndex(step => step.run === 'npm ci');
    const build = steps.findIndex(step => step.run === 'npm run setup:dev -- --force');
    const preparesEngineSource = "inputs.prepare-engine-source == 'true'";
    assert.equal(action.inputs['prepare-engine-source'].default, 'true');
    assert.equal(steps[build].env.COCOS_STRICT_TOOL_DOWNLOADS, 'true');
    assert.equal(steps[install].if, undefined);
    assert.equal(steps[build].if, preparesEngineSource);
    for (const id of ['npm-cache', 'tools-cache']) {
        const restore = steps.findIndex(step => step.id === id);
        const save = steps.findIndex(step => step.uses === 'actions/cache/save@v4' && step.with.key.includes(id));
        assert.ok(restore >= 0 && restore < install);
        assert.ok(save > (id === 'tools-cache' ? build : install));
        assert.equal(steps[save].with.path, steps[restore].with.path);
        const cacheMiss = `steps.${id}.outputs.cache-hit != 'true'`;
        assert.equal(steps[save].if, id === 'tools-cache' ? `${preparesEngineSource} && ${cacheMiss}` : cacheMiss);
    }
    const toolsCache = steps.find(step => step.id === 'tools-cache');
    assert.equal(toolsCache.with['restore-keys'], undefined);
    for (const input of ['runner.os', 'runner.arch', 'MINIMAL_DOWNLOAD_TOOLS', 'workflow/download-tools.js']) {
        assert.ok(toolsCache.with.key.includes(input));
    }
});

function runFailedToolDownload(strict) {
    return spawnSync(process.execPath, ['-e', `
        const { ToolDownloader } = require('./workflow/download-tools');
        const downloader = new ToolDownloader();
        downloader.checkExtractTools = () => true;
        downloader.ensureDir = () => {};
        downloader.cleanupTempDir = () => {};
        downloader.processTool = async () => ({ success: false, error: 'download failed' });
        downloader.run().catch(error => { console.error(error.message); process.exitCode = 1; });
    `], {
        cwd: path.join(__dirname, '..'), encoding: 'utf8',
        env: { ...process.env, COCOS_STRICT_TOOL_DOWNLOADS: strict },
    });
}

test('failed tool downloads fail strict CI preparation so it cannot save an incomplete cache', () => {
    const result = runFailedToolDownload('true');
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /工具下载失败/);
});

test('tool download failures retain the default local behavior', () => {
    const result = runFailedToolDownload('false');
    assert.equal(result.status, 0, result.stderr);
});

test('SDK candidate installation explicitly opts out without suppressing dependency lifecycle scripts', () => {
    const workflow = yaml.load(fs.readFileSync(path.join(__dirname, '../.github/workflows/sdk-target-tests.yml'), 'utf8'));
    assert.equal(workflow.env.COCOS_SKIP_POSTINSTALL_PREPARE, 'true');
    const candidate = workflow.jobs.build.steps.find(step => step.name === 'Install candidate dependencies');
    assert.equal(candidate.run, 'npm ci');
});

test('only an explicit true skips all automatic preparation', async () => {
    for (const value of ['false', '0', '']) {
        assert.deepEqual(scripts(await runPostinstall({ COCOS_SKIP_POSTINSTALL_PREPARE: value })), [...preparation, './workflow/download-tools.js', './workflow/build-ts.js']);
    }
});
