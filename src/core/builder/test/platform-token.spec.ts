import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const mockGetBuildStageWithHookTasks = jest.fn();
const mockGetHooksInfo = jest.fn();
const mockRequireFile = jest.fn();
const mockReadJSONSync = jest.fn();
const mockBuildTask = jest.fn();
const mockBuildRun = jest.fn();
/** Stands for the registry: what it gives a task that starts to run with a package that has a server-managed key. */
const mockUsePlatformKey = jest.fn();

jest.mock('../../engine/parts', () => ({ ensureEnginePlatform: jest.fn(async () => []) }));

jest.mock('fs-extra', () => ({ readJSONSync: mockReadJSONSync }));

jest.mock('../manager/plugin', () => ({
    pluginManager: {
        platformConfig: {},
        ensurePlatform: jest.fn(async () => true),
        usePlatformKey: mockUsePlatformKey,
        getOptionsByPlatform: jest.fn(async () => ({})),
        checkPlatform: jest.fn(() => true),
        checkOptions: jest.fn(async (options: object) => options),
        getPlatformBuildSchema: jest.fn(),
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
        stage: jest.fn(),
        taskComplete: jest.fn(),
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
        // What gets saved and logged...
        mockBuildTask(JSON.parse(JSON.stringify(options)));
        // ...and what the platform's hooks find while the task runs.
        const run = jest.fn(async () => mockBuildRun(process.env.OPENPAAS_ACCESS_TOKEN));
        // Like the task itself, it keeps a copy of the options it was created with.
        return { id, options: JSON.parse(JSON.stringify(options)), on: jest.fn(), run, error: undefined, buildExitRes: { code: 0, dest: 'build/openpaas', custom: {} } };
    }),
}));

jest.mock('../worker/builder/asset-handler/bundle', () => ({
    BundleManager: {
        // A standalone bundle build: it runs the hooks of the platform too.
        create: jest.fn(async (options: object) => {
            const run = jest.fn(async () => mockBuildRun(process.env.OPENPAAS_ACCESS_TOKEN));
            return { options, on: jest.fn(), run, error: undefined, buildExitRes: { code: 0, dest: 'build/openpaas', custom: {} } };
        }),
    },
}));

import { buildTokenDigest } from '../../auth/build-token';
import * as oauth from '../../auth/oauth';
import { holdPlatformAccessToken } from '../manager/platform-token';

const SIGN_IN = 'stored-sign-in-token';
const EXPIRED_AT = Date.UTC(2020, 0, 1);
const ADDRESS = 'https://uploads.example.test';

