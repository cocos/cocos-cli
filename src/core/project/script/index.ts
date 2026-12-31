import { v4 } from 'node-uuid';
import { basename, join } from 'path';
import { existsSync, mkdir, readJSON } from 'fs-extra';
import { ProjectInfo, ProjectType } from '../@types/public';
import { safeOutputJSON } from '../utils';

import { createDefaultEngineSettings, defaultProjectSettings } from './settings-template';
import { GlobalPaths } from '../../../global';
import { importPackModule } from '../../packs';
import { clearProjectFormatModeCache } from '../../tscene/format-registry';

const { updateProjectPackage } = require('../../../../workflow/engine-path') as {
    updateProjectPackage: (root: string, change: (info: ProjectInfo) => void) => ProjectInfo;
};

// Apply direct edits made via getInfo() to the latest package under the same lock as PinK.
function applyEdits(target: Record<string, any>, saved: Record<string, any>, current: Record<string, any>) {
    for (const key of new Set([...Object.keys(saved), ...Object.keys(current)])) {
        if (JSON.stringify(saved[key]) === JSON.stringify(current[key])) continue;
        if (!Object.hasOwn(current, key)) {
            delete target[key];
        } else if (key === 'engineSdk' && current.engineSdk) {
            applyEdits(target.engineSdk ??= {}, saved.engineSdk ?? {}, current.engineSdk);
        } else {
            Object.defineProperty(target, key, { value: current[key], configurable: true, writable: true, enumerable: true });
        }
    }
}

export interface IProject {
    /**
     * Gets the project directory path
     *
     * @returns {string} The project directory path
     */
    get path(): string;

    /**
     * Gets the project type (2d or 3d)
     *
     * @returns {'2d' | '3d'} The project type
     */
    get type(): '2d' | '3d'

    /**
     * Gets the package.json file path
     *
     * @returns {string} The path to package.json file
     */
    get pkgPath(): string;

    /**
     * Gets the temp directory path
     *
     * @returns {string} The path to the temporary directory
     */
    get tmpDir(): string;

    /**
     * Gets the library directory path
     *
     * @returns {string} The path to the library directory
     */
    get libraryDir(): string;

    /**
     * Opens the project and loads project information
     *
     * @returns {Promise<boolean>} Returns true if the project was opened successfully, false otherwise
     */
    open(projectPath: string): Promise<boolean>;

    /**
     * Closes the project and saves current project information
     *
     * @returns {Promise<boolean>} Returns true if the project was closed successfully, false otherwise
     */
    close(): Promise<boolean>;

    /**
     * Gets the complete project information
     *
     * @returns {ProjectInfo} The complete project information object
     */
    getInfo(): ProjectInfo;

    /**
     * Gets specific project information by key path
     *
     * @param {string} key - The key path to access nested properties (e.g., 'creator.version')
     * @returns {any} The value at the specified key path, or null if not found
     */
    getInfo(key: string): any;

    /**
     * Gets project information with optional key path
     *
     * @param {string} [key] - Optional key path to access nested properties
     * @returns {ProjectInfo | any} Project information or specific value
     */
    getInfo(key?: string): ProjectInfo | any;

    /**
     * Updates specific project information by key path or complete info
     *
     * @param {string | ProjectInfo} keyOrValue - Either a key path string or complete ProjectInfo object
     * @param {ProjectInfo} [value] - The value to set when using key path (required if keyOrValue is string)
     * @returns {Promise<boolean>} Returns true if update was successful, false otherwise
     */
    updateInfo<T>(keyOrValue: string | ProjectInfo, value?: T): Promise<boolean>;
}

export class Project implements IProject {
    /**
     * The version of the Project
     */
    static readonly version = '4.0.0';

    private _projectPath: string = '';
    private _type: ProjectType = '3d';
    private _savedInfoJson?: string;
    private _info: ProjectInfo = {
        name: 'unknow',
        type: '3d',
        version: 'unknow',
        uuid: 'unknow',
        creator: {
            version: 'unknow',
        }
    };

    get path(): string {
        return this._projectPath;
    }

    get type(): '2d' | '3d' {
        return this._type;
    }

    static getPackageJsonPath(projectPath: string): string {
        return join(projectPath, 'package.json');
    }

    get pkgPath(): string {
        return Project.getPackageJsonPath(this._projectPath);
    }

    get tmpDir(): string {
        return join(this._projectPath, 'temp');
    }

    get libraryDir(): string {
        return join(this._projectPath, 'library');
    }

