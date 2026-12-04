import type { Request, Response, NextFunction } from 'express';
import { join, relative, isAbsolute } from 'path';
import { readJSON, pathExists, stat } from 'fs-extra';
import { GlobalPaths } from '../../global';

/**
 * 浏览器端的两组构建产物：
 * - dist/browser-runtime：把引擎加载进页面的加载器，预览页面和场景编辑视图都用；
 * - dist/scene-runtime：场景编辑视图的模块，没装 scene 组件时没有这个目录。
 *
 * 场景编辑（MCP / 宿主）在同一个地址下提供两组产物；
 * 独立游戏预览只挂 browser-runtime，即使本机装了 scene 也不把编辑器模块吐出去。
 */
type BrowserRuntimeOptions = {
    /** 是否回答 /scripting/scene-runtime（改名之前的地址）并从 dist/scene-runtime 取文件 */
    includeSceneRuntime: boolean;
};

function createBrowserRuntimeRoutes(options: BrowserRuntimeOptions) {
    const address = options.includeSceneRuntime
        ? /^\/scripting\/(?:browser|scene)-runtime(\/.*)?$/
        : /^\/scripting\/browser-runtime(\/.*)?$/;
    const roots = options.includeSceneRuntime ? ['browser-runtime', 'scene-runtime'] : ['browser-runtime'];

    return [{
        url: address,
        async handler(req: Request, res: Response, next: NextFunction): Promise<Response | void> {
            try {
                const dist = join(GlobalPaths.workspace, 'dist');
                const loaderRoot = join(dist, roots[0]);
                const manifestFile = join(loaderRoot, 'manifest.json');
                if (!(await pathExists(manifestFile))) {
                    return res.status(503).json({ error: 'CLI browser runtime is unavailable; run npm run build:scene-runtime in cocos-cli' });
                }
                const manifest = await readJSON(manifestFile);
                const resource = address.exec(req.path)?.[1] ?? '';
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
                for (const directory of roots) {
                    const root = join(dist, directory);
                    const file = join(root, name);
                    const within = relative(root, file);
                    if (within.startsWith('..') || isAbsolute(within)) return res.sendStatus(403);
                    if (!(await pathExists(file)) || !(await stat(file)).isFile()) continue;
                    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
                    res.sendFile(file, { dotfiles: 'allow' });
                    return;
                }
                // 场景编辑视图的模块没装（或游戏预览故意不提供）时，列出这些模块的 import map 是空的
                if (name === 'import-map.json') {
                    res.setHeader('Cache-Control', 'no-store');
                    return res.json({ imports: {} });
                }
                return res.sendStatus(404);
            } catch (error) { next(error); }
        },
    }];
}

/** 场景编辑 / 宿主：browser-runtime + scene-runtime，并保留改名前的 /scripting/scene-runtime 地址 */
export const browserRuntimeRoutes = createBrowserRuntimeRoutes({ includeSceneRuntime: true });

/** 独立游戏预览：只服务 browser-runtime，不暴露 scene 编辑器模块 */
export const gameBrowserRuntimeRoutes = createBrowserRuntimeRoutes({ includeSceneRuntime: false });
