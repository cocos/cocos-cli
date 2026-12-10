import { Component, Node, Prefab, isValid } from 'cc';
import type { IUndoCommand, IUndoCommandMeta, IUndoRedoResult } from '../../../../common';
import { nodeOperation } from '../../prefab/node';
import {
    createNodeCommandMeta,
    type INodeStructureSnapshot,
    failure,
    success,
} from './node-structure-command-utils';
import { getEditorNodeManager } from './command-utils-shared';
import {
    findPrefabCommandNode,
    nodeNotFound,
    replacePrefabNodeSnapshot,
} from './prefab-command-utils';

export interface ITargetOverrideEntrySnapshot {
    sourceNodeUuid?: string;
    sourceComponentUuid?: string;
    sourceFallback?: any;
    sourceLocalID: string[] | null;
    targetNodeUuid?: string;
    targetComponentUuid?: string;
    targetFallback?: any;
    targetLocalID: string[] | null;
    propertyPath: string[];
}

export interface ISiblingPropOverridesSnapshot {
    siblingNodeUuid: string;
    entries: any[];
}

export interface IUnwrapSideEffectsSnapshot {
    rootNodeUuid: string;
    targetOverrides: ITargetOverrideEntrySnapshot[] | null;
    siblingPropOverrides: ISiblingPropOverridesSnapshot[];
}

function resolveSnapshotObject(
    nodeUuid: string | undefined,
    compUuid: string | undefined,
    fallback: any,
): any {
    const mgr = getEditorNodeManager();
    if (nodeUuid) {
        const liveNode = mgr?.getNode?.(nodeUuid) as Node | null;
        if (liveNode?.isValid) {
            if (compUuid) {
                const liveComp = liveNode.components?.find(c => c?.uuid === compUuid);
                if (liveComp) return liveComp;
            } else {
                return liveNode;
            }
        }
    }
    return fallback && isValid(fallback, true) ? fallback : null;
}

export function captureUnwrapSideEffects(rootNode: Node | null | undefined, unwrappedNode: Node | null | undefined): IUnwrapSideEffectsSnapshot | null {
    if (!rootNode?.isValid || !unwrappedNode?.isValid) return null;
    // @ts-ignore
    const rootPrefab = rootNode['_prefab'];
    const rawTargetOverrides = rootPrefab?.targetOverrides as any[] | undefined;
    if (!rawTargetOverrides || rawTargetOverrides.length === 0) return null;

    const targetOverrides: ITargetOverrideEntrySnapshot[] = [];
    const siblingMap = new Map<string, ISiblingPropOverridesSnapshot>();

    for (const to of rawTargetOverrides) {
        if (!to) continue;
        const srcIsNode = to.source instanceof Node;
        const srcIsComp = to.source instanceof Component;
        const tgtIsNode = to.target instanceof Node;
        const tgtIsComp = to.target instanceof Component;

        targetOverrides.push({
            sourceNodeUuid: srcIsNode ? to.source.uuid : (srcIsComp ? to.source.node?.uuid : undefined),
            sourceComponentUuid: srcIsComp ? to.source.uuid : undefined,
            sourceFallback: to.source,
            sourceLocalID: to.sourceInfo?.localID ? [...to.sourceInfo.localID] : null,
            targetNodeUuid: tgtIsNode ? to.target.uuid : (tgtIsComp ? to.target.node?.uuid : undefined),
            targetComponentUuid: tgtIsComp ? to.target.uuid : undefined,
            targetFallback: to.target,
            targetLocalID: to.targetInfo?.localID ? [...to.targetInfo.localID] : null,
            propertyPath: [...(to.propertyPath ?? [])],
        });

        // Capture sibling PrefabInstance.propertyOverrides if this entry targets `unwrappedNode`
        // and may be promoted into a PropertyOverrideInfo on `to.source`.
        if (to.target === unwrappedNode && srcIsNode && to.source !== unwrappedNode && !siblingMap.has(to.source.uuid)) {
            // @ts-ignore
            const srcInst = to.source['_prefab']?.instance;
            if (srcInst) {
                siblingMap.set(to.source.uuid, {
                    siblingNodeUuid: to.source.uuid,
                    entries: Array.isArray(srcInst.propertyOverrides) ? srcInst.propertyOverrides.slice() : [],
                });
            }
        }
    }

    return {
        rootNodeUuid: rootNode.uuid,
        targetOverrides,
        siblingPropOverrides: [...siblingMap.values()],
    };
}

function restoreUnwrapSideEffects(snapshot: IUnwrapSideEffectsSnapshot | null | undefined): void {
    if (!snapshot) return;
    const mgr = getEditorNodeManager();
    const rootNode = mgr?.getNode?.(snapshot.rootNodeUuid) as Node | null;
    // @ts-ignore
    const rootPrefab = rootNode?.['_prefab'];
    const TargetOverrideInfoCtor = Prefab?._utils?.TargetOverrideInfo;
    const TargetInfoCtor = Prefab?._utils?.TargetInfo;

    if (rootPrefab && snapshot.targetOverrides !== null && TargetOverrideInfoCtor && TargetInfoCtor) {
        rootPrefab.targetOverrides = snapshot.targetOverrides.map(entry => {
            const to = new TargetOverrideInfoCtor();
            to.source = resolveSnapshotObject(entry.sourceNodeUuid, entry.sourceComponentUuid, entry.sourceFallback);
            if (entry.sourceLocalID) {
                const ti = new TargetInfoCtor();
                ti.localID = [...entry.sourceLocalID];
                to.sourceInfo = ti;
            } else {
                to.sourceInfo = null;
            }
            to.target = resolveSnapshotObject(entry.targetNodeUuid, entry.targetComponentUuid, entry.targetFallback);
            if (entry.targetLocalID) {
                const ti = new TargetInfoCtor();
                ti.localID = [...entry.targetLocalID];
                to.targetInfo = ti;
            } else {
                to.targetInfo = null;
            }
            to.propertyPath = [...entry.propertyPath];
            return to;
        });
    }

    for (const sib of snapshot.siblingPropOverrides) {
        const sibNode = mgr?.getNode?.(sib.siblingNodeUuid) as Node | null;
        // @ts-ignore
        const sibInst = sibNode?.['_prefab']?.instance;
        if (sibInst) {
            sibInst.propertyOverrides = sib.entries.slice();
        }
    }
}

export class PrefabUnwrapCommand implements IUndoCommand {
    meta: IUndoCommandMeta;

    constructor(
        type: string,
        label: string,
        private readonly before: INodeStructureSnapshot,
        private readonly after: INodeStructureSnapshot,
        private readonly removeNested: boolean,
        private readonly sideEffects: IUnwrapSideEffectsSnapshot | null = null,
    ) {
        this.meta = createNodeCommandMeta(type, label);
    }

    async undo(): Promise<IUndoRedoResult> {
        const res = await replacePrefabNodeSnapshot(this.after, this.before, this.meta);
        if (res.success) {
            restoreUnwrapSideEffects(this.sideEffects);
        }
        return res;
    }

    async redo(): Promise<IUndoRedoResult> {
        const node = findPrefabCommandNode(this.before);
        if (!node) {
            return nodeNotFound(this.meta, this.before);
        }

        const result = nodeOperation.unWrapPrefabInstance(node.uuid, this.removeNested);
        return result ? success(this.meta) : failure(this.meta, `${this.meta.label} redo failed`);
    }
}
