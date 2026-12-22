const mockScene = {
    queryCurrent: jest.fn(),
    save: jest.fn(),
    Component: {
        regeneratePolygon2DPoints: jest.fn(),
        recalculateLODGroupBounds: jest.fn(),
        insertLOD: jest.fn(),
        eraseLOD: jest.fn(),
        queryLODGroupRelativeHeight: jest.fn(),
    },
};

jest.mock('../src/api/decorator/decorator.js', () => ({
    description: () => jest.fn(),
    param: () => jest.fn(),
    result: () => jest.fn(),
    title: () => jest.fn(),
    tool: () => jest.fn(),
}), { virtual: true });

jest.mock('../src/core/scene', () => ({
    NodeType: { EMPTY: 'Node', SPRITE: 'Sprite' },
    Scene: mockScene,
}));

import { ComponentApi } from '../src/api/scene/component';
import { SceneApi } from '../src/api/scene/scene';
import { hasNoLiveScene, NO_SCENE_OPEN } from '../src/api/scene/live-mutation';
import { COMMON_STATUS } from '../src/api/base/schema-base';
import { setSceneWorkerLifecycle } from '../src/core/scene/main-process/lifecycle-registry';

type ComponentTool = 'regeneratePolygon2DPoints' | 'recalculateLODGroupBounds' | 'insertLOD' | 'eraseLOD' | 'queryLODGroupRelativeHeight';

const COMPONENT_TOOLS: [ComponentTool, Record<string, unknown>][] = [
    ['regeneratePolygon2DPoints', { path: 'Canvas/Polygon/cc.PolygonCollider2D' }],
    ['recalculateLODGroupBounds', { path: 'Root/LOD/cc.LODGroup' }],
    ['insertLOD', { path: 'Root/LOD/cc.LODGroup', index: 0 }],
    ['eraseLOD', { path: 'Root/LOD/cc.LODGroup', index: 0 }],
    ['queryLODGroupRelativeHeight', { path: 'Root/LOD/cc.LODGroup' }],
];

describe('live scene tools while the scene worker is stopped', () => {
    const component = new ComponentApi();
    const scene = new SceneApi();
    const run = (tool: ComponentTool, options: Record<string, unknown>) => (component[tool] as (options: any) => Promise<any>)(options);
    const stopped = (holdsNoDocument: boolean) => setSceneWorkerLifecycle({ holdsNoDocument: () => holdsNoDocument } as any);

    beforeEach(() => {
        jest.clearAllMocks();
        mockScene.queryCurrent.mockResolvedValue(null);
        for (const [tool] of COMPONENT_TOOLS) mockScene.Component[tool].mockResolvedValue({ ok: true });
    });

    afterEach(() => {
        setSceneWorkerLifecycle(null);
    });

    it.each(COMPONENT_TOOLS)('%s reports that no scene is open instead of starting the worker to fail', async (tool, options) => {
        stopped(true);
        expect(hasNoLiveScene()).toBe(true);
        // Reported the way these tools report every failure, with the same status a running worker's refusal gets.
        await expect(run(tool, options)).resolves.toEqual({ code: COMMON_STATUS.FAIL, reason: 'No scene is currently open.' });
        expect(mockScene.Component[tool]).not.toHaveBeenCalled();
        expect(mockScene.queryCurrent).not.toHaveBeenCalled();
        expect(mockScene.save).not.toHaveBeenCalled();
    });

    it.each(COMPONENT_TOOLS)('%s reaches the scene when a worker runs, a document waits to be reopened or a host runtime is installed', async (tool, options) => {
        stopped(false);
        expect(hasNoLiveScene()).toBe(false);
        await expect(run(tool, { ...options, saveScene: false })).resolves.toMatchObject({ code: COMMON_STATUS.SUCCESS });
        expect(mockScene.Component[tool]).toHaveBeenCalledTimes(1);
    });

    it.each(COMPONENT_TOOLS)('%s is unchanged when the worker was started without a lifecycle', async (tool, options) => {
        expect(hasNoLiveScene()).toBe(false);
        await expect(run(tool, { ...options, saveScene: false })).resolves.toMatchObject({ code: COMMON_STATUS.SUCCESS });
        expect(mockScene.Component[tool]).toHaveBeenCalledTimes(1);
    });

    it('scene-query-current answers without the worker and keeps its shape', async () => {
        stopped(true);
        const idle = await scene.queryCurrent();
        expect(idle).toEqual({ code: COMMON_STATUS.SUCCESS, reason: NO_SCENE_OPEN });
        expect(mockScene.queryCurrent).not.toHaveBeenCalled();

        // The same answer a running worker with nothing open gives.
        stopped(false);
        await expect(scene.queryCurrent()).resolves.toEqual(idle);
        expect(mockScene.queryCurrent).toHaveBeenCalledTimes(1);

        mockScene.queryCurrent.mockResolvedValueOnce({ name: 'Main' });
        await expect(scene.queryCurrent()).resolves.toEqual({ code: COMMON_STATUS.SUCCESS, data: { name: 'Main' } });
    });
});
