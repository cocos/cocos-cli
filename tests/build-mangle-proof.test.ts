import { Command } from 'commander';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import BuildCommand from '../src/commands/build';
import { takeBuildObserver } from '../src/core/base/build-observer';
import { ensureMangleConfig, defaultMangleConfig } from '../src/core/builder/worker/builder/asset-handler/script/default-mangle-config';
import { parseMangleConfig } from '../src/core/builder/worker/builder/asset-handler/script/mangle-config-parser';

const mockBuild = jest.fn();
const mockProject = jest.fn();
let mockSdk: string;
let mockEngine: string;
jest.mock('../src/api/index', () => ({}));
jest.mock('../src/core/launcher', () => class {
    async import() {}
    async close() {}
    build = mockBuild;
});
jest.mock('../src/core/engine/parts', () => ({ ensureEnginePlatform: jest.fn() }));
jest.mock('../src/core/builder/share/builder-config', () => ({ getProject: (key: string) => mockProject(key) }));
jest.mock('../src/core/extension-roots', () => ({ resolveBuiltinExtensionsRoot: () => undefined }));
jest.mock('../src/global', () => ({
    GlobalConfig: {},
    GlobalPaths: { get workspace() { return mockSdk; }, get enginePath() { return mockEngine; } },
    getEnginePathOverride: () => mockEngine,
}));
jest.mock('../src/commands/tools', () => ({
    gameToolPath: (file: string) => join(__dirname, '../static/game-tools/cocos-game-development', file),
}));

