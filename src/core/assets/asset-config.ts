import { isAbsolute, join, resolve } from 'path';
import { existsSync, readFileSync, realpathSync } from 'fs';
import { AssetDBRegisterInfo } from './@types/private';
import { configurationManager, configurationRegistry, ConfigurationScope, IBaseConfiguration } from '../configuration';
import { MessageType } from '../configuration/script/interface';
import project from '../project';
import { Engine } from '../engine';
import { createImportMetadataNodes } from './metadata';
import { DEFAULT_CREATE_TEMPLATE_ROOT, resolveImportTemplateRoot } from './import-config-defaults';
import { resolveExtensionManifests, resolveExtensionContributionPath, type ExtensionManifest, type ExtensionSource } from '../extension-contributions';

export interface AssetDBConfig {
    restoreAssetDBFromCache: boolean;
    flagReimportCheck: boolean;
    globList?: string[];
    /**
     * 资源 userData 的默认值
     */
    userDataTemplate?: Record<string, any>;

    /**
     * 资源数据库信息列表
     */
    assetDBList: AssetDBRegisterInfo[];

    /**
     * 资源根目录，通常是项目目录
     */
    root: string;

    /**
     * 资源库导入后根目录，通常根据配置的 root 计算
     */
    libraryRoot: string;

    tempRoot: string;
    createTemplateRoot: string;

    sortingPlugin: string[];
}

/** package.json 中 asset-db mount 声明的形状 */
interface AssetDBMountContribution {
    name?: string;
    path?: string;
    readonly?: boolean;
    visible?: boolean;
    enable?: string;
}

/**
 * 判断带开关的 asset-db mount 是否启用。
 * mount.enable 引用扩展声明的项目包配置布尔开关键，
 * 文件路径沿用 Creator 包配置约定 <project>/settings/v2/packages/<dbName>.json。
 * 文件缺失、解析失败或开关不为 true 时均视为未启用，不注册对应数据库。
 */
function isMountEnabled(projectRoot: string, dbName: string, enableKey?: string): boolean {
    if (!enableKey) {
        return true;
    }
    try {
        const settingsPath = join(projectRoot, 'settings', 'v2', 'packages', `${dbName}.json`);
        if (!existsSync(settingsPath)) {
            return false;
        }
        const settings = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown> | null;
        return settings?.[enableKey] === true;
    } catch {
        return false;
    }
}

interface AssetDBMountCandidate {
    source: ExtensionManifest;
    enabled: boolean;
    registerInfo: AssetDBRegisterInfo;
}

function scanExtensionMountCandidates(projectRoot: string, libraryRoot: string): AssetDBMountCandidate[] {
    const mounts: AssetDBMountCandidate[] = [];
    for (const source of resolveExtensionManifests(projectRoot)) {
        const mount = source.manifest.contributions?.['asset-db']?.mount as AssetDBMountContribution | undefined;
        if (!mount?.path) {
            continue;
        }
        const dbName = mount.name || source.name;
        if (typeof dbName !== 'string' || !dbName || dbName === '.' || dbName === '..' || /[/\\]/.test(dbName)) {
            throw new Error(`Invalid asset-db mount name in ${source.directory}.`);
        }
        const enabled = isMountEnabled(projectRoot, dbName, mount.enable);
        const target = enabled
            ? resolveExtensionContributionPath(source.directory, mount.path, 'directory')
            : resolve(source.directory, mount.path);
        mounts.push({ source, enabled, registerInfo: {
            name: dbName,
            target,
            readonly: mount.readonly ?? true,
            visible: mount.visible ?? false,
            library: join(libraryRoot, dbName),
        } });
    }
    return mounts;
}

class AssetConfig {
    /**
     * 环境共享的资源库配置
     */
    private _assetConfig: AssetDBConfig = {
        restoreAssetDBFromCache: false,
        flagReimportCheck: false,
        globList: [],
        assetDBList: [],
        root: '',
        libraryRoot: '',
        tempRoot: '',
        createTemplateRoot: '',
        sortingPlugin: [],
        // fbx.material.smart
    };

    private _init = false;
    private _watchingConfiguration = false;

    /**
     * 持有的可双向绑定的配置管理实例
     */
    private _configInstance!: IBaseConfiguration;
    get data() {
        if (!this._init) {
            throw new Error('AssetConfig not init');
        }
        return this._assetConfig;
    }

