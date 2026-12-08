import { derivedUnpackedFileId, foldUnpackedChainLeft } from '../../tscene/unpacked-id';

class FakeCompPrefabInfo {
    fileId = '';
}
class FakePrefabInfo {
    root: any = null;
    asset: any = null;
    fileId = '';
    instance: any = undefined;
    targetOverrides?: any[];
    nestedPrefabInstanceRoots?: any[];
}
class FakePrefabInstance {
    fileId = '';
    prefabRootNode: any = undefined;
    mountedChildren: any[] = [];
    mountedComponents: any[] = [];
    propertyOverrides: any[] = [];
    removedComponents: any[] = [];
}
class FakeTargetInfo {
    localID: string[] = [];
}
class FakeTargetOverrideInfo {
    source: any = null;
    sourceInfo: FakeTargetInfo | null = null;
    propertyPath: string[] = [];
    target: any = null;
    targetInfo: FakeTargetInfo | null = null;
}
class FakeComponent {
    uuid: string;
    node: FakeNode;
    __prefab: FakeCompPrefabInfo | null = null;
    constructor(uuid: string, node: FakeNode, fileId?: string) {
        this.uuid = uuid;
        this.node = node;
        if (fileId !== undefined) {
            this.__prefab = new FakeCompPrefabInfo();
            this.__prefab.fileId = fileId;
        }
    }
}
class FakeNode {
    uuid: string;
    name: string;
    parent: FakeNode | null = null;
    children: FakeNode[] = [];
    components: FakeComponent[] = [];
    objFlags = 0;
    _prefab: FakePrefabInfo | null = null;
    constructor(uuid: string, name: string) {
        this.uuid = uuid;
        this.name = name;
    }
    addChild(child: FakeNode) {
        child.parent = this;
        this.children.push(child);
    }
    addComp(uuid: string, fileId?: string): FakeComponent {
        const comp = new FakeComponent(uuid, this, fileId);
        this.components.push(comp);
        return comp;
    }
}

let uuidSeq = 1;
const nodeRegistry = new Map<string, FakeNode>();
let currentEditorType: 'scene' | 'prefab' = 'prefab';
let currentRootNode: FakeNode | null = null;

(global as any).cc = {
    Object: { Flags: { HideInHierarchy: 1 } },
    isValid: () => true,
};
(global as any).EditorExtends = {
    Node: {
        getNode: (uuid: string) => nodeRegistry.get(uuid) ?? null,
    },
    Component: {
        getComponent: () => null,
    },
    UuidUtils: {
        generate: () => `gen-uuid-${uuidSeq++}`,
    },
    PrefabUtils: {},
};

jest.mock('cc', () => ({
    Asset: class Asset {},
    assetManager: {},
    CCClass: {},
    CCObject: { Flags: { HideInHierarchy: 1 } },
    Component: FakeComponent,
    editorExtrasTag: '__editorExtras__',
    instantiate: jest.fn(),
    js: { getClassByName: () => null, isChildClassOf: () => false },
    Node: FakeNode,
    Prefab: {
        _utils: {
            PrefabInfo: FakePrefabInfo,
            PropertyOverrideInfo: class PropertyOverrideInfo {},
            PrefabInstance: FakePrefabInstance,
            CompPrefabInfo: FakeCompPrefabInfo,
            TargetInfo: FakeTargetInfo,
            TargetOverrideInfo: FakeTargetOverrideInfo,
        },
    },
    Scene: class Scene {},
    Terrain: class Terrain {},
    ValueType: class ValueType {},
    Widget: class Widget {},
    isValid: () => true,
}));

jest.mock('../scene-process/service/core', () => ({
    Service: {
        Editor: {
            getCurrentEditorType: () => currentEditorType,
            getRootNode: () => currentRootNode,
        },
    },
}));

jest.mock('../scene-process/service/prefab/component', () => ({
    componentOperation: { clearCompCache: jest.fn() },
}));
jest.mock('../scene-process/service/node/node-utils', () => ({
    isEditorNode: () => false,
    isPartOfNode: () => false,
}));
jest.mock('../scene-process/rpc', () => ({ Rpc: { getInstance: () => ({}) } }));
jest.mock('../scene-process/service/utils/timer-util', () => ({
    TimerUtil: class TimerUtil {},
}));
jest.mock('../scene-process/service/scene/utils', () => ({ sceneUtils: {} }));

const mockGetTarget = jest.fn();

