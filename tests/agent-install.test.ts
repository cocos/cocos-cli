import {
    cli, cliWithEnv, copyEngineResolver, createHash, docsDir, existsSync, expectLegacyTools, expectSamePath,
    fx, installedHashes, isAbsolute, join, legacyTools, mkdirSync, observedEngine, readdirSync, readFileSync,
    realpathSync, relative, renameSync, resolve, rmSync, root, run, runNode, seedLegacyInstall, seedLegacyTools,
    sep, setup, spawnSync, testEnvironment, toolDir, unpackedCli, useAgentInstallFixture, webTools, writeEngine,
    writeFileSync,
} from './agent-install-harness';

describe("agent-install.test", () => {
    useAgentInstallFixture();

    it('registers the Agent tools alongside the diagnostic and engine part commands', () => {
        const help = cli(fx.game, '--help');
        expect(help.status).toBe(0);
        const commands = (help.stdout + help.stderr).split('\n').map(line => line.match(/^  ([\w-]+)\s+/)?.[1]);
        expect(commands).toEqual(expect.arrayContaining(['doctor', 'engine', 'agent', 'tools']));
    }, 15_000);

    it('imports the bundled release into the current game and preserves developer edits on upgrade', () => {
        const first = run(fx.game);
        if (first.status !== 0) throw new Error(first.stderr + first.stdout);
        const guide = join(fx.game, docsDir, 'GUIDE.md');
        expect(existsSync(join(fx.game, 'AGENTS.md'))).toBe(true);
        expect(existsSync(join(fx.game, webTools, 'bench-preview.cjs'))).toBe(true);
        expect(existsSync(join(fx.game, 'bench-preview.cjs'))).toBe(false);
        expect(existsSync(join(fx.game, toolDir, 'scripts/engine-update.cjs'))).toBe(true);
        expect(readdirSync(join(fx.game, toolDir), { recursive: true, withFileTypes: true })
            .some(file => file.isFile() && file.name.endsWith('.py'))).toBe(false);
        for (const knowledge of [join(root, 'static/game-agent'), join(fx.game, docsDir)]) {
            const files = readdirSync(knowledge, { recursive: true, withFileTypes: true });
            expect(files.filter(file => file.isFile()).every(file => file.name.endsWith('.md'))).toBe(true);
        }
        expect(existsSync(join(fx.game, '.github/hooks/cocos-game-development-preview.json'))).toBe(true);
        expect(readFileSync(guide, 'utf8')).toContain('Cocos');
        const hookFile = join(fx.game, '.github/hooks/cocos-game-development-preview.json');
        const hook = JSON.parse(readFileSync(hookFile, 'utf8')).hooks.UserPromptSubmit[0];
        const hookInput = JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd: fx.game, session_id: 'node-only', prompt: 'Create a game' });
        const windows = process.platform === 'win32';
        const shell = windows ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe') : '/bin/sh';
        const shellArgs = windows ? ['-NoProfile', '-NonInteractive', '-Command', hook.windows] : ['-c', hook.command];
        const hookEnv = testEnvironment();
        for (const key of Object.keys(hookEnv)) if (key.toUpperCase() === 'PATH') delete hookEnv[key];
        const noPath = spawnSync(shell, shellArgs, { cwd: fx.game, env: { ...hookEnv, PATH: '' }, encoding: 'utf8', input: hookInput });
        if (noPath.status !== 0) throw new Error(noPath.stderr + noPath.stdout);
        expect(JSON.parse(noPath.stdout).hookSpecificOutput.additionalContext).toContain('cocos tools playtest bind');
        writeFileSync(guide, 'My project guidance\n');
        const optional = 'hooks/claude-asset-review.cjs';
        const toolsReceipt = join(fx.game, '.cocos-agent/tools-install.json');
        const tools = JSON.parse(readFileSync(toolsReceipt, 'utf8'));
        tools.files[optional] = createHash('sha256').update('previous optional hook').digest('hex');
        writeFileSync(toolsReceipt, JSON.stringify(tools));
        writeFileSync(join(fx.game, toolDir, optional), '// custom asset review\n');

        const second = run(fx.dir, '--project', fx.game, '--upgrade');
        if (second.status !== 0) throw new Error(second.stderr + second.stdout);
        expect(readFileSync(guide, 'utf8')).toBe('My project guidance\n');
        expect(readFileSync(join(fx.game, toolDir, optional), 'utf8')).toBe('// custom asset review\n');
        expect(JSON.parse(readFileSync(toolsReceipt, 'utf8')).files[optional]).toBe(tools.files[optional]);
    }, 30_000);

    it('limits standalone playtest build records to Web targets', () => {
        const result = cli(fx.game, 'build', '--project', fx.game, '--platform', 'android', '--playtest-proof');
        expect(result.status).toBe(1);
        expect(result.stderr).toContain('--playtest-proof requires web-mobile or web-desktop');
        expect(existsSync(join(fx.game, '.cocos-agent'))).toBe(false);
    }, 15_000);

    it('checks staged metadata through the CLI tools command', () => {
        function git(...args: string[]) {
            const result = spawnSync('git', args, { cwd: fx.game, encoding: 'utf8' });
            if (result.status !== 0) throw new Error(result.stderr + result.stdout);
        }

        git('init', '-q');
        const files = ['assets/Example.ts', 'assets/Movement.js', 'assets/A.cjs', 'assets/B.mjs', 'assets/Rules.json'];
        for (const file of files) writeFileSync(join(fx.game, file), file.endsWith('.json') ? '{}' : 'const value = 1;\n');
        git('add', '--', ...files);
        for (const [i, file] of files.entries()) writeFileSync(join(fx.game, file + '.meta'), JSON.stringify({ uuid: `asset-${i}` }));
        const missing = cli(fx.dir, 'tools', 'check-assets', '--project', fx.game);
        expect(missing.status).toBe(1);
        for (const file of files) expect(missing.stderr).toContain(file);

        git('add', '--', ...files.map(file => file + '.meta'));
        expect(cli(fx.dir, 'tools', 'check-assets', '--project', fx.game).status).toBe(0);
    }, 30_000);

    it('returns a nonzero exit status for a non-game and leaves it untouched', () => {
        expect(run(fx.dir).status).not.toBe(0);
        expect(existsSync(join(fx.dir, 'AGENTS.md'))).toBe(false);
    }, 15_000);
});
