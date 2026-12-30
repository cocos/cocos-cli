import { Command } from 'commander';
import { UploadCommand } from '../src/commands/upload';
import { CocosAPI } from '../src/api/index';

jest.mock('../src/api/index', () => ({ CocosAPI: { uploadProject: jest.fn() } }));

describe('upload access token', () => {
    afterEach(() => {
        jest.restoreAllMocks();
        jest.clearAllMocks();
    });

    beforeEach(() => {
        jest.spyOn(process, 'exit').mockImplementation(() => undefined as never);
        jest.spyOn(console, 'log').mockImplementation(() => {});
        jest.mocked(CocosAPI.uploadProject).mockResolvedValue({ code: 0, dest: 'build', custom: {} });
    });

    it.each([
        { platform: 'wechatgame', args: ['--upload-robot', '30', '--upload-desc', 'note', '--upload-private-key-path', 'my key'],
            expected: { robot: 30, desc: 'note', privateKeyPath: 'my key' } },
        { platform: 'wechatgame', args: ['--desc', 'note', '--private-key-path', 'my key'],
            expected: { desc: 'note', privateKeyPath: 'my key' } },
        { platform: 'bytedance-mini-game', args: ['--upload-version', '1.0.0', '--upload-channel', '24', '--upload-email', 'user', '--upload-password', 'test'],
            expected: { version: '1.0.0', channel: 24, email: 'user', password: 'test' } },
        { platform: 'alipay-mini-game', args: ['--upload-app-id', '001', '--upload-identity-key-path', 'id.json'],
            expected: { appId: '001', identityKeyPath: 'id.json' } },
        { platform: 'huawei-quick-game', args: ['--upload-app-id', '002', '--upload-credentials-path', 'api.json', '--upload-chinese-mainland-flag', '0'],
            expected: { appId: '002', credentialsPath: 'api.json', chineseMainlandFlag: 0 } },
    ])('maps $platform options', async ({ platform, args, expected }) => {
        const program = new Command();
        new UploadCommand(program).register();
        await program.parseAsync(['upload', '-p', platform, '-d', 'build', ...args], { from: 'user' });
        expect(CocosAPI.uploadProject).toHaveBeenCalledWith(platform, 'build', undefined, expected);
    });

    it.each([['robot', '2x'], ['channel', '0'], ['chinese-mainland-flag', '1.5']])('rejects invalid %s', async (key, value) => {
        const program = new Command().exitOverride().configureOutput({ writeErr: () => {} });
        new UploadCommand(program).register();
        await expect(program.parseAsync(['upload', '-p', 'wechatgame', '-d', 'build', '--upload-' + key, value], { from: 'user' })).rejects.toThrow(/integer/);
        expect(CocosAPI.uploadProject).not.toHaveBeenCalled();
    });

    it.each([
        { args: [], expected: undefined },
        { args: ['--access-token', 'old'], expected: 'old' },
        { args: ['--upload-access-token', 'new'], expected: 'new' },
        { args: ['--upload-access-token', 'new', '--access-token', 'old'], expected: 'new' },
        { args: ['--access-token', 'old', '--upload-access-token', 'new'], expected: 'new' },
    ])('forwards $args through the existing API', async ({ args, expected }) => {
        const program = new Command();
        new UploadCommand(program).register();
        await program.parseAsync(['upload', '--platform', 'openpaas', '--dest', 'build', ...args], { from: 'user' });
        expect(CocosAPI.uploadProject).toHaveBeenCalledWith('openpaas', 'build', expected, undefined);
        expect(process.exit).toHaveBeenCalledWith(0);
    });
});
