import type { Request, Response, NextFunction } from 'express';
import { join, relative, isAbsolute } from 'path';
import { readJSON, pathExists, stat } from 'fs-extra';
import { GlobalPaths } from '../../global';

/**
 * 浏览器端的两组构建产物，在同一个地址下提供：
 * - dist/browser-runtime：把引擎加载进页面的加载器，预览页面和场景编辑视图都用；
 * - dist/scene-runtime：场景编辑视图的模块，没装 scene 组件时没有这个目录。
 */
const ROOTS = ['browser-runtime', 'scene-runtime'];
/** /scripting/scene-runtime 是改名之前的地址，已经发出去的编辑器扩展还在用 */
const ADDRESS = /^\/scripting\/(?:browser|scene)-runtime(\/.*)?$/;

/** CLI-owned browser artifacts. Build IDs prevent mixing chunks from different releases. */
export const browserRuntimeRoutes = [{
    url: ADDRESS,
    async handler(req: Request, res: Response, next: NextFunction): Promise<Response | void> {
        try {
            const dist = join(GlobalPaths.workspace, 'dist');
            const loaderRoot = join(dist, ROOTS[0]);
            const manifestFile = join(loaderRoot, 'manifest.json');
            if (!(await pathExists(manifestFile))) {
                return res.status(503).json({ error: 'CLI browser runtime is unavailable; run npm run build:scene-runtime in cocos-cli' });
            }
            const manifest = await readJSON(manifestFile);
            const resource = ADDRESS.exec(req.path)?.[1] ?? '';
            if (resource === '/manifest.json') {
                res.setHeader('Cache-Control', 'no-store');
                return res.json(manifest);
            }
            if (resource === '/host.js') {
                res.setHeader('Cache-Control', 'no-store');
                res.sendFile(join(loaderRoot, 'host.js'), { dotfiles: 'allow' });
                return;
            }
            const prefix = `/${manifest.buildId}/`;
            if (!resource.startsWith(prefix)) return res.sendStatus(404);
            const name = decodeURIComponent(resource.slice(prefix.length));
            if (name.includes('\\')) return res.sendStatus(403);
            if (!/\.(?:js|json|map)$/.test(name) || name === 'manifest.json') return res.sendStatus(404);
            for (const directory of ROOTS) {
                const root = join(dist, directory);
                const file = join(root, name);
                const within = relative(root, file);
                if (within.startsWith('..') || isAbsolute(within)) return res.sendStatus(403);
                if (!(await pathExists(file)) || !(await stat(file)).isFile()) continue;
                res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
                res.sendFile(file, { dotfiles: 'allow' });
                return;
            }
            // 场景编辑视图的模块没装时，列出这些模块的 import map 是空的；预览游戏用不到它们
            if (name === 'import-map.json') {
                res.setHeader('Cache-Control', 'no-store');
                return res.json({ imports: {} });
            }
            return res.sendStatus(404);
        } catch (error) { next(error); }
    },
}];
