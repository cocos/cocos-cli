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
class FakePropertyOverrideInfo {
    targetInfo: any = null;
    propertyPath: string[] = [];
    value: any = undefined;
}
class FakeMountedChildrenInfo {
    targetInfo: any = null;
    nodes: any[] = [];
}
class FakeMountedComponentsInfo {
    targetInfo: any = null;
    components: any[] = [];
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

const fakeCcModule = {
    Asset: class Asset {},
    assetManager: {},
    CCClass: {},
    CCObject: { Flags: { HideInHierarchy: 1 } },
    Object: { Flags: { HideInHierarchy: 1 } },
    Component: FakeComponent,
    editorExtrasTag: '__editorExtras__',
    instantiate: jest.fn(),
    js: { getClassByName: () => null, isChildClassOf: () => false },
    Node: FakeNode,
    Prefab: {
        _utils: {
            PrefabInfo: FakePrefabInfo,
            PropertyOverrideInfo: FakePropertyOverrideInfo,
            MountedChildrenInfo: FakeMountedChildrenInfo,
            MountedComponentsInfo: FakeMountedComponentsInfo,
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
};

const prevGlobalCc = (global as any).cc;
const prevGlobalEditorExtends = (global as any).EditorExtends;

(global as any).cc = fakeCcModule;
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

jest.mock('cc', () => fakeCcModule);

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
            setMountedRoot: jest.fn(),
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
    afterAll(() => {
        (global as any).cc = prevGlobalCc;
        (global as any).EditorExtends = prevGlobalEditorExtends;
    });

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

        // Partition #3: objects PrefabB mounted onto kept InstC are re-rooted to rootA & hashed along full TargetMap scope [f_inst_b, f_inst_c, oldId]!
        expect(bMountedOnC._prefab?.root).toBe(rootA);
        expect(bMountedOnC._prefab?.asset).toBe(assetA);
        expect(bMountedOnC._prefab?.fileId).toBe(foldUnpackedChainLeft(['f_inst_b', 'f_inst_c', 'f_b_on_c']));
        expect(compBMountedOnC.__prefab?.fileId).toBe(foldUnpackedChainLeft(['f_inst_b', 'f_inst_c', 'f_b_on_c_comp']));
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

    it('Adversarial #4/#6/#7a/#8b: sinks outer overrides on removeNested=false, handles Scene-mode dual unpack + targetOverrides, aligns removeNested=true cross-layer mount hash, and preserves plain child with missing asset', () => {
        const assetA = { _uuid: 'asset-a' };
        const assetB = { _uuid: 'asset-b' };
        const assetC = { _uuid: 'asset-c' };
        const assetD = { _uuid: 'asset-d' };

        // --- Part A: Prefab mode removeNested=false outer override sinking + mounted InstD + missing-asset plain child ---
        const rootA = new FakeNode('u-rootA', 'PrefabA');
        rootA._prefab = Object.assign(new FakePrefabInfo(), { root: rootA, asset: assetA, fileId: 'f_a_root' });
        currentRootNode = rootA;

        const instB = new FakeNode('u-instB', 'InstB');
        const instBData = Object.assign(new FakePrefabInstance(), { fileId: 'f_inst_b', prefabRootNode: rootA });
        instB._prefab = Object.assign(new FakePrefabInfo(), { root: instB, asset: assetB, fileId: 'f_b_root', instance: instBData });
        rootA.addChild(instB);

        // Bug #8b: plain child of InstB that lost its asset (asset: null, instance: undefined) must NOT be dropped!
        const lostAssetChild = new FakeNode('u-lost', 'LostAssetChild');
        lostAssetChild._prefab = Object.assign(new FakePrefabInfo(), { root: instB, asset: null, fileId: 'f_b_lost' });
        instB.addChild(lostAssetChild);

        const instC = new FakeNode('u-instC', 'InstC');
        const instCData = Object.assign(new FakePrefabInstance(), { fileId: 'f_inst_c', prefabRootNode: instB });
        instC._prefab = Object.assign(new FakePrefabInfo(), { root: instC, asset: assetC, fileId: 'f_c_root', instance: instCData });
        instB.addChild(instC);

        // InstD mounted by PrefabB onto InstC
        const instD = new FakeNode('u-instD', 'InstD');
        const instDData = Object.assign(new FakePrefabInstance(), { fileId: 'f_inst_d', prefabRootNode: instB });
        instD._prefab = Object.assign(new FakePrefabInfo(), { root: instD, asset: assetD, fileId: 'f_d_root', instance: instDData });
        instC.addChild(instD);
        instCData.mountedChildren.push({ targetInfo: { localID: ['f_c_root'] }, nodes: [instD] });
        const leafD = new FakeNode('u-leafD', 'LeafD');
        leafD._prefab = Object.assign(new FakePrefabInfo(), { root: instD, asset: assetD, fileId: 'f_d_leaf' });
        instD.addChild(leafD);

        // Outer overrides in PrefabA targeting InstC & InstD (stored on InstB.instance!)
        const bMountedPlainOnC = new FakeNode('u-bMP', 'MountedPlainOnC');
        bMountedPlainOnC._prefab = Object.assign(new FakePrefabInfo(), { root: instB, asset: assetB, fileId: 'f_b_mp' });
        instC.addChild(bMountedPlainOnC);
        instCData.mountedChildren.push({ targetInfo: { localID: ['f_c_root'] }, nodes: [bMountedPlainOnC] });
        const childUnderMP = new FakeNode('u-childMP', 'ChildUnderMP');
        childUnderMP._prefab = Object.assign(new FakePrefabInfo(), { root: rootA, asset: assetA, fileId: 'f_a_under_mp' });
        bMountedPlainOnC.addChild(childUnderMP);

        const outerMountedOnC = new FakeNode('u-outerC', 'OuterOnC');
        outerMountedOnC._prefab = Object.assign(new FakePrefabInfo(), { root: rootA, asset: assetA, fileId: 'f_a_on_c' });
        instC.addChild(outerMountedOnC);
        const outerCompOnC = instC.addComp('u-outerCompC', 'f_a_comp_on_c');
        instBData.propertyOverrides.push(Object.assign(new FakePropertyOverrideInfo(), {
            targetInfo: Object.assign(new FakeTargetInfo(), { localID: ['f_inst_c', 'f_c_root'] }),
            propertyPath: ['_name'],
            value: 'RenamedC',
        }));
        // Medium A1: outer overrides targeting B's MountedPlain (which becomes plain in PrefabA) must NOT sink into InstC!
        instBData.propertyOverrides.push(Object.assign(new FakePropertyOverrideInfo(), {
            targetInfo: Object.assign(new FakeTargetInfo(), { localID: ['f_inst_c', 'f_b_mp'] }),
            propertyPath: ['_name'],
            value: 'RenamedMP',
        }));
        instBData.mountedChildren.push(Object.assign(new FakeMountedChildrenInfo(), {
            targetInfo: Object.assign(new FakeTargetInfo(), { localID: ['f_inst_c', 'f_b_mp'] }),
            nodes: [childUnderMP],
        }));
        instBData.mountedChildren.push(Object.assign(new FakeMountedChildrenInfo(), {
            targetInfo: Object.assign(new FakeTargetInfo(), { localID: ['f_inst_c', 'f_c_root'] }),
            nodes: [outerMountedOnC],
        }));
        instBData.mountedComponents.push(Object.assign(new FakeMountedComponentsInfo(), {
            targetInfo: Object.assign(new FakeTargetInfo(), { localID: ['f_inst_c', 'f_c_root'] }),
            components: [outerCompOnC],
        }));
        instBData.removedComponents.push(Object.assign(new FakeTargetInfo(), { localID: ['f_inst_c', 'f_c_removed'] }));

        // targetOverride in PrefabA targeting InstD/LeafD (3-level kept nested mount!)
        const plainComp = rootA.addComp('u-plainA', 'f_a_comp');
        const toToDLeaf = Object.assign(new FakeTargetOverrideInfo(), {
            source: plainComp,
            sourceInfo: null,
            propertyPath: ['dRef'],
            target: instB,
            targetInfo: Object.assign(new FakeTargetInfo(), { localID: ['f_inst_c', 'f_inst_d', 'f_d_leaf'] }),
        });
        rootA._prefab.targetOverrides = [toToDLeaf];
        mockGetTarget.mockImplementation((localID: string[], targetInst: FakeNode) => {
            if (targetInst === instB && localID.join('/') === 'f_inst_c/f_inst_d/f_d_leaf') return leafD;
            if (targetInst === instB && localID.join('/') === 'f_inst_c/f_b_mp') return bMountedPlainOnC;
            return null;
        });

        register(rootA, instB, lostAssetChild, instC, instD, leafD, bMountedPlainOnC, childUnderMP, outerMountedOnC);
        expect(nodeOperation.unWrapPrefabInstance(instB.uuid, false)).toBe(true);

        // Bug #8b: lostAssetChild kept deterministic ID (not misclassified as outer instance!)
        expect(lostAssetChild._prefab?.fileId).toBe(derivedUnpackedFileId('f_inst_b', 'f_b_lost'));

        // Bug #6: InstC & mounted InstD got full TargetMap-scoped deterministic IDs, and targetOverride remapped!
        const expectedInstCId = derivedUnpackedFileId('f_inst_b', 'f_inst_c');
        const expectedInstDId = foldUnpackedChainLeft(['f_inst_b', 'f_inst_c', 'f_inst_d']);
        expect(instC._prefab?.instance?.fileId).toBe(expectedInstCId);
        expect(instD._prefab?.instance?.fileId).toBe(expectedInstDId);
        expect(toToDLeaf.target).toBe(instC);
        expect(toToDLeaf.targetInfo?.localID).toEqual([expectedInstDId, 'f_d_leaf']);

        // Bug #7a & Medium A1: real InstC overrides sink cleanly, while overrides targeting B's MountedPlain do NOT sink as dangling entries!
        expect(instCData.propertyOverrides.some((p: any) => p.targetInfo.localID.join('/') === 'f_c_root' && p.value === 'RenamedC')).toBe(true);
        expect(instCData.propertyOverrides.some((p: any) => p.targetInfo.localID.join('/') === 'f_b_mp')).toBe(false);
        expect(instCData.mountedChildren.some((m: any) => m.nodes.includes(outerMountedOnC))).toBe(true);
        expect(instCData.mountedChildren.some((m: any) => m.nodes.includes(childUnderMP))).toBe(false);
        expect(instCData.mountedComponents.some((m: any) => m.components.includes(outerCompOnC))).toBe(true);
        expect(instCData.removedComponents.some((r: any) => r.localID.join('/') === 'f_c_removed')).toBe(true);

        // --- Part B: Bug #6 removeNested=true on cross-layer mounted object produces IDENTICAL ID ---
        const rootR = new FakeNode('u-rootR', 'PrefabR');
        rootR._prefab = Object.assign(new FakePrefabInfo(), { root: rootR, asset: assetA, fileId: 'f_r_root' });
        currentRootNode = rootR;
        const rInstB = new FakeNode('u-rB', 'InstB');
        rInstB._prefab = Object.assign(new FakePrefabInfo(), {
            root: rInstB, asset: assetB, fileId: 'f_b_root',
            instance: Object.assign(new FakePrefabInstance(), { fileId: 'f_inst_b', prefabRootNode: rootR }),
        });
        rootR.addChild(rInstB);
        const rInstC = new FakeNode('u-rC', 'InstC');
        const rInstCData = Object.assign(new FakePrefabInstance(), { fileId: 'f_inst_c', prefabRootNode: rInstB });
        rInstC._prefab = Object.assign(new FakePrefabInfo(), { root: rInstC, asset: assetC, fileId: 'f_c_root', instance: rInstCData });
        rInstB.addChild(rInstC);
        const rMountedPlain = new FakeNode('u-rMP', 'MountedPlain');
        rMountedPlain._prefab = Object.assign(new FakePrefabInfo(), { root: rInstB, asset: assetB, fileId: 'f_mp' });
        rInstC.addChild(rMountedPlain);
        register(rootR, rInstB, rInstC, rMountedPlain);
        expect(nodeOperation.unWrapPrefabInstance(rInstB.uuid, true)).toBe(true);
        expect(rMountedPlain._prefab?.fileId).toBe(foldUnpackedChainLeft(['f_inst_b', 'f_inst_c', 'f_mp']));

        // --- Part C: Bug #4 Scene-mode dual sibling non-recursive unpack -> unique deterministic nested instance IDs + targetOverrides ---
        currentEditorType = 'scene';
        const sceneRoot = new FakeNode('u-scene', 'Scene');
        sceneRoot._prefab = Object.assign(new FakePrefabInfo(), { root: sceneRoot, asset: null, fileId: '' });
        currentRootNode = sceneRoot;

        const makeSceneInst = (uPrefix: string, instId: string) => {
            const a = new FakeNode(`${uPrefix}-a`, `InstA_${instId}`);
            const aInst = Object.assign(new FakePrefabInstance(), { fileId: instId });
            a._prefab = Object.assign(new FakePrefabInfo(), { root: a, asset: assetA, fileId: 'f_a_root', instance: aInst });
            sceneRoot.addChild(a);
            const b = new FakeNode(`${uPrefix}-b`, 'InstB');
            const bInst = Object.assign(new FakePrefabInstance(), { fileId: 'f_inst_b', prefabRootNode: a });
            b._prefab = Object.assign(new FakePrefabInfo(), { root: b, asset: assetB, fileId: 'f_b_root', instance: bInst });
            a.addChild(b);
            const w = new FakeNode(`${uPrefix}-w`, 'Weapon');
            w._prefab = Object.assign(new FakePrefabInfo(), { root: a, asset: assetA, fileId: 'f_weapon' });
            a.addChild(w);
            register(a, b, w);
            return { a, b, w };
        };
        const s1 = makeSceneInst('s1', 'f_inst_a1');
        const s2 = makeSceneInst('s2', 'f_inst_a2');
        const instOther = new FakeNode('s-other', 'InstOther');
        const otherInstData = Object.assign(new FakePrefabInstance(), { fileId: 'f_inst_other' });
        instOther._prefab = Object.assign(new FakePrefabInfo(), { root: instOther, asset: assetC, fileId: 'f_other_root', instance: otherInstData });
        sceneRoot.addChild(instOther);
        register(sceneRoot, instOther);

        // Incoming scene targetOverride: InstOther -> s1.w (must promote to PropertyOverrideInfo on InstOther!)
        const sceneTO = Object.assign(new FakeTargetOverrideInfo(), {
            source: instOther,
            sourceInfo: Object.assign(new FakeTargetInfo(), { localID: ['f_other_ctrl'] }),
            propertyPath: ['weapon'],
            target: s1.a,
            targetInfo: Object.assign(new FakeTargetInfo(), { localID: ['f_weapon'] }),
        });
        sceneRoot._prefab.targetOverrides = [sceneTO];
        mockGetTarget.mockImplementation((localID: string[], targetInst: FakeNode) => {
            if (targetInst === s1.a && localID.join('/') === 'f_weapon') return s1.w;
            return null;
        });

        expect(nodeOperation.unWrapPrefabInstance(s1.a.uuid, false)).toBe(true);
        expect(nodeOperation.unWrapPrefabInstance(s2.a.uuid, false)).toBe(true);

        // Both kept nested InstBs get DISTINCT deterministic IDs (no FILE_ID_DUPLICATE!)
        expect(s1.b._prefab?.instance?.fileId).toBe(derivedUnpackedFileId('f_inst_a1', 'f_inst_b'));
        expect(s2.b._prefab?.instance?.fileId).toBe(derivedUnpackedFileId('f_inst_a2', 'f_inst_b'));
        expect(s1.b._prefab?.instance?.fileId).not.toBe(s2.b._prefab?.instance?.fileId);
        // Scene-level targetOverride promoted cleanly to InstOther.propertyOverrides!
        expect(sceneRoot._prefab.targetOverrides).toHaveLength(0);
        expect(otherInstData.propertyOverrides).toHaveLength(1);
        expect(otherInstData.propertyOverrides[0].value).toBe(s1.w);
    });
});
