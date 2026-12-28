import {
    cli, cliWithEnv, copyEngineResolver, createHash, dirname, docsDir, existsSync, expectLegacyTools, expectSamePath,
    fx, installedHashes, isAbsolute, join, legacyTools, mkdirSync, observedEngine, readdirSync, readFileSync,
    realpathSync, relative, renameSync, resolve, rmSync, root, run, runNode, seedLegacyInstall, seedLegacyTools,
    sep, setup, spawnSync, testEnvironment, toolDir, unpackedCli, useAgentInstallFixture, webTools, writeEngine,
    writeFileSync,
} from './agent-install-harness';

describe("agent-install-engine.test", () => {
    useAgentInstallFixture();

    it('discovers the running CLI and project engine without an installation or PATH shim', () => {
        rmSync(fx.sdk, { recursive: true });
        const { running, invoke } = unpackedCli();
        const engine = join(fx.dir, 'custom engine');
        writeEngine(engine);
        mkdirSync(join(fx.game, 'settings'));
        writeFileSync(join(fx.game, 'settings/cocos.config.json'), JSON.stringify({ engineSdk: { path: relative(fx.game, engine) } }));
        function inspect(...args: string[]) {
            const result = invoke('tools', ...args);
            if (result.status !== 0) throw new Error(result.stderr + result.stdout);
            return JSON.parse(result.stdout);
        }
        const { roots } = inspect('capabilities', '--project', fx.game, '--json', '--kind', 'feature');
        const { sources } = inspect('engine-update', 'sources').observed;
        expectSamePath(sources.cli.root, running);
        expectSamePath(sources.engine.root, engine);
        expectSamePath(roots.cli, running);
        expectSamePath(roots.engine, engine);
    }, 30_000);

    it('honors engineSdk.version over stale generated declarations during install, inspection and playtest', () => {
        const { running, invoke } = unpackedCli();
        const current = join(running, 'packages/engine');
        writeEngine(current);
        writeFileSync(join(current, 'package.json'), '{"name":"fixture-engine","version":"4.0.0-beta.4"}');
        const legacy = join(fx.dir, 'old all-in-one CLI');
        renameSync(fx.sdk, legacy);
        const old = join(legacy, 'packages/engine/bin/.declarations/cc.d.ts');
        mkdirSync(dirname(old), { recursive: true });
        writeFileSync(old, 'declare module "cc" {}');
        const wrapper = join(fx.game, 'temp/declarations');
        mkdirSync(wrapper, { recursive: true });
        writeFileSync(join(wrapper, 'cc.d.ts'), `/// <reference path="${relative(wrapper, old).split(sep).join('/')}"/>`);
        const config = join(fx.game, 'settings/cocos.config.json');
        mkdirSync(join(fx.game, 'settings'));
        const version = '4.0.0-beta.4';
        writeFileSync(config, JSON.stringify({ engineSdk: { version } }));
        const { resolveEngineSelection } = require(join(running, 'workflow/engine-path.js'));
        const expected = resolveEngineSelection(running, { projectRoot: fx.game, projectConfig: { version } });
        expectSamePath(expected.path, current);

        const inspect = () => invoke('tools', 'engine-update', 'sources');
        const initial = inspect();
        if (initial.status !== 0) throw new Error(initial.stderr + initial.stdout);
        expectSamePath(JSON.parse(initial.stdout).observed.sources.engine.root, expected.path);
        const install = invoke('agent', 'install');
        if (install.status !== 0) throw new Error(install.stderr + install.stdout);
        const sources = inspect();
        if (sources.status !== 0) throw new Error(sources.stderr + sources.stdout);
        const observed = JSON.parse(sources.stdout).observed.sources;
        expectSamePath(observed.cli.root, running);
        expectSamePath(observed.engine.root, expected.path);
        expect(observed.declarations.inside_engine).toBe(false);
        const preview = () => runNode('-e', { args: [`
            const { resolvePlaytestEngine } = require('./${toolDir}/scripts/engine-selection.cjs');
            console.log(JSON.stringify(resolvePlaytestEngine(process.cwd())));
        `] });
        const selected = preview();
        if (selected.status !== 0) throw new Error(selected.stderr + selected.stdout);
        const resolved = JSON.parse(selected.stdout);
        expectSamePath(resolved.sdk, running);
        expectSamePath(resolved.engine, expected.path);
        expect(resolved.selection.version).toBe(version);

        // A bad project pin must reach the CLI resolver, even when the stale declaration is usable.
        writeFileSync(config, JSON.stringify({ engineSdk: { version: '4.0.0-beta.3' } }));
        for (const result of [preview(), invoke('agent', 'install', '--upgrade')]) {
            expect(result.status).not.toBe(0);
            expect(result.stderr).toContain('engineSdk.version requires 4.0.0-beta.3');
        }
    }, 30_000);

    it('uses the project Engine SDK path with a split SDK and keeps explicit tool choices across upgrades', () => {
        rmSync(join(fx.sdk, 'packages/engine'), { recursive: true });
        copyEngineResolver(fx.sdk);
        const engine = join(fx.dir, 'separate engine');
        const other = join(fx.dir, 'updated engine');
        const environmentSdk = join(fx.dir, 'environment SDK A');
        const environmentEngine = join(environmentSdk, 'packages/engine');
        writeEngine(engine);
        writeEngine(other);
        writeEngine(environmentEngine);
        mkdirSync(join(environmentSdk, 'dist'));
        writeFileSync(join(environmentSdk, 'package.json'), '{"name":"cocos-cli","version":"0.0.0-env"}');
        writeFileSync(join(environmentSdk, 'dist/cli.js'), 'console.log(JSON.stringify({ builder: "environment SDK A" })); process.exitCode = 1;');
        mkdirSync(join(fx.game, 'settings'));
        const settings = join(fx.game, 'settings/cocos.config.json');
        const setEngine = (path: string) => writeFileSync(settings, JSON.stringify({ engineSdk: { path: relative(fx.game, path) } }));
        const importMap = join(realpathSync.native(fx.game), 'map.json');
        writeFileSync(importMap, JSON.stringify({ imports: { 'door-rules': './rules/main.mjs' } }));
        writeFileSync(join(fx.game, 'cocos.config.json'), JSON.stringify({
            engineSdk: { path: relative(fx.game, engine) }, script: { importMap },
        }));
        writeFileSync(settings, JSON.stringify({ engineSdk: { version: '4.0.0-beta.3' } }));

        const playwright = join(fx.dir, 'playwright.cjs');
        writeFileSync(playwright, 'throw new Error("unexpected browser launch");');
        writeFileSync(join(fx.sdk, 'dist/cli.js'), `
const { execFileSync } = require('node:child_process');
const { realpathSync } = require('node:fs');
const { join } = require('node:path');
const args = process.argv.slice(2);
const project = args[args.indexOf('--project') + 1];
const dependencies = join(project, 'node_modules');
const linkType = process.platform === 'win32' ? execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '(Get-Item -LiteralPath $env:COCOS_TEST_DEPENDENCIES).LinkType'], {
    encoding: 'utf8', env: { ...process.env, COCOS_TEST_DEPENDENCIES: dependencies },
}).trim() : null;
// Resolve the shadow project and its dependencies before the preview client removes it.
const { script } = require(join(project, 'cocos.config.json'));
require('node:assert/strict').equal(script.importMap, 'project://map.json');
require('node:assert/strict').equal(require(join(project, 'map.json')).imports['door-rules'], './rules/main.mjs');
console.log(JSON.stringify({ args, builder: 'project SDK B', shadowProject: realpathSync.native(project),
    shadowDependencies: realpathSync.native(dependencies), linkType,
    rule: require('node:fs').readFileSync(join(project, 'rules/door.mjs'), 'utf8') }));
process.exitCode = 1;
`);
        mkdirSync(join(fx.game, 'rules'));
        writeFileSync(join(fx.game, 'assets/door.ts'), "export * from 'door-rules';");
        writeFileSync(join(fx.game, 'rules/main.mjs'), "export * from './door.mjs';");
        writeFileSync(join(fx.game, 'rules/door.mjs'), 'export const open = true;');
        writeFileSync(join(fx.game, 'assets/Main.scene'), '[]');
        writeFileSync(join(fx.game, 'assets/Main.scene.meta'), '{"uuid":"a988ceee-d9be-11f1-a3ac-1f3225e85d57"}');
        writeFileSync(join(fx.game, 'settings/game-agent-playtest.json'), JSON.stringify({
            intent: 'Toggle the door',
            scene: 'assets/Main.scene',
            steps: [{
                requirement: 'Toggle the door', inputs: [{ key: 'KeyX' }],
                observe: { node: 'Door', field: 'open' }, before: false, after: true,
            }],
        }));
        const env = {
            COCOS_AGENT_SDK: environmentSdk,
            COCOS_AGENT_NODE: join(fx.dir, 'deleted-node'),
            PLAYWRIGHT_MODULE: join(fx.dir, 'deleted-playwright'),
            CHROME_BIN: join(fx.dir, 'deleted-chrome'),
        };
        function conflictingEnvironment(...args: string[]) {
            const result = cliWithEnv(fx.game, env, ...args);
            if (result.status !== 0) throw new Error(result.stderr + result.stdout);
            return result.stdout;
        }
        function sources(...args: string[]) {
            return JSON.parse(conflictingEnvironment('tools', 'engine-update', 'sources', ...args)).observed.sources;
        }
        expectSamePath(sources().cli.root, environmentSdk);

        const installed = run(fx.game, '--playwright', playwright);
        if (installed.status !== 0) throw new Error(installed.stderr + installed.stdout);
        expectSamePath(observedEngine(), engine);
        const preview = runNode(`${webTools}/bench-preview.cjs`);
        const receipt = JSON.parse(preview.stdout);
        expect(receipt.stage).toBe('build');
        const { args, shadowProject, shadowDependencies, linkType, rule } = JSON.parse(readFileSync(join(fx.game, receipt.evidence), 'utf8'));
        expect(rule).toBe('export const open = true;');
        expect(JSON.parse(readFileSync(join(fx.game, 'cocos.config.json'), 'utf8')).script.importMap).toBe(importMap);
        expect(args.slice(0, 4)).toEqual(['--engine-path', expect.any(String), 'build', '--project']);
        expectSamePath(args[1], engine);
        expect(isAbsolute(args[4])).toBe(true);
        expect(shadowProject).not.toBe(realpathSync.native(fx.game));
        expect(existsSync(shadowProject)).toBe(false);
        expectSamePath(shadowDependencies, join(fx.game, 'node_modules'));
        if (process.platform === 'win32') {
            expect(linkType).toBe('Junction');
        }

        // A per-command selection overrides the project without rebinding future runs.
        function verifyOverride() {
            const result = cliWithEnv(fx.game, { COCOS_ENGINE_ROOT: engine },
                '--engine-path', relative(fx.game, other), 'tools', 'playtest');
            const selected = JSON.parse(result.stdout);
            expect(selected).toMatchObject({ stage: 'build', build_exit_code: 1, reused: false });
            expectSamePath(selected.engine, other);
            const log = JSON.parse(readFileSync(join(fx.game, selected.build_evidence), 'utf8'));
            expect(log.args.slice(0, 4)).toEqual(['--engine-path', expect.any(String), 'build', '--project']);
            expectSamePath(log.args[1], other);
            expectSamePath(observedEngine(), engine);
        }
        verifyOverride();

        // The first install saved the current Node as a fallback, so an environment override still applies.
        const unpinned = runNode(`${webTools}/bench-preview.cjs`, { env });
        expect(JSON.parse(unpinned.stdout)).toMatchObject({ stage: 'setup', diagnostic: expect.stringContaining('--node') });

        conflictingEnvironment('agent', 'install', '--sdk', fx.sdk, '--with-browser', '--node', process.execPath,
            '--playwright', playwright, '--chrome', process.execPath);
        // A one-off inspection may use another SDK without changing the project's binding.
        expectSamePath(sources('--cli', environmentSdk).cli.root, environmentSdk);
        const { roots: capabilities } = JSON.parse(conflictingEnvironment(
            'tools', 'capabilities', '--project', fx.game, '--json', '--kind', 'feature',
        ));
        conflictingEnvironment('tools', 'engine-update', '--auto', 'check');
        const pinnedSources = sources();
        const pinnedPreview = runNode(`${webTools}/bench-preview.cjs`, { env });
        const pinnedReceipt = JSON.parse(pinnedPreview.stdout);
        expect(pinnedReceipt).toMatchObject({ stage: 'build', build_exit_code: 1 });
        expect(pinnedReceipt.evidence).not.toBe(receipt.evidence);
        const { builder } = JSON.parse(readFileSync(join(fx.game, pinnedReceipt.evidence), 'utf8'));

        conflictingEnvironment('agent', 'install', '--upgrade', '--with-browser');
        const upgradedSources = sources();
        expect({
            capabilitiesSdk: realpathSync.native(capabilities.cli),
            capabilitiesEngine: realpathSync.native(capabilities.engine),
            learningSdk: realpathSync.native(pinnedSources.cli.root),
            learningEngine: realpathSync.native(pinnedSources.engine.root),
            previewSdk: realpathSync.native(pinnedReceipt.sdk),
            previewEngine: realpathSync.native(pinnedReceipt.engine),
            builder,
            upgradedSdk: realpathSync.native(upgradedSources.cli.root),
            upgradedEngine: realpathSync.native(upgradedSources.engine.root),
        }).toEqual({
            capabilitiesSdk: realpathSync.native(fx.sdk),
            capabilitiesEngine: realpathSync.native(engine),
            learningSdk: realpathSync.native(fx.sdk),
            learningEngine: realpathSync.native(engine),
            previewSdk: realpathSync.native(fx.sdk),
            previewEngine: realpathSync.native(engine),
            builder: 'project SDK B',
            upgradedSdk: realpathSync.native(fx.sdk),
            upgradedEngine: realpathSync.native(engine),
        });

        setEngine(other);
        expectSamePath(observedEngine(), other);

        const override = run(fx.dir, '--project', fx.game, '--engine-path', engine);
        if (override.status !== 0) throw new Error(override.stderr + override.stdout);
        expectSamePath(observedEngine(), engine);
        verifyOverride();

        // A pre-upgrade pinned client cannot acknowledge the override, including on --serve.
        const old = 'throw new Error("old launcher should not run");';
        writeFileSync(join(fx.game, webTools, 'bench-preview.cjs'), old);
        writeFileSync(join(fx.game, '.cocos-agent/preview-client.sha256'), createHash('sha256').update(old).digest('hex'));
        const stale = cli(fx.game, '--engine-path', other, 'tools', 'playtest', '--serve');
        expect(stale.status).toBe(2);
        expect(JSON.parse(stale.stdout)).toMatchObject({ status: 'UNVERIFIED', diagnostic: expect.stringContaining('--upgrade') });
    }, 60_000);

    it('retains the learned engine baseline and applies an approved incremental update', () => {
        const engine = join(fx.dir, 'learning engine');
        writeEngine(engine);
        const effect = join(engine, 'editor/assets/default_file_content/effect/example.effect');
        mkdirSync(resolve(effect, '..'), { recursive: true });
        writeFileSync(effect, 'first version\n');

        function learn(...args: string[]) {
            const result = cli(fx.game, 'tools', 'engine-update', ...args);
            if (result.status !== 0) throw new Error(result.stderr + result.stdout);
            return result.stdout;
        }

        const first = learn('--engine', engine, 'check', '--dates');
        expect(first).toMatch(/^FIRST \w+/);
        expect(first).toContain('SOURCE_DATE engine');
        const baseline = first.split(/\s+/)[1];
        learn('begin', baseline);
        expect(learn('register', baseline)).toContain(`CURRENT ${baseline}`);
        expect(learn('check')).toContain(`CURRENT ${baseline}`);

        writeFileSync(effect, 'second version\n');
        const update = learn('check', '--dates');
        expect(update).toMatch(/^UPDATE \w+ effect\b/);
        const revision = update.split(/\s+/)[1];
        expect(revision).not.toBe(baseline);
        const changedPath = 'engine/editor/assets/default_file_content/effect/example.effect';
        expect(learn('plan', '--area', 'effect')).toContain(`M ${changedPath}`);
        expect(learn('diff', '--file', changedPath)).toContain('+second version');
        const report = join(fx.dir, 'learning-report.json');
        writeFileSync(report, JSON.stringify({ effect: {
            usage: 'Use the second Effect example', evidence: changedPath,
            paths: [changedPath], verification: 'Read the observed fixture change',
        } }));
        expect(cli(fx.game, 'tools', 'engine-update', 'apply', revision, '--report', report).status).toBe(1);
        learn('begin', revision);
        expect(learn('apply', revision, '--report', report)).toContain(`CURRENT ${revision}`);
        expect(learn('notes', '--area', 'effect')).toContain('Use the second Effect example');
        expect(learn('check')).toContain(`CURRENT ${revision}`);
    }, 60_000);
});
