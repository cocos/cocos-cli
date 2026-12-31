import { DiagnosticCode } from '../codes';
import { loadFormatDefaults } from '../defaults';
import { JsonObject, JsonValue } from '../document';
import { buildInstanceLayout, hasPrefabInstances } from '../instances';
import { deref, getTarget, isLiveObject, LiveObject, LiveValue, PrefabLoader } from '../prefab-tree';
import { FieldChecker } from './checks';
import { Reporter } from './diagnostic';

const list = (value: LiveValue | undefined): LiveValue[] => (Array.isArray(value) ? value : []);

export function checkInstanceOverrides(
    reporter: Reporter,
    loader: PrefabLoader,
    checker: FieldChecker | undefined,
    options: { targets: boolean },
): { unexpanded: number } {
    const { objects, rootIndex } = reporter.document;
    if (!hasPrefabInstances(objects as JsonObject[])) return { unexpanded: 0 };
    const layout = buildInstanceLayout([...objects] as JsonObject[], rootIndex, loader);
    let unexpanded = 0;
    const indexOf = (value: LiveValue | undefined) => {
        const object = deref(value);
        return object ? layout.indexOf.get(object) : undefined;
    };
    const missing = (record: LiveObject | undefined, index: number | undefined, what: string) => {
        if (!options.targets || index === undefined) return;
        const localID = list(deref(record?.targetInfo)?.localID ?? (record?.__type__ === 'cc.TargetInfo' ? record.localID : undefined));
        reporter.report(
            DiagnosticCode.OVERRIDE_TARGET_MISSING,
            `The ${what} target ${JSON.stringify(localID)} does not exist in the source prefab`,
            [index, record?.__type__ === 'cc.TargetInfo' ? 'localID' : 'targetInfo'],
        );
    };
    if (options.targets) {
        for (const issue of layout.expander.issues) {
            if (issue.code === DiagnosticCode.STRUCTURE) {
                reporter.report(DiagnosticCode.STRUCTURE, issue.message, [rootIndex, '_prefab']);
            }
        }
    }
    for (const [node, { instance }] of layout.instances) {
        const map = layout.expander.targetMapOf(instance);
        const nodeIndex = layout.indexOf.get(node);
        if (!map) {
            unexpanded++;
            const asset = deref(node._prefab)?.asset;
            const key = isLiveObject(asset) ? asset.__uuid__ ?? asset.__path__ : undefined;
            const isCycle = layout.expander.issues.some(
                issue => issue.code === DiagnosticCode.STRUCTURE && (key === undefined || issue.uuid === String(key)),
            );
            if (nodeIndex !== undefined && !isCycle) {
                reporter.report(
                    DiagnosticCode.PREFAB_UNEXPANDED,
                    `The source prefab${key ? ` ${String(key)}` : ''} is not available; this instance's content and overrides are not checked`,
                    [nodeIndex, '_prefab'],
                    'value',
                    { byteAffecting: true },
                );
            }
            continue;
        }
        const resolve = (info: LiveValue | undefined) => {
            const target = deref(info) && getTarget(list(deref(info)!.localID) as string[], map);
            return target && !(target instanceof Map) ? target : undefined;
        };
        for (const ref of list(instance.propertyOverrides)) {
            const override = deref(ref);
            const index = indexOf(ref);
            if (!override) continue;
            const target = resolve(override.targetInfo);
            if (!target) {
                missing(override, index, 'override');
                continue;
            }
            const propertyPath = list(override.propertyPath);
            if (checker && index !== undefined && propertyPath.length && typeof target.__type__ === 'string') {
                checker.checkOverride(target.__type__, propertyPath, objects[index].value as JsonValue, [index, 'value']);
            }
        }
        for (const field of ['mountedChildren', 'mountedComponents'] as const) {
            for (const ref of list(instance[field])) {
                const record = deref(ref);
                if (record && !resolve(record.targetInfo)) {
                    missing(record, indexOf(ref), field === 'mountedChildren' ? 'mounted child' : 'mounted component');
                }
            }
        }
        for (const ref of list(instance.removedComponents)) {
            const record = deref(ref);
            if (record && !resolve(ref)) missing(record, indexOf(ref), 'removed component');
        }
    }
    if (options.targets || checker) {
        const rootPrefab = deref(layout.root._prefab);
        for (const ref of list(rootPrefab?.targetOverrides)) {
            const entry = deref(ref);
            const index = indexOf(ref);
            if (!entry || index === undefined) continue;
            let source = deref(entry.source);
            const sourceInfo = deref(entry.sourceInfo);
            if (sourceInfo) {
                const sourceInstance = deref(deref(source?._prefab)?.instance);
                const sourceMap = sourceInstance ? layout.expander.targetMapOf(sourceInstance) : undefined;
                if (!sourceMap) source = undefined;
                else {
                    const found = getTarget(list(sourceInfo.localID) as string[], sourceMap);
                    source = found instanceof Map ? undefined : found;
                    if (!source && options.targets) {
                        reporter.report(
                            DiagnosticCode.REF_BROKEN,
                            `The target override source ${JSON.stringify(list(sourceInfo.localID))} does not exist in the source prefab`,
                            [index, 'sourceInfo'],
                            'value',
                            { prefabInternal: true },
                        );
                    }
                }
            } else if (!source && options.targets) {
                reporter.report(DiagnosticCode.REF_BROKEN, 'The target override source does not exist', [index, 'source']);
            }
            const targetRoot = deref(entry.target);
            const targetInfo = deref(entry.targetInfo);
            const targetInstance = deref(deref(targetRoot?._prefab)?.instance);
            const targetMap = targetInstance ? layout.expander.targetMapOf(targetInstance) : undefined;
            if (options.targets && !targetRoot) {
                reporter.report(DiagnosticCode.REF_BROKEN, 'The target override target does not exist', [index, 'target']);
            } else if (options.targets && !targetInfo) {
                reporter.report(DiagnosticCode.REF_BROKEN, 'The target override targetInfo is missing', [index, 'targetInfo']);
            } else if (targetMap && targetInfo) {
                const found = getTarget(list(targetInfo.localID) as string[], targetMap);
                if (!found || found instanceof Map) {
                    if (!options.targets) continue;
                    reporter.report(
                        DiagnosticCode.REF_BROKEN,
                        `The target override target ${JSON.stringify(list(targetInfo.localID))} does not exist in the source prefab`,
                        [index, 'targetInfo'],
                        'value',
                        { prefabInternal: true },
                    );
                } else if (checker && typeof source?.__type__ === 'string' && typeof found.__type__ === 'string') {
                    // TargetOverrideInfo replaces a null placeholder at runtime. Validate
                    // the referenced class without copying the expanded prefab graph.
                    const fields = list(entry.propertyPath).map(String);
                    if (!fields.length) continue;
                    // Runtime property paths use public names, unlike serialized fields.
                    const table = loadFormatDefaults().classes.get(source.__type__);
                    fields[0] = table?.byPublic.get(fields[0])?.name ?? fields[0];
                    checker.checkOverride(source.__type__, fields, { __type__: found.__type__ }, [index, 'targetInfo']);
                }
            }
        }
    }
    return { unexpanded };
}
