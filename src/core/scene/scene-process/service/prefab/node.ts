import {
    Asset,
    assetManager,
    CCClass,
    CCObject,
    Component,
    editorExtrasTag,
    instantiate,
    js,
    Node,
    Prefab,
    Scene,
    Terrain,
    ValueType,
    Widget,
    isValid,
} from 'cc';
import { prefabUtils } from './utils';
import { isSaveConflictError, TsceneSaveConflictError } from '../../../../tscene/errors';
import { assertPrefabTargetFresh, preflightLoadedPrefab, protectsPrefabWrites } from '../source-digest';
import { getRootSourceDigest, setRootSourceDigest } from '../component/explicit-state';
import type { ICreatePrefabFromNodeParams } from '../../../common';
import { componentOperation } from './component';
import { isEditorNode, isPartOfNode } from '../node/node-utils';
import { Service } from '../core';
import { canvasRevision } from '../core/canvas-revision';
import { IChangeNodeOptions, NodeEventType } from '../../../common';
import { Rpc } from '../../rpc';
import { TimerUtil } from '../utils/timer-util';
import { sceneUtils } from '../scene/utils';
import { foldUnpackedChainLeft } from '../../../../tscene/unpacked-id';

const nodeMgr = EditorExtends.Node;
const compMgr = EditorExtends.Component;

type PrefabInfo = Prefab._utils.PrefabInfo;
const PrefabInfo = Prefab._utils.PrefabInfo;
type PropertyOverrideInfo = Prefab._utils.PropertyOverrideInfo;
const PropertyOverrideInfo = Prefab._utils.PropertyOverrideInfo;
type PrefabInstance = Prefab._utils.PrefabInstance;
type CompPrefabInfo = Prefab._utils.CompPrefabInfo;
const CompPrefabInfo = Prefab._utils.CompPrefabInfo;
type TargetInfo = Prefab._utils.TargetInfo;
const TargetInfo = Prefab._utils.TargetInfo;
type TargetOverrideInfo = Prefab._utils.TargetOverrideInfo;
const MountedChildrenInfo = Prefab._utils.MountedChildrenInfo;
const MountedComponentsInfo = Prefab._utils.MountedComponentsInfo;

// scale 默认不 override，因为模型往往缩放有问题，这样重导后就直接生效了
const RootReservedProperty = ['_name', '_lpos', '_lrot', '_euler'];
const compKey = '_components';

interface IDiffPropertyInfo {
    pathKeys: string[]; // 相对于节点或组件的属性查找路径
    value: any; // 修改后的值
}

// 在 diff 比较剔除的一些属性
const diffExcludePropMap: { [key: string]: string[] } = {
    'cc.Node': ['_objFlags', '_parent', '_children', '_components', '_prefab', editorExtrasTag],
    'cc.Component': ['node', '_objFlags', editorExtrasTag],
};

function getDiffExcludeProps(ctor: Function) {
    let props: string[] = [];
    Object.keys(diffExcludePropMap).forEach((key) => {
        const ccKls = js.getClassByName(key);
        if (ccKls && js.isChildClassOf(ctor, ccKls)) {
            props = props.concat(diffExcludePropMap[key]);
        }
    });

    return props;
}

interface IAppliedOverrideSnapshot {
    mountedChildren: Set<Node>;
    mountedComponents: Set<Component>;
    propertyOverrides: Map<PropertyOverrideInfo, { localID: string[]; propertyPath: string[]; value: unknown }>;
    removedComponents: Set<TargetInfo>;
    targetOverrides: Map<TargetOverrideInfo, {
        source: unknown; sourceLocalID: string[] | null; propertyPath: string[];
        target: unknown; targetLocalID: string[] | null;
    }>;
}

// Snapshot mutable data by value, but keep engine objects (nodes, components, assets) by identity.
function isOverrideData(value: unknown): value is Record<string, unknown> {
    if (!value || typeof value !== 'object') return false;
    const proto = Object.getPrototypeOf(value);
    return Array.isArray(value) || proto === null || proto === Object.prototype || value instanceof ValueType;
}

function snapshotOverrideValue(value: unknown, seen = new Map<object, object>()): unknown {
    if (!isOverrideData(value)) return value;
    if (seen.has(value)) return seen.get(value);
    const copy = Array.isArray(value) ? new Array(value.length) : Object.create(Object.getPrototypeOf(value));
    seen.set(value, copy);
    for (const key of Object.keys(value)) {
        Object.defineProperty(copy, key, { value: snapshotOverrideValue(value[key], seen), enumerable: true });
    }
    return copy;
}

