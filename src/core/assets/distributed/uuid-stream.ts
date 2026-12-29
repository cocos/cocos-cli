import fg from 'fast-glob';
import { listMetaFilesFastGlob } from '@cocos/asset-db';

/**
 * Each completion frees a read slot, independent of earlier slow files. Only
 * ordered results are published. Passing a list keeps the caller's enumerator.
 */
export async function streamUuidMap(
    target: string,
    limit: number,
    read: (file: string) => Promise<string | undefined>,
    onScanEnd: (count: number) => void,
    files?: string[],
): Promise<Record<string, string>> {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('Invalid UUID read concurrency');
    const paths = files ?? [];
    const values: (string | undefined)[] = [];
    const active = new Set<Promise<void>>();
    let failure: { error: unknown } | undefined;
    let resume: (() => void) | undefined;
    const schedule = (file: string, index: number) => {
        const job = read(file).then(uuid => {
            values[index] = uuid;
        }, (error: unknown) => {
            failure ??= { error };
        }).finally(() => {
            active.delete(job);
            resume?.();
            resume = undefined;
        });
        active.add(job);
    };

    try {
        if (files) onScanEnd(files.length);
        // Match listMetaFilesFastGlob, including its default symlink handling.
        const source = files ?? fg.stream('**/*.meta', {
            cwd: target, absolute: true, dot: false, ignore: ['**/node_modules/**'],
        });
        let index = 0;
        for await (const file of source) {
            if (failure) break;
            if (typeof file !== 'string') throw new Error('Unexpected meta path from fast-glob');
            if (!files) paths.push(file);
            schedule(file, index++);
            // A single producer waits only when full. Do not repeatedly race
            // the same stalled promise, which would accumulate listeners.
            if (active.size >= limit) await new Promise<void>(resolve => { resume = resolve; });
        }
        if (!files && !failure) onScanEnd(index);
    } finally {
        // A failed enumeration or strict read cannot leave background reads
        // racing the fallback snapshot.
        await Promise.all(active);
    }
    if (failure) throw failure.error;

    const map: Record<string, string> = {};
    for (let i = 0; i < paths.length; i++) {
        const uuid = values[i];
        if (!uuid) continue;
        if (!(uuid in map)) {
            map[uuid] = paths[i].slice(0, -'.meta'.length);
        } else if (!files && Object.hasOwn(map, uuid)) {
            // The stream and list API may enumerate sibling directories in
            // different orders. Replay one complete list, including any changes.
            const original = await listMetaFilesFastGlob(target);
            return streamUuidMap(target, limit, read, () => {}, original);
        }
    }
    return map;
}
