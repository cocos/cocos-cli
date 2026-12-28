import { Scene, Component, type Constructor, instantiate, js, MissingScript, Node, Prefab } from 'cc';
import { canRemoveAssetComponent, prefabUtils, type RemovedComponentTarget } from './utils';
import { remapPrefabComponentReferences } from './component-reference';
import dumpUtil from '../dump';
import { Rpc } from '../../rpc';
import { queryRegisteredService, Service } from '../core';
import type { IApplyPrefabInfo } from './node';
import type { IRemovedComponentParams } from '../../../common';

type CompPrefabInfo = Prefab._utils.CompPrefabInfo;
const CompPrefabInfo = Prefab._utils.CompPrefabInfo;
type PrefabInstance = Prefab._utils.PrefabInstance;

export interface IComponentPrefabData {
    prefabInfo: CompPrefabInfo | null;
}

/**
 * Component 相关的操作
 */
class ComponentOperation {
    public isRemovingMountedComponents = false;
    private compMap: { [index: string]: Component } = {}; // uuid->comp映射表，用于diff比较

    public cacheComp(comp: Component) {
        this.compMap[comp.uuid] = comp._instantiate()!;
    }

    public getCachedComp(uuid: string) {
        return this.compMap[uuid];
    }

    public clearCompCache() {
        this.compMap = {};
    }

    public onAddComponent(comp: Component) {
        this.cacheComp(comp);
        const node = comp.node;
        // @ts-ignore
        if (node && node['_prefab']) {
            this.updateMountedComponents(comp, 'add');
        }
    }

    public onComponentAdded(comp: Component) {
        this.cacheComp(comp);

        if (Service.Editor.getCurrentEditorType() === 'prefab' && comp.node &&
            // @ts-ignore
            comp.node['_prefab']) {
            // prefab节点上的Component需要添加prefab信息
            if (!comp.__prefab) {
                comp.__prefab = new CompPrefabInfo();
                comp.__prefab!.fileId = comp.uuid;
            }
        }
    }

    public onRemoveComponentInGeneralMode(comp: Component, rootNode: Node | Scene | null) {
        if (this.isRemovingMountedComponents) {
            return;
        }

        const node = comp.node;
        // @ts-ignore
        if (node && node['_prefab']) {
            if (comp.__prefab && !prefabUtils.isMountedComponent(comp)) {
                this.onPrefabComponentRemoved(comp);
            } else {
                this.updateMountedComponents(comp, 'remove');
            }
        }
    }

    private onPrefabComponentRemoved(comp: Component) {
        const compPrefabInfo = comp.__prefab;
        if (!compPrefabInfo) {
            return;
        }

        const node = comp.node;
        // @ts-ignore
        const prefabInfo = node['_prefab'];
        if (!prefabInfo) {
            return;
        }

        // 向上查找PrefabInstance路径
        const outMostPrefabInstanceInfo = prefabUtils.getOutMostPrefabInstanceInfo(node);
        const outMostPrefabInstanceNode: Node | null = outMostPrefabInstanceInfo.outMostPrefabInstanceNode;
        if (!outMostPrefabInstanceNode) {
            return;
        }
        const targetPath: string[] = outMostPrefabInstanceInfo.targetPath;
        // @ts-ignore
        const outMostPrefabInstance: Prefab._utils.PrefabInstance | undefined = outMostPrefabInstanceNode['_prefab']?.instance;

        if (outMostPrefabInstance) {
            targetPath.splice(0, 1); // 不需要存最外层的PrefabInstance的fileID，方便override可以在PrefabInstance复制后复用  
            targetPath.push(compPrefabInfo.fileId);

            prefabUtils.fireBeforeChangeMsg(outMostPrefabInstanceNode);

            prefabUtils.addRemovedComponent(outMostPrefabInstance, targetPath);

            prefabUtils.fireChangeMsg(outMostPrefabInstanceNode);
        }
    }

    public onComponentRemovedInGeneralMode(comp: Component, rootNode: Node | Scene | null) {
        if (this.isRemovingMountedComponents) {
            return;
        }

        prefabUtils.checkToRemoveTargetOverride(comp, rootNode);
    }

