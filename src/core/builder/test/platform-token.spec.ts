import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const mockGetBuildStageWithHookTasks = jest.fn();
const mockGetHooksInfo = jest.fn();
const mockRequireFile = jest.fn();
const mockReadJSONSync = jest.fn();
const mockBuildTask = jest.fn();

jest.mock('../../engine/parts', () => ({ ensureEnginePlatform: jest.fn(async () => []) }));

jest.mock('fs-extra', () => ({ readJSONSync: mockReadJSONSync }));

jest.mock('../manager/plugin', () => ({
    pluginManager: {
        ensurePlatform: jest.fn(async () => true),
        getOptionsByPlatform: jest.fn(async () => ({})),
        checkPlatform: jest.fn(() => true),
        checkOptions: jest.fn(async (options: object) => options),
        getBuildStageWithHookTasks: mockGetBuildStageWithHookTasks,
        getHooksInfo: mockGetHooksInfo,
    },
}));

jest.mock('../share/builder-config', () => ({
    __esModule: true,
    default: { projectRoot: 'project-root', projectTempDir: 'project-root/temp' },
}));

jest.mock('../share/common-options-validator', () => ({ fillIncludeModulesFromProjectConfig: jest.fn() }));

jest.mock('../../base/console', () => ({
    newConsole: {
        createLogSinkRestorer: jest.fn(() => jest.fn()),
        stopRecord: jest.fn(),
        record: jest.fn(),
        buildStart: jest.fn(),
        buildComplete: jest.fn(),
        progress: jest.fn(),
        trackMemoryStart: jest.fn(),
        trackMemoryEnd: jest.fn(),
        trackTimeStart: jest.fn(),
        trackTimeEnd: jest.fn(() => 1),
        pluginTask: jest.fn(),
        debug: jest.fn(),
        success: jest.fn(),
        error: jest.fn(),
    },
}));

jest.mock('../../base/utils', () => ({
    __esModule: true,
    default: {
        Path: { resolveToRaw: jest.fn((path: string) => path), resolveToUrl: jest.fn((path: string) => `project://${path}`) },
        Math: { clamp01: jest.fn((value: number) => Math.max(0, Math.min(1, value))) },
        File: { requireFile: mockRequireFile },
    },
}));

jest.mock('../../assets/manager/asset', () => ({ __esModule: true, default: { queryAsset: jest.fn() } }));

jest.mock('../worker/builder', () => ({
    BuildTask: jest.fn().mockImplementation((id: string, options: object) => {
        // What the platform's hooks will find when the task runs.
        mockBuildTask(JSON.parse(JSON.stringify(options)), process.env.OPENPAAS_ACCESS_TOKEN);
        return { id, options, on: jest.fn(), run: jest.fn(async () => true), error: undefined, buildExitRes: { code: 0, dest: 'build/openpaas', custom: {} } };
    }),
}));

import * as oauth from '../../auth/oauth';
import { providePlatformAccessToken } from '../manager/platform-token';

const SIGN_IN = 'stored-sign-in-token';

