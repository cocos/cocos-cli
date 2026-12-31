/** Optimal string alignment distance. Legacy JSON field checks retain plain Levenshtein distance. */
export function editDistance(a: string, b: string, transpose = true): number {
    let prior: number[] = [];
    let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
        const current = [i];
        for (let j = 1; j <= b.length; j++) {
            current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1));
            if (transpose && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
                current[j] = Math.min(current[j], prior[j - 2] + 1);
            }
        }
        prior = previous;
        previous = current;
    }
    return previous[b.length];
}

/** `_x`, `__x`, `_N$x` and `x` name the same thing; case is ignored. */
const normalizeKey = (name: string) => name.replace(/^_+/, '').replace(/^N\$/, '').toLowerCase();

/**
 * Serialized fields that `key` most likely meant: the same normalized name, or a typo of one. A typo is one edit,
 * two for names of eight or more characters; shorter names are too close to unrelated fields (`_isDown` / `down`).
 */
export function intendedFields(
    cls: { fields: Readonly<Record<string, { public: string; aliases?: readonly string[] }>> },
    key: string,
    transpose = true,
): string[] {
    const wanted = normalizeKey(key);
    const typo = wanted.length >= 8 ? 2 : wanted.length >= 4 ? 1 : 0;
    const entries = Object.entries(cls.fields);
    const named = (field: [string, { public: string; aliases?: readonly string[] }]) => [
        normalizeKey(field[0]),
        normalizeKey(field[1].public),
    ];
    const exact = entries.filter(field => named(field).includes(wanted)).map(([serialized]) => serialized);
    if (exact.length) return exact.slice(0, 3);
    return entries
        .map(field => ({ serialized: field[0], distance: Math.min(...named(field).map(name => editDistance(wanted, name, transpose))) }))
        .filter(entry => entry.distance <= typo)
        .sort((a, b) => a.distance - b.distance)
        .slice(0, 3)
        .map(entry => entry.serialized);
}

/** Up to `limit` names closest to `input` (distance ≤ max(2, a third of its length)), stable for ties. */
export function closest(input: string, names: readonly string[], limit = 3): string[] {
    const bound = Math.max(2, Math.floor(input.length / 3));
    return names
        .map((name, index) => ({ name, index, distance: editDistance(input.toLowerCase(), name.toLowerCase()) }))
        .filter(entry => entry.distance <= bound)
        .sort((a, b) => a.distance - b.distance || a.index - b.index)
        .slice(0, limit)
        .map(entry => entry.name);
}
