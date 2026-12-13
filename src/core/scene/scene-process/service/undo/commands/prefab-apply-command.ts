import cc from 'cc';
import type { IUndoCommand, IUndoCommandMeta, IUndoRedoResult } from '../../../../common';
import { isSaveConflictError, SAVE_CONFLICT } from '../../../../../tscene/errors';
import { Rpc } from '../../../rpc';
import { Service } from '../../core';
import { setRootSourceDigest } from '../../component/explicit-state';
import { nodeOperation } from '../../prefab/node';
import {
    createNodeCommandMeta,
    failure,
    type INodeStructureSnapshot,
    success,
} from './node-structure-command-utils';
import { replacePrefabNodeSnapshot } from './prefab-command-utils';

function getCurrentEditorUuid(): string | null {
    return (Service.Editor as unknown as { getCurrentEditorUuid?: () => string | null })
        .getCurrentEditorUuid?.() ?? null;
}

export class PrefabApplyCommand implements IUndoCommand {
    meta: IUndoCommandMeta;
    private capturedAppliedText = false;

    constructor(
        type: string,
        label: string,
        private readonly before: INodeStructureSnapshot,
        private readonly after: INodeStructureSnapshot,
        private readonly assetUuid: string,
        private readonly assetSource: string,
        private readonly beforeAssetContent: string,
        private afterAssetContent: string,
        private expectedDigest?: string,
    ) {
        this.meta = createNodeCommandMeta(type, label);
    }

    async undo(): Promise<IUndoRedoResult> {
        return this._apply(this.after, this.before, this.beforeAssetContent, true);
    }

    async redo(): Promise<IUndoRedoResult> {
        return this._apply(this.before, this.after, this.afterAssetContent, false);
    }

    private async _apply(
        removeSnapshot: INodeStructureSnapshot,
        restoreSnapshot: INodeStructureSnapshot,
        assetContent: string,
        undo: boolean,
    ): Promise<IUndoRedoResult> {
        const assetResult = await restorePrefabAssetContent(
            this.assetUuid,
            this.assetSource,
            assetContent,
            this.meta,
            this.expectedDigest,
            undo && !this.capturedAppliedText,
        );
        if (!assetResult.success) {
            return assetResult;
        }

        if (assetResult.previousText !== undefined) {
            this.afterAssetContent = assetResult.previousText;
            this.capturedAppliedText = true;
        }
        if (this.expectedDigest && assetResult.sourceDigest) this.expectedDigest = assetResult.sourceDigest;
        return replacePrefabNodeSnapshot(removeSnapshot, restoreSnapshot, this.meta);
    }
}

async function restorePrefabAssetContent(
    assetUuid: string,
    assetSource: string,
    content: string,
    meta: IUndoCommandMeta,
    expectedDigest?: string,
    captureAppliedText = false,
): Promise<IUndoRedoResult & { sourceDigest?: string; previousText?: string }> {
    const prefabService = Service.Prefab as unknown as {
        preserveUndoHistoryForPrefabReload?: (assetUuid: string, editorUuid?: string | null) => void;
        cancelPreserveUndoHistoryForPrefabReload?: (assetUuid: string) => void;
    };
    prefabService.preserveUndoHistoryForPrefabReload?.(assetUuid, getCurrentEditorUuid());

    try {
        // Capture once, only if the bytes still match the receipt. Redo must reproduce that exact version.
        const previousText = expectedDigest && captureAppliedText
            ? await Rpc.getInstance().request('textAssetHost', 'readTextPrefabSource', [assetUuid, expectedDigest])
            : undefined;
        const saved = await Rpc.getInstance().request('assetManager', 'saveAsset', expectedDigest
            ? [assetUuid, content, { checkConflict: true, expectedDigest }]
            : [assetSource, content]);
        if (expectedDigest && saved?.sourceDigest) {
            const cachedAsset = cc.assetManager?.assets?.get?.(assetUuid) as { data?: unknown } | undefined;
            if (cachedAsset?.data) setRootSourceDigest(cachedAsset.data, saved.sourceDigest);
            for (const node of nodeOperation.assetToNodesMap.get(assetUuid) ?? []) {
                const assetData = (node as any)?._prefab?.asset?.data;
                if (assetData) setRootSourceDigest(assetData, saved.sourceDigest);
            }
        }
        return { ...success(meta), sourceDigest: saved?.sourceDigest, previousText };
    } catch (error) {
        prefabService.cancelPreserveUndoHistoryForPrefabReload?.(assetUuid);
        const result = failure(meta, error instanceof Error ? error.message : String(error));
        return isSaveConflictError(error) ? { ...result, code: SAVE_CONFLICT } : result;
    }
}