    /** Resolve against the same node and override records used to produce the Inspector dump. */
    public resolveRemovedComponent({ nodeUuid, fileID }: IRemovedComponentParams): RemovedComponentTarget | null {
        const node = EditorExtends.Node.getNode(nodeUuid);
        if (!node?.isValid) {
            return null;
        }
        const target = prefabUtils.getRemovedComponentTargets(node).find(item => item.source.__prefab?.fileId === fileID);
        return target?.asset._uuid ? target : null;
    }

    private clearRemoval({ root, node, instance, localID }: RemovedComponentTarget) {
        prefabUtils.deleteRemovedComponent(instance, localID);
        // A successful Reset or Apply supersedes this component's old instance values and target overrides.
        prefabUtils.removePropertyOverridesOfTarget(instance, localID);
        const editorRoot = queryRegisteredService<{ getRootNode?(): Node | Scene | null }>('Editor')?.getRootNode?.();
        prefabUtils.removeTargetOverridesForPrefabComponent(editorRoot, root, localID);
        prefabUtils.fireChangeMsg(root);
        if (node !== root) {
            prefabUtils.fireChangeMsg(node);
        }
    }

    /** Serialize an isolated asset instance so unrelated scene overrides never reach the file. */
    public async applyRemovedComponent(target: RemovedComponentTarget): Promise<IApplyPrefabInfo | null> {
        const { asset, localID, node, root, prefab } = target;
        const assetUuid = asset._uuid;
        if (!target.canApplyToPrefabAsset) {
            return null;
        }
        const info = await Rpc.getInstance().request('assetManager', 'queryAssetInfo', [assetUuid]);
        if (!info || !node.isValid || !root.isValid) {
            return null;
        }
        // Asset lookup yields to other edits, including Undo. Recheck the original removal.
        const current = this.resolveRemovedComponent({ nodeUuid: node.uuid, fileID: localID[localID.length - 1] });
        if (!current?.canApplyToPrefabAsset || current.node !== node || current.asset !== asset
            || current.instance !== target.instance || current.source !== target.source) {
            return null;
        }

        const oldPrefabContent = EditorExtends.serialize(asset) as string;
        const assetRoot = instantiate(asset);
        if (!assetRoot) {
            return null;
        }
        let newPrefabContent: string;
        try {
            const component = prefabUtils.getTarget(localID, assetRoot);
            if (!(component instanceof Component) || prefabUtils.getPrefab(component.node)?.fileId !== prefabUtils.getPrefab(node)?.fileId) {
                return null;
            }

            if (!canRemoveAssetComponent(component)) {
                return null;
            }

            // A plain child mounted under an instance can still belong directly to this asset.
            if (localID.length > 1 && prefabUtils.getPrefab(component.node)?.root !== assetRoot) {
                const outerInfo = prefabUtils.getPrefab(assetRoot);
                if (!outerInfo) {
                    return null;
                }
                outerInfo.instance = undefined;
                const { outMostPrefabInstanceNode: nested, targetPath } =
                    prefabUtils.getOutMostPrefabInstanceInfo(component.node, assetRoot);
                const instance = nested && prefabUtils.getPrefab(nested)?.instance;
                if (!instance || !component.__prefab) {
                    return null;
                }
                const mounted = instance.mountedComponents.find(item => item.components.includes(component));
                if (mounted) {
                    mounted.components.splice(mounted.components.indexOf(component), 1);
                    if (!mounted.components.length) {
                        instance.mountedComponents.splice(instance.mountedComponents.indexOf(mounted), 1);
                    }
                } else {
                    // Omit the owning instance and any ancestors above it in the hierarchy.
                    prefabUtils.addRemovedComponent(instance, [...targetPath.slice(1), component.__prefab.fileId]);
                }
            }
            component._destroyImmediate();
            const data = prefabUtils.generatePrefabDataFromNode(assetRoot);
            if (!data) {
                return null;
            }
            newPrefabContent = data.prefabData;
        } finally {
            prefabUtils.removeAssetTargetMapCache(assetRoot);
            assetRoot.destroy();
        }

        // Leave the live instance and its cached source intact if the write fails.
        await Rpc.getInstance().request('assetManager', 'saveAsset', [info.source, newPrefabContent]);
        prefabUtils.fireBeforeChangeMsg(root);
        prefabUtils.removePrefabAssetNodeInstanceCache(prefab);
        this.clearRemoval(target);
        return { nodeUUID: node.uuid, assetUuid, assetSource: info.source, oldPrefabContent, newPrefabContent };
    }

