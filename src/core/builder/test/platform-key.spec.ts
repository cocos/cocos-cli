/**
 * 用服务端密钥加密发布的平台包：配置和钩子要先拿登录身份领到密钥才能加载。
 * 领密钥就是构建鉴权：领不到，平台不加载，构建以领不到的原因失败；只有 PinK 无引擎 SDK 会向宿主请求登录。
 */
const mockGetSession = jest.fn();
jest.mock('vscode', () => ({ authentication: { getSession: mockGetSession } }), { virtual: true });
const mockEnsurePlatformComponents = jest.fn(async (_platform: string) => [] as string[]);

jest.mock('../../../entry/components', () => ({
    ensurePlatformComponents: mockEnsurePlatformComponents,
    isPlatformInstalled: () => true,
    isPlatformPluginInstalled: () => true,
}));

jest.mock('../../base/i18n', () => ({
    __esModule: true,
    default: {
        transI18nName(name: string) { return name; },
        t(key: string) { return key; },
        setLanguage() {},
        registerLanguagePatch() {},
        _lang: 'en',
    },
}));

jest.mock('../share/common-options-validator', () => ({
    checkBuildCommonOptionsByKey: jest.fn(),
    checkBundleCompressionSetting: jest.fn(),
}));

jest.mock('../share/builder-config', () => ({
    __esModule: true,
    default: { commonOptionConfigs: {} },
}));

jest.mock('../share/texture-compress', () => ({
    configGroups: {},
}));

jest.mock('../../configuration', () => ({
    configurationRegistry: { register: jest.fn() },
}));

jest.mock('../../../global', () => ({
    GlobalPaths: { workspace: '/tmp/test-workspace' },
}));

import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import * as oauth from '../../auth/oauth';
import { PluginManager } from '../manager/plugin';
import {
    closePlatformKeys, isPlatformKeyOpen, openPlatformKey, PlatformKeyError, readPlatformKeyIdentity, usePlatformKey,
    type PlatformKeyHold, type PlatformKeyIdentity,
} from '../manager/platform-key';
import { holdPlatformAccessToken } from '../manager/platform-token';

type Internals = {
    platformRegisterInfoPool: Map<string, { path: string; hooks?: string; config: { displayName?: string } }>;
    lockedPlatforms: Map<string, { root: string }>;
    platformRoots: () => Array<{ root: string; builtin: boolean }>;
    scanPlatforms: () => Promise<void>;
    registerContribution: (input: { platform: string }) => Promise<void>;
};

/** 假的密钥服务：一次领取请求的结果。返回字符串就是加载器报的错 */
type KeyService = (request: { accessToken: string; environment: string; root: string }) => string | undefined | Promise<string | undefined>;
type LoaderState = { requests: Array<{ accessToken: string; environment: string }>; open: boolean; closed: number; configLoads: number };
const shared = globalThis as unknown as { __keyService?: KeyService; __loaders?: Record<string, LoaderState> };

const IDENTITY: PlatformKeyIdentity = { releaseId: 'r42-17-a2', channelCode: 'cocos-cli', platformCode: 'openpaas', environment: 'dev' };
const TOKEN = 'token-of-the-first-sign-in';
const OTHER_TOKEN = 'token-of-the-second-sign-in';
// A small wall-clock adjustment between writing and reading the session must not revive it.
const EXPIRED_AT = Date.UTC(2020, 0, 1);

