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

    it('reads the engine setting of a legacy project and leaves its files alone', async () => {
        const engine = join(base, 'engine');
        mkdirSync(engine);
        writeFileSync(join(engine, 'package.json'), JSON.stringify({ version: '4.0.0' }));
        const project = join(base, 'legacy-project');
        mkdirSync(project);
        const legacy = JSON.stringify({ engineSdk: { path: '../engine' } });
        writeFileSync(join(project, 'cocos.config.json'), legacy);

        const selection = await selectProjectEngine(project, undefined, { readOnly: true });

        expect(selection).toMatchObject({ path: realpathSync(engine), version: '4.0.0', source: 'project' });
        expect(mockInitialize).not.toHaveBeenCalled();
        // 旧配置没有被迁移，也没有建出 settings、profile
        expect(readFileSync(join(project, 'cocos.config.json'), 'utf8')).toBe(legacy);
        expect(readdirSync(project)).toEqual(['cocos.config.json']);
        expect(existsSync(join(project, 'settings'))).toBe(false);
    });
});
