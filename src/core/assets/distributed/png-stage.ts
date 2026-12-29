import { createHash } from 'node:crypto';

export interface PreparedPng {
    digest: string;
    // No output means the original bytes contain no fully transparent pixel.
    output?: Buffer;
}
const prepared = new WeakMap<object, PreparedPng>();

export function pngDigest(input: Buffer): string {
    return createHash('sha256').update(input).digest('hex');
}

export function setPreparedPng(asset: object, result: PreparedPng): void {
    prepared.set(asset, result);
}

/** Consume at most once, only at the original alpha-fix step, using the bytes actually read. */
export function consumePreparedPng(asset: object, input: Buffer): Buffer | undefined {
    const result = prepared.get(asset);
    if (!result) return;
    prepared.delete(asset);
    if (result.digest !== pngDigest(input)) return;
    return result.output ?? input;
}
