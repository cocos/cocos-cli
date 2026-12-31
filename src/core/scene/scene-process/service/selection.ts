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

// ParticleSystem2D focuses all emitters below the first non-emitter ancestor.
function particleGroupRoot(emitter: ParticleSystem2D): Node {
    let root = emitter.node;
    while (root.parent && root.getComponent(ParticleSystem2D)) {
        root = root.parent;
    }
    return root;
}

function resumeParticlePreview(root: Node): void {
    for (const emitter of root.getComponentsInChildren(ParticleSystem2D)) {
        if (emitter.enabledInHierarchy && emitter.preview && !emitter.active) {
            emitter.resetSystem();
        }
    }
}

interface SelectionEntry {
    path: string;
    uuid: string;
}

// Losing focus stops the entire group. Resume each affected group once, without
// invoking unrelated focus hooks on retained nodes.
function resumeRetainedParticlePreviews(stopped: Set<Node>, retained: Iterable<SelectionEntry>): void {
    for (const entry of retained) {
        if (!stopped.size) break;
        if (!entry.uuid) continue;
        try {
            const emitter = getEditorNodeByUuid(entry.uuid)?.getComponent(ParticleSystem2D);
            if (!emitter) continue;
            const root = particleGroupRoot(emitter);
            if (stopped.delete(root)) resumeParticlePreview(root);
        } catch (e) {
            console.error('[Selection] particle preview error:', e);
        }
    }
}

interface SelectionDispatch {
    snapshots: string[][];
    errors: unknown[];
    pending?: Array<() => void>;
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
        const paths = this._recordSelection(() => {
            if (entry.uuid) this._callFocusInEditor(entry.uuid);
        });
        this.broadcast('selection:select', paths[0], paths.slice());
    }

    /** Commit the complete selection, then drain nested writes before reporting any failures. */
    replace(paths: readonly string[]): void {
        const input = this._dispatch ? [...paths] : paths;
        this._write(() => this._replace(input), true);
    }

    private _write(apply: () => void, replace = false): void {
        const outer = this._dispatch;
        if (outer) {
            // The first replacement queues itself and all later writes behind this notification.
            // Standalone writes before that point retain their synchronous behavior.
            if (replace || outer.pending) {
                (outer.pending ??= []).push(apply);
            } else {
                apply();
            }
            return;
        }

        const dispatch: SelectionDispatch = { snapshots: [], errors: [], pending: replace ? [] : undefined };
        this._dispatch = dispatch;
        try {
            this._attempt(apply);
            this._publishSnapshots(dispatch);
            for (const write of dispatch.pending ?? []) {
                this._attempt(write);
                this._publishSnapshots(dispatch);
            }
        } finally {
            this._dispatch = undefined;
        }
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

    private _recordSelection(updateFocus?: () => void): string[] {
        // Focus hooks may rename nodes or synchronously commit another selection.
        // Reserve this commit's order and membership, then resolve its current addresses.
        const entries = updateFocus ? this._selections.slice() : this._selections;
        const snapshots = this._dispatch!.snapshots;
        const position = snapshots.length;
        updateFocus?.();
        const paths = entries.map(entry => this._getPath(entry));
        snapshots.splice(position, 0, paths);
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
        this._callLostFocusInEditor(removed, retained);
        for (const entry of added) {
            if (entry.uuid) this._callFocusInEditor(entry.uuid);
        }

        const selectedPaths = this._recordSelection();
        const selectedPathSet = new Set(selectedPaths);
        for (const entry of removed) {
            const path = this._getPath(entry);
            // Path listeners resolve the current occupant, even when this UUID has left the index.
            if (selectedPathSet.has(path)) continue;
            if (next.length) {
                this._attempt(() => this.broadcast('selection:unselect', path, selectedPaths.slice()));
            } else {
                this._attempt(() => this.emit('selection:unselect', path, selectedPaths.slice()));
            }
        }
        for (const entry of added) {
            this._attempt(() => this.broadcast('selection:select', this._getPath(entry), selectedPaths.slice()));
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
        const paths = this._recordSelection(() => this._callLostFocusInEditor([entry], this._selections));
        this.broadcast('selection:unselect', this._getPath(entry), paths.slice());
    }

    clear(): void {
        this._write(() => this._clear());
    }

    private _clear(): void {
        const changed = this._selections.length > 0;
        while (this._selections.length > 0) {
            const entry = this._selections.shift();
            if (entry) {
                this._callLostFocusInEditor([entry]);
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

    private _callFocusInEditor(uuid: string): void {
        try {
            const node = getEditorNodeByUuid(uuid) as any;
            if (!node?._components) return;
            for (const comp of node.components) {
                if (comp?.onFocusInEditor) {
                    comp.onFocusInEditor();
                    if (comp instanceof ParticleSystem2D) {
                        resumeParticlePreview(particleGroupRoot(comp));
                    }
                }
            }
        } catch (e) {
            console.error('[Selection] onFocusInEditor error:', e);
        }
    }

    private _callLostFocusInEditor(removed: readonly SelectionEntry[], retained?: Iterable<SelectionEntry>): void {
        let stopped: Set<Node> | undefined;
        for (const entry of removed) {
            if (!entry.uuid) continue;
            try {
                const node = getEditorNodeByUuid(entry.uuid) as any;
                if (!node?._components) continue;
                for (const comp of node.components) {
                    if (!comp?.onLostFocusInEditor) continue;
                    if (retained && comp instanceof ParticleSystem2D) {
                        (stopped ??= new Set()).add(particleGroupRoot(comp));
                    }
                    comp.onLostFocusInEditor();
                }
            } catch (e) {
                console.error('[Selection] onLostFocusInEditor error:', e);
            }
        }
        if (stopped && retained) resumeRetainedParticlePreviews(stopped, retained);
    }
}
