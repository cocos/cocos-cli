const mockService = {
    Editor: {
        getCurrentEditorType: jest.fn(),
        getRootNode: jest.fn(),
    },
};
const mockCc = {
    director: {
        getScene: jest.fn(),
    },
};

jest.mock('cc', () => ({
    __esModule: true,
    default: mockCc,
    ParticleSystem2D: class {},
}));

jest.mock('../scene-process/service/core/decorator', () => ({
    register: () => () => undefined,
    Service: mockService,
}));

describe('SelectionService prefab path resolution', () => {
    afterEach(() => {
        jest.resetModules();
        jest.clearAllMocks();
        mockService.Editor.getCurrentEditorType.mockReturnValue('unknown');
        mockService.Editor.getRootNode.mockReturnValue(null);
        mockCc.director.getScene.mockReturnValue(null);
        delete (globalThis as any).EditorExtends;
    });

    it('stores uuid for prefab-root-relative paths when EditorExtends has no absolute path entry', () => {
        const child = { name: 'Child', uuid: 'child-uuid', children: [], components: [] };
        const root = { name: 'Node', uuid: 'root-uuid', children: [child], components: [] };
        (globalThis as any).EditorExtends = {
            Node: {
                getNodeUuidByPath: jest.fn(() => ''),
                getNodeByPath: jest.fn(() => null),
            },
        };
        mockService.Editor.getCurrentEditorType.mockReturnValue('prefab');
        mockService.Editor.getRootNode.mockReturnValue(root);

        const { SelectionService } = require('../scene-process/service/selection');
        const selection = new SelectionService();
        const broadcast = jest.spyOn(selection, 'broadcast').mockImplementation(() => undefined);

        selection.select('Node/Child');

        expect((selection as any)._selections).toEqual([{ path: 'Node/Child', uuid: 'child-uuid' }]);
        expect(broadcast).toHaveBeenCalledWith('selection:select', 'Node/Child', ['Node/Child']);
    });

    it('stores uuid for the prefab root path itself', () => {
        const root = { name: 'Node', uuid: 'root-uuid', children: [], components: [] };
        (globalThis as any).EditorExtends = {
            Node: {
                getNodeUuidByPath: jest.fn(() => ''),
                getNodeByPath: jest.fn(() => null),
            },
        };
        mockService.Editor.getCurrentEditorType.mockReturnValue('prefab');
        mockService.Editor.getRootNode.mockReturnValue(root);

        const { SelectionService } = require('../scene-process/service/selection');
        const selection = new SelectionService();
        jest.spyOn(selection, 'broadcast').mockImplementation(() => undefined);

        selection.select('Node');

        expect((selection as any)._selections).toEqual([{ path: 'Node', uuid: 'root-uuid' }]);
    });

    it('stores uuid for prefab paths with scene and hidden Canvas prefixes', () => {
        const child = { name: 'Child', uuid: 'child-uuid', children: [], components: [] };
        const root = { name: 'Node', uuid: 'root-uuid', children: [child], components: [] };
        (globalThis as any).EditorExtends = {
            Node: {
                getNodeUuidByPath: jest.fn(() => ''),
                getNodeByPath: jest.fn(() => null),
            },
        };
        mockService.Editor.getCurrentEditorType.mockReturnValue('prefab');
        mockService.Editor.getRootNode.mockReturnValue(root);

        const { SelectionService } = require('../scene-process/service/selection');
        const selection = new SelectionService();
        jest.spyOn(selection, 'broadcast').mockImplementation(() => undefined);

        mockCc.director.getScene.mockReturnValue({ name: 'virtual-scene' });
        selection.select('virtual-scene/should_hide_in_hierarchy/Node/Child');

        expect((selection as any)._selections).toEqual([{
            path: 'virtual-scene/should_hide_in_hierarchy/Node/Child',
            uuid: 'child-uuid',
        }]);
    });

    it('uses prefab system path segments when display names collide with generated suffixes', () => {
        const generatedSuffixNode = { name: 'Child', uuid: 'generated-uuid', children: [], components: [] };
        const literalSuffixNode = { name: 'Child_001', uuid: 'literal-uuid', children: [], components: [] };
        const root = {
            name: 'Node',
            uuid: 'root-uuid',
            children: [generatedSuffixNode, literalSuffixNode],
            components: [],
        };
        (globalThis as any).EditorExtends = {
            Node: {
                getNodeUuidByPath: jest.fn(() => ''),
                getNodeByPath: jest.fn(() => null),
                getNodePath: jest.fn((node: any) => {
                    if (node === root) return 'Node';
                    if (node === generatedSuffixNode) return 'Node/Child_001';
                    if (node === literalSuffixNode) return 'Node/Child_001_001';
                    return '';
                }),
            },
        };
        mockService.Editor.getCurrentEditorType.mockReturnValue('prefab');
        mockService.Editor.getRootNode.mockReturnValue(root);

        const { SelectionService } = require('../scene-process/service/selection');
        const { getEditorNodeByPath } = require('../scene-process/service/utils/editor-node');
        const selection = new SelectionService();
        jest.spyOn(selection, 'broadcast').mockImplementation(() => undefined);

        selection.select('Node/Child_001');

        expect((selection as any)._selections).toEqual([{
            path: 'Node/Child_001',
            uuid: 'generated-uuid',
        }]);
        expect(getEditorNodeByPath('Node/Child_001')).toBe(generatedSuffixNode);
        expect(getEditorNodeByPath('Node\\Child_001')).toBe(generatedSuffixNode);
    });

    it('does not alias the prefab display root name when its system path segment differs', () => {
        const child = { name: 'Child', uuid: 'child-uuid', children: [], components: [] };
        const root = { name: 'Player', uuid: 'root-uuid', children: [child], components: [] };
        (globalThis as any).EditorExtends = {
            Node: {
                getNodeUuidByPath: jest.fn(() => ''),
                getNodeByPath: jest.fn(() => null),
                getNodePath: jest.fn((node: any) => {
                    if (node === root) return 'virtual-scene/should_hide_in_hierarchy/Player_001/';
                    if (node === child) return 'virtual-scene/should_hide_in_hierarchy/Player_001/Child';
                    return '';
                }),
            },
        };
        mockService.Editor.getCurrentEditorType.mockReturnValue('prefab');
        mockService.Editor.getRootNode.mockReturnValue(root);

        const { getEditorNodeUuidByPath } = require('../scene-process/service/utils/editor-node');

        expect(getEditorNodeUuidByPath('Player/Child')).toBe('');
        expect(getEditorNodeUuidByPath('Player_001/Child')).toBe('child-uuid');
        expect(getEditorNodeUuidByPath('should_hide_in_hierarchy/Player/Child')).toBe('');
        expect(getEditorNodeUuidByPath('should_hide_in_hierarchy/Player_001/Child')).toBe('child-uuid');
    });

    it('does not resolve stale prefab paths from a previous virtual scene', () => {
        const child = { name: 'Child', uuid: 'child-uuid', children: [], components: [] };
        const root = { name: 'Node', uuid: 'root-uuid', children: [child], components: [] };
        (globalThis as any).EditorExtends = {
            Node: {
                getNodeUuidByPath: jest.fn(() => ''),
                getNodeByPath: jest.fn(() => null),
            },
        };
        mockService.Editor.getCurrentEditorType.mockReturnValue('prefab');
        mockService.Editor.getRootNode.mockReturnValue(root);
        mockCc.director.getScene.mockReturnValue({ name: 'new-virtual-scene' });

        const { SelectionService } = require('../scene-process/service/selection');
        const selection = new SelectionService();
        jest.spyOn(selection, 'broadcast').mockImplementation(() => undefined);

        selection.select('old-virtual-scene/should_hide_in_hierarchy/Node/Child');

        expect((selection as any)._selections).toEqual([{
            path: 'old-virtual-scene/should_hide_in_hierarchy/Node/Child',
            uuid: '',
        }]);
    });

    it('does not match arbitrary old paths that merely contain the prefab root name', () => {
        const child = { name: 'Child', uuid: 'child-uuid', children: [], components: [] };
        const root = { name: 'Node', uuid: 'root-uuid', children: [child], components: [] };
        (globalThis as any).EditorExtends = {
            Node: {
                getNodeUuidByPath: jest.fn(() => ''),
                getNodeByPath: jest.fn(() => null),
            },
        };
        mockService.Editor.getCurrentEditorType.mockReturnValue('prefab');
        mockService.Editor.getRootNode.mockReturnValue(root);

        const { SelectionService } = require('../scene-process/service/selection');
        const selection = new SelectionService();
        jest.spyOn(selection, 'broadcast').mockImplementation(() => undefined);

        selection.select('Other/Node/Child');

        expect((selection as any)._selections).toEqual([{ path: 'Other/Node/Child', uuid: '' }]);
    });
});

