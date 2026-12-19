import type { BuildRegistration } from '../registration';
import EventEmitter from 'events';
import { createHash } from 'node:crypto';
import { basename, isAbsolute, join, relative, resolve, sep } from 'path';
import { checkBuildCommonOptionsByKey, checkBundleCompressionSetting } from '../share/common-options-validator';
import { PLATFORMS } from '../share/platforms-options';
import { validator, validatorManager } from '../share/validator-manager';
import { checkConfigDefault, cloneConfigValue, defaultMerge, defaultsDeep, getOptionsDefault, resolveToRaw } from '../share/utils';
import { Platform, IDisplayOptions, IBuildTaskOption, IConsoleType, TextureCompressRenderConfig, TextureCompressFullRenderConfig } from '../@types';
import { IInternalBuildPluginConfig, IPlatformBuildPluginConfig, PlatformBundleConfig, BundleQueryConfig, IBuildStageItem, BuildCheckResult, BuildTemplateConfig, IConfigGroupsInfo, IPlatformConfig, ITextureCompressConfig, IBuildHooksInfo, IBuildCommandOption, MakeRequired, IBuilderConfigItem, IPlatformRegisterInfo, IPluginRegisterInfo, IPackageRegisterInfo, IBuilderRegisterInfo, PlatformBuildSchema, PlatformConfigItem } from '../@types/protected';
import Utils from '../../base/utils';
import i18n from '../../base/i18n';
import lodash from 'lodash';
import { configGroups, textureFormatConfigs, formatsInfo, defaultSupport } from '../share/texture-compress';
import { BundlecompressionTypeMap, BundlePlatformTypes } from '../share/bundle-utils';
import { newConsole } from '../../base/console';
import builderConfig from '../share/builder-config';
import { createBuilderPlatformMetadataNodes, createBuilderRenderSchema } from '../share/metadata';
import { configurationRegistry } from '../../configuration';
import type { ICocosConfigurationPropertySchema } from '../../configuration/script/metadata';
import { GlobalPaths } from '../../../global';
import { ensurePlatformComponents, isPlatformInstalled, isPlatformPluginInstalled } from '../../../entry/components';
import { existsSync, readdirSync, realpathSync, statSync } from 'fs';
import utils from '../../base/utils';
import { copy, outputJSON, readJSON, readJSONSync } from 'fs-extra';
import { resolveBuiltinExtensionsRoot } from '../../extension-roots';

export interface InternalPackageInfo {
    name: string; // 插件名
    path: string; // 插件路径
    buildPath: string; // 注册到构建的入口
    doc?: string; // 插件注册到构建面板上，显示的文档入口
    displayName?: string; // 插件的显示名称
    version: string; // 版本号
}

type ICustomAssetHandlerType = 'compressTextures';
type IAssetHandlers = Record<ICustomAssetHandlerType, Record<string, (...args: unknown[]) => unknown>>;
// 对外支持的对外公开的资源处理方法汇总
const CustomAssetHandlerTypes: ICustomAssetHandlerType[] = ['compressTextures'];
const SUPPORT_PLATFORM_PARENT_OPTION_MAPPINGS = [{
    childKey: 'appid',
    parentKeys: ['appid'],
}, {
    childKey: 'versionName',
    parentKeys: ['versionName'],
}, {
    childKey: 'uploadEnv',
    parentKeys: ['uploadEnv'],
}, {
    childKey: 'accessToken',
    parentKeys: ['accessToken'],
}, {
    childKey: 'codeVersion',
    parentKeys: ['codeVersion'],
}];

type DisplayValueField = 'displayName' | 'label' | 'description';
type I18nDisplayRecord = Record<string, any>;

function translateDisplayValue(value?: string): string | undefined {
    if (typeof value !== 'string') {
        return value;
    }
    return i18n.transI18nName(value) || value;
}

function materializeDisplayI18nKey(target: I18nDisplayRecord | undefined, key: DisplayValueField) {
    if (!target) {
        return;
    }
    const keyField = `${key}I18nKey`;
    const rawValue = typeof target[keyField] === 'string' ? target[keyField] : target[key];
    if (typeof rawValue !== 'string') {
        return;
    }
    if (rawValue.startsWith('i18n:')) {
        target[keyField] = rawValue;
    }
    target[key] = translateDisplayValue(rawValue);
}

/**
 * 放平台的目录。后面的优先：packages/platforms 里和自带平台同名的插件替换自带的那个。
 * builtin：CLI 自带的平台；按组件下载的 CLI 里，这个目录下的平台是组件装出来的。
 */
const pluginRoots = [
    { root: join(__dirname, '../platforms'), builtin: true },
    { root: join(GlobalPaths.workspace, 'packages/platforms'), builtin: false },
];

interface ExtensionBuilderHook {
    extensionName: string;
    path: string;
    root: string;
}

interface ExtensionManifest {
    name?: unknown;
    contributions?: {
        builder?: unknown;
    };
}

function isPathInsideRoot(root: string, target: string): boolean {
    const relativeTarget = relative(root, target);
    return relativeTarget !== ''
        && relativeTarget !== '..'
        && !relativeTarget.startsWith(`..${sep}`)
        && !isAbsolute(relativeTarget);
}

function scanExtensionBuilderHooks(root: string): ExtensionBuilderHook[] {
    if (!existsSync(root)) {
        return [];
    }

    let entries: import('fs').Dirent[];
    try {
        entries = readdirSync(root, { withFileTypes: true })
            .filter((entry) => entry.isDirectory())
            .sort((a, b) => a.name.localeCompare(b.name));
    } catch (error) {
        console.warn(`[Build] Failed to scan builtin extension root ${root}: ${String(error)}`);
        return [];
    }

    const result: ExtensionBuilderHook[] = [];
    for (const entry of entries) {
        const extensionDir = resolve(root, entry.name);
        const manifestPath = join(extensionDir, 'package.json');
        if (!existsSync(manifestPath)) {
            continue;
        }

        let manifest: ExtensionManifest;
        try {
            manifest = readJSONSync(manifestPath) as ExtensionManifest;
        } catch (error) {
            console.warn(`[Build] Skip builtin extension manifest for ${extensionDir}: ${String(error)}`);
            continue;
        }

        const declaredBuilder = manifest?.contributions?.builder;
        if (declaredBuilder === undefined) {
            continue;
        }
        if (typeof declaredBuilder !== 'string' || !declaredBuilder.trim()) {
            console.warn(`[Build] Skip builtin extension with invalid contributions.builder: extension=${String(manifest?.name)}, root=${root}, directory=${extensionDir}, declaration=${JSON.stringify(declaredBuilder)}`);
            continue;
        }

        const extensionName = typeof manifest.name === 'string' ? manifest.name.trim() : '';
        if (!extensionName) {
            console.warn(`[Build] Skip builtin extension with invalid manifest.name: root=${root}, directory=${extensionDir}`);
            continue;
        }

        const declaredEntry = resolve(extensionDir, declaredBuilder);
        let extensionRoot: string;
        let entryPath: string;
        try {
            extensionRoot = realpathSync(extensionDir);
            entryPath = realpathSync(declaredEntry);
        } catch (error) {
            console.warn(`[Build] Skip builtin extension builder entry: extension=${extensionName}, root=${root}, directory=${extensionDir}, declaration=${declaredBuilder}, reason=${String(error)}`);
            continue;
        }

        const relativeEntry = relative(extensionRoot, entryPath);
        if (!isPathInsideRoot(extensionRoot, entryPath)) {
            console.warn(`[Build] Reject builtin extension builder entry outside extension root: extension=${extensionName}, root=${root}, directory=${extensionDir}, declaration=${declaredBuilder}, resolved=${declaredEntry}, relative=${relativeEntry}`);
            continue;
        }
        try {
            if (!statSync(entryPath).isFile()) {
                console.warn(`[Build] Reject builtin extension builder entry that is not a regular file: extension=${extensionName}, root=${root}, directory=${extensionDir}, declaration=${declaredBuilder}, resolved=${declaredEntry}`);
                continue;
            }
        } catch (error) {
            console.warn(`[Build] Skip builtin extension builder entry: extension=${extensionName}, root=${root}, directory=${extensionDir}, declaration=${declaredBuilder}, reason=${String(error)}`);
            continue;
        }

        if (result.some((item) => item.extensionName === extensionName)) {
            console.warn(`[Build] Skip duplicate builtin extension builder hook: extension=${extensionName}, root=${root}, directory=${extensionDir}, declaration=${declaredBuilder}`);
            continue;
        }
        result.push({
            extensionName,
            path: declaredEntry,
            root,
        });
    }
    return result;
}

interface PlatformLoaderSession {
    root: string;
    tokenDigest: string;
    ready: Promise<void>;
    close(): void;
}

const platformLoaderSessions = new Map<string, PlatformLoaderSession>();

function tokenDigest(token = process.env.COCOS_PLATFORM_ACCESS_TOKEN?.trim()) {
    return token ? createHash('sha256').update(token).digest('hex') : '';
}

function currentPlatformSession(root: string) {
    const session = platformLoaderSessions.get(root);
    if (!session) return;
    if (session.tokenDigest === tokenDigest()) return session;
    platformLoaderSessions.delete(root);
    session.close();
}

