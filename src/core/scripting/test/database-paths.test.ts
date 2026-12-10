import { mkdtemp, readJSON, remove } from 'fs-extra';
import { tmpdir } from 'os';
import { join } from 'path';
import { TypeScriptConfigBuilder } from '../intelligence';

jest.mock('../../engine', () => ({ Engine: { getConfig: () => ({ macroCustom: [] }) } }));
jest.mock('@cocos/ccbuild', () => ({
    StatsQuery: { create: async () => ({ constantManager: { genCCEnv: () => '' } }) },
}));

describe('script database paths', () => {
    it('refreshes cached and generated paths after adding and removing a database', async () => {
        const project = await mkdtemp(join(tmpdir(), 'cocos-db-paths-'));
        try {
            const builder = new TypeScriptConfigBuilder(project, join(project, 'engine'));
            const internal = { dbID: 'internal', target: join(project, 'internal') };
            const extension = { dbID: 'extension-runtime', target: join(project, 'runtime') };
            builder.setDbURLInfos([internal]);
            await builder.getCompilerOptions();
            await builder.getInternalDbURLInfos();

            builder.setDbURLInfos([internal, extension]);
            expect((await builder.getCompilerOptions()).paths?.['db://extension-runtime/*'])
                .toEqual([join(project, 'runtime', '*')]);
            expect(await builder.getInternalDbURLInfos()).toContainEqual({
                dbURL: 'db://extension-runtime/', target: join(project, 'runtime'),
            });
            const generated = await readJSON(join(project, 'temp', 'tsconfig.cocos.json'));
            expect(generated.compilerOptions.paths['db://extension-runtime/*']).toEqual([join(project, 'runtime', '*')]);

            builder.setDbURLInfos([internal]);
            expect((await builder.getCompilerOptions()).paths).not.toHaveProperty('db://extension-runtime/*');
        } finally {
            await remove(project);
        }
    });
});