describe('SelectionService 前导 / 归一化', () => {
    function createSelection() {
        (globalThis as any).EditorExtends = {
            Node: {
                getNodeUuidByPath: jest.fn((path: string) => (path === 'Canvas' ? 'canvas-uuid' : '')),
                getNodeByPath: jest.fn(() => null),
                getNode: jest.fn(() => null),
            },
        };
        const { SelectionService } = require('../scene-process/service/selection');
        const selection = new SelectionService();
        jest.spyOn(selection, 'broadcast').mockImplementation(() => undefined);
        return selection;
    }

    afterEach(() => {
        jest.resetModules();
        jest.clearAllMocks();
        mockService.Editor.getCurrentEditorType.mockReturnValue('unknown');
        mockService.Editor.getRootNode.mockReturnValue(null);
        mockCc.director.getScene.mockReturnValue(null);
        delete (globalThis as any).EditorExtends;
    });

    it('带前导 / 选中时存归一化路径并解析出 uuid', () => {
        const selection = createSelection();

        selection.select('/Canvas');

        expect((selection as any)._selections).toEqual([{ path: 'Canvas', uuid: 'canvas-uuid' }]);
        expect(selection.query()).toEqual(['Canvas']);
    });

    it('两种拼法只算一次选中', () => {
        const selection = createSelection();

        selection.select('Canvas');
        selection.select('/Canvas');
        selection.select('//Canvas');

        expect((selection as any)._selections).toHaveLength(1);
    });

    it('带前导 / 可以取消不带 / 选中的节点', () => {
        const selection = createSelection();

        selection.select('Canvas');
        selection.unselect('/Canvas');

        expect((selection as any)._selections).toEqual([]);
    });

    it('isSelect 忽略前导 /', () => {
        const selection = createSelection();

        selection.select('/Canvas');

        expect(selection.isSelect('Canvas')).toBe(true);
        expect(selection.isSelect('/Canvas')).toBe(true);
        expect(selection.isSelect('//Canvas')).toBe(true);
        expect(selection.isSelect('Other')).toBe(false);
    });

    it('broadcast 与 query 一致，都用归一化路径', () => {
        const selection = createSelection();
        const broadcast = jest.spyOn(selection, 'broadcast');

        selection.select('/Canvas');
        expect(broadcast).toHaveBeenCalledWith('selection:select', 'Canvas', ['Canvas']);

        selection.unselect('//Canvas');
        expect(broadcast).toHaveBeenCalledWith('selection:unselect', 'Canvas', []);
    });

    it('根路径仍然是 "/"，不会被剥成空串', () => {
        const selection = createSelection();

        selection.select('///');

        expect((selection as any)._selections).toEqual([{ path: '/', uuid: '' }]);
        expect(selection.isSelect('/')).toBe(true);
    });
});

