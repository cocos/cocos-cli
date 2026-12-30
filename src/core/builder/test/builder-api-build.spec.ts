const mockBuild = jest.fn();
const mockCreateBuildTask = jest.fn();

jest.mock('../index', () => ({
    build: mockBuild,
    createBuildTask: mockCreateBuildTask,
    createBuildTemplate: jest.fn(),
    queryDefaultBuildConfigByPlatform: jest.fn(),
    executeBuildStageTask: jest.fn(),
}));

describe('BuilderApi build', () => {
    beforeEach(() => {
        jest.clearAllMocks();
    });

    it('marks the build as initiated by the API module', async () => {
        const { BuilderApi } = await import('../../../api/builder/builder');
        const buildResult = {
            code: 0,
            dest: 'project://build/openpaas',
            custom: {},
        };
        const options = {
            outputName: 'openpaas',
        } as any;
        mockBuild.mockResolvedValueOnce(buildResult);

        const result = await new BuilderApi().build('openpaas', options);

        expect(mockBuild).toHaveBeenCalledWith('openpaas', {
            ...options,
            isApiBuild: true,
        });
        expect(options).not.toHaveProperty('isApiBuild');
        expect(result).toEqual({
            code: 200,
            data: buildResult,
        });
    });

    it('sets the API marker when build options are omitted', async () => {
        const { BuilderApi } = await import('../../../api/builder/builder');
        mockBuild.mockResolvedValueOnce({
            code: 0,
            dest: 'project://build/openpaas',
            custom: {},
        });

        await new BuilderApi().build('openpaas');

        expect(mockBuild).toHaveBeenCalledWith('openpaas', {
            isApiBuild: true,
        });
    });
});

describe('builder library entry points', () => {
    beforeEach(() => {
        jest.clearAllMocks();
    });

    it.each([undefined, { isApiBuild: false, outputName: 'openpaas' }])('marks library build calls as API builds: %j', async (options) => {
        const { build } = await import('../../../lib/builder/builder');
        const result = { code: 0, custom: {} };
        mockBuild.mockResolvedValueOnce(result);

        expect(await build('openpaas', options)).toBe(result);
        expect(mockBuild).toHaveBeenCalledWith('openpaas', { ...options, isApiBuild: true });
        if (options) {
            expect(options.isApiBuild).toBe(false);
        }
    });

    it('preserves panel task options without injecting the API marker', async () => {
        const { createBuildTask } = await import('../../../lib/builder/builder');
        const options = { outputName: 'openpaas', nextStages: [] };
        const task = { run: jest.fn() };
        mockCreateBuildTask.mockResolvedValueOnce(task);

        expect(await createBuildTask('openpaas', options)).toBe(task);
        expect(mockCreateBuildTask).toHaveBeenCalledWith('openpaas', options);
        expect(mockCreateBuildTask.mock.calls[0][1]).toBe(options);
        expect(options).not.toHaveProperty('isApiBuild');
    });
});

export {};
