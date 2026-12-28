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

test('normal local installation still builds the CLI and downloads tools', async () => {
    assert.deepEqual(scripts(await runPostinstall()), [
        ...preparation, './workflow/build-ts.js', './workflow/download-tools.js',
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
    const checks = steps.find(step => step.run?.includes('npm run test:install-workflow'));
    const sequential = steps.find(step => step.run === 'npm run update:repos');
    const engine = steps.findIndex(step => step.run === 'npm run install:engine');
    assert.ok(steps.indexOf(installs[0]) < steps.indexOf(checks) && steps.indexOf(checks) < steps.indexOf(sequential));
    assert.ok(steps.indexOf(sequential) < engine && engine < prepare);
    assert.equal(checks.env.FETCH_IN_PARALLEL, "${{ inputs.prepare-engine-source == 'true' && github.event_name == 'pull_request' && steps.engine-source-ready.outputs.ready != 'true' }}");
    assert.equal(checks.env.RUN_WORKFLOW_TESTS, '${{ inputs.run-workflow-tests }}');
    assert.equal(action.inputs['run-workflow-tests'].default, 'true');
    assert.equal(action.inputs['generate-dts'].default, 'true');
    assert.equal(sequential.if, "inputs.prepare-engine-source == 'true' && github.event_name != 'pull_request' && steps.engine-source-ready.outputs.ready != 'true'");
    assert.equal(steps[engine].if, "inputs.prepare-engine-source == 'true' && steps.engine-source-ready.outputs.ready != 'true'");
    assert.match(checks.run, /npm run update:repos &[\s\S]*RUN_WORKFLOW_TESTS[\s\S]*test:install-workflow[\s\S]*wait "\$fetch_pid"/);
    assert.ok(!steps.some(step => step.run === 'npm run build'));
});

test('Check DTS skips workflow suites already covered by PR Test and generates declarations once', () => {
    const workflow = yaml.load(fs.readFileSync(path.join(__dirname, '../.github/workflows/check-dts.yml'), 'utf8'));
    const setup = workflow.jobs['check-dts'].steps.find(step => step.uses === './.github/actions/setup-env');
    assert.equal(setup.with['run-workflow-tests'], 'false');
    assert.equal(setup.with['generate-dts'], 'false');
    assert.equal(setup.with['build-profile'], 'dts');
    assert.equal(setup.with['cache-engine-compile'], undefined);
    const generate = workflow.jobs['check-dts'].steps.filter(step => step.run === 'npm run generate:dts:ci');
    assert.equal(generate.length, 1);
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
    assert.equal(steps[install].if, "steps.cli-deps-ready.outputs.ready != 'true'");
    assert.equal(steps[build].if, `${preparesEngineSource} && inputs.build-profile != 'dts' && steps.engine-ready.outputs.ready != 'true' && inputs.generate-dts == 'true'`);
    for (const id of ['npm-cache', 'tools-cache', 'cli-deps-cache']) {
        const restore = steps.findIndex(step => step.id === id);
        const save = steps.findIndex(step => step.uses === 'actions/cache/save@v4' && step.with.key.includes(id === 'cli-deps-cache' ? 'cli-deps-cache' : id));
        assert.ok(restore >= 0 && restore < install);
        assert.ok(save > (id === 'tools-cache' ? build : install));
        assert.equal(steps[save].with.path, steps[restore].with.path);
        const cacheMiss = `steps.${id}.outputs.cache-hit != 'true'`;
        const expectedIf = id === 'tools-cache'
            ? `${preparesEngineSource} && inputs.build-profile != 'dts' && ${cacheMiss}`
            : id === 'cli-deps-cache'
                ? `${cacheMiss} || steps.cli-deps-ready.outputs.ready != 'true'`
                : cacheMiss;
        assert.equal(steps[save].if, expectedIf);
        if (id === 'tools-cache') assert.equal(steps[restore].if, "inputs.build-profile != 'dts'");
    }
    const toolsCache = steps.find(step => step.id === 'tools-cache');
    assert.equal(toolsCache.with['restore-keys'], undefined);
    for (const input of ['runner.os', 'runner.arch', 'MINIMAL_DOWNLOAD_TOOLS', 'workflow/download-tools.js']) {
        assert.ok(toolsCache.with.key.includes(input));
    }
});

test('only PR checks opt in to compiled engine reuse and supersede obsolete checks', () => {
    for (const file of ['pr-test', 'check-dts', 'daily-e2e', 'publish-cli', 'publish-dts']) {
        const workflow = yaml.load(fs.readFileSync(path.join(__dirname, '../.github/workflows', file + '.yml'), 'utf8'));
        const setups = Object.values(workflow.jobs).flatMap(job => job.steps ?? [])
            .filter(step => step.uses === './.github/actions/setup-env');
        assert.ok(setups.length, file);
        const pr = file === 'pr-test' || file === 'check-dts';
        for (const step of setups) assert.equal(step.with?.['cache-engine-compile'] === 'true', file === 'pr-test', file);
        if (!pr) continue;
        assert.equal(workflow.concurrency['cancel-in-progress'], true);
        assert.ok(workflow.concurrency.group.startsWith(file + '-'));
        assert.match(workflow.concurrency.group, /github.event.pull_request.number/);
        assert.match(workflow.concurrency.group, /github.run_id/);
        const gate = workflow.jobs['check-changes'] ?? workflow.jobs['check-dts'];
        for (const condition of [gate.if, workflow.concurrency.group]) {
            assert.ok(condition.includes("github.event.action != 'edited' || github.event.changes.title || github.event.changes.base"));
        }
    }
});

test('quick compilation cache is exact, validated and never skips the CLI build', () => {
    const action = yaml.load(fs.readFileSync(path.join(__dirname, '../.github/actions/setup-env/action.yml'), 'utf8'));
    assert.equal(action.inputs['cache-engine-compile'].default, 'false');
    const steps = action.runs.steps;
    const inputs = steps.find(step => step.id === 'engine-inputs');
    const restore = steps.find(step => step.id === 'engine-cache');
    const ready = steps.find(step => step.id === 'engine-ready');
    const hit = steps.find(step => step.run?.includes('npm run setup:cli -- --force') && !step.run.includes('--skip-dts'));
    const save = steps.find(step => step.with?.key?.includes('engine-cache.outputs.cache-primary-key'));
    const skipDts = steps.find(step => step.run === 'npm run setup:dev -- --force --skip-dts');
    const skipDtsCli = steps.find(step => step.run?.includes('npm run setup:cli -- --force --skip-dts'));
    assert.equal(inputs.if, "inputs.prepare-engine-source == 'true' && inputs.cache-engine-compile == 'true' && inputs.build-profile != 'dts'");
    assert.match(inputs.run, /packages\/engine rev-parse HEAD/);
    assert.match(inputs.run, /native\/external rev-parse HEAD/);
    assert.equal(restore.with['restore-keys'], undefined);
    for (const input of ['runner.os', 'runner.arch', 'outputs.node', 'outputs.revision', 'package-lock.json',
        'packages/engine/package-lock.json', 'packages/engine-compiler/src', 'workflow/compiler-engine.js']) {
        assert.ok(restore.with.key.includes(input), input);
    }
    assert.equal(ready.if, "steps.engine-cache.outputs.cache-hit == 'true'");
    assert.equal(hit.if, "inputs.build-profile != 'dts' && steps.engine-ready.outputs.ready == 'true' && inputs.generate-dts == 'true'");
    assert.equal(skipDts.if, "inputs.prepare-engine-source == 'true' && inputs.build-profile != 'dts' && steps.engine-ready.outputs.ready != 'true' && inputs.generate-dts != 'true'");
    assert.equal(skipDtsCli.if, "inputs.build-profile != 'dts' && steps.engine-ready.outputs.ready == 'true' && inputs.generate-dts != 'true'");
    const dtsBuild = steps.find(step => step.run?.includes('npx tsc -b') && step.run?.includes('workflow/prepare-dts.js'));
    assert.equal(dtsBuild.if, "inputs.prepare-engine-source == 'true' && inputs.build-profile == 'dts'");
    assert.match(dtsBuild.run, /node workflow\/build-cc-module\.js/);
    assert.equal(hit.env.COCOS_STRICT_TOOL_DOWNLOADS, 'true');
    assert.match(hit.run, /tsc -p packages\/engine-compiler[\s\S]+restore-engine-adapters\.cjs[\s\S]+npm run setup:cli -- --force/);
    assert.equal(save.with.path, restore.with.path);
    const order = [steps.find(step => step.run === 'npm run install:engine'), inputs, restore, ready,
        steps.find(step => step.run === 'npm run setup:dev -- --force'), hit, save].map(step => steps.indexOf(step));
    assert.ok(order.every((index, i) => index >= 0 && (!i || index > order[i - 1])));
});

test('engine source cache restores before fetch and saves after dependency installation', () => {
    const action = yaml.load(fs.readFileSync(path.join(__dirname, '../.github/actions/setup-env/action.yml'), 'utf8'));
    const steps = action.runs.steps;
    const restore = steps.find(step => step.id === 'engine-source-cache');
    const ready = steps.find(step => step.id === 'engine-source-ready');
    const fetch = steps.find(step => step.run?.includes('npm run update:repos'));
    const install = steps.find(step => step.run === 'npm run install:engine');
    const save = steps.find(step => step.with?.key?.includes('engine-source-cache.outputs.cache-primary-key'));
    assert.equal(restore.if, "inputs.prepare-engine-source == 'true'");
    assert.equal(restore.with.path, 'packages/engine');
    assert.equal(restore.with['restore-keys'], undefined);
    for (const input of ['runner.os', 'runner.arch', 'outputs.node', 'repo.json', 'workflow/update-repo.js', 'workflow/install-engine.js']) {
        assert.ok(restore.with.key.includes(input), input);
    }
    assert.equal(ready.if, "steps.engine-source-cache.outputs.cache-hit == 'true'");
    assert.match(ready.run, /engine-source-ready\.js/);
    assert.equal(install.if, "inputs.prepare-engine-source == 'true' && steps.engine-source-ready.outputs.ready != 'true'");
    assert.equal(save.with.path, restore.with.path);
    assert.equal(save.if, "inputs.prepare-engine-source == 'true' && steps.engine-source-cache.outputs.cache-hit != 'true'");
    const order = [restore, ready, fetch, install, save].map(step => steps.indexOf(step));
    assert.ok(order.every((index, i) => index >= 0 && (!i || index > order[i - 1])));
});

test('PR Test splits serial unit files across three shards', () => {
    const workflow = yaml.load(fs.readFileSync(path.join(__dirname, '../.github/workflows/pr-test.yml'), 'utf8'));
    const first = workflow.jobs['pr-test'].steps.find(step => step.run === 'npm run test:quiet -- --serial-shard=1/3 --exclude-isolated');
    const rest = workflow.jobs['pr-test-serial'].steps.find(step => step.run === 'npm run test:quiet -- --serial-only --serial-shard=${{ matrix.shard }}/3 --exclude-isolated');
    assert.ok(first);
    assert.ok(rest);
    assert.deepEqual(workflow.jobs['pr-test-serial'].strategy.matrix.os, ['windows-2022']);
    assert.deepEqual(workflow.jobs['pr-test-serial'].strategy.matrix.shard, [2, 3]);
    assert.equal(workflow.jobs['pr-test-serial'].needs, 'check-changes');
    assert.equal(workflow.jobs['pr-test-serial-macos']['runs-on'], 'macos-latest');
    assert.match(workflow.jobs['pr-test-serial-macos'].steps.find(step => step.name === 'Run serial unit tests').run, /--serial-shard=2\/3[\s\S]*--serial-shard=3\/3/);
    const setup = workflow.jobs['pr-test-serial'].steps.find(step => step.uses === './.github/actions/setup-env');
    assert.equal(setup.with['run-workflow-tests'], 'false');
    assert.equal(setup.with['generate-dts'], undefined);
    const mainSetup = workflow.jobs['pr-test'].steps.find(step => step.uses === './.github/actions/setup-env');
    assert.equal(mainSetup.with['generate-dts'], undefined);
    assert.equal(workflow.defaults.run.shell, 'bash');
    assert.equal(workflow.jobs['pr-test'].steps.some(step => step.name === 'Run E2E tests'), false);
    const e2e = workflow.jobs['pr-test-e2e'];
    assert.equal(e2e.needs, 'check-changes');
    assert.deepEqual(e2e.strategy.matrix.os, ['windows-2022', 'macos-latest']);
    assert.equal(e2e.steps.find(step => step.uses === './.github/actions/setup-env').with['generate-dts'], 'false');
    assert.equal(e2e.steps.find(step => step.uses === './.github/actions/setup-env').with['run-workflow-tests'], 'false');
    assert.ok(e2e.steps.some(step => step.name === 'Run E2E tests'));
    assert.ok(e2e.steps.some(step => step.name === 'Check E2E coverage'));
    assert.equal(e2e.steps.find(step => step.name === 'Run E2E tests').with['jest-args'], '--testPathIgnorePatterns=builder-desktop.e2e --testPathIgnorePatterns=builder-mobile.e2e --testPathIgnorePatterns=cli/build.e2e --testPathIgnorePatterns=build-windows.e2e');
    const builder = workflow.jobs['pr-test-e2e-builder'];
    assert.deepEqual(builder.strategy.matrix.include.map(entry => [entry.os, entry.platform]), [
        ['windows-2022', 'desktop'],
        ['windows-2022', 'mobile'],
        ['macos-latest', 'desktop-mobile'],
    ]);
    assert.equal(builder.steps.find(step => step.name === 'Run E2E tests').with['jest-args'], '${{ matrix.jest_args }}');
    assert.equal(workflow.jobs['pr-test-e2e-cli-build'].steps.find(step => step.name === 'Run E2E tests').with['jest-args'], '--testPathPattern=cli/build.e2e');
    assert.equal(workflow.jobs['pr-test-e2e-windows-build']['runs-on'], 'windows-2022');
    assert.equal(workflow.jobs['pr-test-e2e-windows-build'].steps.find(step => step.name === 'Run E2E tests').with['jest-args'], '--testPathPattern=build-windows.e2e');
    assert.ok(workflow.jobs['pr-test-checks'].steps.some(step => step.name === 'Restore simulator runtime'));
    const setupAction = yaml.load(fs.readFileSync(path.join(__dirname, '../.github/actions/setup-env/action.yml'), 'utf8'));
    assert.ok(setupAction.runs.steps.some(step => step.name === 'Restore engine library'));
    assert.ok(workflow.jobs['pr-test-serial'].steps.some(step => step.name === 'Save engine library'));
    assert.ok(workflow.jobs['pr-test-e2e'].steps.some(step => step.name === 'Save engine library'));
    assert.equal(workflow.jobs['pr-test-agent-install'].steps.find(step => step.name === 'Run agent install tests').run.includes('tests/agent-install-contracts.test.ts'), false);
    assert.equal(workflow.jobs['pr-test-agent-install'].steps.find(step => step.name === 'Run remaining agent install tests').if, "runner.os == 'macOS'");
    assert.equal(workflow.jobs['pr-test-agent-install'].steps.find(step => step.name === 'Run agent install tests').env.COCOS_TEST_CLI, 'dist');
    assert.equal(workflow.jobs['pr-test-agent-install-contracts']['runs-on'], 'windows-2022');
    assert.ok(workflow.jobs['pr-test-agent-install-contracts'].steps.some(step => step.run?.includes('tests/agent-install-contracts.test.ts')));
    assert.equal(workflow.jobs['pr-test-agent-install-contracts'].steps.find(step => step.name === 'Run agent install contract tests').env.COCOS_TEST_CLI, 'dist');
    assert.equal(workflow.jobs['pr-test-agent-install-contracts'].steps.some(step => step.run?.includes('client.test.cjs')), false);
    assert.ok(workflow.jobs['pr-test-agent-install-contracts'].steps.some(step => step.name === 'Save engine library'));
    assert.equal(workflow.jobs['pr-test-agent-install-web-client']['runs-on'], 'windows-2022');
    assert.ok(workflow.jobs['pr-test-agent-install-web-client'].steps.some(step => step.run?.includes('web-playtest/client.test.cjs')));
    assert.equal(workflow.jobs['pr-test-agent-install-web-client'].steps.find(step => step.name === 'Run agent install Web client tests').env.COCOS_TEST_CLI, 'dist');
    assert.ok(workflow.jobs['pr-test-agent-install-web-client'].steps.some(step => step.name === 'Save engine library'));
    assert.equal(workflow.jobs['pr-test-checks'].steps.find(step => step.uses === './.github/actions/setup-env').with['generate-dts'], undefined);
    assert.ok(workflow.jobs['pr-test-checks'].steps.some(step => step.run === 'npm run test:cli-components' || step.run?.includes('npm run test:cli-components')));
    assert.equal(workflow.jobs['pr-test'].steps.some(step => step.run?.includes('test:cli-components')), false);
});

test('PR checks skip documentation-only changes without dropping DTS verification', () => {
    const pr = yaml.load(fs.readFileSync(path.join(__dirname, '../.github/workflows/pr-test.yml'), 'utf8'));
    const dts = yaml.load(fs.readFileSync(path.join(__dirname, '../.github/workflows/check-dts.yml'), 'utf8'));
    assert.match(pr.jobs['check-changes'].steps.find(step => step.id === 'filter').run, /ci-pr-changes\.js --job pr-test/);
    assert.match(dts.jobs['check-changes'].steps.find(step => step.id === 'filter').run, /ci-pr-changes\.js --job check-dts/);
    assert.equal(dts.jobs['check-dts'].needs, 'check-changes');
    assert.match(dts.jobs['check-dts'].if, /needs\.check-changes\.outputs\.should_run == 'true'/);
});

test('a warm dev-cli cache must restore the runtime adapters before the CLI can use it', async t => {
    const { restoreEngineAdapters } = require('../.github/actions/setup-env/restore-engine-adapters.cjs');
    const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'cli-engine-hit-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const engine = path.join(root, 'packages/engine');
    const write = (name, content) => {
        fs.mkdirSync(path.dirname(name), { recursive: true });
        fs.writeFileSync(name, content);
    };
    const policy = require('../engine-compatibility.json');
    write(path.join(root, 'engine-compatibility.json'), JSON.stringify(policy));
    write(path.join(engine, 'package.json'), JSON.stringify({ version: '4.0.0' }));
    for (const file of Object.values(policy.requiredFiles).flat()) {
        if (!file.startsWith('bin/.editor/')) write(path.join(engine, file), '{}');
    }
    write(path.join(root, 'packages/engine-compiler/dist/core/compiler.js'), `
        const fs = require('node:fs');
        const path = require('node:path');
        exports.EngineCompiler = { create: engine => ({ async updateAdapter() {
            fs.mkdirSync(path.join(engine, 'bin/.editor'), { recursive: true });
            for (const name of ['web-adapter.js', 'engine-adapter.js']) {
                const file = path.join(engine, 'bin/adapter/nodejs', name);
                if (fs.existsSync(file)) fs.copyFileSync(file, path.join(engine, 'bin/.editor', name));
            }
        } }) };
    `);
    await assert.rejects(restoreEngineAdapters(root), /web-adapter\.js/);
    write(path.join(engine, 'bin/adapter/nodejs/web-adapter.js'), 'web');
    await assert.rejects(restoreEngineAdapters(root), /engine-adapter\.js/);
    write(path.join(engine, 'bin/adapter/nodejs/engine-adapter.js'), 'engine');
    await restoreEngineAdapters(root);
    assert.equal(fs.readFileSync(path.join(engine, 'bin/.editor/web-adapter.js'), 'utf8'), 'web');
    assert.equal(fs.readFileSync(path.join(engine, 'bin/.editor/engine-adapter.js'), 'utf8'), 'engine');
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
        assert.deepEqual(scripts(await runPostinstall({ COCOS_SKIP_POSTINSTALL_PREPARE: value })), [...preparation, './workflow/build-ts.js', './workflow/download-tools.js']);
    }
});
