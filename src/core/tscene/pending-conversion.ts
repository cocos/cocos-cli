import { randomUUID } from 'node:crypto';
import { linkSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { ConvertFormat, ConvertProgressEvent, ConvertResult, ProjectFormatConversionRecovery } from './convert';

export interface PendingProjectFormatConversionRequest {
    version: 1;
    requestId: string;
    to: ConvertFormat;
    requestedAt: string;
    quantize?: boolean;
    expectedPlanId?: string;
}

export interface ConsumePendingConversionOptions {
    enginePath?: string;
    onProgress?: (event: ConvertProgressEvent) => void;
}

export type PendingConversionOutcome = 'committed' | 'already-satisfied' | 'blocked-preflight' | 'failed';

export type ConversionStartupAction = 'continue' | 'block';

export type ConversionStartupReason =
    | 'clean'
    | 'committed'
    | 'already-satisfied'
    | 'blocked-preflight'
    | 'project-converting'
    | 'rolled-back'
    | 'recovery-required'
    | 'error';

export interface ConversionStartupDisposition {
    action: ConversionStartupAction;
    reason: ConversionStartupReason;
    recovery?: ProjectFormatConversionRecovery;
    message?: string;
}

export interface PendingProjectFormatConversionResult {
    /** Check this decision before opening the project or starting any writers. */
    startup: ConversionStartupDisposition;
    outcome: PendingConversionOutcome;
    /** Null when no request was read, including recovery after a previous claim. */
    request: PendingProjectFormatConversionRequest | null;
    result: ConvertResult;
    /** The consumed request cannot run again on the next startup. */
    requestCleared: boolean;
}

/** A clean startup has no pending result. All other decisions are made at consumption time. */
export function getConversionStartupDisposition(result: PendingProjectFormatConversionResult | null): ConversionStartupDisposition {
    if (!result) return { action: 'continue', reason: 'clean' };
    // Older hosts omitted the disposition or treated a live converter like an ordinary preflight failure.
    if (result.startup && (result.startup.action === 'block' || result.startup.reason !== 'blocked-preflight')) return result.startup;
    return startupDisposition(result.outcome, result.result, Boolean(result.result.migration));
}

function startupDisposition(outcome: PendingConversionOutcome, result: ConvertResult, commitStarted: boolean): ConversionStartupDisposition {
    if (outcome === 'committed' || outcome === 'already-satisfied') return { action: 'continue', reason: outcome };
    const { message } = result;
    if (message?.startsWith('PROJECT_CONVERTING:')) return { action: 'block', reason: 'project-converting', message };
    if (outcome === 'blocked-preflight') return { action: 'continue', reason: outcome, message };
    if (hasConversionRecovery(result)) {
        const { journalPath, backupDir } = result;
        const writtenFiles = result.writtenFiles?.length ? result.writtenFiles : result.migration?.writtenFiles;
        const recovery: ProjectFormatConversionRecovery = {};
        if (journalPath) recovery.journalPath = journalPath;
        if (backupDir) recovery.backupDir = backupDir;
        if (writtenFiles?.length) recovery.writtenFiles = writtenFiles;
        return { action: 'block', reason: 'recovery-required', recovery, message };
    }
    return { action: 'continue', reason: commitStarted ? 'rolled-back' : 'error', message };
}

export function pendingConversionResult(
    request: PendingProjectFormatConversionRequest | null, requestCleared: boolean,
    result: ConvertResult, commitStarted: boolean, outcome = conversionOutcome(result, commitStarted),
): PendingProjectFormatConversionResult {
    return { request, requestCleared, result, outcome, startup: startupDisposition(outcome, result, commitStarted) };
}

export function pendingConversionFailure(
    error: unknown, request: PendingProjectFormatConversionRequest | null = null, requestCleared = false,
): PendingProjectFormatConversionResult {
    const message = error instanceof Error ? error.message : String(error);
    return pendingConversionResult(request, requestCleared, {
        committed: false, status: 'error', files: [], diagnostics: [], message,
    }, false, 'failed');
}

function requestPath(projectPath: string): string {
    if (typeof projectPath !== 'string' || !projectPath.trim()) throw new Error('Expected a non-empty project path');
    return join(resolve(projectPath), 'temp', '.cocos-cli-backend', 'pending-scene-format-conversion.json');
}

function validOptions(options: { to?: unknown; quantize?: unknown; expectedPlanId?: unknown }): boolean {
    return (options?.to === 'text' || options?.to === 'json')
        && (options.quantize === undefined || typeof options.quantize === 'boolean')
        && (options.expectedPlanId === undefined || (typeof options.expectedPlanId === 'string' && !!options.expectedPlanId.trim()));
}

// Windows can briefly lock a request during a scan. Bound the synchronous wait to 70 ms.
function retryFileOperation<T>(operation: () => T): T {
    for (let attempt = 0; ; attempt++) {
        try {
            return operation();
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (attempt >= 3 || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) throw error;
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * 2 ** attempt);
        }
    }
}