async function initializePlatformLoader(root: string, platform: string, key: { environment?: string; platformCode?: string }) {
    const environment = key.environment;
    if (key.platformCode !== platform || !environment || !['dev', 'fat', 'prod'].includes(environment)) {
        throw new Error(`Invalid server-managed key identity for platform ${platform}`);
    }
    let session = currentPlatformSession(root);
    if (!session) {
        const accessToken = process.env.COCOS_PLATFORM_ACCESS_TOKEN?.trim();
        if (!accessToken) throw new Error(`Set COCOS_PLATFORM_ACCESS_TOKEN before loading protected platform ${platform}`);
        const loader: {
            initialize(options: { environment: string; accessToken: string }): Promise<void>;
            close(): void;
        } = require(join(root, 'loader', 'loader.cjs'));
        const initialize = async () => loader.initialize({ environment, accessToken });
        session = {
            root, tokenDigest: tokenDigest(accessToken), close: () => loader.close(),
            ready: initialize(),
        };
        platformLoaderSessions.set(root, session);
    }
    try {
        await session.ready;
    } catch {
        // A late rejection from an earlier login must not discard the new session.
        if (platformLoaderSessions.get(root) === session) {
            platformLoaderSessions.delete(root);
            session.close();
        }
        throw new Error(`Could not initialize the server-managed key loader for platform ${platform}`);
    }
    if (currentPlatformSession(root) !== session) throw new Error(`Platform session changed while loading ${platform}`);
    return session;
}

type DiscoveredPlatform = IPlatformRegisterInfo & { session?: PlatformLoaderSession };
type AssetProcessors = Record<string, (...args: unknown[]) => unknown>;
type PlatformExtension = { info: IPluginRegisterInfo; processors: AssetProcessors };

/**
 * 读一个平台目录声明的平台。usable 说这个目录现在能不能用（按组件下载的 CLI 里，解压到一半的目录不能用）：
 * 不能用就不加载它的配置。Node 会把加载过的模块记住，解压到一半时加载到的空配置，等同一个进程把组件装完了也还是那份空的。
 */
async function getRegisterInfo(root: string, dirName: string, usable: (directory: string, platform: string) => boolean): Promise<DiscoveredPlatform | null> {
    const packageJSONPath = join(root, 'package.json');
    if (existsSync(packageJSONPath)) {
        const packageJSON = require(packageJSONPath);
        const builder: IPackageRegisterInfo = packageJSON.contributes.builder;
        if (!builder.register || !usable(dirName, builder.platform)) {
            return null;
        }
        const session = packageJSON.cocosPlatformKey
            ? await initializePlatformLoader(root, builder.platform, packageJSON.cocosPlatformKey) : undefined;
        return {
            session,
            platform: builder.platform,
            hooks: builder.hooks ? join(root, builder.hooks) : undefined,
            config: require(join(root, builder.config)).default,
            path: root,
            conifgPath: join(root, builder.config),
            type: 'register',
        };
    }

    if (utils.Path.contains(GlobalPaths.workspace, root)) {
        if (PLATFORMS.includes(dirName)) {
            if (!usable(dirName, basename(root))) {
                return null;
            }
            return {
                platform: basename(root),
                path: root,
                config: require(join(root, 'config')).default,
                hooks: join(root, 'hooks'),
                conifgPath: join(root, 'config'),
                type: 'register',
            };
        }
        return null;
    }

    throw new Error(`Can not find package.json in root: ${root}`);
}

async function scanPluginRoot(root: string, usable: (directory: string, platform: string) => boolean): Promise<DiscoveredPlatform[]>{
    const dirNames = readdirSync(root);
    const res: DiscoveredPlatform[] = [];
    for (const dirName of dirNames) {
        try {
            const registerInfo = await getRegisterInfo(join(root, dirName), dirName, usable);
            // eslint-disable-next-line @typescript-eslint/no-unused-expressions
            registerInfo && res.push(registerInfo);
        } catch (error) {
            console.error(error);
            console.error(`Register platform package failed in root: ${root}`);
        }
    }
    return res;
}

export class PluginManager extends EventEmitter {
    // 平台选项信息
    public bundleConfigs: Record<string, PlatformBundleConfig> = {};
    public commonOptionConfig: Record<string, Record<string, IBuilderConfigItem  & { verifyKey: string }>> = {};
    public pkgOptionConfigs: Record<string, Record<string, IDisplayOptions>> = {};
    public platformConfig: Record<string, IPlatformConfig> = {};
    public buildTemplateConfigMap: Record<string, BuildTemplateConfig> = {};
    public configMap: Record<string, Record<string, IInternalBuildPluginConfig>>; // 存储注入进来的 config
    // 存储注册进来的，带有 hooks 的插件路径，[pkgName][platform]: hooks
    private builderPathsMap: Record<string, Record<string, string>> = {};
    // 仅记录精确的 builtin extension hook slot，避免把同名平台 hook 误判为 extension hook。
    private extensionBuilderHookSlots: Record<string, Set<string>> = {};
    private extensionBuilderHooks: ExtensionBuilderHook[] = [];
    private customBuildStagesMap: {
        [pkgName: string]: {
            [platform: string]: IBuildStageItem[];
        };
    } = {};
    protected customBuildStages: Record<string, {
        [pkgName: string]: IBuildStageItem[];
    }>;

    // 存储注册进来的，带有 assetHandlers 配置的一些方法 [ICustomAssetHandlerType][pkgName]: Function
    private assetHandlers = {} as IAssetHandlers;
    private readonly platformAssetHandlers = new Map<string, IAssetHandlers>();
    // Priorities belong to a platform/plugin pair, just like hooks and configuration.
    private platformPkgPriorities: Record<string, Record<string, number>> = {};
    // Retain the protected map for legacy unscoped handlers and subclasses.
    protected readonly pkgPriorities: Record<string, number> = {};

    // 记录已注册的插件名称
    public packageRegisterInfo: Map<string, InternalPackageInfo> = new Map();

    private platformRegisterInfoPool: Map<string, IPlatformRegisterInfo> = new Map();
    private readonly platformSessions = new Map<string, PlatformLoaderSession>();
    private readonly expiredPlatforms = new Set<string>();
    // Host extensions outlive a login. Keep only their own contributions, never the
    // protected platform's exports or the merged configuration.
    private readonly platformExtensions = new Map<string, PlatformExtension[]>();
    private sessionGeneration = 0;
    /** 平台由宿主自己注册（init({ discovery: 'external' })）：不扫本机的平台目录，也不为没注册的平台下载组件 */
    private externalDiscovery = false;
    /** 扫到过的平台目录。目录里的翻译和配置里的显示名每个目录只处理一次 */
    private readonly scannedPlatformPaths = new Set<string>();
    /** 正在备的平台。同一个平台同时来的几个请求等同一次，不各自去注册 */
    private readonly ensuringPlatforms = new Map<string, { digest: string; promise: Promise<boolean> }>();

    public useExternalDiscovery(): void {
        this.externalDiscovery = true;
    }

    protected platformRoots(): ReadonlyArray<{ root: string; builtin: boolean }> {
        return pluginRoots;
    }

    constructor() {
        super();
        const compsMap: any = {};
        this.pkgOptionConfigs = compsMap;
        this.configMap = JSON.parse(JSON.stringify(compsMap));
        this.customBuildStages = JSON.parse(JSON.stringify(compsMap));
        CustomAssetHandlerTypes.forEach((handlerName) => {
            this.assetHandlers[handlerName] = {};
        });
    }

    private readonly registrationOwners = new Map<string, string>();
    private registrationQueue: Promise<void> = Promise.resolve();

    /** Serialize registrations so concurrent callers cannot claim the same slot. */
    public registerContribution(input: BuildRegistration): Promise<void> {
        this.discardExpiredPlatforms();
        const prepared = lodash.cloneDeep(input);
        const generation = this.sessionGeneration;
        const operation = this.registrationQueue.then(() => this.applyRegistration(prepared, generation));
        this.registrationQueue = operation.catch(() => undefined);
        return operation;
    }