describe('Web playtest proof with effective builder options', () => {
    let dir: string;
    let project: string;
    let file: string;

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'cocos-proof-mangle-'));
        mockSdk = join(dir, 'sdk');
        mockEngine = join(dir, 'engine');
        project = join(dir, 'game');
        file = join(project, 'engine-mangle-config.json');
        for (const root of [mockSdk, mockEngine, project]) {
            mkdirSync(root);
            writeFileSync(join(root, 'package.json'), '{"version":"4.0.0"}');
        }
        mkdirSync(join(project, 'assets'));
        mockProject.mockImplementation(async key => key === 'common' ? { mangleProperties: true } : {});
        mockBuild.mockReset();
    });

    afterEach(() => {
        jest.restoreAllMocks();
        rmSync(dir, { recursive: true, force: true });
    });

    // Keep the command's option merge and the gate's actual before/after hashes.
    // Stand in for the compiler so the test needs no engine install or browser.
    async function build(options: object, during?: () => void, platform = 'web-mobile', templateDirname?: string) {
        const config = join(dir, 'build.json');
        writeFileSync(config, JSON.stringify(options));
        const output = join(project, 'build');
        mockBuild.mockImplementation(async (targetPlatform, raw) => {
            const beforeRun = takeBuildObserver(raw);
            if (!beforeRun) throw new Error('Missing build observer');
            const { PluginManager } = await import('../src/core/builder/manager/plugin');
            const manager = new PluginManager();
            jest.spyOn(manager, 'checkCommonOptionByKey').mockResolvedValue({ valid: true });
            raw.taskName ||= targetPlatform;
            await beforeRun(raw.skipCheck ? raw : await manager.checkOptions(raw), templateDirname);
            during?.();
            mkdirSync(output, { recursive: true });
            writeFileSync(join(output, 'index.html'), '<html></html>');
            return { code: 0, dest: output };
        });
        const exit = jest.spyOn(process, 'exit').mockClear().mockImplementation(() => undefined as never);
        const error = jest.spyOn(console, 'error').mockClear().mockImplementation(() => {});
        const cli = new Command();
        new BuildCommand(cli).register();
        await cli.parseAsync(['build', '--project', project, '--platform', platform, '--build-config', config, '--playtest-proof'], { from: 'user' });
        if (error.mock.calls.length) throw error.mock.calls[0][1];
        expect(exit).toHaveBeenCalledWith(0);
    }

    it.each([
        { platform: 'web-desktop', dirname: undefined, skipCheck: false },
        { platform: 'web-mobile', dirname: 'shared-web', skipCheck: true },
    ])('rechecks the selected task and platform templates for $platform', async ({ platform, dirname, skipCheck }) => {
        const { deliveryFingerprint } = require('../static/game-tools/cocos-game-development/scripts/playtest-gate.cjs');
        const templates = join(project, 'build-templates');
        const taskName = 'challenge';
        const platformDir = dirname || platform;
        for (const name of [taskName, platformDir, 'web-mobile']) mkdirSync(join(templates, name), { recursive: true });
        const unused = join(templates, 'web-mobile', 'index.ejs');
        const overridden = join(templates, platformDir, 'index.ejs');
        const selected = join(templates, platformDir, 'index.js.ejs');
        const partial = join(project, 'controls.ejs');
        for (const entry of [unused, overridden]) writeFileSync(entry, '<%- include(dynamicPath) %>');
        writeFileSync(join(templates, taskName, 'index.ejs'), '<%- include("../../controls") %>');
        writeFileSync(partial, 'enabled');
        writeFileSync(selected, 'start();');

        const run = (during?: () => void) => build({ taskName, skipCheck }, during, platform, dirname);
        await run(() => appendFileSync(unused, ' '));
        const path = join(project, '.cocos-agent/playtests/standalone-build-v5.json');
        const proof = JSON.parse(readFileSync(path, 'utf8'));
        expect(proof.toolchain.templates).toEqual({ platform, taskName, dirname: platformDir });
        const original = deliveryFingerprint(project);
        appendFileSync(overridden, ' ');
        expect(deliveryFingerprint(project)).toBe(original);
        writeFileSync(partial, 'disabled');
        expect(deliveryFingerprint(project)).not.toBe(original);
        writeFileSync(partial, 'enabled');
        expect(deliveryFingerprint(project)).toBe(original);
        proof.toolchain.templates.dirname = '../outside';
        writeFileSync(path, JSON.stringify(proof));
        expect(() => deliveryFingerprint(project)).toThrow();
        delete proof.toolchain.templates;
        writeFileSync(path, JSON.stringify(proof));
        expect(() => deliveryFingerprint(project)).toThrow('缺少 Web 构建模板选择记录');
        await expect(run(() => appendFileSync(selected, ' '))).rejects.toThrow('构建期间游戏输入已改变');
    });

    it.each([false, true])('preserves a build label with punctuation (platform templates: %s)', async (custom) => {
        const { deliveryFingerprint } = require('../static/game-tools/cocos-game-development/scripts/playtest-gate.cjs');
        const taskName = 'Release: Web';
        const templates = join(project, 'build-templates');
        const platform = join(templates, 'web-mobile');
        const entry = join(platform, 'index.ejs');
        if (custom) {
            mkdirSync(platform, { recursive: true });
            writeFileSync(entry, 'mobile');
        }
        await build({ taskName });
        const proof = JSON.parse(readFileSync(join(project, '.cocos-agent/playtests/standalone-build-v5.json'), 'utf8'));
        expect(proof.toolchain.templates.taskName).toBe(taskName);
        const snapshot = deliveryFingerprint(project);
        mkdirSync(platform, { recursive: true });
        writeFileSync(entry, 'updated');
        expect(deliveryFingerprint(project)).not.toBe(snapshot);
    });

    it('tracks the actual inherited compiler when the profile clears a whole Web key', async () => {
        const { BaseConfiguration } = await import('../src/core/configuration/script/config');
        const { PluginManager } = await import('../src/core/builder/manager/plugin');
        const { buildInputFingerprint } = require('../static/game-tools/cocos-game-development/web-playtest/build-inputs.cjs');
        const { managedWebOptions } = require('../static/game-tools/cocos-game-development/scripts/project-files.cjs');
        const compiler = join(dir, 'inherited');
        mkdirSync(compiler);
        const source = join(compiler, 'compiler.js');
        writeFileSync(source, 'original');
        writeFileSync(join(compiler, 'package.json'), '{}');
        const web = { engineInfo: { typescript: { path: compiler } } };
        const builder = { common: {}, platforms: { 'web-mobile': web } };
        const profile = { common: null, platforms: { 'web-mobile': null } };
        for (const [folder, value] of [['settings', builder], ['profiles', profile]] as const) {
            mkdirSync(join(project, folder));
            writeFileSync(join(project, folder, 'cocos.config.json'), JSON.stringify({ builder: value }));
        }
        const config = new BaseConfiguration('builder');
        Object.assign(config.getAll('project')!, builder);
        Object.assign(config.getAll('local')!, profile);
        mockProject.mockImplementation((key: string) => config.get(key));
        const actual = await new PluginManager().getOptionsByPlatform('web-mobile');
        const artifacts = join(project, 'temp');
        mkdirSync(artifacts);
        const tool = join(mockSdk, 'index.js');
        writeFileSync(tool, 'module.exports = {};');
        const fingerprint = () => buildInputFingerprint({ engine: mockEngine, sdk: mockSdk,
            node: tool, chrome: tool, playwright: tool }, project, artifacts);
        expect(actual.engineInfo).toEqual(web.engineInfo);
        expect(managedWebOptions(project).engineInfo).toEqual(actual.engineInfo);
        const previous = fingerprint();
        expect(previous.reusable).toBe(true);
        expect(previous.compileEngine).toBe(compiler);
        appendFileSync(source, 'changed');
        expect(fingerprint().digest).not.toBe(previous.digest);
        // A nested null is still an explicit override. A root Web key is migrated into local scope.
        writeFileSync(join(project, 'profiles/cocos.config.json'), JSON.stringify({
            builder: { platforms: { 'web-mobile': { engineInfo: null } } },
        }));
        expect(managedWebOptions(project).engineInfo).toBeNull();
        writeFileSync(join(project, 'profiles/cocos.config.json'), '{}');
        writeFileSync(join(project, 'cocos.config.json'), JSON.stringify({
            builder: { platforms: { 'web-mobile': { engineInfo: { typescript: { path: mockEngine } } } } },
        }));
        expect(managedWebOptions(project).engineInfo.typescript.path).toBe(mockEngine);
    });

    it('materializes the inherited default before the very first proof and retains its exact bytes', async () => {
        await build({}, () => {
            expect(parseMangleConfig(file, 'HTML5')?.mangleList).toEqual(defaultMangleConfig.COMMON.mangleList);
        });
        expect(JSON.parse(readFileSync(file, 'utf8')).__doc_url__).toContain('mangle-properties.html');
        expect(defaultMangleConfig.__doc_url__).toBe('');
    });

    it.each([
        [false, true, undefined, false, true],
        [true, false, undefined, false, false],
        [true, true, false, false, false],
        [false, false, true, false, true],
        [true, true, undefined, true, false],
    ])('honors common %s, platform %s, explicit %s, skipCheck %s', async (common, platform, explicit, skipCheck, enabled) => {
        mockProject.mockImplementation(async key => ({ mangleProperties: key === 'common' ? common : platform }));
        await build({ mangleProperties: explicit, skipCheck });
        expect(existsSync(file)).toBe(enabled);
    });

    it.each(['common', 'platforms.web-mobile'])('rejects a change inside a compiler inherited from %s', async key => {
        const compiler = join(dir, 'compiler B');
        mkdirSync(compiler);
        const input = join(compiler, 'package.json');
        writeFileSync(input, '{"version":"4.0.0"}');
        mockProject.mockImplementation(async name => name === key
            ? { engineInfo: { typescript: { path: compiler } } } : {});
        await expect(build({}, () => appendFileSync(input, ' '))).rejects.toThrow('构建期间游戏输入已改变');
        const proof = join(project, '.cocos-agent/playtests/standalone-build-v5.json');
        expect(JSON.parse(readFileSync(proof, 'utf8')).inputs).toBeUndefined();
        await build({});
        expect(JSON.parse(readFileSync(proof, 'utf8')).toolchain).toMatchObject({
            engine: mockEngine, compileEngine: compiler,
        });
        await build({ engineInfo: { typescript: { path: mockEngine } } }, () => appendFileSync(input, ' '));
        expect(JSON.parse(readFileSync(proof, 'utf8')).toolchain.compileEngine).toBe(mockEngine);
    });

    it('preserves custom configuration and rejects even a byte-only edit while building', async () => {
        const custom = '{"HTML5":{"mangleList":["Player.score"]}}\n';
        writeFileSync(file, custom);
        await expect(build({ mangleProperties: true }, () => {
            expect(readFileSync(file, 'utf8')).toBe(custom);
            appendFileSync(file, ' ');
        })).rejects.toThrow('构建期间游戏输入已改变');
        expect(readFileSync(file, 'utf8')).toBe(custom + ' ');
    });

    it('does not replace a configuration created concurrently', async () => {
        const publish = fs.link;
        jest.spyOn(fs, 'link').mockImplementationOnce(async (input, output) => {
            writeFileSync(file, '{}', { flag: 'wx' });
            await publish(input, output);
        });
        await ensureMangleConfig(project);
        expect(readFileSync(file, 'utf8')).toBe('{}');
        expect(readdirSync(project).filter(name => name.startsWith('.mangle-'))).toEqual([]);
    });

    it('can publish defaults on a project volume without hard links', async () => {
        jest.spyOn(fs, 'link').mockRejectedValue(Object.assign(new Error('unsupported'), { code: 'ENOTSUP' }));
        await ensureMangleConfig(project);
        expect(parseMangleConfig(file, 'HTML5')?.mangleList).toEqual(defaultMangleConfig.COMMON.mangleList);
        expect(readdirSync(project).filter(name => name.startsWith('.mangle-'))).toEqual([]);
    });
});
