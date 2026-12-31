/** Convert a public HDR value using this property's own two engine defaults.
 * Vector defaults match and texture slots both default to null. In those
 * cases the same value is stored in both slots. */
export function projectedLdr<T>(value: T, hdrDefault: unknown, ldrDefault: unknown): T | number {
    if (typeof value !== 'number' || typeof hdrDefault !== 'number' || typeof ldrDefault !== 'number'
        || hdrDefault === 0 || hdrDefault === ldrDefault) return value;
    return value * (ldrDefault / hdrDefault);
}
