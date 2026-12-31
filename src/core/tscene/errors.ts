export const SAVE_CONFLICT = 'SAVE_CONFLICT';

export class TsceneSaveConflictError extends Error {
    readonly code = SAVE_CONFLICT;

    constructor(
        readonly url: string,
        readonly phase: 'opened' | 'saving' | 'baseline' | 'missing',
    ) {
        const detail = {
            opened: 'the file changed on disk since it was opened',
            saving: 'the file changed on disk while saving',
            baseline: 'the loaded asset has no source digest',
            missing: 'the source file is missing',
        }[phase];
        super(`Save conflict on ${url}: ${detail}. Reload before saving to avoid overwriting external edits.`);
        this.name = 'TsceneSaveConflictError';
    }
}

export function isSaveConflictError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const rec = error as { code?: unknown; errorCode?: unknown; message?: unknown };
    return rec.code === SAVE_CONFLICT
        || rec.errorCode === SAVE_CONFLICT
        || (typeof rec.message === 'string' && /^Save conflict on /.test(rec.message));
}
