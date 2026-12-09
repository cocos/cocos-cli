import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';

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

    function runPython(script: string, options: { args?: string[]; input?: string } = {}) {
        const { args = [], input } = options;
        const launchers = process.platform === 'win32' ? [['py', '-3'], ['python']] : [['python3']];
        for (const [command, ...prefix] of launchers) {
            const result = spawnSync(command, [...prefix, '-X', 'utf8', '-B', script, ...args], {
                cwd: game, env: testEnvironment(), encoding: 'utf8', input,
            });
            if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') continue;
            return result;
        }
        throw new Error('Python 3 is required for the Agent integration tests.');
    }

    function observedEngine(): string {
        const result = runPython('docs/game-agent/cocos-game-development/scripts/engine_update.py', { args: ['sources'] });
        if (result.status !== 0) throw new Error(result.stderr + result.stdout);
        return JSON.parse(result.stdout).observed.sources.engine.root;
    }

    function expectSameDirectory(actual: string, expected: string) {
        expect(isAbsolute(actual)).toBe(true);
        expect(realpathSync.native(actual)).toBe(realpathSync.native(expected));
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

    it('preserves a native model failure and keeps playtest binding in the Agent instructions', () => {
        const installed = run(game);
        if (installed.status !== 0) throw new Error(installed.stderr + installed.stdout);
        const sessionId = 'installed-preview-hook';
        const transcriptDir = join(dir, 'transcripts');
        const transcript = join(transcriptDir, `${sessionId}.jsonl`);
        mkdirSync(transcriptDir);

        function hook(event: object) {
            const input = JSON.stringify({ cwd: game, session_id: sessionId, ...event });
            const result = runPython('.cocos-agent/web-request.py', { input });
            if (result.status !== 0) throw new Error(result.stderr + result.stdout);
            return JSON.parse(result.stdout);
        }

        const start = hook({ hook_event_name: 'UserPromptSubmit', prompt: 'Create a game' });
        const requestId = start.hookSpecificOutput.additionalContext.match(/web-request\.py bind ([a-f0-9]{32})/)?.[1];
        expect(requestId).toBeDefined();

        const now = Date.now() + 10;
        const timestamp = (offset: number) => new Date(now + offset).toISOString();
        const header = {
            type: 'session.start',
            data: { version: 1, producer: 'copilot-agent', sessionId },
        };
        const turn = { turnId: 'current-turn' };
        const turnStart = { type: 'assistant.turn_start', timestamp: timestamp(0), data: turn };
        const turnEnd = { type: 'assistant.turn_end', timestamp: timestamp(2), data: turn };
        const stop = { hook_event_name: 'Stop', timestamp: timestamp(3), transcript_path: transcript };
        const writeTranscript = (events: object[]) => {
            writeFileSync(transcript, events.map(event => JSON.stringify(event)).join('\n') + '\n');
        };

        writeTranscript([header, turnStart, turnEnd]);
        expect(hook(stop)).toEqual({});

        writeTranscript([header, turnStart, { type: 'assistant.message', timestamp: timestamp(1) }, turnEnd]);
        const pending = hook(stop).hookSpecificOutput;
        expect(pending.decision).toBe('block');
        expect(pending.reason).toContain('UNVERIFIED');
        expect(pending.reason).not.toContain('bind');
        expect(pending.reason).not.toContain(requestId);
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
        writeFileSync(join(sdk, 'dist/cli.js'), `
const { realpathSync } = require('node:fs');
const args = process.argv.slice(2);
const project = args[args.indexOf('--project') + 1];
// Resolve the shadow project before the preview client removes it.
console.log(JSON.stringify({ args, shadowProject: realpathSync.native(project) }));
process.exitCode = 1;
`);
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
        expectSameDirectory(observedEngine(), engine);
        const preview = runPython('bench-preview.py');
        const receipt = JSON.parse(preview.stdout);
        expect(receipt.stage).toBe('build');
        const { args, shadowProject } = JSON.parse(readFileSync(join(game, receipt.evidence), 'utf8'));
        expect(args.slice(0, 4)).toEqual(['--engine-path', expect.any(String), 'build', '--project']);
        expectSameDirectory(args[1], engine);
        expect(isAbsolute(args[4])).toBe(true);
        expect(shadowProject).not.toBe(realpathSync.native(game));

        setEngine(other);
        expectSameDirectory(observedEngine(), other);

        const override = run(dir, '--project', game, '--engine-path', engine);
        if (override.status !== 0) throw new Error(override.stderr + override.stdout);
        expectSameDirectory(observedEngine(), engine);
    }, 30_000);

    it('returns a nonzero exit status for a non-game and leaves it untouched', () => {
        expect(run(dir).status).not.toBe(0);
        expect(existsSync(join(dir, 'AGENTS.md'))).toBe(false);
    }, 15_000);
});