    private async applyRegistration(input: BuildRegistration, generation: number): Promise<void> {
        this.assertSessionGeneration(generation);
        if (input.kind !== 'platform' && input.kind !== 'plugin') { throw new Error('Unsupported build registration kind.'); }
        const { platform, extensionId, root } = input;
        if (!platform || !extensionId || !root || ['__proto__', 'prototype', 'constructor'].includes(platform)
            || ['__proto__', 'prototype', 'constructor'].includes(extensionId)) {
            throw new Error('Build registration requires a platform, extensionId and root.');
        }
        const pkgName = input.kind === 'platform' ? platform : extensionId;
        const slot = JSON.stringify([platform, pkgName]);
        if (this.registrationOwners.has(slot) || this.configMap[platform]?.[pkgName]) {
            throw new Error(`Build registration conflict: platform=${platform} slot=${pkgName} providers=${this.registrationOwners.get(slot) || platform},${extensionId}`);
        }
        if (input.kind === 'plugin' && !this.platformConfig[platform]) {
            throw new Error(`Build platform is not registered: ${platform}`);
        }
        if (input.kind === 'platform' && this.platformConfig[platform]) {
            throw new Error(`Build platform is already registered: ${platform}`);
        }
        if (input.kind === 'platform' && (!input.config?.platformType || !input.config.displayName)) {
            throw new Error(`Build platform requires platformType and displayName: ${platform}`);
        }
        const config = input.config || {};
        if (input.kind === 'platform' && input.config.textureCompressConfig !== undefined) {
            const texture = input.config.textureCompressConfig;
            const validFormats = (formats: unknown): boolean => Array.isArray(formats) && formats.every(format => typeof format === 'string' && format.length > 0);
            if (!texture || !Object.hasOwn(configGroups, texture.platformType)
                || !validFormats(texture.support?.rgb) || !validFormats(texture.support?.rgba)) {
                throw new Error(`Invalid build platform config: platform=${platform} provider=${extensionId} root=${root} field=textureCompressConfig; expected a known platformType and support.rgb/support.rgba string arrays.`);
            }
        }
        const processors: AssetProcessors = {};
        if (input.assetHandlers) {
            const module = Utils.File.requireFile(input.assetHandlers);
            for (const name of CustomAssetHandlerTypes) {
                if (module[name] !== undefined && typeof module[name] !== 'function') {
                    throw new Error(`Invalid asset handler ${extensionId}:${name}`);
                }
                if (module[name]) { processors[name] = module[name]; }
            }
            if (!Object.keys(processors).length) { throw new Error(`No supported asset handlers in ${input.assetHandlers}`); }
        }
        for (const [language, translations] of Object.entries(input.translations || {})) {
            i18n.registerLanguagePatch(language, pkgName, translations);
        }
        this.translateConfigDisplayFields(config);
        const info: IBuilderRegisterInfo = input.kind === 'platform'
            ? { type: 'register', platform, path: root, conifgPath: '', config: input.config, hooks: input.hooks }
            : { type: 'plugin', platform, path: root, pkgName, config, hooks: input.hooks };
        // Prepare on a private copy. Queries continue to see the last successful registration
        // while configuration defaults/metadata are being validated.
        const draft = new PluginManager();
        const fields = [
            'bundleConfigs', 'commonOptionConfig', 'pkgOptionConfigs', 'platformConfig',
            'buildTemplateConfigMap', 'configMap', 'builderPathsMap', 'customBuildStagesMap',
            'customBuildStages', 'platformPkgPriorities',
        ] as const;
        for (const field of fields) { Object.assign(draft, { [field]: lodash.cloneDeep(this[field]) }); }
        if (info.type === 'register') { draft.registerPlatform(info); }
        const defaults = draft.prepareInternalRegistration(info);
        const session = this.platformSessions.get(platform);
        const extensions = session && info.type === 'register'
            ? lodash.cloneDeep(this.platformExtensions.get(session.root) ?? []) : [];
        // Restore extensions in registration order in the same draft, so a failed
        // login or metadata update cannot expose a partially registered platform.
        for (const extension of extensions) {
            this.translateConfigDisplayFields(extension.info.config);
            lodash.merge(defaults, draft.prepareInternalRegistration(extension.info));
        }
        const nodes = createBuilderPlatformMetadataNodes(platform, {
            commonOptionConfigs: builderConfig.commonOptionConfigs as unknown as Record<string, ICocosConfigurationPropertySchema>,
            useCacheDefaults: {},
            commonOptionConfig: draft.commonOptionConfig as unknown as Record<string, Record<string, ICocosConfigurationPropertySchema>>,
            configMap: draft.configMap as unknown as Record<string, Record<string, {
                displayName?: string; options?: Record<string, ICocosConfigurationPropertySchema>;
            }>>,
            platformTitles: { [platform]: draft.platformConfig[platform]?.name || platform },
        });
        // The configuration registry publishes defaults and metadata together. No separate
        // setProject writes may survive a failed registration.
        await configurationRegistry.register('builder', { defaults, nodes });
        // Never restore a draft containing registrations discarded during the await.
        this.assertSessionGeneration(generation);
        for (const field of fields) { Object.assign(this, { [field]: draft[field] }); }
        if (info.type === 'register') {
            this.expiredPlatforms.delete(platform);
            this.platformRegisterInfoPool.set(platform, info);
            const texture = info.config.textureCompressConfig;
            if (texture) {
                const group = configGroups[texture.platformType];
                group.support.rgb = lodash.union(group.support.rgb, texture.support.rgb);
                group.support.rgba = lodash.union(group.support.rgba, texture.support.rgba);
            }
        }
        this.commitRegistration(info, extensionId, processors);
        for (const extension of extensions) {
            this.commitRegistration(extension.info, extension.info.pkgName!, extension.processors);
        }
        if (session && info.type === 'plugin') {
            const saved = this.platformExtensions.get(session.root) ?? [];
            saved.push({ info: lodash.cloneDeep(info), processors });
            this.platformExtensions.set(session.root, saved);
        }
    }

    private commitRegistration(info: IBuilderRegisterInfo, extensionId: string, processors: AssetProcessors) {
        const { platform, config } = info;
        const pkgName = info.pkgName || platform;
        for (const [ruleName, rule] of Object.entries(config.verifyRuleMap || {})) {
            validatorManager.addRule(ruleName, rule, platform + pkgName);
        }
        if (Object.keys(processors).length) {
            let handlers = this.platformAssetHandlers.get(platform);
            if (!handlers) { handlers = { compressTextures: {} }; this.platformAssetHandlers.set(platform, handlers); }
            for (const name of CustomAssetHandlerTypes) {
                if (processors[name]) { handlers[name][pkgName] = processors[name]; }
            }
        }
        this.registrationOwners.set(JSON.stringify([platform, pkgName]), extensionId);
    }

    private assertSessionGeneration(generation: number) {
        this.discardExpiredPlatforms();
        if (generation !== this.sessionGeneration) throw new Error('Platform session changed during registration');
    }

    private assertPlatformSession(platform: string) {
        this.discardExpiredPlatforms();
        if (this.expiredPlatforms.has(platform)) throw new Error(`Platform session expired for ${platform}. Register the platform again.`);
    }

    // Closing the loader drops its module cache. The builder also holds exports and
    // registration slots, which must be released before the next login can register.
    private discardExpiredPlatforms() {
        for (const [platform, session] of this.platformSessions) {
            if (currentPlatformSession(session.root) === session) continue;
            this.sessionGeneration++;
            this.platformSessions.delete(platform);
            this.expiredPlatforms.add(platform);
            this.platformRegisterInfoPool.delete(platform);
            this.scannedPlatformPaths.delete(session.root);
            for (const [label, template] of Object.entries(this.buildTemplateConfigMap)) {
                if (template.pkgName === platform) delete this.buildTemplateConfigMap[label];
            }
            for (const pkgName of Object.keys(this.configMap[platform] ?? {})) {
                this.registrationOwners.delete(JSON.stringify([platform, pkgName]));
                validatorManager.removeRules(platform + pkgName);
                if (this.customBuildStagesMap[pkgName]) delete this.customBuildStagesMap[pkgName][platform];
            }
            this.platformAssetHandlers.delete(platform);
            for (const map of [this.platformConfig, this.bundleConfigs, this.commonOptionConfig, this.pkgOptionConfigs,
                this.configMap, this.builderPathsMap, this.extensionBuilderHookSlots, this.customBuildStages, this.platformPkgPriorities]) {
                delete map[platform];
            }
        }
    }

    /**
     * 扫一遍本机的平台目录，把平台记下来。可以反复扫：组件装好之后要重扫才看得到新的平台。
     * 同名的平台，后面的目录替换前面的（和以前只扫一遍时一样）；已经注册的平台不动，不管是扫出来的还是宿主注册的。
     */
    private async scanPlatforms() {
        this.discardExpiredPlatforms();
        const found = new Map<string, DiscoveredPlatform>();
        for (const { root, builtin } of this.platformRoots()) {
            if (!existsSync(root)) {
                continue;
            }
            // 按组件下载的 CLI：组件装出来的平台目录在、组件却没有装完的记录，是上次解压到一半留下的，不能用。
            // 不记它，也不加载它的配置，用到这个平台时会当作没装，重新装一遍。
            // 自带平台都是组件装的；packages/platforms 里只有下载源提供的插件是，本机另外放的插件照常用。
            const usable = (directory: string, platform: string) => builtin ? isPlatformInstalled(platform) : isPlatformPluginInstalled(directory, platform);
            for (const info of await scanPluginRoot(root, usable)) {
                // 和只扫一遍时一样，扫到的每个目录都登记翻译，按目录的先后：替换自带平台的插件可以沿用自带的文案
                if (!this.scannedPlatformPaths.has(info.path)) {
                    this.scannedPlatformPaths.add(info.path);
                    this._registerI18n(info);
                    this.translateConfigDisplayFields(info.config);
                }
                found.set(info.platform, info);
            }
        }
        for (const [platform, info] of found) {
            if (info.session && currentPlatformSession(info.path) !== info.session) continue;
            if (this.platformConfig[platform] || this.platformRegisterInfoPool.get(platform)?.path === info.path) {
                continue;
            }
            if (info.session) {
                this.platformSessions.set(platform, info.session);
            } else {
                this.platformSessions.delete(platform);
            }
            this.platformRegisterInfoPool.set(platform, info);
        }
    }

