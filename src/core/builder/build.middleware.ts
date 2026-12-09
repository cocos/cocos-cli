import type { IMiddlewareContribution } from '../../server/interfaces';
import { Request, Response } from 'express';
import { isAbsolute, relative, resolve, sep } from 'path';
import { realpathSync, statSync } from 'fs';

const buildMaps: Record<string, string> = {};
const destMaps: Record<string, string> = {};

export function registerBuildPath(platform: string, name: string, dest: string) {
    if ([platform, name].some(value => !value || value === '.' || value === '..' || /[/\\\0]/.test(value))) {
        throw new Error('Invalid build platform or output name');
    }
    const key = `${platform}/${name}`;
    const oldPath = buildMaps[key];
    if (oldPath) delete destMaps[oldPath];
    const oldKey = destMaps[dest];
    if (oldKey) delete buildMaps[oldKey];
    buildMaps[key] = dest;
    destMaps[dest] = key;
}

export function clearBuildPaths() {
    for (const key of Object.keys(buildMaps)) delete buildMaps[key];
    for (const dest of Object.keys(destMaps)) delete destMaps[dest];
}

export function getBuildPath(platform: string, name: string) {
    return buildMaps[`${platform}/${name}`];
}

export function getBuildUrlPath(dest: string) {
    return destMaps[dest];
}

export const buildResourceRoute = /^\/build\/([^/]+)\/([^/]+)\/(.*)/;

export async function serveBuildResource(req: Request, res: Response) {
    const dest = getBuildPath(req.params[0], req.params[1]);
    const file = req.params[2];
    if (dest && file) {
        try {
            const root = realpathSync(dest);
            const path = realpathSync(resolve(root, file));
            const inside = relative(root, path);
            // Resolve symlinks/junctions before checking the registered directory boundary.
            if (inside && inside !== '..' && !inside.startsWith(`..${sep}`) && !isAbsolute(inside) && statSync(path).isFile()) {
                return res.sendFile(path);
            }
        } catch {
            // Files temporarily absent during rebuild return 404.
        }
    }
    return res.status(404).send('Build resource not found');
}

export default {
    get: [{ url: buildResourceRoute, handler: serveBuildResource }],
} as IMiddlewareContribution;
