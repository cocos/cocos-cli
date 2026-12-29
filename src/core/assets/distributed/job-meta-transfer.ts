/**
 * 分布式导入任务参数与结果树中的 meta/dataEntry 准备函数。
 * 当 directIpc 为 true 时直接返回原对象引用，依赖 serialization: 'advanced' 的 IPC 在 send 时同步 V8 结构化克隆；
 * 为 false 时保持原 JSON.parse(JSON.stringify(...)) 深拷贝分支。
 */

export function preparePoolJobMeta(meta: Record<string, unknown>, directIpc: boolean): Record<string, unknown> {
    if (directIpc) return meta;
    return JSON.parse(JSON.stringify(meta)) as Record<string, unknown>;
}

export function prepareWorkerInputMeta(meta: Record<string, unknown>, leanIpc: boolean, directIpc: boolean): Record<string, unknown> {
    if (leanIpc || directIpc) return meta;
    return JSON.parse(JSON.stringify(meta)) as Record<string, unknown>;
}

export function prepareNodeIpcMeta(meta: Record<string, unknown>, directIpc: boolean): Record<string, unknown> {
    if (directIpc) return meta;
    return JSON.parse(JSON.stringify(meta)) as Record<string, unknown>;
}

export function prepareNodeDataEntry(entry: Record<string, unknown> | undefined, directIpc: boolean): Record<string, unknown> | undefined {
    if (!entry) return undefined;
    if (directIpc) return entry;
    return JSON.parse(JSON.stringify(entry)) as Record<string, unknown>;
}