    async init() {
        await this.scanPlatforms();
        const builtinExtensionsRoot = resolveBuiltinExtensionsRoot();
        this.extensionBuilderHooks = builtinExtensionsRoot ? this.scanBuiltinExtensionBuilderHooks(builtinExtensionsRoot) : [];
        this.translateConfigItemsDisplayFields(builderConfig.commonOptionConfigs);
    }

    public async registerAllPlatform() {
        for (const platform of this.platformRegisterInfoPool.keys()) {
            try {
                await this.register(platform);
            } catch (error) {
                console.error(error);
                console.error(`register platform ${platform} failed!`);
            }
        }
    }

    /**
     * 找到平台插件的注册信息。本机还没有时，按组件下载的 CLI 会先把这个平台的组件装上再重新扫一遍。
     * 即使这个进程没有新装任何东西也要重扫：等锁的时候，可能是别的进程把组件装好了。
     */
    private async resolvePlatformInfo(platform: string) {
        let info = this.platformRegisterInfoPool.get(platform);
        if (info || this.externalDiscovery) {
            return info;
        }
        await ensurePlatformComponents(platform);
        await this.scanPlatforms();
        info = this.platformRegisterInfoPool.get(platform);
        return info;
    }

    /**
     * 保证平台已经注册：没注册就先找（必要时下载平台的组件）再注册。
     * 本机找不到这个平台时返回 false，由调用方报“不支持的平台”。
     */
    public async ensurePlatform(platform: string): Promise<boolean> {
        if (this.checkPlatform(platform)) {
            return true;
        }
        if (!platform) return false;
        const digest = tokenDigest();
        const pending = this.ensuringPlatforms.get(platform);
        if (pending?.digest === digest) return pending.promise;

        // A different login must not wait for an earlier key request. Only the
        // current operation can register the platform or remove its pending entry.
        const isCurrent = (): boolean => this.ensuringPlatforms.get(platform)?.promise === promise;
        const promise: Promise<boolean> = (async () => {
            const info = await this.resolvePlatformInfo(platform);
            if (!info || !isCurrent() || digest !== tokenDigest()) return false;
            await this.register(platform);
            return isCurrent() && digest === tokenDigest() && this.checkPlatform(platform);
        })().finally(() => {
            if (isCurrent()) this.ensuringPlatforms.delete(platform);
        });
        this.ensuringPlatforms.set(platform, { digest, promise });
        return promise;
    }

    public async register(platform: string) {
        this.discardExpiredPlatforms();
        if (this.platformConfig[platform]) {
            console.debug(`platform ${platform} has register already!`);
            return;
        }
        const generation = this.sessionGeneration;
        const info = await this.resolvePlatformInfo(platform);
        this.assertSessionGeneration(generation);
        if (!info) {
            throw new Error(`Can not find platform register info for ${platform}`);
        }
        await this.registerContribution({
            kind: 'platform', platform, extensionId: info.pkgName || platform,
            root: info.path, config: info.config, hooks: info.hooks,
        });
        this.registerExtensionBuilderHooks(platform);
        console.log(`register platform ${platform} success!`);
    }

    private registerExtensionBuilderHooks(platform: string): void {
        if (!this.extensionBuilderHooks.length) {
            return;
        }
        const platformPaths = this.builderPathsMap[platform] || (this.builderPathsMap[platform] = {});
        const extensionSlots = this.extensionBuilderHookSlots[platform] || (this.extensionBuilderHookSlots[platform] = new Set<string>());
        for (const extensionHook of this.extensionBuilderHooks) {
            const { extensionName, path } = extensionHook;
            if (this.platformConfig[extensionName] || this.platformRegisterInfoPool.has(extensionName)) {
                console.warn(`[Build] Skip builtin extension builder hook with platform name conflict: extension=${extensionName}, platform=${platform}`);
                continue;
            }
            if (Object.prototype.hasOwnProperty.call(platformPaths, extensionName)) {
                console.warn(`[Build] Skip builtin extension builder hook because the platform hook slot is occupied: extension=${extensionName}, platform=${platform}`);
                continue;
            }
            platformPaths[extensionName] = path;
            extensionSlots.add(extensionName);
            (this.platformPkgPriorities[platform] ??= {})[extensionName] = 0;
        }
    }

    private scanBuiltinExtensionBuilderHooks(root: string): ExtensionBuilderHook[] {
        return scanExtensionBuilderHooks(root);
    }

    public checkPlatform(platform: string) {
        this.discardExpiredPlatforms();
        try {
            return !!platform && !!this.platformConfig[platform].platformType;
        } catch (error) {
            return false;
        }
    }

    private registerPlatform(registerInfo: IPlatformRegisterInfo) {
        const { platform, config } = registerInfo;
        if (this.platformConfig[platform]) {
            console.error(`platform ${platform} has register already!`);
            return;
        }
        this.configMap[platform] = {};
        this.platformConfig[platform] = {} as IPlatformConfig;
        if (config.assetBundleConfig) {
            this.bundleConfigs[platform] = Object.assign(this.bundleConfigs[platform] || {}, {
                platformType: config.assetBundleConfig.platformType,
                supportOptions: {
                    compressionType: config.assetBundleConfig.supportedCompressionTypes,
                },
            });
        }
        // 注册压缩纹理配置，需要在平台剔除之前
        if (typeof config.textureCompressConfig === 'object') {
            const configGroupsInfo: IConfigGroupsInfo = configGroups[config.textureCompressConfig.platformType];
            if (!configGroupsInfo) {
                console.error(`Invalid platformType ${config.textureCompressConfig.platformType}`);
            } else {
                if (configGroupsInfo.defaultSupport) {
                    config.textureCompressConfig.support.rgb = lodash.union(
                        config.textureCompressConfig.support.rgb,
                        configGroupsInfo.defaultSupport.rgb,
                    );
                    config.textureCompressConfig.support.rgba = lodash.union(
                        config.textureCompressConfig.support.rgba,
                        configGroupsInfo.defaultSupport.rgba,
                    );
                }
            }
            this.platformConfig[platform].texture = config.textureCompressConfig;
        }
        const configWithDisplayKeys = config as I18nDisplayRecord;
        this.platformConfig[platform].name = config.displayName;
        this.platformConfig[platform].nameI18nKey = configWithDisplayKeys.displayNameI18nKey;
        if (config.doc && !config.doc.startsWith('http')) {
            config.doc = Utils.Url.getDocUrl(config.doc);
        }
        this.platformConfig[platform].doc = config.doc;
        this.platformConfig[platform].pluginPath = registerInfo.path;
        this.platformConfig[platform].platformType = (config as IPlatformBuildPluginConfig).platformType;

        if (config.buildTemplateConfig && config.buildTemplateConfig.templates.length) {
            const label = config.displayName || platform;
            config.buildTemplateConfig.pkgName = platform;
            this.platformConfig[platform].createTemplateLabel = label;
            this.platformConfig[platform].createTemplateLabelI18nKey = configWithDisplayKeys.displayNameI18nKey;
            this.buildTemplateConfigMap[label] = config.buildTemplateConfig;
        }
        if (this.bundleConfigs[platform]) {
            this.platformConfig[platform].type = this.bundleConfigs[platform].platformType;
        }
    }

    private prepareInternalRegistration(registerInfo: IBuilderRegisterInfo): Record<string, unknown> {
        const { platform, config } = registerInfo;
        if (!this.platformConfig[platform] || !this.platformConfig[platform].name) {
            throw new Error(`platform ${platform} has been registered!`);
        }

        const pkgName = registerInfo.pkgName || platform;
        const platformDefaults: Record<string, unknown> = {};
        if (typeof config.options === 'object') {
            lodash.set(this.pkgOptionConfigs, [platform, pkgName], config.options);
            Object.keys(config.options).forEach((key) => {
                checkConfigDefault(config.options![key]);
            });
            platformDefaults.packages = { [pkgName]: getOptionsDefault(config.options) };
        }

        // 整理通用构建选项的校验规则
        if (config.commonOptions) {
            // 此机制依赖了插件的启动顺序来写入配置
            if (!this.commonOptionConfig[platform]) {
                // 使用默认通用配置和首个插件自定义的通用配置进行融合
                this.commonOptionConfig[platform] = Object.assign({}, lodash.defaultsDeep({}, config.commonOptions, JSON.parse(JSON.stringify(builderConfig.commonOptionConfigs))));
            } else {
                this.commonOptionConfig[platform] = defaultMerge({}, this.commonOptionConfig[platform], config.commonOptions || {});
            }
            const commonOptions = config.commonOptions;
            for (const key in commonOptions) {
                if (commonOptions[key].verifyRules) {
                    this.commonOptionConfig[platform][key] = Object.assign({}, this.commonOptionConfig[platform][key], {
                        verifyKey: platform + pkgName,
                    });
                }
            }
        }
        if (config.customBuildStages) {
            // 注册构建阶段性任务
            lodash.set(this.customBuildStages, [platform, pkgName], config.customBuildStages);
            lodash.set(this.customBuildStagesMap, [pkgName, platform], config.customBuildStages);
            platformDefaults.generateCompileConfig = this.shouldGenerateOptions(platform);
        }

        (this.platformPkgPriorities[platform] ??= {})[pkgName] = config.priority ?? 0;
        this.configMap[platform][pkgName] = config;
        // 注册 hooks 路径
        if (registerInfo.hooks) {
            config.hooks = registerInfo.hooks;
            lodash.set(this.builderPathsMap, [platform, pkgName], config.hooks);
        }
        // 注册构建模板菜单项
        return { platforms: { [platform]: platformDefaults } };
    }

