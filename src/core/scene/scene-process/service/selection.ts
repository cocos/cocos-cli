import { BaseService } from './core';
import { register } from './core/decorator';
import { ServiceEvents } from './core/global-events';
import type { ISelectionService, ISelectionEvents, IChangeNodeOptions } from '../../common';
import { NodeEventType } from '../../common';
import { ParticleSystem2D, type Node } from 'cc';
import { getEditorNodeByUuid, getEditorNodePath, getEditorNodeUuidByPath } from './utils/editor-node';
import { normalizeNodePath } from '../../../engine/editor-extends/manager/path-utils';

function pathToUuid(path: string): string {
    return getEditorNodeUuidByPath(path);
}

function uuidToPath(uuid: string): string {
    const node = getEditorNodeByUuid(uuid);
    if (!node) return '';
    return getEditorNodePath(node);
}

interface SelectionEntry {
    path: string;
    uuid: string;
}

interface SelectionDispatch {
    snapshots: string[][];
    errors: unknown[];
    pending?: Array<() => void>;
    publishing: boolean;
}

@register('Selection')
export class SelectionService extends BaseService<ISelectionEvents> implements ISelectionService {
    private _selections: SelectionEntry[] = [];
    private _dispatch?: SelectionDispatch;
    private _onNodeChangedHandler?: (node: Node, opts?: IChangeNodeOptions) => void;

    init() {
        if (this._onNodeChangedHandler) return;
        this._onNodeChangedHandler = (_node, opts = {}) => {
            if (opts.type === NodeEventType.PARENT_CHANGED
                || (opts.type === NodeEventType.SET_PROPERTY && opts.propPath === 'name')
                || opts.source === 'undo') {
                // Retain addresses before nodes leave the index; the changed node may be an ancestor.
                for (const entry of this._selections) {
                    this._getPath(entry);
                }
            }
        };
        ServiceEvents.on('node:change', this._onNodeChangedHandler);
    }

    destroy() {
        if (this._onNodeChangedHandler) {
            ServiceEvents.off('node:change', this._onNodeChangedHandler);
            this._onNodeChangedHandler = undefined;
        }
    }

    select(path: string): void {
        this._write(() => this._select(path));
    }

    private _select(path: string): void {
        const entry = this._resolveEntry(path);
        const index = this._findSelection(entry);
        if (index !== -1) return;
        this._selections.unshift(entry);
        const paths = this._recordSelection();
        const focused = entry.uuid && this._callFocusInEditor(entry.uuid);
        this.broadcast('selection:select', this._getPath(entry), focused ? this._getPaths() : paths);
    }

    /** Commit the complete selection, then drain nested writes before reporting any failures. */
    replace(paths: readonly string[]): void {
        const input = this._dispatch ? [...paths] : paths;
        this._write(() => this._replace(input), true);
    }

    private _write(apply: () => void, replace = false): void {
        const outer = this._dispatch;
        if (outer?.pending) {
            outer.pending.push(apply);
            return;
        }
        if (outer && !replace) {
            // Standalone delta and focus callbacks may synchronously inspect their nested writes.
            apply();
            return;
        }

        const dispatch: SelectionDispatch = outer ?? { snapshots: [], errors: [], publishing: false };
        this._dispatch = dispatch;
        if (replace) {
            dispatch.pending = [apply];
        } else {
            this._attempt(apply);
        }
        // A replacement requested by a snapshot listener starts once all listeners have seen it.
        if (dispatch.publishing) return;
        dispatch.publishing = true;
        try {
            this._publishSnapshots(dispatch);
            if (dispatch.pending) {
                for (const write of dispatch.pending) {
                    this._attempt(write);
                    this._publishSnapshots(dispatch);
                }
            }
        } finally {
            dispatch.pending = undefined;
            dispatch.publishing = false;
            this._dispatch = outer;
        }
        if (outer) return;
        if (dispatch.errors.length === 1) throw dispatch.errors[0];
        if (dispatch.errors.length > 1) throw new AggregateError(dispatch.errors, 'Selection writes failed');
    }

    private _attempt(run: () => void): void {
        try {
            run();
        } catch (error) {
            if (!this._dispatch) throw error;
            this._dispatch.errors.push(error);
        }
    }

    // Snapshot before callbacks. Legacy delta listeners receive their own mutable array.
    private _recordSelection(): string[] {
        const paths = this._getPaths();
        this._dispatch!.snapshots.push(paths.slice());
        return paths;
    }

    private _publishSnapshots(dispatch: SelectionDispatch): void {
        for (const paths of dispatch.snapshots) {
            this._attempt(() => this.broadcast('selection:changed', paths));
        }
        dispatch.snapshots.length = 0;
    }

