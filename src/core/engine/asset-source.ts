/**
 * 引擎初始化时要从资源库读的数据。
 * 资源库在引擎之上，引擎不能直接引用它；资源库初始化时把自己注册进来。
 * 资源库没有初始化时查不到任何资源，与直接查询一个没有启动的资源库结果相同。
 */
export interface IEngineAssetSource {
    /** 工程里所有 bundle 的名字 */
    queryBundleNames(): string[];
    queryAssetMeta(uuid: string): { userData?: unknown } | null;
    queryAssetInfo(uuid: string): { uuid: string; url: string; library: Record<string, string> } | null;
    /** 反序列化 library 里的导入产物 */
    getRawInstanceFromImportFile(path: string, assetInfo: { uuid: string; url: string }): Promise<{ asset: unknown } | null | undefined>;
}

const emptySource: IEngineAssetSource = {
    queryBundleNames: () => [],
    queryAssetMeta: () => null,
    queryAssetInfo: () => null,
    getRawInstanceFromImportFile: async () => null,
};

let source = emptySource;

export function registerEngineAssetSource(assetSource: IEngineAssetSource): void {
    source = assetSource;
}

export function getEngineAssetSource(): IEngineAssetSource {
    return source;
}