function remove(file: string): boolean {
    try {
        unlinkSync(file);
        return true;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw error;
    }
}

/** Queue an explicit conversion without changing the project's effective format. */
export function requestProjectFormatConversion(
    projectPath: string, options: { to: ConvertFormat; quantize?: boolean; expectedPlanId?: string },
): PendingProjectFormatConversionRequest {
    const file = requestPath(projectPath);
    if (!statSync(projectPath, { throwIfNoEntry: false })?.isDirectory()) throw new Error('Expected an existing project directory');
    if (!validOptions(options)) {
        throw new Error('Expected "to" to be "text" or "json", optional boolean "quantize" and optional non-empty string "expectedPlanId"');
    }
    const request: PendingProjectFormatConversionRequest = {
        version: 1, requestId: randomUUID(), to: options.to, requestedAt: new Date().toISOString(),
        ...(options.quantize === undefined ? {} : { quantize: options.quantize }),
        ...(options.expectedPlanId === undefined ? {} : { expectedPlanId: options.expectedPlanId }),
    };
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${request.requestId}.tmp`;
    try {
        writeFileSync(temporary, JSON.stringify(request), { flag: 'wx', mode: 0o600 });
        retryFileOperation(() => renameSync(temporary, file));
    } finally {
        remove(temporary);
    }
    return request;
}

function readRequest(file: string): PendingProjectFormatConversionRequest | null {
    try {
        const value = JSON.parse(retryFileOperation(() => readFileSync(file, 'utf8')));
        if (value?.version !== 1 || !validOptions(value)
            || typeof value.requestId !== 'string' || !value.requestId.trim()
            || typeof value.requestedAt !== 'string' || !Number.isFinite(Date.parse(value.requestedAt))) return null;
        return value;
    } catch (error) {
        if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
    }
}

export function getPendingProjectFormatConversion(projectPath: string): PendingProjectFormatConversionRequest | null {
    return readRequest(requestPath(projectPath));
}

export function cancelPendingProjectFormatConversion(projectPath: string): boolean {
    return remove(requestPath(projectPath));
}

/** Rename first so a concurrent cancel, consumer or replacement cannot affect the claimed record. */
export function claimPendingConversion(projectPath: string): PendingProjectFormatConversionRequest | null {
    const file = requestPath(projectPath);
    const claimed = `${file}.${randomUUID()}.claimed`;
    try {
        retryFileOperation(() => renameSync(file, claimed));
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
    }
    try {
        const request = readRequest(claimed);
        remove(claimed);
        return request;
    } catch (error) {
        // Restore an unreadable claim atomically without overwriting a newly queued request.
        try {
            linkSync(claimed, file);
        } catch (restoreError) {
            if ((restoreError as NodeJS.ErrnoException).code !== 'EEXIST') throw restoreError;
        }
        remove(claimed);
        throw error;
    }
}

export function hasConversionRecovery(result: ConvertResult): boolean {
    return Boolean(result.journalPath || result.backupDir || result.writtenFiles?.length || result.migration?.writtenFiles?.length);
}

export function conversionOutcome(result: ConvertResult, commitStarted: boolean): PendingConversionOutcome {
    if (result.committed) return result.status === 'ok' ? 'committed' : 'failed';
    if (result.status === 'ok' && result.alreadySatisfied) return 'already-satisfied';
    // A successful rollback removes its journal and backup. The write boundary,
    // not the presence of recovery files or the wording of an error, distinguishes it.
    if (!commitStarted && !hasConversionRecovery(result)
        && (result.status === 'incomplete' || result.status === 'error')) return 'blocked-preflight';
    return 'failed';
}