    public async cloneComponentToNode(
        node: Node,
        clonedComp: Component,
        roots?: { asset: Node; live: Node },
    ): Promise<boolean> {
        const dump = dumpUtil.dumpComponent(clonedComp);
        // The live component owns its activation flags. Template flags would suppress onDisable/onDestroy.
        delete dump.value._objFlags;
        let added: Component | null = null;
        try {
            added = node.addComponent(clonedComp.constructor as Constructor<Component>);
            if (!added) {
                return false;
            }
            // A concurrent Add scans all components. Mark this one as inherited before yielding.
            if (clonedComp.__prefab) {
                added.__prefab ??= new CompPrefabInfo();
                added.__prefab.fileId = clonedComp.__prefab.fileId;
                delete dump.value.__prefab;
            }
            if (roots) {
                remapPrefabComponentReferences(dump, roots.asset, roots.live);
            }
            await dumpUtil.restoreComponentSnapshotProperties(added, dump);
            if (added instanceof MissingScript) {
                // Preserve the serialized payload of a missing script.
                // @ts-expect-error The engine keeps this field off the public component type.
                added._$erialized = clonedComp._$erialized;
            }
            added['onRestore']?.();
            return true;
        } catch (error) {
            added?._destroyImmediate();
            throw error;
        }
    }

    public async revertRemovedComponent(target: RemovedComponentTarget): Promise<boolean> {
        const { node, root, prefab, source } = target;
        // addComponent would auto-create missing requirements without their prefab identities.
        type Requirement = new () => Component;
        const required = (source.constructor as { _requireComponent?: Requirement | Requirement[] })._requireComponent;
        if (required) {
            for (const dependency of Array.isArray(required) ? required : [required]) {
                if (!node.getComponent(dependency)) {
                    throw new Error(`Restore ${js.getClassName(dependency)} before restoring ${js.getClassName(source)}.`);
                }
            }
        }

        const assetRoot = prefabUtils.getPrefabAssetNodeInstance(prefab);
        if (!assetRoot) {
            return false;
        }
        prefabUtils.fireBeforeChangeMsg(root);
        if (node !== root) {
            prefabUtils.fireBeforeChangeMsg(node);
        }
        if (!await this.cloneComponentToNode(node, source, { asset: assetRoot, live: root })) {
            return false;
        }
        this.clearRemoval(target);
        return true;
    }

