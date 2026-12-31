import { existsSync, mkdirSync, realpathSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const mockInitialize = jest.fn();
let workspace: string;

jest.mock('../../../global', () => ({
    GlobalPaths: { get workspace() { return workspace; } },
    getEnginePathOverride: () => undefined,
    activateEngine: (selection: unknown) => selection,
}));
jest.mock('../../configuration', () => ({
    configurationManager: { initialize: (...args: unknown[]) => mockInitialize(...args) },
    configurationRegistry: {},
}));
jest.mock('../../../../workflow/engine-compatibility', () => ({
    checkEngineCompatibility: () => ({}), describePolicy: () => '', readPolicy: () => ({}),
}));

import { selectProjectEngine } from '../selection';

describe('selecting the engine of a project without opening the project', () => {
    let base: string;
    beforeAll(() => { base = mkdtempSync(join(tmpdir(), 'select-project-engine-')); workspace = join(base, 'cli'); mkdirSync(workspace); });
    afterAll(() => rmSync(base, { recursive: true, force: true }));

    it('rejects an empty path before opening the current directory as a project', async () => {
        await expect(selectProjectEngine('')).rejects.toMatchObject({ code: 'ENGINE_CONFIG_INVALID' });
        expect(mockInitialize).not.toHaveBeenCalled();
    });

    it('reads the engine from package.json and leaves its files alone', async () => {
        const engine = join(base, 'engine');
        mkdirSync(engine);
        writeFileSync(join(engine, 'package.json'), JSON.stringify({ version: '4.0.0' }));
        const project = join(base, 'legacy-project');
        mkdirSync(project);
        const legacy = JSON.stringify({ engineSdk: { path: '../ignored' } });
        writeFileSync(join(project, 'package.json'), JSON.stringify({ engineSdk: { selection: { type: 'custom', dirName: 'engine', version: '4.0.0' } } }));
        writeFileSync(join(project, 'cocos.config.json'), legacy);

        const previous = process.env.COCOS_ENGINE_STORE;
        process.env.COCOS_ENGINE_STORE = base;
        writeFileSync(join(base, 'config.json'), JSON.stringify({ engineSdk: { customEngines: [engine] } }));
        const selection = await selectProjectEngine(project, undefined, { readOnly: true }).finally(() => {
            if (previous === undefined) delete process.env.COCOS_ENGINE_STORE;
            else process.env.COCOS_ENGINE_STORE = previous;
        });

        expect(selection).toMatchObject({ path: realpathSync(engine), version: '4.0.0', source: 'project' });
        expect(mockInitialize).not.toHaveBeenCalled();
        // 旧配置没有被迁移，也没有建出 settings、profile
        expect(readFileSync(join(project, 'cocos.config.json'), 'utf8')).toBe(legacy);
        expect(readdirSync(project)).toEqual(['cocos.config.json', 'package.json']);
        expect(existsSync(join(project, 'settings'))).toBe(false);
    });
});