    public static create(projectPath: string, type?: ProjectType): Promise<boolean>;
    public static create(projectPath: string, type?: ProjectType, explicitSceneFormat?: 'text' | 'json'): Promise<boolean>;
    public static async create(
        projectPath: string,
        type: ProjectType = '3d',
        explicitSceneFormat?: 'text' | 'json',
    ): Promise<boolean> {
        try {
            const packageJSONPath = Project.getPackageJsonPath(projectPath);
            if (existsSync(packageJSONPath)) {
                throw new Error('Failed to create project, project exist');
            }
            const { selectProjectEngine } = await import('../../engine/selection');
            await selectProjectEngine();
            const sceneFormat: 'text' | 'json' = explicitSceneFormat
                ?? (process.env.COCOS_PROJECT_SCENE_FORMAT?.trim().toLowerCase() === 'text' ? 'text' : 'json');
            const createsScene = explicitSceneFormat !== undefined || sceneFormat === 'text';
            if (createsScene && sceneFormat === 'json') {
                const { prepareFormatDefaults } = await importPackModule<typeof import('../../tscene/defaults')>('tscene', 'core/tscene/defaults');
                await prepareFormatDefaults();
            }
            await mkdir(projectPath, { recursive: true });
            const requiredDirs = [
                join(projectPath, 'temp'),
                join(projectPath, 'library'),
                join(projectPath, 'settings', 'v2', 'packages')
            ].map(dir => !existsSync(dir) ? mkdir(dir, { recursive: true }) : Promise.resolve());

            await Promise.all(requiredDirs);
            const projectInfo = Project.generateProjectInfo(projectPath, type);
            if (!createsScene) {
                await safeOutputJSON(packageJSONPath, projectInfo);
            }
            
            // 写入默认的 settings
            const settingsDir = join(projectPath, 'settings', 'v2', 'packages');
            await safeOutputJSON(join(settingsDir, 'engine.json'), createDefaultEngineSettings(GlobalPaths.enginePath));
            await safeOutputJSON(join(settingsDir, 'project.json'), defaultProjectSettings);
            if (!createsScene) {
                return true;
            }
            const cocosConfig: Record<string, unknown> = {
                sceneFormat,
                engine: {
                    designResolution: {
                        width: defaultProjectSettings.general.designResolution.width,
                        height: defaultProjectSettings.general.designResolution.height,
                        fitWidth: true,
                        fitHeight: false,
                    },
                },
            };
            await safeOutputJSON(join(projectPath, 'settings', 'cocos.config.json'), cocosConfig);
            clearProjectFormatModeCache(projectPath);
            const { createSceneFile } = await importPackModule<typeof import('../../tscene/template')>('tscene', 'core/tscene/template');
            const scene = createSceneFile(projectPath, {
                file: sceneFormat === 'json' ? 'assets/Main.scene' : 'assets/Main.tscene',
                template: type === '2d' ? '2d' : '3d',
            });
            if (!scene.ok) {
                throw new Error(`Failed to create project, ${scene.message}`);
            }
            await safeOutputJSON(packageJSONPath, projectInfo);

            return true;
        } catch (error) {
            console.error(error);
            return false;
        }
    }

    public getInfo(): ProjectInfo;

    public getInfo(key: string): any;

    public getInfo(key?: string): ProjectInfo | any {
        if (typeof key !== 'string') {
            return this._info;
        }
        const keys = key.split('.');

        let current = this._info;
        for (const k of keys) {
            if (current === undefined || current === null) {
                return null;
            }
            current = current[k];
        }
        return current;
    }

    public async updateInfo<T>(keyOrValue: string | ProjectInfo, value?: T): Promise<boolean> {
        return this.saveInfo(info => {
            if (typeof keyOrValue === 'string') {
                const keys = keyOrValue.split('.');
                if (keys.some(key => key === '__proto__' || key === 'constructor' || key === 'prototype')) {
                    throw new Error('Invalid project property path');
                }
                let current = info;

                for (let i = 0; i < keys.length - 1; i++) {
                    const k = keys[i];
                    if (current[k] === undefined || current[k] === null) {
                        current[k] = {};
                    } else if (typeof current[k] !== 'object' || current[k] === null) {
                        throw new Error(`Cannot set property on non-object at path: ${keys.slice(0, i + 1).join('.')}`);
                    }
                    current = current[k];
                }

                const finalKey = keys[keys.length - 1];
                current[finalKey] = value;
            } else {
                Object.defineProperties(info, Object.getOwnPropertyDescriptors(keyOrValue));
            }
        });
    }

    private saveInfo(change?: (info: ProjectInfo) => void): boolean {
        try {
            this._info = updateProjectPackage(this.path, info => {
                if (this._savedInfoJson) applyEdits(info, JSON.parse(this._savedInfoJson), this._info);
                change?.(info);
            });
            this._savedInfoJson = JSON.stringify(this._info);
            return true;
        } catch {
            return false;
        }
    }

    public async open(projectPath: string): Promise<boolean> {
        const pkgPath = Project.getPackageJsonPath(projectPath);
        if (!existsSync(projectPath) || !existsSync(pkgPath)) {
            throw new Error(`Failed to open project ${projectPath} : package.json not found.`);
        }
        const info: ProjectInfo = await readJSON(pkgPath);
        if (!this.isValid(info)) {
            throw new Error(`Failed to open project ${projectPath}: package.json data error.`);
        }
        this._projectPath = projectPath;
        this._info = structuredClone(info);
        this._savedInfoJson = JSON.stringify(this._info);
        clearProjectFormatModeCache(projectPath);
        return true;
    }

    public async close(): Promise<boolean> {
        if (!this._savedInfoJson || this._savedInfoJson === JSON.stringify(this._info)) {
            return true;
        }
        return this.saveInfo();
    }

    /**
     * Generates project information object
     *
     * @param {string} projectPath - The project directory path
     * @param {ProjectType} type - The project type (2d or 3d)
     * @returns {ProjectInfo} Generated project information
     */
    private static generateProjectInfo(projectPath: string, type: ProjectType): ProjectInfo {
        return {
            name: basename(projectPath),
            type: type,
            version: Project.version,
            uuid: v4(),
            creator: {
                version: Project.version,
                dependencies: {}
            }
        };
    }

    /**
     * Validates if the project information is valid
     *
     * @param {ProjectInfo} info - The project information to validate
     * @returns {boolean} Returns true if the project info is valid, false otherwise
     */
    private isValid(info: ProjectInfo): boolean {
        return typeof info.type !== 'undefined' ||
            typeof info.version !== 'undefined' ||
            typeof info.creator !== 'undefined';
    }
}

export const project = new Project();
