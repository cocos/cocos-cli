export {};

const mockExistsSync = jest.fn();
const mockOutputJSON = jest.fn();
const mockCopyPath = jest.fn();
const mockCreateDirectoryPath = jest.fn();
const mockWritePath = jest.fn();

jest.mock('@cocos/asset-db', () => ({
    Importer: class {},
    Asset: class {},
    setDefaultUserData: jest.fn(),
    get: jest.fn(() => ({
        importerManager: {
            name2importer: {},
        },
    })),
}));

jest.mock('fs-extra', () => ({
    existsSync: (...args: any[]) => mockExistsSync(...args),
    outputJSON: (...args: any[]) => mockOutputJSON(...args),
}));

jest.mock('../manager/filesystem', () => ({
    copyPath: (...args: any[]) => mockCopyPath(...args),
    createDirectoryPath: (...args: any[]) => mockCreateDirectoryPath(...args),
    writePath: (...args: any[]) => mockWritePath(...args),
}));

jest.mock('../utils', () => ({
    url2path: jest.fn((value: string) => value),
}));

jest.mock('../asset-config', () => ({
    __esModule: true,
    default: {},
}));

jest.mock('../../base/i18n', () => ({
    __esModule: true,
    default: {
        t: (key: string) => key,
        transI18nName: (value: string) => value,
    },
}));

jest.mock('fast-glob', () => ({
    __esModule: true,
    default: jest.fn(async () => []),
}));

jest.mock('lodash', () => ({
    __esModule: true,
    default: {
        set: jest.fn(),
    },
}));

jest.mock('eol', () => ({
    __esModule: true,
    default: {
        auto: (value: string) => value,
    },
}));

describe('asset handler filesystem bridge', () => {
    beforeEach(() => {
        jest.resetModules();
        jest.clearAllMocks();
        mockExistsSync.mockReturnValue(true);
    });

    it('does not fall back to another importer after an explicit handler fails to load', async () => {
        const manager = require('../manager/asset-handler').default as typeof import('../manager/asset-handler').default;
        const failure = new Error('example.custom handler failed to load');
        manager.register('example.custom', [{ name: 'custom', extensions: ['.custom'], strict: true,
            load: async () => { throw failure; } }], false);
        const asset = { meta: { importer: 'custom' } } as Parameters<typeof manager.findImporter>[0];
        await expect(manager.findImporter(asset)).rejects.toBe(failure);
        expect(manager.name2registerInfo.custom.pkgName).toBe('example.custom');
    });

    it('createAsset should delegate template copy and directory creation to filesystem bridge', async () => {
        const assetHandlerManager = require('../manager/asset-handler').default as typeof import('../manager/asset-handler').default;
        const template = 'D:/project/templates/default.txt';
        const targetFile = 'D:/project/assets/new.txt';
        const targetDir = 'D:/project/assets/new-folder';

        await assetHandlerManager.createAsset({
            target: targetFile,
            template,
            overwrite: true,
        });
        await assetHandlerManager.createAsset({
            target: targetDir,
        });

        expect(mockCopyPath).toHaveBeenCalledWith(template, targetFile, { overwrite: true });
        expect(mockCreateDirectoryPath).toHaveBeenCalledWith(targetDir, { overwrite: false });
    });

    it('createAsset and saveAsset should delegate source writes to filesystem bridge', async () => {
        const assetHandlerManager = require('../manager/asset-handler').default as typeof import('../manager/asset-handler').default;
        const target = 'D:/project/assets/new.txt';
        const asset = {
            source: 'D:/project/assets/existing.txt',
            meta: {
                importer: 'text',
            },
        };

        await assetHandlerManager.createAsset({
            target,
            content: 'hello',
            handler: 'text',
            uuid: 'uuid-1',
            userData: {
                test: true,
            },
        });
        await assetHandlerManager.saveAsset(asset as any, 'world');

        expect(mockWritePath.mock.calls[0][0]).toBe(target);
        expect(mockWritePath.mock.calls[0][1]).toBe('hello');
        expect(mockWritePath.mock.calls[1][0]).toBe(`${target}.meta`);
        expect(mockWritePath.mock.calls[1][1]).toBe(JSON.stringify({
            userData: {
                test: true,
            },
            uuid: 'uuid-1',
        }, null, 4));
        expect(mockWritePath.mock.calls[2][0]).toBe(asset.source);
        expect(mockWritePath.mock.calls[2][1]).toBe('world');
        expect(mockOutputJSON).not.toHaveBeenCalled();
    });

    it('createAsset should preserve binary content for the filesystem bridge', async () => {
        const assetHandlerManager = require('../manager/asset-handler').default as typeof import('../manager/asset-handler').default;
        const target = 'D:/project/assets/new.terrain';
        const content = Buffer.from([0, 1, 127, 255]);

        await assetHandlerManager.createAsset({ target, content });

        expect(mockWritePath).toHaveBeenCalledWith(target, content, { create: true, overwrite: false });
    });
});
