const mockNodesByUuid = new Map<string, any>();
const mockEmit = jest.fn();
const mockQueryRegisteredService = jest.fn();
const mockLoadAny = jest.fn();
const mockServiceEventEmit = jest.fn();
const mockAssetBinarySave = jest.fn();
const mockAssetBinaryCreate = jest.fn();
const mockUndo = {
    push: jest.fn(),
    isApplying: jest.fn(() => false),
};
const mockConsoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
const mockConsoleWarn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

jest.mock('cc', () => {
    class Component {
        public node: any;
        public uuid = '';
    }

    class Terrain extends Component { }
    class TerrainAsset { }
    class TerrainLayer {
        public detailMap: any = null;
        public normalMap: any = null;
        public metallic = 0;
        public roughness = 1;
        public tileSize = 1;
    }
    class TerrainInfo {
        public tileSize = 1;
        public weightMapSize = 128;
        public lightMapSize = 128;
        public blockCount = [1, 1];
    }
    class Texture2D {
        constructor(public _uuid = '') { }
        get uuid() { return this._uuid; }
    }

    return { Component, Terrain, TerrainAsset, TerrainInfo, TerrainLayer, Texture2D, TERRAIN_MAX_LAYER_COUNT: 4 };
});

jest.mock('../scene-process/service/core', () => ({
    BaseService: class {
        emit(...args: unknown[]) {
            mockEmit(...args);
        }
    },
    register: () => () => undefined,
    queryRegisteredService: mockQueryRegisteredService,
}));

jest.mock('../scene-process/service/utils/editor-node', () => ({
    getEditorNodeByUuid: (uuid: string) => mockNodesByUuid.get(uuid) ?? null,
    getEditorNodeByPath: () => null,
}));

jest.mock('../scene-process/service/node/node-create', () => ({
    loadAny: mockLoadAny,
}));

jest.mock('../scene-process/service/core/global-events', () => ({
    ServiceEvents: {
        emit: mockServiceEventEmit,
        on: jest.fn(),
    },
}));

jest.mock('../scene-process/scene-asset-binary-client', () => ({
    sceneAssetBinaryClient: {
        save: (...args: unknown[]) => mockAssetBinarySave(...args),
        create: (...args: unknown[]) => mockAssetBinaryCreate(...args),
    },
}));

import { Terrain, TerrainAsset, Texture2D } from 'cc';
import type {
    IPublicTerrainService,
    ITerrainBlockData,
    ITerrainEditorState,
    ITerrainTarget,
    TerrainBlockReadResult,
    TerrainReadResult,
} from '../common/terrain';
import { TerrainLayerError } from '../common/terrain';
import { TerrainService } from '../scene-process/service/terrain';
import { registerTerrainSessionResolver } from '../scene-process/service/core/terrain-session';

function clone<T>(value: T): T {
    return JSON.parse(JSON.stringify(value));
}

function cloneBlock(block: ITerrainBlockData): ITerrainBlockData {
    return {
        ...block,
        index: { ...block.index },
        layers: block.layers.map((layer) => layer && { ...layer }),
        weight: block.weight && {
            ...block.weight,
            data: new Uint8Array(block.weight.data),
        },
    };
}

function createFixture(nodeUuid = 'node-a', componentUuid = 'terrain-a') {
    const terrain = new Terrain() as Terrain & { node: any; uuid: string };
    terrain.uuid = componentUuid;

    const node = { uuid: nodeUuid, components: [terrain] };
    terrain.node = node;
    mockNodesByUuid.set(nodeUuid, node);

    const state: ITerrainEditorState = {
        manage: { tileSize: 2, weightMapSize: 64, lightMapSize: 32, blockCount: [2, 3] },
        layers: [
            { detailMapUuid: 'detail-a', normalMapUuid: 'normal-a', metallic: 0.2, roughness: 0.7, tileSize: 4 },
            null,
            null,
            null,
        ],
        mode: 'manage',
        currentLayer: 0,
        sculpt: {
            tool: 'bulge',
            brush: { kind: 'image', imageUuid: 'sculpt-brush', radius: 3, strength: 5, rotation: 15, setHeight: 9 },
        },
        paint: {
            brush: { kind: 'circle', imageUuid: null, radius: 6, strength: 4, rotation: 0, setHeight: 0, falloff: 0.5 },
        },
    };

    const block = {
        index: { x: 1, y: 2 },
        layers: [
            { layerIndex: 0, detailMapUuid: 'detail-a' },
            null,
            { layerIndex: 2, detailMapUuid: 'detail-c' },
            null,
        ],
        weight: { width: 2, height: 1, data: new Uint8Array([255, 0, 0, 0, 128, 127, 0, 0]) },
    };

    Object.assign(terrain as any, {
        _asset: { uuid: 'terrain-asset' },
        rebuild: jest.fn((info: any) => {
            state.manage = {
                tileSize: info.tileSize,
                weightMapSize: info.weightMapSize,
                lightMapSize: info.lightMapSize,
                blockCount: [info.blockCount[0], info.blockCount[1]],
            };
        }),
        getLayer: jest.fn((index: number) => {
            const layer = state.layers[index];
            if (!layer) return null;
            return {
                get detailMap() { return layer.detailMapUuid ? new Texture2D(layer.detailMapUuid) : null; },
                set detailMap(value: any) { layer.detailMapUuid = value?._uuid ?? null; },
                get normalMap() { return layer.normalMapUuid ? new Texture2D(layer.normalMapUuid) : null; },
                set normalMap(value: any) { layer.normalMapUuid = value?._uuid ?? null; },
                get metallic() { return layer.metallic; },
                set metallic(value: number) { layer.metallic = value; },
                get roughness() { return layer.roughness; },
                set roughness(value: number) { layer.roughness = value; },
                get tileSize() { return layer.tileSize; },
                set tileSize(value: number) { layer.tileSize = value; },
            };
        }),
        setLayer: jest.fn((index: number, layer: any) => {
            state.layers[index] = {
                detailMapUuid: layer.detailMap?._uuid ?? null,
                normalMapUuid: layer.normalMap?._uuid ?? null,
                metallic: layer.metallic,
                roughness: layer.roughness,
                tileSize: layer.tileSize,
            };
        }),
        removeLayer: jest.fn((index: number) => {
            state.layers[index] = null;
        }),
        addLayer: jest.fn((layer: any) => {
            const index = state.layers.findIndex((item) => item === null);
            if (index < 0) return -1;
            state.layers[index] = {
                detailMapUuid: layer.detailMap?._uuid ?? null,
                normalMapUuid: layer.normalMap?._uuid ?? null,
                metallic: layer.metallic,
                roughness: layer.roughness,
                tileSize: layer.tileSize,
            };
            return index;
        }),
        exportLayerListToAsset: jest.fn(),
    });

    const gizmo = {
        target: terrain,
        readTerrainState: jest.fn(() => clone(state)),
        setTerrainMode: jest.fn((mode: ITerrainEditorState['mode']) => {
            state.mode = mode;
        }),
        setTerrainCurrentLayer: jest.fn((currentLayer: number) => {
            state.currentLayer = currentLayer;
        }),
        updateTerrainSculptSession: jest.fn((patch: any) => {
            if (patch.tool) state.sculpt.tool = patch.tool;
            if (patch.brush) Object.assign(state.sculpt.brush, patch.brush);
        }),
        setSculptBrushTexture: jest.fn((texture: Texture2D | null) => {
            state.sculpt.brush.imageUuid = texture?._uuid ?? null;
            state.sculpt.brush.kind = texture ? 'image' : 'circle';
        }),
        setPaintBrushTexture: jest.fn((texture: Texture2D | null) => {
            state.paint.brush.imageUuid = texture?._uuid ?? null;
            state.paint.brush.kind = texture ? 'image' : 'circle';
        }),
        updateTerrainPaintSession: jest.fn((patch: any) => {
            if (patch.brush) Object.assign(state.paint.brush, patch.brush);
        }),
        readTerrainBlock: jest.fn(() => cloneBlock(block)),
    };

    return {
        terrain,
        node,
        state,
        gizmo,
        target: { nodeUuid, componentUuid } satisfies ITerrainTarget,
    };
}


