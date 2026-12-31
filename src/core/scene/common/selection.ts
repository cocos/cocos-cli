/**
 * Writes requested by focus hooks or selection listeners run in FIFO order
 * after the current notifications. The outermost call drains the queue before
 * returning or reporting listener errors.
 */
export interface ISelectionService {
    select(path: string): void;
    /**
     * Replace in select-call order. The last distinct input becomes primary.
     * Both query() and selection:changed return primary first, so reverse a
     * copy of a saved snapshot before passing it to replace().
     */
    replace(paths: readonly string[]): void;
    unselect(path: string): void;
    clear(): void;
    query(): string[];
    isSelect(path: string): boolean;
    reset(): void;
}

export type IPublicSelectionService = Pick<ISelectionService,
    'select' | 'unselect' | 'clear' | 'query' | 'isSelect'
>;

export interface ISelectionEvents {
    'selection:select': [path: string, paths: string[]];
    'selection:unselect': [path: string, paths: string[]];
    'selection:clear': [];
    /** One primary-first snapshot per selection change, after the incremental events. */
    'selection:changed': [paths: readonly string[]];
}
