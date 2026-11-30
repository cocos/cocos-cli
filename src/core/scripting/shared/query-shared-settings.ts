
import ps from 'path';
import fs from 'fs-extra';
import { pathToFileURL } from 'url';
import type { ImportMap } from '@cocos/creator-programming-import-maps/lib/import-map';
import type { Logger } from '@cocos/creator-programming-common/lib/logger';
import { existsSync } from 'fs';
import { configurationRegistry, ConfigurationScope, IBaseConfiguration } from '../../configuration';
import Utils from '../../base/utils';
import { ScriptProjectConfig } from '../@types/config-export';
import { createScriptMetadataNodes } from './metadata';

export interface SharedSettings extends Pick<ScriptProjectConfig, 'useDefineForClassFields' | 'allowDeclareFields' | 'loose' | 'guessCommonJsExports' | 'exportsConditions'> {
    useDefineForClassFields: boolean;
    allowDeclareFields: boolean;
    loose: boolean;
    guessCommonJsExports: boolean;
    exportsConditions: string[];
    importMap?: {
        json: ImportMap;
        url: string;
    };
    preserveSymlinks: boolean;
}

export function getDefaultSharedSettings(): ScriptProjectConfig {
    return {
        useDefineForClassFields: true,
        allowDeclareFields: true,
        loose: false,
        guessCommonJsExports: false,
        exportsConditions: [],
        sortingPlugin: [],
        preserveSymlinks: false,
        importMap: '',
        previewBrowserslistConfigFile: '',
        updateAutoUpdateImportConfig: false,
    };
}

class ScriptConfig {
    private _config: ScriptProjectConfig = getDefaultSharedSettings();
    /**
     * 持有的可双向绑定的配置管理实例
     * TODO 目前没有防护没有 init 的情况
     */
    private _configInstance!: IBaseConfiguration;

    private _init = false;

    private _setProjectListeners: ((path: string, value: any) => void)[] = [];

    async init() {
        if (this._init) {
            return;
        }
        this._configInstance = await configurationRegistry.register('script', {
            defaults: getDefaultSharedSettings(),
            nodes: () => createScriptMetadataNodes(),
        });
        this._init = true;
    }

    getProject<T>(path?: string, scope?: ConfigurationScope) {
        return this._configInstance.get<T>(path, scope);
    }

    async setProject(path: string, value: any, scope?: ConfigurationScope) {
        const result = await this._configInstance.set(path, value, scope);
        for (const listener of this._setProjectListeners) {
            listener(path, value);
        }
        return result;
    }

    /**
     * setProject 写入之后同步通知。
     * 资源库要跟着 sortingPlugin 更新插件脚本顺序，它在脚本编译之上，由它来这里订阅。
     */
    onDidSetProject(listener: (path: string, value: any) => void) {
        this._setProjectListeners.push(listener);
    }
}

export const scriptConfig = new ScriptConfig();

export async function querySharedSettings(logger: Logger): Promise<SharedSettings> {
    const {
        useDefineForClassFields,
        allowDeclareFields,
        loose,
        guessCommonJsExports,
        exportsConditions,
        importMap: importMapFile,
        preserveSymlinks,
    } = await scriptConfig.getProject<ScriptProjectConfig>();

    let importMap: SharedSettings['importMap'];
    // ui-file 可能因为清空产生 project:// 这样的数据，应视为空字符串一样的处理逻辑
    if (importMapFile && importMapFile !== 'project://') {
        const importMapFilePath = Utils.Path.resolveToRaw(importMapFile);
        if (importMapFilePath && existsSync(importMapFilePath)) {
            try {
                const importMapJson = await fs.readJson(importMapFilePath, { encoding: 'utf8' }) as unknown;
                if (!verifyImportMapJson(importMapJson)) {
                    logger.error('Ill-formed import map.');
                } else {
                    importMap = {
                        json: importMapJson,
                        url: pathToFileURL(importMapFilePath).href,
                    };
                }
            } catch (err) {
                logger.error(`Failed to load import map at ${importMapFile}: ${err}`);
            }
        } else {
            logger.warn(`Import map file not found in: ${importMapFilePath || importMapFile}`);
        }
    }

    return {
        useDefineForClassFields: useDefineForClassFields ?? true,
        allowDeclareFields: allowDeclareFields ?? true,
        loose: loose ?? false,
        exportsConditions: exportsConditions ?? [],
        guessCommonJsExports: guessCommonJsExports ?? false,
        importMap,
        preserveSymlinks: preserveSymlinks ?? false,
    };
}

/**
 * Verify the unknown input value is allowed shape of an import map.
 * This is not parse.
 * @param input 
 * @param logger 
 * @returns 
 */
function verifyImportMapJson(input: unknown): input is ImportMap {
    if (typeof input !== 'object' || !input) {
        return false;
    }

    const verifySpecifierMap = (specifierMapInput: unknown): specifierMapInput is Record<string, string> => {
        if (typeof specifierMapInput !== 'object' || !specifierMapInput) {
            return false;
        }
        for (const value of Object.values(specifierMapInput)) {
            if (typeof value !== 'string') {
                return false;
            }
        }
        return true;
    };

    if ('imports' in input) {
        if (!verifySpecifierMap((input as { imports: unknown }).imports)) {
            return false;
        }
    }
    if ('scopes' in input) {
        for (const value of Object.values(input)) {
            if (!verifySpecifierMap(value)) {
                return false;
            }
        }
    }
    return true;
}