    private updateMountedComponents(changed: Component, action: 'add' | 'remove') {
        const node = changed.node;
        // PrefabInstance中增加/删除Component，需要更新mountedComponents
        // @ts-ignore
        const prefabInfo = node['_prefab'];
        if (!prefabInfo) {
            return;
        }

        // 向上查找PrefabInstance路径
        const outMostPrefabInstanceInfo = prefabUtils.getOutMostPrefabInstanceInfo(node);
        const outMostPrefabInstanceNode: Node | null = outMostPrefabInstanceInfo.outMostPrefabInstanceNode;
        if (!outMostPrefabInstanceNode) {
            return null;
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

        targetPath.splice(0, 1); // 不需要存最外层的PrefabInstance的fileID，方便override可以在PrefabInstance复制后复用  
        targetPath.push(prefabInfo.fileId);

        const nodeInAsset: Node = prefabUtils.getTarget(targetPath, assetRootNode) as Node;
        if (!nodeInAsset) {
            return;
        }
        const compsFileIDs = nodeInAsset.components.map((comp) => {
            return comp.__prefab?.fileId;
        });

        const mountedComponents: Component[] = [];
        for (let i = 0; i < node.components.length; i++) {
            const comp = node.components[i];
            if (action === 'remove' && comp === changed) {
                continue;
            }
            const compPrefabInfo = comp.__prefab;
            // 非Prefab中的component
            if (!compPrefabInfo) {
                mountedComponents.push(comp);
            } else {
                // 不在prefabAsset中的component，要加到mountedComponents
                if (!compsFileIDs.includes(comp.__prefab?.fileId)) {
                    // 1. mountedRoot为空表示为新加的Component
                    // 2. mountedRoot不为空需要查看是不是挂在这个PrefabInstance节点下的，因为可能是挂在
                    // 里层PrefabInstance里,这里就不应该重复添加
                    const mountedRoot = prefabUtils.getMountedRoot(comp);
                    if (!mountedRoot || mountedRoot === outMostPrefabInstanceNode) {
                        mountedComponents.push(comp);
                    }
                }
            }
        }

        prefabUtils.fireBeforeChangeMsg(outMostPrefabInstanceNode);

        // Undo can reattach an inherited component via the editor's normal add event.
        // Its old deletion must not be serialized again on the next scene save.
        const id = changed.__prefab?.fileId;
        if (action === 'add' && id && compsFileIDs.includes(id)) {
            prefabUtils.deleteRemovedComponent(outMostPrefabInstance, [...targetPath.slice(0, -1), id]);
        }

        if (mountedComponents.length > 0) {
            const mountedComponentsInfo = prefabUtils.getPrefabInstanceMountedComponents(outMostPrefabInstance, targetPath);
            mountedComponentsInfo.components = mountedComponents;
            mountedComponentsInfo.components.forEach((comp) => {
                prefabUtils.setMountedRoot(comp, outMostPrefabInstanceNode);
            });
        } else {
            for (let i = 0; i < outMostPrefabInstance.mountedComponents.length; i++) {
                const compInfo = outMostPrefabInstance.mountedComponents[i];
                if (compInfo.isTarget(targetPath)) {
                    compInfo.components.forEach((comp) => {
                        prefabUtils.setMountedRoot(comp, undefined);
                    });

                    outMostPrefabInstance.mountedComponents.splice(i, 1);
                    break;
                }
            }
        }

        prefabUtils.fireChangeMsg(outMostPrefabInstanceNode);
    }

    public applyMountedComponents(node: Node) {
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

        const mountedCompsMap = new Map<string[], IComponentPrefabData>();
        const mountedComponents = prefabInstance.mountedComponents;

        for (let i = 0; i < mountedComponents.length; i++) {
            const mountedComponentInfo = mountedComponents[i];
            const targetInfo = mountedComponentInfo.targetInfo;
            if (!targetInfo) continue;

            const target = prefabUtils.getTarget(targetInfo.localID, rootNode) as Node;
            if (!target) continue;

            // 把mountedComponentInfo中的组件加到PrefabAsset中
            mountedComponentInfo.components.forEach((mountedComp) => {
                if (!mountedComp.__prefab) {
                    mountedComp.__prefab = new CompPrefabInfo();
                    mountedComp.__prefab.fileId = mountedComp.uuid;
                }
                // 节点挂载嵌套预制体身上
                if (targetInfo.localID.length > 1) {
                    prefabInfo.instance = undefined;
                    const nestedInstPrefabInstanceInfo = prefabUtils.getOutMostPrefabInstanceInfo(target);
                    prefabInfo.instance = prefabInstance;
                    const nestedInstNode = nestedInstPrefabInstanceInfo.outMostPrefabInstanceNode;
                    if (!nestedInstNode) {
                        return;
                    }

                    // @ts-ignore
                    const nestedInstPrefabInfo = nestedInstNode['_prefab'];
                    if (!nestedInstPrefabInfo) {
                        return;
                    }
                    const nestedInstPrefabInstance = nestedInstPrefabInfo.instance;
                    if (!nestedInstPrefabInstance) {
                        return;
                    }

                    // @ts-ignore
                    const targetPrefabInfo = target['_prefab'];
                    if (!targetPrefabInfo) {
                        return;
                    }
                    // 更新预制体数据，localID从第二个开始(数据存在嵌套预制体实例上，所以可以忽略第一个fileID(自身))
                    const mountedNodePath = nestedInstPrefabInstanceInfo.targetPath.slice(1);
                    mountedNodePath.push(targetPrefabInfo.fileId);
                    const nestedMountedComponentInfo = prefabUtils.getPrefabInstanceMountedComponents(nestedInstPrefabInstance, mountedNodePath);
                    nestedMountedComponentInfo.components.push(mountedComp);
                    prefabUtils.setMountedRoot(mountedComp, nestedInstNode);

                    // 记录undo索引数据,从根节点开始找，所以需要第一个fileID
                    const targetPath = nestedInstPrefabInstanceInfo.targetPath.slice();
                    targetPath.push(mountedComp.__prefab.fileId);
                    mountedCompsMap.set(targetPath, { prefabInfo: null });
                } else {
                    mountedCompsMap.set([mountedComp.__prefab.fileId], { prefabInfo: null });
                    prefabUtils.setMountedRoot(mountedComp, undefined);
                }
            });
        }

        prefabInstance.mountedComponents = [];

        return mountedCompsMap;
    }
}

export const componentOperation = new ComponentOperation();