describe('the access token of the openpaas platform', () => {
    let directory: string;
    let sessionFile: string;
    let warn: jest.Mock;
    const saved = { client: process.env.COCOS_OAUTH_CLIENT_ID, token: process.env.OPENPAAS_ACCESS_TOKEN, address: process.env.OPENPAAS_UPLOAD_BASE_URL };

    const signIn = (expireAt = Date.now() + 3600_000, clientId?: string) =>
        oauth.writeSession(sessionFile, { access_token: SIGN_IN, expire_at: expireAt, ...(clientId ? { client_id: clientId } : {}) });
    /** A task of `platform` starts to run in `env`. Returns what ends it. */
    const start = (platform: string, packageOptions?: Record<string, unknown>, env: Record<string, string | undefined> = {}) =>
        holdPlatformAccessToken(platform, packageOptions, { env: env as NodeJS.ProcessEnv, sessionFile, warn });
    /** The authorization of a task whose key was asked for with `token`. */
    const authorizedWith = (token: string, clientId = 'cocos-cli') => buildTokenDigest(clientId, token);
    /** What the registry gives a task that starts to run with a package that has a server-managed key. */
    const keyHold = (release: () => void = () => undefined, signIn = authorizedWith(SIGN_IN)) =>
        ({ signIn, release, run: <T>(task: () => Promise<T>) => task() });
    /** What a task of `platform` finds in the variable while it runs, and what is left when it has ended. */
    const during = (platform: string, packageOptions?: Record<string, unknown>, env: Record<string, string | undefined> = {}) => {
        const end = start(platform, packageOptions, env);
        const found = env.OPENPAAS_ACCESS_TOKEN;
        end();
        return { found, left: env.OPENPAAS_ACCESS_TOKEN };
    };

    beforeEach(() => {
        jest.clearAllMocks();
        mockBuildRun.mockImplementation(() => true);
        mockUsePlatformKey.mockImplementation(async () => undefined);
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
        it('is the sign-in of this machine, in OPENPAAS_ACCESS_TOKEN while the task runs and not in the options', () => {
            signIn();
            const packageOptions = { appid: 'game' };
            expect(during('openpaas', packageOptions)).toEqual({ found: SIGN_IN, left: undefined });
            expect(packageOptions).toEqual({ appid: 'game' });
            expect(warn).not.toHaveBeenCalled();
        });

        it('leaves a token alone that was given as accessToken or in the variable', () => {
            signIn();
            expect(during('openpaas', { accessToken: 'explicit' })).toEqual({ found: undefined, left: undefined });
            expect(during('openpaas', {}, { OPENPAAS_ACCESS_TOKEN: 'from-outside' })).toEqual({ found: 'from-outside', left: 'from-outside' });
        });

        it('hands nothing over without a sign-in, with an expired one, or with one made as another client', () => {
            expect(during('openpaas', {}).found).toBeUndefined();
            signIn(EXPIRED_AT);
            expect(during('openpaas', {}).found).toBeUndefined();
            signIn(undefined, 'partner');
            expect(during('openpaas', {}).found).toBeUndefined();
            expect(warn).not.toHaveBeenCalled();
        });

        it.each([
            ['the project (uploadBaseUrl)', { uploadBaseUrl: ADDRESS }, {}],
            ['the environment (OPENPAAS_UPLOAD_BASE_URL)', {}, { OPENPAAS_UPLOAD_BASE_URL: ADDRESS }],
        ])('does not hand the sign-in to an upload address set by %s, and says so', (_label, packageOptions, env) => {
            signIn();
            expect(during('openpaas', packageOptions, { ...env }).found).toBeUndefined();
            expect(warn).toHaveBeenCalledTimes(1);
            expect(warn.mock.calls[0][0]).toMatch(/sign-in of this machine is not handed to openpaas.*uploadBaseUrl, OPENPAAS_UPLOAD_BASE_URL.*in OPENPAAS_ACCESS_TOKEN/);
            // 不建议写进构建选项：构建选项会存进构建目录
            expect(warn.mock.calls[0][0]).not.toContain('accessToken');
            expect(warn.mock.calls[0][0]).not.toContain(SIGN_IN);
            // 明确给了令牌的，自定义地址照常用，也不提示
            warn.mockClear();
            expect(during('openpaas', { ...packageOptions, accessToken: 'explicit' }, { ...env }).found).toBeUndefined();
            expect(during('openpaas', packageOptions, { ...env, OPENPAAS_ACCESS_TOKEN: 'from-outside' }).found).toBe('from-outside');
            expect(warn).not.toHaveBeenCalled();
        });

        // The plugin reads both with `String(value || …)`: an array of one address is that address to it.
        it.each([
            ['an array', [ADDRESS]],
            ['an object', { toString: () => ADDRESS }],
            ['a number', 1],
            ['only blanks', '  '],
        ])('an upload address written as %s is still an address of the project', (_label, uploadBaseUrl) => {
            signIn();
            expect(during('openpaas', { uploadBaseUrl }).found).toBeUndefined();
            expect(warn).toHaveBeenCalledTimes(1);
        });

        it('a token of the project that is not a string is still a token of the project', () => {
            signIn();
            expect(during('openpaas', { accessToken: ['explicit'] }).found).toBeUndefined();
            expect(warn).not.toHaveBeenCalled();
        });

        it('is for openpaas only', () => {
            signIn();
            expect(during('web-mobile', {}).found).toBeUndefined();
            expect(during('android', undefined).found).toBeUndefined();
        });

        it('is taken back when the task ends, once, and a value put there from outside meanwhile is left alone', () => {
            signIn();
            const env: Record<string, string | undefined> = {};
            const end = start('openpaas', {}, env);
            expect(env.OPENPAAS_ACCESS_TOKEN).toBe(SIGN_IN);
            end();
            expect(env).toEqual({});

            // 结束两次：第二次什么也不做，不会把别的任务拿着的收走
            const other = start('openpaas', {}, env);
            end();
            expect(env.OPENPAAS_ACCESS_TOKEN).toBe(SIGN_IN);
            other();
            expect(env).toEqual({});

            // 中途由外面换成别的值：不是这里放的，不动
            const last = start('openpaas', {}, env);
            env.OPENPAAS_ACCESS_TOKEN = 'from-outside';
            last();
            expect(env).toEqual({ OPENPAAS_ACCESS_TOKEN: 'from-outside' });
        });

        it('a sign-in that is gone is not handed to the next task', () => {
            signIn();
            const env: Record<string, string | undefined> = {};
            expect(during('openpaas', {}, env).found).toBe(SIGN_IN);
            rmSync(sessionFile);
            expect(during('openpaas', {}, env)).toEqual({ found: undefined, left: undefined });
        });

        describe('with tasks running side by side', () => {
            it('a task of another platform that starts and ends meanwhile does not take it from a running task', () => {
                signIn();
                const env: Record<string, string | undefined> = {};
                const end = start('openpaas', {}, env);
                expect(during('android', undefined, env)).toEqual({ found: SIGN_IN, left: SIGN_IN });
                expect(during('web-mobile', {}, env).left).toBe(SIGN_IN);
                end();
                expect(env).toEqual({});
            });

            it('stays until the last of the tasks that were given it has ended', () => {
                signIn();
                const env: Record<string, string | undefined> = {};
                const first = start('openpaas', {}, env);
                const second = start('openpaas', { appid: 'other' }, env);
                first();
                expect(env.OPENPAAS_ACCESS_TOKEN).toBe(SIGN_IN);
                second();
                expect(env).toEqual({});
            });

            it('a task with a token of its own runs beside one that holds the sign-in', () => {
                signIn();
                const env: Record<string, string | undefined> = {};
                const end = start('openpaas', {}, env);
                start('openpaas', { accessToken: 'explicit', uploadBaseUrl: ADDRESS }, env)();
                expect(env.OPENPAAS_ACCESS_TOKEN).toBe(SIGN_IN);
                end();
                expect(env).toEqual({});
            });

            it('a task with an upload address of its own does not start while another holds the sign-in', () => {
                signIn();
                const env: Record<string, string | undefined> = {};
                const end = start('openpaas', {}, env);
                const refused = () => start('openpaas', { uploadBaseUrl: ADDRESS }, env);
                expect(refused).toThrow(/upload address of its own.*cannot run while another task of openpaas works with the sign-in/);
                try {
                    refused();
                } catch (error) {
                    expect(String(error)).not.toContain(SIGN_IN);
                }
                // 拿着登录的那个任务不受影响；它结束之后，带自己地址的任务可以跑，而且拿不到登录
                expect(env.OPENPAAS_ACCESS_TOKEN).toBe(SIGN_IN);
                end();
                expect(during('openpaas', { uploadBaseUrl: ADDRESS }, env)).toEqual({ found: undefined, left: undefined });
            });

            it('is not put into the variable while a task with an upload address of its own runs', () => {
                signIn();
                const env: Record<string, string | undefined> = {};
                const custom = start('openpaas', { uploadBaseUrl: ADDRESS }, env);
                warn.mockClear();
                expect(during('openpaas', {}, env)).toEqual({ found: undefined, left: undefined });
                expect(warn).toHaveBeenCalledTimes(1);
                expect(warn.mock.calls[0][0]).toMatch(/not handed to openpaas now: another task of openpaas with an upload address of its own is running/);
                custom();
                expect(during('openpaas', {}, env).found).toBe(SIGN_IN);
            });
        });
    });

    describe('for the client cocos-cli, with a package whose key is managed by the server', () => {
        /** A task of openpaas starts to run with such a package: the build was authorized with the sign-in. */
        const startProtected = (packageOptions?: Record<string, unknown>, env: Record<string, string | undefined> = {}, authorized = authorizedWith(SIGN_IN)) =>
            holdPlatformAccessToken('openpaas', packageOptions, { env: env as NodeJS.ProcessEnv, sessionFile, warn, authorized });
        const refusal = (where: string) => `This build of openpaas is authorized with the sign-in of this machine (client cocos-cli), and ${where} gives openpaas another token to work with: it would act as another account than the one the build is authorized for. Remove that token to build with the sign-in, or build as the client the token belongs to (COCOS_OAUTH_CLIENT_ID), which then uses it for both.`;

        it('works with the sign-in the build was authorized with', () => {
            signIn();
            const env: Record<string, string | undefined> = {};
            const end = startProtected({ appid: 'game' }, env);
            expect(env.OPENPAAS_ACCESS_TOKEN).toBe(SIGN_IN);
            end();
            expect(env.OPENPAAS_ACCESS_TOKEN).toBeUndefined();
        });

        it('refuses another token given beside the sign-in, in the variable or as accessToken, and names where it is', () => {
            signIn();
            const env = { OPENPAAS_ACCESS_TOKEN: 'another-account' };
            expect(() => startProtected({}, env)).toThrow(refusal('OPENPAAS_ACCESS_TOKEN'));
            expect(env.OPENPAAS_ACCESS_TOKEN).toBe('another-account');
            expect(() => startProtected({ accessToken: 'another-account' })).toThrow(refusal('the accessToken build option'));
            // 选项先于变量：插件用的是选项里的那个
            expect(() => startProtected({ accessToken: 'another-account' }, { OPENPAAS_ACCESS_TOKEN: SIGN_IN })).toThrow(refusal('the accessToken build option'));
            // 给的不是字符串，插件也会把它当令牌用
            expect(() => startProtected({ accessToken: ['another-account'] })).toThrow(refusal('the accessToken build option'));
            for (const error of [refusal('OPENPAAS_ACCESS_TOKEN'), refusal('the accessToken build option')]) {
                expect(error).not.toContain('another-account');
            }
        });

        it('takes the same token given again as what it is: the sign-in', () => {
            signIn();
            const env = { OPENPAAS_ACCESS_TOKEN: ` ${SIGN_IN} ` };
            startProtected({}, env)();
            startProtected({ accessToken: SIGN_IN })();
            expect(env.OPENPAAS_ACCESS_TOKEN).toBe(` ${SIGN_IN} `);
        });

        it('refuses a given token too once the sign-in is gone: nothing is left that the build was authorized with', () => {
            expect(() => startProtected({}, { OPENPAAS_ACCESS_TOKEN: 'another-account' })).toThrow(refusal('OPENPAAS_ACCESS_TOKEN'));
        });

        it('a second task does not take the sign-in the first one holds for a given token, and its own given token is still refused', () => {
            signIn();
            const env: Record<string, string | undefined> = {};
            const first = startProtected({}, env);
            const second = startProtected({}, env);
            expect(() => startProtected({ accessToken: 'another-account' }, env)).toThrow(refusal('the accessToken build option'));
            second();
            first();
            expect(env.OPENPAAS_ACCESS_TOKEN).toBeUndefined();
        });

        it('leaves the token for an upload address of the project\'s own alone: it is for another service', () => {
            signIn();
            const env = { OPENPAAS_ACCESS_TOKEN: 'for-that-address' };
            startProtected({ uploadBaseUrl: ADDRESS }, env)();
            startProtected({ accessToken: 'for-that-address', uploadBaseUrl: [ADDRESS] })();
            startProtected({}, { OPENPAAS_ACCESS_TOKEN: 'for-that-address', OPENPAAS_UPLOAD_BASE_URL: ADDRESS })();
            expect(env.OPENPAAS_ACCESS_TOKEN).toBe('for-that-address');
        });

        it('a package without such a key takes any token as before', () => {
            signIn();
            expect(during('openpaas', {}, { OPENPAAS_ACCESS_TOKEN: 'another-account' })).toEqual({ found: 'another-account', left: 'another-account' });
            expect(during('openpaas', { accessToken: 'another-account' })).toEqual({ found: undefined, left: undefined });
        });

        it('does not start with another sign-in than the one its key was asked for with', () => {
            signIn();
            const env: Record<string, string | undefined> = {};
            const changed = 'The authorization of this build of openpaas changed while its task was starting. Build again.';
            expect(() => startProtected({}, env, authorizedWith('the-sign-in-before'))).toThrow(changed);
            expect(env.OPENPAAS_ACCESS_TOKEN).toBeUndefined();
            // 没有登录了也一样
            rmSync(sessionFile);
            expect(() => startProtected({}, env)).toThrow(changed);
            // 变量里留着别的任务拿到的令牌时，也不拿它当自己的
            signIn();
            const running = start('openpaas', {}, env);
            expect(() => startProtected({}, env, authorizedWith('the-sign-in-before'))).toThrow('Another task of openpaas is working with another authorization than this one. Run this task after it has ended.');
            startProtected({}, env)();
            running();
            expect(env.OPENPAAS_ACCESS_TOKEN).toBeUndefined();
        });
    });

    describe('for any other client, with a package whose key is managed by the server', () => {
        const PROVIDED = 'provided-by-the-platform';
        /** A task of openpaas starts to run with such a package: the build was authorized with the token in the variable. */
        const startProtected = (packageOptions?: Record<string, unknown>, env: Record<string, string | undefined> = {}, authorized = authorizedWith(PROVIDED, 'partner')) =>
            holdPlatformAccessToken('openpaas', packageOptions, { env: { COCOS_OAUTH_CLIENT_ID: 'partner', ...env } as NodeJS.ProcessEnv, sessionFile, warn, authorized });
        const refusal = 'This build of openpaas is authorized with the access token in OPENPAAS_ACCESS_TOKEN (client partner), and the accessToken build option gives openpaas another token to work with: it would act as another account than the one the build is authorized for. Remove the option: openpaas then works with the token in OPENPAAS_ACCESS_TOKEN.';

        it('builds with the token its platform provides, for both, and nothing is handed over', () => {
            signIn();
            const env = { OPENPAAS_ACCESS_TOKEN: ` ${PROVIDED} ` };
            startProtected({}, env)();
            expect(env.OPENPAAS_ACCESS_TOKEN).toBe(` ${PROVIDED} `);
            // 同一个令牌在选项里又给了一遍：就是它
            startProtected({ accessToken: PROVIDED }, env)();
            expect(warn).not.toHaveBeenCalled();
        });

        it('refuses another token given as accessToken: the plugin would work with it, and the key was asked for with the variable', () => {
            const env = { OPENPAAS_ACCESS_TOKEN: PROVIDED };
            expect(() => startProtected({ accessToken: 'another-account' }, env)).toThrow(refusal);
            expect(() => startProtected({ accessToken: ['another-account'] }, env)).toThrow(refusal);
            expect(refusal).not.toContain('another-account');
            expect(refusal).not.toContain(PROVIDED);
            expect(env.OPENPAAS_ACCESS_TOKEN).toBe(PROVIDED);
        });

        it('does not start when the variable no longer holds the token its key was asked for with', () => {
            const changed = 'The authorization of this build of openpaas changed while its task was starting. Build again.';
            expect(() => startProtected({}, { OPENPAAS_ACCESS_TOKEN: 'the-next-token' })).toThrow(changed);
            expect(() => startProtected({}, {})).toThrow(changed);
        });

        it('leaves the token for an upload address of the project\'s own alone: it is for another service', () => {
            startProtected({ accessToken: 'for-that-address', uploadBaseUrl: ADDRESS }, { OPENPAAS_ACCESS_TOKEN: PROVIDED })();
            startProtected({ accessToken: 'for-that-address' }, { OPENPAAS_ACCESS_TOKEN: PROVIDED, OPENPAAS_UPLOAD_BASE_URL: ADDRESS })();
        });

        it('a package without such a key takes the accessToken option as before', () => {
            expect(during('openpaas', { accessToken: 'another-account' }, { COCOS_OAUTH_CLIENT_ID: 'partner', OPENPAAS_ACCESS_TOKEN: PROVIDED })).toEqual({ found: PROVIDED, left: PROVIDED });
        });
    });

    describe('for any other client', () => {
        it('nothing is done: its platform provides the variable, and a sign-in on the machine is not used', () => {
            signIn(undefined, 'partner');
            expect(during('openpaas', {}, { COCOS_OAUTH_CLIENT_ID: 'partner' })).toEqual({ found: undefined, left: undefined });
            expect(during('openpaas', {}, { COCOS_OAUTH_CLIENT_ID: 'partner', OPENPAAS_ACCESS_TOKEN: 'provided' })).toEqual({ found: 'provided', left: 'provided' });
            expect(warn).not.toHaveBeenCalled();
        });
    });

    describe('where tasks are started', () => {
        const uploadStage = (seen: Array<string | undefined>, packageOptions: Record<string, unknown> = { appid: 'game' }) => {
            mockGetBuildStageWithHookTasks.mockReturnValue({ name: 'upload', hook: 'upload', displayName: 'Upload', parallelism: 'all' });
            mockGetHooksInfo.mockReturnValue({ pkgNameOrder: ['openpaas'], infos: { openpaas: { path: 'openpaas/hooks', internal: false } } });
            mockRequireFile.mockReturnValue({ throwError: true, upload: jest.fn(async () => { seen.push(process.env.OPENPAAS_ACCESS_TOKEN); }) });
            mockReadJSONSync.mockReturnValue({ platform: 'openpaas', packages: { openpaas: packageOptions } });
        };

        it('a build of openpaas runs with the sign-in in the variable; the options that get saved and logged do not hold it', async () => {
            const { build } = await import('../index');
            signIn();
            expect(await build('openpaas' as any, { packages: { openpaas: { appid: 'game' } } } as any)).toMatchObject({ code: 0 });
            expect(mockBuildRun.mock.calls).toEqual([[SIGN_IN]]);
            expect(JSON.stringify(mockBuildTask.mock.calls[0][0])).not.toContain(SIGN_IN);
            // 构建结束：收回
            expect(process.env.OPENPAAS_ACCESS_TOKEN).toBeUndefined();

            // 接着构建别的平台：没有
            await build('android' as any, {} as any);
            expect(mockBuildRun.mock.calls[1]).toEqual([undefined]);
        });

        it('a build that fails gives it back too', async () => {
            const { build } = await import('../index');
            signIn();
            mockBuildRun.mockImplementation(() => { throw new Error('the build broke'); });
            expect(await build('openpaas' as any, { packages: { openpaas: {} } } as any)).toMatchObject({ reason: 'the build broke' });
            expect(mockBuildRun.mock.calls).toEqual([[SIGN_IN]]);
            expect(process.env.OPENPAAS_ACCESS_TOKEN).toBeUndefined();
        });

        it('a task taken from createBuildTask holds it from the start of its run to the end, not before', async () => {
            const { createBuildTask } = await import('../index');
            signIn();
            const task = await createBuildTask('openpaas' as any, { packages: { openpaas: { appid: 'game' } } } as any);
            expect(process.env.OPENPAAS_ACCESS_TOKEN).toBeUndefined();
            // 它跑的时候另一个平台的任务被创建并跑完：不影响它
            mockBuildRun.mockImplementationOnce(async () => {
                const other = await createBuildTask('android' as any, {} as any);
                await other.run();
                return process.env.OPENPAAS_ACCESS_TOKEN === SIGN_IN;
            });
            expect(await task.run()).toBe(true);
            expect(process.env.OPENPAAS_ACCESS_TOKEN).toBeUndefined();
        });

        it('a build whose project names its own upload address runs without it', async () => {
            const { build } = await import('../index');
            const consoleWarn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
            signIn();
            await build('openpaas' as any, { packages: { openpaas: { uploadBaseUrl: [ADDRESS] } } } as any);
            expect(mockBuildRun.mock.calls).toEqual([[undefined]]);
            expect(consoleWarn).toHaveBeenCalledTimes(1);
            // The CLI's console keeps state on itself: the warning has to be called on it, not as a bare function.
            expect(consoleWarn.mock.instances[0]).toBe(console);
        });

        it('a stage started on its own, such as cocos upload, runs with the sign-in in the variable too', async () => {
            const { executeBuildStageTask } = await import('../index');
            const seen: Array<string | undefined> = [];
            uploadStage(seen);
            signIn();

            expect(await executeBuildStageTask('task', 'upload', { platform: 'openpaas', dest: join(directory, 'build') } as any)).toMatchObject({ code: 0 });
            expect(seen).toEqual([SIGN_IN]);
            expect(process.env.OPENPAAS_ACCESS_TOKEN).toBeUndefined();

            // 保存下来的构建配置里写了自己的上传地址：不给
            uploadStage(seen, { uploadBaseUrl: ADDRESS });
            jest.spyOn(console, 'warn').mockImplementation(() => undefined);
            await executeBuildStageTask('task', 'upload', { platform: 'openpaas', dest: join(directory, 'build') } as any);
            expect(seen).toEqual([SIGN_IN, undefined]);
        });

        it('a task holds the key of its package for as long as it runs, and gives it back when it has ended or failed', async () => {
            const { build, createBuildTask, createBuildStageTask, executeBuildStageTask } = await import('../index');
            const seen: Array<string | undefined> = [];
            uploadStage(seen);
            signIn();
            let held = 0;
            const heldDuring: number[] = [];
            mockUsePlatformKey.mockImplementation(async () => {
                held++;
                return keyHold(() => { held--; });
            });
            mockBuildRun.mockImplementation(() => { heldDuring.push(held); return true; });

            await build('openpaas' as any, { packages: { openpaas: {} } } as any);
            expect(mockUsePlatformKey).toHaveBeenLastCalledWith('openpaas');
            const task = await createBuildTask('openpaas' as any, { packages: { openpaas: {} } } as any);
            expect(held).toBe(0);
            await task.run();
            mockBuildRun.mockImplementation(() => { heldDuring.push(held); throw new Error('the build broke'); });
            await build('openpaas' as any, { packages: { openpaas: {} } } as any);
            expect(heldDuring).toEqual([1, 1, 1]);
            expect(held).toBe(0);

            mockRequireFile.mockReturnValue({ throwError: true, upload: jest.fn(async () => { heldDuring.push(held); }) });
            await executeBuildStageTask('task', 'upload', { platform: 'openpaas', dest: join(directory, 'build') } as any);
            await (await createBuildStageTask('task', 'upload', { platform: 'openpaas', dest: join(directory, 'build') } as any)).run();
            expect(heldDuring).toEqual([1, 1, 1, 1, 1]);
            expect(held).toBe(0);
            expect(process.env.OPENPAAS_ACCESS_TOKEN).toBeUndefined();
        });

        it('a stage started on its own is authorized before it takes hold of the key', async () => {
            const { executeBuildStageTask } = await import('../index');
            const { pluginManager } = jest.requireMock('../manager/plugin') as { pluginManager: { ensurePlatform: jest.Mock } };
            uploadStage([]);
            signIn();
            const order: string[] = [];
            pluginManager.ensurePlatform.mockImplementation(async () => { order.push('authorized'); return true; });
            mockUsePlatformKey.mockImplementation(async () => { order.push('held'); return keyHold(() => { order.push('given back'); }); });
            try {
                await executeBuildStageTask('task', 'upload', { platform: 'openpaas', dest: join(directory, 'build') } as any);
            } finally {
                pluginManager.ensurePlatform.mockImplementation(async () => true);
            }
            // 任务里再用到这个平台（创建阶段任务）是在拿住之后：那一次不再向服务端领
            expect(order).toEqual(['authorized', 'held', 'authorized', 'given back']);
        });

        it('a task whose key the service has refused since it was created does not run', async () => {
            const { build, executeBuildStageTask } = await import('../index');
            const seen: Array<string | undefined> = [];
            uploadStage(seen);
            signIn();
            mockUsePlatformKey.mockRejectedValue(new Error('Building openpaas is not allowed for this sign-in (HTTP 403)'));
            expect(await build('openpaas' as any, { packages: { openpaas: {} } } as any)).toMatchObject({ reason: expect.stringContaining('HTTP 403') });
            expect(await executeBuildStageTask('task', 'upload', { platform: 'openpaas', dest: join(directory, 'build') } as any)).toMatchObject({ reason: expect.stringContaining('HTTP 403') });
            expect(mockBuildRun).not.toHaveBeenCalled();
            expect(seen).toEqual([]);
            expect(process.env.OPENPAAS_ACCESS_TOKEN).toBeUndefined();
        });

        it('a build of a package with a server-managed key is refused another token than the sign-in, and gives the key back', async () => {
            const { build } = await import('../index');
            signIn();
            const release = jest.fn();
            mockUsePlatformKey.mockResolvedValue(keyHold(release));
            process.env.OPENPAAS_ACCESS_TOKEN = 'another-account';
            const result = await build('openpaas' as any, { packages: { openpaas: {} } } as any);
            expect(result).toMatchObject({ reason: expect.stringContaining('gives openpaas another token to work with') });
            expect(JSON.stringify(result)).not.toContain('another-account');
            expect(mockBuildRun).not.toHaveBeenCalled();
            expect(release).toHaveBeenCalledTimes(1);
            expect(process.env.OPENPAAS_ACCESS_TOKEN).toBe('another-account');

            // 没有服务端密钥的包（mock 回到 undefined）：照旧用给的令牌
            mockUsePlatformKey.mockResolvedValue(undefined);
            await build('openpaas' as any, { packages: { openpaas: {} } } as any);
            expect(mockBuildRun.mock.calls).toEqual([['another-account']]);
        });

        it('a task runs inside what it holds, with the token its key was asked for with, or not at all', async () => {
            const { build, executeBuildStageTask } = await import('../index');
            const seen: Array<string | undefined> = [];
            uploadStage(seen);
            signIn();
            let inside = false;
            const hold = (signIn: string, release = jest.fn()) => ({
                signIn, release,
                run: async <T>(task: () => Promise<T>) => {
                    inside = true;
                    try {
                        return await task();
                    } finally {
                        inside = false;
                    }
                },
            });
            const ran: boolean[] = [];
            mockBuildRun.mockImplementation(() => { ran.push(inside); return true; });
            mockRequireFile.mockReturnValue({ throwError: true, upload: jest.fn(async () => { ran.push(inside); }) });
            mockUsePlatformKey.mockResolvedValue(hold(authorizedWith(SIGN_IN)));
            await build('openpaas' as any, { packages: { openpaas: {} } } as any);
            await executeBuildStageTask('task', 'upload', { platform: 'openpaas', dest: join(directory, 'build') } as any);
            expect(ran).toEqual([true, true]);

            // 密钥是用之前的登录领的，现在的登录已经是另一个：不跑，密钥放手，令牌不给
            const release = jest.fn();
            mockUsePlatformKey.mockResolvedValue(hold(authorizedWith('the-sign-in-before'), release));
            expect(await build('openpaas' as any, { packages: { openpaas: {} } } as any)).toMatchObject({ reason: expect.stringContaining('changed while its task was starting') });
            expect(await executeBuildStageTask('task', 'upload', { platform: 'openpaas', dest: join(directory, 'build') } as any)).toMatchObject({ reason: expect.stringContaining('changed while its task was starting') });
            expect(ran).toHaveLength(2);
            expect(release).toHaveBeenCalledTimes(2);
            expect(process.env.OPENPAAS_ACCESS_TOKEN).toBeUndefined();
        });

        it('a standalone bundle build holds the key and the token like a full build, run at once or taken as a task', async () => {
            const { buildBundleOnly, createBundleBuildTask } = await import('../index');
            signIn();
            let held = 0;
            let inside = false;
            const release = jest.fn(() => { held--; });
            mockUsePlatformKey.mockImplementation(async () => {
                held++;
                return {
                    signIn: authorizedWith(SIGN_IN), release,
                    run: async <T>(task: () => Promise<T>) => {
                        inside = true;
                        try {
                            return await task();
                        } finally {
                            inside = false;
                        }
                    },
                };
            });
            const during: Array<{ held: number; inside: boolean; token: string | undefined }> = [];
            mockBuildRun.mockImplementation((token: string | undefined) => { during.push({ held, inside, token }); return true; });
            const bundleOptions = () => ({ buildTaskOptions: { platform: 'openpaas', packages: { openpaas: { appid: 'game' } } } }) as any;

            expect(await buildBundleOnly(bundleOptions())).toMatchObject({ code: 0 });
            // 交给调用方自己跑的任务：创建时不拿，跑的时候拿
            const task = await createBundleBuildTask(bundleOptions());
            expect(held).toBe(0);
            expect(process.env.OPENPAAS_ACCESS_TOKEN).toBeUndefined();
            await task.run();
            expect(during).toEqual([{ held: 1, inside: true, token: SIGN_IN }, { held: 1, inside: true, token: SIGN_IN }]);
            expect(mockUsePlatformKey).toHaveBeenLastCalledWith('openpaas');

            // 跑坏了也放手
            mockBuildRun.mockImplementation(() => { throw new Error('the bundle build broke'); });
            expect(await buildBundleOnly(bundleOptions())).toMatchObject({ reason: expect.stringContaining('the bundle build broke') });
            // 服务端不给这个任务密钥：不跑
            mockBuildRun.mockClear();
            mockUsePlatformKey.mockRejectedValue(new Error('Building openpaas is not allowed for this sign-in (HTTP 403)'));
            expect(await buildBundleOnly(bundleOptions())).toMatchObject({ reason: expect.stringContaining('HTTP 403') });
            expect(mockBuildRun).not.toHaveBeenCalled();
            expect(held).toBe(0);
            expect(release).toHaveBeenCalledTimes(3);
            expect(process.env.OPENPAAS_ACCESS_TOKEN).toBeUndefined();
        });

        it('a task taken from createBuildTask is checked with the options it keeps, not with what its caller has made of the object since', async () => {
            const { createBuildTask } = await import('../index');
            signIn();
            mockUsePlatformKey.mockResolvedValue(keyHold());
            // 调用方跳过选项检查，任务拿到的就是调用方的对象；任务自己存一份拷贝
            const input = { skipCheck: true, packages: { openpaas: { appid: 'game' } as Record<string, unknown> } };
            const first = await createBuildTask('openpaas' as any, input as any);
            // 调用方接着拿同一个对象去配下一次构建：另一个令牌
            input.packages.openpaas.accessToken = 'another-account';
            const second = await createBuildTask('openpaas' as any, input as any);

            // 第一个任务的选项里没有那个令牌：它用本机登录跑
            await first.run();
            expect(mockBuildRun.mock.calls).toEqual([[SIGN_IN]]);
            expect(process.env.OPENPAAS_ACCESS_TOKEN).toBeUndefined();
            // 第二个任务的选项里有：照旧被拒绝
            await expect(second.run()).rejects.toThrow('gives openpaas another token to work with');
            expect(mockBuildRun).toHaveBeenCalledTimes(1);

            // 上传地址也一样：调用方之后给对象加上自己的地址，不改变已经创建的任务把登录交给谁
            const third = await createBuildTask('openpaas' as any, { skipCheck: true, packages: input.packages = { openpaas: { appid: 'game' } } } as any);
            input.packages.openpaas.uploadBaseUrl = ADDRESS;
            await third.run();
            expect(mockBuildRun.mock.calls[1]).toEqual([SIGN_IN]);
        });

        it('looking up the build schema of a platform prepares it first, and fails with the reason when it cannot be prepared', async () => {
            const { getPlatformBuildSchema: readRegistered, queryPlatformBuildSchema: getPlatformBuildSchema } = await import('../index');
            const { pluginManager } = jest.requireMock('../manager/plugin') as { pluginManager: { ensurePlatform: jest.Mock; getPlatformBuildSchema: jest.Mock } };
            const order: string[] = [];
            const schema = { common: [], platformOptions: [], supportPlatforms: [] };
            pluginManager.getPlatformBuildSchema.mockImplementation(() => { order.push('read'); return schema; });
            pluginManager.ensurePlatform.mockImplementation(async (platform: string) => { order.push(`prepared ${platform}`); return true; });
            try {
                await expect(getPlatformBuildSchema('openpaas')).resolves.toBe(schema);
                expect(order).toEqual(['prepared openpaas', 'read']);

                // 原来那个同步的读法不变：只读已经加载的配置，不去备平台
                expect(readRegistered('openpaas')).toBe(schema);
                expect(order).toEqual(['prepared openpaas', 'read', 'read']);
                order.pop();

                // 领不到密钥：报的是这个原因，不去读还没加载的配置
                pluginManager.ensurePlatform.mockRejectedValue(new Error('Building openpaas needs a sign-in. Run cocos auth, then build again.'));
                await expect(getPlatformBuildSchema('openpaas')).rejects.toThrow('Building openpaas needs a sign-in.');
                expect(order).toEqual(['prepared openpaas', 'read']);
            } finally {
                pluginManager.ensurePlatform.mockImplementation(async () => true);
            }
        });

        it('a stage task taken from createBuildStageTask holds it while it runs', async () => {
            const { createBuildStageTask } = await import('../index');
            const seen: Array<string | undefined> = [];
            uploadStage(seen);
            signIn();

            const task = await createBuildStageTask('task', 'upload', { platform: 'openpaas', dest: join(directory, 'build') } as any);
            expect(process.env.OPENPAAS_ACCESS_TOKEN).toBeUndefined();
            await task.run();
            expect(seen).toEqual([SIGN_IN]);
            expect(process.env.OPENPAAS_ACCESS_TOKEN).toBeUndefined();
        });
    });
});
