import { ConfigurationManager } from '../script/manager';
import { configurationRegistry } from '../script/registry';
import { MessageType } from '../script/interface';
import * as fse from 'fs-extra';
import * as path from 'path';

// Mock dependencies
jest.mock('fs-extra');
jest.mock('../migration', () => ({
    CocosMigrationManager: {
        migrate: jest.fn()
    }
}));

// Mock the registry
jest.mock('../script/registry', () => ({
    configurationRegistry: {
        on: jest.fn(),
        getInstance: jest.fn()
    }
}));

const mockFse = fse as any;
const mockRegistry = configurationRegistry as jest.Mocked<typeof configurationRegistry>;

describe('ConfigurationManager', () => {
    let manager: ConfigurationManager;
    const projectPath = '/test/project';
    const configPath = path.join(projectPath, 'settings', ConfigurationManager.name);
    const localConfigPath = path.join(projectPath, 'profiles', ConfigurationManager.name);
    const mockExistingPaths = (...paths: string[]) => {
        mockFse.pathExists.mockImplementation(async (filePath: string) => paths.includes(filePath));
    };

    beforeEach(() => {
        manager = new ConfigurationManager();
        jest.clearAllMocks();

        // Reset static properties
        (ConfigurationManager as any).VERSION = '1.0.0';
    });

    describe('constructor', () => {
        it('should initialize with default values', () => {
            expect(manager['initialized']).toBe(false);
            expect(manager['configPath']).toBe('');
            expect(manager['localConfigPath']).toBe('');
            expect(manager['projectConfig']).toEqual({});
            expect(manager['localConfig']).toEqual({});
            expect(manager['version']).toBe('0.0.0');
            expect(manager['configurationMap']).toBeInstanceOf(Map);
        });
    });

    describe('initialize', () => {
        it('should initialize successfully with new project and load existing configuration', async () => {
            const { CocosMigrationManager } = require('../migration');
            CocosMigrationManager.migrate.mockResolvedValue({
                local: {},
                project: {},
            });

            // New project
            mockFse.pathExists.mockResolvedValue(false);
            mockFse.ensureDir.mockResolvedValue(undefined);
            mockFse.writeJSON.mockResolvedValue(undefined);

            await manager.initialize(projectPath);
            expect(manager['initialized']).toBe(true);
            expect(manager['configPath']).toBe(configPath);
            expect(manager['localConfigPath']).toBe(localConfigPath);
            expect(mockRegistry.on).toHaveBeenCalledWith(MessageType.Registry, expect.any(Function));
            expect(mockRegistry.on).toHaveBeenCalledWith(MessageType.UnRegistry, expect.any(Function));
            // 由于 projectConfig 初始为空，save 方法会直接返回，所以不会调用 writeJSON 或 ensureDir
            // 这是正确的行为，因为空的配置不需要保存

            // Existing configuration
            const existingConfig = { version: '1.0.0', module1: { key: 'value' } };
            mockExistingPaths(configPath);
            mockFse.readJSON.mockResolvedValue(existingConfig);

            const newManager = new ConfigurationManager();
            await newManager.initialize(projectPath);
            expect(newManager['projectConfig']).toEqual(existingConfig);
            expect(mockFse.readJSON).toHaveBeenCalledWith(configPath);
        });

        it('should load project and local configuration from separate files', async () => {
            const projectConfig = { version: '1.0.0', testModule: { projectKey: 'projectValue' } };
            const localConfig = { testModule: { localKey: 'localValue' } };

            mockFse.pathExists.mockImplementation(async (filePath: string) => {
                return filePath === configPath || filePath === localConfigPath;
            });
            mockFse.readJSON.mockImplementation(async (filePath: string) => {
                if (filePath === configPath) {
                    return projectConfig;
                }
                if (filePath === localConfigPath) {
                    return localConfig;
                }
                return {};
            });
            mockFse.ensureDir.mockResolvedValue(undefined);
            mockFse.writeJSON.mockResolvedValue(undefined);

            await manager.initialize(projectPath);

            expect(manager['projectConfig']).toEqual(projectConfig);
            expect(manager['localConfig']).toEqual(localConfig);
            expect(mockFse.readJSON).toHaveBeenCalledWith(configPath);
            expect(mockFse.readJSON).toHaveBeenCalledWith(localConfigPath);
        });

        it('should split legacy root configuration into settings and profiles directories', async () => {
            const legacyConfigPath = path.join(projectPath, ConfigurationManager.name);
            const legacyConfig = {
                version: '1.0.0',
                testModule: { key: 'value' },
                builder: {
                    common: { platform: 'web-desktop' },
                    platforms: {
                        'web-desktop': { startScene: 'scene-uuid' },
                    },
                    bundleConfig: { foo: true },
                },
                scene: {
                    tick: true,
                    camera: { fov: 45 },
                    gizmo: { is2D: true },
                    sceneView: { sceneLightOn: false },
                    'camera-infos': { node: { position: [0, 1, 2] } },
                    'camera-uuids': ['node'],
                },
            };

            mockFse.pathExists.mockImplementation(async (filePath: string) => {
                return filePath === legacyConfigPath;
            });
            mockFse.readJSON.mockImplementation(async (filePath: string) => {
                if (filePath === legacyConfigPath) {
                    return legacyConfig;
                }
                return {};
            });
            mockFse.ensureDir.mockResolvedValue(undefined);
            mockFse.writeJSON.mockResolvedValue(undefined);
            mockFse.remove.mockResolvedValue(undefined);

            await manager.initialize(projectPath);

            expect(mockFse.writeJSON).toHaveBeenCalledWith(
                `${configPath}.${process.pid}.tmp`,
                {
                    version: '1.0.0',
                    testModule: { key: 'value' },
                    builder: {
                        bundleConfig: { foo: true },
                    },
                    scene: {
                        tick: true,
                    },
                    $schema: '../temp/cocos.config.schema.json',
                },
                { spaces: 4 }
            );
            expect(mockFse.writeJSON).toHaveBeenCalledWith(
                localConfigPath,
                {
                    builder: {
                        common: { platform: 'web-desktop' },
                        platforms: {
                            'web-desktop': { startScene: 'scene-uuid' },
                        },
                    },
                    scene: {
                        camera: { fov: 45 },
                        gizmo: { is2D: true },
                        sceneView: { sceneLightOn: false },
                        'camera-infos': { node: { position: [0, 1, 2] } },
                        'camera-uuids': ['node'],
                    },
                    version: '1.0.0',
                },
                { spaces: 4 }
            );
            expect(mockFse.remove).toHaveBeenCalledWith(legacyConfigPath);
        });

        it('should create a profiles config file when legacy root config has no local keys', async () => {
            const legacyConfigPath = path.join(projectPath, ConfigurationManager.name);
            const legacyConfig = {
                version: '1.0.0',
                testModule: { key: 'value' },
                scene: {
                    tick: true,
                },
            };

            mockFse.pathExists.mockImplementation(async (filePath: string) => {
                return filePath === legacyConfigPath;
            });
            mockFse.readJSON.mockImplementation(async (filePath: string) => {
                if (filePath === legacyConfigPath) {
                    return legacyConfig;
                }
                return {};
            });
            mockFse.ensureDir.mockResolvedValue(undefined);
            mockFse.writeJSON.mockResolvedValue(undefined);
            mockFse.remove.mockResolvedValue(undefined);

            await manager.initialize(projectPath);

            expect(mockFse.writeJSON).toHaveBeenCalledWith(
                localConfigPath,
                {
                    version: '1.0.0',
                },
                { spaces: 4 }
            );
            expect(mockFse.remove).toHaveBeenCalledWith(legacyConfigPath);
        });

        it('should not let legacy root configuration override existing scoped files', async () => {
            const legacyConfigPath = path.join(projectPath, ConfigurationManager.name);
            const projectConfig = {
                version: '1.0.0',
                builder: {
                    bundleConfig: { from: 'settings' },
                },
                scene: {
                    tick: false,
                },
            };
            const localConfig = {
                builder: {
                    common: { platform: 'web-mobile' },
                },
            };
            const legacyConfig = {
                version: '0.9.0',
                builder: {
                    common: { platform: 'web-desktop', outputName: 'legacy' },
                    bundleConfig: { from: 'root' },
                },
                scene: {
                    tick: true,
                    camera: { fov: 60 },
                },
                testModule: { fromRoot: true },
            };

            mockExistingPaths(configPath, localConfigPath, legacyConfigPath);
            mockFse.readJSON.mockImplementation(async (filePath: string) => {
                if (filePath === configPath) {
                    return projectConfig;
                }
                if (filePath === localConfigPath) {
                    return localConfig;
                }
                if (filePath === legacyConfigPath) {
                    return legacyConfig;
                }
                return {};
            });
            mockFse.ensureDir.mockResolvedValue(undefined);
            mockFse.writeJSON.mockResolvedValue(undefined);
            mockFse.remove.mockResolvedValue(undefined);

            await manager.initialize(projectPath);

            expect(mockFse.writeJSON).toHaveBeenCalledWith(
                `${configPath}.${process.pid}.tmp`,
                {
                    version: '1.0.0',
                    builder: {
                        bundleConfig: { from: 'settings' },
                    },
                    scene: {
                        tick: false,
                    },
                    testModule: { fromRoot: true },
                    $schema: '../temp/cocos.config.schema.json',
                },
                { spaces: 4 }
            );
            expect(mockFse.writeJSON).toHaveBeenCalledWith(
                localConfigPath,
                {
                    builder: {
                        common: { platform: 'web-mobile', outputName: 'legacy' },
                    },
                    scene: {
                        camera: { fov: 60 },
                    },
                    version: '1.0.0',
                },
                { spaces: 4 }
            );
            expect(mockFse.remove).toHaveBeenCalledWith(legacyConfigPath);
        });

        it('should handle errors and not initialize twice', async () => {
            const { CocosMigrationManager } = require('../migration');
            CocosMigrationManager.migrate.mockResolvedValue({
                local: {},
                project: {},
            });

            // File read errors
            mockFse.pathExists.mockResolvedValue(true);
            mockFse.readJSON.mockRejectedValue(new Error('Read error'));
            mockFse.ensureDir.mockResolvedValue(undefined);
            mockFse.writeJSON.mockResolvedValue(undefined);
            await expect(manager.initialize(projectPath)).rejects.toThrow('Read error');
            expect(manager['initialized']).toBe(false);
            expect(mockRegistry.on).not.toHaveBeenCalled();
            expect(CocosMigrationManager.migrate).not.toHaveBeenCalled();
            expect(mockFse.writeJSON).not.toHaveBeenCalled();

            // Not initialize twice
            mockFse.pathExists.mockResolvedValue(false);
            await manager.initialize(projectPath);
            await manager.initialize(projectPath);
            expect(mockRegistry.on).toHaveBeenCalledTimes(2); // Only called once per event type
        });
    });

    describe('get', () => {
        beforeEach(async () => {
            mockFse.pathExists.mockResolvedValue(false);
            mockFse.ensureDir.mockResolvedValue(undefined);
            mockFse.writeJSON.mockResolvedValue(undefined);
            await manager.initialize(projectPath);
        });

        it('should get configuration values and handle errors', async () => {
            const mockInstance = {
                get: jest.fn().mockResolvedValue('testValue')
            };
            mockRegistry.getInstance.mockReturnValue(mockInstance as any);

            // Get with default scope
            const result1 = await manager.get('testModule.testKey');
            expect(result1).toBe('testValue');
            expect(mockInstance.get).toHaveBeenCalledWith('testKey', undefined);

            // Get with specific scope
            mockInstance.get.mockResolvedValue('defaultValue');
            const result2 = await manager.get('testModule.testKey', 'default');
            expect(result2).toBe('defaultValue');
            expect(mockInstance.get).toHaveBeenCalledWith('testKey', 'default');

            // Invalid key
            await expect(manager.get('testModule.')).rejects.toThrow(
                '[Configuration] 获取配置失败：Error: 配置键名不能为空'
            );

            // Unregistered module
            mockRegistry.getInstance.mockReturnValue(undefined);
            await expect(manager.get('unregisteredModule.testKey')).rejects.toThrow(
                '[Configuration] 设置配置错误，unregisteredModule 未注册'
            );

            // Not initialized
            const uninitializedManager = new ConfigurationManager();
            await expect(uninitializedManager.get('testModule.testKey')).rejects.toThrow(
                '[Configuration] 获取配置失败：Error: [Configuration] 未初始化'
            );
        });
    });

    describe('set', () => {
        beforeEach(async () => {
            mockFse.pathExists.mockResolvedValue(false);
            mockFse.ensureDir.mockResolvedValue(undefined);
            mockFse.writeJSON.mockResolvedValue(undefined);
            await manager.initialize(projectPath);
        });

        it('should set configuration values and handle errors', async () => {
            const mockInstance = {
                set: jest.fn().mockResolvedValue(true)
            };
            mockRegistry.getInstance.mockReturnValue(mockInstance as any);

            // Set with default scope
            const result1 = await manager.set('testModule.testKey', 'testValue');
            expect(result1).toBe(true);
            expect(mockInstance.set).toHaveBeenCalledWith('testKey', 'testValue', 'project');

            // Set with specific scope
            const result2 = await manager.set('testModule.testKey', 'testValue', 'default');
            expect(result2).toBe(true);
            expect(mockInstance.set).toHaveBeenCalledWith('testKey', 'testValue', 'default');

            // Set with local scope
            const result3 = await manager.set('testModule.testKey', 'localValue', 'local');
            expect(result3).toBe(true);
            expect(mockInstance.set).toHaveBeenCalledWith('testKey', 'localValue', 'local');

            // Invalid key
            await expect(manager.set('testModule.', 'testValue')).rejects.toThrow(
                '[Configuration] 更新配置失败：Error: 配置键名不能为空'
            );

            // Unregistered module
            mockRegistry.getInstance.mockReturnValue(undefined);
            await expect(manager.set('unregisteredModule.testKey', 'testValue')).rejects.toThrow(
                '[Configuration] 更新配置失败：Error: [Configuration] 设置配置错误，unregisteredModule 未注册'
            );

            // Not initialized
            const uninitializedManager = new ConfigurationManager();
            await expect(uninitializedManager.set('testModule.testKey', 'testValue')).rejects.toThrow(
                '[Configuration] 更新配置失败：Error: [Configuration] 未初始化'
            );
        });
    });

    describe('getConfigPath', () => {
        beforeEach(async () => {
            mockFse.pathExists.mockResolvedValue(false);
            mockFse.ensureDir.mockResolvedValue(undefined);
            mockFse.writeJSON.mockResolvedValue(undefined);
            await manager.initialize(projectPath);
        });

        it('should return the config file path after initialization', async () => {
            await expect(manager.getConfigPath()).resolves.toBe(configPath);
        });

        it('should return the local config file path after initialization', async () => {
            await expect(manager.getConfigPath('local')).resolves.toBe(localConfigPath);
        });

        it('should throw when called before initialization', async () => {
            const uninitializedManager = new ConfigurationManager();

            await expect(uninitializedManager.getConfigPath()).rejects.toThrow(
                'Failed to get configuration file path'
            );
        });
    });

    describe('remove', () => {
        beforeEach(async () => {
            mockFse.pathExists.mockResolvedValue(false);
            mockFse.ensureDir.mockResolvedValue(undefined);
            mockFse.writeJSON.mockResolvedValue(undefined);
            await manager.initialize(projectPath);
        });

        it('should remove configuration values and handle errors', async () => {
            const mockInstance = {
                remove: jest.fn().mockResolvedValue(true)
            };
            mockRegistry.getInstance.mockReturnValue(mockInstance as any);

            // Remove with default scope
            const result1 = await manager.remove('testModule.testKey');
            expect(result1).toBe(true);
            expect(mockInstance.remove).toHaveBeenCalledWith('testKey', 'project');

            // Remove with specific scope
            const result2 = await manager.remove('testModule.testKey', 'default');
            expect(result2).toBe(true);
            expect(mockInstance.remove).toHaveBeenCalledWith('testKey', 'default');

            // Remove with local scope
            const result3 = await manager.remove('testModule.testKey', 'local');
            expect(result3).toBe(true);
            expect(mockInstance.remove).toHaveBeenCalledWith('testKey', 'local');

            // Invalid key
            await expect(manager.remove('testModule.')).rejects.toThrow(
                '[Configuration] 移除配置失败：Error: 配置键名不能为空'
            );

            // Unregistered module
            mockRegistry.getInstance.mockReturnValue(undefined);
            await expect(manager.remove('unregisteredModule.testKey')).rejects.toThrow(
                '[Configuration] 移除配置失败：Error: [Configuration] 设置配置错误，unregisteredModule 未注册'
            );

            // Not initialized
            const uninitializedManager = new ConfigurationManager();
            await expect(uninitializedManager.remove('testModule.testKey')).rejects.toThrow(
                '[Configuration] 移除配置失败：Error: [Configuration] 未初始化'
            );
        });
    });

    describe('event handling', () => {
        beforeEach(async () => {
            mockFse.pathExists.mockResolvedValue(false);
            mockFse.ensureDir.mockResolvedValue(undefined);
            mockFse.writeJSON.mockResolvedValue(undefined);
            await manager.initialize(projectPath);
        });

        it('should handle registry and unregistry events', async () => {
            // Registry event
            const mockInstance = {
                on: jest.fn(),
                moduleName: 'testModule',
                getAll: jest.fn().mockReturnValue({ key: 'value' })
            };

            const onRegistryHandler = mockRegistry.on.mock.calls.find(
                call => call[0] === MessageType.Registry
            )?.[1] as (instance: typeof mockInstance) => void;

            expect(onRegistryHandler).toBeDefined();
            await onRegistryHandler(mockInstance);
            expect(mockInstance.on).toHaveBeenCalledWith(MessageType.Save, expect.any(Function));
            expect(manager['configurationMap'].has('testModule')).toBe(true);

            // Unregistry event
            const mockUnregistryInstance = {
                off: jest.fn(),
                moduleName: 'testModule'
            };

            const onUnRegistryHandler = mockRegistry.on.mock.calls.find(
                call => call[0] === MessageType.UnRegistry
            )?.[1] as (instance: typeof mockUnregistryInstance) => void;

            expect(onUnRegistryHandler).toBeDefined();
            await onUnRegistryHandler(mockUnregistryInstance);
            expect(mockUnregistryInstance.off).toHaveBeenCalledWith(MessageType.Save, expect.any(Function));
            expect(manager['configurationMap'].has('testModule')).toBe(false);
        });

        it('should save project and local data through separate registry save events', async () => {
            const mockInstance = {
                on: jest.fn(),
                moduleName: 'testModule',
                getAll: jest.fn((scope) => scope === 'local'
                    ? { localKey: 'localValue' }
                    : { projectKey: 'projectValue' }),
            };

            const onRegistryHandler = mockRegistry.on.mock.calls.find(
                call => call[0] === MessageType.Registry
            )?.[1] as (instance: typeof mockInstance) => void;

            expect(onRegistryHandler).toBeDefined();
            await onRegistryHandler(mockInstance);

            const saveHandler = mockInstance.on.mock.calls.find(
                call => call[0] === MessageType.Save
            )?.[1] as (instance: typeof mockInstance, scope?: 'project' | 'local') => void;

            mockFse.writeJSON.mockClear();

            await saveHandler(mockInstance);
            await saveHandler(mockInstance, 'local');

            expect(mockInstance.getAll).toHaveBeenCalledWith('project');
            expect(mockInstance.getAll).toHaveBeenCalledWith('local');
            expect(mockFse.writeJSON).toHaveBeenCalledWith(
                `${configPath}.${process.pid}.tmp`,
                {
                    testModule: { projectKey: 'projectValue' },
                    version: '1.0.0',
                    $schema: '../temp/cocos.config.schema.json',
                },
                { spaces: 4 }
            );
            expect(mockFse.writeJSON).toHaveBeenCalledWith(
                localConfigPath,
                {
                    testModule: { localKey: 'localValue' },
                    version: '1.0.0',
                },
                { spaces: 4 }
            );
        });
    });

    describe('migration', () => {
        it('should perform migration when version is lower and not when same or higher', async () => {
            const { CocosMigrationManager } = require('../migration');
            manager.reset();
            const migratedConfig = {
                project: {
                    migratedKey: 'migratedValue'
                },
                local: {
                    builder: {
                        common: {
                            platform: 'web-desktop',
                        },
                    },
                },
            };
            CocosMigrationManager.migrate.mockResolvedValue(migratedConfig);

            // Lower version - should migrate
            mockExistingPaths(configPath);
            mockFse.readJSON.mockResolvedValue({ version: '0.9.0' });
            mockFse.ensureDir.mockResolvedValue(undefined);
            mockFse.writeJSON.mockResolvedValue(undefined);

            await manager.initialize(projectPath);
            expect(CocosMigrationManager.migrate).toHaveBeenCalledWith(projectPath);
            expect(manager['projectConfig']).toEqual({
                version: '1.0.0',
                migratedKey: 'migratedValue',
                $schema: '../temp/cocos.config.schema.json'
            });
            expect(manager['localConfig']).toEqual({
                builder: {
                    common: {
                        platform: 'web-desktop',
                    },
                },
                version: '1.0.0',
            });
            expect(mockFse.writeJSON).toHaveBeenCalledWith(
                localConfigPath,
                {
                    builder: {
                        common: {
                            platform: 'web-desktop',
                        },
                    },
                    version: '1.0.0',
                },
                { spaces: 4 }
            );
            expect(manager['version']).toBe('1.0.0');
            // Same version - should not migrate (migrate method checks version)
            const newManager = new ConfigurationManager();
            mockFse.readJSON.mockResolvedValue({ version: '1.0.0' });
            await newManager.initialize(projectPath);
            // migrate is called but returns early due to same version
            // Note: CocosMigrationManager is a singleton, so it's only called once
            expect(CocosMigrationManager.migrate).toHaveBeenCalledTimes(1);
        });
    });

    describe('save and static properties', () => {
        beforeEach(async () => {
            mockFse.pathExists.mockResolvedValue(false);
            mockFse.ensureDir.mockResolvedValue(undefined);
            mockFse.writeJSON.mockResolvedValue(undefined);
            // 重置 manager 状态
            manager.reset();
            await manager.initialize(projectPath);
        });

        it('should save configuration and have correct static properties', async () => {
            // Save configuration
            manager['projectConfig'] = { version: '1.0.0', test: 'value' };
            await manager['save']();
            expect(mockFse.ensureDir).toHaveBeenCalledWith(path.dirname(configPath));
            // 采用「写临时文件 + 原子重命名」的方式落盘（见 writeConfigWithRetry），
            // 因此 writeJSON 写入的是临时路径，随后 move 到最终 configPath。
            const tmpPath = `${configPath}.${process.pid}.tmp`;
            expect(mockFse.writeJSON).toHaveBeenCalledWith(
                tmpPath,
                { version: '1.0.0', test: 'value', $schema: '../temp/cocos.config.schema.json' },
                { spaces: 4 }
            );
            expect(mockFse.move).toHaveBeenCalledWith(tmpPath, configPath, { overwrite: true });

            // Handle save errors
            mockFse.writeJSON.mockRejectedValue(new Error('Save error'));
            await expect(manager['save']()).rejects.toThrow('Save error');

            // Static properties
            expect(ConfigurationManager.VERSION).toBe('1.0.0');
            expect(ConfigurationManager.name).toBe('cocos.config.json');
        });

        it('should save local configuration to profiles directory', async () => {
            manager['localConfig'] = { test: 'localValue' };

            await manager['save'](true, 'local');

            expect(mockFse.ensureDir).toHaveBeenCalledWith(path.dirname(localConfigPath));
            expect(mockFse.writeJSON).toHaveBeenCalledWith(
                localConfigPath,
                { test: 'localValue', version: '1.0.0' },
                { spaces: 4 }
            );
        });

        it('should serialize concurrent saves for the same config file', async () => {
            manager['projectConfig'] = { version: '1.0.0', test: 'value' };
            mockFse.writeJSON.mockClear();

            let activeWrites = 0;
            let maxConcurrentWrites = 0;
            let releaseWrite: (() => void) | undefined;
            const writeGate = new Promise<void>((resolve) => {
                releaseWrite = resolve;
            });

            mockFse.writeJSON.mockImplementation(async () => {
                activeWrites++;
                maxConcurrentWrites = Math.max(maxConcurrentWrites, activeWrites);
                await writeGate;
                activeWrites--;
            });

            const firstSave = manager['save']();
            const secondSave = manager['save']();

            await new Promise((resolve) => setImmediate(resolve));

            expect(mockFse.writeJSON).toHaveBeenCalledTimes(1);

            releaseWrite?.();

            await Promise.all([firstSave, secondSave]);

            expect(mockFse.writeJSON).toHaveBeenCalledTimes(2);
            expect(maxConcurrentWrites).toBe(1);
        });

        it('should serialize concurrent local saves for the local config file', async () => {
            manager['localConfig'] = { test: 'localValue' };
            mockFse.writeJSON.mockClear();

            let activeWrites = 0;
            let maxConcurrentWrites = 0;
            let releaseWrite: (() => void) | undefined;
            const writeGate = new Promise<void>((resolve) => {
                releaseWrite = resolve;
            });

            mockFse.writeJSON.mockImplementation(async () => {
                activeWrites++;
                maxConcurrentWrites = Math.max(maxConcurrentWrites, activeWrites);
                await writeGate;
                activeWrites--;
            });

            const firstSave = manager['save']('local');
            const secondSave = manager['save']('local');

            await new Promise((resolve) => setImmediate(resolve));

            expect(mockFse.writeJSON).toHaveBeenCalledTimes(1);

            releaseWrite?.();

            await Promise.all([firstSave, secondSave]);

            expect(mockFse.writeJSON).toHaveBeenCalledTimes(2);
            expect(maxConcurrentWrites).toBe(1);
        });
    });

    describe('Edge cases and error handling', () => {
        beforeEach(async () => {
            mockFse.pathExists.mockResolvedValue(false);
            mockFse.ensureDir.mockResolvedValue(undefined);
            mockFse.writeJSON.mockResolvedValue(undefined);
            await manager.initialize(projectPath);
        });

        it('should handle complex operations and initialization errors', async () => {
            const mockInstance = {
                get: jest.fn().mockResolvedValue('complexValue'),
                set: jest.fn().mockResolvedValue(true),
                remove: jest.fn().mockResolvedValue(true)
            };
            mockRegistry.getInstance.mockReturnValue(mockInstance as any);

            // Complex nested operations
            const result1 = await manager.get('testModule.nested.deep.key');
            const result2 = await manager.set('testModule.nested.deep.key', 'newValue');
            const result3 = await manager.remove('testModule.nested.deep.key');
            const result4 = await manager.get('testModule.items.0');

            expect(result1).toBe('complexValue');
            expect(result2).toBe(true);
            expect(result3).toBe(true);
            expect(result4).toBe('complexValue');

            // Concurrent operations
            const promises = [
                await manager.get('testModule.key1'),
                await manager.set('testModule.key2', 'value2'),
                await manager.remove('testModule.key3')
            ];
            const results = await Promise.all(promises);
            expect(results).toEqual(['complexValue', true, true]);

            // Initialization errors
            const invalidManager = new ConfigurationManager();
            await expect(invalidManager.initialize('')).resolves.not.toThrow();

            const errorManager = new ConfigurationManager();
            mockFse.pathExists.mockRejectedValue(new Error('File system error'));
            await expect(errorManager.initialize(projectPath)).rejects.toThrow('File system error');

            const writeErrorManager = new ConfigurationManager();
            mockFse.pathExists.mockResolvedValue(false);
            mockFse.writeJSON.mockRejectedValue(new Error('Write error'));
            await expect(writeErrorManager.initialize(projectPath)).resolves.not.toThrow();
        });
    });

    describe('configs should be initialized from projectConfig', () => {
        // 提取重复的项目配置对象
        const existingProjectConfig = {
            version: '1.0.0',
            testModule: {
                existingKey: 'existingValue',
                nested: {
                    existingNestedKey: 'existingNestedValue'
                }
            }
        };

        it('should initialize configs from existing projectConfig when registering configuration', async () => {
            // 模拟配置文件存在并包含配置
            mockExistingPaths(configPath);
            mockFse.readJSON.mockResolvedValue(existingProjectConfig);
            mockFse.ensureDir.mockResolvedValue(undefined);
            mockFse.writeJSON.mockResolvedValue(undefined);

            const newManager = new ConfigurationManager();
            await newManager.initialize(projectPath);

            // 验证 projectConfig 已正确加载
            expect(newManager['projectConfig']).toEqual(existingProjectConfig);

            // 模拟配置实例注册 - 使用 BaseConfiguration 类型
            const mockInstance = {
                moduleName: 'testModule',
                configs: {}, // 模拟 BaseConfiguration 的 configs 属性
                localConfigs: {}, // local 作用域桶
                getAll: jest.fn().mockReturnValue({}), // 初始返回空对象
                on: jest.fn(),
                emit: jest.fn(),
                set: jest.fn().mockResolvedValue(true)
            };

            // 获取注册事件处理器
            const onRegistryHandler = mockRegistry.on.mock.calls.find(
                call => call[0] === MessageType.Registry
            )?.[1] as (instance: typeof mockInstance) => void;

            expect(onRegistryHandler).toBeDefined();

            // 执行注册事件处理器
            await onRegistryHandler(mockInstance);

            // 验证修复：注册时应该从 projectConfig 中初始化配置
            // 期望的行为：configs 应该包含 projectConfig.testModule 的值
            expect(mockInstance.configs).toEqual({
                existingKey: 'existingValue',
                nested: {
                    existingNestedKey: 'existingNestedValue'
                }
            });

            // 模拟 Save 事件触发（当配置被修改时）
            const saveHandler = mockInstance.on.mock.calls.find(
                call => call[0] === MessageType.Save
            )?.[1] as (instance: typeof mockInstance, scope?: 'project' | 'local') => void;

            expect(saveHandler).toBeDefined();

            // 更新 getAll 返回值以反映初始化后的配置
            mockInstance.getAll.mockReturnValue(mockInstance.configs);

            await saveHandler(mockInstance);

            // 验证修复：Save 时应该保存正确的配置，而不是空对象
            expect(mockInstance.getAll).toHaveBeenCalledWith('project');
            expect(mockFse.writeJSON).toHaveBeenCalledWith(
                `${configPath}.${process.pid}.tmp`,
                expect.objectContaining({
                    testModule: {
                        existingKey: 'existingValue',
                        nested: {
                            existingNestedKey: 'existingNestedValue'
                        }
                    }
                }),
                { spaces: 4 }
            );
        });

        it('should throw error when registering non-BaseConfiguration instances', async () => {
            // 模拟配置文件存在并包含配置
            mockExistingPaths(configPath);
            mockFse.readJSON.mockResolvedValue(existingProjectConfig);
            mockFse.ensureDir.mockResolvedValue(undefined);
            mockFse.writeJSON.mockResolvedValue(undefined);

            const newManager = new ConfigurationManager();
            await newManager.initialize(projectPath);

            // 模拟非 BaseConfiguration 类型的配置实例
            const mockInstance = {
                moduleName: 'testModule',
                getAll: jest.fn().mockReturnValue({}),
                on: jest.fn(),
                emit: jest.fn(),
                set: jest.fn().mockResolvedValue(true)
            };

            // 获取注册事件处理器
            const onRegistryHandler = mockRegistry.on.mock.calls.find(
                call => call[0] === MessageType.Registry
            )?.[1] as (instance: typeof mockInstance) => void;

            expect(onRegistryHandler).toBeDefined();

            // 执行注册事件处理器应该抛出错误
            try {
                await onRegistryHandler(mockInstance);
                fail('Expected an error to be thrown');
            } catch (error) {
                expect((error as Error).message).toContain('配置实例必须是 BaseConfiguration 类型');
            }
        });
    });
});
