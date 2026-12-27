import {
    cli, cliWithEnv, copyEngineResolver, createHash, docsDir, existsSync, expectLegacyTools, expectSamePath,
    fx, installedHashes, isAbsolute, join, legacyTools, mkdirSync, observedEngine, readdirSync, readFileSync,
    realpathSync, relative, renameSync, resolve, rmSync, root, run, runNode, seedLegacyInstall, seedLegacyTools,
    sep, setup, spawnSync, testEnvironment, toolDir, unpackedCli, useAgentInstallFixture, webTools, writeEngine,
    writeFileSync,
} from './agent-install-harness';

describe("agent-install-preview.test", () => {
    useAgentInstallFixture();

    it('requires an explicit choice before registering an existing preview command', () => {
        const preview = join(fx.game, 'bench-preview.cjs');
        writeFileSync(preview, 'console.log("custom preview");\n');
        expect(run(fx.game).status).not.toBe(0);
        const accepted = run(fx.game, '--use-project-preview');
        if (accepted.status !== 0) throw new Error(accepted.stderr + accepted.stdout);
        expect(readFileSync(preview, 'utf8')).toBe('console.log("custom preview");\n');
        expect(existsSync(join(fx.game, '.cocos-agent/preview-client.sha256'))).toBe(true);
    }, 30_000);

    it.each(['custom.json', 'cocos-game-development-preview.json'])('preflights conflicting %s before installing a project preview', name => {
        const preview = join(fx.game, 'bench-preview.cjs');
        const hooks = join(fx.game, '.github/hooks');
        const file = join(hooks, name);
        const original = JSON.stringify({ hooks: { Stop: [{ command: 'node preview/web-request.cjs' }] } });
        mkdirSync(hooks, { recursive: true });
        writeFileSync(file, original);
        writeFileSync(preview, 'console.log("custom preview");');
        const before = readdirSync(fx.dir, { recursive: true }).sort();
        const rejected = run(fx.game, '--use-project-preview', '--sdk', fx.sdk);
        expect(rejected.status).not.toBe(0);
        expect(rejected.stderr).toContain(name);
        expect(readdirSync(fx.dir, { recursive: true }).sort()).toEqual(before);
        expect(readFileSync(file, 'utf8')).toBe(original);
        expect(readFileSync(preview, 'utf8')).toBe('console.log("custom preview");');
    }, 30_000);

    it('re-approves an edited project preview only with explicit upgrade and a managed hook', () => {
        const preview = join(fx.game, 'bench-preview.cjs');
        const pin = join(fx.game, '.cocos-agent/preview-client.sha256');
        const hook = join(fx.game, '.github/hooks/cocos-game-development-preview.json');
        function script(diagnostic: string) {
            const receipt = JSON.stringify({ status: 'UNVERIFIED', exit_code: 2, stage: 'plan', diagnostic });
            return `console.log(${JSON.stringify(receipt)});\nprocess.exitCode = 2;\n`;
        }
        writeFileSync(preview, script('initial preview'));
        const registered = run(fx.game, '--use-project-preview');
        if (registered.status !== 0) throw new Error(registered.stderr + registered.stdout);
        const originalPin = readFileSync(pin, 'utf8');
        const edited = script('edited preview');
        writeFileSync(preview, edited);

        for (const flag of ['--upgrade', '--use-project-preview']) {
            expect(run(fx.game, flag).status).not.toBe(0);
            expect(readFileSync(pin, 'utf8')).toBe(originalPin);
        }
        const accepted = run(fx.game, '--upgrade', '--use-project-preview');
        if (accepted.status !== 0) throw new Error(accepted.stderr + accepted.stdout);
        const approved = `${createHash('sha256').update(edited).digest('hex')}\n`;
        expect(readFileSync(pin, 'utf8')).toBe(approved);
        const executed = cli(fx.game, 'tools', 'playtest');
        expect(executed.status).toBe(2);
        expect(JSON.parse(executed.stdout)).toMatchObject({ diagnostic: 'edited preview' });

        const localHook = { ...JSON.parse(readFileSync(hook, 'utf8')), owner: 'team' };
        const localHookText = JSON.stringify(localHook);
        writeFileSync(hook, localHookText);
        const localEdit = 'console.log("local preview edit");\n';
        writeFileSync(preview, localEdit);
        expect(run(fx.game, '--upgrade', '--use-project-preview').status).not.toBe(0);
        expect(readFileSync(pin, 'utf8')).toBe(approved);
        expect(readFileSync(hook, 'utf8')).toBe(localHookText);
        expect(readFileSync(preview, 'utf8')).toBe(localEdit);
    }, 30_000);

    it('prepares browser tools and records overrides for a project-owned preview', () => {
        const preview = join(fx.game, 'bench-preview.mjs');
        const original = 'console.log("custom preview");\n';
        const playwright = join(fx.dir, 'playwright.cjs');
        const hook = join(fx.game, '.github/hooks/cocos-game-development-preview.json');
        const profileDir = process.platform === 'darwin'
            ? join(fx.dir, 'Library/Application Support/cocos-game-agent/projects')
            : join(fx.dir, 'cocos-game-agent/projects');
        writeFileSync(preview, original);
        writeFileSync(playwright, 'throw new Error("browser preparation should only resolve this fixture");');

        const missing = run(fx.game, '--use-project-preview', '--with-browser', '--node', process.execPath,
            '--playwright', 'missing-playwright-agent-install-fixture');
        expect(missing.status).not.toBe(0);
        expect(missing.stderr).toContain('missing-playwright-agent-install-fixture');
        expect(existsSync(hook)).toBe(false);
        expect(existsSync(profileDir)).toBe(false);

        const installed = run(fx.game, '--use-project-preview', '--with-browser', '--node', process.execPath,
            '--playwright', playwright, '--chrome', process.execPath);
        if (installed.status !== 0) throw new Error(installed.stderr + installed.stdout);
        expect(installed.stdout).toContain('bench-preview.mjs');
        expect(existsSync(hook)).toBe(true);
        expect(readFileSync(preview, 'utf8')).toBe(original);
        const filenames = readdirSync(profileDir);
        expect(filenames).toHaveLength(1);
        const profile = JSON.parse(readFileSync(join(profileDir, filenames[0]), 'utf8'));
        expectSamePath(profile.node, process.execPath);
        expectSamePath(profile.chrome, process.execPath);
        expectSamePath(profile.playwright, playwright);
    }, 30_000);

    it('preserves a native model failure and keeps playtest binding in the Agent instructions', () => {
        const installed = run(fx.game);
        if (installed.status !== 0) throw new Error(installed.stderr + installed.stdout);
        const sessionId = 'installed-preview-hook';
        const transcriptDir = join(fx.dir, 'transcripts');
        const transcript = join(transcriptDir, `${sessionId}.jsonl`);
        mkdirSync(transcriptDir);

        function hook(event: object) {
            const input = JSON.stringify({ cwd: fx.game, session_id: sessionId, ...event });
            const result = runNode(`${webTools}/web-request.cjs`, { input });
            if (result.status !== 0) throw new Error(result.stderr + result.stdout);
            return JSON.parse(result.stdout);
        }

        const submit = { hook_event_name: 'UserPromptSubmit', prompt: 'Create a game' };
        const startup = runNode(`${toolDir}/hooks/pink-startup-check.cjs`, {
            input: JSON.stringify({ cwd: fx.game, session_id: sessionId, ...submit, prompt: 'Create a game with .effect' }),
        });
        if (startup.status !== 0) throw new Error(startup.stderr + startup.stdout);
        const startupContext = JSON.parse(startup.stdout).hookSpecificOutput.additionalContext;
        expect(startupContext).toContain('项目已执行 Cocos 开工检查');
        expect(startupContext).toContain('工程试玩入口 cocos tools playtest');
        const script = join(fx.game, 'assets/controls.ts');
        writeFileSync(script, "export * from '../missing.mjs';");
        expect(hook(submit).hookSpecificOutput.additionalContext).toContain('有可玩内容后');
        expect(hook({ hook_event_name: 'Stop' }).stopReason).toMatch(/UNVERIFIED.*controls\.ts.*missing\.mjs/);
        writeFileSync(script, "export * from '../controls.mjs';");
        writeFileSync(join(fx.game, 'controls.mjs'), 'export const jump = true;');
        const start = hook(submit);
        expect(start.hookSpecificOutput.additionalContext).toContain('有可玩内容后');
        const requestId = start.hookSpecificOutput.additionalContext.match(/cocos tools playtest bind ([a-f0-9]{32})/)?.[1];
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

        mkdirSync(join(fx.game, 'settings'), { recursive: true });
        writeFileSync(join(fx.game, 'settings/game-agent-playtest.json'), JSON.stringify({
            steps: [{ requirement: submit.prompt }],
        }));
        const bind = cli(fx.game, 'tools', 'playtest', 'bind', requestId!, submit.prompt);
        if (bind.status !== 0) throw new Error(bind.stderr + bind.stdout);
        expect(JSON.parse(bind.stdout)).toMatchObject({ request: requestId, requirements: [submit.prompt] });
    }, 30_000);
});
