import { isSaveConflictError } from '../../src/core/tscene/errors';
import { isStaleSnapshotError } from '../../src/lib/tscene/sync';

/** A host must never retry a completed write as a pre-write refusal. */
export function expectCommittedWrite(error: unknown): void {
    expect(isStaleSnapshotError(error)).toBe(false);
    expect(isSaveConflictError(error)).toBe(false);
}
