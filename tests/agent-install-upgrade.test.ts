import {
    cli, cliWithEnv, copyEngineResolver, createHash, docsDir, existsSync, expectLegacyTools, expectSamePath,
    fx, installedHashes, isAbsolute, join, legacyTools, mkdirSync, observedEngine, readdirSync, readFileSync,
    realpathSync, relative, renameSync, resolve, rmSync, root, run, runNode, seedLegacyInstall, seedLegacyTools,
    sep, setup, spawnSync, testEnvironment, toolDir, unpackedCli, useAgentInstallFixture, webTools, writeEngine,
    writeFileSync,
} from './agent-install-harness';

describe("agent-install-upgrade.test", () => {
    useAgentInstallFixture();

    it('offers the current CLI bundle to a pre-versioned project without switching its chosen build SDK', () => {
        expect(run(fx.game, '--sdk', fx.sdk).status).toBe(0);
        const state = join(fx.game, '.cocos-agent');
        const release = join(state, 'agent-release.json');
        const receipt = join(state, 'tools-install.json');
        const tools = JSON.parse(readFileSync(receipt, 'utf8'));
        const installed = 'scripts/agent-update.cjs';
        rmSync(release);
        for (const script of [installed, 'scripts/agent-release.cjs']) {
            delete tools.files[script];
            rmSync(join(fx.game, toolDir, script));
        }
        // Confirming a bundle update must not retire an entry still used by project automation.
        const workflow = join(fx.game, '.github/workflows/check.yml');
        const original = `on: push\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - run: python3 ${toolDir}/scripts/engine_update.py check\n`;
        mkdirSync(join(fx.game, '.github/workflows'), { recursive: true });
        writeFileSync(workflow, original);
        Object.assign(tools.files, seedLegacyTools(join(fx.game, toolDir)));
        writeFileSync(receipt, JSON.stringify(tools));
        const check = cli(fx.game, 'tools', 'engine-update', 'check');
        expect(check.stdout).toContain('AGENT_UPDATE legacy@');
        const id = /--confirm ([0-9a-f]{16})/.exec(check.stdout)?.[1];
        expect(id).toBeDefined();
        const query = cli(fx.dir, 'agent', 'update', '--project', fx.game);
        expect(query.stdout).toContain(`--confirm ${id}`);
        expect(existsSync(release)).toBe(false);
        expect(existsSync(join(fx.game, toolDir, installed))).toBe(false);
        const update = cli(fx.game, 'agent', 'update', '--confirm', id!);
        if (update.status !== 0) throw new Error(update.stderr + update.stdout);
        expect(update.stdout).toContain('AGENT_UPDATED');
        expect(existsSync(join(fx.game, toolDir, installed))).toBe(true);
        expect(readFileSync(workflow, 'utf8')).toBe(original);
        expectLegacyTools(join(fx.game, toolDir));
        expect(installedHashes('tools')).toMatchObject(tools.files);
        expectSamePath(observedEngine(), join(fx.sdk, 'packages/engine'));
        expect(cli(fx.game, 'agent', 'update', '--confirm', id!).status).not.toBe(0);
        expect(cli(fx.game, 'agent', 'update').stdout).toContain('AGENT_CURRENT');
    }, 45_000);

    it('preflights edited and deleted runtime dependencies before upgrading their callers', () => {
        expect(setup().status).toBe(0);
        const dependency = 'scripts/project-files.cjs';
        const helper = join(fx.game, toolDir, dependency);
        const caller = `${webTools}/web-source.cjs`;
        const toolsReceipt = join(fx.game, '.cocos-agent/tools-install.json');
        const webReceipt = join(fx.game, '.cocos-agent/web-install.json');
        const originalReceipt = readFileSync(toolsReceipt, 'utf8');
        const tools = JSON.parse(originalReceipt);
        const web = JSON.parse(readFileSync(webReceipt, 'utf8'));
        // The previous release exported an array. The new web-source calls a function.
        const oldHelper = 'module.exports = { projectFiles: ["assets"] };\n';
        const oldCaller = 'module.exports = require("../scripts/project-files.cjs").projectFiles;\n';
        const edited = oldHelper + '// local edit\n';
        tools.files[dependency] = createHash('sha256').update(oldHelper).digest('hex');
        web[caller] = createHash('sha256').update(oldCaller).digest('hex');
        writeFileSync(toolsReceipt, JSON.stringify(tools));
        writeFileSync(webReceipt, JSON.stringify(web));
        writeFileSync(join(fx.game, caller), oldCaller);
        writeFileSync(helper, edited);
        for (const deleted of [false, true]) {
            if (deleted) rmSync(helper);
            const result = setup('--upgrade');
            expect(result.status).toBe(1);
            expect(result.stderr).toMatch(/升级冲突.*project-files\.cjs/);
            expect(readFileSync(toolsReceipt, 'utf8')).toBe(JSON.stringify(tools));
            expect(readFileSync(webReceipt, 'utf8')).toBe(JSON.stringify(web));
            expect(readFileSync(join(fx.game, caller), 'utf8')).toBe(oldCaller);
            if (deleted) expect(existsSync(helper)).toBe(false);
            else expect(readFileSync(helper, 'utf8')).toBe(edited);
        }
        writeFileSync(helper, oldHelper);
        expect(run(fx.game, '--upgrade').status).toBe(0);
        const submit = runNode(`${webTools}/web-request.cjs`, {
            input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd: fx.game, session_id: 'upgrade', prompt: 'Create a game' }),
        });
        expect(JSON.parse(submit.stdout).hookSpecificOutput.additionalContext).toContain('cocos tools playtest bind');

        // A previous installer could already have advanced the receipt despite skipping the module.
        writeFileSync(helper, edited);
        writeFileSync(toolsReceipt, originalReceipt);
        expect(setup('--upgrade').stderr).toMatch(/升级冲突.*project-files\.cjs/);
        expect(readFileSync(helper, 'utf8')).toBe(edited);
    }, 30_000);

    it('repairs Git line endings only on upgrade without relaxing launcher or local edit checks', () => {
        expect(setup().status).toBe(0);
        const launcher = join(fx.game, webTools, 'bench-preview.cjs');
        const source = join(fx.game, webTools, 'web-source.cjs');
        const files = [launcher, source, join(fx.game, toolDir, 'scripts/project-files.cjs'),
            join(fx.game, '.github/hooks/cocos-game-development-preview.json'), join(fx.game, '.cocos-agent/preview-client.sha256')];
        const originals = files.map(file => readFileSync(file, 'utf8'));
        for (const [i, file] of files.entries()) {
            const text = originals[i];
            writeFileSync(file, text.includes('\r\n') ? text.replaceAll('\r\n', '\n') : text.replaceAll('\n', '\r\n'));
        }
        const converted = readFileSync(launcher, 'utf8');
        expect(converted).not.toBe(originals[0]);
        const blocked = runNode(`${toolDir}/hooks/pink-project-preview.cjs`);
        expect(blocked.status).toBe(2);
        expect(JSON.parse(blocked.stdout).diagnostic).toContain('试玩客户端与接入时的版本不同');
        expect(setup().status).not.toBe(0);
        const checkout = readFileSync(source, 'utf8');
        writeFileSync(source, checkout + '// local edit\r\n');
        expect(setup('--upgrade').status).not.toBe(0);
        expect(readFileSync(source, 'utf8')).toBe(checkout + '// local edit\r\n');
        expect(readFileSync(launcher, 'utf8')).toBe(converted);
        writeFileSync(source, checkout);
        expect(run(fx.game, '--upgrade').status).toBe(0);
        expect(files.map(file => readFileSync(file, 'utf8'))).toEqual(originals);
        expect(JSON.parse(cli(fx.game, 'tools', 'playtest').stdout).stage).toBe('plan');
    }, 30_000);

    it('keeps old tools across upgrades until explicit cleanup and never reclaims a recreated file', () => {
        const knowledge = join(fx.game, docsDir);
        const legacyScript = 'scripts/engine_update.py';
        const legacyTool = '# Old installed tool\n';
        const legacyGuide = '# Old distributed guide\n';
        const editedGuide = '# Team guidance\n';
        const receipt = join(knowledge, '.cocos-game-development-install.json');
        const hash = (value: string) => createHash('sha256').update(value).digest('hex');
        mkdirSync(join(knowledge, 'scripts'), { recursive: true });
        writeFileSync(join(knowledge, 'GUIDE.md'), editedGuide);
        writeFileSync(join(knowledge, legacyScript), legacyTool);
        writeFileSync(receipt, JSON.stringify({
            format: 1, skill: 'cocos-game-development', files: {
                'GUIDE.md': hash(legacyGuide), [legacyScript]: hash(legacyTool),
            },
        }));

        const invalid = run(fx.game, '--cleanup-legacy');
        expect(invalid.status).not.toBe(0);
        expect(invalid.stderr).toMatch(/--cleanup-legacy.*--upgrade/);
        expect(existsSync(join(fx.game, '.cocos-agent'))).toBe(false);
        const before = readFileSync(receipt);
        for (let attempt = 0; attempt < 2; attempt++) {
            const upgrade = setup('--upgrade');
            if (upgrade.status !== 0) throw new Error(upgrade.stderr + upgrade.stdout);
            expect(readFileSync(receipt)).toEqual(before);
            expect(readFileSync(join(knowledge, legacyScript), 'utf8')).toBe(legacyTool);
            expect(installedHashes('skill')[legacyScript]).toBe(hash(legacyTool));
        }
        const cleanup = run(fx.game, '--upgrade', '--cleanup-legacy');
        if (cleanup.status !== 0) throw new Error(cleanup.stderr + cleanup.stdout);
        expect(readFileSync(join(knowledge, 'GUIDE.md'), 'utf8')).toBe(editedGuide);
        expect(existsSync(join(knowledge, legacyScript))).toBe(false);
        expect(existsSync(receipt)).toBe(false);
        expect(existsSync(join(fx.game, toolDir, 'scripts/engine-update.cjs'))).toBe(true);
        expect(installedHashes('skill')[legacyScript]).toBeUndefined();
        mkdirSync(join(knowledge, 'scripts'), { recursive: true });
        writeFileSync(join(knowledge, legacyScript), legacyTool);
        expect(setup('--upgrade', '--cleanup-legacy').status).toBe(0);
        expect(readFileSync(join(knowledge, legacyScript), 'utf8')).toBe(legacyTool);
    }, 30_000);

    it('keeps modified legacy tools together with their unchanged dependencies and original receipts', () => {
        const { knowledge, runtime, files } = seedLegacyInstall();
        const entry = 'scripts/engine_update.py';
        const helper = 'scripts/engine_sources.py';
        writeFileSync(join(knowledge, entry), '# project entry\n');
        writeFileSync(join(runtime, helper), '# project helper\n');
        expect(setup('--upgrade', '--cleanup-legacy').status).toBe(0);
        expect(readFileSync(join(knowledge, entry), 'utf8')).toBe('# project entry\n');
        expect(readFileSync(join(knowledge, helper), 'utf8')).toBe(legacyTools[helper]);
        expect(readFileSync(join(runtime, entry), 'utf8')).toBe(legacyTools[entry]);
        expect(readFileSync(join(runtime, helper), 'utf8')).toBe('# project helper\n');
        expect(installedHashes('skill')).toMatchObject(files);
        expect(installedHashes('tools')).toMatchObject(files);
    }, 30_000);

    it.each([
        ['npm paths', `python3 "${docsDir}/scripts/engine_update.py" check`,
            'py -3 ".\\tools\\cocos-game-development\\scripts\\engine_update.py" check'],
        ['npm working directories', `cd "./${docsDir}/scripts" && python3 ./engine_update.py check`,
            `cd ${toolDir} && python3 scripts/engine_update.py check`],
        ['npm chained directories', `cd docs && cd game-agent/cocos-game-development && python3 ./scripts/engine_update.py check`,
            'cd /d ".\\tools\\cocos-game-development\\hooks" && py -3 ..\\scripts\\engine_update.py check'],
        ['check.yml', `run: python3 "${docsDir}/scripts/engine_update.py" check`,
            `run: python3 ${toolDir}/scripts/engine_update.py check`],
        ['check.yaml', `working-directory: ./${docsDir}\n        run: python3 scripts/engine_update.py check`,
            'run: py -3 .\\engine_update.py check\n        working-directory: .\\tools\\cocos-game-development\\scripts'],
        ['powershell.yml', `run: Set-Location -LiteralPath "./${docsDir}"; python3 scripts/engine_update.py check\n        shell: pwsh`,
            'run: Set-Location -LiteralPath ".\\tools\\cocos-game-development"; py -3 scripts\\engine_update.py check\n        shell: pwsh'],
        ['composite.yml', 'uses: ./.github/actions/local-check', 'uses: ./other-action'],
    ])('keeps old tools and their imports while referenced by %s', (source, checkDocs, checkTools) => {
        const { knowledge, runtime, files } = seedLegacyInstall();
        const manifest = join(fx.game, 'package.json');
        const workflows = join(fx.game, '.github/workflows');
        const npm = source.startsWith('npm');
        const config = npm ? manifest : join(workflows, source);
        if (!npm) mkdirSync(workflows, { recursive: true });
        const original = npm ? JSON.stringify({ pink: { from: 'pink' }, scripts: { checkDocs, checkTools } }, null, 2)
            : `on: push\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - ${checkDocs}\n      - ${checkTools}\n`;
        writeFileSync(config, original);
        if (source === 'composite.yml') {
            for (const [folder, action, layout] of [
                ['.github/actions/local-check', 'action.yml', docsDir], ['other-action', 'action.yaml', toolDir],
            ]) {
                mkdirSync(join(fx.game, folder), { recursive: true });
                writeFileSync(join(fx.game, folder, action),
                    `runs:\n  using: composite\n  steps:\n    - shell: bash\n      run: python3 ${layout}/scripts/engine_update.py check\n`);
            }
        }

        for (const args of [[], ['--cleanup-legacy']]) {
            const preserved = setup('--upgrade', ...args);
            if (preserved.status !== 0) throw new Error(preserved.stderr + preserved.stdout);
            expect(readFileSync(config, 'utf8')).toBe(original);
            expectLegacyTools(knowledge);
            expectLegacyTools(runtime);
            expect(installedHashes('skill')).toMatchObject(files);
            expect(installedHashes('tools')).toMatchObject(files);
        }

        const migrated = npm ? JSON.stringify({ pink: { from: 'pink' }, scripts: {
            check: 'cocos tools engine-update check', unrelated: 'cd other && python3 scripts/engine_update.py check',
        } })
            : 'on: push\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - run: cocos tools engine-update check\n';
        writeFileSync(config, migrated);
        const retired = setup('--upgrade', '--cleanup-legacy');
        if (retired.status !== 0) throw new Error(retired.stderr + retired.stdout);
        expect(readFileSync(config, 'utf8')).toBe(migrated);
        for (const folder of [knowledge, runtime]) {
            for (const name of Object.keys(legacyTools)) expect(existsSync(join(folder, name))).toBe(false);
        }
        for (const name of Object.keys(legacyTools)) {
            expect(installedHashes('skill')[name]).toBeUndefined();
            expect(installedHashes('tools')[name]).toBeUndefined();
        }
        expect(existsSync(join(runtime, 'scripts/engine-update.cjs'))).toBe(true);
    }, 30_000);
});
