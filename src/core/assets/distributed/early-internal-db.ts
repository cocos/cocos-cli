import type { DistributedImportJob } from './types';

export type InternalSources = Readonly<Record<string, string>>;

/** The worker has its own file list. A mismatched path, duplicate UUID or skipped file must not open this gate. */
export function matchesInternalSources(sources: readonly string[], map: InternalSources): boolean {
    const paths = new Set(sources);
    const values = Object.values(map);
    return paths.size > 0 && paths.size === sources.length && values.length === paths.size
        && values.every(source => paths.delete(source));
}

/**
 * directory calls queryUrl(self), which searches all DBs in order. Only the first
 * registered DB can satisfy that lookup without consulting an unfinished DB.
 * Keep migrations, child imports, library rewrites and non-directory jobs on the full gate.
 */
export function isEarlyInternalDirectory(job: DistributedImportJob, sources: InternalSources): boolean {
    if (job.dbName !== 'internal' || job.importerName !== 'directory') return false;
    const { uuid, ver, importer, subMetas, files } = job.meta;
    return typeof uuid === 'string' && !uuid.includes('@') && Object.hasOwn(sources, uuid)
        && sources[uuid] === job.source && ver === '1.2.0' && importer === 'directory'
        && Array.isArray(files) && files.length === 0
        && !!subMetas && typeof subMetas === 'object' && Object.keys(subMetas).length === 0;
}
