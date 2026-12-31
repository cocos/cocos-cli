import type { Node } from 'cc';
import { queryRegisteredService } from '../core/decorator';

/**
 * Whether a node resolved before an await still belongs to the open canvas. A reload swap destroys the old nodes
 * or, after a failed commit is rolled back, replaces them under the same UUIDs; writes to them would be lost.
 */
export function isCurrentCanvasNode(node: Node): boolean {
    if (!node?.isValid) return false;
    const registered = EditorExtends.Node.getNode(node.uuid);
    if (registered && registered !== node) return false;
    const root = queryRegisteredService<{ getRootNode(): Node | null }>('Editor')?.getRootNode();
    return !root || node.scene === root.scene;
}
