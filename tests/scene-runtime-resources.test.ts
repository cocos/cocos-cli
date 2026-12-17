import { sceneRuntimeResources } from '../src/core/scene/runtime/resources';

it('exposes resource data without editor pages, private scripts or project initialization', () => {
    const routes = sceneRuntimeResources.get!;
    const matches = (url: string) => routes.filter(r => typeof r.url === 'string' ? r.url === url : r.url.test(url));
    for (const url of ['/scripting/web-env', '/scripting/engine/game-config', '/scripting/engine-dist/import-map.json', '/scripting/systemjs/system.js', '/scene-editor/settings.json']) {
        expect(matches(url).length).toBeGreaterThan(0);
    }
    for (const url of ['/scene-editor/', '/preview', '/static/web/scene-bundle.js', '/static/web/input-bridge.js']) {
        expect(matches(url)).toHaveLength(0);
    }
    expect(sceneRuntimeResources.post).toBeUndefined();
    expect(sceneRuntimeResources.staticFiles).toBeUndefined();
});

it('boot consumer rejects an empty /scene/.json request', async () => {
    const route = sceneRuntimeResources.get!.find((entry) =>
        entry.url instanceof RegExp && entry.url.test('/scene/.json'));
    expect(route).toBeDefined();

    const status = jest.fn().mockReturnThis();
    const json = jest.fn().mockReturnThis();
    const set = jest.fn().mockReturnThis();
    const next = jest.fn();
    await route!.handler(
        { path: '/scene/.json' } as any,
        { status, json, set } as any,
        next,
    );

    expect(set).toHaveBeenCalledWith('Cache-Control', 'no-store');
    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith(expect.objectContaining({
        error: expect.stringMatching(/Empty launch scene/i),
    }));
    expect(next).not.toHaveBeenCalled();
});
