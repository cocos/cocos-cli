import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RUNTIME_WORKER_TIMEOUT_MS } from '../constants';
import { CLI_ROOT } from '../identity';
import { sha256, stableJson } from '../stable-json';
import { RuntimeExtractRequest, RuntimeExtractResult } from './worker';

const failedExtractionCache = new Map<string, string>();

function workerEntryScript(toolRoot = CLI_ROOT): string {
    const compiled = join(toolRoot, 'dist/core/metadata/runtime/worker.js');
    if (existsSync(compiled)) return compiled;
    throw new Error(`Compiled metadata worker not found at ${compiled}. Run "npm run build" first.`);
}

export function clearRuntimeNegativeCache(): void {
    failedExtractionCache.clear();
}

export async function runIsolatedRuntimeExtraction(
    request: RuntimeExtractRequest,
    options: { timeoutMs?: number; bypassNegativeCache?: boolean } = {},
): Promise<RuntimeExtractResult> {
    const moduleFingerprints = (request.context?.modules ?? [])
        .map(m => {
            let contentHash = 'missing';
            try {
                contentHash = sha256(readFileSync(m.file, 'utf8'));
            } catch {
                // Keep 'missing' marker if file cannot be read.
            }
            return [m.file, contentHash];
        })
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

    const cacheKey = sha256(stableJson({
        enginePath: request.enginePath,
        projectPath: request.projectPath ?? '',
        builtinOnly: Boolean(request.builtinOnly),
        modules: moduleFingerprints,
        customLayers: request.context?.customLayers ?? [],
    }));

    if (!options.bypassNegativeCache && failedExtractionCache.has(cacheKey)) {
        throw new Error(failedExtractionCache.get(cacheKey)!);
    }

    const scriptPath = workerEntryScript(request.toolRoot);
    const timeoutMs = options.timeoutMs ?? RUNTIME_WORKER_TIMEOUT_MS;
    const resultFile = join(tmpdir(), `cocos-meta-result-${process.pid}-${randomBytes(6).toString('hex')}.json`);

    return new Promise<RuntimeExtractResult>((resolvePromise, rejectPromise) => {
        const child = spawn(process.execPath, [scriptPath], {
            stdio: ['pipe', 'pipe', 'pipe'],
            env: { ...process.env },
        });

        let stdout = '';
        let stderr = '';
        let settled = false;

        const cleanup = () => {
            if (existsSync(resultFile)) {
                try { unlinkSync(resultFile); } catch { /* ignore */ }
            }
        };

        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            child.kill('SIGKILL');
            cleanup();
            const message = `Metadata runtime worker timed out after ${timeoutMs}ms`;
            failedExtractionCache.set(cacheKey, message);
            rejectPromise(new Error(message));
        }, timeoutMs);
        timer.unref();

        child.stdout.setEncoding('utf8');
        child.stdout.on('data', chunk => {
            stdout += chunk;
        });
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', chunk => {
            stderr += chunk;
        });

        child.on('error', error => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            cleanup();
            failedExtractionCache.set(cacheKey, error.message);
            rejectPromise(error);
        });

        child.on('close', code => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);

            if (code !== 0 || !existsSync(resultFile)) {
                cleanup();
                const detail = stderr.trim() || stdout.trim() || `worker exited with code ${code}`;
                const message = `Metadata runtime extraction failed: ${detail}`;
                failedExtractionCache.set(cacheKey, message);
                rejectPromise(new Error(message));
                return;
            }

            try {
                const payload = readFileSync(resultFile, 'utf8');
                cleanup();
                const result = JSON.parse(payload) as RuntimeExtractResult;
                failedExtractionCache.delete(cacheKey);
                resolvePromise(result);
            } catch (error) {
                cleanup();
                const message = `Invalid metadata worker output: ${error instanceof Error ? error.message : String(error)}`;
                failedExtractionCache.set(cacheKey, message);
                rejectPromise(new Error(message));
            }
        });

        child.stdin.end(JSON.stringify({ ...request, resultFile }));
    });
}