describe('the access token of the openpaas platform', () => {
    let directory: string;
    let sessionFile: string;
    let warn: jest.Mock;
    const saved = { client: process.env.COCOS_OAUTH_CLIENT_ID, token: process.env.OPENPAAS_ACCESS_TOKEN, address: process.env.OPENPAAS_UPLOAD_BASE_URL };

    const signIn = (expireAt = Date.now() + 3600_000, clientId?: string) =>
        oauth.writeSession(sessionFile, { access_token: SIGN_IN, expire_at: expireAt, ...(clientId ? { client_id: clientId } : {}) });
    const provide = (platform: string, packageOptions?: Record<string, unknown>, env: Record<string, string | undefined> = {}) => {
        providePlatformAccessToken(platform, packageOptions, { env: env as NodeJS.ProcessEnv, sessionFile, warn });
        return env;
    };

    beforeEach(() => {
        jest.clearAllMocks();
        directory = mkdtempSync(join(tmpdir(), 'platform-token-'));
        sessionFile = join(directory, 'auth.json');
        warn = jest.fn();
        delete process.env.COCOS_OAUTH_CLIENT_ID;
        delete process.env.OPENPAAS_ACCESS_TOKEN;
        delete process.env.OPENPAAS_UPLOAD_BASE_URL;
        jest.spyOn(oauth, 'defaultSessionFile').mockReturnValue(sessionFile);
        jest.spyOn(console, 'debug').mockImplementation(() => undefined);
        jest.spyOn(console, 'log').mockImplementation(() => undefined);
    });

    afterEach(() => {
        // Whatever a test left in the variable of this process is taken back like between two tasks.
        providePlatformAccessToken('none', undefined);
        jest.restoreAllMocks();
        const restore = (name: string, value: string | undefined) => {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        };
        restore('COCOS_OAUTH_CLIENT_ID', saved.client);
        restore('OPENPAAS_ACCESS_TOKEN', saved.token);
        restore('OPENPAAS_UPLOAD_BASE_URL', saved.address);
        rmSync(directory, { recursive: true, force: true });
    });

    describe('for the client cocos-cli', () => {
        it('is the sign-in of this machine, put into OPENPAAS_ACCESS_TOKEN and not into the options', () => {
            signIn();
            const packageOptions = { appid: 'game' };
            expect(provide('openpaas', packageOptions)).toEqual({ OPENPAAS_ACCESS_TOKEN: SIGN_IN });
            expect(packageOptions).toEqual({ appid: 'game' });
            expect(warn).not.toHaveBeenCalled();
        });

        it('leaves a token alone that was given as accessToken or in the variable', () => {
            signIn();
            expect(provide('openpaas', { accessToken: 'explicit' })).toEqual({});
            expect(provide('openpaas', {}, { OPENPAAS_ACCESS_TOKEN: 'from-outside' })).toEqual({ OPENPAAS_ACCESS_TOKEN: 'from-outside' });
        });

        it('hands nothing over without a sign-in, with an expired one, or with one made as another client', () => {
            expect(provide('openpaas', {})).toEqual({});
            signIn(Date.now() - 1);
            expect(provide('openpaas', {})).toEqual({});
            signIn(undefined, 'partner');
            expect(provide('openpaas', {})).toEqual({});
            expect(warn).not.toHaveBeenCalled();
        });

        it.each([
            ['the project (uploadBaseUrl)', { uploadBaseUrl: 'https://uploads.example.test' }, {}],
            ['the environment (OPENPAAS_UPLOAD_BASE_URL)', {}, { OPENPAAS_UPLOAD_BASE_URL: 'https://uploads.example.test' }],
        ])('does not hand the sign-in to an upload address set by %s, and says so', (_label, packageOptions, env) => {
            signIn();
            expect(provide('openpaas', packageOptions, { ...env }).OPENPAAS_ACCESS_TOKEN).toBeUndefined();
            expect(warn).toHaveBeenCalledTimes(1);
            expect(warn.mock.calls[0][0]).toMatch(/sign-in of this machine is not handed to openpaas.*uploadBaseUrl, OPENPAAS_UPLOAD_BASE_URL.*accessToken or in OPENPAAS_ACCESS_TOKEN/);
            expect(warn.mock.calls[0][0]).not.toContain(SIGN_IN);
            // 明确给了令牌的，自定义地址照常用，也不提示
            warn.mockClear();
            expect(provide('openpaas', { ...packageOptions, accessToken: 'explicit' }, { ...env }).OPENPAAS_ACCESS_TOKEN).toBeUndefined();
            expect(warn).not.toHaveBeenCalled();
        });

        it('is for openpaas only', () => {
            signIn();
            expect(provide('web-mobile', {})).toEqual({});
            expect(provide('android', undefined)).toEqual({});
        });

        it('is taken back before the next task: another platform does not get it, and a sign-in that is gone is not kept', () => {
            signIn();
            const env = provide('openpaas', {});
            expect(env.OPENPAAS_ACCESS_TOKEN).toBe(SIGN_IN);
            expect(provide('android', undefined, env)).toEqual({});

            provide('openpaas', {}, env);
            expect(env.OPENPAAS_ACCESS_TOKEN).toBe(SIGN_IN);
            rmSync(sessionFile);
            expect(provide('openpaas', {}, env)).toEqual({});

            // 中途由外面换成别的值：不是这里放的，不动
            signIn();
            provide('openpaas', {}, env);
            env.OPENPAAS_ACCESS_TOKEN = 'from-outside';
            expect(provide('android', undefined, env)).toEqual({ OPENPAAS_ACCESS_TOKEN: 'from-outside' });
        });
    });

    describe('for any other client', () => {
        it('nothing is done: its platform provides the variable, and a sign-in on the machine is not used', () => {
            signIn(undefined, 'partner');
            expect(provide('openpaas', {}, { COCOS_OAUTH_CLIENT_ID: 'partner' })).toEqual({ COCOS_OAUTH_CLIENT_ID: 'partner' });
            expect(provide('openpaas', {}, { COCOS_OAUTH_CLIENT_ID: 'partner', OPENPAAS_ACCESS_TOKEN: 'provided' }).OPENPAAS_ACCESS_TOKEN).toBe('provided');
            expect(warn).not.toHaveBeenCalled();
        });
    });

    describe('where tasks are started', () => {
        it('a build of openpaas runs with the sign-in in the variable; the options that get saved and logged do not hold it', async () => {
            const { createBuildTask } = await import('../index');
            signIn();
            await createBuildTask('openpaas' as any, { packages: { openpaas: { appid: 'game' } } } as any);
            const [options, token] = mockBuildTask.mock.calls[0];
            expect(token).toBe(SIGN_IN);
            expect(JSON.stringify(options)).not.toContain(SIGN_IN);

            // 接着构建别的平台：拿回去
            await createBuildTask('android' as any, {} as any);
            expect(mockBuildTask.mock.calls[1][1]).toBeUndefined();
        });

        it('a build whose project names its own upload address runs without it', async () => {
            const { createBuildTask } = await import('../index');
            const consoleWarn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
            signIn();
            await createBuildTask('openpaas' as any, { packages: { openpaas: { uploadBaseUrl: 'https://uploads.example.test' } } } as any);
            expect(mockBuildTask.mock.calls[0][1]).toBeUndefined();
            expect(consoleWarn).toHaveBeenCalledTimes(1);
            // The CLI's console keeps state on itself: the warning has to be called on it, not as a bare function.
            expect(consoleWarn.mock.instances[0]).toBe(console);
        });

        it('a stage started on its own, such as cocos upload, runs with the sign-in in the variable too', async () => {
            const { executeBuildStageTask } = await import('../index');
            const seen: Array<string | undefined> = [];
            mockGetBuildStageWithHookTasks.mockReturnValue({ name: 'upload', hook: 'upload', displayName: 'Upload', parallelism: 'all' });
            mockGetHooksInfo.mockReturnValue({ pkgNameOrder: ['openpaas'], infos: { openpaas: { path: 'openpaas/hooks', internal: false } } });
            mockRequireFile.mockReturnValue({ throwError: true, upload: jest.fn(async () => { seen.push(process.env.OPENPAAS_ACCESS_TOKEN); }) });
            mockReadJSONSync.mockReturnValue({ platform: 'openpaas', packages: { openpaas: { appid: 'game' } } });
            signIn();

            expect(await executeBuildStageTask('task', 'upload', { platform: 'openpaas', dest: join(directory, 'build') } as any)).toMatchObject({ code: 0 });
            expect(seen).toEqual([SIGN_IN]);

            // 保存下来的构建配置里写了自己的上传地址：不给
            mockReadJSONSync.mockReturnValue({ platform: 'openpaas', packages: { openpaas: { uploadBaseUrl: 'https://uploads.example.test' } } });
            jest.spyOn(console, 'warn').mockImplementation(() => undefined);
            await executeBuildStageTask('task', 'upload', { platform: 'openpaas', dest: join(directory, 'build') } as any);
            expect(seen).toEqual([SIGN_IN, undefined]);
        });
    });
});
