/** Wire types shared by the CLI owner and remote editor clients. No engine imports. */
export interface SceneVersion { epoch: string; revision: number }
export interface SceneCommand {
    module: string;
    method: string;
    args?: unknown[];
}
export interface SceneSessionCommand extends SceneCommand {
    source: string;
    operationId: string;
    expected: SceneVersion;
}
export interface SceneSessionEvent {
    sequence: number;
    version: SceneVersion;
    source?: string;
    operationId?: string;
    events: string[];
}
export interface SceneSessionSnapshot {
    project: string;
    version: SceneVersion;
    sequence: number;
    current: unknown;
    serializedScene: string | null;
    render?: SceneRenderSnapshot | null;
    dirty: boolean;
    canUndo: boolean;
    canRedo: boolean;
    /** Set when an `ifRunning` snapshot was answered without starting a stopped scene worker. */
    idle?: boolean;
}
export interface SceneRenderSnapshot {
    serializedScene: string;
    rootUuid: string;
    assetUuid: string;
    kind: 'scene' | 'prefab';
    prefabUUIDs: unknown;
}
export interface SceneRecordedChange { uuid: string; kind: 'node' | 'component'; dump: any }
export interface SceneSessionDescriptor {
    protocol: 1;
    project: string;
    url: string;
    token: string;
}
export interface SceneCommandResult { value: unknown; version: SceneVersion }
export interface SceneEventBatch {
    version: SceneVersion;
    sequence: number;
    resync: boolean;
    events: SceneSessionEvent[];
}

export type TSaveAsReopenErrorCode = 'SAVE_AS_REOPEN_REFUSED' | 'SAVE_AS_REOPEN_FAILED';

/** Target B was written; reopening it failed. Invariant: code === 'SAVE_AS_REOPEN_REFUSED' ⇔ sourceBound === true. */
export interface ISaveAsReopenFailure {
    code: TSaveAsReopenErrorCode;
    targetUuid: string;
    targetUrl: string;
    sourceUuid: string;
    /** The source canvas A is still the bound, open canvas (same uuid, same editor instance, live root). */
    sourceBound: boolean;
    /** Code of the underlying refusal, e.g. 'STALE_SNAPSHOT', 'SAVE_CONFLICT', 'DIRTY'. */
    causeCode?: string;
}

/** Reads the recovery payload from a local error, a ProcessRPC error or a SceneSessionError. */
export function readSaveAsReopenFailure(error: unknown): ISaveAsReopenFailure | null {
    if (!error || typeof error !== 'object') return null;
    const raw = error as { code?: unknown; errorCode?: unknown; errorDetails?: unknown };
    const code = raw.code === 'SAVE_AS_REOPEN_REFUSED' || raw.code === 'SAVE_AS_REOPEN_FAILED' ? raw.code : raw.errorCode;
    if (code !== 'SAVE_AS_REOPEN_REFUSED' && code !== 'SAVE_AS_REOPEN_FAILED') return null;
    const details = raw.errorDetails;
    if (!details || typeof details !== 'object' || Array.isArray(details)) return null;
    const { code: detailCode, targetUuid, targetUrl, sourceUuid, sourceBound, causeCode } = details as Record<string, unknown>;
    if (detailCode !== code || typeof targetUuid !== 'string' || !targetUuid
        || typeof targetUrl !== 'string' || typeof sourceUuid !== 'string'
        || typeof sourceBound !== 'boolean' || sourceBound !== (code === 'SAVE_AS_REOPEN_REFUSED')
        || (causeCode !== undefined && typeof causeCode !== 'string')) return null;
    return { code, targetUuid, targetUrl, sourceUuid, sourceBound, ...(causeCode !== undefined ? { causeCode } : {}) };
}

export class SceneSessionError extends Error {
    constructor(
        public readonly code: string,
        message: string,
        public readonly errorCode?: string,
        public readonly errorDetails?: Record<string, unknown>,
    ) {
        super(message);
        this.name = 'SceneSessionError';
    }
}
