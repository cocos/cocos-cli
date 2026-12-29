import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEditorRequire } from './editor-modules';
import { installSceneEditorShim } from './editor-shim';
const mockRequest = jest.fn();
jest.mock('./rpc', () => ({ Rpc: { getInstance: () => ({ request: mockRequest }) } }));

describe('scene-process editor shim', () => {
    let previousEditor: any;

    beforeEach(() => {
        previousEditor = (globalThis as any).Editor;
        delete (globalThis as any).Editor;
    });

    afterEach(() => {
        if (previousEditor === undefined) {
            delete (globalThis as any).Editor;
        } else {
            (globalThis as any).Editor = previousEditor;
        }
    });

    it('installs the project path used by userland macro modules', () => {
        installSceneEditorShim('D:/project');

        expect((globalThis as any).Editor.Project.path).toBe('D:/project');
    });

    it('resolves engine asset metadata through the CLI host without an IDE', async () => {
        installSceneEditorShim('D:/project');
        const info = { uuid: 'asset', library: { '.bin': 'asset.bin' } };
        mockRequest.mockResolvedValueOnce(info);
        const message = (globalThis as any).Editor.Message;
        await expect(message.request('asset-db', 'query-asset-info', 'asset')).resolves.toEqual(info);
        expect(mockRequest).toHaveBeenCalledWith('assetManager', 'queryAssetInfo', ['asset']);
        mockRequest.mockResolvedValueOnce('D:/project/assets/id');
        await expect(message.request('asset-db', 'query-path', 'db://assets/id')).resolves.toBe('D:/project/assets/id');
        expect(mockRequest).toHaveBeenCalledWith('assetManager', 'queryPath', ['db://assets/id']);
        await expect(message.request('ide', 'unknown', 'asset')).rejects.toThrow('Unsupported scene engine host request');
    });

    it('preserves an existing Editor object while refreshing Project.path', () => {
        const request = jest.fn();
        (globalThis as any).Editor = {
            Message: { request },
            Project: { path: 'D:/old-project', name: 'old-project' },
        };

        installSceneEditorShim('D:/new-project');

        expect((globalThis as any).Editor.Message.request).toBe(request);
        expect((globalThis as any).Editor.Project).toEqual({
            path: 'D:/new-project',
            name: 'old-project',
        });
    });
});

describe('CLI scene editor modules', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'cli-scene-editor-')));
    const assets = join(root, 'assets', 'textures');
    const editorRequire = createEditorRequire(root);

    beforeAll(() => {
        mkdirSync(assets, { recursive: true });
        writeFileSync(join(assets, 'red.meta'), '{"uuid":"red"}');
        writeFileSync(join(assets, 'ignored.txt'), 'private');
        writeFileSync(join(root, 'other.meta'), 'outside');
    });
    afterAll(() => rmSync(root, { recursive: true, force: true }));

    it('reads only project asset metadata without publishing Node filesystem methods', () => {
        const fs = editorRequire('fs-extra') as { readFileSync(path: string, encoding?: 'utf8'): string };
        const globby = editorRequire('globby') as { sync(pattern: string): string[] };
        expect(globby.sync(join(root, 'assets') + '/**/*.meta')).toEqual([join(assets, 'red.meta')]);
        expect(globby.sync(assets + '/**/*.meta')).toEqual([join(assets, 'red.meta')]);
        expect(fs.readFileSync(join(assets, 'red.meta'), 'utf8')).toBe('{"uuid":"red"}');
        expect(fs).not.toHaveProperty('writeFileSync');
        expect(() => fs.readFileSync(join(assets, 'ignored.txt'))).toThrow('.meta');
        expect(() => fs.readFileSync(join(assets, '..', '..', 'other.meta'))).toThrow('inside project');
        expect(() => globby.sync(root + '/**/*.meta')).toThrow('inside project');
    });

    it('does not follow directory links outside the asset tree', () => {
        symlinkSync(root, join(assets, 'escape'), 'junction');
        const fs = editorRequire('fs-extra') as { readFileSync(path: string, encoding?: 'utf8'): string };
        expect(() => fs.readFileSync(join(assets, 'escape', 'other.meta'))).toThrow('inside project');
    });

    it('does not load arbitrary native modules or project scripts', () => {
        expect(editorRequire('path')).toHaveProperty('join', join);
        for (const name of ['node:fs', 'child_process', './index.js', 'module']) {
            expect(() => editorRequire(name)).toThrow('Unsupported scene editor module');
        }
    });
});