jest.mock('../scene-process/service/prefab/utils', () => {
    const findOutmost = (node: FakeNode | null, out: FakeNode[]) => {
        if (!node) return;
        if (node._prefab?.instance) {
            out.push(node);
            for (const mc of node._prefab.instance.mountedChildren ?? []) {
                for (const c of mc.nodes ?? []) findOutmost(c, out);
            }
        } else {
            for (const c of node.children) findOutmost(c, out);
        }
    };
    return {
        prefabUtils: {
            walkNode: (...args: any[]) => {
                // Exercise the real editor-extends/utils/prefab.ts implementation (including B2 !isNestedPrefab guard).
                const real = require('../../engine/editor-extends/utils/prefab');
                return real.walkNode(...args);
            },
            addPrefabInfo: (...args: any[]) => {
                const real = require('../../engine/editor-extends/utils/prefab');
                return real.addPrefabInfo(...args);
            },
            getMountedRoot: () => undefined,
            removeMountedRootInfo: () => undefined,
            removePrefabInfo: (n: FakeNode) => {
                n._prefab = null;
                for (const c of n.components) c.__prefab = null;
            },
            fireChangeMsg: jest.fn(),
            fireBeforeChangeMsg: jest.fn(),
            findOutmostPrefabInstanceNodes: findOutmost,
            generateUUID: () => `gen-uuid-${uuidSeq++}`,
            getTarget: (...args: any[]) => mockGetTarget(...args),
        },
    };
});

import { nodeOperation } from '../scene-process/service/prefab/node';

