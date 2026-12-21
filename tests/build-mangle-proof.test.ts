import { Command } from 'commander';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import BuildCommand from '../src/commands/build';
import { ensureMangleConfig, defaultMangleConfig } from '../src/core/builder/worker/builder/asset-handler/script/default-mangle-config';
import { parseMangleConfig } from '../src/core/builder/worker/builder/asset-handler/script/mangle-config-parser';

const mockBuild = jest.fn();
const mockOptions = jest.fn();
let mockSdk: string;
let mockEngine: string;
jest.mock('../src/api/index', () => ({}));
jest.mock('../src/core/launcher', () => class {
    async import() {}
    async close() {}
    build = mockBuild;
});
jest.mock('../src/core/engine/parts', () => ({ ensureEnginePlatform: jest.fn() }));
jest.mock('../src/core/builder/share/builder-config', () => ({ init: jest.fn(), getProject: mockOptions }));
jest.mock('../src/core/extension-roots', () => ({ resolveBuiltinExtensionsRoot: () => undefined }));
jest.mock('../src/global', () => ({
    GlobalConfig: {},
    GlobalPaths: { get workspace() { return mockSdk; }, get enginePath() { return mockEngine; } },
    getEnginePathOverride: () => mockEngine,
}));
jest.mock('../src/commands/tools', () => ({
    gameToolPath: (file: string) => join(__dirname, '../static/game-tools/cocos-game-development', file),
}));

describe('Web playtest proof with property mangling', () => {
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
        mockOptions.mockResolvedValue({ common: { mangleProperties: true }, platforms: {} });
        mockBuild.mockReset();
    });

    afterEach(() => {
        jest.restoreAllMocks();
        rmSync(dir, { recursive: true, force: true });
    });

    // Keep the command's option merge and the gate's actual before/after hashes.
    // Stand in for the compiler so the test needs no engine install or browser.
    async function build(options: object, during?: () => void) {
        const config = join(dir, 'build.json');
        writeFileSync(config, JSON.stringify(options));
        const output = join(project, 'build');
        mockBuild.mockImplementation(async () => {
            during?.();
            mkdirSync(output, { recursive: true });
            writeFileSync(join(output, 'index.html'), '<html></html>');
            return { code: 0, dest: output };
        });
        const exit = jest.spyOn(process, 'exit').mockImplementation(() => undefined as never);
        const error = jest.spyOn(console, 'error').mockImplementation(() => {});
        const cli = new Command();
        new BuildCommand(cli).register();
        await cli.parseAsync(['build', '--project', project, '--platform', 'web-mobile', '--build-config', config, '--playtest-proof'], { from: 'user' });
        if (error.mock.calls.length) throw error.mock.calls[0][1];
        expect(exit).toHaveBeenCalledWith(0);
    }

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
        mockOptions.mockResolvedValue({
            common: { mangleProperties: common },
            platforms: { 'web-mobile': { mangleProperties: platform } },
        });
        await build({ mangleProperties: explicit, skipCheck });
        expect(existsSync(file)).toBe(enabled);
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