    private _replace(paths: readonly string[]): void {
        const previousByUuid = new Map<string, SelectionEntry>();
        const previousByPath = new Map<string, SelectionEntry>();
        for (const selected of this._selections) {
            const currentPath = this._getPath(selected);
            if (selected.uuid && !previousByUuid.has(selected.uuid)) {
                previousByUuid.set(selected.uuid, selected);
            }
            if (!previousByPath.has(currentPath)) {
                previousByPath.set(currentPath, selected);
            }
        }

        const next: SelectionEntry[] = [];
        const added: SelectionEntry[] = [];
        const retained = new Set<SelectionEntry>();
        const seenUuids = new Set<string>();
        const seenPaths = new Set<string>();
        for (const path of paths) {
            const entry = this._resolveEntry(path);
            if (entry.uuid ? seenUuids.has(entry.uuid) : seenPaths.has(entry.path)) continue;

            // A pending path can now point at an already focused node that moved there.
            const previous = entry.uuid
                ? previousByUuid.get(entry.uuid)
                : previousByPath.get(entry.path);
            if (previous) {
                if (previous.uuid) seenUuids.add(previous.uuid);
                seenPaths.add(previous.path);
                retained.add(previous);
                next.push(previous);
            } else {
                if (entry.uuid) seenUuids.add(entry.uuid);
                seenPaths.add(entry.path);
                next.push(entry);
                added.push(entry);
            }
        }

        // Repeated select() calls put each new entry first.
        next.reverse();
        const removed = this._selections.filter(entry => !retained.has(entry));
        if (next.length === this._selections.length && next.every((entry, i) => entry === this._selections[i])) {
            return;
        }

        this._selections = next;
        const selectedPaths = this._recordSelection();
        const selectedPathSet = new Set(selectedPaths);
        for (const entry of removed) {
            if (entry.uuid) this._callLostFocusInEditor(entry.uuid);
            const path = this._getPath(entry);
            // Path listeners resolve the current occupant, even when this UUID has left the index.
            if (selectedPathSet.has(path)) continue;
            if (next.length) {
                this._attempt(() => this.broadcast('selection:unselect', path, selectedPaths));
            } else {
                this._attempt(() => this.emit('selection:unselect', path, selectedPaths));
            }
        }
        for (const entry of added) {
            if (entry.uuid) this._callFocusInEditor(entry.uuid);
            this._attempt(() => this.broadcast('selection:select', this._getPath(entry), selectedPaths));
        }
        if (!next.length) this._attempt(() => this.broadcast('selection:clear'));
    }

    unselect(path: string): void {
        this._write(() => this._unselect(path));
    }

    private _unselect(path: string): void {
        const index = this._findSelection(this._resolveEntry(path));
        if (index === -1) return;
        const entry = this._selections[index];
        this._selections.splice(index, 1);
        const paths = this._recordSelection();
        const blurred = entry.uuid && this._callLostFocusInEditor(entry.uuid);
        this.broadcast('selection:unselect', this._getPath(entry), blurred ? this._getPaths() : paths);
    }

    clear(): void {
        this._write(() => this._clear());
    }

    private _clear(): void {
        const changed = this._selections.length > 0;
        while (this._selections.length > 0) {
            const entry = this._selections.shift();
            if (entry) {
                if (entry.uuid) {
                    this._callLostFocusInEditor(entry.uuid);
                }
                this._attempt(() => this.emit('selection:unselect', this._getPath(entry), this._getPaths()));
            }
        }
        if (changed) this._recordSelection();
        this.broadcast('selection:clear');
    }

    query(): string[] {
        return this._getPaths();
    }

    isSelect(path: string): boolean {
        return this._findSelection(this._resolveEntry(path)) !== -1;
    }

    reset(): void {
        this._write(() => { this._selections.length = 0; });
    }

    private _resolveEntry(path: string): SelectionEntry {
        const normalized = normalizeNodePath(path);
        return { path: normalized, uuid: pathToUuid(normalized) };
    }

    private _findSelection(target: SelectionEntry): number {
        return this._selections.findIndex(entry => {
            // UUID-only lookups must also retain the last address before a node leaves the index.
            const currentPath = this._getPath(entry);
            // Prefab-relative aliases can resolve to the same node as an absolute path.
            if (target.uuid && entry.uuid) {
                return entry.uuid === target.uuid;
            }
            return currentPath === target.path;
        });
    }

    private _getPaths(): string[] {
        return this._selections.map(entry => this._getPath(entry));
    }

    private _getPath(entry: SelectionEntry): string {
        // Resolve at the point of use: ancestor edits and Undo can change the address
        // without a matching name/parent event for this selected node.
        const path = uuidToPath(entry.uuid);
        if (path) {
            entry.path = normalizeNodePath(path);
        }
        // Preserve unresolved selections and the last address of temporarily missing nodes.
        // Never bind a known UUID to another node that now occupies its old path.
        return entry.path;
    }

    private _callFocusInEditor(uuid: string): boolean {
        let invoked = false;
        try {
            const node = getEditorNodeByUuid(uuid) as any;
            if (!node?._components) return false;
            for (const comp of node.components) {
                if (comp?.onFocusInEditor) {
                    invoked = true;
                    comp.onFocusInEditor();
                    if (comp instanceof ParticleSystem2D) {
                        // Match ParticleSystem2D's focus group: climb through emitter nodes,
                        // then include every emitter below the first non-emitter ancestor.
                        let root = comp.node;
                        while (root.parent && root.getComponent(ParticleSystem2D)) {
                            root = root.parent;
                        }
                        for (const emitter of root.getComponentsInChildren(ParticleSystem2D)) {
                            if (emitter.enabledInHierarchy && emitter.preview && !emitter.active) {
                                emitter.resetSystem();
                            }
                        }
                    }
                }
            }
        } catch (e) {
            console.error('[Selection] onFocusInEditor error:', e);
        }
        return invoked;
    }

    private _callLostFocusInEditor(uuid: string): boolean {
        let invoked = false;
        try {
            const node = getEditorNodeByUuid(uuid) as any;
            if (!node?._components) return false;
            for (const comp of node.components) {
                if (comp?.onLostFocusInEditor) {
                    invoked = true;
                    comp.onLostFocusInEditor();
                }
            }
        } catch (e) {
            console.error('[Selection] onLostFocusInEditor error:', e);
        }
        return invoked;
    }
}
