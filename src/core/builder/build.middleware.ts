import type { IMiddlewareContribution } from '../../server/interfaces';
import { Request, Response } from 'express';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path';
import { existsSync, realpathSync, statSync } from 'fs';
import { BuildGlobalInfo } from './share/global';

const buildMaps: Record<string, string> = {};
const destMaps: Record<string, string> = {};
const openPaasBuilds = new Map<string, string>();

export function registerOpenPaasRemoteBundles(name: string, dest: string) {
    openPaasBuilds.set(name, dest);
}

export function unregisterOpenPaasRemoteBundles(name: string) {
    openPaasBuilds.delete(name);
}

function resolveOpenPaasRemoteBundle(name: string, file: string): string | undefined {
    const dest = openPaasBuilds.get(name);
    if (!dest) return;
    try {
        const remoteRoot = join(realpathSync(dirname(dest)), basename(dest), BuildGlobalInfo.REMOTE_HEADER);
        if (realpathSync(remoteRoot) !== remoteRoot) return;
        const path = realpathSync(resolve(remoteRoot, file));
        const fromRoot = relative(remoteRoot, path);
        if (isAbsolute(fromRoot) || fromRoot === '..' || fromRoot.startsWith('..' + sep)) return;
        if (statSync(path).isFile()) return path;
    } catch {
        // The build or the requested file may not exist yet.
    }
}

export function registerBuildPath(platform: string, name: string, dest: string) {
    const key = `${platform}/${name}`;
    buildMaps[key] = dest;
    destMaps[dest] = key;
}

export function getBuildPath(platform: string, name: string) {
    return buildMaps[`${platform}/${name}`];
}

export function getBuildUrlPath(dest: string) {
    return destMaps[dest];
}

export default {
    get: [
        {
            url: /^\/build\/openpaas\/([^/]+)\/remote\/(.+)$/,
            async handler(req: Request, res: Response) {
                const file = resolveOpenPaasRemoteBundle(req.params[0], req.params[1]);
                if (file) return res.sendFile(file);
                return res.sendStatus(404);
            },
        },
        {
            /**
             * http://localhost:xxxx/build/web-desktop/outputName/index.html
             */
            url: /^\/build\/([^/]+)\/([^/]+)\/(.*)/,
            async handler(req: Request, res: Response) {
                const platform = req.params[0];
                const name = req.params[1];
                const dest = getBuildPath(platform, name);
                const file = req.params[2];
                if (dest && file) {
                    const path = join(dest, file);
                    if (existsSync(path)) {
                        return res.sendFile(file, { root: dest });
                    }
                }
                
                return res.status(404).send(`${req.url} 资源不存在`);
            },
        }
    ]
} as IMiddlewareContribution;
