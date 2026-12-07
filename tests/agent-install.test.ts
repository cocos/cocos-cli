import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';

const root = resolve(__dirname, '..');

describe('cocos agent install', () => {
    let dir: string;
    let game: string;
    let sdk: string;

    function testEnvironment() {
        const env: NodeJS.ProcessEnv = { ...process.env, HOME: dir, USERPROFILE: dir, XDG_CONFIG_HOME: dir,
            LOCALAPPDATA: dir, TSX_TSCONFIG_PATH: join(root, 'tsconfig.json') };
        delete env.COCOS_AGENT_SDK;
        delete env.COCOS_CLI_ROOT;
        delete env.COCOS_ENGINE_ROOT;
        return env;
    }

    function run(cwd: string, ...args: string[]) {
        return spawnSync(process.execPath, [
            '--require', require.resolve('tsx/cjs'), join(root, 'src/cli.ts'), 'agent', 'install', ...args,
        ], { cwd, env: testEnvironment(), encoding: 'utf8' });
    }

    function writeEngine(engine: string) {
        mkdirSync(engine, { recursive: true });
        writeFileSync(join(engine, 'package.json'), '{"name":"fixture-engine","version":"4.0.0-beta.3"}');
        writeFileSync(join(engine, 'cc.config.json'), '{}');
    }

    function runPython(script: string, ...args: string[]) {
        const launchers = process.platform === 'win32' ? [['py', '-3'], ['python']] : [['python3']];
        for (const [command, ...prefix] of launchers) {
            const result = spawnSync(command, [...prefix, '-B', script, ...args], {
                cwd: game, env: testEnvironment(), encoding: 'utf8',
            });
            if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') continue;
            return result;
        }
        throw new Error('Python 3 is required for the Agent integration tests.');
    }

    function observedEngine(): string {
        const result = runPython('docs/game-agent/cocos-game-development/scripts/engine_update.py', 'sources');
        if (result.status !== 0) throw new Error(result.stderr + result.stdout);
        return JSON.parse(result.stdout).observed.sources.engine.root;
    }

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'cocos-cli-agent-'));
        game = join(dir, 'game with spaces');
        mkdirSync(join(game, 'assets'), { recursive: true });
        writeFileSync(join(game, 'package.json'), JSON.stringify({ pink: { from: 'pink' } }));
        sdk = join(game, 'node_modules/cocos-cli');
        mkdirSync(join(sdk, 'dist'), { recursive: true });
        writeFileSync(join(sdk, 'package.json'), '{"name":"cocos-cli","version":"0.0.0-test"}');
        writeFileSync(join(sdk, 'dist/cli.js'), '');
        writeEngine(join(sdk, 'packages/engine'));
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    it('imports the bundled release into the current game and preserves developer edits on upgrade', () => {
        const first = run(game);
        if (first.status !== 0) throw new Error(first.stderr + first.stdout);
        const guide = join(game, 'docs/game-agent/cocos-game-development/GUIDE.md');
        expect(existsSync(join(game, 'AGENTS.md'))).toBe(true);
        expect(existsSync(join(game, 'bench-preview.py'))).toBe(true);
        expect(existsSync(join(game, '.github/hooks/cocos-game-development-preview.json'))).toBe(true);
        expect(readFileSync(guide, 'utf8')).toContain('Cocos');
        writeFileSync(guide, 'My project guidance\n');

        const second = run(dir, '--project', game, '--upgrade');
        if (second.status !== 0) throw new Error(second.stderr + second.stdout);
        expect(readFileSync(guide, 'utf8')).toBe('My project guidance\n');
    }, 30_000);

    it('requires an explicit choice before registering an existing preview command', () => {
        const preview = join(game, 'bench-preview.py');
        writeFileSync(preview, 'print("custom preview")\n');
        expect(run(game).status).not.toBe(0);
        const accepted = run(game, '--use-project-preview');
        if (accepted.status !== 0) throw new Error(accepted.stderr + accepted.stdout);
        expect(readFileSync(preview, 'utf8')).toBe('print("custom preview")\n');
        expect(existsSync(join(game, '.cocos-agent/preview-client.sha256'))).toBe(true);
    }, 30_000);

    it('uses the project Engine SDK path with a split SDK and detects a later change', () => {
        rmSync(join(sdk, 'packages/engine'), { recursive: true });
        mkdirSync(join(sdk, 'workflow'));
        copyFileSync(join(root, 'workflow/engine-path.js'), join(sdk, 'workflow/engine-path.js'));
        const engine = join(dir, 'separate engine');
        const other = join(dir, 'updated engine');
        writeEngine(engine);
        writeEngine(other);
        mkdirSync(join(game, 'settings'));
        const settings = join(game, 'settings/cocos.config.json');
        const setEngine = (path: string) => writeFileSync(settings, JSON.stringify({ engineSdk: { path: relative(game, path) } }));
        setEngine(engine);

        const playwright = join(dir, 'playwright.cjs');
        writeFileSync(playwright, 'throw new Error("unexpected browser launch");');
        writeFileSync(join(sdk, 'dist/cli.js'), 'console.log(JSON.stringify(process.argv.slice(2))); process.exitCode = 1;');
        writeFileSync(join(game, 'assets/Main.scene'), '[]');
        writeFileSync(join(game, 'assets/Main.scene.meta'), '{"uuid":"a988ceee-d9be-11f1-a3ac-1f3225e85d57"}');
        writeFileSync(join(game, 'settings/game-agent-playtest.json'), JSON.stringify({
            intent: 'Toggle the door',
            scene: 'assets/Main.scene',
            steps: [{
                requirement: 'Toggle the door', inputs: [{ key: 'KeyX' }],
                observe: { node: 'Door', field: 'open' }, before: false, after: true,
            }],
        }));
        const installed = run(game, '--playwright', playwright);
        if (installed.status !== 0) throw new Error(installed.stderr + installed.stdout);
        expect(observedEngine()).toBe(realpathSync(engine));
        const preview = runPython('bench-preview.py');
        const receipt = JSON.parse(preview.stdout);
        expect(receipt.stage).toBe('build');
        const buildArgs = JSON.parse(readFileSync(join(game, receipt.evidence), 'utf8'));
        expect(buildArgs.slice(0, 3)).toEqual(['--engine-path', realpathSync(engine), 'build']);
        expect(buildArgs[buildArgs.indexOf('--project') + 1]).not.toBe(realpathSync(game));

        setEngine(other);
        expect(observedEngine()).toBe(realpathSync(other));

        const override = run(dir, '--project', game, '--engine-path', engine);
        if (override.status !== 0) throw new Error(override.stderr + override.stdout);
        expect(observedEngine()).toBe(realpathSync(engine));
    }, 30_000);

    it('returns a nonzero exit status for a non-game and leaves it untouched', () => {
        expect(run(dir).status).not.toBe(0);
        expect(existsSync(join(dir, 'AGENTS.md'))).toBe(false);
    }, 15_000);
});