function sameOverrideValue(a: unknown, b: unknown, seen = new Map<object, object>()): boolean {
    if (Object.is(a, b)) return true;
    if (!isOverrideData(a) || !isOverrideData(b) || Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
    if (Array.isArray(a) && a.length !== b.length) return false;
    if (seen.has(a)) return seen.get(a) === b;
    seen.set(a, b);
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every(key =>
        Object.hasOwn(b, key) && sameOverrideValue(a[key], b[key], seen));
}

interface INodePrefabData {
    prefabInfo: PrefabInfo | null;
}

interface IApplyPrefabInfo {
    nodeUUID: string;
    assetUuid: string;
    assetSource: string;
    sourceDigest?: string;
    oldPrefabContent: string;
    newPrefabContent: string;
}


// instantiate() allocates fresh UUIDs. Mounted children and components use their
// original UUID as a file ID when promoted, so the staged and live passes must agree.
function indexPrefabCopy(node: Node, copy: Node, copies = new Map<Node | Component, Node | Component>()) {
    copies.set(node, copy);
    copy['_id'] = node.uuid;
    node.components.forEach((comp, i) => {
        const cloned = copy.components[i];
        cloned._id = comp.uuid;
        copies.set(comp, cloned);
    });
    node.children.forEach((child, i) => indexPrefabCopy(child, copy.children[i], copies));
    return copies;
}

class NodeOperation {
    public assetToNodesMap: Map<string, Node[]> = new Map(); // 存储 prefab 资源和场景节点的关系表
    public isRemovingMountedChildren = false;

    _timerUtil = new TimerUtil();

    public onEditorOpened() {
        this.assetToNodesMap.clear();
        componentOperation.clearCompCache();
        prefabUtils.clearCache();
        for (const uuid in nodeMgr.getNodes()) {
            const node = nodeMgr.getNode(uuid);

            // 场景节点特殊处理
            if (node instanceof Scene) {
                continue;
            }

            if (node && !isEditorNode(node)) {
                this.checkToAddPrefabAssetMap(node);
                node.components.forEach((comp) => {
                    componentOperation.cacheComp(comp);
                });
            }
        }
    }

    public onNodeRemoved(node: Node) {
        const prefabInfo = node['_prefab'];
        const prefabInstance = prefabInfo?.instance;
        if (prefabInstance && prefabInfo?.asset) {
            const nodes = this.assetToNodesMap.get(prefabInfo.asset._uuid);
            if (nodes) {
                const index = nodes.indexOf(node);
                if (index >= 0) {
                    nodes.splice(index, 1);
                }
            }
        }
    }

    // 修改 PrefabInstance 中节点数据，要保存在最外层的 PrefabInstance中
    private checkToAddOverrides(node: Node, inPropPath: string, root: Node | null) {
        const prefabInfo = prefabUtils.getPrefab(node);
        if (!node || !isValid(node) || (prefabInfo && !isValid(prefabInfo.asset))) {
            return;
        }

        if (!inPropPath) {
            return;
        }

        const propPath = inPropPath.replace(/^__comps__/, compKey);
        const pathKeys: string[] = (propPath || '').split('.');

        let comp: Component | null = null;

        // 路径里有 __comps__ 就说明是组件
        if (inPropPath !== propPath && pathKeys[0] === compKey) {
            comp = (node[pathKeys[0]] as any)[pathKeys[1]];
        }

        // 检测是否是 PrefabAsset 中的普通节点（非嵌套 Prefab 中的节点）
        const isNormalPrefabNode = prefabInfo && !prefabInfo.root?.['_prefab']?.instance;

        // 普通节点或者 mountedComponent，只需要判断是否要加 TargetOverride（在普通节点的 Component 引用到 Prefab 里的 Node 或 Component 时）
        if (!prefabInfo || isNormalPrefabNode || (comp && prefabUtils.isMountedComponent(comp))) {
            if (root) {
                // 不能用 getDiffPropertyInfos 来判断引用，因为获取到的 differInfo 的属性路径是与修改的值不一样的，比如自定义类型数组 #13612
                // const comparedComp = componentOperation.getCachedComp(comp.uuid);
                // if (!comparedComp) {
                //     console.error(`can't get compared component of ${comp.name}`);
                //     return;
                // }
                // @ts-ignore
                // const diffInfos = this.getDiffPropertyInfos(comp, comparedComp, [],
                //          this.isInTargetOverrides.bind(this, comp, root._prefab?.targetOverrides)); // 利用偏函数传入预设参数
                // if (diffInfos && diffInfos.length > 0) {
                //     for (let i = 0; i < diffInfos.length; i++) {
                //         const info = diffInfos[i];
                //         this.checkToAddTargetOverride(comp, info, root);
                //     }
                // }
                this.addTargetOverrideWithModifyPath(node, pathKeys, root);
            }
        }
        // 如果改了组件，且 path 长度只有 2，则是设置了整个组件
        else if (comp && pathKeys.length === 2) {
            // @ts-ignore
            const props: string[] = comp.constructor.__props__;
            props.forEach((prop) => {
                const attr = cc.Class.attr(comp, prop);
                if (attr.visible !== false) {
                    this.checkToAddPropertyOverrides(node, [...pathKeys, prop], root);
                }
            });
        } else {
            this.checkToAddPropertyOverrides(node, pathKeys, root);
        }
    }

    /**
     * 一些组件，引擎内部会有数据更新操作，但没有统一处理，比如 lod\widget 的更新
     * 针对这些组件，需要在节点变化时，更新 override 数据
     * @param node
     * @param propPath
     * @param root
     */
    public updateSpecialComponent(node: Node, propPath: string, root: Node | Scene | null) {
        // 有可能存在节点被删除了，但是还出发了 updateSpecialComponent
        if (!node.isValid) return;

        if (propPath === 'position') {
            // 更新一下 widget
            const widget = node.getComponent(Widget);
            if (widget && !prefabUtils.isMountedComponent(widget)) {
                const index = node.components.indexOf(widget);
                const props: Record<string, string> = {
                    isAlignLeft: 'left',
                    isAlignRight: 'right',
                    isAlignHorizontalCenter: 'horizontalCenter',
                    isAlignTop: 'top',
                    isAlignBottom: 'bottom',
                    isAbsoluteVerticalCenter: 'verticalCenter',
                };
                Object.keys(props).forEach((key: string) => {
                    // @ts-ignore
                    if (widget[key]) {
                        this.checkToAddPropertyOverrides(node, ['_components', `${index}`, props[key]], root);
                    }
                });
            }
        }
    }

    public onAddNode(node: Node) {
        const parentNode = node.parent;

        if (!parentNode) {
            return;
        }

        this.updateChildrenData(parentNode);
        this.createReservedPropertyOverrides(node);
    }

    public onNodeAdded(node: Node) {
        this.checkToAddPrefabAssetMap(node);

        if (Service.Editor.getCurrentEditorType() === 'prefab') {
            // prefab 模式下添加节点，需要都加 Prefab 相关的信息
            const prefabInfo = prefabUtils.getPrefab(node);
            const rootNode = Service.Editor.getRootNode() as Node;
            if (!rootNode) {
                return;
            }
            const rootPrefabInfo = prefabUtils.getPrefab(rootNode);
            if (!rootPrefabInfo) {
                return;
            }
            if (prefabInfo?.instance) {
                // 如果是嵌套预制体添加，它本身是有 prefabRootNode 的，不要去改变它
                prefabInfo.instance.prefabRootNode = prefabInfo.instance.prefabRootNode ?? rootPrefabInfo.root;
            } else {
                // 非 PrefabInstance 节点才需要添加或更新 PrefabInfo
                if (!prefabInfo || !prefabInfo.root?.['_prefab']?.instance) {
                    if (rootPrefabInfo.root) {
                        prefabUtils.addPrefabInfo(node, rootPrefabInfo.root, rootPrefabInfo.asset);
                    } else {
                        console.warn('root of PrefabInfo is null, set to root node');
                        // 将 root 指向自己
                        rootPrefabInfo.root = rootNode;
                        prefabUtils.addPrefabInfo(node, rootPrefabInfo.root, rootPrefabInfo.asset);
                    }
                }
            }
        }
    }

    /**
     * 当一个组件需要引用到别的 PrefabInstance 中的
     * @param target 要检查的组件
     * @param diffInfo 差异数据
     * @param root 根节点
     * @returns
     */
    public checkToAddTargetOverride(target: Component, diffInfo: IDiffPropertyInfo, root: Node | null, notify = true): boolean {
        if (!(target instanceof Component)) {
            return false;
        }

        const propValue = diffInfo.value;

        // @ts-ignore
        const rootPrefabInfo = root['_prefab'];
        // 设置 Component 的某个属性为空，需要判断是否清除 TargetOverrides
        if ((propValue === null || propValue === undefined) && target) {
            prefabUtils.removeTargetOverride(rootPrefabInfo, target, diffInfo.pathKeys);
            return false;
        }

        let checkNode: Node | null = null;
        if (propValue instanceof Node) {
            checkNode = propValue;
        } else if (propValue instanceof Component) {
            checkNode = propValue.node;
        }

        if (!checkNode) {
            return false;
        }

        const checkPrefabInfo = prefabUtils.getPrefab(checkNode);
        if (!checkPrefabInfo) {
            return false;
        }

        // 向上查找 PrefabInstance 路径
        const outMostPrefabInstanceInfo = prefabUtils.getOutMostPrefabInstanceInfo(checkNode);
        const outMostPrefabInstanceNode: Node | null = outMostPrefabInstanceInfo.outMostPrefabInstanceNode;
        if (!outMostPrefabInstanceNode) {
            return false;
        }

        if (propValue instanceof Node && outMostPrefabInstanceNode === propValue) {
            // 最外的 Instance 根节点，不需要通过 TargetOverrides 来重新映射了，直接存场景索引就可以找到
            prefabUtils.removeTargetOverride(rootPrefabInfo, target, diffInfo.pathKeys);
            return false;
        }

        const targetPath: string[] = outMostPrefabInstanceInfo.targetPath;

        // @ts-ignore
        const outMostPrefabInstance: Prefab._utils.PrefabInstance | undefined = outMostPrefabInstanceNode['_prefab']?.instance;

        if (outMostPrefabInstance) {
            targetPath.splice(0, 1); // 不需要存最外层的 PrefabInstance 的 fileID
            // 只处理component
            if (propValue instanceof Node) {
                // @ts-ignore
                const prefabInfo = propValue['_prefab'];
                if (prefabInfo && prefabInfo.fileId) {
                    targetPath.push(prefabInfo.fileId);
                } else {
                    console.error(`can't get fileId of prefab node: ${propValue.name}`);
                    return false;
                }
            } else if (propValue instanceof Component) {
                // @ts-ignore
                const compPrefabInfo = propValue.__prefab;
                if (compPrefabInfo && compPrefabInfo.fileId) {
                    targetPath.push(compPrefabInfo.fileId);
                } else {
                    // 非 mounted 的 component 才需要报错
                    if (!prefabUtils.getMountedRoot(propValue)) {
                        console.error(`can't get fileId of prefab component: ${propValue.name} in node: ${propValue.node.name}`);
                    }
                    return false;
                }
            }

            // get root prefabInfo
            // scene or root in prefabAsset
            if (!root) {
                return false;
            }

            // @ts-ignore
            if (!root['_prefab']) {
                // @ts-ignore
                root['_prefab'] = prefabUtils.createPrefabInfo(root.uuid);
            }

            // @ts-ignore
            const rootPrefabInfo = root['_prefab']!;
            const targetOverride = prefabUtils.getTargetOverride(rootPrefabInfo, target, diffInfo.pathKeys);
            if (targetOverride) {
                if (notify) prefabUtils.fireBeforeChangeMsg(root);
                targetOverride.target = outMostPrefabInstanceNode;
                const targetInfo = new TargetInfo();
                targetInfo.localID = targetPath;
                targetOverride.targetInfo = targetInfo;
                if (notify) prefabUtils.fireChangeMsg(root);
                return true;
            }
        }

        return false;
    }

    // 对比当前节点和对应预制体原始资源中的数据的差异
    private checkToAddPropertyOverrides(node: Node, pathKeys: string[], root: Node | null) {
        // 获取节点所属预制体的相关信息
        const propertyOverrideLocation = prefabUtils.getPropertyOverrideLocationInfo(node, pathKeys);

        if (!propertyOverrideLocation) {
            return;
        }

        const outMostPrefabInstanceNode = propertyOverrideLocation.outMostPrefabInstanceNode;
        if (!outMostPrefabInstanceNode) {
            return;
        }
        // @ts-ignore
        const outMostPrefabInfo = outMostPrefabInstanceNode['_prefab'];
        if (!outMostPrefabInfo || !outMostPrefabInfo.asset) {
            return;
        }

        const outMostPrefabInstance = outMostPrefabInfo?.instance;
        if (!outMostPrefabInstance) {
            return;
        }

        const curTarget = propertyOverrideLocation.target;

        const mountedRoot = prefabUtils.getMountedRoot(curTarget);
        // 如果修改的是一个在当前上下文下的 mounted 节点或组件，就不需要写 overrides，因为 mounted 的节点或组件本身就会被序列化
        if (mountedRoot && mountedRoot === outMostPrefabInstanceNode) {
            return;
        }

        const localID = propertyOverrideLocation.targetPath;
        const assetRootNode: Node | undefined = prefabUtils.getPrefabAssetNodeInstance(outMostPrefabInfo);
        if (!assetRootNode) {
            return;
        }

        const targetInAsset = prefabUtils.getTarget(localID, assetRootNode);

        if (!targetInAsset) {
            console.debug(`can't find item: ${curTarget.name} in prefab asset ${outMostPrefabInfo.asset._uuid}`);
            return;
        }

        const propOverrides = prefabUtils.getPropertyOverridesOfTarget(outMostPrefabInstance, localID);
        const diffInfos = this.getDiffPropertyInfos(curTarget, targetInAsset, [], this.isInPropertyOverrides.bind(this, propOverrides)); // 利用偏函数传入预设参数

        // 清除以前用 setter 记录下的数据
        // prefabUtil.removePropertyOverride(outMostPrefabInstance, localID, propertyOverrideLocation.relativePathKeys);
        if (diffInfos && diffInfos.length > 0) {
            prefabUtils.fireBeforeChangeMsg(propertyOverrideLocation.outMostPrefabInstanceNode);

            for (let i = 0; i < diffInfos.length; i++) {
                const info = diffInfos[i];

                if (curTarget instanceof Component && this.checkToAddTargetOverride(curTarget, info, root)) {
                    continue;
                }
                const propOverride = prefabUtils.getPropertyOverride(outMostPrefabInstance, localID, info.pathKeys);
                propOverride.value = info.value;
            }
            if (root) {
                // diffPropertyInfos 获取到的差异信息,有些情况会漏掉，直接比较最准确
                this.addTargetOverrideWithModifyPath(node, pathKeys, root);
            }
            prefabUtils.fireChangeMsg(propertyOverrideLocation.outMostPrefabInstanceNode);
        }
    }

    // 是否已经在 TargetOverride 记录中
    private isInTargetOverrides(source: Component, targetOverrides: TargetOverrideInfo[] | null, pathKeys: string[]) {
        if (!targetOverrides) {
            return false;
        }
        return prefabUtils.isInTargetOverrides(targetOverrides, source, pathKeys);
    }

    // 是否在 PropertyOverrides 中
    private isInPropertyOverrides(propertyOverrides: PropertyOverrideInfo[], pathKeys: string[]) {
        return prefabUtils.isInPropertyOverrides(pathKeys, propertyOverrides);
    }

    /**
     * 对比得到两个 ccClass 的差异数据
     * @param curTarget 对比的对象
     * @param comparedTarget 被比较的对象
     * @param propPathKeys 当前对象的属性路径数组
     * @param isModifiedFunc 用于判断属性是否被修改的方法
     * @returns
     */
    private getDiffPropertyInfos(
        curTarget: any,
        comparedTarget: any,
        propPathKeys: string[],
        isModifiedFunc: Function,
    ): null | IDiffPropertyInfo[] {
        if (!curTarget) {
            return null;
        }

        const curTargetCtor = curTarget.constructor;
        const comparedTargetCtor = comparedTarget.constructor;

        if (!curTargetCtor || !comparedTargetCtor || curTargetCtor !== comparedTargetCtor) {
            return null;
        }

        // @ts-ignore
        const props = curTargetCtor.__values__; // 可序列化的属性都放在这里边
        const excludeProps = getDiffExcludeProps(curTargetCtor);

        let diffPropertyInfos: IDiffPropertyInfo[] = [];
        props.map((key: string) => {
            if (excludeProps.includes(key)) {
                return;
            }

            const attr = CCClass.attr(curTargetCtor, key);
            if (attr.serializable === false) {
                return;
            }

            const curPropValue = curTarget[key];
            const comparedPropValue = comparedTarget[key];

            const infos = this.handleDiffPropertyInfos(curPropValue, comparedPropValue, key, propPathKeys, isModifiedFunc);
            diffPropertyInfos = diffPropertyInfos.concat(infos);
        });

        return diffPropertyInfos;
    }

    private handleDiffPropertyInfos(
        curPropValue: any,
        comparedPropValue: any,
        propName: string,
        propPathKeys: string[],
        isModifiedFunc: Function,
    ) {
        let diffPropertyInfos: IDiffPropertyInfo[] = [];

        const pathKeys = propPathKeys.concat(propName);
        const diffProp: IDiffPropertyInfo = {
            pathKeys,
            value: curPropValue,
        };
        if (curPropValue === null || curPropValue === undefined) {
            if (curPropValue !== comparedPropValue || isModifiedFunc(pathKeys)) {
                diffPropertyInfos.push(diffProp);
            }
        } else {
            if (comparedPropValue === null || comparedPropValue === undefined || isModifiedFunc(pathKeys)) {
                diffPropertyInfos.push(diffProp);
            } else {
                // 两个需要对比的值都非空，需要进行更详细的对比
                if (Array.isArray(curPropValue)) {
                    // 数组长度发生变化，需要记录
                    const lengthPathKeys = pathKeys.concat('length');
                    if (curPropValue.length !== comparedPropValue.length || isModifiedFunc(lengthPathKeys)) {
                        const lengthDiffProp: IDiffPropertyInfo = {
                            pathKeys: lengthPathKeys,
                            value: curPropValue.length,
                        };
                        diffPropertyInfos.push(lengthDiffProp);
                    }

                    for (let i = 0; i < curPropValue.length; i++) {
                        const infos = this.handleDiffPropertyInfos(curPropValue[i], comparedPropValue[i], '' + i, pathKeys, isModifiedFunc);
                        if (infos && infos.length > 0) {
                            diffPropertyInfos = diffPropertyInfos.concat(infos);
                        }
                    }
                } else if (typeof curPropValue === 'object') {
                    if (curPropValue instanceof Node) {
                        // @ts-ignore
                        const prefabInfo = curPropValue['_prefab'];
                        // 普通节点用 uuid 比较，prefab 用 fileId 比较（可能会有相同，之后再 fix）
                        if (
                            (prefabInfo && prefabInfo.fileId !== comparedPropValue['_prefab']?.fileId) ||
                            curPropValue.uuid !== comparedPropValue.uuid
                        ) {
                            diffPropertyInfos.push(diffProp);
                        }
                    } else if (curPropValue instanceof Component) {
                        // 普通组件组件用 uuid 比较，prefab 用 fileId 比较（可能会有相同，之后再 fix）
                        if (
                            (curPropValue.__prefab && curPropValue.__prefab.fileId !== comparedPropValue.__prefab?.filedId) ||
                            curPropValue.uuid !== comparedPropValue.uuid
                        ) {
                            diffPropertyInfos.push(diffProp);
                        }
                    } else if (curPropValue instanceof ValueType) {
                        if (!curPropValue.equals(comparedPropValue) || isModifiedFunc(pathKeys)) {
                            diffPropertyInfos.push(diffProp);
                        }
                    } else if (curPropValue instanceof Asset) {
                        if (curPropValue._uuid !== comparedPropValue._uuid || isModifiedFunc(pathKeys)) {
                            diffPropertyInfos.push(diffProp);
                        }
                    } else if (CCClass.isCCClassOrFastDefined(curPropValue.constructor)) {
                        const infos = this.getDiffPropertyInfos(curPropValue, comparedPropValue, pathKeys, isModifiedFunc);
                        if (infos && infos.length > 0) {
                            diffPropertyInfos = diffPropertyInfos.concat(infos);
                        }
                    }
                } else {
                    // primitive type
                    if (curPropValue !== comparedPropValue || isModifiedFunc(pathKeys)) {
                        diffPropertyInfos.push(diffProp);
                    }
                }
            }
        }

        return diffPropertyInfos;
    }

    /**
     * 直接通过修改节点路径来判断添加 targetOverride 信息
     * @param node 修改的节点
     * @param pathKeys 属性键值路径
     * @param root
     */
    private addTargetOverrideWithModifyPath(node: Node, pathKeys: string[], root: Node) {
        let value = node;
        let comp: Component | null = null;
        for (let index = 0; index < pathKeys.length; index++) {
            const key = pathKeys[index];
            if (!value) break;
            // @ts-ignore
            value = value[key];
            if (index === 1 && pathKeys[0] === '_components') {
                // 组件必然是_components[x]开头
                // @ts-ignore
                comp = value;
            }
        }
        if (value !== node && comp) {
            // 必须移除掉组件的路径，因为targetOverrideInfo是存的comp而不是node
            pathKeys.shift();
            pathKeys.shift();
            this.checkToAddTargetOverride(comp, { pathKeys: pathKeys, value: value }, root);
        }
    }

    public checkToAddPrefabAssetMap(node: Node) {
        // @ts-ignore
        const prefabInfo = node['_prefab'];
        const prefabInstance = prefabInfo?.instance;
        if (prefabInstance && prefabInfo?.asset) {
            let nodes = this.assetToNodesMap.get(prefabInfo.asset._uuid);
            if (!nodes) {
                nodes = [];
                this.assetToNodesMap.set(prefabInfo.asset._uuid, nodes);
            }

            if (!nodes.includes(node)) {
                nodes.push(node);
            }
        }
    }

    public onNodeChangedInGeneralMode(node: Node, opts: IChangeNodeOptions, root: Node | Scene | null) {
        if (!opts) {
            return;
        }

        if (opts.type === NodeEventType.CHILD_CHANGED) {
            this.updateChildrenData(node);
            return;
        } else if (opts.type === NodeEventType.PARENT_CHANGED) {
            if (Service.Editor.getCurrentEditorType() === 'prefab') {
                const prefabInstance = node['_prefab']?.instance;
                if (prefabInstance) {
                    prefabInstance.prefabRootNode = root as Node;
                }
            }
        }

        if (opts.propPath === 'children' && opts.type === NodeEventType.MOVE_ARRAY_ELEMENT) {
            // 不记录 children 的变动值到 override 中
            return;
        }

        // 修改 PrefabInstance 中节点数据，要保存在最外层的 PrefabInstance中
        if (opts.propPath) {
            const key = node.uuid + '|' + opts.propPath;
            this._timerUtil.callFunctionLimit(key, this.checkToAddOverrides.bind(this), node, opts.propPath, root);
        }

        this._timerUtil.callFunctionLimit(node.uuid, this.updateSpecialComponent.bind(this), node, opts.propPath, root);
    }

    /**
     * 判断是否是需要保留的 PropertyOverride
     * @param propOverride Prefab 实例
     * @param prefabRootFileId prefab 根节点的 FileId
     */
    public isReservedPropertyOverrides(propOverride: Prefab._utils.PropertyOverrideInfo, prefabRootFileId: string) {
        const targetInfo = propOverride.targetInfo;
        if (targetInfo?.localID.length === 1 && targetInfo.localID[0] === prefabRootFileId) {
            const propPath = propOverride.propertyPath;
            if (propPath.length === 1 && RootReservedProperty.includes(propPath[0])) {
                return true;
            }
        }

        return false;
    }

    /**
     * 移除实例的 PropertyOverrides，保留一些一般不需要和 PrefabAsset 自动同步的覆盖
     * @param prefabInstance Prefab 实例
     * @param prefabRootFileId prefab 根节点的 FileId
     */
    public removeModifiedPropertyOverrides(prefabInstance: PrefabInstance, prefabRootFileId: string) {
        const reservedPropertyOverrides = [];
        for (let i = 0; i < prefabInstance.propertyOverrides.length; i++) {
            const propOverride = prefabInstance.propertyOverrides[i];
            if (this.isReservedPropertyOverrides(propOverride, prefabRootFileId)) {
                reservedPropertyOverrides.push(propOverride);
            }
        }

        prefabInstance.propertyOverrides = reservedPropertyOverrides;
    }

    // 处理嵌套节点的 Override，要从场景的 instance 写到 prefab 资源中的嵌套子节点上的 instance 的 override 中
    public applyMountedChildren(node: Node, filter?: Set<Node>) {
        const rootNode: Node = node;
        const prefabInfo = prefabUtils.getPrefab(rootNode);
        if (!prefabInfo || !prefabInfo.instance) return;

        const prefabInstance = prefabInfo.instance;
        const mountedChildrenMap = new Map<string[], INodePrefabData>();
        const mountedChildren = prefabInstance.mountedChildren;

        for (let i = 0; i < mountedChildren.length; i++) {
            const mountedChildInfo = mountedChildren[i];
            const nodes = filter ? mountedChildInfo.nodes.filter(child => filter.has(child)) : mountedChildInfo.nodes;
            if (filter && !nodes.length) continue;
            const targetInfo = mountedChildInfo.targetInfo;
            if (!targetInfo) {
                continue;
            }

            // localID 长度大于1，表示是加到了嵌套的 PrefabInstance 节点中去了
            if (targetInfo.localID.length > 1) {
                // 需要将 mounted 的信息加到嵌套的那个 PrefabInstance 中去

                const target = prefabUtils.getTarget(targetInfo.localID, rootNode) as Node;

                // 找下一级的 PrefabInstance
                prefabInfo.instance = undefined;
                const nestedInstPrefabInstanceInfo = prefabUtils.getOutMostPrefabInstanceInfo(target);
                prefabInfo.instance = prefabInstance;

                const nestedInstNode = nestedInstPrefabInstanceInfo.outMostPrefabInstanceNode;
                if (!nestedInstNode) {
                    continue;
                }

                // @ts-ignore
                const nestedInstPrefabInfo = nestedInstNode['_prefab'];
                if (!nestedInstPrefabInfo) {
                    continue;
                }
                const nestedInstPrefabInstance = nestedInstPrefabInfo.instance;
                if (!nestedInstPrefabInstance) {
                    continue;
                }

                const targetPath = nestedInstPrefabInstanceInfo.targetPath.slice();
                const mountedParentPath = nestedInstPrefabInstanceInfo.targetPath.slice(1);
                const targetFileId = prefabUtils.getPrefab(target)?.fileId;
                if (!targetFileId) {
                    continue;
                }
                mountedParentPath.push(targetFileId);
                const nestedMountedChildInfo = prefabUtils.getPrefabInstanceMountedChildren(nestedInstPrefabInstance, mountedParentPath);

                nodes.forEach((mountedNode) => {
                    // @ts-ignore
                    const oldPrefabInfo = mountedNode['_prefab'];
                    prefabUtils.addPrefabInfo(mountedNode, nestedInstNode, nestedInstPrefabInfo.asset);
                    prefabUtils.setMountedRoot(mountedNode, nestedInstNode);
                    // @ts-ignore
                    const mountedNodePrefabInfo = mountedNode['_prefab'];
                    if (!mountedNodePrefabInfo) {
                        return;
                    }
                    // 找到原来的 mounted 节点，在新的 Prefab 下的 LocalID，以便还原时候根据它来查找节点
                    targetPath.push(mountedNodePrefabInfo.fileId);
                    mountedChildrenMap.set(targetPath, { prefabInfo: oldPrefabInfo });
                });

                nestedMountedChildInfo.nodes = nestedMountedChildInfo.nodes.concat(nodes);
            } else {
                // 没有嵌套的的 mounted 节点会直接成为 PrefabAsset 里的节点
                nodes.forEach((mountedNode) => {
                    // @ts-ignore
                    let mountedNodePrefabInfo = prefabUtils.getPrefab(mountedNode);
                    prefabUtils.setMountedRoot(mountedNode, undefined);

                    if (!mountedNodePrefabInfo) {
                        prefabUtils.addPrefabInfo(mountedNode, node, prefabInfo.asset);
                        mountedNodePrefabInfo = prefabUtils.getPrefab(mountedNode);
                    } else {
                        // 非 instance 才要换 asset
                        if (!mountedNodePrefabInfo.instance) {
                            prefabUtils.addPrefabInfo(mountedNode, node, prefabInfo.asset);
                        }
                    }
                    mountedChildrenMap.set([mountedNodePrefabInfo!.fileId], { prefabInfo: null });
                });
            }
            if (filter) mountedChildInfo.nodes = mountedChildInfo.nodes.filter(child => !filter.has(child));
        }

        prefabInstance.mountedChildren = filter ? mountedChildren.filter(group => group.nodes.length) : [];

        return mountedChildrenMap;
    }

    public applyPropertyOverrides(node: Node, filter?: IAppliedOverrideSnapshot['propertyOverrides']) {
        const rootNode: Node = node;

        // @ts-ignore
        const prefabInfo = rootNode['_prefab'];
        if (!prefabInfo) {
            return;
        }
        const prefabInstance = prefabInfo.instance;
        if (!prefabInstance) {
            return;
        }

        const propertyOverrides = prefabInstance.propertyOverrides;
        const reservedPropertyOverrides = [];
        for (let i = 0; i < propertyOverrides.length; i++) {
            const propOverride = propertyOverrides[i];

            // 保留一些一般不需要和 PrefabAsset 自动同步的 override
            const saved = filter?.get(propOverride);
            if (this.isReservedPropertyOverrides(propOverride, prefabInfo.fileId)
                || (filter && (!saved || !sameOverrideValue(propOverride.targetInfo?.localID, saved.localID)
                    || !sameOverrideValue(propOverride.propertyPath, saved.propertyPath)
                    || !sameOverrideValue(propOverride.value, saved.value)))) {
                reservedPropertyOverrides.push(propOverride);
                continue;
            }

            const targetInfo = propOverride.targetInfo;
            if (!targetInfo) {
                continue;
            }

            // localID 长度大于1，表示是加到了嵌套的 PrefabInstance 节点中去了
            if (targetInfo.localID.length > 1) {
                // 需要将 mounted 的信息加到嵌套的那个 PrefabInstance 中去
                const target = prefabUtils.getTarget(targetInfo.localID, rootNode);

                if (!target) {
                    continue;
                }

                let targetNode = target;
                if (targetNode instanceof Component) {
                    targetNode = targetNode.node;
                }

                // 找下一级的 PrefabInstance
                prefabInfo.instance = undefined;
                const nestedInstPrefabInstanceInfo = prefabUtils.getOutMostPrefabInstanceInfo(targetNode);
                prefabInfo.instance = prefabInstance;

                const nestedInstNode = nestedInstPrefabInstanceInfo.outMostPrefabInstanceNode;
                if (!nestedInstNode) {
                    continue;
                }

                // @ts-ignore
                const nestedInstPrefabInfo = nestedInstNode['_prefab'];
                if (!nestedInstPrefabInfo) {
                    continue;
                }
                const nestedInstPrefabInstance = nestedInstPrefabInfo.instance;
                if (!nestedInstPrefabInstance) {
                    continue;
                }

                const targetPath = nestedInstPrefabInstanceInfo.targetPath.slice();
                targetPath.splice(0, 1);

                // @ts-ignore
                const targetPrefabInfo = target instanceof Node ? target['_prefab'] : target.__prefab;
                if (!targetPrefabInfo) {
                    continue;
                }
                targetPath.push(targetPrefabInfo.fileId);
                const nestedPropOverride = prefabUtils.getPropertyOverride(nestedInstPrefabInstance, targetPath, propOverride.propertyPath);
                nestedPropOverride.value = propOverride.value;
            } else {
                // 没有嵌套的的 override 数据会直接存到 PrefabAsset 的节点上
            }
        }

        prefabInstance.propertyOverrides = reservedPropertyOverrides;
    }

    // 更新脚本中预制体 child 引用的值到预制体资源
    public applyTargetOverrides(
        node: Node, copies?: Map<Node | Component, Node | Component>, filter?: IAppliedOverrideSnapshot['targetOverrides'],
    ) {
        const appliedTargetOverrides: TargetOverrideInfo[] = [];
        // 场景节点或 prefab 资源中的根节点
        const sceneRootNode = Service.Editor.getRootNode();
        if (!sceneRootNode) {
            return appliedTargetOverrides;
        }

        const sceneRootNodePrefabInfo = prefabUtils.getPrefab(sceneRootNode);
        if (!sceneRootNodePrefabInfo) {
            return appliedTargetOverrides;
        }

        const prefabInfo = prefabUtils.getPrefab(node);
        if (!prefabInfo) {
            return appliedTargetOverrides;
        }
        const prefabInstance = prefabInfo.instance;
        if (!prefabInstance) {
            return appliedTargetOverrides;
        }

        if (sceneRootNodePrefabInfo.targetOverrides) {
            for (let i = sceneRootNodePrefabInfo.targetOverrides.length - 1; i >= 0; i--) {
                const targetOverride = sceneRootNodePrefabInfo.targetOverrides[i];
                if (filter) {
                    const saved = filter.get(targetOverride);
                    if (!saved || saved.source !== targetOverride.source || saved.target !== targetOverride.target
                        || !sameOverrideValue(targetOverride.sourceInfo?.localID ?? null, saved.sourceLocalID)
                        || !sameOverrideValue(targetOverride.targetInfo?.localID ?? null, saved.targetLocalID)
                        || !sameOverrideValue(targetOverride.propertyPath, saved.propertyPath)) continue;
                }
                // The outer scene is never cloned or edited during staging. Resolve
                // both endpoints inside the detached subtree, ignoring external links.
                const sourceRoot = copies ? copies.get(targetOverride.source!) : targetOverride.source;
                const targetRoot = copies ? copies.get(targetOverride.target!) as Node | undefined : targetOverride.target;
                if (!sourceRoot || !targetRoot) continue;
                let source = sourceRoot;
                const sourceNode = source instanceof Component ? source.node : source;
                const sourceInfo = targetOverride.sourceInfo;
                if (sourceInfo) {
                    if (source instanceof Node) {
                        const node = prefabUtils.getTarget(sourceInfo.localID, source);
                        source = node ? node : source;
                    }
                }

                const targetInfo = targetOverride.targetInfo;
                if (!targetInfo) {
                    continue;
                }

                const targetInstance = targetRoot['_prefab']?.instance;
                if (!targetInstance) {
                    continue;
                }
                const target = prefabUtils.getTarget(targetInfo.localID, targetRoot);
                if (!target) {
                    // Can't find target
                    continue;
                }

                const targetNode = target instanceof Component ? target.node : target;

                if (!sourceNode || !targetNode) {
                    continue;
                }
                // 如果引用和被引用的节点都在 prefab 中，就要把 targetOverride 信息更新掉;
                if (isPartOfNode(sourceNode, node) && isPartOfNode(targetNode, node)) {
                    if (!prefabInfo.targetOverrides) {
                        prefabInfo.targetOverrides = [];
                    }

                    prefabInfo.instance = undefined;
                    this.checkToAddTargetOverride(
                        source as Component,
                        {
                            pathKeys: targetOverride.propertyPath,
                            value: target,
                        },
                        node,
                        !copies,
                    );
                    prefabInfo.instance = prefabInstance;
                    if (!copies) sceneRootNodePrefabInfo.targetOverrides.splice(i, 1);
                }

                appliedTargetOverrides.push(targetOverride);
            }
        }

        return appliedTargetOverrides;
    }

    public applyRemovedComponents(node: Node, filter?: Set<TargetInfo>) {
        const rootNode: Node = node;

        // @ts-ignore
        const prefabInfo = rootNode['_prefab'];
        if (!prefabInfo) {
            return;
        }
        const prefabInstance = prefabInfo.instance;
        if (!prefabInstance) {
            return;
        }

        const assetRootNode = prefabUtils.getPrefabAssetNodeInstance(prefabInfo);
        if (!assetRootNode) {
            return null;
        }

        const removedComponents = prefabInstance.removedComponents;
        for (let i = 0; i < removedComponents.length; i++) {
            const targetInfo = removedComponents[i];
            if (!targetInfo || (filter && !filter.has(targetInfo))) {
                continue;
            }

            // localID 长度大于1，表示是加到了嵌套的 PrefabInstance 节点中去了
            if (targetInfo.localID.length > 1) {
                const targetCompInAsset = prefabUtils.getTarget(targetInfo.localID, assetRootNode) as Component;
                if (!targetCompInAsset || !targetCompInAsset.__prefab) {
                    continue;
                }

                const targetNodeInAsset = targetCompInAsset.node;
                const targetNodeInAssetPrefabInfo = prefabUtils.getPrefab(targetNodeInAsset);
                if (!targetCompInAsset || !targetNodeInAssetPrefabInfo) {
                    continue;
                }

                // 先在 PrefabAsset 找到删除的 component 所在的节点的 localID，因为删除的 component 在当前
                // PrefabInstance 中已经不在了，无法通过 component 的 FileId 来找了，所以要通过找 node，
                // 然后再找下一层级的 PrefabInstance
                const targetNodeLocalID = targetInfo.localID.slice();
                targetNodeLocalID.pop();
                targetNodeLocalID.push(targetNodeInAssetPrefabInfo.fileId);

                // 在当前 PrefabInstance 中查找节点
                const curTargetNode = prefabUtils.getTarget(targetNodeLocalID, rootNode) as Node;

                // 找下一级的 PrefabInstance
                prefabInfo.instance = undefined;
                const nestedInstPrefabInstanceInfo = prefabUtils.getOutMostPrefabInstanceInfo(curTargetNode);
                prefabInfo.instance = prefabInstance;

                const nestedInstNode = nestedInstPrefabInstanceInfo.outMostPrefabInstanceNode;
                if (!nestedInstNode) {
                    continue;
                }

                const nestedInstPrefabInfo = prefabUtils.getPrefab(nestedInstNode);
                if (!nestedInstPrefabInfo) {
                    continue;
                }
                const nestedInstPrefabInstance = nestedInstPrefabInfo.instance;
                if (!nestedInstPrefabInstance) {
                    continue;
                }

                const targetPath = nestedInstPrefabInstanceInfo.targetPath.slice();
                targetPath.splice(0, 1);
                targetPath.push(targetCompInAsset.__prefab.fileId);
                const newTargetInfo = new TargetInfo();
                newTargetInfo.localID = targetPath;
                nestedInstPrefabInstance.removedComponents.push(newTargetInfo);
            }
        }

        prefabInstance.removedComponents = filter ? removedComponents.filter(entry => !filter.has(entry)) : [];
    }
    protected async waitForSceneLoaded() {
        return new Promise<boolean>((r, _) => {
            Service.Editor.reload({}).then(() => {
                r(true);
            });
        });
    }
    /**
     * 将一个 PrefabInstance 的数据应用到对应的 Asset 资源上
     * @param nodeUUID uuid
     */
    public async applyPrefab(nodeUUID: string): Promise<IApplyPrefabInfo | null> {
        return await this.doApplyPrefab(nodeUUID);
    }

    private snapshotOverrides(instance: PrefabInstance, rootId: string): IAppliedOverrideSnapshot {
        const snapshot: IAppliedOverrideSnapshot = {
            mountedChildren: new Set(instance.mountedChildren.flatMap(group => group.nodes)),
            mountedComponents: new Set(instance.mountedComponents.flatMap(group => group.components)),
            removedComponents: new Set(instance.removedComponents),
            propertyOverrides: new Map(),
            targetOverrides: new Map(),
        };
        for (const entry of instance.propertyOverrides) {
            if (!entry.targetInfo || this.isReservedPropertyOverrides(entry, rootId)) continue;
            snapshot.propertyOverrides.set(entry, {
                localID: entry.targetInfo.localID.slice(), propertyPath: entry.propertyPath.slice(),
                value: snapshotOverrideValue(entry.value),
            });
        }
        for (const entry of Service.Editor.getRootNode()?.['_prefab']?.targetOverrides ?? []) {
            snapshot.targetOverrides.set(entry, {
                source: entry.source, sourceLocalID: entry.sourceInfo?.localID.slice() ?? null,
                propertyPath: entry.propertyPath.slice(),
                target: entry.target, targetLocalID: entry.targetInfo?.localID.slice() ?? null,
            });
        }
        return snapshot;
    }

    private applyInstanceOverrides(
        node: Node, copies?: Map<Node | Component, Node | Component>, filter?: IAppliedOverrideSnapshot,
    ) {
        this.applyMountedChildren(node, filter?.mountedChildren);
        componentOperation.applyMountedComponents(node, filter?.mountedComponents);
        this.applyPropertyOverrides(node, filter?.propertyOverrides);
        this.applyRemovedComponents(node, filter?.removedComponents);
        this.applyTargetOverrides(node, copies, filter?.targetOverrides);
    }

    public async doApplyPrefab(nodeUUID: string): Promise<IApplyPrefabInfo | null> {
        const node = nodeMgr.getNode(nodeUUID);
        if (!node) return null;

        const prefabInfo = prefabUtils.getPrefab(node);

        const prefabInstance = prefabInfo?.instance;
        if (!prefabInstance || !prefabInfo?.asset) return null;

        const asset = prefabInfo.asset;

        // 如果是子资源，则不能应用
        if (prefabUtils.isSubAsset(asset._uuid)) {
            console.warn('can\'t apply data to SubAsset Prefab');
            return null;
        }

        const target = await preflightLoadedPrefab(asset);
        if (!target) return null;
        const { info, expectedDigest } = target;
        const oldPrefabContent = target.originalText ?? EditorExtends.serialize(asset) as string;

        const revision = canvasRevision.value;
        const snapshot = protectsPrefabWrites() ? this.snapshotOverrides(prefabInstance, prefabInfo.fileId) : undefined;
        const ret = prefabUtils.generatePrefabDataFromNode(node, copy => {
            this.applyInstanceOverrides(copy, indexPrefabCopy(node, copy));
        });
        if (!ret) return null;

        let sourceDigest: string | undefined;
        try {
            const saved = await Rpc.getInstance().request('assetManager', 'saveAsset', expectedDigest
                ? [asset._uuid, ret.prefabData, { checkConflict: true, expectedDigest }]
                : [info.source, ret.prefabData]);
            if (expectedDigest) {
                sourceDigest = saved.sourceDigest;
                setRootSourceDigest(asset.data, sourceDigest);
            }
        } catch (error) {
            if (isSaveConflictError(error)) throw error;
            console.error(error);
            return null;
        }

        // Never consume overrides added during the async write, or touch an instance
        // already replaced by a reload. The normal asset reload will reconcile it.
        const edited = canvasRevision.value !== revision;
        if ((!edited || snapshot) && nodeMgr.getNode(nodeUUID) === node && prefabInfo.instance === prefabInstance) {
            this.applyInstanceOverrides(node, undefined, edited ? snapshot : undefined);
            if (ret.clearedReference) this.restoreClearedReference(node, ret.clearedReference, edited);
        }
        prefabUtils.removePrefabAssetNodeInstanceCache(prefabInfo);

        return {
            nodeUUID,
            assetUuid: asset._uuid,
            assetSource: info.source,
            sourceDigest,
            oldPrefabContent,
            newPrefabContent: ret.prefabData,
        };
    }

    public updateChildrenData(node: Node) {
        if (!node) {
            return;
        }

        // 如果当前正在移除 MountedChildren，则不需要更新这个数据了
        if (this.isRemovingMountedChildren) {
            return;
        }

        // @ts-ignore
        const prefabInfo = node['_prefab'];

        // 如果节点不是一个Prefab就不用往下处理了
        if (!prefabInfo) {
            return;
        }

        // 如果最外层有一个 prefabInstance，就要记录到 prefabInstance 中成为一个 mountedChildren, 还需要保证顺序
        const outMostPrefabInstanceInfo = prefabUtils.getOutMostPrefabInstanceInfo(node);
        const outMostPrefabInstanceNode: Node | null = outMostPrefabInstanceInfo.outMostPrefabInstanceNode;
        if (!outMostPrefabInstanceNode) {
            return;
        }
        const targetPath: string[] = outMostPrefabInstanceInfo.targetPath;
        // @ts-ignore
        const outMostPrefabInfo = outMostPrefabInstanceNode['_prefab'];
        const outMostPrefabInstance: PrefabInstance | undefined = outMostPrefabInfo?.instance;

        if (!outMostPrefabInstanceNode || !outMostPrefabInfo || !outMostPrefabInstance) {
            return;
        }

        const assetRootNode = prefabUtils.getPrefabAssetNodeInstance(outMostPrefabInfo);
        if (!assetRootNode) {
            return;
        }

        targetPath.splice(0, 1); // 不需要存最外层的 PrefabInstance 的 fileID，方便 override 可以在 PrefabInstance 复制后复用
        targetPath.push(prefabInfo.fileId);
        const nodeInAsset: Node | null = prefabUtils.getTarget(targetPath, assetRootNode) as Node;

        if (!nodeInAsset) {
            return;
        }

        const childrenFileIDs = nodeInAsset.children.map((child) => {
            // @ts-ignore
            const prefabInfo = child['_prefab'];
            if (!prefabInfo) {
                return;
            }

            if (prefabInfo.instance) {
                return prefabInfo.instance.fileId;
            } else {
                return prefabInfo.fileId;
            }
        });

        const addedChildren: Node[] = [];

        for (let i = 0; i < node.children.length; i++) {
            const childNode = node.children[i];
            const childPrefabInfo = prefabUtils.getPrefab(childNode);
            const childPrefabInstance = childPrefabInfo?.instance;

            // 可以写入 mountedChildren 的条件：
            // 1. 是一个普通节点
            // 2. 是一个不在别的 Prefab 资源里的新增节点
            if (!childPrefabInfo) {
                addedChildren.push(childNode);
            } else {
                const fileID = childPrefabInstance ? childPrefabInstance.fileId : childPrefabInfo.fileId;
                if (!childrenFileIDs.includes(fileID)) {
                    // 1. mountedRoot 为空表示为新加的节点
                    // 2. mountedRoot 不为空需要查看是不是挂在这个 PrefabInstance 节点下的，因为可能是挂在里层 PrefabInstance 里,这里就不应该重复添加
                    // 3. mountedRoot 不为空，并且 mountedRoot 不是 outMostPrefabInstanceNode 需要进行同步（fix: https://github.com/cocos/3d-tasks/issues/18516）
                    const mountedRoot = prefabUtils.getMountedRoot(childNode);
                    if (!mountedRoot || mountedRoot === outMostPrefabInstanceNode || mountedRoot !== outMostPrefabInstanceNode) {
                        addedChildren.push(childNode);
                    }
                }
            }
        }

        prefabUtils.fireBeforeChangeMsg(outMostPrefabInstanceNode);
        if (addedChildren.length > 0) {
            const addedChildInfo = prefabUtils.getPrefabInstanceMountedChildren(outMostPrefabInstance, targetPath);
            addedChildInfo.nodes = addedChildren;
            addedChildInfo.nodes.forEach((childNode) => {
                prefabUtils.setMountedRoot(childNode, outMostPrefabInstanceNode);
            });
        } else {
            for (let i = 0; i < outMostPrefabInstance.mountedChildren.length; i++) {
                const childInfo = outMostPrefabInstance.mountedChildren[i];
                if (childInfo.isTarget(targetPath)) {
                    childInfo.nodes.forEach((child) => {
                        prefabUtils.setMountedRoot(child, undefined);
                    });
                    outMostPrefabInstance.mountedChildren.splice(i, 1);
                    break;
                }
            }
        }
        prefabUtils.fireChangeMsg(outMostPrefabInstanceNode);
    }

    private isCircularRefPrefabInstance(checkNode: Node, root: Node) {
        // @ts-ignore
        const checkPrefabInfo = checkNode['_prefab'];

        if (!checkPrefabInfo) {
            return false;
        }

        const checkPrefabInstance = checkPrefabInfo.instance;
        if (!checkPrefabInstance) {
            return false;
        }

        if (checkNode === root) {
            return false;
        }

        function checkPrefabAssetEqual(nodeA: Node, nodeB: Node) {
            // @ts-ignore
            const prefabInfoA = nodeA['_prefab'];
            const prefabInstanceA = prefabInfoA?.instance;

            // @ts-ignore
            const prefabInfoB = nodeB['_prefab'];
            const prefabInstanceB = prefabInfoB?.instance;

            if (prefabInstanceA && prefabInstanceB && prefabInfoA?.asset?._uuid === prefabInfoB?.asset?._uuid) {
                return true;
            }

            return false;
        }

        if (checkPrefabAssetEqual(checkNode, root)) {
            return true;
        }

        let parent = checkNode.parent;
        if (!parent) {
            return false;
        }

        while (parent && parent !== root) {
            if (checkPrefabAssetEqual(checkNode, parent)) {
                return true;
            }
            parent = parent.parent;
        }

        return false;
    }

    public canBeMadeToPrefabAsset(node: Node): boolean {
        let hasTerrain = false;
        let hasNestedPrefab = false;
        node.walk((target: Node) => {
            if (target.getComponent(Terrain)) {
                hasTerrain = true;
            }

            if (this.isCircularRefPrefabInstance(target, node)) {
                console.warn(`Circular reference prefab checked: [${target.name}]`);
                hasNestedPrefab = true;
            }
        });

        if (hasTerrain) {
            console.warn('Can\'t create prefabAsset from a node that contains terrain');
            return false;
        }

        if (hasNestedPrefab) {
            console.warn('Can\'t create prefabAsset from a node that contains circular reference prefab');
            return false;
        }

        return true;
    }

    /**
     * 从一个节点生成一个 PrefabAsset
     * @param nodeUUID
     * @param url
     * @param options
     */
    public async createPrefabAssetFromNode(nodeUUID: string, url: string, options: Omit<ICreatePrefabFromNodeParams, 'nodePath' | 'dbURL'> = { overwrite: true }) {
        const node = nodeMgr.getNode(nodeUUID);
        if (!node) {
            return null;
        }
        const prefabInfo = prefabUtils.getPrefab(node);

        const rpc = Rpc.getInstance();
        const { targetUrl, exists } = await rpc.request('assetManager', 'resolveCreateTarget', [url]);
        const { expectedTargetUrl, expectedDigest: confirmed } = options;
        const aligned = targetUrl !== url;
        if (expectedTargetUrl !== undefined ? expectedTargetUrl !== targetUrl : options.overwrite && aligned && exists) {
            throw Object.assign(new Error(`TARGET_MISMATCH: confirmed ${expectedTargetUrl ?? url}, resolved ${targetUrl}`),
                { code: 'TARGET_MISMATCH' });
        }
        if (!options.overwrite && exists) {
            throw new Error(`已有同名 ${targetUrl} 预制体。操作冲突，禁止重试相同命令。请尝试重命名或检查目录。`);
        }

        // A newly aligned URL is only safe for exclusive creation until explicitly confirmed.
        let overwrite = !!options.overwrite && (!aligned || expectedTargetUrl !== undefined);
        let existingUuid: string | undefined;
        let expectedDigest: string | undefined;
        if (confirmed !== undefined || (overwrite && protectsPrefabWrites() && /\.tprefab$/i.test(targetUrl))) {
            const info = await rpc.request('assetManager', 'queryAssetInfo', [targetUrl]);
            if (info) {
                existingUuid = info.uuid;
                const ownAsset = prefabInfo?.asset?._uuid === info.uuid ? prefabInfo.asset : undefined;
                if (confirmed !== undefined && ownAsset && getRootSourceDigest(ownAsset.data) !== confirmed) {
                    throw new TsceneSaveConflictError(targetUrl, 'opened');
                }
                const loaded = ownAsset ?? (confirmed === undefined ? assetManager.assets.get(info.uuid) as Prefab | undefined : undefined);
                expectedDigest = await assertPrefabTargetFresh(loaded, info, confirmed);
            } else {
                if (confirmed !== undefined) throw new TsceneSaveConflictError(targetUrl, 'missing');
                // A new target must not overwrite a file that appears after the preflight.
                overwrite = false;
            }
        }

        if (prefabInfo) {
            const { outMostPrefabInstanceNode } = prefabUtils.getOutMostPrefabInstanceInfo(node);
            // 是一个 PrefabAsset 中的子节点并且 PrefabAsset 被实例化了
            if (outMostPrefabInstanceNode !== node && node.isChildOf(outMostPrefabInstanceNode) && !prefabUtils.getMountedRoot(node)) {
                console.warn('can\'t create prefabAsset from a prefabNode inside a prefabInstance');
                return null;
            }
        }

        if (!this.canBeMadeToPrefabAsset(node)) {
            return null;
        }

        // The source will be replaced only after the host acknowledges creation.
        const ret = prefabUtils.generatePrefabDataFromNode(node, prefabInfo?.instance
            ? copy => this.applyPropertyOverrides(copy)
            : undefined);
        if (!ret) return null;

        const refreshUuid = overwrite && existingUuid && this.assetToNodesMap.has(existingUuid) ? existingUuid : undefined;
        if (refreshUuid) (Service.Prefab as any)?.preserveUndoHistoryForPrefabReload?.(refreshUuid);
        let asset;
        try {
            asset = await rpc.request('assetManager', 'createAsset', [{
                target: targetUrl,
                content: ret.prefabData,
                overwrite,
                ...(expectedDigest ? { expectedDigest } : {}),
            }]);
        } finally {
            if (refreshUuid && !asset) (Service.Prefab as any)?.cancelPreserveUndoHistoryForPrefabReload?.(refreshUuid);
        }
        if (!asset) return null;
        const replacement = await this.replaceNewPrefabAssetWithClearedReference(node, asset.uuid, ret.clearedReference);
        if (replacement) {
            this.onNodeRemoved(node);
            this.checkToAddPrefabAssetMap(replacement);
        }
        return replacement;
    }

    /**
     *  应用被清理掉的引用数据
     * @param node 预制体实例节点
     * @param clearedReference 被清理掉的引用数据
     */
    public restoreClearedReference(node: Node, clearedReference: Record<string, any>, preserveConcurrentEdits = false) {
        const targetMap = {};
        Prefab._utils.generateTargetMap(node, targetMap, true);

        // 如果拖拽的是普通节点，还原引用后，要更新 propertyOverrides/targetOverride 信息
        // 如果拖拽的是预制体，由于数据已经存在，所以可以不用更新
        for (const fileID in clearedReference) {
            const data = clearedReference[fileID];
            const localIDs = [data.component];
            const comp = Prefab._utils.getTarget(localIDs, targetMap) as Component;
            if (comp) {
                if (preserveConcurrentEdits && !Object.is((comp as any)[data.path], data.value)) continue;
                // @ts-ignore 重新赋值
                comp[data.path] = data.value;
                // 更新 node 数据
                const node = comp.node;
                const index = comp.node.components.indexOf(comp);
                const opt: IChangeNodeOptions = {
                    propPath: `__comps__.${index}.${data.path}`,
                    type: NodeEventType.SET_PROPERTY,
                };
                // 这个方法会更新 propertyOverrides/targetOverride 信息
                this.onNodeChangedInGeneralMode(node, opt, Service.Editor.getRootNode());
            }
        }
    }
    /**
     * 更新预制体资源后,替换场景中的预制体实例,并还原被清理掉的引用数据
     * @param node 待替换的节点
     * @param prefabAsset 新的预制体资源 uuid
     * @param clearedReference 被清除的对外部节点的引用数据
     */
    public async replaceNewPrefabAssetWithClearedReference(node: Node, prefabAsset: string, clearedReference: Record<string, any>) {
        // 移除原来的 node,加载新的预制体作为子节点
        const parent = node.parent;
        if (parent) {
            prefabUtils.fireBeforeChangeMsg(parent);
            const index = node.getSiblingIndex();
            const prefab = await sceneUtils.loadAny<Prefab>(prefabAsset);
            const assetRootNode = instantiate(prefab);
            if (assetRootNode['_prefab'] && !assetRootNode['_prefab'].instance) {
                assetRootNode['_prefab'].instance = prefabUtils.createPrefabInstance();
            }
            if (node['_prefab'] && node['_prefab'].instance && assetRootNode['_prefab'] && assetRootNode['_prefab'].instance) {
                assetRootNode['_prefab'].instance.fileId = node['_prefab'].instance.fileId;
            }
            this.createReservedPropertyOverrides(assetRootNode);
            // 同步 PropertyOverrides
            this.syncPropertyOverrides(assetRootNode, Service.Editor.getRootNode() as Node);

            this.restoreClearedReference(assetRootNode, clearedReference);

            node.parent = null;
            parent.insertChild(assetRootNode, index);
            prefabUtils.fireChangeMsg(parent);
            return assetRootNode;
        }
        return null;
    }

    /**
     * 将一个 node 与一个 prefab 关联到一起
     * @param nodeUUID
     * @param {*} assetUuid 关联的资源
     */
    public async linkNodeWithPrefabAsset(nodeUUID: string | Node, assetUuid: string | any) {
        let node: Node | null = null;
        if (typeof nodeUUID === 'string') {
            node = nodeMgr.getNode(nodeUUID);
        } else {
            node = nodeUUID;
        }

        if (!node) {
            return false;
        }

        let asset: any = assetUuid;
        if (typeof assetUuid === 'string') {
            // asset = cce.prefabUtil.serialize.asAsset(assetUuid);
            asset = await sceneUtils.loadAny(assetUuid);
        }

        if (!asset) {
            console.error(`asset ${assetUuid} doesn't exist`);
            return false;
        }

        const assetRootNode = asset.data;
        if (!assetRootNode || !assetRootNode['_prefab']) {
            return;
        }

        prefabUtils.fireBeforeChangeMsg(node);

        // @ts-ignore
        let prefabInfo = node['_prefab'];
        if (!prefabInfo) {
            prefabInfo = new PrefabInfo();
            // @ts-ignore
            node['_prefab'] = prefabInfo;
        }

        prefabUtils.removePrefabAssetNodeInstanceCache(prefabInfo);
        if (!prefabInfo.instance) {
            const prefabInstance = prefabUtils.createPrefabInstance();

            // @ts-ignore
            const prefabInfo = node['_prefab'];
            if (prefabInfo) {
                // TBD 当 prefabInfo 是新建的时候，root 会为空
                prefabInstance.prefabRootNode = prefabInfo.root;
            }

            // @ts-ignore
            prefabInfo.instance = prefabInstance;
        } else {
            prefabUtils.removeMountedRootInfo(node);
        }

        // 当前根节点的 fileId 同步为 PrefabAsset 根节点的 fileId 后，再创建默认根节点的 PropertyOverride
        prefabInfo.fileId = assetRootNode['_prefab'].fileId;
        prefabInfo.root = node;
        const prefabInstance = prefabInfo?.instance;
        if (prefabInfo && prefabInstance) {
            this.createReservedPropertyOverrides(node);
            // 去掉身上的各种 override,以便重新加载时完全用 PrefabAsset 的数据
            prefabInstance.mountedChildren = [];
            this.removeModifiedPropertyOverrides(prefabInstance, prefabInfo.fileId);
        }

        // @ts-ignore
        prefabInfo.asset = asset;

        prefabUtils.fireChangeMsg(node);

        // 将 PrefabAsset 中的 PrefabInfo 同步到当前要 link 的节点上
        // 这里为了 Undo 能正常工作，不使用 softReload 的方式，需要注意处理好数据的一致性
        this.syncPrefabInfo(assetRootNode, node, node);

        // syncPrefabInfo may overwrite prefabInfo.asset with a null/uninitialized
        // value from the asset root node's _prefab.asset. Re-ensure the correct
        // reference on the root and propagate to children that syncPrefabInfo may
        // have skipped (e.g. when mounted children cause a structure mismatch).
        this.ensurePrefabAssetOnTree(node, asset);

        this.checkToAddPrefabAssetMap(node);

        return true;
    }

    /**
     * 把嵌套预制体的 PropertyOverrides 信息更新到新的预制体实例上
     * @param prefabNode 待同步的预制体节点
     * @param rootNode 带有所有预制体实例信息的根节点
     */
    public syncPropertyOverrides(prefabNode: Node, rootNode: Node) {
        // collectInstanceOfRoot
        const roots: Node[] = [];
        prefabUtils.findOutmostPrefabInstanceNodes(rootNode as Node, roots);

        if (roots.length > 0) {
            // collectInstanceOfPrefab
            const instanceNodes = new Map();
            prefabNode.walk((child: any) => {
                if (child['_prefab'] && child['_prefab'].instance) {
                    instanceNodes.set(child['_prefab'].instance.fileId, child);
                }
            });

            // sync property overrides
            for (let index = roots.length - 1; index >= 0; index--) {
                // @ts-ignore
                const prefabInfo = roots[index]['_prefab'];
                const instanceFileId = prefabInfo?.instance?.fileId;
                // @ts-ignore
                const targetFileId = prefabNode['_prefab'].instance?.fileId;
                if (instanceNodes.has(instanceFileId) && prefabInfo?.instance && prefabInfo.instance.propertyOverrides) {
                    // @ts-ignore
                    const targetPropOverrides = prefabNode['_prefab'].instance.propertyOverrides;
                    prefabInfo.instance.propertyOverrides.forEach((props: PropertyOverrideInfo) => {
                        // 部分保留属性不需要重复处理
                        if (!this.isReservedPropertyOverrides(props, prefabInfo.fileId)) {
                            targetPropOverrides.push(props);
                            // @ts-ignore
                            if (instanceFileId !== targetFileId && instanceFileId && props.targetInfo?.localID[0] !== instanceFileId) {
                                props.targetInfo?.localID.unshift(instanceFileId);
                            }
                        }
                    });
                }
            }
            // 需要更新属性
            const targetMap = {};
            Prefab._utils.generateTargetMap(prefabNode, targetMap, true);
            // @ts-ignore
            Prefab._utils.applyPropertyOverrides(prefabNode, prefabNode['_prefab'].instance.propertyOverrides, targetMap);
        }
    }

    // 将 PrefabAsset 中的 Prefab 信息同步到当前的节点上
    public syncPrefabInfo(assetNode: Node, dstNode: Node, rootNode: Node) {
        if (!assetNode || !dstNode || !rootNode) {
            return;
        }

        // @ts-ignore member access
        const srcPrefabInfo = assetNode['_prefab'];

        if (!srcPrefabInfo) {
            return;
        }

        prefabUtils.fireBeforeChangeMsg(dstNode);

        // @ts-ignore member access
        if (!dstNode['_prefab']) {
            // @ts-ignore member access
            dstNode['_prefab'] = new PrefabInfo();
        }

        // @ts-ignore member access
        const dstPrefabInfo = dstNode['_prefab'];

        if (!dstPrefabInfo) {
            return;
        }

        // 嵌套的 prefab 子节点只需要同步一下新的 asset 和 prefabRootNode 就好了
        if (dstPrefabInfo.instance && dstNode !== rootNode) {
            dstPrefabInfo.asset = srcPrefabInfo.asset;
            dstPrefabInfo.instance.prefabRootNode = rootNode;
            prefabUtils.fireChangeMsg(dstNode);
            return;
        }

        dstPrefabInfo.fileId = srcPrefabInfo.fileId;
        dstPrefabInfo.asset = srcPrefabInfo.asset;
        dstPrefabInfo.root = rootNode;

        if (assetNode.components.length !== dstNode.components.length) {
            console.error('Prefab Component doesn\'t match');
            return;
        }

        // copy component fileID
        for (let i = 0; i < assetNode.components.length; i++) {
            const srcComp = assetNode.components[i];
            const dstComp = dstNode.components[i];
            if (srcComp && srcComp.__prefab && dstComp) {
                if (!dstComp.__prefab) {
                    dstComp.__prefab = new CompPrefabInfo();
                }

                dstComp.__prefab!.fileId = srcComp.__prefab.fileId;
            }
        }

        prefabUtils.fireChangeMsg(dstNode);

        // 需要剔除掉私有 Node 的影响
        // 并且假设除去私有节点后，children 顺序和原来一致
        const dstChildren: Node[] = [];
        dstNode.children.forEach((child) => {
            // 去掉不显示的节点
            if (child.objFlags & CCObject.Flags.HideInHierarchy) {
                return;
            }

            dstChildren.push(child);
        });

        if (assetNode.children.length !== dstChildren.length) {
            console.error('Prefab Node doesn\'t match');
            return;
        }

        for (let i = 0; i < assetNode.children.length; i++) {
            const srcChildNode = assetNode.children[i];
            const dstChildNode = dstChildren[i];
            this.syncPrefabInfo(srcChildNode, dstChildNode, rootNode);
        }
    }

    private ensurePrefabAssetOnTree(node: Node, asset: any): void {
        // @ts-ignore member access
        const prefabInfo = node['_prefab'];
        if (prefabInfo && !prefabInfo.asset) {
            prefabInfo.asset = asset;
        }

        for (const child of node.children ?? []) {
            // @ts-ignore member access
            const childPrefab = child['_prefab'];
            if (!childPrefab) {
                continue;
            }
            if (childPrefab.instance) {
                continue;
            }
            this.ensurePrefabAssetOnTree(child, asset);
        }
    }

    public createReservedPropertyOverrides(node: Node) {
        // @ts-ignore
        const prefabInfo = node['_prefab'];

        const prefabInstance = prefabInfo?.instance;

        if (!prefabInfo || !prefabInstance) {
            return;
        }

        for (let i = 0; i < RootReservedProperty.length; i++) {
            const localID = [prefabInfo.fileId];
            const propPath = [RootReservedProperty[i]];
            const propValue = (node as any)[RootReservedProperty[i]];
            const propOverride = prefabUtils.getPropertyOverride(prefabInstance, localID, propPath);
            propOverride.value = propValue;
        }
    }

    public revertPropertyOverride(propOverride: Prefab._utils.PropertyOverrideInfo, curNodeTargetMap: any, assetTargetMap: any) {
        if (!propOverride || !propOverride.targetInfo) {
            return false;
        }

        const targetInfo = propOverride.targetInfo;
        const assetTarget = Prefab._utils.getTarget(targetInfo.localID, assetTargetMap);
        const curTarget = Prefab._utils.getTarget(targetInfo.localID, curNodeTargetMap);
        if (!assetTarget || !curTarget) {
            // Can't find target
            return false;
        }

        let node: Node | null = null;
        if (curTarget instanceof Node) {
            node = curTarget;
        } else if (curTarget instanceof Component) {
            node = curTarget.node;
        }

        if (!node) {
            return false;
        }

        let assetTargetPropOwner: any = assetTarget;

        let curTargetPropOwner: any = curTarget;
        let curTargetPropOwnerParent: any = curTarget; // 用于记录最后数组所在的object
        let targetPropOwnerName = '';
        const propertyPath = propOverride.propertyPath.slice();
        if (propertyPath.length > 0) {
            const targetPropName = propertyPath.pop();

            if (!targetPropName) {
                return false;
            }

            for (let i = 0; i < propertyPath.length; i++) {
                const propName = propertyPath[i];
                targetPropOwnerName = propName;
                assetTargetPropOwner = assetTargetPropOwner[propName];

                curTargetPropOwnerParent = curTargetPropOwner;
                curTargetPropOwner = curTargetPropOwner[propName];
            }

            prefabUtils.fireBeforeChangeMsg(node);

            curTargetPropOwner[targetPropName] = assetTargetPropOwner[targetPropName];

            // 如果是改数组元素，需要重新赋值一下自己以触发 setter
            if (Array.isArray(curTargetPropOwner) && curTargetPropOwnerParent && targetPropOwnerName) {
                curTargetPropOwnerParent[targetPropOwnerName] = curTargetPropOwner;
            }

            prefabUtils.fireChangeMsg(node);
        } else {
            console.warn('property path is empty');
        }

        return true;
    }

    /**
     * 还原一个 PrefabInstance 的数据为它所关联的 PrefabAsset
     * @param nodeUUID node
     */
    public async revertPrefab(nodeUUID: Node | string) {
        let node: Node | null = null;
        if (typeof nodeUUID === 'string') {
            node = nodeMgr.getNode(nodeUUID);
        } else {
            node = nodeUUID;
        }

        if (!node) {
            return false;
        }

        // @ts-ignore
        const prefabInfo = node['_prefab'];

        const prefabInstance = prefabInfo?.instance;

        if (!prefabInstance || !prefabInfo?.asset) {
            return false;
        }

        const assetRootNode = instantiate(prefabInfo.asset);

        if (!assetRootNode) {
            return false;
        }

        // @ts-ignore
        const curNodePrefabInfo = node['_prefab'];
        // @ts-ignore
        const assetRootNodePrefabInfo = assetRootNode['_prefab'];
        if (!curNodePrefabInfo || !assetRootNodePrefabInfo) {
            return false;
        }

        const assetTargetMap = {};
        const curNodeTargetMap = {};

        Prefab._utils.generateTargetMap(assetRootNode, assetTargetMap, true);
        Prefab._utils.generateTargetMap(node, curNodeTargetMap, true);

        prefabUtils.fireBeforeChangeMsg(node);

        const reservedPropertyOverrides = [];
        for (let i = 0; i < prefabInstance.propertyOverrides.length; i++) {
            const propOverride = prefabInstance.propertyOverrides[i];
            if (this.isReservedPropertyOverrides(propOverride, prefabInfo.fileId)) {
                reservedPropertyOverrides.push(propOverride);
            } else {
                this.revertPropertyOverride(propOverride, curNodeTargetMap, assetTargetMap);
            }
        }

        prefabInstance.propertyOverrides = reservedPropertyOverrides;

        // 去掉额外添加的节点
        this.isRemovingMountedChildren = true; // 用于防止下面移除子节点时去更新mountedChildren里的数据
        for (let i = 0; i < prefabInstance.mountedChildren.length; i++) {
            const addedChildInfo = prefabInstance.mountedChildren[i];
            for (let j = 0; j < addedChildInfo.nodes.length; j++) {
                addedChildInfo.nodes[j].setParent(null);
            }
        }
        prefabInstance.mountedChildren = [];
        this.isRemovingMountedChildren = false;

        componentOperation.isRemovingMountedComponents = true;
        for (let i = 0; i < prefabInstance.mountedComponents.length; i++) {
            const mountedCompInfo = prefabInstance.mountedComponents[i];
            // 逆序，避免组件间有依赖关系导致报错
            const length = mountedCompInfo.components.length;
            for (let j = length - 1; j >= 0; j--) {
                const comp = mountedCompInfo.components[j];
                if (comp && comp.node) {
                    comp.node.removeComponent(comp);
                }
            }
        }
        // 需要立刻执行 removeComponent 操作，否则会延迟到下一帧
        cc.Object._deferredDestroy();
        prefabInstance.mountedComponents = [];
        componentOperation.isRemovingMountedComponents = false;

        componentOperation.isRevertingRemovedComponents = true;
        for (let i = 0; i < prefabInstance.removedComponents.length; i++) {
            const targetInfo = prefabInstance.removedComponents[i];
            const targetCompInAsset = Prefab._utils.getTarget(targetInfo.localID, assetTargetMap) as Component;
            if (!targetCompInAsset) {
                continue;
            }

            const nodeLocalID = targetInfo.localID.slice();
            nodeLocalID.pop();
            // @ts-ignore
            nodeLocalID.push(targetCompInAsset.node['_prefab']?.fileId);
            const compNode = Prefab._utils.getTarget(nodeLocalID, curNodeTargetMap) as Node;
            await componentOperation.cloneComponentToNode(compNode, targetCompInAsset);
        }
        prefabInstance.removedComponents = [];
        componentOperation.isRevertingRemovedComponents = false;
        prefabUtils.fireChangeMsg(node);

        // 因为现在恢复的是私有变量，没有触发 setter，所以暂时只能 softReload 来保证效果正确
        await Service.Editor.reload({ preserveUndoHistory: true });

        return true;
    }

    public removePrefabInfoFromNode(node: Node, removeNested?: boolean) {
        node.children.forEach((child: Node) => {
            // @ts-ignore
            const childPrefabInstance = child['_prefab']?.instance;
            if (childPrefabInstance) {
                // 判断嵌套的 PrefabInstance 是否需要移除
                if (removeNested) {
                    this.removePrefabInfoFromNode(child, removeNested);
                }
            } else {
                this.removePrefabInfoFromNode(child, removeNested);
            }
        });

        prefabUtils.removePrefabInfo(node);
    }

    public removePrefabInfoFromInstanceNode(node: Node, removeNested?: boolean): boolean {
        // @ts-ignore
        const prefabInfo = node['_prefab'];

        if (!prefabInfo) {
            return false;
        }

        const prefabInstance = prefabInfo.instance;
        // 正常情况下只能在 PrefabInstance 上使用 unWrap
        // 如果资源丢失，也可以解除关系
        if (prefabInstance || !prefabInfo.asset) {
            // 移除 mountedRoot 信息
            prefabUtils.removeMountedRootInfo(node);

            // remove prefabInfo
            prefabUtils.walkNode(node, (target, isChild) => {
                // skip root
                if (!isChild) {
                    return false;
                }
                // @ts-ignore
                const targetPrefabInfo = target['_prefab'];
                if (!targetPrefabInfo) {
                    return true;
                }
                const targetPrefabInstance = targetPrefabInfo.instance;
                if (targetPrefabInstance || !targetPrefabInfo.asset) {
                    if (targetPrefabInstance && targetPrefabInstance.prefabRootNode === node) {
                        // 去掉子节点中的 PrefabInstance 的 prefabRootNode 对这个节点的指向
                        targetPrefabInstance.prefabRootNode = undefined;
                        prefabUtils.fireChangeMsg(target);
                    }
                    if (removeNested) {
                        this.removePrefabInfoFromInstanceNode(target, removeNested);
                        return true;
                    } else {
                        return true;
                    }
                } else {
                    prefabUtils.removePrefabInfo(target);
                }

                return false;
            });

            prefabUtils.removePrefabInfo(node);
            return true;
        }
        return false;
    }

    /**
     * 解除 PrefabInstance 对 PrefabAsset 的关联
     * @param nodeUUID 节点或节点的 UUID
     * @param removeNested 是否递归的解除子节点 PrefabInstance
     */
    public unWrapPrefabInstance(nodeUUID: string | Node, removeNested?: boolean): boolean {
        let node: Node | null = null;
        if (typeof nodeUUID === 'string') {
            node = nodeMgr.getNode(nodeUUID);
        } else {
            node = nodeUUID;
        }

        if (!node) {
            return false;
        }

        if (Service.Editor?.getCurrentEditorType?.() === 'prefab') {
            return this.unWrapPrefabInstanceInPrefabMode(node, removeNested);
        }

        return this.unWrapPrefabInstanceInSceneMode(node, removeNested);
    }

    /**
     * Shared helper: sink outer PrefabInstance overrides targeting kept nested instances
     * (`localID[0]` in `topKeptInstByOldId`) down into each kept nested `PrefabInstance`
     * before the outer `PrefabInstance` is stripped (`removeNested === false`).
     */
    private sinkOuterOverridesToKeptInstances(
        outerInstance: PrefabInstance | undefined,
        unpackedNode: Node,
        isPlainAfterUnpack: (obj: Node | Component) => boolean,
        topKeptInstByOldId: ReadonlyMap<string, Node>,
        keptInstOldToNewId: ReadonlyMap<string, string>,
        ownerRootNode: Node | undefined,
    ): void {
        if (!outerInstance || topKeptInstByOldId.size === 0) return;

        const remapRemaining = (remaining: readonly string[]): string[] =>
            remaining.map((seg, idx) => (idx < remaining.length - 1 ? (keptInstOldToNewId.get(seg) ?? seg) : seg));

        const sameArray = (a: readonly string[] | undefined, b: readonly string[] | undefined): boolean =>
            Boolean(a && b && a.length === b.length && a.every((v, i) => v === b[i]));

        const targetsPlainAfterUnpack = (lid: readonly string[]): boolean => {
            const live = prefabUtils.getTarget([...lid], unpackedNode);
            return Boolean(live && isPlainAfterUnpack(live));
        };

        // 1) propertyOverrides
        for (const po of outerInstance.propertyOverrides ?? []) {
            const lid = po?.targetInfo?.localID;
            if (!lid || lid.length < 2) continue;
            if (targetsPlainAfterUnpack(lid)) continue;
            const keptNode = topKeptInstByOldId.get(lid[0]);
            // @ts-ignore
            const keptInst = keptNode?.['_prefab']?.instance as PrefabInstance | undefined;
            if (!keptInst) continue;
            const rem = remapRemaining(lid.slice(1));
            const list = keptInst.propertyOverrides ?? (keptInst.propertyOverrides = []);
            const existing = list.find(
                item => sameArray(item?.targetInfo?.localID, rem) && sameArray(item?.propertyPath, po.propertyPath),
            );
            if (existing) {
                existing.value = po.value;
            } else {
                const cloned = new PropertyOverrideInfo();
                const ti = new TargetInfo();
                ti.localID = rem;
                cloned.targetInfo = ti;
                cloned.propertyPath = [...(po.propertyPath ?? [])];
                cloned.value = po.value;
                list.push(cloned);
            }
        }

        // 2) mountedChildren
        for (const mc of outerInstance.mountedChildren ?? []) {
            const lid = mc?.targetInfo?.localID;
            if (!lid || lid.length < 2) continue;
            if (targetsPlainAfterUnpack(lid)) continue;
            const keptNode = topKeptInstByOldId.get(lid[0]);
            // @ts-ignore
            const keptInst = keptNode?.['_prefab']?.instance as PrefabInstance | undefined;
            if (!keptInst) continue;
            const rem = remapRemaining(lid.slice(1));
            const list = keptInst.mountedChildren ?? (keptInst.mountedChildren = []);
            let dest = list.find(item => sameArray(item?.targetInfo?.localID, rem));
            if (!dest) {
                dest = new MountedChildrenInfo();
                const ti = new TargetInfo();
                ti.localID = rem;
                dest.targetInfo = ti;
                dest.nodes = [];
                list.push(dest);
            }
            for (const mNode of mc.nodes ?? []) {
                if (!mNode) continue;
                if (!dest.nodes.includes(mNode)) {
                    dest.nodes.push(mNode);
                }
                prefabUtils.setMountedRoot(mNode, ownerRootNode);
            }
        }

        // 3) mountedComponents
        for (const mc of outerInstance.mountedComponents ?? []) {
            const lid = mc?.targetInfo?.localID;
            if (!lid || lid.length < 2) continue;
            if (targetsPlainAfterUnpack(lid)) continue;
            const keptNode = topKeptInstByOldId.get(lid[0]);
            // @ts-ignore
            const keptInst = keptNode?.['_prefab']?.instance as PrefabInstance | undefined;
            if (!keptInst) continue;
            const rem = remapRemaining(lid.slice(1));
            const list = keptInst.mountedComponents ?? (keptInst.mountedComponents = []);
            let dest = list.find(item => sameArray(item?.targetInfo?.localID, rem));
            if (!dest) {
                dest = new MountedComponentsInfo();
                const ti = new TargetInfo();
                ti.localID = rem;
                dest.targetInfo = ti;
                dest.components = [];
                list.push(dest);
            }
            for (const mComp of mc.components ?? []) {
                if (mComp && !dest.components.includes(mComp)) {
                    dest.components.push(mComp);
                }
            }
        }

        // 4) removedComponents
        for (const rc of outerInstance.removedComponents ?? []) {
            const lid = rc?.localID;
            if (!lid || lid.length < 2) continue;
            if (targetsPlainAfterUnpack(lid)) continue;
            const keptNode = topKeptInstByOldId.get(lid[0]);
            // @ts-ignore
            const keptInst = keptNode?.['_prefab']?.instance as PrefabInstance | undefined;
            if (!keptInst) continue;
            const rem = remapRemaining(lid.slice(1));
            const list = keptInst.removedComponents ?? (keptInst.removedComponents = []);
            if (!list.some(item => sameArray(item?.localID, rem))) {
                const ti = new TargetInfo();
                ti.localID = rem;
                list.push(ti);
            }
        }
    }

    /**
     * Shared helper: rewrite `rootTargetOverrides` referencing `node` (being unpacked)
     * BEFORE stripping `node._prefab.instance`.
     */
    private rewriteTargetOverridesForUnpack(
        rootTargetOverrides: TargetOverrideInfo[] | undefined,
        node: Node,
        isDirectPlainAfterUnpack: (obj: Node | Component) => boolean,
        topKeptInstByOldId: ReadonlyMap<string, Node>,
        keptInstOldToNewId: ReadonlyMap<string, string>,
    ): void {
        if (!rootTargetOverrides || rootTargetOverrides.length === 0) return;
        const remapKeptTail = (tail: readonly string[]): string[] =>
            tail.map((seg, idx) => (idx < tail.length - 1 ? (keptInstOldToNewId.get(seg) ?? seg) : seg));

        for (let i = rootTargetOverrides.length - 1; i >= 0; i--) {
            const to = rootTargetOverrides[i];
            if (!to) continue;

            // 1) Outgoing ref from inside the unpacked instance
            if (to.source === node && to.sourceInfo?.localID?.length) {
                const liveSource = prefabUtils.getTarget(to.sourceInfo.localID, node);
                if (liveSource) {
                    if (isDirectPlainAfterUnpack(liveSource)) {
                        to.source = liveSource;
                        to.sourceInfo = null;
                    } else if (to.sourceInfo.localID.length >= 2 && topKeptInstByOldId.has(to.sourceInfo.localID[0])) {
                        to.source = topKeptInstByOldId.get(to.sourceInfo.localID[0])!;
                        to.sourceInfo.localID = remapKeptTail(to.sourceInfo.localID.slice(1));
                    }
                }
            }

            // 2) Incoming ref targeting inside the unpacked instance
            if (to.target === node && to.targetInfo?.localID?.length) {
                const liveTarget = prefabUtils.getTarget(to.targetInfo.localID, node);
                if (liveTarget) {
                    if (isDirectPlainAfterUnpack(liveTarget)) {
                        if (to.sourceInfo && to.source instanceof Node) {
                            // Engine applyTargetOverrides skips entries with !targetInfo, so promote
                            // instance-internal source -> plain target into a PropertyOverrideInfo on source's PrefabInstance.
                            // @ts-ignore
                            const srcInst = to.source['_prefab']?.instance as PrefabInstance | undefined;
                            if (srcInst) {
                                const propOverrides = srcInst.propertyOverrides ?? (srcInst.propertyOverrides = []);
                                const propOverride = new PropertyOverrideInfo();
                                const srcTargetInfo = new TargetInfo();
                                srcTargetInfo.localID = [...to.sourceInfo.localID];
                                propOverride.targetInfo = srcTargetInfo;
                                propOverride.propertyPath = [...to.propertyPath];
                                propOverride.value = liveTarget;
                                propOverrides.push(propOverride);
                            }
                        }
                        rootTargetOverrides.splice(i, 1);
                    } else if (to.targetInfo.localID.length >= 2 && topKeptInstByOldId.has(to.targetInfo.localID[0])) {
                        to.target = topKeptInstByOldId.get(to.targetInfo.localID[0])!;
                        to.targetInfo.localID = remapKeptTail(to.targetInfo.localID.slice(1));
                    }
                }
            }
        }
    }

    private unWrapPrefabInstanceInSceneMode(node: Node, removeNested?: boolean): boolean {
        // @ts-ignore
        const prefabInfo = node['_prefab'];
        if (!prefabInfo) {
            return false;
        }
        if (!prefabInfo.instance && prefabInfo.asset) {
            return false;
        }

        // Locate the scene root (for scene-level targetOverrides & sibling instance fileId collection).
        let sceneRoot: Node | undefined = Service.Editor?.getRootNode?.() as Node | undefined;
        if (!sceneRoot) {
            let cur: Node | null = node;
            while (cur?.parent) cur = cur.parent;
            sceneRoot = cur ?? undefined;
        }

        const instFileId = typeof prefabInfo.instance?.fileId === 'string' ? prefabInfo.instance.fileId : '';
        const hasDeterministicSeed = instFileId.length > 0;

        const ownerRoots = new Set<Node>([node]);
        const keptNestedInstChains = new Map<Node, string[]>();
        const topKeptInstByOldId = new Map<string, Node>();
        const outerMountedInstances = new Set<Node>();
        const mountedOnKeptNodesToStrip = new Set<Node>();
        const mountedOnKeptCompsToStrip = new Set<Component>();
        const outerMountedComps = new Set<Component>();
        for (const mc of prefabInfo.instance?.mountedComponents ?? []) {
            for (const comp of mc?.components ?? []) {
                if (comp) outerMountedComps.add(comp);
            }
        }

        const captureMountedInKept = (keptInstNode: Node, keptScopeChain: string[]) => {
            // @ts-ignore
            const keptInst = keptInstNode['_prefab']?.instance as PrefabInstance | undefined;
            if (!keptInst) return;
            const walkMounted = (cur: Node, mountScope: string[]) => {
                // @ts-ignore
                const curPrefab = cur['_prefab'];
                if (!curPrefab) return;
                if (curPrefab.instance) {
                    const nestedId = typeof curPrefab.instance.fileId === 'string' ? curPrefab.instance.fileId : '';
                    const nextScope = (mountScope.length > 0 && nestedId) ? [...mountScope, nestedId] : [];
                    keptNestedInstChains.set(cur, nextScope);
                    captureMountedInKept(cur, nextScope);
                    return;
                }
                if (curPrefab.root && !ownerRoots.has(curPrefab.root)) return;
                mountedOnKeptNodesToStrip.add(cur);
                for (const comp of cur.components ?? []) {
                    if (comp && !outerMountedComps.has(comp)) mountedOnKeptCompsToStrip.add(comp);
                }
                for (const child of cur.children ?? []) {
                    walkMounted(child, mountScope);
                }
            };
            for (const mc of keptInst.mountedChildren ?? []) {
                for (const mNode of mc?.nodes ?? []) {
                    if (!mNode) continue;
                    // @ts-ignore
                    const mPrefab = mNode['_prefab'];
                    const mOwner = mPrefab?.instance ? mPrefab.instance.prefabRootNode : mPrefab?.root;
                    if (mOwner && ownerRoots.has(mOwner)) {
                        walkMounted(mNode, keptScopeChain);
                    }
                }
            }
            for (const mc of keptInst.mountedComponents ?? []) {
                for (const mComp of mc?.components ?? []) {
                    if (mComp && !outerMountedComps.has(mComp)) {
                        mountedOnKeptCompsToStrip.add(mComp);
                    }
                }
            }
        };

        if (!removeNested) {
            const scanKept = (cur: Node, isRoot: boolean, scopeChain: string[]) => {
                // @ts-ignore
                const curPrefab = cur['_prefab'];
                if (!curPrefab) return;
                if (!isRoot && curPrefab.instance) {
                    const inst = curPrefab.instance as PrefabInstance;
                    const parentRoot = inst.prefabRootNode;
                    if (!parentRoot || !ownerRoots.has(parentRoot)) {
                        outerMountedInstances.add(cur);
                        return;
                    }
                    const innerId = typeof inst.fileId === 'string' ? inst.fileId : '';
                    const nextScope = (scopeChain.length > 0 && innerId) ? [...scopeChain, innerId] : [];
                    keptNestedInstChains.set(cur, nextScope);
                    if (innerId) topKeptInstByOldId.set(innerId, cur);
                    captureMountedInKept(cur, nextScope);
                    return;
                }
                if (!isRoot && curPrefab.root && !ownerRoots.has(curPrefab.root)) {
                    return;
                }
                for (const child of cur.children ?? []) {
                    scanKept(child, false, scopeChain);
                }
            };
            scanKept(node, true, hasDeterministicSeed ? [instFileId] : []);
        }

        // Collect existing instance fileIds in the scene outside `node` and `keptNestedInstChains`.
        const usedFileIds = new Set<string>();
        const collectSceneInstIds = (cur: Node) => {
            // @ts-ignore
            const curPrefab = cur['_prefab'];
            if (curPrefab?.instance?.fileId && cur !== node && !keptNestedInstChains.has(cur)) {
                usedFileIds.add(curPrefab.instance.fileId);
            }
            if (curPrefab?.instance) {
                for (const mc of curPrefab.instance.mountedChildren ?? []) {
                    for (const mNode of mc?.nodes ?? []) {
                        if (mNode) collectSceneInstIds(mNode);
                    }
                }
                return;
            }
            for (const child of cur.children ?? []) {
                collectSceneInstIds(child);
            }
        };
        if (sceneRoot) {
            collectSceneInstIds(sceneRoot);
        }

        const keptInstNewId = new Map<Node, string>();
        const keptInstOldToNewId = new Map<string, string>();
        for (const [instNode, chain] of keptNestedInstChains) {
            // @ts-ignore
            const oldId = instNode['_prefab']?.instance?.fileId as string | undefined;
            let assigned: string | undefined;
            if (hasDeterministicSeed && chain.length >= 2) {
                const cand = foldUnpackedChainLeft(chain);
                if (cand && !usedFileIds.has(cand)) {
                    assigned = cand;
                } else if (cand) {
                    console.warn(`[tscene] Deterministic unpack fileId collision for chain [${chain.join('/')}]; falling back to fresh UUID.`);
                }
            }
            while (!assigned || usedFileIds.has(assigned)) {
                assigned = prefabUtils.generateUUID();
            }
            usedFileIds.add(assigned);
            keptInstNewId.set(instNode, assigned);
            if (oldId && !keptInstOldToNewId.has(oldId)) {
                keptInstOldToNewId.set(oldId, assigned);
            }
        }

        // Rewrite scene-level targetOverrides referencing `node`.
        // @ts-ignore
        const sceneTargetOverrides = sceneRoot?.['_prefab']?.targetOverrides as TargetOverrideInfo[] | undefined;
        const isPlainAfterSceneUnpack = (obj: Node | Component): boolean => {
            const targetNode = obj instanceof Component ? obj.node : obj;
            if (!targetNode) return true;
            if (keptNestedInstChains.has(targetNode) && !(obj instanceof Component)) return true;
            // Walk up from targetNode to `node`; if we cross a kept nested instance (other than targetNode itself
            // when obj is a Node), the object remains inside that kept nested PrefabInstance.
            let cur: Node | null = obj instanceof Component ? targetNode : targetNode.parent;
            while (cur && cur !== node) {
                // @ts-ignore
                if (cur['_prefab']?.instance && (keptNestedInstChains.has(cur) || outerMountedInstances.has(cur))) {
                    return obj instanceof Component
                        ? (mountedOnKeptCompsToStrip.has(obj) || outerMountedComps.has(obj))
                        : mountedOnKeptNodesToStrip.has(targetNode);
                }
                cur = cur.parent;
            }
            return true;
        };
        this.rewriteTargetOverridesForUnpack(
            sceneTargetOverrides,
            node,
            isPlainAfterSceneUnpack,
            topKeptInstByOldId,
            keptInstOldToNewId,
        );

        // Sink outer overrides targeting kept nested instances before stripping `node._prefab.instance`.
        if (!removeNested) {
            this.sinkOuterOverridesToKeptInstances(
                prefabInfo.instance,
                node,
                isPlainAfterSceneUnpack,
                topKeptInstByOldId,
                keptInstOldToNewId,
                undefined,
            );
        }

        const removed = this.removePrefabInfoFromInstanceNode(node, removeNested);
        if (!removed) return false;

        // Strip stale _prefab on objects that the unpacked prefab had mounted onto kept nested instances.
        for (const mNode of mountedOnKeptNodesToStrip) {
            prefabUtils.removePrefabInfo(mNode);
        }
        for (const mComp of mountedOnKeptCompsToStrip) {
            mComp.__prefab = null;
        }

        // Apply deterministic non-colliding instance.fileIds on all kept nested instances.
        for (const [instNode, newId] of keptInstNewId) {
            // @ts-ignore
            const keptInst = instNode['_prefab']?.instance as PrefabInstance | undefined;
            if (keptInst) {
                keptInst.fileId = newId;
                keptInst.prefabRootNode = undefined;
                prefabUtils.fireChangeMsg(instNode);
            }
        }
        return true;
    }

    // 在 Prefab 编辑模式下不能移除 prefabInfo，只需要移除 instance
    public unWrapPrefabInstanceInPrefabMode(nodeUUID: string | Node, removeNested?: boolean): boolean {
        let node: Node | null = null;
        if (typeof nodeUUID === 'string') {
            node = nodeMgr.getNode(nodeUUID);
        } else {
            node = nodeUUID;
        }

        if (!node) {
            return false;
        }

        // @ts-ignore
        const prefabInfo = node['_prefab'];
        if (!prefabInfo) {
            return false;
        }

        let rootNode: Node | undefined = node;

        const mountedRoot = prefabUtils.getMountedRoot(node);
        if (mountedRoot) {
            // mounted 的 prefab 节点需要把 root 设置为当前 prefab 的根节点
            rootNode = Service.Editor.getRootNode() as Node;
        } else {
            // @ts-ignore private member access
            if (node.parent && node.parent['_prefab']) {
                // @ts-ignore private member access
                rootNode = node.parent['_prefab'].root;
            }
        }

        if (!rootNode) {
            return false;
        }

        // @ts-ignore
        const rootPrefabInfo = rootNode['_prefab'];
        if (!rootPrefabInfo) {
            return false;
        }

        // 正常情况下只能在 PrefabInstance 上使用 unWrap
        // 如果资源丢失，也可以解除关系
        if (!prefabInfo.instance && prefabInfo.asset) {
            return false;
        }

        const instFileId = typeof prefabInfo.instance?.fileId === 'string' ? prefabInfo.instance.fileId : '';
        const hasDeterministicSeed = instFileId.length > 0;

        // Pre-strip capture: partition objects into:
        // 1) ownedNodeChains / ownedCompChains: objects owned by the unpacked instance(s) -> deterministic H(scopeChain, oldId)
        // 2) preserveNodeIds / preserveCompIds / outerMountedInstances: objects owned by outer prefab -> preserve verbatim
        // 3) keptNestedInstChains / mountedOnKeptNested*: kept nested instances & objects mounted onto them by the unpacked prefab
        const ownerChainByRoot = new Map<Node, string[]>();
        const mountedCompOwnerChain = new Map<Component, string[] | null>();
        const ownedNodeChains = new Map<Node, string[]>();
        const ownedCompChains = new Map<Component, string[]>();
        const preserveNodeIds = new Map<Node, string>();
        const preserveCompIds = new Map<Component, string>();
        const outerMountedInstances = new Set<Node>();
        const keptNestedInstChains = new Map<Node, string[]>();
        const topKeptInstByOldId = new Map<string, Node>();
        const mountedOnKeptNestedNodes = new Map<Node, string[]>();
        const mountedOnKeptNestedComps = new Map<Component, string[]>();

        const recordMountedComps = (inst: PrefabInstance | undefined, scopeChain: string[] | null) => {
            if (!inst?.mountedComponents) return;
            for (const mc of inst.mountedComponents) {
                if (!mc?.components) continue;
                for (const comp of mc.components) {
                    if (comp && !mountedCompOwnerChain.has(comp)) {
                        mountedCompOwnerChain.set(comp, scopeChain);
                    }
                }
            }
        };

        const capturePreservedSubtree = (cur: Node) => {
            // @ts-ignore
            const curPrefab = cur['_prefab'];
            if (curPrefab?.instance) {
                outerMountedInstances.add(cur);
                return;
            }
            if (curPrefab?.fileId) {
                preserveNodeIds.set(cur, curPrefab.fileId);
            }
            for (const comp of cur.components ?? []) {
                if (comp?.__prefab?.fileId) {
                    preserveCompIds.set(comp, comp.__prefab.fileId);
                }
            }
            for (const child of cur.children ?? []) {
                capturePreservedSubtree(child);
            }
        };

        const captureCompChains = (cur: Node, scopeChain: string[], into: Map<Component, string[]>) => {
            for (const comp of cur.components ?? []) {
                const cid = comp?.__prefab?.fileId;
                if (!cid) continue;
                if (mountedCompOwnerChain.has(comp)) {
                    const mcChain = mountedCompOwnerChain.get(comp);
                    if (mcChain === null) {
                        preserveCompIds.set(comp, cid);
                    } else if (mcChain && mcChain.length > 0) {
                        into.set(comp, [...mcChain, cid]);
                    }
                } else if (scopeChain.length > 0) {
                    into.set(comp, [...scopeChain, cid]);
                }
            }
        };

        // TargetMap-aligned chain capture for objects mounted onto a kept nested instance (`removeNested=false`):
        // `keptScopeChain` ALREADY includes the kept nested instance's `innerInstId`, matching `generateTargetMap`
        // and `decode.ts` (`[f_inst_b, f_inst_c, f_mp] -> H(H(f_inst_b, f_inst_c), f_mp)`).
        const captureMountedOnKeptSubtree = (cur: Node, keptScopeChain: string[]) => {
            // @ts-ignore
            const curPrefab = cur['_prefab'];
            if (!curPrefab) return;
            if (curPrefab.instance) {
                const nestedInstId = typeof curPrefab.instance.fileId === 'string' ? curPrefab.instance.fileId : '';
                const nextScope = (keptScopeChain.length > 0 && nestedInstId)
                    ? [...keptScopeChain, nestedInstId]
                    : [];
                keptNestedInstChains.set(cur, nextScope);
                captureKeptNestedInstanceMounts(cur, nextScope);
                return;
            }
            if (curPrefab.root && !ownerChainByRoot.has(curPrefab.root)) {
                capturePreservedSubtree(cur);
                return;
            }
            if (curPrefab.fileId && keptScopeChain.length > 0) {
                mountedOnKeptNestedNodes.set(cur, [...keptScopeChain, curPrefab.fileId]);
            }
            captureCompChains(cur, keptScopeChain, mountedOnKeptNestedComps);
            for (const child of cur.children ?? []) {
                captureMountedOnKeptSubtree(child, keptScopeChain);
            }
        };

        const captureKeptNestedInstanceMounts = (keptInstNode: Node, keptScopeChain: string[]) => {
            // @ts-ignore
            const keptInst = keptInstNode['_prefab']?.instance as PrefabInstance | undefined;
            if (!keptInst) return;
            for (const mc of keptInst.mountedChildren ?? []) {
                for (const mNode of mc?.nodes ?? []) {
                    if (!mNode) continue;
                    // @ts-ignore
                    const mPrefab = mNode['_prefab'];
                    const mOwner = mPrefab?.instance
                        ? mPrefab.instance.prefabRootNode
                        : mPrefab?.root;
                    if (mOwner && ownerChainByRoot.has(mOwner)) {
                        captureMountedOnKeptSubtree(mNode, keptScopeChain);
                    }
                }
            }
            for (const mc of keptInst.mountedComponents ?? []) {
                for (const mComp of mc?.components ?? []) {
                    if (!mComp || mountedCompOwnerChain.get(mComp) === null) continue;
                    const cid = mComp.__prefab?.fileId;
                    if (cid && keptScopeChain.length > 0) {
                        mountedOnKeptNestedComps.set(mComp, [...keptScopeChain, cid]);
                    }
                }
            }
        };

        if (hasDeterministicSeed) {
            ownerChainByRoot.set(node, [instFileId]);
            // Components mounted onto the outermost unpacked instance belong to outer prefab -> preserve.
            recordMountedComps(prefabInfo.instance, null);

            const captureSubtree = (cur: Node, isRoot: boolean, scopeChain: string[]) => {
                // @ts-ignore
                const curPrefab = cur['_prefab'];
                if (!curPrefab) return;

                let activeScope: string[] | undefined;
                if (!isRoot && curPrefab.instance) {
                    const inst = curPrefab.instance as PrefabInstance;
                    const parentRoot = inst.prefabRootNode;
                    const parentOwnerChain = parentRoot ? ownerChainByRoot.get(parentRoot) : undefined;
                    if (!parentOwnerChain) {
                        // Outer-mounted nested PrefabInstance (belongs to rootNode, not to unpacked instance).
                        outerMountedInstances.add(cur);
                        return;
                    }
                    const innerInstId = typeof inst.fileId === 'string' ? inst.fileId : '';
                    const nextScope = (scopeChain.length > 0 && innerInstId)
                        ? [...scopeChain, innerInstId]
                        : [];
                    if (removeNested) {
                        ownerChainByRoot.set(cur, nextScope);
                        // Components mounted onto `inst` by an unpacked ancestor sit inside `inst`'s TargetMap scope.
                        recordMountedComps(inst, nextScope);
                        activeScope = nextScope;
                    } else {
                        // Kept nested PrefabInstance (`removeNested === false`):
                        // preserve its own root/comp fileIds (source asset IDs), re-hash its instance.fileId,
                        // and capture any objects that the unpacked prefab mounted onto it under `nextScope`.
                        keptNestedInstChains.set(cur, nextScope);
                        if (innerInstId) {
                            topKeptInstByOldId.set(innerInstId, cur);
                        }
                        captureKeptNestedInstanceMounts(cur, nextScope);
                        return;
                    }
                } else {
                    const belongsToUnpacked = isRoot || Boolean(curPrefab.root && ownerChainByRoot.has(curPrefab.root));
                    if (!belongsToUnpacked) {
                        // Outer-mounted plain node belonging to rootNode -> preserve verbatim.
                        capturePreservedSubtree(cur);
                        return;
                    }
                    activeScope = scopeChain;
                }

                if (curPrefab.fileId && activeScope.length > 0) {
                    ownedNodeChains.set(cur, [...activeScope, curPrefab.fileId]);
                }
                captureCompChains(cur, activeScope, ownedCompChains);
                for (const child of cur.children ?? []) {
                    captureSubtree(child, false, activeScope);
                }
            };

            captureSubtree(node, true, [instFileId]);
        }

        // Collect all existing fileIds in rootNode outside the objects receiving fresh derived IDs.
        const usedFileIds = new Set<string>();
        const collectUsedIds = (cur: Node, isChild: boolean) => {
            // @ts-ignore
            const curPrefab = cur['_prefab'];
            const isNestedInst = isChild && !!curPrefab?.instance;
            if (curPrefab) {
                if (!isNestedInst && curPrefab.root === rootNode && curPrefab.fileId
                    && !ownedNodeChains.has(cur) && !mountedOnKeptNestedNodes.has(cur)) {
                    usedFileIds.add(curPrefab.fileId);
                }
                if (isNestedInst && curPrefab.instance?.fileId
                    && cur !== node && !keptNestedInstChains.has(cur)) {
                    usedFileIds.add(curPrefab.instance.fileId);
                }
            }
            if (!isNestedInst && curPrefab?.root === rootNode) {
                for (const comp of cur.components ?? []) {
                    const cid = comp?.__prefab?.fileId;
                    if (cid && !ownedCompChains.has(comp) && !mountedOnKeptNestedComps.has(comp)) {
                        usedFileIds.add(cid);
                    }
                }
            }
            if (isNestedInst) {
                // Also inspect outer-mounted children/components that belong to rootNode.
                for (const mc of curPrefab.instance?.mountedChildren ?? []) {
                    for (const mNode of mc?.nodes ?? []) {
                        if (mNode) collectUsedIds(mNode, true);
                    }
                }
                for (const mc of curPrefab.instance?.mountedComponents ?? []) {
                    for (const mComp of mc?.components ?? []) {
                        const cid = mComp?.__prefab?.fileId;
                        if (cid && !ownedCompChains.has(mComp) && !mountedOnKeptNestedComps.has(mComp)) {
                            usedFileIds.add(cid);
                        }
                    }
                }
                return;
            }
            for (const child of cur.children ?? []) {
                collectUsedIds(child, true);
            }
        };
        collectUsedIds(rootNode, false);

        const allocateDerivedId = (chain: string[] | undefined, fallback: () => string): string => {
            if (chain && chain.length >= 2) {
                const candidate = foldUnpackedChainLeft(chain);
                if (candidate && !usedFileIds.has(candidate)) {
                    usedFileIds.add(candidate);
                    return candidate;
                }
                if (candidate) {
                    console.warn(`[tscene] Deterministic unpack fileId collision for chain [${chain.join('/')}]; falling back to fresh UUID.`);
                }
            }
            let id = fallback();
            while (!id || usedFileIds.has(id)) {
                id = prefabUtils.generateUUID();
            }
            usedFileIds.add(id);
            return id;
        };

        // Pre-allocate new fileIds for kept nested instances so both targetOverrides rewrite
        // and outer-override sinking remap multi-level kept instance chains consistently.
        const keptInstNewId = new Map<Node, string>();
        const keptInstOldToNewId = new Map<string, string>();
        for (const [instNode, chain] of keptNestedInstChains) {
            // @ts-ignore
            const oldId = instNode['_prefab']?.instance?.fileId as string | undefined;
            const newId = allocateDerivedId(chain, () => prefabUtils.generateUUID());
            keptInstNewId.set(instNode, newId);
            if (oldId && !keptInstOldToNewId.has(oldId)) {
                keptInstOldToNewId.set(oldId, newId);
            }
        }

        // Rewrite rootPrefabInfo.targetOverrides referencing the unpacked instance BEFORE stripping it.
        const isDirectPlainAfterUnpack = (obj: Node | Component): boolean => {
            if (obj instanceof Component) {
                return ownedCompChains.has(obj)
                    || mountedOnKeptNestedComps.has(obj)
                    || preserveCompIds.has(obj);
            }
            return ownedNodeChains.has(obj)
                || mountedOnKeptNestedNodes.has(obj)
                || preserveNodeIds.has(obj)
                || keptNestedInstChains.has(obj);
        };

        const rootTargetOverrides = rootPrefabInfo.targetOverrides as TargetOverrideInfo[] | undefined;
        if (hasDeterministicSeed) {
            this.rewriteTargetOverridesForUnpack(
                rootTargetOverrides,
                node,
                isDirectPlainAfterUnpack,
                topKeptInstByOldId,
                keptInstOldToNewId,
            );
        }

        // Sink outer overrides targeting kept nested instances before stripping `node._prefab.instance`.
        if (!removeNested) {
            this.sinkOuterOverridesToKeptInstances(
                prefabInfo.instance,
                node,
                isDirectPlainAfterUnpack,
                topKeptInstByOldId,
                keptInstOldToNewId,
                rootNode,
            );
        }

        this.removePrefabInfoFromInstanceNode(node, removeNested);
        prefabUtils.addPrefabInfo(node, rootNode, rootPrefabInfo.asset, hasDeterministicSeed
            ? {
                nodeFileIdGenerator: (n) =>
                    preserveNodeIds.get(n) ?? allocateDerivedId(ownedNodeChains.get(n), () => n.uuid),
                compFileIdGenerator: (comp) =>
                    preserveCompIds.get(comp) ?? allocateDerivedId(ownedCompChains.get(comp), () => comp.uuid),
            }
            : undefined);

        // Explicit post-pass for objects that the unpacked prefab had mounted onto kept nested instances
        // (removePrefabInfoFromInstanceNode & addPrefabInfo both stop at kept nested PrefabInstance boundaries).
        for (const [mNode, chain] of mountedOnKeptNestedNodes) {
            // @ts-ignore
            const mPrefab = mNode['_prefab'];
            if (mPrefab) {
                mPrefab.root = rootNode;
                mPrefab.asset = rootPrefabInfo.asset;
                mPrefab.fileId = allocateDerivedId(chain, () => mNode.uuid);
                prefabUtils.fireChangeMsg(mNode);
            }
        }
        for (const [mComp, chain] of mountedOnKeptNestedComps) {
            if (!mComp.__prefab) {
                mComp.__prefab = new CompPrefabInfo();
            }
            mComp.__prefab.fileId = allocateDerivedId(chain, () => mComp.uuid);
        }

        // 解决子节点中的 PrefabInstance 的 FileId 冲突
        // 子节点中的 PrefabInstance 的 FileId 可能和当前场景的其它解除 PrefabInstance 的子节点中
        // 的 PrefabInstance 的 FileId 冲突，所以需要重新生成一个
        const instanceRoots: Node[] = [];
        prefabUtils.findOutmostPrefabInstanceNodes(node, instanceRoots);
        const appliedKeptInstances = new Set<Node>();
        const applyKeptInst = (instanceRoot: Node) => {
            if (outerMountedInstances.has(instanceRoot) || appliedKeptInstances.has(instanceRoot)) {
                return;
            }
            appliedKeptInstances.add(instanceRoot);
            // @ts-ignore
            const rootPrefabInstance = instanceRoot?.['_prefab']?.instance;
            if (rootPrefabInstance) {
                const preAllocated = keptInstNewId.get(instanceRoot);
                rootPrefabInstance.fileId = preAllocated ?? allocateDerivedId(keptNestedInstChains.get(instanceRoot), () => prefabUtils.generateUUID());
                rootPrefabInstance.prefabRootNode = rootNode;
                prefabUtils.fireChangeMsg(instanceRoot);
            }
        };
        instanceRoots.forEach(applyKeptInst);
        // Also apply to kept nested instances that were mounted onto another kept nested instance
        // (findOutmostPrefabInstanceNodes stops at the outer kept instance boundary).
        for (const instNode of keptInstNewId.keys()) {
            applyKeptInst(instNode);
        }
        return true;
    }
}

const nodeOperation = new NodeOperation();

export { nodeOperation, INodePrefabData, IApplyPrefabInfo };