    _registerI18n(registerInfo: IBuilderRegisterInfo) {
        const { platform, path } = registerInfo;
        const i18nPath = join(path, 'i18n');
        if (existsSync(i18nPath)) {
            try {
                const patchPath = registerInfo.pkgName || platform;
                readdirSync(i18nPath).forEach((file) => {
                    const filePath = join(i18nPath, file);
                    if (file.endsWith('.json')) {
                        const lang = basename(file, '.json');
                        i18n.registerLanguagePatch(lang, patchPath, readJSONSync(filePath));
                    } else if (file.endsWith('.js')) {
                        const lang = basename(file, '.js');
                        const resolved = require.resolve(filePath);
                        const data = require(resolved);
                        i18n.registerLanguagePatch(lang, patchPath, data);
                    }
                });
            } catch (error) {
                if (registerInfo.type === 'register') {
                    throw error;
                }
                console.error(error);
            }
        }
    }

    private translateConfigItemDisplayFields(config?: Partial<IBuilderConfigItem>) {
        if (!config || typeof config !== 'object') {
            return;
        }
        const item = config as I18nDisplayRecord;
        materializeDisplayI18nKey(item, 'label');
        materializeDisplayI18nKey(item, 'description');

        if (item.properties && typeof item.properties === 'object') {
            Object.values(item.properties).forEach((property) => {
                this.translateConfigItemDisplayFields(property as Partial<IBuilderConfigItem>);
            });
        }

        if (Array.isArray(item.items)) {
            item.items.forEach((child: unknown) => {
                if (child && typeof child === 'object') {
                    this.translateConfigItemDisplayFields(child as Partial<IBuilderConfigItem>);
                }
            });
        } else if (item.items && typeof item.items === 'object') {
            this.translateConfigItemDisplayFields(item.items as Partial<IBuilderConfigItem>);
        }
    }

    private translateConfigItemsDisplayFields(configs?: Record<string, Partial<IBuilderConfigItem>>) {
        if (!configs || typeof configs !== 'object') {
            return;
        }
        Object.values(configs).forEach((option) => {
            this.translateConfigItemDisplayFields(option);
        });
    }

    private translateConfigDisplayFields(config: IInternalBuildPluginConfig | IPlatformBuildPluginConfig) {
        const configWithDisplayKeys = config as I18nDisplayRecord;
        materializeDisplayI18nKey(configWithDisplayKeys, 'displayName');

        this.translateConfigItemsDisplayFields(config.options);
        this.translateConfigItemsDisplayFields(config.commonOptions);

        if (Array.isArray(config.customBuildStages)) {
            config.customBuildStages.forEach((stage) => {
                const stageWithDisplayKeys = stage as I18nDisplayRecord;
                materializeDisplayI18nKey(stageWithDisplayKeys, 'displayName');
                materializeDisplayI18nKey(stageWithDisplayKeys, 'description');
            });
        }

        const buildTemplateConfig = (config as IPlatformBuildPluginConfig).buildTemplateConfig as I18nDisplayRecord | undefined;
        if (buildTemplateConfig) {
            materializeDisplayI18nKey(buildTemplateConfig, 'displayName');
        }
    }

    public refreshDisplayI18nFields() {
        this.discardExpiredPlatforms();
        this.translateConfigItemsDisplayFields(builderConfig.commonOptionConfigs);

        for (const info of this.platformRegisterInfoPool.values()) {
            this.translateConfigDisplayFields(info.config);
        }

        for (const platformConfigs of Object.values(this.configMap)) {
            for (const config of Object.values(platformConfigs)) {
                this.translateConfigDisplayFields(config);
            }
        }

        for (const commonOptions of Object.values(this.commonOptionConfig)) {
            this.translateConfigItemsDisplayFields(commonOptions);
        }

        for (const platformStages of Object.values(this.customBuildStages)) {
            for (const stages of Object.values(platformStages)) {
                stages.forEach((stage) => {
                    const stageWithDisplayKeys = stage as I18nDisplayRecord;
                    materializeDisplayI18nKey(stageWithDisplayKeys, 'displayName');
                    materializeDisplayI18nKey(stageWithDisplayKeys, 'description');
                });
            }
        }

        for (const template of Object.values(this.buildTemplateConfigMap)) {
            materializeDisplayI18nKey(template as I18nDisplayRecord, 'displayName');
        }

        for (const [platform, registerInfo] of this.platformRegisterInfoPool.entries()) {
            const platformConfig = this.platformConfig[platform];
            if (!platformConfig) {
                continue;
            }
            const { config } = registerInfo;
            const configWithDisplayKeys = config as I18nDisplayRecord;
            platformConfig.name = config.displayName;
            platformConfig.nameI18nKey = configWithDisplayKeys.displayNameI18nKey;

            if (config.buildTemplateConfig && config.buildTemplateConfig.templates.length) {
                const label = config.displayName || platform;
                platformConfig.createTemplateLabel = label;
                platformConfig.createTemplateLabelI18nKey = configWithDisplayKeys.displayNameI18nKey;
                this.buildTemplateConfigMap[label] = config.buildTemplateConfig;
            }
        }
    }

    public getCommonOptionConfigs(platform: Platform): Record<string, IBuilderConfigItem> {
        this.discardExpiredPlatforms();
        return this.commonOptionConfig[platform];
    }

    public getCommonOptionConfigByKey(key: keyof IBuildTaskOption, options: IBuildTaskOption): IBuilderConfigItem | null {
        this.discardExpiredPlatforms();
        const config = this.commonOptionConfig[options.platform as Platform] && this.commonOptionConfig[options.platform as Platform][key] || {};
        if (builderConfig.commonOptionConfigs[key]) {
            const defaultConfig = JSON.parse(JSON.stringify(builderConfig.commonOptionConfigs[key]));
            lodash.defaultsDeep(config, defaultConfig);
        }
        if (!config || !config.verifyRules) {
            return null;
        }
        return config;
    }

    public getPackageOptionConfigByKey(key: string, pkgName: string, options: IBuildTaskOption): IBuilderConfigItem | null {
        this.discardExpiredPlatforms();
        if (!key || !pkgName) {
            return null;
        }
        const configs = this.pkgOptionConfigs[options.platform as Platform]?.[pkgName];
        if (!configs) {
            return null;
        }
        return lodash.get(configs, key);
    }

    public getOptionConfigByKey(key: keyof IBuildTaskOption, options: IBuildTaskOption): IBuilderConfigItem | null {
        if (!key) {
            return null;
        }
        const keyMatch = key && (key).match(/^options.packages.(([^.]*).*)$/);
        if (!keyMatch || !keyMatch[2]) {
            return this.getCommonOptionConfigByKey(key, options);
        }

        const [, path, pkgName] = keyMatch;
        return this.getPackageOptionConfigByKey(path, pkgName, options);
    }

    private hasFixedValue(result: BuildCheckResult): boolean {
        return Object.prototype.hasOwnProperty.call(result, 'fixedValue');
    }

    private getFixedValue<T>(result: BuildCheckResult, value: T): T {
        return this.hasFixedValue(result) ? result.fixedValue as T : value;
    }