    /** Re-read an identified extension's mount and current project condition. */
    resolveExtensionMount(source: ExtensionSource): AssetDBRegisterInfo {
        if (!this._init) {
            throw new Error('AssetConfig not init');
        }
        if (!source || typeof source.name !== 'string' || typeof source.directory !== 'string' || !isAbsolute(source.directory)) {
            throw new Error('An extension name and absolute directory are required.');
        }
        const candidates = scanExtensionMountCandidates(this._assetConfig.root, this._assetConfig.libraryRoot);
        const matches = candidates.filter(candidate => candidate.source.name === source.name
            && realpathSync(candidate.source.directory) === realpathSync(source.directory));
        if (matches.length !== 1) {
            throw new Error(`Extension '${source.name}' manifest/mount is unavailable or not unique.`);
        }
        const canonical = matches[0];
        if (!canonical.enabled) {
            throw new Error(`Extension '${source.name}' mount is unavailable or disabled for this project.`);
        }
        if (candidates.some(candidate => candidate !== canonical && candidate.enabled
            && candidate.registerInfo.name === canonical.registerInfo.name)) {
            throw new Error(`AssetDB mount conflict for '${canonical.registerInfo.name}'.`);
        }
        return canonical.registerInfo;
    }

    async init() {
        if (this._init) {
            console.warn('AssetConfig already init');
            return;
        }
        this._configInstance = await configurationRegistry.register('import', {
            defaults: {
                restoreAssetDBFromCache: this._assetConfig.restoreAssetDBFromCache,
                globList: this._assetConfig.globList ?? [],
                createTemplateRoot: DEFAULT_CREATE_TEMPLATE_ROOT,
            },
            nodes: () => createImportMetadataNodes(),
        });
        if (!project.path) {
            throw new Error('Project not found');
        }
        this._assetConfig.root = project.path;
        const enginePath = Engine.getInfo().typescript.path;
        this._assetConfig.libraryRoot = this._assetConfig.libraryRoot || join(this._assetConfig.root, 'library');
        this._assetConfig.tempRoot = join(this._assetConfig.root, 'temp/asset-db');
        this.watchConfigurationChanges();
        await this.syncRuntimeConfigFromConfiguration();
        this._assetConfig.assetDBList = [{
            name: 'assets',
            target: join(this._assetConfig.root, 'assets'),
            readonly: false,
            visible: true,
            library: join(this._assetConfig.root, 'library'),
        }, {
            name: 'internal',
            target: join(enginePath, 'editor/assets'),
            readonly: true,
            visible: true,
            library: join(enginePath, 'editor/library'),
        }];

        const registeredNames = new Set(this._assetConfig.assetDBList.map(info => info.name));
        for (const candidate of scanExtensionMountCandidates(this._assetConfig.root, this._assetConfig.libraryRoot)) {
            if (!candidate.enabled) {
                continue;
            }
            const info = candidate.registerInfo;
            if (registeredNames.has(info.name)) {
                throw new Error(`AssetDB mount conflict for '${info.name}' from ${candidate.source.directory}.`);
            }
            registeredNames.add(info.name);
            this._assetConfig.assetDBList.push(info);
        }

        this._init = true;
    }

    getProject<T>(path: string, scope?: ConfigurationScope): Promise<T> {
        return this._configInstance.get(path, scope);
    }

    setProject(path: string, value: any, scope?: ConfigurationScope) {
        return this._configInstance.set(path, value, scope);
    }

    setSortingPlugin(value: unknown) {
        this._assetConfig.sortingPlugin = Array.isArray(value)
            ? value.filter((item): item is string => typeof item === 'string')
            : [];
    }

    async syncSortingPluginFromConfiguration() {
        const scriptConfigInstance = configurationRegistry.getInstances().script;
        if (!scriptConfigInstance) {
            return;
        }

        const scriptConfig = await scriptConfigInstance.get<{ sortingPlugin?: unknown }>();
        this.setSortingPlugin(scriptConfig?.sortingPlugin);
    }

    private async syncRuntimeConfigFromConfiguration() {
        const importConfig = await this._configInstance.get<Partial<Pick<AssetDBConfig, 'restoreAssetDBFromCache' | 'globList' | 'createTemplateRoot'>>>();
        this._assetConfig.restoreAssetDBFromCache = importConfig.restoreAssetDBFromCache ?? false;
        this._assetConfig.globList = importConfig.globList ?? [];
        this._assetConfig.createTemplateRoot = resolveImportTemplateRoot(
            this._assetConfig.root,
            importConfig.createTemplateRoot ?? DEFAULT_CREATE_TEMPLATE_ROOT
        );
        await this.syncSortingPluginFromConfiguration();
    }

    private watchConfigurationChanges() {
        if (this._watchingConfiguration) {
            return;
        }
        this._watchingConfiguration = true;

        configurationRegistry.on(MessageType.Registry, (instance: IBaseConfiguration) => {
            if (instance.moduleName === 'script') {
                void this.syncSortingPluginFromConfiguration();
            }
        });

        configurationManager.on(MessageType.Update, (key: string) => {
            if (key === 'script.sortingPlugin' || key === 'script') {
                void this.syncSortingPluginFromConfiguration();
            }
        });

        configurationManager.on(MessageType.Remove, (key: string) => {
            if (key === 'script.sortingPlugin' || key === 'script') {
                this.setSortingPlugin([]);
            }
        });

        configurationManager.on(MessageType.Reload, () => {
            void this.syncRuntimeConfigFromConfiguration();
        });
    }
}

export default new AssetConfig();
