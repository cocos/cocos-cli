import { writeSync } from 'node:fs';

/** The wire format is deliberately limited. Backend descriptors can contain connection tokens. */
export function startupFailure(error: unknown, fallback = 'STARTUP_FAILED') {
    const source = error as { code?: unknown; message?: unknown; path?: unknown; file?: unknown } | null;
    return {
        code: typeof source?.code === 'string' && source.code ? source.code : fallback,
        message: typeof source?.message === 'string' ? source.message : String(error),
        ...(typeof source?.path === 'string' ? { path: source.path } : {}),
        ...(typeof source?.file === 'string' ? { file: source.file } : {}),
    };
}

export function withStartupCode(error: unknown, fallback: string): Error {
    if (error instanceof Error && 'code' in error && typeof error.code === 'string' && error.code) return error;
    const failure = startupFailure(error, fallback);
    return Object.assign(new Error(failure.message, { cause: error }), failure);
}

/** Editors opt in to a single JSON error line. Keep existing human-readable output by default. */
export function reportStartupFailure(error: unknown): boolean {
    if (process.env.COCOS_CLI_ERROR_FORMAT !== 'json') return false;
    writeSync(2, JSON.stringify({ type: 'startup-error', ...startupFailure(error) }) + '\n');
    return true;
}
