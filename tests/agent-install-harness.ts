import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const root = resolve(__dirname, '..');
export const toolDir = 'tools/cocos-game-development';
export const webTools = `${toolDir}/web-playtest`;
export const docsDir = 'docs/game-agent/cocos-game-development';

export const fx = { dir: '', game: '', sdk: '' };

    function testEnvironment() {
        const env: NodeJS.ProcessEnv = { ...process.env, HOME: fx.dir, USERPROFILE: fx.dir, XDG_CONFIG_HOME: fx.dir,
            LOCALAPPDATA: fx.dir, TSX_TSCONFIG_PATH: join(root, 'tsconfig.json') };
        delete env.COCOS_AGENT_SDK;
        delete env.COCOS_CLI_ROOT;
        delete env.COCOS_ENGINE_ROOT;
        return env;
    }

    function cli(cwd: string, ...args: string[]) {
        return cliWithEnv(cwd, {}, ...args);
    }

    function useBuiltCli() {
        return process.env.COCOS_TEST_CLI === 'dist' && existsSync(join(root, 'dist/cli.js'));
    }

    function cliArgs(...args: string[]) {
        return useBuiltCli()
            ? [join(root, 'dist/cli.js'), ...args]
            : ['--require', require.resolve('tsx/cjs'), join(root, 'src/cli.ts'), ...args];
    }

    function cliWithEnv(cwd: string, overrides: NodeJS.ProcessEnv, ...args: string[]) {
        return spawnSync(process.execPath, cliArgs(...args), {
            cwd, env: { ...testEnvironment(), ...overrides }, encoding: 'utf8',
        });
    }

    function run(cwd: string, ...args: string[]) {
        return cli(cwd, 'agent', 'install', ...args);
    }

    function writeEngine(engine: string) {
        mkdirSync(engine, { recursive: true });
        writeFileSync(join(engine, 'package.json'), '{"name":"fixture-engine","version":"4.0.0-beta.3"}');
        writeFileSync(join(engine, 'cc.config.json'), '{}');
    }

    function copyEngineResolver(target: string) {
        mkdirSync(join(target, 'workflow'), { recursive: true });
        for (const name of ['engine-path.js', 'engine-parts.js']) {
            copyFileSync(join(root, 'workflow', name), join(target, 'workflow', name));
        }
    }

    function runNode(script: string, options: { args?: string[]; input?: string; env?: NodeJS.ProcessEnv } = {}) {
        const { args = [], input, env } = options;
        return spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', script, ...args], {
            cwd: fx.game, env: { ...testEnvironment(), ...env }, encoding: 'utf8', input,
        });
    }

    // Exercise repeated upgrade preflights without booting the entire CLI for each conflict.
    function setup(...args: string[]) {
        return runNode(join(root, 'static/game-tools/cocos-game-development/setup.cjs'), { args: ['--sdk', fx.sdk, ...args] });
    }

    function observedEngine(): string {
        const result = runNode(`${toolDir}/scripts/engine-update.cjs`, { args: ['sources'] });
        if (result.status !== 0) throw new Error(result.stderr + result.stdout);
        return JSON.parse(result.stdout).observed.sources.engine.root;
    }

    function expectSamePath(actual: string, expected: string) {
        expect(isAbsolute(actual)).toBe(true);
        expect(realpathSync.native(actual)).toBe(realpathSync.native(expected));
    }

    const legacyTools = {
        'scripts/engine_update.py': 'from engine_sources import version\n',
        'scripts/engine_sources.py': 'version = "test"\n',
    };

    function seedLegacyTools(folder: string) {
        mkdirSync(join(folder, 'scripts'), { recursive: true });
        return Object.fromEntries(Object.entries(legacyTools).map(([name, text]) => {
            writeFileSync(join(folder, name), text);
            return [name, createHash('sha256').update(text).digest('hex')];
        }));
    }

    function expectLegacyTools(folder: string) {
        for (const [name, text] of Object.entries(legacyTools)) expect(readFileSync(join(folder, name), 'utf8')).toBe(text);
    }

    function seedLegacyInstall() {
        const knowledge = join(fx.game, docsDir);
        const runtime = join(fx.game, toolDir);
        const files = seedLegacyTools(knowledge);
        seedLegacyTools(runtime);
        const record = { format: 1, skill: 'cocos-game-development', files };
        writeFileSync(join(knowledge, '.cocos-game-development-install.json'), JSON.stringify(record));
        mkdirSync(join(fx.game, '.cocos-agent'), { recursive: true });
        writeFileSync(join(fx.game, '.cocos-agent/tools-install.json'), JSON.stringify({ ...record, layout: toolDir }));
        return { knowledge, runtime, files };
    }

    function installedHashes(name: 'skill' | 'tools') {
        return JSON.parse(readFileSync(join(fx.game, '.cocos-agent', `${name}-install.json`), 'utf8')).files;
    }


    function unpackedCli() {
        const running = join(fx.dir, 'unpacked CLI');
        copyEngineResolver(running);
        for (const folder of ['static/game-tools/cocos-game-development', 'static/game-agent/cocos-game-development']) {
            cpSync(join(root, folder), join(running, folder), { recursive: true });
        }
        writeFileSync(join(running, 'package.json'), '{"name":"cocos-cli","version":"0.0.0-test"}');
        mkdirSync(join(running, 'dist'));
        const entry = join(running, 'dist/cli.js');
        // Run the real command registry with a small unpacked SDK in place of the development checkout.
        const built = useBuiltCli();
        writeFileSync(entry, built ? `
            require(${JSON.stringify(join(root, 'dist/global.js'))}).GlobalPaths.workspace = require('node:path').resolve(__dirname, '..');
            require(${JSON.stringify(join(root, 'dist/cli.js'))});
        ` : `
            require(${JSON.stringify(join(root, 'src/global.ts'))}).GlobalPaths.workspace = require('node:path').resolve(__dirname, '..');
            require(${JSON.stringify(join(root, 'src/cli.ts'))});
        `);
        const invoke = (...args: string[]) => spawnSync(process.execPath, built ? [entry, ...args] : ['--require', require.resolve('tsx/cjs'), entry, ...args], {
            cwd: fx.game, env: { ...testEnvironment(), PATH: '' }, encoding: 'utf8',
        });
        return { running, invoke };
    }

