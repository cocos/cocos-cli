import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { ConvertFormat, ConvertProgressEvent, ConvertResult } from './convert';

export interface PendingProjectFormatConversionRequest {
    version: 1;
    requestId: string;
    to: ConvertFormat;
    requestedAt: string;
    quantize?: boolean;
}

export interface ConsumePendingConversionOptions {
    enginePath?: string;
    onProgress?: (event: ConvertProgressEvent) => void;
}

export type PendingConversionOutcome = 'committed' | 'already-satisfied' | 'blocked-preflight' | 'failed';

export interface PendingProjectFormatConversionResult {
    outcome: PendingConversionOutcome;
    request: PendingProjectFormatConversionRequest;
    result: ConvertResult;
    /** The consumed request cannot run again on the next startup. */
    requestCleared: boolean;
}

function requestPath(projectPath: string): string {
    if (typeof projectPath !== 'string' || !projectPath.trim()) throw new Error('Expected a non-empty project path');
    return join(resolve(projectPath), 'temp', '.cocos-cli-backend', 'pending-scene-format-conversion.json');
}

function validOptions(options: { to?: unknown; quantize?: unknown }): boolean {
    return (options?.to === 'text' || options?.to === 'json')
        && (options.quantize === undefined || typeof options.quantize === 'boolean');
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
    projectPath: string, options: { to: ConvertFormat; quantize?: boolean },
): PendingProjectFormatConversionRequest {
    const file = requestPath(projectPath);
    if (!statSync(projectPath, { throwIfNoEntry: false })?.isDirectory()) throw new Error('Expected an existing project directory');
    if (!validOptions(options)) throw new Error('Expected "to" to be "text" or "json" and "quantize" to be an optional boolean');
    const request: PendingProjectFormatConversionRequest = {
        version: 1, requestId: randomUUID(), to: options.to, requestedAt: new Date().toISOString(),
        ...(options.quantize === undefined ? {} : { quantize: options.quantize }),
    };
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${request.requestId}.tmp`;
    try {
        writeFileSync(temporary, JSON.stringify(request), { flag: 'wx', mode: 0o600 });
        renameSync(temporary, file);
    } finally {
        remove(temporary);
    }
    return request;
}

function readRequest(file: string): PendingProjectFormatConversionRequest | null {
    try {
        const value = JSON.parse(readFileSync(file, 'utf8'));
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
        renameSync(file, claimed);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
    }
    try {
        return readRequest(claimed);
    } finally {
        remove(claimed);
    }
}

export function conversionOutcome(result: ConvertResult, commitStarted: boolean): PendingConversionOutcome {
    if (result.committed) return result.status === 'ok' ? 'committed' : 'failed';
    if (result.status === 'ok' && result.alreadySatisfied) return 'already-satisfied';
    // A successful rollback removes its journal and backup. The write boundary,
    // not the presence of recovery files or the wording of an error, distinguishes it.
    if (!commitStarted && !result.backupDir && !result.journalPath && !result.writtenFiles?.length
        && (result.status === 'incomplete' || result.status === 'error')) return 'blocked-preflight';
    return 'failed';
}
