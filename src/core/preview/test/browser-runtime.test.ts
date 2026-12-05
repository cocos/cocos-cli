import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { GlobalPaths } from '../../../global';
import { browserRuntimeRoutes, gameBrowserRuntimeRoutes } from '../browser-runtime';
import { gamePreviewScriptingRoutes, scriptingRoutes } from '../scripting-routes';

describe('CLI browser runtime resources', () => {
    const original = GlobalPaths.workspace;
    let directory: string;
    const buildId = '0123456789abcdef';
    beforeEach(() => {
        directory = mkdtempSync(join(tmpdir(), 'cli-browser-resources-'));
        GlobalPaths.workspace = directory;
        mkdirSync(join(directory, 'dist/browser-runtime'), { recursive: true });
    });
    afterEach(() => {
        GlobalPaths.workspace = original;
        rmSync(directory, { recursive: true, force: true });
    });
    function manifest() {
        writeFileSync(join(directory, 'dist/browser-runtime/manifest.json'), JSON.stringify({ apiVersion: 1, buildId }));
    }
    async function request(path: string, routes = browserRuntimeRoutes) {
        const res: any = { setHeader: jest.fn(), json: jest.fn(), sendFile: jest.fn(), sendStatus: jest.fn() };
        res.status = jest.fn(() => res);
        const next = jest.fn();
        await routes[0].handler({ path } as any, res, next);
        expect(next).not.toHaveBeenCalled();
        return res;
    }
    it('reports an unbuilt CLI instead of falling through to project asset routes', async () => {
        const res = await request('/scripting/browser-runtime/manifest.json');
        expect(res.status).toHaveBeenCalledWith(503);
    });
    it('serves a fresh descriptor and immutable files from the selected build', async () => {
        manifest();
        const descriptor = await request('/scripting/browser-runtime/manifest.json');
        expect(descriptor.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
        expect(descriptor.json).toHaveBeenCalledWith({ apiVersion: 1, buildId });
        writeFileSync(join(directory, 'dist/browser-runtime/loader.js'), 'export {};');
        const resource = await request(`/scripting/browser-runtime/${buildId}/loader.js`);
        expect(resource.sendFile).toHaveBeenCalledWith(join(directory, 'dist/browser-runtime/loader.js'), { dotfiles: 'allow' });
        expect(resource.setHeader).toHaveBeenCalledWith('Cache-Control', 'public, max-age=31536000, immutable');
        writeFileSync(join(directory, 'dist/browser-runtime/host.js'), 'export {};');
        const host = await request('/scripting/browser-runtime/host.js');
        expect(host.sendFile).toHaveBeenCalledWith(join(directory, 'dist/browser-runtime/host.js'), { dotfiles: 'allow' });
        expect(host.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
    });
    it('serves the scene editing modules under the same address once the scene component is installed', async () => {
        manifest();
        // Game preview runs without them: the import map that names them is empty, and never cached.
        const empty = await request(`/scripting/browser-runtime/${buildId}/import-map.json`);
        expect(empty.json).toHaveBeenCalledWith({ imports: {} });
        expect(empty.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
        expect((await request(`/scripting/browser-runtime/${buildId}/scene.js`)).sendStatus).toHaveBeenCalledWith(404);
        mkdirSync(join(directory, 'dist/scene-runtime/chunks'), { recursive: true });
        writeFileSync(join(directory, 'dist/scene-runtime/import-map.json'), '{}');
        writeFileSync(join(directory, 'dist/scene-runtime/chunks/index-1.js'), '');
        for (const name of ['import-map.json', 'chunks/index-1.js']) {
            const resource = await request(`/scripting/browser-runtime/${buildId}/${name}`);
            expect(resource.sendFile).toHaveBeenCalledWith(join(directory, 'dist/scene-runtime', name), { dotfiles: 'allow' });
        }
        // The descriptor and the host script are never taken from the scene directory.
        writeFileSync(join(directory, 'dist/scene-runtime/manifest.json'), '{}');
        expect((await request(`/scripting/browser-runtime/${buildId}/manifest.json`)).sendStatus).toHaveBeenCalledWith(404);
    });
    it('keeps the address from before the rename for editor extensions that were already shipped', async () => {
        manifest();
        expect((await request('/scripting/scene-runtime/manifest.json')).json).toHaveBeenCalledWith({ apiVersion: 1, buildId });
        writeFileSync(join(directory, 'dist/browser-runtime/loader.js'), 'export {};');
        writeFileSync(join(directory, 'dist/browser-runtime/host.js'), 'export {};');
        expect((await request(`/scripting/scene-runtime/${buildId}/loader.js`)).sendFile)
            .toHaveBeenCalledWith(join(directory, 'dist/browser-runtime/loader.js'), { dotfiles: 'allow' });
        expect((await request('/scripting/scene-runtime/host.js')).sendFile)
            .toHaveBeenCalledWith(join(directory, 'dist/browser-runtime/host.js'), { dotfiles: 'allow' });
        expect(browserRuntimeRoutes[0].url.test('/scripting/scene-runtime')).toBe(true);
        expect(browserRuntimeRoutes[0].url.test('/scripting/scene-runtimes/x')).toBe(false);
        expect(browserRuntimeRoutes[0].url.test('/scripting/other-runtime/manifest.json')).toBe(false);
    });
    it('rejects stale builds, missing files and paths outside the artifact directory', async () => {
        manifest();
        expect((await request('/scripting/browser-runtime/old/loader.js')).sendStatus).toHaveBeenCalledWith(404);
        expect((await request(`/scripting/browser-runtime/${buildId}/missing.js`)).sendStatus).toHaveBeenCalledWith(404);
        expect((await request(`/scripting/browser-runtime/${buildId}/%2e%2e%2fsecret.json`)).sendStatus).toHaveBeenCalledWith(403);
        expect((await request(`/scripting/browser-runtime/${buildId}/%2e%2e%5csecret.json`)).sendStatus).toHaveBeenCalledWith(403);
        // A name that leaves one artifact directory must not be answered from the other one.
        mkdirSync(join(directory, 'dist/scene-runtime'), { recursive: true });
        writeFileSync(join(directory, 'dist/secret.json'), '{}');
        expect((await request(`/scripting/browser-runtime/${buildId}/%2e%2e%2fsecret.json`)).sendStatus).toHaveBeenCalledWith(403);
        expect((await request(`/scripting/browser-runtime/${buildId}/%2e%2e%2fscene-runtime%2fmanifest.json`)).sendStatus).toHaveBeenCalledWith(403);
    });
    async function dispatch(routes: typeof scriptingRoutes, path: string) {
        for (const route of routes) {
            const matched = typeof route.url === 'string' ? route.url === path : route.url.test(path);
            if (!matched) continue;
            const res: any = { setHeader: jest.fn(), json: jest.fn(), sendFile: jest.fn(), sendStatus: jest.fn() };
            res.status = jest.fn(() => res);
            const next = jest.fn();
            await route.handler({ path } as any, res, next);
            if (!next.mock.calls.length) return res;
        }
        return null;
    }
    it('keeps game preview scoped to browser-runtime even when scene editing modules are installed', async () => {
        manifest();
        mkdirSync(join(directory, 'dist/scene-runtime/chunks'), { recursive: true });
        mkdirSync(join(directory, 'dist/core/scene'), { recursive: true });
        writeFileSync(join(directory, 'dist/scene-runtime/import-map.json'), JSON.stringify({ imports: { 'cocos-cli/browser/scene.js': './scene.js' } }));
        writeFileSync(join(directory, 'dist/scene-runtime/chunks/index-1.js'), 'export {};');
        writeFileSync(join(directory, 'dist/core/scene/editor-session.js'), 'export {};');

        // Full scripting routes (scene / MCP host) still serve editor modules.
        expect((await request(`/scripting/browser-runtime/${buildId}/import-map.json`)).sendFile)
            .toHaveBeenCalledWith(join(directory, 'dist/scene-runtime/import-map.json'), { dotfiles: 'allow' });
        expect(browserRuntimeRoutes[0].url.test('/scripting/scene-runtime/manifest.json')).toBe(true);
        expect((await dispatch(scriptingRoutes, '/scripting/scene/editor-session.js'))?.sendFile)
            .toHaveBeenCalledWith(join(directory, 'dist/core/scene/editor-session.js'), { dotfiles: 'allow' });

        // Standalone game preview must not expose them through either runtime alias or scene-module route.
        expect(gameBrowserRuntimeRoutes[0].url.test('/scripting/scene-runtime/manifest.json')).toBe(false);
        expect(gameBrowserRuntimeRoutes[0].url.test('/scripting/browser-runtime/manifest.json')).toBe(true);
        expect(await dispatch(gamePreviewScriptingRoutes, '/scripting/scene/editor-session.js')).toBeNull();
        expect(await dispatch(gamePreviewScriptingRoutes, `/scripting/scene-runtime/${buildId}/chunks/index-1.js`)).toBeNull();

        const empty = await request(`/scripting/browser-runtime/${buildId}/import-map.json`, gameBrowserRuntimeRoutes);
        expect(empty.json).toHaveBeenCalledWith({ imports: {} });
        expect(empty.sendFile).not.toHaveBeenCalled();
        expect((await request(`/scripting/browser-runtime/${buildId}/chunks/index-1.js`, gameBrowserRuntimeRoutes)).sendStatus)
            .toHaveBeenCalledWith(404);
    });
});