export function useAgentInstallFixture() {
    beforeEach(() => {
        fx.dir = mkdtempSync(join(tmpdir(), 'cocos-cli-agent-'));
        fx.game = join(fx.dir, 'game with spaces');
        mkdirSync(join(fx.game, 'assets'), { recursive: true });
        writeFileSync(join(fx.game, 'package.json'), JSON.stringify({ pink: { from: 'pink' } }));
        fx.sdk = join(fx.game, 'node_modules/cocos-cli');
        mkdirSync(join(fx.sdk, 'dist'), { recursive: true });
        writeFileSync(join(fx.sdk, 'package.json'), '{"name":"cocos-cli","version":"0.0.0-test"}');
        writeFileSync(join(fx.sdk, 'dist/cli.js'), '');
        writeEngine(join(fx.sdk, 'packages/engine'));
    });
    afterEach(() => rmSync(fx.dir, { recursive: true, force: true }));
}

export {
    spawnSync, createHash, copyFileSync, cpSync, existsSync, mkdtempSync, mkdirSync, readdirSync,
    readFileSync, realpathSync, renameSync, rmSync, writeFileSync, tmpdir, dirname, isAbsolute,
    join, relative, resolve, sep, testEnvironment, cli, cliWithEnv, run, writeEngine, copyEngineResolver,
    runNode, setup, observedEngine, expectSamePath, legacyTools, seedLegacyTools, expectLegacyTools,
    seedLegacyInstall, installedHashes, unpackedCli,
};