describe('P1.2 Producer: deterministic Unpack in Prefab Mode (routing, 3-way partition, removeNested, targetOverrides, fallbacks)', () => {
    beforeEach(() => {
        nodeRegistry.clear();
        mockGetTarget.mockReset();
        uuidSeq = 1;
        currentEditorType = 'prefab';
        currentRootNode = null;
    });

    function register(...nodes: FakeNode[]) {
        for (const n of nodes) nodeRegistry.set(n.uuid, n);
    }

    it('B1/B2/H2: routes unWrapPrefabInstance in Prefab Mode, preserves kept nested InstC root/comp IDs & outer mounts, re-hashes InstC instance.fileId & B-mounted children on InstC', () => {
        const assetA = { _uuid: 'asset-a' };
        const assetB = { _uuid: 'asset-b' };
        const assetC = { _uuid: 'asset-c' };

        const rootA = new FakeNode('u-rootA', 'PrefabA');
        rootA._prefab = Object.assign(new FakePrefabInfo(), { root: rootA, asset: assetA, fileId: 'f_a_root' });
        currentRootNode = rootA;

        const instB = new FakeNode('u-instB', 'InstB');
        const instBData = Object.assign(new FakePrefabInstance(), { fileId: 'f_inst_b', prefabRootNode: rootA });
        instB._prefab = Object.assign(new FakePrefabInfo(), { root: instB, asset: assetB, fileId: 'f_b_root', instance: instBData });
        const compBRoot = instB.addComp('u-compBRoot', 'f_b_root_comp');
        const compOuterMounted = instB.addComp('u-compOuter', 'f_a_mounted_comp');
        instBData.mountedComponents.push({ components: [compOuterMounted] });
        rootA.addChild(instB);

        // Plain child inside InstB
        const leafB = new FakeNode('u-leafB', 'LeafB');
        leafB._prefab = Object.assign(new FakePrefabInfo(), { root: instB, asset: assetB, fileId: 'f_b_leaf' });
        const compLeafB = leafB.addComp('u-compLeafB', 'f_b_leaf_comp');
        instB.addChild(leafB);

        // Outer-mounted child authored in PrefabA on InstB (must keep original fileId verbatim!)
        const outerChild = new FakeNode('u-outerChild', 'OuterChild');
        outerChild._prefab = Object.assign(new FakePrefabInfo(), { root: rootA, asset: assetA, fileId: 'f_a_outer_child' });
        const compOuterChild = outerChild.addComp('u-compOuterChild', 'f_a_outer_child_comp');
        instBData.mountedChildren.push({ nodes: [outerChild] });
        instB.addChild(outerChild);

        // Kept nested InstC inside InstB (removeNested = false)
        const instC = new FakeNode('u-instC', 'InstC');
        const instCData = Object.assign(new FakePrefabInstance(), { fileId: 'f_inst_c', prefabRootNode: instB });
        instC._prefab = Object.assign(new FakePrefabInfo(), { root: instC, asset: assetC, fileId: 'f_c_root_src', instance: instCData });
        const compCRoot = instC.addComp('u-compCRoot', 'f_c_root_comp_src');
        instB.addChild(instC);

        // Object that PrefabB had mounted onto InstC (H2 partition #3)
        const bMountedOnC = new FakeNode('u-bMountedOnC', 'BMountedOnC');
        bMountedOnC._prefab = Object.assign(new FakePrefabInfo(), { root: instB, asset: assetB, fileId: 'f_b_on_c' });
        const compBMountedOnC = bMountedOnC.addComp('u-compBOnC', 'f_b_on_c_comp');
        instCData.mountedChildren.push({ nodes: [bMountedOnC] });
        instC.addChild(bMountedOnC);

        register(rootA, instB, leafB, outerChild, instC, bMountedOnC);

        // Call unWrapPrefabInstance (NOT unWrapPrefabInstanceInPrefabMode) to verify B1 routing!
        const ok = nodeOperation.unWrapPrefabInstance(instB.uuid, false);
        expect(ok).toBe(true);

        // Partition #1: InstB owned nodes/comps get deterministic H(f_inst_b, old)
        expect(instB._prefab?.instance).toBeUndefined();
        expect(instB._prefab?.root).toBe(rootA);
        expect(instB._prefab?.fileId).toBe(derivedUnpackedFileId('f_inst_b', 'f_b_root'));
        expect(compBRoot.__prefab?.fileId).toBe(derivedUnpackedFileId('f_inst_b', 'f_b_root_comp'));
        expect(leafB._prefab?.fileId).toBe(derivedUnpackedFileId('f_inst_b', 'f_b_leaf'));
        expect(compLeafB.__prefab?.fileId).toBe(derivedUnpackedFileId('f_inst_b', 'f_b_leaf_comp'));

        // Partition #2: outer-mounted objects & kept nested InstC root/comp preserve original fileIds!
        expect(compOuterMounted.__prefab?.fileId).toBe('f_a_mounted_comp');
        expect(outerChild._prefab?.fileId).toBe('f_a_outer_child');
        expect(compOuterChild.__prefab?.fileId).toBe('f_a_outer_child_comp');
        expect(instC._prefab?.fileId).toBe('f_c_root_src'); // B2!
        expect(compCRoot.__prefab?.fileId).toBe('f_c_root_comp_src'); // B2!
        expect(instC._prefab?.instance?.fileId).toBe(derivedUnpackedFileId('f_inst_b', 'f_inst_c'));
        expect(instC._prefab?.instance?.prefabRootNode).toBe(rootA);

        // Partition #3: objects PrefabB mounted onto kept InstC are re-rooted to rootA & deterministically hashed!
        expect(bMountedOnC._prefab?.root).toBe(rootA);
        expect(bMountedOnC._prefab?.asset).toBe(assetA);
        expect(bMountedOnC._prefab?.fileId).toBe(derivedUnpackedFileId('f_inst_b', 'f_b_on_c'));
        expect(compBMountedOnC.__prefab?.fileId).toBe(derivedUnpackedFileId('f_inst_b', 'f_b_on_c_comp'));
    });

    it('B1/H2: 3-level recursive removeNested=true folds left-to-right deterministically and preserves Scene-mode stripping', () => {
        const assetA = { _uuid: 'asset-a' };
        const assetB = { _uuid: 'asset-b' };
        const assetC = { _uuid: 'asset-c' };
        const assetD = { _uuid: 'asset-d' };

        const rootA = new FakeNode('u-rootA', 'PrefabA');
        rootA._prefab = Object.assign(new FakePrefabInfo(), { root: rootA, asset: assetA, fileId: 'f_a_root' });
        currentRootNode = rootA;

        const instB = new FakeNode('u-instB', 'InstB');
        instB._prefab = Object.assign(new FakePrefabInfo(), {
            root: instB,
            asset: assetB,
            fileId: 'f_b_root',
            instance: Object.assign(new FakePrefabInstance(), { fileId: 'f_inst_b', prefabRootNode: rootA }),
        });
        rootA.addChild(instB);

        const instC = new FakeNode('u-instC', 'InstC');
        instC._prefab = Object.assign(new FakePrefabInfo(), {
            root: instC,
            asset: assetC,
            fileId: 'f_c_root',
            instance: Object.assign(new FakePrefabInstance(), { fileId: 'f_inst_c', prefabRootNode: instB }),
        });
        instB.addChild(instC);

        const instD = new FakeNode('u-instD', 'InstD');
        instD._prefab = Object.assign(new FakePrefabInfo(), {
            root: instD,
            asset: assetD,
            fileId: 'f_d_root',
            instance: Object.assign(new FakePrefabInstance(), { fileId: 'f_inst_d', prefabRootNode: instC }),
        });
        instC.addChild(instD);

        const deepLeaf = new FakeNode('u-deepLeaf', 'DeepLeaf');
        deepLeaf._prefab = Object.assign(new FakePrefabInfo(), { root: instD, asset: assetD, fileId: 'f_d_leaf' });
        instD.addChild(deepLeaf);

        register(rootA, instB, instC, instD, deepLeaf);

        expect(nodeOperation.unWrapPrefabInstance(instB.uuid, true)).toBe(true);
        expect(instC._prefab?.instance).toBeUndefined();
        expect(instD._prefab?.instance).toBeUndefined();
        expect(deepLeaf._prefab?.root).toBe(rootA);
        expect(deepLeaf._prefab?.fileId).toBe(foldUnpackedChainLeft(['f_inst_b', 'f_inst_c', 'f_inst_d', 'f_d_leaf']));

        // Scene mode still strips _prefab completely (no regression)
        currentEditorType = 'scene';
        const sceneInst = new FakeNode('u-sceneInst', 'SceneInst');
        sceneInst._prefab = Object.assign(new FakePrefabInfo(), {
            root: sceneInst,
            asset: assetB,
            fileId: 'f_s_b',
            instance: Object.assign(new FakePrefabInstance(), { fileId: 'f_s_inst' }),
        });
        register(sceneInst);
        expect(nodeOperation.unWrapPrefabInstance(sceneInst.uuid, true)).toBe(true);
        expect(sceneInst._prefab).toBeNull();
    });

    it('H3/H6: rewrites rootPrefabInfo.targetOverrides cleanly and falls back on collision or missing-asset empty fileId', () => {
        const assetA = { _uuid: 'asset-a' };
        const assetB = { _uuid: 'asset-b' };
        const assetC = { _uuid: 'asset-c' };

        const rootA = new FakeNode('u-rootA', 'PrefabA');
        rootA._prefab = Object.assign(new FakePrefabInfo(), { root: rootA, asset: assetA, fileId: 'f_a_root' });
        currentRootNode = rootA;

        // Pre-occupy the derived ID of LeafB on a sibling node in PrefabA to test H6 collision fallback!
        const occupiedSibling = new FakeNode('u-occ', 'Occupied');
        occupiedSibling._prefab = Object.assign(new FakePrefabInfo(), {
            root: rootA,
            asset: assetA,
            fileId: derivedUnpackedFileId('f_inst_b', 'f_b_leaf'),
        });
        rootA.addChild(occupiedSibling);

        const instB = new FakeNode('u-instB', 'InstB');
        instB._prefab = Object.assign(new FakePrefabInfo(), {
            root: instB,
            asset: assetB,
            fileId: 'f_b_root',
            instance: Object.assign(new FakePrefabInstance(), { fileId: 'f_inst_b', prefabRootNode: rootA }),
        });
        rootA.addChild(instB);

        const leafB = new FakeNode('u-leafB', 'LeafB');
        leafB._prefab = Object.assign(new FakePrefabInfo(), { root: instB, asset: assetB, fileId: 'f_b_leaf' });
        const compB = leafB.addComp('u-compB', 'f_b_comp');
        instB.addChild(leafB);

        const instC = new FakeNode('u-instC', 'InstC');
        instC._prefab = Object.assign(new FakePrefabInfo(), {
            root: instC,
            asset: assetC,
            fileId: 'f_c_root',
            instance: Object.assign(new FakePrefabInstance(), { fileId: 'f_inst_c', prefabRootNode: instB }),
        });
        instB.addChild(instC);
        const leafC = new FakeNode('u-leafC', 'LeafC');
        leafC._prefab = Object.assign(new FakePrefabInfo(), { root: instC, asset: assetC, fileId: 'f_c_leaf' });
        instC.addChild(leafC);

        const plainSourceComp = rootA.addComp('u-plainComp', 'f_a_comp');

        // 1) Plain source -> unpacked leafB (should be spliced out!)
        const toPlainToUnpacked = Object.assign(new FakeTargetOverrideInfo(), {
            source: plainSourceComp,
            sourceInfo: null,
            propertyPath: ['targetNode'],
            target: instB,
            targetInfo: Object.assign(new FakeTargetInfo(), { localID: ['f_b_leaf'] }),
        });
        // 2) Unpacked compB -> kept nested leafC (source becomes direct compB, target becomes instC with ['f_c_leaf']!)
        const toUnpackedToKeptC = Object.assign(new FakeTargetOverrideInfo(), {
            source: instB,
            sourceInfo: Object.assign(new FakeTargetInfo(), { localID: ['f_b_comp'] }),
            propertyPath: ['nestedRef'],
            target: instB,
            targetInfo: Object.assign(new FakeTargetInfo(), { localID: ['f_inst_c', 'f_c_leaf'] }),
        });
        // 3) H1: source inside kept InstC -> unpacked plain leafB (must promote to InstC.propertyOverrides and splice out!)
        const compC = leafC.addComp('u-compC', 'f_c_comp');
        const toKeptCToUnpackedPlain = Object.assign(new FakeTargetOverrideInfo(), {
            source: instB,
            sourceInfo: Object.assign(new FakeTargetInfo(), { localID: ['f_inst_c', 'f_c_comp'] }),
            propertyPath: ['plainRef'],
            target: instB,
            targetInfo: Object.assign(new FakeTargetInfo(), { localID: ['f_b_leaf'] }),
        });
        // 4) M2: plain source -> kept nested InstC root node itself (serialized directly -> spliced out!)
        const toPlainToKeptCRoot = Object.assign(new FakeTargetOverrideInfo(), {
            source: plainSourceComp,
            sourceInfo: null,
            propertyPath: ['instCRootRef'],
            target: instB,
            targetInfo: Object.assign(new FakeTargetInfo(), { localID: ['f_inst_c'] }),
        });
        rootA._prefab.targetOverrides = [toPlainToUnpacked, toUnpackedToKeptC, toKeptCToUnpackedPlain, toPlainToKeptCRoot];

        mockGetTarget.mockImplementation((localID: string[], targetInst: FakeNode) => {
            if (targetInst === instB && localID.join('/') === 'f_b_leaf') return leafB;
            if (targetInst === instB && localID.join('/') === 'f_b_comp') return compB;
            if (targetInst === instB && localID.join('/') === 'f_inst_c/f_c_leaf') return leafC;
            if (targetInst === instB && localID.join('/') === 'f_inst_c/f_c_comp') return compC;
            if (targetInst === instB && localID.join('/') === 'f_inst_c') return instC;
            return null;
        });

        register(rootA, occupiedSibling, instB, leafB, instC, leafC);

        expect(nodeOperation.unWrapPrefabInstance(instB.uuid, false)).toBe(true);

        // H6 collision fallback: leafB must NOT collide with occupiedSibling!
        expect(leafB._prefab?.fileId).not.toBe(occupiedSibling._prefab?.fileId);
        expect(leafB._prefab?.fileId).toBe('u-leafB');

        // H3 / H1 / M2 targetOverrides rewrite:
        expect(rootA._prefab.targetOverrides).toHaveLength(1);
        const remaining = rootA._prefab.targetOverrides![0];
        expect(remaining.source).toBe(compB);
        expect(remaining.sourceInfo).toBeNull();
        expect(remaining.target).toBe(instC);
        expect(remaining.targetInfo?.localID).toEqual(['f_c_leaf']);
        // H1 promoted PropertyOverrideInfo on kept InstC:
        expect(instC._prefab?.instance?.propertyOverrides).toHaveLength(1);
        const promoted = instC._prefab!.instance!.propertyOverrides[0];
        expect(promoted.targetInfo.localID).toEqual(['f_c_comp']);
        expect(promoted.propertyPath).toEqual(['plainRef']);
        expect(promoted.value).toBe(leafB);

        // H6 missing-asset empty instance.fileId fallback
        const missingAssetInst = new FakeNode('u-missing', 'MissingAsset');
        missingAssetInst._prefab = Object.assign(new FakePrefabInfo(), {
            root: missingAssetInst,
            asset: null,
            fileId: 'f_missing_root',
            instance: undefined,
        });
        rootA.addChild(missingAssetInst);
        register(missingAssetInst);
        expect(nodeOperation.unWrapPrefabInstance(missingAssetInst.uuid, false)).toBe(true);
        expect(missingAssetInst._prefab?.root).toBe(rootA);
        expect(missingAssetInst._prefab?.fileId).toBe('u-missing');
    });
});
