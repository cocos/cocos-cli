import { existsSync, statSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import utils from '../../base/utils';
import { isPathAllowedByProjectFormat, resolveFreshProjectFormatMode, sceneKindOfAny, type ProjectFormatMode } from '../../tscene/format-registry';
import assetDBManager from './asset-db';

export function findAssetsRoot(targetPath: string): string | undefined {
    const dbTarget = assetDBManager.assetDBMap?.assets?.options?.target;
    if (typeof dbTarget === 'string' && dbTarget.length > 0 && utils.Path.contains(dbTarget, targetPath)) {
        return resolve(dbTarget);
    }
    let cur = resolve(dirname(targetPath));
    let outermostAssets: string | undefined;
    while (true) {
        if (basename(cur) === 'assets') {
            if (existsSync(join(dirname(cur), 'settings')) || existsSync(join(dirname(cur), 'package.json'))) {
                return cur;
            }
            outermostAssets = cur;
        }
        const parent = dirname(cur);
        if (parent === cur) {
            return outermostAssets;
        }
        cur = parent;
    }
}

function targetAssetsRoot(target: string): string | undefined {
    const mounts = Object.values(assetDBManager.assetDBMap ?? {}).filter(Boolean);
    if (!mounts.length) return findAssetsRoot(target);
    const owner = mounts.filter(db => utils.Path.contains(resolve(db.options.target), resolve(target)))
        .sort((a, b) => resolve(b.options.target).length - resolve(a.options.target).length)[0];
    return owner?.options.name === 'assets' ? resolve(owner.options.target) : undefined;
}

/** Share the format check and sidecar discovery so a copy needs only one source walk. */
export async function inspectTargetTree(source: string, target: string, metaPaths?: string[]): Promise<void> {
    const root = targetAssetsRoot(target);
    if (!root && !metaPaths) return;
    const projectPath = root && dirname(root);
    let mode: ProjectFormatMode | undefined;
    const check = (mapped: string) => {
        if (!projectPath || !sceneKindOfAny(mapped)) return;
        mode ??= resolveFreshProjectFormatMode(projectPath);
        if (!isPathAllowedByProjectFormat(mode, projectPath, mapped)) {
            throw new Error('[ASSET_FORMAT_MISMATCH] ' + mapped + ' is incompatible with sceneFormat=' + mode);
        }
    };
    async function visit(directory: string): Promise<void> {
        for (const entry of await readdir(directory, { withFileTypes: true })) {
            const path = join(directory, entry.name);
            if (entry.isDirectory()) await visit(path);
            else if (entry.name.endsWith('.meta')) metaPaths?.push(path);
            else if (entry.isFile()) check(join(target, relative(source, path)));
        }
    }
    if (statSync(source, { throwIfNoEntry: false })?.isDirectory()) await visit(source);
    else check(target);
}

export async function assertTargetTreeFormat(source: string, target: string): Promise<void> {
    await inspectTargetTree(source, target);
}
