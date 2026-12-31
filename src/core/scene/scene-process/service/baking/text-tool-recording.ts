import type { TextToolToken } from '../../../../tscene/tool-write';
import { Rpc } from '../../rpc';
import { canvasRevision } from '../core/canvas-revision';

/** Only the Undo notifications of this bake may advance the temporary canvas's close guard. */
export function trackBakeRecording(auth?: TextToolToken) {
    const start = canvasRevision.value;
    let changes = 0;
    return {
        options: auth ? { onRecordingChange: () => { changes++; } } : {},
        async report() {
            if (!auth || !changes || canvasRevision.value !== start + changes) return;
            try {
                await Rpc.getInstance().request('textAssetHost', 'recordTextToolEdit', [auth, start + changes, start]);
            } catch (error) {
                // Preserve the bake result. Without a confirmed revision the host leaves the canvas open.
                console.warn('[Scene] Could not record the bake revision for cleanup:', error);
            }
        },
    };
}