describe('TerrainService target-safe public capability', () => {
    let releaseView: () => void;
    afterEach(() => releaseView());
    beforeEach(() => {
        mockNodesByUuid.clear();
        mockEmit.mockReset();
        mockQueryRegisteredService.mockReset();
        mockLoadAny.mockReset();
        mockServiceEventEmit.mockReset();
        mockAssetBinarySave.mockReset();
        mockAssetBinaryCreate.mockReset();
        mockUndo.push.mockReset();
        mockUndo.isApplying.mockReset();
        mockUndo.isApplying.mockReturnValue(false);
        mockConsoleError.mockReset();
        mockConsoleWarn.mockReset();
        releaseView = registerTerrainSessionResolver(component => mockQueryRegisteredService('Gizmo')?.getComponentGizmo?.(component) ?? null);
    });

    it('reads and edits actual Terrain data without a view, including undo and stale target rejection', async () => {
        releaseView();
        const fixture = createFixture();
        for (const key of ['tileSize', 'weightMapSize', 'lightMapSize', 'blockCount'] as const) {
            Object.defineProperty(fixture.terrain, key, { get: () => fixture.state.manage[key] });
        }
        mockQueryRegisteredService.mockImplementation(name => name === 'Undo' ? mockUndo : null);
        const service = new TerrainService();
        service.select(fixture.target.nodeUuid);
        expect(service.read(fixture.target)).toMatchObject({ valid: true, manage: fixture.state.manage, mode: 'manage' });
        expect(service.read(fixture.target)).toMatchObject({ layers: fixture.state.layers });
        expect(service.readBlock(fixture.target)).toEqual({ valid: true, target: fixture.target, block: null });
        const before = clone(fixture.state.manage);
        const next = { ...before, tileSize: 8 };
        expect(await service.saveManage(fixture.target, next)).toMatchObject({ valid: true, manage: next });
        await mockUndo.push.mock.calls[0][0].undo();
        expect(service.read(fixture.target)).toMatchObject({ manage: before });
        await mockUndo.push.mock.calls[0][0].redo();
        expect(service.read(fixture.target)).toMatchObject({ manage: next });
        expect(mockQueryRegisteredService).not.toHaveBeenCalledWith('Gizmo');
        service.onEditorClosed();
        expect(service.read(fixture.target)).toEqual({ valid: false, target: fixture.target });
    });

    it('publishes only typed target-safe reads and editor-session commands', () => {
        const assertPublicTerrainInterface = (service: IPublicTerrainService) => {
            const target: ITerrainTarget = { nodeUuid: 'node', componentUuid: 'terrain' };
            const read: TerrainReadResult = service.read(target);
            const block: TerrainBlockReadResult = service.readBlock(target);
            service.setMode(target, 'sculpt');
            service.setCurrentLayer(target, 0);
            service.setSculptSession(target, { tool: 'set-height', brush: { radius: 8, setHeight: 12 } });
            const brush = service.setSculptBrushAsset(target, 'brush');
            const paintBrush = service.setPaintBrushAsset(target, 'brush');
            service.setPaintSession(target, { brush: { strength: 7, falloff: 0.4 } });
            // @ts-expect-error Falloff is a Paint-only session property.
            service.setSculptSession(target, { brush: { falloff: 0.4 } });
            const manage = service.saveManage(target, { tileSize: 1, weightMapSize: 128, lightMapSize: 128, blockCount: [1, 1] });
            const defaultLayer = service.addLayer(target);
            const add = service.addLayer(target, {
                detailMapUuid: 'detail', normalMapUuid: null, metallic: 0, roughness: 1, tileSize: 1,
            });
            const update = service.updateLayer(target, 0, { roughness: 0.5 });
            const remove = service.removeLayer(target, 0);
            return { read, block, brush, paintBrush, manage, defaultLayer, add, update, remove };
        };

        expect(assertPublicTerrainInterface).toBeDefined();
    });

    it('does not apply an awaited brush to a recreated target with the same UUIDs', async () => {
        const original = createFixture();
        let current = original;
        mockQueryRegisteredService.mockReturnValue({ getComponentGizmo: () => current.gizmo });
        let loaded!: (texture: Texture2D) => void;
        mockLoadAny.mockImplementation(() => new Promise<Texture2D>(resolve => { loaded = resolve; }));
        const service = new TerrainService();
        service.select(original.target.nodeUuid);
        const request = service.setSculptBrushAsset(original.target, 'texture');
        service.onEditorClosed();
        current = createFixture();
        service.select(current.target.nodeUuid);
        loaded(new Texture2D());
        expect(await request).toEqual({ target: original.target, valid: false });
        expect(current.gizmo.setSculptBrushTexture).not.toHaveBeenCalled();
    });

    it('returns one complete, JSON-safe hydration snapshot only for the explicitly selected Terrain', () => {
        const fixture = createFixture();
        const other = createFixture('node-b', 'terrain-b');
        const gizmoService = { getComponentGizmo: jest.fn((component) => component === fixture.terrain ? fixture.gizmo : other.gizmo) };
        mockQueryRegisteredService.mockReturnValue(gizmoService);

        const service = new TerrainService();
        service.select(fixture.target.nodeUuid);

        expect(service.read(fixture.target)).toEqual({
            target: fixture.target,
            valid: true,
            assetUuid: 'terrain-asset',
            ...fixture.state,
        });
        expect(service.read(other.target)).toEqual({ target: other.target, valid: false });
        expect(service.read({ nodeUuid: fixture.target.nodeUuid, componentUuid: other.target.componentUuid })).toEqual({
            target: { nodeUuid: fixture.target.nodeUuid, componentUuid: other.target.componentUuid },
            valid: false,
        });
        expect(gizmoService.getComponentGizmo).toHaveBeenCalledTimes(1);
    });

    it('reports whether a valid target has a persisted Terrain asset in every read result', () => {
        const fixture = createFixture();
        mockQueryRegisteredService.mockReturnValue({ getComponentGizmo: () => fixture.gizmo });
        const service = new TerrainService();
        service.select(fixture.target.nodeUuid);

        expect(service.read(fixture.target)).toMatchObject({ valid: true, assetUuid: 'terrain-asset' });
        expect(service.setMode(fixture.target, 'sculpt')).toMatchObject({ valid: true, assetUuid: 'terrain-asset' });

        (fixture.terrain as any)._asset = new TerrainAsset();
        expect(service.read(fixture.target)).toMatchObject({ valid: true, assetUuid: null });
        expect(service.setCurrentLayer(fixture.target, 0)).toMatchObject({ valid: true, assetUuid: null });
    });

    it('updates only the explicit target editor session, returns its canonical state, and emits invalidation', () => {
        const fixture = createFixture();
        mockQueryRegisteredService.mockReturnValue({ getComponentGizmo: () => fixture.gizmo });
        const service = new TerrainService();
        service.select(fixture.target.nodeUuid);

        expect(service.setMode(fixture.target, 'paint')).toMatchObject({ valid: true, mode: 'paint' });
        expect(service.setCurrentLayer(fixture.target, 0)).toMatchObject({ valid: true, currentLayer: 0 });
        expect(service.setSculptSession(fixture.target, {
            tool: 'set-height',
            brush: { radius: 8, strength: 6, rotation: 30, setHeight: 12 },
        })).toMatchObject({
            valid: true,
            sculpt: { tool: 'set-height', brush: { radius: 8, strength: 6, rotation: 30, setHeight: 12 } },
        });
        expect(service.setPaintSession(fixture.target, { brush: { strength: 7, falloff: 0.4 } })).toMatchObject({
            valid: true,
            paint: { brush: { kind: 'circle', strength: 7, falloff: 0.4 } },
        });

        expect(fixture.gizmo.setTerrainMode).toHaveBeenCalledWith('paint');
        expect(fixture.gizmo.setTerrainCurrentLayer).toHaveBeenCalledWith(0);
        expect(fixture.gizmo.updateTerrainSculptSession).toHaveBeenCalledWith({
            tool: 'set-height',
            brush: { radius: 8, strength: 6, rotation: 30, setHeight: 12 },
        });
        expect(fixture.gizmo.updateTerrainPaintSession).toHaveBeenCalledWith({ brush: { strength: 7, falloff: 0.4 } });
        expect(mockEmit).toHaveBeenCalledWith('terrain:session-changed', fixture.target);
    });

    it('accepts only finite Paint falloff values within the inclusive unit interval', () => {
        const fixture = createFixture();
        mockQueryRegisteredService.mockReturnValue({ getComponentGizmo: () => fixture.gizmo });
        const service = new TerrainService();
        service.select(fixture.target.nodeUuid);

        expect(service.setPaintSession(fixture.target, { brush: { falloff: 0 } })).toMatchObject({
            valid: true,
            paint: { brush: { falloff: 0 } },
        });
        expect(service.setPaintSession(fixture.target, { brush: { falloff: 1 } })).toMatchObject({
            valid: true,
            paint: { brush: { falloff: 1 } },
        });

        const updateCalls = fixture.gizmo.updateTerrainPaintSession.mock.calls.length;
        for (const brush of [
            { falloff: -0.1 },
            { falloff: 1.1 },
            { falloff: Number.NaN },
            { strength: 9, falloff: -0.1 },
        ]) {
            expect(service.setPaintSession(fixture.target, { brush })).toMatchObject({
                valid: true,
                paint: { brush: { strength: 4, falloff: 1 } },
            });
        }
        expect(fixture.gizmo.updateTerrainPaintSession).toHaveBeenCalledTimes(updateCalls);
    });

    it('assigns or clears only the explicit target Sculpt image brush and emits invalidation', async () => {
        const fixture = createFixture();
        const other = createFixture('node-b', 'terrain-b');
        mockQueryRegisteredService.mockReturnValue({
            getComponentGizmo: (component: Terrain) => component === fixture.terrain ? fixture.gizmo : other.gizmo,
        });
        mockLoadAny.mockImplementation(async (uuid: string) => new Texture2D(uuid));
        const service = new TerrainService();
        service.select(fixture.target.nodeUuid);

        await expect(service.setSculptBrushAsset(fixture.target, 'new-brush')).resolves.toMatchObject({
            valid: true,
            sculpt: { brush: { kind: 'image', imageUuid: 'new-brush' } },
        });
        await expect(service.setSculptBrushAsset(fixture.target, null)).resolves.toMatchObject({
            valid: true,
            sculpt: { brush: { kind: 'circle', imageUuid: null } },
        });
        await expect(service.setSculptBrushAsset(other.target, 'other-brush')).resolves.toEqual({
            target: other.target,
            valid: false,
        });

        expect(fixture.gizmo.setSculptBrushTexture).toHaveBeenNthCalledWith(1, expect.objectContaining({ _uuid: 'new-brush' }));
        expect(fixture.gizmo.setSculptBrushTexture).toHaveBeenNthCalledWith(2, null);
        expect(other.gizmo.setSculptBrushTexture).not.toHaveBeenCalled();
        expect(mockEmit).toHaveBeenCalledWith('terrain:session-changed', fixture.target);
        expect((fixture.terrain as any).isTerrainChange).not.toBe(true);
    });

    it('assigns or clears only the explicit target Paint image brush and emits invalidation', async () => {
        const fixture = createFixture();
        const other = createFixture('node-b', 'terrain-b');
        mockQueryRegisteredService.mockReturnValue({
            getComponentGizmo: (component: Terrain) => component === fixture.terrain ? fixture.gizmo : other.gizmo,
        });
        mockLoadAny.mockImplementation(async (uuid: string) => new Texture2D(uuid));
        const service = new TerrainService();
        service.select(fixture.target.nodeUuid);

        await expect(service.setPaintBrushAsset(fixture.target, 'paint-brush')).resolves.toMatchObject({
            valid: true,
            paint: { brush: { kind: 'image', imageUuid: 'paint-brush' } },
        });
        await expect(service.setPaintBrushAsset(fixture.target, null)).resolves.toMatchObject({
            valid: true,
            paint: { brush: { kind: 'circle', imageUuid: null } },
        });
        await expect(service.setPaintBrushAsset(other.target, 'other-brush')).resolves.toEqual({
            target: other.target,
            valid: false,
        });

        expect(fixture.gizmo.setPaintBrushTexture).toHaveBeenNthCalledWith(1, expect.objectContaining({ _uuid: 'paint-brush' }));
        expect(fixture.gizmo.setPaintBrushTexture).toHaveBeenNthCalledWith(2, null);
        expect(other.gizmo.setPaintBrushTexture).not.toHaveBeenCalled();
        expect(mockEmit).toHaveBeenCalledWith('terrain:session-changed', fixture.target);
        expect((fixture.terrain as any).isTerrainChange).not.toBe(true);
    });

    it('rejects failed or incompatible Sculpt brush assets without mutating the session', async () => {
        const fixture = createFixture();
        mockQueryRegisteredService.mockReturnValue({ getComponentGizmo: () => fixture.gizmo });
        const service = new TerrainService();
        service.select(fixture.target.nodeUuid);
        const before = clone(fixture.state);
        const error = new Error('asset database unavailable');

        mockLoadAny.mockRejectedValueOnce(error);
        await expect(service.setSculptBrushAsset(fixture.target, 'missing-brush')).resolves.toEqual({
            target: fixture.target,
            valid: true,
            assetUuid: 'terrain-asset',
            ...before,
        });
        expect(mockConsoleWarn).toHaveBeenCalledWith('[Terrain] load sculpt brush texture failed: missing-brush', error);
        expect(fixture.gizmo.setSculptBrushTexture).not.toHaveBeenCalled();
        expect(mockEmit).not.toHaveBeenCalled();

        mockLoadAny.mockResolvedValueOnce({ _uuid: 'not-a-texture' });
        await expect(service.setSculptBrushAsset(fixture.target, 'not-a-texture')).resolves.toEqual({
            target: fixture.target,
            valid: true,
            assetUuid: 'terrain-asset',
            ...before,
        });
        expect(fixture.gizmo.setSculptBrushTexture).not.toHaveBeenCalled();
        expect(mockEmit).not.toHaveBeenCalled();
    });

    it('rejects a Sculpt brush request when its target becomes stale during asset loading', async () => {
        const fixture = createFixture();
        mockQueryRegisteredService.mockReturnValue({ getComponentGizmo: () => fixture.gizmo });
        let finishLoad: ((texture: Texture2D) => void) | undefined;
        mockLoadAny.mockImplementation(() => new Promise<Texture2D>((resolve) => {
            finishLoad = resolve;
        }));
        const service = new TerrainService();
        service.select(fixture.target.nodeUuid);
        const before = clone(fixture.state);

        const pending = service.setSculptBrushAsset(fixture.target, 'delayed-brush');
        service.onSelectionClear();
        finishLoad?.(new Texture2D('delayed-brush'));

        await expect(pending).resolves.toEqual({ target: fixture.target, valid: false });
        expect(fixture.state).toEqual(before);
        expect(fixture.gizmo.setSculptBrushTexture).not.toHaveBeenCalled();
        expect(mockEmit).not.toHaveBeenCalled();
    });

    it('reads the currently selected block without exposing the gizmo or mutating Terrain state', () => {
        const fixture = createFixture();
        mockQueryRegisteredService.mockReturnValue({ getComponentGizmo: () => fixture.gizmo });
        const service = new TerrainService();
        service.select(fixture.target.nodeUuid);

        expect(service.readBlock(fixture.target)).toEqual({
            target: fixture.target,
            valid: true,
            block: {
                index: { x: 1, y: 2 },
                layers: [
                    { layerIndex: 0, detailMapUuid: 'detail-a' },
                    null,
                    { layerIndex: 2, detailMapUuid: 'detail-c' },
                    null,
                ],
                weight: { width: 2, height: 1, data: new Uint8Array([255, 0, 0, 0, 128, 127, 0, 0]) },
            },
        });
        expect(fixture.gizmo.readTerrainBlock).toHaveBeenCalledTimes(1);
    });

    it('invalidates stale targets after selection clear, component removal, reload close, disposal, and node replacement', () => {
        const fixture = createFixture();
        mockQueryRegisteredService.mockReturnValue({ getComponentGizmo: () => fixture.gizmo });
        const service = new TerrainService();
        service.select(fixture.target.nodeUuid);

        service.onSelectionClear();
        expect(service.read(fixture.target)).toEqual({ target: fixture.target, valid: false });

        service.select(fixture.target.nodeUuid);
        service.onComponentRemoved(fixture.terrain);
        expect(service.read(fixture.target)).toEqual({ target: fixture.target, valid: false });

        // ServiceManager maps the internal reload-close event to onEditorClosed.
        service.select(fixture.target.nodeUuid);
        service.onEditorClosed();
        expect(service.read(fixture.target)).toEqual({ target: fixture.target, valid: false });

        service.select(fixture.target.nodeUuid);
        service.onEditorDisposed();
        expect(service.read(fixture.target)).toEqual({ target: fixture.target, valid: false });

        service.select(fixture.target.nodeUuid);
        fixture.node.components = [Object.assign(new Terrain(), { uuid: 'replacement-terrain', node: fixture.node })];
        expect(service.read(fixture.target)).toEqual({ target: fixture.target, valid: false });
    });

    it('rejects every authoring command before it touches a missing, non-Terrain, or mismatched target', async () => {
        const fixture = createFixture();
        const nonTerrainNode: { uuid: string; components: Array<{ uuid: string; node?: any }> } = {
            uuid: 'node-non-terrain', components: [{ uuid: 'component-non-terrain' }],
        };
        nonTerrainNode.components[0].node = nonTerrainNode;
        mockNodesByUuid.set(nonTerrainNode.uuid, nonTerrainNode);
        mockQueryRegisteredService.mockImplementation((name: string) => {
            if (name === 'Gizmo') return { getComponentGizmo: () => fixture.gizmo };
            if (name === 'Undo') return mockUndo;
            return null;
        });
        const service = new TerrainService();
        service.select(fixture.target.nodeUuid);
        const before = clone(fixture.state);
        const missing: ITerrainTarget = { nodeUuid: 'missing-node', componentUuid: 'missing-terrain' };
        const nonTerrain: ITerrainTarget = { nodeUuid: nonTerrainNode.uuid, componentUuid: 'component-non-terrain' };
        const mismatched: ITerrainTarget = { nodeUuid: fixture.target.nodeUuid, componentUuid: 'wrong-terrain' };
        const layer = { detailMapUuid: 'detail-rejected', normalMapUuid: null, metallic: 0, roughness: 1, tileSize: 1 };

        await expect(service.saveManage(missing, fixture.state.manage)).resolves.toEqual({ target: missing, valid: false });
        await expect(service.addLayer(nonTerrain, layer)).resolves.toEqual({ target: nonTerrain, valid: false });
        await expect(service.removeLayer(mismatched, 0)).resolves.toEqual({ target: mismatched, valid: false });
        await expect(service.updateLayer(missing, 0, { roughness: 0.5 })).resolves.toEqual({ target: missing, valid: false });

        expect(fixture.state).toEqual(before);
        expect(mockLoadAny).not.toHaveBeenCalled();
        expect(mockUndo.push).not.toHaveBeenCalled();
    });

    it('leaves authoring state untouched when the CLI Undo service is unavailable', async () => {
        const fixture = createFixture();
        mockQueryRegisteredService.mockImplementation((name: string) => name === 'Gizmo'
            ? { getComponentGizmo: () => fixture.gizmo }
            : null);
        const service = new TerrainService();
        service.select(fixture.target.nodeUuid);
        const before = clone(fixture.state);
        const layer = { detailMapUuid: 'detail-without-undo', normalMapUuid: null, metallic: 0, roughness: 1, tileSize: 1 };

        await expect(service.saveManage(fixture.target, { ...fixture.state.manage, tileSize: 3 })).resolves.toEqual({
            target: fixture.target,
            valid: true,
            assetUuid: 'terrain-asset',
            ...before,
        });
        await expect(service.addLayer(fixture.target, layer)).resolves.toEqual({ target: fixture.target, valid: true, assetUuid: 'terrain-asset', ...before });
        await expect(service.removeLayer(fixture.target, 0)).resolves.toEqual({ target: fixture.target, valid: true, assetUuid: 'terrain-asset', ...before });
        await expect(service.updateLayer(fixture.target, 0, { roughness: 0.5 })).resolves.toEqual({ target: fixture.target, valid: true, assetUuid: 'terrain-asset', ...before });

        expect(fixture.state).toEqual(before);
        expect(mockLoadAny).not.toHaveBeenCalled();
    });

    it('creates an authoring-ready default layer with one Undo command', async () => {
        const fixture = createFixture();
        mockQueryRegisteredService.mockImplementation((name: string) => {
            if (name === 'Gizmo') return { getComponentGizmo: () => fixture.gizmo };
            if (name === 'Undo') return mockUndo;
            return null;
        });
        mockLoadAny.mockImplementation(async (uuid: string) => new Texture2D(uuid));

        const service = new TerrainService();
        service.select(fixture.target.nodeUuid);

        const added = await service.addLayer(fixture.target);
        expect(added).toMatchObject({ valid: true });
        if (!added.valid) throw new Error('Expected the explicit Terrain target to remain valid.');
        expect(added.layers).toHaveLength(4);
        expect(added.layers[1]).toEqual({
            detailMapUuid: '52ef29ed-bd92-4e94-ab2f-0ebc91bf3a60@6c48a',
            normalMapUuid: null,
            metallic: 0,
            roughness: 1,
            tileSize: 1,
        });

        expect(mockLoadAny).toHaveBeenCalledWith('52ef29ed-bd92-4e94-ab2f-0ebc91bf3a60@6c48a');
        expect(mockUndo.push).toHaveBeenCalledTimes(1);
        expect(mockUndo.push.mock.calls[0][0].meta.type).toBe('terrain:add-layer');
    });

    it('reports a custom layer texture-load error without changing the explicit Terrain', async () => {
        const fixture = createFixture();
        mockQueryRegisteredService.mockImplementation((name: string) => {
            if (name === 'Gizmo') return { getComponentGizmo: () => fixture.gizmo };
            if (name === 'Undo') return mockUndo;
            return null;
        });
        const error = new Error('asset database unavailable');
        mockLoadAny.mockRejectedValue(error);

        const service = new TerrainService();
        service.select(fixture.target.nodeUuid);
        const before = clone(fixture.state);
        await expect(service.addLayer(fixture.target, {
            detailMapUuid: 'detail-load-error', normalMapUuid: null, metallic: 0, roughness: 1, tileSize: 1,
        })).resolves.toEqual({ target: fixture.target, valid: true, assetUuid: 'terrain-asset', ...before });

        expect(mockConsoleWarn).toHaveBeenCalledWith('[Terrain] load layer texture failed: detail-load-error', error);
        expect(fixture.state).toEqual(before);
        expect(mockUndo.push).not.toHaveBeenCalled();
    });

    it('throws an internal error for an unavailable default Detail Map without changing a valid Terrain', async () => {
        const fixture = createFixture();
        mockQueryRegisteredService.mockImplementation((name: string) => {
            if (name === 'Gizmo') return { getComponentGizmo: () => fixture.gizmo };
            if (name === 'Undo') return mockUndo;
            return null;
        });
        const error = new Error('asset database unavailable');
        mockLoadAny.mockRejectedValue(error);

        const service = new TerrainService();
        service.select(fixture.target.nodeUuid);
        const before = clone(fixture.state);

        const thrown = await service.addLayer(fixture.target).catch((caught: unknown) => caught);
        expect(thrown).toBeInstanceOf(TerrainLayerError);
        expect(thrown).toMatchObject({
            name: 'TerrainLayerError',
            code: 'DEFAULT_DETAIL_MAP_UNAVAILABLE',
            cause: error,
        });
        expect(mockConsoleError).toHaveBeenCalledWith(
            '[Terrain] load layer texture failed: 52ef29ed-bd92-4e94-ab2f-0ebc91bf3a60@6c48a',
            error,
        );
        expect(fixture.state).toEqual(before);
        expect(mockUndo.push).not.toHaveBeenCalled();
    });

    it('rejects a target invalidated while a layer texture is loading', async () => {
        const fixture = createFixture();
        mockQueryRegisteredService.mockImplementation((name: string) => {
            if (name === 'Gizmo') return { getComponentGizmo: () => fixture.gizmo };
            if (name === 'Undo') return mockUndo;
            return null;
        });
        let finishLoad: ((texture: Texture2D) => void) | undefined;
        mockLoadAny.mockImplementation(() => new Promise<Texture2D>((resolve) => {
            finishLoad = resolve;
        }));

        const service = new TerrainService();
        service.select(fixture.target.nodeUuid);
        const before = clone(fixture.state);
        const pending = service.addLayer(fixture.target, {
            detailMapUuid: 'detail-delayed', normalMapUuid: null, metallic: 0, roughness: 1, tileSize: 1,
        });
        service.onSelectionClear();
        finishLoad?.(new Texture2D('detail-delayed'));

        await expect(pending).resolves.toEqual({ target: fixture.target, valid: false });
        expect(fixture.state).toEqual(before);
        expect(mockUndo.push).not.toHaveBeenCalled();
    });

    it('commits target-safe Manage and layer mutations as one authoritative Undo command each', async () => {
        const fixture = createFixture();
        const other = createFixture('node-b', 'terrain-b');
        const gizmoService = {
            getComponentGizmo: jest.fn((component) => component === fixture.terrain ? fixture.gizmo : other.gizmo),
        };
        const engine = { repaintInEditMode: jest.fn() };
        mockQueryRegisteredService.mockImplementation((name: string) => {
            if (name === 'Gizmo') return gizmoService;
            if (name === 'Undo') return mockUndo;
            if (name === 'Engine') return engine;
            return null;
        });
        mockLoadAny.mockImplementation(async (uuid: string) => new Texture2D(uuid));

        const service = new TerrainService();
        service.select(fixture.target.nodeUuid);
        const initialManage = clone(fixture.state.manage);
        const initialLayers = clone(fixture.state.layers);

        const managed = await service.saveManage(fixture.target, {
            tileSize: 3,
            weightMapSize: 128,
            lightMapSize: 64,
            blockCount: [4, 2],
        });
        expect(managed).toMatchObject({
            valid: true,
            manage: { tileSize: 3, weightMapSize: 128, lightMapSize: 64, blockCount: [4, 2] },
        });

        const added = await service.addLayer(fixture.target, {
            detailMapUuid: 'detail-b',
            normalMapUuid: 'normal-b',
            metallic: 0.4,
            roughness: 0.6,
            tileSize: 8,
        });
        expect(added).toMatchObject({ valid: true });
        expect((added as any).layers[0]).toMatchObject({ detailMapUuid: 'detail-a' });
        expect((added as any).layers[1]).toMatchObject({ detailMapUuid: 'detail-b', normalMapUuid: 'normal-b' });

        const updated = await service.updateLayer(fixture.target, 1, {
            detailMapUuid: 'detail-c',
            roughness: 0.25,
        });
        expect(updated).toMatchObject({ valid: true });
        expect((updated as any).layers[0]).toMatchObject({ detailMapUuid: 'detail-a' });
        expect((updated as any).layers[1]).toMatchObject({ detailMapUuid: 'detail-c', roughness: 0.25 });

        const removed = await service.removeLayer(fixture.target, 1);
        expect(removed).toMatchObject({ valid: true });
        expect((removed as any).layers[0]).toMatchObject({ detailMapUuid: 'detail-a' });
        expect((removed as any).layers[1]).toBeNull();

        // Current-layer selection is a session control, not an asset mutation or an Undo entry.
        service.setCurrentLayer(fixture.target, 0);
        expect(mockUndo.push).toHaveBeenCalledTimes(4);
        expect(mockUndo.push.mock.calls.map(([command]) => command.meta.type)).toEqual([
            'terrain:save-manage',
            'terrain:add-layer',
            'terrain:update-layer',
            'terrain:remove-layer',
        ]);
        expect(mockUndo.push.mock.calls.every(([command]) => command.meta.scope.editorType === 'scene')).toBe(true);
        expect((fixture.terrain as any).exportLayerListToAsset).toHaveBeenCalled();
        expect(mockServiceEventEmit).toHaveBeenCalledWith('node:change', fixture.node, { type: 'component-changed' });
        expect(engine.repaintInEditMode).toHaveBeenCalledTimes(4);

        const [manageCommand, addCommand, updateCommand, removeCommand] = mockUndo.push.mock.calls.map(([command]) => command);
        expect(mockEmit).toHaveBeenCalledWith('terrain:changed', fixture.terrain);
        await manageCommand.undo();
        expect(fixture.state.manage).toEqual(initialManage);
        await manageCommand.redo();
        expect(fixture.state.manage).toEqual({ tileSize: 3, weightMapSize: 128, lightMapSize: 64, blockCount: [4, 2] });

        const assetSyncCallsBeforeLayerUndo = (fixture.terrain as any).exportLayerListToAsset.mock.calls.length;
        await addCommand.undo();
        expect(fixture.state.layers).toEqual(initialLayers);
        expect((fixture.terrain as any).exportLayerListToAsset).toHaveBeenCalledTimes(assetSyncCallsBeforeLayerUndo + 1);
        await addCommand.redo();
        expect(fixture.state.layers[1]).toMatchObject({ detailMapUuid: 'detail-b', normalMapUuid: 'normal-b' });
        expect((fixture.terrain as any).exportLayerListToAsset).toHaveBeenCalledTimes(assetSyncCallsBeforeLayerUndo + 2);
        expect(mockEmit).toHaveBeenCalledWith('terrain:changed', fixture.terrain);

        await updateCommand.undo();
        expect(fixture.state.layers[1]).toMatchObject({ detailMapUuid: 'detail-b', roughness: 0.6 });
        await updateCommand.redo();
        expect(fixture.state.layers[1]).toMatchObject({ detailMapUuid: 'detail-c', roughness: 0.25 });

        await removeCommand.undo();
        expect(fixture.state.layers[1]).toMatchObject({ detailMapUuid: 'detail-c', roughness: 0.25 });
        await removeCommand.redo();
        expect(fixture.state.layers[1]).toBeNull();

        const beforeRejectedDrop = clone(fixture.state);
        mockLoadAny.mockResolvedValueOnce({ _uuid: 'not-a-texture' });
        expect(await service.addLayer(fixture.target, {
            detailMapUuid: 'not-a-texture', normalMapUuid: null, metallic: 0, roughness: 1, tileSize: 1,
        })).toEqual({ target: fixture.target, valid: true, assetUuid: 'terrain-asset', ...beforeRejectedDrop });
        expect(mockUndo.push).toHaveBeenCalledTimes(4);

        expect(await service.updateLayer(other.target, 0, { roughness: 0.5 })).toEqual({ target: other.target, valid: false });
        const textureLoadsBeforeRejectedTarget = mockLoadAny.mock.calls.length;
        expect(await service.addLayer(other.target, {
            detailMapUuid: 'detail-on-stale-target', normalMapUuid: null, metallic: 0, roughness: 1, tileSize: 1,
        })).toEqual({ target: other.target, valid: false });
        expect(mockLoadAny).toHaveBeenCalledTimes(textureLoadsBeforeRejectedTarget);
        expect(mockUndo.push).toHaveBeenCalledTimes(4);
        expect(other.state).not.toEqual(fixture.state);
    });

    it('saves existing Terrain bytes through the binary client and clears dirty state only after the matching asset succeeds', async () => {
        const fixture = createFixture();
        (fixture.terrain as any)._asset = { _uuid: '10f83b52-8786-4de7-89e1-92e34e3176fc' };
        (fixture.terrain as any).isTerrainChange = true;
        const bytes = new Uint8Array([0, 1, 127, 255]);
        mockAssetBinarySave.mockResolvedValue({ uuid: '10f83b52-8786-4de7-89e1-92e34e3176fc' });

        const service = new TerrainService();
        jest.spyOn(service, 'serialize').mockReturnValue(bytes);

        await expect(service.saveAsset(false, fixture.terrain)).resolves.toBe(0);

        expect(mockAssetBinarySave).toHaveBeenCalledWith('10f83b52-8786-4de7-89e1-92e34e3176fc', bytes);
        expect((fixture.terrain as any).isTerrainChange).toBe(false);
    });

    it('keeps a Terrain dirty when it is edited again while its bytes are being written', async () => {
        const fixture = createFixture();
        (fixture.terrain as any)._asset = { _uuid: '10f83b52-8786-4de7-89e1-92e34e3176fc' };
        const service = new TerrainService();
        // Edits mark the selected terrain dirty through the public setter.
        service.selectedComponents.push(fixture.terrain);
        service.isTerrainChange = true;
        jest.spyOn(service, 'serialize').mockReturnValue(new Uint8Array([1]));
        mockAssetBinarySave.mockImplementation(async (uuid: string) => {
            service.isTerrainChange = true;
            return { uuid };
        });

        await expect(service.saveAsset(false, fixture.terrain)).resolves.toBe(0);
        expect((fixture.terrain as any).isTerrainChange).toBe(true);

        mockAssetBinarySave.mockImplementation(async (uuid: string) => ({ uuid }));
        await expect(service.saveAsset(false, fixture.terrain)).resolves.toBe(0);
        expect((fixture.terrain as any).isTerrainChange).toBe(false);
    });

    it('keeps a Terrain dirty when the binary client rejects', async () => {
        const fixture = createFixture();
        (fixture.terrain as any)._asset = { _uuid: '10f83b52-8786-4de7-89e1-92e34e3176fc' };
        (fixture.terrain as any).isTerrainChange = true;
        mockAssetBinarySave.mockRejectedValue(new Error('Raw binary body exceeds 50 MiB'));
        const service = new TerrainService();
        jest.spyOn(service, 'serialize').mockReturnValue(new Uint8Array([1]));
        const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);

        await expect(service.saveAsset(false, fixture.terrain)).resolves.toBe(2);

        expect((fixture.terrain as any).isTerrainChange).toBe(true);
        consoleError.mockRestore();
    });

    it.each(['saveAsset', 'saveAssetDialog'] as const)('%s preserves an earlier failure when a later terrain saves', async method => {
        const failed = createFixture('failed', 'failed-terrain');
        const saved = createFixture('saved', 'saved-terrain');
        for (const f of [failed, saved]) {
            (f.terrain as any)._asset = { _uuid: f.target.componentUuid };
            (f.terrain as any).isTerrainChange = true;
        }
        mockAssetBinarySave.mockResolvedValueOnce(null).mockResolvedValueOnce({ uuid: saved.target.componentUuid });
        const service = new TerrainService();
        service.editedComponents.push(failed.terrain, saved.terrain);
        jest.spyOn(service, 'serialize').mockReturnValue(new Uint8Array([1]));
        await expect(service[method]()).resolves.toBe(2);
        expect({ failedDirty: (failed.terrain as any).isTerrainChange, savedDirty: (saved.terrain as any).isTerrainChange }).toEqual({ failedDirty: true, savedDirty: false });
    });

    it('does not hide a failed existing terrain when a later unsaved terrain is created', async () => {
        const failed = createFixture('failed', 'failed-terrain');
        const created = createFixture('created', 'created-terrain');
        (failed.terrain as any)._asset = { _uuid: 'failed' };
        (created.terrain as any)._asset = null;
        (failed.terrain as any).isTerrainChange = true;
        (created.terrain as any).isTerrainChange = true;
        mockAssetBinarySave.mockResolvedValue(null);
        mockAssetBinaryCreate.mockResolvedValue({ uuid: 'created' });
        mockLoadAny.mockResolvedValue({ _uuid: 'created' });
        const service = new TerrainService();
        service.editedComponents.push(failed.terrain, created.terrain);
        jest.spyOn(service, 'serialize').mockReturnValue(new Uint8Array([1]));
        await expect(service.saveAssetDialog('db://assets/created.terrain')).resolves.toBe(2);
        expect({ failedDirty: (failed.terrain as any).isTerrainChange, createdDirty: (created.terrain as any).isTerrainChange }).toEqual({ failedDirty: true, createdDirty: false });
    });

    it('creates a Terrain asset through the binary client using the requested db:// target', async () => {
        const fixture = createFixture();
        (fixture.terrain as any)._asset = null;
        (fixture.terrain as any).isTerrainChange = true;
        const bytes = new Uint8Array([9, 8, 7]);
        const loadedAsset = { _uuid: 'created-terrain-uuid' };
        mockAssetBinaryCreate.mockResolvedValue({ uuid: 'created-terrain-uuid' });
        mockLoadAny.mockResolvedValue(loadedAsset);
        const service = new TerrainService();
        service.select(fixture.target.nodeUuid);
        jest.spyOn(service, 'serialize').mockReturnValue(bytes);

        await expect(service.saveAssetDialog('db://assets/terrain/New.terrain')).resolves.toBe(0);

        expect(mockAssetBinaryCreate).toHaveBeenCalledWith({
            target: 'db://assets/terrain/New.terrain',
            overwrite: true,
            content: bytes,
        });
        expect(mockLoadAny).toHaveBeenCalledWith('created-terrain-uuid');
        expect((fixture.terrain as any)._asset).toBe(loadedAsset);
        expect((fixture.terrain as any).isTerrainChange).toBe(false);
    });

});