describe('platform packages released with a server-managed key', () => {
    let root: string;
    let builtin: string;
    let extra: string;
    let sessionFile: string;
    let service: jest.Mock<ReturnType<KeyService>, Parameters<KeyService>>;
    const savedClient = process.env.COCOS_OAUTH_CLIENT_ID;
    const savedToken = process.env.OPENPAAS_ACCESS_TOKEN;

    const signIn = (token: string | undefined, clientId?: string) => {
        if (token === undefined) {
            rmSync(sessionFile, { force: true });
            return;
        }
        oauth.writeSession(sessionFile, { access_token: token, expire_at: Date.now() + 3600_000, ...(clientId ? { client_id: clientId } : {}) });
    };

    /** 一个不加密的平台插件目录 */
    const plainPlugin = (directory: string, name: string, platform: string, displayName: string) => {
        const target = join(directory, name);
        mkdirSync(target, { recursive: true });
        writeFileSync(join(target, 'package.json'), JSON.stringify({ name, contributes: { builder: { register: true, platform, config: './config.js' } } }));
        writeFileSync(join(target, 'config.js'), `exports.default = { displayName: ${JSON.stringify(displayName)}, platformType: 'HTML5' };`);
        return target;
    };

    /**
     * 一个加密发布的平台包，形状和发布工具产出的一样：package.json 里记着密钥的身份，配置和钩子的入口在 loader/ 下，
     * loader/loader.cjs 带 initialize 和 close。没有领到密钥时加载配置或钩子会抛错，和真的加载器一样。
     */
    const protectedPlugin = (directory: string, name: string, platform: string, identity: unknown = { ...IDENTITY, platformCode: platform }, pinkSdk = false) => {
        const target = join(directory, name);
        mkdirSync(join(target, 'loader'), { recursive: true });
        writeFileSync(join(target, 'package.json'), JSON.stringify({
            name,
            contributes: { builder: { register: true, platform, config: './loader/config.cjs', hooks: './loader/hooks.cjs' } },
            cocosPlatformKey: identity,
            ...(pinkSdk && { cocosPlatformAuth: 'pink' }),
        }));
        writeFileSync(join(target, 'loader', 'loader.cjs'), `
            const root = require('node:fs').realpathSync.native(require('node:path').resolve(__dirname, '..'));
            const state = (globalThis.__loaders ??= {})[root] ??= { requests: [], open: false, closed: 0, configLoads: 0 };
            const { cocosPlatformKey } = require('../package.json');
            function load(id) {
                if (!state.open) throw new Error('Call and await loader.initialize({ accessToken, environment }) before loading a platform');
                if (id === 'config') state.configLoads++;
                return id === 'config' ? { default: { displayName: 'protected ' + cocosPlatformKey.platformCode, platformType: 'HTML5' } } : { onBeforeBuild() {} };
            }
            function close() {
                if (state.open) state.closed++;
                state.open = false;
                for (const entry of ['config', 'hooks']) delete require.cache[require('node:path').resolve(__dirname, entry + '.cjs')];
            }
            async function initialize(options) {
                close();
                const { accessToken, environment } = options ?? {};
                if (environment !== cocosPlatformKey.environment) throw new Error('Platform key environment mismatch');
                state.requests.push({ accessToken, environment });
                const failure = await globalThis.__keyService({ accessToken, environment, root });
                if (failure) throw new Error(failure);
                state.open = true;
            }
            module.exports = Object.assign(load, { initialize, close });
        `);
        writeFileSync(join(target, 'loader', 'config.cjs'), `module.exports = require('./loader.cjs')('config');`);
        writeFileSync(join(target, 'loader', 'hooks.cjs'), `module.exports = require('./loader.cjs')('hooks');`);
        return target;
    };

    function taskToken(key: PlatformKeyHold) {
        const env = {} as NodeJS.ProcessEnv;
        const release = holdPlatformAccessToken('openpaas', {}, { env, key, sessionFile });
        const token = env.OPENPAAS_ACCESS_TOKEN;
        release();
        expect(env.OPENPAAS_ACCESS_TOKEN).toBeUndefined();
        return token;
    }

    const loaderOf = (directory: string): LoaderState => shared.__loaders?.[directory] ?? { requests: [], open: false, closed: 0, configLoads: 0 };

    beforeEach(() => {
        // The canonical name of the directory, as the module loader of the test runner resolves it too: on Windows the
        // temporary directory is reached through a short name (RUNNER~1), and the loader fixture below names itself by its directory.
        root = realpathSync.native(mkdtempSync(join(tmpdir(), 'platform-key-')));
        builtin = join(root, 'builtin');
        extra = join(root, 'packages', 'platforms');
        mkdirSync(builtin, { recursive: true });
        sessionFile = join(root, 'home', 'auth.json');
        delete process.env.COCOS_OAUTH_CLIENT_ID;
        delete process.env.OPENPAAS_ACCESS_TOKEN;
        shared.__loaders = {};
        service = jest.fn<ReturnType<KeyService>, Parameters<KeyService>>(() => undefined);
        shared.__keyService = service;
        mockGetSession.mockReset();
        mockEnsurePlatformComponents.mockReset().mockResolvedValue([]);
        jest.spyOn(oauth, 'defaultSessionFile').mockReturnValue(sessionFile);
        jest.spyOn(console, 'log').mockImplementation(() => undefined);
        jest.spyOn(console, 'debug').mockImplementation(() => undefined);
    });

    afterEach(() => {
        closePlatformKeys();
        jest.restoreAllMocks();
        delete shared.__keyService;
        delete shared.__loaders;
        if (savedClient === undefined) {
            delete process.env.COCOS_OAUTH_CLIENT_ID;
        } else {
            process.env.COCOS_OAUTH_CLIENT_ID = savedClient;
        }
        if (savedToken === undefined) {
            delete process.env.OPENPAAS_ACCESS_TOKEN;
        } else {
            process.env.OPENPAAS_ACCESS_TOKEN = savedToken;
        }
        rmSync(root, { recursive: true, force: true });
    });

    describe('fetching the key of one package', () => {
        let directory: string;
        const open = () => openPlatformKey(directory, 'openpaas', IDENTITY);
        /** 一个任务开始跑 */
        const use = () => usePlatformKey(directory, 'openpaas', IDENTITY);
        const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
        const failure = async (action: () => Promise<void> = open): Promise<PlatformKeyError> => {
            const error = await action().then(() => undefined, (caught: unknown) => caught);
            expect(error).toBeInstanceOf(PlatformKeyError);
            return error as PlatformKeyError;
        };

        beforeEach(() => {
            directory = protectedPlugin(extra, 'sudv2', 'openpaas');
        });

        it('hands the access token of the sign-in and the environment of the package to the loader', async () => {
            signIn(TOKEN);
            await open();
            expect(loaderOf(directory).requests).toEqual([{ accessToken: TOKEN, environment: 'dev' }]);
            expect(isPlatformKeyOpen(directory)).toBe(true);
        });

        it('asks again for every later use: a key fetched once does not authorize the next build', async () => {
            signIn(TOKEN);
            await open();
            await open();
            expect(loaderOf(directory).requests).toEqual([{ accessToken: TOKEN, environment: 'dev' }, { accessToken: TOKEN, environment: 'dev' }]);
            expect(isPlatformKeyOpen(directory)).toBe(true);
        });

        it('refuses a later use when the service has changed its decision for the same token, and takes the key back', async () => {
            signIn(TOKEN);
            await open();
            // 同一个令牌，服务端之后停用了这把密钥
            service.mockReturnValue('Key request failed (HTTP 403)');
            const error = await failure();
            expect(error.failure).toBe('not-allowed');
            expect(loaderOf(directory).requests).toHaveLength(2);
            expect(loaderOf(directory).open).toBe(false);
            expect(isPlatformKeyOpen(directory)).toBe(false);
            // 这之后才开始跑的任务自己去领，服务端照样不给，报的是服务端拒绝的原因
            await expect(use()).rejects.toMatchObject({ failure: 'not-allowed' });
            expect(loaderOf(directory).requests).toHaveLength(3);
            // 服务端重新放行后恢复
            service.mockReturnValue(undefined);
            await open();
            (await use()).release();
            expect(loaderOf(directory).requests).toHaveLength(4);
        });

        it('does not ask while a task runs with the key, and asks again once it has ended', async () => {
            signIn(TOKEN);
            await open();
            // 任务用创建时领到的那一次授权开始跑，不再领一次
            const task = await use();
            expect(loaderOf(directory).requests).toHaveLength(1);
            // 任务跑着的时候，哪怕服务端已经改了主意也不去问：重新领会先丢掉任务手里的密钥
            service.mockReturnValue('Key request failed (HTTP 403)');
            await task.run(async () => {
                // 任务自己再用到这个平台、再起的任务（子平台、后续阶段），都算在它的授权里
                await open();
                const child = await use();
                expect(child.signIn).toBe(task.signIn);
                await child.run(open);
                child.release();
                await open();
            });
            // 别处用同一个令牌来读这个平台：用任务手里的密钥
            await open();
            task.release();
            task.release();
            expect(loaderOf(directory).requests).toHaveLength(1);
            expect(loaderOf(directory).closed).toBe(0);
            expect((await failure()).failure).toBe('not-allowed');
            expect(loaderOf(directory).requests).toHaveLength(2);
        });

        it('every task runs with an authorization of its own: one that starts while another runs waits for it, and asks then', async () => {
            signIn(TOKEN);
            await open();
            const first = await use();
            // 第二个任务在第一个跑着的时候创建（令牌相同，不领），然后开始跑
            await open();
            let second: Awaited<ReturnType<typeof use>> | undefined;
            const starting = use().then((hold) => { second = hold; });
            await tick();
            expect(second).toBeUndefined();
            expect(loaderOf(directory).requests).toHaveLength(1);
            expect(loaderOf(directory).closed).toBe(0);
            first.release();
            // 第一个跑完：第二个向服务端领自己的那一次，不沿用第一个的
            await starting;
            expect(loaderOf(directory).requests).toEqual([{ accessToken: TOKEN, environment: 'dev' }, { accessToken: TOKEN, environment: 'dev' }]);
            second!.release();

            // 等的时候服务端改了主意：轮到它时领不到，不跑
            await open();
            const running = await use();
            const refusedStart = use();
            service.mockReturnValue('Key request failed (HTTP 403)');
            await tick();
            running.release();
            await expect(refusedStart).rejects.toMatchObject({ failure: 'not-allowed' });
        });

        it('a use with another sign-in waits for the running task, which keeps its key; the next task runs with the new one', async () => {
            signIn(TOKEN);
            await open();
            const first = await use();
            // 任务跑着的时候换了授权
            signIn(OTHER_TOKEN);
            let opened = false;
            const other = open().then(() => { opened = true; });
            const starting = use();
            await tick();
            expect(opened).toBe(false);
            // 正在跑的任务照旧用它自己的那一次授权：它手里的密钥没被收走，它里面再用到这个平台也不去领
            await first.run(async () => {
                await tick();
                await open();
                (await use()).release();
            });
            expect(loaderOf(directory).requests).toEqual([{ accessToken: TOKEN, environment: 'dev' }]);
            expect(loaderOf(directory).closed).toBe(0);
            expect(loaderOf(directory).open).toBe(true);

            first.release();
            await other;
            const second = await starting;
            // 新的授权只领了一次：创建时领的那一次，任务开始跑时用的就是它
            expect(loaderOf(directory).requests.map((request) => request.accessToken)).toEqual([TOKEN, OTHER_TOKEN]);
            expect(second.signIn).not.toBe(first.signIn);
            second.release();
        });

        it('a task that starts with another token than it was created with asks with the token it has now', async () => {
            signIn(TOKEN);
            await open();
            signIn(OTHER_TOKEN);
            const task = await use();
            expect(loaderOf(directory).requests.map((request) => request.accessToken)).toEqual([TOKEN, OTHER_TOKEN]);
            task.release();
        });

        it('a task that starts while the key is being asked for waits for the answer', async () => {
            signIn(TOKEN);
            await open();
            let answer!: (reported: string | undefined) => void;
            service.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
            const asking = open();
            const starting = use();
            await tick();
            answer(undefined);
            await asking;
            (await starting).release();
            expect(loaderOf(directory).requests).toHaveLength(2);

            // 那一次被拒绝：任务自己再领，也被拒绝
            const refusing = open();
            const refusedStart = use();
            await tick();
            answer('Key request failed (HTTP 401)');
            await expect(refusing).rejects.toMatchObject({ failure: 'sign-in-rejected' });
            await tick();
            answer('Key request failed (HTTP 401)');
            await expect(refusedStart).rejects.toMatchObject({ failure: 'sign-in-rejected' });
            expect(loaderOf(directory).requests).toHaveLength(4);
        });

        it('fails without asking the service when there is no sign-in, and does not sign in on its own', async () => {
            const startLogin = jest.spyOn(oauth, 'startLogin');
            const error = await failure();
            expect(error.failure).toBe('sign-in-required');
            expect(error.platform).toBe('openpaas');
            expect(error.message).toBe('Building openpaas needs a sign-in. Run cocos auth, then build again.');
            expect(service).not.toHaveBeenCalled();
            expect(startLogin).not.toHaveBeenCalled();
            expect(isPlatformKeyOpen(directory)).toBe(false);
        });

        it.each([
            ['Key request failed (HTTP 401)', 'sign-in-rejected', /HTTP 401.*Run cocos auth, then build again\./],
            ['Key request failed (HTTP 403)', 'not-allowed', /not allowed for this sign-in \(HTTP 403\)/],
            ['Key request failed (HTTP 404)', 'not-registered', /No key is registered for openpaas \(release r42-17-a2, dev\).*\(HTTP 404\)/],
            ['Key request failed (HTTP 503)', 'unavailable', /did not release the key of openpaas \(HTTP 503\)/],
            ['Key request failed', 'unavailable', /Could not reach the key service for openpaas/],
            ['Invalid key service response', 'unavailable', /answer is not for this package of openpaas/],
            ['The protected platform package has no native loader for linux-x64', 'unsupported', /cannot be loaded: The protected platform package has no native loader for linux-x64/],
        ])('reports "%s" from the loader as %s and never signs in for it', async (reported, expected, message) => {
            const startLogin = jest.spyOn(oauth, 'startLogin');
            signIn(TOKEN);
            service.mockReturnValue(reported);
            const error = await failure();
            expect(error.failure).toBe(expected);
            expect(error.message).toMatch(message);
            expect(error.code).toBe('ERR_COCOS_PLATFORM_KEY');
            expect(isPlatformKeyOpen(directory)).toBe(false);
            expect(startLogin).not.toHaveBeenCalled();
            // 失败不留下来：下一次用到再领
            service.mockReturnValue(undefined);
            await open();
            expect(isPlatformKeyOpen(directory)).toBe(true);
        });

        it('a sign-in that has expired is not sent to the service', async () => {
            oauth.writeSession(sessionFile, { access_token: TOKEN, expire_at: EXPIRED_AT });
            const error = await failure();
            expect(error.failure).toBe('sign-in-required');
            expect(error.message).toBe('Building openpaas needs a sign-in, and the stored one has expired. Run cocos auth, then build again.');
            expect(service).not.toHaveBeenCalled();
        });

        it('does not use a sign-in made as another client than cocos-cli', async () => {
            signIn(TOKEN, 'trae-connector');
            const error = await failure();
            expect(error.failure).toBe('sign-in-required');
            expect(error.message).toBe('Building openpaas needs a sign-in as client cocos-cli; the stored one was made as trae-connector. Run cocos auth, then build again.');
            expect(service).not.toHaveBeenCalled();
        });

        it('requires the matching OAuth client for a non-PinK partner and ignores environment tokens', async () => {
            const partner = { ...IDENTITY, channelCode: 'opengame' };
            const authorize = () => openPlatformKey(directory, 'openpaas', partner);
            process.env.OPENPAAS_ACCESS_TOKEN = OTHER_TOKEN;
            expect((await failure(authorize)).failure).toBe('sign-in-required');
            process.env.COCOS_OAUTH_CLIENT_ID = 'opengame';
            expect((await failure(authorize)).failure).toBe('sign-in-required');
            signIn(TOKEN, 'opengame');
            await authorize();
            expect(loaderOf(directory).requests).toEqual([{ accessToken: TOKEN, environment: 'dev' }]);
            service.mockReturnValue('Key request failed (HTTP 401)');
            expect((await failure(authorize)).message).toContain('Run cocos auth');
            expect(mockGetSession).not.toHaveBeenCalled();
        });

        it('uses OAuth for a pink npm plugin without the SDK marker', async () => {
            process.env.COCOS_OAUTH_CLIENT_ID = 'pink';
            signIn(TOKEN, 'pink');
            const identity = readPlatformKeyIdentity({
                cocosPlatformKey: { ...IDENTITY, channelCode: 'pink', auth: 'pink' },
            }, 'openpaas')!;
            await openPlatformKey(directory, 'openpaas', identity);
            expect(loaderOf(directory).requests).toEqual([{ accessToken: TOKEN, environment: 'dev' }]);
            expect(mockGetSession).not.toHaveBeenCalled();
        });

        describe('PinK host authorization', () => {
            const pink = readPlatformKeyIdentity({
                cocosPlatformKey: { ...IDENTITY, channelCode: 'pink' }, cocosPlatformAuth: 'pink',
            }, 'openpaas')!;
            const authorize = () => openPlatformKey(directory, 'openpaas', pink);
            beforeEach(() => {
                mockGetSession.mockReset().mockResolvedValue({ accessToken: TOKEN });
                signIn(OTHER_TOKEN);
                process.env.OPENPAAS_ACCESS_TOKEN = OTHER_TOKEN;
            });

            it('coalesces prompts and renews once after HTTP 401', async () => {
                service.mockReturnValueOnce('Key request failed (HTTP 401)');
                mockGetSession.mockResolvedValueOnce({ accessToken: OTHER_TOKEN });
                await Promise.all([authorize(), authorize()]);
                expect(mockGetSession.mock.calls).toEqual([
                    ['pink', [], { createIfNone: true }], ['pink', [], { forceNewSession: true }],
                ]);
                expect(loaderOf(directory).requests.map(r => r.accessToken)).toEqual([OTHER_TOKEN, TOKEN]);
                const key = await usePlatformKey(directory, 'openpaas', pink);
                expect(taskToken(key)).toBe(TOKEN);
                key.release();
                expect(() => taskToken(key)).toThrow(/authorization.*changed/);
            });

            it('does not reopen a cancelled login for a concurrent task waiting on the same key', async () => {
                mockGetSession.mockReset()
                    .mockResolvedValueOnce({ accessToken: OTHER_TOKEN })
                    .mockRejectedValueOnce(new Error('cancelled'))
                    .mockResolvedValue({ accessToken: TOKEN });
                service.mockReturnValueOnce('Key request failed (HTTP 401)');
                const results = await Promise.allSettled([
                    usePlatformKey(directory, 'openpaas', pink),
                    usePlatformKey(directory, 'openpaas', pink),
                ]);
                for (const result of results) {
                    if (result.status === 'fulfilled') result.value.release();
                }
                expect(results).toMatchObject([
                    { status: 'rejected', reason: { failure: 'token-required' } },
                    { status: 'rejected', reason: { failure: 'token-required' } },
                ]);
                expect(mockGetSession).toHaveBeenCalledTimes(2);
                expect(service).toHaveBeenCalledTimes(1);
                await authorize();
                expect(loaderOf(directory).requests.at(-1)?.accessToken).toBe(TOKEN);
            });

            it('shares a renewal when a second platform returns 401 after the first retry', async () => {
                const other = protectedPlugin(extra, 'other', 'other');
                const otherIdentity = { ...pink, platformCode: 'other' };
                let finish!: () => void;
                const delayed = new Promise<void>(resolve => { finish = resolve; });
                mockGetSession.mockResolvedValueOnce({ accessToken: OTHER_TOKEN });
                service.mockImplementation(async ({ root, accessToken }) => {
                    if (accessToken === TOKEN) return;
                    if (root === other) await delayed;
                    return 'Key request failed (HTTP 401)';
                });
                const first = authorize();
                const second = openPlatformKey(other, 'other', otherIdentity);
                try {
                    await first;
                    expect(loaderOf(other).requests).toHaveLength(1);
                } finally {
                    finish();
                    await second;
                }
                expect(loaderOf(other).requests.map(r => r.accessToken)).toEqual([OTHER_TOKEN, TOKEN]);
                expect(mockGetSession.mock.calls).toEqual([
                    ['pink', [], { createIfNone: true }], ['pink', [], { forceNewSession: true }],
                ]);
            });

            it('discards a slow lookup that completes after PinK has renewed the session', async () => {
                const other = protectedPlugin(extra, 'other', 'other');
                let rejectOld!: (error: string) => void;
                let started!: () => void;
                const loading = new Promise<void>(resolve => { started = resolve; });
                service.mockImplementationOnce(() => new Promise<string>(resolve => {
                    rejectOld = resolve;
                    started();
                }));
                let completeLookup!: (session: { accessToken: string }) => void;
                const slowLookup = new Promise(resolve => { completeLookup = resolve; });
                mockGetSession.mockResolvedValueOnce({ accessToken: OTHER_TOKEN }).mockReturnValueOnce(slowLookup);
                const first = authorize();
                await loading;
                const second = openPlatformKey(other, 'other', { ...pink, platformCode: 'other' });
                rejectOld('Key request failed (HTTP 401)');
                await first;
                completeLookup({ accessToken: OTHER_TOKEN });
                await second;
                expect(loaderOf(other).requests.map(r => r.accessToken)).toEqual([TOKEN]);
            });

            it('holds the session used by the loader even if PinK rotates it on every lookup', async () => {
                mockGetSession.mockResolvedValueOnce({ accessToken: OTHER_TOKEN });
                const key = await usePlatformKey(directory, 'openpaas', pink);
                expect(mockGetSession).toHaveBeenCalledTimes(1);
                expect(taskToken(key)).toBe(OTHER_TOKEN);
                expect(JSON.stringify(key)).not.toContain(OTHER_TOKEN);
                await key.run(async () => {
                    const nested = await usePlatformKey(directory, 'openpaas', pink);
                    expect(taskToken(nested)).toBe(OTHER_TOKEN);
                    nested.release();
                });
                key.release();
            });

            it('does not fall back to OAuth or the environment after cancellation', async () => {
                mockGetSession.mockRejectedValueOnce(new Error(TOKEN));
                const error = await failure(authorize);
                expect(error.failure).toBe('token-required');
                expect(error.message).not.toContain(TOKEN);
                expect(service).not.toHaveBeenCalled();
            });

            it('does not renew on 403 or retry a rejected renewal', async () => {
                service.mockReturnValueOnce('Key request failed (HTTP 403)');
                expect((await failure(authorize)).failure).toBe('not-allowed');
                expect(mockGetSession).toHaveBeenCalledTimes(1);
                service.mockReturnValue('Key request failed (HTTP 401)');
                expect((await failure(authorize)).failure).toBe('sign-in-rejected');
                expect(mockGetSession).toHaveBeenCalledTimes(3);
            });
        });

        it('asks again after another sign-in, and refuses when the sign-in is gone', async () => {
            signIn(TOKEN);
            await open();
            signIn(OTHER_TOKEN);
            await open();
            expect(loaderOf(directory).requests.map((request) => request.accessToken)).toEqual([TOKEN, OTHER_TOKEN]);
            expect(isPlatformKeyOpen(directory)).toBe(true);

            signIn(undefined);
            expect((await failure()).failure).toBe('sign-in-required');
            expect(loaderOf(directory).requests).toHaveLength(2);
        });

        it('a refused use leaves the key to a build that is already running with it', async () => {
            signIn(TOKEN);
            await open();
            const task = await use();
            // 构建进行中登录过期或没了：新的使用被拒绝，正在跑的构建之后还要加载钩子，密钥不能从它手里收走
            oauth.writeSession(sessionFile, { access_token: TOKEN, expire_at: EXPIRED_AT });
            expect((await failure()).failure).toBe('sign-in-required');
            signIn(undefined);
            expect((await failure()).failure).toBe('sign-in-required');
            expect(loaderOf(directory).open).toBe(true);
            expect(loaderOf(directory).closed).toBe(0);
            // 正在跑的任务自己再用到这个平台、再起任务，照样用它已经得到的授权
            await task.run(async () => {
                await open();
                (await use()).release();
            });
            task.release();
            // 之后的每一次使用、之后才开始跑的任务照样被拒绝，都不访问服务端
            expect((await failure()).failure).toBe('sign-in-required');
            expect((await failure(async () => { await use(); })).failure).toBe('sign-in-required');
            expect(loaderOf(directory).requests).toHaveLength(1);
        });

        it('says that OPENPAAS_ACCESS_TOKEN is not read for the client cocos-cli when it is set and there is no sign-in', async () => {
            process.env.OPENPAAS_ACCESS_TOKEN = TOKEN;
            const error = await failure();
            expect(error.failure).toBe('sign-in-required');
            expect(error.message).toBe('Building openpaas needs a sign-in. Run cocos auth, then build again. OPENPAAS_ACCESS_TOKEN cannot replace OAuth sign-in.');
            expect(error.message).not.toContain(TOKEN);
            expect(service).not.toHaveBeenCalled();
        });

        it('does not keep a key the service refused to the next sign-in', async () => {
            signIn(TOKEN);
            await open();
            signIn(OTHER_TOKEN);
            service.mockReturnValue('Key request failed (HTTP 403)');
            expect((await failure()).failure).toBe('not-allowed');
            expect(loaderOf(directory).open).toBe(false);
            expect(isPlatformKeyOpen(directory)).toBe(false);
        });

        it('never prints the token, whatever the loader reports', async () => {
            signIn(TOKEN);
            service.mockReturnValue(`request with Bearer ${TOKEN} failed`);
            const error = await failure();
            expect(error.message).not.toContain(TOKEN);
            expect(error.message).toContain('[token]');
        });

        it('requests made at the same time with the same sign-in share one request', async () => {
            signIn(TOKEN);
            service.mockImplementation(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); return undefined; });
            await Promise.all([open(), open(), open()]);
            expect(loaderOf(directory).requests).toHaveLength(1);
            // 一起被拒绝的也只问一次，各自拿到同一个原因
            service.mockImplementation(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); return 'Key request failed (HTTP 403)'; });
            const answers = await Promise.all([failure(), failure()]);
            expect(answers[0]).toBe(answers[1]);
            expect(loaderOf(directory).requests).toHaveLength(2);
        });

        it('refuses a package whose loader cannot fetch a key', async () => {
            signIn(TOKEN);
            writeFileSync(join(directory, 'loader', 'loader.cjs'), 'module.exports = function load() {};');
            const error = await failure();
            expect(error.failure).toBe('unsupported');
            expect(error.message).toBe('The package of platform openpaas cannot be loaded: its loader does not fetch a key');
        });

        it('reads the key a package names, and refuses one that names it incompletely', () => {
            expect(readPlatformKeyIdentity({}, 'web-mobile')).toBeUndefined();
            expect(() => readPlatformKeyIdentity({ cocosPlatformAuth: 'pink' }, 'openpaas')).toThrow('remote-key package');
            expect(() => readPlatformKeyIdentity({ cocosPlatformAuth: 'pink', cocosPlatformKey: IDENTITY }, 'openpaas')).toThrow('invalid authentication mode');
            expect(readPlatformKeyIdentity({ cocosPlatformKey: { ...IDENTITY, extra: 1 } }, 'openpaas')).toEqual(IDENTITY);
            expect(() => readPlatformKeyIdentity({ cocosPlatformTargets: ['win32-x64'] }, 'openpaas')).toThrow('remote-key package');
            for (const broken of [null, 'dev', {}, { ...IDENTITY, platformCode: 'another' }, { ...IDENTITY, releaseId: '' }, { ...IDENTITY, environment: undefined }]) {
                expect(() => readPlatformKeyIdentity({ cocosPlatformKey: broken }, 'openpaas')).toThrow('names its key incompletely');
            }
        });
    });

    describe('in the platform registry', () => {
        let manager: PluginManager;
        let internals: Internals;

        beforeEach(() => {
            manager = new PluginManager();
            internals = manager as unknown as Internals;
            jest.spyOn(internals, 'platformRoots').mockReturnValue([{ root: builtin, builtin: true }, { root: extra, builtin: false }]);
            jest.spyOn(internals, 'registerContribution').mockImplementation(async (input) => {
                manager.platformConfig[input.platform] = { platformType: 'HTML5' } as never;
            });
        });

        it('registers and uses built-in Web and native targets without a session or key', async () => {
            const read = jest.spyOn(oauth, 'readSession');
            const targets = ['web-mobile', 'web-desktop', 'android', 'ios', 'windows', 'mac'];
            for (const name of targets) {
                const dir = plainPlugin(builtin, name, name, 'builtin');
                const manifest = JSON.parse(readFileSync(join(__dirname, '..', 'platforms', name, 'package.json'), 'utf8'));
                manifest.contributes.builder.config = './config.js';
                writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest));
            }
            const locked = protectedPlugin(extra, 'sudv2', 'openpaas', { ...IDENTITY, channelCode: 'pink' }, true);
            await manager.init();
            await manager.registerAllPlatform();
            for (const name of targets) {
                await expect(manager.ensurePlatform(name)).resolves.toBe(true);
                await expect(manager.usePlatformKey(name)).resolves.toBeUndefined();
            }
            expect(read).not.toHaveBeenCalled();
            expect(mockGetSession).not.toHaveBeenCalled();
            expect(service).not.toHaveBeenCalled();
            expect(loaderOf(locked).configLoads).toBe(0);
        });

        it('asks the PinK host only when the marked SDK plugin is selected', async () => {
            const read = jest.spyOn(oauth, 'readSession');
            const dir = protectedPlugin(extra, 'sudv2', 'openpaas', { ...IDENTITY, channelCode: 'pink' }, true);
            mockGetSession.mockResolvedValue({ accessToken: TOKEN });
            await manager.init();
            await manager.registerAllPlatform();
            expect(mockGetSession).not.toHaveBeenCalled();
            await expect(manager.ensurePlatform('openpaas')).resolves.toBe(true);
            const key = await manager.usePlatformKey('openpaas');
            try {
                expect(mockGetSession).toHaveBeenCalledWith('pink', [], { createIfNone: true });
                expect(read).not.toHaveBeenCalled();
                expect(loaderOf(dir).requests).toEqual([{ accessToken: TOKEN, environment: 'dev' }]);
                expect(key).not.toHaveProperty('pinkToken');
                expect(taskToken(key!)).toBe(TOKEN);
            } finally {
                key?.release();
            }
        });

        it('scanning neither loads the configuration of a protected package nor asks for its key', async () => {
            signIn(TOKEN);
            const errors = jest.spyOn(console, 'error').mockImplementation(() => undefined);
            const directory = protectedPlugin(extra, 'sudv2', 'openpaas');
            plainPlugin(builtin, 'web-mobile', 'web-mobile', 'built-in');
            await manager.init();
            await manager.registerAllPlatform();
            expect(service).not.toHaveBeenCalled();
            expect(loaderOf(directory).configLoads).toBe(0);
            expect(internals.platformRegisterInfoPool.has('openpaas')).toBe(false);
            expect(internals.lockedPlatforms.get('openpaas')!.root).toBe(directory);
            expect(manager.checkPlatform('web-mobile')).toBe(true);
            expect(manager.checkPlatform('openpaas')).toBe(false);
            expect(errors).not.toHaveBeenCalled();
        });

        it('an installed protected platform is listed before its key is fetched, as locked, and in full once it has been prepared', async () => {
            signIn(TOKEN);
            const directory = protectedPlugin(extra, 'sudv2', 'openpaas');
            plainPlugin(builtin, 'web-mobile', 'web-mobile', 'built-in');
            await manager.init();
            await manager.registerAllPlatform();
            // 列表里有它，只有平台名和包目录是真的；列出来不领密钥，也不读它的配置
            expect(manager.queryPlatformConfig().map((item) => [item.platform, item.locked])).toEqual([['web-mobile', undefined], ['openpaas', true]]);
            expect(manager.queryPlatformConfig()[1]).toEqual({
                platform: 'openpaas', displayName: 'openpaas', platformType: 'INVALID_PLATFORM', isNative: false,
                pluginPath: directory, supportTextureCompress: false, locked: true,
            });
            expect(service).not.toHaveBeenCalled();
            expect(loaderOf(directory).configLoads).toBe(0);
            // 还没备好时，直接读它的配置界面描述读不到
            expect(() => manager.getPlatformBuildSchema('openpaas')).toThrow('Can not find platform config for openpaas');

            // 备好之后（查它的构建配置、构建它）：列表里是它自己的配置，不再标 locked，也只列一次
            await expect(manager.ensurePlatform('openpaas')).resolves.toBe(true);
            const listed = manager.queryPlatformConfig().filter((item) => item.platform === 'openpaas');
            expect(listed).toHaveLength(1);
            expect(listed[0]).toMatchObject({ platform: 'openpaas', platformType: 'HTML5', pluginPath: directory });
            expect(listed[0].locked).toBeUndefined();
        });

        it('a protected platform whose key is refused, or whose package names its key incompletely, stays listed as locked', async () => {
            jest.spyOn(console, 'error').mockImplementation(() => undefined);
            signIn(TOKEN);
            service.mockReturnValue('Key request failed (HTTP 403)');
            const refused = protectedPlugin(extra, 'sudv2', 'openpaas');
            const broken = protectedPlugin(extra, 'taobao', 'taobao-mini-game', { releaseId: 'r1' });
            await manager.init();
            await expect(manager.ensurePlatform('openpaas')).rejects.toThrow('HTTP 403');
            await expect(manager.ensurePlatform('taobao-mini-game')).rejects.toMatchObject({ failure: 'unsupported' });
            expect(manager.queryPlatformConfig().map((item) => [item.platform, item.pluginPath, item.locked]).sort()).toEqual([
                ['openpaas', refused, true], ['taobao-mini-game', broken, true],
            ]);
        });

        it('a build of the platform fetches the key, then loads the configuration and registers the platform with its hooks', async () => {
            signIn(TOKEN);
            const directory = protectedPlugin(extra, 'sudv2', 'openpaas');
            await manager.init();
            await expect(manager.ensurePlatform('openpaas')).resolves.toBe(true);
            expect(loaderOf(directory).requests).toEqual([{ accessToken: TOKEN, environment: 'dev' }]);
            expect(internals.registerContribution).toHaveBeenCalledWith(expect.objectContaining({
                platform: 'openpaas', root: directory, hooks: join(directory, 'loader', 'hooks.cjs'),
                config: expect.objectContaining({ displayName: 'protected openpaas' }),
            }));
            expect(internals.lockedPlatforms.has('openpaas')).toBe(false);
            // 钩子在构建时按路径加载：这时密钥已经在加载器里
            expect(typeof require(join(directory, 'loader', 'hooks.cjs')).onBeforeBuild).toBe('function');
        });

        it.each([
            ['without a sign-in', undefined, undefined, 'Building openpaas needs a sign-in. Run cocos auth, then build again.'],
            ['with a token the service refuses', TOKEN, 'Key request failed (HTTP 401)', /is not accepted for building openpaas \(HTTP 401\)/],
            ['with a key that is disabled', TOKEN, 'Key request failed (HTTP 403)', /not allowed for this sign-in \(HTTP 403\)/],
            ['with no key registered', TOKEN, 'Key request failed (HTTP 404)', /No key is registered for openpaas/],
        ])('a build %s fails with the reason and loads nothing of the package', async (_name, token, reported, message) => {
            signIn(token);
            service.mockReturnValue(reported);
            const directory = protectedPlugin(extra, 'sudv2', 'openpaas');
            await manager.init();
            await expect(manager.ensurePlatform('openpaas')).rejects.toThrow(message);
            await expect(manager.register('openpaas')).rejects.toBeInstanceOf(PlatformKeyError);
            expect(loaderOf(directory).configLoads).toBe(0);
            expect(internals.registerContribution).not.toHaveBeenCalled();
            expect(manager.checkPlatform('openpaas')).toBe(false);

            // 登录好了、服务端放行了，同一个进程里再构建就能用，不用重启
            signIn(TOKEN);
            service.mockReturnValue(undefined);
            await expect(manager.ensurePlatform('openpaas')).resolves.toBe(true);
            expect(loaderOf(directory).configLoads).toBe(1);
        });

        it('a refused key of one platform leaves the other platforms alone', async () => {
            signIn(TOKEN);
            const refused = protectedPlugin(extra, 'sudv2', 'openpaas');
            const allowed = protectedPlugin(extra, 'taobao', 'taobao-mini-game');
            plainPlugin(builtin, 'web-mobile', 'web-mobile', 'built-in');
            service.mockImplementation(({ root: directory }) => directory === refused ? 'Key request failed (HTTP 403)' : undefined);
            await manager.init();
            await expect(manager.ensurePlatform('openpaas')).rejects.toThrow('HTTP 403');
            await expect(manager.ensurePlatform('taobao-mini-game')).resolves.toBe(true);
            await expect(manager.ensurePlatform('web-mobile')).resolves.toBe(true);
            expect(loaderOf(allowed).requests).toHaveLength(1);
            expect(loaderOf(refused).configLoads).toBe(0);
        });

        it('a protected plugin in packages/platforms replaces the built-in platform of the same name before its key is fetched too', async () => {
            signIn(undefined);
            const own = plainPlugin(builtin, 'openpaas', 'openpaas', 'built-in');
            await manager.init();
            expect(internals.platformRegisterInfoPool.get('openpaas')!.path).toBe(own);

            // 之后才装上的加密包：没领到密钥也不拿自带的那个顶替
            const replacement = protectedPlugin(extra, 'sudv2', 'openpaas');
            await internals.scanPlatforms();
            expect(internals.platformRegisterInfoPool.has('openpaas')).toBe(false);
            await expect(manager.ensurePlatform('openpaas')).rejects.toThrow('needs a sign-in');
            expect(manager.checkPlatform('openpaas')).toBe(false);

            signIn(TOKEN);
            await expect(manager.ensurePlatform('openpaas')).resolves.toBe(true);
            expect(internals.platformRegisterInfoPool.get('openpaas')!.path).toBe(replacement);
        });

        it('every later build of a registered platform is authorized again, and is refused once the service refuses the same sign-in', async () => {
            signIn(TOKEN);
            const directory = protectedPlugin(extra, 'sudv2', 'openpaas');
            await manager.init();
            // 第一次构建：领到密钥，任务跑着的时候它里面再用到这个平台不再领
            await manager.ensurePlatform('openpaas');
            const task = await manager.usePlatformKey('openpaas');
            await task!.run(() => manager.ensurePlatform('openpaas'));
            await manager.ensurePlatform('openpaas');
            expect(loaderOf(directory).requests).toHaveLength(1);
            task!.release();
            task!.release();

            // 第二次构建：登录没变，照样再领一次
            await manager.ensurePlatform('openpaas');
            expect(loaderOf(directory).requests).toHaveLength(2);

            // 第三次构建：服务端对同一个令牌改了决定，构建失败，之后开始跑的任务自己去领也拿不到密钥
            service.mockReturnValue('Key request failed (HTTP 403)');
            await expect(manager.ensurePlatform('openpaas')).rejects.toMatchObject({ failure: 'not-allowed' });
            expect(loaderOf(directory).requests).toHaveLength(3);
            expect(loaderOf(directory).open).toBe(false);
            await expect(manager.usePlatformKey('openpaas')).rejects.toMatchObject({ failure: 'not-allowed' });
            expect(loaderOf(directory).requests).toHaveLength(4);

            // 服务端重新放行后恢复，不用重启
            service.mockReturnValue(undefined);
            await expect(manager.ensurePlatform('openpaas')).resolves.toBe(true);
            (await manager.usePlatformKey('openpaas'))!.release();
        });

        it('a registered platform is asked for again after another sign-in, and refused without one', async () => {
            signIn(TOKEN);
            const directory = protectedPlugin(extra, 'sudv2', 'openpaas');
            await manager.init();
            await manager.ensurePlatform('openpaas');

            // 换了登录身份：重新领，服务端这次不放行，构建失败
            signIn(OTHER_TOKEN);
            service.mockReturnValue('Key request failed (HTTP 403)');
            await expect(manager.ensurePlatform('openpaas')).rejects.toThrow('HTTP 403');
            expect(loaderOf(directory).requests.map((request) => request.accessToken)).toEqual([TOKEN, OTHER_TOKEN]);
            expect(loaderOf(directory).open).toBe(false);

            // 登录没了：不访问服务端，构建失败
            signIn(undefined);
            await expect(manager.ensurePlatform('openpaas')).rejects.toThrow('needs a sign-in');
            expect(loaderOf(directory).requests).toHaveLength(2);

            // 重新登录后恢复
            signIn(TOKEN);
            service.mockReturnValue(undefined);
            await expect(manager.ensurePlatform('openpaas')).resolves.toBe(true);
            expect(loaderOf(directory).open).toBe(true);
        });

        it('a platform package without a key is loaded as before and never looks at the sign-in', async () => {
            const read = jest.spyOn(oauth, 'readSession');
            plainPlugin(extra, 'my-web', 'web-mobile', 'plain');
            await manager.init();
            await expect(manager.ensurePlatform('web-mobile')).resolves.toBe(true);
            await expect(manager.ensurePlatform('web-mobile')).resolves.toBe(true);
            // 不需要密钥的平台，任务开始跑时也没有要拿住的东西
            await expect(manager.usePlatformKey('web-mobile')).resolves.toBeUndefined();
            await expect(manager.usePlatformKey('no-such-platform')).resolves.toBeUndefined();
            expect(read).not.toHaveBeenCalled();
            expect(service).not.toHaveBeenCalled();
        });

        it('rejects a single-target loader without a remote key before loading it, leaving Web usable', async () => {
            jest.spyOn(console, 'error').mockImplementation(() => undefined);
            plainPlugin(builtin, 'web-mobile', 'web-mobile', 'built-in');
            const directory = plainPlugin(extra, 'legacy', 'legacy', 'legacy');
            mkdirSync(join(directory, 'loader'));
            writeFileSync(join(directory, 'loader', 'loader.cjs'), 'module.exports = {};');
            writeFileSync(join(directory, 'config.js'), 'throw new Error("legacy configuration ran");');
            await manager.init();
            await expect(manager.ensurePlatform('web-mobile')).resolves.toBe(true);
            await expect(manager.ensurePlatform('legacy')).rejects.toMatchObject({
                failure: 'unsupported', message: expect.stringContaining('remote-key package'),
            });
            expect(mockGetSession).not.toHaveBeenCalled();
            expect(service).not.toHaveBeenCalled();
        });

        it('a package that names its key incompletely is reported and not loaded', async () => {
            const errors = jest.spyOn(console, 'error').mockImplementation(() => undefined);
            signIn(TOKEN);
            const directory = protectedPlugin(extra, 'sudv2', 'openpaas', { releaseId: 'r1' });
            await manager.init();
            expect(errors.mock.calls.flat().some((value) => value instanceof PlatformKeyError && /names its key incompletely/.test(value.message))).toBe(true);
            // 用到这个平台时报的是这个包的问题，不是“没有这个平台”
            const failed = await manager.ensurePlatform('openpaas').catch((error: unknown) => error);
            expect(failed).toBeInstanceOf(PlatformKeyError);
            expect(failed).toMatchObject({ failure: 'unsupported', platform: 'openpaas' });
            expect(loaderOf(directory).configLoads).toBe(0);
            expect(service).not.toHaveBeenCalled();
        });

        it('a package that names its key incompletely is not replaced by the built-in platform of the same name', async () => {
            jest.spyOn(console, 'error').mockImplementation(() => undefined);
            signIn(TOKEN);
            plainPlugin(builtin, 'openpaas', 'openpaas', 'built-in');
            protectedPlugin(extra, 'sudv2', 'openpaas', { releaseId: 'r1' });
            await manager.init();
            await expect(manager.ensurePlatform('openpaas')).rejects.toMatchObject({ failure: 'unsupported' });
            expect(manager.checkPlatform('openpaas')).toBe(false);
        });
    });
});
