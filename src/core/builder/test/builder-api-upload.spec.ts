const mockExecuteBuildStageTask = jest.fn();

jest.mock('../index', () => ({
    build: jest.fn(),
    queryDefaultBuildConfigByPlatform: jest.fn(),
    executeBuildStageTask: mockExecuteBuildStageTask,
}));

describe('BuilderApi upload', () => {
    beforeEach(() => {
        jest.clearAllMocks();
    });

    it('executes upload stage and returns successful upload result', async () => {
        const { BuilderApi } = await import('../../../api/builder/builder');
        const uploadResult = {
            code: 0,
            dest: 'project://build/openpaas',
            custom: {
                upload: {
                    success: true,
                    packageId: 'pkg-1',
                },
            },
        };
        mockExecuteBuildStageTask.mockResolvedValueOnce(uploadResult);

        const result = await new BuilderApi().upload('openpaas', 'build/openpaas');

        expect(mockExecuteBuildStageTask).toHaveBeenCalledWith('openpaas', 'upload', {
            dest: 'build/openpaas',
            platform: 'openpaas',
            packages: undefined,
        });
        expect(result).toEqual({
            code: 200,
            data: uploadResult,
        });
    });

    it('passes accessToken to upload stage package options', async () => {
        const { BuilderApi } = await import('../../../api/builder/builder');
        mockExecuteBuildStageTask.mockResolvedValueOnce({
            code: 0,
            dest: 'project://build/openpaas',
            custom: {},
        });

        await new BuilderApi().upload('openpaas', 'build/openpaas', 'token-1');

        expect(mockExecuteBuildStageTask).toHaveBeenCalledWith('openpaas', 'upload', {
            dest: 'build/openpaas',
            platform: 'openpaas',
            packages: {
                openpaas: {
                    accessToken: 'token-1',
                },
            },
        });
    });

    it('passes WeChat upload options through platform packages', async () => {
        const { BuilderApi } = await import('../../../api/builder/builder');
        const uploadOptions = {
            version: '1.0.0',
            desc: '中文备注',
            privateKeyPath: 'C:/ci secrets/upload.key',
        };
        const uploadResult = {
            code: 0,
            dest: 'project://build/wechatgame',
            custom: { upload: { platform: 'wechatgame', appid: 'wx-test', version: '1.0.0' } },
        };
        mockExecuteBuildStageTask.mockResolvedValueOnce(uploadResult);

        const result = await new BuilderApi().upload('wechatgame', 'build/wechatgame', undefined, uploadOptions);

        expect(mockExecuteBuildStageTask).toHaveBeenCalledWith('wechatgame', 'upload', {
            dest: 'build/wechatgame',
            platform: 'wechatgame',
            packages: { wechatgame: uploadOptions },
        });

        expect(result.data).toEqual(uploadResult);
    });

    it('preserves the existing token parameter alongside additional upload options', async () => {
        const { BuilderApi } = await import('../../../api/builder/builder');
        mockExecuteBuildStageTask.mockResolvedValueOnce({ code: 0, custom: {} });

        await new BuilderApi().upload('openpaas', 'build/openpaas', 'legacy', { desc: 'notes' });

        expect(mockExecuteBuildStageTask).toHaveBeenCalledWith('openpaas', 'upload', {
            dest: 'build/openpaas',
            platform: 'openpaas',
            packages: { openpaas: { accessToken: 'legacy', desc: 'notes' } },
        });
    });

    it.each([
        { platform: 'wechatgame', options: { robot: 30, version: '1.0.0', privateKeyPath: 'wx.key' } },
        { platform: 'bytedance-mini-game', options: { version: '0.1.2', channel: 1, desc: '' } },
        { platform: 'alipay-mini-game', options: { appId: '001', identityKeyPath: 'id.json' } },
        { platform: 'huawei-quick-game', options: { appId: '002', credentialsPath: 'api.json', chineseMainlandFlag: 0 } },
    ])('routes $platform parameters without injecting other defaults', async ({ platform, options }) => {
        const { BuilderApi } = await import('../../../api/builder/builder');
        mockExecuteBuildStageTask.mockResolvedValueOnce({ code: 0, custom: {} });
        const result = await new BuilderApi().upload(platform, 'build', undefined, options);
        expect(result.code).toBe(200);
        expect(mockExecuteBuildStageTask).toHaveBeenCalledWith(platform, 'upload', {
            dest: 'build', platform, packages: { [platform]: options },
        });
    });

    it.each([
        { platform: 'wechatgame', options: { robot: 31 } },
        { platform: 'wechatgame', options: { channel: 1 } },
        { platform: 'bytedance-mini-game', options: { version: '1.0.0', channel: 25 } },
        { platform: 'bytedance-mini-game', options: { version: '1.0' } },
        { platform: 'bytedance-mini-game', options: { version: '1.0.0', password: 'private-value' } },
        { platform: 'alipay-mini-game', options: { credentialsPath: 'invalid' } },
        { platform: 'huawei-quick-game', options: { chineseMainlandFlag: 2 } },
    ])('rejects invalid $platform parameters before dispatch', async ({ platform, options }) => {
        const { BuilderApi } = await import('../../../api/builder/builder');
        const error = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            const result = await new BuilderApi().upload(platform, 'build', undefined, options);
            expect(result.code).toBe(500);
            expect(mockExecuteBuildStageTask).not.toHaveBeenCalled();
            expect(JSON.stringify([result, error.mock.calls])).not.toContain('private-value');
        } finally {
            error.mockRestore();
        }
    });

    it('returns failure when upload stage fails', async () => {
        const { BuilderApi } = await import('../../../api/builder/builder');
        mockExecuteBuildStageTask.mockResolvedValueOnce({
            code: 34,
            reason: 'upload failed',
        });

        const result = await new BuilderApi().upload('openpaas', 'build/openpaas');

        expect(result).toEqual({
            code: 500,
            data: {
                code: 34,
                reason: 'upload failed',
            },
            reason: 'upload failed',
        });
    });
});

export {};
