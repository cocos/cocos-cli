/**
 * 用服务端密钥加密发布的平台包：配置和钩子要先拿登录身份领到密钥才能加载。
 * 领密钥就是构建鉴权：领不到，平台不加载，构建以领不到的原因失败；这里不替用户登录。
 */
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

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import * as oauth from '../../auth/oauth';
import { PluginManager } from '../manager/plugin';
import {
    closePlatformKeys, isPlatformKeyOpen, openPlatformKey, PlatformKeyError, readPlatformKeyIdentity,
    type PlatformKeyIdentity,
} from '../manager/platform-key';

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
    const protectedPlugin = (directory: string, name: string, platform: string, identity: unknown = { ...IDENTITY, platformCode: platform }) => {
        const target = join(directory, name);
        mkdirSync(join(target, 'loader'), { recursive: true });
        writeFileSync(join(target, 'package.json'), JSON.stringify({
            name,
            contributes: { builder: { register: true, platform, config: './loader/config.cjs', hooks: './loader/hooks.cjs' } },
            cocosPlatformKey: identity,
        }));
        writeFileSync(join(target, 'loader', 'loader.cjs'), `
            const root = require('node:path').resolve(__dirname, '..');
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

    const loaderOf = (directory: string): LoaderState => shared.__loaders?.[directory] ?? { requests: [], open: false, closed: 0, configLoads: 0 };

    beforeEach(() => {
        root = realpathSync(mkdtempSync(join(tmpdir(), 'platform-key-')));
        builtin = join(root, 'builtin');
        extra = join(root, 'packages', 'platforms');
        mkdirSync(builtin, { recursive: true });
        sessionFile = join(root, 'home', 'auth.json');
        delete process.env.COCOS_OAUTH_CLIENT_ID;
        delete process.env.OPENPAAS_ACCESS_TOKEN;
        shared.__loaders = {};
        service = jest.fn<ReturnType<KeyService>, Parameters<KeyService>>(() => undefined);
        shared.__keyService = service;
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
        const failure = async (action: () => Promise<void> = open): Promise<PlatformKeyError> => {
            const error = await action().then(() => undefined, (caught: unknown) => caught);
            expect(error).toBeInstanceOf(PlatformKeyError);
            return error as PlatformKeyError;
        };

        beforeEach(() => {
            directory = protectedPlugin(extra, 'sudv2', 'openpaas');
        });

        it('hands the access token of the sign-in and the environment of the package to the loader, once', async () => {
            signIn(TOKEN);
            await open();
            expect(loaderOf(directory).requests).toEqual([{ accessToken: TOKEN, environment: 'dev' }]);
            expect(isPlatformKeyOpen(directory)).toBe(true);
            // 同一个登录身份不再领第二次：加载器每次初始化都会先丢掉手里的密钥
            await open();
            await Promise.all([open(), open()]);
            expect(loaderOf(directory).requests).toHaveLength(1);
            expect(loaderOf(directory).closed).toBe(0);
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
            oauth.writeSession(sessionFile, { access_token: TOKEN, expire_at: Date.now() - 1 });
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

        describe('as another client than cocos-cli, a platform that runs the CLI for its users', () => {
            beforeEach(() => {
                process.env.COCOS_OAUTH_CLIENT_ID = 'trae-connector';
            });

            it('asks with the token the platform provides in OPENPAAS_ACCESS_TOKEN, and does not look at a sign-in on the machine', async () => {
                signIn(OTHER_TOKEN, 'trae-connector');
                process.env.OPENPAAS_ACCESS_TOKEN = ` ${TOKEN} `;
                await open();
                expect(loaderOf(directory).requests).toEqual([{ accessToken: TOKEN, environment: 'dev' }]);
                // 没有本机登录也一样
                signIn(undefined);
                await open();
                expect(loaderOf(directory).requests).toHaveLength(1);
            });

            it('fails without asking the service when the variable is not set, also with a sign-in of that client on the machine', async () => {
                const startLogin = jest.spyOn(oauth, 'startLogin');
                signIn(TOKEN, 'trae-connector');
                const error = await failure();
                expect(error.failure).toBe('token-required');
                expect(error.message).toBe('Building openpaas as client trae-connector needs the access token its platform provides in OPENPAAS_ACCESS_TOKEN, and the variable is not set.');
                expect(service).not.toHaveBeenCalled();
                expect(startLogin).not.toHaveBeenCalled();
            });

            it('a refused token is the platform\'s to renew: the error names the variable and not cocos auth', async () => {
                process.env.OPENPAAS_ACCESS_TOKEN = TOKEN;
                service.mockReturnValue('Key request failed (HTTP 401)');
                const refused = await failure();
                expect(refused.failure).toBe('sign-in-rejected');
                expect(refused.message).toBe('The access token in OPENPAAS_ACCESS_TOKEN is not accepted for building openpaas (HTTP 401): it has expired, or it does not come from the dev service this package belongs to. Provide a current one in OPENPAAS_ACCESS_TOKEN, then build again.');
                service.mockReturnValue('Key request failed (HTTP 403)');
                expect((await failure()).message).toMatch(/not allowed for this access token in OPENPAAS_ACCESS_TOKEN \(HTTP 403\).*partner of client trae-connector/);
            });

            it('asks again when the platform provides another token, and refuses when it provides none or the client changes', async () => {
                process.env.OPENPAAS_ACCESS_TOKEN = TOKEN;
                await open();
                process.env.OPENPAAS_ACCESS_TOKEN = OTHER_TOKEN;
                await open();
                expect(loaderOf(directory).requests.map((request) => request.accessToken)).toEqual([TOKEN, OTHER_TOKEN]);
                // 换回默认的 client：环境变量里的令牌不算数，这次用不了
                delete process.env.COCOS_OAUTH_CLIENT_ID;
                expect((await failure()).failure).toBe('sign-in-required');
                process.env.COCOS_OAUTH_CLIENT_ID = 'trae-connector';
                delete process.env.OPENPAAS_ACCESS_TOKEN;
                expect((await failure()).failure).toBe('token-required');
                expect(loaderOf(directory).requests).toHaveLength(2);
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
            // 构建进行中登录过期或没了：新的使用被拒绝，正在跑的构建之后还要加载钩子，密钥不能从它手里收走
            oauth.writeSession(sessionFile, { access_token: TOKEN, expire_at: Date.now() - 1 });
            expect((await failure()).failure).toBe('sign-in-required');
            signIn(undefined);
            expect((await failure()).failure).toBe('sign-in-required');
            expect(loaderOf(directory).open).toBe(true);
            expect(loaderOf(directory).closed).toBe(0);
            // 之后的每一次使用照样被拒绝；重新登录后不用再领
            expect((await failure()).failure).toBe('sign-in-required');
            signIn(TOKEN);
            await open();
            expect(loaderOf(directory).requests).toHaveLength(1);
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
            expect(readPlatformKeyIdentity({ cocosPlatformKey: { ...IDENTITY, extra: 1 } }, 'openpaas')).toEqual(IDENTITY);
            for (const broken of [null, 'dev', {}, { ...IDENTITY, releaseId: '' }, { ...IDENTITY, environment: undefined }]) {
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
            // 之后的构建不再领
            await expect(manager.ensurePlatform('openpaas')).resolves.toBe(true);
            expect(loaderOf(directory).requests).toHaveLength(1);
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

        it('a registered platform is checked against the sign-in again on later builds, without a request while it is unchanged', async () => {
            signIn(TOKEN);
            const directory = protectedPlugin(extra, 'sudv2', 'openpaas');
            await manager.init();
            await manager.ensurePlatform('openpaas');
            await manager.ensurePlatform('openpaas');
            expect(loaderOf(directory).requests).toHaveLength(1);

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
            expect(read).not.toHaveBeenCalled();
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
