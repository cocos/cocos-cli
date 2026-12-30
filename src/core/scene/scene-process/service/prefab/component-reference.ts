import { Component, Node } from 'cc';
import type { IComponent } from '../../../common';
import { prefabUtils } from './utils';

/** Match detached and live targets by their full nested prefab paths. */
export function remapPrefabComponentReferences(dump: IComponent, assetRoot: Node, liveRoot: Node): void {
    const uuidMap = new Map<string, string>();
    collectTargetUuidMap(prefabUtils.getTargetMap(assetRoot, true), prefabUtils.getTargetMap(liveRoot), uuidMap);
    remapDumpReferences(dump.value, uuidMap);
}

function collectTargetUuidMap(
    assetTargetMap: Record<string, any> | undefined,
    liveTargetMap: Record<string, any> | undefined,
    uuidMap: Map<string, string>,
): void {
    if (!assetTargetMap || !liveTargetMap) {
        return;
    }

    for (const [key, assetTarget] of Object.entries(assetTargetMap)) {
        const liveTarget = liveTargetMap[key];
        if (!assetTarget || !liveTarget || assetTarget === liveTarget) {
            continue;
        }

        if (
            (assetTarget instanceof Node && liveTarget instanceof Node)
            || (assetTarget instanceof Component && liveTarget instanceof Component)
        ) {
            if (assetTarget.uuid && liveTarget.uuid) {
                uuidMap.set(assetTarget.uuid, liveTarget.uuid);
            }
            continue;
        }

        if (
            typeof assetTarget === 'object'
            && typeof liveTarget === 'object'
            && !(assetTarget instanceof Node)
            && !(assetTarget instanceof Component)
            && !(liveTarget instanceof Node)
            && !(liveTarget instanceof Component)
        ) {
            collectTargetUuidMap(assetTarget, liveTarget, uuidMap);
        }
    }
}

function isSceneObjectDump(record: Record<string, any>): boolean {
    const type = record.type;
    if (type === 'cc.Node' || type === 'cc.Scene' || type === 'cc.Component') {
        return true;
    }

    const bases: unknown = record.extends;
    return Array.isArray(bases) && (bases.includes('cc.Node') || bases.includes('cc.Component'));
}

function remapDumpReferences(
    entry: unknown,
    uuidMap: Map<string, string>,
    visited = new Set<object>(),
): void {
    if (!entry || typeof entry !== 'object' || visited.has(entry)) {
        return;
    }
    visited.add(entry);

    if (Array.isArray(entry)) {
        for (const item of entry) {
            remapDumpReferences(item, uuidMap, visited);
        }
        return;
    }

    const record = entry as Record<string, any>;
    if (typeof record.type === 'string' && 'value' in record) {
        if (record.isArray && Array.isArray(record.value)) {
            remapDumpReferences(record.value, uuidMap, visited);
            return;
        }

        if (isSceneObjectDump(record)) {
            const uuid = record.value?.uuid;
            if (typeof uuid === 'string' && uuidMap.has(uuid)) {
                record.value = { ...record.value, uuid: uuidMap.get(uuid)! };
            }
            return;
        }

        if (record.value && typeof record.value === 'object') {
            remapDumpReferences(record.value, uuidMap, visited);
        }
        return;
    }

    for (const value of Object.values(record)) {
        remapDumpReferences(value, uuidMap, visited);
    }
}
