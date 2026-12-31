import {
    canvasRevision,
    readExpectedCanvas,
    resetCanvasRevisionForTesting,
    runtimeIdOf,
    STALE_SNAPSHOT,
    STALE_SNAPSHOT_PREFIX,
    staleSnapshotError,
} from '../scene-process/service/core/canvas-revision';
import { PropertyPreviewStore } from '../scene-process/service/core/property-preview';

function deferred<T = void>() {
    let resolve!: (v: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

describe('canvasRevision runtime tracker', () => {
    beforeEach(() => {
        resetCanvasRevisionForTesting();
    });

    afterEach(() => {
        resetCanvasRevisionForTesting();
    });

    it('tracks in-flight writes with idempotent end callbacks', () => {
        const start = canvasRevision.value;
        const end = canvasRevision.beginWrite();
        expect(canvasRevision.value).toBe(start + 1);
        expect(canvasRevision.inFlight).toBe(1);
        expect(canvasRevision.busy).toBe(true);

        end();
        expect(canvasRevision.value).toBe(start + 2);
        expect(canvasRevision.inFlight).toBe(0);
        expect(canvasRevision.busy).toBe(false);

        // Calling end() a second time must be a no-op.
        end();
        expect(canvasRevision.value).toBe(start + 2);
        expect(canvasRevision.inFlight).toBe(0);
        expect(canvasRevision.busy).toBe(false);
    });

    it('tracks active interactions with idempotent end callbacks', () => {
        const start = canvasRevision.value;
        const end = canvasRevision.beginInteraction();
        expect(canvasRevision.interactions).toBe(1);
        expect(canvasRevision.busy).toBe(true);
        expect(canvasRevision.value).toBe(start + 1);

        end();
        expect(canvasRevision.interactions).toBe(0);
        expect(canvasRevision.busy).toBe(false);
        expect(canvasRevision.value).toBe(start + 2);

        end();
        expect(canvasRevision.interactions).toBe(0);
        expect(canvasRevision.value).toBe(start + 2);
    });

    it('manages the swap gate, rejects overlapping holds, and allows idempotent release', async () => {
        expect(canvasRevision.swapGate()).toBeUndefined();
        const release = canvasRevision.holdSwap();
        try {
            const gate1 = canvasRevision.swapGate();
            const gate2 = canvasRevision.swapGate();
            expect(gate1).toBeDefined();
            expect(gate2).toBe(gate1);
            expect(() => canvasRevision.holdSwap()).toThrow();

            let settled = false;
            gate1!.then(() => { settled = true; });
            await Promise.resolve();
            await Promise.resolve();
            expect(settled).toBe(false);

            release();
            expect(canvasRevision.swapGate()).toBeUndefined();
            await gate1;
            expect(settled).toBe(true);

            // Second release must be a no-op.
            expect(() => release()).not.toThrow();
            expect(canvasRevision.swapGate()).toBeUndefined();
        } finally {
            release();
        }
    });

    it('generates stable distinct runtimeIds per owner object', () => {
        const ownerA = {};
        const ownerB = {};
        const idA1 = runtimeIdOf(ownerA);
        const idA2 = runtimeIdOf(ownerA);
        const idB = runtimeIdOf(ownerB);
        expect(typeof idA1).toBe('string');
        expect(idA1.length).toBeGreaterThan(0);
        expect(idA1).toBe(idA2);
        expect(idB).not.toBe(idA1);
    });

    it('parses expectedCanvas strictly', () => {
        expect(readExpectedCanvas(undefined)).toBeUndefined();
        expect(readExpectedCanvas({})).toBeUndefined();
        expect(readExpectedCanvas({ expectedCanvas: undefined })).toBeUndefined();

        const valid = { runtimeId: 'rt-1', uuid: 'scene-1', generation: 2, editRevision: 5 };
        expect(readExpectedCanvas({ expectedCanvas: valid })).toEqual(valid);

        expect(readExpectedCanvas({ expectedCanvas: null })).toBe('invalid');
        expect(readExpectedCanvas({ expectedCanvas: 'bad' })).toBe('invalid');
        expect(readExpectedCanvas({ expectedCanvas: { runtimeId: 'rt-1', uuid: 'scene-1', generation: 2 } })).toBe('invalid');
        expect(readExpectedCanvas({ expectedCanvas: { runtimeId: '', uuid: 'scene-1', generation: 2, editRevision: 5 } })).toBe('invalid');
        expect(readExpectedCanvas({ expectedCanvas: { runtimeId: 'rt-1', uuid: 'scene-1', generation: '2', editRevision: 5 } })).toBe('invalid');
        expect(readExpectedCanvas({ expectedCanvas: { runtimeId: 'rt-1', uuid: 'scene-1', generation: 2, editRevision: 1.5 } })).toBe('invalid');
        expect(readExpectedCanvas({ expectedCanvas: { runtimeId: 'rt-1', uuid: 'scene-1', generation: NaN, editRevision: 5 } })).toBe('invalid');
    });

    it('builds staleSnapshotError with code and prefix', () => {
        const err = staleSnapshotError('x');
        expect(err).toBeInstanceOf(Error);
        expect((err as { code?: string }).code).toBe(STALE_SNAPSHOT);
        expect(err.message).toBe(`${STALE_SNAPSHOT_PREFIX}x`);
    });

    it('tracks PropertyPreviewStore interactions through preview, commit, cancel, and clear', async () => {
        let currentValue = 1;
        const commits: Array<{ before: number; after: number }> = [];
        const store = new PropertyPreviewStore<number>({
            read: () => currentValue,
            write: async (_target, value) => {
                currentValue = value;
                return true;
            },
            commit: (_target, before, after) => {
                commits.push({ before, after });
            },
        });

        const target1 = { uuid: 'n1', path: 'position.x', previewId: 'p1' };
        const rev0 = canvasRevision.value;
        await expect(store.preview(target1, 10)).resolves.toBe(true);
        expect(canvasRevision.interactions).toBe(1);
        expect(canvasRevision.busy).toBe(true);
        expect(canvasRevision.value).toBeGreaterThan(rev0);

        await expect(store.commit(target1)).resolves.toBe(true);
        expect(canvasRevision.interactions).toBe(0);
        expect(canvasRevision.busy).toBe(false);
        expect(commits).toEqual([{ before: 1, after: 10 }]);

        const target2 = { uuid: 'n1', path: 'position.x', previewId: 'p2' };
        await expect(store.preview(target2, 20)).resolves.toBe(true);
        expect(canvasRevision.interactions).toBe(1);
        await expect(store.cancel(target2)).resolves.toBe(true);
        expect(canvasRevision.interactions).toBe(0);
        expect(currentValue).toBe(10);

        const target3 = { uuid: 'n1', path: 'position.x', previewId: 'p3' };
        await expect(store.preview(target3, 30)).resolves.toBe(true);
        expect(canvasRevision.interactions).toBe(1);
        store.clear();
        expect(canvasRevision.interactions).toBe(0);
        expect(canvasRevision.busy).toBe(false);
    });

    it('releases a first preview whose write fails or throws', async () => {
        let value = 1;
        const write = jest.fn(async (_target: unknown, next: number) => { value = next; return true; });
        const store = new PropertyPreviewStore<number>({ read: () => value, write, commit: jest.fn() });
        const target = { uuid: 'n1', path: 'position.x', previewId: 'p1' };

        write.mockResolvedValueOnce(false);
        await expect(store.preview(target, 10)).resolves.toBe(false);
        expect(canvasRevision.busy).toBe(false);

        write.mockImplementationOnce(async (_target, next) => { value = next; throw new Error('partial write'); });
        await expect(store.preview({ ...target, previewId: 'p2' }, 20)).rejects.toThrow('partial write');
        expect(value).toBe(1);
        expect(canvasRevision.busy).toBe(false);

        await expect(store.preview({ ...target, previewId: 'p3' }, 30)).resolves.toBe(true);
        expect(canvasRevision.interactions).toBe(1);
        store.clear();
    });

    it.each(['cancel', 'commit'] as const)('stops holding the canvas busy when %s finds the target deleted', async operation => {
        let value = 1;
        let exists = true;
        const store = new PropertyPreviewStore<number>({
            read: () => exists ? value : undefined,
            write: async (_target, next) => { if (!exists) return false; value = next; return true; },
            commit: jest.fn(),
        });
        const target = { uuid: 'n1', path: 'position.x', previewId: 'p1' };
        await store.preview(target, 10);
        exists = false;
        await expect(store[operation](target)).resolves.toBe(false);
        expect(canvasRevision.busy).toBe(false);

        // Undoing the deletion brings the node back; the preview can still be cancelled.
        exists = true;
        await expect(store.cancel(target)).resolves.toBe(true);
        expect(value).toBe(1);
        expect(canvasRevision.busy).toBe(false);
    });

    it('runs a preview queued during a reload swap only after the gate opens', async () => {
        const write = jest.fn(async () => true);
        const store = new PropertyPreviewStore<number>({ read: () => 1, write, commit: jest.fn() });
        const release = canvasRevision.holdSwap();
        const pending = store.preview({ uuid: 'n1', path: 'position.x', previewId: 'p1' }, 2);
        await new Promise(resolve => setImmediate(resolve));
        expect(write).not.toHaveBeenCalled();
        release();
        await expect(pending).resolves.toBe(true);
        store.clear();
    });

    describe('scene services', () => {
        const globals = ['cc', 'EditorExtends'] as const;
        let saved: Map<string, PropertyDescriptor | undefined>;

        beforeEach(() => {
            saved = new Map(globals.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
        });

        afterEach(() => {
            for (const [name, descriptor] of saved) {
                if (descriptor) Object.defineProperty(globalThis, name, descriptor);
                else Reflect.deleteProperty(globalThis, name);
            }
            jest.resetModules();
        });

        function mockCanvasRevision() {
            jest.doMock('../scene-process/service/core/canvas-revision', () => ({
                canvasRevision,
                readExpectedCanvas,
                resetCanvasRevisionForTesting,
                runtimeIdOf,
                STALE_SNAPSHOT,
                STALE_SNAPSHOT_PREFIX,
                staleSnapshotError,
            }));
        }

        it('blocks UndoService.undo behind an active swap gate until released', async () => {
            let UndoServiceCtor: any;
            jest.isolateModules(() => {
                mockCanvasRevision();
                jest.doMock('cc', () => ({
                    __esModule: true,
                    Vec3: class {},
                    LightProbeGroup: class {},
                    Component: class {},
                    Node: class {},
                    director: { getScene: () => null },
                    js: { getClassName: (c: any) => c?.name ?? '' },
                }));
                jest.doMock('../scene-process/service/core', () => ({
                    BaseService: class { broadcast() {} },
                }));
                jest.doMock('../scene-process/service/core/decorator', () => ({
                    register: () => () => undefined,
                    Service: { Engine: { repaintInEditMode() {} } },
                }));
                jest.doMock('../scene-process/service/core/global-events', () => ({
                    ServiceEvents: { emit: jest.fn() },
                }));
                jest.doMock('../scene-process/service/dump', () => ({
                    __esModule: true,
                    default: { dumpNode: jest.fn(), dumpComponent: jest.fn() },
                }));
                ({ UndoService: UndoServiceCtor } = require('../scene-process/service/undo'));
            });

            Object.assign(globalThis, { cc: { director: { getScene: () => null } } });
            const service = new UndoServiceCtor();
            const undoMock = jest.fn(async () => ({ success: true, commandId: 'c1', label: 'Cmd' }));
            service.push({
                meta: { id: 'c1', label: 'Cmd', type: 'test', scope: {}, timestamp: 1 },
                undo: undoMock,
                redo: async () => ({ success: true, commandId: 'c1', label: 'Cmd' }),
            });

            const release = canvasRevision.holdSwap();
            try {
                const pending = service.undo();
                await new Promise(resolve => setImmediate(resolve));
                expect(undoMock).not.toHaveBeenCalled();

                release();
                await expect(pending).resolves.toMatchObject({ success: true, commandId: 'c1' });
                expect(undoMock).toHaveBeenCalledTimes(1);
                expect(canvasRevision.inFlight).toBe(0);
            } finally {
                release();
            }
        });

        describe('write helpers', () => {
            const scene = { name: 'canvas' };
            let nodes: Map<string, any>;
            let components: Map<string, any>;
            let pushed: jest.Mock;
            let nodeUndo: any;
            let componentService: any;

            const makeNode = (uuid: string, nodeScene: object = scene) => ({ uuid, isValid: true, scene: nodeScene });
            const makeComponent = (uuid: string, node: any) => ({ uuid, isValid: true, node });

            beforeEach(() => {
                nodes = new Map();
                components = new Map();
                pushed = jest.fn();
                Object.assign(globalThis, {
                    EditorExtends: {
                        Node: {
                            getNode: (uuid: string) => nodes.get(uuid) ?? null,
                            getNodes: () => Object.fromEntries(nodes),
                            getNodePath: () => '/Node',
                        },
                        Component: { getComponent: (uuid: string) => components.get(uuid) ?? null, getPathFromUuid: () => '' },
                    },
                });
                let NodeUndoHelperCtor: any;
                let ComponentServiceCtor: any;
                jest.isolateModules(() => {
                    mockCanvasRevision();
                    jest.doMock('cc', () => ({
                        __esModule: true,
                        Component: class {},
                        Node: class {},
                        RigidBody: class {},
                        Collider: class {},
                        MeshCollider: class {},
                        UITransform: class {},
                        Canvas: class {},
                        Scene: class {},
                        PolygonCollider2D: class {},
                        director: { getScene: () => scene },
                        animation: {},
                        Animation: class {},
                        ERigidBodyType: {},
                        EColliderType: {},
                        js: { getClassName: (c: any) => c?.name ?? '' },
                    }));
                    jest.doMock('../scene-process/service/core', () => ({
                        BaseService: class { emit = jest.fn(); broadcast = jest.fn(); },
                        register: () => () => undefined,
                        Service: { Undo: { isApplying: () => false, hasActiveRecording: () => false, push: pushed } },
                    }));
                    jest.doMock('../scene-process/service/core/decorator', () => ({
                        queryRegisteredService: (name: string) => name === 'Editor' ? { getRootNode: () => ({ scene }) } : null,
                    }));
                    jest.doMock('../scene-process/service/dump', () => ({ __esModule: true, default: {} }));
                    jest.doMock('../scene-process/service/node/index', () => ({ __esModule: true, default: {} }));
                    jest.doMock('../scene-process/service/component/index', () => ({
                        __esModule: true,
                        default: { query: (uuid: string) => components.get(uuid) ?? null },
                    }));
                    jest.doMock('../scene-process/service/component/utils', () => ({ __esModule: true, default: {} }));
                    jest.doMock('../scene-process/service/core/backend-view', () => ({ backendView: {} }));
                    jest.doMock('../scene-process/service/undo/commands/create-node-command', () => ({ CreateNodeCommand: {} }));
                    jest.doMock('../scene-process/service/prefab', () => ({}));
                    jest.doMock('../scene-process/rpc', () => ({ Rpc: { getInstance: () => ({ request: jest.fn() }) } }));
                    ({ NodeUndoHelper: NodeUndoHelperCtor } = require('../scene-process/service/node/node-undo'));
                    ({ ComponentService: ComponentServiceCtor } = require('../scene-process/service/component'));
                });
                nodeUndo = new NodeUndoHelperCtor(jest.fn());
                componentService = Object.create(ComponentServiceCtor.prototype);
                jest.spyOn(console, 'warn').mockImplementation(() => undefined);
            });

            afterEach(() => {
                jest.restoreAllMocks();
            });

            it('tracks a write on a current node as one in-flight edit without waiting', async () => {
                const node = makeNode('n1');
                nodes.set('n1', node);
                const mutation = deferred<boolean>();
                const start = canvasRevision.value;
                const pending = nodeUndo.recordNodeSnapshot(node, { label: 'Set', type: 'node:set-property', record: false }, () => mutation.promise);
                expect(canvasRevision.inFlight).toBe(1);
                expect(canvasRevision.value).toBe(start + 1);
                mutation.resolve(true);
                await expect(pending).resolves.toBe(true);
                expect(canvasRevision.inFlight).toBe(0);
                expect(canvasRevision.value).toBe(start + 2);

                const comp = makeComponent('c1', node);
                components.set('c1', comp);
                await expect(componentService._recordComponentPropertySnapshot(node,
                    { label: 'Set', type: 'component:set-property', nodePath: '/Node', path: 'enabled', record: false },
                    async () => true)).resolves.toBe(true);
                await expect(componentService._recordComponentSnapshot(comp,
                    { label: 'Reset', type: 'component:reset', record: false }, async () => true)).resolves.toBe(true);
            });

            it.each([false, true])('drops a node write queued behind a swap that replaced the node under the same UUID (record: %s)', async record => {
                const stale = makeNode('n1');
                nodes.set('n1', stale);
                const mutate = jest.fn(async () => true);
                const release = canvasRevision.holdSwap();
                const pending = nodeUndo.recordNodeSnapshot(stale, { label: 'Set', type: 'node:set-property', record }, mutate);
                // A failed commit rolls back by rebuilding the canvas; the UUIDs stay, the objects do not.
                nodes.set('n1', makeNode('n1'));
                const start = canvasRevision.value;
                release();
                await expect(pending).resolves.toBe(false);
                expect(mutate).not.toHaveBeenCalled();
                expect(pushed).not.toHaveBeenCalled();
                expect(canvasRevision.value).toBe(start);
                expect(canvasRevision.inFlight).toBe(0);
            });

            it.each([
                ['destroyed', (node: any) => { node.isValid = false; }],
                ['left in the previous scene', (node: any) => { nodes.delete(node.uuid); node.scene = { name: 'previous' }; }],
            ])('drops a node write when the node was %s during an earlier await', async (_label, invalidate) => {
                const node = makeNode('n1');
                nodes.set('n1', node);
                invalidate(node);
                const mutate = jest.fn(async () => true);
                await expect(nodeUndo.recordNodeSnapshot(node, { label: 'Set', type: 'node:set-property' }, mutate)).resolves.toBe(false);
                await expect(componentService._recordComponentPropertySnapshot(node,
                    { label: 'Set', type: 'component:set-property', nodePath: '/Node', path: 'enabled' }, mutate)).resolves.toBe(false);
                expect(mutate).not.toHaveBeenCalled();
                expect(canvasRevision.inFlight).toBe(0);
            });

            it('drops a component write when the component was replaced under the same UUID', async () => {
                const node = makeNode('n1');
                nodes.set('n1', node);
                const stale = makeComponent('c1', node);
                components.set('c1', makeComponent('c1', node));
                const mutate = jest.fn(async () => true);
                await expect(componentService._recordComponentSnapshot(stale,
                    { label: 'Reset', type: 'component:reset', record: false }, mutate)).resolves.toBe(false);
                expect(mutate).not.toHaveBeenCalled();
            });
        });
    });
});
