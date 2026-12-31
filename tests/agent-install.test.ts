import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { resolveFreshProjectFormatMode } from '../src/core/tscene/format-registry';
import { EDITOR_PREVIEW_TOOLS, LIVE_SCENE_AUTHORING_TOOLS, TEXT_SCENE_FILE_TOOLS } from '../src/mcp/project-mode';

const root = resolve(__dirname, '..');
const toolDir = 'tools/cocos-game-development';
const webTools = `${toolDir}/web-playtest`;
const docsDir = 'docs/game-agent/cocos-game-development';

describe('cocos agent install', () => {
    let dir: string;
    let game: string;
    let sdk: string;

    function testEnvironment() {
        const env: NodeJS.ProcessEnv = { ...process.env, HOME: dir, USERPROFILE: dir, XDG_CONFIG_HOME: dir,
            LOCALAPPDATA: dir, COCOS_ENGINE_STORE: dir, TSX_TSCONFIG_PATH: join(root, 'tsconfig.json') };
        delete env.COCOS_AGENT_SDK;
        delete env.COCOS_CLI_ROOT;
        delete env.COCOS_ENGINE_ROOT;
        return env;
    }

    function cli(cwd: string, ...args: string[]) {
        return cliWithEnv(cwd, {}, ...args);
    }

    function cliWithEnv(cwd: string, overrides: NodeJS.ProcessEnv, ...args: string[]) {
        return spawnSync(process.execPath, [
            '--require', require.resolve('tsx/cjs'), join(root, 'src/cli.ts'), ...args,
        ], { cwd, env: { ...testEnvironment(), ...overrides }, encoding: 'utf8' });
    }

    function run(cwd: string, ...args: string[]) {
        return cli(cwd, 'agent', 'install', ...args);
    }

    function writeEngine(engine: string) {
        mkdirSync(engine, { recursive: true });
        writeFileSync(join(engine, 'package.json'), '{"name":"fixture-engine","version":"4.0.0-beta.3"}');
        writeFileSync(join(engine, 'cc.config.json'), '{}');
    }

    function bindEngine(engine: string, version = '4.0.0-beta.3') {
        const file = join(game, 'package.json');
        const pkg = JSON.parse(readFileSync(file, 'utf8'));
        writeFileSync(join(dir, 'config.json'), JSON.stringify({ engineSdk: { customEngines: [engine] } }));
        pkg.engineSdk = { selection: { type: 'custom', dirName: basename(engine), version } };
        writeFileSync(file, JSON.stringify(pkg));
    }

    function copyEngineResolver(target: string) {
        mkdirSync(join(target, 'workflow'), { recursive: true });
        cpSync(dirname(require.resolve('semver/package.json')), join(target, 'node_modules/semver'), { recursive: true });
        for (const name of ['engine-path.js', 'engine-parts.js']) {
            copyFileSync(join(root, 'workflow', name), join(target, 'workflow', name));
        }
    }

    function runNode(script: string, options: { args?: string[]; input?: string; env?: NodeJS.ProcessEnv } = {}) {
        const { args = [], input, env } = options;
        return spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', script, ...args], {
            cwd: game, env: { ...testEnvironment(), ...env }, encoding: 'utf8', input,
        });
    }

    // Exercise repeated upgrade preflights without booting the entire CLI for each conflict.
    function setup(...args: string[]) {
        return runNode(join(root, 'static/game-tools/cocos-game-development/setup.cjs'), { args: ['--sdk', sdk, ...args] });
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
        const knowledge = join(game, docsDir);
        const runtime = join(game, toolDir);
        const files = seedLegacyTools(knowledge);
        seedLegacyTools(runtime);
        const record = { format: 1, skill: 'cocos-game-development', files };
        writeFileSync(join(knowledge, '.cocos-game-development-install.json'), JSON.stringify(record));
        mkdirSync(join(game, '.cocos-agent'), { recursive: true });
        writeFileSync(join(game, '.cocos-agent/tools-install.json'), JSON.stringify({ ...record, layout: toolDir }));
        return { knowledge, runtime, files };
    }

    function installedHashes(name: 'skill' | 'tools') {
        return JSON.parse(readFileSync(join(game, '.cocos-agent', `${name}-install.json`), 'utf8')).files;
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

    it('uses the same settings precedence and fallback as the scene format registry', () => {
        const { projectSceneFormat } = require('../static/game-tools/cocos-game-development/scripts/engine-selection.cjs');
        const primary = join(game, 'settings/cocos.config.json');
        const secondary = join(game, 'settings/v2/packages/project.json');
        mkdirSync(dirname(secondary), { recursive: true });
        writeFileSync(join(game, 'cocos.config.json'), '{"sceneFormat":"text"}');
        writeFileSync(join(game, 'assets/Main.tscene'), 'format: tscene\n');
        const check = (mode: string) => {
            expect(resolveFreshProjectFormatMode(game)).toBe(mode);
            expect(projectSceneFormat(game)).toBe(mode);
        };
        check('json');
        writeFileSync(primary, 'broken');
        writeFileSync(secondary, '\uFEFF{"project":{"sceneFormat":"text"}}');
        check('text');
        writeFileSync(primary, '{"sceneFormat":"json","project":{"sceneFormat":"text"}}');
        check('json');
        writeFileSync(secondary, '{"sceneFormat":"json"}');
        writeFileSync(primary, '\uFEFF{"sceneFormat":"unknown","project":{"sceneFormat":"text"}}');
        check('text');
        writeFileSync(primary, 'null');
        check('json');
    });

    it('keeps standalone text tool visibility in sync with MCP authoring and editor-only sets', () => {
        const index = require('../static/game-tools/cocos-game-development/scripts/capabilities.cjs');
        expect([...index.HIDDEN_IN_TEXT].sort()).toEqual([...LIVE_SCENE_AUTHORING_TOOLS].sort());
        expect([...index.EDITOR_PREVIEW_TOOLS].sort()).toEqual([...EDITOR_PREVIEW_TOOLS].sort());
    });

    it.each([
        ['json', '', docsDir],
        ['text', 'settings/cocos.config.json', docsDir],
        ['text', 'settings/v2/packages/project.json', '.agents/skills/cocos-game-development'],
    ])('installs only %s guides from %s into %s', (sceneFormat, settings, layout) => {
        if (settings) {
            mkdirSync(dirname(join(game, settings)), { recursive: true });
            const format = { sceneFormat };
            writeFileSync(join(game, settings), JSON.stringify(settings.includes('/v2/') ? { project: format } : format));
        }
        const docs = join(game, layout);
        if (layout !== docsDir) mkdirSync(docs, { recursive: true });
        const result = setup();
        if (result.status !== 0) throw new Error(result.stderr + result.stdout);
        for (const receipt of ['skill-install', 'agent-release']) {
            expect(JSON.parse(readFileSync(join(game, '.cocos-agent', receipt + '.json'), 'utf8')).sceneFormat).toBe(sceneFormat);
        }
        const text = sceneFormat === 'text';
        const entry = layout === docsDir ? 'GUIDE.md' : 'SKILL.md';
        expect(existsSync(join(docs, entry))).toBe(true);
        expect(result.stdout).toContain(layout + '/' + entry);
        expect(result.stdout).toMatch(/Claude Code.*Codex.*cocos-cli MCP/);
        if (text) expect(result.stdout).toContain('tscene-validate');
        expect(existsSync(join(game, '.claude'))).toBe(false);
        expect(existsSync(join(docs, 'variants'))).toBe(false);
        expect(readFileSync(join(docs, entry), 'utf8')).toContain('references/pink-playtest.md');
        const pink = readFileSync(join(docs, 'references/pink-playtest.md'), 'utf8');
        expect(pink).toContain(text ? 'tscene-validate' : 'pink_scene_bind');
        expect(existsSync(join(docs, 'references/tscene.md'))).toBe(text);
        const markdown = readdirSync(game, { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.md'));
        expect(markdown).toContain(join('.cocos-agent', 'web-playtest.md'));
        const hidden = [...LIVE_SCENE_AUTHORING_TOOLS, ...EDITOR_PREVIEW_TOOLS];
        for (const file of markdown) {
            const content = readFileSync(join(game, file), 'utf8');
            expect(content).not.toMatch(/\.tmtl\b|render-probe|PostProcessStack|effect describe/);
            if (text) {
                expect(content).not.toMatch(/\.(scene|prefab)\b|pink_scene_/);
                expect(hidden.filter(tool => content.includes(tool))).toEqual([]);
                for (const [, link] of content.matchAll(/\]\((?![a-z]+:)([^)]+)\)/gi)) {
                    const [target, anchor] = link.split('#');
                    const dest = target ? resolve(game, dirname(file), target) : join(game, file);
                    expect({ file, link, exists: existsSync(dest) }).toEqual({ file, link, exists: true });
                    if (anchor) {
                        const headings = [...readFileSync(dest, 'utf8').matchAll(/^#+ (.+)$/gm)]
                            .map(([, title]) => title.trim().toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, '').replace(/ /g, '-'));
                        expect(headings).toContain(anchor);
                    }
                }
            } else {
                expect(content).not.toMatch(/\.tscene\b|\.tprefab\b|tscene-validate|BuiltinPipelineSettings/);
            }
        }
        const guide = readFileSync(join(game, '.cocos-agent/web-playtest.md'), 'utf8');
        expect(guide).toContain(text ? 'Main.tscene' : 'Main.scene');
        expect(guide).toContain('launchScenes');
        expect(guide).toContain('cocos agent goal verify');
        expect(guide).toContain('"quality"');
        if (text) {
            const cliGuide = readFileSync(join(docs, 'references/cli.md'), 'utf8');
            for (const tool of Object.keys(TEXT_SCENE_FILE_TOOLS)) expect(cliGuide).toContain(tool);
            expect(readFileSync(join(docs, entry), 'utf8')).toContain('references/tscene.md');
            expect(readFileSync(join(docs, 'references/first-playable-3d.md'), 'utf8')).toContain('(pink-playtest.md)');
            expect(readFileSync(join(docs, 'references/gameplay.md'), 'utf8')).toContain('$ref');
            const original = readFileSync(join(root, 'static/game-agent/cocos-game-development/references/pink-playtest.md'), 'utf8');
            for (const section of [/^> .+$/m, /^\| 玩家动作 .+(?:\r?\n\|.+){8}/m]) {
                const match = original.match(section);
                expect(match).not.toBeNull();
                expect(pink).toContain(match![0]);
            }
        }
    }, 15_000);

    it('registers the Agent tools alongside the diagnostic and engine part commands', () => {
        const help = cli(game, '--help');
        expect(help.status).toBe(0);
        const commands = (help.stdout + help.stderr).split('\n').map(line => line.match(/^ {2}([\w-]+)\s+/)?.[1]);
        expect(commands).toEqual(expect.arrayContaining(['doctor', 'engine', 'agent', 'tools']));
    }, 15_000);

    it('imports the bundled release into the current game and preserves developer edits on upgrade', () => {
        const first = run(game);
        if (first.status !== 0) throw new Error(first.stderr + first.stdout);
        const guide = join(game, docsDir, 'GUIDE.md');
        expect(existsSync(join(game, 'AGENTS.md'))).toBe(true);
        expect(existsSync(join(game, webTools, 'bench-preview.cjs'))).toBe(true);
        expect(existsSync(join(game, 'bench-preview.cjs'))).toBe(false);
        expect(existsSync(join(game, toolDir, 'scripts/engine-update.cjs'))).toBe(true);
        expect(readdirSync(join(game, toolDir), { recursive: true, withFileTypes: true })
            .some(file => file.isFile() && file.name.endsWith('.py'))).toBe(false);
        for (const knowledge of [join(root, 'static/game-agent'), join(game, docsDir)]) {
            const files = readdirSync(knowledge, { recursive: true, withFileTypes: true });
            expect(files.filter(file => file.isFile()).every(file => file.name.endsWith('.md'))).toBe(true);
        }
        expect(existsSync(join(game, '.github/hooks/cocos-game-development-preview.json'))).toBe(true);
        expect(readFileSync(guide, 'utf8')).toContain('Cocos');
        const hookFile = join(game, '.github/hooks/cocos-game-development-preview.json');
        const hook = JSON.parse(readFileSync(hookFile, 'utf8')).hooks.UserPromptSubmit[0];
        const hookInput = JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd: game, session_id: 'node-only', prompt: 'Create a game' });
        const windows = process.platform === 'win32';
        const shell = windows ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe') : '/bin/sh';
        const shellArgs = windows ? ['-NoProfile', '-NonInteractive', '-Command', hook.windows] : ['-c', hook.command];
        const hookEnv = testEnvironment();
        for (const key of Object.keys(hookEnv)) if (key.toUpperCase() === 'PATH') delete hookEnv[key];
        const noPath = spawnSync(shell, shellArgs, { cwd: game, env: { ...hookEnv, PATH: '' }, encoding: 'utf8', input: hookInput });
        if (noPath.status !== 0) throw new Error(noPath.stderr + noPath.stdout);
        expect(JSON.parse(noPath.stdout).hookSpecificOutput.additionalContext).toContain('cocos tools playtest bind');
        writeFileSync(guide, 'My project guidance\n');
        const optional = 'hooks/claude-asset-review.cjs';
        const toolsReceipt = join(game, '.cocos-agent/tools-install.json');
        const tools = JSON.parse(readFileSync(toolsReceipt, 'utf8'));
        tools.files[optional] = createHash('sha256').update('previous optional hook').digest('hex');
        writeFileSync(toolsReceipt, JSON.stringify(tools));
        writeFileSync(join(game, toolDir, optional), '// custom asset review\n');

        const second = run(dir, '--project', game, '--upgrade');
        if (second.status !== 0) throw new Error(second.stderr + second.stdout);
        expect(readFileSync(guide, 'utf8')).toBe('My project guidance\n');
        expect(readFileSync(join(game, toolDir, optional), 'utf8')).toBe('// custom asset review\n');
        expect(JSON.parse(readFileSync(toolsReceipt, 'utf8')).files[optional]).toBe(tools.files[optional]);
    }, 30_000);

    it('offers the current CLI bundle to a pre-versioned project without switching its chosen build SDK', () => {
        expect(run(game, '--sdk', sdk).status).toBe(0);
        const state = join(game, '.cocos-agent');
        const release = join(state, 'agent-release.json');
        const receipt = join(state, 'tools-install.json');
        const tools = JSON.parse(readFileSync(receipt, 'utf8'));
        const installed = 'scripts/agent-update.cjs';
        rmSync(release);
        for (const script of [installed, 'scripts/agent-release.cjs']) {
            delete tools.files[script];
            rmSync(join(game, toolDir, script));
        }
        // Confirming a bundle update must not retire an entry still used by project automation.
        const workflow = join(game, '.github/workflows/check.yml');
        const original = `on: push\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - run: python3 ${toolDir}/scripts/engine_update.py check\n`;
        mkdirSync(join(game, '.github/workflows'), { recursive: true });
        writeFileSync(workflow, original);
        Object.assign(tools.files, seedLegacyTools(join(game, toolDir)));
        writeFileSync(receipt, JSON.stringify(tools));
        const check = cli(game, 'tools', 'engine-update', 'check');
        expect(check.stdout).toContain('AGENT_UPDATE legacy@');
        const id = /--confirm ([0-9a-f]{16})/.exec(check.stdout)?.[1];
        expect(id).toBeDefined();
        const query = cli(dir, 'agent', 'update', '--project', game);
        expect(query.stdout).toContain(`--confirm ${id}`);
        expect(existsSync(release)).toBe(false);
        expect(existsSync(join(game, toolDir, installed))).toBe(false);
        const update = cli(game, 'agent', 'update', '--confirm', id!);
        if (update.status !== 0) throw new Error(update.stderr + update.stdout);
        expect(update.stdout).toContain('AGENT_UPDATED');
        expect(existsSync(join(game, toolDir, installed))).toBe(true);
        expect(readFileSync(workflow, 'utf8')).toBe(original);
        expectLegacyTools(join(game, toolDir));
        expect(installedHashes('tools')).toMatchObject(tools.files);
        expectSamePath(observedEngine(), join(sdk, 'packages/engine'));
        expect(cli(game, 'agent', 'update', '--confirm', id!).status).not.toBe(0);
        expect(cli(game, 'agent', 'update').stdout).toContain('AGENT_CURRENT');
    }, 45_000);

    it('preflights edited and deleted runtime dependencies before upgrading their callers', () => {
        expect(setup().status).toBe(0);
        const dependency = 'scripts/project-files.cjs';
        const helper = join(game, toolDir, dependency);
        const caller = `${webTools}/web-source.cjs`;
        const toolsReceipt = join(game, '.cocos-agent/tools-install.json');
        const webReceipt = join(game, '.cocos-agent/web-install.json');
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
        writeFileSync(join(game, caller), oldCaller);
        writeFileSync(helper, edited);
        for (const deleted of [false, true]) {
            if (deleted) rmSync(helper);
            const result = setup('--upgrade');
            expect(result.status).toBe(1);
            expect(result.stderr).toMatch(/升级冲突.*project-files\.cjs/);
            expect(readFileSync(toolsReceipt, 'utf8')).toBe(JSON.stringify(tools));
            expect(readFileSync(webReceipt, 'utf8')).toBe(JSON.stringify(web));
            expect(readFileSync(join(game, caller), 'utf8')).toBe(oldCaller);
            if (deleted) expect(existsSync(helper)).toBe(false);
            else expect(readFileSync(helper, 'utf8')).toBe(edited);
        }
        writeFileSync(helper, oldHelper);
        const upgraded = run(game, '--upgrade');
        if (upgraded.status !== 0) throw new Error(upgraded.stderr + upgraded.stdout);
        const submit = runNode(`${webTools}/web-request.cjs`, {
            input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd: game, session_id: 'upgrade', prompt: 'Create a game' }),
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
        const launcher = join(game, webTools, 'bench-preview.cjs');
        const source = join(game, webTools, 'web-source.cjs');
        const files = [launcher, source, join(game, toolDir, 'scripts/project-files.cjs'),
            join(game, '.github/hooks/cocos-game-development-preview.json'), join(game, '.cocos-agent/preview-client.sha256')];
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
        expect(run(game, '--upgrade').status).toBe(0);
        expect(files.map(file => readFileSync(file, 'utf8'))).toEqual(originals);
        expect(JSON.parse(cli(game, 'tools', 'playtest').stdout).stage).toBe('plan');
    }, 30_000);

    it('keeps old tools across upgrades until explicit cleanup and never reclaims a recreated file', () => {
        const knowledge = join(game, docsDir);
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

        const invalid = run(game, '--cleanup-legacy');
        expect(invalid.status).not.toBe(0);
        expect(invalid.stderr).toMatch(/--cleanup-legacy.*--upgrade/);
        expect(existsSync(join(game, '.cocos-agent'))).toBe(false);
        const before = readFileSync(receipt);
        for (let attempt = 0; attempt < 2; attempt++) {
            const upgrade = setup('--upgrade');
            if (upgrade.status !== 0) throw new Error(upgrade.stderr + upgrade.stdout);
            expect(readFileSync(receipt)).toEqual(before);
            expect(readFileSync(join(knowledge, legacyScript), 'utf8')).toBe(legacyTool);
            expect(installedHashes('skill')[legacyScript]).toBe(hash(legacyTool));
        }
        const cleanup = run(game, '--upgrade', '--cleanup-legacy');
        if (cleanup.status !== 0) throw new Error(cleanup.stderr + cleanup.stdout);
        expect(readFileSync(join(knowledge, 'GUIDE.md'), 'utf8')).toBe(editedGuide);
        expect(existsSync(join(knowledge, legacyScript))).toBe(false);
        expect(existsSync(receipt)).toBe(false);
        expect(existsSync(join(game, toolDir, 'scripts/engine-update.cjs'))).toBe(true);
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
        const manifest = join(game, 'package.json');
        const workflows = join(game, '.github/workflows');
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
                mkdirSync(join(game, folder), { recursive: true });
                writeFileSync(join(game, folder, action),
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

    it('requires an explicit choice before registering an existing preview command', () => {
        const preview = join(game, 'bench-preview.cjs');
        writeFileSync(preview, 'console.log("custom preview");\n');
        expect(run(game).status).not.toBe(0);
        const accepted = run(game, '--use-project-preview');
        if (accepted.status !== 0) throw new Error(accepted.stderr + accepted.stdout);
        expect(readFileSync(preview, 'utf8')).toBe('console.log("custom preview");\n');
        expect(existsSync(join(game, '.cocos-agent/preview-client.sha256'))).toBe(true);
    }, 30_000);

    it.each(['custom.json', 'cocos-game-development-preview.json'])('preflights conflicting %s before installing a project preview', name => {
        const preview = join(game, 'bench-preview.cjs');
        const hooks = join(game, '.github/hooks');
        const file = join(hooks, name);
        const original = JSON.stringify({ hooks: { Stop: [{ command: 'node preview/web-request.cjs' }] } });
        mkdirSync(hooks, { recursive: true });
        writeFileSync(file, original);
        writeFileSync(preview, 'console.log("custom preview");');
        const before = readdirSync(dir, { recursive: true }).sort();
        const rejected = run(game, '--use-project-preview', '--sdk', sdk);
        expect(rejected.status).not.toBe(0);
        expect(rejected.stderr).toContain(name);
        expect(readdirSync(dir, { recursive: true }).sort()).toEqual(before);
        expect(readFileSync(file, 'utf8')).toBe(original);
        expect(readFileSync(preview, 'utf8')).toBe('console.log("custom preview");');
    }, 30_000);

    it('re-approves an edited project preview only with explicit upgrade and a managed hook', () => {
        const preview = join(game, 'bench-preview.cjs');
        const pin = join(game, '.cocos-agent/preview-client.sha256');
        const hook = join(game, '.github/hooks/cocos-game-development-preview.json');
        function script(diagnostic: string) {
            const receipt = JSON.stringify({ status: 'UNVERIFIED', exit_code: 2, stage: 'plan', diagnostic });
            return `console.log(${JSON.stringify(receipt)});\nprocess.exitCode = 2;\n`;
        }
        writeFileSync(preview, script('initial preview'));
        const registered = run(game, '--use-project-preview');
        if (registered.status !== 0) throw new Error(registered.stderr + registered.stdout);
        const originalPin = readFileSync(pin, 'utf8');
        const edited = script('edited preview');
        writeFileSync(preview, edited);

        for (const flag of ['--upgrade', '--use-project-preview']) {
            expect(run(game, flag).status).not.toBe(0);
            expect(readFileSync(pin, 'utf8')).toBe(originalPin);
        }
        const accepted = run(game, '--upgrade', '--use-project-preview');
        if (accepted.status !== 0) throw new Error(accepted.stderr + accepted.stdout);
        const approved = `${createHash('sha256').update(edited).digest('hex')}\n`;
        expect(readFileSync(pin, 'utf8')).toBe(approved);
        const executed = cli(game, 'tools', 'playtest');
        expect(executed.status).toBe(2);
        expect(JSON.parse(executed.stdout)).toMatchObject({ diagnostic: 'edited preview' });

        const localHook = { ...JSON.parse(readFileSync(hook, 'utf8')), owner: 'team' };
        const localHookText = JSON.stringify(localHook);
        writeFileSync(hook, localHookText);
        const localEdit = 'console.log("local preview edit");\n';
        writeFileSync(preview, localEdit);
        expect(run(game, '--upgrade', '--use-project-preview').status).not.toBe(0);
        expect(readFileSync(pin, 'utf8')).toBe(approved);
        expect(readFileSync(hook, 'utf8')).toBe(localHookText);
        expect(readFileSync(preview, 'utf8')).toBe(localEdit);
    }, 30_000);

    it('prepares browser tools and records overrides for a project-owned preview', () => {
        const preview = join(game, 'bench-preview.mjs');
        const original = 'console.log("custom preview");\n';
        const playwright = join(dir, 'playwright.cjs');
        const hook = join(game, '.github/hooks/cocos-game-development-preview.json');
        const profileDir = process.platform === 'darwin'
            ? join(dir, 'Library/Application Support/cocos-game-agent/projects')
            : join(dir, 'cocos-game-agent/projects');
        writeFileSync(preview, original);
        writeFileSync(playwright, 'throw new Error("browser preparation should only resolve this fixture");');

        const missing = run(game, '--use-project-preview', '--with-browser', '--node', process.execPath,
            '--playwright', 'missing-playwright-agent-install-fixture');
        expect(missing.status).not.toBe(0);
        expect(missing.stderr).toContain('missing-playwright-agent-install-fixture');
        expect(existsSync(hook)).toBe(false);
        expect(existsSync(profileDir)).toBe(false);

        const installed = run(game, '--use-project-preview', '--with-browser', '--node', process.execPath,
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
        const installed = run(game);
        if (installed.status !== 0) throw new Error(installed.stderr + installed.stdout);
        const sessionId = 'installed-preview-hook';
        const transcriptDir = join(dir, 'transcripts');
        const transcript = join(transcriptDir, `${sessionId}.jsonl`);
        mkdirSync(transcriptDir);

        function hook(event: object) {
            const input = JSON.stringify({ cwd: game, session_id: sessionId, ...event });
            const result = runNode(`${webTools}/web-request.cjs`, { input });
            if (result.status !== 0) throw new Error(result.stderr + result.stdout);
            return JSON.parse(result.stdout);
        }

        const submit = { hook_event_name: 'UserPromptSubmit', prompt: 'Create a game' };
        const startup = runNode(`${toolDir}/hooks/pink-startup-check.cjs`, {
            input: JSON.stringify({ cwd: game, session_id: sessionId, ...submit, prompt: 'Create a game with .effect' }),
        });
        if (startup.status !== 0) throw new Error(startup.stderr + startup.stdout);
        const startupContext = JSON.parse(startup.stdout).hookSpecificOutput.additionalContext;
        expect(startupContext).toContain('项目已执行 Cocos 开工检查');
        expect(startupContext).toContain('工程试玩入口 cocos tools playtest');
        const script = join(game, 'assets/controls.ts');
        writeFileSync(script, "export * from '../missing.mjs';");
        expect(hook(submit).hookSpecificOutput.additionalContext).toContain('有可玩内容后');
        expect(hook({ hook_event_name: 'Stop' }).stopReason).toMatch(/UNVERIFIED.*controls\.ts.*missing\.mjs/);
        writeFileSync(script, "export * from '../controls.mjs';");
        writeFileSync(join(game, 'controls.mjs'), 'export const jump = true;');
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

        mkdirSync(join(game, 'settings'), { recursive: true });
        writeFileSync(join(game, 'settings/game-agent-playtest.json'), JSON.stringify({
            steps: [{ requirement: submit.prompt }],
        }));
        const bind = cli(game, 'tools', 'playtest', 'bind', requestId!, submit.prompt);
        if (bind.status !== 0) throw new Error(bind.stderr + bind.stdout);
        expect(JSON.parse(bind.stdout)).toMatchObject({ request: requestId, requirements: [submit.prompt] });
    }, 30_000);

    function unpackedCli() {
        const running = join(dir, 'unpacked CLI');
        copyEngineResolver(running);
        for (const folder of ['static/game-tools/cocos-game-development', 'static/game-agent/cocos-game-development']) {
            cpSync(join(root, folder), join(running, folder), { recursive: true });
        }
        writeFileSync(join(running, 'package.json'), '{"name":"cocos-cli","version":"0.0.0-test"}');
        mkdirSync(join(running, 'dist'));
        const entry = join(running, 'dist/cli.js');
        // Run the real command registry with a small unpacked SDK in place of the development checkout.
        writeFileSync(entry, `
            require(${JSON.stringify(join(root, 'src/global.ts'))}).GlobalPaths.workspace = require('node:path').resolve(__dirname, '..');
            require(${JSON.stringify(join(root, 'src/cli.ts'))});
        `);
        const invoke = (...args: string[]) => spawnSync(process.execPath, ['--require', require.resolve('tsx/cjs'), entry, ...args], {
            cwd: game, env: { ...testEnvironment(), PATH: '' }, encoding: 'utf8',
        });
        return { running, invoke };
    }

    it('discovers the running CLI and project engine without an installation or PATH shim', () => {
        rmSync(sdk, { recursive: true });
        const { running, invoke } = unpackedCli();
        const engine = join(dir, 'custom engine');
        writeEngine(engine);
        mkdirSync(join(game, 'settings'));
        bindEngine(engine);
        function inspect(...args: string[]) {
            const result = invoke('tools', ...args);
            if (result.status !== 0) throw new Error(result.stderr + result.stdout);
            return JSON.parse(result.stdout);
        }
        const { roots } = inspect('capabilities', '--project', game, '--json', '--kind', 'feature');
        const { sources } = inspect('engine-update', 'sources').observed;
        expectSamePath(sources.cli.root, running);
        expectSamePath(sources.engine.root, engine);
        expectSamePath(roots.cli, running);
        expectSamePath(roots.engine, engine);
    }, 30_000);

    it('keeps --engine-path temporary when inspecting engine sources and capabilities', () => {
        const { invoke } = unpackedCli();
        const pinned = join(dir, 'pinned');
        const temporary = join(dir, 'temporary');
        writeEngine(pinned);
        writeEngine(temporary);
        bindEngine(pinned);
        const inspect = (...args: string[]) => {
            const result = invoke(...args, 'tools', 'engine-update', 'sources');
            if (result.status !== 0) throw new Error(result.stderr + result.stdout);
            return JSON.parse(result.stdout).observed.sources.engine.root;
        };
        expectSamePath(inspect('--engine-path', temporary), temporary);
        expectSamePath(inspect(), pinned);
        const capabilities = (...args: string[]) => {
            const result = invoke(...args, 'tools', 'capabilities', '--project', game, '--json', '--kind', 'feature');
            if (result.status !== 0) throw new Error(result.stderr + result.stdout);
            return JSON.parse(result.stdout).roots.engine;
        };
        expectSamePath(capabilities('--engine-path', relative(game, temporary)), temporary);
        expectSamePath(capabilities(), pinned);
    }, 30_000);

    it('uses a different --engine-path version in inspection tools without changing the project pin', () => {
        const { invoke } = unpackedCli();
        const temporary = join(dir, 'temporary version');
        writeEngine(temporary);
        bindEngine(join(dir, 'pinned'), '4.0.0-beta.4');
        const inspect = (...args: string[]) => invoke('--engine-path', temporary, 'tools', ...args, '--project', game);
        const pkg = join(game, 'package.json');
        const before = readFileSync(pkg, 'utf8');
        const sources = inspect('engine-update', 'sources');
        const capabilities = inspect('capabilities', '--json', '--kind', 'feature');
        for (const result of [sources, capabilities]) {
            if (result.status !== 0) throw new Error(result.stderr + result.stdout);
        }
        expectSamePath(JSON.parse(sources.stdout).observed.sources.engine.root, temporary);
        expectSamePath(JSON.parse(capabilities.stdout).roots.engine, temporary);
        expect(readFileSync(pkg, 'utf8')).toBe(before);
    }, 30_000);

    it('honors engineSdk.selection.version over stale generated declarations during install, inspection and playtest', () => {
        const { running, invoke } = unpackedCli();
        const current = join(dir, 'current engine');
        writeEngine(current);
        writeFileSync(join(current, 'package.json'), '{"name":"fixture-engine","version":"4.0.0-beta.4"}');
        const legacy = join(dir, 'old all-in-one CLI');
        renameSync(sdk, legacy);
        const old = join(legacy, 'packages/engine/bin/.declarations/cc.d.ts');
        mkdirSync(dirname(old), { recursive: true });
        writeFileSync(old, 'declare module "cc" {}');
        const wrapper = join(game, 'temp/declarations');
        mkdirSync(wrapper, { recursive: true });
        writeFileSync(join(wrapper, 'cc.d.ts'), `/// <reference path="${relative(wrapper, old).split(sep).join('/')}"/>`);
        const version = '4.0.0-beta.4';
        bindEngine(current, version);
        const { resolveEngineSelection } = require(join(running, 'workflow/engine-path.js'));
        const expected = resolveEngineSelection(running, { projectRoot: game, explicitPath: current });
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
        bindEngine(current);
        for (const result of [preview(), invoke('agent', 'install', '--upgrade')]) {
            expect(result.status).not.toBe(0);
            expect(result.stderr).toContain('engineSdk.selection.version requires 4.0.0-beta.3');
        }
    }, 30_000);

    it('uses the project Engine SDK path with a split SDK and keeps explicit tool choices across upgrades', () => {
        rmSync(join(sdk, 'packages/engine'), { recursive: true });
        copyEngineResolver(sdk);
        const engine = join(dir, 'separate engine');
        const other = join(dir, 'updated engine');
        const environmentSdk = join(dir, 'environment SDK A');
        const environmentEngine = join(environmentSdk, 'packages/engine');
        writeEngine(engine);
        writeEngine(other);
        writeEngine(environmentEngine);
        mkdirSync(join(environmentSdk, 'dist'));
        writeFileSync(join(environmentSdk, 'package.json'), '{"name":"cocos-cli","version":"0.0.0-env"}');
        writeFileSync(join(environmentSdk, 'dist/cli.js'), 'console.log(JSON.stringify({ builder: "environment SDK A" })); process.exitCode = 1;');
        mkdirSync(join(game, 'settings'));
        const importMap = join(realpathSync.native(game), 'map.json');
        writeFileSync(importMap, JSON.stringify({ imports: { 'door-rules': './rules/main.mjs' } }));
        writeFileSync(join(game, 'cocos.config.json'), JSON.stringify({
            script: { importMap },
        }));
        const playwright = join(dir, 'playwright.cjs');
        writeFileSync(playwright, 'throw new Error("unexpected browser launch");');
        writeFileSync(join(sdk, 'dist/cli.js'), `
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
        mkdirSync(join(game, 'rules'));
        writeFileSync(join(game, 'assets/door.ts'), "export * from 'door-rules';");
        writeFileSync(join(game, 'rules/main.mjs'), "export * from './door.mjs';");
        writeFileSync(join(game, 'rules/door.mjs'), 'export const open = true;');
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
        const env = {
            COCOS_AGENT_SDK: environmentSdk,
            COCOS_AGENT_NODE: join(dir, 'deleted-node'),
            PLAYWRIGHT_MODULE: join(dir, 'deleted-playwright'),
            CHROME_BIN: join(dir, 'deleted-chrome'),
        };
        function conflictingEnvironment(...args: string[]) {
            const result = cliWithEnv(game, env, ...args);
            if (result.status !== 0) throw new Error(result.stderr + result.stdout);
            return result.stdout;
        }
        function sources(...args: string[]) {
            return JSON.parse(conflictingEnvironment('tools', 'engine-update', 'sources', ...args)).observed.sources;
        }
        expectSamePath(sources().cli.root, environmentSdk);
        bindEngine(engine);
        // The legacy SDK from the environment cannot honor this project's custom binding.
        expect(() => sources()).toThrow(/不支持.*engineSdk.selection/);

        const installed = run(game, '--playwright', playwright);
        if (installed.status !== 0) throw new Error(installed.stderr + installed.stdout);
        expectSamePath(observedEngine(), engine);
        const preview = runNode(`${webTools}/bench-preview.cjs`);
        const receipt = JSON.parse(preview.stdout);
        expect(receipt.stage).toBe('build');
        const { args, shadowProject, shadowDependencies, linkType, rule } = JSON.parse(readFileSync(join(game, receipt.evidence), 'utf8'));
        expect(rule).toBe('export const open = true;');
        expect(JSON.parse(readFileSync(join(game, 'cocos.config.json'), 'utf8')).script.importMap).toBe(importMap);
        expect(args.slice(0, 4)).toEqual(['--engine-path', expect.any(String), 'build', '--project']);
        expectSamePath(args[1], engine);
        expect(isAbsolute(args[4])).toBe(true);
        expect(shadowProject).not.toBe(realpathSync.native(game));
        expect(existsSync(shadowProject)).toBe(false);
        expectSamePath(shadowDependencies, join(game, 'node_modules'));
        if (process.platform === 'win32') {
            expect(linkType).toBe('Junction');
        }

        // A per-command selection overrides the project without rebinding future runs.
        function verifyOverride() {
            const result = cliWithEnv(game, { COCOS_ENGINE_ROOT: engine },
                '--engine-path', relative(game, other), 'tools', 'playtest');
            const selected = JSON.parse(result.stdout);
            expect(selected).toMatchObject({ stage: 'build', build_exit_code: 1, reused: false });
            expectSamePath(selected.engine, other);
            const log = JSON.parse(readFileSync(join(game, selected.build_evidence), 'utf8'));
            expect(log.args.slice(0, 4)).toEqual(['--engine-path', expect.any(String), 'build', '--project']);
            expectSamePath(log.args[1], other);
            expectSamePath(observedEngine(), engine);
        }
        verifyOverride();

        // The first install saved the current Node as a fallback, so an environment override still applies.
        const unpinned = runNode(`${webTools}/bench-preview.cjs`, { env });
        expect(JSON.parse(unpinned.stdout)).toMatchObject({ stage: 'setup', diagnostic: expect.stringContaining('--node') });

        conflictingEnvironment('agent', 'install', '--sdk', sdk, '--with-browser', '--node', process.execPath,
            '--playwright', playwright, '--chrome', process.execPath);
        // A one-off inspection may use another SDK without changing the project's binding.
        expectSamePath(sources('--cli', environmentSdk).cli.root, environmentSdk);
        const { roots: capabilities } = JSON.parse(conflictingEnvironment(
            'tools', 'capabilities', '--project', game, '--json', '--kind', 'feature',
        ));
        conflictingEnvironment('tools', 'engine-update', '--auto', 'check');
        const pinnedSources = sources();
        const pinnedPreview = runNode(`${webTools}/bench-preview.cjs`, { env });
        const pinnedReceipt = JSON.parse(pinnedPreview.stdout);
        expect(pinnedReceipt).toMatchObject({ stage: 'build', build_exit_code: 1 });
        expect(pinnedReceipt.evidence).not.toBe(receipt.evidence);
        const { builder } = JSON.parse(readFileSync(join(game, pinnedReceipt.evidence), 'utf8'));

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
            capabilitiesSdk: realpathSync.native(sdk),
            capabilitiesEngine: realpathSync.native(engine),
            learningSdk: realpathSync.native(sdk),
            learningEngine: realpathSync.native(engine),
            previewSdk: realpathSync.native(sdk),
            previewEngine: realpathSync.native(engine),
            builder: 'project SDK B',
            upgradedSdk: realpathSync.native(sdk),
            upgradedEngine: realpathSync.native(engine),
        });

        bindEngine(other);
        expectSamePath(observedEngine(), other);

        const override = run(dir, '--project', game, '--engine-path', engine);
        if (override.status !== 0) throw new Error(override.stderr + override.stdout);
        expectSamePath(observedEngine(), engine);
        verifyOverride();

        // A pre-upgrade pinned client cannot acknowledge the override, including on --serve.
        const old = 'throw new Error("old launcher should not run");';
        writeFileSync(join(game, webTools, 'bench-preview.cjs'), old);
        writeFileSync(join(game, '.cocos-agent/preview-client.sha256'), createHash('sha256').update(old).digest('hex'));
        const stale = cli(game, '--engine-path', other, 'tools', 'playtest', '--serve');
        expect(stale.status).toBe(2);
        expect(JSON.parse(stale.stdout)).toMatchObject({ status: 'UNVERIFIED', diagnostic: expect.stringContaining('--upgrade') });
    }, 60_000);

    it('limits standalone playtest build records to Web targets', () => {
        const result = cli(game, 'build', '--project', game, '--platform', 'android', '--playtest-proof');
        expect(result.status).toBe(1);
        expect(result.stderr).toContain('--playtest-proof requires web-mobile or web-desktop');
        expect(existsSync(join(game, '.cocos-agent'))).toBe(false);
    }, 15_000);

    it('checks staged metadata through the CLI tools command', () => {
        function git(...args: string[]) {
            const result = spawnSync('git', args, { cwd: game, encoding: 'utf8' });
            if (result.status !== 0) throw new Error(result.stderr + result.stdout);
        }

        git('init', '-q');
        const files = ['assets/Example.ts', 'assets/Movement.js', 'assets/A.cjs', 'assets/B.mjs', 'assets/Rules.json'];
        for (const file of files) writeFileSync(join(game, file), file.endsWith('.json') ? '{}' : 'const value = 1;\n');
        git('add', '--', ...files);
        for (const [i, file] of files.entries()) writeFileSync(join(game, file + '.meta'), JSON.stringify({ uuid: `asset-${i}` }));
        const missing = cli(dir, 'tools', 'check-assets', '--project', game);
        expect(missing.status).toBe(1);
        for (const file of files) expect(missing.stderr).toContain(file);

        git('add', '--', ...files.map(file => file + '.meta'));
        expect(cli(dir, 'tools', 'check-assets', '--project', game).status).toBe(0);
    }, 30_000);

    it('retains the learned engine baseline and applies an approved incremental update', () => {
        const engine = join(dir, 'learning engine');
        writeEngine(engine);
        const effect = join(engine, 'editor/assets/default_file_content/effect/example.effect');
        mkdirSync(resolve(effect, '..'), { recursive: true });
        writeFileSync(effect, 'first version\n');

        function learn(...args: string[]) {
            const result = cli(game, 'tools', 'engine-update', ...args);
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
        const report = join(dir, 'learning-report.json');
        writeFileSync(report, JSON.stringify({ effect: {
            usage: 'Use the second Effect example', evidence: changedPath,
            paths: [changedPath], verification: 'Read the observed fixture change',
        } }));
        expect(cli(game, 'tools', 'engine-update', 'apply', revision, '--report', report).status).toBe(1);
        learn('begin', revision);
        expect(learn('apply', revision, '--report', report)).toContain(`CURRENT ${revision}`);
        expect(learn('notes', '--area', 'effect')).toContain('Use the second Effect example');
        expect(learn('check')).toContain(`CURRENT ${revision}`);
    }, 60_000);

    it('returns a nonzero exit status for a non-game and leaves it untouched', () => {
        expect(run(dir).status).not.toBe(0);
        expect(existsSync(join(dir, 'AGENTS.md'))).toBe(false);
    }, 15_000);

    it('keeps new host registrations opt-in and binds the CLI goal to the original acceptance plan', () => {
        expect(run(game, '--host', 'codex').status).toBe(0);
        const config = join(game, '.codex/hooks.json');
        const original = readFileSync(config, 'utf8');
        expect(original).toContain('host-bridge.cjs');
        expect(run(game, '--upgrade').status).toBe(0);
        expect(readFileSync(config, 'utf8')).toBe(original);
        expect(existsSync(join(game, '.github/hooks'))).toBe(false);
        expect(existsSync(join(game, '.vscode/settings.json'))).toBe(false);
        expect(JSON.parse(cli(game, 'tools', 'profile').stdout)).toMatchObject({ major: 4, mode: 'cli' });
        const plan = join(game, 'settings/game-agent-playtest.json');
        mkdirSync(dirname(plan), { recursive: true });
        writeFileSync(plan, JSON.stringify({ scene: 'assets/Demo.scene', intent: 'Fire',
            steps: [{ requirement: 'Fire', inputs: [{ key: 'Space' }], observe: { node: 'Ship', field: 'count' }, before: 0, after: 3 }] }));
        const goal = cli(game, 'agent', 'goal', 'set');
        expect(goal.status).toBe(0);
        writeFileSync(plan, readFileSync(plan, 'utf8').replace('"after":3', '"after":2'));
        const verify = cli(game, 'agent', 'goal', 'verify');
        expect(verify.status).toBe(2);
        expect(JSON.parse(verify.stdout)).toMatchObject({ status: 'UNVERIFIED', stage: 'qa' });
        expect(cli(dir, 'agent', 'goal', 'clear', JSON.parse(goal.stdout).goal, '--project', game).status).toBe(0);
        expect(run(game, '--host', 'pink', '--upgrade').status).toBe(0);
        expect(readFileSync(config, 'utf8')).toBe(original);
        expect(existsSync(join(game, '.github/hooks/cocos-game-development-preview.json'))).toBe(true);
    }, 60_000);

    it('identifies Creator 3.8 without installing the 4.x runtime or reading an unrelated SDK', () => {
        writeFileSync(join(game, 'package.json'), JSON.stringify({ creator: { version: '3.8.8' } }));
        mkdirSync(join(game, 'settings'), { recursive: true });
        const profile = cli(game, 'tools', 'profile', '--guide');
        expect(profile.status).toBe(0);
        expect(profile.stdout).toContain('creator-3');
        expect(profile.stdout).not.toContain('cocos-4');
        expect(run(game, '--host', 'claude').status).not.toBe(0);
        for (const path of ['.claude', 'AGENTS.md', '.cocos-agent', '.github', '.vscode']) {
            expect(existsSync(join(game, path))).toBe(false);
        }
    }, 20_000);

    it('passes the standalone host, goal and headless contracts', () => {
        const bundle = join(root, 'static/game-tools/cocos-game-development');
        const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--test', '--test-concurrency=1',
            join(bundle, 'scripts/game-goal.test.cjs'), join(bundle, 'scripts/headless.test.cjs'),
            join(bundle, 'hooks/host-bridge.test.cjs')], { cwd: root, env: testEnvironment(), encoding: 'utf8' });
        if (result.status !== 0) throw new Error(result.stderr + result.stdout);
    }, 120_000);

    it('passes the standalone Node learning, hook, and Web contracts', () => {
        const bundled = join(root, 'static/game-tools/cocos-game-development');
        const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--test', '--test-concurrency=1',
            join(root, 'tests/game-tools-hooks.test.cjs'), join(root, 'tests/game-tools-sdk-packaging.test.cjs'),
            join(root, 'tests/game-tools-agent-update.test.cjs'),
            join(bundled, 'scripts/test_engine_node.cjs'),
            join(bundled, 'web-playtest/mounts.test.cjs'), join(bundled, 'web-playtest/state.test.cjs'),
            join(bundled, 'web-playtest/client.test.cjs'), join(bundled, 'web-playtest/browser-controls.test.cjs'),
            join(root, 'tests/game-tools-browser.test.cjs')], {
            cwd: root, env: testEnvironment(), encoding: 'utf8',
        });
        if (result.status !== 0) throw new Error(result.stderr + result.stdout);
    }, process.env.PLAYWRIGHT_MODULE ? 240_000 : 120_000);
});