describe('SelectionService current addresses', () => {
    function createSelection() {
        const component = { onFocusInEditor: jest.fn(), onLostFocusInEditor: jest.fn() };
        const parent = { uuid: 'parent-uuid', components: [], _components: [] };
        const child = { uuid: 'child-uuid', components: [component], _components: [component] };
        const other = { uuid: 'other-uuid', components: [], _components: [] };
        const nodes = new Map([parent, child, other].map(node => [node.uuid, node]));
        const paths = new Map([
            [parent.uuid, 'Parent'],
            [child.uuid, 'Parent/Child'],
            [other.uuid, 'Other'],
        ]);
        (globalThis as any).EditorExtends = {
            Node: {
                getNode: (uuid: string) => nodes.get(uuid) ?? null,
                getNodePath: (node: { uuid: string }) => paths.get(node.uuid) ?? '',
                getNodeUuidByPath: (path: string) => [...paths].find(([, value]) => value === path)?.[0] ?? '',
            },
        };
        const { SelectionService } = require('../scene-process/service/selection') as typeof import('../scene-process/service/selection');
        const { ServiceEvents } = require('../scene-process/service/core/global-events') as typeof import('../scene-process/service/core/global-events');
        const selection = new SelectionService();
        // Use the same optional service lifecycle as the service manager.
        (selection as { init?: () => void }).init?.();
        const broadcast = jest.spyOn(selection, 'broadcast');
        return { selection, ServiceEvents, broadcast, parent, child, other, nodes, paths, component };
    }

    afterEach(() => {
        const { ServiceEvents } = require('../scene-process/service/core/global-events');
        ServiceEvents.clear();
        jest.restoreAllMocks();
        jest.resetModules();
        jest.clearAllMocks();
        mockService.Editor.getCurrentEditorType.mockReturnValue('unknown');
        mockService.Editor.getRootNode.mockReturnValue(null);
        mockCc.director.getScene.mockReturnValue(null);
        delete (globalThis as any).EditorExtends;
    });

    it('queries the selected descendant at its current address after ancestor rename', () => {
        const { selection, ServiceEvents, parent, child, paths } = createSelection();
        selection.select('Parent/Child');

        paths.set(parent.uuid, 'Renamed');
        paths.set(child.uuid, 'Renamed/Child');
        ServiceEvents.emit('node:change', parent, { type: 'set-property', propPath: 'name' });

        expect(selection.query()).toEqual(['Renamed/Child']);
    });

    it.each(['isSelect', 'select', 'unselect', 'clear'] as const)(
        '%s uses the current descendant address without a preceding query',
        operation => {
            const { selection, ServiceEvents, parent, child, paths, broadcast, component } = createSelection();
            selection.select('Parent/Child');
            broadcast.mockClear();
            const unselected = jest.fn();
            ServiceEvents.on('selection:unselect', unselected);
            paths.set(parent.uuid, 'Other/Parent');
            paths.set(child.uuid, 'Other/Parent/Child');
            ServiceEvents.emit('node:change', parent, { type: 'parent-changed' });

            if (operation === 'isSelect') {
                expect(selection.isSelect('/Other/Parent/Child')).toBe(true);
                expect(selection.isSelect('Parent/Child')).toBe(false);
            } else if (operation === 'select') {
                selection.select('/Other/Parent/Child');
                expect(selection.query()).toEqual(['Other/Parent/Child']);
                expect(component.onFocusInEditor).toHaveBeenCalledTimes(1);
                expect(broadcast).not.toHaveBeenCalled();
            } else if (operation === 'unselect') {
                selection.unselect('/Other/Parent/Child');
                expect(selection.query()).toEqual([]);
                expect(component.onLostFocusInEditor).toHaveBeenCalledTimes(1);
                expect(broadcast.mock.calls).toEqual([['selection:unselect', 'Other/Parent/Child', []], ['selection:changed', []]]);
            } else {
                selection.clear();
                expect(unselected.mock.calls).toEqual([['Other/Parent/Child', []]]);
                expect(component.onLostFocusInEditor).toHaveBeenCalledTimes(1);
                expect(broadcast.mock.calls).toEqual([['selection:clear'], ['selection:changed', []]]);
            }
        },
    );

    it('follows Undo/Redo addresses without propPath while preserving selection order and notifications', () => {
        const { selection, ServiceEvents, parent, child, paths, broadcast, component } = createSelection();
        selection.select('Other');
        selection.select('Parent/Child');
        broadcast.mockClear();

        paths.set(child.uuid, 'Renamed/Child_001');
        ServiceEvents.emit('node:change', parent, { type: 'set-property', source: 'undo' });
        expect(selection.query()).toEqual(['Renamed/Child_001', 'Other']);
        paths.set(child.uuid, 'Parent/Child');
        ServiceEvents.emit('node:change', parent, { source: 'undo' });
        expect(selection.query()).toEqual(['Parent/Child', 'Other']);
        expect(broadcast).not.toHaveBeenCalled();
        expect(component.onFocusInEditor).toHaveBeenCalledTimes(1);
        expect(component.onLostFocusInEditor).not.toHaveBeenCalled();
    });

    it.each([
        { description: 'selected-node rename', ancestor: false, opts: { type: 'set-property', propPath: 'name' } },
        { description: 'ancestor reparent', ancestor: true, opts: { type: 'parent-changed' } },
        { description: 'ancestor Undo without property metadata', ancestor: true, opts: { source: 'undo' } },
    ] as const)('retains the latest address after $description followed by index removal', ({ ancestor, opts }) => {
        const { selection, ServiceEvents, parent, child, paths, nodes, broadcast, component } = createSelection();
        selection.select('Parent/Child');
        broadcast.mockClear();
        const currentPath = ancestor ? 'Moved/Parent/Child' : 'Parent/Renamed';
        if (ancestor) paths.set(parent.uuid, 'Moved/Parent');
        paths.set(child.uuid, currentPath);
        ServiceEvents.emit('node:change', ancestor ? parent : child, opts);
        // Remove the node before any selection read can refresh its cached address.
        nodes.delete(child.uuid);
        paths.delete(child.uuid);

        expect(selection.query()).toEqual([currentPath]);
        expect(selection.isSelect(currentPath)).toBe(true);
        expect(broadcast).not.toHaveBeenCalled();
        selection.unselect(currentPath);

        expect(selection.query()).toEqual([]);
        expect(broadcast.mock.calls).toEqual([['selection:unselect', currentPath, []], ['selection:changed', []]]);
        expect(component.onFocusInEditor).toHaveBeenCalledTimes(1);
        expect(component.onLostFocusInEditor).not.toHaveBeenCalled();
    });

    it('clears missing renamed nodes in selection order with their latest event addresses', () => {
        const { selection, ServiceEvents, child, paths, nodes, broadcast } = createSelection();
        selection.select('Other');
        selection.select('Parent/Child');
        broadcast.mockClear();
        const unselected = jest.fn();
        ServiceEvents.on('selection:unselect', unselected);
        paths.set(child.uuid, 'Parent/Renamed');
        ServiceEvents.emit('node:change', child, { type: 'set-property', propPath: 'name' });
        nodes.delete(child.uuid);
        paths.delete(child.uuid);

        selection.clear();

        expect(unselected.mock.calls).toEqual([
            ['Parent/Renamed', ['Other']],
            ['Other', []],
        ]);
        expect(broadcast.mock.calls).toEqual([['selection:clear'], ['selection:changed', []]]);
        expect(selection.query()).toEqual([]);
    });

    it('stops observing node changes when the selection service is destroyed', () => {
        const { selection, ServiceEvents, child, paths, nodes, broadcast } = createSelection();
        selection.select('Parent/Child');
        (selection as { destroy?: () => void }).destroy?.();
        broadcast.mockClear();
        paths.set(child.uuid, 'Parent/Renamed');
        ServiceEvents.emit('node:change', child, { type: 'set-property', propPath: 'name' });
        nodes.delete(child.uuid);
        paths.delete(child.uuid);

        expect(selection.query()).toEqual(['Parent/Child']);
        expect(broadcast).not.toHaveBeenCalled();
    });

    it.each([
        ['isSelect', 'unselect'],
        ['isSelect', 'clear'],
        ['select', 'unselect'],
        ['select', 'clear'],
    ] as const)('retains the latest address after %s followed by index removal and %s', (operation, removal) => {
        const { selection, ServiceEvents, child, paths, nodes, broadcast, component } = createSelection();
        selection.select('Other');
        selection.select('Parent/Child');
        broadcast.mockClear();
        const unselected = jest.fn();
        ServiceEvents.on('selection:unselect', unselected);
        paths.set(child.uuid, 'Renamed/Child');
        // No node event or query refreshes the cache before this UUID-based lookup.
        if (operation === 'isSelect') {
            expect(selection.isSelect('Renamed/Child')).toBe(true);
        } else {
            selection.select('Renamed/Child');
        }
        nodes.delete(child.uuid);
        paths.delete(child.uuid);

        expect(selection.query()).toEqual(['Renamed/Child', 'Other']);
        expect(broadcast).not.toHaveBeenCalled();
        expect(component.onFocusInEditor).toHaveBeenCalledTimes(1);
        if (removal === 'unselect') {
            selection.unselect('Renamed/Child');
            expect(selection.query()).toEqual(['Other']);
            expect(broadcast.mock.calls).toEqual([['selection:unselect', 'Renamed/Child', ['Other']], ['selection:changed', ['Other']]]);
        } else {
            selection.clear();
            expect(selection.query()).toEqual([]);
            expect(unselected.mock.calls).toEqual([['Renamed/Child', ['Other']], ['Other', []]]);
            expect(broadcast.mock.calls).toEqual([['selection:clear'], ['selection:changed', []]]);
        }
    });

    it('reports current selected paths in select and unselect event payloads without node events', () => {
        const { selection, child, paths, broadcast } = createSelection();
        selection.select('Parent/Child');
        broadcast.mockClear();
        paths.set(child.uuid, 'Renamed/Child');

        selection.select('Other');
        paths.set(child.uuid, 'Renamed/Child_001');
        selection.unselect('Other');

        expect(broadcast.mock.calls).toEqual([
            ['selection:select', 'Other', ['Other', 'Renamed/Child']],
            ['selection:changed', ['Other', 'Renamed/Child']],
            ['selection:unselect', 'Other', ['Renamed/Child_001']],
            ['selection:changed', ['Renamed/Child_001']],
        ]);
    });

    it('commits the full ordered selection before deltas, retaining focus and skipping an identical replacement', () => {
        const { selection, ServiceEvents, broadcast, component } = createSelection();
        selection.select('Parent');
        selection.select('Parent/Child');
        broadcast.mockClear();
        const snapshots: string[][] = [];
        for (const event of ['selection:select', 'selection:unselect', 'selection:changed']) {
            ServiceEvents.on(event, () => snapshots.push(selection.query()));
        }

        selection.replace(['Parent/Child', '/Other', 'Unresolved', 'Other']);
        selection.replace(['Parent/Child', 'Other', 'Unresolved']);
        const expected = ['Unresolved', 'Other', 'Parent/Child'];
        expect(snapshots).toEqual([expected, expected, expected, expected]);
        expect(broadcast.mock.calls).toEqual([
            ['selection:unselect', 'Parent', expected],
            ['selection:select', 'Other', expected],
            ['selection:select', 'Unresolved', expected],
            ['selection:changed', expected],
        ]);
        expect(component.onFocusInEditor).toHaveBeenCalledTimes(1);
        expect(component.onLostFocusInEditor).not.toHaveBeenCalled();
    });

    it('focuses and selects a newly resolved identity exactly once', () => {
        const { selection, component, paths, child, ServiceEvents } = createSelection();
        paths.delete(child.uuid);
        selection.replace(['Parent/Child']);
        const selected = jest.fn();
        ServiceEvents.on('selection:select', selected);

        paths.set(child.uuid, 'Parent/Child');
        selection.replace(['Parent/Child']);
        selection.replace(['/Parent/Child']);
        expect(selected.mock.calls).toEqual([['Parent/Child', ['Parent/Child']]]);
        expect(component.onFocusInEditor).toHaveBeenCalledTimes(1);
        selection.clear();
        expect(component.onLostFocusInEditor).toHaveBeenCalledTimes(1);
    });

    it.each(['unresolved', 'removed'])('retains focus when a selected node reuses a path (%s entry)', state => {
        const { selection, paths, nodes, child, other, component, broadcast } = createSelection();
        const destination = state === 'removed' ? 'Other' : 'Moved';
        selection.replace(['Parent/Child', destination]);
        if (state === 'removed') {
            nodes.delete(other.uuid);
            paths.delete(other.uuid);
        }
        paths.set(child.uuid, destination);
        broadcast.mockClear();

        selection.replace([destination]);

        expect(selection.query()).toEqual([destination]);
        expect(component.onFocusInEditor).toHaveBeenCalledTimes(1);
        expect(component.onLostFocusInEditor).not.toHaveBeenCalled();
        expect(broadcast.mock.calls).toEqual([['selection:changed', [destination]]]);
    });

    it('does not unselect a new occupant of a removed node’s path', () => {
        const { selection, ServiceEvents, paths, nodes, child, other } = createSelection();
        selection.select('Parent/Child');
        nodes.delete(child.uuid);
        paths.delete(child.uuid);
        paths.set(other.uuid, 'Parent/Child');
        const deltas: string[] = [];
        ServiceEvents.on('selection:unselect', () => deltas.push('removed'));
        ServiceEvents.on('selection:select', () => deltas.push('added'));

        selection.replace(['Parent/Child']);

        expect(deltas).toEqual(['added']);
    });

    it('finishes a snapshot before applying a write from its first listener', () => {
        const { selection, ServiceEvents } = createSelection();
        const snapshots: string[][] = [];
        ServiceEvents.once('selection:changed', () => selection.select('Other'));
        ServiceEvents.on('selection:changed', (paths: string[]) => {
            expect(selection.query()).toEqual(paths);
            snapshots.push(paths);
        });

        selection.select('Parent');
        selection.clear();
        selection.clear();

        expect(snapshots).toEqual([['Parent'], ['Other', 'Parent'], []]);
    });

    it('defers a nested replace until the current notification finishes and drains it before returning', () => {
        const { selection, ServiceEvents } = createSelection();
        const delivered: string[][] = [];
        const observed: Record<string, string[]> = {};
        ServiceEvents.once('selection:select', () => {
            selection.replace(['Other']);
            observed.afterReplace = selection.query();
        });
        ServiceEvents.on('selection:changed', (paths: string[]) => {
            delivered.push(paths);
            if (paths[0] === 'Other') {
                selection.select('Parent/Child');
                observed.insideListener = selection.query();
            }
        });

        selection.select('Parent');

        expect(delivered).toEqual([['Parent'], ['Other'], ['Parent/Child', 'Other']]);
        expect(observed).toEqual({ insideListener: ['Other'], afterReplace: ['Parent'] });
        expect(selection.query()).toEqual(['Parent/Child', 'Other']);
    });

    it.each(['select', 'replace'])('uses the path after focus renames a node during %s', method => {
        const { selection, component, child, paths, ServiceEvents, broadcast } = createSelection();
        component.onFocusInEditor.mockImplementationOnce(() => {
            paths.set(child.uuid, 'Parent/Renamed');
            ServiceEvents.emit('node:change', child, { type: 'set-property', propPath: 'name' });
        });

        if (method === 'select') selection.select('Parent/Child');
        else selection.replace(['Parent/Child']);

        expect(selection.query()).toEqual(['Parent/Renamed']);
        expect(broadcast.mock.calls).toEqual([
            ['selection:select', 'Parent/Renamed', ['Parent/Renamed']],
            ['selection:changed', ['Parent/Renamed']],
        ]);
    });

    it('delivers the renamed selection before writes requested by focus and delta listeners', () => {
        const { selection, component, child, paths, ServiceEvents } = createSelection();
        const events: [string, string[]][] = [];
        component.onFocusInEditor.mockImplementationOnce(() => {
            selection.select('Other');
            paths.set(child.uuid, 'Parent/Renamed');
        });
        ServiceEvents.once('selection:select', () => selection.select('Parent'));
        ServiceEvents.on('selection:select', (path: string, selected: string[]) => events.push([path, selected]));
        ServiceEvents.on('selection:changed', (selected: string[]) => events.push(['changed', selected]));

        selection.select('Parent/Child');

        expect(events).toEqual([
            ['Parent/Renamed', ['Parent/Renamed']],
            ['changed', ['Parent/Renamed']],
            ['Other', ['Other', 'Parent/Renamed']],
            ['changed', ['Other', 'Parent/Renamed']],
            ['Parent', ['Parent', 'Other', 'Parent/Renamed']],
            ['changed', ['Parent', 'Other', 'Parent/Renamed']],
        ]);
    });

    it('delivers later standalone snapshots and reports both delta and snapshot errors', () => {
        const { selection, ServiceEvents } = createSelection();
        const delta = new Error('delta');
        const snapshot = new Error('snapshot');
        const delivered: string[][] = [];
        ServiceEvents.once('selection:select', () => {
            selection.select('Other');
            throw delta;
        });
        ServiceEvents.once('selection:changed', () => { throw snapshot; });
        ServiceEvents.on('selection:changed', (paths: string[]) => delivered.push(paths));

        let failure: unknown;
        try {
            selection.select('Parent');
        } catch (error) {
            failure = error;
        }
        expect(delivered).toEqual([['Other', 'Parent']]);
        expect(failure).toBeInstanceOf(AggregateError);
        expect((failure as AggregateError).errors).toEqual([delta, snapshot]);
    });

    it('does not drop a replacement requested by a failing snapshot listener', () => {
        const { selection, ServiceEvents } = createSelection();
        const error = new Error('snapshot');
        const delivered: string[][] = [];
        ServiceEvents.once('selection:changed', () => {
            selection.replace(['Other']);
            throw error;
        });
        ServiceEvents.on('selection:changed', (paths: string[]) => delivered.push(paths));

        expect(() => selection.select('Parent')).toThrow(error);
        expect(delivered).toEqual([['Other']]);
    });

    it('isolates later deltas and the committed snapshot from mutable replacement payloads', () => {
        const { selection, ServiceEvents } = createSelection();
        selection.select('Parent/Child');
        const delivered: string[][] = [];
        ServiceEvents.once('selection:unselect', (_path: string, paths: string[]) => paths.reverse());
        ServiceEvents.on('selection:select', (_path: string, paths: string[]) => {
            delivered.push(paths.slice());
            paths.reverse();
        });
        ServiceEvents.on('selection:changed', (paths: string[]) => delivered.push(paths));

        selection.replace(['Parent', 'Other']);

        expect(delivered).toEqual([['Other', 'Parent'], ['Other', 'Parent'], ['Other', 'Parent']]);
    });

    it('finishes each replacement before delivering reentrant writes in order', () => {
        const { selection, ServiceEvents, component } = createSelection();
        selection.select('Parent/Child');
        const snapshots: string[][] = [];
        component.onLostFocusInEditor.mockImplementationOnce(() => {
            const input = ['Parent'];
            selection.replace(input);
            input.push('Other');
            snapshots.push(selection.query());
        });
        ServiceEvents.once('selection:unselect', () => selection.select('Other'));
        ServiceEvents.on('selection:changed', () => snapshots.push(selection.query()));

        selection.replace(['Other']);
        expect(snapshots).toEqual([['Other'], ['Other'], ['Parent'], ['Other', 'Parent']]);
        expect(selection.query()).toEqual(['Other', 'Parent']);
    });

    it('finishes clearing the old selection before selecting a node from an unselect listener', () => {
        const { selection, ServiceEvents } = createSelection();
        selection.select('Parent');
        selection.select('Other');
        const snapshots: string[][] = [];
        ServiceEvents.on('selection:changed', (paths: string[]) => snapshots.push(paths));
        ServiceEvents.once('selection:unselect', () => {
            selection.select('Parent/Child');
            expect(selection.query()).toEqual(['Parent']);
        });

        selection.clear();

        expect(snapshots).toEqual([[], ['Parent/Child']]);
        expect(selection.query()).toEqual(['Parent/Child']);
    });

    it('drains lost-focus and unselect writes in order across a silent reset', () => {
        const { selection, ServiceEvents, component } = createSelection();
        selection.select('Parent');
        selection.select('Parent/Child');
        const snapshots: string[][] = [];
        component.onLostFocusInEditor.mockImplementationOnce(() => selection.select('Other'));
        ServiceEvents.once('selection:unselect', () => {
            selection.reset();
            selection.select('Parent/Child');
            expect(selection.query()).toEqual(['Parent']);
        });
        ServiceEvents.on('selection:changed', (paths: string[]) => snapshots.push(paths));

        selection.unselect('Parent/Child');

        expect(snapshots).toEqual([['Parent'], ['Other', 'Parent'], ['Parent/Child']]);
        expect(selection.query()).toEqual(['Parent/Child']);
    });

    it('finishes replacement notifications and queued writes before rethrowing a listener failure', () => {
        const { selection, ServiceEvents } = createSelection();
        selection.select('Parent');
        const failure = new Error('listener failed');
        const seen: string[][] = [];
        ServiceEvents.once('selection:unselect', () => {
            selection.replace(['Other']);
            throw failure;
        });
        ServiceEvents.on('selection:select', () => seen.push(selection.query()));
        ServiceEvents.on('selection:changed', () => seen.push(selection.query()));

        expect(() => selection.replace(['Parent/Child'])).toThrow(failure);
        expect(seen).toEqual([['Parent/Child'], ['Parent/Child'], ['Other'], ['Other']]);
        expect(selection.query()).toEqual(['Other']);
    });

    it('reports failures from distinct notifications after draining accepted writes', () => {
        const { selection, ServiceEvents } = createSelection();
        selection.select('Parent');
        const first = new Error('removed');
        const second = new Error('added');
        ServiceEvents.once('selection:unselect', () => {
            selection.replace(['Other']);
            throw first;
        });
        ServiceEvents.once('selection:select', () => { throw second; });

        let failure: unknown;
        try {
            selection.replace(['Parent/Child']);
        } catch (error) {
            failure = error;
        }
        expect(failure).toBeInstanceOf(AggregateError);
        expect((failure as AggregateError).errors).toEqual([first, second]);
        expect(selection.query()).toEqual(['Other']);
    });

    it('signals a primary change without refocusing and publishes an empty snapshot before clearing', () => {
        const { selection, ServiceEvents, broadcast, component } = createSelection();
        selection.replace(['Parent/Child', 'Other']);
        const snapshots: string[][] = [];
        ServiceEvents.on('selection:unselect', () => snapshots.push(selection.query()));
        broadcast.mockClear();

        selection.replace(['Other', 'Parent/Child']);
        expect(selection.query()).toEqual(['Parent/Child', 'Other']);
        expect(component.onFocusInEditor).toHaveBeenCalledTimes(1);
        expect(component.onLostFocusInEditor).not.toHaveBeenCalled();
        selection.replace([]);
        selection.replace([]);
        expect(snapshots).toEqual([[], []]);
        expect(broadcast.mock.calls).toEqual([
            ['selection:changed', ['Parent/Child', 'Other']], ['selection:clear'], ['selection:changed', []],
        ]);
    });

    it('replaces large overlapping selections in linear index lookups while preserving order', () => {
        const { selection, nodes, paths } = createSelection();
        const count = 200;
        const byPath = new Map<string, string>();
        const initial: string[] = [];
        const replacement: string[] = [];

        for (let i = 0; i < count; i++) {
            const uuid = `bulk-${i}`;
            const path = `Bulk/Node_${i}`;
            nodes.set(uuid, { uuid, components: [], _components: [] });
            paths.set(uuid, path);
            byPath.set(path, uuid);
            if (i < 150) initial.push(path);
            if (i >= 50) replacement.push(path);
        }

        const getNodePath = jest.fn((node: { uuid: string }) => paths.get(node.uuid) ?? '');
        const getNodeUuidByPath = jest.fn((path: string) => byPath.get(path) ?? '');
        (globalThis as any).EditorExtends.Node.getNodePath = getNodePath;
        (globalThis as any).EditorExtends.Node.getNodeUuidByPath = getNodeUuidByPath;

        selection.replace([...initial, 'UnresolvedA']);
        getNodePath.mockClear();
        getNodeUuidByPath.mockClear();

        // Include duplicates and a retained unresolved path to exercise both UUID and path indices.
        selection.replace([...replacement, 'UnresolvedA', replacement[0], 'UnresolvedB']);

        expect(selection.query()).toEqual(['UnresolvedB', 'UnresolvedA', ...replacement.slice().reverse()]);
        expect(getNodePath.mock.calls.length).toBeLessThan(count * 5);
        expect(getNodeUuidByPath).toHaveBeenCalledTimes(replacement.length + 3);
    });

    it('clears multiple selections in order using current event addresses', () => {
        const { selection, ServiceEvents, child, other, paths, broadcast, component } = createSelection();
        selection.select('Other');
        selection.select('Parent/Child');
        broadcast.mockClear();
        const unselected = jest.fn();
        ServiceEvents.on('selection:unselect', unselected);
        paths.set(child.uuid, 'Renamed/Child');
        paths.set(other.uuid, 'RenamedOther');

        selection.clear();

        expect(unselected.mock.calls).toEqual([
            ['Renamed/Child', ['RenamedOther']],
            ['RenamedOther', []],
        ]);
        expect(broadcast.mock.calls).toEqual([['selection:clear'], ['selection:changed', []]]);
        expect(component.onLostFocusInEditor).toHaveBeenCalledTimes(1);
        expect(selection.query()).toEqual([]);
    });

    it('selects a new node at the old address independently of the moved selected node', () => {
        const { selection, child, paths, nodes } = createSelection();
        selection.select('Parent/Child');
        paths.set(child.uuid, 'Renamed/Child');
        const replacement = { uuid: 'replacement-uuid', components: [], _components: [] };
        nodes.set(replacement.uuid, replacement);
        paths.set(replacement.uuid, 'Parent/Child');

        selection.select('Parent/Child');
        expect(selection.query()).toEqual(['Parent/Child', 'Renamed/Child']);
        selection.unselect('Parent/Child');
        expect(selection.query()).toEqual(['Renamed/Child']);
    });

    it('retains unresolved and temporarily missing entries without rebinding their UUIDs by path', () => {
        const { selection, child, paths, nodes, component } = createSelection();
        selection.select('Unresolved');
        selection.select('Parent/Child');
        nodes.delete(child.uuid);
        paths.delete(child.uuid);
        const replacement = { uuid: 'replacement-uuid', components: [], _components: [] };
        nodes.set(replacement.uuid, replacement);
        paths.set(replacement.uuid, 'Parent/Child');
        expect(selection.query()).toEqual(['Parent/Child', 'Unresolved']);

        paths.set(replacement.uuid, 'ReplacementMoved');
        expect(selection.query()).toEqual(['Parent/Child', 'Unresolved']);
        nodes.set(child.uuid, child);
        paths.set(child.uuid, 'Restored/Child');
        expect(selection.query()).toEqual(['Restored/Child', 'Unresolved']);
        selection.unselect('Restored/Child');
        selection.unselect('Unresolved');
        expect(selection.query()).toEqual([]);
        expect(component.onLostFocusInEditor).toHaveBeenCalledTimes(1);
    });

    it.each(['Node/Child', 'should_hide_in_hierarchy/Node/Child', '/virtual-scene/should_hide_in_hierarchy/Node/Child'])(
        'accepts prefab alias %s after returning the canonical path',
        alias => {
            const { selection, parent, child, paths, broadcast, component } = createSelection();
            const canonicalPath = 'virtual-scene/should_hide_in_hierarchy/Node/Child';
            paths.set(parent.uuid, 'virtual-scene/should_hide_in_hierarchy/Node');
            paths.set(child.uuid, canonicalPath);
            mockService.Editor.getCurrentEditorType.mockReturnValue('prefab');
            mockService.Editor.getRootNode.mockReturnValue({
                ...parent, name: 'Node', children: [{ ...child, name: 'Child', children: [] }],
            });
            mockCc.director.getScene.mockReturnValue({ name: 'virtual-scene' });

            selection.select(alias);
            expect(selection.isSelect(alias)).toBe(true);
            selection.select(alias);
            selection.replace([alias, canonicalPath]);
            expect(selection.query()).toEqual([canonicalPath]);
            selection.unselect(alias);

            expect(selection.query()).toEqual([]);
            expect(broadcast.mock.calls).toEqual([
                ['selection:select', canonicalPath, [canonicalPath]],
                ['selection:changed', [canonicalPath]],
                ['selection:unselect', canonicalPath, []],
                ['selection:changed', []],
            ]);
            expect(component.onFocusInEditor).toHaveBeenCalledTimes(1);
            expect(component.onLostFocusInEditor).toHaveBeenCalledTimes(1);
        },
    );
});

export {};
