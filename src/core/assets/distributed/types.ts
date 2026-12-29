export interface DistributedDBInfoPayload {
    name: string;
    options: Record<string, unknown>;
}

export interface DistributedWorkerInitPayload {
    projectPath: string;
    enginePath?: string;
    dbs: DistributedDBInfoPayload[];
    readOnlyBoot?: boolean;
    sharpConcurrency?: number;
    poolConcurrency?: number;
    usePrescanSnapshot?: boolean;
    useLazyPrescanIndex?: boolean;
    deferDbSetup?: boolean;
    macroDescriptors?: Array<{ key: string; descriptions: { en?: string; zh?: string }; default: string | number | boolean }>;
}

export interface DistributedImportJob {
    preparedPng?: import('./png-stage').PreparedPng;
    hdrBake?: import('./hdr-early-bake').HdrBake;
    id: number;
    dbName: string;
    source: string;
    importerName: string;
    meta: Record<string, unknown>;
    imported: boolean;
    invalid: boolean;
    versionCode: number;
    init: boolean;
    action: number;
    dirty: boolean;
    size: number;
    estimatedMs?: number;
}

export interface SerializedAssetNode {
    uuid: string;
    meta: Record<string, unknown>;
    imported: boolean;
    invalid: boolean;
    versionCode: number;
    init: boolean;
    action: number;
    importError: string | null;
    dataEntry: Record<string, unknown> | undefined;
    children: Array<[string, SerializedAssetNode]>;
}

export interface WorkerTimingSnapshot {
    pid?: number;
    bootMs: number;
    engineMs?: number;
    prescanMs?: number;
    jobs: number;
    execMs: number;
    serializeMs: number;
    setupMs: number;
    firstJobEpochMs?: number;
    firstJobAtMs: number;
    lastJobAtMs: number;
    maxRssMb: number;
    byImporter: Record<string, { n: number; ms: number }>;
    slowestExec: Array<{ ms: number; importer: string; file: string }>;
    lazyDisk?: {
        lazyMetaLoads: number;
        lazyMetaReadMs: number;
        lazyMetaMisses: number;
        fullMaterializeCalls: number;
        sourceCount?: number;
        sourceListMs?: number;
    };
}

export interface DistributedImportResult {
    ok: boolean;
    error?: string;
    dirty?: boolean;
    root?: SerializedAssetNode;
    depCalls?: Array<{ method: string; args: unknown[] }>;
    events?: Array<{ event: string; targetUuid: string | null }>;
    workerTiming?: WorkerTimingSnapshot;
    ipcMs?: number;
    workerIndex?: number;
}
