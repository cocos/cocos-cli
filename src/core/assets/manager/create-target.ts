import { lstatSync } from 'node:fs';
import { findConflictingSiblings, isTextSceneFile } from '../../tscene/format-registry';

/** A symlink occupies its name even when the referenced path does not exist. */
export function hasPathEntrySync(path: string): boolean {
    try {
        lstatSync(path);
        return true;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            return false;
        }
        throw error;
    }
}

/** Shared by read-only preflight and numbered creates, including files not yet indexed by AssetDB. */
export function isCreateTargetOccupied(path: string): boolean {
    // JSON .scene and .fire may coexist. Match the collision guard used by writes.
    return hasPathEntrySync(path) || findConflictingSiblings(path).some(file => isTextSceneFile(path) || isTextSceneFile(file));
}