    /**
     * 完整校验构建参数（校验平台插件相关的参数校验）
     * @param options
     */
    public async checkOptions(options: MakeRequired<IBuildCommandOption, 'platform' | 'mainBundleCompressionType'>): Promise<undefined | IBuildTaskOption> {
        this.assertPlatformSession(options.platform);
        // 对参数做数据验证
        let checkRes = true;
        if (this.bundleConfigs[options.platform as Platform]) {
            const supportedCompressionTypes = this.bundleConfigs[options.platform as Platform].supportOptions.compressionType;
            const compressionTypeResult = await checkBundleCompressionSetting(options.mainBundleCompressionType, supportedCompressionTypes);
            const fixedCompressionType = this.getFixedValue(compressionTypeResult, options.mainBundleCompressionType);
            const isValid = validator.checkWithInternalRule('valid', fixedCompressionType);
            if (isValid) {
                lodash.set(options, 'mainBundleCompressionType', fixedCompressionType);
            }
            // 有报错信息，也有修复值，只发报错不中断，使用新值
            if (!compressionTypeResult.valid && isValid) {
                console.warn(i18n.t('builder.warn.check_failed_with_new_value', {
                    key: 'mainBundleCompressionType',
                    value: options.mainBundleCompressionType,
                    error: compressionTypeResult.message || '',
                    newValue: JSON.stringify(fixedCompressionType),
                }));
            }
        } else {
            console.debug(`Can not find bundle config with platform ${options.platform}`);
        }
        if (options.packages) {
            // 处理 packages 相关的校验逻辑
            const result = await this.checkPluginOptions(options as IBuildTaskOption);
            if (!result) {
                return;
            }
        }
        // (校验处已经做了错误数据使用默认值的处理)检验数据通过后做一次数据融合
        const defaultOptions = await this.getOptionsByPlatform(options.platform);
        // lodash 的 defaultsDeep 会对数组也进行深度合并，不符合我们的使用预期，需要自己编写该函数
        const rightOptions = defaultsDeep(JSON.parse(JSON.stringify(options)), defaultOptions);
        // 传递了 buildStageGroup 的选项，不需要做默认值合并
        if ('buildStageGroup' in options) {
            rightOptions.buildStageGroup = options.buildStageGroup;
        }
        await this.completeSupportPlatformOptions(rightOptions);
        // 通用参数的构建校验, 需要使用默认值补全所有的 key
        for (const key of Object.keys(rightOptions)) {
            if (key === 'packages') {
                continue;
            }
            const res = await this.checkCommonOptionByKey(key as keyof IBuildTaskOption, rightOptions[key], rightOptions);
            const fixedValue = this.getFixedValue(res, rightOptions[key]);
            if (res && !res.valid && (res.level || 'error') === 'error') {
                const errMsg = res.message || '';
                if (!validator.checkWithInternalRule('valid', fixedValue)) {
                    checkRes = false;
                    console.error(i18n.t('builder.error.check_failed', {
                        key,
                        value: JSON.stringify(rightOptions[key]),
                        error: errMsg,
                    }));
                    // 出现检查错误，直接中断构建
                    return;
                } else {
                    // 常规构建如果新的值可用，不中断，只警告
                    console.warn(i18n.t('builder.warn.check_failed_with_new_value', {
                        key,
                        value: JSON.stringify(rightOptions[key]),
                        error: errMsg,
                        newValue: JSON.stringify(fixedValue),
                    }));
                }
            }
            rightOptions[key] = fixedValue;
        }
        if (checkRes) {
            return rightOptions;
        }
    }

    private getPlatformBuildPluginConfig(platform: Platform | string): IPlatformBuildPluginConfig | undefined {
        return (this.configMap[platform]?.[platform] || this.platformRegisterInfoPool.get(platform)?.config) as IPlatformBuildPluginConfig | undefined;
    }

    private async ensurePlatformRegistered(platform: string) {
        // 合并构建里被点名的子平台如果是单独打包的目标，它的组件也要装、要注册
        if (!(await this.ensurePlatform(platform))) {
            throw new Error(`Support platform ${platform} is not registered`);
        }
    }

    /**
     * Complete child platform build options for platforms that support combined builds.
     *
     * When the parent platform enables `supportPlatforms`, this method:
     * - registers and enables configured child platforms;
     * - merges each child platform's own default package options;
     * - synchronizes parent OpenPaaS upload identity fields into child packages
     *   so web upload stages use the same app/version/environment/session.
     */
    private async completeSupportPlatformOptions(options: IBuildTaskOption) {
        const platform = String(options.platform);
        const config = this.getPlatformBuildPluginConfig(platform);
        const supportPlatforms = config?.supportPlatforms;
        if (!supportPlatforms?.platforms?.length) {
            delete options.subTaskPlatforms;
            delete options.subTaskBuildOutputs;
            delete options.childTaskIds;
            return;
        }

        const enabled = !!lodash.get(options, ['packages', platform, supportPlatforms.controlledBy]);
        if (!enabled) {
            delete options.subTaskPlatforms;
            delete options.subTaskBuildOutputs;
            delete options.childTaskIds;
            return;
        }

        options.packages = options.packages || {};
        const parentPackageOptions = options.packages[platform] || {};
        options.subTaskPlatforms = [];
        delete options.subTaskBuildOutputs;
        delete options.childTaskIds;

        for (const childPlatform of supportPlatforms.platforms) {
            await this.ensurePlatformRegistered(childPlatform);
            const childDefaultOptions = await this.getOptionsByPlatform(childPlatform);
            const childPackageDefaults = lodash.get(childDefaultOptions, ['packages', childPlatform], {});
            const childPackageOptions = defaultsDeep(
                cloneConfigValue(options.packages[childPlatform] || {}),
                cloneConfigValue(childPackageDefaults),
            );
            this.syncParentOptionsToSupportPlatformPackage(parentPackageOptions, childPackageOptions);
            options.packages[childPlatform] = childPackageOptions;
            options.subTaskPlatforms.push(childPlatform);
        }
    }

    /**
     * Copy parent OpenPaaS upload fields to a support-platform package.
     *
     * OpenPaaS and web packages both consume `appid`. `app_id` is accepted as a
     * legacy parent key for compatibility. The remaining fields share the same
     * key names and must stay aligned across parent and child builds for web
     * package upload.
     */
    private syncParentOptionsToSupportPlatformPackage(parentPackageOptions: Record<string, any>, childPackageOptions: Record<string, any>) {
        for (const { childKey, parentKeys } of SUPPORT_PLATFORM_PARENT_OPTION_MAPPINGS) {
            for (const parentKey of parentKeys) {
                if (Object.prototype.hasOwnProperty.call(parentPackageOptions, parentKey) && parentPackageOptions[parentKey] !== undefined) {
                    childPackageOptions[childKey] = cloneConfigValue(parentPackageOptions[parentKey]);
                    break;
                }
            }
        }
    }

    public async checkCommonOptions(options: IBuildTaskOption) {
        const checkRes: Record<string, BuildCheckResult> = {};
        for (const key of Object.keys(options)) {
            if (key === 'packages') {
                continue;
            }
            // @ts-ignore
            checkRes[key] = await this.checkCommonOptionByKey(key as keyof IBuildTaskOption, options[key], options);
        }
        return checkRes;
    }

    public async checkCommonOptionByKey(key: keyof IBuildTaskOption, value: any, options: IBuildTaskOption): Promise<BuildCheckResult> {
        this.assertPlatformSession(options.platform);
        // 优先使用自定义的校验函数
        const res = await checkBuildCommonOptionsByKey(key, value, options);
        this.assertPlatformSession(options.platform);
        if (res) {
            return res;
        }
        const config = this.getCommonOptionConfigByKey(key, options);
        if (!config) {
            return {
                valid: true,
            };
        }

        const error = await validatorManager.check(
            value,
            config.verifyRules!,
            options,
            this.commonOptionConfig[options.platform as Platform] && this.commonOptionConfig[options.platform as Platform][key]?.verifyKey || (options.platform + options.platform),
        );
        this.assertPlatformSession(options.platform);
        if (!error) {
            return {
                valid: true,
            };
        }

        const result: BuildCheckResult = {
            valid: false,
            level: config.verifyLevel === 'warn' ? 'warn' : 'error',
            message: translateDisplayValue(error) || error,
        };
        if (!lodash.isEqual(config.default, value)) {
            result.fixedValue = config.default;
        }
        return result;
    }

    /**
     * 校验构建插件注册的构建参数
     * @param options
     */
    private createVerifyOptions(platform: string, key: string, value: unknown, options: IBuildTaskOption): IBuildTaskOption {
        const nextOptions = lodash.cloneDeep(options || {}) as IBuildTaskOption;
        nextOptions.platform = platform;
        if (!nextOptions.outputName) {
            nextOptions.outputName = platform;
        }
        if (!nextOptions.packages) {
            nextOptions.packages = {};
        }
        if (!nextOptions.packages[platform]) {
            nextOptions.packages[platform] = {};
        }
        const platformOptions = this.configMap[platform]?.[platform]?.options || this.platformRegisterInfoPool.get(platform)?.config?.options;
        if (platformOptions?.[key]) {
            nextOptions.packages[platform][key] = value;
        } else {
            (nextOptions as unknown as Record<string, unknown>)[key] = value;
        }
        return nextOptions;
    }

    private async checkPlatformOptionByKey(platform: string, key: string, value: unknown, options: IBuildTaskOption): Promise<BuildCheckResult> {
        const pkgName = platform;
        const buildConfig = this.configMap[platform]?.[pkgName] || this.platformRegisterInfoPool.get(platform)?.config;
        const config = buildConfig?.options?.[key];
        const rules = config?.verifyRules;
        if (!config || !rules) {
            return {
                valid: true,
            };
        }
        const error = await validatorManager.check(
            value,
            rules,
            options,
            platform + pkgName,
        );
        this.assertPlatformSession(platform);
        if (!error) {
            return {
                valid: true,
            };
        }

        const result: BuildCheckResult = {
            valid: false,
            level: config.verifyLevel === 'warn' ? 'warn' : 'error',
            message: translateDisplayValue(error) || error,
        };
        if (!lodash.isEqual(config.default, value)) {
            result.fixedValue = config.default;
        }
        return result;
    }

