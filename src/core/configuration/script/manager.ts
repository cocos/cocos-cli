import { gt } from 'semver';
import { realpathSync } from 'node:fs';
import path, { join, relative } from 'path';
import fse from 'fs-extra';
import { newConsole } from '../../base/console';
import * as utils from './utils';
import { IConfiguration, ConfigurationScope, MessageType } from './interface';
import { CocosMigrationManager } from '../migration';
import { configurationRegistry } from './registry';
import { IBaseConfiguration } from './config';
import EventEmitter from 'events';

function projectIdentity(projectPath: string): string {
    let resolved = path.resolve(projectPath);
    try {
        resolved = realpathSync(resolved);
    } catch {
        // Retain the absolute path for projects that do not exist yet.
    }
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export interface IConfigurationManager {
    /**
     * 初始化配置管理器
     */
    initialize(projectPath: string): Promise<void>;

    /**
     * 获取配置
     * @param key 配置键名，支持点号分隔的嵌套路径，如 'test.x.x'，第一位作为模块名
     * @param scope 配置作用域，不指定时按优先级查找
     */
    get<T>(key: string, scope?: ConfigurationScope): Promise<T>;

    /**
     * 设置配置
     * @param key 配置键名，支持点号分隔的嵌套路径，如 'test.x.x'，第一位作为模块名
     * @param value 新的配置值
     * @param scope 配置作用域，默认为 'project'
     */
    set<T>(key: string, value: T, scope?: ConfigurationScope): Promise<boolean>;

    /**
     * 移除配置
     * @param key 配置键名，支持点号分隔的嵌套路径，如 'test.x.x'，第一位作为模块名
     * @param scope 配置作用域，默认为 'project'
     */
    remove(key: string, scope?: ConfigurationScope): Promise<boolean>;

    /**
     * 从硬盘重新加载项目配置，将会丢弃内存中现有的配置
     */
    reload(): Promise<void>;

    /**
     * 迁移，包含了 3x 迁移，允许外部单独触发
     */
    migrate(): Promise<void>;

    /**
     * 从指定项目路径迁移配置到当前项目
     * @param projectPath 项目路径
     * @returns 迁移后的项目配置
     */
    migrateFromProject(projectPath: string): Promise<IConfiguration>;

    /**
     * Save project or local configuration.
     * @param forceOrScope boolean force flag, or a scope shorthand such as save('local').
     * @param scope target scope when the first argument is a force flag. Defaults to 'project'.
     */
    save(forceOrScope?: boolean | ConfigurationScope, scope?: ConfigurationScope): Promise<void>;

    getConfigPath(scope?: ConfigurationScope): Promise<string>;
}

export class ConfigurationManager extends EventEmitter implements IConfigurationManager {

    static VERSION: string = '1.0.0';
    static name = 'cocos.config.json';
    static SchemaPathSource = join(__dirname, '../../../../dist/cocos.config.schema.json');
    static relativeSchemaPath = `./temp/${path.basename(ConfigurationManager.SchemaPathSource)}`;
    // 配置文件已移到 settings/ 目录，$schema 相对引用需回退一级
    static schemaRef = `../temp/${path.basename(ConfigurationManager.SchemaPathSource)}`;
    private static readonly legacyLocalConfigPaths = [
        'builder.common',
        'builder.platforms.web-desktop',
        'builder.platforms.web-mobile',
        'scene.camera',
        'scene.gizmo',
        'scene.sceneView',
        'scene.camera-infos',
        'scene.camera-uuids',
    ];

    /** Mirror a committed conversion without reloading unrelated unsaved settings. */
    public syncProjectSceneFormat(
        projectPath: string,
        mode: 'text' | 'json' | undefined,
        rewriteUrl?: (url: string) => string | undefined,
    ): void {
        if (!this.initialized || projectIdentity(this.projectPath) !== projectIdentity(projectPath)) return;
        if (mode) this.projectConfig.sceneFormat = mode;

        const seen = new Set<object>();
        const rewriteValues = (data: IConfiguration): void => {
            if (!rewriteUrl || seen.has(data)) return;
            seen.add(data);
            const isArray = Array.isArray(data);
            for (const [key, value] of Object.entries(data)) {
                let targetKey = key;
                if (!isArray) {
                    const nextKey = rewriteUrl(key);
                    if (nextKey !== undefined && nextKey !== key) {
                        data[nextKey] = value;
                        delete data[key];
                        targetKey = nextKey;
                    }
                }
                if (typeof value === 'string') {
                    const url = rewriteUrl(value);
                    if (url !== undefined) data[targetKey] = url;
                } else if (value && typeof value === 'object') {
                    rewriteValues(value);
                }
            }
        };
        const syncModule = (name: string, data?: IConfiguration) => {
            if (!data || typeof data !== 'object') return;
            if (mode && name === 'project' && (data.sceneFormat === 'text' || data.sceneFormat === 'json')) {
                data.sceneFormat = mode;
            }
            rewriteValues(data);
        };
        rewriteValues(this.projectConfig);
        syncModule('project', this.projectConfig.project);
        // Registered modules keep their own project settings and can write them back on save.
        for (const name of this.configurationMap.keys()) {
            syncModule(name, configurationRegistry.getInstance(name)?.getAll('project'));
        }
    }

    private initialized: boolean = false;
    private projectPath: string = '';
    private configPath: string = '';        // project(committed): <project>/settings/cocos.config.json
    private localConfigPath: string = '';   // local(personal): <project>/profiles/cocos.config.json
    private projectConfig: IConfiguration = {};
    private localConfig: IConfiguration = {};
    private saveQueue: Promise<void> = Promise.resolve();
    private localSaveQueue: Promise<void> = Promise.resolve();

    private _version: string = '0.0.0';
    get version(): string {
        return this._version;
    }
    set version(value: string) {
        this._version = value;
    }

    private configurationMap: Map<string, (...args: any[]) => void> = new Map();
    private onRegistryConfigurationBind = this.onRegistryConfiguration.bind(this);
    private onUnRegistryConfigurationBind = this.onUnRegistryConfiguration.bind(this);

    /**
     * 初始化配置管理器
     */
    public async initialize(projectPath: string): Promise<void> {
        if (this.initialized) {
            return;
        }

        configurationRegistry.on(MessageType.Registry, this.onRegistryConfigurationBind);
        configurationRegistry.on(MessageType.UnRegistry, this.onUnRegistryConfigurationBind);

        this.projectPath = projectPath;
        this.configPath = path.join(projectPath, 'settings', ConfigurationManager.name);
        this.localConfigPath = path.join(projectPath, 'profiles', ConfigurationManager.name);
        const schemaPath = path.join(projectPath, ConfigurationManager.relativeSchemaPath);
        await this.load();
        try {
            await fse.copy(ConfigurationManager.SchemaPathSource, schemaPath);
            // 迁移不能影响正常的配置初始化流程
            await this.migrate();
        } catch (error) {
            console.error(error);
        }
        this.initialized = true;
    }

    /**
     * 从硬盘重新加载项目配置，将会丢弃内存中现有的配置
     */
    public async reload(): Promise<void> {
        await this.load();
        this.emit(MessageType.Reload, this.projectConfig);
    }

    private onRegistryConfiguration(instance: IBaseConfiguration): void {
        if (!this.configurationMap.has(instance.moduleName)) {
            // 从 projectConfig / localConfig 中获取现有配置并初始化到配置实例中
            const existingConfig = this.projectConfig[instance.moduleName];
            if (existingConfig && typeof existingConfig === 'object') {
                this.initializeConfigFromProject(instance, existingConfig);
            }
            const existingLocal = this.localConfig[instance.moduleName];
            if (existingLocal && typeof existingLocal === 'object') {
                this.initializeConfigFromLocal(instance, existingLocal);
            }

            const bind = async (configInstance: IBaseConfiguration, scope: ConfigurationScope = 'project') => {
                if (scope === 'local') {
                    this.localConfig[configInstance.moduleName] = configInstance.getAll('local');
                    await this.save(false, 'local');
                    return;
                }
                this.projectConfig[configInstance.moduleName] = configInstance.getAll('project');
                await this.save();
            };
            instance.on(MessageType.Save, bind);
            this.configurationMap.set(instance.moduleName, bind);
        }
    }

    private onUnRegistryConfiguration(instances: IBaseConfiguration): void {
        const bind = this.configurationMap.get(instances.moduleName);
        if (bind) {
            instances.off(MessageType.Save, bind);
            this.configurationMap.delete(instances.moduleName);
        }
    }

    /**
     * 从项目配置中初始化配置实例
     * @param instance 配置实例
     * @param existingConfig 现有的项目配置
     * @private
     */
    private initializeConfigFromProject(instance: IBaseConfiguration, existingConfig: Record<string, any>): void {
        // 必须是 BaseConfiguration 类型，否则抛出错误
        if (!('configs' in instance) || typeof instance.configs !== 'object') {
            const instanceType = instance.constructor?.name || 'Unknown';
            throw new Error(`配置实例必须是 BaseConfiguration 类型，但收到的是 ${instanceType}`);
        }
        // 直接设置 configs 属性
        instance.configs = utils.deepMerge({}, existingConfig);
    }

    /**
     * 从 local(个人/本机)配置初始化配置实例
     * @private
     */
    private initializeConfigFromLocal(instance: IBaseConfiguration, existingConfig: Record<string, any>): void {
        if (!('localConfigs' in instance) || typeof (instance as any).localConfigs !== 'object') {
            const instanceType = instance.constructor?.name || 'Unknown';
            throw new Error(`配置实例必须是 BaseConfiguration 类型，但收到的是 ${instanceType}`);
        }
        (instance as any).localConfigs = utils.deepMerge({}, existingConfig);
    }

    /**
     * 迁移，包含了 3x 迁移，允许外部单独触发
     */
    public async migrate(): Promise<void> {
        const upgrade = gt(ConfigurationManager.VERSION, this.version);
        if (upgrade) {
            // TODO 新版本迁移
            // 3.x 迁移
            await this.migrateFromProject(this.projectPath);
        } else {
            console.debug('[Configuration] 项目配置已是最新版本，无需迁移');
        }
    }

    /**
     * 从指定项目路径迁移配置到当前项目
     * @param projectPath 项目路径
     * @returns 迁移后的项目配置
     */
    public async migrateFromProject(projectPath: string): Promise<IConfiguration> {
        const list = await CocosMigrationManager.migrate(projectPath);
        this.projectConfig = utils.deepMerge(this.projectConfig, list.project || {}) as IConfiguration;
        this.localConfig = utils.deepMerge(this.localConfig, list.local || {}) as IConfiguration;
        await this.save();
        await this.save(false, 'local');
        return this.projectConfig;
    }

    private splitLegacyConfigScopes(config: IConfiguration): { project: IConfiguration; local: IConfiguration } {
        const project = utils.deepMerge({}, config) as IConfiguration;
        const local: IConfiguration = {};

        for (const dotPath of ConfigurationManager.legacyLocalConfigPaths) {
            const value = utils.getByDotPath(config, dotPath);
            if (value === undefined) {
                continue;
            }
            utils.setByDotPath(local, dotPath, value);
            this.removeByDotPathAndPrune(project, dotPath);
        }

        return { project, local };
    }

    private removeByDotPathAndPrune(target: IConfiguration, dotPath: string): boolean {
        if (!target || !dotPath) {
            return false;
        }

        const keys = dotPath.split('.');
        const lastKey = keys.pop();
        if (!lastKey) {
            return false;
        }

        let current: any = target;
        const ancestors: { parent: any; key: string }[] = [];
        for (const key of keys) {
            if (!current || typeof current !== 'object' || Array.isArray(current)) {
                return false;
            }
            ancestors.push({ parent: current, key });
            current = current[key];
        }

        if (!current || typeof current !== 'object' || Array.isArray(current) || !(lastKey in current)) {
            return false;
        }

        delete current[lastKey];

        for (let i = ancestors.length - 1; i >= 0; i--) {
            const { parent, key } = ancestors[i];
            const value = parent[key];
            if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length > 0) {
                break;
            }
            delete parent[key];
        }

        return true;
    }

    /**
     * 解析配置键，提取模块名和实际键名
     * @param key 配置键名，如 'test.x.x'
     * @private
     */
    private parseKey(key: string): { moduleName: string; actualKey: string } {
        if (!utils.isValidConfigKey(key)) {
            throw new Error('配置键名不能为空');
        }

        const parts = key.split('.');
        if (parts.length < 2) {
            throw new Error('配置键名格式错误，必须包含模块名，如 "module.key"');
        }

        const moduleName = parts[0];
        const actualKey = parts.slice(1).join('.');

        if (!actualKey || actualKey.trim() === '') {
            throw new Error('配置键名不能为空');
        }

        return { moduleName, actualKey };
    }

    /**
     * 获取模块配置实例
     * @param moduleName 模块名
     * @private
     */
    private getInstance(moduleName: string): IBaseConfiguration {
        const instance = configurationRegistry.getInstance(moduleName);
        if (!instance) {
            throw new Error(`[Configuration] 设置配置错误，${moduleName} 未注册`);
        }
        return instance;
    }

    /**
     * 获取配置值
     * 读取规则：优先读项目配置，如果没有再读默认配置，默认配置也没定义的话，就打印警告日志
     * @param key 配置键名，支持点号分隔的嵌套路径，如 'test.x.x'，第一位作为模块名
     * @param scope 配置作用域，不指定时按优先级查找
     */
    public async get<T>(key: string, scope?: ConfigurationScope): Promise<T> {
        try {
            await this.ensureInitialized();
            const { moduleName, actualKey } = this.parseKey(key);
            return await this.getInstance(moduleName).get(actualKey, scope) as T;
        } catch (error) {
            throw new Error(`[Configuration] 获取配置失败：${error}`);
        }
    }

    /**
     * 更新配置值
     * @param key 配置键名，支持点号分隔的嵌套路径，如 'test.x.x'，第一位作为模块名
     * @param value 新的配置值
     * @param scope 配置作用域，默认为 'project'
     */
    public async set<T>(key: string, value: T, scope: ConfigurationScope = 'project'): Promise<boolean> {
        try {
            await this.ensureInitialized();
            const { moduleName, actualKey } = this.parseKey(key);
            await this.getInstance(moduleName).set(actualKey, value, scope);
            this.emit(MessageType.Update, key, value, scope);
            return true;
        } catch (error) {
            throw new Error(`[Configuration] 更新配置失败：${error}`);
        }
    }

    /**
     * 移除配置值
     * @param key 配置键名，支持点号分隔的嵌套路径，如 'test.x.x'，第一位作为模块名
     * @param scope 配置作用域，默认为 'project'
     */
    public async remove(key: string, scope: ConfigurationScope = 'project'): Promise<boolean> {
        try {
            await this.ensureInitialized();
            const { moduleName, actualKey } = this.parseKey(key);
            this.emit(MessageType.Remove, key, scope);
            return await this.getInstance(moduleName).remove(actualKey, scope);
        } catch (error) {
            throw new Error(`[Configuration] 移除配置失败：${error}`);
        }
    }

    /**
     * 确保配置管理器已初始化
     */
    private async ensureInitialized(): Promise<void> {
        if (!this.initialized) {
            throw new Error('[Configuration] 未初始化');
        }
    }

    /**
     * 加载项目配置（settings/ 提交层）与 local 配置（profiles/ 个人层）
     */
    private async load(): Promise<void> {
        // project(committed): settings/cocos.config.json; legacy root config is relocated once and then removed.
        let localConfigLoaded = false;
        try {
            if (await fse.pathExists(this.configPath)) {
                this.projectConfig = await fse.readJSON(this.configPath);
                if (this.projectConfig.version) this.version = this.projectConfig.version;
                newConsole.debug(`[Configuration] 已加载项目配置: ${this.configPath}`);
            } else {
                newConsole.debug(`[Configuration] 项目配置文件不存在，将创建新文件: ${this.configPath}`);
                await this.save();
            }

            const legacyPath = path.join(this.projectPath, ConfigurationManager.name);
            if (await fse.pathExists(legacyPath)) {
                this.localConfig = await this.readLocalConfig();
                localConfigLoaded = true;
                await this.relocateLegacyRootConfig(legacyPath);
            }
        } catch (error) {
            newConsole.error(`[Configuration] 加载项目配置失败: ${this.configPath} - ${error}`);
        }

        // local(personal): profiles/cocos.config.json
        if (localConfigLoaded) {
            return;
        }
        this.localConfig = await this.readLocalConfig();
    }

    private async readLocalConfig(): Promise<IConfiguration> {
        try {
            return await fse.pathExists(this.localConfigPath)
                ? await fse.readJSON(this.localConfigPath)
                : {};
        } catch (error) {
            newConsole.error(`[Configuration] 加载 local 配置失败: ${this.localConfigPath} - ${error}`);
            return {};
        }
    }

    private async relocateLegacyRootConfig(legacyPath: string): Promise<void> {
        const legacyConfig = await fse.readJSON(legacyPath);
        const { project, local } = this.splitLegacyConfigScopes(legacyConfig);
        this.projectConfig = utils.deepMerge(project, this.projectConfig) as IConfiguration;
        this.localConfig = utils.deepMerge(local, this.localConfig) as IConfiguration;
        if (this.projectConfig.version) this.version = this.projectConfig.version;

        await this.save(true);
        await this.save(true, 'local');
        await fse.remove(legacyPath);
        newConsole.debug(`[Configuration] 已将根配置拆分到 settings/ 与 profiles/ 并删除根文件: ${legacyPath}`);
    }

    /**
     * Save project or local configuration.
     */
    public async save(forceOrScope: boolean | ConfigurationScope = false, scope: ConfigurationScope = 'project'): Promise<void> {
        const { force, resolvedScope } = this.normalizeSaveOptions(forceOrScope, scope);
        if (resolvedScope === 'local') {
            return this.saveLocalConfig(force);
        }
        return this.saveProjectConfig(force);
    }

    private normalizeSaveOptions(forceOrScope: boolean | ConfigurationScope, scope: ConfigurationScope): { force: boolean; resolvedScope: ConfigurationScope } {
        if (typeof forceOrScope === 'string') {
            return {
                force: false,
                resolvedScope: forceOrScope,
            };
        }
        return {
            force: forceOrScope,
            resolvedScope: scope,
        };
    }

    private async saveProjectConfig(force: boolean = false): Promise<void> {
        if (!force && !Object.keys(this.projectConfig).length) {
            return;
        }
        const nextSave = this.saveQueue
            .catch(() => undefined)
            .then(async () => {
                try {
                    this.version = ConfigurationManager.VERSION;
                    // 确保目录存在
                    await fse.ensureDir(path.dirname(this.configPath));
                    // Root config relocation also saves here, before engine selection. Preserve
                    // the old pin until the project has a valid replacement in package.json.
                    if (this.projectConfig.engineSdk !== undefined) {
                        const { readProjectEngineConfig } = require('../../../../workflow/engine-path');
                        if (readProjectEngineConfig(this.projectPath).engineSdk) delete this.projectConfig.engineSdk;
                    }
                    this.projectConfig.version = this.version;

                    this.projectConfig.$schema = ConfigurationManager.schemaRef;
                    // 保存配置文件（带重试：见 writeConfigWithRetry）
                    await this.writeConfigWithRetry();
                    this.emit(MessageType.Save, this.projectConfig, 'project');
                    newConsole.debug(`[Configuration] 已保存项目配置: ${this.configPath}`);
                } catch (error) {
                    newConsole.error(`[Configuration] 保存项目配置失败: ${this.configPath} - ${error}`);
                    throw error;
                }
            });

        this.saveQueue = nextSave;
        return nextSave;
    }

    /**
     * 保存 local(个人/本机)配置到 profiles/cocos.config.json
     */
    private async saveLocalConfig(force: boolean = false): Promise<void> {
        if (!force && !Object.keys(this.localConfig).length) {
            return;
        }
        const nextSave = this.localSaveQueue
            .catch(() => undefined)
            .then(async () => {
                try {
                    await fse.ensureDir(path.dirname(this.localConfigPath));
                    this.localConfig.version = ConfigurationManager.VERSION;
                    await fse.writeJSON(this.localConfigPath, this.localConfig, { spaces: 4 });
                    this.emit(MessageType.Save, this.localConfig, 'local');
                    newConsole.debug(`[Configuration] 已保存 local 配置: ${this.localConfigPath}`);
                } catch (error) {
                    newConsole.error(`[Configuration] 保存 local 配置失败: ${this.localConfigPath} - ${error}`);
                    throw error;
                }
            });
        this.localSaveQueue = nextSave;
        return nextSave;
    }

    /* 把项目配置写入磁盘，对 Windows 上的瞬时文件锁错误做有界重试。
     *
     * cocos.config.json 是配置真相源，多处会直接读盘：预览路由（scripting-routes.ts 读碰撞分组 /
     * 设计分辨率 / includeModules）、场景进程（scene/index.ts）等，且场景子进程是独立 fork 的引擎进程。
     * 当某个读取方短暂持有该文件句柄时，Windows 会让写入方的 open 失败并抛出 UNKNOWN（共享冲突），
     * 也可能是 EBUSY/EPERM/EACCES。这类错误都是瞬时的，重试即可成功。
     *
     * 先写临时文件再原子重命名，缩小目标文件被占用的时间窗口；重命名本身在 Windows 上仍可能因目标被
     * 占用而瞬时失败，故整体再包一层退避重试。非瞬时错误（如目录不存在）不重试，直接抛出。
     */
    private async writeConfigWithRetry(maxAttempts: number = 5): Promise<void> {
        const transientCodes = new Set(['UNKNOWN', 'EBUSY', 'EPERM', 'EACCES', 'EMFILE', 'ENFILE']);
        const tmpPath = `${this.configPath}.${process.pid}.tmp`;
        let lastError: unknown;
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            try {
                await fse.writeJSON(tmpPath, this.projectConfig, { spaces: 4 });
                await fse.move(tmpPath, this.configPath, { overwrite: true });
                return;
            } catch (error) {
                lastError = error;
                const code = (error as NodeJS.ErrnoException)?.code;
                if (!code || !transientCodes.has(code) || attempt === maxAttempts) {
                    // 尽力清理可能残留的临时文件后抛出
                    try {
                        await fse.remove(tmpPath);
                    } catch {
                        // ignore cleanup failure
                    }
                    throw error;
                }
                // 指数退避：50ms、100ms、200ms、400ms……
                const delay = 50 * 2 ** (attempt - 1);
                await new Promise((resolve) => setTimeout(resolve, delay));
            }
        }
        throw lastError;
    }

    public async getConfigPath(scope: ConfigurationScope = 'project'): Promise<string> {
        try {
            await this.ensureInitialized();
            return scope === 'local' ? this.localConfigPath : this.configPath;
        } catch (error) {
            throw new Error(`[Configuration] Failed to get configuration file path: ${error}`);
        }
    }

    reset() {
        this.initialized = false;
        this.projectPath = '';
        this.configPath = '';
        this.localConfigPath = '';
        this.projectConfig = {};
        this.localConfig = {};
        this.version = '0.0.0';
        this.configurationMap.clear();
    }
}

export const configurationManager = new ConfigurationManager();
