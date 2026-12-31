import type {
    IAnimationOperation,
    IAnimationOperationResult,
} from '../../../common';

export function isAnimationOperationResult(value: IAnimationOperation | IAnimationOperationResult): value is IAnimationOperationResult {
    return (value as IAnimationOperationResult).state === 'success' || (value as IAnimationOperationResult).state === 'failure';
}

export function shouldSyncClipDuration(operation: IAnimationOperation): boolean {
    switch (operation.type) {
        case 'changeSample':
        case 'addEvent':
        case 'deleteEvent':
        case 'updateEvent':
        case 'moveEvents':
        case 'copyEventsTo':
        case 'addEmbeddedPlayer':
        case 'deleteEmbeddedPlayer':
        case 'updateEmbeddedPlayer':
        case 'clearEmbeddedPlayer':
        case 'removeEmbeddedPlayerGroup':
        case 'clearEmbeddedPlayerGroup':
        case 'removeAuxiliaryCurve':
        case 'createAuxKey':
        case 'removeAuxKey':
        case 'moveAuxKeys':
        case 'copyAuxKey':
        case 'createPropertyKey':
        case 'updatePropertyKey':
        case 'removePropertyCurve':
        case 'removePropertyKey':
        case 'removePropertyKeys':
        case 'movePropertyKeys':
        case 'copyPropertyKeysTo':
            return true;
        default:
            return false;
    }
}

/**
 * Embedded and skeletal clips keep the duration authored by the importer. Their
 * editable event/settings operations must not recompute duration from the
 * currently visible event list and accidentally shorten the source clip.
 */
export function shouldSyncAnimationClipDuration(operation: IAnimationOperation, isSkeleton: boolean): boolean {
    return !isSkeleton && !isEmbeddedClip(operation.clipUuid) && shouldSyncClipDuration(operation);
}

/** AssetDB identifies a sub-asset by its parent UUID and sub-asset ID. */
export function isEmbeddedClip(uuid: string): boolean {
    return uuid.includes('@');
}

/** The model importer rebuilds property tracks from the source, not from sub-asset metadata. */
export function isClipMetadataOperation(operation: IAnimationOperation): boolean {
    switch (operation.type) {
        case 'changeSample':
        case 'changeSpeed':
        case 'changeWrapMode':
        case 'addEvent':
        case 'deleteEvent':
        case 'updateEvent':
        case 'moveEvents':
        case 'copyEventsTo':
        case 'addEmbeddedPlayer':
        case 'deleteEmbeddedPlayer':
        case 'updateEmbeddedPlayer':
        case 'clearEmbeddedPlayer':
        case 'addEmbeddedPlayerGroup':
        case 'removeEmbeddedPlayerGroup':
        case 'clearEmbeddedPlayerGroup':
        case 'addAuxiliaryCurve':
        case 'removeAuxiliaryCurve':
        case 'renameAuxiliaryCurve':
        case 'createAuxKey':
        case 'removeAuxKey':
        case 'moveAuxKeys':
        case 'copyAuxKey':
        case 'updateAuxKeyData':
            return true;
        default:
            return false;
    }
}