    public async checkBuildOption(platform: string, key: string, value: unknown, options: IBuildTaskOption): Promise<BuildCheckResult> {
        this.assertPlatformSession(platform);
        const verifyOptions = this.createVerifyOptions(platform, key, value, options);
        const commonOptions = this.commonOptionConfig[platform] || {};
        if (key === 'mainBundleCompressionType') {
            const supportedCompressionTypes = this.bundleConfigs[platform]?.supportOptions?.compressionType;
            if (supportedCompressionTypes) {
                const compressionTypeResult = checkBundleCompressionSetting(value as any, supportedCompressionTypes);
                if (!compressionTypeResult.valid) {
                    return compressionTypeResult;
                }
            }
        }

        if (builderConfig.commonOptionConfigs[key] || commonOptions[key]) {
            return this.checkCommonOptionByKey(key as keyof IBuildTaskOption, value, verifyOptions);
        }

        return this.checkPlatformOptionByKey(platform, key, value, verifyOptions);
    }

    public async checkBuildOptions(platform: string, options: IBuildTaskOption): Promise<Record<string, BuildCheckResult>> {
        this.assertPlatformSession(platform);
        const result: Record<string, BuildCheckResult> = {};
        const schema = this.collectPlatformConfigItems(platform);
        const verifyOptions = lodash.cloneDeep(options || {}) as IBuildTaskOption;
        verifyOptions.platform = platform;

        for (const key of Object.keys(schema.common)) {
            result[key] = await this.checkBuildOption(platform, key, (verifyOptions as any)[key], verifyOptions);
        }

        for (const key of Object.keys(schema.platformOptions)) {
            result[key] = await this.checkBuildOption(platform, key, lodash.get(verifyOptions, ['packages', platform, key]), verifyOptions);
        }

        return result;
    }

    private async checkPluginOptions(options: IBuildTaskOption) {
        this.assertPlatformSession(options.platform);
        if (typeof options.packages !== 'object') {
            return false;
        }
        let checkRes = true;
        for (const pkgName of Object.keys(options.packages)) {
            const packageOptions = options.packages[pkgName as Platform];
            if (!packageOptions) {
                continue;
            }

            const buildConfig = this.configMap[options.platform as Platform]?.[pkgName];
            if (!buildConfig || !buildConfig.options) {
                continue;
            }
            for (const key of Object.keys(packageOptions)) {
                if (!buildConfig.options[key] || !buildConfig.options[key].verifyRules) {
                    continue;
                }
                // @ts-ignore
                const value: any = packageOptions[key];
                const error = await validatorManager.check(
                    value,
                    buildConfig.options[key].verifyRules!,
                    options,
                    this.commonOptionConfig[options.platform as Platform]?.[key]?.verifyKey || (options.platform + pkgName),
                );
                this.assertPlatformSession(options.platform);
                if (!error) {
                    continue;
                }
                let useDefault = validator.checkWithInternalRule('valid', buildConfig.options[key].default);
                // 有默认值也需要再走一遍校验
                if (useDefault) {
                    useDefault = !(await validatorManager.check(
                        buildConfig.options[key].default,
                        buildConfig.options[key].verifyRules!,
                        options,
                        this.commonOptionConfig[options.platform as Platform]?.[key]?.verifyKey || (options.platform + pkgName),
                    ));
                    this.assertPlatformSession(options.platform);
                }
                const verifyLevel: IConsoleType = buildConfig.options[key].verifyLevel || 'error';
                const errMsg = (typeof error === 'string' && i18n.transI18nName(error)) || error;

                if (!useDefault && verifyLevel === 'error') {
                    console.error(i18n.t('builder.error.check_failed', {
                        key: `options.packages.${pkgName}.${key}`,
                        value: JSON.stringify(value),
                        error: errMsg,
                    }));
                    checkRes = false;
                    continue;
                } else {
                    if (verifyLevel === 'error') checkRes = false;
                    const consoleType = (verifyLevel !== 'error' && newConsole[verifyLevel]) ? verifyLevel : 'warn';
                    // 有报错信息，但有默认值，报错后填充默认值
                    newConsole[consoleType](i18n.t('builder.warn.check_failed_with_new_value', {
                        key: `options.packages.${pkgName}.${key}`,
                        value: JSON.stringify(value),
                        error: errMsg,
                        newValue: JSON.stringify(buildConfig.options[key].default),
                    }));
                    lodash.set(packageOptions, key, buildConfig.options[key].default);
                }
            }
        }

        return checkRes;
    }

    public shouldGenerateOptions(platform: Platform | string): boolean {
        this.discardExpiredPlatforms();
        const customBuildStageMap = this.customBuildStages[platform] ?? {};
        return !!Object.values(customBuildStageMap).find((stages) => stages.find((stageItem => stageItem.requiredBuildOptions !== false)));
    }

    /**
     * 获取平台默认值
     * @param platform
     */
    public async getOptionsByPlatform<P extends Platform | string>(platform: P): Promise<IBuildTaskOption> {
        this.assertPlatformSession(platform);
        const options = cloneConfigValue(await builderConfig.getProject<IBuildTaskOption>(`platforms.${platform}`));
        const commonOptions = cloneConfigValue(await builderConfig.getProject<IBuildCommandOption>(`common`));
        this.assertPlatformSession(platform);
        commonOptions.platform = platform;
        commonOptions.outputName = platform;
        return Object.assign({}, commonOptions, options);
    }

    public getTexturePlatformConfigs(): Record<string, ITextureCompressConfig> {
        this.discardExpiredPlatforms();
        const result: Record<string, ITextureCompressConfig> = {};
        Object.keys(this.platformConfig).forEach((platform) => {
            result[platform] = {
                name: translateDisplayValue(this.platformConfig[platform].name || platform) || platform,
                textureCompressConfig: this.platformConfig[platform].texture,
            };
        });
        return result;
    }

    private cloneDisplayOptions(options?: Record<string, IBuilderConfigItem>): Record<string, IBuilderConfigItem> {
        return lodash.cloneDeep(options || {});
    }

    private cloneConfigItem(config: IBuilderConfigItem & { verifyKey?: string }): IBuilderConfigItem {
        const item = lodash.cloneDeep(config) as IBuilderConfigItem & { verifyKey?: string };
        delete item.verifyKey;
        return item;
    }

    private applySupportedCompressionTypes(platform: string, common: Record<string, IBuilderConfigItem>) {
        const supportedCompressionTypes = this.bundleConfigs[platform]?.supportOptions?.compressionType;
        if (!supportedCompressionTypes || !common.mainBundleCompressionType) {
            return;
        }

        Object.assign(common.mainBundleCompressionType, {
            type: 'enum',
            items: supportedCompressionTypes.map((value) => ({
                label: translateDisplayValue(BundlecompressionTypeMap[value as keyof typeof BundlecompressionTypeMap]) || value,
                labelI18nKey: BundlecompressionTypeMap[value as keyof typeof BundlecompressionTypeMap],
                value,
            })),
        });
    }

    /**
     * 装配某平台的原始配置项(IBuilderConfigItem):
     *   common = CLI 内置 common 项 + 该平台 commonOptions 覆盖(已应用支持的压缩类型);
     *   platformOptions = 平台 config.options。
     * key 顺序即显示顺序。供构建面板 schema(getPlatformBuildSchema)与配置校验(checkBuildOptions)共用。
     */
    private collectPlatformConfigItems(platform: Platform | string): {
        common: Record<string, IBuilderConfigItem>;
        platformOptions: Record<string, IBuilderConfigItem>;
        supportPlatforms?: IPlatformBuildPluginConfig['supportPlatforms'];
    } {
        const common: Record<string, IBuilderConfigItem> = {};
        const platformCommonOptions = this.commonOptionConfig[platform] || {};
        for (const key of Object.keys(builderConfig.commonOptionConfigs)) {
            common[key] = this.cloneConfigItem(platformCommonOptions[key] || builderConfig.commonOptionConfigs[key]);
        }
        for (const key of Object.keys(platformCommonOptions)) {
            if (!common[key]) {
                common[key] = this.cloneConfigItem(platformCommonOptions[key]);
            }
        }
        // 应用支持的压缩类型
        this.applySupportedCompressionTypes(platform, common);

        const config = (this.configMap[platform]?.[platform] || this.platformRegisterInfoPool.get(platform)?.config) as IPlatformBuildPluginConfig | undefined;
        return {
            common,
            platformOptions: this.cloneDisplayOptions(config?.options),
            supportPlatforms: lodash.cloneDeep(config?.supportPlatforms),
        };
    }

    public getPlatformBuildSchema(platform: Platform | string): PlatformBuildSchema {
        this.discardExpiredPlatforms();
        if (!this.platformConfig[platform]) {
            throw new Error(`Can not find platform config for ${platform}`);
        }

        const { common, platformOptions, supportPlatforms } = this.collectPlatformConfigItems(platform);
        return {
            common: createBuilderRenderSchema(common, String(platform)),
            platformOptions: createBuilderRenderSchema(platformOptions, String(platform)),
            supportPlatforms,
        };
    }

