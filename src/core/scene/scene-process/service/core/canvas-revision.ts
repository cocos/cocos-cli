import type { IEditorSyncState, IReloadFromDiskResult } from '../../../common';

export interface ExpectedCanvas {
    runtimeId: string;
    uuid: string;
    generation: number;
    editRevision: number;
}

export interface IGuardedSyncState extends IEditorSyncState {
    runtimeId: string;
    editRevision: number;
    busy: boolean;
}

export const STALE_SNAPSHOT = 'STALE_SNAPSHOT';
export const STALE_SNAPSHOT_PREFIX = 'Stale canvas snapshot: ';

/** Fields `reloadFromDisk` adds for guarded hosts without widening the public result type. */
export type GuardedReloadResult = IReloadFromDiskResult & { reason?: typeof STALE_SNAPSHOT; editedDuringSwap?: true };

/** Returns an Error carrying `code: 'STALE_SNAPSHOT'` and a fixed prefix that survives ProcessRPC. */
export function staleSnapshotError(detail: string): Error {
    return Object.assign(new Error(`${STALE_SNAPSHOT_PREFIX}${detail}`), { code: STALE_SNAPSHOT });
}

/**
 * Reads `expectedCanvas` from a caller's options object.
 * Returns `undefined` when absent, `'invalid'` when present with an invalid shape.
 */
export function readExpectedCanvas(params: unknown): ExpectedCanvas | 'invalid' | undefined {
    if (!params || typeof params !== 'object') {
        return undefined;
    }
    const raw = (params as Record<string, unknown>).expectedCanvas;
    if (raw === undefined) {
        return undefined;
    }
    if (!raw || typeof raw !== 'object') {
        return 'invalid';
    }
    const record = raw as Record<string, unknown>;
    const { runtimeId, uuid, generation, editRevision } = record;
    if (
        typeof runtimeId !== 'string' || runtimeId.length === 0
        || typeof uuid !== 'string' || uuid.length === 0
        || typeof generation !== 'number' || !Number.isInteger(generation)
        || typeof editRevision !== 'number' || !Number.isInteger(editRevision)
    ) {
        return 'invalid';
    }
    return { runtimeId, uuid, generation, editRevision };
}

const runtimeIds = new WeakMap<object, string>();

/** Lazily generates a random per-owner runtime identifier without importing Node built-ins. */
export function runtimeIdOf(owner: object): string {
    const existing = runtimeIds.get(owner);
    if (existing) {
        return existing;
    }
    const cryptoObj = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
    const id = typeof cryptoObj?.randomUUID === 'function'
        ? cryptoObj.randomUUID()
        : `rt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
    runtimeIds.set(owner, id);
    return id;
}

class CanvasRevision {
    private _value = 0;
    private _inFlight = 0;
    private _interactions = 0;
    private _swapGate: Promise<void> | undefined;

    get value(): number {
        return this._value;
    }

    get inFlight(): number {
        return this._inFlight;
    }

    get interactions(): number {
        return this._interactions;
    }

    get busy(): boolean {
        return this._inFlight > 0 || this._interactions > 0;
    }

    bump(): void {
        this._value++;
    }

    /** Increments revision and in-flight count; returns an idempotent end callback. */
    beginWrite(): () => void {
        this._value++;
        this._inFlight++;
        let ended = false;
        return () => {
            if (ended) return;
            ended = true;
            if (this._inFlight > 0) {
                this._inFlight--;
            }
            this._value++;
        };
    }

    /** Increments active interaction count and revision; returns an idempotent end callback. */
    beginInteraction(): () => void {
        this._interactions++;
        this._value++;
        let ended = false;
        return () => {
            if (ended) return;
            ended = true;
            if (this._interactions > 0) {
                this._interactions--;
            }
            this._value++;
        };
    }

    /** Returns the active swap-gate Promise when a protected swap is running, otherwise `undefined`. */
    swapGate(): Promise<void> | undefined {
        return this._swapGate;
    }

    /** Establishes the short swap gate and returns an idempotent release callback. */
    holdSwap(): () => void {
        if (this._swapGate) {
            throw new Error('Canvas swap gate is already held');
        }
        let release!: () => void;
        const gate = new Promise<void>(resolve => {
            release = resolve;
        });
        this._swapGate = gate;
        let released = false;
        return () => {
            if (released) return;
            released = true;
            if (this._swapGate === gate) {
                this._swapGate = undefined;
            }
            release();
        };
    }

    /** @internal */
    _resetForTesting(): void {
        this._swapGate = undefined;
        this._value = 0;
        this._inFlight = 0;
        this._interactions = 0;
    }
}

export const canvasRevision = new CanvasRevision();

/** For tests only: resets counters and forgets the swap gate. Tests release the gates they hold. */
export function resetCanvasRevisionForTesting(): void {
    canvasRevision._resetForTesting();
}
