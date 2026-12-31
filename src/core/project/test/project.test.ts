import { project, Project } from '../../project/script';
import { ProjectInfo } from '../@types/public';
import { safeOutputJSON } from '../utils';
import { existsSync, readJSON } from 'fs-extra';
import { join } from 'path';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { v4 } from 'node-uuid';

// Mock dependencies
jest.mock('fs-extra');
jest.mock('node-uuid');
jest.mock('../utils');

const mockExistsSync = existsSync as jest.MockedFunction<typeof existsSync>;
const mockReadJSON = readJSON as unknown as jest.MockedFunction<(file: string) => Promise<any>>;
const mockSafeOutputJSON = safeOutputJSON as jest.MockedFunction<typeof safeOutputJSON>;
const mockV4 = v4 as jest.MockedFunction<typeof v4>;

describe('Project', () => {
    const mockProjectPath = '/test/project';
    const mockPackageJsonPath = join(mockProjectPath, 'package.json');


    const mockProjectInfo: ProjectInfo = {
        name: 'test-project',
        type: '3d',
        version: '4.0.0',
        uuid: 'test-uuid-123',
        creator: {
            version: '4.0.0',
            dependencies: {}
        }
    };

    beforeEach(() => {
        jest.clearAllMocks();
        mockV4.mockReturnValue('test-uuid-123' as any);
        mockSafeOutputJSON.mockResolvedValue(true);
    });

    describe('create method', () => {
        test('should create project successfully', async () => {
            mockExistsSync.mockImplementation(() => false);
            const ok = await Project.create(mockProjectPath, '3d');
            expect(ok).toBe(true);
            expect(mockSafeOutputJSON).toHaveBeenCalled();
        });

        test('should return false if project already exists', async () => {
            mockExistsSync.mockImplementation((path) => {
                if (path === mockProjectPath) return true;
                return path === join(mockProjectPath, 'package.json');

            });

            const ok = await Project.create(mockProjectPath, '3d');
            expect(ok).toBe(false);
        });
    });

    describe('open method', () => {
        beforeEach(() => {
            mockExistsSync.mockReset();
        });

        test('should throw error when project path exists but package.json does not', async () => {
            mockExistsSync.mockImplementation((path) => {
                if (path === mockProjectPath) return true;
                if (path === mockPackageJsonPath) return false;
                return false;
            });

            await expect(project.open(mockProjectPath)).rejects.toThrow();
        });

        test('should load project info when project path and package.json exist', async () => {
            mockExistsSync.mockImplementation((path) => {
                if (path === mockProjectPath) return true;
                return path === mockPackageJsonPath;

            });
            mockReadJSON.mockImplementation(async () => structuredClone(mockProjectInfo));

            const result = await project.open(mockProjectPath);

            expect(result).toBe(true);
            expect(mockReadJSON).toHaveBeenCalledWith(mockPackageJsonPath);
            expect(project.getInfo()).toEqual(mockProjectInfo);
        });

        test('should throw error when package.json data is invalid', async () => {
            mockExistsSync.mockImplementation((path) => {
                if (path === mockProjectPath) return true;
                return path === mockPackageJsonPath;

            });
            mockReadJSON.mockResolvedValue({ invalid: 'data' });

            await expect(project.open(mockProjectPath)).rejects.toThrow();
        });
    });

    describe('close method', () => {
        test('opening and closing a project do not rewrite package.json', async () => {
            mockExistsSync.mockReturnValue(true);
            mockReadJSON.mockImplementation(async () => structuredClone(mockProjectInfo));
            await project.open(mockProjectPath);
            expect(await project.close()).toBe(true);
            expect(mockSafeOutputJSON).not.toHaveBeenCalled();
        });
    });

    describe('getInfo method', () => {

        beforeEach(async () => {
            mockExistsSync.mockReset();
            mockExistsSync.mockImplementation(() => false);
            await Project.create(mockProjectPath);
            mockExistsSync.mockImplementation((path) => path === mockProjectPath || path === mockPackageJsonPath);
            mockReadJSON.mockImplementation(async () => structuredClone(mockProjectInfo));
            await project.open(mockProjectPath);
        });

        test('should return full project info when called without key', () => {
            const result = project.getInfo();

            expect(result).toEqual(mockProjectInfo);
        });

        test('should return value when called with valid key path', () => {
            const result = project.getInfo('name');

            expect(result).toBe('test-project');
        });

        test('should return nested value when called with nested key path', () => {
            const result = project.getInfo('creator.version');

            expect(result).toBe('4.0.0');
        });

        test('should return null when called with non-existing key path', () => {
            const result = project.getInfo('nonexistent.key');

            expect(result).toBe(null);
        });

        test('should return undefined when called with empty key string', () => {
            const result = project.getInfo('');

            expect(result).toBe(undefined);
        });
    });

    describe('updateInfo method', () => {

        let root: string;
        let file: string;
        beforeEach(async () => {
            root = mkdtempSync(join(tmpdir(), 'project-update-'));
            file = join(root, 'package.json');
            writeFileSync(file, JSON.stringify(mockProjectInfo));
            mockExistsSync.mockReturnValue(true);
            mockReadJSON.mockImplementation(async () => structuredClone(mockProjectInfo));
            await project.open(root);
        });
        afterEach(() => rmSync(root, { recursive: true, force: true }));

        test('should update successfully with full ProjectInfo object', async () => {
            const newInfo: ProjectInfo = {
                ...mockProjectInfo,
                name: 'updated-project',
                version: '4.1.0'
            };

            const result = await project.updateInfo(newInfo);

            expect(result).toBe(true);
            expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(newInfo);
        });

        test('should update successfully with key-value pair', async () => {
            const result = await project.updateInfo('name', 'updated-name');

            expect(result).toBe(true);
            expect(project.getInfo('name')).toBe('updated-name');
            expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(project.getInfo());
        });

        test('preserves concurrent PinK selection changes when saving direct edits', async () => {
            const selection = { type: 'official', version: '4.0.0' };
            writeFileSync(file, JSON.stringify({ ...mockProjectInfo, engineSdk: { selection } }));
            project.getInfo().creator.version = 'edited';
            project.getInfo().engineSdk = { fallbackCli: { version: '0.2.0' } };
            expect(await project.close()).toBe(true);
            const saved = JSON.parse(readFileSync(file, 'utf8'));
            expect(saved.creator.version).toBe('edited');
            expect(saved.engineSdk).toEqual({ selection, fallbackCli: { version: '0.2.0' } });
        });

        test('merges a full project snapshot with newer PinK bindings under the package lock', async () => {
            const initial = { type: 'official', version: '4.0.0' } as const;
            expect(await project.updateInfo('engineSdk.selection', initial)).toBe(true);
            const snapshot = structuredClone(project.getInfo());
            const selection = { type: 'custom', version: '4.0.1', dirName: 'team' } as const;
            const fallbackCli = { version: '0.2.0' };
            writeFileSync(file, JSON.stringify({ ...mockProjectInfo, engineSdk: { selection, fallbackCli } }));

            expect(await project.updateInfo({ ...snapshot, name: 'renamed' })).toBe(true);
            expect(project.getInfo()).toEqual({ ...mockProjectInfo, name: 'renamed', engineSdk: { selection, fallbackCli } });
            expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(project.getInfo());

            // Changing the engine explicitly must still preserve a newer CLI fallback.
            const nextCli = { version: '0.2.1' };
            writeFileSync(file, JSON.stringify({ ...project.getInfo(), engineSdk: { selection, fallbackCli: nextCli } }));
            expect(await project.updateInfo({
                ...project.getInfo(), engineSdk: { selection: initial, fallbackCli },
            })).toBe(true);
            expect(JSON.parse(readFileSync(file, 'utf8')).engineSdk).toEqual({ selection: initial, fallbackCli: nextCli });
        });

        test('updates the engineSdk selection as a nested project binding', async () => {
            const engine = { type: 'official', version: '4.0.0' };
            expect(await project.updateInfo('engineSdk.selection', engine)).toBe(true);
            expect(project.getInfo('engineSdk.selection')).toEqual(engine);
            expect(await project.updateInfo('engineSdk.selection.version', '4.0.1')).toBe(true);
            expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
                ...mockProjectInfo, engineSdk: { selection: { ...engine, version: '4.0.1' } },
            });
        });

        test('should update successfully with nested key-value pair', async () => {
            const result = await project.updateInfo('creator.version', '4.1.0');

            expect(result).toBe(true);
            expect(project.getInfo('creator.version')).toBe('4.1.0');
            expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(project.getInfo());
        });

        test('should create intermediate objects for non-existing nested path', async () => {
            const result = await project.updateInfo('new.nested.property', 'test-value');

            expect(result).toBe(true);
            expect(project.getInfo('new.nested.property')).toBe('test-value');
            expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(project.getInfo());
        });

        test('updateInfo should create intermediate objects for deep nested path', async () => {

            const result = await project.updateInfo('a.b.c.d', 'deep-value');

            expect(result).toBe(true);
            expect(project.getInfo('a.b.c.d')).toBe('deep-value');
            expect(project.getInfo('a')).toEqual({
                b: {
                    c: {
                        d: 'deep-value'
                    }
                }
            });
        });

        test('should not recreate a package deleted since open', async () => {
            rmSync(file);
            expect(await project.updateInfo('name', 'updated-name')).toBe(false);
            expect(project.getInfo('name')).toBe(mockProjectInfo.name);
            expect(readdirSync(root)).toEqual([]);
        });

        test('should release the lock after a malformed package is repaired', async () => {
            writeFileSync(file, '{broken');
            expect(await project.updateInfo('name', 'updated-name')).toBe(false);
            expect(readFileSync(file, 'utf8')).toBe('{broken');
            expect(readdirSync(root)).toEqual(['package.json']);
            writeFileSync(file, JSON.stringify(mockProjectInfo));
            expect(await project.updateInfo('name', 'updated-name')).toBe(true);
        });

        test('should return false on a failed write and leave the previous snapshot intact', async () => {
            const circular: Record<string, unknown> = {};
            circular.self = circular;
            expect(await project.updateInfo('extra', circular)).toBe(false);
            expect(project.getInfo()).toEqual(mockProjectInfo);
            expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(mockProjectInfo);
            expect(readdirSync(root)).toEqual(['package.json']);
        });
    });

    describe('Edge cases and error handling', () => {
        test('getInfo should return null if encountering null during key traversal', () => {

            const result = project.getInfo('nested.property');

            expect(result).toBe(null);
        });

        test('getInfo should return null if encountering undefined during key traversal', () => {

            const result = project.getInfo('nested.property');

            expect(result).toBe(null);
        });
    });
});