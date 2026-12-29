import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isPerfSwitchEnabled } from '../base/perf-switches';
import { getSharedDirTreeSnapshot } from '../base/shared-dir-tree-snapshot';
import { ScriptTransformPool } from './transform-pool';
import { PrecompiledModuleItem } from './transform-worker';

const earlyPromises: Record<string, Promise<Map<string, PrecompiledModuleItem>>> = {};

export function collectScriptCandidateUrls(targetDirs: string[]): string[] {
    const urls = new Set<string>();
    if (isPerfSwitchEnabled('sharedDirTreeSnapshot')) {
        const snaps = targetDirs.map(target => getSharedDirTreeSnapshot(target));
        if (snaps.every(s => s !== null)) {
            for (const snap of snaps) {
                for (const e of snap!.entries) {
                    if (e.scriptExcluded || !e.isFile) {
                        continue;
                    }
                    const name = e.name;
                    if ((name.endsWith('.ts') && !name.endsWith('.d.ts')) || name.endsWith('.js')) {
                        urls.add(pathToFileURL(e.full).href);
                    }
                }
            }
            return Array.from(urls).sort();
        }
    }
    const walk = (dir: string) => {
        let entries: fs.Dirent[];
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                walk(full);
            } else if (entry.isFile()) {
                const name = entry.name;
                if ((name.endsWith('.ts') && !name.endsWith('.d.ts')) || name.endsWith('.js')) {
                    urls.add(pathToFileURL(full).href);
                }
            }
        }
    };
    for (const target of targetDirs) {
        walk(target);
    }
    return Array.from(urls).sort();
}

export function startEarlyPrecompile(
    pool: ScriptTransformPool,
    tasks: Array<{ targetName: string; urls: string[]; assetPrefixes: string[] }>,
): void {
    for (const task of tasks) {
        if (!earlyPromises[task.targetName]) {
            earlyPromises[task.targetName] = pool.precompile(
                task.targetName,
                task.urls,
                [],
                task.assetPrefixes,
                [],
                true,
            );
        }
    }
}

export function getEarlyPrecompilePromise(targetName: string): Promise<Map<string, PrecompiledModuleItem>> | undefined {
    return earlyPromises[targetName];
}

export function clearEarlyPrecompilePromises(): void {
    for (const key of Object.keys(earlyPromises)) {
        delete earlyPromises[key];
    }
}