    public queryPlatformConfig(): PlatformConfigItem[] {
        this.discardExpiredPlatforms();
        // HACK(临时): fb-instant-games / google-play 暂不对外,在平台查询的总出口处过滤掉。
        //   PinK 构建面板(走 pluginManager.queryPlatformConfig)、core/lib 接口等所有消费方都经此方法,
        //   统一隐藏。待平台就绪后移除此过滤。
        // const HIDDEN_PLATFORMS = new Set(['fb-instant-games', 'google-play']);
        return Object.entries(this.platformConfig)
            // .filter(([platform]) => !HIDDEN_PLATFORMS.has(platform))
            .map(([platform, config]) => {
            const customStages = this.customBuildStages[platform];
            const stageConfigs = customStages
                ? this.sortPkgNameWidthPriority(Object.keys(customStages), platform)
                    .flatMap((pkgName) => customStages[pkgName] || [])
                    .map((stage) => lodash.cloneDeep(stage))
                : undefined;

            return {
                platform,
                displayName: translateDisplayValue(config.name || platform) || platform,
                platformType: config.platformType,
                isNative: config.type === 'native',
                doc: config.doc,
                // 打包平台路径
                pluginPath: config.pluginPath || this.platformRegisterInfoPool.get(platform)?.path || '',
                createTemplateLabel: config.createTemplateLabel && translateDisplayValue(config.createTemplateLabel),
                supportTextureCompress: !!config.texture,
                customBuildStages: stageConfigs?.length ? stageConfigs : undefined,
            };
        });
    }

    public getRegisteredPlatforms(): string[] {
        this.discardExpiredPlatforms();
        return Object.keys(this.platformConfig);
    }

    /**
     * 查询所有平台的 Bundle 配置，按平台类型分组
     */
    public queryBundleConfig(): Record<string, BundleQueryConfig> {
        this.discardExpiredPlatforms();
        const result: Record<string, BundleQueryConfig> = {};

        for (const [platform, bundleConfig] of Object.entries(this.bundleConfigs)) {
            const platformType = bundleConfig.platformType;
            if (!result[platformType]) {
                const typeInfo = BundlePlatformTypes[platformType as keyof typeof BundlePlatformTypes];
                result[platformType] = {
                    displayName: typeInfo ? i18n.transI18nName(typeInfo.displayName) : platformType,
                    platformConfigs: {},
                };
            }

            const platformConfig = this.platformConfig[platform];
            const platformName = translateDisplayValue(platformConfig?.name || platform) || platform;
            result[platformType].platformConfigs[platform] = {
                platformName,
                platformType: bundleConfig.platformType,
                supportOptions: bundleConfig.supportOptions,
            };
        }

        return result;
    }

    /**
     * 查询所有平台的纹理压缩配置，按纹理压缩平台类型分组
     */
    public queryTextureCompressConfig(): TextureCompressFullRenderConfig {
        this.discardExpiredPlatforms();
        const platformRenderConfigs: Record<string, TextureCompressRenderConfig> = {};

        for (const [platform, config] of Object.entries(this.platformConfig)) {
            if (!config.texture) {
                continue;
            }
            const platformType = config.texture.platformType;
            if (!platformRenderConfigs[platformType]) {
                const groupInfo = configGroups[platformType];
                platformRenderConfigs[platformType] = {
                    displayName: groupInfo ? translateDisplayValue(groupInfo.displayName) || groupInfo.displayName : platformType,
                    platformConfigs: {},
                };
            }

            const platformName = translateDisplayValue(config.name || platform) || platform;
            platformRenderConfigs[platformType].platformConfigs[platform] = {
                platformName,
                platformType: config.texture.platformType,
                support: config.texture.support,
            };
        }

        return {
            configGroups,
            textureFormatConfigs,
            formatsInfo,
            defaultSupport,
            platformRenderConfigs,
        };
    }

    /**
     * 获取带有钩子函数的构建阶段任务
     * @param platform 
     * @returns 
     */
    public getBuildStageWithHookTasks(platform: Platform | string, taskName: string): IBuildStageItem | null {
        this.discardExpiredPlatforms();
        const customStages = this.customBuildStages[platform];
        if (!customStages) {
            return null;
        }
        const pkgNameOrder = this.sortPkgNameWidthPriority(Object.keys(customStages), platform);
        for (const pkgName of pkgNameOrder) {
            const stage = customStages[pkgName].find((item: IBuildStageItem) => item.hook === taskName);
            if (stage) {
                return stage;
            }
        }
        return null;
    }

    /**
     * 查询某个平台的阶段性任务按钮配置信息
     * @param platform
     */
    public getBuildStageConfigByPlatform(platform: Platform) {
        this.discardExpiredPlatforms();
        if (!this.customBuildStages[platform]) {
            return null;
        }
        const result: Record<string, any> = {};
        if (this.customBuildStages[platform]) {
            result.buttons = [];
            const pkgNames = Object.keys(this.customBuildStages[platform]);
            if (pkgNames.length) {
                this.sortPkgNameWidthPriority(pkgNames, platform);
                pkgNames.forEach((pkgName) => {
                    const buttons = this.customBuildStages[platform][pkgName]
                        .filter((config) => !config.hidden)
                        .map((config) => lodash.cloneDeep(config));
                    result.buttons.push(...buttons);
                });
            }
        }

        return result;
    }


    /**
     * 根据插件权重传参的插件数组
     * @param pkgNames 
     * @returns 
     */
    private sortPkgNameWidthPriority(pkgNames: string[], platform?: string) {
        return pkgNames.sort((a, b) => {
            // 平台构建插件的顺序始终在外部注册的任意插件之上
            if (a !== platform && b === platform) {
                return 1;
            } else if (a === platform && b !== platform) {
                return -1;
            }
            const priorities = platform ? this.platformPkgPriorities[platform] : this.pkgPriorities;
            return (priorities?.[b] ?? 0) - (priorities?.[a] ?? 0);
        });
    }

    /**
     * 获取平台插件的构建路径信息
     * @param platform
     */
    public getHooksInfo(platform: Platform | string): IBuildHooksInfo {
        this.discardExpiredPlatforms();
        // 为了保障插件的先后注册顺序，采用了数组的方式传递
        const result: IBuildHooksInfo = {
            pkgNameOrder: [],
            infos: {},
        };
        const platformPaths = this.builderPathsMap[platform] || {};
        const extensionSlots = this.extensionBuilderHookSlots[platform];
        Object.keys(platformPaths).forEach((pkgName) => {
            const isExtensionHook = !!extensionSlots?.has(pkgName);
            const internal = isExtensionHook || pkgName === platform;
            result.infos[pkgName] = {
                path: platformPaths[pkgName],
                internal,
            };
        });
        result.pkgNameOrder = this.sortPkgNameWidthPriority(Object.keys(result.infos), platform);
        return result;
    }

    public getBuildTemplateConfig(platform: string): BuildTemplateConfig {
        this.discardExpiredPlatforms();
        const config = this.buildTemplateConfigMap[this.platformConfig[platform]?.createTemplateLabel];
        if (!config) {
            return config;
        }
        return lodash.cloneDeep(config);
    }

    /**
     * 根据类型获取对应的执行方法
     * @param type 
     * @returns 
     */
    public async createBuildTemplate(nameOrPlatform: string): Promise<void> {
        this.discardExpiredPlatforms();
        const platformConfig = this.platformConfig[nameOrPlatform];
        if (platformConfig) {
            const createTemplateLabel = platformConfig.createTemplateLabel;
            if (!createTemplateLabel) {
                throw new Error(`no build template for ${nameOrPlatform}`);
            }
            nameOrPlatform = createTemplateLabel;
        }

        const templateConfig = this.buildTemplateConfigMap[nameOrPlatform];
        if (!templateConfig) {
            throw new Error(`no build template for ${nameOrPlatform}`);
        }

        const buildTemplateDir = builderConfig.buildTemplateDir;
        const versionKey = templateConfig.pkgName || nameOrPlatform;
        const target = join(buildTemplateDir, templateConfig.dirname || versionKey);

        await Promise.all(templateConfig.templates.map(async (info) => copy(info.path, join(target, info.destUrl))));

        const templateVersionPath = join(buildTemplateDir, 'templates-version.json');
        let contents: Record<string, string> = {
            [versionKey]: templateConfig.version,
        };

        if (existsSync(templateVersionPath)) {
            const versions = await readJSON(templateVersionPath);
            if (versions[versionKey] === templateConfig.version) {
                console.log(`${versionKey} ${i18n.t('builder.tips.create_template_success')}({link(${target})})`);
                return;
            }
            contents = Object.assign({}, versions, contents);
        }

        await outputJSON(templateVersionPath, contents, {
            spaces: 4,
        });

        console.log(`${versionKey} ${i18n.t('builder.tips.create_template_success')}({link(${target})})`);
    }

    public getAssetHandlers(type: ICustomAssetHandlerType): {
        pkgNameOrder: string[];
        handles: Record<string, (...args: unknown[]) => unknown>;
    };
    public getAssetHandlers(type: ICustomAssetHandlerType, platform?: string): {
        pkgNameOrder: string[];
        handles: Record<string, (...args: unknown[]) => unknown>;
        required: string[];
    };
    public getAssetHandlers(type: ICustomAssetHandlerType, platform?: string) {
        this.discardExpiredPlatforms();
        const scoped = platform ? this.platformAssetHandlers.get(platform)?.[type] : undefined;
        const handles = { ...this.assetHandlers[type], ...scoped };
        const pkgNames = Object.keys(handles);
        return {
            pkgNameOrder: this.sortPkgNameWidthPriority(pkgNames, platform),
            handles,
            required: Object.keys(scoped ?? {}),
        };
    }
}

export const pluginManager = new PluginManager();
