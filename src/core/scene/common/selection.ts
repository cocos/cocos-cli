export interface ISelectionService {
    select(path: string): void;
    /**
     * Replace in select-call order. The last distinct input becomes the primary selection.
     * Nested writes run after notifications, before the outer call returns or reports failures.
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
    /** Committed membership or order, primary first. One snapshot per changed replacement. */
    'selection:changed': [paths: readonly string[]];
}
