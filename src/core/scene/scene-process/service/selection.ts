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

function isInParticleGroup(node: Node, roots: ReadonlySet<Node>): boolean {
    for (let current: Node | null = node; current; current = current.parent) {
        if (roots.has(current)) return true;
    }
    return false;
}

function resumeRetainedParticlePreviews(stopped: ReadonlySet<Node>, retained: Iterable<SelectionEntry>): void {
    const retainedRoots = new Set<Node>();
    for (const entry of retained) {
        if (!entry.uuid) continue;
        try {
            const emitter = getEditorNodeByUuid(entry.uuid)?.getComponent(ParticleSystem2D);
            if (emitter) retainedRoots.add(particleGroupRoot(emitter));
        } catch (e) {
            console.error('[Selection] particle preview error:', e);
        }
    }

    // Either group can contain the other. Only the deeper subtree lost focus
    // and still belongs to the selection, including its unselected emitters.
    const overlap = new Set<Node>();
    for (const root of retainedRoots) {
        if (isInParticleGroup(root, stopped)) overlap.add(root);
    }
    for (const root of stopped) {
        if (isInParticleGroup(root, retainedRoots)) overlap.add(root);
    }
    for (const root of overlap) {
        try {
            resumeParticlePreview(root);
        } catch (e) {
            console.error('[Selection] particle preview error:', e);
        }
    }
}

// A changed selection returns its primary-first snapshot. No-ops and reset stay silent.
type SelectionWrite = () => string[] | undefined;

interface SelectionDispatch {
    pending: SelectionWrite[];
    errors: unknown[];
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

    private _select(path: string): string[] | undefined {
        const entry = this._resolveEntry(path);
        const index = this._findSelection(entry);
        if (index !== -1) return;
        this._selections.unshift(entry);
        if (entry.uuid) this._callFocusInEditor(entry.uuid);
        const paths = this._getPaths();
        this._attempt(() => this.broadcast('selection:select', paths[0], paths.slice()));
        return paths;
    }

    replace(paths: readonly string[]): void {
        const input = this._dispatch ? [...paths] : paths;
        this._write(() => this._replace(input));
    }

    private _write(apply: SelectionWrite): void {
        if (this._dispatch) {
            this._dispatch.pending.push(apply);
            return;
        }

        const dispatch: SelectionDispatch = { pending: [apply], errors: [] };
        this._dispatch = dispatch;
        try {
            // The iterator also visits writes appended by focus hooks and event listeners.
            for (const write of dispatch.pending) {
                this._attempt(() => {
                    const paths = write();
                    if (paths) this.broadcast('selection:changed', paths);
                });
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

    private _replace(paths: readonly string[]): string[] | undefined {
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
            const resolved = previous ?? entry;
            if (resolved.uuid) seenUuids.add(resolved.uuid);
            seenPaths.add(resolved.path);
            next.push(resolved);
            if (previous) retained.add(previous);
            else added.push(entry);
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

        const selectedPaths = this._getPaths();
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
        return selectedPaths;
    }

    unselect(path: string): void {
        this._write(() => this._unselect(path));
    }

    private _unselect(path: string): string[] | undefined {
        const index = this._findSelection(this._resolveEntry(path));
        if (index === -1) return;
        const entry = this._selections[index];
        this._selections.splice(index, 1);
        this._callLostFocusInEditor([entry], this._selections);
        const paths = this._getPaths();
        this._attempt(() => this.broadcast('selection:unselect', this._getPath(entry), paths.slice()));
        return paths;
    }

    clear(): void {
        this._write(() => this._clear());
    }

    private _clear(): string[] | undefined {
        const changed = this._selections.length > 0;
        while (this._selections.length > 0) {
            const entry = this._selections.shift();
            if (entry) {
                this._callLostFocusInEditor([entry]);
                this._attempt(() => this.emit('selection:unselect', this._getPath(entry), this._getPaths()));
            }
        }
        this._attempt(() => this.broadcast('selection:clear'));
        return changed ? [] : undefined;
    }

    query(): string[] {
        return this._getPaths();
    }

    isSelect(path: string): boolean {
        return this._findSelection(this._resolveEntry(path)) !== -1;
    }

    reset(): void {
        this._write(() => {
            this._selections.length = 0;
            return undefined;
        });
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
