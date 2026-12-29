// The parent sends one initial snapshot, then only changes relative to the last
// acknowledged snapshot. Object key order matters for deprecation matching.
type Table = Record<string, string | undefined>;
export interface ChunkState {
    chunks: Table;
    deprecations: { chunks: Table; identifiers: Table };
}

export function cloneState(state: ChunkState): ChunkState {
    return {
        chunks: { ...state.chunks },
        deprecations: { chunks: { ...state.deprecations.chunks }, identifiers: { ...state.deprecations.identifiers } },
    };
}

// On deletion or reordering use a snapshot. This also handles delete/reinsert
// without inventing a deletion marker that conflicts with an undefined value.
function changes(prev: Table, next: Table): Table | undefined {
    const oldKeys = Object.keys(prev);
    const keys = Object.keys(next);
    if (oldKeys.some((key, i) => keys[i] !== key)) return;
    return Object.fromEntries(keys.filter((key, i) => i >= oldKeys.length || prev[key] !== next[key])
        .map(key => [key, next[key]]));
}

export function deltaState(prev: ChunkState, next: ChunkState): ChunkState | undefined {
    const chunks = changes(prev.chunks, next.chunks);
    const deprecated = changes(prev.deprecations.chunks, next.deprecations.chunks);
    const identifiers = changes(prev.deprecations.identifiers, next.deprecations.identifiers);
    if (!chunks || !deprecated || !identifiers) return;
    return { chunks, deprecations: { chunks: deprecated, identifiers } };
}

export function mergeState(prev: ChunkState, delta: ChunkState): ChunkState {
    return {
        chunks: { ...prev.chunks, ...delta.chunks },
        deprecations: {
            chunks: { ...prev.deprecations.chunks, ...delta.deprecations.chunks },
            identifiers: { ...prev.deprecations.identifiers, ...delta.deprecations.identifiers },
        },
    };
}
